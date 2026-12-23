import './helpers/mocks.ts';
import { expect, it, vi } from 'vitest';
import { Config } from '../lib/Config.ts';
import { Servers } from '../lib/Servers.ts';
import { ServerApiClient } from '../lib/ServerApiClient.ts';
import { ServerAuthClient } from '../lib/ServerAuthClient.ts';
import { resetInstaller } from '../lib/Installer.ts';
import { ServerType } from '../interfaces/IConfig.ts';
import { createTestDb } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';
import * as tauriApi from '../lib/tauriApi.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SSHConnection } from '../lib/SSHConnection.ts';
import { SSH } from '../lib/SSH.ts';
import { ServerAdmin, InstallStepStatusType } from '../lib/ServerAdmin.ts';

it('publishes replacement progress, retains it while offline, and retires an old read before retrying', async () => {
  const root = mkdtempSync(join(tmpdir(), 'argon-replacement-progress-'));
  mkdirSync(join(root, 'logs'));
  for (const step of ['FileUpload', 'UbuntuCheck', 'DockerInstall'])
    writeFileSync(join(root, `logs/step-${step}.Finished`), 'finished');
  writeFileSync(join(root, 'logs/step-BitcoinInstall.Started'), 'started');

  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverDetails = {
    ipAddress: '203.0.113.10',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '~',
    gatewayPort: 9443,
  };
  const activeId = config.servers.activeId!;
  const serverAdd = { localComputer: {} };
  config.servers.records.push({
    id: 'replacement',
    details: {
      ipAddress: '127.0.0.1',
      sshUser: 'argon',
      sshPort: 2223,
      type: ServerType.LocalComputer,
      localVmId: 'replacement',
      workDir: '.',
    },
    serverAdd,
  });
  config.serverReplacement = { fromServerId: activeId, serverId: 'replacement', phase: 'installing' };
  await config.save();
  const activeInstallation = config.serverInstaller;
  const { walletKeys } = createTestWallet('//Alice');
  const servers = new Servers(
    config,
    walletKeys,
    new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
  );
  servers.installer.isLoadedPromise = Promise.resolve();
  vi.spyOn(SSHConnection.prototype, 'connect').mockResolvedValue(undefined);
  let closed = false;
  vi.spyOn(SSHConnection.prototype, 'close').mockImplementation(async () => {
    closed = true;
  });
  let offline = false;
  let releaseFailure!: () => void;
  let failureRequested!: () => void;
  const failureStarted = new Promise<void>(resolve => {
    failureRequested = resolve;
  });
  const failureReleased = new Promise<void>(resolve => {
    releaseFailure = resolve;
  });
  const operations: Promise<unknown>[] = [];
  vi.spyOn(SSHConnection.prototype, 'runCommandWithTimeout').mockImplementation(async command => {
    if (offline) throw new Error('Connection offline');
    if (command.includes('port nginx 443')) return ['0.0.0.0:55443', 0];
    if (command.includes('/tmp/installer.lock')) return ['123', 0];
    if (command.includes('cat ') && command.includes('.Failed')) {
      failureRequested();
      await failureReleased;
    }
    const result = spawnSync('bash', ['-c', command], { cwd: root, encoding: 'utf8' });
    if (result.error) throw result.error;
    return [result.stdout + result.stderr, result.status ?? 1];
  });

  try {
    const portSave = vi.spyOn(db.configTable, 'insertOrReplace').mockRejectedValueOnce(new Error('Save unavailable'));
    await expect(servers.refreshServerReplacement()).rejects.toThrow('Save unavailable');
    const beforeRetry = new Config(Promise.resolve(db));
    await beforeRetry.load();
    expect(
      beforeRetry.servers.records.find(record => record.id === 'replacement')?.details?.gatewayPort,
    ).toBeUndefined();
    portSave.mockRestore();
    await servers.refreshServerReplacement();
    const saved = new Config(Promise.resolve(db));
    await saved.load();
    expect(saved.servers.records.find(record => record.id === 'replacement')?.details?.gatewayPort).toBe(55443);
    expect(saved.serverDetails.gatewayPort).toBe(9443);
    expect(servers.replacementSteps.BitcoinInstall).toBe(InstallStepStatusType.Started);
    expect(config.serverReplacement.phase).toBe('installing');
    expect(config.serverInstaller).toBe(activeInstallation);
    const progress = servers.replacementSteps;

    offline = true;
    await expect(servers.refreshServerReplacement()).rejects.toThrow('Connection offline');
    expect(servers.replacementSteps).toBe(progress);
    expect(servers.replacementError).toContain('Connection offline');
    offline = false;
    await servers.refreshServerReplacement();
    expect(servers.replacementError).toBe('');

    writeFileSync(join(root, 'logs/step-BitcoinInstall.Failed'), 'obsolete failure from the first attempt');
    const oldRead = servers.refreshServerReplacement();
    operations.push(oldRead);
    expect(servers.refreshServerReplacement()).toBe(oldRead);
    await failureStarted;
    closed = false;
    vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(new SSHConnection(config.serverDetails, walletKeys));
    vi.spyOn(ServerAdmin.prototype, 'downloadBackup').mockImplementation(async () => {
      expect(closed).toBe(true);
      throw new Error('Source backup offline');
    });
    const retry = servers.prepareServerReplacement(serverAdd);
    operations.push(retry);
    await vi.waitFor(() => expect(servers.isRunning).toBe(true));
    releaseFailure();
    await oldRead;
    await expect(retry).rejects.toThrow('Source backup offline');
    expect(servers.replacementSteps).toEqual({});
    expect(servers.replacementError).toBe('');
    expect(servers.isRunning).toBe(false);
    const reloaded = new Config(Promise.resolve(db));
    await reloaded.load();
    expect(reloaded.serverReplacement?.phase).toBe('preparing');
    expect(reloaded.servers.activeId).toBe(activeId);
    expect(reloaded.serverDetails.ipAddress).toBe('203.0.113.10');
  } finally {
    releaseFailure();
    await Promise.allSettled(operations);
    vi.restoreAllMocks();
    await db.close();
    rmSync(root, { recursive: true, force: true });
    resetInstaller();
  }
});

it('retires local replacement gateway discovery before retry preparation changes the operation', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverDetails = { ipAddress: '203.0.113.10', sshUser: 'root', type: ServerType.CustomServer, workDir: '~' };
  const serverAdd = { localComputer: {} };
  config.servers.records.push({
    id: 'replacement',
    serverAdd,
    details: {
      ipAddress: '127.0.0.1',
      sshUser: 'argon',
      sshPort: 2223,
      type: ServerType.LocalComputer,
      workDir: '/app',
    },
  });
  config.serverReplacement = { fromServerId: config.servers.activeId!, serverId: 'replacement', phase: 'installing' };
  await config.save();
  const { walletKeys } = createTestWallet('//ReplacementGateway');
  const servers = new Servers(
    config,
    walletKeys,
    new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
  );
  servers.installer.isLoadedPromise = Promise.resolve();
  vi.spyOn(SSHConnection.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(SSHConnection.prototype, 'close').mockResolvedValue(undefined);
  vi.spyOn(ServerAdmin.prototype, 'downloadInstallStepStatuses').mockResolvedValue({});
  vi.spyOn(ServerAdmin.prototype, 'isInstallerScriptRunning').mockResolvedValue(true);
  let finishDiscovery!: (port: number) => void;
  const gateway = new Promise<number>(resolve => {
    finishDiscovery = resolve;
  });
  const discovery = vi.spyOn(ServerAdmin.prototype, 'waitForGatewayPort').mockReturnValue(gateway);
  vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(new SSHConnection(config.serverDetails, walletKeys));
  vi.spyOn(ServerAdmin.prototype, 'downloadBackup').mockRejectedValue(new Error('Backup offline'));

  try {
    const reading = servers.refreshServerReplacement();
    await vi.waitFor(() => expect(discovery).toHaveBeenCalled());
    const retry = servers.prepareServerReplacement(serverAdd);
    await vi.waitFor(() => expect(servers.isRunning).toBe(true));
    finishDiscovery(55443);
    await reading;
    await expect(retry).rejects.toThrow('Backup offline');
    const saved = new Config(Promise.resolve(db));
    await saved.load();
    expect(saved.serverReplacement?.phase).toBe('preparing');
    expect(saved.servers.records.find(record => record.id === 'replacement')?.details?.gatewayPort).toBeUndefined();
    expect(saved.serverDetails.ipAddress).toBe('203.0.113.10');
  } finally {
    finishDiscovery(55443);
    vi.restoreAllMocks();
    await db.close();
    resetInstaller();
  }
});

it('deletes the previous local VM and an interrupted replacement without deleting the active VM', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverAdd = { localComputer: {} };
  config.serverDetails = {
    ipAddress: '127.0.0.1',
    sshPort: 2222,
    sshUser: 'argon',
    type: ServerType.LocalComputer,
    workDir: '/app',
  };
  const previousId = config.servers.activeId!;
  config.servers = {
    activeId: 'replacement',
    records: [
      ...config.servers.records,
      {
        id: 'replacement',
        details: { ...config.serverDetails, sshPort: 2223, localVmId: 'replacement' },
        serverAdd: { localComputer: {} },
      },
      { id: 'interrupted', serverAdd: { localComputer: {} } },
    ],
  };
  config.serverReplacement = { fromServerId: previousId, serverId: 'replacement', phase: 'complete' };
  await config.save();
  const { walletKeys } = createTestWallet('//Alice');
  const servers = new Servers(
    config,
    walletKeys,
    new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
  );
  servers.installer.isLoadedPromise = Promise.resolve();
  const removed: (string | undefined)[] = [];
  let fail = true;
  vi.spyOn(tauriApi, 'invokeWithTimeout').mockImplementation(async (command, args) => {
    expect(command).toBe('remove_local_vm');
    expect(args.vmId).not.toBe('replacement');
    if (fail) throw new Error('Docker unavailable');
    removed.push(args.vmId as string | undefined);
  });

  try {
    await expect(servers.deleteServer('replacement')).rejects.toThrow('active server');
    await expect(servers.deleteServer(previousId)).rejects.toThrow('Docker unavailable');
    const reloaded = new Config(Promise.resolve(db));
    await reloaded.load();
    expect(reloaded.servers.records.map(record => record.id)).toEqual([previousId, 'replacement', 'interrupted']);

    fail = false;
    await servers.deleteServer(previousId);
    await servers.deleteServer('interrupted');
    await reloaded.load(true);
    expect(removed).toEqual([undefined, 'interrupted']);
    expect(reloaded.servers.activeId).toBe('replacement');
    expect(reloaded.servers.records.map(record => record.id)).toEqual(['replacement']);
    expect(reloaded.serverDetails.localVmId).toBe('replacement');
    expect(reloaded.serverReplacement).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    await db.close();
    resetInstaller();
  }
});

it('keeps inactive server records on deletion failure and removes only the selected record after explicit deletion', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  const active = {
    ipAddress: '203.0.113.10',
    sshUser: 'root',
    type: ServerType.DigitalOcean,
    workDir: '~',
    digitalOceanDropletId: '100',
  };
  config.digitalOceanAccount = { encryptedApiKey: 'synthetic-encrypted-token' };
  config.serverAdd = { digitalOcean: {} };
  await config.unlock(new Map([['synthetic-encrypted-token', 'synthetic-token']]), {});
  config.serverDetails = active;
  const activeId = config.servers.activeId!;
  config.servers = {
    ...config.servers,
    records: [
      ...config.servers.records,
      {
        id: 'other',
        details: { ...active, ipAddress: '203.0.113.20', digitalOceanDropletId: '200' },
        serverAdd: { digitalOcean: {} },
      },
      {
        id: 'custom',
        details: {
          ...active,
          ipAddress: '203.0.113.30',
          type: ServerType.CustomServer,
          digitalOceanDropletId: undefined,
        },
        serverAdd: { customServer: { ipAddress: '203.0.113.30', sshUser: 'root', port: 22 } },
      },
    ],
  };
  config.serverReplacement = { fromServerId: 'other', serverId: activeId, phase: 'complete' };
  await config.save();
  const { walletKeys } = createTestWallet('//Alice');
  const servers = new Servers(
    config,
    walletKeys,
    new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
  );
  const installer = servers.installer;
  installer.isLoadedPromise = Promise.resolve();
  let status = 403;
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push(`${init?.method} ${String(input)}`);
      return new Response(null, { status });
    }),
  );
  try {
    await expect(servers.deleteServer(activeId, { fromAppOnly: true })).rejects.toThrow('active server');
    await expect(servers.deleteServer('other')).rejects.toThrow('HTTP 403');
    const restarted = new Config(Promise.resolve(db));
    await restarted.load();
    expect(restarted.servers.records.map(server => server.id)).toEqual([activeId, 'other', 'custom']);
    expect(restarted.servers.activeId).toBe(activeId);
    expect(config.servers).toEqual(restarted.servers);
    expect(restarted.serverReplacement).toEqual({ fromServerId: 'other', serverId: activeId, phase: 'complete' });

    status = 204;
    await servers.deleteServer('other');
    expect(requests).toEqual([
      'DELETE https://api.digitalocean.com/v2/droplets/200',
      'DELETE https://api.digitalocean.com/v2/droplets/200',
    ]);
    await restarted.load(true);
    expect(restarted.servers.records.map(server => server.id)).toEqual([activeId, 'custom']);
    expect(restarted.serverDetails).toEqual(active);
    expect(restarted.serverReplacement).toBeUndefined();

    await expect(servers.deleteServer('custom')).rejects.toThrow('cannot be deleted automatically');
    expect(config.servers.records.some(server => server.id === 'custom')).toBe(true);
    await servers.deleteServer('custom', { fromAppOnly: true });
    const afterRemoval = new Config(Promise.resolve(db));
    await afterRemoval.load();
    expect(afterRemoval.servers.records.map(server => server.id)).toEqual([activeId]);
    expect(afterRemoval.servers.activeId).toBe(activeId);
    expect(afterRemoval.digitalOceanAccount).toEqual({ encryptedApiKey: 'synthetic-encrypted-token' });
  } finally {
    vi.unstubAllGlobals();
    await db.close();
    resetInstaller();
  }
});
