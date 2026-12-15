import type { ICohortFrameRecord, IMiningCohortFrameFinancialRecord } from '../../interfaces/db/ICohortFrameRecord';
import { BaseTable } from './BaseTable';
import { convertFromSqliteFields, toSqliteBigInt } from '../Utils';
import { LRU } from 'tiny-lru';

export interface ICohortFramesTableState {
  cache: LRU<Partial<ICohortFrameRecord>>;
}

export class CohortFramesTable extends BaseTable {
  public readonly state = this.getState<ICohortFramesTableState>(() => ({
    cache: new LRU<Partial<ICohortFrameRecord>>(25),
  }));

  public async fetchFinancialHistory(fromFrameId = 0): Promise<IMiningCohortFrameFinancialRecord[]> {
    const records = await this.db.select<IMiningCohortFrameFinancialRecord[]>(
      `SELECT cf.*, COALESCE(f.microgonToArgonot, '[]') AS microgonToArgonot FROM CohortFrames cf
       JOIN Cohorts c ON c.id = cf.cohortId
       LEFT JOIN Frames f ON f.id = cf.frameId
       WHERE c.seatCountWon > 0 AND cf.cohortId >= ?
       ORDER BY cf.cohortId, cf.frameId`,
      [fromFrameId],
    );
    return convertFromSqliteFields(records, {
      bigint: ['micronotsMinedTotal', 'microgonsMinedTotal', 'microgonsMintedTotal', 'microgonFeesCollectedTotal'],
      bigintJson: ['microgonToArgonot'],
    });
  }

  public async insertOrUpdate(args: {
    frameId: number;
    cohortActivationFrameId: number;
    blocksMinedTotal: number;
    micronotsMinedTotal: bigint;
    microgonsMinedTotal: bigint;
    microgonsMintedTotal: bigint;
    microgonFeesCollectedTotal: bigint;
  }): Promise<void> {
    const {
      frameId,
      cohortActivationFrameId,
      blocksMinedTotal,
      micronotsMinedTotal,
      microgonsMinedTotal,
      microgonsMintedTotal,
      microgonFeesCollectedTotal,
    } = args;
    const cacheKey = `${frameId}:${cohortActivationFrameId}`;
    const cache = this.state.cache.get(cacheKey);
    if (
      cache?.blocksMinedTotal === blocksMinedTotal &&
      cache.micronotsMinedTotal === micronotsMinedTotal &&
      cache.microgonsMinedTotal === microgonsMinedTotal &&
      cache.microgonsMintedTotal === microgonsMintedTotal &&
      cache.microgonFeesCollectedTotal === microgonFeesCollectedTotal
    ) {
      return;
    }
    await this.db.execute(
      `INSERT INTO CohortFrames (
          frameId, cohortId, blocksMinedTotal, micronotsMinedTotal, microgonsMinedTotal, microgonsMintedTotal, microgonFeesCollectedTotal
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?
        ) ON CONFLICT(frameId, cohortId) DO UPDATE SET 
          blocksMinedTotal = excluded.blocksMinedTotal, 
          micronotsMinedTotal = excluded.micronotsMinedTotal, 
          microgonsMinedTotal = excluded.microgonsMinedTotal, 
          microgonsMintedTotal = excluded.microgonsMintedTotal,
          microgonFeesCollectedTotal = excluded.microgonFeesCollectedTotal
      `,
      [
        frameId,
        cohortActivationFrameId,
        blocksMinedTotal,
        toSqliteBigInt(micronotsMinedTotal),
        toSqliteBigInt(microgonsMinedTotal),
        toSqliteBigInt(microgonsMintedTotal),
        toSqliteBigInt(microgonFeesCollectedTotal),
      ],
    );
    this.db.afterCommit(() =>
      this.state.cache.set(cacheKey, {
        frameId,
        cohortId: cohortActivationFrameId,
        blocksMinedTotal,
        micronotsMinedTotal,
        microgonsMinedTotal,
        microgonsMintedTotal,
        microgonFeesCollectedTotal,
      }),
    );
  }
}
