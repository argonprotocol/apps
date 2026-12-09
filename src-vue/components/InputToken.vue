<template>
  <InputNumber
    v-bind="$attrs"
    format="number"
    :prefix="prefix"
    :suffix="suffix"
    :dragBy="dragBy"
    :dragByMin="dragByMin"
    :disabled="props.disabled"
    :min="min"
    :max="max"
    :minDecimals="props.minDecimals"
    :maxDecimals="props.maxDecimals"
    :options="props.options"
    :model-value="modelValue"
    @input="handleInput"
    @change="handleChange"
    @update:model-value="handleUpdate"
  >
    <template v-if="$slots.trailing" #trailing>
      <slot name="trailing" />
    </template>
  </InputNumber>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import BigNumber from 'bignumber.js';
import InputNumber from './InputNumber.vue';
import { bigNumberToBigInt, MICROGONS_PER_ARGON } from '@argonprotocol/apps-core';

const props = withDefaults(
  defineProps<{
    modelValue: bigint;
    max?: bigint;
    min?: bigint;
    options?: any[];
    dragBy?: bigint;
    dragByMin?: bigint;
    disabled?: boolean;
    minDecimals?: number;
    maxDecimals?: number;
    unitsPerToken?: bigint;
    prefix?: string;
    suffix?: string;
  }>(),
  {
    options: () => [],
    dragBy: () => 1n * BigInt(MICROGONS_PER_ARGON),
    dragByMin: () => BigInt(Math.floor(0.01 * MICROGONS_PER_ARGON)),
    disabled: false,
    minDecimals: 2,
    maxDecimals: 2,
    unitsPerToken: () => BigInt(MICROGONS_PER_ARGON),
    prefix: '',
    suffix: '',
  },
);

const emit = defineEmits<{
  (e: 'input', value: bigint): void;
  (e: 'change', value: bigint): void;
  (e: 'update:modelValue', value: bigint): void;
}>();

const prefix = Vue.computed(() => props.prefix);

const modelValue = Vue.computed(() => {
  return BigNumber(props.modelValue).dividedBy(props.unitsPerToken).toNumber();
});

const min = Vue.computed<number | undefined>(() => {
  if (props.min === undefined) return undefined;
  return BigNumber(props.min).dividedBy(props.unitsPerToken).toNumber();
});

const max = Vue.computed<number | undefined>(() => {
  if (props.max === undefined) return undefined;
  return BigNumber(props.max).dividedBy(props.unitsPerToken).toNumber();
});

const dragBy = Vue.computed<number | undefined>(() => {
  if (!props.dragBy) return undefined;
  return BigNumber(props.dragBy).dividedBy(props.unitsPerToken).toNumber();
});

const dragByMin = Vue.computed<number | undefined>(() => {
  if (!props.dragByMin) return undefined;
  return BigNumber(props.dragByMin).dividedBy(props.unitsPerToken).toNumber();
});

const handleUpdate = (value: number) => {
  const valueBn = BigNumber(value).multipliedBy(props.unitsPerToken);
  emit('update:modelValue', bigNumberToBigInt(valueBn));
};

const handleChange = (value: number) => {
  const valueBn = BigNumber(value).multipliedBy(props.unitsPerToken);
  emit('change', bigNumberToBigInt(valueBn));
};

const handleInput = (value: number) => {
  const valueBn = BigNumber(value).multipliedBy(props.unitsPerToken);
  emit('input', bigNumberToBigInt(valueBn));
};
</script>
