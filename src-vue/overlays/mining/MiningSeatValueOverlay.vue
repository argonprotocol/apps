<template>
  <OverlayBase
    :title="showReturns ? 'Estimated Return' : 'Estimated Value'"
    :isOpen="isOpen"
    class="w-11/12 max-w-xl text-base"
    data-testid="MiningSeatValueOverlay"
    @close="emit('close')"
  >
    <div class="px-6 py-5 text-slate-700">
      <MiningSeatRevenue v-if="projection" :projection="projection" />
      <p v-else>Current value is unavailable until the current mining estimates are ready.</p>
      <div v-if="showReturns" class="mt-5 border-t border-slate-200 pt-4">
        <dl>
          <div class="flex justify-between gap-4">
            <dt class="text-slate-500">Current Price</dt>
            <dd class="font-medium tabular-nums" data-testid="MiningSeatValueOverlay.currentPrice">
              <template v-if="currentPrice !== null">₳{{ microgonToArgonNm(currentPrice).format('0,0.00') }}</template>
              <template v-else>--</template>
            </dd>
          </div>
        </dl>
        <!-- prettier-ignore -->
        <dl class="mt-4 divide-y divide-slate-300 rounded-md border border-slate-300 sm:grid sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          <div class="flex items-baseline justify-between gap-4 px-3 py-3 sm:block sm:text-center">
            <dt class="text-slate-500">10-Day Return</dt>
            <dd class="font-semibold tabular-nums sm:mt-2">
              <Returns
                data-testid="MiningSeatValueOverlay.tenDayReturn"
                :returns="returns"
                metric="RTD"
                :showLabel="false"
              />
            </dd>
          </div>
          <div class="flex items-baseline justify-between gap-4 px-3 py-3 sm:block sm:text-center">
            <dt class="text-slate-500">APR</dt>
            <dd class="font-semibold tabular-nums sm:mt-2">
              <Returns data-testid="MiningSeatValueOverlay.apr" :returns="returns" metric="APR" :showLabel="false" />
            </dd>
          </div>
          <div class="flex items-baseline justify-between gap-4 px-3 py-3 sm:block sm:text-center">
            <dt class="text-slate-500">APY</dt>
            <dd class="font-semibold tabular-nums sm:mt-2">
              <Returns data-testid="MiningSeatValueOverlay.apy" :returns="returns" metric="APY" :showLabel="false" />
            </dd>
          </div>
        </dl>
        <p v-if="!returns" class="mt-2 text-slate-500">
          Expected return is unavailable until the current bid and mining estimates are ready.
        </p>
      </div>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import type { BiddingCalculator } from '@argonprotocol/apps-core';
import OverlayBase from '../OverlayBase.vue';
import MiningSeatRevenue from '../../components/MiningSeatRevenue.vue';
import Returns from '../../components/Returns.vue';
import type { IFinancialReturnSummary } from '../../interfaces/IFinancialPosition.ts';
import { getCurrency } from '../../stores/currency.ts';
import { createNumeralHelpers } from '../../lib/numeral.ts';

defineProps<{
  isOpen: boolean;
  projection?: BiddingCalculator['rewardProjection'];
  currentPrice: bigint | null;
  showReturns?: boolean;
  returns?: Pick<IFinancialReturnSummary, 'percent' | 'apr' | 'apy'>;
}>();
const emit = defineEmits<{ (event: 'close'): void }>();

const { microgonToArgonNm } = createNumeralHelpers(getCurrency());
</script>
