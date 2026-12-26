<!-- prettier-ignore -->
<template>
  <DialogRoot class="absolute inset-0 z-10" :open="isOpen">
    <DialogPortal>
      <DialogOverlay asChild>
        <BgOverlay :style="{ zIndex: overlayZIndex.backdropZIndex }" @close="closeOverlay" />
      </DialogOverlay>

      <DialogContent asChild @escapeKeyDown="closeOverlay" :aria-describedby="undefined" :style="{ zIndex: overlayZIndex.contentZIndex }">
        <div
          class="ConnectOverlay absolute flex flex-col border text-left transition-all focus:outline-none"
          :class="{
            'top-1/2 left-1/2 h-160 max-h-[85vh] w-240 max-w-[calc(100vw-3rem)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-lg border-black/40 bg-white shadow-2xl': isReplacement,
            'inner-input-shadow bg-argon-menu-bg top-[40px] right-3 bottom-3 left-3 overflow-auto rounded-md border-black/30': !isReplacement,
          }"
          :style="{ boxShadow: isReplacement ? '' : '0 -1px 2px 0 rgba(0, 0, 0, 0.1), inset 0 2px 0 rgba(255, 255, 255, 1)' }"
        >
          <header v-if="isReplacement" class="z-20 mx-2 flex shrink-0 items-center justify-between gap-x-3 border-b border-slate-300 pt-5 pb-3 pr-3 pl-2 text-2xl font-bold text-slate-800/70 select-none">
            <DialogTitle class="sr-only">Replace Server</DialogTitle>
            <ServerReplacementSteps stage="setup" :isWorking="isSaving" />
            <button @click="closeOverlay" aria-label="Close" class="z-10 flex h-[34px] w-[34px] shrink-0 cursor-pointer items-center justify-center rounded-md border border-slate-400/60 text-sm/6 font-semibold hover:border-slate-500/60 hover:bg-[#f1f3f7] focus:outline-none">
              <XMarkIcon class="pointer-events-none h-5 w-5 stroke-4 text-[#B74CBA]" />
            </button>
          </header>
          <TabsRoot
            class="flex h-full w-full flex-col"
            :class="{ 'min-h-0': isReplacement }"
            :model-value="selectedTab"
            @update:modelValue="selectedTab = $event"
          >
            <div class="flex h-full w-full flex-col px-4" :class="{ 'min-h-0': isReplacement }">
              <h2
                class="relative flex shrink-0 flex-row text-left font-bold whitespace-nowrap text-[#672D73]"
                :class="{ 'px-5 pt-3 text-base': isReplacement, 'server-connection-heading pt-5 pb-4 pl-3 text-3xl': !isReplacement }"
                :style="{ boxShadow: isReplacement ? '' : '0 1px 4px rgba(0, 0, 0, 0.1)' }">
                <DialogTitle v-if="!isReplacement" as="div" class="relative z-10 w-1/3 min-w-fit pr-10">Connect a Cloud Machine</DialogTitle>
                <TabsList
                  :class="{
                    'w-full gap-5 border-b border-gray-300': isReplacement,
                    '-ml-3 w-1/3 min-w-fit divide-x divide-slate-400/60 rounded-lg border border-slate-400/60 text-slate-400/80': !isReplacement,
                  }"
                  class="relative flex text-base"
                >
                  <TabsTrigger
                    v-if="isReplacement && config.serverDetails.type === ServerType.DigitalOcean"
                    value="existingDigitalOcean"
                    class="data-[state=active]:border-argon-600 data-[state=active]:text-argon-700 cursor-pointer border-b-3 border-transparent px-1 pb-2 font-semibold text-slate-500 outline-none select-none data-[state=active]:font-bold"
                  >
                    Existing DigitalOcean
                  </TabsTrigger>
                  <TabsTrigger
                    :class="{
                      'data-[state=active]:border-argon-600 data-[state=active]:text-argon-700 border-b-3 border-transparent px-1 pb-2 font-semibold text-slate-500': isReplacement,
                      'hover:text-argon-700/60 data-[state=active]:text-argon-600 flex flex-1 items-center justify-center rounded-tl-md px-5 leading-none': !isReplacement,
                    }"
                    class="cursor-pointer outline-none select-none data-[state=active]:font-bold"
                    value="digitalOcean">
                    <template v-if="isReplacement && config.serverDetails.type === ServerType.DigitalOcean">New DigitalOcean Account</template>
                    <template v-else>Digital Ocean</template>
                  </TabsTrigger>
                  <TabsTrigger
                    data-testid="ServerConnectPanel.selectedTab='local'"
                    :class="{
                      'data-[state=active]:border-argon-600 data-[state=active]:text-argon-700 border-b-3 border-transparent px-1 pb-2 font-semibold text-slate-500': isReplacement,
                      'hover:text-argon-700/60 data-[state=active]:text-argon-600 flex flex-1 items-center justify-center rounded-tl-md px-5 leading-none': !isReplacement,
                    }"
                    class="cursor-pointer outline-none select-none data-[state=active]:font-bold"
                    value="localComputer">
                    Local Computer
                  </TabsTrigger>
                  <TabsTrigger
                    :class="{
                      'data-[state=active]:border-argon-600 data-[state=active]:text-argon-700 border-b-3 border-transparent px-1 pb-2 font-semibold text-slate-500': isReplacement,
                      'hover:text-argon-700/60 data-[state=active]:text-argon-600 flex flex-1 items-center justify-center rounded-tl-md px-5 leading-none': !isReplacement,
                    }"
                    class="cursor-pointer outline-none select-none data-[state=active]:font-bold"
                    value="customServer">
                    Custom Server
                  </TabsTrigger>
                </TabsList>
                <div
                  v-if="!isReplacement"
                  @click="closeOverlay"
                  class="absolute top-[22px] right-[0px] z-10 flex h-[30px] w-[30px] cursor-pointer items-center justify-center rounded-md border border-slate-400/60 text-sm/6 font-semibold hover:border-slate-500/70 hover:bg-[#D6D9DF] focus:outline-none">
                  <XMarkIcon class="h-5 w-5 stroke-4 text-[#B74CBA]" />
                </div>
              </h2>


              <div MainContent class="relative flex grow flex-col" :class="{ 'min-h-0 overflow-y-auto': isReplacement }">
                <TabsContent v-if="isReplacement && config.serverDetails.type === ServerType.DigitalOcean" value="existingDigitalOcean" class="mx-5 flex grow flex-col p-3">
                  <DigitalOcean ref="existingDigitalOceanRef" mode="existing" @ready="isExistingDigitalOceanReady = $event" />
                </TabsContent>
                <TabsContent value="digitalOcean" class="mx-5 flex grow flex-col p-3">
                  <DigitalOcean ref="digitalOceanRef" :mode="isReplacement ? 'new' : 'setup'" @ready="updateDigitalOceanStatus" />
                </TabsContent>

                <TabsContent value="localComputer" class="grow">
                  <LocalComputer ref="localComputerRef" :compact="isReplacement" @ready="updateLocalComputerStatus" />
                </TabsContent>

                <TabsContent value="customServer">
                  <CustomServer ref="customServerRef" @ready="updateCustomServerStatus" />
                </TabsContent>
              </div>

              <div class="mx-4 flex shrink-0 flex-row justify-end space-x-4 rounded-b-lg border-t border-slate-300 py-4">
                <div v-if="serverAddError" class="flex grow items-center rounded-md bg-red-200 p-2 pl-4">
                  <div class="flex">
                    <div class="shrink-0">
                      <ExclamationTriangleIcon class="size-5 text-red-400" aria-hidden="true" />
                    </div>
                    <div class="ml-3 text-sm font-medium text-red-800">
                      {{ serverAddError }}
                    </div>
                  </div>
                </div>
                <button
                  @click="closeOverlay"
                  class="border-argon-button/50 cursor-pointer rounded-md border px-7 py-1 text-xl font-bold text-gray-500">
                  <span>Close</span>
                </button>
                <button
                  @click="connect"
                  :disabled="!isReadyToConnect()"
                  class="bg-argon-button rounded-md px-7 py-1 text-xl font-bold text-white"
                  :class="[isReadyToConnect() ? 'cursor-pointer' : 'cursor-default bg-[#A600D4]/50 opacity-30']">
                  <template v-if="isReplacement">
                    <span v-if="!isSaving">Setup Backup</span>
                    <span v-else>Setting Up Backup Server...</span>
                  </template>
                  <template v-else-if="selectedTab === 'digitalOcean'">
                    <span v-if="!isSaving">Connect Digital Ocean</span>
                    <span v-else>Connecting Digital Ocean...</span>
                  </template>
                  <template v-else-if="selectedTab === 'localComputer'">
                    <span v-if="!isSaving">Connect Local Computer</span>
                    <span v-else>Connecting Local Computer...</span>
                  </template>
                  <template v-else-if="selectedTab === 'customServer'">
                    <span v-if="!isSaving">Connect Custom Server</span>
                    <span v-else>Connecting Custom Server...</span>
                  </template>
                </button>
              </div>
            </div>
          </TabsRoot>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import { ServerType, type IConfigServerAdd } from '../interfaces/IConfig.ts';
import * as Vue from 'vue';
import basicEmitter from '../emitters/basicEmitter.ts';
import { getConfig } from '../stores/config.ts';
import BgOverlay from '../components/BgOverlay.vue';
import { ExclamationTriangleIcon } from '@heroicons/vue/20/solid';
import { XMarkIcon } from '@heroicons/vue/24/outline';
import {
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  TabsContent,
  TabsList,
  TabsRoot,
  TabsTrigger,
} from 'reka-ui';
import DigitalOcean from './server-connect/DigitalOcean.vue';
import LocalComputer from './server-connect/LocalComputer.vue';
import CustomServer from './server-connect/CustomServer.vue';
import ServerReplacementSteps from '../components/ServerReplacementSteps.vue';
import { getAccountSecurity } from '../stores/wallets.ts';
import { getInstaller } from '../stores/startup.ts';
import { provideOverlayContentZIndex, useOverlayZIndex } from '../overlays/helpers/OverlayZIndex.ts';

const config = getConfig();
const installer = getInstaller();

const isOpen = Vue.ref(false);
const isLoaded = Vue.ref(false);
const isSaving = Vue.ref(false);
const overlayZIndex = useOverlayZIndex(() => isOpen.value);
provideOverlayContentZIndex(Vue.toRef(overlayZIndex, 'contentZIndex'));

const selectedTab = Vue.ref('digitalOcean');
const serverAddError = Vue.ref('');
const connectionPurpose = Vue.ref<'replacement'>();
const isReplacement = Vue.computed(() => connectionPurpose.value === 'replacement');

const digitalOceanRef = Vue.ref<InstanceType<typeof DigitalOcean>>();
const existingDigitalOceanRef = Vue.ref<InstanceType<typeof DigitalOcean>>();
const localComputerRef = Vue.ref<InstanceType<typeof LocalComputer>>();
const customServerRef = Vue.ref<InstanceType<typeof CustomServer>>();

const isDigitalOceanReady = Vue.ref(false);
const isExistingDigitalOceanReady = Vue.ref(false);
const isLocalComputerReady = Vue.ref(false);
const isCustomServerReady = Vue.ref(false);

function open(purpose?: 'replacement') {
  connectionPurpose.value = purpose;
  isOpen.value = true;
  isLoaded.value = true;
  serverAddError.value = '';

  if (config.serverAdd?.localComputer) {
    selectedTab.value = 'localComputer';
  } else if (config.serverAdd?.customServer) {
    selectedTab.value = 'customServer';
  } else if (isReplacement.value && config.serverDetails.type === ServerType.DigitalOcean) {
    selectedTab.value = 'existingDigitalOcean';
  } else {
    selectedTab.value = 'digitalOcean';
  }
}
basicEmitter.on('openServerConnectPanel', open);
Vue.onBeforeUnmount(() => basicEmitter.off('openServerConnectPanel', open));

const closeOverlay = () => {
  isOpen.value = false;
  isLoaded.value = false;
};

function updateDigitalOceanStatus(isReady: boolean) {
  isDigitalOceanReady.value = isReady;
}

function updateLocalComputerStatus(isReady: boolean) {
  isLocalComputerReady.value = isReady;
}

function updateCustomServerStatus(isReady: boolean) {
  isCustomServerReady.value = isReady;
  serverAddError.value = '';
}

function isReadyToConnect() {
  if (selectedTab.value === 'existingDigitalOcean' && !isExistingDigitalOceanReady.value) return false;
  if (selectedTab.value === 'digitalOcean' && !isDigitalOceanReady.value) return false;
  if (selectedTab.value === 'localComputer' && !isLocalComputerReady.value) return false;
  if (selectedTab.value === 'customServer' && !isCustomServerReady.value) return false;
  return !isSaving.value;
}

async function connect() {
  const purpose = connectionPurpose.value;
  isSaving.value = true;
  serverAddError.value = '';
  let serverAdd: IConfigServerAdd;

  try {
    let apiKey: string | undefined;
    if (selectedTab.value === 'digitalOcean' || selectedTab.value === 'existingDigitalOcean') {
      const provider = selectedTab.value === 'existingDigitalOcean' ? existingDigitalOceanRef : digitalOceanRef;
      apiKey = await provider.value!.connect();
      serverAdd = { digitalOcean: {} };
    } else if (selectedTab.value === 'localComputer') {
      serverAdd = { localComputer: await localComputerRef.value!.connect() };
    } else {
      serverAdd = { customServer: await customServerRef.value!.connect() };
    }

    if (purpose === 'replacement') {
      if (serverAdd.digitalOcean) {
        const enteredApiKey = apiKey;
        if (enteredApiKey) {
          await getAccountSecurity().request('save your DigitalOcean credentials', async authentication => {
            try {
              await config.saveDigitalOceanApiKey(enteredApiKey, authentication);
            } finally {
              delete authentication.passcode;
            }
          });
        }
      }
    } else {
      await installer.connect(serverAdd, getAccountSecurity(), apiKey);
    }
  } catch (error: any) {
    serverAddError.value = error.message;
    throw error;
  } finally {
    isSaving.value = false;
  }

  closeOverlay();
  if (purpose === 'replacement') basicEmitter.emit('openReplaceServerOverlay', serverAdd);
  else openServerOverlay();
}

function openServerOverlay() {
  basicEmitter.emit('openServerOverlay');
}

Vue.watch(selectedTab, () => {
  serverAddError.value = '';
});
</script>

<style scoped>
@reference "../main.css";

.ConnectOverlay {
  .server-connection-heading {
    position: relative;
    &:before {
      @apply from-argon-menu-bg bg-gradient-to-r to-transparent;
      content: '';
      display: block;
      width: 30px;
      position: absolute;
      z-index: 1;
      left: -5px;
      top: 0;
      bottom: -5px;
    }
    &:after {
      @apply from-argon-menu-bg bg-gradient-to-l to-transparent;
      content: '';
      display: block;
      width: 30px;
      position: absolute;
      z-index: 1;
      right: -5px;
      top: 0;
      bottom: -5px;
    }
  }
}
</style>
