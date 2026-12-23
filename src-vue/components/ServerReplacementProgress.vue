<template>
  <div
    :role="needsAttention ? 'alert' : 'status'"
    :class="{
      'border-yellow-400/70 bg-yellow-100 text-yellow-900': needsAttention,
      'border-slate-300/70 bg-slate-50 text-slate-700': !needsAttention,
    }"
    class="border-b font-normal"
  >
    <div class="flex items-center gap-3">
      <AlertIcon v-if="needsAttention" class="h-4 shrink-0 text-yellow-700" />
      <InformationCircleIcon
        v-else-if="config.serverReplacement?.phase === 'ready' || config.serverReplacement?.phase === 'complete'"
        class="text-argon-600 size-5 shrink-0"
      />
      <Spinner
        v-else-if="config.serverReplacement?.phase !== 'installing' || !currentStep"
        class="mr-0! h-4! min-h-4! w-4! min-w-4! shrink-0 border-2!"
        aria-hidden="true"
      />
      <div v-if="config.serverReplacement?.phase === 'ready'" class="min-w-0 grow">
        Replacement server is ready to activate.
      </div>
      <div v-else-if="config.serverReplacement?.phase === 'complete'" class="min-w-0 grow">
        Your new server is active. You can delete the previous server.
      </div>
      <div v-else class="min-w-0 grow">
        <p
          v-if="config.serverReplacement?.phase === 'preparing' || config.serverReplacement?.phase === 'installing'"
          class="font-semibold"
        >
          Creating replacement server
        </p>
        <p v-else class="font-semibold">Replacement server</p>
        <p v-if="servers.replacementError" class="break-words">{{ servers.replacementError }}</p>
        <template v-else-if="config.serverReplacement?.phase === 'installing'">
          <p v-if="!currentStep">Checking installation progress…</p>
        </template>
        <p v-else-if="config.serverReplacement?.phase === 'preparing' && servers.isRunning">Backing up and preparing</p>
        <p v-else-if="config.serverReplacement?.phase === 'preparing'">Setup needs to continue</p>
        <p v-else-if="servers.isRunning || installer.isRunning">Moving your account and mining</p>
        <p v-else>Activation needs to continue</p>
      </div>
      <button
        v-if="showAction"
        @click="emit('open')"
        class="text-argon-600 border-argon-600 hover:bg-argon-600/5 shrink-0 cursor-pointer rounded-md border px-4 py-1 font-normal"
        type="button"
      >
        <template v-if="config.serverReplacement?.phase === 'ready'">Activate</template>
        <template v-else-if="config.serverReplacement?.phase === 'complete'">Finish Replacement</template>
        <template v-else>View Progress</template>
      </button>
    </div>
    <template v-if="config.serverReplacement?.phase === 'installing' && currentStep">
      <ProgressBar
        :progress="(completedSteps * 100) / stepLabels.length"
        :showLabel="false"
        :hasError="needsAttention"
        role="progressbar"
        aria-label="Replacement server installation"
        :aria-valuenow="completedSteps"
        :aria-valuemax="stepLabels.length"
        class="mt-3 h-4"
      />
      <p class="mt-1 text-sm opacity-70">
        <template v-if="!servers.replacementError">{{ currentStep.options[1] }} ·</template>
        {{ completedSteps }} of {{ stepLabels.length }} steps complete
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { InformationCircleIcon } from '@heroicons/vue/24/outline';
import ProgressBar from './ProgressBar.vue';
import Spinner from './Spinner.vue';
import AlertIcon from '../assets/alert.svg?component';
import { stepLabels } from '../lib/InstallerStep.ts';
import { InstallStepStatusType } from '../lib/ServerAdmin.ts';
import { getConfig } from '../stores/config.ts';
import { getInstaller, getServers } from '../stores/startup.ts';

withDefaults(defineProps<{ showAction?: boolean }>(), { showAction: true });
const emit = defineEmits<{ open: [] }>();
const config = getConfig();
const servers = getServers();
const installer = getInstaller();

const currentStep = Vue.computed(() => {
  if (!Object.keys(servers.replacementSteps).length) return;
  return (
    stepLabels.find(step => servers.replacementSteps[step.key] === InstallStepStatusType.Started) ??
    stepLabels.find(step => servers.replacementSteps[step.key] !== InstallStepStatusType.Finished)
  );
});
const completedSteps = Vue.computed(
  () => stepLabels.filter(step => servers.replacementSteps[step.key] === InstallStepStatusType.Finished).length,
);
const needsAttention = Vue.computed(() => {
  const phase = config.serverReplacement?.phase;
  if (phase === 'complete') return false;
  if (servers.replacementError) return true;
  if (phase === 'preparing') return !servers.isRunning;
  if (phase === 'switching' || phase === 'activating') return !servers.isRunning && !installer.isRunning;
  return false;
});
</script>
