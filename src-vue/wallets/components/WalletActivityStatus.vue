<template>
  <span
    v-if="status === 'failed' || status === 'attention'"
    :title="error"
    class="inline-flex shrink-0 items-center justify-center gap-1 font-sans text-xs whitespace-nowrap text-yellow-700"
  >
    <AlertIcon class="size-3.5 shrink-0" />
    <template v-if="status === 'attention'">Needs attention</template>
    <template v-else>Failed</template>
  </span>
  <ProgressBar
    v-else-if="progress !== undefined"
    role="progressbar"
    :title="detail"
    :aria-label="`Progress for ${title}`"
    :aria-valuenow="progress"
    :aria-valuemin="0"
    :aria-valuemax="100"
    :progress="progress"
    :showLabel="false"
    class="h-1.5 w-14 shrink-0"
  />
  <span v-else class="inline-block w-14 text-center font-sans text-xs text-slate-500">Pending</span>
</template>

<script setup lang="ts">
import AlertIcon from '../../assets/alert.svg?component';
import ProgressBar from '../../components/ProgressBar.vue';

defineProps<{
  title: string;
  status: 'pending' | 'failed' | 'attention';
  progress?: number;
  error?: string;
  detail?: string;
}>();
</script>
