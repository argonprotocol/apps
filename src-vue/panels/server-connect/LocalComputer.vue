<template>
  <div :class="{ 'h-full grow': !compact }" class="mx-5 flex flex-col p-3">
    <DialogDescription class="mt-4 pr-10 font-light opacity-80">
      This app allows you to use your laptop or desktop computer as a server. In many ways this is the easiest and
      cheapest way to get started, but it comes with some caveats. It requires you to keep this app running and
      connected to the internet at all times. It also requires you to install Docker.
    </DialogDescription>

    <div Warning data-testid="ServerConnectOverlay.local.warning">
      <strong>WARNING:</strong>
      You should ONLY proceed if you can keep this app running and connected to the internet at all times. If this app
      closes for any reason, you will lose all revenue while its closed, and you will not be able to claw it back. This
      is because blocks are only distributed to active miners.
    </div>

    <div
      :class="{ 'w-full gap-6 pt-6 pb-4': compact, 'w-7/12 min-w-[630px] grow justify-center': !compact }"
      class="mx-auto flex flex-col"
    >
      <section :class="{ '-mt-5': !compact }" class="flex w-full flex-row content-start items-start">
        <div :class="compact ? 'w-10 shrink-0' : 'w-14'" class="relative mt-0.5 mr-4">
          <div
            :class="{
              'bg-gray-500': isCheckingDiskSpace,
              'bg-argon-500': hasEnoughDiskSpace,
              'bg-red-600': !isCheckingDiskSpace && !hasEnoughDiskSpace,
              'h-6 w-6': compact,
              'h-8 w-8': !compact,
            }"
            class="bg-argon-500 absolute -top-1 -right-1 flex items-center justify-center rounded-sm border-2 border-white"
          >
            <LoadingDotsIcon v-if="isCheckingDiskSpace" class="w-9/12" />
            <CheckmarkIcon v-else-if="hasEnoughDiskSpace" class="w-9/12" />
            <AlertIcon v-else class="w-9/12 text-white" />
          </div>
          <DatabaseIcon class="w-full" />
        </div>

        <div class="flex grow flex-col">
          <header
            data-testid="ServerConnectOverlay.local.diskStatus"
            :class="compact ? 'text-lg' : 'text-2xl'"
            class="font-bold text-slate-800/80"
          >
            <template v-if="isCheckingDiskSpace">Checking Available Disk Space</template>
            <template v-else-if="hasEnoughDiskSpace">Found 100+ GB of Available Disk Space</template>
            <template v-else>Could Not Find Enough Disk Space</template>
          </header>
          <p class="mt-1">Argon Miner requires a minimum of 100GB of available hard disk space.</p>
          <div
            data-testid="ServerConnectOverlay.local.diskSummary"
            class="text-md mt-3 border-t border-b border-slate-400/40 py-1 font-mono uppercase"
          >
            {{ numeral(availableGBs).format('0,0.[000]') }} GB of available space was found on this machine
          </div>
        </div>
      </section>

      <section :class="{ 'mt-[9%]': !compact }" class="flex w-full flex-row content-start items-start">
        <div :class="compact ? 'w-10 min-w-10' : 'w-14 min-w-14'" class="relative mt-1 mr-4">
          <div
            :class="[isDockerStarted ? 'bg-argon-500' : 'bg-gray-500', compact ? 'h-6 w-6' : 'h-8 w-8']"
            class="bg-argon-500 absolute -top-1.5 -right-1 flex items-center justify-center rounded-sm border-2 border-white"
          >
            <CheckmarkIcon v-if="isDockerStarted" class="w-9/12" />
            <LoadingDotsIcon v-else class="w-9/12" />
          </div>
          <DockerIcon class="w-full" />
        </div>
        <div class="flex grow flex-col">
          <header
            data-testid="ServerConnectOverlay.local.dockerStatus"
            :class="compact ? 'text-lg' : 'text-2xl'"
            class="font-bold text-slate-800/80"
          >
            {{ isDockerStarted ? 'Found' : 'Checking for' }} Docker v27+
          </header>
          <p class="mt-1">
            You must have Docker v27+ installed and running on this machine. If you haven't installed Docker,
            <a @click="openDockerInstallLink" class="!text-argon-600 cursor-pointer">
              click here to open the download page
            </a>
            .
          </p>
          <p class="mt-3">If you've already installed Docker, make sure it is running.</p>
          <div
            data-testid="ServerConnectOverlay.local.dockerSummary"
            class="text-md mt-3 border-t border-b border-slate-400/40 py-1 font-mono uppercase"
          >
            {{ isDockerStarted ? 'DOCKER VERSION 27+ WAS FOUND RUNNING ON THIS MACHINE' : 'WAITING...' }}
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import numeral from '../../lib/numeral.ts';
import { DialogDescription } from 'reka-ui';
import DockerIcon from '../../assets/docker.svg?component';
import DatabaseIcon from '../../assets/database.svg?component';
import CheckmarkIcon from '../../assets/checkmark.svg?component';
import AlertIcon from '../../assets/alert.svg?component';
import LoadingDotsIcon from '../../assets/loading-dots.svg?component';
import { open as tauriOpenUrl } from '@tauri-apps/plugin-shell';
import { platformType } from '../../tauri-controls/utils/os.ts';
import { IConfigServerAddLocalComputer } from '../../interfaces/IConfig.ts';
import { invokeWithTimeout } from '../../lib/tauriApi.ts';
import { MiningMachine } from '../../lib/MiningMachine.ts';
import { IS_TEST } from '../../lib/Env.ts';

const emit = defineEmits(['ready']);
defineProps<{ compact?: boolean }>();

const isDockerStarted = Vue.ref(false);

const isCheckingDiskSpace = Vue.ref(true);
const hasEnoughDiskSpace = Vue.ref(false);
const availableGBs = Vue.ref(0);

let checkDockerInterval: number | undefined;

async function checkDockerDependencies() {
  const dockerChecks = await MiningMachine.runDockerChecks();
  isDockerStarted.value = dockerChecks.isDockerStarted;
  calculateIsReady();

  if (!isDockerStarted.value) {
    checkDockerInterval = setTimeout(checkDockerDependencies, 1000) as unknown as number;
  }
}

function calculateIsReady() {
  if (hasEnoughDiskSpace.value && isDockerStarted.value) {
    emit('ready', true);
  } else {
    emit('ready', false);
  }
}

function openDockerInstallLink() {
  const install = {
    gnome: 'linux',
    macos: 'mac-install',
    windows: 'windows-install',
  }[platformType];
  const url = `https://docs.docker.com/desktop/setup/install/${install}/`;
  void tauriOpenUrl(url);
}

async function connect(): Promise<IConfigServerAddLocalComputer> {
  return {};
}

async function checkAvailableDiskSpace() {
  if (IS_TEST) {
    isCheckingDiskSpace.value = false;
    hasEnoughDiskSpace.value = true;
    availableGBs.value = 100;
    calculateIsReady();
    return;
  }

  try {
    const bytes: number = await invokeWithTimeout('calculate_free_space', { path: '/' }, 10_000);
    availableGBs.value = bytes / 1024 / 1024 / 1024;
    hasEnoughDiskSpace.value = availableGBs.value >= 100;
  } catch (error) {
    console.warn('Unable to calculate available disk space', error);
    availableGBs.value = 0;
    hasEnoughDiskSpace.value = false;
  }

  isCheckingDiskSpace.value = false;
  calculateIsReady();
}

Vue.onMounted(async () => {
  void checkDockerDependencies();
  void checkAvailableDiskSpace();
});

Vue.onBeforeUnmount(() => {
  if (checkDockerInterval) clearTimeout(checkDockerInterval);
});

defineExpose({ connect });
</script>

<style scoped>
@reference "../../main.css";

div[Warning] {
  @apply mt-4 rounded-md border border-yellow-700/20 bg-yellow-50/50 px-5 py-4;
  strong {
    @apply text-red-500;
  }
}
</style>
