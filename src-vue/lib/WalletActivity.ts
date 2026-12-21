import { MiningFrames, type ArgonClient, type RuntimeEvent } from '@argonprotocol/apps-core';
import { createMiningBidCommitment, type MiningBidRange } from '@argonprotocol/mainchain';
import type { Call } from '@polkadot/types/interfaces';
import { ExtrinsicType, TransactionStatus, type ITransactionRecord } from './db/TransactionsTable.ts';
import type { IVaultRevenueEventsRecord } from './db/VaultRevenueEventsTable.ts';
import type { IWalletTransferRecord } from './db/WalletTransfersTable.ts';
import { readVaultCollectedRevenue } from './recovery/MyVault.ts';
import type { IVaultCollectMetadata } from './VaultCollectBuilder.ts';
import type { IWalletReceipt } from './db/WalletReceiptsTable.ts';
import type { IAccountCollectionRecord } from './db/AccountCollectionsTable.ts';
import type { IObservedTransactionRecord } from './db/ObservedTransactionsTable.ts';
import type { ITransactionMoveMetadata } from './txs/Balance.transfer.ts';
import type { ICrosschainInboundTransferRecord } from './db/CrosschainInboundTransfersTable.ts';
import type { ICrosschainOutboundTransferRecord } from './db/CrosschainOutboundTransfersTable.ts';
import type { IBitcoinReleaseRecord } from '../interfaces/IBitcoinReleaseRecord.ts';
import { getObservedTransactionFailureMessage } from './TransactionInfo.ts';
import type { IMiningBidHistoryRecord } from './db/CohortsTable.ts';

export type RecordedCall = Pick<Call, 'section' | 'method'> & {
  args?: Record<string, unknown>;
  fundingAccount?: string;
};

export type WalletActivityType =
  | 'transfer'
  | 'ethereum'
  | 'tokenGateway'
  | 'faucet'
  | 'submittedTransaction'
  | 'automaticPayment'
  | 'collection'
  | 'miningAuction';

export type WalletActivitySource =
  | 'walletTransfer'
  | 'submittedTransaction'
  | 'observedTransaction'
  | 'workflow'
  | 'receipt'
  | 'collection'
  | 'miningAuction';

export interface IWalletActivityRecord {
  id: string;
  source: WalletActivitySource;
  activityType: WalletActivityType;
  walletAddress: string;
  walletName?: string;
  blockNumber?: number;
  blockHash?: string;
  extrinsicIndex: number | null;
  isFinalized: boolean;
  amount?: bigint;
  currency?: IWalletTransferRecord['currency'];
  otherParty?: string;
  otherPartyName?: string;
  transfer?: IWalletTransferRecord;
  transfers?: readonly IWalletTransferRecord[];
  transaction?: ITransactionRecord;
  transactions?: readonly ITransactionRecord[];
  observedTransaction?: IObservedTransactionRecord;
  observedTransactions?: readonly IObservedTransactionRecord[];
  inboundTransfer?: ICrosschainInboundTransferRecord;
  outboundTransfer?: ICrosschainOutboundTransferRecord;
  bitcoinReleases?: readonly IBitcoinReleaseRecord[];
  occurredAt?: Date;
  receipts?: IWalletReceipt[];
  collections?: IAccountCollectionRecord[];
  miningAuction?: IMiningBidHistoryRecord;
}

export function buildWalletActivity(args: {
  transfers: IWalletTransferRecord[];
  transactions?: ITransactionRecord[];
  observedTransactions?: IObservedTransactionRecord[];
  vaultRevenueEvents?: readonly IVaultRevenueEventsRecord[];
  receipts?: readonly IWalletReceipt[];
  collections?: readonly IAccountCollectionRecord[];
  miningBidClient?: ArgonClient;
  miningAuctions?: readonly IMiningBidHistoryRecord[];
  finalizedMiningFrameId?: number;
}): IWalletActivityRecord[] {
  const {
    transfers,
    transactions = [],
    observedTransactions = [],
    vaultRevenueEvents = [],
    receipts = [],
    collections = [],
    miningBidClient,
    miningAuctions: recordedAuctions = [],
    finalizedMiningFrameId,
  } = args;
  const transactionsByBlockExtrinsic = new Map<string, ITransactionRecord>();
  for (const transaction of transactions) {
    if (!transaction.blockHash || transaction.blockExtrinsicIndex === undefined) continue;

    const key = blockExtrinsicKey(transaction.blockHash, transaction.blockExtrinsicIndex);
    if (!transactionsByBlockExtrinsic.has(key)) transactionsByBlockExtrinsic.set(key, transaction);
  }

  const submittedHashes = new Set(transactions.map(record => record.extrinsicHash));
  const observations = observedTransactions.filter(
    record =>
      !submittedHashes.has(record.extrinsicHash) &&
      !transactionsByBlockExtrinsic.has(blockExtrinsicKey(record.blockHash, record.blockExtrinsicIndex)),
  );
  const observationsByBlockExtrinsic = new Map(
    observations.map(record => [blockExtrinsicKey(record.blockHash, record.blockExtrinsicIndex), record]),
  );
  const consumedObservationIds = new Set<number>();
  const consumedTransactionIds = new Set<number>();
  const consumedTransferIds = new Set<number>();
  const activities: IWalletActivityRecord[] = [];
  const internalTransfersByIdentity = new Map<string, IWalletTransferRecord>();
  for (const transfer of transfers) {
    if (transfer.isInternal && transfer.otherParty) {
      internalTransfersByIdentity.set(internalTransferKey(transfer), transfer);
    }
  }

  for (const transfer of transfers) {
    if (consumedTransferIds.has(transfer.id)) continue;

    let activityTransfer = transfer;
    let otherPartyName: string | undefined;
    if (transfer.isInternal && transfer.otherParty) {
      const counterpart = internalTransfersByIdentity.get(
        internalTransferKey({
          ...transfer,
          walletAddress: transfer.otherParty,
          otherParty: transfer.walletAddress,
          amount: -transfer.amount,
        }),
      );
      if (counterpart && counterpart.id !== transfer.id) {
        consumedTransferIds.add(transfer.id);
        consumedTransferIds.add(counterpart.id);
        activityTransfer = transfer.amount < 0n ? transfer : counterpart;
        otherPartyName = activityTransfer.id === transfer.id ? counterpart.walletName : transfer.walletName;
      }
    }

    const matchingTransaction = transactionsByBlockExtrinsic.get(
      blockExtrinsicKey(activityTransfer.blockHash, activityTransfer.extrinsicIndex),
    );
    if (matchingTransaction) consumedTransactionIds.add(matchingTransaction.id);
    const observedTransaction = observationsByBlockExtrinsic.get(
      blockExtrinsicKey(activityTransfer.blockHash, activityTransfer.extrinsicIndex),
    );
    if (observedTransaction) consumedObservationIds.add(observedTransaction.id);

    const matchingActivity = activities.find(activity => {
      if (activityTransfer.transferType !== 'transfer' || activity.transfer?.transferType !== 'transfer') return false;
      if (activity.walletAddress !== activityTransfer.walletAddress) return false;
      if (matchingTransaction) return activity.transaction?.id === matchingTransaction.id;
      if (observedTransaction) return activity.observedTransaction?.id === observedTransaction.id;
      return false;
    });
    if (matchingActivity) {
      matchingActivity.transfers = [...(matchingActivity.transfers ?? []), activityTransfer];
      if (matchingActivity.otherParty !== activityTransfer.otherParty) {
        delete matchingActivity.otherParty;
        delete matchingActivity.otherPartyName;
      }
      continue;
    }

    activities.push({
      id: `transfer:${activityTransfer.id}`,
      source: 'walletTransfer',
      activityType: activityTransfer.transferType === 'transfer' ? 'transfer' : activityTransfer.transferType,
      walletAddress: activityTransfer.walletAddress,
      walletName: activityTransfer.walletName,
      blockNumber: activityTransfer.blockNumber,
      blockHash: activityTransfer.blockHash,
      extrinsicIndex: activityTransfer.extrinsicIndex,
      isFinalized: true,
      amount: activityTransfer.amount,
      currency: activityTransfer.currency,
      otherParty: activityTransfer.otherParty,
      otherPartyName,
      transfer: activityTransfer,
      transfers: [activityTransfer],
      transaction: matchingTransaction,
      observedTransaction,
      occurredAt: activityTransfer.blockTime ?? activityTransfer.createdAt,
    });
  }

  for (const transaction of transactions) {
    if (consumedTransactionIds.has(transaction.id)) continue;

    const activity: IWalletActivityRecord = {
      id: `transaction:${transaction.id}`,
      source: 'submittedTransaction',
      activityType: 'submittedTransaction',
      walletAddress: transaction.accountAddress,
      blockNumber: transaction.blockHeight ?? transaction.submittedAtBlockHeight,
      blockHash: transaction.blockHash,
      extrinsicIndex: transaction.blockExtrinsicIndex ?? null,
      isFinalized: transaction.isFinalized,
      transaction,
      occurredAt: transaction.blockTime ?? transaction.submittedAtTime,
    };

    if (transaction.extrinsicType === ExtrinsicType.Transfer) {
      // Vault revenue forwarding stores its single ARGN amount directly instead of using assetsToMove.
      const amount = (transaction.metadataJson as { amount?: bigint }).amount;
      if (amount !== undefined) {
        activity.amount = amount;
        activity.currency = 'argon';
      }
    }

    activities.push(activity);
  }

  const remainingObservations = observations.filter(record => !consumedObservationIds.has(record.id));
  for (const group of groupObservedMiningBids(remainingObservations, miningBidClient)) {
    const observedTransaction =
      group.findLast(record =>
        readHistoryCalls(record.extrinsicMethodJson).some(
          call => call.section === 'miningSlot' && call.method === 'bidMax' && !!call.args?.salt,
        ),
      ) ?? group.at(-1)!;
    activities.push({
      id: `observed:${group[0].id}`,
      source: 'observedTransaction',
      activityType: 'submittedTransaction',
      walletAddress: observedTransaction.accountAddress ?? observedTransaction.feePayerAddress ?? '',
      blockNumber: observedTransaction.blockHeight,
      blockHash: observedTransaction.blockHash,
      extrinsicIndex: observedTransaction.blockExtrinsicIndex,
      isFinalized: true,
      observedTransaction,
      observedTransactions: group,
      occurredAt: group.at(-1)!.blockTime,
    });
  }

  const finalizedVaultPayouts = new Map<string, bigint>();
  for (const { source, blockHash, extrinsicIndex, amount } of vaultRevenueEvents) {
    if (source === 'vaultCollect' && extrinsicIndex != null)
      finalizedVaultPayouts.set(blockExtrinsicKey(blockHash, extrinsicIndex), amount);
  }
  for (const activity of activities) {
    if (activity.transaction?.extrinsicType !== ExtrinsicType.VaultCollect) continue;
    activity.amount = readVaultCollectionAmount(activity.transaction, finalizedVaultPayouts);
    activity.currency = 'argon';
  }
  for (const receipt of receipts) {
    const matching = activities.find(
      activity =>
        activity.transaction?.blockHash === receipt.blockHash &&
        receipt.extrinsicIndex !== undefined &&
        activity.transaction.blockExtrinsicIndex === receipt.extrinsicIndex,
    );
    if (matching) {
      (matching.receipts ??= []).push(receipt);
      continue;
    }
    activities.push({
      id: `receipt:${receipt.blockHash}:${receipt.eventIndex}:${receipt.entryIndex}:${receipt.recipient}:${receipt.currency}`,
      source: 'receipt',
      activityType: 'automaticPayment',
      walletAddress: receipt.recipient,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      extrinsicIndex: receipt.extrinsicIndex ?? null,
      isFinalized: true,
      amount: receipt.amount,
      currency: receipt.currency,
      occurredAt: receipt.blockTime,
      receipts: [receipt],
    });
  }
  for (const collection of collections) {
    const matching = activities.find(
      activity =>
        activity.blockHash === collection.blockHash &&
        activity.extrinsicIndex === collection.extrinsicIndex &&
        !!(activity.transaction || activity.observedTransaction),
    );
    if (matching) {
      (matching.collections ??= []).push(collection);
      continue;
    }
    activities.push({
      id: `collection:${collection.blockHash}:${collection.extrinsicIndex}:${collection.collectionIndex}`,
      source: 'collection',
      activityType: 'collection',
      walletAddress: collection.recipient,
      blockNumber: collection.blockNumber,
      blockHash: collection.blockHash,
      extrinsicIndex: collection.extrinsicIndex < 0 ? null : collection.extrinsicIndex,
      isFinalized: true,
      occurredAt: collection.blockTime,
      collections: [collection],
    });
  }
  const miningAuctions = recordedAuctions.filter(
    auction => finalizedMiningFrameId === undefined || auction.id <= finalizedMiningFrameId,
  );
  if (!miningAuctions.length) return activities.sort(compareActivityRecords);

  const auctionsById = new Map(miningAuctions.map(auction => [auction.id, auction]));
  const frameRanges = miningAuctions
    .filter(auction => auction.firstBlockNumber != null && auction.lastBlockNumber != null)
    .toSorted((left, right) => left.firstBlockNumber! - right.firstBlockNumber!);
  const auctionByHash = new Map<string, number>();
  const recordsByAuction = new Map<number, IObservedTransactionRecord[]>();
  let rangeIndex = 0;
  for (const record of [...observedTransactions].sort((left, right) => left.blockHeight - right.blockHeight)) {
    while (rangeIndex + 1 < frameRanges.length && frameRanges[rangeIndex].lastBlockNumber! < record.blockHeight)
      rangeIndex++;
    const range = frameRanges[rangeIndex];
    let implicitAuctionId: number | undefined;
    if (range && record.blockHeight >= range.firstBlockNumber! && record.blockHeight <= range.lastBlockNumber!)
      implicitAuctionId = range.id;
    const auctionId = getMiningBidAuctionId(record, implicitAuctionId);
    if (auctionId === undefined || !auctionsById.has(auctionId)) continue;
    auctionByHash.set(record.extrinsicHash, auctionId);
    const members = recordsByAuction.get(auctionId) ?? [];
    members.push(record);
    recordsByAuction.set(auctionId, members);
  }
  const retained = activities.filter(activity => {
    const records =
      activity.observedTransactions ?? (activity.observedTransaction ? [activity.observedTransaction] : []);
    if (!records.length) return true;
    const auctionId = auctionByHash.get(records[0].extrinsicHash);
    return auctionId === undefined || records.some(record => auctionByHash.get(record.extrinsicHash) !== auctionId);
  });
  for (const auction of miningAuctions) {
    const activity: IWalletActivityRecord = {
      id: `mining:auction:${auction.id}`,
      source: 'miningAuction',
      activityType: 'miningAuction',
      walletAddress: '',
      extrinsicIndex: null,
      isFinalized: true,
      miningAuction: auction,
      observedTransactions: recordsByAuction.get(auction.id) ?? [],
    };
    if (auction.firstTick != null) activity.occurredAt = MiningFrames.getTickDate(auction.firstTick);
    retained.push(activity);
  }
  return retained.sort(compareActivityRecords);
}

/** A mixed batch remains one execution outside a mining-only summary. */
export function getMiningBidAuctionId(
  record: IObservedTransactionRecord,
  implicitAuctionId?: number,
): number | undefined {
  const calls = readHistoryCalls(record.extrinsicMethodJson, record.accountAddress);
  if (!calls.length || !calls.every(call => call.section === 'miningSlot' && ['bid', 'bidMax'].includes(call.method)))
    return;
  let auctionId: number | undefined;
  for (const call of calls) {
    let frameId: number | undefined;
    if (call.args?.target_frame_id != null) frameId = Number(String(call.args.target_frame_id).replaceAll(',', ''));
    else {
      const miner = call.args?.mining_account_id ?? call.fundingAccount;
      const commitment = record.blockExtrinsicEventsJson.find(
        ({ event }) =>
          event.section === 'miningSlot' && event.method === 'BidCommitted' && event.data.accountId === miner,
      )?.event;
      if (commitment?.section === 'miningSlot' && commitment.method === 'BidCommitted')
        frameId = commitment.data.targetFrameId;
      else frameId = implicitAuctionId;
    }
    if (frameId === undefined) return;
    if (auctionId !== undefined && auctionId !== frameId) return;
    auctionId = frameId;
  }
  return auctionId;
}

/** Interpret retained call wrappers without losing the actual proxy funding origin. */
export function readHistoryCalls(call: RecordedCall | undefined, fundingAccount?: string): RecordedCall[] {
  if (!call) return [];
  if (call.section === 'proxy' && call.method === 'proxy') {
    const real = call.args?.real as string | { Id: string } | undefined;
    const funding = typeof real === 'string' ? real : real?.Id;
    return readHistoryCalls(call.args?.call as RecordedCall, funding ?? fundingAccount);
  }
  if (call.section === 'utility' && ['batch', 'batchAll'].includes(call.method)) {
    const calls = (call.args?.calls as RecordedCall[]) ?? [];
    return calls.flatMap(entry => readHistoryCalls(entry, fundingAccount));
  }
  return [{ ...call, fundingAccount }];
}

/** A verified offer is one intent even when its identical terms were submitted repeatedly. */
function groupObservedMiningBids(records: readonly IObservedTransactionRecord[], client?: ArgonClient) {
  const ordered = records.toSorted(
    (left, right) => left.blockHeight - right.blockHeight || left.blockExtrinsicIndex - right.blockExtrinsicIndex,
  );
  const groups = new Map(ordered.map(record => [record.id, [record]]));
  if (!client) return [...groups.values()];

  const commitments: {
    record: IObservedTransactionRecord;
    maxHash: string;
    range: Omit<MiningBidRange, 'max' | 'salt'>;
  }[] = [];
  for (const record of ordered) {
    if (getObservedTransactionFailureMessage(record)) continue;
    const calls = readHistoryCalls(record.extrinsicMethodJson, record.accountAddress);
    if (!calls.every(call => call.section === 'miningSlot' && call.method === 'bid')) continue;
    for (const call of calls) {
      const funding = call.fundingAccount;
      const miner = (call.args?.mining_account_id as string | undefined) ?? funding;
      const maxHash = call.args?.max_hash as string | undefined;
      if (!funding || !miner || !maxHash || call.args?.bid === undefined) continue;
      const committed = record.blockExtrinsicEventsJson.find(
        ({ event }) =>
          event.section === 'miningSlot' && event.method === 'BidCommitted' && event.data.accountId === miner,
      )?.event;
      let frame = call.args?.target_frame_id;
      if (frame == null && committed?.section === 'miningSlot' && committed.method === 'BidCommitted')
        frame = committed.data.targetFrameId;
      if (frame == null) continue;
      try {
        const keys = client.registry.createType(
          client.registry.createLookupType(client.tx.miningSlot.bid.meta.fields[1].type),
          call.args?.keys,
        );
        commitments.push({
          record,
          maxHash,
          range: {
            fundingAccount: funding,
            miningAccount: miner,
            targetFrameId: BigInt(String(frame).replaceAll(',', '')),
            bid: BigInt(String(call.args.bid).replaceAll(',', '')),
            keys: keys.toU8a(),
          },
        });
      } catch {
        // Older or incomplete facts remain separate; encoding failure must not hide history.
      }
    }
  }

  for (const record of ordered) {
    if (getObservedTransactionFailureMessage(record)) continue;
    const calls = readHistoryCalls(record.extrinsicMethodJson, record.accountAddress);
    if (!calls.length || !calls.every(call => call.section === 'miningSlot' && call.method === 'bidMax')) continue;
    const matchedOpenings = new Set<IObservedTransactionRecord>();
    let verified = true;
    for (const call of calls) {
      const funding = call.fundingAccount;
      const miner = (call.args?.mining_account_id as string | undefined) ?? funding;
      const salt = call.args?.salt as string | undefined;
      const frame = call.args?.target_frame_id;
      if (!funding || !miner || !salt || frame == null || call.args?.max === undefined) {
        verified = false;
        break;
      }
      let matched = false;
      for (const commitment of commitments) {
        if (commitment.range.fundingAccount !== funding || commitment.range.miningAccount !== miner) continue;
        if (commitment.range.targetFrameId !== BigInt(String(frame).replaceAll(',', ''))) continue;
        try {
          const proof = createMiningBidCommitment(client.raw, {
            ...commitment.range,
            max: BigInt(String(call.args.max).replaceAll(',', '')),
            salt: client.registry.createType('Bytes', salt).toU8a(true),
          });
          if (proof.maxHash !== commitment.maxHash) continue;
          matchedOpenings.add(commitment.record);
          matched = true;
        } catch {
          // Unverified relationships never replace retained executions.
        }
      }
      if (!matched) {
        verified = false;
        break;
      }
    }
    if (!verified) continue;
    const members = [
      ...new Map(
        [...matchedOpenings, record].flatMap(member => groups.get(member.id)!).map(member => [member.id, member]),
      ).values(),
    ].sort(
      (left, right) => left.blockHeight - right.blockHeight || left.blockExtrinsicIndex - right.blockExtrinsicIndex,
    );
    for (const member of members) groups.set(member.id, members);
  }
  return [...new Set(groups.values())];
}

/** Retain every attempt while following only the links recorded by the transaction owner. */
export function getRelatedTransactions(
  transaction: ITransactionRecord,
  transactions: readonly ITransactionRecord[],
): ITransactionRecord[] {
  return (
    getTransactionGroups(transactions).find(group => group.some(record => record.id === transaction.id)) ?? [
      transaction,
    ]
  );
}

/** Use recorded action, continuation and allocation identities, never matching amounts or dates. */
export function getTransactionGroups(transactions: readonly ITransactionRecord[]): ITransactionRecord[][] {
  const records = new Map(transactions.map(record => [record.id, record]));
  const neighbours = new Map(transactions.map(record => [record.id, new Set<number>()]));
  const actions = new Map<string, number>();
  const allocations = new Map<string, number>();
  for (const record of transactions) {
    const relatedIds = [record.followOnTxId, record.replacesTxId];
    if (record.actionId) {
      relatedIds.push(actions.get(record.actionId));
      actions.set(record.actionId, record.id);
    }
    if (record.extrinsicType === ExtrinsicType.Transfer) {
      const allocationId = (record.metadataJson as ITransactionMoveMetadata).allocationChange?.id;
      if (allocationId) {
        relatedIds.push(allocations.get(allocationId));
        allocations.set(allocationId, record.id);
      }
    }
    for (const id of relatedIds) {
      if (id === undefined || !records.has(id)) continue;
      neighbours.get(record.id)!.add(id);
      neighbours.get(id)!.add(record.id);
    }
  }
  const visited = new Set<number>();
  const groups: ITransactionRecord[][] = [];
  for (const record of transactions) {
    if (visited.has(record.id)) continue;
    const group: ITransactionRecord[] = [];
    const remaining = [record.id];
    while (remaining.length) {
      const id = remaining.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      group.push(records.get(id)!);
      remaining.push(...neighbours.get(id)!);
    }
    groups.push(group.sort((left, right) => left.id - right.id));
  }
  return groups;
}

/** Preparatory signer and fee-wallet work does not name the user's main action. */
export function getPrimaryTransaction(transactions: readonly ITransactionRecord[]): ITransactionRecord {
  let primary =
    transactions.find(
      record =>
        ![
          ExtrinsicType.AccountSecurityLinkFeeWallets,
          ExtrinsicType.VaultSetBitcoinLockDelegate,
          ExtrinsicType.VaultTopUpBitcoinLockDelegate,
          ExtrinsicType.MiningBidProxySetup,
        ].includes(record.extrinsicType),
    ) ?? transactions[0];
  for (const record of transactions.toSorted((left, right) => left.id - right.id)) {
    if (record.replacesTxId === primary.id) primary = record;
  }
  return primary;
}

/** Replaced attempts stay in history; distinct command steps keep their own outcomes. */
export function getCurrentTransactionAttempts(transactions: readonly ITransactionRecord[]): ITransactionRecord[] {
  const replaced = new Set(transactions.map(record => record.replacesTxId));
  return transactions.filter(record => !replaced.has(record.id)).toSorted((left, right) => left.id - right.id);
}

function readVaultCollectionAmount(
  transaction: ITransactionRecord<IVaultCollectMetadata>,
  finalizedVaultPayouts: ReadonlyMap<string, bigint>,
): bigint | undefined {
  const { blockHash, blockExtrinsicIndex, isFinalized, metadataJson, status } = transaction;
  if (!isFinalized) {
    if (status !== TransactionStatus.Submitted && status !== TransactionStatus.InBlock) return;
    if (metadataJson.actionType === 'collectRevenue' && metadataJson.expectedCollectRevenue > 0n)
      return metadataJson.expectedCollectRevenue;
    return;
  }

  const savedEvents: readonly ({ event: RuntimeEvent } | { raw: string })[] =
    transaction.blockExtrinsicEventsJson ?? [];
  for (const saved of savedEvents) {
    if (!('event' in saved)) continue;
    const { event } = saved;
    if (event.section === 'vaults' && event.method === 'VaultCollected' && event.data.vaultId === metadataJson.vaultId)
      return readVaultCollectedRevenue(event);
  }

  if (blockHash && blockExtrinsicIndex !== undefined)
    return finalizedVaultPayouts.get(blockExtrinsicKey(blockHash, blockExtrinsicIndex));
}

function blockExtrinsicKey(blockHash: string, extrinsicIndex: number | null): string {
  return `${blockHash}:${extrinsicIndex ?? 'none'}`;
}

function internalTransferKey(
  transfer: Pick<
    IWalletTransferRecord,
    'blockHash' | 'extrinsicIndex' | 'eventIndex' | 'currency' | 'walletAddress' | 'otherParty' | 'amount'
  >,
): string {
  return [
    transfer.blockHash,
    transfer.extrinsicIndex,
    transfer.eventIndex ?? 'unidentified',
    transfer.currency,
    transfer.walletAddress,
    transfer.otherParty,
    transfer.amount,
  ].join(':');
}

function compareActivityRecords(a: IWalletActivityRecord, b: IWalletActivityRecord): number {
  const blockDiff = (b.blockNumber ?? 0) - (a.blockNumber ?? 0);
  if (blockDiff) return blockDiff;

  const extrinsicDiff = (b.extrinsicIndex ?? -1) - (a.extrinsicIndex ?? -1);
  if (extrinsicDiff) return extrinsicDiff;

  return b.id.localeCompare(a.id);
}
