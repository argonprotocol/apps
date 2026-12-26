<!-- prettier-ignore -->
<template>
  <div class="px-4">
    <p class="text-md pt-2 pb-1 font-light">
      Select the components you want to restart and then click the run button.
      <template v-if="bot.isSyncing || installer.isRunning">
        Some options are disabled because your app is in the process of {{ bot.isSyncing ? 'syncing' : 'installing' }}.
      </template>
    </p>
    <ol>
      <li>
        <header
          @click="toggleOption(AdvancedRestartOption.ReloadAppUi)"
          class="mt-2 flex cursor-pointer flex-row items-center space-x-2 font-bold">
          <Checkbox :isChecked="options[AdvancedRestartOption.ReloadAppUi].isChecked" :size="5" />
          <span>Reload App Interface</span>
        </header>
        <p class="text-md ml-7 font-light">This refreshes the UI. It does not affect the server or the database.</p>
      </li>
      <li
        :class="[
          options[AdvancedRestartOption.RecreateLocalDatabase].isDisabled ? 'pointer-events-none opacity-50' : '',
        ]">
        <header
          @click="toggleOption(AdvancedRestartOption.RecreateLocalDatabase)"
          class="mt-2 flex cursor-pointer flex-row items-center space-x-2 font-bold">
          <Checkbox :isChecked="options[AdvancedRestartOption.RecreateLocalDatabase].isChecked" :size="5" />
          <span>Recreate App Database</span>
        </header>
        <p class="text-md ml-7 font-light">
          This deletes your local database and resyncs from the server. This is sometimes helpful if data structure has
          gotten out of sync between the server and your app.
        </p>
      </li>
      <li :class="[options[AdvancedRestartOption.RestartDockers].isDisabled ? 'pointer-events-none opacity-50' : '']">
        <header
          @click="toggleOption(AdvancedRestartOption.RestartDockers)"
          class="mt-2 flex cursor-pointer flex-row items-center space-x-2 font-bold">
          <Checkbox :isChecked="options[AdvancedRestartOption.RestartDockers].isChecked" :size="5" />
          <span>Restart Dockers on Mining Machine</span>
        </header>
        <p class="text-md ml-7 font-light">
          This restarts your bitcoin and argon nodes as well as your bidding bot. No data will be touched. This can
          sometimes fix issues where one of the server processes is stuck.
        </p>
      </li>

      <li :class="[options[AdvancedRestartOption.RebootServer].isDisabled ? 'pointer-events-none opacity-50' : '']">
        <header @click="toggleOption(AdvancedRestartOption.RebootServer)" class="mt-2 flex cursor-pointer flex-row items-center space-x-2 font-bold">
          <Checkbox :isChecked="options[AdvancedRestartOption.RebootServer].isChecked" :size="5" />
          <span>Reboot Server</span>
        </header>
        <p v-if="maintenance.isLocal" class="text-md ml-7 font-light">Backs up application data, restarts the local VM, and reconnects. Your computer stays running.</p>
        <p v-else class="text-md ml-7 font-light">Backs up application data, reboots the server, and reconnects. Runs separately from the other options.</p>
      </li>

      <li
        :class="[
          options[AdvancedRestartOption.ResyncBiddingDataOnCloudMachine].isDisabled
            ? 'pointer-events-none opacity-50'
            : '',
        ]">
        <header
          @click="toggleOption(AdvancedRestartOption.ResyncBiddingDataOnCloudMachine)"
          class="mt-2 flex cursor-pointer flex-row items-center space-x-2 font-bold">
          <Checkbox :isChecked="options[AdvancedRestartOption.ResyncBiddingDataOnCloudMachine].isChecked" :size="5" />
          <span>Resync Bidding Data on Mining Machine</span>
        </header>
        <p class="text-md ml-7 font-light">
          This will delete the data on your mining machine and recreate it from data on the Argon mainchain.
        </p>
      </li>

      <li
        :class="[
          options[AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine].isDisabled
            ? 'pointer-events-none opacity-50'
            : '',
        ]">
        <header
          @click="toggleOption(AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine)"
          class="mt-2 flex cursor-pointer flex-row items-center space-x-2 font-bold">
          <Checkbox :isChecked="options[AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine].isChecked" :size="5" />
          <span>Resync Bitcoin Node on Mining Machine</span>
        </header>
        <p class="text-md ml-7 font-light">
          This will shutdown and restart your server. No data will be touched. This can sometimes fix issues where the
          server has run into a bug and is stuck.
        </p>
      </li>

      <li
        :class="[
          options[AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine].isDisabled
            ? 'pointer-events-none opacity-50'
            : '',
        ]">
        <header
          @click="toggleOption(AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine)"
          class="mt-2 flex cursor-pointer flex-row items-center space-x-2 font-bold">
          <Checkbox :isChecked="options[AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine].isChecked" :size="5" />
          <span>Resync Argon Node on Mining Machine</span>
        </header>
        <p class="text-md ml-7 font-light">
          This will shutdown and restart your server. No data will be touched. This can sometimes fix issues where the
          server has run into a bug and is stuck.
        </p>
      </li>

      <li
        :class="[
          options[AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine].isDisabled
            ? 'pointer-events-none opacity-50'
            : '',
        ]">
        <header
          @click="toggleOption(AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine)"
          class="mt-2 flex cursor-pointer flex-row items-center space-x-2 font-bold">
          <Checkbox
            :isChecked="options[AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine].isChecked"
            :size="5" />
          <span>Completely Wipe and Reinstall Mining Machine</span>
        </header>
        <p class="text-md ml-7 font-light">
          This will wipe everything on your server and reinstall it. This is a last resort option when all else fails.
        </p>
      </li>
    </ol>

    <p v-if="restartError" role="alert" class="mt-3 text-sm text-red-600">{{ restartError }}</p>
    <button
      @click="runSelectedOptions"
      :disabled="isRestarting"
      :class="[isRestarting ? 'pointer-events-none opacity-50' : '']"
      class="bg-argon-button mt-4 mb-3 w-full cursor-pointer rounded-lg py-2 text-white focus:outline-none">
      {{ isRestarting ? 'Restarting...' : 'Run Restart' }}
    </button>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { confirm } from '@tauri-apps/plugin-dialog';
import Checkbox from '../../components/Checkbox.vue';
import Restarter from '../../lib/Restarter.ts';
import { AdvancedRestartOption } from '../../interfaces/IAdvancedRestartOption.ts';
import { getDbPromise } from '../../stores/helpers/dbPromise.ts';
import { getConfig } from '../../stores/config.ts';
import { getInstaller, getBot, getServers, getServerMaintenance } from '../../stores/startup.ts';
import { getWalletKeys } from '../../stores/wallets.ts';

const config = getConfig();
const installer = getInstaller();
const bot = getBot();
const servers = getServers();
const maintenance = getServerMaintenance();
const walletKeys = getWalletKeys();

const dbPromise = getDbPromise();
const restarter = new Restarter(dbPromise, config as any);
const isRestarting = Vue.ref(false);
const restartError = Vue.ref('');

const options = Vue.ref({
  [AdvancedRestartOption.ReloadAppUi]: {
    isChecked: false,
    isDisabled: false,
    checkedBy: '',
  },
  [AdvancedRestartOption.RecreateLocalDatabase]: {
    isChecked: false,
    isDisabled: false,
    checkedBy: '',
  },
  [AdvancedRestartOption.RestartDockers]: {
    isChecked: false,
    isDisabled: false,
    checkedBy: '',
  },
  [AdvancedRestartOption.RebootServer]: {
    isChecked: false,
    isDisabled: false,
    checkedBy: '',
  },
  [AdvancedRestartOption.ResyncBiddingDataOnCloudMachine]: {
    isChecked: false,
    isDisabled: false,
    checkedBy: '',
  },
  [AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine]: {
    isChecked: false,
    isDisabled: false,
    checkedBy: '',
  },
  [AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine]: {
    isChecked: false,
    isDisabled: false,
    checkedBy: '',
  },
  [AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine]: {
    isChecked: false,
    isDisabled: false,
    checkedBy: '',
  },
});

function handleSubOption(key: keyof typeof options.value, subKey: keyof typeof options.value, isChecked: boolean) {
  const option = options.value[key];
  const subOption = options.value[subKey];

  if (isChecked) {
    subOption.checkedBy = subOption.isChecked ? subOption.checkedBy : key;
    subOption.isChecked = true;
  } else {
    if (subOption.checkedBy === key) {
      subOption.isChecked = false;
      subOption.checkedBy = '';
    }
  }
}

function toggleOption(key: AdvancedRestartOption) {
  const isChecked = !options.value[key].isChecked;
  if (key === AdvancedRestartOption.RebootServer || options.value[AdvancedRestartOption.RebootServer].isChecked) {
    for (const option of Object.values(options.value)) {
      option.isChecked = false;
      option.checkedBy = '';
    }
  }
  options.value[key].isChecked = isChecked;
  options.value[key].checkedBy = isChecked ? 'user' : '';

  if (key === AdvancedRestartOption.RecreateLocalDatabase) {
    handleSubOption(AdvancedRestartOption.RecreateLocalDatabase, AdvancedRestartOption.ReloadAppUi, isChecked);
  } else if (key === AdvancedRestartOption.RestartDockers) {
    handleSubOption(AdvancedRestartOption.RestartDockers, AdvancedRestartOption.ReloadAppUi, isChecked);
  } else if (key === AdvancedRestartOption.ResyncBiddingDataOnCloudMachine) {
    handleSubOption(
      AdvancedRestartOption.ResyncBiddingDataOnCloudMachine,
      AdvancedRestartOption.ReloadAppUi,
      isChecked,
    );
    handleSubOption(
      AdvancedRestartOption.ResyncBiddingDataOnCloudMachine,
      AdvancedRestartOption.RecreateLocalDatabase,
      isChecked,
    );
  } else if (key === AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine) {
    handleSubOption(
      AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine,
      AdvancedRestartOption.RestartDockers,
      isChecked,
    );
  } else if (key === AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine) {
    handleSubOption(
      AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine,
      AdvancedRestartOption.RestartDockers,
      isChecked,
    );
    handleSubOption(
      AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine,
      AdvancedRestartOption.ResyncBiddingDataOnCloudMachine,
      isChecked,
    );
  } else if (key === AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine) {
    handleSubOption(
      AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
      AdvancedRestartOption.ReloadAppUi,
      isChecked,
    );
    handleSubOption(
      AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
      AdvancedRestartOption.RecreateLocalDatabase,
      isChecked,
    );
    handleSubOption(
      AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
      AdvancedRestartOption.RestartDockers,
      isChecked,
    );
    handleSubOption(
      AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
      AdvancedRestartOption.ResyncBiddingDataOnCloudMachine,
      isChecked,
    );
    handleSubOption(
      AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
      AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine,
      isChecked,
    );
    handleSubOption(
      AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
      AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine,
      isChecked,
    );
  }
}

async function runSelectedOptions() {
  isRestarting.value = true;
  restartError.value = '';
  const toRestart = new Set<AdvancedRestartOption>();
  for (const [key, { isChecked }] of Object.entries(options.value)) {
    if (isChecked) {
      toRestart.add(key as AdvancedRestartOption);
    }
  }

  try {
    if (toRestart.has(AdvancedRestartOption.RebootServer)) {
      const shouldReboot = await confirm(
        'This briefly interrupts services. The app will back up application data, reboot the server, and reconnect.',
        { title: 'Reboot Server', okLabel: 'Reboot', cancelLabel: 'Cancel' },
      );
      if (!shouldReboot) return;
    }
    await restarter.run(toRestart, servers);
    for (const key of Object.keys(options.value)) {
      options.value[key as AdvancedRestartOption].isChecked = false;
      options.value[key as AdvancedRestartOption].checkedBy = '';
    }
  } catch (error) {
    restartError.value = error instanceof Error ? error.message : String(error);
  } finally {
    isRestarting.value = false;
  }
}

function updateDisabledOptions() {
  const isServerMissing = !config.isServerAdded;
  const isServerInstalling = config.isServerInstalling || installer.isRunning;

  options.value[AdvancedRestartOption.RecreateLocalDatabase].isDisabled = installer.isRunning;
  options.value[AdvancedRestartOption.RestartDockers].isDisabled = isServerInstalling;
  options.value[AdvancedRestartOption.RebootServer].isDisabled =
    isServerMissing ||
    isServerInstalling ||
    !config.isServerInstalled ||
    servers.isRunning ||
    servers.isRestarting ||
    !walletKeys.canAccessServer;
  options.value[AdvancedRestartOption.ResyncBiddingDataOnCloudMachine].isDisabled = isServerInstalling;
  options.value[AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine].isDisabled = isServerInstalling;
  options.value[AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine].isDisabled = isServerInstalling;
  options.value[AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine].isDisabled = isServerMissing;
}
Vue.watchEffect(updateDisabledOptions);
</script>
