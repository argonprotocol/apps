import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { BondLot, MICRONOTS_PER_ARGONOT } from '@argonprotocol/apps-core';
import VaultingAssetsOverlay from '../../../src-vue/overlays/VaultingAssetsOverlay.vue';
import { getMyVault } from '../../../src-vue/stores/vaults.ts';
import { getBitcoinLocks } from '../../../src-vue/stores/bitcoin.ts';
import { getArgonBonds } from '../../../src-vue/stores/argonBonds.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { getWalletKeys } from '../../../src-vue/stores/wallets.ts';
import { useCertificationController } from '../../../src-vue/stores/certificationController.ts';
import {
  onboardingMemberInvite,
  setupVaultingPortfolioScenario,
} from '../../scenarios/setupVaultingPortfolioScenario.ts';

const meta = {
  title: 'Vaulting/Assets',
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
    for (const lock of bitcoinLocks.getAllLocks({ includeHistoryRecoveryPending: true })) {
      lock.ownerAccount = ownerAccount;
    }
    myVault.walletKeys.vaultingAddress = ownerAccount;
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
    components: { VaultingAssetsOverlay },
    setup: () => ({ isOpen: Vue.ref(args.isOpen), initialSection: args.initialSection }),
    template:
      '<div class="pointer-events-none fixed top-2 right-3 z-50 rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-sm">Fixed assets preview · Example accounts</div><VaultingAssetsOverlay :isOpen="isOpen" :initialSection="initialSection" @close="isOpen = false" inert />',
  }),
  args: { isOpen: true },
} satisfies Meta<typeof VaultingAssetsOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CurrentAssets: Story = {};

export const Upstream: Story = {
  args: { initialSection: 'upstream' },
  beforeEach: () => {
    const myVault = getMyVault();
    const bonds = getArgonBonds();
    const vaultId = myVault.data.upstreamContribution!.vaultId!;
    getConfig().upstreamOperator = { vaultId, name: 'Example Upstream' };
    const { id: originalLotId, ...lot } = bonds.data.bondLots[0];
    if (lot.program.type !== 'Vault') throw new Error('Expected the synthetic vault bond');
    bonds.data.bondLots = [
      ...bonds.data.bondLots,
      new BondLot(
        originalLotId + 10,
        {
          ...lot,
          program: { type: 'Vault', value: { ...lot.program.value, vaultId } },
          bonds: 2_000,
        },
        myVault.walletKeys.vaultingAddress,
      ),
    ];
    const bitcoinLocks = getBitcoinLocks();
    const locks = bitcoinLocks.getAllLocks();
    bitcoinLocks.getAllLocks = () => [
      ...locks,
      {
        ...locks[0],
        uuid: 'synthetic-upstream-liquid',
        lockId: 81,
        vaultId,
        fundedSatoshis: 25_000_000n,
        fissionedSatoshis: 25_000_000n,
        securitizationCoverageMicrogons: 3_000_000_000n,
      },
    ];
  },
};
