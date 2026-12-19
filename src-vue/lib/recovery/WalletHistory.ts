import {
  AccountActivityKind,
  AccountEventsFilter,
  type BlockWatch,
  Currency,
  type IIndexerSpec,
  TransactionEvents,
  type IBlockHeaderInfo,
} from '@argonprotocol/apps-core';
import type { Db } from '../Db.ts';
import { FinalizedHistoryScheduler } from './Scheduler.ts';
import { findAddressActivity } from '../IndexerClient.ts';
import { WalletForArgon } from '../WalletForArgon.ts';
import { readCollectionReceipts, type IWalletHistoryRevisions, WalletsForArgon } from '../WalletsForArgon.ts';
import { type ISyncSchemas, SyncStateKeys } from '../db/SyncStateTable.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import { readWalletReceipts } from './WalletReceipts.ts';
import type { IObservedTransactionRecord } from '../db/ObservedTransactionsTable.ts';

export type IIndexedWalletActivityBlock = IIndexerSpec['/v2/activity/:address']['responseType']['blocks'][number];

const custodyFlowActivityMask =
  AccountActivityKind.Transfer |
  AccountActivityKind.Crosschain |
  AccountActivityKind.BitcoinMint |
  AccountActivityKind.MiningSeat |
  AccountActivityKind.AccountBalance |
  AccountActivityKind.Fee;
const archivePrefetchSize = 10;
const walletHistoryRecoveryVersion = 1;

export class WalletHistoryRecovery {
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
    this.scheduler = new FinalizedHistoryScheduler(async (targetBlock, force) => {
      const db = await this.dbPromise;
      try {
        const recoveredBlock = await this.recover(targetBlock, force);
        this.liveCoverageThroughBlock = Math.max(this.liveCoverageThroughBlock, recoveredBlock);
        if (recoveredBlock >= this.pendingLiveGapThroughBlock) this.pendingLiveGapThroughBlock = 0;
        return recoveredBlock;
      } catch (error) {
        console.warn(`Wallet history recovery failed through block ${targetBlock.toLocaleString()}`, error);
        throw error;
      } finally {
        this.onRecovered?.({
          transfers: db.walletTransfersTable.revision,
          argonotCustody: db.walletTransfersTable.argonotCustodyRevision ?? 0,
          asOfBlock: this.liveCoverageThroughBlock,
        });
      }
    });
  }

  public async prepare(): Promise<boolean> {
    const db = await this.dbPromise;
    const walletHistory = await db.syncStateTable.get(SyncStateKeys.WalletHistory);
    if (this.hasMatchingScope(walletHistory)) return false;

    const activityMasks = this.getActivityMasks();
    const addresses = [...new Set(this.ownedAddresses)].sort();

    // The exact mask is the extraction definition. Adding a recoverable event
    // kind resets this local checkpoint and replays only sparse index matches.
    await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, {
      asOfBlock: 0,
      addresses,
      activityMasks,
      recoveryVersion: walletHistoryRecoveryVersion,
    });
    return true;
  }

  public async hasCompleteCoverage(targetBlock: number): Promise<boolean> {
    const db = await this.dbPromise;
    const walletHistory = await db.syncStateTable.get(SyncStateKeys.WalletHistory);
    if (!walletHistory?.definitionVersion || !this.hasMatchingScope(walletHistory)) {
      this.liveCoverageThroughBlock = 0;
      return false;
    }

    this.liveCoverageThroughBlock = Math.max(this.liveCoverageThroughBlock, walletHistory.asOfBlock);
    return this.liveCoverageThroughBlock >= targetBlock;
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
    this.scheduler.queue(targetBlock);
  }

  public recoverNow(targetBlock: number, force = false): Promise<void> {
    return this.scheduler.runNow(targetBlock, force);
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
  ): Promise<{ asOfBlock: number; definitionVersion: number }> {
    const [afterBlock, toBlock] = blockRange;
    const activityMask = this.getActivityMasks()[address];
    if (activityMask === undefined) throw new Error(`Wallet history does not own ${address}`);

    const activity = await findAddressActivity(address, {
      afterBlock,
      toBlock,
      activityMask,
    });
    const firstGap = activity.coverage.gaps[0];
    if (firstGap) {
      throw new Error(
        `Wallet history index has a coverage gap from block ${firstGap.fromBlock.toLocaleString()} to ${firstGap.toBlock.toLocaleString()}: ${firstGap.reason}`,
      );
    }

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
    };
  }

  private async recover(targetBlock: number, force: boolean): Promise<number> {
    const db = await this.dbPromise;
    const savedState = await db.syncStateTable.get(SyncStateKeys.WalletHistory);
    let afterBlock = force ? 0 : (savedState?.asOfBlock ?? 0);
    if (!force && afterBlock >= targetBlock) return afterBlock;

    const indexedBlocks = new Map<number, IIndexedWalletActivityBlock>();
    const recoveryAddresses = Object.keys(this.getActivityMasks()).sort();
    // The lowest indexer asOfBlock prevents claiming blocks the indexer has not safely covered.
    let indexedAccounts = await Promise.all(
      recoveryAddresses.map(address => this.findActivityBlocks(address, indexedBlocks, [afterBlock, targetBlock])),
    );
    let definitionVersions = new Set(indexedAccounts.map(result => result.definitionVersion));
    if (definitionVersions.size !== 1) throw new Error('Wallet history index returned conflicting definition versions');

    let definitionVersion = indexedAccounts[0]?.definitionVersion ?? 0;
    if (afterBlock > 0 && savedState?.definitionVersion !== definitionVersion) {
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
    const recoveredThroughBlock = Math.min(targetBlock, ...indexedAccounts.map(result => result.asOfBlock));
    const backlog = [...indexedBlocks.values()]
      .filter(indexedBlock => indexedBlock.blockNumber <= recoveredThroughBlock)
      .sort((left, right) => left.blockNumber - right.blockNumber);
    const checkpoint = {
      recoveryVersion: walletHistoryRecoveryVersion,
      addresses: [...new Set(this.ownedAddresses)].sort(),
      activityMasks: this.getActivityMasks(),
      definitionVersion,
    };
    if (!backlog.length) {
      await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, {
        asOfBlock: recoveredThroughBlock,
        ...checkpoint,
      });
      return recoveredThroughBlock;
    }

    for (let offset = 0; offset < backlog.length; offset += archivePrefetchSize) {
      const chunk = backlog.slice(offset, offset + archivePrefetchSize);
      const prefetchedBlocks = await Promise.all(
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
            return { block, eventSnapshot, observed };
          }),
        ),
      );

      // Archive reads are parallel within a small window, while database writes
      // remain ordered exactly as they occurred on chain.
      for (const { block, eventSnapshot, observed } of prefetchedBlocks) {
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
        const transfersByWallet = this.recoveryWallets.map(wallet => {
          const filter = new AccountEventsFilter(wallet.address, this.ownedAddresses);
          filter.process(eventSnapshot.events);
          return filter.transfers;
        });
        if (transfersByWallet.some(transfers => transfers.length)) {
          const prices = await this.currency.fetchMainchainRatesAtBlock({
            api: eventSnapshot.api,
            block,
          });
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

      await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, {
        asOfBlock: chunk.at(-1)!.blockNumber,
        ...checkpoint,
      });
    }

    await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, {
      asOfBlock: recoveredThroughBlock,
      ...checkpoint,
    });
    return recoveredThroughBlock;
  }

  private getActivityMasks(): Record<string, number> {
    const activityMasks: Record<string, number> = {};
    for (const wallet of this.recoveryWallets) {
      activityMasks[wallet.address] = (activityMasks[wallet.address] ?? 0) | custodyFlowActivityMask;
    }
    return Object.fromEntries(Object.entries(activityMasks).sort());
  }

  private hasMatchingScope(walletHistory: ISyncSchemas[SyncStateKeys.WalletHistory] | null): boolean {
    if (!walletHistory) return false;
    if (walletHistory.recoveryVersion !== walletHistoryRecoveryVersion) return false;

    const activityMasks = this.getActivityMasks();
    const storedActivityMasks = walletHistory.activityMasks ?? {};
    if (Object.keys(activityMasks).length !== Object.keys(storedActivityMasks).length) return false;
    if (Object.entries(activityMasks).some(([address, mask]) => storedActivityMasks[address] !== mask)) return false;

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
  block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash' | 'blockTime'>;
  eventSnapshot: Awaited<ReturnType<BlockWatch['getEventsWithSpec']>>;
  ownedAddresses: readonly string[];
}): Promise<Omit<IObservedTransactionRecord, 'id'>[]> {
  const indexes = new Set<number>();
  for (const address of ownedAddresses) {
    const filter = new AccountEventsFilter(address, ownedAddresses);
    filter.process(eventSnapshot.events);
    for (const [index] of filter.eventsByExtrinsic) {
      if (index !== null) indexes.add(index);
    }
  }
  if (!indexes.size) return [];

  const { api, events } = eventSnapshot;
  const signedBlock = await blockWatch.getBlock(block);
  const records: Omit<IObservedTransactionRecord, 'id'>[] = [];
  for (const index of indexes) {
    const encoded = signedBlock.block.extrinsics[index];
    if (!encoded) throw new Error(`Missing extrinsic ${index} in block ${block.blockNumber}`);
    const extrinsic = api.registry.createType('Extrinsic', encoded.toHex());
    const { error, extrinsicEvents } = await TransactionEvents.getErrorAndFeeForTransaction({
      client: api,
      extrinsicIndex: index,
      events,
    });
    const feePaid = extrinsicEvents.find(
      event => event.section === 'transactionPayment' && event.method === 'TransactionFeePaid',
    );
    const record: Omit<IObservedTransactionRecord, 'id'> = {
      extrinsicHash: extrinsic.hash.toHex(),
      extrinsicHex: extrinsic.toHex(),
      extrinsicMethodJson: extrinsic.method.toHuman(),
      runtimeVersionJson: api.runtimeVersion.toJSON(),
      blockHeight: block.blockNumber,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      blockExtrinsicIndex: index,
      blockExtrinsicEventsJson: events.flatMap(({ event, phase }, eventIndex) => {
        if (phase.type !== 'ApplyExtrinsic' || phase.value !== index) return [];
        return [{ event, eventIndex }];
      }),
    };
    if (error) record.blockExtrinsicErrorJson = { ...error, message: error.message };
    if (extrinsic.isSigned) {
      record.accountAddress = extrinsic.signer.toString();
      record.txNonce = extrinsic.nonce.toNumber();
    }
    if (feePaid) {
      record.feePayerAddress = feePaid.data.who;
      record.txFeePlusTip = feePaid.data.actualFee;
      record.txTip = feePaid.data.tip;
    }
    records.push(record);
  }
  return records;
}
