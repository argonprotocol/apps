import type { CurrentRuntimeQueries, LiveQueryRecord, RuntimeQueryResult } from '@argonprotocol/runtime-client';
import { FIXED_U128_ONE, fixedU128Multiply, fixedU128Rational } from './FixedU128.js';
import type { ArgonClient, ArgonCurrentQueryClient } from './MainchainClients.js';
import type { PreviousRuntimeSpec } from './runtimeCompatibility.js';

type CommitmentRecord = LiveQueryRecord<'accountCommitments', 'commitmentsByDefaultAccount'>;
type Commitment = NonNullable<CommitmentRecord['commitment']>;
type CurrentCommitment = NonNullable<
  RuntimeQueryResult<CurrentRuntimeQueries['accountCommitments']['commitmentsByDefaultAccount']>['commitment']
>;
export type CommitmentTerms = CurrentCommitment['initial'] &
  Partial<Pick<Extract<Commitment['initial'], { exitCirculation: bigint }>, 'exitCirculation'>>;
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
  treasuryFullRewardNoticeFrames?: number;
  isOperator?: boolean;
  programEnded?: boolean;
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
  const group = await readAccountCommitmentGroup(client, account);
  if (group === null) return { status: 'unsupported' };
  const { defaultAccount, isOperator } = group;

  const programState = await readAccountCommitmentProgramState(client);
  if (programState === null) return { status: 'unsupported' };
  if (programState === 'Inactive') {
    return { status: 'not-activated', defaultAccount, rewardShareParts: 1_000_000 };
  }

  const recordQuery = client.query.accountCommitments.commitmentsByDefaultAccount(defaultAccount);
  const historyQuery = client.query.accountCommitments.investmentHistoryBackfilledToBlock();
  if (recordQuery === null || historyQuery === null) return { status: 'unsupported' };

  const [record, globalHistoryStartBlock] = await Promise.all([recordQuery, historyQuery]);
  if (programState !== 'Ended' && (record.investmentHistoryBackfilledToBlock ?? globalHistoryStartBlock) !== 0) {
    return { status: 'history-incomplete', defaultAccount };
  }

  const circulationQuery = client.query.accountCommitments.circulationAtFrameStart();
  const noticesQuery = client.query.accountCommitments.withdrawableFundsByAccountAndMaturityFrame.entries(account);
  if (noticesQuery === null) return { status: 'unsupported' };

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
    treasuryFullRewardNoticeFrames:
      'treasuryFullRewardNoticeFrames' in client.consts.accountCommitments
        ? client.consts.accountCommitments.treasuryFullRewardNoticeFrames
        : undefined,
    isOperator,
    programEnded: programState === 'Ended',
  });
}

/** The program state is irreversible on the notice-only runtime. */
export async function readAccountCommitmentProgramState(client: Pick<ArgonCurrentQueryClient, 'query'>) {
  const state = client.query.accountCommitments.programState();
  if (state !== null) return (await state).type;

  const activated = client.query.accountCommitments.activated();
  if (activated === null) return null;
  return (await activated) ? 'Active' : 'Inactive';
}

/** Resolve financial membership independently of the wallet's signing permissions. */
export async function resolveAccountCommitmentDefaultAccount(
  client: Pick<ArgonCurrentQueryClient, 'query'>,
  account: string,
): Promise<string | null> {
  return (await readAccountCommitmentGroup(client, account))?.defaultAccount ?? null;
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
  treasuryFullRewardNoticeFrames,
  isOperator,
  programEnded,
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
  treasuryFullRewardNoticeFrames?: number;
  isOperator?: boolean;
  programEnded?: boolean;
}): AccountCommitmentReady {
  let remainingNotice = 0;
  if (record.commitment) {
    const elapsedFrames = Math.max(0, frameId - record.commitment.changedAtFrame);
    remainingNotice = Math.max(0, record.commitment.initial.noticeFrames - elapsedFrames);
  }

  let terms: CommitmentTerms | null = record.commitment?.initial ?? null;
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
  if (terms?.exitCirculation !== undefined) {
    let releaseCirculation = terms.exitCirculation;
    if (releaseCirculation > programExitCirculation) releaseCirculation = programExitCirculation;
    if (supply >= releaseCirculation) terms = null;
  }
  if (programEnded || (treasuryFullRewardNoticeFrames === undefined && supply >= programExitCirculation)) {
    terms = null;
    pendingChange = undefined;
  }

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
    hasEnrolled: 'hasEnrolled' in record ? record.hasEnrolled : record.commitment !== null,
    treasuryFullRewardNoticeFrames,
    isOperator,
    programEnded,
    currentTerms: terms,
    pendingChange,
    rewardShareParts: commitmentRewardShareParts({
      terms,
      circulationAtFrameStart,
      maxNoticeFrames,
      programExitCirculation,
      baseRewardShareParts,
      treasuryFullRewardNoticeFrames,
      programEnded,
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

/** Preview the pallet's set_commitment transition without changing the chain-owned snapshot. */
export function previewAccountCommitmentChange(
  snapshot: AccountCommitmentReady,
  requestedTerms: CommitmentTerms | null,
) {
  if (snapshot.programEnded) throw new Error('The commitment program has ended.');
  if (snapshot.treasuryFullRewardNoticeFrames !== undefined && snapshot.isOperator)
    throw new Error('Operator commitments are managed automatically by the network.');

  if (requestedTerms) {
    if (!Number.isInteger(requestedTerms.noticeFrames) || requestedTerms.noticeFrames < 1)
      throw new Error('Withdrawal notice must be at least one financial day.');
    if (requestedTerms.noticeFrames > snapshot.maxNoticeFrames)
      throw new Error('Withdrawal notice exceeds the runtime maximum.');
    if (snapshot.treasuryFullRewardNoticeFrames === undefined && requestedTerms.exitCirculation === undefined)
      throw new Error('A circulation target is required by this runtime.');
    if (
      requestedTerms.exitCirculation !== undefined &&
      requestedTerms.exitCirculation <= (snapshot.circulationAtFrameStart ?? 0n)
    )
      throw new Error('Circulation target must exceed current circulation.');
    if (
      requestedTerms.exitCirculation !== undefined &&
      requestedTerms.exitCirculation > snapshot.programExitCirculation
    )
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
  } else if (
    active &&
    (!requestedTerms ||
      (requestedTerms.exitCirculation !== undefined &&
        active.exitCirculation !== undefined &&
        requestedTerms.exitCirculation < active.exitCirculation))
  ) {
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
    treasuryFullRewardNoticeFrames: snapshot.treasuryFullRewardNoticeFrames,
    programEnded: snapshot.programEnded,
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

  if (terms?.exitCirculation !== undefined && (snapshot.circulationAtFrameStart ?? 0n) >= terms.exitCirculation)
    terms = null;

  return commitmentRewardShareParts({ ...snapshot, terms });
}

/** Exact FixedU128 strength and Permill rounding used by pallet_account_commitments::reward_share. */
export function commitmentRewardShareParts({
  terms,
  circulationAtFrameStart,
  maxNoticeFrames,
  programExitCirculation,
  baseRewardShareParts,
  treasuryFullRewardNoticeFrames,
  programEnded,
}: {
  terms: CommitmentTerms | null;
  circulationAtFrameStart: bigint | null;
  maxNoticeFrames: number;
  programExitCirculation: bigint;
  baseRewardShareParts: number;
  treasuryFullRewardNoticeFrames?: number;
  programEnded?: boolean;
}): number {
  if (programEnded) return 1_000_000;
  if (treasuryFullRewardNoticeFrames !== undefined) {
    const notice = BigInt(Math.min(terms?.noticeFrames ?? 0, treasuryFullRewardNoticeFrames));
    const fullNotice = BigInt(treasuryFullRewardNoticeFrames);
    const bonus = BigInt(1_000_000 - baseRewardShareParts);
    return baseRewardShareParts + Number((bonus * notice + fullNotice / 2n) / fullNotice);
  }
  if (circulationAtFrameStart === null) return baseRewardShareParts;
  if (circulationAtFrameStart >= programExitCirculation) return 1_000_000;
  if (!terms) return baseRewardShareParts;

  const notice = fixedU128Rational(BigInt(Math.min(terms.noticeFrames, maxNoticeFrames)), BigInt(maxNoticeFrames));
  let exitCirculation = terms.exitCirculation ?? programExitCirculation;
  if (exitCirculation > programExitCirculation) exitCirculation = programExitCirculation;

  const exit = fixedU128Rational(exitCirculation, programExitCirculation);
  const base = fixedU128Rational(BigInt(baseRewardShareParts), 1_000_000n);
  const strength = fixedU128Multiply(notice, exit);
  const commitment = strength > base ? strength : base;

  const progress = fixedU128Rational(circulationAtFrameStart, programExitCirculation);
  const share = commitment + fixedU128Multiply(FIXED_U128_ONE - commitment, progress);

  return Number((share * 1_000_000n + FIXED_U128_ONE / 2n) / FIXED_U128_ONE);
}

/** Encode only the argument surface exposed by the connected runtime. */
export function buildSetAccountCommitment({
  client,
  terms,
  withdrawableArgons,
  withdrawableArgonots,
}: {
  client: ArgonClient;
  terms: CommitmentTerms | null;
  withdrawableArgons: bigint;
  withdrawableArgonots: bigint;
}) {
  const setCommitment = client.tx.accountCommitments
    .setCommitment as typeof client.tx.accountCommitments.setCommitment &
    PreviousRuntimeSpec.Transactions<'promise'>['accountCommitments']['setCommitment'];
  if (setCommitment.meta.args.length === 1) {
    if (withdrawableArgons !== 0n || withdrawableArgonots !== 0n)
      throw new Error('Starting-capital exclusions are unavailable on this runtime. Review your commitment again.');
    return setCommitment(terms);
  }
  return setCommitment(terms, withdrawableArgons, withdrawableArgonots);
}

async function readAccountCommitmentGroup(client: Pick<ArgonCurrentQueryClient, 'query'>, account: string) {
  const ownerQuery = client.query.accountSecurity.managedWalletOwnerByAccount(account);
  if (ownerQuery === null) return null;
  const managedOwner = (await ownerQuery) ?? account;

  let group = await client.query.operationalAccounts.operationalAccounts(managedOwner);
  if (!group) {
    const operationalOwner = await client.query.operationalAccounts.operationalAccountBySubAccount(managedOwner);
    if (operationalOwner) group = await client.query.operationalAccounts.operationalAccounts(operationalOwner);
  }
  return { defaultAccount: group?.vaultAccount ?? managedOwner, isOperator: !!group };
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

function sameTerms(left: CommitmentTerms | null, right: CommitmentTerms | null): boolean {
  if (!left || !right) return left === right;
  return left.noticeFrames === right.noticeFrames && left.exitCirculation === right.exitCirculation;
}
