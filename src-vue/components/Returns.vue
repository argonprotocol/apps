<template>
  <span :title="returnTitle">
    <template v-if="percent !== undefined">
      <template v-if="percent !== 0 && Math.abs(percent) < 0.000001">
        {{ percent < 0 ? '>-0.000001' : '<0.000001' }}%
      </template>
      <template v-else-if="Math.abs(percent) < 0.01">{{ numeral(percent).format('0,0.[000000]') }}%</template>
      <template v-else>
        {{
          numeral(percent).formatIfElseCapped(
            Math.abs(percent) < hideDecimalsAt,
            decimalFormat ?? (Math.abs(percent) < 10 ? '0,0.[00]' : '0,0.[0]'),
            '0,0',
            9_999,
          )
        }}%
      </template>
    </template>
    <template v-else>--</template>
    <template v-if="showLabel">{{ ` ${selectedMetric}` }}</template>
  </span>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { getConfig } from '../stores/config.ts';
import numeral from '../lib/numeral.ts';
import type { IFinancialReturnSummary } from '../interfaces/IFinancialPosition.ts';
import type { IConfig } from '../interfaces/IConfig.ts';

const props = withDefaults(
  defineProps<{
    returns?: Pick<IFinancialReturnSummary, 'percent' | 'apr' | 'apy'>;
    showLabel?: boolean;
    metric?: IConfig['returnMetric'];
    hideDecimalsAt?: number;
    partial?: boolean;
    stale?: boolean;
    decimalFormat?: string;
  }>(),
  { showLabel: true, hideDecimalsAt: 100 },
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
