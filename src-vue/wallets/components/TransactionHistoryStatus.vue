<template>
  <div
    v-if="recovery.state !== 'ready'"
    role="status"
    class="inline-flex shrink-0 items-center gap-2 font-normal tracking-normal text-slate-500 normal-case"
  >
    <Spinner v-if="recovery.state !== 'error'" class="history-status-spinner" aria-hidden="true" />
    <span>
      <template v-if="parenthesized">(</template>
      <template v-if="recovery.state === 'error'">Couldn’t update history</template>
      <template v-else>Updating history</template>
      <template v-if="parenthesized">)</template>
    </span>
    <button
      v-if="recovery.state === 'error'"
      type="button"
      class="text-argon-600 cursor-pointer font-semibold hover:underline"
      @click="emit('retry')"
    >
      Retry
    </button>
  </div>
</template>

<script setup lang="ts">
import type { WalletHistoryRecovery } from '../../lib/recovery/WalletHistory.ts';
import Spinner from '../../components/Spinner.vue';

defineProps<{ recovery: WalletHistoryRecovery['data']; parenthesized?: boolean }>();
const emit = defineEmits<{ retry: [] }>();
</script>

<style scoped>
@reference "../../main.css";

.history-status-spinner {
  @apply left-0 mr-0 h-4 min-h-4 w-4 min-w-4;
  border-width: 2px;
}
</style>
