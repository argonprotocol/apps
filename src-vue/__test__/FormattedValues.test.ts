import { beforeEach, expect, it, vi } from 'vitest';
import { h } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { defaultMicrogonsPer, UnitOfMeasurement } from '@argonprotocol/apps-core';
import { Currency } from '../lib/Currency.ts';
import FormattedMoney from '../components/FormattedMoney.vue';
import FormattedPercent from '../components/FormattedPercent.vue';
import Returns from '../components/Returns.vue';
import InputToken from '../components/InputToken.vue';
import BitcoinLiquidHistoryRow from '../components/BitcoinLiquidHistoryRow.vue';

const sources = vi.hoisted(() => ({ currency: undefined as unknown as Currency }));
vi.mock('../stores/currency.ts', () => ({ getCurrency: () => sources.currency }));
vi.mock('../stores/config.ts', () => ({ getConfig: () => ({ returnMetric: 'RTD' }) }));

beforeEach(() => {
  sources.currency = Object.assign(Object.create(Currency.prototype) as Currency, {
    _key: UnitOfMeasurement.ARGN,
    recordsByKey: { ARGN: { key: UnitOfMeasurement.ARGN, symbol: '₳', name: 'Argon' } },
    symbol: '₳',
    microgonsPer: { ...defaultMicrogonsPer },
  });
});

it('rounds a displayed token requirement up without changing its precise allocation', async () => {
  const update = vi.fn();
  const allocation = 37_121_234n;
  const html = await renderToString(
    h(InputToken, { modelValue: allocation, roundUp: true, 'onUpdate:modelValue': update }),
  );
  expect(html.replace(/<[^>]*>/g, '')).toContain('37.13');
  expect(update).not.toHaveBeenCalled();

  const ordinary = await renderToString(h(InputToken, { modelValue: allocation }));
  expect(ordinary.replace(/<[^>]*>/g, '')).toContain('37.12');
});

it.each([
  [999_500_000n, '₳999.50'],
  [1_000_200_000n, '₳1,000'],
  [-1_234_560_000n, '-₳1,235'],
  [-12_345_000n, '-₳12.34'],
  [12_345_000n, '₳12.35'],
])('uses the summary amount precision for %s microgons', async (value, expected) => {
  const html = await renderToString(h(FormattedMoney, { microgons: value }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe(expected);
});

it('can show all six token decimals and independently dim the fraction', async () => {
  const html = await renderToString(h(FormattedMoney, { microgons: 2_500_123_456n, decimals: 6 }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe('₳2,500.123456');
  expect(html).not.toContain('opacity-40');

  const dimmed = await renderToString(h(FormattedMoney, { microgons: 2_500_123_456n, decimals: 6, dimDecimals: true }));
  expect(dimmed).toContain('class="opacity-40">.123456</span>');
});

it('rounds repayment history summaries and keeps the comma attached to the amount', async () => {
  const html = await renderToString(
    h(BitcoinLiquidHistoryRow, {
      entry: {
        kind: 'closed',
        key: 'synthetic-liquid:closed',
        blockNumber: 100,
        repaymentAmount: 2_345_678_901n,
        totalCloseCost: 2_345_765_432n,
        transactionFee: 86_531n,
      },
      totalFissionCount: 1,
    }),
  );
  const text = html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
  expect(text).toContain('₳2,346 repaid');
  expect(text).toContain('Total close cost was ₳2,346, including transaction fees.');
});

it.each([
  [{ microgons: 351_460_000n, fixedCurrency: UnitOfMeasurement.ARGN }, '351.46 ARGN'],
  [{ micronots: 499_500_000n, fixedCurrency: UnitOfMeasurement.ARGNOT }, '499.50 ARGNOT'],
  [{ micronots: 1_000_200_000n, fixedCurrency: UnitOfMeasurement.ARGNOT }, '1,000 ARGNOT'],
  [{ satoshis: 1n, fixedCurrency: UnitOfMeasurement.BTC }, '0.00000001 BTC'],
])('can label the formatted amount with its token unit', async (amount, expected) => {
  const html = await renderToString(h(FormattedMoney, { ...amount, showTokenUnit: true }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe(expected);
});

it('uses the selected currency for a unit label without dimming the label', async () => {
  sources.currency._key = UnitOfMeasurement.USD;
  sources.currency.symbol = '$';
  sources.currency.microgonsPer[UnitOfMeasurement.USD] = 2_000_000n;

  const html = await renderToString(
    h(FormattedMoney, { microgons: 2_500_000n, showTokenUnit: true, dimDecimals: true }),
  );
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe('1.25 USD');
  expect(html).toContain('class="opacity-40">.25</span>');
});

it('keeps native token amounts independent of the selected display currency', async () => {
  sources.currency._key = UnitOfMeasurement.USD;
  sources.currency.microgonsPer[UnitOfMeasurement.USD] = 2_000_000n;
  const html = await renderToString(
    h(FormattedMoney, {
      micronots: 5_123_456n,
      fixedCurrency: UnitOfMeasurement.ARGNOT,
      decimals: 6,
      dimDecimals: true,
    }),
  );
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe('5.123456');
});

it.each([
  [0.128, '0.13%'],
  [9.876, '9.88%'],
  [10.128, '10.1%'],
  [123.456, '123%'],
  [-0.001, '>-0.01%'],
  [-0.0000001, '>-0.01%'],
])('uses the same percentage precision for stats and returns at %s%%', async (value, expected) => {
  const stat = await renderToString(h(FormattedPercent, { value }));
  const returns = await renderToString(h(Returns, { returns: { percent: value }, showLabel: false }));
  expect(
    stat
      .replace(/<[^>]*>/g, '')
      .replaceAll('&gt;', '>')
      .trim(),
  ).toBe(expected);
  expect(
    returns
      .replace(/<[^>]*>/g, '')
      .replaceAll('&gt;', '>')
      .trim(),
  ).toBe(expected);
});

it('keeps satoshis in BTC when a fixed currency is selected', async () => {
  const html = await renderToString(h(FormattedMoney, { satoshis: 1n, fixedCurrency: 'BTC' }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe('₿0.00000001');
});

it('uses the selected currency internally and keeps the fixed currency symbol with its amount', async () => {
  sources.currency._key = UnitOfMeasurement.USD;
  sources.currency.symbol = '$';
  sources.currency.microgonsPer[UnitOfMeasurement.USD] = 2_000_000n;

  const selected = await renderToString(h(FormattedMoney, { microgons: 2_500_000n }));
  const fixed = await renderToString(h(FormattedMoney, { microgons: 2_500_000n, fixedCurrency: 'ARGN' }));
  expect(selected.replace(/<[^>]*>/g, '').trim()).toBe('$1.25');
  expect(fixed.replace(/<[^>]*>/g, '').trim()).toBe('₳2.50');
});

it.each([
  [null, '--'],
  [undefined, '--'],
  [0n, '₳0.00'],
])('distinguishes a missing amount from zero for %s', async (microgons, expected) => {
  const html = await renderToString(h(FormattedMoney, { microgons }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe(expected);
});

it.each([
  [12.5, '+12.5%'],
  [0, '0%'],
  [-12.5, '-12.5%'],
])('preserves the direction of a growth assumption at %s%%', async (value, expected) => {
  const html = await renderToString(h(FormattedPercent, { value, showSign: true }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe(expected);
});

it('keeps the explicit sign on capital history movements', async () => {
  const credit = await renderToString(h(FormattedMoney, { microgons: 12_500_000n, symbol: '', showSign: true }));
  const debit = await renderToString(h(FormattedMoney, { microgons: -12_500_000n, symbol: '', showSign: true }));
  expect(credit.replace(/<[^>]*>/g, '').trim()).toBe('+12.50');
  expect(debit.replace(/<[^>]*>/g, '').trim()).toBe('-12.50');
});

it.each([
  [12_500_000n, '+₳12.50'],
  [-12_500_000n, '-₳12.50'],
  [0n, '₳0.00'],
])('keeps the sign before the currency symbol for %s microgons', async (microgons, expected) => {
  const html = await renderToString(h(FormattedMoney, { microgons, showSign: true }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe(expected);
});

it.each([
  [1n, '₳0.000001'],
  [1_234n, '₳0.001234'],
  [1_234_567_890n, '₳1,234.56789'],
])('preserves the token amount needed for funding at %s microgons', async (microgons, expected) => {
  const html = await renderToString(h(FormattedMoney, { microgons, decimals: 6, trimDecimals: true }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe(expected);
});

it('preserves all six native decimals on large balances', async () => {
  const html = await renderToString(h(FormattedMoney, { microgons: 10_000_000_000_123_456n, decimals: 6 }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe('₳10,000,000,000.123456');
});

it.each([
  [1n, '0.000000000000000001 ETH'],
  [34_650_000_000_000_000n, '0.035 ETH'],
  [46_789_123_456_789n, '0.000047 ETH'],
  [1_234_567n, '0.0000000000012 ETH'],
  [1_000_000_000_000_000_000n, '1.00 ETH'],
])('uses shared money precision for Ethereum fees of %s wei', async (wei, expected) => {
  sources.currency._key = UnitOfMeasurement.USD;
  sources.currency.symbol = '$';
  const html = await renderToString(h(FormattedMoney, { wei, fixedCurrency: 'ETH', showTokenUnit: true }));
  expect(
    html
      .replace(/<[^>]*>/g, '')
      .replaceAll('&lt;', '<')
      .trim(),
  ).toBe(expected);
});

it.each([
  [1n, '₳0.000001', undefined],
  [2_445n, '₳0.0024', '0.002445 ARGN'],
  [999n, '₳0.001', '0.000999 ARGN'],
  [12_345_678n, '₳12.35', '12.345678 ARGN'],
  [1_000_123_456n, '₳1,000', '1,000.123456 ARGN'],
])('shows useful small amounts and the full value on hover for %s microgons', async (microgons, expected, title) => {
  const html = await renderToString(h(FormattedMoney, { microgons }));
  expect(html.replace(/<[^>]*>/g, '').trim()).toBe(expected);
  if (title) expect(html).toContain(`title="${title}"`);
  else expect(html).not.toContain('title=');
});

it('trims Bitcoin padding and exposes a rounded Ethereum fee on hover', async () => {
  const bitcoin = await renderToString(h(FormattedMoney, { satoshis: 5_000_000n, fixedCurrency: 'BTC' }));
  expect(bitcoin.replace(/<[^>]*>/g, '').trim()).toBe('₿0.05');
  expect(bitcoin).not.toContain('title=');

  const ethereum = await renderToString(h(FormattedMoney, { wei: 46_789_123_456_789n, fixedCurrency: 'ETH' }));
  expect(ethereum.replace(/<[^>]*>/g, '').trim()).toBe('0.000047');
  expect(ethereum).toContain('title="0.000046789123456789 ETH"');
});
