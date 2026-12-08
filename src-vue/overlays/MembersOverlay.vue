<template>
  <OverlayBase
    title="Members"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base [&>h2]:mx-0 [&>h2]:px-5 [&>h2]:pt-4"
    data-testid="MembersOverlay"
    @close="emit('close')"
  >
    <div class="flex min-h-140 flex-col pt-0.5 pb-5 text-slate-700">
      <p v-if="isLoading" role="status" class="sr-only">Loading vault members…</p>
      <table
        class="w-full shrink-0 table-fixed border-separate border-spacing-0 bg-white text-sm"
        aria-label="Vault members"
        :aria-busy="isLoading"
      >
        <thead class="sticky top-0 z-10 bg-white outline outline-white">
          <tr class="bg-argon-100/10 h-11 text-left font-bold text-slate-600">
            <th class="border-b border-slate-300 py-2 pr-2 pl-5">Account</th>
            <th class="w-24 border-b border-slate-300 px-2 py-2 text-right">Bonds</th>
            <th class="w-80 border-b border-slate-300 py-2 pr-5 pl-2 text-right">Liquids</th>
          </tr>
        </thead>
        <TableLoadingRows v-if="isLoading" :columns="3" />
        <tbody v-else>
          <tr v-for="member in paginatedMembers" :key="member.accountId" class="h-11">
            <td class="border-b border-slate-200 py-2 pr-2 pl-5">
              <CopyToClipboard :content="member.accountId" class="inline-block max-w-full align-middle">
                <button
                  type="button"
                  :aria-label="`Copy member account address: ${addressBook.getName(member.accountId) ?? member.accountId}`"
                  class="block max-w-full cursor-pointer"
                >
                  <ContactAddress
                    :address="member.accountId"
                    :label="addressBook.getName(member.accountId)"
                    :isOwn="addressBook.isOwnAddress(member.accountId)"
                  />
                </button>
                <template #copying>
                  <span class="text-argon-600 pointer-events-none rounded bg-white px-2 font-bold">Copied</span>
                </template>
              </CopyToClipboard>
            </td>
            <td class="border-b border-slate-200 px-2 py-2 text-right font-mono">
              {{ numeral(member.bondCount).format('0,0') }}
            </td>
            <td class="border-b border-slate-200 py-2 pr-5 pl-2 text-right font-mono whitespace-nowrap">
              {{ numeral(member.liquidCount).format('0,0') }} ({{
                numeral(currency.convertSatToBtc(member.liquidSatoshis)).format('0,0.[00000000]')
              }}
              BTC, ₳{{ satToNm(member.liquidSatoshis, UnitOfMeasurement.ARGN).format('0,0') }})
            </td>
          </tr>
          <tr v-if="!vaultingBreakdown.members.length">
            <td colspan="3" class="px-5 py-3 text-slate-500">No vault members yet.</td>
          </tr>
        </tbody>
      </table>
      <nav
        v-if="isLoading || totalPages > 1"
        aria-label="Members pagination"
        class="mt-auto flex items-center justify-between px-5 pt-5 text-sm"
      >
        <button
          type="button"
          :disabled="isLoading || currentPage === 1"
          class="cursor-pointer rounded border border-slate-300 px-3 py-1 text-slate-700 hover:bg-slate-50 disabled:cursor-default disabled:opacity-50"
          @click="currentPage--"
        >
          Previous
        </button>
        <span v-if="isLoading" class="text-slate-400">Page {{ currentPage }} of —</span>
        <span v-else aria-live="polite">Page {{ currentPage }} of {{ totalPages }}</span>
        <button
          type="button"
          :disabled="isLoading || currentPage === totalPages"
          class="cursor-pointer rounded border border-slate-300 px-3 py-1 text-slate-700 hover:bg-slate-50 disabled:cursor-default disabled:opacity-50"
          @click="currentPage++"
        >
          Next
        </button>
      </nav>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import OverlayBase from './OverlayBase.vue';
import ContactAddress from '../components/ContactAddress.vue';
import CopyToClipboard from '../components/CopyToClipboard.vue';
import TableLoadingRows from '../components/TableLoadingRows.vue';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import { UnitOfMeasurement } from '../lib/Currency.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMyVault } from '../stores/vaults.ts';
import { useVaultingAssetBreakdown } from '../stores/vaultingAssetBreakdown.ts';
import { getAddressBook } from '../stores/addressBook.ts';

const props = defineProps<{ isOpen: boolean }>();
const emit = defineEmits<{ (event: 'close'): void }>();

const myVault = getMyVault();
const vaultingBreakdown = useVaultingAssetBreakdown();
const addressBook = getAddressBook();

const currency = getCurrency();
const { satToNm } = createNumeralHelpers(currency);

const isLoading = Vue.computed(() => !myVault.data.isLoaded);
const pageSize = 10;
const currentPage = Vue.ref(1);
const totalPages = Vue.computed(() => Math.max(1, Math.ceil(vaultingBreakdown.members.length / pageSize)));
const paginatedMembers = Vue.computed(() =>
  vaultingBreakdown.members.slice((currentPage.value - 1) * pageSize, currentPage.value * pageSize),
);

Vue.watch(totalPages, pageCount => {
  currentPage.value = Math.min(currentPage.value, pageCount);
});
Vue.watch(
  () => props.isOpen,
  isOpen => {
    if (isOpen) currentPage.value = 1;
  },
);
</script>
