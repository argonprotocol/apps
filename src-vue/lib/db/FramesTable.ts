import { BaseTable, IFieldTypes } from './BaseTable';
import { convertFromSqliteFields, convertSqliteBigInts, toSqlParams } from '../Utils';
import { NetworkConfig } from '@argonprotocol/apps-core';
import type { IFrameRecord } from '../../interfaces/db/IFrameRecord.ts';

export interface IFramesTableState {
  processedFrames: { [frameId: number]: boolean };
}

export class FramesTable extends BaseTable {
  public readonly state = this.getState<IFramesTableState>(() => ({ processedFrames: {} }));
  private fieldTypes: IFieldTypes = {
    boolean: ['isProcessed'],
    bigintJson: ['microgonToUsd', 'microgonToBtc', 'microgonToArgonot'],
    bigint: [
      'seatCostTotalFramed',
      'microgonsMinedTotal',
      'microgonsMintedTotal',
      'micronotsMinedTotal',
      'microgonFeesCollectedTotal',
    ],
  };

  public override async loadState(): Promise<void> {
    const processedFrames = await this.db.select<{ id: number }[]>(
      `SELECT id from Frames WHERE isProcessed = 1 ORDER BY id ASC`,
    );
    for (const frame of processedFrames) {
      this.state.processedFrames[frame.id] = true;
    }
  }

  public async insertOrUpdate(data: {
    id: number;
    firstTick: number;
    rewardTicksRemaining: number;
    firstBlockNumber: number;
    lastBlockNumber: number;
    microgonToUsd: bigint[];
    microgonToBtc: bigint[];
    microgonToArgonot: bigint[];
    progress: number;
  }): Promise<void> {
    const {
      id,
      firstTick,
      rewardTicksRemaining,
      firstBlockNumber,
      lastBlockNumber,
      microgonToUsd,
      microgonToBtc,
      microgonToArgonot,
      progress,
    } = data;
    await this.db.execute(
      `INSERT INTO Frames (
          id, firstTick, rewardTicksRemaining, firstBlockNumber, lastBlockNumber, microgonToUsd, microgonToBtc, microgonToArgonot,
          progress, isProcessed
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        ) ON CONFLICT(id) DO UPDATE SET 
          firstTick = excluded.firstTick,
          rewardTicksRemaining = excluded.rewardTicksRemaining, 
          firstBlockNumber = excluded.firstBlockNumber, 
          lastBlockNumber = excluded.lastBlockNumber, 
          microgonToUsd = excluded.microgonToUsd, 
          microgonToBtc = excluded.microgonToBtc, 
          microgonToArgonot = excluded.microgonToArgonot,
          progress = excluded.progress, 
          isProcessed = excluded.isProcessed
      `,
      toSqlParams([
        id,
        firstTick,
        rewardTicksRemaining,
        firstBlockNumber,
        lastBlockNumber,
        microgonToUsd,
        microgonToBtc,
        microgonToArgonot,
        progress,
        false,
      ]),
    );
    this.db.afterCommit(() => delete this.state.processedFrames[id]);
  }

  public async update(args: {
    id: number;
    allMinersCount: number;
    seatCountActive: number;
    seatCostTotalFramed: bigint;
    blocksMinedTotal: number;
    micronotsMinedTotal: bigint;
    microgonsMinedTotal: bigint;
    microgonsMintedTotal: bigint;
    microgonFeesCollectedTotal: bigint;
    isProcessed: boolean;
  }): Promise<void> {
    const {
      id,
      allMinersCount,
      seatCountActive,
      seatCostTotalFramed,
      blocksMinedTotal,
      micronotsMinedTotal,
      microgonsMinedTotal,
      microgonsMintedTotal,
      microgonFeesCollectedTotal,
      isProcessed,
    } = args;
    await this.db.execute(
      `UPDATE Frames SET 
        allMinersCount = ?,
        seatCountActive = ?, 
        seatCostTotalFramed = ?,
        blocksMinedTotal = ?,
        micronotsMinedTotal = ?,
        microgonsMinedTotal = ?,
        microgonsMintedTotal = ?,
        microgonFeesCollectedTotal = ?,
        isProcessed = ? 
      WHERE id = ?`,
      toSqlParams([
        allMinersCount,
        seatCountActive,
        seatCostTotalFramed,
        blocksMinedTotal,
        micronotsMinedTotal,
        microgonsMinedTotal,
        microgonsMintedTotal,
        microgonFeesCollectedTotal,
        isProcessed,
        id,
      ]),
    );
    this.db.afterCommit(() => {
      if (isProcessed) this.state.processedFrames[id] = true;
      else delete this.state.processedFrames[id];
    });
  }

  public async fetchLastProcessedFrame(): Promise<number> {
    const latest = await this.db.select<{ maxId: number }[]>(
      'SELECT MAX(id) as maxId FROM Frames WHERE isProcessed = 1',
    );
    return latest[0]?.maxId || 0;
  }

  public async fetchProcessedFrameIdsSince(frameId: number, limit: number): Promise<number[]> {
    const frames = await this.db.select<{ id: number }[]>(
      'SELECT id FROM Frames WHERE id >= ? AND isProcessed = 1 ORDER BY id ASC LIMIT ?',
      [frameId, limit],
    );
    return frames.map(frame => frame.id);
  }

  public async fetchExistingCompleteSince(frameId: number, limit = 10): Promise<number[]> {
    if (this.state.processedFrames[frameId]) {
      const completedFrames = [];

      for (let id = frameId; id < frameId + limit + 1; id++) {
        if (!this.state.processedFrames[id]) {
          break;
        }
        completedFrames.push(id);
      }
      return completedFrames;
    }

    const frames = await this.db.select<{ id: number }[]>(
      'SELECT id FROM Frames WHERE id >= ? AND isProcessed = 1 ORDER BY id ASC LIMIT ?',
      [frameId, limit + 1],
    );
    return frames.map(frame => frame.id);
  }

  public async fetchArgonotPricesNearFrame(
    frameId: number,
    range = NetworkConfig.framesPerCohort,
  ): Promise<{ id: number; microgonToArgonot: bigint[] }[]> {
    const records = await this.db.select<{ id: number; microgonToArgonot: string }[]>(
      `SELECT id, microgonToArgonot
      FROM Frames
      WHERE id BETWEEN ? AND ?
      ORDER BY id ASC`,
      [frameId - range, frameId + range],
    );
    return convertFromSqliteFields(records, this.fieldTypes);
  }

  public async fetchFinancialArgonotPrices(fromFrameId = 0): Promise<Pick<IFrameRecord, 'id' | 'microgonToArgonot'>[]> {
    const records = await this.db.select<Pick<IFrameRecord, 'id' | 'microgonToArgonot'>[]>(
      'SELECT id, microgonToArgonot FROM Frames WHERE isProcessed = 1 AND id >= ? ORDER BY id',
      [fromFrameId],
    );
    return convertFromSqliteFields(records, this.fieldTypes);
  }

  public async fetchHistory(fromFrameId = 0): Promise<IFrameRecord[]> {
    const records = await this.db.select<IFrameRecord[]>('SELECT * FROM Frames WHERE id >= ? ORDER BY id ASC', [
      fromFrameId,
    ]);
    return convertFromSqliteFields(records, this.fieldTypes);
  }

  public async fetchProcessedCount(): Promise<number> {
    const [result] = await this.db.select<[{ count: number }]>(
      'SELECT COUNT(*) as count FROM Frames WHERE isProcessed = 1',
    );
    return result.count;
  }
}
