import { beforeEach, expect, it, vi } from 'vitest';
import { computed, h, reactive, ref, shallowReactive, type Ref } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { NavigationMenuList, NavigationMenuRoot } from 'reka-ui';
import { defaultMicrogonsPer, emptyCollectAmounts, NetworkConfig, UnitOfMeasurement } from '@argonprotocol/apps-core';
import { Currency } from '../lib/Currency.ts';
import { defaultWalletData, type IWallet } from '../lib/Wallet.ts';
import { reduceFinancialPositions } from '../lib/financials/index.ts';
import { createFinancialPosition } from '../interfaces/IFinancialPosition.ts';
import type { IVaultCollectNotice } from '../lib/VaultCollectBuilder.ts';
import type { useEarnings } from '../stores/earnings.ts';
import type { useFinancials } from '../stores/financials.ts';
import PortfolioDetailsMenu from '../navigation/PortfolioDetailsMenu.vue';

const sources = vi.hoisted(() => ({
  currency: undefined as unknown as Currency,
  wallet: undefined as unknown as Ref<IWallet | undefined>,
  financials: undefined as unknown as Pick<
    ReturnType<typeof useFinancials>,
    'financialPositionAggregate' | 'savingsTotalValue'
  >,
  earnings: undefined as unknown as {
    -readonly [Key in keyof Pick<
      ReturnType<typeof useEarnings>,
      | 'isSupported'
      | 'available'
      | 'collectionEstimateBasis'
      | 'argonotPriceMicrogons'
      | 'hasPoolPositions'
      | 'hasMoreIndexedEarnings'
      | 'canSettlePoolEarnings'
      | 'pendingCollections'
      | 'failedCollections'
    >]: ReturnType<typeof useEarnings>[Key];
  },
  vaultNotice: null as IVaultCollectNotice | null,
}));

vi.mock('../stores/currency.ts', () => ({ getCurrency: () => sources.currency }));
vi.mock('../stores/financials.ts', () => ({ useFinancials: () => sources.financials }));
vi.mock('../stores/earnings.ts', () => ({ useEarnings: () => sources.earnings }));
vi.mock('../stores/vaults.ts', () => ({
  getMyVault: () => ({ collectBuilder: { getNotice: () => sources.vaultNotice } }),
}));
vi.mock('../stores/config.ts', () => ({ getConfig: () => ({ hasExtensionTreasury: false }) }));
vi.mock('../stores/wallets.ts', () => ({ useWallets: () => ({}) }));
vi.mock('../assets/currencies/argon.svg?component', () => ({ default: () => null }));
vi.mock('../assets/currencies/dollar.svg?component', () => ({ default: () => null }));
vi.mock('../assets/currencies/euro.svg?component', () => ({ default: () => null }));
vi.mock('../assets/currencies/pound.svg?component', () => ({ default: () => null }));
vi.mock('../assets/currencies/rupee.svg?component', () => ({ default: () => null }));

beforeEach(() => {
  NetworkConfig.setNetwork('dev-docker');
  sources.currency = shallowReactive(
    Object.assign(Object.create(Currency.prototype) as Currency, {
      _key: UnitOfMeasurement.ARGN,
      record: { key: UnitOfMeasurement.ARGN, symbol: '₳', name: 'Argon' },
      symbol: '₳',
      isLoaded: true,
      microgonsPer: { ...defaultMicrogonsPer },
    }),
  );
  sources.wallet = ref<IWallet | undefined>({
    ...defaultWalletData,
    type: 'argon',
    address: '5SyntheticPortfolioWallet',
    availableMicrogons: 12_413_880_000n,
    totalMicrogons: 12_413_880_000n,
  });
  sources.financials = reactive({
    financialPositionAggregate: computed(() => {
      const wallet = sources.wallet.value;
      if (!wallet) return reduceFinancialPositions([]);
      return reduceFinancialPositions([
        {
          group: 'liquid',
          state: 'ready',
          positions: [
            createFinancialPosition('wallet-balance', {
              id: 'wallet:synthetic:ARGN',
              label: 'Available ARGN',
              lifecycle: 'available',
              currentValue: wallet.availableMicrogons,
              wallet,
              balanceType: 'transferable',
              asset: 'ARGN',
              accountId: wallet.address,
              nativeAmount: wallet.availableMicrogons,
            }),
          ],
          observation: { observedAt: new Date('2026-08-15T12:00:00Z') },
        },
      ]);
    }),
    savingsTotalValue: computed(() => sources.wallet.value?.availableMicrogons ?? 0n),
  });
  const amounts = emptyCollectAmounts();
  sources.earnings = reactive({
    isSupported: true,
    available: amounts,
    collectionEstimateBasis: {
      settledGross: amounts,
      withheldToDate: emptyCollectAmounts(),
      pendingBidCostRecovery: emptyCollectAmounts(),
      partialReasons: [],
    },
    argonotPriceMicrogons: undefined,
    hasPoolPositions: false,
    hasMoreIndexedEarnings: false,
    canSettlePoolEarnings: false,
    pendingCollections: [],
    failedCollections: [],
  });
  sources.vaultNotice = null;
});

it('shows two decimals for large account values when nothing is available to collect', async () => {
  expect(await accountValueText()).toBe('12,413.88');
});

it('keeps unpaid earnings out of net worth and counts a collected wallet credit once', async () => {
  Object.assign(sources.wallet.value!, { availableMicrogons: 1_000_000_000n, totalMicrogons: 1_000_000_000n });
  sources.earnings.available.bondEarnings = 50_000_000n;
  expect(await accountValueText()).toBe('1,000.00');

  sources.earnings.available.bondEarnings = 75_000_000n;
  expect(await accountValueText()).toBe('1,000.00');

  sources.earnings.available = emptyCollectAmounts();
  sources.earnings.collectionEstimateBasis!.settledGross = emptyCollectAmounts();
  expect(await accountValueText()).toBe('1,000.00');
  Object.assign(sources.wallet.value!, { availableMicrogons: 1_075_000_000n, totalMicrogons: 1_075_000_000n });
  expect(await accountValueText()).toBe('1,075.00');
});

it('applies the decimal threshold to net worth while earnings are available to collect', async () => {
  sources.earnings.available.bondEarnings = 67_890_000n;
  Object.assign(sources.wallet.value!, { availableMicrogons: 9_999_990_000n, totalMicrogons: 9_999_990_000n });
  expect(await accountValueText()).toBe('9,999.99');

  Object.assign(sources.wallet.value!, { availableMicrogons: 10_000_000_000n, totalMicrogons: 10_000_000_000n });
  expect(await accountValueText()).toBe('10,000');
});

it('values net worth and its decimal threshold in the selected currency independently of Collect', async () => {
  sources.currency._key = UnitOfMeasurement.USD;
  sources.currency.record = { key: UnitOfMeasurement.USD, symbol: '$', name: 'Dollar' };
  sources.currency.microgonsPer.USD = 2_000_000n;
  sources.earnings.available.bondEarnings = 60_000_000n;
  sources.earnings.available.miningMicronots = 2_000_000n;
  sources.earnings.argonotPriceMicrogons = 4_000_000n;
  expect(await accountValueText()).toBe('6,206.94');

  Object.assign(sources.wallet.value!, { availableMicrogons: 20_000_000_000n, totalMicrogons: 20_000_000_000n });
  expect(await accountValueText()).toBe('10,000');
});

it('preserves the account value when a Collect valuation or the account total is unavailable', async () => {
  sources.earnings.available.miningMicronots = 2_000_000n;
  expect(await accountValueText()).toBe('12,413.88');

  sources.earnings.argonotPriceMicrogons = 4_000_000n;
  sources.currency.isLoaded = false;
  expect(await accountValueText()).toBe('--.--');

  sources.currency.isLoaded = true;
  sources.wallet.value = undefined;
  expect(await accountValueText()).toBe('--.--');
});

it('keeps deployed-runtime vault earnings separate from net worth when account earnings are unsupported', async () => {
  sources.earnings.isSupported = false;
  sources.vaultNotice = { collectRevenue: 67_890_000n } as IVaultCollectNotice;
  expect(await accountValueText()).toBe('12,413');
  const html = await portfolioHtml('portfolio');
  expect(html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ')).toContain('₳67.89 is ready to collect');
});

it('shows full collectible earnings above the dropdown balances and removes the callout when cleared', async () => {
  sources.earnings.available = { ...emptyCollectAmounts(), bondEarnings: 6_789_000n };
  sources.earnings.collectionEstimateBasis!.settledGross = { ...emptyCollectAmounts(), bondEarnings: 67_890_000n };
  const html = await portfolioHtml('portfolio');
  expect(html).not.toContain('You’ve earned it!');
  expect(html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ')).toContain('₳67.89 is ready to collect');
  expect(html.indexOf('aria-label="Earnings ready to collect"')).toBeLessThan(html.indexOf('Internal App Wallet'));

  sources.earnings.available = emptyCollectAmounts();
  sources.earnings.collectionEstimateBasis!.settledGross = emptyCollectAmounts();
  expect(await portfolioHtml('portfolio')).not.toContain('aria-label="Earnings ready to collect"');
});

it('uses the selected currency for the callout and hides it when the valuation is unavailable', async () => {
  sources.currency._key = UnitOfMeasurement.USD;
  sources.currency.record = { key: UnitOfMeasurement.USD, symbol: '$', name: 'Dollar' };
  sources.currency.symbol = '$';
  sources.currency.microgonsPer.USD = 2_000_000n;
  sources.earnings.available.bondEarnings = 60_000_000n;
  const html = await portfolioHtml('portfolio');
  expect(html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ')).toContain('$30.00 is ready to collect');

  sources.currency.isLoaded = false;
  expect(await portfolioHtml('portfolio')).not.toContain('aria-label="Earnings ready to collect"');

  sources.currency.isLoaded = true;
  sources.earnings.available.miningMicronots = 2_000_000n;
  expect(await portfolioHtml('portfolio')).not.toContain('aria-label="Earnings ready to collect"');
});

async function accountValueText(): Promise<string> {
  const html = await portfolioHtml();
  const trigger = html.match(/<button[^>]*aria-label="View portfolio details"[^>]*>([\s\S]*?)<\/button>/);
  expect(trigger).not.toBeNull();
  return trigger![1]
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function portfolioHtml(modelValue = ''): Promise<string> {
  return renderToString(
    h(NavigationMenuRoot, { modelValue }, () => h(NavigationMenuList, null, () => h(PortfolioDetailsMenu))),
  );
}
