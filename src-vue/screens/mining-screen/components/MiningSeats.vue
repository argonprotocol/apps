<template>
  <TooltipProvider :delayDuration="300" :skipDelayDuration="0" :disableHoverableContent="true">
    <div ref="seatGridContainerElem" class="h-full w-full min-w-0">
      <div class="seat-grid" :style="seatGridStyle">
        <TooltipRoot v-for="item of gridSeats" :key="`seat-id-${item.seat.id}`">
          <TooltipTrigger
            :class="
              twMerge(
                'seat-dot relative flex flex-row items-center justify-center border text-sm transition-colors duration-500',
                getSeatBorderClasses(item.seat, item.hasAuction),
                getSeatBackgroundClasses(item.seat),
                getLastBlockMinerSeatClasses(item.seat, item.hasAuction),
                item.isUnavailableForBids ? 'opacity-80' : '',
              )
            "
            @mouseenter="setHoveredSlotId(item.seat.slotId)"
            @mouseleave="clearHoveredSlotId(item.seat.slotId)"
            @focus="setHoveredSlotId(item.seat.slotId)"
            @blur="clearHoveredSlotId(item.seat.slotId)"
          >
            <svg v-if="item.startingFrameId !== null" viewBox="0 0 36 36" class="seat-progress-ring" aria-hidden="true">
              <circle
                cx="18"
                cy="18"
                r="17.2"
                pathLength="100"
                :stroke-dasharray="`${getSeatProgressPct(item.startingFrameId)} 100`"
                :class="twMerge('seat-progress-value', getSeatProgressColorClasses(item.seat, item.hasAuction))"
              />
            </svg>
            <span
              v-if="props.isLiveFrame && item.seat.miner?.address === props.lastBlockMinerAddress"
              class="relative z-10 flex h-full w-full items-center justify-center"
            >
              <MinerIcon class="h-[54%] w-[54%] text-white" />
            </span>
            <span
              v-else
              class="seat-label relative z-10 opacity-50"
              :class="item.seat.miner?.isOurs && item.hasAuction ? 'underline' : ''"
            >
              {{ item.seat.id }}
            </span>
          </TooltipTrigger>
          <TooltipPortal>
            <TooltipContent
              side="bottom"
              align="center"
              :sideOffset="-5"
              :collisionPadding="9"
              :style="floatingZIndex"
              class="mining-seat-tooltip pointer-events-none relative"
            >
              <SeatTooltip
                :seat="item.seat"
                :frameId="props.frameId"
                :isLiveFrame="props.isLiveFrame"
                :startingFrameId="item.startingFrameId"
                :ourBidAddresses="ourBidAddresses"
                :hasAuction="item.hasAuction"
                :isUnavailableForBids="item.isUnavailableForBids"
                :tooltipStats="
                  item.seat.miner ? seatTooltipStatsByStartingFrameId[item.seat.miner.startingFrameId] : null
                "
              />
              <TooltipArrow
                :width="27"
                :height="15"
                class="z-20 -mt-px fill-white stroke-slate-800/20 stroke-[0.5px]"
              />
            </TooltipContent>
          </TooltipPortal>
        </TooltipRoot>
      </div>
    </div>
  </TooltipProvider>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { twMerge } from 'tailwind-merge';
import { IMiningSeat, IMiningSlot, IMiningSlotBid, normalizeMiningSeatSlots } from '@argonprotocol/apps-core';
import { getBlockWatch, getMining, getMiningFrames } from '../../../stores/mainchain.ts';
import { getMiningBotSubaccountCount } from '../../../stores/mainchain.ts';
import { getWalletKeys, useWallets } from '../../../stores/wallets.ts';
import { TooltipArrow, TooltipContent, TooltipPortal, TooltipProvider, TooltipRoot, TooltipTrigger } from 'reka-ui';
import { getDbPromise } from '../../../stores/helpers/dbPromise.ts';
import { getMyMiningSeats } from '../../../stores/myMiningSeats.ts';
import SeatTooltip from './SeatTooltip.vue';
import MinerIcon from '../../../assets/miner.svg?component';
import { getMiningSeatProgressAtFrame } from '../miningSeatProgress.ts';
import type { IMiningSeatRewardTerms } from '../../../interfaces/db/ICohortRecord.ts';
import { useFloatingZIndex } from '../../../overlays/helpers/OverlayZIndex.ts';

type IMiningDisplaySeat = IMiningSeat & {
  startingFrameId?: number | null;
};

type IMiningDisplaySlot = Omit<IMiningSlot, 'seats'> & {
  seats: IMiningDisplaySeat[];
};

const props = defineProps<{
  isLiveFrame: boolean;
  frameId: number;
  lastBlockMinerAddress?: string;
  frameSlots?: IMiningDisplaySlot[] | null;
}>();

const mining = getMining();
const miningFrames = getMiningFrames();
const myMiningSeats = getMyMiningSeats();
const dbPromise = getDbPromise();
const wallets = useWallets();
const walletKeys = getWalletKeys();
const floatingZIndex = useFloatingZIndex();

const currentAuctionSlot = Vue.computed(() => {
  const miningSlotId = (props.frameId % 10) + 1;
  return miningSlotId < 10 ? miningSlotId : 0;
});

const seatGridContainerElem = Vue.ref<HTMLElement | null>(null);
const seatGridWidth = Vue.ref(0);
const seatGridHeight = Vue.ref(0);
let seatGridObserver: ResizeObserver | null = null;

const slots = Vue.ref<IMiningDisplaySlot[]>([]);

const ourBidAddresses = Vue.ref<Set<string>>(new Set());
const hoveredSlotId = Vue.ref<number | null>(null);
const seatTooltipStatsByStartingFrameId = Vue.ref<Record<number, IMiningSeatRewardTerms | null>>({});

let clearHoveredSlotIdTimeout: ReturnType<typeof setTimeout> | null = null;
let stopBlockWatchSubscription: (() => void) | null = null;
let isRefreshingSeats = false;
let shouldRefreshSeatsAgain = false;
let isRefreshingSeatTooltipStats = false;
let shouldRefreshSeatTooltipStatsAgain = false;

const gridSeats = Vue.computed<
  { seat: IMiningDisplaySeat; startingFrameId: number | null; hasAuction: boolean; isUnavailableForBids: boolean }[]
>(() => {
  return slots.value.flatMap(slot => {
    return slot.seats.map(seat => {
      const isCurrentAuctionSlot = slot.slotId === currentAuctionSlot.value;
      const isUnavailableForBids =
        props.isLiveFrame && isCurrentAuctionSlot && seat.miner !== null && seat.bid === null;

      return {
        seat,
        startingFrameId: getSeatStartingFrameId(seat),
        hasAuction: isCurrentAuctionSlot && !isUnavailableForBids,
        isUnavailableForBids,
      };
    });
  });
});

const seatGridStyle = Vue.computed((): Record<string, string> => {
  const dotCount = gridSeats.value.length;
  if (!dotCount) {
    return {};
  }

  const gap = dotCount > 500 ? 4 : 6;
  const width = Math.max(seatGridWidth.value, 1);
  const height = Math.max(seatGridHeight.value, 1);
  const cols = Math.max(1, Math.ceil(Math.sqrt((dotCount * width) / height)));
  const rows = Math.max(1, Math.ceil(dotCount / cols));
  let dotPx = Math.max(3, Math.floor(Math.min((width - (cols - 1) * gap) / cols, (height - (rows - 1) * gap) / rows)));

  if (dotPx * cols > width) {
    dotPx = Math.max(3, Math.floor(width / cols));
  }

  const gapX = cols > 1 ? Math.max(0, (width - dotPx * cols) / (cols - 1)) : 0;

  return {
    '--seat-dot-size': `${dotPx}px`,
    '--seat-dot-gap-x': `${gapX}px`,
    '--seat-dot-gap-y': `${gap}px`,
    '--seat-label-display': dotPx < 12 ? 'none' : 'inline',
    gridTemplateColumns: `repeat(${cols}, var(--seat-dot-size))`,
    justifyContent: 'start',
  };
});

function isWinningBid(bid: IMiningSlotBid | null) {
  if (!bid) return false;
  return ourBidAddresses.value.has(bid.address);
}

function getSeatBorderClasses(seat: IMiningDisplaySeat, hasAuction: boolean): string {
  if (getSeatStartingFrameId(seat) !== null) {
    return props.isLiveFrame && hasAuction ? 'border-transparent current-slot-seat' : 'border-transparent';
  }

  if (hasAuction) {
    if (isWinningBid(seat.bid)) {
      return `border-argon-600 border-2 ${props.isLiveFrame ? 'current-slot-seat' : ''}`;
    }

    return `border-[1.5px] border-slate-500/70 ${props.isLiveFrame ? 'current-slot-seat' : ''}`;
  }

  if (isWinningBid(seat.bid)) {
    return 'border-[1.5px] border-argon-400/40';
  }

  return 'border-[1.5px] border-slate-400/45';
}

function getSeatBackgroundClasses(seat: IMiningDisplaySeat): string {
  if (seat.slotId === hoveredSlotId.value) {
    return seat.miner?.isOurs ? 'bg-argon-300/40' : 'bg-slate-200/70';
  }

  return seat.miner?.isOurs ? 'bg-argon-300/30' : 'bg-slate-100/60';
}

function getLastBlockMinerSeatClasses(seat: IMiningDisplaySeat, hasAuction: boolean): string {
  if (!props.isLiveFrame) return '';
  if (seat.miner?.address !== props.lastBlockMinerAddress) return '';

  if (hasAuction) {
    return isWinningBid(seat.bid) ? 'bg-argon-600 text-white' : 'bg-slate-500/70 text-white';
  }

  return seat.miner?.isOurs ? 'bg-argon-500/60 text-white' : 'bg-slate-400/70 text-white';
}

function getSeatStartingFrameId(seat: IMiningDisplaySeat): number | null {
  return seat.startingFrameId ?? seat.miner?.startingFrameId ?? null;
}

function getSeatProgressPct(startingFrameId: number): number {
  const progress = getMiningSeatProgressAtFrame(
    startingFrameId,
    props.frameId,
    props.isLiveFrame ? miningFrames.getCurrentFrameProgress() : 100,
  );
  if (progress < 0) return 0;
  if (progress > 100) return 100;
  return progress;
}

function getSeatProgressColorClasses(seat: IMiningDisplaySeat, hasAuction: boolean): string {
  if (hasAuction) {
    return isWinningBid(seat.bid) ? 'text-argon-400/50' : 'text-slate-300/50';
  }

  return seat.miner?.isOurs ? 'text-argon-300/45' : 'text-slate-300/40';
}

function observeSeatGrid() {
  seatGridObserver?.disconnect();
  seatGridObserver = null;
  if (!seatGridContainerElem.value) {
    seatGridWidth.value = 0;
    seatGridHeight.value = 0;
    return;
  }

  seatGridObserver = new ResizeObserver(entries => {
    const rect = entries[0]?.contentRect;
    if (!rect) return;
    seatGridWidth.value = rect.width;
    seatGridHeight.value = rect.height;
  });
  seatGridObserver.observe(seatGridContainerElem.value);
}

function setHoveredSlotId(slotId: number): void {
  if (clearHoveredSlotIdTimeout) {
    clearTimeout(clearHoveredSlotIdTimeout);
    clearHoveredSlotIdTimeout = null;
  }
  hoveredSlotId.value = slotId;
}

function clearHoveredSlotId(slotId: number): void {
  if (clearHoveredSlotIdTimeout) {
    clearTimeout(clearHoveredSlotIdTimeout);
  }

  clearHoveredSlotIdTimeout = setTimeout(() => {
    if (hoveredSlotId.value === slotId) {
      hoveredSlotId.value = null;
    }
    clearHoveredSlotIdTimeout = null;
  }, 500);
}

async function updateSeats() {
  const subaccounts = await walletKeys.getMiningBotSubaccounts(await getMiningBotSubaccountCount());
  ourBidAddresses.value = new Set(Object.keys(subaccounts));

  let nextSlots: IMiningDisplaySlot[];

  if (props.frameSlots) {
    nextSlots = props.frameSlots;
  } else {
    try {
      if (props.isLiveFrame) {
        nextSlots = (await mining.fetchCurrentMiningSeats(wallets.miningBotWallet.address)) as IMiningDisplaySlot[];
      } else {
        nextSlots = props.frameSlots ?? [];
      }
    } catch (error) {
      console.error(`[Mining Seats] Failed to load live seats for frame ${props.frameId}`, error);
      slots.value = [];
      return;
    }
  }

  slots.value = normalizeMiningSeatSlots(nextSlots, currentAuctionSlot.value);
  await refreshSeatTooltipStats();
}

async function refreshSeats() {
  if (isRefreshingSeats) {
    shouldRefreshSeatsAgain = true;
    return;
  }

  isRefreshingSeats = true;
  try {
    do {
      shouldRefreshSeatsAgain = false;
      await updateSeats();
    } while (shouldRefreshSeatsAgain);
  } finally {
    isRefreshingSeats = false;
  }
}

async function subscribeToLiveSeatUpdates() {
  stopBlockWatchSubscription?.();
  stopBlockWatchSubscription = null;

  if (!props.isLiveFrame) {
    return;
  }

  const blockWatch = getBlockWatch();
  await blockWatch.start();
  stopBlockWatchSubscription = blockWatch.events.on('best-blocks', () => {
    void refreshSeats();
  });
}

function onLiveSeatsUpdated() {
  if (!props.isLiveFrame) {
    return;
  }

  void refreshSeats();
}

Vue.watch(seatGridContainerElem, observeSeatGrid, { flush: 'post' });
Vue.watch(() => myMiningSeats.financialRevision, onLiveSeatsUpdated);

Vue.watch(
  () => [props.frameId, props.isLiveFrame, props.frameSlots],
  () => {
    void refreshSeats();
  },
);

Vue.watch(
  () => props.isLiveFrame,
  () => {
    void subscribeToLiveSeatUpdates();
  },
  { immediate: true },
);

Vue.onMounted(() => {
  void refreshSeats();
  observeSeatGrid();
});

Vue.onUnmounted(() => {
  seatGridObserver?.disconnect();
  stopBlockWatchSubscription?.();
  if (clearHoveredSlotIdTimeout) {
    clearTimeout(clearHoveredSlotIdTimeout);
  }
});

async function refreshSeatTooltipStats(): Promise<void> {
  if (isRefreshingSeatTooltipStats) {
    shouldRefreshSeatTooltipStatsAgain = true;
    return;
  }

  isRefreshingSeatTooltipStats = true;
  try {
    do {
      shouldRefreshSeatTooltipStatsAgain = false;

      const missingStartingFrameIds = getVisibleStartingFrameIds().filter(id => {
        return seatTooltipStatsByStartingFrameId.value[id] == null;
      });
      if (!missingStartingFrameIds.length) {
        continue;
      }

      const db = await dbPromise;
      const cohorts = await db.cohortsTable.fetchByIds(missingStartingFrameIds);
      const tooltipStatsByStartingFrameId = { ...seatTooltipStatsByStartingFrameId.value };

      for (const startingFrameId of missingStartingFrameIds) {
        tooltipStatsByStartingFrameId[startingFrameId] = null;
      }

      for (const cohort of cohorts) {
        tooltipStatsByStartingFrameId[cohort.id] = {
          microgonsToBeMinedPerSeat: cohort.microgonsToBeMinedPerSeat,
          micronotsToBeMinedPerSeat: cohort.micronotsToBeMinedPerSeat,
          argonotPriceAtBid: cohort.argonotPriceAtBid,
        };
      }

      seatTooltipStatsByStartingFrameId.value = tooltipStatsByStartingFrameId;
    } while (shouldRefreshSeatTooltipStatsAgain);
  } finally {
    isRefreshingSeatTooltipStats = false;
  }
}

function getVisibleStartingFrameIds(): number[] {
  return [
    ...new Set(gridSeats.value.flatMap(({ startingFrameId }) => (startingFrameId !== null ? [startingFrameId] : []))),
  ];
}
</script>

<style scoped>
@reference "../../../main.css";

/* Reka's positioning wrapper also participates in pointer hit testing. */
:global([data-reka-popper-content-wrapper]:has(> .mining-seat-tooltip)) {
  pointer-events: none;
}

.seat-grid {
  @apply grid h-full w-full min-w-0 content-center;
  column-gap: var(--seat-dot-gap-x, 6px);
  row-gap: var(--seat-dot-gap-y, 6px);
}

.seat-dot {
  @apply rounded-full;
  width: var(--seat-dot-size, 14px);
  height: var(--seat-dot-size, 14px);
  text-shadow: 1px 1px 0 rgba(255, 255, 255, 0.7);
}

.seat-label {
  display: var(--seat-label-display, none);
  font-size: clamp(6px, calc(var(--seat-dot-size) * 0.3), 0.875rem);
}

.seat-progress-ring {
  @apply pointer-events-none absolute -inset-px h-[calc(100%+2px)] w-[calc(100%+2px)] -rotate-90 overflow-visible;
}

.seat-progress-value {
  fill: none;
  stroke: currentColor;
  stroke-width: 2.5;
}

.current-slot-seat {
  animation: current-slot-fade 1.25s ease-in-out infinite;
}

@keyframes current-slot-fade {
  0%,
  100% {
    opacity: 0.3;
  }
  50% {
    opacity: 1;
  }
}
</style>
