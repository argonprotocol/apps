import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { fn, userEvent, within } from 'storybook/test';
import AppScreen from '../../components/AppScreen.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { TopTab, VaultingSetupStatus } from '../../../src-vue/interfaces/IConfig.ts';
import VaultSettingsPanel from '../../../src-vue/panels/VaultSettingsPanel.vue';
import VaultingArgonCapitalOverlay from '../../../src-vue/overlays/VaultingArgonCapitalOverlay.vue';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import Vaulting from '../../../src-vue/screens/Vaulting.vue';

const meta = {
  title: 'Vaulting/Configuration',
  component: VaultSettingsPanel,
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Vaulting,
      config: { vaultingSetupStatus: VaultingSetupStatus.Checklist, isServerAdded: true },
    });
    const config = getConfig();
    config.saveVaultSetup = fn(async (setup = config.vaultSetup) => {
      config.vaultSetup = setup;
      Object.assign(config, { hasSavedVaultSetup: true });
    });
  },
  render: () => ({
    components: { AppScreen, Vaulting, VaultSettingsPanel, VaultingArgonCapitalOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openVaultSettingsOverlay'));
    },
    template:
      '<AppScreen scenarioLabel="Fixed vault setup settings preview"><Vaulting /></AppScreen><VaultSettingsPanel /><VaultingArgonCapitalOverlay inert />',
  }),
  play: async () => {
    await within(document.body).findByRole('button', { name: 'Confirm Settings' });
    document.querySelector('[role="dialog"]')?.setAttribute('inert', '');
  },
} satisfies Meta<typeof VaultSettingsPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Creation: Story = {};

export const CreationSaveError: Story = {
  beforeEach: () => {
    getConfig().saveVaultSetup = fn(async () => {
      throw new Error('Unable to save vault settings. Please retry.');
    });
  },
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Confirm Settings' }));
    await canvas.findByText('Unable to save vault settings. Please retry.');
    document.querySelector('[role="dialog"]')?.setAttribute('inert', '');
  },
};
