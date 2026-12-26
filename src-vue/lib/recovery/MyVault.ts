import {
  bigIntMax,
  bigNumberToBigInt,
  TreasuryRewards,
  type ArgonApi,
  type IVaultFrameNetworkPool,
  type IBlockHeaderInfo,
  type RuntimeSystemEventRecord,
  type Vault,
} from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import { toPlain } from '@argonprotocol/runtime-client';
import type { QueryableModuleConsts } from '@polkadot/api-base/types';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';
import type { Db } from '../Db.ts';
import type { IVaultCapitalHistoryRecord } from '../db/VaultCapitalHistoryTable.ts';
import type { IVaultRevenueEventsRecord } from '../db/VaultRevenueEventsTable.ts';
import { SyncStateKeys } from '../db/SyncStateTable.ts';

type HistoricalVaultEvent = Extract<HistoricalEvent, { section: 'vaults' }>;

export class VaultHistory {
  private readonly vaultIds = new Set<number>();
  private isLoaded = false;
  private loadedAccountId?: string;
  private capitalCache?: {
    revision: number;
    records: Promise<IVaultCapitalHistoryRecord[]>;
  };
  private revenueCache?: {
    revision: number;
    records: Promise<IVaultRevenueEventsRecord[]>;
  };

  constructor(
    private readonly dbPromise: Promise<Db>,
    private readonly accountId: string | (() => string),
    private readonly onHistoryChanged?: () => void,
    private readonly currentVault?: () => Pick<Vault, 'vaultId' | 'operatorAccountId'> | null,
  ) {}

  public async importBlock(
    block: IBlockHeaderInfo,
    events: readonly RuntimeSystemEventRecord[],
    specVersion: number,
  ): Promise<void> {
    const accountId = this.useCurrentAccount();
    const db = await this.dbPromise;
    if (!this.isLoaded) {
      const storedVaultIds = await db.vaultCapitalHistoryTable.fetchVaultIds(accountId);
      for (const vaultId of storedVaultIds) this.vaultIds.add(vaultId);
      this.isLoaded = true;
    }

    let didChange = false;
    for (const { event, phase } of events) {
      if (event.section !== 'vaults') continue;

      const extrinsicIndex = phase.type === 'ApplyExtrinsic' ? phase.value : undefined;
      if (await this.importEvent(db, block, event, extrinsicIndex, accountId, specVersion)) didChange = true;
    }
    if (didChange) this.onHistoryChanged?.();
  }

  /** Save an observed finalized block and its revenue coverage in the same commit. */
  public async recordFinalizedRevenue(
    block: IBlockHeaderInfo,
    events: readonly RuntimeSystemEventRecord[],
    vaultId: number,
    specVersion: number,
  ): Promise<void> {
    const accountId = this.useCurrentAccount();
    const db = await this.dbPromise;
    await db.transaction(async transaction => {
      for (const { event, phase } of events) {
        if (event.section !== 'vaults') continue;
        if (event.method !== 'VaultCollected' && event.method !== 'VaultRevenueUncollected') continue;
        if (event.data.vaultId !== vaultId) continue;
        await this.importEvent(
          transaction,
          block,
          event,
          phase.type === 'ApplyExtrinsic' ? phase.value : undefined,
          accountId,
          specVersion,
          vaultId,
        );
      }
      const previous = await transaction.syncStateTable.get(SyncStateKeys.VaultRevenue);
      if (previous?.accountId === accountId && block.blockNumber <= previous.throughBlock) return;
      let fromBlock = block.blockNumber;
      if (previous?.accountId === accountId && previous.throughBlock === block.blockNumber - 1) {
        fromBlock = previous.fromBlock;
      }
      await transaction.syncStateTable.upsert(SyncStateKeys.VaultRevenue, {
        accountId,
        fromBlock,
        throughBlock: block.blockNumber,
      });
    });
  }

  private async importEvent(
    db: Db,
    block: IBlockHeaderInfo,
    event: HistoricalVaultEvent,
    extrinsicIndex: number | undefined,
    accountId: string,
    specVersion: number,
    revenueVaultId?: number,
  ): Promise<boolean> {
    if (
      event.section !== 'vaults' ||
      (event.method !== 'VaultCreated' &&
        event.method !== 'VaultModified' &&
        event.method !== 'FundsScheduledForRelease' &&
        event.method !== 'FundsReleased' &&
        event.method !== 'SecuritizationExitRequested' &&
        event.method !== 'SecuritizationExitReleased' &&
        event.method !== 'VaultClosed' &&
        event.method !== 'LostBitcoinCompensated' &&
        event.method !== 'VaultCollected' &&
        event.method !== 'VaultRevenueUncollected')
    ) {
      return false;
    }
    // From spec 160 this event only unlocks commitments. The hold leaves
    // custody when SecuritizationExitReleased is emitted after the notice.
    if (event.method === 'FundsReleased' && specVersion >= 160) return false;

    const vaultId = event.data.vaultId;
    if (event.method === 'VaultCreated') {
      if (event.data.operatorAccountId !== accountId) return false;

      this.vaultIds.add(vaultId);
      await db.vaultCapitalHistoryTable.insert({
        eventType: 'created',
        walletAddress: accountId,
        vaultId,
        securitization: readVaultSecuritization(event),
        blockNumber: block.blockNumber,
        blockHash: block.blockHash,
        blockTime: new Date(block.blockTime),
        extrinsicIndex,
      });
      return true;
    }
    if (!this.vaultIds.has(vaultId)) {
      if (event.method !== 'VaultCollected' && event.method !== 'VaultRevenueUncollected') return false;
      if (vaultId !== revenueVaultId) {
        const currentVault = this.currentVault?.();
        if (currentVault?.vaultId !== vaultId) return false;
        if (currentVault.operatorAccountId !== accountId) return false;
      }
    }

    const eventIdentity = {
      walletAddress: accountId,
      vaultId,
      blockNumber: block.blockNumber,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      extrinsicIndex,
    };
    if (event.method === 'VaultModified') {
      const securitization = readVaultSecuritization(event);
      // Older events only contain securitization; newer events also expose the
      // long-term target while already-committed funds roll off.
      const securitizationTarget = event.data.securitizationTarget ?? securitization;
      await db.vaultCapitalHistoryTable.insert({
        ...eventIdentity,
        eventType: 'modified',
        securitization,
        securitizationTarget,
      });
    } else if (event.method === 'FundsScheduledForRelease') {
      await db.vaultCapitalHistoryTable.insert({
        ...eventIdentity,
        eventType: 'releaseScheduled',
        securitization: event.data.securitization ?? event.data.amount ?? 0n,
        releaseHeight: event.data.releaseHeight,
      });
    } else if (event.method === 'SecuritizationExitRequested') {
      await db.vaultCapitalHistoryTable.insert({
        ...eventIdentity,
        eventType: 'releaseScheduled',
        securitization: event.data.amount,
        releaseHeight: event.data.noticeEndsAt,
      });
    } else if (event.method === 'FundsReleased' || event.method === 'SecuritizationExitReleased') {
      await db.vaultCapitalHistoryTable.insert({
        ...eventIdentity,
        eventType: 'released',
        securitization:
          event.method === 'SecuritizationExitReleased'
            ? event.data.amount
            : (event.data.securitization ?? event.data.amount ?? 0n),
      });
    } else if (event.method === 'VaultClosed') {
      await db.vaultCapitalHistoryTable.insert({
        ...eventIdentity,
        eventType: 'closed',
        securitizationRemaining: event.data.securitizationRemaining ?? event.data.remainingSecuritization ?? 0n,
        securitizationReleased: event.data.securitizationReleased ?? event.data.released ?? 0n,
      });
    } else if (event.method === 'LostBitcoinCompensated') {
      await db.vaultCapitalHistoryTable.insert({
        ...eventIdentity,
        eventType: 'capitalLost',
        amount: event.data.toBeneficiary + event.data.burned,
      });
    } else if (event.method === 'VaultRevenueUncollected') {
      await db.vaultRevenueEventsTable.insert({
        amount: event.data.amount,
        frameId: event.data.frameId,
        source: 'vaultBurn',
        extrinsicIndex,
        blockNumber: block.blockNumber,
        blockHash: block.blockHash,
        blockTime: new Date(block.blockTime),
      });
    } else if (event.method === 'VaultCollected') {
      await db.vaultRevenueEventsTable.insert({
        amount: readVaultCollectedRevenue(event),
        source: 'vaultCollect',
        extrinsicIndex,
        blockNumber: block.blockNumber,
        blockHash: block.blockHash,
        blockTime: new Date(block.blockTime),
      });
    }
    return true;
  }

  public async loadPositionHistory(): Promise<{
    capital: IVaultCapitalHistoryRecord[];
    revenue: IVaultRevenueEventsRecord[];
    revenueCoverage?: { fromBlock: number; throughBlock: number };
  }> {
    const accountId = this.useCurrentAccount();
    const db = await this.dbPromise;
    const capitalRevision = db.vaultCapitalHistoryTable.revision;
    const revenueRevision = db.vaultRevenueEventsTable.revision;
    if (this.capitalCache?.revision !== capitalRevision) {
      this.capitalCache = {
        revision: capitalRevision,
        records: db.vaultCapitalHistoryTable.fetchAllByWallet(accountId),
      };
    }
    if (this.revenueCache?.revision !== revenueRevision) {
      this.revenueCache = {
        revision: revenueRevision,
        records: db.vaultRevenueEventsTable.fetchAll(),
      };
    }
    const [capital, revenue] = await Promise.all([this.capitalCache.records, this.revenueCache.records]);
    const saved = await db.syncStateTable.get(SyncStateKeys.FinancialHistory);
    const live = await db.syncStateTable.get(SyncStateKeys.VaultRevenue);
    const checkpoint = saved?.accountId === accountId ? saved.domainCheckpoints?.vaulting : undefined;
    let revenueCoverage = live?.accountId === accountId ? live : undefined;
    if (checkpoint?.recoveryVersion === 1 && !checkpoint.partialRecovery) {
      let throughBlock = checkpoint.asOfBlock;
      if (revenueCoverage && revenueCoverage.fromBlock <= throughBlock + 1) {
        throughBlock = Math.max(throughBlock, revenueCoverage.throughBlock);
      }
      revenueCoverage = { accountId, fromBlock: 0, throughBlock };
    }
    return { capital, revenue, revenueCoverage };
  }

  private useCurrentAccount(): string {
    const accountId = typeof this.accountId === 'function' ? this.accountId() : this.accountId;
    if (this.loadedAccountId === accountId) return accountId;

    this.loadedAccountId = accountId;
    this.vaultIds.clear();
    this.isLoaded = false;
    this.capitalCache = undefined;
    this.revenueCache = undefined;
    return accountId;
  }
}

/** Reconstruct the pool immediately before Treasury distributes the completed frame. */
export async function readVaultNetworkPool({
  frameId,
  api: payoutApi,
  parentApi: beforePayoutApi,
}: {
  frameId: number;
  api: ArgonApi;
  parentApi: ArgonApi;
}): Promise<IVaultFrameNetworkPool> {
  const poolAccount = TreasuryRewards.getBidPoolAccountId(payoutApi);
  const poolAccountId = payoutApi.registry.createType('AccountId32', poolAccount).toString();
  const [pool, events] = await Promise.all([
    beforePayoutApi.query.system.account(poolAccount),
    payoutApi.query.system.events(),
  ]);
  let auctionPoolMicrogons = pool.data.free;

  // Payout runs during finalization. Include earlier funding, including block
  // rewards in runtimes that mint them before Treasury, but exclude payout debits.
  for (const { event, phase } of events) {
    const finalizing = phase.type === 'Finalization';
    if (finalizing && event.section === 'treasury') {
      if ('frameId' in event.data && event.data.frameId === frameId) break;
    }
    if (event.section !== 'balances') continue;

    if (event.method === 'Transfer') {
      const { from, to, amount } = event.data;
      if (from === poolAccountId) {
        if (finalizing) break;
        auctionPoolMicrogons -= amount;
      }
      if (to === poolAccountId) auctionPoolMicrogons += amount;
    } else if (event.method === 'TransferAndHold') {
      if (event.data.source !== poolAccountId) continue;
      if (finalizing) break;
      auctionPoolMicrogons -= event.data.transferred;
    } else if (event.method === 'Minted' || event.method === 'Deposit') {
      if (event.data.who === poolAccountId) auctionPoolMicrogons += event.data.amount;
    } else if (event.method === 'Burned' || event.method === 'Withdraw') {
      if (event.data.who !== poolAccountId) continue;
      if (finalizing) break;
      auctionPoolMicrogons -= event.data.amount;
    } else if (event.method === 'BalanceSet' && event.data.who === poolAccountId) {
      auctionPoolMicrogons = event.data.free;
    }
  }

  // Historical metadata can expose pool rules older than the live constants type.
  const constants: QueryableModuleConsts = payoutApi.raw.consts.treasury;
  const vaultPercent = toPlain(constants.percentForVaultPool) as BigNumber | undefined;
  if (vaultPercent !== undefined) {
    return {
      auctionPoolMicrogons,
      vaultPoolMicrogons: bigNumberToBigInt(BigNumber(auctionPoolMicrogons).times(vaultPercent)),
      includesBondPayments: false,
    };
  }

  const result: IVaultFrameNetworkPool = { auctionPoolMicrogons, includesBondPayments: true };
  const burnPercent = toPlain(constants.bidPoolBurnPercent) as BigNumber | undefined;
  if (burnPercent !== undefined) {
    const burned = bigNumberToBigInt(BigNumber(auctionPoolMicrogons).times(burnPercent), true);
    result.vaultPoolMicrogons = bigIntMax(0n, auctionPoolMicrogons - burned);
    return result;
  }
  const reservePercent = toPlain(constants.percentForTreasuryReserves) as BigNumber | undefined;
  if (reservePercent === undefined) return result;

  const reserves = bigNumberToBigInt(BigNumber(auctionPoolMicrogons).times(reservePercent), true);
  let vaultPoolMicrogons = auctionPoolMicrogons - reserves;
  const argonotPercent = toPlain(constants.percentForArgonotBondPool) as BigNumber | undefined;
  if (argonotPercent !== undefined) {
    const participants = await beforePayoutApi.query.treasury.currentFrameArgonotBondParticipants();
    if (participants?.frameId === frameId && participants.totalBonds > 0) {
      const stakePool = bigNumberToBigInt(BigNumber(auctionPoolMicrogons).times(argonotPercent));
      vaultPoolMicrogons = bigIntMax(0n, vaultPoolMicrogons - stakePool);
    }
  }

  const reserveTransferFailed = events.some(
    ({ event }) =>
      event.section === 'treasury' &&
      (event.method === 'CouldNotTransferToTreasuryReserves' || event.method === 'CouldNotFundTreasury') &&
      event.data.frameId === frameId,
  );
  if (!reserveTransferFailed) result.vaultPoolMicrogons = vaultPoolMicrogons;
  return result;
}

export function readVaultCollectedRevenue(event: Extract<HistoricalVaultEvent, { method: 'VaultCollected' }>): bigint {
  const revenue = event.data.collectedRevenueMicrogons ?? event.data.revenue;
  if (revenue === undefined) throw new Error('The vault collection event is missing its paid revenue.');
  return revenue;
}

function readVaultSecuritization(
  event: Extract<HistoricalEvent, { section: 'vaults'; method: 'VaultCreated' | 'VaultModified' }>,
): bigint {
  const securitization = event.data.securitization;
  if (securitization !== undefined) return securitization;

  // The first spec-116 runtime still reported the three components held under
  // EnterVault. Its added percentage applied only to locked Bitcoin capital.
  const locked = event.data.lockedBitcoinArgons ?? 0n;
  const bonded = event.data.bondedBitcoinArgons ?? 0n;
  const addedPercent = event.data.addedSecuritizationPercent;
  const addedSecuritization = addedPercent ? bigNumberToBigInt(addedPercent.multipliedBy(locked)) : 0n;
  return locked + bonded + addedSecuritization;
}
