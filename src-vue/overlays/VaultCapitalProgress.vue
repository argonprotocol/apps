<template>
  <div>
    <p
      v-if="progress.isComplete"
      data-testid="VaultCapitalProgress.complete"
      class="text-center font-bold text-slate-700"
    >
      Capital Updated
    </p>
    <template v-else>
      <ProgressBar :progress="progress.percent" :hasError="!!progress.error" class="mt-3 h-7" />
      <p class="mt-2 text-center text-slate-500" :class="{ 'text-red-700': progress.error }" role="status">
        {{ progress.error || progress.label }}
      </p>
      <p v-if="!progress.error" class="mt-3 text-center text-sm text-slate-500">
        You can close this overlay while the transaction finishes.
      </p>
      <button
        v-else
        type="button"
        :disabled="isSubmitting || isPending"
        aria-label="Retry vault capital change"
        class="text-argon-600 mt-3 cursor-pointer font-semibold underline disabled:opacity-40"
        @click="emit('retry')"
      >
        <template v-if="transaction.getStatus().isFinalized && !getTransactionFailureMessage(transaction)">
          Try Again
        </template>
        <template v-else>Edit Change</template>
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
import ProgressBar from '../components/ProgressBar.vue';
import type { MyVault } from '../lib/MyVault.ts';
import { getTransactionFailureMessage } from '../lib/TransactionInfo.ts';
import type { useVaultCapitalChange } from './helpers/useVaultCapitalChange.ts';

defineProps<{
  transaction: NonNullable<MyVault['data']['pendingAllocateTxInfo']>;
  progress: ReturnType<typeof useVaultCapitalChange>['progress'];
  isSubmitting: boolean;
  isPending: boolean;
}>();
const emit = defineEmits<{ (event: 'retry'): void }>();
</script>
