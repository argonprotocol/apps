<template>
  <TooltipProvider :disableHoverableContent="true" :delayDuration="0">
    <TooltipRoot>
      <TooltipTrigger asChild>
        <slot />
      </TooltipTrigger>
      <TooltipPortal>
        <TooltipContent
          :side="`bottom`"
          :sideOffset="-5"
          :align="props.align ?? 'center'"
          :alignOffset="alignOffset ?? 0"
          :avoidCollisions="true"
          :collisionPadding="30"
          :style="floatingZIndex"
          class="text-md data-[state=delayed-open]:data-[side=top]:animate-slideDownAndFade data-[state=delayed-open]:data-[side=right]:animate-slideLeftAndFade data-[state=delayed-open]:data-[side=left]:animate-slideRightAndFade data-[state=delayed-open]:data-[side=bottom]:animate-slideUpAndFade pointer-events-none w-[800px] rounded-lg border border-gray-800/20 bg-white px-5 pt-4 pb-2 text-left leading-5.5 text-gray-600 shadow-xl will-change-[transform,opacity]"
        >
          <p>
            These estimates assume you pay your Maximum Bid of {{ currency.symbol
            }}{{ microgonToMoneyNm(maximumBidAmount).format('0,0.00') }} per seat. The auction may settle at a lower
            price, which would improve your return.
          </p>

          <p>
            Regardless of price, each seat in today's auction is guaranteed to earn an average of
            {{ microgonToArgonNm(calculatorData.microgonsToMineThisSeat).format('0,0.00') }} argons and
            {{ micronotToArgonotNm(calculatorData.micronotsToMineThisSeat).format('0,0.00') }} argonots, which currently
            has a market value of {{ currency.symbol
            }}{{
              microgonToMoneyNm(calculatorData.microgonsToMineThisSeat + calculatorData.micronotsToMineThisSeat).format(
                '0,0.00',
              )
            }}. This provides the safety of a profit minimum.
          </p>

          <p>
            Another impact on profits is the future growth of the argon ecosystem. You can update your expected growth
            rates in your config to test various scenarios. Your estimates currently use annual growth of
            {{ numeral(rules.argonCirculationGrowthPctMin).formatIfElse('0', '0', '+0.[0]') }}% in Argon circulation and
            {{ numeral(rules.argonotPriceChangePctMin).formatIfElse('0', '0', '+0.[0]') }}% in Argonot price.
          </p>

          <table class="relative z-50 mt-2 h-full w-full table-fixed whitespace-nowrap">
            <tbody>
              <tr class="text-argon-600 h-1/3">
                <td class="w-5/12"></td>
                <td class="text-argon-800/40 w-5/12 pl-5 text-right font-sans font-light">Expected Growth</td>
              </tr>
              <tr class="text-argon-600 h-1/3 font-mono font-bold">
                <td
                  class="text-argon-800/40 border-t border-dashed border-slate-300 pr-10 pl-2 text-left font-sans font-light"
                >
                  Maximum Bid ({{ currency.symbol }}{{ microgonToMoneyNm(maximumBidAmount).format('0,0.00') }})
                </td>
                <td class="border-t border-dashed border-slate-300 text-right">
                  <Returns metric="APY" :returns="{ apy: maximumBidAPY }" :showLabel="false" />
                </td>
              </tr>
            </tbody>
          </table>

          <TooltipArrow :width="24" :height="12" class="fill-white stroke-gray-400/50 shadow-2xl" />
        </TooltipContent>
      </TooltipPortal>
    </TooltipRoot>
  </TooltipProvider>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import Returns from '../../components/Returns.vue';
import { getConfig } from '../../stores/config.ts';
import { getCurrency } from '../../stores/currency.ts';
import numeral, { createNumeralHelpers } from '../../lib/numeral.ts';
import { TooltipArrow, TooltipContent, TooltipPortal, TooltipProvider, TooltipRoot, TooltipTrigger } from 'reka-ui';
import { IBiddingRules } from '@argonprotocol/apps-core';
import { getBiddingCalculator, getBiddingCalculatorData } from '../../stores/mainchain.ts';
import { useFloatingZIndex } from '../helpers/OverlayZIndex.ts';

const props = defineProps<{
  align?: 'start' | 'end' | 'center';
  alignOffset?: number;
}>();

const calculator = getBiddingCalculator();
const calculatorData = getBiddingCalculatorData();

const config = getConfig();
const currency = getCurrency();
const { microgonToMoneyNm, microgonToArgonNm, micronotToArgonotNm } = createNumeralHelpers(currency);
const floatingZIndex = useFloatingZIndex();

const rules = Vue.computed(() => config.biddingRules as IBiddingRules);

const maximumBidAPY = Vue.ref(0);

const maximumBidAmount = Vue.ref(0n);

function updateAPYs() {
  calculator.updateBiddingRules(rules.value);
  calculator.calculateBidAmounts();

  maximumBidAmount.value = calculator.maximumBidAmount;

  maximumBidAPY.value = calculator.maximumBidAPY;
}

Vue.onMounted(() => {
  calculator.load().then(() => {
    updateAPYs();
  });
});
Vue.watch(
  rules,
  () => {
    updateAPYs();
  },
  { deep: true },
);
</script>

<style scoped>
@reference "../../main.css";

table td {
  @apply py-2;
}

p {
  @apply mb-4;
}
</style>
