import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { fn, mocked, spyOn, userEvent, within } from 'storybook/test';
import { invoke } from '@tauri-apps/api/core';
import ReplaceServerOverlay from '../../../src-vue/overlays/ReplaceServerOverlay.vue';
import ServerConnectPanel from '../../../src-vue/panels/ServerConnectPanel.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import {
  InstallStepKey,
  InstallStepStatus,
  ServerType,
  TopTab,
  type IConfig,
} from '../../../src-vue/interfaces/IConfig.ts';
import { getInstaller, getServers } from '../../../src-vue/stores/startup.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { Config } from '../../../src-vue/lib/Config.ts';
import { getWalletKeys } from '../../../src-vue/stores/wallets.ts';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import { InstallStepStatusType } from '../../../src-vue/lib/ServerAdmin.ts';
import { ServerApiClient } from '../../../src-vue/lib/ServerApiClient.ts';

const meta = {
  title: 'Server/Replace Server',
  component: ReplaceServerOverlay,
  render: () => ({
    components: { ReplaceServerOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openReplaceServerOverlay'));
    },
    template: `<div class="fixed top-2 right-3 z-[10000] rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600">Fixed state preview</div><ReplaceServerOverlay inert />`,
  }),
} satisfies Meta<typeof ReplaceServerOverlay>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Start: Story = { beforeEach: () => setup(), render: renderServerConnection, play: freezeServerConnection };
export const ServerSelection: Story = {
  beforeEach: () => {
    setup();
    getConfig().digitalOceanAccount = undefined;
    Object.defineProperty(getConfig(), 'digitalOceanApiKey', { configurable: true, value: undefined });
  },
  render: renderServerConnection,
  play: freezeServerConnection,
};
export const NewDigitalOceanAccount: Story = {
  beforeEach: () => setup(),
  render: renderServerConnection,
  play: async () => {
    await userEvent.click(within(document.body).getByRole('tab', { name: 'New DigitalOcean Account' }));
    await freezeServerConnection();
  },
};
export const NewApiToken: Story = {
  beforeEach: () => setup(),
  render: renderServerConnection,
  play: async () => {
    await userEvent.click(within(document.body).getByRole('button', { name: 'How to create a new API token' }));
    await freezeServerConnection();
  },
};
export const CustomServerSetup: Story = {
  beforeEach: () => {
    setup();
    const config = getConfig();
    config.serverAdd = { customServer: { ipAddress: config.serverDetails.ipAddress, sshUser: 'root', port: 22 } };
    config.serverDetails = { ...config.serverDetails, type: ServerType.CustomServer };
  },
  render: renderServerConnection,
  play: freezeServerConnection,
};
export const LocalComputerSetup: Story = {
  beforeEach: () => {
    setup();
    const config = getConfig();
    config.serverDetails = { ...config.serverDetails, type: ServerType.LocalComputer };
    config.serverAdd = { localComputer: {} };
    mocked(invoke).mockImplementation(async command => {
      if (command === 'calculate_free_space') return 160 * 1024 ** 3;
      if (command === 'is_docker_running') return true;
      throw new Error(`Native action unavailable in this preview: ${command}`);
    });
  },
  render: renderServerConnection,
  play: freezeServerConnection,
};
export const Preparing: Story = {
  beforeEach: () => {
    setup('installing');
    const progress = spyOn(ServerApiClient, 'getArgonInstallProgress').mockResolvedValue(52);
    return () => progress.mockRestore();
  },
};
export const ReadyToSwitch: Story = { beforeEach: () => setup('ready') };
export const Replaced: Story = { beforeEach: () => setup('complete') };
export const DeleteConfirmation: Story = {
  beforeEach: () => setup('complete'),
  play: showDeleteConfirmation,
};
export const ManualDeletion: Story = {
  beforeEach: () => {
    setup('complete');
    const config = getConfig();
    const previous = config.servers.records.find(server => server.id === config.serverReplacement?.fromServerId)!;
    previous.details = { ...previous.details!, type: ServerType.CustomServer };
    previous.serverAdd = { customServer: { ipAddress: previous.details.ipAddress, sshUser: 'root', port: 22 } };
  },
  play: showDeleteConfirmation,
};
export const Activating: Story = { beforeEach: () => setup('activating') };

export const WaitingForConfirmation: Story = {
  beforeEach() {
    setup('activating');
    const config = getConfig();
    config.isServerInstalled = true;
    config.isServerInstalling = false;
    config.serverInstaller.MiningLaunch.status = InstallStepStatus.Completed;
    config.serverInstaller.MiningLaunch.progress = 100;
    getInstaller().isRunning = false;
    // Keep the fixed preview at the external network-confirmation boundary.
    getServers().isRunning = true;
  },
};

async function showDeleteConfirmation() {
  const button = Array.from(document.querySelectorAll('button')).find(
    button => button.textContent?.trim() === 'Delete and Close',
  );
  button!.click();
  await Vue.nextTick();
  // The portal sits outside the fixed preview's inert overlay.
  document.querySelector('[aria-label="Delete server"]')?.setAttribute('inert', '');
}

function renderServerConnection() {
  return {
    components: { ServerConnectPanel, ReplaceServerOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openReplaceServerOverlay'));
    },
    template: `<div class="fixed top-2 right-3 z-[10000] rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600">Fixed state preview</div><ServerConnectPanel /><ReplaceServerOverlay inert />`,
  };
}

async function freezeServerConnection() {
  await Vue.nextTick();
  document.querySelector('.ConnectOverlay')?.setAttribute('inert', '');
}

function setup(phase?: NonNullable<IConfig['serverReplacement']>['phase']) {
  const current = {
    ipAddress: '203.0.113.10',
    sshUser: 'root',
    type: ServerType.DigitalOcean,
    workDir: '~',
    digitalOceanDropletId: '100',
  };
  const replacement = { ...current, ipAddress: '203.0.113.20', digitalOceanDropletId: '200' };
  const hasSwitched = phase === 'activating' || phase === 'complete';
  setupAppScenario({
    selectedTab: TopTab.Mining,
    config: {
      serverDetails: hasSwitched ? replacement : current,
      serverAdd: { digitalOcean: {} },
      isServerInstalled: phase !== 'activating',
      isServerInstalling: phase === 'activating',
      digitalOceanAccount: { encryptedApiKey: 'synthetic-encrypted-token' },
      servers: {
        activeId: hasSwitched ? 'server-2' : 'server-1',
        records: [
          {
            id: 'server-1',
            details: current,
            serverAdd: { digitalOcean: {} },
          },
          ...(phase
            ? [
                {
                  id: 'server-2',
                  details: replacement,
                  serverAdd: { digitalOcean: {} },
                },
              ]
            : []),
        ],
      },
      serverReplacement: phase ? { fromServerId: 'server-1', serverId: 'server-2', phase } : undefined,
    },
  });
  Object.defineProperty(getConfig(), 'digitalOceanApiKey', {
    configurable: true,
    value: 'synthetic-token',
  });
  Object.defineProperty(getWalletKeys(), 'sshPublicKey', {
    configurable: true,
    value: 'ssh-ed25519 synthetic-story-key',
  });
  if (phase === 'activating') {
    const installation = Config.getDefault('serverInstaller') as IConfig['serverInstaller'];
    for (const step of Object.values(InstallStepKey)) {
      installation[step].status = InstallStepStatus.Completed;
      installation[step].progress = 100;
    }
    installation.MiningLaunch.status = InstallStepStatus.Working;
    installation.MiningLaunch.progress = 50;
    getConfig().serverInstaller = installation;
  }
  const installer = getInstaller();
  installer.isRunning = phase === 'activating';
  const servers = getServers();
  servers.prepareServerReplacement = fn(async () => undefined);
  servers.makeServerActive = fn(async () => undefined);
  servers.replacementSteps = {
    ServerConnect: InstallStepStatusType.Finished,
    FileUpload: InstallStepStatusType.Finished,
    UbuntuCheck: InstallStepStatusType.Finished,
    DockerInstall: InstallStepStatusType.Finished,
    BitcoinInstall: InstallStepStatusType.Finished,
    ArgonInstall: InstallStepStatusType.Started,
    MiningLaunch: InstallStepStatusType.Pending,
  };
  servers.refreshServerReplacement = fn(async () => servers.replacementSteps);
}
