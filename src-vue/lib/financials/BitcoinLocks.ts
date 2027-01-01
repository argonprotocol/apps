import { bitcoinLockAt } from '../recovery/BitcoinLockReplay.ts';
import { bitcoinGuaranteeLockAt } from '../BitcoinSecuritizationTerms.ts';
import { BitcoinLockStatus } from '../db/BitcoinLocksTable.ts';
import {
  createFinancialPosition,
  type IBitcoinFinancialAsset,
  type IBitcoinLiabilityFinancialPosition,
  type IBitcoinLiquidFinancialPosition,
  withInvestmentBasis,
  type IFinancialReturnCheckpoint,
  type IFinancialActionReturn,
} from '../../interfaces/IFinancialPosition.ts';
import type { IBitcoinLockSummary } from '../../interfaces/IBitcoinLockSummary.ts';
import type { IBitcoinLockRecord } from '../../interfaces/IBitcoinLockRecord.ts';
import { createBitcoinLiquids, type BitcoinFissions } from '../BitcoinFissions.ts';
import type BitcoinLocks from '../BitcoinLocks.ts';
import type { Db } from '../Db.ts';
import type { IBitcoinSecuritizationTerm } from '../../interfaces/IBitcoinSecuritizationTerm.ts';
import { allocateBitcoinCosignerGuaranteeCosts, bitcoinFissionUsesTerm } from './BitcoinCosignerGuarantee.ts';
import { BitcoinLiquid, getBitcoinFissionOrigin } from '../BitcoinLiquid.ts';
import {
  type ArgonApi,
  bigIntMax,
  BitcoinFission,
  NetworkConfig,
  getPercent,
  SATOSHIS_PER_BITCOIN,
  type Currency,
  type IBitcoinFission,
  type ICapitalFlow,
} from '@argonprotocol/apps-core';
import type { PriceIndex } from '@argonprotocol/mainchain';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import {
  collectionCutoffs,
  collectionKey,
  compareReturnCheckpoints,
  isBeforeCollection,
  recentReturnCheckpoints,
  returnCheckpointLocation,
} from './collections.ts';

const activeBitcoinLockStatuses = [BitcoinLockStatus.LockFunded];

type BitcoinFinancialRecord =
  | IBitcoinFinancialAsset
  | IBitcoinLiabilityFinancialPosition
  | IBitcoinLiquidFinancialPosition;

type BitcoinFinancialRecordArgs = {
  hasCurrentPrice: boolean;
  priceIndex?: PriceIndex;
};

export class BitcoinFinancials {
  constructor(
    private readonly locks: BitcoinLocks,
    private readonly fissions: BitcoinFissions,
    private readonly dbPromise: Promise<Db>,
  ) {}

  public async loadSnapshot(
    args: BitcoinFinancialRecordArgs & {
      clientAt: ArgonApi;
      collections?: readonly IAccountCollectionRecord[];
      collectedBitcoinEarnings?: bigint;
    },
  ): Promise<{
    positions: BitcoinFinancialRecord[];
    summaries: IBitcoinLockSummary[];
    currentBitcoinDebt: bigint;
    returnCheckpoints?: readonly IFinancialReturnCheckpoint[];
  }> {
    const securitizationHistory = await this.dbPromise.then(db =>
      db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(this.fissions.ownerAccount),
    );
    const fissions = this.fissions.getRecords();
    const activeFissionIds = new Set<number>();
    const activeLiquidLockIds = new Set<number>();
    const fissionsByLockId = new Map<IBitcoinLockRecord['lockId'], BitcoinFission[]>();
    for (const fission of fissions) {
      if (fission.closedAtArgonBlock === undefined) {
        activeFissionIds.add(fission.fissionId);
        activeLiquidLockIds.add(fission.lockId);
      }
      const lockFissions = fissionsByLockId.get(fission.lockId) ?? [];
      lockFissions.push(fission);
      fissionsByLockId.set(fission.lockId, lockFissions);
    }

    const summaries = this.locks.getAllLocks({ includeHistoryRecoveryPending: true }).map(lock => {
      const lockFissions = fissionsByLockId.get(lock.lockId) ?? [];
      const activeFissions = lockFissions.filter(fission => activeFissionIds.has(fission.fissionId));
      let currentRedemptionAmount: bigint | undefined;
      if (activeFissions.length && args.hasCurrentPrice && args.priceIndex) {
        const priceIndex = args.priceIndex;
        currentRedemptionAmount = activeFissions.reduce(
          (total, fission) => total + fission.calculateRedemptionAmount(priceIndex),
          0n,
        );
      }

      return applyBitcoinFissionValuation({
        summary: this.locks.createLockSummary(lock),
        fissions: lockFissions,
        activeFissionIds,
        currentRedemptionAmount,
        terms: securitizationHistory?.terms,
      });
    });
    const returnCheckpoints =
      args.collections === undefined
        ? undefined
        : createBitcoinReturnCheckpoints({
            collections: args.collections,
            account: this.fissions.ownerAccount,
            fissions,
            terms: securitizationHistory?.terms ?? [],
            summaries,
          });
    let currentBitcoinDebt = 0n;

    for (const summary of summaries) {
      const lock = summary.record;

      if (this.locks.isLockFunded(lock) && lock.lockId !== undefined && activeLiquidLockIds.has(lock.lockId)) {
        currentBitcoinDebt += summary.unlockAmount;
      }
    }

    const lockPositions = summaries.flatMap(summary =>
      createBitcoinLockPositions(summary, args.hasCurrentPrice, activeLiquidLockIds),
    );
    const liquidPositions = createBitcoinLiquidPositions({
      ...args,
      summaries,
      fissions,
      terms: securitizationHistory?.terms ?? [],
      activeFissionIds,
      collections: (args.collections ?? this.fissions.data.collections).filter(
        receipt => receipt.account === this.fissions.ownerAccount,
      ),
      collectedBitcoinEarnings: args.collectedBitcoinEarnings,
    });

    return {
      positions: [...lockPositions, ...liquidPositions],
      summaries,
      currentBitcoinDebt,
      returnCheckpoints,
    };
  }

  public createFinancialPositions(
    args: BitcoinFinancialRecordArgs & { summaries: readonly IBitcoinLockSummary[] },
  ): BitcoinFinancialRecord[] {
    return args.summaries.flatMap(summary => createBitcoinLockPositions(summary, args.hasCurrentPrice));
  }
}

/** Freeze each Liquid at its own finalized financial actions and collected Treasury payments. */
export function createBitcoinReturnCheckpoints({
  collections,
  account,
  fissions,
  terms,
  summaries,
}: Pick<Parameters<typeof createBitcoinLiquidPositions>[0], 'fissions' | 'terms' | 'summaries'> & {
  collections: readonly IAccountCollectionRecord[];
  account: string;
}): IFinancialReturnCheckpoint[] {
  const checkpoints: IFinancialReturnCheckpoint[] = [];
  const positionsByCutoff = new Map<string, IBitcoinLiquidFinancialPosition[] | undefined>();

  const liquidIds = new Set(
    fissions.filter(fission => fission.ownerAccount === account).map(fission => fission.liquidId),
  );

  for (const liquidId of liquidIds) {
    const positionId = `bitcoin-liquid:${liquidId}`;
    const liquidFissions = fissions.filter(
      fission => fission.ownerAccount === account && fission.liquidId === liquidId,
    );
    const openings = liquidFissions.flatMap(fission => fission.ratchets.slice(0, 1));

    const collectionsSinceOpening = collections.filter(receipt =>
      openings.some(opening => isBeforeCollection(opening, receipt)),
    );
    const accountCollections = collectionCutoffs(collectionsSinceOpening, account, ['bitcoinEarnings']);
    const collectionCheckpoints: IFinancialReturnCheckpoint[] = [];
    for (const collection of accountCollections) {
      const earningsByLiquid = collection.bitcoinEarningsByLiquid;
      if (earningsByLiquid && !(liquidId in earningsByLiquid)) continue;

      collectionCheckpoints.push({ categories: ['bitcoinEarnings'], positionId, collection });
    }

    const actions: IFinancialActionReturn['action'][] = [];
    for (const fission of liquidFissions) {
      for (const action of [...fission.ratchets.slice(1), ...fission.repayments]) {
        let blockTime = action.blockTime;
        if (blockTime == null && action.tick !== undefined) {
          blockTime = new Date(action.tick * NetworkConfig.tickMillis);
        }

        actions.push({
          account,
          blockNumber: action.blockNumber,
          extrinsicIndex: 'extrinsicIndex' in action ? action.extrinsicIndex : undefined,
          blockTime,
        });
      }

      if (fission.closedAtArgonBlock !== undefined) {
        let blockTime = fission.closedBlockTime;
        if (blockTime == null && fission.closedAtTick !== undefined) {
          blockTime = new Date(fission.closedAtTick * NetworkConfig.tickMillis);
        }

        actions.push({
          account,
          blockNumber: fission.closedAtArgonBlock,
          extrinsicIndex: fission.closedExtrinsicIndex,
          blockTime,
        });
      }
    }

    // Fission fragments changed by one transaction form one Liquid checkpoint.
    const uniqueActions = new Map(
      actions.map(action => [`${action.blockNumber}:${action.extrinsicIndex ?? 'end'}`, action]),
    );
    const actionCheckpoints: IFinancialReturnCheckpoint[] = [...uniqueActions.values()].map(action => ({
      categories: ['bitcoinEarnings'],
      positionId,
      action,
    }));
    actionCheckpoints.sort(compareReturnCheckpoints);

    checkpoints.push(
      ...recentReturnCheckpoints(collectionCheckpoints, reconstructCheckpoint),
      ...recentReturnCheckpoints(actionCheckpoints, reconstructCheckpoint),
    );
  }

  return checkpoints;

  function reconstructCheckpoint(checkpoint: IFinancialReturnCheckpoint): IFinancialReturnCheckpoint {
    const location = returnCheckpointLocation(checkpoint);
    if (!location.blockTime) return checkpoint;

    const key =
      'collection' in checkpoint
        ? collectionKey(checkpoint.collection)
        : `action:${location.blockNumber}:${location.extrinsicIndex ?? 'end'}`;
    if (!positionsByCutoff.has(key)) {
      positionsByCutoff.set(
        key,
        createBitcoinPositionsAtCheckpoint({ checkpoint, collections, account, fissions, terms, summaries }),
      );
    }

    const positions = positionsByCutoff.get(key);
    const position = positions?.find(position => position.id === checkpoint.positionId);
    if (!position) return checkpoint;
    if (position.investedCost === undefined || position.performanceEndingCapital === undefined) return checkpoint;
    if (!position.startedAt) return checkpoint;

    checkpoint.investments = [
      {
        positionId: position.id,
        startingDate: position.startedAt,
        endingDate: position.endedAt === undefined ? location.blockTime : new Date(position.endedAt),
        startingCapital: position.investedCost,
        endingCapital: position.performanceEndingCapital,
        capitalFlows: position.capitalFlows,
      },
    ];
    return checkpoint;
  }
}

export function createBitcoinLiquidPositions(
  args: BitcoinFinancialRecordArgs & {
    summaries: readonly IBitcoinLockSummary[];
    fissions: readonly BitcoinFission[];
    terms: readonly IBitcoinSecuritizationTerm[];
    activeFissionIds: ReadonlySet<number>;
    collections?: readonly IAccountCollectionRecord[];
    collectedBitcoinEarnings?: bigint;
  },
): IBitcoinLiquidFinancialPosition[] {
  const { summaries, fissions, terms, activeFissionIds } = args;
  const collections = args.collections ?? [];
  const hasAllReceipts =
    args.collectedBitcoinEarnings === undefined ||
    collections.reduce((sum, receipt) => sum + receipt.amounts.bitcoinEarnings, 0n) === args.collectedBitcoinEarnings;
  const hasCompleteDisbursements =
    hasAllReceipts &&
    collections.every(receipt => {
      const gross = receipt.amounts.bitcoinEarnings + (receipt.withheld?.bitcoinEarnings ?? 0n);
      return gross === 0n || receipt.bitcoinEarningsByLiquid != null;
    });
  const currentCoverageTerms = mergeCurrentCoverageTerms({ summaries, fissions, terms });
  const costAllocation = allocateBitcoinCosignerGuaranteeCosts({
    terms: currentCoverageTerms,
    fissions,
    locks: summaries.map(summary => summary.record),
  });
  const summariesByLockId = new Map<number, IBitcoinLockSummary>();
  for (const summary of summaries) {
    if (summary.lockId !== undefined) summariesByLockId.set(summary.lockId, summary);
  }
  const positions: IBitcoinLiquidFinancialPosition[] = [];

  for (const liquid of createBitcoinLiquids({
    fissions,
    terms: currentCoverageTerms,
    securitizationCostsByLiquidId: costAllocation.costByLiquidId,
    locks: summaries.map(summary => summary.record),
  })) {
    const { liquidId, fissions: liquidFissions } = liquid;
    const locks = liquidFissions.flatMap(fission => {
      const lock = summariesByLockId.get(fission.lockId)?.record;
      return lock ? [lock] : [];
    });
    const uniqueLocks = [...new Map(locks.map(lock => [lock.uuid, lock])).values()];
    const isActive = liquidFissions.some(fission => activeFissionIds.has(fission.fissionId));
    const hasCompleteCoverage = !costAllocation.incompleteLiquidIds.has(liquidId);
    let hasCompleteReturn =
      hasCompleteCoverage && uniqueLocks.length === new Set(liquidFissions.map(fission => fission.lockId)).size;
    let hasCompleteTransactionFees = liquid.transactionFees !== undefined;
    let hasCompleteCapital = true;
    let startingCapital = 0n;
    let performanceBitcoinValue = 0n;
    let recordedPrincipal = 0n;
    let receivedLiquidity = 0n;
    let pendingLiquidity = 0n;
    let repaymentAmount = 0n;
    let transactionFees = liquid.transactionFees ?? liquid.historyTransactionFees ?? 0n;
    const capitalFlows: ICapitalFlow[] = [];

    for (const fission of liquidFissions) {
      if (!fission.hasCompleteRepaymentHistory) {
        hasCompleteReturn = false;
        hasCompleteCapital = false;
      }
      const summary = summariesByLockId.get(fission.lockId);
      const ratchets = fission.ratchets;
      const origin = getBitcoinFissionOrigin(fission, liquidFissions);
      const opening = origin?.ratchet;
      if (!summary || !origin || !opening || summary.satoshis <= 0n) {
        hasCompleteReturn = false;
        hasCompleteCapital = false;
        continue;
      }

      const openingTarget = getFissionTargetValue(
        { satoshis: origin.fission.originalSatoshis },
        opening.microgonsAtTargetPerBtc,
        opening.source,
      );
      if (fission.origin !== 'repayment-reservation') {
        startingCapital += openingTarget;
        performanceBitcoinValue += openingTarget;
      }
      recordedPrincipal += fission.repayments.reduce((sum, repayment) => sum + repayment.redemptionAmount, 0n);

      const openedAt = fission.createdBlockTime ?? fission.createdAt;
      if (!openedAt) {
        hasCompleteReturn = false;
        hasCompleteCapital = false;
      } else if (fission.origin !== 'repayment-reservation') {
        capitalFlows.push({ amount: openingTarget, occurredAt: openedAt.getTime() });
      }
      if (fission.closedAtArgonBlock !== undefined && !fission.closedBlockTime) hasCompleteCapital = false;
      for (const repayment of fission.repayments) {
        capitalFlows.push({
          amount: (-openingTarget * repayment.satoshis) / origin.fission.originalSatoshis,
          occurredAt: repayment.blockTime.getTime(),
        });
      }
      if (fission.closedBlockTime) {
        capitalFlows.push({
          amount: (-openingTarget * fission.satoshis) / origin.fission.originalSatoshis,
          occurredAt: fission.closedBlockTime.getTime(),
        });
      }

      let minted = 0n;
      let burned = 0n;
      let historicalPending = 0n;
      for (const ratchet of ratchets) {
        minted += ratchet.amountMinted;
        burned += ratchet.amountBurned;
        historicalPending += ratchet.mintPending;
      }
      const pending = activeFissionIds.has(fission.fissionId)
        ? fission.pendingMints.reduce((total, mint) => total + mint.remainingAmount, 0n)
        : historicalPending;
      pendingLiquidity += pending;
      receivedLiquidity += bigIntMax(
        (fission.origin === 'repayment-reservation' ? 0n : minted || fission.liquidityPromised) - pending - burned,
        0n,
      );

      if (activeFissionIds.has(fission.fissionId)) {
        recordedPrincipal += getFissionTargetValue(fission, fission.microgonsAtTargetPerBtc, 'fission');
        if (args.hasCurrentPrice && args.priceIndex) {
          repaymentAmount += fission.calculateRedemptionAmount(args.priceIndex);
        }
      } else if (fission.redemptionAmount != null) {
        recordedPrincipal += fission.redemptionAmount;
        repaymentAmount += fission.redemptionAmount;
      } else {
        hasCompleteReturn = false;
      }
    }
    performanceBitcoinValue += liquid.history.reduce(
      (total, entry) => total + (entry.kind === 'ratchet' ? entry.liquidityUnlocked : 0n),
      0n,
    );

    let financialLiquid = liquid;
    if (!isActive) {
      let closeTransactionFees = liquid.closeTransactionFees;
      if (
        closeTransactionFees === undefined &&
        liquidFissions.length === 1 &&
        liquidFissions[0].origin === 'lock-migration'
      ) {
        const summary = summariesByLockId.get(liquidFissions[0].lockId);
        if (summary?.historicalTransactionFees === undefined) {
          hasCompleteTransactionFees = false;
        } else {
          // Liquid history already includes the Fission fees; add only the release fees from the lock summary.
          closeTransactionFees = bigIntMax(summary.historicalTransactionFees - summary.transactionFees, 0n);
          transactionFees += closeTransactionFees;
          hasCompleteTransactionFees = liquid.historyTransactionFees !== undefined;
        }
      } else if (closeTransactionFees === undefined) {
        hasCompleteTransactionFees = false;
      }
      if (closeTransactionFees !== undefined && liquid.closeTransactionFees === undefined) {
        financialLiquid = new BitcoinLiquid({ ...liquid, closeTransactionFees });
      }
    }

    hasCompleteReturn &&= hasCompleteTransactionFees;
    const cosignerGuaranteeCost = hasCompleteCoverage ? (costAllocation.costByLiquidId.get(liquidId) ?? 0n) : undefined;
    const knownTransactionFees = hasCompleteTransactionFees ? transactionFees : undefined;
    const totalFees =
      cosignerGuaranteeCost === undefined || knownTransactionFees === undefined
        ? undefined
        : cosignerGuaranteeCost + knownTransactionFees;
    const disbursements = collections.reduce(
      (sum, receipt) => sum + (receipt.bitcoinEarningsByLiquid?.[liquidId] ?? 0n),
      0n,
    );
    const endingCapital =
      performanceBitcoinValue +
      receivedLiquidity +
      pendingLiquidity -
      recordedPrincipal -
      (totalFees ?? transactionFees) +
      disbursements;
    hasCompleteReturn &&= hasCompleteDisbursements;
    const startedAt = liquidFissions
      .map(fission => {
        return fission.createdBlockTime ?? fission.createdAt;
      })
      .filter((date): date is Date => date !== undefined)
      .sort((left, right) => left.getTime() - right.getTime())[0];
    const endedAt = isActive
      ? undefined
      : liquidFissions
          .map(fission => fission.closedBlockTime)
          .filter((date): date is Date => date !== undefined)
          .sort((left, right) => right.getTime() - left.getTime())[0];
    if (!startedAt || (!isActive && !endedAt)) hasCompleteReturn = false;

    positions.push(
      createFinancialPosition(
        'bitcoin-liquid',
        {
          id: `bitcoin-liquid:${liquidId}`,
          label: `Bitcoin Liquid #${liquidId}`,
          lifecycle: isActive ? 'active' : 'completed',
          liquidId,
          liquid: financialLiquid,
          locks: uniqueLocks,
          ...(knownTransactionFees === undefined ? {} : { transactionFees: knownTransactionFees }),
          ...(cosignerGuaranteeCost === undefined ? {} : { cosignerGuaranteeCost, totalFees }),
          receivedLiquidity,
          disbursementsAreComplete: hasCompleteDisbursements,
          pendingLiquidity,
          repaymentAmount,
          ...(hasCompleteReturn
            ? {
                performanceEndingCapital: endingCapital,
                totalReturn: calculateBitcoinReturn(startingCapital, endingCapital),
              }
            : {}),
          startedAt,
          endedAt,
          ...(hasCompleteCapital ? { capitalFlows } : {}),
        },
        withInvestmentBasis(
          {
            // The owned Bitcoin and pending mint are already carried by the
            // lock asset. A Liquid contributes performance, not another copy
            // of those assets, to the balance sheet.
            currentValue: 0n,
            investedCost: startingCapital,
            paidIncome: disbursements,
            settledPrincipalValue: 0n,
          },
          hasCompleteReturn,
        ),
      ),
    );
  }

  return positions.sort((left, right) => left.liquidId - right.liquidId);
}

function mergeCurrentCoverageTerms(args: {
  summaries: readonly IBitcoinLockSummary[];
  fissions: readonly BitcoinFission[];
  terms: readonly IBitcoinSecuritizationTerm[];
}): IBitcoinSecuritizationTerm[] {
  const fissionLockIds = new Set(args.fissions.map(fission => fission.lockId));
  const fissionsByLockId = new Map<number, BitcoinFission[]>();
  for (const fission of args.fissions) {
    const fissions = fissionsByLockId.get(fission.lockId) ?? [];
    fissions.push(fission);
    fissionsByLockId.set(fission.lockId, fissions);
  }
  const termsByLockId = new Map<number, IBitcoinSecuritizationTerm[]>();
  for (const term of args.terms) {
    const terms = termsByLockId.get(term.lockId) ?? [];
    terms.push({ ...term });
    termsByLockId.set(term.lockId, terms);
  }

  for (const summary of args.summaries) {
    const { record, lockId } = summary;
    if (
      lockId === undefined ||
      !fissionLockIds.has(lockId) ||
      !activeBitcoinLockStatuses.includes(summary.status) ||
      record.securitizationTick === undefined ||
      record.securitizedSatoshis <= 0n
    ) {
      continue;
    }

    const terms = termsByLockId.get(lockId) ?? [];
    if (terms.length) continue;
    const records = args.summaries.map(summary => summary.record);
    if (
      args.terms.some(
        term => bitcoinGuaranteeLockAt(term, { blockNumber: Number.MAX_SAFE_INTEGER }, records) === lockId,
      )
    )
      continue;

    const fissions = fissionsByLockId.get(lockId) ?? [];
    if (new Set(fissions.map(fission => fission.liquidId)).size !== 1) continue;
    const opening = fissions.toSorted(
      (left, right) => (left.createdAtArgonBlock ?? 0) - (right.createdAtArgonBlock ?? 0),
    )[0];
    const directFees = fissions.reduce(
      (total, fission) => total + fission.ratchets.reduce((sum, ratchet) => sum + (ratchet.netSecurityFee ?? 0n), 0n),
      0n,
    );
    const lockSecurityFees = bigIntMax(summary.securityFees - directFees, 0n);
    termsByLockId.set(lockId, [
      {
        lockId,
        termIndex: 0,
        origin: 'created',
        startTick: opening?.createdAtTick ?? record.securitizationTick,
        startBlockNumber: opening?.createdAtArgonBlock ?? record.createdAtArgonBlock ?? 0,
        securitizedSatoshis: record.securitizedSatoshis,
        securitizationCoverageMicrogons: record.securitizationCoverageMicrogons,
        cumulativeNetSecurityFee: lockSecurityFees,
        addedNetSecurityFee: lockSecurityFees,
      },
    ]);
  }

  return [...termsByLockId.values()].flat();
}

export function applyBitcoinFissionValuation(args: {
  summary: IBitcoinLockSummary;
  fissions: readonly BitcoinFission[];
  activeFissionIds: ReadonlySet<number>;
  currentRedemptionAmount: bigint | undefined;
  terms?: readonly IBitcoinSecuritizationTerm[];
}): IBitcoinLockSummary {
  const { summary, fissions, activeFissionIds, currentRedemptionAmount, terms } = args;
  if (!fissions.length) return summary;

  let totalLiquidity = 0n;
  let pendingLiquidity = 0n;
  let burnedLiquidity = 0n;
  let targetValue = 0n;
  let transactionFees = 0n;
  let fissionGuaranteeFees = 0n;
  let historicalRedemptionAmount: bigint | undefined = 0n;
  let hasActiveFission = false;

  for (const fission of fissions) {
    const ratchets = fission.ratchets;
    const minted = ratchets.reduce((total, ratchet) => total + ratchet.amountMinted, 0n);
    if (fission.origin !== 'repayment-reservation') totalLiquidity += minted || fission.liquidityPromised;
    burnedLiquidity += ratchets.reduce((total, ratchet) => total + ratchet.amountBurned, 0n);
    transactionFees += ratchets.reduce((total, ratchet) => total + (ratchet.txFee ?? 0n), 0n);
    fissionGuaranteeFees += ratchets.reduce((total, ratchet) => total + (ratchet.netSecurityFee ?? 0n), 0n);
    if (activeFissionIds.has(fission.fissionId)) {
      hasActiveFission = true;
      pendingLiquidity += fission.pendingMints.reduce((total, mint) => total + mint.remainingAmount, 0n);
      targetValue += getFissionTargetValue(fission, fission.microgonsAtTargetPerBtc, 'fission');
      continue;
    }

    if (fission.closeReason !== 'lock-spent') {
      historicalRedemptionAmount =
        historicalRedemptionAmount === undefined || fission.redemptionAmount === undefined
          ? undefined
          : historicalRedemptionAmount + fission.redemptionAmount;
    }

    pendingLiquidity += ratchets.reduce((total, ratchet) => total + ratchet.mintPending, 0n);
    const latestRatchet = ratchets.at(-1);
    targetValue += getFissionTargetValue(
      fission,
      latestRatchet?.microgonsAtTargetPerBtc ?? fission.microgonsAtTargetPerBtc,
      latestRatchet?.source ?? 'fission',
    );
  }

  const receivedLiquidity = bigIntMax(totalLiquidity - pendingLiquidity - burnedLiquidity, 0n);
  const startingCapital = receivedLiquidity + pendingLiquidity;
  const valueBeyondLiquidity = bigIntMax(summary.valueOfBtc - targetValue, 0n);
  const lockGuaranteeFees =
    terms
      ?.filter(term => term.lockId === summary.lockId)
      .reduce((total, term) => total + term.addedNetSecurityFee, 0n) ?? 0n;
  const securityFees = bigIntMax(summary.securityFees, lockGuaranteeFees + fissionGuaranteeFees);
  const totalFees = securityFees + transactionFees;
  const historicalTransactionFees =
    summary.historicalTransactionFees === undefined ? undefined : summary.historicalTransactionFees + transactionFees;
  const redemptionAmount = currentRedemptionAmount ?? (hasActiveFission ? 0n : (historicalRedemptionAmount ?? 0n));
  const endingCapital = calculateBitcoinEndingCapital({
    bitcoinValue: startingCapital + valueBeyondLiquidity,
    receivedLiquidity,
    pendingLiquidity,
    redemptionAmount,
    fees: totalFees,
  });

  return {
    ...summary,
    securityFees,
    totalLiquidity,
    pendingLiquidity,
    receivedLiquidity,
    valueBeyondLiquidity,
    startingCapital,
    endingCapital,
    unlockAmount: redemptionAmount,
    ratchetPercent: calculateBitcoinReturn(targetValue, summary.valueOfBtc),
    transactionFees,
    totalFees,
    historicalTransactionFees,
    historicalTotalFees: historicalTransactionFees === undefined ? undefined : securityFees + historicalTransactionFees,
    totalReturn: calculateBitcoinReturn(startingCapital, endingCapital),
  };
}

function getFissionTargetValue(
  fission: Pick<IBitcoinFission, 'satoshis'>,
  rate: bigint,
  source: 'lock' | 'fission',
): bigint {
  // Pre-159 Lock ratchets retain their original total target value. Native Fission
  // history records the target-normalized value per BTC.
  if (source === 'lock') return rate;
  return (fission.satoshis * rate) / SATOSHIS_PER_BITCOIN;
}

function createBitcoinLockPositions(
  summary: IBitcoinLockSummary,
  hasCurrentPrice: boolean,
  activeLiquidLockIds?: ReadonlySet<number>,
): BitcoinFinancialRecord[] {
  const { record } = summary;

  if (record.removalReason || summary.status === BitcoinLockStatus.Released) {
    if (record.removalReason === 'spent' && summary.pendingLiquidity === 0n) return [];

    const isReleased = record.removalReason === 'released';

    let label = 'Removed Bitcoin lock';
    let lifecycle: IBitcoinFinancialAsset['lifecycle'] = 'completed';
    let currentValue: bigint | undefined = summary.pendingLiquidity;

    if (isReleased) {
      label = 'Released Bitcoin lock';
    } else if (record.removalReason === 'expired') {
      label = 'Expired Bitcoin lock';
      lifecycle = 'held';
      currentValue = hasCurrentPrice ? summary.valueOfBtc + summary.pendingLiquidity : undefined;
    } else if (record.removalReason === 'spent') {
      label = 'Spent Bitcoin lock';
    }

    return [
      createFinancialPosition('bitcoin-asset', {
        id: `bitcoin-asset:${record.uuid}`,
        label,
        lifecycle,
        currentValue,
        lock: record,
      }),
    ];
  }

  const isReleasing = summary.status === BitcoinLockStatus.Releasing;
  if (!isReleasing && !activeBitcoinLockStatuses.includes(summary.status)) return [];

  const currentValue = hasCurrentPrice ? summary.valueOfBtc + summary.pendingLiquidity : undefined;

  const positions: BitcoinFinancialRecord[] = [
    createFinancialPosition('bitcoin-asset', {
      id: `bitcoin-asset:${record.uuid}`,
      label: 'Locked Bitcoin',
      lifecycle: isReleasing ? 'releasing' : 'active',
      currentValue,
      lock: summary.record,
    }),
  ];
  const hasActiveLiquid = activeLiquidLockIds
    ? record.lockId !== undefined && activeLiquidLockIds.has(record.lockId)
    : record.fissionedSatoshis !== 0n;
  if (hasActiveLiquid) {
    positions.push(
      createFinancialPosition('bitcoin-liability', {
        id: `bitcoin-liability:${record.uuid}`,
        label: 'Bitcoin redemption',
        lifecycle: isReleasing ? 'releasing' : 'active',
        currentValue: hasCurrentPrice ? -summary.unlockAmount : undefined,
        lock: summary.record,
      }),
    );
  }
  return positions;
}

export function calculateBitcoinEndingCapital({
  bitcoinValue,
  receivedLiquidity,
  pendingLiquidity,
  redemptionAmount,
  fees,
  compensation = 0n,
}: {
  bitcoinValue: bigint;
  receivedLiquidity: bigint;
  pendingLiquidity: bigint;
  redemptionAmount: bigint;
  fees: bigint;
  compensation?: bigint;
}): bigint {
  const totalProceeds = bitcoinValue + receivedLiquidity + pendingLiquidity + compensation;
  const totalCosts = redemptionAmount + fees;
  return totalProceeds - totalCosts;
}

export function calculateBitcoinReturn(investment: bigint, currentValue: bigint): number {
  if (investment <= 0n) return 0;

  return getPercent(currentValue - investment, investment);
}

export function valueSatoshisAtRate(satoshis?: bigint, microgonsPerBitcoin?: bigint): bigint | undefined {
  if (satoshis === undefined || microgonsPerBitcoin === undefined || microgonsPerBitcoin <= 0n) return;

  return (satoshis * microgonsPerBitcoin) / SATOSHIS_PER_BITCOIN;
}

/** Reconstruct all sibling Fissions before allocating their shared guarantee costs. */
function createBitcoinPositionsAtCheckpoint({
  checkpoint,
  collections,
  account,
  fissions,
  terms,
  summaries,
}: Parameters<typeof createBitcoinReturnCheckpoints>[0] & { checkpoint: IFinancialReturnCheckpoint }):
  | IBitcoinLiquidFinancialPosition[]
  | undefined {
  const cutoff = returnCheckpointLocation(checkpoint);
  const historicalFissions: BitcoinFission[] = [];
  for (const fission of fissions) {
    if (fission.ownerAccount !== account) continue;
    // A collection needs event order; an action checkpoint includes its whole finalized extrinsic.
    if (
      'collection' in checkpoint &&
      fission.ratchets.some(
        ratchet => ratchet.blockNumber === cutoff.blockNumber && ratchet.extrinsicIndex === cutoff.extrinsicIndex,
      )
    )
      return;
    if (
      'collection' in checkpoint &&
      fission.closedAtArgonBlock === cutoff.blockNumber &&
      fission.closedExtrinsicIndex === cutoff.extrinsicIndex
    )
      return;
    const ratchets = fission.ratchets.filter(ratchet => isBeforeCollection(ratchet, cutoff));
    const origin = getBitcoinFissionOrigin(fission, fissions);
    const incoming = origin?.reservation;
    if (fission.origin === 'repayment-reservation') {
      if (!incoming) return;
      if (!isBeforeCollection(incoming, cutoff)) continue;
    }
    const latest = ratchets.at(-1);
    if (!latest && !incoming) continue;
    if (!fission.hasCompleteRepaymentHistory) return;
    const repayments = fission.repayments.filter(repayment => isBeforeCollection(repayment, cutoff));
    const repaymentReservations = fission.repaymentReservations.filter(value => isBeforeCollection(value, cutoff));
    const basis = latest ?? incoming;
    if (!basis) continue;

    let liquidityPromised = incoming?.liquidityPromised ?? 0n;
    if (latest) liquidityPromised = latest.liquidityPromised ?? latest.amountMinted;

    const initialSatoshis = fission.initialSatoshis ?? fission.originalSatoshis;
    const repaidSatoshis = repayments.reduce((sum, repayment) => sum + repayment.satoshis, 0n);
    const transferredSatoshis = repaymentReservations
      .filter(value => value.reservedFissionId !== fission.fissionId)
      .reduce((sum, value) => sum + value.satoshis, 0n);
    const record = {
      ...fission,
      ratchets,
      repayments,
      repaymentReservations,
      lockId: bitcoinLockAt(
        fission.lockId,
        cutoff,
        summaries.map(summary => summary.record),
      ),
      initialSatoshis,
      satoshis: initialSatoshis - repaidSatoshis - transferredSatoshis,
      microgonsAtTargetPerBtc: latest?.microgonsAtTargetPerBtc ?? fission.microgonsAtTargetPerBtc,
      ratchetNumber: latest?.ratchetNumber ?? fission.ratchetNumber,
      lastRatchetTick: latest?.tick ?? fission.lastRatchetTick,
      liquidityPromised,
      lastUpdatedArgonBlock: Math.max(
        basis.blockNumber,
        ...repayments.map(repayment => repayment.blockNumber),
        ...repaymentReservations.map(value => value.blockNumber),
      ),
    };
    if (latest?.source === 'lock') {
      const satoshisAtRatchet =
        fission.originalSatoshis -
        repayments
          .filter(repayment => repayment.blockNumber <= latest.blockNumber)
          .reduce((sum, repayment) => sum + repayment.satoshis, 0n);
      if (satoshisAtRatchet <= 0n) return;
      record.microgonsAtTargetPerBtc = (latest.microgonsAtTargetPerBtc * SATOSHIS_PER_BITCOIN) / satoshisAtRatchet;
    }
    for (const repayment of repayments) {
      if (BitcoinFission.compareHistoryPosition(repayment, basis) <= 0) continue;
      record.liquidityPromised -= repayment.liquidityRepaid;
    }
    for (const reservation of repaymentReservations) {
      if (reservation.reservedFissionId === fission.fissionId) continue;
      if (BitcoinFission.compareHistoryPosition(reservation, basis) <= 0) continue;
      record.liquidityPromised -= reservation.liquidityPromised;
    }

    const closed =
      fission.closedAtArgonBlock !== undefined &&
      isBeforeCollection(
        { blockNumber: fission.closedAtArgonBlock, extrinsicIndex: fission.closedExtrinsicIndex },
        cutoff,
      );
    if (closed) record.lastUpdatedArgonBlock = Math.max(record.lastUpdatedArgonBlock, fission.closedAtArgonBlock!);
    else {
      delete record.closedAtArgonBlock;
      delete record.closedAtTick;
      delete record.closedBlockHash;
      delete record.closedBlockTime;
      delete record.closedExtrinsicIndex;
      delete record.closeReason;
      delete record.redemptionAmount;
      delete record.closeTxFee;
    }
    historicalFissions.push(new BitcoinFission(record));
  }
  const historicalTerms = terms
    .filter(term =>
      isBeforeCollection({ blockNumber: term.startBlockNumber, extrinsicIndex: term.startExtrinsicIndex }, cutoff),
    )
    .map(term => {
      const record = { ...term };
      if (
        record.endBlockNumber !== undefined &&
        !isBeforeCollection({ blockNumber: record.endBlockNumber, extrinsicIndex: record.endExtrinsicIndex }, cutoff)
      ) {
        delete record.endBlockNumber;
        delete record.endBlockHash;
        delete record.endExtrinsicIndex;
        delete record.endTick;
        delete record.endReason;
      }
      return record;
    });
  const locks = summaries.map(summary => summary.record);
  if (historicalFissions.some(fission => !historicalTerms.some(term => bitcoinFissionUsesTerm(fission, term, locks))))
    return;
  const paidCollections = collections.filter(
    receipt => receipt.account === account && isBeforeCollection(receipt, cutoff),
  );
  return createBitcoinLiquidPositions({
    summaries,
    fissions: historicalFissions,
    terms: historicalTerms,
    activeFissionIds: new Set(
      historicalFissions.filter(fission => fission.closedAtArgonBlock === undefined).map(fission => fission.fissionId),
    ),
    hasCurrentPrice: false,
    collections: paidCollections,
  });
}
