import type { LiveQueryRecord } from '@argonprotocol/runtime-client';
import { runtimeClient, toPlain } from '@argonprotocol/runtime-client';
import { encodeAddress, type SignedBlock } from '@argonprotocol/mainchain';
import { toArgonAccountIdHex } from './Ethereum.js';
import { GenericCall } from '@polkadot/types/generic';
import { Vec } from '@polkadot/types-codec';
import type { ArgonClient, ArgonCurrentQueryClient } from './MainchainClients.js';
import type { PreviousRuntimeSpec } from './runtimeCompatibility.js';
import BigNumber from 'bignumber.js';
import { bigNumberToBigInt } from './utils.js';
import { BitcoinLock } from './BitcoinLock.js';
import { maxUint128, toHex } from 'viem';

type Purchase = NonNullable<LiveQueryRecord<'stabilizerBuys', 'buysByAccountAndFrame'>>;
type Auction = NonNullable<LiveQueryRecord<'stabilizerBuys', 'auctions'>>;
type LiquidRepayment = NonNullable<LiveQueryRecord<'stabilizerBuys', 'liquidRepaysByAccountAndGatewayNonce'>> & {
  gatewayActivityNonce: bigint;
  observedRValueHighWater?: BigNumber;
};

export interface IStabilizerBuyBid {
  ownerAccount: string;
  latestBid: number;
  matchingBasis: bigint;
  requestedReward: bigint;
  fundingEstimate: bigint;
}

export class StabilizerBuysUnavailableError extends Error {
  constructor() {
    super('Stabilizer Buys requires an Argon runtime upgrade.');
    this.name = 'StabilizerBuysUnavailableError';
  }
}

/** One account's held principal and requested reward in an admission-frame auction. */
export class StabilizerBuy {
  constructor(
    public readonly admissionFrame: number,
    public readonly purchase: Purchase,
    public readonly auction: Auction,
    public readonly liquidRepayments: readonly LiquidRepayment[] = [],
  ) {}

  /** Origin-preserving bids retain their frames even when dispatch failed without BidSubmitted. */
  public static getBidAdmissionFrames(call: SignedBlock['block']['extrinsics'][number]['method']): number[] {
    if (call.section === 'stabilizerBuys' && call.method === 'bid') return [toPlain(call.args[0], 'number') as number];

    // Utility batches preserve the signer. Proxy and sudo calls can bid for another account.
    if (call.section !== 'utility' || !['batch', 'batchAll', 'forceBatch'].includes(call.method)) return [];

    const frames: number[] = [];
    for (const arg of call.args) {
      if (arg instanceof GenericCall) {
        frames.push(...this.getBidAdmissionFrames(arg));
        continue;
      }
      if (!(arg instanceof Vec)) continue;
      for (const nested of arg) {
        if (nested instanceof GenericCall) frames.push(...this.getBidAdmissionFrames(nested));
      }
    }

    return frames;
  }

  public static async getForAccount(client: ArgonCurrentQueryClient, account: string) {
    const [entries, buys, repaymentEntries] = await Promise.all([
      client.query.stabilizerBuys.buysByAccountAndFrame.entries(account),
      this.getPayoutState(client, account),
      client.query.stabilizerBuys.liquidRepaysByAccountAndGatewayNonce.entries(account),
    ]);
    if (!entries) throw new StabilizerBuysUnavailableError();
    if (!buys) throw new StabilizerBuysUnavailableError();

    const liquidRepayments: LiquidRepayment[] = [];
    for (const [key, repayment] of repaymentEntries ?? []) {
      if (!repayment) continue;
      const liquidRepayment: LiquidRepayment = { ...repayment, gatewayActivityNonce: BigInt(key.args[1]) };
      try {
        liquidRepayment.observedRValueHighWater = await this.readRepaymentHighWater(client, liquidRepayment);
      } catch {
        // A forecast read must not hide the account's valid held principal or pending purchases.
      }
      liquidRepayments.push(liquidRepayment);
    }

    const positions: StabilizerBuy[] = [];
    for (const [key, purchase] of entries) {
      if (!purchase) continue;

      // AmountRankId stores the frame as eight big-endian bytes, exposed as hex by the native client.
      const admissionFrame = Number(BigInt(key.args[1]));
      const auction = await client.query.stabilizerBuys.auctions(admissionFrame);
      if (!auction) throw new Error(`Purchase auction ${admissionFrame} is unavailable; retry the refresh.`);

      const repayments = liquidRepayments.filter(repayment => repayment.admissionFrame === admissionFrame);
      positions.push(new StabilizerBuy(admissionFrame, purchase, auction, repayments));
    }

    positions.sort((a, b) => b.admissionFrame - a.admissionFrame);
    return { ...buys, positions };
  }

  public static async getPayoutState(client: ArgonCurrentQueryClient, account: string) {
    const payout = await client.query.stabilizerBuys.payoutStateByAccount(account);
    if (payout) return payout;

    const [position, nextPayoutFrame] = await Promise.all([
      client.query.treasuryPositions.positionsByAccount(account),
      client.query.stabilizerBuys.nextSettlementFrameByAccount(account),
    ]);
    return {
      payableReward: position && 'collectAccrued' in position ? position.collectAccrued.stabilizerBuyEarnings : 0n,
      nextPayoutFrame,
    };
  }

  public static async getBids(client: ArgonCurrentQueryClient, admissionFrame: number) {
    const entries = await client.query.stabilizerBuys.bidsByAuction.entries(BigInt(admissionFrame));
    if (!entries) throw new StabilizerBuysUnavailableError();

    return entries.map(([key]) => {
      const [rate, amountRank] = key.args[1];
      return {
        ownerAccount: encodeAddress(amountRank.orderedId),
        latestBid: rate.times(100).toNumber(),
        matchingBasis: maxUint128 - BigInt(amountRank.descendingAmount),
      };
    });
  }

  /** Inclusion consumes matching basis independently of the money paid at each bid's rate. */
  public static allocateBids(
    bids: Pick<IStabilizerBuyBid, 'ownerAccount' | 'latestBid' | 'matchingBasis'>[],
    auction: Auction,
    auctionInclusionPercent: BigNumber,
  ): (IStabilizerBuyBid & { liquidRepaymentRewardRate: BigNumber })[] {
    const ranked = [...bids].sort((a, b) => {
      if (a.latestBid === 0 && b.latestBid !== 0) return 1;
      if (b.latestBid === 0 && a.latestBid !== 0) return -1;
      if (a.latestBid !== b.latestBid) return a.latestBid - b.latestBid;
      if (a.matchingBasis !== b.matchingBasis) return a.matchingBasis > b.matchingBasis ? -1 : 1;
      return toArgonAccountIdHex(a.ownerAccount).localeCompare(toArgonAccountIdHex(b.ownerAccount));
    });

    let remainingBudget = auction.remainingBudget;
    let remainingMatchingBasis = auction.remainingMatchingBasis;
    const matchingBasisLimit = bigNumberToBigInt(auctionInclusionPercent.times(auction.totalMatchingBasis));
    return ranked.map(bid => {
      const requestedReward = (bid.matchingBasis * BigInt(bid.latestBid)) / 100n;
      if (bid.latestBid === 0)
        return { ...bid, requestedReward, fundingEstimate: 0n, liquidRepaymentRewardRate: BigNumber(0) };

      const includedBasis = bid.matchingBasis < remainingMatchingBasis ? bid.matchingBasis : remainingMatchingBasis;
      remainingMatchingBasis -= includedBasis;

      const reward = (includedBasis * BigInt(bid.latestBid)) / 100n;
      const maximumBuyerBasis = bid.matchingBasis < matchingBasisLimit ? bid.matchingBasis : matchingBasisLimit;
      let liquidRepaymentRewardRate = BigNumber(0);
      if (maximumBuyerBasis > 0n) {
        liquidRepaymentRewardRate = BigNumber.minimum(BigNumber(reward).div(maximumBuyerBasis), 1);
      }
      let fundedReward = 0n;
      if (matchingBasisLimit > 0n) fundedReward = (reward * (auction.budget ?? 0n)) / matchingBasisLimit;
      const fundingEstimate = fundedReward < remainingBudget ? fundedReward : remainingBudget;
      remainingBudget -= fundingEstimate;
      return { ...bid, requestedReward, fundingEstimate, liquidRepaymentRewardRate };
    });
  }

  public static getBidAheadPercent(rankedBids: IStabilizerBuyBid[], ownerAccount: string) {
    const yourIndex = rankedBids.findIndex(bid => bid.ownerAccount === ownerAccount);
    if (yourIndex <= 0) return;

    const own = rankedBids[yourIndex];
    const ahead = rankedBids[yourIndex - 1];
    if (ahead.latestBid === 0) return;

    if (own.matchingBasis > ahead.matchingBasis) return ahead.latestBid;
    if (
      own.matchingBasis === ahead.matchingBasis &&
      toArgonAccountIdHex(own.ownerAccount).localeCompare(toArgonAccountIdHex(ahead.ownerAccount)) < 0
    )
      return ahead.latestBid;
    if (ahead.latestBid > 1) return ahead.latestBid - 1;
  }

  /** Queue absence after bidding closes establishes that allocation cannot award another bid. */
  public static async getSettledAuctions(client: ArgonCurrentQueryClient, admissionFrames: number[]) {
    if (!admissionFrames.length) return new Map<number, Auction>();

    const [queued, auctions] = await Promise.all([
      client.query.stabilizerBuys.auctionAllocationQueue.keys(),
      Promise.all(admissionFrames.map(async frame => client.query.stabilizerBuys.auctions(frame))),
    ]);
    if (!queued) throw new StabilizerBuysUnavailableError();
    const pendingFrames = new Set(queued.map(key => Number(BigInt(key.args[0].orderedId))));
    const settled = new Map<number, Auction>();
    for (const [index, auction] of auctions.entries()) {
      const frame = admissionFrames[index];
      if (!auction || pendingFrames.has(frame)) continue;
      settled.set(frame, auction);
    }

    return settled;
  }

  public static async buildBidTx(args: {
    client: ArgonClient;
    account: string;
    admissionFrame: number;
    rewardPercent: number;
  }) {
    const { client, account, admissionFrame, rewardPercent } = args;
    const transactions = client.tx as typeof client.tx | PreviousRuntimeSpec.Transactions<'promise'>;
    if (!('stabilizerBuys' in transactions) || !transactions.stabilizerBuys?.bid) {
      throw new StabilizerBuysUnavailableError();
    }

    const header = await client.rpc.chain.getHeader();
    const snapshot = runtimeClient(await client.raw.at(header.hash));
    const nextFrameId = await snapshot.query.miningSlot.nextFrameId();
    if (nextFrameId === null)
      throw new Error('The current admission frame is unavailable; retry once the chain updates.');

    const { positions } = await StabilizerBuy.getForAccount(snapshot, account);
    const position = positions.find(position => position.admissionFrame === admissionFrame);
    if (!position) throw new Error('No held purchase exists for this account and admission frame.');

    const error = position.getBidError({
      currentFrameId: Math.max(0, nextFrameId - 1),
      rewardPercent,
      maxPositiveBids: client.consts.stabilizerBuys.maxPositiveBids,
    });
    if (error) throw new Error(error);

    return transactions.stabilizerBuys.bid(admissionFrame, rewardPercent);
  }

  /** Fee preview does not require a held purchase or an open bid window. */
  public static async estimateBidFee({
    client,
    account,
    admissionFrame,
    rewardPercent,
  }: Parameters<typeof StabilizerBuy.buildBidTx>[0]): Promise<bigint> {
    const transactions = client.tx as typeof client.tx | PreviousRuntimeSpec.Transactions<'promise'>;
    if (!('stabilizerBuys' in transactions) || !transactions.stabilizerBuys?.bid) {
      throw new StabilizerBuysUnavailableError();
    }

    const fee = await transactions.stabilizerBuys.bid(admissionFrame, rewardPercent).paymentInfo(account);
    return fee.partialFee.toBigInt();
  }

  public get matchingBasis(): bigint {
    return bigNumberToBigInt(this.auction.matchingRate.times(this.purchase.capturedDiscount));
  }

  public get heldPrincipal(): bigint {
    return this.purchase.principal + this.liquidRepayments.reduce((sum, repayment) => sum + repayment.microgons, 0n);
  }

  public get requestedReward(): bigint {
    return bigNumberToBigInt(this.purchase.bidRate.times(this.matchingBasis));
  }

  public isBiddingOpen(currentFrameId: number): boolean {
    return currentFrameId === this.admissionFrame + 1 && this.auction.budget !== null;
  }

  public getBidError(args: {
    currentFrameId: number;
    rewardPercent: number;
    maxPositiveBids: number;
  }): string | undefined {
    const { currentFrameId, rewardPercent, maxPositiveBids } = args;
    if (!Number.isInteger(rewardPercent) || rewardPercent < 0 || rewardPercent > 100) {
      return 'Choose a whole bonus percentage from 0 to 100.';
    }
    if (!this.isBiddingOpen(currentFrameId))
      return 'Bidding is open only in the frame after purchase admission, once funding is reserved.';
    if (rewardPercent === 0) return;
    if (this.purchase.bidRate.times(100).eq(rewardPercent))
      return 'Choose a different bonus percentage to revise your bid.';
    if ((this.matchingBasis * BigInt(rewardPercent)) / 100n === 0n) return 'This bonus bid rounds to zero microgons.';
    if (this.purchase.positiveBidCount >= maxPositiveBids)
      return `This auction allows ${maxPositiveBids} positive bids, including revisions. You can still opt out.`;
  }

  /** Preview the refund high-water R: the cheapest quote in the native settlement window. */
  private static async readRepaymentHighWater(client: ArgonCurrentQueryClient, repayment: LiquidRepayment) {
    let high = BitcoinLock.getBestRedemptionRValue(repayment.purchaseRValue, repayment.priceWindow.rValueHighWater);
    if (repayment.priceWindow.nextFrame === null) return high;

    const firstFrame = Number(repayment.priceWindow.nextFrame);
    const maturity = repayment.admissionFrame + client.consts.stabilizerBuys.purchaseHoldFrames;
    const frameKeys = Array.from({ length: Math.max(0, maturity - firstFrame) }, (_, index) =>
      toHex(BigInt(firstFrame + index), { size: 8 }),
    );
    const frames = await client.query.bitcoinFissions.rValueHighWaterByFrame.multi(frameKeys);
    if (!frames) throw new Error('Liquid repayment price history is unavailable.');
    for (const frame of frames) {
      if (!frame) continue;
      if (frame.firstTick >= BigInt(repayment.purchaseTick)) {
        high = BitcoinLock.getBestRedemptionRValue(high, frame.rValue);
        continue;
      }
      if (frame.endTick !== null && frame.endTick < BigInt(repayment.purchaseTick)) continue;

      // Only the purchase's partial frame needs tick-level prices. Later frames use their highs.
      const query = client.query.stabilizerBuys.priceHistoryByTick;
      let startKey = query.key(toHex(BigInt(Math.max(repayment.purchaseTick - 1, 0)), { size: 8 }));
      let complete = false;
      while (!complete) {
        const observations = await query.entriesPaged({ args: [], pageSize: 256, startKey });
        if (!observations) throw new Error('Liquid repayment price history is unavailable.');
        if (!observations.length) break;
        for (const [key, observation] of observations) {
          startKey = query.key(key.args[0]);
          if (!observation) continue;
          const tick = BigInt(key.args[0]);
          if (frame.endTick !== null && tick > frame.endTick) {
            complete = true;
            break;
          }
          if (tick < BigInt(repayment.purchaseTick)) continue;
          if (observation.frame >= maturity) {
            complete = true;
            break;
          }
          high = BitcoinLock.getBestRedemptionRValue(high, observation.rValue);
        }
        if (observations.length < 256) break;
      }
    }
    return high;
  }
}
