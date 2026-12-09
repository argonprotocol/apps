import type { ArgonClient, ArgonCurrentQueryClient, ArgonQueryClient, MainchainClients } from './MainchainClients.js';
import { runtimeClient, type LiveQueryRecord } from '@argonprotocol/runtime-client';
import { bigIntAbs, bigIntMax, bigIntMin, bigNumberToBigInt, numericToAlpha } from './utils.js';
import type { IWinningBid } from './interfaces/index.js';
import { BotActivityType, type IHistoryFile } from './interfaces/IHistoryFile.js';
import type { IMiningIndex } from './Accountset.ts';
import { NetworkConfig } from './NetworkConfig.js';
import type { IMiningFrameDetail } from './interfaces/IMiningFrameDetail.ts';

const MAXIMUM_ARGONOT_PRORATA_PERCENT = 0.8;
const ARGONOTS_PERCENT_ADJUSTMENT_DAMPER = 1.2;
const MINIMUM_MINING_SEATS_PER_SLOT = 10;

export interface IMiningSeat {
  id: string;
  index: number;
  slotId: number;
  miner: IMiningSeatMiner | null;
  bid: IMiningSlotBid | null;
}

export interface IMiningSeatMiner {
  startingFrameId: number;
  address: string;
  fundingAddress?: string;
  isOurs: boolean;
  bidAmount: bigint;
  micronotsStaked?: bigint;
}

export interface IMiningSlotBid {
  startingFrameId: number;
  slotId: number;
  address: string;
  bidAmount: bigint;
  micronotsStaked?: bigint;
}

export interface IMiningSlot {
  slotId: number;
  seats: IMiningSeat[];
}

export interface IMiningCohortStats {
  startingFrameId: number;
  seatCount: number;
  bidCosts: bigint;
  micronotsStaked: bigint;
  blockRewards: {
    microgons: bigint;
    micronots: bigint;
  };
}

export interface IMiningAuctionSnapshot {
  frameId: number;
  blockNumber: number;
  seatCount: number;
  seatGoal: number;
  bidIncrement: bigint;
  minimumBid: bigint;
  micronotsPerSeat: bigint;
  availableMinerCount: number;
  paidBids: bigint[];
  fundedMicrogons: bigint;
  protectedMicrogons: bigint;
  rivalMaximums: bigint[];
  isBiddingOpen: boolean;
}

export class Mining {
  public get prunedClientOrArchivePromise(): Promise<ArgonClient> {
    return this.clients.prunedClientPromise ?? this.clients.archiveClientPromise;
  }

  constructor(public readonly clients: MainchainClients) {}

  public static projectAuctionSeats({
    auction,
    capital,
    maximumBid,
    minimumBid,
    estimatedTransactionFee,
    submittedMaximum = 0n,
  }: {
    auction: IMiningAuctionSnapshot;
    capital: { microgons: bigint; micronots: bigint };
    maximumBid: bigint;
    minimumBid: bigint;
    estimatedTransactionFee: bigint;
    submittedMaximum?: bigint;
  }): {
    estimatedSeats: number;
    affordableSeats: number;
    addSeatBid?: bigint;
    removeSeatBid?: bigint;
    fundingShortfall: { microgons: bigint; micronots: bigint };
  } {
    const { bidIncrement } = auction;
    const { openingPrices, estimate, fundingShortfallFor } = this.createAuctionProjection({
      auction,
      capital,
      estimatedTransactionFee,
    });

    const estimatedSeats = estimate(maximumBid);
    const fundingShortfall =
      estimatedSeats > 0 ? fundingShortfallFor(estimatedSeats, maximumBid) : { microgons: 0n, micronots: 0n };
    // Standing maxima share one wallet budget, including paid escrow. Do not sum rounded per-bid deficits.
    if (submittedMaximum > auction.fundedMicrogons) {
      fundingShortfall.microgons = bigIntMax(
        fundingShortfall.microgons,
        submittedMaximum - auction.fundedMicrogons + auction.protectedMicrogons - capital.microgons,
      );
    }
    // Automatic pricing uses the cheapest current auction cutoff.
    const lowBid = auction.minimumBid === 0n ? (openingPrices[0] ?? 0n) : auction.minimumBid;
    let affordableSeats = Math.min(estimatedSeats, estimate(lowBid));
    while (affordableSeats > 0) {
      const shortfall = fundingShortfallFor(affordableSeats, lowBid);
      if (shortfall.microgons === 0n && shortfall.micronots === 0n) break;
      affordableSeats -= 1;
    }
    if (!auction.isBiddingOpen) return { estimatedSeats, affordableSeats, fundingShortfall };
    const floor = ((minimumBid + bidIncrement - 1n) / bidIncrement) * bidIncrement;
    const candidates = new Set([floor, ...openingPrices, ...openingPrices.map(price => price - bidIncrement)]);
    let addSeatBid: bigint | undefined;
    let removeSeatBid: bigint | undefined;
    for (const bid of candidates) {
      if (bid < floor) continue;
      const seats = estimate(bid);
      if (
        seats > estimatedSeats &&
        (addSeatBid === undefined || bigIntAbs(bid - maximumBid) < bigIntAbs(addSeatBid - maximumBid))
      )
        addSeatBid = bid;
      if (
        seats < estimatedSeats &&
        (removeSeatBid === undefined || bigIntAbs(bid - maximumBid) < bigIntAbs(removeSeatBid - maximumBid))
      )
        removeSeatBid = bid;
    }
    return { estimatedSeats, affordableSeats, addSeatBid, removeSeatBid, fundingShortfall };
  }

  public static projectAuctionCapital({
    auction,
    maximumBid,
    estimatedTransactionFee,
    submittedMaximum = 0n,
    includeAllSeats = false,
  }: Omit<Parameters<typeof Mining.projectAuctionSeats>[0], 'capital' | 'minimumBid'> & {
    includeAllSeats?: boolean;
  }): {
    seatCount: number;
    microgons: bigint;
    micronots: bigint;
  }[] {
    const { maximumSeats, openingPrices, estimate, fundingShortfallFor } = this.createAuctionProjection({
      auction,
      capital: { microgons: 0n, micronots: 0n },
      estimatedTransactionFee,
    });
    const seatCountLimit = includeAllSeats ? maximumSeats : estimate(maximumBid);
    return Array.from({ length: seatCountLimit + 1 }, (_, seatCount) => {
      // Capital can be prepared for a higher cutoff without changing the submitted bid range.
      const fundedBid = includeAllSeats ? bigIntMax(maximumBid, openingPrices[seatCount - 1] ?? 0n) : maximumBid;
      const requirement = seatCount > 0 ? fundingShortfallFor(seatCount, fundedBid) : { microgons: 0n, micronots: 0n };
      if (seatCount > 0 && submittedMaximum > auction.fundedMicrogons) {
        requirement.microgons = bigIntMax(
          requirement.microgons,
          submittedMaximum - auction.fundedMicrogons + auction.protectedMicrogons,
        );
      }
      return { seatCount, ...requirement };
    });
  }

  public static async assertRangeBidding(client: ArgonCurrentQueryClient, frameId: number): Promise<void> {
    const constants = client.consts?.miningSlot;
    if (!constants || !('sharedBidBudgetVersion' in constants) || constants.sharedBidBudgetVersion !== 1) {
      throw new Error('Mining requires shared bid budgets. Upgrade the connected node before bidding.');
    }

    if (!('auctionRulesStartAt' in client.query.miningSlot)) {
      throw new Error('Mining requires a runtime with range bidding. Upgrade the connected node before bidding.');
    }

    const firstRangeFrame = await client.query.miningSlot.auctionRulesStartAt();
    if (firstRangeFrame === null) throw new Error('Mining auction activation is unavailable');
    if (frameId < firstRangeFrame) {
      throw new Error(`Range bidding activates at frame ${firstRangeFrame}. Wait until that auction before bidding.`);
    }
  }

  public static createBidTx(
    client: ArgonClient,
    options: {
      bidAmount: bigint;
      keys: Parameters<ArgonClient['tx']['miningSlot']['bid']>[1];
      address: string;
      frameId?: number;
      maxHash?: string;
    },
  ) {
    const { bidAmount, keys, address, frameId, maxHash } = options;
    return client.tx.miningSlot.bid(bidAmount, keys, address, frameId ?? null, maxHash ?? null);
  }

  public static async fetchAuctionFunding({
    client,
    bids,
    fundingAccountId,
  }: {
    client: ArgonCurrentQueryClient;
    bids: NonNullable<LiveQueryRecord<'miningSlot', 'bidsForNextSlotCohort'>>;
    fundingAccountId: string;
  }) {
    const standingBids = await client.query.miningSlot.standingBids.multi(bids.map(bid => bid.accountId));
    if (!standingBids) throw new Error('Standing mining bids are unavailable');

    const funders = [...new Set([fundingAccountId, ...bids.map(bid => bid.externalFundingAccount ?? bid.accountId)])];
    const accounts = await client.query.system.account.multi(funders);
    const walletBudgets = new Map<string, bigint>();
    const protectedBalances = new Map<string, bigint>();
    for (const [index, account] of accounts.entries()) {
      const spendable = this.availableBidBalance(account, client.consts.balances.existentialDeposit);
      walletBudgets.set(funders[index], spendable);
      // Publish the full reserve, including any portion a future top-up must supply.
      protectedBalances.set(
        funders[index],
        bigIntMax(
          account.data.frozen - account.data.reserved,
          account.providers <= 1 ? client.consts.balances.existentialDeposit : 0n,
          0n,
        ),
      );
    }

    const offers = bids.map((bid, index) => ({ bid, standing: standingBids[index] }));

    const increment = client.consts.miningSlot.bidIncrements;
    const maxima = new Map<string, { maxMicrogons: bigint; fundedMaxMicrogons: bigint }>();

    for (const { bid } of offers) {
      const funder = bid.externalFundingAccount ?? bid.accountId;
      walletBudgets.set(funder, walletBudgets.get(funder)! + bid.bid);
    }

    for (const { bid, standing } of offers) {
      const funder = bid.externalFundingAccount ?? bid.accountId;
      const maxMicrogons = standing?.max ?? bid.bid;
      const funded = bigIntMin(maxMicrogons, walletBudgets.get(funder)!);
      maxima.set(bid.accountId, { maxMicrogons, fundedMaxMicrogons: funded - (funded % increment) });
    }

    const walletDemand = funders.map(fundingAddress => ({
      fundingAddress,
      maxima: Mining.calculateWalletBidDemand({
        bids: offers
          .filter(({ bid }) => (bid.externalFundingAccount ?? bid.accountId) === fundingAddress)
          .map(({ bid, standing }) => ({
            bid: bigIntMax(bid.bid, standing?.bid ?? bid.bid),
            max: standing?.max ?? bid.bid,
          })),
        balance: walletBudgets.get(fundingAddress)!,
        increment,
      }),
    }));
    return { maxima, walletDemand, protectedBalances, fundingAccount: accounts[0] };
  }

  public static calculateWalletBidDemand({
    bids,
    balance,
    increment,
  }: {
    bids: readonly Pick<NonNullable<LiveQueryRecord<'miningSlot', 'standingBids'>>, 'bid' | 'max'>[];
    balance: bigint;
    increment: bigint;
  }): bigint[] {
    const byMaximum = [...bids].sort((a, b) => (a.max === b.max ? 0 : a.max > b.max ? -1 : 1));
    const active: bigint[] = [];
    const limits: bigint[] = [];
    let next = 0;
    while (next < byMaximum.length) {
      const maximum = byMaximum[next].max;
      while (next < byMaximum.length && byMaximum[next].max === maximum) {
        const floor = byMaximum[next].bid;
        const position = active.findIndex(value => value > floor);
        active.splice(position < 0 ? active.length : position, 0, floor);
        next += 1;
      }
      const sums = [0n];
      let leveled = 0;
      for (const [index, floor] of active.entries()) {
        const total = sums[index] + floor;
        if (total > balance) break;
        sums.push(total);
        if (leveled === index) leveled += 1;
        let price = (balance - (total - sums[leveled])) / BigInt(leveled);
        while (price < active[leveled - 1]) {
          leveled -= 1;
          price = (balance - (total - sums[leveled])) / BigInt(leveled);
        }
        price = bigIntMin(price, maximum);
        price -= price % increment;
        limits[index] = bigIntMax(limits[index] ?? 0n, price);
      }
    }
    return limits;
  }

  public static availableBidBalance(account: LiveQueryRecord<'system', 'account'>, existentialDeposit: bigint): bigint {
    let untouchable = bigIntMax(account.data.frozen - account.data.reserved, 0n);
    if (account.data.free > 0n && account.providers === 1) {
      untouchable = bigIntMax(untouchable, existentialDeposit);
    }

    return bigIntMax(account.data.free - untouchable, 0n);
  }

  public async getRecentSeatSummaries(
    api?: ArgonQueryClient,
  ): Promise<{ biddingFrameId: number; seats: number; lowestWinningBid: bigint; highestWinningBid: bigint }[]> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const bidsPerFrame = (await client.query.miningSlot.minersByCohort.entries()) ?? [];

    const summaries = [];
    for (const [frameIdRaw, cohortData] of bidsPerFrame) {
      const bids = cohortData.map(x => x.bid);
      const lowestWinningBid = bigIntMin(...bids);
      const highestWinningBid = bigIntMax(...bids);
      summaries.push({
        biddingFrameId: Number(frameIdRaw.args[0]) - 1,
        seats: cohortData.length,
        lowestWinningBid,
        highestWinningBid,
      });
    }

    return summaries.sort((a, b) => b.biddingFrameId - a.biddingFrameId);
  }

  public async fetchAggregateBlockRewards(api?: ArgonQueryClient): Promise<{
    microgons: bigint;
    micronots: bigint;
  }> {
    const cohorts = await this.fetchProjectedCohortStats(api);
    return cohorts.reduce(
      (rewards, cohort) => {
        rewards.microgons += cohort.blockRewards.microgons;
        rewards.micronots += cohort.blockRewards.micronots;
        return rewards;
      },
      { microgons: 0n, micronots: 0n },
    );
  }

  public async fetchLastFrameBlockRewards(api?: ArgonQueryClient): Promise<{
    microgons: bigint;
    micronots: bigint;
  }> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const blockRewards = (await client.query.blockRewards.blockRewardsByCohort()) ?? [];
    const nextCohortId = Number(blockRewards.at(-1)?.[0] ?? 1);
    const currentCohortId = nextCohortId - 1;

    const currentTick = await this.fetchCurrentTick(api);
    const ticksBetweenFrames = NetworkConfig.rewardTicksPerFrame;
    const ticksElapsedThisFrame = ticksBetweenFrames - (await this.fetchFrameRewardTicksRemaining(api));

    const rewards = { microgons: 0n, micronots: 0n };
    if (!blockRewards.length) return rewards;

    const [cohortId, blockReward] = blockRewards.at(-1)!;
    const fullRotationsSinceCohortStart = currentCohortId - Number(cohortId);
    const ticksSinceCohortStart = fullRotationsSinceCohortStart * ticksBetweenFrames + ticksElapsedThisFrame;
    const startingTick = currentTick - ticksSinceCohortStart;
    const endingTick = startingTick + NetworkConfig.ticksPerCohort;
    const microgonsMinedInCohort = (blockReward * BigInt(NetworkConfig.ticksPerCohort)) / 10n;
    const micronotsMinedInCohort =
      (await this.minimumMicronotsMinedDuringTickRange(startingTick, endingTick, api)) / 10n;
    rewards.microgons += microgonsMinedInCohort;
    rewards.micronots += micronotsMinedInCohort;

    return rewards;
  }

  public async fetchPreviousDayWinningBidAmounts(api?: ArgonQueryClient): Promise<bigint[]> {
    const startingFrameId = (await this.fetchNextFrameId(api)) - 1;
    let frameIdToCheck = startingFrameId;
    while (true) {
      // We must loop backwards until we find a frame with winning bids
      if (frameIdToCheck < startingFrameId - 10 || frameIdToCheck <= 0) {
        // We've checked the last 10 frames and found no winning bids, so we're done
        return [];
      }
      const winningBids = await this.fetchWinningBidAmountsForFrame(frameIdToCheck, api);
      if (winningBids.length > 0) {
        return winningBids;
      }
      frameIdToCheck--;
    }
  }

  public async fetchFrameRewardTicksRemaining(api?: ArgonQueryClient): Promise<number> {
    const client = api ?? (await this.clients.prunedClientOrArchivePromise);
    return (await client.query.miningSlot.frameRewardTicksRemaining()) ?? 0;
  }

  public async fetchTickAtStartOfNextCohort(api?: ArgonQueryClient): Promise<number> {
    const currentTick = await this.fetchCurrentTick(api);
    const remainingFrameTicks = await this.fetchFrameRewardTicksRemaining(api);
    return currentTick + remainingFrameTicks;
  }

  public async fetchTickAtStartOfAuctionClosing(api?: ArgonQueryClient): Promise<number> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const tickAtStartOfNextCohort = await this.fetchTickAtStartOfNextCohort(api);
    const miningConfig = await client.query.miningSlot.miningConfig();
    const ticksBeforeBidEndForVrfClose =
      'ticksBeforeBidEndForVrfClose' in miningConfig
        ? miningConfig.ticksBeforeBidEndForVrfClose
        : miningConfig.blocksBeforeBidEndForVrfClose;
    return tickAtStartOfNextCohort - (ticksBeforeBidEndForVrfClose ?? 0);
  }

  public async fetchCurrentMiningSeats(managedByAccount: string): Promise<IMiningSlot[]> {
    const client = await this.clients.prunedClientOrArchivePromise;
    return await Mining.fetchMiningSeats(managedByAccount, client);
  }

  public static async fetchMiningSeats(
    managedByAccount: string,
    api: ArgonQueryClient,
    auction?: {
      bids: NonNullable<LiveQueryRecord<'miningSlot', 'bidsForNextSlotCohort'>>;
      nextCohortSize: number;
      nextFrameId: number;
    },
  ): Promise<IMiningSlot[]> {
    const [cohorts, bidsForNextSlotCohort, nextCohortSize, nextFrameId] = await Promise.all([
      api.query.miningSlot.minersByCohort.entries(),
      auction?.bids ?? api.query.miningSlot.bidsForNextSlotCohort(),
      auction?.nextCohortSize ?? api.query.miningSlot.nextCohortSize(),
      auction?.nextFrameId ?? api.query.miningSlot.nextFrameId(),
    ]);
    if (!cohorts || !bidsForNextSlotCohort || nextCohortSize === null || nextFrameId === null) return [];

    const totalSlotCount = 10;
    const nextAuctionSlotId = nextFrameId % totalSlotCount;
    const bidsBySlotId = new Map<number, IMiningSlotBid[]>();
    for (const bid of bidsForNextSlotCohort) {
      const startingFrameId = 'startingFrameId' in bid ? bid.startingFrameId : bid.cohortFrameId;
      const slotId = startingFrameId % totalSlotCount;
      const bids = bidsBySlotId.get(slotId) ?? [];
      bids.push({
        startingFrameId,
        slotId,
        address: bid.accountId,
        bidAmount: bid.bid,
        micronotsStaked: bid.argonots,
      });
      bidsBySlotId.set(slotId, bids);
    }

    const slots: IMiningSlot[] = [];
    const processedSlotIds = new Set<number>();
    for (const [key, cohort] of cohorts) {
      const startingFrameId = key.args[0];
      const slotId = startingFrameId % totalSlotCount;
      processedSlotIds.add(slotId);
      const seats: IMiningSeat[] = [];
      for (const [index, member] of cohort.entries()) {
        const address = member.accountId;
        const fundingAddress = member.externalFundingAccount ?? address;
        const isOurs = member.externalFundingAccount === managedByAccount;
        const bidAmount = member.bid;
        const micronotsStaked = member.argonots;
        const id = `${numericToAlpha(slotId)}${index + 1}`;
        seats.push({
          id,
          index,
          slotId,
          miner: { startingFrameId, address, fundingAddress, isOurs, bidAmount, micronotsStaked },
          bid: null,
        });
      }

      const bids = bidsBySlotId.get(slotId) ?? [];
      const alignedSeats: IMiningSeat[] = [];
      const nextAuctionSeatCount = slotId === nextAuctionSlotId ? nextCohortSize : 0;
      const totalSeats = Math.max(nextAuctionSeatCount, seats.length, bids.length);
      for (let i = 0; i < totalSeats; i += 1) {
        const existingSeat = seats[i];
        alignedSeats.push({
          id: existingSeat?.id ?? `${numericToAlpha(slotId)}${i + 1}`,
          index: existingSeat?.index ?? i,
          slotId,
          miner: existingSeat?.miner ?? null,
          bid: bids[i] ?? null,
        });
      }

      alignedSeats.sort((a, b) => a.index - b.index);

      slots.push({ slotId, seats: alignedSeats });
    }

    for (let slotId = 0; slotId < totalSlotCount; slotId += 1) {
      if (processedSlotIds.has(slotId)) continue;
      const bids = bidsBySlotId.get(slotId) ?? [];
      const nextAuctionSeatCount = slotId === nextAuctionSlotId ? nextCohortSize : 0;
      slots.push({
        slotId,
        seats: Array.from({ length: Math.max(nextAuctionSeatCount, bids.length) }, (_, index) => ({
          id: `${numericToAlpha(slotId)}${index + 1}`,
          index,
          slotId,
          miner: null,
          bid: bids[index] ?? null,
        })),
      });
    }

    slots.sort((a, b) => Number(a.slotId) - Number(b.slotId));
    return normalizeMiningSeatSlots(slots, nextAuctionSlotId);
  }

  public static summarizeBidHistory(history: IHistoryFile | undefined, networkBidCount?: number) {
    if (!history?.activities.length) {
      // An empty network auction proves zero accepted bids, but not zero rejected attempts.
      if (networkBidCount === 0) return { acceptedBidCount: 0 };
      return;
    }

    let submittedBidCount = 0;
    let acceptedBidCount = 0;
    let maximumMicrogons: bigint | undefined;
    for (const activity of history.activities) {
      if (activity.type !== BotActivityType.BidsSubmitted && activity.type !== BotActivityType.BidsRejected) continue;
      submittedBidCount += activity.data.submittedCount;
      let acceptedCount = activity.data.submittedCount;
      if (activity.type === BotActivityType.BidsRejected) acceptedCount -= activity.data.rejectedCount;
      if (acceptedCount <= 0) continue;

      acceptedBidCount += acceptedCount;
      const amount = activity.data.maxMicrogonsPerSeat ?? activity.data.microgonsPerSeat;
      if (maximumMicrogons === undefined || amount > maximumMicrogons) maximumMicrogons = amount;
    }
    return { submittedBidCount, acceptedBidCount, maximumMicrogons };
  }

  public static async fetchWinningBids(
    api: ArgonQueryClient,
  ): Promise<(IWinningBid & { micronotsStakedPerSeat: bigint })[]> {
    const nextCohort = await api.query.miningSlot.bidsForNextSlotCohort();
    return Mining.toWinningBids(nextCohort ?? []);
  }

  public async fetchCurrentFrameDetail({
    frameId,
    fundingAccountId,
    blockHash,
    winningBids,
  }: {
    frameId: number;
    fundingAccountId: string;
    blockHash: string;
    winningBids?: IMiningFrameDetail['winningBids'];
  }): Promise<IMiningFrameDetail> {
    const client = await this.prunedClientOrArchivePromise;
    const api = runtimeClient(await client.at(blockHash));
    const [nextFrameId, nextCohortSize, bids, bidCounts, tick, remainingTicks, miningConfig] = await api.queryMulti([
      api.query.miningSlot.nextFrameId,
      api.query.miningSlot.nextCohortSize,
      api.query.miningSlot.bidsForNextSlotCohort,
      api.query.miningSlot.historicalBidsPerSlot,
      api.query.ticks.currentTick,
      api.query.miningSlot.frameRewardTicksRemaining,
      api.query.miningSlot.miningConfig,
    ]);
    if (nextFrameId !== frameId + 1) {
      throw new Error('The auction frame has changed. Refresh to load its current bid range.');
    }
    if (!bids || nextCohortSize === null) throw new Error('Mining auction data is unavailable. Refresh to try again.');
    const [slots, funding] = await Promise.all([
      Mining.fetchMiningSeats(fundingAccountId, api, { bids, nextCohortSize, nextFrameId }),
      !winningBids && bids.length ? Mining.fetchAuctionFunding({ client: api, bids, fundingAccountId }) : undefined,
    ]);
    if (!winningBids) {
      winningBids = Mining.toWinningBids(bids);
      if (funding) {
        const { maxima } = funding;
        winningBids = winningBids.map(bid => ({
          ...bid,
          maxMicrogonsPerSeat: maxima.get(bid.address)!.maxMicrogons,
          fundedMaxMicrogonsPerSeat: maxima.get(bid.address)!.fundedMaxMicrogons,
        }));
      }
    }

    return {
      frameId,
      totalBidCount: bidCounts[0]?.bidsCount ?? 0,
      auctionSeatCount: nextCohortSize,
      expectedAuctionCloseTick: tick + remainingTicks - miningConfig.ticksBeforeBidEndForVrfClose,
      winningBids,
      slots,
    };
  }

  public static async fetchMiningFundingAccount(
    address: string,
    api: ArgonCurrentQueryClient,
  ): Promise<string | undefined> {
    const pendingBid = await api.query.miningSlot.pendingBids(address);
    if (pendingBid) return pendingBid.funding;

    const bids = await api.query.miningSlot.bidsForNextSlotCohort();
    const bid = bids?.find(bid => bid.accountId === address);
    if (bid) return bid.externalFundingAccount ?? address;

    const index = await api.query.miningSlot.accountIndexLookup(address);
    if (!index) return;
    const [frameId, seatIndex] = index;
    const cohort = await api.query.miningSlot.minersByCohort(frameId);
    const seat = cohort?.[seatIndex];
    if (seat?.accountId === address) return seat.externalFundingAccount ?? address;
  }

  public static async fetchMiningSeatsForAccount(
    managedByAccount: string,
    api: ArgonQueryClient,
  ): Promise<{ [address: string]: { seat: IMiningIndex; isLastDay: boolean } }> {
    const addressToMiningIndex: { [address: string]: { seat: IMiningIndex; isLastDay: boolean } } = {};
    const cohorts = await api.query.miningSlot.minersByCohort.entries();
    const nextFrameId = await api.query.miningSlot.nextFrameId();
    if (!cohorts || nextFrameId === null) return addressToMiningIndex;

    for (const [key, cohort] of cohorts) {
      const frameId = key.args[0];
      for (const [index, member] of cohort.entries()) {
        if (member.externalFundingAccount !== managedByAccount) continue;
        const address = member.accountId;
        addressToMiningIndex[address] = {
          seat: {
            startingFrameId: frameId,
            index,
            bidAmount: member.bid,
          },
          isLastDay: nextFrameId - frameId === 10,
        };
      }
    }
    return addressToMiningIndex;
  }

  public async fetchWinningBidAmountsForFrame(frameId: number, api?: ArgonQueryClient): Promise<bigint[]> {
    if (frameId < 1) return [];
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const winningBids = await client.query.miningSlot.minersByCohort(frameId);
    return winningBids?.map(bid => bid.bid) ?? [];
  }

  public async onCohortChange(options: {
    onBiddingStart?: (cohortStartingFrameId: number) => Promise<void>;
    onBiddingEnd?: (cohortStartingFrameId: number) => Promise<void>;
  }): Promise<{ unsubscribe: () => void }> {
    const { onBiddingStart, onBiddingEnd } = options;
    const client = await this.clients.prunedClientOrArchivePromise;
    let openCohortStartingFrameId = 0;
    const unsubscribe = await client.queryMulti(
      [client.query.miningSlot.isNextSlotBiddingOpen, client.query.miningSlot.nextFrameId],
      ([isBiddingOpen, nextFrameId]) => {
        if (isBiddingOpen) {
          if (openCohortStartingFrameId !== 0) {
            void onBiddingEnd?.(openCohortStartingFrameId);
          }
          openCohortStartingFrameId = nextFrameId;
          void onBiddingStart?.(nextFrameId);
        } else {
          void onBiddingEnd?.(nextFrameId);
          openCohortStartingFrameId = 0;
        }
      },
    );
    return { unsubscribe };
  }

  public async fetchNextFrameId(api?: ArgonQueryClient): Promise<number> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const nextFrameId = await client.query.miningSlot.nextFrameId();
    if (nextFrameId === null) throw new Error('Mining frame storage is unavailable');
    return nextFrameId;
  }

  public async fetchCurrentTick(api?: ArgonQueryClient): Promise<number> {
    const client = api ?? (await this.clients.prunedClientOrArchivePromise);
    return client.query.ticks.currentTick();
  }

  public async getNextEpochMaxMiners(api?: ArgonQueryClient): Promise<number> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const nextFrameId = await this.fetchNextFrameId(api);
    const nextCohortSize = await this.fetchNextCohortSize(api);
    const scheduledChanges = await client.query.miningSlot.scheduledCohortSizeChangeByFrame();
    const scheduledChangesByFrame: { [frameId: number]: number } = {};
    for (const [rawFrameId, newCohortSize] of Object.entries(scheduledChanges ?? {})) {
      const frameId = Number(rawFrameId);
      scheduledChangesByFrame[frameId] = newCohortSize;
    }
    let maxMiners = 0;
    let nextSize = nextCohortSize;
    for (let i = nextFrameId; i < nextFrameId + 10; i++) {
      if (scheduledChangesByFrame[i]) {
        nextSize = scheduledChangesByFrame[i];
      }
      maxMiners += nextSize;
    }
    return maxMiners;
  }

  public async fetchNextCohortSize(api?: ArgonQueryClient): Promise<number> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const nextCohortSize = await client.query.miningSlot.nextCohortSize();
    if (nextCohortSize === null) throw new Error('Mining cohort storage is unavailable');
    return nextCohortSize;
  }

  public async fetchActiveMinersCount(api?: ArgonQueryClient): Promise<number> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    return (await client.query.miningSlot.activeMinersCount()) ?? 0;
  }

  public async fetchAggregateBidCosts(api?: ArgonQueryClient): Promise<bigint> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const bidsPerFrame = (await client.query.miningSlot.minersByCohort.entries()) ?? [];

    let aggregateBidCosts = 0n;
    for (const [_, cohortData] of bidsPerFrame) {
      aggregateBidCosts += cohortData.reduce((acc, bid) => acc + bid.bid, 0n);
    }

    return aggregateBidCosts;
  }

  public async fetchAggregateMicronotsStaked(api?: ArgonQueryClient): Promise<bigint> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const minersByCohort = (await client.query.miningSlot.minersByCohort.entries()) ?? [];

    return minersByCohort.reduce((total, [_, cohort]) => {
      return total + cohort.reduce((cohortTotal, miner) => cohortTotal + miner.argonots, 0n);
    }, 0n);
  }

  public async fetchLastFramesBidCosts(api?: ArgonQueryClient): Promise<bigint> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const bidsPerFrame = (await client.query.miningSlot.minersByCohort.entries()) ?? [];

    let calculatedBidCosts = 0n;
    let calculatedFrameId = 0;
    for (const [frameIdRaw, cohortData] of bidsPerFrame) {
      const frameId = Number(frameIdRaw.args[0]);
      if (frameId < calculatedFrameId) continue;
      calculatedFrameId = frameId;
      calculatedBidCosts = cohortData.reduce((acc, bid) => acc + bid.bid, 0n);
    }

    return calculatedBidCosts;
  }

  public async fetchCurrentMicronotsForBid(api?: ArgonQueryClient): Promise<bigint> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    return (await client.query.miningSlot.argonotsPerMiningSeat()) ?? 0n;
  }

  public async fetchMaximumMicronotsForBid(api?: ArgonQueryClient): Promise<bigint> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const ownershipCirculation = await client.query.ownership.totalIssuance();
    const currentMaxMiners = await this.getNextEpochMaxMiners(api);
    const baseOwnershipTokens = ownershipCirculation / BigInt(currentMaxMiners);
    const maxValue = Math.ceil(MAXIMUM_ARGONOT_PRORATA_PERCENT * Number(baseOwnershipTokens));

    return BigInt(maxValue);
  }

  public async fetchMaximumMicronotsForEndOfEpochBid(api?: ArgonQueryClient): Promise<bigint> {
    const currentMicronots = await this.fetchCurrentMicronotsForBid(api);

    const adjustmentFactorNumerator = BigInt(ARGONOTS_PERCENT_ADJUSTMENT_DAMPER * 100);
    const adjustmentFactorDenominator = 100n;
    const compoundedNumerator = adjustmentFactorNumerator ** 10n;
    const compoundedDenominator = adjustmentFactorDenominator ** 10n;
    const adjustedMicronots = (currentMicronots * compoundedNumerator) / compoundedDenominator;

    const maximumPossible = await this.fetchMaximumMicronotsForBid(api);
    const maximumMicronots = Math.min(Number(adjustedMicronots), Number(maximumPossible));

    return BigInt(maximumMicronots);
  }

  public async fetchMicrogonsMinedPerBlockDuringNextCohort(api?: ArgonQueryClient): Promise<bigint> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    return this.fetchMicrogonsPerBlockForMiner(client);
  }

  public async fetchMicrogonsPerBlockForMiner(api: ArgonQueryClient, frameId?: number): Promise<bigint> {
    frameId ??= await this.fetchNextFrameId(api);
    if (frameId <= 1) {
      return this.getMiningRewardCut(api.consts.blockRewards.startingArgonsPerBlock, api);
    }
    const microgonsPerBlockByCohort = (await api.query.blockRewards.blockRewardsByCohort()) ?? [];
    for (const [cohortFrameActivationId, blockReward] of microgonsPerBlockByCohort) {
      if (Number(cohortFrameActivationId) === frameId) {
        return this.getMiningRewardCut(blockReward, api);
      }
    }
    throw new Error(`No block reward found for cohort starting at frame ID ${frameId}`);
  }

  public async getMiningRewardCut(microgons: bigint, api?: ArgonQueryClient): Promise<bigint> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const minerPercent = client.consts.blockRewards.minerPayoutPercent;
    return bigNumberToBigInt(minerPercent.times(microgons));
  }

  public async minimumMicronotsMinedDuringTickRange(
    tickStart: number,
    tickEnd: number,
    api?: ArgonQueryClient,
  ): Promise<bigint> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const { halvingBeginTicks, halvingTicks, incrementalGrowth, startingOwnershipTokensPerBlock } =
      client.consts.blockRewards;
    const [incrementAmount, incrementTicks, finalReward] = incrementalGrowth;
    const genesisTick = BigInt(NetworkConfig.get().genesisTick);
    const halvingStart = BigInt(halvingBeginTicks);
    const halvingInterval = BigInt(halvingTicks);
    const endingTick = BigInt(tickEnd);
    let totalRewards = 0n;

    // The runtime changes the per-block amount at elapsed-tick boundaries, independently
    // of mining frame rotation. Sum each constant-rate span and round the miner cut per block.
    for (let tick = BigInt(tickStart); tick < endingTick; ) {
      const elapsedTicks = tick - genesisTick;
      let rewardsPerBlock: bigint;
      let ticksUntilChange: bigint;
      if (elapsedTicks < halvingStart) {
        rewardsPerBlock = startingOwnershipTokensPerBlock + (elapsedTicks / incrementTicks) * incrementAmount;
        ticksUntilChange = bigIntMin(halvingStart - elapsedTicks, incrementTicks - (elapsedTicks % incrementTicks));
      } else {
        const ticksAfterHalving = elapsedTicks - halvingStart;
        const halvings = ticksAfterHalving / halvingInterval;
        rewardsPerBlock = finalReward / (halvings + 1n);
        ticksUntilChange = halvingInterval - (ticksAfterHalving % halvingInterval);
      }
      const nextTick = bigIntMin(endingTick, tick + ticksUntilChange);
      totalRewards += (await this.getMiningRewardCut(rewardsPerBlock, client)) * (nextTick - tick);
      tick = nextTick;
    }
    return totalRewards;
  }

  public async fetchProjectedCohortStats(api?: ArgonQueryClient): Promise<IMiningCohortStats[]> {
    const client = api ?? (await this.prunedClientOrArchivePromise);
    const [blockRewardsResult, minersByCohortResult, activeMiners] = await Promise.all([
      client.query.blockRewards.blockRewardsByCohort(),
      client.query.miningSlot.minersByCohort.entries(),
      this.fetchActiveMinersCount(client),
    ]);
    const blockRewards = blockRewardsResult ?? [];
    const minersByCohort = minersByCohortResult ?? [];
    const nextCohortId = Number(blockRewards.at(-1)?.[0] ?? 1);
    const currentCohortId = nextCohortId - 1;

    if (activeMiners === 0) return [];

    const currentTick = await this.fetchCurrentTick(client);
    const ticksBetweenFrames = NetworkConfig.rewardTicksPerFrame;
    const ticksElapsedThisFrame = ticksBetweenFrames - (await this.fetchFrameRewardTicksRemaining(client));
    const blockRewardsByCohort = new Map(blockRewards.map(([cohortId, reward]) => [Number(cohortId), reward]));

    const cohorts: IMiningCohortStats[] = [];
    for (const [cohortIdRaw, cohort] of minersByCohort) {
      if (cohort.length === 0) continue;

      const cohortId = Number(cohortIdRaw.args[0]);
      const blockReward = blockRewardsByCohort.get(cohortId);
      const blockRewards = { microgons: 0n, micronots: 0n };
      if (blockReward) {
        const fullRotationsSinceCohortStart = currentCohortId - cohortId;
        const ticksSinceCohortStart = fullRotationsSinceCohortStart * ticksBetweenFrames + ticksElapsedThisFrame;
        const startingTick = currentTick - ticksSinceCohortStart;
        const endingTick = startingTick + NetworkConfig.ticksPerCohort;
        const seatCount = BigInt(cohort.length);
        const scheduledMicrogons = await this.getMiningRewardCut(
          blockReward * BigInt(NetworkConfig.ticksPerCohort),
          client,
        );
        const scheduledMicronots = await this.minimumMicronotsMinedDuringTickRange(startingTick, endingTick, client);

        blockRewards.microgons = (scheduledMicrogons * seatCount) / BigInt(activeMiners);
        blockRewards.micronots = (scheduledMicronots * seatCount) / BigInt(activeMiners);
      }

      cohorts.push({
        startingFrameId: cohortId,
        seatCount: cohort.length,
        bidCosts: cohort.reduce((total, miner) => total + miner.bid, 0n),
        micronotsStaked: cohort.reduce((total, miner) => total + miner.argonots, 0n),
        blockRewards,
      });
    }

    return cohorts;
  }

  private static createAuctionProjection({
    auction,
    capital,
    estimatedTransactionFee,
  }: Pick<Parameters<typeof Mining.projectAuctionSeats>[0], 'auction' | 'capital' | 'estimatedTransactionFee'>) {
    const { bidIncrement, paidBids, rivalMaximums } = auction;
    const availableMiners = auction.availableMinerCount;
    const maximumSeats = Math.min(auction.seatCount, auction.seatGoal, paidBids.length + availableMiners);
    const rivals = [...rivalMaximums].sort((a, b) => (a === b ? 0 : a > b ? -1 : 1));
    const clearingPrices = Array.from({ length: maximumSeats }, (_, index) => {
      const rival = rivals[auction.seatCount - index - 1];
      const price = rival === undefined ? 0n : rival + bidIncrement;
      return ((price + bidIncrement - 1n) / bidIncrement) * bidIncrement;
    });
    const openingFloor = ((auction.minimumBid + bidIncrement - 1n) / bidIncrement) * bidIncrement;
    const openingPrices = clearingPrices.map(price => bigIntMax(openingFloor, price));

    const estimate = (bid: bigint): number => {
      for (let seats = maximumSeats; seats > 0; seats -= 1) {
        const price = openingPrices[seats - 1];
        const existingSeats = paidBids.filter(paid => bigIntMax(paid, bid) >= price).length;
        const newSeats = bid >= price ? availableMiners : 0;
        if (existingSeats + newSeats >= seats) return seats;
      }
      return 0;
    };

    const fundingShortfallFor = (seats: number, bid: bigint) => {
      const openingPrice = openingPrices[seats - 1];
      const clearingPrice = clearingPrices[seats - 1];
      const existingCosts = paidBids
        .filter(paid => bigIntMax(paid, bid) >= clearingPrice)
        .map(paid => ({
          paid,
          price: bigIntMax(paid, clearingPrice, openingFloor),
          fee: paid < openingFloor ? estimatedTransactionFee : 0n,
        }));
      const minimumNewSeats = Math.max(0, seats - existingCosts.length);
      const shortfallFor = (newSeats: number) => {
        const retained = seats - newSeats;
        const preservesOtherBids = newSeats === 0 && openingFloor > 0n;
        // Admissions also budget retained seats at the opening price; the custom floor applies to both.
        const retainedPrice = newSeats > 0 ? openingPrice : clearingPrice;
        const retainedBids = [...existingCosts]
          .sort((a, b) => {
            const first = bigIntMax(a.price, retainedPrice) + a.fee - (preservesOtherBids ? a.paid : 0n);
            const second = bigIntMax(b.price, retainedPrice) + b.fee - (preservesOtherBids ? b.paid : 0n);
            return first === second ? 0 : first < second ? -1 : 1;
          })
          .slice(0, retained);
        const fees = BigInt(newSeats) * estimatedTransactionFee + retainedBids.reduce((sum, bid) => sum + bid.fee, 0n);
        const retainedCost = retainedBids.reduce((sum, bid) => sum + bigIntMax(bid.price, retainedPrice), 0n);
        const needed = BigInt(newSeats) * openingPrice + retainedCost + fees;
        // Raising paid seats does not refund the escrow of other standing bids.
        const fundedMicrogons = preservesOtherBids
          ? retainedBids.reduce((sum, bid) => sum + bid.paid, 0n)
          : auction.fundedMicrogons;
        const requiredSpendable = bigIntMax(needed - fundedMicrogons, fees, 0n);
        return {
          microgons:
            requiredSpendable > 0n
              ? bigIntMax(requiredSpendable + auction.protectedMicrogons - capital.microgons, 0n)
              : 0n,
          micronots: bigIntMax(BigInt(newSeats) * auction.micronotsPerSeat - capital.micronots, 0n),
        };
      };
      let fundingShortfall = shortfallFor(minimumNewSeats);
      if (bid >= openingPrice) {
        for (let newSeats = minimumNewSeats + 1; newSeats <= Math.min(seats, availableMiners); newSeats += 1) {
          const shortfall = shortfallFor(newSeats);
          if (
            shortfall.microgons < fundingShortfall.microgons ||
            (shortfall.microgons === fundingShortfall.microgons && shortfall.micronots < fundingShortfall.micronots)
          )
            fundingShortfall = shortfall;
        }
      }
      return fundingShortfall;
    };

    return { maximumSeats, openingPrices, estimate, fundingShortfallFor };
  }

  private static toWinningBids(
    bids: readonly Pick<
      NonNullable<LiveQueryRecord<'miningSlot', 'bidsForNextSlotCohort'>>[number],
      'accountId' | 'externalFundingAccount' | 'bid' | 'argonots' | 'bidAtTick'
    >[],
  ): IMiningFrameDetail['winningBids'] {
    return bids.map((bid, bidPosition) => ({
      address: bid.accountId,
      fundingAddress: bid.externalFundingAccount ?? bid.accountId,
      bidPosition,
      lastBidAtTick: bid.bidAtTick,
      microgonsPerSeat: bid.bid,
      micronotsStakedPerSeat: bid.argonots,
    }));
  }
}

export function normalizeMiningSeatSlots(slots: IMiningSlot[], auctionSlotId: number): IMiningSlot[] {
  let changed = false;
  const normalized = slots.map(slot => {
    let seatCount = Math.max(MINIMUM_MINING_SEATS_PER_SLOT, slot.seats.length);
    if (slot.slotId !== auctionSlotId) {
      seatCount = MINIMUM_MINING_SEATS_PER_SLOT;
      for (let index = slot.seats.length - 1; index >= 0; index -= 1) {
        if (slot.seats[index].miner || slot.seats[index].bid) {
          seatCount = Math.max(MINIMUM_MINING_SEATS_PER_SLOT, index + 1);
          break;
        }
      }
    }

    if (seatCount === slot.seats.length) return slot;

    changed = true;

    return {
      ...slot,
      seats: Array.from(
        { length: seatCount },
        (_, index) =>
          slot.seats[index] ?? {
            id: `${numericToAlpha(slot.slotId)}${index + 1}`,
            index,
            slotId: slot.slotId,
            miner: null,
            bid: null,
          },
      ),
    };
  });

  return changed ? normalized : slots;
}
