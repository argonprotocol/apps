<!-- prettier-ignore -->
<template>
  <ul class="flex flex-col px-3">
    <li
      @click="goTo('mnemonics')"
      class="group flex flex-row items-center cursor-pointer hover:text-argon-600 hover:bg-gradient-to-r hover:from-transparent hover:to-argon-menu-hover/70 rounded-md py-4"
    >
      <span class="relative flex flex-row items-center">
        <PasswordIcon class="w-5 h-5 mr-2 opacity-70 group-hover:text-argon-600" />
        View Account Recovery Mnemonic
        <ArrowCalloutButton
          v-if="controller.activeGuideId === OperationalStepId.BackupMnemonic"
          class="absolute top-1/2 -right-4 -translate-y-1/2 translate-x-full z-50"
          guidance="This opens your secret passphrase."
        />
      </span>
    </li>
    <li class="h-[1px] border-t border-slate-300 border-dashed my-4" />
    <li
      @click="goTo('accountSecurity')"
      class="group flex flex-row items-center cursor-pointer hover:text-argon-600 hover:bg-gradient-to-r hover:from-transparent hover:to-argon-menu-hover/70 rounded-md py-4"
    >
      <EncryptionFileIcon class="w-5 h-5 mr-2 opacity-70 group-hover:text-argon-600" />
      Account Security
    </li>
    <template v-if="config.isServerAdded">
      <li class="h-[1px] border-t border-slate-300 border-dashed my-4" />
      <li
        @click="goTo('serverBackup')"
        class="group flex flex-row items-center cursor-pointer hover:text-argon-600 hover:bg-gradient-to-r hover:from-transparent hover:to-argon-menu-hover/70 rounded-md py-4"
      >
        <span class="mr-2 flex h-5 w-5 items-center justify-center opacity-70 group-hover:text-argon-600">
          <CircleStackIcon class="h-6 w-6 shrink-0" />
        </span>
        Server Data Backup
      </li>
    </template>
  </ul>
</template>

<script setup lang="ts">
import EncryptionFileIcon from '../../assets/encryption-file.svg?component';
import PasswordIcon from '../../assets/password.svg?component';
import { CircleStackIcon } from '@heroicons/vue/24/solid';
import { OperationalStepId, useCertificationController } from '../../stores/certificationController.ts';
import ArrowCalloutButton from '../../components/ArrowCalloutButton.vue';
import { getConfig } from '../../stores/config.ts';
import type { SecuritySettingsScreen } from '../../emitters/basicEmitter.ts';

const controller = useCertificationController();
const config = getConfig();

const emit = defineEmits(['close', 'goTo']);

function goTo(screen: SecuritySettingsScreen) {
  emit('goTo', screen);
}
</script>
