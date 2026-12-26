import type { IBitcoinLockRolloverTransaction } from '../interfaces/IBitcoinLocks.ts';
import {
  hexToU8a,
  type IArgonQueryable,
  MICROGONS_PER_ARGON,
  SubmittableExtrinsic,
  u8aToHex,
} from '@argonprotocol/mainchain';
import { BitcoinNetwork, CosignScript, type ICosignScriptLock } from '@argonprotocol/bitcoin';
import type { BitcoinSigner } from './BitcoinSigner.ts';
import {
  runtimeClient,
  type BitcoinLocksOrphanedUtxosByAccountResult,
  type BitcoinUtxosUtxoRefsByLockIdResult,
  type HistoricalQueryRecord,
  type LiveQueryRecord,
} from '@argonprotocol/runtime-client';
import { Db } from './Db.ts';
import { getFinalizedClient, getMainchainClient, getMainchainClients } from '../stores/mainchain.ts';
import {
  supportsIndependentWalletAssociation,
  type ArgonClient,
  type ArgonCurrentQueryClient,
  type IBitcoinLockRollover,
  type ArgonApi,
  ArgonQueryClient,
  bigIntMax,
  BondLot,
  createDeferred,
  IBlockHeaderInfo,
  IDeferred,
  ITxProgressCallback,
  IVaultStats,
  minimumVaultDelegateBalance,
  MiningFrames,
  MoveTo,
  NetworkConfig,
  TreasuryRewards,
  SingleFileQueue,
  targetVaultDelegateBalance,
  vaultDelegateFeeBuffer,
  BitcoinLock,
  BitcoinFission,
  SATOSHIS_PER_BITCOIN,
  IBitcoinLock,
  TxResult,
  TxSubmitter,
  Vault,
  type IReleaseRequestDetails,
  type IBitcoinCooperativeReleaseRequest,
} from '@argonprotocol/apps-core';
import { IVaultRecord, VaultsTable } from './db/VaultsTable.ts';
import type { IConfig } from '../interfaces/IConfig.ts';
import { VaultingSetupStatus } from '../interfaces/IConfig.ts';
import type { IWallet } from './Wallet.ts';
import { Vaults } from './Vaults.ts';
import BitcoinLocks from './BitcoinLocks.ts';
import { MyVaultRecovery } from './recovery/MyVaultRecovery.ts';
import { type IBitcoinLockRecord } from './db/BitcoinLocksTable.ts';
import { BitcoinReleaseStatus } from '../interfaces/IBitcoinReleaseRecord.ts';
import { TransactionTracker, TxAttemptState } from './TransactionTracker.ts';
import { getTransactionFailureMessage, TransactionInfo } from './TransactionInfo.ts';
import { ExtrinsicType } from './db/TransactionsTable.ts';
import { computeCollectDeadline } from './VaultDeadlineWatcher.ts';
import { WalletKeys } from './WalletKeys.ts';
import { GlobalCouncil } from './GlobalCouncil.ts';
import { MintingAuthorities } from './MintingAuthorities.ts';
import { Config } from './Config.ts';
import { ICollectOrphanCosignMetadata, IVaultCollectMetadata, VaultCollectBuilder } from './VaultCollectBuilder.ts';
import bs58check from 'bs58check';
import BigNumber from 'bignumber.js';
import { VaultHistory } from './recovery/MyVault.ts';
import { getHistoricalBitcoinLock } from './recovery/BitcoinLockHistory.ts';
import { BootstrapRecovery } from './BootstrapRecovery.ts';
import { isValidOperatorName, OPERATOR_NAME_REQUIREMENTS } from './Utils.ts';
import { BitcoinLockCosign, type IBitcoinLockCosignMetadata } from './txs/BitcoinLock.cosign.ts';
import type { ServerApiClient } from './ServerApiClient.ts';
import type { ArgonBonds } from './ArgonBonds.ts';
import { VaultSetFlexibleAssets } from './txs/Vault.setFlexibleAssets.ts';
import type { FeeWalletLinkMetadata, LinkFeeWallets } from './txs/AccountSecurity.linkFeeWallets.ts';
import type { AccountCommitmentCollectMetadata } from './txs/AccountCommitment.collect.ts';

export const DEFAULT_MASTER_XPUB_PATH = "m/84'/0'/0'";
const MINIMUM_BITCOIN_BASE_FEE = BigInt(MICROGONS_PER_ARGON);

type IPendingCosignUtxo = {
  targetValue: bigint;
  releaseNumber: number;
  dueFrame?: number;
  lock?: IBitcoinLock;
  releaseRequest?: IReleaseRequestDetails;
};

type RuntimeVaultFrameRevenues = NonNullable<HistoricalQueryRecord<'vaults', 'revenuePerFrameByVault'>>;

export interface IExternalBitcoinLock {
  lockId: number;
  satoshis: bigint;
  securitizationCoverageMicrogons: bigint;
  isPending: boolean;
  isReleasing: boolean;
  lockDetails: IBitcoinLock;
}

export type IVaultInitialAllocateMetadata = {
  microgonsForSecuritization: bigint;
  vaultId: number;
};

export type IVaultIncreaseAllocationMetadata = {
  securitizationMicrogons?: bigint;
  securitizationChangeMicrogons?: bigint;
  securitizationTargetChangeMicrogons?: bigint;
  committedMicronots?: bigint;
  argonotChangeMicronots?: bigint;
  addedSecuritizationMicrogons?: bigint;
  addedMicronots?: bigint;
  vaultId: number;
};

export type IVaultCommittedArgonotsMetadata = {
  committedMicronots: bigint;
  vaultId: number;
};

// These field names are persisted in transaction history from earlier app versions.
export type IVaultFlexibleAssetMetadata = {
  vaultId?: number;
  includesDelegateSetup?: boolean;
  bitcoinChanges: {
    utxoId: number;
    isBackfill: boolean;
  }[];
  bondChanges: {
    bondLotId: number;
    isBackfill: boolean;
  }[];
};

export type IVaultFlexibleAssetChanges = {
  bitcoinChanges: {
    lock: IBitcoinLock;
    isFlexible: boolean;
  }[];
  bondChanges: {
    lot: Pick<BondLot, 'id' | 'vaultId' | 'owner' | 'isOwn' | 'programType' | 'isReleasing'>;
    isFlexible: boolean;
  }[];
};

// Keep a submitted or recently reorged cosign attempt pending briefly before retrying it.
const COSIGN_ATTEMPT_CONFIRMATIONS_TO_WAIT = 2;

export class MyVault {
  public static readonly setupFeeBudgetMicrogons = 2n * BigInt(MICROGONS_PER_ARGON);
  public static readonly minimumSetupSecuritizationMicrogons = 2_500n * BigInt(MICROGONS_PER_ARGON);

  public static async getVaultDelegateTopUpAmount(client: ArgonQueryClient, delegateAddress: string): Promise<bigint> {
    const delegateBalance = await client.query.system.account(delegateAddress).then(x => x.data.free);
    if (delegateBalance >= minimumVaultDelegateBalance) {
      return 0n;
    }
    return targetVaultDelegateBalance - delegateBalance;
  }

  public static async isVaultDelegateReady(
    client: ArgonQueryClient,
    vault: Pick<Vault, 'delegateAccountId'>,
    delegateAddress: string,
  ): Promise<boolean> {
    if (vault.delegateAccountId !== delegateAddress) return false;

    return (await MyVault.getVaultDelegateTopUpAmount(client, delegateAddress)) === 0n;
  }

  public data: {
    isLoaded: boolean;
    financialRevision: number;
    createdVault: Vault | null;
    metadata: IVaultRecord | null;
    stats: IVaultStats | null;
    argonotCommitment: NonNullable<LiveQueryRecord<'vaults', 'argonotSecuritizationByVaultId'>>;
    upstreamContribution?: Awaited<ReturnType<typeof TreasuryRewards.readUpstreamContribution>>;
    pendingCollectRevenue: bigint;
    pendingCosignLocksById: Map<number, IPendingCosignUtxo>;
    pendingRollovers: IBitcoinLockRollover[];
    pendingOrphanCosignCount: number;
    pendingOrphanCosignRequests: Array<{
      ownerAccount: string;
      utxoRef: BitcoinUtxosUtxoRefsByLockIdResult[number];
      orphan: NonNullable<BitcoinLocksOrphanedUtxosByAccountResult>;
    }>;
    isRefreshingBitcoinCosigns: boolean;
    bitcoinCosignRefreshError: string;
    myPendingBitcoinCosignTxInfosByLockId: Map<number, TransactionInfo<IBitcoinLockCosignMetadata>>;
    nextCollectDueDate: number;
    nextCosignDueDate: number;
    expiringCollectAmount: bigint;
    finalizeMyBitcoinError?: { lockId: number; error: string };
    currentFrameId: number;
    pendingCollectTxInfo: TransactionInfo<IVaultCollectMetadata | AccountCommitmentCollectMetadata> | null;
    externalLocks: { [lockId: number]: IExternalBitcoinLock };
    bitcoinCollateralByLockId: Record<number, bigint>;
    bitcoinLiquidSecuredValueMicrogons?: bigint;
    pendingAllocateTxInfo: TransactionInfo<IVaultIncreaseAllocationMetadata> | null;
    flexibleAssets: { locks: readonly IBitcoinLock[]; bondLots: readonly BondLot[]; revision: number };
  };

  public get vaultId(): number | undefined {
    return this.metadata?.id;
  }

  public get createdVault(): Vault | null {
    return this.data.createdVault;
  }

  public get pendingRevenueFrames(): ReadonlyArray<{ frameId: number; uncollectedEarnings: bigint }> {
    return this.#collectFrames;
  }

  public get metadata(): IVaultRecord | null {
    return this.data.metadata;
  }

  public loadPublishedFinancialHistory() {
    const publication = this.revenuePublication;
    const historyRead = publication.then(() => this.history.loadPositionHistory());
    const readFinished = historyRead.then(() => undefined).catch(() => undefined);

    // A failed history read can retry; a failed publication still needs its domain retry.
    this.revenuePublication = publication.then(() => readFinished);
    void this.revenuePublication.catch(() => undefined);
    return historyRead;
  }

  #bitcoinNetwork?: BitcoinNetwork;
  #waitForLoad?: IDeferred;
  #table?: VaultsTable;
  #subscriptions: VoidFunction[] = [];
  #isSubscribing = false;
  #transactionTracker: TransactionTracker;
  #configs?: {
    timeToCollectFrames: number;
  };
  #singleRunTransactions: Map<ExtrinsicType, Promise<TransactionInfo<unknown>>> = new Map();
  #vaultQueue = new SingleFileQueue();
  // Serialize cosign submissions (collect + individual cosign) and track in-flight intent per UTXO.
  public readonly cosignQueue = new SingleFileQueue();
  #collectFrames: { frameId: number; uncollectedEarnings: bigint }[] = [];
  #revenueNeedsRefresh = false;
  #finalizedBitcoinCosignUpdateSeq = 0;
  #rolloverRetryAt = 0;
  #pendingCosignUpdateSeq = 0;
  #externalLocksUpdateSeq = 0;
  #externalLocksNeedRefresh = true;
  #capitalUpdateSeq = 0;
  #capitalNeedsRefresh = false;
  #upstreamContributionUpdateSeq = 0;
  #upstreamContributionBlockNumber = -1;
  #bitcoinCosignRefresh?: Promise<void>;
  public readonly collectBuilder: VaultCollectBuilder;
  public readonly history: VaultHistory;
  /** Resolves only after saved revenue events and current frame revenue agree. */
  public revenuePublication: Promise<void> = Promise.resolve();
  public readonly bitcoinLockCosign: BitcoinLockCosign;
  public readonly flexibleAssets: VaultSetFlexibleAssets;
  #flexibleAssetRefresh?: Promise<void>;
  #flexibleAssetRefreshMinimumBlock = 0;
  #flexibleAssetRefreshIncludesDelegate = false;
  #flexibleAssetRefreshVersion = 0;

  constructor(
    private readonly dbPromise: Promise<Db>,
    public readonly vaults: Vaults,
    public readonly walletKeys: WalletKeys,
    transactionTracker: TransactionTracker,
    public readonly bitcoinLocks: BitcoinLocks,
    private readonly miningFrames: MiningFrames,
    public readonly globalCouncil: GlobalCouncil,
    public readonly mintingAuthorities: MintingAuthorities,
    private readonly getArgonBonds: () => ArgonBonds,
    private readonly linkFeeWallets: LinkFeeWallets,
    private readonly getOperatorServer: () => ServerApiClient | undefined = () => undefined,
  ) {
    this.data = {
      isLoaded: false,
      financialRevision: 0,
      createdVault: null,
      metadata: null,
      stats: null,
      argonotCommitment: {
        heldMicronots: 0n,
        committedMicronots: 0n,
        encumberedMicronots: 0n,
      },
      pendingCollectRevenue: 0n,
      pendingCollectTxInfo: null,
      pendingAllocateTxInfo: null,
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
      externalLocks: {},
      flexibleAssets: { locks: [], bondLots: [], revision: 0 },
      bitcoinCollateralByLockId: {},
    };
    this.vaults = vaults;
    this.#transactionTracker = transactionTracker;
    this.flexibleAssets = new VaultSetFlexibleAssets(this, transactionTracker);
    bitcoinLocks.myVault = this;
    this.collectBuilder = new VaultCollectBuilder(this);
    this.history = new VaultHistory(
      dbPromise,
      () => walletKeys.defaultArgonAddress,
      undefined,
      () => this.createdVault,
    );
    this.bitcoinLockCosign = new BitcoinLockCosign(this, transactionTracker);
  }

  public async getBitcoinNetwork(): Promise<BitcoinNetwork> {
    if (this.#bitcoinNetwork) {
      return this.#bitcoinNetwork;
    }
    const client = await getMainchainClient(false);
    const bitcoinNetwork = await client.query.bitcoinUtxos.bitcoinNetwork();
    this.#bitcoinNetwork = BitcoinNetwork[bitcoinNetwork.type];
    return this.#bitcoinNetwork;
  }

  public publishRecoveredHistory(): void {
    if (this.data.isLoaded) this.data.financialRevision += 1;
  }

  private async getVaultBitcoinSigner(masterXpubPath?: string): Promise<BitcoinSigner> {
    masterXpubPath ??= this.metadata!.hdPath;
    if (!masterXpubPath) {
      throw new Error('No master xpub path defined in metadata');
    }
    const network = await this.getBitcoinNetwork();
    return await this.walletKeys.getBitcoinSigner(masterXpubPath, network);
  }

  public async load(reload = false): Promise<void> {
    if (this.#waitForLoad?.isRunning) return this.#waitForLoad.promise;
    if (!reload && this.#waitForLoad?.isResolved) return this.#waitForLoad.promise;

    if (reload || this.#waitForLoad?.isRejected) {
      this.#waitForLoad = createDeferred();
    } else {
      this.#waitForLoad ??= createDeferred();
    }
    try {
      console.log('Loading MyVault...');
      await this.miningFrames.load();
      await this.vaults.loadCurrentState(reload);
      const table = await this.getTable();
      const client = await getMainchainClient(false);
      const metadata = (await table.get()) ?? null;
      if (this.data.metadata?.id !== metadata?.id) {
        this.#collectFrames = [];
        this.data.pendingCollectRevenue = 0n;
      }
      this.data.metadata = metadata;
      // prefetch the config
      const timeToCollectFrames = client.consts.vaults.revenueCollectionExpirationFrames;
      this.#configs = {
        timeToCollectFrames,
      };

      await this.#transactionTracker.load();
      await this.bitcoinLockCosign.load();
      await this.linkFeeWallets.load();

      for (const txInfo of this.#transactionTracker.pendingBlockTxInfosAtLoad) {
        const { tx } = txInfo;
        if (tx.extrinsicType === ExtrinsicType.VaultCreate) {
          void this.onVaultCreated(txInfo).catch(error => {
            console.warn(`[MyVault] Unable to finish vault creation transaction #${txInfo.tx.id}`, error);
          });
          this.#singleRunTransactions.set(tx.extrinsicType, Promise.resolve(txInfo));
        } else if (tx.extrinsicType === ExtrinsicType.VaultInitialAllocate) {
          void this.onInitialVaultAllocate(txInfo).catch(error => {
            console.warn(`[MyVault] Unable to finish initial vault allocation transaction #${txInfo.tx.id}`, error);
          });
          this.#singleRunTransactions.set(tx.extrinsicType, Promise.resolve(txInfo));
        } else if (tx.extrinsicType === ExtrinsicType.VaultSetBitcoinLockDelegate) {
          void this.onVaultDelegateConfigured(txInfo).catch(error => {
            console.warn(`[MyVault] Unable to finish delegate setup transaction #${tx.id}`, error);
          });
        } else if (tx.extrinsicType === ExtrinsicType.VaultModifySettings) {
          void this.onModifySettings(txInfo).catch(error => {
            console.warn(`[MyVault] Unable to finish vault settings transaction #${txInfo.tx.id}`, error);
          });
        } else if (tx.extrinsicType === ExtrinsicType.VaultIncreaseAllocation) {
          void this.onIncreaseVaultSecuritization(txInfo as TransactionInfo<IVaultIncreaseAllocationMetadata>).catch(
            error => {
              console.warn(`[MyVault] Unable to finish vault allocation transaction #${txInfo.tx.id}`, error);
            },
          );
        } else if (tx.extrinsicType === ExtrinsicType.VaultCosignOrphanedUtxoRelease) {
          void this.onOrphanCosignResult(txInfo);
        }
      }
      if (!this.#singleRunTransactions.has(ExtrinsicType.VaultInitialAllocate)) {
        const completedTxInfo = this.#transactionTracker.data.txInfosByType[ExtrinsicType.VaultInitialAllocate];
        if (completedTxInfo) {
          this.#singleRunTransactions.set(ExtrinsicType.VaultInitialAllocate, Promise.resolve(completedTxInfo));
        }
      }
      if (!this.#singleRunTransactions.has(ExtrinsicType.VaultCreate)) {
        const completedTxInfo = this.#transactionTracker.data.txInfosByType[ExtrinsicType.VaultCreate];
        if (completedTxInfo) {
          // Creation is the first batch item; a later failure can leave the vault created.
          const interruptedAt = completedTxInfo.tx.blockExtrinsicErrorJson?.batchInterruptedIndex ?? 0;
          if (!completedTxInfo.getStatus().error || interruptedAt > 0) {
            this.#singleRunTransactions.set(ExtrinsicType.VaultCreate, Promise.resolve(completedTxInfo));
          }
        }
      }
      const vaultId = this.data.metadata?.id;
      if (vaultId) {
        await this.vaults.load(reload);
        this.data.createdVault = this.vaults.vaultsById[vaultId];
        const openedTick = this.data.createdVault?.openedTick ?? this.vaults.stats?.vaultsById[vaultId]?.openedTick;
        let openedFrameId = 0;
        if (openedTick !== undefined) openedFrameId = this.miningFrames.getForTick(openedTick) ?? 0;
        const fromFrameId = openedFrameId + 1;
        void this.vaults
          .requireRevenueHistory(fromFrameId)
          .then(() => {
            if (this.metadata?.id === vaultId) this.data.stats = this.vaults.stats?.vaultsById[vaultId] ?? null;
          })
          .catch(error => console.warn('[MyVault] Unable to load owned vault revenue history', error));
        this.data.stats = this.vaults.stats?.vaultsById[vaultId] ?? null;
        await this.refreshCurrentCapital(vaultId);
        void this.subscribe().catch(error => {
          console.warn('[MyVault] Unable to subscribe to current vault state', error);
        });

        void this.refreshExternalLocks().catch(error => {
          console.warn('[MyVault] Error refreshing external locks during load', error);
        });
        void this.refreshUpstreamContribution().catch(error => {
          console.warn('[MyVault] Upstream contribution will retry at finalization', error);
        });
      }

      // Let the vault screen render once the core vault record is ready while bitcoin lock recovery finishes.
      this.data.isLoaded = true;
      if (
        this.#transactionTracker.pendingBlockTxInfosAtLoad.some(
          info => info.tx.extrinsicType === ExtrinsicType.VaultSetFlexibleAssets,
        )
      ) {
        void this.flexibleAssets.load().catch(error => {
          console.warn('[MyVault] Unable to restore flexible asset updates', error);
        });
      }

      const globalCouncilLoad = this.globalCouncil.load(reload).catch(error => {
        console.error('[MyVault] Error loading global council data', error);
      });
      const mintingAuthoritiesLoad = this.mintingAuthorities.load(reload).catch(error => {
        console.error('[MyVault] Error loading minting authorities', error);
      });

      await Promise.all([globalCouncilLoad, mintingAuthoritiesLoad]);

      this.data.financialRevision += 1;
      this.#waitForLoad.resolve();
    } catch (error) {
      console.error('[MyVault] Error loading vault data', error);
      this.#waitForLoad.reject(error as Error);
    }
    return this.#waitForLoad.promise;
  }

  public getTxInfoByType(extrinsicType: ExtrinsicType): TransactionInfo<any> | undefined {
    return this.#transactionTracker.data.txInfosByType[extrinsicType];
  }

  public getCrosschainQueueTxInfos(): TransactionInfo[] {
    return this.#transactionTracker.data.txInfos.filter(({ tx }) => {
      if (
        tx.extrinsicType === ExtrinsicType.CrosschainTransferAuthorize ||
        tx.extrinsicType === ExtrinsicType.CrosschainTransferApproveCouncil
      ) {
        return true;
      }

      const metadata = tx.metadataJson as Partial<IVaultCollectMetadata>;
      return (
        tx.extrinsicType === ExtrinsicType.VaultCollect &&
        (metadata.actionType === 'approveCouncil' || (metadata.councilApprovalCount ?? 0) > 0)
      );
    });
  }

  public getBitcoinReleaseRequestTxInfo(lockId: number): TransactionInfo<any> | undefined {
    return this.#transactionTracker.findLatestTxInfo<{
      lockId?: number;
      utxoId?: number;
      releases?: { lockId?: number; utxoId?: number }[];
    }>(txInfo => {
      if (txInfo.tx.extrinsicType !== ExtrinsicType.BitcoinRequestRelease) return false;
      const metadata = txInfo.tx.metadataJson;
      return (
        (metadata.lockId ?? metadata.utxoId) === lockId ||
        metadata.releases?.some(release => (release.lockId ?? release.utxoId) === lockId) === true
      );
    });
  }

  public async subscribe() {
    if (this.#isSubscribing || this.#subscriptions.length) return;
    this.#isSubscribing = true;

    try {
      if (!this.createdVault) {
        throw new Error('No vault created to subscribe to');
      }
      const vaultId = this.createdVault.vaultId;
      const finalizedClientPromise = this.revenuePublication
        .catch(() => undefined)
        .then(() => this.miningFrames.blockWatch.getFinalizedApi());
      this.revenuePublication = finalizedClientPromise.then(async client => {
        this.#revenueNeedsRefresh = true;
        await this.refreshFinalizedRevenueState(client, vaultId);
        this.#revenueNeedsRefresh = false;
      });
      const initialRevenueRefresh = this.revenuePublication.catch(error => {
        console.warn('[MyVault] Unable to refresh finalized vault revenue; retrying at finalization', error);
      });
      const clients = getMainchainClients();
      const [client, finalizedClient] = await Promise.all([clients.get(false), finalizedClientPromise]);
      await Promise.all([
        this.refreshUpstreamContribution(finalizedClient).catch(error => {
          console.warn('[MyVault] Upstream contribution will retry at finalization', error);
        }),
        this.refreshCurrentCapital(vaultId).catch(error => {
          console.warn('[MyVault] Unable to refresh current vault capital; retrying at finalization', error);
        }),
        initialRevenueRefresh,
      ]);
      void this.bitcoinLocks.cooperativeReleases.refresh({
        finalizedClient,
        vaultId,
        server: this.getOperatorServer(),
      });

      const [sub, operatorNameSub] = await Promise.all([
        this.vaults.subscribeToVault(vaultId, () => {
          void this.refreshCurrentCapital(vaultId).catch(error => {
            console.warn('[MyVault] Unable to refresh current vault capital; retrying at finalization', error);
          });
        }),
        this.vaults.subscribeToOperatorName(vaultId, () => undefined),
      ]);

      const sub2 = await client.query.vaults.lastCollectFrameByVaultId(vaultId, () => {
        this.updateCollectDeadlines();
      });

      const { unsubscribe: sub4 } = this.miningFrames.onFrameId(frameId => {
        this.data.currentFrameId = frameId;
        this.updateCollectDeadlines();
        void this.refreshBitcoinCosigns();
        void this.bitcoinLocks.cooperativeReleases.refresh({ vaultId, server: this.getOperatorServer() });
      });

      const pendingRevenueBlocks = new Map<number, IBlockHeaderInfo>();
      const sub5 = this.miningFrames.blockWatch.events.on('finalized', headers => {
        void this.refreshUpstreamContribution().catch(error => {
          console.warn('[MyVault] Upstream contribution will retry at finalization', error);
        });
        for (const header of headers) pendingRevenueBlocks.set(header.blockNumber, header);
        this.revenuePublication = this.revenuePublication
          .catch(() => undefined)
          .then(async () => {
            let shouldRefreshBitcoin = false;
            let shouldRefreshCapital = this.#capitalNeedsRefresh;
            let latestRevenueClient: ArgonApi | undefined;
            const pending = [...pendingRevenueBlocks.values()].sort((a, b) => a.blockNumber - b.blockNumber);
            for (const header of pending) {
              const { api, events, specVersion } = await this.miningFrames.blockWatch.getEventsWithSpec(header);
              if (this.#revenueNeedsRefresh) latestRevenueClient = api;
              this.vaults.applyRewardEconomics(header, events);
              await this.history.recordFinalizedRevenue(header, events, vaultId, specVersion);
              if (header.isNewFrame) {
                latestRevenueClient = api;
                shouldRefreshCapital = true;
              }

              for (const { event } of events) {
                if (
                  event.section === 'bitcoinFissions' &&
                  (Object.values(this.data.externalLocks).some(
                    lock => lock.lockDetails.ownerAccount === event.data.accountId,
                  ) ||
                    Object.values(this.bitcoinLocks.data.locksByLockId).some(
                      lock => lock.vaultId === vaultId && lock.ownerAccount === event.data.accountId,
                    ))
                ) {
                  shouldRefreshBitcoin = true;
                }
                if (event.section === 'bitcoinLocks') {
                  switch (event.method) {
                    case 'BitcoinLockRolloverRequested':
                    case 'BitcoinLockRolloverAccepted':
                    case 'BitcoinLockRolloverCancelled':
                    case 'BitcoinLockRolloverExpired':
                    case 'BitcoinLockRolledOver':
                    case 'BitcoinLockRolloverSettlementError':
                      // Rollover events identify their locks, rather than carrying a vault ID.
                      if (
                        event.data.lockId in this.data.bitcoinCollateralByLockId ||
                        this.bitcoinLocks.data.locksByLockId[event.data.lockId]?.vaultId === vaultId ||
                        this.data.pendingRollovers.some(rollover => rollover.lock.lockId === event.data.lockId)
                      )
                        shouldRefreshBitcoin = true;
                      continue;
                    case 'BitcoinUtxoCosignRequested':
                    case 'BitcoinUtxoCosigned':
                    case 'BitcoinCosignPastDue':
                    case 'BitcoinLockCreated':
                    case 'BitcoinLockResecuritized':
                    case 'BitcoinLockGuaranteeSet':
                    case 'BitcoinLockRatcheted':
                    case 'UtxoFundedFromCandidate':
                    case 'SecuritizationIncreased':
                    case 'BitcoinLockFlexibleChanged':
                    case 'BitcoinLockBackfillChanged':
                    case 'BitcoinLockBurned':
                    case 'BitcoinLockTerminated':
                    case 'BitcoinSpentAfterRelease':
                    case 'OrphanedUtxoReleaseRequested':
                    case 'OrphanedUtxoCosigned':
                      if (event.data.vaultId === vaultId) shouldRefreshBitcoin = true;
                      continue;
                  }
                }

                if (event.section === 'vaults') {
                  if ('vaultId' in event.data && event.data.vaultId === vaultId) shouldRefreshCapital = true;
                  switch (event.method) {
                    case 'FundsLocked':
                    case 'VaultCollected':
                    case 'VaultRevenueUncollected':
                      if (event.data.vaultId === vaultId) latestRevenueClient = api;
                  }
                }

                if (event.section === 'crosschainTransfer') {
                  if (event.method === 'MintingAuthorityRegistered') {
                    if (event.data.accountId === this.walletKeys.vaultingAddress) shouldRefreshCapital = true;
                  } else if (event.method === 'MintingAuthorityDeactivationFinalized') {
                    // Deactivation releases collateral but carries no vault/account ID.
                    shouldRefreshCapital = true;
                  }
                }
              }
            }

            const refreshes: Promise<void>[] = [];
            if (shouldRefreshBitcoin || this.#externalLocksNeedRefresh) {
              const { api: finalizedClient } = await this.miningFrames.blockWatch.getLatestFinalizedSnapshot();
              if (shouldRefreshBitcoin) {
                refreshes.push(this.refreshFinalizedBitcoinCosignState(finalizedClient, vaultId));
              }
              refreshes.push(this.refreshExternalLocks(finalizedClient));
            }
            if (shouldRefreshCapital) {
              refreshes.push(this.refreshCurrentCapital(vaultId));
            }
            if (latestRevenueClient) {
              refreshes.push(
                this.refreshFinalizedRevenueState(latestRevenueClient, vaultId).then(() => {
                  this.#revenueNeedsRefresh = false;
                }),
              );
            }
            await Promise.all(refreshes);
            await this.reconcileBitcoinRollovers();
            for (const header of pending) pendingRevenueBlocks.delete(header.blockNumber);
            this.data.financialRevision += 1;
          });
        return this.revenuePublication.catch(error => {
          console.error('Error updating finalized vault collect state; queued for the next finalized block', error);
        });
      });

      const sub6 = clients.events.on('on-pruned-client', () => {
        if (client.clientType === 'archive') {
          this.unsubscribe();
          void this.subscribe();
        }
      });
      client.on('disconnected', async () => {
        if (client.clientType === 'pruned') {
          this.unsubscribe();
          void this.subscribe();
        }
      });

      await Promise.all([
        this.globalCouncil.subscribe(),
        this.mintingAuthorities.subscribe(),
        this.vaults.updateRewardConfig(client),
      ]);

      const mailboxPoll = setInterval(() => {
        void this.bitcoinLocks.cooperativeReleases.refresh({
          vaultId,
          server: this.getOperatorServer(),
          recheckExisting: false,
        });
      }, 5 * 60_000);

      this.#subscriptions.push(sub, operatorNameSub, sub2, sub4, sub5, sub6, () => clearInterval(mailboxPoll));
      // Observe new requests before refreshing and delivering already-accepted renewals.
      await this.refreshBitcoinCosigns();
    } finally {
      this.#isSubscribing = false;
    }
  }

  public async refreshFinalizedState(args: { client: ArgonCurrentQueryClient; currentFrameId: number }): Promise<void> {
    const vaultId = this.vaultId;
    const refreshes: Promise<unknown>[] = [this.vaults.updateRewardConfig(args.client)];

    if (this.data.isLoaded && vaultId != null) {
      this.data.currentFrameId = args.currentFrameId;
      refreshes.push(
        this.refreshUpstreamContribution(args.client).catch(error => {
          console.warn('[MyVault] Upstream contribution will retry at finalization', error);
        }),
        this.refreshCurrentCapital(vaultId),
        this.refreshFinalizedBitcoinCosignState(args.client, vaultId),
        this.refreshFinalizedRevenueState(args.client, vaultId),
        this.refreshExternalLocks(args.client),
      );
    }
    if (this.globalCouncil.data.isReady) refreshes.push(this.globalCouncil.refresh(args.client));
    if (this.mintingAuthorities.data.isReady) refreshes.push(this.mintingAuthorities.refresh(args.client));

    await Promise.all(refreshes);
    await this.reconcileBitcoinRollovers();
  }

  public async refreshUpstreamContribution(clientArg?: ArgonCurrentQueryClient): Promise<void> {
    const updateSeq = ++this.#upstreamContributionUpdateSeq;
    const vaultAccount = this.walletKeys.vaultingAddress;
    const client = clientArg ?? runtimeClient((await this.miningFrames.blockWatch.getLatestFinalizedSnapshot()).api);
    const blockNumber = await client.query.system.number();
    if (blockNumber < this.#upstreamContributionBlockNumber) return;
    const contribution = await TreasuryRewards.readUpstreamContribution(client, vaultAccount);
    if (updateSeq !== this.#upstreamContributionUpdateSeq || vaultAccount !== this.walletKeys.vaultingAddress) return;
    if (blockNumber < this.#upstreamContributionBlockNumber) return;

    this.data.upstreamContribution = contribution;
    this.#upstreamContributionBlockNumber = blockNumber;
  }

  private async refreshCurrentCapital(vaultId: number): Promise<void> {
    const updateSeq = ++this.#capitalUpdateSeq;
    this.#capitalNeedsRefresh = true;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const header = this.miningFrames.blockWatch.bestBlockHeader;
      const api = runtimeClient(await this.miningFrames.blockWatch.getApi(header));
      const [vault, commitment] = await Promise.all([
        Vault.get(api, vaultId),
        Vault.getArgonotSecuritization(api, vaultId),
      ]);
      const canonicalHeader = await this.miningFrames.blockWatch.getHeader(header.blockNumber);
      if (updateSeq !== this.#capitalUpdateSeq) return;
      if (vaultId !== this.vaultId) return;
      if (header.blockHash !== canonicalHeader.blockHash) continue;

      this.vaults.vaultsById[vaultId] = vault;
      this.data.createdVault = vault;
      this.data.argonotCommitment = commitment ?? {
        heldMicronots: 0n,
        committedMicronots: 0n,
        encumberedMicronots: 0n,
      };
      if (this.data.isLoaded) this.data.financialRevision += 1;
      this.#capitalNeedsRefresh = false;
      return;
    }
    throw new Error('The vault capital snapshot was repeatedly reorganized. Please retry.');
  }

  public async refreshFinalizedBitcoinCosignState(client: ArgonCurrentQueryClient, vaultId: number): Promise<void> {
    const updateSeq = ++this.#finalizedBitcoinCosignUpdateSeq;
    const { lockIds, orphanCounts } = await Vault.getPendingCosigns(client, vaultId);
    const pendingRollovers = await this.bitcoinLocks.getRolloverSigningRequests(client, vaultId);
    const pendingOrphans: MyVault['data']['pendingOrphanCosignRequests'] = [];
    for (const [ownerAccount, count] of orphanCounts) {
      if (!count) continue;
      const entries = await client.query.bitcoinLocks.orphanedUtxosByAccount.entries(ownerAccount);
      for (const [key, orphan] of entries ?? []) {
        if (!orphan?.cosignRequest || orphan.vaultId !== vaultId) continue;
        pendingOrphans.push({ ownerAccount, utxoRef: key.args[1], orphan });
      }
    }
    if (updateSeq !== this.#finalizedBitcoinCosignUpdateSeq) return;
    await this.recordPendingCosignUtxos(lockIds, ++this.#pendingCosignUpdateSeq, client);
    if (updateSeq !== this.#finalizedBitcoinCosignUpdateSeq) return;
    this.data.pendingOrphanCosignRequests = pendingOrphans;
    this.data.pendingOrphanCosignCount = [...orphanCounts.values()].reduce((total, count) => total + count, 0);
    this.data.pendingRollovers = pendingRollovers;
    this.data.bitcoinCosignRefreshError = '';
  }

  public async cosignBitcoinRollovers(rollovers?: IBitcoinLockRolloverTransaction[]): Promise<void> {
    if (this.vaultId === undefined) return;
    let requests: (IBitcoinLockRollover | IBitcoinLockRolloverTransaction)[];
    if (rollovers) {
      requests = rollovers;
    } else {
      requests = this.data.pendingRollovers.filter(({ request, acceptance }) => {
        if (!acceptance) return false;
        return request.expectedTransactionId === acceptance.request.expectedTransactionId;
      });
    }
    if (!requests.length) return;
    await this.cosignQueue.add(async () => {
      const result = await this.bitcoinLocks.deliverRolloverTransactions({
        client: await getFinalizedClient(),
        vaultId: this.vaultId!,
        rollovers: requests,
        network: await this.getBitcoinNetwork(),
        signer: await this.getVaultBitcoinSigner(),
      });
      this.data.pendingRollovers = this.data.pendingRollovers.filter(
        entry => !result.completedTransactionIds.has(entry.request.expectedTransactionId),
      );
      if ('error' in result) throw result.error;
    }).promise;
  }

  private async reconcileBitcoinRollovers(): Promise<void> {
    if (!this.walletKeys.canSign || Date.now() < this.#rolloverRetryAt) return;
    try {
      await this.cosignBitcoinRollovers();
      this.#rolloverRetryAt = 0;
    } catch (error) {
      // Existing finalized-block notifications retry delivery at most once a minute.
      this.#rolloverRetryAt = Date.now() + 60_000;
      this.data.bitcoinCosignRefreshError = error instanceof Error ? error.message : String(error);
    }
  }

  public async refreshFinalizedRevenueState(client: ArgonQueryClient, vaultId: number): Promise<void> {
    await this.updateRevenueStats((await client.query.vaults.revenuePerFrameByVault(vaultId)) ?? []);
    this.updateCollectDeadlines();
  }

  private updateCollectDeadlines() {
    const cosignDueFrames = [...this.data.pendingCosignLocksById.values()].map(x => x.dueFrame);
    const { nextCollectFrame, nextCosignFrame, expiringCollectAmount } = computeCollectDeadline({
      collectFrames: this.#collectFrames,
      cosignDueFrames,
      currentFrameId: this.data.currentFrameId,
      timeToCollectFrames: this.#configs!.timeToCollectFrames,
    });
    this.data.expiringCollectAmount = expiringCollectAmount;
    this.data.nextCollectDueDate = this.miningFrames.getFrameDate(nextCollectFrame).getTime();
    this.data.nextCosignDueDate = nextCosignFrame ? this.miningFrames.getFrameDate(nextCosignFrame).getTime() : 0;
  }

  private async recordPendingCosignUtxos(
    rawUtxoIds: readonly number[],
    updateSeq: number,
    client: ArgonCurrentQueryClient,
  ) {
    const previousPendingCosignsById = new Map(this.data.pendingCosignLocksById);
    const pendingCosignLocksById = new Map<number, IPendingCosignUtxo>();
    for (const id of rawUtxoIds) {
      const lock = await BitcoinLock.get(client, id);
      const previousPending = previousPendingCosignsById.get(id);
      const pendingReleaseRaw = await BitcoinLock.getReleaseRequest(client, id);
      const releaseNumber = pendingReleaseRaw?.releaseNumber ?? previousPending?.releaseNumber;
      if (releaseNumber === undefined) continue;
      const dueFrame = pendingReleaseRaw?.cosignDueFrame ?? previousPending?.dueFrame;
      const targetValue = lock?.securitizationCoverageMicrogons ?? previousPending?.targetValue ?? 0n;
      pendingCosignLocksById.set(id, {
        targetValue,
        releaseNumber,
        dueFrame,
        lock: lock ?? previousPending?.lock,
        releaseRequest: pendingReleaseRaw ?? previousPending?.releaseRequest,
      });
    }
    if (updateSeq !== this.#pendingCosignUpdateSeq) {
      return;
    }

    const myPendingBitcoinCosignTxInfosByLockId = new Map<number, TransactionInfo<IBitcoinLockCosignMetadata>>();
    for (const [lockId, txInfo] of this.data.myPendingBitcoinCosignTxInfosByLockId) {
      if (!pendingCosignLocksById.has(lockId)) continue;
      myPendingBitcoinCosignTxInfosByLockId.set(lockId, txInfo);
    }

    this.data.pendingCosignLocksById = pendingCosignLocksById;
    this.data.myPendingBitcoinCosignTxInfosByLockId = myPendingBitcoinCosignTxInfosByLockId;
    this.updateCollectDeadlines();
  }

  public async createVaultSignatureForMyOrphanedUtxoRelease(args: {
    lock: IBitcoinLockRecord;
    txid: string;
    vout: number;
    satoshis: bigint;
    toScriptPubkey: string;
    bitcoinNetworkFee: bigint;
  }): Promise<Uint8Array | undefined> {
    const { lock } = args;
    if (!lock.lockId || lock.vaultId !== this.createdVault?.vaultId) {
      return;
    }
    try {
      this.data.finalizeMyBitcoinError = undefined;
      const result = await this.buildDepositSignature({
        lock: this.bitcoinLocks.getCosignScriptLock({ lock, fundedSatoshis: args.satoshis }),
        txid: args.txid,
        vout: args.vout,
        satoshis: args.satoshis,
        bitcoinNetworkFee: args.bitcoinNetworkFee,
        toScriptPubkey: args.toScriptPubkey,
      });
      return result.vaultSignature;
    } catch (error) {
      console.error(`Error creating orphan release signature for lock ${lock.lockId}`, error);
      this.data.finalizeMyBitcoinError = { lockId: lock.lockId, error: String(error) };
    }
  }

  public async createVaultSignatureForCooperativeRelease(request: IBitcoinCooperativeReleaseRequest): Promise<string> {
    if (!this.createdVault) throw new Error('The vault is unavailable for signing.');
    return this.bitcoinLocks.cooperativeReleases.sign({
      request,
      vaultId: this.createdVault.vaultId,
      cosignQueue: this.cosignQueue,
      sign: async (terms, lock) => {
        const result = await this.buildDepositSignature({
          ...terms,
          lock,
          txid: terms.utxoRef.txid,
          vout: terms.utxoRef.outputIndex,
        });
        return result.vaultSignatureHex;
      },
    });
  }

  public async setupVaultInviteProfile({
    operatorName,
    currentOperatorName,
    onTransaction,
  }: {
    operatorName: string;
    currentOperatorName: string;
    onTransaction?: (transaction: TransactionInfo) => void | Promise<void>;
  }): Promise<TransactionInfo | undefined> {
    if (!this.createdVault) return;

    operatorName = operatorName.trim();
    if (!operatorName) {
      throw new Error('An operator name is required to enable member invites.');
    }
    if (!isValidOperatorName(operatorName)) {
      throw new Error(OPERATOR_NAME_REQUIREMENTS);
    }

    return await this.#vaultQueue.add(async () => {
      const delegateAddress = await this.walletKeys.getVaultDelegateSigner().then(x => x.address);
      const vaultId = this.createdVault!.vaultId;
      const pendingAttempt = await this.#transactionTracker.findLatestTxAttempt<{
        vaultId?: number;
        delegateAddress?: string;
        operatorName?: string;
        // Persisted by app versions that stored names on vaults.
        vaultName?: string;
      }>({
        extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
        waitForConfirmations: 2,
        matches: txInfo => {
          return (
            txInfo.tx.metadataJson.vaultId === vaultId &&
            txInfo.tx.metadataJson.delegateAddress === delegateAddress &&
            (txInfo.tx.metadataJson.operatorName ?? txInfo.tx.metadataJson.vaultName) === operatorName
          );
        },
      });
      if (pendingAttempt?.txAttemptState === TxAttemptState.Pending) {
        const root = this.findPendingVaultDelegateSetup(delegateAddress) ?? pendingAttempt.txInfo;
        return await this.resumeVaultDelegateSetup(root, await getMainchainClient(false), delegateAddress);
      }

      const client = await getMainchainClient(false);
      const pending = this.findPendingVaultDelegateSetup(delegateAddress);
      if (pending) return await this.resumeVaultDelegateSetup(pending, client, delegateAddress);

      const txs = await this.buildVaultDelegateSetupTxs({
        client,
        delegateAddress,
      });
      let association: TransactionInfo | undefined;
      if (supportsIndependentWalletAssociation(client) && this.createdVault?.delegateAccountId !== delegateAddress) {
        const delegate = await this.walletKeys.getVaultDelegateSigner();
        association = await this.linkFeeWallets.ensure({
          client,
          feeWallets: [delegate],
          requireHistory: true,
          onTransaction,
        });
        const failure = association && getTransactionFailureMessage(association);
        if (failure) throw new Error(failure);
      }

      if (currentOperatorName.trim() !== operatorName) {
        txs.push(client.tx.operationalAccounts.setName(operatorName));
      }
      if (!txs.length) return await this.queueVaultDelegateFunding({ client, delegateAddress, onTransaction });

      const txSigner = await this.walletKeys.getVaultingSigner();
      const txInfo = await this.#transactionTracker.submitAndWatch({
        client,
        tx: client.tx.utility.batchAll(txs),
        txSigner,
        useLatestNonce: true,
        extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
        metadata: {
          vaultId,
          delegateAddress,
          operatorName,
        },
        followOnFrom: association,
      });
      void this.onVaultDelegateConfigured(txInfo).catch(error => {
        console.warn(`[MyVault] Unable to publish delegate setup transaction #${txInfo.tx.id}`, error);
      });
      await this.queueVaultDelegateFunding({
        client,
        delegateAddress,
        followOnFrom: txInfo,
        association,
        onTransaction,
      });
      return txInfo;
    }).promise;
  }

  public async setFlexibleAssets({
    bitcoinChanges,
    bondChanges,
    client,
  }: IVaultFlexibleAssetChanges & { client?: ArgonClient }): Promise<TransactionInfo<IVaultFlexibleAssetMetadata>> {
    return await this.flexibleAssets.submit({ bitcoinChanges, bondChanges, client });
  }

  public async refreshFlexibleAssets({
    atLeastBlockNumber = 0,
    includeDelegateSetup = false,
  }: { atLeastBlockNumber?: number; includeDelegateSetup?: boolean } = {}): Promise<void> {
    if (
      this.#flexibleAssetRefresh &&
      atLeastBlockNumber <= this.#flexibleAssetRefreshMinimumBlock &&
      (!includeDelegateSetup || this.#flexibleAssetRefreshIncludesDelegate)
    ) {
      return await this.#flexibleAssetRefresh;
    }
    const vault = this.createdVault;
    if (!vault) throw new Error('Create your vault before managing flexible assets.');
    const version = ++this.#flexibleAssetRefreshVersion;
    this.#flexibleAssetRefreshMinimumBlock = atLeastBlockNumber;
    this.#flexibleAssetRefreshIncludesDelegate = includeDelegateSetup;

    const refresh = (async () => {
      const header = this.miningFrames.blockWatch.bestBlockHeader;
      if (header.blockNumber < atLeastBlockNumber)
        throw new Error(
          'The latest vault state has not reached the confirmed transaction yet. Please retry refreshing.',
        );
      const client = runtimeClient(await this.miningFrames.blockWatch.getApi(header));
      const bonds = this.getArgonBonds();
      const [locks, bondSnapshot] = await Promise.all([
        this.bitcoinLocks.getEligibleFlexibleLocks({
          vaultId: vault.vaultId,
          operatorAddress: vault.operatorAccountId,
          client,
        }),
        bonds.readVaultSnapshot(
          {
            vaultId: vault.vaultId,
            operatorAddress: vault.operatorAccountId,
            accountId: this.walletKeys.vaultingAddress,
          },
          client,
        ),
        this.refreshCurrentCapital(vault.vaultId),
        includeDelegateSetup
          ? this.miningFrames.blockWatch.getFinalizedApi().then(client => this.globalCouncil.refresh(client))
          : undefined,
      ]);
      const canonicalHeader = await this.miningFrames.blockWatch.getHeader(header.blockNumber);
      if (version !== this.#flexibleAssetRefreshVersion) {
        await this.#flexibleAssetRefresh;
        return;
      }
      if (this.createdVault?.vaultId !== vault.vaultId || canonicalHeader.blockHash !== header.blockHash)
        throw new Error('The vault state changed while refreshing. Please retry.');
      if (!bonds.publishVaultSnapshot(bondSnapshot))
        throw new Error('A newer vault bond snapshot was published while refreshing. Please retry.');
      this.data.flexibleAssets = {
        locks,
        bondLots: bonds
          .getVaultBonds(vault.vaultId)
          .bondLots.filter(lot => lot.isOwn && lot.programType === 'Vault' && !lot.isReleasing),
        revision: this.data.flexibleAssets.revision + 1,
      };
    })();
    this.#flexibleAssetRefresh = refresh;
    try {
      await refresh;
    } finally {
      if (this.#flexibleAssetRefresh === refresh) this.#flexibleAssetRefresh = undefined;
    }
  }

  public async prepareMemberInvite({
    operatorName,
    bitcoinChanges,
    bondChanges,
    onTransaction,
  }: IVaultFlexibleAssetChanges & {
    operatorName: string;
    onTransaction?: (transaction: TransactionInfo) => void | Promise<void>;
  }): Promise<TransactionInfo | undefined> {
    const vault = this.createdVault;
    if (!vault) {
      throw new Error('Create your vault before sending member invites.');
    }

    const nextOperatorName = operatorName.trim();
    if (!nextOperatorName) {
      throw new Error('An operator name is required to enable member invites.');
    }
    if (!isValidOperatorName(nextOperatorName)) {
      throw new Error(OPERATOR_NAME_REQUIREMENTS);
    }

    return await this.#vaultQueue.add(async () => {
      const client = await getMainchainClient(false);
      const delegateAddress = await this.walletKeys.getVaultDelegateSigner().then(x => x.address);
      const txs = await this.buildVaultDelegateSetupTxs({ client, delegateAddress });
      let association: TransactionInfo | undefined;
      if (supportsIndependentWalletAssociation(client) && this.createdVault?.delegateAccountId !== delegateAddress) {
        const prepared = await this.flexibleAssets.prepare({
          bitcoinChanges,
          bondChanges,
          client,
          delegateSetupTxs: txs,
        });
        if (!prepared.canAfford) throw new Error('Add ARGN to your app wallet before preparing this invite.');
        const delegate = await this.walletKeys.getVaultDelegateSigner();
        association = await this.linkFeeWallets.ensure({
          client,
          feeWallets: [delegate],
          requireHistory: true,
          onTransaction,
        });
        const failure = association && getTransactionFailureMessage(association);
        if (failure) throw new Error(failure);
      }

      if (!txs.length && !bitcoinChanges.length && !bondChanges.length) {
        return await this.queueVaultDelegateFunding({ client, delegateAddress, onTransaction });
      }

      const root = await this.flexibleAssets.submit({
        bitcoinChanges,
        bondChanges,
        client,
        delegateSetupTxs: txs,
        followOnFrom: association,
      });
      await this.queueVaultDelegateFunding({ client, delegateAddress, followOnFrom: root, association, onTransaction });
      return root;
    }).promise;
  }

  // The shared delegate pays for Bitcoin cosigns and Ethereum proofs.
  public async ensureVaultDelegateReady({
    onTransaction,
  }: {
    onTransaction?: (transaction: TransactionInfo) => void | Promise<void>;
  } = {}): Promise<TransactionInfo | undefined> {
    if (!this.createdVault) return;

    return await this.#vaultQueue.add(async () => {
      const delegateAddress = (await this.walletKeys.getVaultDelegateSigner()).address;
      const pending = this.findPendingVaultDelegateSetup(delegateAddress);
      const client = await getMainchainClient(false);
      if (pending) return await this.resumeVaultDelegateSetup(pending, client, delegateAddress);
      const txs = await this.buildVaultDelegateSetupTxs({ client, delegateAddress });
      let association: TransactionInfo | undefined;
      if (supportsIndependentWalletAssociation(client) && this.createdVault?.delegateAccountId !== delegateAddress) {
        const delegate = await this.walletKeys.getVaultDelegateSigner();
        association = await this.linkFeeWallets.ensure({
          client,
          feeWallets: [delegate],
          requireHistory: true,
          onTransaction,
        });
        const failure = association && getTransactionFailureMessage(association);
        if (failure) throw new Error(failure);
      }

      if (!txs.length) return await this.queueVaultDelegateFunding({ client, delegateAddress, onTransaction });

      const root = await this.#transactionTracker.submitAndWatch({
        client,
        tx: txs.length === 1 ? txs[0] : client.tx.utility.batchAll(txs),
        txSigner: await this.walletKeys.getVaultingSigner(),
        useLatestNonce: true,
        extrinsicType: ExtrinsicType.VaultSetBitcoinLockDelegate,
        metadata: { vaultId: this.createdVault!.vaultId, delegateAddress },
        followOnFrom: association,
      });
      void this.onVaultDelegateConfigured(root).catch(error => {
        console.warn(`[MyVault] Unable to publish delegate setup transaction #${root.tx.id}`, error);
      });
      await this.queueVaultDelegateFunding({ client, delegateAddress, followOnFrom: root, association, onTransaction });
      return root;
    }).promise;
  }

  public async setCommittedArgonots(
    committedMicronots: bigint,
  ): Promise<TransactionInfo<IVaultCommittedArgonotsMetadata>> {
    if (!this.createdVault) {
      throw new Error('Create your vault before setting an Argonot commitment.');
    }

    const vaultId = this.createdVault.vaultId;
    return await this.#vaultQueue.add(async () => {
      const client = await getMainchainClient(false);
      const txSigner = await this.walletKeys.getVaultingSigner();

      return await this.#transactionTracker.submitAndWatch({
        tx: Vault.buildSetArgonotSecuritizationTx(client, committedMicronots),
        txSigner,
        extrinsicType: ExtrinsicType.VaultSetCommittedArgonots,
        metadata: {
          vaultId,
          committedMicronots,
        },
        useLatestNonce: true,
      });
    }).promise;
  }

  public async createVaultSignatureHexesForRelease(args: {
    lockId: number;
    releaseNumber: number;
    client?: ArgonCurrentQueryClient;
  }): Promise<string[] | undefined> {
    const { lockId, releaseNumber } = args;
    const finalizedClient = args.client ?? (await getFinalizedClient());
    const releaseRequest = await BitcoinLock.getReleaseRequest(finalizedClient, lockId);
    if (!releaseRequest) return;
    if (releaseRequest.releaseNumber !== releaseNumber) {
      throw new Error(`Bitcoin Lock ${lockId} no longer has release ${releaseNumber}`);
    }
    const lock = await BitcoinLock.get(finalizedClient, lockId);
    if (!lock) {
      console.warn('No Bitcoin lock found:', lockId);
      return;
    }
    const fundingUtxos = lock.fundingUtxos;
    if (!fundingUtxos.length) {
      console.warn('No funding UTXOs found for Bitcoin lock:', lockId);
      return;
    }

    const cosign = new CosignScript(lock, await this.getBitcoinNetwork());
    const psbt = cosign.getCosignPsbt({
      releaseRequest: {
        bitcoinNetworkFee: releaseRequest.bitcoinNetworkFee,
        toScriptPubkey: releaseRequest.toScriptPubkey,
        destinationSatoshis: releaseRequest.destinationSatoshis,
        changeSatoshis: releaseRequest.changeSatoshis,
      },
      utxos: fundingUtxos,
    });
    const vaultSigner = await this.getVaultBitcoinSigner();
    const signedPsbt = vaultSigner.vaultCosignPsbt(cosign.lock, psbt);
    const vaultSignatures = fundingUtxos.map((fundingUtxo, index) => {
      const vaultSignature = signedPsbt.getInput(index).partialSig?.[0]?.[1];
      if (!vaultSignature) {
        throw new Error(
          `Failed to get vault signature for ${fundingUtxo.utxoRef.txid}:${fundingUtxo.utxoRef.vout} in lock ${lockId}`,
        );
      }
      return vaultSignature;
    });
    return vaultSignatures.map(signature => u8aToHex(signature));
  }

  public async cosignOwnLockRelease(lock: IBitcoinLockRecord): Promise<void> {
    const lockId = lock.lockId;
    if (lockId == null) return;

    const release = this.bitcoinLocks.releases.getActiveForLock(lock);
    if (release?.status !== BitcoinReleaseStatus.WaitingForVaultCosign) return;
    if (release.releaseNumber === undefined) return;

    const releaseNumber = release.releaseNumber;
    await this.cosignQueue.add(async () => {
      const existing = await this.bitcoinLockCosign.findLatestAttempt(lockId, releaseNumber);
      if (
        existing?.txAttemptState === TxAttemptState.Pending ||
        existing?.txAttemptState === TxAttemptState.Finalized
      ) {
        return;
      }

      const vaultSignatureHexes = await this.createVaultSignatureHexesForRelease({ lockId, releaseNumber });
      if (!vaultSignatureHexes) return;

      await this.bitcoinLockCosign.submit({
        client: await getMainchainClient(false),
        txSigner: await this.walletKeys.getVaultingSigner(),
        lockId,
        releaseNumber,
        vaultSignatureHexes,
      });
    }).promise;
  }

  private async onOrphanCosignResult(
    txInfo: TransactionInfo<{ lockId: number; ownerAccount: string; txid: string; vout: number }>,
  ): Promise<void> {
    const postProcessor = txInfo.createPostProcessor();
    try {
      await txInfo.txResult.waitForFinalizedBlock;
      await this.trackTxResultFee(txInfo.txResult);
      postProcessor.resolve();
    } catch (error) {
      postProcessor.reject(error as Error);
      throw error;
    }
  }

  public async refreshBitcoinCosigns(): Promise<void> {
    if (this.#bitcoinCosignRefresh) return this.#bitcoinCosignRefresh;
    if (!this.vaultId) return;
    this.data.isRefreshingBitcoinCosigns = true;
    this.#bitcoinCosignRefresh = this.miningFrames.blockWatch
      .getFinalizedApi()
      .then(async client => {
        await this.refreshFinalizedBitcoinCosignState(client, this.vaultId!);
        await this.reconcileBitcoinRollovers();
      })
      .catch(error => {
        this.data.bitcoinCosignRefreshError = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.data.isRefreshingBitcoinCosigns = false;
        this.#bitcoinCosignRefresh = undefined;
      });
    return this.#bitcoinCosignRefresh;
  }

  public async findLatestOrphanCosignTxAttempt(args: {
    ownerAccount: string;
    txid: string;
    vout: number;
  }): Promise<{ txInfo: TransactionInfo; txAttemptState: TxAttemptState } | undefined> {
    const latestTxInfo = this.#transactionTracker.findLatestTxInfo(txInfo => {
      const { extrinsicType, metadataJson } = txInfo.tx;
      const metadata = metadataJson as any;

      if (extrinsicType === ExtrinsicType.VaultCosignOrphanedUtxoRelease) {
        return (
          metadata.ownerAccount === args.ownerAccount && metadata.txid === args.txid && metadata.vout === args.vout
        );
      }

      if (extrinsicType !== ExtrinsicType.VaultCollect) {
        return false;
      }

      const cosignedOrphanUtxos = metadata.cosignedOrphanUtxos as ICollectOrphanCosignMetadata[] | undefined;
      return (
        Array.isArray(cosignedOrphanUtxos) &&
        cosignedOrphanUtxos.some(orphan => {
          return orphan.ownerAccount === args.ownerAccount && orphan.txid === args.txid && orphan.vout === args.vout;
        })
      );
    });

    if (!latestTxInfo) {
      return;
    }

    return {
      txInfo: latestTxInfo,
      txAttemptState: await this.#transactionTracker.getTxAttemptState(
        latestTxInfo,
        COSIGN_ATTEMPT_CONFIRMATIONS_TO_WAIT,
      ),
    };
  }

  public async buildPendingOrphanCosignTxs(args: {
    finalizedClient: ArgonCurrentQueryClient;
    submitClient: ArgonClient;
    vaultId: number;
    orphanCounts: ReadonlyMap<string, number>;
  }): Promise<{ tx: SubmittableExtrinsic; metadata: ICollectOrphanCosignMetadata }[]> {
    const { finalizedClient, submitClient, vaultId, orphanCounts } = args;
    if (!orphanCounts.size) return [];
    const vaultSigner = await this.getVaultBitcoinSigner();
    const bitcoinNetwork = await this.getBitcoinNetwork();
    const queued = new Set<string>();
    const txs: { tx: SubmittableExtrinsic; metadata: ICollectOrphanCosignMetadata }[] = [];

    for (const [ownerAccount, pendingCountRaw] of orphanCounts) {
      if (pendingCountRaw <= 0) continue;
      const orphanEntries =
        (await finalizedClient.query.bitcoinLocks.orphanedUtxosByAccount.entries(ownerAccount)) ?? [];

      for (const [orphanKey, orphanMaybe] of orphanEntries) {
        if (!orphanMaybe || orphanMaybe.vaultId !== vaultId || !orphanMaybe.cosignRequest) continue;
        const orphan = orphanMaybe;

        const utxoRef = orphanKey.args[1];
        const txid = utxoRef.txid;
        const vout = utxoRef.outputIndex;
        const lockId = orphan.lockId;
        if (lockId === undefined) continue;
        const key = `${ownerAccount}:${txid}:${vout}`;
        if (queued.has(key)) continue;
        const latestTxAttempt = await this.findLatestOrphanCosignTxAttempt({
          ownerAccount,
          txid,
          vout,
        });
        if (
          latestTxAttempt &&
          (latestTxAttempt.txAttemptState === TxAttemptState.Pending ||
            latestTxAttempt.txAttemptState === TxAttemptState.Finalized)
        ) {
          continue;
        }
        queued.add(key);

        // The orphan is written during this block, so recover its lock from the pre-orphan state.
        const blockNumber = orphan.recordedArgonBlockNumber - 1;
        const apiNode = await this.miningFrames.blockWatch.getRpcClient(blockNumber);
        const blockHash = await apiNode.rpc.chain.getBlockHash(blockNumber);
        const apiClient = await apiNode.at(blockHash);

        const lock = await getHistoricalBitcoinLock(apiClient, lockId);
        if (!lock) {
          console.warn('No lock found for orphaned cosign request:', { lockId, ownerAccount, txid, vout });
          continue;
        }

        const cosignRequest = orphan.cosignRequest;
        if (!cosignRequest) continue;
        const toScriptPubkey = u8aToHex(cosignRequest.toScriptPubkey);
        const bitcoinNetworkFee = cosignRequest.bitcoinNetworkFee;
        const result = await this.buildOrphanCosignSubmission({
          submitClient,
          lock,
          ownerAccount,
          txid,
          vout,
          satoshis: orphan.satoshis,
          bitcoinNetworkFee,
          toScriptPubkey,
          vaultSigner,
          bitcoinNetwork,
        });
        txs.push({
          tx: result.tx,
          metadata: { lockId, ownerAccount, txid, vout, vaultSignatureHex: result.vaultSignatureHex },
        });
      }
    }

    return txs;
  }

  public async buildDepositSignature(args: {
    lock: ICosignScriptLock;
    txid: string;
    vout: number;
    satoshis: bigint;
    bitcoinNetworkFee: bigint;
    toScriptPubkey: string;
    vaultSigner?: BitcoinSigner;
    bitcoinNetwork?: BitcoinNetwork;
  }): Promise<{ vaultSignature: Uint8Array; vaultSignatureHex: string }> {
    const bitcoinNetwork = args.bitcoinNetwork ?? (await this.getBitcoinNetwork());
    const vaultSigner = args.vaultSigner ?? (await this.getVaultBitcoinSigner());
    const cosign = new CosignScript(args.lock, bitcoinNetwork);
    const psbt = cosign.getCosignPsbt({
      releaseRequest: {
        bitcoinNetworkFee: args.bitcoinNetworkFee,
        toScriptPubkey: args.toScriptPubkey,
        destinationSatoshis: args.satoshis - args.bitcoinNetworkFee,
        changeSatoshis: 0n,
      },
      utxos: [{ utxoRef: { txid: args.txid, vout: args.vout }, satoshis: args.satoshis }],
    });
    const signedPsbt = vaultSigner.vaultCosignPsbt(cosign.lock, psbt);
    const vaultSignature = signedPsbt.getInput(0).partialSig?.[0]?.[1];
    if (!vaultSignature) {
      throw new Error(`Failed to get deposit vault signature for ${args.txid}:${args.vout}`);
    }
    return { vaultSignature, vaultSignatureHex: u8aToHex(vaultSignature) };
  }

  private async buildOrphanCosignSubmission(args: {
    submitClient: ArgonClient;
    lock: ICosignScriptLock;
    ownerAccount: string;
    txid: string;
    vout: number;
    satoshis: bigint;
    bitcoinNetworkFee: bigint;
    toScriptPubkey: string;
    vaultSigner?: BitcoinSigner;
    bitcoinNetwork?: BitcoinNetwork;
  }): Promise<{ tx: SubmittableExtrinsic; vaultSignature: Uint8Array; vaultSignatureHex: string }> {
    const { vaultSignature, vaultSignatureHex } = await this.buildDepositSignature({
      lock: args.lock,
      txid: args.txid,
      vout: args.vout,
      satoshis: args.satoshis,
      bitcoinNetworkFee: args.bitcoinNetworkFee,
      toScriptPubkey: args.toScriptPubkey,
      vaultSigner: args.vaultSigner,
      bitcoinNetwork: args.bitcoinNetwork,
    });
    return {
      tx: BitcoinLock.createOrphanedReleaseCosignTx({
        client: args.submitClient,
        ownerAccount: args.ownerAccount,
        utxoRef: { txid: args.txid, outputIndex: args.vout },
        vaultSignatureHex,
      }),
      vaultSignature,
      vaultSignatureHex,
    };
  }

  public async recordFinalizedVaultCapital(txInfo: TransactionInfo): Promise<void> {
    const vaultId = this.vaultId;
    if (vaultId === undefined) return;
    try {
      const finalizedBlockHash = await txInfo.txResult.waitForFinalizedBlock;

      const client = await getMainchainClient(true);
      const api = runtimeClient(await client.at(finalizedBlockHash));
      const [vault, blockNumber] = await Promise.all([Vault.get(api, vaultId), api.query.system.number()]);

      const block = await this.miningFrames.blockWatch.getHeader(blockNumber);
      const db = await this.dbPromise;
      await db.vaultCapitalHistoryTable.insert({
        eventType: 'modified',
        walletAddress: this.walletKeys.defaultArgonAddress,
        vaultId,
        securitization: vault.securitization,
        securitizationTarget: vault.securitizationTarget,
        blockNumber,
        blockHash: u8aToHex(finalizedBlockHash),
        blockTime: new Date(block.blockTime),
        extrinsicIndex: txInfo.tx.blockExtrinsicIndex ?? txInfo.txResult.extrinsicIndex,
      });
    } catch (error) {
      console.warn('Unable to save finalized vault capital history', error);
    }
    await this.refreshCurrentCapital(vaultId);
  }

  public async applyCollectResult({
    vaultId,
    revenue,
    block,
    extrinsicIndex,
    transaction,
  }: {
    vaultId: number;
    revenue?: bigint;
    block: IBlockHeaderInfo;
    extrinsicIndex: number;
    transaction: TransactionInfo['tx'];
  }): Promise<void> {
    this.revenuePublication = this.revenuePublication
      .catch(() => undefined)
      .then(async () => {
        if (revenue !== undefined) {
          const db = await this.dbPromise;
          await db.vaultRevenueEventsTable.insert({
            amount: revenue,
            source: 'vaultCollect',
            blockNumber: block.blockNumber,
            blockHash: block.blockHash,
            blockTime: new Date(block.blockTime),
            extrinsicIndex,
          });
        }
        const client = await getFinalizedClient();
        await this.updateRevenueStats((await client.query.vaults.revenuePerFrameByVault(vaultId)) ?? []);
        await Promise.all([this.globalCouncil.refresh(client), this.mintingAuthorities.refresh(client)]);
        const db = await this.dbPromise;
        const metadata = await db.transaction(async tx => {
          const record = await tx.vaultsTable.get();
          if (!record || record.id !== vaultId)
            throw new Error('The vault record is unavailable; retry updating collection results.');
          const inserted = await tx.vaultsTable.recordCollectCompletion(transaction.id, vaultId);
          if (!inserted) return record;
          if (transaction.txFeePlusTip === undefined)
            throw new Error('The finalized collection fee is not recorded yet; retry reconciliation.');
          record.operationalFeeMicrogons = (record.operationalFeeMicrogons ?? 0n) + transaction.txFeePlusTip;
          await tx.vaultsTable.save(record);
          return record;
        });
        if (this.metadata?.id === vaultId) this.metadata.operationalFeeMicrogons = metadata.operationalFeeMicrogons;
      });
    await this.revenuePublication;
  }

  public async getCompletedCollectTransactions(): Promise<Set<number>> {
    const db = await this.dbPromise;
    return db.vaultsTable.getCompletedCollectTransactions();
  }

  public static getFundingState(
    {
      vaultSetup,
      vaultingSetupStatus,
      hasSavedVaultSetup,
    }: Pick<Config, 'vaultSetup' | 'vaultingSetupStatus' | 'hasSavedVaultSetup'>,
    { availableMicrogons, availableMicronots }: Pick<IWallet, 'availableMicrogons' | 'availableMicronots'>,
  ) {
    const feeBudgetMicrogons =
      vaultingSetupStatus === VaultingSetupStatus.Finished ? 0n : MyVault.setupFeeBudgetMicrogons;
    const requiredMicrogons = (vaultSetup?.securitizationMicrogons ?? 0n) + feeBudgetMicrogons;
    const requiredMicronots = vaultSetup?.committedMicronots ?? 0n;
    const additionalMicrogonsNeeded = bigIntMax(0n, requiredMicrogons - availableMicrogons);
    const additionalMicronotsNeeded = bigIntMax(0n, requiredMicronots - availableMicronots);
    return {
      feeBudgetMicrogons,
      requiredMicrogons,
      requiredMicronots,
      additionalMicrogonsNeeded,
      additionalMicronotsNeeded,
      isFullyFunded: hasSavedVaultSetup && additionalMicrogonsNeeded === 0n && additionalMicronotsNeeded === 0n,
    };
  }

  public async createNew({
    vaultSetup,
    masterXpubPath,
    config,
    onTransaction,
  }: {
    config?: Config;
    vaultSetup: IConfig['vaultSetup'];
    masterXpubPath: string;
    onTransaction?: (transaction: TransactionInfo) => void | Promise<void>;
  }): Promise<TransactionInfo<{ masterXpubPath: string; masterXpub: string }>> {
    const pendingTxInfo = this.#singleRunTransactions.get(ExtrinsicType.VaultCreate);
    if (pendingTxInfo) {
      const root = (await pendingTxInfo) as TransactionInfo<{ masterXpubPath: string; masterXpub: string }>;
      const needsContinuation = root.getStatus().error && !getTransactionFailureMessage(root);
      if (this.#transactionTracker.pendingBlockTxInfosAtLoad.includes(root) || needsContinuation) {
        const client = await getMainchainClient(false);
        const delegate = await this.walletKeys.getVaultDelegateSigner();
        await this.resumeVaultDelegateSetup(root, client, delegate.address);
      }
      return root;
    }

    const deferred = createDeferred<TransactionInfo<{ masterXpubPath: string; masterXpub: string }>>();
    this.#singleRunTransactions.set(ExtrinsicType.VaultCreate, deferred.promise);
    let acceptedCreation: Awaited<typeof deferred.promise> | undefined;
    try {
      const txSigner = await this.walletKeys.getVaultingSigner();
      console.log('Creating a vault with address', txSigner.address);
      const bitcoinNetwork = await this.getBitcoinNetwork();
      const { publicExtendedKey: masterXpub } = await this.walletKeys.getBitcoinPublicKey(
        masterXpubPath,
        bitcoinNetwork,
      );
      const delegateAddress = await this.walletKeys.getVaultDelegateSigner().then(x => x.address);
      const client = await getMainchainClient(false);
      if (vaultSetup.btcFlatFee < MINIMUM_BITCOIN_BASE_FEE) {
        throw new Error('The Bitcoin base fee must be at least ₳1.00.');
      }

      let bitcoinXpubkey = hexToU8a(masterXpub);
      if (bitcoinXpubkey.length !== 78) {
        bitcoinXpubkey = bs58check.decode(masterXpub);
      }
      if (bitcoinXpubkey.length !== 78) {
        throw new Error('Invalid Bitcoin xpub key length, must be 78 bytes');
      }

      const vaultParams = {
        terms: Vault.encodeTerms(client.registry, {
          bitcoinAnnualPercentRate: new BigNumber(vaultSetup.btcPctFee).div(100),
          bitcoinBaseFee: vaultSetup.btcFlatFee,
        }),
        securitization: bigIntMax(vaultSetup.securitizationMicrogons, 0n),
        bitcoinXpubkey,
        delegateAccountId: delegateAddress,
      };

      let association: TransactionInfo | undefined;
      if (supportsIndependentWalletAssociation(client)) {
        const delegate = await this.walletKeys.getVaultDelegateSigner();
        association = await this.linkFeeWallets.ensure({
          client,
          feeWallets: [delegate],
          requireHistory: true,
          onTransaction,
        });
        const failure = association && getTransactionFailureMessage(association);
        if (failure) throw new Error(failure);
      }

      const txs: SubmittableExtrinsic[] = [];
      txs.push(Vault.buildCreateTx(client, vaultParams));
      if (vaultSetup.committedMicronots > 0n) {
        txs.push(Vault.buildSetArgonotSecuritizationTx(client, vaultSetup.committedMicronots));
      }
      const registerCouncilSignerTx = await this.globalCouncil.buildRegisterCouncilSignerTx(client);
      if (registerCouncilSignerTx) txs.push(registerCouncilSignerTx);
      if (config)
        await new BootstrapRecovery(this.walletKeys).publishOwnServer({
          config,
          client,
          transactionTracker: this.#transactionTracker,
        });
      const tx = txs.length === 1 ? txs[0] : client.tx.utility.batchAll(txs);
      const txInfo = await this.#transactionTracker.submitAndWatch({
        client,
        tx,
        txSigner,
        useLatestNonce: true,
        extrinsicType: ExtrinsicType.VaultCreate,
        metadata: { masterXpub, masterXpubPath },
        followOnFrom: association,
      });
      acceptedCreation = txInfo;

      void this.onVaultCreated(txInfo).catch(error => {
        console.warn(`[MyVault] Unable to finish vault creation transaction #${txInfo.tx.id}`, error);
      });
      await this.#vaultQueue.add(() =>
        this.queueVaultDelegateFunding({ client, delegateAddress, followOnFrom: txInfo, association, onTransaction }),
      ).promise;
      deferred.resolve(txInfo);
    } catch (error) {
      if (acceptedCreation && !getTransactionFailureMessage(acceptedCreation)) {
        this.#singleRunTransactions.set(ExtrinsicType.VaultCreate, Promise.resolve(acceptedCreation));
      } else {
        this.#singleRunTransactions.delete(ExtrinsicType.VaultCreate);
      }
      deferred.reject(error as Error);
    }
    return deferred.promise;
  }

  private async onVaultCreated(txInfo: TransactionInfo<{ masterXpubPath: string }>): Promise<Vault> {
    const { tx, txResult } = txInfo;
    const postProcessor = txInfo.createPostProcessor();
    try {
      const client = await getMainchainClient(true);
      const finalizedBlockHash = await txResult.waitForFinalizedBlock;
      await this.#transactionTracker.ensureStoredEvents(txInfo);
      const api = runtimeClient(await client.at(finalizedBlockHash));
      const blockNumber = await api.query.system.number();
      let vaultId: number | undefined;
      for (const event of txResult.events) {
        if (event.section === 'vaults' && event.method === 'VaultCreated') {
          vaultId = event.data.vaultId;
          break;
        }
      }
      if (!vaultId) {
        throw new Error('VaultCreated event not found in transaction events');
      }
      const [vault, commitment] = await Promise.all([
        Vault.get(api, vaultId),
        Vault.getArgonotSecuritization(api, vaultId),
      ]);
      await this.recordVault({
        vault,
        createBlockNumber: blockNumber,
        txFee: txResult.finalFee ?? 0n,
        masterXpubPath: tx.metadataJson.masterXpubPath,
      });
      if (commitment) this.data.argonotCommitment = commitment;

      try {
        const block = await this.miningFrames.blockWatch.getHeader(blockNumber);
        const db = await this.dbPromise;
        await db.vaultCapitalHistoryTable.insert({
          eventType: 'created',
          walletAddress: this.walletKeys.defaultArgonAddress,
          vaultId,
          securitization: vault.securitization,
          blockNumber,
          blockHash: u8aToHex(finalizedBlockHash),
          blockTime: new Date(block.blockTime),
          extrinsicIndex: tx.blockExtrinsicIndex ?? txResult.extrinsicIndex,
        });
      } catch (error) {
        console.warn('Unable to save finalized vault creation history', error);
      }
      postProcessor.resolve();
      return vault;
    } catch (error) {
      const interruptedAt = txResult.batchInterruptedIndex ?? tx.blockExtrinsicErrorJson?.batchInterruptedIndex ?? 0;
      if (txInfo.getStatus().error && interruptedAt === 0) {
        this.#singleRunTransactions.delete(ExtrinsicType.VaultCreate);
      }
      postProcessor.reject(error as Error);
      throw error;
    }
  }

  private async resumeVaultDelegateSetup(
    root: TransactionInfo,
    client: ArgonClient,
    delegateAddress: string,
  ): Promise<TransactionInfo> {
    const steps = [root];
    let tail = root;
    while (tail.tx.followOnTxId) {
      const child = await tail.followOnTxInfo;
      if (!child) break;
      steps.push(child);
      tail = child;
    }
    const continuation = tail.registerDeferredFollowOnTx();
    void this.#vaultQueue
      .add(async () => {
        await Promise.all(steps.map(info => info.waitForPostProcessing));
        if (tail.tx.followOnTxId) return;
        await this.queueVaultDelegateFunding({ client, delegateAddress, followOnFrom: tail });
      })
      .promise.catch(error => continuation.reject(error));
    return root;
  }

  private async queueVaultDelegateFunding({
    client,
    delegateAddress,
    followOnFrom,
    association,
    onTransaction,
  }: {
    client: ArgonClient;
    delegateAddress: string;
    followOnFrom?: TransactionInfo;
    association?: TransactionInfo;
    onTransaction?: (transaction: TransactionInfo) => void | Promise<void>;
  }): Promise<TransactionInfo | undefined> {
    let root = followOnFrom;
    let tail = followOnFrom;
    if (root && getTransactionFailureMessage(root)) return root;

    tail?.registerDeferredFollowOnTx();
    try {
      if (!association) {
        const delegate = await this.walletKeys.getVaultDelegateSigner();
        const link = await this.linkFeeWallets.ensure({
          client,
          requireHistory: true,
          feeWallets: [delegate],
          followOnFrom: tail,
          onTransaction,
        });
        if (link) {
          if (tail && tail.tx.followOnTxId !== link.tx.id) {
            this.#transactionTracker.createIntentForFollowOnTx(tail).resolve(link);
            await tail.followOnTxInfo;
          }
          root ??= link;
          tail = link;
          if (getTransactionFailureMessage(link)) return root;
        }
      }

      const pendingFunding = this.#transactionTracker.data.txInfos.find(info => {
        if (info.tx.extrinsicType !== ExtrinsicType.VaultTopUpBitcoinLockDelegate) return false;
        if (info.tx.accountAddress !== this.walletKeys.vaultingAddress) return false;
        if ((info.tx.metadataJson as { delegateAddress?: string }).delegateAddress !== delegateAddress) return false;
        if (getTransactionFailureMessage(info)) return false;
        if (info.tx.isFinalized || info.txResult.isFinalized) return info.hasPendingPostProcessing;
        return true;
      });
      if (pendingFunding) {
        if (tail && tail.tx.followOnTxId !== pendingFunding.tx.id) {
          this.#transactionTracker.createIntentForFollowOnTx(tail).resolve(pendingFunding);
          await tail.followOnTxInfo;
        }
        return root ?? pendingFunding;
      }

      const amountToFund = await MyVault.getVaultDelegateTopUpAmount(client, delegateAddress);
      if (amountToFund > 0n) {
        tail?.registerDeferredFollowOnTx();
        const txSigner = await this.walletKeys.getVaultingSigner();
        const balance = (await client.query.system.account(txSigner.address)).data.free;
        if (balance < amountToFund + vaultDelegateFeeBuffer) {
          throw new Error('Your app wallet needs more usable ARGN to fund the vault delegate.');
        }
        const funded = await this.#transactionTracker.submitAndWatch({
          client,
          tx: client.tx.balances.transferKeepAlive(delegateAddress, amountToFund),
          txSigner,
          useLatestNonce: true,
          extrinsicType: ExtrinsicType.VaultTopUpBitcoinLockDelegate,
          metadata: { vaultId: this.vaultId ?? this.createdVault?.vaultId, delegateAddress },
          followOnFrom: tail,
        });
        root ??= funded;
        tail = funded;
      }
      if (tail) {
        this.#transactionTracker.createIntentForFollowOnTx(tail).resolve(undefined);
        await tail.followOnTxInfo;
      }
      return root;
    } catch (error) {
      tail?.registerDeferredFollowOnTx().reject(error);
      throw error;
    }
  }

  private findPendingVaultDelegateSetup(delegateAddress: string): TransactionInfo | undefined {
    const attempts = this.#transactionTracker.data.txInfos
      .filter(info => {
        if (info.tx.extrinsicType === ExtrinsicType.AccountSecurityLinkFeeWallets) {
          const metadata = info.tx.metadataJson as FeeWalletLinkMetadata;
          return (
            (metadata.group ?? info.tx.accountAddress) === this.walletKeys.defaultArgonAddress &&
            metadata.feeWallets.includes(delegateAddress)
          );
        }
        if (info.tx.accountAddress !== this.walletKeys.vaultingAddress) return false;
        if (info.tx.extrinsicType === ExtrinsicType.VaultCreate) return true;
        if (info.tx.extrinsicType === ExtrinsicType.VaultSetFlexibleAssets) {
          return !!(info.tx.metadataJson as IVaultFlexibleAssetMetadata).includesDelegateSetup;
        }
        if (
          info.tx.extrinsicType !== ExtrinsicType.VaultSetBitcoinLockDelegate &&
          info.tx.extrinsicType !== ExtrinsicType.VaultTopUpBitcoinLockDelegate
        )
          return false;
        return (info.tx.metadataJson as { delegateAddress?: string }).delegateAddress === delegateAddress;
      })
      .toSorted((left, right) => right.tx.id - left.tx.id);
    let root = attempts.find(info => {
      if (getTransactionFailureMessage(info)) return false;
      if (info.tx.isFinalized || info.txResult.isFinalized) return info.hasPendingPostProcessing;
      return true;
    });
    if (!root) return;

    const vaultCommandTypes = [
      ExtrinsicType.VaultCreate,
      ExtrinsicType.VaultSetBitcoinLockDelegate,
      ExtrinsicType.VaultSetFlexibleAssets,
    ];
    let hasVaultCommand = vaultCommandTypes.includes(root.tx.extrinsicType);
    while (true) {
      const parent = attempts.find(info => info.tx.followOnTxId === root!.tx.id);
      if (!parent) break;
      if (getTransactionFailureMessage(parent) && parent.tx.extrinsicType === root.tx.extrinsicType) break;
      root = parent;
      hasVaultCommand ||= vaultCommandTypes.includes(root.tx.extrinsicType);
    }
    if (root.tx.extrinsicType === ExtrinsicType.AccountSecurityLinkFeeWallets && !hasVaultCommand) return;
    return root;
  }

  private async onVaultDelegateConfigured(info: TransactionInfo): Promise<void> {
    const postProcessor = info.createPostProcessor();
    try {
      const blockHash = await info.txResult.waitForFinalizedBlock;
      const client = await getMainchainClient(false);
      const api = runtimeClient(await client.at(blockHash));
      await this.refreshCurrentCapital(this.createdVault!.vaultId);
      await this.globalCouncil.refresh(api);
      postProcessor.resolve();
    } catch (error) {
      postProcessor.reject(error);
      throw error;
    }
  }

  private async buildVaultDelegateSetupTxs({
    client,
    delegateAddress,
  }: {
    client: ArgonClient;
    delegateAddress: string;
  }): Promise<SubmittableExtrinsic[]> {
    const txs: SubmittableExtrinsic[] = [];
    if (this.createdVault?.delegateAccountId !== delegateAddress) {
      txs.push(client.tx.vaults.setDelegateAccount(delegateAddress));
    }
    const registerCouncilSignerTx = await this.globalCouncil.buildRegisterCouncilSignerTx(client);
    if (registerCouncilSignerTx) txs.push(registerCouncilSignerTx);
    return txs;
  }

  public async updateRevenueStats(frameRevenues?: RuntimeVaultFrameRevenues): Promise<void> {
    if (!this.createdVault) {
      throw new Error('No vault created to update revenue');
    }
    await this.vaults.load();
    const client = await getMainchainClient(false);
    const vaultId = this.createdVault.vaultId;
    frameRevenues ??= (await client.query.vaults.revenuePerFrameByVault(vaultId)) ?? [];
    const collectFrames = frameRevenues
      .map(frameRevenue => ({
        frameId: frameRevenue.frameId,
        uncollectedEarnings: frameRevenue.uncollectedRevenue,
      }))
      .sort((a, b) => b.frameId - a.frameId);
    this.vaults.vaultsById[vaultId] = this.createdVault;

    await this.vaults.updateVaultRevenue(vaultId, frameRevenues);
    this.#collectFrames = collectFrames;
    this.data.pendingCollectRevenue = this.#collectFrames.reduce(
      (total, frame) => total + frame.uncollectedEarnings,
      0n,
    );
    const data = this.vaults.stats?.vaultsById?.[vaultId];
    if (data) {
      this.data.stats = { ...data };
    }
    if (this.data.isLoaded) this.data.financialRevision += 1;
  }

  public unsubscribe() {
    this.#upstreamContributionUpdateSeq += 1;
    for (const sub of this.#subscriptions) {
      sub();
    }
    this.#subscriptions.length = 0;
    this.globalCouncil.unsubscribe();
    this.mintingAuthorities.unsubscribe();
  }

  public async refreshExternalLocks(clientArg?: ArgonCurrentQueryClient): Promise<void> {
    const vaultId = this.vaultId;
    if (vaultId == null) return;
    const updateSeq = ++this.#externalLocksUpdateSeq;
    this.#externalLocksNeedRefresh = true;

    const client = clientArg ?? (await this.miningFrames.blockWatch.getLatestFinalizedSnapshot()).api;
    const lockIds = ((await client.query.bitcoinLocks.lockIdsByVaultId.keys(vaultId)) ?? []).map(key => key.args[1]);
    const locks = await BitcoinLock.getMany(client, lockIds);

    const bitcoinCollateralByLockId: Record<number, bigint> = {};
    let bitcoinLiquidSecuredValueMicrogons = 0n;
    await Promise.all(
      locks.map(async lock => {
        if (!lock) return;
        let collateral = lock.securitizationCollateralMicrogons ?? 0n;
        const fissionIds = await BitcoinFission.idsByLock(client, lock.lockId);
        const fissions = await Promise.all(fissionIds.map(id => BitcoinFission.get(client, lock.ownerAccount, id)));
        for (const fission of fissions) {
          if (!fission?.cosignerGuarantee) {
            throw new Error(`Fission collateral for Bitcoin Lock #${lock.lockId} is unavailable.`);
          }
          collateral += fission.cosignerGuarantee.guaranteedMicrogons;
          bitcoinLiquidSecuredValueMicrogons +=
            (fission.satoshis * fission.cosignerGuarantee.basis.microgonsAtTargetPerBtc) / SATOSHIS_PER_BITCOIN;
        }
        bitcoinCollateralByLockId[lock.lockId] = collateral;
      }),
    );

    const externalLocks = locks.flatMap(lock => {
      if (!lock || this.bitcoinLocks.data.locksByLockId[lock.lockId]) return [];
      if (lock.ownerAccount === this.walletKeys.vaultingAddress) return [];
      const lockId = lock.lockId;
      return [
        {
          lockId,
          satoshis: lock.fundedSatoshis || lock.securitizedSatoshis,
          securitizationCoverageMicrogons: lock.securitizationCoverageMicrogons,
          isPending: lock.fundedSatoshis === 0n,
          isReleasing: this.data.pendingCosignLocksById.has(lockId),
          lockDetails: lock,
        } satisfies IExternalBitcoinLock,
      ];
    });

    if (updateSeq !== this.#externalLocksUpdateSeq) {
      return;
    }

    this.data.externalLocks = Object.fromEntries(externalLocks.map(lock => [lock.lockId, lock]));
    this.data.bitcoinCollateralByLockId = bitcoinCollateralByLockId;
    this.data.bitcoinLiquidSecuredValueMicrogons = bitcoinLiquidSecuredValueMicrogons;
    this.#externalLocksNeedRefresh = false;
  }

  public async recordVault(data: {
    vault: Vault;
    createBlockNumber: number;
    txFee: bigint;
    masterXpubPath: string;
  }): Promise<void> {
    const { vault, createBlockNumber, masterXpubPath, txFee } = data;
    const table = await this.getTable();
    this.data.metadata = await table.insert({
      id: vault.vaultId,
      hdPath: masterXpubPath,
      createdAtBlockHeight: createBlockNumber,
      operationalFeeMicrogons: txFee,
      isClosed: false,
    });
    this.data.createdVault = vault;
    this.vaults.vaultsById[vault.vaultId] = vault;
    if (this.data.isLoaded) this.data.financialRevision += 1;
  }

  public async recoverAccountVault(args: { onProgress: (progress: number) => void }): Promise<Vault | undefined> {
    const { onProgress } = args;
    onProgress(0);
    const vaultingAddress = this.walletKeys.vaultingAddress;
    console.log('Recovering vault for address', vaultingAddress);
    const mainchainClients = getMainchainClients();

    const foundVault = await MyVaultRecovery.findOperatorVault(
      mainchainClients,
      this.bitcoinLocks.bitcoinNetwork,
      this.walletKeys,
    );
    onProgress(50);
    if (!foundVault) {
      onProgress(100);
      return;
    }

    await this.recordVault(foundVault);

    onProgress(75);

    const finalizedClient = await getFinalizedClient();
    await Promise.all([
      this.globalCouncil.refresh(finalizedClient),
      this.mintingAuthorities.restoreSignerIndexes(finalizedClient),
    ]);

    const table = await this.getTable();
    await table.save(this.metadata!);
    onProgress(90);
    await this.load(true);
    onProgress(100);
    return this.createdVault ?? undefined;
  }

  public async updateSettings({
    terms,
    tip,
    txProgressCallback,
  }: {
    terms: Vault['terms'];
    tip?: bigint;
    txProgressCallback: ITxProgressCallback;
  }): Promise<TransactionInfo | undefined> {
    const vault = this.createdVault;
    if (!vault) throw new Error('No vault created to update settings');
    if (terms.bitcoinBaseFee < MINIMUM_BITCOIN_BASE_FEE) {
      throw new Error('The Bitcoin base fee must be at least ₳1.00.');
    }

    const currentTerms = vault.pendingTerms?.[1] ?? vault.terms;
    if (
      terms.bitcoinBaseFee === currentTerms.bitcoinBaseFee &&
      terms.bitcoinAnnualPercentRate.eq(currentTerms.bitcoinAnnualPercentRate)
    ) {
      return;
    }

    const client = await getMainchainClient(false);
    const tx = client.tx.vaults.modifyTerms(vault.vaultId, Vault.encodeTerms(client.registry, terms));
    const txSigner = await this.walletKeys.getVaultingSigner();
    const info = await this.#transactionTracker.submitAndWatch({
      tx,
      txSigner,
      extrinsicType: ExtrinsicType.VaultModifySettings,
      metadata: { btcFlatFee: terms.bitcoinBaseFee, btcPctFee: terms.bitcoinAnnualPercentRate.times(100).toNumber() },
      txProgressCallback,
      tip,
    });
    void this.onModifySettings(info).catch(error => {
      console.warn(`[MyVault] Unable to finish vault settings transaction #${info.tx.id}`, error);
    });
    return info;
  }

  private async onModifySettings(txInfo: TransactionInfo) {
    const { txResult } = txInfo;
    const postProcessor = txInfo.createPostProcessor();
    try {
      await txResult.waitForFinalizedBlock;
      await this.trackTxResultFee(txResult);
      await this.recordFinalizedVaultCapital(txInfo);
      console.log('Vault settings updated');
      postProcessor.resolve();
    } catch (error) {
      postProcessor.reject(error as Error);
      throw error;
    }
  }

  private async onInitialVaultAllocate(
    txInfo: TransactionInfo<IVaultInitialAllocateMetadata>,
  ): Promise<{ txResult: TxResult }> {
    const { tx, txResult } = txInfo;
    const postProcessor = txInfo.createPostProcessor();
    try {
      await txResult.waitForFinalizedBlock;
      await this.trackTxResultFee(txResult);
      await this.recordFinalizedVaultCapital(txInfo);

      const { microgonsForSecuritization } = tx.metadataJson;
      console.log('Saving vault updates', {
        microgonsForSecuritization,
      });
      postProcessor.resolve();

      return { txResult };
    } catch (error) {
      postProcessor.reject(error as Error);
      throw error;
    }
  }

  public async setVaultSecuritization(args: {
    securitizationMicrogons?: bigint;
    committedMicronots?: bigint;
    tip?: bigint;
    metadata?: object;
  }): Promise<TransactionInfo> {
    const client = await getMainchainClient(false);
    const vault = this.createdVault;
    if (!vault) {
      throw new Error('No vault created to get changes needed');
    }
    const currentSecuritizationMicrogons = vault.securitization;
    const currentSecuritizationTargetMicrogons = vault.securitizationTarget;
    const currentCommittedMicronots = this.data.argonotCommitment.heldMicronots;

    const change: Parameters<MyVault['buildSecuritizationTx']>[0] = {};
    if (args.securitizationMicrogons !== undefined) {
      change.securitizationMicrogons = args.securitizationMicrogons;
    }
    if (args.committedMicronots !== undefined) {
      change.committedMicronots = args.committedMicronots;
    }
    const tx = await this.buildSecuritizationTx(change, client);
    const txSigner = await this.walletKeys.getVaultingSigner();
    const submitOptions = {
      useLatestNonce: true,
      tip: args.tip,
    };
    const submitter = new TxSubmitter(client, tx, txSigner, this.miningFrames.blockWatch);
    const txResult = await submitter.submit(submitOptions);
    const metadata: IVaultIncreaseAllocationMetadata = {
      vaultId: vault.vaultId,
      ...args.metadata,
    };
    if (args.securitizationMicrogons !== undefined) {
      metadata.securitizationMicrogons = args.securitizationMicrogons;
      metadata.securitizationChangeMicrogons = args.securitizationMicrogons - currentSecuritizationMicrogons;
      metadata.securitizationTargetChangeMicrogons =
        args.securitizationMicrogons - currentSecuritizationTargetMicrogons;
    }
    if (args.committedMicronots !== undefined) {
      metadata.committedMicronots = args.committedMicronots;
      metadata.argonotChangeMicronots = args.committedMicronots - currentCommittedMicronots;
    }
    const info = await this.#transactionTracker.trackTxResult({
      txResult,
      extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
      metadata,
    });
    void this.onIncreaseVaultSecuritization(info).catch(error => {
      console.warn(`[MyVault] Unable to finish vault allocation transaction #${info.tx.id}`, error);
    });
    return info;
  }

  public async estimateSecuritizationFee(
    change: Parameters<MyVault['buildSecuritizationTx']>[0],
    feePayerAddress: string,
  ): Promise<bigint> {
    const tx = await this.buildSecuritizationTx(change);
    const fee = await tx.paymentInfo(feePayerAddress);
    return fee.partialFee.toBigInt();
  }

  public async buildSecuritizationTx(
    args: {
      securitizationMicrogons?: bigint;
      committedMicronots?: bigint;
    },
    client?: ArgonClient,
  ): Promise<SubmittableExtrinsic> {
    const vault = this.createdVault;
    if (!vault) {
      throw new Error('No vault created to get changes needed');
    }
    const changesSecuritization =
      args.securitizationMicrogons !== undefined && args.securitizationMicrogons !== vault.securitizationTarget;
    const changesArgonotCommitment =
      args.committedMicronots !== undefined && args.committedMicronots !== this.argonotSecuritizationTarget;
    if (!changesSecuritization && !changesArgonotCommitment) {
      throw new Error('A securitization change is required');
    }
    client ??= await getMainchainClient(false);

    const txs: SubmittableExtrinsic[] = [];
    if (args.securitizationMicrogons !== undefined && changesSecuritization) {
      txs.push(vault.buildModifyFundingTx(client, args.securitizationMicrogons));
    }
    if (args.committedMicronots !== undefined && changesArgonotCommitment) {
      txs.push(Vault.buildSetArgonotSecuritizationTx(client, args.committedMicronots));
    }

    return txs.length === 1 ? txs[0] : client.tx.utility.batchAll(txs);
  }

  public get argonotSecuritizationTarget(): bigint {
    let pending = 0n;
    for (const entry of this.createdVault?.securitizationReleaseSchedule.values() ?? []) {
      pending += entry.argonotWithdrawals;
    }
    return this.data.argonotCommitment.heldMicronots - pending;
  }

  private async onIncreaseVaultSecuritization(
    txInfo: TransactionInfo<IVaultIncreaseAllocationMetadata>,
  ): Promise<void> {
    this.data.pendingAllocateTxInfo = txInfo;
    const { txResult } = txInfo;
    const postProcessor = txInfo.createPostProcessor();
    try {
      await txResult.waitForFinalizedBlock;
      await this.trackTxResultFee(txResult);
      await this.recordFinalizedVaultCapital(txInfo);
      postProcessor.resolve();
    } catch (error) {
      postProcessor.reject(error as Error);
      throw error;
    } finally {
      if (this.data.pendingAllocateTxInfo?.tx.id === txInfo.tx.id) {
        this.data.pendingAllocateTxInfo = null;
      }
    }
  }

  public async trackTxResultFee(txResult: TxResult): Promise<void> {
    let failure: Error | undefined;
    try {
      await txResult.waitForFinalizedBlock;
    } catch (error) {
      failure = error as Error;
    }
    txResult.txProgressCallback = undefined;
    this.revenuePublication = this.revenuePublication
      .catch(() => undefined)
      .then(async () => {
        this.recordFee(txResult);
        const table = await this.getTable();
        await table.save(this.metadata!);
      });
    await this.revenuePublication;
    if (failure) throw failure;
  }

  private recordFee(txResult: TxResult) {
    if (!this.metadata) {
      throw new Error('No metadata available to record fee');
    }
    this.metadata.operationalFeeMicrogons ??= 0n;
    this.metadata.operationalFeeMicrogons += txResult.finalFee ?? 0n;
  }

  private async getTable(): Promise<VaultsTable> {
    this.#table ??= await this.dbPromise.then(x => x.vaultsTable);
    return this.#table;
  }
}

export type IMyVaultInspect = Pick<MyVault, 'vaultId' | 'load'>;
