import { BaseTable, IFieldTypes } from './BaseTable';
import { convertFromSqliteFields, toSqlParams } from '../Utils';
import { LRU } from 'tiny-lru';

export interface IWalletTransferRecord {
  id: number;
  walletAddress: string;
  walletName: string;
  amount: bigint;
  currency: 'argon' | 'argonot';
  otherParty?: string;
  tokenGatewayCommitmentHash?: string;
  gatewayActivityNonce?: bigint;
  eventIndex?: number;
  transferType: 'transfer' | 'faucet' | 'tokenGateway' | 'ethereum';
  isInternal: boolean;
  extrinsicIndex: number;
  microgonsForArgonot: bigint;
  microgonsForUsd: bigint;
  blockNumber: number;
  blockHash: string;
  blockTime?: Date;
  createdAt: Date;
  updatedAt: Date;
}

// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
type IWalletTransferRecordKey = keyof IWalletTransferRecord & string;

export interface IWalletTransfersTableState {
  revision: number;
  argonotCustodyRevision: number;
  argonotCustodyCache: LRU<{
    revision: number;
    promise: Promise<IWalletTransferRecord[]>;
  }>;
}

export class WalletTransfersTable extends BaseTable {
  public readonly state = this.getState<IWalletTransfersTableState>(() => ({
    revision: 0,
    argonotCustodyRevision: 0,
    argonotCustodyCache: new LRU(10),
  }));
  private bigIntFields: IWalletTransferRecordKey[] = [
    'amount',
    'microgonsForArgonot',
    'microgonsForUsd',
    'gatewayActivityNonce',
  ];
  private dateFields: IWalletTransferRecordKey[] = ['blockTime', 'createdAt', 'updatedAt'];
  private jsonFields: IWalletTransferRecordKey[] = [];
  private booleanFields: IWalletTransferRecordKey[] = ['isInternal'];

  public get revision(): number {
    return this.state.revision;
  }

  public set revision(value: number) {
    this.state.revision = value;
  }

  public get argonotCustodyRevision(): number {
    return this.state.argonotCustodyRevision;
  }

  public set argonotCustodyRevision(value: number) {
    this.state.argonotCustodyRevision = value;
  }

  private get fields(): IFieldTypes {
    return {
      bigint: this.bigIntFields,
      date: this.dateFields,
      json: this.jsonFields,
      boolean: this.booleanFields,
    };
  }

  public async fetchAll(): Promise<IWalletTransferRecord[]> {
    const records = await this.db.select<any[]>('SELECT * FROM WalletTransfers ORDER BY id DESC');
    return convertFromSqliteFields(records, this.fields);
  }

  public async fetchByWalletAddress(address: string): Promise<IWalletTransferRecord[]> {
    const records = await this.db.select<any[]>(
      'SELECT * FROM WalletTransfers WHERE walletAddress = ? ORDER BY blockNumber DESC, id DESC',
      toSqlParams([address]),
    );
    return convertFromSqliteFields(records, this.fields);
  }

  public async fetchArgonotCustody(addresses: readonly string[]): Promise<IWalletTransferRecord[]> {
    if (!addresses.length) return [];

    const scope = [...new Set(addresses)].sort();
    return this.loadArgonotCustody(`wallets:${scope.join(',')}`, async () => {
      const records: IWalletTransferRecord[] = [];
      for (let index = 0; index < scope.length; index += 500) {
        const batch = scope.slice(index, index + 500);
        const placeholders = batch.map(() => '?').join(', ');
        const rows = await this.db.select<any[]>(
          `SELECT * FROM WalletTransfers
           WHERE currency = 'argonot' AND walletAddress IN (${placeholders})`,
          toSqlParams(batch),
        );
        records.push(...convertFromSqliteFields<IWalletTransferRecord[]>(rows, this.fields));
      }
      return records.sort(
        (left, right) =>
          left.blockNumber - right.blockNumber || left.extrinsicIndex - right.extrinsicIndex || left.id - right.id,
      );
    });
  }

  public async fetchArgonotCustodyBoundaries(address: string): Promise<IWalletTransferRecord[]> {
    return this.loadArgonotCustody(`boundaries:${address}`, async () => {
      const records = await this.db.select<any[]>(
        `SELECT * FROM WalletTransfers
         WHERE currency = 'argonot' AND (walletAddress = ? OR otherParty = ?)
         ORDER BY blockNumber ASC, extrinsicIndex ASC, id ASC`,
        toSqlParams([address, address]),
      );
      return convertFromSqliteFields(records, this.fields);
    });
  }

  public async firstTransferBlockNumber(address: string): Promise<number | null> {
    const rows = await this.db.select<{ blockNumber: number }[]>(
      `SELECT blockNumber FROM WalletTransfers WHERE walletAddress = ? ORDER BY blockNumber ASC LIMIT 1`,
      [address],
    );
    if (rows.length === 0) {
      return null;
    }
    return rows[0].blockNumber;
  }

  public async fetchExternal(walletAddress: string): Promise<IWalletTransferRecord[]> {
    const rows = await this.db.select<IWalletTransferRecord[]>(
      `SELECT * from WalletTransfers WHERE walletAddress = ? 
                 AND isInternal = ?`,
      toSqlParams([walletAddress, false]),
    );
    return convertFromSqliteFields<IWalletTransferRecord[]>(rows, this.fields);
  }

  public async fetchExternalFlows({
    walletAddresses,
    afterBlock,
    throughBlock,
  }: {
    walletAddresses: readonly string[];
    afterBlock: number;
    throughBlock: number;
  }): Promise<IWalletTransferRecord[]> {
    if (!walletAddresses.length) return [];

    const addresses = [...new Set(walletAddresses)];
    const placeholders = addresses.map(() => '?').join(', ');
    const rows = await this.db.select<IWalletTransferRecord[]>(
      `SELECT * FROM WalletTransfers
       WHERE isInternal = 0
         AND walletAddress IN (${placeholders})
         AND blockNumber > ?
         AND blockNumber <= ?
       ORDER BY blockNumber ASC, extrinsicIndex ASC, id ASC`,
      toSqlParams([...addresses, afterBlock, throughBlock]),
    );
    return convertFromSqliteFields<IWalletTransferRecord[]>(rows, this.fields);
  }

  public async removeUnidentifiedBlock(walletAddress: string, blockHash: string): Promise<void> {
    const removed = await this.db.select<{ currency: IWalletTransferRecord['currency'] }[]>(
      'DELETE FROM WalletTransfers WHERE walletAddress = ? AND blockHash = ? AND eventIndex IS NULL RETURNING currency',
      [walletAddress, blockHash],
    );
    if (!removed.length) return;
    this.db.afterCommit(() => {
      this.revision += 1;
      if (removed.some(record => record.currency === 'argonot')) this.argonotCustodyRevision += 1;
    });
  }

  public async insert(
    args: Omit<IWalletTransferRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IWalletTransferRecord | undefined> {
    const {
      walletAddress,
      walletName,
      amount,
      currency,
      extrinsicIndex,
      eventIndex,
      isInternal,
      otherParty,
      tokenGatewayCommitmentHash,
      gatewayActivityNonce,
      transferType,
      microgonsForArgonot,
      microgonsForUsd,
      blockNumber,
      blockHash,
      blockTime,
    } = args;
    const records = await this.db.select<IWalletTransferRecord[]>(
      `INSERT INTO WalletTransfers (walletAddress, walletName, amount, currency, extrinsicIndex, isInternal,
                                    microgonsForArgonot, microgonsForUsd, otherParty, tokenGatewayCommitmentHash,
                                    transferType, blockNumber, blockHash, blockTime, eventIndex, gatewayActivityNonce)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET
           gatewayActivityNonce = COALESCE(excluded.gatewayActivityNonce, WalletTransfers.gatewayActivityNonce),
           otherParty = COALESCE(excluded.otherParty, WalletTransfers.otherParty),
           isInternal = excluded.isInternal,
           transferType = excluded.transferType,
           microgonsForArgonot = excluded.microgonsForArgonot,
           microgonsForUsd = excluded.microgonsForUsd,
           blockTime = COALESCE(excluded.blockTime, WalletTransfers.blockTime),
           tokenGatewayCommitmentHash = COALESCE(
             excluded.tokenGatewayCommitmentHash,
             WalletTransfers.tokenGatewayCommitmentHash
           )
         WHERE WalletTransfers.gatewayActivityNonce IS NOT COALESCE(excluded.gatewayActivityNonce, WalletTransfers.gatewayActivityNonce)
            OR WalletTransfers.otherParty IS NOT COALESCE(excluded.otherParty, WalletTransfers.otherParty)
            OR WalletTransfers.isInternal IS NOT excluded.isInternal
            OR WalletTransfers.transferType IS NOT excluded.transferType
            OR WalletTransfers.microgonsForArgonot IS NOT excluded.microgonsForArgonot
            OR WalletTransfers.microgonsForUsd IS NOT excluded.microgonsForUsd
            OR WalletTransfers.blockTime IS NOT COALESCE(excluded.blockTime, WalletTransfers.blockTime)
            OR WalletTransfers.tokenGatewayCommitmentHash IS NOT COALESCE(
              excluded.tokenGatewayCommitmentHash,
              WalletTransfers.tokenGatewayCommitmentHash
            )
         RETURNING *`,
      toSqlParams([
        walletAddress,
        walletName,
        amount,
        currency,
        extrinsicIndex,
        isInternal,
        microgonsForArgonot,
        microgonsForUsd,
        otherParty,
        tokenGatewayCommitmentHash,
        transferType,
        blockNumber,
        blockHash,
        blockTime,
        eventIndex,
        gatewayActivityNonce,
      ]),
    );
    const record = convertFromSqliteFields<IWalletTransferRecord[]>(records, this.fields)[0];
    if (record) {
      this.db.afterCommit(() => {
        this.revision += 1;
        if (record.currency === 'argonot') this.argonotCustodyRevision += 1;
      });
    }
    return record;
  }

  private loadArgonotCustody(
    key: string,
    load: () => Promise<IWalletTransferRecord[]>,
  ): Promise<IWalletTransferRecord[]> {
    const cached = this.state.argonotCustodyCache.get(key);
    if (cached?.revision === this.argonotCustodyRevision) return cached.promise;

    const promise = load();
    this.state.argonotCustodyCache.set(key, { revision: this.argonotCustodyRevision, promise });
    void promise.catch(() => {
      if (this.state.argonotCustodyCache.get(key)?.promise === promise) this.state.argonotCustodyCache.delete(key);
    });
    return promise;
  }
}
