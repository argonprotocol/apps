import { createTestDb } from './helpers/db.ts';
import { describe, expect, it, vi } from 'vitest';
import {
  AccountEventsFilter,
  createDeferred,
  type ArgonQueryClient,
  type AccountCommitmentSnapshot,
  type IBlockHeaderInfo,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { WalletForArgon } from '../lib/WalletForArgon.ts';
import { SyncStateKeys } from '../lib/db/SyncStateTable.ts';
import { WalletFinancials } from '../lib/financials/WalletBalances.ts';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { Metadata } from '@polkadot/types';
import { decorateConstants } from '@polkadot/types/metadata/decorate';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { toHistoricalEvent } from '@argonprotocol/runtime-client/events';
import { computed, shallowRef, shallowReactive } from 'vue';
import { getCollectAlertNotice } from '../lib/Alerts.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { createHistoricalEventData } from '../../indexer/__test__/helpers/historicalEvents.ts';

vi.mock('../stores/mainchain.ts', () => ({
  getFinalizedClient: async () => runtimeClient({ query: {}, registry: getOfflineRegistry() }),
}));

describe('WalletsForArgon live balance tracking', () => {
  it('refreshes mining payouts on a new quote and expiry while ignoring referral accrual', async () => {
    const db = await createTestDb();
    const registry = getOfflineRegistry();
    const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
    const constants = decorateConstants(registry, metadata.asLatest, metadata.version);
    const settings = runtimeClient({ registry, consts: constants, query: {} }).consts;
    const account = registry.createType('AccountId32', new Uint8Array(32).fill(21)).toString();
    const expiry = 102 + settings.priceIndex.maxDowntimeTicksBeforeReset + 1;
    const headers = [100, 102, expiry - 1, expiry, expiry + 1].map((tick, index) => ({
      ...blockHeader(index, String(index)),
      parentHash: `0x${index - 1}`,
      frameId: 8,
      tick,
    }));
    const blockWatch = {
      bestBlockHeader: headers[0],
      latestHeaders: headers,
      getApi: async () => api,
      getEvents: async (header: IBlockHeaderInfo): Promise<RuntimeSystemEventRecord[]> => {
        if (header.blockNumber === 2)
          return [
            {
              event: {
                section: 'operationalAccounts',
                method: 'OperationalRewardEarned',
                data: { account, rewardKind: { type: 'Certification' }, amount: 10n },
              },
              phase: { type: 'ApplyExtrinsic', value: 0 },
              topics: [],
            },
          ];
        if (header.blockNumber === 1 || header.blockNumber === 4)
          return [
            {
              event: { section: 'priceIndex', method: 'NewIndex', data: {} },
              phase: { type: 'ApplyExtrinsic', value: 0 },
              topics: [],
            },
          ];
        return [];
      },
    };
    let quoteTick: number | undefined;
    const position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      miningCostBasisMicrogons: 90n * BigInt(settings.miningSlot.framesPerMiningTerm),
      pendingMiningRewards: [null, { frameId: 7, microgons: 80n, micronots: 10n }],
    });
    const positionReads = vi.fn(async (addresses: readonly string[]) =>
      addresses.map(address => (address === account ? position : null)),
    );
    const balances = balanceApi(100n);
    const api = {
      registry,
      consts: constants,
      query: {
        ...balances.query,
        balances: { holds: { multi: async (addresses: readonly string[]) => addresses.map(() => []) } },
        ownership: {
          ...balances.query.ownership,
          holds: { multi: async (addresses: readonly string[]) => addresses.map(() => []) },
        },
        accountCommitments: { activated: async () => registry.createType('bool', false) },
        treasuryPositions: {
          ...balances.query.treasuryPositions,
          positionsByAccount: { multi: positionReads },
          miningMintIndex: async () =>
            registry.createType('PalletTreasuryPositionsMiningMintIndexState', { lastProcessedFrame: 7 }),
          miningArgonotPriceByFrame: {
            multi: async () => [registry.createType('Option<PalletTreasuryPositionsMiningArgonotFrame>', null)],
          },
        },
        priceIndex: {
          historicArgonotAverageByFrame: async () => registry.createType('BTreeMap<u64,u128>'),
          current: async () =>
            registry.createType(
              'Option<ArgonPrimitivesPriceIndex>',
              quoteTick === undefined
                ? null
                : { argonUsdPrice: 10n ** 18n, argonotUsdPrice: 2n * 10n ** 18n, tick: quoteTick },
            ),
        },
      },
    };
    const wallets = createWallets(db, blockWatch);
    wallets.configureDefaultArgonWallet(account);
    wallets.deferredLoading.resolve();
    const readEarnings = async (header: IBlockHeaderInfo) => {
      const { accounts } = await wallets.readAccountSnapshot({ api: api as unknown as ArgonQueryClient, header });
      return accounts[0].earnings!.available;
    };
    try {
      await wallets.loadBalancesAt(headers[0]);
      let available = await readEarnings(headers[0]);
      let refresh = Promise.resolve();
      wallets.events.on('earnings:changed', header => {
        refresh = readEarnings(header).then(value => {
          available = value;
        });
      });
      const advance = async (header: (typeof headers)[number]) => {
        blockWatch.bestBlockHeader = header;
        await wallets.loadBalancesAt(header);
        await refresh;
      };

      expect(available).toMatchObject({ miningEarnings: 0n, miningMicronots: 0n });
      quoteTick = 102;
      await advance(headers[1]);
      expect(available).toMatchObject({ miningEarnings: 0n, miningMicronots: 5n });

      const readsBeforeReferral = positionReads.mock.calls.length;
      await advance(headers[2]);
      expect(available).toMatchObject({ miningEarnings: 0n, miningMicronots: 5n });
      expect(positionReads).toHaveBeenCalledTimes(readsBeforeReferral);

      await advance(headers[3]);
      expect(available).toMatchObject({ miningEarnings: 0n, miningMicronots: 0n });

      quoteTick = headers[4].tick;
      await advance(headers[4]);
      expect(available).toMatchObject({ miningEarnings: 0n, miningMicronots: 5n });
    } finally {
      await wallets.close();
      await db.close();
    }
  });

  it('preserves commitment state through a failed refresh and publishes repaired state on a frame turn', async () => {
    let finalized = blockHeader(10, 'finalized');
    const wallets = createWallets(
      {},
      {
        getEventsWithSpec: async () => ({ events: [], api: {} }),
        getLatestFinalizedSnapshot: async () => ({ block: finalized, api: {} }),
      },
    );
    wallets.data = shallowReactive(wallets.data);
    const address = wallets.defaultArgonWallet.address;
    const snapshots = new Map<string, AccountCommitmentSnapshot>([
      [address, { status: 'not-activated', defaultAccount: address, rewardShareParts: 1_000_000 }],
    ]);
    const read = vi.spyOn(wallets, 'readAccountCommitments').mockResolvedValue(snapshots);
    const status = computed(() => wallets.data.commitmentSnapshots.get(address)?.status);
    await wallets.refreshCommitment();
    expect(status.value).toBe('not-activated');

    read.mockRejectedValueOnce(new Error('RPC connection interrupted'));
    await wallets.refreshCommitment();
    expect(wallets.data.commitmentSnapshots).toBe(snapshots);
    expect(status.value).toBe('not-activated');
    expect(wallets.data.commitmentError).toBe('RPC connection interrupted');

    const processBlock = (
      wallets as unknown as { processFinalizedBlock(block: IBlockHeaderInfo): Promise<void> }
    ).processFinalizedBlock.bind(wallets);
    await processBlock({ ...finalized, frameId: 1 });

    const delayed = createDeferred<Map<string, AccountCommitmentSnapshot>>();
    const started = createDeferred();
    read.mockImplementationOnce(() => {
      started.resolve();
      return delayed.promise;
    });
    const refreshed = wallets.refreshCommitment();
    await started.promise;
    expect(wallets.data.isCommitmentLoading).toBe(true);

    // A finalized frame turn must not disappear into the older in-flight read.
    finalized = { ...blockHeader(11, 'frame-2'), frameId: 2 };
    const updated = new Map<string, AccountCommitmentSnapshot>([
      [address, { status: 'history-incomplete', defaultAccount: address }],
    ]);
    read.mockResolvedValueOnce(updated);
    await processBlock(finalized);
    delayed.resolve(new Map(snapshots));
    await refreshed;
    await vi.waitFor(() => expect(status.value).toBe('history-incomplete'));
    expect(wallets.data.commitmentObservation?.blockNumber).toBe(11);
    expect(wallets.data.commitmentError).toBe('');

    // A failed catch-up keeps the last valid map until the existing Retry succeeds.
    const beforeNextFrame = createDeferred<Map<string, AccountCommitmentSnapshot>>();
    const nextStarted = createDeferred();
    read.mockImplementationOnce(() => {
      nextStarted.resolve();
      return beforeNextFrame.promise;
    });
    const pending = wallets.refreshCommitment();
    await nextStarted.promise;
    finalized = { ...blockHeader(12, 'frame-3'), frameId: 3 };
    wallets.finalizedBlock = finalized;
    read.mockRejectedValueOnce(new Error('RPC connection interrupted'));
    await processBlock(finalized);
    beforeNextFrame.resolve(updated);
    await pending;
    await vi.waitFor(() => expect(wallets.data.isCommitmentLoading).toBe(false));
    expect(wallets.data.commitmentSnapshots).toBe(updated);
    expect(status.value).toBe('history-incomplete');
    expect(wallets.data.commitmentError).toBe('RPC connection interrupted');
    expect(wallets.data.commitmentObservation?.blockNumber).toBe(11);

    read.mockResolvedValueOnce(snapshots);
    await wallets.refreshCommitment();
    expect(status.value).toBe('not-activated');
    expect(wallets.data.commitmentObservation?.blockNumber).toBe(12);
    expect(wallets.data.commitmentError).toBe('');
  });

  it.each([
    ['balances', 'Argon'],
    ['ownership', 'Argonot'],
  ] as const)('refreshes refunded %s withdrawal funds within the same frame', async (section, asset) => {
    const registry = getOfflineRegistry();
    const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
    const constants = decorateConstants(registry, metadata.asLatest, metadata.version);
    const address = '5default';
    let refunded = false;
    const api = runtimeClient({
      registry,
      consts: constants,
      query: {
        accountSecurity: { managedWalletOwnerByAccount: async () => null },
        operationalAccounts: {
          operationalAccounts: async () => null,
          operationalAccountBySubAccount: async () => null,
        },
        accountCommitments: {
          activated: async () => true,
          commitmentsByDefaultAccount: async () => ({
            hasEnrolled: true,
            commitment: {
              initial: { noticeFrames: 30, exitCirculation: 1_000_000_000_000_000_000n },
              changedAtFrame: 1,
              change: { type: 'Rolling' },
            },
            reservedWithdrawableValueInMicrogons: 25n,
            transferInValueInMicrogons: 25n,
            transferOutValueInMicrogons: 0n,
            forfeitedEarningsInMicrogons: 0n,
            investmentHistoryBackfilledToBlock: 0,
          }),
          investmentHistoryBackfilledToBlock: async () => 0,
          circulationAtFrameStart: async () => 100n,
          withdrawableFundsByAccountAndMaturityFrame: Object.assign(async () => null, {
            entries: async (account: string) => {
              if (!refunded || account !== address) return [];
              return [[{ args: [account, [{ type: asset }, 1n]] }, { amount: 25n, valueInMicrogons: 25n }]];
            },
          }),
        },
        miningSlot: { nextFrameId: async () => 2 },
      },
    });
    let finalized = { ...blockHeader(10, 'before-refund'), frameId: 1 };
    let events: RuntimeSystemEventRecord[] = [];
    const wallets = createWallets(
      {},
      {
        getEventsWithSpec: async () => ({ events, api }),
        getLatestFinalizedSnapshot: async () => ({ block: finalized, api }),
      },
    );
    wallets.data = shallowReactive(wallets.data);
    const eligible = computed(() => {
      const snapshot = wallets.data.commitmentSnapshots.get(address);
      return snapshot?.status === 'ready' ? snapshot.held[asset].eligible : undefined;
    });

    try {
      await wallets.refreshCommitment();
      await wallets['processFinalizedBlock'](finalized);
      expect(eligible.value).toBe(0n);
      const hold = {
        event: {
          section,
          method: 'Held' as const,
          data: {
            who: address,
            amount: 25n,
            reason: { type: 'AccountCommitments' as const, value: { type: 'WithdrawableFunds' as const } },
          },
        },
        phase: { type: 'ApplyExtrinsic' as const, value: 0 },
        topics: [],
      };

      events = [{ ...hold, event: { ...hold.event, data: { ...hold.event.data, who: '5other' } } }];
      finalized = { ...blockHeader(11, 'other-account'), frameId: 1 };
      await wallets['processFinalizedBlock'](finalized);
      events = [
        {
          ...hold,
          event: {
            ...hold.event,
            data: { ...hold.event.data, reason: { type: 'Vaults', value: { type: 'EnterVault' } } },
          },
        },
      ];
      finalized = { ...blockHeader(12, 'other-hold'), frameId: 1 };
      await wallets['processFinalizedBlock'](finalized);
      expect(wallets.data.commitmentObservation?.blockNumber).toBe(10);

      refunded = true;
      events = [hold];
      finalized = { ...blockHeader(13, 'refund'), frameId: 1 };
      await wallets['processFinalizedBlock'](finalized);
      await vi.waitFor(() => expect(eligible.value).toBe(25n));
      expect(wallets.data.commitmentObservation?.blockNumber).toBe(13);
      expect(wallets.data.commitmentError).toBe('');
    } finally {
      await wallets.close();
    }
  });

  it('publishes an ID-only pool report that races the first membership snapshot', async () => {
    const db = await createTestDb();
    const keys = createMockWalletKeys();
    const registry = getOfflineRegistry();
    const position = { positionManager: `0x${'33'.repeat(20)}`, uniswapNftId: 1n };
    const headers = [0, 1].map(index => ({
      ...blockHeader(index, String(index)),
      parentHash: `0x${index - 1}`,
      frameId: 8,
      blockTime: 8_000 + index * 500,
    }));
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const initialApi = {
      registry,
      consts: {
        treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 32) },
        stabilizerPools: { claimWindowFrames: registry.createType('u32', 10) },
      },
      query: {
        ...balanceApi(100n).query,
        treasuryPositions: {
          earningsIndexes: async () => registry.createType('PalletTreasuryPositionsEarningsIndexState', {}),
          miningMintIndex: async () => registry.createType('PalletTreasuryPositionsMiningMintIndexState', {}),
          positionsByAccount: {
            multi: async (addresses: string[]) => {
              started.resolve();
              await release.promise;
              return addresses.map(address =>
                registry.createType(
                  'Option<PalletTreasuryPositionsPosition>',
                  address === keys.defaultArgonAddress ? {} : null,
                ),
              );
            },
          },
        },
        stabilizerPools: {
          positionIdsByAccount: {
            multi: async (addresses: string[]) =>
              addresses.map(address =>
                registry.createType(
                  'Vec<PalletStabilizerPoolsStabilizerPoolPositionId>',
                  address === keys.defaultArgonAddress ? [position] : [],
                ),
              ),
          },
          stabilizerPoolRegistrations: {
            multi: async () => [
              registry.createType('Option<PalletStabilizerPoolsStabilizerPoolRegistration>', {
                Enrolled: { firstEligibleFrameId: 6, nextClaimFrameId: 6 },
              }),
            ],
          },
          positionCheckpoints: {
            multi: async () => [
              registry.createType('Option<PalletStabilizerPoolsPositionCheckpoint>', {
                beneficiary: keys.defaultArgonAddress,
                maintainedSinceBlock: { timestampMillis: 5_000 },
                provenThroughBlock: { timestampMillis: 8_000 },
              }),
            ],
          },
          positionContinuations: {
            multi: async () => [registry.createType('PalletStabilizerPoolsPositionContinuation', {})],
          },
          stabilizerPoolFrameStartMillis: async () =>
            registry.createType('BTreeMap<u64, u64>', { 6: 6_000, 7: 7_000, 8: 8_000 }),
        },
        treasury: {
          stabilizerPoolRewardFrames: {
            multi: async () => [
              registry.createType('Option<PalletTreasuryStabilizerPoolRewardFrame>', { Finalized: { rewardRate: 0 } }),
            ],
          },
        },
      },
    };
    const currentApi = {
      ...initialApi,
      query: {
        ...initialApi.query,
        stabilizerPools: {
          ...initialApi.query.stabilizerPools,
          stabilizerPoolRegistrations: {
            multi: async () => [
              registry.createType('Option<PalletStabilizerPoolsStabilizerPoolRegistration>', {
                Removed: { reportedAtBlock: { number: 1, timestampMillis: 8_500 } },
              }),
            ],
          },
          positionContinuations: {
            multi: async () => [
              registry.createType('PalletStabilizerPoolsPositionContinuation', {
                reportedEnrollment: {
                  enrollment: { firstEligibleFrameId: 6, nextClaimFrameId: 7 },
                  reportedFrameId: 8,
                  recoveryDeadlineFrameId: 10,
                },
              }),
            ],
          },
        },
      },
    };
    const report = toHistoricalEvent({
      section: 'stabilizerPools',
      method: 'PositionChangeReported',
      data: createHistoricalEventData(162, 'stabilizerPools', 'PositionChangeReported', {
        position,
        observedAt: { number: 1, timestampMillis: 8_500 },
      }),
    })!;
    const blockWatch = {
      bestBlockHeader: headers[0],
      latestHeaders: headers,
      getApi: async () => currentApi,
      getEvents: async (header: IBlockHeaderInfo): Promise<RuntimeSystemEventRecord[]> => {
        if (header.blockNumber === 0) return [];
        return [{ event: report, phase: { type: 'ApplyExtrinsic', value: 0 }, topics: [] }];
      },
    };
    const wallets = new WalletsForArgon({
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch: blockWatch as unknown as import('@argonprotocol/apps-core').BlockWatch,
      currency: {} as import('@argonprotocol/apps-core').Currency,
    });
    wallets.deferredLoading.resolve();
    try {
      await wallets.loadBalancesAt(headers[0]);
      const initial = wallets.readAccountSnapshot({
        api: initialApi as unknown as import('@argonprotocol/apps-core').ArgonQueryClient,
        header: headers[0],
        includeHolds: false,
      });
      await started.promise;
      const notifications: IBlockHeaderInfo[] = [];
      wallets.events.on('earnings:changed', header => notifications.push(header));
      blockWatch.bestBlockHeader = headers[1];
      await wallets.loadBalancesAt(headers[1]);
      release.resolve();
      expect((await initial).accounts[0].earnings?.canSettlePoolEarnings).toBe(true);
      expect(notifications).toEqual([headers[1]]);

      const current = await wallets.readAccountSnapshot({
        api: currentApi as unknown as import('@argonprotocol/apps-core').ArgonQueryClient,
        header: notifications[0],
        includeHolds: false,
      });
      expect(current.accounts[0].earnings?.canSettlePoolEarnings).toBe(false);
      expect(current.observation.blockNumber).toBe(1);
      expect(wallets.defaultArgonWallet.availableMicrogons).toBe(100n);
    } finally {
      release.resolve();
      await wallets.close();
      await db.close();
    }
  });

  it('publishes pool settlement readiness and accrual to an active alert without waiting for wallet income', async () => {
    const db = await createTestDb();
    const keys = createMockWalletKeys();
    const registry = getOfflineRegistry();
    const frames = [5, 5, 8, 8, 9, 9];
    const headers = frames.map((frameId, index) => ({
      ...blockHeader(index, String(index)),
      parentHash: `0x${index - 1}`,
      frameId,
      blockTime: frameId * 1_000 + index,
    }));
    const position = { positionManager: `0x${'33'.repeat(20)}`, uniswapNftId: 1n };
    let enrolled = false;
    let nextClaim = 6;
    let provenThrough = 5_000;
    let available = 0n;
    let balance = 100n;
    const firstPositionRead = createDeferred<void>();
    const releaseFirstRead = createDeferred<void>();
    let isInitialRead = true;
    const positionReads = vi.fn(async (addresses: string[]) => {
      const positions = addresses.map(address =>
        registry.createType(
          'Option<PalletTreasuryPositionsPosition>',
          address === keys.defaultArgonAddress
            ? {
                collectAccrued: { miningEarnings: available },
                uncollectedMiningProfit: { blockRewardMicrogons: available },
              }
            : null,
        ),
      );
      if (isInitialRead) {
        isInitialRead = false;
        firstPositionRead.resolve();
        await releaseFirstRead.promise;
      }
      return positions;
    });
    const balanceQueries = balanceApi(balance).query;
    const api = {
      registry,
      consts: {
        treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 32) },
        stabilizerPools: { claimWindowFrames: registry.createType('u32', 10) },
      },
      query: {
        ...balanceQueries,
        system: {
          account: { multi: async (addresses: string[]) => balanceApi(balance).query.system.account.multi(addresses) },
        },
        treasuryPositions: {
          earningsIndexes: async () => registry.createType('PalletTreasuryPositionsEarningsIndexState', {}),
          positionsByAccount: { multi: positionReads },
          miningMintIndex: async () => registry.createType('PalletTreasuryPositionsMiningMintIndexState', {}),
        },
        stabilizerPools: {
          positionIdsByAccount: {
            multi: async (addresses: string[]) =>
              addresses.map(address =>
                registry.createType(
                  'Vec<PalletStabilizerPoolsStabilizerPoolPositionId>',
                  enrolled && address === keys.defaultArgonAddress ? [position] : [],
                ),
              ),
          },
          stabilizerPoolRegistrations: {
            multi: async () => [
              registry.createType('Option<PalletStabilizerPoolsStabilizerPoolRegistration>', {
                Enrolled: { firstEligibleFrameId: 6, nextClaimFrameId: nextClaim },
              }),
            ],
          },
          positionCheckpoints: {
            multi: async () => [
              registry.createType('Option<PalletStabilizerPoolsPositionCheckpoint>', {
                beneficiary: keys.defaultArgonAddress,
                maintainedSinceBlock: { timestampMillis: 5_000 },
                provenThroughBlock: { timestampMillis: provenThrough },
              }),
            ],
          },
          positionContinuations: {
            multi: async () => [registry.createType('PalletStabilizerPoolsPositionContinuation', {})],
          },
          stabilizerPoolFrameStartMillis: async () =>
            registry.createType('BTreeMap<u64, u64>', { 6: 6_000, 7: 7_000, 8: 8_000 }),
        },
        treasury: {
          stabilizerPoolRewardFrames: {
            multi: async () => [
              registry.createType('Option<PalletTreasuryStabilizerPoolRewardFrame>', { Finalized: { rewardRate: 1 } }),
            ],
          },
        },
      },
    };
    const checkpoint = toHistoricalEvent({
      section: 'stabilizerPools',
      method: 'PositionCheckpointed',
      data: createHistoricalEventData(162, 'stabilizerPools', 'PositionCheckpointed', {
        positionManager: position.positionManager,
        tokenId: position.uniswapNftId,
        checkpoint: {
          beneficiary: keys.defaultArgonAddress,
          maintainedSinceBlock: { timestampMillis: 5_000 },
          provenThroughBlock: { timestampMillis: 5_000 },
        },
        outcome: 'Registered',
      }),
    })!;
    const events: RuntimeSystemEventRecord[][] = headers.map(() => []);
    events[1] = [{ event: checkpoint, phase: { type: 'ApplyExtrinsic', value: 0 }, topics: [] }];
    events[2] = [
      {
        event: toHistoricalEvent({
          section: 'stabilizerPools',
          method: 'PositionCheckpointed',
          data: createHistoricalEventData(162, 'stabilizerPools', 'PositionCheckpointed', {
            positionManager: position.positionManager,
            tokenId: position.uniswapNftId,
            checkpoint: {
              beneficiary: keys.defaultArgonAddress,
              maintainedSinceBlock: { timestampMillis: 5_000 },
              provenThroughBlock: { timestampMillis: 8_000 },
            },
            outcome: { Maintained: { from: { timestampMillis: 5_000 } } },
          }),
        })!,
        phase: { type: 'ApplyExtrinsic', value: 0 },
        topics: [],
      },
    ];
    events[3] = [
      {
        event: { section: 'balances', method: 'Withdraw', data: { who: keys.defaultArgonAddress, amount: 1n } },
        phase: { type: 'ApplyExtrinsic', value: 0 },
        topics: [],
      },
    ];
    events[5] = [
      {
        event: {
          section: 'treasuryPositions',
          method: 'CollectAccrued',
          data: { account: keys.defaultArgonAddress, source: { type: 'MiningEarnings' }, amount: 9n },
        },
        phase: { type: 'ApplyExtrinsic', value: 0 },
        topics: [],
      },
    ];
    const blockWatch = {
      bestBlockHeader: headers[0],
      latestHeaders: headers,
      getApi: async () => api,
      getEvents: async (header: IBlockHeaderInfo) => events[header.blockNumber],
    };
    const wallets = new WalletsForArgon({
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch: blockWatch as unknown as import('@argonprotocol/apps-core').BlockWatch,
      currency: {} as import('@argonprotocol/apps-core').Currency,
    });
    wallets.deferredLoading.resolve();
    await wallets.loadBalancesAt(headers[0]);
    const initialRead = wallets.readAccountSnapshot({
      api: api as unknown as import('@argonprotocol/apps-core').ArgonQueryClient,
      header: headers[0],
      includeHolds: false,
    });
    await firstPositionRead.promise;
    const notifications: IBlockHeaderInfo[] = [];
    wallets.events.on('earnings:changed', header => notifications.push(header));
    enrolled = true;
    blockWatch.bestBlockHeader = headers[1];
    await wallets.loadBalancesAt(headers[1]);
    releaseFirstRead.resolve();
    expect((await initialRead).accounts[0].earnings?.hasPoolPositions).toBe(false);
    expect(notifications.map(header => header.blockHash)).toEqual([headers[1].blockHash]);
    const snapshot = shallowRef(
      await wallets.readAccountSnapshot({
        api: api as unknown as import('@argonprotocol/apps-core').ArgonQueryClient,
        header: notifications[0],
        includeHolds: false,
      }),
    );
    const alert = computed(() =>
      getCollectAlertNotice({ vault: null, earnings: snapshot.value.accounts[0].earnings, isCollecting: false }),
    );
    let refresh = Promise.resolve();
    wallets.events.on('earnings:changed', header => {
      refresh = wallets
        .readAccountSnapshot({
          api: api as unknown as import('@argonprotocol/apps-core').ArgonQueryClient,
          header,
          includeHolds: false,
        })
        .then(value => {
          snapshot.value = value;
        });
    });
    try {
      expect(alert.value).toBeNull();
      expect(snapshot.value.accounts[0].earnings?.hasPoolPositions).toBe(true);
      expect(alert.value).toBeNull();

      provenThrough = 8_000;
      blockWatch.bestBlockHeader = headers[2];
      await wallets.loadBalancesAt(headers[2]);
      await refresh;
      expect(alert.value?.hasUnsettledEarnings).toBe(true);

      // Zero-payment settlement advances the queue and charges a fee without emitting Collected.
      nextClaim = 7;
      balance = 99n;
      blockWatch.bestBlockHeader = headers[3];
      await wallets.loadBalancesAt(headers[3]);
      await refresh;
      expect(alert.value).toBeNull();
      blockWatch.bestBlockHeader = headers[4];
      await wallets.loadBalancesAt(headers[4]);
      await refresh;
      expect(alert.value?.hasUnsettledEarnings).toBe(true);

      available = 9n;
      blockWatch.bestBlockHeader = headers[5];
      await wallets.loadBalancesAt(headers[5]);
      await refresh;
      expect(alert.value?.earningsAmountMicrogons).toBe(9n);
      expect(wallets.defaultArgonWallet.availableMicrogons).toBe(99n);
    } finally {
      await wallets.close();
      await db.close();
    }
  });

  it('loads only the default wallet when operational wallet metadata is unavailable', async () => {
    const wallets = new WalletsForArgon({
      walletKeys: {
        defaultArgonAddress: '5default',
        miningBotAddress: '',
        operationalAddress: '',
        legacyMiningHoldAddress: '',
      } as any,
      dbPromise: Promise.resolve({} as any),
      blockWatch: {} as any,
      currency: {} as any,
    });

    expect(wallets.wallets).toEqual([wallets.defaultArgonWallet]);
    expect(wallets.addresses).toEqual(['5default']);
    expect(wallets.ownedAddresses).toEqual(['5default']);
  });

  it('publishes the current best balance without loading intermediate blocks', async () => {
    const finalized = blockHeader(0, 'finalized');
    const interim = blockHeader(1, 'interim');
    const best = blockHeader(2, 'best');
    const nextBest = blockHeader(3, 'next-best');
    const blockWatch = {
      finalizedBlockHeader: finalized,
      bestBlockHeader: best,
      latestHeaders: [finalized, interim, best],
      getApi: vi.fn(async (block: IBlockHeaderInfo) => {
        const balance = block.blockHash === nextBest.blockHash ? 2n : BigInt(block.blockNumber);
        return balanceApi(balance);
      }),
      getParentHeader: vi.fn(async (header: IBlockHeaderInfo) =>
        header.blockHash === best.blockHash ? interim : finalized,
      ),
      getEventsWithSpec: vi.fn(async (block: IBlockHeaderInfo) => ({
        api: balanceApi(BigInt(block.blockNumber)),
        events: [],
      })),
    };
    const upsert = vi.fn(async () => undefined);
    const wallets = createWallets({ syncStateTable: { upsert } }, blockWatch, {
      fetchMainchainRatesAtBlock: vi.fn(),
    });
    for (const wallet of wallets.wallets) wallet.balanceHistory = [walletBalance(finalized, 0n)];
    const balanceHashes: string[] = [];
    wallets.events.on('balance-change', balance => balanceHashes.push(balance.block.blockHash));

    await wallets.loadBalancesAt(best);

    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(2n);
    expect(wallets.defaultArgonWallet.balanceHistory.map(balance => balance.block.blockNumber)).toEqual([2]);
    expect(wallets.bestBlock).toEqual(best);
    expect(balanceHashes).toEqual([best.blockHash]);
    expect(blockWatch.getApi).toHaveBeenCalledOnce();
    expect(blockWatch.getApi).toHaveBeenCalledWith(best);
    expect(blockWatch.getParentHeader).not.toHaveBeenCalled();
    expect(blockWatch.getEventsWithSpec).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();

    blockWatch.bestBlockHeader = nextBest;
    blockWatch.latestHeaders = [finalized, interim, best, nextBest];
    await wallets.loadBalancesAt(nextBest);

    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(2n);
    expect(wallets.defaultArgonWallet.balanceHistory.map(balance => balance.block.blockHash)).toEqual([
      nextBest.blockHash,
    ]);
    expect(wallets.bestBlock).toEqual(nextBest);
    expect(balanceHashes).toEqual([best.blockHash, nextBest.blockHash]);
    expect(blockWatch.getApi).toHaveBeenCalledTimes(2);
  });

  it('publishes a completed balance read before catching up to a queued newer head', async () => {
    const finalized = blockHeader(0, 'finalized');
    const firstBest = blockHeader(2, 'same-height-a');
    const replacementBest = blockHeader(2, 'same-height-b');
    const latestBest = blockHeader(3, 'latest-best');
    const releaseFirstRead = createDeferred<void>();
    const blockWatch = {
      bestBlockHeader: firstBest,
      latestHeaders: [finalized, firstBest],
      getApi: vi.fn(async (header: IBlockHeaderInfo) => {
        if (header.blockHash === firstBest.blockHash) await releaseFirstRead.promise;
        return balanceApi(BigInt(header.blockNumber));
      }),
    };
    const db = await createTestDb();
    const wallets = createWallets(db, blockWatch);
    for (const wallet of wallets.wallets) wallet.balanceHistory = [walletBalance(finalized, 0n)];
    const balanceHashes: string[] = [];
    wallets.events.on('balance-change', balance => balanceHashes.push(balance.block.blockHash));

    const firstLoad = wallets.loadBalancesAt(firstBest);
    await vi.waitFor(() => expect(blockWatch.getApi).toHaveBeenCalledWith(firstBest));

    blockWatch.bestBlockHeader = replacementBest;
    blockWatch.latestHeaders = [finalized, replacementBest];
    const replacementLoad = wallets.loadBalancesAt(replacementBest);
    blockWatch.bestBlockHeader = latestBest;
    blockWatch.latestHeaders = [finalized, latestBest];
    const latestLoad = wallets.loadBalancesAt(latestBest);
    releaseFirstRead.resolve();
    await Promise.all([firstLoad, replacementLoad, latestLoad]);

    expect(blockWatch.getApi.mock.calls.map(([header]) => header.blockHash)).toEqual([
      firstBest.blockHash,
      latestBest.blockHash,
    ]);
    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(3n);
    expect(wallets.defaultArgonWallet.balanceHistory.map(balance => balance.block.blockHash)).toEqual([
      latestBest.blockHash,
    ]);
    expect(wallets.bestBlock).toEqual(latestBest);
    expect(balanceHashes).toEqual([firstBest.blockHash, latestBest.blockHash]);
  });

  it('keeps funded wallets current from transfers, initialization mints and ARGNOT holds without polling idle blocks', async () => {
    const headers = Array.from({ length: 6 }, (_, index) => ({
      ...blockHeader(index, String(index)),
      parentHash: `0x${index - 1}`,
      frameId: 1,
    }));
    const events: RuntimeSystemEventRecord[][] = [
      [],
      [
        {
          event: { section: 'balances', method: 'Transfer', data: { from: '5outside', to: '5other', amount: 20n } },
          phase: { type: 'ApplyExtrinsic', value: 0 },
          topics: [],
        },
      ],
      [
        {
          event: { section: 'balances', method: 'Transfer', data: { from: '5outside', to: '5default', amount: 20n } },
          phase: { type: 'ApplyExtrinsic', value: 0 },
          topics: [],
        },
      ],
      [],
      [
        {
          event: { section: 'balances', method: 'Minted', data: { who: '5default', amount: 5n } },
          phase: { type: 'Initialization' },
          topics: [],
        },
      ],
      [
        {
          event: { section: 'ownership', method: 'Reserved', data: { who: '5operational', amount: 10n } },
          phase: { type: 'ApplyExtrinsic', value: 0 },
          topics: [],
        },
      ],
    ];
    const blockWatch = {
      bestBlockHeader: headers[0],
      latestHeaders: headers,
      getEvents: vi.fn(async (header: IBlockHeaderInfo) => events[header.blockNumber]),
      getApi: vi.fn(async (header: IBlockHeaderInfo) => {
        const balance = [100n, 100n, 120n, 120n, 125n, 125n][header.blockNumber];
        const api = balanceApi(balance);
        api.query.ownership.account.multi = async addresses =>
          addresses.map(address => ({
            free: 0n,
            reserved: header.blockNumber === 5 && address === '5operational' ? 10n : 0n,
          }));
        return api;
      }),
    };
    const db = await createTestDb();
    const wallets = createWallets(db, blockWatch);
    wallets.deferredLoading.resolve();
    const changes: string[] = [];
    wallets.events.on('balance-change', (balance, type) => changes.push(`${type}:${balance.block.blockHash}`));
    const observedBalances: { blockNumber: number; balanceBlock: number; microgons: bigint }[] = [];
    wallets.events.on('sync:best', block => {
      observedBalances.push({
        blockNumber: block.blockNumber,
        balanceBlock: wallets.defaultArgonWallet.latestBalanceChange!.block.blockNumber,
        microgons: wallets.defaultArgonWallet.availableMicrogons,
      });
    });
    await wallets.loadBalancesAt(headers[0]);

    blockWatch.bestBlockHeader = headers[1];
    blockWatch.latestHeaders = headers.slice(0, 2);
    await wallets.loadBalancesAt(headers[1]);
    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(100n);
    expect(blockWatch.getApi).toHaveBeenCalledOnce();
    expect(wallets.bestBlock).toEqual(headers[1]);

    // A coalesced head must include a transfer in its intermediate block.
    blockWatch.bestBlockHeader = headers[3];
    blockWatch.latestHeaders = headers.slice(0, 4);
    await wallets.loadBalancesAt(headers[3]);
    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(120n);

    blockWatch.bestBlockHeader = headers[4];
    blockWatch.latestHeaders = headers.slice(0, 5);
    await wallets.loadBalancesAt(headers[4]);
    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(125n);

    blockWatch.bestBlockHeader = headers[5];
    blockWatch.latestHeaders = headers;
    await wallets.loadBalancesAt(headers[5]);
    expect(wallets.operationalWallet.reservedMicronots).toBe(10n);
    expect(changes).toEqual(['argon:0x0', 'argon:0x3', 'argon:0x4', 'operational:0x5']);
    expect(blockWatch.getApi.mock.calls.map(([header]) => header.blockNumber)).toEqual([0, 3, 4, 5]);
    expect(observedBalances).toEqual([
      { blockNumber: 0, balanceBlock: 0, microgons: 100n },
      { blockNumber: 1, balanceBlock: 0, microgons: 100n },
      { blockNumber: 3, balanceBlock: 3, microgons: 120n },
      { blockNumber: 4, balanceBlock: 4, microgons: 125n },
      { blockNumber: 5, balanceBlock: 5, microgons: 125n },
    ]);
  });

  it('retains the balance cursor on unreadable events and reconciles replacements, gaps and frame turns', async () => {
    const headers = Array.from({ length: 6 }, (_, index) => ({
      ...blockHeader(index, String(index)),
      parentHash: `0x${index - 1}`,
      frameId: 1,
    }));
    const blockWatch = {
      bestBlockHeader: headers[0],
      latestHeaders: headers.slice(0, 1),
      getEvents: vi.fn(async (): Promise<RuntimeSystemEventRecord[]> => []),
      getApi: vi.fn(async (header: IBlockHeaderInfo) => balanceApi(BigInt(header.blockNumber))),
    };
    const db = await createTestDb();
    const wallets = createWallets(db, blockWatch);
    wallets.deferredLoading.resolve();
    await wallets.loadBalancesAt(headers[0]);

    blockWatch.bestBlockHeader = headers[1];
    blockWatch.latestHeaders = headers.slice(0, 2);
    blockWatch.getEvents.mockRejectedValueOnce(new Error('Events unavailable'));
    await expect(wallets.loadBalancesAt(headers[1])).rejects.toThrow('Events unavailable');
    expect(wallets.bestBlock).toEqual(headers[0]);
    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(0n);

    await wallets.loadBalancesAt(headers[1]);
    expect(wallets.bestBlock).toEqual(headers[1]);
    expect(blockWatch.getApi).toHaveBeenCalledOnce();

    const replacement = { ...headers[1], blockHash: '0xreplacement' };
    blockWatch.bestBlockHeader = replacement;
    blockWatch.latestHeaders = [headers[0], replacement];
    await wallets.loadBalancesAt(replacement);
    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(1n);

    blockWatch.bestBlockHeader = headers[4];
    blockWatch.latestHeaders = headers.slice(3, 5);
    await wallets.loadBalancesAt(headers[4]);
    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(4n);

    const nextFrame = { ...headers[5], frameId: 2 };
    blockWatch.bestBlockHeader = nextFrame;
    blockWatch.latestHeaders.push(nextFrame);
    await wallets.loadBalancesAt(nextFrame);
    expect(wallets.defaultArgonWallet.availableMicrogons).toBe(5n);
    expect(wallets.bestBlock).toEqual(nextFrame);
    expect(blockWatch.getApi.mock.calls.map(([header]) => header.blockHash)).toEqual([
      '0x0',
      '0xreplacement',
      '0x4',
      '0x5',
    ]);
  });

  it('reuses financial balances and holds only across proven quiet blocks, preserving observation and retry boundaries', async () => {
    const registry = getOfflineRegistry();
    const headers = Array.from({ length: 4 }, (_, index) => ({
      ...blockHeader(index, String(index)),
      parentHash: `0x${index - 1}`,
      frameId: index === 3 ? 2 : 1,
    }));
    const blockWatch = {
      latestHeaders: headers,
      getEvents: vi.fn(async (header: IBlockHeaderInfo): Promise<RuntimeSystemEventRecord[]> => {
        if (header.blockNumber !== 2) return [];
        return [
          {
            event: {
              section: 'balances',
              method: 'Held',
              data: { who: '5default', amount: 25n, reason: { type: 'Vaults', value: { type: 'EnterVault' } } },
            },
            phase: { type: 'ApplyExtrinsic', value: 0 },
            topics: [],
          },
        ];
      }),
    };
    const db = await createTestDb();
    const wallets = createWallets(db, blockWatch);
    const stabilizerHold = {
      id: { type: 'StabilizerBuys', value: { type: 'PurchasePrincipal' } },
      amount: 25n,
    } as const;
    const vaultHold = { id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: 25n } as const;
    const api = balanceApi(75n);
    let released = false;
    api.query.system.account.multi = async addresses =>
      addresses.map((_, index) => {
        if (index !== 0) return { data: { free: 0n, reserved: 0n } };
        if (released) return { data: { free: 100n, reserved: 0n } };
        return { data: { free: 75n, reserved: 25n } };
      });
    const holds = vi.fn(async () => [[stabilizerHold], [], []] as (typeof stabilizerHold | typeof vaultHold)[][]);
    const chainApi = {
      ...api,
      query: {
        ...api.query,
        accountCommitments: { activated: async () => registry.createType('bool', false) },
        treasuryPositions: {
          ...api.query.treasuryPositions,
          miningMintIndex: async () =>
            registry.createType('PalletTreasuryPositionsMiningMintIndexState', {
              lastProcessedFrame: released ? 1 : 0,
            }),
          positionsByAccount: {
            multi: async (addresses: string[]) =>
              addresses.map((_, index) =>
                registry.createType(
                  'Option<PalletTreasuryPositionsPosition>',
                  index === 0 ? { pendingMiningRewards: [null, { frameId: 1, microgons: 13n, micronots: 17n }] } : null,
                ),
              ),
          },
        },
        balances: { holds: { multi: holds } },
        ownership: { ...api.query.ownership, holds: { multi: async () => [] } },
      },
    } as unknown as import('@argonprotocol/apps-core').ArgonQueryClient;

    const reserved = await wallets.readAccountSnapshot({ api: chainApi, header: headers[0], includeHolds: false });
    expect(reserved.accounts[0].microgonHolds).toEqual([stabilizerHold]);
    const initial = await wallets.readAccountSnapshot({ api: chainApi, header: headers[0] });
    expect(initial.accounts[0].microgonHolds).toEqual([stabilizerHold]);
    expect(initial.accounts[0].earnings?.available.miningEarnings).toBe(0n);
    expect(initial.accounts[0].earnings?.available.miningMicronots).toBe(0n);

    const quiet = await wallets.readAccountSnapshot({ api: chainApi, header: headers[1] });
    expect(holds).toHaveBeenCalledOnce();
    expect(quiet.accounts[0].availableMicrogons).toBe(75n);
    expect(quiet.accounts[0].microgonHolds).toEqual([stabilizerHold]);
    expect(quiet.observation.blockHash).toBe(headers[1].blockHash);
    expect(initial.observation.blockHash).toBe(headers[0].blockHash);

    holds.mockRejectedValueOnce(new Error('Holds unavailable'));
    await expect(wallets.readAccountSnapshot({ api: chainApi, header: headers[2] })).rejects.toThrow(
      'Holds unavailable',
    );
    expect(quiet.accounts[0].microgonHolds).toEqual([stabilizerHold]);
    holds.mockResolvedValue([[vaultHold], [], []]);
    const changed = await wallets.readAccountSnapshot({ api: chainApi, header: headers[2] });
    expect(changed.accounts[0].microgonHolds).toEqual([vaultHold]);
    expect(changed.accounts[0].availableMicrogons).toBe(75n);

    released = true;
    holds.mockResolvedValue([[], [], []]);
    const matured = await wallets.readAccountSnapshot({ api: chainApi, header: headers[3] });
    expect(matured.accounts[0].microgonHolds).toEqual([]);
    expect(matured.accounts[0].availableMicrogons).toBe(100n);
    expect(matured.accounts[0].reservedMicrogons).toBe(0n);
    expect(matured.accounts[0].earnings?.available.miningEarnings).toBe(13n);
    expect(matured.accounts[0].earnings?.available.miningMicronots).toBe(17n);
    expect(matured.observation.blockHash).toBe(headers[3].blockHash);

    // An older explicit snapshot cannot replace the current cached observation.
    released = false;
    holds.mockResolvedValue([[stabilizerHold], [], []]);
    await wallets.readAccountSnapshot({ api: chainApi, header: headers[0] });
    const current = await wallets.readAccountSnapshot({ api: chainApi, header: headers[3] });
    expect(current.accounts[0].microgonHolds).toEqual([]);
    expect(current.accounts[0].availableMicrogons).toBe(100n);
    expect(current.accounts[0].earnings?.available.miningEarnings).toBe(13n);

    wallets.configureDefaultArgonWallet('5new-default');
    const reconfigured = await wallets.readAccountSnapshot({ api: chainApi, header: headers[3] });
    expect(reconfigured.accounts[0].address).toBe('5new-default');
    expect(reconfigured.accounts[0].microgonHolds).toEqual([stabilizerHold]);
  });

  it('reports finalized blocks missed since the persisted wallet cursor', async () => {
    const savedFinalized = blockHeader(90, 'saved-finalized');
    const currentFinalized = blockHeader(100, 'current-finalized');
    const currentBest = blockHeader(102, 'current-best');
    const api = {
      query: {
        system: {
          account: {
            multi: async (addresses: string[]) => addresses.map(() => ({ data: { free: 0n, reserved: 0n } })),
          },
        },
        ownership: {
          account: {
            multi: async (addresses: string[]) => addresses.map(() => ({ free: 0n, reserved: 0n })),
          },
        },
      },
    };
    const blockWatch = {
      start: vi.fn(async () => undefined),
      finalizedBlockHeader: currentFinalized,
      bestBlockHeader: currentBest,
      latestHeaders: [currentFinalized, currentBest],
      events: { on: vi.fn(() => () => undefined) },
      getApi: vi.fn(async (_header: IBlockHeaderInfo) => api),
    };
    const syncStateTable = {
      get: vi.fn(async () => ({ ...savedFinalized, isProcessed: true })),
      upsert: vi.fn(async () => undefined),
    };
    const wallets = createWallets({ syncStateTable }, blockWatch);
    const gaps: { afterBlock: number; toBlock: number }[] = [];
    const balanceBlocks: string[] = [];
    wallets.events.on('history:gap', gap => gaps.push(gap));
    wallets.events.on('balance-change', balance => balanceBlocks.push(balance.block.blockHash));

    await wallets.load();

    const unchangedBest = blockHeader(103, 'unchanged-best');
    blockWatch.bestBlockHeader = unchangedBest;
    blockWatch.latestHeaders = [currentFinalized, unchangedBest];
    await wallets.loadBalancesAt(unchangedBest);

    expect(gaps).toEqual([{ afterBlock: 90, toBlock: 100 }]);
    expect(balanceBlocks).toEqual([currentBest.blockHash]);
    expect(blockWatch.getApi).toHaveBeenCalledTimes(2);
    expect(blockWatch.getApi).toHaveBeenCalledWith(currentBest);
    expect(blockWatch.getApi).toHaveBeenCalledWith(unchangedBest);
    await vi.waitFor(() => expect(syncStateTable.upsert).toHaveBeenCalled());
  });

  it('persists a cross-chain send when only account holds changed', async () => {
    const api = {
      query: {
        system: {
          account: {
            multi: async (addresses: string[]) => addresses.map(() => ({ data: { free: 0n, reserved: 0n } })),
          },
        },
        ownership: {
          account: {
            multi: async (addresses: string[]) => addresses.map(() => ({ free: 0n, reserved: 0n })),
          },
        },
      },
    };
    const blockWatch = {
      getApi: vi.fn(async () => api),
      getEventsWithSpec: vi.fn(async () => ({ api, events: [] })),
    };
    const insert = vi.fn(async () => undefined);
    const upsert = vi.fn(async () => undefined);
    const wallets = createWallets({ walletTransfersTable: { insert }, syncStateTable: { upsert } }, blockWatch, {
      fetchMainchainRatesAtBlock: vi.fn(async () => ({ USD: 1n, ARGNOT: 2n })),
    });
    const initialBlock = blockHeader(0, 'initial');
    for (const wallet of wallets.wallets) wallet.balanceHistory = [walletBalance(initialBlock, 0n)];
    (wallets as any).finalizedHistoryBlock = initialBlock;

    const processEvents = vi
      .spyOn(AccountEventsFilter.prototype, 'process')
      .mockImplementation(() => undefined)
      .mockImplementationOnce(function (this: AccountEventsFilter) {
        this.transfers = [
          {
            to: 'Ethereum',
            from: '5default',
            transferType: 'ethereum',
            currency: 'argonot',
            isInternal: false,
            isInbound: false,
            amount: 10n,
            extrinsicIndex: 1,
          },
        ];
      });

    const finalizedBlock = {
      blockNumber: 1,
      blockHash: '0x1',
      blockTime: 1,
      parentHash: '0x0',
      isFinalized: true,
      author: '5author',
      tick: 1,
    } satisfies IBlockHeaderInfo;
    await (
      wallets as unknown as { processFinalizedBlocks(headers: IBlockHeaderInfo[]): Promise<void> }
    ).processFinalizedBlocks([finalizedBlock]);

    expect(blockWatch.getEventsWithSpec).toHaveBeenCalledOnce();
    expect(blockWatch.getApi).not.toHaveBeenCalled();
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ walletAddress: '5default', amount: -10n, currency: 'argonot' }),
    );
    expect(upsert).toHaveBeenCalledWith(
      SyncStateKeys.Wallet,
      expect.objectContaining({ blockHash: finalizedBlock.blockHash }),
    );
    processEvents.mockRestore();
  });

  it('reports a recovery gap instead of replaying missing finalized blocks', async () => {
    const staleFinalized = blockHeader(100, 'stale-finalized');
    const finalized = blockHeader(10_000, 'finalized');
    const blockWatch = {
      finalizedBlockHeader: finalized,
      getApi: vi.fn().mockResolvedValue({
        query: {
          system: {
            account: {
              multi: async (addresses: string[]) => addresses.map(() => ({ data: { free: 0n, reserved: 0n } })),
            },
          },
          ownership: {
            account: {
              multi: async (addresses: string[]) => addresses.map(() => ({ free: 0n, reserved: 0n })),
            },
          },
        },
      }),
    } as any;
    const upsert = vi.fn();
    const fetchMainchainRatesAtBlock = vi.fn();
    const wallets = createWallets({ syncStateTable: { upsert } }, blockWatch, { fetchMainchainRatesAtBlock });
    (wallets as any).finalizedHistoryBlock = staleFinalized;
    const finalizedBlocks: IBlockHeaderInfo[] = [];
    const gaps: { afterBlock: number; toBlock: number }[] = [];
    wallets.events.on('sync:finalized', block => finalizedBlocks.push(block));
    wallets.events.on('history:gap', gap => gaps.push(gap));

    await (
      wallets as unknown as { processFinalizedBlocks(headers: IBlockHeaderInfo[]): Promise<void> }
    ).processFinalizedBlocks([finalized]);

    expect(finalizedBlocks).toEqual([finalized]);
    expect(gaps).toEqual([{ afterBlock: 100, toBlock: 10_000 }]);
    expect(upsert).toHaveBeenCalledWith(
      SyncStateKeys.Wallet,
      expect.objectContaining({ blockHash: finalized.blockHash }),
    );
    expect(fetchMainchainRatesAtBlock).not.toHaveBeenCalled();
  });
});

describe('WalletsForArgon ARGNOT holdings', () => {
  it('uses the recorded receipt price as the basis for faucet ARGNOT', async () => {
    const faucet = {
      ...transfer(1, '5default', 5n, false, undefined, 2_000_000n),
      transferType: 'faucet' as const,
    };
    const fetchArgonotCustody = vi.fn().mockResolvedValue([faucet]);
    const wallets = createWallets({ walletTransfersTable: { revision: 1, fetchArgonotCustody } });

    const positions = await new WalletFinancials(wallets).loadPositions({
      accounts: [account(wallets.defaultArgonWallet, 5n)],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3_000_000n,
    });

    expect(positions).toEqual([
      expect.objectContaining({
        kind: 'wallet-holding',
        lifecycle: 'active',
        nativeAmount: 5n,
        investedCost: 10n,
        currentValue: 15n,
      }),
    ]);
  });

  it('marks ARGNOT outside known FIFO lots as unavailable holding basis', async () => {
    const fetchArgonotCustody = vi.fn().mockResolvedValue([transfer(1, '5default', 4n, false, undefined, 2_000_000n)]);
    const wallets = createWallets({ walletTransfersTable: { revision: 1, fetchArgonotCustody } });

    const positions = await new WalletFinancials(wallets).loadPositions({
      accounts: [account(wallets.defaultArgonWallet, 6n)],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3_000_000n,
    });

    expect(positions).toEqual([
      expect.objectContaining({
        kind: 'wallet-balance',
        asset: 'ARGNOT',
        nativeAmount: 2n,
        currentValue: 6n,
      }),
      expect.objectContaining({
        kind: 'wallet-holding',
        lifecycle: 'active',
        nativeAmount: 4n,
        investedCost: 8n,
        currentValue: 12n,
      }),
      expect.objectContaining({
        kind: 'wallet-holding',
        lifecycle: 'unavailable',
        nativeAmount: 2n,
        currentValue: 0n,
      }),
    ]);
  });

  it('keeps the remaining receipt basis when some ARGNOT has left the liquid balance', async () => {
    const fetchArgonotCustody = vi.fn().mockResolvedValue([transfer(1, '5default', 5n, false, undefined, 2_000_000n)]);
    const wallets = createWallets({ walletTransfersTable: { revision: 1, fetchArgonotCustody } });

    const positions = await new WalletFinancials(wallets).loadPositions({
      accounts: [account(wallets.defaultArgonWallet, 3n)],
      claimedHolds: { treasury: true, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3_000_000n,
    });

    expect(positions).toEqual([
      expect.objectContaining({
        kind: 'wallet-holding',
        lifecycle: 'active',
        nativeAmount: 3n,
        investedCost: 6n,
        currentValue: 9n,
      }),
    ]);
  });

  it('keeps an unavailable marker after unknown-basis ARGNOT leaves the wallet', async () => {
    const faucet = {
      ...transfer(1, '5default', 5n, false, undefined, 0n),
      transferType: 'faucet' as const,
    };
    const outbound = transfer(2, '5default', -5n, false, '5outside', 3_000_000n);
    const fetchArgonotCustody = vi.fn().mockResolvedValue([faucet, outbound]);
    const wallets = createWallets({ walletTransfersTable: { revision: 1, fetchArgonotCustody } });

    const positions = await new WalletFinancials(wallets).loadPositions({
      accounts: [account(wallets.defaultArgonWallet, 0n)],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3_000_000n,
    });

    expect(positions).toEqual([
      expect.objectContaining({
        kind: 'wallet-holding',
        lifecycle: 'unavailable',
        accountId: '5default',
        nativeAmount: 0n,
      }),
    ]);
  });

  it('preserves FIFO basis across owned custody moves and removes tracked quantity from liquid residuals', async () => {
    const transfers = [
      transfer(1, '5default', 4n, false, undefined, 2_000_000n),
      transfer(2, '5default', 6n, false, undefined, 3_000_000n),
      transfer(3, '5default', -6n, true, '5operational', 3_000_000n),
      transfer(4, '5operational', 6n, true, '5default', 3_000_000n),
      transfer(5, '5operational', -2n, false, '5outside', 3_000_000n),
    ];
    const fetchArgonotCustody = vi.fn().mockResolvedValue(transfers);
    const db = {
      walletTransfersTable: { revision: 1, argonotCustodyRevision: 1, fetchArgonotCustody },
    };
    const wallets = createWallets(db);
    const accounts = [
      account(wallets.defaultArgonWallet, 4n),
      account(wallets.operationalWallet, 4n),
      account(wallets.miningBotWallet, 5n),
    ];

    const positionArgs = {
      accounts,
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 4_000_000n,
    } as const;
    const financials = new WalletFinancials(wallets);
    const [positions] = await Promise.all([
      financials.loadPositions(positionArgs),
      financials.loadPositions(positionArgs),
    ]);

    expect(fetchArgonotCustody).toHaveBeenCalledOnce();
    expect(
      positions
        .filter(position => position.kind === 'wallet-holding')
        .map(position => [
          position.lifecycle,
          position.accountId,
          position.nativeAmount,
          position.investedCost,
          position.currentValue,
          position.settledPrincipalValue,
        ]),
    ).toEqual([
      ['completed', '5operational', 2n, 4n, 0n, 6n],
      ['active', '5default', 4n, 12n, 16n, 0n],
      ['active', '5operational', 2n, 4n, 8n, 0n],
      ['active', '5operational', 2n, 6n, 8n, 0n],
      ['unavailable', '5miner', 5n, undefined, 0n, undefined],
    ]);
    expect(
      positions
        .filter(position => position.kind === 'wallet-balance' && position.asset === 'ARGNOT')
        .map(position => [position.accountId, position.nativeAmount]),
    ).toEqual([['5miner', 5n]]);

    db.walletTransfersTable.revision = 2;
    await financials.loadPositions(positionArgs);
    expect(fetchArgonotCustody).toHaveBeenCalledOnce();

    db.walletTransfersTable.argonotCustodyRevision = 2;
    await financials.loadPositions(positionArgs);
    expect(fetchArgonotCustody).toHaveBeenCalledTimes(2);
  });

  it('opens ordinary ARGNOT basis at the handoff mark when mining custody returns', async () => {
    const fetchArgonotCustody = vi.fn().mockResolvedValue([transfer(1, '5default', 5n, true, '5miner', 2_000_000n)]);
    const wallets = createWallets({ walletTransfersTable: { revision: 1, fetchArgonotCustody } });

    const positions = await new WalletFinancials(wallets).loadPositions({
      accounts: [account(wallets.defaultArgonWallet, 5n)],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3_000_000n,
    });

    expect(positions).toEqual([
      expect.objectContaining({
        kind: 'wallet-holding',
        lifecycle: 'active',
        accountId: '5default',
        nativeAmount: 5n,
        investedCost: 10n,
        currentValue: 15n,
      }),
    ]);
  });

  it('removes vault-staked ARGNOT from ordinary wallet holdings', async () => {
    const fetchArgonotCustody = vi.fn().mockResolvedValue([transfer(1, '5default', 5n, false, undefined, 2_000_000n)]);
    const wallets = createWallets({ walletTransfersTable: { revision: 1, fetchArgonotCustody } });

    const positions = await new WalletFinancials(wallets).loadPositions({
      accounts: [account(wallets.defaultArgonWallet, 5n)],
      claimedHolds: { treasury: false, miningSlot: false, vaults: true },
      claimedMicronotsByAccount: new Map([['5default', 3n]]),
      liveArgonotRateMicrogons: 3_000_000n,
    });

    expect(positions).toEqual([
      expect.objectContaining({
        kind: 'wallet-holding',
        accountId: '5default',
        nativeAmount: 2n,
        currentValue: 6n,
      }),
    ]);
  });

  it('closes ordinary ARGNOT basis at the mark where mining custody begins', async () => {
    const fetchArgonotCustody = vi
      .fn()
      .mockResolvedValue([
        transfer(1, '5default', 5n, false, undefined, 2_000_000n),
        transfer(2, '5default', -5n, true, '5miner', 3_000_000n),
      ]);
    const wallets = createWallets({ walletTransfersTable: { revision: 1, fetchArgonotCustody } });

    const positions = await new WalletFinancials(wallets).loadPositions({
      accounts: [account(wallets.defaultArgonWallet, 0n)],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 4_000_000n,
    });

    expect(positions).toEqual([
      expect.objectContaining({
        kind: 'wallet-holding',
        lifecycle: 'completed',
        accountId: '5default',
        nativeAmount: 5n,
        investedCost: 10n,
        settledPrincipalValue: 15n,
      }),
    ]);
  });

  it('preserves basis when the legacy mining hold returns ARGNOT to the default account', async () => {
    const fetchArgonotCustody = vi
      .fn()
      .mockResolvedValue([
        transfer(1, '5legacy', 5n, false, undefined, 2_000_000n),
        transfer(2, '5legacy', -5n, true, '5default', 3_000_000n),
        transfer(3, '5default', 5n, true, '5legacy', 3_000_000n),
      ]);
    const wallets = createWallets({ walletTransfersTable: { revision: 1, fetchArgonotCustody } });

    const positions = await new WalletFinancials(wallets).loadPositions({
      accounts: [account(wallets.defaultArgonWallet, 5n)],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 4_000_000n,
    });

    expect(positions).toEqual([
      expect.objectContaining({
        kind: 'wallet-holding',
        lifecycle: 'active',
        accountId: '5default',
        nativeAmount: 5n,
        investedCost: 10n,
        currentValue: 20n,
      }),
    ]);
  });
});

function account(wallet: WalletForArgon, availableMicronots: bigint) {
  return {
    address: wallet.address,
    wallet,
    availableMicrogons: 0n,
    reservedMicrogons: 0n,
    availableMicronots,
    reservedMicronots: 0n,
    microgonHolds: [],
    micronotHolds: [],
  };
}

function createWallets(db: object, blockWatch: object = {}, currency: object = {}) {
  return new WalletsForArgon({
    walletKeys: {
      defaultArgonAddress: '5default',
      miningBotAddress: '5miner',
      operationalAddress: '5operational',
      legacyMiningHoldAddress: '5legacy',
    } as any,
    dbPromise: Promise.resolve(db as any),
    blockWatch: blockWatch as any,
    currency: currency as any,
  });
}

function transfer(
  id: number,
  walletAddress: string,
  amount: bigint,
  isInternal: boolean,
  otherParty: string | undefined,
  microgonsForArgonot: bigint,
) {
  const blockTime = new Date(`2026-07-${String(id).padStart(2, '0')}T00:00:00Z`);
  return {
    id,
    walletAddress,
    walletName: walletAddress,
    amount,
    currency: 'argonot' as const,
    otherParty,
    transferType: 'transfer' as const,
    isInternal,
    extrinsicIndex: 0,
    microgonsForArgonot,
    microgonsForUsd: 1_000_000n,
    blockNumber: id,
    blockHash: `0x${id}`,
    blockTime,
    createdAt: blockTime,
    updatedAt: blockTime,
  };
}

function blockHeader(blockNumber: number, name: string): IBlockHeaderInfo {
  return {
    blockNumber,
    blockHash: `0x${name}`,
    blockTime: blockNumber * 1_000,
    parentHash: `0x${name}-parent`,
    isFinalized: name.includes('finalized'),
    author: '5author',
    tick: blockNumber,
  };
}

function walletBalance(block: IBlockHeaderInfo, availableMicrogons: bigint) {
  return {
    block: {
      blockNumber: block.blockNumber,
      blockHash: block.blockHash,
      blockTime: block.blockTime,
      isFinalized: block.isFinalized,
    },
    availableMicrogons,
    reservedMicrogons: 0n,
    availableMicronots: 0n,
    reservedMicronots: 0n,
    microgonsAdded: 0n,
    micronotsAdded: 0n,
    extrinsicEvents: [],
    transfers: [],
  };
}

function balanceApi(defaultAvailableMicrogons: bigint) {
  const registry = getOfflineRegistry();
  return {
    consts: { treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 32) } },
    query: {
      treasuryPositions: {
        earningsIndexes: async () => registry.createType('PalletTreasuryPositionsEarningsIndexState'),
        miningMintIndex: async () => registry.createType('PalletTreasuryPositionsMiningMintIndexState'),
        positionsByAccount: { multi: async (addresses: string[]) => addresses.map(() => null) },
      },
      stabilizerPools: { positionIdsByAccount: { multi: async (addresses: string[]) => addresses.map(() => []) } },
      system: {
        account: {
          multi: async (addresses: string[]) =>
            addresses.map((_, index) => ({
              data: {
                free: index === 0 ? defaultAvailableMicrogons : 0n,
                reserved: 0n,
              },
            })),
        },
      },
      ownership: {
        account: {
          multi: async (addresses: string[]) => addresses.map(() => ({ free: 0n, reserved: 0n })),
        },
      },
    },
  };
}
