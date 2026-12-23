import { expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as Path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../lib/Db.ts';
import { createTestDb } from './helpers/db.ts';

const native = vi.hoisted(() => ({ configDir: '', invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/path', () => ({
  appConfigDir: async () => native.configDir,
  basename: async (path: string) => Path.basename(path),
  dirname: async (path: string) => Path.dirname(path),
  join: async (...paths: string[]) => Path.join(...paths),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: async (path: string) => fs.existsSync(path),
  readDir: async (path: string) =>
    fs.readdirSync(path, { withFileTypes: true }).map(entry => ({
      name: entry.name,
      isFile: entry.isFile(),
      isDirectory: entry.isDirectory(),
      isSymlink: entry.isSymbolicLink(),
    })),
}));

it('removes plaintext credentials and residual bytes from old backups without changing the active database', async () => {
  const root = fs.mkdtempSync(Path.join(tmpdir(), 'argon-backup-credentials-'));
  native.configDir = Path.join(root, 'com.argon.desktop.local');
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: native.invoke } });
  const operationsDir = Path.join(root, 'com.argon.operations.local');
  const pools = new Map<string, DatabaseSync>();
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const livePath = Path.join(native.configDir, Db.relativePath);
  fs.mkdirSync(Path.dirname(livePath), { recursive: true });
  const initial = await createTestDb(livePath);
  await initial.configTable.insertOrReplace({ digitalOceanAccount: JSON.stringify({ apiKey: 'do_live_fixture' }) });
  await initial.close();

  const closedBackups = new Set<string>();
  let releaseBackup: (() => void) | undefined;
  let holdFirstBackup = true;
  let failVacuum = false;
  let vacuumCount = 0;

  // Adapt only native SQL transport; the production plugin, startup, enumeration and cleanup SQL run unchanged.
  native.invoke.mockImplementation(async (command, args) => {
    if (command === 'sql_start_transaction_session') return;
    if (command === 'plugin:sql|load') {
      const path = args.db as string;
      const filename = Path.resolve(native.configDir, path.slice('sqlite:'.length));
      if (args.options?.autoCreate === false && !fs.existsSync(filename)) throw new Error('Missing backup');
      if (filename.includes('database-backups') && holdFirstBackup) {
        holdFirstBackup = false;
        await new Promise<void>(resolve => {
          releaseBackup = resolve;
        });
      }
      if (!pools.has(path)) {
        const database = new DatabaseSync(filename);
        database.exec('PRAGMA secure_delete=OFF');
        pools.set(path, database);
      }
      return path;
    }
    if (command === 'plugin:sql|close') {
      for (const [path, database] of pools) {
        if (args.db && path !== args.db) continue;
        database.close();
        pools.delete(path);
        if (path.includes('database-backups')) closedBackups.add(path);
      }
      return true;
    }
    const database = pools.get(args.db)!;
    if (command === 'plugin:sql|select') return database.prepare(args.query).all(...args.values);
    if (args.query === 'VACUUM') {
      vacuumCount += 1;
      if (failVacuum) {
        failVacuum = false;
        throw new Error('Interrupted backup rewrite');
      }
    }
    const result = database.prepare(args.query).run(...args.values);
    if (command === 'plugin:sql|execute') return [Number(result.changes), Number(result.lastInsertRowid)];
    if (command === 'sql_execute_write') return { rowsAffected: Number(result.changes) };
    throw new Error(`Unexpected native command: ${command}`);
  });

  const backups: { path: string; tokens: string[]; mode: string }[] = [];
  const locations = [
    [native.configDir, 'mainnet', 'one', 'database.sqlite', 'delete'],
    [native.configDir, 'testnet', 'two', 'database-before-mnemonic-import-20261119.sqlite', 'wal'],
    [operationsDir, 'mainnet', 'three', 'database.sqlite', 'persist'],
    [operationsDir, 'testnet', 'four', 'database-before-mnemonic-import-20261120.sqlite', 'deleted'],
  ];
  try {
    for (const [appDir, network, instance, filename, mode] of locations) {
      const directory = Path.join(appDir, network, instance, 'database-backups', '2.8.0');
      fs.mkdirSync(directory, { recursive: true });
      const backupPath = Path.join(directory, filename);
      const sourcePath = mode === 'wal' ? Path.join(root, 'wal-source.sqlite') : backupPath;
      const source = new DatabaseSync(sourcePath);
      source.exec('CREATE TABLE Config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      if (mode === 'wal') source.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
      if (mode === 'persist') source.exec('PRAGMA journal_mode=PERSIST');
      source.exec('PRAGMA secure_delete=OFF');
      const tokens = ['do_', 'dop_v1_', 'do_', 'dop_v1_', 'do_'].map(
        (prefix, index) => `${prefix}synthetic_${instance}_${index}`,
      );
      const records = {
        serverCreation: { digitalOcean: { apiKey: tokens[0] } },
        serverAdd: { digitalOcean: { encryptedApiKey: tokens[1] } },
        digitalOceanAccount: { apiKey: tokens[2], encryptedApiKey: 'encrypted-fixture' },
        servers: {
          activeId: 'initial',
          records: [
            {
              id: 'initial',
              details: { ipAddress: '203.0.113.10' },
              serverAdd: { digitalOcean: { apiKey: tokens[3] } },
            },
          ],
        },
        serverReplacement: { serverAdd: { digitalOcean: { apiKey: tokens[4] } } },
        unrelated: { apiKey: 'do_unrelated_fixture', label: 'do_not_change' },
      };
      for (const [key, value] of Object.entries(records)) {
        source.prepare('INSERT INTO Config VALUES (?, ?)').run(key, JSON.stringify(value));
      }
      // An earlier release may already have removed a credential, leaving it in free database pages.
      const deletedToken = `dop_v1_synthetic_deleted_${instance}`;
      source
        .prepare('INSERT INTO Config VALUES (?, ?)')
        .run('discarded', JSON.stringify({ apiKey: deletedToken, padding: 'x'.repeat(12000) }));
      source.exec("DELETE FROM Config WHERE key = 'discarded'");
      tokens.push(deletedToken);
      if (mode === 'deleted') {
        source.exec("DELETE FROM Config WHERE key <> 'unrelated'");
      }
      if (mode === 'wal') {
        fs.copyFileSync(sourcePath, backupPath);
        fs.copyFileSync(`${sourcePath}-wal`, `${backupPath}-wal`);
      }
      source.close();
      backups.push({ path: backupPath, tokens, mode });
      const before = ['', '-wal', '-journal']
        .filter(suffix => fs.existsSync(backupPath + suffix))
        .map(suffix => fs.readFileSync(backupPath + suffix));
      expect(before.some(bytes => bytes.includes(deletedToken))).toBe(true);
    }
    const corruptDir = Path.join(native.configDir, 'mainnet', 'broken', 'database-backups', '2.0.0');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(Path.join(corruptDir, 'database.sqlite'), 'not a database');
    const unrelatedFile = Path.join(Path.dirname(backups[0].path), 'unrelated.sqlite');
    fs.writeFileSync(unrelatedFile, 'do_unrelated_file');
    if (process.platform !== 'win32') {
      fs.symlinkSync(
        livePath,
        Path.join(Path.dirname(backups[0].path), 'database-before-mnemonic-import-linked.sqlite'),
      );
      const linkedInstance = Path.join(Path.dirname(Path.dirname(livePath)), 'linked-instance');
      fs.mkdirSync(linkedInstance);
      fs.symlinkSync('..', Path.join(linkedInstance, 'database-backups'), 'dir');
    }

    const newToken = 'do_synthetic_added_after_cleanup';
    for (let launch = 0; launch < 4; launch += 1) {
      if (launch === 2) {
        const changed = new DatabaseSync(backups[0].path);
        changed.prepare('UPDATE Config SET value = ? WHERE key = ?').run(
          JSON.stringify({
            apiKey: `${newToken}${'x'.repeat(12000)}${newToken}`,
            encryptedApiKey: 'encrypted-fixture',
          }),
          'digitalOceanAccount',
        );
        changed.close();
        failVacuum = true;
      }
      closedBackups.clear();
      vacuumCount = 0;
      let loaded = false;
      const loading = Db.load().then(db => {
        loaded = true;
        return db;
      });
      if (launch === 0) {
        await vi.waitFor(() => expect(releaseBackup).toBeTypeOf('function'));
        expect(loaded).toBe(true);
        releaseBackup!();
      }
      const live = await loading;
      expect(await live.configTable.fetchAllAsObject()).toMatchObject({
        digitalOceanAccount: JSON.stringify({ apiKey: 'do_live_fixture' }),
      });
      await vi.waitFor(() => expect(closedBackups.size).toBe(backups.length + 1));
      expect(vacuumCount).toBe([4, 0, 1, 1][launch]);
      for (const { path, tokens, mode } of backups) {
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          if (!fs.existsSync(path + suffix)) continue;
          const bytes = fs.readFileSync(path + suffix);
          for (const token of tokens) expect(bytes.includes(token), `${Path.basename(path)}${suffix}`).toBe(false);
        }
        const cleaned = new DatabaseSync(path, { readOnly: true });
        const marker = cleaned.prepare("SELECT value FROM Config WHERE key = 'backupCredentialsRemoved'").get();
        if (launch === 2 && path === backups[0].path) expect(marker).toBeUndefined();
        else expect(marker).toEqual({ value: '1' });
        const rows = cleaned.prepare("SELECT key, value FROM Config WHERE key <> 'backupCredentialsRemoved'").all() as {
          key: string;
          value: string;
        }[];
        const saved = Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)]));
        expect(saved.unrelated).toEqual({ apiKey: 'do_unrelated_fixture', label: 'do_not_change' });
        if (mode === 'deleted') {
          expect(Object.keys(saved)).toEqual(['unrelated']);
        } else {
          expect(saved.digitalOceanAccount.apiKey).toBeUndefined();
          expect(saved.digitalOceanAccount.encryptedApiKey).toBe('encrypted-fixture');
          expect(saved.serverCreation).toEqual({ digitalOcean: {} });
          expect(saved.serverAdd).toEqual({ digitalOcean: {} });
          expect(saved.servers).toEqual({
            activeId: 'initial',
            records: [{ id: 'initial', details: { ipAddress: '203.0.113.10' }, serverAdd: { digitalOcean: {} } }],
          });
          expect(saved.serverReplacement.serverAdd).toEqual({ digitalOcean: {} });
        }
        expect(cleaned.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
        cleaned.close();
      }
      if (launch === 2) expect(fs.readFileSync(backups[0].path).includes(newToken)).toBe(true);
      if (launch === 3) expect(fs.readFileSync(backups[0].path).includes(newToken)).toBe(false);
      expect(fs.readFileSync(unrelatedFile, 'utf8')).toBe('do_unrelated_file');
      await live.close();
    }
    expect(warnings).toHaveBeenCalledWith(
      'Could not clean DigitalOcean credentials from database backup:',
      expect.stringContaining('broken'),
      expect.anything(),
    );
  } finally {
    releaseBackup?.();
    for (const pool of pools.values()) pool.close();
    pools.clear();
    warnings.mockRestore();
    native.invoke.mockReset();
    vi.unstubAllGlobals();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
