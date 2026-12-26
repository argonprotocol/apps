import { JsonExt, type IBotStateFile, type IMiningActivities } from '@argonprotocol/apps-core';
import { BaseTable } from './BaseTable.ts';

interface StateValues {
  BotState: IBotStateFile;
  MiningActivities: IMiningActivities;
  StorageVersion: { version: number };
  JsonImport: { complete: boolean };
}

export class StatesTable extends BaseTable {
  public get<K extends keyof StateValues>(key: K): StateValues[K] | undefined {
    const row = this.db.sql.prepare('SELECT valueJson FROM States WHERE key = ?').get(key);
    if (row) return JsonExt.parse<StateValues[K]>(String(row.valueJson));
  }

  public save<K extends keyof StateValues>(key: K, value: StateValues[K]): void {
    this.db.sql
      .prepare(
        `
      INSERT OR REPLACE INTO States (
        key,
        valueJson
      ) VALUES (
        ?,
        ?
      )
    `,
      )
      .run(key, JsonExt.stringify(value));
    if (key === 'BotState' || key === 'MiningActivities') this.db.changed({ data: 'bot-state' });
  }
}

export function defaultBotState(): IBotStateFile {
  return {
    hasMiningBids: false,
    hasMiningSeats: false,
    bidsLastModifiedAt: new Date(),
    earningsLastModifiedAt: new Date(),
    oldestFrameIdToSync: 0,
    lastProcessedBlockNumber: 0,
    lastProcessedBlockHash: '',
    lastFinalizedProcessedBlockNumber: 0,
    lastFinalizedProcessedBlockHash: '',
    currentFrameId: 0,
    finalizedFrameId: 0,
    currentTick: 0,
    syncProgress: 0,
  };
}
