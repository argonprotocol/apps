import {
  BitcoinFission,
  readBitcoinGuaranteeFee,
  convertBitcoinTargetValueToPricePerBtc,
  type BlockWatch,
  type ArgonApi,
  type Currency,
  JsonExt,
  type IBitcoinFission,
  type IBlockHeaderInfo,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';

import type { IBitcoinFissionRecord, IBitcoinFissionRatchetRecord } from '../../interfaces/IBitcoinFissionRecord.ts';
import { BitcoinLockStatus } from '../../interfaces/IBitcoinLockRecord.ts';
import {
  bitcoinLockAt,
  renewedBitcoinLockAt,
  type BitcoinLockRenewals,
  type IHistoricalBitcoinLiquidClose,
  type IHistoricalBitcoinLockRecord,
} from './BitcoinLockReplay.ts';
import type { Db } from '../Db.ts';

type FissionRecoveryEventRecord = RuntimeSystemEventRecord;
type NamedFissionRecoveryEventRecord = RuntimeSystemEventRecord & { event: HistoricalEvent };

type DeferredFissionEvent = {
  fissionId: number;
  eventLockId: number | undefined;
  block: IBlockHeaderInfo;
  record: NamedFissionRecoveryEventRecord;
  eventIndex: number;
  transactionFee?: bigint;
  netSecurityFee: bigint;
};

type FissionHistoryReplay = {
  recordsByFissionId: Map<number, IBitcoinFissionRecord>;
  durableRecordsByFissionId: ReadonlyMap<number, IBitcoinFissionRecord>;
  deferredEvents: DeferredFissionEvent[];
  currentFissionId?: number;
  currentFailureLockId?: number;
  failureByFissionId: Map<number, { message: string; lockId: number }>;
  unscopedFailure?: string;
};

export class BitcoinFissionRecovery {
  private replay?: FissionHistoryReplay;
  private historyWrite = Promise.resolve();

  constructor(
    private readonly dbPromise: Promise<Db>,
    private readonly ownerAccount: string,
    private readonly getActiveFissions: () => readonly IBitcoinFission[] = () => [],
    private readonly historicalRates?: {
      blockWatch: Pick<BlockWatch, 'getApi'>;
      currency: Pick<Currency, 'fetchMainchainRatesAtBlock'>;
    },
  ) {}

  public async beginHistoryReplay({ replace = false }: { replace?: boolean } = {}): Promise<void> {
    await this.queueHistoryWrite(async () => {
      if (this.replay) throw new Error('Bitcoin Fission history replay is already running');

      const records = replace ? [] : await this.getTable().then(table => table.fetchAll(this.ownerAccount));
      this.replay = {
        recordsByFissionId: new Map(records.map(record => [record.fissionId, cloneRecord(record)])),
        durableRecordsByFissionId: new Map(records.map(record => [record.fissionId, record])),
        deferredEvents: [],
        failureByFissionId: new Map(),
      };
    });
  }

  public markHistoryReplayFailure(error?: unknown): void {
    if (!this.replay) return;
    if (!this.recordReplayFailure(this.replay, error)) {
      this.replay.unscopedFailure = readErrorMessage(error, 'Bitcoin Fission history replay failed');
    }
    this.replay.currentFissionId = undefined;
    this.replay.currentFailureLockId = undefined;
  }

  public async recoverBlock(
    block: IBlockHeaderInfo,
    rawEventRecords: readonly FissionRecoveryEventRecord[],
  ): Promise<void> {
    await this.applyBlock(this.requireReplay(), block, rawEventRecords, true);
  }

  private async applyBlock(
    replay: FissionHistoryReplay,
    block: IBlockHeaderInfo,
    rawEventRecords: readonly FissionRecoveryEventRecord[],
    isolateFailures = false,
  ): Promise<void> {
    const eventRecords = rawEventRecords as readonly NamedFissionRecoveryEventRecord[];

    for (const [eventIndex, record] of eventRecords.entries()) {
      try {
        const { event } = record;
        if (!BitcoinFission.isOwnedEvent(event, this.ownerAccount)) continue;
        const fissionId = event.data.fissionId;
        const eventLockId = 'lockId' in event.data ? (event.data.lockId ?? undefined) : undefined;
        const knownRecord = replay.recordsByFissionId.get(fissionId);
        replay.currentFissionId = fissionId;

        // This only identifies the Lock to quarantine if applying the event fails.
        if (eventLockId !== undefined) {
          replay.currentFailureLockId = eventLockId;
        } else if (knownRecord) {
          replay.currentFailureLockId = knownRecord.lockId;
        } else {
          const activeFission = this.getActiveFissions().find(fission => fission.fissionId === fissionId);
          replay.currentFailureLockId = activeFission?.lockId;
        }
        const failure = replay.failureByFissionId.get(fissionId);
        if (failure) {
          if (event.section === 'bitcoinFissions' && event.method === 'FissionRepaymentReserved') {
            replay.failureByFissionId.set(event.data.reservedFissionId, failure);
          }
          continue;
        }

        const transactionFee = readTransactionFee(eventRecords, record, this.ownerAccount);
        const extrinsicIndex = readExtrinsicIndex(record);
        const extrinsicEvents = eventRecords
          .filter(candidate => readExtrinsicIndex(candidate) === extrinsicIndex)
          .map(candidate => candidate.event);
        const netSecurityFee = readBitcoinGuaranteeFee(
          extrinsicEvents,
          extrinsicEvents.indexOf(event),
          this.ownerAccount,
        );
        if (event.method !== 'FissionCreated' && !knownRecord) {
          replay.deferredEvents.push({
            fissionId,
            eventLockId,
            block,
            record,
            eventIndex,
            transactionFee,
            netSecurityFee,
          });
          continue;
        }
        await this.applyEvent(replay, block, record, eventIndex, transactionFee, netSecurityFee);
      } catch (error) {
        if (!isolateFailures || !this.recordReplayFailure(replay, error)) throw error;
        const { event } = record;
        if (event.section === 'bitcoinFissions' && event.method === 'FissionRepaymentReserved') {
          replay.failureByFissionId.set(
            event.data.reservedFissionId,
            replay.failureByFissionId.get(event.data.fissionId)!,
          );
        }
      } finally {
        replay.currentFissionId = undefined;
        replay.currentFailureLockId = undefined;
      }
    }
  }

  public async prepareHistoryReplay(
    migratedLocks: readonly IHistoricalBitcoinLockRecord[] = [],
    lockIdByHistoricalUtxoId: ReadonlyMap<number, number> = new Map(),
    historicalLiquidCloseByUtxoId: ReadonlyMap<number, IHistoricalBitcoinLiquidClose> = new Map(),
    current?: { fissions: readonly IBitcoinFission[]; asOfBlock: number },
  ): Promise<{ records: IBitcoinFissionRecord[]; failuresByLockId: Map<number, string> }> {
    return await this.queueHistoryWrite(async () => {
      const replay = this.requireReplay();
      if (replay.unscopedFailure) throw new Error(replay.unscopedFailure);
      const activeFissions = current?.fissions ?? this.getActiveFissions();
      const renewals = migratedLocks.map(({ utxoId, ...lock }) => ({
        ...lock,
        lockId: lockIdByHistoricalUtxoId.get(utxoId) ?? utxoId,
      }));
      for (const deferred of replay.deferredEvents) {
        const { fissionId, eventLockId, block, record, eventIndex, transactionFee, netSecurityFee } = deferred;
        const failure = replay.failureByFissionId.get(fissionId);
        if (failure) {
          if (record.event.section === 'bitcoinFissions' && record.event.method === 'FissionRepaymentReserved') {
            replay.failureByFissionId.set(record.event.data.reservedFissionId, failure);
          }
          continue;
        }
        const knownRecord = replay.recordsByFissionId.get(fissionId);
        let failureLockId = knownRecord?.lockId;

        try {
          if (!knownRecord) {
            const activeFission = activeFissions.find(fission => fission.fissionId === fissionId);
            // Until history identifies the Lock, quarantine failures using the event or current state.
            if (eventLockId !== undefined) {
              failureLockId = eventLockId;
            } else if (activeFission) {
              failureLockId = activeFission.lockId;
            }

            const missingCreationMessage = `Bitcoin Fission ${fissionId} history is missing its creation event`;
            // Migrated Fissions keep the historical UTXO ID; the backing Lock may have a different canonical ID.
            const migratedLock = migratedLocks.find(lock => lock.utxoId === fissionId);
            if (!migratedLock) throw new Error(missingCreationMessage);

            const canonicalLockId = lockIdByHistoricalUtxoId.get(migratedLock.utxoId) ?? migratedLock.utxoId;
            if (failureLockId === undefined) failureLockId = canonicalLockId;
            if (eventLockId !== undefined && eventLockId !== canonicalLockId) {
              throw new Error(missingCreationMessage);
            }

            const migrated = this.createMigratedRecord(
              migratedLock,
              canonicalLockId,
              renewals,
              historicalLiquidCloseByUtxoId.get(migratedLock.utxoId),
              block.blockNumber,
              activeFission,
            );
            if (!migrated) throw new Error(missingCreationMessage);
            replay.recordsByFissionId.set(fissionId, migrated);
          }
          await this.applyEvent(replay, block, record, eventIndex, transactionFee, netSecurityFee);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (failureLockId === undefined) replay.unscopedFailure = message;
          else {
            const failure = { message, lockId: failureLockId };
            replay.failureByFissionId.set(fissionId, failure);
            if (record.event.section === 'bitcoinFissions' && record.event.method === 'FissionRepaymentReserved') {
              replay.failureByFissionId.set(record.event.data.reservedFissionId, failure);
            }
          }
        }
      }
      if (replay.unscopedFailure) throw new Error(replay.unscopedFailure);
      for (const fission of replay.recordsByFissionId.values()) {
        fission.ratchets = fission.ratchets.toSorted((left, right) => {
          return (
            left.blockNumber - right.blockNumber ||
            (left.extrinsicIndex ?? -1) - (right.extrinsicIndex ?? -1) ||
            left.sourceRatchetIndex - right.sourceRatchetIndex
          );
        });
      }
      for (const fission of replay.recordsByFissionId.values()) {
        fission.lockId = renewedBitcoinLockAt(
          fission.lockId,
          { blockNumber: fission.createdAtArgonBlock, extrinsicIndex: fission.createdExtrinsicIndex },
          {
            blockNumber: fission.closedAtArgonBlock ?? current?.asOfBlock ?? Number.MAX_SAFE_INTEGER,
            extrinsicIndex: fission.closedExtrinsicIndex,
          },
          renewals,
        );
      }
      for (const activeFission of activeFissions) {
        if (current && (activeFission.lastUpdatedArgonBlock ?? 0) > current.asOfBlock) continue;
        if (replay.failureByFissionId.has(activeFission.fissionId)) continue;
        const existing = replay.recordsByFissionId.get(activeFission.fissionId);
        if (existing) {
          let origin = existing;
          while (origin.origin === 'repayment-reservation' && origin.originalFissionId !== undefined) {
            const original = replay.recordsByFissionId.get(origin.originalFissionId);
            if (!original) break;
            origin = original;
          }
          // Reservations retain the zero birth block written by older Lock migrations.
          if (activeFission.createdAtArgonBlock === 0 && origin.origin === 'lock-migration') {
            existing.createdAtArgonBlock = 0;
          }
          try {
            this.assertActiveStateMatchesHistory(existing, activeFission);
          } catch (error) {
            replay.failureByFissionId.set(activeFission.fissionId, {
              message: error instanceof Error ? error.message : String(error),
              lockId: activeFission.lockId,
            });
          }
          continue;
        }

        const lock = migratedLocks.find(lock => {
          const lockId = lockIdByHistoricalUtxoId.get(lock.utxoId) ?? lock.utxoId;
          return (
            lock.renewedFromLockId == null &&
            renewedBitcoinLockAt(
              lockId,
              { blockNumber: lock.createdAtArgonBlock ?? 0 },
              { blockNumber: current?.asOfBlock ?? Number.MAX_SAFE_INTEGER },
              renewals,
            ) === activeFission.lockId
          );
        });
        const migrated = lock
          ? this.createMigratedRecord(
              lock,
              activeFission.lockId,
              renewals,
              historicalLiquidCloseByUtxoId.get(lock.utxoId),
              Number.MAX_SAFE_INTEGER,
              activeFission,
            )
          : undefined;
        if (!migrated) {
          replay.failureByFissionId.set(activeFission.fissionId, {
            message: `Active Bitcoin Fission ${activeFission.fissionId} is missing its creation history`,
            lockId: activeFission.lockId,
          });
          continue;
        }
        replay.recordsByFissionId.set(activeFission.fissionId, migrated);
      }
      const failedLockIds = new Set([...replay.failureByFissionId.values()].map(failure => failure.lockId));
      const recoveredLockIds = new Set([...replay.recordsByFissionId.values()].map(record => record.lockId));
      for (const lock of migratedLocks) {
        if (replay.recordsByFissionId.has(lock.utxoId)) continue;
        const lockId = lockIdByHistoricalUtxoId.get(lock.utxoId) ?? lock.utxoId;
        if (failedLockIds.has(lockId) || recoveredLockIds.has(lockId)) continue;
        const migrated = this.createMigratedRecord(
          lock,
          lockId,
          renewals,
          historicalLiquidCloseByUtxoId.get(lock.utxoId),
        );
        if (migrated) replay.recordsByFissionId.set(migrated.fissionId, migrated);
      }
      const failuresByLockId = new Map<number, string>();
      for (const failure of replay.failureByFissionId.values()) {
        failuresByLockId.set(failure.lockId, failure.message);
      }
      const records = [...replay.recordsByFissionId.values()]
        .filter(record => !replay.failureByFissionId.has(record.fissionId))
        .sort((left, right) => left.fissionId - right.fissionId);

      return { records, failuresByLockId };
    });
  }

  public async finishHistoryReplay(): Promise<void> {
    await this.queueHistoryWrite(async () => {
      this.requireReplay();
      this.replay = undefined;
    });
  }

  public cancelHistoryReplay(): void {
    this.replay = undefined;
  }

  private async applyEvent(
    replay: FissionHistoryReplay,
    block: IBlockHeaderInfo,
    record: NamedFissionRecoveryEventRecord,
    eventIndex: number,
    transactionFee?: bigint,
    netSecurityFee?: bigint,
  ): Promise<void> {
    const { event } = record;
    if (!BitcoinFission.isOwnedEvent(event, this.ownerAccount)) return;
    const fissionId = event.data.fissionId;
    const existing = replay.recordsByFissionId.get(fissionId);
    if (event.section === 'bitcoinFissions' && event.method === 'FissionCreated') {
      if (existing?.origin === 'lock-migration') {
        throw new Error(`Bitcoin Fission ${fissionId} has both migration and creation origins`);
      }
      replay.recordsByFissionId.set(
        fissionId,
        BitcoinFission.createRecordFromEvent({
          block,
          event,
          eventIndex,
          extrinsicIndex: readExtrinsicIndex(record),
          transactionFee,
          netSecurityFee,
        }),
      );
      return;
    }
    if (!existing) throw new Error(`Bitcoin Fission ${fissionId} history is missing its creation event`);

    if (event.section === 'bitcoinFissions' && event.method === 'FissionRepaymentReserved') {
      const { original, reserved } = applyBitcoinFissionReservation(
        {
          record: existing,
          event,
          block,
          eventIndex,
          extrinsicIndex: readExtrinsicIndex(record),
        },
        replay.durableRecordsByFissionId.get(fissionId),
      );
      replay.recordsByFissionId.set(fissionId, original);
      if (reserved) {
        const prior = replay.recordsByFissionId.get(reserved.fissionId);
        if (prior) {
          const merged = new BitcoinFission(prior);
          merged.mergeFinalizedRecord(reserved);
          Object.assign(reserved, merged);
        }
        replay.recordsByFissionId.set(reserved.fissionId, reserved);
      }
      return;
    }

    let btcPriceAtCloseMicrogons: bigint | undefined;
    if (
      this.historicalRates &&
      event.section === 'bitcoinFissions' &&
      (event.method === 'FissionClosed' || event.method === 'FissionClosedByLock')
    ) {
      const api = await this.historicalRates.blockWatch.getApi(block);
      const rates = await this.historicalRates.currency.fetchMainchainRatesAtBlock({ api, block });
      btcPriceAtCloseMicrogons = rates.BTC;
    }
    replay.recordsByFissionId.set(
      fissionId,
      BitcoinFission.applyEventToRecord({
        record: existing,
        block,
        event,
        eventIndex,
        extrinsicIndex: readExtrinsicIndex(record),
        transactionFee,
        netSecurityFee,
        btcPriceAtCloseMicrogons,
      }),
    );
  }

  private createMigratedRecord(
    lock: IHistoricalBitcoinLockRecord,
    lockId: number,
    renewals: BitcoinLockRenewals,
    close?: IHistoricalBitcoinLiquidClose,
    observedAtBlock?: number,
    activeFission?: IBitcoinFission,
  ): IBitcoinFissionRecord | undefined {
    const fissionId = lock.utxoId;
    if (lock.status === BitcoinLockStatus.LockFailedAcknowledged && lock.fundedSatoshis === 0n) return;
    if (!lock.ratchets.some(ratchet => ratchet.mintAmount > 0n)) return;

    // A renewed Fission outlives its predecessor Lock.
    const creationPosition = { blockNumber: lock.createdAtArgonBlock ?? 0 };
    const originalLockId = bitcoinLockAt(lockId, creationPosition, renewals);
    const backingLockIdAtRemoval = renewedBitcoinLockAt(
      originalLockId,
      creationPosition,
      {
        blockNumber: lock.removalBlockNumber ?? Number.MAX_SAFE_INTEGER,
        extrinsicIndex: lock.removalExtrinsicIndex,
      },
      renewals,
    );
    const wasRenewedBeforeRemoval = backingLockIdAtRemoval !== originalLockId;
    if (
      !wasRenewedBeforeRemoval &&
      observedAtBlock !== undefined &&
      lock.removalBlockNumber != null &&
      lock.removalBlockNumber < observedAtBlock
    ) {
      return;
    }
    if (activeFission && !matchesMigratedFission(lock, lockId, activeFission, renewals)) return;

    const satoshis = lock.migratedFissionSatoshis ?? lock.securitizedSatoshis;
    const ratchets = lock.ratchets.map<IBitcoinFissionRatchetRecord>((ratchet, sourceRatchetIndex) => ({
      source: 'lock',
      sourceRatchetIndex,
      microgonsAtTargetPerBtc: ratchet.lockedTargetPrice,
      liquidityPromised: ratchet.liquidityPromised,
      amountMinted: ratchet.mintAmount,
      amountBurned: ratchet.burned,
      mintPending: ratchet.mintPending,
      securityFee: ratchet.securityFee,
      securityFeeCoupon: ratchet.securityFeeCoupon,
      txFee: ratchet.txFee,
      blockNumber: ratchet.blockHeight,
      tick: ratchet.tick,
      blockHash: ratchet.blockHash,
      blockTime: ratchet.blockTime,
      extrinsicIndex: ratchet.extrinsicIndex,
    }));
    // Older migrated Fissions retain zero on chain even after replay finds the Lock's creation block.
    const createdAtArgonBlock = activeFission?.createdAtArgonBlock ?? lock.createdAtArgonBlock ?? 0;
    const removalReason = wasRenewedBeforeRemoval ? undefined : lock.removalReason;
    const wasReleased = removalReason === 'released';
    const wasLockTerminated = removalReason === 'spent' || removalReason === 'expired';
    const isClosed = wasReleased || wasLockTerminated;
    let closeTxFee = close?.closeTxFee;
    if (!close && wasLockTerminated) closeTxFee = 0n;
    const lastUpdatedArgonBlock = isClosed ? (lock.removalBlockNumber ?? createdAtArgonBlock) : createdAtArgonBlock;
    const feeHistoryCompleteThroughBlock =
      ratchets.length &&
      ratchets.every(ratchet => ratchet.txFee !== undefined) &&
      (!isClosed || closeTxFee !== undefined)
        ? Math.max(ratchets.at(-1)?.blockNumber ?? 0, lastUpdatedArgonBlock)
        : undefined;
    return {
      origin: 'lock-migration',
      ownerAccount: this.ownerAccount,
      fissionId,
      liquidId: fissionId,
      lockId,
      satoshis,
      initialSatoshis: satoshis,
      microgonsAtTargetPerBtc: convertBitcoinTargetValueToPricePerBtc(lock.lockedTargetPrice, satoshis),
      liquidityPromised: lock.liquidityPromised,
      createdAtArgonBlock,
      ratchetNumber: 0,
      lastUpdatedArgonBlock,
      feeHistoryCompleteThroughBlock,
      ratchets,
      createdAtTick: ratchets[0]?.tick,
      createdBlockHash: ratchets[0]?.blockHash,
      createdBlockTime: ratchets[0]?.blockTime,
      ...(isClosed
        ? {
            closedAtArgonBlock: lock.removalBlockNumber,
            closedAtTick: lock.removalTick,
            closedBlockHash: lock.removalBlockHash,
            closedBlockTime: lock.removalBlockTime,
            closedExtrinsicIndex: lock.removalExtrinsicIndex,
            closeReason: wasReleased ? ('closed' as const) : ('lock-spent' as const),
            redemptionAmount: close?.redemptionAmount,
            closeTxFee,
            btcPriceAtCloseMicrogons: lock.btcPriceAtRemovalMicrogons,
          }
        : {}),
      createdAt: lock.createdAt,
      updatedAt: lock.updatedAt,
    };
  }

  private assertActiveStateMatchesHistory(history: IBitcoinFissionRecord, active: IBitcoinFission): void {
    if (history.closedAtArgonBlock != null) {
      throw new Error(`Closed Bitcoin Fission ${active.fissionId} is still active on the current runtime`);
    }
    if (
      history.liquidId !== active.liquidId ||
      history.lockId !== active.lockId ||
      history.satoshis !== active.satoshis ||
      history.createdAtArgonBlock !== active.createdAtArgonBlock ||
      history.microgonsAtTargetPerBtc !== active.microgonsAtTargetPerBtc ||
      history.liquidityPromised !== active.liquidityPromised ||
      history.lastUpdatedArgonBlock !== active.lastUpdatedArgonBlock
    ) {
      throw new Error(`Active Bitcoin Fission ${active.fissionId} does not match recovered history`);
    }
  }

  private requireReplay(): FissionHistoryReplay {
    if (!this.replay) throw new Error('Bitcoin Fission history replay is not running');
    return this.replay;
  }

  private recordReplayFailure(replay: FissionHistoryReplay, error?: unknown): boolean {
    if (replay.currentFissionId === undefined || replay.currentFailureLockId === undefined) return false;
    replay.failureByFissionId.set(replay.currentFissionId, {
      message: readErrorMessage(error, 'Bitcoin Fission history replay failed'),
      lockId: replay.currentFailureLockId,
    });
    return true;
  }

  private async getTable() {
    return await this.dbPromise.then(db => db.bitcoinFissionsTable);
  }

  private async queueHistoryWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.historyWrite.then(operation);
    this.historyWrite = result.then(
      () => undefined,
      () => undefined,
    );
    return await result;
  }
}

/** Repair a reservation's historical basis while preserving the domain's newer durable source. */
export function applyBitcoinFissionReservation(
  args: Parameters<typeof BitcoinFission.applyRepaymentReservation>[0],
  durable?: IBitcoinFissionRecord,
): ReturnType<typeof BitcoinFission.applyRepaymentReservation> {
  const { record, block, eventIndex, extrinsicIndex } = args;
  const alreadyRecorded = record.repaymentReservations?.some(
    reservation => reservation.blockHash === block.blockHash && reservation.eventIndex === eventIndex,
  );
  if (alreadyRecorded || !durable || durable.lastUpdatedArgonBlock < block.blockNumber) {
    return BitcoinFission.applyRepaymentReservation(args);
  }
  if (record.initialSatoshis === undefined) {
    throw new Error(`Bitcoin Fission ${record.fissionId} needs a full replay to recover its initial allocation`);
  }

  const position = { blockNumber: block.blockNumber, eventIndex, extrinsicIndex };
  const history = [
    ...record.ratchets,
    ...(record.repayments ?? []),
    ...(record.repaymentReservations ?? []).filter(reservation => reservation.reservedFissionId !== record.fissionId),
  ]
    .filter(fact => compareFissionHistoryPosition(fact, position) < 0)
    .sort(compareFissionHistoryPosition);

  let satoshis = record.initialSatoshis;
  let liquidityPromised = 0n;
  let microgonsAtTargetPerBtc: bigint | undefined;
  let ratchetNumber = 0;
  let lastRatchetTick: number | undefined;
  for (const fact of history) {
    if ('amountMinted' in fact) {
      if (fact.liquidityPromised !== undefined) liquidityPromised = fact.liquidityPromised;
      else if (fact.amountBurned > 0n) liquidityPromised = fact.amountMinted;
      else liquidityPromised += fact.amountMinted;

      microgonsAtTargetPerBtc = fact.microgonsAtTargetPerBtc;
      if (fact.source === 'lock') {
        microgonsAtTargetPerBtc = convertBitcoinTargetValueToPricePerBtc(fact.microgonsAtTargetPerBtc, satoshis);
      }
      ratchetNumber = fact.ratchetNumber ?? 0;
      lastRatchetTick = fact.tick;
    } else if ('liquidityRepaid' in fact) {
      satoshis -= fact.satoshis;
      liquidityPromised -= fact.liquidityRepaid;
    } else {
      satoshis -= fact.satoshis;
      liquidityPromised -= fact.liquidityPromised;
    }
  }
  if (microgonsAtTargetPerBtc === undefined) {
    throw new Error(`Bitcoin Fission ${record.fissionId} needs a full replay to recover its reservation price`);
  }

  const beforeReservation = {
    ...record,
    satoshis,
    liquidityPromised,
    microgonsAtTargetPerBtc,
    ratchetNumber,
    lastRatchetTick,
  };
  const result = BitcoinFission.applyRepaymentReservation({ ...args, record: beforeReservation });
  const original = new BitcoinFission(durable);
  original.enrichHistory(result.original);
  Object.assign(result.original, original);
  return result;
}

/** Native Fissions begin at runtime 159; earlier Liquids are reconstructed from historical Locks. */
export async function getHistoricalBitcoinFissions(client: ArgonApi, ownerAccount: string): Promise<BitcoinFission[]> {
  const entries = await client.query.bitcoinFissions.fissionByOwnerAndId.entries(ownerAccount);
  return (entries ?? []).flatMap(([key, fission]) => {
    if (!fission) return [];
    return [new BitcoinFission({ ...fission, ownerAccount, fissionId: key.args[1] })];
  });
}

function compareFissionHistoryPosition(
  left: Pick<IBitcoinFissionRatchetRecord, 'blockNumber' | 'eventIndex' | 'extrinsicIndex'> &
    Partial<Pick<IBitcoinFissionRatchetRecord, 'sourceRatchetIndex'>>,
  right: typeof left,
): number {
  const order = BitcoinFission.compareHistoryPosition(left, right);
  if (order) return order;
  if (left.eventIndex !== undefined && right.eventIndex !== undefined) return 0;
  if (left.sourceRatchetIndex !== undefined && right.sourceRatchetIndex !== undefined) {
    return left.sourceRatchetIndex - right.sourceRatchetIndex;
  }
  throw new Error(`Bitcoin Fission history at block ${left.blockNumber} needs a full replay to recover event order`);
}

function readErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : String(error ?? fallback);
}

function readExtrinsicIndex(record: NamedFissionRecoveryEventRecord): number | undefined {
  return record.phase.type === 'ApplyExtrinsic' ? record.phase.value : undefined;
}

function readTransactionFee(
  records: readonly NamedFissionRecoveryEventRecord[],
  operation: NamedFissionRecoveryEventRecord,
  ownerAccount: string,
): bigint | undefined {
  const extrinsicIndex = readExtrinsicIndex(operation);
  if (extrinsicIndex === undefined) return;

  const feeRecord = records.find(
    (
      record,
    ): record is NamedFissionRecoveryEventRecord & {
      event: Extract<HistoricalEvent, { section: 'transactionPayment'; method: 'TransactionFeePaid' }>;
    } => {
      return (
        readExtrinsicIndex(record) === extrinsicIndex &&
        record.event.section === 'transactionPayment' &&
        record.event.method === 'TransactionFeePaid'
      );
    },
  );
  if (!feeRecord) return;
  return feeRecord.event.data.who === ownerAccount ? feeRecord.event.data.actualFee : 0n;
}

function matchesMigratedFission(
  lock: IHistoricalBitcoinLockRecord,
  lockId: number,
  fission: IBitcoinFission,
  renewals: BitcoinLockRenewals,
): boolean {
  if (lock.utxoId !== fission.fissionId || fission.liquidId !== fission.fissionId) return false;

  const currentLockId = renewedBitcoinLockAt(
    lockId,
    { blockNumber: lock.createdAtArgonBlock ?? 0 },
    { blockNumber: Number.MAX_SAFE_INTEGER },
    renewals,
  );
  if (fission.lockId !== currentLockId) return false;

  // Zero means the original creation block was not stored; require agreement when the chain knows it.
  return fission.createdAtArgonBlock === 0 || fission.createdAtArgonBlock === lock.createdAtArgonBlock;
}

function cloneRecord(record: IBitcoinFissionRecord): IBitcoinFissionRecord {
  return JsonExt.parse(JsonExt.stringify(record));
}
