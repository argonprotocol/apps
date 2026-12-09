<template>
  <div class="flex flex-col gap-8 px-7 py-5 text-base text-gray-600 sm:px-9">
    <DialogDescription class="leading-relaxed">
      Each mining seat earns base rewards in argons and argonots. Growth in Argon circulation can add minting rewards,
      and the Argonot price can change. Adjust your assumptions to estimate the revenue per seat. Growth rates are
      annualized; estimates cover one ten-day mining term. Your minimum return stays fixed; the bot recalculates its
      maximum bid from these projections.
    </DialogDescription>
    <div class="grid grid-cols-1 items-start gap-8 md:grid-cols-2">
      <div class="flex flex-col gap-8">
        <section>
          <label class="mb-2 block" for="mining-circulation-growth">Pct Growth in Argon Circulation</label>
          <div class="relative">
            <InputNumber
              id="mining-circulation-growth"
              v-model="rules.argonCirculationGrowthPctMin"
              :min="0"
              :maxDecimals="2"
              :hideArrows="true"
              format="percent"
              class="w-full pr-32"
              data-testid="MiningConfig.circulationGrowth"
            />
            <!-- prettier-ignore -->
            <span class="pointer-events-none absolute inset-y-0 right-3 flex items-center font-mono text-sm text-gray-500">
              {{ microgonToArgonNm(projection.projectedCirculationMicrogons).format('0,0') }} ARGN
            </span>
          </div>
          <SliderRoot
            v-model="circulationSlider"
            :min="0"
            :max="100"
            :step="0.1"
            class="relative mt-2 flex h-5 w-full touch-none items-center select-none"
          >
            <SliderTrack class="relative h-1.5 grow rounded-full bg-gray-500/30">
              <SliderRange class="bg-argon-600/30 absolute h-full rounded-full" />
            </SliderTrack>
            <!-- prettier-ignore -->
            <SliderThumb aria-label="Annual Argon circulation growth" class="block h-6 w-6 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none" />
          </SliderRoot>
          <div class="flex justify-between text-sm text-gray-500">
            <span>0%</span>
            <span>+100%</span>
          </div>
          <p class="mt-1 text-xs text-gray-500">Projected total circulation at the end of the mining term.</p>
        </section>

        <section>
          <InputMenu
            v-model="argonotInputMode"
            :options="[
              { name: 'Pct Change in Argonot Price', value: 'percent' },
              { name: 'Projected Argonot Price at End of Mining Term', value: 'price', disabled: !hasArgonotPrice },
            ]"
            ariaLabel="Argonot price assumption"
            data-testid="MiningConfig.argonotInputMode"
            class="mb-2"
          />
          <div v-if="argonotInputMode === 'percent'" class="relative">
            <InputNumber
              v-model="rules.argonotPriceChangePctMin"
              :min="-100"
              :maxDecimals="2"
              :hideArrows="true"
              format="percent"
              class="w-full pr-32"
              data-testid="MiningConfig.argonotGrowth"
            />
            <span
              v-if="hasArgonotPrice"
              class="pointer-events-none absolute inset-y-0 right-3 flex items-center font-mono text-sm text-gray-500"
            >
              ₳{{ microgonToArgonNm(projection.projectedArgonotPriceMicrogons).format('0,0.[000000]') }}
            </span>
          </div>
          <InputMoney
            v-else
            v-model="projectedArgonotPrice"
            :min="0n"
            :maxDecimals="6"
            :hideArrows="true"
            symbol="₳"
            class="w-full"
            data-testid="MiningConfig.argonotPrice"
          />
          <SliderRoot
            v-model="argonotSlider"
            :min="-100"
            :max="100"
            :step="0.1"
            class="relative mt-2 flex h-5 w-full touch-none items-center select-none"
          >
            <SliderTrack class="relative h-1.5 grow rounded-full bg-gray-500/30">
              <SliderRange class="bg-argon-600/30 absolute h-full rounded-full" />
            </SliderTrack>
            <!-- prettier-ignore -->
            <SliderThumb aria-label="Annual Argonot price change" class="block h-6 w-6 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none" />
          </SliderRoot>
          <div class="flex justify-between text-sm text-gray-500">
            <span>-100%</span>
            <span>+100%</span>
          </div>
          <p v-if="priceInputError" role="alert" class="mt-1 text-sm text-red-700">{{ priceInputError }}</p>
          <p v-else-if="!hasArgonotPrice" class="mt-1 text-xs text-gray-500">A current Argonot price is unavailable.</p>
          <p v-else-if="argonotInputMode === 'price'" class="mt-1 text-xs text-gray-500">
            Price in ARGN; equivalent annual change {{ numeral(rules.argonotPriceChangePctMin).format('0,0.[00]') }}%.
          </p>
        </section>
      </div>

      <section
        class="rounded-md border border-amber-200/70 bg-gradient-to-b from-amber-50/70 to-transparent px-6 py-4"
        data-testid="MiningConfig.revenue"
      >
        <h3 class="mb-3 text-xl font-bold">Estimated Revenue Per Mining Seat</h3>
        <MiningSeatRevenue :projection="projection" />
      </section>
    </div>

    <section>
      <h3 class="mb-2 text-xl font-bold">Minimum 10-Day Return</h3>
      <p class="mb-5 leading-relaxed">
        Choose the minimum projected return your bot should accept over one ten-day mining term. Your bot uses this
        target and your growth assumptions to calculate its maximum bid, including estimated transaction fees and
        collateral price losses. Actual returns may differ.
      </p>
      <InputNumber
        v-model="rules.minimumTenDayReturnPct"
        :min="0"
        :maxDecimals="2"
        :hideArrows="true"
        format="percent"
        class="w-full"
        data-testid="MiningConfig.minimumTenDayReturn"
      />
      <div class="mt-3 flex flex-wrap justify-between gap-2 text-sm">
        <span data-testid="MiningConfig.maximumBid">
          Calculated maximum bid:
          <strong>₳{{ microgonToArgonNm(maximumBidAmount).format('0,0.[000000]') }}</strong>
        </span>
        <span data-testid="MiningConfig.selectedReturn">
          Estimated 10-day return at this bid:
          <Returns metric="RTD" :returns="{ percent: maximumBidReturn }" />
        </span>
      </div>
      <p v-if="!minimumReturnMet" class="mt-2 text-sm text-gray-500">
        Current projections cannot meet this minimum return, even with a free seat. Your bot will wait for better
        projections.
      </p>
    </section>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { DialogDescription, SliderRoot, SliderRange, SliderThumb, SliderTrack } from 'reka-ui';
import { type BiddingCalculator } from '@argonprotocol/apps-core';
import { getConfig } from '../stores/config.ts';
import { getCurrency } from '../stores/currency.ts';
import { getBiddingCalculator } from '../stores/mainchain.ts';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import InputNumber from './InputNumber.vue';
import InputMoney from './InputMoney.vue';
import InputMenu from './InputMenu.vue';
import MiningSeatRevenue from './MiningSeatRevenue.vue';
import Returns from './Returns.vue';

const isFormValid = defineModel<boolean>('isFormValid', { required: true });
const emit = defineEmits<{
  (e: 'update:data', calculator: BiddingCalculator): void;
}>();
const config = getConfig();
const calculator = getBiddingCalculator();
const { microgonToArgonNm } = createNumeralHelpers(getCurrency());
const rules = Vue.computed(() => config.biddingRules);

const projection = Vue.shallowRef(calculator.rewardProjection);
const currentArgonotPrice = Vue.ref(calculator.data.microgonExchangeRateTo.ARGNOT);
const argonotInputMode = Vue.ref('percent');
const priceInputError = Vue.ref<string>();
const circulationSlider = Vue.computed({
  get: () => [Math.min(100, Math.max(0, rules.value.argonCirculationGrowthPctMin))],
  set: (values: number[]) => {
    rules.value.argonCirculationGrowthPctMin = values[0];
  },
});
const argonotSlider = Vue.computed({
  get: () => [Math.min(100, Math.max(-100, rules.value.argonotPriceChangePctMin))],
  set: (values: number[]) => {
    priceInputError.value = undefined;
    rules.value.argonotPriceChangePctMin = values[0];
  },
});
const hasArgonotPrice = Vue.computed(() => currentArgonotPrice.value > 0n);
const projectedArgonotPrice = Vue.computed({
  get: () => projection.value.projectedArgonotPriceMicrogons,
  set: (value: bigint) => {
    const annualChange = calculator.annualArgonotPriceChange(value);
    if (annualChange === undefined) {
      priceInputError.value =
        'This price cannot be represented accurately by an annual rate. Enter another price or use percentage mode.';
      return;
    }
    priceInputError.value = undefined;
    rules.value.argonotPriceChangePctMin = annualChange;
  },
});
Vue.watch(argonotInputMode, () => {
  priceInputError.value = undefined;
});

Vue.watch(priceInputError, error => {
  isFormValid.value = !error;
});

const maximumBidAmount = Vue.ref(0n);
const maximumBidReturn = Vue.ref(0);
const minimumReturnMet = Vue.ref(false);

function updateProjection() {
  calculator.updateBiddingRules(rules.value);
  calculator.calculateBidAmounts();
  projection.value = calculator.rewardProjection;
  currentArgonotPrice.value = calculator.data.microgonExchangeRateTo.ARGNOT;
  maximumBidAmount.value = calculator.maximumBidAmount;
  maximumBidReturn.value = calculator.calculateTenDayYield();
  minimumReturnMet.value = calculator.meetsMinimumTenDayReturn();
  emit('update:data', calculator);
}
Vue.watch(rules, updateProjection, { deep: true, immediate: true });
let onLoadSub: { unsubscribe: () => void } | undefined;
Vue.onMounted(() => {
  onLoadSub = calculator.onLoad(updateProjection);
});
Vue.onUnmounted(() => {
  onLoadSub?.unsubscribe();
});
</script>
