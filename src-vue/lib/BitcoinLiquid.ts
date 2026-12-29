import { bitcoinLockAt } from './recovery/BitcoinLockReplay.ts';
import type { IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import { bigIntMax, bigIntMin, BitcoinFission, BitcoinLock, SATOSHIS_PER_BITCOIN } from '@argonprotocol/apps-core';
import type { PriceIndex } from '@argonprotocol/mainchain';

import type { IBitcoinFissionRatchetRecord } from '../interfaces/IBitcoinFissionRecord.ts';
import type { IBitcoinSecuritizationTerm } from '../interfaces/IBitcoinSecuritizationTerm.ts';
import type BitcoinLocks from './BitcoinLocks.ts';

export interface IBitcoinLiquidHistoryEntry {
  key: string;
  kind: 'created' | 'ratchet';
  blockNumber: number;
  blockTime?: Date;
  extrinsicIndex?: number;
  previousMicrogonsAtTargetPerBtc?: bigint;
  microgonsAtTargetPerBtc: bigint;
  liabilityBefore: bigint;
  liabilityAfter: bigint;
  liquidityUnlocked: bigint;
  liquidityPending: bigint;
  pocketed: bigint;
  recycled: bigint;
  mintPending: bigint;
  transactionFee?: bigint;
  securityFee?: bigint;
  actionFees?: bigint;
  affectedFissionCount: number;
  affectedSatoshis: bigint;
}

export interface IBitcoinLiquidCloseHistoryEntry {
  key: string;
  kind: 'closed';
  blockNumber: number;
  blockTime?: Date;
  repaymentAmount?: bigint;
  transactionFee?: bigint;
  totalCloseCost?: bigint;
}

export type BitcoinLiquidHistoryRowEntry = IBitcoinLiquidHistoryEntry | IBitcoinLiquidCloseHistoryEntry;

export class BitcoinLiquid {
  public static readonly minimumSatoshis = 100_000n;

  public readonly liquidId: number;
  public readonly fissions: BitcoinFission[];
  public readonly history: IBitcoinLiquidHistoryEntry[];
  public readonly historyTransactionFees?: bigint;
  public readonly closeTransactionFees?: bigint;

  constructor(args: {
    liquidId: number;
    fissions: BitcoinFission[];
    history: IBitcoinLiquidHistoryEntry[];
    historyTransactionFees?: bigint;
    closeTransactionFees?: bigint;
  }) {
    this.liquidId = args.liquidId;
    this.fissions = args.fissions;
    this.history = args.history;
    this.historyTransactionFees = args.historyTransactionFees;
    this.closeTransactionFees = args.closeTransactionFees;
  }

  public static create(args: {
    liquidId: number;
    fissions: readonly BitcoinFission[];
    terms?: readonly IBitcoinSecuritizationTerm[];
    securitizationCost?: bigint;
    locks?: readonly IBitcoinLockRecord[];
  }): BitcoinLiquid {
    const { liquidId, fissions, terms = [], securitizationCost } = args;
    return createBitcoinLiquid(liquidId, [...fissions], terms, securitizationCost, args.locks ?? []);
  }

  public get transactionFees(): bigint | undefined {
    if (this.historyTransactionFees === undefined || this.closeTransactionFees === undefined) return;

    const historyTransactions = new Set(
      this.fissions.flatMap(fission => fission.ratchets.map(ratchet => getTransactionKey(fission, ratchet))),
    );
    const sharedCloseFees = new Map<string, bigint>();
    for (const fission of this.fissions) {
      if (fission.closedAtArgonBlock === undefined) continue;
      const key = getCloseTransactionKey(fission);
      if (!historyTransactions.has(key)) continue;
      if (fission.closeTxFee === undefined) return;
      sharedCloseFees.set(key, fission.closeTxFee);
    }
    const sharedFees = [...sharedCloseFees.values()].reduce((total, fee) => total + fee, 0n);
    return this.historyTransactionFees + this.closeTransactionFees - sharedFees;
  }

  public get isClosed(): boolean {
    return this.fissions.length > 0 && this.fissions.every(fission => fission.closedAtArgonBlock != null);
  }

  public get closedAt(): Date | undefined {
    if (!this.isClosed) return;

    return this.fissions
      .flatMap(fission => (fission.closedBlockTime ? [fission.closedBlockTime] : []))
      .sort((left, right) => right.getTime() - left.getTime())[0];
  }

  public get redemptionAmount(): bigint | undefined {
    if (!this.isClosed) return;

    let total = 0n;
    for (const fission of this.fissions) {
      if (fission.redemptionAmount === undefined) return;
      total += fission.redemptionAmount;
    }
    return total;
  }

  public get totalCloseCost(): bigint | undefined {
    const redemptionAmount = this.redemptionAmount;
    if (redemptionAmount === undefined || this.closeTransactionFees === undefined) return;
    return redemptionAmount + this.closeTransactionFees;
  }

  public get closeHistoryEntry(): IBitcoinLiquidCloseHistoryEntry | undefined {
    if (!this.isClosed) return;

    return {
      key: `liquid:${this.liquidId}:closed`,
      kind: 'closed',
      blockNumber: Math.max(...this.fissions.map(fission => fission.closedAtArgonBlock ?? 0)),
      blockTime: this.closedAt,
      repaymentAmount: this.redemptionAmount,
      transactionFee: this.closeTransactionFees,
      totalCloseCost: this.totalCloseCost,
    };
  }

  public get activeFissions(): BitcoinFission[] {
    return this.fissions.filter(fission => fission.closedAtArgonBlock == null);
  }

  public get originalSatoshis(): bigint {
    return this.fissions.reduce((total, fission) => total + fission.originalSatoshis, 0n);
  }

  public get satoshis(): bigint {
    return this.activeFissions.reduce((total, fission) => total + fission.satoshis, 0n);
  }

  public get liquidityPromised(): bigint {
    return this.activeFissions.reduce((total, fission) => total + fission.liquidityPromised, 0n);
  }

  public get pendingLiquidity(): bigint {
    return this.fissions.reduce(
      (total, fission) => total + fission.pendingMints.reduce((pending, mint) => pending + mint.remainingAmount, 0n),
      0n,
    );
  }

  public get expectedMintPerFrame(): bigint {
    return this.fissions.reduce(
      (total, fission) =>
        total +
        fission.pendingMints.reduce(
          (pending, mint) => pending + bigIntMin(mint.remainingAmount, mint.maxAmountPerFrame),
          0n,
        ),
      0n,
    );
  }

  public get estimatedMintFramesRemaining(): number | undefined {
    let framesRemaining = 0n;
    for (const mint of this.fissions.flatMap(fission => fission.pendingMints)) {
      if (mint.remainingAmount <= 0n) continue;
      if (mint.maxAmountPerFrame <= 0n) return;
      framesRemaining = bigIntMax(
        framesRemaining,
        (mint.remainingAmount + mint.maxAmountPerFrame - 1n) / mint.maxAmountPerFrame,
      );
    }
    return Number(framesRemaining);
  }

  public get receivedLiquidity(): bigint {
    const liquidityPromised = this.fissions.reduce((total, fission) => total + fission.liquidityPromised, 0n);
    return bigIntMax(liquidityPromised - this.pendingLiquidity, 0n);
  }

  public getRatchetStatus(args: { microgonsAtTargetPerBtc: bigint; minimumRatchetPercent: bigint }): {
    percent: number;
    isAvailable: boolean;
  } {
    const { microgonsAtTargetPerBtc, minimumRatchetPercent } = args;
    let weightedBasisPoints = 0n;
    let isAvailable = false;

    for (const fission of this.activeFissions) {
      if (fission.microgonsAtTargetPerBtc <= 0n) continue;

      const basisPoints =
        ((microgonsAtTargetPerBtc - fission.microgonsAtTargetPerBtc) * 10_000n) / fission.microgonsAtTargetPerBtc;
      weightedBasisPoints += basisPoints * fission.satoshis;
      isAvailable ||=
        !fission.isReservedForRepayment &&
        fission.isRatchetAvailable({ microgonsAtTargetPerBtc, minimumRatchetPercent });
    }

    const percent = this.satoshis ? Number(weightedBasisPoints / this.satoshis) / 100 : 0;
    return { percent, isAvailable };
  }

  public getRepaymentAmount(priceIndex: PriceIndex): bigint {
    return this.activeFissions.reduce((total, fission) => total + fission.calculateRedemptionAmount(priceIndex), 0n);
  }

  public getRepaymentState(blockNumber: number) {
    // Stabilizer payouts run before signed ratchets and closes in the same block.
    const previous = this.history.findLast(entry => entry.blockNumber < blockNumber);
    if (!previous) return;

    let liabilityBefore = previous.liabilityAfter;
    let liquidityRepaid = 0n;

    for (const fission of this.fissions) {
      const createdAt = fission.createdAtArgonBlock;
      if (createdAt !== undefined && createdAt >= blockNumber) continue;

      const closedAt = fission.closedAtArgonBlock;
      if (closedAt !== undefined && closedAt < previous.blockNumber) continue;

      if (!fission.hasCompleteRepaymentHistory) return;

      if (fission.origin === 'repayment-reservation' && !getBitcoinFissionOrigin(fission, this.fissions)) return;

      const nativeRatchets = new Set(
        fission.ratchets.filter(ratchet => ratchet.source === 'fission').map(ratchet => ratchet.ratchetNumber),
      );
      if (fission.origin !== 'repayment-reservation') {
        const firstRatchetNumber = fission.origin === 'lock-migration' ? 1 : 0;
        for (let ratchetNumber = firstRatchetNumber; ratchetNumber <= fission.ratchetNumber; ratchetNumber++) {
          if (!nativeRatchets.has(ratchetNumber)) return;
        }
      }

      for (const repayment of fission.repayments) {
        if (repayment.blockNumber <= previous.blockNumber || repayment.blockNumber > blockNumber) continue;

        if (repayment.blockNumber < blockNumber) {
          liabilityBefore -= repayment.liquidityRepaid;
        } else {
          liquidityRepaid += repayment.liquidityRepaid;
        }
      }

      if (closedAt === undefined || closedAt < previous.blockNumber || closedAt > blockNumber) continue;
      if (closedAt === previous.blockNumber) {
        if ((fission.closedExtrinsicIndex ?? -1) <= (previous.extrinsicIndex ?? -1)) continue;
      }

      if (closedAt < blockNumber) {
        liabilityBefore -= fission.liquidityPromised;
        continue;
      }

      if (fission.closedExtrinsicIndex !== undefined) continue;
      if (fission.closeReason === 'closed') {
        liquidityRepaid += fission.liquidityPromised;
      } else if (fission.closeReason === 'lock-spent') {
        liabilityBefore -= fission.liquidityPromised;
      }
    }

    return { liabilityBefore, liabilityAfter: liabilityBefore - liquidityRepaid, liquidityRepaid };
  }

  public hasRepaymentWindow(
    bitcoinLocks: Pick<BitcoinLocks, 'config' | 'data' | 'getLockById'>,
    holdFrames: number,
  ): boolean | undefined {
    if (bitcoinLocks.data.readiness !== 'ready' || !bitcoinLocks.config) return;

    const activeFissions = this.activeFissions.filter(
      fission => fission.satoshis > 0n && !fission.isReservedForRepayment,
    );
    if (!activeFissions.length) return;

    let hasUnavailableLock = false;
    for (const fission of activeFissions) {
      const lock = bitcoinLocks.getLockById(fission.lockId);
      if (!lock?.scriptDetails) {
        hasUnavailableLock = true;
        continue;
      }
      const hasWindow = BitcoinLock.hasRepaymentWindow({
        lock: lock.scriptDetails,
        currentBitcoinHeight: bitcoinLocks.data.oracleBitcoinBlockHeight,
        holdFrames,
        config: bitcoinLocks.config,
      });
      if (!hasWindow) return false;
    }
    if (hasUnavailableLock) return;
    return true;
  }
}

type FissionHistoryFragment = {
  fission: BitcoinFission;
  ratchet: IBitcoinFissionRatchetRecord;
  liabilityBefore: bigint;
  liabilityAfter: bigint;
};

function createBitcoinLiquid(
  liquidId: number,
  fissions: BitcoinFission[],
  terms: readonly IBitcoinSecuritizationTerm[],
  securitizationCost?: bigint,
  locks: readonly IBitcoinLockRecord[] = [],
): BitcoinLiquid {
  const fragmentsByTransaction = new Map<string, FissionHistoryFragment[]>();
  for (const fission of fissions) {
    const backingChanges = [
      ...fission.repayments,
      ...fission.repaymentReservations.filter(reservation => reservation.reservedFissionId !== fission.fissionId),
    ];
    let liabilityBefore = 0n;
    let previousRatchet: IBitcoinFissionRatchetRecord | undefined;
    for (const ratchet of fission.ratchets) {
      for (const change of backingChanges) {
        if (previousRatchet && BitcoinFission.compareHistoryPosition(change, previousRatchet) <= 0) continue;
        if (BitcoinFission.compareHistoryPosition(change, ratchet) > 0) continue;
        liabilityBefore -= 'liquidityRepaid' in change ? change.liquidityRepaid : change.liquidityPromised;
      }

      const liabilityAfter =
        ratchet.liquidityPromised ??
        (ratchet.amountBurned > 0n ? ratchet.amountMinted : liabilityBefore + ratchet.amountMinted);
      const key = getTransactionKey(fission, ratchet);
      const fragments = fragmentsByTransaction.get(key) ?? [];
      fragments.push({ fission, ratchet, liabilityBefore, liabilityAfter });
      fragmentsByTransaction.set(key, fragments);
      liabilityBefore = liabilityAfter;
      previousRatchet = ratchet;
    }
  }

  const liabilityByFissionId = new Map<number, bigint>();
  const targetByFissionId = new Map<number, bigint>();
  let totalLiability = 0n;
  const backingChanges = fissions
    .flatMap(fission =>
      [
        ...fission.repayments,
        ...fission.repaymentReservations.filter(value => value.fissionId !== value.reservedFissionId),
      ].map(event => ({ fissionId: fission.fissionId, event })),
    )
    .sort(
      (left, right) =>
        left.event.blockNumber - right.event.blockNumber || left.event.eventIndex - right.event.eventIndex,
    );
  const pendingClosures = new Map(
    fissions
      .filter(fission => fission.closedAtArgonBlock != null)
      .sort(
        (left, right) =>
          left.closedAtArgonBlock! - right.closedAtArgonBlock! ||
          (left.closedExtrinsicIndex ?? -1) - (right.closedExtrinsicIndex ?? -1),
      )
      .map(fission => [fission.fissionId, fission]),
  );
  let backingChangeIndex = 0;

  const history = [...fragmentsByTransaction]
    .map(([, fragments]) => ({ key: getHistoryEntryKey(fragments), fragments }))
    .sort((left, right) => {
      const leftRatchet = left.fragments[0].ratchet;
      const rightRatchet = right.fragments[0].ratchet;
      if (leftRatchet.blockNumber !== rightRatchet.blockNumber) {
        return leftRatchet.blockNumber - rightRatchet.blockNumber;
      }
      return (leftRatchet.extrinsicIndex ?? -1) - (rightRatchet.extrinsicIndex ?? -1);
    })
    .map(({ key, fragments }): IBitcoinLiquidHistoryEntry => {
      const first = fragments[0].ratchet;
      while (backingChangeIndex < backingChanges.length) {
        const { fissionId, event } = backingChanges[backingChangeIndex];
        if (BitcoinFission.compareHistoryPosition(event, first) > 0) break;

        const previousLiability = liabilityByFissionId.get(fissionId) ?? 0n;
        if ('liquidityRepaid' in event) {
          liabilityByFissionId.set(fissionId, previousLiability - event.liquidityRepaid);
          totalLiability -= event.liquidityRepaid;
        } else {
          liabilityByFissionId.set(fissionId, previousLiability - event.liquidityPromised);
          liabilityByFissionId.set(event.reservedFissionId, event.liquidityPromised);
          const price = targetByFissionId.get(fissionId);
          if (price !== undefined) targetByFissionId.set(event.reservedFissionId, price);
        }
        backingChangeIndex += 1;
      }

      applyClosuresThrough(first.blockNumber, (first.extrinsicIndex ?? -1) - 1);

      const liabilityBefore = totalLiability;
      let affectedSatoshis = 0n;
      let previousTargetSatoshis = 0n;
      let weightedPreviousTarget = 0n;
      let weightedTarget = 0n;
      let liquidityUnlocked = 0n;
      let liquidityPending = 0n;
      let pocketed = 0n;
      let recycled = 0n;
      let mintPending = 0n;

      for (const fragment of fragments) {
        const { fission, ratchet, liabilityAfter: fissionLiabilityAfter } = fragment;
        const satoshis = fission.satoshisAt(ratchet);
        affectedSatoshis += satoshis;
        const targetPerBtc =
          ratchet.source === 'fission'
            ? ratchet.microgonsAtTargetPerBtc
            : (ratchet.microgonsAtTargetPerBtc * SATOSHIS_PER_BITCOIN) / satoshis;
        const previousTargetPerBtc = targetByFissionId.get(fission.fissionId);
        if (previousTargetPerBtc !== undefined) {
          previousTargetSatoshis += satoshis;
          weightedPreviousTarget += previousTargetPerBtc * satoshis;
        }
        weightedTarget += targetPerBtc * satoshis;
        if (fragment.liabilityAfter > fragment.liabilityBefore) {
          liquidityUnlocked += fragment.liabilityAfter - fragment.liabilityBefore;
          liquidityPending += ratchet.mintPending;
        } else {
          pocketed += fragment.liabilityBefore - fragment.liabilityAfter;
        }
        recycled += ratchet.amountBurned;
        mintPending += ratchet.mintPending;
        const priorLiability = liabilityByFissionId.get(fission.fissionId) ?? 0n;
        totalLiability += fissionLiabilityAfter - priorLiability;
        liabilityByFissionId.set(fission.fissionId, fissionLiabilityAfter);
        targetByFissionId.set(fission.fissionId, targetPerBtc);
      }

      applyClosuresThrough(first.blockNumber, first.extrinsicIndex ?? -1);

      const transactionFee = fragments.every(({ ratchet }) => ratchet.txFee != null)
        ? fragments[0].ratchet.txFee
        : undefined;
      const historicalSecurityFees = fragments.filter(({ ratchet }) => ratchet.source === 'lock');
      const fissionSecurityFee = fragments.reduce((total, { ratchet }) => total + (ratchet.netSecurityFee ?? 0n), 0n);
      const hasHistoricalSecurityFees = historicalSecurityFees.every(({ ratchet }) => ratchet.securityFee != null);
      const directlyCreatedTerms =
        first.extrinsicIndex === undefined
          ? []
          : terms.filter(term => {
              return (
                term.startBlockNumber === first.blockNumber &&
                term.startExtrinsicIndex === first.extrinsicIndex &&
                fragments.some(({ fission }) => bitcoinLockAt(fission.lockId, first, locks) === term.lockId)
              );
            });
      const securityFee = hasHistoricalSecurityFees
        ? historicalSecurityFees.reduce(
            (total, { ratchet }) =>
              total + bigIntMax((ratchet.securityFee ?? 0n) - (ratchet.securityFeeCoupon ?? 0n), 0n),
            0n,
          ) +
          fissionSecurityFee +
          directlyCreatedTerms.reduce((total, term) => total + term.addedNetSecurityFee, 0n)
        : undefined;
      const liabilityAfter = totalLiability;

      return {
        key,
        kind: fragments.every(({ ratchet }) => ratchet.sourceRatchetIndex === 0) ? 'created' : 'ratchet',
        blockNumber: first.blockNumber,
        blockTime: first.blockTime,
        extrinsicIndex: first.extrinsicIndex,
        previousMicrogonsAtTargetPerBtc:
          previousTargetSatoshis === affectedSatoshis && affectedSatoshis
            ? weightedPreviousTarget / affectedSatoshis
            : undefined,
        microgonsAtTargetPerBtc: affectedSatoshis ? weightedTarget / affectedSatoshis : 0n,
        liabilityBefore,
        liabilityAfter,
        liquidityUnlocked,
        liquidityPending,
        pocketed,
        recycled,
        mintPending,
        transactionFee,
        securityFee,
        actionFees:
          transactionFee === undefined || securityFee === undefined ? undefined : transactionFee + securityFee,
        affectedFissionCount: fragments.length,
        affectedSatoshis,
      };
    });
  if (securitizationCost !== undefined) {
    let remainingCost = securitizationCost;
    for (const entry of history) {
      if (entry.kind === 'created') continue;
      entry.securityFee = entry.securityFee === undefined ? 0n : bigIntMin(entry.securityFee, remainingCost);
      entry.actionFees = entry.transactionFee === undefined ? undefined : entry.transactionFee + entry.securityFee;
      remainingCost -= entry.securityFee;
    }
    const creation = history.find(entry => entry.kind === 'created');
    if (creation) {
      creation.securityFee = remainingCost;
      creation.actionFees = creation.transactionFee === undefined ? undefined : creation.transactionFee + remainingCost;
    }
  }
  const closeFeesByTransaction = new Map<string, bigint | undefined>();
  for (const fission of fissions) {
    if (fission.closedAtArgonBlock === undefined) continue;
    const key = getCloseTransactionKey(fission);
    if (!closeFeesByTransaction.has(key)) closeFeesByTransaction.set(key, fission.closeTxFee);
  }
  const historyFees = history.map(entry => entry.transactionFee);
  const closeFees = [...closeFeesByTransaction.values()];
  const hasCompleteFeeHistory = fissions.every(fission => {
    const requiredThroughBlock =
      fission.origin === 'lock-migration'
        ? (fission.lastUpdatedArgonBlock ?? 0)
        : Math.max(fission.lastUpdatedArgonBlock ?? 0, fission.closedAtArgonBlock ?? 0);
    const completeThroughBlock = fission.feeHistoryCompleteThroughBlock;
    return completeThroughBlock != null && completeThroughBlock >= requiredThroughBlock;
  });
  const historyTransactionFees =
    hasCompleteFeeHistory && historyFees.every(fee => fee !== undefined)
      ? historyFees.reduce((total, fee) => total + (fee ?? 0n), 0n)
      : undefined;
  const closeTransactionFees =
    hasCompleteFeeHistory && closeFees.every(fee => fee !== undefined)
      ? closeFees.reduce((total, fee) => total + (fee ?? 0n), 0n)
      : undefined;

  return new BitcoinLiquid({
    liquidId,
    fissions,
    history,
    historyTransactionFees,
    closeTransactionFees,
  });

  function applyClosuresThrough(blockNumber: number, extrinsicIndex: number): void {
    for (const [fissionId, closed] of pendingClosures) {
      if (closed.closedAtArgonBlock! > blockNumber) break;
      if (closed.closedAtArgonBlock === blockNumber && (closed.closedExtrinsicIndex ?? -1) > extrinsicIndex) break;

      totalLiability -= liabilityByFissionId.get(fissionId) ?? 0n;
      liabilityByFissionId.set(fissionId, 0n);
      pendingClosures.delete(fissionId);
    }
  }
}

function getCloseTransactionKey(fission: BitcoinFission): string {
  return fission.closedExtrinsicIndex === undefined
    ? `${fission.closedBlockHash ?? fission.closedAtArgonBlock}:close:${fission.fissionId}`
    : `${fission.closedBlockHash ?? fission.closedAtArgonBlock}:${fission.closedExtrinsicIndex}`;
}

function getTransactionKey(fission: BitcoinFission, ratchet: IBitcoinFissionRatchetRecord): string {
  if (ratchet.extrinsicIndex === undefined) {
    return `${ratchet.blockHash ?? ratchet.blockNumber}:fission:${fission.fissionId}:${ratchet.sourceRatchetIndex}`;
  }
  return `${ratchet.blockHash ?? ratchet.blockNumber}:${ratchet.extrinsicIndex}`;
}

function getHistoryEntryKey(fragments: readonly FissionHistoryFragment[]): string {
  const first = [...fragments].sort((left, right) => {
    if (left.fission.fissionId !== right.fission.fissionId) return left.fission.fissionId - right.fission.fissionId;
    if (left.ratchet.source !== right.ratchet.source) return left.ratchet.source.localeCompare(right.ratchet.source);
    return left.ratchet.sourceRatchetIndex - right.ratchet.sourceRatchetIndex;
  })[0];
  return `fission:${first.fission.fissionId}:${first.ratchet.source}:${first.ratchet.sourceRatchetIndex}`;
}

/** A reservation moves existing backing; its purchase price and capital still originate in the source. */
export function getBitcoinFissionOrigin(fission: BitcoinFission, fissions: readonly BitcoinFission[]) {
  let original = fission;
  if (fission.origin === 'repayment-reservation') {
    const source = fissions.find(
      value => value.fissionId === fission.originalFissionId && value.ownerAccount === fission.ownerAccount,
    );
    if (!source) return;
    original = source;
  }
  const ratchet = original.ratchets[0];
  if (!ratchet) return;
  const reservation = original.repaymentReservations.find(
    value => value.reservedFissionId === fission.fissionId && value.fissionId !== fission.fissionId,
  );
  if (fission.origin === 'repayment-reservation' && !reservation) return;
  return { fission: original, ratchet, reservation };
}
