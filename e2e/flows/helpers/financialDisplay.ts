import { numeral } from '../types/srcVue.ts';

export function matchesRenderedArgons(text: string, expected: bigint, fixedDecimals = false): boolean {
  const amount = text.replace(/[^\d.<+-]/g, '');
  if (!fixedDecimals && expected > 0n && expected < 10_000n) return amount === '<0.01';

  const magnitude = expected < 0n ? -expected : expected;
  const wholeArgons = !fixedDecimals && magnitude >= 1_000_000_000n;
  const unit = wholeArgons ? 1_000_000n : 10_000n;
  const rounded = ((magnitude + unit / 2n) / unit) * unit;
  const sign = expected < 0n ? '-' : '';
  const integer = rounded / 1_000_000n;
  if (wholeArgons) return amount === `${sign}${integer}`;

  const cents = ((rounded % 1_000_000n) / 10_000n).toString().padStart(2, '0');
  return amount === `${sign}${integer}.${cents}`;
}

export function matchesRenderedReturn(text: string, expected: number): boolean {
  if (!Number.isFinite(expected)) return false;
  if (expected > 9_999) return text.trim() === '9,999+%';

  const absolute = Math.abs(expected);
  let decimals = 0;
  if (absolute < 10) decimals = 2;
  else if (absolute < 100) decimals = 1;
  return text.trim() === numeral(expected).formatPercent(decimals, true);
}
