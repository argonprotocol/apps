<!-- prettier-ignore -->
<template>
  <div class="Component InstallProgress flex flex-col grow relative h-full">
    <ul class="flex flex-col grow relative h-full">
      <template v-for="(stepLabel, index) in steps ?? stepLabels" :key="stepLabel.key">
        <InstallProgressStep
          :stepLabel="stepLabel"
          :stepIndex="index"
          :stepsCount="(steps ?? stepLabels).length"
          :isCompact="isCompact"
          :installation="installation"
          :class="index ? '' : 'border-t-transparent'"
        />
      </template>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { stepLabels, type IStepLabel } from '../lib/InstallerStep';
import InstallProgressStep from './InstallProgressStep.vue';
import type { IConfigServerInstallDetails } from '../interfaces/IConfig.ts';
const props = defineProps<{
  isCompact?: boolean;
  installation?: IConfigServerInstallDetails;
  steps?: IStepLabel[];
}>();
</script>

<style>
@reference "../main.css";
</style>
