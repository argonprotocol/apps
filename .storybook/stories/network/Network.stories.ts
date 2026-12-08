import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { fn, mocked } from 'storybook/test';
import * as Vue from 'vue';
import AppScreen from '../../components/AppScreen.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import Network from '../../../src-vue/screens/Network.vue';
import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import { getCurrency } from '../../../src-vue/stores/currency.ts';
import { useMiningStats } from '../../../src-vue/stores/miningStats.ts';
import { useVaultingStats } from '../../../src-vue/stores/vaultingStats.ts';
import { NetworkConfig, UnitOfMeasurement } from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';

const meta = {
  title: 'Network/Economics',
  component: Network,
  render: () => ({
    components: { AppScreen, Network },
    template: '<AppScreen><Network /></AppScreen>',
  }),
  beforeEach: () => {
    setupAppScenario({ selectedTab: TopTab.Network });
    const currency = getCurrency();
    currency.isLoaded = true;
    currency.setKey(UnitOfMeasurement.USD, false);
    Object.assign(currency.microgonsPer, {
      USD: 800_000n,
      EUR: 1_000_000n,
      GBP: 1_250_000n,
      INR: 10_000n,
      ARGNOT: 2_000_000n,
    });
    Object.assign(currency.priceIndex, {
      argonUsdTargetPrice: BigNumber(1.25),
      argonUsdPrice: BigNumber(1.2),
      argonotUsdPrice: BigNumber(2.5),
      lastUpdatedTick: Math.floor(Date.UTC(2026, 7, 16, 14) / NetworkConfig.tickMillis),
    });
    mocked(useMiningStats, { partial: true }).mockReturnValue(
      Vue.reactive({
        hasCurrentStats: true,
        isUpdating: false,
        error: '',
        frameProgress: { completed: 2, total: 2 },
        averageAPR: 0,
        averageAPY: 0,
        activeMiningSeatCount: 20,
        activeBidCosts: 0n,
        activeBlockRewards: 0n,
        update: fn(async () => undefined),
      }),
    );
    Object.assign(useVaultingStats(), {
      isLoaded: true,
      vaultCount: 1,
      bitcoinLocked: 0,
      microgonValueInVaults: 0n,
      argonBurnCapacity: 0,
      averageAPR: 0,
      averageAPY: 0,
      bitcoinAPY: 11.4,
      argonBondsAPR: 0,
      argonBondsAPY: 0,
      argonotStakingAPR: 0,
      argonotStakingAPY: 0,
    });
  },
} satisfies Meta<typeof Network>;

export default meta;
type Story = StoryObj<typeof meta>;

export const MarketPrices: Story = {
  play: async ({ canvasElement }) => {
    canvasElement.querySelector('[aria-label="Token market prices"]')?.scrollIntoView({ block: 'start' });
  },
};

export const LoadedZeros: Story = {
  beforeEach: () => {
    Object.assign(getCurrency().priceIndex, {
      argonUsdTargetPrice: BigNumber(0),
      argonUsdPrice: BigNumber(0),
      argonotUsdPrice: BigNumber(0),
    });
  },
};

export const Loading: Story = {
  beforeEach: () => {
    getCurrency().isLoaded = false;
    Object.assign(useMiningStats(), {
      hasCurrentStats: false,
      isUpdating: true,
      averageAPR: undefined,
      averageAPY: undefined,
      frameProgress: { completed: 0, total: 10 },
    });
    useVaultingStats().isLoaded = false;
  },
};

export const UnavailableTokenPrice: Story = {
  beforeEach: () => {
    getCurrency().priceIndex.argonotUsdPrice = undefined;
  },
  play: MarketPrices.play,
};

export const Refreshing: Story = {
  beforeEach: () => {
    Object.assign(useMiningStats(), {
      isUpdating: true,
      averageAPR: 20,
      averageAPY: 22.1,
      activeBlockRewards: 500_000_000n,
      frameProgress: { completed: 3, total: 10 },
    });
  },
};

export const Interrupted: Story = {
  beforeEach: () => {
    Object.assign(useMiningStats(), {
      averageAPR: undefined,
      averageAPY: undefined,
      frameProgress: { completed: 3, total: 10 },
      error: 'Unable to finish calculating mining returns.',
    });
  },
};
