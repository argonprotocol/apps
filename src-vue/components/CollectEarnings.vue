<template>
  <div class="flex flex-col gap-y-4 text-[#505050]">
    <dl class="grid grid-cols-2 items-stretch gap-4 py-2 text-center">
      <div class="border-argon-100 bg-argon-50/50 flex flex-col justify-center rounded-sm border px-4 py-4">
        <dt class="order-last mt-1 font-light uppercase">{{ collected ? 'Collected' : 'Ready to Collect' }}</dt>
        <dd class="text-4xl font-bold">
          <Tooltip :asChild="true">
            <span tabindex="0" class="cursor-help">
              <FormattedMoney :microgons="getArgonValue(collectCategories)" />
            </span>
            <template #content>
              <div>
                <FormattedMoney
                  symbol=""
                  :microgons="totalCollectArgons(amounts)"
                  :fixedCurrency="UnitOfMeasurement.ARGN"
                  :decimals="6"
                  :trimDecimals="true"
                />
                ARGN
              </div>
              <div v-if="amounts.miningMicronots > 0n">
                <FormattedMoney
                  :micronots="amounts.miningMicronots"
                  :fixedCurrency="UnitOfMeasurement.ARGNOT"
                  :decimals="6"
                  :trimDecimals="true"
                />
                ARGNOT
              </div>
            </template>
          </Tooltip>
        </dd>
        <dd v-if="isReduced && potential" class="mt-2 text-2xl font-bold text-slate-500">
          <Tooltip :asChild="true">
            <button
              type="button"
              aria-label="About forfeited earnings"
              class="inline-flex cursor-help items-center gap-1 rounded-sm focus-visible:outline focus-visible:outline-offset-2"
            >
              <span class="line-through">
                <FormattedMoney :microgons="getArgonValue(collectCategories, potential.amounts)" />
              </span>
              <InformationCircleIcon class="size-4" aria-hidden="true" />
            </button>
            <template #content>
              <p class="font-semibold">Forfeited if you collect now</p>
              <div class="mt-2">
                <FormattedMoney
                  :microgons="totalCollectArgons(forfeitedAmounts)"
                  :fixedCurrency="UnitOfMeasurement.ARGN"
                  :decimals="6"
                  :trimDecimals="true"
                  showTokenUnit
                />
              </div>
              <div v-if="forfeitedAmounts.miningMicronots > 0n">
                <FormattedMoney
                  :micronots="forfeitedAmounts.miningMicronots"
                  :fixedCurrency="UnitOfMeasurement.ARGNOT"
                  :decimals="6"
                  :trimDecimals="true"
                  showTokenUnit
                />
              </div>
              <p class="mt-2">
                Your commitment determines how much you keep. The difference between your full earnings and this payout
                is permanently forfeited when you collect.
              </p>
            </template>
          </Tooltip>
        </dd>
      </div>
      <div class="border-argon-100 bg-argon-50/50 flex flex-col justify-center rounded-sm border px-4 py-4">
        <dt class="order-last mt-1 font-light uppercase">Average APY Return</dt>
        <dd class="text-4xl font-bold">
          <Returns
            :returns="collectReturns.total"
            metric="APY"
            :showLabel="false"
            :partial="collectReturns.total?.isPartial"
          />
        </dd>
        <dd
          v-if="isReduced && potentialReturns?.total?.apy !== undefined"
          class="mt-2 text-2xl font-bold text-slate-500 line-through"
        >
          <Returns
            :returns="potentialReturns.total"
            metric="APY"
            :showLabel="false"
            :partial="potentialReturns.total.isPartial"
          />
        </dd>
      </div>
    </dl>
    <table class="mt-5 w-full text-base leading-5">
      <thead class="text-left">
        <tr>
          <th class="pb-2 font-normal"></th>
          <th class="pb-2 text-right font-bold">Amount</th>
          <th class="pb-2 text-right font-bold">Frame Return</th>
          <th class="pb-2 text-right font-bold">APY Return</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="[categories, label] in revenueRows" :key="categories[0]">
          <template v-if="categories.some(category => amounts[category] > 0n || (potential?.amounts[category] ?? 0n) > 0n || (category === 'stabilizerPoolEarnings' && hasPoolPositions))">
            <tr class="border-y border-[#cfcfcf]">
              <td class="py-1">
                {{ label }}
                <slot v-if="categories[0] === 'vaultEarnings'" name="vaultExpiry" />
              </td>
              <td class="relative py-2 text-right">
                <template v-if="categories[0] === 'stabilizerPoolEarnings' && hasPoolPositions && !collected">
                  --
                </template>
                <template v-else>
                  <span
                    v-if="
                      isReduced && categories.some(category => amounts[category] < (potential?.amounts[category] ?? 0n))
                    "
                    class="mr-1.5 text-slate-400 line-through"
                  >
                    <FormattedMoney :microgons="getArgonValue(categories, potential!.amounts)" />
                  </span>
                  <span>
                    <FormattedMoney :microgons="getArgonValue(categories)" />
                  </span>
                </template>
                <Tooltip v-if="categories[0] === 'miningEarnings'" :asChild="true">
                  <button
                    type="button"
                    aria-label="Mining token breakdown"
                    class="absolute top-1/2 left-full ml-1 inline-flex -translate-y-1/2 cursor-help rounded-sm focus-visible:outline focus-visible:outline-offset-2"
                  >
                    <InformationCircleIcon class="size-4" aria-hidden="true" />
                  </button>
                  <template #content>
                    <div>
                      <FormattedMoney
                        symbol=""
                        :microgons="amounts.miningEarnings + amounts.miningMints"
                        :fixedCurrency="UnitOfMeasurement.ARGN"
                        :decimals="6"
                        :trimDecimals="true"
                      />
                      ARGN
                    </div>
                    <div>
                      <FormattedMoney
                        :micronots="amounts.miningMicronots"
                        :fixedCurrency="UnitOfMeasurement.ARGNOT"
                        :decimals="6"
                        :trimDecimals="true"
                      />
                      ARGNOT
                    </div>
                  </template>
                </Tooltip>
              </td>
              <td class="py-2 pl-4 text-right">
                <span
                  v-if="
                    isReduced &&
                    categories.some(category => amounts[category] < (potential?.amounts[category] ?? 0n)) &&
                    potentialReturns?.rows.get(categories[0])?.percent !== undefined
                  "
                  class="mr-1.5 text-slate-400 line-through"
                >
                  <Returns
                    :returns="potentialReturns.rows.get(categories[0])"
                    metric="RTD"
                    :showLabel="false"
                    :partial="potentialReturns.rows.get(categories[0])?.isPartial"
                  />
                </span>
                <span>
                  <Returns
                    :returns="collectReturns.rows.get(categories[0])"
                    metric="RTD"
                    :showLabel="false"
                    :partial="collectReturns.rows.get(categories[0])?.isPartial"
                  />
                </span>
              </td>
              <td class="py-2 pl-4 text-right">
                <span
                  v-if="
                    isReduced &&
                    categories.some(category => amounts[category] < (potential?.amounts[category] ?? 0n)) &&
                    potentialReturns?.rows.get(categories[0])?.apy !== undefined
                  "
                  class="mr-1.5 text-slate-400 line-through"
                >
                  <Returns
                    :returns="potentialReturns.rows.get(categories[0])"
                    metric="APY"
                    :showLabel="false"
                    :partial="potentialReturns.rows.get(categories[0])?.isPartial"
                  />
                </span>
                <span>
                  <Returns
                    :returns="collectReturns.rows.get(categories[0])"
                    metric="APY"
                    :showLabel="false"
                    :partial="collectReturns.rows.get(categories[0])?.isPartial"
                  />
                </span>
              </td>
            </tr>
          </template>
        </template>
      </tbody>
    </table>
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from './FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { InformationCircleIcon } from '@heroicons/vue/24/outline';
import {
  collectCategories,
  bigIntMax,
  emptyCollectAmounts,
  totalCollectArgons,
  Currency,
  type CollectAmounts,
  type CollectCategory,
} from '@argonprotocol/apps-core';
import type { IFinancialGroupSummary } from '../interfaces/IFinancialPosition.ts';
import type { IArgonAccountSnapshot } from '../lib/WalletsForArgon.ts';

import { calculateCollectionEarnings, type ICollectPayment } from '../lib/financials/CollectionEarnings.ts';
import { getMiningFrames } from '../stores/mainchain.ts';
import Returns from './Returns.vue';
import Tooltip from './Tooltip.vue';

const props = defineProps<{
  amounts: CollectAmounts;
  collected?: boolean;
  payments: readonly ICollectPayment[];
  groups: readonly IFinancialGroupSummary[];
  accountSnapshot?: IArgonAccountSnapshot;
  hasPoolPositions?: boolean;
  argonotPriceMicrogons?: bigint;
  bitcoinPriceMicrogons?: bigint;
  potential?: { amounts: CollectAmounts; payments: readonly ICollectPayment[] };
}>();
const revenueRows = [
  [['bondEarnings'], 'Argon Bonds'],
  [['stakeEarnings'], 'Argonot Stakes'],
  [['bitcoinEarnings'], 'Bitcoin Liquids'],
  [['stabilizerPoolEarnings'], 'Stabilizer Pools'],
  [['stabilizerBuyEarnings', 'liquidRepaymentEarnings'], 'Stabilizer Buys'],
  [['miningEarnings', 'miningMints', 'miningMicronots'], 'Mining Seats'],
  [['vaultEarnings'], 'Vaulting'],
] as const;
const forfeitedAmounts = Vue.computed(() => {
  const amounts = emptyCollectAmounts();
  if (props.collected || !props.potential) return amounts;
  for (const category of collectCategories) {
    amounts[category] = bigIntMax(0n, props.potential.amounts[category] - props.amounts[category]);
  }
  return amounts;
});
const isReduced = Vue.computed(() => collectCategories.some(category => forfeitedAmounts.value[category] > 0n));

const collectReturns = Vue.computed(() =>
  calculateCollectionEarnings({
    payments: props.payments,
    groups: props.groups,
    collections: props.accountSnapshot?.collections ?? [],
    miningFrames: getMiningFrames(),
    argonotPriceMicrogons: props.argonotPriceMicrogons,
    bitcoinPriceMicrogons: props.bitcoinPriceMicrogons,
    accountEarnings: props.accountSnapshot?.accounts.flatMap(account => (account.earnings ? [account.earnings] : [])),
  }),
);
const potentialReturns = Vue.computed(() => {
  if (!props.potential) return;
  return calculateCollectionEarnings({
    payments: props.potential.payments,
    groups: props.groups,
    collections: props.accountSnapshot?.collections ?? [],
    miningFrames: getMiningFrames(),
    argonotPriceMicrogons: props.argonotPriceMicrogons,
    bitcoinPriceMicrogons: props.bitcoinPriceMicrogons,
    accountEarnings: props.accountSnapshot?.accounts.flatMap(account => (account.earnings ? [account.earnings] : [])),
  });
});

function getArgonValue(categories: readonly CollectCategory[], amounts = props.amounts): bigint | undefined {
  let value = 0n;
  for (const category of categories) {
    if (category === 'miningMicronots') {
      if (amounts[category] === 0n) continue;
      if (props.argonotPriceMicrogons === undefined || props.argonotPriceMicrogons <= 0n) return;
      value += Currency.convertMicronotToMicrogonAtPrice(amounts[category], props.argonotPriceMicrogons);
    } else {
      value += amounts[category];
    }
  }
  return value;
}
</script>
