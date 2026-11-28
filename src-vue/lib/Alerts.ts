import {
  NetworkConfig,
  Currency,
  StabilizerBuy,
  bigIntMin,
  totalCollectArgons,
  type AccountEarnings,
} from '@argonprotocol/apps-core';
import { BITCOIN_BLOCK_MILLIS, TICK_MILLIS } from '../lib/Env.ts';
import type { IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import { BitcoinLockStatus } from '../lib/db/BitcoinLocksTable.ts';
import type BitcoinLocks from './BitcoinLocks.ts';
import type { IVaultCollectNotice } from './VaultCollectBuilder.ts';
import type { StabilizerBuys } from './StabilizerBuys.ts';
import type { IStabilizerBuyOpportunity } from '../interfaces/IStabilizerBuyPurchase.ts';

export type ICollectAlertNotice = Pick<
  IVaultCollectNotice,
  | 'expiringCollectAmount'
  | 'nextCollectDueDate'
  | 'signatureCount'
  | 'nextCosignDueDate'
  | 'signaturePenalty'
  | 'earningsAmountMicrogons'
  | 'amountAtRiskMicrogons'
> & {
  earningsAmountMicronots: bigint;
  earningsValueMicrogons?: bigint;
  hasUnsettledEarnings: boolean;
  isCollecting: boolean;
  isSigning: boolean;
  hasFailedPostProcessing: boolean;
};

/** The shared collection alert excludes council approvals and crosschain authorizations. */
export function getCollectAlertNotice({
  vault,
  earnings,
  isCollecting,
  argonotPriceMicrogons,
  hasFailedPostProcessing = false,
}: {
  vault: IVaultCollectNotice | null;
  earnings?: Pick<
    AccountEarnings,
    'available' | 'hasPoolPositions' | 'hasMoreIndexedEarnings' | 'canSettlePoolEarnings'
  >;
  isCollecting: boolean;
  argonotPriceMicrogons?: bigint;
  hasFailedPostProcessing?: boolean;
}): ICollectAlertNotice | null {
  isCollecting ||= vault?.processing?.actionType === 'collectRevenue';
  const isSigning = (vault?.processing?.signatureCount ?? 0) > 0;
  const signatureCount = vault?.signatureCount ?? 0;
  let earningsAmountMicrogons = vault?.collectRevenue ?? 0n;
  if (earnings) earningsAmountMicrogons = totalCollectArgons(earnings.available);
  const earningsAmountMicronots = earnings?.available.miningMicronots ?? 0n;
  let earningsValueMicrogons: bigint | undefined = earningsAmountMicrogons;
  if (earningsAmountMicronots > 0n) {
    if (argonotPriceMicrogons !== undefined && argonotPriceMicrogons > 0n) {
      earningsValueMicrogons += Currency.convertMicronotToMicrogonAtPrice(
        earningsAmountMicronots,
        argonotPriceMicrogons,
      );
    } else earningsValueMicrogons = undefined;
  }
  const hasEarnings =
    earningsAmountMicrogons > 0n ||
    earningsAmountMicronots > 0n ||
    earnings?.hasMoreIndexedEarnings ||
    earnings?.canSettlePoolEarnings;
  if (!hasEarnings && signatureCount === 0 && !isCollecting && !isSigning && !hasFailedPostProcessing) return null;

  const expiringCollectAmount = bigIntMin(
    vault?.expiringCollectAmount ?? 0n,
    earnings?.available.vaultEarnings ?? vault?.collectRevenue ?? 0n,
  );
  const signaturePenalty = vault?.signaturePenalty ?? 0n;
  return {
    earningsAmountMicrogons,
    earningsAmountMicronots,
    earningsValueMicrogons,
    hasUnsettledEarnings: !!(earnings?.hasPoolPositions || earnings?.hasMoreIndexedEarnings),
    signatureCount,
    signaturePenalty,
    expiringCollectAmount,
    nextCollectDueDate: vault?.nextCollectDueDate ?? 0,
    nextCosignDueDate: vault?.nextCosignDueDate ?? 0,
    amountAtRiskMicrogons: expiringCollectAmount + signaturePenalty,
    isCollecting,
    isSigning,
    hasFailedPostProcessing,
  };
}

export function getStabilizerBuyBidNotice(
  buys: StabilizerBuys,
): Extract<IStabilizerBuyOpportunity, { type: 'bid' }> | undefined {
  for (const position of buys.data.positions) {
    if (!position.isBiddingOpen(buys.data.currentFrameId)) continue;

    if (position.purchase.bidRate.isZero()) {
      const bidEvent = buys.data.frameRewards.find(
        rewards => rewards.admissionFrame === position.admissionFrame,
      )?.bidEvent;
      if (position.purchase.positiveBidCount === 0 && !bidEvent)
        return { type: 'bid', key: `bid:${buys.accountAddress}:${position.admissionFrame}:first`, position };
      continue;
    }

    const snapshot = buys.data.auctionsByFrame[position.admissionFrame];
    const inclusionPercent = buys.data.market?.auctionInclusionPercent;
    if (!snapshot || !inclusionPercent) continue;

    const ranked = StabilizerBuy.allocateBids(snapshot.bids, snapshot.auction, inclusionPercent);
    const own = ranked.find(bid => bid.ownerAccount === buys.accountAddress);
    if (!own) continue;

    const [uncontested] = StabilizerBuy.allocateBids([own], snapshot.auction, inclusionPercent);
    if (own.fundingEstimate < uncontested.fundingEstimate)
      return { type: 'bid', key: `bid:${buys.accountAddress}:${position.admissionFrame}:at-risk`, position, bid: own };
  }
}

export type IBitcoinAlert =
  | {
      kind: 'unlockNeedsAttention';
      lock: IBitcoinLockRecord;
      amountMicrogons: bigint;
      error: string;
    }
  | {
      kind: 'unlockExpiring';
      lock: IBitcoinLockRecord;
      amountMicrogons: bigint;
      expiresAt: number;
    }
  | {
      kind: 'securitizationHoldExpiring';
      lock: IBitcoinLockRecord;
      amountMicrogons: bigint;
      expiresAt: number;
    };

export function buildAlertSummary(args: {
  count: number;
  formattedAmount?: string;
  formattedEarnings?: string;
  formattedAtRisk?: string;
}): string {
  const { count, formattedAmount, formattedEarnings, formattedAtRisk } = args;
  const actionLabel = `${count} action${count === 1 ? '' : 's'}`;

  if (formattedEarnings && formattedAtRisk) {
    return `You have ${actionLabel} needing your attention, with ${formattedEarnings} in earnings and ${formattedAtRisk} at risk.`;
  }
  if (formattedEarnings) {
    return `You have ${actionLabel} needing your attention, with ${formattedEarnings} in earnings.`;
  }
  if (formattedAtRisk) {
    return `You have ${actionLabel} needing your attention, with ${formattedAtRisk} at risk.`;
  }
  if (!formattedAmount) {
    return `You have ${actionLabel} needing your attention.`;
  }
  return `You have ${actionLabel} needing your attention worth ${formattedAmount}.`;
}

export function getBitcoinAlertNotices(bitcoinLocks: BitcoinLocks, now: number = Date.now()): IBitcoinAlert[] {
  const alerts: IBitcoinAlert[] = [];

  for (const lock of bitcoinLocks.getActiveLocks()) {
    const release = bitcoinLocks.releases.getActiveForLock(lock);
    const releaseError = release?.statusError;
    if (bitcoinLocks.getLockUnlockReleaseState(lock).isReleaseStatus && releaseError) {
      alerts.push({
        kind: 'unlockNeedsAttention',
        lock,
        amountMicrogons: lock.securitizationCoverageMicrogons ?? 0n,
        error: releaseError,
      });
      continue;
    }

    if (bitcoinLocks.isLockFunded(lock)) {
      const expiresAt = bitcoinLocks.unlockDeadlineTime(lock);
      if (isAlertLockNearExpiration(expiresAt, now)) {
        alerts.push({
          kind: 'unlockExpiring',
          lock,
          amountMicrogons: lock.securitizationCoverageMicrogons ?? 0n,
          expiresAt,
        });

        continue;
      }
    }

    if (lock.status === BitcoinLockStatus.LockPendingFunding) {
      if (
        lock.scriptDetails?.createdAtHeight === undefined ||
        lock.securitizationHoldExpirationBitcoinHeight === undefined
      ) {
        continue;
      }
      const holdExpiresAt = bitcoinLocks.getSecuritizationHoldExpirationTime(lock);
      if (isSecuritizationHoldNearExpiration(holdExpiresAt, bitcoinLocks.config.securitizationHoldBlocks, now)) {
        alerts.push({
          kind: 'securitizationHoldExpiring',
          lock,
          amountMicrogons: lock.securitizationCoverageMicrogons ?? 0n,
          expiresAt: holdExpiresAt,
        });
      }
    }
  }

  return alerts.sort(compareBitcoinAlerts);
}

export function sumBitcoinAlertAmount(bitcoinAlerts: IBitcoinAlert[]): bigint {
  let total = 0n;
  for (const alert of bitcoinAlerts) {
    total += alert.amountMicrogons;
  }
  return total;
}

function compareBitcoinAlerts(a: IBitcoinAlert, b: IBitcoinAlert): number {
  const priorityA = getBitcoinAlertPriority(a);
  const priorityB = getBitcoinAlertPriority(b);
  if (priorityA !== priorityB) {
    return priorityA - priorityB;
  }

  if (a.kind === 'unlockExpiring' && b.kind === 'unlockExpiring' && a.expiresAt !== b.expiresAt) {
    return a.expiresAt - b.expiresAt;
  }

  return b.lock.createdAt.getTime() - a.lock.createdAt.getTime();
}

function getBitcoinAlertPriority(alert: IBitcoinAlert): number {
  if (alert.kind === 'unlockNeedsAttention') return 0;
  if (alert.kind === 'unlockExpiring') return 1;
  return 2;
}

function isAlertLockNearExpiration(
  expiresAt: number,
  now: number,
  warningWindowMillis: number = 10 * NetworkConfig.rewardTicksPerFrame * TICK_MILLIS,
): boolean {
  return expiresAt > now && expiresAt < now + warningWindowMillis;
}

function isSecuritizationHoldNearExpiration(
  expiresAt: number,
  securitizationHoldBlocks: number,
  now: number,
  remainingThresholdRatio: number = 0.25,
): boolean {
  if (expiresAt <= now || securitizationHoldBlocks <= 0) {
    return false;
  }

  const totalFundingWindowMillis = securitizationHoldBlocks * BITCOIN_BLOCK_MILLIS;
  return expiresAt - now <= totalFundingWindowMillis * remainingThresholdRatio;
}
