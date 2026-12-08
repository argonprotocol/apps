import type { Meta, StoryObj } from '@storybook/vue3-vite';
import MiningGoalsOverlay from '../../../src-vue/overlays/mining/MiningGoalsOverlay.vue';
import { setupMiningPortfolioScenario } from '../../scenarios/setupMiningPortfolioScenario.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { within } from 'storybook/test';
import AppScreen from '../../components/AppScreen.vue';
import MiningScreen from '../../../src-vue/screens/Mining.vue';

const meta = {
  title: 'Mining/Goals',
  component: MiningGoalsOverlay,
  beforeEach: () => {
    setupMiningPortfolioScenario();
  },
  args: { isOpen: true },
  render: (args, context) => ({
    components: { AppScreen, MiningScreen, MiningGoalsOverlay },
    setup: () => ({ args, scenarioLabel: `${context.name} · Fixed state preview` }),
    template:
      '<AppScreen :scenarioLabel="scenarioLabel"><MiningScreen /><MiningGoalsOverlay v-bind="args" /></AppScreen>',
  }),
  play: async ({ canvasElement }) => {
    const preview = within(canvasElement.ownerDocument.body);
    const dialog = await preview.findByRole('dialog');
    dialog.setAttribute('inert', '');
  },
} satisfies Meta<typeof MiningGoalsOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const MinimumSeats: Story = {};

export const PerDay: Story = {
  beforeEach: () => {
    Object.assign(getConfig(), { miningGoals: { type: 'Min', period: 'Day', count: 2, percent: 0 } });
  },
};

export const MinimumPercent: Story = {
  beforeEach: () => {
    Object.assign(getConfig(), { miningGoals: { type: 'MinPercent', period: 'Total', count: 1, percent: 5 } });
  },
};
