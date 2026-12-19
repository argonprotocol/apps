import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { getClient } from '@argonprotocol/mainchain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocalMainnetManifest, type LocalMainnetManifest } from '../local-mainnet/manifest.ts';

vi.mock('@argonprotocol/mainchain', async importOriginal => ({
  ...(await importOriginal<typeof import('@argonprotocol/mainchain')>()),
  getClient: vi.fn(),
}));
vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(() => '12'.repeat(20)),
}));

const directories: string[] = [];
const originalArgv = process.argv;
afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('local mainnet baseline transfer', () => {
  it('selects the published app and finalized mainnet state', async () => {
    const directory = mkdtempSync(Path.join(tmpdir(), 'qualification-inputs-'));
    directories.push(directory);
    const { resolutions } = JSON.parse(readFileSync('package.json', 'utf8'));
    const mainchainVersion = resolutions['@argonprotocol/mainchain'];
    const mainchainHead = '34'.repeat(20);
    const metadataUrl = `https://registry.npmjs.org/@argonprotocol/mainchain/${encodeURIComponent(mainchainVersion)}`;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url !== metadataUrl) throw new Error(`Unexpected package metadata request: ${url}`);
      return Response.json({ gitHead: mainchainHead });
    });
    const blockHash = `0x${'ab'.repeat(32)}`;
    const disconnect = vi.fn();
    vi.mocked(getClient).mockResolvedValue({
      rpc: {
        chain: { getFinalizedHead: async () => ({ toHex: () => blockHash }) },
        state: { getRuntimeVersion: async () => ({ specVersion: { toNumber: () => 159 } }) },
      },
      disconnect,
    } as unknown as Awaited<ReturnType<typeof getClient>>);
    const environmentPath = Path.join(directory, 'environment');
    vi.stubEnv('RUNNER_TEMP', Path.join(directory, 'runner-temp'));
    vi.stubEnv('GITHUB_ENV', environmentPath);
    vi.stubEnv('GITHUB_STEP_SUMMARY', Path.join(directory, 'summary.md'));
    process.argv = [process.execPath, 'qualificationInputs.ts', '--output', Path.join(directory, 'run')];

    await import('../local-mainnet/qualificationInputs.ts');

    const releasedVersion = JSON.parse(readFileSync('release-channels/desktop-stable.json', 'utf8')).version;
    const environment = readFileSync(environmentPath, 'utf8');
    expect(environment).toContain(`PREVIOUS_APPS_REF=v${releasedVersion}\n`);
    expect(environment).toContain(`EXPECTED_PREVIOUS_APPS_HEAD=${'12'.repeat(20)}\n`);
    expect(environment).toContain(`MAINCHAIN_REF=${mainchainHead}\n`);
    expect(environment).toContain(`QUALIFICATION_BLOCK_HASH=${blockHash}\n`);
    expect(disconnect).toHaveBeenCalledOnce();

    // Execute the exact warmer command without workspace packages or generated clients.
    const buildWorkspace = Path.join(directory, 'build-workspace');
    const inputsDirectory = Path.join(buildWorkspace, 'e2e/local-mainnet');
    mkdirSync(inputsDirectory, { recursive: true });
    for (const path of ['package.json', 'release-channels/desktop-stable.json', 'server/.env.mainnet']) {
      mkdirSync(Path.dirname(Path.join(buildWorkspace, path)), { recursive: true });
      cpSync(path, Path.join(buildWorkspace, path));
    }
    cpSync(
      fileURLToPath(new URL('../local-mainnet/qualificationInputs.ts', import.meta.url)),
      Path.join(inputsDirectory, 'qualificationInputs.ts'),
    );
    const initialized = spawnSync('git', ['init', '--quiet', buildWorkspace], { encoding: 'utf8' });
    expect(initialized.status, initialized.stderr).toBe(0);
    const committed = spawnSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      ],
      { cwd: buildWorkspace, encoding: 'utf8' },
    );
    expect(committed.status, committed.stderr).toBe(0);
    const tagged = spawnSync('git', ['tag', `v${releasedVersion}`], { cwd: buildWorkspace, encoding: 'utf8' });
    expect(tagged.status, tagged.stderr).toBe(0);
    writeFileSync(environmentPath, '');
    const metadataMock = `
      globalThis.fetch = async url => {
        if (url !== ${JSON.stringify(metadataUrl)}) throw new Error('Unexpected package metadata request: ' + url);
        return Response.json({ gitHead: ${JSON.stringify(mainchainHead)} });
      };
    `;
    const build = spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(metadataMock)}`,
        'e2e/local-mainnet/qualificationInputs.ts',
        '--build-inputs',
      ],
      {
        cwd: buildWorkspace,
        env: { ...process.env, RUNNER_TEMP: directory, GITHUB_WORKSPACE: buildWorkspace, GITHUB_ENV: environmentPath },
        encoding: 'utf8',
      },
    );
    expect(build.status, build.stderr).toBe(0);
    const buildEnvironment = readFileSync(environmentPath, 'utf8');
    const previousAppsDirectory = Path.join(directory, 'qualification-build/previous-apps');
    expect(buildEnvironment).toContain(`PREVIOUS_APPS_DIRECTORY=${previousAppsDirectory}\n`);
    expect(buildEnvironment).toContain(`MAINCHAIN_DIRECTORY=${buildWorkspace}/.qualification-build/mainchain\n`);
    expect(buildEnvironment).toContain(`MAINCHAIN_REF=${mainchainHead}\n`);
    expect(buildEnvironment).toContain(`PREVIOUS_APPS_REF=v${releasedVersion}\n`);
    expect(buildEnvironment).not.toContain('QUALIFICATION_BLOCK_HASH');

    const publishedHead = spawnSync('git', ['rev-parse', `refs/tags/v${releasedVersion}^{commit}`], {
      cwd: buildWorkspace,
      encoding: 'utf8',
    });
    expect(publishedHead.status, publishedHead.stderr).toBe(0);
    expect(buildEnvironment).toContain(`EXPECTED_PREVIOUS_APPS_HEAD=${publishedHead.stdout.trim()}\n`);

    const checkout = spawnSync(
      'git',
      ['worktree', 'add', '--detach', previousAppsDirectory, publishedHead.stdout.trim()],
      {
        cwd: buildWorkspace,
        encoding: 'utf8',
      },
    );
    expect(checkout.status, checkout.stderr).toBe(0);
    const checkedOutHead = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: previousAppsDirectory,
      encoding: 'utf8',
    });
    expect(checkedOutHead.status, checkedOutHead.stderr).toBe(0);
    expect(checkedOutHead.stdout.trim()).toBe(publishedHead.stdout.trim());
  });

  it('resolves copied baseline databases relative to their manifest, not the preparation runner', () => {
    const source = mkdtempSync(Path.join(tmpdir(), 'qualification-baseline-source-'));
    const destination = mkdtempSync(Path.join(tmpdir(), 'qualification-baseline-copy-'));
    directories.push(source, destination);
    for (const name of ['chopsticks.sqlite', 'mainnet-activity-v2.db']) {
      const database = new DatabaseSync(Path.join(source, name));
      database.exec('CREATE TABLE Checkpoint (blockNumber INTEGER); INSERT INTO Checkpoint VALUES (100)');
      database.close();
    }
    const manifest: LocalMainnetManifest = {
      formatVersion: 1,
      network: 'mainnet',
      archive: {
        url: 'wss://rpc.argon.network',
        blockNumber: 100,
        blockHash: `0x${'12'.repeat(32)}`,
        deployedSpecVersion: 158,
        chopsticksDatabasePath: 'chopsticks.sqlite',
        sha256: createHash('sha256')
          .update(readFileSync(Path.join(source, 'chopsticks.sqlite')))
          .digest('hex'),
      },
      indexer: {
        blockNumber: 100,
        blockHash: `0x${'12'.repeat(32)}`,
        databasePath: 'mainnet-activity-v2.db',
        sha256: createHash('sha256')
          .update(readFileSync(Path.join(source, 'mainnet-activity-v2.db')))
          .digest('hex'),
      },
    };
    writeFileSync(Path.join(source, 'manifest.json'), JSON.stringify(manifest));
    cpSync(source, destination, { recursive: true });
    rmSync(source, { recursive: true });

    const restored = loadLocalMainnetManifest(Path.join(destination, 'manifest.json'));
    expect(restored.archive.chopsticksDatabasePath).toBe(realpathSync(Path.join(destination, 'chopsticks.sqlite')));
    expect(restored.indexer.databasePath).toBe(realpathSync(Path.join(destination, 'mainnet-activity-v2.db')));
    const database = new DatabaseSync(restored.indexer.databasePath, { readOnly: true });
    expect(database.prepare('SELECT blockNumber FROM Checkpoint').get()?.blockNumber).toBe(100);
    database.close();

    const verifyPath = fileURLToPath(new URL('../local-mainnet/qualificationInputs.ts', import.meta.url));
    const verified = spawnSync(
      process.execPath,
      ['--import', 'tsx', verifyPath, '--verify-baseline', Path.join(destination, 'manifest.json')],
      { encoding: 'utf8' },
    );
    expect(verified.status, verified.stderr).toBe(0);
    writeFileSync(restored.indexer.databasePath, 'damaged baseline');
    const corrupted = spawnSync(
      process.execPath,
      ['--import', 'tsx', verifyPath, '--verify-baseline', Path.join(destination, 'manifest.json')],
      { encoding: 'utf8' },
    );
    expect(corrupted.status).toBe(1);
    expect(corrupted.stderr).toContain('Baseline database checksum mismatch');
  });

  it('retains a failed phase duration and preserves its nonzero process status', () => {
    const directory = mkdtempSync(Path.join(tmpdir(), 'qualification-timing-'));
    directories.push(directory);
    const phasePath = fileURLToPath(new URL('../local-mainnet/runQualificationPhase.sh', import.meta.url));
    const summaryPath = Path.join(directory, 'summary.md');
    const result = spawnSync('bash', [phasePath, 'capture', 'bash', '-c', 'exit 7'], {
      encoding: 'utf8',
      env: { ...process.env, CI_TEMP_DIR: directory, GITHUB_STEP_SUMMARY: summaryPath },
    });
    expect(result.status, result.stderr).toBe(7);
    expect(readFileSync(Path.join(directory, 'phase-timings.tsv'), 'utf8')).toMatch(/^capture\t\d+\t7\n$/);
    expect(readFileSync(summaryPath, 'utf8')).toContain('(exit 7)');
  });
});
