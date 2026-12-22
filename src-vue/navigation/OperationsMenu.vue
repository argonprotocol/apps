<template>
  <DropdownMenuRoot>
    <DropdownMenuTrigger
      aria-label="Operations actions"
      class="-my-1 flex size-7 cursor-pointer items-center justify-center rounded text-slate-500/60 hover:bg-slate-400/10 focus-visible:outline-2 focus-visible:outline-slate-400 data-[state=open]:bg-slate-400/10"
    >
      <MoreIcon class="h-4" aria-hidden="true" />
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent align="end" :alignOffset="-8" :sideOffset="4" :style="floatingZIndex">
        <!-- prettier-ignore -->
        <div class="bg-argon-menu-bg flex min-w-52 flex-col rounded p-1 text-sm/6 font-semibold text-gray-900 shadow-lg ring-1 ring-gray-900/20">
<!--          <div-->
<!--            v-if="config.isLoaded && config.hasExtensionOperations"-->
<!--            :class="[controller.selectedTab === TopTab.Mining && bot.isSyncing ? 'pointer-events-none' : 'pointer-events-auto']"-->
<!--          >-->
<!--            <ServerMenu ref="serverMenuRef" />-->
<!--          </div>-->
          <DropdownMenuItem @select="openCloudMachine">
            <span>{{ config.isServerAdded ? 'Open' : 'Connect' }} Cloud Machine</span>
            <CloudServerIcon class="size-4 shrink-0" aria-hidden="true" />
          </DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="openMining">
            <span>{{ config.miningSetupStatus === MiningSetupStatus.Finished ? 'Manage Mining Capital' : 'Set Up Mining Operation' }}</span>
            <MiningOilIcon class="size-4 shrink-0" aria-hidden="true" />
          </DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="openVaulting">
            <span>{{ myVault.createdVault ? 'Manage Vault Capital' : 'Set Up Stabilization Vault' }}</span>
            <VaultIcon class="size-4 shrink-0" aria-hidden="true" />
          </DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="openDocumentation"><span>View Documentation</span><BookOpenIcon class="size-4 shrink-0" aria-hidden="true" /></DropdownMenuItem>
        </div>
        <DropdownMenuArrow :width="22" :height="12" class="fill-white stroke-gray-300" />
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<script setup lang="ts">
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
import CloudServerIcon from '../assets/cloud-server-outline.svg';
import MiningOilIcon from '../assets/mining-oil.svg';
import VaultIcon from '../assets/vault-small.svg';
import { BookOpenIcon } from '@heroicons/vue/24/outline';
import basicEmitter, { type IWalletGuidanceContext } from '../emitters/basicEmitter.ts';
import { MiningSetupStatus, TopTab, VaultingSetupStatus } from '../interfaces/IConfig.ts';
import { useFloatingZIndex } from '../overlays/helpers/OverlayZIndex.ts';
import { useCertificationController } from '../stores/certificationController.ts';
import { getConfig } from '../stores/config.ts';
import { getMyVault } from '../stores/vaults.ts';
import { useWallets } from '../stores/wallets.ts';
import ServerMenu from './ServerMenu.vue';

const config = getConfig();
const controller = useCertificationController();
const wallets = useWallets();
const myVault = getMyVault();
const floatingZIndex = useFloatingZIndex();

function openCloudMachine() {
  if (config.isServerAdded) {
    basicEmitter.emit('openServerOverlay');
  } else {
    basicEmitter.emit('openServerConnectPanel');
  }
}

function openMining() {
  if (config.miningSetupStatus === MiningSetupStatus.Finished) {
    manageCapital('mining');
    return;
  }

  if (config.miningSetupStatus === MiningSetupStatus.None) {
    config.miningSetupStatus = MiningSetupStatus.Checklist;
  }
  controller.setTab(TopTab.Mining);
}

function openVaulting() {
  if (myVault.createdVault) {
    manageCapital('vaulting');
    return;
  }

  if (config.vaultingSetupStatus === VaultingSetupStatus.None) {
    config.vaultingSetupStatus = VaultingSetupStatus.Checklist;
  }
  controller.setTab(TopTab.Vaulting);
}

function manageCapital(guidanceContext: IWalletGuidanceContext) {
  basicEmitter.emit('openWalletOverlay', {
    wallet: wallets.argonWallets.defaultArgonWallet,
    showGuidance: true,
    guidanceContext,
  });
}

function openDocumentation() {
  void tauriOpenUrl(`${NetworkConfig.websiteHost}/docs/operations-certification`);
}
</script>

<style scoped>
@reference "../main.css";

[data-reka-collection-item] {
  @apply hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none;
}
</style>
