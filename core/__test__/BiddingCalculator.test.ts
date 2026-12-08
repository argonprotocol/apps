import { describe, expect, it, vi } from 'vitest';
import BiddingCalculator from '../src/BiddingCalculator.ts';
import BiddingCalculatorData from '../src/BiddingCalculatorData.ts';
import { BiddingRulesSchema, MicronotPriceChangeType } from '../src/interfaces/IBiddingRules.ts';
import type { Mining } from '../src/Mining.ts';
import type { MiningFrames } from '../src/MiningFrames.ts';

const defaultRules = BiddingRulesSchema.parse({
  argonCirculationGrowthPctMin: 0,
  argonCirculationGrowthPctMax: 0,
  argonotPriceChangeType: MicronotPriceChangeType.Between,
  argonotPriceChangePctMin: 0,
  argonotPriceChangePctMax: 0,
  minimumTenDayReturnPct: 2,
  initialCapitalCommitment: 2_040_000n,
  initialMicrogonRequirement: 0n,
  initialMicronotRequirement: 0n,
});

it('projects capital and returns at the maximum bid', () => {
  const rules = { ...defaultRules };
  const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
  Object.assign(data, {
    microgonsToMineThisSeat: 1_122_000n,
    currentMicronotsForBid: 10_000n,
    maxPossibleMiningSeatCount: 10,
    microgonExchangeRateTo: { USD: 1_000_000n, ARGNOT: 2_000_000n },
  });
  const calculator = new BiddingCalculator(data, rules);
  calculator.calculateBidAmounts();

  expect(calculator.maximumBidAmount).toBe(1_000_000n);
  expect(calculator.calculateTenDayYield()).toBe(2);
  expect(calculator.maximumBidAPY).toBeCloseTo((1.02 ** 36.5 - 1) * 100);
  expect(calculator.runProjections(rules)).toEqual({
    estimatedSeats: 2,
    microgonRequirement: 2_000_000n,
    micronotRequirement: 20_000n,
    capitalCommitment: 2_040_000n,
  });
  // A formerly large goal cannot force funding above the explicit capital budget.
  const retiredRules = BiddingRulesSchema.parse({
    ...rules,
    seatGoalType: 'Max',
    seatGoalCount: 100,
    seatGoalPercent: 100,
    seatGoalInterval: 'Frame',
  });
  expect(retiredRules).not.toHaveProperty('seatGoalCount');
  expect(calculator.runProjections(retiredRules).estimatedSeats).toBe(2);
  expect(calculator.runProjections({ ...retiredRules, initialCapitalCommitment: 0n }).estimatedSeats).toBe(0);

  // Dashboard returns use the observed auction price without changing the configured ceiling.
  expect(calculator.calculateTenDayYield(900_000n)).toBe(12.2);
  expect(calculator.calculateTenDayYield(2_000_000n)).toBe(-46.57);
  expect(calculator.calculateAPY(2_000_000n)).toBeCloseTo(-46.57, 8);
  expect(calculator.maximumBidAmount).toBe(1_000_000n);

  // Old saved fast rates cannot influence the single expected-growth estimate.
  rules.argonCirculationGrowthPctMax = 500;
  rules.argonotPriceChangePctMax = 500;
  data.microgonsInCirculation = 500_000_000n;
  data.micronotsToMineThisSeat = 10_000n;
  calculator.calculateBidAmounts();

  expect(calculator.expectedGrowthRewards).toBe(1_142_000n);
  expect(calculator.maximumBidAmount).toBe(1_010_000n);
  expect(calculator.calculateTenDayYield()).toBe(2.88);
  expect(calculator.maximumBidAPY).toBeCloseTo((1.0288 ** 36.5 - 1) * 100);
});

it.each([
  { minimumTenDayReturnPct: 0, maximum: 10_900_000n },
  { minimumTenDayReturnPct: 10, maximum: 9_900_000n },
  { minimumTenDayReturnPct: 50, maximum: 7_230_000n },
  { minimumTenDayReturnPct: 50.23, maximum: 7_220_000n },
  { minimumTenDayReturnPct: 100, maximum: 5_400_000n },
  { minimumTenDayReturnPct: 100_000, maximum: 0n },
])('derives the ceiling from a $minimumTenDayReturnPct% minimum net return', ({ minimumTenDayReturnPct, maximum }) => {
  const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
  data.microgonsToMineThisSeat = 11_000_000n;
  const rules = { ...defaultRules, minimumTenDayReturnPct };
  const calculator = new BiddingCalculator(data, rules);
  calculator.calculateBidAmounts();
  expect(calculator.maximumBidAmount).toBe(maximum);
  if (maximum > 0n) {
    // The bid plus fees must satisfy the target before display rounding, including fractional bids.
    expect(Number(11_000_000n * 100n)).toBeGreaterThanOrEqual(
      Number(maximum + data.estimatedTransactionFee) * (100 + minimumTenDayReturnPct),
    );
    expect(Number(11_000_000n * 100n)).toBeLessThan(
      Number(maximum + data.allowedBidIncrementMicrogons + data.estimatedTransactionFee) *
        (100 + minimumTenDayReturnPct),
    );
  }
});

it('keeps the saved return target while projections change the calculated ceiling', () => {
  const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
  data.microgonsToMineThisSeat = 3_000_000n;
  const rules = { ...defaultRules, minimumTenDayReturnPct: 50 };
  const calculator = new BiddingCalculator(data, rules);
  const editableRules = calculator.createEditableRules();
  expect(calculator.maximumBidAmount).toBe(1_900_000n);
  calculator.updateBiddingRules(editableRules);
  data.microgonsToMineThisSeat = 6_000_000n;
  calculator.calculateBidAmounts();
  expect(calculator.maximumBidAmount).toBe(3_900_000n);
  expect(editableRules.minimumTenDayReturnPct).toBe(50);
});

it('accounts for projected collateral losses and waits when rewards cannot meet the target', () => {
  const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
  Object.assign(data, {
    microgonsToMineThisSeat: 3_000_000n,
    currentMicronotsForBid: 1_000_000n,
    microgonExchangeRateTo: { USD: 1_000_000n, ARGNOT: 1_000_000n },
  });
  const calculator = new BiddingCalculator(data, {
    ...defaultRules,
    minimumTenDayReturnPct: 50,
    argonotPriceChangePctMin: -100,
  });
  calculator.calculateBidAmounts();
  expect(calculator.maximumBidAmount).toBe(900_000n);
  expect(calculator.calculateTenDayYield()).toBe(50);
  data.microgonsToMineThisSeat = 1_000_000n;
  calculator.calculateBidAmounts();
  expect(calculator.maximumBidAmount).toBe(0n);
});

it('breaks down ten-day rewards and derives bids from the selected return', () => {
  const rules = { ...defaultRules };
  const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
  Object.assign(data, {
    microgonsToMineThisSeat: 1_000_000n,
    micronotsToMineThisSeat: 2_000_000n,
    currentMicronotsForBid: 1_000_000n,
    microgonsInCirculation: 1_000_000_000n,
    maxPossibleMiningSeatCount: 100,
    microgonExchangeRateTo: { USD: 1_000_000n, ARGNOT: 3_000_000n },
    allowedBidIncrementMicrogons: 1_000n,
  });
  const calculator = new BiddingCalculator(data, rules);
  calculator.calculateBidAmounts();
  expect(calculator.rewardProjection).toEqual({
    baseMicrogons: 1_000_000n,
    baseMicronots: 2_000_000n,
    mintedMicrogons: 0n,
    argonotValueMicrogons: 6_000_000n,
    totalMicrogons: 7_000_000n,
    projectedCirculationMicrogons: 1_000_000_000n,
    projectedArgonotPriceMicrogons: 3_000_000n,
  });
  rules.minimumTenDayReturnPct = 0;
  calculator.calculateBidAmounts();
  expect(calculator.maximumBidAmount).toBe(6_900_000n);
  expect(calculator.calculateAPY()).toBe(0);

  // 100% annual growth contributes only ten days of compounded minting, not a full year.
  rules.argonCirculationGrowthPctMin = 100;
  const mintingPerSeat = Math.floor((1_000_000_000 * (2 ** (10 / 365) - 1)) / 100);
  expect(calculator.rewardProjection.mintedMicrogons).toBe(BigInt(mintingPerSeat));
  rules.argonCirculationGrowthPctMin = 0;
  rules.argonotPriceChangePctMin = -100;
  expect(calculator.rewardProjection.argonotValueMicrogons).toBe(0n);
  calculator.calculateBidAmounts();
  expect(calculator.maximumBidAmount).toBe(0n);
  expect(calculator.calculateAPY(0n)).toBeLessThan(0);
});

it('converts a projected term-end Argonot price into the same annual assumption', () => {
  const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
  data.microgonExchangeRateTo.ARGNOT = 3_000_000_000n;
  const calculator = new BiddingCalculator(data, { ...defaultRules });
  for (const annualChange of [-100, -25, 0, 100]) {
    const projectedPrice = calculator.projectArgonotPrice(annualChange);
    expect(calculator.annualArgonotPriceChange(projectedPrice)).toBeCloseTo(annualChange, 3);
  }
  // A positive term-end price must not round to the -100% annual rate and silently become zero.
  expect(calculator.annualArgonotPriceChange(750_000_000n)).toBeUndefined();
  expect(calculator.annualArgonotPriceChange(10n ** 30n)).toBeUndefined();
  data.microgonExchangeRateTo.ARGNOT = 0n;
  expect(calculator.annualArgonotPriceChange(1_000_000n)).toBeUndefined();
});

describe('BiddingCalculator loading', () => {
  it('notifies subscribers only after bid amounts are calculated', async () => {
    let resolveFrameLoad!: () => void;
    const loadedFrameIdPromise = new Promise<number>(resolve => {
      resolveFrameLoad = () => resolve(1);
    });
    const calculator = new BiddingCalculator(
      {
        loadedFrameIdPromise,
        load: async () => await loadedFrameIdPromise,
        miningFrames: {
          load: vi.fn().mockResolvedValue(undefined),
          onFrameId: (callback: (frameId: number) => Promise<void> | void) => {
            void callback(1);
            return { unsubscribe: vi.fn() };
          },
        },
      } as any,
      {} as any,
    );
    vi.spyOn(calculator, 'calculateBidAmounts').mockImplementation(() => {
      calculator.maximumBidAmount = 5n;
    });
    const observedMaximumBids: (bigint | undefined)[] = [];

    calculator.onLoad(() => observedMaximumBids.push(calculator.maximumBidAmount));
    const load = calculator.load();
    await Promise.resolve();
    resolveFrameLoad();
    await load;
    await Promise.resolve();

    expect(observedMaximumBids).toEqual([5n]);
  });

  it('keeps the frame subscription after a later frame load failure', async () => {
    const error = new Error('Unable to retrieve header and parent from supplied hash');
    const load = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);
    const unsubscribe = vi.fn();
    let onFrame: (frameId: number) => Promise<void> | void = () => undefined;
    const onFrameId = vi.fn((callback: typeof onFrame) => {
      onFrame = callback;
      void callback(1);
      return { unsubscribe };
    });
    const calculator = new BiddingCalculator(
      {
        load,
        miningFrames: {
          load: vi.fn().mockResolvedValue(undefined),
          onFrameId,
        },
      } as any,
      {} as any,
    );
    const calculateBidAmounts = vi.spyOn(calculator, 'calculateBidAmounts').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await calculator.load();
    await onFrame(2);
    await onFrame(3);

    expect(unsubscribe).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(3);
    expect(calculateBidAmounts).toHaveBeenCalledTimes(2);
    expect(consoleError).toHaveBeenCalledWith('Error loading bidding calculator frame', error);

    consoleError.mockRestore();
  });

  it('allows a later load to retry after a frame load failure', async () => {
    const error = new Error('Unable to retrieve header and parent from supplied hash');
    const load = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);
    const unsubscribeFirst = vi.fn();
    const unsubscribeSecond = vi.fn();
    const onFrameId = vi.fn((callback: (frameId: number) => Promise<void> | void) => {
      void callback(1);
      return { unsubscribe: onFrameId.mock.calls.length === 1 ? unsubscribeFirst : unsubscribeSecond };
    });
    const calculator = new BiddingCalculator(
      {
        load,
        miningFrames: {
          load: vi.fn().mockResolvedValue(undefined),
          onFrameId,
        },
      } as any,
      {} as any,
    );
    vi.spyOn(calculator, 'calculateBidAmounts').mockImplementation(() => undefined);

    await expect(calculator.load()).rejects.toBe(error);
    await expect(calculator.load()).resolves.toBeUndefined();

    expect(load).toHaveBeenCalledTimes(2);
    expect(onFrameId).toHaveBeenCalledTimes(2);
    expect(unsubscribeFirst).toHaveBeenCalledOnce();
  });
});
