import Path from 'node:path';
import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  createTypedEventEmitter,
  JsonExt,
  runSqliteMigrations,
  type IBidsFile,
  type IBotStateFile,
  type IEarningsFile,
  type IHistoryFile,
  type IMiningFrameDetail,
  type MiningFrames,
  type IMiningActivities,
} from '@argonprotocol/apps-core';
import { upgradeMiningCheckpoint } from './migrations/upgradeMiningCheckpoint.ts';
import { migrations } from './db/schema.ts';
import { StatesTable, defaultBotState } from './db/StatesTable.ts';
import { EarningsTable } from './db/EarningsTable.ts';
import { AuctionsTable } from './db/AuctionsTable.ts';
import { HistoryTable } from './db/HistoryTable.ts';
import { MiningFramesTable } from './db/MiningFramesTable.ts';

type StorageChange =
  | { data: 'bot-state' }
  | { data: 'bids'; cohortBiddingFrameId: number; cohortActivationFrameId: number }
  | { data: 'earnings'; frameId: number }
  | { data: 'history'; frameId: number }
  | { data: 'mining-frame'; frameId: number };

const jsonFrameDirectories = ['bot-earnings', 'bot-bids', 'bot-history', 'bot-mining-frames'];

export class Storage {
  public readonly events = createTypedEventEmitter<{ 'data:updated': (event: StorageChange, id?: string) => void }>();
  public readonly sql: DatabaseSync;
  public readonly states = new StatesTable(this);
  public readonly earnings = new EarningsTable(this);
  public readonly auctions = new AuctionsTable(this);
  public readonly history = new HistoryTable(this);
  public readonly frames = new MiningFramesTable(this);
  private pendingChanges?: Map<string, StorageChange>;

  constructor(private readonly basedir: string) {
    fs.mkdirSync(basedir, { recursive: true });
    this.sql = new DatabaseSync(this.getPath('bot.sqlite'));
    try {
      this.sql.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
      runSqliteMigrations(this.sql, migrations);
      this.importJson();
      this.cleanupJsonFiles();
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }

  public get version(): number {
    return this.states.get('StorageVersion')?.version ?? 0;
  }

  public getBotState(): IBotStateFile {
    return this.states.get('BotState') ?? defaultBotState();
  }

  public updateBotState(update: (state: IBotStateFile) => void): void {
    const state = this.getBotState();
    update(state);
    this.states.save('BotState', state);
  }

  public getMiningActivities(): IMiningActivities {
    return this.states.get('MiningActivities')!;
  }

  public updateMiningActivities(update: (state: IMiningActivities) => boolean | void): boolean {
    return this.transaction(() => {
      const state = this.getMiningActivities();
      if (update(state) === false) return false;
      this.states.save('MiningActivities', state);
      return true;
    });
  }

  public transaction<T>(fn: () => T): T {
    if (this.pendingChanges) return fn();
    this.sql.exec('BEGIN IMMEDIATE');
    const changes = new Map<string, StorageChange>();
    this.pendingChanges = changes;
    let result: T;
    try {
      result = fn();
      if (result && typeof result === 'object' && 'then' in result) {
        throw new Error('Storage.transaction callback must be synchronous.');
      }
      this.sql.exec('COMMIT');
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    } finally {
      this.pendingChanges = undefined;
    }
    for (const change of changes.values()) this.events.emit('data:updated', change);
    return result;
  }

  public changed(event: StorageChange): void {
    if (this.pendingChanges) {
      this.pendingChanges.set(JsonExt.stringify(event), event);
    } else {
      this.events.emit('data:updated', event);
    }
  }

  public migrate(miningFrames: MiningFrames): void {
    if (this.version >= 2) return;
    // Keep the existing checkpoint/mint repair, independently of the storage format import.
    this.transaction(() => {
      upgradeMiningCheckpoint(this, miningFrames);
      this.states.save('StorageVersion', { version: 2 });
    });
  }

  public close(): void {
    if (this.sql.isOpen) this.sql.close();
  }

  public getPath(path: string): string {
    return Path.join(this.basedir, path);
  }

  private importJson(): void {
    // Import and its marker commit together. A bad file leaves every original available for repair/retry.
    this.transaction(() => {
      if (!this.states.get('MiningActivities')) {
        const activitiesPath = this.getPath('mining-activities.json');
        let activities: IMiningActivities = { version: 1, revision: 0, biddingRulesRevision: 0 };
        if (fs.existsSync(activitiesPath)) {
          activities = this.readJson<IMiningActivities>(activitiesPath);
          if (activities.version !== 1) {
            throw new Error(
              'Unsupported mining activities storage version. Update the bot before importing this data.',
            );
          }
        }
        this.states.save('MiningActivities', activities);
      }
      if (this.states.get('JsonImport')?.complete) return;

      const statePath = this.getPath('bot-state.json');
      if (fs.existsSync(statePath)) {
        this.states.save('BotState', { ...defaultBotState(), ...this.readJson<IBotStateFile>(statePath) });
      }
      const versionPath = this.getPath('storage-version.json');
      if (fs.existsSync(versionPath)) {
        const version = this.readJson<{ version: number }>(versionPath);
        if (!Number.isInteger(version.version) || version.version < 0 || version.version > 2) {
          throw new Error('Unsupported bot JSON storage version. Update the bot before importing this data.');
        }
        this.states.save('StorageVersion', version);
      }

      for (const dir of jsonFrameDirectories) {
        const path = this.getPath(dir);
        if (!fs.existsSync(path)) continue;
        for (const filename of fs.readdirSync(path).sort()) {
          const match = /^frame-(\d+)(?:-(\d+))?\.json$/.exec(filename);
          if (!match) continue;
          const filePath = Path.join(path, filename);
          if (dir === 'bot-earnings') this.earnings.import(this.readJson<IEarningsFile>(filePath));
          if (dir === 'bot-bids') this.auctions.import(this.readJson<IBidsFile>(filePath));
          if (dir === 'bot-mining-frames') this.frames.saveDetail(this.readJson<IMiningFrameDetail>(filePath));
          if (dir === 'bot-history') {
            const history = this.readJson<IHistoryFile>(filePath);
            const frameId = Number(match[1]);
            this.history.saveBidMaxima(frameId, history.preparedBidMaxima ?? {});
            this.history.append(frameId, history.activities, history.lastModifiedAt);
          }
        }
      }
      const framesPath = this.getPath('miningFrames.json');
      if (fs.existsSync(framesPath)) this.frames.saveHistory(this.readJson(framesPath));
      this.states.save('JsonImport', { complete: true });
    });
  }

  private cleanupJsonFiles(): void {
    try {
      for (const name of ['bot-state.json', 'storage-version.json', 'miningFrames.json', 'mining-activities.json']) {
        fs.rmSync(this.getPath(name), { force: true });
      }
      for (const dir of jsonFrameDirectories) {
        const path = this.getPath(dir);
        if (!fs.existsSync(path) || !fs.lstatSync(path).isDirectory()) continue;
        for (const filename of fs.readdirSync(path)) {
          if (/^frame-\d+(?:-\d+)?\.json$/.test(filename)) fs.rmSync(Path.join(path, filename));
        }
        if (fs.readdirSync(path).length === 0) fs.rmdirSync(path);
      }
    } catch (error) {
      console.warn('Could not remove migrated bot JSON files. Cleanup will retry on the next start.', error);
    }
  }

  private readJson<T>(path: string): T {
    try {
      return JsonExt.parse<T>(fs.readFileSync(path, 'utf8'));
    } catch (error) {
      throw new Error(`Could not import bot data from ${path}. Repair the file and restart the bot.`, { cause: error });
    }
  }
}
