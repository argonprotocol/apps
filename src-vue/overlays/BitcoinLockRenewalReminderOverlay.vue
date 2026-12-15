<template>
  <OverlayBase :isOpen="true" title="Your Bitcoin is at risk" class="w-120" @close="emit('close')">
    <template #title>
      <div class="text-xl font-bold text-slate-800/80">Your Bitcoin is at risk</div>
    </template>
    <div class="px-6 py-5">
      <p class="mb-6 text-slate-600">Renew or request an unlock by the dates below to avoid losing your Bitcoin.</p>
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
