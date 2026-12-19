<template>
  <div :class="{ 'pt-4': !compact, 'max-h-[55vh] min-h-0 overflow-y-auto': compact }">
    <div v-if="!compact" class="mb-3 grid shrink-0 grid-cols-3 gap-3">
      <label class="text-xs text-slate-500">
        Asset
        <InputMenu v-model="token" ariaLabel="Asset filter" :options="tokenOptions" class="mt-1" />
      </label>
      <label class="text-xs text-slate-500">
        Activity
        <InputMenu v-model="category" ariaLabel="Activity filter" :options="categoryOptions" class="mt-1" />
      </label>
      <label class="text-xs text-slate-500">
        Status
        <InputMenu v-model="filter" ariaLabel="Status filter" :options="statusOptions" class="mt-1" />
      </label>
    </div>
    <div
      v-if="!compact && (token !== 'all' || category !== 'all' || filter !== 'all')"
      class="mb-3 flex shrink-0 justify-end text-xs"
    >
      <button type="button" class="text-argon-600 cursor-pointer hover:underline" @click="clearFilters">
        Clear filters
      </button>
    </div>
    <div
      v-if="history.error"
      role="status"
      class="mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
    >
      History could not be refreshed. {{ history.error }}
      <button type="button" class="ml-2 cursor-pointer underline" @click="history.retry()">Retry</button>
    </div>
    <div
      v-if="history.isLoading && !rows.length"
      class="flex min-h-56 items-center justify-center text-sm text-slate-500"
    >
      Loading transactions...
    </div>
    <div v-else-if="!rows.length" class="flex min-h-56 items-center justify-center text-sm text-slate-500">
      <template v-if="filter === 'pending'">No pending transactions.</template>
      <template v-else-if="filter === 'attention'">No transactions need attention.</template>
      <template v-else-if="token !== 'all' || category !== 'all'">No transactions match these filters.</template>
      <template v-else>Your wallet has no activity yet.</template>
    </div>
    <template v-else>
      <table class="w-full table-auto" :class="compact ? 'border-t border-slate-400/50 text-base' : 'mt-2 text-sm'">
        <thead
          v-if="!compact"
          class="text-argon-600 sticky top-0 z-10 border-b border-slate-200 bg-white font-bold tracking-wide uppercase"
        >
          <tr>
            <th class="px-3 py-3 text-left">Transaction</th>
            <th class="w-1/3 px-3 py-3 text-right">Amount</th>
            <th class="w-px px-3 py-3"><span class="sr-only">Expand transaction stacks</span></th>
          </tr>
        </thead>
        <tbody v-for="(group, index) in rows" :key="group.key">
          <TransactionDetailsPopover
            v-if="group.children.length > 1"
            :activity="group.rows[0].activity"
            :details="group.details"
            :stack="group.rows.length > 1 ? group : undefined"
            expandable
            :aria-label="`${expandedGroups.has(group.key) ? 'Collapse' : 'Expand'} ${group.children.length} transactions: ${group.details.title}`"
            :aria-expanded="expandedGroups.has(group.key)"
            class="hover:bg-argon-50 focus-visible:bg-argon-50 cursor-pointer outline-none"
            :class="{
              'bg-slate-50': expandedGroups.has(group.key) || group.depth > 0,
              'bg-argon-100/20': !expandedGroups.has(group.key) && group.depth === 0 && !compact && index % 2 === 0,
              'border-b border-white text-sm text-slate-600': group.depth > 0,
            }"
            @toggle="toggleGroup(group.key)"
          >
            <td
              class="px-3"
              :class="[
                compact || group.depth > 0 ? 'py-2' : 'py-3',
                { 'pl-6': group.depth === 1, 'pl-9': group.depth > 1 },
              ]"
            >
              <div class="flex min-w-0 items-center gap-2">
                <ArrowTurnDownRightIcon
                  v-if="group.depth > 0"
                  class="size-4 shrink-0 text-slate-400"
                  aria-hidden="true"
                />
                <span class="min-w-0" :class="{ 'line-clamp-1 wrap-anywhere': compact }">
                  <template v-if="group.details.category === 'mining'">Mining bids</template>
                  <template v-else>{{ group.details.title }}</template>
                </span>
                <span class="text-argon-700 ring-argon-200 inline-flex shrink-0 items-center gap-1 rounded-full bg-white px-2 py-0.5 font-sans text-xs tabular-nums ring-1">
                  <Square3Stack3DIcon class="size-3" aria-hidden="true" />
                  {{ group.children.length }}
                </span>
                <WalletActivityStatus
                  v-if="group.rows.length === 1 && group.rows[0].status"
                  :title="group.details.title"
                  :status="group.rows[0].status"
                  :progress="group.rows[0].progress?.progressPct"
                  :error="group.rows[0].progress?.error"
                  :detail="group.rows[0].progress?.detail || group.rows[0].progress?.stepLabel"
                />
              </div>
              <div class="mt-0.5 text-xs text-slate-500" :class="{ 'pl-6': group.depth > 0 }">
                {{ dateLabel(group.rows[0].activity) }}
              </div>
            </td>
            <td class="px-3 py-2 text-right whitespace-nowrap" :class="{ 'font-mono': !compact }">
              <TransactionAmounts
                :amounts="group.details.amounts"
                :ranges="group.amountRanges"
                :perSeat="group.details.category === 'mining'"
              />
            </td>
            <template #indicator>
              <ChevronDownIcon
                class="size-4 text-slate-400 transition-transform"
                :class="{ 'rotate-180': expandedGroups.has(group.key) }"
                aria-hidden="true"
              />
            </template>
          </TransactionDetailsPopover>
          <template v-if="group.children.length === 1">
            <TransactionDetailsPopover
              v-for="{ key, activity, details, progress, status, isTransactionStep } in group.rows"
              :key="key"
              :activity="activity"
              :details="details"
              :isTransactionStep="isTransactionStep"
              :miningResult="miningSeats.miningCohorts.find(cohort => cohort.id === details.miningFrameId)"
              :class="{
                'hover:bg-argon-50 focus-visible:bg-argon-50 data-[state=open]:bg-argon-50 border-b border-white bg-slate-50 text-sm text-slate-600':
                  group.depth > 0,
                'bg-argon-100/20 hover:bg-argon-100/60 focus-visible:bg-argon-100/60 data-[state=open]:bg-argon-100/60':
                  group.depth === 0 && !compact && index % 2 === 0,
                'hover:bg-argon-50 focus-visible:bg-argon-50 data-[state=open]:bg-argon-50':
                  group.depth === 0 && (compact || index % 2 !== 0),
              }"
            >
              <td
                class="px-3"
                :class="[
                  compact || group.depth > 0 ? 'py-2' : 'py-3',
                  { 'pl-6': group.depth === 1, 'pl-9': group.depth > 1 },
                ]"
              >
                <div class="flex min-w-0 items-center gap-2">
                  <ArrowTurnDownRightIcon
                    v-if="group.depth > 0"
                    class="size-4 shrink-0 text-slate-400"
                    aria-hidden="true"
                  />
                  <span :class="compact ? 'line-clamp-1 min-w-0 flex-1 wrap-anywhere' : ''">{{ details.title }}</span>
                  <WalletActivityStatus
                    v-if="status"
                    :title="details.title"
                    :status="status"
                    :progress="progress?.progressPct"
                    :error="progress?.error"
                    :detail="progress?.detail || progress?.stepLabel"
                  />
                </div>
                <div class="mt-0.5 block text-xs text-slate-500" :class="{ 'pl-6': group.depth > 0 }">
                  {{ dateLabel(activity) }}
                </div>
              </td>
              <td class="px-3 py-2 text-right whitespace-nowrap" :class="{ 'font-mono': !compact }">
                <TransactionAmounts
                  :amounts="details.amounts"
                  :ranges="details.amountRanges"
                  :perSeat="details.category === 'mining'"
                />
              </td>
            </TransactionDetailsPopover>
          </template>
        </tbody>
      </table>
      <button
        v-if="!compact && groupedRows.length > visibleCount"
        type="button"
        class="text-argon-600 w-full cursor-pointer py-4 text-sm hover:underline"
        @click="visibleCount += 50"
      >
        Show older transactions
      </button>
      <button
        v-if="compact"
        type="button"
        class="text-argon-600 w-full cursor-pointer py-3 text-right text-sm hover:underline"
        @click="basicEmitter.emit('openTransactionsOverlay')"
      >
        View all transactions →
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import relativeTime from 'dayjs/plugin/relativeTime';
import TransactionDetailsPopover from './TransactionDetailsPopover.vue';
import TransactionAmounts from './TransactionAmounts.vue';
import { useWalletActivity } from '../../stores/walletActivity.ts';
import { usePendingTransactions, type PendingTransaction } from '../../stores/pendingTransactions.ts';
import {
  decodeWalletActivity,
  getTransactionActivityDate,
  getTransactionActivityKey,
  groupConsecutiveTransactionRows,
  type ITransactionActivityRow,
  type TransactionActivity,
} from '../../lib/TransactionDetails.ts';
import { ArrowTurnDownRightIcon, ChevronDownIcon, Square3Stack3DIcon } from '@heroicons/vue/20/solid';
import { MoveToken } from '@argonprotocol/apps-core';
import WalletActivityStatus from './WalletActivityStatus.vue';
import InputMenu from '../../components/InputMenu.vue';
import { buildWalletActivity } from '../../lib/WalletActivity.ts';
import { getWalletKeys, useWallets } from '../../stores/wallets.ts';
import basicEmitter from '../../emitters/basicEmitter.ts';
import { getMyMiningSeats } from '../../stores/myMiningSeats.ts';

dayjs.extend(utc);
dayjs.extend(relativeTime);
const props = defineProps<{ compact?: boolean }>();
const history = useWalletActivity();
const pending = usePendingTransactions();
const miningSeats = getMyMiningSeats();
const walletKeys = getWalletKeys();
const wallets = useWallets();
const visibleCount = ref(50);
const expandedGroups = ref(new Set<string>());
const token = ref('all');
const category = ref('all');
const tokenOptions = [
  { name: 'All assets', value: 'all' },
  ...Object.values(MoveToken).map(value => ({ name: value, value })),
];
const categoryOptions = [
  { name: 'All activity', value: 'all' },
  { name: 'Earnings', value: 'earnings' },
  { name: 'Transfers', value: 'transfer' },
  { name: 'Purchases', value: 'purchase' },
  { name: 'Bitcoin liquidity', value: 'liquidity' },
];
const statusOptions = [
  { name: 'Any status', value: 'all' },
  { name: 'In progress', value: 'pending' },
  { name: 'Needs attention', value: 'attention' },
];
const filter = ref<'all' | 'pending' | 'attention'>('all');
const filteredActivities = computed(() => {
  const activities = history.entries.map(activity => readActivityRow(activity));
  return activities.filter(row => {
    if (token.value !== 'all' && !Object.hasOwn(row.details.amounts, token.value)) return false;
    if (category.value !== 'all' && row.details.category !== category.value) return false;
    return true;
  });
});
const filteredRows = computed(() => {
  if (filter.value === 'pending') return filteredActivities.value.filter(row => row.progress && !row.progress.error);
  if (filter.value === 'attention') return filteredActivities.value.filter(row => row.progress?.error);
  return filteredActivities.value;
});
const groupedRows = computed(() => groupConsecutiveTransactionRows(filteredRows.value, miningSeats.miningCohorts));
const rows = computed(() => {
  const limit = props.compact ? 5 : visibleCount.value;
  const visible: (ReturnType<typeof groupConsecutiveTransactionRows>[number] & {
    children: ITransactionActivityRow[];
    depth: number;
  })[] = [];
  for (const group of groupedRows.value.slice(0, Math.max(limit, pending.items.length))) appendGroup(group, 0);
  return visible;

  function appendGroup(
    group: ReturnType<typeof groupConsecutiveTransactionRows>[number],
    depth: number,
    parentKey?: string,
  ): void {
    const key = parentKey ? `${parentKey}/${group.key}` : group.key;
    let children = group.rows;
    if (group.rows.length === 1) {
      const activity = group.rows[0].activity;
      const transactions = 'activityType' in activity ? activity.transactions : undefined;
      if (transactions && transactions.length > 1) {
        children = transactions.flatMap(transaction =>
          buildWalletActivity({ transfers: [], transactions: [transaction] }).map(activity =>
            readActivityRow(activity, true),
          ),
        );
      }
    }
    visible.push({ ...group, key, children, depth });
    if (children.length < 2 || !expandedGroups.value.has(key)) return;
    for (const child of children)
      appendGroup(groupConsecutiveTransactionRows([child], miningSeats.miningCohorts)[0], depth + 1, key);
  }
});
watch([token, category, filter], () => {
  visibleCount.value = 50;
});

function readActivityRow(activity: TransactionActivity, isTransactionStep = false): ITransactionActivityRow {
  const accountAddresses = [...(wallets.argonWallets.ownedAddresses ?? [])];
  if ('walletAddress' in activity) accountAddresses.push(activity.walletAddress);
  const details = decodeWalletActivity(activity, walletKeys, accountAddresses);
  let progress: PendingTransaction['progress'] | undefined;
  if (!isTransactionStep) {
    if ('progress' in activity) progress = activity.progress;
    else if ('activityType' in activity) progress = history.progress(activity);

    if (
      'activityType' in activity &&
      details.status !== 'Failed' &&
      history.transactionInfo(activity)?.hasFailedPostProcessing &&
      history.needsAcknowledgement(activity)
    )
      details.status = 'Needs attention';
  }
  let status: ITransactionActivityRow['status'];
  if (details.status === 'Needs attention') status = 'attention';
  else if (progress) status = progress.error ? 'failed' : 'pending';
  else if (details.status === 'Failed' || details.status === 'Timed out') status = 'failed';
  else if (isTransactionStep && details.status !== 'Finalized') status = 'pending';

  const row: ITransactionActivityRow = {
    key: getTransactionActivityKey(activity),
    activity,
    details,
    progress,
    status,
  };
  if (isTransactionStep) row.isTransactionStep = true;
  return row;
}

function clearFilters(): void {
  token.value = 'all';
  category.value = 'all';
  filter.value = 'all';
}

function toggleGroup(key: string): void {
  if (expandedGroups.value.has(key)) expandedGroups.value.delete(key);
  else expandedGroups.value.add(key);
}

function dateLabel(activity: Parameters<typeof decodeWalletActivity>[0]): string {
  const date = getTransactionActivityDate(activity);
  if (!date) return '';
  return dayjs.utc(date).local().fromNow();
}
</script>
