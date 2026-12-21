import { describe, expect, it, vi } from 'vitest';
import {
  MoveTo,
  MoveToken,
  emptyCollectAmounts,
  type IBitcoinLockConfig,
  type CollectionEstimateBasis,
} from '@argonprotocol/apps-core';
import { computed, reactive, ref, shallowReactive } from 'vue';
import { getBitcoinAlertNotices, getBitcoinLockExpiryNotices, getCollectAlertNotice } from '../lib/Alerts.ts';
import BitcoinLocks from '../lib/BitcoinLocks.ts';
import { BITCOIN_BLOCK_MILLIS } from '../lib/Env.ts';
import type { IMintingAuthorityAuthorization, IMintingAuthorityAuthorizeMetadata } from '../lib/MintingAuthorities.ts';
import { type IVaultCollectMetadata, VaultCollectBuilder } from '../lib/VaultCollectBuilder.ts';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import { AppVaultOperator } from '../../e2e/actors/AppVaultOperator.ts';
import { createLock, createBitcoinLockConfig, createStore } from './helpers/bitcoin.ts';

describe('shared collection alert', () => {
  it('shows full earnings before commitment withholding, valuing vault revenue once and ARGNOT at the completed-frame price', () => {
    const vault = createCollectBuilder(
      vaultSource({ pendingCollectRevenue: 3n, expiringCollectAmount: 2n }),
    ).getNotice();
    const earnings = {
      available: { ...emptyCollectAmounts(), bondEarnings: 1n, vaultEarnings: 1n, miningMicronots: 2n },
      collectionEstimateBasis: {
        settledGross: { ...emptyCollectAmounts(), bondEarnings: 5n, vaultEarnings: 3n, miningMicronots: 10n },
        withheldToDate: emptyCollectAmounts(),
        pendingBidCostRecovery: { ...emptyCollectAmounts(), miningEarnings: 100n },
        partialReasons: [],
      },
      hasPoolPositions: false,
      canSettlePoolEarnings: false,
      earningsStartFrame: 1,
      hasMoreIndexedEarnings: false,
    };
    expect(getCollectAlertNotice({ vault, earnings, isCollecting: false })).toMatchObject({
      earningsAmountMicrogons: 8n,
      earningsAmountMicronots: 10n,
      earningsValueMicrogons: undefined,
      expiringCollectAmount: 2n,
      amountAtRiskMicrogons: 2n,
    });
    expect(getCollectAlertNotice({ vault: null, earnings, isCollecting: false })?.earningsAmountMicrogons).toBe(8n);
    expect(
      getCollectAlertNotice({ vault, earnings, argonotPriceMicrogons: 2_000_000n, isCollecting: false }),
    ).toMatchObject({
      earningsAmountMicrogons: 8n,
      earningsAmountMicronots: 10n,
      earningsValueMicrogons: 28n,
    });
  });

  it('does not turn crosschain approvals or authorization tips into a Collect alert', () => {
    const source = vaultSource({
      globalCouncilPendingApprovals: 2,
      pendingMintingAuthorizations: [
        {
          moveToken: MoveToken.ARGN,
          mintingAuthorityTip: 25n,
          mintingAuthorityTipShare: 25n,
          mintingAuthorityTipValueMicrogons: 25n,
        },
      ],
      pendingCollectTxInfo: {
        tx: {
          metadataJson: {
            vaultId: 1,
            actionType: 'approveCouncil',
            expectedCollectRevenue: 0n,
            cosignedReleases: [],
            moveTo: MoveTo.DefaultArgon,
          },
        },
      },
    });
    const vault = createCollectBuilder(source).getNotice();
    expect(vault?.isProcessing).toBe(true);
    expect(getCollectAlertNotice({ vault, isCollecting: false })).toBeNull();
  });

  it('shows a Collect alert only when pending estimates become actionable', () => {
    const basis: CollectionEstimateBasis = {
      settledGross: emptyCollectAmounts(),
      withheldToDate: emptyCollectAmounts(),
      pendingBidCostRecovery: emptyCollectAmounts(),
      partialReasons: ['pending-mining-rewards'],
    };
    const earnings = shallowReactive({
      collectionEstimateBasis: basis,
      hasPoolPositions: true,
      canSettlePoolEarnings: false,
      hasMoreIndexedEarnings: false,
    });
    const notice = computed(() => getCollectAlertNotice({ vault: null, earnings, isCollecting: false }));
    expect(notice.value).toBeNull();

    const vault = createCollectBuilder(
      vaultSource({
        pendingCosignLocksById: new Map([[11, { targetValue: 5n }]]),
      }),
    ).getNotice();
    expect(getCollectAlertNotice({ vault, earnings, isCollecting: false })).toMatchObject({
      signatureCount: 1,
      hasUnsettledEarnings: false,
    });

    earnings.collectionEstimateBasis = { ...basis, settledGross: { ...emptyCollectAmounts(), bondEarnings: 5n } };
    expect(notice.value).toMatchObject({
      earningsAmountMicrogons: 5n,
      hasUnsettledEarnings: true,
    });

    earnings.collectionEstimateBasis = { ...basis, partialReasons: ['pending-pool-settlement'] };
    earnings.canSettlePoolEarnings = true;
    expect(notice.value).toMatchObject({ earningsAmountMicrogons: 0n, hasUnsettledEarnings: true });
  });

  it('keeps a live alert pending through collection and clears it after completion, including accounts with a pool position', () => {
    const earnings = shallowReactive({
      available: { ...emptyCollectAmounts(), bondEarnings: 5n },
      collectionEstimateBasis: {
        settledGross: { ...emptyCollectAmounts(), bondEarnings: 5n },
        withheldToDate: emptyCollectAmounts(),
        pendingBidCostRecovery: emptyCollectAmounts(),
        partialReasons: [],
      },
      hasPoolPositions: true,
      canSettlePoolEarnings: false,
      earningsStartFrame: 1,
      hasMoreIndexedEarnings: false,
    });
    const isCollecting = ref(false);
    const notice = computed(() => getCollectAlertNotice({ vault: null, earnings, isCollecting: isCollecting.value }));
    expect(notice.value?.earningsAmountMicrogons).toBe(5n);
    isCollecting.value = true;
    earnings.available = emptyCollectAmounts();
    earnings.collectionEstimateBasis = { ...earnings.collectionEstimateBasis, settledGross: emptyCollectAmounts() };
    expect(notice.value?.isCollecting).toBe(true);
    isCollecting.value = false;
    expect(notice.value).toBeNull();

    // A zero-payment Collect can still be needed to advance a bounded quantity queue.
    earnings.hasMoreIndexedEarnings = true;
    expect(notice.value?.hasUnsettledEarnings).toBe(true);
    earnings.hasMoreIndexedEarnings = false;
    expect(notice.value).toBeNull();
  });

  it('preserves deployed-runtime vault collection and Bitcoin signing deadlines', () => {
    const vault = createCollectBuilder(
      vaultSource({
        pendingCollectRevenue: 42n,
        expiringCollectAmount: 7n,
        nextCollectDueDate: 1234,
        nextCosignDueDate: 5678,
        pendingCosignLocksById: new Map([[11, { targetValue: 50n }]]),
      }),
    ).getNotice();
    expect(getCollectAlertNotice({ vault, isCollecting: false })).toMatchObject({
      earningsAmountMicrogons: 42n,
      signatureCount: 1,
      nextCollectDueDate: 1234,
      nextCosignDueDate: 5678,
      amountAtRiskMicrogons: 57n,
    });
  });
});

describe('VaultCollectBuilder.getNotice', () => {
  it('keeps the collect plan visible while a collect step is in flight', () => {
    const notice = createCollectBuilder(
      vaultSource({
        pendingCollectRevenue: 42n,
        expiringCollectAmount: 7n,
        pendingCollectTxInfo: {
          tx: {
            metadataJson: {
              vaultId: 1,
              actionType: 'approveCouncil',
              expectedCollectRevenue: 0n,
              cosignedReleases: [],
              moveTo: MoveTo.VaultingSecurity,
            },
          },
        },
        pendingCosignLocksById: new Map([[11, { targetValue: 50n }]]),
        globalCouncilPendingApprovals: 1,
        pendingMintingAuthorizations: [
          {
            moveToken: MoveToken.ARGNOT,
            mintingAuthorityTip: 1_000n,
            mintingAuthorityTipShare: 100n,
            mintingAuthorityTipValueMicrogons: 25n,
          },
          {
            moveToken: MoveToken.ARGN,
            mintingAuthorityTip: 15n,
            mintingAuthorityTipShare: 15n,
            mintingAuthorityTipValueMicrogons: 15n,
          },
          {
            moveToken: MoveToken.ARGN,
            mintingAuthorityTip: 10n,
            mintingAuthorityTipShare: 10n,
            mintingAuthorityTipValueMicrogons: 10n,
          },
        ],
        nextCollectDueDate: 1234,
        nextCosignDueDate: 5678,
      }),
    ).getNotice();

    expect(notice).toEqual({
      isProcessing: true,
      collectRevenue: 42n,
      expiringCollectAmount: 7n,
      nextCollectDueDate: 1234,
      signatureCount: 1,
      orphanSignatureCount: 0,
      nextCosignDueDate: 5678,
      councilApprovalCount: 1,
      authorizedTransferCount: 3,
      authorizedTransferRewardAmount: 50n,
      pendingAuthorizedTransferCount: 0,
      pendingAuthorizedTransferRewardAmount: 0n,
      signaturePenalty: 50n,
      earningsAmountMicrogons: 42n,
      amountAtRiskMicrogons: 57n,
      transactionCount: 4,
      processing: {
        actionType: 'approveCouncil',
        collectRevenue: 0n,
        signatureCount: 0,
        councilApprovalCount: 0,
      },
    });
  });

  it('surfaces council approvals and minting authorizations without bitcoin or revenue work', () => {
    const notice = createCollectBuilder(
      vaultSource({
        globalCouncilPendingApprovals: 2,
        pendingMintingAuthorizations: [
          {
            moveToken: MoveToken.ARGNOT,
            mintingAuthorityTip: 1_000n,
            mintingAuthorityTipShare: 100n,
            mintingAuthorityTipValueMicrogons: 25n,
          },
        ],
      }),
    ).getNotice();

    expect(notice).toEqual({
      isProcessing: false,
      collectRevenue: 0n,
      expiringCollectAmount: 0n,
      nextCollectDueDate: 0,
      signatureCount: 0,
      orphanSignatureCount: 0,
      nextCosignDueDate: 0,
      councilApprovalCount: 2,
      authorizedTransferCount: 1,
      authorizedTransferRewardAmount: 25n,
      pendingAuthorizedTransferCount: 0,
      pendingAuthorizedTransferRewardAmount: 0n,
      signaturePenalty: 0n,
      earningsAmountMicrogons: 0n,
      amountAtRiskMicrogons: 0n,
      transactionCount: 2,
      processing: undefined,
    });
  });

  it('returns null when there is nothing to collect or sign', () => {
    expect(createCollectBuilder(vaultSource()).getNotice()).toBeNull();
  });

  it('keeps the snapshot-valued tip share while an ARGNOT authorization is processing', () => {
    const metadataJson: IMintingAuthorityAuthorizeMetadata = {
      actionType: 'authorizeTransfer',
      authorizations: [
        {
          authorityIndex: 0,
          transferId: '0xtransfer',
          mintingAuthorityTip: 1_250_000n,
          mintingAuthorityTipShare: 500_000n,
          mintingAuthorityTipValueMicrogons: 2_000_000n,
          microgonCollateral: 0n,
          micronotCollateral: 2_000_000n,
        },
      ],
    };
    const notice = createCollectBuilder(
      vaultSource({
        pendingMintingAuthorizeTxInfosByTransferId: new Map([
          [
            '0xtransfer',
            {
              isPostProcessed: false,
              tx: { id: 1, metadataJson },
            },
          ],
        ]),
      }),
    ).getNotice();

    expect(notice?.pendingAuthorizedTransferCount).toBe(1);
    expect(notice?.pendingAuthorizedTransferRewardAmount).toBe(2_000_000n);
  });

  it('surfaces orphan release signatures without other vault work', () => {
    const notice = createCollectBuilder(
      vaultSource({
        pendingOrphanCosignCount: 2,
      }),
    ).getNotice();

    expect(notice?.signatureCount).toBe(2);
    expect(notice?.orphanSignatureCount).toBe(2);
    expect(notice?.transactionCount).toBe(1);
  });

  it('keeps a release from the Vault owner available for explicit collect approval', () => {
    const source = vaultSource({ pendingCosignLocksById: new Map([[11, { targetValue: 50n }]]) });
    const notice = createCollectBuilder(source, new Set([11])).getNotice();

    expect(notice?.signatureCount).toBe(1);
    expect(notice?.transactionCount).toBe(1);
  });

  it('marks revenue collection as processing only when the active submission is collecting revenue', () => {
    const notice = createCollectBuilder(
      vaultSource({
        pendingCollectRevenue: 42n,
        pendingCollectTxInfo: {
          tx: {
            metadataJson: {
              vaultId: 1,
              actionType: 'collectRevenue',
              expectedCollectRevenue: 42n,
              cosignedReleases: [],
              cosignedOrphanUtxos: [],
              moveTo: MoveTo.VaultingSecurity,
            },
          },
        },
      }),
    ).getNotice();

    expect(notice?.isProcessing).toBe(true);
    expect(notice?.processing).toEqual({
      actionType: 'collectRevenue',
      collectRevenue: 42n,
      signatureCount: 0,
      councilApprovalCount: 0,
    });
  });
});

describe('AppVaultOperator vault alert poller', () => {
  it('submits orphan signatures through the vault alert collect path', async () => {
    const subscribe = vi.fn().mockResolvedValue(undefined);
    const source = vaultSource({ pendingOrphanCosignCount: 1 });
    const collectBuilder = createCollectBuilder(source);
    const getNotice = vi.spyOn(collectBuilder, 'getNotice');
    const collect = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        source.data.pendingOrphanCosignCount = 0;
        return { waitForPostProcessing: Promise.resolve() };
      });
    const actor = Object.assign(Object.create(AppVaultOperator.prototype), {
      myVault: { subscribe, collectBuilder },
      collect: { collectVault: collect },
    }) as AppVaultOperator;

    const abortController = new AbortController();
    const poller = actor.pollVaultAlerts({ signal: abortController.signal, pollMs: 1 });
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2));
    abortController.abort();
    await poller;

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(getNotice).toHaveBeenCalled();
    expect(collect).toHaveBeenCalledWith({ moveTo: MoveTo.DefaultArgon });
  });
});

describe('getBitcoinLockExpiryNotices', () => {
  it('waits for first publication and keeps notices current during refresh', () => {
    const funded = createLock({
      uuid: 'published-renewal',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01',
    });
    const source = bitcoinSource({ locks: [] });
    source.data = reactive(source.data);
    source.data.financialRevision = 0;
    source.data.readiness = 'loading';
    const notices = computed(() => getBitcoinLockExpiryNotices(source));
    expect(notices.value).toEqual([]);

    // Loading durable records does not publish the current-state snapshot.
    source.data.locksByLockId[7] = funded;
    expect(notices.value).toEqual([]);

    source.data.financialRevision = 1;
    source.data.readiness = 'ready';
    expect(notices.value.map(({ lock }) => lock.lockId)).toEqual([7]);

    source.data.readiness = 'loading';
    expect(notices.value.map(({ lock }) => lock.lockId)).toEqual([7]);

    source.data.locksByLockId[7].fundedSatoshis = 0n;
    source.data.financialRevision = 2;
    expect(notices.value).toEqual([]);
  });

  it.each([
    { network: 'dev', ticksPerFrame: 10, warningBlocks: 30 },
    { network: 'mainnet', ticksPerFrame: 1_440, warningBlocks: 4_320 },
  ])('uses 30 financial frames on $network and excludes a freshly renewed lock', ({ ticksPerFrame, warningBlocks }) => {
    const dayMillis = 24 * 60 * 60 * 1_000;
    const oracleBitcoinBlockHeight = 500;
    const atWindow = createLock({
      uuid: 'window',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01',
    });
    atWindow.scriptDetails!.vaultClaimHeight = oracleBitcoinBlockHeight + warningBlocks;
    const outsideWindow = {
      ...atWindow,
      uuid: 'outside',
      lockId: 8,
      scriptDetails: { ...atWindow.scriptDetails!, vaultClaimHeight: atWindow.scriptDetails!.vaultClaimHeight + 1 },
    };
    const overdue = {
      ...atWindow,
      uuid: 'overdue',
      lockId: 9,
      scriptDetails: {
        ...atWindow.scriptDetails!,
        vaultClaimHeight: oracleBitcoinBlockHeight + 1,
      },
    };
    const now = Date.UTC(2026, 11, 7);
    const source = bitcoinSource({
      locks: [
        outsideWindow,
        atWindow,
        overdue,
        {
          ...atWindow,
          lockId: 16,
          renewedFromLockId: 6,
          scriptDetails: { ...atWindow.scriptDetails!, vaultClaimHeight: oracleBitcoinBlockHeight + 52_560 },
        },
        { ...atWindow, lockId: 10, fundedSatoshis: 0n },
        { ...atWindow, lockId: 11, status: BitcoinLockStatus.LockPendingFunding },
        { ...atWindow, lockId: 12, activeReleaseId: 'release' },
        { ...atWindow, lockId: 13, isHistoryRecoveryPending: true },
        { ...atWindow, lockId: 14, removalReason: 'spent' },
        { ...atWindow, lockId: 15, scriptDetails: undefined },
      ],
      oracleBitcoinBlockHeight,
      config: createBitcoinLockConfig({ ticksPerFrame, ticksPerBitcoinBlock: 10n }),
      unlockDeadlines: {
        7: now + 20 * dayMillis,
        8: now + 20 * dayMillis + BITCOIN_BLOCK_MILLIS,
        9: now - 9 * dayMillis,
      },
    });

    const notices = getBitcoinLockExpiryNotices(source);
    expect(notices.map(({ lock, actionDueAt }) => [lock.lockId, actionDueAt])).toEqual([
      [9, now - 9 * dayMillis],
      [7, now + 20 * dayMillis],
    ]);
  });
});

describe('getBitcoinAlertNotices', () => {
  it('removes both old expiry alerts and retains failed unlocks', () => {
    const now = Date.now();
    const source = bitcoinSource({
      locks: [
        lock(2, { status: BitcoinLockStatus.LockIsProcessingOnArgon }),
        lock(14),
        lock(13, { status: BitcoinLockStatus.LockFunded }),
        lock(11, { status: BitcoinLockStatus.LockFunded }),
      ],
      releaseErrorsByLockId: { 11: 'vault cosign failed' },
      releaseStates: { 11: { isReleaseStatus: true } },
      unlockDeadlines: { 13: now + 24 * 60 * 60 * 1_000 },
      fundingDeadlines: { 14: now + BITCOIN_BLOCK_MILLIS },
    });

    expect(getBitcoinAlertNotices(source).map(({ kind, lock }) => [kind, lock.lockId])).toEqual([
      ['unlockNeedsAttention', 11],
    ]);
  });
});

function vaultSource(
  data: Partial<{
    pendingCollectRevenue: bigint;
    expiringCollectAmount: bigint;
    pendingCollectTxInfo: {
      tx: {
        metadataJson: IVaultCollectMetadata;
      };
    } | null;
    pendingMintingAuthorizeTxInfosByTransferId: Map<
      string,
      {
        isPostProcessed: boolean;
        tx: {
          id: number;
          metadataJson: IMintingAuthorityAuthorizeMetadata;
        };
      }
    >;
    globalCouncilPendingApprovals: number;
    pendingMintingAuthorizations: Array<
      Pick<
        IMintingAuthorityAuthorization,
        'moveToken' | 'mintingAuthorityTip' | 'mintingAuthorityTipShare' | 'mintingAuthorityTipValueMicrogons'
      >
    >;
    pendingCosignLocksById: Map<number, { targetValue: bigint }>;
    pendingOrphanCosignCount: number;
    myPendingBitcoinCosignTxInfosByLockId: Map<number, unknown>;
    nextCollectDueDate: number;
    nextCosignDueDate: number;
  }> = {},
) {
  return {
    createdVault: { securitization: 10_000n },
    globalCouncil: {
      data: {
        pendingApprovals: Array.from({ length: data.globalCouncilPendingApprovals ?? 0 }, () => ({})),
      },
    },
    mintingAuthorities: {
      data: {
        authorities: [],
        pendingMintingAuthorizations: data.pendingMintingAuthorizations ?? [],
        pendingMintingAuthorizeTxInfosByTransferId: data.pendingMintingAuthorizeTxInfosByTransferId ?? new Map(),
      },
    },
    data: {
      pendingCollectRevenue: 0n,
      expiringCollectAmount: 0n,
      pendingCollectTxInfo: null,
      pendingCosignLocksById: new Map(),
      pendingOrphanCosignCount: 0,
      pendingRollovers: [],
      myPendingBitcoinCosignTxInfosByLockId: new Map(),
      nextCollectDueDate: 0,
      nextCosignDueDate: 0,
      ...data,
    },
  };
}

function createCollectBuilder(source: ReturnType<typeof vaultSource>, ownLockIds = new Set<number>()) {
  return new VaultCollectBuilder({
    createdVault: source.createdVault,
    bitcoinLocks: {
      getLockById: (lockId: number) => (ownLockIds.has(lockId) ? { lockId } : undefined),
      cooperativeReleases: { data: { requests: [] } },
    },
    globalCouncil: source.globalCouncil,
    mintingAuthorities: source.mintingAuthorities,
    data: source.data,
  } as any);
}

function bitcoinSource(args: {
  locks: IBitcoinLockRecord[];
  releaseErrorsByLockId?: Record<number, string>;
  releaseStates?: Record<number, { isReleaseStatus: boolean }>;
  unlockDeadlines?: Record<number, number>;
  oracleBitcoinBlockHeight?: number;
  fundingDeadlines?: Record<number, number>;
  config?: IBitcoinLockConfig;
}) {
  const source = createStore();
  Object.defineProperties(
    source,
    Object.getOwnPropertyDescriptors({
      config: args.config ?? createBitcoinLockConfig({ securitizationHoldBlocks: 12 }),
      getLockById: (lockId: number) => args.locks.find(lock => lock.lockId === lockId),
      data: {
        financialRevision: 1,
        readiness: 'ready',
        locksByLockId: Object.fromEntries(args.locks.map(lock => [lock.lockId, lock])),
        pendingLocks: [],
        oracleBitcoinBlockHeight: args.oracleBitcoinBlockHeight ?? 500,
      },
      releases: {
        getActiveForLock: (lock: IBitcoinLockRecord) => {
          const statusError = args.releaseErrorsByLockId?.[lock.lockId ?? 0];
          return statusError ? { statusError } : undefined;
        },
        getLatestForLock: () => undefined,
      },
      getLockUnlockReleaseState: (lock: IBitcoinLockRecord) =>
        args.releaseStates?.[lock.lockId ?? 0] ?? { isReleaseStatus: false },
      isLockFunded: (lock: IBitcoinLockRecord) => lock.status === BitcoinLockStatus.LockFunded,
      unlockDeadlineTime: (lock: IBitcoinLockRecord) => args.unlockDeadlines?.[lock.lockId ?? 0] ?? 0,
      getSecuritizationHoldExpirationTime: (lock: IBitcoinLockRecord) => {
        if (
          lock.scriptDetails?.createdAtHeight === undefined ||
          lock.securitizationHoldExpirationBitcoinHeight === undefined
        ) {
          throw new Error('Bitcoin lock funding terms are unavailable.');
        }
        return args.fundingDeadlines?.[lock.lockId ?? 0] ?? 0;
      },
    }),
  );
  return source;
}

function lock(lockId: number, overrides: Partial<IBitcoinLockRecord> = {}): IBitcoinLockRecord {
  return {
    lockId,
    status: BitcoinLockStatus.LockPendingFunding,
    scriptDetails: { createdAtHeight: 1 } as IBitcoinLockRecord['scriptDetails'],
    securitizationHoldExpirationBitcoinHeight: 13,
    createdAt: new Date(`2026-01-${String(lockId).padStart(2, '0')}T00:00:00Z`),
    ...overrides,
  } as IBitcoinLockRecord;
}
