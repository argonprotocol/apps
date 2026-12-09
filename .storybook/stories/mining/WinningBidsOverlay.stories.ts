import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { mocked } from 'storybook/test';
import { MotionGlobalConfig } from 'motion-v';
import { encodeAddress } from '@polkadot/util-crypto';
import WinningBidsOverlay from '../../../src-vue/overlays/mining/WinningBidsOverlay.vue';
import MiningScreen from '../../../src-vue/screens/Mining.vue';
import AppScreen from '../../components/AppScreen.vue';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import { getBot } from '../../../src-vue/stores/startup.ts';
import { setupMiningPortfolioScenario } from '../../scenarios/setupMiningPortfolioScenario.ts';

const meta = {
  title: 'Mining/Winning bids',
  component: WinningBidsOverlay,
  beforeEach: async () => {
    MotionGlobalConfig.skipAnimations = true;
    const frames = setupMiningPortfolioScenario();
    const bot = getBot();
    bot.state!.winningBids = bot.state!.winningBids.map((bid, index) => ({
      ...bid,
      fundedMaxMicrogonsPerSeat: 80_000_000n + BigInt(index) * 10_000_000n,
    }));
    const current = {
      ...frames.get(120)!,
      winningBids: frames.get(120)!.winningBids.map(({ subAccountIndex, ...bid }) => bid),
    };
    const client = await getBot().getClient();
    mocked(client).fetch.mockImplementation((async () => current) as typeof client.fetch);
    mocked(getBot().getClient).mockResolvedValue(client);
  },
  render: (_args, context) => ({
    components: { AppScreen, MiningScreen },
    setup() {
      Vue.onMounted(() => {
        void Vue.nextTick().then(() => basicEmitter.emit('openMiningWinningBidsOverlay'));
      });
      return { scenarioLabel: context.name };
    },
    template: `
      <AppScreen interactive interactiveNavigation :scenarioLabel="scenarioLabel">
        <MiningScreen />
      </AppScreen>
    `,
  }),
  args: { isOpen: true },
} satisfies Meta<typeof WinningBidsOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CurrentAuction: Story = {};

export const ScrollableAuction: Story = {
  beforeEach: async () => {
    const bot = getBot();
    const client = await bot.getClient();
    const current = await client.fetch('/mining-frame', 120);
    const winningBids = Array.from({ length: 40 }, (_, bidPosition) => ({
      ...current.winningBids[bidPosition % current.winningBids.length],
      address: encodeAddress(new Uint8Array(32).fill(bidPosition + 1)),
      bidPosition,
      microgonsPerSeat: 60_000_000n - BigInt(bidPosition) * 1_000_000n,
      fundedMaxMicrogonsPerSeat: 80_000_000n,
    }));
    bot.state!.winningBids = winningBids;
    mocked(client).fetch.mockImplementation((async () => ({
      ...current,
      totalBidCount: 163,
      winningBids,
    })) as typeof client.fetch);
  },
};
