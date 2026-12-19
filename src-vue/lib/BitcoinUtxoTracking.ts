import { getFinalizedClient } from '../stores/mainchain.ts';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import { BitcoinNetwork } from '@argonprotocol/bitcoin';
import {
  BitcoinLock,
  type ArgonClient,
  type ArgonQueryClient,
  type ArgonCurrentQueryClient,
  type IBitcoinLock,
  type IBitcoinLockConfig,
} from '@argonprotocol/apps-core';
import {
  BitcoinUtxosTable,
  BitcoinUtxoSpendStatus,
  BitcoinUtxoStatus,
  IBitcoinUtxoRecord,
  IMempoolFundingObservation,
} from './db/BitcoinUtxosTable.ts';
import { BitcoinLockStatus } from './db/BitcoinLocksTable.ts';
import type { IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import type { IBitcoinLockProcessingDetails } from '../interfaces/IBitcoinLockSummary.ts';
import { BlockProgress } from './BlockProgress.ts';
import { BITCOIN_BLOCK_MILLIS } from './Env.ts';
import BitcoinMempool from './BitcoinMempool.ts';
import { Db } from './Db.ts';
import BitcoinLocks from './BitcoinLocks.ts';
import { assignIfUnset } from './Utils.ts';

dayjs.extend(utc);

export interface IUtxoTrackingDeps {
  dbPromise: Promise<Db>;
  getBitcoinNetwork: () => BitcoinNetwork;
  getOracleBitcoinBlockHeight: () => number;
  getConfig: () => IBitcoinLockConfig | undefined;
  getMainchainClient: (archived: boolean) => Promise<ArgonClient>;
  mempool: BitcoinMempool;
}

export default class BitcoinUtxoTracking {
  public data: {
    utxosByKey: { [key: string]: IBitcoinUtxoRecord };
    utxosById: { [id: number]: IBitcoinUtxoRecord };
    utxoIdsByLockId: { [lockId: number]: number[] };
  };

  constructor(private readonly deps: IUtxoTrackingDeps) {
    this.data = {
      utxosByKey: {},
      utxosById: {},
      utxoIdsByLockId: {},
    };
  }

  public load(records: IBitcoinUtxoRecord[]): void {
    this.data.utxosByKey = {};
    this.data.utxosById = {};
    this.data.utxoIdsByLockId = {};
    for (const record of records) this.publishUtxo(record);
  }

  public mergeRecovered(current: IBitcoinUtxoRecord, recovered: IBitcoinUtxoRecord): IBitcoinUtxoRecord {
    assignIfUnset(current, recovered, [
      'mempoolObservation',
      'firstSeenOracleHeight',
      'lastConfirmationCheckAt',
      'lastConfirmationCheckOracleHeight',
      'createdByReleaseId',
    ]);
    if (recovered.spendStatus === BitcoinUtxoSpendStatus.Spent && recovered.spentByReleaseId) {
      current.spendStatus = BitcoinUtxoSpendStatus.Spent;
      current.activeReleaseId = undefined;
    }
    if (current.spendStatus === BitcoinUtxoSpendStatus.Spent) {
      current.spentByReleaseId ??= recovered.spentByReleaseId;
    }
    if (recovered.firstSeenAt < current.firstSeenAt) current.firstSeenAt = recovered.firstSeenAt;
    if (
      recovered.firstSeenOnArgonAt &&
      (!current.firstSeenOnArgonAt || recovered.firstSeenOnArgonAt < current.firstSeenOnArgonAt)
    ) {
      current.firstSeenOnArgonAt = recovered.firstSeenOnArgonAt;
    }
    return current;
  }

  public publishRecovered(records: readonly IBitcoinUtxoRecord[]): void {
    for (const recovered of records) {
      const current = this.data.utxosById[recovered.id];
      if (!current) {
        this.publishUtxo(recovered);
        continue;
      }

      this.mergeRecovered(current, recovered);
      if (
        current.spendStatus !== BitcoinUtxoSpendStatus.Spent &&
        !current.activeReleaseId &&
        recovered.activeReleaseId
      ) {
        current.activeReleaseId = recovered.activeReleaseId;
      }
    }
  }

  public getUtxoRecord(lockId: number, txid: string, vout: number): IBitcoinUtxoRecord | undefined {
    return this.data.utxosByKey[this.getUtxoKey(lockId, txid, vout)];
  }

  public getUtxoRecordById(id: number): IBitcoinUtxoRecord | undefined {
    return this.data.utxosById[id];
  }

  public getUtxosForLock(lockId: number): IBitcoinUtxoRecord[] {
    return (this.data.utxoIdsByLockId[lockId] ?? []).flatMap(id => {
      const record = this.data.utxosById[id];
      return record ? [record] : [];
    });
  }

  public getFundingUtxos(lock: IBitcoinLockRecord): IBitcoinUtxoRecord[] {
    return lock.fundingUtxoIds.flatMap(id => {
      const record = this.data.utxosById[id];
      return record?.lockId === lock.lockId ? [record] : [];
    });
  }

  public getUnacknowledgedFundingUtxos(lock: IBitcoinLockRecord): IBitcoinUtxoRecord[] {
    return this.getFundingUtxos(lock).filter(record => {
      return (
        record.status === BitcoinUtxoStatus.FundingUtxo &&
        record.isDepositAcknowledged === false &&
        record.spendStatus === BitcoinUtxoSpendStatus.Unspent &&
        !record.createdByReleaseId
      );
    });
  }

  public getReceivedFundingSatoshis(lock: IBitcoinLockRecord): bigint | undefined {
    if (lock.lockId === undefined) return;
    const fundingUtxoIds = new Set(lock.fundingUtxoIds);
    const receivedUtxos = this.getUtxosForLock(lock.lockId).filter(record => {
      return (
        fundingUtxoIds.has(record.id) ||
        (record.status === BitcoinUtxoStatus.SeenOnMempool && !record.fundingRejectionReason)
      );
    });
    if (!receivedUtxos.length) return;
    return receivedUtxos.reduce((total, record) => total + record.satoshis, 0n);
  }

  public hasObservedFundingSignal(lock: IBitcoinLockRecord): boolean {
    return this.getReceivedFundingSatoshis(lock) !== undefined;
  }

  public getObservedFundingUtxos(lock: IBitcoinLockRecord): IBitcoinUtxoRecord[] {
    if (lock.lockId === undefined) return [];
    return this.getUtxosForLock(lock.lockId)
      .filter(record => record.status === BitcoinUtxoStatus.SeenOnMempool && !record.fundingRejectionReason)
      .sort((a, b) => a.firstSeenAt.getTime() - b.firstSeenAt.getTime());
  }

  public async syncFundingUtxos(lock: IBitcoinLockRecord, currentLock: IBitcoinLock): Promise<IBitcoinUtxoRecord[]> {
    if (!lock.lockId) throw new Error('Lock has no lockId for UTXO tracking.');
    const db = await this.deps.dbPromise;
    const lockDraft = { ...lock };
    const records = await db.transaction(transaction => this.persistFundingUtxos(transaction, lockDraft, currentLock));
    const publishedRecords = records.map(record => this.publishUtxo(record));
    const updatedLock = await db.bitcoinLocksTable.getByLockId(lock.lockId);
    if (!updatedLock) throw new Error(`Bitcoin lock ${lock.lockId} does not exist`);
    Object.assign(lock, updatedLock);
    return publishedRecords;
  }

  public async persistFundingUtxos(
    transaction: Db,
    lock: IBitcoinLockRecord,
    currentLock: IBitcoinLock,
    acknowledgeNewFunding = false,
  ): Promise<IBitcoinUtxoRecord[]> {
    const records: IBitcoinUtxoRecord[] = [];
    for (const fundingUtxo of currentLock.fundingUtxos) {
      records.push(
        await this.persistUtxoRecord(
          transaction.bitcoinUtxosTable,
          lock,
          { txid: fundingUtxo.utxoRef.txid, vout: fundingUtxo.utxoRef.vout, satoshis: fundingUtxo.satoshis },
          { observedStatus: BitcoinUtxoStatus.FundingUtxo, acknowledgeNewFunding },
        ),
      );
    }

    lock.fundingUtxoIds = records.map(record => record.id);
    await transaction.bitcoinLocksTable.updateFromCurrentLock(lock, currentLock);
    return records;
  }

  public async syncArgonOrphans(
    locks: IBitcoinLockRecord[],
    apiClient: ArgonQueryClient,
  ): Promise<IBitcoinUtxoRecord[]> {
    const locksByOwner = new Map<string, IBitcoinLockRecord[]>();
    const records: IBitcoinUtxoRecord[] = [];

    for (const lock of locks) {
      if (!lock.lockId) continue;
      if (!lock.ownerAccount) continue;
      const ownerLocks = locksByOwner.get(lock.ownerAccount) ?? [];
      ownerLocks.push(lock);
      locksByOwner.set(lock.ownerAccount, ownerLocks);
    }

    for (const [ownerAccount, ownerLocks] of locksByOwner) {
      const locksByLockId = new Map(ownerLocks.map(lock => [lock.lockId, lock]));
      const entries = await apiClient.query.bitcoinLocks.orphanedUtxosByAccount.entries(ownerAccount);
      // An unsupported query cannot establish absence.
      if (!entries) continue;
      const db = await this.deps.dbPromise;
      const snapshot = await db.transaction(async transaction => {
        const present: IBitcoinUtxoRecord[] = [];
        for (const [orphanKey, orphan] of entries) {
          if (!orphan) continue;
          const lock = locksByLockId.get(orphan.lockId);
          if (!lock) continue;
          const utxoRef = orphanKey.args[1];
          const record = await this.persistUtxoRecord(
            transaction.bitcoinUtxosTable,
            lock,
            {
              txid: utxoRef.txid,
              vout: utxoRef.outputIndex,
              satoshis: orphan.satoshis,
            },
            { observedStatus: BitcoinUtxoStatus.Orphaned },
          );
          record.isOnArgonChain = true;
          await transaction.bitcoinUtxosTable.updateDepositMetadata(record);
          present.push(record);
        }
        const presentIds = new Set(present.map(record => record.id));
        const absent: IBitcoinUtxoRecord[] = [];
        for (const lock of ownerLocks) {
          for (const record of await transaction.bitcoinUtxosTable.fetchByLockId(lock.lockId!)) {
            if (
              record.status !== BitcoinUtxoStatus.Orphaned ||
              presentIds.has(record.id) ||
              record.isOnArgonChain === false
            )
              continue;
            record.isOnArgonChain = false;
            await transaction.bitcoinUtxosTable.updateDepositMetadata(record);
            absent.push(record);
          }
        }
        return { present, absent };
      });
      snapshot.absent.forEach(record => this.publishUtxo(record));
      records.push(...snapshot.present.map(record => this.publishUtxo(record)));
    }
    return records;
  }

  public async observeMempoolFunding(
    lock: IBitcoinLockRecord,
    client: ArgonCurrentQueryClient,
  ): Promise<IMempoolFundingObservation | undefined> {
    if (!lock.lockId) return undefined;
    // Mempool is a best-effort preview. The runtime-confirmed funding or orphan state remains authoritative.
    const payToScriptAddress = lock.scriptDetails?.p2wshScriptHashHex;
    if (!payToScriptAddress) throw new Error(`Bitcoin lock ${lock.lockId} is missing its cosign script details`);
    const txs = await this.deps.mempool.getAddressUtxos(
      BitcoinLocks.formatP2wshAddress(payToScriptAddress, this.deps.getBitcoinNetwork()),
    );
    for (const record of this.getUtxosForLock(lock.lockId)) {
      if (record.status === BitcoinUtxoStatus.FundingUtxo) continue;
      if (record.spendStatus === BitcoinUtxoSpendStatus.Spent || record.activeReleaseId) continue;
      if (txs.some(tx => tx.txid === record.txid && tx.vout === record.vout)) continue;

      // The address endpoint omits spent outputs, but absence alone does not prove a spend.
      await this.refreshDepositSpend(record);
    }
    if (!txs.length) {
      return undefined;
    }

    let minimumSatoshis: bigint | undefined;
    try {
      minimumSatoshis = (await client.query.bitcoinLocks.minimumSatoshis()) ?? undefined;
    } catch (error) {
      console.warn('[BitcoinUtxoTracking] Unable to determine Bitcoin deposit eligibility', error);
    }
    const tip = await this.deps.mempool.getTipHeight();
    for (const tx of txs) {
      const status = tx.status;
      const mempoolObservation: IMempoolFundingObservation = {
        satoshis: BigInt(tx.value),
        isConfirmed: status.confirmed,
        confirmations: status.confirmed ? tip - (status.block_height ?? 0) : 0,
        txid: tx.txid,
        vout: tx.vout,
        transactionBlockHeight: status.block_height ?? 0,
        transactionBlockHash: status.block_hash,
        transactionBlockTime: status.block_time ?? 0,
        argonBitcoinHeight: this.deps.getOracleBitcoinBlockHeight(),
      };
      await this.upsertUtxoRecord(
        lock,
        { txid: tx.txid, vout: tx.vout, satoshis: BigInt(tx.value) },
        { mempoolObservation, minimumSatoshis },
      );
    }

    try {
      await this.syncUnattachedDeposits(lock, client);
    } catch (error) {
      console.warn('[BitcoinUtxoTracking] Unable to classify confirmed Bitcoin deposits', error);
    }
    return this.getObservedFundingUtxos(lock).at(-1)?.mempoolObservation;
  }

  public async syncUnattachedDeposits(lock: IBitcoinLockRecord, client: ArgonCurrentQueryClient): Promise<void> {
    if (!lock.lockId || !lock.ownerAccount) return;
    const candidates = this.getUtxosForLock(lock.lockId).filter(record => {
      return (
        record.status === BitcoinUtxoStatus.SeenOnMempool &&
        record.spendStatus === BitcoinUtxoSpendStatus.Unspent &&
        !record.activeReleaseId &&
        record.mempoolObservation?.isConfirmed === true
      );
    });
    if (!candidates.length) return;

    // All exclusions must describe the same finalized Argon snapshot.
    const [currentLock, tracked, cursor, orphans] = await Promise.all([
      BitcoinLock.get(client, lock.lockId),
      client.query.bitcoinUtxos.utxoRefsByLockId(lock.lockId),
      client.query.bitcoinUtxos.synchedBitcoinBlock(),
      client.query.bitcoinLocks.orphanedUtxosByAccount.entries(lock.ownerAccount),
    ]);
    if (!cursor || !orphans) return;

    const unattached = candidates.filter(record => {
      const height = record.mempoolObservation!.transactionBlockHeight;
      if (height <= 0 || height >= cursor.blockHeight) return false;
      if (currentLock?.fundingUtxos.some(({ utxoRef }) => utxoRef.txid === record.txid && utxoRef.vout === record.vout))
        return false;
      if (tracked?.some(ref => ref.txid === record.txid && ref.outputIndex === record.vout)) return false;
      return !orphans.some(([key, orphan]) => {
        const ref = key.args[1];
        return orphan?.lockId === lock.lockId && ref.txid === record.txid && ref.outputIndex === record.vout;
      });
    });
    if (!unattached.length) return;
    if ((await this.deps.mempool.getBlockHash(cursor.blockHeight)) !== cursor.blockHash) return;

    const db = await this.deps.dbPromise;
    const updated = await db.transaction(async transaction => {
      const records: IBitcoinUtxoRecord[] = [];
      for (const candidate of unattached) {
        const record = await transaction.bitcoinUtxosTable.getByLockOutpoint(
          lock.lockId!,
          candidate.txid,
          candidate.vout,
        );
        if (record?.status !== BitcoinUtxoStatus.SeenOnMempool) continue;
        if (record.spendStatus !== BitcoinUtxoSpendStatus.Unspent || record.activeReleaseId) continue;
        if (!record.mempoolObservation?.isConfirmed) continue;
        if (record.mempoolObservation.transactionBlockHeight !== candidate.mempoolObservation?.transactionBlockHeight)
          continue;
        if (record.mempoolObservation.transactionBlockHeight >= cursor.blockHeight) continue;

        record.status = BitcoinUtxoStatus.Unattached;
        await transaction.bitcoinUtxosTable.updateObservedDeposit(record);
        records.push(record);
      }
      return records;
    });
    for (const record of updated) this.publishUtxo(record);
  }

  public async refreshDepositSpend(record: IBitcoinUtxoRecord) {
    const spend = await this.deps.mempool.getOutspendStatus(
      record.txid,
      record.vout,
      this.deps.getOracleBitcoinBlockHeight(),
    );
    if (spend?.isConfirmed && !record.activeReleaseId) {
      const updated = { ...record };
      const table = await this.getTable();
      await table.setSpent(updated);
      this.publishUtxo(updated);
    }
    return spend;
  }

  public async syncPendingFundingSignals(
    lock: IBitcoinLockRecord,
    preferredClient?: ArgonCurrentQueryClient,
  ): Promise<boolean> {
    if (!lock.lockId || !this.shouldTrackFundingSignals(lock)) return false;

    let mempoolObservation: IMempoolFundingObservation | undefined;

    let client = preferredClient;
    if (!client) {
      const archiveClient = await this.deps.getMainchainClient(true);
      client = await getFinalizedClient(archiveClient);
    }
    const [orphanResult, mempoolObservationResult] = await Promise.allSettled([
      this.syncArgonOrphans([lock], client),
      this.observeMempoolFunding(lock, client),
    ]);

    if (orphanResult.status === 'rejected') {
      console.warn(
        `[BitcoinUtxoTracking] Failed to refresh Argon orphans for lock ${lock.uuid} (lockId ${lock.lockId})`,
        orphanResult.reason,
      );
    }
    if (mempoolObservationResult.status === 'fulfilled') {
      mempoolObservation = mempoolObservationResult.value;
    } else {
      console.warn(
        `[BitcoinUtxoTracking] Failed to observe mempool funding for lock ${lock.uuid} (lockId ${lock.lockId})`,
        mempoolObservationResult.reason,
      );
    }

    const hasFundingUtxos = this.getFundingUtxos(lock).length > 0;
    const hasOrphan = this.getUtxosForLock(lock.lockId).some(
      record => record.status === BitcoinUtxoStatus.Orphaned && record.isOnArgonChain !== false,
    );
    return hasFundingUtxos || hasOrphan || !!mempoolObservation;
  }

  public getLockProcessingDetails(lock: IBitcoinLockRecord): IBitcoinLockProcessingDetails {
    const receivedSatoshis = this.getReceivedFundingSatoshis(lock);
    const observedFundingUtxo = this.getObservedFundingUtxos(lock).at(-1);
    if (lock.status !== BitcoinLockStatus.LockPendingFunding && !observedFundingUtxo)
      return {
        progressPct: 100,
        confirmations: 6,
        expectedConfirmations: 6,
        receivedSatoshis,
      };

    const fundingUtxos = this.getFundingUtxos(lock);
    const fundingUtxo =
      observedFundingUtxo ??
      fundingUtxos.toSorted((left, right) => right.firstSeenAt.getTime() - left.firstSeenAt.getTime()).at(0);
    if (!fundingUtxo) {
      return {
        progressPct: 0,
        confirmations: -1,
        expectedConfirmations: 6,
        receivedSatoshis,
      };
    }

    return { ...this.getFundingUtxoProcessingDetails(fundingUtxo), receivedSatoshis };
  }

  public getFundingUtxoProcessingDetails(fundingUtxo: IBitcoinUtxoRecord): IBitcoinLockProcessingDetails {
    let expectedConfirmations = 6;
    if (!this.hasConfirmedBitcoinSignal(fundingUtxo)) {
      return { progressPct: 0, confirmations: -1, expectedConfirmations };
    }

    const recordedOracleHeight =
      fundingUtxo.firstSeenOracleHeight ?? fundingUtxo.mempoolObservation?.argonBitcoinHeight;
    const recordedTransactionHeight =
      fundingUtxo.firstSeenBitcoinHeight > 0
        ? fundingUtxo.firstSeenBitcoinHeight
        : (fundingUtxo.mempoolObservation?.transactionBlockHeight ?? this.deps.getOracleBitcoinBlockHeight());
    if (recordedOracleHeight && recordedTransactionHeight) {
      expectedConfirmations = Math.max(0, recordedTransactionHeight - recordedOracleHeight);
    }

    const timeOfLastBlock = fundingUtxo.lastConfirmationCheckAt || fundingUtxo.firstSeenAt;

    const blockProgress = new BlockProgress({
      blockHeightGoal: recordedTransactionHeight ?? undefined,
      blockHeightCurrent: this.deps.getOracleBitcoinBlockHeight(),
      minimumConfirmations: expectedConfirmations,
      millisPerBlock: BITCOIN_BLOCK_MILLIS,
      timeOfLastBlock: dayjs.utc(timeOfLastBlock),
    });

    const { progressPct } = blockProgress.getProgress();
    const confirmations = blockProgress.getConfirmations();
    expectedConfirmations = blockProgress.expectedConfirmations;

    return {
      progressPct,
      confirmations,
      expectedConfirmations,
    };
  }

  public getAllOrphanLifecycleUtxos(): IBitcoinUtxoRecord[] {
    return Object.values(this.data.utxosById).filter(record => record.status === BitcoinUtxoStatus.Orphaned);
  }

  public getUnresolvedOrphanRecords(locks: IBitcoinLockRecord[]): IBitcoinUtxoRecord[] {
    const lockIds = new Set(locks.map(lock => lock.lockId).filter(lockId => lockId !== undefined));

    return this.getAllOrphanLifecycleUtxos()
      .filter(
        record =>
          lockIds.has(record.lockId) &&
          record.isOnArgonChain !== false &&
          record.spendStatus !== BitcoinUtxoSpendStatus.Spent,
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }

  public async acknowledgeBelowMinimum(record: IBitcoinUtxoRecord): Promise<void> {
    const db = await this.deps.dbPromise;
    const acknowledged = await db.transaction(async transaction => {
      const current = await transaction.bitcoinUtxosTable.getByLockOutpoint(record.lockId, record.txid, record.vout);
      if (current?.status !== BitcoinUtxoStatus.SeenOnMempool || current.fundingRejectionReason !== 'BelowMinimum')
        return;
      await transaction.bitcoinUtxosTable.acknowledgeDeposit(current);
      current.isDepositAcknowledged = true;
      return current;
    });
    if (acknowledged) this.publishUtxo(acknowledged);
  }

  public async acknowledgeFunding(records: readonly IBitcoinUtxoRecord[]): Promise<void> {
    const db = await this.deps.dbPromise;
    const acknowledged = await db.transaction(async transaction => {
      const acknowledged: IBitcoinUtxoRecord[] = [];
      for (const record of records) {
        const current = await transaction.bitcoinUtxosTable.getByLockOutpoint(record.lockId, record.txid, record.vout);
        if (current?.status !== BitcoinUtxoStatus.FundingUtxo || current.createdByReleaseId) continue;
        await transaction.bitcoinUtxosTable.acknowledgeDeposit(current);
        current.isDepositAcknowledged = true;
        acknowledged.push(current);
      }
      return acknowledged;
    });
    for (const record of acknowledged) this.publishUtxo(record);
  }

  public async clearStatusError(record: IBitcoinUtxoRecord): Promise<void> {
    const table = await this.getTable();
    await table.clearStatusError(record);
  }

  public async setStatusError(record: IBitcoinUtxoRecord, error: string): Promise<void> {
    const table = await this.getTable();
    await table.setStatusError(record, error);
  }

  public async updateFundingLastConfirmationCheck(lock: IBitcoinLockRecord): Promise<void> {
    if (!lock.lockId || !this.shouldTrackFundingSignals(lock)) return;
    const fundingUtxos = this.getFundingUtxos(lock);
    const records = [...fundingUtxos, ...this.getObservedFundingUtxos(lock)];
    if (!records.length) return;
    const checkedAt = dayjs.utc().toDate();
    const oracleHeight = this.deps.getOracleBitcoinBlockHeight();
    const table = await this.getTable();
    await Promise.all(
      records.map(record => {
        record.lastConfirmationCheckAt = checkedAt;
        record.lastConfirmationCheckOracleHeight = oracleHeight;
        return table.updateLastConfirmationCheck(record);
      }),
    );
  }

  private shouldTrackFundingSignals(lock: IBitcoinLockRecord): boolean {
    return (
      lock.status !== BitcoinLockStatus.Released &&
      lock.status !== BitcoinLockStatus.LockFailed &&
      lock.status !== BitcoinLockStatus.LockFailedAcknowledged
    );
  }

  public async upsertUtxoRecord(
    lock: IBitcoinLockRecord,
    deposit: { txid: string; vout: number; satoshis: bigint },
    options?: {
      mempoolObservation?: IMempoolFundingObservation;
      markOrphaned?: boolean;
      minimumSatoshis?: bigint;
    },
  ): Promise<IBitcoinUtxoRecord> {
    if (!lock.lockId) throw new Error('Lock has no lockId for UTXO tracking.');
    const db = await this.deps.dbPromise;
    const record = await db.transaction(transaction =>
      this.persistUtxoRecord(transaction.bitcoinUtxosTable, lock, deposit, {
        ...options,
        observedStatus: this.getObservedStatusForUpsert(options),
      }),
    );
    return this.publishUtxo(record);
  }

  private async persistUtxoRecord(
    table: BitcoinUtxosTable,
    lock: IBitcoinLockRecord,
    deposit: { txid: string; vout: number; satoshis: bigint },
    observation: {
      observedStatus?: BitcoinUtxoStatus;
      mempoolObservation?: IMempoolFundingObservation;
      minimumSatoshis?: bigint;
      acknowledgeNewFunding?: boolean;
    } = {},
  ): Promise<IBitcoinUtxoRecord> {
    const { observedStatus, mempoolObservation, minimumSatoshis, acknowledgeNewFunding } = observation;
    if (!lock.lockId) throw new Error('Lock has no lockId for UTXO tracking.');

    const satoshis = deposit.satoshis;
    const wasSeenOnArgon =
      observedStatus === BitcoinUtxoStatus.FundingUtxo || observedStatus === BitcoinUtxoStatus.Orphaned;
    const seenOnArgonAt = wasSeenOnArgon ? dayjs.utc().toDate() : undefined;
    let record = await table.getByLockOutpoint(lock.lockId, deposit.txid, deposit.vout);
    if (!record) {
      const isLiveDeposit =
        !!mempoolObservation || observedStatus === BitcoinUtxoStatus.FundingUtxo || minimumSatoshis != null;
      record = await table.insert({
        lockId: lock.lockId,
        txid: deposit.txid,
        vout: deposit.vout,
        satoshis,
        network: lock.network,
        status: observedStatus ?? BitcoinUtxoStatus.SeenOnMempool,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        isDepositAcknowledged: acknowledgeNewFunding || !isLiveDeposit,
        fundingRejectionReason:
          !wasSeenOnArgon && minimumSatoshis != null && satoshis < minimumSatoshis ? 'BelowMinimum' : undefined,
        mempoolObservation,
        firstSeenAt: dayjs.utc().toDate(),
        firstSeenOnArgonAt: seenOnArgonAt,
        firstSeenBitcoinHeight: mempoolObservation?.transactionBlockHeight ?? 0,
      });
      if (mempoolObservation) {
        await table.updateMempoolObservation(record, mempoolObservation, this.deps.getOracleBitcoinBlockHeight());
      }
      return record;
    }

    let needsUpdate = false;
    if (
      record.status === BitcoinUtxoStatus.Unattached &&
      record.spendStatus === BitcoinUtxoSpendStatus.Unspent &&
      !record.activeReleaseId &&
      mempoolObservation
    ) {
      const previousObservation = record.mempoolObservation;
      const blockHashChanged =
        mempoolObservation.transactionBlockHash &&
        previousObservation?.transactionBlockHash &&
        mempoolObservation.transactionBlockHash !== previousObservation.transactionBlockHash;

      if (
        !mempoolObservation.isConfirmed ||
        mempoolObservation.transactionBlockHeight !== previousObservation?.transactionBlockHeight ||
        blockHashChanged
      ) {
        record.status = BitcoinUtxoStatus.SeenOnMempool;
        needsUpdate = true;
      }
    }
    if (this.shouldUpdateObservedStatus(record, observedStatus)) {
      if (observedStatus === BitcoinUtxoStatus.FundingUtxo && !record.createdByReleaseId) {
        record.isDepositAcknowledged = false;
      }
      record.status = observedStatus;
      needsUpdate = true;
    }
    if (wasSeenOnArgon && record.fundingRejectionReason) {
      record.fundingRejectionReason = undefined;
      record.isDepositAcknowledged = false;
      needsUpdate = true;
    }
    if (
      record.status === BitcoinUtxoStatus.SeenOnMempool &&
      !record.fundingRejectionReason &&
      minimumSatoshis != null &&
      satoshis < minimumSatoshis
    ) {
      record.fundingRejectionReason = 'BelowMinimum';
      record.isDepositAcknowledged = false;
      needsUpdate = true;
    }
    if (record.satoshis !== satoshis) {
      record.satoshis = satoshis;
      needsUpdate = true;
    }
    if (wasSeenOnArgon && !record.firstSeenOnArgonAt) {
      record.firstSeenOnArgonAt = seenOnArgonAt ?? dayjs.utc().toDate();
      needsUpdate = true;
    }
    if (needsUpdate) {
      await table.updateObservedDeposit(record);
    }
    if (mempoolObservation) {
      await table.updateMempoolObservation(record, mempoolObservation, this.deps.getOracleBitcoinBlockHeight());
    }
    return record;
  }

  public publishUtxo(record: IBitcoinUtxoRecord): IBitcoinUtxoRecord {
    const existing = this.data.utxosById[record.id];
    const published = existing ?? record;
    if (existing && existing !== record) Object.assign(existing, record);

    this.data.utxosByKey[this.getUtxoKey(published.lockId, published.txid, published.vout)] = published;
    this.data.utxosById[published.id] = published;
    const lockUtxoIds = (this.data.utxoIdsByLockId[published.lockId] ??= []);
    if (!lockUtxoIds.includes(published.id)) lockUtxoIds.push(published.id);
    return published;
  }

  private getUtxoKey(lockId: number, txid: string, vout: number): string {
    return `${lockId}:${txid}:${vout}`;
  }

  public shouldUpdateObservedStatus(
    record: IBitcoinUtxoRecord,
    observedStatus?: BitcoinUtxoStatus,
  ): observedStatus is BitcoinUtxoStatus {
    if (!observedStatus) return false;
    if (record.status === observedStatus) return false;

    switch (observedStatus) {
      case BitcoinUtxoStatus.FundingUtxo:
        return record.status !== BitcoinUtxoStatus.FundingUtxo;
      case BitcoinUtxoStatus.Orphaned:
        return record.status !== BitcoinUtxoStatus.FundingUtxo;
      case BitcoinUtxoStatus.SeenOnMempool:
        return false;
      default:
        return false;
    }
  }

  public async getTable(): Promise<BitcoinUtxosTable> {
    const db = await this.deps.dbPromise;
    return db.bitcoinUtxosTable;
  }

  public getObservedStatusForUpsert(options?: {
    mempoolObservation?: IMempoolFundingObservation;
    markOrphaned?: boolean;
  }): BitcoinUtxoStatus | undefined {
    if (options?.markOrphaned) {
      return BitcoinUtxoStatus.Orphaned;
    }
    if (options?.mempoolObservation) {
      return BitcoinUtxoStatus.SeenOnMempool;
    }
    return undefined;
  }

  private hasConfirmedBitcoinSignal(record?: IBitcoinUtxoRecord): boolean {
    if (!record) return false;
    return record.firstSeenBitcoinHeight > 0 || record.mempoolObservation?.isConfirmed === true;
  }
}
