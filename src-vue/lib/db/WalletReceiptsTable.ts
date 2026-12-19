import type { IWalletTransferRecord } from './WalletTransfersTable.ts';
import { BaseTable } from './BaseTable.ts';
import { convertFromSqliteFields, toSqlParams } from '../Utils.ts';

export interface IWalletReceipt {
  blockHash: string;
  blockNumber: number;
  blockTime: Date;
  eventIndex: number;
  entryIndex: number;
  recipient: string;
  currency: IWalletTransferRecord['currency'];
  amount: bigint;
  source: 'bitcoinMint' | 'miningReward' | 'miningMint';
  extrinsicIndex?: number;
  sourceJson?: { utxoId?: number; lockId?: number; fissionId?: number };
}

export class WalletReceiptsTable extends BaseTable {
  public readonly state = this.getState(() => ({ revision: 0 }));

  public async insert(record: IWalletReceipt): Promise<void> {
    const fields = Object.keys(record);
    const result = await this.db.execute(
      `INSERT INTO WalletReceipts (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`,
      toSqlParams(Object.values(record)),
    );
    if (result.rowsAffected)
      this.db.afterCommit(() => {
        this.state.revision += 1;
      });
  }

  public async fetchAll(): Promise<IWalletReceipt[]> {
    const rows = await this.db.select<IWalletReceipt[]>(
      'SELECT * FROM WalletReceipts ORDER BY blockNumber DESC, eventIndex DESC, entryIndex DESC',
    );
    return convertFromSqliteFields(rows, { bigint: ['amount'], date: ['blockTime'], json: ['sourceJson'] });
  }
}
