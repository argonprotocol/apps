<!-- prettier-ignore -->
<template>
  <div v-if="config.isServerAdded" ref="rootRef">
    <NavigationMenuItem value="server" class="pointer-events-auto">
      <NavigationMenuTrigger
        aria-label="Server status and details"
        @click="openServerOverlay"
        :aria-busy="isUpdating || servers.isRestarting"
        :class="{
          'text-amber-600': needsAttention,
          'text-argon-600/70': !needsAttention && isUpdating,
          'text-slate-500': !needsAttention && !isUpdating,
        }"
        class="-my-1 flex h-7 cursor-pointer items-center justify-center gap-x-1 rounded px-1 hover:bg-slate-400/10 focus-visible:outline-2 focus-visible:outline-slate-400 data-[state=open]:bg-slate-400/10"
      >
        <CloudServerOutlineIcon :class="{ 'animate-pulse': servers.isRestarting }" class="h-4 w-auto shrink-0" aria-hidden="true" />
        <span v-if="servers.isRestarting" class="sr-only">Rebooting…</span>
        <span v-else-if="needsAttention || isUpdating" class="flex flex-col">
          <span v-if="needsAttention" class="text-xs font-semibold">ATTENTION</span>
          <span v-else class="text-xs font-semibold">
            <template v-if="hasPendingReplacement">REPLACING</template>
            <template v-else-if="config.isServerInstalled">UPDATING</template>
            <template v-else>INSTALLING</template>
          </span>
          <ProgressBar
            v-if="isUpdating"
            :progress="installationProgress"
            :showLabel="false"
            aria-hidden="true"
            class="server-update-progress mt-0.5 h-1 w-full shrink-0 rounded-full border-0 bg-current/15 shadow-none!"
          />
        </span>
        <span v-if="isUpdating" class="sr-only">{{ Math.round(installationProgress) }}% complete.</span>
      </NavigationMenuTrigger>

      <NavigationMenuContent
        class="data-[motion=from-start]:animate-enterFromLeft data-[motion=from-end]:animate-enterFromRight data-[motion=to-start]:animate-exitToLeft data-[motion=to-end]:animate-exitToRight absolute top-0 left-0 w-full sm:w-auto"
      >
          <div class="max-h-[calc(100vh-10rem)] overflow-y-auto w-fit bg-argon-menu-bg flex shrink flex-col rounded p-1 text-sm/6 font-semibold text-gray-900 shadow-lg ring-1 ring-gray-900/20">
            <header class="-mx-1 mt-3 flex items-center justify-between gap-5 border-b border-slate-300/50 px-7 pb-3 text-slate-700">
              <span>
                <template v-if="config.serverDetails.type === ServerType.LocalComputer">Local Docker · </template>
                <template v-else-if="config.serverDetails.type === ServerType.DigitalOcean">DigitalOcean · </template>
                <template v-else>Custom server · </template>
                {{ config.serverDetails.ipAddress }}<template v-if="config.serverDetails.gatewayPort && config.serverDetails.gatewayPort !== 443">:{{ config.serverDetails.gatewayPort }}</template>
              </span>
            </header>
            <div v-if="servers.isRestarting" role="status" class="-mx-1 flex items-center gap-3 border-b border-slate-300/70 bg-slate-50 px-7 py-3 font-normal text-slate-700">
              <Spinner class="mr-0! h-4! min-h-4! w-4! min-w-4! shrink-0 border-2!" aria-hidden="true" />
              <span v-if="maintenance.status?.rebootRequired">Rebooting to finish installing system updates…</span>
              <span v-else>Rebooting the server…</span>
            </div>
            <ServerReplacementProgress
              v-else-if="config.experimental.serverMaintenance && hasPendingReplacement"
              :showAction="false"
              class="-mx-1 px-7 py-3"
            />
            <div v-else-if="servers.automaticRebootError || (config.experimental.serverMaintenance && maintenance.requiresReplacement)" role="alert" class="-mx-1 flex items-start gap-3 border-b border-yellow-400/70 bg-yellow-100 px-7 py-3 font-normal text-yellow-900">
              <AlertIcon class="mt-1 h-4 shrink-0 text-yellow-700" />
              <div class="grow whitespace-nowrap">
                <p v-if="servers.automaticRebootError" class="max-w-sm whitespace-normal">{{ servers.automaticRebootError }}</p>
                <template v-if="config.experimental.serverMaintenance">
                  <p v-if="maintenance.status?.support === 'ended'">Standard OS support has ended.</p>
                  <p v-else-if="maintenance.status?.support === 'ending'">Standard OS support ends {{ maintenance.status.standardSupportEndsAt }}.</p>
                </template>
              </div>
              <button @click="openServerOverlay" class="shrink-0 cursor-pointer font-semibold hover:underline" type="button">Review</button>
            </div>
            <div v-else-if="maintenance.rebootRequired" role="status" class="-mx-1 border-b border-slate-300/70 bg-slate-50 px-7 py-3 font-normal text-slate-700">
              Reboot required. Will reboot automatically.
            </div>
            <ServerReplacementProgress
              v-if="config.serverReplacement?.phase === 'complete' && !servers.isRestarting"
              :showAction="false"
              class="-mx-1 px-7 py-3"
            />
            <div v-if="!serverApiClient.canAccessServer" class="w-80 px-5 py-4 font-light">
              Server management is unavailable in readonly mode.
            </div>

            <div v-else-if="config.isServerInstalling || config.serverInstaller.errorType" class="px-3 py-1 w-120 text-black/30">
              <InstallProgress />
              <div class="border-t border-dashed border-slate-300 py-1">
                <NavigationMenuLink asChild>
                <button @click="openServerOverlay" class="mt-2 text-base py-1.5 px-5 text-white bg-argon-600 border border-argon-700 hover:inner-button-shadow hover:bg-argon-700 rounded-md w-full cursor-pointer">
                  Open Server Overlay
                </button>
                </NavigationMenuLink>
              </div>
            </div>

            <div v-else-if="lastUpdatedAt">
              <div class="text-argon-600 flex flex-col px-3 py-3">
                <div class="flex flex-row items-stretch px-5 text-center">
                  <div class="flex flex-1 flex-col gap-x-2 whitespace-nowrap">
                    <div>Last Bitcoin Block</div>
                    <CountupClock as="span" :time="lastBitcoinActivityAt" v-slot="{ hours, minutes, seconds, isNull }" class="font-mono text-lg opacity-50">
                      <template v-if="hours">{{ hours }}h, </template>
                      <template v-if="minutes || hours">{{ minutes }}m{{ !isNull && !hours ? ', ' : '' }}</template>
                      <template v-if="!isNull && !hours">{{ seconds }}s ago</template>
                      <template v-else-if="isNull">-- ----</template>
                    </CountupClock>
                  </div>
                  <div class="w-px self-stretch bg-slate-500/30 mx-7"></div>
                  <div class="flex flex-1 flex-col gap-x-2 whitespace-nowrap">
                    <div>Last Argon Block</div>
                    <CountupClock as="span" :time="lastArgonActivityAt" v-slot="{ hours, minutes, seconds, isNull }" class="font-mono text-lg opacity-50">
                      <template v-if="hours">{{ hours }}h, </template>
                      <template v-if="minutes || hours">{{ minutes }}m{{ !isNull && !hours ? ', ' : '' }}</template>
                      <template v-if="!isNull && !hours">{{ seconds }}s ago</template>
                      <template v-else-if="isNull">-- ----</template>
                    </CountupClock>
                  </div>
                </div>
                <NavigationMenuLink asChild>
                <button
                  type="button"
                  @click="openServerOverlay"
                  class="text-md py-2 px-5 mt-3 text-white bg-argon-600 border border-argon-700 hover:inner-button-shadow rounded-md w-full cursor-pointer"
                >
                  Open Cloud Machine
                </button>
                </NavigationMenuLink>
              </div>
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
import AlertIcon from '../assets/alert.svg?component';
import basicEmitter from '../emitters/basicEmitter.ts';
import CountupClock from '../components/CountupClock.vue';
import { getMyMiningSeats } from '../stores/myMiningSeats.ts';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import relativeTime from 'dayjs/plugin/relativeTime';
import { getConfig } from '../stores/config.ts';
import { getServerApiClient } from '../stores/server.ts';
import InstallProgress from '../components/InstallProgress.vue';
import ProgressBar from '../components/ProgressBar.vue';
import Spinner from '../components/Spinner.vue';
import ServerReplacementProgress from '../components/ServerReplacementProgress.vue';
import { InstallStepStatus, ServerType } from '../interfaces/IConfig.ts';
import { stepLabels } from '../lib/InstallerStep.ts';
import { InstallStepStatusType } from '../lib/ServerAdmin.ts';
import { getInstaller, getServerMaintenance, getServers } from '../stores/startup.ts';

dayjs.extend(relativeTime);
dayjs.extend(utc);

const config = getConfig();
const myMiningSeats = getMyMiningSeats();
const serverApiClient = getServerApiClient();
const installer = getInstaller();
const maintenance = getServerMaintenance();
const servers = getServers();
const hasPendingReplacement = Vue.computed(
  () => !!config.serverReplacement && config.serverReplacement.phase !== 'complete',
);

const rootRef = Vue.ref<HTMLElement>();

const isUpdating = Vue.computed(() => {
  if (servers.isRestarting) return false;
  if (config.serverInstaller.errorType) return false;
  if (config.experimental.serverMaintenance && hasPendingReplacement.value) {
    if (servers.replacementError) return false;
    return config.serverReplacement?.phase === 'installing' || servers.isRunning || installer.isRunning;
  }
  return config.isServerInstalling || installer.isRunning;
});

const needsAttention = Vue.computed(() => {
  if (servers.isRestarting) return false;
  if (config.serverInstaller.errorType) return true;
  if (servers.automaticRebootError) return true;
  if (!config.experimental.serverMaintenance) return false;
  if (!hasPendingReplacement.value) return maintenance.requiresReplacement;
  return !!servers.replacementError || !isUpdating.value;
});

const installationProgress = Vue.computed(() => {
  if (config.experimental.serverMaintenance && hasPendingReplacement.value) {
    const completed = stepLabels.filter(step => servers.replacementSteps[step.key] === InstallStepStatusType.Finished);
    return (completed.length * 100) / stepLabels.length;
  }
  let totalProgress = 0;
  for (const { key } of stepLabels) {
    const step = config.serverInstaller[key];
    if (step.status === InstallStepStatus.Completed) {
      totalProgress += 100;
    } else if (step.status !== InstallStepStatus.Pending) {
      totalProgress += step.progress;
    }
  }
  return Math.min(100, Math.max(0, totalProgress / stepLabels.length));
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
</script>

<style scoped>
@reference "../main.css";

.server-update-progress.ProgressBar :deep([Bar]) {
  background: currentColor;
  border: 0;
}

.server-update-progress.ProgressBar :deep([Bar]::after) {
  display: none;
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
