<!-- prettier-ignore -->
<template>
  <div v-if="serverApiClient.canAccessServer || config.isServerAdded" ref="rootRef">
    <NavigationMenuItem value="server" class="pointer-events-auto">
      <NavigationMenuTrigger class="-my-1 flex size-7 cursor-pointer items-center justify-center rounded text-argon-600/70 hover:bg-slate-400/10 focus-visible:outline-2 focus-visible:outline-slate-400 data-[state=open]:bg-slate-400/10">
        <AlertIcon v-if="config.serverInstaller.errorType" class="h-4 w-4" aria-hidden="true" />
        <Spinner v-else class="server-status-spinner" aria-hidden="true" />
      </NavigationMenuTrigger>

      <NavigationMenuContent
        class="data-[motion=from-start]:animate-enterFromLeft data-[motion=from-end]:animate-enterFromRight data-[motion=to-start]:animate-exitToLeft data-[motion=to-end]:animate-exitToRight absolute top-0 left-0 w-full sm:w-auto"
      >
          <div class="max-h-[calc(100vh-10rem)] overflow-y-auto w-fit bg-argon-menu-bg flex shrink flex-col rounded p-1 text-sm/6 font-semibold text-gray-900 shadow-lg ring-1 ring-gray-900/20">
            <div v-if="!serverApiClient.canAccessServer" class="w-80 px-5 py-4 font-light">
              Server management is unavailable in readonly mode.
            </div>

            <div v-else-if="!config.isServerAdded" class="w-80">
              <div class="flex flex-col px-3 font-light py-2 text-md">
                <div class="flex flex-row text-argon-600/50 items-center justify-center my-5">
                  <CloudServerOutlineIcon class="h-10 inline mr-1 " aria-hidden="true" />
                  <PluginIcon class="h-5 plugin-connecting mr-1" />
                  <DesktopIcon class="h-10 ml-1" />
                </div>
                <div class="text-center">You need your own Argon node before you can start mining or vaulting.</div>
              </div>
              <NavigationMenuLink v-if="config.hasExtensionOperations" class="block pt-3! pb-2.5! px-2! focus:bg-transparent! cursor-default!">
                <button @click="openServerConnectPanel" class="text-base py-2 px-5 text-white bg-argon-600 border border-argon-700 hover:inner-button-shadow hover:bg-argon-700 rounded-md w-full cursor-pointer">
                  Connect a Cloud Machine
                </button>
              </NavigationMenuLink>
            </div>

            <NavigationMenuLink v-else-if="config.isServerInstalling || config.serverInstaller.errorType" class="px-3 py-1 w-120 text-black/30 cursor-default!">
              <InstallProgress />
              <div class="border-t border-dashed border-slate-300 py-1">
                <button @click="openServerOverlay" class="mt-2 text-base py-1.5 px-5 text-white bg-argon-600 border border-argon-700 hover:inner-button-shadow hover:bg-argon-700 rounded-md w-full cursor-pointer">
                  Open Server Overlay
                </button>
              </div>
            </NavigationMenuLink>

            <div v-else-if="lastUpdatedAt">
              <NavigationMenuLink @click="openServerOverlay" class="group/item hover:!text-argon-600 hover:bg-argon-menu-hover flex flex-col cursor-pointer border-b border-slate-400/30 py-3 pr-1 pl-3 last:border-b-0">
                <div class="flex flex-row items-stretch px-5 text-center">
                  <div class="flex flex-col gap-x-2 whitespace-nowrap">
                    <div>Last Bitcoin Block</div>
                    <CountupClock as="span" :time="lastBitcoinActivityAt" v-slot="{ hours, minutes, seconds, isNull }" class="font-mono text-lg opacity-50">
                      <template v-if="hours">{{ hours }}h, </template>
                      <template v-if="minutes || hours">{{ minutes }}m{{ !isNull && !hours ? ', ' : '' }}</template>
                      <template v-if="!isNull && !hours">{{ seconds }}s ago</template>
                      <template v-else-if="isNull">-- ----</template>
                    </CountupClock>
                  </div>
                  <div class="w-px self-stretch bg-slate-500/30 mx-7"></div>
                  <div class="flex flex-col gap-x-2 whitespace-nowrap">
                    <div>Last Argon Block</div>
                    <CountupClock as="span" :time="lastArgonActivityAt" v-slot="{ hours, minutes, seconds, isNull }" class="font-mono text-lg opacity-50">
                      <template v-if="hours">{{ hours }}h, </template>
                      <template v-if="minutes || hours">{{ minutes }}m{{ !isNull && !hours ? ', ' : '' }}</template>
                      <template v-if="!isNull && !hours">{{ seconds }}s ago</template>
                      <template v-else-if="isNull">-- ----</template>
                    </CountupClock>
                  </div>
                </div>
                <button
                  type="button"
                  @click="openServerOverlay"
                  class="text-md py-2 px-5 mt-3 text-white bg-argon-600 border border-argon-700 hover:inner-button-shadow rounded-md w-full cursor-pointer"
                >
                  Open Cloud Machine
                </button>
              </NavigationMenuLink>
            </div>

            <div v-else class="min-w-80">
              <div class="flex flex-col font-light pt-7 pb-3 px-5 text-md whitespace-nowrap">
                <div class="flex flex-row text-argon-600/50 items-center justify-center mb-5">
                  <CloudServerOutlineIcon class="h-10 inline mr-1 plugin-connecting" aria-hidden="true" />
                  <PluginIcon class="h-5 plugin-connecting mr-1" />
                  <DesktopIcon class="h-10 ml-1 plugin-connecting" />
                </div>
                We are trying to connect to your cloud machine.
              </div>
              <div class="border-t border-dashed border-slate-300 py-2 mt-2 mx-2">
                <button @click="openServerOverlay" class="mt-2 text-base py-1.5 px-5 text-white bg-argon-600 border border-argon-700 hover:inner-button-shadow hover:bg-argon-700 rounded-md w-full cursor-pointer">
                  Open Server Overlay
                </button>
              </div>
            </div>
          </div>
        </NavigationMenuContent>
    </NavigationMenuItem>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { NavigationMenuContent, NavigationMenuItem, NavigationMenuLink, NavigationMenuTrigger } from 'reka-ui';
import CloudServerOutlineIcon from '../assets/cloud-server-outline.svg?component';
import PluginIcon from '../assets/plugin.svg?component';
import DesktopIcon from '../assets/desktop.svg?component';
import basicEmitter from '../emitters/basicEmitter.ts';
import CountupClock from '../components/CountupClock.vue';
import { getMyMiningSeats } from '../stores/myMiningSeats.ts';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import relativeTime from 'dayjs/plugin/relativeTime';
import { getConfig } from '../stores/config.ts';
import { getServerApiClient } from '../stores/server.ts';
import InstallProgress from '../components/InstallProgress.vue';
import Spinner from '../components/Spinner.vue';
import AlertIcon from '../assets/alert.svg?component';

dayjs.extend(relativeTime);
dayjs.extend(utc);

const config = getConfig();
const myMiningSeats = getMyMiningSeats();
const serverApiClient = getServerApiClient();

const rootRef = Vue.ref<HTMLElement>();

const serverInstallStatusLabel = Vue.computed(() => {
  if (config.serverInstaller.errorType) {
    return config.isServerInstalled ? 'Update Failed' : 'Install Failed';
  }
  return config.isServerInstalled ? 'Updating' : 'Installing';
});

// Expose the root element to parent components
defineExpose({
  $el: rootRef,
});

const lastBitcoinActivityAt = Vue.computed(() => {
  const lastActivity = myMiningSeats.serverState.bitcoinBlocksLastUpdatedAt;
  return lastActivity ? dayjs.utc(lastActivity).local() : null;
});

const lastArgonActivityAt = Vue.computed(() => {
  const lastActivity = myMiningSeats.serverState.argonBlocksLastUpdatedAt;
  return lastActivity ? dayjs.utc(lastActivity).local() : null;
});

const lastUpdatedAt = Vue.computed(() => {
  const times = [lastBitcoinActivityAt.value, lastArgonActivityAt.value].filter(Boolean);
  if (times.length === 0) return null;
  return times.reduce((latest, current) => (current && current.isAfter(latest) ? current : latest));
});

function openServerOverlay() {
  basicEmitter.emit('openServerOverlay');
}

function openServerConnectPanel() {
  basicEmitter.emit('openServerConnectPanel');
}
</script>

<style scoped>
@reference "../main.css";

.server-status-spinner {
  @apply left-0 mr-0 h-4 min-h-4 w-4 min-w-4;
  border-width: 2px;
}

[data-reka-collection-item] {
  @apply cursor-pointer pr-3 text-right focus:outline-none;

  &[data-disabled] {
    opacity: 0.3;
    pointer-events: none;
  }
  [ItemWrapper] {
    @apply font-bold whitespace-nowrap text-gray-900;
  }
}

.plugin-connecting {
  animation: plugin-connecting-fade 1s ease-in-out infinite;
}

@keyframes plugin-connecting-fade {
  0% {
    opacity: 0.25;
  }
  50% {
    opacity: 1;
  }
  100% {
    opacity: 0.25;
  }
}

.connecting-dots {
  display: inline-block;
  overflow: hidden;
  vertical-align: bottom;
  width: 0;
  animation: connecting-dots 1.5s steps(3, end) infinite;
}

@keyframes connecting-dots {
  0% {
    width: 0;
  }
  60% {
    width: 100%;
  }
  100% {
    width: 0;
  }
}
</style>
