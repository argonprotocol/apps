<template>
  <section class="mt-5 border-t border-slate-300 pt-4 text-sm">
    <div class="flex items-center justify-between gap-3">
      <h3 v-if="isPreview" class="font-semibold text-slate-700">Exit Schedule After Change</h3>
      <h3 v-else class="font-semibold text-slate-700">Exit Schedule</h3>
      <div v-if="!isPreview" class="inline-flex items-center gap-1 text-slate-500">
        1 Year Withdrawal Notice
        <Tooltip as-child side="top">
          <button type="button" class="inline-flex cursor-help" aria-label="Withdrawal notice details">
            <InformationCircleIcon class="size-3.5" />
          </button>
          <template #content>
            <template v-if="asset === 'ARGN'">
              Withdrawals require a one year exit notice. Available funds can return immediately; funds committed to
              vault operations or Bitcoin collateral remain held until eligible for release.
            </template>
            <template v-else>
              Withdrawals require a one year exit notice. ARGNOT that is neither committed to rewards nor encumbered by
              minting can return immediately.
            </template>
          </template>
        </Tooltip>
      </div>
    </div>
    <p v-if="!withdrawals.size" class="mt-3 text-slate-500">
      <template v-if="isPreview">No scheduled withdrawals after this change.</template>
      <template v-else>No withdrawals requested.</template>
    </p>
    <div
      v-for="[height, amount] in withdrawals"
      :key="height"
      class="flex items-center justify-between border-b border-slate-200 py-2.5 last:border-b-0"
    >
      <span v-if="asset === 'ARGN'">
        <FormattedMoney symbol="" :microgons="amount" :fixedCurrency="UnitOfMeasurement.ARGN" />
        ARGN
      </span>
      <span v-else>
        <FormattedMoney :micronots="amount" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
        ARGNOT
      </span>
      <span class="text-slate-500">
        <template v-if="height <= bitcoinLocks.data.oracleBitcoinBlockHeight">Awaiting Release</template>
        <template v-else>
          Eligible
          {{
            new Date(
              Date.now() + (height - bitcoinLocks.data.oracleBitcoinBlockHeight) * BITCOIN_BLOCK_MILLIS,
            ).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
          }}
        </template>
      </span>
    </div>
  </section>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import { InformationCircleIcon } from '@heroicons/vue/24/outline';
import Tooltip from '../components/Tooltip.vue';
import { BITCOIN_BLOCK_MILLIS } from '../lib/Env.ts';

import { getBitcoinLocks } from '../stores/bitcoin.ts';

defineProps<{
  asset: 'ARGN' | 'ARGNOT';
  withdrawals: ReadonlyMap<number, bigint>;
  isPreview?: boolean;
}>();

const bitcoinLocks = getBitcoinLocks();
</script>
