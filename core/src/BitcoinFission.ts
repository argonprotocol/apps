import type { PriceIndex } from '@argonprotocol/mainchain';
import type { LiveQueryRecord } from '@argonprotocol/runtime-client';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';
import { BitcoinLock, SATS_PER_BTC, type BitcoinCosignerGuarantee } from './BitcoinLock.js';
import type { IBlockHeaderInfo } from './BlockWatch.js';
import type { ArgonClient, ArgonCurrentQueryClient, ArgonQueryClient } from './MainchainClients.js';
import { bigIntAbs, bigIntMin } from './utils.js';
import type { BitcoinLockFeeCoupon } from './interfaces/IBitcoinLockCoupon.js';
import type { PreviousRuntimeSpec } from './runtimeCompatibility.js';

type BitcoinMintFissionHistoryEvent = Extract<HistoricalEvent, { section: 'mint'; method: 'BitcoinMint' }> & {
  data: { fissionId: number };
};
export type BitcoinFissionHistoryEvent =
  | Extract<HistoricalEvent, { section: 'bitcoinFissions' }>
  | BitcoinMintFissionHistoryEvent;
type BitcoinFissionCreatedEvent = Extract<BitcoinFissionHistoryEvent, { method: 'FissionCreated' }>;
type BitcoinFissionReservationEvent = Extract<BitcoinFissionHistoryEvent, { method: 'FissionRepaymentReserved' }>;
type BitcoinFissionUpdateEvent = Exclude<
  BitcoinFissionHistoryEvent,
  BitcoinFissionCreatedEvent | BitcoinFissionReservationEvent
>;

export class BitcoinFission implements IBitcoinFission {
  public ownerAccount: string;
  public fissionId: number;
  public liquidId: number;
  public lockId: number;
  public satoshis: bigint;
  public initialSatoshis?: bigint;
  public originalFissionId?: number;
  public repaymentReservations: IBitcoinFissionReservation[];
  public isReservedForRepayment: boolean;
  public microgonsAtTargetPerBtc: bigint;
  public liquidityPromised: bigint;
  public cosignerGuarantee?: BitcoinCosignerGuarantee;
  public createdAtArgonBlock?: number;
  public ratchetNumber: number;
  public lastRatchetTick?: number;
  public lastUpdatedArgonBlock?: number;
  public origin?: IBitcoinFission['origin'];
  public ratchets: IBitcoinFissionRatchet[];
  public repayments: IBitcoinFissionRepayment[];
  public createdAtTick?: number;
  public createdBlockHash?: string;
  public createdBlockTime?: Date;
  public createdExtrinsicIndex?: number;
  public closedAtArgonBlock?: number;
  public closedAtTick?: number;
  public closedBlockHash?: string;
  public closedBlockTime?: Date;
  public closedExtrinsicIndex?: number;
  public closeReason?: 'closed' | 'lock-spent';
  public redemptionAmount?: bigint;
  public closeTxFee?: bigint;
  public btcPriceAtCloseMicrogons?: bigint;
  public feeHistoryCompleteThroughBlock?: number;
  public createdAt?: Date;
  public updatedAt?: Date;
  public pendingMints: IBitcoinPendingMint[];

  constructor(data: IBitcoinFission) {
    this.ownerAccount = data.ownerAccount;
    this.fissionId = data.fissionId;
    this.liquidId = data.liquidId;
    this.lockId = data.lockId;
    this.satoshis = data.satoshis;
    this.initialSatoshis = data.initialSatoshis;
    this.originalFissionId = data.originalFissionId;
    this.repaymentReservations = data.repaymentReservations ?? [];
    this.isReservedForRepayment = data.isReservedForRepayment ?? false;
    this.microgonsAtTargetPerBtc = data.microgonsAtTargetPerBtc;
    this.liquidityPromised = data.liquidityPromised;
    this.cosignerGuarantee = data.cosignerGuarantee;
    this.createdAtArgonBlock = data.createdAtArgonBlock;
    this.ratchetNumber = data.ratchetNumber;
    this.lastRatchetTick = data.lastRatchetTick;
    this.lastUpdatedArgonBlock = data.lastUpdatedArgonBlock;
    this.origin = data.origin;
    this.ratchets = data.ratchets ?? [];
    this.repayments = data.repayments ?? [];
    this.createdAtTick = data.createdAtTick;
    this.createdBlockHash = data.createdBlockHash;
    this.createdBlockTime = data.createdBlockTime;
    this.createdExtrinsicIndex = data.createdExtrinsicIndex;
    this.closedAtArgonBlock = data.closedAtArgonBlock;
    this.closedAtTick = data.closedAtTick;
    this.closedBlockHash = data.closedBlockHash;
    this.closedBlockTime = data.closedBlockTime;
    this.closedExtrinsicIndex = data.closedExtrinsicIndex;
    this.closeReason = data.closeReason;
    this.redemptionAmount = data.redemptionAmount;
    this.closeTxFee = data.closeTxFee;
    this.btcPriceAtCloseMicrogons = data.btcPriceAtCloseMicrogons;
    this.feeHistoryCompleteThroughBlock = data.feeHistoryCompleteThroughBlock;
    this.createdAt = data.createdAt;
    this.updatedAt = data.updatedAt;
    this.pendingMints = [];
  }

  public static allocateSatoshis<T extends { lockId?: number; vaultId: number }>(args: {
    locks: T[];
    maximumSatoshisByLockId: Record<number, bigint>;
    selectedVaultIds: ReadonlySet<number>;
    requestedSatoshis: bigint;
  }): { lock: T; satoshis: bigint }[] {
    const { locks, maximumSatoshisByLockId, selectedVaultIds, requestedSatoshis } = args;
    let remaining = requestedSatoshis;
    const allocations: { lock: T; satoshis: bigint }[] = [];

    for (const lock of locks) {
      if (lock.lockId == null || !selectedVaultIds.has(lock.vaultId) || remaining <= 0n) continue;

      const satoshis = bigIntMin(maximumSatoshisByLockId[lock.lockId] ?? 0n, remaining);
      if (satoshis <= 0n) continue;

      allocations.push({ lock, satoshis });
      remaining -= satoshis;
    }

    return allocations;
  }

  public static isOwnedEvent(event: HistoricalEvent, ownerAccount: string): event is BitcoinFissionHistoryEvent {
    if (event.section === 'bitcoinFissions') return event.data.accountId === ownerAccount;
    return (
      event.section === 'mint' &&
      event.method === 'BitcoinMint' &&
      event.data.accountId === ownerAccount &&
      event.data.fissionId != null
    );
  }

  public static createRecordFromEvent(args: {
    block: IBlockHeaderInfo;
    event: BitcoinFissionCreatedEvent;
    eventIndex?: number;
    extrinsicIndex?: number;
    transactionFee?: bigint;
    netSecurityFee?: bigint;
  }): IBitcoinFissionRecord {
    const { block, event, eventIndex, extrinsicIndex, transactionFee, netSecurityFee } = args;
    const { accountId: ownerAccount, ...fission } = event.data;
    const blockTime = new Date(block.blockTime);
    return {
      origin: 'created',
      ownerAccount,
      ...fission,
      initialSatoshis: fission.satoshis,
      createdAtArgonBlock: block.blockNumber,
      ratchetNumber: 0,
      lastUpdatedArgonBlock: block.blockNumber,
      ...(transactionFee === undefined ? {} : { feeHistoryCompleteThroughBlock: block.blockNumber }),
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: fission.microgonsAtTargetPerBtc,
          liquidityPromised: fission.liquidityPromised,
          amountMinted: fission.liquidityPromised,
          amountBurned: 0n,
          mintPending: fission.liquidityPromised,
          txFee: transactionFee,
          netSecurityFee,
          blockNumber: block.blockNumber,
          tick: block.tick,
          blockHash: block.blockHash,
          blockTime,
          extrinsicIndex,
          eventIndex,
        },
      ],
      createdAtTick: block.tick,
      createdBlockHash: block.blockHash,
      createdBlockTime: blockTime,
      createdExtrinsicIndex: extrinsicIndex,
      createdAt: blockTime,
      updatedAt: blockTime,
    };
  }

  public static applyRepaymentReservation(args: {
    record: IBitcoinFissionRecord;
    event: BitcoinFissionReservationEvent;
    block: IBlockHeaderInfo;
    eventIndex: number;
    extrinsicIndex?: number;
  }): { original: IBitcoinFissionRecord; reserved?: IBitcoinFissionRecord } {
    const { record, event, block, eventIndex, extrinsicIndex } = args;
    const reservations = record.repaymentReservations ?? [];
    if (reservations.some(value => value.blockHash === block.blockHash && value.eventIndex === eventIndex)) {
      return { original: record };
    }

    const reservation: IBitcoinFissionReservation = {
      ...event.data,
      blockNumber: block.blockNumber,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      tick: block.tick,
      eventIndex,
      extrinsicIndex,
    };
    const original = { ...record, repaymentReservations: [...reservations] };
    if (original.initialSatoshis === undefined) {
      const repaidSatoshis = (record.repayments ?? []).reduce((sum, repayment) => sum + repayment.satoshis, 0n);
      const transferredSatoshis = reservations
        .filter(reservation => reservation.reservedFissionId !== record.fissionId)
        .reduce((sum, reservation) => sum + reservation.satoshis, 0n);
      original.initialSatoshis = record.satoshis + repaidSatoshis + transferredSatoshis;
    }

    original.repaymentReservations.push(reservation);
    if (event.data.reservedFissionId === record.fissionId) return { original };

    original.satoshis -= event.data.satoshis;
    original.liquidityPromised -= event.data.liquidityPromised;
    original.lastUpdatedArgonBlock = block.blockNumber;
    if (
      record.feeHistoryCompleteThroughBlock !== undefined &&
      record.feeHistoryCompleteThroughBlock >= record.lastUpdatedArgonBlock
    ) {
      original.feeHistoryCompleteThroughBlock = block.blockNumber;
    }

    const reserved: IBitcoinFissionRecord = {
      ...record,
      origin: 'repayment-reservation',
      originalFissionId: record.fissionId,
      fissionId: event.data.reservedFissionId,
      satoshis: event.data.satoshis,
      initialSatoshis: event.data.satoshis,
      liquidityPromised: event.data.liquidityPromised,
      lastUpdatedArgonBlock: block.blockNumber,
      feeHistoryCompleteThroughBlock: block.blockNumber,
      ratchets: [],
      repayments: [],
      repaymentReservations: [],
    };
    BitcoinFission.clearClosure(reserved);
    return { original, reserved };
  }

  public static applyEventToRecord(args: {
    record: IBitcoinFissionRecord;
    block: IBlockHeaderInfo;
    event: BitcoinFissionUpdateEvent;
    eventIndex: number;
    extrinsicIndex?: number;
    transactionFee?: bigint;
    netSecurityFee?: bigint;
    btcPriceAtCloseMicrogons?: bigint;
  }): IBitcoinFissionRecord {
    const { block, event, extrinsicIndex, transactionFee, netSecurityFee, btcPriceAtCloseMicrogons } = args;
    const blockTime = new Date(block.blockTime);
    const fissionId = event.data.fissionId;
    const record = { ...args.record, ratchets: args.record.ratchets.map(ratchet => ({ ...ratchet })) };

    if (event.section === 'mint') {
      let remaining = event.data.amount;
      for (const ratchet of record.ratchets) {
        const applied = bigIntMin(remaining, ratchet.mintPending);
        ratchet.mintPending -= applied;
        remaining -= applied;
        if (remaining === 0n) break;
      }
      if (remaining > 0n) throw new Error(`Bitcoin Fission ${fissionId} minted more than its recovered entitlement`);
      return record;
    }

    const priorFeesAreComplete =
      record.feeHistoryCompleteThroughBlock != null &&
      record.feeHistoryCompleteThroughBlock >= record.lastUpdatedArgonBlock;
    if (event.method === 'FissionRepaid') {
      const repayments = record.repayments?.map(repayment => ({ ...repayment })) ?? [];
      const recorded = repayments.find(
        repayment => repayment.blockHash === block.blockHash && repayment.eventIndex === args.eventIndex,
      );
      if (recorded) {
        recorded.extrinsicIndex ??= extrinsicIndex;
        record.repayments = repayments;
        return record;
      }

      const { accountId: _accountId, fissionId: _fissionId, ...repayment } = event.data;
      record.repayments = [
        ...repayments,
        {
          ...repayment,
          blockNumber: block.blockNumber,
          blockHash: block.blockHash,
          blockTime,
          tick: block.tick,
          eventIndex: args.eventIndex,
          extrinsicIndex,
        },
      ].sort((left, right) => left.blockNumber - right.blockNumber || left.eventIndex - right.eventIndex);
      if (block.blockNumber < record.lastUpdatedArgonBlock) return record;
      const originalSatoshis =
        record.initialSatoshis ?? record.satoshis + repayments.reduce((sum, value) => sum + value.satoshis, 0n);
      const transferred = (record.repaymentReservations ?? [])
        .filter(value => value.reservedFissionId !== fissionId)
        .reduce((sum, value) => sum + value.satoshis, 0n);
      record.satoshis =
        originalSatoshis - transferred - record.repayments.reduce((sum, value) => sum + value.satoshis, 0n);
      record.liquidityPromised -= repayment.liquidityRepaid;
      record.lastUpdatedArgonBlock = block.blockNumber;
      if (priorFeesAreComplete) record.feeHistoryCompleteThroughBlock = block.blockNumber;
      record.updatedAt = blockTime;
      return record;
    }
    if (event.method === 'FissionRatcheted') {
      const { ratchetNumber } = event.data;
      const ratchet: IBitcoinFissionRatchet = {
        source: 'fission',
        sourceRatchetIndex: ratchetNumber,
        ratchetNumber,
        microgonsAtTargetPerBtc: event.data.microgonsAtTargetPerBtc,
        liquidityPromised: event.data.liquidityPromised,
        amountMinted: event.data.amountMinted,
        amountBurned: event.data.amountBurned,
        mintPending: event.data.amountMinted,
        txFee: transactionFee,
        netSecurityFee,
        blockNumber: block.blockNumber,
        tick: block.tick,
        blockHash: block.blockHash,
        blockTime,
        extrinsicIndex,
        eventIndex: args.eventIndex,
      };
      const existingIndex = record.ratchets.findIndex(candidate => {
        return candidate.source === ratchet.source && candidate.sourceRatchetIndex === ratchet.sourceRatchetIndex;
      });
      if (existingIndex === -1) record.ratchets.push(ratchet);
      else record.ratchets.splice(existingIndex, 1, ratchet);
      record.microgonsAtTargetPerBtc = ratchet.microgonsAtTargetPerBtc;
      record.liquidityPromised = event.data.liquidityPromised;
      record.ratchetNumber = ratchetNumber;
      record.lastUpdatedArgonBlock = block.blockNumber;
      record.feeHistoryCompleteThroughBlock =
        priorFeesAreComplete && transactionFee !== undefined ? block.blockNumber : undefined;
      record.updatedAt = blockTime;
      return record;
    }

    if (event.method === 'FissionClosed' || event.method === 'FissionClosedByLock') {
      record.closedAtArgonBlock = block.blockNumber;
      record.closedAtTick = block.tick;
      record.closedBlockHash = block.blockHash;
      record.closedBlockTime = blockTime;
      record.closedExtrinsicIndex = extrinsicIndex;
      record.closeReason = event.method === 'FissionClosed' ? 'closed' : 'lock-spent';
      // Lock-driven closures are runtime hooks or unsigned inherents, with no owner-paid fee.
      record.closeTxFee = transactionFee;
      if (event.method === 'FissionClosedByLock' || extrinsicIndex === undefined) record.closeTxFee ??= 0n;
      record.lastUpdatedArgonBlock = block.blockNumber;
      record.feeHistoryCompleteThroughBlock =
        priorFeesAreComplete && record.closeTxFee !== undefined ? block.blockNumber : undefined;
      record.updatedAt = blockTime;
      record.btcPriceAtCloseMicrogons = btcPriceAtCloseMicrogons;
      if (event.method === 'FissionClosed') record.redemptionAmount = event.data.redemptionAmount;
      return record;
    }

    const unsupportedEvent: never = event;
    throw new Error(`Unsupported Bitcoin Fission event: ${JSON.stringify(unsupportedEvent)}`);
  }

  public static applyClosingState(
    record: IBitcoinFission,
    beforeClose: IBitcoinFission | undefined,
    closingBlock: number,
  ): void {
    if (!beforeClose) {
      if (record.createdAtArgonBlock !== closingBlock)
        throw new Error('The Fission state before closure is unavailable.');
      return;
    }

    const repaidInBlock = (record.repayments ?? []).filter(repayment => repayment.blockNumber === closingBlock);
    const reservedInBlock = (record.repaymentReservations ?? []).filter(
      value => value.blockNumber === closingBlock && value.reservedFissionId !== record.fissionId,
    );
    record.satoshis =
      beforeClose.satoshis -
      repaidInBlock.reduce((sum, repayment) => sum + repayment.satoshis, 0n) -
      reservedInBlock.reduce((sum, reservation) => sum + reservation.satoshis, 0n);
    if (!record.ratchets?.some(ratchet => ratchet.blockNumber === closingBlock)) {
      record.liquidityPromised =
        beforeClose.liquidityPromised -
        repaidInBlock.reduce((sum, repayment) => sum + repayment.liquidityRepaid, 0n) -
        reservedInBlock.reduce((sum, reservation) => sum + reservation.liquidityPromised, 0n);
    }
  }

  public applyCurrentSnapshot(current: BitcoinFission): void {
    if (current.lockId < this.lockId) return;
    this.applyCurrentFields(current);
    this.reconcilePendingMints(current.pendingMints);
    BitcoinFission.clearClosure(this);
  }

  public enrichHistory(record: IBitcoinFission): void {
    this.origin ??= record.origin;
    this.initialSatoshis = record.initialSatoshis ?? this.initialSatoshis;
    this.originalFissionId ??= record.originalFissionId;
    const reservations = new Map(
      this.repaymentReservations.map(value => [`${value.blockHash}:${value.eventIndex}`, value]),
    );
    for (const value of record.repaymentReservations ?? [])
      reservations.set(`${value.blockHash}:${value.eventIndex}`, value);
    this.repaymentReservations = [...reservations.values()].sort(
      (left, right) => left.blockNumber - right.blockNumber || left.eventIndex - right.eventIndex,
    );
    const repayments = new Map(
      this.repayments.map(repayment => [`${repayment.blockHash}:${repayment.eventIndex}`, repayment]),
    );
    for (const repayment of record.repayments ?? [])
      repayments.set(`${repayment.blockHash}:${repayment.eventIndex}`, repayment);
    this.repayments = [...repayments.values()].sort(
      (left, right) => left.blockNumber - right.blockNumber || left.eventIndex - right.eventIndex,
    );
    const ratchets = new Map(
      this.ratchets.map(ratchet => [`${ratchet.source}:${ratchet.sourceRatchetIndex}`, ratchet]),
    );
    for (const recovered of record.ratchets ?? []) {
      const identity = `${recovered.source}:${recovered.sourceRatchetIndex}`;
      const current = ratchets.get(identity);
      ratchets.set(
        identity,
        current
          ? {
              ...recovered,
              ...current,
              ratchetNumber: current.ratchetNumber ?? recovered.ratchetNumber,
              liquidityPromised: current.liquidityPromised ?? recovered.liquidityPromised,
              netSecurityFee: recovered.netSecurityFee ?? current.netSecurityFee,
              securityFee: recovered.securityFee ?? current.securityFee,
              securityFeeCoupon: recovered.securityFeeCoupon ?? current.securityFeeCoupon,
              txFee: recovered.txFee ?? current.txFee,
              tick: current.tick ?? recovered.tick,
              blockHash: current.blockHash ?? recovered.blockHash,
              blockTime: current.blockTime ?? recovered.blockTime,
              extrinsicIndex: current.extrinsicIndex ?? recovered.extrinsicIndex,
              eventIndex: current.eventIndex ?? recovered.eventIndex,
            }
          : recovered,
      );
    }
    this.ratchets = [...ratchets.values()].sort(
      (left, right) => left.blockNumber - right.blockNumber || left.sourceRatchetIndex - right.sourceRatchetIndex,
    );
    this.feeHistoryCompleteThroughBlock =
      Math.max(this.feeHistoryCompleteThroughBlock ?? 0, record.feeHistoryCompleteThroughBlock ?? 0) || undefined;
    this.createdAtTick ??= record.createdAtTick;
    this.createdBlockHash ??= record.createdBlockHash;
    this.createdBlockTime ??= record.createdBlockTime;
    this.createdExtrinsicIndex ??= record.createdExtrinsicIndex;
    this.createdAt ??= record.createdAt;
    this.updatedAt ??= record.updatedAt;
  }

  public mergeFinalizedRecord(record: IBitcoinFission): void {
    const lockId = Math.max(this.lockId, record.lockId);
    const recoveredCloseIsAtLaterBlock =
      record.closedAtArgonBlock !== undefined &&
      (this.closedAtArgonBlock === undefined || record.closedAtArgonBlock > this.closedAtArgonBlock);
    const recoveredCloseIsLaterInSameBlock =
      record.closedAtArgonBlock === this.closedAtArgonBlock &&
      (record.closedExtrinsicIndex ?? -1) > (this.closedExtrinsicIndex ?? -1);
    const recoveredCloseIsNewer = recoveredCloseIsAtLaterBlock || recoveredCloseIsLaterInSameBlock;
    const recoveredCloseMatchesCurrent =
      record.closedAtArgonBlock !== undefined &&
      record.closedAtArgonBlock === this.closedAtArgonBlock &&
      (record.closedExtrinsicIndex ?? -1) === (this.closedExtrinsicIndex ?? -1);
    const recoveredLastUpdatedBlock = record.lastUpdatedArgonBlock ?? -1;
    const currentLastUpdatedBlock = this.lastUpdatedArgonBlock ?? -1;
    const recoveredRepaymentIndex =
      record.repayments?.filter(repayment => repayment.blockNumber === recoveredLastUpdatedBlock).at(-1)?.eventIndex ??
      -1;
    const currentRepaymentIndex =
      this.repayments.filter(repayment => repayment.blockNumber === currentLastUpdatedBlock).at(-1)?.eventIndex ?? -1;
    const hasAdditionalRepayments =
      record.repayments?.some(
        repayment =>
          !this.repayments.some(
            current => current.blockHash === repayment.blockHash && current.eventIndex === repayment.eventIndex,
          ),
      ) ?? false;
    const hasAdditionalReservations =
      record.repaymentReservations?.some(
        value =>
          !this.repaymentReservations.some(
            current => current.blockHash === value.blockHash && current.eventIndex === value.eventIndex,
          ),
      ) ?? false;
    const recoveredCurrentIsNewer =
      recoveredLastUpdatedBlock > currentLastUpdatedBlock ||
      (recoveredLastUpdatedBlock === currentLastUpdatedBlock &&
        (record.ratchetNumber > this.ratchetNumber ||
          recoveredRepaymentIndex > currentRepaymentIndex ||
          hasAdditionalRepayments ||
          hasAdditionalReservations));
    this.enrichHistory(record);
    if (recoveredCurrentIsNewer) this.applyCurrentFields(record);
    if (recoveredCloseIsNewer || recoveredCloseMatchesCurrent) {
      this.closedAtArgonBlock = record.closedAtArgonBlock;
      this.closedAtTick = record.closedAtTick ?? this.closedAtTick;
      this.closedBlockHash = record.closedBlockHash ?? this.closedBlockHash;
      this.closedBlockTime = record.closedBlockTime ?? this.closedBlockTime;
      this.closedExtrinsicIndex = record.closedExtrinsicIndex ?? this.closedExtrinsicIndex;
      this.closeReason = record.closeReason ?? this.closeReason;
      this.redemptionAmount = record.redemptionAmount ?? this.redemptionAmount;
      this.closeTxFee = record.closeTxFee ?? this.closeTxFee;
      this.btcPriceAtCloseMicrogons = record.btcPriceAtCloseMicrogons ?? this.btcPriceAtCloseMicrogons;
    }
    if (recoveredCloseIsNewer || recoveredCurrentIsNewer) this.updatedAt = record.updatedAt;
    // A renewal moves backing to a newly allocated Lock; old history cannot move it back.
    this.lockId = lockId;
  }

  public applyStoredRecord(record: IBitcoinFission): void {
    const lockId = Math.max(this.lockId, record.lockId);
    Object.assign(this, record, {
      lockId,
      ratchets: record.ratchets ?? [],
      repayments: record.repayments ?? [],
      repaymentReservations: record.repaymentReservations ?? [],
      pendingMints: this.pendingMints,
    });
  }

  public reconcilePendingMints(pendingMints: IBitcoinPendingMint[]): void {
    this.pendingMints = pendingMints;
    let remaining = pendingMints.reduce((total, mint) => total + mint.remainingAmount, 0n);
    const recordedEntitlement = this.ratchets.reduce((total, ratchet) => total + ratchet.amountMinted, 0n);
    if (remaining > recordedEntitlement) return;

    for (const ratchet of this.ratchets.toReversed()) {
      ratchet.mintPending = bigIntMin(remaining, ratchet.amountMinted);
      remaining -= ratchet.mintPending;
    }
  }

  public isRatchetAvailable(args: { microgonsAtTargetPerBtc: bigint; minimumRatchetPercent: bigint }): boolean {
    const { microgonsAtTargetPerBtc, minimumRatchetPercent } = args;
    const difference = bigIntAbs(microgonsAtTargetPerBtc - this.microgonsAtTargetPerBtc);
    const minimumChange = (this.microgonsAtTargetPerBtc * minimumRatchetPercent + 99n) / 100n;
    return difference > 0n && difference >= minimumChange;
  }

  public calculateRatchetAmounts(args: {
    priceIndex: PriceIndex;
    microgonsAtTargetPerBtc: bigint;
  }): IBitcoinFissionRatchetAmounts {
    const { priceIndex, microgonsAtTargetPerBtc } = args;
    const sourceLiquidity = this.liquidityPromised;
    const replacementLiquidity = BitcoinLock.calculateLiquidityPromised({
      priceIndex,
      satoshis: this.satoshis,
      microgonsAtTargetPerBtc,
    });

    if (replacementLiquidity >= sourceLiquidity) {
      return {
        sourceLiquidity,
        replacementLiquidity,
        amountMinted: replacementLiquidity - sourceLiquidity,
        amountBurned: 0n,
      };
    }

    return {
      sourceLiquidity,
      replacementLiquidity,
      amountMinted: replacementLiquidity,
      amountBurned: replacementLiquidity,
    };
  }

  public calculateRedemptionAmount(priceIndex: PriceIndex): bigint {
    const maximumMicrogonsAtTarget = (this.satoshis * this.microgonsAtTargetPerBtc) / SATS_PER_BTC;
    return BitcoinLock.calculateRedemptionAmountFromSatoshis(priceIndex, this.satoshis, maximumMicrogonsAtTarget);
  }

  public get originalSatoshis(): bigint {
    if (this.origin === 'repayment-reservation') return 0n;
    return (
      this.initialSatoshis ?? this.satoshis + this.repayments.reduce((sum, repayment) => sum + repayment.satoshis, 0n)
    );
  }

  public static compareHistoryPosition(
    this: void,
    left: Pick<IBitcoinFissionRatchet, 'blockNumber' | 'eventIndex' | 'extrinsicIndex'>,
    right: typeof left,
  ): number {
    if (left.blockNumber !== right.blockNumber) return left.blockNumber - right.blockNumber;
    if (left.eventIndex !== undefined && right.eventIndex !== undefined) return left.eventIndex - right.eventIndex;
    return (left.extrinsicIndex ?? -1) - (right.extrinsicIndex ?? -1);
  }

  public satoshisAt(position: Pick<IBitcoinFissionRatchet, 'blockNumber' | 'eventIndex' | 'extrinsicIndex'>): bigint {
    const before = (value: typeof position) => BitcoinFission.compareHistoryPosition(value, position) <= 0;
    const transferred = this.repaymentReservations
      .filter(value => value.reservedFissionId !== this.fissionId && before(value))
      .reduce((sum, value) => sum + value.satoshis, 0n);
    const repaid = this.repayments.filter(before).reduce((sum, value) => sum + value.satoshis, 0n);
    return (this.initialSatoshis ?? this.originalSatoshis) - transferred - repaid;
  }

  public get hasCompleteRepaymentHistory(): boolean {
    if (this.initialSatoshis === undefined) return this.repayments.length === 0;
    const repaid = this.repayments.reduce((sum, repayment) => sum + repayment.satoshis, 0n);
    const transferred = this.repaymentReservations
      .filter(value => value.reservedFissionId !== this.fissionId)
      .reduce((sum, value) => sum + value.satoshis, 0n);
    return this.initialSatoshis - transferred - repaid === this.satoshis;
  }

  public quoteGuaranteeReplacement(args: Parameters<BitcoinFission['calculateRatchetAmounts']>[0]) {
    const { priceIndex, microgonsAtTargetPerBtc } = args;
    const guarantee = this.cosignerGuarantee;
    if (!guarantee) return;

    const replacementCoverageMicrogons = BitcoinLock.calculateLiquidityPromised({
      priceIndex,
      satoshis: this.satoshis,
      microgonsAtTargetPerBtc,
    });
    const needsReplacement =
      microgonsAtTargetPerBtc > guarantee.basis.microgonsAtTargetPerBtc ||
      replacementCoverageMicrogons > guarantee.guaranteedMicrogons;
    if (!needsReplacement) return;

    return { guarantee, replacementCoverageMicrogons };
  }

  public static createTx(args: {
    client: ArgonClient;
    fissionId: number;
    liquidId: number;
    lockId: number;
    satoshis: bigint;
    microgonsAtTargetPerBtc: bigint;
    feeCoupon?: BitcoinLockFeeCoupon;
  }) {
    const { client, fissionId, liquidId, lockId, satoshis, microgonsAtTargetPerBtc, feeCoupon } = args;
    return client.tx.bitcoinFissions.create(
      fissionId,
      liquidId,
      lockId,
      satoshis,
      microgonsAtTargetPerBtc,
      feeCoupon ?? null,
    );
  }

  public static createRatchetTx(args: {
    client: ArgonClient;
    fissionId: number;
    microgonsAtTargetPerBtc: bigint;
    feeCoupon?: BitcoinLockFeeCoupon;
  }) {
    const { client, fissionId, microgonsAtTargetPerBtc, feeCoupon } = args;
    return client.tx.bitcoinFissions.ratchet(fissionId, microgonsAtTargetPerBtc, feeCoupon ?? null);
  }

  public static createCloseTx(args: { client: ArgonClient; fissionId: number }) {
    const { client, fissionId } = args;
    return client.tx.bitcoinFissions.close(fissionId);
  }

  public static async getAllByOwner(client: ArgonCurrentQueryClient, ownerAccount: string): Promise<BitcoinFission[]> {
    const entries = await client.query.bitcoinFissions.fissionByOwnerAndId.entries(ownerAccount);

    return (entries ?? []).flatMap(([key, rawFission]) => {
      if (!rawFission) return [];

      const fissionId = key.args[1];
      return [BitcoinFission.fromRuntime(ownerAccount, fissionId, rawFission)];
    });
  }

  public static async getPendingRepaymentLiquidIds(
    client: Pick<ArgonCurrentQueryClient, 'query'>,
    ownerAccount: string,
  ) {
    const query = client.query.stabilizerBuys?.pendingLiquidRepayCountByAccountAndLiquid;
    if (!query) return new Set<number>();

    const entries = await query.entries(ownerAccount);
    return new Set((entries ?? []).filter(([, count]) => count > 0n).map(([key]) => key.args[1]));
  }

  public static async getRepaymentRestrictions(client: Pick<ArgonCurrentQueryClient, 'query'>, ownerAccount: string) {
    const pendingRepaymentLiquidIds = await BitcoinFission.getPendingRepaymentLiquidIds(client, ownerAccount);
    const blockedRepaymentLiquidIds = new Set<number>();
    const blockedNewRepaymentLiquidIds = new Set<number>();
    const reservedFissionIdsByGatewayNonce = new Map<bigint, readonly number[]>();
    const queries: typeof client.query.bitcoinFissions | PreviousRuntimeSpec.Queries<'promise'>['bitcoinFissions'] =
      client.query.bitcoinFissions;
    const reservationQuery =
      'reservedFissionIdsByOwnerLiquidAndGatewayNonce' in queries
        ? client.query.bitcoinFissions.reservedFissionIdsByOwnerLiquidAndGatewayNonce
        : undefined;
    await Promise.all(
      [...pendingRepaymentLiquidIds].map(async liquidId => {
        if (!reservationQuery) {
          blockedRepaymentLiquidIds.add(liquidId);
          return;
        }
        const entries = await reservationQuery.entries([ownerAccount, BigInt(liquidId)]);
        if (!entries?.length) {
          blockedRepaymentLiquidIds.add(liquidId);
          blockedNewRepaymentLiquidIds.add(liquidId);
        }
        for (const [key, ids] of entries ?? []) reservedFissionIdsByGatewayNonce.set(key.args[1], ids ?? []);
      }),
    );
    const reservedFissionIds = new Set([...reservedFissionIdsByGatewayNonce.values()].flat());
    return {
      pendingRepaymentLiquidIds,
      blockedRepaymentLiquidIds,
      blockedNewRepaymentLiquidIds,
      reservedFissionIdsByGatewayNonce,
      reservedFissionIds,
    };
  }

  public static async get(
    client: ArgonCurrentQueryClient,
    ownerAccount: string,
    fissionId: number,
  ): Promise<BitcoinFission | undefined> {
    const rawFission = await client.query.bitcoinFissions.fissionByOwnerAndId(ownerAccount, fissionId);
    if (!rawFission) return;

    return BitcoinFission.fromRuntime(ownerAccount, fissionId, rawFission);
  }

  public static async idsByLock(client: ArgonQueryClient, lockId: number): Promise<number[]> {
    const fissionIds = await client.query.bitcoinFissions.fissionIdsByLockId(lockId);
    return [...(fissionIds ?? [])];
  }

  public static async nextId(client: ArgonQueryClient, ownerAccount: string): Promise<number> {
    const fissionId = await client.query.bitcoinFissions.nextFissionIdByOwner(ownerAccount);
    return fissionId ?? 0;
  }

  public static async pendingMintsForLocks(
    client: ArgonQueryClient,
    lockIds: number[],
  ): Promise<IBitcoinPendingMint[]> {
    if (!lockIds.length) return [];
    const pendingIndices = [
      ...new Set(
        ((await client.query.mint.pendingMintIndicesByLockId.multi(lockIds)) ?? []).flatMap(indices => indices ?? []),
      ),
    ];
    if (!pendingIndices.length) return [];
    const pendingMints = await client.query.mint.pendingBitcoinMintsByIndex.multi(pendingIndices);

    return (pendingMints ?? []).flatMap((rawMint, index) => {
      if (!rawMint || rawMint.fissionId === undefined) return [];

      return [
        {
          queueIndex: pendingIndices[index],
          fissionId: rawMint.fissionId,
          lockId: rawMint.lockId,
          ownerAccount: rawMint.accountId,
          remainingAmount: rawMint.remainingAmount,
          maxAmountPerFrame: rawMint.maxAmountPerFrame,
        },
      ];
    });
  }

  private static clearClosure(record: IBitcoinFission): void {
    record.closedAtArgonBlock = undefined;
    record.closedAtTick = undefined;
    record.closedBlockHash = undefined;
    record.closedBlockTime = undefined;
    record.closedExtrinsicIndex = undefined;
    record.closeReason = undefined;
    record.redemptionAmount = undefined;
    record.closeTxFee = undefined;
    record.btcPriceAtCloseMicrogons = undefined;
  }

  private static fromRuntime(
    ownerAccount: string,
    fissionId: number,
    fission: NonNullable<LiveQueryRecord<'bitcoinFissions', 'fissionByOwnerAndId'>>,
  ): BitcoinFission {
    return new BitcoinFission({
      ...fission,
      lastRatchetTick: fission.lastRatchetPriceTick,
      ownerAccount,
      fissionId,
    });
  }

  private applyCurrentFields(current: IBitcoinFission): void {
    this.ownerAccount = current.ownerAccount;
    this.fissionId = current.fissionId;
    this.liquidId = current.liquidId;
    this.lockId = current.lockId;
    this.satoshis = current.satoshis;
    this.microgonsAtTargetPerBtc = current.microgonsAtTargetPerBtc;
    this.liquidityPromised = current.liquidityPromised;
    this.cosignerGuarantee = current.cosignerGuarantee;
    this.createdAtArgonBlock = current.createdAtArgonBlock;
    this.ratchetNumber = current.ratchetNumber;
    this.lastRatchetTick = current.lastRatchetTick;
    this.lastUpdatedArgonBlock = current.lastUpdatedArgonBlock;
    this.isReservedForRepayment = current.isReservedForRepayment ?? false;
  }
}

export interface IBitcoinFission {
  ownerAccount: string;
  fissionId: number;
  liquidId: number;
  lockId: number;
  satoshis: bigint;
  initialSatoshis?: bigint;
  originalFissionId?: number;
  repaymentReservations?: IBitcoinFissionReservation[];
  isReservedForRepayment?: boolean;
  microgonsAtTargetPerBtc: bigint;
  liquidityPromised: bigint;
  cosignerGuarantee?: BitcoinCosignerGuarantee;
  createdAtArgonBlock?: number;
  ratchetNumber: number;
  lastRatchetTick?: number;
  lastUpdatedArgonBlock?: number;
  origin?: 'created' | 'lock-migration' | 'repayment-reservation';
  ratchets?: IBitcoinFissionRatchet[];
  repayments?: IBitcoinFissionRepayment[];
  createdAtTick?: number;
  createdBlockHash?: string;
  createdBlockTime?: Date;
  createdExtrinsicIndex?: number;
  closedAtArgonBlock?: number;
  closedAtTick?: number;
  closedBlockHash?: string;
  closedBlockTime?: Date;
  closedExtrinsicIndex?: number;
  closeReason?: 'closed' | 'lock-spent';
  redemptionAmount?: bigint;
  closeTxFee?: bigint;
  btcPriceAtCloseMicrogons?: bigint;
  feeHistoryCompleteThroughBlock?: number;
  createdAt?: Date;
  updatedAt?: Date;
}

export type IBitcoinFissionRecord = IBitcoinFission &
  Required<
    Pick<
      IBitcoinFission,
      'origin' | 'ratchets' | 'createdAtArgonBlock' | 'lastUpdatedArgonBlock' | 'createdAt' | 'updatedAt'
    >
  >;

export interface IBitcoinFissionRatchet {
  source: 'lock' | 'fission';
  sourceRatchetIndex: number;
  ratchetNumber?: number;
  microgonsAtTargetPerBtc: bigint;
  liquidityPromised?: bigint;
  amountMinted: bigint;
  amountBurned: bigint;
  mintPending: bigint;
  /** Owner-paid fee for this Fission guarantee, after coupon credit. */
  netSecurityFee?: bigint;
  securityFee?: bigint;
  securityFeeCoupon?: bigint;
  txFee?: bigint;
  blockNumber: number;
  tick?: number;
  blockHash?: string;
  blockTime?: Date;
  extrinsicIndex?: number;
  eventIndex?: number;
}

export type IBitcoinFissionRepayment = Omit<
  Extract<HistoricalEvent, { section: 'bitcoinFissions'; method: 'FissionRepaid' }>['data'],
  'accountId' | 'fissionId'
> &
  Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash' | 'tick'> & {
    blockTime: Date;
    eventIndex: number;
    extrinsicIndex?: number;
  };

export type IBitcoinFissionReservation = BitcoinFissionReservationEvent['data'] &
  Pick<IBitcoinFissionRepayment, 'blockNumber' | 'blockHash' | 'blockTime' | 'tick' | 'eventIndex' | 'extrinsicIndex'>;

export interface IBitcoinFissionRatchetAmounts {
  sourceLiquidity: bigint;
  replacementLiquidity: bigint;
  amountMinted: bigint;
  amountBurned: bigint;
}

export interface IBitcoinPendingMint {
  queueIndex: bigint;
  fissionId: number;
  lockId: number;
  ownerAccount: string;
  remainingAmount: bigint;
  maxAmountPerFrame: bigint;
}
