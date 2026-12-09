<template>
  <div>
    <label class="mb-1 block font-bold text-gray-500/80">Bitcoin Network Speed</label>
    <InputMenu v-model="selectedFeeRateKey" :options="feeRates" :dataTestid="dataTestid" :disabled="disabled" />
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import InputMenu from '../../../components/InputMenu.vue';
import BitcoinLocks from '../../../lib/BitcoinLocks.ts';
import { DEFAULT_BITCOIN_FEE_RATES, type IMempoolFeeRates } from '../../../lib/BitcoinMempool.ts';
import { getBitcoinLocks } from '../../../stores/bitcoin.ts';

const props = withDefaults(
  defineProps<{
    modelValue?: bigint;
    dataTestid?: string;
    disabled?: boolean;
  }>(),
  {
    dataTestid: 'BitcoinFeeRateInput',
    disabled: false,
  },
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: bigint): void;
}>();

const feeRatesByKey = Vue.ref(DEFAULT_BITCOIN_FEE_RATES);
const selectedFeeRateKey = Vue.ref(
  resolveSelectedKey(props.modelValue ?? DEFAULT_BITCOIN_FEE_RATES.medium.feeRate, feeRatesByKey.value),
);

const feeRates = Vue.computed(() => {
  return Object.entries(feeRatesByKey.value).map(([key, rate]) => ({
    name: `${key.charAt(0).toUpperCase() + key.slice(1)} = ~${rate.estimatedMinutes} min`,
    value: key,
    sats: rate.feeRate,
  }));
});

const selectedFeeRatePerSatVb = Vue.computed(() => {
  return feeRatesByKey.value[selectedFeeRateKey.value].feeRate;
});

Vue.watch(
  () => props.modelValue,
  modelValue => {
    if (typeof modelValue !== 'bigint') return;
    const nextKey = resolveSelectedKey(modelValue ?? DEFAULT_BITCOIN_FEE_RATES.medium.feeRate, feeRatesByKey.value);
    if (nextKey !== selectedFeeRateKey.value) {
      selectedFeeRateKey.value = nextKey;
    }
  },
);

Vue.watch(
  () => selectedFeeRatePerSatVb.value,
  value => {
    emit('update:modelValue', value);
  },
  { immediate: true },
);

Vue.onMounted(() => {
  void updateFeeRates();
});

async function updateFeeRates(): Promise<void> {
  try {
    const latestFeeRates = await BitcoinLocks.getFeeRates(getBitcoinLocks().bitcoinNetwork);
    feeRatesByKey.value = latestFeeRates;
  } catch (error) {
    console.warn('Failed to update Bitcoin fee rates, using defaults', error);
  }
}

function resolveSelectedKey(value: bigint, ratesByKey: IMempoolFeeRates): keyof IMempoolFeeRates {
  const match = Object.entries(ratesByKey).find(([, rate]) => rate.feeRate === value);
  return (match?.[0] as keyof IMempoolFeeRates) ?? 'medium';
}
</script>
