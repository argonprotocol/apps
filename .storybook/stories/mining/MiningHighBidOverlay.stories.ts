import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { userEvent, within } from 'storybook/test';
import MiningHighBidOverlay from '../../../src-vue/overlays/mining/MiningHighBidOverlay.vue';
import { setupMiningPortfolioScenario } from '../../scenarios/setupMiningPortfolioScenario.ts';
import { getBot } from '../../../src-vue/stores/startup.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import AppScreen from '../../components/AppScreen.vue';
import MiningScreen from '../../../src-vue/screens/Mining.vue';

const meta = {
  title: 'Your Current Bid Range',
  component: MiningHighBidOverlay,
  beforeEach: () => {
    setupMiningPortfolioScenario();
    const bot = getBot();
    bot.loadServerConfig = async () => undefined;
    bot.state!.currentAuctionSeatCount = 4;
    Object.assign(bot.state!.auctionSnapshot!, {
      seatCount: 4,
      seatGoal: 4,
      availableMinerCount: 2,
      rivalMaximums: [900_000_000n, 600_000_000n],
    });
    for (const [index, bid] of bot.state!.winningBids.filter(bid => bid.subAccountIndex === undefined).entries()) {
      bid.maxMicrogonsPerSeat = index === 0 ? 900_000_000n : 600_000_000n;
      bid.fundedMaxMicrogonsPerSeat = bid.maxMicrogonsPerSeat;
    }
  },
  args: { isOpen: true, frameId: 120 },
  render: (_args, context) => ({
    components: { AppScreen, MiningScreen },
    setup: () => ({ scenarioLabel: `${context.name} · Fixed state preview` }),
    template: '<AppScreen :scenarioLabel="scenarioLabel"><MiningScreen /></AppScreen>',
  }),
  play: async ({ canvasElement }) => {
    const preview = within(canvasElement.ownerDocument.body);
    const main = canvasElement.querySelector('main')!;
    main.removeAttribute('inert');
    await userEvent.click(await preview.findByRole('button', { name: "Set today's high bid" }));
    await preview.findByText('High Bid', { exact: true });
    main.setAttribute('inert', '');
    preview.getByRole('dialog').setAttribute('inert', '');
  },
} satisfies Meta<typeof MiningHighBidOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Calculated: Story = {};

export const CurrentFrameOverride: Story = {
  name: 'Underfunded Frame Override',
  beforeEach: () => {
    getConfig().biddingRules.lowBidOverride = { frameId: 120, microgonsPerSeat: 200_000_000n };
    getConfig().biddingRules.highBidOverride = { frameId: 120, microgonsPerSeat: 800_000_000n };
  },
};
