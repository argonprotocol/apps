import {
  AccountActivityKind,
  type BlockWatch,
  type BondLot,
  type IBlockHeaderInfo,
  type IIndexerSpec,
} from '@argonprotocol/apps-core';
import type { Db } from '../Db.ts';
import type { IBitcoinFissionRecord } from '../../interfaces/IBitcoinFissionRecord.ts';
import { findAddressActivity } from '../IndexerClient.ts';
import { SyncStateKeys, type IFinancialHistoryDomain, type ISyncSchemas } from '../db/SyncStateTable.ts';
import type { ArgonBonds } from '../ArgonBonds.ts';
import { readHistoricalBondLots } from './ArgonBonds.ts';
import type { VaultHistory } from './MyVault.ts';
import type { BitcoinLockRecovery } from './BitcoinLocks.ts';
import type { BitcoinHistoryReplayLockScope, IHistoricalBitcoinLockRecord } from './BitcoinLockReplay.ts';
import type { BitcoinFissionRecovery } from './BitcoinFissions.ts';
import type BitcoinLocks from '../BitcoinLocks.ts';
import type { BitcoinFissions } from '../BitcoinFissions.ts';

type IIndexedActivityBlock = IIndexerSpec['/v2/activity/:address']['responseType']['blocks'][number];
export type { IFinancialHistoryDomain } from '../db/SyncStateTable.ts';
type IFinancialHistoryCheckpoint = NonNullable<
  NonNullable<ISyncSchemas[SyncStateKeys.FinancialHistory]['domainCheckpoints']>[IFinancialHistoryDomain]
>;

export function getEnabledFinancialHistoryDomains(args: {
  force: boolean;
  hasExtensionTreasury: boolean;
  hasExtensionOperations: boolean;
  walletAccountsHadPreviousLife: boolean;
}): IFinancialHistoryDomain[] {
  const restorePreviousLife = args.force || args.walletAccountsHadPreviousLife;
  const enabledDomains: IFinancialHistoryDomain[] = [];
  if (restorePreviousLife || args.hasExtensionTreasury) enabledDomains.push('bitcoin', 'bonds', 'stabilizer');
  if (restorePreviousLife || args.hasExtensionOperations) enabledDomains.push('vaulting');
  return enabledDomains;
}

export async function needsFinancialHistoryRecovery(args: {
  db: Db;
  accountId: string;
  enabledDomains: readonly IFinancialHistoryDomain[];
  bitcoinLockRecovery?: Pick<BitcoinLockRecovery, 'hasPendingHistoryRecovery'>;
  recoverMissingCheckpointsFor: readonly IFinancialHistoryDomain[];
  repairIncompleteBondHistory?: boolean;
}): Promise<boolean> {
  const savedState = await args.db.syncStateTable.get(SyncStateKeys.FinancialHistory);
  const domainCheckpoints = getDomainCheckpoints(savedState, args.accountId);

  for (const domain of args.enabledDomains) {
    if (domain === 'bonds' && args.repairIncompleteBondHistory) return true;
    if (domain === 'bitcoin' && args.bitcoinLockRecovery?.hasPendingHistoryRecovery) return true;

    const checkpoint = domainCheckpoints[domain];
    if (domain === 'vaulting') {
      const revenue = await args.db.syncStateTable.get(SyncStateKeys.VaultRevenue);
      if (revenue?.accountId === args.accountId && (checkpoint?.asOfBlock ?? -1) < revenue.fromBlock - 1) return true;
    }
    if (!checkpoint) {
      if (args.recoverMissingCheckpointsFor.includes(domain) || (await hasStoredPosition(args.db, domain))) return true;
      continue;
    }

    const recoveryVersion = historyRecoveryVersions[domain];
    if (
      checkpoint.partialRecovery ||
      (recoveryVersion !== undefined && checkpoint.recoveryVersion !== recoveryVersion)
    ) {
      return true;
    }
  }
  return false;
}

export type IFinancialHistoryImportResult = {
  importedBlockCount: number;
  domainErrors: Partial<Record<IFinancialHistoryDomain, string>>;
  failedAtBlock?: number;
};

export type IFinancialHistoryRestoreResult = {
  importedBlockCount: number;
  asOfBlock: number;
  targetBlock: number;
};

export interface IFinancialHistoryProgress {
  domain: IFinancialHistoryDomain;
  phase: 'blocks' | 'earnings' | 'publishing';
  completedCount: number;
  totalCount: number;
}

const domainActivityMasks: Record<IFinancialHistoryDomain, number> = {
  stabilizer: AccountActivityKind.StabilizerBuy,
  bonds: AccountActivityKind.BondPosition,
  bitcoin: AccountActivityKind.BitcoinLock | AccountActivityKind.BitcoinMint,
  vaulting: AccountActivityKind.VaultPosition | AccountActivityKind.VaultRevenue,
};
const minimumActivityDefinitionVersions: Record<IFinancialHistoryDomain, number> = {
  stabilizer: 5,
  // Flexibility events identify a lot, not its owner; this definition resolves the owner.
  bonds: 4,
  bitcoin: 7,
  vaulting: 3,
};
const earliestSupportedSpecVersions: Record<IFinancialHistoryDomain, number> = {
  stabilizer: 161,
  bonds: 151,
  bitcoin: 130,
  vaulting: 116,
};
const historyRecoveryVersions: Partial<Record<IFinancialHistoryDomain, number>> = {
  stabilizer: 1,
  bitcoin: 14,
  bonds: 4,
  vaulting: 1,
};

/** Reads contiguous indexed history through its asOfBlock; domains own replay and publication. */
export async function findFinancialHistoryActivity(
  accountId: string,
  domain: IFinancialHistoryDomain,
  range: Pick<IIndexerSpec['/v2/activity/:address']['requestQuery'], 'afterBlock' | 'toBlock'>,
) {
  const indexedHistory = await findAddressActivity(accountId, {
    ...range,
    activityMask: domainActivityMasks[domain],
  });
  const minimumCompatibleDefinitionVersion = minimumActivityDefinitionVersions[domain];
  if (indexedHistory.definitionVersion < minimumCompatibleDefinitionVersion) {
    throw new Error(
      `Activity index definition ${indexedHistory.definitionVersion} is older than the required definition ${minimumCompatibleDefinitionVersion}; upgrade and rebuild the indexer before recovering ${domain} history`,
    );
  }
  const firstGap = indexedHistory.coverage.gaps[0];
  if (firstGap) {
    throw new Error(
      `Investment history index has a coverage gap from block ${firstGap.fromBlock.toLocaleString()} to ${firstGap.toBlock.toLocaleString()}: ${firstGap.reason}`,
    );
  }
  return indexedHistory;
}

export async function restoreFinancialHistory(args: {
  db: Db;
  blockWatch: BlockWatch;
  accountId: string;
  argonBonds?: ArgonBonds;
  stabilizerBuys?: import('../StabilizerBuys.ts').StabilizerBuys;
  bitcoinLocks?: Pick<BitcoinLocks, 'recovery' | 'applyRecoveredHistory' | 'prepareRolloverPublication'>;
  bitcoinFissions?: Pick<
    BitcoinFissions,
    'recovery' | 'publishRecoveredHistory' | 'saveRecoveredRecord' | 'prepareRecoveredHistory'
  >;
  ownedVaultId?: number;
  vaultHistory?: VaultHistory;
  enabledDomains: readonly IFinancialHistoryDomain[];
  recoverMissingCheckpointsFor: readonly IFinancialHistoryDomain[];
  repairIncompleteBondHistory?: boolean;
  force?: boolean;
  minimumAsOfBlock?: number;
  onCheckStart?: () => void;
  onActiveBitcoinLocksFound?: (count: number) => void;
  onProgress?: (importedBlockCount: number, domainProgress?: IFinancialHistoryProgress) => void;
  onDomainComplete?: (result: { domain: IFinancialHistoryDomain; asOfBlock: number; error?: string }) => void;
}): Promise<IFinancialHistoryRestoreResult> {
  const { db, blockWatch, accountId, argonBonds, bitcoinLocks, bitcoinFissions, vaultHistory } = args;
  const bitcoinLockRecovery = bitcoinLocks?.recovery;
  const bitcoinFissionRecovery = bitcoinFissions?.recovery;
  const enabledDomains = [...new Set(args.enabledDomains)];
  const targetBlock = args.minimumAsOfBlock ?? blockWatch.finalizedBlockHeader.blockNumber;
  if (!enabledDomains.length) return { importedBlockCount: 0, asOfBlock: targetBlock, targetBlock };

  const savedState = await db.syncStateTable.get(SyncStateKeys.FinancialHistory);
  const domainCheckpoints = getDomainCheckpoints(savedState, accountId);

  const domainsToRestore: IFinancialHistoryDomain[] = [];
  for (const domain of enabledDomains) {
    if (domain === 'bonds' && args.repairIncompleteBondHistory) {
      domainsToRestore.push(domain);
      continue;
    }
    if (domain === 'bitcoin' && bitcoinLockRecovery?.hasPendingHistoryRecovery) {
      domainsToRestore.push(domain);
      continue;
    }
    const checkpoint = domainCheckpoints[domain];
    if (domain === 'vaulting') {
      const revenue = await db.syncStateTable.get(SyncStateKeys.VaultRevenue);
      if (revenue?.accountId === accountId && (checkpoint?.asOfBlock ?? -1) < revenue.fromBlock - 1) {
        domainsToRestore.push(domain);
        continue;
      }
    }
    if (!checkpoint) {
      if (args.force || args.recoverMissingCheckpointsFor.includes(domain) || (await hasStoredPosition(db, domain))) {
        domainsToRestore.push(domain);
      }
      continue;
    }

    const recoveryVersion = historyRecoveryVersions[domain];
    const recoveryVersionChanged = recoveryVersion !== undefined && checkpoint.recoveryVersion !== recoveryVersion;
    if (args.force || checkpoint.partialRecovery || recoveryVersionChanged) domainsToRestore.push(domain);
  }
  const checkpointDomains = enabledDomains.filter(
    domain => domainCheckpoints[domain] || domainsToRestore.includes(domain),
  );
  for (const domain of enabledDomains) {
    if (domainsToRestore.includes(domain)) continue;

    args.onDomainComplete?.({
      domain,
      asOfBlock: targetBlock,
    });
  }
  if (!domainsToRestore.length) {
    // A saved historical checkpoint can be below the moving head without
    // requiring another historical scan. Live domains own that interval.
    return { importedBlockCount: 0, asOfBlock: targetBlock, targetBlock };
  }

  args.onCheckStart?.();

  let importedBlockCount = 0;
  const recoveryErrors: string[] = [];
  const saveDomainCheckpoint = async (
    domain: IFinancialHistoryDomain,
    checkpoint: IFinancialHistoryCheckpoint,
  ): Promise<void> => {
    domainCheckpoints[domain] = checkpoint;

    const checkpoints = checkpointDomains.map(checkpointDomain => domainCheckpoints[checkpointDomain]);
    const aggregateAsOfBlock = Math.min(...checkpoints.map(saved => saved?.asOfBlock ?? 0));
    const aggregateCheckpoint = checkpoints.find(saved => saved?.asOfBlock === aggregateAsOfBlock);
    const recoveryVersions: Partial<Record<IFinancialHistoryDomain, number>> = {};
    for (const checkpointDomain of checkpointDomains) {
      const recoveryVersion = domainCheckpoints[checkpointDomain]?.recoveryVersion;
      if (recoveryVersion !== undefined) recoveryVersions[checkpointDomain] = recoveryVersion;
    }

    await db.syncStateTable.upsert(SyncStateKeys.FinancialHistory, {
      accountId,
      asOfBlock: aggregateAsOfBlock,
      ...(aggregateCheckpoint?.definitionVersion !== undefined
        ? { definitionVersion: aggregateCheckpoint.definitionVersion }
        : {}),
      ...(Object.keys(recoveryVersions).length ? { recoveryVersions } : {}),
      domains: checkpointDomains,
      domainCheckpoints,
    });
  };

  for (const domain of domainsToRestore) {
    let checkpoint = domainCheckpoints[domain];
    const isBitcoinReplay = domain === 'bitcoin' && !!bitcoinLockRecovery;
    const isBondReplay = domain === 'bonds' && !!argonBonds;
    let domainAsOfBlock = checkpoint?.asOfBlock ?? 0;
    let domainError: string | undefined;
    args.onProgress?.(importedBlockCount, {
      domain,
      phase: 'blocks',
      completedCount: 0,
      totalCount: 0,
    });

    try {
      if (domain === 'bonds' && !argonBonds) throw new Error('Bond history recovery is not configured');
      if (domain === 'vaulting' && !vaultHistory) throw new Error('Vault history recovery is not configured');
      if (domain === 'stabilizer') {
        if (!args.stabilizerBuys) throw new Error('Stabilizer Buys history is not initialized.');
        await args.stabilizerBuys.recoverHistory(targetBlock);
        const saved = await db.syncStateTable.get(SyncStateKeys.StabilizerBuys);
        await saveDomainCheckpoint(domain, {
          asOfBlock: targetBlock,
          definitionVersion: saved?.definitionVersion,
          recoveryVersion: historyRecoveryVersions.stabilizer,
        });
        domainAsOfBlock = targetBlock;
        continue;
      }
      let result!: Awaited<ReturnType<typeof restoreFinancialHistoryDomain>>;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        result = await restoreFinancialHistoryDomain({
          db,
          blockWatch,
          accountId,
          argonBonds,
          bitcoinLockRecovery,
          bitcoinFissionRecovery,
          ownedVaultId: args.ownedVaultId,
          vaultHistory,
          domain,
          checkpoint,
          recoverMissingCheckpointsFor: args.recoverMissingCheckpointsFor,
          repairIncompleteBondHistory: args.repairIncompleteBondHistory,
          force: args.force,
          targetBlock,
          onActiveBitcoinLocksFound: args.onActiveBitcoinLocksFound,
          onProgress: (recoveredBlockCount, totalBlockCount) =>
            args.onProgress?.(importedBlockCount + recoveredBlockCount, {
              domain,
              phase: 'blocks',
              completedCount: recoveredBlockCount,
              totalCount: totalBlockCount,
            }),
          onEarningsProgress: (completedCount, totalCount, recoveredBlockCount) =>
            args.onProgress?.(importedBlockCount + recoveredBlockCount, {
              domain,
              phase: 'earnings',
              completedCount,
              totalCount,
            }),
          onCheckpoint: checkpoint =>
            isBitcoinReplay || isBondReplay ? Promise.resolve() : saveDomainCheckpoint(domain, checkpoint),
        });

        let publicationError: Error | undefined;
        if (isBitcoinReplay) {
          const lockCommitStartedAt = performance.now();
          try {
            await publishBitcoinHistoryReplay({
              bitcoinLocks,
              bitcoinFissions,
              asOfBlock: result.checkpoint.asOfBlock,
            });
          } catch (error) {
            publicationError = error instanceof Error ? error : new Error(String(error));
          }
          console.info(
            `[FinancialHistory] Published Bitcoin history units through block ${result.checkpoint.asOfBlock.toLocaleString()} in ${Math.round(performance.now() - lockCommitStartedAt)}ms`,
          );
        }
        if (result.error) {
          if (attempt === 0 && result.retryFromStart) {
            checkpoint = result.checkpoint;
            continue;
          }
          throw new Error(result.error);
        }
        if (publicationError) throw publicationError;
        if (isBondReplay && result.checkpoint.partialRecovery) {
          argonBonds.discardRecoveredHistory();
          // Keep the previous published timeline. The detached facts were not
          // committed, so the next attempt must replay from the beginning.
          const waitingCheckpoint = {
            ...(checkpoint ?? result.checkpoint),
            asOfBlock: checkpoint?.asOfBlock ?? 0,
            partialRecovery: true,
          };
          await saveDomainCheckpoint(domain, waitingCheckpoint);
          domainAsOfBlock = waitingCheckpoint.asOfBlock;
          break;
        }
        if (isBondReplay) {
          args.onProgress?.(importedBlockCount + result.importedBlockCount, {
            domain,
            phase: 'publishing',
            completedCount: 0,
            totalCount: 0,
          });
          await argonBonds.publishRecoveredHistory(result.checkpoint.asOfBlock);
        }

        await saveDomainCheckpoint(domain, result.checkpoint);
        domainAsOfBlock = result.checkpoint.asOfBlock;

        break;
      }

      importedBlockCount += result.importedBlockCount;
    } catch (error) {
      if (isBondReplay) argonBonds.discardRecoveredHistory();
      if (isBitcoinReplay) {
        try {
          await bitcoinLockRecovery.cancelHistoryReplay();
          bitcoinFissionRecovery?.cancelHistoryReplay();
        } catch (recoveryError) {
          console.warn('Unable to release active Bitcoin locks after history recovery failed:', recoveryError);
        }
      }
      domainError = error instanceof Error ? error.message : `Unable to restore ${domain} history`;
      recoveryErrors.push(domainError);
    } finally {
      args.onDomainComplete?.({
        domain,
        asOfBlock: domainAsOfBlock,
        ...(domainError ? { error: domainError } : {}),
      });
    }
  }

  if (recoveryErrors.length) throw new Error(recoveryErrors.join(' '));

  const asOfBlock = Math.min(...domainsToRestore.map(domain => domainCheckpoints[domain]!.asOfBlock));
  return { importedBlockCount, asOfBlock, targetBlock };
}

export async function publishBitcoinHistoryReplay({
  bitcoinLocks,
  bitcoinFissions,
  asOfBlock,
}: {
  bitcoinLocks: Pick<BitcoinLocks, 'recovery' | 'applyRecoveredHistory' | 'prepareRolloverPublication'>;
  bitcoinFissions?: Pick<
    BitcoinFissions,
    'recovery' | 'publishRecoveredHistory' | 'saveRecoveredRecord' | 'prepareRecoveredHistory'
  >;
  asOfBlock: number;
}): Promise<readonly IHistoricalBitcoinLockRecord[]> {
  const bitcoinLockRecovery = bitcoinLocks.recovery;
  const bitcoinFissionRecovery = bitcoinFissions?.recovery;
  const preparedLocks = await bitcoinLockRecovery.prepareHistoryReplay();
  const rolloverLockIds = new Set<number>();
  for (const record of preparedLocks.records) {
    if (record.renewedFromLockId == null) continue;
    rolloverLockIds.add(record.renewedFromLockId);
    rolloverLockIds.add(preparedLocks.lockIdByHistoricalUtxoId.get(record.utxoId) ?? record.utxoId);
  }
  let preparedRollovers: Awaited<ReturnType<BitcoinLocks['prepareRolloverPublication']>> | undefined;
  if (rolloverLockIds.size) {
    preparedRollovers = await bitcoinLocks.prepareRolloverPublication([...rolloverLockIds]);
  }
  const preparedFissions = await bitcoinFissions?.prepareRecoveredHistory(
    preparedLocks.records.filter(
      record =>
        !preparedLocks.failuresByLockId.has(preparedLocks.lockIdByHistoricalUtxoId.get(record.utxoId) ?? record.utxoId),
    ),
    preparedLocks.lockIdByHistoricalUtxoId,
    preparedLocks.historicalLiquidCloseByUtxoId,
    asOfBlock,
    preparedRollovers?.snapshot,
  );
  if (preparedLocks.hasUnscopedFailure) {
    await bitcoinLockRecovery.cancelHistoryReplay();
    bitcoinFissionRecovery?.cancelHistoryReplay();
    throw new Error('Bitcoin history replay failed outside a recoverable Lock unit');
  }

  const fissionsByLockId = new Map<number, IBitcoinFissionRecord[]>();
  for (const fission of preparedFissions?.records ?? []) {
    const records = fissionsByLockId.get(fission.lockId) ?? [];
    records.push(fission);
    fissionsByLockId.set(fission.lockId, records);
  }

  const failedLockIds = new Set([
    ...preparedLocks.failuresByLockId.keys(),
    ...(preparedFissions?.failuresByLockId.keys() ?? []),
  ]);
  const errors = [
    ...[...preparedLocks.failuresByLockId].map(([lockId, message]) => `Bitcoin lock ${lockId}: ${message}`),
    ...[...(preparedFissions?.failuresByLockId ?? [])].map(
      ([lockId, message]) => `Bitcoin Fission history for lock ${lockId}: ${message}`,
    ),
  ];
  const unitLockIds = new Set([...preparedLocks.unitLockIds, ...fissionsByLockId.keys(), ...failedLockIds]);

  // A renewal family is one publication unit; unrelated Locks remain independent.
  const pendingLockIds = new Set(unitLockIds);
  while (pendingLockIds.size) {
    const relatedLockIds = new Set([pendingLockIds.values().next().value!]);
    for (const lockId of relatedLockIds) {
      for (const record of preparedLocks.records) {
        if (record.renewedFromLockId == null) continue;
        const renewedId = preparedLocks.lockIdByHistoricalUtxoId.get(record.utxoId) ?? record.utxoId;
        if (record.renewedFromLockId !== lockId && renewedId !== lockId) continue;
        if (unitLockIds.has(record.renewedFromLockId)) relatedLockIds.add(record.renewedFromLockId);
        if (unitLockIds.has(renewedId)) relatedLockIds.add(renewedId);
      }
    }
    for (const lockId of relatedLockIds) pendingLockIds.delete(lockId);
    if ([...relatedLockIds].some(lockId => failedLockIds.has(lockId))) {
      for (const lockId of relatedLockIds) failedLockIds.add(lockId);
      continue;
    }
    try {
      const units = [...relatedLockIds].map(lockId => {
        const unit = bitcoinLockRecovery.prepareHistoryReplayUnit(lockId, fissionsByLockId.get(lockId) ?? []);
        if (!unit) throw new Error('Bitcoin history replay is not active');
        return unit;
      });
      await bitcoinLocks.applyRecoveredHistory(units, asOfBlock, bitcoinFissions, preparedFissions, preparedRollovers);
    } catch (error) {
      for (const lockId of relatedLockIds) failedLockIds.add(lockId);
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Bitcoin history for locks ${[...relatedLockIds].join(', ')}: ${message}`);
      console.warn('Unable to persist recovered Bitcoin history; leaving the related Locks retryable', error);
    }
  }

  try {
    await bitcoinLockRecovery.finishHistoryReplay(failedLockIds);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  try {
    await bitcoinFissionRecovery?.finishHistoryReplay();
  } catch (error) {
    bitcoinFissionRecovery?.cancelHistoryReplay();
    errors.push(error instanceof Error ? error.message : String(error));
  }
  if (errors.length) throw new Error(errors.join(' '));
  return preparedLocks.records;
}

export class FinancialHistoryImporter {
  private readonly blockWatch: BlockWatch;
  private readonly argonBonds?: Pick<ArgonBonds, 'importHistoryBlock'>;
  private readonly vaultHistory?: Pick<VaultHistory, 'importBlock'>;
  private readonly enabledDomains: readonly IFinancialHistoryDomain[];
  private readonly bitcoinLockRecovery?: Pick<BitcoinLockRecovery, 'markHistoryReplayFailure' | 'recoverBlock'>;
  private readonly bitcoinFissionRecovery?: Pick<BitcoinFissionRecovery, 'markHistoryReplayFailure' | 'recoverBlock'>;

  constructor({
    blockWatch,
    argonBonds,
    vaultHistory,
    enabledDomains,
    bitcoinLockRecovery,
    bitcoinFissionRecovery,
  }: {
    blockWatch: BlockWatch;
    argonBonds?: Pick<ArgonBonds, 'importHistoryBlock'>;
    vaultHistory?: Pick<VaultHistory, 'importBlock'>;
    enabledDomains: readonly IFinancialHistoryDomain[];
    bitcoinLockRecovery?: Pick<BitcoinLockRecovery, 'markHistoryReplayFailure' | 'recoverBlock'>;
    bitcoinFissionRecovery?: Pick<BitcoinFissionRecovery, 'markHistoryReplayFailure' | 'recoverBlock'>;
  }) {
    this.blockWatch = blockWatch;
    this.argonBonds = argonBonds;
    this.vaultHistory = vaultHistory;
    this.enabledDomains = enabledDomains;
    this.bitcoinLockRecovery = bitcoinLockRecovery;
    this.bitcoinFissionRecovery = bitcoinFissionRecovery;
  }

  public async importBlocks(
    indexedBlocks: readonly IIndexedActivityBlock[],
    options: {
      onProgress?: (importedBlockCount: number, totalBlockCount: number) => void;
      onCheckpoint?: (blockNumber: number) => Promise<void>;
    } = {},
  ): Promise<IFinancialHistoryImportResult> {
    const activityMask = this.enabledDomains.reduce((mask, domain) => mask | domainActivityMasks[domain], 0);
    const blocksByNumber = new Map(
      indexedBlocks.filter(block => (block.activityMask & activityMask) !== 0).map(block => [block.blockNumber, block]),
    );
    const backlog = [...blocksByNumber.values()].sort((left, right) => left.blockNumber - right.blockNumber);
    const domainErrors: Partial<Record<IFinancialHistoryDomain, string>> = {};
    let failedAtBlock: number | undefined;
    let importedBlockCount = 0;
    let lastCheckpointedBlockNumber: number | undefined;

    for (const indexedBlock of backlog) {
      for (const domain of this.enabledDomains) {
        if (!(indexedBlock.activityMask & domainActivityMasks[domain])) continue;
        const earliestSupportedSpecVersion = earliestSupportedSpecVersions[domain];
        if (indexedBlock.specVersion >= earliestSupportedSpecVersion) continue;

        const error =
          `Block ${indexedBlock.blockNumber.toLocaleString()} uses unsupported runtime spec ${indexedBlock.specVersion}; ` +
          `earliest supported for ${domain} is ${earliestSupportedSpecVersion}`;
        domainErrors[domain] ??= error;
        console.warn(`[FinancialHistory] ${error}; skipping this ${domain} block`);
        if (this.enabledDomains.length === 1) {
          failedAtBlock = Math.min(failedAtBlock ?? indexedBlock.blockNumber, indexedBlock.blockNumber);
        }
      }
    }
    const supportedBacklog = backlog.filter(indexedBlock => {
      return this.enabledDomains.some(domain => {
        return (
          (indexedBlock.activityMask & domainActivityMasks[domain]) !== 0 &&
          indexedBlock.specVersion >= earliestSupportedSpecVersions[domain]
        );
      });
    });
    let batchSize = 8;
    for (let start = 0; start < supportedBacklog.length; ) {
      const batch = supportedBacklog.slice(start, start + batchSize);
      const loadedBlocks = await Promise.allSettled(
        batch.map(indexedBlock => this.blockWatch.withBackgroundArchiveRead(() => this.loadBlock(indexedBlock))),
      );
      if (batchSize > 1 && loadedBlocks.some(result => result.status === 'rejected')) {
        // Archive RPCs can satisfy a direct block lookup but time out under concurrent historical reads.
        // No block has been imported yet, so retry this batch in order and keep the remaining replay bounded.
        batchSize = 1;
        continue;
      }

      let lastImportedBlockNumber: number | undefined;
      for (let index = 0; index < loadedBlocks.length; index += 1) {
        const loadedResult = loadedBlocks[index];
        const indexedBlock = batch[index];
        if (loadedResult.status === 'rejected') {
          const detail =
            loadedResult.reason instanceof Error ? loadedResult.reason.message : 'Unable to load historical block';
          for (const domain of this.enabledDomains) {
            if (!(indexedBlock.activityMask & domainActivityMasks[domain])) continue;

            let label: 'bitcoin' | 'bond' | 'vault' = 'vault';
            if (domain === 'bonds') label = 'bond';
            if (domain === 'bitcoin') label = 'bitcoin';
            const error = describeDomainError(label, indexedBlock.blockNumber, detail);
            domainErrors[domain] ??= error;
            console.warn(`[FinancialHistory] ${error}; skipping this block`);
          }
          failedAtBlock = Math.min(failedAtBlock ?? indexedBlock.blockNumber, indexedBlock.blockNumber);
          continue;
        }

        const loadedBlock = loadedResult.value;
        const hasImportError = await this.importBlock(loadedBlock, domainErrors);
        if (hasImportError && this.enabledDomains.length === 1) {
          failedAtBlock = Math.min(
            failedAtBlock ?? loadedBlock.indexedBlock.blockNumber,
            loadedBlock.indexedBlock.blockNumber,
          );
          continue;
        }
        importedBlockCount += 1;
        lastImportedBlockNumber = loadedBlock.indexedBlock.blockNumber;
        options.onProgress?.(importedBlockCount, supportedBacklog.length);
      }
      if (lastImportedBlockNumber !== undefined) {
        const checkpointBlockNumber =
          failedAtBlock === undefined ? lastImportedBlockNumber : Math.min(lastImportedBlockNumber, failedAtBlock - 1);
        if (
          checkpointBlockNumber >= 0 &&
          (lastCheckpointedBlockNumber === undefined || checkpointBlockNumber > lastCheckpointedBlockNumber)
        ) {
          await options.onCheckpoint?.(checkpointBlockNumber);
          lastCheckpointedBlockNumber = checkpointBlockNumber;
        }
      }
      start += batch.length;
    }

    return {
      importedBlockCount,
      domainErrors,
      ...(failedAtBlock !== undefined ? { failedAtBlock } : {}),
    };
  }

  private async loadBlock(indexedBlock: IIndexedActivityBlock) {
    const block = await this.blockWatch.getHeader(indexedBlock);
    if (block.blockHash.toLowerCase() !== indexedBlock.blockHash.toLowerCase()) {
      throw new Error(
        `Indexer hash mismatch at block ${indexedBlock.blockNumber.toLocaleString()}: expected ${indexedBlock.blockHash}, received ${block.blockHash}`,
      );
    }

    const { events, specVersion } = await this.blockWatch.getEventsWithSpec(block);
    if (specVersion !== indexedBlock.specVersion) {
      throw new Error(
        `Indexer runtime mismatch at block ${indexedBlock.blockNumber.toLocaleString()}: expected spec ${indexedBlock.specVersion}, received ${specVersion}`,
      );
    }
    return { indexedBlock, block, events };
  }

  private async importBlock(
    loadedBlock: Awaited<ReturnType<FinancialHistoryImporter['loadBlock']>>,
    domainErrors: Partial<Record<IFinancialHistoryDomain, string>>,
  ): Promise<boolean> {
    const { indexedBlock, block, events } = loadedBlock;
    let hasError = false;
    if (
      this.enabledDomains.includes('bonds') &&
      indexedBlock.specVersion >= earliestSupportedSpecVersions.bonds &&
      indexedBlock.activityMask & domainActivityMasks.bonds
    ) {
      try {
        if (!this.argonBonds) throw new Error('Bond history recovery is not configured');
        await this.argonBonds.importHistoryBlock(block, events);
      } catch (error) {
        const detail = describeDomainError('bond', block.blockNumber, error);
        domainErrors.bonds ??= detail;
        console.warn(`[FinancialHistory] ${detail}; skipping this bond block`);
        hasError = true;
      }
    }
    if (
      this.enabledDomains.includes('vaulting') &&
      indexedBlock.specVersion >= earliestSupportedSpecVersions.vaulting &&
      indexedBlock.activityMask & domainActivityMasks.vaulting
    ) {
      try {
        if (!this.vaultHistory) throw new Error('Vault history recovery is not configured');
        await this.vaultHistory.importBlock(block, events, indexedBlock.specVersion);
      } catch (error) {
        const detail = describeDomainError('vault', block.blockNumber, error);
        domainErrors.vaulting ??= detail;
        console.warn(`[FinancialHistory] ${detail}; skipping this vault block`);
        hasError = true;
      }
    }
    if (
      this.enabledDomains.includes('bitcoin') &&
      indexedBlock.specVersion >= earliestSupportedSpecVersions.bitcoin &&
      indexedBlock.activityMask & domainActivityMasks.bitcoin
    ) {
      let bitcoinError: unknown;
      if (!this.bitcoinLockRecovery) bitcoinError = new Error('Bitcoin lock history recovery is not configured');
      else {
        try {
          await this.bitcoinLockRecovery.recoverBlock(block, events);
        } catch (error) {
          this.bitcoinLockRecovery.markHistoryReplayFailure();
          bitcoinError = error;
        }
      }
      try {
        if (this.bitcoinFissionRecovery) await this.bitcoinFissionRecovery.recoverBlock(block, events);
      } catch (error) {
        this.bitcoinFissionRecovery?.markHistoryReplayFailure(error);
        bitcoinError ??= error;
      }
      if (bitcoinError) {
        const detail = describeDomainError('bitcoin', block.blockNumber, bitcoinError);
        domainErrors.bitcoin ??= detail;
        console.warn(`[FinancialHistory] ${detail}; skipping this Bitcoin block`);
        hasError = true;
      }
    }
    return hasError;
  }
}

async function restoreFinancialHistoryDomain(args: {
  db: Db;
  blockWatch: BlockWatch;
  accountId: string;
  argonBonds?: ArgonBonds;
  bitcoinLockRecovery?: BitcoinLockRecovery;
  bitcoinFissionRecovery?: BitcoinFissionRecovery;
  ownedVaultId?: number;
  vaultHistory?: VaultHistory;
  domain: IFinancialHistoryDomain;
  checkpoint?: IFinancialHistoryCheckpoint;
  recoverMissingCheckpointsFor: readonly IFinancialHistoryDomain[];
  repairIncompleteBondHistory?: boolean;
  force?: boolean;
  targetBlock: number;
  onActiveBitcoinLocksFound?: (count: number) => void;
  onProgress?: (importedBlockCount: number, totalBlockCount: number) => void;
  onEarningsProgress?: (completedCount: number, totalCount: number, importedBlockCount: number) => void;
  onCheckpoint?: (checkpoint: IFinancialHistoryCheckpoint) => Promise<void>;
}): Promise<{
  checkpoint: IFinancialHistoryCheckpoint;
  importedBlockCount: number;
  error?: string;
  retryFromStart?: boolean;
}> {
  const {
    db,
    blockWatch,
    accountId,
    argonBonds,
    bitcoinLockRecovery,
    bitcoinFissionRecovery,
    vaultHistory,
    domain,
    checkpoint,
  } = args;
  const recoveryVersion = historyRecoveryVersions[domain];
  const recoveryVersionChanged =
    !!checkpoint && recoveryVersion !== undefined && checkpoint.recoveryVersion !== recoveryVersion;
  const hasPendingBitcoinRecovery = domain === 'bitcoin' && bitcoinLockRecovery?.hasPendingHistoryRecovery;
  const shouldRestartBitcoinRecovery =
    domain === 'bitcoin' && (hasPendingBitcoinRecovery || checkpoint?.partialRecovery);
  let afterBlock = checkpoint?.asOfBlock ?? 0;
  if (args.force || recoveryVersionChanged || shouldRestartBitcoinRecovery) afterBlock = 0;
  if (domain === 'bonds' && (checkpoint?.partialRecovery || args.repairIncompleteBondHistory)) afterBlock = 0;
  if (domain === 'vaulting' && checkpoint?.partialRecovery && args.ownedVaultId !== undefined) {
    const capital = await db.vaultCapitalHistoryTable.fetchAll(accountId, args.ownedVaultId);
    // Earlier partial imports skipped revenue before the vault's creation was known.
    if (capital[0]?.eventType !== 'created') afterBlock = 0;
  }

  if (domain === 'bonds') {
    if (!argonBonds) throw new Error('Bond history recovery is not configured');
    await argonBonds.beginHistoryReplay();
  }

  if (domain === 'bitcoin' && bitcoinLockRecovery && afterBlock === 0) {
    if (args.onActiveBitcoinLocksFound) {
      const finalizedApi = await blockWatch.getFinalizedApi();
      const activeLockIds = await bitcoinLockRecovery.findActiveLockIds(finalizedApi);
      args.onActiveBitcoinLocksFound(activeLockIds.length);
    }
  }

  let indexedHistory = await findFinancialHistoryActivity(accountId, domain, {
    afterBlock,
    toBlock: args.targetBlock,
  });
  const definitionChanged = !!checkpoint && checkpoint.definitionVersion !== indexedHistory.definitionVersion;
  if (afterBlock > 0 && definitionChanged) {
    afterBlock = 0;
    indexedHistory = await findFinancialHistoryActivity(accountId, domain, {
      afterBlock,
      toBlock: args.targetBlock,
    });
  }

  if (domain === 'bitcoin' && bitcoinLockRecovery) {
    let lockScope: BitcoinHistoryReplayLockScope = afterBlock === 0 ? 'all' : 'encountered';
    const canRepairOnlyPendingLocks =
      hasPendingBitcoinRecovery &&
      !checkpoint?.partialRecovery &&
      !args.force &&
      !recoveryVersionChanged &&
      !definitionChanged &&
      (!!checkpoint || !args.recoverMissingCheckpointsFor.includes(domain));
    if (canRepairOnlyPendingLocks) lockScope = 'pending';

    await bitcoinLockRecovery.beginHistoryReplay({
      lockScope,
      purpose: 'financial-backfill',
      ...(args.ownedVaultId === undefined ? {} : { ownedVaultId: args.ownedVaultId }),
    });
    await bitcoinFissionRecovery?.beginHistoryReplay({ replace: afterBlock === 0 });
  }

  const backlog =
    afterBlock === 0
      ? indexedHistory.blocks
      : indexedHistory.blocks.filter(block => block.blockNumber > checkpoint!.asOfBlock);
  let importedBlockCount = 0;

  if (backlog.length) {
    const result = await new FinancialHistoryImporter({
      blockWatch,
      argonBonds,
      vaultHistory,
      enabledDomains: [domain],
      bitcoinLockRecovery,
      bitcoinFissionRecovery,
    }).importBlocks(backlog, {
      onProgress: args.onProgress,
      async onCheckpoint(blockNumber) {
        await args.onCheckpoint?.({
          asOfBlock: blockNumber,
          definitionVersion: indexedHistory.definitionVersion,
          ...(recoveryVersion !== undefined ? { recoveryVersion } : {}),
          partialRecovery: true,
        });
      },
    });
    importedBlockCount = result.importedBlockCount;

    const domainError = result.domainErrors[domain];
    if (domainError) {
      return {
        importedBlockCount,
        error: domainError,
        ...(domain === 'bitcoin' && afterBlock > 0 ? { retryFromStart: true } : {}),
        checkpoint: {
          asOfBlock: Math.max(afterBlock, (result.failedAtBlock ?? afterBlock + 1) - 1),
          definitionVersion: indexedHistory.definitionVersion,
          ...(recoveryVersion !== undefined ? { recoveryVersion } : {}),
          partialRecovery: true,
        },
      };
    }
  }

  const recoveredThroughBlock = Math.min(indexedHistory.asOfBlock, args.targetBlock);
  if (
    recoveredThroughBlock >= args.targetBlock &&
    (afterBlock === 0 || (domain === 'vaulting' && checkpoint?.partialRecovery))
  ) {
    // Live positions can advance while replay runs; completeness belongs to its cutoff.
    const recoveredBlock = await blockWatch.getHeader(recoveredThroughBlock);
    const recoveredApi = await blockWatch.getApi(recoveredBlock);

    if (domain === 'bonds') {
      if (!argonBonds) throw new Error('Bond history recovery is not configured');
      const bondHistory = await db.bondLotHistoryTable.fetchAll(accountId);
      const activeBondLots = await readHistoricalBondLots(recoveredApi, accountId);
      const earliestEventBackedBondFrame = activeBondLots.length
        ? argonBonds.miningFrames.earliestWithSpec(earliestSupportedSpecVersions.bonds)
        : 0;
      if (
        hasMissingBondPurchases(
          activeBondLots.filter(lot => !argonBonds.hasStagedPurchase(lot)),
          bondHistory,
          earliestEventBackedBondFrame,
        )
      ) {
        throw new Error('The indexer has not restored all active bond purchases yet');
      }
    }

    if (domain === 'bitcoin') {
      if (!bitcoinLockRecovery) throw new Error('Bitcoin lock history recovery is not configured');

      const missingLockIds = await bitcoinLockRecovery.findMissingActiveLockIds(recoveredApi);
      if (missingLockIds.length) {
        throw new Error(
          `The indexer has not restored active Bitcoin lock${missingLockIds.length === 1 ? '' : 's'} ${missingLockIds.join(', ')}`,
        );
      }
    }

    if (domain === 'vaulting') {
      const vaultId = await recoveredApi.query.vaults.vaultIdByOperator(accountId);
      if (vaultId !== null) {
        const capitalHistory = await db.vaultCapitalHistoryTable.fetchAll(accountId, vaultId);
        if (capitalHistory[0]?.eventType !== 'created') {
          throw new Error('The indexer has not restored the vault creation event yet');
        }
      }
    }
  }

  if (domain === 'bonds' && recoveredThroughBlock >= args.targetBlock) {
    if (!argonBonds) throw new Error('Bond history recovery is not configured');
    await argonBonds.recoverDailyEarnings(recoveredThroughBlock, afterBlock, (completedCount, totalCount) => {
      args.onEarningsProgress?.(completedCount, totalCount, importedBlockCount);
    });
  }

  return {
    importedBlockCount,
    checkpoint: {
      asOfBlock: recoveredThroughBlock,
      definitionVersion: indexedHistory.definitionVersion,
      ...(recoveryVersion !== undefined ? { recoveryVersion } : {}),
      ...(recoveredThroughBlock < args.targetBlock ? { partialRecovery: true } : {}),
    },
  };
}

function describeDomainError(domain: 'bitcoin' | 'bond' | 'vault', blockNumber: number, error: unknown): string {
  let detail = `Unable to decode ${domain} history`;
  if (error instanceof Error) detail = error.message;
  if (typeof error === 'string') detail = error;
  let label = 'Vault';
  if (domain === 'bond') label = 'Bond';
  if (domain === 'bitcoin') label = 'Bitcoin lock';
  return `${label} history failed at block ${blockNumber.toLocaleString()}: ${detail}`;
}

function hasMissingBondPurchases(
  activeBondLots: readonly BondLot[],
  history: readonly { programType: string; bondLotId: number; purchaseBlockHash?: string }[],
  earliestEventBackedBondFrame: number,
): boolean {
  return activeBondLots.some(lot => {
    // Pre-bond treasury allocations were migrated into Vault lots without a
    // BondLotPurchased event. Their created frame supplies the ARGN basis date.
    if (lot.programType === 'Vault' && lot.createdFrameId < earliestEventBackedBondFrame) return false;

    return !history.some(record => {
      return record.programType === lot.programType && record.bondLotId === lot.id && !!record.purchaseBlockHash;
    });
  });
}

async function hasStoredPosition(db: Db, domain: IFinancialHistoryDomain): Promise<boolean> {
  if (domain === 'bonds') return false;
  if (domain === 'stabilizer') return false;
  const table = domain === 'bitcoin' ? 'BitcoinLocks' : 'Vaults';
  const rows = await db.select<{ present: number }[]>(`SELECT 1 AS present FROM ${table} LIMIT 1`);
  return rows.length > 0;
}

function getDomainCheckpoints(
  savedState: ISyncSchemas[SyncStateKeys.FinancialHistory] | null,
  accountId: string,
): NonNullable<ISyncSchemas[SyncStateKeys.FinancialHistory]['domainCheckpoints']> {
  if (savedState?.accountId !== accountId) return {};

  const domainCheckpoints = { ...savedState.domainCheckpoints };
  for (const domain of savedState.domains ?? []) {
    if (domainCheckpoints[domain]) continue;

    domainCheckpoints[domain] = {
      asOfBlock: savedState.asOfBlock,
      ...(savedState.definitionVersion !== undefined ? { definitionVersion: savedState.definitionVersion } : {}),
      ...(savedState.recoveryVersions?.[domain] !== undefined
        ? { recoveryVersion: savedState.recoveryVersions[domain] }
        : {}),
    };
  }
  return domainCheckpoints;
}
