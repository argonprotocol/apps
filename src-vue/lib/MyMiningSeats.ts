import BigNumber from 'bignumber.js';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { effectScope, markRaw, watch, type EffectScope } from 'vue';
import {
  calculateMiningRewardProjection,
  createDeferred,
  Currency as CurrencyBase,
  IDeferred,
  type IWinningBid,
  type IMiningSeat,
  type Mining,
  MiningFrames,
  NetworkConfig,
  JsonExt,
} from '@argonprotocol/apps-core';
import { IDashboardFrameStats, IDashboardGlobalStats } from '../interfaces/IMiningSeatStats';
import { Db } from './Db';
import { Config } from './Config';
import { ICohortRecord } from '../interfaces/db/ICohortRecord';
import type {
  ICohortFrameRecord,
  IMiningCohortFinancialRecord,
  IMiningCohortFrameFinancialRecord,
} from '../interfaces/db/ICohortFrameRecord.ts';
import type { IFrameBidRecord } from '../interfaces/db/IFrameBidRecord.ts';
import { botEmitter, type Bot } from './Bot';
import { ensureOnlyOneInstance, getPercent, logStartupTiming, percentOf } from './Utils';
import { IServerStateRecord } from '../interfaces/db/IServerStateRecord.ts';
import { Currency } from './Currency.ts';
import { SyncStateKeys } from './db/SyncStateTable.ts';
import { createMiningCohortFinancialPosition } from './financials/MyMiningSeats.ts';

dayjs.extend(utc);

interface IMyMiningSeats {
  seatCount: number;
  microgonsBidTotal: bigint;
  micronotsStakedTotal: bigint;
  microgonsMinedTotal: bigint;
  micronotsMinedTotal: bigint;
  microgonsMintedTotal: bigint;
  microgonsToBeMined: bigint;
  microgonsToBeMinted: bigint;
  micronotsToBeMined: bigint;
  microgonValueRemaining: bigint;
}

interface IMyMiningBids {
  bidCount: number;
  microgonsBidTotal: bigint;
  micronotsStakedTotal: bigint;
}

export class MyMiningSeats {
  public latestFrameId: number;
  public activeFrames: number;
  public selectedFrameId!: number;

  public activeSeats: IMyMiningSeats;
  public pendingBids: IMyMiningBids;

  public allWinningBids: (IWinningBid & { micronotsStakedPerSeat: bigint })[];
  public currentFrameBids: IFrameBidRecord[];
  public miningCohorts: readonly IMiningCohortFinancialRecord[];
  public financialCohortFrames: readonly IMiningCohortFrameFinancialRecord[];
  public financialProcessedFrames: Readonly<Record<number, boolean>>;
  public financialArgonotPrices: ReadonlyMap<number, bigint>;
  public financialRevision: number;

  public seatDetails = {
    activeSeats: [] as IMiningSeat[],
    seatsByCohort: new Map<number, IMiningSeat[]>(),
    isLoadingActive: false,
    isLoadingHistory: false,
    activeLoadError: false,
    historyLoadError: false,
  };

  public global: IDashboardGlobalStats;
  public frames: IDashboardFrameStats[];

  public serverState: IServerStateRecord;

  public isLoaded: boolean;
  public isLoadedPromise: Promise<void>;

  private isLoadedDeferred!: IDeferred<void>;
  private loadPromise?: Promise<void>;
  private serverStateRefreshPromise?: Promise<void>;
  private pendingMiningStateFrameId?: number;
  private pendingSeatRefresh = false;
  private miningStateRefreshPromise?: Promise<void>;
  private miningHistoryRetryCount = 0;
  private miningCohortsById = new Map<number, IMiningCohortFinancialRecord>();
  private pendingHistoryFromFrameId?: number;

  public db!: Db;

  private config!: Config;
  private dbPromise: Promise<Db>;

  private dashboardSubscribers: number = 0;
  private dashboardHasUpdates: boolean = true;

  private activitySubscribers: number = 0;
  private activityHasUpdates: boolean = true;

  private seatDetailsSubscribers = 0;
  private seatDetailsScope?: EffectScope;
  private activeSeatRequestId = 0;
  private historySeatRequestId = 0;
  private historySeatRequestKey?: string;
  private historySeatRequest?: Promise<void>;

  public readonly currency: Currency;
  public readonly miningFrames: MiningFrames;

  constructor(
    dbPromise: Promise<Db>,
    config: Config,
    currency: Currency,
    miningFrames: MiningFrames,
    private readonly seatSources: {
      mining: Pick<Mining, 'fetchCurrentMiningSeats'>;
      bot: Pick<Bot, 'getClient'>;
      managedByAccount: string;
    },
  ) {
    ensureOnlyOneInstance(this.constructor);

    this.isLoaded = false;

    this.allWinningBids = [];
    this.currentFrameBids = [];
    this.miningCohorts = [];
    this.financialCohortFrames = [];
    this.financialProcessedFrames = {};
    this.financialArgonotPrices = new Map();
    this.financialRevision = 0;

    this.miningFrames = miningFrames;
    this.latestFrameId = miningFrames.currentFrameId;
    this.selectedFrameId = miningFrames.currentFrameId;
    this.activeFrames = 0;

    this.activeSeats = {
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
    };

    this.pendingBids = {
      bidCount: 0,
      microgonsBidTotal: 0n,
      micronotsStakedTotal: 0n,
    };

    this.global = {
      seatsTotal: 0,
      framesCompleted: 0,
      framesRemaining: 0,
      framedCost: 0n,
      microgonsBidTotal: 0n,
      transactionFeesTotal: 0n,
      micronotsMinedTotal: 0n,
      microgonsMinedTotal: 0n,
      microgonsMintedTotal: 0n,
      microgonValueOfRewards: 0n,
    };

    this.frames = [];
    this.serverState = {
      argonBlocksLastUpdatedAt: null as any,
      argonLocalNodeBlockNumber: 0,
      argonMainNodeBlockNumber: 0,
      bitcoinBlocksLastUpdatedAt: null as any,
      bitcoinLocalNodeBlockNumber: 0,
      bitcoinMainNodeBlockNumber: 0,
      botActivityLastUpdatedAt: null as any,
      botActivityLastBlockNumber: 0,
      latestFrameId: 0,
    };

    this.dbPromise = dbPromise;
    this.config = config;
    this.currency = currency;

    this.isLoadedDeferred = createDeferred<void>(false);
    this.isLoadedPromise = this.isLoadedDeferred.promise;
    void this.isLoadedPromise.catch(() => undefined);
  }

  public get prevFrameId(): number | null {
    const newFrameId = this.selectedFrameId - 1;
    if (newFrameId < 1) return null;
    return newFrameId;
  }

  public get nextFrameId(): number | null {
    const newFrameId = this.selectedFrameId + 1;
    if (newFrameId > this.latestFrameId) return null;
    return newFrameId;
  }

  public selectFrameId(
    frameId: number,
    {
      isUserAction = false,
      skipDashboardUpdate = false,
    }: {
      isUserAction?: boolean;
      skipDashboardUpdate?: boolean;
    } = {},
  ): boolean {
    if (!isUserAction && frameId < this.selectedFrameId) return false;

    this.selectedFrameId = frameId;
    if (skipDashboardUpdate) return true;

    this.updateDashboard().catch(console.error);
    return true;
  }

  public async load() {
    if (this.isLoaded) return this.isLoadedPromise;
    if (this.loadPromise) return await this.loadPromise;
    if (this.isLoadedDeferred.isRejected) {
      this.isLoadedDeferred = createDeferred<void>(false);
      this.isLoadedPromise = this.isLoadedDeferred.promise;
      void this.isLoadedPromise.catch(() => undefined);
    }

    this.loadPromise = (async () => {
      const loadStartedAt = performance.now();
      let stage = 'config.isLoadedPromise';

      try {
        await this.config.isLoadedPromise;
        const configReadyAt = performance.now();

        stage = 'dbPromise';
        this.db = await this.dbPromise;
        const dbReadyAt = performance.now();

        stage = 'currency.isLoadedPromise';
        await this.currency.isLoadedPromise;
        const currencyReadyAt = performance.now();

        const initialFrameId = this.latestFrameId;
        stage = 'miningFrames.load';
        await this.miningFrames.load();
        const miningFramesReadyAt = performance.now();

        this.latestFrameId = this.miningFrames.currentFrameId;
        if (this.selectedFrameId === initialFrameId) {
          this.selectedFrameId = this.latestFrameId;
        }

        stage = 'post-load-updates';
        await Promise.all([this.updateMiningSeats(), this.updateMiningBids(), this.updateServerState()]);
        this.financialRevision += 1;

        botEmitter.on('updated-mining-state', frameId => this.queueMiningStateRefresh(frameId));
        botEmitter.on('updated-current-bids', frameId => this.queueMiningStateRefresh(frameId, false));

        botEmitter.on('updated-cohort-history', firstChangedFrameId => {
          const fromFrameId = Math.max(0, firstChangedFrameId - NetworkConfig.framesPerCohort);
          this.pendingHistoryFromFrameId = Math.min(this.pendingHistoryFromFrameId ?? fromFrameId, fromFrameId);
          this.queueMiningStateRefresh(this.latestFrameId);
        });

        botEmitter.on('updated-server-state', async () => {
          await this.updateServerState();
          this.activityHasUpdates = false;
        });

        this.isLoaded = true;
        this.isLoadedDeferred.resolve();
        logStartupTiming({
          milestone: 'mining-seats-ready',
          startedAt: loadStartedAt,
          details: {
            configMs: Math.round(configReadyAt - loadStartedAt),
            dbMs: Math.round(dbReadyAt - configReadyAt),
            currencyMs: Math.round(currencyReadyAt - dbReadyAt),
            miningFramesMs: Math.round(miningFramesReadyAt - currencyReadyAt),
            positionsMs: Math.round(performance.now() - miningFramesReadyAt),
          },
        });
      } catch (error) {
        this.isLoadedDeferred.reject(error as Error);
        console.error(
          `[MyMiningSeats] Load failed at ${stage} after ${Math.round(performance.now() - loadStartedAt)}ms`,
          error,
        );
        throw error;
      } finally {
        this.loadPromise = undefined;
      }
    })();

    return await this.loadPromise;
  }

  public async subscribeToDashboard({
    selectLatestFrame = false,
  }: { selectLatestFrame?: boolean } = {}): Promise<void> {
    if (selectLatestFrame) this.selectFrameId(this.latestFrameId, { skipDashboardUpdate: true });

    this.dashboardSubscribers++;
    if (this.dashboardSubscribers > 1) return;

    await this.isLoadedDeferred.promise;

    if (this.dashboardHasUpdates) {
      await this.updateDashboard();
    }
  }

  public async subscribeToActivity(): Promise<void> {
    this.activitySubscribers++;
    if (this.activitySubscribers > 1) return;

    await this.isLoadedDeferred.promise;

    if (this.activityHasUpdates) {
      this.activityHasUpdates = false;
      await this.updateServerState();
    }
  }

  public async unsubscribeFromDashboard(): Promise<void> {
    this.dashboardSubscribers--;
    if (this.dashboardSubscribers < 0) this.dashboardSubscribers = 0;
  }

  public async unsubscribeFromActivity(): Promise<void> {
    this.activitySubscribers--;
    if (this.activitySubscribers < 0) this.activitySubscribers = 0;
  }

  public async refresh(): Promise<void> {
    await this.isLoadedDeferred.promise;

    await Promise.all([this.updateMiningSeats(), this.updateMiningBids(), this.updateServerState()]);
    this.financialRevision += 1;
    await this.updateDashboard();

    this.activityHasUpdates = false;
  }

  public get seatDetailGroups() {
    const liveCohorts = new Map<number, IMiningSeat[]>();
    for (const seat of this.seatDetails.activeSeats) {
      const frameId = seat.miner!.startingFrameId;
      if (
        frameId > this.miningFrames.currentFrameId ||
        frameId + NetworkConfig.framesPerCohort <= this.miningFrames.currentFrameId
      )
        continue;
      const group = liveCohorts.get(frameId) ?? [];
      group.push(seat);
      liveCohorts.set(frameId, group);
    }
    const groups: { cohortId: number; seatCount: number; seats: IMiningSeat[] | undefined }[] = [...liveCohorts].map(
      ([cohortId, seats]) => ({ cohortId, seatCount: seats.length, seats }),
    );
    for (const cohort of this.miningCohorts) {
      if (cohort.id + NetworkConfig.framesPerCohort > this.miningFrames.currentFrameId) continue;
      const cached = this.seatDetails.seatsByCohort.get(cohort.id);
      groups.push({
        cohortId: cohort.id,
        seatCount: cohort.seatCountWon,
        seats: cached?.length === cohort.seatCountWon ? cached : undefined,
      });
    }
    return groups.sort((a, b) => b.cohortId - a.cohortId);
  }

  public subscribeToSeatDetails(): void {
    this.seatDetailsSubscribers += 1;
    if (this.seatDetailsSubscribers > 1) return;

    // This subscription belongs to the domain, even if the first observer unmounts before another one.
    this.seatDetailsScope = markRaw(effectScope(true));
    this.seatDetailsScope.run(() => {
      watch(
        () => [this.financialRevision, this.miningFrames.currentFrameId],
        () => void this.refreshActiveSeatDetails(),
        { immediate: true },
      );
    });
  }

  public unsubscribeFromSeatDetails(): void {
    this.seatDetailsSubscribers = Math.max(0, this.seatDetailsSubscribers - 1);
    if (this.seatDetailsSubscribers) return;

    this.seatDetailsScope?.stop();
    this.seatDetailsScope = undefined;
    this.activeSeatRequestId += 1;
    this.historySeatRequestId += 1;
    this.historySeatRequestKey = undefined;
    this.historySeatRequest = undefined;
    this.seatDetails = { ...this.seatDetails, isLoadingActive: false, isLoadingHistory: false };
  }

  public async refreshActiveSeatDetails(): Promise<void> {
    if (!this.seatDetailsSubscribers) return;
    const requestId = ++this.activeSeatRequestId;
    this.seatDetails = { ...this.seatDetails, isLoadingActive: true, activeLoadError: false };
    try {
      await this.isLoadedPromise;
      if (requestId !== this.activeSeatRequestId) return;
      const { mining, managedByAccount } = this.seatSources;
      const slots = await mining.fetchCurrentMiningSeats(managedByAccount);
      if (requestId !== this.activeSeatRequestId) return;

      const activeSeats = slots.flatMap(slot => slot.seats.filter(seat => seat.miner?.isOurs));
      const refreshedCohorts = new Map<number, IMiningSeat[]>();
      for (const seat of activeSeats) {
        const cohortId = seat.miner!.startingFrameId;
        const cohortSeats = refreshedCohorts.get(cohortId) ?? [];
        cohortSeats.push(seat);
        refreshedCohorts.set(cohortId, cohortSeats);
      }
      this.seatDetails = {
        ...this.seatDetails,
        activeSeats,
        seatsByCohort: new Map([...this.seatDetails.seatsByCohort, ...refreshedCohorts]),
      };
    } catch {
      if (requestId === this.activeSeatRequestId) this.seatDetails.activeLoadError = true;
    } finally {
      if (requestId === this.activeSeatRequestId) this.seatDetails.isLoadingActive = false;
    }
  }

  public async loadHistoricalSeatDetails(cohortIds: readonly number[]): Promise<void> {
    if (!this.seatDetailsSubscribers) return;
    const missingGroups = this.seatDetailGroups.filter(group => cohortIds.includes(group.cohortId) && !group.seats);
    const requestKey = missingGroups.map(group => `${group.cohortId}:${group.seatCount}`).join(',');
    if (requestKey === this.historySeatRequestKey && this.historySeatRequest) return this.historySeatRequest;

    const requestId = ++this.historySeatRequestId;
    this.seatDetails = {
      ...this.seatDetails,
      isLoadingHistory: missingGroups.length > 0,
      historyLoadError: false,
    };
    this.historySeatRequestKey = requestKey;
    this.historySeatRequest = undefined;
    if (!missingGroups.length) return;

    const request = (async () => {
      try {
        const client = await this.seatSources.bot.getClient();
        if (requestId !== this.historySeatRequestId) return;
        const loaded = new Map<number, IMiningSeat[]>();
        for (let offset = 0; offset < missingGroups.length; offset += 5) {
          const batch = await Promise.all(
            missingGroups.slice(offset, offset + 5).map(async group => {
              const detail = await client.fetch('/mining-frame', group.cohortId);
              const seats = detail.slots.flatMap(slot =>
                slot.seats.filter(seat => seat.miner?.isOurs && seat.miner.startingFrameId === group.cohortId),
              );
              if (detail.frameId !== group.cohortId || seats.length !== group.seatCount) {
                throw new Error('Mining seat history is incomplete');
              }
              return [group.cohortId, seats] as const;
            }),
          );
          if (requestId !== this.historySeatRequestId) return;
          for (const [cohortId, seats] of batch) loaded.set(cohortId, seats);
        }
        const seatsByCohort = new Map(this.seatDetails.seatsByCohort);
        for (const group of missingGroups) {
          const currentGroup = this.seatDetailGroups.find(current => current.cohortId === group.cohortId);
          if (!currentGroup || currentGroup.seatCount !== group.seatCount) {
            throw new Error('Mining seat history changed while loading');
          }
          // A live refresh may already have supplied this cohort while history was in flight.
          if (!currentGroup.seats) seatsByCohort.set(group.cohortId, loaded.get(group.cohortId)!);
        }
        this.seatDetails = { ...this.seatDetails, seatsByCohort };
      } catch {
        if (requestId === this.historySeatRequestId) this.seatDetails.historyLoadError = true;
      } finally {
        if (requestId === this.historySeatRequestId) {
          this.seatDetails.isLoadingHistory = false;
          this.historySeatRequest = undefined;
          this.historySeatRequestKey = undefined;
        }
      }
    })();
    this.historySeatRequest = request;
    await request;
  }

  private get isSubscribedToDashboard(): boolean {
    return this.dashboardSubscribers > 0;
  }

  private queueMiningStateRefresh(frameId: number, refreshSeats = true): void {
    this.pendingMiningStateFrameId = Math.max(frameId, this.pendingMiningStateFrameId ?? 0);
    this.pendingSeatRefresh ||= refreshSeats;
    if (this.miningStateRefreshPromise) return;

    const refreshPromise = this.refreshPendingMiningState();
    this.miningStateRefreshPromise = refreshPromise;
    void refreshPromise
      .catch(error => {
        this.pendingHistoryFromFrameId = 0;
        console.error('[MyMiningSeats] Unable to refresh current mining state', error);
      })
      .finally(() => {
        if (this.miningStateRefreshPromise === refreshPromise) this.miningStateRefreshPromise = undefined;
        const pendingFrameId = this.pendingMiningStateFrameId;
        if (pendingFrameId !== undefined) this.queueMiningStateRefresh(pendingFrameId, false);
      });
  }

  private async refreshPendingMiningState(): Promise<void> {
    while (this.pendingMiningStateFrameId !== undefined) {
      const frameId = this.pendingMiningStateFrameId;
      this.pendingMiningStateFrameId = undefined;
      if (this.serverStateRefreshPromise) await this.serverStateRefreshPromise;

      const historyFromFrameId = this.pendingHistoryFromFrameId;
      const refreshSeats = this.pendingSeatRefresh || historyFromFrameId !== undefined;
      this.pendingHistoryFromFrameId = undefined;
      this.pendingSeatRefresh = false;

      let fromFrameId = Math.max(0, frameId - NetworkConfig.framesPerCohort);
      if (historyFromFrameId !== undefined) fromFrameId = Math.min(fromFrameId, historyFromFrameId);
      const [miningHistory, frameBids] = await Promise.all([
        refreshSeats ? this.readMiningFinancialHistory(fromFrameId) : undefined,
        this.db.frameBidsTable.fetchForFrameId(frameId),
      ]);
      if ((this.pendingMiningStateFrameId ?? frameId) > frameId || frameId < this.latestFrameId) {
        if (miningHistory) {
          this.pendingHistoryFromFrameId = Math.min(this.pendingHistoryFromFrameId ?? fromFrameId, fromFrameId);
        }
        this.pendingMiningStateFrameId = Math.max(this.pendingMiningStateFrameId ?? frameId, this.latestFrameId);
        this.pendingSeatRefresh ||= refreshSeats;
        continue;
      }

      if (miningHistory) {
        if (!this.publishMiningSeats(fromFrameId, miningHistory, frameId)) {
          await this.updateMiningSeats(0, frameId);
        }
      }

      const frameChanged = frameId > this.latestFrameId;
      if (frameChanged) {
        const isOnLatestFrame = this.selectedFrameId === this.latestFrameId;
        this.latestFrameId = frameId;
        if (isOnLatestFrame) this.selectFrameId(frameId, { skipDashboardUpdate: true });
      }

      const bidsChanged = this.publishMiningBids(frameBids);
      if (miningHistory || frameChanged || bidsChanged) this.financialRevision += 1;
      if (!refreshSeats && !this.dashboardHasUpdates) continue;

      if (this.isSubscribedToDashboard) {
        await this.updateDashboard(this.dashboardHasUpdates ? 0 : fromFrameId);
      } else {
        this.dashboardHasUpdates = true;
      }
    }
  }

  private async updateDashboard(fromFrameId = 0): Promise<void> {
    const revision = this.financialRevision;
    const previousFrames = this.frames;
    this.dashboardHasUpdates = true;

    const [globalStats, { frames, activeFrames }] = await Promise.all([
      this.db.cohortsTable.fetchGlobalStats(),
      this.fetchFramesFromDb(fromFrameId),
    ]);
    if (revision !== this.financialRevision) return;
    if (previousFrames !== this.frames) return;

    this.global = {
      ...globalStats,
      microgonValueOfRewards: Currency.microgonValueOfMiningRewards({
        microgonsMined: globalStats.microgonsMinedTotal,
        microgonsMinted: globalStats.microgonsMintedTotal,
        micronotsMined: globalStats.micronotsMinedTotal,
        argonotPrice: this.currency.microgonsPer.ARGNOT,
      }),
    };
    this.frames = frames;
    this.activeFrames = activeFrames;
    this.dashboardHasUpdates = false;
  }

  private async readMiningFinancialHistory(fromFrameId: number) {
    const processedFrames = { ...this.db.framesTable.state.processedFrames };
    const [cohorts, cohortFrames, argonotPrices] = await Promise.all([
      this.db.cohortsTable.fetchFinancialPositions(fromFrameId),
      this.db.cohortFramesTable.fetchFinancialHistory(fromFrameId),
      this.db.framesTable.fetchFinancialArgonotPrices(fromFrameId),
    ]);
    return { cohorts, cohortFrames, processedFrames, argonotPrices };
  }

  private async updateMiningSeats(fromFrameId = 0, latestFrameId = this.latestFrameId): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const readFromFrameId = attempt === 0 ? fromFrameId : 0;
      const history = await this.readMiningFinancialHistory(readFromFrameId);
      if (this.publishMiningSeats(readFromFrameId, history, latestFrameId)) return;
    }
    if (this.isLoaded && this.miningHistoryRetryCount < 2) {
      this.miningHistoryRetryCount += 1;
      this.queueMiningStateRefresh(latestFrameId);
    }
    throw new Error('Mining frame history changed during cohort publication');
  }

  private publishMiningSeats(
    fromFrameId: number,
    {
      cohorts,
      cohortFrames,
      processedFrames,
      argonotPrices,
    }: Awaited<ReturnType<MyMiningSeats['readMiningFinancialHistory']>>,
    latestFrameId: number,
  ): boolean {
    const nextCohortsById = new Map(this.miningCohortsById);
    for (const cohortId of nextCohortsById.keys()) {
      if (cohortId >= fromFrameId) nextCohortsById.delete(cohortId);
    }
    for (const cohort of cohorts) nextCohortsById.set(cohort.id, Object.freeze(cohort));

    const nextCohortFrames = [
      ...this.financialCohortFrames.filter(frame => frame.cohortId < fromFrameId),
      ...cohortFrames,
    ];
    const nextArgonotPrices = new Map([...this.financialArgonotPrices].filter(([frameId]) => frameId < fromFrameId));
    for (const frame of argonotPrices) {
      const price = frame.microgonToArgonot.at(-1);
      if (price !== undefined && price > 0n) nextArgonotPrices.set(frame.id, price);
    }

    const frameTotals = new Map<
      number,
      Pick<
        ICohortFrameRecord,
        'microgonsMinedTotal' | 'microgonsMintedTotal' | 'micronotsMinedTotal' | 'microgonFeesCollectedTotal'
      >
    >();
    const rewardFields = [
      'microgonsMinedTotal',
      'microgonsMintedTotal',
      'micronotsMinedTotal',
      'microgonFeesCollectedTotal',
    ] as const;
    for (const frame of nextCohortFrames) {
      const totals = frameTotals.get(frame.cohortId) ?? {
        microgonsMinedTotal: 0n,
        microgonsMintedTotal: 0n,
        micronotsMinedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
      };
      for (const field of rewardFields) totals[field] += frame[field];
      frameTotals.set(frame.cohortId, totals);
    }
    for (const cohort of nextCohortsById.values()) {
      const totals = frameTotals.get(cohort.id);
      if (rewardFields.some(field => (totals?.[field] ?? 0n) !== cohort[field])) {
        return false;
      }
    }

    this.miningCohortsById = nextCohortsById;
    this.miningCohorts = [...nextCohortsById.values()]
      .filter(cohort => cohort.id <= latestFrameId)
      .sort((a, b) => a.id - b.id);
    this.financialCohortFrames = nextCohortFrames;
    this.financialProcessedFrames = processedFrames;
    this.financialArgonotPrices = nextArgonotPrices;
    this.activeSeats = this.calculateActiveMiningSeats(this.miningCohorts, latestFrameId);
    this.miningHistoryRetryCount = 0;
    return true;
  }

  private async updateServerState(): Promise<void> {
    this.serverStateRefreshPromise ??= this.db.syncStateTable
      .get(SyncStateKeys.Server)
      .then(state => {
        if (state) this.serverState = state;
      })
      .finally(() => {
        this.serverStateRefreshPromise = undefined;
      });
    await this.serverStateRefreshPromise;
  }

  private async updateMiningBids(frameId = this.latestFrameId): Promise<void> {
    const frameBids = await this.db.frameBidsTable.fetchForFrameId(frameId);
    if (frameId !== this.latestFrameId) return;

    this.publishMiningBids(frameBids);
  }

  private publishMiningBids(frameBids: IFrameBidRecord[]): boolean {
    const winningBids = frameBids.map(x => {
      return {
        address: x.address,
        subAccountIndex: x.subAccountIndex,
        lastBidAtTick: x.lastBidAtTick,
        bidPosition: x.bidPosition,
        microgonsPerSeat: x.microgonsPerSeat,
        micronotsStakedPerSeat: x.micronotsStakedPerSeat,
      };
    });

    this.currentFrameBids = frameBids;
    if (JsonExt.stringify(this.allWinningBids) === JsonExt.stringify(winningBids)) return false;

    this.allWinningBids = winningBids;
    const myWinningBids = winningBids.filter(bid => typeof bid.subAccountIndex === 'number');
    this.pendingBids.bidCount = myWinningBids.length;
    this.pendingBids.microgonsBidTotal = myWinningBids.reduce((acc, bid) => acc + (bid.microgonsPerSeat || 0n), 0n);
    this.pendingBids.micronotsStakedTotal = myWinningBids.reduce(
      (acc, bid) => acc + (bid.micronotsStakedPerSeat ?? 0n),
      0n,
    );
    return true;
  }

  private calculateActiveMiningSeats(
    cohorts: readonly IMiningCohortFinancialRecord[],
    latestFrameId: number,
  ): IMyMiningSeats {
    let seatCount = 0;
    let microgonsBidTotal = 0n;
    let micronotsStakedTotal = 0n;
    let microgonsMinedTotal = 0n;
    let micronotsMinedTotal = 0n;
    let microgonsMintedTotal = 0n;
    let microgonsToBeMined = 0n;
    let microgonsToBeMinted = 0n;
    let micronotsToBeMined = 0n;
    let microgonValueRemaining = 0n;

    for (const cohort of cohorts) {
      if (cohort.id <= latestFrameId - NetworkConfig.framesPerCohort) continue;

      const position = createMiningCohortFinancialPosition({
        cohort,
        latestFrameId,
        liveArgonotRateMicrogons: this.currency.microgonsPer.ARGNOT,
        frameDates: new Map([
          [cohort.id, this.miningFrames.getFrameDate(cohort.id)],
          [
            cohort.id + NetworkConfig.framesPerCohort,
            this.miningFrames.getFrameDate(cohort.id + NetworkConfig.framesPerCohort),
          ],
        ]),
      });

      microgonsMinedTotal += cohort.microgonsMinedTotal;
      micronotsMinedTotal += cohort.micronotsMinedTotal;
      microgonsMintedTotal += cohort.microgonsMintedTotal;

      const remainingRewards = this.calculateExpectedBlockRewards(
        cohort,
        100 - cohort.progress,
        this.currency.microgonsPer.ARGNOT,
      );
      seatCount += cohort.seatCountWon;
      const seatCost = cohort.microgonsBidPerSeat * BigInt(cohort.seatCountWon);
      microgonsBidTotal += seatCost;
      micronotsStakedTotal += cohort.micronotsStakedPerSeat * BigInt(cohort.seatCountWon);
      microgonsToBeMined += remainingRewards.microgonsToBeMined;
      microgonsToBeMinted += remainingRewards.microgonsToBeMinted;
      micronotsToBeMined += remainingRewards.micronotsToBeMined;

      microgonValueRemaining += position.remainingSeatValue;
    }

    return {
      seatCount,
      microgonsBidTotal,
      micronotsStakedTotal,
      microgonsMinedTotal,
      micronotsMinedTotal,
      microgonsMintedTotal,
      microgonsToBeMined,
      microgonsToBeMinted,
      micronotsToBeMined,
      microgonValueRemaining,
    };
  }

  private calculateExpectedBlockRewards(
    cohort: ICohortRecord,
    percentage: number,
    argonotPrice: bigint,
  ): {
    microgonsToBeMined: bigint;
    microgonsToBeMinted: bigint;
    micronotsToBeMined: bigint;
  } {
    const seats = BigInt(cohort.seatCountWon);
    const projection = calculateMiningRewardProjection({
      bidPrincipal: cohort.microgonsBidPerSeat * seats,
      microgonsPerTerm: cohort.microgonsToBeMinedPerSeat * seats,
      micronotsPerTerm: cohort.micronotsToBeMinedPerSeat * seats,
      argonotPrice,
      percentOfTerm: percentage,
    });

    return {
      microgonsToBeMined: projection.microgonsMined,
      microgonsToBeMinted: projection.microgonsMinted,
      micronotsToBeMined: projection.micronotsMined,
    };
  }

  private async fetchFramesFromDb(fromFrameId: number) {
    let prefix = this.frames.filter(frame => frame.id < fromFrameId);
    const anchor = prefix.at(-1);
    const priorArgonotPrice =
      prefix.findLast(frame => (frame.microgonToArgonot.at(-1) ?? 0n) > 0n)?.microgonToArgonot.at(-1) ?? 0n;
    if (!anchor || anchor.earningsToDateMicrogons === null) prefix = [];
    else if (!this.db.framesTable.state.processedFrames[anchor.id]) prefix = [];
    else if (priorArgonotPrice === 0n) prefix = [];

    const retained = prefix.at(-1);
    const history = await this.db.framesTable.fetchHistory(retained ? retained.id + 1 : 0);
    await this.miningFrames.load();

    prefix = prefix.map(frame => {
      if (!this.db.framesTable.state.processedFrames[frame.id]) return { ...frame };

      const miningFrame = this.miningFrames.framesById[frame.id];
      return {
        ...frame,
        firstTick: miningFrame?.frameStartTick ?? frame.firstTick,
        date: dayjs.utc(miningFrame?.dateStart ?? frame.firstTick * NetworkConfig.tickMillis).format('YYYY-MM-DD'),
      };
    });

    const firstWonFrameId = Math.min(
      ...this.miningCohorts.filter(cohort => cohort.seatCountWon > 0).map(cohort => cohort.id),
    );
    let earningsToDateMicrogons: bigint | null = firstWonFrameId < (history[0]?.id ?? Infinity) ? null : 0n;
    if (retained) earningsToDateMicrogons = retained.earningsToDateMicrogons;
    let historicalArgonotPrice = retained ? priorArgonotPrice : 0n;
    let previousFrameId = retained?.id;
    const lastYear = [
      ...prefix,
      ...history.map(frame => {
        const frameArgonotPrice = frame.microgonToArgonot.at(-1) || historicalArgonotPrice;
        if (frameArgonotPrice > 0n) historicalArgonotPrice = frameArgonotPrice;
        if (
          (previousFrameId !== undefined && frame.id !== previousFrameId + 1) ||
          (!frame.isProcessed && frame.id < this.latestFrameId) ||
          (frame.micronotsMinedTotal > 0n && frameArgonotPrice === 0n)
        )
          earningsToDateMicrogons = null;
        previousFrameId = frame.id;

        const microgonValueOfRewards = Currency.microgonValueOfMiningRewards({
          microgonsMined: frame.microgonsMinedTotal,
          microgonsMinted: frame.microgonsMintedTotal,
          micronotsMined: frame.micronotsMinedTotal,
          argonotPrice: frameArgonotPrice || this.currency.microgonsPer.ARGNOT,
        });
        if (earningsToDateMicrogons !== null) earningsToDateMicrogons += microgonValueOfRewards;
        const profit = microgonValueOfRewards - frame.seatCostTotalFramed;
        const miningFrame = this.miningFrames.framesById[frame.id];
        return {
          ...frame,
          firstTick: miningFrame?.frameStartTick ?? frame.firstTick,
          date: dayjs.utc(miningFrame?.dateStart ?? frame.firstTick * NetworkConfig.tickMillis).format('YYYY-MM-DD'),
          microgonValueOfRewards,
          earningsToDateMicrogons,
          profit: Number(profit),
          profitPct: Math.min(
            frame.seatCostTotalFramed === 0n && profit > 0n ? 9_999 : getPercent(profit, frame.seatCostTotalFramed),
            9_999,
          ),
          expected: {
            blocksMinedTotal: 0,
            micronotsMinedTotal: 0n,
            microgonsMinedTotal: 0n,
            microgonsMintedTotal: 0n,
            microgonValueOfRewards: 0n,
          },
        };
      }),
    ].slice(-365);

    while (lastYear.length && lastYear.length < 365) {
      const earliest = lastYear[0];
      const previousDate = dayjs.utc(earliest.date).subtract(1, 'day');
      if (previousDate.isBefore('2025-01-01')) break;
      lastYear.unshift({
        ...earliest,
        id: earliest.id - 1,
        date: previousDate.format('YYYY-MM-DD'),
        firstTick: earliest.firstTick - NetworkConfig.rewardTicksPerFrame,
        allMinersCount: 0,
        seatCountActive: 0,
        seatCostTotalFramed: 0n,
        blocksMinedTotal: 0,
        micronotsMinedTotal: 0n,
        microgonsMinedTotal: 0n,
        microgonsMintedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
        microgonValueOfRewards: 0n,
        earningsToDateMicrogons: 0n,
        profit: 0,
        profitPct: 0,
        progress: 0,
      });
    }
    const earliestFrameId = lastYear.at(-1)?.id ?? 0;
    const activeCohorts = this.miningCohorts.filter(
      cohort => cohort.id > earliestFrameId - NetworkConfig.framesPerCohort,
    );
    const cohortsById: { [id: number]: ICohortRecord } = {};
    for (const cohort of activeCohorts) {
      cohortsById[cohort.id] = cohort;
    }
    let activeFrames = 0;
    let previousArgonotPrice = this.currency.microgonsPer.ARGNOT;
    for (const frame of lastYear) {
      const cohortAtFrame = cohortsById[frame.id];
      // count an active frame if we bid but didn't win any seats
      if (cohortAtFrame?.transactionFeesTotal > 0n || frame.seatCountActive > 0) {
        activeFrames++;
      }
      frame.expected = {
        blocksMinedTotal: 0,
        micronotsMinedTotal: 0n,
        microgonsMinedTotal: 0n,
        microgonsMintedTotal: 0n,
        microgonValueOfRewards: 0n,
      };
      const frameArgonotPrice = frame.microgonToArgonot.at(-1) || previousArgonotPrice;
      for (let id = frame.id; id > frame.id - NetworkConfig.framesPerCohort; id--) {
        const cohort = cohortsById[id];
        if (!cohort) continue;
        const expectedCohortReturns = this.calculateExpectedBlockRewards(
          cohort,
          // Get one frame's share of the cohort rewards, times the frame progress.
          BigNumber(frame.progress).dividedBy(NetworkConfig.framesPerCohort).toNumber(),
          frameArgonotPrice,
        );
        const percentOfMiners = getPercent(cohort.seatCountWon, frame.allMinersCount);
        const elapsedTicks = percentOf(NetworkConfig.rewardTicksPerFrame, frame.progress);
        frame.expected.blocksMinedTotal += Number(percentOf(elapsedTicks, percentOfMiners));

        const { microgonsToBeMined, microgonsToBeMinted, micronotsToBeMined } = expectedCohortReturns;
        frame.expected.micronotsMinedTotal += micronotsToBeMined;
        frame.expected.microgonsMinedTotal += microgonsToBeMined;
        frame.expected.microgonsMintedTotal += microgonsToBeMinted;
        if (frameArgonotPrice) {
          frame.expected.microgonValueOfRewards += Currency.microgonValueOfMiningRewards({
            microgonsMined: microgonsToBeMined,
            microgonsMinted: microgonsToBeMinted,
            micronotsMined: micronotsToBeMined,
            argonotPrice: frameArgonotPrice,
          });
        }
      }

      if (frameArgonotPrice > 0n) previousArgonotPrice = frameArgonotPrice;
    }

    return { frames: lastYear, activeFrames };
  }
}
