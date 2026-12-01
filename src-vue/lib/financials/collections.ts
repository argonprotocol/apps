import {
  calculatePerformanceReturn,
  NetworkConfig,
  type CollectCategory,
  type IPerformanceReturnInput,
  type MiningFrames,
} from '@argonprotocol/apps-core';
import type {
  IFinancialCollectionReturn,
  IFinancialReturnCheckpoint,
  IFinancialInvestmentPosition,
  IFinancialPosition,
} from '../../interfaces/IFinancialPosition.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';

/** Positive payments for one source, in canonical event order. */
export function collectionCutoffs(
  collections: readonly IAccountCollectionRecord[],
  account: string,
  categories: readonly CollectCategory[],
): IAccountCollectionRecord[] {
  return collections
    .filter(
      collection => collection.account === account && categories.some(category => collection.amounts[category] > 0n),
    )
    .sort(compareReturnLocations);
}

/** Reconstruct the two newest cutoffs, looking farther back only when both APYs are incomplete. */
export function recentReturnCheckpoints<Fact, Checkpoint extends IFinancialReturnCheckpoint>(
  ordered: readonly Fact[],
  calculate: (fact: Fact) => Checkpoint,
): Checkpoint[] {
  const checkpoints = ordered.slice(-2).map(calculate);
  if (checkpoints.some(hasCompleteReturnApy)) return checkpoints;

  for (let index = ordered.length - 3; index >= 0; index -= 1) {
    const checkpoint = calculate(ordered[index]);
    if (hasCompleteReturnApy(checkpoint)) return [checkpoint, ...checkpoints];
  }

  return checkpoints;
}

export function collectionFrame(
  collection: Pick<IAccountCollectionRecord, 'blockNumber' | 'frameId'>,
  frames: MiningFrames['frames'],
): number | undefined {
  if (collection.frameId != null) return collection.frameId;
  const frame = frames.findLast(
    frame => frame.firstBlockNumber !== null && frame.firstBlockNumber <= collection.blockNumber,
  );
  if (!frame) return;
  if (frame.firstBlockNumber === collection.blockNumber) return frame.frameId;
  const next = frames.find(next => next.frameId === frame.frameId + 1);
  if (next?.firstBlockNumber == null) return;
  if (collection.blockNumber < next.firstBlockNumber) return frame.frameId;
}

/** Each investment retains its source calculation and its own fixed capital-time weight. */
export function calculateRecognizedPerformance(
  snapshots: readonly IFinancialReturnCheckpoint[],
  positionIds?: ReadonlySet<string>,
  uncollectedInvestments: readonly IPerformanceReturnInput[] = [],
) {
  const groups = groupReturnCheckpoints(snapshots);

  const investments: IPerformanceReturnInput[] = uncollectedInvestments.filter(
    investment => investment.termDays !== null && investment.dailyReturns !== null,
  );
  let isStale = false;
  let isPartial = investments.length !== uncollectedInvestments.length;
  for (const history of groups) {
    const latest = history.at(-1)!;
    const lastComplete = history.findLast(hasCompleteReturnApy);
    if (!lastComplete?.investments) {
      isPartial = true;
      continue;
    }
    if (lastComplete !== latest) isStale = true;

    for (const investment of lastComplete.investments) {
      if (positionIds && !positionIds.has(investment.positionId)) continue;
      investments.push(investment);
    }
  }
  if (!investments.length) return;

  const performance = calculatePerformanceReturn(investments, {
    dayMillis: NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis,
  });
  return { ...performance, isStale, isPartial };
}

export function hasCompleteReturnApy(snapshot: IFinancialReturnCheckpoint): boolean {
  return (
    snapshot.investments?.every(investment => investment.termDays !== null && investment.dailyReturns !== null) ?? false
  );
}

export function collectionKey(collection: IAccountCollectionRecord): string {
  return `${collection.account}:${collection.blockHash}:${collection.extrinsicIndex}:${collection.collectionIndex}`;
}

export function isBeforeCollection(
  location: Pick<IAccountCollectionRecord, 'blockNumber'> &
    Partial<Pick<IAccountCollectionRecord, 'extrinsicIndex' | 'collectionIndex' | 'eventIndex'>>,
  collection: Pick<IAccountCollectionRecord, 'blockNumber'> &
    Partial<Pick<IAccountCollectionRecord, 'extrinsicIndex' | 'eventIndex' | 'collectionIndex'>>,
): boolean {
  if (location.blockNumber !== collection.blockNumber) return location.blockNumber < collection.blockNumber;
  if (location.eventIndex != null && collection.eventIndex != null) return location.eventIndex <= collection.eventIndex;
  if (collection.extrinsicIndex === undefined) return true;
  if (location.extrinsicIndex === undefined) return false;
  if (location.extrinsicIndex !== collection.extrinsicIndex) return location.extrinsicIndex < collection.extrinsicIndex;
  return (
    location.collectionIndex === undefined ||
    collection.collectionIndex === undefined ||
    location.collectionIndex <= collection.collectionIndex
  );
}

export function returnCheckpointLocation(checkpoint: IFinancialReturnCheckpoint) {
  if ('collection' in checkpoint) return checkpoint.collection;
  return checkpoint.action;
}

export function returnCheckpointKey(checkpoint: IFinancialReturnCheckpoint): string {
  const location = returnCheckpointLocation(checkpoint);
  const source = 'collection' in checkpoint ? checkpoint.collection.collectionIndex : 'action';
  return `${returnCheckpointGroupKey(checkpoint)}:${location.blockNumber}:${location.extrinsicIndex ?? 'end'}:${source}`;
}

export function compareReturnCheckpoints(left: IFinancialReturnCheckpoint, right: IFinancialReturnCheckpoint): number {
  return compareReturnLocations(returnCheckpointLocation(left), returnCheckpointLocation(right));
}

export function returnCheckpointGroupKey(checkpoint: IFinancialReturnCheckpoint): string {
  return `${returnCheckpointLocation(checkpoint).account}:${checkpoint.categories.join(',')}:${checkpoint.positionId ?? ''}`;
}

export function compareReturnLocations(
  a: Pick<IAccountCollectionRecord, 'blockNumber'> &
    Partial<Pick<IAccountCollectionRecord, 'extrinsicIndex' | 'collectionIndex'>>,
  b: Pick<IAccountCollectionRecord, 'blockNumber'> &
    Partial<Pick<IAccountCollectionRecord, 'extrinsicIndex' | 'collectionIndex'>>,
): number {
  return (
    a.blockNumber - b.blockNumber ||
    (a.extrinsicIndex ?? Number.MAX_SAFE_INTEGER) - (b.extrinsicIndex ?? Number.MAX_SAFE_INTEGER) ||
    (a.collectionIndex ?? Number.MAX_SAFE_INTEGER) - (b.collectionIndex ?? Number.MAX_SAFE_INTEGER)
  );
}

function groupReturnCheckpoints<Checkpoint extends IFinancialReturnCheckpoint>(
  snapshots: readonly Checkpoint[],
): Checkpoint[][] {
  const groups = new Map<string, Checkpoint[]>();
  for (const snapshot of snapshots) {
    const key = returnCheckpointGroupKey(snapshot);
    const history = groups.get(key) ?? [];
    history.push(snapshot);
    groups.set(key, history);
  }
  return [...groups.values()].map(history => history.sort(compareReturnCheckpoints));
}

export function positionCollectCategories(position: IFinancialPosition): readonly CollectCategory[] {
  switch (position.kind) {
    case 'bond':
      return [position.nativeAsset === 'ARGN' ? 'bondEarnings' : 'stakeEarnings'];
    case 'bitcoin-liquid':
      return ['bitcoinEarnings'];
    case 'mining-cohort':
      return ['miningEarnings', 'miningMints', 'miningMicronots'];
    case 'vault':
      return ['vaultEarnings'];
    case 'stabilizer-buy':
      return ['stabilizerBuyEarnings', 'liquidRepaymentEarnings'];
    default:
      return [];
  }
}

/** A category checkpoint covers a position only when its owner/position identity matches. */
export function hasReturnRecognition(
  position: IFinancialInvestmentPosition,
  snapshots: readonly IFinancialReturnCheckpoint[],
): boolean {
  const categories = positionCollectCategories(position);
  return snapshots.some(snapshot => {
    if (!snapshot.categories.some(category => categories.includes(category))) return false;
    if (snapshot.positionId !== undefined) return snapshot.positionId === position.id;
    if (position.kind === 'bond') {
      const account = position.bondLot ? position.bondLot.owner : position.history.accountId;
      const location = 'collection' in snapshot ? snapshot.collection : snapshot.action;
      return location.account === account;
    }
    return true;
  });
}
