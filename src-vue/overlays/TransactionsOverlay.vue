<template>
  <OverlayBase
    :isOpen="isOpen"
    @close="closeOverlay"
    @pressEsc="closeOverlay"
    class="w-11/12 max-w-3xl lg:w-7/12"
    overflowScroll
  >
    <template #title><div class="grow text-2xl font-bold">Transactions</div></template>
    <WalletTransactionHistory v-if="isOpen" class="px-5 pb-5" />
  </OverlayBase>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import WalletTransactionHistory from '../wallets/components/WalletTransactionHistory.vue';
import OverlayBase from './OverlayBase.vue';
import { useWalletActivity } from '../stores/walletActivity.ts';
import { useBasics } from '../stores/basics.ts';
import basicEmitter from '../emitters/basicEmitter.ts';

const isOpen = ref(false);
const history = useWalletActivity();
const basics = useBasics();

function closeOverlay(): void {
  isOpen.value = false;
  basics.overlayIsOpen = false;
}

function openOverlay(): void {
  isOpen.value = true;
  basics.overlayIsOpen = true;
  void history.refresh();
}

onMounted(() => basicEmitter.on('openTransactionsOverlay', openOverlay));
onBeforeUnmount(() => basicEmitter.off('openTransactionsOverlay', openOverlay));
</script>
