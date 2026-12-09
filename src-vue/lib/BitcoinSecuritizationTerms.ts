import { compareBlockPosition, type BlockPosition } from './Utils.ts';
import { bigIntMax, type IBitcoinLock, type IBlockHeaderInfo } from '@argonprotocol/apps-core';

import type { IBitcoinSecuritizationTerm } from '../interfaces/IBitcoinSecuritizationTerm.ts';
import type { Db } from './Db.ts';
import { renewedBitcoinLockAt, type BitcoinLockRenewals } from './recovery/BitcoinLockReplay.ts';

export function mergeRecoveredSecuritizationTerms(
  published: readonly IBitcoinSecuritizationTerm[],
  recovered: readonly IBitcoinSecuritizationTerm[],
  asOfBlock: number,
  locks: BitcoinLockRenewals = [],
): IBitcoinSecuritizationTerm[] {
  const coveredTerms = recovered.filter(term => term.startBlockNumber <= asOfBlock);
  const recoveredLockIds = new Set(coveredTerms.map(term => term.lockId));
  const mergedTerms = published.filter(term => !recoveredLockIds.has(term.lockId));

  for (const lockId of recoveredLockIds) {
    const publishedLockTerms = published.filter(term => term.lockId === lockId);
    const lockTerms = coveredTerms.filter(term => term.lockId === lockId).map(term => ({ ...term }));

    // Recovery must retain closures observed after its coverage ended.
    for (const term of lockTerms) {
      if (term.endBlockNumber !== undefined) continue;

      const publishedTerm = publishedLockTerms.find(
        candidate =>
          candidate.startBlockNumber === term.startBlockNumber &&
          candidate.startExtrinsicIndex === term.startExtrinsicIndex &&
          candidate.startBlockHash === term.startBlockHash,
      );
      if (!publishedTerm?.endBlockNumber) continue;
      if (publishedTerm.endBlockNumber <= asOfBlock) continue;

      Object.assign(term, {
        endTick: publishedTerm.endTick,
        endBlockNumber: publishedTerm.endBlockNumber,
        endBlockHash: publishedTerm.endBlockHash,
        endExtrinsicIndex: publishedTerm.endExtrinsicIndex,
        endReason: publishedTerm.endReason,
      });
    }

    for (const term of publishedLockTerms) {
      if (term.startBlockNumber > asOfBlock) lockTerms.push({ ...term });
    }
    mergedTerms.push(...lockTerms);
  }

  reconcileSecuritizationTerms(mergedTerms, locks);
  return mergedTerms.sort((a, b) => a.lockId - b.lockId || a.termIndex - b.termIndex);
}

export async function closeFinalizedSecuritization(
  db: Db,
  args: {
    ownerAccount: string;
    lockId: number;
    block: IBlockHeaderInfo;
    extrinsicIndex?: number;
  },
): Promise<void> {
  const { ownerAccount, lockId, block, extrinsicIndex } = args;
  const table = db.bitcoinSecuritizationHistoryTable;
  const locks = await db.bitcoinLocksTable.fetchAll();
  const published = await table.getPublishedSnapshot(ownerAccount);
  if (!published) return;

  const terms = published.terms.map(term => ({ ...term }));
  const current = terms.findLast(
    term => bitcoinGuaranteeLockAt(term, { blockNumber: block.blockNumber, extrinsicIndex }, locks) === lockId,
  );
  if (!current || current.endTick !== undefined) return;

  Object.assign(current, {
    endTick: block.tick,
    endBlockNumber: block.blockNumber,
    endBlockHash: block.blockHash,
    endExtrinsicIndex: extrinsicIndex,
    endReason: 'released' as const,
  });
  const snapshot = await table.createSnapshot(ownerAccount, Math.max(published.asOfBlock, block.blockNumber), terms);
  await table.publishSnapshot(snapshot);
}

export async function recordFinalizedSecuritization(
  db: Db,
  args: {
    block: IBlockHeaderInfo;
    extrinsicIndex: number;
    lock: IBitcoinLock;
    origin: IBitcoinSecuritizationTerm['origin'];
    netSecurityFee?: bigint;
    securitizedSatoshis?: bigint;
  },
): Promise<void> {
  const { block, extrinsicIndex, lock, origin, netSecurityFee, securitizedSatoshis = lock.securitizedSatoshis } = args;
  const table = db.bitcoinSecuritizationHistoryTable;
  const locks = await db.bitcoinLocksTable.fetchAll();
  const published = await table.getPublishedSnapshot(lock.ownerAccount);
  const terms = (published?.terms ?? []).map(term => ({ ...term }));
  const lockTerms = terms.filter(term => term.lockId === lock.lockId);
  lockTerms.sort(
    (left, right) =>
      left.startBlockNumber - right.startBlockNumber ||
      (left.startExtrinsicIndex ?? -1) - (right.startExtrinsicIndex ?? -1),
  );
  const existing = lockTerms.find(term => {
    return term.startBlockHash === block.blockHash && term.startExtrinsicIndex === extrinsicIndex;
  });
  const previous = terms
    .toSorted(
      (left, right) =>
        left.startBlockNumber - right.startBlockNumber ||
        (left.startExtrinsicIndex ?? -1) - (right.startExtrinsicIndex ?? -1),
    )
    .findLast(
      term =>
        bitcoinGuaranteeLockAt(term, { blockNumber: block.blockNumber, extrinsicIndex }, locks) === lock.lockId &&
        (term.startBlockNumber < block.blockNumber ||
          (term.startBlockNumber === block.blockNumber && (term.startExtrinsicIndex ?? -1) < extrinsicIndex)),
    );
  if (
    !existing &&
    origin === 'partial-release' &&
    previous &&
    previous.endTick === undefined &&
    previous.securitizedSatoshis === lock.securitizedSatoshis
  ) {
    return;
  }

  const observedNetSecurityFee = bigIntMax(lock.securityFees - lock.couponFeesPaid, 0n);
  const cumulativeNetSecurityFee =
    origin === 'partial-release' && previous ? previous.cumulativeNetSecurityFee : observedNetSecurityFee;
  const current: IBitcoinSecuritizationTerm = {
    lockId: lock.lockId,
    termIndex: existing?.termIndex ?? lockTerms.length,
    origin: existing?.origin ?? origin,
    startTick: block.tick,
    startBlockNumber: block.blockNumber,
    startBlockHash: block.blockHash,
    startExtrinsicIndex: extrinsicIndex,
    securitizedSatoshis,
    securitizationCoverageMicrogons: lock.securitizationCoverageMicrogons,
    netSecurityFee,
    cumulativeNetSecurityFee,
    addedNetSecurityFee:
      origin === 'partial-release'
        ? 0n
        : bigIntMax(cumulativeNetSecurityFee - (previous?.cumulativeNetSecurityFee ?? 0n), 0n),
    endTick: existing?.endTick,
    endBlockNumber: existing?.endBlockNumber,
    endBlockHash: existing?.endBlockHash,
    endExtrinsicIndex: existing?.endExtrinsicIndex,
    endReason: existing?.endReason,
  };

  if (existing) {
    terms[terms.indexOf(existing)] = current;
  } else {
    if (previous && previous.endTick === undefined) {
      Object.assign(previous, {
        endTick: block.tick,
        endBlockNumber: block.blockNumber,
        endBlockHash: block.blockHash,
        endExtrinsicIndex: extrinsicIndex,
        endReason: origin === 'partial-release' ? 'partial-release' : 'resecuritized',
      });
    }
    terms.push(current);
  }

  reconcileSecuritizationTerms(terms, locks);
  const snapshot = await table.createSnapshot(
    lock.ownerAccount,
    Math.max(published?.asOfBlock ?? 0, block.blockNumber),
    terms.sort((left, right) => left.lockId - right.lockId || left.termIndex - right.termIndex),
  );
  await table.publishSnapshot(snapshot);
}

export function reconcileSecuritizationTerms(
  terms: IBitcoinSecuritizationTerm[],
  locks: BitcoinLockRenewals = [],
): void {
  terms.sort(
    (left, right) =>
      left.startBlockNumber - right.startBlockNumber ||
      (left.startExtrinsicIndex ?? -1) - (right.startExtrinsicIndex ?? -1),
  );
  const indicesByLockId = new Map<number, number>();
  for (const [index, term] of terms.entries()) {
    term.termIndex = indicesByLockId.get(term.lockId) ?? 0;
    indicesByLockId.set(term.lockId, term.termIndex + 1);
    const position = { blockNumber: term.startBlockNumber, extrinsicIndex: term.startExtrinsicIndex };
    const previous = terms
      .slice(0, index)
      .findLast(prior => bitcoinGuaranteeLockAt(prior, position, locks) === term.lockId);
    const previousFee = previous?.cumulativeNetSecurityFee ?? 0n;
    if (term.origin === 'partial-release') {
      term.addedNetSecurityFee = 0n;
      term.cumulativeNetSecurityFee = previousFee;
    } else if (term.netSecurityFee !== undefined) {
      term.addedNetSecurityFee = term.netSecurityFee;
      term.cumulativeNetSecurityFee = previousFee + term.netSecurityFee;
    } else {
      term.addedNetSecurityFee = bigIntMax(term.cumulativeNetSecurityFee - previousFee, 0n);
    }

    if (!previous) continue;
    if (previous.endBlockNumber !== undefined && previous.endBlockNumber < term.startBlockNumber) continue;
    Object.assign(previous, {
      endTick: term.startTick,
      endBlockNumber: term.startBlockNumber,
      endBlockHash: term.startBlockHash,
      endExtrinsicIndex: term.startExtrinsicIndex,
      endReason: term.origin === 'partial-release' ? 'partial-release' : 'resecuritized',
    });
  }
}

/** A paid guarantee follows renewal; a later purchase on the old address starts its own stream. */
export function bitcoinGuaranteeLockAt(
  term: IBitcoinSecuritizationTerm,
  position: BlockPosition,
  locks: BitcoinLockRenewals,
): number {
  if (term.endBlockNumber !== undefined) {
    const end = { blockNumber: term.endBlockNumber, extrinsicIndex: term.endExtrinsicIndex };
    if (compareBlockPosition(end, position) < 0) position = end;
  }
  return renewedBitcoinLockAt(
    term.lockId,
    { blockNumber: term.startBlockNumber, extrinsicIndex: term.startExtrinsicIndex },
    position,
    locks,
  );
}
