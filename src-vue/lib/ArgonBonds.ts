import {
  type ArgonClient,
  type ArgonCurrentQueryClient,
  BondLot,
  type Currency,
  createDeferred,
  type IBlockHeaderInfo,
  type IDeferred,
  type IFrameBondLot,
  type MiningFrames,
  type RuntimeSystemEventRecord,
  TreasuryBonds,
  type Vault,
} from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import type { Config } from './Config.ts';
import { runtimeClient, type LiveQueryRecord } from '@argonprotocol/runtime-client';
import type { Db } from './Db.ts';
import type { WalletKeys } from './WalletKeys.ts';
import type {
  IBondLotEarningsBackfill,
  IBondLotFlexibilityTransition,
  IBondLotHistoryRecord,
} from './db/BondLotHistoryTable.ts';
import type { IBondEarningsRecord } from './db/BondEarningsTable.ts';
import { SyncStateKeys } from './db/SyncStateTable.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { ArgonBondsRecovery, readHistoricalBondLots } from './recovery/ArgonBonds.ts';
import { getBondEarnings, isNewUnparticipatedBond } from './BondEarnings.ts';
import { findFinancialHistoryActivity } from './recovery/index.ts';

const INITIAL_FINALIZED_HISTORY_BLOCKS = 90;

export type IBondHistoryFact =
  | { kind: 'earnings-coverage'; fromFrame: number; throughFrame: number }
  | { kind: 'daily-earnings'; record: IBondEarningsRecord }
  | { kind: 'earnings-observation'; lot: BondLot; block: IBlockHeaderInfo }
  | { kind: 'earnings-backfill'; lot: BondLot; backfill: IBondLotEarningsBackfill }
  | { kind: 'release-scheduled'; lot: BondLot; block: IBlockHeaderInfo; extrinsicIndex?: number }
  | {
      kind: 'purchase';
      lot: BondLot;
      block: IBlockHeaderInfo;
      extrinsicIndex?: number;
      entryArgonotRateMicrogons?: bigint;
      isFlexibleAtPurchase: boolean;
    }
  | {
      kind: 'release';
      lot: BondLot;
      block: IBlockHeaderInfo;
      parent: IBlockHeaderInfo;
      extrinsicIndex?: number;
      closingArgonotRateMicrogons?: bigint;
      wasFlexible: boolean;
      earningsComplete?: boolean;
    }
  | { kind: 'flexibility'; lot: BondLot; transition: IBondLotFlexibilityTransition };

export interface IVaultArgonBondState extends Awaited<ReturnType<typeof TreasuryBonds.getVaultBondState>> {
  currentFrame: {
    frameId: number;
    vaultBonds: number;
    flexibleBondsEligible: number;
    bondLots: IFrameBondLot[];
  };
  isLoaded: boolean;
}

export type IArgonBondFrame = {
  frameId: number;
  distributableBidPool: bigint;
  globalBonds: number;
} & IVaultArgonBondState['currentFrame'];

type IVaultBondSubscription = {
  vaultId: number;
  operatorAddress: string;
  accountId?: string;
  frameId?: number;
};

type SharedVaultBondSnapshot = {
  frameCapital: LiveQueryRecord<'treasury', 'currentFrameVaultCapital'>;
  activeBonds: Awaited<ReturnType<typeof TreasuryBonds.getActiveBonds>>;
};

type VaultBondSnapshot = {
  vaultId: number;
  frameId: number;
  refreshVersion: number;
  activeBonds: Awaited<ReturnType<typeof TreasuryBonds.getActiveBonds>>;
  bondState: Awaited<ReturnType<typeof TreasuryBonds.getVaultBondState>>;
  frameBonds: Awaited<ReturnType<typeof TreasuryBonds.getCurrentFrameBondLots>>;
};

export class ArgonBonds {
  public data = {
    bondLots: [] as BondLot[],
    bondHistory: [] as IBondLotHistoryRecord[],
    dailyEarnings: [] as IBondEarningsRecord[],
    isLoaded: false,
    historyCoveragePending: false,
    historyError: undefined as string | undefined,
    financialRevision: 0,
    vaultId: 0,
    currentFrameId: 0,
    distributableBidPool: 0n,
    fullBidPool: undefined as bigint | undefined,
    bondPoolPercent: 0,
    totalActiveBonds: 0,
    vaultsById: {} as Record<number, IVaultArgonBondState>,
  };

  private blockSubscription?: VoidFunction;
  private finalizedHistorySubscription?: VoidFunction;
  private waitForLoad?: IDeferred<void>;
  private isGlobalSubscribed = false;
  private readonly vaultSubscriptions = new Map<number, Map<symbol, IVaultBondSubscription>>();
  private readonly pendingVaultRefreshes = new Set<number>();
  private nextRefreshVersion = 0;
  private lastBondLotsRefreshVersion = 0;
  private lastBidPoolRefreshVersion = 0;
  private lastTotalActiveBondsRefreshVersion = 0;
  private readonly publishedVaultRefreshVersions = new Map<number, number>();
  private readonly historyRecovery: ArgonBondsRecovery;
  private recoveredHistoryFacts: IBondHistoryFact[] = [];
  private isHistoryReplaying = false;
  private finalizedHistoryQueue = Promise.resolve();
  private finalizedHistoryCursor?: { blockNumber: number; blockHash: string };

  constructor(
    private readonly dbPromise: Promise<Db>,
    private readonly config: Pick<Config, 'isLoadedPromise' | 'upstreamOperator'>,
    private readonly currency: Pick<Currency, 'isLoadedPromise' | 'fetchMainchainRatesAtBlock'>,
    public readonly miningFrames: MiningFrames,
    private readonly walletKeys: WalletKeys,
  ) {
    this.historyRecovery = new ArgonBondsRecovery(currency, miningFrames, walletKeys.defaultArgonAddress);
  }

  public get bondTotals() {
    return BondLot.getTotals(this.data.bondLots);
  }

  public get needsHistoryRepair(): boolean {
    return this.data.bondHistory.some(record => !record.flexibilityHistoryComplete);
  }

  public get lastFinalizedCompletedFrameId(): number {
    const finalizedBlock = this.miningFrames.blockWatch.finalizedBlockHeader;
    const finalizedFrameId = finalizedBlock.frameId ?? this.miningFrames.getForTick(finalizedBlock.tick);
    return finalizedFrameId - 1;
  }

  public getEarningsHistory(bondLotId: number) {
    const records = this.data.dailyEarnings.filter(record => record.bondLotId === bondLotId);
    const history = this.data.bondHistory.find(record => record.bondLotId === bondLotId);
    const lot = this.data.bondLots.find(record => record.id === bondLotId);
    const completedFrame = this.lastFinalizedCompletedFrameId;

    const isNewUnparticipatedVaultBond =
      lot?.programType === 'Vault' && isNewUnparticipatedBond(lot, history, records, completedFrame);

    // Daily rows and their counters are published together from finalized history.
    let earningsThroughFrame = history?.earningsHistoryThroughFrame ?? (history ? history.createdFrame - 1 : undefined);
    if (isNewUnparticipatedVaultBond) earningsThroughFrame = completedFrame;

    const earnings = getBondEarnings(
      isNewUnparticipatedVaultBond ? lot : undefined,
      history,
      records,
      earningsThroughFrame,
    );

    if (isNewUnparticipatedVaultBond) {
      earnings.isComplete = true;
    } else if (history?.programType === 'Vault' && !history.flexibilityHistoryComplete) {
      earnings.isComplete = false;
    }
    return earnings;
  }

  public getFlexibleBondDisplacementPercent(vaultId: number): number | undefined {
    const vault = this.data.vaultsById[vaultId];
    if (!vault?.isLoaded || vault.flexibleBonds <= 0) return;
    return Math.min(100, (vault.displacedFlexibleBonds / vault.flexibleBonds) * 100);
  }

  public availableBondSpace(vault: Vault): bigint {
    const bondState = this.data.vaultsById[vault.vaultId];
    if (!bondState?.isLoaded) return 0n;

    return TreasuryBonds.availableBondSpace({
      capacityMicrogons: vault.bondCapacityMicrogons(),
      bondState,
      vault,
    });
  }

  public availableBondSpaceWithoutFlexibleDisplacement(vault: Vault): bigint {
    const state = this.data.vaultsById[vault.vaultId];
    if (!state?.isLoaded) return 0n;

    return TreasuryBonds.availableBondSpace({
      capacityMicrogons: vault.bondCapacityMicrogons(),
      bondState: state,
      vault,
      preserveFlexibleBonds: true,
    });
  }

  public async load(): Promise<void> {
    if (this.waitForLoad?.isRunning || this.waitForLoad?.isResolved) return this.waitForLoad.promise;

    this.waitForLoad = createDeferred<void>();
    try {
      await this.config.isLoadedPromise;
      await this.currency.isLoadedPromise;
      await this.miningFrames.load();

      const blockWatch = this.miningFrames.blockWatch;
      await blockWatch.start();
      const bestBlock = blockWatch.bestBlockHeader;
      this.data.currentFrameId = bestBlock.frameId ?? this.miningFrames.getForTick(bestBlock.tick);
      this.data.vaultId = this.config.upstreamOperator?.vaultId ?? 0;

      const finalizedBlock = blockWatch.finalizedBlockHeader;
      const db = await this.dbPromise;
      const savedCursor = await db.syncStateTable.get(SyncStateKeys.BondHistory);
      if (savedCursor?.accountId === this.walletKeys.defaultArgonAddress) {
        this.finalizedHistoryCursor = savedCursor;
        this.data.historyCoveragePending = savedCursor.blockNumber < finalizedBlock.blockNumber;
      } else {
        // A finalized purchase may precede the first bond-domain load. Cover
        // recent blocks here; older missing facts belong to account recovery.
        const startBlock = Math.max(0, finalizedBlock.blockNumber - INITIAL_FINALIZED_HISTORY_BLOCKS);
        const startHeader =
          startBlock === finalizedBlock.blockNumber ? finalizedBlock : await blockWatch.getHeader(startBlock);
        this.finalizedHistoryCursor = { blockNumber: startHeader.blockNumber, blockHash: startHeader.blockHash };
        this.data.historyCoveragePending = startBlock < finalizedBlock.blockNumber;
        await db.syncStateTable.upsert(SyncStateKeys.BondHistory, {
          accountId: this.walletKeys.defaultArgonAddress,
          ...this.finalizedHistoryCursor,
        });
      }
      const finalizedApi = await blockWatch.getApi(finalizedBlock);
      const finalizedClient = runtimeClient(finalizedApi);
      const lots = await this.getOwnBondLots(finalizedClient);
      const storedHistory = await db.bondLotHistoryTable.fetchAll(this.walletKeys.defaultArgonAddress);
      const recordedLots = new Set(storedHistory.map(record => record.bondLotId));
      await db.transaction(async transaction => {
        for (const lot of lots) {
          if (recordedLots.has(lot.id)) continue;

          await transaction.bondLotHistoryTable.recordObservation({
            lot,
            blockNumber: finalizedBlock.blockNumber,
            blockHash: finalizedBlock.blockHash,
          });
        }
      });
      const [history, dailyEarnings] = await Promise.all([
        db.bondLotHistoryTable.fetchAll(this.walletKeys.defaultArgonAddress),
        db.bondEarningsTable.fetchAll(this.walletKeys.defaultArgonAddress),
      ]);
      this.data.bondLots = this.excludeRecordedReleases(lots, history);
      this.data.bondHistory = history;
      this.data.dailyEarnings = dailyEarnings;

      this.ensureBlockSubscription();
      this.data.isLoaded = true;
      this.data.financialRevision += 1;
      void this.queueFinalizedHistory(blockWatch.finalizedBlockHeader.blockNumber);
      this.waitForLoad.resolve();
    } catch (error) {
      this.waitForLoad.reject(error);
    }

    return this.waitForLoad.promise;
  }

  public async refreshBondLots(
    client?: ArgonCurrentQueryClient,
    refreshVersion = ++this.nextRefreshVersion,
  ): Promise<void> {
    client ??= await getMainchainClient(false);
    const lots = await this.getOwnBondLots(client);
    if (refreshVersion < this.lastBondLotsRefreshVersion) return;
    this.lastBondLotsRefreshVersion = refreshVersion;
    this.data.bondLots = this.excludeRecordedReleases(lots);
    this.setDisplayVaultId(this.config.upstreamOperator?.vaultId ?? this.data.vaultId);
    if (this.data.isLoaded) this.data.financialRevision += 1;
  }

  public async recordPurchasedBondLot(purchase: Extract<IBondHistoryFact, { kind: 'purchase' }>): Promise<void> {
    await this.load();
    await this.enqueueHistoryWork(async () => {
      const db = await this.dbPromise;
      await db.transaction(transaction => this.applyHistoryFacts(transaction, [purchase], true));
      await this.publishBondState();
    });
  }

  public async recordBondReleaseRequest(lot: BondLot, block: IBlockHeaderInfo): Promise<void> {
    await this.load();
    await this.enqueueHistoryWork(async () => {
      const db = await this.dbPromise;
      await db.transaction(transaction =>
        this.applyHistoryFacts(transaction, [{ kind: 'release-scheduled', lot, block }], true),
      );
      await this.publishBondState();
    });
  }

  public async refreshHistory(): Promise<void> {
    const db = await this.dbPromise;
    const [history, dailyEarnings] = await Promise.all([
      db.bondLotHistoryTable.fetchAll(this.walletKeys.defaultArgonAddress),
      db.bondEarningsTable.fetchAll(this.walletKeys.defaultArgonAddress),
    ]);
    this.data.bondHistory = history;
    this.data.dailyEarnings = dailyEarnings;
    this.data.bondLots = this.excludeRecordedReleases(this.data.bondLots);
    for (const vault of Object.values(this.data.vaultsById)) {
      vault.bondLots = this.excludeRecordedReleases(vault.bondLots);
    }
    if (this.data.isLoaded) this.data.financialRevision += 1;
  }

  private async publishBondState(): Promise<void> {
    const refreshVersion = ++this.nextRefreshVersion;
    const db = await this.dbPromise;
    const [history, dailyEarnings, client] = await Promise.all([
      db.bondLotHistoryTable.fetchAll(this.walletKeys.defaultArgonAddress),
      db.bondEarningsTable.fetchAll(this.walletKeys.defaultArgonAddress),
      this.miningFrames.blockWatch.getCurrentApi(),
    ]);
    const lots = await this.getOwnBondLots(client, history);

    this.data.bondHistory = history;
    this.data.dailyEarnings = dailyEarnings;
    if (refreshVersion >= this.lastBondLotsRefreshVersion) {
      this.lastBondLotsRefreshVersion = refreshVersion;
      this.data.bondLots = lots;
    }
    this.data.bondLots = this.excludeRecordedReleases(this.data.bondLots, history);
    for (const vault of Object.values(this.data.vaultsById)) {
      vault.bondLots = this.excludeRecordedReleases(vault.bondLots, history);
    }
    this.setDisplayVaultId(this.config.upstreamOperator?.vaultId ?? this.data.vaultId);
    if (this.data.isLoaded) this.data.financialRevision += 1;
  }

  public async publishRecoveredHistory(throughBlock?: number): Promise<void> {
    await this.enqueueHistoryWork(async () => {
      const facts = this.recoveredHistoryFacts;
      const db = await this.dbPromise;
      let recoveredCursor: { blockNumber: number; blockHash: string } | undefined;
      if (throughBlock !== undefined && throughBlock > (this.finalizedHistoryCursor?.blockNumber ?? -1)) {
        const block = await this.miningFrames.blockWatch.getHeader(throughBlock);
        recoveredCursor = { blockNumber: block.blockNumber, blockHash: block.blockHash };
      }

      await db.transaction(async transaction => {
        await this.applyHistoryFacts(transaction, facts);
        await transaction.bondLotHistoryTable.confirmFlexibilityHistory(this.walletKeys.defaultArgonAddress);
        if (recoveredCursor) {
          await transaction.syncStateTable.upsert(SyncStateKeys.BondHistory, {
            accountId: this.walletKeys.defaultArgonAddress,
            ...recoveredCursor,
          });
        }
      });
      if (recoveredCursor) {
        this.finalizedHistoryCursor = recoveredCursor;
        this.data.historyCoveragePending =
          recoveredCursor.blockNumber < this.miningFrames.blockWatch.finalizedBlockHeader.blockNumber;
        this.data.historyError = undefined;
        await this.publishBondState();
      } else {
        await this.refreshHistory();
      }
      this.recoveredHistoryFacts = [];
      this.isHistoryReplaying = false;
    });
    if (this.finalizedHistoryCursor) {
      void this.queueFinalizedHistory(this.miningFrames.blockWatch.finalizedBlockHeader.blockNumber).catch(
        () => undefined,
      );
    }
  }

  public async beginHistoryReplay(): Promise<void> {
    this.isHistoryReplaying = true;
    this.recoveredHistoryFacts = [];
    // Let the current block finish, then give the indexed reconstruction the history queue.
    await this.finalizedHistoryQueue;
  }

  public discardRecoveredHistory(): void {
    this.recoveredHistoryFacts = [];
    this.isHistoryReplaying = false;
    if (this.finalizedHistoryCursor) {
      void this.queueFinalizedHistory(this.miningFrames.blockWatch.finalizedBlockHeader.blockNumber).catch(
        () => undefined,
      );
    }
  }

  public hasStagedPurchase(lot: BondLot): boolean {
    return this.recoveredHistoryFacts.some(
      fact =>
        fact.kind === 'purchase' &&
        fact.lot.owner === lot.owner &&
        fact.lot.programType === lot.programType &&
        fact.lot.id === lot.id,
    );
  }

  public async refreshActiveState(): Promise<void> {
    if (!this.data.isLoaded) return;

    const refreshVersion = ++this.nextRefreshVersion;
    this.data.currentFrameId = this.miningFrames.blockWatch.bestBlockHeader.frameId ?? this.data.currentFrameId;
    const client = await this.miningFrames.blockWatch.getCurrentApi();
    const refreshes: Promise<void>[] = [this.refreshBondLots(client, refreshVersion)];
    if (this.isGlobalSubscribed) {
      refreshes.push(
        TreasuryBonds.getBidPool(client).then(pool => {
          if (refreshVersion < this.lastBidPoolRefreshVersion) return;
          this.lastBidPoolRefreshVersion = refreshVersion;
          Object.assign(this.data, pool);
        }),
      );
    }
    if (this.vaultSubscriptions.size) refreshes.push(this.refreshSubscribedVaults(client, refreshVersion));
    await Promise.all(refreshes);
  }

  public async subscribeGlobal(client?: ArgonClient): Promise<void> {
    if (this.isGlobalSubscribed) return;

    const refreshVersion = ++this.nextRefreshVersion;
    client ??= await getMainchainClient(false);
    await this.miningFrames.blockWatch.start();
    this.data.currentFrameId = this.miningFrames.blockWatch.bestBlockHeader.frameId ?? this.data.currentFrameId;
    const pool = await TreasuryBonds.getBidPool(client);
    if (refreshVersion >= this.lastBidPoolRefreshVersion) {
      this.lastBidPoolRefreshVersion = refreshVersion;
      Object.assign(this.data, pool);
    }
    this.data.bondPoolPercent = TreasuryBonds.getBidPoolPercentForVaults(client);
    this.isGlobalSubscribed = true;
    this.ensureBlockSubscription();
  }

  public async subscribeVault(args: IVaultBondSubscription, client?: ArgonClient): Promise<() => void> {
    this.ensureBlockSubscription();
    const token = Symbol();
    const subscriptions = this.vaultSubscriptions.get(args.vaultId) ?? new Map<symbol, IVaultBondSubscription>();
    subscriptions.set(token, args);
    this.vaultSubscriptions.set(args.vaultId, subscriptions);
    try {
      await this.refreshVault(args, client);
    } catch (error) {
      this.pendingVaultRefreshes.add(args.vaultId);
      console.warn(`[ArgonBonds] Vault ${args.vaultId} refresh will retry on the next block`, error);
    }
    return () => {
      this.unsubscribeVault(args.vaultId, token);
    };
  }

  public async refreshVault(
    args: IVaultBondSubscription,
    client?: ArgonCurrentQueryClient,
    refreshVersion = ++this.nextRefreshVersion,
    snapshot?: SharedVaultBondSnapshot,
  ): Promise<void> {
    const state = await this.readVaultSnapshot(args, client, refreshVersion, snapshot);
    this.publishVaultSnapshot(state);
  }

  public async readVaultSnapshot(
    args: IVaultBondSubscription,
    client?: ArgonCurrentQueryClient,
    refreshVersion = ++this.nextRefreshVersion,
    snapshot?: SharedVaultBondSnapshot,
  ): Promise<VaultBondSnapshot> {
    client ??= await getMainchainClient(false);

    const frameId = args.frameId ?? this.data.currentFrameId;
    const frameCapital = snapshot ? snapshot.frameCapital : await client.query.treasury.currentFrameVaultCapital();
    const [activeBonds, bondState] = await Promise.all([
      snapshot?.activeBonds ?? TreasuryBonds.getActiveBonds(client, frameCapital),
      TreasuryBonds.getVaultBondState(client, args.vaultId, args.accountId ?? args.operatorAddress),
    ]);
    const frameBonds =
      frameId > 0
        ? await TreasuryBonds.getCurrentFrameBondLots(client, args.vaultId, args.operatorAddress, {
            frameCapital,
            bondState,
          })
        : { bondLots: [], totalActiveBonds: 0, flexibleBondsEligible: 0 };

    return { vaultId: args.vaultId, frameId, refreshVersion, activeBonds, bondState, frameBonds };
  }

  public publishVaultSnapshot({
    vaultId,
    frameId,
    refreshVersion,
    activeBonds,
    bondState,
    frameBonds,
  }: VaultBondSnapshot): boolean {
    if (refreshVersion < (this.publishedVaultRefreshVersions.get(vaultId) ?? 0)) return false;
    this.publishedVaultRefreshVersions.set(vaultId, refreshVersion);
    this.pendingVaultRefreshes.delete(vaultId);
    if (refreshVersion >= this.lastTotalActiveBondsRefreshVersion) {
      this.data.totalActiveBonds = activeBonds.totalActiveBonds;
      this.lastTotalActiveBondsRefreshVersion = refreshVersion;
    }
    const vault = this.getVaultBonds(vaultId);
    Object.assign(vault, bondState, { bondLots: this.excludeRecordedReleases(bondState.bondLots) });
    vault.currentFrame.frameId = frameId;
    vault.currentFrame.vaultBonds = frameBonds.totalActiveBonds;
    vault.currentFrame.flexibleBondsEligible = frameBonds.flexibleBondsEligible;
    vault.currentFrame.bondLots = frameBonds.bondLots;
    vault.isLoaded = true;
    return true;
  }

  public unsubscribeVault(vaultId: number, token?: symbol): void {
    const subscriptions = this.vaultSubscriptions.get(vaultId);
    if (token) subscriptions?.delete(token);
    if (!token || !subscriptions?.size) {
      this.vaultSubscriptions.delete(vaultId);
      this.pendingVaultRefreshes.delete(vaultId);
    }
  }

  public getVaultBonds(vaultId: number): IVaultArgonBondState {
    this.data.vaultsById[vaultId] ??= {
      bondLots: [],
      regularBonds: 0,
      flexibleBonds: 0,
      displacedFlexibleBonds: 0,
      lockedFrameTerms: null,
      reservedBondSpace: 0,
      replacementBonds: 0,
      minimumPurchaseBonds: 1,
      currentFrame: {
        frameId: 0,
        vaultBonds: 0,
        flexibleBondsEligible: 0,
        bondLots: [],
      },
      isLoaded: false,
    };
    return this.data.vaultsById[vaultId];
  }

  public async importHistoryBlock(block: IBlockHeaderInfo, events: readonly RuntimeSystemEventRecord[]): Promise<void> {
    this.recoveredHistoryFacts.push(...(await this.historyRecovery.readBlock(block, events)));
  }

  public async recoverDailyEarnings(
    throughBlock: number,
    afterBlock: number,
    onProgress?: (completedFrameCount: number, totalFrameCount: number) => void,
  ): Promise<void> {
    const db = await this.dbPromise;
    const lifetimes = new Map(
      (await db.bondLotHistoryTable.fetchAll(this.walletKeys.defaultArgonAddress)).map(record => [
        record.bondLotId,
        { createdFrame: record.createdFrame, releaseFrame: record.releaseFrame },
      ]),
    );
    for (const fact of this.recoveredHistoryFacts) {
      if (fact.kind === 'daily-earnings' || fact.kind === 'earnings-coverage') continue;
      const lot = fact.lot;
      lifetimes.set(lot.id, { createdFrame: lot.createdFrameId, releaseFrame: lot.releaseFrameId ?? undefined });
    }
    this.recoveredHistoryFacts.push(
      ...(await this.historyRecovery.readDailyEarnings([...lifetimes.values()], throughBlock, afterBlock, onProgress)),
    );
    const coveredFrames = this.miningFrames.frames.filter(
      frame =>
        frame.firstBlockNumber !== null &&
        frame.firstBlockNumber > afterBlock &&
        frame.firstBlockNumber <= throughBlock,
    );
    if (coveredFrames.length) {
      this.recoveredHistoryFacts.push({
        kind: 'earnings-coverage',
        fromFrame: Math.min(...coveredFrames.map(frame => frame.frameId)) - 1,
        throughFrame: Math.max(...coveredFrames.map(frame => frame.frameId)) - 1,
      });
    }
  }

  public async recordFinalizedTransaction(blockNumber: number): Promise<void> {
    await this.load();
    await this.queueFinalizedHistory(blockNumber);
  }

  public async retryHistory(): Promise<void> {
    await this.load();
    await this.queueFinalizedHistory(this.miningFrames.blockWatch.finalizedBlockHeader.blockNumber);
  }

  private ensureBlockSubscription(): void {
    this.blockSubscription ??= this.miningFrames.blockWatch.events.on('best-blocks', blocks => {
      void this.onNewBestBlocks(blocks).catch(error => console.error('Error refreshing Argon bonds', error));
    });
    // Transaction post-processing and finalized observation converge on this durable cursor.
    this.finalizedHistorySubscription ??= this.miningFrames.blockWatch.events.on('finalized', blocks => {
      const latestBlock = blocks.at(-1);
      if (latestBlock) void this.queueFinalizedHistory(latestBlock.blockNumber).catch(() => undefined);
    });
  }

  private queueFinalizedHistory(targetBlockNumber: number): Promise<void> {
    if (this.isHistoryReplaying) return this.finalizedHistoryQueue;

    const cursor = this.finalizedHistoryCursor;
    if (!cursor || (targetBlockNumber <= cursor.blockNumber && !this.data.historyError)) {
      return this.finalizedHistoryQueue;
    }

    return this.enqueueHistoryWork(() => this.reconcileFinalizedHistory(targetBlockNumber));
  }

  private enqueueHistoryWork(work: () => Promise<void>): Promise<void> {
    const processing = this.finalizedHistoryQueue.catch(() => undefined).then(work);
    this.finalizedHistoryQueue = processing.catch(error => {
      const detail = error instanceof Error ? error.message : String(error);
      this.data.historyCoveragePending = true;
      this.data.historyError = `Bond history stopped at block ${this.finalizedHistoryCursor?.blockNumber ?? 0}: ${detail}`;
      if (this.data.isLoaded) this.data.financialRevision += 1;
      console.error('[ArgonBonds] Unable to reconcile finalized history', error);
    });
    return processing;
  }

  private async reconcileFinalizedHistory(targetBlockNumber: number): Promise<void> {
    if (this.isHistoryReplaying) return;

    const db = await this.dbPromise;
    const savedCursor = this.finalizedHistoryCursor;
    if (!savedCursor) throw new Error('Bond history cursor has not been loaded');
    let cursor = savedCursor;
    const retryingPublication = !!this.data.historyError;
    const wasCoveragePending = this.data.historyCoveragePending;
    let hasChangedHistory = false;
    const blockNumbers = new Set<number>();
    const indexedHashes = new Map<number, string>();
    if (targetBlockNumber - cursor.blockNumber > INITIAL_FINALIZED_HISTORY_BLOCKS) {
      const indexed = await findFinancialHistoryActivity(this.walletKeys.defaultArgonAddress, 'bonds', {
        afterBlock: cursor.blockNumber,
        toBlock: targetBlockNumber,
      });
      const canonicalCursor = await this.miningFrames.blockWatch.getHeader(cursor.blockNumber);
      if (canonicalCursor.blockHash !== cursor.blockHash) {
        throw new Error(`Finalized bond history changed at block ${cursor.blockNumber}`);
      }
      const throughBlock = Math.min(targetBlockNumber, indexed.asOfBlock);
      if (throughBlock <= cursor.blockNumber) throw new Error('Bond history activity index has not caught up yet');
      for (const block of indexed.blocks) {
        if (block.blockNumber <= cursor.blockNumber || block.blockNumber > throughBlock) continue;
        blockNumbers.add(block.blockNumber);
        indexedHashes.set(block.blockNumber, block.blockHash);
      }
      const history = await db.bondLotHistoryTable.fetchAll(this.walletKeys.defaultArgonAddress);
      // Position activity can reveal lots absent from the current snapshot and stored history.
      const hasIndexedBondActivity = indexedHashes.size > 0;
      for (const frame of this.miningFrames.frames) {
        const blockNumber = frame.firstBlockNumber;
        if (blockNumber === null || blockNumber <= cursor.blockNumber || blockNumber > throughBlock) continue;
        if (!hasIndexedBondActivity) {
          const earningFrame = frame.frameId - 1;
          const heldBonds = history.some(lot => {
            if (lot.createdFrame > earningFrame) return false;
            if (lot.releaseBlockNumber === undefined) return true;
            return lot.releaseFrame === undefined || lot.releaseFrame > earningFrame;
          });
          if (!heldBonds) continue;
        }
        blockNumbers.add(blockNumber);
      }
      blockNumbers.add(throughBlock);
    } else {
      for (let blockNumber = cursor.blockNumber + 1; blockNumber <= targetBlockNumber; blockNumber += 1) {
        blockNumbers.add(blockNumber);
      }
    }

    for (const blockNumber of [...blockNumbers].sort((left, right) => left - right)) {
      if (this.isHistoryReplaying) break;

      const block = await this.miningFrames.blockWatch.getHeader(blockNumber);
      const indexedHash = indexedHashes.get(blockNumber);
      if (indexedHash !== undefined && indexedHash !== block.blockHash) {
        throw new Error(`Bond history index hash does not match finalized block ${blockNumber}`);
      }
      if (blockNumber === cursor.blockNumber + 1 && block.parentHash !== cursor.blockHash) {
        throw new Error(`Finalized bond history changed parent at block ${blockNumber}`);
      }
      const events = await this.miningFrames.blockWatch.getEvents(block);
      const facts: IBondHistoryFact[] = [];
      const earningsChanged = events.some(
        ({ event }) =>
          event.section === 'treasury' &&
          (event.method === 'FrameEarningsDistributed' ||
            event.method === 'FrameEarningsAllocated' ||
            event.method === 'EncumberedBondMicrogonsBurned'),
      );
      if (earningsChanged) {
        const api = await this.miningFrames.blockWatch.getApi(block);
        for (const lot of await readHistoricalBondLots(api, this.walletKeys.defaultArgonAddress)) {
          facts.push({ kind: 'earnings-observation', lot, block });
        }
      }
      for (const { event } of events) {
        if (
          event.section === 'treasury' &&
          (event.method === 'FrameEarningsDistributed' || event.method === 'FrameEarningsAllocated')
        ) {
          facts.push(...(await this.historyRecovery.readFrameEarnings(block, event.data.frameId, events)));
        }
      }
      facts.push(...(await this.historyRecovery.readBlock(block, events)));

      const nextCursor = { blockNumber, blockHash: block.blockHash };
      await db.transaction(async transaction => {
        await this.applyHistoryFacts(transaction, facts, true);
        for (const { event } of events) {
          if (
            event.section === 'treasury' &&
            (event.method === 'FrameEarningsDistributed' || event.method === 'FrameEarningsAllocated')
          ) {
            await transaction.bondLotHistoryTable.recordEarningsCoverage(
              this.walletKeys.defaultArgonAddress,
              event.data.frameId,
              event.data.frameId,
            );
          }
        }
        await transaction.syncStateTable.upsert(SyncStateKeys.BondHistory, {
          accountId: this.walletKeys.defaultArgonAddress,
          ...nextCursor,
        });
      });
      this.finalizedHistoryCursor = nextCursor;
      cursor = nextCursor;
      if (facts.length) hasChangedHistory = true;
    }

    if (hasChangedHistory || retryingPublication) await this.publishBondState();

    if (this.data.historyCoveragePending) {
      this.data.historyCoveragePending =
        cursor.blockNumber < this.miningFrames.blockWatch.finalizedBlockHeader.blockNumber;
    }
    this.data.historyError = undefined;
    if (this.data.isLoaded && wasCoveragePending !== this.data.historyCoveragePending) {
      this.data.financialRevision += 1;
    }
  }

  private async onNewBestBlocks(blocks: IBlockHeaderInfo[]): Promise<void> {
    // Keep the notification's order even when an older event read finishes later.
    const refreshVersion = ++this.nextRefreshVersion;
    const latestBlock = blocks.at(-1);
    if (!latestBlock) return;

    let refreshBonds = false;
    let refreshMarket = this.pendingVaultRefreshes.size > 0;
    let refreshBidPool = false;
    let latestRefreshBlock: IBlockHeaderInfo | undefined;
    if (latestBlock.frameId != null) this.data.currentFrameId = latestBlock.frameId;
    for (const block of blocks) {
      const events = await this.miningFrames.blockWatch.getEvents(block);
      for (const { event } of events) {
        if (
          event.section === 'miningSlot' &&
          (event.method === 'SlotBidderAdded' || event.method === 'WinningBidPriceChanged') &&
          event.data.bidAmount > 0n
        ) {
          refreshBidPool = true;
        } else if (event.section === 'miningSlot' && event.method === 'SlotBidderDropped') {
          refreshBidPool = true;
        } else if (
          event.section === 'vaults' &&
          (event.method === 'VaultModified' ||
            event.method === 'VaultClosed' ||
            event.method === 'FundsReleased' ||
            event.method === 'FundsScheduledForRelease' ||
            event.method === 'SecuritizationExitRequested' ||
            event.method === 'SecuritizationExitReleased' ||
            event.method === 'LostBitcoinCompensated' ||
            event.method === 'SecuritizationReturned')
        ) {
          refreshMarket = true;
        } else if (event.section === 'bitcoinLocks' && event.method === 'BitcoinLockTerminated') {
          // A termination can burn vault capital and reduce bond capacity.
          refreshMarket = true;
        } else if (
          event.section === 'treasury' &&
          (event.method === 'FrameEarningsDistributed' || event.method === 'FrameEarningsAllocated')
        ) {
          refreshBonds = true;
          refreshMarket = true;
          refreshBidPool = true;
        } else if (event.section === 'treasury' && event.method === 'FrameVaultCapitalLocked') {
          refreshMarket = true;
        } else if (
          event.section === 'treasury' &&
          (event.method === 'BondLotPurchased' ||
            event.method === 'BondLotReleaseScheduled' ||
            event.method === 'BondLotReleased' ||
            event.method === 'CouldNotReleaseBondLot' ||
            event.method === 'BondLotEarningsBackfilled' ||
            event.method === 'BondLotFlexibilityChanged')
        ) {
          if ('accountId' in event.data) {
            if (event.data.accountId === this.walletKeys.defaultArgonAddress) refreshBonds = true;
          } else if (this.data.bondLots.some(lot => lot.id === event.data.bondLotId)) {
            refreshBonds = true;
          }
          refreshMarket = true;
        } else if (event.section === 'treasury' && event.method === 'ReservedBondSpaceChanged') {
          refreshMarket = true;
        }
      }

      if (block.isNewFrame) {
        refreshBonds = true;
        refreshMarket = true;
      }
      if (refreshBonds || refreshMarket) latestRefreshBlock = block;
    }

    if (refreshBidPool && this.isGlobalSubscribed) {
      const pool = await TreasuryBonds.getBidPool(await this.miningFrames.blockWatch.getApi(latestBlock));
      if (refreshVersion >= this.lastBidPoolRefreshVersion) {
        this.lastBidPoolRefreshVersion = refreshVersion;
        Object.assign(this.data, pool);
      }
    }
    if (!latestRefreshBlock) return;

    const refreshApi = await this.miningFrames.blockWatch.getApi(latestRefreshBlock);
    const client = runtimeClient(refreshApi);
    const refreshes: Promise<void>[] = [];
    if (refreshBonds && this.data.isLoaded) refreshes.push(this.refreshBondLots(client, refreshVersion));
    if (refreshMarket && this.isGlobalSubscribed) refreshes.push(this.refreshSubscribedVaults(client, refreshVersion));
    await Promise.all(refreshes);
  }

  private async refreshSubscribedVaults(client: ArgonCurrentQueryClient, refreshVersion: number): Promise<void> {
    if (!this.vaultSubscriptions.size) return;
    const snapshot = client.query.treasury.currentFrameVaultCapital().then(async frameCapital => ({
      frameCapital,
      activeBonds: await TreasuryBonds.getActiveBonds(client, frameCapital),
    }));
    await Promise.all(
      [...this.vaultSubscriptions.values()].map(async subscriptions => {
        const args = [...subscriptions.values()].at(-1)!;
        const nextArgs = args.frameId === undefined ? { ...args, frameId: this.data.currentFrameId } : args;
        try {
          await this.refreshVault(nextArgs, client, refreshVersion, await snapshot);
        } catch (error) {
          if (this.vaultSubscriptions.has(args.vaultId)) this.pendingVaultRefreshes.add(args.vaultId);
          throw error;
        }
      }),
    );
  }

  public async getOwnBondLots(
    client: ArgonCurrentQueryClient,
    history: readonly IBondLotHistoryRecord[] = this.data.bondHistory,
  ): Promise<BondLot[]> {
    const accountId = this.walletKeys.defaultArgonAddress;
    const accountLots = await TreasuryBonds.getBondLotsByAccount(client, accountId);
    if (accountLots.length || !this.config.upstreamOperator?.vaultId) {
      return this.excludeRecordedReleases(
        accountLots.filter(lot => lot.isOwn),
        history,
      );
    }

    return this.excludeRecordedReleases(
      (await TreasuryBonds.getBondLots(client, this.config.upstreamOperator.vaultId, accountId)).filter(
        lot => lot.isOwn,
      ),
      history,
    );
  }

  private excludeRecordedReleases(
    lots: BondLot[],
    history: readonly IBondLotHistoryRecord[] = this.data.bondHistory,
  ): BondLot[] {
    const released = new Set(
      history
        .filter(record => record.releaseBlockHash !== undefined)
        .map(record => `${record.accountId}:${record.programType}:${record.bondLotId}`),
    );
    return lots.filter(lot => !released.has(`${lot.owner}:${lot.programType}:${lot.id}`));
  }

  private setDisplayVaultId(preferredVaultId: number): void {
    const ownedVaultIds = new Set(this.data.bondLots.flatMap(lot => (lot.vaultId == null ? [] : [lot.vaultId])));
    if (preferredVaultId && (!ownedVaultIds.size || ownedVaultIds.has(preferredVaultId))) {
      this.data.vaultId = preferredVaultId;
      return;
    }

    this.data.vaultId = this.data.bondLots.find(lot => lot.vaultId != null)?.vaultId ?? preferredVaultId;
  }

  private async applyHistoryFacts(db: Db, facts: readonly IBondHistoryFact[], live = false): Promise<void> {
    for (const fact of facts) {
      if (fact.kind === 'earnings-coverage') {
        await db.bondLotHistoryTable.recordEarningsCoverage(
          this.walletKeys.defaultArgonAddress,
          fact.fromFrame,
          fact.throughFrame,
        );
      } else if (fact.kind === 'daily-earnings') {
        await db.bondEarningsTable.upsert(fact.record);
      } else if (fact.kind === 'earnings-observation') {
        await db.bondLotHistoryTable.recordObservation({
          lot: fact.lot,
          blockNumber: fact.block.blockNumber,
          blockHash: fact.block.blockHash,
        });
      } else if (fact.kind === 'earnings-backfill') {
        await db.bondLotHistoryTable.recordObservation({
          lot: fact.lot,
          blockNumber: fact.backfill.blockNumber,
          blockHash: fact.backfill.blockHash,
        });
        await db.bondLotHistoryTable.recordEarningsBackfill(fact.lot, fact.backfill);
      } else if (fact.kind === 'release-scheduled') {
        await db.bondLotHistoryTable.recordObservation({
          lot: fact.lot,
          blockNumber: fact.block.blockNumber,
          blockHash: fact.block.blockHash,
        });
        await db.bondLotHistoryTable.recordReleaseSchedule({
          lot: fact.lot,
          blockNumber: fact.block.blockNumber,
          blockHash: fact.block.blockHash,
        });
      } else if (fact.kind === 'purchase') {
        await db.bondLotHistoryTable.recordObservation({
          lot: fact.lot,
          blockNumber: fact.block.blockNumber,
          blockHash: fact.block.blockHash,
          purchase: {
            blockTime: new Date(fact.block.blockTime),
            extrinsicIndex: fact.extrinsicIndex,
            entryArgonotRateMicrogons: fact.entryArgonotRateMicrogons,
          },
        });
        if (fact.lot.programType === 'Vault' && fact.isFlexibleAtPurchase) {
          await db.bondLotHistoryTable.recordFlexibility(fact.lot, {
            isFlexible: true,
            cumulativeEarningsMicrogons: fact.lot.cumulativeEarnings,
            source: 'purchase',
            blockNumber: fact.block.blockNumber,
            blockHash: fact.block.blockHash,
            blockTime: new Date(fact.block.blockTime),
            extrinsicIndex: fact.extrinsicIndex,
          });
        }
        if (live) await db.bondLotHistoryTable.confirmFlexibilityHistory(fact.lot.owner, fact.lot.id);
      } else if (fact.kind === 'release') {
        await db.bondLotHistoryTable.recordRelease({
          lot: fact.lot,
          parentBlockNumber: fact.parent.blockNumber,
          parentBlockHash: fact.parent.blockHash,
          release: {
            frameId: fact.block.frameId,
            blockNumber: fact.block.blockNumber,
            blockHash: fact.block.blockHash,
            blockTime: new Date(fact.block.blockTime),
            extrinsicIndex: fact.extrinsicIndex,
            closingArgonotRateMicrogons: fact.closingArgonotRateMicrogons,
            earningsComplete: fact.earningsComplete,
          },
        });
        if (fact.lot.programType === 'Vault' && fact.wasFlexible) {
          await db.bondLotHistoryTable.recordFlexibility(fact.lot, {
            isFlexible: false,
            cumulativeEarningsMicrogons: fact.lot.cumulativeEarnings,
            source: 'release',
            blockNumber: fact.block.blockNumber,
            blockHash: fact.block.blockHash,
            blockTime: new Date(fact.block.blockTime),
            extrinsicIndex: fact.extrinsicIndex,
          });
        }
      } else {
        await db.bondLotHistoryTable.recordFlexibility(fact.lot, fact.transition);
      }
    }
  }
}
