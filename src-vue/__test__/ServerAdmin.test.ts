import { expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as Path from 'node:path';
import { InstallStepKey, ServerType } from '../interfaces/IConfig.ts';
import { ServerAdmin, BiddingRulesUpgradeRequiredError } from '../lib/ServerAdmin.ts';
import { Config } from '../lib/Config.ts';
import { JsonExt } from '@argonprotocol/apps-core';
import { DEPLOY_ENV_FILE } from '../lib/Env.ts';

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
      if (command === 'cat /root/data/argon/bot-state.json 2>/dev/null || true') {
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
  'keeps the deployment configuration valid when preparation fails and a new installer retries',
  async () => {
    const workDir = fs.mkdtempSync(Path.join(tmpdir(), 'argon-env-upgrade-'));
    try {
      const serverDir = Path.join(workDir, 'server');
      fs.mkdirSync(serverDir);
      const envPath = Path.join(serverDir, '.env');
      const env = 'COMPOSE_PROJECT_NAME=mainnet-existing\nGATEWAY_PORT=443\n';
      fs.writeFileSync(envPath, env);
      fs.writeFileSync(Path.join(serverDir, DEPLOY_ENV_FILE), 'ARGON_CHAIN=dev-docker\n');
      let failCopy = true;
      let installerStarted = false;
      const connection = {
        isDockerHostProxy: false,
        runCommandWithTimeout: async (command: string) => {
          if (command.includes('nohup')) {
            installerStarted = true;
            return ['', 0] as [string, number];
          }
          if (command.includes('/tmp/installer.lock')) return ['', 0] as [string, number];
          // Fail after cp has written its destination, at the real filesystem boundary.
          const script = failCopy ? `cp() { command cp "$@"; return 1; }\n${command}` : command;
          const result = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8' });
          return [result.stdout + result.stderr, result.status ?? 1] as [string, number];
        },
      };
      const details = { ipAddress: '203.0.113.10', sshUser: 'root', type: ServerType.CustomServer, workDir };
      const server = new ServerAdmin(connection as any, details);
      const preparation = server.startInstallerScript().catch(error => error as Error);

      const failure = await preparation;
      expect(fs.readFileSync(envPath, 'utf8')).toBe(env);
      expect(failure).toBeInstanceOf(Error);
      expect(installerStarted).toBe(false);

      failCopy = false;
      const resumedServer = new ServerAdmin(connection as any, details);
      await resumedServer.startInstallerScript();
      expect(fs.readFileSync(envPath, 'utf8')).toContain('COMPOSE_PROJECT_NAME=mainnet-existing\n');
      expect(fs.readFileSync(envPath, 'utf8')).toContain('GATEWAY_CERTBOT_HTTP_PORT=80\n');
      expect(installerStarted).toBe(true);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  },
);

it('reads the Docker Compose project name from the remote server', async () => {
  const connection = {
    runCommandWithTimeout: vi.fn().mockResolvedValue(['COMPOSE_PROJECT_NAME=mainnet-existing\n', 0]),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await expect(server.getComposeProjectName()).resolves.toBe('mainnet-existing');
  expect(connection.runCommandWithTimeout).toHaveBeenCalledWith('cat /root/server/.env 2>/dev/null || true', 10e3);
});

it('rejects an invalid existing Docker Compose project name', async () => {
  const connection = {
    isDockerHostProxy: false,
    runCommandWithTimeout: vi.fn().mockResolvedValueOnce(['COMPOSE_PROJECT_NAME=$(touch /tmp/injected)\n', 0]),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await expect(server.startInstallerScript()).rejects.toThrow('Invalid Docker Compose project name');
  expect(connection.runCommandWithTimeout).toHaveBeenCalledOnce();
});

it('resyncs only the Argon chain data directory', async () => {
  const connection = {
    runCommandWithTimeout: vi.fn().mockResolvedValueOnce(['/root/data/argon\n', 0]).mockResolvedValue(['', 0]),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await server.resyncMiner();

  expect(connection.runCommandWithTimeout).toHaveBeenCalledWith(
    'cd /root/server && sudo docker compose stop argon-miner',
    60e3,
  );
  expect(connection.runCommandWithTimeout).toHaveBeenCalledWith(
    'set -euo pipefail && sudo find "/root/data/argon/chains" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +',
    60e3,
  );
  expect(connection.runCommandWithTimeout).toHaveBeenCalledWith(
    'cd /root/server && sudo docker compose up argon-miner -d',
    60e3,
  );
  expect(connection.runCommandWithTimeout).not.toHaveBeenCalledWith(
    expect.stringContaining('"/root/data/argon"/*'),
    expect.any(Number),
  );
});

it.skipIf(process.platform === 'win32')(
  'removes the bot checkpoint and replay files without deleting other server data',
  async () => {
    const workDir = fs.mkdtempSync(Path.join(tmpdir(), 'argon-bot-reset-'));
    const dataDir = Path.join(workDir, 'data', 'argon');
    fs.mkdirSync(dataDir, { recursive: true });
    for (const name of [
      'bot-state.json',
      'bot-blocks.json.migrated',
      'bot.sqlite',
      'bot.sqlite-wal',
      'bot.sqlite-shm',
      'router.sqlite',
    ]) {
      fs.writeFileSync(Path.join(dataDir, name), 'data');
    }
    const connection = {
      runCommandWithTimeout: vi.fn(async (command: string) => {
        execFileSync('/bin/sh', ['-c', command.replace(/^sudo /, '')]);
        return ['', 0] as const;
      }),
    };
    const server = new ServerAdmin(connection as any, {
      ipAddress: '127.0.0.1',
      sshUser: 'root',
      type: ServerType.CustomServer,
      workDir,
    });

    try {
      await server.deleteBotStorageFiles();
      expect(fs.readdirSync(dataDir)).toEqual(['router.sqlite']);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  },
);

it('carries the bot recovery start frame across a bidding data resync', async () => {
  const botStatePath = '/root/data/argon/bot-state.json';
  const envPath = '/root/config/.env.state';
  const pendingPath = `${envPath}.resync`;
  const files = new Map([
    [botStatePath, JSON.stringify({ oldestFrameIdToSync: 211, hasMiningBids: true })],
    [envPath, 'OLDEST_FRAME_ID_TO_SYNC=\nROUTER_RESTORE_KEY=unchanged\n'],
  ]);
  const connection = {
    runCommandWithTimeout: vi.fn(async (command: string) => {
      if (command.startsWith('cat /root/data/argon/bot-state.json')) return [files.get(botStatePath) ?? '', 0] as const;
      if (command === `cat ${envPath}`) return [files.get(envPath) ?? '', 0] as const;
      if (command.startsWith('chmod --reference=') && command.includes(' && mv -- ')) {
        files.set(envPath, files.get(pendingPath)!);
        files.delete(pendingPath);
        return ['', 0] as const;
      }
      if (command.startsWith('sudo rm -rf ')) {
        files.delete(botStatePath);
        return ['', 0] as const;
      }
      throw new Error(`Unexpected command: ${command}`);
    }),
    uploadFileWithTimeout: vi.fn(async (contents: string, path: string) => {
      files.set(path, contents);
    }),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await server.persistBotSyncStartFrame();
  await server.deleteBotStorageFiles();

  expect(files.has(botStatePath)).toBe(false);
  expect(files.get(envPath)).toBe('OLDEST_FRAME_ID_TO_SYNC=211\nROUTER_RESTORE_KEY=unchanged\n');
  await expect(server.persistBotSyncStartFrame()).resolves.toBeUndefined();
});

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

it('fails a directory cleanup when files remain', async () => {
  const connection = {
    runCommandWithTimeout: vi
      .fn()
      .mockResolvedValueOnce(['', 0])
      .mockResolvedValueOnce(['/root/data/argon/chains/argon/db/full\n', 0]),
  };
  const server = new ServerAdmin(connection as any, {
    ipAddress: '127.0.0.1',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  });

  await expect(server.cleanDirectory('/root/data/argon/chains')).rejects.toThrow(
    'Directory was not fully cleaned: /root/data/argon/chains',
  );
});
