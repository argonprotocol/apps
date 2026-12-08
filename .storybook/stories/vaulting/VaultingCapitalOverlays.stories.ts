import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { fn } from 'storybook/test';
import { calculateVaultPositionValue, type IVaultCapitalEvent } from '@argonprotocol/apps-core';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import VaultingArgonCapitalOverlay from '../../../src-vue/overlays/VaultingArgonCapitalOverlay.vue';
import VaultingArgonotCapitalOverlay from '../../../src-vue/overlays/VaultingArgonotCapitalOverlay.vue';
import VaultingCapitalInvestedOverlay from '../../../src-vue/overlays/VaultingCapitalInvestedOverlay.vue';
import { getMyVault, getVaults } from '../../../src-vue/stores/vaults.ts';
import { getBitcoinLocks } from '../../../src-vue/stores/bitcoin.ts';
import { useWallets } from '../../../src-vue/stores/wallets.ts';
import { useFinancials } from '../../../src-vue/stores/financials.ts';
import { createFinancialPosition } from '../../../src-vue/interfaces/IFinancialPosition.ts';
import { reduceFinancialPositions } from '../../../src-vue/lib/financials/index.ts';
import { MyVault, type IVaultIncreaseAllocationMetadata } from '../../../src-vue/lib/MyVault.ts';
import { ExtrinsicType } from '../../../src-vue/lib/db/TransactionsTable.ts';
import { createScenarioTransactionInfo } from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { setupVaultingPortfolioScenario } from '../../scenarios/setupVaultingPortfolioScenario.ts';
import { setupWalletScenario } from '../../scenarios/setupWalletScenario.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import AppScreen from '../../components/AppScreen.vue';
import Vaulting from '../../../src-vue/screens/Vaulting.vue';
import WalletOverlay from '../../../src-vue/wallets/WalletOverlay.vue';
import { TopTab, VaultingSetupStatus, type IConfig } from '../../../src-vue/interfaces/IConfig.ts';

const meta = {
  title: 'Vaulting/Capital',
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const myVault = getMyVault();
    // Vue's proxy keeps the Vault instance, including its private methods.
    myVault.data.createdVault = Vue.reactive(myVault.createdVault!) as MyVault['createdVault'];
    getBitcoinLocks().data.oracleBitcoinBlockHeight = 860_000;
    myVault.estimateSecuritizationFee = fn(async () => 10_000n);
    myVault.setVaultSecuritization = fn(async () => {
      throw new Error('Saving is disabled in this fixed preview.');
    });
    myVault.data.argonotCommitment = {
      heldMicronots: 750_000_000n,
      committedMicronots: 500_000_000n,
      encumberedMicronots: 100_000_000n,
    };
    Object.defineProperties(myVault, {
      createdVault: Object.getOwnPropertyDescriptor(MyVault.prototype, 'createdVault')!,
      argonotSecuritizationTarget: Object.getOwnPropertyDescriptor(MyVault.prototype, 'argonotSecuritizationTarget')!,
    });
    Object.assign(useWallets(), { defaultArgonSpendableMicrogons: 1_000_000_000n });
    useWallets().defaultArgonWallet.availableMicronots = 3_000_000_000n;
    const dateNow = Date.now;
    Date.now = () => Date.UTC(2026, 9, 5, 12);
    return () => {
      Date.now = dateNow;
    };
  },
  afterEach: () => {
    document.querySelectorAll('[role="dialog"]').forEach(dialog => dialog.setAttribute('inert', ''));
  },
  render: args => ({
    components: { VaultingArgonCapitalOverlay, VaultingArgonotCapitalOverlay },
    setup() {
      Vue.onMounted(() => {
        if (args.asset === 'ARGN') basicEmitter.emit('openVaultingArgonCapitalOverlay');
        else basicEmitter.emit('openVaultingArgonotCapitalOverlay');
      });
    },
    template:
      '<div class="fixed top-2 right-3 z-[10000] rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-sm">Fixed capital preview · Example values</div><VaultingArgonCapitalOverlay inert /><VaultingArgonotCapitalOverlay inert />',
  }),
  args: { asset: 'ARGN' },
} satisfies Meta<{ asset: 'ARGN' | 'ARGNOT' }>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Argon: Story = {};

export const SetupCapital: Story = {
  beforeEach: () => {
    const scenario = setupWalletScenario('defaultArgon');
    const config = getConfig();
    Object.assign(config, {
      selectedTab: TopTab.Vaulting,
      vaultingSetupStatus: VaultingSetupStatus.Checklist,
      isServerAdded: true,
      isServerInstalled: true,
      hasSavedVaultSetup: true,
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
    config.vaultSetup.securitizationMicrogons = 2_400_000_000n;
    config.vaultSetup.committedMicronots = 50_000_000n;
    Object.assign(config, {
      saveVaultSetup: fn(async (setup: IConfig['vaultSetup']) => {
        config.vaultSetup = setup;
      }),
    });
    return scenario.cleanup;
  },
  render: () => ({
    components: { AppScreen, Vaulting, VaultingArgonCapitalOverlay, WalletOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openVaultingArgonCapitalOverlay'));
    },
    template:
      '<AppScreen scenarioLabel="Fixed vault setup capital preview"><Vaulting /><VaultingArgonCapitalOverlay inert /><WalletOverlay /></AppScreen>',
  }),
};

export const CapitalInvested: Story = {
  beforeEach: () => {
    const vault = getMyVault().createdVault!;
    const events: IVaultCapitalEvent[] = [
      { vaultId: vault.vaultId, eventType: 'created', securitization: 1_800_000_000n },
      {
        vaultId: vault.vaultId,
        eventType: 'modified',
        securitization: 2_400_000_000n,
        securitizationTarget: 2_400_000_000n,
      },
      {
        vaultId: vault.vaultId,
        eventType: 'modified',
        securitization: 2_400_000_000n,
        securitizationTarget: 2_100_000_000n,
      },
      { vaultId: vault.vaultId, eventType: 'releaseScheduled', securitization: 300_000_000n, releaseHeight: 912_560n },
      { vaultId: vault.vaultId, eventType: 'released', securitization: 300_000_000n },
      {
        vaultId: vault.vaultId,
        eventType: 'modified',
        securitization: 2_400_000_000n,
        securitizationTarget: 2_400_000_000n,
      },
    ];
    const capitalHistory = events.map((event, index) => ({
      ...event,
      id: index + 1,
      walletAddress: '5SyntheticVaultOperator',
      blockNumber: 18_000 + index * 10,
      blockHash: `0x${(index + 1).toString(16).padStart(64, '0')}`,
      blockTime: new Date(Date.UTC(2026, 7, 1 + index * 2, 12)),
      createdAt: new Date(Date.UTC(2026, 7, 15, 12)),
      extrinsicIndex: 2,
    }));
    const position = createFinancialPosition(
      'vault',
      {
        id: `vault:${vault.vaultId}`,
        label: 'Example Vault',
        lifecycle: 'active',
        vaultId: vault.vaultId,
        securitization: vault.securitization,
        uncollectedRevenue: 0n,
        capitalHistory,
        revenueHistory: [],
      },
      calculateVaultPositionValue({
        securitization: vault.securitization,
        capitalHistory,
        collectedRevenue: [],
      }),
    );
    Object.assign(useFinancials(), {
      financialPositionAggregate: reduceFinancialPositions([
        {
          group: 'vaulting',
          state: 'ready',
          observation: { observedAt: new Date(Date.UTC(2026, 7, 15, 12)), blockNumber: 18_050 },
          positions: [position],
        },
      ]),
    });
  },
  render: () => ({
    components: { VaultingCapitalInvestedOverlay },
    setup: () => ({ isOpen: Vue.ref(true) }),
    template:
      '<div class="fixed top-2 right-3 rounded-full border border-slate-400/40 bg-white px-3 py-1 text-xs text-slate-600">Fixed capital history preview · Example values</div><VaultingCapitalInvestedOverlay :isOpen="isOpen" @close="isOpen = false" />',
  }),
};

export const CapitalInvestedLoading: Story = {
  beforeEach: () => {
    Object.assign(useFinancials(), {
      financialPositionAggregate: reduceFinancialPositions([{ group: 'vaulting', state: 'loading', positions: [] }]),
    });
  },
  render: () => ({
    components: { VaultingCapitalInvestedOverlay },
    template:
      '<div class="fixed top-2 right-3 z-50 rounded-full border bg-white px-3 py-1 text-xs text-slate-600">Loading capital history · Fixed preview</div><VaultingCapitalInvestedOverlay :isOpen="true" inert />',
  }),
};

export const Argonot: Story = {
  args: { asset: 'ARGNOT' },
  beforeEach: () => {
    getVaults().currentState.argonotSecuritizationRewardRatio = 2;
  },
};

export const ArgonotEncumbered: Story = {
  args: { asset: 'ARGNOT' },
  beforeEach: () => {
    const myVault = getMyVault();
    myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, encumberedMicronots: 700_000_000n };
  },
};

function setupPendingWithdrawals() {
  const vault = getMyVault().createdVault!;
  vault.securitizationTarget = 2_100_000_000n;
  vault.securitizationReleaseSchedule.set(912_560, {
    lockedCommitments: 0n,
    relockableCommitments: 0n,
    argonWithdrawals: 300_000_000n,
    argonotWithdrawals: 100_000_000n,
  });
}

export const ArgonPendingWithdrawals: Story = {
  beforeEach: setupPendingWithdrawals,
};

export const ArgonotPendingWithdrawals: Story = {
  args: { asset: 'ARGNOT' },
  beforeEach: setupPendingWithdrawals,
};

export const CapitalChangeInProgress: Story = {
  beforeEach: () => {
    setupPendingWithdrawals();
    getMyVault().data.pendingAllocateTxInfo = createScenarioTransactionInfo<IVaultIncreaseAllocationMetadata>({
      extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
      metadata: {
        vaultId: 7,
        securitizationMicrogons: 2_900_000_000n,
        securitizationTargetChangeMicrogons: 800_000_000n,
      },
      progress: { progressPct: 54, confirmations: 1, expectedConfirmations: 4 },
    });
  },
};

export const CapitalChangeFailed: Story = {
  beforeEach: () => {
    getMyVault().data.pendingAllocateTxInfo = createScenarioTransactionInfo<IVaultIncreaseAllocationMetadata>({
      extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
      metadata: {
        vaultId: 7,
        securitizationMicrogons: 2_900_000_000n,
        securitizationTargetChangeMicrogons: 500_000_000n,
      },
      error: new Error('Unable to finish the capital change. Please retry.'),
      progress: { progressPct: 54, confirmations: 1, expectedConfirmations: 4 },
    });
  },
};
