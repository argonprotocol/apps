import * as Vue from 'vue';
import { defineStore } from 'pinia';
import {
  collectCategories,
  emptyCollectAmounts,
  totalCollectArgons,
  type CollectionEstimateBasis,
} from '@argonprotocol/apps-core';
import { useFinancials } from './financials.ts';
import { getTransactionTracker } from './transactions.ts';
import { EarningsCollect } from '../lib/EarningsCollect.ts';
import { getMyVault } from './vaults.ts';
import { getServerApiClient } from './server.ts';
import { getWalletsForArgon } from './wallets.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import { getCurrency } from './currency.ts';
import { getTransactionFailureMessage } from '../lib/TransactionInfo.ts';
import { getAccountCommitmentCollect, getLinkFeeWallets } from './transactionOperations.ts';
import type { IAccountCollectMetadata } from '../lib/txs/Earnings.collect.ts';
import type { AccountCommitmentCollectMetadata } from '../lib/txs/AccountCommitment.collect.ts';
import type { IVaultCollectMetadata } from '../lib/VaultCollectBuilder.ts';

let collectOperation: EarningsCollect | undefined;
export function getCollect(): EarningsCollect {
  if (!collectOperation) {
    collectOperation = Vue.markRaw(
      new EarningsCollect(
        getMyVault(),
        getTransactionTracker(),
        getWalletsForArgon(),
        getServerApiClient,
        getAccountCommitmentCollect(),
        getLinkFeeWallets(),
      ),
    );
    collectOperation.data = Vue.shallowReactive(collectOperation.data);
    void collectOperation.load().catch(error => console.warn('[Collect] Pending collections will retry', error));
  }
  return collectOperation;
}

export const useEarnings = defineStore('earnings', () => {
  const financials = useFinancials();
  const currency = getCurrency();
  const transactionTracker = getTransactionTracker();
  getCollect();

  const wallets = getWalletsForArgon();
  const commitmentSnapshots = Vue.computed(() => wallets.data.commitmentSnapshots);
  const commitmentSnapshot = Vue.computed(() => commitmentSnapshots.value.get(wallets.defaultArgonWallet.address));
  const isCommitmentLoading = Vue.computed(() => wallets.data.isCommitmentLoading);
  const commitmentError = Vue.computed(() => wallets.data.commitmentError);
  const refreshCommitment = wallets.refreshCommitment.bind(wallets);

  const isCommitmentPending = Vue.computed(() => {
    if (wallets.data.commitmentSubmission) return true;

    return transactionTracker.data.txInfos.some(info => {
      if (info.tx.accountAddress !== wallets.defaultArgonWallet.address) return false;
      if (
        info.tx.extrinsicType !== ExtrinsicType.AccountCommitmentSet &&
        info.tx.extrinsicType !== ExtrinsicType.AccountCommitmentCollect
      )
        return false;
      if (getTransactionFailureMessage(info) && !transactionTracker.hasUnresolvedInclusion(info)) return false;
      if (!info.tx.isFinalized) return true;

      return (wallets.data.commitmentObservation?.blockNumber ?? -1) < (info.tx.blockHeight ?? Infinity);
    });
  });

  const pendingCollections = Vue.computed(() =>
    transactionTracker.data.txInfos.filter(info => {
      if (
        info.tx.extrinsicType === ExtrinsicType.VaultCollect ||
        info.tx.extrinsicType === ExtrinsicType.CrosschainTransferApproveCouncil
      ) {
        if (!(info.tx.metadataJson as IVaultCollectMetadata).accounts?.length) return false;
      } else if (
        info.tx.extrinsicType !== ExtrinsicType.EarningsCollect &&
        info.tx.extrinsicType !== ExtrinsicType.AccountCommitmentCollect
      ) {
        return false;
      }
      if (info.tx.isFinalized) return info.hasPendingPostProcessing;
      return !getTransactionFailureMessage(info);
    }),
  );

  const failedCollections = Vue.computed(() =>
    transactionTracker.data.txInfos.filter(
      info =>
        (info.tx.extrinsicType === ExtrinsicType.EarningsCollect ||
          info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCollect ||
          info.tx.extrinsicType === ExtrinsicType.VaultCollect ||
          info.tx.extrinsicType === ExtrinsicType.CrosschainTransferApproveCouncil) &&
        info.hasFailedPostProcessing &&
        !getTransactionFailureMessage(info),
    ),
  );

  const collectionError = Vue.computed(() => {
    const coveredWork = new Set<string>();
    const wallets = getWalletsForArgon();
    for (const info of transactionTracker.data.txInfos.toSorted((left, right) => right.tx.id - left.tx.id)) {
      if (!wallets.ownedAddresses.includes(info.tx.accountAddress)) continue;
      const work: string[] = [];
      if (info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCollect) {
        const metadata = info.tx.metadataJson as AccountCommitmentCollectMetadata;
        work.push('commitment', ...metadata.accounts.map(account => `earnings:${account}`));
        if (metadata.vault) work.push('vault');
      } else if (info.tx.extrinsicType === ExtrinsicType.EarningsCollect) {
        const metadata = info.tx.metadataJson as IAccountCollectMetadata;
        work.push(...(metadata.accounts ?? [info.tx.accountAddress]).map(account => `earnings:${account}`));
      } else if (
        info.tx.extrinsicType === ExtrinsicType.VaultCollect ||
        info.tx.extrinsicType === ExtrinsicType.CrosschainTransferApproveCouncil
      ) {
        const metadata = info.tx.metadataJson as IVaultCollectMetadata;
        work.push('vault', ...(metadata.accounts ?? []).map(account => `earnings:${account}`));
      } else {
        continue;
      }
      const hasUnresolvedWork = work.some(key => !coveredWork.has(key));
      for (const key of work) coveredWork.add(key);
      const error = getTransactionFailureMessage(info) || info.postProcessingError?.message;
      if (error && (hasUnresolvedWork || info.hasFailedPostProcessing)) return error;
    }
    return '';
  });

  const accounts = Vue.computed(() => financials.accountSnapshot?.accounts.filter(account => account.earnings) ?? []);
  const collectionEstimateBasis = Vue.computed<CollectionEstimateBasis | undefined>(() => {
    if (!accounts.value.length) return;

    const settledGross = { ...emptyCollectAmounts() };
    const withheldToDate = { ...emptyCollectAmounts() };
    const pendingBidCostRecovery = { ...emptyCollectAmounts() };
    const partialReasons = new Set<CollectionEstimateBasis['partialReasons'][number]>();

    for (const account of accounts.value) {
      const basis = account.earnings!.collectionEstimateBasis;
      for (const category of collectCategories) {
        settledGross[category] += basis.settledGross[category];
        withheldToDate[category] += basis.withheldToDate[category];
        pendingBidCostRecovery[category] += basis.pendingBidCostRecovery[category];
      }
      for (const reason of basis.partialReasons) partialReasons.add(reason);
    }

    return { settledGross, withheldToDate, pendingBidCostRecovery, partialReasons: [...partialReasons] };
  });

  const observation = Vue.computed(() => financials.accountSnapshot?.observation);
  const collectionHistory = Vue.computed(() => financials.accountSnapshot?.collections ?? []);
  const isSupported = Vue.computed(() => accounts.value.length > 0);
  const available = Vue.computed(() => {
    const amounts = { ...emptyCollectAmounts() };
    for (const { earnings } of accounts.value) {
      for (const category of collectCategories) amounts[category] += earnings!.available[category];
    }
    return amounts;
  });
  const collected = Vue.computed(() => {
    const amounts = { ...emptyCollectAmounts() };
    for (const { earnings } of accounts.value) {
      for (const category of collectCategories) amounts[category] += earnings!.collected[category];
    }
    return amounts;
  });
  const totalMicrogons = Vue.computed(() => totalCollectArgons(available.value));
  const argonotPriceMicrogons = Vue.computed(() => {
    if (
      !currency.isLoaded ||
      !currency.priceIndex.argonUsdTargetPrice?.gt(0) ||
      !currency.priceIndex.argonotUsdPrice?.gt(0) ||
      currency.microgonsPer.ARGNOT <= 0n
    )
      return;
    return currency.microgonsPer.ARGNOT;
  });
  const bitcoinPriceMicrogons = Vue.computed(() => {
    if (
      !currency.isLoaded ||
      !currency.priceIndex.argonUsdTargetPrice?.gt(0) ||
      !currency.priceIndex.btcUsdPrice?.gt(0) ||
      currency.microgonsPer.BTC <= 0n
    )
      return;
    return currency.microgonsPer.BTC;
  });
  const hasPoolPositions = Vue.computed(() => accounts.value.some(account => account.earnings!.hasPoolPositions));
  const canSettlePoolEarnings = Vue.computed(() =>
    accounts.value.some(account => account.earnings!.canSettlePoolEarnings),
  );
  const hasMoreIndexedEarnings = Vue.computed(() =>
    accounts.value.some(account => account.earnings!.hasMoreIndexedEarnings),
  );
  const hasEarnings = Vue.computed(
    () =>
      totalMicrogons.value > 0n ||
      available.value.miningMicronots > 0n ||
      canSettlePoolEarnings.value ||
      hasMoreIndexedEarnings.value,
  );

  return {
    commitmentSnapshot,
    commitmentSnapshots,
    isCommitmentLoading,
    isCommitmentPending,
    commitmentError,
    refreshCommitment,
    accounts,
    collectionEstimateBasis,
    observation,
    collectionHistory,
    pendingCollections,
    failedCollections,
    collectionError,
    isSupported,
    available,
    collected,
    totalMicrogons,
    argonotPriceMicrogons,
    bitcoinPriceMicrogons,
    hasEarnings,
    hasPoolPositions,
    canSettlePoolEarnings,
    hasMoreIndexedEarnings,
  };
});
