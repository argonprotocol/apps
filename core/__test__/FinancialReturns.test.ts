import { describe, expect, it } from 'vitest';
import {
  calculateAggregateReturn,
  calculateAnnualPercentageRate,
  calculateAnnualPercentageYield,
  calculateModifiedDietzReturn,
  calculatePerformanceReturn,
} from '../src/FinancialReturns.ts';
import { calculateAPY, calculateProfitPct } from '../src/utils.ts';

describe('FinancialReturns', () => {
  it.each([86_400_000, 20_000])(
    'annualizes an agreed term instead of elapsed time with a %i ms financial day',
    dayMillis => {
      for (const elapsedDays of [3, 15, 45]) {
        const result = calculatePerformanceReturn(
          [
            {
              startingDate: 0,
              startingCapital: 110n,
              endingCapital: 165n,
              termDays: 30,
              capitalFlows: [
                { amount: 100n, occurredAt: 0 },
                { amount: 10n, occurredAt: 2 * dayMillis },
              ],
            },
          ],
          { now: new Date(elapsedDays * dayMillis), dayMillis },
        );
        expect(result.apy).toBeCloseTo((Math.pow(165 / 110, 365 / 30) - 1) * 100);
        expect(result.apr).toBeCloseTo(0.5 * (365 / 30) * 100);
        expect(result.eligibleCapitalInvested).toBe(110n);
        expect(result.totalProfits).toBe(55n);
      }
    },
  );

  it('retains earned returns while an agreed term is unknown', () => {
    const result = calculatePerformanceReturn(
      [{ startingDate: 0, startingCapital: 100n, endingCapital: 110n, termDays: null }],
      { now: new Date(86_400_000) },
    );
    expect(result.percent).toBe(10);
    expect(result.totalProfits).toBe(10n);
    expect(result.apr).toBeUndefined();
    expect(result.apy).toBeUndefined();
  });

  it('aggregates undated positions by total capital instead of averaging participant returns', () => {
    expect(
      calculateAggregateReturn([
        { startingCapital: 100n, endingCapital: 200n },
        { startingCapital: 900n, endingCapital: 900n },
      ]),
    ).toEqual({
      basisPoints: 1_000n,
      percent: 10,
      eligibleCapitalInvested: 1_000n,
      totalProfits: 100n,
    });
  });

  it('aggregates realized income and current position value against eligible invested capital', () => {
    const now = new Date('2026-01-11T00:00:00Z');
    const result = calculatePerformanceReturn(
      [
        {
          startingDate: new Date('2026-01-01T00:00:00Z'),
          startingCapital: 1_000n,
          endingCapital: 1_100n,
        },
        {
          startingDate: new Date('2026-01-01T00:00:00Z'),
          startingCapital: 2_000n,
          endingCapital: 2_100n,
        },
        {
          startingDate: now,
          startingCapital: 2_000n,
          endingCapital: 0n,
        },
        {
          startingDate: new Date('2026-01-01T00:00:00Z'),
          startingCapital: 3_000n,
          endingCapital: 0n,
          capitalFlows: [{ amount: 3_000n, occurredAt: now }],
        },
      ],
      { now },
    );

    expect(result).toMatchObject({
      basisPoints: 667n,
      eligibleCapitalInvested: 3_000n,
      totalProfits: 200n,
    });
    expect(result.percent).toBeCloseTo((200 / 3_000) * 100, 12);
  });

  it.each([86_400_000, 20_000])('weights mixed-age capital using a %i ms financial day', dayMillis => {
    const result = calculatePerformanceReturn(
      [
        {
          startingDate: 0,
          startingCapital: 1_000n,
          endingCapital: 1_100n,
        },
        {
          startingDate: 27 * dayMillis,
          startingCapital: 1_000n,
          endingCapital: 1_000n,
        },
      ],
      { now: new Date(30 * dayMillis), dayMillis },
    );

    expect(result.percent).toBeCloseTo((100 / 1_100) * 100, 12);
    expect(result.apr).toBeCloseTo(((100 * 365) / 33_000) * 100);
    expect(result.apy).toBeCloseTo((1.1 ** (365 / 30) - 1) * 100 * (30 / 33));
  });

  it.each([false, true])('recalculates mutable daily observations when their array is frozen: %s', freezeArray => {
    const day = { startingCapital: 1_000_000n, endingCapital: 1_001_000n };
    const dailyReturns = freezeArray ? Object.freeze([day]) : [day];
    const input = {
      startingDate: 0,
      endingDate: 86_400_000,
      startingCapital: 1_000_000n,
      endingCapital: 1_001_000n,
      dailyReturns,
    };
    expect(calculatePerformanceReturn([input]).apy).toBeCloseTo((1.001 ** 365 - 1) * 100, 8);

    day.endingCapital = 1_002_000n;
    expect(calculatePerformanceReturn([input]).apy).toBeCloseTo((1.002 ** 365 - 1) * 100, 8);
  });

  it('reuses frozen daily observations while retaining each calculation’s period and capital weight', () => {
    const dailyReturns = Object.freeze([Object.freeze({ startingCapital: 1_000n, endingCapital: 1_001n })]);
    const input = {
      startingDate: 0,
      endingDate: 86_400_000,
      startingCapital: 1_000n,
      endingCapital: 1_001n,
      dailyReturns,
      dailyReturnPeriodDays: 1,
    };
    expect(calculatePerformanceReturn([input]).apy).toBeCloseTo((1.001 ** 365 - 1) * 100, 8);

    const slower = { ...input, endingDate: 2 * 86_400_000, dailyReturnPeriodDays: 2 };
    expect(calculatePerformanceReturn([slower]).apy).toBeCloseTo((1.001 ** (365 / 2) - 1) * 100, 8);
    const idle = { ...slower, startingCapital: 2_000n, endingCapital: 2_000n, dailyReturns: [] };
    expect(calculatePerformanceReturn([slower, idle]).apy).toBeCloseTo(((1.001 ** (365 / 2) - 1) * 100) / 3, 8);
  });

  it('keeps earned returns and APR when daily payout history cannot support APY', () => {
    const result = calculatePerformanceReturn(
      [{ startingDate: 0, startingCapital: 1_000n, endingCapital: 1_100n, dailyReturns: null }],
      { now: new Date(10 * 86_400_000) },
    );

    expect(result.percent).toBe(10);
    expect(result.apr).toBeCloseTo(365);
    expect(result.apy).toBeUndefined();
  });

  it('time weights later capital additions within one investment', () => {
    const result = calculatePerformanceReturn(
      [
        {
          startingDate: new Date('2026-01-01T00:00:00Z'),
          startingCapital: 2_000n,
          endingCapital: 2_100n,
          capitalFlows: [
            { amount: 1_000n, occurredAt: new Date('2026-01-01T00:00:00Z') },
            { amount: 1_000n, occurredAt: new Date('2026-01-28T00:00:00Z') },
          ],
        },
      ],
      { now: new Date('2026-01-31T00:00:00Z') },
    );

    expect(result.percent).toBeCloseTo((100 / 1_100) * 100, 12);
  });

  it('weights external cash flows by how long they were invested', () => {
    const result = calculateModifiedDietzReturn({
      startingValue: 0n,
      endingValue: 180n,
      startingDate: new Date('2026-01-01T00:00:00Z'),
      endingDate: new Date('2026-01-11T00:00:00Z'),
      cashFlows: [
        { amount: 100n, occurredAt: new Date('2026-01-01T00:00:00Z') },
        { amount: 100n, occurredAt: new Date('2026-01-06T00:00:00Z') },
        { amount: -50n, occurredAt: new Date('2026-01-11T00:00:00Z') },
      ],
    });

    expect(result).toEqual({
      basisPoints: 2_000n,
      percent: 20,
      eligibleCapitalInvested: 150n,
      totalProfits: 30n,
    });
  });

  it('ignores cash flows after the return period', () => {
    const result = calculateModifiedDietzReturn({
      startingValue: 100n,
      endingValue: 110n,
      startingDate: new Date('2026-01-01T00:00:00Z'),
      endingDate: new Date('2026-01-11T00:00:00Z'),
      cashFlows: [{ amount: 50n, occurredAt: new Date('2026-01-12T00:00:00Z') }],
    });

    expect(result).toEqual({
      basisPoints: 1_000n,
      percent: 10,
      eligibleCapitalInvested: 100n,
      totalProfits: 10n,
    });
  });

  it.each([10, 730])('annualizes positive returns over their %i-day measurement period', periodDays => {
    const input = { startingValue: 1_000n, endingValue: 1_100n, periodDays };

    expect(calculateAnnualPercentageRate(input)).toBeCloseTo(0.1 * (365 / periodDays) * 100);
    expect(calculateAnnualPercentageYield(input)).toBeCloseTo((1.1 ** (365 / periodDays) - 1) * 100);
  });

  it.each([1, 10, 730])('keeps a %i-day loss at its observed period percentage', periodDays => {
    const input = { startingValue: 1_000n, endingValue: 950n, periodDays };

    expect(calculateAnnualPercentageYield(input)).toBe(-5);
    expect(calculateAnnualPercentageRate(input)).toBeCloseTo(-0.05 * (365 / periodDays) * 100);
  });

  it('includes observed gains and losses without extrapolating a losing daily history', () => {
    const result = calculatePerformanceReturn([
      {
        startingCapital: 1_000n,
        endingCapital: 990n,
        startingDate: 0,
        endingDate: 2 * 86_400_000,
        dailyReturns: [
          { startingCapital: 1_000n, endingCapital: 1_100n },
          { startingCapital: 1_100n, endingCapital: 990n },
        ],
      },
    ]);

    expect(result.totalProfits).toBe(-10n);
    expect(result.percent).toBe(-1);
    expect(result.apy).toBeCloseTo(-1, 12);
  });

  it('keeps small period returns when annualizing', () => {
    const result = calculatePerformanceReturn([
      {
        startingCapital: 1_000_000_000n,
        endingCapital: 1_000_001_000n,
        startingDate: 0,
        endingDate: 86_400_000,
      },
    ]);
    expect(result.totalProfits).toBe(1_000n);
    expect(result.basisPoints).toBe(0n);
    expect(result.percent).toBe(0.0001);
    expect(
      calculateAnnualPercentageYield({
        startingValue: 1_000_000_000n,
        endingValue: 1_000_001_000n,
        periodDays: 1,
      }),
    ).toBeCloseTo((1.000001 ** 365 - 1) * 100);
  });

  it('reports a total loss as negative one hundred percent APY', () => {
    expect(calculateAnnualPercentageYield({ startingValue: 1_000n, endingValue: 0n, periodDays: 10 })).toBe(-100);

    const loss = calculatePerformanceReturn([
      { startingCapital: 1_000n, endingCapital: 900n, startingDate: '2026-01-01', endingDate: '2026-01-11' },
    ]);
    expect(loss.percent).toBe(-10);
    expect(loss.apr).toBeCloseTo(-365);
    expect(loss.apy).toBe(-10);
  });

  it('preserves the legacy display behavior when return inputs have no cost or rewards', () => {
    expect(calculateProfitPct(0n, 1n)).toBe(100_000_000);
    expect(calculateAPY(1_000n, 0n, 10)).toBe(0);
  });

  it('does not claim a return when no capital is eligible', () => {
    expect(calculatePerformanceReturn([])).toEqual({
      basisPoints: 0n,
      percent: 0,
      eligibleCapitalInvested: 0n,
      totalProfits: 0n,
    });
  });

  it('preserves minimum-age filtering before reducing dated positions', () => {
    const result = calculatePerformanceReturn(
      [
        {
          startingDate: new Date('2026-01-01T00:00:00Z'),
          startingCapital: 1_000n,
          endingCapital: 1_100n,
        },
        {
          startingDate: new Date('2026-01-09T00:00:00Z'),
          startingCapital: 9_000n,
          endingCapital: 18_000n,
        },
      ],
      {
        minimumAgeMs: 5 * 24 * 60 * 60 * 1_000,
        now: new Date('2026-01-10T00:00:00Z'),
      },
    );

    expect(result.eligibleCapitalInvested).toBe(1_000n);
    expect(result.totalProfits).toBe(100n);
    expect(result.percent).toBe(10);
  });
});
