<!-- prettier-ignore -->
<template>
  {{ integer }}<template v-if="!isLoaded || decimals">.<span :class="[isLoaded ? 'opacity-40' : '']">{{ decimals }}</span></template>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { getCurrency } from '../stores/currency.ts';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';

const props = withDefaults(
  defineProps<{
    isLoaded?: boolean;
    unitOfMeasurement?: UnitOfMeasurement;
    hideDecimalsWhenMoreThan?: number;
    hideDecimalsAt?: number;
    symbol?: string;
    value: bigint;
  }>(),
  {
    isLoaded: true,
  },
);

const currency = getCurrency();

const { microgonToMoneyNm, satToMoneyNm } = createNumeralHelpers(currency);

const formattedMoney = Vue.computed(() => {
  if (!props.isLoaded) return `${props.symbol ?? ''}--.--`;

  const isSats = props.unitOfMeasurement === UnitOfMeasurement.Satoshi;
  const money = isSats ? satToMoneyNm(props.value) : microgonToMoneyNm(props.value);
  let showDecimals = !props.hideDecimalsWhenMoreThan || props.value <= props.hideDecimalsWhenMoreThan;
  if (props.hideDecimalsAt !== undefined) {
    showDecimals = Math.abs(money.value() ?? 0) < props.hideDecimalsAt;
  } else if (!showDecimals) {
    money.set(Math.floor(money.value() ?? 0));
  }

  if (props.symbol !== undefined) return money.formatCurrency(props.symbol, showDecimals ? Infinity : 0);
  return money.format(showDecimals ? '0,0.00' : '0,0');
});
const integer = Vue.computed(() => formattedMoney.value.split('.')[0]);
const decimals = Vue.computed(() => formattedMoney.value.split('.')[1]);
</script>
