<template>
  <OverlayBase
    title="Mining Charts"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base [&>h2:not(.sr-only)]:pt-3"
    data-testid="MiningReturnsOverlay"
    @close="emit('close')"
  >
    <template #title>
      <div class="flex min-w-0 grow flex-wrap items-center gap-6">
        <span class="shrink-0 pt-1">Mining Charts</span>
        <div
          role="group"
          aria-label="Mining chart views"
          NotDraggable
          class="flex w-fit shrink-0 divide-x divide-slate-400/60 rounded-lg border border-slate-400/60 text-sm font-normal text-slate-500"
        >
          <button
            type="button"
            :aria-pressed="view === 'accrued'"
            class="aria-pressed:text-argon-600 cursor-pointer px-5 py-2 aria-pressed:font-bold"
            @click="view = 'accrued'"
          >
            Accrued Returns
          </button>
          <button
            type="button"
            :aria-pressed="view === 'seatCost'"
            class="aria-pressed:text-argon-600 cursor-pointer px-5 py-2 aria-pressed:font-bold"
            @click="view = 'seatCost'"
          >
            Daily Seat Cost
          </button>
          <button
            type="button"
            :aria-pressed="view === 'revenue'"
            class="aria-pressed:text-argon-600 cursor-pointer px-5 py-2 aria-pressed:font-bold"
            @click="view = 'revenue'"
          >
            Daily Revenue
          </button>
          <button
            type="button"
            :aria-pressed="view === 'returns'"
            class="aria-pressed:text-argon-600 cursor-pointer px-5 py-2 aria-pressed:font-bold"
            @click="view = 'returns'"
          >
            Daily Returns
          </button>
        </div>
      </div>
    </template>
    <div class="px-8 py-6 text-slate-700">
      <p v-if="hasHistoryError" role="alert" class="mb-4 text-sm text-slate-500">
        Mining earnings history could not be updated. Showing the available records.
        <button
          type="button"
          class="text-argon-600 ml-1 cursor-pointer underline"
          @click="basicEmitter.emit('openTroubleshootingOverlay', { screen: 'overview' })"
        >
          Troubleshoot
        </button>
      </p>
      <p v-else-if="chart.isHistoricalMetricsPending" role="status" class="mb-4 text-sm text-slate-500">
        Mining history is updating. Showing the available records.
      </p>
      <p v-if="hasUnavailableHistory && !hasHistoryError" role="status" class="mb-4 text-sm text-slate-500">
        Some earnings records are unavailable. Run the Missing Data Scanner under Troubleshooting to check for missing
        records.
      </p>

      <p v-if="view === 'accrued'" class="mb-4 text-sm text-slate-500">
        Total mining reward value in ARGN before bid costs and transaction fees.
      </p>
      <p v-else-if="view === 'seatCost'" class="mb-4 text-sm text-slate-500">
        Average full-term bid cost per active seat. Excludes transaction fees.
      </p>
      <p v-else-if="view === 'revenue'" class="mb-4 text-sm text-slate-500">
        Mining rewards per financial day, valued in ARGN before bid costs and transaction fees.
      </p>
      <p v-else class="mb-4 text-sm text-slate-500">
        Daily reward value less daily allocated bid costs, as a percentage of those costs. Excludes transaction fees.
      </p>
      <div class="h-96">
        <MiningRevenueChart v-bind="chart" :view="view" @inspectFrame="emit('inspectFrame', $event)" />
      </div>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import OverlayBase from '../OverlayBase.vue';
import MiningRevenueChart, { type MiningChartView } from '../../components/MiningRevenueChart.vue';
import basicEmitter from '../../emitters/basicEmitter.ts';

const props = defineProps<{
  isOpen: boolean;
  chart: InstanceType<typeof MiningRevenueChart>['$props'];
  hasHistoryError: boolean;
}>();
const emit = defineEmits<{ close: []; inspectFrame: [frameId: number | undefined] }>();

const view = Vue.ref<MiningChartView>('accrued');

const hasUnavailableHistory = Vue.computed(() =>
  props.chart.frames.some(
    frame =>
      frame.id < props.chart.latestFrameId &&
      frame.seatCountActive > 0 &&
      (!frame.isProcessed || frame.earningsToDateMicrogons === null),
  ),
);
</script>
