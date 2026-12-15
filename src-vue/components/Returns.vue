<template>
  <span :title="returnTitle">
    <FormattedPercent :value="percent" :maximum="9_999" :decimals="decimals" :dimDecimals="dimDecimals" />
    <template v-if="showLabel">{{ ` ${selectedMetric}` }}</template>
  </span>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { getConfig } from '../stores/config.ts';
import FormattedPercent from './FormattedPercent.vue';
import type { IFinancialReturnSummary } from '../interfaces/IFinancialPosition.ts';
import type { IConfig } from '../interfaces/IConfig.ts';

const props = withDefaults(
  defineProps<{
    returns?: Pick<IFinancialReturnSummary, 'percent' | 'apr' | 'apy'>;
    showLabel?: boolean;
    metric?: IConfig['returnMetric'];
    decimals?: number;
    dimDecimals?: boolean;
    partial?: boolean;
    stale?: boolean;
  }>(),
  { showLabel: true, dimDecimals: false },
);

const config = getConfig();
const selectedMetric = Vue.computed(() => props.metric ?? config.returnMetric);
const percent = Vue.computed(() => {
  if (selectedMetric.value === 'APR') return props.returns?.apr;
  if (selectedMetric.value === 'APY') return props.returns?.apy;
  return props.returns?.percent;
});

const returnTitle = Vue.computed(() => {
  const value = percent.value;
  let title: string | undefined;
  if (value !== undefined && Number.isFinite(value) && value > 9_999) {
    if (value >= 1e21) title = `${value}%`;
    else title = `${value.toLocaleString('en-US', { maximumFractionDigits: 0 })}%`;
  }

  let historyNote: string | undefined;
  if (props.stale) historyNote = 'Showing the last complete return while history updates.';
  else if (props.partial) historyNote = 'Based on available return history.';

  if (!title) return historyNote;
  if (!historyNote) return title;
  return `${title}\n${historyNote}`;
});
</script>
