<template>
  <OverlayBase
    title="Winning Bids In Current Frame"
    :isOpen="isOpen"
    class="WinningBidsOverlay max-h-2/3 w-8/12 max-w-4xl text-base [&>h2]:mx-0 [&>h2]:px-5 [&>h2]:pt-4"
    data-testid="WinningBidsOverlay"
    @close="emit('close')"
    @pressEsc="emit('close')"
  >
    <div class="pt-0.5 pb-5 text-slate-700">
      <div
        v-if="loadError"
        role="alert"
        class="mx-5 my-3 flex items-center justify-between gap-4 rounded-md bg-red-50 px-4 py-3 text-red-800"
      >
        <span v-if="bids">Unable to refresh winning bids. Showing the last available results.</span>
        <span v-else>Unable to load winning bids.</span>
        <button type="button" class="shrink-0 cursor-pointer font-semibold underline" @click="loadCurrentFrame">
          Try Again
        </button>
      </div>

      <MiningBidTable
        v-if="bids"
        :key="currentFrameId"
        ariaLabel="Current auction bids"
        :bids="bids"
        emptyText="No current bids"
      />
      <p v-else-if="isLoading" role="status" class="px-5 py-8 text-center text-slate-500">Loading winning bids…</p>
      <footer v-if="otherBidCount !== undefined" class="px-5 pt-4 text-sm text-slate-500">
        {{ numeral(otherBidCount).format('0,0') }} other {{ otherBidCount === 1 ? 'bid was' : 'bids were' }} submitted
        and {{ otherBidCount === 1 ? 'is' : 'are' }} no longer in the winning list.
      </footer>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import numeral from 'numeral';
import type { IMiningFrameDetail, IWinningBid } from '@argonprotocol/apps-core';
import OverlayBase from '../OverlayBase.vue';
import MiningBidTable from './MiningBidTable.vue';
import { getBot } from '../../stores/startup.ts';
import { getMiningBotSubaccountCount } from '../../stores/mainchain.ts';
import { getWalletKeys } from '../../stores/wallets.ts';
import { getMyMiningSeats } from '../../stores/myMiningSeats.ts';

const props = defineProps<{ isOpen: boolean }>();
const emit = defineEmits<{ (event: 'close'): void }>();

const bot = getBot();
const walletKeys = getWalletKeys();
const myMiningSeats = getMyMiningSeats();

const currentFrameId = Vue.computed(() => myMiningSeats.latestFrameId);
const frameDetail = Vue.shallowRef<IMiningFrameDetail>();
const lastLiveBids = Vue.shallowRef<{ frameId: number; bids: IWinningBid[] }>();
const subaccounts = Vue.shallowRef<Awaited<ReturnType<typeof walletKeys.getMiningBotSubaccounts>>>();
const isLoading = Vue.ref(false);
const loadError = Vue.ref(false);
let loadRequestId = 0;

const liveBotState = Vue.computed(() => {
  if (
    bot.isReady &&
    bot.state?.currentFrameId === currentFrameId.value &&
    bot.state.currentAuctionSeatCount !== undefined
  ) {
    return bot.state;
  }
});
const bids = Vue.computed(() => {
  const retainedBids = lastLiveBids.value?.frameId === currentFrameId.value ? lastLiveBids.value.bids : undefined;
  const loadedBids = frameDetail.value?.frameId === currentFrameId.value ? frameDetail.value.winningBids : undefined;
  const winningBids = liveBotState.value?.winningBids ?? retainedBids ?? loadedBids;
  return winningBids?.map(bid => ({
    ...bid,
    subAccountIndex: subaccounts.value?.[bid.address]?.index ?? bid.subAccountIndex,
  }));
});
const otherBidCount = Vue.computed(() => {
  const detail = frameDetail.value;
  if (detail?.frameId !== currentFrameId.value) return undefined;
  return Math.max(0, detail.totalBidCount - detail.winningBids.length);
});

async function loadCurrentFrame() {
  const frameId = currentFrameId.value;
  if (!props.isOpen || frameId < 1) return;
  const requestId = ++loadRequestId;
  const retainedBidsAtRequest = lastLiveBids.value;
  isLoading.value = true;
  loadError.value = false;

  try {
    const [detail, addresses] = await Promise.all([
      bot.getClient().then(client => client.fetch('/mining-frame', frameId)),
      getMiningBotSubaccountCount().then(count => walletKeys.getMiningBotSubaccounts(count)),
    ]);
    if (requestId !== loadRequestId || !props.isOpen) return;
    if (detail.frameId !== frameId) throw new Error('Winning bids belong to a different frame');

    subaccounts.value = addresses;
    frameDetail.value = detail;
    if (frameId === currentFrameId.value && !liveBotState.value && lastLiveBids.value === retainedBidsAtRequest) {
      lastLiveBids.value = undefined;
    }
  } catch {
    if (requestId === loadRequestId && props.isOpen) loadError.value = true;
  } finally {
    if (requestId === loadRequestId) isLoading.value = false;
  }
}

Vue.watch(
  () => liveBotState.value?.winningBids,
  winningBids => {
    if (winningBids) lastLiveBids.value = { frameId: currentFrameId.value, bids: winningBids };
  },
  { immediate: true },
);

Vue.watch(
  () => bot.state?.currentTick,
  () => {
    if (props.isOpen && !liveBotState.value && !isLoading.value && !loadError.value) {
      void loadCurrentFrame();
    }
  },
);

Vue.watch(
  [() => props.isOpen, currentFrameId, () => bot.isReady],
  ([isOpen]) => {
    if (isOpen) {
      void loadCurrentFrame();
    } else {
      loadRequestId += 1;
      isLoading.value = false;
      loadError.value = false;
    }
  },
  { immediate: true },
);

Vue.onUnmounted(() => {
  loadRequestId += 1;
});
</script>
