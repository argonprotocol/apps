import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFile, execFileSync, fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as Path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { ServerAdmin } from '../lib/ServerAdmin.ts';
import { LocalMachine } from '../lib/LocalMachine.ts';
import { InstallStepKey, ServerType } from '../interfaces/IConfig.ts';
import { DEPLOY_ENV_FILE, INSTANCE_NAME, NETWORK_NAME } from '../lib/Env.ts';
import * as Env from '../lib/Env.ts';
import Installer, { resetInstaller } from '../lib/Installer.ts';
import * as tauriApi from '../lib/tauriApi.ts';
import { Servers } from '../lib/Servers.ts';
import { ServerApiClient } from '../lib/ServerApiClient.ts';
import { ServerAuthClient } from '../lib/ServerAuthClient.ts';
import { Config } from '../lib/Config.ts';
import { SSH } from '../lib/SSH.ts';
import { SSHConnection } from '../lib/SSHConnection.ts';
import { createTestDb } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';
import { Storage } from '../../bot/src/Storage.ts';
import { MiningMachine } from '../lib/MiningMachine.ts';
import { BotActivityType, JsonExt } from '@argonprotocol/apps-core';

vi.mock('@tauri-apps/api/path', () => ({
  appConfigDir: async () => Path.join(root, 'desktop'),
  tempDir: async () => tmpdir(),
  join: async (...parts: string[]) => Path.join(...parts),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: async (path: string) => fs.existsSync(path),
  readDir: async (path: string) =>
    (await fs.promises.readdir(path, { withFileTypes: true })).map(entry => ({
      name: entry.name,
      isFile: entry.isFile(),
      isDirectory: entry.isDirectory(),
      isSymlink: entry.isSymbolicLink(),
    })),
  rename: async (oldPath: string, newPath: string) => fs.promises.rename(oldPath, newPath),
  mkdir: async (path: string, options: { recursive: boolean }) => {
    await fs.promises.mkdir(path, options);
  },
  stat: async (path: string) => await fs.promises.stat(path),
  remove: async (path: string) => await fs.promises.rm(path),
}));

const gnuTar = ['/opt/homebrew/bin/gtar', '/usr/local/bin/gtar'].find(path => fs.existsSync(path));
const scriptTest = it.skipIf(process.platform === 'win32' || (process.platform === 'darwin' && !gnuTar));

let root: string;
let dataDir: string;
let localBackupDir: string;
let script: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = fs.mkdtempSync(Path.join(tmpdir(), 'argon-backup-'));
  dataDir = Path.join(root, 'data/argon');
  localBackupDir = Path.join(root, 'desktop/server-backups', NETWORK_NAME, INSTANCE_NAME);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(Path.join(root, 'server/scripts'), { recursive: true });
  script = Path.join(root, 'server/scripts/server_backup.sh');
  fs.copyFileSync('server/scripts/server_backup.sh', script);
  fs.copyFileSync('server/scripts/server_rollback.sh', Path.join(root, 'server/scripts/server_rollback.sh'));
  fs.copyFileSync('server/scripts/wipe_server.sh', Path.join(root, 'server/scripts/wipe_server.sh'));

  const bin = Path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(Path.join(bin, 'pkill'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(Path.join(bin, 'sudo'), '#!/bin/sh\nif [ "$1" = -n ]; then shift; fi\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(
    Path.join(bin, 'systemctl'),
    `#!/bin/bash
echo "$*" >> "$BACKUP_TEST_ROOT/systemctl.log"
case "$1" in
  show)
    if test -f "$BACKUP_TEST_ROOT/security-update-running"; then
      printf 'LoadState=loaded\\nActiveState=active\\nSubState=running\\n'
    else
      printf 'LoadState=not-found\\nActiveState=inactive\\nSubState=dead\\n'; exit 4
    fi ;;
  cat) test -f "$BACKUP_TEST_ROOT/maintenance-enabled" ;;
  disable) rm "$BACKUP_TEST_ROOT/maintenance-enabled" ;;
esac
`,
    { mode: 0o755 },
  );
  if (process.platform === 'darwin' && gnuTar) fs.symlinkSync(gnuTar, Path.join(bin, 'tar'));
  if (process.platform === 'darwin') {
    const sqlite = ['/opt/homebrew/opt/sqlite/bin/sqlite3', '/usr/local/opt/sqlite/bin/sqlite3'].find(path =>
      fs.existsSync(path),
    );
    if (sqlite) fs.symlinkSync(sqlite, Path.join(bin, 'sqlite3'));
  }
  fs.writeFileSync(
    Path.join(bin, 'docker'),
    `#!/bin/bash
echo "$*" >> "$BACKUP_TEST_ROOT/docker.log"
case "$*" in
  'compose --profile=all build bot router nginx gateway-certbot bitcoin-node')
    exit "\${BACKUP_TEST_BUILD_EXIT_CODE:-0}" ;;
  'compose --profile=all config --images argon-miner') echo 'synthetic-argon:pinned' ;;
  'compose --profile=all stop') echo '' > "$BACKUP_TEST_ROOT/running" ;;
  'compose --profile=all up --force-recreate --no-deps --no-build --pull never --wait --wait-timeout 300 '*)
    while [[ "$1" != --wait-timeout ]]; do shift; done
    shift 2
    printf '%s\\n' "$@" > "$BACKUP_TEST_ROOT/running" ;;
  'compose exec -T bot curl -fsS --max-time 5 http://127.0.0.1:8080/is-ready')
    if [[ -f "$BACKUP_TEST_ROOT/bot-not-ready" ]]; then
      rm "$BACKUP_TEST_ROOT/bot-not-ready"
      echo false >> "$BACKUP_TEST_ROOT/readiness-results"
      echo false
    else
      echo true >> "$BACKUP_TEST_ROOT/readiness-results"
      echo true
    fi ;;
  'compose port nginx 443') echo '0.0.0.0:5443' ;;
  'compose --profile=all ps --status running --services') cat "$BACKUP_TEST_ROOT/running" ;;
  'ps --filter label=com.docker.compose.project='*)
    if grep -qx bot "$BACKUP_TEST_ROOT/running"; then echo abcdef123456; fi ;;
  'stop abcdef123456')
    if [[ "$BACKUP_TEST_STOP_FAIL" == true ]]; then echo 'Docker stop failed' >&2; exit 1; fi
    sed -i.bak '/^bot$/d' "$BACKUP_TEST_ROOT/running" ;;

  'compose --profile=all down --rmi all --volumes') echo '' > "$BACKUP_TEST_ROOT/running" ;;
  'compose stop router argon-miner')
    sed -i.bak '/^router$/d; /^argon-miner$/d' "$BACKUP_TEST_ROOT/running"
    ;;
  'compose up -d --no-deps router argon-miner bot') printf 'bot\nrouter\nargon-miner\n' > "$BACKUP_TEST_ROOT/running" ;;
  'compose stop router') sed -i.bak '/^router$/d' "$BACKUP_TEST_ROOT/running" ;;
  'compose --profile=all ps --status running -q bot') if grep -qx bot "$BACKUP_TEST_ROOT/running"; then echo bot-container; fi ;;
  'compose stop bot') sed -i.bak '/^bot$/d' "$BACKUP_TEST_ROOT/running" ;;
  'compose start bot')
    if ! grep -qx bot "$BACKUP_TEST_ROOT/running"; then echo bot >> "$BACKUP_TEST_ROOT/running"; fi
    exit "\${BACKUP_TEST_RESTART_EXIT_CODE:-0}" ;;
  'compose up router -d --build'|'compose up -d --no-deps router') echo router >> "$BACKUP_TEST_ROOT/running" ;;
  'compose ps -aq bot') echo bot-container ;;
  'inspect -f {{.State.ExitCode}} bot-container') echo "\${BACKUP_TEST_BOT_EXIT_CODE:-0}" ;;
  'inspect -f {{.State.Running}} bot-container')
    if grep -qx bot "$BACKUP_TEST_ROOT/running"; then echo true; else echo false; fi ;;
  'inspect -f {{.State.StartedAt}} bot-container') echo '2026-01-01T00:00:00Z' ;;
  'logs --since '*)
    if [[ -f "$BACKUP_TEST_ROOT/bot.log" ]]; then cat "$BACKUP_TEST_ROOT/bot.log"
    else echo 'STORAGE SHUTDOWN COMPLETE'; fi ;;
  'compose exec -T bot node -e '*)
    if [[ -n "$BACKUP_TEST_BOT_PID" ]]; then shift 4; exec "$@"
    else echo connected; fi ;;
  'compose up -d --no-deps bot') echo bot >> "$BACKUP_TEST_ROOT/running"; exit "\${BACKUP_TEST_RESTART_EXIT_CODE:-0}" ;;
  'compose stop -t 120 bot')
    if [[ "$BACKUP_TEST_STOP_FAIL" == true ]]; then echo 'Docker stop failed' >&2; exit 1; fi
    if [[ "$BACKUP_TEST_BOT_STILL_RUNNING" == true ]]; then exit 0; fi
    sed -i.bak '/^bot$/d' "$BACKUP_TEST_ROOT/running"
    if [[ -n "$BACKUP_TEST_BOT_PID" ]]; then
      kill -TERM "$BACKUP_TEST_BOT_PID"
      while kill -0 "$BACKUP_TEST_BOT_PID" 2>/dev/null; do sleep 0.05; done
    fi
    ;;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(Path.join(root, 'running'), 'bot\nrouter\n');
  fs.writeFileSync(Path.join(root, 'docker.log'), '');
  env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, BACKUP_TEST_ROOT: root };
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function backup(...args: string[]): string {
  return execFileSync('/bin/bash', [script, ...args], { env, encoding: 'utf8' });
}

scriptTest('creates and downloads a live server backup without opting into maintenance, and allows retry', async () => {
  const db = new DatabaseSync(Path.join(dataDir, 'bot.sqlite'));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE Earnings (amount TEXT); INSERT INTO Earnings VALUES ('123')");
  fs.writeFileSync(Path.join(root, 'server/SHASUM256'), `${'a'.repeat(64)}  server-2.8.0.tar.gz`);
  fs.mkdirSync(Path.join(root, 'config'));
  fs.writeFileSync(Path.join(root, 'config/walletMiningBot.json'), 'private signing key');
  fs.writeFileSync(Path.join(dataDir, 'p2p.key'), 'private node key');
  fs.mkdirSync(Path.join(dataDir, 'chains'));
  fs.writeFileSync(Path.join(dataDir, 'chains/block'), 'chain cache');

  const desktopDb = await createTestDb();
  const config = new Config(Promise.resolve(desktopDb));
  await config.load();
  config.serverDetails = { ipAddress: '203.0.113.10', sshUser: 'ubuntu', type: ServerType.CustomServer, workDir: root };
  const { walletKeys } = createTestWallet('//Alice');
  const servers = new Servers(
    config,
    walletKeys,
    new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
  );
  servers.installer.isLoadedPromise = Promise.resolve();
  const connection = new SSHConnection(config.serverDetails, walletKeys);
  vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(connection);
  vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async command => {
    const result = spawnSync('/bin/bash', ['-c', command], { env, encoding: 'utf8' });
    return [result.stdout + result.stderr, result.status ?? 1];
  });
  const download = vi
    .spyOn(connection, 'downloadFileWithTimeout')
    .mockImplementationOnce(async (_remote, destination) => {
      fs.writeFileSync(destination, 'partial transfer');
      throw new Error('Download interrupted');
    })
    .mockImplementation(async (remote, destination) => {
      expect(servers.isRunning).toBe(true);
      fs.copyFileSync(remote, destination);
      // The directory is also read by the Backup page while this transfer is in progress.
      expect(await ServerAdmin.listBackups()).toEqual([]);
    });

  try {
    expect(await ServerAdmin.listBackups()).toEqual([]);
    await expect(servers.createBackup()).rejects.toThrow('Download interrupted');
    expect(servers.isRunning).toBe(false);
    expect(fs.readdirSync(localBackupDir)).toEqual([]);

    const archive = (await servers.createBackup())!;
    expect(servers.isRunning).toBe(false);
    expect(archive).toContain(localBackupDir);
    expect(Path.basename(archive)).toMatch(/^argon-server-databases-2\.8\.0-/);
    expect(await ServerAdmin.listBackups()).toEqual([archive]);
    const older = Path.join(localBackupDir, 'argon-server-databases-2.7.0-20200101T120000Z-test.tar.gz');
    fs.copyFileSync(archive, older);
    fs.utimesSync(older, new Date('2020-01-01'), new Date('2020-01-01'));
    expect(await ServerAdmin.listBackups()).toEqual([archive, older]);
    download.mockImplementationOnce(async (_remote, destination) => {
      fs.writeFileSync(destination, 'partial transfer');
      throw new Error('Download interrupted');
    });
    await expect(servers.createBackup()).rejects.toThrow('Download interrupted');
    expect(await ServerAdmin.listBackups()).toEqual([archive, older]);
    expect(fs.readdirSync(localBackupDir).every(name => name.endsWith('.tar.gz'))).toBe(true);
    const log = fs.readFileSync(Path.join(root, 'backups/backup.log'), 'utf8');
    expect(log).toContain('Backup ready:');
    expect(log).toContain('Starting backup action: create');
    expect(log).toContain('Finished backup action: create (exit 0)');
    const extracted = Path.join(root, 'extracted');
    fs.mkdirSync(extracted);
    execFileSync('tar', ['-xzf', archive, '-C', extracted], { env });
    expect(execFileSync('tar', ['-tzf', archive], { env, encoding: 'utf8' }).trim().split('\n')).toEqual([
      'data/',
      'data/argon/',
      'data/argon/bot.sqlite',
    ]);

    db.exec("INSERT INTO Earnings VALUES ('456')");
    const snapshot = new DatabaseSync(Path.join(extracted, 'data/argon/bot.sqlite'));
    expect(snapshot.prepare('SELECT amount FROM Earnings').all()).toEqual([{ amount: '123' }]);
    expect(snapshot.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    snapshot.close();
    expect(fs.readFileSync(Path.join(root, 'docker.log'), 'utf8')).not.toContain('compose stop');

    db.close();
    fs.unlinkSync(Path.join(dataDir, 'bot.sqlite'));
    await expect(servers.createBackup()).resolves.toBeUndefined();
    expect(servers.isRunning).toBe(false);
  } finally {
    if (db.isOpen) db.close();
    resetInstaller();
    vi.restoreAllMocks();
    await desktopDb.close();
  }
});

scriptTest(
  'prepares a replacement from readable files when the source installation is broken, and retries an empty copy',
  async () => {
    fs.rmSync(Path.join(root, 'server'), { recursive: true });
    fs.writeFileSync(Path.join(dataDir, 'bot.sqlite'), 'damaged database');
    fs.mkdirSync(Path.join(dataDir, 'router'));
    fs.writeFileSync(Path.join(dataDir, 'router/router.sqlite'), 'damaged database');
    const candidate = Path.join(root, 'candidate');
    fs.mkdirSync(Path.join(candidate, 'server/scripts'), { recursive: true });
    fs.mkdirSync(Path.join(candidate, 'data/argon'), { recursive: true });
    fs.copyFileSync('server/scripts/server_backup.sh', Path.join(candidate, 'server/scripts/server_backup.sh'));
    fs.writeFileSync(Path.join(candidate, 'running'), '');
    fs.writeFileSync(Path.join(candidate, 'docker.log'), '');

    const desktopDb = await createTestDb();
    const config = new Config(Promise.resolve(desktopDb));
    await config.load();
    config.serverDetails = {
      ipAddress: '203.0.113.10',
      sshUser: 'ubuntu',
      type: ServerType.CustomServer,
      workDir: root,
    };
    const activeId = config.servers.activeId;
    const { walletKeys } = createTestWallet('//Alice');
    fs.writeFileSync(Path.join(candidate, 'account'), walletKeys.miningBotAddress);
    const servers = new Servers(
      config,
      walletKeys,
      new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
    );
    servers.installer.isLoadedPromise = Promise.resolve();
    const details = { ...config.serverDetails, ipAddress: '203.0.113.20', workDir: candidate };
    vi.spyOn(MiningMachine, 'setup').mockResolvedValue(details);
    vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(new SSHConnection(config.serverDetails, walletKeys));
    vi.spyOn(SSHConnection.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(SSHConnection.prototype, 'close').mockResolvedValue(undefined);
    vi.spyOn(SSHConnection.prototype, 'runCommandWithTimeout').mockImplementation(async function (
      this: SSHConnection,
      command,
    ) {
      if (command.includes('/tmp/installer.lock')) return ['', 0];
      const hostRoot = this.host === details.ipAddress ? candidate : root;
      const result = spawnSync('/bin/bash', ['-c', command], {
        env: { ...env, BACKUP_TEST_ROOT: hostRoot },
        encoding: 'utf8',
        timeout: 30_000,
      });
      return [result.stdout + result.stderr, result.status ?? 1];
    });
    vi.spyOn(SSHConnection.prototype, 'downloadFileWithTimeout').mockImplementation(async (remote, local) => {
      fs.copyFileSync(remote, local);
    });
    vi.spyOn(SSHConnection.prototype, 'uploadLocalFileWithTimeout').mockImplementation(async (local, remote) => {
      fs.copyFileSync(local, remote);
    });
    // Stand in for external provisioning, but consume the archive through the real restore implementation.
    vi.spyOn(servers.installer, 'installForWatching').mockImplementation(async (connection, serverDetails, archive) => {
      await new ServerAdmin(connection, serverDetails).restoreBackup(archive);
    });
    const serverAdd = { customServer: { ipAddress: details.ipAddress, sshUser: 'ubuntu', port: 22 } };

    try {
      await expect(servers.prepareServerReplacement(serverAdd)).rejects.toThrow('No application files could be copied');
      expect(servers.isRunning).toBe(false);
      expect(config.servers.activeId).toBe(activeId);
      expect(config.serverReplacement?.phase).toBe('preparing');
      expect(await ServerAdmin.listBackups()).toEqual([]);
      const replacementId = config.serverReplacement!.serverId;

      fs.unlinkSync(Path.join(dataDir, 'bot.sqlite'));
      const database = new DatabaseSync(Path.join(dataDir, 'bot.sqlite'));
      database.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE Earnings (amount TEXT); INSERT INTO Earnings VALUES ('123')",
      );
      try {
        await servers.prepareServerReplacement(serverAdd);
      } finally {
        database.close();
      }
      expect(servers.isRunning).toBe(false);
      expect(config.servers.activeId).toBe(activeId);
      expect(config.serverReplacement).toMatchObject({ serverId: replacementId, phase: 'installing' });
      expect(servers.replacementCopyWarning).toContain('router/router.sqlite');
      const saved = new Config(Promise.resolve(desktopDb));
      await saved.load();
      expect(saved.serverReplacement).toEqual(config.serverReplacement);
      const restored = new DatabaseSync(Path.join(candidate, 'data/argon/bot.sqlite'));
      expect(restored.prepare('SELECT amount FROM Earnings').all()).toEqual([{ amount: '123' }]);
      restored.close();
      expect(fs.existsSync(Path.join(candidate, 'data/argon/router/router.sqlite'))).toBe(false);
      const [archive] = await ServerAdmin.listBackups();
      expect(execFileSync('tar', ['-tzf', archive], { env, encoding: 'utf8' })).not.toContain('router.sqlite');
      expect(fs.existsSync(Path.join(root, 'server'))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      resetInstaller();
      await desktopDb.close();
    }
  },
);

scriptTest('copies available JSON files without Compose and restarts only the bot it stopped', async () => {
  fs.writeFileSync(Path.join(dataDir, 'bot-state.json'), '{"lastProcessedBlockNumber":104}');
  const earnings = Path.join(dataDir, 'bot-earnings');
  fs.mkdirSync(earnings);
  fs.writeFileSync(Path.join(earnings, 'frame-1.json'), '{"frameId":1}');
  fs.writeFileSync(Path.join(earnings, 'interrupted.json'), '{"frameId":2}');
  fs.symlinkSync(Path.join(root, 'private-key'), Path.join(earnings, 'unreadable.json'));
  fs.writeFileSync(Path.join(root, 'private-key'), 'do not copy');
  fs.writeFileSync(
    Path.join(root, 'bin/cp'),
    `#!/bin/bash
if [[ "$3" == */interrupted.json ]]; then
  echo 'partial copy' > "$4"
  exit 1
fi
exec /bin/cp "$@"
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    Path.join(root, 'bin/docker'),
    `#!/bin/bash
set -eu
echo "$*" >> "$BACKUP_TEST_ROOT/docker.log"
case "$*" in
  'ps --filter label=com.docker.compose.project.working_dir='*)
    if grep -qx bot "$BACKUP_TEST_ROOT/running"; then echo abcdef123456; fi ;;
  'stop -t 120 abcdef123456')
    sed -i.bak '/^bot$/d' "$BACKUP_TEST_ROOT/running"
    test "\${BACKUP_TEST_STOP_FAIL:-false}" != true ;;
  'inspect -f {{.State.Running}} abcdef123456')
    if grep -qx bot "$BACKUP_TEST_ROOT/running"; then echo true; else echo false; fi ;;
  'start abcdef123456') echo bot >> "$BACKUP_TEST_ROOT/running" ;;
  *) echo 'Compose configuration is broken' >&2; exit 1 ;;
esac
`,
  );
  const output = backup('create', '--best-effort', root);
  expect(output).toContain('Skipped backup file: bot-earnings/unreadable.json');
  expect(output).toContain('Skipped backup file: bot-earnings/interrupted.json');
  const archive = output.match(/^Backup ready: (.+)$/m)![1];
  const extracted = Path.join(root, 'copied');
  fs.mkdirSync(extracted);
  execFileSync('tar', ['-xzf', archive, '-C', extracted], { env });
  expect(fs.readFileSync(Path.join(extracted, 'data/argon/bot-state.json'), 'utf8')).toBe(
    '{"lastProcessedBlockNumber":104}',
  );
  expect(fs.readFileSync(Path.join(extracted, 'data/argon/bot-earnings/frame-1.json'), 'utf8')).toBe('{"frameId":1}');
  expect(fs.existsSync(Path.join(extracted, 'data/argon/bot-earnings/unreadable.json'))).toBe(false);
  expect(fs.existsSync(Path.join(extracted, 'data/argon/bot-earnings/interrupted.json'))).toBe(false);
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim().split('\n').sort()).toEqual(['bot', 'router']);
  const log = fs.readFileSync(Path.join(root, 'docker.log'), 'utf8');
  expect(log).toContain(`label=com.docker.compose.project.working_dir=${root}/server`);
  expect(log).toContain('stop -t 120 abcdef123456');
  expect(log).toContain('start abcdef123456');
  expect(log).not.toContain('compose ');

  const failedStop = spawnSync('/bin/bash', [script, 'create', '--best-effort', root], {
    env: { ...env, BACKUP_TEST_STOP_FAIL: 'true' },
    encoding: 'utf8',
  });
  expect(failedStop.status).toBe(1);
  expect(failedStop.stdout + failedStop.stderr).toContain('No application files could be copied');
  expect(failedStop.stdout).not.toContain('Backup ready:');
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim().split('\n').sort()).toEqual(['bot', 'router']);
});

scriptTest('downloads a versioned recovery copy before replacing server files', async () => {
  const sourceRelease = '1'.repeat(64) + '  server-2.4.0.tar.gz\n';
  fs.writeFileSync(Path.join(root, 'server/SHASUM256'), sourceRelease);
  fs.writeFileSync(Path.join(root, 'server/application.txt'), 'old release');
  fs.rmSync(script); // Exercise an installed release that did not yet include the backup utility.
  const composeEnv = 'COMPOSE_PROJECT_NAME=existing-project\n';
  fs.writeFileSync(Path.join(root, 'server/.env'), composeEnv);
  fs.writeFileSync(Path.join(dataDir, 'bot-state.json'), JSON.stringify({ lastProcessedBlockNumber: 123 }));
  const router = new DatabaseSync(Path.join(dataDir, 'router.sqlite'));
  router.exec("CREATE TABLE Sessions (id TEXT); INSERT INTO Sessions VALUES ('saved-session')");
  router.close();

  const sqlite = fs.realpathSync(
    execFileSync('/bin/bash', ['-c', 'command -v sqlite3'], { env, encoding: 'utf8' }).trim(),
  );
  const hostBin = Path.join(root, 'host-bin');
  fs.mkdirSync(hostBin);
  for (const command of [
    'bash',
    'basename',
    'cat',
    'chown',
    'cp',
    'date',
    'dirname',
    'docker',
    'env',
    'find',
    'flock',
    'grep',
    'gzip',
    'id',
    'ln',
    'mkdir',
    'mktemp',
    'mv',
    'rm',
    'sed',
    'sha256sum',
    'sleep',
    'sudo',
    'systemctl',
    'tar',
    'tee',
    'touch',
    'wc',
  ]) {
    const binary = execFileSync('/bin/bash', ['-c', 'command -v "$1"', '--', command], {
      env,
      encoding: 'utf8',
    }).trim();
    fs.symlinkSync(binary, Path.join(hostBin, command));
  }
  fs.writeFileSync(
    Path.join(hostBin, 'apt-get'),
    `#!/bin/bash
if [[ -e "$(dirname "$0")/sqlite3" ]]; then echo 'Unexpected package operation with SQLite installed' >&2; exit 38; fi
if [[ -f "$BACKUP_TEST_ROOT/package-install-fails" ]]; then echo 'package service unavailable' >&2; exit 37; fi
if [[ "$1" == install ]]; then ln -s "$BACKUP_TEST_SQLITE" "$(dirname "$0")/sqlite3"; fi
`,
    { mode: 0o755 },
  );
  env.PATH = hostBin;
  env.BACKUP_TEST_SQLITE = sqlite;

  const bundleDir = Path.join(root, 'bundle');
  fs.mkdirSync(Path.join(bundleDir, 'scripts'), { recursive: true });
  fs.copyFileSync('server/scripts/server_backup.sh', Path.join(bundleDir, 'scripts/server_backup.sh'));
  fs.writeFileSync(Path.join(bundleDir, 'application.txt'), 'new release');
  const bundle = Path.join(root, 'bundle.tar.gz');
  await tar.create({ gzip: true, file: bundle, cwd: bundleDir }, ['']);
  const uploadedRelease = createHash('sha256').update(fs.readFileSync(bundle)).digest('hex') + '  server-2.5.0.tar.gz';
  vi.spyOn(tauriApi, 'invokeWithTimeout').mockResolvedValue(uploadedRelease);

  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverDetails = { ipAddress: '203.0.113.20', sshUser: 'root', type: ServerType.CustomServer, workDir: root };
  const { walletKeys } = createTestWallet('//Alice');
  const installer = new Installer(config, walletKeys);
  const connection = new SSHConnection(config.serverDetails, walletKeys);
  vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async command => {
    const result = spawnSync('/bin/bash', ['-c', command], { env, encoding: 'utf8' });
    return [result.stdout + result.stderr, result.status ?? 1];
  });
  let disconnectBeforeChecksum = true;
  vi.spyOn(connection, 'uploadFileWithTimeout').mockImplementation(async (value, destination) => {
    if (value === uploadedRelease && disconnectBeforeChecksum) {
      disconnectBeforeChecksum = false;
      throw new Error('Disconnected before recording the new release');
    }
    fs.writeFileSync(destination, value);
  });
  const upload = vi
    .spyOn(connection, 'uploadEmbeddedFileWithTimeout')
    .mockRejectedValueOnce(new Error('Upload interrupted'));
  let failDownload = true;
  let truncateDownload = false;
  vi.spyOn(connection, 'downloadFileWithTimeout').mockImplementation(async (remote, destination) => {
    expect(fs.readFileSync(Path.join(root, 'server/SHASUM256'), 'utf8')).toBe(sourceRelease);
    if (failDownload) throw new Error('Download interrupted');
    if (truncateDownload) fs.writeFileSync(destination, fs.readFileSync(remote).subarray(0, 10));
    else fs.copyFileSync(remote, destination);
  });
  try {
    fs.writeFileSync(Path.join(root, 'security-update-running'), 'native updater is running');
    // @ts-expect-error - exercise the real deployment boundary before any transfer or bot shutdown.
    await expect(installer.uploadCoreFiles(undefined, connection)).rejects.toThrow('security updates');
    expect(fs.readFileSync(Path.join(root, 'server/SHASUM256'), 'utf8')).toBe(sourceRelease);
    expect(fs.readFileSync(Path.join(root, 'server/application.txt'), 'utf8')).toBe('old release');
    expect(upload).not.toHaveBeenCalled();
    fs.unlinkSync(Path.join(root, 'security-update-running'));
    // @ts-expect-error - exercise real deployment across the external SSH/resource boundary.
    await expect(installer.uploadCoreFiles(undefined, connection)).rejects.toThrow('Upload interrupted');
    expect(fs.readFileSync(Path.join(root, 'server/SHASUM256'), 'utf8')).toBe(sourceRelease);
    upload.mockImplementation(async (_resource, destination) => {
      fs.copyFileSync(bundle, destination);
    });
    fs.writeFileSync(Path.join(root, 'package-install-fails'), 'prerequisite installation is unavailable');
    // @ts-expect-error - a prerequisite failure must preserve the deployed app and running bot.
    await expect(installer.uploadCoreFiles(undefined, connection)).rejects.toThrow('prepare SQLite');
    expect(fs.readFileSync(Path.join(root, 'server/application.txt'), 'utf8')).toBe('old release');
    expect(fs.readFileSync(Path.join(root, 'server/SHASUM256'), 'utf8')).toBe(sourceRelease);
    expect(fs.readFileSync(Path.join(root, 'running'), 'utf8')).toContain('bot');
    expect(fs.existsSync(localBackupDir)).toBe(false);
    fs.unlinkSync(Path.join(root, 'package-install-fails'));
    // @ts-expect-error - interrupted transfer must leave the installed release untouched.
    await expect(installer.uploadCoreFiles(undefined, connection)).rejects.toThrow('Download interrupted');
    expect(fs.readdirSync(localBackupDir)).toEqual([]);
    expect(fs.readFileSync(Path.join(root, 'server/application.txt'), 'utf8')).toBe('old release');

    failDownload = false;
    truncateDownload = true;
    // @ts-expect-error - an incomplete recovery copy must not permit replacement either.
    await expect(installer.uploadCoreFiles(undefined, connection)).rejects.toThrow('Backup download is incomplete');
    expect(fs.readdirSync(localBackupDir)).toEqual([]);
    expect(fs.readFileSync(Path.join(root, 'server/SHASUM256'), 'utf8')).toBe(sourceRelease);

    truncateDownload = false;
    env.BACKUP_TEST_STOP_FAIL = 'true';
    // @ts-expect-error - the old bot must stop before installing rules for the new policy.
    await expect(installer.uploadCoreFiles(undefined, connection)).rejects.toThrow('Docker stop failed');
    expect(fs.readFileSync(Path.join(root, 'server/application.txt'), 'utf8')).toBe('old release');
    expect(fs.readFileSync(Path.join(root, 'server/SHASUM256'), 'utf8')).toBe(sourceRelease);
    expect(fs.readFileSync(Path.join(root, 'running'), 'utf8')).toContain('bot');
    delete env.BACKUP_TEST_STOP_FAIL;

    // Deployment can follow a cold backup while the released JSON bot remains stopped.
    fs.writeFileSync(Path.join(root, 'bot.log'), 'SHUTTING DOWN BOT\n');
    const coldBackup = execFileSync('/bin/bash', [script, 'create', '--cold'], {
      env: { ...env, BACKUP_KEEP_BOT_STOPPED: 'true' },
      encoding: 'utf8',
    });
    expect(coldBackup).toContain('Backup ready:');
    expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim()).toBe('router');

    // @ts-expect-error - lose the connection after unpacking and before committing the release.
    await expect(installer.uploadCoreFiles(undefined, connection)).rejects.toThrow('Disconnected before recording');
    expect(fs.readFileSync(Path.join(root, 'server/.env'), 'utf8')).toBe(composeEnv);
    expect(fs.readFileSync(Path.join(root, 'server/SHASUM256'), 'utf8')).toBe(sourceRelease);

    // @ts-expect-error - retry against the same installed services after Desktop restarts.
    await new Installer(config, walletKeys).uploadCoreFiles(undefined, connection);
    expect(fs.readFileSync(Path.join(root, 'server/SHASUM256'), 'utf8')).toBe(uploadedRelease);
    expect(fs.readFileSync(Path.join(root, 'server/application.txt'), 'utf8')).toBe('new release');
    const [archive] = fs.readdirSync(localBackupDir);
    expect(archive).toMatch(/^argon-server-databases-2\.4\.0-/);
    const extracted = Path.join(root, 'downloaded');
    fs.mkdirSync(extracted);
    execFileSync('tar', ['-xzf', Path.join(localBackupDir, archive), '-C', extracted], { env });
    const restored = new Storage(Path.join(extracted, 'data/argon'));
    expect(restored.getBotState().lastProcessedBlockNumber).toBe(123);
    restored.close();
    const restoredRouter = new DatabaseSync(Path.join(extracted, 'data/argon/router.sqlite'));
    expect(restoredRouter.prepare('SELECT id FROM Sessions').all()).toEqual([{ id: 'saved-session' }]);
    restoredRouter.close();
  } finally {
    resetInstaller();
    vi.restoreAllMocks();
    await db.close();
  }
});

scriptTest.each(['online backup', 'replacement cutover'])('drains pending JSON writes during %s', async operation => {
  const log = fs.openSync(Path.join(root, 'bot.log'), 'w');
  const bot = fork('src-vue/__test__/helpers/jsonBotShutdown.ts', [dataDir], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', log, 'inherit', 'ipc'],
  });
  fs.closeSync(log);
  let output: string;
  try {
    const [port] = await once(bot, 'message');
    const processEnv = { ...env, PORT: String(port), BACKUP_TEST_BOT_PID: String(bot.pid) };
    if (operation === 'replacement cutover') {
      const details = {
        ipAddress: '127.0.0.1',
        type: ServerType.CustomServer,
        sshUser: 'root',
        workDir: root,
      };
      const connection = new SSHConnection(details, createTestWallet().walletKeys);
      vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async command => {
        if (command.startsWith('systemctl show argon-security-updates.service'))
          return ['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4];
        const { stdout } = await promisify(execFile)('/bin/bash', ['-c', command], { env: processEnv });
        return [stdout, 0];
      });
      await new ServerAdmin(connection, details).stopForReplacement();
    }
    const result = await promisify(execFile)('/bin/bash', [script, 'create'], { env: processEnv });
    output = result.stdout;
  } finally {
    bot.kill('SIGKILL');
  }
  const archive = output.match(/^Backup ready: (.+)$/m)![1];
  const contents = execFileSync('tar', ['-xOzf', archive, 'data/argon/bot-state.json'], { encoding: 'utf8' });
  expect(JSON.parse(contents)).toEqual({ lastProcessedBlockNumber: 104 });
  const commands = fs.readFileSync(Path.join(root, 'docker.log'), 'utf8');
  expect(commands).toContain('compose stop -t 120 bot');
  if (operation === 'replacement cutover') {
    expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim()).toBe('');
    return;
  }
  expect(commands).toContain('compose start bot');

  fs.writeFileSync(Path.join(root, 'bot.log'), '');
  expect(() => backup('create')).toThrow('did not finish writing');
  expect(fs.readdirSync(Path.join(root, 'backups')).filter(name => name.endsWith('.tar.gz'))).toHaveLength(1);
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8')).toContain('bot');
  fs.writeFileSync(Path.join(root, 'bot.log'), 'STORAGE SHUTDOWN COMPLETE\n');

  const failedRestart = spawnSync('/bin/bash', [script, 'create'], {
    env: { ...env, BACKUP_TEST_RESTART_EXIT_CODE: '7' },
    encoding: 'utf8',
  });
  expect(failedRestart.status).toBe(7);
  expect(fs.readFileSync(Path.join(root, 'backups/backup.log'), 'utf8')).toContain(
    'Finished backup action: create (exit 7)',
  );
});

scriptTest('prepares a cold rollback and restores saved JSON without rewinding chain data', async () => {
  const rollback = Path.join(root, 'server/scripts/server_rollback.sh');
  const sshHome = Path.join(root, 'ssh-home');
  const rootHome = Path.join(root, 'root-home');
  fs.mkdirSync(sshHome);
  fs.mkdirSync(rootHome);
  const operatorManifest = { version: 1, type: ServerType.CustomServer, workDir: root };
  const rootManifest = { version: 1, type: ServerType.CustomServer, workDir: '/root/root-server' };
  fs.writeFileSync(Path.join(sshHome, '.argon-server.json'), JSON.stringify(operatorManifest));
  fs.writeFileSync(Path.join(rootHome, '.argon-server.json'), JSON.stringify(rootManifest));
  fs.writeFileSync(
    Path.join(root, 'bin/getent'),
    `#!/bin/sh\nprintf '%s\\n' 'ubuntu:x:1000:1000::${sshHome}:/bin/bash'\n`,
    { mode: 0o755 },
  );
  const rollbackEnv = {
    ...env,
    HOME: rootHome,
    SUDO_USER: 'ubuntu',
    SUDO_UID: '1000',
    SUDO_GID: '1000',
    BACKUP_TEST_BOT_EXIT_CODE: '137',
  };
  const productionState = { lastProcessedBlockNumber: 123, oldestFrameIdToSync: 7 };
  const history = {
    activities: [{ id: 1, tick: 70, type: BotActivityType.Starting, data: {} }],
    preparedBidMaxima: {},
  };
  fs.mkdirSync(Path.join(dataDir, 'bot-history'));
  fs.writeFileSync(Path.join(dataDir, 'bot-state.json'), JSON.stringify(productionState));
  fs.writeFileSync(Path.join(dataDir, 'bot-history/frame-7.json'), JsonExt.stringify(history));
  const router = new DatabaseSync(Path.join(dataDir, 'router.sqlite'));
  router.exec("CREATE TABLE Sessions (id TEXT); INSERT INTO Sessions VALUES ('production-session')");
  router.close();

  fs.mkdirSync(Path.join(root, 'config/nginx-certs'), { recursive: true });
  fs.mkdirSync(Path.join(root, 'logs/.compose-hashes'), { recursive: true });
  fs.mkdirSync(Path.join(root, 'data/bitcoin/blocks'), { recursive: true });
  fs.mkdirSync(Path.join(dataDir, 'chains'), { recursive: true });
  fs.writeFileSync(Path.join(root, 'server/.env'), 'COMPOSE_PROJECT_NAME=synthetic-rollback\n');
  fs.writeFileSync(Path.join(root, 'server/SHASUM256'), `${'a'.repeat(64)}  server-2.9.2.tar.gz`);
  fs.writeFileSync(Path.join(root, 'server/release.txt'), 'production');
  fs.writeFileSync(Path.join(root, 'config/nginx-certs/privkey.pem'), 'synthetic-production-certificate-key');
  fs.writeFileSync(Path.join(root, 'config/walletMiningBot.json'), 'synthetic-production-wallet');
  fs.writeFileSync(Path.join(root, 'logs/step-MiningLaunch.Finished'), 'production-finished');
  fs.writeFileSync(Path.join(root, 'logs/.compose-hashes/bot.hash'), 'production-hash');
  fs.writeFileSync(Path.join(root, 'account'), 'synthetic-account');
  fs.writeFileSync(Path.join(root, 'data/bitcoin/blocks/marker'), 'bitcoin-at-123');
  fs.writeFileSync(Path.join(dataDir, 'chains/marker'), 'argon-at-123');
  fs.writeFileSync(Path.join(root, 'bot.log'), 'SHUTTING DOWN BOT\n');

  const failedStop = spawnSync('/bin/bash', [rollback, 'prepare'], {
    env: { ...rollbackEnv, BACKUP_TEST_STOP_FAIL: 'true' },
    encoding: 'utf8',
  });
  expect(failedStop.status).not.toBe(0);
  expect(failedStop.stdout + failedStop.stderr).toContain('Docker stop failed');
  expect(fs.readdirSync(Path.join(root, 'backups')).filter(name => name.startsWith('rollback-'))).toEqual([]);
  expect(fs.readdirSync(Path.join(root, 'backups')).filter(name => name.endsWith('.tar.gz'))).toEqual([]);
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim().split('\n').sort()).toEqual(['bot', 'router']);

  const stillRunning = spawnSync('/bin/bash', [rollback, 'prepare'], {
    env: { ...rollbackEnv, BACKUP_TEST_BOT_STILL_RUNNING: 'true' },
    encoding: 'utf8',
  });
  expect(stillRunning.status).not.toBe(0);
  expect(stillRunning.stdout + stillRunning.stderr).toContain('The bot is still running');
  expect(fs.readdirSync(Path.join(root, 'backups')).filter(name => name.startsWith('rollback-'))).toEqual([]);
  expect(fs.readdirSync(Path.join(root, 'backups')).filter(name => name.endsWith('.tar.gz'))).toEqual([]);
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim().split('\n').sort()).toEqual(['bot', 'router']);

  const output = execFileSync('/bin/bash', [rollback, 'prepare'], { env: rollbackEnv, encoding: 'utf8' });
  const snapshot = output.match(/^Rollback ready: (.+)$/m)![1];
  expect(fs.readFileSync(Path.join(snapshot, 'running-services'), 'utf8').trim().split('\n').sort()).toEqual([
    'bot',
    'router',
  ]);
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim().split('\n').sort()).toEqual(['bot', 'router']);
  expect(JSON.parse(fs.readFileSync(Path.join(snapshot, 'ssh-install-manifest.json'), 'utf8'))).toEqual(
    operatorManifest,
  );
  const restoreCommand = output.match(/^Restore command: (.+)$/m)![1];
  expect(restoreCommand).toContain('sudo -n bash');
  expect(fs.existsSync(Path.join(snapshot, 'data/bitcoin'))).toBe(false);
  expect(fs.existsSync(Path.join(snapshot, 'data/argon/chains'))).toBe(false);

  // The candidate imports JSON once, then advances SQLite and the Desktop JSON checkpoint independently of history.
  const candidate = new Storage(dataDir);
  candidate.updateBotState(state => {
    state.lastProcessedBlockNumber = 456;
    state.oldestFrameIdToSync = 8;
  });
  candidate.history.append(7, [{ id: 2, tick: 80, type: BotActivityType.Starting, data: {} }]);
  candidate.close();
  fs.mkdirSync(Path.join(dataDir, 'router'));
  fs.renameSync(Path.join(dataDir, 'router.sqlite'), Path.join(dataDir, 'router/router.sqlite'));
  const candidateRouter = new DatabaseSync(Path.join(dataDir, 'router/router.sqlite'));
  candidateRouter.exec("INSERT INTO Sessions VALUES ('candidate-session')");
  candidateRouter.close();
  fs.mkdirSync(Path.join(root, 'gateway'));
  fs.renameSync(Path.join(root, 'config/nginx-certs'), Path.join(root, 'gateway/nginx-certs'));
  fs.writeFileSync(Path.join(root, 'server/release.txt'), 'candidate');
  fs.writeFileSync(Path.join(root, 'config/walletMiningBot.json'), 'synthetic-candidate-wallet');
  fs.writeFileSync(Path.join(root, 'logs/step-MiningLaunch.Finished'), 'candidate-finished');
  fs.writeFileSync(Path.join(sshHome, '.argon-server.json'), '{"version":1,"workDir":"candidate"}');
  fs.writeFileSync(Path.join(root, 'maintenance-enabled'), 'candidate timer');
  fs.writeFileSync(Path.join(root, 'data/bitcoin/blocks/marker'), 'bitcoin-at-456');
  fs.writeFileSync(Path.join(dataDir, 'chains/marker'), 'argon-at-456');

  // A rebuild failure must leave the running candidate usable and the original snapshot available for retry.
  const failedBuild = spawnSync('/bin/bash', [rollback, 'restore', snapshot], {
    env: { ...rollbackEnv, BACKUP_TEST_BUILD_EXIT_CODE: '23' },
    encoding: 'utf8',
  });
  expect(failedBuild.status).toBe(23);
  expect(fs.readFileSync(Path.join(root, 'server/release.txt'), 'utf8')).toBe('candidate');
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8')).toContain('bot');
  const unchanged = new Storage(dataDir);
  expect(unchanged.getBotState().lastProcessedBlockNumber).toBe(456);
  unchanged.close();
  expect(fs.existsSync(Path.join(root, 'maintenance-enabled'))).toBe(true);

  // A damaged snapshot must also fail before interrupting services.
  const damaged = Path.join(root, 'backups/rollback-damaged');
  fs.cpSync(snapshot, damaged, { recursive: true });
  fs.writeFileSync(Path.join(damaged, 'data/argon/router.sqlite'), 'damaged database');
  const invalid = spawnSync('/bin/bash', [rollback, 'restore', damaged], { env: rollbackEnv, encoding: 'utf8' });
  expect(invalid.status).not.toBe(0);
  expect(fs.readFileSync(Path.join(root, 'server/release.txt'), 'utf8')).toBe('candidate');
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8')).toContain('bot');

  fs.writeFileSync(Path.join(root, 'bot-not-ready'), 'first readiness probe is false');
  const restoredOutput = execFileSync('/bin/bash', ['-c', restoreCommand], {
    env: rollbackEnv,
    encoding: 'utf8',
  });
  const afterTest = restoredOutput.match(/^Production files restored\. Test files retained in: (.+)$/m)![1];
  expect(JSON.parse(fs.readFileSync(Path.join(dataDir, 'bot-state.json'), 'utf8'))).toEqual(productionState);
  expect(JsonExt.parse(fs.readFileSync(Path.join(dataDir, 'bot-history/frame-7.json'), 'utf8'))).toEqual(history);
  const restoredRouter = new DatabaseSync(Path.join(dataDir, 'router.sqlite'));
  expect(restoredRouter.prepare('SELECT id FROM Sessions').all()).toEqual([{ id: 'production-session' }]);
  restoredRouter.close();
  expect(fs.existsSync(Path.join(dataDir, 'router'))).toBe(false);
  expect(fs.existsSync(Path.join(dataDir, 'bot.sqlite'))).toBe(false);
  expect(fs.existsSync(Path.join(root, 'gateway'))).toBe(false);
  expect(JSON.parse(fs.readFileSync(Path.join(sshHome, '.argon-server.json'), 'utf8'))).toEqual(operatorManifest);
  expect(JSON.parse(fs.readFileSync(Path.join(rootHome, '.argon-server.json'), 'utf8'))).toEqual(rootManifest);
  expect(JSON.parse(fs.readFileSync(Path.join(afterTest, 'ssh-install-manifest.json'), 'utf8'))).toEqual({
    version: 1,
    workDir: 'candidate',
  });
  expect(fs.readFileSync(Path.join(root, 'server/release.txt'), 'utf8')).toBe('production');
  expect(fs.readFileSync(Path.join(root, 'config/walletMiningBot.json'), 'utf8')).toBe('synthetic-production-wallet');
  expect(fs.readFileSync(Path.join(root, 'config/nginx-certs/privkey.pem'), 'utf8')).toBe(
    'synthetic-production-certificate-key',
  );
  expect(fs.readFileSync(Path.join(root, 'logs/step-MiningLaunch.Finished'), 'utf8')).toBe('production-finished');
  expect(fs.readFileSync(Path.join(root, 'logs/.compose-hashes/bot.hash'), 'utf8')).toBe('production-hash');
  expect(fs.existsSync(Path.join(root, 'maintenance-enabled'))).toBe(false);
  expect(fs.readFileSync(Path.join(root, 'data/bitcoin/blocks/marker'), 'utf8')).toBe('bitcoin-at-456');
  expect(fs.readFileSync(Path.join(dataDir, 'chains/marker'), 'utf8')).toBe('argon-at-456');
  expect(fs.existsSync(Path.join(afterTest, 'application-data/bot.sqlite'))).toBe(true);
  expect(fs.readFileSync(Path.join(afterTest, 'config/walletMiningBot.json'), 'utf8')).toBe(
    'synthetic-candidate-wallet',
  );
  expect(JSON.parse(fs.readFileSync(Path.join(snapshot, 'data/argon/bot-state.json'), 'utf8'))).toEqual(
    productionState,
  );
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim().split('\n').sort()).toEqual(['bot', 'router']);
  expect(fs.existsSync(Path.join(root, 'bot-not-ready'))).toBe(false);
  expect(fs.readFileSync(Path.join(root, 'readiness-results'), 'utf8').trim().split('\n')).toEqual(['false', 'true']);
});

scriptTest('rejects a second backup while another operation owns the data lock', async () => {
  fs.mkdirSync(Path.join(root, 'backups'));
  fs.writeFileSync(Path.join(dataDir, 'bot-state.json'), '{"lastProcessedBlockNumber":104}');
  const owner = spawn(
    '/bin/bash',
    ['-c', `exec 9>"$BACKUP_TEST_ROOT/backups/.backup.lock"; flock 9; echo locked; read -r release`],
    { env },
  );
  try {
    await new Promise<void>(resolve => owner.stdout.once('data', () => resolve()));
    expect(() => backup('create')).toThrow();
    expect(fs.readFileSync(Path.join(root, 'docker.log'), 'utf8')).toBe('');
    expect(fs.readdirSync(Path.join(root, 'backups'))).toEqual(['.backup.lock', 'backup.log']);
    const log = fs.readFileSync(Path.join(root, 'backups/backup.log'), 'utf8');
    expect(log).toContain('Another backup or restore is running. Try again when it finishes.');
    expect(log).toContain('Finished backup action: create (exit 1)');
  } finally {
    owner.stdin.end();
    await new Promise<void>(resolve => owner.once('exit', () => resolve()));
  }
});

scriptTest('validates before stopping services, then restores data and leaves the bot stopped', () => {
  const activityPath = Path.join(dataDir, 'mining-activities.json');
  const activity = { version: 1, revision: 2, biddingRulesRevision: 1 };
  fs.writeFileSync(activityPath, JSON.stringify(activity));
  fs.writeFileSync(Path.join(dataDir, 'bot-state.json'), '{"lastProcessedBlockNumber":104}');
  const archive = backup('create').match(/^Backup ready: (.+)$/m)![1];
  fs.writeFileSync(Path.join(root, 'running'), 'bot\nrouter\n');
  fs.writeFileSync(Path.join(dataDir, 'bot-state.json'), '{"lastProcessedBlockNumber":200}');
  fs.writeFileSync(Path.join(dataDir, 'bot.sqlite-wal'), 'stale WAL');
  fs.mkdirSync(Path.join(root, 'empty/data/argon'), { recursive: true });
  const empty = Path.join(root, 'empty.tar.gz');
  execFileSync('tar', ['-czf', empty, '-C', Path.join(root, 'empty'), 'data'], { env });

  expect(() => backup('restore', empty)).toThrow('The archive contains no application data.');
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8')).toContain('bot');
  expect(JSON.parse(fs.readFileSync(Path.join(dataDir, 'bot-state.json'), 'utf8')).lastProcessedBlockNumber).toBe(200);

  expect(() => backup('restore', archive)).toThrow('Restore requires an empty installation.');
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8')).toContain('bot');
  expect(JSON.parse(fs.readFileSync(Path.join(dataDir, 'bot-state.json'), 'utf8')).lastProcessedBlockNumber).toBe(200);
  fs.unlinkSync(Path.join(dataDir, 'bot-state.json'));
  const earningsDir = Path.join(dataDir, 'bot-earnings');
  fs.mkdirSync(earningsDir);
  fs.writeFileSync(Path.join(earningsDir, 'frame-1.json'), '{"frameId":1}');
  expect(() => backup('restore', archive)).toThrow('Restore requires an empty installation.');
  expect(backup('create')).toContain('Backup ready:');
  expect(fs.readFileSync(Path.join(earningsDir, 'frame-1.json'), 'utf8')).toBe('{"frameId":1}');
  fs.rmSync(earningsDir, { recursive: true });
  fs.unlinkSync(activityPath);

  fs.writeFileSync(Path.join(root, 'docker.log'), '');
  backup('restore', archive);
  expect(JSON.parse(fs.readFileSync(activityPath, 'utf8'))).toEqual(activity);
  // The installer's first launch must accept restored JSON even if the previous SQLite watcher failed.
  const installer = fs.readFileSync('server/scripts/installer.sh', 'utf8');
  const beforeLaunch = installer.slice(
    installer.indexOf('run_compose "sudo docker compose build bot"'),
    installer.indexOf('if compose_service_hash_changed bot; then'),
  );
  execFileSync(
    '/bin/bash',
    [
      '-ec',
      `run_compose() { :; }; run_command() { eval "$1"; }; failed() { exit 1; };
${beforeLaunch}`,
    ],
    {
      env: { ...env, HOME_DIR: root, SERVER_DIR: Path.join(root, 'server'), BACKUP_TEST_BOT_EXIT_CODE: '137' },
    },
  );
  expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim()).toBe('router');
  expect(JSON.parse(fs.readFileSync(Path.join(dataDir, 'bot-state.json'), 'utf8')).lastProcessedBlockNumber).toBe(104);
  expect(fs.existsSync(Path.join(dataDir, 'bot.sqlite-wal'))).toBe(false);
  expect(fs.readFileSync(Path.join(root, 'docker.log'), 'utf8')).not.toContain('compose up -d --no-deps bot');
  const log = fs.readFileSync(Path.join(root, 'backups/backup.log'), 'utf8');
  expect(log).toContain(`Backup ready: ${archive}`);
  expect(log).toContain('The archive contains no application data.');
  expect(log).toContain('Finished backup action: restore (exit 1)');
  expect(log).toContain('Backup restored. The bot remains stopped.');
});

scriptTest(
  'protects data across failed wipe backups, keeps reinstallation fresh, and restores only when requested',
  async () => {
    const db = new DatabaseSync(Path.join(dataDir, 'bot.sqlite'));
    db.exec("CREATE TABLE Earnings (amount TEXT); INSERT INTO Earnings VALUES ('123')");
    db.close();
    fs.writeFileSync(Path.join(dataDir, 'bot-state.json'), '{"oldestFrameIdToSync":10}');
    const router = new DatabaseSync(Path.join(dataDir, 'router.sqlite'));
    router.exec('CREATE TABLE Members (id INTEGER)');
    router.close();
    let failDownload = true;
    let truncateDownload = false;
    const connection = {
      isDockerHostProxy: true,
      runCommandWithTimeout: async (command: string) => {
        const result = spawnSync('/bin/bash', ['-c', command.replaceAll('sudo ', '')], { env, encoding: 'utf8' });
        return [result.stdout + result.stderr, result.status ?? 1];
      },
      uploadFileWithTimeout: async (contents: string, destination: string) => fs.writeFileSync(destination, contents),
      downloadFileWithTimeout: async (source: string, destination: string) => {
        if (failDownload) throw new Error('connection lost');
        if (truncateDownload) fs.writeFileSync(destination, fs.readFileSync(source).subarray(0, 10));
        else fs.copyFileSync(source, destination);
      },
    };
    const server = new ServerAdmin(connection as any, {
      ipAddress: '203.0.113.20',
      sshUser: 'root',
      type: ServerType.CustomServer,
      workDir: root,
    });

    const removeVm = vi.spyOn(LocalMachine, 'remove').mockResolvedValue(undefined);
    await expect(server.completelyWipeEverything()).rejects.toThrow('connection lost');
    expect(removeVm).not.toHaveBeenCalled();
    expect(fs.existsSync(Path.join(dataDir, 'bot.sqlite'))).toBe(true);
    expect(fs.readFileSync(Path.join(root, 'docker.log'), 'utf8')).toBe('');
    failDownload = false;
    truncateDownload = true;
    await expect(server.completelyWipeEverything()).rejects.toThrow('Backup download is incomplete.');
    expect(fs.existsSync(Path.join(dataDir, 'bot.sqlite'))).toBe(true);
    expect(removeVm).not.toHaveBeenCalled();
    expect(fs.readdirSync(localBackupDir)).toEqual([]);
    truncateDownload = false;
    await server.completelyWipeEverything();
    expect(fs.existsSync(dataDir)).toBe(false);
    removeVm.mockRestore();
    const [saved] = fs.readdirSync(localBackupDir);
    const extracted = Path.join(root, 'recovered');
    fs.mkdirSync(extracted);
    execFileSync('tar', ['-xzf', Path.join(localBackupDir, saved), '-C', extracted]);
    const restored = new DatabaseSync(Path.join(extracted, 'data/argon/bot.sqlite'));
    expect(restored.prepare('SELECT amount FROM Earnings').all()).toEqual([{ amount: '123' }]);
    restored.close();

    const archives = fs.readdirSync(Path.join(root, 'backups')).filter(name => name.endsWith('.tar.gz'));

    fs.mkdirSync(Path.dirname(script), { recursive: true });
    fs.copyFileSync('server/scripts/server_backup.sh', script);

    const installer = fs.readFileSync('server/scripts/installer.sh', 'utf8');
    // Run the production installation commands up to the first application service startup.
    const prepareServicesStart = installer.indexOf('    project_name="${COMPOSE_PROJECT_NAME:-argon}"');
    const routerStart = installer.indexOf('    run_compose "sudo docker compose up router -d --build"');
    expect(prepareServicesStart).toBeGreaterThanOrEqual(0);
    expect(routerStart).toBeGreaterThan(prepareServicesStart);
    const prepareServices = installer.slice(prepareServicesStart, routerStart);
    execFileSync(
      '/bin/bash',
      [
        '-c',
        `HOME_DIR="$BACKUP_TEST_ROOT"
SERVER_DIR="$HOME_DIR/server"
logs_dir="$HOME_DIR/logs"
source "$BACKUP_TEST_HELPERS"
akey=DockerInstall
${prepareServices}`,
      ],
      { env: { ...env, BACKUP_TEST_HELPERS: Path.resolve('server/scripts/helpers.sh') }, encoding: 'utf8' },
    );
    expect(fs.readdirSync(dataDir)).toEqual(['router']);
    expect(fs.readdirSync(Path.join(dataDir, 'router'))).toEqual([]);
    expect(fs.readdirSync(Path.join(root, 'backups')).filter(name => name.endsWith('.tar.gz'))).toEqual(archives);

    backup('restore', Path.join(root, 'backups', archives.at(-1)!));
    const restoredData = new DatabaseSync(Path.join(dataDir, 'bot.sqlite'));
    expect(restoredData.prepare('SELECT amount FROM Earnings').all()).toEqual([{ amount: '123' }]);
    restoredData.close();
  },
);

scriptTest('isolates a WAL-backed router database and preserves its records through retry, backup and restore', () => {
  fs.chmodSync(dataDir, 0o751);
  const original = new DatabaseSync(Path.join(dataDir, 'router.sqlite'));
  original.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE Sessions (id TEXT); INSERT INTO Sessions VALUES ('session-one')",
  );
  const installer = fs.readFileSync('server/scripts/installer.sh', 'utf8');
  const routerStart = '    run_compose "sudo docker compose up router -d --build"';
  const migrateCommands = installer.slice(
    installer.indexOf('    router_db='),
    installer.indexOf(routerStart) + routerStart.length,
  );
  const migrate = (runEnv = env) =>
    execFileSync(
      '/bin/bash',
      [
        '-c',
        `HOME_DIR="$BACKUP_TEST_ROOT"
SERVER_DIR="$HOME_DIR/server"
logs_dir="$HOME_DIR/logs"
source "$BACKUP_TEST_HELPERS"
akey=DockerInstall
${migrateCommands}`,
      ],
      {
        env: { ...runEnv, BACKUP_TEST_HELPERS: Path.resolve('server/scripts/helpers.sh') },
      },
    );
  try {
    const failBin = Path.join(root, 'failed-snapshot');
    fs.mkdirSync(failBin);
    fs.writeFileSync(Path.join(failBin, 'sqlite3'), '#!/bin/sh\nexit 71\n', { mode: 0o755 });
    expect(() => migrate({ ...env, PATH: `${failBin}:${env.PATH}` })).toThrow();
    expect(original.prepare('SELECT id FROM Sessions').all()).toEqual([{ id: 'session-one' }]);
    expect(fs.readdirSync(Path.join(dataDir, 'router'))).toEqual([]);
    expect(fs.readFileSync(Path.join(root, 'logs/step-DockerInstall.Failed'), 'utf8')).toContain('exit status 71');

    migrate();
    expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').split('\n')).toContain('router');
  } finally {
    original.close();
  }
  const routerPath = Path.join(dataDir, 'router/router.sqlite');
  const migrated = new DatabaseSync(routerPath);
  expect(migrated.prepare('SELECT id FROM Sessions').all()).toEqual([{ id: 'session-one' }]);
  migrated.exec("INSERT INTO Sessions VALUES ('session-two')");
  migrated.close();
  const leftover = new DatabaseSync(Path.join(dataDir, 'router.sqlite'));
  leftover.exec("CREATE TABLE Sessions (id TEXT); INSERT INTO Sessions VALUES ('obsolete-session')");
  leftover.close();
  migrate();
  const output = backup('create');
  const archive = output.match(/^Backup ready: (.+)$/m)![1];
  const modified = new DatabaseSync(routerPath);
  modified.exec('DELETE FROM Sessions');
  modified.close();
  migrate({ ...env, ARGON_RESTORE_ARCHIVE: archive });
  expect(fs.statSync(dataDir).mode & 0o777).toBe(0o751);
  const restored = new DatabaseSync(routerPath);
  expect(restored.prepare('SELECT id FROM Sessions ORDER BY id').all()).toEqual([
    { id: 'session-one' },
    { id: 'session-two' },
  ]);
  restored.close();
  expect(fs.existsSync(Path.join(dataDir, 'router.sqlite'))).toBe(false);
});

scriptTest.each(['bot.sqlite', 'router.sqlite'])(
  'backs up %s and wipes an installation whose Compose configuration is broken',
  async database => {
    const db = new DatabaseSync(Path.join(dataDir, database));
    db.exec("CREATE TABLE Earnings (amount TEXT); INSERT INTO Earnings VALUES ('123')");
    db.close();
    fs.writeFileSync(Path.join(root, 'bin/docker'), '#!/bin/sh\necho "missing Compose configuration" >&2\nexit 1\n');
    const connection = {
      runCommandWithTimeout: async (command: string) => {
        const result = spawnSync('/bin/bash', ['-c', command.replaceAll('sudo ', '')], { env, encoding: 'utf8' });
        return [result.stdout + result.stderr, result.status ?? 1] as [string, number];
      },
      downloadFileWithTimeout: async (source: string, destination: string) => fs.copyFileSync(source, destination),
    };
    const server = new ServerAdmin(connection as any, {
      ipAddress: '203.0.113.20',
      sshUser: 'root',
      type: ServerType.CustomServer,
      workDir: root,
    });

    await server.completelyWipeEverything();
    expect(fs.existsSync(dataDir)).toBe(false);
    const [saved] = fs.readdirSync(localBackupDir);
    const extracted = Path.join(root, 'recovered');
    fs.mkdirSync(extracted);
    execFileSync('tar', ['-xzf', Path.join(localBackupDir, saved), '-C', extracted]);
    const restored = new DatabaseSync(Path.join(extracted, 'data/argon', database));
    expect(restored.prepare('SELECT amount FROM Earnings').all()).toEqual([{ amount: '123' }]);
    restored.close();
  },
);

scriptTest.each([ServerType.CustomServer, ServerType.LocalComputer])(
  'switches %s using saved bot state, rolls back failed adoption, and resumes after app restart',
  async serverType => {
    const isLocal = serverType === ServerType.LocalComputer;
    resetInstaller();
    const candidate = Path.join(root, 'replacement');
    fs.writeFileSync(Path.join(root, 'running'), 'bot\nrouter\nargon-miner\n');
    fs.mkdirSync(Path.join(candidate, 'server/scripts'), { recursive: true });
    fs.copyFileSync(script, Path.join(candidate, 'server/scripts/server_backup.sh'));
    fs.mkdirSync(Path.join(candidate, 'config'));
    fs.writeFileSync(Path.join(candidate, 'account'), '');
    fs.writeFileSync(Path.join(candidate, 'running'), 'bot\nrouter\n');
    fs.writeFileSync(Path.join(candidate, 'docker.log'), '');
    fs.mkdirSync(Path.join(candidate, 'logs'));
    const setupSteps = [
      InstallStepKey.UbuntuCheck,
      InstallStepKey.DockerInstall,
      InstallStepKey.BitcoinInstall,
      InstallStepKey.ArgonInstall,
    ];
    for (const step of [...setupSteps, InstallStepKey.MiningLaunch]) {
      fs.writeFileSync(Path.join(candidate, `logs/step-${step}.Finished`), `prepared ${step}`);
    }
    const candidateData = Path.join(candidate, 'data/argon');
    const watching = new Storage(candidateData);
    watching.updateBotState(state => {
      state.lastProcessedBlockNumber = 20;
    });
    watching.close();
    fs.mkdirSync(Path.join(candidateData, 'chains'));
    fs.writeFileSync(Path.join(candidateData, 'chains/cache'), 'keep synced node data');
    const currentData = new Storage(dataDir);
    currentData.updateBotState(state => {
      state.lastProcessedBlockNumber = 81;
    });
    currentData.history.append(7, [{ id: 1, tick: 70, type: BotActivityType.Starting, data: {} }]);
    currentData.history.saveBidMaxima(8, { 'synthetic-commitment': 2n ** 100n });

    const db = await createTestDb();
    let config = new Config(Promise.resolve(db));
    await config.load();
    const previous = {
      ipAddress: isLocal ? '127.0.0.1' : '203.0.113.10',
      sshPort: 2222,
      sshUser: 'root',
      type: serverType,
      workDir: root,
      bootstrapEndpointIndex: 3,
    };
    const details = {
      ipAddress: isLocal ? '127.0.0.1' : '203.0.113.20',
      sshPort: 2223,
      sshUser: 'root',
      type: serverType,
      workDir: candidate,
      localVmId: isLocal ? 'server-2' : undefined,
    };
    const { walletKeys } = createTestWallet('//Alice');
    fs.writeFileSync(Path.join(candidate, 'account'), walletKeys.miningBotAddress);
    fs.mkdirSync(Path.join(root, 'config'));
    fs.writeFileSync(Path.join(root, 'config/walletMiningBot.json'), 'synthetic previous wallet');
    fs.writeFileSync(Path.join(root, 'account'), walletKeys.miningBotAddress);
    config.serverAdd = isLocal
      ? { localComputer: {} }
      : { customServer: { ipAddress: previous.ipAddress, sshUser: 'root', port: 2222 } };
    config.serverDetails = previous;
    config.isServerInstalled = true;
    const sourceId = config.servers.activeId!;
    const replacementId = 'server-2';
    config.servers = {
      ...config.servers,
      records: [
        ...config.servers.records,
        {
          id: replacementId,
          details,
          serverAdd: isLocal
            ? { localComputer: {} }
            : { customServer: { ipAddress: details.ipAddress, sshUser: 'root', port: 2223 } },
        },
      ],
    };
    await config.save();

    vi.spyOn(Env, 'SERVER_ENV_VARS', 'get').mockReturnValue({
      ...Env.SERVER_ENV_VARS,
      ARGON_ARCHIVE_NODE: 'ws://archive.test:9944',
      ARGON_BOOTNODES: 'synthetic-bootstrap',
      BITCOIN_ADDNODE: 'bitcoin.test',
      NOTEBOOK_ARCHIVE_HOSTS: 'http://notebook.test',
    });
    vi.spyOn(tauriApi, 'invokeWithTimeout').mockImplementation(async (command, args) => {
      if (command === 'has_local_vm' || command === 'is_docker_running') return true;
      if (command === 'find_available_port') return Number(args.startingPort);
      if (command === 'activate_local_vm') return args.vmId === 'server-2' ? 2223 : 2222;
      throw new Error(`Unexpected native command: ${command}`);
    });

    const connect = vi.spyOn(SSHConnection.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(SSHConnection.prototype, 'close').mockResolvedValue(undefined);
    vi.spyOn(SSHConnection.prototype, 'downloadFileWithTimeout').mockImplementation(async (remote, local) => {
      fs.copyFileSync(remote, local);
    });
    vi.spyOn(SSHConnection.prototype, 'uploadLocalFileWithTimeout').mockImplementation(async (local, remote) => {
      fs.copyFileSync(local, remote);
    });
    vi.spyOn(SSHConnection.prototype, 'uploadFileWithTimeout').mockImplementation(async (contents, remote) => {
      fs.writeFileSync(remote.replace('~/', `${candidate}/`), contents);
    });
    let sourceCanRestart = false;
    vi.spyOn(SSHConnection.prototype, 'runCommandWithTimeout').mockImplementation(async function (
      this: SSHConnection,
      command,
    ) {
      const hostRoot = this.port === previous.sshPort ? root : candidate;
      if (hostRoot === root && !sourceCanRestart && command.includes('up -d --no-deps router argon-miner bot')) {
        return ['Docker unavailable', 1];
      }
      if (command.includes('/tmp/installer.lock')) return ['', 0];
      if (command.includes('nohup')) {
        // The external process has installed the services; the real checker consumes its status files.
        for (const step of Object.values(InstallStepKey)) {
          fs.writeFileSync(Path.join(hostRoot, `logs/step-${step}.Finished`), 'finished');
        }
        return ['', 0];
      }
      const result = spawnSync('/bin/bash', ['-c', command.replaceAll('sudo ', '')], {
        env: { ...env, BACKUP_TEST_ROOT: hostRoot },
        encoding: 'utf8',
      });
      return [result.stdout + result.stderr, result.status ?? 1];
    });
    vi.spyOn(SSH, 'getOrCreateConnection').mockImplementation(
      async (details = config.serverDetails) => new SSHConnection(details, walletKeys),
    );
    let failPublication = false;
    const publishOwnServer = async () => {
      if (!config.isServerInstalled) return;
      if (failPublication) throw new Error('publication unavailable');
      config.serverDetails = { ...config.serverDetails, bootstrapEndpointSequence: 8 };
      await config.save();
    };
    const callbacks = { publishOwnServer };

    // The desktop exited after stopping the source, before adopting the replacement.
    config.serverReplacement = { fromServerId: sourceId, serverId: replacementId, phase: 'switching' };
    await config.save();
    await new ServerAdmin(new SSHConnection(previous, walletKeys), previous).stopForReplacement();
    config = new Config(Promise.resolve(db));
    await config.load();

    let servers = new Servers(
      config,
      walletKeys,
      new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
      callbacks,
    );
    let installer = servers.installer;
    installer.isLoadedPromise = Promise.resolve();
    try {
      connect.mockRejectedValueOnce(new Error('replacement is offline'));
      await expect(servers.makeServerActive(replacementId)).rejects.toThrow('Could not restart the current server');
      expect(JSON.parse((await db.configTable.fetchAllAsObject()).serverReplacement!)).toEqual({
        fromServerId: sourceId,
        serverId: replacementId,
        phase: 'switching',
      });

      sourceCanRestart = true;
      connect.mockRejectedValueOnce(new Error('replacement is offline'));
      await expect(servers.makeServerActive(replacementId)).rejects.toThrow('replacement is offline');
      expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim().split('\n').sort()).toEqual([
        'argon-miner',
        'bot',
        'router',
      ]);
      expect(config.serverReplacement).toEqual({ fromServerId: sourceId, serverId: replacementId, phase: 'ready' });
      expect(config.servers.activeId).toBe(sourceId);

      const write = db.configTable.insertOrReplace.bind(db.configTable);
      const save = vi.spyOn(db.configTable, 'insertOrReplace').mockImplementation(async (...args) => {
        if (args[0].serverReplacement?.includes('activating')) throw new Error('disk full during adoption');
        return write(...args);
      });
      await expect(servers.makeServerActive(replacementId)).rejects.toThrow();
      save.mockRestore();
      const copiedBeforeAdoption = new Storage(candidateData);
      expect(copiedBeforeAdoption.getBotState().lastProcessedBlockNumber).toBe(81);
      copiedBeforeAdoption.close();
      expect(config.serverDetails).toEqual({ ...previous, bootstrapEndpointSequence: 8 });
      expect(JSON.parse((await db.configTable.fetchAllAsObject()).servers!).activeId).toBe(sourceId);
      expect(fs.readFileSync(Path.join(root, 'running'), 'utf8')).toContain('bot');
      expect(fs.existsSync(Path.join(candidate, 'config/walletMiningBot.json'))).toBe(false);

      await servers.makeServerActive(replacementId);
      expect(config.serverDetails.ipAddress).toBe(details.ipAddress);
      expect(config.serverDetails.bootstrapEndpointIndex).toBe(3);
      expect(config.serverReplacement?.phase).toBe('activating');
      expect(config.servers.records.map(server => server.id)).toEqual([sourceId, replacementId]);
      expect(config.servers.activeId).toBe(replacementId);
      if (isLocal) expect(config.serverDetails.localVmId).toBe('server-2');
      expect(config.isServerInstalled).toBe(false);
      expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim()).toBe('');
      expect(fs.existsSync(Path.join(candidate, 'config/walletMiningBot.json'))).toBe(false);
      for (const step of setupSteps) {
        expect(fs.readFileSync(Path.join(candidate, `logs/step-${step}.Finished`), 'utf8')).toBe(`prepared ${step}`);
      }
      expect(fs.existsSync(Path.join(candidate, 'logs/step-MiningLaunch.Finished'))).toBe(false);
      expect(fs.readFileSync(Path.join(candidateData, 'chains/cache'), 'utf8')).toBe('keep synced node data');
      const restored = new Storage(candidateData);
      expect(restored.getBotState().lastProcessedBlockNumber).toBe(81);
      expect(restored.history.get(7).activities).toHaveLength(1);
      expect(restored.history.getBidMaxima(8)).toEqual({ 'synthetic-commitment': 2n ** 100n });
      restored.updateBotState(state => {
        state.lastProcessedBlockNumber = 90;
      });
      restored.close();

      config = new Config(Promise.resolve(db));
      await config.load();
      resetInstaller();
      servers = new Servers(
        config,
        walletKeys,
        new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys),
        callbacks,
      );
      installer = servers.installer;
      installer.isLoadedPromise = Promise.resolve();
      await expect(servers.makeServerActive(replacementId)).rejects.toThrow('still being activated');
      const shasum = 'synthetic-server-build';
      fs.writeFileSync(Path.join(candidate, 'server/SHASUM256'), shasum);
      fs.writeFileSync(Path.join(candidate, 'server', DEPLOY_ENV_FILE), 'ROOT=..\nARGON_CHAIN=testnet\n');
      fs.writeFileSync(Path.join(candidate, 'server/.env'), 'ARGON_VALIDATOR_FLAG=\n');
      fs.mkdirSync(Path.join(candidate, 'server/bot'), { recursive: true });
      fs.writeFileSync(Path.join(candidate, 'server/bot/package.json'), JSON.stringify({ biddingRulesVersion: 2 }));
      vi.spyOn(installer as any, 'getLocalShasum').mockResolvedValue(shasum);
      const activation = installer.run();
      await vi.waitFor(() => expect(fs.existsSync(Path.join(candidate, 'config/walletMiningBot.json'))).toBe(true));
      await vi.waitFor(() => expect(fs.existsSync(Path.join(candidate, 'logs/step-MiningLaunch.Finished'))).toBe(true));
      // Bypass cosmetic progress timing; installation status still comes from the production checker.
      // @ts-expect-error - use the installer's real checker without exposing it in production.
      await installer.installerCheck.updateInstallStatus(true);
      await activation;
      expect(config.isServerInstalled).toBe(true);
      expect(fs.existsSync(Path.join(candidate, 'config/walletVaultDelegate.json'))).toBe(true);
      expect(fs.readFileSync(Path.join(candidate, 'config/.env.security'), 'utf8')).toBe(
        `SESSION_MINI_SECRET="${await walletKeys.getMiningSessionMiniSecret()}"\n`,
      );
      expect(fs.readFileSync(Path.join(candidate, 'server/.env'), 'utf8')).not.toContain('ARGON_VALIDATOR_FLAG=');
      failPublication = true;
      await expect(servers.makeServerActive(replacementId)).rejects.toThrow('publication unavailable');
      expect(config.serverReplacement?.phase).toBe('activating');
      failPublication = false;
      await servers.makeServerActive(replacementId);
      const reloaded = new Config(Promise.resolve(db));
      await reloaded.load();
      expect(reloaded.serverReplacement).toEqual({
        fromServerId: sourceId,
        serverId: replacementId,
        phase: 'complete',
      });
      expect(reloaded.serverDetails.ipAddress).toBe(details.ipAddress);
      const stillCurrent = new Storage(candidateData);
      expect(stillCurrent.getBotState().lastProcessedBlockNumber).toBe(90);
      stillCurrent.close();
      expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim()).toBe('');

      fs.writeFileSync(Path.join(root, 'running'), 'bot\nrouter\nargon-miner\n');
      fs.writeFileSync(Path.join(candidate, 'running'), 'bot\nrouter\nargon-miner\n');
      await servers.makeServerActive(sourceId);
      expect(config.servers.activeId).toBe(sourceId);
      if (isLocal) expect(config.serverAdd?.localComputer).toEqual({});
      else expect(config.serverAdd?.customServer?.ipAddress).toBe(previous.ipAddress);
      expect(fs.readFileSync(Path.join(root, 'running'), 'utf8').trim()).toBe('');
      expect(config.servers.records.map(server => server.id)).toEqual([sourceId, replacementId]);
      expect(config.serverReplacement?.phase).toBe('activating');
      expect(fs.readFileSync(Path.join(candidate, 'running'), 'utf8').trim()).toBe('');
      const returned = new Storage(dataDir);
      expect(returned.getBotState().lastProcessedBlockNumber).toBe(90);
      expect(returned.history.getBidMaxima(8)).toEqual({ 'synthetic-commitment': 2n ** 100n });
      returned.close();
    } finally {
      currentData.close();
      await db.close();
      vi.restoreAllMocks();
      resetInstaller();
    }
  },
);

scriptTest('probing another SSH address leaves default operations on the configured server', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  const current = { ipAddress: '203.0.113.10', sshUser: 'root', type: ServerType.CustomServer, workDir: root };
  const candidate = { ...current, ipAddress: '203.0.113.20' };
  config.serverDetails = current;
  await config.save();
  const { walletKeys } = createTestWallet('//Alice');
  SSH.setConfig(config, walletKeys);
  vi.spyOn(SSHConnection.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(SSHConnection.prototype, 'runCommandWithTimeout').mockImplementation(async function (
    this: SSHConnection,
    command,
  ) {
    if (command === 'hostname') return [this.host === current.ipAddress ? 'current-host' : 'replacement-host', 0];
    if (command.startsWith('df ')) return ['200000000', 0];
    return ['', 0];
  });
  try {
    const active = await SSH.getOrCreateConnection();
    expect(await active.runCommandWithTimeout('hostname', 1000)).toEqual(['current-host', 0]);
    await SSH.tryConnection(candidate);
    const selected = await SSH.getOrCreateConnection();
    expect(await selected.runCommandWithTimeout('hostname', 1000)).toEqual(['current-host', 0]);
    const other = await SSH.getOrCreateConnection(candidate);
    expect(await other.runCommandWithTimeout('hostname', 1000)).toEqual(['replacement-host', 0]);
    expect((await db.configTable.fetchAllAsObject()).servers).toContain(current.ipAddress);
  } finally {
    vi.restoreAllMocks();
    await db.close();
  }
});
