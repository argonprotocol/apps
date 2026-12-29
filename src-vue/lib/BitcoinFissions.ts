import {
  BitcoinFission,
  bigIntMin,
  readBitcoinGuaranteeFee,
  type ArgonClient,
  type ArgonQueryClient,
  type ArgonCurrentQueryClient,
  type BlockWatch,
  createDeferred,
  type Currency,
  type MiningFrames,
  groupEventsByExtrinsic,
  JsonExt,
  type IDeferred,
  type IBitcoinPendingMint,
  type IBlockHeaderInfo,
  type RuntimeSystemEventRecord,
  SingleFileQueue,
} from '@argonprotocol/apps-core';
import { u8aToHex } from '@argonprotocol/mainchain';
import { runtimeClient } from '@argonprotocol/runtime-client';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';

import { getMainchainClient } from '../stores/mainchain.ts';
import type { IBitcoinFissionRecord } from '../interfaces/IBitcoinFissionRecord.ts';
import type { IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import type { IBitcoinSecuritizationTerm } from '../interfaces/IBitcoinSecuritizationTerm.ts';
import { renewedBitcoinLockAt } from './recovery/BitcoinLockReplay.ts';
import { BitcoinLiquid } from './BitcoinLiquid.ts';
import type { Db } from './Db.ts';
import { BitcoinFissionRecovery, applyBitcoinFissionReservation } from './recovery/BitcoinFissions.ts';
import type { IHistoricalBitcoinLockRecord, IHistoricalBitcoinLiquidClose } from './recovery/BitcoinLockReplay.ts';
import type { TransactionInfo } from './TransactionInfo.ts';
import type { IAccountCollectionRecord } from './db/AccountCollectionsTable.ts';
import { readBitcoinEarningsBreakdown } from './recovery/BitcoinEarnings.ts';

type FissionEventRecords = {
  recordsByFissionId: Map<number, IBitcoinFissionRecord>;
  durableRecordsByFissionId: Map<number, IBitcoinFissionRecord>;
};

export class BitcoinFissions {
  public data: {
    fissionsById: Record<number, BitcoinFission>;
    activeFissionIds: Set<number>;
    pendingRepaymentLiquidIds: Set<number>;
    blockedRepaymentLiquidIds: Set<number>;
    blockedNewRepaymentLiquidIds: Set<number>;
    reservedFissionIdsByGatewayNonce: Map<bigint, readonly number[]>;
    minimumRatchetPercent: bigint;
    readiness: 'idle' | 'loading' | 'ready' | 'error';
    loadError?: Error;
    financialRevision: number;
    collections: IAccountCollectionRecord[];
    disbursementError?: Error;
  };

  public readonly recovery: BitcoinFissionRecovery;
  private waitForLoad?: IDeferred<void>;
  private readonly pendingMintSubscriptions = new Map<bigint, VoidFunction>();
  private readonly currentStateQueue = new SingleFileQueue();
  private pendingRefreshClient?: ArgonCurrentQueryClient;
  private coalescedRefreshPromise?: Promise<void>;
  private isClosed = false;
  private readonly earningsIndexesByFrame = new Map<number, bigint>();
  private readonly disbursementQueue = new SingleFileQueue();

  constructor(
    private readonly dbPromise: Promise<Db>,
    public readonly ownerAccount: string,
    private readonly blockWatch?: BlockWatch,
    private readonly currency?: Pick<Currency, 'fetchMainchainRatesAtBlock'>,
    private readonly miningFrames?: MiningFrames,
  ) {
    this.data = {
      fissionsById: {},
      activeFissionIds: new Set(),
      pendingRepaymentLiquidIds: new Set(),
      blockedRepaymentLiquidIds: new Set(),
      blockedNewRepaymentLiquidIds: new Set(),
      reservedFissionIdsByGatewayNonce: new Map(),
      minimumRatchetPercent: 0n,
      readiness: 'idle',
      financialRevision: 0,
      collections: [],
    };
    this.recovery = new BitcoinFissionRecovery(
      dbPromise,
      ownerAccount,
      () => this.getAll(),
      blockWatch && this.currency ? { blockWatch, currency: this.currency } : undefined,
    );
  }

  public async load(): Promise<void> {
    if (this.waitForLoad?.isRunning || this.waitForLoad?.isResolved) return this.waitForLoad.promise;

    this.waitForLoad = createDeferred<void>();
    this.data.readiness = 'loading';
    this.data.loadError = undefined;
    try {
      await this.loadState();
      this.data.readiness = 'ready';
      this.data.financialRevision += 1;
      this.waitForLoad.resolve();
      void this.refreshDisbursements();
    } catch (error) {
      this.data.readiness = 'error';
      this.data.loadError = error instanceof Error ? error : new Error(String(error));
      this.waitForLoad.reject(error);
    }
    return this.waitForLoad.promise;
  }

  public get currentLoadPromise(): Promise<void> {
    if (!this.waitForLoad) throw new Error('Bitcoin Fission loading has not started.');
    return this.waitForLoad.promise;
  }

  public async shutdown(): Promise<void> {
    this.isClosed = true;
    for (const unsubscribe of this.pendingMintSubscriptions.values()) unsubscribe();
    this.pendingMintSubscriptions.clear();
    await Promise.all([this.currentStateQueue.stop(true), this.disbursementQueue.stop(true)]);
  }

  public async refreshCurrent(client?: ArgonCurrentQueryClient): Promise<BitcoinFission[]> {
    return await this.currentStateQueue.add(async () => {
      const queryClient = client ?? this.blockWatch?.subscriptionClient ?? (await getMainchainClient(false));
      const {
        fissions: active,
        pendingRepaymentLiquidIds,
        blockedRepaymentLiquidIds,
        blockedNewRepaymentLiquidIds,
        reservedFissionIdsByGatewayNonce,
      } = await this.loadCurrentState(queryClient);

      this.data.minimumRatchetPercent = BigInt(
        queryClient.consts.bitcoinFissions.minimumRatchetPercent.times(100).toNumber(),
      );
      this.updateCurrentState(active);
      this.data.pendingRepaymentLiquidIds = pendingRepaymentLiquidIds;
      this.data.blockedRepaymentLiquidIds = blockedRepaymentLiquidIds;
      this.data.blockedNewRepaymentLiquidIds = blockedNewRepaymentLiquidIds;
      this.data.reservedFissionIdsByGatewayNonce = reservedFissionIdsByGatewayNonce;
      if (this.blockWatch?.subscriptionClient) {
        try {
          await this.syncPendingMintSubscriptions(this.blockWatch.subscriptionClient);
        } catch (error) {
          console.warn('[BitcoinFissions] Unable to subscribe to pending mints', error);
        }
      }
      return active;
    }).promise;
  }

  public refreshCurrentCoalesced(client: ArgonCurrentQueryClient): Promise<void> {
    this.pendingRefreshClient = client;
    if (this.coalescedRefreshPromise) return this.coalescedRefreshPromise;

    this.coalescedRefreshPromise = (async () => {
      let firstError: Error | undefined;
      while (this.pendingRefreshClient) {
        const nextClient = this.pendingRefreshClient;
        this.pendingRefreshClient = undefined;
        try {
          await this.refreshCurrent(nextClient);
        } catch (error) {
          firstError ??= error instanceof Error ? error : new Error(String(error));
        }
      }
      if (firstError) throw firstError;
    })().finally(() => {
      this.coalescedRefreshPromise = undefined;
    });
    return this.coalescedRefreshPromise;
  }

  public async prepareRecoveredHistory(
    locks: readonly IHistoricalBitcoinLockRecord[],
    lockIdByHistoricalUtxoId: ReadonlyMap<number, number>,
    closes: ReadonlyMap<number, IHistoricalBitcoinLiquidClose>,
    asOfBlock: number,
    snapshot?: Awaited<ReturnType<BlockWatch['getLatestFinalizedSnapshot']>>,
  ) {
    let currentState: Awaited<ReturnType<BitcoinFissions['loadCurrentState']>> | undefined;
    if (locks.some(lock => lock.renewedFromLockId != null)) {
      if (!this.blockWatch) throw new Error('A block watch is required to reconcile recovered Bitcoin renewals.');
      snapshot ??= await this.blockWatch.getLatestFinalizedSnapshot();
      const recoveredLocks = locks.map(({ utxoId, ...lock }) => ({
        ...lock,
        lockId: lockIdByHistoricalUtxoId.get(utxoId) ?? utxoId,
      }));
      currentState = await this.loadCurrentState(snapshot.api, recoveredLocks);
    }
    const prepared = await this.recovery.prepareHistoryReplay(
      locks,
      lockIdByHistoricalUtxoId,
      closes,
      currentState && { fissions: currentState.fissions, asOfBlock },
    );
    return { ...prepared, currentState, snapshot };
  }

  public async saveRecoveredRecord(
    transaction: Db,
    recovered: IBitcoinFissionRecord,
    asOfBlock: number,
    currentState?: Awaited<ReturnType<BitcoinFissions['loadCurrentState']>>,
  ): Promise<IBitcoinFissionRecord> {
    const locks = await transaction.bitcoinLocksTable.fetchAll();
    const position = {
      blockNumber: recovered.closedAtArgonBlock ?? asOfBlock,
      extrinsicIndex: recovered.closedExtrinsicIndex,
    };
    recovered = {
      ...recovered,
      lockId: renewedBitcoinLockAt(
        recovered.lockId,
        { blockNumber: recovered.createdAtArgonBlock, extrinsicIndex: recovered.createdExtrinsicIndex },
        position,
        locks,
      ),
    };
    const durable = await transaction.bitcoinFissionsTable.getByFissionId(recovered.ownerAccount, recovered.fissionId);
    let record = recovered;
    if (durable) {
      const hasRepaymentAllocation =
        (durable.repayments?.length ?? 0) > 0 ||
        (durable.initialSatoshis !== undefined && durable.satoshis < durable.initialSatoshis);
      const isMigrationSeed =
        durable.origin === 'lock-migration' && durable.ratchetNumber === 0 && !hasRepaymentAllocation;
      const fission = new BitcoinFission(durable);
      if (durable.origin === 'lock-migration') {
        // Migration identity is immutable; newer repayment snapshots retain their current allocation.
        fission.liquidId = recovered.liquidId;
        if (!hasRepaymentAllocation) fission.satoshis = recovered.satoshis;
        fission.createdAtArgonBlock = recovered.createdAtArgonBlock;
      }
      if (isMigrationSeed) {
        // Repair migration economics while letting the normal merge preserve a newer saved closure.
        fission.microgonsAtTargetPerBtc = recovered.microgonsAtTargetPerBtc;
        fission.liquidityPromised = recovered.liquidityPromised;
        fission.ratchetNumber = recovered.ratchetNumber;
        fission.lastUpdatedArgonBlock = durable.closedAtArgonBlock ?? recovered.lastUpdatedArgonBlock;
      }
      fission.mergeFinalizedRecord(recovered);
      if (isMigrationSeed) {
        // Keep both replayed repayment and newer mints already persisted during replay.
        for (const ratchet of fission.ratchets) {
          const replayed = recovered.ratchets.find(
            prior => prior.source === ratchet.source && prior.sourceRatchetIndex === ratchet.sourceRatchetIndex,
          );
          if (replayed?.amountMinted === ratchet.amountMinted) {
            ratchet.mintPending = bigIntMin(ratchet.mintPending, replayed.mintPending);
          }
        }
      }
      record = {
        ...fission,
        origin: fission.origin ?? durable.origin,
        createdAtArgonBlock: fission.createdAtArgonBlock ?? durable.createdAtArgonBlock,
        lastUpdatedArgonBlock: fission.lastUpdatedArgonBlock ?? durable.lastUpdatedArgonBlock,
        createdAt: fission.createdAt ?? durable.createdAt,
        updatedAt: fission.updatedAt ?? durable.updatedAt,
      };
    }
    await transaction.bitcoinFissionsTable.replaceRecord(record);
    transaction.afterCommit(() => {
      if (currentState) {
        const current = currentState.fissions.find(fission => fission.fissionId === record.fissionId);
        const loaded = this.data.fissionsById[record.fissionId];
        if (current && loaded) current.reconcilePendingMints(loaded.pendingMints);
        this.updateFinalizedState(current ? [current] : [], [record]);
        if (!current) this.data.activeFissionIds.delete(record.fissionId);
      } else {
        const fission = this.data.fissionsById[record.fissionId];
        if (fission) fission.lockId = Math.max(fission.lockId, record.lockId);
      }
    });
    return record;
  }

  public async publishRecoveredHistory(records: readonly IBitcoinFissionRecord[]): Promise<void> {
    if (!records.length) return;
    await this.updateRecoveredState(records);
    await this.refreshDisbursements();
  }

  /** Receipts remain authoritative even when a missing history prevents their Liquid attribution. */
  public async refreshDisbursements(): Promise<void> {
    if (!this.blockWatch || !this.miningFrames || this.isClosed) return;
    if (this.data.readiness !== 'ready') await this.currentLoadPromise;
    const blockWatch = this.blockWatch;
    const miningFrames = this.miningFrames;
    await this.disbursementQueue
      .add(async () => {
        const table = (await this.dbPromise).accountCollectionsTable;
        const collections = (await table.fetchAll()).filter(receipt => receipt.account === this.ownerAccount);
        this.data.collections = [...collections];
        const fissions = this.getRecords().map(
          fission =>
            new BitcoinFission({
              ...fission,
              ratchets: fission.ratchets.map(ratchet => ({ ...ratchet })),
              repayments: fission.repayments.map(repayment => ({ ...repayment })),
            }),
        );
        try {
          if (
            collections.some(
              receipt =>
                (receipt.amounts.bitcoinEarnings > 0n || (receipt.withheld?.bitcoinEarnings ?? 0n) > 0n) &&
                !receipt.bitcoinEarningsByLiquid,
            )
          ) {
            await miningFrames.isLoadedPromise;
          }
          for (const [index, receipt] of collections.entries()) {
            const gross = receipt.amounts.bitcoinEarnings + (receipt.withheld?.bitcoinEarnings ?? 0n);
            if (gross === 0n || receipt.bitcoinEarningsByLiquid) continue;
            const breakdown = await readBitcoinEarningsBreakdown({
              receipt,
              collections,
              fissions,
              blockWatch,
              miningFrames,
              indexesByFrame: this.earningsIndexesByFrame,
            });
            if (!breakdown)
              throw new Error(
                'Bitcoin disbursements need complete Liquid history. Run Find Missing Data to restore the breakdown.',
              );
            await table.recordBitcoinEarnings({ ...receipt, bitcoinEarningsByLiquid: breakdown });
            collections[index] = { ...receipt, bitcoinEarningsByLiquid: breakdown };
          }
          this.data.disbursementError = undefined;
        } catch (error) {
          this.data.disbursementError = error instanceof Error ? error : new Error(String(error));
        }
        this.data.collections = collections;
        this.data.financialRevision += 1;
      })
      .promise.catch(error => {
        this.data.disbursementError = error instanceof Error ? error : new Error(String(error));
      });
  }

  public async recordFinalizedTransaction(txInfo: TransactionInfo): Promise<void> {
    if (this.data.readiness === 'error') await this.load();
    else if (this.data.readiness !== 'ready') await this.currentLoadPromise;

    const blockNumber = txInfo.tx.blockHeight ?? txInfo.txResult.blockNumber;
    const blockHash = txInfo.tx.blockHash ?? (txInfo.txResult.blockHash && u8aToHex(txInfo.txResult.blockHash));
    const extrinsicIndex = txInfo.tx.blockExtrinsicIndex ?? txInfo.txResult.extrinsicIndex;
    if (!this.blockWatch || blockNumber === undefined || !blockHash || extrinsicIndex === undefined) {
      throw new Error(`Finalized transaction #${txInfo.tx.id} is missing its Fission history location`);
    }

    const block = await this.blockWatch.getHeader(blockNumber);
    if (block.blockHash.toLowerCase() !== blockHash.toLowerCase()) {
      throw new Error(`Finalized transaction #${txInfo.tx.id} does not match block ${blockNumber}`);
    }
    const events = await this.blockWatch.getEvents(block);
    const finalizedClient = await this.blockWatch.getApi(block);
    const { api: currentClient } = await this.blockWatch.getLatestFinalizedSnapshot();
    await this.recordFinalizedBlock(block, events, finalizedClient, currentClient);
    await this.refreshDisbursements();
  }

  public async syncFinalizedBlock(
    block: IBlockHeaderInfo,
    events: readonly RuntimeSystemEventRecord[],
    finalizedClient: ArgonCurrentQueryClient,
    currentClient: ArgonCurrentQueryClient = finalizedClient,
  ): Promise<void> {
    if (!events.some(({ event }) => BitcoinFission.isOwnedEvent(event, this.ownerAccount))) {
      await this.refreshCurrentCoalesced(currentClient);
      return;
    }

    if (this.data.readiness === 'error') await this.load();
    else if (this.data.readiness !== 'ready') await this.currentLoadPromise;
    await this.recordFinalizedBlock(block, events, finalizedClient, currentClient);
    await this.refreshDisbursements();
  }

  public async recordFinalizedRollover(
    transaction: Db,
    {
      block,
      event,
      eventIndex,
      events,
    }: {
      block: IBlockHeaderInfo;
      event: Extract<HistoricalEvent, { section: 'bitcoinLocks'; method: 'BitcoinLockRolledOver' }>;
      eventIndex: number;
      events: readonly RuntimeSystemEventRecord[];
    },
  ): Promise<void> {
    const { lockId, successorLockId } = event.data;
    const closedBefore = new Set(
      events.slice(0, eventIndex).flatMap(({ event }) => {
        if (event.section !== 'bitcoinFissions' || event.data.accountId !== this.ownerAccount) return [];
        if (event.method !== 'FissionClosed' && event.method !== 'FissionClosedByLock') return [];
        return [event.data.fissionId];
      }),
    );
    const records = await transaction.bitcoinFissionsTable.fetchAll(this.ownerAccount);
    for (const record of records) {
      if (record.lockId !== lockId || record.createdAtArgonBlock >= block.blockNumber) continue;
      if (record.closedAtArgonBlock !== undefined && record.closedAtArgonBlock < block.blockNumber) continue;
      if (closedBefore.has(record.fissionId)) continue;
      record.lockId = successorLockId;
      for (let index = eventIndex + 1; index < events.length; index += 1) {
        const closing = events[index].event;
        if (closing.section !== 'bitcoinFissions' || closing.method !== 'FissionClosedByLock') continue;
        if (closing.data.accountId !== this.ownerAccount || closing.data.fissionId !== record.fissionId) continue;
        Object.assign(record, BitcoinFission.applyEventToRecord({ record, block, event: closing, eventIndex: index }));
      }
      await transaction.bitcoinFissionsTable.replaceRecord(record);
    }
    transaction.afterCommit(() => {
      for (const record of records) {
        if (record.lockId !== successorLockId) continue;
        let fission = this.data.fissionsById[record.fissionId];
        if (!fission) this.data.fissionsById[record.fissionId] = fission = new BitcoinFission(record);
        if (record.closedAtArgonBlock === block.blockNumber) {
          fission.mergeFinalizedRecord(record);
          this.data.activeFissionIds.delete(record.fissionId);
        } else if (fission.closedAtArgonBlock === undefined) {
          this.data.activeFissionIds.add(record.fissionId);
        }
      }
      for (const fission of Object.values(this.data.fissionsById)) {
        if (fission.lockId !== lockId || fission.createdAtArgonBlock === undefined) continue;
        if (fission.createdAtArgonBlock >= block.blockNumber) continue;
        if (fission.closedAtArgonBlock !== undefined && fission.closedAtArgonBlock < block.blockNumber) continue;
        if (!closedBefore.has(fission.fissionId)) fission.lockId = successorLockId;
      }
      this.data.financialRevision += 1;
    });
  }

  private async recordFinalizedBlock(
    block: IBlockHeaderInfo,
    events: readonly RuntimeSystemEventRecord[],
    finalizedClient: ArgonQueryClient,
    currentClient: ArgonCurrentQueryClient,
  ): Promise<void> {
    await this.currentStateQueue.add(async () => {
      // Event history uses its inclusion block; current state uses the newest known finalized snapshot.
      const currentBlock = this.blockWatch?.finalizedBlockHeader;
      if (currentBlock && currentBlock.blockNumber > block.blockNumber) {
        currentClient = (await this.blockWatch.getLatestFinalizedSnapshot()).api;
      }
      const [
        {
          fissions: current,
          pendingRepaymentLiquidIds,
          blockedRepaymentLiquidIds,
          blockedNewRepaymentLiquidIds,
          reservedFissionIdsByGatewayNonce,
        },
        records,
      ] = await Promise.all([
        this.loadCurrentState(currentClient),
        this.recordFinalizedEvents({ block, events, finalizedClient, currentClient }),
      ]);
      for (const record of records) {
        const snapshot = current.find(fission => fission.fissionId === record.fissionId);
        if (!snapshot || record.closedAtArgonBlock !== undefined) continue;
        if ((snapshot.lastUpdatedArgonBlock ?? 0) < record.lastUpdatedArgonBlock) continue;

        const fission = new BitcoinFission(record);
        fission.applyCurrentSnapshot(snapshot);
        Object.assign(record, fission);
      }
      await this.saveFinalizedRecords(records);
      this.updateFinalizedState(current, records);
      this.data.pendingRepaymentLiquidIds = pendingRepaymentLiquidIds;
      this.data.blockedRepaymentLiquidIds = blockedRepaymentLiquidIds;
      this.data.blockedNewRepaymentLiquidIds = blockedNewRepaymentLiquidIds;
      this.data.reservedFissionIdsByGatewayNonce = reservedFissionIdsByGatewayNonce;
      if (this.blockWatch?.subscriptionClient) {
        try {
          await this.syncPendingMintSubscriptions(this.blockWatch.subscriptionClient);
        } catch (error) {
          console.warn('[BitcoinFissions] Unable to subscribe to pending mints', error);
        }
      }
    }).promise;
  }

  private async recordFinalizedEvents({
    block,
    events,
    finalizedClient,
    currentClient,
    staging = { recordsByFissionId: new Map(), durableRecordsByFissionId: new Map() },
  }: {
    block: IBlockHeaderInfo;
    events: readonly RuntimeSystemEventRecord[];
    finalizedClient: ArgonQueryClient;
    currentClient: ArgonCurrentQueryClient;
    staging?: FissionEventRecords;
  }): Promise<IBitcoinFissionRecord[]> {
    const table = await this.dbPromise.then(db => db.bitcoinFissionsTable);
    const fissionIds = new Set(
      events.flatMap(({ event }) =>
        BitcoinFission.isOwnedEvent(event, this.ownerAccount) ? [event.data.fissionId] : [],
      ),
    );
    const { recordsByFissionId, durableRecordsByFissionId } = staging;
    for (const fissionId of fissionIds) {
      if (recordsByFissionId.has(fissionId)) continue;
      const record =
        durableRecordsByFissionId.get(fissionId) ?? (await table.getByFissionId(this.ownerAccount, fissionId));
      if (!record) continue;
      durableRecordsByFissionId.set(fissionId, record);
      recordsByFissionId.set(fissionId, JsonExt.parse(JsonExt.stringify(record)));
    }
    const affectedRecords = new Map<number, IBitcoinFissionRecord>();

    for (const { extrinsicEvents, extrinsicIndex } of groupEventsByExtrinsic(events)) {
      const fissionEvents = extrinsicEvents.filter(event => BitcoinFission.isOwnedEvent(event, this.ownerAccount));
      if (!fissionEvents.length) continue;

      const feeEvent = extrinsicEvents.find(event => {
        return event.section === 'transactionPayment' && event.method === 'TransactionFeePaid';
      });
      let transactionFee: bigint | undefined;
      if (feeEvent?.section === 'transactionPayment' && feeEvent.method === 'TransactionFeePaid') {
        transactionFee = feeEvent.data.who === this.ownerAccount ? feeEvent.data.actualFee : 0n;
      }

      for (const event of fissionEvents) {
        const netSecurityFee = readBitcoinGuaranteeFee(
          extrinsicEvents,
          extrinsicEvents.indexOf(event),
          this.ownerAccount,
        );
        const fissionId = event.data.fissionId;
        let existing = recordsByFissionId.get(fissionId);
        if (event.section === 'bitcoinFissions' && event.method === 'FissionCreated') {
          if (existing?.origin === 'lock-migration') {
            throw new Error(`Bitcoin Fission ${fissionId} has both migration and creation origins`);
          }
          const record = BitcoinFission.createRecordFromEvent({
            block,
            event,
            eventIndex: events.findIndex(record => record.event === event),
            extrinsicIndex,
            transactionFee,
            netSecurityFee,
          });
          if (existing) {
            const fission = new BitcoinFission(existing);
            fission.enrichHistory(record);
            Object.assign(record, fission);
          }
          recordsByFissionId.set(fissionId, record);
          affectedRecords.set(fissionId, record);
          continue;
        }
        const isClosing = event.method === 'FissionClosed' || event.method === 'FissionClosedByLock';
        const alreadyConfirmed = existing?.closedAtArgonBlock === block.blockNumber;
        let beforeClose: BitcoinFission | undefined;
        if (isClosing && !alreadyConfirmed) {
          if (!this.blockWatch) throw new Error('A block watch is required to read the state before closure.');
          const parent = { blockNumber: block.blockNumber - 1, blockHash: block.parentHash };
          beforeClose = await BitcoinFission.get(
            runtimeClient(await this.blockWatch.getApi(parent)),
            this.ownerAccount,
            fissionId,
          );
          if (
            !existing &&
            beforeClose &&
            (beforeClose.lastUpdatedArgonBlock ?? block.blockNumber) < block.blockNumber
          ) {
            const repaired = await this.readMissingReservationRecords({
              fissions: [beforeClose],
              currentClient,
              staging,
            });
            for (const record of repaired) affectedRecords.set(record.fissionId, record);
            existing = recordsByFissionId.get(fissionId);
          }
        }
        if (!existing) throw new Error(`Bitcoin Fission ${fissionId} history is missing its creation event`);
        if (event.section === 'bitcoinFissions' && event.method === 'FissionRepaymentReserved') {
          const { original, reserved } = applyBitcoinFissionReservation(
            {
              record: existing,
              event,
              block,
              eventIndex: events.findIndex(record => record.event === event),
              extrinsicIndex,
            },
            durableRecordsByFissionId.get(fissionId),
          );
          recordsByFissionId.set(fissionId, original);
          affectedRecords.set(fissionId, original);
          if (reserved) {
            const prior = recordsByFissionId.get(reserved.fissionId);
            if (prior) {
              const merged = new BitcoinFission(prior);
              merged.mergeFinalizedRecord(reserved);
              Object.assign(reserved, merged);
            }
            recordsByFissionId.set(reserved.fissionId, reserved);
            affectedRecords.set(reserved.fissionId, reserved);
          }
          continue;
        }
        if (event.section === 'mint') {
          // The live subscription may already have observed this mint; reconcile the queue once below.
          affectedRecords.set(fissionId, existing);
          continue;
        }

        let btcPriceAtCloseMicrogons: bigint | undefined;
        if (isClosing && !alreadyConfirmed) {
          const original = recordsByFissionId.get(existing.originalFissionId ?? fissionId);
          const allocatedInBlock = original?.repaymentReservations?.some(
            value => value.reservedFissionId === fissionId && value.blockHash === block.blockHash,
          );
          if (beforeClose || !allocatedInBlock)
            BitcoinFission.applyClosingState(existing, beforeClose, block.blockNumber);
        }
        if (this.currency && event.section === 'bitcoinFissions' && isClosing) {
          const rates = await this.currency.fetchMainchainRatesAtBlock({ api: finalizedClient, block });
          btcPriceAtCloseMicrogons = rates.BTC;
        }
        const record = BitcoinFission.applyEventToRecord({
          record: existing,
          block,
          event,
          eventIndex: events.findIndex(record => record.event === event),
          extrinsicIndex,
          transactionFee,
          netSecurityFee,
          btcPriceAtCloseMicrogons,
        });
        const fission = new BitcoinFission(existing);
        fission.mergeFinalizedRecord(record);
        Object.assign(record, fission);
        recordsByFissionId.set(fissionId, record);
        affectedRecords.set(fissionId, record);
      }
    }

    const finalizedRecords = [...affectedRecords.values()];
    if (!finalizedRecords.length) return [];

    const finalizedFissions = finalizedRecords.map(record => new BitcoinFission(record));
    await this.loadPendingMints(currentClient, finalizedFissions);
    for (const fission of finalizedFissions) {
      const record = affectedRecords.get(fission.fissionId);
      if (record) record.ratchets = fission.ratchets;
    }

    return finalizedRecords;
  }

  private async readMissingReservationRecords({
    fissions,
    currentClient,
    staging,
  }: {
    fissions: readonly BitcoinFission[];
    currentClient: ArgonCurrentQueryClient;
    staging: FissionEventRecords;
  }): Promise<IBitcoinFissionRecord[]> {
    if (!this.blockWatch) throw new Error('A block watch is required to repair Bitcoin reservation history.');
    const repaired = new Map<number, IBitcoinFissionRecord>();
    const blocks = [...new Set(fissions.map(fission => fission.lastUpdatedArgonBlock!))].sort(
      (left, right) => left - right,
    );
    for (const blockNumber of blocks) {
      const block = await this.blockWatch.getHeader(blockNumber);
      const { api, events } = await this.blockWatch.getEventsWithSpec(block);
      const missing = fissions.filter(fission => fission.lastUpdatedArgonBlock === blockNumber);
      for (const fission of missing) {
        const hasReservation = events.some(
          ({ event }) =>
            event.section === 'bitcoinFissions' &&
            event.method === 'FissionRepaymentReserved' &&
            event.data.accountId === this.ownerAccount &&
            event.data.reservedFissionId === fission.fissionId,
        );
        if (!hasReservation)
          throw new Error(`Bitcoin Fission ${fission.fissionId} needs Find Missing Data to repair its origin.`);
      }
      const records = await this.recordFinalizedEvents({
        block,
        events,
        finalizedClient: api,
        currentClient,
        staging,
      });
      for (const record of records) repaired.set(record.fissionId, record);
      for (const native of missing) {
        const record = staging.recordsByFissionId.get(native.fissionId);
        if (!record)
          throw new Error(`Bitcoin Fission ${native.fissionId} needs Find Missing Data to repair its origin.`);
        const sameBacking =
          record.satoshis === native.satoshis && record.liquidityPromised === native.liquidityPromised;
        const sameBasis =
          record.microgonsAtTargetPerBtc === native.microgonsAtTargetPerBtc &&
          record.ratchetNumber === native.ratchetNumber;
        if (!sameBacking || !sameBasis)
          throw new Error(`Bitcoin Fission ${native.fissionId} needs Find Missing Data to repair its source history.`);
        const fission = new BitcoinFission({ ...record, lockId: native.lockId });
        fission.applyCurrentSnapshot(native);
        Object.assign(record, fission);
      }
    }
    return [...repaired.values()];
  }

  private async saveFinalizedRecords(records: readonly IBitcoinFissionRecord[]): Promise<void> {
    const db = await this.dbPromise;
    await db.transaction(async transaction => {
      for (const record of records) {
        const durable = await transaction.bitcoinFissionsTable.getByFissionId(this.ownerAccount, record.fissionId);
        if (durable) {
          const fission = new BitcoinFission(durable);
          fission.mergeFinalizedRecord(record);
          Object.assign(record, fission);
        }
        await transaction.bitcoinFissionsTable.replaceRecord(record);
      }
    });
  }

  public async loadCurrentState(client: ArgonCurrentQueryClient, recoveredLocks?: readonly IBitcoinLockRecord[]) {
    const [fissions, restrictions] = await Promise.all([
      BitcoinFission.getAllByOwner(client, this.ownerAccount),
      BitcoinFission.getRepaymentRestrictions(client, this.ownerAccount),
    ]);
    await this.loadPendingMints(client, fissions, recoveredLocks);
    for (const fission of fissions)
      fission.isReservedForRepayment = restrictions.reservedFissionIds.has(fission.fissionId);
    return { fissions, ...restrictions };
  }

  private async loadPendingMints(
    client: ArgonCurrentQueryClient,
    fissions: readonly BitcoinFission[],
    recoveredLocks: readonly IBitcoinLockRecord[] = [],
  ): Promise<void> {
    const lockIds = new Set(fissions.map(fission => fission.lockId));
    const locks = [...recoveredLocks, ...(await (await this.dbPromise).bitcoinLocksTable.fetchAll())];
    for (const lockId of lockIds) {
      const sourceLockId = locks.find(lock => lock.lockId === lockId)?.renewedFromLockId;
      if (sourceLockId !== undefined) lockIds.add(sourceLockId);
    }
    const pendingMints = await BitcoinFission.pendingMintsForLocks(client, [...lockIds]);
    const pendingMintsByFissionId = new Map<number, IBitcoinPendingMint[]>();
    for (const mint of pendingMints) {
      if (mint.ownerAccount !== this.ownerAccount) continue;

      const fissionMints = pendingMintsByFissionId.get(mint.fissionId) ?? [];
      fissionMints.push(mint);
      pendingMintsByFissionId.set(mint.fissionId, fissionMints);
    }

    for (const fission of fissions) {
      fission.reconcilePendingMints(pendingMintsByFissionId.get(fission.fissionId) ?? []);
    }
  }

  public getAll(): BitcoinFission[] {
    return this.getRecords().filter(fission => this.data.activeFissionIds.has(fission.fissionId));
  }

  public getArchived(): BitcoinFission[] {
    return this.getRecords().filter(fission => !this.data.activeFissionIds.has(fission.fissionId));
  }

  public getRecords(): BitcoinFission[] {
    return Object.values(this.data.fissionsById).filter(fission => fission.createdAtArgonBlock !== undefined);
  }

  public getPendingLiquids(): BitcoinLiquid[] {
    return createBitcoinLiquids({
      fissions: Object.values(this.data.fissionsById).filter(fission => fission.createdAtArgonBlock === undefined),
    });
  }

  public publishPendingFissions(fissions: readonly BitcoinFission[]): void {
    for (const fission of fissions) {
      if (this.data.fissionsById[fission.fissionId]) continue;
      this.data.fissionsById[fission.fissionId] = fission;
    }
  }

  public discardPendingLiquid(liquidId: number): void {
    for (const fission of Object.values(this.data.fissionsById)) {
      if (fission.liquidId === liquidId && fission.createdAtArgonBlock === undefined) {
        delete this.data.fissionsById[fission.fissionId];
      }
    }
  }

  public getLiquids(): BitcoinLiquid[] {
    return createBitcoinLiquids({ fissions: this.getRecords() });
  }

  public getLiquidIdsForLock(lockId: number): number[] {
    return [
      ...new Set(
        this.getAll()
          .filter(fission => fission.lockId === lockId)
          .map(fission => fission.liquidId),
      ),
    ];
  }

  private async loadState(): Promise<void> {
    const recordsPromise = this.dbPromise.then(db => db.bitcoinFissionsTable.fetchAll(this.ownerAccount));
    const collectionsPromise = this.dbPromise.then(db => db.accountCollectionsTable.fetchAll());
    if (this.blockWatch) await this.blockWatch.start();
    const client = this.blockWatch?.subscriptionClient ?? (await getMainchainClient(false));
    const [
      records,
      {
        fissions: current,
        pendingRepaymentLiquidIds,
        blockedRepaymentLiquidIds,
        blockedNewRepaymentLiquidIds,
        reservedFissionIdsByGatewayNonce,
      },
      collections,
    ] = await Promise.all([recordsPromise, this.loadCurrentState(client), collectionsPromise]);
    this.data.collections = collections.filter(receipt => receipt.account === this.ownerAccount);
    this.data.minimumRatchetPercent = BigInt(client.consts.bitcoinFissions.minimumRatchetPercent.times(100).toNumber());
    const recordsByFissionId = new Map(records.map(record => [record.fissionId, record]));
    const finalizedBlock = this.blockWatch?.finalizedBlockHeader?.blockNumber ?? -1;
    const missingReservations = current.filter(
      fission =>
        fission.isReservedForRepayment &&
        !recordsByFissionId.has(fission.fissionId) &&
        (fission.lastUpdatedArgonBlock ?? Infinity) <= finalizedBlock,
    );
    if (missingReservations.length) {
      let repaired: IBitcoinFissionRecord[] = [];
      try {
        repaired = await this.readMissingReservationRecords({
          fissions: missingReservations,
          currentClient: client,
          staging: { recordsByFissionId: new Map(), durableRecordsByFissionId: recordsByFissionId },
        });
      } catch (error) {
        // Current backing must remain available so import and Find Missing Data can reconstruct its origin.
        console.warn('[BitcoinFissions] Reservation origins need historical recovery', error);
      }
      await this.saveFinalizedRecords(repaired);
      for (const record of repaired) recordsByFissionId.set(record.fissionId, record);
    }
    this.restoreLoadedState([...recordsByFissionId.values()], current);
    this.data.pendingRepaymentLiquidIds = pendingRepaymentLiquidIds;
    this.data.blockedRepaymentLiquidIds = blockedRepaymentLiquidIds;
    this.data.blockedNewRepaymentLiquidIds = blockedNewRepaymentLiquidIds;
    this.data.reservedFissionIdsByGatewayNonce = reservedFissionIdsByGatewayNonce;
    await this.loadPendingMints(client, this.getArchived());
    const subscriptionClient = this.blockWatch?.subscriptionClient;
    if (subscriptionClient) {
      try {
        await this.syncPendingMintSubscriptions(subscriptionClient);
      } catch (error) {
        console.warn('[BitcoinFissions] Unable to subscribe to pending mints', error);
      }
    }
  }

  private restoreLoadedState(records: readonly IBitcoinFissionRecord[], current: readonly BitcoinFission[]): void {
    const currentIds = new Set(current.map(fission => fission.fissionId));
    // Migrated rows are reconstruction seeds. Load one only after the chain confirms it active or replay records its closure.
    const recordsWithKnownLifecycle = records.filter(record => this.hasKnownLifecycle(record, currentIds));
    const retainedIds = new Set(recordsWithKnownLifecycle.map(record => record.fissionId));
    for (const fission of current) retainedIds.add(fission.fissionId);
    for (const fission of this.getRecords()) {
      if (!retainedIds.has(fission.fissionId)) delete this.data.fissionsById[fission.fissionId];
    }
    for (const record of recordsWithKnownLifecycle) {
      const fission = this.data.fissionsById[record.fissionId];
      if (fission) fission.mergeFinalizedRecord(record);
      else this.data.fissionsById[record.fissionId] = new BitcoinFission(record);
    }
    for (const snapshot of current) {
      const fission = this.data.fissionsById[snapshot.fissionId];
      if (fission) fission.applyCurrentSnapshot(snapshot);
      else this.data.fissionsById[snapshot.fissionId] = snapshot;
    }
    this.data.activeFissionIds = new Set(
      current.flatMap(snapshot => {
        const fission = this.data.fissionsById[snapshot.fissionId];
        return fission?.closedAtArgonBlock === undefined ? [snapshot.fissionId] : [];
      }),
    );
  }

  private updateCurrentState(current: readonly BitcoinFission[]): void {
    this.updateFissionsFromCurrent(current);
    for (const fission of current) {
      const stored = this.data.fissionsById[fission.fissionId];
      if (stored?.closedAtArgonBlock === undefined) {
        this.data.activeFissionIds.add(fission.fissionId);
      }
    }
    if (this.data.readiness === 'ready') this.data.financialRevision += 1;
  }

  private updateFinalizedState(current: readonly BitcoinFission[], records: readonly IBitcoinFissionRecord[]): void {
    for (const record of records) this.updateFissionFromRecord(record);
    this.updateFissionsFromCurrent(current);
    for (const fission of current) {
      if (this.data.fissionsById[fission.fissionId]?.closedAtArgonBlock === undefined) {
        this.data.activeFissionIds.add(fission.fissionId);
      }
    }
    for (const record of records) {
      if (record.closedAtArgonBlock === undefined) this.data.activeFissionIds.add(record.fissionId);
      else this.data.activeFissionIds.delete(record.fissionId);
    }
    if (this.data.readiness === 'ready') this.data.financialRevision += 1;
  }

  private async updateRecoveredState(records: readonly IBitcoinFissionRecord[]): Promise<void> {
    const recordsWithKnownLifecycle = records.filter(record =>
      this.hasKnownLifecycle(record, this.data.activeFissionIds),
    );
    if (!recordsWithKnownLifecycle.length) return;
    for (const record of recordsWithKnownLifecycle) {
      const fission = this.data.fissionsById[record.fissionId];
      if (!fission) this.data.fissionsById[record.fissionId] = new BitcoinFission(record);
      else if (this.data.activeFissionIds.has(record.fissionId)) fission.enrichHistory(record);
      else fission.mergeFinalizedRecord(record);
    }

    const client = this.blockWatch?.subscriptionClient;
    if (client) {
      try {
        await this.loadPendingMints(
          client,
          recordsWithKnownLifecycle.flatMap(record => {
            const fission = this.data.fissionsById[record.fissionId];
            return fission ? [fission] : [];
          }),
        );
        await this.syncPendingMintSubscriptions(client);
      } catch (error) {
        console.warn('[BitcoinFissions] Unable to refresh recovered pending mints', error);
      }
    }
    if (this.data.readiness === 'ready') this.data.financialRevision += 1;
  }

  private hasKnownLifecycle(record: IBitcoinFissionRecord, activeIds: ReadonlySet<number>): boolean {
    return (
      record.origin !== 'lock-migration' || record.closedAtArgonBlock !== undefined || activeIds.has(record.fissionId)
    );
  }

  private updateFissionFromRecord(record: IBitcoinFissionRecord): void {
    const fission = this.data.fissionsById[record.fissionId];
    if (!fission) {
      this.data.fissionsById[record.fissionId] = new BitcoinFission(record);
      return;
    }

    fission.mergeFinalizedRecord(record);
  }

  private updateFissionsFromCurrent(currentFissions: readonly BitcoinFission[]): void {
    for (const current of currentFissions) {
      const fission = this.data.fissionsById[current.fissionId];
      if (fission) {
        if (
          fission.closedAtArgonBlock !== undefined ||
          (current.lastUpdatedArgonBlock ?? 0) < (fission.lastUpdatedArgonBlock ?? 0) ||
          current.ratchetNumber < fission.ratchetNumber
        ) {
          continue;
        }
        fission.applyCurrentSnapshot(current);
      } else {
        this.data.fissionsById[current.fissionId] = current;
      }
    }
  }

  private async syncPendingMintSubscriptions(client: ArgonClient): Promise<void> {
    if (this.isClosed) return;

    const pendingByQueueIndex = new Map(
      this.getRecords().flatMap(fission => fission.pendingMints.map(mint => [mint.queueIndex, mint] as const)),
    );

    for (const [queueIndex, unsubscribe] of this.pendingMintSubscriptions) {
      if (pendingByQueueIndex.has(queueIndex)) continue;

      this.pendingMintSubscriptions.delete(queueIndex);
      unsubscribe();
    }

    const additions: Promise<void>[] = [];
    for (const [queueIndex, mint] of pendingByQueueIndex) {
      if (this.pendingMintSubscriptions.has(queueIndex)) continue;

      additions.push(this.subscribeToPendingMint(client, mint));
    }

    await Promise.all(additions);
  }

  private async subscribeToPendingMint(client: ArgonClient, mint: IBitcoinPendingMint): Promise<void> {
    if (this.isClosed) return;

    const { queueIndex, fissionId } = mint;
    let unsubscribe: VoidFunction | undefined;
    const stop = () => unsubscribe?.();
    this.pendingMintSubscriptions.set(queueIndex, stop);

    try {
      unsubscribe = await client.query.mint.pendingBitcoinMintsByIndex(queueIndex, pendingMint => {
        if (this.isClosed) return;

        void this.currentStateQueue
          .add(async () => {
            const fission = this.data.fissionsById[fissionId];
            const currentMint = fission?.pendingMints.find(current => current.queueIndex === queueIndex);
            let didChange = false;
            if (!pendingMint || !currentMint) {
              if (currentMint) {
                fission.reconcilePendingMints(fission.pendingMints.filter(current => current !== currentMint));
                didChange = true;
              }
              if (this.pendingMintSubscriptions.get(queueIndex) === stop) {
                this.pendingMintSubscriptions.delete(queueIndex);
              }
              stop();
            } else if (
              currentMint.remainingAmount !== pendingMint.remainingAmount ||
              currentMint.maxAmountPerFrame !== pendingMint.maxAmountPerFrame
            ) {
              currentMint.remainingAmount = pendingMint.remainingAmount;
              currentMint.maxAmountPerFrame = pendingMint.maxAmountPerFrame;
              fission.reconcilePendingMints(fission.pendingMints);
              didChange = true;
            }
            if (didChange && fission) {
              this.data.financialRevision += 1;
              await (await this.dbPromise).bitcoinFissionsTable.updateMintPending(fission);
            }
          })
          .promise.catch(error => console.warn(`[BitcoinFissions] Unable to update mint ${queueIndex}`, error));
      });
    } catch (error) {
      if (this.pendingMintSubscriptions.get(queueIndex) === stop) this.pendingMintSubscriptions.delete(queueIndex);
      throw error;
    }

    if (this.pendingMintSubscriptions.get(queueIndex) !== stop) stop();
  }
}

export function createBitcoinLiquids(args: {
  fissions: readonly BitcoinFission[];
  terms?: readonly IBitcoinSecuritizationTerm[];
  securitizationCostsByLiquidId?: ReadonlyMap<number, bigint>;
  locks?: readonly IBitcoinLockRecord[];
}): BitcoinLiquid[] {
  const { fissions, terms, securitizationCostsByLiquidId } = args;
  const fissionsByLiquidId = new Map<number, BitcoinFission[]>();
  for (const fission of fissions) {
    const liquidFissions = fissionsByLiquidId.get(fission.liquidId) ?? [];
    liquidFissions.push(fission);
    fissionsByLiquidId.set(fission.liquidId, liquidFissions);
  }
  return [...fissionsByLiquidId]
    .sort(([left], [right]) => left - right)
    .map(([liquidId, liquidFissions]) =>
      BitcoinLiquid.create({
        liquidId,
        fissions: liquidFissions,
        terms,
        locks: args.locks,
        securitizationCost: securitizationCostsByLiquidId?.get(liquidId),
      }),
    );
}
