import { computed, onScopeDispose, ref } from 'vue';
import { defineStore } from 'pinia';
import { MoveToken } from '@argonprotocol/apps-core';
import type { TransactionInfo } from '../lib/TransactionInfo.ts';
import { getPendingArgonTransactions } from '../lib/TransactionProgress.ts';
import { getCurrentTransactionAttempts, getRelatedTransactions } from '../lib/WalletActivity.ts';
import { getTransactionRecordFailureMessage } from '../lib/TransactionInfo.ts';
import { decodeTransaction, getTransactionActivityKey } from '../lib/TransactionDetails.ts';
import { ExtrinsicType, type ITransactionRecord } from '../interfaces/ITransactionRecord.ts';
import type { IBitcoinRequestLockMetadata } from '../lib/BitcoinLocks.ts';
import type { IBitcoinLockReleaseMetadata } from '../lib/txs/BitcoinLock.release.ts';
import type { IBitcoinOrphanReleaseMetadata } from '../lib/txs/BitcoinOrphan.release.ts';
import type {
  ICrosschainTransferOutMetadata,
  IEthereumOutboundActiveTransfer,
} from '../lib/EthereumOutboundTransferTracker.ts';
import type { IEthereumInboundActiveTransfer } from '../lib/EthereumInboundTransferTracker.ts';
import type { IBitcoinUtxoRecord } from '../interfaces/IBitcoinUtxoRecord.ts';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import { BitcoinReleaseStatus, type IBitcoinReleaseRecord } from '../interfaces/IBitcoinReleaseRecord.ts';
import type { ICrosschainOutboundTransferRecord } from '../lib/db/CrosschainOutboundTransfersTable.ts';
import { abbreviateAddress } from '../lib/Utils.ts';
import { getEthereumWalletDisplayName } from '../lib/Wallet.ts';
import { getBitcoinLocks, getBitcoinTransactionOperations } from './bitcoin.ts';
import { getBitcoinReleaseProgress } from './bitcoinLockProgress.ts';
import { getConfig } from './config.ts';
import { getMiningFrames } from './mainchain.ts';
import { getEthereumMoveTracker } from './moveFromEthereum.ts';
import { getEthereumOutboundTransferTracker } from './moveToEthereum.ts';
import { getMyVault, getVaults } from './vaults.ts';
import { useWallets } from './wallets.ts';
import { getTransactionTracker } from './transactions.ts';
import {
  getCrosschainTransferProgressView,
  isCrosschainTransferVisible,
  isCrosschainTransferUnresolved,
  type ITransferProgressView,
} from '../wallets/components/crosschainTransferView.ts';

export type PendingTransfer = {
  id: string;
  direction: 'inbound' | 'outbound';
  moveToken: MoveToken;
  amount: bigint;
  fromLabel: string;
  toLabel: string;
  startedAt: number;
  updatedAt: number;
  progress: ITransferProgressView;
  inboundTransfer?: IEthereumInboundActiveTransfer;
  outboundTransfer?: IEthereumOutboundActiveTransfer;
  bitcoinUtxo?: IBitcoinUtxoRecord;
  bitcoinRelease?: IBitcoinReleaseRecord;
  bitcoinReleases?: readonly IBitcoinReleaseRecord[];
  bitcoinCreation?: IBitcoinLockRecord;
};

type PendingArgonTransaction = Pick<PendingTransfer, 'id' | 'startedAt' | 'updatedAt' | 'progress'> & {
  txInfo: TransactionInfo;
  title: string;
};

export type PendingTransaction = PendingTransfer | PendingArgonTransaction;

// Read-only composition. Workflows and failure acknowledgement stay with their existing owners.
export const usePendingTransactions = defineStore('pendingTransactions', () => {
  const wallets = useWallets();
  const bitcoinLocks = getBitcoinLocks();
  const { bitcoinLockRelease } = getBitcoinTransactionOperations();
  const config = getConfig();
  const miningFrames = getMiningFrames();
  const myVault = getMyVault();
  const vaults = getVaults();
  const inboundTracker = getEthereumMoveTracker();
  const outboundTracker = getEthereumOutboundTransferTracker();
  const transactionTracker = getTransactionTracker();

  const progressNow = ref(Date.now());
  const actionError = ref('');
  const refreshInterval = setInterval(() => {
    progressNow.value = Date.now();
  }, 1_000);
  onScopeDispose(() => clearInterval(refreshInterval));

  const transfers = computed<PendingTransfer[]>(() => {
    void progressNow.value;

    const inboundTransfers = Object.values(inboundTracker.data.transfersById)
      // Failures belong in status until acknowledged, including after a restart.
      .filter(transfer => isCrosschainTransferUnresolved(transfer.transferState))
      .map<PendingTransfer>(transfer => {
        const ethereumAddress = transfer.persistedRecord?.sourceAddress ?? transfer.sourceAddress ?? '';
        return {
          id: transfer.id,
          direction: 'inbound',
          moveToken: transfer.moveToken,
          amount: transfer.transferState.amount,
          fromLabel: getEthereumWalletLabel(ethereumAddress),
          toLabel: 'Internal App Wallet',
          startedAt: transfer.persistedRecord?.createdAt.getTime() ?? transfer.startedAt ?? 0,
          updatedAt: transfer.persistedRecord?.updatedAt.getTime() ?? transfer.startedAt ?? 0,
          progress: getCrosschainTransferProgressView(transfer.transferState, progressNow.value),
          inboundTransfer: transfer,
        };
      });

    const outboundTransfers = Object.values(outboundTracker.data.transfersById)
      .filter(
        transfer =>
          isCrosschainTransferVisible(transfer.transferState) && isCrosschainTransferUnresolved(transfer.transferState),
      )
      .map<PendingTransfer>(transfer => {
        const ethereumAddress = transfer.persistedRecord?.destinationAddress ?? transfer.destinationAddress ?? '';
        return {
          id: transfer.id,
          direction: 'outbound',
          moveToken: transfer.moveToken,
          amount: transfer.transferState.amount ?? 0n,
          fromLabel: 'Internal App Wallet',
          toLabel: getEthereumWalletLabel(ethereumAddress),
          startedAt: transfer.persistedRecord?.createdAt.getTime() ?? transfer.startedAt ?? 0,
          updatedAt: transfer.persistedRecord?.updatedAt.getTime() ?? transfer.startedAt ?? 0,
          progress: getCrosschainTransferProgressView(transfer.transferState, progressNow.value),
          outboundTransfer: transfer,
        };
      });

    const bitcoinChannelCreations = bitcoinLocks
      .getActiveLocks()
      .filter(channel => channel.status === BitcoinLockStatus.LockIsProcessingOnArgon)
      .map<PendingTransfer>(channel => {
        const progress = bitcoinLocks.getLockProcessingDetails(channel);
        let detail = 'Waiting for channel creation on Argon...';
        if (progress.expectedConfirmations > 0) {
          const confirmation = Math.max(1, progress.confirmations + 1);
          detail = `Argon confirmation ${Math.min(confirmation, progress.expectedConfirmations)} of ${progress.expectedConfirmations}`;
        }

        return {
          id: channel.uuid,
          direction: 'inbound',
          moveToken: MoveToken.BTC,
          amount: 0n,
          fromLabel: 'Internal App Wallet',
          toLabel: getBitcoinCosignerLabel(channel.vaultId),
          startedAt: channel.createdAt.getTime(),
          updatedAt: channel.updatedAt.getTime(),
          bitcoinCreation: channel,
          progress: {
            progressPct: progress.progressPct,
            stepLabel: 'Creating cosigner guarantee',
            detail,
            error: bitcoinLocks.getLockProcessingError(channel),
          },
        };
      });

    const bitcoinChannelFundings = wallets.bitcoinWallet.getPendingInboundUtxos().flatMap<PendingTransfer>(utxo => {
      const channel = bitcoinLocks.getLockById(utxo.lockId);
      if (!channel) return [];

      const progress = bitcoinLocks.utxoTracking.getFundingUtxoProcessingDetails(utxo);
      let detail = 'Bitcoin funding detected.';
      if (progress.confirmations < 0) {
        detail = 'Detected in the Bitcoin mempool. Waiting for the first confirmation...';
      } else if (progress.expectedConfirmations > 0) {
        detail = `Bitcoin confirmation ${Math.min(progress.confirmations + 1, progress.expectedConfirmations)} of ${progress.expectedConfirmations}`;
      }

      return [
        {
          id: `${channel.uuid}:${utxo.txid}:${utxo.vout}`,
          direction: 'inbound',
          moveToken: MoveToken.BTC,
          amount: utxo.satoshis,
          fromLabel: 'Bitcoin Network',
          toLabel: getBitcoinChannelLabel(channel.vaultId),
          startedAt: utxo.firstSeenAt.getTime(),
          updatedAt: utxo.updatedAt.getTime(),
          bitcoinUtxo: utxo,
          progress: {
            progressPct: progress.progressPct,
            stepLabel: 'Funding Bitcoin channel',
            detail,
            error:
              utxo.fundingRejectionReason === 'BelowMinimum'
                ? 'This Bitcoin deposit is too small to fund your channel.'
                : (utxo.statusError ?? wallets.bitcoinWallet.getChannelError(channel)),
          },
        },
      ];
    });

    const activeBitcoinReleases = wallets.bitcoinWallet.getPendingChannelReleases().flatMap(channel => {
      const release = bitcoinLocks.releases.getActiveForLock(channel);
      return release ? [{ channel, release }] : [];
    });

    const depositAndFailedBitcoinReleases = [
      ...bitcoinLocks.releases.getUnacknowledgedFailedLockReleases(),
      ...bitcoinLocks.releases.getActiveDepositReleases(),
    ].flatMap(release => {
      const channel = bitcoinLocks.getLockById(release.lockId);
      return channel ? [{ channel, release }] : [];
    });

    const bitcoinChannelReleases = [...activeBitcoinReleases, ...depositAndFailedBitcoinReleases].map<PendingTransfer>(
      ({ channel, release }) => {
        const releaseState = bitcoinLocks.getLockUnlockReleaseState(channel);
        const bitcoinProgress = bitcoinLocks.getReleaseProcessingDetails(release);
        const releaseProgress = getBitcoinReleaseProgress({
          release,
          releaseState,
          argonProgress: bitcoinLockRelease.getPendingReleaseTxInfo(channel.lockId!)?.getStatus(),
          vaultProgressPct: bitcoinLocks.getRequestReleaseByVaultProgress(channel, miningFrames),
          bitcoinProgress,
          cosignerLabel: getBitcoinCosignerLabel(channel.vaultId),
        });

        let destinationLabel = 'Bitcoin Network';

        try {
          destinationLabel = abbreviateAddress(bitcoinLocks.formatAddressBytes(release.toScriptPubkey), 8);
        } catch {
          destinationLabel = abbreviateAddress(release.toScriptPubkey, 8);
        }

        return {
          id: release.id,
          direction: 'outbound',
          moveToken: MoveToken.BTC,
          amount: release.destinationSatoshis + release.bitcoinNetworkFee,
          fromLabel: getBitcoinChannelLabel(channel.vaultId),
          toLabel: destinationLabel,
          startedAt: (release.bitcoinFirstSeenAt ?? release.createdAt).getTime(),
          updatedAt: (release.bitcoinLastConfirmationCheckAt ?? release.updatedAt).getTime(),
          bitcoinRelease: release,
          progress: {
            progressPct: releaseProgress.progressPct,
            stepLabel: 'Sending Bitcoin',
            detail: releaseProgress.detail,
            error: release.statusError ?? bitcoinProgress.releaseError ?? '',
          },
        };
      },
    );

    return [
      ...inboundTransfers,
      ...outboundTransfers,
      ...bitcoinChannelCreations,
      ...bitcoinChannelFundings,
      ...bitcoinChannelReleases,
    ].sort((a, b) => b.updatedAt - a.updatedAt);
  });

  const items = computed<PendingTransaction[]>(() => {
    const representedIds = new Set<number>();
    for (const record of Object.values(outboundTracker.data.recordsById)) {
      if (record?.argonRequestTransactionId !== undefined) representedIds.add(record.argonRequestTransactionId);
      if (record?.mintingAuthorizationTransactionId !== undefined)
        representedIds.add(record.mintingAuthorizationTransactionId);
    }
    for (const info of transactionTracker.data.txInfos) {
      if (info.tx.extrinsicType === ExtrinsicType.CrosschainTransferTransferOut) {
        const { localTransferId } = info.tx.metadataJson as ICrosschainTransferOutMetadata;
        if (
          localTransferId &&
          (outboundTracker.data.recordsById[localTransferId] || outboundTracker.data.transfersById[localTransferId])
        )
          representedIds.add(info.tx.id);
      } else if (info.tx.extrinsicType === ExtrinsicType.BitcoinRequestLock) {
        const { bitcoin } = info.tx.metadataJson as IBitcoinRequestLockMetadata;
        if (bitcoin?.uuid) {
          const acknowledged = bitcoinLocks
            .getAllLocks()
            .some(lock => lock.uuid === bitcoin.uuid && lock.status === BitcoinLockStatus.LockFailedAcknowledged);
          if (acknowledged || transfers.value.some(item => item.bitcoinCreation?.uuid === bitcoin.uuid))
            representedIds.add(info.tx.id);
        }
      } else if (
        info.tx.extrinsicType === ExtrinsicType.BitcoinRequestRelease ||
        info.tx.extrinsicType === ExtrinsicType.BitcoinOrphanedUtxoRelease
      ) {
        const { releaseId } = info.tx.metadataJson as IBitcoinLockReleaseMetadata | IBitcoinOrphanReleaseMetadata;
        const release = bitcoinLocks.releases.data.releasesById[releaseId];
        if (releaseId && transfers.value.some(item => item.bitcoinRelease?.id === releaseId)) {
          representedIds.add(info.tx.id);
        } else if (
          release &&
          [
            BitcoinReleaseStatus.Complete,
            BitcoinReleaseStatus.Cancelled,
            BitcoinReleaseStatus.FailedAcknowledged,
          ].includes(release.status)
        ) {
          representedIds.add(info.tx.id);
        }
      }
    }

    const native = getPendingArgonTransactions(transactionTracker.data.txInfos, representedIds);
    const nativeItems = native.map<PendingArgonTransaction>(txInfo => {
      void progressNow.value;
      const status = txInfo.getStatus({ includeFollowOn: false });
      const error = status.error?.message ?? '';
      let detail = 'Waiting for confirmation on Argon...';
      if (txInfo.tx.isFinalized) detail = 'Finishing transaction...';
      return {
        id: `argon:${txInfo.tx.id}`,
        title: decodeTransaction(
          txInfo.tx,
          getRelatedTransactions(
            txInfo.tx,
            transactionTracker.data.txInfos.map(info => info.tx),
          ),
        ).title,
        txInfo,
        startedAt: txInfo.tx.submittedAtTime.getTime(),
        updatedAt: txInfo.tx.updatedAt.getTime(),
        progress: { progressPct: status.progressPct, stepLabel: 'Finalizing on Argon', detail, error },
      };
    });
    const workflows = new Map<string, PendingTransfer>();
    for (const transfer of transfers.value) {
      const key = getTransactionActivityKey(transfer);
      const existing = workflows.get(key);
      if (!existing) {
        workflows.set(key, transfer);
        continue;
      }
      if (!existing.bitcoinRelease || !transfer.bitcoinRelease) continue;
      const releases = [
        ...new Map(
          [...(existing.bitcoinReleases ?? [existing.bitcoinRelease]), transfer.bitcoinRelease].map(release => [
            release.id,
            release,
          ]),
        ).values(),
      ];
      const slowest = transfer.progress.progressPct < existing.progress.progressPct ? transfer : existing;
      workflows.set(key, {
        ...existing,
        bitcoinRelease:
          releases.find(release => release.status === BitcoinReleaseStatus.Failed) ?? existing.bitcoinRelease,
        bitcoinReleases: releases,
        amount: releases.reduce((sum, release) => sum + release.destinationSatoshis + release.bitcoinNetworkFee, 0n),
        progress: { ...slowest.progress, error: existing.progress.error || transfer.progress.error },
      });
    }
    return [...workflows.values(), ...nativeItems].sort((left, right) => right.updatedAt - left.updatedAt);
  });
  const failedCount = computed(() => items.value.filter(item => !!item.progress.error).length);
  const pendingCount = computed(() => items.value.length - failedCount.value);
  const error = computed(
    () =>
      actionError.value ||
      transactionTracker.data.loadError ||
      inboundTracker.data.loadError ||
      outboundTracker.data.loadError ||
      bitcoinLocks.data.loadError?.message ||
      '',
  );
  const isLoading = computed(() =>
    [
      transactionTracker.data.readiness,
      inboundTracker.data.readiness,
      outboundTracker.data.readiness,
      bitcoinLocks.data.readiness,
    ].includes('loading'),
  );

  async function retry(): Promise<void> {
    actionError.value = '';
    await Promise.allSettled([
      transactionTracker.load(),
      inboundTracker.load(),
      outboundTracker.load(),
      bitcoinLocks.load(),
    ]);
  }

  async function dismiss(item: PendingTransaction): Promise<void> {
    actionError.value = '';
    try {
      if ('txInfo' in item) {
        const records = getCurrentTransactionAttempts(
          getRelatedTransactions(
            item.txInfo.tx,
            transactionTracker.data.txInfos.map(info => info.tx),
          ),
        );
        for (const record of records) {
          const info = transactionTracker.data.txInfos.find(candidate => candidate.tx.id === record.id);
          if (!getTransactionRecordFailureMessage(record) && !info?.getStatus({ includeFollowOn: false }).error)
            continue;
          await acknowledgeTransaction(record);
        }
        return;
      }
      const transfer = item;
      if (transfer.inboundTransfer) {
        await inboundTracker.dismissFailedTransfer(transfer.inboundTransfer.id);
      } else if (transfer.outboundTransfer) {
        await outboundTracker.dismissFailedTransfer(transfer.outboundTransfer.id);
      } else if (transfer.bitcoinUtxo) {
        await bitcoinLocks.utxoTracking.acknowledgeBelowMinimum(transfer.bitcoinUtxo);
      } else if (transfer.bitcoinRelease?.status === BitcoinReleaseStatus.Failed) {
        await bitcoinLocks.releases.acknowledgeFailedSend(transfer.bitcoinRelease.sendId);
      }
    } catch (error) {
      actionError.value = error instanceof Error ? error.message : String(error);
    }
  }

  async function acknowledgeTransaction(record: ITransactionRecord): Promise<void> {
    const owner = getTransactionWorkflowOwner(record);
    if (!owner) {
      if (record.extrinsicType === ExtrinsicType.CrosschainTransferTransferOut) {
        const { localTransferId } = record.metadataJson as ICrosschainTransferOutMetadata;
        await outboundTracker.dismissFailedTransfer(localTransferId ?? record.extrinsicHash);
        return;
      }
      await transactionTracker.acknowledgeFailure(record.id);
    } else if ('transferState' in owner) {
      await outboundTracker.dismissFailedTransfer(owner.id);
    } else if ('token' in owner) {
      if (owner.failureReason && !owner.isFailureAcknowledged) await outboundTracker.dismissFailedTransfer(owner.id);
    } else if ('sendId' in owner) {
      if (owner.status === BitcoinReleaseStatus.Failed) await bitcoinLocks.releases.acknowledgeFailedSend(owner.sendId);
    } else if (owner.status === BitcoinLockStatus.LockFailed) {
      await bitcoinLocks.acknowledgeFailed(owner);
    }
  }

  function needsAcknowledgement(record: ITransactionRecord): boolean {
    const owner = getTransactionWorkflowOwner(record);
    if (!owner) return !record.isFailureAcknowledged;
    if ('transferState' in owner) return owner.transferState.needsAttention;
    if ('token' in owner) return !!owner.failureReason && !owner.isFailureAcknowledged;
    if ('sendId' in owner) return owner.status === BitcoinReleaseStatus.Failed;
    return owner.status === BitcoinLockStatus.LockFailed;
  }

  function transferForTransaction(record: ITransactionRecord): PendingTransfer | undefined {
    const owner = getTransactionWorkflowOwner(record);
    if (!owner) return;
    if ('transferState' in owner || 'token' in owner)
      return transfers.value.find(item => item.outboundTransfer?.id === owner.id);
    if ('sendId' in owner) return transfers.value.find(item => item.bitcoinRelease?.id === owner.id);
    return transfers.value.find(item => item.bitcoinCreation?.uuid === owner.uuid);
  }

  function canDismiss(item: PendingTransaction): boolean {
    if (!item.progress.error) return false;
    if ('txInfo' in item) return true;
    return !!(
      item.inboundTransfer?.transferState.needsAttention ||
      item.outboundTransfer?.transferState.needsAttention ||
      item.bitcoinUtxo?.fundingRejectionReason === 'BelowMinimum' ||
      item.bitcoinRelease?.status === BitcoinReleaseStatus.Failed
    );
  }

  function getTransactionWorkflowOwner(
    record: ITransactionRecord,
  ):
    | IBitcoinReleaseRecord
    | IBitcoinLockRecord
    | IEthereumOutboundActiveTransfer
    | ICrosschainOutboundTransferRecord
    | undefined {
    if (
      record.extrinsicType === ExtrinsicType.BitcoinRequestRelease ||
      record.extrinsicType === ExtrinsicType.BitcoinOrphanedUtxoRelease
    ) {
      const { releaseId } = record.metadataJson as IBitcoinLockReleaseMetadata | IBitcoinOrphanReleaseMetadata;
      return bitcoinLocks.releases.data.releasesById[releaseId];
    }
    if (record.extrinsicType === ExtrinsicType.BitcoinRequestLock) {
      const { bitcoin } = record.metadataJson as IBitcoinRequestLockMetadata;
      return bitcoinLocks.getAllLocks().find(lock => lock.uuid === bitcoin?.uuid);
    }
    const persistedOwner = Object.values(outboundTracker.data.recordsById).find(transfer => {
      if (transfer.argonRequestTransactionId === record.id || transfer.mintingAuthorizationTransactionId === record.id)
        return true;
      if (record.extrinsicType !== ExtrinsicType.CrosschainTransferTransferOut) return false;
      const { localTransferId } = record.metadataJson as ICrosschainTransferOutMetadata;
      return localTransferId === transfer.id;
    });
    if (persistedOwner) return persistedOwner;
    if (record.extrinsicType !== ExtrinsicType.CrosschainTransferTransferOut) return;
    const { localTransferId } = record.metadataJson as ICrosschainTransferOutMetadata;
    if (localTransferId) return outboundTracker.data.transfersById[localTransferId];
  }

  function getEthereumWalletLabel(address: string) {
    const wallet = wallets.ethereumWallets.findByAddress(address);
    if (wallet) return getEthereumWalletDisplayName(wallet.name);

    return address ? abbreviateAddress(address, 8) : 'Ethereum Wallet';
  }

  function getBitcoinChannelLabel(vaultId: number): string {
    return `${getBitcoinCosignerLabel(vaultId)} Channel`;
  }

  function getBitcoinCosignerLabel(vaultId: number): string {
    if (vaultId === (myVault.createdVault?.vaultId ?? myVault.vaultId)) return 'Your Vault';

    return (
      vaults.operatorNamesByVaultId[vaultId] ??
      (config.upstreamOperator?.vaultId === vaultId ? config.upstreamOperator.name : undefined) ??
      `Vault ${vaultId}`
    );
  }

  return {
    items,
    failedCount,
    pendingCount,
    isLoading,
    error,
    dismiss,
    retry,
    acknowledgeTransaction,
    needsAcknowledgement,
    transferForTransaction,
    canDismiss,
  };
});
