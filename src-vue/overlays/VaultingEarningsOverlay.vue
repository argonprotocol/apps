<template>
  <OverlayBase
    title="Capital Collected"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base [&>h2]:mx-0 [&>h2]:px-5 [&>h2]:pt-4"
    data-testid="VaultingEarningsOverlay"
    @close="emit('close')"
  >
    <div class="flex min-h-140 flex-col pt-0.5 pb-5 text-slate-700">
      <p v-if="vaultingGroup.state === 'stale'" role="status" class="mx-5 my-3 text-sm text-slate-500">
        Earnings history is temporarily out of date. Showing the last available records.
      </p>
      <p v-if="hasUnavailableHistory" role="status" class="mx-5 my-3 text-sm text-slate-500">
        Some earnings or collection records are unavailable. Run the Missing Data Scanner under Troubleshooting to check
        for missing records.
      </p>

      <p v-if="isLoading" role="status" class="sr-only">Loading earnings history…</p>
      <table
        v-if="position?.frameEarnings || isLoading"
        class="w-full shrink-0 border-separate border-spacing-0 bg-white text-sm"
        aria-label="Vault earnings by frame"
        :aria-busy="isLoading"
      >
        <thead class="sticky top-0 z-10 bg-white outline outline-white">
          <tr class="bg-argon-100/10 h-11 text-left font-bold text-slate-600">
            <th class="border-b border-slate-300 py-2 pr-2 pl-5">Date</th>
            <Tooltip as-child content="Vault earnings in ARGN, excluding income attributed to your bonds.">
              <th tabindex="0" class="cursor-help border-b border-slate-300 px-2 py-2 text-right">Value Received</th>
            </Tooltip>
            <th class="border-b border-slate-300 px-2 py-2 text-right">APY</th>
            <Tooltip
              as-child
              content="Waiting and Missed indicate that some or all of a day's earnings were not collected."
            >
              <th tabindex="0" class="cursor-help border-b border-slate-300 py-2 pr-5 pl-2 text-right">Status</th>
            </Tooltip>
          </tr>
        </thead>
        <TableLoadingRows v-if="isLoading" :columns="4" />
        <tbody v-else>
          <tr v-for="frame in paginatedFrameEarnings" :key="frame.frameId" class="h-11">
            <td class="border-b border-slate-200 py-2 pr-2 pl-5 whitespace-nowrap">
              <template v-if="frame.date">{{ dayjs(frame.date).format('MMM D, YYYY [at] h:mm A') }}</template>
              <template v-else>Date unavailable</template>
            </td>
            <td class="border-b border-slate-200 px-2 py-2 text-right font-mono">
              <template v-if="frame.earningsMicrogons !== undefined">
                {{ currency.recordsByKey.ARGN.symbol }}{{ microgonToArgonNm(frame.earningsMicrogons).format('0,0.00') }}
              </template>
              <template v-else>Unavailable</template>
            </td>
            <td class="border-b border-slate-200 px-2 py-2 text-right font-mono">
              <Returns :returns="{ apy: frame.apy }" metric="APY" :showLabel="false" />
            </td>
            <td class="border-b border-slate-200 py-2 pr-5 pl-2 text-right">
              <span v-if="frame.collectionStatus === 'waiting'" class="text-amber-700">Waiting</span>
              <span v-else-if="frame.collectionStatus === 'missed'" class="text-red-700">Missed</span>
              <span v-else-if="frame.collectionStatus === 'collected'">Collected</span>
              <span v-else-if="frame.collectionStatus === 'none'" class="text-slate-500">No earnings</span>
              <span v-else class="text-slate-500">Unavailable</span>
            </td>
          </tr>
          <tr v-if="!position?.frameEarnings?.length">
            <td colspan="4" class="px-5 py-8 text-center text-slate-500">No completed frames yet.</td>
          </tr>
        </tbody>
      </table>
      <p v-else role="status" class="px-5 py-8 text-center text-slate-500">
        Earnings history is unavailable. Run the Missing Data Scanner under Troubleshooting to check for missing
        records.
      </p>

      <nav
        v-if="isLoading || totalPages > 1"
        aria-label="Earnings pagination"
        class="mt-auto flex items-center justify-between px-5 pt-5 text-sm"
      >
        <button
          type="button"
          :disabled="isLoading || currentPage === 1"
          class="cursor-pointer rounded border border-slate-300 px-3 py-1 text-slate-700 hover:bg-slate-50 disabled:cursor-default disabled:opacity-50"
          @click="currentPage--"
        >
          Previous
        </button>
        <span v-if="isLoading" class="text-slate-400">Page {{ currentPage }} of —</span>
        <span v-else aria-live="polite">Page {{ currentPage }} of {{ totalPages }}</span>
        <button
          type="button"
          :disabled="isLoading || currentPage === totalPages"
          class="cursor-pointer rounded border border-slate-300 px-3 py-1 text-slate-700 hover:bg-slate-50 disabled:cursor-default disabled:opacity-50"
          @click="currentPage++"
        >
          Next
        </button>
      </nav>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import OverlayBase from './OverlayBase.vue';
import TableLoadingRows from '../components/TableLoadingRows.vue';
import Tooltip from '../components/Tooltip.vue';
import Returns from '../components/Returns.vue';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMyVault } from '../stores/vaults.ts';
import { useFinancials } from '../stores/financials.ts';
import type { IVaultFinancialPosition } from '../interfaces/IFinancialPosition.ts';

const props = defineProps<{ isOpen: boolean }>();
const emit = defineEmits<{ (event: 'close'): void }>();

const myVault = getMyVault();
const financials = useFinancials();
const currency = getCurrency();
const { microgonToArgonNm } = createNumeralHelpers(currency);

const vaultingGroup = Vue.computed(() => financials.financialPositionAggregate.groupSummaries.vaulting);
const position = Vue.computed(() =>
  vaultingGroup.value.positions.find(
    (entry): entry is IVaultFinancialPosition => entry.kind === 'vault' && entry.vaultId === myVault.vaultId,
  ),
);
const isLoading = Vue.computed(() => !position.value?.frameEarnings && vaultingGroup.value.state === 'loading');
const hasUnavailableHistory = Vue.computed(() =>
  position.value?.frameEarnings?.some(frame => frame.collectionStatus === 'unavailable' || !frame.date),
);

const pageSize = 10;
const currentPage = Vue.ref(1);
const totalPages = Vue.computed(() => Math.max(1, Math.ceil((position.value?.frameEarnings?.length ?? 0) / pageSize)));
const paginatedFrameEarnings = Vue.computed(() =>
  position.value?.frameEarnings?.slice((currentPage.value - 1) * pageSize, currentPage.value * pageSize),
);

Vue.watch(totalPages, pageCount => {
  currentPage.value = Math.min(currentPage.value, pageCount);
});
Vue.watch(
  () => props.isOpen,
  isOpen => {
    if (isOpen) {
      currentPage.value = 1;
    }
  },
);
</script>
