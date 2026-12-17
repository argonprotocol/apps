import {
  accountCommitmentRewardShareAtFrame,
  calculatePerformanceReturn,
  collectCategories,
  Currency,
  emptyCollectAmounts,
  estimateCollectionPayout,
  NetworkConfig,
  previewAccountCommitmentChange,
  totalCollectArgons,
  type AccountCommitmentSnapshot,
  type AccountEarnings,
  type CollectCategory,
  type CommitmentTerms,
  type ICapitalFlow,
  type IPerformanceReturnInput,
  type MiningFrames,
} from '@argonprotocol/apps-core';
import type { IFinancialGroupSummary, IFinancialInvestmentPosition } from '../../interfaces/IFinancialPosition.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import { isBeforeCollection, positionCollectCategories } from './collections.ts';
import { compareCollectionLocations } from '../db/AccountCollectionsTable.ts';

/** The amounts and earning cutoff shown for one account in a Collect action. */
export interface ICollectPayment
  extends Pick<IAccountCollectionRecord, 'account' | 'amounts' | 'blockTime' | 'frameId'> {
  receipts?: readonly IAccountCollectionRecord[];
  hasMoreIndexedEarnings?: boolean;
  canSettlePoolEarnings?: boolean;
}

/** Price each account's settled earnings using its actual runtime commitment group. */
export function projectCollectionPayout({
  payments,
  accountEarnings,
  commitments,
  selection,
  framesFromNow = 0,
  argonotPriceMicrogons,
}: {
  payments: readonly ICollectPayment[];
  accountEarnings: readonly AccountEarnings[];
  commitments: ReadonlyMap<string, AccountCommitmentSnapshot>;
  selection?: { account: string; terms: CommitmentTerms };
  framesFromNow?: number;
  argonotPriceMicrogons?: bigint;
}) {
  if (!payments.length) return;

  const projected: ICollectPayment[] = [];
  const potentialPayments: ICollectPayment[] = [];
  const amounts = { ...emptyCollectAmounts() };
  const potentialAmounts = { ...emptyCollectAmounts() };
  const shares = new Set<number>();
  let isPartial = false;
  let hasWithholding = false;

  for (const payment of payments) {
    const earnings = accountEarnings.find(earnings => earnings.account === payment.account);
    const snapshot = commitments.get(payment.account);
    if (!earnings || !snapshot || snapshot.status === 'history-incomplete') return;

    let share = 1_000_000;
    let gross = payment.amounts;
    if (snapshot.status === 'ready') {
      share = snapshot.rewardShareParts;
      let commitment = snapshot;
      if (selection && snapshot.defaultAccount === selection.account) {
        const preview = previewAccountCommitmentChange(snapshot, selection.terms);
        share = preview.effectiveRewardShareParts;
        commitment = { ...snapshot, currentTerms: preview.effectiveTerms, pendingChange: preview.pendingChange };
      }
      if (framesFromNow > 0) share = accountCommitmentRewardShareAtFrame(commitment, snapshot.frameId + framesFromNow);

      gross = earnings.collectionEstimateBasis.settledGross;
      isPartial ||= earnings.collectionEstimateBasis.partialReasons.length > 0;
    }

    const payable = estimateCollectionPayout(
      { ...earnings.collectionEstimateBasis, settledGross: gross },
      share,
    ).payableFromSettled;
    projected.push({ ...payment, amounts: payable });
    potentialPayments.push({ ...payment, amounts: gross });
    for (const category of collectCategories) {
      amounts[category] += payable[category];
      potentialAmounts[category] += gross[category];
    }

    const hasSettledEarnings = collectCategories.some(category => gross[category] > 0n);
    if (hasSettledEarnings) shares.add(share);
    if (hasSettledEarnings || earnings.collectionEstimateBasis.partialReasons.length > 0) {
      hasWithholding ||= share < 1_000_000;
    }
  }

  let rewardShareParts = shares.size === 1 ? shares.values().next().value : undefined;
  if (shares.size > 1 && (potentialAmounts.miningMicronots === 0n || (argonotPriceMicrogons ?? 0n) > 0n)) {
    let grossValue = totalCollectArgons(potentialAmounts);
    let payableValue = totalCollectArgons(amounts);
    if (argonotPriceMicrogons) {
      grossValue += Currency.convertMicronotToMicrogonAtPrice(potentialAmounts.miningMicronots, argonotPriceMicrogons);
      payableValue += Currency.convertMicronotToMicrogonAtPrice(amounts.miningMicronots, argonotPriceMicrogons);
    }
    if (grossValue > 0n) rewardShareParts = Number((payableValue * 1_000_000n) / grossValue);
  }

  return {
    payments: projected,
    amounts,
    potential: { payments: potentialPayments, amounts: potentialAmounts },
    isPartial,
    hasWithholding,
    rewardShareParts,
  };
}

const returnCategories: readonly (readonly CollectCategory[])[] = [
  ['bondEarnings'],
  ['stakeEarnings'],
  ['bitcoinEarnings'],
  ['stabilizerBuyEarnings', 'liquidRepaymentEarnings'],
  ['vaultEarnings'],
  ['miningEarnings', 'miningMints', 'miningMicronots'],
];

const individuallyOwnedCategories: readonly CollectCategory[] = ['bondEarnings', 'stakeEarnings', 'bitcoinEarnings'];

type CollectionReturn = ReturnType<typeof calculatePerformanceReturn> & { isPartial: boolean };

/** Gross earnings from this action, divided by the capital-time that earned them. */
export function calculateCollectionEarnings({
  payments,
  groups,
  collections,
  miningFrames,
  argonotPriceMicrogons,
  accountEarnings,
}: {
  payments: readonly ICollectPayment[];
  groups: readonly IFinancialGroupSummary[];
  collections: readonly IAccountCollectionRecord[];
  miningFrames: MiningFrames;
  argonotPriceMicrogons?: bigint;
  accountEarnings?: readonly Pick<AccountEarnings, 'account' | 'collected' | 'earningsStartFrame'>[];
}): { total?: CollectionReturn; rows: Map<CollectCategory, CollectionReturn> } {
  const rows = new Map<CollectCategory, CollectionReturn>();
  const allInvestments: IPerformanceReturnInput[] = [];
  const returnOptions = { dayMillis: NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis };

  // Pool payouts have a native amount but no investment capital history for a return.
  let totalIsPartial = payments.some(
    payment => payment.amounts.stabilizerPoolEarnings > 0n || payment.canSettlePoolEarnings,
  );

  for (const categories of returnCategories) {
    const payingAccounts = payments.filter(payment => categories.some(category => payment.amounts[category] > 0n));
    const investments: IPerformanceReturnInput[] = [];
    let expectedIncome = 0n;
    let isPartial = false;

    for (const payment of payingAccounts) {
      let income = categories.reduce((sum, category) => {
        if (category === 'miningMicronots') return sum;
        return sum + payment.amounts[category];
      }, 0n);

      if (categories.includes('miningMicronots') && payment.amounts.miningMicronots > 0n) {
        if (!argonotPriceMicrogons || argonotPriceMicrogons <= 0n) {
          isPartial = true;
          continue;
        }
        income += Currency.convertMicronotToMicrogonAtPrice(payment.amounts.miningMicronots, argonotPriceMicrogons);
      }
      expectedIncome += income;

      const earnings = accountEarnings?.find(earnings => earnings.account === payment.account);
      const collected = earnings?.collected;
      if (collected) {
        for (const category of categories) {
          const recorded = collections
            .filter(receipt => receipt.account === payment.account)
            .reduce((sum, receipt) => sum + receipt.amounts[category], 0n);
          if (recorded !== collected[category]) isPartial = true;
        }
      }

      const previous = collections
        .filter(receipt => {
          if (receipt.account !== payment.account) return false;
          if (categories[0] === 'vaultEarnings' && receipt.amounts.vaultEarnings === 0n) return false;
          if (payment.receipts?.length) return !isBeforeCollection(payment.receipts[0], receipt);
          return receipt.blockTime.getTime() < payment.blockTime.getTime();
        })
        .sort(compareCollectionLocations)
        .at(-1);

      const positions = groups.flatMap(group =>
        group.positions.filter((position): position is IFinancialInvestmentPosition => {
          if (!positionCollectCategories(position).includes(categories[0])) return false;

          if (position.kind === 'bond') {
            const bond = position.bondLot ?? position.history;
            const owner = position.bondLot?.owner ?? position.history?.accountId;
            return owner === payment.account && bond.earningsDestination === 'Collect';
          }

          if (position.kind === 'bitcoin-liquid') {
            return position.liquid.fissions.some(fission => fission.ownerAccount === payment.account);
          }

          return true;
        }),
      );
      if (payingAccounts.length > 1 && !individuallyOwnedCategories.includes(categories[0])) {
        isPartial = true;
        continue;
      }

      if (!positions.length) {
        isPartial = true;
        continue;
      }

      const investment = createCollectionIncomeInput({
        payment,
        positions,
        previous,
        category: categories[0],
        miningFrames,
        income,
        earningsStartFrame: earnings?.earningsStartFrame,
      });
      if (!investment) {
        isPartial = true;
        continue;
      }

      investments.push(investment);
      if (payment.hasMoreIndexedEarnings && individuallyOwnedCategories.includes(categories[0])) isPartial = true;
    }

    if (!payingAccounts.length) continue;

    const performance = calculatePerformanceReturn(investments, returnOptions);
    isPartial ||= performance.totalProfits !== expectedIncome;
    totalIsPartial ||= isPartial;
    if (performance.eligibleCapitalInvested > 0n) rows.set(categories[0], { ...performance, isPartial });
    allInvestments.push(...investments);
  }

  if (!allInvestments.length) return { rows };
  return { rows, total: { ...calculatePerformanceReturn(allInvestments, returnOptions), isPartial: totalIsPartial } };
}

/** Keep capital additions and withdrawals, replacing all performance gains/costs with this payment. */
function createCollectionIncomeInput({
  payment,
  positions,
  previous,
  category,
  miningFrames,
  income,
  earningsStartFrame,
}: {
  payment: ICollectPayment;
  positions: readonly IFinancialInvestmentPosition[];
  previous?: IAccountCollectionRecord;
  category: CollectCategory;
  miningFrames: MiningFrames;
  income: bigint;
  earningsStartFrame?: number;
}): IPerformanceReturnInput | undefined {
  const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
  let endingDate = financialDate(payment.blockTime, miningFrames);
  let startingDate = previous && financialDate(previous.blockTime, miningFrames);
  if (category !== 'miningEarnings') {
    if (payment.frameId != null) endingDate = new Date(payment.frameId * dayMillis);
    if (previous?.frameId != null) startingDate = new Date(previous.frameId * dayMillis);
  }
  if (!endingDate || (previous && !startingDate)) return;

  // Native indexes begin at activation; earlier directly paid income is outside this payment.
  if (earningsStartFrame !== undefined && category !== 'vaultEarnings' && category !== 'stabilizerBuyEarnings') {
    const activatedAt = new Date(earningsStartFrame * dayMillis);
    if (!startingDate || startingDate < activatedAt) startingDate = activatedAt;
  }

  if (category === 'vaultEarnings') {
    for (const position of positions) {
      if (position.kind !== 'vault') continue;
      for (const revenue of position.revenueHistory) {
        if (!revenue.blockTime) {
          if (revenue.source === 'vaultCollect' && (!previous || revenue.blockNumber > previous.blockNumber)) return;
          continue;
        }
        if (revenue.source !== 'vaultCollect') continue;
        const collectedAt = financialDate(revenue.blockTime, miningFrames);
        if (!collectedAt) return;
        if (collectedAt >= endingDate) continue;
        if (!startingDate || collectedAt > startingDate) startingDate = collectedAt;
      }
    }
  }

  let earningPositions = positions;
  if (category === 'stabilizerBuyEarnings') {
    const collectionEnd = endingDate;
    earningPositions = positions.filter(position => {
      if (position.kind !== 'stabilizer-buy' || position.admissionFrame === undefined || !position.termDays)
        return false;
      if (position.rewardPayout) {
        const firstReceipt = payment.receipts?.[0];
        if (firstReceipt) {
          if (!isBeforeCollection(firstReceipt, position.rewardPayout)) return false;
        } else if (position.rewardPayout.blockTime <= payment.blockTime.getTime()) return false;
      }
      const maturity = new Date((position.admissionFrame + position.termDays) * dayMillis);
      return maturity <= collectionEnd && (!startingDate || maturity > startingDate);
    });
    startingDate = undefined;
    if (earningPositions.length) {
      endingDate = new Date(
        Math.max(
          ...earningPositions.map(position => {
            if (position.kind !== 'stabilizer-buy') return 0;
            return (position.admissionFrame! + position.termDays!) * dayMillis;
          }),
        ),
      );
    }
  }

  const capitalFlows: ICapitalFlow[] = [];
  let hasUnknownCapital = !earningPositions.length;
  for (const position of earningPositions) {
    if (startingDate && position.endedAt !== undefined) {
      const closedAt = financialDate(position.endedAt, miningFrames);
      if (closedAt && closedAt <= startingDate) continue;
    }
    if (!position.startedAt || (!position.capitalFlows?.length && !position.investedCost)) {
      hasUnknownCapital = true;
      break;
    }
    const openedAt = financialDate(position.startedAt, miningFrames);
    if (!openedAt) return;
    if (openedAt >= endingDate) continue;
    const flows: ICapitalFlow[] = [];
    if (position.capitalFlows?.length) {
      for (const flow of position.capitalFlows) {
        const occurredAt = financialDate(flow.occurredAt, miningFrames);
        if (!occurredAt) return;
        flows.push({ ...flow, occurredAt });
      }
    } else {
      flows.push({ amount: position.investedCost!, occurredAt: openedAt });
    }
    let closedAt: Date | undefined;
    if (position.kind === 'stabilizer-buy') {
      closedAt = new Date((position.admissionFrame! + position.termDays!) * dayMillis);
    } else if (position.endedAt !== undefined) {
      closedAt = financialDate(position.endedAt, miningFrames);
      if (!closedAt) return;
    }
    if (closedAt) {
      const remaining = flows.reduce((sum, flow) => sum + flow.amount, 0n);
      if (remaining > 0n) flows.push({ amount: -remaining, occurredAt: closedAt });
    }
    capitalFlows.push(...flows);
  }
  if (hasUnknownCapital || !capitalFlows.length) {
    return;
  }
  const firstInvestment = new Date(Math.min(...capitalFlows.map(flow => new Date(flow.occurredAt).getTime())));
  if (!startingDate || startingDate < firstInvestment) startingDate = firstInvestment;
  const startingCapital = capitalFlows.reduce((sum, flow) => {
    const occurredAt = new Date(flow.occurredAt);
    if (occurredAt > endingDate) return sum;
    if (occurredAt <= startingDate || flow.amount > 0n) return sum + flow.amount;
    return sum;
  }, 0n);
  return {
    startingDate,
    endingDate,
    startingCapital,
    endingCapital: startingCapital + income,
    capitalFlows,
  };
}

/** Frame IDs measure financial days; interpolate event timing inside each observed frame. */
function financialDate(value: ICapitalFlow['occurredAt'], miningFrames: MiningFrames): Date | undefined {
  const occurredAt = new Date(value).getTime();
  const frame = miningFrames.frames.findLast(frame => frame.dateStart.getTime() <= occurredAt);
  if (!frame) return;

  const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
  const startedAt = frame.dateStart.getTime();
  if (occurredAt === startedAt) return new Date(frame.frameId * dayMillis);

  const nextFrame = miningFrames.framesById[frame.frameId + 1];
  if (!nextFrame && frame.frameId !== miningFrames.currentFrameId) return;
  const frameMillis = nextFrame ? nextFrame.dateStart.getTime() - startedAt : dayMillis;
  const progress = Math.min((occurredAt - startedAt) / frameMillis, 1);
  return new Date(Math.round((frame.frameId + progress) * dayMillis));
}
