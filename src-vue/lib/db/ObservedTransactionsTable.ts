import type { ArgonApi, RuntimeEvent } from '@argonprotocol/apps-core';
import type { ITransactionRecord } from '../../interfaces/ITransactionRecord.ts';
import { BaseTable } from './BaseTable.ts';
import { convertFromSqliteFields, toSqlParams } from '../Utils.ts';

/** Finalized chain executions without a local submission record. */
export interface IObservedTransactionRecord
  extends Pick<ITransactionRecord, 'extrinsicHash' | 'extrinsicMethodJson'>,
    Partial<Pick<ITransactionRecord, 'txNonce' | 'txFeePlusTip' | 'txTip' | 'blockExtrinsicErrorJson'>> {
  id: number;
  extrinsicHex: string;
  accountAddress?: string;
  feePayerAddress?: string;
  runtimeVersionJson: ReturnType<ArgonApi['runtimeVersion']['toJSON']>;
  blockExtrinsicEventsJson: { event: RuntimeEvent; eventIndex: number }[];
  blockHeight: number;
  blockHash: string;
  blockTime: Date;
  blockExtrinsicIndex: number;
}

export class ObservedTransactionsTable extends BaseTable {
  public readonly state = this.getState(() => ({ revision: 0 }));

  public async fetchAll(): Promise<IObservedTransactionRecord[]> {
    const records = await this.db.select<IObservedTransactionRecord[]>(
      'SELECT * FROM ObservedTransactions ORDER BY blockHeight DESC, blockExtrinsicIndex DESC',
    );
    return convertFromSqliteFields(records, {
      bigint: ['txFeePlusTip', 'txTip'],
      date: ['blockTime'],
      json: ['extrinsicMethodJson', 'runtimeVersionJson', 'blockExtrinsicEventsJson', 'blockExtrinsicErrorJson'],
    });
  }

  public async insert(record: Omit<IObservedTransactionRecord, 'id'>): Promise<void> {
    const fields = Object.keys(record);
    const result = await this.db.execute(
      `INSERT INTO ObservedTransactions (${fields.join(', ')})
       SELECT ${fields.map(() => '?').join(', ')}
       WHERE NOT EXISTS (
         SELECT 1 FROM Transactions
         WHERE extrinsicHash = ? OR (blockHash = ? AND blockExtrinsicIndex = ?)
       )
       ON CONFLICT DO NOTHING`,
      toSqlParams([...Object.values(record), record.extrinsicHash, record.blockHash, record.blockExtrinsicIndex]),
    );
    if (result.rowsAffected) this.db.afterCommit(() => this.state.revision++);
  }
}
