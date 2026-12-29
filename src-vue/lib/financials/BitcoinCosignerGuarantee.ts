import { compareBlockPosition, type BlockPosition } from '../Utils.ts';
import { BitcoinFission } from '@argonprotocol/apps-core';
import { getBitcoinFissionOrigin } from '../BitcoinLiquid.ts';
import { bitcoinLockAt } from '../recovery/BitcoinLockReplay.ts';
import { bitcoinGuaranteeLockAt } from '../BitcoinSecuritizationTerms.ts';
import type { IBitcoinLockRecord } from '../../interfaces/IBitcoinLockRecord.ts';
import type { IBitcoinSecuritizationTerm } from '../../interfaces/IBitcoinSecuritizationTerm.ts';

export type IBitcoinCosignerGuaranteeAllocation = {
  costByLiquidId: Map<number, bigint>;
  incompleteLiquidIds: Set<number>;
  unallocatedCost: bigint;
};

type AvailableSatoshis = {
  amount: bigint;
  idleSince: number;
};

type ActiveSatoshis = {
  liquidId: number;
  startedAt: number;
  lots: AvailableSatoshis[];
};

export function allocateBitcoinCosignerGuaranteeCosts(args: {
  terms: readonly IBitcoinSecuritizationTerm[];
  fissions: readonly BitcoinFission[];
  locks?: readonly IBitcoinLockRecord[];
}): IBitcoinCosignerGuaranteeAllocation {
  const costByLiquidId = new Map<number, bigint>();
  const incompleteLiquidIds = new Set<number>();
  const locks = args.locks ?? [];
  const incompleteTerms = new Set<IBitcoinSecuritizationTerm>();
  const fissions = args.fissions.map(fission => {
    if (fission.origin !== 'repayment-reservation') return fission;
    const origin = getBitcoinFissionOrigin(fission, args.fissions);
    return new BitcoinFission({ ...fission, createdAtTick: origin?.reservation?.tick });
  });
  let unallocatedCost = 0n;
  for (const fission of fissions) {
    if (
      fission.origin !== 'repayment-reservation' &&
      (fission.ratchetNumber ?? 0) > 0 &&
      !fission.ratchets?.some(
        ratchet => ratchet.source === 'fission' && ratchet.ratchetNumber === fission.ratchetNumber,
      )
    ) {
      incompleteLiquidIds.add(fission.liquidId);
    }
    const directFee = fission.ratchets?.reduce((total, ratchet) => total + (ratchet.netSecurityFee ?? 0n), 0n) ?? 0n;
    if (directFee > 0n) costByLiquidId.set(fission.liquidId, (costByLiquidId.get(fission.liquidId) ?? 0n) + directFee);
  }
  const termsByLockId = new Map<number, IBitcoinSecuritizationTerm[]>();
  for (const term of args.terms) {
    const terms = termsByLockId.get(term.lockId) ?? [];
    terms.push(term);
    termsByLockId.set(term.lockId, terms);
  }

  for (const fission of fissions) {
    const terms = args.terms.filter(term => bitcoinFissionUsesTerm(fission, term, locks));
    const hasOpeningTerm = terms.some(
      term =>
        fission.createdAtTick !== undefined &&
        term.startTick <= fission.createdAtTick &&
        (term.endTick === undefined || fission.createdAtTick < term.endTick),
    );
    if (!hasOpeningTerm || !fission.hasCompleteRepaymentHistory) {
      incompleteLiquidIds.add(fission.liquidId);
      for (const term of terms) incompleteTerms.add(term);
    }
  }
  for (const terms of termsByLockId.values()) {
    const ordered = terms.toSorted((left, right) => left.termIndex - right.termIndex);
    if (ordered.every((term, index) => term.termIndex === index)) continue;
    for (const term of terms) incompleteTerms.add(term);
  }

  for (const term of args.terms) {
    const termFissions = fissions.filter(fission => bitcoinFissionUsesTerm(fission, term, locks));
    const hasMissingTicks = termFissions.some(
      fission => fission.createdAtTick == null || (fission.closedAtArgonBlock != null && fission.closedAtTick == null),
    );
    if (incompleteTerms.has(term) || hasMissingTicks) {
      for (const fission of termFissions) incompleteLiquidIds.add(fission.liquidId);
      unallocatedCost += term.addedNetSecurityFee;
      continue;
    }
    const result = allocateTerm(term, termFissions);
    for (const [liquidId, cost] of result.costByLiquidId) {
      costByLiquidId.set(liquidId, (costByLiquidId.get(liquidId) ?? 0n) + cost);
    }
    unallocatedCost += result.unallocatedCost;
  }

  return { costByLiquidId, incompleteLiquidIds, unallocatedCost };
}

function allocateTerm(
  term: IBitcoinSecuritizationTerm,
  fissions: readonly BitcoinFission[],
): Pick<IBitcoinCosignerGuaranteeAllocation, 'costByLiquidId' | 'unallocatedCost'> {
  const eventTicks = fissions.flatMap(fission => [
    fission.createdAtTick,
    fission.closedAtTick,
    fission.lastRatchetTick,
    ...(fission.ratchets ?? []).map(ratchet => ratchet.tick),
    ...(fission.repayments ?? []).map(repayment => repayment.tick),
    ...fission.repaymentReservations.map(value => value.tick),
  ]);
  const latestEventTick = Math.max(
    term.startTick,
    ...eventTicks.filter((tick): tick is number => {
      return tick != null && tick >= term.startTick && (term.endTick == null || tick <= term.endTick);
    }),
  );
  const observationTick = term.endTick ?? latestEventTick;
  const endTick = observationTick === term.startTick ? term.startTick + 1 : observationTick;
  const duration = endTick - term.startTick;
  if (term.securitizedSatoshis <= 0n) {
    return { costByLiquidId: new Map(), unallocatedCost: term.addedNetSecurityFee };
  }

  const overlapping = fissions.filter(fission => {
    const opensBeforeTermEnds = term.endTick == null || fission.createdAtTick! < term.endTick;
    return (
      opensBeforeTermEnds &&
      fission.createdAtTick! <= observationTick &&
      (fission.closedAtTick == null || fission.closedAtTick > term.startTick)
    );
  });
  const available: AvailableSatoshis[] = [{ amount: term.securitizedSatoshis, idleSince: term.startTick }];
  const active = new Map<number, ActiveSatoshis>();
  const weightByLiquidId = new Map<number, bigint>();
  const addWeight = (liquidId: number, amount: bigint, ticks: number) => {
    if (ticks <= 0 || amount <= 0n) return;
    weightByLiquidId.set(liquidId, (weightByLiquidId.get(liquidId) ?? 0n) + amount * BigInt(ticks));
  };
  const open = (fission: BitcoinFission, tick: number) => {
    const repayments = fission.repayments.toSorted(BitcoinFission.compareHistoryPosition);
    const repaid = repayments.reduce((sum, repayment) => sum + repayment.satoshis, 0n);
    let remaining = fission.initialSatoshis ?? fission.satoshis + repaid;
    remaining -= fission.repaymentReservations
      .filter(value => value.reservedFissionId !== fission.fissionId && value.tick <= tick)
      .reduce((sum, value) => sum + value.satoshis, 0n);
    for (const repayment of repayments) {
      if (repayment.tick <= tick) remaining -= repayment.satoshis;
    }
    const lots: AvailableSatoshis[] = [];
    // A Fission's Bitcoin can exceed the slice paid for by this Lock purchase.
    while (remaining > 0n && available.length > 0) {
      const source = available[0];
      const amount = source.amount < remaining ? source.amount : remaining;
      addWeight(fission.liquidId, amount, tick - source.idleSince);
      lots.push({ amount, idleSince: tick });
      source.amount -= amount;
      remaining -= amount;
      if (source.amount === 0n) available.shift();
    }
    active.set(fission.fissionId, { liquidId: fission.liquidId, startedAt: tick, lots });
  };
  const release = (fission: BitcoinFission, tick: number, amount?: bigint) => {
    const allocation = active.get(fission.fissionId);
    if (!allocation) return;
    let remaining = amount ?? allocation.lots.reduce((sum, lot) => sum + lot.amount, 0n);
    for (const lot of allocation.lots) {
      if (remaining === 0n) break;
      const returned = lot.amount < remaining ? lot.amount : remaining;
      addWeight(allocation.liquidId, returned, tick - allocation.startedAt);
      available.push({ amount: returned, idleSince: tick });
      lot.amount -= returned;
      remaining -= returned;
    }
    allocation.lots = allocation.lots.filter(lot => lot.amount > 0n);
    if (!allocation.lots.length) active.delete(fission.fissionId);
  };

  const activeAtStart = overlapping
    .filter(
      fission =>
        fission.createdAtTick! <= term.startTick &&
        (fission.closedAtTick == null || fission.closedAtTick > term.startTick),
    )
    .sort((left, right) => left.fissionId - right.fissionId);
  for (const fission of activeAtStart) open(fission, term.startTick);

  const repaymentSteps = overlapping.flatMap(fission => {
    const repayments = fission.repayments.toSorted(BitcoinFission.compareHistoryPosition);
    const repaid = repayments.reduce((sum, repayment) => sum + repayment.satoshis, 0n);
    let satoshisBefore = fission.initialSatoshis ?? fission.satoshis + repaid;

    return repayments.map(repayment => {
      const transferred = fission.repaymentReservations
        .filter(
          value =>
            value.reservedFissionId !== fission.fissionId &&
            BitcoinFission.compareHistoryPosition(value, repayment) < 0,
        )
        .reduce((sum, value) => sum + value.satoshis, 0n);
      const step = { fission, repayment, satoshisBefore: satoshisBefore - transferred };
      satoshisBefore -= repayment.satoshis;
      return step;
    });
  });

  const reservations = overlapping.flatMap(fission =>
    fission.repaymentReservations.filter(value => value.fissionId !== value.reservedFissionId),
  );
  const ticks = new Set<number>(
    reservations.filter(value => value.tick > term.startTick && value.tick <= observationTick).map(value => value.tick),
  );
  for (const fission of overlapping) {
    for (const repayment of fission.repayments ?? []) {
      if (repayment.tick > term.startTick && repayment.tick <= observationTick) ticks.add(repayment.tick);
    }
    if (fission.createdAtTick! > term.startTick && fission.createdAtTick! <= observationTick) {
      ticks.add(fission.createdAtTick!);
    }
    if (
      fission.closedAtTick != null &&
      fission.closedAtTick > term.startTick &&
      fission.closedAtTick <= observationTick
    ) {
      ticks.add(fission.closedAtTick);
    }
  }
  for (const tick of [...ticks].sort((left, right) => left - right)) {
    const changes = [
      ...reservations.filter(value => value.tick === tick).map(reservation => ({ reservation })),
      ...repaymentSteps.filter(value => value.repayment.tick === tick),
    ].sort((left, right) =>
      BitcoinFission.compareHistoryPosition(
        'reservation' in left ? left.reservation : left.repayment,
        'reservation' in right ? right.reservation : right.repayment,
      ),
    );
    for (const change of changes) {
      if ('repayment' in change) {
        const { fission, repayment, satoshisBefore } = change;
        const allocation = active.get(fission.fissionId);
        if (!allocation) continue;

        const allocated = allocation.lots.reduce((sum, lot) => sum + lot.amount, 0n);
        const returned = (allocated * repayment.satoshis) / satoshisBefore;
        release(fission, tick, returned);
        continue;
      }

      const { reservation } = change;
      const source = active.get(reservation.fissionId);
      const original = overlapping.find(value => value.fissionId === reservation.fissionId);
      if (!source || !original) continue;
      let backing = original.initialSatoshis ?? original.originalSatoshis;
      for (const prior of original.repaymentReservations) {
        if (prior.reservedFissionId === original.fissionId) continue;
        if (BitcoinFission.compareHistoryPosition(prior, reservation) >= 0) continue;
        backing -= prior.satoshis;
      }
      for (const repayment of original.repayments) {
        if (BitcoinFission.compareHistoryPosition(repayment, reservation) >= 0) continue;
        backing -= repayment.satoshis;
      }

      const allocated = source.lots.reduce((sum, lot) => sum + lot.amount, 0n);
      let remaining = (allocated * reservation.satoshis) / backing;
      const lots: AvailableSatoshis[] = [];
      for (const lot of source.lots) {
        const amount = lot.amount < remaining ? lot.amount : remaining;
        if (amount === 0n) continue;
        lots.push({ ...lot, amount });
        lot.amount -= amount;
        remaining -= amount;
      }
      source.lots = source.lots.filter(lot => lot.amount > 0n);
      active.set(reservation.reservedFissionId, { liquidId: source.liquidId, startedAt: source.startedAt, lots });
    }
    for (const fission of overlapping
      .filter(candidate => candidate.closedAtTick === tick)
      .sort((left, right) => left.fissionId - right.fissionId)) {
      release(fission, tick);
    }
    for (const fission of overlapping
      .filter(candidate => candidate.createdAtTick === tick && candidate.origin !== 'repayment-reservation')
      .sort((left, right) => left.fissionId - right.fissionId)) {
      open(fission, tick);
    }
  }
  for (const fission of overlapping) release(fission, endTick);

  const denominator = term.securitizedSatoshis * BigInt(duration);
  const assignedWeight = [...weightByLiquidId.values()].reduce((total, weight) => total + weight, 0n);
  const allocatedCost = (term.addedNetSecurityFee * assignedWeight) / denominator;
  const shares = [...weightByLiquidId].map(([liquidId, weight]) => ({
    liquidId,
    cost: (term.addedNetSecurityFee * weight) / denominator,
    remainder: (term.addedNetSecurityFee * weight) % denominator,
  }));
  let remainder = allocatedCost - shares.reduce((total, share) => total + share.cost, 0n);
  shares.sort((left, right) => {
    if (left.remainder === right.remainder) return left.liquidId - right.liquidId;
    return left.remainder > right.remainder ? -1 : 1;
  });
  for (const share of shares) {
    if (remainder === 0n) break;
    share.cost += 1n;
    remainder -= 1n;
  }

  return {
    costByLiquidId: new Map(shares.map(share => [share.liquidId, share.cost])),
    unallocatedCost: term.addedNetSecurityFee - allocatedCost,
  };
}

export function bitcoinFissionUsesTerm(
  fission: BitcoinFission,
  term: IBitcoinSecuritizationTerm,
  locks: readonly IBitcoinLockRecord[],
): boolean {
  let position: BlockPosition = { blockNumber: term.startBlockNumber, extrinsicIndex: term.startExtrinsicIndex };
  const created = {
    blockNumber: fission.createdAtArgonBlock ?? term.startBlockNumber,
    extrinsicIndex: fission.createdExtrinsicIndex,
  };
  if (compareBlockPosition(created, position) > 0) position = created;
  return bitcoinLockAt(fission.lockId, position, locks) === bitcoinGuaranteeLockAt(term, position, locks);
}
