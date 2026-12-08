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
      <DropdownMenuContent align="end" :alignOffset="-5" :sideOffset="4" :style="floatingZIndex">
        <!-- prettier-ignore -->
        <div class="bg-argon-menu-bg flex min-w-52 flex-col rounded p-1 text-base font-light text-slate-700 shadow-lg ring-1 ring-gray-900/20">
          <DropdownMenuItem @select="addBitcoinLiquid">Create Bitcoin Liquid</DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="basicEmitter.emit('openBondPurchaseOverlay')">Buy Argon Bonds</DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="basicEmitter.emit('openStakePurchaseOverlay')">Buy Argonot Stakes</DropdownMenuItem>
          <template v-if="showDocumentation">
            <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
            <DropdownMenuItem @select="openDocumentation">View Documentation</DropdownMenuItem>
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
  @apply hover:bg-argon-menu-hover focus:bg-argon-menu-hover cursor-pointer rounded px-2 py-1 text-right whitespace-nowrap focus:outline-none;
}
</style>
