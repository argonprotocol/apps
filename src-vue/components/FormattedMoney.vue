<!-- prettier-ignore -->
<template>
  <span :title="exactAmount" class="whitespace-nowrap">{{ integer }}<span v-if="!isLoaded || fraction" :class="{ 'opacity-40': isLoaded && dimDecimals }">.{{ fraction }}</span><span v-if="showTokenUnit">{{ ` ${fixedCurrency ?? currency.key}` }}</span></span>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { getCurrency } from '../stores/currency.ts';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import type { ICurrencyKey } from '@argonprotocol/apps-core';
import { formatUnits } from 'viem';
import BigNumber from 'bignumber.js';

const props = withDefaults(
  defineProps<{
    isLoaded?: boolean;
    microgons?: bigint | null;
    micronots?: bigint | null;
    satoshis?: bigint | null;
    wei?: bigint | null;
    btc?: number | null;
    fixedCurrency?: `${UnitOfMeasurement}`;
    hideDecimalsAt?: number;
    symbol?: string;
    decimals?: number;
    dimDecimals?: boolean;
    trimDecimals?: boolean;
    showSign?: boolean;
    showTokenUnit?: boolean;
  }>(),
  {
    isLoaded: true,
    dimDecimals: false,
    trimDecimals: false,
    showSign: false,
    showTokenUnit: false,
  },
);

const currency = getCurrency();

const displayUnit = Vue.computed(() => UnitOfMeasurement[props.fixedCurrency ?? currency.key]);
const money = Vue.computed(() => {
  const unit = displayUnit.value;
  if (props.microgons != null) {
    if (unit === UnitOfMeasurement.ARGN) return BigNumber(formatUnits(props.microgons, 6));
    return BigNumber(currency.convertMicrogonTo(props.microgons, unit));
  }
  if (props.micronots != null) {
    if (unit === UnitOfMeasurement.ARGNOT) return BigNumber(formatUnits(props.micronots, 6));
    return BigNumber(currency.convertMicronotTo(props.micronots, unit));
  }
  if (props.satoshis != null) {
    if (unit === UnitOfMeasurement.BTC) return BigNumber(formatUnits(props.satoshis, 8));
    return BigNumber(currency.convertMicrogonTo(currency.convertSatToMicrogon(props.satoshis), unit));
  }
  if (props.wei != null) {
    if (unit === UnitOfMeasurement.ETH) return BigNumber(formatUnits(props.wei, 18));
    return BigNumber(
      currency.convertMicrogonTo(currency.convertEthToMicrogon(currency.convertWeiToEth(props.wei)), unit),
    );
  }
  if (props.btc != null) {
    if (unit === UnitOfMeasurement.BTC) return BigNumber(props.btc);
    return BigNumber(currency.convertMicrogonTo(currency.convertBtcToMicrogon(props.btc), unit));
  }
});

const formattedMoney = Vue.computed(() => {
  let symbol = currency.symbol;
  if (props.fixedCurrency !== undefined) {
    symbol = currency.recordsByKey[props.fixedCurrency as ICurrencyKey]?.symbol ?? '';
    if (props.fixedCurrency === UnitOfMeasurement.BTC) symbol = '₿';
  }
  symbol = props.symbol ?? (props.showTokenUnit ? '' : symbol);
  if (!props.isLoaded) return `${symbol}--.--`;
  if (!money.value) return '--';

  const unit = displayUnit.value;
  const magnitude = money.value.abs();
  let decimals = props.decimals ?? 2;
  let trimDecimals = props.trimDecimals;
  if (props.decimals === undefined) {
    if (unit === UnitOfMeasurement.BTC) {
      decimals = 8;
      trimDecimals = true;
    } else if (unit === UnitOfMeasurement.ETH && magnitude.gt(0) && magnitude.lt(1)) {
      const rounded = magnitude.precision(2, BigNumber.ROUND_HALF_UP);
      decimals = Math.min(18, 1 - (rounded.e ?? 0));
      trimDecimals = true;
    } else if (
      (unit === UnitOfMeasurement.ARGN || unit === UnitOfMeasurement.ARGNOT) &&
      magnitude.gt(0) &&
      magnitude.lt(0.01)
    ) {
      const rounded = magnitude.precision(2, BigNumber.ROUND_HALF_UP);
      decimals = Math.min(6, 1 - (rounded.e ?? 0));
      trimDecimals = true;
    } else if (magnitude.gte(props.hideDecimalsAt ?? 1_000)) {
      decimals = 0;
    }
  }
  if (decimals === 2 && !trimDecimals && !props.showSign && money.value.gt(0) && money.value.lt(0.01)) {
    return `<${symbol}0.01`;
  }

  let amount = money.value.toFormat(decimals, BigNumber.ROUND_HALF_CEIL);
  if (trimDecimals && amount.includes('.')) amount = amount.replace(/\.?0+$/, '');
  let sign = '';
  if (amount.startsWith('-')) {
    sign = '-';
    amount = amount.slice(1);
  } else if (props.showSign && money.value.gt(0)) {
    sign = '+';
  }
  return `${sign}${symbol}${amount}`;
});
const integer = Vue.computed(() => formattedMoney.value.split('.')[0]);
const fraction = Vue.computed(() => formattedMoney.value.split('.')[1]);
const exactAmount = Vue.computed(() => {
  if (!props.isLoaded || !money.value) return;
  const displayed = formattedMoney.value.replace(/[^\d.-]/g, '');
  if (!formattedMoney.value.startsWith('<') && money.value.eq(displayed)) return;
  return `${money.value.toFormat()} ${displayUnit.value}`;
});
</script>
