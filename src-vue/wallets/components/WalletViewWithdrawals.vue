<template>
  <div class="flex h-full grow flex-col text-black/90">
    <WalletHeader
      name="Manage Withdrawals"
      :isDragging="props.isDragging"
      :showHome="true"
      @dragStart="emit('dragStart', $event)"
      @goto="emit('back')"
      @close="emit('close')"
    />

    <div class="min-h-0 grow overflow-y-auto px-5 py-4 text-sm text-slate-700">
      <p
        v-if="actionError || transactionError || progressError"
        role="alert"
        class="text-argon-error mb-5 rounded-md bg-red-50 px-3 py-2"
      >
        {{ actionError || transactionError || progressError }}
        <button type="button" class="ml-2 cursor-pointer font-semibold" @click="dismissError">Dismiss</button>
      </p>
      <p class="mb-5 font-light">
        <button
          v-if="!(snapshot?.treasuryFullRewardNoticeFrames !== undefined && snapshot.isOperator)"
          type="button"
          class="text-argon-700 hover:text-argon-800 cursor-pointer font-semibold"
          @click="basicEmitter.emit('openAccountCommitment')"
        >
          Your commitment
        </button>
        <span v-else>Your operator commitment</span>
        keeps funds usable in the app, but requires an advanced exit notice to withdraw funds out of your account. You
        can reinvest those funds to make them usable in the app again.
      </p>

      <TabsRoot v-model="action" :inert="isBusy" class="block" :class="isBusy ? 'opacity-60' : ''">
        <TabsList class="mb-5 flex gap-5 border-b border-gray-300">
          <TabsTrigger
            value="withdraw"
            class="data-[state=active]:border-argon-600 data-[state=active]:text-argon-700 cursor-pointer border-b-3 border-transparent px-1 pb-2 font-semibold text-slate-500 data-[state=active]:font-bold"
          >
            Withdraw
          </TabsTrigger>
          <TabsTrigger
            value="reinvest"
            class="data-[state=active]:border-argon-600 data-[state=active]:text-argon-700 cursor-pointer border-b-3 border-transparent px-1 pb-2 font-semibold text-slate-500 data-[state=active]:font-bold"
          >
            Reinvest
          </TabsTrigger>
        </TabsList>

        <p v-if="!snapshot && !props.notices && !submittedProjection && isLoading" class="py-3 text-slate-500">
          Loading withdrawal funds...
        </p>
        <div v-else-if="!snapshot && !props.notices && !submittedProjection" class="py-3">
          <p>Withdrawal details are unavailable{{ loadError ? `: ${loadError}` : '.' }}</p>
          <button type="button" class="text-argon-700 mt-2 cursor-pointer font-semibold" @click="emit('refresh')">
            Retry
          </button>
        </div>
        <div v-else>
          <p v-if="!snapshot && loadError" role="alert" class="text-argon-error mb-4">
            {{ loadError }}
            <button type="button" class="cursor-pointer font-semibold" @click="emit('refresh')">Retry</button>
          </p>
          <p
            v-else-if="action === 'withdraw' && earnings.commitmentSnapshot?.status === 'history-incomplete'"
            class="mb-4"
          >
            New withdrawal requests become available when your investment history import finishes. You can reinvest held
            funds now.
          </p>
          <p v-else-if="action === 'withdraw' && snapshot && !snapshot.currentTerms" class="mb-4">
            Your commitment has ended. Funds usable in the app can be sent now.
          </p>
          <label class="mb-1 block font-bold text-gray-500/80">
            Amount to {{ action === 'withdraw' ? 'Withdraw' : 'Reinvest' }}
          </label>
          <div class="flex">
            <div data-testid="WalletViewWithdrawals.amount" class="w-8/12">
              <InputToken v-model="amount" :min="0n" :max="formMaximum" class="rounded-r-none border-r-0" />
            </div>
            <div class="w-4/12">
              <InputMenu
                v-model="selectedAsset"
                :options="tokenOptions"
                dataTestid="WalletViewWithdrawals.token"
                class="rounded-l-none"
              />
            </div>
          </div>
          <SliderRoot
            v-model="sliderValue"
            class="relative mt-2 flex h-5 w-full touch-none items-center select-none"
            :min="0"
            :max="100"
            :disabled="formMaximum <= 0n"
            :step="0.01"
          >
            <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
              <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
            </SliderTrack>
            <!-- prettier-ignore -->
            <SliderThumb class="block h-6 w-6 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none" />
          </SliderRoot>
          <div class="mt-1 flex justify-between text-xs text-stone-400">
            <span>0 {{ tokenLabel }}</span>
            <span v-if="selectedAsset === 'Argon'">
              {{ action === 'withdraw' ? 'Up to ' : '' }}{{ microgonToArgonNm(formMaximum).format('0,0.[00]') }} ARGN
            </span>
            <span v-else>
              {{ action === 'withdraw' ? 'Up to ' : ''
              }}{{ micronotToArgonotNm(formMaximum).format('0,0.[00]') }} ARGNOT
            </span>
          </div>
          <div class="mt-5">
            <div class="mb-1 font-bold text-gray-500/80">
              <span v-if="hasNewTotals">After {{ action === 'withdraw' ? 'this request' : 'reinvesting' }}</span>
              <span v-else>Current balances</span>
            </div>
            <ul v-if="snapshot || submittedProjection?.frameId !== undefined">
              <li class="via-argon-100/20 flex items-center gap-2 border-t border-slate-400/50 py-2">
                <ArgonotIcon v-if="selectedAsset === 'Argonot'" class="h-6 w-6" />
                <ArgonIcon v-else class="h-6 w-6" />
                <div class="grow">
                  <span class="inline-flex items-baseline gap-1 font-mono whitespace-nowrap">
                    <span v-if="currentReady !== projectedReady" class="text-slate-400">
                      <template v-if="selectedAsset === 'Argon'">
                        {{ microgonToArgonNm(currentReady).format('0,0.[00]') }}
                      </template>
                      <template v-else>{{ micronotToArgonotNm(currentReady).format('0,0.[00]') }}</template>
                    </span>
                    <span v-if="currentReady !== projectedReady" class="text-slate-400">→</span>
                    <span :class="{ 'text-argon-700': currentReady !== projectedReady }">
                      <template v-if="selectedAsset === 'Argon'">
                        {{ microgonToArgonNm(projectedReady).format('0,0.[00]') }} ARGN
                      </template>
                      <template v-else>{{ micronotToArgonotNm(projectedReady).format('0,0.[00]') }} ARGNOT</template>
                    </span>
                  </span>
                  <span class="ml-1 whitespace-nowrap">· Withdrawable now</span>
                </div>
              </li>
              <li class="via-argon-100/20 flex items-center gap-2 border-y border-slate-400/50 py-2">
                <ArgonotIcon v-if="selectedAsset === 'Argonot'" class="h-6 w-6" />
                <ArgonIcon v-else class="h-6 w-6" />
                <div class="grow">
                  <span class="inline-flex items-baseline gap-1 font-mono whitespace-nowrap">
                    <span v-if="currentWaiting !== projectedWaiting" class="text-slate-400">
                      <template v-if="selectedAsset === 'Argon'">
                        {{ microgonToArgonNm(currentWaiting).format('0,0.[00]') }}
                      </template>
                      <template v-else>{{ micronotToArgonotNm(currentWaiting).format('0,0.[00]') }}</template>
                    </span>
                    <span v-if="currentWaiting !== projectedWaiting" class="text-slate-400">→</span>
                    <span :class="{ 'text-argon-700': currentWaiting !== projectedWaiting }">
                      <template v-if="selectedAsset === 'Argon'">
                        {{ microgonToArgonNm(projectedWaiting).format('0,0.[00]') }} ARGN
                      </template>
                      <template v-else>{{ micronotToArgonotNm(projectedWaiting).format('0,0.[00]') }} ARGNOT</template>
                    </span>
                  </span>
                  <span
                    v-if="projectedWaitingSchedule.length"
                    class="ml-1 inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    <span>· Withdrawable in {{ projectedLongestDays }} days</span>
                    <Tooltip :asChild="true" side="left">
                      <button
                        type="button"
                        aria-label="View release schedule"
                        class="flex cursor-help text-slate-500 hover:text-slate-700"
                      >
                        <InformationCircleIcon class="size-4" />
                      </button>
                      <template #content>
                        <div class="font-semibold">Release schedule</div>
                        <div
                          v-for="notice in projectedWaitingSchedule"
                          :key="notice.maturesAtFrame"
                          class="mt-1 flex justify-between gap-5 text-sm"
                        >
                          <span v-if="selectedAsset === 'Argon'" class="font-mono">
                            {{ microgonToArgonNm(notice.amount).format('0,0.[00]') }} ARGN
                          </span>
                          <span v-else class="font-mono">
                            {{ micronotToArgonotNm(notice.amount).format('0,0.[00]') }} ARGNOT
                          </span>
                          <span>
                            {{
                              Math.max(
                                0,
                                notice.maturesAtFrame - (snapshot?.frameId ?? submittedProjection?.frameId ?? 0),
                              )
                            }}
                            days
                          </span>
                        </div>
                      </template>
                    </Tooltip>
                  </span>
                  <span v-else class="ml-1 whitespace-nowrap">· No pending withdrawals</span>
                </div>
              </li>
            </ul>
            <ul v-else>
              <li class="via-argon-100/20 flex items-center gap-2 border-y border-slate-400/50 py-2">
                <ArgonotIcon v-if="selectedAsset === 'Argonot'" class="h-6 w-6" />
                <ArgonIcon v-else class="h-6 w-6" />
                <div class="grow">
                  <strong v-if="selectedAsset === 'Argon'">
                    {{ microgonToArgonNm(projectedHeld).format('0,0.[00]') }} ARGN
                  </strong>
                  <strong v-else>{{ micronotToArgonotNm(projectedHeld).format('0,0.[00]') }} ARGNOT</strong>
                  · Held for withdrawal
                </div>
              </li>
            </ul>
          </div>
          <div v-if="isBusy" class="mt-5">
            <ProgressBar :progress="progressPct" :hasError="!!progressError" :showLabel="false" class="h-4" />
            <p class="mt-2 text-slate-500">{{ progressLabel || 'Preparing transaction...' }}</p>
          </div>
          <button
            v-else
            type="button"
            :disabled="!canSubmit || isLoading"
            class="border-argon-700 bg-argon-600 mt-5 w-full cursor-pointer rounded-lg border px-5 py-1 text-base text-white disabled:cursor-default disabled:border-gray-400 disabled:bg-gray-300 disabled:text-gray-500"
            @click="submitAction"
          >
            {{ action === 'withdraw' ? 'Request Withdrawal' : 'Reinvest Funds' }} &raquo;
          </button>
        </div>
      </TabsRoot>
    </div>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import {
  bigIntMax,
  getPercent,
  percentOf,
  type AccountCommitmentReady,
  type AccountWithdrawalNotice,
} from '@argonprotocol/apps-core';
import { InformationCircleIcon } from '@heroicons/vue/24/outline';
import { getTransactionFailureMessage, type TransactionInfo } from '../../lib/TransactionInfo.ts';
import { ExtrinsicType } from '../../lib/db/TransactionsTable.ts';
import { getCommitWithdrawableFunds, getRequestWithdrawableFunds } from '../../stores/transactionOperations.ts';
import { getWalletKeys, useWallets } from '../../stores/wallets.ts';
import { useEarnings } from '../../stores/earnings.ts';
import { getTransactionTracker } from '../../stores/transactions.ts';
import { trackTransactionProgress } from '../../lib/TransactionProgress.ts';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack, TabsList, TabsRoot, TabsTrigger } from 'reka-ui';
import ArgonIcon from '../../assets/resources/argon.svg';
import ArgonotIcon from '../../assets/resources/argonot.svg';
import InputMenu, { type IOption } from '../../components/InputMenu.vue';
import InputToken from '../../components/InputToken.vue';
import ProgressBar from '../../components/ProgressBar.vue';
import Tooltip from '../../components/Tooltip.vue';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import WalletHeader from './WalletHeader.vue';
import basicEmitter from '../../emitters/basicEmitter.ts';

const props = defineProps<{
  isDragging: boolean;
  initialAsset: AccountWithdrawalNotice['asset'];
  notices?: readonly AccountWithdrawalNotice[] | null;
  noticesError?: string;
  transactions?: readonly TransactionInfo[];
}>();
const emit = defineEmits<{
  (event: 'dragStart', mouseEvent: MouseEvent): void;
  (event: 'back'): void;
  (event: 'close'): void;
  (event: 'refresh'): void;
}>();

const earnings = useEarnings();
const wallet = useWallets().argonWallets.defaultArgonWallet;
const snapshot = Vue.computed<AccountCommitmentReady | undefined>(() => {
  if (earnings.commitmentError) return;
  if (earnings.commitmentSnapshot?.status === 'ready') return earnings.commitmentSnapshot;
});
const isLoading = Vue.computed(
  () => earnings.isCommitmentLoading || (!snapshot.value && props.notices === undefined && !props.noticesError),
);
const loadError = Vue.computed(() => earnings.commitmentError || props.noticesError);

const { microgonToArgonNm, micronotToArgonotNm } = createNumeralHelpers(getCurrency());
const tokenOptions: IOption[] = [
  { name: 'ARGN', value: 'Argon' },
  { name: 'ARGNOT', value: 'Argonot' },
];
const selectedAsset = Vue.ref<AccountWithdrawalNotice['asset']>(props.initialAsset);
const action = Vue.ref<'withdraw' | 'reinvest'>('withdraw');
const amount = Vue.ref(0n);

const isSubmitting = Vue.ref(false);
const actionError = Vue.ref('');

const transactionInProgress = Vue.ref(false);
const progressPct = Vue.ref(0);
const progressLabel = Vue.ref('');
const progressError = Vue.ref('');

const completedAction = Vue.ref<'withdraw' | 'reinvest'>();
const submittedProjection = Vue.shallowRef<{
  notices: readonly Pick<AccountCommitmentReady['notices'][number], 'amount' | 'maturesAtFrame' | 'eligibleNow'>[];
  held: bigint;
  frameId?: number;
}>();

const dismissedAttemptId = Vue.ref<number>();
const latestAttempt = Vue.computed(
  () =>
    getTransactionTracker()
      .data.txInfos.filter(
        info =>
          info.tx.accountAddress === wallet.address &&
          (info.tx.extrinsicType === ExtrinsicType.AccountCommitmentRequestWithdrawable ||
            info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCommitWithdrawable),
      )
      .toSorted((left, right) => right.tx.id - left.tx.id)[0],
);
const transactionError = Vue.computed(() => {
  const info = latestAttempt.value;
  if (!info || info.tx.id === dismissedAttemptId.value) return '';
  return getTransactionFailureMessage(info) || info.postProcessingError?.message || '';
});
const isBusy = Vue.computed(
  () =>
    isSubmitting.value ||
    transactionInProgress.value ||
    (!!completedAction.value && !!submittedProjection.value && earnings.isCommitmentLoading),
);

const pendingTransaction = Vue.computed(() => props.transactions?.[0]);
const pendingAmount = Vue.computed(() => {
  const info = pendingTransaction.value;
  if (!info || info.tx.isFinalized) return 0n;
  return (info.tx.metadataJson as Pick<AccountWithdrawalNotice, 'asset' | 'amount'>).amount;
});

const tokenLabel = Vue.computed(() => (selectedAsset.value === 'Argon' ? 'ARGN' : 'ARGNOT'));
const heldAmount = Vue.computed(
  () =>
    snapshot.value?.held[selectedAsset.value].total ??
    props.notices
      ?.filter(notice => notice.asset === selectedAsset.value)
      .reduce((total, notice) => total + notice.amount, 0n) ??
    0n,
);
const unheldAmount = Vue.computed(() => {
  if (!snapshot.value) return 0n;
  const free = selectedAsset.value === 'Argon' ? wallet.data.availableMicrogons : wallet.data.availableMicronots;
  return free;
});
const formMaximum = Vue.computed(() => (action.value === 'withdraw' ? unheldAmount.value : heldAmount.value));
const projectedAmount = Vue.computed(() => (pendingTransaction.value ? pendingAmount.value : amount.value));
const hasNewTotals = Vue.computed(() => {
  if (submittedProjection.value) return true;
  if (pendingTransaction.value) return true;
  if (completedAction.value === action.value && amount.value === 0n) return true;
  if (amount.value <= 0n || amount.value > formMaximum.value) return false;
  return action.value === 'reinvest' || !!snapshot.value?.currentTerms;
});
const projectedNotices = Vue.computed(() => {
  if (submittedProjection.value) return submittedProjection.value.notices;
  const notices =
    snapshot.value?.notices
      .filter(notice => notice.asset === selectedAsset.value)
      .map(notice => ({
        amount: notice.amount,
        maturesAtFrame: notice.maturesAtFrame,
        eligibleNow: notice.eligibleNow,
      })) ?? [];
  if (!hasNewTotals.value || !snapshot.value || projectedAmount.value === 0n) return notices;

  if (action.value === 'withdraw') {
    const terms = snapshot.value.currentTerms;
    if (!terms) return notices;
    notices.push({
      amount: projectedAmount.value,
      maturesAtFrame: snapshot.value.frameId + terms.noticeFrames,
      eligibleNow: false,
    });
  } else {
    let remaining = projectedAmount.value;
    for (const notice of [...notices].sort((left, right) => right.maturesAtFrame - left.maturesAtFrame)) {
      const reinvested = remaining < notice.amount ? remaining : notice.amount;
      notice.amount -= reinvested;
      remaining -= reinvested;
      if (remaining === 0n) break;
    }
  }
  return notices.filter(notice => notice.amount > 0n);
});
const projectedReady = Vue.computed(() =>
  projectedNotices.value.filter(notice => notice.eligibleNow).reduce((total, notice) => total + notice.amount, 0n),
);
const projectedWaitingSchedule = Vue.computed(() => projectedNotices.value.filter(notice => !notice.eligibleNow));
const projectedWaiting = Vue.computed(() =>
  projectedWaitingSchedule.value.reduce((total, notice) => total + notice.amount, 0n),
);
const currentReady = Vue.computed(() => snapshot.value?.held[selectedAsset.value].eligible ?? projectedReady.value);
const currentWaiting = Vue.computed(() => {
  const held = snapshot.value?.held[selectedAsset.value];
  return held ? held.total - held.eligible : projectedWaiting.value;
});
const projectedLongestDays = Vue.computed(() =>
  Math.max(
    0,
    ...projectedWaitingSchedule.value.map(
      notice => notice.maturesAtFrame - (snapshot.value?.frameId ?? submittedProjection.value?.frameId ?? 0),
    ),
  ),
);
const projectedHeld = Vue.computed(() => {
  if (submittedProjection.value) return submittedProjection.value.held;
  if (hasNewTotals.value) {
    if (action.value === 'reinvest') return heldAmount.value - projectedAmount.value;
    return heldAmount.value + projectedAmount.value;
  }
  return heldAmount.value;
});
const sliderValue = Vue.computed<number[]>({
  get: () => [formMaximum.value > 0n ? getPercent(amount.value, formMaximum.value) : 0],
  set: ([percentage]) => {
    amount.value = percentOf(formMaximum.value, percentage ?? 0);
  },
});
const canSubmit = Vue.computed(
  () =>
    !submittedProjection.value &&
    amount.value > 0n &&
    amount.value <= formMaximum.value &&
    (action.value === 'reinvest' || !!snapshot.value?.currentTerms),
);

Vue.watch(
  [pendingTransaction, snapshot],
  ([info]) => {
    if (!info) return;
    const { asset } = info.tx.metadataJson as Pick<AccountWithdrawalNotice, 'asset' | 'amount'>;
    selectedAsset.value = asset;
    action.value =
      info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCommitWithdrawable ? 'reinvest' : 'withdraw';
    if (!submittedProjection.value && snapshot.value) {
      submittedProjection.value = {
        notices: projectedNotices.value,
        held: projectedHeld.value,
        frameId: snapshot.value.frameId,
      };
    }
  },
  { immediate: true },
);

Vue.watch(
  () => props.transactions,
  (transactions, previousTransactions, onCleanup) => {
    const failure = previousTransactions
      ?.map(info => info.postProcessingError?.message ?? getTransactionFailureMessage(info))
      .find(Boolean);
    if (failure) {
      actionError.value = failure;
      submittedProjection.value = undefined;
    }

    trackTransactionProgress({
      txInfos: [...(transactions ?? [])],
      isSubmitting: transactionInProgress,
      progressPct,
      progressLabel,
      error: progressError,
      onCleanup,
    });
    if (
      previousTransactions?.length &&
      !transactions?.length &&
      previousTransactions.every(
        info => info.isPostProcessed && !info.hasFailedPostProcessing && !info.getStatus().error,
      )
    ) {
      completedAction.value = action.value;
      progressPct.value = 100;
      progressLabel.value = 'Updating wallet...';
    }
  },
  { immediate: true },
);

async function submitAction(): Promise<void> {
  if (!canSubmit.value || isBusy.value || props.transactions?.length) return;

  isSubmitting.value = true;
  actionError.value = '';
  submittedProjection.value = {
    notices: projectedNotices.value,
    held: projectedHeld.value,
    frameId: snapshot.value?.frameId,
  };
  try {
    const txSigner = await getWalletKeys().getDefaultArgonSigner();
    const request = { txSigner, asset: selectedAsset.value, amount: amount.value };
    if (action.value === 'withdraw') {
      await getRequestWithdrawableFunds().submit(request);
    } else {
      await getCommitWithdrawableFunds().submit(request);
    }
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
    submittedProjection.value = undefined;
  } finally {
    isSubmitting.value = false;
  }
}

Vue.watch([selectedAsset, action], () => {
  if (isBusy.value) return;
  amount.value = 0n;
  completedAction.value = undefined;
  submittedProjection.value = undefined;
});

Vue.watch(amount, () => {
  if (!isBusy.value) submittedProjection.value = undefined;
});

Vue.watch([snapshot, () => earnings.isCommitmentLoading, completedAction], ([value]) => {
  if (!value || !completedAction.value || isBusy.value) return;
  amount.value = 0n;
  submittedProjection.value = undefined;
});

function dismissError(): void {
  actionError.value = '';
  progressError.value = '';
  dismissedAttemptId.value = latestAttempt.value?.tx.id;
}
</script>
