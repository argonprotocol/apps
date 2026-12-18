import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { userEvent, within } from 'storybook/test';
import { action } from 'storybook/actions';
import * as Vue from 'vue';
import { summarizeAccountCommitment, type AccountCommitmentReady } from '@argonprotocol/apps-core';
import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import AccountCommitmentOverlay from '../../../src-vue/overlays/AccountCommitmentOverlay.vue';
import { useFinancials } from '../../../src-vue/stores/financials.ts';
import { getWalletsForArgon } from '../../../src-vue/stores/wallets.ts';
import AppScreen from '../../components/AppScreen.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { setupCollectScenario } from '../../scenarios/setupCollectScenario.ts';

const programExitCirculation = 1_000_000_000_000n * 1_000_000n;
const freeBalance = { availableMicrogons: 200_000_000n, availableMicronots: 50_000_000n };
const enrollment: AccountCommitmentReady = {
  status: 'ready',
  account: '5SyntheticCommitmentAccount',
  defaultAccount: '5SyntheticCommitmentAccount',
  frameId: 50,
  hasEnrolled: false,
  currentTerms: null,
  rewardShareParts: 10_000,
  baseRewardShareParts: 10_000,
  circulationAtFrameStart: 2_000_000_000n * 1_000_000n,
  programExitCirculation,
  maxNoticeFrames: 365,
  netExternalInvestmentInMicrogons: 500_000_000n,
  reservedWithdrawableValueInMicrogons: 0n,
  notices: [],
  held: { Argon: { total: 0n, eligible: 0n }, Argonot: { total: 0n, eligible: 0n } },
};

const meta = {
  title: 'Vaulting/Network commitment',
  component: AccountCommitmentOverlay,
  args: { freeBalance },
  parameters: { controls: { disable: true } },
  beforeEach: async () => {
    setupAppScenario({ selectedTab: TopTab.Vaulting });
    await setupCollectScenario();
    const account = useFinancials().accountSnapshot!.accounts[0];
    Object.assign(account, freeBalance);
  },
  render: args => ({
    components: { AppScreen, AccountCommitmentOverlay },
    setup() {
      const isOpen = Vue.ref(true);
      const onContinueToCollect = action('Continue to Collect');
      const financials = useFinancials();
      const account = financials.accountSnapshot!.accounts[0];
      const snapshot = { ...args.snapshot, account: account.address, defaultAccount: account.address };
      getWalletsForArgon().data.commitmentSnapshots = new Map([[account.address, snapshot]]);
      return { args, snapshot, freeBalance: account, isOpen, onContinueToCollect };
    },
    template:
      '<AppScreen scenarioLabel="Interactive commitment preview · Continue logs selection" /><AccountCommitmentOverlay v-if="isOpen" :snapshot="snapshot" :freeBalance="freeBalance" :initialSelection="args.initialSelection" @close="isOpen = false" @continueToCollect="onContinueToCollect" />',
  }),
} satisfies Meta<typeof AccountCommitmentOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FirstEnrollment: Story = {
  args: {
    snapshot: enrollment,
  },
};

export const ReducingCommitment: Story = {
  args: {
    snapshot: summarizeAccountCommitment({
      account: enrollment.account,
      defaultAccount: enrollment.defaultAccount,
      frameId: enrollment.frameId,
      record: {
        hasEnrolled: true,
        commitment: {
          initial: { noticeFrames: 365, exitCirculation: programExitCirculation },
          changedAtFrame: enrollment.frameId - 1,
          change: { type: 'Shorten', value: { noticeFrames: 180 } },
        },
        transferInValueInMicrogons: enrollment.netExternalInvestmentInMicrogons,
        transferOutValueInMicrogons: 0n,
        reservedWithdrawableValueInMicrogons: 0n,
        forfeitedEarningsInMicrogons: 0n,
        investmentHistoryBackfilledToBlock: 0,
      },
      notices: [],
      circulationAtFrameStart: enrollment.circulationAtFrameStart,
      maxNoticeFrames: enrollment.maxNoticeFrames,
      programExitCirculation,
      baseRewardShareParts: enrollment.baseRewardShareParts,
    }),
  },
  play: async () => {
    const dialog = await within(document.body).findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'View details' }));
    await userEvent.hover(within(dialog).getByRole('button', { name: 'Proposed earnings share over time' }));
  },
};

export const CollectionDetails: Story = {
  args: {
    snapshot: enrollment,
    initialSelection: {
      terms: { noticeFrames: 137, exitCirculation: 334_000_000_000n * 1_000_000n },
      withdrawableArgons: 0n,
      withdrawableArgonots: 0n,
    },
  },
  play: async () => {
    const dialog = await within(document.body).findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'View details' }));
    const scrollArea = dialog.querySelector('.overflow-y-auto');
    if (scrollArea) scrollArea.scrollTop = scrollArea.scrollHeight;
  },
};
