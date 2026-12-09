<template>
  <div data-testid="WalletViewBitcoinRenewal" class="flex h-full grow flex-col text-black/90">
    <WalletHeader
      name="Renew Bitcoin lock"
      showHome
      hideControls
      :backView="{ type: 'main', bitcoinRenewalLockUuid: props.lockUuid }"
      :isDragging="props.isDragging"
      @dragStart="emit('dragStart', $event)"
      @goto="emit('goto', $event)"
      @close="emit('close')"
    />
    <div v-if="loadError" class="flex min-h-60 flex-col items-center justify-center gap-4 px-6 py-5 text-center">
      <div class="font-semibold text-slate-800">Unable to load renewal terms</div>
      <p role="alert" class="text-sm text-slate-500">{{ loadError }}</p>
      <div class="flex gap-3">
        <button
          type="button"
          class="rounded border border-slate-300 px-4 py-2 text-sm text-slate-600"
          @click="emit('close')"
        >
          Cancel
        </button>
        <button
          type="button"
          data-testid="WalletViewBitcoinRenewal.retry"
          class="bg-argon-button rounded px-4 py-2 text-sm font-semibold text-white"
          @click="loadPrepared"
        >
          Retry
        </button>
      </div>
    </div>
    <div v-else-if="progress" class="space-y-4 px-6 py-5 text-sm text-slate-700">
      <p class="font-light">
        Bitcoin lock renewal for
        <strong>
          {{ satToBtcNm(prepared?.lock.fundedSatoshis ?? selectedLock?.fundedSatoshis ?? 0n).format('0,0.[00000000]') }}
          BTC
        </strong>
      </p>
      <p class="text-argon-700 text-center text-4xl font-bold">{{ numeral(progress.progressPct).format('0.00') }}%</p>
      <ProgressBar
        data-testid="WalletViewBitcoinRenewal.progress"
        role="progressbar"
        aria-label="Bitcoin renewal progress"
        :aria-valuenow="progress.progressPct"
        :aria-valuemin="0"
        :aria-valuemax="100"
        :progress="progress.progressPct"
        :hasError="!!progress.error"
        :showLabel="false"
        class="h-4"
      />
      <div role="status" class="space-y-4">
        <div class="text-center font-medium">{{ progress.stepLabel }}</div>
        <div class="text-center font-light text-slate-500">{{ progress.detail }}</div>
        <div v-if="progress.hint" class="text-center text-xs font-light text-slate-500">{{ progress.hint }}</div>
      </div>
      <div v-if="progress.error" class="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
        {{ progress.error }}
      </div>
      <p class="text-center text-xs text-slate-500">
        You can leave this screen; your renewal will continue in the background.
      </p>
      <button
        v-if="progress.error"
        type="button"
        data-testid="WalletViewBitcoinRenewal.retryRequest"
        class="border-argon-700 bg-argon-600 hover:bg-argon-700 w-full cursor-pointer rounded border px-3 py-2 font-semibold text-white"
        @click="retryTransaction"
      >
        Retry
      </button>
    </div>
    <CountdownClock v-else :time="dayjs(prepared?.actionDueAt)" v-slot="{ isFinished }">
      <div class="space-y-4 px-6 py-5">
        <div>
          <div v-if="selectedLock" class="mb-1 font-bold text-gray-500/80">
            Extend your
            {{ satToBtcNm(prepared?.lock.fundedSatoshis ?? selectedLock.fundedSatoshis).format('0,0.[00000000]') }} BTC
            lock
          </div>
          <div class="flex items-center gap-3 rounded-md border border-gray-300 bg-slate-50 px-4 py-3 text-center">
            <div class="flex-1">
              <div class="text-xs text-slate-500">Current expiration</div>
              <div class="text-xl font-bold text-slate-500">
                <template v-if="currentExpirationAt">{{ dayjs(currentExpirationAt).format('MMM D, YYYY') }}</template>
                <template v-else>&mdash;</template>
              </div>
            </div>
            <ArrowRightIcon aria-hidden="true" class="text-argon-600 size-5 shrink-0" />
            <div class="flex-1">
              <div class="text-xs text-slate-500">Next renewal</div>
              <div class="text-argon-700 text-xl font-bold">
                <template v-if="prepared">{{ dayjs(prepared.newActionDueAt).format('MMM D, YYYY') }}</template>
                <template v-else>&mdash;</template>
              </div>
            </div>
          </div>
        </div>

        <div :aria-busy="isLoading" class="flex flex-col gap-x-3">
          <div class="mb-1 font-bold text-gray-500/80">Cost of Renewal</div>
          <span v-if="isLoading" role="status" class="sr-only">Loading renewal fees...</span>
          <div class="border-b border-gray-300 text-sm">
            <div class="flex flex-row border-t border-gray-300 py-2">
              <div class="flex grow items-center gap-1">
                Bitcoin Network
                <Tooltip :asChild="true">
                  <button type="button" aria-label="About the Bitcoin network fee" class="cursor-help">
                    <InformationCircleIcon class="size-3.5 text-gray-400" />
                  </button>
                  <template #content>
                    The Bitcoin network fee pays for the renewal transaction. It comes from your locked Bitcoin.
                    <template v-if="prepared">
                      {{
                        satToBtcNm(prepared.lock.fundedSatoshis - prepared.quote.bitcoinNetworkFee).format(
                          '0,0.[00000000]',
                        )
                      }}
                      BTC will remain locked.
                    </template>
                  </template>
                </Tooltip>
              </div>
              <div class="ml-4 flex items-center gap-2 text-right">
                <span :class="{ 'opacity-20': isLoading }">
                  <template v-if="prepared">
                    {{ satToBtcNm(prepared.quote.bitcoinNetworkFee).format('0,0.[00000000]') }}
                  </template>
                  <template v-else>&mdash;</template>
                  BTC
                </span>
                <span
                  v-if="isLoading"
                  class="border-t-argon-600 size-3 shrink-0 animate-spin rounded-full border-2 border-slate-300"
                />
              </div>
            </div>
            <div class="flex flex-row border-t border-gray-300 py-2">
              <div class="flex grow items-center gap-1">
                Argon
                <Tooltip :asChild="true">
                  <button type="button" aria-label="About the Argon cost" class="cursor-help">
                    <InformationCircleIcon class="size-3.5 text-gray-400" />
                  </button>
                  <template #content>
                    The Argon cost is paid from your app wallet.
                    <template v-if="prepared && prepared.quote.redemptionAmount > 0n">
                      Includes {{ microgonToArgonNm(prepared.txFeePlusTip).format('0,0.[000000]') }} ARGN in network
                      fees and {{ microgonToArgonNm(prepared.quote.redemptionAmount).format('0,0.[000000]') }} ARGN in
                      Liquid repayment.
                    </template>
                    <template v-else>The cost covers the Argon network fee.</template>
                  </template>
                </Tooltip>
              </div>
              <div class="ml-4 flex items-center gap-2 text-right">
                <span :class="{ 'opacity-20': isLoading }">
                  <template v-if="prepared">
                    {{
                      microgonToArgonNm(prepared.txFeePlusTip + prepared.quote.redemptionAmount).format('0,0.[000000]')
                    }}
                  </template>
                  <template v-else>&mdash;</template>
                  ARGN
                </span>
                <span
                  v-if="isLoading"
                  class="border-t-argon-600 size-3 shrink-0 animate-spin rounded-full border-2 border-slate-300"
                />
              </div>
            </div>
          </div>
        </div>
        <p v-if="prepared && isFinished" class="text-argon-error text-sm font-semibold">
          The renewal request deadline has passed. Review this lock in your wallet.
        </p>
        <p v-if="prepared && !prepared.canAfford" role="alert" class="text-argon-error text-sm">
          Add ARGN to cover the renewal cost and transaction fee.
        </p>
        <p v-if="submitError" role="alert" class="text-argon-error text-sm">{{ submitError }}</p>
        <button
          type="button"
          data-testid="WalletViewBitcoinRenewal.approve"
          :disabled="!prepared || isLoading || isFinished || !prepared.canAfford || isSubmitting"
          class="bg-argon-600 hover:bg-argon-700 w-full cursor-pointer rounded-md px-5 py-2 font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
          @click="submit"
        >
          {{ isSubmitting ? 'Submitting...' : 'Renew lock' }}
        </button>
        <p
          v-if="renewalVault && renewalVault.operatorAccountId !== walletKeys.vaultingAddress"
          class="text-center text-xs text-balance text-slate-500"
        >
          Renewal can take up to {{ bitcoinLocks.config.lockReleaseCosignDeadlineFrames }}
          {{ bitcoinLocks.config.lockReleaseCosignDeadlineFrames === 1 ? 'day' : 'days' }} to complete. It requires a
          cosignature from {{ vaults.operatorNamesByVaultId[renewalVault.vaultId] ?? 'your vault' }}.
        </p>
      </div>
    </CountdownClock>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import { raceWithTimeout } from '@argonprotocol/apps-core';
import { ArrowRightIcon, InformationCircleIcon } from '@heroicons/vue/24/outline';
import CountdownClock from '../../components/CountdownClock.vue';
import ProgressBar from '../../components/ProgressBar.vue';
import Tooltip from '../../components/Tooltip.vue';
import WalletHeader from './WalletHeader.vue';
import type { IWalletView } from '../walletOverlayState.ts';
import {
  BitcoinLockRenewFeesExpiredError,
  type BitcoinLockRenew,
  type BitcoinLockRenewInput,
  type IBitcoinLockRenewMetadata,
} from '../../lib/txs/BitcoinLock.renew.ts';
import { getBitcoinLocks, getBitcoinRenewals, getBitcoinTransactionOperations } from '../../stores/bitcoin.ts';
import { getTransactionTracker } from '../../stores/transactions.ts';
import numeral, { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { getWalletKeys, getAccountSecurity } from '../../stores/wallets.ts';
import { getVaults } from '../../stores/vaults.ts';
import { getTransactionFailureMessage, type TransactionInfo } from '../../lib/TransactionInfo.ts';
import type { ITransferProgressView } from './crosschainTransferView.ts';

const props = defineProps<{ lockUuid: string; isDragging: boolean }>();
const emit = defineEmits<{
  close: [];
  goto: [view: IWalletView];
  dragStart: [event: MouseEvent];
}>();
const { satToBtcNm, microgonToArgonNm } = createNumeralHelpers(getCurrency());

const bitcoinLocks = getBitcoinLocks();
const vaults = getVaults();
const walletKeys = getWalletKeys();
const selectedLock = bitcoinLocks.getAllLocks().find(lock => lock.uuid === props.lockUuid);
const isLoading = Vue.ref(true);
const loadError = Vue.ref('');
const review = Vue.shallowRef<{
  input: BitcoinLockRenewInput;
  prepared: Awaited<ReturnType<BitcoinLockRenew['prepare']>>;
}>();
const prepared = Vue.computed(() => review.value?.prepared);
const renewalVault = Vue.computed(() => {
  if (prepared.value) return vaults.vaultsById[prepared.value.lock.vaultId];
});
const currentExpirationAt = Vue.computed(() => {
  if (prepared.value) return prepared.value.currentExpirationAt;
  if (selectedLock?.scriptDetails) return bitcoinLocks.getLockExpirationTime(selectedLock);
});
let reviewRun = 0;

const isSubmitting = Vue.ref(false);
const submitError = Vue.ref('');
const transactionInfo = Vue.shallowRef<TransactionInfo<IBitcoinLockRenewMetadata>>();
const requestProgress = Vue.ref<ITransferProgressView>();
const observedSuccessorId = Vue.ref<number>();
const pendingRollover = Vue.computed(() => {
  if (!selectedLock) return;
  return getBitcoinLocks().data.pendingRollovers?.find(entry => entry.lock.lockId === selectedLock.lockId);
});
Vue.watch(pendingRollover, rollover => {
  if (rollover) observedSuccessorId.value = rollover.successor.lockId;
});
const liveProgress = Vue.computed<ITransferProgressView | undefined>(() => {
  if (!selectedLock) return;
  const locks = getBitcoinLocks();
  const successor = observedSuccessorId.value === undefined ? undefined : locks.getLockById(observedSuccessorId.value);
  if (successor && successor.renewedFromLockId === selectedLock.lockId && locks.isLockFunded(successor)) {
    return {
      progressPct: 100,
      stepLabel: 'Renewal complete',
      detail: 'Bitcoin is confirmed and your renewed lock is active.',
      error: '',
    };
  }
  const renewal = getBitcoinRenewals(locks, getTransactionTracker()).find(
    entry => entry.lock.uuid === selectedLock.uuid,
  );
  if (renewal) return renewal.progress;
  if (observedSuccessorId.value !== undefined && locks.data.pendingRollovers) {
    return {
      progressPct: 0,
      stepLabel: 'Renewal request is no longer active',
      detail: 'Review the current terms to request renewal again.',
      error: 'This renewal was not completed.',
    };
  }
});
const progress = Vue.computed(() => {
  if (requestProgress.value?.error) return requestProgress.value;
  return liveProgress.value ?? requestProgress.value;
});
let unsubscribeProgress: VoidFunction | undefined;

async function loadPrepared(): Promise<void> {
  const run = ++reviewRun;
  stopTracking();
  isLoading.value = true;
  loadError.value = '';
  submitError.value = '';
  review.value = undefined;
  observedSuccessorId.value = pendingRollover.value?.successor.lockId;
  try {
    const lock = selectedLock;
    if (lock?.lockId === undefined) throw new Error('This Bitcoin lock is no longer available in your wallet.');
    if (pendingRollover.value && !liveProgress.value?.error) return;
    const keys = getWalletKeys();
    const input: BitcoinLockRenewInput = {
      lockId: lock.lockId,
      txSigner: await keys.getLiquidLockingSigner(),
      bitcoinSigner: await keys.getBitcoinSigner(lock.hdPath, getBitcoinLocks().bitcoinNetwork),
    };
    if (run !== reviewRun) return;

    const operation = getBitcoinTransactionOperations().bitcoinLockRenew;
    const pending = operation.getPending(input);
    if (pending) {
      if (pending.hasFailedPostProcessing && !getTransactionFailureMessage(pending)) operation.resume(pending);
      trackTransaction(pending, run);
      return;
    }

    const result = await raceWithTimeout(operation.prepare(input), 60_000, () => {
      throw new Error('Loading renewal terms timed out. Try again.');
    });
    if (run === reviewRun) review.value = { input, prepared: result };
  } catch (error) {
    if (run === reviewRun) loadError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (run === reviewRun) isLoading.value = false;
  }
}

async function submit(): Promise<void> {
  let approved = review.value;
  if (!approved || !approved.prepared.canAfford || isSubmitting.value || isLoading.value) return;
  if (Date.now() >= approved.prepared.actionDueAt) return;

  const run = reviewRun;
  isSubmitting.value = true;
  submitError.value = '';
  let isAuthenticated = false;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (Date.now() >= approved.prepared.expiresAt) {
        const refreshed = await refreshFees(approved, run);
        if (!refreshed) return;
        approved = refreshed;
      }
      if (run !== reviewRun || review.value !== approved) return;
      if (Date.now() >= approved.prepared.actionDueAt) throw new Error('The renewal request deadline has passed.');

      if (!isAuthenticated) {
        await getAccountSecurity().authenticate('renew this Bitcoin lock');
        isAuthenticated = true;
        if (run !== reviewRun || review.value !== approved) return;
        if (Date.now() >= approved.prepared.actionDueAt) throw new Error('The renewal request deadline has passed.');
      }
      if (Date.now() >= approved.prepared.expiresAt) {
        if (attempt === 0) continue;
        throw new BitcoinLockRenewFeesExpiredError();
      }

      const locks = getBitcoinLocks();
      const { lockId } = approved.input;
      if (locks.data.pendingRollovers?.some(entry => entry.lock.lockId === lockId))
        throw new Error('This Bitcoin lock already has a renewal in progress.');
      const lock = locks.getAllLocks().find(entry => entry.uuid === selectedLock?.uuid);
      if (!lock || !locks.isLockFunded(lock) || lock.activeReleaseId)
        throw new Error('This Bitcoin lock changed. Reopen the renewal to review its current terms.');

      try {
        const info = await getBitcoinTransactionOperations().bitcoinLockRenew.submit(approved.input, approved.prepared);
        if (run === reviewRun) trackTransaction(info, run);
        return;
      } catch (error) {
        if (error instanceof BitcoinLockRenewFeesExpiredError && attempt === 0) continue;
        throw error;
      }
    }
  } catch (error) {
    if (run === reviewRun) submitError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (run === reviewRun) isSubmitting.value = false;
  }
}

async function refreshFees(approved: NonNullable<typeof review.value>, run: number): Promise<typeof review.value> {
  isLoading.value = true;
  try {
    const result = await raceWithTimeout(
      getBitcoinTransactionOperations().bitcoinLockRenew.prepare(approved.input),
      60_000,
      () => {
        throw new Error('Loading renewal terms timed out. Try again.');
      },
    );
    if (run !== reviewRun || review.value !== approved) return;
    const refreshed = { input: approved.input, prepared: result };
    review.value = refreshed;

    const previous = approved.prepared;
    const costsChanged =
      result.lock.fundedSatoshis !== previous.lock.fundedSatoshis ||
      result.quote.bitcoinNetworkFee !== previous.quote.bitcoinNetworkFee ||
      result.txFeePlusTip !== previous.txFeePlusTip ||
      result.quote.redemptionAmount !== previous.quote.redemptionAmount;
    const termChanged =
      result.renewalTermBlocks !== previous.renewalTermBlocks ||
      result.quote.openClaimHeight - result.quote.vaultClaimHeight !==
        previous.quote.openClaimHeight - previous.quote.vaultClaimHeight ||
      !dayjs(result.currentExpirationAt).isSame(previous.currentExpirationAt, 'day') ||
      !dayjs(result.newActionDueAt).isSame(previous.newActionDueAt, 'day');
    if (costsChanged || termChanged) {
      submitError.value = 'Renewal terms changed. Review the updated costs and dates.';
      return;
    }
    if (!result.canAfford) return;
    return refreshed;
  } finally {
    if (run === reviewRun) isLoading.value = false;
  }
}

function trackTransaction(info: TransactionInfo<IBitcoinLockRenewMetadata>, run: number): void {
  unsubscribeProgress?.();
  transactionInfo.value = info;
  requestProgress.value = {
    progressPct: info.getStatus().progressPct / 3,
    stepLabel: 'Submitting renewal request',
    detail: 'Waiting for confirmation on Argon.',
    error: '',
  };
  unsubscribeProgress = info.subscribeToProgress((status, error) => {
    if (run !== reviewRun || transactionInfo.value !== info) return;
    requestProgress.value = {
      progressPct: status.progressPct / 3,
      stepLabel: status.progressMessage,
      detail: 'Waiting for confirmation on Argon.',
      error: error?.message ?? '',
    };
  });
  void info.waitForPostProcessing.then(
    () => {
      if (run !== reviewRun || transactionInfo.value !== info) return;
      unsubscribeProgress?.();
      unsubscribeProgress = undefined;
      requestProgress.value = {
        progressPct: 33,
        stepLabel: 'Renewal request confirmed',
        detail: 'Your cosigner must still accept the request before Bitcoin can confirm the renewal.',
        error: '',
      };
    },
    error => {
      if (run !== reviewRun || transactionInfo.value !== info) return;
      requestProgress.value!.stepLabel = 'Renewal request needs attention';
      requestProgress.value!.error = error instanceof Error ? error.message : String(error);
    },
  );
}

function retryTransaction(): void {
  if (observedSuccessorId.value !== undefined && !pendingRollover.value) {
    void loadPrepared();
    return;
  }
  const info = transactionInfo.value;
  if (info?.hasFailedPostProcessing && !getTransactionFailureMessage(info)) {
    getBitcoinTransactionOperations().bitcoinLockRenew.resume(info);
    trackTransaction(info, reviewRun);
  } else if (info?.tx.isFinalized && getTransactionFailureMessage(info)) {
    requestProgress.value = undefined;
    void loadPrepared();
  } else if (review.value) {
    stopTracking();
    void submit();
  } else {
    requestProgress.value = undefined;
    void loadPrepared();
  }
}

function stopTracking(): void {
  unsubscribeProgress?.();
  unsubscribeProgress = undefined;
  transactionInfo.value = undefined;
  requestProgress.value = undefined;
}

Vue.onMounted(loadPrepared);
Vue.onBeforeUnmount(() => {
  reviewRun += 1;
  stopTracking();
});
</script>
