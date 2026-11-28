import * as Vue from 'vue';
import { defineStore } from 'pinia';
import { collectCategories, emptyCollectAmounts, totalCollectArgons } from '@argonprotocol/apps-core';
import { useFinancials } from './financials.ts';
import { getTransactionTracker } from './transactions.ts';
import { EarningsCollect } from '../lib/EarningsCollect.ts';
import { getMyVault } from './vaults.ts';
import { getServerApiClient } from './server.ts';
import { getWalletsForArgon } from './wallets.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import { getMyMiningSeats } from './myMiningSeats.ts';
import { getMiningFrames } from './mainchain.ts';
import { getTransactionFailureMessage } from '../lib/TransactionInfo.ts';

let collectOperation: EarningsCollect | undefined;
export function getCollect(): EarningsCollect {
  if (!collectOperation) {
    collectOperation = Vue.markRaw(
      new EarningsCollect(getMyVault(), getTransactionTracker(), getWalletsForArgon(), getServerApiClient),
    );
    void collectOperation.load().catch(error => console.warn('[Collect] Pending collections will retry', error));
  }
  return collectOperation;
}

export const useEarnings = defineStore('earnings', () => {
  const financials = useFinancials();
  getCollect();
  const transactionTracker = getTransactionTracker();
  const pendingCollections = Vue.computed(() =>
    transactionTracker.data.txInfos.filter(info => {
      if (info.tx.extrinsicType !== ExtrinsicType.EarningsCollect) return false;
      if (info.tx.isFinalized) return info.hasPendingPostProcessing;
      return !getTransactionFailureMessage(info);
    }),
  );
  const failedCollections = Vue.computed(() =>
    transactionTracker.data.txInfos.filter(
      info =>
        (info.tx.extrinsicType === ExtrinsicType.EarningsCollect ||
          info.tx.extrinsicType === ExtrinsicType.VaultCollect ||
          info.tx.extrinsicType === ExtrinsicType.CrosschainTransferApproveCouncil) &&
        info.hasFailedPostProcessing &&
        !getTransactionFailureMessage(info),
    ),
  );
  const accounts = Vue.computed(() => financials.accountSnapshot?.accounts.filter(account => account.earnings) ?? []);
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
    if (available.value.miningMicronots === 0n && collected.value.miningMicronots === 0n) return;
    const currentFrameId = getMiningFrames().currentFrameId;
    let latestFrameId = -1;
    let price: bigint | undefined;
    for (const [frameId, framePrice] of getMyMiningSeats().financialArgonotPrices) {
      if (frameId >= currentFrameId || frameId <= latestFrameId || framePrice <= 0n) continue;
      latestFrameId = frameId;
      price = framePrice;
    }
    return price;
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
    accounts,
    observation,
    collectionHistory,
    pendingCollections,
    failedCollections,
    isSupported,
    available,
    collected,
    totalMicrogons,
    argonotPriceMicrogons,
    hasEarnings,
    hasPoolPositions,
    canSettlePoolEarnings,
    hasMoreIndexedEarnings,
  };
});
