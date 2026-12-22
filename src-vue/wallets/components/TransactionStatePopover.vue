<template>
  <div
    v-if="placement === 'wallet' || pending.items.length || pending.error"
    :class="
      placement === 'wallet' ? 'pointer-events-auto absolute right-2 bottom-2 left-2 rounded-full bg-white' : 'contents'
    "
  >
    <!-- prettier-ignore -->
    <div :class="placement === 'wallet' ? 'border-argon-900 bg-argon-900/20 flex h-12 flex-row items-center rounded-full border px-5' : 'contents'">
      <DropdownMenuRoot v-model:open="isOpen">
        <DropdownMenuTrigger asChild :disabled="!pending.items.length && !pending.error">
          <button
            data-testid="WalletTransactionTracker.trigger"
            type="button"
            :aria-label="`Open transaction tracker: ${pending.pendingCount} pending, ${pending.failedCount} needs attention`"
            :class="placement === 'wallet' ? 'text-md flex cursor-pointer items-center gap-x-2 text-left disabled:cursor-default' : 'relative z-20 ml-2 flex cursor-pointer items-center gap-2 text-xs text-slate-500'"
            class="outline-none focus-visible:bg-slate-100"
            @click.stop
          >
            <span v-if="placement === 'sidebar'" class="tracker-status-icon relative block size-5">
              <AlertIcon v-if="pending.failedCount || pending.error" class="size-5 text-amber-700" />
              <Spinner v-else />
              <span v-if="pending.items.length" class="absolute -top-1 -right-2 min-w-4 rounded-full px-1 text-center leading-4 font-semibold text-white" :class="pending.failedCount || pending.error ? 'bg-amber-700' : 'bg-argon-600'">
                {{ pending.items.length }}
              </span>
            </span>
            <template v-else>
              <slot :pendingCount="pending.pendingCount" :failedCount="pending.failedCount">
                <AlertIcon v-if="pending.failedCount || pending.error" class="size-4 text-yellow-700" />
                <span v-if="pending.isLoading">Loading transactions...</span>
                <span v-else-if="pending.failedCount">{{ pending.failedCount }} Needs Attention · {{ pending.pendingCount }} Pending</span>
                <span v-else>{{ pending.pendingCount }} Transactions Pending</span>
              </slot>
              <ChevronUpIcon class="size-4" />
            </template>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            side="top"
            align="end" :alignOffset="-8"
            :sideOffset="8"
            :collisionPadding="10"
            :style="floatingZIndex"
            class="data-[state=open]:animate-slideUpAndFade"
            @closeAutoFocus="onCloseAutoFocus"
          >
            <div data-testid="WalletTransactionTracker.list" aria-label="Pending transactions" class="max-h-96 w-96 overflow-y-auto rounded-lg bg-white px-5 py-2 text-sm text-gray-700 shadow-2xl ring-1 ring-gray-900/20">
              <div v-if="pending.error" role="status" class="my-3 rounded border border-yellow-400/70 bg-yellow-100 px-3 py-2 text-yellow-900">
                Some transaction statuses could not be refreshed. {{ pending.error }}
                <button type="button" class="ml-1 cursor-pointer font-semibold underline" @click="pending.retry()">Retry</button>
              </div>
              <article
                v-for="(item, index) in pending.items"
                :key="'txInfo' in item ? item.id : `${item.direction}:${item.id}`"
                class="py-3"
                :class="{ 'border-t border-slate-200': index > 0 }"
              >
                <div class="flex items-center gap-2 font-semibold text-slate-700">
                  <AlertIcon v-if="item.progress.error" class="size-4 shrink-0 text-yellow-700" />
                  <span v-if="'txInfo' in item">{{ item.title }}</span>
                  <span v-else-if="item.bitcoinCreation">Creating a cosigner guarantee with {{ item.toLabel }}</span>
                  <span v-else>
                    <FormattedMoney
                      v-if="item.moveToken === MoveToken.BTC"
                      :satoshis="item.amount"
                      fixedCurrency="BTC"
                      symbol=""
                    />
                    <FormattedMoney
                      v-else-if="item.moveToken === MoveToken.ARGNOT"
                      :micronots="item.amount"
                      fixedCurrency="ARGNOT"
                      symbol=""
                    />
                    <FormattedMoney
                      v-else
                      :microgons="item.amount"
                      fixedCurrency="ARGN"
                      symbol=""
                    />
                    {{ item.moveToken }} from {{ item.fromLabel }} to {{ item.toLabel }}
                  </span>
                </div>
                <TransactionProgress
                  :progress="item.progress.progressPct"
                  :label="item.progress.detail || item.progress.stepLabel"
                  :hint="item.progress.hint"
                  :error="item.progress.error"
                  compact
                  class="mt-1"
                >
                  <template v-if="!('txInfo' in item) && item.bitcoinUtxo?.fundingRejectionReason === 'BelowMinimum'" #error>
                    <span class="text-sm">
                      This deposit is too small; send a new deposit
                      <template v-if="minimumDepositSatoshis != null">of at least <strong>{{ minimumDepositSatoshis.toLocaleString() }} sats.</strong></template>
                      <template v-else>meeting the minimum shown on your channel's receive screen.</template>
                    </span>
                  </template>
                  <template #actions>
                    <button
                      v-if="pending.canDismiss(item)"
                      type="button"
                      class="text-argon-600 cursor-pointer font-semibold underline"
                      @click="pending.dismiss(item)"
                    >Acknowledge &amp; Dismiss</button>
                  </template>
                </TransactionProgress>
              </article>
              <div class="border-t border-slate-200 py-3 text-right">
                <DropdownMenuItem asChild>
                  <button type="button" class="text-argon-600 cursor-pointer text-xs hover:underline" @click="basicEmitter.emit('openTransactionsOverlay')">View all transactions →</button>
                </DropdownMenuItem>
              </div>
            </div>
            <DropdownMenuArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
      <a v-if="placement === 'wallet'" :href="`${NetworkConfig.websiteHost}/docs/bridgeless-transfers`" target="_blank" class="ml-auto">Learn how transfers work --&gt;</a>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';
import { MoveToken, NetworkConfig } from '@argonprotocol/apps-core';
import { ChevronUpIcon } from '@heroicons/vue/20/solid';
import {
  DropdownMenuArrow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui';
import AlertIcon from '../../assets/alert.svg?component';
import Spinner from '../../components/Spinner.vue';
import FormattedMoney from '../../components/FormattedMoney.vue';
import TransactionProgress from '../../components/TransactionProgress.vue';
import basicEmitter from '../../emitters/basicEmitter.ts';
import { usePendingTransactions } from '../../stores/pendingTransactions.ts';
import { getBitcoinLocks } from '../../stores/bitcoin.ts';
import { useFloatingZIndex } from '../../overlays/helpers/OverlayZIndex.ts';

const props = withDefaults(defineProps<{ placement?: 'sidebar' | 'wallet' }>(), { placement: 'sidebar' });
const pending = usePendingTransactions();
const floatingZIndex = useFloatingZIndex(2);
const isOpen = ref(false);
const minimumDepositSatoshis = ref<bigint>();

watch(
  () =>
    isOpen.value &&
    pending.items.some(item => !('txInfo' in item) && item.bitcoinUtxo?.fundingRejectionReason === 'BelowMinimum'),
  async (open, _, onCleanup) => {
    if (!open) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    minimumDepositSatoshis.value = undefined;
    try {
      const minimum = await getBitcoinLocks().minimumSatoshiPerLock();
      if (!cancelled) minimumDepositSatoshis.value = minimum;
    } catch (error) {
      console.warn('[TransactionStatePopover] Unable to load Bitcoin deposit minimum', error);
    }
  },
);

function onCloseAutoFocus(event: Event): void {
  if (props.placement === 'wallet') event.preventDefault();
}
</script>

<style scoped>
@reference "../../main.css";
.tracker-status-icon :deep(.Spinner) {
  @apply left-0 mr-0 size-5 min-h-5 min-w-5;
  border-width: 6px;
}
</style>
