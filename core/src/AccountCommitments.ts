import type { CurrentRuntimeQueries, RuntimeQueryResult } from '@argonprotocol/runtime-client';
import { FIXED_U128_ONE, fixedU128Multiply, fixedU128Rational } from './FixedU128.js';
import type { ArgonClient, ArgonCurrentQueryClient } from './MainchainClients.js';

type CommitmentRecord = RuntimeQueryResult<CurrentRuntimeQueries['accountCommitments']['commitmentsByDefaultAccount']>;
type Commitment = NonNullable<CommitmentRecord['commitment']>;
export type CommitmentTerms = Commitment['initial'];
type NoticeEntries = NonNullable<
  Awaited<
    ReturnType<CurrentRuntimeQueries['accountCommitments']['withdrawableFundsByAccountAndMaturityFrame']['entries']>
  >
>;
type Asset = NoticeEntries[number][0]['args'][1][0]['type'];
export type AccountWithdrawalNotice = {
  asset: Asset;
  amount: bigint;
  valueInMicrogons: bigint;
  maturesAtFrame: number;
};

export type AccountCommitmentSnapshot =
  | { status: 'unsupported' }
  | { status: 'not-activated'; defaultAccount: string; rewardShareParts: 1_000_000 }
  | { status: 'history-incomplete'; defaultAccount: string }
  | AccountCommitmentReady;

export type AccountCommitmentReady = {
  status: 'ready';
  account: string;
  defaultAccount: string;
  frameId: number;
  hasEnrolled: boolean;
  currentTerms: CommitmentTerms | null;
  pendingChange?: { kind: 'shorten' | 'replace'; requestedTerms: CommitmentTerms | null; effectiveAtFrame: number };
  rewardShareParts: number;
  baseRewardShareParts: number;
  circulationAtFrameStart: bigint | null;
  programExitCirculation: bigint;
  maxNoticeFrames: number;
  netExternalInvestmentInMicrogons: bigint;
  reservedWithdrawableValueInMicrogons: bigint;
  notices: readonly (AccountWithdrawalNotice & { eligibleNow: boolean })[];
  held: Record<Asset, { total: bigint; eligible: bigint }>;
};

/** Read one wallet at a single finalized runtime snapshot supplied by the caller. */
export async function readAccountCommitment(
  client: Pick<ArgonCurrentQueryClient, 'query' | 'consts'>,
  account: string,
): Promise<AccountCommitmentSnapshot> {
  const defaultAccount = await resolveAccountCommitmentDefaultAccount(client, account);
  if (defaultAccount === null) return { status: 'unsupported' };

  const activationQuery = client.query.accountCommitments.activated();
  if (activationQuery === null) return { status: 'unsupported' };
  if (!(await activationQuery)) {
    return { status: 'not-activated', defaultAccount, rewardShareParts: 1_000_000 };
  }

  const recordQuery = client.query.accountCommitments.commitmentsByDefaultAccount(defaultAccount);
  const historyQuery = client.query.accountCommitments.investmentHistoryBackfilledToBlock();
  if (recordQuery === null || historyQuery === null) return { status: 'unsupported' };

  const [record, globalHistoryStartBlock] = await Promise.all([recordQuery, historyQuery]);
  if ((record.investmentHistoryBackfilledToBlock ?? globalHistoryStartBlock) !== 0) {
    return { status: 'history-incomplete', defaultAccount };
  }

  const circulationQuery = client.query.accountCommitments.circulationAtFrameStart();
  const noticesQuery = client.query.accountCommitments.withdrawableFundsByAccountAndMaturityFrame.entries(account);
  if (circulationQuery === null || noticesQuery === null) return { status: 'unsupported' };

  const [circulationAtFrameStart, notices, nextFrameId] = await Promise.all([
    circulationQuery,
    noticesQuery,
    client.query.miningSlot.nextFrameId(),
  ]);

  return summarizeAccountCommitment({
    account,
    defaultAccount,
    frameId: Math.max(0, nextFrameId - 1),
    record,
    circulationAtFrameStart,
    notices,
    maxNoticeFrames: client.consts.accountCommitments.maxNoticeFrames,
    programExitCirculation: client.consts.accountCommitments.programExitCirculation,
    baseRewardShareParts: Number(client.consts.accountCommitments.baseRewardShare.times(1_000_000).toFixed(0)),
  });
}

/** Resolve an account's explicit financial group using the current runtime's ownership links. */
export async function resolveAccountCommitmentDefaultAccount(
  client: Pick<ArgonCurrentQueryClient, 'query'>,
  account: string,
): Promise<string | null> {
  const ownerQuery = client.query.accountSecurity.managedWalletOwnerByAccount(account);
  if (ownerQuery === null) return null;

  const managedOwner = (await ownerQuery) ?? account;

  let group = await client.query.operationalAccounts.operationalAccounts(managedOwner);
  if (!group) {
    const operationalOwner = await client.query.operationalAccounts.operationalAccountBySubAccount(managedOwner);
    if (operationalOwner) group = await client.query.operationalAccounts.operationalAccounts(operationalOwner);
  }
  return group?.vaultAccount ?? managedOwner;
}

/** Read the signer's held funds even when enrollment or history is unavailable. */
export async function readAccountWithdrawalNotices(
  client: Pick<ArgonCurrentQueryClient, 'query'>,
  account: string,
): Promise<AccountWithdrawalNotice[] | null> {
  const query = client.query.accountCommitments.withdrawableFundsByAccountAndMaturityFrame.entries(account);
  if (query === null) return null;
  return normalizeWithdrawalNotices(await query);
}

/** Spec 164 exempts bridge fees without changing the runtime's callable surface. */
export function bridgeFeeRequiresWithdrawalNotice(client: Pick<ArgonClient, 'runtimeVersion'>): boolean {
  return client.runtimeVersion.specVersion.toNumber() < 164;
}

/** Apply the pallet's frame transition and notice eligibility to native query values. */
export function summarizeAccountCommitment({
  account,
  defaultAccount,
  frameId,
  record,
  circulationAtFrameStart,
  notices,
  maxNoticeFrames,
  programExitCirculation,
  baseRewardShareParts,
}: {
  account: string;
  defaultAccount: string;
  frameId: number;
  record: CommitmentRecord;
  circulationAtFrameStart: bigint | null;
  notices: NoticeEntries;
  maxNoticeFrames: number;
  programExitCirculation: bigint;
  baseRewardShareParts: number;
}): AccountCommitmentReady {
  let remainingNotice = 0;
  if (record.commitment) {
    const elapsedFrames = Math.max(0, frameId - record.commitment.changedAtFrame);
    remainingNotice = Math.max(0, record.commitment.initial.noticeFrames - elapsedFrames);
  }

  let terms = record.commitment?.initial ?? null;
  let pendingChange: AccountCommitmentReady['pendingChange'];

  if (record.commitment?.change.type === 'Shorten') {
    const requestedNotice = record.commitment.change.value.noticeFrames;
    terms = { ...record.commitment.initial, noticeFrames: Math.max(remainingNotice, requestedNotice) };
    if (remainingNotice > requestedNotice) {
      pendingChange = {
        kind: 'shorten',
        requestedTerms: { ...record.commitment.initial, noticeFrames: requestedNotice },
        effectiveAtFrame: frameId + remainingNotice - requestedNotice,
      };
    }
  } else if (record.commitment?.change.type === 'Replace') {
    if (remainingNotice === 0) {
      terms = record.commitment.change.value;
    } else {
      terms = { ...record.commitment.initial, noticeFrames: remainingNotice };
      pendingChange = {
        kind: 'replace',
        requestedTerms: record.commitment.change.value,
        effectiveAtFrame: frameId + remainingNotice,
      };
    }
  }

  const supply = circulationAtFrameStart ?? 0n;
  if (terms) {
    let releaseCirculation = terms.exitCirculation;
    if (releaseCirculation > programExitCirculation) releaseCirculation = programExitCirculation;
    if (supply >= releaseCirculation) terms = null;
  }
  if (supply >= programExitCirculation) pendingChange = undefined;

  const held: AccountCommitmentReady['held'] = {
    Argon: { total: 0n, eligible: 0n },
    Argonot: { total: 0n, eligible: 0n },
  };
  const normalizedNotices = normalizeWithdrawalNotices(notices).map(funds => {
    const { asset, maturesAtFrame } = funds;
    const eligibleNow = !terms || maturesAtFrame <= frameId;
    held[asset].total += funds.amount;
    if (eligibleNow) held[asset].eligible += funds.amount;

    return { ...funds, eligibleNow };
  });

  return {
    status: 'ready',
    account,
    defaultAccount,
    frameId,
    hasEnrolled: record.hasEnrolled,
    currentTerms: terms,
    pendingChange,
    rewardShareParts: commitmentRewardShareParts({
      terms,
      circulationAtFrameStart,
      maxNoticeFrames,
      programExitCirculation,
      baseRewardShareParts,
    }),
    baseRewardShareParts,
    circulationAtFrameStart,
    programExitCirculation,
    maxNoticeFrames,
    netExternalInvestmentInMicrogons: record.transferInValueInMicrogons - record.transferOutValueInMicrogons,
    reservedWithdrawableValueInMicrogons: record.reservedWithdrawableValueInMicrogons,
    notices: normalizedNotices,
    held,
  };
}

function normalizeWithdrawalNotices(entries: NoticeEntries): AccountWithdrawalNotice[] {
  const notices = entries.flatMap(([key, funds]) => {
    if (!funds) return [];
    return [
      {
        asset: key.args[1][0].type,
        amount: funds.amount,
        valueInMicrogons: funds.valueInMicrogons,
        maturesAtFrame: Number(key.args[1][1]),
      },
    ];
  });
  notices.sort((left, right) => left.maturesAtFrame - right.maturesAtFrame);
  return notices;
}

/** Preview the pallet's set_commitment transition without changing the chain-owned snapshot. */
export function previewAccountCommitmentChange(
  snapshot: AccountCommitmentReady,
  requestedTerms: CommitmentTerms | null,
) {
  if (requestedTerms) {
    if (!Number.isInteger(requestedTerms.noticeFrames) || requestedTerms.noticeFrames < 1)
      throw new Error('Withdrawal notice must be at least one financial day.');
    if (requestedTerms.noticeFrames > snapshot.maxNoticeFrames)
      throw new Error('Withdrawal notice exceeds the runtime maximum.');
    if (requestedTerms.exitCirculation <= (snapshot.circulationAtFrameStart ?? 0n))
      throw new Error('Circulation target must exceed current circulation.');
    if (requestedTerms.exitCirculation > snapshot.programExitCirculation)
      throw new Error('Circulation target exceeds the program release.');
  }

  const active = snapshot.currentTerms;
  let effectiveTerms = requestedTerms;
  let pendingChange: AccountCommitmentReady['pendingChange'];

  if (
    active &&
    snapshot.pendingChange?.kind === 'replace' &&
    sameTerms(snapshot.pendingChange.requestedTerms, requestedTerms)
  ) {
    effectiveTerms = active;
    pendingChange = snapshot.pendingChange;
  } else if (active && (!requestedTerms || requestedTerms.exitCirculation < active.exitCirculation)) {
    effectiveTerms = active;
    pendingChange = {
      kind: 'replace',
      requestedTerms,
      effectiveAtFrame: snapshot.frameId + active.noticeFrames,
    };
  } else if (active && requestedTerms && requestedTerms.noticeFrames < active.noticeFrames) {
    effectiveTerms = { ...requestedTerms, noticeFrames: active.noticeFrames };
    pendingChange = {
      kind: 'shorten',
      requestedTerms,
      effectiveAtFrame: snapshot.frameId + active.noticeFrames - requestedTerms.noticeFrames,
    };
  }

  const shareSettings = {
    circulationAtFrameStart: snapshot.circulationAtFrameStart,
    maxNoticeFrames: snapshot.maxNoticeFrames,
    programExitCirculation: snapshot.programExitCirculation,
    baseRewardShareParts: snapshot.baseRewardShareParts,
  };

  return {
    effectiveTerms,
    pendingChange,
    effectiveRewardShareParts: commitmentRewardShareParts({ ...shareSettings, terms: effectiveTerms }),
    requestedRewardSharePartsAtCurrentCirculation: commitmentRewardShareParts({
      ...shareSettings,
      terms: requestedTerms,
    }),
  };
}

function sameTerms(left: CommitmentTerms | null, right: CommitmentTerms | null): boolean {
  if (!left || !right) return left === right;
  return left.noticeFrames === right.noticeFrames && left.exitCirculation === right.exitCirculation;
}

/** Model pending terms at a future frame, keeping the observed circulation unchanged. */
export function accountCommitmentRewardShareAtFrame(snapshot: AccountCommitmentReady, frameId: number): number {
  let terms = snapshot.currentTerms;
  const pending = snapshot.pendingChange;

  if (terms && pending) {
    if (frameId >= pending.effectiveAtFrame) {
      terms = pending.requestedTerms;
    } else {
      const elapsedFrames = Math.max(0, frameId - snapshot.frameId);
      terms = { ...terms, noticeFrames: Math.max(0, terms.noticeFrames - elapsedFrames) };
    }
  }

  if (terms && (snapshot.circulationAtFrameStart ?? 0n) >= terms.exitCirculation) terms = null;

  return commitmentRewardShareParts({ ...snapshot, terms });
}

/** Exact FixedU128 strength and Permill rounding used by pallet_account_commitments::reward_share. */
export function commitmentRewardShareParts({
  terms,
  circulationAtFrameStart,
  maxNoticeFrames,
  programExitCirculation,
  baseRewardShareParts,
}: {
  terms: CommitmentTerms | null;
  circulationAtFrameStart: bigint | null;
  maxNoticeFrames: number;
  programExitCirculation: bigint;
  baseRewardShareParts: number;
}): number {
  if (circulationAtFrameStart === null) return baseRewardShareParts;
  if (circulationAtFrameStart >= programExitCirculation) return 1_000_000;
  if (!terms) return baseRewardShareParts;

  const notice = fixedU128Rational(BigInt(Math.min(terms.noticeFrames, maxNoticeFrames)), BigInt(maxNoticeFrames));
  let exitCirculation = terms.exitCirculation;
  if (exitCirculation > programExitCirculation) exitCirculation = programExitCirculation;

  const exit = fixedU128Rational(exitCirculation, programExitCirculation);
  const base = fixedU128Rational(BigInt(baseRewardShareParts), 1_000_000n);
  const strength = fixedU128Multiply(notice, exit);
  const commitment = strength > base ? strength : base;

  const progress = fixedU128Rational(circulationAtFrameStart, programExitCirculation);
  const share = commitment + fixedU128Multiply(FIXED_U128_ONE - commitment, progress);

  return Number((share * 1_000_000n + FIXED_U128_ONE / 2n) / FIXED_U128_ONE);
}
