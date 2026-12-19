<template>
  <div data-testid="TransactionProgress" :class="compact ? 'space-y-1 text-xs' : 'space-y-4 text-center'">
    <p v-if="compact && label" class="text-slate-500" role="status">{{ label }}</p>
    <p v-if="showPercentage && progress !== undefined && !error" class="text-argon-700 text-center text-4xl font-bold">
      {{ numeral(progress).format('0.00') }}%
    </p>
    <ProgressBar
      v-if="progress !== undefined && !error"
      data-testid="TransactionProgress.bar"
      :progress="progress"
      :showLabel="false"
      :class="compact ? 'h-1.5' : 'h-4'"
      role="progressbar"
      :aria-label="label || 'Transaction progress'"
      :aria-valuenow="progress"
      :aria-valuemin="0"
      :aria-valuemax="100"
    />
    <p v-if="!compact && label" class="font-medium" role="status">{{ label }}</p>
    <p v-if="detail" class="font-light text-slate-500">{{ detail }}</p>
    <p v-if="hint" class="text-xs font-light text-slate-500">{{ hint }}</p>
    <div
      v-if="error"
      data-testid="TransactionProgress.error"
      role="alert"
      :class="{
        'break-words text-amber-700': compact,
        'rounded-md border border-red-200 bg-red-50 px-3 py-2 [overflow-wrap:anywhere] whitespace-pre-wrap text-red-700':
          !compact,
      }"
    >
      <slot name="error">{{ error }}</slot>
    </div>
    <div v-if="$slots.actions" :class="compact ? 'flex items-center gap-3 pt-1' : ''">
      <slot name="actions" />
    </div>
  </div>
</template>

<script setup lang="ts">
import ProgressBar from './ProgressBar.vue';
import numeral from '../lib/numeral.ts';

defineProps<{
  progress?: number;
  label?: string;
  detail?: string;
  hint?: string;
  error?: string;
  compact?: boolean;
  showPercentage?: boolean;
}>();
</script>
