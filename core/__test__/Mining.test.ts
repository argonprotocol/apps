import { beforeEach, describe, expect, it, vi } from 'vitest';
import BigNumber from 'bignumber.js';
import { projectMiningReturns, type IMiningFrameEstimate } from '../src/GlobalMiningStats.ts';
import { Mining, normalizeMiningSeatSlots, type IMiningAuctionSnapshot } from '../src/Mining.ts';
import { BotActivityType, type IHistoryFile } from '../src/interfaces/IHistoryFile.ts';
import { NetworkConfig } from '../src/NetworkConfig.ts';
import { encodeAddress, getOfflineRegistry } from '@argonprotocol/mainchain';
import { getBundledMetadata, runtimeClient } from '@argonprotocol/runtime-client';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateConstants } from '@polkadot/types/metadata/decorate';
import type { ArgonCurrentQueryClient } from '../src/MainchainClients.ts';

beforeEach(() => {
  NetworkConfig.setNetwork('mainnet');
  NetworkConfig.clearRuntimeOverride('mainnet');
});

describe('Mining auction bid activity', () => {
  it('rejects spec 161 before querying auction admission and accepts the pinned shared-budget runtime', async () => {
    const previousRegistry = new TypeRegistry();
    const previousMetadata = new Metadata(
      previousRegistry,
      Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-161'))![1],
    );
    previousRegistry.setMetadata(previousMetadata);
    const currentRegistry = getOfflineRegistry();
    const currentMetadata = new Metadata(currentRegistry, { metadata: { V16: currentRegistry.metadata } });
    const activation = vi.fn(async () => currentRegistry.createType('u64', 12));
    const previous = runtimeClient({
      consts: decorateConstants(previousRegistry, previousMetadata.asLatest, previousMetadata.version),
      query: { miningSlot: { auctionRulesStartAt: activation } },
    }) as unknown as ArgonCurrentQueryClient;
    await expect(Mining.assertRangeBidding(previous, 12)).rejects.toThrow('Upgrade the connected node before bidding');
    expect(activation).not.toHaveBeenCalled();

    const current = runtimeClient({
      consts: decorateConstants(currentRegistry, currentMetadata.asLatest, currentMetadata.version),
      query: { miningSlot: { auctionRulesStartAt: activation } },
    }) as unknown as ArgonCurrentQueryClient;
    await expect(Mining.assertRangeBidding(current, 12)).resolves.toBeUndefined();
    await expect(Mining.assertRangeBidding(current, 11)).rejects.toThrow('Range bidding activates at frame 12');
  });

  it('publishes funding identity for externally funded and self-funded winning bids', async () => {
    const registry = getOfflineRegistry();
    const funder = encodeAddress(new Uint8Array(32).fill(30));
    const miner = encodeAddress(new Uint8Array(32).fill(31));
    const registrations = registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
      { accountId: miner, externalFundingAccount: funder, bid: 100_000n },
      { accountId: funder, externalFundingAccount: null, bid: 90_000n },
    ]);
    const client = runtimeClient({
      registry,
      query: { miningSlot: { bidsForNextSlotCohort: async () => registrations } },
    }) as unknown as ArgonCurrentQueryClient;
    expect(await Mining.fetchWinningBids(client)).toMatchObject([
      { address: miner, fundingAddress: funder, microgonsPerSeat: 100_000n },
      { address: funder, fundingAddress: funder, microgonsPerSeat: 90_000n },
    ]);
  });

  it('funds shared wallet maxima without spending freezes, holds, or protected account reserves', async () => {
    const registry = getOfflineRegistry();
    const funder = encodeAddress(new Uint8Array(32).fill(10));
    const miners = [11, 12, 13].map(byte => encodeAddress(new Uint8Array(32).fill(byte)));
    const registrations = registry.createType(
      'Vec<ArgonPrimitivesBlockSealMiningRegistration>',
      miners.map(accountId => ({ accountId, externalFundingAccount: funder, bid: 100_000n })),
    );
    const standing = [2, 1, 3].map(submittedAt =>
      registry.createType('Option<PalletMiningSlotStandingBid>', {
        bid: 100_000n,
        max: 500_000n,
        fixed: false,
        submittedAt,
        position: 0,
      }),
    );
    let balance = { free: 300_000n, reserved: 100_000n, frozen: 220_000n };
    const client = runtimeClient({
      registry,
      consts: { balances: { existentialDeposit: 10_000n }, miningSlot: { bidIncrements: 10_000n } },
      query: {
        miningSlot: {
          bidsForNextSlotCohort: async () => registrations,
          standingBids: { multi: async () => standing },
        },
        system: {
          account: {
            multi: async () => [registry.createType('FrameSystemAccountInfo', { providers: 1, data: balance })],
          },
        },
      },
    }) as unknown as ArgonCurrentQueryClient;
    const bids = await client.query.miningSlot.bidsForNextSlotCohort();
    const { maxima, protectedBalances } = await Mining.fetchAuctionFunding({ client, bids, fundingAccountId: funder });
    expect(protectedBalances.get(funder)).toBe(120_000n);
    expect(miners.map(miner => maxima.get(miner)?.fundedMaxMicrogons)).toEqual([480_000n, 480_000n, 480_000n]);
    expect(maxima.get(miners[1])?.maxMicrogons).toBe(500_000n);

    balance.free = 0n;
    const depleted = await Mining.fetchAuctionFunding({ client, bids, fundingAccountId: funder });
    expect(depleted.protectedBalances.get(funder)).toBe(120_000n);

    balance = { free: 800_000n, reserved: 0n, frozen: 0n };
    const { maxima: funded } = await Mining.fetchAuctionFunding({ client, bids, fundingAccountId: funder });
    expect(miners.map(miner => funded.get(miner)?.fundedMaxMicrogons)).toEqual([500_000n, 500_000n, 500_000n]);
    balance.free = 0n;
    expect(
      (await Mining.fetchAuctionFunding({ client, bids, fundingAccountId: funder })).protectedBalances.get(funder),
    ).toBe(10_000n);
  });

  it('retains individual maximums and publishes shared wallet quantity limits', async () => {
    const registry = getOfflineRegistry();
    const funder = encodeAddress(new Uint8Array(32).fill(20));
    const miners = [21, 22, 23].map(byte => encodeAddress(new Uint8Array(32).fill(byte)));
    const registrations = registry.createType(
      'Vec<ArgonPrimitivesBlockSealMiningRegistration>',
      miners.map(accountId => ({ accountId, externalFundingAccount: funder, bid: 100_000n })),
    );
    const standing = miners.map((_, position) =>
      registry.createType('Option<PalletMiningSlotStandingBid>', {
        bid: 100_000n,
        max: 500_000n,
        fixed: false,
        submittedAt: 1,
        position,
      }),
    );
    let free = 410_000n;
    const client = runtimeClient({
      registry,
      consts: {
        balances: { existentialDeposit: 10_000n },
        miningSlot: { bidIncrements: 10_000n, sharedBidBudgetVersion: 1 },
      },
      query: {
        miningSlot: { bidsForNextSlotCohort: async () => registrations, standingBids: { multi: async () => standing } },
        system: {
          account: {
            multi: async () => [registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free } })],
          },
        },
      },
    });
    const bids = await client.query.miningSlot.bidsForNextSlotCohort();
    const funding = await Mining.fetchAuctionFunding({
      client: client as unknown as ArgonCurrentQueryClient,
      bids,
      fundingAccountId: funder,
    });
    expect(miners.map(miner => funding.maxima.get(miner))).toEqual(
      miners.map(() => ({ maxMicrogons: 500_000n, fundedMaxMicrogons: 500_000n })),
    );
    expect(funding.walletDemand).toEqual([{ fundingAddress: funder, maxima: [500_000n, 350_000n, 230_000n] }]);
    const auction: IMiningAuctionSnapshot = {
      frameId: 120,
      blockNumber: 24_000,
      seatCount: 3,
      seatGoal: 3,
      bidIncrement: 10_000n,
      minimumBid: 0n,
      micronotsPerSeat: 10_000n,
      availableMinerCount: 3,
      paidBids: [],
      fundedMicrogons: 0n,
      protectedMicrogons: 0n,
      rivalMaximums: funding.walletDemand.flatMap(wallet => wallet.maxima),
      isBiddingOpen: true,
    };
    expect(
      Mining.projectAuctionSeats({
        auction,
        capital: { microgons: 2_000_000n, micronots: 30_000n },
        maximumBid: 300_000n,
        minimumBid: 100_000n,
        estimatedTransactionFee: 1_000n,
      }),
    ).toEqual({
      estimatedSeats: 1,
      affordableSeats: 1,
      addSeatBid: 360_000n,
      removeSeatBid: 230_000n,
      fundingShortfall: { microgons: 0n, micronots: 0n },
    });
    free = 10_000n;
    const afterSpending = await Mining.fetchAuctionFunding({
      client: client as unknown as ArgonCurrentQueryClient,
      bids,
      fundingAccountId: funder,
    });
    expect(afterSpending.walletDemand?.[0].maxima).toEqual([300_000n, 150_000n, 100_000n]);
    expect(afterSpending.maxima.get(miners[0])?.maxMicrogons).toBe(500_000n);
  });

  it('can preserve two inexpensive paid floors instead of one expensive floor', () => {
    expect(
      Mining.calculateWalletBidDemand({
        bids: [
          { bid: 80n, max: 100n },
          { bid: 10n, max: 90n },
          { bid: 10n, max: 90n },
        ],
        balance: 100n,
        increment: 1n,
      }),
    ).toEqual([100n, 50n, 10n]);
  });

  it('knows accepted bids are zero in an empty auction without inferring missing attempts', () => {
    expect(Mining.summarizeBidHistory({ activities: [] }, 0)).toEqual({
      acceptedBidCount: 0,
    });
    expect(Mining.summarizeBidHistory(undefined, 0)).toEqual({
      acceptedBidCount: 0,
    });
    expect(Mining.summarizeBidHistory({ activities: [] }, 10)).toBeUndefined();
    expect(Mining.summarizeBidHistory({ activities: [] })).toBeUndefined();
  });

  it('counts every submitted bid, including rejected bids, while preserving the accepted maximum', () => {
    const history: IHistoryFile = {
      activities: [
        {
          id: 1,
          tick: 1,
          type: BotActivityType.BidsSubmitted,
          data: { submittedCount: 2, microgonsPerSeat: 20n, maxMicrogonsPerSeat: 40n, txFeePlusTip: 1n },
        },
        {
          id: 2,
          tick: 2,
          type: BotActivityType.BidsRejected,
          data: { submittedCount: 3, rejectedCount: 2, microgonsPerSeat: 15n, maxMicrogonsPerSeat: 30n },
        },
        {
          id: 3,
          tick: 3,
          type: BotActivityType.BidsRejected,
          data: { submittedCount: 4, rejectedCount: 4, microgonsPerSeat: 50n },
        },
      ],
    };
    expect(Mining.summarizeBidHistory(history, 9)).toEqual({
      submittedBidCount: 9,
      acceptedBidCount: 3,
      maximumMicrogons: 40n,
    });
    expect(Mining.summarizeBidHistory({ activities: history.activities.slice(2) }, 0)).toEqual({
      submittedBidCount: 4,
      acceptedBidCount: 0,
      maximumMicrogons: undefined,
    });
    // A stale network response must not replace recorded accepted bids with zero.
    expect(Mining.summarizeBidHistory(history, 0)).toEqual({
      submittedBidCount: 9,
      acceptedBidCount: 3,
      maximumMicrogons: 40n,
    });
    expect(Mining.summarizeBidHistory({ activities: history.activities.slice(1) })).toEqual({
      submittedBidCount: 7,
      acceptedBidCount: 1,
      maximumMicrogons: 30n,
    });
    expect(
      Mining.summarizeBidHistory({
        activities: [
          {
            id: 4,
            tick: 4,
            type: BotActivityType.BidsSubmitted,
            data: { submittedCount: 1, microgonsPerSeat: 15n, txFeePlusTip: 1n },
          },
        ],
      })?.maximumMicrogons,
    ).toBe(15n);
  });
});

describe('Mining auction seat projections', () => {
  const auction: IMiningAuctionSnapshot = {
    frameId: 120,
    blockNumber: 24_000,
    seatCount: 3,
    seatGoal: 3,
    bidIncrement: 1_000n,
    minimumBid: 0n,
    micronotsPerSeat: 10_000n,
    availableMinerCount: 3,
    paidBids: [],
    fundedMicrogons: 0n,
    protectedMicrogons: 0n,
    rivalMaximums: [2_000_000n, 900_000n, 500_000n],
    isBiddingOpen: true,
  };

  it('keeps stepping through auction seats with no ARGN or ARGNOT balance', () => {
    const input = {
      auction,
      capital: { microgons: 0n, micronots: 0n },
      maximumBid: 600_000n,
      minimumBid: 500_000n,
      estimatedTransactionFee: 100_000n,
    };
    const first = Mining.projectAuctionSeats(input);
    expect(first.addSeatBid).toBe(901_000n);
    expect(first.estimatedSeats).toBe(1);
    expect(first.affordableSeats).toBe(0);
    expect(first.fundingShortfall).toEqual({ microgons: 601_000n, micronots: 10_000n });
    const second = Mining.projectAuctionSeats({ ...input, maximumBid: first.addSeatBid! });
    expect(second.estimatedSeats).toBe(2);
    expect(second.addSeatBid).toBe(2_001_000n);
    expect(second.fundingShortfall).toEqual({ microgons: 2_002_000n, micronots: 20_000n });
    const third = Mining.projectAuctionSeats({ ...input, maximumBid: second.addSeatBid! });
    expect(third.estimatedSeats).toBe(3);
    expect(third.affordableSeats).toBe(0);
    expect(third.addSeatBid).toBeUndefined();
    expect(third.fundingShortfall).toEqual({ microgons: 6_303_000n, micronots: 30_000n });
  });

  it('limits the affordable count by the low bid, spendable capital, reserve, fees, and collateral', () => {
    const input = {
      auction: { ...auction, minimumBid: 1_200_000n, protectedMicrogons: 10_000n },
      capital: { microgons: 2_610_000n, micronots: 20_000n },
      maximumBid: 2_001_000n,
      minimumBid: 1_200_000n,
      estimatedTransactionFee: 100_000n,
    };
    expect(Mining.projectAuctionSeats(input)).toMatchObject({ affordableSeats: 2, estimatedSeats: 3 });
    expect(
      Mining.projectAuctionSeats({ ...input, capital: { ...input.capital, microgons: 2_609_999n } }),
    ).toMatchObject({ affordableSeats: 1, estimatedSeats: 3 });
    expect(Mining.projectAuctionSeats({ ...input, capital: { ...input.capital, micronots: 10_000n } })).toMatchObject({
      affordableSeats: 1,
      estimatedSeats: 3,
    });
    expect(
      Mining.projectAuctionSeats({ ...input, auction: { ...input.auction, minimumBid: 2_000_000n } }),
    ).toMatchObject({ affordableSeats: 1, estimatedSeats: 3 });
    expect(
      Mining.projectAuctionSeats({ ...input, capital: { microgons: 10_000_000n, micronots: 30_000n } }),
    ).toMatchObject({ affordableSeats: 2, estimatedSeats: 3 });

    const levels = Mining.projectAuctionCapital(input);
    expect(levels).toEqual([
      { seatCount: 0, microgons: 0n, micronots: 0n },
      { seatCount: 1, microgons: 1_310_000n, micronots: 10_000n },
      { seatCount: 2, microgons: 2_610_000n, micronots: 20_000n },
      { seatCount: 3, microgons: 6_313_000n, micronots: 30_000n },
    ]);
    expect(Mining.projectAuctionCapital({ ...input, maximumBid: 600_000n })).toEqual([levels[0]]);
    expect(Mining.projectAuctionCapital({ ...input, maximumBid: 600_000n, includeAllSeats: true })).toEqual(levels);
    // Suggested funds the upper estimate; the low bid still bounds the lower estimate.
    expect(Mining.projectAuctionSeats({ ...input, capital: levels.at(-1)! })).toMatchObject({
      affordableSeats: 2,
      estimatedSeats: 3,
      fundingShortfall: { microgons: 0n, micronots: 0n },
    });
  });

  it('prepares higher-cutoff seats while retaining paid escrow and the standing maximum budget', () => {
    const input = {
      auction: {
        ...auction,
        paidBids: [500_000n],
        fundedMicrogons: 500_000n,
        protectedMicrogons: 10_000n,
        availableMinerCount: 2,
        rivalMaximums: [2_000_000n, 900_000n],
      },
      maximumBid: 600_000n,
      estimatedTransactionFee: 100_000n,
      submittedMaximum: 600_000n,
    };
    expect(Mining.projectAuctionCapital(input)).toEqual([
      { seatCount: 0, microgons: 0n, micronots: 0n },
      { seatCount: 1, microgons: 110_000n, micronots: 0n },
    ]);
    expect(Mining.projectAuctionCapital({ ...input, includeAllSeats: true })).toEqual([
      { seatCount: 0, microgons: 0n, micronots: 0n },
      { seatCount: 1, microgons: 110_000n, micronots: 0n },
      { seatCount: 2, microgons: 1_412_000n, micronots: 10_000n },
      { seatCount: 3, microgons: 5_713_000n, micronots: 20_000n },
    ]);
  });

  it('steps to attainable seat counts when rival maximums tie', () => {
    const input = {
      auction: {
        ...auction,
        seatCount: 6,
        seatGoal: 6,
        availableMinerCount: 6,
        rivalMaximums: [900_000n, 800_000n, 700_000n, 700_000n, 500_000n, 400_000n],
      },
      capital: { microgons: 0n, micronots: 0n },
      maximumBid: 600_000n,
      minimumBid: 500_000n,
      estimatedTransactionFee: 1_000n,
    };
    const two = Mining.projectAuctionSeats(input);
    expect(two.estimatedSeats).toBe(2);
    expect(two.addSeatBid).toBe(701_000n);
    const four = Mining.projectAuctionSeats({ ...input, maximumBid: two.addSeatBid! });
    expect(four.estimatedSeats).toBe(4);
    expect(four.removeSeatBid).toBe(700_000n);
    expect(four.fundingShortfall).toEqual({ microgons: 2_808_000n, micronots: 40_000n });
    const reduced = Mining.projectAuctionSeats({ ...input, maximumBid: four.removeSeatBid! });
    expect(reduced.estimatedSeats).toBe(2);
    expect(four.addSeatBid).toBe(801_000n);
    const five = Mining.projectAuctionSeats({ ...input, maximumBid: four.addSeatBid! });
    expect(five.estimatedSeats).toBe(5);
    expect(five.addSeatBid).toBe(901_000n);
    const six = Mining.projectAuctionSeats({ ...input, maximumBid: five.addSeatBid! });
    expect(six.estimatedSeats).toBe(6);
    expect(six.addSeatBid).toBeUndefined();
  });

  it('includes an unfunded account reserve so the reported top-up clears the shortfall', () => {
    const input = {
      auction: { ...auction, protectedMicrogons: 10_000n },
      capital: { microgons: 0n, micronots: 0n },
      maximumBid: 600_000n,
      minimumBid: 500_000n,
      estimatedTransactionFee: 100_000n,
    };
    const projection = Mining.projectAuctionSeats(input);
    expect(projection.fundingShortfall).toEqual({ microgons: 611_000n, micronots: 10_000n });
    const funded = Mining.projectAuctionSeats({ ...input, capital: projection.fundingShortfall });
    expect(funded.estimatedSeats).toBe(projection.estimatedSeats);
    expect(funded.affordableSeats).toBe(1);
    expect(funded.fundingShortfall).toEqual({ microgons: 0n, micronots: 0n });
  });

  it('tops up a shared submitted maximum after the seat goal is met, without rounding or double counting escrow', () => {
    const input = {
      auction: {
        ...auction,
        seatGoal: 2,
        paidBids: [100_000n, 100_000n],
        fundedMicrogons: 200_000n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [],
      },
      capital: { microgons: 100_001n, micronots: 0n },
      maximumBid: 500_000n,
      minimumBid: 0n,
      estimatedTransactionFee: 100_000n,
      submittedMaximum: 500_000n,
    };
    const projection = Mining.projectAuctionSeats(input);
    expect(projection.estimatedSeats).toBe(2);
    expect(projection.fundingShortfall).toEqual({ microgons: 209_999n, micronots: 0n });
    expect(
      Mining.projectAuctionSeats({
        ...input,
        capital: { microgons: input.capital.microgons + projection.fundingShortfall.microgons, micronots: 0n },
      }).fundingShortfall,
    ).toEqual({ microgons: 0n, micronots: 0n });
    expect(
      Mining.projectAuctionSeats({ ...input, capital: { microgons: 0n, micronots: 0n } }).fundingShortfall,
    ).toEqual({ microgons: 310_000n, micronots: 0n });
    expect(Mining.projectAuctionCapital(input)).toEqual([
      { seatCount: 0, microgons: 0n, micronots: 0n },
      { seatCount: 1, microgons: 310_000n, micronots: 0n },
      { seatCount: 2, microgons: 310_000n, micronots: 0n },
    ]);
  });

  it('prices one extra seat above its competing cutoff and one fewer below it', () => {
    const input = {
      auction,
      capital: { microgons: 10_000_000n, micronots: 30_000n },
      maximumBid: 600_000n,
      minimumBid: 500_000n,
      estimatedTransactionFee: 100_000n,
    };
    expect(Mining.projectAuctionSeats(input)).toEqual({
      estimatedSeats: 1,
      affordableSeats: 1,
      addSeatBid: 901_000n,
      removeSeatBid: 500_000n,
      fundingShortfall: { microgons: 0n, micronots: 0n },
    });
    expect(Mining.projectAuctionSeats({ ...input, maximumBid: 901_000n })).toEqual({
      estimatedSeats: 2,
      affordableSeats: 1,
      addSeatBid: 2_001_000n,
      removeSeatBid: 900_000n,
      fundingShortfall: { microgons: 0n, micronots: 0n },
    });
    expect(
      Mining.projectAuctionSeats({ ...input, maximumBid: 901_000n, minimumBid: 901_000n }).removeSeatBid,
    ).toBeUndefined();
    expect(Mining.projectAuctionSeats({ ...input, auction: { ...auction, isBiddingOpen: false } })).toEqual({
      estimatedSeats: 1,
      affordableSeats: 1,
      fundingShortfall: { microgons: 0n, micronots: 0n },
    });
  });

  it('funds existing seats at a higher custom low bid using the increase and fees, without new collateral', () => {
    const input = {
      auction: {
        ...auction,
        paidBids: [1_050_000n],
        fundedMicrogons: 1_050_000n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [2_000_000n, 900_000n],
      },
      capital: { microgons: 0n, micronots: 0n },
      maximumBid: 600_000n,
      minimumBid: 1_050_000n,
      estimatedTransactionFee: 100_000n,
    };
    expect(Mining.projectAuctionSeats(input)).toEqual({
      estimatedSeats: 1,
      affordableSeats: 1,
      addSeatBid: 1_050_000n,
      removeSeatBid: undefined,
      fundingShortfall: { microgons: 0n, micronots: 0n },
    });
    const customBidInput = {
      ...input,
      auction: { ...input.auction, minimumBid: 1_200_000n },
      maximumBid: 1_200_000n,
      minimumBid: 1_200_000n,
    };
    expect(Mining.projectAuctionSeats(customBidInput)).toMatchObject({ affordableSeats: 0, estimatedSeats: 2 });
    const heldSeats = {
      ...customBidInput,
      auction: { ...customBidInput.auction, seatGoal: 1, availableMinerCount: 0 },
    };
    expect(Mining.projectAuctionSeats(heldSeats)).toMatchObject({
      estimatedSeats: 1,
      affordableSeats: 0,
      fundingShortfall: { microgons: 260_000n, micronots: 0n },
    });
    expect(Mining.projectAuctionSeats({ ...heldSeats, capital: { microgons: 260_000n, micronots: 0n } })).toMatchObject(
      {
        affordableSeats: 1,
        fundingShortfall: { microgons: 0n, micronots: 0n },
      },
    );
    // Two seats cost 2.40, plus fees for admission and raising the paid seat, and the reserve, less 1.05 escrow.
    expect(
      Mining.projectAuctionSeats({ ...customBidInput, capital: { microgons: 1_559_999n, micronots: 10_000n } }),
    ).toMatchObject({ affordableSeats: 1, estimatedSeats: 2 });
    expect(
      Mining.projectAuctionSeats({ ...customBidInput, capital: { microgons: 1_560_000n, micronots: 10_000n } }),
    ).toMatchObject({ affordableSeats: 2, estimatedSeats: 2 });
  });

  it('cannot use another retained seat’s escrow to pay for a custom-low increase', () => {
    const input = {
      auction: {
        ...auction,
        seatCount: 2,
        seatGoal: 2,
        availableMinerCount: 0,
        minimumBid: 1_500_000n,
        paidBids: [1_000_000n, 1_000_000n],
        fundedMicrogons: 2_000_000n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [],
      },
      capital: { microgons: 110_000n, micronots: 0n },
      maximumBid: 5_000_000n,
      minimumBid: 1_500_000n,
      estimatedTransactionFee: 100_000n,
    };
    expect(Mining.projectAuctionSeats(input)).toMatchObject({
      estimatedSeats: 2,
      affordableSeats: 0,
      fundingShortfall: { microgons: 1_100_000n, micronots: 0n },
    });
    expect(Mining.projectAuctionSeats({ ...input, capital: { microgons: 610_000n, micronots: 0n } })).toMatchObject({
      affordableSeats: 1,
    });
    expect(Mining.projectAuctionSeats({ ...input, capital: { microgons: 1_210_000n, micronots: 0n } })).toMatchObject({
      affordableSeats: 2,
      fundingShortfall: { microgons: 0n, micronots: 0n },
    });
    expect(
      Mining.projectAuctionSeats({
        ...input,
        auction: { ...input.auction, paidBids: [1_000_000n, 2_000_000n], fundedMicrogons: 3_000_000n },
        capital: { microgons: 10_000n, micronots: 0n },
      }),
    ).toMatchObject({ affordableSeats: 1, fundingShortfall: { microgons: 600_000n, micronots: 0n } });
  });

  it('warns that admission fees require spendable capital even when paid escrow can fund replacement seats', () => {
    const input = {
      auction: {
        ...auction,
        seatCount: 2,
        seatGoal: 2,
        paidBids: [100_000n],
        fundedMicrogons: 100_000n,
        protectedMicrogons: 10_000n,
        rivalMaximums: [10_000n],
      },
      capital: { microgons: 10_000n, micronots: 30_000n },
      maximumBid: 10_000n,
      minimumBid: 100_000n,
      estimatedTransactionFee: 1_000n,
    };
    const current = Mining.projectAuctionSeats(input);
    expect(current.addSeatBid).toBe(100_000n);
    expect(current.estimatedSeats).toBe(1);
    expect(current.affordableSeats).toBe(1);
    expect(current.fundingShortfall).toEqual({ microgons: 0n, micronots: 0n });
    expect(Mining.projectAuctionSeats({ ...input, maximumBid: current.addSeatBid! })).toMatchObject({
      estimatedSeats: 2,
      affordableSeats: 1,
      fundingShortfall: { microgons: 2_000n, micronots: 0n },
    });
  });

  it('accounts for the shared wallet budget when replacing expensive paid seats', () => {
    const result = Mining.projectAuctionSeats({
      auction: {
        ...auction,
        seatCount: 4,
        seatGoal: 4,
        bidIncrement: 10_000n,
        availableMinerCount: 2,
        paidBids: [80_000n, 10_000n, 10_000n],
        fundedMicrogons: 100_000n,
        rivalMaximums: [10_000n],
      },
      capital: { microgons: 5_000n, micronots: 20_000n },
      maximumBid: 100_000n,
      minimumBid: 80_000n,
      estimatedTransactionFee: 1_000n,
    });
    expect(result.estimatedSeats).toBe(4);
    expect(result.affordableSeats).toBe(3);
    expect(result.fundingShortfall).toEqual({ microgons: 0n, micronots: 0n });
  });
});

describe('Mining seat slot construction', () => {
  it('uses the next cohort size only for the upcoming auction slot', async () => {
    const api = {
      query: {
        miningSlot: {
          minersByCohort: {
            entries: vi.fn().mockResolvedValue([
              [
                createCohortKey(1),
                [
                  createMember('miner-1'),
                  { ...createMember('miner-2'), externalFundingAccount: 'other-funding-account' },
                ],
              ],
              [createCohortKey(13), [{ ...createMember('miner-3'), externalFundingAccount: undefined }]],
            ]),
          },
          bidsForNextSlotCohort: vi.fn().mockResolvedValue([createBid(13, 'bidder-1')]),
          nextCohortSize: vi.fn().mockResolvedValue(17),
          nextFrameId: vi.fn().mockResolvedValue(13),
        },
      },
    };

    const slots = await Mining.fetchMiningSeats('managed-account', api as any);
    const slotsById = new Map(slots.map(slot => [slot.slotId, slot]));

    expect(slotsById.get(1)?.seats).toHaveLength(10);
    expect(slotsById.get(3)?.seats).toHaveLength(17);
    expect(slotsById.get(7)?.seats).toHaveLength(10);
    expect(
      slotsById
        .get(1)
        ?.seats.slice(0, 2)
        .map(seat => seat.miner),
    ).toMatchObject([
      { address: 'miner-1', fundingAddress: 'managed-account', isOurs: true },
      { address: 'miner-2', fundingAddress: 'other-funding-account', isOurs: false },
    ]);
    expect(slotsById.get(3)?.seats[0].miner).toMatchObject({
      address: 'miner-3',
      fundingAddress: 'miner-3',
      isOurs: false,
    });
  });

  it('trims legacy empty seats to the ten-seat minimum outside the auction slot', () => {
    const occupiedSeat = { miner: { address: 'miner-1' }, bid: null };
    const emptySeat = { miner: null, bid: null };
    const legacySeats = [occupiedSeat, ...Array.from({ length: 16 }, () => emptySeat)];
    const slots = [
      { slotId: 0, seats: [...legacySeats] },
      { slotId: 1, seats: [...legacySeats] },
    ] as any;

    const normalized = normalizeMiningSeatSlots(slots, 0);

    expect(normalized.map(slot => slot.seats.length)).toEqual([17, 10]);
  });
});

describe('Mining network returns', () => {
  it('applies the miner cut to bootstrap ARGN rewards', async () => {
    const mining = new Mining({} as any);
    const api = {
      consts: { blockRewards: { startingArgonsPerBlock: 11n, minerPayoutPercent: new BigNumber(0.5) } },
    };
    await expect(mining.fetchMicrogonsPerBlockForMiner(api as any, 1)).resolves.toBe(5n);
  });

  it.each([
    { start: 102, end: 109, expected: 14n },
    { start: 109, end: 114, expected: 19n },
    { start: 114, end: 123, expected: 21n },
    { start: 122, end: 125, expected: 3n },
  ])(
    'sums the ARGNOT schedule over growth and halving boundaries: $start to $end',
    async ({ start, end, expected }) => {
      NetworkConfig.setRuntimeOverride('mainnet', { genesisTick: 101, ticksBetweenFrames: 4 });
      const api = {
        consts: {
          blockRewards: {
            startingOwnershipTokensPerBlock: 3n,
            incrementalGrowth: [2n, 3n, 9n],
            halvingBeginTicks: 9,
            halvingTicks: 6,
            minerPayoutPercent: new BigNumber(0.5),
          },
        },
      };
      const mining = new Mining({} as any);
      // Raw rewards at elapsed ticks 0..2, 3..5, 6..8, 9..14, 15..20, 21.. are 3,5,7,9,4,3.
      // Apply the miner cut per block (1,2,3,4,2,1) before summing, as the runtime does.
      await expect(mining.minimumMicronotsMinedDuringTickRange(start, end, api as any)).resolves.toBe(expected);
    },
  );

  it('returns no aggregate block rewards when there are no active miners', async () => {
    const api = {
      query: {
        blockRewards: {
          blockRewardsByCohort: vi.fn().mockResolvedValue([]),
        },
        miningSlot: {
          activeMinersCount: vi.fn().mockResolvedValue(0),
          minersByCohort: {
            entries: vi.fn().mockResolvedValue([]),
          },
        },
      },
    };
    const mining = new Mining({
      prunedClientPromise: Promise.resolve(api),
      prunedClientOrArchivePromise: Promise.resolve(api),
    } as any);

    await expect(mining.fetchAggregateBlockRewards(api as any)).resolves.toEqual({
      microgons: 0n,
      micronots: 0n,
    });
  });

  it.each(['mainnet', 'dev-docker'] as const)(
    'sells mined ARGNOT daily and annualizes ten financial days on %s',
    network => {
      NetworkConfig.setNetwork(network);
      const unit = 1_000_000n;
      const cohort = {
        startingFrameId: 1,
        seatCount: 1,
        bidCosts: 5n * unit,
        micronotsStaked: 2n * unit,
        blockRewards: { microgons: 10n * unit, micronots: 10n * unit },
      };
      const days = new Map([
        [1, frameEstimate(1, unit, 10n * unit)],
        [2, frameEstimate(2, unit, 10n * unit)],
        [3, frameEstimate(3, unit, unit)],
      ]);
      const input = {
        cohorts: [cohort],
        frameEstimates: days,
        currentFrameId: 3,
        currentPrice: unit,
        mintedByCohort: {},
      };
      const quote = projectMiningReturns(input);
      // Two daily sales at10 plus eight forecast sales at1, and10 scheduled ARGN.
      expect(quote.aggregatedBlockRewards).toBe(38n * unit);
      expect(quote.investedCapital).toBe(25n * unit);
      expect(quote.projectedProfit).toBe(33n * unit);
      expect(quote.averageAPY / (((58 / 25) ** 36.5 - 1) * 100)).toBeCloseTo(1, 12);
      expect(projectMiningReturns({ ...input, currentPrice: 2n * unit }).aggregatedBlockRewards).toBe(46n * unit);
      // More competition today changes future per-seat income, preserving completed sales.
      days.set(3, frameEstimate(3, unit / 2n, unit));
      expect(projectMiningReturns(input).aggregatedBlockRewards).toBe(34n * unit);
      days.set(3, frameEstimate(3, unit, unit));
      days.set(4, frameEstimate(4, unit, unit));
      expect(projectMiningReturns({ ...input, currentFrameId: 4 }).aggregatedBlockRewards).toBe(38n * unit);
      const minted = projectMiningReturns({ ...input, mintedByCohort: { 1: 7n * unit } });
      expect(minted.projectedProfit).toBe(40n * unit);
      expect(projectMiningReturns({ ...input, mintedByCohort: { 1: 7n * unit } }).projectedProfit).toBe(
        minted.projectedProfit,
      );
    },
  );

  it('keeps earlier daily reward rates instead of averaging a changed schedule over the term', () => {
    const unit = 1_000_000n;
    const quote = projectMiningReturns({
      cohorts: [
        {
          startingFrameId: 1,
          seatCount: 1,
          bidCosts: unit,
          micronotsStaked: 0n,
          blockRewards: { microgons: 0n, micronots: 0n },
        },
      ],
      frameEstimates: new Map([
        [1, frameEstimate(1, 10n * unit, 10n * unit)],
        [2, frameEstimate(2, 10n * unit, 10n * unit)],
        [3, frameEstimate(3, unit, unit)],
      ]),
      currentFrameId: 3,
      currentPrice: unit,
      mintedByCohort: {},
    });
    expect(quote.aggregatedBlockRewards).toBe(208n * unit);
  });

  it('returns zero rates for an empty network or a free seat', () => {
    const input = {
      frameEstimates: new Map([[1, frameEstimate(1, 0n, 0n)]]),
      currentFrameId: 1,
      currentPrice: 0n,
      mintedByCohort: {},
    };
    for (const cohorts of [
      [],
      [
        {
          startingFrameId: 1,
          seatCount: 1,
          bidCosts: 0n,
          micronotsStaked: 0n,
          blockRewards: { microgons: 100n, micronots: 0n },
        },
      ],
    ]) {
      const quote = projectMiningReturns({ ...input, cohorts });
      expect(quote.averageAPR).toBe(0);
      expect(quote.averageAPY).toBe(0);
    }
  });
});

function createCohortKey(startingFrameId: number) {
  return { args: [startingFrameId] };
}

function createMember(address: string) {
  return {
    accountId: address,
    externalFundingAccount: 'managed-account',
    bid: 100n,
    argonots: 50n,
    authorityKeys: { grandpa: `grandpa-${address}`, blockSealAuthority: `seal-${address}` },
  };
}

function createBid(startingFrameId: number, address: string) {
  return {
    startingFrameId,
    accountId: address,
    bid: 200n,
    argonots: 75n,
  };
}

function frameEstimate(frameId: number, micronotsPerSeat: bigint, argonotPrice: bigint): IMiningFrameEstimate {
  return {
    frameId,
    blockNumber: frameId,
    blockHash: `0x${frameId.toString(16).padStart(64, '0')}`,
    micronotsPerSeat,
    argonotPrice,
  };
}
