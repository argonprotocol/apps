<template>
  <OverlayBase
    title="Mining Capital Invested"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base [&>h2]:mx-0 [&>h2]:px-5 [&>h2]:pt-4"
    data-testid="MiningCapitalInvestedOverlay"
    @close="emit('close')"
  >
    <div class="flex min-h-140 flex-col pt-0.5 pb-5 text-slate-700">
      <p v-if="capital.loadError" role="alert" class="mx-5 my-3 text-sm text-slate-500">
        {{ capital.loadError }}
        <template v-if="capital.transfers">Showing the last available capital records.</template>
        <button type="button" class="text-argon-600 ml-1 cursor-pointer underline" @click="capital.refresh()">
          Try Again
        </button>
      </p>

      <p v-if="isLoading" role="status" class="sr-only">Loading mining capital history…</p>
      <template v-if="capital.transfers || isLoading">
        <p v-if="capital.transfers && capital.isRefreshing" role="status" class="mx-5 my-3 text-sm text-slate-500">
          Updating capital history. Showing the last available capital records.
        </p>

        <table
          class="w-full shrink-0 table-fixed border-separate border-spacing-0 bg-white text-sm"
          aria-label="Mining capital history"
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
            <tr v-for="transfer in paginatedTransfers" :key="transfer.id" class="h-11">
              <td class="border-b border-slate-200 py-2 pr-2 pl-5 whitespace-nowrap">
                <template v-if="transfer.blockTime">
                  {{ dayjs(transfer.blockTime).format('MMM D, YYYY [at] h:mm A') }}
                </template>
                <template v-else>Date unavailable</template>
              </td>
              <td class="border-b border-slate-200 px-2 py-2">
                <template v-if="transfer.amount > 0n">Deposit</template>
                <template v-else>Withdrawal</template>
              </td>
              <td class="border-b border-slate-200 px-2 py-2">
                <template v-if="transfer.currency === 'argon'">ARGN</template>
                <template v-else>ARGNOT</template>
              </td>
              <td class="border-b border-slate-200 py-2 pr-5 pl-2 text-right font-mono">
                <!-- prettier-ignore -->
                <template v-if="transfer.amount > -minimumDisplayAmounts[transfer.currency] && transfer.amount < minimumDisplayAmounts[transfer.currency]">
                  {{ transfer.amount < 0n ? '-0.01' : '+0.01' }}
                </template>
                <template v-else-if="transfer.currency === 'argon'">
                  <FormattedMoney showSign :microgons="transfer.amount" :fixedCurrency="UnitOfMeasurement.ARGN" />
                </template>
                <template v-else>
                  <FormattedMoney showSign :micronots="transfer.amount" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
                </template>
              </td>
            </tr>
            <tr v-if="!capital.transfers?.length">
              <td colspan="4" class="px-5 py-3 text-slate-500">No mining capital transfers recorded.</td>
            </tr>
          </tbody>
        </table>
        <nav
          v-if="isLoading || totalPages > 1"
          aria-label="Mining capital pagination"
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
      </template>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import dayjs from 'dayjs';
import { MICROGONS_PER_ARGON, MICRONOTS_PER_ARGONOT } from '@argonprotocol/apps-core';
import OverlayBase from '../OverlayBase.vue';
import TableLoadingRows from '../../components/TableLoadingRows.vue';
import { getCurrency } from '../../stores/currency.ts';
import { useMiningCapital } from '../../stores/miningCapital.ts';

const props = defineProps<{ isOpen: boolean }>();
const emit = defineEmits<{ (event: 'close'): void }>();

const capital = useMiningCapital();
const currency = getCurrency();

const isLoading = Vue.computed(() => !capital.transfers && (!capital.loadError || capital.isRefreshing));

const minimumDisplayAmounts = {
  argon: BigInt(MICROGONS_PER_ARGON) / 100n,
  argonot: BigInt(MICRONOTS_PER_ARGONOT) / 100n,
};

const pageSize = 10;
const currentPage = Vue.ref(1);
const totalPages = Vue.computed(() => Math.max(1, Math.ceil((capital.transfers?.length ?? 0) / pageSize)));
const paginatedTransfers = Vue.computed(
  () => capital.transfers?.slice((currentPage.value - 1) * pageSize, currentPage.value * pageSize) ?? [],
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
