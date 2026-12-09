import { MINING_BID_PROXY_FEE_FLOAT, type Accountset } from './Accountset.js';
import type { ArgonCurrentQueryClient } from './MainchainClients.js';
import type { IBlockHeaderInfo } from './BlockWatch.js';
import { Mining, type IMiningAuctionSnapshot } from './Mining.js';
import { bigIntMax, bigIntMin } from './utils.js';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { hexToU8a, u8aToHex } from '@argonprotocol/mainchain';
import { TransactionEvents } from './TransactionEvents.js';
import type { IBotState } from './interfaces/IBotStateFile.js';
import { TxSubmitter } from './TxSubmitter.js';
import type { IMiningBidTransaction } from './interfaces/IMiningActivities.js';
import {
  CohortBidderBase,
  type ICohortBid,
  type ICohortBiddingOptions,
  type ICohortBidAttempt,
  type ICohortBidCapacity,
  type IBidReductionReason,
} from './CohortBidderBase.js';

type RangeBid = ICohortBid & { maxMicrogons: bigint; fundedMaxMicrogons: bigint };
type RangeBidPlan =
  | { kind: 'maximum'; bids: RangeBid[]; maxBid: bigint }
  | { kind: 'opening' | 'increase'; bid: NonNullable<CohortBidderBase['nextBid']>; maxBid: bigint };
type BidPlanOutcome = {
  plan?: RangeBidPlan;
  reason?: IBidReductionReason;
  availableBalance: bigint;
  plannedSeatCount: number;
};
type RangeMaximumUpdateAttempt = Omit<Extract<ICohortBidAttempt, { kind: 'maximum' }>, 'bids'> & { bids: RangeBid[] };

export class RangeCohortBidder extends CohortBidderBase<ICohortBiddingOptions, RangeBid> {
  public auctionSnapshot?: IMiningAuctionSnapshot;
  public submittedBidRange?: IBotState['submittedBidRange'];

  private revealAttempt?: Pick<ICohortBidAttempt, 'txResult' | 'tip' | 'inclusion'> & {
    commitments: Awaited<ReturnType<Accountset['pendingMiningBids']>>;
  };
  private maximumUpdateAttempt?: RangeMaximumUpdateAttempt;
  private lastReportedCapacity?: ICohortBidCapacity;
  private bidMaxima: Record<string, bigint> = {};
  private biddingOptionsRefresh?: Promise<void>;
  private biddingOptionsRefreshRequested = false;

  public override get isBidInProgress(): boolean {
    return super.isBidInProgress || this.hasPendingMaximumUpdate;
  }

  /** Bid inclusion work only; reveals and finalization do not delay the included range. */
  public get isAwaitingBidApplication(): boolean {
    return this.bidAwaitingInclusion !== undefined;
  }

  public get pendingBidRange(): IBotState['pendingBidRange'] {
    const attempt = this.bidAwaitingInclusion;
    if (!attempt || attempt.maxMicrogonsPerSeat === undefined) return;
    return {
      minimum:
        attempt.kind === 'maximum' ? bigIntMin(...attempt.bids.map(bid => bid.bidMicrogons)) : attempt.microgonsPerSeat,
      maximum: attempt.maxMicrogonsPerSeat,
    };
  }

  public get pendingBidIncreaseMaxMicrogonsPerSeat(): bigint | null | undefined {
    const attempt = this.maximumUpdateAttempt;
    if (!this.hasPendingMaximumUpdate || !attempt) return;
    if (attempt.bids.some(bid => bid.maxMicrogons < attempt.maxMicrogonsPerSeat)) {
      return attempt.maxMicrogonsPerSeat;
    }
    return null;
  }

  public override async start(): Promise<void> {
    await Mining.assertRangeBidding(runtimeClient(this.accountset.client), this.cohortStartingFrameId);
    await super.start();
  }

  public updateBiddingOptions(options: ICohortBiddingOptions, subaccounts: RangeCohortBidder['subaccounts']): void {
    this.options = { ...options };
    this.options.minBid -= this.options.minBid % this.minIncrement;
    this.options.maxBid -= this.options.maxBid % this.minIncrement;
    this.subaccounts = subaccounts.slice();
    for (const account of this.subaccounts) this.myAddresses.add(account.address);
    this.headerGeneration += 1;
    this.nextBid = undefined;
    this.lastReportedCapacity = undefined;
    this.onUpdatedFn?.();

    if (this.nextCohortSize === undefined || this.isStopping || !this.isBiddingOpen) return;
    this.biddingOptionsRefreshRequested = true;
    this.biddingOptionsRefresh ??= this.refreshBiddingOptions();
  }

  protected async initialize() {
    this.bidMaxima = (await this.callbacks?.loadBidMaxima?.()) ?? {};
  }

  protected countWinningSeats(attempt: ICohortBidAttempt): number {
    return this.myWinningBids.filter(
      bid => attempt.subaccounts.includes(bid.address) && bid.bidMicrogons >= attempt.microgonsPerSeat,
    ).length;
  }

  protected async onHeader(header: IBlockHeaderInfo, isFirstLoad: boolean) {
    if (this.isStopping) return;
    if (header.frameId! + 1 !== this.cohortStartingFrameId) return;

    const generation = ++this.headerGeneration;
    await this.reconcileSponsoredReceipts();
    if (generation !== this.headerGeneration) return;
    await this.reconcileBidAttempt(header);

    const api = runtimeClient(await this.client.at(header.blockHash));
    const [bids, pending, admissionClosed, biddingOpen] = await Promise.all([
      api.query.miningSlot.bidsForNextSlotCohort(),
      api.query.miningSlot.pendingBids.multi(Object.keys(this.accountset.subAccountsByAddress)),
      api.query.miningSlot.auctionAdmissionClosed(),
      api.query.miningSlot.isNextSlotBiddingOpen(),
    ]);
    if (!pending) throw new Error('Pending mining bids are unavailable');
    if (this.isStopping) return;

    const pendingBids = pending
      .filter(bid => bid !== null)
      .filter(bid => bid.frame === this.cohortStartingFrameId && bid.funding === this.accountset.fundingAccountId);
    for (const bid of pendingBids) {
      if (bid.maxHash && this.bidMaxima[bid.maxHash] !== undefined) this.myAddresses.add(bid.miner);
    }

    // A newer header must not discard reveal work before its deadline. Broadcast revalidates the commitment.
    if (pendingBids.length > 0 && !this.pendingRequest) {
      this.nextBid = undefined;
      this.pendingRequest = (async () => {
        if (await this.reconcileReveal(this.blockWatch.bestBlockHeader, pendingBids)) {
          await this.revealMaxima(pendingBids, this.blockWatch.bestBlockHeader);
        }
      })()
        .catch(error => this.error('Could not reconcile mining reveals; retrying on the next header:', error))
        .finally(() => {
          this.pendingRequest = undefined;
          this.onUpdatedFn?.();
        });
    }

    if (generation !== this.headerGeneration) return;
    const fundingAddress = this.accountset.fundingAccountId;
    const { maxima, walletDemand, protectedBalances, fundingAccount } = await Mining.fetchAuctionFunding({
      client: api,
      bids,
      fundingAccountId: fundingAddress,
    });
    if (this.isStopping || generation !== this.headerGeneration) return;

    this.latestBlockNumber = header.blockNumber;
    this.latestUpdateDate = new Date();

    const currentBids = bids.map(bid => ({
      address: bid.accountId,
      fundingAddress: bid.externalFundingAccount ?? bid.accountId,
      bidMicrogons: bid.bid,
      micronotsStaked: bid.argonots,
      bidAtTick: bid.bidAtTick,
      ...maxima.get(bid.accountId)!,
    }));

    if (this.lastBid && this.lastBidAttempt) {
      const { subaccounts, microgonsPerSeat } = this.lastBidAttempt;
      this.lastBid.seatsWon = currentBids.filter(
        bid =>
          this.myAddresses.has(bid.address) &&
          subaccounts.includes(bid.address) &&
          bid.bidMicrogons >= microgonsPerSeat,
      ).length;
    }
    const ownedBids = currentBids.filter(bid => this.myAddresses.has(bid.address));
    const ownedAddresses = new Set(ownedBids.map(bid => bid.address));
    const submittedBids = new Map(
      ownedBids.map(bid => [bid.address, { minimum: bid.bidMicrogons, maximum: bid.maxMicrogons }]),
    );
    let hasUnknownMaximum = false;
    for (const bid of pendingBids) {
      const maximum = bid.max ?? (bid.maxHash ? this.bidMaxima[bid.maxHash] : bid.bid);
      if (maximum === undefined) {
        hasUnknownMaximum = true;
        break;
      }
      submittedBids.set(bid.miner, { minimum: bid.bid, maximum });
    }
    this.submittedBidRange = null;
    if (hasUnknownMaximum) this.submittedBidRange = undefined;
    else if (submittedBids.size) {
      this.submittedBidRange = {
        minimum: bigIntMin(...[...submittedBids.values()].map(bid => bid.minimum)),
        maximum: bigIntMax(...[...submittedBids.values()].map(bid => bid.maximum)),
      };
    }
    this.auctionSnapshot = {
      frameId: header.frameId!,
      blockNumber: header.blockNumber,
      seatCount: this.nextCohortSize!,
      seatGoal: this.seatGoalCount,
      bidIncrement: this.minIncrement,
      minimumBid: this.options.minBid,
      micronotsPerSeat: this.micronotsPerSeat,
      availableMinerCount: this.subaccounts.filter(account => !ownedAddresses.has(account.address)).length,
      paidBids: ownedBids.map(bid => bid.bidMicrogons),
      fundedMicrogons: currentBids
        .filter(bid => bid.fundingAddress === fundingAddress || ownedAddresses.has(bid.address))
        .reduce((sum, bid) => sum + bid.bidMicrogons, 0n),
      protectedMicrogons: protectedBalances.get(fundingAddress)!,
      rivalMaximums: walletDemand
        .filter(wallet => wallet.fundingAddress !== fundingAddress)
        .flatMap(wallet => wallet.maxima),
      isBiddingOpen: this.isBiddingOpen && biddingOpen && !admissionClosed,
    };
    this.publishBids(currentBids, header, isFirstLoad);

    if (this.pendingRequest || pendingBids.length > 0) return;

    if (!this.isBiddingOpen || !biddingOpen || admissionClosed) {
      this.nextBid = undefined;
      return;
    }

    if (this.activeBidAttempt && !this.activeBidAttempt.inclusion && !this.activeBidAttempt.needsReplacement) return;

    if (this.hasPendingMaximumUpdate) return;

    const options = this.options;
    this.pendingRequest = (async () => {
      const planningApi =
        this.accountset.isProxy && this.bidAwaitingReplacement
          ? runtimeClient(await this.accountset.client.at(header.blockHash))
          : api;
      const plan = await this.planBid({ header, options, api: planningApi, walletDemand, account: fundingAccount });
      if (this.isStopping || this.options !== options) return;
      if (!this.isBiddingOpen || !plan) return;

      await this.submitBid(header, plan);
    })()
      .catch(error => this.error('Could not plan mining bids; retrying on the next header:', error))
      .finally(() => {
        this.pendingRequest = undefined;
        this.onUpdatedFn?.();
      });
  }

  private async refreshBiddingOptions(): Promise<void> {
    try {
      do {
        // Let superseded planning/signing unwind before evaluating the newest settings.
        await this.pendingRequest;
        if (this.isStopping || !this.isBiddingOpen) return;
        this.biddingOptionsRefreshRequested = false;
        await this.onHeader(this.blockWatch.bestBlockHeader, false);
        await this.pendingRequest;
      } while (this.biddingOptionsRefreshRequested);
    } catch (error) {
      this.error('Could not refresh mining bid settings; retrying on the next header:', error);
    } finally {
      this.biddingOptionsRefreshRequested = false;
      this.biddingOptionsRefresh = undefined;
    }
  }

  private async planBid({
    header,
    options,
    api,
    walletDemand,
    account,
  }: {
    header: IBlockHeaderInfo;
    options: ICohortBiddingOptions;
    api: ArgonCurrentQueryClient;
    walletDemand: Awaited<ReturnType<typeof Mining.fetchAuctionFunding>>['walletDemand'];
    account: Awaited<ReturnType<typeof Mining.fetchAuctionFunding>>['fundingAccount'];
  }): Promise<RangeBidPlan | undefined> {
    const { minBid, maxBid } = options;
    const tip = this.nextBidTip;
    const bids = this.currentBids.bids;
    const ownedBids = bids.filter(bid => this.myAddresses.has(bid.address));
    const ownedByAddress = new Map(ownedBids.map(bid => [bid.address, bid]));
    const goal = Math.min(this.seatGoalCount, this.nextCohortSize!);
    const fundingAddress = this.accountset.fundingAccountId;
    const ownership = await api.query.ownership.account(fundingAddress);
    const spendable = Mining.availableBidBalance(account, api.consts.balances.existentialDeposit);
    const paid = bids
      .filter(bid => bid.fundingAddress === fundingAddress || this.myAddresses.has(bid.address))
      .reduce((sum, bid) => sum + bid.bidMicrogons, 0n);
    const budget = spendable + paid;
    const botCapital = {
      microgons: account.data.free + paid,
      micronots: ownership.free + ownedBids.reduce((sum, bid) => sum + bid.micronotsStaked, 0n),
    };
    const availableAccounts = this.subaccounts.filter(account => !ownedByAddress.has(account.address));
    const availableSeats =
      this.micronotsPerSeat > 0n
        ? Number(bigIntMin(BigInt(availableAccounts.length), ownership.free / this.micronotsPerSeat))
        : availableAccounts.length;
    const rivals = walletDemand
      .filter(wallet => wallet.fundingAddress !== fundingAddress)
      .flatMap(wallet => wallet.maxima)
      .sort((a, b) => (a === b ? 0 : a > b ? -1 : 1));
    const belowFloor = ownedBids
      .filter(bid => bid.bidMicrogons < minBid)
      .sort((a, b) => (a.bidMicrogons === b.bidMicrogons ? 0 : a.bidMicrogons > b.bidMicrogons ? -1 : 1));

    const changed = ownedBids.filter(bid => bid.maxMicrogons !== bigIntMax(maxBid, bid.bidMicrogons));
    let outcome: BidPlanOutcome = { availableBalance: spendable, plannedSeatCount: ownedBids.length };
    if (changed.length) {
      outcome = await this.planMaximumUpdate({ changed, maxBid, tip, spendable, ownedSeatCount: ownedBids.length });
    } else if (belowFloor.length && minBid <= maxBid) {
      outcome = await this.planFloorIncrease({
        header,
        belowFloor,
        minBid,
        maxBid,
        tip,
        spendable,
        ownedSeatCount: ownedBids.length,
      });
    }

    if (!changed.length && !outcome.plan && ownedBids.length < goal) {
      outcome = await this.planOpeningBid({
        header,
        minBid,
        maxBid,
        tip,
        ownedBids,
        availableAccounts,
        availableSeats,
        rivals,
        goal,
        budget,
        spendable,
      });
    }

    const isCanonical = await this.isCanonicalBidHeader(header);
    if (this.isStopping || this.options !== options || !isCanonical) return;
    this.botCapital = botCapital;
    const { plan, reason, availableBalance, plannedSeatCount } = outcome;
    this.nextBid = plan && plan.kind !== 'maximum' ? plan.bid : undefined;
    const capacity = {
      tick: header.tick,
      blockNumber: header.blockNumber,
      winningBidCount: ownedBids.length,
      maxSeats: plannedSeatCount,
      reason,
      availableBalanceForBids: availableBalance,
      availableMicronots: ownership.free,
    };
    const previous = this.lastReportedCapacity;
    if (
      !previous ||
      previous.maxSeats !== capacity.maxSeats ||
      previous.winningBidCount !== capacity.winningBidCount ||
      previous.reason !== capacity.reason ||
      previous.availableBalanceForBids !== capacity.availableBalanceForBids ||
      previous.availableMicronots !== capacity.availableMicronots
    ) {
      this.callbacks?.onBidParamsAdjusted?.(capacity);
      this.lastReportedCapacity = capacity;
    }
    this.onUpdatedFn?.();
    return plan;
  }

  private async planMaximumUpdate({
    changed,
    maxBid,
    tip,
    spendable,
    ownedSeatCount,
  }: {
    changed: RangeBid[];
    maxBid: bigint;
    tip: bigint;
    spendable: bigint;
    ownedSeatCount: number;
  }): Promise<BidPlanOutcome> {
    // A ceiling update changes willingness, not funded exposure. It needs only its fee.
    const maximum = bigIntMax(maxBid, changed[0].bidMicrogons);
    let updating = changed.filter(bid => bigIntMax(maxBid, bid.bidMicrogons) === maximum);
    const requestedCount = updating.length;
    while (updating.length) {
      const update = await this.accountset.createMiningBidMaxTx({
        bids: updating.map(({ address }) => ({ address, maxBid: maximum, salt: null })),
        frameId: this.cohortStartingFrameId,
      });
      const cost = (await update.feeEstimate(tip)) + tip;
      if (cost <= spendable && (!this.accountset.isProxy || cost <= MINING_BID_PROXY_FEE_FLOAT)) {
        return {
          plan: { kind: 'maximum', bids: updating, maxBid: maximum },
          reason: updating.length < requestedCount ? 'insufficient-argon-balance' : undefined,
          availableBalance: spendable - cost,
          plannedSeatCount: ownedSeatCount,
        };
      }
      updating = updating.slice(0, Math.floor(updating.length / 2));
    }
    return {
      reason: 'insufficient-argon-balance',
      availableBalance: spendable,
      plannedSeatCount: ownedSeatCount,
    };
  }

  private async planFloorIncrease({
    header,
    belowFloor,
    minBid,
    maxBid,
    tip,
    spendable,
    ownedSeatCount,
  }: {
    header: IBlockHeaderInfo;
    belowFloor: RangeBid[];
    minBid: bigint;
    maxBid: bigint;
    tip: bigint;
    spendable: bigint;
    ownedSeatCount: number;
  }): Promise<BidPlanOutcome> {
    // Existing automatic bids keep their maximum without a new commitment or collateral.
    const increases = [0n];
    for (const bid of belowFloor) increases.push(increases.at(-1)! + minBid - bid.bidMicrogons);
    let lower = 1;
    let upper = belowFloor.length;
    let outcome: BidPlanOutcome = {
      reason: 'insufficient-argon-balance',
      availableBalance: spendable,
      plannedSeatCount: ownedSeatCount,
    };
    while (lower <= upper) {
      const count = Math.ceil((lower + upper) / 2);
      if (increases[count] > spendable) {
        upper = count - 1;
        continue;
      }
      const subaccounts = belowFloor.slice(0, count).map(({ address }) => ({ address }));
      const update = await this.accountset.createMiningBidTx({
        subaccounts,
        bidAmount: minBid,
        frameId: this.cohortStartingFrameId,
      });
      const transactionCost = (await update.feeEstimate(tip)) + tip;
      const cost = increases[count] + transactionCost;
      if (cost > spendable || (this.accountset.isProxy && transactionCost > MINING_BID_PROXY_FEE_FLOAT)) {
        upper = count - 1;
        continue;
      }
      outcome = {
        plan: {
          kind: 'increase',
          maxBid,
          bid: {
            microgonsPerSeat: minBid,
            maxMicrogonsPerSeat: maxBid,
            subaccounts: subaccounts.map(account => account.address),
            alreadyWinningSeats: ownedSeatCount,
            bidAtTick: header.tick,
            tip,
          },
        },
        availableBalance: spendable - cost,
        plannedSeatCount: ownedSeatCount,
        reason: count < belowFloor.length ? 'insufficient-argon-balance' : undefined,
      };
      lower = count + 1;
    }
    return outcome;
  }

  private async planOpeningBid({
    header,
    minBid,
    maxBid,
    tip,
    ownedBids,
    availableAccounts,
    availableSeats,
    rivals,
    goal,
    budget,
    spendable,
  }: {
    header: IBlockHeaderInfo;
    minBid: bigint;
    maxBid: bigint;
    tip: bigint;
    ownedBids: RangeBid[];
    availableAccounts: RangeCohortBidder['subaccounts'];
    availableSeats: number;
    rivals: bigint[];
    goal: number;
    budget: bigint;
    spendable: bigint;
  }): Promise<BidPlanOutcome> {
    let plan: RangeBidPlan | undefined;
    let availableBalance = spendable;
    let plannedSeatCount = ownedBids.length;
    let reason: IBidReductionReason | undefined = 'insufficient-argon-balance';
    if (availableSeats === 0) reason = 'insufficient-argonot-balance';
    const quotes = new Map<string, { transactionCost: bigint; proxyFeeTooHigh: boolean; form: string }>();
    const feeLimits = new Map<string, { count: number; limited: boolean }>();
    const quoteBatch = async (count: number, openingBid: bigint) => {
      const subaccounts = availableAccounts.slice(0, count);
      const commitment = await this.accountset.createMiningBidTx({
        subaccounts,
        bidAmount: openingBid,
        maxBid,
        frameId: this.cohortStartingFrameId,
      });
      const transactions = [commitment];
      if (maxBid > openingBid) {
        const reveal = await this.accountset.createMiningBidMaxTx({
          bids: subaccounts.map(({ address }) => ({
            address,
            maxBid,
            salt: this.accountset.miningBidCommitment({
              address,
              bidAmount: openingBid,
              maxBid,
              frameId: this.cohortStartingFrameId,
            }).salt,
          })),
          frameId: this.cohortStartingFrameId,
        });
        transactions.push(reveal);
      }
      // These calls have fixed per-call weights. At one header, equal call counts and
      // native encoded lengths have the same fee, even when the public amount changes.
      const form = transactions.map(transaction => transaction.tx.encodedLength).join(':');
      const key = `${count}:${form}`;
      const retained = quotes.get(key);
      if (retained) return retained;
      const fees = await Promise.all(transactions.map(transaction => transaction.feeEstimate(tip)));
      const quote = {
        form,
        transactionCost: fees.reduce((sum, fee) => sum + fee + tip, 0n),
        proxyFeeTooHigh: this.accountset.isProxy && fees.some(fee => fee + tip > MINING_BID_PROXY_FEE_FLOAT),
      };
      quotes.set(key, quote);
      return quote;
    };
    const affordableBatchSize = async (count: number, openingBid: bigint) => {
      const single = await quoteBatch(1, openingBid);
      if (single.proxyFeeTooHigh || single.transactionCost > spendable) return 0;
      const retained = feeLimits.get(single.form);
      if (retained && (retained.limited || retained.count >= count)) return retained.count;
      const largest = await quoteBatch(count, openingBid);
      if (!largest.proxyFeeTooHigh && largest.transactionCost <= spendable) {
        feeLimits.set(single.form, { count, limited: false });
        return count;
      }
      let lower = retained?.count ?? 1;
      let upper = count - 1;
      while (lower < upper) {
        const middle = Math.ceil((lower + upper) / 2);
        const quote = await quoteBatch(middle, openingBid);
        if (quote.proxyFeeTooHigh || quote.transactionCost > spendable) upper = middle - 1;
        else lower = middle;
      }
      feeLimits.set(single.form, { count: lower, limited: true });
      return lower;
    };
    for (let quantity = goal; quantity > ownedBids.length && !plan; quantity -= 1) {
      const competingMaximum = rivals[this.nextCohortSize! - quantity];
      const openingBid = bigIntMax(minBid, competingMaximum === undefined ? 0n : competingMaximum + this.minIncrement);
      // For an uncompetitive ceiling, only the next admission needs a funding check.
      if (openingBid > maxBid && quantity > ownedBids.length + 1) continue;
      const existingCosts = ownedBids
        .filter(bid => bid.maxMicrogons >= openingBid)
        .map(bid => bigIntMax(bid.bidMicrogons, openingBid))
        .sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
      const minimumNewSeats = Math.max(quantity - existingCosts.length, 1);
      for (let count = minimumNewSeats; count <= Math.min(quantity, availableSeats); count += 1) {
        // Extra inexpensive miners can replace an expensive paid floor while increasing total seats.
        const retained = quantity - count;
        const needed =
          BigInt(count) * openingBid + existingCosts.slice(0, retained).reduce((sum, cost) => sum + cost, 0n);
        if (needed > budget) continue;
        const feeCapacity = await affordableBatchSize(count, openingBid);
        if (feeCapacity < count) continue;
        const subaccounts = availableAccounts.slice(0, count);
        const quote = await quoteBatch(count, openingBid);
        if (needed > budget - quote.transactionCost) continue;
        if (openingBid > maxBid) {
          reason = 'max-bid-too-low';
          break;
        }
        plan = {
          kind: 'opening',
          maxBid,
          bid: {
            microgonsPerSeat: openingBid,
            maxMicrogonsPerSeat: maxBid,
            subaccounts: subaccounts.map(account => account.address),
            alreadyWinningSeats: ownedBids.length,
            bidAtTick: header.tick,
            tip,
          },
        };
        plannedSeatCount = quantity;
        availableBalance -= quote.transactionCost;
        reason = quantity < goal ? 'insufficient-argon-balance' : undefined;
        break;
      }
    }
    return { plan, reason, availableBalance, plannedSeatCount };
  }

  private async submitBid(header: IBlockHeaderInfo, plan: RangeBidPlan) {
    const options = this.options;
    const { maxBid } = plan;
    const previous = this.bidAwaitingReplacement;
    const requestedTip = this.nextBidTip;
    this.nextBid = undefined;

    try {
      let submitter;
      if (plan.kind === 'maximum') {
        submitter = await this.accountset.createMiningBidMaxTx({
          bids: plan.bids.map(({ address }) => ({ address, maxBid, salt: null })),
          frameId: this.cohortStartingFrameId,
        });
      } else {
        submitter = await this.accountset.createMiningBidTx({
          subaccounts: plan.bid.subaccounts.map(address => ({ address })),
          bidAmount: plan.bid.microgonsPerSeat,
          maxBid: plan.kind === 'opening' ? maxBid : undefined,
          frameId: this.cohortStartingFrameId,
        });
      }

      if (plan.kind === 'opening' && maxBid > plan.bid.microgonsPerSeat) {
        const maxima: Record<string, bigint> = {};
        for (const address of plan.bid.subaccounts) {
          const { maxHash } = this.accountset.miningBidCommitment({
            address,
            bidAmount: plan.bid.microgonsPerSeat,
            maxBid,
            frameId: this.cohortStartingFrameId,
          });
          maxima[maxHash] = maxBid;
        }
        // The original maximum must survive settings changes and a crash after broadcast.
        await this.callbacks?.onBidMaximaPrepared?.(maxima);
        Object.assign(this.bidMaxima, maxima);
      }

      const { signedTx, deathBlock, tip } = await submitter.signMortal({
        blockWatch: this.blockWatch,
        bestBlockNumber: header.blockNumber,
        validForBlocks: 8,
        tip: requestedTip,
        replacement: previous && {
          pendingResult: previous.txResult,
          pendingTip: previous.tip,
          minimumTipIncrease: 100_000n,
        },
      });
      if (previous && this.accountset.isProxy && (await submitter.feeEstimate(tip)) + tip > MINING_BID_PROXY_FEE_FLOAT)
        return;

      if (!(await this.isCanonicalBidHeader(header))) return;

      const current = this.blockWatch.bestBlockHeader;
      if (this.isStopping || !this.isBiddingOpen) return;
      if (current.blockNumber >= deathBlock || current.frameId !== header.frameId) return;

      const client = this.accountset.isProxy ? this.accountset.client : this.client;
      const api = runtimeClient(await client.at(current.blockHash));
      const [biddingOpen, admissionClosed, frameId] = await Promise.all([
        api.query.miningSlot.isNextSlotBiddingOpen(),
        api.query.miningSlot.auctionAdmissionClosed(),
        api.query.miningSlot.nextFrameId(),
      ]);
      if (!biddingOpen || admissionClosed) return;
      if (frameId !== this.cohortStartingFrameId) return;
      if (!(await this.isCanonicalBidHeader(current))) return;

      const latest = this.blockWatch.bestBlockHeader;
      if (this.isStopping || !this.isBiddingOpen || this.options !== options) return;
      if (latest.blockNumber >= deathBlock || latest.frameId !== header.frameId) return;

      // Sponsored commitment and reveal calls share a pool tag; reconcile their canonical receipts.
      const result = await this.broadcastBidTransaction({
        submitter,
        signedTx,
        deathBlock,
        options,
        kind: plan.kind === 'maximum' ? 'maximum' : 'bid',
      });
      if (plan.kind === 'maximum') {
        const attempt: RangeMaximumUpdateAttempt = {
          kind: 'maximum',
          txResult: result,
          deathBlock,
          tip,
          microgonsPerSeat: plan.bids[0].bidMicrogons,
          maxMicrogonsPerSeat: maxBid,
          subaccounts: plan.bids.map(bid => bid.address),
          bids: plan.bids,
        };
        this.maximumUpdateAttempt = attempt;
        this.bidsAttempted += attempt.subaccounts.length;
        void this.trackReceipt(result, deathBlock, attempt).finally(() => {
          if (this.maximumUpdateAttempt === attempt) this.maximumUpdateAttempt = undefined;
        });
        return;
      }

      const { bid } = plan;
      this.bidsAttempted += bid.subaccounts.length;
      void this.trackReceipt(result, deathBlock, {
        txResult: result,
        tip,
        deathBlock,
        microgonsPerSeat: bid.microgonsPerSeat,
        maxMicrogonsPerSeat: maxBid,
        subaccounts: bid.subaccounts,
      });
    } catch (error) {
      this.error('Could not submit mining bids; retrying on the next header:', error);
    }
  }

  private get bidAwaitingInclusion(): ICohortBidAttempt | undefined {
    const attempt = this.activeBidAttempt;
    if (attempt && !attempt.txResult.isFinalized && !attempt.txResult.submissionError && !attempt.inclusion)
      return attempt;
    if (this.hasPendingMaximumUpdate && !this.maximumUpdateAttempt?.txResult.extrinsicError)
      return this.maximumUpdateAttempt;
  }

  private get hasPendingMaximumUpdate(): boolean {
    const attempt = this.maximumUpdateAttempt;
    if (!attempt || attempt.needsReplacement || attempt.txResult.isFinalized || attempt.txResult.submissionError)
      return false;
    const maxima = new Map(this.currentBids.bids.map(bid => [bid.address, bid.maxMicrogons]));
    return !attempt.subaccounts.every(address => maxima.get(address) === attempt.maxMicrogonsPerSeat);
  }

  private get bidAwaitingReplacement(): ICohortBidAttempt | undefined {
    return [this.activeBidAttempt, this.maximumUpdateAttempt]
      .filter(
        (attempt): attempt is ICohortBidAttempt =>
          !!attempt?.needsReplacement && !attempt.txResult.isFinalized && !attempt.txResult.submissionError,
      )
      .sort((a, b) => a.txResult.extrinsic.nonce - b.txResult.extrinsic.nonce)[0];
  }

  private get nextBidTip(): bigint {
    const previous = this.bidAwaitingReplacement;
    return previous ? TxSubmitter.replacementTip(previous.tip, 100_000n) : (this.options.tipPerTransaction ?? 0n);
  }

  private async reconcileReveal(
    header: IBlockHeaderInfo,
    pending: Awaited<ReturnType<Accountset['pendingMiningBids']>> = [],
  ): Promise<boolean> {
    const attempt = this.revealAttempt;
    if (!attempt || attempt.txResult.isFinalized || attempt.txResult.submissionError) return true;

    if (
      pending.some(
        bid =>
          bid.max === null &&
          bid.maxHash !== null &&
          !attempt.commitments.some(
            previous =>
              previous.miner === bid.miner &&
              previous.frame === bid.frame &&
              previous.block === bid.block &&
              previous.maxHash === bid.maxHash,
          ),
      )
    )
      return true;

    const { txResult } = attempt;
    if (this.accountset.isProxy) {
      if (txResult.blockHash && txResult.blockNumber !== undefined) {
        const hash = (await this.accountset.client.rpc.chain.getBlockHash(txResult.blockNumber)).toHex();
        if (hash === u8aToHex(txResult.blockHash)) {
          attempt.inclusion = { blockHash: hash, blockNumber: txResult.blockNumber };
          return true;
        }
        // The shared observer saw this reveal before its block was orphaned.
        return true;
      }
      return attempt.inclusion !== undefined;
    }
    const inclusion = await TransactionEvents.findByExtrinsicHash({
      blockWatch: this.blockWatch,
      extrinsicHash: txResult.extrinsic.signedHash,
      searchStartBlockHeight: txResult.extrinsic.submittedAtBlockNumber,
      bestBlockHeight: header.blockNumber,
    });
    const canonical = await this.blockWatch.getHeader(header.blockNumber);
    if (this.isStopping || this.revealAttempt !== attempt) return false;
    if (canonical.blockHash !== header.blockHash) return false;

    // An unseen transaction is still pending; a previously seen one has been reorged.
    if (!inclusion) return attempt.inclusion !== undefined;

    attempt.inclusion = { blockHash: inclusion.blockHash, blockNumber: inclusion.blockNumber };
    await txResult.setSeenInBlock(this.client, {
      blockHash: hexToU8a(inclusion.blockHash),
      blockNumber: inclusion.blockNumber,
      extrinsicIndex: inclusion.extrinsicIndex,
      events: inclusion.extrinsicEvents,
    });

    // Its nonce is consumed. Canonical pending storage selects only bids still needing a reveal.
    return true;
  }

  private async revealMaxima(pending: Awaited<ReturnType<Accountset['pendingMiningBids']>>, header: IBlockHeaderInfo) {
    const constants = this.client.consts.miningSlot;
    if (!('bidRevealBlocks' in constants)) throw new Error('Mining bid reveal configuration is unavailable');

    const bids: Parameters<Accountset['createMiningBidMaxTx']>[0]['bids'] = [];
    let lastRevealBlock = Number.MAX_SAFE_INTEGER;

    for (const bid of pending) {
      if (bid.frame !== this.cohortStartingFrameId || bid.funding !== this.accountset.fundingAccountId) continue;
      if (bid.max !== null || bid.maxHash === null) continue;

      const deadline = bid.block + constants.bidRevealBlocks;
      // Once inclusion is observed, broadcast for the next block in the reveal window.
      if (header.blockNumber < bid.block) continue;
      if (header.blockNumber >= deadline) continue;
      const maxBid = this.bidMaxima[bid.maxHash] ?? this.options.maxBid;
      if (maxBid < bid.bid) continue;

      const commitment = this.accountset.miningBidCommitment({
        address: bid.miner,
        bidAmount: bid.bid,
        maxBid,
        frameId: bid.frame,
      });
      if (commitment.maxHash !== bid.maxHash) continue;

      bids.push({ address: bid.miner, maxBid, salt: commitment.salt });
      lastRevealBlock = Math.min(lastRevealBlock, deadline);
    }

    if (!bids.length) return;

    try {
      const submitter = await this.accountset.createMiningBidMaxTx({ bids, frameId: this.cohortStartingFrameId });
      const previous = this.revealAttempt;
      const { signedTx, deathBlock, tip } = await submitter.signMortal({
        blockWatch: this.blockWatch,
        bestBlockNumber: header.blockNumber,
        validForBlocks: lastRevealBlock + 1 - header.blockNumber,
        tip: this.options.tipPerTransaction ?? 0n,
        replacement: previous && {
          pendingResult: previous.txResult,
          pendingTip: previous.tip,
          minimumTipIncrease: 100_000n,
        },
      });
      if (previous && this.accountset.isProxy && (await submitter.feeEstimate(tip)) + tip > MINING_BID_PROXY_FEE_FLOAT)
        return;

      const current = this.blockWatch.bestBlockHeader;
      if (this.isStopping) return;
      if (current.frameId !== header.frameId || current.blockNumber >= lastRevealBlock) return;

      const client = this.accountset.isProxy ? this.accountset.client : this.client;
      const api = runtimeClient(await client.at(current.blockHash));
      const currentPending = await api.query.miningSlot.pendingBids.multi(bids.map(bid => bid.address));
      if (!(await this.isCanonicalBidHeader(current))) return;

      const latestHeader = this.blockWatch.bestBlockHeader;
      if (this.isStopping || latestHeader.frameId !== header.frameId) return;
      if (latestHeader.blockNumber >= lastRevealBlock || latestHeader.blockNumber >= deathBlock) return;

      for (const [index, bid] of bids.entries()) {
        const original = pending.find(entry => entry.miner === bid.address)!;
        const latest = currentPending?.[index];
        if (!latest || latest.block !== original.block || latest.maxHash !== original.maxHash) return;
        if (latest.max !== null || current.blockNumber < latest.block) return;
      }

      const result = await this.broadcastBidTransaction({
        submitter,
        signedTx,
        deathBlock,
        options: this.options,
        kind: 'reveal',
        maximumBid: bigIntMax(...bids.map(bid => bid.maxBid)),
        submissionDeadline: lastRevealBlock,
      });
      const attempt = {
        txResult: result,
        tip,
        commitments: pending.filter(bid => bids.some(reveal => reveal.address === bid.miner)),
      };
      this.revealAttempt = attempt;
      void this.trackReceipt(result, deathBlock).finally(() => {
        if (this.revealAttempt === attempt) this.revealAttempt = undefined;
      });
    } catch (error) {
      this.error('Could not reveal mining maxima; retrying within the reveal window:', error);
    }
  }

  private async broadcastBidTransaction({
    submitter,
    signedTx,
    deathBlock,
    options,
    kind,
    maximumBid = options.maxBid,
    submissionDeadline = deathBlock,
  }: {
    submitter: TxSubmitter;
    signedTx: Parameters<TxSubmitter['submitSigned']>[0];
    deathBlock: number;
    options: ICohortBiddingOptions;
    kind: IMiningBidTransaction['kind'];
    maximumBid?: bigint;
    submissionDeadline?: number;
  }) {
    const hash = signedTx.hash.toHex();
    const submissionHeader = this.blockWatch.bestBlockHeader;
    const preparedAtBlock = submissionHeader.blockNumber;
    await this.callbacks?.onBidTransactionPrepared?.({
      minimumBid: options.minBid,
      maximumBid,
      transaction: {
        hash,
        kind,
        preparedAtBlock,
        expiresAtBlock: deathBlock,
        submissionStatus: 'preparing',
        status: 'pending',
        observedAtBlock: preparedAtBlock,
        checkedThroughBlock: preparedAtBlock - 1,
        confirmations: 0,
      },
    });
    const current = this.blockWatch.bestBlockHeader;
    let cancellation: string | undefined;
    if (this.isStopping || current.blockNumber >= submissionDeadline || current.frameId !== submissionHeader.frameId)
      cancellation = 'Bid deadline passed before broadcast.';
    else if (kind !== 'reveal' && (!this.isBiddingOpen || this.options !== options))
      cancellation = 'Bid changed before broadcast.';
    if (cancellation) {
      await this.callbacks?.onBidTransactionSubmitted?.({ hash, status: 'failed', error: cancellation });
      throw new Error(cancellation);
    }
    let result;
    try {
      result = await submitter.submitSigned(signedTx, { disableAutomaticTxTracking: this.accountset.isProxy });
    } catch (error) {
      await this.callbacks?.onBidTransactionSubmitted?.({ hash, status: 'unknown', error: String(error) });
      throw error;
    }
    // Losing the acknowledgment write must not interrupt the existing receipt/reveal workflow.
    await this.callbacks
      ?.onBidTransactionSubmitted?.({
        hash,
        status: result.submissionError ? 'unknown' : 'submitted',
        submittedAtBlock: result.extrinsic.submittedAtBlockNumber,
        error: result.submissionError?.message,
      })
      .catch(error => this.error('Could not save broadcast status; the saved hash will be reconciled:', error));
    return result;
  }

  private async isCanonicalBidHeader(header: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>): Promise<boolean> {
    if (this.accountset.isProxy) {
      const hash = await this.accountset.client.rpc.chain.getBlockHash(header.blockNumber);
      return hash.toHex() === header.blockHash;
    }
    return (await this.blockWatch.getHeader(header.blockNumber)).blockHash === header.blockHash;
  }
}
