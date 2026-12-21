import type { Option } from '@polkadot/types-codec';
import type { PalletAccountCommitmentsCommitmentTerms } from '@polkadot/types/lookup';
import type { PreviousRuntimeSpec } from '../src/runtimeCompatibility.js';
import BigNumber from 'bignumber.js';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { describe, expect, it } from 'vitest';
import {
  accountCommitmentRewardShareAtFrame,
  commitmentRewardShareParts,
  previewAccountCommitmentChange,
  readAccountCommitment,
  summarizeAccountCommitment,
} from '../src/AccountCommitments.js';

const programExitCirculation = 1_000_000_000_000n * 1_000_000n;
const openingCirculation = 2_000_000n * 1_000_000n;
const rewardSettings = { maxNoticeFrames: 365, programExitCirculation, baseRewardShareParts: 10_000 };

describe('account commitments', () => {
  it('reads the vault commitment for consented fee and operational wallets and gates incomplete history', async () => {
    const terms = { noticeFrames: 180, exitCirculation: programExitCirculation };
    const vaultRecord = {
      hasEnrolled: true,
      commitment: { initial: terms, changedAtFrame: 1, change: { type: 'Rolling' as const } },
      reservedWithdrawableValueInMicrogons: 17n,
      transferInValueInMicrogons: 50n,
      transferOutValueInMicrogons: 75n,
      forfeitedEarningsInMicrogons: 0n,
      investmentHistoryBackfilledToBlock: null,
    };
    const standaloneRecord = {
      ...vaultRecord,
      hasEnrolled: false,
      commitment: null,
      transferInValueInMicrogons: 0n,
      transferOutValueInMicrogons: 0n,
    };
    let globalHistoryStartBlock = 0;
    let activated = true;
    const notices = Object.assign(async () => null, {
      entries: async (wallet: string) => [
        [{ args: [wallet, [{ type: 'Argon' }, wallet === 'fee' ? 9n : 12n]] }, { amount: 10n, valueInMicrogons: 10n }],
      ],
    });
    const client = runtimeClient({
      query: {
        accountSecurity: {
          managedWalletOwnerByAccount: async (wallet: string) => (wallet === 'fee' ? 'operator' : null),
        },
        operationalAccounts: {
          operationalAccounts: async (owner: string) => (owner === 'operator' ? { vaultAccount: 'vault' } : null),
          operationalAccountBySubAccount: async (wallet: string) => (wallet === 'mining' ? 'operator' : null),
        },
        accountCommitments: {
          activated: async () => activated,
          commitmentsByDefaultAccount: async (account: string) =>
            account === 'vault' ? vaultRecord : standaloneRecord,
          investmentHistoryBackfilledToBlock: async () => globalHistoryStartBlock,
          circulationAtFrameStart: async () => openingCirculation,
          withdrawableFundsByAccountAndMaturityFrame: notices,
        },
        miningSlot: { nextFrameId: async () => 10 },
      },
      consts: {
        accountCommitments: {
          maxNoticeFrames: 365,
          programExitCirculation,
          baseRewardShare: new BigNumber('0.01'),
        },
      },
    });

    const fee = await readAccountCommitment(client, 'fee');
    const mining = await readAccountCommitment(client, 'mining');
    expect(fee.status).toBe('ready');
    expect(mining.status).toBe('ready');
    if (fee.status !== 'ready' || mining.status !== 'ready') return;
    expect(fee.defaultAccount).toBe('vault');
    expect(mining.defaultAccount).toBe('vault');
    expect(fee.currentTerms).toEqual(terms);
    expect(mining.currentTerms).toEqual(terms);
    expect(fee.netExternalInvestmentInMicrogons).toBe(-25n);
    expect(mining.netExternalInvestmentInMicrogons).toBe(-25n);
    expect(fee.held.Argon.eligible).toBe(10n);
    expect(mining.held.Argon.eligible).toBe(0n);

    activated = false;
    expect(await readAccountCommitment(client, 'fee')).toEqual({
      status: 'not-activated',
      defaultAccount: 'vault',
      rewardShareParts: 1_000_000,
    });

    activated = true;
    globalHistoryStartBlock = 1;
    expect(await readAccountCommitment(client, 'fee')).toEqual({
      status: 'history-incomplete',
      defaultAccount: 'vault',
    });
    expect(await readAccountCommitment(runtimeClient({ query: {} }), 'standalone')).toEqual({ status: 'unsupported' });
  });

  it('matches the pallet reward-share vectors at weak and strong terms and rising circulation', () => {
    for (const [noticeFrames, exitArgons, expectedParts] of [
      [30, 1_000_000_000_000, 82_194],
      [180, 1_000_000_000_000, 493_152],
      [365, 1_000_000_000_000, 1_000_000],
      [365, 100_000_000, 10_002],
      [30, 100_000_000, 10_002],
    ]) {
      expect(
        commitmentRewardShareParts({
          terms: { noticeFrames, exitCirculation: BigInt(exitArgons) * 1_000_000n },
          circulationAtFrameStart: openingCirculation,
          ...rewardSettings,
        }),
      ).toBe(expectedParts);
    }

    const terms = { noticeFrames: 180, exitCirculation: programExitCirculation };
    expect(
      commitmentRewardShareParts({
        terms,
        circulationAtFrameStart: 500_000_000_000n * 1_000_000n,
        ...rewardSettings,
      }),
    ).toBe(746_575);
    expect(commitmentRewardShareParts({ terms, circulationAtFrameStart: null, ...rewardSettings })).toBe(10_000);
    expect(
      commitmentRewardShareParts({ terms: null, circulationAtFrameStart: openingCirculation, ...rewardSettings }),
    ).toBe(10_000);
    expect(
      commitmentRewardShareParts({ terms: null, circulationAtFrameStart: programExitCirculation, ...rewardSettings }),
    ).toBe(1_000_000);
  });

  it('serves a lower-target notice, keeps signed net investment, and releases held tokens at maturity', () => {
    const account = 'synthetic-wallet';
    const record = {
      hasEnrolled: true,
      commitment: {
        initial: { noticeFrames: 365, exitCirculation: programExitCirculation },
        changedAtFrame: 1,
        change: {
          type: 'Replace' as const,
          value: { noticeFrames: 30, exitCirculation: 100_000_000_000n * 1_000_000n },
        },
      },
      reservedWithdrawableValueInMicrogons: 17n,
      transferInValueInMicrogons: 50n,
      transferOutValueInMicrogons: 75n,
      forfeitedEarningsInMicrogons: 0n,
      investmentHistoryBackfilledToBlock: 0,
    };
    const notices = [
      [{ args: [account, [{ type: 'Argon' as const }, 3n]] }, { amount: 10n, valueInMicrogons: 10n }],
      [{ args: [account, [{ type: 'Argonot' as const }, 500n]] }, { amount: 7n, valueInMicrogons: 7n }],
    ] as const;
    const input = {
      account,
      defaultAccount: account,
      record,
      circulationAtFrameStart: openingCirculation,
      notices,
      ...rewardSettings,
    };

    const serving = summarizeAccountCommitment({ ...input, frameId: 2 });
    expect(serving.currentTerms).toEqual({ noticeFrames: 364, exitCirculation: programExitCirculation });
    expect(serving.pendingChange).toEqual({
      kind: 'replace',
      requestedTerms: record.commitment.change.value,
      effectiveAtFrame: 366,
    });
    expect(serving.rewardShareParts).toBe(997_260);
    expect(accountCommitmentRewardShareAtFrame(serving, 184)).toBe(498_631);
    expect(accountCommitmentRewardShareAtFrame(serving, 365)).toBe(10_002);
    expect(accountCommitmentRewardShareAtFrame(serving, 366)).toBe(10_002);
    expect(accountCommitmentRewardShareAtFrame(serving, 184)).toBe(
      summarizeAccountCommitment({ ...input, frameId: 184 }).rewardShareParts,
    );
    expect(serving.netExternalInvestmentInMicrogons).toBe(-25n);
    expect(serving.held).toEqual({ Argon: { total: 10n, eligible: 0n }, Argonot: { total: 7n, eligible: 0n } });
    const repeated = previewAccountCommitmentChange(serving, record.commitment.change.value);
    expect(repeated.effectiveTerms).toEqual(serving.currentTerms);
    expect(repeated.pendingChange).toEqual(serving.pendingChange);
    expect(repeated.effectiveRewardShareParts).toBe(serving.rewardShareParts);

    const optOut = previewAccountCommitmentChange(serving, null);
    expect(optOut.pendingChange).toEqual({ kind: 'replace', requestedTerms: null, effectiveAtFrame: 366 });
    expect(optOut.requestedRewardSharePartsAtCurrentCirculation).toBe(10_000);

    const matured = summarizeAccountCommitment({ ...input, frameId: 3 });
    expect(matured.held.Argon.eligible).toBe(10n);
    expect(matured.held.Argonot.eligible).toBe(0n);

    const changed = summarizeAccountCommitment({ ...input, frameId: 366 });
    expect(changed.currentTerms).toEqual(record.commitment.change.value);
    expect(changed.pendingChange).toBeUndefined();
    expect(accountCommitmentRewardShareAtFrame(serving, 366)).toBe(changed.rewardShareParts);

    const reachedPendingExit = summarizeAccountCommitment({
      ...input,
      frameId: 2,
      circulationAtFrameStart: record.commitment.change.value.exitCirculation,
    });
    expect(reachedPendingExit.currentTerms).not.toBeNull();
    expect(accountCommitmentRewardShareAtFrame(reachedPendingExit, 366)).toBe(10_000);
    expect(
      accountCommitmentRewardShareAtFrame({ ...serving, circulationAtFrameStart: programExitCirculation }, 366),
    ).toBe(1_000_000);

    const unchangedNotice = {
      ...record,
      commitment: {
        ...record.commitment,
        change: { ...record.commitment.change, value: { ...record.commitment.change.value, noticeFrames: 365 } },
      },
    };
    const replacing = summarizeAccountCommitment({ ...input, record: unchangedNotice, frameId: 2 });
    expect(accountCommitmentRewardShareAtFrame(replacing, 365)).toBe(10_002);
    expect(accountCommitmentRewardShareAtFrame(replacing, 366)).toBe(100_002);
    expect(accountCommitmentRewardShareAtFrame(replacing, 366)).toBe(
      summarizeAccountCommitment({ ...input, record: unchangedNotice, frameId: 366 }).rewardShareParts,
    );

    const released = summarizeAccountCommitment({
      ...input,
      frameId: 4,
      circulationAtFrameStart: programExitCirculation,
    });
    expect(released.currentTerms).toBeNull();
    expect(released.rewardShareParts).toBe(1_000_000);
    expect(released.held.Argonot.eligible).toBe(7n);
  });

  it('treats a circulation-target crossing as reversible while the commitment record remains', () => {
    const account = 'synthetic-wallet';
    const record = {
      hasEnrolled: true,
      commitment: {
        initial: { noticeFrames: 365, exitCirculation: 500_000_000_000n * 1_000_000n },
        changedAtFrame: 2,
        change: { type: 'Rolling' as const },
      },
      reservedWithdrawableValueInMicrogons: 0n,
      transferInValueInMicrogons: 0n,
      transferOutValueInMicrogons: 0n,
      forfeitedEarningsInMicrogons: 0n,
      investmentHistoryBackfilledToBlock: 0,
    };
    const notices = [
      [{ args: [account, [{ type: 'Argon' as const }, 20n]] }, { amount: 10n, valueInMicrogons: 10n }],
    ] as const;
    const input = { account, defaultAccount: account, frameId: 3, record, notices, ...rewardSettings };

    const atTarget = summarizeAccountCommitment({
      ...input,
      circulationAtFrameStart: 500_000_000_000n * 1_000_000n,
    });
    expect(atTarget.currentTerms).toBeNull();
    expect(atTarget.held.Argon.eligible).toBe(10n);
    expect(atTarget.rewardShareParts).toBe(10_000);

    const afterReversal = summarizeAccountCommitment({ ...input, circulationAtFrameStart: openingCirculation });
    expect(afterReversal.currentTerms).toEqual(record.commitment.initial);
    expect(afterReversal.held.Argon.eligible).toBe(0n);
    expect(afterReversal.rewardShareParts).toBe(500_001);
  });

  it('counts a shorter notice down only until the requested rolling duration', () => {
    const account = 'synthetic-wallet';
    const record = {
      hasEnrolled: true,
      commitment: {
        initial: { noticeFrames: 365, exitCirculation: programExitCirculation },
        changedAtFrame: 1,
        change: { type: 'Shorten' as const, value: { noticeFrames: 90 } },
      },
      reservedWithdrawableValueInMicrogons: 0n,
      transferInValueInMicrogons: 0n,
      transferOutValueInMicrogons: 0n,
      forfeitedEarningsInMicrogons: 0n,
      investmentHistoryBackfilledToBlock: 0,
    };
    const input = {
      account,
      defaultAccount: account,
      record,
      notices: [],
      circulationAtFrameStart: openingCirculation,
      ...rewardSettings,
    };

    const serving = summarizeAccountCommitment({ ...input, frameId: 101 });
    expect(serving.currentTerms?.noticeFrames).toBe(265);
    expect(accountCommitmentRewardShareAtFrame(serving, 188)).toBe(487_672);
    expect(accountCommitmentRewardShareAtFrame(serving, 276)).toBe(246_577);
    expect(serving.pendingChange).toEqual({
      kind: 'shorten',
      requestedTerms: { noticeFrames: 90, exitCirculation: programExitCirculation },
      effectiveAtFrame: 276,
    });
    const shortened = previewAccountCommitmentChange(serving, {
      noticeFrames: 30,
      exitCirculation: programExitCirculation,
    });
    expect(shortened.effectiveTerms?.noticeFrames).toBe(265);
    expect(shortened.pendingChange).toEqual({
      kind: 'shorten',
      requestedTerms: { noticeFrames: 30, exitCirculation: programExitCirculation },
      effectiveAtFrame: 336,
    });

    const settled = summarizeAccountCommitment({ ...input, frameId: 276 });
    expect(settled.currentTerms?.noticeFrames).toBe(90);
    expect(settled.pendingChange).toBeUndefined();
    expect(accountCommitmentRewardShareAtFrame(serving, 276)).toBe(settled.rewardShareParts);
    expect(accountCommitmentRewardShareAtFrame(serving, 400)).toBe(settled.rewardShareParts);
  });
});

it('uses the notice-only curve and serves reduced notice without circulation changes releasing it', () => {
  const rules = { ...rewardSettings, baseRewardShareParts: 500_000, treasuryFullRewardNoticeFrames: 90 };
  for (const [noticeFrames, expected] of [
    [0, 500_000],
    [1, 505_556],
    [45, 750_000],
    [90, 1_000_000],
    [365, 1_000_000],
  ]) {
    for (const circulationAtFrameStart of [null, openingCirculation, programExitCirculation]) {
      expect(
        commitmentRewardShareParts({
          ...rules,
          terms: noticeFrames ? { noticeFrames } : null,
          circulationAtFrameStart,
        }),
      ).toBe(expected);
    }
  }
  const snapshot = summarizeAccountCommitment({
    account: 'synthetic-treasury',
    defaultAccount: 'synthetic-treasury',
    frameId: 10,
    record: {
      commitment: { initial: { noticeFrames: 90 }, changedAtFrame: 10, change: { type: 'Rolling' } },
      reservedWithdrawableValueInMicrogons: 0n,
      transferInValueInMicrogons: 100n,
      transferOutValueInMicrogons: 0n,
      forfeitedEarningsInMicrogons: 0n,
      investmentHistoryBackfilledToBlock: 0,
    },
    circulationAtFrameStart: null,
    notices: [],
    ...rules,
  });
  const exit = previewAccountCommitmentChange(snapshot, null);
  expect(exit.pendingChange).toEqual({ kind: 'replace', requestedTerms: null, effectiveAtFrame: 100 });
  const serving = { ...snapshot, currentTerms: exit.effectiveTerms, pendingChange: exit.pendingChange };
  expect(accountCommitmentRewardShareAtFrame(serving, 55)).toBe(750_000);
  expect(accountCommitmentRewardShareAtFrame(serving, 100)).toBe(500_000);
  expect(commitmentRewardShareParts({ ...rules, terms: null, circulationAtFrameStart: 0n, programEnded: true })).toBe(
    1_000_000,
  );
  expect(() => previewAccountCommitmentChange({ ...snapshot, isOperator: true }, null)).toThrow(
    'managed automatically',
  );
});

it('encodes commitment commands with the real deployed and candidate argument surfaces', async () => {
  const { Metadata, TypeRegistry } = await import('@polkadot/types');
  const { decorateExtrinsics } = await import('@polkadot/types/metadata/decorate');
  const { getOfflineRegistry } = await import('@argonprotocol/mainchain');
  const { readRuntimeSource } = await import('@argonprotocol/runtime-client/generation/readRuntimeSource');
  const { buildSetAccountCommitment } = await import('../src/AccountCommitments.js');
  for (const deployed of [true, false]) {
    const registry = deployed ? new TypeRegistry() : getOfflineRegistry();
    if (deployed)
      registry.setMetadata(
        new Metadata(registry, JSON.parse((await readRuntimeSource('1.8.2')).metadataSource!).result),
      );
    const calls = decorateExtrinsics(registry, registry.metadata, 15);
    const call = calls.accountCommitments.setCommitment;
    const setCommitment = Object.assign(
      (...args: Parameters<typeof call>) => registry.createType('Extrinsic', call(...args)),
      { meta: call.meta },
    );
    const client = {
      registry,
      tx: { accountCommitments: { setCommitment } },
    } as unknown as import('../src/MainchainClients.js').ArgonClient;
    const terms = deployed ? { noticeFrames: 90, exitCirculation: programExitCirculation } : { noticeFrames: 90 };
    const tx = buildSetAccountCommitment({ client, terms, withdrawableArgons: 0n, withdrawableArgonots: 0n });
    expect(tx.method.args).toHaveLength(deployed ? 3 : 1);
    const encoded = registry
      .createType<
        Option<PalletAccountCommitmentsCommitmentTerms | PreviousRuntimeSpec.PalletAccountCommitmentsCommitmentTerms>
      >('Option<PalletAccountCommitmentsCommitmentTerms>', tx.method.args[0])
      .unwrap();
    expect(encoded.noticeFrames.toNumber()).toBe(90);
    if ('exitCirculation' in encoded) expect(encoded.exitCirculation.toBigInt()).toBe(programExitCirculation);
    if (!deployed)
      expect(() =>
        buildSetAccountCommitment({ client, terms, withdrawableArgons: 1n, withdrawableArgonots: 0n }),
      ).toThrow('Starting-capital exclusions');
  }
});
