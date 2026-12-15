<template>
  <article class="border-t border-slate-200 py-3 first:border-t-0">
    <div class="flex items-start gap-x-5">
      <div class="min-w-0 grow">
        <div v-if="entry.kind === 'closed'" class="flex items-baseline gap-x-2">
          <strong v-if="entry.repaymentAmount !== undefined" class="text-slate-700">
            <FormattedMoney
              :microgons="entry.repaymentAmount"
              :fixedCurrency="UnitOfMeasurement.ARGN"
              :decimals="6"
              :trimDecimals="true"
            />
            repaid
          </strong>
          <strong v-else class="text-slate-500">Repayment unavailable</strong>
          <span class="text-sm text-slate-400">
            {{ entry.blockTime ? dayjs(entry.blockTime).format('MMM D, YYYY') : `Block ${entry.blockNumber}` }}
          </span>
        </div>
        <div v-else class="flex items-baseline gap-x-2">
          <strong v-if="liquidityState?.liabilityAfter !== undefined" class="text-slate-700">
            <FormattedMoney :microgons="liquidityState.liabilityAfter" :fixedCurrency="UnitOfMeasurement.ARGN" />
          </strong>
          <strong v-else class="text-slate-500">Amount unavailable</strong>
          <span v-if="liquidityChangePercent !== undefined" class="text-sm text-slate-400">
            <template v-if="entry.kind === 'paydown'">
              (
              <FormattedPercent :value="liquidityChangePercent" />
              )
            </template>
            <template v-else>
              ({{ liquidityChangePercent > 0 ? '+' : '' }}
              <FormattedPercent :value="liquidityChangePercent" />
              )
            </template>
          </span>
          <span class="text-sm text-slate-400">
            {{ entry.blockTime ? dayjs(entry.blockTime).format('MMM D, YYYY') : `Block ${entry.blockNumber}` }}
          </span>
        </div>
        <div
          v-if="entry.kind !== 'closed' && entry.kind !== 'paydown' && entry.affectedFissionCount < totalFissionCount"
          class="mt-0.5 text-sm text-slate-500"
        >
          {{ entry.affectedFissionCount }} of {{ totalFissionCount }} locked Bitcoin allocations
        </div>
      </div>

      <div v-if="entry.kind === 'closed'" class="text-right text-sm font-normal text-slate-500">
        <template v-if="entry.transactionFee !== undefined">
          <FormattedMoney :microgons="entry.transactionFee" :decimals="6" :trimDecimals="true" />
          fees
        </template>
        <template v-else>Fees unavailable</template>
      </div>
      <HoverCardRoot
        v-else
        :open="props.detailsMode === 'hover' ? undefined : false"
        :openDelay="150"
        :closeDelay="150"
      >
        <HoverCardTrigger as-child>
          <button
            class="cursor-pointer text-right text-sm focus:outline-none"
            :aria-expanded="props.detailsMode === 'inline' ? inlineDetailsOpen : undefined"
            @click="props.detailsMode === 'inline' && (inlineDetailsOpen = !inlineDetailsOpen)"
          >
            <div class="flex justify-end gap-x-2 font-semibold">
              <span v-if="entry.kind === 'paydown'" class="text-argon-700">
                <template v-if="entry.paydown.repaymentState?.liquidityRepaid !== undefined">
                  −
                  <FormattedMoney
                    :microgons="entry.paydown.repaymentState.liquidityRepaid"
                    :fixedCurrency="UnitOfMeasurement.ARGN"
                  />
                  paydown
                </template>
                <template v-else>Paydown unavailable</template>
              </span>
              <template v-else>
                <span v-if="entry.kind !== 'created' && entry.liquidityUnlocked">
                  <span class="text-argon-700">
                    +
                    <FormattedMoney :microgons="entry.liquidityUnlocked" :fixedCurrency="UnitOfMeasurement.ARGN" />
                    unlocked
                  </span>
                </span>
                <span v-if="entry.pocketed">
                  <span class="text-argon-700">
                    <FormattedMoney :microgons="entry.pocketed" :fixedCurrency="UnitOfMeasurement.ARGN" />
                    pocketed
                  </span>
                </span>
                <span
                  v-if="entry.kind !== 'created' && (entry.liquidityUnlocked || entry.pocketed)"
                  class="text-slate-400"
                >
                  &middot;
                </span>
                <span class="font-normal text-slate-500">
                  <template v-if="entry.actionFees !== undefined">
                    <FormattedMoney :microgons="entry.actionFees" />
                    fees
                  </template>
                  <template v-else>Fees unavailable</template>
                </span>
              </template>
              <ChevronDownIcon
                v-if="props.detailsMode === 'inline'"
                class="size-4 self-center text-slate-400 transition-transform"
                :class="inlineDetailsOpen ? 'rotate-180' : ''"
              />
            </div>
          </button>
        </HoverCardTrigger>
        <HoverCardPortal>
          <HoverCardContent
            side="top"
            align="end"
            :sideOffset="8"
            :collisionPadding="24"
            :style="zIndex === undefined ? undefined : { zIndex }"
            class="w-96 rounded-md border border-gray-800/20 bg-white px-5 py-4 text-left text-sm text-slate-600 shadow-xl"
          >
            <BitcoinLiquidHistoryDetails :entry="entry" showHeading />
            <HoverCardArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
          </HoverCardContent>
        </HoverCardPortal>
      </HoverCardRoot>
    </div>

    <div
      v-if="entry.kind !== 'closed' && props.detailsMode === 'inline' && inlineDetailsOpen"
      class="border-argon-600/25 mt-3 border-l-2 bg-slate-50 px-4 py-3 text-sm text-slate-600"
    >
      <BitcoinLiquidHistoryDetails :entry="entry" inline />
    </div>

    <p v-if="entry.kind === 'closed'" class="mt-1 text-sm text-slate-500">
      <template v-if="entry.totalCloseCost !== undefined">
        Total close cost was
        <FormattedMoney :microgons="entry.totalCloseCost" :decimals="6" :trimDecimals="true" />
        , including transaction fees.
      </template>
      <template v-else>This Liquid closed; its total close cost is unavailable.</template>
    </p>
    <p v-else-if="entry.kind === 'paydown'" class="mt-1 text-sm text-slate-500">
      <template v-if="entry.paydown.buy.liquidRepaymentEvent">Stabilizer Buy paid down this Liquid.</template>
      <template v-else>Pending Stabilizer Buy paydown.</template>
      <button
        v-if="entry.paydown.buy.admissionFrame !== undefined"
        type="button"
        class="text-argon-600 ml-1 cursor-pointer hover:underline"
        @click="emit('viewPaydown', entry.paydown.buy.admissionFrame)"
      >
        <template v-if="entry.paydown.buy.liquidRepaymentEvent">View Paydown &raquo;</template>
        <template v-else>View Pending Paydown &raquo;</template>
      </button>
    </p>
    <p v-else-if="entry.kind === 'created'" class="mt-1 text-sm text-slate-500">
      This Liquid opened at the initial Bitcoin price target.
      <template v-if="entry.liquidityPending">
        <FormattedMoney :microgons="entry.liquidityPending" :fixedCurrency="UnitOfMeasurement.ARGN" />
        is still minting.
      </template>
    </p>
    <p v-else-if="entry.liquidityUnlocked && entry.pocketed" class="mt-1 text-sm text-slate-500">
      Some locked Bitcoin unlocked more liquidity while other allocations reset to the lower floor.
    </p>
    <p v-else-if="entry.liquidityUnlocked" class="mt-1 text-sm text-slate-500">
      Bitcoin's higher price unlocked more liquidity; the Liquid amount increased by
      <FormattedMoney
        :microgons="entry.liabilityAfter - entry.liabilityBefore"
        :fixedCurrency="UnitOfMeasurement.ARGN"
      />
      .
    </p>
    <p v-else-if="entry.pocketed" class="mt-1 text-sm text-slate-500">
      The lower floor made
      <FormattedMoney :microgons="entry.pocketed" :fixedCurrency="UnitOfMeasurement.ARGN" />
      yours to keep and restored room for a future upward ratchet.
    </p>
  </article>
</template>

<script lang="ts">
import type { useMarketStabilizers } from '../stores/marketStabilizers.ts';
import type { BitcoinLiquidHistoryRowEntry } from '../lib/BitcoinLiquid.ts';

export type BitcoinLiquidPaydownHistoryEntry = {
  kind: 'paydown';
  key: string;
  blockNumber: number;
  blockTime?: Date;
  confirmsAt?: Date;
  paydown: ReturnType<typeof useMarketStabilizers>['liquidPaydowns'][number];
};
export type BitcoinLiquidActivity = BitcoinLiquidHistoryRowEntry | BitcoinLiquidPaydownHistoryEntry;
</script>

<script setup lang="ts">
import FormattedMoney from './FormattedMoney.vue';
import FormattedPercent from './FormattedPercent.vue';
import { getPercent, UnitOfMeasurement } from '@argonprotocol/apps-core';
import { ChevronDownIcon } from '@heroicons/vue/24/outline';
import dayjs from 'dayjs';
import { HoverCardArrow, HoverCardContent, HoverCardPortal, HoverCardRoot, HoverCardTrigger } from 'reka-ui';
import * as Vue from 'vue';

import BitcoinLiquidHistoryDetails from './BitcoinLiquidHistoryDetails.vue';

const props = withDefaults(
  defineProps<{
    entry: BitcoinLiquidActivity;
    totalFissionCount: number;
    zIndex?: number;
    detailsMode?: 'hover' | 'inline';
  }>(),
  { detailsMode: 'hover' },
);
const emit = defineEmits<{ viewPaydown: [admissionFrame: number] }>();

const inlineDetailsOpen = Vue.ref(false);
const liquidityState = Vue.computed(() => {
  if (props.entry.kind === 'closed') return;
  if (props.entry.kind === 'paydown') return props.entry.paydown.repaymentState;
  return props.entry;
});
const liquidityChangePercent = Vue.computed(() => {
  const state = liquidityState.value;
  if (props.entry.kind === 'created' || !state?.liabilityBefore || state.liabilityAfter === undefined) return;

  return getPercent(state.liabilityAfter - state.liabilityBefore, state.liabilityBefore);
});
</script>
