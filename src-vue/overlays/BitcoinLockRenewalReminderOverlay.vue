<template>
  <OverlayBase :isOpen="true" title="Your Bitcoin is at risk" class="w-120" @close="emit('close')">
    <template #title>
      <div class="text-xl font-bold text-slate-800/80">Your Bitcoin is at risk</div>
    </template>
    <div class="px-6 py-5">
      <p class="mb-3 text-slate-600">
        These Bitcoin locks are due for renewal. Renew by the dates shown below; missing the deadline could lead to the
        loss of your locked Bitcoin.
      </p>
      <p class="mb-6 text-sm text-slate-500">
        You’ll review the new term and fees before signing a renewal request. Your cosigner must also accept and sign,
        and Bitcoin must confirm the transaction. You can request an unlock instead, before the same deadline.
      </p>
      <BitcoinLockRenewalNotice v-for="notice in notices" :key="notice.lock.uuid" :notice="notice" />
      <div class="mt-6 flex justify-end">
        <button
          type="button"
          class="cursor-pointer rounded-md border border-slate-300 px-5 py-2 text-slate-600 hover:bg-slate-50"
          @click="emit('close')"
        >
          Remind me tomorrow
        </button>
      </div>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import OverlayBase from './OverlayBase.vue';
import BitcoinLockRenewalNotice from '../wallets/components/BitcoinLockRenewalNotice.vue';
import type { IBitcoinLockExpiryNotice } from '../lib/Alerts.ts';

defineProps<{ notices: IBitcoinLockExpiryNotice[] }>();
const emit = defineEmits<{ close: [] }>();
</script>
