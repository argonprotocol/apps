<template>
  <DropdownMenuRoot>
    <DropdownMenuTrigger
      aria-label="Operations actions"
      class="-my-1 flex size-7 cursor-pointer items-center justify-center rounded text-slate-500/60 hover:bg-slate-400/10 focus-visible:outline-2 focus-visible:outline-slate-400 data-[state=open]:bg-slate-400/10"
    >
      <MoreIcon class="h-4" aria-hidden="true" />
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent align="end" :alignOffset="-5" :sideOffset="4" :style="floatingZIndex">
        <!-- prettier-ignore -->
        <div class="bg-argon-menu-bg flex min-w-52 flex-col rounded p-1 text-base font-light text-slate-700 shadow-lg ring-1 ring-gray-900/20">
<!--          <div-->
<!--            v-if="config.isLoaded && config.hasExtensionOperations"-->
<!--            :class="[controller.selectedTab === TopTab.Mining && bot.isSyncing ? 'pointer-events-none' : 'pointer-events-auto']"-->
<!--          >-->
<!--            <ServerMenu ref="serverMenuRef" />-->
<!--          </div>-->
          <DropdownMenuItem @select="openCloudMachine">
            {{ config.isServerAdded ? 'Open' : 'Connect' }} Cloud Machine
          </DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="openMining">
            {{ config.miningSetupStatus === MiningSetupStatus.Finished ? 'Manage Mining Capital' : 'Set Up Mining Operation' }}
          </DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="openVaulting">
            {{ myVault.createdVault ? 'Manage Vault Capital' : 'Set Up Stabilization Vault' }}
          </DropdownMenuItem>
          <DropdownMenuSeparator class="my-0.5 h-px bg-slate-400/30" />
          <DropdownMenuItem @select="openDocumentation">View Documentation</DropdownMenuItem>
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
  @apply hover:bg-argon-menu-hover focus:bg-argon-menu-hover cursor-pointer rounded px-2 py-1 text-right whitespace-nowrap focus:outline-none;
}
</style>
