<template>
  <span>{{ integer }}</span>
  <span v-if="!isLoaded || fraction" :class="{ 'opacity-40': isLoaded && dimDecimals }">.{{ fraction }}</span>
  <span v-if="showTokenUnit">{{ ` ${fixedCurrency ?? currency.key}` }}</span>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { getCurrency } from '../stores/currency.ts';
import numeral, { createNumeralHelpers, type Numeral } from '../lib/numeral.ts';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import type { ICurrencyKey } from '@argonprotocol/apps-core';
import { formatUnits } from 'viem';

const props = withDefaults(
  defineProps<{
    isLoaded?: boolean;
    microgons?: bigint | null;
    micronots?: bigint | null;
    satoshis?: bigint | null;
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

const { microgonToNm, micronotToNm, satToNm } = createNumeralHelpers(currency);

const formattedMoney = Vue.computed(() => {
  let symbol = currency.symbol;
  if (props.fixedCurrency !== undefined) {
    symbol = currency.recordsByKey[props.fixedCurrency as ICurrencyKey]?.symbol ?? '';
    if (props.fixedCurrency === UnitOfMeasurement.BTC) symbol = '₿';
  }
  symbol = props.symbol ?? (props.showTokenUnit ? '' : symbol);
  if (!props.isLoaded) return `${symbol}--.--`;

  const displayUnit = UnitOfMeasurement[props.fixedCurrency ?? currency.key];
  let nativeAmount: bigint | null | undefined;
  if (displayUnit === UnitOfMeasurement.ARGN) nativeAmount = props.microgons;
  else if (displayUnit === UnitOfMeasurement.ARGNOT) nativeAmount = props.micronots;
  if (props.decimals === 6 && nativeAmount != null) {
    const magnitude = nativeAmount < 0n ? -nativeAmount : nativeAmount;
    const [whole, fraction = ''] = formatUnits(magnitude, 6).split('.');
    let sign = '';
    if (nativeAmount < 0n) sign = '-';
    else if (props.showSign) sign = '+';

    const decimals = props.trimDecimals ? fraction : fraction.padEnd(6, '0');
    return `${symbol}${sign}${BigInt(whole).toLocaleString('en-US')}${decimals ? `.${decimals}` : ''}`;
  }

  let money: Numeral;
  if (props.microgons != null) {
    money = microgonToNm(props.microgons, displayUnit);
  } else if (props.micronots != null) {
    money = micronotToNm(props.micronots, displayUnit);
  } else if (props.satoshis != null) {
    if (displayUnit === UnitOfMeasurement.BTC) money = numeral(currency.convertSatToBtc(props.satoshis));
    else money = satToNm(props.satoshis, displayUnit);
  } else if (props.btc != null) {
    if (displayUnit === UnitOfMeasurement.BTC) money = numeral(props.btc);
    else money = microgonToNm(currency.convertBtcToMicrogon(props.btc), displayUnit);
  } else {
    return '--';
  }

  let decimals = props.decimals ?? 2;
  if (props.decimals === undefined && displayUnit === UnitOfMeasurement.BTC) decimals = 8;
  const hideDecimalsAt = props.hideDecimalsAt ?? 1_000;
  if (
    props.decimals === undefined &&
    displayUnit !== UnitOfMeasurement.BTC &&
    Math.abs(money.value() ?? 0) >= hideDecimalsAt
  ) {
    decimals = 0;
  }
  if (decimals === 2 && !props.trimDecimals && !props.showSign) return money.formatCurrency(symbol);

  let format = props.showSign ? '+0,0' : '0,0';
  if (decimals > 0) {
    const digits = '0'.repeat(decimals);
    format += props.trimDecimals ? `.[${digits}]` : `.${digits}`;
  }
  return `${symbol}${money.format(format)}`;
});
const integer = Vue.computed(() => formattedMoney.value.split('.')[0]);
const fraction = Vue.computed(() => formattedMoney.value.split('.')[1]);
</script>
