import * as Vue from 'vue';
import { defineStore } from 'pinia';
import { Currency } from '@argonprotocol/apps-core';
import type { IWalletTransferRecord } from '../lib/db/WalletTransfersTable.ts';
import { useWallets } from './wallets.ts';

/** Read-only projection of recorded capital moving into and out of the mining wallet. */
export const useMiningCapital = defineStore('miningCapital', () => {
  const wallets = useWallets();
  const transfers = Vue.shallowRef<IWalletTransferRecord[]>();
  const isRefreshing = Vue.ref(false);
  const loadError = Vue.ref<string>();
  let refreshPromise: Promise<void> | undefined;
  let refreshRequested = false;
  let disposed = false;

  function refresh(): Promise<void> {
    refreshRequested = true;
    refreshPromise ??= refreshTransfers().finally(() => {
      refreshPromise = undefined;
      if (refreshRequested && !disposed) void refresh();
    });
    return refreshPromise;
  }

  async function refreshTransfers(): Promise<void> {
    isRefreshing.value = true;
    try {
      while (refreshRequested && !disposed) {
        refreshRequested = false;
        const address = wallets.miningBotWallet.address;
        if (!address) {
          loadError.value = 'The mining wallet is unavailable.';
          continue;
        }
        try {
          const records = await wallets.argonWallets.readWalletCapitalTransfers(address);
          if (disposed || address !== wallets.miningBotWallet.address) continue;
          transfers.value = records;
          loadError.value = undefined;
        } catch {
          if (disposed || address !== wallets.miningBotWallet.address) continue;
          loadError.value = 'Mining capital history could not be loaded.';
        }
      }
    } finally {
      isRefreshing.value = false;
    }
  }

  const unsubscribeTransfer = wallets.argonWallets.events.on('transfers:updated', wallet => {
    if (wallet.address === wallets.miningBotWallet.address) void refresh();
  });
  const unsubscribeRecovery = wallets.argonWallets.events.on('history:recovered', () => void refresh());

  Vue.watch(
    () => wallets.miningBotWallet.address,
    () => {
      transfers.value = undefined;
      loadError.value = undefined;
      void refresh();
    },
    { immediate: true },
  );

  Vue.onScopeDispose(() => {
    disposed = true;
    unsubscribeTransfer();
    unsubscribeRecovery();
  });

  const deposits = Vue.computed(() => transfers.value?.filter(record => record.amount > 0n));
  const withdrawals = Vue.computed(() => transfers.value?.filter(record => record.amount < 0n));
  const depositedMicrogons = Vue.computed(() =>
    deposits.value?.reduce((total, record) => {
      return record.currency === 'argon' ? total + record.amount : total;
    }, 0n),
  );
  const depositedMicronots = Vue.computed(() =>
    deposits.value?.reduce((total, record) => {
      return record.currency === 'argonot' ? total + record.amount : total;
    }, 0n),
  );
  const depositedValue = Vue.computed(() => {
    if (!deposits.value) return;
    let value = 0n;
    for (const record of deposits.value) {
      if (record.currency === 'argon') value += record.amount;
      else {
        if (record.microgonsForArgonot <= 0n) return;
        value += Currency.convertMicronotToMicrogonAtPrice(record.amount, record.microgonsForArgonot);
      }
    }
    return value;
  });

  const withdrawnMicrogons = Vue.computed(() =>
    withdrawals.value?.reduce((total, record) => {
      return record.currency === 'argon' ? total - record.amount : total;
    }, 0n),
  );
  const withdrawnMicronots = Vue.computed(() =>
    withdrawals.value?.reduce((total, record) => {
      return record.currency === 'argonot' ? total - record.amount : total;
    }, 0n),
  );

  return {
    transfers,
    deposits,
    depositedMicrogons,
    depositedMicronots,
    depositedValue,
    withdrawnMicrogons,
    withdrawnMicronots,
    isRefreshing,
    loadError,
    refresh,
  };
});
