<template>
  <DropdownMenuRoot>
    <DropdownMenuTrigger asChild>
      <slot name="trigger">
        <button
          type="button"
          aria-label="Treasury actions"
          class="-my-1 flex size-7 cursor-pointer items-center justify-center rounded text-slate-500/60 hover:bg-slate-400/10 focus-visible:outline-2 focus-visible:outline-slate-400 data-[state=open]:bg-slate-400/10"
        >
          <MoreIcon class="h-4" aria-hidden="true" />
        </button>
      </slot>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent align="end" :alignOffset="-8" :sideOffset="4" :style="floatingZIndex">
        <!-- prettier-ignore -->
        <div class="bg-argon-menu-bg flex min-w-52 flex-col rounded p-1 text-sm/6 font-semibold text-gray-900 shadow-lg ring-1 ring-gray-900/20">
          <DropdownMenuItem @select="addBitcoinLiquid"><span>Create Bitcoin Liquid</span><BitcoinIcon class="size-4 shrink-0" aria-hidden="true" /></DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="basicEmitter.emit('openBondPurchaseOverlay')"><span>Buy Argon Bonds</span><ArgonBondIcon class="size-4 shrink-0" aria-hidden="true" /></DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="basicEmitter.emit('openStakePurchaseOverlay')"><span>Buy Argonot Stakes</span><ArgonotBondIcon class="size-4 shrink-0" aria-hidden="true" /></DropdownMenuItem>
          <template v-if="showDocumentation">
            <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
            <DropdownMenuItem @select="openDocumentation"><span>View Documentation</span><BookOpenIcon class="size-4 shrink-0" aria-hidden="true" /></DropdownMenuItem>
          </template>
        </div>
        <DropdownMenuArrow :width="22" :height="12" class="fill-white stroke-gray-300" />
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<script setup lang="ts">
import { nextTick } from 'vue';
import {
  DropdownMenuArrow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'reka-ui';
import { NetworkConfig } from '@argonprotocol/apps-core';
import { open as tauriOpenUrl } from '@tauri-apps/plugin-shell';
import MoreIcon from '../assets/more.svg';
import BitcoinIcon from '../assets/wallets/bitcoin.svg';
import ArgonBondIcon from '../assets/wallets/tokens/argon.svg';
import ArgonotBondIcon from '../assets/wallets/tokens/argonot.svg';
import { BookOpenIcon } from '@heroicons/vue/24/outline';
import basicEmitter from '../emitters/basicEmitter.ts';
import { TopTab } from '../interfaces/IConfig.ts';
import { useFloatingZIndex } from '../overlays/helpers/OverlayZIndex.ts';
import { useCertificationController } from '../stores/certificationController.ts';

withDefaults(defineProps<{ showDocumentation?: boolean }>(), { showDocumentation: true });

const controller = useCertificationController();
const floatingZIndex = useFloatingZIndex();

async function addBitcoinLiquid() {
  controller.setTab(TopTab.BitcoinLocks);
  await nextTick();
  basicEmitter.emit('openBitcoinLiquidCreationOverlay', undefined);
}

function openDocumentation() {
  void tauriOpenUrl(`${NetworkConfig.websiteHost}/docs/desktop-app/treasury-extension`);
}
</script>

<style scoped>
@reference "../main.css";

[data-reka-collection-item] {
  @apply hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none;
}
</style>
