import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { computed, markRaw, nextTick, reactive, shallowReactive } from 'vue';
import {
  BitcoinFission,
  MiningFrames,
  NetworkConfig,
  emptyCollectAmounts,
  type ArgonQueryClient,
  type BlockWatch,
  BondLot,
  type IBlockHeaderInfo,
  type IAllVaultStats,
  type IVaultFrameStats,
  type MainchainClients,
  Mining,
  StabilizerBuy,
  type Vault,
} from '@argonprotocol/apps-core';
import {
  type FrameSupportTokensMiscIdAmountRuntimeHoldReason,
  getOfflineRegistry,
  PriceIndex,
  type PalletTreasuryBondLot,
} from '@argonprotocol/mainchain';
import BigNumber from 'bignumber.js';
import {
  getBundledMetadata,
  toPlain,
  type TreasuryBondLotByIdResultSpec160Variant6,
} from '@argonprotocol/runtime-client';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { createFinancialPosition, type IFinancialPosition } from '../interfaces/IFinancialPosition.ts';
import { reduceFinancialPositions } from '../lib/financials/index.ts';
import { calculateCollectionEarnings } from '../lib/financials/CollectionEarnings.ts';
import type { IBitcoinFissionRecord } from '../interfaces/IBitcoinFissionRecord.ts';
import type { IBitcoinReleaseRecord } from '../interfaces/IBitcoinReleaseRecord.ts';
import type { IAccountCollectionRecord } from '../lib/db/AccountCollectionsTable.ts';
import type { IWalletEvents, IArgonAccountBalance, IArgonAccountSnapshot } from '../lib/WalletsForArgon.ts';
import type { WalletForArgon } from '../lib/WalletForArgon.ts';
import type { WalletTransfersTable } from '../lib/db/WalletTransfersTable.ts';
import type { IMiningCohortFinancialRecord } from '../interfaces/db/ICohortFrameRecord.ts';
import type { IVaultCapitalHistoryRecord } from '../lib/db/VaultCapitalHistoryTable.ts';
import type { IVaultRevenueEventsRecord } from '../lib/db/VaultRevenueEventsTable.ts';
import type { IBitcoinPublishedSecuritizationHistory } from '../lib/db/BitcoinSecuritizationHistoryTable.ts';
import type { IBondLotHistoryRecord } from '../lib/db/BondLotHistoryTable.ts';
import type { IBondEarningsRecord } from '../lib/db/BondEarningsTable.ts';
import type { IWallet } from '../lib/Wallet.ts';
import { BitcoinLiquid } from '../lib/BitcoinLiquid.ts';
import { createBitcoinLiquids } from '../lib/BitcoinFissions.ts';
import { MiningFinancials } from '../lib/financials/MyMiningSeats.ts';
import { MyVault } from '../lib/MyVault.ts';
import BitcoinLocks from '../lib/BitcoinLocks.ts';
import { BitcoinLockStatus } from '../interfaces/IBitcoinLockRecord.ts';

type FinancialHistoryRestoreArgs = Parameters<typeof import('../lib/recovery/index.ts').restoreFinancialHistory>[0];

const mocks = vi.hoisted(() => {
  const wallet = (address: string, type: IWallet['type']) => ({
    type,
    address,
    availableMicrogons: 0n,
    availableMicronots: 0n,
    reservedMicrogons: 0n,
    reservedMicronots: 0n,
    otherTokens: [],
    fetchErrorMsg: '',
  });
  const fetchArgonotCustody = vi.fn<WalletTransfersTable['fetchArgonotCustody']>(async () => []);

  return {
    argonBonds: {
      lastFinalizedCompletedFrameId: 0,
      get needsHistoryRepair() {
        return this.data.bondHistory.some(record => !record.flexibilityHistoryComplete);
      },
      data: {
        bondLots: [] as BondLot[],
        bondHistory: [] as IBondLotHistoryRecord[],
        dailyEarnings: [] as IBondEarningsRecord[],
        currentFrameId: 1,
        isLoaded: false,
        financialRevision: 0,
      },
      miningFrames: { getFrameDate: vi.fn(() => new Date('2026-07-16T12:00:00Z')) },
      load: vi.fn<() => Promise<void>>(),
      publishRecoveredHistory: vi.fn(async function (this: { data: { financialRevision: number } }) {
        this.data.financialRevision += 1;
      }),
      getOwnBondLots: vi.fn<(clientAt: ArgonQueryClient) => Promise<BondLot[]>>(),
      createFinancialPositions: vi.fn(() => []),
    },
    bitcoinLocks: {
      data: {
        locksByLockId: {} as Record<number, object>,
        pendingLocks: [] as object[],
        latestArgonBlock: undefined as IBlockHeaderInfo | undefined,
        readiness: 'idle' as 'idle' | 'loading' | 'ready' | 'error',
        financialRevision: 0,
      },
      recovery: {},
      load: vi.fn<() => Promise<void>>(),
      currentLoadPromise: Promise.resolve(),
      getAllLocks: vi.fn((): object[] => []),
      createLockSummary: vi.fn((_lock: object) => createBitcoinSummary(0n)),
      isLockFunded: vi.fn<BitcoinLocks['isLockFunded']>(() => true),
      isFinishedStatus: vi.fn(() => false),
      isReleaseStatus: vi.fn(() => false),
      isInactiveForVaultDisplay: vi.fn<BitcoinLocks['isInactiveForVaultDisplay']>(() => false),
      releases: {
        getLatestForLock: vi.fn((): Partial<IBitcoinReleaseRecord> | undefined => undefined),
      },
      refreshLockSummary: vi.fn(),
    },
    bitcoinFissions: {
      data: {
        fissionsById: {} as Record<number, BitcoinFission>,
        collections: [] as IAccountCollectionRecord[],
        readiness: 'idle' as 'idle' | 'loading' | 'ready' | 'error',
        financialRevision: 0,
      },
      recovery: {},
      ownerAccount: '5default',
      load: vi.fn<() => Promise<void>>(),
      currentLoadPromise: Promise.resolve(),
      loadActive: vi.fn(async (_clientAt?: ArgonQueryClient) => [] as BitcoinFission[]),
      getAll: vi.fn(function (this: { data: { fissionsById: Record<number, BitcoinFission> } }) {
        return Object.values(this.data.fissionsById).filter(fission => fission.closedAtArgonBlock === undefined);
      }),
      getArchived: vi.fn(function (this: { data: { fissionsById: Record<number, BitcoinFission> } }) {
        return Object.values(this.data.fissionsById).filter(fission => fission.closedAtArgonBlock !== undefined);
      }),
      getRecords: vi.fn(function (this: { data: { fissionsById: Record<number, BitcoinFission> } }) {
        return Object.values(this.data.fissionsById);
      }),
      getLiquids: vi.fn((): { liquidId: number; fissions: BitcoinFission[] }[] => []),
    },
    blockWatch: {
      bestBlockHeader: { blockNumber: 1, blockHash: '0x1', blockTime: Date.parse('2026-07-16T12:00:00Z') },
      finalizedBlockHeader: { blockNumber: 1, blockHash: '0x1', blockTime: Date.parse('2026-07-16T12:00:00Z') },
      latestHeaders: [{ blockNumber: 1, blockHash: '0x1', blockTime: Date.parse('2026-07-16T12:00:00Z') }],
      finalizedHashes: {} as Record<number, string>,
      getApi: vi.fn(async (_header: IBlockHeaderInfo) => ({
        query: { ticks: { currentTick: async () => 1 } },
      })),
      getHeaderByBlockNumber: vi.fn(async (blockNumber: number) => ({
        blockNumber,
        blockHash: `0x${blockNumber}`,
        blockTime: Date.parse('2026-07-16T12:00:00Z') + (blockNumber - 1) * 60_000,
      })),
    },
    mainchainClients: {},
    config: {
      isLoaded: true,
      isLoadedPromise: Promise.resolve(),
      hasExtensionTreasury: false,
      hasExtensionOperations: false,
      walletAccountsHadPreviousLife: false,
    },
    startup: { isReadyPromise: Promise.resolve() },
    currency: {
      isLoadedPromise: Promise.resolve(),
      microgonsPer: { ARGNOT: 0n },
      priceIndex: {},
      usdTarget: 0,
      fetchMicrogonsInCirculation: vi.fn(async () => 0n),
      convertMicronotTo: vi.fn(() => 0n),
      convertSatToMicrogon: vi.fn(() => 0n),
      convertOtherToMicrogon: vi.fn(() => 0n),
    },
    myMiningSeats: {
      isLoaded: false,
      isLoadedPromise: Promise.resolve(),
      financialRevision: 0,
      financialCohortFrames: [],
      financialProcessedFrames: {},
      serverState: { argonLocalNodeBlockNumber: 0 },
    },
    miningFinancials: {
      loadPositions: vi.fn<MiningFinancials['loadPositions']>(async () => []),
    },
    myVault: {
      createdVault: undefined as Vault | undefined,
      pendingRevenueFrames: [] as MyVault['pendingRevenueFrames'],
      revenuePublication: Promise.resolve(),
      vaults: {
        operatorNamesByVaultId: {},
        miningFrames: {
          getForTick: () => 0,
          frames: [] as MiningFrames['frames'],
          framesById: {} as MiningFrames['framesById'],
        },
        stats: undefined as IAllVaultStats | undefined,
      },
      data: {
        isLoaded: false,
        financialRevision: 0,
        pendingCollectRevenue: 0n,
        argonotCommitment: {
          heldMicronots: 0n,
          committedMicronots: 0n,
          encumberedMicronots: 0n,
        },
      },
      history: {
        loadPositionHistory: vi.fn<
          () => Promise<{ capital: IVaultCapitalHistoryRecord[]; revenue: IVaultRevenueEventsRecord[] }>
        >(async () => ({ capital: [], revenue: [] })),
      },
      loadPublishedFinancialHistory: vi.fn(),
      load: vi.fn<() => Promise<void>>(),
      publishRecoveredHistory: vi.fn(function (this: { data: { financialRevision: number } }) {
        this.data.financialRevision += 1;
      }),
    },
    vaults: { vaultsById: {}, currentState: { statsRevision: 0 }, load: vi.fn<() => Promise<void>>() },
    vaultingStats: {
      isLoadedPromise: Promise.resolve(),
      microgonValueInVaults: 0n,
      argonBurnCapacity: 0,
    },
    walletHistoryRecovery: { hasCompleteCoverage: vi.fn(async () => false) },
    db: {
      vaultRevenueEventsTable: { revision: 0 },
      bitcoinFissionsTable: { fetchAll: vi.fn<() => Promise<IBitcoinFissionRecord[]>>(async () => []) },
      bitcoinSecuritizationHistoryTable: {
        getPublishedSnapshot: vi.fn<() => Promise<IBitcoinPublishedSecuritizationHistory | undefined>>(
          async () => undefined,
        ),
      },
    },
    wallets: {
      isLoadedPromise: Promise.resolve(),
      defaultArgonWallet: wallet('5default', 'argon'),
      miningBotWallet: wallet('5miner', 'miningBot'),
      operationalWallet: wallet('5operational', 'operational'),
      ethereumWallet: {
        ...wallet('0xethereum', 'ethereum'),
        balanceUpdatedAt: new Date('2026-07-17T12:00:00Z'),
      },
      ethereumWallets: {
        persistedWallets: [
          {
            address: '0xethereum',
            data: {
              ...wallet('0xethereum', 'ethereum'),
              balanceUpdatedAt: new Date('2026-07-17T12:00:00Z'),
            },
          },
        ],
        length: 1,
      },
      ethereumFinancialPositions: [] as IFinancialPosition[],
      on: vi.fn(),
    },
    walletsForArgon: {
      events: { on: vi.fn() },
      dbPromise: Promise.resolve({
        walletTransfersTable: {
          argonotCustodyRevision: 0,
          fetchArgonotCustody,
        },
      }),
      createFinancialPositions: vi.fn(async () => []),
      defaultArgonWallet: { address: '5default' },
      miningBotWallet: { address: '5miner' },
      operationalWallet: { address: '5operational' },
      legacyMiningHoldAddress: '',
      ownedAddresses: ['5default', '5miner', '5operational'],
      readAccountSnapshot: vi.fn(
        async ({ header }: { header: IBlockHeaderInfo }): Promise<IArgonAccountSnapshot> => ({
          accounts: [
            {
              address: '5default',
              wallet: { address: '5default' } as WalletForArgon,
              availableMicrogons: 0n,
              reservedMicrogons: 0n,
              availableMicronots: 0n,
              reservedMicronots: 0n,
              microgonHolds: [],
              micronotHolds: [],
            },
          ],
          observation: {
            observedAt: new Date(header.blockTime),
            blockNumber: header.blockNumber,
            blockHash: header.blockHash,
          },
        }),
      ),
      fetchArgonotCustody,
    },
    restoreFinancialHistory: vi.fn(async (_args?: FinancialHistoryRestoreArgs) => ({
      asOfBlock: 1,
      importedBlockCount: 0,
    })),
    needsFinancialHistoryRecovery: vi.fn(async () => true),
    getEnabledFinancialHistoryDomains: vi.fn<
      typeof import('../lib/recovery/index.ts').getEnabledFinancialHistoryDomains
    >(() => []),
  };
});

vi.mock('../stores/wallets.ts', () => ({
  getWalletHistoryRecovery: () => mocks.walletHistoryRecovery,
  getWalletsForArgon: () => mocks.walletsForArgon,
  useWallets: () => mocks.wallets,
}));
vi.mock('../stores/bitcoin.ts', () => ({
  getBitcoinFissions: () => {
    void mocks.bitcoinFissions.load();
    return mocks.bitcoinFissions;
  },
  getBitcoinLocks: () => mocks.bitcoinLocks,
}));
vi.mock('../stores/currency.ts', () => ({ getCurrency: () => mocks.currency }));
vi.mock('../stores/argonBonds.ts', () => ({ getArgonBonds: () => mocks.argonBonds }));
vi.mock('../stores/stabilizerBuys.ts', async () => {
  const { StabilizerBuys } = await import('../lib/StabilizerBuys.ts');
  const buys = new StabilizerBuys(
    mocks.blockWatch as unknown as import('@argonprotocol/apps-core').BlockWatch,
    '5default',
    Promise.resolve(mocks.db as unknown as import('../lib/Db.ts').Db),
  );
  buys.data.isLoaded = true;
  return { getStabilizerBuys: () => buys };
});
vi.mock('../stores/mainchain.ts', () => ({
  getBlockWatch: () => mocks.blockWatch,
  getMainchainClients: () => mocks.mainchainClients,
  getMining: () => new Mining(mocks.mainchainClients as MainchainClients),
}));
vi.mock('../stores/vaults.ts', () => ({
  getMyVault: () => mocks.myVault,
  getVaults: () => mocks.vaults,
}));
vi.mock('../stores/helpers/dbPromise.ts', () => ({ getDbPromise: vi.fn(async () => mocks.db) }));
vi.mock('../stores/myMiningSeats.ts', () => ({ getMyMiningSeats: () => mocks.myMiningSeats }));
vi.mock('../stores/vaultingStats.ts', () => ({ useVaultingStats: () => mocks.vaultingStats }));
vi.mock('../stores/config.ts', () => ({ getConfig: () => mocks.config }));
vi.mock('../stores/startup.ts', () => ({ getAppStartup: () => mocks.startup }));
vi.mock('../lib/recovery/index.ts', () => ({
  getEnabledFinancialHistoryDomains: mocks.getEnabledFinancialHistoryDomains,
  needsFinancialHistoryRecovery: mocks.needsFinancialHistoryRecovery,
  restoreFinancialHistory: mocks.restoreFinancialHistory,
}));

import { useFinancials } from '../stores/financials.ts';
import { getStabilizerBuys } from '../stores/stabilizerBuys.ts';
import { useFinancialHistory } from '../stores/financialHistory.ts';

function getMockBitcoinLiquids() {
  return createBitcoinLiquids({ fissions: Object.values(mocks.bitcoinFissions.data.fissionsById) });
}

const emptyEarningsQueries = {
  treasuryPositions: { positionsByAccount: async () => null },
  stabilizerBuys: {
    buysByAccountAndFrame: { entries: async () => [], multi: async () => [] },
    liquidRepaysByAccountAndGatewayNonce: { entries: async () => [], multi: async () => [] },
    nextSettlementFrameByAccount: async () => null,
  },
};

describe('financials store lifecycle', () => {
  let pinia: Pinia;

  beforeEach(() => {
    const buys = getStabilizerBuys();
    buys.data = reactive({
      ...buys.data,
      positions: [],
      buys: [],
      frameRewards: [],
      payableReward: 0n,
      financialRevision: 0,
      isLoaded: true,
    }) as typeof buys.data;
    pinia = createPinia();
    setActivePinia(pinia);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    mocks.config.isLoadedPromise = Promise.resolve();
    mocks.config.isLoaded = true;
    mocks.config.hasExtensionTreasury = false;
    mocks.config.hasExtensionOperations = false;
    mocks.config.walletAccountsHadPreviousLife = false;
    mocks.startup.isReadyPromise = Promise.resolve();
    mocks.wallets.isLoadedPromise = Promise.resolve();
    mocks.wallets.defaultArgonWallet = reactive({
      ...mocks.wallets.defaultArgonWallet,
      availableMicrogons: 0n,
      reservedMicrogons: 0n,
      availableMicronots: 0n,
      reservedMicronots: 0n,
    });
    mocks.currency.isLoadedPromise = Promise.resolve();
    mocks.currency.microgonsPer.ARGNOT = 0n;
    mocks.currency.convertMicronotTo.mockReturnValue(0n);
    mocks.currency.fetchMicrogonsInCirculation.mockResolvedValue(0n);
    mocks.currency.fetchMicrogonsInCirculation.mockClear();
    mocks.currency.convertSatToMicrogon.mockReturnValue(0n);
    mocks.currency.convertSatToMicrogon.mockClear();
    mocks.argonBonds.load.mockResolvedValue();
    mocks.argonBonds.publishRecoveredHistory.mockClear();
    mocks.argonBonds.data.bondLots = [];
    mocks.argonBonds.data.bondHistory = [];
    mocks.argonBonds.data.dailyEarnings = [];
    mocks.argonBonds.data.currentFrameId = 1;
    mocks.argonBonds.lastFinalizedCompletedFrameId = 0;
    mocks.argonBonds.data.isLoaded = true;
    mocks.argonBonds.data.financialRevision = 0;
    mocks.argonBonds.getOwnBondLots.mockImplementation(async () => mocks.argonBonds.data.bondLots);
    mocks.argonBonds.getOwnBondLots.mockClear();
    mocks.argonBonds.miningFrames.getFrameDate.mockClear();
    mocks.bitcoinLocks.data = {
      locksByLockId: {},
      pendingLocks: [],
      latestArgonBlock: undefined,
      readiness: 'ready',
      financialRevision: 1,
    };
    mocks.bitcoinLocks.load.mockResolvedValue();
    mocks.bitcoinLocks.load.mockClear();
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([]);
    mocks.bitcoinLocks.getAllLocks.mockClear();
    mocks.bitcoinLocks.createLockSummary.mockImplementation(() => createBitcoinSummary(0n));
    mocks.bitcoinLocks.createLockSummary.mockClear();
    mocks.bitcoinFissions.load.mockResolvedValue();
    mocks.bitcoinFissions.load.mockClear();
    mocks.bitcoinFissions.loadActive.mockResolvedValue([]);
    mocks.bitcoinFissions.loadActive.mockClear();
    mocks.bitcoinFissions.getAll.mockClear();
    mocks.bitcoinFissions.getArchived.mockClear();
    mocks.bitcoinFissions.getRecords.mockClear();
    mocks.bitcoinFissions.data = {
      fissionsById: {},
      collections: [],
      readiness: 'ready',
      financialRevision: 1,
    };
    mocks.bitcoinFissions.getLiquids.mockImplementation(getMockBitcoinLiquids);
    mocks.bitcoinFissions.getLiquids.mockClear();
    mocks.db.bitcoinFissionsTable.fetchAll.mockResolvedValue([]);
    mocks.db.bitcoinFissionsTable.fetchAll.mockClear();
    mocks.db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot.mockResolvedValue(undefined);
    mocks.db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot.mockClear();
    mocks.bitcoinLocks.isLockFunded.mockReturnValue(true);
    mocks.bitcoinLocks.isFinishedStatus.mockReturnValue(false);
    mocks.bitcoinLocks.isReleaseStatus.mockReturnValue(false);
    mocks.bitcoinLocks.isInactiveForVaultDisplay.mockReturnValue(false);
    mocks.vaults.load.mockResolvedValue();
    mocks.vaults.currentState = reactive({ statsRevision: 0 });
    mocks.vaultingStats.argonBurnCapacity = 0;
    mocks.vaultingStats.microgonValueInVaults = 0n;
    mocks.myVault.load.mockResolvedValue();
    mocks.myVault.publishRecoveredHistory.mockClear();
    mocks.myVault.revenuePublication = Promise.resolve();
    mocks.myVault.loadPublishedFinancialHistory.mockImplementation(() =>
      MyVault.prototype.loadPublishedFinancialHistory.call(mocks.myVault as unknown as MyVault),
    );
    mocks.myVault.createdVault = undefined;
    mocks.myVault.vaults.stats = undefined;
    mocks.myVault.data.isLoaded = true;
    mocks.myVault.data.financialRevision = 1;
    mocks.myMiningSeats.isLoaded = true;
    mocks.myMiningSeats.financialRevision = 1;
    mocks.miningFinancials.loadPositions = vi.spyOn(MiningFinancials.prototype, 'loadPositions').mockResolvedValue([]);
    mocks.restoreFinancialHistory.mockResolvedValue({ asOfBlock: 1, importedBlockCount: 0 });
    mocks.restoreFinancialHistory.mockClear();
    mocks.needsFinancialHistoryRecovery.mockResolvedValue(false);
    mocks.needsFinancialHistoryRecovery.mockClear();
    mocks.getEnabledFinancialHistoryDomains.mockReturnValue([]);
    mocks.blockWatch.bestBlockHeader = {
      blockNumber: 1,
      blockHash: '0x1',
      blockTime: Date.parse('2026-07-16T12:00:00Z'),
    };
    mocks.blockWatch.finalizedBlockHeader = {
      blockNumber: 1,
      blockHash: '0x1',
      blockTime: Date.parse('2026-07-16T12:00:00Z'),
    };
    mocks.blockWatch.latestHeaders = [mocks.blockWatch.finalizedBlockHeader];
    mocks.blockWatch.finalizedHashes = {};
    mocks.blockWatch.getApi.mockImplementation(async () => ({
      query: {
        ...emptyEarningsQueries,
        ticks: { currentTick: async () => 1 },
        miningSlot: { nextFrameId: async () => 2 },
      },
    }));
    mocks.blockWatch.getApi.mockClear();
    mocks.blockWatch.getHeaderByBlockNumber.mockClear();
    mocks.walletHistoryRecovery.hasCompleteCoverage.mockResolvedValue(false);
    mocks.walletHistoryRecovery.hasCompleteCoverage.mockClear();
    mocks.walletsForArgon.events.on.mockClear();
    mocks.walletsForArgon.readAccountSnapshot.mockImplementation(async ({ header }: { header: IBlockHeaderInfo }) => {
      return createAccountSnapshot(header);
    });
    mocks.walletsForArgon.readAccountSnapshot.mockClear();
    mocks.walletsForArgon.fetchArgonotCustody.mockResolvedValue([]);
    mocks.walletsForArgon.fetchArgonotCustody.mockClear();
    mocks.wallets.on.mockClear();
    mocks.wallets.ethereumWallets = {
      persistedWallets: [
        {
          address: '0xethereum',
          data: {
            ...mocks.wallets.ethereumWallet,
            balanceUpdatedAt: new Date('2026-07-17T12:00:00Z'),
          },
        },
      ],
      length: 1,
    };
    mocks.wallets.ethereumFinancialPositions = [];
    mocks.myVault.history.loadPositionHistory.mockResolvedValue({ capital: [], revenue: [] });
    mocks.myVault.history.loadPositionHistory.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    disposePinia(pinia);
    vi.restoreAllMocks();
  });

  it('includes every Ethereum wallet in the financial aggregate', async () => {
    const firstWallet = {
      ...mocks.wallets.ethereumWallet,
      address: '0xethereum1',
      totalMicrogons: 0n,
      totalMicronots: 0n,
      balanceUpdatedAt: new Date('2026-07-17T12:00:00Z'),
    };
    const secondWallet = {
      ...mocks.wallets.ethereumWallet,
      address: '0xethereum2',
      totalMicrogons: 0n,
      totalMicronots: 0n,
      balanceUpdatedAt: new Date('2026-07-17T12:00:00Z'),
    };
    mocks.wallets.ethereumWallets = {
      persistedWallets: [
        { address: firstWallet.address, data: firstWallet },
        { address: secondWallet.address, data: secondWallet },
      ],
      length: 2,
    };
    mocks.wallets.ethereumFinancialPositions = [
      {
        id: '0xethereum1:ethereum:ARGN',
        kind: 'ethereum-wallet-balance',
        group: 'ethereum',
        label: 'Ethereum ARGN',
        lifecycle: 'available',
        currentValue: 100n,
        wallet: firstWallet,
        asset: 'ethereum:ARGN',
        nativeAmount: 100n,
      },
      {
        id: '0xethereum2:ethereum:ARGN',
        kind: 'ethereum-wallet-balance',
        group: 'ethereum',
        label: 'Ethereum ARGN',
        lifecycle: 'available',
        currentValue: 200n,
        wallet: secondWallet,
        asset: 'ethereum:ARGN',
        nativeAmount: 200n,
      },
    ];

    const financials = useFinancials();

    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.ethereum.currentValue).toBe(300n);
    });
    expect(financials.financialPositionAggregate.netWorth).toBe(300n);
  });

  it('calculates savings restabilization power from circulating ARGN without Treasury access', async () => {
    mocks.currency.fetchMicrogonsInCirculation.mockResolvedValue(10_000_000n);
    mocks.vaultingStats.argonBurnCapacity = 25;

    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    expect(financials.savingsRestabilizationPower).toBe(2.5);
    expect(mocks.currency.fetchMicrogonsInCirculation).toHaveBeenCalledOnce();
    expect(mocks.argonBonds.load).not.toHaveBeenCalled();
    expect(mocks.bitcoinLocks.load).not.toHaveBeenCalled();
    expect(mocks.vaults.load).not.toHaveBeenCalled();
  });

  it('keeps released ARGNOT in the portfolio while the vault subscription catches up', async () => {
    mocks.config.hasExtensionOperations = true;
    mocks.currency.microgonsPer.ARGNOT = 1_000_000n;
    mocks.myVault.createdVault = { vaultId: 10, securitization: 0n, isClosed: false } as Vault;
    mocks.myVault.data.argonotCommitment = {
      heldMicronots: 500n,
      committedMicronots: 500n,
      encumberedMicronots: 0n,
    };
    const snapshot = createAccountSnapshot(mocks.blockWatch.bestBlockHeader);
    snapshot.accounts[0].availableMicronots = 100n;
    snapshot.accounts[0].reservedMicronots = 400n;
    snapshot.accounts[0].micronotHolds = [
      toPlain(
        getOfflineRegistry().createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
          'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
          { id: { Vaults: 'EnterVault' }, amount: 400n },
        ),
      ) as IArgonAccountBalance['micronotHolds'][number],
    ];
    mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue(snapshot);

    const financials = useFinancials();
    await vi.waitFor(() =>
      expect(financials.financialPositionAggregate.groupSummaries.vaulting.currentValue).toBe(400n),
    );
    expect(financials.financialPositionAggregate.groupSummaries.liquid.currentValue).toBe(100n);
    expect(financials.financialPositionAggregate.netWorth).toBe(500n);
  });

  it('keeps the last vault return while current collateral advances ahead of capital history', async () => {
    mocks.config = reactive({ ...mocks.config });
    mocks.config.hasExtensionOperations = true;
    mocks.myVault.data = reactive({ ...mocks.myVault.data });
    mocks.myVault.createdVault = { vaultId: 10, securitization: 100n, isClosed: false } as Vault;
    const createdAt = new Date('2026-07-01T12:00:00Z');
    const history = {
      capital: [
        {
          id: 1,
          walletAddress: '5default',
          vaultId: 10,
          eventType: 'created',
          securitization: 50n,
          blockNumber: 1,
          blockHash: '0x1',
          blockTime: createdAt,
          createdAt,
        },
        {
          id: 2,
          walletAddress: '5default',
          vaultId: 10,
          eventType: 'modified',
          securitization: 100n,
          securitizationTarget: 100n,
          blockNumber: 1,
          blockHash: '0x1',
          blockTime: new Date('2026-07-06T12:00:00Z'),
          createdAt,
        },
      ] as IVaultCapitalHistoryRecord[],
      revenue: [
        {
          id: 1,
          source: 'vaultCollect',
          amount: 10n,
          blockNumber: 1,
          blockHash: '0x1',
          blockTime: createdAt,
          createdAt,
          updatedAt: createdAt,
        },
      ] as IVaultRevenueEventsRecord[],
    };
    mocks.myVault.history.loadPositionHistory.mockImplementation(async () => history);
    mocks.walletsForArgon.readAccountSnapshot.mockImplementation(async ({ header }) => {
      const snapshot = createAccountSnapshot(header);
      const collateral = header.blockNumber === 1 ? 100n : 120n;
      snapshot.accounts[0].availableMicrogons = 200n - collateral;
      snapshot.accounts[0].reservedMicrogons = collateral;
      snapshot.accounts[0].microgonHolds = [
        { id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: collateral },
      ];
      return snapshot;
    });

    const financials = useFinancials();
    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary.percent).toBe(12);
    });
    const previousReturn = financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary;
    const previousAccountReturn = financials.financialPositionAggregate.accountReturn.percent;

    const nextBest = {
      blockNumber: 2,
      blockHash: '0x2',
      blockTime: Date.parse('2026-07-17T12:00:00Z'),
    };
    mocks.blockWatch.bestBlockHeader = nextBest;
    mocks.blockWatch.latestHeaders = [nextBest];
    mocks.myVault.data.financialRevision += 1;

    await vi.waitFor(() => {
      const aggregate = financials.financialPositionAggregate;
      expect(aggregate.groupSummaries.vaulting.currentValue).toBe(120n);
      expect(aggregate.groupSummaries.liquid.currentValue).toBe(80n);
      expect(aggregate.netWorth).toBe(200n);
      expect(aggregate.groupSummaries.vaulting.returnSummary.percent).toBe(previousReturn.percent);
      expect(aggregate.groupSummaries.vaulting.returnSummary.isStale).toBe(true);
      expect(aggregate.accountReturn.percent).toBe(previousAccountReturn);
    });

    // Another incomplete publication must retain the original coherent calculation.
    mocks.myVault.data.financialRevision += 1;
    await vi.waitFor(() => expect(mocks.myVault.history.loadPositionHistory).toHaveBeenCalledTimes(3));
    expect(financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary.percent).toBe(12);

    history.capital.push({
      ...history.capital[0],
      id: 3,
      eventType: 'modified',
      securitization: 120n,
      securitizationTarget: 120n,
      blockNumber: 2,
      blockHash: '0x2',
      blockTime: new Date(nextBest.blockTime),
    });
    mocks.myVault.data.financialRevision += 1;
    const capitalDays = 50 * 5 + 100 * 11;
    await vi.waitFor(() => {
      const group = financials.financialPositionAggregate.groupSummaries.vaulting;
      expect(group.returnSummary.availability).toBe('available');
      expect(group.returnSummary.isStale).toBeFalsy();
      expect(group.returnSummary.percent).toBeCloseTo((10 * 16 * 100) / capitalDays, 10);
      expect(group.positions.find(position => position.kind === 'vault')?.investedCost).toBe(120n);
    });

    mocks.config.hasExtensionOperations = false;
    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary.availability).toBe(
        'not-applicable',
      );
    });
  });

  it('advances mounted vault APY after daily revenue backfill publishes', async () => {
    mocks.config.hasExtensionOperations = true;
    mocks.myVault.createdVault = { vaultId: 10, openedTick: 0, securitization: 100n, isClosed: false } as Vault;
    mocks.argonBonds.lastFinalizedCompletedFrameId = 3;

    const frame: IVaultFrameStats = {
      frameId: 1,
      securitization: 100n,
      securitizationActivated: 100n,
      bitcoinFeeRevenue: 0n,
      bitcoinFeeCouponValueUsed: 0n,
      bitcoinLocksCreated: 0,
      treasuryPool: { vaultEarnings: 10n, totalEarnings: 10n, externalCapital: 0n, vaultCapital: 100n },
    };
    const stats: IAllVaultStats = {
      synchedToFrame: 1,
      argonotStakingByFrame: [],
      vaultsById: {
        10: {
          openedTick: 0,
          baseline: { feeRevenue: 0n, bitcoinLocks: 0 },
          changesByFrame: [frame],
        },
      },
    };
    mocks.myVault.vaults.stats = stats;

    const createdAt = new Date('2026-07-01T00:00:00Z');
    mocks.myVault.history.loadPositionHistory.mockResolvedValue({
      capital: [
        {
          id: 1,
          walletAddress: '5default',
          vaultId: 10,
          eventType: 'created',
          securitization: 100n,
          blockNumber: 1,
          blockHash: '0x1',
          blockTime: createdAt,
          createdAt,
        },
      ],
      revenue: [
        {
          id: 1,
          source: 'vaultCollect',
          amount: 30n,
          blockNumber: 1,
          blockHash: '0x1',
          blockTime: createdAt,
          createdAt,
          updatedAt: createdAt,
        },
      ],
    });
    const snapshot = createAccountSnapshot(mocks.blockWatch.bestBlockHeader, 100n);
    snapshot.accounts[0].reservedMicrogons = 100n;
    snapshot.accounts[0].microgonHolds = [{ id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: 100n }];
    mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue(snapshot);

    const financials = useFinancials();
    await vi.waitFor(() =>
      expect(financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary.apy).toBeDefined(),
    );
    const initialApy = financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary.apy;

    stats.synchedToFrame = 3;
    stats.revenueBackfill = { nextFrame: 3, throughFrame: 3 };
    stats.vaultsById[10].changesByFrame.unshift({
      ...frame,
      frameId: 3,
      treasuryPool: { ...frame.treasuryPool, vaultEarnings: 20n },
    });
    mocks.vaults.currentState.statsRevision += 1;
    await vi.waitFor(() => expect(mocks.myVault.history.loadPositionHistory).toHaveBeenCalledTimes(2));
    expect(financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary.apy).toBe(initialApy);

    delete stats.revenueBackfill;
    mocks.vaults.currentState.statsRevision += 1;
    await vi.waitFor(() => {
      const apy = financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary.apy;
      expect(Math.log1p(apy! / 100)).toBeCloseTo(Math.log(1.1 * 1.2) * (365 / 3));
    });
    expect(mocks.myVault.data.financialRevision).toBe(1);
  });

  it('publishes a locally created Bitcoin lock without rebuilding the account snapshot', async () => {
    mocks.config.hasExtensionTreasury = true;
    mocks.bitcoinLocks.data = reactive({
      locksByLockId: {},
      pendingLocks: [],
      latestArgonBlock: undefined,
      readiness: 'ready',
      financialRevision: 1,
    });
    mocks.bitcoinFissions.data.readiness = 'ready';
    mocks.bitcoinLocks.getAllLocks.mockImplementation(() => mocks.bitcoinLocks.data.pendingLocks);
    const summary = createBitcoinSummary(0n);
    mocks.bitcoinLocks.createLockSummary.mockReturnValue(summary);
    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    const publishedRecords = financials.liquidAllRecords;
    mocks.bitcoinLocks.data.pendingLocks.push(summary.record);
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(financials.bitcoinLockDisplayRecords.map(record => record.uuid)).toEqual(['bitcoin-lock']);
    expect(financials.liquidAllRecords).toBe(publishedRecords);
  });

  it('publishes other financials while Fissions load and refreshes the Liquid breakdown when they are ready', async () => {
    mocks.config.hasExtensionTreasury = true;
    mocks.bitcoinFissions.data = reactive({
      fissionsById: {},
      collections: [],
      readiness: 'loading',
      financialRevision: 0,
    });
    mocks.bitcoinFissions.getLiquids.mockImplementation(() =>
      Object.values(mocks.bitcoinFissions.data.fissionsById).map(fission => ({
        liquidId: fission.liquidId,
        fissions: [fission],
      })),
    );
    const finishFissionLoad = () => {
      mocks.bitcoinFissions.data.fissionsById[7] = new BitcoinFission({
        ownerAccount: '5default',
        fissionId: 7,
        liquidId: 9,
        lockId: 1,
        satoshis: 100_000n,
        liquidityPromised: 50n,
        microgonsAtTargetPerBtc: 100n,
        createdAtArgonBlock: 1,
        ratchetNumber: 0,
        lastUpdatedArgonBlock: 1,
      });
      mocks.bitcoinFissions.data.readiness = 'ready';
      mocks.bitcoinFissions.data.financialRevision += 1;
    };

    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    expect(financials.bitcoinLiquids).toEqual([]);

    finishFissionLoad();
    await vi.waitFor(() => expect(financials.bitcoinLiquids.map(liquid => liquid.liquidId)).toEqual([9]));
  });

  it('publishes a Liquid position when its domain advances its financial revision', async () => {
    const summary = createBitcoinSummary(0n);
    const fission = new BitcoinFission({
      ownerAccount: '5default',
      fissionId: 7,
      liquidId: 9,
      lockId: summary.lockId,
      satoshis: summary.satoshis,
      liquidityPromised: 50n,
      microgonsAtTargetPerBtc: 1_000_000n,
      createdAtArgonBlock: 1,
      createdAtTick: 0,
      createdBlockTime: new Date('2026-07-16T12:00:00Z'),
      ratchetNumber: 0,
      lastUpdatedArgonBlock: 1,
      origin: 'created',
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: 1_000_000n,
          liquidityPromised: 50n,
          amountMinted: 50n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 5n,
          blockNumber: 1,
          tick: 0,
        },
      ],
    });
    const recovered: IBitcoinFissionRecord = {
      ...fission,
      origin: 'created',
      createdAtArgonBlock: 1,
      lastUpdatedArgonBlock: 1,
      ratchets: fission.ratchets,
      feeHistoryCompleteThroughBlock: 1,
      createdAt: new Date('2026-07-16T12:00:00Z'),
      updatedAt: new Date('2026-07-16T12:00:00Z'),
    };
    mocks.config.hasExtensionTreasury = true;
    const priceIndex = new PriceIndex();
    priceIndex.btcUsdPrice = new BigNumber(1);
    priceIndex.argonUsdPrice = new BigNumber(1);
    priceIndex.argonUsdTargetPrice = new BigNumber(1);
    mocks.currency.priceIndex = priceIndex;
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([summary.record]);
    mocks.bitcoinLocks.createLockSummary.mockReturnValue(summary);
    mocks.bitcoinFissions.data = reactive({
      fissionsById: {},
      collections: [],
      readiness: 'ready',
      financialRevision: 0,
    });
    mocks.bitcoinFissions.loadActive.mockImplementation(async () => {
      return Object.values(mocks.bitcoinFissions.data.fissionsById);
    });
    mocks.db.bitcoinFissionsTable.fetchAll.mockImplementation(async () => []);

    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    await vi.waitFor(() => {
      expect(
        financials.financialPositionAggregate.groupSummaries.bitcoin.positions.some(
          position => position.kind === 'bitcoin-liquid',
        ),
      ).toBe(false);
    });
    mocks.bitcoinFissions.data.fissionsById[fission.fissionId] = new BitcoinFission(recovered);
    mocks.bitcoinFissions.data.financialRevision += 1;

    await vi.waitFor(() => {
      expect(
        financials.financialPositionAggregate.groupSummaries.bitcoin.positions.find(
          position => position.kind === 'bitcoin-liquid',
        ),
      ).toMatchObject({
        liquidId: 9,
        transactionFees: 5n,
      });
    });
  });

  it('separates funded Bitcoin wallet holdings from the amount allocated to active Liquids', async () => {
    const summary = createBitcoinSummary(0n, 40_000n);
    summary.record = reactive(summary.record) as typeof summary.record;
    const fission = new BitcoinFission({
      ownerAccount: '5default',
      fissionId: 7,
      liquidId: 9,
      lockId: 1,
      satoshis: 40_000n,
      liquidityPromised: 50n,
      microgonsAtTargetPerBtc: 100n,
      createdAtArgonBlock: 1,
      ratchetNumber: 0,
      lastUpdatedArgonBlock: 1,
    });
    mocks.config.hasExtensionTreasury = true;
    const priceIndex = new PriceIndex();
    priceIndex.btcUsdPrice = new BigNumber(1);
    priceIndex.argonUsdPrice = new BigNumber(1);
    priceIndex.argonUsdTargetPrice = new BigNumber(1);
    mocks.currency.priceIndex = priceIndex;
    mocks.currency.convertSatToMicrogon.mockReturnValue(23n);
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([summary.record]);
    mocks.bitcoinLocks.createLockSummary.mockReturnValue(summary);
    mocks.bitcoinFissions.getLiquids.mockReturnValue([BitcoinLiquid.create({ liquidId: 9, fissions: [fission] })]);

    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    expect(financials.bitcoinWalletTotalSatoshis).toBe(60_000n);
    expect(financials.liquidTotalSatoshis).toBe(40_000n);
    expect(financials.savingsTotalValue).toBe(23n);
    expect(mocks.currency.convertSatToMicrogon).toHaveBeenCalledWith(60_000n);

    summary.record.fissionedSatoshis = summary.record.satoshis;
    await nextTick();

    expect(financials.bitcoinWalletTotalSatoshis).toBe(0n);
  });

  it('repairs collection returns from older recovered history without waiting for another live update', async () => {
    const header = { ...mocks.blockWatch.bestBlockHeader, blockNumber: 20, blockHash: '0x20' };
    mocks.blockWatch.bestBlockHeader = header;
    mocks.blockWatch.finalizedBlockHeader = header;
    mocks.blockWatch.latestHeaders = [header];
    const snapshot = createAccountSnapshot(header);
    snapshot.accounts[0].availableMicronots = 1_000_000n;
    mocks.currency.microgonsPer.ARGNOT = 2_000_000n;
    snapshot.collections = [];
    snapshot.accounts[0].earnings = {
      account: snapshot.accounts[0].address,
      available: { ...emptyCollectAmounts(), vaultEarnings: 10n },
      collected: { ...emptyCollectAmounts(), bitcoinEarnings: 55n, vaultEarnings: 100n },
      collectionEstimateBasis: {
        settledGross: { ...emptyCollectAmounts(), vaultEarnings: 10n },
        withheldToDate: emptyCollectAmounts(),
        pendingBidCostRecovery: emptyCollectAmounts(),
        partialReasons: ['vault-collection'],
      },
      earningsStartFrame: 1,
      hasMoreIndexedEarnings: false,
      hasPoolPositions: false,
      canSettlePoolEarnings: false,
    };
    mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue(snapshot);
    const financials = useFinancials();
    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    expect(financials.liquidDistributedEarnings).toBe(55n);
    const currentWalletValue = financials.financialPositionAggregate.groupSummaries.liquid.currentValue;
    expect(financials.financialPositionAggregate.groupSummaries.liquid.positions).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'wallet-holding', lifecycle: 'unavailable' })]),
    );

    const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
    const frames = new MiningFrames({} as MainchainClients, mocks.blockWatch as unknown as BlockWatch);
    const observedAt = snapshot.observation.observedAt;
    const openedAt = new Date(observedAt.getTime() - 10 * dayMillis);
    frames.framesById = Object.fromEntries(
      [1, 6, 11].map(frameId => [
        frameId,
        {
          frameId,
          dateStart: new Date(openedAt.getTime() + (frameId - 1) * dayMillis),
          frameStartTick: (openedAt.getTime() + (frameId - 1) * dayMillis) / NetworkConfig.tickMillis,
          firstBlockNumber: null,
          firstBlockHash: null,
          firstBlockTick: null,
          firstBlockSpecVersion: null,
        },
      ]),
    );
    frames.currentFrameId = 11;
    const vault = createFinancialPosition(
      'vault',
      {
        id: 'recovered-vault',
        label: 'Vault',
        lifecycle: 'active',
        vaultId: 7,
        startedAt: openedAt,
        securitization: 1_000n,
        uncollectedRevenue: 10n,
        capitalFlows: [{ amount: 1_000n, occurredAt: openedAt }],
        capitalHistory: [],
        frameCapital: [{ frameId: 1, securitization: 1_000n, argonotSecuritizationMicronots: 0n }],
        revenueHistory: [],
      },
      { investedCost: 1_000n, currentValue: 1_000n, paidIncome: 0n, settledPrincipalValue: 0n },
    );
    const groups = reduceFinancialPositions([
      { group: 'vaulting', state: 'ready', positions: [vault], observation: { observedAt } },
    ]).groups;
    const returns = computed(() =>
      calculateCollectionEarnings({
        payments: [
          {
            account: '5default',
            amounts: snapshot.accounts[0].earnings!.available,
            frameId: 11,
            blockTime: observedAt,
          },
        ],
        groups,
        collections: financials.accountSnapshot?.collections ?? [],
        miningFrames: frames,
        accountEarnings: financials.accountSnapshot?.accounts.flatMap(account =>
          account.earnings ? [account.earnings] : [],
        ),
      }).rows.get('vaultEarnings'),
    );
    expect(returns.value).toMatchObject({ isPartial: true, totalProfits: 10n, percent: 1 });
    expect(returns.value?.apy).toBeCloseTo((1.01 ** (365 / 10) - 1) * 100);

    const receipt: IAccountCollectionRecord = {
      account: '5default',
      recipient: '5default',
      blockNumber: 10,
      blockHash: '0x10',
      frameId: 6,
      blockTime: frames.getFrameDate(6),
      extrinsicIndex: 0,
      collectionIndex: 0,
      amounts: { ...emptyCollectAmounts(), vaultEarnings: 100n },
    };
    // The domain publishes coherent backfill while current balances and native earnings stay unchanged.
    mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue({ ...snapshot, collections: [receipt] });
    mocks.walletHistoryRecovery.hasCompleteCoverage.mockResolvedValue(true);
    mocks.walletsForArgon.fetchArgonotCustody.mockResolvedValue([
      {
        id: 1,
        walletAddress: '5default',
        walletName: 'argon',
        amount: 1_000_000n,
        currency: 'argonot',
        transferType: 'transfer',
        isInternal: false,
        extrinsicIndex: 0,
        microgonsForArgonot: 1_000_000n,
        microgonsForUsd: 1_000_000n,
        blockNumber: 5,
        blockHash: '0x5',
        blockTime: openedAt,
        createdAt: openedAt,
        updatedAt: openedAt,
      },
    ]);
    (await mocks.walletsForArgon.dbPromise).walletTransfersTable.argonotCustodyRevision += 1;
    const recovered = mocks.walletsForArgon.events.on.mock.calls.find(
      ([event]) => event === 'history:recovered',
    )![1] as IWalletEvents['history:recovered'];
    recovered({ transfers: 1, argonotCustody: 1, asOfBlock: 19 });
    await vi.waitFor(() => expect(returns.value).toMatchObject({ isPartial: false, totalProfits: 10n, percent: 1 }));
    expect(returns.value?.apy).toBeCloseTo((1.01 ** (365 / 5) - 1) * 100);
    expect(financials.liquidDistributedEarnings).toBe(55n);
    await vi.waitFor(() => {
      const liquid = financials.financialPositionAggregate.groupSummaries.liquid;
      expect(liquid.positions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'wallet-holding',
            lifecycle: 'active',
            nativeAmount: 1_000_000n,
            investedCost: 1_000_000n,
            currentValue: 2_000_000n,
          }),
        ]),
      );
      expect(liquid.currentValue).toBe(currentWalletValue);
    });
  });

  it('includes withdrawal holds while excluding Treasury-held ARGN from the Internal App Wallet total', async () => {
    const registry = getOfflineRegistry();
    const treasuryHold = toPlain(
      registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
        'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
        { id: { Treasury: 'ContributedToTreasury' }, amount: 17n },
      ),
    ) as IArgonAccountBalance['microgonHolds'][number];
    const snapshot = createAccountSnapshot(mocks.blockWatch.bestBlockHeader, 100n);
    snapshot.accounts[0].reservedMicrogons = 40n;
    snapshot.accounts[0].microgonHolds = [
      treasuryHold,
      {
        id: { type: 'AccountCommitments', value: { type: 'WithdrawableFunds' } },
        amount: 23n,
      },
    ];
    mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue(snapshot);
    mocks.wallets.defaultArgonWallet.availableMicrogons = 100n;
    mocks.wallets.defaultArgonWallet.reservedMicrogons = 40n;

    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    expect(financials.financialPositionAggregate.groupSummaries.liquid.currentValue).toBe(140n);
    expect(financials.savingsTotalValue).toBe(123n);
    expect(financials.savingsTotalReadyToUse).toBe(100n);
  });

  it.each([
    {
      name: 'configuration',
      message: 'configuration failed',
      fail: () => {
        mocks.config.isLoadedPromise = Promise.reject(new Error('configuration failed'));
        mocks.startup.isReadyPromise = mocks.config.isLoadedPromise;
      },
    },
    {
      name: 'wallets',
      message: 'wallet loading failed',
      fail: () => {
        mocks.wallets.isLoadedPromise = Promise.reject(new Error('wallet loading failed'));
      },
    },
  ])('settles public loading state when $name fails', async ({ fail, message }) => {
    fail();

    const financialHistory = useFinancialHistory();
    const financials = useFinancials();

    await vi.waitFor(() => {
      expect(financialHistory.historyRecovery).toEqual({
        state: 'error',
        recoveredBlockCount: 0,
        message,
      });
    });
    expect(financials.savingsIsLoaded).toBe(true);
    expect(financials.financialPositionAggregate.readiness).toBe('error');
  });

  it.each([
    {
      group: 'liquid' as const,
      fail: () => {
        mocks.walletHistoryRecovery.hasCompleteCoverage.mockResolvedValue(true);
        mocks.walletsForArgon.fetchArgonotCustody.mockRejectedValueOnce(new Error('wallet loading failed'));
      },
    },
    {
      group: 'mining' as const,
      fail: () => {
        mocks.config.hasExtensionOperations = true;
        mocks.miningFinancials.loadPositions.mockRejectedValueOnce(new Error('mining loading failed'));
      },
    },
    {
      group: 'vaulting' as const,
      fail: () => {
        mocks.config.hasExtensionOperations = true;
        mocks.myVault.history.loadPositionHistory.mockRejectedValueOnce(new Error('vault loading failed'));
      },
    },
    {
      group: 'bonds' as const,
      fail: () => {
        mocks.config.hasExtensionTreasury = true;
        const snapshot = createAccountSnapshot(mocks.blockWatch.bestBlockHeader);
        snapshot.accounts[0].reservedMicrogons = 1n;
        snapshot.accounts[0].microgonHolds = [
          { id: { type: 'Treasury', value: { type: 'ContributedToTreasury' } }, amount: 1n },
        ];
        mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue(snapshot);
      },
    },
    {
      group: 'bitcoin' as const,
      fail: () => {
        mocks.config.hasExtensionTreasury = true;
        mocks.bitcoinLocks.getAllLocks.mockImplementationOnce(() => {
          throw new Error('Bitcoin loading failed');
        });
      },
    },
  ])('keeps other mainchain groups available when $group fails', async ({ group, fail }) => {
    fail();

    const financials = useFinancials();

    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries[group].state).toBe('error');
    });
    for (const currentGroup of ['liquid', 'mining', 'vaulting', 'bonds', 'bitcoin'] as const) {
      if (currentGroup === group) continue;
      expect(financials.financialPositionAggregate.groupSummaries[currentGroup].state).toBe('ready');
    }
    expect(financials.financialPositionAggregate.readiness).toBe('partial');
  });

  it('adds Stabilizer rewards to the coherent wallet book only after payout', async () => {
    const registry = getOfflineRegistry();
    const buys = getStabilizerBuys();
    const position = markRaw(
      new StabilizerBuy(
        12,
        {
          pendingLiquidRepays: 0n,
          liquidRepaymentRewardRate: null,
          principal: 100n,
          capturedDiscount: 10n,
          bidRate: BigNumber(0.25),
          positiveBidCount: 1,
        },
        {
          matchingRate: BigNumber(1),
          totalMatchingBasis: 10n,
          budget: 100n,
          remainingBudget: 95n,
          remainingMatchingBasis: 1_000_000_000n,
          maturesAtFrame: 1,
        },
      ),
    );
    buys.data.positions = [position];
    buys.data.payableReward = 5n;
    buys.data.frameRewards = [];
    mocks.config.hasExtensionTreasury = false;
    mocks.config.hasExtensionOperations = false;
    let isPaid = false;
    mocks.blockWatch.getApi.mockImplementation(async () => ({
      registry,
      query: {
        ...emptyEarningsQueries,
        ticks: { currentTick: async () => 1 },
        treasuryPositions: {
          positionsByAccount: async () => ({ collectAccrued: { stabilizerBuyEarnings: isPaid ? 0n : 5n } }),
        },
        stabilizerBuys: {
          buysByAccountAndFrame: Object.assign(() => undefined, {
            multi: async (keys: readonly unknown[]) =>
              keys.map(() => {
                if (isPaid) return registry.createType('Option<PalletStabilizerBuysAccountFrameBuys>');
                return registry.createType('Option<PalletStabilizerBuysAccountFrameBuys>', {
                  ...position.purchase,
                  bidRate: 25,
                });
              }),
          }),
          liquidRepaysByAccountAndGatewayNonce: { multi: async () => [] },
          nextSettlementFrameByAccount: async () => registry.createType('Option<u64>'),
        },
      },
    }));
    mocks.walletsForArgon.readAccountSnapshot.mockImplementation(async ({ header }: { header: IBlockHeaderInfo }) => {
      const snapshot = createAccountSnapshot(header, isPaid ? 115n : 10n);
      if (!isPaid) {
        snapshot.accounts[0].reservedMicrogons = 100n;
        snapshot.accounts[0].microgonHolds = [
          { id: { type: 'StabilizerBuys', value: { type: 'PurchasePrincipal' } }, amount: 100n },
        ];
      }
      return snapshot;
    });
    const financials = useFinancials();
    await vi.waitFor(() =>
      expect(financials.financialPositionAggregate.groupSummaries.stabilizer.currentValue).toBe(100n),
    );
    expect(financials.financialPositionAggregate.netWorth).toBe(110n);

    isPaid = true;
    expect(mocks.walletsForArgon.readAccountSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ includeHolds: true }),
    );
    const paidBlock = { blockNumber: 2, blockHash: '0xpaid2', blockTime: Date.parse('2026-07-16T12:01:00Z') };
    mocks.blockWatch.bestBlockHeader = paidBlock;
    mocks.blockWatch.latestHeaders.push(paidBlock);
    const balanceListener = mocks.wallets.on.mock.calls.find(
      ([event]) => event === 'balance-change',
    )?.[1] as () => void;
    balanceListener();
    await vi.waitFor(() => expect(financials.financialPositionAggregate.groupSummaries.stabilizer.state).toBe('stale'));
    expect(financials.financialPositionAggregate.groupSummaries.liquid.currentValue).toBe(10n);
    expect(financials.financialPositionAggregate.groupSummaries.stabilizer.currentValue).toBe(100n);
    expect(financials.financialPositionAggregate.netWorth).toBe(110n);

    buys.data.positions = [];
    buys.data.payableReward = 0n;
    buys.data.frameRewards = [];
    buys.data.financialRevision += 1;
    await vi.waitFor(() => expect(financials.financialPositionAggregate.groupSummaries.stabilizer.state).toBe('ready'));
    expect(financials.financialPositionAggregate.groupSummaries.liquid.currentValue).toBe(115n);
    expect(financials.financialPositionAggregate.groupSummaries.stabilizer.currentValue).toBe(0n);
    expect(financials.financialPositionAggregate.netWorth).toBe(115n);
  });

  it('keeps bonds and pending mint correctly classified through a best-block handoff', async () => {
    const registry = new TypeRegistry();
    registry.setMetadata(
      new Metadata(registry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-161'))![1]),
    );
    const finalized = mocks.blockWatch.finalizedBlockHeader;
    const best1 = {
      blockNumber: 2,
      blockHash: '0xbest2',
      blockTime: Date.parse('2026-07-16T12:01:00Z'),
    };
    const best2 = {
      blockNumber: 3,
      blockHash: '0xbest3',
      blockTime: Date.parse('2026-07-16T12:02:00Z'),
    };
    const runtimeLot = toPlain(
      registry.createType<PalletTreasuryBondLot>('PalletTreasuryBondLot', {
        owner: `0x${'11'.repeat(32)}`,
        program: { Argonot: null },
        bonds: 20,
        createdFrameId: 1,
        participatedFrames: 0,
        lastFrameEarningsFrameId: 1,
        lastFrameEarnings: 0,
        cumulativeEarnings: 2_000_000,
        releaseFrameId: null,
        releaseReason: null,
      }),
    ) as NonNullable<TreasuryBondLotByIdResultSpec160Variant6>;
    const treasuryHold = toPlain(
      registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
        'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
        {
          id: { Treasury: 'ContributedToTreasury' },
          amount: 20_000_000n,
        },
      ),
    ) as IArgonAccountBalance['micronotHolds'][number];
    const bitcoinSummary = createBitcoinSummary(0n);
    const firstSnapshot = createAccountSnapshot(best1, 50n);
    const secondSnapshot = createAccountSnapshot(best2, 100n);
    for (const snapshot of [firstSnapshot, secondSnapshot]) {
      snapshot.accounts[0].reservedMicronots = 20_000_000n;
      snapshot.accounts[0].micronotHolds = [treasuryHold];
    }

    mocks.config.hasExtensionTreasury = true;
    mocks.currency.microgonsPer.ARGNOT = 1_000_000n;
    mocks.currency.priceIndex = {
      btcUsdPrice: { isZero: () => false },
      argonUsdTargetPrice: { isZero: () => false },
    };
    const finalizedClient = { query: { ...emptyEarningsQueries, ticks: { currentTick: async () => 1 } } };
    const best1Client = { query: { ...emptyEarningsQueries, ticks: { currentTick: async () => 1 } } };
    const best2Client = { query: { ...emptyEarningsQueries, ticks: { currentTick: async () => 2 } } };
    mocks.blockWatch.bestBlockHeader = best1;
    mocks.blockWatch.latestHeaders = [finalized, best1];
    mocks.blockWatch.getApi.mockImplementation(async header => {
      if (header.blockHash === best1.blockHash) return best1Client;
      if (header.blockHash === best2.blockHash) return best2Client;
      return finalizedClient;
    });
    const bondLot = new BondLot(1, runtimeLot, runtimeLot.owner);
    mocks.argonBonds.data = reactive({
      ...mocks.argonBonds.data,
      bondLots: [markRaw(bondLot)],
      bondHistory: [
        {
          id: 1,
          accountId: bondLot.owner,
          programType: 'Argonot',
          bondLotId: bondLot.id,
          nativeAsset: 'ARGNOT',
          nativePrincipal: 20_000_000n,
          entryArgonotRateMicrogons: 1_000_000n,
          createdFrame: 1,
          firstObservedBlockNumber: 1,
          firstObservedBlockHash: '0x1',
          flexibilityHistory: [],
          flexibilityHistoryComplete: true,
          lastObservedBlockNumber: 1,
          earningsDestination: 'Owner',
          earningsBackfills: [],
          earningsComplete: true,
          createdAt: new Date('2026-07-01T00:00:00Z'),
          updatedAt: new Date('2026-07-01T00:00:00Z'),
        },
      ],
    });
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([bitcoinSummary.record]);
    mocks.bitcoinLocks.createLockSummary.mockReturnValue(bitcoinSummary);
    const fission = new BitcoinFission({
      ownerAccount: '5default',
      fissionId: 0,
      liquidId: 0,
      lockId: bitcoinSummary.lockId,
      satoshis: bitcoinSummary.satoshis,
      liquidityPromised: 50n,
      microgonsAtTargetPerBtc: 100n,
      createdAtArgonBlock: 1,
      ratchetNumber: 0,
      lastUpdatedArgonBlock: 1,
    });
    fission.pendingMints = [
      {
        queueIndex: 0n,
        fissionId: fission.fissionId,
        lockId: fission.lockId,
        ownerAccount: fission.ownerAccount,
        remainingAmount: 50n,
        maxAmountPerFrame: 50n,
      },
    ];
    mocks.bitcoinFissions.data.fissionsById[fission.fissionId] = fission;
    mocks.walletsForArgon.readAccountSnapshot
      .mockResolvedValueOnce(firstSnapshot)
      .mockResolvedValueOnce(secondSnapshot)
      .mockResolvedValue(secondSnapshot);
    mocks.wallets.defaultArgonWallet.availableMicrogons = 50n;

    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.bitcoinLiquidPendingMintMicrogons).toBe(50n));
    expect(financials.savingsTotalValue).toBe(100n);
    expect(financials.financialPositionAggregate.groupSummaries.bonds.currentValue).toBe(20_000_000n);
    expect(financials.bondSummariesByAsset.ARGN.currentValue).toBe(0n);
    expect(financials.bondSummariesByAsset.ARGNOT.currentValue).toBe(20_000_000n);
    expect(financials.bondSummariesByAsset.ARGNOT.returnSummary.percent).toBe(10);
    expect(financials.financialPositionAggregate.netWorth).toBe(20_000_200n);
    expect(mocks.blockWatch.getApi).toHaveBeenCalledWith(best1);
    expect(mocks.argonBonds.getOwnBondLots).not.toHaveBeenCalled();
    expect(mocks.walletHistoryRecovery.hasCompleteCoverage).toHaveBeenCalledWith(finalized.blockNumber);

    mocks.blockWatch.bestBlockHeader = best2;
    mocks.blockWatch.latestHeaders = [finalized, best1, best2];
    mocks.argonBonds.data.bondHistory[0].earningsComplete = false;
    fission.pendingMints = [];
    mocks.wallets.defaultArgonWallet.availableMicrogons = 100n;
    const balanceListener = mocks.wallets.on.mock.calls.find(([event]) => event === 'balance-change')?.[1] as
      | (() => void)
      | undefined;
    balanceListener!();

    await vi.waitFor(() => expect(financials.bitcoinLiquidPendingMintMicrogons).toBe(0n));
    expect(financials.savingsTotalValue).toBe(100n);
    expect(financials.financialPositionAggregate.groupSummaries.bonds.currentValue).toBe(20_000_000n);
    expect(financials.bondSummariesByAsset.ARGNOT.returnSummary).toMatchObject({ percent: 10, isStale: true });
    expect(financials.financialPositionAggregate.netWorth).toBe(20_000_200n);
    for (const group of ['liquid', 'mining', 'vaulting', 'bonds', 'bitcoin'] as const) {
      expect(financials.financialPositionAggregate.groupSummaries[group].observation).toMatchObject({
        blockNumber: best2.blockNumber,
        blockHash: best2.blockHash,
      });
    }

    mocks.argonBonds.data.bondHistory[0].earningsComplete = true;
    mocks.argonBonds.data.financialRevision += 1;
    await vi.waitFor(() => expect(financials.bondSummariesByAsset.ARGNOT.returnSummary.isStale).toBeFalsy());
    expect(financials.bondSummariesByAsset.ARGNOT.returnSummary.percent).toBe(10);
  });

  it('keeps waiting-to-mint savings through Bitcoin release until the queued mint pays out', async () => {
    mocks.config.hasExtensionTreasury = true;
    const summary = reactive(createBitcoinSummary(0n));
    const fission = new BitcoinFission({
      ownerAccount: '5default',
      fissionId: 0,
      liquidId: 0,
      lockId: summary.lockId,
      satoshis: summary.satoshis,
      liquidityPromised: 50n,
      microgonsAtTargetPerBtc: 50_000n,
      createdAtArgonBlock: 1,
      ratchetNumber: 0,
      lastUpdatedArgonBlock: 1,
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          microgonsAtTargetPerBtc: 50_000n,
          amountMinted: 50n,
          amountBurned: 0n,
          mintPending: 50n,
          blockNumber: 1,
        },
      ],
    });
    fission.reconcilePendingMints([
      {
        queueIndex: 0n,
        fissionId: fission.fissionId,
        lockId: fission.lockId,
        ownerAccount: fission.ownerAccount,
        remainingAmount: 50n,
        maxAmountPerFrame: 5n,
      },
    ]);
    mocks.bitcoinFissions.data = reactive({
      ...mocks.bitcoinFissions.data,
      fissionsById: { [fission.fissionId]: markRaw(fission) },
    });
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([summary.record]);
    mocks.bitcoinLocks.createLockSummary.mockReturnValue(summary);
    mocks.bitcoinLocks.isLockFunded.mockImplementation(
      BitcoinLocks.prototype.isLockFunded.bind(BitcoinLocks.prototype),
    );
    mocks.bitcoinLocks.isInactiveForVaultDisplay.mockImplementation(
      BitcoinLocks.prototype.isInactiveForVaultDisplay.bind(BitcoinLocks.prototype),
    );
    mocks.wallets.defaultArgonWallet.availableMicrogons = 50n;
    mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue(
      createAccountSnapshot(mocks.blockWatch.finalizedBlockHeader, 50n),
    );

    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.bitcoinLiquidPendingMintMicrogons).toBe(50n));
    expect(financials.savingsTotalValue).toBe(100n);

    summary.record.status = BitcoinLockStatus.Releasing;
    summary.status = BitcoinLockStatus.Releasing;
    await nextTick();

    expect(financials.bitcoinLiquidPendingMintMicrogons).toBe(50n);
    expect(financials.savingsTotalValue).toBe(100n);

    summary.record.status = BitcoinLockStatus.Released;
    summary.status = BitcoinLockStatus.Released;
    fission.closedAtArgonBlock = 2;
    mocks.bitcoinFissions.data.financialRevision += 1;
    await vi.waitFor(() => expect(financials.liquidVisibleRecords).toHaveLength(0));

    expect(financials.bitcoinLiquidPendingMintMicrogons).toBe(50n);
    expect(financials.savingsTotalValue).toBe(100n);

    fission.reconcilePendingMints([]);
    mocks.bitcoinFissions.data.financialRevision += 1;
    mocks.wallets.defaultArgonWallet.availableMicrogons = 100n;
    mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue(
      createAccountSnapshot(mocks.blockWatch.finalizedBlockHeader, 100n),
    );
    const balanceListener = mocks.wallets.on.mock.calls.find(([event]) => event === 'balance-change')?.[1] as
      | (() => void)
      | undefined;
    balanceListener!();
    await vi.waitFor(() => expect(financials.bitcoinLiquidPendingMintMicrogons).toBe(0n));
    await vi.waitFor(() => expect(financials.defaultWalletAccount?.availableMicrogons).toBe(100n));

    expect(financials.savingsTotalValue).toBe(100n);
  });

  it('does not mix account values and observations when the best block changes during the read', async () => {
    const firstBest = {
      blockNumber: 2,
      blockHash: '0xbest2',
      blockTime: Date.parse('2026-07-16T12:01:00Z'),
    };
    const nextBest = {
      blockNumber: 3,
      blockHash: '0xbest3',
      blockTime: Date.parse('2026-07-16T12:02:00Z'),
    };
    mocks.blockWatch.bestBlockHeader = firstBest;
    mocks.blockWatch.latestHeaders = [mocks.blockWatch.finalizedBlockHeader, firstBest];
    mocks.walletsForArgon.readAccountSnapshot
      .mockImplementationOnce(async () => {
        mocks.blockWatch.bestBlockHeader = nextBest;
        mocks.blockWatch.latestHeaders = [mocks.blockWatch.finalizedBlockHeader, firstBest, nextBest];
        return createAccountSnapshot(firstBest, 100n);
      })
      .mockResolvedValue(createAccountSnapshot(nextBest, 200n));

    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    const liquid = financials.financialPositionAggregate.groupSummaries.liquid;
    expect([
      [firstBest.blockHash, 100n],
      [nextBest.blockHash, 200n],
    ]).toContainEqual([liquid.observation?.blockHash, liquid.currentValue]);
  });

  it('retries an account snapshot when its block is removed by a reorg', async () => {
    const replacedBest = {
      blockNumber: 2,
      blockHash: '0xreplaced',
      blockTime: Date.parse('2026-07-16T12:01:00Z'),
    };
    const canonicalBest = {
      blockNumber: 2,
      blockHash: '0xcanonical',
      blockTime: Date.parse('2026-07-16T12:01:01Z'),
    };
    mocks.blockWatch.bestBlockHeader = replacedBest;
    mocks.blockWatch.latestHeaders = [mocks.blockWatch.finalizedBlockHeader, replacedBest];
    mocks.walletsForArgon.readAccountSnapshot
      .mockImplementationOnce(async () => {
        mocks.blockWatch.bestBlockHeader = canonicalBest;
        mocks.blockWatch.latestHeaders = [mocks.blockWatch.finalizedBlockHeader, canonicalBest];
        return createAccountSnapshot(replacedBest, 100n);
      })
      .mockResolvedValueOnce(createAccountSnapshot(canonicalBest, 200n));

    const financials = useFinancials();

    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.liquid).toMatchObject({
        state: 'ready',
        currentValue: 200n,
        observation: {
          blockNumber: canonicalBest.blockNumber,
          blockHash: canonicalBest.blockHash,
        },
      });
    });
    expect(mocks.walletsForArgon.readAccountSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ header: canonicalBest }),
    );
  });

  it('keeps the coherent book visible while a mining source recovers', async () => {
    const miningPosition = {
      id: 'mining-custody',
      kind: 'mining-balance',
      group: 'mining',
      label: 'Mining balance',
      lifecycle: 'active',
      currentValue: 25n,
      accountId: '5miner',
      asset: 'ARGN',
      amount: 25n,
    } satisfies IFinancialPosition;
    const nextBest = {
      blockNumber: 2,
      blockHash: '0x2',
      blockTime: Date.parse('2026-07-16T12:01:00Z'),
    };
    mocks.config.hasExtensionOperations = true;
    mocks.miningFinancials.loadPositions.mockResolvedValue([miningPosition]);
    const financials = useFinancials();
    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.mining.currentValue).toBe(25n);
    });

    vi.useFakeTimers();
    mocks.miningFinancials.loadPositions.mockRejectedValueOnce(new Error('Mining details are still loading'));
    mocks.blockWatch.bestBlockHeader = nextBest;
    mocks.blockWatch.latestHeaders = [mocks.blockWatch.finalizedBlockHeader, nextBest];
    const balanceListener = mocks.wallets.on.mock.calls.find(([event]) => event === 'balance-change')?.[1] as
      | (() => void)
      | undefined;
    balanceListener!();

    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.mining.state).toBe('stale');
    });
    expect(financials.financialPositionAggregate.groupSummaries.mining.currentValue).toBe(25n);
    expect(financials.financialPositionAggregate.groupSummaries.liquid.state).toBe('ready');

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.mining.state).toBe('ready');
    });
    expect(financials.financialPositionAggregate.groupSummaries.mining.currentValue).toBe(25n);
    expect(financials.financialPositionAggregate.groupSummaries.mining.observation?.blockHash).toBe(nextBest.blockHash);
    expect(financials.financialPositionAggregate.groupSummaries.liquid.state).toBe('ready');
  });

  it.each([true, false])(
    'releases expired mining collateral while the bot frame lags (header frame: %s)',
    async hasHeaderFrame => {
      mocks.miningFinancials.loadPositions.mockRestore();
      mocks.config.hasExtensionOperations = true;
      mocks.walletHistoryRecovery.hasCompleteCoverage.mockResolvedValue(true);
      mocks.currency.microgonsPer.ARGNOT = 1_000_000n;
      mocks.myMiningSeats = shallowReactive(mocks.myMiningSeats);
      const cohort: IMiningCohortFinancialRecord = {
        id: 12,
        progress: 100,
        transactionFeesTotal: 0n,
        micronotsStakedPerSeat: 10_000_000n,
        microgonsBidPerSeat: 20_000_000n,
        seatCountWon: 1,
        microgonsToBeMinedPerSeat: 0n,
        micronotsToBeMinedPerSeat: 0n,
        argonotPriceAtBid: 1_000_000n,
        closingArgonotPrice: 1_000_000n,
        micronotsMinedTotal: 1_000_000n,
        microgonsMinedTotal: 20_000_000n,
        microgonsMintedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
        createdAt: '2026-07-01T00:00:00Z',
        updatedAt: '2026-07-11T00:00:00Z',
      };
      Object.assign(mocks.myMiningSeats, {
        latestFrameId: 21,
        miningCohorts: [cohort],
        financialCohortFrames: [],
        financialProcessedFrames: {},
        currentFrameBids: [],
        db: {
          walletTransfersTable: { fetchArgonotCustodyBoundaries: async () => [] },
        },
        currency: mocks.currency,
        miningFrames: { getFrameDate: (frameId: number) => new Date(Date.UTC(2026, 6, frameId)) },
      });
      const firstBest = {
        blockNumber: 1,
        blockHash: '0x1',
        blockTime: Date.parse('2026-07-21T12:00:00Z'),
        ...(hasHeaderFrame ? { frameId: 21 } : {}),
      };
      const nextBest = {
        blockNumber: 2,
        blockHash: '0x2',
        blockTime: Date.parse('2026-07-22T12:00:00Z'),
        ...(hasHeaderFrame ? { frameId: 22 } : {}),
      };
      mocks.blockWatch.bestBlockHeader = firstBest;
      mocks.blockWatch.latestHeaders = [firstBest];
      let isFrameAvailable = true;
      mocks.blockWatch.getApi.mockImplementation(async header => ({
        query: {
          ...emptyEarningsQueries,
          ticks: { currentTick: async () => 1 },
          miningSlot: { nextFrameId: async () => (isFrameAvailable ? (header.blockNumber === 1 ? 22 : 23) : null) },
        },
      }));
      mocks.walletsForArgon.readAccountSnapshot.mockImplementation(async ({ header }) => {
        const snapshot = createAccountSnapshot(header);
        snapshot.accounts.push({
          ...snapshot.accounts[0],
          address: '5miner',
          wallet: mocks.wallets.miningBotWallet as unknown as WalletForArgon,
          availableMicronots: 11_000_000n,
          micronotHolds:
            header.blockNumber === 1
              ? [{ id: { type: 'MiningSlot', value: { type: 'RegisterAsMiner' } }, amount: 10_000_000n }]
              : [],
        });
        return snapshot;
      });

      const financials = useFinancials();
      await vi.waitFor(() => {
        expect(financials.financialPositionAggregate.groupSummaries.mining).toMatchObject({
          state: 'ready',
          positions: expect.arrayContaining([
            expect.objectContaining({ kind: 'mining-argonot', lifecycle: 'held', micronots: 10_000_000n }),
          ]),
        });
      });

      mocks.blockWatch.bestBlockHeader = nextBest;
      mocks.blockWatch.latestHeaders = [firstBest, nextBest];
      cohort.closingArgonotPrice = 0n;
      if (!hasHeaderFrame) {
        vi.useFakeTimers();
        isFrameAvailable = false;
      }
      const balanceListener = mocks.wallets.on.mock.calls.find(
        ([event]) => event === 'balance-change',
      )?.[1] as () => void;
      balanceListener();

      if (!hasHeaderFrame) {
        await vi.waitFor(() => {
          expect(financials.financialPositionAggregate.groupSummaries.mining).toMatchObject({
            state: 'stale',
            observation: { blockHash: firstBest.blockHash },
            positions: expect.arrayContaining([
              expect.objectContaining({ kind: 'mining-argonot', lifecycle: 'held', micronots: 10_000_000n }),
            ]),
          });
        });
        vi.mocked(console.error).mockClear();
        isFrameAvailable = true;
        await vi.advanceTimersByTimeAsync(1_000);
      }

      await vi.waitFor(() => {
        expect(financials.financialPositionAggregate.groupSummaries.mining).toMatchObject({
          state: 'ready',
          observation: { blockHash: nextBest.blockHash },
          currentValue: 11_000_000n,
          positions: expect.arrayContaining([
            expect.objectContaining({ kind: 'mining-cohort', lifecycle: 'completed', currentValue: 0n }),
            expect.objectContaining({ kind: 'mining-argonot', lifecycle: 'active', micronots: 10_000_000n }),
          ]),
        });
      });
      expect(financials.financialPositionAggregate.groupSummaries.mining.returnSummary.isStale).toBe(true);
      expect(financials.financialPositionAggregate.accountReturn.availability).toBe('partial');

      // The finalized closing mark arrives after the account snapshot, while the server head is further ahead.
      cohort.closingArgonotPrice = 1_000_000n;
      mocks.myMiningSeats.serverState.argonLocalNodeBlockNumber = 3;
      mocks.myMiningSeats.financialRevision += 1;
      await vi.waitFor(() => {
        const mining = financials.financialPositionAggregate.groupSummaries.mining;
        expect(mining.returnSummary.availability).toBe('available');
        expect(mining.returnSummary.isStale ?? false).toBe(false);
        expect(mining.observation?.blockHash).toBe(nextBest.blockHash);
        expect(financials.financialPositionAggregate.accountReturn.availability).toBe('available');
      });
      expect(financials.financialPositionAggregate.groupSummaries.liquid.state).toBe('ready');
      expect(console.error).not.toHaveBeenCalled();
    },
  );

  it('uses deployed product positions rather than the wallet checkpoint for account RTD', async () => {
    const miningPosition = {
      id: 'mining-cohort:1',
      kind: 'mining-cohort',
      group: 'mining',
      label: 'Mining cohort 1',
      lifecycle: 'completed',
      currentValue: 0n,
      investedCost: 100n,
      paidIncome: 30n,
      settledPrincipalValue: 0n,
      startedAt: new Date('2026-07-01T00:00:00Z'),
      endedAt: new Date('2026-07-10T00:00:00Z'),
      cohort: {} as IMiningCohortFinancialRecord,
      recoveredValue: 30n,
      remainingSeatValue: 0n,
      performanceEndingCapital: 130n,
    } satisfies IFinancialPosition;
    mocks.config.hasExtensionOperations = true;
    mocks.miningFinancials.loadPositions.mockResolvedValue([miningPosition]);
    const financials = useFinancials();

    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.mining.state).toBe('ready');
    });
    expect(financials.financialPositionAggregate.accountReturn).toMatchObject({
      availability: 'available',
      percent: 30,
      investmentPositionCount: 1,
    });
  });

  it('keeps enabled domains pending until imported-account coverage is confirmed', async () => {
    mocks.config.hasExtensionTreasury = true;
    mocks.config.walletAccountsHadPreviousLife = true;
    mocks.getEnabledFinancialHistoryDomains.mockReturnValue(['bitcoin', 'bonds', 'vaulting']);
    let finishCoverageCheck: ((needsRecovery: boolean) => void) | undefined;
    mocks.needsFinancialHistoryRecovery.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishCoverageCheck = resolve;
        }),
    );

    const financialHistory = useFinancialHistory();
    const financials = useFinancials();

    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.liquid.state).toBe('ready');
    });
    await vi.waitFor(() => expect(mocks.needsFinancialHistoryRecovery).toHaveBeenCalled());
    expect(financialHistory.historyRecoveryByDomain.bonds.state).toBe('checking');
    expect(financialHistory.historyRecoveryByDomain.bitcoin.state).toBe('checking');

    finishCoverageCheck?.(false);
    await vi.waitFor(() => expect(financialHistory.historyRecoveryByDomain.bonds.state).toBe('ready'));
    expect(financialHistory.historyRecovery.state).toBe('ready');
    expect(mocks.restoreFinancialHistory).not.toHaveBeenCalled();
    expect(mocks.walletsForArgon.readAccountSnapshot).toHaveBeenCalledOnce();
  });

  it('runs background Bitcoin history recovery from domain readiness without reloading current state', async () => {
    mocks.config.hasExtensionTreasury = true;
    mocks.config.walletAccountsHadPreviousLife = true;
    mocks.getEnabledFinancialHistoryDomains.mockReturnValue(['bitcoin']);
    mocks.needsFinancialHistoryRecovery.mockResolvedValue(true);
    mocks.bitcoinLocks.load.mockImplementation(() => new Promise<void>(() => undefined));
    let finishRecovery: (() => void) | undefined;
    mocks.bitcoinFissions.load.mockImplementation(() => new Promise<void>(() => undefined));
    mocks.restoreFinancialHistory.mockImplementation(async args => {
      await new Promise<void>(resolve => {
        finishRecovery = resolve;
      });
      args?.onDomainComplete?.({ domain: 'bitcoin', asOfBlock: 1 });
      return { asOfBlock: 1, importedBlockCount: 0 };
    });

    const financialHistory = useFinancialHistory();
    const financials = useFinancials();

    await vi.waitFor(() => expect(mocks.restoreFinancialHistory).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(financials.financialPositionAggregate.groupSummaries.liquid.state).toBe('ready'));
    expect(financialHistory.historyRecovery.state).not.toBe('ready');
    finishRecovery?.();
    await vi.waitFor(() => expect(financialHistory.historyRecoveryByDomain.bitcoin.state).toBe('ready'));
    expect(financialHistory.historyRecovery.state).toBe('ready');
  });

  it('does not scan missing checkpoints during ordinary app loading without a previous-life wallet', async () => {
    mocks.config.hasExtensionTreasury = true;
    mocks.getEnabledFinancialHistoryDomains.mockReturnValue(['bitcoin', 'bonds']);
    mocks.needsFinancialHistoryRecovery.mockResolvedValue(false);

    const financialHistory = useFinancialHistory();
    const financials = useFinancials();

    await vi.waitFor(() => expect(financials.savingsIsLoaded).toBe(true));
    expect(mocks.needsFinancialHistoryRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ recoverMissingCheckpointsFor: [] }),
    );
    expect(mocks.restoreFinancialHistory).not.toHaveBeenCalled();
    expect(financialHistory.historyRecovery.state).toBe('ready');
  });

  it('initializes history after startup discovers a previously used account', async () => {
    const { getEnabledFinancialHistoryDomains } =
      await vi.importActual<typeof import('../lib/recovery/index.ts')>('../lib/recovery/index.ts');
    mocks.getEnabledFinancialHistoryDomains.mockImplementation(getEnabledFinancialHistoryDomains);
    let finishStartup!: () => void;
    mocks.startup.isReadyPromise = new Promise<void>(resolve => (finishStartup = resolve));
    let finishCoverageCheck!: (needsRecovery: boolean) => void;
    mocks.needsFinancialHistoryRecovery.mockImplementation(
      () => new Promise<boolean>(resolve => (finishCoverageCheck = resolve)),
    );
    const financialHistory = useFinancialHistory();
    await new Promise(resolve => setImmediate(resolve));

    mocks.config.walletAccountsHadPreviousLife = true;
    finishStartup();
    await vi.waitFor(() => expect(financialHistory.historyRecoveryByDomain.bitcoin.state).toBe('checking'));
    finishCoverageCheck(false);
    await vi.waitFor(() => expect(financialHistory.historyRecovery.state).toBe('ready'));
    expect(financialHistory.historyRecoveryByDomain.bonds.state).toBe('ready');
    expect(financialHistory.historyRecoveryByDomain.vaulting.state).toBe('ready');
  });

  it('catches up an existing financial-history checkpoint for a current-app wallet', async () => {
    mocks.config.hasExtensionTreasury = true;
    mocks.getEnabledFinancialHistoryDomains.mockReturnValue(['bitcoin', 'bonds']);
    mocks.needsFinancialHistoryRecovery.mockResolvedValue(true);

    const financialHistory = useFinancialHistory();

    await vi.waitFor(() => expect(mocks.restoreFinancialHistory).toHaveBeenCalledOnce());
    expect(mocks.restoreFinancialHistory).toHaveBeenCalledWith(
      expect.objectContaining({ recoverMissingCheckpointsFor: [], force: false }),
    );
    expect(financialHistory.historyRecovery.state).toBe('ready');
  });

  it('allows an explicit missing-data scan without a previous-life wallet', async () => {
    mocks.config.hasExtensionTreasury = true;
    mocks.getEnabledFinancialHistoryDomains.mockReturnValue(['bitcoin', 'bonds']);

    const financialHistory = useFinancialHistory();
    await financialHistory.restoreFinancialHistory(true);

    expect(mocks.needsFinancialHistoryRecovery).toHaveBeenCalledOnce();
    expect(mocks.restoreFinancialHistory).toHaveBeenCalledWith(
      expect.objectContaining({ enabledDomains: ['bitcoin', 'bonds'], force: true }),
    );
    expect(financialHistory.historyRecovery.state).toBe('ready');
  });

  it('exposes persisted Bitcoin rows and settled performance before the complete financial snapshot is ready', () => {
    const cachedSummary = createBitcoinSummary(0n);
    const persistedSummary = {
      ...cachedSummary,
      status: 'Released',
      unlockAmount: 40n,
      receivedLiquidity: 30n,
      historicalTotalFees: 20n,
      record: {
        ...cachedSummary.record,
        status: 'Released',
        removalReason: 'released',
        removalBlockTime: new Date('2026-07-17T12:00:00Z'),
        btcPriceAtRemovalMicrogons: 1_200_000n,
        isHistoryRecoveryPending: false,
      },
    };
    mocks.config.hasExtensionTreasury = true;
    mocks.wallets.isLoadedPromise = new Promise(() => undefined);
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([persistedSummary.record]);
    mocks.bitcoinLocks.createLockSummary.mockReturnValue(persistedSummary);
    mocks.bitcoinLocks.releases.getLatestForLock.mockReturnValue({
      argonTxFeeMicrogons: 3n,
      bitcoinNetworkFee: 1_000n,
      compensationMicrogons: 0n,
    });

    const financials = useFinancials();

    expect(financials.bitcoinLockDisplayRecords).toEqual([persistedSummary]);
    expect(financials.bitcoinLockPerformanceByUuid[persistedSummary.uuid]).toEqual({
      profit: -30n,
      percent: -30,
    });
    expect(financials.savingsIsLoaded).toBe(false);
  });

  it('uses the live Bitcoin record after loading its financial snapshot', async () => {
    const snapshotSummary = createBitcoinSummary(0n);
    snapshotSummary.record = {
      ...snapshotSummary.record,
      isHistoryRecoveryPending: true,
    };
    const liveRecord = {
      ...snapshotSummary.record,
      isHistoryRecoveryPending: false,
    };
    mocks.config.hasExtensionTreasury = true;
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([liveRecord]);
    mocks.bitcoinLocks.createLockSummary.mockReturnValue(snapshotSummary);

    const financials = useFinancials();

    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.liquid.state).toBe('ready');
    });
    expect(financials.bitcoinLockDisplayRecords[0]?.record).toEqual(liveRecord);
    expect(financials.bitcoinLockDisplayRecords[0]?.record.isHistoryRecoveryPending).toBe(false);
  });

  it('publishes recovered Liquid fees through the finalized block while the best block is newer', async () => {
    const finalized = {
      blockNumber: 10,
      blockHash: '0xfinalized10',
      blockTime: Date.parse('2026-07-16T12:09:00Z'),
    };
    const best = {
      blockNumber: 11,
      blockHash: '0xbest11',
      blockTime: Date.parse('2026-07-16T12:10:00Z'),
    };
    const summary = createBitcoinSummary(0n);
    const fission = new BitcoinFission({
      ownerAccount: '5default',
      fissionId: 7,
      liquidId: 9,
      lockId: summary.lockId,
      satoshis: summary.satoshis,
      liquidityPromised: 50n,
      microgonsAtTargetPerBtc: 1_000_000n,
      createdAtArgonBlock: finalized.blockNumber,
      createdAtTick: 0,
      createdBlockTime: new Date(finalized.blockTime),
      ratchetNumber: 0,
      lastUpdatedArgonBlock: finalized.blockNumber,
      origin: 'created',
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: 1_000_000n,
          liquidityPromised: 50n,
          amountMinted: 50n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 5n,
          blockNumber: finalized.blockNumber,
          tick: 0,
        },
      ],
    });
    const recovered: IBitcoinFissionRecord = {
      ...fission,
      origin: 'created',
      createdAtArgonBlock: finalized.blockNumber,
      lastUpdatedArgonBlock: finalized.blockNumber,
      ratchets: fission.ratchets,
      feeHistoryCompleteThroughBlock: finalized.blockNumber,
      createdAt: new Date(finalized.blockTime),
      updatedAt: new Date(finalized.blockTime),
    };
    mocks.config.hasExtensionTreasury = true;
    const priceIndex = new PriceIndex();
    priceIndex.btcUsdPrice = new BigNumber(1);
    priceIndex.argonUsdPrice = new BigNumber(1);
    priceIndex.argonUsdTargetPrice = new BigNumber(1);
    mocks.currency.priceIndex = priceIndex;
    mocks.blockWatch.finalizedBlockHeader = finalized;
    mocks.blockWatch.bestBlockHeader = best;
    mocks.blockWatch.latestHeaders = [finalized, best];
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([summary.record]);
    mocks.bitcoinLocks.createLockSummary.mockReturnValue(summary);
    mocks.bitcoinFissions.data.fissionsById[fission.fissionId] = new BitcoinFission(recovered);
    mocks.db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot.mockResolvedValue({
      asOfBlock: finalized.blockNumber,
      terms: [
        {
          lockId: summary.lockId,
          termIndex: 0,
          origin: 'created',
          startTick: 0,
          startBlockNumber: finalized.blockNumber,
          securitizedSatoshis: summary.satoshis,
          securitizationCoverageMicrogons: 100n,
          cumulativeNetSecurityFee: 10n,
          addedNetSecurityFee: 10n,
        },
      ],
    });

    const financials = useFinancials();

    await vi.waitFor(() => {
      const liquid = financials.financialPositionAggregate.groupSummaries.bitcoin.positions.find(
        position => position.kind === 'bitcoin-liquid',
      );
      expect(liquid).toMatchObject({
        cosignerGuaranteeCost: 10n,
        transactionFees: 5n,
        totalFees: 15n,
      });
      expect(liquid?.totalReturn).toBeTypeOf('number');
    });
  });

  it('archives funded Bitcoin history without presenting abandoned lock requests as transactions', () => {
    const baseSummary = createBitcoinSummary(0n);
    const abandonedSummary = {
      ...baseSummary,
      uuid: 'abandoned-lock-request',
      status: 'LockFailedAcknowledged',
      record: {
        ...baseSummary.record,
        uuid: 'abandoned-lock-request',
        status: 'LockFailedAcknowledged',
      },
    };
    const releasedSummary = {
      ...baseSummary,
      uuid: 'released-lock',
      status: 'Released',
      record: {
        ...baseSummary.record,
        uuid: 'released-lock',
        status: 'Released',
        removalReason: 'released',
      },
    };
    mocks.bitcoinLocks.getAllLocks.mockReturnValue([abandonedSummary.record, releasedSummary.record]);
    mocks.bitcoinLocks.createLockSummary.mockImplementation(lock => {
      return lock === abandonedSummary.record ? abandonedSummary : releasedSummary;
    });
    mocks.bitcoinLocks.isInactiveForVaultDisplay.mockReturnValue(true);

    const financials = useFinancials();

    expect(financials.liquidInvisibleRecords).toEqual([releasedSummary]);
  });

  it('publishes successful domain history when Bitcoin recovery fails', async () => {
    const registry = getOfflineRegistry();
    const runtimeLot = toPlain(
      registry.createType<PalletTreasuryBondLot>('PalletTreasuryBondLot', {
        owner: `0x${'11'.repeat(32)}`,
        program: { Vault: { vaultId: 10, sharingPercent: 0, bonusPercent: 0 } },
        bonds: 10,
        createdFrameId: 1,
        participatedFrames: 1,
        lastFrameEarningsFrameId: 1,
        lastFrameEarnings: 1_000_000,
        cumulativeEarnings: 1_000_000,
        releaseFrameId: null,
        releaseReason: null,
        isFlexible: true,
      }),
    ) as NonNullable<TreasuryBondLotByIdResultSpec160Variant6>;
    const treasuryHold = toPlain(
      registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
        'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
        {
          id: { Treasury: 'ContributedToTreasury' },
          amount: 10_000_000n,
        },
      ),
    ) as IArgonAccountBalance['microgonHolds'][number];
    const vaultHold = toPlain(
      registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
        'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
        {
          id: { Vaults: 'EnterVault' },
          amount: 8_000_000n,
        },
      ),
    ) as IArgonAccountBalance['microgonHolds'][number];
    mocks.blockWatch.bestBlockHeader = { ...mocks.blockWatch.bestBlockHeader, blockNumber: 2, blockHash: '0x2' };
    mocks.blockWatch.finalizedBlockHeader = mocks.blockWatch.bestBlockHeader;
    mocks.blockWatch.latestHeaders = [mocks.blockWatch.finalizedBlockHeader];
    mocks.blockWatch.getApi.mockImplementation(async () => ({
      query: {
        ...emptyEarningsQueries,
        ticks: { currentTick: async () => 2 },
        miningSlot: { nextFrameId: async () => 3 },
      },
    }));
    mocks.argonBonds.data = shallowReactive({ ...mocks.argonBonds.data, currentFrameId: 2 });
    mocks.argonBonds.lastFinalizedCompletedFrameId = 1;

    const snapshot = createAccountSnapshot(mocks.blockWatch.bestBlockHeader);
    snapshot.accounts[0].reservedMicrogons = 18_000_000n;
    snapshot.accounts[0].microgonHolds = [treasuryHold, vaultHold];

    mocks.config.hasExtensionTreasury = true;
    mocks.config.hasExtensionOperations = true;
    mocks.config.walletAccountsHadPreviousLife = true;
    mocks.getEnabledFinancialHistoryDomains.mockReturnValue(['bitcoin', 'bonds', 'vaulting']);
    mocks.needsFinancialHistoryRecovery.mockResolvedValue(true);
    const bondLot = BondLot.fromRuntime(1, runtimeLot, '5default');
    mocks.argonBonds.data.bondLots = [bondLot];
    mocks.argonBonds.data.bondHistory = [
      {
        id: 1,
        accountId: bondLot.owner,
        programType: bondLot.programType,
        bondLotId: bondLot.id,
        vaultId: bondLot.vaultId,
        nativeAsset: bondLot.nativeAsset,
        nativePrincipal: bondLot.bondMicrogons,
        createdFrame: bondLot.createdFrameId,
        purchaseBlockTime: new Date('2026-07-01T00:00:00Z'),
        firstObservedBlockNumber: 1,
        firstObservedBlockHash: '0x1',
        flexibilityHistory: [
          {
            isFlexible: true,
            cumulativeEarningsMicrogons: 0n,
            source: 'purchase',
            blockNumber: 1,
            blockHash: '0x1',
            blockTime: new Date('2026-07-01T00:00:00Z'),
          },
        ],
        flexibilityHistoryComplete: true,
        lastObservedBlockNumber: 2,
        earningsDestination: 'Owner',
        earningsBackfills: [],
        earningsComplete: true,
        createdAt: new Date('2026-07-01T00:00:00Z'),
        updatedAt: new Date('2026-07-01T00:00:00Z'),
      },
    ];
    mocks.myVault.createdVault = {
      vaultId: 10,
      securitization: 8_000_000n,
      isClosed: false,
      openedDate: new Date('2026-07-01T00:00:00Z'),
    } as Vault;
    mocks.myVault.history.loadPositionHistory.mockResolvedValue({
      capital: [
        {
          id: 1,
          walletAddress: '5default',
          vaultId: 10,
          eventType: 'created',
          securitization: 8_000_000n,
          blockNumber: 1,
          blockHash: '0x1',
          blockTime: new Date('2026-07-01T00:00:00Z'),
          createdAt: new Date('2026-07-01T00:00:00Z'),
        },
      ],
      revenue: [],
    });
    mocks.walletsForArgon.readAccountSnapshot.mockResolvedValue(snapshot);
    mocks.restoreFinancialHistory.mockImplementation(async (args?: FinancialHistoryRestoreArgs) => {
      args?.onDomainComplete?.({ domain: 'bonds', asOfBlock: 2 });
      args?.onDomainComplete?.({ domain: 'vaulting', asOfBlock: 2 });
      args?.onDomainComplete?.({ domain: 'bitcoin', asOfBlock: 0, error: 'indexer unavailable' });
      throw new Error('indexer unavailable');
    });

    const financialHistory = useFinancialHistory();
    const financials = useFinancials();

    await vi.waitFor(() => {
      expect(financialHistory.historyRecovery.state).toBe('error');
    });
    expect(financialHistory.historyRecoveryByDomain.bonds.state).toBe('ready');
    expect(financialHistory.historyRecoveryByDomain.vaulting.state).toBe('ready');
    expect(financialHistory.historyRecoveryByDomain.bitcoin.state).toBe('error');
    expect(financials.financialPositionAggregate.groupSummaries.bonds.currentValue).toBe(10_000_000n);
    expect(financials.financialPositionAggregate.groupSummaries.vaulting.currentValue).toBe(8_000_000n);
    expect(financials.financialPositionAggregate.groupSummaries.bonds.returnSummary).toMatchObject({
      availability: 'unavailable',
      investedCost: 0n,
    });
    expect(financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary).toMatchObject({
      availability: 'unavailable',
      investedCost: 0n,
    });

    mocks.argonBonds.data.dailyEarnings = [
      {
        accountId: bondLot.owner,
        programType: bondLot.programType,
        bondLotId: bondLot.id,
        frameId: 1,
        bonds: 10,
        isFlexible: true,
        displacedMicrogons: 0n,
        earningsMicrogons: 1_000_000n,
        earningsDestination: 'Owner',
        payoutBlockNumber: 2,
        payoutBlockHash: '0x2',
      },
    ];
    mocks.argonBonds.data.bondHistory[0].earningsHistoryThroughFrame = 1;
    mocks.argonBonds.data.financialRevision += 1;

    await vi.waitFor(() => {
      expect(financials.financialPositionAggregate.groupSummaries.bonds.returnSummary).toMatchObject({
        availability: 'available',
        investedCost: 10_000_000n,
        paidIncome: 1_000_000n,
      });
      expect(financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary).toMatchObject({
        availability: 'available',
        investedCost: 8_000_000n,
        paidIncome: 0n,
      });
    });
    expect(financialHistory.historyRecoveryByDomain.bitcoin.state).toBe('error');
  });
});

function createAccountSnapshot(
  header: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash' | 'blockTime'>,
  availableMicrogons = 0n,
): IArgonAccountSnapshot {
  return {
    accounts: [
      {
        address: '5default',
        wallet: mocks.wallets.defaultArgonWallet as unknown as WalletForArgon,
        availableMicrogons,
        reservedMicrogons: 0n,
        availableMicronots: 0n,
        reservedMicronots: 0n,
        microgonHolds: [],
        micronotHolds: [],
      },
    ],
    observation: {
      observedAt: new Date(header.blockTime),
      blockNumber: header.blockNumber,
      blockHash: header.blockHash,
    },
  };
}

function createBitcoinSummary(pendingLiquidity: bigint, fissionedSatoshis = 0n) {
  const record = {
    uuid: 'bitcoin-lock',
    lockId: 1,
    status: 'LockFunded',
    satoshis: 100_000n,
    liquidityPromised: 50n,
    lockedTargetPrice: 100n,
    isHistoryRecoveryPending: false,
    fissionedSatoshis,
    ratchets: [
      {
        mintAmount: 50n,
        mintPending: pendingLiquidity,
        lockedTargetPrice: 100n,
        securityFee: 0n,
        txFee: 0n,
        burned: 0n,
        blockHeight: 1,
        oracleBitcoinBlockHeight: 1,
      },
    ],
    createdAt: new Date('2026-07-16T12:00:00Z'),
  };

  return {
    uuid: record.uuid,
    lockId: record.lockId,
    status: record.status,
    statusDetails: {
      hasObservedFundingSignal: true,
      showReadyForBitcoin: false,
      isFundingSeenInMempoolOnly: false,
    },
    lockProcessingDetails: { progressPct: 100, confirmations: 1, expectedConfirmations: 1 },
    lockProcessingError: '',
    satoshis: record.satoshis,
    valueOfBtc: 100n,
    totalLiquidity: 50n,
    pendingLiquidity,
    receivedLiquidity: 50n - pendingLiquidity,
    valueBeyondLiquidity: 0n,
    startingCapital: 100n,
    endingCapital: 100n,
    ratchetPercent: 0,
    totalReturn: 0,
    securityFees: 0n,
    totalFees: 0n,
    unlockAmount: 100n,
    createdAt: record.createdAt,
    record,
  };
}
