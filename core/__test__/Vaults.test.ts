import BigNumber from 'bignumber.js';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { getBundledMetadata, runtimeClient, toPlain, type LiveQueryRecord } from '@argonprotocol/runtime-client';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateConstants } from '@polkadot/types/metadata/decorate';
import type { Percent } from '@polkadot/types/interfaces';
import type { ArgonCurrentQueryClient, RuntimeSystemEventRecord } from '../src/index.ts';
import { computed, nextTick, shallowReactive, watchEffect } from 'vue';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDeferred } from '../src/Deferred.ts';
import { createTypedEventEmitter } from '../src/utils.ts';
import { calculateRestabilizationLeverage } from '../src/GlobalVaultingStats.ts';
import type { IAllVaultStats, IVaultFrameStats, IVaultStats } from '../src/interfaces/IVaultStats.ts';
import { NetworkConfig } from '../src/NetworkConfig.ts';
import { VAULT_STATS_FORMAT_VERSION, Vaults } from '../src/Vaults.ts';
import mainnetVaultRevenueHistory from '../src/data/vaultRevenue.mainnet.json' with { type: 'json' };

beforeEach(() => {
  NetworkConfig.setNetwork('mainnet');
  NetworkConfig.clearRuntimeOverride('mainnet');
});

const currentVault = {
  operatorAccountId: '5SyntheticOperator',
  delegateAccountId: null,
  securitization: 2_000_000_000n,
  securitizationTarget: 2_000_000_000n,
  securitizationLocked: 0n,
  flexibleSecuritizationLocked: 0n,
  reservedSecuritizationSpace: 0n,
  securitizationPendingActivation: 0n,
  committedMicrogons: 0n,
  securitizedSatoshis: 0n,
  totalSatoshis: 0n,
  securitizationReleaseSchedule: {},
  isClosed: false,
  terms: { bitcoinAnnualPercentRate: new BigNumber(0), bitcoinBaseFee: 0n },
  pendingTerms: null,
  openedTick: 1,
} satisfies NonNullable<LiveQueryRecord<'vaults', 'vaultsById'>>;

it('publishes current vaults before statistics and preserves them through failure and retry', async () => {
  const statsReady = createDeferred();
  const entries = vi.fn().mockRejectedValueOnce(new Error('offline'));
  const events = createTypedEventEmitter();
  const client = {
    consts: {
      vaults: {},
      treasury: {},
      operationalAccounts: { operationalMinimumVaultSecuritization: 100_000_000n },
    },
    query: {
      treasury: { currentFrameVaultCapital: async () => null },
      system: { number: async () => 100 },
      vaults: { vaultsById: { entries } },
      operationalAccounts: {
        operationalAccountBySubAccount: { entries: async () => [] },
        operationalAccounts: { entries: async () => [] },
      },
    },
  };
  const vaults = new Vaults(
    'dev-docker',
    {} as any,
    { load: () => statsReady.promise } as any,
    { events, currentClient: client, get: async () => client } as any,
  );
  vaults.currentState = shallowReactive(vaults.currentState);
  vaults.vaultsById = shallowReactive(vaults.vaultsById);
  let visible: string | bigint = 'loading';
  const stop = watchEffect(() => {
    visible = vaults.currentState.isLoaded
      ? (vaults.vaultsById[7]?.availableBitcoinSpace() ?? 'empty')
      : vaults.currentState.error || 'loading';
  });
  try {
    await expect(vaults.loadCurrentState()).rejects.toThrow('offline');
    await nextTick();
    expect(visible).toBe('offline');
    entries.mockResolvedValue([[{ args: [7] }, currentVault]]);
    const loading = vaults.load();
    const failedStats = expect(loading).rejects.toThrow('statistics unavailable');
    await vi.waitFor(() => expect(visible).toBe(2_000_000_000n));
    statsReady.reject(new Error('statistics unavailable'));
    await failedStats;
    expect(visible).toBe(2_000_000_000n);
    entries.mockRejectedValueOnce(new Error('refresh unavailable'));
    await expect(vaults.loadCurrentState(true)).rejects.toThrow('refresh unavailable');
    expect(vaults.currentState.error).toBe('refresh unavailable');
    expect(visible).toBe(2_000_000_000n);
    entries.mockResolvedValue([[{ args: [7] }, { ...currentVault, securitization: 3_000_000_000n }]]);
    await vaults.loadCurrentState(true);
    await nextTick();
    expect(visible).toBe(3_000_000_000n);
    expect(vaults.currentState.error).toBe('');
    entries.mockResolvedValue([]);
    await vaults.loadCurrentState(true);
    await nextTick();
    expect(visible).toBe('empty');
  } finally {
    stop();
  }
});

it('preserves newer reward settings through stale reads, failure and retry', async () => {
  const registry = getOfflineRegistry();
  const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
  let factor = 5;
  let blockNumber = 100;
  let argonotFactor = 20;
  let unavailable = false;
  let pendingRead: Promise<Percent> | undefined;
  const treasury = {
    currentFrameVaultCapital: async () => null,
    argonotParticipationFactor: async () => registry.createType('Percent', argonotFactor),
    upstreamParticipationFactor: async () => {
      if (unavailable) throw new Error('configuration temporarily unavailable');
      return pendingRead ?? registry.createType('Percent', factor);
    },
  };
  const client = runtimeClient({
    registry,
    consts: decorateConstants(registry, metadata.asLatest, metadata.version),
    query: { treasury, system: { number: async () => blockNumber } },
  }) as unknown as ArgonCurrentQueryClient;
  const vaults = new Vaults('mainnet', {} as any, {} as any, { events: createTypedEventEmitter() } as any);
  vaults.currentState = shallowReactive(vaults.currentState);
  const visiblePercent = computed(() => vaults.currentState.upstreamParticipationFactor?.times(100).toNumber());

  const visibleArgonotFactor = computed(() => vaults.currentState.argonotParticipationFactor?.toNumber());

  await vaults.updateRewardConfig(client);
  expect(visiblePercent.value).toBe(5);
  expect(visibleArgonotFactor.value).toBe(0.2);

  const delayed = createDeferred<Percent>();
  pendingRead = delayed.promise;
  const reading = vaults.updateRewardConfig(client);
  const events: RuntimeSystemEventRecord[] = [
    {
      phase: { type: 'ApplyExtrinsic', value: 0 },
      topics: [],
      event: {
        section: 'treasury',
        method: 'RewardEconomicsConfigured',
        data: {
          targetBitcoinPercent: new BigNumber(0.15),
          upstreamParticipationFactor: new BigNumber(0),
          argonotParticipationFactor: new BigNumber(0),
        },
      },
    },
  ];
  vaults.applyRewardEconomics({ blockNumber: 101 }, events);
  expect(visiblePercent.value).toBe(0);
  expect(visibleArgonotFactor.value).toBe(0);
  delayed.resolve(registry.createType('Percent', 5));
  await reading;
  expect(visiblePercent.value).toBe(0);
  expect(visibleArgonotFactor.value).toBe(0);

  vi.useFakeTimers();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    pendingRead = undefined;
    unavailable = true;
    await vaults.updateRewardConfig(client);
    expect(visiblePercent.value).toBe(0);
    expect(visibleArgonotFactor.value).toBe(0);

    unavailable = false;
    factor = 25;
    argonotFactor = 40;
    blockNumber = 102;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(visiblePercent.value).toBe(25);
    expect(visibleArgonotFactor.value).toBe(0.4);
    vaults.applyRewardEconomics({ blockNumber: 101 }, events);
    expect(visiblePercent.value).toBe(25);
    expect(visibleArgonotFactor.value).toBe(0.4);
  } finally {
    warning.mockRestore();
    vi.useRealTimers();
  }
});

it('waits for finalized Argonot query support after a metadata upgrade', async () => {
  const deployedRegistry = new TypeRegistry();
  deployedRegistry.setMetadata(
    new Metadata(deployedRegistry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-160'))![1]),
  );
  const [deployed, candidate] = [deployedRegistry, getOfflineRegistry()].map((registry, index) => {
    const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
    return runtimeClient({
      registry,
      consts: decorateConstants(registry, metadata.asLatest, metadata.version),
      query: {
        treasury: {
          currentFrameVaultCapital: async () => registry.createType('Option<PalletTreasuryFrameVaultCapital>', null),
          upstreamParticipationFactor: async () => registry.createType('Percent', 5),
          ...(index === 1 ? { argonotParticipationFactor: async () => registry.createType('Percent', 20) } : {}),
        },
        system: { number: async () => 100 + index },
      },
    }) as unknown as ArgonCurrentQueryClient;
  });
  const events = createTypedEventEmitter();
  const finalized = createTypedEventEmitter();
  let snapshot = deployed;
  let finalizedReads = 0;
  const vaults = new Vaults(
    'mainnet',
    {} as any,
    {
      blockWatch: {
        isLoaded: { promise: Promise.resolve() },
        events: finalized,
        getFinalizedApi: async () => {
          finalizedReads += 1;
          return snapshot;
        },
      },
    } as any,
    { events } as any,
  );
  vaults.currentState = shallowReactive(vaults.currentState);
  const visibleFactor = computed(() => vaults.currentState.argonotParticipationFactor?.toNumber());
  const visibleTarget = computed(() => vaults.currentState.argonotSecuritizationRewardRatio);
  await vaults.updateRewardConfig(deployed);
  expect(visibleTarget.value).toBe(0);

  const live = { ...candidate, at: async () => candidate } as ArgonCurrentQueryClient;
  events.emit('runtime-ready', live);
  finalized.emit('finalized', []);
  await vi.waitFor(() => expect(finalizedReads).toBe(1));
  expect(visibleTarget.value).toBe(0);
  expect(visibleFactor.value).toBeUndefined();

  snapshot = candidate;
  finalized.emit('finalized', []);
  await vi.waitFor(() => expect(visibleFactor.value).toBe(0.2));
  expect(visibleTarget.value).toBe(2);
});

it('times out current-state loading and ignores a late response after a successful retry', async () => {
  vi.useFakeTimers();
  const delayed = createDeferred<unknown[]>();
  const entries = vi.fn().mockReturnValueOnce(delayed.promise).mockResolvedValue([]);
  const vaults = new Vaults(
    'dev-docker',
    {} as any,
    {} as any,
    {
      events: createTypedEventEmitter(),
      get: async () => ({
        consts: { treasury: {} },
        query: { vaults: { vaultsById: { entries } } },
      }),
    } as any,
  );
  try {
    const failed = expect(vaults.loadCurrentState()).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
    expect(vaults.currentState.isLoading).toBe(false);
    await vaults.loadCurrentState(true);
    delayed.resolve([[{ args: [7] }, currentVault]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(vaults.currentState).toMatchObject({ isLoaded: true, isLoading: false, error: '' });
    expect(vaults.vaultsById).toEqual({});
  } finally {
    vi.useRealTimers();
  }
});

describe('Vaults load retry', () => {
  it('retries after an initial bootstrap failure', async () => {
    const miningFrames = {
      load: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined),
    };
    const client = {
      consts: { vaults: {}, treasury: {} },
      query: {
        vaults: {
          vaultsById: {
            entries: vi.fn().mockResolvedValue([]),
          },
        },
      },
    };
    const mainchainClients = {
      events: createTypedEventEmitter(),
      get: vi.fn().mockResolvedValue(client),
    };
    const vaults = new Vaults('dev-docker', {} as any, miningFrames as any, mainchainClients as any);

    await expect(vaults.load()).rejects.toThrow('offline');
    await expect(vaults.load()).resolves.toBeUndefined();

    expect(miningFrames.load).toHaveBeenCalledTimes(2);
    expect(client.query.vaults.vaultsById.entries).toHaveBeenCalledOnce();
    expect(vaults.stats?.synchedToFrame).toBe(0);
  });

  it('migrates a v1 local cache and preserves locally collected vault history', async () => {
    const miningFrames = {
      load: vi.fn().mockResolvedValue(undefined),
    };
    const client = {
      consts: { vaults: {}, treasury: {} },
      query: {
        vaults: {
          vaultsById: { entries: vi.fn().mockResolvedValue([]) },
        },
      },
    };
    const mainchainClients = { events: createTypedEventEmitter(), get: vi.fn().mockResolvedValue(client) };
    const cachedStats = createStats([createFrame({ frameId: 20 })]);
    cachedStats.formatVersion = 1;
    const vaults = new CachedVaults(cachedStats, miningFrames, mainchainClients);

    await vaults.load();

    expect(vaults.stats).not.toBe(cachedStats);
    expect(vaults.stats?.formatVersion).toBe(VAULT_STATS_FORMAT_VERSION);
    expect(vaults.stats?.vaultsById).toBe(cachedStats.vaultsById);
    expect(vaults.stats?.argonotStakingByFrame).toEqual([]);
  });

  it('restores bundled staking history through its serializer instead of dropping it', async () => {
    vi.useFakeTimers();
    try {
      const frames = {
        load: async () => undefined,
        currentFrameId: mainnetVaultRevenueHistory.synchedToFrame + 1,
      };
      const clients = {
        events: createTypedEventEmitter(),
        get: async () => ({
          consts: { treasury: {} },
          query: { vaults: { vaultsById: { entries: async () => [] } } },
        }),
      };
      const vaults = new Vaults('mainnet', {} as any, frames as any, clients as any);
      await vaults.load();

      expect(typeof vaults.stats?.argonotStakingByFrame[0]?.poolDistributed).toBe('bigint');
      expect(vaults.calculateArgonotStakingApr()).toBeGreaterThan(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('finishes loading before operator profile names are available', async () => {
    const operatorAccountId = `0x${'02'.repeat(32)}`;
    const operationalAccountId = `0x${'01'.repeat(32)}`;
    const profileEntries = createDeferred<any[]>();
    const client = {
      consts: {
        vaults: {},
        treasury: {},
        operationalAccounts: { operationalMinimumVaultSecuritization: 100_000_000n },
      },
      query: {
        vaults: {
          vaultsById: { entries: vi.fn().mockResolvedValue([]) },
        },
        operationalAccounts: {
          operationalAccountBySubAccount: {
            entries: vi.fn().mockResolvedValue([[{ args: [operatorAccountId] }, operationalAccountId]]),
          },
          operationalAccounts: { entries: vi.fn(() => profileEntries.promise) },
        },
      },
    };
    const miningFrames = { load: vi.fn().mockResolvedValue(undefined) };
    const mainchainClients = { events: createTypedEventEmitter(), get: vi.fn().mockResolvedValue(client) };
    const vaults = new Vaults('mainnet', {} as any, miningFrames as any, mainchainClients as any);
    vaults.stats = createStats([]);
    client.query.vaults.vaultsById.entries.mockResolvedValue([[{ args: [1] }, { ...currentVault, operatorAccountId }]]);

    await expect(vaults.load()).resolves.toBeUndefined();
    expect(vaults.operatorNamesByVaultId[1]).toBeUndefined();

    profileEntries.resolve([[{ args: [operationalAccountId] }, { name: new TextEncoder().encode('Atlas') }]]);
    await vi.waitFor(() => expect(vaults.operatorNamesByVaultId[1]).toBe('Atlas'));
  });
});

describe('Vault revenue sync', () => {
  it('retains the operator share of historical flexible income and direct vault rewards after the upgrade', async () => {
    const deployedRegistry = new TypeRegistry();
    const metadata = Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-159'))![1];
    deployedRegistry.setMetadata(new Metadata(deployedRegistry, metadata));
    const registry = getOfflineRegistry();
    const historicalRevenue = deployedRegistry.createType('Vec<PalletVaultsVaultFrameRevenue>', [
      {
        frameId: 20,
        bitcoinLockFeeRevenue: 100_000_000n,
        bitcoinLockFeeCouponValueUsed: 40_000_000n,
        treasuryTotalEarnings: 101_000_001n,
        treasuryVaultEarnings: 43_666_666n,
        treasuryExternalCapital: 50_000_000n,
        treasuryVaultCapital: 50_000_000n,
        securitization: 1_000_000_000n,
      },
    ]);
    const currentRevenue = registry.createType('Vec<PalletVaultsVaultFrameRevenue>', [
      {
        frameId: 21,
        treasuryTotalEarnings: 70_000_000n,
        treasuryVaultEarnings: 70_000_000n,
        treasuryExternalCapital: 100_000_000n,
        securitization: 1_000_000_000n,
      },
    ]);
    const capital = deployedRegistry.createType('PalletTreasuryFrameVaultCapital', {
      frameId: 20,
      vaults: {
        1: {
          eligibleBonds: 100,
          flexibleBondsEligible: 50,
          // Capacity is 150 bonds: eligible capital alone would incorrectly imply a 50% flexible share.
          flexibleProrata: 333_333_333_333_333_333n,
        },
      },
    });
    const lots = [0, 400_000].map((sharingPercent, index) => [
      { args: [index + 1] },
      toPlain(
        deployedRegistry.createType('PalletTreasuryBondLot', {
          program: { Vault: { vaultId: 1, sharingPercent, bonusPercent: 50_000 } },
          bonds: 25,
          isFlexible: true,
        }),
      ),
    ]);
    const miningFrames = createRevenueMiningFrames([22, 21], frameId => ({
      specVersion: frameId === 22 ? 160 : 159,
      api: {
        query: {
          treasury: {
            currentFrameVaultCapital: async () => toPlain(capital),
            bondLotById: { entries: async () => lots },
            bondLotsByVault: async () =>
              toPlain(deployedRegistry.createType('PalletTreasuryVaultBondState', { flexibleBonds: 50 })),
          },
          vaults: {
            revenuePerFrameByVault: {
              entries: async () => [[{ args: [1] }, toPlain(frameId === 22 ? currentRevenue : historicalRevenue)]],
            },
          },
        },
      },
    }));
    Object.assign(miningFrames.blockWatch, {
      getHeader: async (blockNumber: number) => ({ blockNumber, blockHash: `0x${blockNumber}` }),
      getApi: async () => ({ query: { treasury: { currentFrameVaultCapital: async () => toPlain(capital) } } }),
    });
    const clients = {
      events: createTypedEventEmitter(),
      get: async () => ({
        consts: { treasury: {} },
        query: { vaults: { vaultsById: { entries: async () => [] } } },
      }),
    };
    const vaults = new Vaults('mainnet', {} as any, miningFrames as any, clients as any);
    vaults.stats = createStats([]);
    vaults.stats.revenueBackfill = { nextFrame: 22, throughFrame: 21 };
    await vaults.updateRevenue();

    // Apply each archived lot's 5%/45% share after splitting gross yield and rounding its income.
    const historical = vaults.stats.vaultsById[1].changesByFrame.find(frame => frame.frameId === 20)!;
    expect(historical.treasuryPool.flexibleBondEarnings).toBe(8_416_665n);
    expect(historical.treasuryPool.vaultEarnings).toBe(43_666_666n);
    expect(vaults.calculateApr()).toBeCloseTo(3_015.81251825);
    expect(vaults.calculateVaultApr(1)).toBeCloseTo(3_015.81251825);
    expect(vaults.calculateApy()).toBeCloseTo((1.0826250005 ** 365 - 1) * 100);
    await vaults.updateVaultRevenue(1, toPlain(historicalRevenue) as any);
    expect(vaults.calculateApr()).toBeCloseTo(3_015.81251825);
  });

  it('uses completed-frame capital and opening prices, preserving returns when a payout snapshot needs retry', async () => {
    const registry = new TypeRegistry();
    registry.setMetadata(
      new Metadata(registry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-161'))![1]),
    );
    const events: RuntimeSystemEventRecord[] = [
      {
        phase: { type: 'Initialization' },
        topics: [],
        event: {
          section: 'treasury',
          method: 'FrameEarningsDistributed',
          data: {
            frameId: 20,
            argonBondPoolDistributed: 1_000_000n,
            bidPoolDistributed: 10_000_000n,
            vaultPoolDistributed: 8_000_000n,
            stakePoolDistributed: 1_000_000n,
            treasuryReserves: 0n,
            burned: 0n,
            participatingVaults: 1,
          },
        },
      },
    ];
    const api = {
      query: {
        system: { events: async () => events },
        treasury: {
          currentFrameArgonotBondParticipants: async () => ({ frameId: 21, totalBonds: 10_000 }),
          currentFrameVaultCapital: async () => ({ frameId: 21, totalActiveBonds: 10_000n }),
        },
        vaults: { revenuePerFrameByVault: { entries: async () => [] } },
      },
    };
    let capitalFrame = 20;
    let participantsFrame = 20;
    const parentApi = runtimeClient({
      query: {
        treasury: {
          currentFrameArgonotBondParticipants: async () =>
            registry.createType('Option<PalletTreasuryFrameArgonotBondParticipants>', {
              frameId: participantsFrame,
              totalBonds: 100,
            }),
          currentFrameVaultCapital: async () =>
            registry.createType('Option<PalletTreasuryFrameVaultCapital>', {
              frameId: capitalFrame,
              totalActiveBonds: 100n,
              targetSecuritization: 1_000_000_000n,
              totalSecuritization: 1_000_000_000n,
              vaultSecuritizationPositions: {},
            }),
        },
      },
    });
    const frames = createRevenueMiningFrames([21, 20], () => ({ api, specVersion: 160 }));
    Object.assign(frames.blockWatch, {
      getHeader: async (blockNumber: number) => ({ blockNumber, blockHash: `0x${blockNumber}` }),
      getApi: async () => parentApi,
    });
    const clients = {
      events: createTypedEventEmitter(),
      get: async () => ({
        consts: { treasury: {} },
        query: { vaults: { vaultsById: { entries: async () => [] } } },
      }),
    };
    const vaults = new Vaults(
      'mainnet',
      {
        fetchMainchainRatesAtBlock: async ({ block }: { block: { blockHash: string } }) => ({
          ARGNOT: block.blockHash === '0x20' ? 10_000n : 20_000n,
        }),
      } as any,
      frames as any,
      clients as any,
    );
    vaults.stats = createStats([createFrame({ totalEarnings: 99n, externalCapital: 100n })]);
    vaults.stats.argonBondsByFrame = [
      { frameId: 1, poolDistributed: 1n },
      { frameId: 20, poolDistributed: 1_000_000n },
    ];
    vaults.stats.revenueBackfill = { nextFrame: 21, throughFrame: 21 };
    await vaults.updateRevenue();
    // One ARGN actually paid over 100 eligible ARGN, rather than the next frame's 10,000 or the target 1,000.
    expect(vaults.calculateArgonBondsApr()).toBeCloseTo(365);
    expect(vaults.calculateArgonBondsApr(1)).toBeCloseTo(365);
    expect(vaults.stats.argonotStakingByFrame[0]).toMatchObject({
      frameId: 20,
      participatingBonds: 100,
      microgonsPerArgonot: 10_000n,
      poolDistributed: 1_000_000n,
    });
    expect(vaults.calculateArgonotStakingApr()).toBeCloseTo(36_500);

    frames.frameIds[0] = 22;
    frames.currentFrameId = 22;
    frames.framesById[22] = { firstBlockHash: '0x22' };
    const payout = events[0].event;
    if (payout.method === 'FrameEarningsDistributed') {
      events[0] = { ...events[0], event: { ...payout, data: { ...payout.data, frameId: 21 } } };
    }
    await expect(vaults.updateRevenue()).rejects.toThrow('missing its Argonot payout participants');
    expect(vaults.calculateArgonBondsApr()).toBeCloseTo(365);
    expect(vaults.calculateArgonotStakingApr()).toBeCloseTo(36_500);
    expect(vaults.stats.synchedToFrame).toBe(20);

    participantsFrame = 21;
    await expect(vaults.updateRevenue()).rejects.toThrow('missing its Argon bond payout capital');
    expect(vaults.calculateArgonBondsApr()).toBeCloseTo(365);
    expect(vaults.calculateArgonotStakingApr()).toBeCloseTo(36_500);
    expect(vaults.stats.synchedToFrame).toBe(20);

    capitalFrame = 21;
    await vaults.updateRevenue();
    expect(vaults.calculateArgonBondsApr()).toBeCloseTo(365);
    expect(vaults.stats.argonBondsByFrame).toHaveLength(3);
    expect(vaults.calculateArgonotStakingApr()).toBeCloseTo(24_333.333333);
    expect(vaults.stats.synchedToFrame).toBe(21);

    // An unavailable old denominator stays unknown; it must not restart archive scans on ordinary updates.
    api.query.vaults.revenuePerFrameByVault.entries = async () => {
      throw new Error('Unexpected old history scan');
    };
    await vaults.updateRevenue();
    expect(vaults.stats.revenueBackfill).toBeUndefined();
    expect(vaults.stats.argonBondsByFrame?.find(frame => frame.frameId === 1)?.participatingBonds).toBeUndefined();
  });

  it('stores the latest completed frame when the current frame has finalized blocks', async () => {
    vi.useFakeTimers();

    const revenue = {
      frameId: 19,
      bitcoinLockFeeRevenue: 100n,
      bitcoinLockFeeCouponValueUsed: 0n,
      treasuryTotalEarnings: 0n,
      treasuryVaultEarnings: 0n,
      treasuryExternalCapital: 0n,
      treasuryVaultCapital: 0n,
      securitization: 1_000n,
    };
    const api = {
      query: {
        treasury: {},
        vaults: {
          revenuePerFrameByVault: {
            entries: async () => [[{ args: [1] }, [revenue, { ...revenue, frameId: 20, bitcoinLockFeeRevenue: 900n }]]],
          },
        },
      },
    };
    const miningFrames = {
      load: vi.fn().mockResolvedValue(undefined),
      currentFrameId: 20,
      getForBlock: async () => 20,
      frameIds: [20],
      framesById: { 20: { firstBlockHash: '0x20' } },
      getFrameStart: vi.fn().mockResolvedValue({
        frame: {
          firstBlockSpecVersion: 200,
          firstBlockNumber: 100,
          firstBlockHash: '0x20',
          firstBlockTick: 1_000,
        },
        api,
      }),
      blockWatch: { finalizedBlockHeader: { blockNumber: 100 } },
    };
    const mainchainClients = {
      events: createTypedEventEmitter(),
      get: vi.fn().mockResolvedValue({
        consts: { treasury: {} },
        query: {
          vaults: {
            vaultsById: { entries: vi.fn().mockResolvedValue([]) },
          },
        },
      }),
    };
    const vaults = new Vaults('mainnet', {} as any, miningFrames as any, mainchainClients as any);
    vaults.stats = createStats([
      createFrame({ frameId: 19, bitcoinFeeRevenue: 1n, bitcoinFeeCouponValueUsed: 0n, securitization: 1_000n }),
    ]);
    vaults.stats.synchedToFrame = 18;

    await vaults.updateRevenue();

    vi.runOnlyPendingTimers();
    vi.useRealTimers();

    expect(vaults.stats.synchedToFrame).toBe(19);
    expect(vaults.calculateApr()).toBeCloseTo(3_650);
  });

  it('refreshes recent frames without consuming an older history gap, then satisfies broader demand', async () => {
    const registry = getOfflineRegistry();
    const readFrames: number[] = [];
    let failOlderRead = false;
    const frameReadStarted = createDeferred<void>();
    const frameReadReleased = createDeferred<void>();
    const frameIds = Array.from({ length: 41 }, (_, index) => 40 - index);
    const frames = createRevenueMiningFrames(frameIds, frameId => {
      readFrames.push(frameId);
      if (frameId === 30 && failOlderRead) {
        failOlderRead = false;
        throw new Error('Older snapshot temporarily unavailable');
      }
      const revenue = toPlain(
        registry.createType('Vec<PalletVaultsVaultFrameRevenue>', [
          {
            frameId: frameId - 1,
            bitcoinLockFeeRevenue: BigInt(frameId - 1),
            securitization: 1_000n,
          },
        ]),
      );
      return {
        specVersion: 200,
        api: {
          query: {
            treasury: {},
            vaults: {
              revenuePerFrameByVault: {
                entries: async () => {
                  if (frameId === 41) {
                    frameReadStarted.resolve();
                    await frameReadReleased.promise;
                  }
                  return [[{ args: [1] }, revenue]];
                },
              },
            },
          },
        },
      };
    });
    const clients = {
      events: createTypedEventEmitter(),
      get: async () => ({
        consts: { treasury: {} },
        query: { vaults: { vaultsById: { entries: async () => [] } } },
      }),
    };
    const cached = createStats([createFrame({ frameId: 9, bitcoinFeeRevenue: 99n })]);
    cached.formatVersion = VAULT_STATS_FORMAT_VERSION;
    cached.synchedToFrame = 20;
    cached.revenueBackfill = { nextFrame: 15, throughFrame: 11 };
    const vaults = new CachedVaults(cached, frames, clients);

    await vaults.load();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(readFrames).toEqual([]);

    await vaults.updateRevenue(undefined, 30);
    expect(readFrames).toEqual([40, 39, 38, 37, 36, 35, 34, 33, 32, 31]);
    expect(vaults.stats?.synchedToFrame).toBe(39);
    expect(vaults.stats?.revenueBackfill).toEqual({ nextFrame: 30, throughFrame: 11 });
    expect(vaults.stats?.vaultsById[1].changesByFrame.map(frame => frame.frameId)).toEqual([
      39, 38, 37, 36, 35, 34, 33, 32, 31, 30, 9,
    ]);
    expect(vaults.stats?.vaultsById[1].changesByFrame.at(-1)?.bitcoinFeeRevenue).toBe(99n);

    readFrames.length = 0;
    await vaults.updateRevenue(undefined, 30);
    expect(readFrames).toEqual([]);

    // A new frame updates the recent end without resuming the old cursor.
    frameIds.unshift(41);
    frames.currentFrameId = 41;
    frames.framesById[41] = { firstBlockHash: '0x41' };
    const recentUpdate = vaults.updateRevenue(undefined, 31);
    await frameReadStarted.promise;
    failOlderRead = true;
    const accountHistory = vaults.updateRevenue(undefined, 20);
    frameReadReleased.resolve();
    await recentUpdate;
    await expect(accountHistory).rejects.toThrow('Older snapshot temporarily unavailable');
    expect(vaults.stats?.synchedToFrame).toBe(40);
    expect(vaults.stats?.vaultsById[1].changesByFrame[0].frameId).toBe(40);
    expect(vaults.stats?.revenueBackfill).toEqual({ nextFrame: 30, throughFrame: 11 });

    await vaults.updateRevenue(undefined, 20);
    expect(readFrames).toEqual([41, 30, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21]);
    expect(vaults.stats?.revenueBackfill).toEqual({ nextFrame: 20, throughFrame: 11 });
    expect(vaults.stats?.vaultsById[1].changesByFrame.find(frame => frame.frameId === 20)?.bitcoinFeeRevenue).toBe(20n);
  });

  it('finishes every history batch before returning the snapshot and preserves it across restart', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.clearAllTimers();
      vi.useRealTimers();
    });

    const apiAtFrame = (observedAtFrame: number) => ({
      query: {
        treasury: {},
        vaults: {
          revenuePerFrameByVault: {
            entries: vi.fn().mockResolvedValue([
              [
                { args: [1] },
                Array.from({ length: 10 }, (_, index) => ({
                  frameId: observedAtFrame - index - 1,
                  bitcoinLocksNewLiquidityPromised: 0n,
                  bitcoinLocksReleasedLiquidity: 0n,
                  bitcoinLocksAddedSatoshis: 0n,
                  bitcoinLocksReleasedSatoshis: 0n,
                  bitcoinLockFeeRevenue: BigInt(observedAtFrame - index - 1),
                  bitcoinLockFeeCouponValueUsed: 0n,
                  bitcoinLocksCreated: 0,
                  treasuryTotalEarnings: 0n,
                  treasuryVaultEarnings: 0n,
                  treasuryExternalCapital: 0n,
                  treasuryVaultCapital: 0n,
                  securitization: 0n,
                  securitizationActivated: 0n,
                  securitizationRelockable: 0n,
                  uncollectedRevenue: 0n,
                })),
              ],
            ]),
          },
        },
      },
    });
    const mainchainClients = {
      events: createTypedEventEmitter(),
      get: vi.fn().mockResolvedValue({
        consts: { treasury: {} },
        query: {
          vaults: {
            vaultsById: { entries: vi.fn().mockResolvedValue([]) },
          },
        },
      }),
    };
    const firstReadFrames: number[] = [];
    const frameIds = Array.from({ length: 41 }, (_, index) => 40 - index);
    const firstMiningFrames = createRevenueMiningFrames(frameIds, frameId => {
      firstReadFrames.push(frameId);
      return { api: apiAtFrame(frameId), specVersion: 200 };
    });
    const firstVaults = new Vaults('mainnet', {} as any, firstMiningFrames as any, mainchainClients as any);
    firstVaults.stats = createStats([
      createFrame({ frameId: 10, bitcoinFeeRevenue: 1n }),
      createFrame({ frameId: 9, bitcoinFeeRevenue: 9n }),
    ]);
    firstVaults.stats.formatVersion = VAULT_STATS_FORMAT_VERSION;
    firstVaults.stats.synchedToFrame = 9;
    let persistedStats: IAllVaultStats | undefined;
    vi.spyOn(firstVaults as any, 'saveStats').mockImplementation(async () => {
      persistedStats = structuredClone(firstVaults.stats);
    });

    let firstUpdateFinished = false;
    const firstUpdate = firstVaults.updateRevenue().then(stats => {
      firstUpdateFinished = true;
      return stats;
    });

    await vi.advanceTimersByTimeAsync(0);

    expect(firstReadFrames).toEqual(Array.from({ length: 20 }, (_, index) => 40 - index));
    expect(persistedStats).toMatchObject({
      synchedToFrame: 39,
      revenueBackfill: { nextFrame: 20, throughFrame: 11 },
    });
    expect(firstVaults.stats).toEqual(persistedStats);
    expect(persistedStats?.vaultsById[1].changesByFrame[0].bitcoinFeeRevenue).toBe(39n);
    expect(persistedStats?.vaultsById[1].changesByFrame.find(frame => frame.frameId === 10)?.bitcoinFeeRevenue).toBe(
      1n,
    );
    expect(firstUpdateFinished).toBe(false);

    // A new head during the pause must not restart the recent window above the saved cursor.
    frameIds.unshift(41);
    firstMiningFrames.currentFrameId = 41;
    firstMiningFrames.framesById[41] = { firstBlockHash: '0x41' };

    // A finalized-block refresh must share the pause instead of starting another batch.
    const repeatedUpdate = firstVaults.updateRevenue();
    await vi.advanceTimersByTimeAsync(249);

    expect(firstReadFrames).toEqual(Array.from({ length: 20 }, (_, index) => 40 - index));
    expect(firstUpdateFinished).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(persistedStats?.synchedToFrame).toBe(40);
    expect(persistedStats?.revenueBackfill).toEqual({ nextFrame: 20, throughFrame: 11 });
    await vi.advanceTimersByTimeAsync(250);
    expect(persistedStats?.revenueBackfill).toBeUndefined();
    await Promise.all([firstUpdate, repeatedUpdate]);
    expect(firstUpdateFinished).toBe(true);
    expect(firstReadFrames).toEqual([
      ...Array.from({ length: 20 }, (_, index) => 40 - index),
      41,
      ...Array.from({ length: 10 }, (_, index) => 20 - index),
    ]);
    expect(persistedStats?.revenueBackfill).toBeUndefined();
    vi.clearAllTimers();

    const secondReadFrames: number[] = [];
    const secondMiningFrames = createRevenueMiningFrames(frameIds, frameId => {
      secondReadFrames.push(frameId);
      return { api: apiAtFrame(frameId), specVersion: 200 };
    });
    const secondVaults = new CachedVaults(
      structuredClone(persistedStats!),
      secondMiningFrames as any,
      mainchainClients as any,
    );

    await secondVaults.load();
    expect(secondReadFrames).toEqual([]);
    await vi.runOnlyPendingTimersAsync();
    await secondVaults.updateRevenue();

    vi.clearAllTimers();

    expect(secondReadFrames).toEqual([]);
    expect(secondVaults.stats).toMatchObject({
      synchedToFrame: 40,
    });
    expect(secondVaults.stats?.revenueBackfill).toBeUndefined();
    expect(secondVaults.stats?.vaultsById[1].changesByFrame[0].bitcoinFeeRevenue).toBe(40n);
    expect(
      secondVaults.stats?.vaultsById[1].changesByFrame.find(frame => frame.frameId === 10)?.bitcoinFeeRevenue,
    ).toBe(10n);
    expect(secondVaults.stats?.vaultsById[1].changesByFrame.find(frame => frame.frameId === 9)?.bitcoinFeeRevenue).toBe(
      9n,
    );

    const revenueHistory = secondVaults.stats!.vaultsById[1].changesByFrame;
    const savedFrame = revenueHistory.find(frame => frame.frameId === 35)!;
    const savedFees = savedFrame.bitcoinFeeRevenue;
    frameIds.unshift(42);
    secondMiningFrames.currentFrameId = 42;
    secondMiningFrames.framesById[42] = { firstBlockHash: '0x42' };
    secondReadFrames.length = 0;

    await secondVaults.updateRevenue();

    expect(secondReadFrames).toEqual([42]);
    expect(secondVaults.stats?.vaultsById[1].changesByFrame[0]).toMatchObject({ frameId: 41, bitcoinFeeRevenue: 41n });
    expect(
      secondVaults.stats!.vaultsById[1].changesByFrame.find(frame => frame.frameId === 35)?.bitcoinFeeRevenue,
    ).toBe(savedFees);

    vi.useRealTimers();
  });
});

describe('Vault and bond network returns', () => {
  it.each(['mainnet', 'dev-docker'] as const)(
    'uses per-frame return days and the inclusive income window on %s',
    network => {
      NetworkConfig.setNetwork(network);
      const vaults = createVaults();
      vaults.vaultsById[1] = {
        securitization: 1_000n,
        terms: { treasuryProfitSharing: 0.99 },
      } as any;
      const includedFrame = {
        bitcoinFeeRevenue: 100n,
        bitcoinFeeCouponValueUsed: 40n,
        securitization: 1_000n,
        externalCapital: 1_000n,
        totalEarnings: 100n,
        vaultEarnings: 40n,
      };
      const excludedFrame = {
        bitcoinFeeRevenue: 10_000n,
        bitcoinFeeCouponValueUsed: 0n,
        securitization: 1n,
        externalCapital: 1n,
        totalEarnings: 10_000n,
      };
      vaults.stats = createStats([
        createFrame({ frameId: 10, ...excludedFrame }),
        createFrame({ frameId: 11, ...includedFrame }),
        createFrame({ frameId: 20, ...includedFrame }),
        createFrame({ frameId: 21, ...excludedFrame }),
      ]);

      expect(vaults.calculateApr()).toBeCloseTo(3_650);
      expect(vaults.calculateApy()).toBeCloseTo((1.1 ** 365 - 1) * 100);
      expect(vaults.calculateVaultApr(1)).toBeCloseTo(3_650);
      expect(vaults.calculateVaultApy(1)).toBeCloseTo((1.1 ** 365 - 1) * 100);
      expect(vaults.calculateArgonBondsApr()).toBeCloseTo(2_190);
    },
  );

  it('weights global and single-vault returns by recorded frame capital', () => {
    const vaults = createVaults();
    vaults.stats = {
      synchedToFrame: 20,
      argonotStakingByFrame: [],
      vaultsById: {
        1: createVaultStats([
          createFrame({
            frameId: 20,
            bitcoinFeeRevenue: 100n,
            bitcoinFeeCouponValueUsed: 0n,
            securitization: 1_000n,
            externalCapital: 1_000n,
            totalEarnings: 60n,
          }),
        ]),
        2: createVaultStats([
          createFrame({
            frameId: 20,
            bitcoinFeeCouponValueUsed: 0n,
            securitization: 9_000n,
            externalCapital: 9_000n,
          }),
        ]),
      },
    };

    expect(vaults.calculateVaultApr(1)).toBeCloseTo(3_650);
    expect(vaults.calculateVaultApr(2)).toBe(0);
    expect(vaults.calculateApr()).toBeCloseTo(365);
    expect(vaults.calculateArgonBondsApr(1)).toBeCloseTo(2_190);
    expect(vaults.calculateArgonBondsApr(2)).toBe(0);
    expect(vaults.calculateArgonBondsApr()).toBeCloseTo(219);
  });

  it('records current coupon usage and preserves missing historical coupon data', async () => {
    const vaults = createVaults();
    const frameRevenue = {
      frameId: 20,
      bitcoinLocksNewLiquidityPromised: 0n,
      bitcoinLocksReleasedLiquidity: 0n,
      bitcoinLocksAddedSatoshis: 0n,
      bitcoinLocksReleasedSatoshis: 0n,
      bitcoinLockFeeRevenue: 100n,
      bitcoinLockFeeCouponValueUsed: 40n,
      bitcoinLocksCreated: 0,
      treasuryTotalEarnings: 0n,
      treasuryVaultEarnings: 0n,
      treasuryExternalCapital: 0n,
      treasuryVaultCapital: 0n,
      securitization: 1_000n,
      securitizationActivated: 1_000n,
      securitizationRelockable: 0n,
      uncollectedRevenue: 0n,
    };
    const { bitcoinLockFeeCouponValueUsed: _coupon, ...historicalFrameRevenue } = {
      ...frameRevenue,
      frameId: 19,
    };

    await vaults.updateVaultRevenue(1, [frameRevenue, historicalFrameRevenue] as any);

    expect(vaults.stats?.vaultsById[1].changesByFrame[0].bitcoinFeeCouponValueUsed).toBe(40n);
    expect(vaults.stats?.vaultsById[1].changesByFrame[1].bitcoinFeeCouponValueUsed).toBeUndefined();
  });

  it('rejects vault returns with missing coupon usage without affecting bond returns', () => {
    const incompleteVaults = createVaults();
    incompleteVaults.stats = createStats([
      createFrame({
        bitcoinFeeRevenue: 100n,
        externalCapital: 1_000n,
        totalEarnings: 100n,
        vaultEarnings: 40n,
      }),
    ]);
    expect(() => incompleteVaults.calculateApr()).toThrow('coupon');
    expect(incompleteVaults.calculateArgonBondsApr()).toBeCloseTo(2_190);
  });

  it('does not manufacture returns from zero-capital frames', () => {
    const vaults = createVaults();
    vaults.stats = createStats([
      createFrame({
        bitcoinFeeRevenue: 100n,
        bitcoinFeeCouponValueUsed: 0n,
        totalEarnings: 100n,
        vaultEarnings: 40n,
      }),
    ]);

    expect(vaults.calculateApr()).toBe(0);
    expect(vaults.calculateApy()).toBe(0);
    expect(vaults.calculateArgonBondsApr()).toBe(0);
  });

  it('projects yearly treasury revenue from the last 365 frames regardless of frame duration', () => {
    NetworkConfig.setNetwork('dev-docker');
    const vaults = createVaults();
    vaults.stats = createStats([
      createFrame({ frameId: 35, externalCapital: 1n, totalEarnings: 10_000n }),
      createFrame({ frameId: 36, externalCapital: 1_000n, totalEarnings: 100n }),
      createFrame({ frameId: 400, externalCapital: 3_000n, totalEarnings: 300n }),
    ]);
    vaults.stats.synchedToFrame = 400;

    expect(
      vaults.calculateTreasuryYearlyRevenue({
        vaultId: 1,
        capital: 2_000n,
        operatorKeepPct: 25,
      }),
    ).toBe(18_250n);
  });

  it.each(['mainnet', 'dev-docker'] as const)(
    'calculates Argonot staking APR per simulated frame day on %s',
    network => {
      NetworkConfig.setNetwork(network);
      const vaults = createVaults();
      vaults.stats = {
        formatVersion: VAULT_STATS_FORMAT_VERSION,
        synchedToFrame: 20,
        argonotStakingByFrame: [
          {
            frameId: 20,
            poolDistributed: 100n,
            participatingBonds: 10,
            microgonsPerArgonot: 100n,
          },
          {
            frameId: 19,
            poolDistributed: 900n,
            participatingBonds: 10,
            microgonsPerArgonot: 900n,
          },
          {
            frameId: 10,
            poolDistributed: 1_000_000n,
            participatingBonds: 1,
            microgonsPerArgonot: 1n,
          },
        ],
        vaultsById: {},
      };

      expect(vaults.calculateArgonotStakingApr()).toBeCloseTo(3_650);
    },
  );

  it('returns zero Argonot staking APR without price-valued participating capital', () => {
    const vaults = createVaults();
    vaults.stats = {
      formatVersion: VAULT_STATS_FORMAT_VERSION,
      synchedToFrame: 20,
      argonotStakingByFrame: [
        {
          frameId: 20,
          poolDistributed: 100n,
          participatingBonds: 0,
          microgonsPerArgonot: 100n,
        },
      ],
      vaultsById: {},
    };

    expect(vaults.calculateArgonotStakingApr()).toBe(0);
  });

  it('calculates restabilization leverage from caller-supplied circulation', () => {
    expect(
      calculateRestabilizationLeverage({
        argonBurnCapacity: 25,
        microgonsInCirculation: 10_000_000n,
      }),
    ).toBe(2.5);
    expect(
      calculateRestabilizationLeverage({
        argonBurnCapacity: 25,
        microgonsInCirculation: 0n,
      }),
    ).toBe(0);
  });
});

class CachedVaults extends Vaults {
  constructor(
    private readonly cachedStats: IAllVaultStats,
    miningFrames: any,
    mainchainClients: any,
  ) {
    super('mainnet', {} as any, miningFrames, mainchainClients);
  }

  protected async loadStatsFromFile(): Promise<IAllVaultStats> {
    return this.cachedStats;
  }
}

function createVaults(): Vaults {
  return new Vaults('mainnet', {} as any, {} as any, { events: createTypedEventEmitter() } as any);
}

function createStats(frames: IVaultFrameStats[]): IAllVaultStats {
  return {
    synchedToFrame: 20,
    argonotStakingByFrame: [],
    vaultsById: {
      1: createVaultStats(frames),
    },
  };
}

function createRevenueMiningFrames(
  frameIds: number[],
  readFrame: (frameId: number) => { api: unknown; specVersion: number },
) {
  return {
    load: vi.fn().mockResolvedValue(undefined),
    currentFrameId: frameIds[0],
    getForBlock: async (block: number) => Math.min(block, frameIds[0]),
    frameIds,
    framesById: Object.fromEntries(frameIds.map(frameId => [frameId, { firstBlockHash: `0x${frameId}` }])),
    getFrameStart: vi.fn(async (frameId: number) => {
      const { api, specVersion } = readFrame(frameId);
      return {
        frame: {
          firstBlockSpecVersion: specVersion,
          firstBlockNumber: frameId,
          firstBlockHash: `0x${frameId}`,
          firstBlockTick: frameId * 10,
        },
        api,
      };
    }),
    blockWatch: { finalizedBlockHeader: { blockNumber: 1_000 } },
  };
}

function createVaultStats(frames: IVaultFrameStats[]): IVaultStats {
  return {
    openedTick: 0,
    baseline: {
      feeRevenue: 0n,
      bitcoinLocks: 0,
    },
    changesByFrame: frames,
  };
}

function createFrame(
  overrides: Partial<Omit<IVaultFrameStats, 'treasuryPool'>> & Partial<IVaultFrameStats['treasuryPool']> = {},
): IVaultFrameStats {
  const {
    externalCapital = 0n,
    vaultCapital = 0n,
    totalEarnings = 0n,
    vaultEarnings = 0n,
    ...frameOverrides
  } = overrides;

  return {
    frameId: 20,
    bitcoinFeeRevenue: 0n,
    bitcoinLocksCreated: 0,
    securitization: 0n,
    securitizationActivated: 0n,
    treasuryPool: {
      externalCapital,
      vaultCapital,
      totalEarnings,
      vaultEarnings,
    },
    ...frameOverrides,
  };
}
