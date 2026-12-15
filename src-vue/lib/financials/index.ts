import {
  calculatePerformanceReturn,
  NetworkConfig,
  type CollectCategory,
  type IPerformanceReturnInput,
} from '@argonprotocol/apps-core';
import {
  financialGroups,
  type FinancialGroup,
  type IFinancialAggregate,
  type IFinancialGroupSnapshot,
  type IFinancialGroupSummary,
  type IFinancialInvestmentPosition,
  type IFinancialObservation,
  type IFinancialObservedGroupSnapshot,
  type IFinancialPosition,
  type IFinancialRefreshToken,
  type IFinancialReturnSummary,
  type IFinancialReturnSnapshot,
  type IFinancialScope,
  type IFinancialReturnCheckpoint,
} from '../../interfaces/IFinancialPosition.ts';
import {
  calculateRecognizedPerformance,
  hasReturnRecognition,
  returnCheckpointKey,
  returnCheckpointGroupKey,
  compareReturnCheckpoints,
  hasCompleteReturnApy,
} from './collections.ts';

type FinancialReturnContext = Pick<
  IFinancialGroupSnapshot,
  'positions' | 'observation' | 'retainedReturns' | 'returnCheckpoints'
>;

export class FinancialPositionBook {
  public revision = 0;

  private scopeKey = '';
  private readonly refreshGenerations = new Map<FinancialGroup, number>();
  private readonly groupSnapshots = new Map<FinancialGroup, IFinancialGroupSnapshot>();

  constructor() {
    this.resetSnapshots();
  }

  public get snapshots(): IFinancialGroupSnapshot[] {
    return [...this.groupSnapshots.values()];
  }

  public setScope(scope: IFinancialScope): void {
    const scopeKey = [...scope.ownedAccounts].sort().join(',');
    if (scopeKey === this.scopeKey) return;

    this.scopeKey = scopeKey;
    this.refreshGenerations.clear();
    this.resetSnapshots();
    this.revision += 1;
  }

  public beginRefresh(group: FinancialGroup): IFinancialRefreshToken {
    if (!this.scopeKey) {
      throw new Error('Financial position scope must be set before refreshing a group');
    }

    const generation = (this.refreshGenerations.get(group) ?? 0) + 1;
    this.refreshGenerations.set(group, generation);

    const snapshot = this.groupSnapshots.get(group);
    if (!snapshot || snapshot.state === 'error') {
      this.groupSnapshots.set(group, { group, state: 'loading', positions: [] });
      this.revision += 1;
    }

    return { group, generation, scopeKey: this.scopeKey };
  }

  public publish(
    refresh: IFinancialRefreshToken,
    positions: readonly IFinancialPosition[],
    observation: IFinancialObservation,
    requiredObservation?: IFinancialObservation,
  ): boolean {
    return this.commit([{ refresh, positions, observation, requiredObservation }]);
  }

  public commit(
    updates: readonly {
      refresh: IFinancialRefreshToken;
      positions: readonly IFinancialPosition[];
      observation: IFinancialObservation;
      requiredObservation?: IFinancialObservation;
      returnCheckpoints?: readonly IFinancialReturnCheckpoint[];
    }[],
  ): boolean {
    if (updates.length === 0 || updates.some(({ refresh }) => !this.isCurrent(refresh))) return false;

    const incompleteUpdate = updates.find(
      ({ observation, requiredObservation }) =>
        requiredObservation && !doesObservationCover(observation, requiredObservation),
    );
    if (incompleteUpdate) {
      const blockNumber = incompleteUpdate.requiredObservation?.blockNumber ?? 'unknown';
      this.fail(
        updates.map(({ refresh }) => refresh),
        `Waiting for ${incompleteUpdate.refresh.group} state at block ${blockNumber}`,
      );
      return false;
    }

    const nextSnapshots = new Map(this.groupSnapshots);
    for (const { refresh, positions, observation, returnCheckpoints } of updates) {
      const nextSnapshot: IFinancialObservedGroupSnapshot = {
        group: refresh.group,
        state: 'ready',
        positions: Object.freeze([...positions]),
        observation,
      };
      const previous = this.groupSnapshots.get(refresh.group);
      if (returnCheckpoints !== undefined) {
        nextSnapshot.returnCheckpoints = preserveReturnCheckpoints(returnCheckpoints, previous?.returnCheckpoints);
      }
      if (previous?.state === 'ready' || previous?.state === 'stale') {
        const previousReturns = new Map(
          previous.positions
            .filter(isReturnPosition)
            .map(position => [position.id, { position, observation: previous.observation }]),
        );
        for (const retained of previous.retainedReturns ?? []) previousReturns.set(retained.position.id, retained);

        const retainedReturns: IFinancialReturnSnapshot[] = [];
        for (const position of positions.filter(isReturnPosition)) {
          const previousReturn = previousReturns.get(position.id);
          if (previousReturn?.position.kind !== position.kind) continue;

          let current: IFinancialReturnSummary | undefined;
          let currentIsAvailable: boolean;
          if (position.kind === 'bond' || nextSnapshot.returnCheckpoints?.length) {
            current = calculatePositionReturn([position], nextSnapshot);
            currentIsAvailable = current.availability === 'available';
          } else {
            currentIsAvailable = selectReturnInputs([position], nextSnapshot).eligibleInvestments.size === 1;
          }

          if (currentIsAvailable) {
            if (position.kind !== 'bond' || position.lifecycle === 'completed') continue;
            if (current?.apy !== undefined || !previousReturn.position.dailyReturns) continue;
          }

          const prior = calculatePositionReturn([previousReturn.position], previous);
          if (prior.availability !== 'available') continue;
          if (currentIsAvailable) {
            retainedReturns.push({
              position: {
                ...position,
                dailyReturns: previousReturn.position.dailyReturns,
                dailyReturnPeriodDays: previousReturn.position.dailyReturnPeriodDays,
              },
              observation,
            });
            continue;
          }

          retainedReturns.push(previousReturn);
        }
        if (retainedReturns.length) nextSnapshot.retainedReturns = Object.freeze(retainedReturns);
      }
      nextSnapshots.set(refresh.group, nextSnapshot);
    }
    validatePositionOwnership(nextSnapshots.values());

    this.groupSnapshots.clear();
    for (const [group, snapshot] of nextSnapshots) this.groupSnapshots.set(group, snapshot);
    this.revision += 1;
    return true;
  }

  public fail(refreshes: IFinancialRefreshToken | readonly IFinancialRefreshToken[], message: string): boolean {
    const refreshList = Array.isArray(refreshes) ? refreshes : [refreshes];
    const currentRefreshes = refreshList.filter(refresh => this.isCurrent(refresh));
    if (currentRefreshes.length !== refreshList.length) return false;

    let didChange = false;
    for (const refresh of currentRefreshes) {
      const snapshot = this.groupSnapshots.get(refresh.group);
      if ((snapshot?.state === 'error' || snapshot?.state === 'stale') && snapshot.message === message) continue;

      if (snapshot && (snapshot.state === 'ready' || snapshot.state === 'stale')) {
        this.groupSnapshots.set(refresh.group, { ...snapshot, state: 'stale', message });
      } else {
        this.groupSnapshots.set(refresh.group, { group: refresh.group, state: 'error', positions: [], message });
      }
      didChange = true;
    }
    if (didChange) this.revision += 1;
    return didChange;
  }

  private isCurrent(refresh: IFinancialRefreshToken): boolean {
    return refresh.scopeKey === this.scopeKey && refresh.generation === this.refreshGenerations.get(refresh.group);
  }

  private resetSnapshots(): void {
    this.groupSnapshots.clear();
    for (const group of financialGroups) {
      this.groupSnapshots.set(group, { group, state: 'loading', positions: [] });
    }
  }
}

/** Preserve complete inputs at the same checkpoint, or the last complete cutoff while a newer one is incomplete. */
function preserveReturnCheckpoints(
  current: readonly IFinancialReturnCheckpoint[],
  previous: readonly IFinancialReturnCheckpoint[] = [],
): readonly IFinancialReturnCheckpoint[] {
  const priorByCheckpoint = new Map(previous.map(snapshot => [returnCheckpointKey(snapshot), snapshot]));
  const next = current.map(snapshot => {
    if (hasCompleteReturnApy(snapshot)) return snapshot;
    const prior = priorByCheckpoint.get(returnCheckpointKey(snapshot));
    if (prior && hasCompleteReturnApy(prior)) return { ...snapshot, investments: prior.investments };
    return snapshot;
  });

  const presentGroups = new Set(next.map(returnCheckpointGroupKey));
  for (const group of presentGroups) {
    const prior = previous
      .filter(snapshot => returnCheckpointGroupKey(snapshot) === group && hasCompleteReturnApy(snapshot))
      .sort(compareReturnCheckpoints)
      .at(-1);
    if (!prior) continue;
    const complete = next
      .filter(snapshot => returnCheckpointGroupKey(snapshot) === group && hasCompleteReturnApy(snapshot))
      .sort(compareReturnCheckpoints)
      .at(-1);
    if (complete && compareReturnCheckpoints(complete, prior) >= 0) continue;
    next.push(prior);
  }
  return Object.freeze(next);
}

function validatePositionOwnership(snapshots: Iterable<IFinancialGroupSnapshot>): void {
  const positionIds = new Map<string, FinancialGroup>();
  for (const snapshot of snapshots) {
    for (const position of snapshot.positions) {
      if (position.group !== snapshot.group) {
        throw new Error(`Cannot publish ${position.group} position ${position.id} into ${snapshot.group}`);
      }
      const conflictingGroup = positionIds.get(position.id);
      if (conflictingGroup) {
        throw new Error(`Financial position id ${position.id} is already used by ${conflictingGroup}`);
      }
      positionIds.set(position.id, snapshot.group);
    }
  }
}

export function reduceFinancialPositions(snapshots: readonly IFinancialGroupSnapshot[]): IFinancialAggregate {
  const snapshotsByGroup = new Map(snapshots.map(snapshot => [snapshot.group, snapshot]));
  const groups: IFinancialGroupSummary[] = [];
  const accountPositions: IFinancialPosition[] = [];

  let grossAssets = 0n;
  let grossLiabilities = 0n;
  let usableGroupCount = 0;
  let hasUnavailableValue = false;

  for (const group of financialGroups) {
    const snapshot = snapshotsByGroup.get(group) ?? { group, state: 'loading', positions: [] };
    const isUsable = snapshot.state === 'ready' || (snapshot.state === 'stale' && snapshot.positions.length > 0);
    const groupPositions = isUsable ? snapshot.positions : [];

    let groupAssets = 0n;
    let groupLiabilities = 0n;

    if (isUsable) {
      usableGroupCount += 1;
      for (const position of groupPositions) {
        if (position.currentValueIsComplete === false) hasUnavailableValue = true;
        if (position.currentValue === undefined) {
          hasUnavailableValue = true;
          continue;
        }
        // Unknown wallet basis is a return-only marker; its value is already in
        // the residual wallet-balance position.
        if (position.lifecycle === 'unavailable' && position.kind !== 'wallet-holding') {
          hasUnavailableValue = true;
          continue;
        }

        if (position.currentValue >= 0n) {
          groupAssets += position.currentValue;
          grossAssets += position.currentValue;
        } else {
          groupLiabilities -= position.currentValue;
          grossLiabilities -= position.currentValue;
        }
      }
    }

    // Mining RTD describes mining terms. Pending bids have not started, and
    // ARGNOT custody lots are tracked separately without repeatedly adding
    // internal collateral transitions to the term-return denominator.
    const retainedReturns = snapshot.retainedReturns ?? [];
    let returnPositions = groupPositions;
    if (group === 'mining') returnPositions = returnPositions.filter(position => position.kind === 'mining-cohort');
    accountPositions.push(...selectReturnPositions(returnPositions, snapshot));
    const returnSummary = calculatePositionReturn(returnPositions, snapshot);
    groups.push({
      group,
      state: snapshot.state,
      isStale: snapshot.state === 'stale',
      positions: groupPositions,
      currentValue: groupAssets - groupLiabilities,
      grossAssets: groupAssets,
      grossLiabilities: groupLiabilities,
      observation: snapshot.observation,
      message:
        snapshot.message ??
        (returnSummary.isStale
          ? 'Updating returns; showing the last complete calculation for affected positions.'
          : undefined),
      returnSummary,
      retainedReturns,
      returnCheckpoints: snapshot.returnCheckpoints,
    });
  }

  const isStale = groups.some(group => group.isStale);
  let readiness: IFinancialAggregate['readiness'];
  if (usableGroupCount === 0) {
    if (isStale) {
      readiness = 'partial';
    } else {
      readiness = groups.some(group => group.state === 'loading') ? 'loading' : 'error';
    }
  } else {
    const hasUnavailableGroup = groups.some(group => group.state !== 'ready');
    readiness = hasUnavailableGroup || hasUnavailableValue ? 'partial' : 'ready';
  }

  const accountReturnContext: FinancialReturnContext = { positions: accountPositions };
  if (snapshots.some(snapshot => snapshot.returnCheckpoints !== undefined)) {
    accountReturnContext.returnCheckpoints = snapshots.flatMap(snapshot => snapshot.returnCheckpoints ?? []);
  }
  const accountReturn = calculatePositionReturn(accountPositions, accountReturnContext);
  const hasStaleReturn = groups.some(group => group.returnSummary.isStale);
  const hasIncompleteCollectionReturn = groups.some(
    group =>
      group.returnCheckpoints !== undefined &&
      group.returnSummary.investmentPositionCount > 0 &&
      group.returnSummary.apy === undefined,
  );
  const hasUnavailableReturnGroup = groups.some(group => {
    if (group.group === 'liquid' || group.group === 'ethereum' || group.group === 'base') return false;
    return group.state !== 'ready';
  });
  const accountReturnAvailability =
    (hasUnavailableReturnGroup || hasStaleReturn || hasIncompleteCollectionReturn) &&
    accountReturn.availability === 'available'
      ? 'partial'
      : accountReturn.availability;
  const groupSummaries = Object.fromEntries(groups.map(summary => [summary.group, summary])) as Record<
    FinancialGroup,
    IFinancialGroupSummary
  >;
  const liquidSnapshot = snapshotsByGroup.get('liquid');
  const hasLiquidSnapshot =
    liquidSnapshot?.state === 'ready' || (liquidSnapshot?.state === 'stale' && liquidSnapshot.positions.length > 0);

  return {
    groups,
    groupSummaries,
    accountReturn: {
      availability: accountReturnAvailability,
      basisPoints: accountReturn.basisPoints,
      percent: accountReturn.percent,
      apr: accountReturn.apr,
      apy: accountReturn.apy,
      eligiblePositionCount: accountReturn.eligiblePositionCount,
      investmentPositionCount: accountReturn.investmentPositionCount,
    },
    grossAssets,
    grossLiabilities,
    netWorth: hasLiquidSnapshot ? grossAssets - grossLiabilities : undefined,
    readiness,
    isStale,
  };
}

function doesObservationCover(observation: IFinancialObservation, required: IFinancialObservation): boolean {
  if (observation.blockNumber === undefined || required.blockNumber === undefined) return false;
  if (observation.blockNumber !== required.blockNumber) return observation.blockNumber > required.blockNumber;

  if (observation.blockHash && required.blockHash) {
    return observation.blockHash.toLowerCase() === required.blockHash.toLowerCase();
  }
  return true;
}

export function calculatePositionReturn(
  positions: readonly IFinancialPosition[],
  group?: FinancialReturnContext,
): IFinancialReturnSummary {
  const {
    investments,
    eligibleInvestments,
    verifiedDailyInvestments,
    paidIncome,
    hasUnknownIncome,
    settledPrincipalValue,
  } = selectReturnInputs(positions, group);
  const retainedIds = new Set(group?.retainedReturns?.map(retained => retained.position.id));

  let isStale = investments.some(position => retainedIds.has(position.id)) || verifiedDailyInvestments.size > 0;
  const returnOptions = { dayMillis: NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis };
  const performance = calculatePerformanceReturn([...eligibleInvestments.values()], returnOptions);
  let apy = performance.apy;
  if (verifiedDailyInvestments.size) {
    apy = calculatePerformanceReturn(
      [...eligibleInvestments.values(), ...verifiedDailyInvestments.values()],
      returnOptions,
    ).apy;
  }
  let recognizedPerformance: ReturnType<typeof calculateRecognizedPerformance>;
  const canUseCurrentPerformance =
    group?.returnCheckpoints?.length === 0 &&
    verifiedDailyInvestments.size === 0 &&
    [...eligibleInvestments.values()].every(input => input.termDays !== null && input.dailyReturns !== null);
  if (group?.returnCheckpoints !== undefined && !canUseCurrentPerformance) {
    let snapshots = group.returnCheckpoints;
    if (investments.length > 0 && investments.every(position => position.kind === 'bond')) {
      const categories = new Set<CollectCategory>(
        investments.map(position => (position.nativeAsset === 'ARGN' ? 'bondEarnings' : 'stakeEarnings')),
      );
      snapshots = snapshots.filter(snapshot => snapshot.categories.some(category => categories.has(category)));
    }
    const positionIds = new Set(investments.map(position => position.id));
    const includesWholeGroup = group.positions.every(
      position => !isReturnPosition(position) || positionIds.has(position.id),
    );
    const uncollectedInvestments: IPerformanceReturnInput[] = [];
    for (const position of investments) {
      if (hasReturnRecognition(position, snapshots)) continue;

      const input = eligibleInvestments.get(position.id) ?? verifiedDailyInvestments.get(position.id);
      if (input) uncollectedInvestments.push(input);
    }
    recognizedPerformance = calculateRecognizedPerformance(
      snapshots,
      includesWholeGroup ? undefined : positionIds,
      uncollectedInvestments,
    );
    apy = recognizedPerformance?.apy;
    isStale ||= recognizedPerformance?.isStale ?? false;
  }
  if (eligibleInvestments.size === 0) {
    let availability: IFinancialReturnSummary['availability'] = 'unavailable';
    if (apy !== undefined) {
      availability = investments.length === 0 && !recognizedPerformance?.isPartial ? 'available' : 'partial';
    } else if (investments.length === 0) {
      availability = 'not-applicable';
    }
    return {
      availability,
      ...(isStale ? { isStale: true } : {}),
      ...(apy !== undefined ? { apy } : {}),
      investedCost: 0n,
      paidIncome: hasUnknownIncome ? undefined : paidIncome,
      settledPrincipalValue,
      eligiblePositionCount: 0,
      investmentPositionCount: investments.length,
    };
  }

  const availability =
    eligibleInvestments.size === investments.length && !recognizedPerformance?.isPartial ? 'available' : 'partial';

  return {
    availability,
    ...(isStale ? { isStale: true } : {}),
    investedCost: performance.eligibleCapitalInvested,
    paidIncome: hasUnknownIncome ? undefined : paidIncome,
    settledPrincipalValue,
    returnAmount: performance.totalProfits,
    basisPoints: performance.basisPoints,
    percent: performance.percent,
    apr: performance.apr,
    apy,
    eligiblePositionCount: eligibleInvestments.size,
    investmentPositionCount: investments.length,
  };
}

function selectReturnInputs(positions: readonly IFinancialPosition[], group?: FinancialReturnContext) {
  const investments = selectReturnPositions(positions, group);

  const eligibleInvestments = new Map<string, IPerformanceReturnInput>();
  const verifiedDailyInvestments = new Map<string, IPerformanceReturnInput>();
  let paidIncome = 0n;
  let hasUnknownIncome = false;
  let settledPrincipalValue = 0n;

  for (const position of investments) {
    const positionIncome = position.paidIncome;
    if (positionIncome === undefined) hasUnknownIncome = true;
    else paidIncome += positionIncome;
    settledPrincipalValue += position.settledPrincipalValue ?? 0n;
    const lifetimeIsIncomplete =
      positionIncome === undefined ||
      ((position.kind === 'bond' || position.kind === 'vault' || position.kind === 'stabilizer-buy') &&
        position.returnIsComplete === false);
    if (lifetimeIsIncomplete) {
      if (
        (position.kind === 'bond' || position.kind === 'vault') &&
        position.dailyReturns &&
        position.dailyReturnPeriodDays !== undefined &&
        position.startedAt !== undefined &&
        position.investedCost !== undefined &&
        position.investedCost > 0n
      ) {
        verifiedDailyInvestments.set(position.id, {
          startingDate: position.startedAt,
          startingCapital: position.investedCost,
          endingDate: position.endedAt,
          endingCapital:
            position.investedCost +
            position.dailyReturns.reduce((sum, day) => sum + day.endingCapital - day.startingCapital, 0n),
          capitalFlows: position.capitalFlows,
          dailyReturns: position.dailyReturns,
          dailyReturnPeriodDays: position.dailyReturnPeriodDays,
        });
      }
      continue;
    }

    const { investedCost } = position;
    if (position.lifecycle === 'unavailable') continue;
    if (position.startedAt === undefined) continue;
    if (investedCost === undefined || investedCost <= 0n) continue;

    if (position.kind === 'bond') {
      eligibleInvestments.set(position.id, {
        startingDate: position.startedAt,
        startingCapital: investedCost,
        endingDate: position.endedAt,
        endingCapital: investedCost + positionIncome,
        capitalFlows: position.capitalFlows,
        dailyReturns: position.dailyReturns,
        dailyReturnPeriodDays: position.dailyReturnPeriodDays,
      });
      continue;
    }

    const { currentValue } = position;
    if (currentValue === undefined || position.settledPrincipalValue === undefined) continue;

    let endingCapital = currentValue + position.settledPrincipalValue + positionIncome;
    if (position.kind === 'mining-cohort') {
      if (position.performanceEndingCapital === undefined) continue;
      endingCapital = position.performanceEndingCapital;
    } else if (
      (position.kind === 'bitcoin-liquid' || position.kind === 'vault' || position.kind === 'stabilizer-buy') &&
      position.performanceEndingCapital !== undefined
    ) {
      endingCapital = position.performanceEndingCapital;
    }

    eligibleInvestments.set(position.id, {
      startingDate: position.startedAt,
      startingCapital: investedCost,
      endingDate: position.endedAt,
      endingCapital,
      capitalFlows: position.capitalFlows,
      termDays: position.termDays,
      dailyReturns: position.dailyReturns,
      dailyReturnPeriodDays: position.dailyReturnPeriodDays,
    });
  }

  return {
    investments,
    eligibleInvestments,
    verifiedDailyInvestments,
    paidIncome,
    hasUnknownIncome,
    settledPrincipalValue,
  };
}

/** Select coherent return facts and freeze each active calculation at its own observation. */
function selectReturnPositions(
  positions: readonly IFinancialPosition[],
  group?: FinancialReturnContext,
): IFinancialInvestmentPosition[] {
  const retainedById = new Map(group?.retainedReturns?.map(retained => [retained.position.id, retained]));
  return positions.filter(isReturnPosition).map(position => {
    const retained = retainedById.get(position.id);
    const returnPosition = retained?.position ?? position;
    const observedAt = retained?.observation.observedAt ?? group?.observation?.observedAt;
    if (returnPosition.endedAt !== undefined || observedAt === undefined) return returnPosition;

    return { ...returnPosition, endedAt: observedAt };
  });
}

function isReturnPosition(position: IFinancialPosition): position is IFinancialInvestmentPosition {
  return (
    position.kind === 'mining-cohort' ||
    position.kind === 'vault' ||
    position.kind === 'bond' ||
    position.kind === 'bitcoin-liquid' ||
    position.kind === 'stabilizer-buy'
  );
}
