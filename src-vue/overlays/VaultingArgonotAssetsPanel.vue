<template>
  <div class="text-slate-700">
    <div
      v-if="overflowMicrogons > 0n"
      role="status"
      aria-label="Argonots capacity"
      class="bg-argon-600 mb-1 flex items-center gap-3 px-3 py-2 text-sm text-white"
    >
      <AlertIcon class="size-6 shrink-0" aria-hidden="true" />
      <!-- prettier-ignore -->
      <p class="grow">
        OVERFILLED by
        <FormattedMoney :microgons="overflowMicrogons" />. Maximize your earnings by adding securitization.
      </p>
      <button
        type="button"
        class="bg-argon-button shrink-0 cursor-pointer rounded-md px-4 py-1.5 font-semibold text-white"
        @click="basicEmitter.emit('openVaultingArgonCapitalOverlay')"
      >
        Add Securitization
      </button>
    </div>
    <div class="h-64">
      <div
        v-if="breakdown.argonotStakeMicrogons === undefined"
        class="flex h-full items-center justify-center border-2 border-dashed border-slate-400/50 text-slate-500"
      >
        Argonot value unavailable
      </div>
      <TreemapChart
        v-else-if="mapTotalMicrogons > 0n"
        :total="mapTotalMicrogons"
        :items="[
          {
            id: 'argonots',
            label: 'Argonots',
            amount: breakdown.argonotStakeMicrogons,
            displayValue: microgonToMoneyNm(breakdown.argonotStakeMicrogons).formatCurrency(currency.symbol, 1_000),
          },
        ]"
        remainderLabel="Unused Argonot Space"
        :remainderDisplayValue="microgonToMoneyNm(remainingMicrogons).formatCurrency(currency.symbol, 1_000)"
        remainderClickable
        layout="vertical"
        theme="argon"
        @remainderClick="basicEmitter.emit('openVaultingArgonotCapitalOverlay')"
      />
      <div
        v-else
        class="flex h-full items-center justify-center border-2 border-dashed border-slate-400/50 text-slate-500"
      >
        No Argonot Space Available
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import * as Vue from 'vue';
import { bigIntMax } from '@argonprotocol/apps-core';
import TreemapChart from '../components/TreemapChart.vue';
import AlertIcon from '../assets/alert.svg?component';
import basicEmitter from '../emitters/basicEmitter.ts';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { getCurrency } from '../stores/currency.ts';
import { useVaultingAssetBreakdown } from '../stores/vaultingAssetBreakdown.ts';

const currency = getCurrency();
const { microgonToMoneyNm } = createNumeralHelpers(currency);
const breakdown = useVaultingAssetBreakdown();

const capacityMicrogons = Vue.computed(() => breakdown.securityMicrogons * 2n);
const remainingMicrogons = Vue.computed(() =>
  bigIntMax(0n, capacityMicrogons.value - (breakdown.argonotStakeMicrogons ?? 0n)),
);
const overflowMicrogons = Vue.computed(() =>
  bigIntMax(0n, (breakdown.argonotStakeMicrogons ?? 0n) - capacityMicrogons.value),
);
const mapTotalMicrogons = Vue.computed(() => bigIntMax(capacityMicrogons.value, breakdown.argonotStakeMicrogons ?? 0n));
</script>
