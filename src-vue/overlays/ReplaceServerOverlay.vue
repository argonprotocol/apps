<template>
  <OverlayBase
    title="Replace Server"
    :isOpen="isOpen"
    :disallowClose="!canClose"
    :showGoBack="canClose"
    @goBack="goBack"
    @close="close"
    @pressEsc="close"
    :class="{ 'h-160': stage === 'setup' }"
    class="w-240 max-w-[calc(100vw-3rem)]"
  >
    <template #title>
      <ServerReplacementSteps :stage="stage" :isWorking="isProcessing" />
    </template>
    <template #default="{ floatingZIndex }">
      <div class="grow space-y-4 px-6 py-4 text-base text-slate-700">
        <template v-if="stage === 'setup'">
          <div class="space-y-1">
            <h3 class="text-lg font-semibold">Setting Up Backup Server</h3>
            <p v-if="replacementServer?.details" class="font-light">
              <span class="font-medium">
                {{ replacementServer.details.ipAddress }}
                <template v-if="replacementServer.details.sshPort && replacementServer.details.sshPort !== 22">
                  :{{ replacementServer.details.sshPort }}
                </template>
              </span>
              is being prepared while your account and mining stay on
              <!-- prettier-ignore -->
              <span class="font-medium">{{ sourceServer?.details?.ipAddress }}<template v-if="sourceServer?.details?.sshPort && sourceServer.details.sshPort !== 22">:{{ sourceServer.details.sshPort }}</template>.</span>
            </p>
          </div>
          <div v-if="isSettingUp || busy" class="text-black/40">
            <InstallProgress :installation="preparationInstallation" :steps="preparationSteps" />
          </div>
          <p v-if="operation?.phase === 'preparing' && !busy && !servers.isRunning && !error" class="font-light">
            Setup was interrupted. Retry to continue preparing this server.
          </p>
        </template>

        <template v-else-if="stage === 'activate'">
          <div v-if="operation?.phase === 'ready'" class="flex flex-col items-center py-4 text-center">
            <div aria-hidden="true" class="flex items-center gap-6">
              <CloudServerOutlineIcon class="h-28 w-44 text-slate-400" />
              <ArrowRightIcon class="text-argon-600 size-10 shrink-0" />
              <CloudServerOutlineIcon class="text-argon-600 h-28 w-44" />
            </div>
            <h3 class="mt-5 text-lg font-semibold">Your New Server Is Ready</h3>
            <p class="mt-2 max-w-xl font-light">
              Move your account, mining, and saved data from
              <span class="font-medium">
                {{ sourceServer?.details?.ipAddress }}
                <template v-if="sourceServer?.details?.sshPort && sourceServer.details.sshPort !== 22">
                  :{{ sourceServer.details.sshPort }}
                </template>
              </span>
              to
              <!-- prettier-ignore -->
              <span class="font-medium">{{ replacementServer?.details?.ipAddress }}<template v-if="replacementServer?.details?.sshPort && replacementServer.details.sshPort !== 22">:{{ replacementServer.details.sshPort }}</template>.</span>
              Mining on your previous server will stop.
            </p>
          </div>
          <template v-else>
            <div class="space-y-1">
              <h3 class="text-lg font-semibold">Activating Your New Server</h3>
              <p class="font-light">
                Moving your account and mining from
                <span class="font-medium">
                  {{ sourceServer?.details?.ipAddress }}
                  <template v-if="sourceServer?.details?.sshPort && sourceServer.details.sshPort !== 22">
                    :{{ sourceServer.details.sshPort }}
                  </template>
                </span>
                to
                <!-- prettier-ignore -->
                <span class="font-medium">{{ replacementServer?.details?.ipAddress }}<template v-if="replacementServer?.details?.sshPort && replacementServer.details.sshPort !== 22">:{{ replacementServer.details.sshPort }}</template>.</span>
              </p>
            </div>
            <template v-if="operation?.phase === 'activating'">
              <div class="text-black/40">
                <InstallProgress v-if="config.serverInstaller.errorType" />
                <InstallProgress
                  v-else
                  :steps="[
                    {
                      key: InstallStepKey.ServerConnect,
                      options: ['Connect to new server', 'Connecting to new server', 'Connected to new server'],
                    },
                    {
                      key: InstallStepKey.FileUpload,
                      options: ['Configure account', 'Configuring account', 'Account configured'],
                    },
                    {
                      key: InstallStepKey.MiningLaunch,
                      options: ['Start mining services', 'Starting mining services', 'Mining services running'],
                    },
                  ]"
                />
              </div>
              <div v-if="isWaitingForConfirmation" role="status" class="flex items-center gap-3 font-light">
                <Spinner class="mr-0! h-4! min-h-4! w-4! min-w-4! shrink-0 border-2!" aria-hidden="true" />
                Waiting for network confirmation…
              </div>
            </template>
            <div v-else-if="busy || servers.isRunning" role="status" class="flex items-center gap-3 py-4">
              <Spinner class="mr-0! h-5! min-h-5! w-5! min-w-5! border-2!" aria-hidden="true" />
              <p>Backing up and moving account data…</p>
            </div>
            <p v-else class="font-light">Activation was interrupted. Retry to continue.</p>
          </template>
        </template>

        <template v-else>
          <div class="flex flex-col items-center py-4 text-center">
            <div aria-hidden="true" class="text-argon-600 relative">
              <CloudServerOutlineIcon class="h-28 w-44" />
              <CheckCircleIcon class="absolute -right-2 -bottom-2 size-10 rounded-full bg-white" />
            </div>
            <h3 class="mt-5 text-lg font-semibold">Your New Server Is Active</h3>
            <p class="mt-2 max-w-xl font-light">
              <span class="font-medium">
                {{ config.serverDetails.ipAddress }}
                <template v-if="config.serverDetails.sshPort && config.serverDetails.sshPort !== 22">
                  :{{ config.serverDetails.sshPort }}
                </template>
              </span>
              <template v-if="sourceServer">
                now runs your account and mining, and your previous server at
                <span class="font-medium">
                  {{ sourceServer.details?.ipAddress }}
                  <template v-if="sourceServer.details?.sshPort && sourceServer.details.sshPort !== 22">
                    :{{ sourceServer.details.sshPort }}
                  </template>
                </span>
                can be deleted.
              </template>
              <template v-else>now runs your account and mining.</template>
            </p>
          </div>
        </template>

        <p v-if="operation && stage !== 'complete' && servers.replacementCopyWarning" role="status" class="font-light">
          {{ servers.replacementCopyWarning }}
        </p>
        <p v-if="error" role="alert" class="text-argon-error">{{ error }}</p>
      </div>

      <footer class="mx-3 flex shrink-0 flex-wrap items-center justify-end gap-4 border-t border-slate-300/70 px-3 py-4 text-lg">
        <PopoverRoot
          v-if="deleteCandidate && (isSettingUp || operation?.phase === 'ready' || stage === 'complete')"
          :open="deletingServerId === deleteCandidate.id"
          @update:open="
            if ($event) confirmDelete(deleteCandidate.id);
            else if (!busy) deletingServerId = undefined;
          "
        >
          <PopoverTrigger asChild>
            <button
              :disabled="busy || installer.isRunning || servers.isRunning"
              :class="{
                'bg-argon-button hover:bg-argon-button-hover border-transparent font-bold text-white':
                  stage === 'complete',
                'text-argon-600 border-argon-600 hover:bg-argon-600/5': stage !== 'complete',
              }"
              class="mr-auto cursor-pointer rounded-md border px-4 py-1 disabled:opacity-50"
            >
              <template v-if="stage === 'complete'">Delete and Close</template>
              <template v-else>Cancel Replacement</template>
            </button>
          </PopoverTrigger>
          <PopoverPortal>
            <PopoverContent
              aria-label="Delete server"
              side="top"
              align="start"
              :sideOffset="8"
              :collisionPadding="24"
              :style="{ zIndex: floatingZIndex }"
              @pointerDownOutside="if (busy) $event.preventDefault();"
              @escapeKeyDown="if (busy) $event.preventDefault();"
              class="w-80 rounded-md border border-gray-800/20 bg-white p-4 text-sm text-slate-600 shadow-xl"
            >
              <h4 class="mb-2 font-semibold">
                Delete {{ deletingServer?.details?.ipAddress || 'this server' }}
                <template v-if="deletingServer?.details?.sshPort && deletingServer.details.sshPort !== 22">
                  :{{ deletingServer.details.sshPort }}
                </template>
                ?
              </h4>
              <p v-if="stage !== 'complete'" class="mb-2 font-light">
                This cancels the replacement. Your current server stays active.
              </p>
              <p v-if="canDeleteServer && !deleteError" class="font-light">
                This deletes the server and its data, then removes it from this app.
              </p>
              <template v-else>
                <p v-if="deleteError" role="alert" class="text-argon-error mb-2">{{ deleteError }}</p>
                <p class="font-light">
                  Delete this server with your hosting provider first to stop any charges. Then remove it from this app.
                </p>
              </template>
              <p v-if="busy" role="status" class="mt-2 font-light">Deleting server…</p>
              <div class="mt-4 flex flex-wrap justify-end gap-2 border-t border-slate-300 pt-3">
                <button
                  @click="deletingServerId = undefined"
                  :disabled="busy"
                  class="text-argon-600 border-argon-600 hover:bg-argon-600/5 cursor-pointer rounded-md border px-3 py-1 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  @click="deleteServer"
                  :disabled="busy"
                  class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-3 py-1 font-semibold text-white disabled:opacity-50"
                >
                  <template v-if="canDeleteServer && !deleteError">Delete Server</template>
                  <template v-else>I deleted it, remove</template>
                </button>
              </div>
              <PopoverPanelArrow />
            </PopoverContent>
          </PopoverPortal>
        </PopoverRoot>

        <button
          v-if="replacementServer && isSettingUp && (operation?.phase === 'preparing' || error)"
          @click="prepare(replacementServer.serverAdd)"
          :disabled="busy || installer.isRunning || servers.isRunning"
          class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:opacity-50"
        >
          Retry Setup
        </button>
        <button
          v-else-if="operation?.phase === 'ready' || (operation?.phase === 'switching' && !busy && !servers.isRunning)"
          @click="activate()"
          :disabled="busy || installer.isRunning || servers.isRunning"
          class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:opacity-50"
        >
          <template v-if="operation.phase === 'ready'">Activate Server &raquo;</template>
          <template v-else>Retry Activation</template>
        </button>
        <button
          v-else-if="operation?.phase === 'activating' && error"
          @click="activate()"
          :disabled="busy || !config.isServerInstalled || installer.isRunning || servers.isRunning"
          class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:opacity-50"
        >
          Retry Activation
        </button>
        <button
          v-if="stage === 'complete' && sourceServer?.details"
          @click="activate(sourceServer.id)"
          :disabled="
            busy || installer.isRunning || servers.isRunning || servers.isRestarting || maintenance.isUpdatingSecurity
          "
          class="text-argon-600 border-argon-600 hover:bg-argon-600/5 cursor-pointer rounded-md border px-4 py-1 disabled:opacity-50"
        >
          Revert to Previous Server
        </button>
        <button
          @click="close"
          :disabled="!canClose"
          class="text-argon-600 border-argon-600 hover:bg-argon-600/5 cursor-pointer rounded-md border px-4 py-1 disabled:opacity-50"
        >
          Done
        </button>
      </footer>
    </template>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { useIntervalFn } from '@vueuse/core';
import { confirm } from '@tauri-apps/plugin-dialog';
import { InstallerCheck } from '../lib/InstallerCheck.ts';
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { ArrowRightIcon, CheckCircleIcon } from '@heroicons/vue/24/outline';
import CloudServerOutlineIcon from '../assets/cloud-server-outline.svg?component';
import Spinner from '../components/Spinner.vue';
import OverlayBase from './OverlayBase.vue';
import InstallProgress from '../components/InstallProgress.vue';
import PopoverPanelArrow from '../components/PopoverPanelArrow.vue';
import ServerReplacementSteps from '../components/ServerReplacementSteps.vue';
import { stepLabels, type IStepLabel } from '../lib/InstallerStep.ts';
import { getConfig } from '../stores/config.ts';
import { getInstaller, getServerMaintenance, getServers } from '../stores/startup.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import { Config } from '../lib/Config.ts';
import {
  InstallStepErrorType,
  InstallStepKey,
  InstallStepStatus,
  ServerType,
  type IConfigServerAdd,
  type IConfigServerInstallDetails,
} from '../interfaces/IConfig.ts';
import { InstallStepStatusType } from '../lib/ServerAdmin.ts';

const config = getConfig();
const installer = getInstaller();
const servers = getServers();
const maintenance = getServerMaintenance();
const isOpen = Vue.ref(false);
const busy = Vue.ref(false);
const actionError = Vue.ref('');
const error = Vue.computed(() => actionError.value || servers.replacementError);
const deletingServerId = Vue.ref<string>();
const deleteError = Vue.ref('');
const operation = Vue.computed(() => config.serverReplacement);
const sourceServer = Vue.computed(() =>
  config.servers.records.find(server => server.id === (operation.value?.fromServerId ?? config.servers.activeId)),
);
const replacementServer = Vue.computed(() =>
  config.servers.records.find(server => server.id === operation.value?.serverId),
);
const isSettingUp = Vue.computed(
  () => operation.value?.phase === 'preparing' || operation.value?.phase === 'installing',
);
const stage = Vue.computed(() => {
  if (operation.value?.phase === 'complete') return 'complete';
  if (!operation.value || isSettingUp.value) return 'setup';
  return 'activate';
});
const isWaitingForConfirmation = Vue.computed(
  () =>
    servers.isRunning && operation.value?.phase === 'activating' && config.isServerInstalled && !installer.isRunning,
);
const canClose = Vue.computed(() => {
  if (!busy.value) return true;
  if (deletingServerId.value) return false;
  return stage.value === 'setup' || isWaitingForConfirmation.value;
});
const isProcessing = Vue.computed(() => {
  if (error.value) return false;
  if (deletingServerId.value && busy.value) return false;
  if (operation.value?.phase === 'preparing' || operation.value?.phase === 'switching')
    return busy.value || servers.isRunning;
  if (operation.value?.phase === 'activating') return !config.serverInstaller.errorType;
  return operation.value?.phase === 'installing';
});

async function open(serverAdd?: IConfigServerAdd) {
  if (!serverAdd && !operation.value) {
    basicEmitter.emit('openServerConnectPanel', 'replacement');
    return;
  }
  isOpen.value = true;
  actionError.value = '';
  if (serverAdd) await prepare(serverAdd);
  else await refresh();
}
function close() {
  if (!canClose.value) return;
  isOpen.value = false;
  deletingServerId.value = undefined;
}
function goBack() {
  if (!canClose.value) return;
  close();
  basicEmitter.emit('openServerOverlay');
}
basicEmitter.on('openReplaceServerOverlay', open);
Vue.onBeforeUnmount(() => {
  isOpen.value = false;
  basicEmitter.off('openReplaceServerOverlay', open);
});

const preparationSteps: IStepLabel[] = [
  {
    key: InstallStepKey.ServerConnect,
    options: ['Back up and prepare server', 'Backing up and preparing server', 'Backup saved and server prepared'],
  },
  ...stepLabels.slice(1),
];
const preparationInstallation = Vue.ref(Config.getDefault('serverInstaller') as IConfigServerInstallDetails);
let updatingPreparationProgress = false;
let lastPreparationSampleAt = 0;
let preparationSample: Promise<void> | undefined;
async function updatePreparationProgress() {
  if (!isOpen.value || updatingPreparationProgress) return;
  updatingPreparationProgress = true;
  const currentOperation = operation.value;
  const previous = preparationInstallation.value;
  try {
    const installation = Config.getDefault('serverInstaller') as IConfigServerInstallDetails;
    const isInitialSnapshot =
      currentOperation?.phase === 'installing' && previous.ServerConnect.status === InstallStepStatus.Pending;
    let syncStep: InstallStepKey | undefined;
    let previousStepCompleted = true;
    for (const step of stepLabels) {
      const state = installation[step.key];
      if (!previousStepCompleted) continue;
      Object.assign(state, previous[step.key]);
      if (servers.replacementSteps[step.key] === InstallStepStatusType.Finished) {
        if (
          step.key === InstallStepKey.ServerConnect ||
          isInitialSnapshot ||
          state.status === InstallStepStatus.Completed
        ) {
          state.status = InstallStepStatus.Completed;
          state.progress = 100;
        } else {
          await InstallerCheck.advanceFinishedStep(state, previous[step.key].status);
        }
      } else if (servers.replacementSteps[step.key] === InstallStepStatusType.Started) {
        state.status = InstallStepStatus.Working;
        state.startDate ||= new Date();
        const isSyncStep =
          step.key === InstallStepKey.BitcoinInstall ||
          step.key === InstallStepKey.ArgonInstall ||
          step.key === InstallStepKey.MiningLaunch;
        if (isSyncStep) syncStep = step.key;
        state.progress = await InstallerCheck.calculateServerStepProgress(step.key, state);
      } else if (servers.replacementSteps[step.key] === InstallStepStatusType.Failed) {
        state.status = InstallStepStatus.Failed;
        installation.errorType = InstallStepErrorType[step.key];
      } else {
        state.status = InstallStepStatus.Pending;
        state.progress = 0;
      }
      previousStepCompleted = state.status === InstallStepStatus.Completed;
    }
    if (currentOperation?.phase === 'preparing' || !currentOperation) {
      if (error.value) {
        installation.ServerConnect.status = InstallStepStatus.Failed;
        installation.errorType = InstallStepErrorType.ServerConnect;
      } else if (busy.value || servers.isRunning) {
        const state = installation.ServerConnect;
        state.status = InstallStepStatus.Working;
        state.startDate ||= new Date();
        state.progress = await InstallerCheck.calculateServerStepProgress(InstallStepKey.ServerConnect, state);
      }
    }
    if (error.value) installation.errorMessage = error.value;
    if (!isOpen.value || operation.value !== currentOperation) return;
    if (preparationInstallation.value !== previous) return;
    preparationInstallation.value = installation;

    if (!syncStep || preparationSample || Date.now() - lastPreparationSampleAt < 10_000) return;
    const details = replacementServer.value?.details;
    if (!details?.ipAddress) return;
    if (details.type === ServerType.LocalComputer && !details.gatewayPort) return;

    const stepKey = syncStep;
    lastPreparationSampleAt = Date.now();
    preparationSample = InstallerCheck.calculateServerStepProgress(stepKey, installation[stepKey], details)
      .then(progress => {
        if (!isOpen.value || operation.value !== currentOperation) return;
        if (servers.replacementSteps[stepKey] !== InstallStepStatusType.Started) return;
        const state = preparationInstallation.value[stepKey];
        if (state.status === InstallStepStatus.Working) state.progress = Math.max(state.progress, progress);
      })
      .finally(() => {
        preparationSample = undefined;
      });
  } finally {
    updatingPreparationProgress = false;
  }
}
const preparationProgress = useIntervalFn(updatePreparationProgress, 1000, { immediate: false });
Vue.watch([isOpen, () => operation.value?.phase, () => servers.replacementSteps, busy, error], ([open]) => {
  if (open && (isSettingUp.value || busy.value)) {
    void updatePreparationProgress();
    preparationProgress.resume();
  } else {
    preparationProgress.pause();
  }
});

async function prepare(serverAdd: IConfigServerAdd) {
  busy.value = true;
  actionError.value = '';
  preparationInstallation.value = Config.getDefault('serverInstaller') as IConfigServerInstallDetails;
  lastPreparationSampleAt = 0;
  try {
    await servers.prepareServerReplacement(serverAdd);
  } catch (cause) {
    actionError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    busy.value = false;
  }
  await refresh();
}
async function activate(serverId = operation.value?.serverId) {
  if (!serverId) return;
  busy.value = true;
  actionError.value = '';
  try {
    if (operation.value?.phase === 'complete') {
      const previous = sourceServer.value;
      if (!previous?.details || previous.id !== serverId) return;

      const current = config.serverDetails;
      let currentAddress = current.ipAddress;
      if (current.sshPort && current.sshPort !== 22) currentAddress += `:${current.sshPort}`;
      let previousAddress = previous.details.ipAddress;
      if (previous.details.sshPort && previous.details.sshPort !== 22)
        previousAddress += `:${previous.details.sshPort}`;

      const approved = await confirm(
        `Move your account and mining from ${currentAddress} back to ${previousAddress}? The latest data will be copied, and mining will pause during the switch.`,
        { title: 'Revert to Previous Server', okLabel: 'Revert', cancelLabel: 'Cancel' },
      );
      if (!approved) return;
    }
    await servers.makeServerActive(serverId);
  } catch (cause) {
    actionError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    busy.value = false;
    if (operation.value?.phase === 'activating' && !config.isServerInstalled) window.location.reload();
  }
}

const deleteCandidate = Vue.computed(() => (stage.value === 'complete' ? sourceServer.value : replacementServer.value));
const deletingServer = Vue.computed(() => config.servers.records.find(server => server.id === deletingServerId.value));
const canDeleteServer = Vue.computed(() => {
  const server = deletingServer.value;
  return (
    server?.details?.type === ServerType.LocalComputer ||
    !!server?.serverAdd.localComputer ||
    !!(
      (server?.serverAdd.digitalOcean || server?.details?.type === ServerType.DigitalOcean) &&
      config.digitalOceanApiKey
    )
  );
});
function confirmDelete(serverId: string) {
  deletingServerId.value = serverId;
  deleteError.value = '';
}
async function deleteServer() {
  const serverId = deletingServerId.value;
  if (!serverId) return;
  busy.value = true;
  try {
    await servers.deleteServer(serverId, { fromAppOnly: !canDeleteServer.value || !!deleteError.value });
    deletingServerId.value = undefined;
    isOpen.value = false;
  } catch (cause) {
    deleteError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    busy.value = false;
  }
}

async function refresh() {
  if (!isOpen.value || busy.value || operation.value?.phase !== 'installing') return;
  await servers.refreshServerReplacement().catch(() => undefined);
}
Vue.watch(
  () => config.isLoaded && operation.value?.phase,
  phase => {
    if (phase === 'activating') isOpen.value = true;
  },
  { immediate: true },
);
</script>
