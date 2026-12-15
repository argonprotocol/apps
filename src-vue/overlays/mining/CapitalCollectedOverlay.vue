<template>
  <OverlayBase
    title="Capital Collected"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base [&>h2]:mx-0 [&>h2]:px-5 [&>h2]:pt-4"
    data-testid="CapitalCollectedOverlay"
    @close="emit('close')"
  >
    <div class="flex min-h-140 flex-col pt-0.5 pb-5 text-slate-700">
      <p v-if="hasHistoryError" role="alert" class="mx-5 my-3 text-sm text-slate-500">
        Mining earnings history could not be updated. Showing the available records.
        <button
          type="button"
          class="text-argon-600 ml-1 cursor-pointer underline"
          @click="basicEmitter.emit('openTroubleshootingOverlay', { screen: 'overview' })"
        >
          Troubleshoot
        </button>
      </p>
      <p
        v-else-if="isHistoricalMetricsPending && completedFrames.length"
        role="status"
        class="mx-5 my-3 text-sm text-slate-500"
      >
        Mining history is updating. Showing the available records.
      </p>
      <p v-if="hasUnavailableHistory && !hasHistoryError" role="status" class="mx-5 my-3 text-sm text-slate-500">
        Some earnings records are unavailable. Run the Missing Data Scanner under Troubleshooting to check for missing
        records.
      </p>

      <p v-if="isLoading" role="status" class="sr-only">Loading mining earnings history…</p>
      <table
        v-if="completedFrames.length || isLoading"
        class="w-full shrink-0 border-separate border-spacing-0 bg-white text-sm"
        aria-label="Mining rewards by frame"
        :aria-busy="isLoading"
      >
        <thead class="sticky top-0 z-10 bg-white outline outline-white">
          <tr class="bg-argon-100/10 h-11 text-left font-bold text-slate-600">
            <th class="border-b border-slate-300 py-2 pr-2 pl-5">Date</th>
            <th class="border-b border-slate-300 px-2 py-2 text-right">Seats</th>
            <Tooltip
              as-child
              content="Seat bid costs for this financial day, spread across each seat’s ten-day term. Excludes transaction fees."
            >
              <th tabindex="0" class="cursor-help border-b border-slate-300 px-2 py-2 text-right">Relative Cost</th>
            </Tooltip>
            <Tooltip as-child content="Reward value is in ARGN before bid costs and transaction fees">
              <th tabindex="0" class="cursor-help border-b border-slate-300 px-2 py-2 text-right">Value Received</th>
            </Tooltip>
            <Tooltip
              as-child
              content="Ten Day Return projects this financial day's net return over ten financial days without compounding. Uses bid capital and fees, with bid costs spread across each seat’s ten-day term and transaction fees charged on its first day."
            >
              <th tabindex="0" class="cursor-help border-b border-slate-300 px-2 py-2 text-right">TDR</th>
            </Tooltip>
            <Tooltip
              as-child
              content="Positive daily returns are annualized assuming daily reinvestment. Losses show the actual daily percentage without compounding. Returns use bid capital and fees. Bid costs are spread across each seat’s ten-day term; transaction fees are charged on its first day."
            >
              <th tabindex="0" class="cursor-help border-b border-slate-300 py-2 pr-5 pl-2 text-right">APY</th>
            </Tooltip>
          </tr>
        </thead>
        <TableLoadingRows v-if="isLoading" :columns="6" />
        <tbody v-else>
          <tr v-for="frame in paginatedFrames" :key="frame.id" class="h-11">
            <td class="border-b border-slate-200 py-2 pr-2 pl-5 whitespace-nowrap">
              {{ dayjs(frame.firstTick * TICK_MILLIS).format('MMM D, YYYY [at] h:mm A') }}
            </td>
            <td class="border-b border-slate-200 px-2 py-2 text-right font-mono">
              {{ numeral(frame.seatCountActive).format('0,0') }}
            </td>
            <template v-if="frame.isProcessed">
              <!-- prettier-ignore -->
              <td class="border-b border-slate-200 px-2 py-2 text-right font-mono">
                <FormattedMoney :microgons="frame.seatCostTotalFramed" :fixedCurrency="UnitOfMeasurement.ARGN" />
              </td>
              <Tooltip as-child>
                <!-- prettier-ignore -->
                <td tabindex="0" class="cursor-help border-b border-slate-200 px-2 py-2 text-right font-mono">
                  <FormattedMoney :microgons="frame.microgonValueOfRewards" :fixedCurrency="UnitOfMeasurement.ARGN" />
                </td>
                <template #content>
                  <dl class="grid grid-cols-2 gap-x-6 gap-y-1 whitespace-nowrap">
                    <dt>ARGN</dt>
                    <dd class="text-right font-mono">
                      <FormattedMoney
                        :microgons="frame.microgonsMinedTotal + frame.microgonsMintedTotal"
                        :fixedCurrency="UnitOfMeasurement.ARGN"
                        :decimals="6"
                        :trimDecimals="true"
                      />
                    </dd>
                    <dt>ARGN Mined</dt>
                    <dd class="text-right font-mono">
                      <FormattedMoney
                        :microgons="frame.microgonsMinedTotal"
                        :fixedCurrency="UnitOfMeasurement.ARGN"
                        :decimals="6"
                        :trimDecimals="true"
                      />
                    </dd>
                    <dt>ARGN Minted</dt>
                    <dd class="text-right font-mono">
                      <FormattedMoney
                        :microgons="frame.microgonsMintedTotal"
                        :fixedCurrency="UnitOfMeasurement.ARGN"
                        :decimals="6"
                        :trimDecimals="true"
                      />
                    </dd>
                    <dt>ARGNOT</dt>
                    <dd class="text-right font-mono">
                      <FormattedMoney
                        :micronots="frame.micronotsMinedTotal"
                        :fixedCurrency="UnitOfMeasurement.ARGNOT"
                        :decimals="6"
                        :trimDecimals="true"
                      />
                    </dd>
                  </dl>
                </template>
              </Tooltip>
              <td class="border-b border-slate-200 px-2 py-2 text-right font-mono">
                <Returns :returns="{ percent: frame.returns?.percent }" metric="RTD" :showLabel="false" />
              </td>
              <td class="border-b border-slate-200 py-2 pr-5 pl-2 text-right font-mono">
                <Returns :returns="{ apy: frame.returns?.apy }" metric="APY" :showLabel="false" />
              </td>
            </template>
            <td v-else colspan="4" class="border-b border-slate-200 py-2 pr-5 pl-2 text-right text-slate-500">
              Unavailable
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="!hasHistoryError" class="px-5 py-8 text-center text-slate-500">No completed mining frames yet.</p>

      <nav
        v-if="isLoading || totalPages > 1"
        aria-label="Revenue pagination"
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
import FormattedMoney from '../../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import dayjs from 'dayjs';
import OverlayBase from '../OverlayBase.vue';
import TableLoadingRows from '../../components/TableLoadingRows.vue';
import Tooltip from '../../components/Tooltip.vue';
import Returns from '../../components/Returns.vue';
import type { IDashboardFrameStats } from '../../interfaces/IMiningSeatStats.ts';
import type { ICohortRecord } from '../../interfaces/db/ICohortRecord.ts';
import { calculateMiningFrameReturns } from '../../lib/financials/MyMiningSeats.ts';
import basicEmitter from '../../emitters/basicEmitter.ts';
import numeral from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { TICK_MILLIS } from '../../lib/Env.ts';

const props = defineProps<{
  isOpen: boolean;
  frames: IDashboardFrameStats[];
  cohorts: readonly ICohortRecord[];
  latestFrameId: number;
  isLoaded: boolean;
  isHistoricalMetricsPending: boolean;
  hasHistoryError: boolean;
}>();
const emit = defineEmits<{ close: [] }>();

const currency = getCurrency();

const completedFrames = Vue.computed(() =>
  props.frames
    .filter(frame => frame.id < props.latestFrameId && frame.seatCountActive > 0)
    .toSorted((left, right) => right.id - left.id)
    .map(frame => ({
      ...frame,
      returns: calculateMiningFrameReturns({
        frame,
        cohorts: props.cohorts,
        latestFrameId: props.latestFrameId,
        argonotRateMicrogons: frame.microgonToArgonot.at(-1) ?? 0n,
      }),
    })),
);
const hasUnavailableHistory = Vue.computed(() =>
  completedFrames.value.some(frame => !frame.isProcessed || frame.earningsToDateMicrogons === null),
);
const isLoading = Vue.computed(
  () =>
    !completedFrames.value.length && !props.hasHistoryError && (!props.isLoaded || props.isHistoricalMetricsPending),
);

const pageSize = 10;
const currentPage = Vue.ref(1);
const totalPages = Vue.computed(() => Math.max(1, Math.ceil(completedFrames.value.length / pageSize)));
const paginatedFrames = Vue.computed(() =>
  completedFrames.value.slice((currentPage.value - 1) * pageSize, currentPage.value * pageSize),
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
