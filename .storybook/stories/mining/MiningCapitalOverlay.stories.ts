import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { fn, mocked, userEvent, within } from 'storybook/test';
import { MoveFrom, MoveTo, MoveToken, type IMiningActivities } from '@argonprotocol/apps-core';
import { MotionGlobalConfig } from 'motion-v';
import AppScreen from '../../components/AppScreen.vue';
import { setupMiningPortfolioScenario } from '../../scenarios/setupMiningPortfolioScenario.ts';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import MiningCapitalOverlay from '../../../src-vue/overlays/mining/MiningCapitalOverlay.vue';
import MiningScreen from '../../../src-vue/screens/Mining.vue';
import type { MoveCapital } from '../../../src-vue/lib/MoveCapital.ts';
import type { ITransactionMoveMetadata } from '../../../src-vue/lib/txs/Balance.transfer.ts';
import type { TransactionInfo } from '../../../src-vue/lib/TransactionInfo.ts';
import { getBot } from '../../../src-vue/stores/startup.ts';
import { getMyMiningSeats } from '../../../src-vue/stores/myMiningSeats.ts';
import { getMoveCapital, useWallets } from '../../../src-vue/stores/wallets.ts';
import { setupWalletScenario } from '../../scenarios/setupWalletScenario.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { MiningSetupStatus, TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import WalletOverlay from '../../../src-vue/wallets/WalletOverlay.vue';

const startAllocationChange = fn<MoveCapital['changeAllocation']>();

function createCapitalChangeInProgress(): TransactionInfo<ITransactionMoveMetadata> {
  const microgons = 8_833_860_000n;
  const micronots = 5_000_000_000n;

  return {
    tx: {
      id: 47,
      metadataJson: {
        moveFrom: MoveFrom.DefaultArgon,
        moveTo: MoveTo.MiningBot,
        assetsToMove: { [MoveToken.ARGN]: microgons, [MoveToken.ARGNOT]: micronots },
        allocationChange: {
          id: 'storybook-capital-change',
          targetMicrogons: microgons,
          targetMicronots: micronots,
          legIndex: 0,
          legs: [
            {
              moveFrom: MoveFrom.DefaultArgon,
              moveTo: MoveTo.MiningBot,
              assetsToMove: { [MoveToken.ARGN]: microgons, [MoveToken.ARGNOT]: micronots },
            },
          ],
        },
      },
    },
    getStatus: fn(() => ({ progressPct: 42 })),
    subscribeToProgress: fn((callback: Parameters<TransactionInfo['subscribeToProgress']>[0]) => {
      void callback({
        progressPct: 42,
        progressMessage: 'Waiting for 3rd Block...',
        confirmations: 1,
        expectedConfirmations: 4,
        isMaxed: false,
      });
      return fn();
    }),
  } as unknown as TransactionInfo<ITransactionMoveMetadata>;
}

function useSmallCapitalRangeScenario() {
  const wallets = useWallets();
  Object.assign(wallets, { defaultArgonSpendableMicrogons: 9_000_000n });
  wallets.defaultArgonWallet.availableMicrogons = 10_000_000n;
  wallets.miningBotWallet.availableMicrogons = 5_400_000n;
  getMyMiningSeats().allWinningBids = [];
  wallets.miningBotWallet.reservedMicrogons = 0n;
  Object.assign(getMyMiningSeats().pendingBids, {
    bidCount: 0,
    microgonsBidTotal: 0n,
    micronotsStakedTotal: 0n,
  });
}

const meta = {
  title: 'Mining/Capital',
  component: MiningCapitalOverlay,
  beforeEach: async () => {
    MotionGlobalConfig.skipAnimations = true;
    setupMiningPortfolioScenario();
    const bot = getBot();
    const activities: IMiningActivities = { version: 1, revision: 0, biddingRulesRevision: 0 };
    Object.assign(bot.state!, {
      seatGoalCount: 100,
      currentAuctionMicronotsPerSeat: bot.state!.auctionSnapshot!.micronotsPerSeat,
      miningActivities: activities,
    });
    const client = await bot.getClient();
    const clientMock = mocked(client);
    const fetch = clientMock.fetch.getMockImplementation()!;
    clientMock.fetch.mockImplementation(async (...request) => {
      if (request[0] === '/mining-activities') return activities;
      return fetch(...request);
    });
    startAllocationChange.mockReset();
    startAllocationChange.mockResolvedValue(undefined);
    getMoveCapital().changeAllocation = startAllocationChange;
  },
  render: (_args, context) => ({
    components: { AppScreen, MiningScreen },
    setup() {
      Vue.onMounted(() => {
        void Vue.nextTick().then(() => {
          basicEmitter.emit('openMiningCapitalOverlay');
        });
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
} satisfies Meta<typeof MiningCapitalOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ChangeCapital: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    const overlay = within(await canvas.findByTestId('MiningCapitalOverlay'));
    for (const button of await overlay.findAllByRole('button', { name: 'Suggested' })) {
      await userEvent.click(button);
    }
  },
};

export const SetupCapital: Story = {
  beforeEach: () => {
    const scenario = setupWalletScenario('defaultArgon');
    const config = getConfig();
    Object.assign(config, {
      selectedTab: TopTab.Mining,
      miningSetupStatus: MiningSetupStatus.Checklist,
      isServerAdded: true,
      isServerInstalled: true,
      hasSavedBiddingRules: true,
    });
    const wallets = useWallets();
    for (const wallet of [wallets.defaultArgonWallet, wallets.miningBotWallet]) {
      Object.assign(wallet, {
        availableMicrogons: 0n,
        availableMicronots: 0n,
        reservedMicrogons: 0n,
        reservedMicronots: 0n,
      });
    }
    Object.assign(wallets, { defaultArgonSpendableMicrogons: 0n, totalMiningMicrogons: 0n });
    config.biddingRules.initialMicrogonRequirement = 500_000_000n;
    config.biddingRules.initialMicronotRequirement = 100_000_000n;
    return scenario.cleanup;
  },
  afterEach: () => {
    document.querySelectorAll('[role="dialog"]').forEach(dialog => dialog.setAttribute('inert', ''));
  },
  render: () => ({
    components: { AppScreen, MiningScreen, WalletOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openMiningCapitalOverlay'));
    },
    template:
      '<AppScreen scenarioLabel="Fixed mining setup capital preview"><MiningScreen /><WalletOverlay /></AppScreen>',
  }),
};

export const CapitalChangeResumes: Story = {
  name: 'Capital Change Resumes',
  beforeEach: () => {
    getMoveCapital().data.pendingAllocationChange = createCapitalChangeInProgress();
  },
};

export const CapitalChangeCompleted: Story = {
  name: 'Capital Change Completed',
  beforeEach: () => {
    getMoveCapital().data.pendingAllocationChange = createCapitalChangeInProgress();
  },
  play: async () => {
    getMoveCapital().data.pendingAllocationChange = undefined;
    await Vue.nextTick();
  },
};

export const CapitalChangeSubmissionError: Story = {
  name: 'Capital Change Submission Error',
  beforeEach: () => {
    startAllocationChange.mockRejectedValue(new Error('The mining capital change could not be signed.'));
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);

    const overlay = await canvas.findByTestId('MiningCapitalOverlay');
    await userEvent.click(await within(overlay).findByRole('button', { name: 'Save Changes' }));
  },
};

export const RoundedCapitalSliders: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);

    const argonSection = within(await canvas.findByTestId('MiningCapitalForm.argonSection'));
    const argonotSection = within(canvas.getByTestId('MiningCapitalForm.argonotSection'));
    argonSection.getByRole('slider', { name: 'ARGN bidding capital' }).focus();
    await userEvent.keyboard('{ArrowLeft}');
    argonotSection.getByRole('slider', { name: 'ARGNOT bidding capital' }).focus();
    await userEvent.keyboard('{ArrowLeft}');
  },
};

export const WholeNumberSliderBelowTen: Story = {
  beforeEach: useSmallCapitalRangeScenario,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);

    const argonSection = within(await canvas.findByTestId('MiningCapitalForm.argonSection'));
    argonSection.getByRole('slider', { name: 'ARGN bidding capital' }).focus();
    await userEvent.keyboard('{ArrowLeft}');
  },
};

export const ExactCapitalInput: Story = {
  beforeEach: useSmallCapitalRangeScenario,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);

    const argonInput = within(await canvas.findByTestId('MiningCapitalForm.argonSection')).getByTestId('input-number');
    await userEvent.clear(argonInput);
    await userEvent.type(argonInput, '5.37');
    await userEvent.tab();
  },
};

export const ArgonotRequirement: Story = {
  beforeEach: () => {
    const wallets = useWallets();
    Object.assign(wallets, { defaultArgonSpendableMicrogons: 40_000_000_000n });
    wallets.defaultArgonWallet.availableMicrogons = 40_001_000_000n;
    getMyMiningSeats().allWinningBids = [];
    Object.assign(getMyMiningSeats().pendingBids, {
      bidCount: 0,
      microgonsBidTotal: 0n,
      micronotsStakedTotal: 0n,
    });
    wallets.defaultArgonWallet.availableMicronots = 30_000_000_000n;
    Object.assign(wallets.miningBotWallet, {
      availableMicrogons: 30_000_000_000n,
      reservedMicrogons: 0n,
      availableMicronots: 20_000_000_000n,
      reservedMicronots: 0n,
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);

    const argonInput = within(await canvas.findByTestId('MiningCapitalForm.argonSection')).getByTestId('input-number');
    const argonotInput = within(canvas.getByTestId('MiningCapitalForm.argonotSection')).getByTestId('input-number');
    await userEvent.clear(argonInput);
    await userEvent.type(argonInput, '60000');
    await userEvent.tab();
    await userEvent.clear(argonotInput);
    await userEvent.type(argonotInput, '380');
    await userEvent.tab();
  },
};

export const HigherLockedBidBalances: Story = {
  beforeEach: () => {
    getMyMiningSeats().allWinningBids = Array.from({ length: 7 }, (_, index) => ({
      address: `5SyntheticLockedBid${index}`,
      subAccountIndex: index,
      bidPosition: index,
      lastBidAtTick: 2_000_096,
      microgonsPerSeat: 57_800_000_000n / 7n + (index === 0 ? 57_800_000_000n % 7n : 0n),
      micronotsStakedPerSeat: 39_080_000_000n / 7n,
    }));
    useWallets().miningBotWallet.reservedMicronots = 39_080_000_000n;
    Object.assign(getMyMiningSeats().pendingBids, {
      bidCount: 7,
      microgonsBidTotal: 57_800_000_000n,
      micronotsStakedTotal: 39_080_000_000n,
    });
  },
};
