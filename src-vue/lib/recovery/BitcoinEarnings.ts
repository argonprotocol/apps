import {
  FIXED_U128_ONE,
  TreasuryBonds,
  type BitcoinFission,
  type BlockWatch,
  type MiningFrames,
  type IBitcoinFissionRatchet,
} from '@argonprotocol/apps-core';
import { compareCollectionLocations, type IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import { readHistoricalIndexedEarnings } from './TreasuryPositions.ts';
import { getBitcoinFissionOrigin } from '../BitcoinLiquid.ts';

type BitcoinEarningInterval = { indexDelta: bigint; quantities: ReadonlyMap<number, bigint> };
type EarningsIndexes = NonNullable<Awaited<ReturnType<typeof readHistoricalIndexedEarnings>>>['indexes'];

/** Match collected account cash to the Liquid quantities that earned it, keeping prior assignments fixed. */
export async function readBitcoinEarningsBreakdown(request: {
  receipt: IAccountCollectionRecord;
  collections: readonly IAccountCollectionRecord[];
  fissions: readonly BitcoinFission[];
  blockWatch: BlockWatch;
  miningFrames: MiningFrames;
  indexesByFrame: Map<number, bigint>;
}): Promise<Record<number, bigint> | undefined> {
  const { receipt, collections, blockWatch, miningFrames } = request;
  const api = await blockWatch.getApi(receipt);
  const native = await readHistoricalIndexedEarnings(api, receipt.account);
  if (!native) return;

  const throughFrame = receipt.frameId ?? (native.indexes.lastProcessedFrame ?? native.indexes.startFrame) + 1;
  if (miningFrames.currentFrameId < throughFrame) return;

  const priorCollections: IAccountCollectionRecord[] = [];
  let collectedThroughBlock = 0n;
  let withheldThroughBlock = 0n;
  for (const collection of collections) {
    if (collection.account !== receipt.account) continue;
    if (collection.blockNumber > receipt.blockNumber) continue;
    collectedThroughBlock += collection.amounts.bitcoinEarnings;
    withheldThroughBlock += collection.withheld?.bitcoinEarnings ?? 0n;

    if (compareCollectionLocations(collection, receipt) >= 0) continue;

    const gross = collection.amounts.bitcoinEarnings + (collection.withheld?.bitcoinEarnings ?? 0n);
    if (gross > 0n && !collection.bitcoinEarningsByLiquid) return;
    priorCollections.push(collection);
  }
  if (collectedThroughBlock !== native.collected.bitcoinEarnings) return;
  if (withheldThroughBlock !== (native.withheld?.bitcoinEarnings ?? 0n)) return;

  const intervals = await readBitcoinEarningIntervals({ ...request, indexes: native.indexes });
  if (!intervals) return;

  let reconstructedEarnings = 0n;
  for (const interval of intervals) {
    const quantity = [...interval.quantities.values()].reduce((sum, value) => sum + value, 0n);
    reconstructedEarnings += interval.indexDelta * quantity;
  }
  // Include fractional carry so missing closed Liquids cannot donate their share to loaded ones.
  const nativeEarnings =
    native.amounts.bitcoinEarnings * FIXED_U128_ONE +
    native.earningPositions.bitcoinLiquidity.checkpoint.microgonRemainder;
  if (reconstructedEarnings !== nativeEarnings) return;

  let consumed = 0n;
  const consumedByLiquid = new Map<number, bigint>();
  for (const collection of priorCollections.sort(compareCollectionLocations)) {
    const withheld = collection.withheld?.bitcoinEarnings ?? 0n;
    const gross = collection.amounts.bitcoinEarnings + withheld;
    consumed += gross;
    let allocation = new Map(
      Object.entries(collection.bitcoinEarningsByLiquid ?? {}).map(([id, amount]) => [Number(id), amount]),
    );
    if (withheld > 0n) {
      const grossWeights = bitcoinEarningWeights(intervals, consumed);
      for (const [id, amount] of consumedByLiquid) {
        const weight = (grossWeights.get(id) ?? 0n) - amount * FIXED_U128_ONE;
        grossWeights.set(id, weight > 0n ? weight : 0n);
      }
      allocation = TreasuryBonds.allocateIndexedEarnings(gross, grossWeights);
    }
    for (const [id, amount] of allocation) consumedByLiquid.set(id, (consumedByLiquid.get(id) ?? 0n) + amount);
  }

  const gross = receipt.amounts.bitcoinEarnings + (receipt.withheld?.bitcoinEarnings ?? 0n);
  const weights = bitcoinEarningWeights(intervals, consumed + gross);
  for (const [id, amount] of consumedByLiquid) {
    weights.set(id, (weights.get(id) ?? 0n) - amount * FIXED_U128_ONE);
  }
  for (const [id, weight] of weights) weights.set(id, weight > 0n ? weight : 0n);
  if (![...weights.values()].some(weight => weight > 0n)) return;

  const grossAllocation = TreasuryBonds.allocateIndexedEarnings(gross, weights);
  const allocation = TreasuryBonds.allocateIndexedEarnings(receipt.amounts.bitcoinEarnings, grossAllocation);
  // A zero cash entry still identifies the Liquid whose earnings were withheld.
  return Object.fromEntries([...allocation].filter(([id]) => (grossAllocation.get(id) ?? 0n) > 0n));
}

async function readBitcoinEarningIntervals({
  receipt,
  fissions,
  blockWatch,
  miningFrames,
  indexesByFrame,
  indexes,
}: Omit<Parameters<typeof readBitcoinEarningsBreakdown>[0], 'collections'> & { indexes: EarningsIndexes }): Promise<
  BitcoinEarningInterval[] | undefined
> {
  const earningFrame = async (blockNumber: number, tick?: number): Promise<number | undefined> => {
    const frame = miningFrames.getForTick(tick ?? (await blockWatch.getHeader(blockNumber)).tick);
    if (frame === undefined) return;
    if (!miningFrames.framesById[frame]) return;
    if (frame < miningFrames.currentFrameId && !miningFrames.framesById[frame + 1]) return;
    if (frame < indexes.startFrame) return indexes.startFrame;
    if (frame === indexes.startFrame) {
      const sourceApi = await blockWatch.getApi(await blockWatch.getHeader(blockNumber));
      const indexes = await sourceApi.query.treasuryPositions.earningsIndexes();
      // The upgrade seeds all existing quantities, including changes earlier in this same frame.
      if (!indexes) return frame;
    }
    return frame + 1;
  };

  const changes = new Map<number, Map<number, bigint>>();
  for (const fission of fissions) {
    if (fission.ownerAccount !== receipt.account) continue;
    if (!fission.hasCompleteRepaymentHistory) return;
    const origin = getBitcoinFissionOrigin(fission, fissions);
    if (!origin) return;
    const transfers = fission.repaymentReservations.filter(
      reservation => reservation.reservedFissionId !== fission.fissionId,
    );
    if (origin.reservation) transfers.push(origin.reservation);
    const history = [...fission.ratchets, ...fission.repayments, ...transfers];
    const ratchetEventIndexes = new Map<IBitcoinFissionRatchet, number>();
    for (const ratchet of fission.ratchets) {
      if (ratchet.eventIndex !== undefined) continue;
      const hasRepayment = fission.repayments.some(repayment => repayment.blockNumber === ratchet.blockNumber);
      const hasTransfer = transfers.some(transfer => transfer.blockNumber === ratchet.blockNumber);
      if (!hasRepayment && !hasTransfer) continue;

      const events = await blockWatch.getEvents(await blockWatch.getHeader(ratchet.blockNumber));
      const eventIndex = events.findIndex(({ event }) => {
        if (event.section !== 'bitcoinFissions') return false;
        if (!('fissionId' in event.data) || event.data.fissionId !== fission.fissionId) return false;
        if (event.method === 'FissionCreated') return ratchet.ratchetNumber === 0;
        if (event.method === 'FissionRatcheted') return event.data.ratchetNumber === ratchet.ratchetNumber;
        return false;
      });
      if (eventIndex < 0) return;
      ratchetEventIndexes.set(ratchet, eventIndex);
    }
    history.sort((left, right) => {
      const blockOrder = left.blockNumber - right.blockNumber;
      if (blockOrder) return blockOrder;
      const leftIndex = left.eventIndex ?? ('amountMinted' in left ? ratchetEventIndexes.get(left) : undefined);
      const rightIndex = right.eventIndex ?? ('amountMinted' in right ? ratchetEventIndexes.get(right) : undefined);
      if (leftIndex !== undefined && rightIndex !== undefined) return leftIndex - rightIndex;
      const extrinsicOrder = (left.extrinsicIndex ?? -1) - (right.extrinsicIndex ?? -1);
      if (extrinsicOrder) return extrinsicOrder;
      if ('amountMinted' in left && 'amountMinted' in right) {
        return left.sourceRatchetIndex - right.sourceRatchetIndex;
      }
      return 0;
    });
    let quantity = 0n;
    for (const event of history) {
      if (event.blockNumber > receipt.blockNumber) break;
      let next: bigint;
      if ('reservedFissionId' in event) {
        if (event.reservedFissionId === fission.fissionId) {
          next = quantity + event.liquidityPromised;
        } else {
          next = quantity - event.liquidityPromised;
        }
      } else if ('liquidityRepaid' in event) {
        next = quantity - event.liquidityRepaid;
      } else {
        if (event.liquidityPromised !== undefined) {
          next = event.liquidityPromised;
        } else if (event.source === 'lock' && event.sourceRatchetIndex === 0) {
          // Older Lock creation history records its first mint without a promised total.
          next = event.amountMinted;
        } else {
          return;
        }
      }
      if (next < 0n) return;
      const effective = await earningFrame(event.blockNumber, event.tick);
      if (effective === undefined) return;
      const byLiquid = changes.get(effective) ?? new Map<number, bigint>();
      byLiquid.set(fission.liquidId, (byLiquid.get(fission.liquidId) ?? 0n) + next - quantity);
      changes.set(effective, byLiquid);
      quantity = next;
    }
    if (fission.closedAtArgonBlock !== undefined && fission.closedAtArgonBlock <= receipt.blockNumber) {
      const effective = await earningFrame(fission.closedAtArgonBlock, fission.closedAtTick);
      if (effective === undefined) return;
      const byLiquid = changes.get(effective) ?? new Map<number, bigint>();
      byLiquid.set(fission.liquidId, (byLiquid.get(fission.liquidId) ?? 0n) - quantity);
      changes.set(effective, byLiquid);
    }
  }

  const intervals: BitcoinEarningInterval[] = [];
  const quantities = new Map<number, bigint>();
  let index = 0n;
  for (const [frame, deltas] of [...changes].sort(([left], [right]) => left - right)) {
    if (indexes.lastProcessedFrame === null || frame > indexes.lastProcessedFrame + 1) break;
    let boundary = 0n;
    if (frame > indexes.startFrame) {
      const cached = indexesByFrame.get(frame);
      if (cached !== undefined) boundary = cached;
      else {
        const { api: frameApi } = await miningFrames.getFrameStart(frame);
        const indexes = await frameApi.query.treasuryPositions.earningsIndexes();
        if (!indexes || (indexes.lastProcessedFrame !== null && indexes.lastProcessedFrame > frame - 1)) return;
        boundary = indexes.values.bitcoinLiquidity;
        indexesByFrame.set(frame, boundary);
      }
    }
    if (boundary < index) return;
    intervals.push({ indexDelta: boundary - index, quantities: new Map(quantities) });
    for (const [liquid, delta] of deltas) quantities.set(liquid, (quantities.get(liquid) ?? 0n) + delta);
    if ([...quantities.values()].some(value => value < 0n)) return;
    index = boundary;
  }
  intervals.push({ indexDelta: indexes.values.bitcoinLiquidity - index, quantities });
  return intervals;
}

/** Native carry is account-wide. Whole-microgon attribution uses largest remainder, then Liquid ID. */
function bitcoinEarningWeights(intervals: readonly BitcoinEarningInterval[], collected: bigint): Map<number, bigint> {
  const weights = new Map<number, bigint>();
  let remaining = collected * FIXED_U128_ONE;
  for (const { indexDelta, quantities } of intervals) {
    const totalQuantity = [...quantities.values()].reduce((sum, quantity) => sum + quantity, 0n);
    if (totalQuantity === 0n) continue;
    const earned = totalQuantity * indexDelta;
    const used = remaining < earned ? remaining : earned;
    for (const [liquid, quantity] of quantities) {
      weights.set(liquid, (weights.get(liquid) ?? 0n) + (used * quantity) / totalQuantity);
    }
    remaining -= used;
    if (remaining === 0n) break;
  }
  if (remaining > 0n) throw new Error('Collected Bitcoin earnings exceed the reconstructed earning history.');
  return weights;
}
