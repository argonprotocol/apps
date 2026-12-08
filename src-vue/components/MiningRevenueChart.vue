<!-- prettier-ignore -->
<template>
  <div v-if="latestChartFrameIndex < 0" class="flex h-full items-center justify-center text-sm text-slate-500">
    <template v-if="isLoaded && !isHistoricalMetricsPending">No mining earnings yet</template>
    <template v-else>Historical chart loading</template>
  </div>
  <FrameSlider v-else
    fitYAxis
    :chartItems="chartItems"
    :valueForItem="chartValueForItem"
    :label="view === 'accrued' ? 'Earnings history' : 'Mining metric history'"
    :selectedIndex="latestChartFrameIndex"
    @inspectFrame="emit('inspectFrame', $event)"
    :navigationDisabled="true">
    <template #tooltipHeader="{ item }">
      {{ dayjs.utc(chartFramesById[item.id].firstTick * TICK_MILLIS).local().format('MMMM D, h:mm A') }} to
      {{ dayjs.utc((miningFrames.getTickEnd(item.id) + 1) * TICK_MILLIS).local().format('MMMM D, h:mm A') }}
    </template>
    <template #tooltip="{ item }">
      <div v-if="chartFramesById[item.id]" class="space-y-3 whitespace-nowrap">
        <div class="grid grid-cols-3 divide-x divide-slate-300 border-b border-slate-200 py-1 pb-4 text-center">
          <div class="px-4">
            <header v-if="view === 'accrued'" class="font-semibold text-slate-500">Earnings to date</header>
            <header v-else-if="view === 'seatCost'" class="font-semibold text-slate-500">Daily Seat Cost</header>
            <header v-else-if="view === 'revenue'" class="font-semibold text-slate-500">Daily Revenue</header>
            <header v-else class="font-semibold text-slate-500">Daily Returns</header>
            <div data-testid="MiningRevenueChart.inspectedValue" class="text-argon-600 pt-1 font-mono text-3xl font-bold">
              <template v-if="chartValueForItem(item) === null">&mdash;</template>
              <template v-else-if="view === 'returns'">
                {{ numeral(chartValueForItem(item)).format('0,0.[00]') }}%
              </template>
              <template v-else>
                {{ numeral(chartValueForItem(item)).formatIfElse('< 100', '0,0.00', '0,0') }} ARGN
              </template>
            </div>
            <p v-if="view === 'accrued'" class="mt-1 text-slate-500">
              {{ microgonToArgonNm(chartFramesById[item.id].microgonValueOfRewards).format('0,0.[00]') }} ARGN this frame
            </p>
            <p class="mt-1 text-slate-500">
              <template v-if="chartValueForItem(item) === null">History unavailable</template>
              <template v-else-if="item.id === latestFrameId && chartFramesById[item.id].progress < 100">In progress</template>
              <template v-else>
                <template v-if="chartFramesById[item.id].profitPct >= 9_999">9,999%+</template>
                <template v-else-if="chartFramesById[item.id].profitPct > 0 && chartFramesById[item.id].profitPct < 0.1">&lt;0.1%</template>
                <template v-else>{{ numeral(chartFramesById[item.id].profitPct).format('0,0.[0]') }}%</template>
                return
              </template>
            </p>
          </div>
          <div class="px-4">
            <header class="font-semibold text-slate-500">Active Seats</header>
            <div class="text-argon-600 pt-1 font-mono text-3xl font-bold">
              {{ numeral(chartFramesById[item.id].seatCountActive).format('0,0') }}
            </div>
            <p class="mt-1 text-slate-500">
              <template v-if="inspectedNetworkSeatCount !== undefined">of {{ numeral(inspectedNetworkSeatCount).format('0,0') }} network</template>
              <template v-else>&mdash;</template>
            </p>
          </div>
          <div class="px-4">
            <header class="font-semibold text-slate-500">New Seats Won</header>
            <div class="text-argon-600 pt-1 font-mono text-3xl font-bold">
              <template v-if="inspectedWinningBids && frameDetail && item.id < latestFrameId">
                {{ numeral(inspectedWinningBids.length).format('0,0') }}
              </template>
              <template v-else>&mdash;</template>
            </div>
            <p class="mt-1 text-slate-500">
              <template v-if="item.id === latestFrameId && frameDetail">
                <template v-if="frameDetail.auctionCloseTick">Auction settling</template>
                <template v-else>Auction open</template>
              </template>
              <template v-else-if="frameDetail?.auctionSeatCount !== undefined">of {{ numeral(frameDetail.auctionSeatCount).format('0,0') }} in auction</template>
              <template v-else>&mdash;</template>
            </p>
          </div>
        </div>
        <div>
          <h4 class="mb-2 font-semibold text-slate-700">Earnings Breakdown</h4>
          <div class="space-y-1">
            <p class="flex justify-between">
              <span class="text-slate-500">Tokens Mined</span>
              <span>
                {{ microgonToArgonNm(chartFramesById[item.id].microgonsMinedTotal).format('0,0.[00]') }} ARGN +
                {{ micronotToArgonotNm(chartFramesById[item.id].micronotsMinedTotal).format('0,0.[00]') }} ARGNOT
              </span>
            </p>
            <p class="flex justify-between">
              <span class="text-slate-500">Tokens Minted</span>
              <span>{{ microgonToArgonNm(chartFramesById[item.id].microgonsMintedTotal).format('0,0.[00]') }} ARGN</span>
            </p>
          </div>
        </div>
        <div class="border-t border-slate-200 pt-3">
          <h4 class="mb-2 font-semibold text-slate-700">Result of Day's Auction</h4>
          <div class="space-y-2">
            <p class="flex justify-between gap-6">
              <span class="text-slate-500">Winning Bid Range</span>
              <span class="text-right">
                <template v-if="inspectedWinningBidRange">
                  <template v-if="inspectedWinningBidRange.minimum !== undefined && inspectedWinningBidRange.maximum !== undefined">
                    {{ currency.symbol }}{{ microgonToMoneyNm(inspectedWinningBidRange.minimum).format('0,0.00') }}–{{ currency.symbol }}{{ microgonToMoneyNm(inspectedWinningBidRange.maximum).format('0,0.00') }} / seat
                  </template>
                  <template v-else>None</template>
                </template>
                <template v-else>&mdash;</template>
              </span>
            </p>
            <p class="flex justify-between gap-6">
              <span class="text-slate-500">Your Bid Attempts</span>
              <span class="text-right">
                <template v-if="bidActivity?.submittedBidCount !== undefined">{{ numeral(bidActivity.submittedBidCount).format('0,0') }}</template>
                <template v-else>&mdash;</template>
              </span>
            </p>
            <p class="flex justify-between gap-6">
              <span class="text-slate-500">Your Max Bid</span>
              <span class="text-right">
                <template v-if="bidActivity?.maximumMicrogons !== undefined">
                  {{ currency.symbol }}{{ microgonToMoneyNm(bidActivity.maximumMicrogons).format('0,0.00') }} / seat
                </template>
                <template v-else-if="bidActivity">None</template>
                <template v-else>&mdash;</template>
              </span>
            </p>
          </div>
        </div>
      </div>
    </template>
  </FrameSlider>
</template>

<script lang="ts">
export type MiningChartView = 'accrued' | 'seatCost' | 'revenue' | 'returns';
</script>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { NetworkConfig, type Mining, type IMiningFrameDetail } from '@argonprotocol/apps-core';
import { MICROGONS_PER_ARGON } from '@argonprotocol/mainchain';
import FrameSlider from './FrameSlider.vue';
import type { IChartItem } from '../interfaces/IChartItem.ts';
import type { IDashboardFrameStats } from '../interfaces/IMiningSeatStats.ts';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import { TICK_MILLIS } from '../lib/Env.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMiningFrames } from '../stores/mainchain.ts';

const props = withDefaults(
  defineProps<{
    chartItems: IChartItem[];
    frames: IDashboardFrameStats[];
    latestFrameId: number;
    isLoaded: boolean;
    isHistoricalMetricsPending: boolean;
    frameDetail?: IMiningFrameDetail;
    bidAddresses?: ReadonlySet<string>;
    bidActivity?: ReturnType<typeof Mining.summarizeBidHistory>;
    view?: MiningChartView;
  }>(),
  { view: 'accrued' },
);
const emit = defineEmits<{ inspectFrame: [frameId: number | undefined] }>();

dayjs.extend(utc);
const currency = getCurrency();
const miningFrames = getMiningFrames();
const { microgonToMoneyNm, microgonToArgonNm, micronotToArgonotNm } = createNumeralHelpers(currency);

const chartFramesById = Vue.computed(() => Object.fromEntries(props.frames.map(frame => [frame.id, frame])));
const latestChartFrameIndex = Vue.computed(() => props.frames.length - 1);
const chartValueForItem = Vue.computed(() => {
  const view = props.view;
  const frames = chartFramesById.value;
  const latestFrameId = props.latestFrameId;
  return (item: IChartItem): number | null => {
    if (view === 'accrued') {
      return item.earningsToDateMicrogons === null ? null : Number(item.earningsToDateMicrogons) / MICROGONS_PER_ARGON;
    }
    const frame = frames[item.id];
    if (!frame || (frame.id < latestFrameId && !frame.isProcessed)) return null;
    if (view === 'seatCost') {
      if (!frame.seatCountActive || frame.progress === 0) return null;
      return (
        // Published costs accrue with frame progress; show the full-term price throughout the day.
        (Number(frame.seatCostTotalFramed) * NetworkConfig.framesPerCohort * 100) /
        frame.seatCountActive /
        frame.progress /
        MICROGONS_PER_ARGON
      );
    }
    if (view === 'revenue') return Number(frame.microgonValueOfRewards) / MICROGONS_PER_ARGON;
    if (frame.seatCostTotalFramed === 0n) return null;
    return frame.profitPct;
  };
});

const inspectedNetworkSeatCount = Vue.computed(() => {
  const slots = props.frameDetail?.slots;
  if (slots?.length !== 10) return;
  return slots.reduce((total, slot) => total + slot.seats.filter(seat => seat.miner).length, 0);
});

const inspectedWinningBids = Vue.computed(() => {
  const detail = props.frameDetail;
  const addresses = props.bidAddresses;
  if (!detail || !addresses) return;
  return detail.winningBids.filter(bid => addresses.has(bid.address));
});

const inspectedWinningBidRange = Vue.computed(() => {
  const bids = props.frameDetail?.winningBids;
  if (!bids) return;

  let minimum: bigint | undefined;
  let maximum: bigint | undefined;
  for (const bid of bids) {
    const amount = bid.microgonsPerSeat;
    if (amount === undefined) return;
    if (minimum === undefined || amount < minimum) minimum = amount;
    if (maximum === undefined || amount > maximum) maximum = amount;
  }
  return { minimum, maximum };
});
</script>
