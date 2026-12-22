<template>
  <section data-testid="RecentBlocks" class="shrink-0 rounded border border-slate-400/30 bg-white px-2 py-2 shadow">
    <header class="flex flex-wrap items-center justify-between gap-x-4 px-2 pb-2 select-none">
      <h2 class="text-lg font-bold text-slate-700/50">Recently Added Blocks</h2>
      <div v-if="nextBlockAt" class="text-sm text-gray-400">
        <CountdownClock :time="nextBlockAt" v-slot="{ minutes, seconds }">
          <span>
            Next block is expected to be mined in
            <template v-if="minutes">{{ minutes }}m,</template>
            {{ seconds }}s
          </span>
        </CountdownClock>
      </div>
    </header>

    <div v-if="cards.length" class="relative flex justify-end overflow-hidden px-1 pb-1">
      <div ref="blockTrack" class="flex w-max shrink-0 gap-2 will-change-transform">
        <article
          v-for="(card, index) in cards"
          :key="card.block.hash"
          :data-block-number="card.block.number"
          :aria-label="`Block ${card.block.number}`"
          class="relative w-56 shrink-0 rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-gray-500 shadow-sm"
          :class="index === cards.length - 1 ? 'bg-argon-20' : 'bg-white'"
        >
          <LinkIcon
            v-if="index > 0"
            aria-hidden="true"
            class="absolute top-1/2 -left-4 z-10 size-6 -translate-y-1/2 rotate-45 rounded bg-white text-gray-400"
          />
          <div class="flex items-center justify-between gap-2 border-b border-slate-300 pb-1 font-bold">
            <span class="flex min-w-0 items-center gap-1 text-gray-600">
              <span v-if="card.seatId" class="shrink-0">{{ card.seatId }}</span>
              <span v-else class="shrink-0">#{{ numeral(card.block.number).format('0,0') }}</span>
              <span v-if="card.addressLabel" :title="card.addressLabel" class="truncate text-gray-400">
                {{ card.addressLabel }}
              </span>
            </span>
            <!-- prettier-ignore -->
            <span class="whitespace-nowrap text-gray-400">
              <FormattedMoney
                :microgons="
                  card.block.microgons + currency.convertMicronotTo(card.block.micronots, UnitOfMeasurement.Microgon)
                "
              />,
              <template v-if="card.ageSeconds < 60">{{ card.ageSeconds }}s ago</template>
              <template v-else-if="card.ageSeconds < 3600">{{ Math.floor(card.ageSeconds / 60) }}m ago</template>
              <template v-else-if="card.ageSeconds < 86400">{{ Math.floor(card.ageSeconds / 3600) }}h ago</template>
              <template v-else>{{ Math.floor(card.ageSeconds / 86400) }}d ago</template>
            </span>
          </div>
          <dl class="divide-y divide-slate-200">
            <div class="flex justify-between pt-1">
              <dt>ARGN</dt>
              <dd>
                <FormattedMoney :microgons="card.block.microgons" :fixedCurrency="UnitOfMeasurement.ARGN" />
              </dd>
            </div>
            <div class="flex justify-between">
              <dt>ARGNOT</dt>
              <dd>
                <FormattedMoney :micronots="card.block.micronots" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
              </dd>
            </div>
            <div class="flex justify-between">
              <dt>TXN</dt>
              <dd>{{ numeral(card.block.transactionCount).format('0,0') }}</dd>
            </div>
          </dl>
        </article>
      </div>
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-y-0 left-0 z-20 w-12 bg-linear-to-r from-white to-transparent"
      />
    </div>
    <div v-else class="flex h-28 items-center justify-center text-sm text-gray-400">
      <span v-if="recentBlocks.isLoading">Loading recent blocks…</span>
      <span v-else-if="!recentBlocks.error">No blocks have been mined yet.</span>
    </div>
    <div
      v-if="recentBlocks.error"
      role="status"
      class="flex items-center justify-end gap-2 px-2 pt-1 text-sm text-gray-500"
    >
      <span>{{ recentBlocks.error }}</span>
      <button
        type="button"
        :disabled="recentBlocks.isLoading"
        class="text-argon-600 cursor-pointer underline disabled:opacity-50"
        @click="recentBlocks.refresh()"
      >
        Retry
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import FormattedMoney from '../../../components/FormattedMoney.vue';
import * as Vue from 'vue';
import dayjs from 'dayjs';
import { useNow, usePreferredReducedMotion } from '@vueuse/core';
import { LinkIcon } from '@heroicons/vue/24/outline';
import type { IMiningSeat, IMiningSlot } from '@argonprotocol/apps-core';
import CountdownClock from '../../../components/CountdownClock.vue';
import { useBlockchainStore, type IBlock } from '../../../stores/blockchain.ts';
import { getCurrency } from '../../../stores/currency.ts';
import numeral from '../../../lib/numeral.ts';
import { UnitOfMeasurement } from '../../../lib/Currency.ts';
import { TICK_MILLIS } from '../../../lib/Env.ts';
import { getAddressBook } from '../../../stores/addressBook.ts';

const props = defineProps<{ frameSlots: IMiningSlot[] }>();
const { recentBlocks } = useBlockchainStore();
const currency = getCurrency();
const addressBook = getAddressBook();

const blockTrack = Vue.ref<HTMLElement>();
const displayedBlocks = Vue.shallowRef(recentBlocks.blocks);
const reducedMotion = usePreferredReducedMotion();
let queuedBlocks: IBlock[] | undefined;
let animationCompletion: Promise<void> | undefined;
let trackAnimation: Animation | undefined;
let isDisposed = false;

Vue.watch(
  () => recentBlocks.blocks,
  blocks => {
    queuedBlocks = blocks;
    flushBlockUpdates();
  },
);
Vue.watch(reducedMotion, preference => {
  if (preference === 'reduce') trackAnimation?.cancel();
});

function flushBlockUpdates() {
  if (isDisposed || !queuedBlocks || animationCompletion) return;
  const blocks = queuedBlocks;
  queuedBlocks = undefined;
  animationCompletion = presentBlocks(blocks).finally(() => {
    animationCompletion = undefined;
    flushBlockUpdates();
  });
}

async function presentBlocks(blocks: IBlock[]) {
  const previousBlocks = displayedBlocks.value;
  const combinedBlocks = [
    ...blocks,
    ...previousBlocks.filter(previous => !blocks.some(block => block.hash === previous.hash)),
  ];
  const addedBlockCount = combinedBlocks.length - previousBlocks.length;
  const isContinuousUpdate =
    previousBlocks.length > 0 &&
    addedBlockCount > 0 &&
    previousBlocks.every((block, index) => block.hash === combinedBlocks[addedBlockCount + index].hash);
  if (!isContinuousUpdate || reducedMotion.value === 'reduce') {
    displayedBlocks.value = blocks;
    return;
  }

  // Keep the departing cards in normal flow so every card shares the track's single clock.
  displayedBlocks.value = combinedBlocks;
  try {
    await Vue.nextTick();
    const track = blockTrack.value;
    const card = track?.firstElementChild;
    if (isDisposed || !track || !card || Vue.unref(reducedMotion) === 'reduce') return;
    const spacing = card.getBoundingClientRect().width + parseFloat(getComputedStyle(track).columnGap);
    trackAnimation = track.animate(
      [{ transform: `translateX(${spacing * addedBlockCount}px)` }, { transform: 'translateX(0)' }],
      { duration: 450, easing: 'ease' },
    );
    await trackAnimation.finished.catch(() => undefined);
  } finally {
    trackAnimation = undefined;
    if (!isDisposed) displayedBlocks.value = blocks;
  }
}

const now = useNow({ interval: 1000 });
const nextBlockAt = Vue.computed(() =>
  recentBlocks.latestHeader ? dayjs.utc(recentBlocks.latestHeader.blockTime + TICK_MILLIS) : undefined,
);
const seatsByAddress = Vue.computed(() => {
  const seats = new Map<string, IMiningSeat>();
  for (const slot of props.frameSlots) {
    for (const seat of slot.seats) {
      if (seat.miner) seats.set(seat.miner.address, seat);
    }
  }
  return seats;
});
const cards = Vue.computed(() =>
  [...displayedBlocks.value].reverse().map(block => {
    const seat = seatsByAddress.value.get(block.author);
    return {
      block,
      seatId: seat?.id,
      addressLabel: seat?.miner?.isOurs ? 'You' : addressBook.getName(block.author, seat?.miner?.fundingAddress),
      ageSeconds: Math.max(0, Math.floor((now.value.getTime() - block.timestamp.valueOf()) / 1000)),
    };
  }),
);

let unsubscribe: (() => void) | undefined;
Vue.onMounted(() => {
  unsubscribe = recentBlocks.subscribe();
});
Vue.onBeforeUnmount(() => {
  isDisposed = true;
  trackAnimation?.cancel();
  queuedBlocks = undefined;
  unsubscribe?.();
});
</script>
