import { ExtrinsicError } from '@argonprotocol/mainchain';
import {
  BotActivityType,
  type IBidReductionReason,
  type IBotActivity,
  type IBotActivityBidReceived,
  type ICohortBid,
  type IHistoryFile,
  JsonExt,
  Mining,
  MiningFrames,
} from '@argonprotocol/apps-core';
import type { Storage } from './Storage.ts';
import Queue from 'p-queue';
import { LRU } from 'tiny-lru';
import type { BlockWatch } from '@argonprotocol/apps-core/src/BlockWatch.ts';

export class History {
  public maxSeatsInPlay: number = 0;
  public maxSeatsReductionReason: IBidReductionReason | undefined;
  public lastProcessedBlockNumber: number = 0;
  public lastActivityTick: number = 0;

  private storage: Storage;
  private lastBids: Pick<ICohortBid, 'address' | 'fundingAddress' | 'bidMicrogons'>[] = [];

  private loggedAtTimestamp = new LRU<number>();
  private myAddresses: Set<string> = new Set();

  private queue = new Queue({ concurrency: 1, autoStart: true });
  private isShuttingDown = false;
  private readonly fundingRepairs = new Map<
    number,
    { pending?: Promise<void>; retryAfter: number; checkedBlocks: Set<number> }
  >();

  constructor(
    storage: Storage,
    private cohortStartingFrameId: number,
  ) {
    this.storage = storage;
  }

  public get recent(): Promise<IHistoryFile> {
    return new Promise(async (resolve, reject) => {
      const activities: IBotActivity[] = [];
      let lastModifiedAt: Date | undefined;
      try {
        const historyFile = await this.storage.historyFile(this.cohortStartingFrameId).get();
        lastModifiedAt = historyFile.lastModifiedAt;
        activities.push(...historyFile.activities.slice(-20));
        resolve({
          lastModifiedAt,
          activities,
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  public async getForFrame(frameId: number, blockWatch: BlockWatch): Promise<IHistoryFile> {
    await this.queue.onIdle();
    const history = await this.storage.historyFile(frameId).get();
    if (this.isShuttingDown) return history;

    const repair = this.fundingRepairs.get(frameId) ?? { retryAfter: 0, checkedBlocks: new Set<number>() };
    const finalizedBlock = blockWatch.finalizedBlockHeader?.blockNumber ?? 0;
    const missing = history.activities.filter(
      activity =>
        activity.type === BotActivityType.BidReceived &&
        activity.data.fundingAddress === undefined &&
        activity.blockNumber !== undefined &&
        activity.blockNumber > 0 &&
        activity.blockNumber <= finalizedBlock &&
        !repair.checkedBlocks.has(activity.data.bidPosition == null ? activity.blockNumber - 1 : activity.blockNumber),
    );
    if (!missing.length || repair.pending || Date.now() < repair.retryAfter) return history;

    this.fundingRepairs.set(frameId, repair);
    repair.pending = this.repairFundingAddresses(frameId, missing, blockWatch, repair.checkedBlocks)
      .catch(error => {
        repair.retryAfter = Date.now() + 60_000;
        console.warn('[History] Unable to recover recorded bid funding; retaining available history.', error);
      })
      .finally(() => {
        repair.pending = undefined;
      });
    return history;
  }

  public async getSubmittedBidCount(cohortActivationFrameId: number): Promise<number> {
    await this.queue.onIdle();
    const history = await this.storage.historyFile(cohortActivationFrameId).get();
    return Mining.summarizeBidHistory(history)?.submittedBidCount ?? 0;
  }

  public async getBidMaxima(frameId: number): Promise<Record<string, bigint>> {
    return (await this.storage.historyFile(frameId).get()).preparedBidMaxima ?? {};
  }

  public async saveBidMaxima(frameId: number, maxima: Record<string, bigint>): Promise<void> {
    const saved = await this.storage.historyFile(frameId).mutate(history => {
      Object.assign((history.preparedBidMaxima ??= {}), maxima);
    });
    if (!saved) throw new Error('Could not save mining bid maxima before submission');
  }

  public initCohort({
    cohortStartingFrameId,
    myAddresses,
    maxSeats = myAddresses.size,
  }: {
    cohortStartingFrameId: number;
    myAddresses: Set<string>;
    maxSeats?: number;
  }) {
    this.cohortStartingFrameId = cohortStartingFrameId;
    this.myAddresses = myAddresses;
    this.maxSeatsInPlay = maxSeats;
    this.maxSeatsReductionReason = undefined;
  }

  public handleStarting() {
    console.log('STARTING');
    this.appendActivities({
      tick: MiningFrames.calculateCurrentTickFromSystemTime(),
      type: BotActivityType.Starting,
      data: {},
    });
  }

  public handleDockersConfirmed() {
    console.log('DOCKERS CONFIRMED');
    this.appendActivities({
      tick: MiningFrames.calculateCurrentTickFromSystemTime(),
      type: BotActivityType.DockersConfirmed,
      data: {},
    });
  }

  public handleStartedSyncing() {
    console.log('STARTED SYNCING');
    this.appendActivities({
      tick: MiningFrames.calculateCurrentTickFromSystemTime(),
      type: BotActivityType.StartedSyncing,
      data: {},
    });
  }

  public handleFinishedSyncing() {
    console.log('FINISHED SYNCING');
    this.appendActivities({
      tick: MiningFrames.calculateCurrentTickFromSystemTime(),
      type: BotActivityType.FinishedSyncing,
      data: {},
    });
  }

  public handleReady() {
    console.log('READY');
    this.appendActivities({
      tick: MiningFrames.calculateCurrentTickFromSystemTime(),
      type: BotActivityType.Ready,
      data: {},
    });
  }

  public handleError(error: Error, frameId = this.cohortStartingFrameId) {
    console.log('ERROR', error);
    this.appendActivities({
      tick: MiningFrames.calculateCurrentTickFromSystemTime(),
      type: BotActivityType.Error,
      data: { name: error.name, message: error.message },
      frameId,
    });
  }

  public async handleShutdown() {
    this.isShuttingDown = true;
    console.log('SHUTDOWN');
    this.appendActivities({
      tick: MiningFrames.calculateCurrentTickFromSystemTime(),
      type: BotActivityType.Shutdown,
      data: {},
    });
    await this.queue.onIdle();
  }

  public handleBidsSubmitted(args: {
    kind?: 'maximum';
    tick: number;
    blockNumber: number;
    frameId: number;
    microgonsPerSeat: bigint;
    maxMicrogonsPerSeat?: bigint;
    txFeePlusTip: bigint;
    submittedCount: number;
  }) {
    const { tick, blockNumber, frameId, ...param } = args;
    console.log('BIDS SUBMITTED', { tick, blockNumber, param, frameId });
    this.appendActivities({
      tick,
      blockNumber,
      frameId,
      type: BotActivityType.BidsSubmitted,
      data: param,
    });
  }

  public handleBidsRejected(args: {
    kind?: 'maximum';
    tick: number;
    blockNumber: number;
    frameId: number;
    microgonsPerSeat: bigint;
    maxMicrogonsPerSeat?: bigint;
    rejectedCount: number;
    submittedCount: number;
    bidError?: ExtrinsicError;
  }) {
    const { tick, blockNumber, frameId, ...param } = args;
    console.log('BIDS REJECTED', { tick, blockNumber, param, frameId });
    this.appendActivities({
      tick,
      blockNumber,
      frameId,
      type: BotActivityType.BidsRejected,
      data: param,
    });
  }

  public handleSeatFluctuation(args: {
    tick: number;
    blockNumber: number;
    newMaxSeats: number;
    reason: IBidReductionReason | undefined;
    availableMicrogons: bigint;
    availableMicronots: bigint;
    frameId: number;
  }) {
    const { tick, blockNumber, newMaxSeats, reason, availableMicrogons, availableMicronots, frameId } = args;
    if (newMaxSeats < this.maxSeatsInPlay) {
      this.appendActivities({
        tick,
        blockNumber,
        frameId,
        type: BotActivityType.SeatReduction,
        data: {
          reason,
          maxSeatsInPlay: newMaxSeats,
          prevSeatsInPlay: this.maxSeatsInPlay,
          availableMicrogons,
          availableMicronots,
        },
      });
    } else if (newMaxSeats > this.maxSeatsInPlay) {
      this.appendActivities({
        tick,
        frameId,
        blockNumber,
        type: BotActivityType.SeatExpansion,
        data: {
          reason,
          maxSeatsInPlay: newMaxSeats,
          prevSeatsInPlay: this.maxSeatsInPlay,
          availableMicrogons,
          availableMicronots,
        },
      });
    }

    this.maxSeatsInPlay = newMaxSeats;
    this.maxSeatsReductionReason = reason;
  }

  public handleIncomingBids(args: {
    tick: number;
    blockNumber: number;
    frameId: number;
    nextEntrants: Pick<ICohortBid, 'address' | 'fundingAddress' | 'bidMicrogons'>[];
    isReloadingInitialState: boolean;
    seatGoalCount?: number;
  }) {
    const { tick, blockNumber, nextEntrants, frameId } = args;
    if (frameId === this.cohortStartingFrameId && args.seatGoalCount === 0) {
      this.maxSeatsInPlay = nextEntrants.filter(bid => this.myAddresses.has(bid.address)).length;
      this.maxSeatsReductionReason = undefined;
    }

    this.lastProcessedBlockNumber = Math.max(blockNumber, this.lastProcessedBlockNumber);
    const hasDiffs = JsonExt.stringify(nextEntrants) !== JsonExt.stringify(this.lastBids);
    if (hasDiffs) {
      if (args.isReloadingInitialState) {
        this.lastBids = nextEntrants;
        return;
      }
      console.log('INCOMING BIDS', { tick, blockNumber, bids: nextEntrants, frameId });
      for (const [i, { address, fundingAddress, bidMicrogons }] of nextEntrants.entries()) {
        const prevBidIndex = this.lastBids.findIndex(y => y.address === address);
        const entry: IBotActivityBidReceived = {
          bidderAddress: address,
          fundingAddress,
          microgonsPerSeat: bidMicrogons,
          bidPosition: i,
        };
        if (prevBidIndex !== -1) {
          const prevBidAmount = this.lastBids[prevBidIndex].bidMicrogons;
          if (prevBidAmount !== bidMicrogons) {
            entry.previousMicrogonsPerSeat = prevBidAmount;
          }
          if (prevBidAmount === bidMicrogons && prevBidIndex === i) {
            // no change
            continue;
          }
          entry.previousBidPosition = prevBidIndex;
        }
        this.appendActivities({
          tick,
          blockNumber,
          frameId,
          type: BotActivityType.BidReceived,
          data: entry,
        });
      }

      for (const [i, { address, fundingAddress, bidMicrogons }] of this.lastBids.entries()) {
        const nextBid = nextEntrants.some(y => y.address === address);
        if (!nextBid) {
          this.appendActivities({
            tick,
            blockNumber,
            frameId,
            type: BotActivityType.BidReceived,
            data: {
              bidderAddress: address,
              fundingAddress,
              microgonsPerSeat: bidMicrogons,
              bidPosition: null,
              previousBidPosition: i,
            },
          });
        }
      }
      this.lastBids = nextEntrants;
    }
  }

  private createId(tick: number): number {
    const timestamp = Date.now();
    let count = 0;
    if (!this.loggedAtTimestamp.get(timestamp)) {
      this.loggedAtTimestamp.set(timestamp, 1);
    } else {
      // prevent multiple activities getting the same ID if created in the same millisecond
      count = this.loggedAtTimestamp.get(timestamp)!;
      this.loggedAtTimestamp.set(timestamp, count + 1);
    }

    const countStr = count.toString().padStart(4, '0');
    return Number(`${tick}${countStr}`);
  }

  private async repairFundingAddresses(
    frameId: number,
    activities: IBotActivity[],
    blockWatch: BlockWatch,
    checkedBlocks: Set<number>,
  ): Promise<void> {
    const byBlock = new Map<number, IBotActivity[]>();
    for (const activity of activities) {
      if (activity.type !== BotActivityType.BidReceived || activity.blockNumber === undefined) continue;
      // A removed bid's funding belongs to the state before its removal.
      const blockNumber = activity.data.bidPosition == null ? activity.blockNumber - 1 : activity.blockNumber;
      const entries = byBlock.get(blockNumber) ?? [];
      entries.push(activity);
      byBlock.set(blockNumber, entries);
    }

    for (const [blockNumber, entries] of byBlock) {
      if (this.isShuttingDown) return;
      const bids = await blockWatch.withBackgroundArchiveRead(async () => {
        const header = await blockWatch.getHeader(blockNumber);
        const api = await blockWatch.getApi(header);
        return await api.query.miningSlot.bidsForNextSlotCohort();
      });
      if (this.isShuttingDown) return;

      const fundingByActivity = new Map<number, { activity: IBotActivity; fundingAddress: string }>();
      for (const activity of entries) {
        if (activity.type !== BotActivityType.BidReceived) continue;
        const bid = bids?.find(bid => bid.accountId === activity.data.bidderAddress);
        if (!bid || bid.bid !== activity.data.microgonsPerSeat) continue;
        fundingByActivity.set(activity.id, {
          activity,
          fundingAddress: bid.externalFundingAccount ?? bid.accountId,
        });
      }

      if (fundingByActivity.size) {
        let changed = false;
        const saved = await this.storage.historyFile(frameId).mutate(history => {
          // Merge into the latest file, after any live appends. Each block's verified identities publish together.
          for (const activity of history.activities) {
            const recovered = fundingByActivity.get(activity.id);
            if (
              activity.type !== BotActivityType.BidReceived ||
              activity.data.fundingAddress !== undefined ||
              !recovered ||
              recovered.activity.type !== BotActivityType.BidReceived ||
              recovered.activity.blockNumber !== activity.blockNumber ||
              recovered.activity.data.bidderAddress !== activity.data.bidderAddress
            ) {
              continue;
            }
            activity.data.fundingAddress = recovered.fundingAddress;
            changed = true;
          }
          return changed;
        });
        if (changed && !saved) throw new Error('Could not save recovered bid funding.');
      }
      // Finalized state cannot later reveal a different funder. Unverifiable records retain their address.
      checkedBlocks.add(blockNumber);
    }
  }

  private appendActivities(...activities: Omit<IBotActivity, 'id'>[]) {
    for (const activity of activities) {
      (activity as IBotActivity).id ??= this.createId(activity.tick);
      const frameId = ((activity as IBotActivity).frameId ??= this.cohortStartingFrameId);
      this.lastActivityTick = Math.max(this.lastActivityTick, activity.tick);
      void this.queue.add(() =>
        this.storage.historyFile(frameId).mutate(history => {
          history.activities.push(...(activities as IBotActivity[]));
        }),
      );
    }
  }
}
