import { beforeEach, expect, it, vi } from 'vitest';
import { h, reactive } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { NavigationMenuRoot } from 'reka-ui';
import { Config } from '../lib/Config.ts';
import { InstallStepErrorType, InstallStepStatus, ServerType, type IConfig } from '../interfaces/IConfig.ts';
import ServerMenu from '../navigation/ServerMenu.vue';

const config = reactive({
  isServerAdded: true,
  isServerInstalled: true,
  isServerInstalling: false,
  experimental: {} as IConfig['experimental'],
  serverInstaller: Config.getDefault('serverInstaller') as IConfig['serverInstaller'],
  serverDetails: { type: ServerType.DigitalOcean, ipAddress: '203.0.113.10' },
  serverReplacement: undefined as IConfig['serverReplacement'],
});
const installer = reactive({ isRunning: false });
const maintenance = reactive({ requiresReplacement: false });
const servers = reactive({
  isRunning: false,
  isRestarting: false,
  replacementSteps: {},
  replacementError: '',
  automaticRebootError: '',
});

vi.mock('../stores/config.ts', () => ({ getConfig: () => config }));
vi.mock('../stores/server.ts', () => ({ getServerApiClient: () => ({ canAccessServer: true }) }));
vi.mock('../stores/startup.ts', () => ({
  getInstaller: () => installer,
  getServerMaintenance: () => maintenance,
  getServers: () => servers,
}));
vi.mock('../stores/myMiningSeats.ts', () => ({ getMyMiningSeats: () => ({ serverState: {} }) }));
vi.mock('../assets/cloud-server-outline.svg?component', () => ({ default: { render: () => null } }));
vi.mock('../assets/plugin.svg?component', () => ({ default: { render: () => null } }));
vi.mock('../assets/desktop.svg?component', () => ({ default: { render: () => null } }));

beforeEach(() => {
  config.isServerAdded = true;
  config.isServerInstalled = true;
  config.isServerInstalling = false;
  config.experimental = {};
  config.serverInstaller = Config.getDefault('serverInstaller') as IConfig['serverInstaller'];
  config.serverReplacement = undefined;
  installer.isRunning = false;
  servers.isRestarting = false;
  servers.automaticRebootError = '';
  maintenance.requiresReplacement = false;
});

it('keeps completed replacement cleanup visible until the previous server is removed', async () => {
  config.experimental.serverMaintenance = true;
  config.serverReplacement = { fromServerId: 'previous-server', serverId: 'active-server', phase: 'complete' };
  const completed = await renderToString(h(NavigationMenuRoot, { modelValue: 'server' }, () => h(ServerMenu)));
  expect(completed).toContain('Your new server is active. You can delete the previous server.');
  expect(completed).not.toContain('Activation needs to continue');
  expect(completed).not.toContain('ATTENTION');
  expect(completed).not.toContain('REPLACING');
  expect(completed).not.toContain('View Progress');

  servers.automaticRebootError = 'Could not confirm the reboot.';
  const rebootFailed = await renderToString(h(NavigationMenuRoot, { modelValue: 'server' }, () => h(ServerMenu)));
  expect(rebootFailed).toContain('Could not confirm the reboot.');
  expect(rebootFailed).toContain('Your new server is active.');

  config.experimental = {};
  const featureDisabled = await renderToString(h(NavigationMenuRoot, { modelValue: 'server' }, () => h(ServerMenu)));
  expect(featureDisabled).toContain('Your new server is active.');

  config.serverReplacement = undefined;
  const cleanedUp = await renderToString(h(NavigationMenuRoot, { modelValue: 'server' }, () => h(ServerMenu)));
  expect(cleanedUp).not.toContain('Your new server is active.');
});

it('keeps server details available and summarizes the existing installer steps during an update', async () => {
  config.isServerAdded = false;
  config.isServerInstalled = false;
  const setup = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(setup).not.toContain('data-reka-collection-item');
  expect(setup).not.toContain('SETUP');

  config.isServerAdded = true;
  config.isServerInstalled = true;
  const idle = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(idle).toContain('Server status and details');
  expect(idle).toContain('text-slate-500');
  expect(idle).not.toContain('text-argon-600/70');
  expect(idle).not.toContain('UPDATING');
  expect(idle).not.toContain('server-update-progress');

  config.isServerInstalling = true;
  for (const key of ['ServerConnect', 'FileUpload', 'UbuntuCheck'] as const) {
    config.serverInstaller[key].status = InstallStepStatus.Completed;
  }
  config.serverInstaller.DockerInstall.status = InstallStepStatus.Working;
  config.serverInstaller.DockerInstall.progress = 50;
  // Pending steps can retain a prior progress value; the detailed checklist treats them as zero.
  config.serverInstaller.ArgonInstall.progress = 100;

  const updating = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(updating).toContain('UPDATING');
  expect(updating).toContain('text-argon-600/70');
  expect(updating).toContain('50% complete.');
  expect(updating).toContain('data-progress="50"');

  config.serverInstaller.errorType = InstallStepErrorType.DockerInstall;
  const failed = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(failed).toContain('ATTENTION');
  expect(failed).toContain('text-amber-600');
  expect(failed).not.toContain('server-update-progress');

  config.serverInstaller.errorType = null;
  config.isServerInstalling = false;
  const complete = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(complete).toContain('Server status and details');
  expect(complete).not.toContain('UPDATING');
  expect(complete).not.toContain('ATTENTION');
});

it('keeps replacement attention experimental and reports automatic reboot failures normally', async () => {
  maintenance.requiresReplacement = true;
  const disabled = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(disabled).not.toContain('ATTENTION');

  config.experimental.serverMaintenance = true;
  const enabled = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(enabled).toContain('ATTENTION');
  expect(enabled).toContain('text-amber-600');

  servers.isRestarting = true;
  const rebooting = await renderToString(h(NavigationMenuRoot, { modelValue: 'server' }, () => h(ServerMenu)));
  expect(rebooting).toContain('Rebooting…');
  expect(rebooting).toContain('DigitalOcean');
  expect(rebooting).toContain('203.0.113.10');
  expect(rebooting).toContain('aria-busy="true"');
  expect(rebooting).toContain('text-slate-500');
  expect(rebooting).not.toContain('text-argon-600/70');
  expect(rebooting).not.toContain('ATTENTION');
  expect(rebooting).not.toContain('text-amber-600');
  expect(rebooting).not.toContain('server-update-progress');

  servers.isRestarting = false;
  const stillRequired = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(stillRequired).toContain('ATTENTION');

  maintenance.requiresReplacement = false;
  config.experimental = {};
  servers.automaticRebootError = 'Could not confirm the reboot. Open Server options before retrying Reboot Server.';
  const failedReboot = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(failedReboot).toContain('ATTENTION');
  expect(failedReboot).toContain('text-amber-600');
  servers.automaticRebootError = '';
  const resolved = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(resolved).not.toContain('ATTENTION');

  config.experimental = {};
  maintenance.requiresReplacement = true;
  const unsupported = await renderToString(h(NavigationMenuRoot, () => h(ServerMenu)));
  expect(unsupported).not.toContain('ATTENTION');
});
