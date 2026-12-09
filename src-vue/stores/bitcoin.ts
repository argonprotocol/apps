import * as Vue from 'vue';
import dayjs from 'dayjs';
import { useDocumentVisibility, useWindowFocus } from '@vueuse/core';
import { isTauri } from '@tauri-apps/api/core';
import type { IBitcoinLockCouponStatus } from '@argonprotocol/apps-router';
import { BitcoinPrices, BitcoinFees, type Vault } from '@argonprotocol/apps-core';

import BitcoinLocks from '../lib/BitcoinLocks.ts';
import { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import BitcoinReleases from '../lib/BitcoinReleases.ts';
import { BitcoinLiquidClose } from '../lib/txs/BitcoinLiquid.close.ts';
import { BitcoinLiquidCreate } from '../lib/txs/BitcoinLiquid.create.ts';
import { BitcoinLiquidRatchet } from '../lib/txs/BitcoinLiquid.ratchet.ts';
import { BitcoinOrphanRelease } from '../lib/txs/BitcoinOrphan.release.ts';
import { BitcoinLockCreate } from '../lib/txs/BitcoinLock.create.ts';
import { BitcoinLockRelease } from '../lib/txs/BitcoinLock.release.ts';
import { BitcoinLockRenew } from '../lib/txs/BitcoinLock.renew.ts';
import { BitcoinLockResecuritize } from '../lib/txs/BitcoinLock.resecuritize.ts';
import type { TransactionOperations } from '../lib/txs/index.ts';
import { getDbPromise } from './helpers/dbPromise';
import { getBlockWatch, getMiningFrames } from './mainchain.ts';
import { getCurrency } from './currency.ts';
import { getConfig } from './config.ts';
import { getTransactionTracker } from './transactions.ts';
import { getUpstreamOperatorClient } from './upstreamOperator.ts';
import { getVaults } from './vaults.ts';
import { getWalletKeys, getWalletsForArgon } from './wallets.ts';
import type { WalletKeys } from '../lib/WalletKeys.ts';
import type { TransactionTracker } from '../lib/TransactionTracker.ts';
import { getTransactionFailureMessage } from '../lib/TransactionInfo.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import type { IBitcoinLockRenewMetadata } from '../lib/txs/BitcoinLock.renew.ts';
import type { IBitcoinRenewalProgress } from '../wallets/walletOverlayState.ts';
import type { IBitcoinLockExpiryNotice } from '../lib/Alerts.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import { isAnyOverlayOpen } from '../overlays/helpers/OverlayZIndex.ts';
import { ensureNotificationPermission, notifyBitcoinLockRenewal } from '../lib/SystemNotifications.ts';

const bitcoinPrices = new BitcoinPrices();
const bitcoinFees = new BitcoinFees();

export function getBitcoinRenewals(bitcoinLocks: BitcoinLocks, tracker: TransactionTracker): IBitcoinRenewalProgress[] {
  const renewals = new Map<number, IBitcoinRenewalProgress>();
  for (const rollover of bitcoinLocks.data.pendingRollovers ?? []) {
    const lock = bitcoinLocks.getLockById(rollover.lock.lockId);
    if (!lock || !bitcoinLocks.isLockFunded(lock)) continue;
    const progress = {
      progressPct: 33,
      stepLabel: 'Waiting for cosigner',
      detail: 'Your renewal request is confirmed on Argon. Your cosigner needs to accept and sign it.',
      error: '',
    };
    if (rollover.acceptance?.request.expectedTransactionId === rollover.request.expectedTransactionId) {
      progress.progressPct = 66;
      progress.stepLabel = 'Waiting for Bitcoin confirmation';
      progress.detail =
        'Your cosigner accepted the renewal. Waiting for Bitcoin and Argon to confirm the renewed lock.';
    }
    renewals.set(rollover.lock.lockId, { lock, progress });
  }

  const latestAttempts = new Set<number>();
  for (const info of [...tracker.data.txInfos].sort((left, right) => right.tx.id - left.tx.id)) {
    if (info.tx.extrinsicType !== ExtrinsicType.BitcoinRequestRenewal) continue;
    const { lockId } = info.tx.metadataJson as IBitcoinLockRenewMetadata;
    if (latestAttempts.has(lockId)) continue;
    latestAttempts.add(lockId);
    if (getTransactionFailureMessage(info)) continue;
    if (info.tx.isFinalized && info.isPostProcessed && !info.hasFailedPostProcessing) continue;
    if (info.tx.isFinalized && renewals.has(lockId) && !info.hasFailedPostProcessing) continue;
    const lock = bitcoinLocks.getLockById(lockId);
    if (!lock || !bitcoinLocks.isLockFunded(lock) || lock.ownerAccount !== info.tx.accountAddress) continue;
    const status = info.getStatus();
    renewals.set(lockId, {
      lock,
      progress: {
        progressPct: status.progressPct / 3,
        stepLabel: 'Submitting renewal request',
        detail: 'Waiting for confirmation on Argon.',
        error: info.postProcessingError?.message ?? status.error?.message ?? '',
      },
    });
  }
  return [...renewals.values()];
}

export function useBitcoinLockRenewalReminder(
  notices: Readonly<Vue.Ref<IBitcoinLockExpiryNotice[]>>,
  ready: Readonly<Vue.Ref<boolean>>,
) {
  const scope = Vue.getCurrentScope();
  const config = getConfig();
  const isFocused = useWindowFocus();
  const visibility = useDocumentVisibility();
  const foreground = Vue.computed(() => ready.value && isFocused.value && visibility.value === 'visible');
  const isOpen = Vue.ref(false);
  const isSaving = Vue.ref(false);
  const isNotifying = Vue.ref(false);
  let shouldCheck = false;
  let shownDay = '';

  Vue.onMounted(() => {
    Vue.watch(
      [foreground, isAnyOverlayOpen, () => notices.value.length, isSaving, isNotifying],
      async ([isForeground], previous) => {
        if (!notices.value.length) isOpen.value = false;
        if (!isForeground) return;
        if (!previous?.[0]) shouldCheck = true;
        if (!shouldCheck || isSaving.value || isNotifying.value) return;
        if (!notices.value.length) {
          shouldCheck = false;
          return;
        }
        if (isAnyOverlayOpen.value && !isOpen.value) return;
        shouldCheck = false;
        const today = dayjs().format('YYYY-MM-DD');
        if (config.lastBitcoinLockRenewalReminderDay === today) return;
        if (config.lastBitcoinLockRenewalNotificationDay === today) return;

        if (shownDay !== today) {
          shownDay = today;
          isOpen.value = true;
          void Vue.nextTick()
            .then(() => ensureNotificationPermission(() => scope?.active === true && isOpen.value && foreground.value))
            .catch(error => console.warn('[Bitcoin] Unable to request notification permission', error));
        }
        isSaving.value = true;
        try {
          await config.saveBitcoinLockRenewalReminderDay(today);
        } catch (error) {
          console.warn('[Bitcoin] Unable to save the renewal reminder day; retrying on next app opening', error);
        } finally {
          isSaving.value = false;
        }
      },
      { immediate: true, flush: 'post' },
    );

    let attemptedNotificationDay = '';
    Vue.watch(
      [foreground, ready, notices],
      async ([isForeground]) => {
        if (isForeground) {
          attemptedNotificationDay = '';
          return;
        }
        if (!ready.value || isNotifying.value || !notices.value.length || !isTauri()) return;
        const today = dayjs().format('YYYY-MM-DD');
        if (shownDay === today || config.lastBitcoinLockRenewalReminderDay === today) return;
        if (config.lastBitcoinLockRenewalNotificationDay === today || attemptedNotificationDay === today) return;
        attemptedNotificationDay = today;
        isNotifying.value = true;
        try {
          await notifyBitcoinLockRenewal(
            () => {
              if (!scope?.active || !ready.value) return;
              const day = dayjs().format('YYYY-MM-DD');
              if (shownDay === day) return;
              // A committed desktop reminder finishes its channel if focus returned during the write.
              if (foreground.value && config.lastBitcoinLockRenewalNotificationDay !== day) return;
              return notices.value[0];
            },
            getCurrency(),
            config,
          );
        } catch (error) {
          console.warn('[Bitcoin] Unable to dispatch the renewal notification; retrying on next app opening', error);
        } finally {
          isNotifying.value = false;
        }
      },
      { immediate: true, flush: 'post' },
    );
  });

  function close(): void {
    isOpen.value = false;
  }
  basicEmitter.on('closeAllOverlays', close);
  Vue.onScopeDispose(() => basicEmitter.off('closeAllOverlays', close));
  return Vue.reactive({ isOpen, close });
}

export function getBitcoinPrices() {
  return bitcoinPrices;
}

export function getBitcoinFees() {
  return bitcoinFees;
}

let locks: BitcoinLocks;
let fissions: BitcoinFissions;
let transactionOperations: TransactionOperations;
let bitcoinLockCoupons: ReturnType<typeof createBitcoinLockCouponsState>;
let unsubscribeFissionStateRefresh: VoidFunction | undefined;

export function getBitcoinLocks(): BitcoinLocks {
  if (!locks) {
    const dbPromise = getDbPromise();
    const transactionTracker = getTransactionTracker();
    const keys = getWalletKeys();
    const blockWatch = getBlockWatch();
    locks = new BitcoinLocks(
      dbPromise,
      keys,
      blockWatch,
      getCurrency(),
      transactionTracker,
      undefined,
      getUpstreamOperatorClient(),
    );
    locks.data = Vue.reactive(locks.data) as any;
    locks.releases.data = Vue.reactive(locks.releases.data) as BitcoinReleases['data'];
    locks.cooperativeReleases.data = Vue.reactive(locks.cooperativeReleases.data);
    locks.utxoTracking.data = Vue.reactive(locks.utxoTracking.data) as any;
    locks.fissions = getBitcoinFissions();
  }
  void locks.load().catch(error => {
    console.error('[BitcoinLocks] Unable to load current state', error);
  });
  connectBitcoinCurrentState();

  return locks;
}

export function getBitcoinFissions(): BitcoinFissions {
  if (!fissions) {
    fissions = new BitcoinFissions(
      getDbPromise(),
      getWalletKeys().defaultArgonAddress,
      getBlockWatch(),
      getCurrency(),
      getMiningFrames(),
    );
    fissions.data = Vue.reactive(fissions.data) as BitcoinFissions['data'];
    const wallets = getWalletsForArgon();
    wallets.events.on('collections:changed', () => fissions.refreshDisbursements());
    wallets.events.on('history:recovered', () => fissions.refreshDisbursements());
  }
  void fissions.load().catch(error => {
    console.error('[BitcoinFissions] Unable to load current state', error);
  });
  connectBitcoinCurrentState();

  return fissions;
}

function connectBitcoinCurrentState(): void {
  if (!locks || !fissions || unsubscribeFissionStateRefresh) return;

  unsubscribeFissionStateRefresh = locks.events.on('fissions:changed', change => {
    return fissions.syncFinalizedBlock(change.block, change.events, change.client, change.currentClient);
  });
}

export function getBitcoinTransactionOperations(): TransactionOperations {
  if (!transactionOperations) {
    const transactionTracker = getTransactionTracker();
    const bitcoinLocks = getBitcoinLocks();
    const bitcoinFissions = getBitcoinFissions();
    const currency = getCurrency();
    const upstreamOperatorClient = getUpstreamOperatorClient();
    const bitcoinLockResecuritize = new BitcoinLockResecuritize(
      bitcoinLocks,
      transactionTracker,
      currency,
      upstreamOperatorClient,
    );

    transactionOperations = {
      bitcoinLiquidClose: new BitcoinLiquidClose(bitcoinFissions, transactionTracker, currency, getBlockWatch()),
      bitcoinLiquidCreate: new BitcoinLiquidCreate(
        bitcoinFissions,
        transactionTracker,
        bitcoinLocks,
        getVaults(),
        bitcoinLockResecuritize,
        upstreamOperatorClient,
        getBlockWatch(),
      ),
      bitcoinLiquidRatchet: new BitcoinLiquidRatchet(
        bitcoinFissions,
        transactionTracker,
        currency,
        bitcoinLocks,
        getVaults(),
        bitcoinLockResecuritize,
        upstreamOperatorClient,
        getBlockWatch(),
      ),
      bitcoinOrphanRelease: new BitcoinOrphanRelease(bitcoinLocks, transactionTracker),
      bitcoinLockCreate: new BitcoinLockCreate(bitcoinLocks, transactionTracker, currency, upstreamOperatorClient),
      bitcoinLockRelease: new BitcoinLockRelease(bitcoinLocks, transactionTracker),
      bitcoinLockRenew: new BitcoinLockRenew(bitcoinFissions, transactionTracker),
      bitcoinLockResecuritize,
    };
  }
  return transactionOperations;
}

export function getBitcoinLockCoupons() {
  if (!bitcoinLockCoupons) {
    const scope = Vue.effectScope(true);
    bitcoinLockCoupons = scope.run(() =>
      createBitcoinLockCouponsState({
        bitcoinLocks: getBitcoinLocks(),
        config: getConfig(),
        upstreamOperatorClient: getUpstreamOperatorClient(),
        vaults: getVaults(),
        walletKeys: getWalletKeys(),
      }),
    )!;
  }

  return bitcoinLockCoupons;
}

export function createBitcoinLockCouponsState({
  bitcoinLocks,
  config,
  upstreamOperatorClient,
  vaults,
  walletKeys,
}: {
  bitcoinLocks: BitcoinLocks;
  config: ReturnType<typeof getConfig>;
  upstreamOperatorClient: ReturnType<typeof getUpstreamOperatorClient>;
  vaults: ReturnType<typeof getVaults>;
  walletKeys: Pick<WalletKeys, 'canSign'>;
}) {
  const coupons = Vue.shallowRef<IBitcoinLockCouponStatus[]>([]);
  const couponOfferLiquidityMicrogons = Vue.ref<bigint>();

  const currentCoupon = Vue.computed(() => {
    return coupons.value.find(coupon => coupon.status === 'Open');
  });
  const resumableCoupon = Vue.computed(() => {
    return coupons.value.find(coupon => {
      return coupon.status === 'Prepared' && coupon.uses?.some(use => use.status === 'Prepared' && use.feeCoupon);
    });
  });
  const maximumCoveredLockSatoshis = Vue.computed(() => {
    const coupon = currentCoupon.value?.coupon;
    if (!coupon || coupon.feeCreditMicrogons != null) return;

    return coupon.maxSatoshis;
  });
  const openCouponCount = Vue.computed(() => {
    return coupons.value.filter(coupon => coupon.status === 'Open').length;
  });

  let couponOfferSyncId = 0;
  let selectedVaultSubscriptionKey = 0;
  let couponRefresh: { subscriptionKey: number; promise: Promise<void> } | undefined;
  let couponStatusRefreshTimeout: ReturnType<typeof setTimeout> | undefined;
  let unsubVault: (() => void) | undefined;

  Vue.watch(
    () => [config.isLoaded, config.bootstrapDetails?.routerHost ?? ''] as const,
    ([isLoaded, routerHost]) => {
      selectedVaultSubscriptionKey += 1;
      const subscriptionKey = selectedVaultSubscriptionKey;
      couponOfferSyncId += 1;

      if (couponStatusRefreshTimeout) clearTimeout(couponStatusRefreshTimeout);
      couponStatusRefreshTimeout = undefined;
      unsubVault?.();
      unsubVault = undefined;
      coupons.value = [];
      couponOfferLiquidityMicrogons.value = undefined;

      if (!isLoaded || !routerHost) return;

      void refresh(subscriptionKey).catch(error => {
        console.warn('Unable to refresh upstream Bitcoin lock coupons', error);
      });
    },
    { immediate: true },
  );

  Vue.onScopeDispose(() => {
    selectedVaultSubscriptionKey += 1;
    if (couponStatusRefreshTimeout) clearTimeout(couponStatusRefreshTimeout);
    if (typeof window !== 'undefined') window.removeEventListener('focus', refreshOnFocus);
    unsubVault?.();
    unsubVault = undefined;
  });

  if (typeof window !== 'undefined') window.addEventListener('focus', refreshOnFocus);

  return Vue.proxyRefs({
    couponOfferLiquidityMicrogons,
    currentCoupon,
    resumableCoupon,
    maximumCoveredLockSatoshis,
    openCouponCount,
    applyRestore,
    refresh,
  });

  function applyRestore(nextCoupons: IBitcoinLockCouponStatus[]) {
    coupons.value = nextCoupons;
  }

  async function refresh(subscriptionKey = selectedVaultSubscriptionKey): Promise<void> {
    if (!walletKeys.canSign) return;
    if (couponRefresh?.subscriptionKey === subscriptionKey) return await couponRefresh.promise;
    if (couponStatusRefreshTimeout) clearTimeout(couponStatusRefreshTimeout);
    couponStatusRefreshTimeout = undefined;

    const promise = refreshCoupons(subscriptionKey);
    couponRefresh = { subscriptionKey, promise };
    let refreshFailed = false;
    try {
      await promise;
    } catch (error) {
      refreshFailed = true;
      throw error;
    } finally {
      if (couponRefresh?.promise === promise) {
        couponRefresh = undefined;
      }
      if (subscriptionKey === selectedVaultSubscriptionKey) {
        const hasPendingCoupon = coupons.value.some(coupon => {
          return coupon.status === 'Prepared' || coupon.status === 'Submitted' || coupon.status === 'InBlock';
        });
        couponStatusRefreshTimeout = setTimeout(
          () => {
            void refresh(subscriptionKey).catch(error => {
              console.warn('Unable to refresh upstream Bitcoin lock coupons', error);
            });
          },
          !refreshFailed && hasPendingCoupon ? 5e3 : 30e3,
        );
      }
    }
  }

  async function refreshCoupons(subscriptionKey: number): Promise<void> {
    await config.isLoadedPromise;

    if (!(await upstreamOperatorClient.resolveOperatorHost())) {
      if (subscriptionKey !== selectedVaultSubscriptionKey) return;
      coupons.value = [];
      couponOfferLiquidityMicrogons.value = undefined;
      return;
    }

    await Promise.all([bitcoinLocks.currentLoadPromise, vaults.loadCurrentState().catch(() => null)]);
    const nextCoupons = await upstreamOperatorClient.getBitcoinLockCoupons();
    if (subscriptionKey !== selectedVaultSubscriptionKey) return;
    coupons.value = nextCoupons;

    const selectedVaultId = currentCoupon.value?.coupon.vaultId;
    if (!selectedVaultId) {
      couponOfferLiquidityMicrogons.value = undefined;
      return;
    }

    const currentVault = vaults.vaultsById[selectedVaultId];
    if (currentVault) {
      updateVault(currentVault);
    }

    unsubVault?.();
    unsubVault = undefined;

    const unsub = await vaults.subscribeToVault(selectedVaultId, updateVault).catch(() => undefined);
    if (!unsub) return;
    if (subscriptionKey !== selectedVaultSubscriptionKey) {
      unsub();
      return;
    }

    unsubVault = unsub;
  }

  function updateVault(nextVault: Vault) {
    void syncCouponOfferValue(nextVault);
  }

  function refreshOnFocus() {
    if (!config.isLoaded || !config.bootstrapDetails?.routerHost) return;

    void refresh().catch(error => {
      console.warn('Unable to refresh upstream Bitcoin lock coupons', error);
    });
  }

  async function syncCouponOfferValue(vault: Vault) {
    const syncId = ++couponOfferSyncId;
    if (!currentCoupon.value) {
      couponOfferLiquidityMicrogons.value = undefined;
      return;
    }

    const { availableLiquidityMicrogons } = await bitcoinLocks.getLockableBitcoinCapacity({
      vault,
      maxSatoshis: maximumCoveredLockSatoshis.value,
    });
    if (syncId !== couponOfferSyncId) return;

    couponOfferLiquidityMicrogons.value = availableLiquidityMicrogons;
  }
}
