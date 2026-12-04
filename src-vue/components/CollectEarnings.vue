<template>
  <div class="flex flex-col gap-y-4 text-[#505050]">
    <dl class="grid grid-cols-2 items-stretch divide-x divide-[#cfcfcf] border-x border-[#cfcfcf] py-2 text-center">
      <div class="flex flex-col px-4">
        <dt class="order-last mt-1 font-light">{{ collected ? 'Collected' : 'Ready to Collect' }}</dt>
        <dd class="text-4xl font-bold">
          <Tooltip :asChild="true">
            <span tabindex="0" class="cursor-help">
              <template v-if="getArgonValue(collectCategories) !== undefined">
                {{ currency.symbol
                }}{{
                  microgonToMoneyNm(getArgonValue(collectCategories)!).formatIfElse('< 0.01', '0,0.00[0000]', '0,0.00')
                }}
              </template>
              <template v-else>{{ currency.symbol }}--</template>
            </span>
            <template #content>
              <div>{{ microgonToArgonNm(totalCollectArgons(amounts)).format('0,0.[000000]') }} ARGN</div>
              <div v-if="amounts.miningMicronots > 0n">
                {{ micronotToArgonotNm(amounts.miningMicronots).format('0,0.[000000]') }} ARGNOT
              </div>
            </template>
          </Tooltip>
        </dd>
      </div>
      <div class="flex flex-col px-4">
        <dt class="order-last mt-1 font-light">Average APY Return</dt>
        <dd class="text-4xl font-bold">
          <Returns
            :returns="collectReturns.total"
            metric="APY"
            :showLabel="false"
            :partial="collectReturns.total?.isPartial"
          />
        </dd>
      </div>
    </dl>
    <details
      :open="isBreakdownOpen"
      @toggle="isBreakdownOpen = ($event.target as HTMLDetailsElement).open"
      class="group rounded-md border border-[#999] bg-[#f5f5f5] px-6 py-4"
    >
      <summary class="flex cursor-pointer list-none items-center justify-between gap-x-3 font-bold">
        <span class="mr-auto shrink-0">REVENUE BREAKDOWN</span>
        <span v-if="!isBreakdownOpen" class="min-w-0 text-right font-light text-slate-500">
          <template v-for="([categories, label], index) in collectingCategories.slice(0, 3)" :key="categories[0]">
            <template v-if="index">{{ ', ' }}</template>
            {{ label }}
          </template>
          <template v-if="collectingCategories.length > 3">{{ ' and others' }}</template>
        </span>
        <ChevronDownIcon class="size-5 shrink-0 text-[#999] transition-transform group-open:rotate-180" />
      </summary>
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
            <template
              v-if="
                categories.some(
                  category => amounts[category] > 0n || (category === 'stabilizerPoolEarnings' && hasPoolPositions),
                )
              "
            >
              <tr
                v-if="
                  categories[0] === 'vaultEarnings' ||
                  (categories[0] === 'miningEarnings' && amounts.vaultEarnings === 0n)
                "
                aria-hidden="true"
              >
                <td colspan="4" class="h-6"></td>
              </tr>
              <tr class="border-y border-[#cfcfcf]">
                <td class="py-1">{{ label }}</td>
                <td class="relative py-1 text-right">
                  <template v-if="categories[0] === 'stabilizerPoolEarnings' && hasPoolPositions && !collected">
                    --
                  </template>
                  <template v-else-if="getArgonValue(categories) !== undefined">
                    {{ currency.symbol
                    }}{{
                      microgonToMoneyNm(getArgonValue(categories)!).formatIfElse('< 0.01', '0,0.00[0000]', '0,0.00')
                    }}
                  </template>
                  <template v-else>{{ currency.symbol }}--</template>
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
                        {{ microgonToArgonNm(amounts.miningEarnings + amounts.miningMints).format('0,0.[000000]') }}
                        ARGN
                      </div>
                      <div>{{ micronotToArgonotNm(amounts.miningMicronots).format('0,0.[000000]') }} ARGNOT</div>
                    </template>
                  </Tooltip>
                </td>
                <td class="py-1 pl-4 text-right">
                  <Returns
                    :returns="collectReturns.rows.get(categories[0])"
                    metric="RTD"
                    :showLabel="false"
                    :partial="collectReturns.rows.get(categories[0])?.isPartial"
                  />
                </td>
                <td class="py-1 pl-4 text-right">
                  <Returns
                    :returns="collectReturns.rows.get(categories[0])"
                    metric="APY"
                    :showLabel="false"
                    :partial="collectReturns.rows.get(categories[0])?.isPartial"
                  />
                </td>
              </tr>
            </template>
          </template>
        </tbody>
      </table>
    </details>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { ChevronDownIcon, InformationCircleIcon } from '@heroicons/vue/24/outline';
import {
  collectCategories,
  totalCollectArgons,
  Currency,
  type CollectAmounts,
  type CollectCategory,
} from '@argonprotocol/apps-core';
import type { IFinancialGroupSummary } from '../interfaces/IFinancialPosition.ts';
import type { IArgonAccountSnapshot } from '../lib/WalletsForArgon.ts';
import { getCurrency } from '../stores/currency.ts';
import { createNumeralHelpers } from '../lib/numeral.ts';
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
}>();
const isBreakdownOpen = Vue.ref(false);
const revenueRows = [
  [['bondEarnings'], 'Argon Bonds'],
  [['stakeEarnings'], 'Argonot Stakes'],
  [['bitcoinEarnings'], 'Bitcoin Liquids'],
  [['stabilizerPoolEarnings'], 'Stabilizer Pools'],
  [['stabilizerBuyEarnings', 'liquidRepaymentEarnings'], 'Stabilizer Buys'],
  [['vaultEarnings'], 'Vaulting Operations'],
  [['miningEarnings', 'miningMints', 'miningMicronots'], 'Mining Operations'],
] as const;
const collectingCategories = Vue.computed(() =>
  revenueRows.filter(([categories]) => categories.some(category => props.amounts[category] > 0n)),
);

const currency = getCurrency();
const { microgonToMoneyNm, microgonToArgonNm, micronotToArgonotNm } = createNumeralHelpers(currency);
const collectReturns = Vue.computed(() =>
  calculateCollectionEarnings({
    payments: props.payments,
    groups: props.groups,
    collections: props.accountSnapshot?.collections ?? [],
    miningFrames: getMiningFrames(),
    argonotPriceMicrogons: props.argonotPriceMicrogons,
    accountEarnings: props.accountSnapshot?.accounts.flatMap(account => (account.earnings ? [account.earnings] : [])),
  }),
);

function getArgonValue(categories: readonly CollectCategory[]): bigint | undefined {
  let value = 0n;
  for (const category of categories) {
    if (category === 'miningMicronots') {
      if (props.amounts[category] === 0n) continue;
      if (props.argonotPriceMicrogons === undefined || props.argonotPriceMicrogons <= 0n) return;
      value += Currency.convertMicronotToMicrogonAtPrice(props.amounts[category], props.argonotPriceMicrogons);
    } else {
      value += props.amounts[category];
    }
  }
  return value;
}
</script>
