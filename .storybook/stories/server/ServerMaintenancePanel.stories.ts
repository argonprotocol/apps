import type { Meta, StoryObj } from '@storybook/vue3-vite';
import ServerMaintenancePanel from '../../../src-vue/components/ServerMaintenancePanel.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { getServerMaintenance, getServers } from '../../../src-vue/stores/startup.ts';
import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import type { ServerMaintenanceStatus } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { fn, mocked } from 'storybook/test';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { getServerApiClient } from '../../../src-vue/stores/server.ts';
import { ServerMaintenance } from '../../../src-vue/lib/ServerMaintenance.ts';
import type { Config } from '../../../src-vue/lib/Config.ts';

const meta = {
  title: 'Server/Maintenance',
  component: ServerMaintenancePanel,
  render: () => ({
    components: { ServerMaintenancePanel },
    template: `<div class="max-w-3xl rounded border border-slate-300 bg-white p-5 text-base text-slate-700"><div class="mb-3 text-xs text-slate-500">Fixed state preview</div><ServerMaintenancePanel inert /></div>`,
  }),
} satisfies Meta<typeof ServerMaintenancePanel>;
export default meta;
type Story = StoryObj<typeof meta>;

const status: ServerMaintenanceStatus = {
  osName: 'Ubuntu 24.04 LTS',
  support: 'supported',
  standardSupportEndsAt: '2029-05-31',
  updates: {
    _schema_version: 'v1',
    result: 'success',
    data: {
      attributes: {
        unattended_upgrades_running: true,
        unattended_upgrades_last_run: '2026-11-30T08:00:00+00:00',
        unattended_upgrades_frequency_days: 1,
        unattended_upgrades_disabled_reason: null,
      },
    },
  },
  rebootRequired: true,
  generatedAt: '2026-11-30T09:00:00Z',
};

export const RestartRequired: Story = { beforeEach: () => setup(status) };
export const Restarting: Story = {
  beforeEach: () => setup(status, true),
};
export const ReportUnavailableDuringRestart: Story = {
  beforeEach: () => {
    setup(undefined, true);
    getServerMaintenance().error =
      'The host maintenance report is unavailable. Previously reported details are shown when available.';
  },
};
export const SupportEnded: Story = {
  beforeEach: () =>
    setup({
      ...status,
      osName: 'Ubuntu 25.04',
      support: 'ended',
      standardSupportEndsAt: '2026-01-15',
      rebootRequired: false,
    }),
};

function setup(maintenance: ServerMaintenanceStatus | undefined, isRestarting = false) {
  setupAppScenario({
    selectedTab: TopTab.Mining,
    config: { isServerInstalled: true, experimental: {} },
  });
  getServers().isRestarting = isRestarting;
  const report = Vue.reactive(new ServerMaintenance(getConfig() as Config, getServerApiClient()));
  report.status = maintenance;
  report.checkedAt = new Date('2026-11-30T09:00:00Z');
  report.refresh = fn(async () => undefined);
  mocked(getServerMaintenance).mockReturnValue(report);
}
