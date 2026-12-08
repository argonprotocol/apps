<template>
  <OverlayBase
    title="Vaulting Charts"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base [&>h2:not(.sr-only)]:pt-3"
    data-testid="VaultingReturnsOverlay"
    @close="emit('close')"
  >
    <template #title>
      <div class="flex min-w-0 grow flex-wrap items-center gap-6">
        <span class="shrink-0 pt-1">Vaulting Charts</span>
        <div
          role="group"
          aria-label="Vaulting chart views"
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
      <p v-if="view === 'accrued'" class="mb-4 text-sm text-slate-500">
        Total vault earnings in ARGN, excluding income attributed to bonds.
      </p>
      <p v-else-if="view === 'revenue'" class="mb-4 text-sm text-slate-500">
        Vault earnings per financial day in ARGN, excluding income attributed to bonds.
      </p>
      <p v-else class="mb-4 text-sm text-slate-500">
        Vault earnings per financial day as a percentage of that day's Argon securitization. Excludes income attributed
        to bonds. Each completed frame represents one financial day.
      </p>
      <div class="h-96">
        <VaultingRevenueChart v-bind="chart" :view="view" fitYAxis />
      </div>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import OverlayBase from './OverlayBase.vue';
import VaultingRevenueChart, { type VaultingChartView } from '../components/VaultingRevenueChart.vue';

defineProps<{
  isOpen: boolean;
  chart: InstanceType<typeof VaultingRevenueChart>['$props'];
}>();
const emit = defineEmits<{ close: [] }>();

const view = Vue.ref<VaultingChartView>('accrued');
</script>
