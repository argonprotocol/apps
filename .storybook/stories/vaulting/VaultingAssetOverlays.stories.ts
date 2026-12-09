import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import VaultingAssetsOverlay from '../../../src-vue/overlays/VaultingAssetsOverlay.vue';
import { getMyVault } from '../../../src-vue/stores/vaults.ts';
import { getBitcoinLocks } from '../../../src-vue/stores/bitcoin.ts';
import { getCurrency } from '../../../src-vue/stores/currency.ts';
import { getWalletKeys } from '../../../src-vue/stores/wallets.ts';
import { useCertificationController } from '../../../src-vue/stores/certificationController.ts';
import {
  onboardingMemberInvite,
  setupVaultingPortfolioScenario,
} from '../../scenarios/setupVaultingPortfolioScenario.ts';

const meta = {
  title: 'Vaulting/Stabilization assets',
  component: VaultingAssetsOverlay,
  beforeEach: async () => {
    setupVaultingPortfolioScenario();
    const controller = useCertificationController();
    await Vue.nextTick();
    controller.setOperationalInvites([onboardingMemberInvite]);
    const myVault = getMyVault();
    const bitcoinLocks = getBitcoinLocks();
    const ownerAccount = myVault.createdVault!.operatorAccountId;
    getWalletKeys().defaultArgonAddress = ownerAccount;
    myVault.walletKeys.vaultingAddress = ownerAccount;
    for (const lock of bitcoinLocks.getAllLocks()) lock.ownerAccount = ownerAccount;
    Object.assign(myVault, { bitcoinLocks });
  },
  afterEach: () => {
    document.querySelectorAll('[role="dialog"]').forEach(dialog => dialog.setAttribute('inert', ''));
  },
  render: args => ({
    components: { VaultingAssetsOverlay },
    setup: () => ({ args, isOpen: Vue.ref(args.isOpen) }),
    template:
      '<div class="fixed top-2 right-3 rounded-full border border-slate-400/40 bg-white px-3 py-1 text-xs text-slate-600">Fixed asset preview · Example accounts</div><VaultingAssetsOverlay :isOpen="isOpen" :initialSection="args.initialSection" @close="isOpen = false" inert />',
  }),
  args: { isOpen: true, initialSection: 'bitcoin' },
} satisfies Meta<typeof VaultingAssetsOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const BitcoinMap: Story = { name: 'Bitcoin Liquids with capacity map and assets' };
export const BitcoinLiquidSpaceAvailable: Story = {
  beforeEach: () => {
    const myVault = getMyVault();
    myVault.createdVault!.securitization = myVault.data.bitcoinLiquidSecuredValueMicrogons! + 20_000_000n;
  },
};
export const BitcoinLiquidOverflow: Story = {
  beforeEach: () => {
    const myVault = getMyVault();
    myVault.createdVault!.securitization = myVault.data.bitcoinLiquidSecuredValueMicrogons! - 140_000_000n;
  },
};
export const BitcoinLiquidCapacityFilled: Story = {
  beforeEach: () => {
    const myVault = getMyVault();
    myVault.createdVault!.securitization = myVault.data.bitcoinLiquidSecuredValueMicrogons!;
  },
};
export const BondMap: Story = { name: 'Argon Bonds with capacity map and assets', args: { initialSection: 'bonds' } };
export const BondSpaceAvailable: Story = {
  args: { initialSection: 'bonds' },
  beforeEach: () => {
    getMyVault().createdVault!.securitization = 1_150_000_000n;
  },
};
export const BondOverflow: Story = {
  args: { initialSection: 'bonds' },
  beforeEach: () => {
    getMyVault().createdVault!.securitization = 900_000_000n;
  },
};
export const BondCapacityFilled: Story = {
  args: { initialSection: 'bonds' },
  beforeEach: () => {
    getMyVault().createdVault!.securitization = 1_040_000_000n;
  },
};
export const Upstream: Story = { args: { initialSection: 'upstream' } };
export const Argonots: Story = {
  args: { initialSection: 'argonots' },
  beforeEach: () => {
    const myVault = getMyVault();
    const currency = getCurrency();
    currency.microgonsPer.ARGNOT = 2_000_000n;
    currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.times(0).plus(2);
    myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, heldMicronots: 600_000_000n };
  },
};
export const ArgonotOverflow: Story = {
  args: { initialSection: 'argonots' },
  beforeEach: () => {
    const myVault = getMyVault();
    const currency = getCurrency();
    currency.microgonsPer.ARGNOT = 2_000_000n;
    currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.times(0).plus(2);
    myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, heldMicronots: 2_800_000_000n };
  },
};
