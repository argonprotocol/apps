import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import {
  MoveToken,
  SingleFileQueue,
  type ArgonClient,
  type MiningBidProxySetupMetadata,
} from '@argonprotocol/apps-core';
import {
  buildWalletActivity,
  getRelatedTransactions,
  getTransactionGroups,
  getPrimaryTransaction,
  getCurrentTransactionAttempts,
} from '../lib/WalletActivity.ts';
import { getTransactionRecordFailureMessage } from '../lib/TransactionInfo.ts';
import { getPendingArgonTransactions } from '../lib/TransactionProgress.ts';
import type { IWalletActivityRecord } from '../lib/WalletActivity.ts';
import type { ITransactionRecord } from '../interfaces/ITransactionRecord.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import { getTransactionTracker } from './transactions.ts';
import { getDbPromise } from './helpers/dbPromise.ts';
import { createEthereumClient } from './ethereum.ts';
import {
  readTransactionNetworkDetails,
  getTransactionActivityDate,
  getTransactionActivityKey,
  type ITransactionNetworkDetails,
  type TransactionActivity,
} from '../lib/TransactionDetails.ts';
import { getWalletHistoryRecovery, useWallets } from './wallets.ts';
import { usePendingTransactions } from './pendingTransactions.ts';
import { getBitcoinLocks } from './bitcoin.ts';
import type { IBitcoinUtxoRecord } from '../interfaces/IBitcoinUtxoRecord.ts';
import { getEthereumMoveTracker } from './moveFromEthereum.ts';
import { getEthereumOutboundTransferTracker } from './moveToEthereum.ts';
import { convertEthereumTokenBaseUnitsToRuntimeAmount } from '../lib/WalletForEthereum.ts';
import { CrosschainInboundTransferStatus } from '../lib/db/CrosschainInboundTransfersTable.ts';
import { CrosschainOutboundTransferStatus } from '../lib/db/CrosschainOutboundTransfersTable.ts';
import { BitcoinReleaseStatus, type IBitcoinReleaseRecord } from '../interfaces/IBitcoinReleaseRecord.ts';
import type { IBitcoinRequestLockMetadata } from '../lib/BitcoinLocks.ts';
import { botEmitter, type IBotEmitter } from '../lib/Bot.ts';
import { getBot } from './startup.ts';

/** Selection only: transaction and wallet domains remain the durable authorities. */
export const useWalletActivity = defineStore('walletActivity', () => {
  const wallets = useWallets();
  const recovery = getWalletHistoryRecovery();
  const tracker = getTransactionTracker();
  const pending = usePendingTransactions();
  const bitcoinLocks = getBitcoinLocks();
  const inboundTracker = getEthereumMoveTracker();
  const outboundTracker = getEthereumOutboundTransferTracker();
  const blockWatch = wallets.argonWallets.blockWatch;
  const miningBidClient = shallowRef<ArgonClient | undefined>(blockWatch.subscriptionClient);
  const finalizedMiningFrameId = ref(blockWatch.finalizedBlockHeader?.frameId);
  const history = shallowRef<Parameters<typeof buildWalletActivity>[0]>({ transfers: [] });
  const isLoading = ref(true);
  const readError = ref('');
  const detailsError = ref('');
  const error = computed(() => readError.value || detailsError.value);
  const queue = new SingleFileQueue();
  let disposed = false;
  let refreshRequested = false;
  const miningAuctionsById = computed(
    () => new Map(history.value.miningAuctions?.map(auction => [auction.id, auction])),
  );

  const transactions = computed(() => {
    const records = new Map(history.value.transactions?.map(record => [record.id, record]));
    for (const info of tracker.data.txInfos) records.set(info.tx.id, info.tx);
    return [...records.values()];
  });
  const transactionInfosById = computed(
    () => new Map(tracker.data.txInfos.map((info, position) => [info.tx.id, { info, position }])),
  );
  const items = computed(() =>
    buildWalletActivity({
      ...history.value,
      transactions: transactions.value,
      miningBidClient: miningBidClient.value,
      finalizedMiningFrameId: finalizedMiningFrameId.value,
    }),
  );
  const recentItems = computed(() => items.value.slice(0, 5));

  const workflowActivities = computed<IWalletActivityRecord[]>(() => {
    const activities: IWalletActivityRecord[] = [];
    for (const record of Object.values(inboundTracker.data.recordsById)) {
      if (record.sourceChain !== 'Ethereum') continue;
      const currency = record.token === MoveToken.ARGN ? 'argon' : 'argonot';
      const matching = items.value.find(
        item =>
          item.transfer?.transferType === 'ethereum' &&
          item.transfer.amount > 0n &&
          record.gatewayActivityNonce !== undefined &&
          item.transfer.gatewayActivityNonce === record.gatewayActivityNonce &&
          item.walletAddress === record.argonDestinationAddress &&
          item.currency === currency,
      );
      activities.push({
        ...matching,
        id: `ethereum:inbound:${record.id}`,
        source: 'workflow',
        activityType: 'ethereum',
        walletAddress: record.argonDestinationAddress,
        extrinsicIndex: matching?.extrinsicIndex ?? null,
        isFinalized: record.status === CrosschainInboundTransferStatus.ArgonFinalized,
        amount: matching?.amount ?? convertEthereumTokenBaseUnitsToRuntimeAmount(record.amountBaseUnits),
        currency,
        occurredAt: record.createdAt,
        inboundTransfer: record,
        transactions: matching?.transaction ? getRelatedTransactions(matching.transaction, transactions.value) : [],
      });
    }
    for (const record of Object.values(outboundTracker.data.recordsById)) {
      if (record.destinationChain !== 'Ethereum') continue;
      const members = transactions.value.filter(
        transaction =>
          transaction.id === record.argonRequestTransactionId ||
          transaction.id === record.mintingAuthorizationTransactionId,
      );
      const matching = items.value.find(
        item =>
          item.transfer?.tokenGatewayCommitmentHash === record.transferId &&
          item.transfer?.transferType === 'ethereum' &&
          item.transfer.amount < 0n,
      );
      activities.push({
        ...matching,
        id: `ethereum:outbound:${record.id}`,
        source: 'workflow',
        activityType: 'ethereum',
        walletAddress: record.argonSourceAddress,
        extrinsicIndex: matching?.extrinsicIndex ?? null,
        isFinalized:
          record.status === CrosschainOutboundTransferStatus.TransferFinalizedOnTargetChain ||
          record.status === CrosschainOutboundTransferStatus.TransferReturnedToArgon,
        amount: record.amount,
        currency: record.token === MoveToken.ARGN ? 'argon' : 'argonot',
        occurredAt: record.createdAt,
        outboundTransfer: record,
        transactions: [
          ...new Map(
            members
              .flatMap(transaction => getRelatedTransactions(transaction, transactions.value))
              .map(transaction => [transaction.id, transaction]),
          ).values(),
        ],
      });
    }
    const sends = new Map<string, IBitcoinReleaseRecord[]>();
    for (const release of Object.values(bitcoinLocks.releases.data.releasesById)) {
      const releases = sends.get(release.sendId) ?? [];
      releases.push(release);
      sends.set(release.sendId, releases);
    }
    for (const [sendId, releases] of sends) {
      const releaseIds = new Set(releases.map(release => release.id));
      const members = transactions.value.filter(
        transaction =>
          [ExtrinsicType.BitcoinRequestRelease, ExtrinsicType.BitcoinOrphanedUtxoRelease].includes(
            transaction.extrinsicType,
          ) && releaseIds.has((transaction.metadataJson as { releaseId: string }).releaseId),
      );
      activities.push({
        id: `bitcoin:send:${sendId}`,
        source: 'workflow',
        activityType: 'submittedTransaction',
        walletAddress: bitcoinLocks.getLockById(releases[0].lockId)?.ownerAccount ?? '',
        extrinsicIndex: null,
        isFinalized: releases.every(release => release.status === BitcoinReleaseStatus.Complete),
        occurredAt: new Date(Math.min(...releases.map(release => release.createdAt.getTime()))),
        bitcoinReleases: releases,
        transactions: [
          ...new Map(
            members
              .flatMap(transaction => getRelatedTransactions(transaction, transactions.value))
              .map(transaction => [transaction.id, transaction]),
          ).values(),
        ],
      });
    }
    return activities;
  });

  const entries = computed<TransactionActivity[]>(() => {
    const activitiesByTransaction = new Map(
      items.value.filter(item => item.transaction).map(item => [item.transaction!.id, item]),
    );
    const actionsByTransaction = new Map<number, IWalletActivityRecord>();
    const nativeActions: IWalletActivityRecord[] = [];
    const workflowTransactionIds = new Set(
      workflowActivities.value.flatMap(activity => activity.transactions?.map(record => record.id) ?? []),
    );
    const workflowTransferIds = new Set(
      workflowActivities.value.flatMap(activity => (activity.transfer ? [activity.transfer.id] : [])),
    );
    for (const group of getTransactionGroups(transactions.value)) {
      if (group.some(record => workflowTransactionIds.has(record.id))) continue;
      const primary = getPrimaryTransaction(group);
      const activity =
        activitiesByTransaction.get(primary.id) ?? buildWalletActivity({ transfers: [], transactions: [primary] })[0];
      let id = `action:${group[0].actionId ?? `transaction:${group[0].id}`}`;
      const creation = group.find(record => record.extrinsicType === ExtrinsicType.BitcoinRequestLock);
      if (creation) {
        const bitcoin = (creation.metadataJson as IBitcoinRequestLockMetadata).bitcoin;
        if (bitcoin?.uuid) id = `bitcoin:create:${bitcoin.uuid}`;
      }
      const action = { ...activity, id, transactions: group };
      nativeActions.push(action);
      for (const record of group) actionsByTransaction.set(record.id, action);
    }
    const activeEntries: TransactionActivity[] = [];
    const activeActivityIds = new Set<string>();
    const activeBitcoinUtxoIds = new Set<number>();
    for (const item of pending.items) {
      if ('txInfo' in item) {
        const activity =
          actionsByTransaction.get(item.txInfo.tx.id) ??
          buildWalletActivity({ transfers: [], transactions: [item.txInfo.tx] })[0];
        if (activeActivityIds.has(activity.id)) continue;
        activeActivityIds.add(activity.id);
        activeEntries.push(activity);
      } else {
        const key = getTransactionActivityKey(item);
        if (activeActivityIds.has(key)) continue;
        activeActivityIds.add(key);
        activeEntries.push(workflowActivities.value.find(activity => activity.id === key) ?? item);
        if (item.bitcoinUtxo) activeBitcoinUtxoIds.add(item.bitcoinUtxo.id);
      }
    }
    const recordedEntries: (IWalletActivityRecord | IBitcoinUtxoRecord)[] = [
      ...nativeActions,
      ...workflowActivities.value,
      ...items.value.filter(activity => {
        if (workflowTransferIds.has(activity.transfer?.id ?? -1)) return false;
        if (!activity.transaction) return true;
        // A proof can settle another transfer besides the workflow it represents.
        return !!activity.transfer && workflowTransactionIds.has(activity.transaction.id);
      }),
    ].filter(activity => {
      if (activeActivityIds.has(activity.id)) return false;
      return !activity.transactions?.some(record => pending.transferForTransaction(record));
    });
    for (const utxo of Object.values(bitcoinLocks.utxoTracking.data.utxosById)) {
      if (utxo.createdByReleaseId || activeBitcoinUtxoIds.has(utxo.id)) continue;
      recordedEntries.push(utxo);
    }
    recordedEntries.sort((left, right) => {
      const leftDate = getTransactionActivityDate(left);
      const rightDate = getTransactionActivityDate(right);
      return (rightDate?.getTime() ?? 0) - (leftDate?.getTime() ?? 0);
    });
    return [...activeEntries, ...recordedEntries];
  });
  const recentEntries = computed(() => entries.value.slice(0, Math.max(5, pending.items.length)));

  async function readNetworkDetails(activity: TransactionActivity, previous?: ITransactionNetworkDetails) {
    return readTransactionNetworkDetails(
      activity,
      { db: await getDbPromise(), blockWatch, ethereumClient: createEthereumClient() },
      previous,
    );
  }

  function transactionSteps(activity: IWalletActivityRecord): IWalletActivityRecord[] {
    if (activity.miningAuction) {
      return buildWalletActivity({
        transfers: [],
        observedTransactions: [...(activity.observedTransactions ?? [])],
        miningBidClient: miningBidClient.value,
      });
    }
    return (
      activity.transactions?.flatMap(transaction =>
        buildWalletActivity({ transfers: [], transactions: [transaction] }),
      ) ?? []
    );
  }

  async function retrieveMiningDetails(activity: IWalletActivityRecord) {
    if (!activity.miningAuction) throw new Error('Select a recorded mining auction.');
    const bids = await getBot().readMiningBidSnapshot(activity.miningAuction.id);
    const fundingAccount = wallets.argonWallets.miningBotWallet.address;
    const feePayers = new Set(wallets.argonWallets.ownedAddresses);
    if (bids.feePayerAddresses?.length) {
      if (!bids.feePayerAddresses.includes(fundingAccount))
        throw new Error('Connect the mining server for this wallet to retrieve its transaction details.');
      for (const address of bids.feePayerAddresses) feePayers.add(address);
    } else {
      const establishedFees = await wallets.argonWallets.feeWalletAddresses;
      let hasProxyIdentity = establishedFees.length > 0;
      for (const address of establishedFees) feePayers.add(address);
      for (const transaction of transactions.value) {
        if (transaction.extrinsicType !== ExtrinsicType.MiningBidProxySetup) continue;
        const metadata = transaction.metadataJson as MiningBidProxySetupMetadata;
        if (metadata.fundingAccountId !== fundingAccount) continue;
        feePayers.add(metadata.proxyAccountId);
        hasProxyIdentity = true;
      }
      if (!hasProxyIdentity)
        throw new Error('Update your mining server to retrieve transaction details for this read-only wallet.');
    }
    try {
      await recovery.retrieveMiningBidDetails(bids, [...feePayers]);
      return bids;
    } finally {
      await refresh();
    }
  }

  async function refresh(): Promise<void> {
    refreshRequested = true;
    await queue.add(async () => {
      if (!refreshRequested || disposed) return;
      refreshRequested = false;
      try {
        const db = await getDbPromise();
        const snapshot = {
          transfers: await db.walletTransfersTable.fetchAll(),
          transactions: await db.transactionsTable.fetchAll(),
          observedTransactions: await db.observedTransactionsTable.fetchAll(),
          vaultRevenueEvents: await db.vaultRevenueEventsTable.fetchAll(),
          receipts: await wallets.argonWallets.readReceiptHistory(),
          collections: await wallets.argonWallets.readCollectionHistory(),
          miningAuctions: await db.cohortsTable.fetchBidHistory(),
        };
        if (disposed) return;
        history.value = snapshot;
        readError.value = '';
      } catch (cause) {
        if (!disposed) readError.value = cause instanceof Error ? cause.message : String(cause);
      } finally {
        isLoading.value = false;
      }
    }).promise;
  }

  async function retry(): Promise<void> {
    await Promise.allSettled([tracker.load(), recovery.retry()]);
    await restoreDetails();
    await refresh();
  }

  async function restoreDetails(signal?: AbortSignal): Promise<void> {
    if (tracker.data.readiness !== 'ready') return;

    let failure: Error | undefined;
    for (const info of tracker.data.txInfos) {
      if (disposed || signal?.aborted) return;
      if (!info.tx.blockExtrinsicEventsJson?.some(entry => !entry.event)) continue;
      const result = await tracker.ensureStoredEvents(info);
      if (result instanceof Error) failure ??= result;
    }
    if (!disposed && !signal?.aborted) detailsError.value = failure?.message ?? '';
  }

  function relatedTransactions(transaction: ITransactionRecord): ITransactionRecord[] {
    return getRelatedTransactions(transaction, transactions.value);
  }

  async function statusHistory(transactionId: number) {
    return (await getDbPromise()).transactionsTable.fetchStatusHistory(transactionId);
  }

  function transactionInfo(activity: IWalletActivityRecord) {
    const current = getCurrentTransactionAttempts(
      activity.transactions ?? (activity.transaction ? [activity.transaction] : []),
    );
    const indexedInfos = current.flatMap(record => {
      const info = transactionInfosById.value.get(record.id);
      return info ? [info] : [];
    });
    indexedInfos.sort((left, right) => left.position - right.position);
    const infos = indexedInfos.map(entry => entry.info);
    return getPendingArgonTransactions(infos)[0] ?? infos.find(info => info.tx.id === current.at(-1)?.id);
  }

  function progress(activity: IWalletActivityRecord) {
    const transfers = pending.items.filter(
      item => !('txInfo' in item) && getTransactionActivityKey(item) === activity.id,
    );
    if (transfers.length) {
      const failure = transfers.find(item => item.progress.error);
      if (failure) return failure.progress;
      return transfers.reduce((slowest, item) =>
        item.progress.progressPct < slowest.progress.progressPct ? item : slowest,
      ).progress;
    }
    const ids = new Set(
      (activity.transactions ?? (activity.transaction ? [activity.transaction] : [])).map(record => record.id),
    );
    return pending.items.find(item => 'txInfo' in item && ids.has(item.txInfo.tx.id))?.progress;
  }

  async function acknowledge(activity: IWalletActivityRecord): Promise<void> {
    if (activity.inboundTransfer) {
      await inboundTracker.dismissFailedTransfer(activity.inboundTransfer.id);
    } else if (activity.outboundTransfer) {
      await outboundTracker.dismissFailedTransfer(activity.outboundTransfer.id);
    } else if (activity.bitcoinReleases?.length) {
      await bitcoinLocks.releases.acknowledgeFailedSend(activity.bitcoinReleases[0].sendId);
    }
    const records = getCurrentTransactionAttempts(
      activity.transactions ?? (activity.transaction ? [activity.transaction] : []),
    );
    for (const record of records) {
      const info = tracker.data.txInfos.find(candidate => candidate.tx.id === record.id);
      if (!getTransactionRecordFailureMessage(record) && !info?.getStatus({ includeFollowOn: false }).error) continue;
      await pending.acknowledgeTransaction(record);
    }
    await refresh();
  }

  function needsAcknowledgement(activity: IWalletActivityRecord): boolean {
    if (activity.inboundTransfer || activity.outboundTransfer || activity.bitcoinReleases) {
      return pending.items.some(
        item => !('txInfo' in item) && getTransactionActivityKey(item) === activity.id && pending.canDismiss(item),
      );
    }
    const records = getCurrentTransactionAttempts(
      activity.transactions ?? (activity.transaction ? [activity.transaction] : []),
    );
    return records.some(record => {
      const info = tracker.data.txInfos.find(candidate => candidate.tx.id === record.id);
      if (!getTransactionRecordFailureMessage(record) && !info?.getStatus({ includeFollowOn: false }).error)
        return false;
      return pending.needsAcknowledgement(record);
    });
  }

  const unsubscribes = [
    wallets.on('sync:best', () => {
      if (!miningBidClient.value) miningBidClient.value = blockWatch.subscriptionClient;
    }),
    wallets.on('sync:finalized', () => {
      if (!miningBidClient.value) miningBidClient.value = blockWatch.subscriptionClient;
      finalizedMiningFrameId.value = blockWatch.finalizedBlockHeader?.frameId;
    }),
    wallets.on('transfers:updated', () => void refresh()),
    wallets.on('collections:changed', () => void refresh()),
    wallets.on('receipts:changed', () => void refresh()),
    wallets.on('transactions:observed', () => void refresh()),
    wallets.on('history:recovered', () => void refresh()),
  ];
  const onMiningBids = (cohort: IBotEmitter['updated-mining-bids']) => {
    const current = miningAuctionsById.value.get(cohort.id);
    if (!current && !cohort.seatCountWon && cohort.transactionFeesTotal === 0n) return;
    if (
      !current ||
      current.seatCountWon !== cohort.seatCountWon ||
      current.microgonsBidPerSeat !== cohort.microgonsBidPerSeat ||
      current.transactionFeesTotal !== cohort.transactionFeesTotal
    ) {
      void refresh();
    }
  };
  const onMiningHistory = () => void refresh();
  botEmitter.on('updated-mining-bids', onMiningBids);
  botEmitter.on('updated-cohort-history', onMiningHistory);
  void getDbPromise().then(db => {
    if (disposed) return;
    unsubscribes.push(
      watch(
        () => [db.transactionsTable.terminalStatusRevision, db.vaultRevenueEventsTable.revision],
        () => void refresh(),
      ),
    );
  });
  watch(
    () => tracker.data.readiness,
    () => void refresh(),
  );
  void refresh();
  onScopeDispose(() => {
    disposed = true;
    botEmitter.off('updated-mining-bids', onMiningBids);
    botEmitter.off('updated-cohort-history', onMiningHistory);
    for (const unsubscribe of unsubscribes) unsubscribe();
  });

  return {
    items,
    recentItems,
    entries,
    recentEntries,
    isLoading,
    recovery: recovery.data,
    error,
    refresh,
    restoreDetails,
    readNetworkDetails,
    retrieveMiningDetails,
    transactionSteps,
    retry,
    relatedTransactions,
    statusHistory,
    transactionInfo,
    progress,
    acknowledge,
    needsAcknowledgement,
  };
});
