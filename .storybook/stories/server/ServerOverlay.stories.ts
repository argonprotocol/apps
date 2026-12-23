import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import dayjs from 'dayjs';
import { NetworkConfig, type IBitcoinBlockMeta, type ServerMaintenanceStatus } from '@argonprotocol/apps-core';
import { fn, mocked, userEvent, within } from 'storybook/test';
import { invoke } from '@tauri-apps/api/core';
import { confirm } from '@tauri-apps/plugin-dialog';
import AppScreen from '../../components/AppScreen.vue';
import { setupMiningPortfolioScenario } from '../../scenarios/setupMiningPortfolioScenario.ts';
import Mining from '../../../src-vue/screens/Mining.vue';
import ServerOverlay from '../../../src-vue/overlays/ServerOverlay.vue';
import ServerSettingsOverlay from '../../../src-vue/overlays/ServerSettingsOverlay.vue';
import ReplaceServerOverlay from '../../../src-vue/overlays/ReplaceServerOverlay.vue';
import ServerConnectPanel from '../../../src-vue/panels/ServerConnectPanel.vue';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import { InstallStepKey, ServerType } from '../../../src-vue/interfaces/IConfig.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { useBlockchainStore } from '../../../src-vue/stores/blockchain.ts';
import { getMyMiningSeats } from '../../../src-vue/stores/myMiningSeats.ts';
import { getBot, getServerMaintenance, getServers } from '../../../src-vue/stores/startup.ts';
import { getWalletKeys } from '../../../src-vue/stores/wallets.ts';
import { getServerApiClient } from '../../../src-vue/stores/server.ts';
import { ServerMaintenance } from '../../../src-vue/lib/ServerMaintenance.ts';
import type { Config } from '../../../src-vue/lib/Config.ts';
import { InstallStepStatusType } from '../../../src-vue/lib/ServerAdmin.ts';

const meta = {
  title: 'Server/Details',
  component: ServerOverlay,
  beforeEach: async () => {
    setupMiningPortfolioScenario();
    Object.assign(getWalletKeys(), { canAccessServer: true, sshPublicKey: 'ssh-ed25519 synthetic-story-key' });
    mocked(invoke).mockImplementation(async command => {
      if (command === 'ssh_access_status') return { active: true, privateKey: 'SYNTHETIC PREVIEW — NOT AN SSH KEY' };
      throw new Error(`Native action unavailable in this preview: ${command}`);
    });
    const client = await getBot().getClient();
    const fetch = client.fetch.bind(client);
    client.fetch = fn((async (...args) => {
      if (args[0] === '/state') return getBot().state!;
      if (args[0] === '/bitcoin-recent-blocks') {
        return [
          {
            hash: '1'.repeat(64),
            height: 982_415,
            time: Math.floor(Date.now() / 1000) - 240,
            nTx: 2_784,
            size: 1_900_000,
            weight: 3_800_000,
            merkleroot: '2'.repeat(64),
            previousblockhash: '3'.repeat(64),
            version: 0x20000000,
            versionHex: '20000000',
            bits: '1701ffff',
            difficulty: 1,
            chainwork: '4'.repeat(64),
            confirmations: 1,
            strippedsize: 950_000,
            nonce: 1,
            mediantime: Math.floor(Date.now() / 1000) - 240,
          } satisfies IBitcoinBlockMeta,
        ];
      }
      if (args[0] === '/history') {
        const history = await fetch('/history');
        const tickNow = Math.floor(Date.now() / NetworkConfig.tickMillis);
        return {
          ...history,
          activities: history.activities.map((activity, index) => ({ ...activity, tick: tickNow - 2 - index })),
        };
      }
      return fetch(...args);
    }) as typeof client.fetch);

    Object.assign(useBlockchainStore(), {
      fetchBlocks: fn(async () => [
        {
          number: 4_028_112,
          hash: `0x${'5'.repeat(64)}`,
          author: '5SyntheticBlockAuthor',
          microgons: 1_000_000n,
          micronots: 0n,
          transactionCount: 1,
          timestamp: dayjs(Date.now() - 8_000),
        },
      ]),
      subscribeToBlocks: fn(async () => () => undefined),
    });
    Object.assign(getConfig(), {
      load: fn(async () => undefined),
      isServerAdded: true,
      experimental: { serverMaintenance: true },
      serverDetails: { ipAddress: '203.0.113.10', sshUser: 'root', type: ServerType.DigitalOcean, workDir: '~' },
    });
    getConfig().servers = {
      activeId: 'server-1',
      records: [{ id: 'server-1', details: getConfig().serverDetails, serverAdd: { digitalOcean: {} } }],
    };
    mocked(confirm).mockResolvedValue(false);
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
            unattended_upgrades_last_run: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
            unattended_upgrades_disabled_reason: null,
          },
        },
      },
      rebootRequired: false,
      generatedAt: new Date().toISOString(),
      securityUpdates: { state: 'idle', packages: [] },
    };
    const serverApi = getServerApiClient();
    mocked(getServerApiClient).mockReturnValue(serverApi);
    serverApi.getMaintenanceStatus = fn(async () => status);
    const maintenance = Vue.reactive(new ServerMaintenance(getConfig() as Config, serverApi));
    maintenance.status = status;
    maintenance.checkedAt = new Date();
    maintenance.refresh = fn(async () => status);
    getServers().checkSecurityUpdates = fn(async () => {
      maintenance.status!.securityUpdates = {
        state: 'completed',
        invocation: 'synthetic-check',
        checkedAt: new Date().toISOString(),
        packages: [],
      };
    });
    mocked(getServerMaintenance).mockReturnValue(maintenance);
    Object.assign(getMyMiningSeats().serverState, {
      bitcoinLocalNodeBlockNumber: 982_415,
      argonLocalNodeBlockNumber: 4_028_112,
      bitcoinBlocksLastUpdatedAt: new Date(Date.now() - 4 * 60_000),
      argonBlocksLastUpdatedAt: new Date(Date.now() - 8_000),
      botActivityLastUpdatedAt: new Date(Date.now() - 21_000),
    });
    Object.assign(getBot().state!, {
      isReady: true,
      isSyncing: false,
      serverError: '',
      lastProcessedBlockNumber: 24_004,
      botLastActiveDate: new Date(Date.now() - 21_000),
    });
    getBot().state!.ethereumSync = {
      mode: 'idle',
      syncAccountAddress: 'synthetic-sync-account',
      lastUpdatedAt: new Date(Date.now() - 30_000),
      latestEthereumBlockNumber: 23_400_000n,
      latestExecutionAnchorBlockNumber: 23_400_000n,
    };
  },
  render: () => ({
    components: {
      AppScreen,
      Mining,
      ServerOverlay,
      ServerSettingsOverlay,
      ReplaceServerOverlay,
      ServerConnectPanel,
    },
    setup() {
      function preventCommands(event: Event) {
        if (!(event.target instanceof Element)) return;
        if (event.target.closest('[role="menuitem"]')?.textContent?.trim() === 'Reboot Server') {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const button = event.target.closest('button');
        if (event.target.closest('.LeftBar')) {
          if (event.target.closest('[aria-label="Server status and details"]')) return;
          if (button?.textContent?.trim() === 'Open Cloud Machine') return;
          if (
            ['Review', 'View Progress'].includes(button?.textContent?.trim() ?? '') &&
            button?.closest('[role="alert"]')
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (!button) return;
        if (button.getAttribute('aria-label') === 'Server options') return;
        if (button.getAttribute('aria-label') === 'Close update details') return;
        if (button.hasAttribute('tooltip')) return;
        if (button.querySelector('[StatsBox]') || button.hasAttribute('aria-haspopup')) return;
        if (button.getAttribute('aria-label') === 'Back') return;
        if (
          [
            'Close',
            'Replace Server',
            'View Progress',
            'Activate',
            'Activate New Server',
            'Finish Replacement',
            'Revert to Previous Server',
            'Continue Replacement',
            'Advanced Restart',
            'Review',
            'Download Debugging Package',
            'SSH Access to Your Server',
            'Refresh',
            'Retry Report',
            'Check and install security updates',
          ].includes(button.textContent?.trim() ?? '')
        )
          return;
        event.preventDefault();
        event.stopPropagation();
      }
      Vue.onMounted(() => {
        document.addEventListener('click', preventCommands, true);
        basicEmitter.emit('openServerOverlay');
      });
      Vue.onBeforeUnmount(() => document.removeEventListener('click', preventCommands, true));
    },
    template:
      '<AppScreen interactiveNavigation scenarioLabel="Server menu and pages · host actions disabled"><Mining /></AppScreen><ServerOverlay /><ServerSettingsOverlay /><ReplaceServerOverlay /><ServerConnectPanel />',
  }),
} satisfies Meta<typeof ServerOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Overview: Story = {};

export const ReplacementReady: Story = {
  beforeEach: () => showReplacement('ready'),
};

export const ReplacementComplete: Story = {
  beforeEach: () => showReplacement('complete'),
};

export const ReplacementReadyHover: Story = {
  beforeEach: () => showReplacement('ready'),
  async play() {
    const screen = within(document.body);
    await userEvent.click(await screen.findByRole('button', { name: 'Close' }));
    await userEvent.hover(screen.getByRole('button', { name: 'Server status and details' }));
    await screen.findByText('Replacement server is ready to activate.');
  },
};

export const ServerOptions: Story = {
  async play() {
    const screen = within(document.body);
    await userEvent.click(await screen.findByRole('button', { name: 'Server options' }));
  },
};

export const OperatingSystem: Story = {
  play: showOsDetails,
};

export const InstallingSecurityUpdates: Story = {
  beforeEach() {
    getServerMaintenance().status!.securityUpdates = {
      state: 'installing',
      invocation: 'synthetic-check',
      packages: [],
    };
  },
  play: showOsDetails,
};

export const SecurityUpdateResults: Story = {
  beforeEach() {
    getServerMaintenance().status!.securityUpdates = {
      state: 'completed',
      invocation: 'synthetic-check',
      checkedAt: new Date().toISOString(),
      packages: [
        { name: 'example-library:amd64', before: '1.2.0-1ubuntu1', after: '1.2.0-1ubuntu1.1' },
        { name: 'example-service', before: '2.4.1-1ubuntu2', after: '2.4.1-1ubuntu2.1' },
      ],
    };
  },
  async play() {
    await showOsDetails();
    await userEvent.click(within(document.body).getByText('2 package changes'));
  },
};

export const RebootNeeded: Story = {
  beforeEach() {
    getServerMaintenance().status!.rebootRequired = true;
  },
  play: showOsDetails,
};

export const Rebooting: Story = {
  beforeEach() {
    getServers().isRestarting = true;
    getServerMaintenance().status!.rebootRequired = true;
  },
  play: showOsDetails,
};

export const UnsupportedOperatingSystem: Story = {
  beforeEach: showUnsupportedOs,
  play: showOsDetails,
};

export const RebootingHover: Story = {
  beforeEach() {
    getServers().isRestarting = true;
  },
  async play() {
    const screen = within(document.body);
    await userEvent.click(await screen.findByRole('button', { name: 'Close' }));
    await userEvent.hover(screen.getByRole('button', { name: 'Server status and details' }));
    await screen.findByText(/DigitalOcean ·/);
  },
};

export const BotStatus: Story = {
  async play() {
    const screen = within(document.body);
    await userEvent.click(await screen.findByRole('button', { name: /^Bot Last activity/ }));
    await screen.findByRole('heading', { name: 'Bot Status' });
  },
};

export const MaintenanceAttention: Story = {
  beforeEach: showUnsupportedOs,
  async play() {
    const screen = within(document.body);
    await userEvent.click(await screen.findByRole('button', { name: 'Close' }));
    await userEvent.hover(screen.getByRole('button', { name: 'Server status and details' }));
    await screen.findByText('Standard OS support has ended.');
  },
};

async function showOsDetails() {
  const screen = within(document.body);
  await userEvent.hover(await screen.findByRole('button', { name: /^Ubuntu/ }));
  await screen.findByRole('dialog', { name: /^Ubuntu/ });
}

function showReplacement(phase: 'ready' | 'installing' | 'complete') {
  const config = getConfig();
  config.servers.records.push({
    id: 'server-2',
    details: { ...config.serverDetails, ipAddress: '203.0.113.20' },
    serverAdd: { digitalOcean: {} },
  });
  config.serverReplacement = { fromServerId: 'server-1', serverId: 'server-2', phase };
  if (phase === 'complete') {
    config.servers.activeId = 'server-2';
    config.serverDetails = config.servers.records.find(server => server.id === 'server-2')!.details!;
  }

  const servers = getServers();
  servers.replacementSteps = Object.fromEntries(
    Object.values(InstallStepKey).map(key => [key, InstallStepStatusType.Finished]),
  );
  if (phase === 'installing') {
    servers.replacementSteps.ArgonInstall = InstallStepStatusType.Started;
    servers.replacementSteps.MiningLaunch = InstallStepStatusType.Pending;
  }
  servers.refreshServerReplacement = fn(async () => servers.replacementSteps);
}

function showUnsupportedOs() {
  const maintenance = getServerMaintenance();
  maintenance.status = {
    ...maintenance.status!,
    support: 'ended',
    osName: 'Ubuntu 25.10',
    standardSupportEndsAt: '2026-07-09',
    rebootRequired: false,
  };
  getServerApiClient().getMaintenanceStatus = fn(async () => maintenance.status);
}

export const ReplacementInProgress: Story = {
  beforeEach: () => showReplacement('installing'),
};
