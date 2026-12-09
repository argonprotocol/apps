<template>
  <div class="relative flex h-screen w-screen cursor-default flex-col overflow-hidden">
    <div
      class="pointer-events-none absolute right-3 bottom-2 z-50 rounded-full border px-2.5 py-1 text-xs font-semibold shadow-sm"
      :class="
        interactive
          ? 'border-emerald-500/40 bg-emerald-50 text-emerald-800'
          : 'border-slate-400/40 bg-white/90 text-slate-600'
      "
    >
      {{ scenarioLabel ?? (interactive ? 'Interactive scenario' : 'Fixed state preview') }}
    </div>
    <div :inert="!interactiveTopBar">
      <TopBar :bitcoinExpiryNotices="bitcoinExpiryNotices" :bitcoinRenewals="bitcoinRenewals" />
    </div>
    <div class="flex min-h-0 grow flex-row gap-x-2 overflow-scroll p-2">
      <div :inert="!interactiveNavigation" class="flex">
        <LeftBar :hasStabilizerOpportunity="hasStabilizerOpportunity" />
      </div>
      <main :inert="!interactive" class="relative flex min-h-0 grow flex-col overflow-hidden">
        <div class="flex min-h-0 grow flex-col overflow-x-hidden overflow-y-auto">
          <slot />
        </div>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import LeftBar from '../../src-vue/navigation/LeftBar.vue';
import TopBar from '../../src-vue/navigation/TopBar.vue';
import type { IBitcoinLockExpiryNotice } from '../../src-vue/lib/Alerts.ts';
import type { IBitcoinRenewalProgress } from '../../src-vue/wallets/walletOverlayState.ts';

withDefaults(
  defineProps<{
    interactive?: boolean;
    interactiveNavigation?: boolean;
    interactiveTopBar?: boolean;
    scenarioLabel?: string;
    hasStabilizerOpportunity?: boolean;
    bitcoinExpiryNotices?: IBitcoinLockExpiryNotice[];
    bitcoinRenewals?: IBitcoinRenewalProgress[];
  }>(),
  { bitcoinExpiryNotices: () => [] },
);
</script>

<style scoped>
[inert] :deep(a),
[inert] :deep(button),
[inert] :deep(.cursor-pointer) {
  cursor: default !important;
}
</style>
