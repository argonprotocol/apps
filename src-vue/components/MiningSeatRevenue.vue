<template>
  <div class="text-base text-slate-700">
    <h3 class="font-semibold">Base Rewards</h3>
    <div class="mt-2 flex items-baseline justify-between gap-4 tabular-nums">
      <span class="text-slate-500">{{ microgonToArgonNm(projection.baseMicrogons).format('0,0.00') }} ARGN</span>
      <span class="font-medium whitespace-nowrap">
        ₳{{ microgonToArgonNm(projection.baseMicrogons).format('0,0.00') }}
      </span>
    </div>
    <div class="mt-2 flex items-baseline justify-between gap-4 tabular-nums">
      <span class="text-slate-500">{{ micronotToArgonotNm(projection.baseMicronots).format('0,0.00') }} ARGNOT</span>
      <span class="font-medium whitespace-nowrap">
        ₳{{ microgonToArgonNm(projection.argonotValueMicrogons).format('0,0.00') }}
      </span>
    </div>
    <h3 class="mt-5 font-semibold">Minting From Growth In Circulation</h3>
    <div class="mt-2 flex items-baseline justify-between gap-4 tabular-nums">
      <span class="text-slate-500">{{ microgonToArgonNm(projection.mintedMicrogons).format('0,0.00') }} ARGN</span>
      <span class="font-medium whitespace-nowrap">
        ₳{{ microgonToArgonNm(projection.mintedMicrogons).format('0,0.00') }}
      </span>
    </div>
    <div class="mt-5 border-t border-slate-200 pt-4">
      <div class="flex items-baseline justify-between gap-4">
        <span class="text-slate-500">Current Argonot Price</span>
        <span class="font-medium whitespace-nowrap tabular-nums">
          <template v-if="currency.isLoaded">
            ₳{{ microgonToArgonNm(currency.microgonsPer.ARGNOT).format('0,0.00') }}
          </template>
          <template v-else>--</template>
        </span>
      </div>
      <div class="mt-4 flex items-baseline justify-between gap-4 font-semibold">
        <h3>Estimated Rewards</h3>
        <span class="whitespace-nowrap tabular-nums" data-testid="MiningConfig.totalRevenue">
          ₳{{ microgonToArgonNm(projection.totalMicrogons).format('0,0.00') }}
        </span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { BiddingCalculator } from '@argonprotocol/apps-core';
import { getCurrency } from '../stores/currency.ts';
import { createNumeralHelpers } from '../lib/numeral.ts';

defineProps<{ projection: BiddingCalculator['rewardProjection'] }>();

const currency = getCurrency();
const { microgonToArgonNm, micronotToArgonotNm } = createNumeralHelpers(currency);
</script>
