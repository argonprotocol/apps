import { IServerStateRecord } from '../../interfaces/db/IServerStateRecord.ts';
import { BaseTable, IFieldTypes } from './BaseTable.ts';
import { convertFromSqliteFields, toSqlParams } from '../Utils.ts';
import type { IBlockHeaderInfo, IIndexerSpec } from '@argonprotocol/apps-core';

export enum SyncStateKeys {
  Server = 'Server',
  Wallet = 'Wallet',
  DisconnectedEthereumBalance = 'DisconnectedEthereumBalance',
  WalletHistory = 'WalletHistory',
  FinancialHistory = 'FinancialHistory',
  BondHistory = 'BondHistory',
  VaultRevenue = 'VaultRevenue',
  StabilizerBuys = 'StabilizerBuys',
  StabilizerBuyOpportunities = 'StabilizerBuyOpportunities',
}

export type IFinancialHistoryDomain = 'bonds' | 'bitcoin' | 'vaulting' | 'stabilizer';

type IWalletSyncState = Pick<
  IBlockHeaderInfo,
  'blockNumber' | 'blockHash' | 'blockTime' | 'parentHash' | 'isFinalized'
> & {
  isProcessed: boolean;
};

export interface ISyncSchemas {
  [SyncStateKeys.DisconnectedEthereumBalance]: { address: string; balances: Record<string, bigint> };
  [SyncStateKeys.StabilizerBuyOpportunities]: {
    accountId: string;
    buyPoolId?: string;
    bidFrame?: number;
  };
  [SyncStateKeys.StabilizerBuys]: {
    accountId: string;
    throughBlock: number;
    definitionVersion?: number;
    payoutRetryBlock?: number;
  };
  [SyncStateKeys.VaultRevenue]: {
    accountId: string;
    fromBlock: number;
    throughBlock: number;
  };
  [SyncStateKeys.Server]: IServerStateRecord;
  [SyncStateKeys.Wallet]: IWalletSyncState;
  [SyncStateKeys.WalletHistory]: {
    /** Confirmed coverage survives an incomplete rescan of the same scope and definition. */
    asOfBlock: number;
    /** Scan progress and holes describe repair work independently of confirmed coverage. */
    scannedThroughBlock?: number;
    gaps?: IIndexerSpec['/v2/activity/:address']['responseType']['coverage']['gaps'];
    addresses: string[];
    activityMasks: Record<string, number>;
    definitionVersion?: number;
    recoveryVersion?: number;
  };
  [SyncStateKeys.FinancialHistory]: {
    accountId: string;
    asOfBlock: number;
    definitionVersion?: number;
    recoveryVersions?: Partial<Record<IFinancialHistoryDomain, number>>;
    domains?: IFinancialHistoryDomain[];
    domainCheckpoints?: Partial<
      Record<
        IFinancialHistoryDomain,
        {
          asOfBlock: number;
          definitionVersion?: number;
          recoveryVersion?: number;
          partialRecovery?: boolean;
        }
      >
    >;
  };
  [SyncStateKeys.BondHistory]: {
    accountId: string;
    blockNumber: number;
    blockHash: string;
  };
}

export class SyncStateTable extends BaseTable {
  private fieldTypes: IFieldTypes = {
    json: ['state'],
    date: ['createdAt', 'updatedAt'],
  };

  public override async loadState(): Promise<void> {
    try {
      const record = await this.db.select<IServerStateRecord[]>(`SELECT * FROM ServerState LIMIT 1`, []);
      if (record.length > 0) {
        const serverState = convertFromSqliteFields<IServerStateRecord>(record[0], {
          json: [],
          date: [
            'createdAt',
            'insertedAt',
            'updatedAt',
            'botActivityLastUpdatedAt',
            'argonBlocksLastUpdatedAt',
            'bitcoinBlocksLastUpdatedAt',
          ],
        });
        await this.upsert(SyncStateKeys.Server, serverState);
        await this.db.execute(`DELETE FROM ServerState`, []);
      }
    } catch (err) {
      // Table might not exist yet
    }
  }

  public async upsert<KEY extends SyncStateKeys>(key: KEY, state: ISyncSchemas[KEY]): Promise<void> {
    await this.db.execute(
      `INSERT INTO SyncState (key, state) 
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET 
          state = excluded.state,
          updatedAt = CURRENT_TIMESTAMP`,
      toSqlParams([key, state]),
    );
  }

  public async get<KEY extends SyncStateKeys>(key: KEY): Promise<ISyncSchemas[KEY] | null> {
    const rawRecords = await this.db.select('SELECT state FROM SyncState WHERE key=? LIMIT 1', [key]);
    return convertFromSqliteFields<{ state: ISyncSchemas[KEY] }[]>(rawRecords, this.fieldTypes)[0]?.state ?? null;
  }

  public async saveDisconnectedEthereumBalance(address: string, balances: Record<string, bigint>): Promise<void> {
    const residue = Object.entries(balances).filter(([, value]) => value > 0n);
    const key = SyncStateKeys.DisconnectedEthereumBalance;
    if (residue.length) await this.upsert(key, { address, balances: Object.fromEntries(residue) });
    else await this.db.execute('DELETE FROM SyncState WHERE key = ?', [key]);
  }
}
