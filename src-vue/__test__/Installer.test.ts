import './helpers/mocks.ts';
import { beforeEach, expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { Config } from '../lib/Config';
import Installer, { ReasonsToSkipInstall, resetInstaller } from '../lib/Installer';
import { createMockedDbPromise, createTestDb } from './helpers/db';
import {
  IInstallStepStatuses,
  InstallStepStatusType,
  ServerAdmin,
  BiddingRulesUpgradeRequiredError,
} from '../lib/ServerAdmin';
import {
  type IConfigInstallStep,
  InstallStepErrorType,
  InstallStepKey,
  InstallStepStatus,
  MiningSetupStatus,
  ServerType,
} from '../interfaces/IConfig';
import { InstallerCheck } from '../lib/InstallerCheck.ts';
import { MiningMachine } from '../lib/MiningMachine.ts';
import { WalletKeys } from '../lib/WalletKeys.ts';
import { createMockWalletKeys, createTestWallet } from './helpers/wallet.ts';
import { TICK_MILLIS } from '../lib/Env.ts';
import { ServerApiClient } from '../lib/ServerApiClient.ts';
import { WalletSecrets } from '../lib/WalletSecrets.ts';
import { EncryptionSecret, type EncryptionAuthentication } from '../lib/EncryptionSecret.ts';
import { AccountSecurity } from '../lib/AccountSecurity.ts';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Keyring } from '@argonprotocol/mainchain';
import { createDeferred, JsonExt, miniSecretFromUri } from '@argonprotocol/apps-core';
import { signatureVerify } from '@polkadot/util-crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as Path from 'node:path';
import { SSH } from '../lib/SSH.ts';
vi.mock('../../core/src/MainchainRpcProvider.js', () => ({ getMainchainClient: () => new Promise(() => undefined) }));

beforeEach(() => {
  vi.restoreAllMocks();
  resetInstaller();
});

it('settles startup without checking or publishing a configured server when access is unavailable', async () => {
  const { walletKeys } = createTestWallet('//Alice', { canAccessServer: false });
  const config = new Config(
    createMockedDbPromise({
      isServerInstalled: 'true',
      serverDetails: JSON.stringify({
        ipAddress: '203.0.113.10',
        sshPort: 22,
        sshUser: 'root',
        type: ServerType.CustomServer,
        workDir: '~',
      }),
    }),
  );
  await config.load();
  const publishOwnServer = vi.fn();
  const installer = new Installer(config, walletKeys, {
    publishOwnServer,
  });
  const getServer = vi.spyOn(installer as any, 'getServer');

  await expect(installer.load()).resolves.toBeUndefined();

  expect(installer.isLoaded).toBe(true);
  expect(getServer).not.toHaveBeenCalled();
  expect(publishOwnServer).not.toHaveBeenCalled();
});

it('should skip install if server is not connected', async () => {
  const dbPromise = createMockedDbPromise({ miningSetupStatus: `"${MiningSetupStatus.None}"` });

  const { walletKeys } = createTestWallet('//Alice');
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();
  // @ts-expect-error - test private method
  const didRun = await installer.calculateIsReadyToRun();

  expect(didRun).toBe(false);
  expect(installer.reasonToSkipInstall).toBe('ServerNotConnected');
});

it('keeps the installer loadable when a server check fails and clears the error after reconnecting', async () => {
  const { walletKeys } = createTestWallet('//Alice');
  const config = new Config(
    createMockedDbPromise({
      isServerInstalled: 'true',
      serverDetails: JSON.stringify({
        ipAddress: '143.198.226.10',
        sshPort: 22,
        sshUser: 'root',
        type: ServerType.DigitalOcean,
        workDir: '~',
      }),
    }),
  );
  await config.load();

  const installer = new Installer(config, walletKeys);
  const getServer = vi
    .spyOn(installer as any, 'getServer')
    .mockRejectedValueOnce(new Error('SSH authentication failed'));

  await expect(installer.load()).resolves.toBeUndefined();
  await expect(installer.isLoadedPromise).resolves.toBeUndefined();
  expect(installer.isLoaded).toBe(true);
  expect(config.serverInstaller).toMatchObject({
    errorType: InstallStepErrorType.ServerConnect,
    errorMessage: 'SSH authentication failed',
    ServerConnect: expect.objectContaining({ status: InstallStepStatus.Failed }),
  });

  getServer.mockResolvedValue({
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    uploadInstallManifest: vi.fn().mockResolvedValue(undefined),
  });
  vi.spyOn(installer as any, 'calculateIsReadyToRun').mockResolvedValue(false);
  vi.spyOn(installer as any, 'calculateIsRunning').mockResolvedValue(false);

  await installer.load();

  expect(config.serverInstaller.errorType).toBeNull();
  expect(config.serverInstaller.errorMessage).toBeNull();
});

it('attributes a reload failure to the install step already in progress', async () => {
  const { walletKeys } = createTestWallet('//Alice');
  const config = new Config(
    createMockedDbPromise({
      isServerInstalling: 'true',
      serverDetails: JSON.stringify({
        ipAddress: '127.0.0.1',
        sshPort: 56285,
        sshUser: 'argon',
        type: ServerType.LocalComputer,
        workDir: '/app',
      }),
    }),
  );
  await config.load();
  config.serverInstaller.ServerConnect.status = InstallStepStatus.Completed;
  config.serverInstaller.FileUpload.status = InstallStepStatus.Working;

  const installer = new Installer(config, walletKeys);
  vi.spyOn(installer as any, 'getServer').mockRejectedValue(new Error('Transfer connection is busy'));

  await installer.load();

  expect(config.serverInstaller.errorType).toBe(InstallStepErrorType.FileUpload);
  expect(config.serverInstaller.errorMessage).toBe('Transfer connection is busy');
  expect(config.serverInstaller.FileUpload.status).toBe(InstallStepStatus.Failed);
  expect(config.serverInstaller.ServerConnect.status).toBe(InstallStepStatus.Completed);
});

it.each(['success', 'failure'] as const)(
  'publishes startup readiness while an existing miner waits for proxy funding (%s)',
  async outcome => {
    const walletKeys = createMockWalletKeys();
    const config = new Config(
      createMockedDbPromise({
        miningSetupStatus: `"${MiningSetupStatus.Finished}"`,
        isServerInstalled: 'true',
      }),
    );
    await config.load();
    config.serverDetails = {
      ...config.serverDetails,
      ipAddress: '127.0.0.1',
      type: ServerType.CustomServer,
    };
    for (const stepKey of Object.values(InstallStepKey)) {
      config.serverInstaller[stepKey].status = InstallStepStatus.Completed;
      config.serverInstaller[stepKey].progress = 100;
    }
    config.serverInstaller = config.serverInstaller;

    const completion = createDeferred<void>();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const proxySetupSpy = vi.fn().mockResolvedValue({
      kind: 'transaction',
      waitForCompletion: completion.promise,
    });
    const installer = new Installer(config, walletKeys, { ensureMiningBidProxy: proxySetupSpy });
    vi.spyOn(ServerAdmin.prototype, 'downloadAccountAddress').mockResolvedValue(walletKeys.miningBotAddress);
    vi.spyOn(ServerAdmin.prototype, 'uploadInstallManifest').mockResolvedValue(undefined);
    vi.spyOn(ServerAdmin.prototype, 'downloadRemoteShasum').mockResolvedValue('current-sha');
    vi.spyOn(ServerAdmin.prototype, 'isInstallerScriptRunning').mockResolvedValue(false);
    vi.spyOn(ServerAdmin.prototype, 'downloadInstallStepStatuses').mockResolvedValue(
      Object.fromEntries(Object.values(InstallStepKey).map(key => [key, InstallStepStatusType.Finished])),
    );
    // @ts-expect-error - replace the native bundled-file read
    vi.spyOn(installer, 'getLocalShasum').mockResolvedValue('current-sha');

    const loadPromise = installer.load();
    await vi.waitFor(() => expect(proxySetupSpy).toHaveBeenCalledOnce());

    try {
      expect(installer.isLoaded).toBe(true);
      await expect(installer.isLoadedPromise).resolves.toBeUndefined();
      expect(config.isServerInstalling).toBe(false);
      expect(config.serverInstaller.errorType).toBeNull();
      expect(installer.reasonToSkipInstall).toBe(ReasonsToSkipInstall.ServerUpToDate);
      if (outcome === 'failure') {
        completion.reject(new Error('Proxy setup failed'));
        await vi.waitFor(() =>
          expect(warning).toHaveBeenCalledWith(
            '[Installer] Unable to ensure the mining bid proxy during startup',
            expect.objectContaining({ error: expect.anything() }),
          ),
        );
        expect(installer.isLoaded).toBe(true);
        expect(config.serverInstaller.errorType).toBeNull();
      }
    } finally {
      completion.resolve();
      await loadPromise;
    }

    expect(installer.isRunning).toBe(false);
  },
);

it('does not fund the mining bid proxy while the final mining install step is still running', async () => {
  const walletKeys = createMockWalletKeys();
  const config = new Config(
    createMockedDbPromise({
      miningSetupStatus: `"${MiningSetupStatus.Finished}"`,
      isServerInstalled: 'true',
    }),
  );
  await config.load();
  for (const stepKey of Object.values(InstallStepKey)) {
    config.serverInstaller[stepKey].status = InstallStepStatus.Completed;
  }
  config.serverInstaller.MiningLaunch.status = InstallStepStatus.Working;
  config.serverInstaller = config.serverInstaller;

  const proxySetupSpy = vi.fn();
  const installer = new Installer(config, walletKeys, { ensureMiningBidProxy: proxySetupSpy });
  installer.isRunning = true;

  await installer.load();

  expect(proxySetupSpy).not.toHaveBeenCalled();
});

it('should skip install if install is already running', async () => {
  const dbPromise = createMockedDbPromise({ miningSetupStatus: `"${MiningSetupStatus.Installing}"` });
  const { walletKeys } = createTestWallet('//Alice');
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  const runSpy = vi.spyOn(installer, 'run');
  installer.isRunning = true;
  await installer.load();

  expect(runSpy).not.toHaveBeenCalled();
  expect(installer.reasonToSkipInstall).toBe('');
});

it('installs a fresh server without treating it as an abandoned install', async () => {
  const dbPromise = createMockedDbPromise({});
  const { walletKeys } = createTestWallet('//Alice');
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();

  config.miningSetupStatus = MiningSetupStatus.None;
  config.isServerInstalling = false;
  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };
  config.serverAdd = {
    localComputer: undefined,
  };
  await config.save();

  // @ts-ignore
  installer.isRemoteVersionLatest = vi.fn().mockResolvedValue(true);
  // @ts-ignore
  installer.calculateIsRunning = vi.fn().mockResolvedValue(false);
  // @ts-ignore
  installer.startInstallSteps = vi.fn().mockResolvedValue();
  const clearStepFiles = vi.spyOn(installer as any, 'clearStepFiles').mockResolvedValue(undefined);

  installer.isRunning = false;

  // @ts-expect-error - test private method
  const didRun = await installer.calculateIsReadyToRun();

  expect(didRun).toBe(true);
  expect(clearStepFiles).not.toHaveBeenCalled();
});

it('clears abandoned install steps when cached progress says the install completed', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();

  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };
  for (const stepKey of [
    InstallStepKey.FileUpload,
    InstallStepKey.UbuntuCheck,
    InstallStepKey.DockerInstall,
    InstallStepKey.BitcoinInstall,
    InstallStepKey.ArgonInstall,
    InstallStepKey.MiningLaunch,
  ]) {
    config.serverInstaller[stepKey].progress = 100;
  }
  await config.save();

  const server = {
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    isInstallerScriptRunning: vi.fn().mockResolvedValue(false),
  };
  const installerCheck = (installer as any).installerCheck;
  const clearStepFiles = vi.spyOn(installer as any, 'clearStepFiles').mockResolvedValue(undefined);

  // @ts-ignore - keep the server surface focused in this unit test
  installer.getServer = vi.fn().mockResolvedValue(server);
  // @ts-ignore - exercise the up-to-date server path directly
  installer.isRemoteVersionLatest = vi.fn().mockResolvedValue(true);
  installerCheck.getIncompleteSteps = vi.fn().mockReturnValue([InstallStepKey.ArgonInstall]);
  installerCheck.updateInstallStatus = vi.fn().mockResolvedValue(undefined);

  // @ts-expect-error - test private method
  const didRun = await installer.calculateIsReadyToRun(false);

  expect(clearStepFiles).toHaveBeenCalledWith([InstallStepKey.FileUpload, InstallStepKey.ArgonInstall], {
    setFirstStepToWorking: true,
  });
  expect(didRun).toBe(true);
});

it('reruns an installed server when all remote step markers are missing', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();

  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };
  for (const stepKey of [
    InstallStepKey.FileUpload,
    InstallStepKey.UbuntuCheck,
    InstallStepKey.DockerInstall,
    InstallStepKey.BitcoinInstall,
    InstallStepKey.ArgonInstall,
    InstallStepKey.MiningLaunch,
  ]) {
    config.serverInstaller[stepKey].progress = 100;
  }
  await config.save();

  const server = {
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    downloadInstallStepStatuses: vi.fn().mockResolvedValue({}),
    isInstallerScriptRunning: vi.fn().mockResolvedValue(false),
  };
  const clearStepFiles = vi.spyOn(installer as any, 'clearStepFiles').mockResolvedValue(undefined);

  // @ts-ignore - keep the server surface focused in this unit test
  installer.getServer = vi.fn().mockResolvedValue(server);
  // @ts-ignore - exercise the up-to-date server path directly
  installer.isRemoteVersionLatest = vi.fn().mockResolvedValue(true);

  // @ts-expect-error - test private method
  const didRun = await installer.calculateIsReadyToRun(false);

  expect(clearStepFiles).toHaveBeenCalledWith(
    [
      InstallStepKey.FileUpload,
      InstallStepKey.UbuntuCheck,
      InstallStepKey.DockerInstall,
      InstallStepKey.BitcoinInstall,
      InstallStepKey.ArgonInstall,
      InstallStepKey.MiningLaunch,
    ],
    { setFirstStepToWorking: true },
  );
  expect(didRun).toBe(true);
});

it('preserves failed install steps when the remote installer is no longer running', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();

  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };
  for (const stepKey of [
    InstallStepKey.FileUpload,
    InstallStepKey.UbuntuCheck,
    InstallStepKey.DockerInstall,
    InstallStepKey.BitcoinInstall,
    InstallStepKey.ArgonInstall,
    InstallStepKey.MiningLaunch,
  ]) {
    config.serverInstaller[stepKey].progress = 100;
  }
  await config.save();

  const server = {
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    downloadInstallStepStatuses: vi.fn().mockResolvedValue({
      [InstallStepKey.ServerConnect]: InstallStepStatusType.Finished,
      [InstallStepKey.FileUpload]: InstallStepStatusType.Finished,
      [InstallStepKey.UbuntuCheck]: InstallStepStatusType.Finished,
      [InstallStepKey.DockerInstall]: InstallStepStatusType.Finished,
      [InstallStepKey.BitcoinInstall]: InstallStepStatusType.Finished,
      [InstallStepKey.ArgonInstall]: InstallStepStatusType.Finished,
      [InstallStepKey.MiningLaunch]: InstallStepStatusType.Failed,
    }),
    extractInstallStepFailureMessage: vi
      .fn()
      .mockResolvedValue('Server gateway did not become ready after 120 seconds'),
    isInstallerScriptRunning: vi.fn().mockResolvedValue(false),
  };
  const clearStepFiles = vi.spyOn(installer as any, 'clearStepFiles').mockResolvedValue(undefined);

  // @ts-ignore - keep the server surface focused in this unit test
  installer.getServer = vi.fn().mockResolvedValue(server);
  // @ts-ignore - exercise the up-to-date server path directly
  installer.isRemoteVersionLatest = vi.fn().mockResolvedValue(true);

  // @ts-expect-error - test private method
  const didRun = await installer.calculateIsReadyToRun(false);

  expect(clearStepFiles).not.toHaveBeenCalled();
  expect(didRun).toBe(false);
  expect(installer.reasonToSkipInstall).toBe(ReasonsToSkipInstall.ServerError);
  expect(config.serverInstaller.errorType).toBe(InstallStepErrorType.MiningLaunch);
  expect(config.serverInstaller.MiningLaunch.status).toBe(InstallStepStatus.Failed);
});

it('only uploads bot config files when updating server config', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();

  const uploadBotConfigFiles = vi.spyOn(installer as any, 'uploadBotConfigFiles').mockResolvedValue(undefined);

  await installer.updateServerConfig();

  expect(uploadBotConfigFiles).toHaveBeenCalledOnce();
});

it('refuses config-only updates on an old bot before changing remote credentials or rules', async () => {
  const config = new Config(createMockedDbPromise({}));
  await config.load();
  const installer = new Installer(config, createMockWalletKeys());
  await installer.load();
  let writes = 0;
  const server = new ServerAdmin(
    {
      runCommandWithTimeout: async (command: string) => {
        if (command.includes('/server/.env')) return ['', 0];
        if (command.includes('docker ps')) return ['abcdef123456', 0];
        if (command.includes('docker exec')) return ['undefined', 0];
        throw new Error(`Unexpected command: ${command}`);
      },
      uploadFileWithTimeout: async () => {
        writes += 1;
      },
    } as any,
    { ipAddress: '127.0.0.1', sshUser: 'root', type: ServerType.CustomServer, workDir: '/root' },
  );
  vi.spyOn(installer as any, 'getServer').mockResolvedValue(server);
  await expect(installer.updateServerConfig()).rejects.toBeInstanceOf(BiddingRulesUpgradeRequiredError);
  expect(writes).toBe(0);
});

it('uploads the mining bid proxy wallet while keeping the mining bot as the funding account', async () => {
  const dbPromise = createMockedDbPromise({});
  const mnemonic = 'test test test test test test test test test test test junk';
  const walletKeys = new WalletKeys(
    WalletKeys.deriveIdentity(mnemonic),
    new WalletSecrets({ encryptedMnemonic: 'synthetic-encrypted-mnemonic' }),
  );
  walletKeys.initializeSession(mnemonic);
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();

  const server = {
    assertBiddingRulesSupport: vi.fn().mockResolvedValue(undefined),
    createConfigDir: vi.fn().mockResolvedValue(undefined),
    uploadMiningBotWallet: vi.fn<ServerAdmin['uploadMiningBotWallet']>().mockResolvedValue(undefined),
    uploadVaultDelegateWallet: vi.fn<ServerAdmin['uploadVaultDelegateWallet']>().mockResolvedValue(undefined),
    uploadBiddingRules: vi.fn().mockResolvedValue(undefined),
    uploadEnvState: vi.fn().mockResolvedValue(undefined),
    uploadEnvSecurity: vi.fn().mockResolvedValue(undefined),
  };
  // @ts-ignore - keep the test focused on upload payloads
  installer.getServer = vi.fn().mockResolvedValue(server);

  await installer.updateServerConfig();

  for (const [upload, path] of [
    [server.uploadMiningBotWallet, '//mining//proxy'],
    [server.uploadVaultDelegateWallet, '//vaulting//delegate'],
  ] as const) {
    const exported = new Keyring({ type: 'sr25519' }).addFromJson(upload.mock.calls[0][0]);
    exported.decodePkcs8();
    const expected = new Keyring({ type: 'sr25519' }).createFromUri(`${mnemonic}${path}`);
    const payload = new TextEncoder().encode('synthetic server credentials');
    expect(signatureVerify(payload, exported.sign(payload), expected.address).isValid).toBe(true);
    exported.lock();
    expected.lock();
  }
  expect(server.uploadEnvState).toHaveBeenCalledWith(
    expect.objectContaining({
      miningFundingAccountId: walletKeys.miningBotAddress,
      routerRestoreKey: miniSecretFromUri(`${mnemonic}//router-restore-sealing`),
      routerBootstrapEndpointSecret: miniSecretFromUri(`${mnemonic}//bootstrap-endpoint//0`),
    }),
  );
  expect(server.uploadEnvSecurity).toHaveBeenCalledWith({
    sessionMiniSecret: miniSecretFromUri(`${mnemonic}//mining//sessions`),
  });
});

it('should run through entire install process', async () => {
  const dbPromise = createMockedDbPromise({ serverAdd: '{ "localComputer": {} }' });
  const walletKeys = createMockWalletKeys();
  const config = Vue.reactive(new Config(dbPromise)) as Config;
  await config.load();

  MiningMachine.setupLocalComputer = vi.fn().mockResolvedValue({
    type: ServerType.LocalComputer,
    ipAddress: `127.0.0.1`,
    sshPort: 25,
    sshUser: 'root',
    workDir: '/app',
  });

  const installer = new Installer(config, walletKeys);

  // @ts-ignore
  installer.isRemoteVersionLatest = vi.fn().mockResolvedValue(true);
  // @ts-ignore
  const installStepStatusPending: [InstallStepKey, InstallStepStatusType][] = [
    [InstallStepKey.ServerConnect, InstallStepStatusType.Finished],
    [InstallStepKey.FileUpload, InstallStepStatusType.Finished],
    [InstallStepKey.UbuntuCheck, InstallStepStatusType.Finished],
    [InstallStepKey.DockerInstall, InstallStepStatusType.Finished],
    [InstallStepKey.ArgonInstall, InstallStepStatusType.Finished],
    [InstallStepKey.BitcoinInstall, InstallStepStatusType.Finished],
    [InstallStepKey.MiningLaunch, InstallStepStatusType.Finished],
  ];
  const installStepStatusCompleted: IInstallStepStatuses = {};

  // @ts-ignore
  installer.installerCheck.fetchInstallStepStatuses = vi.fn(() => {
    if (installStepStatusPending.length) {
      const nextFiles = installStepStatusPending.splice(0, 2);
      for (const [key, status] of nextFiles) {
        installStepStatusCompleted[key] = status;
      }
    }
    return installStepStatusCompleted;
  });
  // @ts-ignore
  vi.spyOn(InstallerCheck, 'calculateFinishedStepProgress').mockResolvedValue(100);
  // @ts-ignore
  installer.installerCheck.checkInterval = 1;
  // @ts-ignore
  installer.getLocalShasum = vi.fn().mockResolvedValue('dummy-sha256');
  // @ts-ignore
  installer.uploadCoreFiles = vi.fn().mockResolvedValue();
  vi.spyOn(installer as any, 'uploadBotConfigFiles').mockResolvedValue(undefined);

  // should call run
  await installer.load();

  expect(config.serverInstaller.ServerConnect.status).toBe('Completed');
});

it('preserves the completed connection through overlapping polling and an upload failure', async () => {
  const db = await createTestDb();
  const walletKeys = createMockWalletKeys();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };

  const installer = new Installer(config, walletKeys);
  const installerCheck = Reflect.get(installer, 'installerCheck') as InstallerCheck;
  const manifestStarted = createDeferred();
  const manifestUploaded = createDeferred();
  const uploadStarted = createDeferred();
  const uploadFinished = createDeferred();
  const remoteStatuses = createDeferred<IInstallStepStatuses>();
  const server = {
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    uploadInstallManifest: vi.fn(async () => {
      manifestStarted.resolve();
      await manifestUploaded.promise;
    }),
    downloadInstallStepStatuses: vi.fn(() => remoteStatuses.promise),
    getComposeProjectName: vi.fn().mockResolvedValue('mainnet-default'),
    uploadAccountAddress: vi.fn().mockResolvedValue(undefined),
    removeLogStep: vi.fn().mockResolvedValue(undefined),
  };

  vi.spyOn(installer as any, 'calculateIsRunning').mockResolvedValue(false);
  vi.spyOn(installer as any, 'calculateIsReadyToRun').mockResolvedValue(true);
  vi.spyOn(installer as any, 'getServer').mockResolvedValue(server);
  vi.spyOn(installer as any, 'uploadCoreFiles').mockImplementation(async () => {
    uploadStarted.resolve();
    await uploadFinished.promise;
  });
  // @ts-ignore - drive the upload branch directly
  installer.remoteFilesNeedUpdating = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
  const run = installer.run(false);
  try {
    await manifestStarted.promise;

    const overlappingPoll = installerCheck.updateInstallStatus();
    remoteStatuses.resolve({});
    manifestUploaded.resolve();
    await uploadStarted.promise;
    await overlappingPoll;

    expect(config.serverInstaller.ServerConnect).toMatchObject({
      status: InstallStepStatus.Completed,
      progress: 100,
    });
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).serverInstaller!).ServerConnect).toMatchObject({
      status: InstallStepStatus.Completed,
      progress: 100,
    });

    // No clock time has elapsed for simulated progress to finish.
    await installerCheck.updateInstallStatus();
    expect(config.serverInstaller.ServerConnect).toMatchObject({
      status: InstallStepStatus.Completed,
      progress: 100,
    });
    expect(config.serverInstaller.FileUpload.status).toBe(InstallStepStatus.Working);

    uploadFinished.reject(new Error('Core upload disconnected'));
    await run;

    expect(config.serverInstaller.errorType).toBe(InstallStepErrorType.FileUpload);
    expect(config.serverInstaller.errorMessage).toBe('Core upload disconnected');
    expect(config.serverInstaller.FileUpload.status).toBe(InstallStepStatus.Failed);
    expect(config.serverInstaller.ServerConnect).toMatchObject({
      status: InstallStepStatus.Completed,
      progress: 100,
    });
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).serverInstaller!)).toMatchObject({
      errorType: InstallStepErrorType.FileUpload,
      errorMessage: 'Core upload disconnected',
      ServerConnect: { status: InstallStepStatus.Completed, progress: 100 },
      FileUpload: { status: InstallStepStatus.Failed },
    });
  } finally {
    manifestUploaded.resolve();
    remoteStatuses.resolve({});
    uploadFinished.reject(new Error('Core upload disconnected'));
    await run;
    installerCheck.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    await installerCheck.noThrowWaitForInstallToComplete();
    vi.useRealTimers();
    await db.close();
  }
});

it('does not publish a completed connection after stopping during manifest upload', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverDetails = { ...config.serverDetails, ipAddress: '127.0.0.1' };

  const walletKeys = createMockWalletKeys();
  const installer = new Installer(config, walletKeys);
  const installerCheck = Reflect.get(installer, 'installerCheck') as InstallerCheck;
  const manifestStarted = createDeferred();
  const manifestUploaded = createDeferred();
  const server = {
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    uploadInstallManifest: vi.fn(async () => {
      manifestStarted.resolve();
      await manifestUploaded.promise;
    }),
  };
  vi.spyOn(installer as any, 'calculateIsRunning').mockResolvedValue(false);
  vi.spyOn(installer as any, 'calculateIsReadyToRun').mockResolvedValue(true);
  vi.spyOn(installer as any, 'getServer').mockResolvedValue(server);
  vi.spyOn(installerCheck, 'start').mockImplementation(() => undefined);

  const run = installer.run(false);
  try {
    await manifestStarted.promise;
    installer.stop();
    const storedBeforeCompletion = await db.configTable.fetchAllAsObject();

    manifestUploaded.resolve();
    await run;

    expect(config.serverInstaller.ServerConnect.status).toBe(InstallStepStatus.Pending);
    expect(await db.configTable.fetchAllAsObject()).toEqual(storedBeforeCompletion);
  } finally {
    manifestUploaded.resolve();
    await run;
    await db.close();
  }
});

it('does not let an in-flight status check erase a local installer failure', async () => {
  const walletKeys = createMockWalletKeys();
  const config = new Config(createMockedDbPromise({}));
  await config.load();

  const installer = new Installer(config, walletKeys);
  installer.isRunning = true;
  installer.serverConnectProgress = 60;
  const installerCheck = Reflect.get(installer, 'installerCheck') as InstallerCheck;

  const statusUpdate = installerCheck.updateInstallStatus();
  config.serverInstaller.errorType = InstallStepErrorType.FileUpload;
  config.serverInstaller.errorMessage = 'Core files are missing from this build.';
  config.serverInstaller.FileUpload.status = InstallStepStatus.Failed;
  config.serverInstaller = config.serverInstaller;

  await statusUpdate;

  expect(config.serverInstaller.errorType).toBe(InstallStepErrorType.FileUpload);
  expect(config.serverInstaller.errorMessage).toBe('Core files are missing from this build.');
  expect(config.serverInstaller.FileUpload.status).toBe(InstallStepStatus.Failed);
});

it.each([
  { state: 'installed server', dockerInstalled: true, bundlePresent: true, running: true, stopFails: false },
  { state: 'interrupted first upload', dockerInstalled: false, bundlePresent: false, running: false, stopFails: false },
  {
    state: 'interrupted bundle replacement',
    dockerInstalled: true,
    bundlePresent: false,
    running: true,
    stopFails: false,
  },
  { state: 'stopped incomplete server', dockerInstalled: true, bundlePresent: false, running: false, stopFails: false },
  { state: 'running bot that cannot stop', dockerInstalled: true, bundlePresent: true, running: true, stopFails: true },
])(
  'repairs core files for $state while preserving the account and Compose project',
  async ({ dockerInstalled, bundlePresent, running, stopFails }) => {
    const dbPromise = createTestDb();
    const walletKeys = createMockWalletKeys();
    const config = new Config(dbPromise);
    await config.load();

    const installer = new Installer(config, walletKeys);
    await installer.load();
    config.serverDetails = {
      ...config.serverDetails,
      ipAddress: '127.0.0.1',
    };

    let oldBotRunning = running;
    let newBundleUploaded = false;
    const remoteFiles = new Map<string, string>();
    const commands: string[] = [];
    const server = new ServerAdmin(
      {
        runCommandWithTimeout: async (command: string) => {
          commands.push(command);
          if (command.includes('docker compose stop bot')) {
            if (!dockerInstalled) return ['docker: command not found', 127];
            if (!bundlePresent) return ['no configuration file provided', 1];
            if (stopFails) return ['Docker stop failed', 1];
            oldBotRunning = false;
          }
          if (command === 'sudo docker stop abcdef123456') {
            if (stopFails) return ['Docker stop failed', 1];
            oldBotRunning = false;
          }
          if (command.includes('docker ps')) return [oldBotRunning ? 'abcdef123456' : '', dockerInstalled ? 0 : 127];
          if (command.includes('docker exec')) return ['undefined', 0];
          if (command.includes('/server/bot/package.json'))
            return [JSON.stringify(newBundleUploaded ? { biddingRulesVersion: 2 } : {}), 0];
          if (command.includes('/server/.env')) return ['COMPOSE_PROJECT_NAME=mainnet-default', 0];
          if (command.includes('/account')) return [walletKeys.miningBotAddress, 0];
          return ['', 0];
        },
        uploadFileWithTimeout: async (content: string, path: string) => {
          remoteFiles.set(path, content);
        },
      } as any,
      config.serverDetails,
    );
    vi.spyOn(installer as any, 'uploadCoreFiles').mockImplementation(async () => {
      newBundleUploaded = true;
    });

    // The remote account survives an interrupted upload before Docker/Compose exists.
    vi.spyOn(installer as any, 'getLocalShasum').mockResolvedValue('synthetic-server-sha');
    vi.spyOn(installer as any, 'getServer').mockResolvedValue(server);
    const installerCheck = Reflect.get(installer, 'installerCheck') as InstallerCheck;
    vi.spyOn(installerCheck, 'updateInstallStatus').mockResolvedValue(undefined);
    // @ts-expect-error - derive retry classification from the real remote account/checksum reader
    const checks = await installer.extractTmpInstallChecks();
    expect(checks).toMatchObject({ isFreshInstall: false, remoteFilesNeedUpdating: true });

    // @ts-ignore - exercise the upgrade path directly
    installer.calculateIsRunning = vi.fn().mockResolvedValue(false);
    // @ts-ignore - exercise the upgrade path directly
    installer.calculateIsReadyToRun = vi.fn().mockResolvedValue(true);
    // @ts-ignore - avoid real server setup in this unit test
    installer.getServer = vi.fn().mockResolvedValue(server);
    // @ts-ignore - avoid port polling in this unit test
    installer.saveLocalGatewayPortWhenReady = vi.fn().mockResolvedValue(undefined);
    // @ts-ignore - drive the upload branch directly
    installer.remoteFilesNeedUpdating = checks.remoteFilesNeedUpdating;
    // @ts-ignore - this scenario upgrades an existing server
    installer.isFreshInstall = checks.isFreshInstall;
    // @ts-ignore - avoid log cleanup in this unit test
    installer.clearStepFiles = vi.fn().mockResolvedValue(undefined);
    // @ts-ignore - avoid background polling in this unit test
    installer.installerCheck.start = vi.fn();
    // @ts-ignore - avoid background polling in this unit test
    installer.installerCheck.activateServer = vi.fn();
    // @ts-ignore - avoid background polling in this unit test
    installer.installerCheck.noThrowWaitForInstallToComplete = vi.fn().mockResolvedValue(undefined);

    await installer.run(false);

    const restoredConfig = new Config(dbPromise);
    await restoredConfig.load();
    if (stopFails) {
      expect(newBundleUploaded).toBe(false);
      expect(oldBotRunning).toBe(true);
      expect([...remoteFiles.keys()].some(path => path.endsWith('/config/biddingRules.json'))).toBe(false);
      expect(restoredConfig.serverInstaller.errorType).toBe(InstallStepErrorType.FileUpload);
      expect(restoredConfig.serverInstaller.errorMessage).toContain('Docker stop failed');
      return;
    }

    const uploadedRules = [...remoteFiles.entries()].find(([path]) => path.endsWith('/config/biddingRules.json'))?.[1];
    expect(uploadedRules).toBeDefined();
    expect(JsonExt.parse(uploadedRules!)).toMatchObject({ minimumTenDayReturnPct: 50 });
    expect(oldBotRunning).toBe(false);
    expect(newBundleUploaded).toBe(true);
    expect(remoteFiles.get(`${config.serverDetails.workDir}/account`)).toBe(walletKeys.miningBotAddress);
    expect(restoredConfig.serverInstaller.errorType).toBeNull();
    expect(commands.some(command => command.includes('COMPOSE_PROJECT_NAME=mainnet-default'))).toBe(true);
  },
);

it.skipIf(process.platform === 'win32')(
  'retains the deployment identity when the connection drops after clearing the old bundle',
  async () => {
    const workDir = fs.mkdtempSync(Path.join(tmpdir(), 'argon-upgrade-'));
    try {
      const serverDir = Path.join(workDir, 'server');
      fs.mkdirSync(Path.join(serverDir, 'obsolete'), { recursive: true });
      const env = 'COMPOSE_PROJECT_NAME=mainnet-original\nGATEWAY_PORT=443\n';
      fs.writeFileSync(Path.join(serverDir, '.env'), env);
      fs.writeFileSync(Path.join(serverDir, 'obsolete', 'bundle.js'), 'old bundle');
      fs.writeFileSync(Path.join(serverDir, '.obsolete'), 'old bundle metadata');
      fs.mkdirSync(Path.join(workDir, 'data'));
      fs.writeFileSync(Path.join(workDir, 'data', 'keep'), 'durable server data');

      const config = new Config(createMockedDbPromise({}));
      await config.load();
      config.serverDetails = { ...config.serverDetails, workDir };
      const installer = new Installer(config, createMockWalletKeys());
      vi.spyOn(installer as any, 'getLocalShasum').mockResolvedValue('synthetic-sha server-test.tar.gz');
      vi.spyOn(SSH, 'runCommand').mockImplementation(async command => {
        execFileSync('/bin/sh', ['-c', command]);
        throw new Error('Connection lost after bundle cleanup');
      });

      // @ts-expect-error - exercise the real upload boundary without running the rest of provisioning
      await expect(installer.uploadCoreFiles()).rejects.toThrow('Connection lost after bundle cleanup');

      expect(fs.readdirSync(serverDir)).toEqual(['.env']);
      expect(fs.readFileSync(Path.join(serverDir, '.env'), 'utf8')).toBe(env);
      expect(fs.readFileSync(Path.join(workDir, 'data', 'keep'), 'utf8')).toBe('durable server data');

      const resumedServer = new ServerAdmin(
        {
          runCommandWithTimeout: async (command: string) => [
            execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' }),
            0,
          ],
        } as any,
        config.serverDetails,
      );
      await expect(resumedServer.getComposeProjectName()).resolves.toBe('mainnet-original');
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  },
);

it('uses a brief startup estimate until bot sync progress is available', async () => {
  const walletKeys = createMockWalletKeys();
  const config = new Config(createMockedDbPromise({}));
  await config.load();
  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };
  config.serverInstaller.MiningLaunch.startDate = new Date(Date.now() - 60 * 60 * 1000);

  const installer = new Installer(config, walletKeys);
  const installerCheck = Reflect.get(installer, 'installerCheck') as InstallerCheck;
  const calculateWorkingStepProgress = Reflect.get(installerCheck, 'calculateWorkingStepProgress') as (
    stepName: InstallStepKey,
    stepPending: IConfigInstallStep,
    estimatedMinutes: number,
  ) => Promise<number>;
  vi.spyOn(ServerApiClient, 'getBotInstallProgress')
    .mockRejectedValueOnce(new Error('Bot gateway is starting'))
    .mockResolvedValue(37.5);
  vi.spyOn(installer, 'refreshLocalGatewayPort').mockResolvedValue(undefined);

  await expect(
    calculateWorkingStepProgress.call(
      installerCheck,
      InstallStepKey.MiningLaunch,
      config.serverInstaller.MiningLaunch,
      0.2,
    ),
  ).resolves.toBe(5);
  await expect(
    calculateWorkingStepProgress.call(
      installerCheck,
      InstallStepKey.MiningLaunch,
      config.serverInstaller.MiningLaunch,
      0.2,
    ),
  ).resolves.toBe(37.5);
});

it('persists SSH details before later installation work can fail', async () => {
  const dbPromise = createMockedDbPromise({ serverAdd: '{ "localComputer": {} }' });
  const db = await dbPromise;
  const insertOrReplace = vi.spyOn(db.configTable, 'insertOrReplace');
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  MiningMachine.setupLocalComputer = vi.fn().mockResolvedValue({
    type: ServerType.LocalComputer,
    ipAddress: '127.0.0.1',
    sshPort: 2222,
    sshUser: 'argon',
    workDir: '/app',
  });

  const installer = new Installer(config, walletKeys);
  let wereSshDetailsSavedBeforeFailure = false;
  // @ts-ignore - keep the failure after machine setup and before bot installation
  installer.getServer = vi.fn().mockImplementation(async () => {
    wereSshDetailsSavedBeforeFailure = insertOrReplace.mock.calls.some(([data]) =>
      data.serverDetails?.includes('"sshPort": 2222'),
    );
    throw new Error('SSH server unavailable');
  });
  // @ts-ignore - avoid background status polling in this focused persistence test
  installer.installerCheck.start = vi.fn();

  await installer.load();

  expect(wereSshDetailsSavedBeforeFailure).toBe(true);
  expect(config.serverDetails).toMatchObject({
    ipAddress: '127.0.0.1',
    sshPort: 2222,
    sshUser: 'argon',
  });
});

it('does not resume installer polling when the remote installer is no longer running', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();

  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };
  config.serverInstaller.ServerConnect.progress = 100;
  config.serverInstaller.MiningLaunch.progress = 50;
  await config.save();

  const server = {
    isInstallerScriptRunning: vi.fn().mockResolvedValue(false),
  };
  const installerCheck = (installer as any).installerCheck;

  // @ts-ignore - keep the server surface focused in this unit test
  installer.getServer = vi.fn().mockResolvedValue(server);
  installerCheck.activateServer = vi.fn();
  installerCheck.start = vi.fn();

  // @ts-expect-error - test private method
  await installer.activateInstallerCheck(false);

  expect(installerCheck.activateServer).toHaveBeenCalledWith(server);
  expect(installerCheck.start).not.toHaveBeenCalled();
  expect(installer.isRunning).toBe(false);
  expect(config.isServerInstalling).toBe(false);
});

it('resumes installer polling when cached progress is 100 but the final step is still working', async () => {
  const walletKeys = createMockWalletKeys();
  const config = new Config(createMockedDbPromise({}));
  await config.load();

  const installer = new Installer(config, walletKeys);
  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };
  config.serverInstaller.ServerConnect.progress = 100;
  config.serverInstaller.MiningLaunch.progress = 100;
  config.serverInstaller.MiningLaunch.status = InstallStepStatus.Working;
  config.isServerInstalling = true;

  const server = {
    isInstallerScriptRunning: vi.fn().mockResolvedValue(true),
  };
  const installerCheck = (installer as any).installerCheck as InstallerCheck;
  const start = vi.spyOn(installerCheck, 'start').mockImplementation(() => undefined);
  vi.spyOn(installerCheck, 'noThrowWaitForInstallToComplete').mockResolvedValue(undefined);
  vi.spyOn(installer as any, 'getServer').mockResolvedValue(server);
  vi.spyOn(installer as any, 'saveLocalGatewayPortWhenReady').mockResolvedValue(undefined);

  // @ts-expect-error - test private method
  await installer.activateInstallerCheck(false);

  expect(start).toHaveBeenCalledOnce();
});

it('keeps installer failures visible when the remote installer is no longer running', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  const installer = new Installer(config, walletKeys);
  await installer.load();

  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };
  config.serverInstaller.ServerConnect.progress = 100;
  config.serverInstaller.ArgonInstall.progress = 50;
  config.serverInstaller.errorType = InstallStepErrorType.ArgonInstall;
  config.serverInstaller.errorMessage = 'Server ran out of disk space while installing.';
  config.isServerInstalling = true;
  await config.save();

  const server = {
    isInstallerScriptRunning: vi.fn().mockResolvedValue(false),
  };
  const installerCheck = (installer as any).installerCheck;

  // @ts-ignore - keep the server surface focused in this unit test
  installer.getServer = vi.fn().mockResolvedValue(server);
  installerCheck.activateServer = vi.fn();
  installerCheck.start = vi.fn();

  // @ts-expect-error - test private method
  await installer.activateInstallerCheck(false);

  expect(installerCheck.start).not.toHaveBeenCalled();
  expect(installer.isRunning).toBe(false);
  expect(config.isServerInstalling).toBe(true);
  expect(config.serverInstaller.errorType).toBe(InstallStepErrorType.ArgonInstall);
});

it('shows proxy setup progress after uploading the bundle and before starting the remote installer', async () => {
  const config = new Config(createMockedDbPromise({}));
  const walletKeys = createMockWalletKeys();
  await config.load();
  config.miningSetupStatus = MiningSetupStatus.Finished;
  config.isServerInstalled = true;
  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
    type: ServerType.CustomServer,
  };
  for (const stepKey of Object.values(InstallStepKey)) {
    config.serverInstaller[stepKey].status = InstallStepStatus.Completed;
    config.serverInstaller[stepKey].progress = 100;
  }

  const completion = createDeferred<void>();
  const prerequisiteStarted = createDeferred<void>();
  const ensureMiningBidProxy = vi.fn().mockImplementation(async () => {
    prerequisiteStarted.resolve();
    return { kind: 'transaction', waitForCompletion: completion.promise };
  });
  const checkFeeWalletHistory = vi.fn().mockResolvedValue(undefined);
  const installer = new Installer(config, walletKeys, { checkFeeWalletHistory, ensureMiningBidProxy });
  const remote = { botRunning: true, bundle: 'original' };

  vi.spyOn(ServerAdmin.prototype, 'downloadAccountAddress').mockResolvedValue(walletKeys.miningBotAddress);
  vi.spyOn(ServerAdmin.prototype, 'uploadInstallManifest').mockResolvedValue(undefined);
  vi.spyOn(ServerAdmin.prototype, 'downloadRemoteShasum').mockResolvedValue('old-sha server-2.8.1.tar.gz');
  vi.spyOn(ServerAdmin.prototype, 'isInstallerScriptRunning').mockResolvedValue(false);
  vi.spyOn(ServerAdmin.prototype, 'downloadInstallStepStatuses').mockResolvedValue(
    Object.fromEntries(Object.values(InstallStepKey).map(key => [key, InstallStepStatusType.Finished])),
  );
  vi.spyOn(ServerAdmin.prototype, 'getComposeProjectName').mockResolvedValue('synthetic-server');
  vi.spyOn(ServerAdmin.prototype, 'stopBotDockerIfRunning').mockImplementation(async () => {
    remote.botRunning = false;
  });
  vi.spyOn(ServerAdmin.prototype, 'startInstallerScript').mockImplementation(async () => {
    remote.botRunning = true;
  });
  // @ts-expect-error - replace the native bundled-file read
  vi.spyOn(installer, 'getLocalShasum').mockResolvedValue('new-sha server-2.9.0.tar.gz');
  // @ts-expect-error - replace the remote archive transfer
  vi.spyOn(installer, 'uploadCoreFiles').mockImplementation(
    async (progressFn?: Parameters<Installer['uploadCoreFiles']>[0]) => {
      progressFn?.(1, 1);
      remote.bundle = 'replacement';
    },
  );
  const uploadBotConfigFiles = vi.spyOn(installer as any, 'uploadBotConfigFiles').mockImplementation(async () => {
    expect(installer.fileUploadProgress).toBe(96);
  });
  // @ts-ignore - avoid background server polling
  installer.installerCheck.start = vi.fn();
  // @ts-ignore - the external installer finishes immediately
  installer.installerCheck.noThrowWaitForInstallToComplete = vi.fn().mockResolvedValue(undefined);
  vi.useFakeTimers();
  const load = installer.load();
  try {
    await prerequisiteStarted.promise;
    await vi.advanceTimersByTimeAsync(TICK_MILLIS);
    expect(config.isServerInstalling).toBe(true);
    expect(installer.isRunning).toBe(true);
    expect(config.serverInstaller.ServerConnect.status).toBe(InstallStepStatus.Completed);
    expect(remote).toEqual({ botRunning: false, bundle: 'replacement' });
    const prerequisiteProgress = installer.fileUploadProgress;
    expect(prerequisiteProgress).toBeGreaterThan(90);
    expect(prerequisiteProgress).toBeLessThan(96);
    await vi.advanceTimersByTimeAsync(TICK_MILLIS);
    expect(installer.fileUploadProgress).toBeGreaterThan(prerequisiteProgress);
    expect(installer.fileUploadProgress).toBeLessThan(96);
    expect(remote).toEqual({ botRunning: false, bundle: 'replacement' });
    expect(uploadBotConfigFiles).not.toHaveBeenCalled();
  } finally {
    completion.resolve();
    await load;
    vi.useRealTimers();
  }

  expect(remote).toEqual({ botRunning: true, bundle: 'replacement' });
  expect(uploadBotConfigFiles).toHaveBeenCalledOnce();
});

it('preserves the running bot after a fee-wallet history failure and completes the ordinary retry', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  const walletKeys = createMockWalletKeys();
  await config.load();
  config.miningSetupStatus = MiningSetupStatus.Finished;
  config.isServerInstalled = true;
  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
    type: ServerType.CustomServer,
  };
  for (const stepKey of Object.values(InstallStepKey)) {
    config.serverInstaller[stepKey].status = InstallStepStatus.Completed;
    config.serverInstaller[stepKey].progress = 100;
  }

  const historyError = 'Investment history for the account’s fee wallets is still being imported.';
  let historyReady = false;
  const checkFeeWalletHistory = vi.fn(async () => {
    if (!historyReady) throw new Error(historyError);
  });
  const ensureMiningBidProxy = vi.fn(async () => {
    if (!historyReady) throw new Error(historyError);
    return { kind: 'ready' as const };
  });
  const installer = new Installer(config, walletKeys, { checkFeeWalletHistory, ensureMiningBidProxy });
  const remote = { botRunning: true, bundle: 'original' };
  const stopBot = vi.spyOn(ServerAdmin.prototype, 'stopBotDockerIfRunning').mockImplementation(async () => {
    remote.botRunning = false;
  });
  const startInstaller = vi.spyOn(ServerAdmin.prototype, 'startInstallerScript').mockImplementation(async () => {
    remote.botRunning = true;
  });
  vi.spyOn(ServerAdmin.prototype, 'downloadAccountAddress').mockResolvedValue(walletKeys.miningBotAddress);
  vi.spyOn(ServerAdmin.prototype, 'uploadInstallManifest').mockResolvedValue(undefined);
  vi.spyOn(ServerAdmin.prototype, 'downloadRemoteShasum').mockResolvedValue('old-sha server-2.8.1.tar.gz');
  vi.spyOn(ServerAdmin.prototype, 'isInstallerScriptRunning').mockResolvedValue(false);
  vi.spyOn(ServerAdmin.prototype, 'downloadInstallStepStatuses').mockResolvedValue(
    Object.fromEntries(Object.values(InstallStepKey).map(key => [key, InstallStepStatusType.Finished])),
  );
  vi.spyOn(ServerAdmin.prototype, 'getComposeProjectName').mockResolvedValue('synthetic-server');
  // @ts-expect-error - replace the native bundled-file read
  vi.spyOn(installer, 'getLocalShasum').mockResolvedValue('new-sha server-2.9.0.tar.gz');
  // @ts-expect-error - replace the remote archive transfer
  vi.spyOn(installer, 'uploadCoreFiles').mockImplementation(async () => {
    remote.bundle = 'replacement';
  });
  vi.spyOn(installer as any, 'uploadBotConfigFiles').mockResolvedValue(undefined);
  // @ts-ignore - avoid background server polling
  installer.installerCheck.start = vi.fn();
  // @ts-ignore - the external installer finishes immediately
  installer.installerCheck.noThrowWaitForInstallToComplete = vi.fn().mockResolvedValue(undefined);

  try {
    await installer.load();

    expect(remote).toEqual({ botRunning: true, bundle: 'original' });
    expect(stopBot).not.toHaveBeenCalled();
    expect(startInstaller).not.toHaveBeenCalled();
    expect(installer.isRunning).toBe(false);
    expect(config.isServerInstalled).toBe(true);
    expect(config.serverInstaller).toMatchObject({
      errorType: InstallStepErrorType.FileUpload,
      errorMessage: historyError,
      FileUpload: { status: InstallStepStatus.Failed },
    });
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).serverInstaller!)).toMatchObject({
      errorType: InstallStepErrorType.FileUpload,
      errorMessage: historyError,
      FileUpload: { status: InstallStepStatus.Failed },
    });

    historyReady = true;
    await installer.run(false);

    expect(remote).toEqual({ botRunning: true, bundle: 'replacement' });
    expect(stopBot).toHaveBeenCalledOnce();
    expect(startInstaller).toHaveBeenCalledOnce();
    expect(checkFeeWalletHistory).toHaveBeenCalledTimes(2);
    expect(ensureMiningBidProxy).toHaveBeenCalledOnce();
    expect(config.serverInstaller.errorType).toBeNull();
    expect(config.serverInstaller.errorMessage).toBeNull();
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).serverInstaller!).errorType).toBeNull();
    expect(installer.isRunning).toBe(false);
  } finally {
    await db.close();
  }
});

it('does not start the remote installer after an app update is installed', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  let isAppUpdateBlockingInstall = false;
  const installer = new Installer(config, walletKeys, {
    isAppUpdateBlockingInstall: () => isAppUpdateBlockingInstall,
  });
  await installer.load();

  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };

  const server = {
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    uploadInstallManifest: vi.fn().mockResolvedValue(undefined),
    getComposeProjectName: vi.fn().mockResolvedValue('mainnet-default'),
    uploadAccountAddress: vi.fn().mockResolvedValue(undefined),
    createLogsDir: vi.fn().mockResolvedValue(undefined),
    startInstallerScript: vi.fn().mockResolvedValue(undefined),
  };
  let finishCoreUpload: () => void = () => undefined;
  const coreUploadFinished = new Promise<void>(resolve => {
    finishCoreUpload = resolve;
  });
  let coreUploadStarted: () => void = () => undefined;
  const coreUploadStartedPromise = new Promise<void>(resolve => {
    coreUploadStarted = resolve;
  });
  vi.spyOn(installer as any, 'uploadCoreFiles').mockImplementation(async () => {
    coreUploadStarted();
    await coreUploadFinished;
  });
  const uploadBotConfigFiles = vi.spyOn(installer as any, 'uploadBotConfigFiles').mockResolvedValue(undefined);

  // @ts-ignore - exercise the upgrade path directly
  installer.calculateIsRunning = vi.fn().mockResolvedValue(false);
  // @ts-ignore - exercise the upgrade path directly
  installer.calculateIsReadyToRun = vi.fn().mockResolvedValue(true);
  // @ts-ignore - avoid real server setup in this unit test
  installer.getServer = vi.fn().mockResolvedValue(server);
  // @ts-ignore - drive the upload branch directly
  installer.remoteFilesNeedUpdating = true;
  // @ts-ignore - avoid log cleanup in this unit test
  installer.clearStepFiles = vi.fn().mockResolvedValue(undefined);
  // @ts-ignore - avoid background polling in this unit test
  installer.installerCheck.start = vi.fn();

  const runPromise = installer.run(false);
  await coreUploadStartedPromise;

  isAppUpdateBlockingInstall = true;
  finishCoreUpload();
  await runPromise;

  expect(uploadBotConfigFiles).not.toHaveBeenCalled();
  expect(server.startInstallerScript).not.toHaveBeenCalled();
  expect(installer.reasonToSkipInstall).toBe(ReasonsToSkipInstall.AppUpdateRequiresRestart);
});

it('skips installer proxy setup before mining setup is finished', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();

  const proxySetupSpy = vi.fn();
  const installer = new Installer(config, walletKeys, { ensureMiningBidProxy: proxySetupSpy });
  await installer.load();

  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };

  const server = {
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    uploadInstallManifest: vi.fn().mockResolvedValue(undefined),
    createLogsDir: vi.fn().mockResolvedValue(undefined),
    startInstallerScript: vi.fn().mockResolvedValue(undefined),
  };
  const uploadBotConfigFiles = vi.spyOn(installer as any, 'uploadBotConfigFiles').mockResolvedValue(undefined);
  // @ts-ignore - exercise the upgrade path directly
  installer.calculateIsRunning = vi.fn().mockResolvedValue(false);
  // @ts-ignore - exercise the upgrade path directly
  installer.calculateIsReadyToRun = vi.fn().mockResolvedValue(true);
  // @ts-ignore - avoid real server setup in this unit test
  installer.getServer = vi.fn().mockResolvedValue(server);
  // @ts-ignore - avoid port polling in this unit test
  installer.saveLocalGatewayPortWhenReady = vi.fn().mockResolvedValue(undefined);
  // @ts-ignore - drive the non-fresh path directly
  installer.isFreshInstall = false;
  // @ts-ignore - skip core file upload in this unit test
  installer.remoteFilesNeedUpdating = false;
  // @ts-ignore - avoid background polling in this unit test
  installer.installerCheck.start = vi.fn();
  // @ts-ignore - avoid background polling in this unit test
  installer.installerCheck.activateServer = vi.fn();
  // @ts-ignore - avoid background polling in this unit test
  installer.installerCheck.noThrowWaitForInstallToComplete = vi.fn().mockResolvedValue(undefined);

  await installer.run(false);

  expect(proxySetupSpy).not.toHaveBeenCalled();
  expect(uploadBotConfigFiles).toHaveBeenCalledOnce();
});

it('does not fail installer proxy migration when the mining funding account is short on funds', async () => {
  const dbPromise = createMockedDbPromise({});
  const walletKeys = createMockWalletKeys();
  const config = new Config(dbPromise);
  await config.load();
  config.miningSetupStatus = MiningSetupStatus.Finished;

  const proxySetupSpy = vi.fn().mockResolvedValue({
    kind: 'blocked',
    error: 'Mining bid account needs 1 ARGN to seed its bid proxy.',
  });
  const installer = new Installer(config, walletKeys, { ensureMiningBidProxy: proxySetupSpy });
  await installer.load();

  config.serverDetails = {
    ...config.serverDetails,
    ipAddress: '127.0.0.1',
  };

  const server = {
    downloadAccountAddress: vi.fn().mockResolvedValue(walletKeys.miningBotAddress),
    uploadInstallManifest: vi.fn().mockResolvedValue(undefined),
    createLogsDir: vi.fn().mockResolvedValue(undefined),
    startInstallerScript: vi.fn().mockResolvedValue(undefined),
  };
  const uploadBotConfigFiles = vi.spyOn(installer as any, 'uploadBotConfigFiles').mockResolvedValue(undefined);
  // @ts-ignore - exercise the upgrade path directly
  installer.calculateIsRunning = vi.fn().mockResolvedValue(false);
  // @ts-ignore - exercise the upgrade path directly
  installer.calculateIsReadyToRun = vi.fn().mockResolvedValue(true);
  // @ts-ignore - avoid real server setup in this unit test
  installer.getServer = vi.fn().mockResolvedValue(server);
  // @ts-ignore - avoid port polling in this unit test
  installer.saveLocalGatewayPortWhenReady = vi.fn().mockResolvedValue(undefined);
  // @ts-ignore - drive the non-fresh path directly
  installer.isFreshInstall = false;
  // @ts-ignore - skip core file upload in this unit test
  installer.remoteFilesNeedUpdating = false;
  // @ts-ignore - avoid background polling in this unit test
  installer.installerCheck.start = vi.fn();
  // @ts-ignore - avoid background polling in this unit test
  installer.installerCheck.activateServer = vi.fn();
  // @ts-ignore - avoid background polling in this unit test
  installer.installerCheck.noThrowWaitForInstallToComplete = vi.fn().mockResolvedValue(undefined);
  await installer.run(false);

  expect(proxySetupSpy).toHaveBeenCalledOnce();
  expect(uploadBotConfigFiles).toHaveBeenCalledOnce();
});
