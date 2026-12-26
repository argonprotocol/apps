import {
  AccountActivityKind,
  AccountEventsFilter,
  type BlockWatch,
  Currency,
  type IIndexerSpec,
  TransactionEvents,
  type IBlockHeaderInfo,
  type IBidsFile,
} from '@argonprotocol/apps-core';
import type { Db } from '../Db.ts';
import { FinalizedHistoryScheduler, isRetryableHistoryRecoveryError } from './Scheduler.ts';
import { findAddressActivity } from '../IndexerClient.ts';
import { WalletForArgon } from '../WalletForArgon.ts';
import { readCollectionReceipts, type IWalletHistoryRevisions, WalletsForArgon } from '../WalletsForArgon.ts';
import { type ISyncSchemas, SyncStateKeys } from '../db/SyncStateTable.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import { readWalletReceipts } from './WalletReceipts.ts';
import type { IObservedTransactionRecord } from '../db/ObservedTransactionsTable.ts';

export type IIndexedWalletActivityBlock = IIndexerSpec['/v2/activity/:address']['responseType']['blocks'][number];

const custodyFlowActivityMask = AccountActivityKind.Transfer | AccountActivityKind.Crosschain;
const archivePrefetchSize = 10;
const walletHistoryRecoveryVersion = 1;

export class WalletHistoryRecovery {
  public data: {
    state: 'ready' | 'queued' | 'checking' | 'restoring' | 'waiting' | 'error';
    completedCount: number;
    totalCount: number;
    throughBlock: number;
    targetBlock: number;
    error: string;
  } = { state: 'ready', completedCount: 0, totalCount: 0, throughBlock: 0, targetBlock: 0, error: '' };

  private readonly scheduler: FinalizedHistoryScheduler;
  private readonly dbPromise: Promise<Db>;
  private readonly blockWatch: BlockWatch;
  private readonly currency: Currency;
  private readonly recoveryWallets: readonly WalletForArgon[];
  private readonly ownedAddresses: readonly string[];
  private readonly onRecovered?: (revisions: IWalletHistoryRevisions) => void;
  private readonly walletReceiptsOwner: Pick<WalletsForArgon, 'recordFinalizedReceipts' | 'recordObservedTransactions'>;
  private liveCoverageThroughBlock = 0;
  private pendingLiveGapThroughBlock = 0;
  private includeBitcoinReceipts = false;
  private miningDetailsRequests = new Map<number, Promise<void>>();

  constructor({
    dbPromise,
    blockWatch,
    currency,
    recoveryWallets,
    ownedAddresses,
    onRecovered,
    walletReceiptsOwner,
  }: {
    dbPromise: Promise<Db>;
    blockWatch: BlockWatch;
    currency: Currency;
    recoveryWallets: readonly WalletForArgon[];
    ownedAddresses: readonly string[];
    onRecovered?: (revisions: IWalletHistoryRevisions) => void;
    walletReceiptsOwner: Pick<WalletsForArgon, 'recordFinalizedReceipts' | 'recordObservedTransactions'>;
  }) {
    this.dbPromise = dbPromise;
    this.blockWatch = blockWatch;
    this.currency = currency;
    this.recoveryWallets = recoveryWallets;
    this.ownedAddresses = ownedAddresses;
    this.onRecovered = onRecovered;
    this.walletReceiptsOwner = walletReceiptsOwner;
    this.scheduler = new FinalizedHistoryScheduler(
      async (targetBlock, force) => {
        if (force) this.includeBitcoinReceipts = true;
        Object.assign(this.data, {
          state: 'checking',
          targetBlock,
          completedCount: 0,
          totalCount: 0,
          error: '',
        });
        try {
          const recoveredBlock = await this.recover(targetBlock, force);
          this.liveCoverageThroughBlock = Math.max(this.liveCoverageThroughBlock, recoveredBlock);
          this.data.throughBlock = recoveredBlock;
          this.data.state = recoveredBlock < targetBlock ? 'waiting' : 'ready';
          if (recoveredBlock >= targetBlock) this.includeBitcoinReceipts = false;
          if (recoveredBlock >= this.pendingLiveGapThroughBlock) this.pendingLiveGapThroughBlock = 0;
          return recoveredBlock;
        } catch (error) {
          this.data.state = 'error';
          this.data.error = error instanceof Error ? error.message : String(error);
          console.warn(`Wallet history recovery failed through block ${targetBlock.toLocaleString()}`, error);
          throw error;
        } finally {
          const db = await this.dbPromise;
          this.onRecovered?.({
            transfers: db.walletTransfersTable.revision,
            argonotCustody: db.walletTransfersTable.argonotCustodyRevision ?? 0,
            asOfBlock: this.liveCoverageThroughBlock,
          });
        }
      },
      undefined,
      { pauseOnNonRetryableError: true },
    );
  }

  public retrieveMiningBidDetails(bids: IBidsFile, feePayerAddresses: readonly string[]): Promise<void> {
    const cohortId = bids.cohortActivationFrameId;
    const pending = this.miningDetailsRequests.get(cohortId);
    if (pending) return pending;

    const request = this.readMiningBidDetails(bids, feePayerAddresses).finally(() => {
      this.miningDetailsRequests.delete(cohortId);
    });
    this.miningDetailsRequests.set(cohortId, request);
    return request;
  }

  public async prepare(): Promise<boolean> {
    this.data.state = 'checking';
    try {
      const db = await this.dbPromise;
      const walletHistory = await db.syncStateTable.get(SyncStateKeys.WalletHistory);
      if (this.hasMatchingScope(walletHistory)) {
        this.includeBitcoinReceipts ||= Object.values(walletHistory.activityMasks).some(
          mask => (mask & AccountActivityKind.BitcoinMint) !== 0,
        );
        const scannedThroughBlock = walletHistory.scannedThroughBlock ?? walletHistory.asOfBlock;
        this.data.throughBlock = Math.min(
          walletHistory.asOfBlock,
          scannedThroughBlock,
          ...(walletHistory.gaps ?? []).map(gap => gap.fromBlock - 1),
        );
        this.data.state = 'queued';
        return (
          this.includeBitcoinReceipts || !!walletHistory.gaps?.length || scannedThroughBlock < walletHistory.asOfBlock
        );
      }

      await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, {
        asOfBlock: 0,
        addresses: [...new Set(this.ownedAddresses)].sort(),
        activityMasks: this.getActivityMasks(),
        recoveryVersion: walletHistoryRecoveryVersion,
      });
      this.liveCoverageThroughBlock = 0;
      this.pendingLiveGapThroughBlock = 0;
      this.includeBitcoinReceipts = false;
      this.data.throughBlock = 0;
      this.data.state = 'queued';
      return true;
    } catch (error) {
      this.data.state = 'error';
      this.data.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  public async hasCompleteCoverage(targetBlock: number): Promise<boolean> {
    this.data.targetBlock = Math.max(this.data.targetBlock, targetBlock);
    try {
      const db = await this.dbPromise;
      const walletHistory = await db.syncStateTable.get(SyncStateKeys.WalletHistory);
      if (!walletHistory?.definitionVersion || !this.hasMatchingScope(walletHistory)) {
        this.liveCoverageThroughBlock = 0;
        return false;
      }

      this.liveCoverageThroughBlock = Math.max(this.liveCoverageThroughBlock, walletHistory.asOfBlock);
      if (walletHistory.gaps?.some(gap => gap.toBlock > walletHistory.asOfBlock)) {
        this.pendingLiveGapThroughBlock = Math.max(
          this.pendingLiveGapThroughBlock,
          walletHistory.scannedThroughBlock ?? 0,
        );
      }
      const isComplete = this.liveCoverageThroughBlock >= targetBlock;
      const scanIsComplete =
        !walletHistory.gaps?.length &&
        (walletHistory.scannedThroughBlock ?? walletHistory.asOfBlock) >= this.data.targetBlock;
      if (isComplete && scanIsComplete) {
        this.data.state = 'ready';
        this.data.error = '';
      }
      return isComplete;
    } catch (error) {
      this.data.state = 'error';
      this.data.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  public advanceLiveCoverage(blockNumber: number): void {
    if (this.pendingLiveGapThroughBlock > this.liveCoverageThroughBlock) return;
    this.liveCoverageThroughBlock = Math.max(this.liveCoverageThroughBlock, blockNumber);
  }

  public markLiveGap({ afterBlock, toBlock }: { afterBlock: number; toBlock: number }): void {
    this.liveCoverageThroughBlock = Math.min(this.liveCoverageThroughBlock, afterBlock);
    this.pendingLiveGapThroughBlock = Math.max(this.pendingLiveGapThroughBlock, toBlock);
  }

  public queue(targetBlock: number): void {
    if (this.data.state === 'ready' || this.data.state === 'queued' || this.data.state === 'error') {
      this.data.targetBlock = Math.max(this.data.targetBlock, targetBlock);
      if (this.data.state !== 'error' && targetBlock > this.scheduler.processedThroughBlock) this.data.state = 'queued';
    }
    this.scheduler.queue(targetBlock);
  }

  public recoverNow(targetBlock: number, force = false): Promise<void> {
    return this.scheduler.runNow(targetBlock, force);
  }

  public async retry(): Promise<void> {
    const targetBlock = this.data.targetBlock || this.blockWatch.finalizedBlockHeader.blockNumber;
    this.data.state = 'checking';
    this.data.error = '';
    const needsRecovery = await this.prepare();
    if (!needsRecovery && (await this.hasCompleteCoverage(targetBlock))) return;
    await this.recoverNow(targetBlock);
  }

  public close(): Promise<void> {
    return this.scheduler.close();
  }

  public async readCollections(receipts: readonly IAccountCollectionRecord[]): Promise<IAccountCollectionRecord[]> {
    const blocks = new Map(receipts.map(receipt => [receipt.blockNumber, receipt]));
    const recovered: IAccountCollectionRecord[] = [];
    for (const receipt of blocks.values()) {
      const records = await this.blockWatch.withBackgroundArchiveRead(async () => {
        const block = await this.blockWatch.getHeader(receipt);
        const { events } = await this.blockWatch.getEventsWithSpec(block);
        return readCollectionReceipts(block, events, this.ownedAddresses);
      });
      recovered.push(...records);
    }
    return recovered;
  }

  public async findActivityBlocks(
    address: string,
    blocksByNumber: Map<number, IIndexedWalletActivityBlock>,
    blockRange: [afterBlock: number, toBlock: number],
  ): Promise<{
    asOfBlock: number;
    definitionVersion: number;
    gaps?: ISyncSchemas[SyncStateKeys.WalletHistory]['gaps'];
  }> {
    const [afterBlock, toBlock] = blockRange;
    let activityMask = this.getActivityMasks()[address];
    if (activityMask === undefined) throw new Error(`Wallet history does not own ${address}`);
    if (this.includeBitcoinReceipts) activityMask |= AccountActivityKind.BitcoinMint;

    const activity = await findAddressActivity(address, {
      afterBlock,
      toBlock,
      activityMask,
    });
    for (const indexedBlock of activity.blocks) {
      if ((indexedBlock.activityMask & activityMask) === 0) continue;

      const existing = blocksByNumber.get(indexedBlock.blockNumber);
      if (
        existing &&
        (existing.blockHash.toLowerCase() !== indexedBlock.blockHash.toLowerCase() ||
          existing.specVersion !== indexedBlock.specVersion)
      ) {
        throw new Error(`Wallet history index returned conflicting block ${indexedBlock.blockNumber.toLocaleString()}`);
      }
      blocksByNumber.set(indexedBlock.blockNumber, {
        ...indexedBlock,
        activityMask: (existing?.activityMask ?? 0) | indexedBlock.activityMask,
      });
    }
    return {
      asOfBlock: Math.max(afterBlock, activity.asOfBlock),
      definitionVersion: activity.definitionVersion,
      gaps: activity.coverage.gaps,
    };
  }

  private async recover(targetBlock: number, force: boolean): Promise<number> {
    const db = await this.dbPromise;
    const savedState = await db.syncStateTable.get(SyncStateKeys.WalletHistory);
    const hasMatchingScope = this.hasMatchingScope(savedState);
    if (hasMatchingScope) {
      this.includeBitcoinReceipts ||= Object.values(savedState.activityMasks).some(
        mask => (mask & AccountActivityKind.BitcoinMint) !== 0,
      );
    }
    let confirmedThroughBlock = hasMatchingScope ? savedState.asOfBlock : 0;
    let scannedThroughBlock = 0;
    let previousGaps: NonNullable<ISyncSchemas[SyncStateKeys.WalletHistory]['gaps']> = [];
    if (!force && hasMatchingScope) {
      scannedThroughBlock = savedState.scannedThroughBlock ?? confirmedThroughBlock;
      previousGaps = savedState.gaps ?? [];
    }
    let afterBlock = Math.min(
      confirmedThroughBlock,
      scannedThroughBlock,
      ...previousGaps.map(gap => gap.fromBlock - 1),
    );
    if (!force && !this.includeBitcoinReceipts && afterBlock >= targetBlock) return afterBlock;
    if (force) {
      await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, {
        ...savedState,
        asOfBlock: confirmedThroughBlock,
        addresses: [...new Set(this.ownedAddresses)].sort(),
        activityMasks: this.getActivityMasks(this.includeBitcoinReceipts),
        scannedThroughBlock: 0,
        gaps: [],
      });
    }

    const indexedBlocks = new Map<number, IIndexedWalletActivityBlock>();
    const recoveryAddresses = Object.keys(this.getActivityMasks()).sort();
    // The lowest indexer asOfBlock prevents claiming blocks the indexer has not safely covered.
    let indexedAccounts = await Promise.all(
      recoveryAddresses.map(address => this.findActivityBlocks(address, indexedBlocks, [afterBlock, targetBlock])),
    );
    let definitionVersions = new Set(indexedAccounts.map(result => result.definitionVersion));
    if (definitionVersions.size !== 1) throw new Error('Wallet history index returned conflicting definition versions');

    let definitionVersion = indexedAccounts[0]?.definitionVersion ?? 0;
    if (savedState?.definitionVersion !== definitionVersion) {
      confirmedThroughBlock = 0;
      this.liveCoverageThroughBlock = 0;
      scannedThroughBlock = 0;
      previousGaps = [];
      if (afterBlock > 0) {
        afterBlock = 0;
        indexedBlocks.clear();
        indexedAccounts = await Promise.all(
          recoveryAddresses.map(address => this.findActivityBlocks(address, indexedBlocks, [afterBlock, targetBlock])),
        );
        definitionVersions = new Set(indexedAccounts.map(result => result.definitionVersion));
        if (definitionVersions.size !== 1)
          throw new Error('Wallet history index returned conflicting definition versions');
        definitionVersion = indexedAccounts[0]?.definitionVersion ?? 0;
      }
    }
    const recoveredThroughBlock = Math.min(targetBlock, ...indexedAccounts.map(result => result.asOfBlock));
    const indexedGaps = indexedAccounts.flatMap(result => result.gaps ?? []);
    const gaps = [...new Map(indexedGaps.map(gap => [`${gap.fromBlock}:${gap.toBlock}:${gap.reason}`, gap])).values()]
      .filter(gap => gap.fromBlock <= recoveredThroughBlock && gap.toBlock > afterBlock)
      .map(gap => ({
        ...gap,
        fromBlock: Math.max(gap.fromBlock, afterBlock + 1),
        toBlock: Math.min(gap.toBlock, recoveredThroughBlock),
      }));
    const failures: unknown[] = gaps.map(gap => new Error(gap.reason));
    const backlog = [...indexedBlocks.values()]
      .filter(indexedBlock => indexedBlock.blockNumber <= recoveredThroughBlock)
      .filter(indexedBlock => {
        if (indexedBlock.blockNumber > scannedThroughBlock) return true;
        return previousGaps.some(
          gap => gap.fromBlock <= indexedBlock.blockNumber && indexedBlock.blockNumber <= gap.toBlock,
        );
      })
      .sort((left, right) => left.blockNumber - right.blockNumber);
    this.data.throughBlock = afterBlock;
    this.data.totalCount = backlog.length;
    this.data.state = 'restoring';
    const checkpoint = {
      asOfBlock: confirmedThroughBlock,
      recoveryVersion: walletHistoryRecoveryVersion,
      addresses: [...new Set(this.ownedAddresses)].sort(),
      activityMasks: this.getActivityMasks(this.includeBitcoinReceipts),
      definitionVersion,
    };
    for (let offset = 0; offset < backlog.length; offset += archivePrefetchSize) {
      const chunk = backlog.slice(offset, offset + archivePrefetchSize);
      const prefetchedBlocks = await Promise.allSettled(
        chunk.map(indexedBlock =>
          this.blockWatch.withBackgroundArchiveRead(async () => {
            const block = await this.blockWatch.getHeader(indexedBlock.blockNumber);
            if (block.blockHash.toLowerCase() !== indexedBlock.blockHash.toLowerCase()) {
              throw new Error(
                `Wallet history index hash mismatch at block ${indexedBlock.blockNumber.toLocaleString()}: expected ${indexedBlock.blockHash}, received ${block.blockHash}`,
              );
            }

            const eventSnapshot = await this.blockWatch.getEventsWithSpec(block);
            if (eventSnapshot.specVersion !== indexedBlock.specVersion) {
              throw new Error(
                `Wallet history index runtime mismatch at block ${indexedBlock.blockNumber.toLocaleString()}: expected spec ${indexedBlock.specVersion}, received ${eventSnapshot.specVersion}`,
              );
            }

            const observed = await readObservedTransactions({
              blockWatch: this.blockWatch,
              block,
              eventSnapshot,
              ownedAddresses: this.ownedAddresses,
            });
            const transfersByWallet = this.recoveryWallets.map(wallet => {
              const filter = new AccountEventsFilter(wallet.address, this.ownedAddresses);
              filter.process(eventSnapshot.events);
              return filter.transfers;
            });
            let prices;
            if (transfersByWallet.some(transfers => transfers.length)) {
              prices = await this.currency.fetchMainchainRatesAtBlock({ api: eventSnapshot.api, block });
            }
            return { block, eventSnapshot, observed, transfersByWallet, prices };
          }),
        ),
      );

      // Archive reads are parallel within a small window, while database writes
      // remain ordered exactly as they occurred on chain.
      for (const [index, result] of prefetchedBlocks.entries()) {
        if (result.status === 'rejected') {
          failures.push(result.reason);
          const blockNumber = chunk[index].blockNumber;
          gaps.push({
            fromBlock: blockNumber,
            toBlock: blockNumber,
            reason: result.reason instanceof Error ? result.reason.message : String(result.reason),
          });
          continue;
        }

        const { block, eventSnapshot, observed, transfersByWallet, prices } = result.value;
        await this.walletReceiptsOwner.recordObservedTransactions(observed, eventSnapshot.api);
        await this.walletReceiptsOwner.recordFinalizedReceipts(
          readWalletReceipts(block, eventSnapshot.events, this.ownedAddresses),
        );
        const collections = readCollectionReceipts(block, eventSnapshot.events, this.ownedAddresses);
        if (collections.length) {
          await db.transaction(async transaction => {
            for (const record of collections) await transaction.accountCollectionsTable.insert(record);
          });
        }
        if (prices) {
          await db.transaction(async transaction => {
            for (const [index, wallet] of this.recoveryWallets.entries()) {
              await wallet.saveFinalizedTransfers(
                { block: { ...block, isFinalized: true }, transfers: transfersByWallet[index] },
                prices,
                transaction,
              );
            }
          });
        }
      }

      const chunkEnd = chunk.at(-1)!.blockNumber;
      const unattemptedGaps = previousGaps
        .filter(gap => gap.toBlock > chunkEnd)
        .map(gap => ({ ...gap, fromBlock: Math.max(gap.fromBlock, chunkEnd + 1) }));
      await this.saveCoverage({
        ...checkpoint,
        scannedThroughBlock: Math.max(scannedThroughBlock, chunkEnd),
        gaps: [...gaps, ...unattemptedGaps],
      });
      this.data.completedCount += chunk.length;
      if (
        prefetchedBlocks.every(result => result.status === 'rejected' && isRetryableHistoryRecoveryError(result.reason))
      ) {
        throw new AggregateError(failures, 'Wallet history is temporarily unavailable. Recovery will retry.');
      }
    }

    // A regressed indexer cannot clear holes beyond its current coverage.
    for (const gap of previousGaps) {
      if (gap.toBlock <= recoveredThroughBlock) continue;
      gaps.push({ ...gap, fromBlock: Math.max(gap.fromBlock, recoveredThroughBlock + 1) });
    }
    const scanned = Math.max(scannedThroughBlock, recoveredThroughBlock);
    await this.saveCoverage({
      ...checkpoint,
      activityMasks: this.getActivityMasks(this.includeBitcoinReceipts && (gaps.length > 0 || scanned < targetBlock)),
      scannedThroughBlock: scanned,
      gaps,
    });
    if (gaps.length)
      throw new AggregateError(
        failures,
        `Wallet history has ${gaps.length} missing block ranges. Retry to recover them.`,
      );
    return scanned;
  }

  private async saveCoverage({
    asOfBlock,
    scannedThroughBlock = asOfBlock,
    gaps = [],
    ...checkpoint
  }: ISyncSchemas[SyncStateKeys.WalletHistory]): Promise<void> {
    const recoveredThroughBlock = Math.max(0, Math.min(scannedThroughBlock, ...gaps.map(gap => gap.fromBlock - 1)));
    // A failed rescan does not invalidate receipts already confirmed for this scope and definition.
    const confirmedThroughBlock = Math.max(asOfBlock, recoveredThroughBlock);
    const db = await this.dbPromise;
    await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, {
      ...checkpoint,
      asOfBlock: confirmedThroughBlock,
      scannedThroughBlock,
      gaps,
    });
    this.liveCoverageThroughBlock = Math.max(this.liveCoverageThroughBlock, recoveredThroughBlock);
    this.data.throughBlock = recoveredThroughBlock;
    if (gaps.some(gap => gap.toBlock > confirmedThroughBlock)) {
      this.pendingLiveGapThroughBlock = Math.max(this.pendingLiveGapThroughBlock, scannedThroughBlock);
    }
  }

  private async readMiningBidDetails(bids: IBidsFile, feePayerAddresses: readonly string[]): Promise<void> {
    if (bids.cohortBiddingFrameId !== bids.cohortActivationFrameId - 1)
      throw new Error('The recorded mining auction has inconsistent frame information.');
    if (!bids.lastBlockNumber || bids.biddingFrameRewardTicksRemaining > 0)
      throw new Error('The mining server has not finished recording this auction.');

    const finalizedHeight = this.blockWatch.finalizedBlockHeader?.blockNumber ?? 0;
    const blockNumbers = Object.keys(bids.transactionFeesByBlock)
      .map(Number)
      .sort((left, right) => left - right);
    if (
      bids.lastBlockNumber > finalizedHeight ||
      blockNumbers.some(number => !Number.isSafeInteger(number) || number <= 0 || number > finalizedHeight)
    ) {
      throw new Error('Wait for the recorded mining bids to finalize, then retry.');
    }

    const db = await this.dbPromise;
    const feePayers = new Set(feePayerAddresses);
    for (const number of blockNumbers) {
      await this.blockWatch.withBackgroundArchiveRead(async () => {
        const block = await this.blockWatch.getHeader(number);
        const eventSnapshot = await this.blockWatch.getEventsWithSpec(block);
        const indexes = new Set<number>();
        for (const { event, phase } of eventSnapshot.events) {
          if (phase.type !== 'ApplyExtrinsic') continue;
          if (event.section !== 'transactionPayment' || event.method !== 'TransactionFeePaid') continue;
          if (feePayers.has(event.data.who)) indexes.add(phase.value);
        }
        if (!indexes.size) return;

        const [submitted, observed] = await Promise.all([
          db.transactionsTable.fetchAll(block.blockHash),
          db.observedTransactionsTable.fetchAll(block.blockHash),
        ]);
        for (const transaction of submitted) {
          if (!transaction.extrinsicHash || !transaction.extrinsicMethodJson) {
            throw new Error('A saved transaction is missing its original call. Its recorded details remain available.');
          }
          if (transaction.blockExtrinsicIndex !== undefined) indexes.delete(transaction.blockExtrinsicIndex);
        }
        if (!indexes.size) return;

        const records = await readExecutedTransactions({
          blockWatch: this.blockWatch,
          block,
          eventSnapshot,
          indexes,
          saved: observed,
        });
        await this.walletReceiptsOwner.recordObservedTransactions(records, eventSnapshot.api);
      });
    }
  }

  private getActivityMasks(includeBitcoinReceipts = false): Record<string, number> {
    const activityMasks: Record<string, number> = {};
    for (const wallet of this.recoveryWallets) {
      activityMasks[wallet.address] = (activityMasks[wallet.address] ?? 0) | custodyFlowActivityMask;
      if (includeBitcoinReceipts) activityMasks[wallet.address] |= AccountActivityKind.BitcoinMint;
    }
    return Object.fromEntries(Object.entries(activityMasks).sort());
  }

  private hasMatchingScope(
    walletHistory: ISyncSchemas[SyncStateKeys.WalletHistory] | null,
  ): walletHistory is ISyncSchemas[SyncStateKeys.WalletHistory] {
    if (!walletHistory) return false;
    const activityMasks = this.getActivityMasks();
    const storedActivityMasks = walletHistory.activityMasks ?? {};
    if (Object.keys(activityMasks).length !== Object.keys(storedActivityMasks).length) return false;
    if (Object.entries(activityMasks).some(([address, mask]) => (storedActivityMasks[address] & mask) !== mask))
      return false;

    const addresses = [...new Set(this.ownedAddresses)].sort();
    const storedAddresses = [...(walletHistory.addresses ?? [])].sort();
    return (
      addresses.length === storedAddresses.length &&
      addresses.every((address, index) => address === storedAddresses[index])
    );
  }
}

/** Retain exact executed calls; ambient payments use WalletReceipts instead. */
export async function readObservedTransactions({
  blockWatch,
  block,
  eventSnapshot,
  ownedAddresses,
}: {
  blockWatch: BlockWatch;
  block: IBlockHeaderInfo;
  eventSnapshot: Awaited<ReturnType<BlockWatch['getEventsWithSpec']>>;
  ownedAddresses: readonly string[];
}): Promise<Omit<IObservedTransactionRecord, 'id'>[]> {
  const indexes = new Set<number>();
  for (const address of ownedAddresses) {
    const filter = new AccountEventsFilter(address, ownedAddresses);
    filter.process(eventSnapshot.events);
    for (const transfer of filter.transfers) indexes.add(transfer.extrinsicIndex);
  }
  for (const collection of readCollectionReceipts(block, eventSnapshot.events, ownedAddresses)) {
    if (collection.extrinsicIndex === undefined) continue;
    if (collection.extrinsicIndex < 0) continue;
    indexes.add(collection.extrinsicIndex);
  }
  if (!indexes.size) return [];

  return await readExecutedTransactions({ blockWatch, block, eventSnapshot, indexes });
}

async function readExecutedTransactions({
  blockWatch,
  block,
  eventSnapshot,
  indexes,
  saved = [],
}: Omit<Parameters<typeof readObservedTransactions>[0], 'ownedAddresses'> & {
  indexes: ReadonlySet<number>;
  saved?: readonly IObservedTransactionRecord[];
}): Promise<Omit<IObservedTransactionRecord, 'id'>[]> {
  const { api, events } = eventSnapshot;
  const savedByIndex = new Map(saved.map(record => [record.blockExtrinsicIndex, record]));
  let signedBlock: Awaited<ReturnType<BlockWatch['getBlock']>> | undefined;
  if ([...indexes].some(index => !savedByIndex.has(index))) signedBlock = await blockWatch.getBlock(block);
  const records: Omit<IObservedTransactionRecord, 'id'>[] = [];
  for (const index of indexes) {
    let record: Omit<IObservedTransactionRecord, 'id'>;
    const previous = savedByIndex.get(index);
    if (previous) {
      const { id: _id, ...original } = previous;
      record = original;
    } else {
      const encoded = signedBlock?.block.extrinsics[index];
      if (!encoded) throw new Error(`Missing extrinsic ${index} in block ${block.blockNumber}`);
      const extrinsic = api.registry.createType('Extrinsic', encoded.toHex());
      record = {
        extrinsicHash: extrinsic.hash.toHex(),
        extrinsicHex: extrinsic.toHex(),
        extrinsicMethodJson: extrinsic.method.toHuman(),
        runtimeVersionJson: api.runtimeVersion.toJSON(),
        blockHeight: block.blockNumber,
        blockHash: block.blockHash,
        blockTime: new Date(block.blockTime),
        blockExtrinsicIndex: index,
        blockExtrinsicEventsJson: [],
      };
      if (extrinsic.isSigned) {
        record.accountAddress = extrinsic.signer.toString();
        record.txNonce = extrinsic.nonce.toNumber();
      }
    }
    const { error, extrinsicEvents } = await TransactionEvents.getErrorAndFeeForTransaction({
      client: api,
      extrinsicIndex: index,
      events,
    });
    const feePaid = extrinsicEvents.find(
      event => event.section === 'transactionPayment' && event.method === 'TransactionFeePaid',
    );
    record.blockExtrinsicEventsJson = events.flatMap(({ event, phase }, eventIndex) => {
      if (phase.type !== 'ApplyExtrinsic' || phase.value !== index) return [];
      return [{ event, eventIndex }];
    });
    if (error && !record.blockExtrinsicErrorJson) record.blockExtrinsicErrorJson = { ...error, message: error.message };
    if (feePaid) {
      record.feePayerAddress = feePaid.data.who;
      record.txFeePlusTip = feePaid.data.actualFee;
      record.txTip = feePaid.data.tip;
    }
    records.push(record);
  }
  return records;
}
