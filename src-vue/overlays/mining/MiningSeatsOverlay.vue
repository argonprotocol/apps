<template>
  <OverlayBase
    title="Your Mining Seats"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base [&>h2:not(.sr-only)]:mx-0 [&>h2:not(.sr-only)]:px-5 [&>h2:not(.sr-only)]:pt-4"
    data-testid="MiningSeatsOverlay"
    @close="emit('close')"
    @pressEsc="emit('close')"
  >
    <template #title>
      <div class="flex min-w-0 grow items-center gap-6">
        <span class="shrink-0 pt-1">Your Mining Seats</span>
        <div
          role="group"
          aria-label="Mining seat views"
          NotDraggable
          class="flex w-fit shrink-0 divide-x divide-slate-400/60 rounded-lg border border-slate-400/60 text-sm font-normal text-slate-500"
        >
          <button
            type="button"
            :aria-pressed="view === 'completed'"
            class="aria-pressed:text-argon-600 cursor-pointer px-5 py-2 aria-pressed:font-bold"
            @click="view = 'completed'"
          >
            {{ myMiningSeats.isLoaded ? numeral(completedSeatCount).format('0,0') : '--' }} Completed
          </button>
          <button
            type="button"
            :aria-pressed="view === 'working'"
            class="aria-pressed:text-argon-600 cursor-pointer px-5 py-2 aria-pressed:font-bold"
            @click="view = 'working'"
          >
            {{ myMiningSeats.isLoaded ? numeral(workingSeatCount).format('0,0') : '--' }} Working
          </button>
        </div>
      </div>
    </template>
    <div class="flex min-h-140 flex-col pt-0.5 pb-5 text-slate-700">
      <div
        v-if="loadError"
        role="alert"
        class="mx-5 my-3 flex items-center justify-between gap-4 rounded-md bg-red-50 px-4 py-3 text-red-800"
      >
        <span>
          {{ loadError }}
          <template v-if="seats.length">Loaded seats remain available.</template>
        </span>
        <button type="button" class="shrink-0 font-semibold underline underline-offset-2" @click="refreshSeats">
          Try Again
        </button>
      </div>
      <p v-if="isLoadingPage" role="status" class="sr-only">Loading mining seats…</p>
      <TooltipProvider :delayDuration="300" :skipDelayDuration="0">
        <table
          class="w-full shrink-0 border-separate border-spacing-0 bg-white text-left text-sm"
          :aria-label="view === 'working' ? 'Your working mining seats' : 'Your completed mining seats'"
          :aria-busy="isLoadingPage"
        >
          <thead class="sticky top-0 z-10 bg-white outline outline-white">
            <tr class="bg-argon-100/10 h-11 text-left font-bold text-slate-600">
              <th class="border-b border-slate-300 py-2 pr-2 pl-5">Date Range</th>
              <th class="border-b border-slate-300 px-2 py-2">Seat</th>
              <th class="border-b border-slate-300 px-2 py-2">Amount Bid</th>
              <th class="border-b border-slate-300 px-2 py-2">Amount Earned</th>
              <th class="border-b border-slate-300 px-2 py-2" title="Ten Day Return">TDR</th>
              <th class="border-b border-slate-300 px-2 py-2">APY</th>
              <th class="border-b border-slate-300 py-2 pr-5 pl-2 text-right">Remaining</th>
            </tr>
          </thead>
          <TableLoadingRows v-if="isLoadingPage" :columns="7" />
          <tbody v-else>
            <tr v-if="!loadError && !seats.length">
              <td colspan="7" class="px-5 py-3 text-slate-500">
                <template v-if="view === 'working'">You do not have any working mining seats.</template>
                <template v-else>You do not have any completed mining seats yet.</template>
              </td>
            </tr>
            <TooltipRoot v-for="row in seats" v-else :key="`${row.seat.miner?.startingFrameId}-${row.seat.id}`">
              <TooltipTrigger asChild>
                <tr class="h-11" tabindex="0">
                  <td class="border-b border-slate-200 py-2 pr-2 pl-5 whitespace-nowrap text-slate-500">
                    <template v-if="row.startDate.isSame(row.endDate, 'day')">
                      {{ row.startDate.format('MMM D, YYYY') }}
                    </template>
                    <template v-else-if="row.startDate.isSame(row.endDate, 'month')">
                      {{ `${row.startDate.format('MMM D')}–${row.endDate.format('D, YYYY')}` }}
                    </template>
                    <template v-else-if="row.startDate.isSame(row.endDate, 'year')">
                      {{ `${row.startDate.format('MMM D')}–${row.endDate.format('MMM D, YYYY')}` }}
                    </template>
                    <template v-else>
                      {{ `${row.startDate.format('MMM D, YYYY')}–${row.endDate.format('MMM D, YYYY')}` }}
                    </template>
                  </td>
                  <td class="border-b border-slate-200 px-2 py-2 font-bold">{{ row.seat.id }}</td>
                  <td class="border-b border-slate-200 px-2 py-2 font-mono">
                    <FormattedMoney :microgons="row.seat.miner?.bidAmount ?? 0n" />
                  </td>
                  <td class="border-b border-slate-200 px-2 py-2 font-mono">
                    <template v-if="row.earnedMicrogons !== undefined">
                      <FormattedMoney :microgons="row.earnedMicrogons" :fixedCurrency="UnitOfMeasurement.ARGN" />
                    </template>
                    <template v-else>Pending history</template>
                  </td>
                  <td class="border-b border-slate-200 px-2 py-2 font-mono">
                    <Returns :returns="row.returns" metric="RTD" :showLabel="false" />
                  </td>
                  <td class="border-b border-slate-200 px-2 py-2 font-mono">
                    <Returns :returns="row.returns" metric="APY" :showLabel="false" />
                  </td>
                  <td class="border-b border-slate-200 py-2 pr-5 pl-2 text-right">
                    <template
                      v-if="
                        (row.seat.miner?.startingFrameId ?? 0) + NetworkConfig.framesPerCohort <=
                        miningFrames.currentFrameId
                      "
                    >
                      Completed
                    </template>
                    <template v-else>
                      {{
                        numeral(
                          (100 -
                            getMiningSeatProgressAtFrame(
                              row.seat.miner?.startingFrameId ?? miningFrames.currentFrameId,
                              miningFrames.currentFrameId,
                              miningFrames.getCurrentFrameProgress(),
                            )) /
                            10,
                        ).format('0.0')
                      }}
                      days
                    </template>
                  </td>
                </tr>
              </TooltipTrigger>
              <TooltipPortal>
                <TooltipContent
                  side="bottom"
                  align="center"
                  :sideOffset="-5"
                  :collisionPadding="9"
                  :style="floatingZIndex"
                  class="relative"
                >
                  <SeatTooltip
                    :seat="row.seat"
                    :frameId="miningFrames.currentFrameId"
                    isLiveFrame
                    :startingFrameId="row.seat.miner?.startingFrameId"
                    :ourBidAddresses="ourBidAddresses"
                    :hasAuction="false"
                    :isUnavailableForBids="false"
                    :tooltipStats="row.tooltipStats"
                  />
                  <TooltipArrow
                    :width="27"
                    :height="15"
                    class="z-20 -mt-px fill-white stroke-slate-800/20 stroke-[0.5px]"
                  />
                </TooltipContent>
              </TooltipPortal>
            </TooltipRoot>
          </tbody>
        </table>
      </TooltipProvider>
      <nav
        v-if="isLoadingPage || totalPages > 1"
        aria-label="Mining seats pagination"
        class="mt-auto flex items-center justify-between px-5 pt-5 text-sm"
      >
        <button
          type="button"
          :disabled="isLoadingPage || currentPage === 1"
          class="cursor-pointer rounded border border-slate-300 px-3 py-1 text-slate-700 hover:bg-slate-50 disabled:cursor-default disabled:opacity-50"
          @click="currentPage--"
        >
          Previous
        </button>
        <span v-if="isLoadingPage" class="text-slate-400">Page {{ currentPage }} of —</span>
        <span v-else aria-live="polite">Page {{ currentPage }} of {{ totalPages }}</span>
        <button
          type="button"
          :disabled="isLoadingPage || currentPage === totalPages"
          class="cursor-pointer rounded border border-slate-300 px-3 py-1 text-slate-700 hover:bg-slate-50 disabled:cursor-default disabled:opacity-50"
          @click="currentPage++"
        >
          Next
        </button>
      </nav>
    </div>
  </OverlayBase>
</template>

<script lang="ts">
import type { Dayjs } from 'dayjs';
import type { IMiningSeat } from '@argonprotocol/apps-core';
import type { IMiningSeatRewardTerms } from '../../interfaces/db/ICohortRecord.ts';

interface IMiningSeatRow {
  seat: IMiningSeat;
  startDate: Dayjs;
  endDate: Dayjs;
  earnedMicrogons?: bigint;
  returns?: ReturnType<typeof calculateMiningSeatTermReturn>;
  tooltipStats: IMiningSeatRewardTerms | null;
}
</script>
<script setup lang="ts">
import FormattedMoney from '../../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import dayjs from 'dayjs';
import Returns from '../../components/Returns.vue';
import { NetworkConfig } from '@argonprotocol/apps-core';
import OverlayBase from '../OverlayBase.vue';
import TableLoadingRows from '../../components/TableLoadingRows.vue';
import {
  calculateMiningSeatEarningsByCohort,
  calculateMiningSeatTermReturn,
  createMiningCohortFinancialPosition,
} from '../../lib/financials/MyMiningSeats.ts';
import numeral from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { TooltipArrow, TooltipContent, TooltipPortal, TooltipProvider, TooltipRoot, TooltipTrigger } from 'reka-ui';
import SeatTooltip from '../../screens/mining-screen/components/SeatTooltip.vue';
import { getMiningSeatProgressAtFrame } from '../../screens/mining-screen/miningSeatProgress.ts';
import { getMiningFrames } from '../../stores/mainchain.ts';
import { getMyMiningSeats } from '../../stores/myMiningSeats.ts';
import { useTopOverlayFloatingZIndex } from '../helpers/OverlayZIndex.ts';

const props = withDefaults(defineProps<{ isOpen: boolean; initialView?: 'working' | 'completed' }>(), {
  initialView: 'working',
});
const emit = defineEmits<{ (event: 'close'): void }>();

const currency = getCurrency();
const miningFrames = getMiningFrames();
const myMiningSeats = getMyMiningSeats();

const ourBidAddresses = new Set<string>();
const floatingZIndex = useTopOverlayFloatingZIndex();

const view = Vue.ref(props.initialView);
const pageSize = 10;
const currentPage = Vue.ref(1);
const isLoading = Vue.computed(
  () =>
    !myMiningSeats.isLoaded ||
    (view.value === 'working' ? myMiningSeats.seatDetails.isLoadingActive : myMiningSeats.seatDetails.isLoadingHistory),
);
const loadError = Vue.computed(() => {
  if (view.value === 'working' && myMiningSeats.seatDetails.activeLoadError)
    return 'Working seats are temporarily unavailable.';
  if (view.value === 'completed' && myMiningSeats.seatDetails.historyLoadError)
    return 'Seat history is temporarily unavailable. Try again.';
});

const completedSeatGroups = Vue.computed(() =>
  myMiningSeats.seatDetailGroups.filter(
    group => group.cohortId + NetworkConfig.framesPerCohort <= miningFrames.currentFrameId,
  ),
);
const workingSeatGroups = Vue.computed(() =>
  myMiningSeats.seatDetailGroups.filter(
    group => group.cohortId + NetworkConfig.framesPerCohort > miningFrames.currentFrameId,
  ),
);
const completedSeatCount = Vue.computed(() =>
  completedSeatGroups.value.reduce((count, group) => count + group.seatCount, 0),
);
const workingSeatCount = Vue.computed(() =>
  workingSeatGroups.value.reduce((count, group) => count + group.seatCount, 0),
);
const seatGroups = Vue.computed(() =>
  view.value === 'completed' ? completedSeatGroups.value : workingSeatGroups.value,
);
const totalPages = Vue.computed(() =>
  Math.max(1, Math.ceil(seatGroups.value.reduce((count, group) => count + group.seatCount, 0) / pageSize)),
);
const pageGroups = Vue.computed(() => {
  let offset = 0;
  const start = (currentPage.value - 1) * pageSize;
  const end = currentPage.value * pageSize;
  return seatGroups.value.flatMap(group => {
    const groupStart = offset;
    offset += group.seatCount;
    if (groupStart >= end || offset <= start) return [];
    return [{ ...group, start: Math.max(0, start - groupStart), end: Math.min(group.seatCount, end - groupStart) }];
  });
});
const seats = Vue.computed(() => {
  const cohortsByFrameId = new Map(myMiningSeats.miningCohorts.map(cohort => [cohort.id, cohort]));
  const earningsByCohort = calculateMiningSeatEarningsByCohort({
    cohorts: myMiningSeats.miningCohorts,
    frames: myMiningSeats.financialCohortFrames,
  });
  return pageGroups.value.flatMap(group =>
    (group.seats?.slice(group.start, group.end) ?? []).map<IMiningSeatRow>(seat => {
      const cohort = cohortsByFrameId.get(group.cohortId);
      const startDate = miningFrames.getFrameDate(group.cohortId);
      const endDate = miningFrames.getFrameDate(group.cohortId + NetworkConfig.framesPerCohort);
      if (!cohort) {
        return {
          seat,
          startDate: dayjs(startDate),
          endDate: dayjs(endDate),
          tooltipStats: null,
        };
      }

      const position = createMiningCohortFinancialPosition({
        cohort,
        latestFrameId: myMiningSeats.latestFrameId,
        liveArgonotRateMicrogons: myMiningSeats.currency.microgonsPer.ARGNOT,
        frameDates: new Map([
          [cohort.id, startDate],
          [cohort.id + NetworkConfig.framesPerCohort, endDate],
        ]),
      });
      return {
        seat,
        startDate: dayjs(startDate),
        endDate: dayjs(endDate),
        earnedMicrogons: earningsByCohort.get(group.cohortId),
        returns: calculateMiningSeatTermReturn({ position, bidAmount: seat.miner!.bidAmount }),
        tooltipStats: cohort,
      };
    }),
  );
});

const isLoadingPage = Vue.computed(() => isLoading.value && !seats.value.length && !loadError.value);

async function refreshSeats() {
  await Promise.all([
    myMiningSeats.refreshActiveSeatDetails(),
    myMiningSeats.loadHistoricalSeatDetails(pageGroups.value.map(group => group.cohortId)),
  ]);
}

Vue.watch(
  view,
  () => {
    currentPage.value = 1;
  },
  { flush: 'sync' },
);
Vue.watch(totalPages, pageCount => {
  currentPage.value = Math.min(currentPage.value, pageCount);
});
Vue.watch(
  () => props.isOpen,
  (isOpen, wasOpen) => {
    if (isOpen) {
      view.value = props.initialView;
      currentPage.value = 1;
      myMiningSeats.subscribeToSeatDetails();
    } else if (wasOpen) {
      myMiningSeats.unsubscribeFromSeatDetails();
    }
  },
  { immediate: true },
);
Vue.watch(
  () => props.initialView,
  initialView => {
    if (props.isOpen) {
      view.value = initialView;
      currentPage.value = 1;
    }
  },
);
Vue.watch(
  [() => props.isOpen, () => pageGroups.value.map(group => `${group.cohortId}:${group.seatCount}`).join(',')],
  ([isOpen]) => {
    if (isOpen) void myMiningSeats.loadHistoricalSeatDetails(pageGroups.value.map(group => group.cohortId));
  },
  { immediate: true },
);
Vue.onUnmounted(() => {
  if (props.isOpen) myMiningSeats.unsubscribeFromSeatDetails();
});
</script>
