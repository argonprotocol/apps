<template>
  <TransactionStatePopover placement="wallet">
    <template #default="{ pendingCount, failedCount }">
      <WalletGuideAnchor
        :autoOpenGuidance="showBitcoinGuide"
        :label="pendingCount ? 'Please Wait' : 'View Status'"
        :open="hasGuidedTransfer"
        :guidance="
          showBitcoinGuide
            ? 'Waiting for Bitcoin confirmations. Once your Bitcoin is ready, we will guide you to create a Liquid. Open Transactions Pending to watch progress.'
            : 'Open Transactions Pending to watch your ARGN transfer.'
        "
      >
        <span class="flex items-center gap-x-2">
          <AlertIcon v-if="failedCount || pending.error" class="size-4 text-yellow-700" />
          <span v-if="pending.isLoading">Loading transactions...</span>
          <span v-else-if="pending.error && !pending.items.length">Transaction status unavailable</span>
          <span v-else-if="failedCount">{{ failedCount }} Needs Attention · {{ pendingCount }} Pending</span>
          <span v-else>{{ pendingCount }} Transactions Pending</span>
        </span>
      </WalletGuideAnchor>
    </template>
  </TransactionStatePopover>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { MoveToken } from '@argonprotocol/apps-core';
import AlertIcon from '../../assets/alert.svg?component';
import WalletGuideAnchor from './WalletGuideAnchor.vue';
import TransactionStatePopover from './TransactionStatePopover.vue';
import { usePendingTransactions } from '../../stores/pendingTransactions.ts';

const props = defineProps<{ showTransferGuide?: boolean; showBitcoinGuide?: boolean }>();
const pending = usePendingTransactions();
const hasGuidedTransfer = computed(() =>
  pending.items.some(item => {
    if ('txInfo' in item) return false;
    if (item.direction !== 'inbound' || item.bitcoinCreation || item.inboundTransfer?.transferState.needsAttention)
      return false;
    return (
      (props.showTransferGuide && item.moveToken === MoveToken.ARGN) ||
      (props.showBitcoinGuide && item.moveToken === MoveToken.BTC)
    );
  }),
);
</script>
