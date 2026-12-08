<template>
  <table class="w-full table-fixed border-separate border-spacing-0 bg-white text-sm" :aria-label="ariaLabel">
    <thead class="sticky top-0 z-10 bg-white outline outline-white">
      <tr class="bg-argon-100/10 h-11 text-left font-bold text-slate-600">
        <th class="w-1/6 border-b border-slate-300 py-2 pr-2 pl-5">Position</th>
        <th class="w-5/12 border-b border-slate-300 px-2 py-2">Bid Range</th>
        <th class="border-b border-slate-300 py-2 pr-5 pl-2 text-right">Bidding Account</th>
      </tr>
    </thead>
    <tbody>
      <tr v-if="sortedBids.length === 0">
        <td colspan="3" class="px-5 py-3 text-slate-500">{{ emptyText }}</td>
      </tr>
      <template v-for="(bid, index) in sortedBids" v-else :key="bid.address">
        <tr class="h-11">
          <td class="border-b border-slate-200 py-2 pr-2 pl-5">{{ (bid.bidPosition ?? index) + 1 }}</td>
          <td class="border-b border-slate-200 px-2 py-2 font-mono whitespace-nowrap">
            <template v-if="bid.microgonsPerSeat !== undefined">
              {{ currency.symbol }}{{ microgonToMoneyNm(bid.microgonsPerSeat).format('0,0.00') }}
            </template>
            <template v-else>--</template>
            <template v-if="bid.fundedMaxMicrogonsPerSeat !== undefined">
              – {{ currency.symbol }}{{ microgonToMoneyNm(bid.fundedMaxMicrogonsPerSeat).format('0,0.00') }}
            </template>
            <span v-else class="font-sans text-sm text-slate-500">{{ ' ' }}(max unavailable)</span>
          </td>
          <td class="border-b border-slate-200 py-2 pr-5 pl-2 text-right">
            <CopyToClipboard :content="bid.address" class="inline-block max-w-full align-middle">
              <button type="button" aria-label="Copy bidding account address" class="block max-w-full cursor-pointer">
                <!-- prettier-ignore -->
                <ContactAddress
                  :address="bid.address"
                  :tooltip="bid.upstreamName ? `Upstream: ${bid.upstreamName}` : ''"
                  :label="
                    typeof bid.subAccountIndex === 'number' ? 'You' : addressBook.getName(bid.address, bid.fundingAddress)
                  "
                  :isOwn="
                    typeof bid.subAccountIndex === 'number' || addressBook.isOwnAddress(bid.address, bid.fundingAddress)
                  "
                />
              </button>
              <template #copying>
                <span class="text-argon-600 pointer-events-none rounded bg-white px-2 font-bold">Copied</span>
              </template>
            </CopyToClipboard>
          </td>
        </tr>
      </template>
    </tbody>
  </table>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import type { IWinningBid } from '@argonprotocol/apps-core';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { getAddressBook } from '../../stores/addressBook.ts';
import { getConfig } from '../../stores/config.ts';
import ContactAddress from '../../components/ContactAddress.vue';
import CopyToClipboard from '../../components/CopyToClipboard.vue';

const props = defineProps<{
  ariaLabel: string;
  bids: IWinningBid[];
  emptyText: string;
}>();

const currency = getCurrency();
const addressBook = getAddressBook();
const config = getConfig();
const { microgonToMoneyNm } = createNumeralHelpers(currency);

const sortedBids = Vue.computed(() => {
  return [...props.bids]
    .sort((a, b) => (a.bidPosition ?? 0) - (b.bidPosition ?? 0))
    .map(bid => {
      let upstreamName: string | undefined;
      if (typeof bid.subAccountIndex === 'number' || addressBook.isOwnAddress(bid.address, bid.fundingAddress)) {
        upstreamName = config.upstreamOperator?.name;
      } else {
        upstreamName = addressBook.getContact(bid.address, bid.fundingAddress)?.upstreamName;
      }
      return { ...bid, upstreamName };
    });
});
</script>
