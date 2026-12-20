import { Config } from './Config';
import { Db } from './Db';
import { BotStatus, BotSyncer } from './BotSyncer';
import { ensureOnlyOneInstance } from './Utils';
import {
  BotActivityType,
  createDeferred,
  type IBotActivity,
  type IBotActivityBidReceived,
  type IBotApiResponse,
  type IHistoryFile,
  type IBiddingRules,
  IBotState,
  Mining,
  type IMiningFrameDetail,
  type IMiningActivities,
  JsonExt,
  MiningFrames,
  raceWithTimeout,
} from '@argonprotocol/apps-core';
import mitt, { type Emitter } from 'mitt';
import Installer from './Installer';
import { SSH } from './SSH';
import { ServerAdmin, BiddingRulesUpgradeRequiredError } from './ServerAdmin';
import { BotWsClient } from './BotWsClient';
import { MiningSetupStatus } from '../interfaces/IConfig.ts';
import type { ServerApiClient } from './ServerApiClient.ts';
import type { BlockWatch } from '@argonprotocol/apps-core/src/BlockWatch.ts';
import type { MoveCapital } from './MoveCapital.ts';
import type { ICohortRecord } from '../interfaces/db/ICohortRecord.ts';

export type IBotEmitter = {
  'updated-mining-state': number;
  'updated-current-bids': number;
  /** Earliest earnings frame changed by a committed import. */
  'updated-cohort-history': number;
  'updated-mining-bids': Pick<ICohortRecord, 'id' | 'seatCountWon' | 'microgonsBidPerSeat' | 'transactionFeesTotal'>;
  'updated-server-state': void;
  'status-changed': BotStatus;
};

export const botEmitter: Emitter<IBotEmitter> = mitt<IBotEmitter>();

export class Bot {
  public syncProgress: number;
  public historicalDbProgress: number | null = null;
  public historicalDbError: string | null = null;
  public serverError: string | null = null;
  public state: IBotState | null;
  public miningActivities?: IMiningActivities;

  private readonly config: Config;
  private readonly dbPromise: Promise<Db>;

  private status: BotStatus | null;
  private botSyncer!: BotSyncer;
  private loadDeferred = createDeferred<void>(false);

  private blockWatch!: BlockWatch;
  private currentFrameDetailRequest?: {
    frameId: number;
    fundingAccountId: string;
    blockHash: string;
    promise: Promise<IMiningFrameDetail>;
  };
  private priceHistory?: { frameId: number; blockTimes: Map<number, Promise<Date>> };
  private serverConfigLoad?: Promise<void>;
  private biddingRulesSave?: Promise<void>;
  private biddingRulesSaveGeneration = 0;
  private stopCapitalNotices?: () => void;
  private moveCapital?: MoveCapital;
  private capitalNoticeInFlight?: Promise<void>;
  private lastCapitalNotice?: string;

  constructor(
    config: Config,
    dbPromise: Promise<Db>,
    private readonly serverApiClient: ServerApiClient,
  ) {
    ensureOnlyOneInstance(this.constructor);

    this.syncProgress = 0;
    this.state = null;
    this.status = null;

    this.config = config;
    this.dbPromise = dbPromise;
  }

  public async getClient(): Promise<BotWsClient> {
    await this.loadDeferred.promise;
    if (!this.serverApiClient.canAccessServer) throw new Error('Server access is unavailable');
    return this.botSyncer.getClient();
  }

  public async load(
    installer: Installer,
    mining: Mining,
    miningFrames: MiningFrames,
    moveCapital: MoveCapital,
  ): Promise<void> {
    if (this.loadDeferred.isSettled || this.loadDeferred.isRunning) {
      return this.loadDeferred.promise;
    }
    this.loadDeferred.setIsRunning(true);
    this.moveCapital = moveCapital;
    this.blockWatch = miningFrames.blockWatch;
    try {
      await this.config.isLoadedPromise;
      if (!this.serverApiClient.canAccessServer) {
        this.loadDeferred.resolve();
        return this.loadDeferred.promise;
      }
      const db = await this.dbPromise;
      this.botSyncer = new BotSyncer(this.config, db, installer, this.serverApiClient, mining, miningFrames, {
        onEvent: (type, payload) => botEmitter.emit(type, payload),
        setStatus: x => {
          if (this.status === x) return;
          this.status = x;
          console.log('BotSyncer status:', x);
          botEmitter.emit('status-changed', x);
        },
        setBotState: x => this.updateState(x),
        setMiningActivities: activities => this.applyMiningActivities(activities),
        setServerSyncProgress: x => (this.syncProgress = x * 0.9),
        setDbSyncProgress: x => {
          this.historicalDbProgress = x;
          this.syncProgress = 90 + x * 0.1;
        },
        setDbHistoryError: x => (this.historicalDbError = x),
        setServerError: x => (this.serverError = x),
      });

      await this.loadServerConfig().catch(err => {
        console.error('Error loading server config:', err);
      });
      await this.botSyncer.load();
      this.loadDeferred.resolve();
    } catch (err) {
      this.loadDeferred.reject(err);
    }
    return this.loadDeferred.promise;
  }

  public async refreshState(): Promise<void> {
    await this.loadDeferred.promise;
    if (!this.serverApiClient.canAccessServer) throw new Error('Server access is unavailable');
    await this.botSyncer.refresh();
  }

  public async readMiningBidSnapshot(cohortId: number): IBotApiResponse<'/bids'> {
    const bids = await raceWithTimeout(
      (async () => {
        const client = await this.getClient();
        return await client.fetch('/bids', cohortId - 1);
      })(),
      10_000,
      () => {
        throw new Error('Reconnect your mining server to retrieve these transaction details.');
      },
    );
    if (bids.cohortActivationFrameId !== cohortId || bids.cohortBiddingFrameId !== cohortId - 1)
      throw new Error('The mining server returned a different auction.');
    if (!bids.lastBlockNumber || bids.biddingFrameRewardTicksRemaining > 0)
      throw new Error('The mining server has not finished recording this auction.');
    const finalizedHeight = this.blockWatch.finalizedBlockHeader?.blockNumber ?? 0;
    if (bids.lastBlockNumber > finalizedHeight)
      throw new Error('Wait for the recorded mining auction to finalize, then retry.');
    if (Object.keys(bids.transactionFeesByBlock).some(number => Number(number) > finalizedHeight))
      throw new Error('Wait for the recorded mining bids to finalize, then retry.');
    return bids;
  }

  public updateState(state: IBotState): void {
    this.state = state;
    if (state.miningActivities) {
      this.applyMiningActivities(state.miningActivities);
      if (this.moveCapital && !this.stopCapitalNotices) {
        this.stopCapitalNotices = this.moveCapital.events.on('allocation-updated', () => {
          void this.notifyCapitalChange().catch(error => console.warn('[Mining capital] Notice will retry', error));
        });
      }
      void this.notifyCapitalChange().catch(error => console.warn('[Mining capital] Notice will retry', error));
    }
  }

  public async fetchMiningFrameDetail({
    frameId,
    fundingAccountId,
  }: {
    frameId: number;
    fundingAccountId: string;
  }): Promise<IMiningFrameDetail> {
    const client = await this.getClient();
    const detail = await client.fetch('/mining-frame', frameId);
    const state = this.state;
    const hasPublishedBids =
      this.isReady && state?.currentFrameId === frameId && state.currentAuctionSeatCount !== undefined;
    if (
      !hasPublishedBids &&
      this.blockWatch.bestBlockHeader?.frameId === frameId &&
      detail.winningBids.some(bid => bid.microgonsPerSeat === undefined || bid.fundedMaxMicrogonsPerSeat === undefined)
    ) {
      // Older bots omit maximums from /mining-frame. Complete the current fallback at one chain snapshot.
      return this.fetchCurrentMiningFrameDetail({ frameId, fundingAccountId });
    }
    return detail;
  }

  public async fetchCurrentMiningFrameDetail({
    frameId,
    fundingAccountId,
  }: {
    frameId: number;
    fundingAccountId: string;
  }): Promise<IMiningFrameDetail> {
    await this.blockWatch.start();
    const header = this.blockWatch.bestBlockHeader;
    if (header.frameId !== frameId) throw new Error('The auction frame has changed. Refresh its bid data.');
    const pending = this.currentFrameDetailRequest;
    if (
      pending?.frameId === frameId &&
      pending.fundingAccountId === fundingAccountId &&
      pending.blockHash === header.blockHash
    ) {
      return pending.promise;
    }

    const mining = new Mining(this.blockWatch.clients);
    const promise = mining
      .fetchCurrentFrameDetail({ frameId, fundingAccountId, blockHash: header.blockHash })
      .then(detail => {
        if (this.blockWatch.bestBlockHeader.frameId !== frameId) {
          throw new Error('The auction frame has changed. Refresh its bid data.');
        }
        return detail;
      });
    const request = { frameId, fundingAccountId, blockHash: header.blockHash, promise };
    this.currentFrameDetailRequest = request;
    try {
      return await promise;
    } finally {
      if (this.currentFrameDetailRequest === request) this.currentFrameDetailRequest = undefined;
    }
  }

  public async fetchBidPriceHistory(frameId: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const state = this.state;
    if (!this.isReady || state?.currentFrameId !== frameId || !state.botLastActiveBlockNumber) {
      throw new Error('Connect to your bidding bot to view recorded price history.');
    }

    // Capture the published bids before fetching history; newer activity cannot rewrite this snapshot.
    const snapshot = { ...state, winningBids: state.winningBids.map(bid => ({ ...bid })) };
    const client = await this.getClient();
    signal?.throwIfAborted();
    if (!client.connectDeferred.isResolved) throw new Error('Reconnect your bidding bot to update price history.');
    const history = await raceWithTimeout(client.fetch('/history', frameId + 1), 10_000, () => {
      throw new Error('Recorded prices could not be updated. Please try again.');
    });
    const result = Bot.summarizeBidPriceHistory({ history, snapshot });
    if (this.priceHistory?.frameId !== frameId) {
      this.priceHistory = { frameId, blockTimes: new Map() };
    }
    const { blockTimes } = this.priceHistory;
    const points: ((typeof result.points)[number] & { blockTime: Date })[] = [];
    for (let index = 0; index < result.points.length; index += 3) {
      signal?.throwIfAborted();
      const batch = await raceWithTimeout(
        Promise.all(
          result.points.slice(index, index + 3).map(async point => {
            let blockTime = blockTimes.get(point.blockNumber);
            if (!blockTime) {
              const isFinalized = point.blockNumber <= this.blockWatch.finalizedBlockHeader.blockNumber;
              blockTime = this.blockWatch.getBlockTime(point.blockNumber);
              blockTimes.set(point.blockNumber, blockTime);
              void blockTime.then(
                () => {
                  if (!isFinalized) blockTimes.delete(point.blockNumber);
                },
                () => blockTimes.delete(point.blockNumber),
              );
            }
            return { ...point, blockTime: await blockTime };
          }),
        ),
        10_000,
        () => {
          throw new Error('Block timestamps could not be updated. Please try again.');
        },
      );
      points.push(...batch);
    }
    return { points, hasGap: result.hasGap };
  }

  public dispose(): void {
    this.stopCapitalNotices?.();
    this.botSyncer?.dispose();
  }

  public async restart(): Promise<void> {
    const server = new ServerAdmin(await SSH.getOrCreateConnection(), this.config.serverDetails);
    this.botSyncer.isPaused = true;
    try {
      await server.stopBotDocker();
      await server.startBotDocker();
    } catch (error) {
      this.status = BotStatus.Broken;
      this.serverError = error instanceof Error ? error.message : 'Could not restart your bot. Please try again.';
      throw error;
    } finally {
      this.botSyncer.isPaused = false;
    }
  }

  public async loadServerConfig(): Promise<void> {
    if (this.config.miningSetupStatus !== MiningSetupStatus.Finished) return;
    if (this.serverConfigLoad) return this.serverConfigLoad;

    // Both editors wait for the same refresh, including after a close/reopen or transport retry.
    this.serverConfigLoad = (async () => {
      const server = new ServerAdmin(await SSH.getOrCreateConnection(), this.config.serverDetails);
      const { biddingRules, oldestFrameIdToSync, ethereumBeaconApiUrl, ethereumExecutionRpcUrl } =
        await server.downloadConfigState();

      if (biddingRules) this.config.biddingRules = biddingRules;
      if (oldestFrameIdToSync !== undefined) this.config.oldestFrameIdToSync = oldestFrameIdToSync;
      if (ethereumBeaconApiUrl !== undefined) this.config.ethereumBeaconApiUrl = ethereumBeaconApiUrl;
      if (ethereumExecutionRpcUrl !== undefined) this.config.ethereumExecutionRpcUrl = ethereumExecutionRpcUrl;

      if (biddingRules) {
        await this.config.saveBiddingRules();
        return;
      }
      await this.config.save();
    })();
    try {
      await this.serverConfigLoad;
    } finally {
      this.serverConfigLoad = undefined;
    }
  }

  public async saveAuctionBids({
    frameId,
    lowBid,
    highBid,
  }: {
    frameId: number;
    lowBid?: bigint;
    highBid?: bigint;
  }): Promise<void> {
    await this.serverConfigLoad;
    if (
      !this.isReady ||
      this.state?.currentFrameId !== frameId ||
      this.blockWatch.bestBlockHeader.frameId !== frameId
    ) {
      throw new Error('The auction frame has changed or your bot is unavailable. Reopen today’s bids and try again.');
    }
    if (!this.state.isBiddingOpen) throw new Error('Bidding has closed for this frame.');
    if (lowBid !== undefined && lowBid < 0n) throw new Error('Low bid cannot be negative.');
    if (highBid !== undefined && highBid < 0n) throw new Error('High bid cannot be negative.');
    if (lowBid !== undefined && highBid !== undefined && lowBid > highBid) {
      throw new Error('High bid cannot be below low bid.');
    }

    const rules = { ...this.config.biddingRules };
    if (lowBid === undefined) delete rules.lowBidOverride;
    else rules.lowBidOverride = { frameId, microgonsPerSeat: lowBid };
    if (highBid === undefined) delete rules.highBidOverride;
    else rules.highBidOverride = { frameId, microgonsPerSeat: highBid };

    await this.applyBiddingRules(rules, frameId);
  }

  public async resyncBiddingRules(): Promise<void> {
    await this.applyBiddingRules({ ...this.config.biddingRules }, this.state?.currentFrameId ?? 0);
  }

  public get isStarting(): boolean {
    return this.status === BotStatus.Starting;
  }

  public get isSyncing(): boolean {
    return this.status === BotStatus.ServerSyncing || this.status === BotStatus.DbSyncing;
  }

  public get isBroken(): boolean {
    return this.status === BotStatus.Broken;
  }

  public get isReady(): boolean {
    return this.status === BotStatus.Ready;
  }

  public static summarizeBidPriceHistory({
    history,
    snapshot,
  }: {
    history: IHistoryFile;
    snapshot: Pick<IBotState, 'currentFrameId' | 'botLastActiveBlockNumber' | 'winningBids'>;
  }) {
    const bids = new Map(snapshot.winningBids.map(bid => [bid.address, bid]));
    const points: {
      blockNumber: number;
      microgonsPerSeat: bigint;
      bidderAddress?: string;
      fundingAddress?: string;
      gapBefore?: boolean;
    }[] = [];
    if (snapshot.winningBids.some(bid => bid.microgonsPerSeat === undefined)) {
      return { points, hasGap: true };
    }
    const blocks = new Map<number, Extract<IBotActivity, { type: BotActivityType.BidReceived }>[]>();
    for (const activity of history.activities) {
      if (
        activity.type !== BotActivityType.BidReceived ||
        activity.frameId !== snapshot.currentFrameId + 1 ||
        !activity.blockNumber ||
        activity.blockNumber > snapshot.botLastActiveBlockNumber
      ) {
        continue;
      }
      const changes = blocks.get(activity.blockNumber) ?? [];
      changes.push(activity);
      blocks.set(activity.blockNumber, changes);
    }

    let hasGap = false;
    // Rewind from a complete winning-bid snapshot. Forward replay cannot know bids present before recording began.
    for (const [blockNumber, changes] of [...blocks].sort(([left], [right]) => right - left)) {
      const lowest = [...bids.values()].reduce<bigint | undefined>((minimum, bid) => {
        if (bid.microgonsPerSeat === undefined) return minimum;
        return minimum === undefined || bid.microgonsPerSeat < minimum ? bid.microgonsPerSeat : minimum;
      }, undefined);

      let highestBid: IBotActivityBidReceived | undefined;
      for (const { data } of changes.toReversed()) {
        if (data.bidPosition != null && (!highestBid || data.microgonsPerSeat >= highestBid.microgonsPerSeat)) {
          highestBid = data;
        }
        const bid = bids.get(data.bidderAddress);
        if (data.bidPosition == null) {
          if (bid) hasGap = true;
        } else if (bid?.microgonsPerSeat !== data.microgonsPerSeat || bid.bidPosition !== data.bidPosition) {
          hasGap = true;
        }
        if (hasGap) break;

        if (data.previousBidPosition == null) {
          bids.delete(data.bidderAddress);
        } else {
          bids.set(data.bidderAddress, {
            address: data.bidderAddress,
            bidPosition: data.previousBidPosition,
            microgonsPerSeat: data.previousMicrogonsPerSeat ?? data.microgonsPerSeat,
          });
        }
      }
      if (hasGap) break;
      if (lowest !== undefined) {
        points.push({
          blockNumber,
          microgonsPerSeat: lowest,
          bidderAddress: highestBid?.bidderAddress,
          fundingAddress: highestBid?.fundingAddress,
        });
      }
    }

    points.reverse();
    if (hasGap && points.length) points[0].gapBefore = true;
    return {
      points: points.filter(
        (point, index) => index === 0 || point.microgonsPerSeat !== points[index - 1].microgonsPerSeat,
      ),
      hasGap,
    };
  }

  public async requireMiningActivities(): Promise<IMiningActivities> {
    if (!this.miningActivities && !this.state?.miningActivities)
      throw new BiddingRulesUpgradeRequiredError(
        'Upgrade your mining server to save mining changes with activity feedback.',
      );
    const snapshot = await (await this.getClient()).fetch('/mining-activities');
    this.applyMiningActivities(snapshot);
    return this.miningActivities!;
  }

  public notifyCapitalChange(): Promise<void> {
    if (this.capitalNoticeInFlight) return this.capitalNoticeInFlight;
    const operation = (async () => {
      while (this.miningActivities) {
        const request = this.moveCapital?.getMiningCapitalRequest();
        if (!request) return;
        const fingerprint = JsonExt.stringify(request.notice);
        if (fingerprint === this.lastCapitalNotice) return;
        const client = await this.getClient();
        // Later legs may merge only into their own allocation. Restored older history cannot rebase over a newer one.
        const current = this.miningActivities.capital;
        if (current?.allocationId === request.notice.allocationId) request.expectedRevision = current.revision;
        const response = await client.fetch('/mining-capital-change', request);
        this.applyMiningActivities(response.activities);
        this.lastCapitalNotice = fingerprint;
        if (!response.accepted) return;
      }
    })().finally(() => {
      if (this.capitalNoticeInFlight === operation) this.capitalNoticeInFlight = undefined;
    });
    this.capitalNoticeInFlight = operation;
    return operation;
  }

  private applyMiningActivities(snapshot: IMiningActivities): void {
    if (snapshot.version !== 1)
      throw new BiddingRulesUpgradeRequiredError('Upgrade your mining server for mining activity support.');
    if (this.miningActivities && snapshot.revision < this.miningActivities.revision) return;
    const policyChanged = this.miningActivities?.biddingRulesRevision !== snapshot.biddingRulesRevision;
    this.miningActivities = snapshot;
    if (policyChanged && snapshot.biddingRules)
      this.config.biddingRules = JsonExt.parse<IBiddingRules>(JsonExt.stringify(snapshot.biddingRules));
  }

  private async applyBiddingRules(rules: IBiddingRules, frameId: number): Promise<void> {
    const generation = ++this.biddingRulesSaveGeneration;
    const precedingSave = this.biddingRulesSave;
    const save = (async () => {
      await precedingSave?.catch(() => undefined);
      if (generation !== this.biddingRulesSaveGeneration) return;
      await this.requireMiningActivities();
      const client = await this.getClient();
      while (generation === this.biddingRulesSaveGeneration) {
        if (frameId && this.blockWatch?.bestBlockHeader?.frameId !== frameId)
          throw new Error('The auction frame has changed. Reopen today’s bids and try again.');
        const response = await client.fetch('/mining-bidding-rules', {
          frameId,
          biddingRules: rules,
          expectedRevision: this.miningActivities!.biddingRulesRevision,
        });
        this.applyMiningActivities(response.activities);
        if (!response.accepted) continue;
        if (generation === this.biddingRulesSaveGeneration) {
          this.config.biddingRules = JsonExt.parse<IBiddingRules>(
            JsonExt.stringify(response.activities.biddingRules ?? rules),
          );
          await this.config
            .saveBiddingRules()
            .catch(error => console.warn('Unable to cache accepted bidding rules', error));
        }
        return;
      }
    })();
    this.biddingRulesSave = save;
    try {
      await save;
    } finally {
      if (this.biddingRulesSave === save) this.biddingRulesSave = undefined;
    }
  }
}
