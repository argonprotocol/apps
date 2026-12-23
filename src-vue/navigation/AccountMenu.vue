<!-- prettier-ignore -->
<template>
  <div ref="rootRef" class="flex flex-row items-center">
    <NavigationMenuItem value="account" class="pointer-events-auto">
      <NavigationMenuTrigger
        aria-label="Settings"
        class="h-[30px] group relative cursor-pointer rounded-md border border-slate-400/50 text-sm/6 font-semibold text-argon-600/60 hover:border-slate-400/50 hover:bg-slate-400/10 focus:outline-none data-[state=open]:border-slate-400/60 data-[state=open]:bg-slate-400/10"
      >
        <div class="w-[38px] h-full flex flex-row items-center justify-center">
          <ConfigIcon class="h-5 w-5" />
        </div>
        <ArrowCalloutButton
          v-if="controller && controller.activeGuideId === OperationalStepId.BackupMnemonic && !basics.overlayIsOpen"
          class="absolute top-1/2 left-2 z-50 -translate-x-full -translate-y-1/2 group-data-[state=open]:hidden"
          label="Mouse Over"
          guidance="Open your account menu."
          direction="right"
        />
      </NavigationMenuTrigger>

      <NavigationMenuContent
        class="data-[motion=from-start]:animate-enterFromLeft data-[motion=from-end]:animate-enterFromRight data-[motion=to-start]:animate-exitToLeft data-[motion=to-end]:animate-exitToRight absolute top-0 left-0 w-full sm:w-auto"
      >
        <ul class="flex min-w-66 shrink flex-col rounded p-1 text-sm/6 font-semibold text-gray-900">
          <NavigationMenuLink MenuItem @click="() => openAboutOverlay()">
            <header>About This App</header>
          </NavigationMenuLink>
          <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
          <NavigationMenuLink MenuItem @click="() => checkForUpdates()">
            <header>Check for Updates</header>
          </NavigationMenuLink>
          <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
          <template v-if="startupOnly">
            <NavigationMenuLink MenuItem @click="openTroubleshooting">
              <header>Troubleshooting Tools</header>
            </NavigationMenuLink>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            <NavigationMenuLink v-if="canBackUpMnemonic" MenuItem @click="basicEmitter.emit('openSecuritySettingsOverlay', { screen: 'mnemonics' })">
              <header>Back-up mnemonic</header>
            </NavigationMenuLink>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
          </template>
          <template v-else>
            <template v-if="config?.isLoaded && config.upstreamOperator">
              <NavigationMenuLink MenuItem @click="() => openSponsorOverlay()" >
                <header>View Sponsor Details</header>
              </NavigationMenuLink>
              <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            </template>
            <NavigationMenuLink MenuItem @click="() => openImportAccountOverlay()">
              <header>Import Existing Account</header>
            </NavigationMenuLink>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            <template v-if="config?.hasExtensionOperations">
              <NavigationMenuLink MenuItem @click="() => openOperationalProfileOverlay()" >
                <header>Operational Profile</header>
              </NavigationMenuLink>
              <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            </template>
            <NavigationMenuLink MenuItem @click="basicEmitter.emit('openDiscordVerificationOverlay')">
              <header>Connect to Discord</header>
            </NavigationMenuLink>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            <NavigationMenuLink MenuItem @click="() => openJurisdictionOverlay()" >
              <header>Manage Default Jurisdiction</header>
            </NavigationMenuLink>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            <NavigationMenuLink MenuItem @click="() => openTroubleshooting()">
              <header>Troubleshooting Tools</header>
            </NavigationMenuLink>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            <NavigationMenuLink MenuItem @click="() => openSecuritySettingsOverlay()" class="relative">
              <header>Security and Backups</header>
              <ArrowCalloutButton
                v-if="controller && controller.activeGuideId === OperationalStepId.BackupMnemonic"
                class="absolute top-1/2 left-2 -translate-y-1/2 -translate-x-full z-50"
                guidance="Open the overlay."
                direction="right"
              />
            </NavigationMenuLink>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            <NavigationMenuLink MenuItem @click="openWallet">
              <header>Internal App Wallet</header>
            </NavigationMenuLink>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            <template v-if="!isOperatorCommitment">
              <NavigationMenuLink MenuItem @click="basicEmitter.emit('openAccountCommitment')">
                <header>Network Commitment</header>
              </NavigationMenuLink>
              <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            </template>
            <template v-if="config?.isLoaded && config.experimental.addressBook">
              <NavigationMenuLink MenuItem @click="basicEmitter.emit('openAddressBookOverlay')">
                <header>Address Book</header>
              </NavigationMenuLink>
              <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
            </template>
            <li>
              <NavigationMenuSub
                :model-value="walletsMenuValue"
                orientation="vertical"
                class="relative"
                @mouseenter="clearWalletsMenuClose"
                @mouseleave="scheduleWalletsMenuClose"
                @update:model-value="setWalletsMenuValue"
              >
                <NavigationMenuList class="flex flex-col">
                  <NavigationMenuItem value="wallets">
                    <NavigationMenuTrigger
                      :class="submenuTriggerClass"
                    >
                      <ChevronLeftIcon class="absolute top-1/2 left-0.5 h-5 w-5 -translate-y-1/2 text-gray-400" />
                      <header>Ethereum Wallets</header>
                    </NavigationMenuTrigger>
                    <NavigationMenuContent class="absolute top-0 left-0 w-full sm:w-auto">
                      <ul class="min-w-50 bg-argon-menu-bg flex shrink flex-col rounded p-1 text-sm/6 font-semibold text-gray-900 shadow-lg ring-1 ring-gray-900/20">
                        <NavigationMenuLink
                          v-for="wallet in ethereumWallets"
                          :key="wallet.id"
                          MenuItem
                          @click="openEthereumWallet(wallet)"
                        >
                          <header>{{ getEthereumWalletDisplayName(wallet.name) }}</header>
                          <p>{{ abbreviateAddress(wallet.address, 8) }}</p>
                        </NavigationMenuLink>
                        <NavigationMenuLink v-if="ethereumWallets.length === 0" disabled MenuItem>
                          <header>No wallets yet</header>
                          <p>Add an Ethereum wallet to get started.</p>
                        </NavigationMenuLink>
                        <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
                        <NavigationMenuLink MenuItem @click="addEthereumWallet">
                          <div class="flex flex-row items-center justify-end gap-x-2">
                            <PlusIcon class="h-4 w-4 text-argon-600" />
                            <header>Add New Wallet</header>
                          </div>
                        </NavigationMenuLink>
                      </ul>
                    </NavigationMenuContent>
                  </NavigationMenuItem>
                </NavigationMenuList>
                <NavigationMenuViewport
                  align="start"
                  class="pointer-events-auto absolute top-[var(--reka-navigation-menu-viewport-top)] right-full mr-1 h-[var(--reka-navigation-menu-viewport-height)] w-[var(--reka-navigation-menu-viewport-width)] overflow-visible"
                />
              </NavigationMenuSub>
            </li>
            <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
          </template>
          <li>
            <NavigationMenuSub
              :model-value="resourcesMenuValue"
              orientation="vertical"
              class="relative"
              @mouseenter="clearResourcesMenuClose"
              @mouseleave="scheduleResourcesMenuClose"
              @update:model-value="setResourcesMenuValue"
            >
              <NavigationMenuList class="flex flex-col">
                <NavigationMenuItem value="resources">
                  <NavigationMenuTrigger
                    :class="submenuTriggerClass"
                  >
                    <ChevronLeftIcon class="absolute top-1/2 left-0.5 h-5 w-5 -translate-y-1/2 text-gray-400" />
                    <header>Helpful Resources</header>
                  </NavigationMenuTrigger>
                  <NavigationMenuContent class="absolute top-0 left-0 w-full sm:w-auto">
                    <ul class="min-w-56 bg-argon-menu-bg flex shrink flex-col rounded p-1 text-sm/6 font-semibold text-gray-900 shadow-lg ring-1 ring-gray-900/20">
                      <NavigationMenuLink MenuItem @click="() => void openLink(`${NetworkConfig.websiteHost}/docs`)">
                        <header>Documentation</header>
                      </NavigationMenuLink>
                      <NavigationMenuLink MenuItem @click="() => void openLink(`${NetworkConfig.websiteHost}/docs/getting-started/frequent-questions`)">
                        <header>Frequent Questions</header>
                      </NavigationMenuLink>
                      <NavigationMenuLink
                        v-if="tour"
                        MenuItem
                        :class="[tour.isDisabled ? 'pointer-events-none opacity-30' : '']"
                        @click="() => !tour?.isDisabled && takeTheTour()"
                      >
                        <header>Take the Welcome Tour</header>
                      </NavigationMenuLink>
                      <li divider class="my-1 h-[1px] w-full bg-slate-400/30" />
                      <NavigationMenuLink MenuItem @click="() => void openLink('https://discord.gg/xDwwDgCYr9')">
                        <header>Discord User Community</header>
                      </NavigationMenuLink>
                      <NavigationMenuLink
                        MenuItem
                        @click="() => void openLink('https://github.com/argonprotocol/apps/issues')">
                        <header>GitHub Developer Community</header>
                      </NavigationMenuLink>
                    </ul>
                  </NavigationMenuContent>
                </NavigationMenuItem>
              </NavigationMenuList>
              <NavigationMenuViewport
                align="start"
                class="pointer-events-auto absolute top-[var(--reka-navigation-menu-viewport-top)] right-full mr-1 h-[var(--reka-navigation-menu-viewport-height)] w-[var(--reka-navigation-menu-viewport-width)] overflow-visible"
              />
            </NavigationMenuSub>
          </li>
        </ul>
      </NavigationMenuContent>
    </NavigationMenuItem>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import {
  NavigationMenuItem,
  NavigationMenuTrigger,
  NavigationMenuContent,
  NavigationMenuLink,
  NavigationMenuSub,
  NavigationMenuList,
  NavigationMenuViewport,
} from 'reka-ui';
import ConfigIcon from '../assets/config.svg?component';
import basicEmitter from '../emitters/basicEmitter.ts';
import { ChevronLeftIcon, PlusIcon } from '@heroicons/vue/24/outline';
import { useTour } from '../stores/tour.ts';
import { open as tauriOpenUrl } from '@tauri-apps/plugin-shell';
import ArrowCalloutButton from '../components/ArrowCalloutButton.vue';
import { OperationalStepId, useCertificationController } from '../stores/certificationController.ts';
import { useBasics } from '../stores/basics.ts';
import { getEthereumWalletDisplayName } from '../lib/Wallet.ts';
import { getConfig } from '../stores/config.ts';
import { NetworkConfig } from '@argonprotocol/apps-core';
import { getWalletsForArgon } from '../stores/wallets.ts';
import { useWallets } from '../stores/wallets.ts';
import { abbreviateAddress } from '../lib/Utils.ts';
import type { WalletForEthereum } from '../lib/WalletForEthereum.ts';

const { startupOnly = false, canBackUpMnemonic = true } = defineProps<{
  startupOnly?: boolean;
  canBackUpMnemonic?: boolean;
}>();

const basics = useBasics();
const tour = startupOnly ? undefined : useTour();
const config = startupOnly ? undefined : getConfig();
const controller = startupOnly ? undefined : useCertificationController();
const wallets = startupOnly ? undefined : useWallets();

const isOperatorCommitment = Vue.computed(() => {
  if (startupOnly) return false;
  const snapshot = getWalletsForArgon().data.commitmentSnapshots.get(wallets!.defaultArgonWallet.address);
  return snapshot?.status === 'ready' && snapshot.treasuryFullRewardNoticeFrames !== undefined && snapshot.isOperator;
});

const rootRef = Vue.ref<HTMLElement>();
const walletsMenuValue = Vue.ref('');
const resourcesMenuValue = Vue.ref('');
const ethereumWallets = Vue.computed(() => wallets?.ethereumWallets.persistedWallets ?? []);
let walletsMenuCloseTimeoutId: ReturnType<typeof setTimeout> | undefined = undefined;
let resourcesMenuCloseTimeoutId: ReturnType<typeof setTimeout> | undefined = undefined;

const submenuTriggerClass =
  'relative block w-full cursor-pointer rounded px-4 py-2 pl-10 text-right hover:bg-argon-menu-hover focus:bg-argon-menu-hover focus:outline-none data-[state=open]:bg-argon-menu-hover';

// Expose the root element to parent components
defineExpose({
  $el: rootRef,
});

function openLink(url: string) {
  void tauriOpenUrl(url);
}

function checkForUpdates() {
  basicEmitter.emit('openCheckForAppUpdatesOverlay');
}

function openSecuritySettingsOverlay() {
  basicEmitter.emit('openSecuritySettingsOverlay');
}

function openAboutOverlay() {
  basicEmitter.emit('openAboutOverlay');
}

function openJurisdictionOverlay() {
  basicEmitter.emit('openJurisdictionOverlay');
}

function openSponsorOverlay() {
  basicEmitter.emit('openSponsorOverlay');
}

function openImportAccountOverlay() {
  basicEmitter.emit('openImportAccountOverlay');
}

function openTroubleshooting() {
  basicEmitter.emit('openTroubleshootingOverlay', { screen: 'overview' });
}

function openOperationalProfileOverlay(): void {
  basicEmitter.emit('openOperationalProfileOverlay');
}

function takeTheTour() {
  tour?.start();
}

function openWallet() {
  if (!wallets) return;
  basicEmitter.emit('openWalletOverlay', { wallet: wallets.argonWallets.defaultArgonWallet });
}

function openEthereumWallet(wallet: WalletForEthereum) {
  closeWalletsMenu();
  basicEmitter.emit('openWalletOverlay', {
    wallet,
  });
}

function addEthereumWallet() {
  closeWalletsMenu();
  basicEmitter.emit('openWalletOverlayAddConnector', 'choice');
}

function setWalletsMenuValue(value: string) {
  clearWalletsMenuClose();
  if (value) {
    closeResourcesMenu();
  }
  walletsMenuValue.value = value;
}

function setResourcesMenuValue(value: string) {
  clearResourcesMenuClose();
  if (value) {
    closeWalletsMenu();
  }
  resourcesMenuValue.value = value;
}

function clearWalletsMenuClose() {
  if (walletsMenuCloseTimeoutId) {
    clearTimeout(walletsMenuCloseTimeoutId);
  }
  walletsMenuCloseTimeoutId = undefined;
}

function scheduleWalletsMenuClose() {
  clearWalletsMenuClose();
  walletsMenuCloseTimeoutId = setTimeout(() => {
    closeWalletsMenu();
  }, 450);
}

function closeWalletsMenu() {
  walletsMenuValue.value = '';
  walletsMenuCloseTimeoutId = undefined;
}

function clearResourcesMenuClose() {
  if (resourcesMenuCloseTimeoutId) {
    clearTimeout(resourcesMenuCloseTimeoutId);
  }
  resourcesMenuCloseTimeoutId = undefined;
}

function scheduleResourcesMenuClose() {
  clearResourcesMenuClose();
  resourcesMenuCloseTimeoutId = setTimeout(() => {
    closeResourcesMenu();
  }, 450);
}

function closeResourcesMenu() {
  resourcesMenuValue.value = '';
  resourcesMenuCloseTimeoutId = undefined;
}
</script>

<style scoped>
@reference "../main.css";

[data-reka-collection-item] {
  @apply cursor-pointer focus:outline-none;

  &[data-disabled] {
    opacity: 0.3;
    pointer-events: none;
  }
  header {
    @apply text-right font-bold whitespace-nowrap text-gray-900;
  }
  p {
    @apply text-right font-light whitespace-nowrap text-gray-700;
    line-height: 1.4em;
  }
}

[MenuItem] {
  @apply hover:bg-argon-menu-hover focus:bg-argon-menu-hover block cursor-pointer rounded px-4 py-2 text-right focus:outline-none;
}
</style>
