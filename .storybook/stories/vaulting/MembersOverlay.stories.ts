import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { BondLot, MICRONOTS_PER_ARGONOT } from '@argonprotocol/apps-core';
import MembersOverlay from '../../../src-vue/overlays/MembersOverlay.vue';
import { getMyVault } from '../../../src-vue/stores/vaults.ts';
import { getBitcoinLocks } from '../../../src-vue/stores/bitcoin.ts';
import { getArgonBonds } from '../../../src-vue/stores/argonBonds.ts';
import { useCertificationController } from '../../../src-vue/stores/certificationController.ts';
import {
  onboardingMemberInvite,
  setupVaultingPortfolioScenario,
} from '../../scenarios/setupVaultingPortfolioScenario.ts';

const meta = {
  title: 'Vaulting/Members',
  component: MembersOverlay,
  beforeEach: async () => {
    setupVaultingPortfolioScenario();
    const controller = useCertificationController();
    await Vue.nextTick();
    controller.setOperationalInvites([onboardingMemberInvite]);
    const myVault = getMyVault();
    const bitcoinLocks = getBitcoinLocks();
    const ownerAccount = myVault.createdVault!.operatorAccountId;
    for (const lock of bitcoinLocks.getAllLocks({ includeHistoryRecoveryPending: true })) {
      lock.ownerAccount = ownerAccount;
    }
    myVault.walletKeys.vaultingAddress = ownerAccount;
    myVault.walletKeys.defaultArgonAddress = ownerAccount;
    myVault.data.argonotCommitment = {
      ...myVault.data.argonotCommitment,
      heldMicronots: 750n * BigInt(MICRONOTS_PER_ARGONOT),
      committedMicronots: 750n * BigInt(MICRONOTS_PER_ARGONOT),
    };
    Object.assign(myVault, { bitcoinLocks });
  },
  afterEach: () => {
    document.querySelectorAll('[role="dialog"]').forEach(dialog => dialog.setAttribute('inert', ''));
  },
  render: args => ({
    components: { MembersOverlay },
    setup: () => ({ isOpen: Vue.ref(args.isOpen) }),
    template:
      '<div class="pointer-events-none fixed top-2 right-3 z-50 rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-sm">Fixed members preview · Example accounts</div><MembersOverlay :isOpen="isOpen" @close="isOpen = false" inert />',
  }),
  args: { isOpen: true },
} satisfies Meta<typeof MembersOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CurrentMembers: Story = {};

export const Loading: Story = {
  beforeEach: () => {
    getMyVault().data.isLoaded = false;
  },
};

export const PaginatedMembers: Story = {
  beforeEach: () => {
    const myVault = getMyVault();
    const state = getArgonBonds().data.vaultsById[myVault.vaultId!];
    const { id: _id, ...lotState } = state.bondLots[0];
    state.bondLots = Array.from(
      { length: 22 },
      (_, index) =>
        new BondLot(100 + index, { ...lotState, owner: `5SyntheticVaultMember${index + 1}`, bonds: index + 1 }),
    );
  },
};
