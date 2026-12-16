import { describe, expect, it } from 'vitest';
import { matchesRenderedArgons, matchesRenderedReturn } from '../../e2e/flows/helpers/financialDisplay.ts';

describe('account review display comparisons', () => {
  it('compares default money displays at the precision shown by FormattedMoney', () => {
    expect(matchesRenderedArgons('₳1,235', 1_234_560_000n)).toBe(true);
    expect(matchesRenderedArgons('₳1,234', 1_234_560_000n)).toBe(false);
    expect(matchesRenderedArgons('₳999.50', 999_500_000n)).toBe(true);
    expect(matchesRenderedArgons('₳1,000.00', 999_995_000n)).toBe(true);
    expect(matchesRenderedArgons('₳0.00', 0n)).toBe(true);
  });

  it('keeps the dashboard liquidity comparison at its explicit two decimals', () => {
    expect(matchesRenderedArgons('₳1,234.56 liquidity', 1_234_560_000n, true)).toBe(true);
    expect(matchesRenderedArgons('₳1,235 liquidity', 1_234_560_000n, true)).toBe(false);
  });

  it('keeps positive sub-cent earnings distinct from zero and a full cent', () => {
    expect(matchesRenderedArgons('<₳0.01', 1n)).toBe(true);
    expect(matchesRenderedArgons('<₳0.01', 9_999n)).toBe(true);
    expect(matchesRenderedArgons('<₳0.01', 0n)).toBe(false);
    expect(matchesRenderedArgons('<₳0.01', 10_000n)).toBe(false);
    expect(matchesRenderedArgons('₳0.00', 1n)).toBe(false);
    expect(matchesRenderedArgons('—', 0n)).toBe(false);
  });

  it('compares bounded tiny returns without accepting the wrong sign, zero, or the bound', () => {
    expect(matchesRenderedReturn('>-0.01%', -0.001)).toBe(true);
    expect(matchesRenderedReturn('<0.01%', 0.001)).toBe(true);
    expect(matchesRenderedReturn('>-0.01%', 0.001)).toBe(false);
    expect(matchesRenderedReturn('<0.01%', -0.001)).toBe(false);
    expect(matchesRenderedReturn('>-0.01%', 0)).toBe(false);
    expect(matchesRenderedReturn('<0.01%', 0.01)).toBe(false);
    expect(matchesRenderedReturn('>-0.01%', -0.01)).toBe(false);
  });

  it('retains rounded return comparisons and the display cap', () => {
    expect(matchesRenderedReturn('2.35%', 2.345)).toBe(true);
    expect(matchesRenderedReturn('2.35%', 2.36)).toBe(false);
    expect(matchesRenderedReturn('12.3%', 12.34)).toBe(true);
    expect(matchesRenderedReturn('123%', 123.4)).toBe(true);
    expect(matchesRenderedReturn('9,999+%', 10_000)).toBe(true);
    expect(matchesRenderedReturn('9,999+%', 9_999)).toBe(false);
    expect(matchesRenderedReturn('NaN%', 0)).toBe(false);
  });

  it('rejects the opposite rounding at half increments', () => {
    expect(matchesRenderedReturn('1.24%', 1.235)).toBe(true);
    expect(matchesRenderedReturn('1.23%', 1.235)).toBe(false);
    expect(matchesRenderedReturn('101%', 100.5)).toBe(true);
    expect(matchesRenderedReturn('100%', 100.5)).toBe(false);
  });
});
