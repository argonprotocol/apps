import type { CollectAmounts } from '@argonprotocol/apps-core';
import { BaseTable } from './BaseTable.ts';
import { convertFromSqliteFields, toSqlParams } from '../Utils.ts';

export type IAccountCollectionRecord = {
  account: string;
  recipient: string;
  amounts: CollectAmounts;
  withheld?: CollectAmounts;
  blockNumber: number;
  blockHash: string;
  blockTime: Date;
  extrinsicIndex: number;
  collectionIndex: number;
  eventIndex?: number | null;
  frameId?: number | null;
  bitcoinEarningsByLiquid?: Record<number, bigint> | null;
};

export class AccountCollectionsTable extends BaseTable {
  public readonly state = this.getState(() => ({ revision: 0 }));

  public async insert(record: IAccountCollectionRecord): Promise<void> {
    const fields = Object.keys(record);
    const result = await this.db.execute(
      `INSERT INTO AccountCollections (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})
       ON CONFLICT(blockNumber, extrinsicIndex, collectionIndex) DO UPDATE SET
         eventIndex = COALESCE(AccountCollections.eventIndex, excluded.eventIndex),
         frameId = COALESCE(AccountCollections.frameId, excluded.frameId),
         withheld = COALESCE(AccountCollections.withheld, excluded.withheld)
       WHERE (AccountCollections.eventIndex IS NULL AND excluded.eventIndex IS NOT NULL)
          OR (AccountCollections.frameId IS NULL AND excluded.frameId IS NOT NULL)
          OR (AccountCollections.withheld IS NULL AND excluded.withheld IS NOT NULL)`,
      toSqlParams(Object.values(record)),
    );
    if (result.rowsAffected)
      this.db.afterCommit(() => {
        this.state.revision += 1;
      });
  }

  public async fetchAll(): Promise<IAccountCollectionRecord[]> {
    const rows = await this.db.select<IAccountCollectionRecord[]>(
      'SELECT * FROM AccountCollections ORDER BY blockNumber, extrinsicIndex, COALESCE(eventIndex, collectionIndex)',
    );
    return convertFromSqliteFields(rows, {
      json: ['amounts', 'withheld', 'bitcoinEarningsByLiquid'],
      date: ['blockTime'],
    });
  }

  public async recordBitcoinEarnings(record: IAccountCollectionRecord): Promise<void> {
    const result = await this.db.execute(
      `UPDATE AccountCollections SET bitcoinEarningsByLiquid = ?
       WHERE blockNumber = ? AND extrinsicIndex = ? AND collectionIndex = ? AND bitcoinEarningsByLiquid IS NULL`,
      toSqlParams([record.bitcoinEarningsByLiquid, record.blockNumber, record.extrinsicIndex, record.collectionIndex]),
    );
    if (result.rowsAffected)
      this.db.afterCommit(() => {
        this.state.revision += 1;
      });
  }
}

export function compareCollectionLocations(
  a: Pick<IAccountCollectionRecord, 'blockNumber'> &
    Partial<Pick<IAccountCollectionRecord, 'extrinsicIndex' | 'collectionIndex' | 'eventIndex'>>,
  b: Pick<IAccountCollectionRecord, 'blockNumber'> &
    Partial<Pick<IAccountCollectionRecord, 'extrinsicIndex' | 'collectionIndex' | 'eventIndex'>>,
): number {
  return (
    a.blockNumber - b.blockNumber ||
    (a.extrinsicIndex ?? Number.MAX_SAFE_INTEGER) - (b.extrinsicIndex ?? Number.MAX_SAFE_INTEGER) ||
    (a.eventIndex != null && b.eventIndex != null ? a.eventIndex - b.eventIndex : 0) ||
    (a.collectionIndex ?? Number.MAX_SAFE_INTEGER) - (b.collectionIndex ?? Number.MAX_SAFE_INTEGER)
  );
}
