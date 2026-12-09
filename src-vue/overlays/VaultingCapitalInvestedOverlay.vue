<template>
  <OverlayBase
    title="Vaulting Capital Invested"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base [&>h2]:mx-0 [&>h2]:px-5 [&>h2]:pt-4"
    data-testid="VaultingCapitalInvestedOverlay"
    @close="emit('close')"
  >
    <div class="flex min-h-140 flex-col pt-0.5 pb-5 text-slate-700">
      <p v-if="vaultingGroup.state === 'stale'" role="status" class="mx-5 my-3 text-sm text-slate-500">
        Capital history is temporarily out of date. Showing the last available records.
      </p>
      <p
        v-if="position && !capitalHistory?.hasCompleteCapitalHistory"
        role="status"
        class="mx-5 my-3 text-sm text-slate-500"
      >
        Capital history is incomplete. Recorded transfers may not include every deposit or withdrawal.
      </p>

      <p v-if="isLoading" role="status" class="sr-only">Loading capital history…</p>
      <table
        v-if="position || isLoading"
        class="w-full shrink-0 table-fixed border-separate border-spacing-0 bg-white text-sm"
        aria-label="Argon securitization history"
        :aria-busy="isLoading"
      >
        <thead class="sticky top-0 z-10 bg-white outline outline-white">
          <tr class="bg-argon-100/10 h-11 text-left font-bold text-slate-600">
            <th class="w-1/3 border-b border-slate-300 py-2 pr-2 pl-5">Date</th>
            <th class="w-1/6 border-b border-slate-300 px-2 py-2">Type</th>
            <th class="w-1/6 border-b border-slate-300 px-2 py-2">Asset</th>
            <th class="border-b border-slate-300 py-2 pr-5 pl-2 text-right">Amount</th>
          </tr>
        </thead>
        <TableLoadingRows v-if="isLoading" :columns="4" />
        <tbody v-else>
          <tr v-for="transfer in paginatedTransfers" :key="transfer.record.id" class="h-11">
            <td class="border-b border-slate-200 py-2 pr-2 pl-5 whitespace-nowrap">
              <template v-if="transfer.record.blockTime">
                {{ dayjs(transfer.record.blockTime).format('MMM D, YYYY [at] h:mm A') }}
              </template>
              <template v-else>Date unavailable</template>
            </td>
            <td class="border-b border-slate-200 px-2 py-2">
              <template v-if="transfer.amount < 0n">Withdrawal</template>
              <template v-else>Deposit</template>
            </td>
            <td class="border-b border-slate-200 px-2 py-2">ARGN</td>
            <td class="border-b border-slate-200 py-2 pr-5 pl-2 text-right font-mono">
              {{ microgonToArgonNm(transfer.amount).format('+0,0.00') }}
            </td>
          </tr>
          <tr v-if="!transfers.length">
            <td colspan="4" class="px-5 py-3 text-slate-500">No securitization transfers recorded.</td>
          </tr>
        </tbody>
      </table>
      <p v-else role="status" class="px-5 py-8 text-center text-slate-500">
        Capital history is unavailable. Run the Missing Data Scanner under Troubleshooting to check for missing records.
      </p>

      <nav
        v-if="isLoading || totalPages > 1"
        aria-label="Vaulting capital pagination"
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
import { VaultFinancials } from '../lib/financials/MyVault.ts';
import OverlayBase from './OverlayBase.vue';
import TableLoadingRows from '../components/TableLoadingRows.vue';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMyVault } from '../stores/vaults.ts';
import { useFinancials } from '../stores/financials.ts';
import type { IVaultFinancialPosition } from '../interfaces/IFinancialPosition.ts';

const props = defineProps<{ isOpen: boolean }>();
const emit = defineEmits<{ (event: 'close'): void }>();

const myVault = getMyVault();
const currency = getCurrency();
const financials = useFinancials();
const { microgonToArgonNm } = createNumeralHelpers(currency);

const vaultingGroup = Vue.computed(() => financials.financialPositionAggregate.groupSummaries.vaulting);
const position = Vue.computed(() =>
  vaultingGroup.value.positions.find(
    (entry): entry is IVaultFinancialPosition => entry.kind === 'vault' && entry.vaultId === myVault.vaultId,
  ),
);
const isLoading = Vue.computed(() => !position.value && vaultingGroup.value.state === 'loading');
const capitalHistory = Vue.computed(() =>
  position.value ? VaultFinancials.getCapitalHistory(position.value) : undefined,
);
const transfers = Vue.computed(() => capitalHistory.value?.transfers ?? []);

const pageSize = 10;
const currentPage = Vue.ref(1);
const totalPages = Vue.computed(() => Math.max(1, Math.ceil(transfers.value.length / pageSize)));
const paginatedTransfers = Vue.computed(() =>
  transfers.value.slice((currentPage.value - 1) * pageSize, currentPage.value * pageSize),
);

Vue.watch(totalPages, pageCount => {
  currentPage.value = Math.min(currentPage.value, pageCount);
});
Vue.watch(
  () => props.isOpen,
  isOpen => {
    if (isOpen) currentPage.value = 1;
  },
);
</script>
