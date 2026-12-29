import { useEarnings } from '../../src-vue/stores/earnings.ts';
import * as Vue from 'vue';
import { AddressBook } from '../../src-vue/lib/AddressBook.ts';
import type { IContactRecord } from '../../src-vue/lib/db/ContactsTable.ts';
import { getAddressBook } from '../../src-vue/stores/addressBook.ts';
import {
  emptyCollectAmounts,
  BondLot,
  BiddingCalculator,
  BiddingCalculatorData,
  TreasuryRewards,
  defaultMicrogonsPer,
  MoveFrom,
  MoveTo,
  MoveToken,
  NetworkConfig,
  UnitOfMeasurement,
  createTypedEventEmitter,
} from '@argonprotocol/apps-core';
import { PriceIndex, getOfflineRegistry } from '@argonprotocol/mainchain';
import { toPlain, type CurrentRuntimeConstants } from '@argonprotocol/runtime-client';
import { Metadata } from '@polkadot/types';
import { decorateConstants } from '@polkadot/types/metadata/decorate';
import BigNumber from 'bignumber.js';
import { BitcoinNetwork } from '@argonprotocol/bitcoin';
import { BitcoinCooperativeReleases } from '../../src-vue/lib/BitcoinCooperativeReleases.ts';
import { VaultCollectBuilder } from '../../src-vue/lib/VaultCollectBuilder.ts';
import { MyVault } from '../../src-vue/lib/MyVault.ts';
import BitcoinLocks from '../../src-vue/lib/BitcoinLocks.ts';
import { BitcoinLockStatus } from '../../src-vue/interfaces/IBitcoinLockRecord.ts';
import { BitcoinFissions } from '../../src-vue/lib/BitcoinFissions.ts';
import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia';
import { fn, mocked } from 'storybook/test';
import {
  MiningSetupStatus,
  OnboardingSetupStatus,
  TopTab,
  VaultingSetupStatus,
  type IConfig,
} from '../../src-vue/interfaces/IConfig.ts';
import { Config } from '../../src-vue/lib/Config.ts';
import { Currency } from '../../src-vue/lib/Currency.ts';
import { calculatePositionReturn, reduceFinancialPositions } from '../../src-vue/lib/financials/index.ts';
import { GlobalCouncil } from '../../src-vue/lib/GlobalCouncil.ts';
import { MintingAuthorities } from '../../src-vue/lib/MintingAuthorities.ts';
import { MoveCapital } from '../../src-vue/lib/MoveCapital.ts';
import { WalletKeys } from '../../src-vue/lib/WalletKeys.ts';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import type { TransactionInfo } from '../../src-vue/lib/TransactionInfo.ts';
import { getOperationalRewardConfig, subscribeOperationalAccount } from '../../src-vue/lib/OperationalAccount.ts';
import { defaultWalletData, type IWalletData, WalletType } from '../../src-vue/lib/Wallet.ts';
import { WalletForArgon } from '../../src-vue/lib/WalletForArgon.ts';
import { WalletsForArgon, type IWalletEvents } from '../../src-vue/lib/WalletsForArgon.ts';
import { WalletForBitcoin } from '../../src-vue/lib/WalletForBitcoin.ts';
import { BitcoinLockRelease } from '../../src-vue/lib/txs/BitcoinLock.release.ts';
import { BitcoinLockCreate } from '../../src-vue/lib/txs/BitcoinLock.create.ts';
import { getArgonBonds, getBondTransactionOperations } from '../../src-vue/stores/argonBonds.ts';
import { useBasics } from '../../src-vue/stores/basics.ts';
import {
  getBitcoinFissions,
  getBitcoinLockCoupons,
  getBitcoinLocks,
  getBitcoinTransactionOperations,
} from '../../src-vue/stores/bitcoin.ts';
import {
  getBot,
  getAppStartup,
  getInstaller,
  getServers,
  getServerMaintenance,
  useStartupStore,
} from '../../src-vue/stores/startup.ts';
import { useCertificationController } from '../../src-vue/stores/certificationController.ts';
import { getConfig } from '../../src-vue/stores/config.ts';
import { getCurrency } from '../../src-vue/stores/currency.ts';
import { useFinancials } from '../../src-vue/stores/financials.ts';
import { useFinancialHistory, type IFinancialHistoryRecoveryState } from '../../src-vue/stores/financialHistory.ts';
import { getDbPromise } from '../../src-vue/stores/helpers/dbPromise.ts';
import {
  getBiddingCalculator,
  getBiddingCalculatorData,
  getMainchainClient,
  getMiningBotSubaccountCount,
  getMiningFrames,
  getMining,
} from '../../src-vue/stores/mainchain.ts';
import { useMiningAssetBreakdown } from '../../src-vue/stores/miningAssetBreakdown.ts';
import { useMiningStats } from '../../src-vue/stores/miningStats.ts';
import { getMyMiningSeats } from '../../src-vue/stores/myMiningSeats.ts';
import { useTour } from '../../src-vue/stores/tour.ts';
import { getEthereumMoveTracker } from '../../src-vue/stores/moveFromEthereum.ts';
import { getEthereumOutboundTransferTracker } from '../../src-vue/stores/moveToEthereum.ts';
import { getTransactionTracker } from '../../src-vue/stores/transactions.ts';
import { useVaultingAssetBreakdown } from '../../src-vue/stores/vaultingAssetBreakdown.ts';
import { useVaultingStats } from '../../src-vue/stores/vaultingStats.ts';
import {
  getCrosschainHistory,
  getKnownCrosschainSourceIdentities,
  getMyVault,
  getVaults,
} from '../../src-vue/stores/vaults.ts';
import {
  getMiningSetup,
  getMoveCapital,
  getAccountSecurity,
  getWalletKeys,
  getWalletsForArgon,
  getWalletHistoryRecovery,
  exposeMasterMnemonic,
  useWallets,
} from '../../src-vue/stores/wallets.ts';

type ScenarioOptions = {
  selectedTab: TopTab;
  config?: Partial<ReturnType<typeof getConfig>>;
  bitcoinLockCreate?: BitcoinLockCreate;
  myVaultId?: number;
};

export function setupAppScenario({
  selectedTab,
  config: configOverrides = {},
  bitcoinLockCreate,
  myVaultId,
}: ScenarioOptions) {
  mocked(subscribeOperationalAccount).mockImplementation(() => new Promise(() => undefined));
  const previousPinia = getActivePinia();
  if (previousPinia) disposePinia(previousPinia);
  setActivePinia(createPinia());
  const contacts: IContactRecord[] = [];
  mocked(getDbPromise, { partial: true }).mockReturnValue(
    Promise.resolve({
      contactsTable: {
        fetchAll: fn(async () => [...contacts]),
        save: fn(async (record: IContactRecord, { previousAddress }: { previousAddress?: string } = {}) => {
          const addresses = [record.address, record.miningAddress].filter(Boolean);
          if (
            contacts.some(
              contact =>
                contact.address !== previousAddress &&
                (addresses.includes(contact.address) ||
                  (contact.miningAddress && addresses.includes(contact.miningAddress))),
            )
          )
            return undefined;
          const index = contacts.findIndex(contact => contact.address === previousAddress);
          if (previousAddress && index < 0) return undefined;
          if (index >= 0) contacts[index] = record;
          else contacts.push(record);
          return record;
        }),
      },
      bitcoinFissionsTable: { fetchAll: fn(async () => []) },
      walletTransfersTable: { fetchByWalletAddress: fn(async () => []), fetchAll: fn(async () => []) },
      observedTransactionsTable: { fetchAll: fn(async () => []) },
      cohortsTable: { fetchBidHistory: fn(async () => []) },
      transactionsTable: {
        fetchAll: fn(async () => []),
        terminalStatusRevision: 0,
        fetchStatusHistory: fn(async () => []),
      },
      vaultRevenueEventsTable: { fetchAll: fn(async () => []), revision: 0 },
    }) as unknown as ReturnType<typeof getDbPromise>,
  );

  let addressBook: AddressBook | undefined;
  mocked(getAddressBook).mockImplementation(() => {
    if (!addressBook) {
      addressBook = new AddressBook(
        getDbPromise(),
        getWalletKeys(),
        () => getMainchainClient(false),
        () => useCertificationController().operationalInvites,
      );
      addressBook.data = Vue.reactive(addressBook.data);
    }
    if (!addressBook.data.isLoaded) void addressBook.load().catch(() => undefined);
    return addressBook;
  });

  const certificationDetails = Vue.reactive<NonNullable<IConfig['certificationDetails']>>({
    hasSavedMnemonic: false,
    showBonusTooltip: true,
    dismissedCompletionNoticeStepIds: [],
  });
  const setCertificationDetails = fn(
    (details: Partial<NonNullable<IConfig['certificationDetails']>>): NonNullable<IConfig['certificationDetails']> =>
      Object.assign(certificationDetails, details),
  );
  const config = Vue.reactive({
    isLoaded: true,
    isLoadedPromise: Promise.resolve(),
    experimental: Config.getDefault('experimental') as IConfig['experimental'],
    selectedTab,
    returnMetric: 'RTD' as IConfig['returnMetric'],
    hasExtensionOperations: true,
    hasExtensionTreasury: false,
    miningSetupStatus: MiningSetupStatus.None,
    vaultingSetupStatus: VaultingSetupStatus.None,
    onboardingSetupStatus: OnboardingSetupStatus.None,
    miningBotAccountPreviousHistory: null,
    hasSavedBiddingRules: false,
    hasSavedVaultSetup: false,
    isServerAdded: false,
    isServerInstalled: false,
    isServerInstalling: false,
    serverInstaller: Config.getDefault('serverInstaller') as IConfig['serverInstaller'],
    serverDetails: Config.getDefault('serverDetails') as IConfig['serverDetails'],
    servers: Config.getDefault('servers') as IConfig['servers'],
    certificationDetails,
    hasMiningSeats: false,
    biddingRules: Config.getDefault('biddingRules') as IConfig['biddingRules'],
    miningGoals: Config.getDefault('miningGoals') as IConfig['miningGoals'],
    saveMiningGoals: fn(async (goals: IConfig['miningGoals']) => {
      config.miningGoals = goals;
    }),
    vaultSetup: Config.getDefault('vaultSetup') as IConfig['vaultSetup'],
    save: fn(async () => undefined),
    setCertificationDetails,
    ...configOverrides,
  });
  const defaultArgonWallet = Vue.reactive<IWalletData<WalletType.argon>>({
    ...defaultWalletData,
    type: WalletType.argon,
    address: '5SyntheticInternalWallet',
    otherTokens: [],
  });
  const miningBotWallet = Vue.reactive<IWalletData<'miningBot'>>({
    ...defaultWalletData,
    type: WalletType.miningBot,
    address: '5SyntheticMiningWallet',
    otherTokens: [],
  });
  const defaultArgonDomainWallet = new WalletForArgon(WalletType.argon, defaultArgonWallet.address, getDbPromise());
  defaultArgonDomainWallet.data = defaultArgonWallet;
  const miningBotDomainWallet = new WalletForArgon('miningBot', miningBotWallet.address, getDbPromise());
  miningBotDomainWallet.data = miningBotWallet;
  const argonWallets = Object.create(WalletsForArgon.prototype) as WalletsForArgon;
  Object.assign(argonWallets, {
    data: Vue.shallowReactive({ commitmentSnapshots: new Map(), isCommitmentLoading: false, commitmentError: '' }),
    refreshCommitment: fn(async () => undefined),
    readReceiptHistory: fn(async () => []),
    readCollectionHistory: fn(async () => []),
    feeWalletAddresses: Promise.resolve([]),
    blockWatch: {},
    defaultArgonWallet: Vue.markRaw(defaultArgonDomainWallet),
    miningBotWallet: Vue.markRaw(miningBotDomainWallet),
    operationalWallet: Vue.markRaw(new WalletForArgon('operational', '', getDbPromise())),
    events: createTypedEventEmitter<IWalletEvents>(),
    readAccountWithdrawalNotices: fn(async () => null),
    readAccountCommitments: fn(
      async (accounts: readonly string[]) =>
        new Map(
          accounts.map(account => [
            account,
            {
              status: 'not-activated' as const,
              defaultAccount: account,
              rewardShareParts: 1_000_000 as const,
            },
          ]),
        ),
    ),
    resolveAccountCommitmentDefaultAccount: fn(async (account: string) => account),
  });
  mocked(getWalletsForArgon, { partial: true }).mockReturnValue(argonWallets);
  Object.defineProperty(argonWallets, 'dbPromise', { get: () => getDbPromise() });
  bitcoinLockCreate ??= Object.assign(Object.create(BitcoinLockCreate.prototype) as BitcoinLockCreate, {
    submit: fn(async () => {
      throw new Error('Bitcoin channel creation is unavailable in this fixed scenario.');
    }),
  });
  const bitcoinWallet = new WalletForBitcoin(
    getBitcoinLocks,
    () => getWalletKeys().liquidLockingAddress,
    bitcoinLockCreate,
  );
  bitcoinWallet.data = Vue.reactive(bitcoinWallet.data);
  const wallets = Vue.reactive({
    isLoaded: true,
    on: argonWallets.events.on.bind(argonWallets.events),
    ethereumWallets: {
      persistedWallets: [],
      length: 0,
      findByAddress: fn(),
    },
    totalMiningMicrogons: 0n,
    get totalMiningMicronots(): bigint {
      return (
        this.defaultArgonWallet.availableMicronots +
        this.defaultArgonWallet.reservedMicronots +
        this.miningBotWallet.availableMicronots +
        this.miningBotWallet.reservedMicronots
      );
    },
    totalVaultingMicrogons: 0n,
    defaultArgonSpendableMicrogons: 0n,
    miningBidMicrogons: 0n,
    miningBidMicronots: 0n,
    miningSeatValue: 0n,
    miningSeatStakedMicronots: 0n,
    miningSeatMicrogons: 0n,
    miningSeatMicronots: 0n,
    defaultArgonWallet,
    miningBotWallet,
    argonWallets: Vue.markRaw(argonWallets),
    bitcoinWallet: Vue.markRaw(bitcoinWallet),
  });
  const myVaultData: ReturnType<typeof getMyVault>['data'] = {
    isLoaded: true,
    financialRevision: 1,
    createdVault: null,
    metadata:
      myVaultId === undefined
        ? null
        : {
            id: myVaultId,
            hdPath: "m/44'/354'/0'/0/0",
            createdAtBlockHeight: 1,
            isClosed: false,
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
    stats: null,
    argonotCommitment: {
      heldMicronots: 0n,
      committedMicronots: 0n,
      encumberedMicronots: 0n,
    },
    pendingCollectRevenue: 0n,
    pendingCosignLocksById: new Map(),
    pendingRollovers: [],
    pendingOrphanCosignCount: 0,
    pendingOrphanCosignRequests: [],
    isRefreshingBitcoinCosigns: false,
    bitcoinCosignRefreshError: '',
    myPendingBitcoinCosignTxInfosByLockId: new Map(),
    nextCollectDueDate: 0,
    nextCosignDueDate: 0,
    expiringCollectAmount: 0n,
    currentFrameId: 0,
    pendingCollectTxInfo: null,
    externalLocks: {},
    bitcoinCollateralByLockId: {},
    bitcoinLiquidSecuredValueMicrogons: 0n,
    pendingAllocateTxInfo: null,
    flexibleAssets: { locks: [], bondLots: [], revision: 0 },
  };
  const reactiveMyVaultData = Vue.shallowReactive(myVaultData);

  mocked(getConfig, { partial: true }).mockReturnValue(config);
  mocked(useStartupStore, { partial: true }).mockReturnValue({ isImporting: false });
  mocked(getAppStartup, { partial: true }).mockReturnValue({
    isReady: true,
    isReadyPromise: Promise.resolve(),
    isRecoveringHistory: false,
    historyLoadPct: 100,
  });
  mocked(getMainchainClient).mockReturnValue(new Promise(() => undefined));
  mocked(getMiningBotSubaccountCount).mockResolvedValue(144);
  mocked(getOperationalRewardConfig).mockReturnValue(new Promise(() => undefined));
  const bitcoinLocks = Object.assign(Object.create(BitcoinLocks.prototype) as BitcoinLocks, {
    data: Vue.reactive({
      readiness: 'ready' as const,
      pendingLocks: [],
      pendingRollovers: [],
      locksByLockId: {},
      oracleBitcoinBlockHeight: 0,
      bitcoinNetwork: BitcoinNetwork.Bitcoin,
      financialRevision: 0,
      isReconciliationPending: false,
    }),
    getAllLocks: fn(() => []),
    getLockProcessingDetails: fn(() => ({ progressPct: 0, confirmations: -1, expectedConfirmations: 4 })),
    getLockProcessingError: fn(() => ''),
    getRequestReleaseByVaultProgress: fn(() => 0),
    isLockFunded: fn(lock => lock.status === BitcoinLockStatus.LockFunded),
    releases: {
      data: { releasesById: {} },
      getUnacknowledgedFailedLockReleases: fn(() => []),
      getActiveDepositReleases: fn(() => []),
      getActiveForLock: fn(() => undefined),
      getLatestForLock: fn(() => undefined),
    } as never,
    isCurrentLockStateUnavailable: fn(() => false),
    getLockById: fn(() => undefined),
    findMissingDeposits: fn(async () => undefined),
    load: fn(async () => undefined),
    cooperativeReleases: Object.assign(Object.create(BitcoinCooperativeReleases.prototype), {
      refresh: fn(async () => undefined),
      data: Vue.reactive({
        requests: [],
        isRefreshing: false,
        isSigning: false,
        refreshError: '',
        deliveryMessage: '',
      } satisfies BitcoinCooperativeReleases['data']),
    }),
    utxoTracking: {
      data: Vue.reactive({ utxosById: {}, utxosByKey: {}, utxoIdsByLockId: {} }),
      getFundingUtxos: fn(() => []),
      getFundingUtxoProcessingDetails: fn(() => ({ progressPct: 0, confirmations: -1, expectedConfirmations: 6 })),
      getUtxosForLock: fn(() => []),
      getAllOrphanLifecycleUtxos: fn(() => []),
      getUnresolvedOrphanRecords: fn(() => []),
    } as never,
  });
  Object.defineProperty(bitcoinLocks, 'currentLoadPromise', {
    configurable: true,
    writable: true,
    value: Promise.resolve(),
  });
  mocked(getBitcoinLocks, { partial: true }).mockReturnValue(bitcoinLocks);
  const bitcoinFissions = Object.create(BitcoinFissions.prototype) as BitcoinFissions;
  bitcoinFissions.data = Vue.reactive({
    fissionsById: {},
    activeFissionIds: new Set<number>(),
    pendingRepaymentLiquidIds: new Set<number>(),
    blockedRepaymentLiquidIds: new Set<number>(),
    blockedNewRepaymentLiquidIds: new Set<number>(),
    reservedFissionIdsByGatewayNonce: new Map<bigint, readonly number[]>(),
    minimumRatchetPercent: 5n,
    readiness: 'ready' as const,
    financialRevision: 1,
    collections: [],
  });
  bitcoinFissions.load = fn(async () => undefined);
  Object.defineProperty(bitcoinFissions, 'currentLoadPromise', {
    configurable: true,
    writable: true,
    value: Promise.resolve(),
  });
  mocked(getBitcoinFissions).mockReturnValue(bitcoinFissions);
  mocked(getArgonBonds, { partial: true, deep: true }).mockReturnValue({
    bondTotals: BondLot.getTotals([]),
    load: fn(async () => undefined),
  });
  mocked(getBondTransactionOperations).mockReturnValue({
    bondLotRelease: {
      load: fn(async () => undefined),
      getPendingForLot: fn(() => undefined),
      submit: fn(async () => {
        throw new Error('Liquidation is disabled in this fixed preview.');
      }),
    },
  } as unknown as ReturnType<typeof getBondTransactionOperations>);
  mocked(getMyMiningSeats, { partial: true }).mockReturnValue({
    seatDetailGroups: [],
    seatDetails: {
      activeSeats: [],
      seatsByCohort: new Map(),
      isLoadingActive: false,
      isLoadingHistory: false,
      activeLoadError: false,
      historyLoadError: false,
    },
    miningCohorts: [],
    allWinningBids: [],
    pendingBids: {
      bidCount: 0,
      microgonsBidTotal: 0n,
      micronotsStakedTotal: 0n,
    },
    serverState: {
      argonLocalNodeBlockNumber: 0,
      argonMainNodeBlockNumber: 0,
      bitcoinLocalNodeBlockNumber: 0,
      bitcoinMainNodeBlockNumber: 0,
      botActivityLastUpdatedAt: new Date('2026-01-01T00:00:00Z'),
      botActivityLastBlockNumber: 0,
      latestFrameId: 0,
    },
    financialArgonotPrices: new Map([[9_999, 2_000_000n]]),
    activeSeats: {
      seatCount: 0,
      microgonsBidTotal: 0n,
      micronotsStakedTotal: 0n,
      microgonsMinedTotal: 0n,
      micronotsMinedTotal: 0n,
      microgonsMintedTotal: 0n,
      microgonsToBeMined: 0n,
      microgonsToBeMinted: 0n,
      micronotsToBeMined: 0n,
      microgonValueRemaining: 0n,
    },
  });
  mocked(useEarnings).mockReturnValue(
    Vue.reactive({
      accounts: [],
      pendingCollections: [],
      failedCollections: [],
      collectionHistory: [],
      isSupported: false,
      available: emptyCollectAmounts(),
      collected: emptyCollectAmounts(),
      totalMicrogons: 0n,
      argonotPriceMicrogons: 2_000_000n,
      hasEarnings: false,
      hasPoolPositions: false,
      canSettlePoolEarnings: false,
      commitmentSnapshot: undefined,
      isCommitmentLoading: false,
      commitmentError: '',
      refreshCommitment: fn(async () => undefined),
      earningsStartFrame: 1,
      hasMoreIndexedEarnings: false,
    }) as unknown as ReturnType<typeof useEarnings>,
  );
  mocked(getEthereumMoveTracker, { partial: true }).mockReturnValue({
    data: Vue.reactive({
      readiness: 'ready' as const,
      loadError: '',
      transfersById: {},
      recordsById: {},
      latestTransferIdByToken: {},
    }),
    load: fn(async () => undefined),
  });
  mocked(getEthereumOutboundTransferTracker, { partial: true }).mockReturnValue({
    data: Vue.reactive({
      readiness: 'ready' as const,
      loadError: '',
      recordsById: {},
      transfersById: {},
      latestTransferIdByToken: {},
    }),
    load: fn(async () => undefined),
  });
  mocked(getTransactionTracker, { partial: true }).mockReturnValue({
    data: Vue.reactive({ txInfos: [], txInfosByType: {}, readiness: 'ready' as const }),
    load: fn(async () => undefined),
    pendingBlockTxInfosAtLoad: [],
    findLatestTxInfo: fn(() => undefined) as ReturnType<typeof getTransactionTracker>['findLatestTxInfo'],
  });
  mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({
    bitcoinLockRelease: new BitcoinLockRelease(getBitcoinLocks(), getTransactionTracker()),
  });
  const walletKeys = {
    canSign: true,
    canAccessServer: true,
    defaultArgonAddress: defaultArgonWallet.address,
    defaultArgonKeyReference: '//vaulting',
    vaultingAddress: '5SyntheticVaultingWallet',
    liquidLockingAddress: '5SyntheticLiquidLockingWallet',
    coreEthereumAddress: '0x4444444444444444444444444444444444444444',
    exportEthereumPrivateKey: fn(async () => `0x${'34'.repeat(32)}` as const),
    exportDefaultArgonPrivateKey: fn(async () => `0x${'12'.repeat(32)}`),
    getMiningBotSubaccounts: fn(async () => ({})),
    async getArgonSigner(path = '//vaulting') {
      await cryptoWaitReady();
      return WalletKeys.fromMnemonic('test test test test test test test test test test test junk').getArgonSigner(
        path,
      );
    },
    async getDefaultArgonSigner() {
      await cryptoWaitReady();
      return WalletKeys.fromMnemonic(
        'test test test test test test test test test test test junk',
      ).getDefaultArgonSigner();
    },
  };
  mocked(getWalletKeys, { partial: true }).mockReturnValue(walletKeys);
  mocked(exposeMasterMnemonic).mockResolvedValue('test test test test test test test test test test test junk');
  mocked(getAccountSecurity, { partial: true }).mockReturnValue({
    data: { method: 'none', systemOption: null, isLoaded: true },
    authenticate: fn(async () => undefined),
  });
  const moveCapital = Object.assign(Object.create(MoveCapital.prototype) as MoveCapital, {
    data: Vue.shallowReactive({ isLoaded: true }),
    load: fn(async () => undefined),
    getExternalTransferQuote: fn(async input => ({
      maximumAmount:
        input.moveToken === MoveToken.ARGN ? input.availableMicrogons - 125_000n : input.availableMicronots,
      transactionFeeMicrogons: 125_000n,
    })),
    sendToAddress: fn(async (input: Parameters<MoveCapital['sendToAddress']>[0]) => ({
      tx: {
        id: 51,
        metadataJson: {
          moveFrom: MoveFrom.DefaultArgon,
          moveTo: MoveTo.External,
          externalAddress: input.destinationAddress,
          assetsToMove: { [input.moveToken]: input.amount },
        },
      },
      getStatus: fn(() => ({ progressPct: 35, isFinalized: false, error: undefined })),
      subscribeToProgress: fn<TransactionInfo['subscribeToProgress']>(callback => {
        void callback(
          {
            progressPct: 35,
            progressMessage: 'Waiting for 2nd Block...',
            confirmations: 0,
            expectedConfirmations: 4,
            isMaxed: false,
          },
          undefined,
        );
        return fn();
      }),
    })),
    changeAllocation: fn(async () => undefined),
  });
  mocked(getMoveCapital).mockReturnValue(moveCapital);
  mocked(getMiningSetup, { partial: true }).mockReturnValue({
    load: fn(async () => undefined),
    ensure: fn(async () => ({ kind: 'noSpendableFundsToSweep' as const })),
  });
  mocked(getBot, { partial: true }).mockReturnValue(
    Vue.reactive({
      isReady: false,
      isSyncing: false,
    }),
  );
  mocked(getInstaller, { partial: true }).mockReturnValue(
    Vue.reactive({
      isRunning: false,
      isRunningInBackground: false,
      isLoaded: true,
    }),
  );
  mocked(getServers, { partial: true }).mockReturnValue(
    Vue.reactive({ isRunning: false, isRestarting: false, replacementSteps: {}, replacementError: '' }),
  );
  mocked(getServerMaintenance, { partial: true }).mockReturnValue(
    Vue.reactive({
      error: '',
      isLocal: false,
      needsAttention: false,
      refresh: fn().mockResolvedValue(undefined),
    }),
  );
  useBasics().overlayIsOpen = false;
  useBasics().miningSettingsIsOpen = false;
  useBasics().miningAuction = undefined;
  mocked(getBitcoinLockCoupons, { partial: true }).mockReturnValue(
    Vue.reactive({ currentCoupon: undefined, refresh: fn(async () => undefined) }),
  );
  mocked(getCurrency, { partial: true }).mockReturnValue(
    Object.assign(Object.create(Currency.prototype) as Currency, {
      _key: UnitOfMeasurement.ARGN,
      isLoaded: false,
      microgonsPer: { ...defaultMicrogonsPer, ETH: 2_500_000_000n },
      hasEthPrice: true,
      priceIndex: Object.assign(new PriceIndex(), {
        argonUsdPrice: BigNumber(1),
        argonUsdTargetPrice: BigNumber(1),
        argonotUsdPrice: BigNumber(14),
        btcUsdPrice: BigNumber(68_000),
      }),
      recordsByKey: {
        [UnitOfMeasurement.ARGN]: { key: UnitOfMeasurement.ARGN, symbol: '₳', name: 'Argon' },
        [UnitOfMeasurement.USD]: { key: UnitOfMeasurement.USD, symbol: '$', name: 'Dollar' },
        [UnitOfMeasurement.EUR]: { key: UnitOfMeasurement.EUR, symbol: '€', name: 'Euro' },
        [UnitOfMeasurement.GBP]: { key: UnitOfMeasurement.GBP, symbol: '£', name: 'Pound' },
        [UnitOfMeasurement.INR]: { key: UnitOfMeasurement.INR, symbol: '₹', name: 'Rupee' },
      },
      record: { key: UnitOfMeasurement.ARGN, symbol: '₳', name: 'Argon' },
      symbol: '₳',
      load: fn(async () => undefined),
    }),
  );
  const readyHistory: IFinancialHistoryRecoveryState = { state: 'ready', recoveredBlockCount: 0 };
  const historyRecovery = Vue.ref({ ...readyHistory });
  const financialHistory = Vue.reactive({
    historyRecovery,
    historyRecoveryByDomain: {
      stabilizer: { ...readyHistory },
      bitcoin: { ...readyHistory },
      bonds: { ...readyHistory },
      vaulting: { ...readyHistory },
    },
    isHistoryRecoveryInProgress: Vue.computed(() =>
      ['checking', 'restoring', 'waiting'].includes(historyRecovery.value.state),
    ),
    restoreFinancialHistory: fn(async () => undefined),
  });
  mocked(useFinancialHistory, { partial: true }).mockReturnValue(financialHistory);
  mocked(useFinancials, { partial: true }).mockReturnValue(
    Vue.reactive({
      savingsIsLoaded: false,
      savingsTotalValue: 0n,
      walletWithdrawalBalances: { microgons: 0n, micronots: 0n },
      bitcoinLiquidPendingMintMicrogons: 0n,
      bitcoinWalletTotalSatoshis: 0n,
      liquidTotalSatoshis: 0n,
      financialPositionAggregate: Vue.shallowRef(reduceFinancialPositions([])),
      bondSummariesByAsset: Vue.shallowRef({
        ARGN: { currentValue: 0n, returnSummary: calculatePositionReturn([]) },
        ARGNOT: { currentValue: 0n, returnSummary: calculatePositionReturn([]) },
      }),
    }),
  );
  mocked(useMiningAssetBreakdown, { partial: true }).mockReturnValue(
    Vue.reactive({ auctionBidCount: 0, seatActiveCount: 0 }),
  );
  mocked(useVaultingAssetBreakdown, { partial: true }).mockReturnValue(
    Vue.reactive({ securityMicrogons: 0n, securityMicronots: 0n }),
  );
  mocked(useWallets, { partial: true }).mockReturnValue(wallets as unknown as ReturnType<typeof useWallets>);
  mocked(getWalletHistoryRecovery, { partial: true }).mockReturnValue({
    data: Vue.reactive<ReturnType<typeof getWalletHistoryRecovery>['data']>({
      state: 'ready',
      completedCount: 0,
      totalCount: 0,
      throughBlock: 0,
      targetBlock: 0,
      error: '',
    }),
    retry: fn(async () => undefined),
    retrieveMiningBidDetails: fn(async () => undefined),
  });
  mocked(getMiningFrames, { partial: true }).mockReturnValue({
    currentFrameId: 10_000,
    currentTick: 10_000,
    onFrameId: fn<ReturnType<typeof getMiningFrames>['onFrameId']>(callback => {
      void callback(getMiningFrames().currentFrameId);
      return { unsubscribe: fn() };
    }),
    load: fn(async () => undefined),
    getFrameDate: fn((frameId: number) => new Date(Date.UTC(2026, 7, 15, frameId - 10_000, 0, 0))),
    getTickStart: fn((frameId: number) => Date.UTC(2026, 7, 15, frameId - 10_000, 0, 0) / NetworkConfig.tickMillis),
    getTickEnd: fn((frameId: number) => Date.UTC(2026, 7, 15, frameId - 9_999, 0, 0) / NetworkConfig.tickMillis - 1),
    onTick: fn(() => ({ unsubscribe: fn() })),
  });
  mocked(getMining, { partial: true }).mockReturnValue({});
  const calculatorData = new BiddingCalculatorData(getMining(), getMiningFrames());
  const calculator = new BiddingCalculator(calculatorData, config.biddingRules);
  calculator.calculateBidAmounts();
  calculator.load = fn(async () => undefined);
  calculator.onLoad = fn((callback: () => void) => {
    callback();
    return { unsubscribe: fn() };
  });
  mocked(getBiddingCalculator).mockReturnValue(calculator);
  mocked(getBiddingCalculatorData).mockReturnValue(calculatorData);
  mocked(useMiningStats, { partial: true }).mockReturnValue({
    aggregatedBidCosts: 0n,
    update: fn(async () => undefined),
  });
  mocked(useVaultingStats, { partial: true }).mockReturnValue({
    isLoaded: true,
    bitcoinAPR: 11.4,
    averageAPR: 12.4,
    isLoadedPromise: Promise.resolve(),
    update: fn(async () => undefined),
  });
  const registry = getOfflineRegistry();
  const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
  const rewardConstants = toPlain(
    decorateConstants(registry, metadata.asLatest, metadata.version).treasury,
  ) as CurrentRuntimeConstants['treasury'];
  const vaultsState = Vue.shallowReactive({
    isLoaded: true,
    isLoading: false,
    error: '',
    statsRevision: 0,
    argonotSecuritizationRewardRatio: 0,
    upstreamBitcoinTarget: undefined,
    upstreamBondTarget: undefined,
    upstreamParticipationFactor: undefined,
    rewards: new TreasuryRewards({
      capital: {
        frameId: 0,
        totalActiveBonds: 0n,
        quantities: { bonds: 0n, stakes: 0n, fissionLiquidity: 0n },
        totalSecuritization: 0n,
        targetSecuritization: 0n,
        vaultSecuritizationPositions: {},
      },
      constants: { ...rewardConstants },
      fullBidPool: 0n,
      averageMicrogonsPerArgonot: 2_000_000n,
    }),
  });
  mocked(getVaults, { partial: true }).mockReturnValue({
    load: fn(async () => undefined),
    operatorNamesByVaultId: Vue.reactive({}),
    vaultsById: {},
    currentState: vaultsState,
    get rewards() {
      return vaultsState.rewards;
    },
    updateRevenue: fn(async () => ({ synchedToFrame: 0, argonotStakingByFrame: [], vaultsById: {} })),
  });
  const mintingAuthorities = new MintingAuthorities(
    getDbPromise(),
    getWalletKeys(),
    getMiningFrames(),
    getTransactionTracker(),
    async () => undefined,
  );
  Object.assign(mintingAuthorities.data, {
    isReady: true,
  });
  const globalCouncil = new GlobalCouncil(getDbPromise(), getWalletKeys(), getMiningFrames(), async () => undefined);
  Object.assign(globalCouncil.data, {
    isReady: true,
  });
  mocked(getMyVault, { partial: true }).mockReturnValue({
    data: reactiveMyVaultData,
    walletKeys: getWalletKeys(),
    cosignBitcoinRollovers: fn(async () => undefined),
    get vaults() {
      return getVaults();
    },
    argonotSecuritizationTarget: 0n,
    get createdVault() {
      return reactiveMyVaultData.createdVault;
    },
    get metadata() {
      return reactiveMyVaultData.metadata;
    },
    get vaultId() {
      return reactiveMyVaultData.metadata?.id;
    },
    mintingAuthorities,
    globalCouncil,
    bitcoinLocks: getBitcoinLocks(),
    refreshBitcoinCosigns: fn(async () => undefined),
    getCrosschainQueueTxInfos: fn(() => []),
    load: fn(async () => getVaults().load()),
  });
  Object.assign(getMyVault(), { collectBuilder: new VaultCollectBuilder(getMyVault()) });
  mocked(getCrosschainHistory, { partial: true }).mockReturnValue({
    data: Vue.reactive({
      records: [],
      isSyncing: false,
      coverageComplete: true,
    }),
    refresh: fn(async () => undefined),
    hasSeenRecipient: fn(() => false),
    getSponsoredTransferValue: fn(() => 0n),
    getTransferTips: fn(() => 0n),
  });
  mocked(getKnownCrosschainSourceIdentities).mockReturnValue(new Map());
  mocked(useTour, { partial: true }).mockReturnValue({ registerPositionCheck: fn() });

  const controller = useCertificationController();
  controller.selectedTab = selectedTab;

  return { config, controller, walletKeys, wallets };
}
