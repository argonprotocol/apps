<template>
  <div class="px-3">
    <p class="font-light">
      Save your bot history and server application data to this computer. Keep your account recovery mnemonic
      separately.
    </p>
    <p v-if="isCreatingBackup" role="status" class="mt-4 text-sm text-slate-600">
      Creating and downloading the server backup…
    </p>
    <p v-if="backupMessage" role="status" class="mt-4 text-sm text-slate-600">{{ backupMessage }}</p>
    <p v-if="backupError" role="alert" class="mt-4 text-sm text-red-600">{{ backupError }}</p>
    <p v-if="isLoadingBackups" role="status" class="mt-4 text-sm text-slate-600">Loading saved backups…</p>
    <p v-if="listError" role="alert" class="mt-4 text-sm text-red-600">
      {{ listError }}
      <button @click="refreshBackups" class="text-argon-600 cursor-pointer underline">Retry</button>
    </p>
    <div v-if="savedBackups.length" class="mt-4 space-y-3 text-sm text-slate-600">
      <h3 class="font-semibold">Saved Backups</h3>
      <div v-for="path in savedBackups" :key="path" class="border-t border-slate-300/50 pt-3">
        <p class="break-all">{{ path.split(/[\\/]/).at(-1) }}</p>
        <button @click="revealBackup(path)" :title="path" class="text-argon-600 mt-1 cursor-pointer underline">
          Open Folder
        </button>
      </div>
    </div>
    <p v-else-if="!isLoadingBackups && !listError" class="mt-4 text-sm text-slate-600">
      No server backups have been saved on this computer yet.
    </p>
    <footer class="mt-5 flex justify-end gap-2 border-t border-slate-300 pt-3">
      <button
        @click="emit('close')"
        class="cursor-pointer rounded-md border border-slate-300 px-4 py-1 font-bold text-slate-600 hover:bg-slate-50"
      >
        Close
      </button>
      <button
        @click="createServerBackup"
        :disabled="
          !walletKeys.canAccessServer ||
          isCreatingBackup ||
          installer.isRunning ||
          servers.isRunning ||
          servers.isRestarting
        "
        class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:cursor-default disabled:opacity-50"
      >
        Create Server Backup
      </button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { getInstaller, getServers } from '../../stores/startup.ts';
import { getWalletKeys } from '../../stores/wallets.ts';
import { ServerAdmin } from '../../lib/ServerAdmin.ts';

const installer = getInstaller();
const servers = getServers();
const walletKeys = getWalletKeys();
const emit = defineEmits<{ close: [] }>();

const isCreatingBackup = Vue.ref(false);
const savedBackups = Vue.ref<string[]>([]);
const isLoadingBackups = Vue.ref(true);
const listError = Vue.ref('');
const backupMessage = Vue.ref('');
const backupError = Vue.ref('');

async function createServerBackup() {
  isCreatingBackup.value = true;
  backupMessage.value = '';
  backupError.value = '';
  try {
    const path = await servers.createBackup();
    if (!path) backupMessage.value = 'There is no server application data to back up yet.';
  } catch (error) {
    backupError.value = error instanceof Error ? error.message : String(error);
  } finally {
    isCreatingBackup.value = false;
  }
}

async function refreshBackups() {
  isLoadingBackups.value = true;
  listError.value = '';
  try {
    savedBackups.value = await ServerAdmin.listBackups();
  } catch (error) {
    listError.value = `Could not read saved backups: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    isLoadingBackups.value = false;
  }
}

async function revealBackup(path: string) {
  try {
    await revealItemInDir(path);
  } catch (error) {
    backupError.value = error instanceof Error ? error.message : String(error);
  }
}

Vue.onMounted(refreshBackups);
Vue.watch(
  () => isCreatingBackup.value || servers.isRunning || servers.isRestarting || installer.isRunning,
  isRunning => {
    if (!isRunning) void refreshBackups();
  },
);
</script>
