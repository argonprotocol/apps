<!-- prettier-ignore -->
<template>
  <section aria-label="Token market prices" class="shrink-0 pb-6 text-slate-800/70">
    <dl class="grid grid-cols-1 gap-2 divide-slate-400/50 sm:grid-cols-2 sm:divide-x">
      <div class="flex min-w-0 flex-col items-center justify-center border-b border-slate-400/50 px-3 py-6 text-center sm:py-8 lg:py-10 xl:py-12">
        <dt class="order-2 mt-2 text-sm leading-snug font-light sm:text-base">Argon Target Price</dt>
        <dd class="max-w-full text-3xl leading-none font-bold break-words tabular-nums sm:text-4xl">
          <template v-if="prices.argonTargetUsdPrice !== undefined">
            {{ numeral(prices.argonTargetUsdPrice.multipliedBy(currencyPerUsd).toNumber()).formatCurrency(currency.symbol) }}
          </template>
          <template v-else>{{ currency.symbol }}—</template>
        </dd>
      </div>
      <div class="flex min-w-0 flex-col items-center justify-center border-b border-slate-400/50 px-3 py-6 text-center sm:py-8 lg:py-10 xl:py-12">
        <dt class="order-2 mt-2 text-sm leading-snug font-light sm:text-base">Average Market Price</dt>
        <dd class="max-w-full text-3xl leading-none font-bold break-words tabular-nums sm:text-4xl">
          <template v-if="prices.argonMarketUsdPrice !== undefined">
            {{ numeral(prices.argonMarketUsdPrice.multipliedBy(currencyPerUsd).toNumber()).formatCurrency(currency.symbol) }}
          </template>
          <template v-else>{{ currency.symbol }}—</template>
        </dd>
      </div>
    </dl>

    <h2 id="remote-networks-heading" class="mt-6 text-base font-bold opacity-60">Remote Network Pricing</h2>
    <table aria-labelledby="remote-networks-heading" class="mt-3 block w-full border-t border-slate-400/50 text-base lg:table">
      <caption class="sr-only">Token market references by network</caption>
      <thead class="hidden text-sm font-bold opacity-60 lg:table-header-group">
        <tr class="border-b border-slate-400/50">
          <th scope="col" class="py-3 pr-3 text-left">Network</th>
          <th scope="col" class="px-3 py-3 text-right">Target Price</th>
          <th scope="col" class="px-3 py-3 text-right">Market Price</th>
          <th scope="col" class="px-3 py-3 text-right">Off Target</th>
          <th scope="col" class="px-3 py-3 text-right">Argonot Price</th>
        </tr>
      </thead>
      <tbody class="block lg:table-row-group">
        <tr v-for="market in prices.markets" :key="market.network" class="grid grid-cols-1 gap-3 border-b border-slate-400/50 py-4 sm:grid-cols-3 lg:table-row">
          <td scope="row" class="block pr-3 text-left font-normal sm:col-span-3 lg:table-cell lg:py-4">{{ market.network }}</td>
          <td class="block min-w-0 px-3 break-words tabular-nums lg:table-cell lg:py-4 lg:text-right">
            <template v-if="prices.argonTargetUsdPrice !== undefined">
              {{ numeral(prices.argonTargetUsdPrice.multipliedBy(currencyPerUsd).toNumber()).formatCurrency(currency.symbol) }}
            </template>
            <template v-else>{{ currency.symbol }}—</template>
          </td>
          <td class="block min-w-0 px-3 break-words tabular-nums lg:table-cell lg:py-4 lg:text-right">
            <span class="mb-1 block text-sm font-light lg:hidden">Argon Price</span>
            <template v-if="market.argonUsdPrice !== undefined">
              {{ numeral(market.argonUsdPrice.multipliedBy(currencyPerUsd).toNumber()).formatCurrency(currency.symbol) }}
            </template>
            <template v-else>{{ currency.symbol }}—</template>
          </td>
          <td class="block min-w-0 px-3 tabular-nums lg:table-cell lg:py-4 lg:text-right">
            <span class="mb-1 block text-sm font-light lg:hidden">vs Target</span>
            <template v-if="market.argonTargetOffsetPercent !== undefined"><span v-if="market.argonTargetOffsetPercent > 0">+</span>{{ numeral(market.argonTargetOffsetPercent).format('0,0.[00]') }}%</template>
            <template v-else>—</template>
          </td>
          <td class="block min-w-0 px-3 break-words tabular-nums lg:table-cell lg:py-4 lg:text-right">
            <span class="mb-1 block text-sm font-light lg:hidden">Argonot Price</span>
            <template v-if="market.argonotUsdPrice !== undefined">
              {{ numeral(market.argonotUsdPrice.multipliedBy(currencyPerUsd).toNumber()).formatCurrency(currency.symbol) }}
            </template>
            <template v-else>{{ currency.symbol }}—</template>
          </td>
        </tr>
      </tbody>
    </table>

    <div class="mt-4 flex flex-col gap-1 text-sm font-light">
      <p v-if="prices.indexUpdatedAt">Data last updated {{ dayjs.utc(prices.indexUpdatedAt).format('MMM D, YYYY, HH:mm [UTC]') }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import { getCurrency } from '../../stores/currency.ts';
import numeral from '../../lib/numeral.ts';

dayjs.extend(utc);

const currency = getCurrency();
const prices = Vue.computed(() => currency.tokenPrices);
const currencyPerUsd = Vue.computed(() =>
  currency.isLoaded ? currency.convertMicrogonTo(currency.microgonsPer.USD, currency.key) : 0,
);
</script>
