import {
  calculateAnnualPercentageYield,
  calculateVaultPositionValue,
  Currency,
  getPercent,
  type IAggregateReturnInput,
  type IAllVaultStats,
  type ICapitalFlow,
  type IVaultFrameStats,
  type MiningFrames,
  type Vault,
} from '@argonprotocol/apps-core';
import {
  createFinancialPosition,
  type IFinancialPositionSource,
  type IVaultBalanceFinancialPosition,
  type IVaultFinancialPosition,
  type IFinancialCollectionReturn,
  type IVaultFrameEarnings,
} from '../../interfaces/IFinancialPosition.ts';
import type { IArgonAccountBalance } from '../WalletsForArgon.ts';
import type { IVaultCapitalHistoryRecord } from '../db/VaultCapitalHistoryTable.ts';
import type { IVaultRevenueEventsRecord } from '../db/VaultRevenueEventsTable.ts';
import type { MyVault } from '../MyVault.ts';
import type { ArgonBonds } from '../ArgonBonds.ts';
import { getVaultBondEarnings } from '../BondEarnings.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import {
  allocateCollectedFrameIncome,
  collectionCutoffs,
  collectionFrame,
  isBeforeCollection,
  recentReturnCheckpoints,
} from './collections.ts';

type VaultFinancialPositionArgs = {
  account: IArgonAccountBalance;
  liveArgonotRateMicrogons: bigint;
};

type VaultPosition = IVaultFinancialPosition | IVaultBalanceFinancialPosition;
type VaultBondState = Pick<ArgonBonds['data'], 'bondLots' | 'bondHistory' | 'dailyEarnings' | 'isLoaded'>;

export class VaultFinancials implements IFinancialPositionSource<VaultFinancialPositionArgs, VaultPosition> {
  constructor(
    private readonly vault: MyVault,
    private readonly bonds: Pick<ArgonBonds, 'lastFinalizedCompletedFrameId'> & { data: VaultBondState },
  ) {}

  public static getCapitalHistory({
    securitization,
    capitalHistory,
  }: Pick<IVaultFinancialPosition, 'securitization' | 'capitalHistory'>) {
    const value = calculateVaultPositionValue({
      securitization,
      capitalHistory,
      collectedRevenue: [],
    });
    const firstBalanceIndex = capitalHistory.findIndex(
      record => record.eventType === 'created' || record.eventType === 'modified',
    );
    const transfers = capitalHistory
      .flatMap((record, index) => {
        if (record.eventType === 'releaseScheduled' || record.eventType === 'capitalLost') return [];
        // A first observed balance without creation history is not a proven deposit.
        if (record.eventType === 'modified' && index <= firstBalanceIndex) return [];
        const amount = record.eventType === 'closed' ? -record.securitizationReleased : value.capitalDeltas[index];
        if (amount === 0n) return [];
        return [{ record, amount }];
      })
      .reverse();
    return { transfers, hasCompleteCapitalHistory: value.hasCompleteCapitalHistory };
  }

  /** Completed-frame income belongs to the vault only after excluding vault-paid bond income. */
  public static getFrameEarnings(
    vaultId: number,
    frames: readonly IVaultFrameStats[],
    { bondLots, bondHistory, dailyEarnings, isLoaded }: VaultBondState,
  ) {
    const earningsByFrame = new Map<number, { income: bigint; returnPercent: number }>();
    if (!isLoaded) return earningsByFrame;

    const vaultEarnings = new Map<number, bigint | undefined>(
      frames.map(frame => [frame.frameId, frame.treasuryPool.vaultEarnings]),
    );
    const lots = new Map(bondLots.filter(lot => lot.vaultId === vaultId).map(lot => [lot.id, lot]));
    const history = new Map(bondHistory.filter(lot => lot.vaultId === vaultId).map(lot => [lot.bondLotId, lot]));
    for (const id of new Set([...lots.keys(), ...history.keys()])) {
      const lot = lots.get(id);
      const record = history.get(id);
      const earningsByFrame = new Map(
        dailyEarnings.filter(earning => earning.bondLotId === id).map(earning => [earning.frameId, earning]),
      );
      const createdFrame = record?.createdFrame ?? lot!.createdFrameId;
      const releaseFrame = record?.releaseFrame ?? lot?.releaseFrameId;
      const wasFlexible = lot?.isFlexible || record?.flexibilityHistory.some(change => change.isFlexible);

      for (const frame of frames) {
        const remaining = vaultEarnings.get(frame.frameId);
        if (remaining === undefined) continue;
        const earning = earningsByFrame.get(frame.frameId);
        if (earning) {
          if (earning.earningsDestination !== 'Vault') continue;
          const amount = earning.earningsMicrogons;
          if (amount == null || amount > remaining) vaultEarnings.set(frame.frameId, undefined);
          else vaultEarnings.set(frame.frameId, remaining - amount);
          continue;
        }
        if (frame.frameId <= createdFrame) continue;
        if (releaseFrame != null && frame.frameId >= releaseFrame) continue;
        if ((record?.earningsHistoryThroughFrame ?? -1) >= frame.frameId) continue;
        if (record?.flexibilityHistoryComplete && !wasFlexible) continue;
        vaultEarnings.set(frame.frameId, undefined);
      }
    }

    for (const frame of frames) {
      const earnings = vaultEarnings.get(frame.frameId);
      if (earnings === undefined) continue;
      if (frame.bitcoinFeeCouponValueUsed === undefined) continue;
      const income = earnings + frame.bitcoinFeeRevenue - frame.bitcoinFeeCouponValueUsed;
      earningsByFrame.set(frame.frameId, { income, returnPercent: getPercent(income, frame.securitization) });
    }
    return earningsByFrame;
  }

  public async loadPositions(args: VaultFinancialPositionArgs): Promise<VaultPosition[]> {
    const history = await this.vault.loadPublishedFinancialHistory();
    return this.createFinancialPositions({
      ...args,
      liveVault: this.vault.createdVault ?? undefined,
      capitalHistory: history.capital,
      revenueHistory: history.revenue,
      revenueCoverage: history.revenueCoverage,
    });
  }

  public static getFrameEarningsHistory({
    vaultId,
    stats,
    miningFrames,
    completedFrame,
    bonds,
    bondEarnings,
    pendingRevenueFrames,
    revenueHistory,
    revenueCoverage,
  }: {
    vaultId: number;
    stats: IAllVaultStats;
    miningFrames: Pick<MiningFrames, 'framesById' | 'getForTick'>;
    completedFrame: number;
    bonds: VaultBondState;
    bondEarnings: ReturnType<typeof getVaultBondEarnings>;
    pendingRevenueFrames: MyVault['pendingRevenueFrames'];
    revenueHistory: readonly IVaultRevenueEventsRecord[];
    revenueCoverage?: { fromBlock: number; throughBlock: number };
  }): IVaultFrameEarnings[] | undefined {
    const vaultStats = stats.vaultsById[vaultId];
    if (!vaultStats) return;

    const openedFrame = miningFrames.getForTick(vaultStats.openedTick);
    const frames = vaultStats.changesByFrame.filter(frame => frame.frameId <= completedFrame);
    const framesById = new Map(frames.map(frame => [frame.frameId, frame]));
    const firstRecordedFrame = Math.min(...framesById.keys());
    const earnings = this.getFrameEarnings(vaultId, frames, bonds);
    const pendingByFrame = new Map(pendingRevenueFrames.map(frame => [frame.frameId, frame.uncollectedEarnings]));
    const missedByFrame = new Map<number, bigint>();
    for (const event of revenueHistory) {
      if (event.source !== 'vaultBurn' || event.frameId === undefined) continue;
      missedByFrame.set(event.frameId, (missedByFrame.get(event.frameId) ?? 0n) + event.amount);
    }

    const rows: IVaultFrameEarnings[] = [];
    for (let frameId = openedFrame; frameId <= completedFrame; frameId++) {
      const frame = miningFrames.framesById[frameId];
      const nextFrame = miningFrames.framesById[frameId + 1];
      const backfill = stats.revenueBackfill;
      const isUnscanned = backfill && frameId >= backfill.throughFrame - 1 && frameId < backfill.nextFrame;
      const isKnownEmpty =
        !framesById.has(frameId) &&
        frameId <= stats.synchedToFrame &&
        !isUnscanned &&
        (vaultStats.baseline.feeRevenue === 0n || frameId > firstRecordedFrame);
      const income = earnings.get(frameId)?.income ?? (bonds.isLoaded && isKnownEmpty ? 0n : undefined);
      const row: IVaultFrameEarnings = {
        frameId,
        date: frame?.dateStart,
        earningsMicrogons: income,
        collectionStatus: 'unavailable',
      };
      const capital = framesById.get(frameId)?.securitization;
      if (income !== undefined && capital !== undefined && capital > 0n) {
        row.apy = calculateAnnualPercentageYield({
          startingValue: capital,
          endingValue: capital + income,
          periodDays: 1,
        });
      }
      rows.push(row);
      if (income === undefined) continue;
      if (income === 0n) {
        row.collectionStatus = 'none';
        continue;
      }
      if (!bondEarnings.pendingByFrame || !bondEarnings.missedByFrame) continue;

      const pending = (pendingByFrame.get(frameId) ?? 0n) - (bondEarnings.pendingByFrame.get(frameId) ?? 0n);
      const missed = (missedByFrame.get(frameId) ?? 0n) - (bondEarnings.missedByFrame.get(frameId) ?? 0n);
      if (pending < 0n || missed < 0n || pending + missed > income) continue;
      if (pending > 0n) {
        row.collectionStatus = 'waiting';
      } else if (missed > 0n) {
        row.collectionStatus = 'missed';
      } else if (pendingByFrame.has(frameId)) {
        // Retained runtime rows with zero pending revenue prove collection directly.
        row.collectionStatus = 'collected';
      } else {
        // A collect clears every pending frame. Prove the interval from this frame's
        // start through a settlement after its final payout, including any expiry.
        const settled = revenueHistory.some(event => {
          if (event.amount <= 0n || nextFrame?.firstBlockNumber == null || frame?.firstBlockNumber == null)
            return false;
          if (event.source === 'vaultBurn' && event.frameId !== frameId) return false;
          return (
            event.blockNumber >= nextFrame.firstBlockNumber &&
            revenueCoverage !== undefined &&
            revenueCoverage.fromBlock <= frame.firstBlockNumber &&
            revenueCoverage.throughBlock >= event.blockNumber
          );
        });
        if (settled) row.collectionStatus = 'collected';
      }
    }
    return rows.reverse();
  }

  public createFinancialPositions(
    args: Omit<VaultFinancialPositionArgs, 'account' | 'liveArgonotRateMicrogons'> & {
      account?: IArgonAccountBalance;
      liveVault?: Vault;
      liveArgonotRateMicrogons?: bigint;
      capitalHistory?: readonly IVaultCapitalHistoryRecord[];
      revenueHistory?: readonly IVaultRevenueEventsRecord[];
      revenueCoverage?: { fromBlock: number; throughBlock: number };
    },
  ): VaultPosition[] {
    let securitization = args.liveVault?.securitization;
    let committedMicronots = 0n;
    let walletHeldRevenue = 0n;
    let uncollectedRevenue = 0n;
    if (args.liveVault) {
      if (!args.account) throw new Error('Vault operator account is missing from the Argon wallet snapshot');

      securitization = args.account.microgonHolds
        .filter(hold => hold.id.type === 'Vaults' && hold.id.value.type === 'EnterVault')
        .reduce((sum, hold) => sum + hold.amount, 0n);
      walletHeldRevenue = args.account.microgonHolds
        .filter(hold => hold.id.type === 'Vaults' && hold.id.value.type === 'PendingCollect')
        .reduce((sum, hold) => sum + hold.amount, 0n);
      uncollectedRevenue = args.account.earnings?.available.vaultEarnings ?? walletHeldRevenue;
      committedMicronots = args.account.micronotHolds
        .filter(
          hold =>
            hold.id.type === 'Vaults' &&
            (hold.id.value.type === 'EnterVault' || hold.id.value.type === 'PendingCollect'),
        )
        .reduce((sum, hold) => sum + hold.amount, 0n);
    }

    const capitalHistory = args.capitalHistory ?? [];
    const vaultId = args.liveVault?.vaultId ?? capitalHistory[0]?.vaultId;
    if (vaultId === undefined) return [];

    const vaultCapitalHistory = capitalHistory.filter(record => record.vaultId === vaultId);
    const hasClosed = vaultCapitalHistory.some(record => record.eventType === 'closed');
    if (!args.liveVault && !hasClosed) return [];

    const revenueHistory = args.revenueHistory ?? [];
    const label =
      (args.liveVault ? this.vault.vaults.operatorNamesByVaultId[vaultId] : undefined) ?? `Vault ${vaultId}`;
    const value = calculateVaultPositionValue({
      securitization,
      capitalHistory: vaultCapitalHistory,
      collectedRevenue: revenueHistory.filter(record => record.source === 'vaultCollect'),
    });
    const bondEarnings = getVaultBondEarnings(
      this.bonds.data,
      vaultId,
      this.bonds.lastFinalizedCompletedFrameId,
      revenueHistory,
      args.revenueCoverage,
      this.vault.pendingRevenueFrames,
    );
    let paidIncome: bigint | undefined;
    if (bondEarnings.collectedEarnings !== undefined) paidIncome = value.paidIncome - bondEarnings.collectedEarnings;
    const hasCompleteAttribution =
      bondEarnings.isComplete && (bondEarnings.pendingEarnings ?? 0n) <= uncollectedRevenue;
    let lifecycle: IVaultFinancialPosition['lifecycle'] = 'completed';
    if (args.liveVault && !args.liveVault.isClosed) {
      lifecycle = 'active';
    } else if (value.remainingPrincipal > 0n) {
      lifecycle = 'releasing';
    }

    const created = vaultCapitalHistory.find(record => record.eventType === 'created');
    const finalCapitalEvent = vaultCapitalHistory.at(-1);
    const endedAt = lifecycle === 'completed' ? finalCapitalEvent?.blockTime : undefined;
    const hasCompleteLifecycleTiming = lifecycle !== 'completed' || endedAt !== undefined;
    const capitalFlows: ICapitalFlow[] = [];
    let hasCompleteCapitalTiming = true;
    for (const [index, amount] of value.capitalDeltas.entries()) {
      if (amount === 0n) continue;

      const occurredAt = vaultCapitalHistory[index]?.blockTime;
      if (occurredAt) {
        capitalFlows.push({ amount, occurredAt });
      } else {
        hasCompleteCapitalTiming = false;
      }
    }
    capitalFlows.sort((left, right) => new Date(left.occurredAt).getTime() - new Date(right.occurredAt).getTime());
    const hasCompleteCapitalHistory = value.hasCompleteCapitalHistory;
    const dailyHistory = this.getVaultDailyReturns(vaultId, args.liveVault, vaultCapitalHistory);
    let performanceEndingCapital: bigint | undefined;
    if (value.settledPrincipalValue !== undefined) {
      performanceEndingCapital =
        value.currentValue +
        uncollectedRevenue +
        value.settledPrincipalValue +
        value.paidIncome -
        bondEarnings.totalEarnings;
    }
    const positions: VaultPosition[] = [
      createFinancialPosition(
        'vault',
        {
          id: `vault:${vaultId}`,
          label,
          lifecycle,
          startedAt: hasCompleteLifecycleTiming ? (created?.blockTime ?? args.liveVault?.openedDate) : undefined,
          endedAt,
          capitalFlows:
            hasCompleteCapitalHistory && hasCompleteCapitalTiming && hasCompleteLifecycleTiming
              ? capitalFlows
              : undefined,
          dailyReturns: dailyHistory?.returns ?? null,
          dailyReturnPeriodDays: dailyHistory?.periodDays,
          vaultId,
          vault: args.liveVault,
          securitization: securitization ?? value.remainingPrincipal,
          uncollectedRevenue,
          capitalHistory: vaultCapitalHistory,
          frameCapital: this.vault.vaults.stats?.vaultsById[vaultId]?.changesByFrame.map(
            ({ frameId, securitization, argonotSecuritizationMicronots }) => ({
              frameId,
              securitization,
              argonotSecuritizationMicronots,
            }),
          ),
          revenueHistory,
          frameEarnings: this.vault.vaults.stats
            ? VaultFinancials.getFrameEarningsHistory({
                vaultId,
                stats: this.vault.vaults.stats,
                miningFrames: this.vault.vaults.miningFrames,
                completedFrame: this.bonds.lastFinalizedCompletedFrameId,
                bonds: this.bonds.data,
                bondEarnings,
                pendingRevenueFrames: this.vault.pendingRevenueFrames,
                revenueHistory,
                revenueCoverage: args.revenueCoverage,
              })
            : undefined,
          returnIsComplete: hasCompleteAttribution,
          performanceEndingCapital,
        },
        { ...value, currentValue: value.currentValue + walletHeldRevenue, paidIncome },
      ),
    ];

    if (committedMicronots > 0n) {
      positions.push(
        createFinancialPosition('vault-balance', {
          id: `vault:${vaultId}:committed-argonot`,
          label: 'Staked ARGNOT',
          lifecycle: 'held',
          currentValue:
            (args.liveArgonotRateMicrogons ?? 0n) > 0n
              ? Currency.convertMicronotToMicrogonAtPrice(committedMicronots, args.liveArgonotRateMicrogons ?? 0n)
              : undefined,
          asset: 'ARGNOT',
          amount: committedMicronots,
        }),
      );
    }

    return positions;
  }

  public async loadCollectionReturns(
    collections: readonly IAccountCollectionRecord[],
    account: string,
  ): Promise<IFinancialCollectionReturn[]> {
    const history = await this.vault.loadPublishedFinancialHistory();
    const cutoffs = collectionCutoffs(collections, account, ['vaultEarnings']);

    return recentReturnCheckpoints(cutoffs, collection => {
      const snapshot: IFinancialCollectionReturn = { categories: ['vaultEarnings'], collection };
      const frame = collectionFrame(collection, this.vault.vaults.miningFrames.frames);
      if (frame === undefined) return snapshot;

      const capital = history.capital.filter(event => isBeforeCollection(event, collection));
      const created = capital[0];
      if (created?.eventType !== 'created') return snapshot;
      if (!created.blockTime) return snapshot;

      const coverage = history.revenueCoverage;
      if (!coverage) return snapshot;
      if (coverage.fromBlock > created.blockNumber) return snapshot;
      if (coverage.throughBlock < collection.blockNumber) return snapshot;

      const revenue = history.revenue.filter(event => isBeforeCollection(event, collection));
      const vaultBondIds = new Set([
        ...this.bonds.data.bondLots.filter(bond => bond.vaultId === created.vaultId).map(bond => bond.id),
        ...this.bonds.data.bondHistory.filter(bond => bond.vaultId === created.vaultId).map(bond => bond.bondLotId),
      ]);
      const expiredIncome = new Map<number, bigint>();
      for (const event of revenue) {
        if (event.source !== 'vaultBurn') continue;
        if (event.frameId === undefined) continue;

        let bondShare = 0n;
        for (const earning of this.bonds.data.dailyEarnings) {
          if (earning.frameId !== event.frameId || earning.earningsDestination !== 'Vault') continue;
          if (earning.programType !== 'Vault' || !vaultBondIds.has(earning.bondLotId)) continue;

          const settlement = revenue.find(
            item =>
              item.blockNumber >= earning.payoutBlockNumber &&
              (item.source === 'vaultCollect' || item.frameId === earning.frameId),
          );
          if (settlement?.id !== event.id) continue;
          if (earning.earningsMicrogons == null) return snapshot;
          bondShare += earning.earningsMicrogons;
        }

        if (bondShare > event.amount) return snapshot;
        expiredIncome.set(event.frameId, (expiredIncome.get(event.frameId) ?? 0n) + event.amount - bondShare);
      }

      const closed = capital.find(event => event.eventType === 'closed');
      let throughFrame = frame - 1;
      if (closed) {
        const closingFrame = collectionFrame(
          { blockNumber: closed.blockNumber },
          this.vault.vaults.miningFrames.frames,
        );
        if (closingFrame === undefined) return snapshot;
        throughFrame = Math.min(throughFrame, closingFrame);
      }

      const vaultStats = this.vault.vaults.stats?.vaultsById[created.vaultId] ?? this.vault.data.stats;
      if (!vaultStats) return snapshot;

      const earned = VaultFinancials.getFrameEarnings(created.vaultId, vaultStats.changesByFrame, this.bonds.data);
      const incomeByFrame = new Map<number, bigint>();
      for (const [earnedFrame, earnings] of earned) {
        if (earnedFrame > throughFrame) continue;
        if (earnings.income === undefined) return snapshot;
        incomeByFrame.set(earnedFrame, earnings.income - (expiredIncome.get(earnedFrame) ?? 0n));
      }
      const collectedIncome = allocateCollectedFrameIncome({
        incomeByFrame,
        settlements: cutoffs.slice(0, cutoffs.indexOf(collection) + 1),
        category: 'vaultEarnings',
        frames: this.vault.vaults.miningFrames.frames,
      });
      if (!collectedIncome) return snapshot;

      const daily = this.getVaultDailyReturns(created.vaultId, this.vault.createdVault ?? undefined, capital, {
        throughFrame,
        expiredIncome,
        collectedIncome,
      });
      if (!daily) return snapshot;

      const openingFrame = this.vault.vaults.miningFrames.getForTick(vaultStats.openedTick);
      if (openingFrame === undefined) return snapshot;
      if (daily.periodDays !== Math.max(0, throughFrame - openingFrame)) return snapshot;

      const value = calculateVaultPositionValue({
        capitalHistory: capital,
        collectedRevenue: [],
      });
      if (value.investedCost === undefined || value.investedCost <= 0n) return snapshot;
      if (capital.some(event => !event.blockTime)) return snapshot;

      snapshot.investments = [
        {
          positionId: `vault:${created.vaultId}`,
          startingDate: created.blockTime,
          endingDate: value.remainingPrincipal === 0n ? capital.at(-1)!.blockTime! : collection.blockTime,
          startingCapital: value.investedCost,
          endingCapital:
            value.investedCost + daily.returns.reduce((sum, day) => sum + day.endingCapital - day.startingCapital, 0n),
          capitalFlows: value.capitalDeltas.map((amount, index) => ({ amount, occurredAt: capital[index].blockTime! })),
          dailyReturns: daily.returns,
          dailyReturnPeriodDays: daily.periodDays,
        },
      ];
      return snapshot;
    });
  }

  private getVaultDailyReturns(
    vaultId: number,
    liveVault: Vault | undefined,
    capitalHistory: readonly IVaultCapitalHistoryRecord[],
    cutoff?: {
      throughFrame: number;
      expiredIncome: ReadonlyMap<number, bigint>;
      collectedIncome: ReadonlyMap<number, bigint>;
    },
  ): { returns: IAggregateReturnInput[]; periodDays?: number } | null {
    if (capitalHistory.some(record => record.eventType === 'capitalLost')) return null;

    const stats = this.vault.vaults.stats;
    if (!stats) return null;
    const vaultStats = stats.vaultsById[vaultId] ?? this.vault.data.stats;
    if (!vaultStats) return null;

    const openedFrame = this.vault.vaults.miningFrames.getForTick(liveVault?.openedTick ?? vaultStats.openedTick);
    if (openedFrame === undefined) return null;

    let throughFrame = Math.min(stats.synchedToFrame, this.bonds.lastFinalizedCompletedFrameId);
    if (cutoff) {
      throughFrame = Math.min(throughFrame, cutoff.throughFrame);
    } else if (!liveVault || liveVault.isClosed) {
      throughFrame = Math.min(throughFrame, vaultStats.changesByFrame[0]?.frameId ?? openedFrame);
    }
    const backfill = stats.revenueBackfill;
    if (backfill) {
      const firstUnscannedFrame = backfill.throughFrame - 1;
      const lastUnscannedFrame = backfill.nextFrame - 1;
      if (firstUnscannedFrame <= throughFrame && lastUnscannedFrame > openedFrame) {
        throughFrame = firstUnscannedFrame - 1;
        if (throughFrame <= openedFrame) return null;
      }
    }
    if (throughFrame <= openedFrame) return { returns: [], periodDays: 0 };

    const frames = vaultStats.changesByFrame
      .filter(frame => frame.frameId > openedFrame && frame.frameId <= throughFrame)
      .sort((left, right) => left.frameId - right.frameId);
    const earnings = VaultFinancials.getFrameEarnings(vaultId, frames, this.bonds.data);
    const returns: IAggregateReturnInput[] = [];
    let verifiedThroughFrame = throughFrame;
    for (const frame of frames) {
      const income = earnings.get(frame.frameId)?.income;
      if (income === undefined || frame.securitization <= 0n) {
        verifiedThroughFrame = frame.frameId - 1;
        break;
      }
      const paidIncome = cutoff?.collectedIncome.get(frame.frameId) ?? income;
      returns.push({ startingCapital: frame.securitization, endingCapital: frame.securitization + paidIncome });
    }
    if (verifiedThroughFrame <= openedFrame) return null;
    return {
      returns,
      periodDays: verifiedThroughFrame - openedFrame,
    };
  }
}
