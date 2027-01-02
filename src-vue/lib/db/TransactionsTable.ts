import { BaseTable, IFieldTypes } from './BaseTable';
import { convertFromSqliteFields, toSqlParams } from '../Utils';
import { ExtrinsicError } from '@argonprotocol/mainchain';
import { filterUndefined, type RuntimeEvent } from '@argonprotocol/apps-core';
import { shallowRef } from 'vue';
import {
  TransactionHistorySource,
  TransactionHistoryStatus,
  type ITransactionStatusHistoryRecord,
} from './TransactionStatusHistoryTable.ts';
import { type ITransactionRecord, TransactionStatus } from '../../interfaces/ITransactionRecord.ts';
export { ExtrinsicType, type ITransactionRecord, TransactionStatus } from '../../interfaces/ITransactionRecord.ts';
// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
type ITransactionRecordKey = keyof ITransactionRecord & string;
export class TransactionsTable extends BaseTable {
  private readonly terminalStatusChanges = this.getState(() => shallowRef(0));
  private bigIntFields: ITransactionRecordKey[] = ['txFeePlusTip', 'txTip'];
  private dateFields: ITransactionRecordKey[] = [
    'submittedAtTime',
    'blockTime',
    'finalizedHeadTime',
    'createdAt',
    'updatedAt',
  ];
  private jsonFields: ITransactionRecordKey[] = [
    'submissionErrorJson',
    'extrinsicMethodJson',
    'metadataJson',
    'blockExtrinsicErrorJson',
    'blockExtrinsicEventsJson',
  ];
  private booleanFields: ITransactionRecordKey[] = ['isFinalized', 'isFailureAcknowledged'];

  private get fields(): IFieldTypes {
    return {
      bigint: this.bigIntFields,
      date: this.dateFields,
      json: this.jsonFields,
      boolean: this.booleanFields,
    };
  }

  public get terminalStatusRevision(): number {
    return this.terminalStatusChanges.value;
  }

  public async recordFollowOnTxId(record: ITransactionRecord, followOnTxId?: number): Promise<ITransactionRecord> {
    await this.db.execute(
      `UPDATE Transactions SET followOnTxId = ? WHERE id = ?`,
      toSqlParams([followOnTxId ?? null, record.id]),
    );
    this.db.afterCommit(() => {
      record.followOnTxId = followOnTxId;
    });
    return record;
  }

  public async recordActionId(records: readonly ITransactionRecord[], actionId: string): Promise<void> {
    if (!records.length) return;
    await this.db.execute(`UPDATE Transactions SET actionId = ? WHERE id IN (${records.map(() => '?').join(', ')})`, [
      actionId,
      ...records.map(record => record.id),
    ]);
    this.db.afterCommit(() => {
      for (const record of records) record.actionId = actionId;
    });
  }

  public async fetchAll(blockHash?: string): Promise<ITransactionRecord[]> {
    const records = await this.db.select<any[]>(
      `SELECT
         id,
         status,
         followOnTxId,
         actionId,
         replacesTxId,
         extrinsicHash,
         extrinsicMethodJson,
         extrinsicType,
         metadataJson,
         accountAddress,
         submittedAtTime,
         submittedAtBlockHeight,
         submissionErrorJson,
         txNonce,
         mortalityPeriod,
         txTip,
         txFeePlusTip,
         blockHeight,
         blockHash,
         blockTime,
         blockExtrinsicIndex,
         blockExtrinsicEventsJson,
         blockExtrinsicErrorJson,
         lastFinalizedBlockHeight AS finalizedHeadHeight,
         lastFinalizedBlockTime AS finalizedHeadTime,
         isFinalized,
         isFailureAcknowledged,
         createdAt,
         updatedAt
       FROM Transactions
       ${blockHash ? 'WHERE blockHash = ?' : ''}
       ORDER BY submittedAtBlockHeight DESC, id DESC`,
      blockHash ? [blockHash] : [],
    );
    return convertFromSqliteFields(records, this.fields);
  }

  public async fetchByAccountAddress(address: string): Promise<ITransactionRecord[]> {
    const records = await this.db.select<any[]>(
      `SELECT
         id,
         status,
         followOnTxId,
         actionId,
         replacesTxId,
         extrinsicHash,
         extrinsicMethodJson,
         extrinsicType,
         metadataJson,
         accountAddress,
         submittedAtTime,
         submittedAtBlockHeight,
         submissionErrorJson,
         txNonce,
         mortalityPeriod,
         txTip,
         txFeePlusTip,
         blockHeight,
         blockHash,
         blockTime,
         blockExtrinsicIndex,
         blockExtrinsicEventsJson,
         blockExtrinsicErrorJson,
         lastFinalizedBlockHeight AS finalizedHeadHeight,
         lastFinalizedBlockTime AS finalizedHeadTime,
         isFinalized,
         isFailureAcknowledged,
         createdAt,
         updatedAt
       FROM Transactions
       WHERE accountAddress = ?
       ORDER BY COALESCE(blockHeight, submittedAtBlockHeight) DESC, id DESC`,
      toSqlParams([address]),
    );
    return convertFromSqliteFields(records, this.fields);
  }

  public async fetchStatusHistory(transactionId: number): Promise<ITransactionStatusHistoryRecord[]> {
    return await this.db.transactionStatusHistoryTable.fetchByTransactionId(transactionId);
  }

  public async acknowledgeFailure(id: number): Promise<void> {
    await this.db.execute('UPDATE Transactions SET isFailureAcknowledged = 1 WHERE id = ?', [id]);
  }

  public async updateStoredEvents(
    record: ITransactionRecord,
    events: ITransactionRecord['blockExtrinsicEventsJson'],
  ): Promise<boolean> {
    const result = await this.db.execute(
      `UPDATE Transactions SET blockExtrinsicEventsJson = ?
       WHERE id = ? AND blockHash IS ? AND blockExtrinsicIndex IS ? AND blockExtrinsicEventsJson = ?`,
      toSqlParams([events, record.id, record.blockHash, record.blockExtrinsicIndex, record.blockExtrinsicEventsJson]),
    );
    return result.rowsAffected > 0;
  }

  public async recordInBlock(
    record: ITransactionRecord,
    block: {
      blockNumber: number;
      blockHash: string;
      blockTime: Date;
      tip?: bigint;
      feePlusTip?: bigint;
      extrinsicError?: ExtrinsicError;
      extrinsicIndex: number;
      transactionEvents: RuntimeEvent[];
    },
  ): Promise<ITransactionRecord> {
    const { blockNumber, blockHash, blockTime, feePlusTip, tip } = block;
    record.txFeePlusTip = feePlusTip;
    record.txTip = tip;
    record.status = TransactionStatus.InBlock;
    record.blockHash = blockHash;
    record.blockHeight = blockNumber;
    record.blockTime = blockTime;
    record.blockExtrinsicIndex = block.extrinsicIndex;
    const { batchInterruptedIndex, errorCode, details, message } = block.extrinsicError || {};
    record.blockExtrinsicErrorJson = message
      ? { batchInterruptedIndex, errorCode, details, message: message ?? 'Unknown Error' }
      : undefined;
    record.blockExtrinsicEventsJson = block.transactionEvents.map(event => {
      return { event };
    });
    await this.db.execute(
      `UPDATE Transactions SET 
          isFailureAcknowledged = ?,
          blockHeight = ?,
          blockHash = ?,
          blockTime = ?, 
          txFeePlusTip = ?, 
          txTip = ?,
          blockExtrinsicErrorJson = ?,
          blockExtrinsicIndex = ?,
          blockExtrinsicEventsJson = ?,
          status = ?
        WHERE id = ?
      `,
      toSqlParams([
        record.isFailureAcknowledged ?? false,
        blockNumber,
        blockHash,
        blockTime,
        feePlusTip,
        tip,
        record.blockExtrinsicErrorJson,
        record.blockExtrinsicIndex,
        record.blockExtrinsicEventsJson,
        record.status,
        record.id,
      ]),
    );
    await this.db.transactionStatusHistoryTable.record({
      transactionId: record.id,
      status: TransactionHistoryStatus.InBlock,
      source: TransactionHistorySource.Block,
      blockHeight: blockNumber,
      blockHash,
    });
    return record;
  }

  public async updateFinalizedHead(
    record: ITransactionRecord,
    finalizedDetails: { blockNumber: number; blockTime: Date },
  ): Promise<ITransactionRecord> {
    record.finalizedHeadHeight = finalizedDetails.blockNumber;
    record.finalizedHeadTime = finalizedDetails.blockTime;
    await this.db.execute(
      `UPDATE Transactions SET lastFinalizedBlockHeight = ?, lastFinalizedBlockTime = ?
        WHERE id = ?
      `,
      toSqlParams([record.finalizedHeadHeight, record.finalizedHeadTime, record.id]),
    );
    return record;
  }

  public async markFinalized(
    record: ITransactionRecord,
    finalizedDetails?: { blockNumber: number; blockTime: Date },
  ): Promise<ITransactionRecord> {
    record.isFinalized = true;
    record.status = TransactionStatus.Finalized;
    if (finalizedDetails) {
      record.finalizedHeadHeight = finalizedDetails.blockNumber;
      record.finalizedHeadTime = finalizedDetails.blockTime;
    }
    const result = await this.db.execute(
      `UPDATE Transactions SET
        isFinalized = ?,
        status = ?,
        lastFinalizedBlockHeight = COALESCE(?, lastFinalizedBlockHeight),
        lastFinalizedBlockTime = COALESCE(?, lastFinalizedBlockTime)
        WHERE id = ?
      `,
      toSqlParams([
        record.isFinalized,
        record.status,
        finalizedDetails?.blockNumber,
        finalizedDetails?.blockTime,
        record.id,
      ]),
    );
    this.publishTerminalStatus(result.rowsAffected);
    await this.db.transactionStatusHistoryTable.record({
      transactionId: record.id,
      status: TransactionHistoryStatus.Finalized,
      source: TransactionHistorySource.Block,
      blockHeight: finalizedDetails?.blockNumber,
    });
    return record;
  }

  public async markExpiredWaitingForBlock(record: ITransactionRecord): Promise<ITransactionRecord> {
    record.status = TransactionStatus.TimedOutWaitingForBlock;
    const result = await this.db.execute(
      `UPDATE Transactions SET status = ?
        WHERE id = ?
      `,
      toSqlParams([record.status, record.id]),
    );
    this.publishTerminalStatus(result.rowsAffected);
    await this.db.transactionStatusHistoryTable.record({
      transactionId: record.id,
      status: TransactionHistoryStatus.TimedOutWaitingForBlock,
      source: TransactionHistorySource.Local,
    });
    return record;
  }

  public async insert(
    args: Pick<
      ITransactionRecord,
      | 'extrinsicHash'
      | 'extrinsicMethodJson'
      | 'metadataJson'
      | 'extrinsicType'
      | 'accountAddress'
      | 'submittedAtBlockHeight'
      | 'submittedAtTime'
      | 'txNonce'
      | 'mortalityPeriod'
      | 'actionId'
      | 'replacesTxId'
    >,
  ): Promise<ITransactionRecord> {
    const {
      extrinsicHash,
      extrinsicMethodJson,
      metadataJson,
      extrinsicType,
      accountAddress,
      submittedAtBlockHeight,
      submittedAtTime,
      txNonce,
      mortalityPeriod,
      actionId,
      replacesTxId,
    } = args;
    const records = await this.db.select<ITransactionRecord[]>(
      `INSERT INTO Transactions (
          extrinsicHash, extrinsicMethodJson, metadataJson, extrinsicType, accountAddress, submittedAtBlockHeight, submittedAtTime, txNonce, mortalityPeriod, actionId, replacesTxId, status
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        ) RETURNING
          id,
          status,
          followOnTxId,
          actionId,
         replacesTxId,
          extrinsicHash,
          extrinsicMethodJson,
          extrinsicType,
          metadataJson,
          accountAddress,
          submittedAtTime,
          submittedAtBlockHeight,
          submissionErrorJson,
          txNonce,
          mortalityPeriod,
          txTip,
          txFeePlusTip,
          blockHeight,
          blockHash,
          blockTime,
          blockExtrinsicIndex,
          blockExtrinsicEventsJson,
          blockExtrinsicErrorJson,
          lastFinalizedBlockHeight AS finalizedHeadHeight,
          lastFinalizedBlockTime AS finalizedHeadTime,
          isFinalized,
         isFailureAcknowledged,
          createdAt,
          updatedAt`,
      toSqlParams([
        extrinsicHash,
        extrinsicMethodJson,
        metadataJson,
        extrinsicType,
        accountAddress,
        submittedAtBlockHeight,
        submittedAtTime,
        txNonce,
        mortalityPeriod,
        actionId,
        replacesTxId,
        TransactionStatus.Submitted,
      ]),
    );
    const record = convertFromSqliteFields<ITransactionRecord[]>(records, this.fields)[0];
    await this.db.transactionStatusHistoryTable.record({
      transactionId: record.id,
      status: TransactionHistoryStatus.Submitted,
      source: TransactionHistorySource.Local,
    });
    return record;
  }

  public async recordSubmissionError(record: ITransactionRecord, submissionError: Error): Promise<ITransactionRecord> {
    record.submissionErrorJson = submissionError
      ? filterUndefined({
          message: submissionError.message,
          name: submissionError.name,
          code: (submissionError as any).code,
          data: (submissionError as any).data,
        })
      : undefined;
    record.status = TransactionStatus.Error;
    const result = await this.db.execute(
      `UPDATE Transactions SET submissionErrorJson = ?, status = ? WHERE id = ?`,
      toSqlParams([record.submissionErrorJson, record.status, record.id]),
    );
    this.publishTerminalStatus(result.rowsAffected);
    await this.db.transactionStatusHistoryTable.record({
      transactionId: record.id,
      status: TransactionHistoryStatus.Error,
      source: TransactionHistorySource.Local,
    });
    return record;
  }

  private publishTerminalStatus(rowsAffected: number): void {
    if (!rowsAffected) return;
    this.db.afterCommit(() => {
      this.terminalStatusChanges.value += 1;
    });
  }
}
