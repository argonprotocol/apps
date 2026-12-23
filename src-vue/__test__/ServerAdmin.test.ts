import { expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as Path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Storage } from '../../bot/src/Storage.ts';
import { InstallStepKey, ServerType } from '../interfaces/IConfig.ts';
import { ServerAdmin, BiddingRulesUpgradeRequiredError } from '../lib/ServerAdmin.ts';
import { LocalMachine } from '../lib/LocalMachine.ts';
import * as Env from '../lib/Env.ts';
import { Config } from '../lib/Config.ts';
import { JsonExt, NetworkConfig } from '@argonprotocol/apps-core';

it('imports bidding rules and mining history without restoring retired settings', async () => {
  const rules = {
    ...(Config.getDefault('biddingRules') as Config['biddingRules']),
    minimumTenDayReturnPct: 50,
  };
  let uploadedRules = '';
  const connection = {
    runCommandWithTimeout: vi.fn(async (command: string) => {
      if (command.includes('docker ps')) return ['', 0] as const;
      if (command.includes('/server/bot/package.json')) return [JSON.stringify({ biddingRulesVersion: 2 }), 0] as const;
      if (command.includes('/server/.env')) return ['', 0] as const;
      if (command.includes('bot-state.json')) {
        return [JSON.stringify({ hasMiningBids: true, hasMiningSeats: false }), 0] as const;
      }
      if (command.includes('biddingRules.json')) {
        return [
          JsonExt.stringify({
            ...rules,
            seatGoalType: 'Max',
            seatGoalCount: 0,
            seatGoalPercent: 0,
            seatGoalInterval: 'Frame',
            sidelinedMicrogons: 9_000_000n,
            sidelinedMicronots: 20_000n,
            rebiddingDelay: 3,
            rebiddingIncrementBy: 20_000n,
          }),
          0,
        ] as const;
      }
      if (command.includes('.env.state')) return ['', 0] as const;
      throw new Error(`Unexpected command: ${command}`);
    }),
    uploadFileWithTimeout: async (content: string) => {
      uploadedRules = content;
    },
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  const imported = await server.downloadConfigState();
  expect(imported.hasMiningBids).toBe(true);
  expect(imported.hasMiningSeats).toBe(false);
  expect(imported.biddingRules).toEqual(rules);

  await server.uploadBiddingRules(imported.biddingRules!);
  expect(JsonExt.parse(uploadedRules)).toEqual(rules);
});

it.each<{
  running: boolean;
  version: string;
  supported: boolean;
  dockerMissing: boolean;
  highBid?: boolean;
  overrideVersion?: number;
}>([
  { running: true, version: 'undefined', supported: false, dockerMissing: false },
  { running: true, version: '2', supported: true, dockerMissing: false },
  { running: false, version: 'undefined', supported: false, dockerMissing: false },
  { running: false, version: '2', supported: true, dockerMissing: false },
  { running: false, version: '2', supported: true, dockerMissing: true },
  { running: true, version: '2', supported: false, dockerMissing: false, highBid: true },
  { running: false, version: '2', supported: false, dockerMissing: false, highBid: true },
  { running: true, version: '2', supported: true, dockerMissing: false, highBid: true, overrideVersion: 1 },
  { running: false, version: '2', supported: true, dockerMissing: false, highBid: true, overrideVersion: 1 },
  { running: true, version: '2', supported: true, dockerMissing: false, overrideVersion: 1 },
  { running: false, version: '2', supported: true, dockerMissing: false, overrideVersion: 1 },
])(
  'protects bidding rules with running=$running, policy version=$version, high bid=$highBid and capability=$overrideVersion',
  async ({ running, version, supported, dockerMissing, highBid, overrideVersion }) => {
    const oldRules = { maximumBidFormulaType: 'Custom', maximumBidCustom: 1_000_000n };
    let remoteRules = JsonExt.stringify(oldRules);
    const commands: string[] = [];
    const connection = {
      runCommandWithTimeout: async (command: string) => {
        commands.push(command);
        if (command.includes('docker ps'))
          return [running ? 'abcdef123456' : '', dockerMissing ? 127 : 0] as [string, number];
        if (command.includes('highBidOverrideVersion')) return [String(overrideVersion), 0] as [string, number];
        if (command.includes('docker exec')) return [version, 0] as [string, number];
        if (command.includes('/server/bot/package.json'))
          return [
            version === '2'
              ? JSON.stringify({ biddingRulesVersion: 2, highBidOverrideVersion: overrideVersion })
              : '{}',
            0,
          ] as [string, number];
        if (command.includes('docker compose up')) return ['', 0] as [string, number];
        if (command.includes('/server/.env')) return ['', 0] as [string, number];
        throw new Error(`Unexpected command: ${command}`);
      },
      uploadFileWithTimeout: async (content: string) => {
        remoteRules = content;
      },
    };
    const server = new ServerAdmin(connection as any, {
      ipAddress: '127.0.0.1',
      sshUser: 'root',
      type: ServerType.CustomServer,
      workDir: '/root',
    });
    const rules = Config.getDefault('biddingRules') as Config['biddingRules'];
    if (highBid) rules.highBidOverride = { frameId: 11, microgonsPerSeat: 500_000n };
    if (supported) {
      await server.uploadBiddingRules(rules);
      expect(JsonExt.parse(remoteRules)).toEqual(rules);
      // New servers retain the manifest field read by the current desktop's existing support check.
      if (overrideVersion === 1) {
        const manifest = JSON.parse(fs.readFileSync(new URL('../../server/bot/package.json', import.meta.url), 'utf8'));
        expect(manifest.biddingRulesVersion).toBe(2);
      }
      if (!running) {
        await server.startBotDocker();
        expect(commands.some(command => command.includes('up -d --no-deps --force-recreate --build bot'))).toBe(true);
      }
    } else {
      await expect(server.uploadBiddingRules(rules)).rejects.toBeInstanceOf(BiddingRulesUpgradeRequiredError);
      expect(JsonExt.parse(remoteRules)).toEqual(oldRules);
    }
  },
);

it('advances server collection progress without completing it before the archive is ready', async () => {
  vi.useFakeTimers();
  let rejectCollection: (error: Error) => void = () => undefined;
  const connection = {
    runCommandWithTimeout: vi.fn().mockReturnValue(
      new Promise((_, reject) => {
        rejectCollection = reject;
      }),
    ),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });
  const onProgress = vi.fn();

  try {
    const download = server.downloadTroubleshootingPackage(onProgress);

    expect(onProgress).toHaveBeenLastCalledWith(5);
    await vi.advanceTimersByTimeAsync(60e3);
    const progressAtOneMinute = onProgress.mock.lastCall?.[0] as number;
    expect(progressAtOneMinute).toBeGreaterThan(5);
    expect(progressAtOneMinute).toBeLessThan(24);

    await vi.advanceTimersByTimeAsync(30e3);
    expect(onProgress.mock.lastCall?.[0]).toBeGreaterThan(progressAtOneMinute);
    expect(onProgress.mock.lastCall?.[0]).toBeLessThan(24);

    rejectCollection(new Error('collection stopped'));
    await expect(download).rejects.toThrow('collection stopped');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('reports troubleshooting script output when the remote bundle cannot be created', async () => {
  const connection = {
    runCommandWithTimeout: vi.fn().mockResolvedValue(['Copying data folders\nArchive creation failed', 1]),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await expect(server.downloadTroubleshootingPackage(vi.fn())).rejects.toThrow('Archive creation failed');
  expect(connection.runCommandWithTimeout).toHaveBeenCalledWith(
    'sudo /root/server/scripts/create_troubleshooting_gz.sh',
    180e3,
    0,
  );
});

it('reads installer failure details from the case-sensitive failure marker', async () => {
  const connection = {
    runCommandWithTimeout: vi
      .fn()
      .mockResolvedValue(['[2026-07-10 15:42:56] Server gateway did not become ready after 120 seconds', 0]),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  const message = await server.extractInstallStepFailureMessage(InstallStepKey.MiningLaunch);

  expect(connection.runCommandWithTimeout).toHaveBeenCalledWith('cat /root/logs/step-MiningLaunch.Failed', 10e3);
  expect(message).toContain('Server gateway did not become ready after 120 seconds');
});

it.skipIf(process.platform === 'win32')(
  'stops when the local data path cannot be set, then retries with the same project and ports',
  async () => {
    const root = fs.mkdtempSync(Path.join(tmpdir(), 'argon-compose-'));
    const serverDir = Path.join(root, 'server');
    const envPath = Path.join(serverDir, '.env');
    const vmFolder = Path.join(root, 'Local VM');
    const installed = 'COMPOSE_PROJECT_NAME=existing-install\nBITCOIN_P2P_PORT=18499\nARGON_P2P_PORT=30400\n';
    fs.mkdirSync(serverDir);
    fs.writeFileSync(envPath, installed);
    fs.writeFileSync(Path.join(serverDir, Env.DEPLOY_ENV_FILE), 'ROOT=..\nDATA_DIR="$ROOT/data"\n');

    const getVmFolder = vi.spyOn(ServerAdmin, 'virtualMachineFolder').mockResolvedValue(vmFolder);
    const devEnv = vi.spyOn(Env, 'SERVER_ENV_VARS', 'get').mockReturnValue({
      ...Env.SERVER_ENV_VARS,
      ARGON_ARCHIVE_NODE: 'ws://archive.test:9944',
      ARGON_BOOTNODES: 'test-bootstrap',
      BITCOIN_ADDNODE: 'bitcoin.test',
      NOTEBOOK_ARCHIVE_HOSTS: 'https://notebooks.test',
      NOTARY_ALIAS_CONTAINER_ID: 'test-notary',
    });
    const dockerLog = Path.join(root, 'docker.log');
    let interruptSetup = true;
    const connection = {
      isDockerHostProxy: true,
      runCommandWithTimeout: async (command: string) => {
        if (command.startsWith('sudo -n systemctl show argon-security-updates.service'))
          return ['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4];
        if (command.includes('/tmp/installer.lock') || command.includes('nohup ')) return ['', 0];
        const shell =
          `sudo() { "$@"; }; docker() { echo "$*" >> "$DOCKER_LOG"; }\n` +
          (interruptSetup ? 'sed() { echo "interrupted" >&2; return 73; }\n' : '');
        const result = spawnSync('/bin/bash', ['-c', shell + command], {
          encoding: 'utf8',
          env: { ...process.env, DOCKER_LOG: dockerLog },
        });
        return [result.stdout + result.stderr, result.status ?? 1];
      },
    };
    const server = new ServerAdmin(connection as any, {
      ipAddress: '127.0.0.1',
      sshUser: 'root',
      type: ServerType.LocalComputer,
      workDir: root,
    });

    try {
      await expect(server.startInstallerScript()).rejects.toThrow(
        'Could not prepare server configuration: interrupted',
      );

      interruptSetup = false;
      await server.startInstallerScript();
      const loaded = spawnSync(
        '/bin/bash',
        [
          '-c',
          '. "$1"; printf "%s\\n" "$COMPOSE_PROJECT_NAME" "$BITCOIN_P2P_PORT" "$ARGON_P2P_PORT" "$DATA_DIR"',
          'bash',
          envPath,
        ],
        { encoding: 'utf8' },
      );
      expect(loaded.status).toBe(0);
      expect(loaded.stdout.trimEnd().split('\n')).toEqual([
        'existing-install',
        '18499',
        '30400',
        Path.join(vmFolder, 'app/data'),
      ]);
      expect(fs.readFileSync(dockerLog, 'utf8')).toContain(
        'network connect --alias notary.localhost existing-install-net test-notary',
      );
    } finally {
      devEnv.mockRestore();
      getVmFolder.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it('rejects an invalid existing Docker Compose project name', async () => {
  const connection = {
    isDockerHostProxy: false,
    runCommandWithTimeout: vi
      .fn()
      .mockResolvedValueOnce(['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4])
      .mockResolvedValueOnce(['COMPOSE_PROJECT_NAME=$(touch /tmp/injected)\n', 0]),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await expect(server.startInstallerScript()).rejects.toThrow('Invalid Docker Compose project name');
  expect(connection.runCommandWithTimeout).toHaveBeenCalledTimes(2);
});

it.skipIf(process.platform === 'win32').each([ServerType.CustomServer, ServerType.LocalComputer])(
  'resyncs %s chain data after a failed cleanup while retaining bot storage and node keys',
  async type => {
    const root = fs.mkdtempSync(Path.join(tmpdir(), 'argon-resync-'));
    const argonDir = Path.join(root, 'data/argon');
    const chainsDir = Path.join(argonDir, 'chains');
    const bitcoinDir = Path.join(root, 'data/bitcoin');
    const hostVmFolder = Path.join(root, 'Desktop VM');
    const failureBin = Path.join(root, 'bin');
    fs.mkdirSync(chainsDir, { recursive: true });
    fs.mkdirSync(bitcoinDir, { recursive: true });
    fs.mkdirSync(failureBin);
    fs.writeFileSync(Path.join(failureBin, 'rm'), '#!/bin/sh\necho "Permission denied" >&2\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(Path.join(chainsDir, 'block'), 'chain data');
    fs.writeFileSync(Path.join(chainsDir, '.lock'), 'chain lock');
    fs.writeFileSync(Path.join(bitcoinDir, 'block'), 'bitcoin data');
    fs.writeFileSync(Path.join(argonDir, 'p2p.key'), 'synthetic node key');
    const bot = new DatabaseSync(Path.join(argonDir, 'bot.sqlite'));
    bot.exec("CREATE TABLE Earnings (amount TEXT); INSERT INTO Earnings VALUES ('123')");

    let failRemoval = true;
    const isLocal = type === ServerType.LocalComputer;
    const getVmFolder = vi.spyOn(ServerAdmin, 'virtualMachineFolder').mockResolvedValue(hostVmFolder);
    const connection = {
      isDockerHostProxy: isLocal,
      runCommandWithTimeout: async (command: string) => {
        if (command.includes('docker compose config')) {
          const chain = command.includes('bitcoin-node') ? 'bitcoin' : 'argon';
          const sourceRoot = isLocal ? Path.join(hostVmFolder, 'app') : root;
          return [Path.join(sourceRoot, 'data', chain), 0];
        }
        const result = spawnSync('/bin/bash', ['-c', 'sudo() { "$@"; }; docker() { :; }\n' + command], {
          encoding: 'utf8',
          env: { ...process.env, PATH: failRemoval ? `${failureBin}:${process.env.PATH}` : process.env.PATH },
        });
        return [result.stdout + result.stderr, result.status ?? 1];
      },
    };
    const server = new ServerAdmin(connection as any, {
      ipAddress: '127.0.0.1',
      sshUser: 'argon',
      type,
      workDir: root,
    });

    try {
      await expect(server.resyncMiner()).rejects.toThrow('Could not clean directory');
      expect(fs.readFileSync(Path.join(chainsDir, 'block'), 'utf8')).toBe('chain data');
      failRemoval = false;
      await server.resyncMiner();
      await server.resyncBitcoin();
      expect(fs.readdirSync(chainsDir)).toEqual([]);
      expect(fs.readdirSync(bitcoinDir)).toEqual([]);
      expect(fs.readFileSync(Path.join(argonDir, 'p2p.key'), 'utf8')).toBe('synthetic node key');
      expect(fs.existsSync(Path.join(argonDir, 'bot.sqlite'))).toBe(true);
      expect(bot.prepare('SELECT amount FROM Earnings').all()).toEqual([{ amount: '123' }]);
    } finally {
      getVmFolder.mockRestore();
      bot.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it('converts Windows VM directories for Docker bind mounts', async () => {
  const nativeDirectory = vi.spyOn(LocalMachine, 'directory').mockResolvedValue('C:\\test\\argon\\virtual-machine');
  try {
    expect(await ServerAdmin.virtualMachineFolder()).toBe('/c/test/argon/virtual-machine');
  } finally {
    nativeDirectory.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')(
  'imports current mining history and preserves its start frame for resync',
  async () => {
    const root = fs.mkdtempSync(Path.join(tmpdir(), 'argon-bot-state-'));
    const dataDir = Path.join(root, 'data/argon');
    const envPath = Path.join(root, 'config/.env.state');
    const jsonPath = Path.join(dataDir, 'bot-state.json');
    const dbPath = Path.join(dataDir, 'bot.sqlite');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(Path.dirname(envPath));
    fs.mkdirSync(Path.join(root, 'server'));
    fs.writeFileSync(envPath, 'OLDEST_FRAME_ID_TO_SYNC=150\nROUTER_RESTORE_KEY=unchanged\n');
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({ oldestFrameIdToSync: 158, hasMiningBids: true, hasMiningSeats: false }),
    );

    const connection = {
      runCommandWithTimeout: async (command: string) => {
        // The server runs GNU chmod. Translate --reference to the local equivalent on macOS.
        const setup =
          process.platform === 'darwin' ? 'chmod() { command chmod "$(stat -f %Lp "${1#--reference=}")" "$2"; }' : '';
        const result = spawnSync('/bin/bash', ['-c', `sudo() { "$@"; }\ndocker() { :; }\n${setup}\n${command}`], {
          env: { ...process.env, HOME: root },
          encoding: 'utf8',
        });
        return [result.stdout + result.stderr, result.status ?? 1];
      },
      uploadFileWithTimeout: async (content: string, path: string) =>
        fs.writeFileSync(Path.join(root, path.slice(2)), content),
    };
    const server = new ServerAdmin(connection as any, {
      ipAddress: '127.0.0.1',
      sshUser: 'root',
      type: ServerType.CustomServer,
      workDir: '~',
    });
    try {
      expect(await server.downloadConfigState()).toMatchObject({ hasMiningBids: true, hasMiningSeats: false });

      fs.writeFileSync(dbPath, 'unreadable database');
      await expect(server.resyncBot()).rejects.toThrow("Could not read the bot's saved state");
      expect(fs.readFileSync(dbPath, 'utf8')).toBe('unreadable database');
      fs.unlinkSync(dbPath);

      const versionPath = Path.join(dataDir, 'storage-version.json');
      fs.writeFileSync(versionPath, '{"version":-1}');
      expect(() => new Storage(dataDir)).toThrow('Unsupported bot JSON storage version');
      // Keep the WAL available to the read-only SQLite CLI on macOS.
      const database = new DatabaseSync(dbPath);
      try {
        database.exec('SELECT key FROM States');
        await expect(server.downloadConfigState()).rejects.toThrow('bot storage migration');
        await expect(server.resyncBot()).rejects.toThrow('bot storage migration');
        expect(fs.existsSync(jsonPath)).toBe(true);
      } finally {
        database.close();
      }
      fs.writeFileSync(versionPath, '{"version":2}');

      const storage = new Storage(dataDir);
      try {
        expect(fs.existsSync(jsonPath)).toBe(false);
        storage.updateBotState(state => (state.oldestFrameIdToSync = 0));
        const network = NetworkConfig.networkName;
        try {
          NetworkConfig.networkName = 'dev-docker';
          expect((await server.downloadConfigState()).oldestFrameIdToSync).toBe(0);
          NetworkConfig.networkName = 'mainnet';
          expect((await server.downloadConfigState()).oldestFrameIdToSync).toBe(150);
        } finally {
          NetworkConfig.networkName = network;
        }
        storage.updateBotState(state => {
          state.oldestFrameIdToSync = 211;
          state.hasMiningSeats = true;
        });
        // A stale JSON copy restored separately must not override the current SQLite state.
        fs.writeFileSync(jsonPath, JSON.stringify({ oldestFrameIdToSync: 158, hasMiningSeats: false }));
        expect(await server.downloadConfigState()).toMatchObject({ oldestFrameIdToSync: 211, hasMiningSeats: true });
        fs.unlinkSync(jsonPath);
        fs.writeFileSync(envPath, 'OLDEST_FRAME_ID_TO_SYNC=\nROUTER_RESTORE_KEY=unchanged\n');
        vi.spyOn(server, 'downloadBackup').mockResolvedValue(undefined);
        await server.resyncBot();
        expect(fs.existsSync(dbPath)).toBe(false);
        expect(fs.readFileSync(envPath, 'utf8')).toBe('OLDEST_FRAME_ID_TO_SYNC=211\nROUTER_RESTORE_KEY=unchanged\n');
      } finally {
        storage.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it('stops a bidding data resync when there is no recovery start frame to preserve', async () => {
  const connection = {
    runCommandWithTimeout: vi.fn(async (command: string) => {
      if (command.includes('bot-state.json')) return ['', 0] as const;
      if (command.includes('.env.state')) return ['OLDEST_FRAME_ID_TO_SYNC=\n', 0] as const;
      throw new Error(`Unexpected command: ${command}`);
    }),
    uploadFileWithTimeout: vi.fn(),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await expect(server.persistBotSyncStartFrame()).rejects.toThrow('no valid recovery start frame');
  expect(connection.uploadFileWithTimeout).not.toHaveBeenCalled();
});

it('rejects a failed bot stop before storage can be removed', async () => {
  const connection = { runCommandWithTimeout: vi.fn().mockResolvedValue(['Docker stop failed', 1]) };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await expect(server.stopBotDocker()).rejects.toThrow('Could not stop bot: Docker stop failed');
});

it('rejects contaminated Docker Compose output before an Argon resync', async () => {
  const connection = {
    runCommandWithTimeout: vi
      .fn()
      .mockResolvedValue(['time="2026-07-22T18:11:05Z" level=warning msg="UID is not set"\n/root/data/argon\n', 0]),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await expect(server.resyncMiner()).rejects.toThrow('Invalid data directory returned for argon-miner');
  expect(connection.runCommandWithTimeout).toHaveBeenCalledOnce();
});
