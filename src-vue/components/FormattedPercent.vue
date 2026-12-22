<!-- prettier-ignore -->
<template>
  <span class="whitespace-nowrap">{{ integer }}<template v-if="fraction">.<span :class="{ 'opacity-40': dimDecimals }">{{ fraction }}</span></template><template v-if="value !== undefined">%</template></span>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import numeral from '../lib/numeral.ts';

const props = withDefaults(
  defineProps<{
    value?: number;
    decimals?: number;
    dimDecimals?: boolean;
    maximum?: number;
    showSign?: boolean;
  }>(),
  { dimDecimals: false, showSign: false },
);

const formatted = Vue.computed(() => {
  if (props.value === undefined) return '--';
  const number = numeral(props.value);
  const sign = props.showSign && props.value > 0 ? '+' : '';
  if (props.maximum !== undefined && props.value > props.maximum) {
    return `${sign}${number.formatCapped('0,0', props.maximum)}`;
  }

  let decimals = props.decimals;
  if (decimals === undefined) {
    decimals = 0;
    if (Math.abs(props.value) < 10) decimals = 2;
    else if (Math.abs(props.value) < 100) decimals = 1;
  }
  return `${sign}${number.formatPercent(decimals, true).slice(0, -1)}`;
});

const integer = Vue.computed(() => formatted.value.split('.')[0]);
const fraction = Vue.computed(() => formatted.value.split('.')[1]);
</script>
