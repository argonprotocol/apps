import {
  bigIntAbs,
  bigIntMax,
  bigIntMin,
  calculateAnnualPercentageRate,
  calculateAnnualPercentageYield,
  calculateMiningPositionValue,
  calculateMiningRewardProjection,
  calculateMiningTermPositionValue,
  calculatePeriodReturn,
  calculatePrincipalPositionValue,
  Currency,
  getPercent,
  NetworkConfig,
  TreasuryBonds,
  TreasuryPositions,
  emptyCollectAmounts,
  type IAggregateReturnInput,
} from '@argonprotocol/apps-core';
import type {
  ICohortFrameRecord,
  IMiningCohortFinancialRecord,
  IMiningCohortFrameFinancialRecord,
} from '../../interfaces/db/ICohortFrameRecord.ts';
import type { IFrameBidRecord } from '../../interfaces/db/IFrameBidRecord.ts';
import type { IFrameRecord } from '../../interfaces/db/IFrameRecord.ts';
import type { ICohortRecord } from '../../interfaces/db/ICohortRecord.ts';
import {
  createFinancialPosition,
  type IFinancialPosition,
  type IFinancialPositionSource,
  type IFinancialReturnSummary,
  type IMiningArgonotFinancialPosition,
  type IMiningBalanceFinancialPosition,
  type IMiningCohortFinancialPosition,
  type IFinancialCollectionReturn,
} from '../../interfaces/IFinancialPosition.ts';
import type { IWalletTransferRecord } from '../db/WalletTransfersTable.ts';
import { takeFifoLots } from '../Utils.ts';
import type { IArgonAccountBalance } from '../WalletsForArgon.ts';
import type { MyMiningSeats } from '../MyMiningSeats.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import {
  allocateCollectedFrameIncome,
  collectionCutoffs,
  collectionFrame,
  recentReturnCheckpoints,
} from './collections.ts';

export type MiningFinancialPosition = Extract<IFinancialPosition, { group: 'mining' }>;
type MiningArgonotPosition = IMiningArgonotFinancialPosition | IMiningBalanceFinancialPosition;

type MiningFinancialPositionArgs = {
  accounts: readonly IArgonAccountBalance[];
  frameId: number;
  miningBotAddress: string;
  hasConfirmedHistoryCoverage: boolean;
};

type MiningPositionData = {
  cohorts: readonly IMiningCohortFinancialRecord[];
  cohortFrames?: readonly ICohortFrameRecord[];
  processedFrames?: Readonly<Record<number, boolean>>;
  argonotPrices?: ReadonlyMap<number, bigint>;
  latestFrameId: number;
  pendingBids: readonly IFrameBidRecord[];
  heldMicronots: bigint;
  liveArgonotRateMicrogons?: bigint;
  frameDates: ReadonlyMap<number, Date>;
  custodyTransfers?: readonly IWalletTransferRecord[];
  miningBotAddress: string;
  miningBotMicrogons?: bigint;
  miningBotMicronots: bigint;
  hasConfirmedHistoryCoverage?: boolean;
};

type MiningArgonotLot = {
  id: string;
  source: 'custody' | 'collateral' | 'rewards';
  cohort?: IMiningCohortFinancialRecord;
  amount: bigint;
  entryRate?: bigint;
  startedAt?: Date;
  releaseFrame: number;
  releaseAt?: Date;
  closing?: {
    id: string;
    rate?: bigint;
    endedAt?: Date;
  };
};

type MiningArgonotBoundary =
  | {
      kind: 'cohort' | 'rewards';
      order: number;
      cohort: IMiningCohortFinancialRecord;
      occurredAt?: Date;
      sortOrder: number;
    }
  | {
      kind: 'deposit' | 'exit';
      order: number;
      transfer: IWalletTransferRecord;
      occurredAt: Date;
      sortOrder: number;
    };

export class MiningFinancials
  implements IFinancialPositionSource<MiningFinancialPositionArgs, MiningFinancialPosition>
{
  private readonly completedPositions = new WeakMap<IMiningCohortFinancialRecord, IMiningCohortFinancialPosition>();

  constructor(private readonly seats: MyMiningSeats) {}

  public async loadPositions(args: MiningFinancialPositionArgs): Promise<MiningFinancialPosition[]> {
    const { accounts, frameId, miningBotAddress, hasConfirmedHistoryCoverage } = args;
    const custodyTransfers = hasConfirmedHistoryCoverage
      ? await this.seats.db.walletTransfersTable.fetchArgonotCustodyBoundaries(miningBotAddress)
      : [];

    const cohorts = this.seats.miningCohorts;
    const cohortFrames = this.seats.financialCohortFrames;
    const processedFrames = this.seats.financialProcessedFrames;
    const frameIds = new Set<number>();
    for (const cohort of cohorts) {
      frameIds.add(cohort.id);
      frameIds.add(cohort.id + NetworkConfig.framesPerCohort);
    }

    const heldMicronots = accounts.reduce((total, account) => total + getMiningHolds(account.micronotHolds), 0n);
    const miningBotAccount = accounts.find(account => account.address === miningBotAddress);
    if (!miningBotAccount) throw new Error('Mining account is missing from the Argon wallet snapshot');
    const miningBotMicrogons = miningBotAccount.availableMicrogons + miningBotAccount.reservedMicrogons;
    const miningBotHeldMicrogons = getMiningHolds(miningBotAccount.microgonHolds);
    if (miningBotHeldMicrogons > miningBotMicrogons) {
      throw new Error('ARGN MiningSlot holds exceed the mining account balance');
    }

    return this.createFinancialPositions({
      ...args,
      cohorts,
      cohortFrames,
      processedFrames,
      argonotPrices: this.seats.financialArgonotPrices,
      latestFrameId: frameId,
      pendingBids: this.seats.currentFrameBids.filter(bid => typeof bid.subAccountIndex === 'number'),
      heldMicronots,
      miningBotMicrogons: miningBotMicrogons - miningBotHeldMicrogons,
      miningBotMicronots: miningBotAccount.availableMicronots + miningBotAccount.reservedMicronots,
      liveArgonotRateMicrogons: this.seats.currency.microgonsPer.ARGNOT,
      frameDates: new Map(
        [...frameIds].map(frameId => [frameId, this.seats.miningFrames.getFrameDate(frameId)] as const),
      ),
      custodyTransfers,
    });
  }

  public createFinancialPositions({
    cohorts,
    cohortFrames = [],
    processedFrames = {},
    argonotPrices = new Map(),
    latestFrameId,
    pendingBids,
    heldMicronots,
    liveArgonotRateMicrogons,
    frameDates,
    custodyTransfers = [],
    miningBotAddress,
    miningBotMicrogons = 0n,
    miningBotMicronots,
    hasConfirmedHistoryCoverage = true,
  }: MiningPositionData): MiningFinancialPosition[] {
    const framesByCohort = new Map<number, ICohortFrameRecord[]>();
    for (const frame of cohortFrames) {
      const frames = framesByCohort.get(frame.cohortId) ?? [];
      frames.push(frame);
      framesByCohort.set(frame.cohortId, frames);
    }

    const positions: MiningFinancialPosition[] = cohorts.map(cohort => {
      const cached = this.completedPositions.get(cohort);
      const startsAt = frameDates.get(cohort.id);
      const endsAt = frameDates.get(cohort.id + NetworkConfig.framesPerCohort);
      if (cached && cohort.id + NetworkConfig.framesPerCohort <= latestFrameId) {
        if (cached.startedAt?.valueOf() === startsAt?.getTime() && cached.endedAt?.valueOf() === endsAt?.getTime())
          return cached;
      }

      const dailyHistory = getCohortDailyReturns({
        cohort,
        frames: framesByCohort.get(cohort.id) ?? [],
        processedFrames,
        argonotPrices,
        latestFrameId,
      });
      const position = createMiningCohortFinancialPosition({
        cohort,
        frameRewards: framesByCohort.get(cohort.id) ?? [],
        processedFrames,
        latestFrameId,
        liveArgonotRateMicrogons,
        frameDates,
        dailyReturns: dailyHistory?.returns ?? null,
        dailyReturnPeriodDays: dailyHistory?.periodDays,
      });
      if (position.lifecycle !== 'completed') return position;
      if (!startsAt || !endsAt) return position;
      if (dailyHistory?.periodDays !== NetworkConfig.framesPerCohort) return position;
      if (position.performanceEndingCapital === undefined) return position;

      if (Object.isFrozen(cohort)) this.completedPositions.set(cohort, position);
      return position;
    });
    if (miningBotMicrogons > 0n) {
      positions.push(
        createFinancialPosition('mining-balance', {
          id: `mining-balance:${miningBotAddress}:ARGN`,
          label: 'Available mining ARGN',
          lifecycle: 'available',
          currentValue: miningBotMicrogons,
          accountId: miningBotAddress,
          asset: 'ARGN',
          amount: miningBotMicrogons,
        }),
      );
    }
    const activeCollateralMicronots = cohorts.reduce((sum, cohort) => {
      if (cohort.id + NetworkConfig.framesPerCohort <= latestFrameId) return sum;
      return sum + cohort.micronotsStakedPerSeat * BigInt(cohort.seatCountWon);
    }, 0n);
    if (heldMicronots < activeCollateralMicronots) {
      throw new Error('ARGNOT MiningSlot holds do not cover active mining collateral');
    }

    const pendingMicronotHolds = heldMicronots - activeCollateralMicronots;
    const requestedPendingMicronots = pendingBids.reduce((sum, bid) => sum + bid.micronotsStakedPerSeat, 0n);
    if (pendingMicronotHolds > miningBotMicronots) {
      throw new Error('ARGNOT MiningSlot holds exceed the mining account balance');
    }
    const attributedPendingMicronots = bigIntMin(pendingMicronotHolds, requestedPendingMicronots);
    const newlyActivatedMicronots = pendingMicronotHolds - attributedPendingMicronots;
    const currentArgonotRate = liveArgonotRateMicrogons || undefined;

    const custodyPositions = createMiningArgonotPositions({
      cohorts,
      latestFrameId,
      liveArgonotRateMicrogons,
      frameDates,
      custodyTransfers,
      miningBotAddress,
      miningBotMicronots: miningBotMicronots - pendingMicronotHolds,
      hasConfirmedHistoryCoverage,
    });
    positions.push(...custodyPositions);
    if (newlyActivatedMicronots > 0n) {
      positions.push(
        createFinancialPosition('mining-balance', {
          id: `mining-balance:${miningBotAddress}:ARGNOT:held`,
          label: 'Held mining ARGNOT',
          lifecycle: 'held',
          currentValue: currentArgonotRate
            ? Currency.convertMicronotToMicrogonAtPrice(newlyActivatedMicronots, currentArgonotRate)
            : undefined,
          accountId: miningBotAddress,
          asset: 'ARGNOT',
          amount: newlyActivatedMicronots,
        }),
      );
    }

    const modeledActiveCollateralMicronots = custodyPositions.reduce((sum, position) => {
      return position.kind === 'mining-argonot' && position.lifecycle === 'held' ? sum + position.micronots : sum;
    }, 0n);
    if (modeledActiveCollateralMicronots !== activeCollateralMicronots) {
      throw new Error('Mining account balance does not cover active ARGNOT collateral');
    }

    // Live holds fund pending bids; released custody remains a separate current-value position.
    let remainingPendingMicronots = attributedPendingMicronots;
    for (const bid of pendingBids) {
      const nativeStakedMicronots = bigIntMin(remainingPendingMicronots, bid.micronotsStakedPerSeat);
      remainingPendingMicronots -= nativeStakedMicronots;
      const value = calculateMiningPositionValue({
        isActive: true,
        bidPrincipal: bid.microgonsPerSeat,
        nativeStakedMicronots,
        microgonsMined: 0n,
        microgonsMinted: 0n,
        micronotsMined: 0n,
        feeIncome: 0n,
        transactionFees: 0n,
        entryArgonotPrice: currentArgonotRate,
        currentArgonotPrice: currentArgonotRate,
      });
      positions.push(
        createFinancialPosition(
          'mining-bid',
          {
            id: `mining-bid:${bid.frameId}:${bid.address}`,
            label: 'Pending mining bid',
            lifecycle: 'reserved',
            startedAt: new Date(bid.createdAt),
            bid,
            nativeStakedMicronots,
            entryArgonotRateMicrogons: currentArgonotRate,
            currentArgonotRateMicrogons: currentArgonotRate,
          },
          value,
        ),
      );
    }

    return positions;
  }
}

export function createMiningCollectionReturns(
  seats: Pick<
    MyMiningSeats,
    'miningCohorts' | 'financialCohortFrames' | 'financialProcessedFrames' | 'financialArgonotPrices'
  > & { miningFrames: Pick<MyMiningSeats['miningFrames'], 'frames' | 'getFrameDate'> },
  collections: readonly IAccountCollectionRecord[],
  account: string,
): IFinancialCollectionReturn[] {
  const categories = ['miningEarnings', 'miningMints', 'miningMicronots'] as const;
  const cutoffs = collectionCutoffs(collections, account, categories);
  const earningCutoffs = new Map(
    cutoffs.map(collection => {
      let frame = collectionFrame(collection, seats.miningFrames.frames);
      if (frame !== undefined) {
        const opening = seats.miningFrames.frames.find(record => record.frameId === frame)?.firstBlockNumber;
        // The first block's extrinsics run before its closing-frame mining settlement.
        if (opening == null) frame = undefined;
        else if (opening === collection.blockNumber) frame -= 1;
      }
      return [collection, frame] as const;
    }),
  );

  return recentReturnCheckpoints(cutoffs, collection => {
    const snapshot: IFinancialCollectionReturn = { categories, collection };
    const frameId = earningCutoffs.get(collection);
    if (frameId === undefined) return snapshot;

    const settlements = cutoffs.slice(0, cutoffs.indexOf(collection) + 1);
    const withholding = getMiningWithholding(seats, settlements, earningCutoffs);
    if (!withholding) return snapshot;

    let collectedThrough = collection.blockTime;
    if (collectionFrame(collection, seats.miningFrames.frames) !== frameId) {
      collectedThrough = seats.miningFrames.getFrameDate(frameId);
    }

    const investments: NonNullable<IFinancialCollectionReturn['investments']>[number][] = [];
    for (const cohort of seats.miningCohorts) {
      if (cohort.id >= frameId) continue;

      const startingCapital = cohort.microgonsBidPerSeat * BigInt(cohort.seatCountWon) + cohort.transactionFeesTotal;
      if (startingCapital <= 0n) continue;

      const daily = getCohortDailyReturns({
        cohort,
        frames: seats.financialCohortFrames.filter(frame => frame.cohortId === cohort.id),
        processedFrames: seats.financialProcessedFrames,
        argonotPrices: seats.financialArgonotPrices,
        latestFrameId: frameId,
        withholding,
      });
      if (!daily) return snapshot;

      const completedDays = Math.min(NetworkConfig.framesPerCohort, frameId - cohort.id);
      if (daily.periodDays !== completedDays) return snapshot;

      const startedAt = seats.miningFrames.getFrameDate(cohort.id);
      let endedAt = collectedThrough;
      if (cohort.id + NetworkConfig.framesPerCohort <= frameId) {
        endedAt = seats.miningFrames.getFrameDate(cohort.id + NetworkConfig.framesPerCohort);
      }

      investments.push({
        positionId: `mining-cohort:${cohort.id}`,
        startingDate: startedAt,
        endingDate: endedAt,
        startingCapital,
        endingCapital:
          startingCapital + daily.returns.reduce((sum, day) => sum + day.endingCapital - day.startingCapital, 0n),
        dailyReturns: daily.returns,
        dailyReturnPeriodDays: daily.periodDays,
      });
    }

    if (investments.length) snapshot.investments = investments;
    return snapshot;
  });
}

/** Attribute finalized native withholding; the shared protocol model owns the profit split. */
function getMiningWithholding(
  seats: Parameters<typeof createMiningCollectionReturns>[0],
  settlements: readonly IAccountCollectionRecord[],
  earningCutoffs: ReadonlyMap<IAccountCollectionRecord, number | undefined>,
): Map<ICohortFrameRecord, ReturnType<typeof emptyCollectAmounts>> | undefined {
  if (settlements.some(receipt => receipt.withheld === undefined)) return;

  const categories = (['miningEarnings', 'miningMints', 'miningMicronots'] as const).filter(category =>
    settlements.some(receipt => (receipt.withheld?.[category] ?? 0n) > 0n),
  );
  const reductions = new Map<ICohortFrameRecord, ReturnType<typeof emptyCollectAmounts>>();
  if (!categories.length) return reductions;

  const frames = new Map<number, ICohortFrameRecord[]>();
  for (const record of seats.financialCohortFrames) {
    const records = frames.get(record.frameId) ?? [];
    records.push(record);
    frames.set(record.frameId, records);
  }

  const bidBasis = new Map<number, bigint>();
  for (const cohort of seats.miningCohorts) {
    const bid = cohort.microgonsBidPerSeat * BigInt(cohort.seatCountWon);
    for (let frame = cohort.id; frame < cohort.id + NetworkConfig.framesPerCohort; frame += 1) {
      bidBasis.set(frame, (bidBasis.get(frame) ?? 0n) + bid);
    }
  }

  const profits = new Map<number, ReturnType<typeof TreasuryPositions.calculateMiningFrameProfit>>();
  const unpricedArgonotFrames = new Map<number, bigint>();
  for (const [frame, records] of frames) {
    const microgons = records.reduce(
      (sum, record) => sum + record.microgonsMinedTotal + record.microgonFeesCollectedTotal,
      0n,
    );
    const mints = records.reduce((sum, record) => sum + record.microgonsMintedTotal, 0n);
    const micronots = records.reduce((sum, record) => sum + record.micronotsMinedTotal, 0n);
    const cost = (bidBasis.get(frame) ?? 0n) / BigInt(NetworkConfig.framesPerCohort);
    profits.set(frame, TreasuryPositions.calculateMiningFrameProfit({ microgons, micronots, mints, cost }));
    if (cost > microgons + mints && micronots > 0n) unpricedArgonotFrames.set(frame, micronots);
  }

  for (const category of categories) {
    const incomeByFrame = new Map([...profits].map(([frame, profit]) => [frame, profit[category]]));
    if (category === 'miningMicronots') {
      for (const [index, receipt] of settlements.entries()) {
        if ((receipt.withheld?.[category] ?? 0n) === 0n) continue;

        const through = earningCutoffs.get(receipt);
        const previous = settlements[index - 1];
        const after = previous ? earningCutoffs.get(previous) : 0;
        if (through === undefined || after === undefined) return;

        const unpriced = [...unpricedArgonotFrames].filter(([frame]) => frame >= after && frame < through);
        if (unpriced.length > 1) return;
        if (!unpriced.length) continue;

        // One frame's native profit is identifiable from the actual receipt without a recovery-price guess.
        const known = [...incomeByFrame].reduce((sum, [frame, income]) => {
          return frame >= after && frame < through ? sum + income : sum;
        }, 0n);
        const income = receipt.amounts[category] + receipt.withheld![category] - known;
        const [frame, maximum] = unpriced[0];
        if (income < 0n || income > maximum) return;
        incomeByFrame.set(frame, income);
      }
    }

    const paidByFrame = allocateCollectedFrameIncome({
      incomeByFrame,
      settlements,
      category,
      frames: seats.miningFrames.frames,
      earningCutoffs,
    });
    if (!paidByFrame) return;

    for (const [frame, income] of paidByFrame) {
      const withheld = incomeByFrame.get(frame)! - income;
      if (withheld === 0n) continue;

      const records = frames.get(frame)!;
      const weights = new Map(
        records.map((record, index) => {
          let amount = record.micronotsMinedTotal;
          if (category === 'miningEarnings') amount = record.microgonsMinedTotal + record.microgonFeesCollectedTotal;
          else if (category === 'miningMints') amount = record.microgonsMintedTotal;
          return [index, amount];
        }),
      );
      const allocation = TreasuryBonds.allocateIndexedEarnings(withheld, weights);
      for (const [index, amount] of allocation) {
        const record = records[index];
        const reduction = reductions.get(record) ?? emptyCollectAmounts();
        reduction[category] = amount;
        reductions.set(record, reduction);
      }
    }
  }
  return reductions;
}

function getCohortDailyReturns({
  cohort,
  frames,
  processedFrames,
  argonotPrices,
  latestFrameId,
  withholding,
}: {
  cohort: IMiningCohortFinancialRecord;
  frames: readonly ICohortFrameRecord[];
  processedFrames: Readonly<Record<number, boolean>>;
  argonotPrices: ReadonlyMap<number, bigint>;
  latestFrameId: number;
  withholding?: ReadonlyMap<ICohortFrameRecord, ReturnType<typeof emptyCollectAmounts>>;
}): { returns: readonly IAggregateReturnInput[]; periodDays: number } | null {
  const termDays = NetworkConfig.framesPerCohort;
  const bidPrincipal = cohort.microgonsBidPerSeat * BigInt(cohort.seatCountWon);
  const investedCost = bidPrincipal + cohort.transactionFeesTotal;
  if (investedCost <= 0n) return null;

  let periodDays = 0;
  while (periodDays < termDays && cohort.id + periodDays < latestFrameId && processedFrames[cohort.id + periodDays]) {
    periodDays += 1;
  }
  if (periodDays === 0) return { returns: [], periodDays: 0 };

  const byFrame = new Map(frames.map(frame => [frame.frameId, frame]));
  const returns: IAggregateReturnInput[] = [];
  for (let day = 0; day < periodDays; day += 1) {
    const frame = byFrame.get(cohort.id + day);
    const argonotRate = argonotPrices.get(cohort.id + day);
    if (!argonotRate && (frame?.micronotsMinedTotal ?? 0n) > 0n) return null;
    const withheld = frame && withholding?.get(frame);
    const income =
      (frame?.microgonsMinedTotal ?? 0n) +
      (frame?.microgonsMintedTotal ?? 0n) +
      (frame?.microgonFeesCollectedTotal ?? 0n) -
      (withheld?.miningEarnings ?? 0n) -
      (withheld?.miningMints ?? 0n) +
      Currency.convertMicronotToMicrogonAtPrice(
        (frame?.micronotsMinedTotal ?? 0n) - (withheld?.miningMicronots ?? 0n),
        argonotRate ?? 0n,
      );
    const cost =
      (bidPrincipal * BigInt(day + 1)) / BigInt(termDays) -
      (bidPrincipal * BigInt(day)) / BigInt(termDays) +
      (day === 0 ? cohort.transactionFeesTotal : 0n);
    returns.push(Object.freeze({ startingCapital: investedCost, endingCapital: investedCost + income - cost }));
  }
  return { returns: Object.freeze(returns), periodDays };
}

export function createMiningCohortFinancialPosition({
  cohort,
  frameRewards,
  processedFrames,
  latestFrameId,
  liveArgonotRateMicrogons,
  frameDates,
  dailyReturns,
  dailyReturnPeriodDays,
}: {
  cohort: IMiningCohortFinancialRecord;
  frameRewards?: readonly ICohortFrameRecord[];
  processedFrames?: Readonly<Record<number, boolean>>;
  latestFrameId: number;
  liveArgonotRateMicrogons?: bigint;
  frameDates: ReadonlyMap<number, Date>;
  dailyReturns?: readonly IAggregateReturnInput[] | null;
  dailyReturnPeriodDays?: number;
}): IMiningCohortFinancialPosition {
  const isActive = cohort.id > latestFrameId - NetworkConfig.framesPerCohort;
  const seatCount = BigInt(cohort.seatCountWon);
  const currentArgonotRateMicrogons = isActive ? liveArgonotRateMicrogons || undefined : undefined;
  const closingArgonotRateMicrogons = isActive ? undefined : cohort.closingArgonotPrice || undefined;
  const value = calculateMiningTermPositionValue({
    isActive,
    percentComplete: cohort.progress,
    bidPrincipal: cohort.microgonsBidPerSeat * seatCount,
    microgonsMined: cohort.microgonsMinedTotal,
    microgonsMinted: cohort.microgonsMintedTotal,
    micronotsMined: cohort.micronotsMinedTotal,
    feeIncome: cohort.microgonFeesCollectedTotal,
    transactionFees: cohort.transactionFeesTotal,
    currentArgonotPrice: currentArgonotRateMicrogons,
    closingArgonotPrice: closingArgonotRateMicrogons,
  });
  const lifecycle: IMiningCohortFinancialPosition['lifecycle'] = isActive ? 'active' : 'completed';

  return createFinancialPosition(
    'mining-cohort',
    {
      id: `mining-cohort:${cohort.id}`,
      label: `Mining cohort ${cohort.id}`,
      lifecycle,
      startedAt: frameDates.get(cohort.id),
      endedAt: isActive ? undefined : frameDates.get(cohort.id + NetworkConfig.framesPerCohort),
      cohort,
      frameRewards,
      processedFrames,
      recoveredValue: value.recoveredValue,
      remainingSeatValue: value.remainingSeatValue,
      performanceEndingCapital: value.performanceEndingCapital,
      dailyReturns,
      dailyReturnPeriodDays,
      currentArgonotRateMicrogons,
      closingArgonotRateMicrogons,
    },
    value,
  );
}

export function calculateMiningFrameReturns({
  frame,
  cohorts,
  latestFrameId,
  argonotRateMicrogons,
}: {
  frame: Pick<
    IFrameRecord,
    | 'id'
    | 'isProcessed'
    | 'seatCountActive'
    | 'microgonsMinedTotal'
    | 'microgonsMintedTotal'
    | 'micronotsMinedTotal'
    | 'microgonFeesCollectedTotal'
  >;
  cohorts: readonly Pick<ICohortRecord, 'id' | 'seatCountWon' | 'microgonsBidPerSeat' | 'transactionFeesTotal'>[];
  latestFrameId: number;
  argonotRateMicrogons: bigint;
}): Pick<IFinancialReturnSummary, 'percent' | 'apy'> | undefined {
  if (!frame.isProcessed || frame.id >= latestFrameId || frame.seatCountActive === 0) return;
  if (frame.micronotsMinedTotal > 0n && argonotRateMicrogons <= 0n) return;

  const termDays = NetworkConfig.framesPerCohort;
  let seatCount = 0;
  let investedCost = 0n;
  let dailyCost = 0n;
  for (const cohort of cohorts) {
    const day = frame.id - cohort.id;
    if (day < 0 || day >= termDays || cohort.seatCountWon === 0) continue;

    const bidPrincipal = cohort.microgonsBidPerSeat * BigInt(cohort.seatCountWon);
    seatCount += cohort.seatCountWon;
    investedCost += bidPrincipal + cohort.transactionFeesTotal;
    // Difference successive cumulative shares so the full term consumes the exact bid, including rounding.
    dailyCost +=
      (bidPrincipal * BigInt(day + 1)) / BigInt(termDays) -
      (bidPrincipal * BigInt(day)) / BigInt(termDays) +
      (day === 0 ? cohort.transactionFeesTotal : 0n);
  }
  if (seatCount !== frame.seatCountActive || investedCost <= 0n) return;

  const rewardValue = Currency.microgonValueOfMiningRewards({
    microgonsMined: frame.microgonsMinedTotal,
    microgonsMinted: frame.microgonsMintedTotal,
    micronotsMined: frame.micronotsMinedTotal,
    argonotPrice: argonotRateMicrogons,
  });
  const dailyProfit = rewardValue + frame.microgonFeesCollectedTotal - dailyCost;
  return {
    percent: getPercent(dailyProfit * BigInt(termDays), investedCost),
    apy: calculateAnnualPercentageYield({
      startingValue: investedCost,
      endingValue: investedCost + dailyProfit,
      periodDays: 1,
    }),
  };
}

export function calculateMiningSeatEarningsByCohort({
  cohorts,
  frames,
}: {
  cohorts: readonly IMiningCohortFinancialRecord[];
  frames: readonly IMiningCohortFrameFinancialRecord[];
}): Map<number, bigint | undefined> {
  const earnings = new Map<number, bigint | undefined>(
    cohorts.filter(cohort => cohort.seatCountWon > 0).map(cohort => [cohort.id, 0n]),
  );
  for (const frame of frames) {
    const earned = earnings.get(frame.cohortId);
    if (earned === undefined) continue;
    // The last recorded mark is fixed when the frame closes; the open frame keeps its latest mark.
    const argonotPrice = frame.microgonToArgonot.at(-1) ?? 0n;
    if (frame.micronotsMinedTotal > 0n && argonotPrice <= 0n) {
      earnings.set(frame.cohortId, undefined);
      continue;
    }
    earnings.set(
      frame.cohortId,
      earned +
        frame.microgonsMinedTotal +
        frame.microgonsMintedTotal +
        frame.microgonFeesCollectedTotal +
        Currency.convertMicronotToMicrogonAtPrice(frame.micronotsMinedTotal, argonotPrice),
    );
  }
  for (const cohort of cohorts) {
    const earned = earnings.get(cohort.id);
    if (earned !== undefined) earnings.set(cohort.id, earned / BigInt(cohort.seatCountWon));
  }
  return earnings;
}

export function calculateMiningSeatTermReturn({
  position,
  bidAmount,
}: {
  position: IMiningCohortFinancialPosition;
  bidAmount: bigint;
}): Pick<IFinancialReturnSummary, 'percent' | 'apr' | 'apy'> | undefined {
  const { cohort, lifecycle, paidIncome, performanceEndingCapital, currentArgonotRateMicrogons } = position;
  const seatCount = BigInt(cohort.seatCountWon);
  // Keep income and fees at cohort scale to avoid rounding their per-seat shares.
  const bidPrincipal = bidAmount * seatCount;
  const startingValue = bidPrincipal + cohort.transactionFeesTotal;
  if (startingValue <= 0n || paidIncome === undefined) return;
  if (performanceEndingCapital === undefined) return;
  if (lifecycle !== 'active' && lifecycle !== 'completed') return;

  let endingValue = paidIncome;
  if (lifecycle === 'active') {
    if (!currentArgonotRateMicrogons || currentArgonotRateMicrogons <= 0n) return;

    const remainingRewards = calculateMiningRewardProjection({
      bidPrincipal,
      microgonsPerTerm: cohort.microgonsToBeMinedPerSeat * seatCount,
      micronotsPerTerm: cohort.micronotsToBeMinedPerSeat * seatCount,
      argonotPrice: currentArgonotRateMicrogons,
      percentOfTerm: Math.max(0, Math.min(100 - cohort.progress, 100)),
    });
    endingValue += remainingRewards.microgonValue;
  }

  const annualizedInput = {
    startingValue,
    endingValue,
    periodDays: NetworkConfig.framesPerCohort,
  };
  const percent = calculatePeriodReturn(startingValue, endingValue) * 100;
  return {
    percent,
    apr: calculateAnnualPercentageRate(annualizedInput),
    apy: calculateAnnualPercentageYield(annualizedInput),
  };
}

// Released collateral is reused FIFO. Exits must remain interleaved with cohorts because a withdrawal can occur
// before a later cohort recommits the remaining ARGNOT. Recovered exits can lag, so live custody caps open lots.
function createMiningArgonotPositions({
  cohorts,
  latestFrameId,
  liveArgonotRateMicrogons,
  frameDates,
  custodyTransfers,
  miningBotAddress,
  miningBotMicronots,
  hasConfirmedHistoryCoverage,
}: {
  cohorts: readonly IMiningCohortFinancialRecord[];
  latestFrameId: number;
  liveArgonotRateMicrogons?: bigint;
  frameDates: ReadonlyMap<number, Date>;
  custodyTransfers: readonly IWalletTransferRecord[];
  miningBotAddress: string;
  miningBotMicronots: bigint;
  hasConfirmedHistoryCoverage: boolean;
}): MiningArgonotPosition[] {
  // CohortFrames already aggregate block rewards. A completed cohort therefore opens one reward lot
  // at its closing mark; retaining the per-block reward stream would add data without changing the basis.
  const boundaries: MiningArgonotBoundary[] = [];
  for (const cohort of cohorts) {
    const releaseFrame = cohort.id + NetworkConfig.framesPerCohort;
    if (releaseFrame <= latestFrameId && cohort.micronotsMinedTotal > 0n) {
      boundaries.push({
        kind: 'rewards',
        order: 0,
        cohort,
        occurredAt: frameDates.get(releaseFrame),
        sortOrder: releaseFrame,
      });
    }
    boundaries.push({
      kind: 'cohort',
      order: 1,
      cohort,
      occurredAt: frameDates.get(cohort.id),
      sortOrder: cohort.id,
    });
  }
  for (const transfer of hasConfirmedHistoryCoverage ? custodyTransfers : []) {
    const occurredAt = transfer.blockTime;
    if (!occurredAt || transfer.microgonsForArgonot <= 0n) continue;

    const depositedFromOwnedWallet =
      transfer.isInternal && transfer.amount < 0n && transfer.otherParty === miningBotAddress;
    const depositedFromExternalWallet =
      !transfer.isInternal && transfer.amount > 0n && transfer.walletAddress === miningBotAddress;
    if (depositedFromOwnedWallet || depositedFromExternalWallet) {
      boundaries.push({ kind: 'deposit', order: 0, transfer, occurredAt, sortOrder: transfer.blockNumber });
      continue;
    }

    const returnedToOwnedWallet =
      transfer.isInternal && transfer.amount > 0n && transfer.otherParty === miningBotAddress;
    const sentFromMiningWallet =
      !transfer.isInternal && transfer.amount < 0n && transfer.walletAddress === miningBotAddress;
    if (returnedToOwnedWallet || sentFromMiningWallet) {
      boundaries.push({ kind: 'exit', order: 2, transfer, occurredAt, sortOrder: transfer.blockNumber });
    }
  }
  boundaries.sort((left, right) => {
    const leftTime = left.occurredAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    const rightTime = right.occurredAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    if (leftTime !== rightTime) return leftTime - rightTime;
    if (left.order !== right.order) return left.order - right.order;
    return left.sortOrder - right.sortOrder;
  });
  const openLots: MiningArgonotLot[] = [];
  const closedLots: MiningArgonotLot[] = [];

  for (const boundary of boundaries) {
    if (boundary.kind === 'deposit') {
      const { transfer, occurredAt } = boundary;
      openLots.push({
        id: `custody:${transfer.id}`,
        source: 'custody',
        amount: bigIntAbs(transfer.amount),
        entryRate: transfer.microgonsForArgonot,
        startedAt: occurredAt,
        releaseFrame: 0,
        releaseAt: occurredAt,
      });
      continue;
    }

    if (boundary.kind === 'exit') {
      const { transfer, occurredAt } = boundary;
      const amount = bigIntAbs(transfer.amount);
      closedLots.push(
        ...closeMiningArgonotLots(openLots, {
          amount,
          closing: {
            id: `transfer:${transfer.id}`,
            rate: transfer.microgonsForArgonot,
            endedAt: occurredAt,
          },
          isAvailable: lot => {
            return lot.releaseAt !== undefined && lot.releaseAt <= occurredAt;
          },
        }),
      );
      continue;
    }

    if (boundary.kind === 'rewards') {
      const { cohort, occurredAt } = boundary;
      const releaseFrame = cohort.id + NetworkConfig.framesPerCohort;
      openLots.push({
        id: `rewards:${cohort.id}`,
        source: 'rewards',
        cohort,
        amount: cohort.micronotsMinedTotal,
        entryRate: cohort.closingArgonotPrice || undefined,
        startedAt: occurredAt,
        releaseFrame,
        releaseAt: occurredAt,
      });
      continue;
    }
    if (boundary.kind !== 'cohort') continue;

    const { cohort, occurredAt } = boundary;
    const amount = cohort.micronotsStakedPerSeat * BigInt(cohort.seatCountWon);
    const entryRate = cohort.argonotPriceAtBid || undefined;
    closedLots.push(
      ...closeMiningArgonotLots(openLots, {
        amount,
        closing: { id: `cohort:${cohort.id}`, rate: entryRate, endedAt: occurredAt },
        isAvailable: lot => lot.releaseFrame <= cohort.id,
      }),
    );
    if (amount === 0n) continue;

    const releaseFrame = cohort.id + NetworkConfig.framesPerCohort;
    openLots.push({
      id: `collateral:${cohort.id}`,
      source: 'collateral',
      cohort,
      amount,
      entryRate,
      startedAt: occurredAt,
      releaseFrame,
      releaseAt: frameDates.get(releaseFrame),
    });
  }

  const openMicronots = openLots.reduce((sum, lot) => sum + lot.amount, 0n);
  const heldMicronots = openLots.reduce((sum, lot) => {
    return lot.releaseFrame > latestFrameId ? sum + lot.amount : sum;
  }, 0n);
  const availableMicronots = openMicronots - heldMicronots;
  const availableBalance = bigIntMax(miningBotMicronots - heldMicronots, 0n);
  let unreconciledMicronots = 0n;
  if (availableMicronots > availableBalance) {
    takeFifoLots(openLots, availableMicronots - availableBalance, lot => lot.releaseFrame <= latestFrameId);
  } else if (availableMicronots < availableBalance) {
    unreconciledMicronots = availableBalance - availableMicronots;
  }

  const currentRate = liveArgonotRateMicrogons || undefined;
  const lots = hasConfirmedHistoryCoverage ? [...closedLots, ...openLots] : openLots;
  const positions: MiningArgonotPosition[] = lots.map(lot => {
    let lifecycle: IMiningArgonotFinancialPosition['lifecycle'] = 'active';
    if (lot.closing) lifecycle = 'completed';
    else if (lot.releaseFrame > latestFrameId) lifecycle = 'held';

    const entryRate = lot.entryRate;
    const value = calculatePrincipalPositionValue({
      nativeAsset: 'ARGNOT',
      nativePrincipal: lot.amount,
      cumulativeEarnings: 0n,
      lifecycle: lot.closing ? 'completed' : 'active',
      entryArgonotPrice: entryRate,
      currentArgonotPrice: currentRate,
      closingArgonotPrice: lot.closing?.rate,
    });

    let label = 'Mining collateral';
    if (lot.source === 'rewards') label = 'Mined ARGNOT';
    if (lot.source === 'custody') label = 'Mining custody';

    return createFinancialPosition(
      'mining-argonot',
      {
        id: `mining-argonot:${lot.id}:${lot.closing?.id ?? 'active'}`,
        label,
        lifecycle,
        source: lot.source,
        startedAt: lot.startedAt,
        endedAt: lot.closing?.endedAt,
        cohort: lot.cohort,
        micronots: lot.amount,
        entryArgonotRateMicrogons: entryRate,
        currentArgonotRateMicrogons: lot.closing ? undefined : currentRate,
        closingArgonotRateMicrogons: lot.closing?.rate,
      },
      value,
    );
  });

  if (unreconciledMicronots > 0n) {
    positions.push(
      createFinancialPosition('mining-balance', {
        id: `mining-balance:${miningBotAddress}:ARGNOT`,
        label: 'Available mining ARGNOT',
        lifecycle: 'available',
        currentValue: currentRate
          ? Currency.convertMicronotToMicrogonAtPrice(unreconciledMicronots, currentRate)
          : undefined,
        accountId: miningBotAddress,
        asset: 'ARGNOT',
        amount: unreconciledMicronots,
      }),
    );
  }
  return positions;
}

function closeMiningArgonotLots(
  lots: MiningArgonotLot[],
  {
    amount,
    closing,
    isAvailable,
  }: {
    amount: bigint;
    closing: NonNullable<MiningArgonotLot['closing']>;
    isAvailable: (lot: MiningArgonotLot) => boolean;
  },
): MiningArgonotLot[] {
  return takeFifoLots(lots, amount, isAvailable).map(lot => ({ ...lot, closing }));
}

function getMiningHolds(holds: IArgonAccountBalance['microgonHolds']): bigint {
  return holds.filter(hold => hold.id.type === 'MiningSlot').reduce((sum, hold) => sum + hold.amount, 0n);
}
