<template>
  <div class="text-base text-slate-700">
    <h3 class="font-semibold">Base Rewards</h3>
    <div class="mt-2 flex items-baseline justify-between gap-4 tabular-nums">
      <span class="text-slate-500">
        <FormattedMoney symbol="" :microgons="projection.baseMicrogons" fixedCurrency="ARGN" />
        ARGN
      </span>
      <span class="font-medium whitespace-nowrap">
        <FormattedMoney :microgons="projection.baseMicrogons" fixedCurrency="ARGN" />
      </span>
    </div>
    <div class="mt-2 flex items-baseline justify-between gap-4 tabular-nums">
      <span class="text-slate-500">
        <FormattedMoney :micronots="projection.baseMicronots" fixedCurrency="ARGNOT" />
        ARGNOT
      </span>
      <span class="font-medium whitespace-nowrap">
        <FormattedMoney :microgons="projection.argonotValueMicrogons" fixedCurrency="ARGN" />
      </span>
    </div>
    <h3 class="mt-5 font-semibold">Minting From Growth In Circulation</h3>
    <div class="mt-2 flex items-baseline justify-between gap-4 tabular-nums">
      <span class="text-slate-500">
        <FormattedMoney symbol="" :microgons="projection.mintedMicrogons" fixedCurrency="ARGN" />
        ARGN
      </span>
      <span class="font-medium whitespace-nowrap">
        <FormattedMoney :microgons="projection.mintedMicrogons" fixedCurrency="ARGN" />
      </span>
    </div>
    <div class="mt-5 border-t border-slate-200 pt-4">
      <div class="flex items-baseline justify-between gap-4">
        <span class="text-slate-500">Current Argonot Price</span>
        <span class="font-medium whitespace-nowrap tabular-nums">
          <template v-if="currency.isLoaded">
            <FormattedMoney :microgons="currency.microgonsPer.ARGNOT" fixedCurrency="ARGN" />
          </template>
          <template v-else>--</template>
        </span>
      </div>
      <div class="mt-4 flex items-baseline justify-between gap-4 font-semibold">
        <h3>Estimated Rewards</h3>
        <span class="whitespace-nowrap tabular-nums" data-testid="MiningConfig.totalRevenue">
          <FormattedMoney :microgons="projection.totalMicrogons" fixedCurrency="ARGN" />
        </span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from './FormattedMoney.vue';
import type { BiddingCalculator } from '@argonprotocol/apps-core';
import { getCurrency } from '../stores/currency.ts';

defineProps<{ projection: BiddingCalculator['rewardProjection'] }>();

const currency = getCurrency();
</script>
