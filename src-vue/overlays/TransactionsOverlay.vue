<template>
  <OverlayBase
    :isOpen="isOpen"
    @close="closeOverlay"
    @pressEsc="closeOverlay"
    class="w-11/12 max-w-3xl lg:w-7/12"
    overflowScroll
  >
    <template #title><div class="grow text-2xl font-bold">Transactions</div></template>
    <template #actions="{ floatingZIndex }">
      <DropdownMenuRoot :modal="false">
        <DropdownMenuTrigger
          NotDraggable
          aria-label="Transaction options"
          class="text-argon-600 hover:bg-argon-menu-hover z-10 flex size-8.5 cursor-pointer items-center justify-center rounded-md border border-slate-400/60 hover:border-slate-500/60 focus:outline-none"
          @click.stop
          @pointerdown.stop
          @mousedown.stop
        >
          <MoreIcon class="size-5" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            align="end"
            :sideOffset="4"
            :collisionPadding="24"
            :style="{ zIndex: floatingZIndex }"
            class="bg-argon-menu-bg flex min-w-48 flex-col rounded p-1 text-sm/6 text-gray-900 shadow-lg ring-1 ring-gray-900/20"
          >
            <DropdownMenuItem
              :disabled="!historyView?.canExport"
              class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-2 rounded px-3 py-2 font-bold whitespace-nowrap focus:outline-none data-[disabled]:pointer-events-none data-[disabled]:text-gray-400"
              @select="historyView?.exportCsv()"
            >
              <template v-if="historyView?.isExporting">Exporting...</template>
              <template v-else>Export to CSV</template>
              <ArrowDownTrayIcon class="size-4" aria-hidden="true" />
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
    </template>
    <WalletTransactionHistory v-if="isOpen" ref="historyView" class="px-5 pb-5" />
  </OverlayBase>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import WalletTransactionHistory from '../wallets/components/WalletTransactionHistory.vue';
import OverlayBase from './OverlayBase.vue';
import { useWalletActivity } from '../stores/walletActivity.ts';
import { useBasics } from '../stores/basics.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui';
import { ArrowDownTrayIcon } from '@heroicons/vue/24/outline';
import MoreIcon from '../assets/more.svg';

const isOpen = ref(false);
const history = useWalletActivity();
const basics = useBasics();
const historyView = ref<InstanceType<typeof WalletTransactionHistory>>();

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
