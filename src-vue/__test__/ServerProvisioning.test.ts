import './helpers/mocks.ts';
import { expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as Path from 'node:path';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { Config } from '../lib/Config.ts';
import { resetInstaller } from '../lib/Installer.ts';
import { Servers } from '../lib/Servers.ts';
import { ServerApiClient } from '../lib/ServerApiClient.ts';
import { ServerAuthClient } from '../lib/ServerAuthClient.ts';
import { SSHConnection } from '../lib/SSHConnection.ts';
import { ServerType, InstallStepKey, type IConfigServerAdd } from '../interfaces/IConfig.ts';
import { createTestDb } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';
import { DEPLOY_ENV_FILE } from '../lib/Env.ts';
import * as Env from '../lib/Env.ts';
import { ServerAdmin } from '../lib/ServerAdmin.ts';
import { Storage } from '../../bot/src/Storage.ts';
import { MiningActivities } from '../../bot/src/MiningActivities.ts';
import { SSH } from '../lib/SSH.ts';
import { createVNode, reactive } from 'vue';
import { renderToString } from 'vue/server-renderer';
import ServerConnectPanel from '../panels/ServerConnectPanel.vue';
import ReplaceServerOverlay from '../overlays/ReplaceServerOverlay.vue';
import * as configStore from '../stores/config.ts';
import * as startupStore from '../stores/startup.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import * as tauriApi from '../lib/tauriApi.ts';
import { LocalMachine } from '../lib/LocalMachine.ts';

vi.mock('@tauri-apps/plugin-fs', async importOriginal => ({
  ...(await importOriginal<typeof import('@tauri-apps/plugin-fs')>()),
  stat: async (path: string) => fs.promises.stat(path),
}));
vi.mock('@tauri-apps/api/path', async importOriginal => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/path')>()),
  appConfigDir: async () => '/synthetic-config',
  join: async (...parts: string[]) => Path.posix.join(...parts),
}));
vi.mock('../components/BgOverlay.vue', () => ({ default: { render: () => null } }));
vi.mock('../tauri-controls/utils/os.ts', () => ({ platformType: 'macos' }));

it.skipIf(process.platform === 'win32')('keeps installed certificates until the updated gateway is healthy', () => {
  const root = fs.mkdtempSync(Path.join(tmpdir(), 'argon-gateway-upgrade-'));
  const installer = fs.readFileSync('server/scripts/installer.sh', 'utf8');
  const fileUpload = installer.match(/^reset "FileUpload"[\s\S]*?^finish "FileUpload"/m)![0];
  const gatewayStartup = installer.match(
    /^    run_compose "sudo docker compose up router [\s\S]*?^    finish "DockerInstall"[^\n]*/m,
  )![0];
  const install = (nginxHealthy: boolean) =>
    spawnSync(
      '/bin/bash',
      [
        '-c',
        `
    HOME_DIR="$PWD"
    logs_dir="$PWD/logs"
    sudo() { "$@"; }
    docker() { [[ "$*" != *"up nginx "*"--wait"* || "$NGINX_HEALTHY" == true ]]; }
    export -f sudo docker
    source "$GATEWAY_TEST_HELPERS"
    ${fileUpload}
    akey=DockerInstall
    GATEWAY_CERTBOT_ENABLED=true
    ${gatewayStartup}
  `,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          GATEWAY_TEST_HELPERS: Path.resolve('server/scripts/helpers.sh'),
          NGINX_HEALTHY: String(nginxHealthy),
        },
      },
    );

  try {
    const config = Path.join(root, 'config');
    const gateway = Path.join(root, 'gateway');
    fs.mkdirSync(Path.join(config, 'letsencrypt/live'), { recursive: true });
    fs.writeFileSync(Path.join(config, 'biddingRules.json'), '{}');
    fs.mkdirSync(Path.join(config, 'letsencrypt/archive'));
    fs.writeFileSync(Path.join(config, 'letsencrypt/archive/key'), 'existing account key', { mode: 0o600 });
    fs.symlinkSync('../archive/key', Path.join(config, 'letsencrypt/live/key'));
    fs.mkdirSync(Path.join(config, 'nginx-certs'));
    fs.writeFileSync(Path.join(config, 'nginx-certs/privkey.pem'), 'previous local leaf');
    expect(install(false).status).toBe(1);
    expect(fs.readFileSync(Path.join(root, 'logs/step-DockerInstall.Failed'), 'utf8')).toContain('up nginx');
    expect(fs.lstatSync(Path.join(config, 'nginx-certs')).isDirectory()).toBe(true);
    expect(fs.readFileSync(Path.join(config, 'letsencrypt/live/key'), 'utf8')).toBe('existing account key');

    expect(fs.readFileSync(Path.join(gateway, 'letsencrypt/live/key'), 'utf8')).toBe('existing account key');
    expect(fs.readlinkSync(Path.join(gateway, 'letsencrypt/live/key'))).toBe('../archive/key');
    expect(fs.statSync(Path.join(gateway, 'letsencrypt/live/key')).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(Path.join(gateway, 'nginx-certs/privkey.pem'), 'utf8')).toBe('previous local leaf');

    fs.writeFileSync(Path.join(gateway, 'letsencrypt/archive/key2'), 'renewed leaf');
    fs.unlinkSync(Path.join(gateway, 'letsencrypt/live/key'));
    fs.symlinkSync('../archive/key2', Path.join(gateway, 'letsencrypt/live/key'));
    fs.writeFileSync(Path.join(gateway, 'nginx-certs/privkey.pem'), 'renewed leaf');
    const retry = install(true);
    expect(retry.status, retry.stderr.toString()).toBe(0);
    expect(fs.readdirSync(config)).toEqual(['biddingRules.json']);
    expect(fs.readFileSync(Path.join(gateway, 'letsencrypt/live/key'), 'utf8')).toBe('renewed leaf');
    expect(fs.readFileSync(Path.join(gateway, 'nginx-certs/privkey.pem'), 'utf8')).toBe('renewed leaf');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32').each([ServerType.CustomServer, ServerType.LocalComputer])(
  'restores a checkpoint on a keyless %s replacement sharing the active IP on a different SSH port',
  async serverType => {
    const isLocal = serverType === ServerType.LocalComputer;
    const primaryIp = '127.0.0.1';
    const primaryPort = 2222;
    const serverIp = primaryIp;
    const serverPort = 2223;
    resetInstaller();
    const root = fs.mkdtempSync(Path.join(tmpdir(), 'argon-provisioning-'));
    const hostDir = Path.join(root, 'host');
    const bundleDir = Path.join(root, 'bundle');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.mkdirSync(bundleDir);
    fs.writeFileSync(Path.join(bundleDir, DEPLOY_ENV_FILE), 'ROOT=..\nARGON_CHAIN=testnet\n');
    fs.mkdirSync(Path.join(bundleDir, 'scripts'));
    fs.writeFileSync(
      Path.join(bundleDir, 'scripts/installer.sh'),
      `#!/bin/bash
set -eu
logs_dir="$PROVISIONING_TEST_ROOT/logs"
source "$PROVISIONING_TEST_ROOT/server/scripts/helpers.sh"
for step in BitcoinInstall ArgonInstall; do
  if ! already_ran "$step"; then
    start "$step"
    finish "$step" ""
  fi
done
tar -xzf "$ARGON_RESTORE_ARCHIVE" -C "$PROVISIONING_TEST_ROOT"
`,
      { mode: 0o755 },
    );
    fs.copyFileSync('server/scripts/helpers.sh', Path.join(bundleDir, 'scripts/helpers.sh'));
    fs.copyFileSync('server/scripts/server_backup.sh', Path.join(bundleDir, 'scripts/server_backup.sh'));
    const bundle = Path.join(root, 'server-test.tar.gz');
    await tar.create({ gzip: true, file: bundle, cwd: bundleDir }, ['']);
    const sha = `${createHash('sha256').update(fs.readFileSync(bundle)).digest('hex')}  server-test.tar.gz`;
    const db = await createTestDb();
    let config = new Config(Promise.resolve(db));
    await config.load();
    const active = {
      ipAddress: primaryIp,
      sshPort: primaryPort,
      sshUser: 'root',
      type: serverType,
      workDir: '/primary',
      sshHostKey: 'synthetic-primary-key',
    };
    config.serverDetails = active;
    const activeId = config.servers.activeId;
    const activeServerAdd: IConfigServerAdd = isLocal
      ? { localComputer: {} }
      : { customServer: { ipAddress: primaryIp, sshUser: 'root', port: primaryPort } };
    config.serverAdd = activeServerAdd;
    const otherHost = { ...active, ipAddress: '203.0.113.20', sshPort: serverPort };
    config.servers = {
      ...config.servers,
      records: [...config.servers.records, { id: 'other-host', details: otherHost, serverAdd: {} }],
    };
    await config.save();
    const { walletKeys } = createTestWallet('//Alice');
    let servers = new Servers(
      config,
      walletKeys,
      new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
    );
    const installer = servers.installer;
    installer.isLoadedPromise = Promise.resolve();
    vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(new SSHConnection(active, walletKeys));
    const source = Path.join(root, 'source');
    const storage = new Storage(Path.join(source, 'data/argon'));
    storage.updateBotState(state => {
      state.lastProcessedBlockNumber = 60;
    });
    await new MiningActivities(storage).prepareBidTransaction({
      frameId: 11,
      minimumBid: 0n,
      maximumBid: 2_000_000n,
      transaction: {
        hash: 'synthetic-replacement-bid',
        kind: 'maximum',
        preparedAtBlock: 60,
        expiresAtBlock: 124,
        observedAtBlock: 60,
        checkedThroughBlock: 59,
        confirmations: 0,
        submissionStatus: 'unknown',
        status: 'pending',
      },
    });
    storage.close();
    const backup = Path.join(root, 'source-backup.tar.gz');
    await tar.create({ gzip: true, file: backup, cwd: source }, ['data']);
    vi.spyOn(ServerAdmin.prototype, 'downloadBackup').mockResolvedValue(backup);
    vi.spyOn(SSHConnection.prototype, 'uploadLocalFileWithTimeout').mockImplementation(async (local, remote) => {
      fs.copyFileSync(local, remote);
    });
    vi.spyOn(installer as any, 'getLocalShasum').mockResolvedValue(sha);
    vi.spyOn(SSHConnection.prototype, 'connect').mockImplementation(async function (this: SSHConnection) {
      this.serverHostKey = 'synthetic-replacement-key';
    });
    vi.spyOn(SSHConnection.prototype, 'close').mockResolvedValue(undefined);
    let failTransfer = true;
    let failEnvSetup = true;
    let interruptMarkerRewrite = false;
    const remotePath = (path: string) => path.replaceAll('~/', `${hostDir}/`).replace(/\/app(?=\/|['"\s]|$)/g, hostDir);
    vi.spyOn(Env, 'SERVER_ENV_VARS', 'get').mockReturnValue({
      ...Env.SERVER_ENV_VARS,
      ARGON_ARCHIVE_NODE: 'ws://archive.test:9944',
      ARGON_BOOTNODES: 'synthetic-bootstrap',
      BITCOIN_ADDNODE: 'bitcoin.test',
      NOTEBOOK_ARCHIVE_HOSTS: 'http://notebook.test',
    });
    vi.spyOn(tauriApi, 'invokeWithTimeout').mockImplementation(async (command, args) => {
      if (command === 'is_docker_running') return true;
      if (command === 'find_available_port') return Number(args.startingPort);
      if (command === 'create_local_vm') {
        expect(args.vmId).toBe(config.serverReplacement!.serverId);
        expect(args.envText).toContain(`COMPOSE_PROJECT_NAME=${LocalMachine.getComposeProjectName(args.vmId)}`);
        return serverPort;
      }
      throw new Error(`Unexpected native command: ${command}`);
    });
    vi.spyOn(SSHConnection.prototype, 'uploadEmbeddedFileWithTimeout').mockImplementation(
      async (_local, destination) => {
        if (failTransfer) throw new Error('transfer interrupted');
        fs.copyFileSync(bundle, remotePath(destination));
      },
    );
    vi.spyOn(SSHConnection.prototype, 'uploadFileWithTimeout').mockImplementation(async (contents, destination) => {
      const path = remotePath(destination);
      if (interruptMarkerRewrite && destination.endsWith('/account')) {
        fs.writeFileSync(path, '');
        throw new Error('marker transfer interrupted');
      }
      fs.writeFileSync(path, contents);
    });
    vi.spyOn(SSHConnection.prototype, 'runCommandWithTimeout').mockImplementation(async function (
      this: SSHConnection,
      command,
    ) {
      expect(this.host).toBe(serverIp);
      expect(this.port).toBe(serverPort);
      if (command.startsWith('sudo -n systemctl show argon-security-updates.service'))
        return ['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4];
      if (command.includes('/tmp/installer.lock')) return ['', 0];
      if (command.includes('docker ps --filter label=com.docker.compose.project=')) return ['', 0];
      if (failEnvSetup && command.includes(`cp ${DEPLOY_ENV_FILE} .env`)) return ['disk full', 1];
      if (command.startsWith('df -Pk')) return ['200000000', 0];
      if (command.includes('sha256sum')) {
        const digest = createHash('sha256')
          .update(fs.readFileSync(Path.join(hostDir, 'server-test.tar.gz')))
          .digest('hex');
        return [`${digest}  server-test.tar.gz`, 0];
      }
      let shellCommand = remotePath(command.replaceAll('sudo ', ''));
      shellCommand = shellCommand.replaceAll('$HOME', '$PROVISIONING_TEST_ROOT');
      if (shellCommand.includes('nohup ')) shellCommand = shellCommand.replace(/&$/, '');
      const result = spawnSync('/bin/bash', ['-c', shellCommand], {
        env: { ...process.env, PROVISIONING_TEST_ROOT: hostDir },
        encoding: 'utf8',
      });
      return [result.stdout + result.stderr, result.status ?? 1];
    });
    const serverAdd: IConfigServerAdd = isLocal
      ? { localComputer: {} }
      : { customServer: { ipAddress: serverIp, sshUser: 'root', port: serverPort } };
    let panelState: Record<string, any> | undefined;
    let replacementState: Record<string, any> | undefined;

    try {
      await expect(
        servers.prepareServerReplacement({
          customServer: { ipAddress: primaryIp, port: primaryPort, sshUser: 'root' },
        }),
      ).rejects.toThrow('Choose a different server');
      await expect(servers.prepareServerReplacement(serverAdd)).rejects.toThrow('transfer interrupted');
      expect(fs.readFileSync(Path.join(hostDir, 'account'), 'utf8')).toBe(walletKeys.miningBotAddress);

      // An existing keyed installation may already have a successful launch in its logs.
      fs.mkdirSync(Path.join(hostDir, 'config'), { recursive: true });
      fs.mkdirSync(Path.join(hostDir, 'logs'), { recursive: true });
      const miningWallet = Path.join(hostDir, 'config/walletMiningBot.json');
      const finishedMarker = Path.join(hostDir, 'logs/step-MiningLaunch.Finished');
      fs.writeFileSync(miningWallet, 'synthetic existing wallet');
      fs.writeFileSync(finishedMarker, 'previous installation');
      await expect(servers.prepareServerReplacement(serverAdd)).rejects.toThrow('requires an unused server');
      expect(fs.readFileSync(miningWallet, 'utf8')).toBe('synthetic existing wallet');

      config = new Config(Promise.resolve(db));
      await config.load();
      expect(config.serverDetails.sshHostKey).toBe('synthetic-primary-key');
      const savedReplacement = config.servers.records.find(server => server.id === config.serverReplacement!.serverId);
      expect(savedReplacement?.details?.sshHostKey).toBe('synthetic-replacement-key');
      servers = new Servers(
        config,
        walletKeys,
        new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
      );
      servers.installer.isLoadedPromise = Promise.resolve();
      vi.spyOn(servers.installer as any, 'getLocalShasum').mockResolvedValue(sha);
      await servers.refreshServerReplacement();
      expect(config.serverReplacement?.phase).toBe('preparing');
      expect(config.serverDetails).toEqual(active);
      await expect(servers.makeServerActive(config.serverReplacement!.serverId)).rejects.toThrow(
        'Finish the current server operation first',
      );
      fs.unlinkSync(miningWallet);

      failTransfer = false;
      interruptMarkerRewrite = true;
      await expect(servers.prepareServerReplacement(serverAdd)).rejects.toThrow(
        'Could not prepare server configuration',
      );
      expect(fs.existsSync(Path.join(hostDir, 'data/argon/bot.sqlite'))).toBe(false);
      failEnvSetup = false;
      fs.writeFileSync(Path.join(hostDir, 'logs/step-UbuntuCheck.Finished'), 'completed OS check');
      fs.writeFileSync(Path.join(hostDir, 'logs/step-BitcoinInstall.Started'), 'interrupted Bitcoin install');
      fs.writeFileSync(Path.join(hostDir, 'logs/step-BitcoinInstall.Failed'), 'previous failure');
      fs.writeFileSync(Path.join(hostDir, 'logs/step-ArgonInstall.Started'), 'interrupted Argon install');
      config = reactive(config) as Config;
      servers = new Servers(
        config,
        walletKeys,
        new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
      );
      servers.installer.isLoadedPromise = Promise.resolve();
      vi.spyOn(servers.installer as any, 'getLocalShasum').mockResolvedValue(sha);
      vi.spyOn(configStore, 'getConfig').mockReturnValue(config as ReturnType<typeof configStore.getConfig>);
      vi.spyOn(startupStore, 'getServers').mockReturnValue(servers);
      vi.spyOn(startupStore, 'getInstaller').mockReturnValue(servers.installer);
      vi.spyOn(startupStore, 'getServerMaintenance').mockReturnValue(servers.maintenance);

      const panel = createVNode(ServerConnectPanel);
      const replacement = createVNode(ReplaceServerOverlay);
      await renderToString(panel);
      await renderToString(replacement);
      panelState = (panel.component as any).setupState;
      replacementState = (replacement.component as any).setupState;
      // Only the validated connection input is supplied; the real UI handoff and provisioner run below.
      panelState!.customServerRef = { connect: async () => serverAdd.customServer };
      panelState!.localComputerRef = { connect: async () => ({}) };
      basicEmitter.emit('openServerConnectPanel', 'replacement');
      if (isLocal) expect(panelState!.selectedTab).toBe('localComputer');
      await (panelState!.connect as () => Promise<void>)();
      const afterSelection = new Config(Promise.resolve(db));
      await afterSelection.load();
      expect(afterSelection.serverAdd).toEqual(activeServerAdd);
      expect(afterSelection.serverDetails).toEqual(active);
      expect(afterSelection.servers.activeId).toBe(activeId);
      await vi.waitFor(() => expect(replacementState!.busy).toBe(false));
      const bitcoinFailure = Path.join(hostDir, 'logs/step-BitcoinInstall.Failed');
      expect(fs.existsSync(bitcoinFailure) ? fs.readFileSync(bitcoinFailure, 'utf8') : '').not.toContain(
        '.Started already exists',
      );
      expect(config.serverReplacement?.phase).toBe('installing');
      expect(fs.readFileSync(Path.join(hostDir, 'logs/step-UbuntuCheck.Finished'), 'utf8')).toBe('completed OS check');
      expect(fs.readFileSync(Path.join(hostDir, 'logs/step-BitcoinInstall.Finished'), 'utf8')).toContain('FINISHED');
      expect(fs.existsSync(Path.join(hostDir, 'logs/step-BitcoinInstall.Failed'))).toBe(false);
      expect(fs.readFileSync(Path.join(hostDir, 'logs/step-ArgonInstall.Finished'), 'utf8')).toContain('FINISHED');
      await vi.waitFor(() => expect(replacementState!.error).toContain('server installer stopped before finishing'));
      expect(fs.existsSync(finishedMarker)).toBe(false);
      await expect(servers.refreshServerReplacement()).rejects.toThrow('installer stopped before finishing');
      const details = config.servers.records.find(server => server.id === config.serverReplacement!.serverId)!.details!;
      expect(fs.readFileSync(Path.join(hostDir, 'account'), 'utf8')).toBe(walletKeys.miningBotAddress);
      expect(details).toMatchObject({
        ipAddress: serverIp,
        sshPort: serverPort,
        sshUser: isLocal ? 'argon' : 'root',
        type: serverType,
        workDir: isLocal ? '/app' : '~',
      });
      if (isLocal) expect(details.localVmId).toBe(config.serverReplacement!.serverId);
      expect(fs.readFileSync(Path.join(hostDir, 'server', DEPLOY_ENV_FILE), 'utf8')).toBe(
        'ROOT=..\nARGON_CHAIN=testnet\n',
      );
      expect(fs.readFileSync(Path.join(hostDir, 'server/.env'), 'utf8')).toContain('ARGON_VALIDATOR_FLAG=\n');
      expect(fs.readdirSync(Path.join(hostDir, 'config')).sort()).toEqual(['.env.security', '.env.state']);
      expect(fs.readFileSync(Path.join(hostDir, 'config/.env.security'), 'utf8')).toBe('');
      const publicEnv = fs.readFileSync(Path.join(hostDir, 'config/.env.state'), 'utf8');
      expect(publicEnv).toContain('BOT_WATCH_ONLY=true\n');
      expect(publicEnv).toContain(`MINING_FUNDING_ACCOUNT_ID=${walletKeys.miningBotAddress}`);
      expect(publicEnv).toContain(
        `MINING_BID_PROXY_ACCOUNT_ID=${(await walletKeys.getMiningBidProxySigner()).address}`,
      );
      expect(publicEnv).not.toMatch(/SECRET|RESTORE_KEY/);
      const restored = new Storage(Path.join(hostDir, 'data/argon'));
      expect(restored.getBotState().lastProcessedBlockNumber).toBe(60);
      expect((await new MiningActivities(restored).snapshot()).bid).toMatchObject({
        frameId: 11,
        status: 'pending',
        transactions: [{ hash: 'synthetic-replacement-bid', submissionStatus: 'unknown', checkedThroughBlock: 59 }],
      });
      expect(fs.existsSync(Path.join(hostDir, 'data/argon/mining-activities.json'))).toBe(false);
      restored.close();

      const recordId = config.serverReplacement!.serverId;
      for (const step of Object.values(InstallStepKey)) {
        fs.writeFileSync(Path.join(hostDir, `logs/step-${step}.Finished`), 'finished');
      }
      (replacementState!.close as () => void)();
      basicEmitter.emit('openReplaceServerOverlay');
      await vi.waitFor(() => expect(config.serverReplacement?.phase).toBe('ready'));
      expect(replacementState!.error).toBe('');
      expect(config.serverReplacement).toEqual({
        fromServerId: config.servers.activeId,
        serverId: recordId,
        phase: 'ready',
      });
      expect(config.servers.records.find(server => server.id === recordId)?.details).toEqual(details);

      const reloaded = new Config(Promise.resolve(db));
      await reloaded.load();
      expect(reloaded.serverDetails).toEqual(active);
      expect(reloaded.servers.records.find(server => server.id === 'other-host')?.details).toEqual(otherHost);
      expect(reloaded.serverReplacement).toEqual(config.serverReplacement);

      await expect(servers.prepareServerReplacement(serverAdd)).rejects.toThrow('Activate the prepared server');
    } finally {
      if (panelState) basicEmitter.off('openServerConnectPanel', panelState.open);
      if (replacementState) basicEmitter.off('openReplaceServerOverlay', replacementState.open);
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
      await db.close();
      resetInstaller();
    }
  },
);
