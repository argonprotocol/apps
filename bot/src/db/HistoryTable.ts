import {
  convertFromSqliteFields,
  toSqliteParams,
  toSqliteValue,
  type IBotActivity,
  type IHistoryFile,
} from '@argonprotocol/apps-core';
import { BaseTable } from './BaseTable.ts';

export class HistoryTable extends BaseTable {
  public get(frameId: number, activityLimit = -1): IHistoryFile {
    const frame = this.db.sql.prepare('SELECT lastModifiedAt FROM HistoryFrames WHERE frameId = ?').get(frameId);
    return {
      activities: this.db.sql
        .prepare(
          `
      SELECT id, tick, blockNumber, frameId, type, dataJson AS data
      FROM (
        SELECT sequence, id, tick, blockNumber, frameId, type, dataJson
        FROM BotActivities
        WHERE historyFrameId = ?
        ORDER BY sequence DESC
        LIMIT ?
      )
      ORDER BY sequence
    `,
        )
        .all(frameId, activityLimit)
        .map(row => {
          const activity = convertFromSqliteFields<IBotActivity>(row, { json: ['data'] });
          if (activity.blockNumber == null) delete activity.blockNumber;
          if (activity.frameId == null) delete activity.frameId;
          return activity;
        }),
      preparedBidMaxima: this.getBidMaxima(frameId),
      ...(frame?.lastModifiedAt ? { lastModifiedAt: new Date(String(frame.lastModifiedAt)) } : {}),
    };
  }

  public append(frameId: number, activities: IBotActivity[], lastModifiedAt = new Date()): void {
    this.db.transaction(() => {
      this.db.sql
        .prepare(
          `
      INSERT OR REPLACE INTO HistoryFrames (
        frameId,
        lastModifiedAt
      ) VALUES (
        ?,
        ?
      )
    `,
        )
        .run(frameId, lastModifiedAt.toISOString());
      const insert = this.db.sql.prepare(`
      INSERT INTO BotActivities (
        historyFrameId,
        id,
        tick,
        blockNumber,
        frameId,
        type,
        dataJson
      ) VALUES (
        $historyFrameId,
        $id,
        $tick,
        $blockNumber,
        $frameId,
        $type,
        $dataJson
      )
    `);
      for (const activity of activities) {
        const { data, ...record } = activity;
        insert.run(
          toSqliteParams({
            ...record,
            historyFrameId: frameId,
            frameId: record.frameId ?? null,
            blockNumber: record.blockNumber ?? null,
            dataJson: data,
          }),
        );
      }
      this.db.changed({ data: 'history', frameId });
    });
  }

  public updateActivities(frameId: number, update: (activity: IBotActivity) => boolean): void {
    this.db.transaction(() => {
      const rows = this.db.sql
        .prepare(
          `
        SELECT sequence, id, tick, blockNumber, frameId, type, dataJson AS data
        FROM BotActivities
        WHERE historyFrameId = ?
        ORDER BY sequence
      `,
        )
        .all(frameId);
      const save = this.db.sql.prepare(`
        UPDATE BotActivities
        SET dataJson = ?
        WHERE sequence = ?
      `);

      let changed = false;
      for (const row of rows) {
        const activity = convertFromSqliteFields<IBotActivity>(row, { json: ['data'] });
        if (!update(activity)) continue;
        save.run(toSqliteValue(activity.data), row.sequence);
        changed = true;
      }

      if (!changed) return;
      this.db.sql
        .prepare(
          `
        UPDATE HistoryFrames
        SET lastModifiedAt = ?
        WHERE frameId = ?
      `,
        )
        .run(new Date().toISOString(), frameId);
      this.db.changed({ data: 'history', frameId });
    });
  }

  public getBidMaxima(frameId: number): Record<string, bigint> {
    return Object.fromEntries(
      this.db.sql
        .prepare('SELECT commitmentHash, maxMicrogonsPerSeat FROM PreparedBidMaxima WHERE activationFrameId = ?')
        .all(frameId)
        .map(x => [String(x.commitmentHash), BigInt(String(x.maxMicrogonsPerSeat))]),
    );
  }

  public saveBidMaxima(frameId: number, maxima: Record<string, bigint>): void {
    this.db.transaction(() => {
      this.db.sql
        .prepare(
          `
      INSERT OR REPLACE INTO HistoryFrames (
        frameId,
        lastModifiedAt
      ) VALUES (
        ?,
        ?
      )
    `,
        )
        .run(frameId, new Date().toISOString());
      const insert = this.db.sql.prepare(`
      INSERT OR REPLACE INTO PreparedBidMaxima (
        activationFrameId,
        commitmentHash,
        maxMicrogonsPerSeat
      ) VALUES (
        ?,
        ?,
        ?
      )
    `);
      for (const [hash, amount] of Object.entries(maxima)) insert.run(frameId, hash, amount.toString());
      this.db.changed({ data: 'history', frameId });
    });
  }
}
