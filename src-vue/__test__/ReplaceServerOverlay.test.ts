// @vitest-environment vue-client
import './helpers/mocks.ts';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createVNode, nextTick, reactive, toRaw, toRef } from 'vue';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { createDeferred } from '@argonprotocol/apps-core';
import { confirm } from '@tauri-apps/plugin-dialog';
import ReplaceServerOverlay from '../overlays/ReplaceServerOverlay.vue';
import { createVueTestRenderer } from './helpers/vueRenderer.ts';
import { createMockedDbPromise, createTestDb } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';
import * as configStore from '../stores/config.ts';
import * as startupStore from '../stores/startup.ts';
import { Config } from '../lib/Config.ts';
import { Servers } from '../lib/Servers.ts';
import { resetInstaller } from '../lib/Installer.ts';
import { ServerApiClient } from '../lib/ServerApiClient.ts';
import { ServerAuthClient } from '../lib/ServerAuthClient.ts';
import {
  InstallStepKey,
  InstallStepStatus,
  ServerType,
  type IConfigServerInstallDetails,
} from '../interfaces/IConfig.ts';
import { InstallStepStatusType } from '../lib/ServerAdmin.ts';
import { SSHConnection } from '../lib/SSHConnection.ts';
import { SSH } from '../lib/SSH.ts';

type ReplacementSetup = {
  isOpen: boolean;
  busy: boolean;
  canClose: boolean;
  isWaitingForConfirmation: boolean;
  error: string;
  stage: string;
  preparationInstallation: IConfigServerInstallDetails;
  preparationSample?: Promise<void>;
  close(): void;
  updatePreparationProgress(): Promise<void>;
  activate(serverId?: string): Promise<void>;
};

vi.mock('../stores/config.ts', () => ({ getConfig: vi.fn() }));
vi.mock('../stores/startup.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../stores/startup.ts')>()),
  getInstaller: vi.fn(),
  getServers: vi.fn(),
  getServerMaintenance: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-os', () => ({ platform: () => 'macos', version: () => '0' }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onResized: () => Promise.resolve() }) }));

it.each([ServerType.DigitalOcean, ServerType.LocalComputer])(
  'advances %s replacement percentages, retains them offline, and discards a read after closing',
  async serverType => {
    const config = reactive(new Config(createMockedDbPromise({})));
    await config.load();
    config.serverDetails = { ipAddress: '203.0.113.10', sshUser: 'root', type: ServerType.DigitalOcean, workDir: '~' };
    config.servers.records.push({
      id: 'replacement',
      serverAdd: serverType === ServerType.LocalComputer ? { localComputer: {} } : { digitalOcean: {} },
      details: {
        ...config.serverDetails,
        type: serverType,
        ipAddress: serverType === ServerType.LocalComputer ? '127.0.0.1' : '203.0.113.20',
      },
    });
    config.serverReplacement = { fromServerId: config.servers.activeId!, serverId: 'replacement', phase: 'installing' };
    const activeInstallation = config.serverInstaller;
    const { walletKeys } = createTestWallet('//ReplacementProgress');
    const servers = new Servers(
      config as Config,
      walletKeys,
      new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
    );
    servers.replacementSteps = {
      ServerConnect: InstallStepStatusType.Finished,
      FileUpload: InstallStepStatusType.Finished,
      UbuntuCheck: InstallStepStatusType.Finished,
      DockerInstall: InstallStepStatusType.Finished,
      BitcoinInstall: InstallStepStatusType.Started,
    };
    vi.spyOn(servers, 'refreshServerReplacement').mockResolvedValue(servers.replacementSteps);
    vi.mocked(configStore.getConfig, { partial: true }).mockReturnValue(config);
    vi.mocked(startupStore.getServers, { partial: true }).mockReturnValue(servers);
    vi.mocked(startupStore.getInstaller, { partial: true }).mockReturnValue(servers.installer);
    vi.mocked(startupStore.getServerMaintenance, { partial: true }).mockReturnValue(servers.maintenance);

    let percent = 42.5;
    let offline = false;
    let hold = true;
    let requests = 0;
    let response = createDeferred<void>();
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe(serverType === ServerType.LocalComputer ? 'localhost' : '203.0.113.20');
      expect(url.port).toBe(serverType === ServerType.LocalComputer ? '55443' : '');
      expect(url.pathname).toBe('/bitcoin/syncstatus');
      requests++;
      if (hold) await response.promise;
      if (offline) return Response.json({ error: 'Offline' }, { status: 503 });
      return Response.json({ syncPercent: percent });
    });

    vi.useFakeTimers();
    const { root, renderer } = createVueTestRenderer();
    // Exercise the production setup/watchers without a DOM or presentation stubs.
    const vnode = createVNode({ ...ReplaceServerOverlay, render: () => null });
    renderer.render(vnode, root);
    const panel = (vnode.component as unknown as { setupState: ReplacementSetup }).setupState;
    onTestFinished(() => {
      renderer.render(null, root);
      response.resolve();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      resetInstaller();
    });

    panel.isOpen = true;
    await nextTick();
    if (serverType === ServerType.LocalComputer) {
      await vi.waitFor(() => expect(panel.preparationInstallation.BitcoinInstall.progress).toBeGreaterThan(0));
      expect(requests).toBe(0);
      const record = config.servers.records.find(saved => saved.id === 'replacement')!;
      record.details = { ...record.details!, gatewayPort: 55443 };
      await panel.updatePreparationProgress();
    }
    await vi.waitFor(() => expect(requests).toBe(1));
    const startupProgress = panel.preparationInstallation.BitcoinInstall.progress;
    expect(startupProgress).toBeGreaterThan(0);
    // A normal host poll replaces the marker map even if no step has changed.
    servers.replacementSteps = { ...servers.replacementSteps };
    vi.setSystemTime(Date.now() + 15_000);
    await panel.updatePreparationProgress();
    expect(panel.preparationInstallation.BitcoinInstall.progress).toBeGreaterThan(startupProgress);
    expect(requests).toBe(1);
    hold = false;
    response.resolve();
    await vi.waitFor(() => expect(panel.preparationInstallation.BitcoinInstall.progress).toBe(42.5));
    expect(panel.preparationInstallation.BitcoinInstall.status).toBe(InstallStepStatus.Working);
    expect(config.serverInstaller).toBe(activeInstallation);

    await panel.updatePreparationProgress();
    await panel.preparationSample;
    const firstRequestCount = requests;
    await panel.updatePreparationProgress();
    expect(requests).toBe(firstRequestCount);
    percent = 68;
    vi.setSystemTime(Date.now() + 10_000);
    await panel.updatePreparationProgress();
    await vi.waitFor(() => expect(panel.preparationInstallation.BitcoinInstall.progress).toBe(68));

    offline = true;
    vi.setSystemTime(Date.now() + 10_000);
    await panel.updatePreparationProgress();
    await panel.preparationSample;
    expect(panel.preparationInstallation.BitcoinInstall.progress).toBe(68);
    expect(panel.preparationInstallation.BitcoinInstall.status).toBe(InstallStepStatus.Working);

    offline = false;
    percent = 85;
    hold = true;
    response = createDeferred<void>();
    vi.setSystemTime(Date.now() + 10_000);
    const reading = panel.updatePreparationProgress();
    await vi.waitFor(() => expect(requests).toBe(firstRequestCount + 3));
    const sample = panel.preparationSample;
    const beforeClose = panel.preparationInstallation;
    panel.close();
    response.resolve();
    await reading;
    await sample;
    expect(panel.preparationInstallation).toBe(beforeClose);
    expect(panel.preparationInstallation.BitcoinInstall.progress).toBe(68);
    expect(config.serverInstaller).toBe(activeInstallation);

    hold = false;
    percent = 100;
    vi.setSystemTime(Date.now() + 10_000);
    panel.isOpen = true;
    await vi.waitFor(() => expect(panel.preparationInstallation.BitcoinInstall.progress).toBe(99));
    expect(panel.preparationInstallation.BitcoinInstall.status).toBe(InstallStepStatus.Working);

    servers.replacementSteps = { ...servers.replacementSteps, BitcoinInstall: InstallStepStatusType.Finished };
    await panel.updatePreparationProgress();
    await vi.waitFor(() => expect(panel.preparationInstallation.BitcoinInstall.progress).toBe(100));
    await panel.updatePreparationProgress();
    expect(panel.preparationInstallation.BitcoinInstall.status).toBe(InstallStepStatus.Completed);
  },
);

it.each(['confirmed', 'confirmed-open', 'failed', 'backup'] as const)(
  'continues activation after installation without requiring the overlay to remain open (%s)',
  async outcome => {
    const db = await createTestDb();
    const config = reactive(new Config(Promise.resolve(db)));
    await config.load();
    config.serverDetails = {
      ipAddress: '203.0.113.20',
      sshUser: 'root',
      type: ServerType.CustomServer,
      workDir: '~',
    };
    const activeId = config.servers.activeId!;
    config.servers = {
      ...config.servers,
      records: [
        ...config.servers.records,
        {
          id: 'previous-server',
          details: { ...config.serverDetails, ipAddress: '203.0.113.10' },
          serverAdd: { customServer: { ipAddress: '203.0.113.10', sshUser: 'root', port: 22 } },
        },
      ],
    };
    config.serverReplacement = { fromServerId: 'previous-server', serverId: activeId, phase: 'activating' };
    config.isServerInstalled = outcome === 'confirmed-open';
    for (const key of Object.values(InstallStepKey)) {
      config.serverInstaller[key].status = InstallStepStatus.Completed;
      config.serverInstaller[key].progress = 100;
    }
    await config.save();

    let publication = createDeferred<void>();
    let publications = 0;
    const { walletKeys } = createTestWallet('//ActivationConfirmation');
    const servers = new Servers(
      config as Config,
      walletKeys,
      new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
      {
        publishOwnServer: async () => {
          publications++;
          await publication.promise;
          config.serverDetails = { ...config.serverDetails, bootstrapEndpointSequence: 1 };
          await config.save();
        },
      },
    );
    const installerLoaded = createDeferred<void>();
    servers.installer.isLoadedPromise = installerLoaded.promise;
    servers.installer.isRunning = outcome !== 'confirmed-open';
    vi.mocked(configStore.getConfig, { partial: true }).mockReturnValue(config);
    const actualStartup = await vi.importActual<typeof import('../stores/startup.ts')>('../stores/startup.ts');
    const pinia = createPinia();
    setActivePinia(pinia);
    const startup = actualStartup.useStartupStore();
    // Match production's direct shallow-ref assignment; Pinia's public setter removes the proxy.
    toRef(toRaw(startup), 'servers').value = reactive(servers);
    toRef(toRaw(startup), 'installer').value = startup.servers!.installer;
    const manager = actualStartup.getServers();
    vi.mocked(startupStore.getServers, { partial: true }).mockReturnValue(manager);
    vi.mocked(startupStore.getInstaller, { partial: true }).mockReturnValue(actualStartup.getInstaller());
    vi.mocked(startupStore.getServerMaintenance, { partial: true }).mockReturnValue(manager.maintenance);
    vi.spyOn(ServerApiClient.prototype, 'getMaintenanceStatus').mockRejectedValue(new Error('Report unavailable'));
    const backupReleased = createDeferred<void>();
    let backup: Promise<unknown> | undefined;
    const { root, renderer } = createVueTestRenderer();
    const vnode = createVNode({ ...ReplaceServerOverlay, render: () => null });
    onTestFinished(async () => {
      publication.resolve();
      installerLoaded.resolve();
      backupReleased.resolve();
      await backup;
      await vi.waitFor(() => expect(manager.isRunning).toBe(false));
      renderer.render(null, root);
      disposePinia(pinia);
      setActivePinia(undefined);
      vi.restoreAllMocks();
      resetInstaller();
      await db.close();
    });
    renderer.render(vnode, root);
    const panel = (vnode.component as unknown as { setupState: ReplacementSetup }).setupState;
    expect(panel.isOpen).toBe(true);
    expect(panel.busy).toBe(false);
    expect(panel.canClose).toBe(true);
    expect(panel.isWaitingForConfirmation).toBe(false);
    expect(config.serverReplacement?.phase).toBe('activating');

    if (outcome === 'confirmed' || outcome === 'backup') {
      panel.close();
      expect(panel.isOpen).toBe(false);
    }
    startup.installer!.isLoaded = true;
    installerLoaded.resolve();
    startup.installer!.isRunning = false;
    if (outcome === 'backup') {
      const connection = new SSHConnection(config.serverDetails, walletKeys);
      vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(connection);
      vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async () => {
        await backupReleased.promise;
        throw new Error('Backup connection unavailable');
      });
      backup = manager.createBackup().catch((error: unknown) => error);
      await vi.waitFor(() => expect(manager.isRunning).toBe(true));
    }
    // InstallerCheck publishes this flag after consuming the remote Finished markers.
    config.isServerInstalled = true;
    await nextTick();
    if (outcome === 'backup') {
      expect(publications).toBe(0);
      backupReleased.resolve();
      await expect(backup).resolves.toMatchObject({ message: 'Backup connection unavailable' });
    }
    if (outcome === 'confirmed-open' || outcome === 'failed') {
      await vi.waitFor(() => expect(publications).toBe(1));
      expect(manager.isRunning).toBe(true);
      expect(panel.isWaitingForConfirmation).toBe(true);
    }

    if (outcome !== 'failed') {
      publication.resolve();
      await vi.waitFor(() => expect(config.serverReplacement?.phase).toBe('complete'));
      expect(panel.stage).toBe('complete');
      expect(panel.isOpen).toBe(outcome === 'confirmed-open');
    } else {
      publication.reject(new Error('Network confirmation failed'));
      await vi.waitFor(() => expect(panel.error).toBe('Network confirmation failed'));
      expect(config.serverReplacement?.phase).toBe('activating');
      expect(panel.isOpen).toBe(true);
      await nextTick();
      expect(publications).toBe(1);
      const interrupted = new Config(Promise.resolve(db));
      await interrupted.load();
      expect(interrupted.serverReplacement?.phase).toBe('activating');

      publication = createDeferred<void>();
      const retry = panel.activate();
      await vi.waitFor(() => expect(publications).toBe(2));
      publication.resolve();
      await retry;
      expect(config.serverReplacement?.phase).toBe('complete');
      expect(panel.error).toBe('');
    }
    await vi.waitFor(() => expect(panel.busy).toBe(false));
    expect(panel.isWaitingForConfirmation).toBe(false);
    expect(panel.canClose).toBe(true);
    expect(servers.isRunning).toBe(false);

    const saved = new Config(Promise.resolve(db));
    await saved.load();
    expect(saved.serverReplacement?.phase).toBe(config.serverReplacement?.phase);
    expect(saved.servers.activeId).toBe(activeId);
  },
);

it.each([false, true])(
  'preserves the active server when returning is cancelled or unavailable (%s)',
  async approved => {
    const db = await createTestDb();
    const config = reactive(new Config(Promise.resolve(db)));
    await config.load();
    config.serverDetails = {
      ipAddress: '127.0.0.1',
      sshPort: 2222,
      sshUser: 'root',
      type: ServerType.CustomServer,
      workDir: '~',
    };
    const activeId = config.servers.activeId!;
    config.servers = {
      ...config.servers,
      records: [
        ...config.servers.records,
        {
          id: 'previous-server',
          details: { ...config.serverDetails, sshPort: 2223 },
          serverAdd: { customServer: { ipAddress: '127.0.0.1', sshUser: 'root', port: 2223 } },
        },
      ],
    };
    config.serverReplacement = { fromServerId: 'previous-server', serverId: activeId, phase: 'complete' };
    config.isServerInstalled = true;
    await config.save();

    const { walletKeys } = createTestWallet('//ReturnToPreviousServer');
    const servers = new Servers(
      config as Config,
      walletKeys,
      new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
    );
    servers.installer.isLoadedPromise = Promise.resolve();
    vi.mocked(confirm).mockResolvedValue(approved);
    vi.spyOn(SSHConnection.prototype, 'connect').mockRejectedValue(new Error('Previous server unavailable'));
    vi.spyOn(SSHConnection.prototype, 'close').mockResolvedValue();
    vi.mocked(configStore.getConfig, { partial: true }).mockReturnValue(config);
    vi.mocked(startupStore.getServers, { partial: true }).mockReturnValue(servers);
    vi.mocked(startupStore.getInstaller, { partial: true }).mockReturnValue(servers.installer);
    vi.mocked(startupStore.getServerMaintenance, { partial: true }).mockReturnValue(servers.maintenance);

    const { root, renderer } = createVueTestRenderer();
    const vnode = createVNode({ ...ReplaceServerOverlay, render: () => null });
    onTestFinished(async () => {
      renderer.render(null, root);
      vi.restoreAllMocks();
      resetInstaller();
      await db.close();
    });
    renderer.render(vnode, root);
    const panel = (vnode.component as unknown as { setupState: ReplacementSetup }).setupState;
    panel.isOpen = true;
    await nextTick();
    await panel.activate('previous-server');
    expect(vi.mocked(confirm).mock.calls.at(-1)?.[0]).toContain('127.0.0.1:2222 back to 127.0.0.1:2223');

    if (approved) expect(panel.error).toBe('Previous server unavailable');
    else expect(panel.error).toBe('');
    expect(panel.busy).toBe(false);
    expect(panel.canClose).toBe(true);
    expect(panel.stage).toBe('complete');
    expect(panel.isOpen).toBe(true);
    expect(servers.isRunning).toBe(false);

    const saved = new Config(Promise.resolve(db));
    await saved.load();
    expect(saved.servers.activeId).toBe(activeId);
    expect(saved.servers.records.map(record => record.id)).toEqual([activeId, 'previous-server']);
    expect(saved.serverReplacement?.phase).toBe('complete');
  },
);
