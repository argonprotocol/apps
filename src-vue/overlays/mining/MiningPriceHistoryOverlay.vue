<template>
  <OverlayBase
    :title="`Price History In Current Frame`"
    :isOpen="isOpen"
    class="w-9/12 max-w-5xl text-base"
    data-testid="MiningPriceHistoryOverlay"
    @close="emit('close')"
  >
    <div class="space-y-5 px-8 py-6 text-slate-700">
      <p v-if="error" role="alert" class="text-sm text-slate-500">
        {{ error }}
        <button
          type="button"
          :disabled="isLoading"
          class="text-argon-600 ml-1 cursor-pointer underline disabled:opacity-50"
          @click="refresh"
        >
          Retry
        </button>
      </p>
      <p v-else-if="history?.hasGap" role="status" class="text-sm text-slate-500">
        Some bid records could not be connected. Showing the available price history.
      </p>

      <template v-if="history?.points.length">
        <div class="h-64">
          <canvas
            ref="chartElement"
            role="img"
            aria-label="Lowest winning bid by time; recorded prices are also listed below"
          />
        </div>
        <div class="max-h-64 overflow-y-auto">
          <table class="w-full table-fixed text-sm" aria-label="Recorded mining prices">
            <thead>
              <tr class="border-b border-slate-300 text-left font-bold text-slate-600">
                <th class="w-1/3 pb-2">Timestamp</th>
                <th class="w-1/3 pb-2">Account</th>
                <th class="pb-2 text-right">Price per Seat</th>
                <th class="pb-2 text-right">Change</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="point in changes" :key="point.blockNumber" class="border-b border-slate-200 last:border-b-0">
                <td class="py-3 font-mono">
                  {{ dayjs(point.blockTime).format('MMM D, YYYY h:mm:ss A') }}
                </td>
                <td :title="point.bidderAddress">
                  <CopyToClipboard v-if="point.bidderAddress" :content="point.bidderAddress">
                    <button
                      type="button"
                      aria-label="Copy bidding account address"
                      class="block w-full cursor-pointer py-3 text-left"
                    >
                      <ContactAddress
                        :address="point.bidderAddress"
                        :label="addressBook.getName(point.bidderAddress, point.fundingAddress)"
                        :isOwn="addressBook.isOwnAddress(point.bidderAddress, point.fundingAddress)"
                      />
                    </button>
                    <template #copying>
                      <span class="text-argon-600 pointer-events-none block rounded bg-white px-2 py-3 font-bold">
                        Copied
                      </span>
                    </template>
                  </CopyToClipboard>
                  <span v-else class="block py-3 text-slate-500">—</span>
                </td>
                <td class="py-3 text-right font-mono">
                  <FormattedMoney :microgons="point.microgonsPerSeat" />
                </td>
                <td class="py-3 text-right font-mono">
                  <template v-if="point.increase === null">
                    <span v-if="point.gapBefore" class="text-slate-500">Recording gap</span>
                    <span v-else class="text-slate-500">First price</span>
                  </template>
                  <template v-else>
                    <span v-if="point.increase > 0n">+</span>

                    <FormattedMoney :microgons="point.increase" />
                  </template>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
      <p v-else-if="isLoading" role="status" class="py-8 text-center text-slate-500">Loading recorded prices…</p>
      <p v-else-if="history" class="py-8 text-center text-slate-500">
        No price changes have been recorded for this frame yet.
      </p>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../../components/FormattedMoney.vue';
import * as Vue from 'vue';
import { useIntervalFn } from '@vueuse/core';
import dayjs from 'dayjs';
import { Chart, LinearScale, LineController, LineElement, PointElement, TimeScale, Tooltip } from 'chart.js';
import 'chartjs-adapter-dayjs-4/dist/chartjs-adapter-dayjs-4.esm';
import OverlayBase from '../OverlayBase.vue';
import { getBot } from '../../stores/startup.ts';
import { getCurrency } from '../../stores/currency.ts';
import numeral, { createNumeralHelpers } from '../../lib/numeral.ts';
import { getAddressBook } from '../../stores/addressBook.ts';
import ContactAddress from '../../components/ContactAddress.vue';
import CopyToClipboard from '../../components/CopyToClipboard.vue';
import type { Bot } from '../../lib/Bot.ts';

const props = defineProps<{ isOpen: boolean; frameId: number; currentPrice: bigint | null }>();
const emit = defineEmits<{ close: [] }>();
const bot = getBot();
const currency = getCurrency();
const addressBook = getAddressBook();
const { microgonToMoneyNm } = createNumeralHelpers(currency);

const history = Vue.shallowRef<Awaited<ReturnType<Bot['fetchBidPriceHistory']>>>();
const isLoading = Vue.ref(false);
const error = Vue.ref('');
let requestId = 0;
let refreshController: AbortController | undefined;

async function refresh() {
  if (!props.isOpen || isLoading.value) return;
  const id = ++requestId;
  const frameId = props.frameId;
  const controller = new AbortController();
  refreshController = controller;
  isLoading.value = true;

  try {
    if (!bot.isReady) throw new Error('Connect to your bidding bot to view recorded price history.');
    const result = await bot.fetchBidPriceHistory(frameId, controller.signal);
    if (id !== requestId) return;
    const first = result.points[0];
    if (first) {
      const previous = history.value?.points.find(
        point => point.blockNumber === first.blockNumber && point.microgonsPerSeat === first.microgonsPerSeat,
      );
      const older = history.value?.points.filter(point => point.blockNumber < first.blockNumber) ?? [];
      if (previous) first.gapBefore = previous.gapBefore;
      else if (older.length) first.gapBefore = true;
      history.value = {
        points: [...older, ...result.points],
        hasGap: result.hasGap || older.some(point => point.gapBefore) || Boolean(first.gapBefore),
      };
    } else if (history.value?.points.length) {
      history.value = { ...history.value, hasGap: true };
    } else {
      history.value = result;
    }
    error.value = '';
  } catch (cause) {
    if (id !== requestId) return;
    error.value = cause instanceof Error ? cause.message : 'Recorded prices could not be updated.';
  } finally {
    if (id === requestId) isLoading.value = false;
  }
}

const { pause, resume } = useIntervalFn(refresh, 5_000, { immediate: false });
Vue.watch(
  [() => props.isOpen, () => props.frameId],
  ([isOpen]) => {
    requestId += 1;
    refreshController?.abort();
    isLoading.value = false;
    history.value = undefined;
    error.value = '';
    pause();
    if (isOpen) {
      void refresh();
      resume();
    }
  },
  { immediate: true },
);
Vue.onBeforeUnmount(() => {
  requestId += 1;
  refreshController?.abort();
  pause();
});

const changes = Vue.computed(() => {
  const points = history.value?.points ?? [];
  return points
    .map((point, index) => ({
      ...point,
      increase: index === 0 || point.gapBefore ? null : point.microgonsPerSeat - points[index - 1].microgonsPerSeat,
    }))
    .reverse();
});

Chart.register(LineController, LineElement, PointElement, LinearScale, TimeScale, Tooltip);
const chartElement = Vue.ref<HTMLCanvasElement>();
Vue.watchEffect(
  onCleanup => {
    if (!chartElement.value || !history.value?.points.length) return;
    const symbol = currency.symbol;
    const chart = new Chart<'line', { x: number; y: number | null }[]>(chartElement.value, {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'Price per seat',
            data: history.value.points.flatMap((point, index) => {
              const quote = {
                x: point.blockTime.getTime(),
                y: microgonToMoneyNm(point.microgonsPerSeat).value(),
              };
              if (index > 0 && point.gapBefore) return [{ x: quote.x, y: null }, quote];
              return [quote];
            }),
            borderColor: '#A600D4',
            backgroundColor: '#A600D4',
            borderWidth: 2,
            pointRadius: 3,
            stepped: 'before',
            spanGaps: false,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        scales: {
          x: {
            type: 'time',
            title: { display: true, text: 'Time' },
            time: {
              displayFormats: { second: 'h:mm:ss A', minute: 'h:mm A', hour: 'h:mm A' },
              tooltipFormat: 'MMM D, YYYY h:mm:ss A',
            },
          },
          y: { ticks: { callback: value => numeral(value).formatCurrency(symbol, 1_000) } },
        },
        plugins: {
          tooltip: {
            callbacks: {
              label: item => `${numeral(item.parsed.y).formatCurrency(symbol, 1_000)} per seat`,
            },
          },
        },
      },
    });
    onCleanup(() => chart.destroy());
  },
  { flush: 'post' },
);
</script>
