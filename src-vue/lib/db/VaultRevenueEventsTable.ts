import { shallowReactive } from 'vue';
import { BaseTable, type IFieldTypes } from './BaseTable';
import { convertFromSqliteFields, toSqlParams } from '../Utils';

export interface IVaultRevenueEventsRecord {
  id: number;
  amount: bigint;
  source: 'vaultCollect' | 'vaultBurn';
  frameId?: number;
  blockNumber: number;
  blockHash: string;
  blockTime?: Date;
  extrinsicIndex?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface IVaultRevenueEventsTableState {
  revision: number;
}

export class VaultRevenueEventsTable extends BaseTable {
  public readonly state = this.getState<IVaultRevenueEventsTableState>(() => shallowReactive({ revision: 0 }));

  private fields: IFieldTypes = {
    bigint: ['amount'],
    date: ['blockTime', 'createdAt', 'updatedAt'],
  };

  public get revision(): number {
    return this.state.revision;
  }

  public set revision(value: number) {
    this.state.revision = value;
  }

  public async insert(
    args: Omit<IVaultRevenueEventsRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IVaultRevenueEventsRecord | undefined> {
    const { amount, source, frameId, blockNumber, blockHash, blockTime, extrinsicIndex } = args;
    const records = await this.db.select<IVaultRevenueEventsRecord[]>(
      `INSERT INTO VaultRevenueEvents
        (amount, source, frameId, blockNumber, blockHash, blockTime, extrinsicIndex)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET
          amount = CASE
            WHEN VaultRevenueEvents.blockHash IS NOT excluded.blockHash THEN excluded.amount
            ELSE VaultRevenueEvents.amount
          END,
          blockHash = excluded.blockHash,
          blockTime = COALESCE(excluded.blockTime, VaultRevenueEvents.blockTime),
          extrinsicIndex = COALESCE(excluded.extrinsicIndex, VaultRevenueEvents.extrinsicIndex)
        WHERE VaultRevenueEvents.blockHash IS NOT excluded.blockHash
           OR (VaultRevenueEvents.blockTime IS NULL AND excluded.blockTime IS NOT NULL)
           OR (VaultRevenueEvents.extrinsicIndex IS NULL AND excluded.extrinsicIndex IS NOT NULL)
        RETURNING *;`,
      toSqlParams([amount, source, frameId, blockNumber, blockHash, blockTime, extrinsicIndex]),
    );
    const record = convertFromSqliteFields<IVaultRevenueEventsRecord[]>(records, this.fields)[0];
    if (record) {
      this.db.afterCommit(() => {
        this.revision += 1;
      });
    }
    return record;
  }

  public async fetchAll(): Promise<IVaultRevenueEventsRecord[]> {
    const records = await this.db.select<IVaultRevenueEventsRecord[]>(
      `SELECT * FROM VaultRevenueEvents
       ORDER BY blockNumber, id`,
    );
    return convertFromSqliteFields<IVaultRevenueEventsRecord[]>(records, this.fields);
  }
}
