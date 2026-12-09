import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import BigNumber from 'bignumber.js';
import { fn, userEvent, within } from 'storybook/test';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import VaultSettingsPanel from '../../../src-vue/panels/VaultSettingsPanel.vue';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { getMyVault } from '../../../src-vue/stores/vaults.ts';
import { ExtrinsicType, TransactionStatus } from '../../../src-vue/lib/db/TransactionsTable.ts';
import { createScenarioTransactionInfo } from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { setupFlexibleAssetsScenario } from '../../scenarios/setupOnboardingOverlayScenario.ts';

async function freezeSettingsPreview() {
  await Vue.nextTick();
  document.querySelectorAll('[role="dialog"]').forEach(dialog => dialog.setAttribute('inert', ''));
}

const meta = {
  title: 'Vaulting/Settings Preview',
  component: VaultSettingsPanel,
  beforeEach: () => {
    setupFlexibleAssetsScenario('eligible');
    const myVault = getMyVault();
    myVault.updateSettings = fn(async () => {
      throw new Error('Saving is disabled in this fixed preview.');
    });
    myVault.createdVault!.terms = { bitcoinBaseFee: 2_000_000n, bitcoinAnnualPercentRate: BigNumber(0.034) };
    getConfig().vaultSetup.btcFlatFee = 2_000_000n;
    getConfig().vaultSetup.btcPctFee = 3.4;
    const dateNow = Date.now;
    Date.now = () => Date.UTC(2026, 9, 5, 12);
    return () => {
      Date.now = dateNow;
    };
  },
  play: freezeSettingsPreview,
  render: () => ({
    components: { VaultSettingsPanel },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openVaultSettingsOverlay'));
    },
    template:
      '<div class="fixed top-2 right-3 z-[10000] rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-sm">Fixed settings preview · Example values</div><VaultSettingsPanel />',
  }),
} satisfies Meta<typeof VaultSettingsPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Settings: Story = {};

export const LoadingSettings: Story = {
  beforeEach: () => {
    getMyVault().data.createdVault = null;
    getMyVault().data.isLoaded = false;
  },
};

export const VaultRequired: Story = {
  beforeEach: () => {
    getMyVault().data.createdVault = null;
  },
};

export const BitcoinFeeSaveFailed: Story = {
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Save Fees' }));
    await canvas.findByText('Saving is disabled in this fixed preview.');
    await freezeSettingsPreview();
  },
};

export const BitcoinFeePersistenceFailed: Story = {
  beforeEach: () => {
    getMyVault().updateSettings = fn(async () =>
      createScenarioTransactionInfo({
        extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
        metadata: { vaultId: 7 },
        status: TransactionStatus.Finalized,
      }),
    );
    getConfig().saveVaultSetup = fn(async () => {
      throw new Error('Unable to save Bitcoin locking fees. Please retry.');
    });
  },
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Save Fees' }));
    await canvas.findByText('Unable to save Bitcoin locking fees. Please retry.');
    await freezeSettingsPreview();
  },
};

export const NoEligibleAssets: Story = {
  beforeEach: () => setupFlexibleAssetsScenario('empty'),
};

export const LoadingAssets: Story = {
  beforeEach: () => setupFlexibleAssetsScenario('loading'),
};

export const PartiallyDisplacedAssets: Story = {
  beforeEach: () => setupFlexibleAssetsScenario('partiallyDisplaced'),
};

export const FullyDisplacedAssets: Story = {
  beforeEach: () => setupFlexibleAssetsScenario('fullyDisplaced'),
};

export const DisplacementUnavailable: Story = {
  beforeEach: () => setupFlexibleAssetsScenario('displacementUnavailable'),
};

export const UpdatingAssets: Story = {
  beforeEach: () => setupFlexibleAssetsScenario('progress'),
};

export const UpdateFailed: Story = {
  beforeEach: () => setupFlexibleAssetsScenario('progressError'),
};
