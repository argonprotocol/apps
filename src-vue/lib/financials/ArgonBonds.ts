import {
  BondLot,
  calculatePrincipalPositionValue,
  Currency,
  TreasuryBonds,
  type CollectAmounts,
  type IAggregateReturnInput,
} from '@argonprotocol/apps-core';
import {
  createFinancialPosition,
  type IBondFinancialPosition,
  type IFinancialPositionSource,
  type IFinancialCollectionReturn,
} from '../../interfaces/IFinancialPosition.ts';
import { getBondEarnings, isNewUnparticipatedBond } from '../BondEarnings.ts';
import type { IBondEarningsRecord } from '../db/BondEarningsTable.ts';
import type { IBondLotHistoryRecord } from '../db/BondLotHistoryTable.ts';
import type { ArgonBonds } from '../ArgonBonds.ts';
import type { IArgonAccountBalance } from '../WalletsForArgon.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import type { MyVault } from '../MyVault.ts';
import { collectionCutoffs, collectionFrame, isBeforeCollection, recentReturnCheckpoints } from './collections.ts';

type ArgonBondFinancialPositionArgs = {
  account: IArgonAccountBalance;
  liveArgonotRateMicrogons?: bigint;
  collections?: readonly IAccountCollectionRecord[];
};

type ArgonBondPositionData = {
  bondLots?: readonly BondLot[];
  historyRecords?: readonly IBondLotHistoryRecord[];
  dailyEarnings?: readonly IBondEarningsRecord[];
  completedFrame?: number;
  liveArgonotRateMicrogons?: bigint;
  frameDates: ReadonlyMap<number, Date>;
  collections?: readonly IAccountCollectionRecord[];
  withheldToDate?: CollectAmounts;
};

export class ArgonBondsFinancials
  implements IFinancialPositionSource<ArgonBondFinancialPositionArgs, IBondFinancialPosition>
{
  constructor(private readonly bonds: ArgonBonds) {}

  public async loadPositions(args: ArgonBondFinancialPositionArgs): Promise<IBondFinancialPosition[]> {
    const treasuryMicrogons = args.account.microgonHolds
      .filter(hold => hold.id.type === 'Treasury')
      .reduce((sum, hold) => sum + hold.amount, 0n);
    const treasuryMicronots = args.account.micronotHolds
      .filter(hold => hold.id.type === 'Treasury')
      .reduce((sum, hold) => sum + hold.amount, 0n);
    const released = new Set(
      this.bonds.data.bondHistory
        .filter(record => record.releaseBlockHash !== undefined)
        .map(record => this.bondKey(record.accountId, record.programType, record.bondLotId)),
    );
    const bondLots = this.bonds.data.bondLots.filter(
      lot => !released.has(this.bondKey(lot.owner, lot.programType, lot.id)),
    );
    const totals = BondLot.getTotals(bondLots);
    const overdueAmbiguity = bondLots.some(
      lot => lot.isReleasing && lot.releaseFrameId !== null && lot.releaseFrameId <= this.bonds.data.currentFrameId,
    );
    const detail = overdueAmbiguity ? '; an overdue release has no verified close event or hold transition' : '';
    if (treasuryMicrogons !== totals.totalBondMicrogons) {
      throw new Error(`ARGN Treasury holds do not match live bond principal for ${args.account.address}${detail}`);
    }
    if (treasuryMicronots !== totals.totalArgonotBondMicronots) {
      throw new Error(`ARGNOT Treasury holds do not match live bond principal for ${args.account.address}${detail}`);
    }

    const frameIds = new Set<number>();
    for (const lot of bondLots) frameIds.add(lot.createdFrameId);
    for (const record of this.bonds.data.bondHistory) frameIds.add(record.createdFrame);
    const frameDates = new Map(
      [...frameIds].map(frameId => [frameId, this.bonds.miningFrames.getFrameDate(frameId)] as const),
    );

    const completedFrame = this.bonds.lastFinalizedCompletedFrameId;

    const positions = this.createFinancialPositions({
      ...args,
      bondLots,
      historyRecords: this.bonds.data.bondHistory,
      dailyEarnings: this.bonds.data.dailyEarnings,
      completedFrame,
      frameDates,
      withheldToDate: args.account.earnings?.collectionEstimateBasis.withheldToDate,
    });

    if (this.bonds.data.historyError) {
      for (const position of positions) {
        if (position.lifecycle !== 'completed') position.returnIsComplete = false;
      }
    }

    return positions;
  }

  public createFinancialPositions({
    bondLots = [],
    historyRecords = [],
    dailyEarnings = [],
    completedFrame,
    liveArgonotRateMicrogons,
    frameDates,
    collections = [],
    withheldToDate,
  }: ArgonBondPositionData): IBondFinancialPosition[] {
    const positions: IBondFinancialPosition[] = [];
    const liveBondKeys = new Set(bondLots.map(bondLot => this.bondKey(bondLot.owner, bondLot.programType, bondLot.id)));
    const currentArgonotRateMicrogons = liveArgonotRateMicrogons ?? 0n;
    const canValueArgonot = currentArgonotRateMicrogons > 0n;
    const historyByLot = new Map(
      historyRecords.map(record => [this.bondKey(record.accountId, record.programType, record.bondLotId), record]),
    );
    for (const bondLot of bondLots) {
      const startedAt = frameDates.get(bondLot.createdFrameId);
      const lifecycle = bondLot.isReleasing ? 'releasing' : 'active';

      if (bondLot.programType === 'Vault') {
        const key = this.bondKey(bondLot.owner, bondLot.programType, bondLot.id);
        positions.push(
          this.createVaultBondPosition({
            value: bondLot,
            history: historyByLot.get(key),
            frameDates,
            dailyEarnings,
            completedFrame,
            collections,
            withheldToDate,
          }),
        );
        continue;
      }

      const nativePrincipal = bondLot.principalMicronots ?? 0n;
      const history = historyByLot.get(this.bondKey(bondLot.owner, bondLot.programType, bondLot.id));
      const entryArgonotRateMicrogons = history?.entryArgonotRateMicrogons;
      const value = calculatePrincipalPositionValue({
        nativeAsset: 'ARGNOT',
        nativePrincipal,
        cumulativeEarnings: bondLot.cumulativeEarnings,
        lifecycle,
        entryArgonotPrice: entryArgonotRateMicrogons,
        currentArgonotPrice: canValueArgonot ? currentArgonotRateMicrogons : undefined,
      });
      const { earnings, dailyReturns, dailyReturnPeriodDays } = this.getBondReturnHistory({
        bond: bondLot,
        history,
        dailyEarnings,
        investedCost: value.investedCost,
        completedFrame,
        collections,
        withheldToDate,
      });
      value.paidIncome = earnings.lifetimeEarnings ?? value.paidIncome;
      let returnIsComplete = history?.earningsComplete !== false;
      if (history && history.nativePrincipal !== nativePrincipal) returnIsComplete = false;
      if (!earnings.attributionIsComplete) returnIsComplete = false;
      positions.push(
        createFinancialPosition(
          'bond',
          {
            id: this.bondPositionId(bondLot),
            label: 'ARGNOT bond',
            lifecycle,
            startedAt,
            bondLot,
            nativeAsset: 'ARGNOT',
            nativePrincipal,
            returnIsComplete,
            dailyReturns,
            dailyReturnPeriodDays,
            entryArgonotRateMicrogons,
            currentArgonotRateMicrogons: canValueArgonot ? currentArgonotRateMicrogons : undefined,
          },
          value,
        ),
      );
    }

    for (const record of historyRecords) {
      if (!record.releaseBlockHash) continue;
      if (liveBondKeys.has(this.bondKey(record.accountId, record.programType, record.bondLotId))) continue;

      const isArgonot = record.programType === 'Argonot';
      if (!isArgonot) {
        positions.push(
          this.createVaultBondPosition({
            value: record,
            history: record,
            frameDates,
            dailyEarnings,
            completedFrame,
            collections,
            withheldToDate,
          }),
        );
        continue;
      }
      const value = calculatePrincipalPositionValue({
        nativeAsset: record.nativeAsset,
        nativePrincipal: record.nativePrincipal,
        cumulativeEarnings: record.cumulativeEarningsMicrogons ?? 0n,
        lifecycle: 'completed',
        entryArgonotPrice: record.entryArgonotRateMicrogons,
        closingArgonotPrice: record.closingArgonotRateMicrogons,
      });
      const { earnings, dailyReturns, dailyReturnPeriodDays } = this.getBondReturnHistory({
        bond: record,
        history: record,
        dailyEarnings,
        investedCost: value.investedCost,
        completedFrame,
        collections,
        withheldToDate,
      });
      value.paidIncome = earnings.lifetimeEarnings ?? value.paidIncome;
      positions.push(
        createFinancialPosition(
          'bond',
          {
            id: this.bondPositionId(record),
            label: 'ARGNOT bond',
            lifecycle: 'completed',
            startedAt: record.purchaseBlockTime ?? frameDates.get(record.createdFrame),
            endedAt: record.releaseBlockTime,
            history: record,
            nativeAsset: record.nativeAsset,
            nativePrincipal: record.nativePrincipal,
            returnIsComplete: record.earningsComplete !== false && earnings.attributionIsComplete,
            dailyReturns,
            dailyReturnPeriodDays,
            entryArgonotRateMicrogons: record.entryArgonotRateMicrogons,
            closingArgonotRateMicrogons: record.closingArgonotRateMicrogons,
          },
          value,
        ),
      );
    }

    return positions;
  }

  public getCollectionReturns(
    collections: readonly IAccountCollectionRecord[],
    vault: Awaited<ReturnType<MyVault['loadPublishedFinancialHistory']>>,
  ): IFinancialCollectionReturn[] {
    const snapshots: IFinancialCollectionReturn[] = [];
    const { bondHistory, bondLots } = this.bonds.data;
    const accounts = new Set(bondHistory.map(bond => bond.accountId));
    for (const lot of bondLots) accounts.add(lot.owner);

    for (const collection of collections) {
      if (collection.amounts.bondEarnings > 0n || collection.amounts.stakeEarnings > 0n) {
        accounts.add(collection.account);
      }
    }

    for (const account of accounts) {
      for (const category of ['bondEarnings', 'stakeEarnings'] as const) {
        const cutoffs = collectionCutoffs(collections, account, [category]);
        const returns = recentReturnCheckpoints(cutoffs, collection => {
          const investments = this.getCollectedInvestments({ collection, category, collections, vault });
          const snapshot: IFinancialCollectionReturn = { categories: [category], collection };
          if (investments !== undefined) snapshot.investments = investments;
          return snapshot;
        });

        snapshots.push(...returns);
      }
    }

    return snapshots;
  }

  private getCollectedInvestments({
    collection,
    category,
    collections,
    vault,
  }: {
    collection: IAccountCollectionRecord;
    category: 'bondEarnings' | 'stakeEarnings';
    collections: readonly IAccountCollectionRecord[];
    vault: Awaited<ReturnType<MyVault['loadPublishedFinancialHistory']>>;
  }): IFinancialCollectionReturn['investments'] {
    const frame = collectionFrame(collection, this.bonds.miningFrames.frames);
    if (frame === undefined) return;

    const account = collection.account;
    const programType = category === 'bondEarnings' ? 'Vault' : 'Argonot';
    const { bondHistory, bondLots, dailyEarnings } = this.bonds.data;
    const history = bondHistory.filter(bond => bond.accountId === account && bond.programType === programType);
    const records = dailyEarnings.filter(
      record =>
        record.accountId === account &&
        record.programType === programType &&
        record.payoutBlockNumber <= collection.blockNumber,
    );

    // A bounded Collect can leave indexed income unpaid; do not guess which lots were paid.
    const funded = records.filter(record => record.earningsDestination === 'Collect');
    if (funded.some(record => record.earningsMicrogons == null)) return;
    const fundedIncome = funded.reduce((sum, record) => sum + record.earningsMicrogons!, 0n);
    const collectedIncome = collections
      .filter(receipt => receipt.account === account && isBeforeCollection(receipt, collection))
      .reduce((sum, receipt) => sum + receipt.amounts[category] + (receipt.withheld?.[category] ?? 0n), 0n);
    if (fundedIncome !== collectedIncome) return;

    const settlements = collectionCutoffs(collections, account, [category]).filter(receipt =>
      isBeforeCollection(receipt, collection),
    );
    const netIndexedEarnings = this.allocateCollectionIncome(funded, settlements, category);
    if (!netIndexedEarnings) return;

    const missingLotHistory = bondLots.some(
      lot =>
        lot.owner === account &&
        lot.programType === programType &&
        lot.createdFrameId < frame &&
        !history.some(bond => bond.bondLotId === lot.id),
    );
    if (missingLotHistory) return;

    const investments: NonNullable<IFinancialCollectionReturn['investments']>[number][] = [];
    for (const bond of history) {
      if (bond.createdFrame >= frame) continue;
      if (
        bond.purchaseBlockNumber !== undefined &&
        !isBeforeCollection(
          { blockNumber: bond.purchaseBlockNumber, extrinsicIndex: bond.purchaseExtrinsicIndex },
          collection,
        )
      )
        continue;

      const investment = this.createCollectedBondInvestment({
        bond,
        collection,
        frame,
        records,
        netIndexedEarnings,
        vault,
      });
      if (!investment) return;
      investments.push(investment);
    }
    return investments;
  }

  private allocateCollectionIncome(
    funded: readonly IBondEarningsRecord[],
    settlements: readonly IAccountCollectionRecord[],
    category: 'bondEarnings' | 'stakeEarnings',
  ): Map<IBondEarningsRecord, bigint> | undefined {
    const netIndexedEarnings = new Map<IBondEarningsRecord, bigint>();
    for (const [index, settlement] of settlements.entries()) {
      const withheld = settlement.withheld?.[category] ?? 0n;
      if (withheld === 0n) continue;

      const previous = settlements[index - 1];
      const interval = funded.filter(record => {
        if (record.payoutBlockNumber > settlement.blockNumber) return false;
        return !previous || record.payoutBlockNumber > previous.blockNumber;
      });
      if (interval.some(record => record.earningsMicrogons == null)) return;
      const gross = interval.reduce((sum, record) => sum + record.earningsMicrogons!, 0n);
      // A bounded settlement cannot identify which lots received its reduction.
      if (gross !== settlement.amounts[category] + withheld) return;

      const weights = new Map(interval.map((record, recordIndex) => [recordIndex, record.earningsMicrogons!]));
      const allocation = TreasuryBonds.allocateIndexedEarnings(settlement.amounts[category], weights);
      for (const [recordIndex, income] of allocation) netIndexedEarnings.set(interval[recordIndex], income);
    }
    return netIndexedEarnings;
  }

  private createCollectedBondInvestment({
    bond,
    collection,
    frame,
    records,
    netIndexedEarnings,
    vault,
  }: {
    bond: IBondLotHistoryRecord;
    collection: IAccountCollectionRecord;
    frame: number;
    records: readonly IBondEarningsRecord[];
    netIndexedEarnings: ReadonlyMap<IBondEarningsRecord, bigint>;
    vault: Awaited<ReturnType<MyVault['loadPublishedFinancialHistory']>>;
  }): NonNullable<IFinancialCollectionReturn['investments']>[number] | undefined {
    const released =
      bond.releaseBlockNumber !== undefined &&
      isBeforeCollection(
        { blockNumber: bond.releaseBlockNumber, extrinsicIndex: bond.releaseExtrinsicIndex },
        collection,
      );
    let throughFrame = frame - 1;
    if (released) throughFrame = Math.min(throughFrame, bond.releaseFrame! - 1);

    let basis = bond.nativePrincipal;
    if (bond.nativeAsset === 'ARGNOT') {
      basis = Currency.convertMicronotToMicrogonAtPrice(bond.nativePrincipal, bond.entryArgonotRateMicrogons ?? 0n);
    }
    if (basis <= 0n) return;
    if ((bond.earningsHistoryThroughFrame ?? -1) < throughFrame) return;
    if (bond.programType === 'Vault' && !bond.flexibilityHistoryComplete) return;

    const daily = records.filter(record => record.bondLotId === bond.bondLotId && record.frameId <= throughFrame);
    if (daily.some(record => record.earningsMicrogons == null)) return;

    const dailyReturns: IAggregateReturnInput[] = [];
    for (const record of daily) {
      let income = netIndexedEarnings.get(record) ?? record.earningsMicrogons!;
      if (record.earningsDestination === 'Vault') {
        if (bond.vaultId !== vault.capital[0]?.vaultId) return;
        if (!vault.revenueCoverage) return;
        if (vault.revenueCoverage.fromBlock > record.payoutBlockNumber) return;
        if (vault.revenueCoverage.throughBlock < collection.blockNumber) return;

        const settlement = vault.revenue.find(
          event =>
            event.blockNumber >= record.payoutBlockNumber &&
            (event.source === 'vaultCollect' || event.frameId === record.frameId),
        );
        if (!settlement || settlement.source !== 'vaultCollect' || !isBeforeCollection(settlement, collection))
          income = 0n;
      }
      dailyReturns.push({ startingCapital: basis, endingCapital: basis + income });
    }
    const totalIncome = dailyReturns.reduce((sum, day) => sum + day.endingCapital - day.startingCapital, 0n);
    return {
      positionId: this.bondPositionId(bond),
      startingDate: bond.purchaseBlockTime ?? this.bonds.miningFrames.getFrameDate(bond.createdFrame),
      endingDate: released ? bond.releaseBlockTime! : collection.blockTime,
      startingCapital: basis,
      endingCapital: basis + totalIncome,
      dailyReturns,
      dailyReturnPeriodDays: Math.max(0, throughFrame - bond.createdFrame),
    };
  }

  private createVaultBondPosition({
    value,
    history,
    frameDates,
    dailyEarnings = [],
    completedFrame,
    collections = [],
    withheldToDate,
  }: Pick<
    ArgonBondPositionData,
    'frameDates' | 'dailyEarnings' | 'completedFrame' | 'collections' | 'withheldToDate'
  > & {
    value: BondLot | IBondLotHistoryRecord;
    history?: IBondLotHistoryRecord;
  }): IBondFinancialPosition {
    const bondLot = value instanceof BondLot ? value : undefined;
    const lotId = bondLot?.id ?? history!.bondLotId;
    const nativePrincipal = bondLot?.principalMicrogons ?? history!.nativePrincipal;

    let lifecycle: IBondFinancialPosition['lifecycle'] = 'completed';
    if (bondLot) lifecycle = bondLot.isReleasing ? 'releasing' : 'active';

    const { earnings, dailyReturns, dailyReturnPeriodDays } = this.getBondReturnHistory({
      bond: value,
      history,
      dailyEarnings,
      investedCost: nativePrincipal,
      completedFrame,
      collections,
      withheldToDate,
    });

    const historyIsComplete = history?.flexibilityHistoryComplete === true && history.earningsComplete !== false;
    let returnIsComplete = historyIsComplete && earnings.attributionIsComplete;

    if (earnings.isNewUnparticipatedBond) returnIsComplete = true;

    if (history && history.nativePrincipal !== nativePrincipal) {
      returnIsComplete = false;
    }

    if (!bondLot && history?.releaseBlockNumber === undefined) {
      returnIsComplete = false;
    }

    const source = value instanceof BondLot ? { bondLot: value } : { history: value };
    return createFinancialPosition(
      'bond',
      {
        id: this.bondPositionId(value),
        label: value.vaultId == null ? 'Vault bond' : `Vault ${value.vaultId} bond`,
        lifecycle,
        startedAt: history?.purchaseBlockTime ?? frameDates.get(bondLot?.createdFrameId ?? history!.createdFrame),
        endedAt: bondLot ? undefined : history?.releaseBlockTime,
        ...source,
        returnIsComplete,
        dailyReturns,
        dailyReturnPeriodDays,
        nativeAsset: 'ARGN',
        nativePrincipal,
      },
      calculatePrincipalPositionValue({
        nativeAsset: 'ARGN',
        nativePrincipal,
        cumulativeEarnings: earnings.lifetimeEarnings ?? 0n,
        lifecycle,
      }),
    );
  }

  private getBondReturnHistory({
    bond,
    history,
    dailyEarnings,
    investedCost,
    completedFrame,
    collections,
    withheldToDate,
  }: {
    bond: BondLot | IBondLotHistoryRecord;
    history?: IBondLotHistoryRecord;
    dailyEarnings: readonly IBondEarningsRecord[];
    investedCost?: bigint;
    completedFrame?: number;
    collections: readonly IAccountCollectionRecord[];
    withheldToDate?: CollectAmounts;
  }) {
    const accountId = bond instanceof BondLot ? bond.owner : bond.accountId;
    const bondLotId = bond instanceof BondLot ? bond.id : bond.bondLotId;
    const lotKey = this.bondKey(accountId, bond.programType, bondLotId);
    const records = dailyEarnings.filter(
      record => this.bondKey(record.accountId, record.programType, record.bondLotId) === lotKey,
    );
    const liveLot = bond instanceof BondLot ? bond : undefined;
    const isNewUnparticipated = isNewUnparticipatedBond(liveLot, history, records, completedFrame);
    const hasPublishedEarnings =
      history?.earningsHistoryThroughFrame !== undefined &&
      history.cumulativeEarningsMicrogons !== undefined &&
      history.participatedFrames !== undefined;

    // Live counters can advance before the next finalized daily publication.
    let earningsLot = liveLot;
    let earningsThroughFrame = completedFrame;
    if (hasPublishedEarnings && !isNewUnparticipated) {
      earningsLot = undefined;
      earningsThroughFrame = history.earningsHistoryThroughFrame;
    }
    const earnings = getBondEarnings(earningsLot, history, records, earningsThroughFrame);
    if (hasPublishedEarnings && !earnings.isComplete) earnings.attributionIsComplete = false;

    const category = bond.programType === 'Vault' ? 'bondEarnings' : 'stakeEarnings';
    const settlements = collectionCutoffs(collections, accountId, [category]);
    const funded = dailyEarnings.filter(
      record =>
        record.accountId === accountId &&
        record.programType === bond.programType &&
        record.earningsDestination === 'Collect',
    );
    const hasIndexedIncome = records.some(record => record.earningsDestination === 'Collect');
    let netIndexedEarnings: Map<IBondEarningsRecord, bigint> | undefined = new Map();
    if (hasIndexedIncome) netIndexedEarnings = this.allocateCollectionIncome(funded, settlements, category);
    const recordedWithholding = settlements.reduce(
      (sum, settlement) => sum + (settlement.withheld?.[category] ?? 0n),
      0n,
    );
    const withholdingIsComplete =
      !hasIndexedIncome || !withheldToDate || recordedWithholding === withheldToDate[category];
    if (!netIndexedEarnings || !withholdingIsComplete) {
      earnings.lifetimeEarnings = undefined;
      earnings.attributionIsComplete = false;
      earnings.isComplete = false;
    } else if (earnings.lifetimeEarnings !== undefined) {
      for (const record of records) {
        const net = netIndexedEarnings.get(record);
        if (net !== undefined) earnings.lifetimeEarnings -= record.earningsMicrogons! - net;
      }
    }

    let dailyReturns: IAggregateReturnInput[] | null = null;
    // Current lot earnings can advance before their finalized daily history is published.
    let finalizedRecords = records;
    let verifiedThroughFrame = history?.earningsHistoryThroughFrame;
    if (history?.releaseFrame !== undefined && verifiedThroughFrame !== undefined) {
      verifiedThroughFrame = Math.min(verifiedThroughFrame, history.releaseFrame - 1);
    }
    if (verifiedThroughFrame !== undefined) {
      finalizedRecords = records.filter(record => record.frameId <= verifiedThroughFrame);
    }
    let hasVerifiedHistory = history !== undefined && verifiedThroughFrame !== undefined;
    if (history?.earningsComplete === false) hasVerifiedHistory = false;
    if (!netIndexedEarnings || !withholdingIsComplete) hasVerifiedHistory = false;
    if (history?.programType === 'Vault' && !history.flexibilityHistoryComplete) hasVerifiedHistory = false;
    if (
      bond instanceof BondLot &&
      history &&
      history.nativePrincipal !== (bond.principalMicrogons ?? bond.principalMicronots)
    ) {
      hasVerifiedHistory = false;
    }
    if (finalizedRecords.some(record => record.earningsMicrogons == null)) hasVerifiedHistory = false;
    const isBeforeFirstFinalizedPayout =
      bond instanceof BondLot && completedFrame !== undefined && bond.createdFrameId >= completedFrame;
    if (investedCost !== undefined && (hasVerifiedHistory || isBeforeFirstFinalizedPayout)) {
      dailyReturns = finalizedRecords.map(record => ({
        startingCapital: investedCost,
        endingCapital: investedCost + (netIndexedEarnings?.get(record) ?? record.earningsMicrogons!),
      }));
    }
    let dailyReturnPeriodDays: number | undefined;
    if (history && verifiedThroughFrame !== undefined) {
      dailyReturnPeriodDays = Math.max(0, verifiedThroughFrame - history.createdFrame);
    }
    return { earnings, dailyReturns, dailyReturnPeriodDays };
  }

  private bondPositionId(value: BondLot | IBondLotHistoryRecord): string {
    const id = value instanceof BondLot ? value.id : value.bondLotId;
    return `bond:${value instanceof BondLot ? value.owner : value.accountId}:${value.programType.toLowerCase()}:${id}`;
  }

  private bondKey(accountId: string, programType: BondLot['programType'], bondLotId: number): string {
    return `${accountId}:${programType}:${bondLotId}`;
  }
}
