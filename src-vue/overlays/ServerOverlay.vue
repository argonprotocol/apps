<!-- prettier-ignore -->
<template>
  <OverlayBase :isOpen="isOpen" :showGoBack="canNavigate && page !== 'overview'" @goBack="page = 'overview'" @close="closeOverlay" @pressEsc="closeOverlay" class="w-7/12">
    <template #title>
      <div class="text-2xl font-bold grow">{{ overlayTitle }}</div>
    </template>
    <template #actions="{ floatingZIndex }">
      <DropdownMenuRoot v-if="canNavigate" v-model:open="isActionsMenuOpen" :modal="false">
        <DropdownMenuTrigger NotDraggable aria-label="Server options" class="z-10 flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-md border border-slate-400/60 text-sm/6 font-semibold text-[#B74CBA] hover:border-slate-500/60 hover:bg-[#f1f3f7] focus:outline-none">
          <MoreIcon class="h-5 w-5" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent align="end" :alignOffset="-8" :sideOffset="4" :collisionPadding="24" :style="{ zIndex: floatingZIndex }" class="bg-argon-menu-bg flex min-w-48 flex-col rounded p-1 text-sm/6 text-gray-900 shadow-lg ring-1 ring-gray-900/20">
            <DropdownMenuItem @select="page = 'server-diagnostics'" class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none">
              Run Server Diagnostics
              <DiagnosticIcon class="size-4 opacity-70" aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuItem @select="page = 'debug-package'" class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none">
              Download Debugging Package
              <DebugIcon class="size-4 opacity-70" aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuItem v-if="serverDetails.sshUser" @select="page = 'ssh'" :disabled="!walletKeys.canAccessServer" class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none data-[disabled]:pointer-events-none data-[disabled]:text-gray-400">
              SSH Access to Your Server
              <CommandLineIcon class="size-4 opacity-70" aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuSeparator class="my-1 h-px bg-slate-400/30" />
            <DropdownMenuItem @select="page = 'options-for-restart'" class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none">
              Advanced Restart
              <RestartIcon class="size-4 opacity-70" aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuItem @select="restartHost" :disabled="installer.isRunning || servers.isRunning || servers.isRestarting || !walletKeys.canAccessServer" class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none data-[disabled]:pointer-events-none data-[disabled]:text-gray-400">
              Reboot Server
              <PowerIcon class="size-4" aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuItem v-if="config.experimental.serverMaintenance || config.serverReplacement" @select="closeOverlay(); basicEmitter.emit('openReplaceServerOverlay')" :disabled="!config.serverReplacement && (installer.isRunning || servers.isRunning || servers.isRestarting || !config.isServerInstalled)" class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none data-[disabled]:pointer-events-none data-[disabled]:text-gray-400">
              <template v-if="config.serverReplacement?.phase === 'complete'">Finish Replacement</template>
              <template v-else-if="config.serverReplacement?.phase === 'ready'">Activate New Server</template>
              <template v-else-if="replacementIsWorking">View Progress</template>
              <template v-else-if="config.serverReplacement">Continue Replacement</template>
              <template v-else>Replace Server</template>
              <ServerReplaceIcon class="size-4 opacity-70" aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuArrow :width="22" :height="12" class="fill-argon-menu-bg stroke-gray-300" />
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
    </template>
    <div class="px-6 py-4 text-lg font-medium text-gray-700">
      <header v-if="isLoaded && canNavigate && page === 'overview'" class="-mx-6 border-b border-slate-300/50 px-6 pb-3">
        <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span class="font-semibold">
            <template v-if="serverDetails.type === ServerType.LocalComputer">Local Docker</template>
            <template v-else-if="serverDetails.type === ServerType.DigitalOcean">DigitalOcean server</template>
            <template v-else>Custom server</template>
          </span>
          <span aria-hidden="true" class="text-gray-400">·</span>
          <span class="font-light text-gray-500">{{ serverDetails.ipAddress || '--' }}</span>
          <span aria-hidden="true" class="text-gray-400">·</span>
          <ServerMaintenancePopover @troubleshoot="isActionsMenuOpen = true" @replace="closeOverlay(); basicEmitter.emit('openReplaceServerOverlay')">
            <button type="button" class="hover:text-argon-600 inline-flex cursor-pointer items-center gap-1 font-light text-gray-500">
              {{ maintenance.status?.osName ?? 'OS unavailable' }}
              <template v-if="!servers.isRestarting">
                <PowerIcon v-if="maintenance.rebootRequired" class="reboot-needed-icon text-argon-600 size-4 motion-safe:animate-pulse" aria-hidden="true" />
                <ShieldExclamationIcon v-else-if="maintenance.status?.support === 'ended'" class="size-4 text-amber-600" aria-hidden="true" />
                <ShieldCheckIcon v-else-if="maintenance.status?.support === 'supported' || maintenance.status?.support === 'ending'" class="text-argon-600 size-4" aria-hidden="true" />
              </template>
            </button>
          </ServerMaintenancePopover>
        </div>
      </header>
      <template v-if="canNavigate && page === 'overview'">
        <div v-if="servers.isRestarting" role="status" class="-mx-6 flex items-center gap-3 border-b border-slate-300/70 bg-slate-50 px-6 py-3 text-base font-normal text-slate-700">
          <Spinner class="mr-0! h-4! min-h-4! w-4! min-w-4! shrink-0 border-2!" aria-hidden="true" />
          <span v-if="maintenance.status?.rebootRequired">Rebooting to finish installing system updates…</span>
          <span v-else>Rebooting the server…</span>
        </div>
        <ServerReplacementProgress
          v-else-if="config.experimental.serverMaintenance && hasPendingReplacement"
          @open="closeOverlay(); basicEmitter.emit('openReplaceServerOverlay')"
          class="-mx-6 px-6 py-3 text-base"
        />
        <div v-else-if="servers.automaticRebootError || (config.experimental.serverMaintenance && maintenance.requiresReplacement)" role="alert" class="-mx-6 flex items-center gap-3 border-b border-yellow-400/70 bg-yellow-100 px-6 py-3 text-base font-normal text-yellow-900">
          <AlertIcon class="h-4 shrink-0 text-yellow-700" />
          <div class="grow space-y-1">
            <p v-if="servers.automaticRebootError">{{ servers.automaticRebootError }}</p>
            <template v-if="config.experimental.serverMaintenance">
              <p v-if="maintenance.status?.support === 'ended'">Standard OS support has ended. Replace this server to move to a supported OS.</p>
              <p v-else-if="maintenance.status?.support === 'ending'">Standard OS support ends {{ maintenance.status.standardSupportEndsAt }}. Prepare a replacement server.</p>
            </template>
          </div>
          <button v-if="servers.automaticRebootError" @click="isActionsMenuOpen = true" class="cursor-pointer font-semibold hover:underline" type="button">Troubleshoot</button>
          <button v-else @click="closeOverlay(); basicEmitter.emit('openReplaceServerOverlay')" class="shrink-0 cursor-pointer font-semibold hover:underline" type="button">Replace Server</button>
        </div>
        <div v-else-if="maintenance.rebootRequired" role="status" class="-mx-6 border-b border-slate-300/70 bg-slate-50 px-6 py-3 text-base font-normal text-slate-700">
          Reboot required. Will reboot automatically.
        </div>
        <ServerReplacementProgress
          v-if="config.serverReplacement?.phase === 'complete' && !servers.isRestarting"
          @open="closeOverlay(); basicEmitter.emit('openReplaceServerOverlay')"
          class="-mx-6 px-6 py-3 text-base"
        />
      </template>
      <div v-if="overlayMode === 'loading'" class="text-center">
        Loading
      </div>
      <div v-else-if="overlayMode === 'installing'">
        <p v-if="config.isServerInstalled" class="pt-2 pb-5 font-light">
          We are updating the bot program on your {{ serverIdentity() }}. This will only
          take a few minutes to complete. Please do not close this app until it is finished.
        </p>
        <p v-else class="pt-1 pb-6 font-light leading-6">
          We are verifying and setting up your {{ serverIdentity() }}. This may take several
          hours to complete. You can close this overlay and app without affecting the installation process.
        </p>
        <div class="border-t border-dashed border-slate-300 text-black/40">
          <InstallProgress />
        </div>
        <div class="border-t border-dashed border-slate-300">
          <button @click="closeOverlay" class="text-argon-700 border border-argon-600/50 rounded w-full py-2 mt-5 text-center cursor-pointer">
            Close Overlay
          </button>
        </div>
      </div>

      <div v-else-if="overlayMode === 'error'">
        <p class="pt-3 pb-3 font-light">
          There was an error setting up your {{ serverType() }} server. See below for details.
        </p>
        <div class="border-t border-dashed border-slate-300 text-black/40">
          <InstallProgress />
        </div>
      </div>

      <ServerDiagnostics v-else-if="page === 'server-diagnostics'" />
      <DebugPackage v-else-if="page === 'debug-package'" />
      <SSHAccess v-else-if="page === 'ssh'" />
      <AdvancedRestart v-else-if="page === 'options-for-restart'" />

      <div v-else>
        <p class="pt-2 pb-4 font-light" v-if="overlayMode === 'installComplete'">
          Installation is complete. Your {{ serverIdentity() }} is online.
        </p>

        <div class="grid grid-cols-2 py-2">
          <BitcoinBlocksOverlay position="left">
            <div StatsBox class="relative flex w-full min-w-0 cursor-pointer flex-col items-center gap-1 px-3 pt-4 pb-7 text-center hover:bg-slate-50">
              <span aria-hidden="true" class="absolute inset-y-4 right-0 w-px bg-slate-300/50" />
              <span aria-hidden="true" class="absolute inset-x-4 bottom-0 h-px bg-slate-300/50" />
              <div class="text-lg font-semibold uppercase tracking-wide text-slate-500">Bitcoin</div>
              <div class="text-base font-normal whitespace-nowrap text-gray-500">
                Last block
                <CountupClock as="span" :time="lastBitcoinActivityAt" v-slot="{ hours, minutes, seconds, isNull }">
                  <template v-if="isNull">--</template>
                  <template v-else-if="hours">{{ hours }}h ago</template>
                  <template v-else-if="minutes">{{ minutes }}m ago</template>
                  <template v-else>{{ seconds }}s ago</template>
                </CountupClock>
              </div>
              <span DetailsHint class="text-slate-400 pointer-events-none absolute bottom-1 text-sm font-normal opacity-0 transition-opacity">Click for details</span>
            </div>
          </BitcoinBlocksOverlay>

          <ArgonBlocksOverlay position="left">
            <div StatsBox class="relative flex w-full min-w-0 cursor-pointer flex-col items-center gap-1 px-3 pt-4 pb-7 text-center hover:bg-slate-50">
              <span aria-hidden="true" class="absolute inset-x-4 bottom-0 h-px bg-slate-300/50" />
              <div class="text-lg font-semibold uppercase tracking-wide text-slate-500">Argon</div>
              <div class="text-base font-normal whitespace-nowrap text-gray-500">
                Last block
                <CountupClock as="span" :time="lastArgonActivityAt" v-slot="{ hours, minutes, seconds, isNull }">
                  <template v-if="isNull">--</template>
                  <template v-else-if="hours">{{ hours }}h ago</template>
                  <template v-else-if="minutes">{{ minutes }}m ago</template>
                  <template v-else>{{ seconds }}s ago</template>
                </CountupClock>
              </div>
              <span DetailsHint class="text-slate-400 pointer-events-none absolute bottom-1 text-sm font-normal opacity-0 transition-opacity">Click for details</span>
            </div>
          </ArgonBlocksOverlay>

          <EthereumSyncPopover position="left">
            <div StatsBox class="relative flex w-full min-w-0 cursor-pointer flex-col items-center gap-1 px-3 pt-4 pb-7 text-center hover:bg-slate-50">
              <span aria-hidden="true" class="absolute inset-y-4 right-0 w-px bg-slate-300/50" />
              <div class="text-lg font-semibold uppercase tracking-wide text-slate-500">Ethereum</div>
              <div class="text-base font-normal whitespace-nowrap text-gray-500">
                <span v-if="ethereumSyncState?.mode === 'error'" class="text-argon-error">Sync error</span>
                <span v-else-if="ethereumSyncState?.mode === 'needsBootstrap'" class="text-amber-700">Setup required</span>
                <span v-else-if="ethereumSyncState?.mode === 'submitting'">Syncing</span>
                <span v-else-if="ethereumSyncState?.mode === 'disabled'">Disabled</span>
                <template v-else>
                  Updated
                  <CountupClock as="span" :time="ethereumSyncLastUpdatedAt" v-slot="{ hours, minutes, seconds, isNull }">
                    <template v-if="isNull">--</template>
                    <template v-else-if="hours">{{ hours }}h ago</template>
                    <template v-else-if="minutes">{{ minutes }}m ago</template>
                    <template v-else>{{ seconds }}s ago</template>
                  </CountupClock>
                </template>
              </div>
              <span DetailsHint class="text-slate-400 pointer-events-none absolute bottom-1 text-sm font-normal opacity-0 transition-opacity">Click for details</span>
            </div>
          </EthereumSyncPopover>

          <BotStatusPopover position="top">
            <div StatsBox class="relative flex w-full min-w-0 cursor-pointer flex-col items-center gap-1 px-3 pt-4 pb-7 text-center hover:bg-slate-50">
              <div class="text-lg font-semibold uppercase tracking-wide text-slate-500">Bot</div>
              <div class="text-base font-normal whitespace-nowrap text-gray-500">
                Last activity
                <CountupClock as="span" :time="botActivityLastUpdatedAt" v-slot="{ hours, minutes, seconds, isNull }">
                  <template v-if="isNull">--</template>
                  <template v-else-if="hours">{{ hours }}h ago</template>
                  <template v-else-if="minutes">{{ minutes }}m ago</template>
                  <template v-else>{{ seconds }}s ago</template>
                </CountupClock>
              </div>
              <span DetailsHint class="text-slate-400 pointer-events-none absolute bottom-1 text-sm font-normal opacity-0 transition-opacity">Click for details</span>
            </div>
          </BotStatusPopover>
        </div>

      </div>

      <p v-if="isShowingDetails && restartError" role="alert" class="mt-4 text-base text-argon-error">{{ restartError }}</p>

    </div>
    <footer v-if="canNavigate" class="mx-3 flex shrink-0 items-center justify-end gap-4 border-t border-slate-300/70 px-3 py-4 text-lg">
      <button @click="closeOverlay" class="cursor-pointer rounded-md border border-argon-600 px-4 py-1 font-normal text-argon-600 hover:bg-argon-600/5">
        Close
      </button>
    </footer>
  </OverlayBase>
</template>
<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { CommandLineIcon, PowerIcon, ShieldCheckIcon, ShieldExclamationIcon } from '@heroicons/vue/24/outline';
import { confirm } from '@tauri-apps/plugin-dialog';
import {
  DropdownMenuArrow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'reka-ui';
import MoreIcon from '../assets/more.svg';
import DiagnosticIcon from '../assets/diagnostics.svg?component';
import DebugIcon from '../assets/debug.svg?component';
import RestartIcon from '../assets/restart.svg?component';
import ServerReplaceIcon from '../assets/server-replace.svg?component';
import AlertIcon from '../assets/alert.svg?component';
import OverlayBase from './OverlayBase.vue';
import basicEmitter from '../emitters/basicEmitter.ts';
import { ServerType } from '../interfaces/IConfig.ts';
import { getConfig } from '../stores/config.ts';
import InstallProgress from '../components/InstallProgress.vue';
import Spinner from '../components/Spinner.vue';
import ServerReplacementProgress from '../components/ServerReplacementProgress.vue';
import { getInstaller, getBot, getServerMaintenance, getServers } from '../stores/startup.ts';
import { getWalletKeys } from '../stores/wallets.ts';
import ServerMaintenancePopover from './ServerMaintenancePopover.vue';
import { getMyMiningSeats } from '../stores/myMiningSeats.ts';
import ArgonBlocksOverlay from './ArgonBlocksOverlay.vue';
import BitcoinBlocksOverlay from './BitcoinBlocksOverlay.vue';
import CountupClock from '../components/CountupClock.vue';
import BotStatusPopover from './BotStatusPopover.vue';
import EthereumSyncPopover from './EthereumSyncPopover.vue';
import ServerDiagnostics from './troubleshooting/ServerDiagnostics.vue';
import DebugPackage from './troubleshooting/DebugPackage.vue';
import SSHAccess from './troubleshooting/SSHAccess.vue';
import AdvancedRestart from './troubleshooting/AdvancedRestart.vue';

dayjs.extend(utc);

const config = getConfig();
const installer = getInstaller();
const myMiningSeats = getMyMiningSeats();
const bot = getBot();
const maintenance = getServerMaintenance();
const servers = getServers();
const walletKeys = getWalletKeys();

const isOpen = Vue.ref(false);
const isActionsMenuOpen = Vue.ref(false);
const isLoaded = Vue.ref(false);
const page = Vue.ref<'overview' | 'server-diagnostics' | 'debug-package' | 'ssh' | 'options-for-restart'>('overview');

const showInstallComplete = Vue.ref(false);
const restartError = Vue.ref('');

const ethereumSyncState = Vue.computed(() => {
  return bot.state?.ethereumSync;
});

const ethereumSyncLastUpdatedAt = Vue.computed(() => {
  const lastUpdatedAt = ethereumSyncState.value?.lastUpdatedAt;
  return lastUpdatedAt ? dayjs(lastUpdatedAt) : null;
});

const serverDetails = Vue.computed(() => {
  return isLoaded.value ? config.serverDetails : ({} as any);
});

const hasError = Vue.computed(() => {
  return isLoaded.value ? !!config.serverInstaller.errorType : false;
});

const isInstalling = Vue.computed(() => {
  if (!isLoaded.value) return false;
  return installer.isRunning || config.isServerInstalling || !config.isServerInstalled;
});

const overlayMode = Vue.computed<'loading' | 'installing' | 'installComplete' | 'details' | 'error'>(() => {
  if (!isLoaded.value) return 'loading';
  if (hasError.value) return 'error';
  if (showInstallComplete.value) return 'installComplete';
  if (isInstalling.value) return 'installing';
  return 'details';
});

const isShowingDetails = Vue.computed(() => overlayMode.value === 'details' || overlayMode.value === 'installComplete');
const canNavigate = Vue.computed(() => isShowingDetails.value || !!config.serverReplacement);
const hasPendingReplacement = Vue.computed(
  () => !!config.serverReplacement && config.serverReplacement.phase !== 'complete',
);
const replacementIsWorking = Vue.computed(() => {
  const phase = config.serverReplacement?.phase;
  if (phase === 'installing') return !servers.replacementError;
  if (!['preparing', 'switching', 'activating'].includes(phase ?? '')) return false;
  return servers.isRunning || installer.isRunning;
});

const lastBitcoinActivityAt = Vue.computed(() => {
  const lastActivity = myMiningSeats.serverState.bitcoinBlocksLastUpdatedAt;
  return lastActivity ? dayjs.utc(lastActivity).local() : null;
});

const lastArgonActivityAt = Vue.computed(() => {
  const lastActivity = myMiningSeats.serverState.argonBlocksLastUpdatedAt;
  return lastActivity ? dayjs.utc(lastActivity).local() : null;
});

const botActivityLastUpdatedAt = Vue.computed(() => {
  const lastActivity = myMiningSeats.serverState.botActivityLastUpdatedAt;
  return lastActivity ? dayjs.utc(lastActivity).local() : null;
});

const overlayTitle = Vue.computed(() => {
  if (overlayMode.value === 'installing') {
    return `${config.isServerInstalled ? 'Upgrading' : 'Installing'} Your ${serverType()} Machine...`;
  }
  if (overlayMode.value === 'error') {
    return `Error Installing Your ${serverType()} Machine`;
  }
  if (isShowingDetails.value) {
    switch (page.value) {
      case 'server-diagnostics':
        return 'Server Diagnostics';
      case 'debug-package':
        return 'Debugging Package';
      case 'ssh':
        return 'SSH Access to Your Server';
      case 'options-for-restart':
        return 'Advanced Restart';
    }
  }
  if (overlayMode.value === 'installComplete') {
    return `${serverType()} Machine Ready`;
  }
  return 'Server';
});

function serverType() {
  if (serverDetails.value.type === ServerType.LocalComputer) {
    return 'Local';
  }

  return 'Cloud';
}

function serverIdentity() {
  if (serverDetails.value.type === ServerType.LocalComputer) {
    return 'Local computer';
  }
  if (serverDetails.value.type === ServerType.DigitalOcean) {
    return `${serverDetails.value.ipAddress} server on DigitalOcean`;
  }
  return `${serverDetails.value.ipAddress} server`;
}

function closeOverlay() {
  isActionsMenuOpen.value = false;
  isOpen.value = false;
  showInstallComplete.value = false;
}

async function restartHost() {
  const shouldRestart = await confirm(
    'This briefly interrupts services. The app will back up application data, reboot the server, and reconnect.',
    { title: 'Reboot Server', okLabel: 'Reboot', cancelLabel: 'Cancel' },
  );
  if (!shouldRestart) return;

  restartError.value = '';
  try {
    await servers.restartHost();
  } catch (error) {
    restartError.value = String(error);
  }
}

async function openOverlay() {
  page.value = 'overview';
  isActionsMenuOpen.value = false;
  showInstallComplete.value = false;
  restartError.value = '';
  isOpen.value = true;
  await bot.refreshState().catch(() => undefined);
}

basicEmitter.on('openServerOverlay', openOverlay);
Vue.onBeforeUnmount(() => basicEmitter.off('openServerOverlay', openOverlay));

Vue.watch(isInstalling, (current, previous) => {
  if (!isOpen.value) return;
  if (previous && !current && !hasError.value) {
    showInstallComplete.value = true;
  }
  if (current) {
    showInstallComplete.value = false;
  }
});

Vue.watch(hasError, hasInstallerError => {
  if (hasInstallerError) {
    showInstallComplete.value = false;
  }
});

Vue.onMounted(async () => {
  await config.load();
  isLoaded.value = true;
});
</script>

<style scoped>
.reboot-needed-icon {
  animation-duration: 3s;
}

[StatsBox]:hover [DetailsHint],
:deep(button:focus-visible [DetailsHint]) {
  opacity: 1;
}
</style>
