import {
  accountCommitmentRewardShareAtFrame,
  annualizeCompoundedReturn,
  calculateCapitalTime,
  calculatePerformanceReturn,
  collectCategories,
  Currency,
  emptyCollectAmounts,
  estimateCollectionPayout,
  NetworkConfig,
  previewAccountCommitmentChange,
  totalCollectArgons,
  TreasuryBonds,
  type AccountCommitmentSnapshot,
  type AccountEarnings,
  type CollectCategory,
  type CollectAmounts,
  type CommitmentTerms,
  type ICapitalFlow,
  type IPerformanceReturnInput,
  type MiningFrames,
} from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import type {
  IFinancialGroupSummary,
  IFinancialInvestmentPosition,
  IMiningCohortFinancialPosition,
  IStabilizerBuyFinancialPosition,
} from '../../interfaces/IFinancialPosition.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import { collectionCutoffs, collectionFrame, isBeforeCollection, positionCollectCategories } from './collections.ts';
import { compareCollectionLocations } from '../db/AccountCollectionsTable.ts';

/** The amounts and earning cutoff shown for one account in a Collect action. */
export interface ICollectPayment
  extends Pick<IAccountCollectionRecord, 'account' | 'amounts' | 'blockTime' | 'frameId'> {
  receipts?: readonly IAccountCollectionRecord[];
  withheld?: CollectAmounts;
  miningSettledThroughFrame?: number;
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
  selection?: { account: string; terms: CommitmentTerms | null };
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
    const withheld = emptyCollectAmounts();
    for (const category of collectCategories) withheld[category] = gross[category] - payable[category];
    const miningSettledThroughFrame = earnings.collectionEstimateBasis.miningSettledThroughFrame;
    projected.push({ ...payment, amounts: payable, withheld, miningSettledThroughFrame });
    potentialPayments.push({ ...payment, amounts: gross, withheld: emptyCollectAmounts(), miningSettledThroughFrame });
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

/** Net income from this action against its full, target-priced earning capital. */
export function calculateCollectionEarnings({
  payments,
  groups,
  collections,
  miningFrames,
  argonotPriceMicrogons,
  bitcoinPriceMicrogons,
  accountEarnings,
}: {
  payments: readonly ICollectPayment[];
  groups: readonly IFinancialGroupSummary[];
  collections: readonly IAccountCollectionRecord[];
  miningFrames: MiningFrames;
  argonotPriceMicrogons?: bigint;
  bitcoinPriceMicrogons?: bigint;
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
    const payingAccounts = payments.filter(payment =>
      categories.some(
        category =>
          payment.amounts[category] > 0n ||
          (payment.withheld?.[category] ?? 0n) > 0n ||
          payment.receipts?.some(receipt => (receipt.withheld?.[category] ?? 0n) > 0n),
      ),
    );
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
          if (!categories.some(category => receipt.amounts[category] > 0n || (receipt.withheld?.[category] ?? 0n) > 0n))
            return false;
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

      const inputs = createCollectionIncomeInputs({
        payment,
        positions,
        previous,
        category: categories[0],
        miningFrames,
        income,
        earningsStartFrame: earnings?.earningsStartFrame,
        argonotPriceMicrogons,
        bitcoinPriceMicrogons,
        collections,
      });
      if (!inputs) {
        isPartial = true;
        continue;
      }

      investments.push(...inputs);
      expectedIncome += inputs.reduce((sum, input) => sum + input.endingCapital - input.startingCapital, 0n) - income;
      if (payment.hasMoreIndexedEarnings && individuallyOwnedCategories.includes(categories[0])) isPartial = true;
    }

    if (!payingAccounts.length) continue;

    const performance = calculateCollectionReturn(investments, returnOptions);
    isPartial ||= performance.totalProfits !== expectedIncome;
    totalIsPartial ||= isPartial;
    if (performance.eligibleCapitalInvested > 0n) rows.set(categories[0], { ...performance, isPartial });
    allInvestments.push(...investments);
  }

  if (!allInvestments.length) return { rows };
  return { rows, total: { ...calculateCollectionReturn(allInvestments, returnOptions), isPartial: totalIsPartial } };
}

/** Combine underlying returns over a common earning duration before annualizing. */
function calculateCollectionReturn(investments: readonly IPerformanceReturnInput[], options: { dayMillis: number }) {
  const performance = calculatePerformanceReturn(investments, options);
  const periods = investments.flatMap(investment => {
    const start = BigInt(new Date(investment.startingDate).getTime());
    const end = BigInt(new Date(investment.endingDate!).getTime());
    const days = investment.termDays ?? Number(end - start) / options.dayMillis;
    const weight = investment.capitalFlows
      ? calculateCapitalTime(investment.capitalFlows, start, end)
      : investment.startingCapital * (end - start);
    if (days <= 0 || weight <= 0n || investment.startingCapital <= 0n) return [];
    return [{ days, weight, returnRatio: calculatePerformanceReturn([investment], options).percent / 100 }];
  });
  if (!periods.length) return performance;

  const days = Math.min(...periods.map(period => period.days));
  let totalWeight = 0n;
  let weightedReturn = BigNumber(0);
  for (const period of periods) {
    const returnRatio =
      period.days === days ? period.returnRatio : Math.pow(Math.max(0, 1 + period.returnRatio), days / period.days) - 1;
    weightedReturn = weightedReturn.plus(BigNumber(period.weight).times(returnRatio));
    totalWeight += period.weight;
  }
  return {
    ...performance,
    apy: annualizeCompoundedReturn(weightedReturn.div(totalWeight).toNumber(), days),
  };
}

/** Keep capital flows, revalue native principal, and attribute mining costs to earning frames. */
function createCollectionIncomeInputs({
  payment,
  positions,
  previous,
  category,
  miningFrames,
  income,
  earningsStartFrame,
  argonotPriceMicrogons,
  bitcoinPriceMicrogons,
  collections,
}: {
  payment: ICollectPayment;
  positions: readonly IFinancialInvestmentPosition[];
  previous?: IAccountCollectionRecord;
  category: CollectCategory;
  miningFrames: MiningFrames;
  income: bigint;
  earningsStartFrame?: number;
  argonotPriceMicrogons?: bigint;
  bitcoinPriceMicrogons?: bigint;
  collections: readonly IAccountCollectionRecord[];
}): readonly IPerformanceReturnInput[] | undefined {
  const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
  if (category === 'miningEarnings') {
    const input = createMiningCollectionInput({
      payment,
      positions: positions.filter(
        (position): position is IMiningCohortFinancialPosition => position.kind === 'mining-cohort',
      ),
      previous,
      miningFrames,
      earningsStartFrame,
      argonotPriceMicrogons,
    });
    return input && [input];
  }
  if (category === 'stabilizerBuyEarnings') {
    return createStabilizerCollectionInputs({
      payment,
      positions: positions.filter(
        (position): position is IStabilizerBuyFinancialPosition => position.kind === 'stabilizer-buy',
      ),
      collections,
      miningFrames,
    });
  }
  let endingDate = financialDate(payment.blockTime, miningFrames);
  let startingDate = previous && financialDate(previous.blockTime, miningFrames);
  if (payment.frameId != null) endingDate = new Date(payment.frameId * dayMillis);
  if (previous?.frameId != null) startingDate = new Date(previous.frameId * dayMillis);
  if (!endingDate || (previous && !startingDate)) return;

  // Native indexes begin at activation; earlier directly paid income is outside this payment.
  if (earningsStartFrame !== undefined && category !== 'vaultEarnings') {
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
        const recordedAt = financialDate(revenue.blockTime, miningFrames);
        if (!recordedAt) return;
        const collectedAt = new Date(Math.floor(recordedAt.getTime() / dayMillis) * dayMillis);
        if (collectedAt >= endingDate) continue;
        if (!startingDate || collectedAt > startingDate) startingDate = collectedAt;
      }
    }
  }

  const capitalFlows: ICapitalFlow[] = [];
  let hasUnknownCapital = !positions.length;
  for (const position of positions) {
    if (startingDate && position.endedAt !== undefined) {
      const closedAt = financialDate(position.endedAt, miningFrames);
      if (closedAt && closedAt <= startingDate) continue;
    }
    if (!position.startedAt) {
      hasUnknownCapital = true;
      break;
    }
    const openedAt = financialDate(position.startedAt, miningFrames);
    if (!openedAt) return;
    if (openedAt >= endingDate) continue;
    const flows: ICapitalFlow[] = [];
    if (position.kind === 'bond' && position.nativeAsset === 'ARGNOT') {
      if (!argonotPriceMicrogons || argonotPriceMicrogons <= 0n) return;
      flows.push({
        amount: Currency.convertMicronotToMicrogonAtPrice(position.nativePrincipal, argonotPriceMicrogons),
        occurredAt: openedAt,
      });
    } else if (position.kind === 'bitcoin-liquid') {
      if (!bitcoinPriceMicrogons || bitcoinPriceMicrogons <= 0n) return;
      for (const fission of position.liquid.fissions) {
        if (fission.ownerAccount !== payment.account) continue;
        if (!fission.hasCompleteRepaymentHistory) return;
        const createdAt = financialDate(fission.createdBlockTime ?? fission.createdAt!, miningFrames);
        if (!createdAt) return;
        const principal = (fission.originalSatoshis * bitcoinPriceMicrogons) / 100_000_000n;
        flows.push({ amount: principal, occurredAt: createdAt });
        for (const repayment of fission.repayments) {
          const occurredAt = financialDate(repayment.blockTime, miningFrames);
          if (!occurredAt) return;
          flows.push({ amount: (-repayment.satoshis * bitcoinPriceMicrogons) / 100_000_000n, occurredAt });
        }
        if (fission.closedBlockTime) {
          const occurredAt = financialDate(fission.closedBlockTime, miningFrames);
          if (!occurredAt) return;
          flows.push({ amount: (-fission.satoshis * bitcoinPriceMicrogons) / 100_000_000n, occurredAt });
        }
      }
    } else if (position.capitalFlows?.length) {
      for (const flow of position.capitalFlows) {
        const occurredAt = financialDate(flow.occurredAt, miningFrames);
        if (!occurredAt) return;
        flows.push({ ...flow, occurredAt });
      }
    } else {
      if (position.investedCost === undefined) return;
      flows.push({ amount: position.investedCost, occurredAt: openedAt });
    }
    if (position.kind === 'vault') {
      const startFrame = Math.floor(Math.max((startingDate ?? openedAt).getTime(), openedAt.getTime()) / dayMillis);
      const endFrame = Math.floor(endingDate.getTime() / dayMillis);
      const capital = position.frameCapital?.toSorted((a, b) => a.frameId - b.frameId);
      let previousCollateral = 0n;
      for (let frame = startFrame; frame < endFrame; frame++) {
        const record = capital?.findLast(record => record.frameId <= frame);
        if (record?.argonotSecuritizationMicronots === undefined) return;
        const nativeCollateral = record.argonotSecuritizationMicronots;
        if (nativeCollateral > 0n && (!argonotPriceMicrogons || argonotPriceMicrogons <= 0n)) return;
        const collateral = Currency.convertMicronotToMicrogonAtPrice(nativeCollateral, argonotPriceMicrogons ?? 0n);
        const amount = collateral - previousCollateral;
        if (amount !== 0n)
          flows.push({ amount, occurredAt: new Date(Math.max(frame * dayMillis, openedAt.getTime())) });
        previousCollateral = collateral;
      }
    }
    let closedAt: Date | undefined;
    if (position.endedAt !== undefined) {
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
  return [
    {
      startingDate,
      endingDate,
      startingCapital,
      endingCapital: startingCapital + income,
      capitalFlows,
    },
  ];
}

/** Attribute payable rewards to their admitted cohorts, retaining each published financial term. */
function createStabilizerCollectionInputs({
  payment,
  positions,
  collections,
  miningFrames,
}: {
  payment: ICollectPayment;
  positions: readonly IStabilizerBuyFinancialPosition[];
  collections: readonly IAccountCollectionRecord[];
  miningFrames: MiningFrames;
}): readonly IPerformanceReturnInput[] | undefined {
  const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
  const observedAt =
    payment.frameId == null ? financialDate(payment.blockTime, miningFrames) : new Date(payment.frameId * dayMillis);
  if (!observedAt) return;
  const incomeByFrame = new Map<number, bigint>();
  const firstReceipt = payment.receipts?.[0];
  const lastReceipt = payment.receipts?.at(-1);
  for (const category of ['stabilizerBuyEarnings', 'liquidRepaymentEarnings'] as const) {
    const amount = payment.amounts[category];
    const withheld = payment.receipts
      ? payment.receipts.reduce((sum, receipt) => sum + (receipt.withheld?.[category] ?? 0n), 0n)
      : (payment.withheld?.[category] ?? 0n);
    if (amount === 0n && withheld === 0n) continue;
    const previous = collectionCutoffs(collections, payment.account, [category])
      .filter(receipt =>
        firstReceipt ? !isBeforeCollection(firstReceipt, receipt) : receipt.blockTime < payment.blockTime,
      )
      .at(-1);
    const eligible: IStabilizerBuyFinancialPosition[] = [];
    const weights = new Map<number, bigint>();
    for (const position of positions) {
      if (position.admissionFrame === undefined || !position.termDays) continue;
      const maturity = (position.admissionFrame + position.termDays) * dayMillis;
      if (maturity > observedAt.getTime()) continue;
      const rewards = position.frameRewards;
      let weight: bigint | undefined;
      if (category === 'liquidRepaymentEarnings') {
        if (rewards) {
          weight = (rewards.repaymentRewards ?? [])
            .filter(
              reward =>
                (!previous || !isBeforeCollection(reward, previous)) &&
                (lastReceipt
                  ? isBeforeCollection(reward, lastReceipt)
                  : reward.blockTime <= payment.blockTime.getTime()),
            )
            .reduce((sum, reward) => sum + reward.amount, 0n);
          if (weight === 0n) continue;
        }
      } else {
        if (rewards?.rewardAward) {
          if (lastReceipt && !isBeforeCollection(rewards.rewardAward, lastReceipt)) continue;
          if (!lastReceipt && rewards.rewardAward.blockTime > payment.blockTime.getTime()) continue;
        }
        if (position.rewardPayout) {
          if (!firstReceipt && position.rewardPayout.blockTime <= payment.blockTime.getTime()) continue;
          if (firstReceipt && !isBeforeCollection(firstReceipt, position.rewardPayout)) continue;
        }
        if (previous) {
          if (rewards?.rewardAward) {
            if (isBeforeCollection(rewards.rewardAward, previous)) continue;
          } else {
            const previousDate =
              previous.frameId == null
                ? financialDate(previous.blockTime, miningFrames)
                : new Date(previous.frameId * dayMillis);
            if (!previousDate || maturity <= previousDate.getTime()) return;
          }
        }
        weight = rewards?.awardedReward;
        if (weight === 0n) continue;
      }
      eligible.push(position);
      if (weight !== undefined) weights.set(position.admissionFrame, weight);
    }
    if (!eligible.length) return;
    let allocation: Map<number, bigint>;
    if (eligible.length === 1) {
      allocation = new Map([[eligible[0].admissionFrame!, amount]]);
    } else {
      if (weights.size !== eligible.length) return;
      if ([...weights.values()].reduce((sum, weight) => sum + weight, 0n) !== amount + withheld) return;
      allocation = TreasuryBonds.allocateIndexedEarnings(amount, weights);
    }
    for (const [frame, income] of allocation) incomeByFrame.set(frame, (incomeByFrame.get(frame) ?? 0n) + income);
  }
  const inputs: IPerformanceReturnInput[] = [];
  for (const [frame, income] of incomeByFrame) {
    const position = positions.find(position => position.admissionFrame === frame)!;
    if (
      !position.returnIsComplete ||
      position.investedCost === undefined ||
      !position.capitalFlows?.length ||
      !position.termDays
    )
      return;
    const capitalFlows: ICapitalFlow[] = [];
    for (const flow of position.capitalFlows) {
      const occurredAt = financialDate(flow.occurredAt, miningFrames);
      if (!occurredAt) return;
      capitalFlows.push({ ...flow, occurredAt });
    }
    const startingCapital = capitalFlows.reduce((sum, flow) => sum + flow.amount, 0n);
    inputs.push({
      startingDate: new Date(frame * dayMillis),
      endingDate: new Date((frame + position.termDays) * dayMillis),
      termDays: position.termDays,
      startingCapital,
      endingCapital: startingCapital + income,
      capitalFlows,
    });
  }
  return inputs.length ? inputs : undefined;
}

/** The first block's extrinsics precede settlement of the closing mining frame. */
function miningCollectionFrame(collection: IAccountCollectionRecord, miningFrames: MiningFrames): number | undefined {
  const frame = collectionFrame(collection, miningFrames.frames);
  if (frame === undefined) return;
  const firstBlock = miningFrames.framesById[frame]?.firstBlockNumber;
  if (firstBlock == null) return;
  return firstBlock === collection.blockNumber ? frame - 1 : frame;
}

function createMiningCollectionInput({
  payment,
  positions,
  previous,
  miningFrames,
  earningsStartFrame,
  argonotPriceMicrogons,
}: {
  payment: ICollectPayment;
  positions: readonly IMiningCohortFinancialPosition[];
  previous?: IAccountCollectionRecord;
  miningFrames: MiningFrames;
  earningsStartFrame?: number;
  argonotPriceMicrogons?: bigint;
}): IPerformanceReturnInput | undefined {
  const receipt = payment.receipts?.at(-1);
  if (!receipt && 'miningSettledThroughFrame' in payment && payment.miningSettledThroughFrame === undefined) return;
  let settledThroughFrame = receipt
    ? miningCollectionFrame(receipt, miningFrames)
    : (payment.miningSettledThroughFrame ?? payment.frameId);
  if (settledThroughFrame == null) {
    const date = financialDate(payment.blockTime, miningFrames);
    if (date)
      settledThroughFrame = Math.floor(date.getTime() / (NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis));
  }
  if (settledThroughFrame == null || !positions.length) return;

  const previousFrame = previous
    ? miningCollectionFrame(previous, miningFrames)
    : Math.min(...positions.map(p => p.cohort.id));
  if (previousFrame === undefined) return;
  const firstFrame = Math.max(previousFrame, earningsStartFrame ?? previousFrame);
  const termDays = NetworkConfig.framesPerCohort;
  const completedThrough = settledThroughFrame;
  const earning = positions.filter(p => p.cohort.id < completedThrough && p.cohort.id + termDays > firstFrame);
  if (!earning.length) return;
  const startFrame = Math.max(firstFrame, Math.min(...earning.map(p => p.cohort.id)));
  const endFrame = Math.min(completedThrough, Math.max(...earning.map(p => p.cohort.id + termDays)));
  if (endFrame <= startFrame) return;

  const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
  const capitalFlows: ICapitalFlow[] = [];
  let startingCapital = 0n;
  let income = 0n;
  for (const position of earning) {
    const { cohort, frameRewards, processedFrames } = position;
    if (!frameRewards || !processedFrames) return;
    const seats = BigInt(cohort.seatCountWon);
    const bid = cohort.microgonsBidPerSeat * seats;
    const nativeCollateral = cohort.micronotsStakedPerSeat * seats;
    if (nativeCollateral > 0n && (!argonotPriceMicrogons || argonotPriceMicrogons <= 0n)) return;
    const collateral = Currency.convertMicronotToMicrogonAtPrice(nativeCollateral, argonotPriceMicrogons ?? 0n);
    const capital = bid + collateral;
    const firstFrame = Math.max(startFrame, cohort.id);
    const afterFrame = Math.min(endFrame, cohort.id + termDays);
    capitalFlows.push({ amount: capital, occurredAt: new Date(firstFrame * dayMillis) });
    capitalFlows.push({ amount: -capital, occurredAt: new Date(afterFrame * dayMillis) });
    startingCapital += capital;
    for (let frame = firstFrame; frame < afterFrame; frame++) {
      if (!processedFrames[frame]) return;
      const rewards = frameRewards.find(rewards => rewards.frameId === frame);
      const micronots = rewards?.micronotsMinedTotal ?? 0n;
      if (micronots > 0n && (!argonotPriceMicrogons || argonotPriceMicrogons <= 0n)) return;
      const day = BigInt(frame - cohort.id);
      const cost = (bid * (day + 1n)) / BigInt(termDays) - (bid * day) / BigInt(termDays);
      const fee = day === 0n ? cohort.transactionFeesTotal : 0n;
      income +=
        (rewards?.microgonsMinedTotal ?? 0n) +
        (rewards?.microgonsMintedTotal ?? 0n) +
        (rewards?.microgonFeesCollectedTotal ?? 0n) +
        Currency.convertMicronotToMicrogonAtPrice(micronots, argonotPriceMicrogons ?? 0n) -
        cost -
        fee;
    }
  }
  const settlements = payment.receipts ?? [payment];
  for (const settlement of settlements) {
    if (receipt && !settlement.withheld) return;
    const withheld = settlement.withheld;
    if (!withheld) continue;
    if (withheld.miningMicronots > 0n && (!argonotPriceMicrogons || argonotPriceMicrogons <= 0n)) return;
    income -= withheld.miningEarnings + withheld.miningMints;
    income -= Currency.convertMicronotToMicrogonAtPrice(withheld.miningMicronots, argonotPriceMicrogons ?? 0n);
  }
  return {
    startingDate: new Date(startFrame * dayMillis),
    endingDate: new Date(endFrame * dayMillis),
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
