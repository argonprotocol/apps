<template>
  <StepsHeader :isLoading="false" :hasError="false" :icon="CloudServerOutlineIcon" :items="items" />
</template>

<script setup lang="ts">
import StepsHeader, { type IStepHeaderItem } from './StepsHeader.vue';
import CloudServerOutlineIcon from '../assets/cloud-server-outline.svg?component';

const props = defineProps<{
  stage: 'setup' | 'activate' | 'complete';
  isWorking?: boolean;
}>();

const items: IStepHeaderItem[] = [
  {
    label: 'Set Up',
    tooltip: 'Prepare and sync a backup server while your current server keeps running.',
    isActive: () => props.stage === 'setup' && !props.isWorking,
  },
  {
    label: '',
    tooltip: 'Your current server stays active while the new server installs and syncs.',
    isActive: () => props.stage === 'setup' && !!props.isWorking,
  },
  {
    label: 'Activate',
    tooltip: 'Move your account, mining, and saved data to the backup server.',
    isActive: () => props.stage === 'activate' && !props.isWorking,
  },
  {
    label: '',
    tooltip: 'Copy your latest data and start your account and mining on the new server.',
    isActive: () => props.stage === 'activate' && !!props.isWorking,
  },
  {
    label: 'Complete',
    tooltip: 'Review the active server and remove the previous one.',
    isActive: () => props.stage === 'complete',
  },
];
</script>
