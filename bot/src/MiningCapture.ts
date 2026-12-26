import {
  AccountMiners,
  type Accountset,
  type ArgonApi,
  Currency,
  findRuntimeModuleError,
  groupEventsByExtrinsic,
  type IBlock,
  type IBlockEarningsSummary,
  type IBotStateFile,
  type IMiningIndex,
  type ISubaccountMiner,
  type IWinningBid,
  MainchainClients,
  Mining,
  MiningFrames,
} from '@argonprotocol/apps-core';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';
import type {
  BlockWatch,
  IBlockHeaderInfo,
  RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core/src/BlockWatch.ts';
import type { Storage } from './Storage.ts';

/** Captures mining facts for one block; BlockSync owns replay order and checkpoints. */
export class MiningCapture {
  private accountMiners!: AccountMiners;
  private readonly mining: Mining;
  private readonly currency: Currency;
  private lastExchangeRateDate?: Date;
  private lastExchangeRateFrameId?: number;

  constructor(
    private readonly accountset: Accountset,
    private readonly storage: Storage,
    mainchainClients: MainchainClients,
    private readonly miningFrames: MiningFrames,
  ) {
    this.mining = new Mining(mainchainClients);
    this.currency = new Currency(mainchainClients);
  }

  public async restore(api: ArgonApi): Promise<void> {
    let miners: (ISubaccountMiner & { seat: IMiningIndex })[];
    // Recovery can begin before runtime 125, when seats were indexed individually.
    const indexedMiners =
      api.query?.miningSlot && 'activeMinersByIndex' in api.query.miningSlot
        ? await api.query.miningSlot.activeMinersByIndex.entries()
        : null;
    if (indexedMiners) {
      const nextCohortId = await api.query.miningSlot.nextCohortId();
      miners = [];
      for (const [key, member] of indexedMiners) {
        if (!member || member.externalFundingAccount !== this.accountset.fundingAccountId) continue;
        const subAccount = this.accountset.subAccountsByAddress[member.accountId];
        if (!subAccount) continue;
        const frameId = member.cohortFrameId ?? Number(member.cohortId);
        miners.push({
          address: member.accountId,
          subaccountIndex: subAccount.index ?? -1,
          seat: { startingFrameId: frameId, index: key.args[0], bidAmount: member.bid ?? 0n },
          isLastDay: nextCohortId !== null && nextCohortId - frameId === 10,
        });
      }
    } else {
      miners = (await this.accountset.loadRegisteredMiners(api)).filter(
        (miner): miner is ISubaccountMiner & { seat: IMiningIndex } => miner.seat !== undefined,
      );
    }
    this.accountMiners = new AccountMiners(this.accountset, miners);
  }

  public rewindAfter(checkpoint: Pick<IBlockHeaderInfo, 'blockNumber' | 'frameId' | 'tick'>): void {
    const { blockNumber, frameId, tick } = checkpoint;
    const checkpointFrameId = frameId ?? this.miningFrames.getForTick(tick);
    // Transition rewards and fees belong to the previous frame. Older finalized frames are untouched.
    const firstAffectedFrame = Math.max(0, checkpointFrameId - 1);

    this.storage.transaction(() => {
      for (const frameId of this.storage.earnings.frameIds()) {
        if (frameId < firstAffectedFrame) continue;
        const earnings = this.storage.earnings.getFrame(frameId);
        this.storage.earnings.removeBlocksAfter(frameId, blockNumber);
        if (earnings.lastBlockNumber > blockNumber) {
          if (earnings.firstBlockNumber > blockNumber) {
            earnings.firstBlockNumber = 0;
            earnings.lastBlockNumber = 0;
            this.storage.earnings.clearRates(frameId);
          } else {
            earnings.lastBlockNumber = blockNumber;
          }
        }
        this.storage.earnings.saveFrame({ ...earnings, lastModifiedAt: new Date() });
      }

      for (const auction of this.storage.auctions.keys()) {
        const { cohortBiddingFrameId: biddingFrameId, cohortActivationFrameId: activationFrameId } = auction;
        if (biddingFrameId < firstAffectedFrame) continue;
        const bids = this.storage.auctions.getAuction(biddingFrameId, activationFrameId);
        this.storage.auctions.removeFeesAfter(biddingFrameId, activationFrameId, blockNumber);
        if (bids.lastBlockNumber > blockNumber) {
          const frame = this.storage.frames.getDetail(biddingFrameId);
          frame.winningBids = [];
          frame.slots = [];
          frame.totalBidCount = 0;
          if ((frame.auctionCloseTick ?? 0) > tick) delete frame.auctionCloseTick;
          this.storage.frames.saveDetail(frame);

          // A zero completion marker keeps this auction unavailable until replay replaces it.
          bids.lastBlockNumber = 0;
          bids.seatCountWon = 0;
          bids.microgonsBidTotal = 0n;
          bids.argonotPriceAtBid = 0n;
          bids.micronotsStakedPerSeat = 0n;
          bids.microgonsToBeMinedPerBlock = 0n;
          bids.allMinersCount = 0;
        }
        this.storage.auctions.save({ ...bids, lastModifiedAt: new Date() });
      }
    });
  }

  public async processBlock(
    block: IBlock,
    blockEvents: Pick<Awaited<ReturnType<BlockWatch['getEventsWithSpec']>>, 'api' | 'events'>,
    saveCheckpoint?: (state: Pick<IBotStateFile, 'hasMiningBids' | 'hasMiningSeats'>) => void,
  ): Promise<Pick<IBotStateFile, 'hasMiningBids' | 'hasMiningSeats'>> {
    const { api, events } = blockEvents;
    const writes: (() => void)[] = [];
    const blockNumber = block.number;
    const cohortEarningsAtFrameId = await this.accountMiners.onBlock(
      block,
      events.map(x => x.event),
    );
    const tick = block.tick;
    const tickDate = MiningFrames.getTickDate(tick);
    const currentFrameId = block.frameId ?? this.miningFrames.getForTick(tick);
    const isFrameChange = block.isNewFrame ?? this.miningFrames.isFirstFrameTick(tick);
    await this.miningFrames.waitForFrameId(currentFrameId);

    // The previous miners earn the rewards for the frame transition.
    const earningsFrameId = Math.max(0, isFrameChange ? currentFrameId - 1 : currentFrameId);
    let microgonExchangeRateTo = events.some(
      ({ event, phase }) =>
        phase.type === 'Finalization' && event.section === 'miningSlot' && event.method === 'NewMiners',
    )
      ? await this.currency.fetchMainchainRates(api, { updateOffchainRates: false })
      : undefined;

    const { hasMiningBids, hasMiningSeats } = await this.syncBidding(
      api,
      currentFrameId,
      earningsFrameId,
      block,
      events,
      writes,
      microgonExchangeRateTo?.ARGNOT,
    );
    const frame = this.storage.earnings.getFrame(earningsFrameId);
    const replayingStoredBlock = frame.lastBlockNumber >= blockNumber;
    frame.frameFirstTick = this.miningFrames.getTickStart(earningsFrameId);
    frame.frameRewardTicksRemaining = this.miningFrames.getFrameRewardTicksRemaining(earningsFrameId);
    frame.firstBlockNumber ||= blockNumber;
    frame.lastBlockNumber = blockNumber;
    frame.lastModifiedAt = new Date();

    const secondsSinceLastExchangeRate = this.lastExchangeRateDate
      ? (Date.now() - this.lastExchangeRateDate.getTime()) / 1000
      : Infinity;
    const checkedExchangeRateThisHour = secondsSinceLastExchangeRate < 3600;
    const checkedExchangeRateThisFrame = this.lastExchangeRateFrameId === earningsFrameId;
    const sampleExchangeRate = !replayingStoredBlock && (!checkedExchangeRateThisFrame || !checkedExchangeRateThisHour);
    if (sampleExchangeRate) microgonExchangeRateTo ??= await this.currency.fetchMainchainRates(api);

    const cohortEarnings = Object.entries(cohortEarningsAtFrameId);
    const authoredEarnings = cohortEarnings.find(([, earnings]) => earnings.argonsMined || earnings.argonotsMined);
    const miningEarnings = authoredEarnings ?? cohortEarnings[0];
    let blockEarnings: IBlockEarningsSummary | undefined;
    if (miningEarnings) {
      // Block rewards belong to the author; mint payouts belong to all of our active seats.
      const microgonsMintedByCohort: Record<number, bigint> = {};
      let microgonsMinted = 0n;
      for (const [cohortId, earnings] of cohortEarnings) {
        if (!earnings.argonsMinted) continue;
        microgonsMintedByCohort[Number(cohortId)] = earnings.argonsMinted;
        microgonsMinted += earnings.argonsMinted;
      }
      blockEarnings = {
        blockHash: block.hash,
        authorCohortActivationFrameId: Number(miningEarnings[0]),
        authorAddress: block.author,
        blockMinedAt: tickDate.toString(),
        microgonFeesCollected: authoredEarnings ? ((await api.query.blockRewards.blockFees()) ?? 0n) : 0n,
        micronotsMined: miningEarnings[1].argonotsMined,
        microgonsMined: miningEarnings[1].argonsMined,
        microgonsMinted,
        microgonsMintedByCohort,
      };
    }

    let sampledExchangeRateFrameId: number | undefined;
    this.storage.transaction(() => {
      for (const write of writes) write();
      this.storage.earnings.saveFrame(frame);
      this.storage.earnings.saveBlock(earningsFrameId, blockNumber, blockEarnings);
      if (sampleExchangeRate && microgonExchangeRateTo) {
        this.storage.earnings.appendRate(earningsFrameId, {
          microgonToUsd: microgonExchangeRateTo.USD,
          microgonToBtc: microgonExchangeRateTo.BTC,
          microgonToArgonot: microgonExchangeRateTo.ARGNOT,
        });
        sampledExchangeRateFrameId = earningsFrameId;
      }
      if (isFrameChange) {
        // Transition rewards went to the prior frame; initialize the new frame for later blocks.
        const nextFrame = this.storage.earnings.getFrame(currentFrameId);
        nextFrame.frameRewardTicksRemaining = this.miningFrames.getFrameRewardTicksRemaining(currentFrameId);
        nextFrame.frameFirstTick = this.miningFrames.getTickStart(currentFrameId);
        nextFrame.firstBlockNumber ||= blockNumber;
        nextFrame.lastBlockNumber = blockNumber;
        nextFrame.lastModifiedAt = new Date();
        this.storage.earnings.saveFrame(nextFrame);
        if (microgonExchangeRateTo && this.storage.earnings.get(currentFrameId).microgonToArgonot.length === 0) {
          this.storage.earnings.appendRate(currentFrameId, {
            microgonToUsd: microgonExchangeRateTo.USD,
            microgonToBtc: microgonExchangeRateTo.BTC,
            microgonToArgonot: microgonExchangeRateTo.ARGNOT,
          });
          sampledExchangeRateFrameId = currentFrameId;
        }
      }
      saveCheckpoint?.({ hasMiningBids, hasMiningSeats });
    });
    if (sampledExchangeRateFrameId !== undefined) {
      this.lastExchangeRateDate = new Date();
      this.lastExchangeRateFrameId = sampledExchangeRateFrameId;
    }

    return { hasMiningBids, hasMiningSeats };
  }

  private async syncBidding(
    api: ArgonApi,
    currentFrameId: number,
    biddingFrameId: number,
    block: IBlock,
    events: readonly RuntimeSystemEventRecord[],
    writes: (() => void)[],
    argonotPriceAtBid?: bigint,
  ): Promise<{ hasMiningBids: boolean; hasMiningSeats: boolean }> {
    const blockNumber = block.number;

    let biddingTransactionFees = 0n;
    let hasMiningBids = false;
    let hasMiningSeats = false;

    for (const { extrinsicIndex, extrinsicEvents } of groupEventsByExtrinsic(events)) {
      if (extrinsicIndex === undefined) continue;
      for (const event of extrinsicEvents) {
        biddingTransactionFees += this.extractOwnPaidTransactionFee(api, event, extrinsicEvents);
      }
    }

    for (const { event, phase } of events) {
      if (
        event.section === 'miningSlot' &&
        (event.method === 'SlotBidderAdded' || event.method === 'BidCommitted') &&
        this.accountset.subAccountsByAddress[event.data.accountId]
      ) {
        hasMiningBids = true;
      }

      if (event.section === 'miningSlot' && event.method === 'MiningBidsClosed') {
        let activationFrameId = event.data.frameId ?? event.data.cohortFrameId;
        if (activationFrameId === undefined && event.data.cohortId !== undefined) {
          activationFrameId = Number(event.data.cohortId);
        }
        if (activationFrameId === undefined) continue;
        const biddingFrameId = activationFrameId - 1;

        const historicalBidsPerSlot = await api.query.miningSlot.historicalBidsPerSlot();
        const latestHistoricalBidStats = historicalBidsPerSlot[0];

        writes.push(() => {
          const x = this.storage.frames.getDetail(biddingFrameId);
          x.auctionCloseTick = block.tick;
          x.totalBidCount = latestHistoricalBidStats?.bidsCount ?? x.totalBidCount;
          this.storage.frames.saveDetail(x);
        });
      }

      if (phase.type === 'Finalization' && event.section === 'miningSlot' && event.method === 'NewMiners') {
        let activationFrameIdOfNewCohort = event.data.frameId ?? event.data.cohortFrameId;
        if (activationFrameIdOfNewCohort === undefined && event.data.cohortId !== undefined) {
          activationFrameIdOfNewCohort = Number(event.data.cohortId);
        }
        if (activationFrameIdOfNewCohort === undefined) continue;

        console.log(
          `[BlockSync] New miners event for frame #${activationFrameIdOfNewCohort} (${event.data.newMiners.length} miners added).`,
        );
        const { newMiners } = event.data;
        const biddingFrameIdOfNewCohort = activationFrameIdOfNewCohort - 1;
        const historicalBidsPerSlot = await api.query.miningSlot.historicalBidsPerSlot();
        const latestClosedBidStats = historicalBidsPerSlot[1];
        const activeMiners = await api.query.miningSlot.activeMinersCount();
        const auction = this.storage.auctions.getAuction(biddingFrameIdOfNewCohort, activationFrameIdOfNewCohort);
        argonotPriceAtBid ??= await this.currency
          .fetchMainchainRates(api, { updateOffchainRates: false })
          .then(rates => rates.ARGNOT);
        const winningBids: (IWinningBid & { micronotsStakedPerSeat: bigint })[] = [];
        auction.seatCountWon = 0;
        auction.microgonsBidTotal = 0n;
        auction.argonotPriceAtBid = argonotPriceAtBid;
        auction.biddingFrameRewardTicksRemaining = 0;
        auction.lastBlockNumber = blockNumber;
        auction.allMinersCount = activeMiners;

        if (auction.microgonsToBeMinedPerBlock === 0n) {
          auction.microgonsToBeMinedPerBlock = await this.mining.fetchMicrogonsPerBlockForMiner(
            api,
            activationFrameIdOfNewCohort,
          );
        }

        let bidPosition = 0;
        let ourMicronotsStaked = 0n;
        for (const miner of newMiners) {
          if (!('bid' in miner)) continue;
          const address = miner.accountId;
          const microgonsPerSeat = miner.bid;
          const lastBidAtTick = 'bidAtTick' in miner ? miner.bidAtTick : undefined;
          const ourSubAccount = this.accountset.subAccountsByAddress[address];
          if (ourSubAccount) {
            hasMiningSeats = true;
            auction.seatCountWon += 1;
            auction.microgonsBidTotal += microgonsPerSeat;
            ourMicronotsStaked += miner.argonots;
          }
          winningBids.push({
            address,
            fundingAddress: 'externalFundingAccount' in miner ? (miner.externalFundingAccount ?? address) : undefined,
            subAccountIndex: ourSubAccount?.index,
            lastBidAtTick,
            bidPosition,
            microgonsPerSeat,
            micronotsStakedPerSeat: miner.argonots,
          });
          bidPosition++;
        }
        auction.micronotsStakedPerSeat = auction.seatCountWon ? ourMicronotsStaked / BigInt(auction.seatCountWon) : 0n;
        auction.lastModifiedAt = new Date();
        writes.push(() => this.storage.auctions.save(auction));
        // The completed auction's winner list belongs to mining-frame history.
        writes.push(() => {
          const x = this.storage.frames.getDetail(biddingFrameIdOfNewCohort);
          x.auctionCloseTick ??= block.tick;
          x.totalBidCount = latestClosedBidStats?.bidsCount ?? x.totalBidCount;
          for (const bid of winningBids) {
            bid.fundingAddress ??= x.winningBids.find(previous => previous.address === bid.address)?.fundingAddress;
          }
          x.winningBids = winningBids;
          this.storage.frames.saveDetail(x);
        });
      }
    }

    // Closed cohorts get their totals from NewMiners; sample live cohort terms only at the current frame.
    if (currentFrameId >= this.miningFrames.currentFrameId) {
      const currentCohortActivationFrameId = currentFrameId + 1;
      const auction = this.storage.auctions.getAuction(currentFrameId, currentCohortActivationFrameId);
      if (auction.micronotsStakedPerSeat === 0n) {
        auction.micronotsStakedPerSeat = await (api.query.miningSlot.argonotsPerMiningSeat() ?? Promise.resolve(0n));
      }
      if (auction.microgonsToBeMinedPerBlock === 0n) {
        auction.microgonsToBeMinedPerBlock = await this.mining.fetchMicrogonsPerBlockForMiner(
          api,
          currentCohortActivationFrameId,
        );
      }
      auction.biddingFrameRewardTicksRemaining = this.miningFrames.getFrameRewardTicksRemaining(currentFrameId);
      auction.lastBlockNumber = blockNumber;
      auction.lastModifiedAt = new Date();
      writes.push(() => this.storage.auctions.save(auction));
    }

    // A replay replaces or removes this block's fee without rewriting the auction's earlier fees.
    writes.push(() => {
      const auction = this.storage.auctions.getAuction(biddingFrameId, biddingFrameId + 1);
      this.storage.auctions.save({ ...auction, lastModifiedAt: new Date() });
      this.storage.auctions.saveFee(biddingFrameId, biddingFrameId + 1, blockNumber, biddingTransactionFees);
    });
    return { hasMiningBids, hasMiningSeats };
  }

  private extractOwnPaidTransactionFee(
    api: ArgonApi,
    event: HistoricalEvent,
    extrinsicEvents: readonly HistoricalEvent[],
  ): bigint {
    if (event.section !== 'transactionPayment' || event.method !== 'TransactionFeePaid') return 0n;

    const { who: feePayer, actualFee } = event.data;
    if (feePayer !== this.accountset.fundingAccountId && feePayer !== this.accountset.txSigner.address) {
      return 0n;
    }
    const isMiningTx = extrinsicEvents.some(event => {
      let dispatchError;
      if (event.section === 'utility' && event.method === 'BatchInterrupted') {
        dispatchError = event.data.error;
      }
      if (event.section === 'system' && event.method === 'ExtrinsicFailed') {
        dispatchError = event.data.dispatchError;
      }
      const decoded = dispatchError ? findRuntimeModuleError(api, dispatchError) : undefined;
      if (decoded?.section === 'miningSlot') return true;
      if (
        event.section === 'miningSlot' &&
        (event.method === 'SlotBidderAdded' || event.method === 'BidCommitted' || event.method === 'BidRevealed')
      ) {
        return true;
      }
    });
    return isMiningTx ? actualFee : 0n;
  }
}
