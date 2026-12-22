<template>
  <OverlayBase
    title="Your Current Bid Range"
    :isOpen="isOpen"
    :disallowClose="isSaving"
    class="w-8/12 max-w-2xl text-base"
    data-testid="MiningHighBidOverlay"
    @close="close"
    @pressEsc="close"
  >
    <div class="px-6 py-5 text-slate-700">
      <div v-if="loadError" class="space-y-3">
        <p role="alert" class="text-red-700">{{ loadError }}</p>
        <button type="button" class="text-argon-600 cursor-pointer underline" @click="load">Try Again</button>
      </div>
      <p v-else-if="!calculator" role="status">Loading today’s high bid...</p>
      <div v-else class="space-y-6" :inert="isSaving">
        <p class="text-md mb-6">
          Set the low and high bids per mining seat for today’s auction. Your bot returns to automatic pricing and your
          Minimum 10-Day Return when the frame rolls over.
        </p>
        <div>
          <label class="mb-1 block font-bold">Low Bid</label>
          <InputMenu
            :modelValue="lowBidMode"
            :options="[
              { name: 'Find Lowest Possible Price', value: 'auto' },
              { name: 'Custom Price', value: 'custom' },
            ]"
            ariaLabel="Low Bid"
            dataTestid="MiningLowBid.mode"
            class="w-full"
            @update:modelValue="setLowBidMode"
          />
          <template v-if="lowBidMode === 'custom'">
            <!-- Preserve a higher draft when live bids change the minimum. -->
            <InputMoney
              :key="lowBidMinimum.toString()"
              :modelValue="lowBid"
              :min="lowBidMinimum"
              :maxDecimals="6"
              :hideArrows="true"
              symbol="₳"
              suffix=" ARGN"
              class="mt-2 w-full"
              data-testid="MiningLowBid.amount"
              @update:modelValue="setLowBid"
            />
            <SliderRoot
              v-model="lowBidSlider"
              :min="0"
              :max="Number(sliderMaximum / bidIncrement)"
              :step="1"
              class="relative mt-2 flex h-5 w-full touch-none items-center select-none"
            >
              <SliderTrack class="relative h-1.5 grow rounded-full bg-gray-500/30">
                <SliderRange class="bg-argon-600/30 absolute h-full rounded-full" />
              </SliderTrack>
              <!-- prettier-ignore -->
              <SliderThumb aria-label="Low bid per seat" :aria-valuetext="microgonToArgonNm(roundedLowBid).format('0,0.[000000]') + ' ARGN'" class="block h-6 w-6 scale-85 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none" />
            </SliderRoot>
            <div data-testid="MiningLowBid.range" class="-mt-1 flex justify-between text-sm text-gray-800">
              <span class="flex flex-col items-start">
                <span aria-hidden="true" class="h-1.5 border-l border-slate-400" />
                <span class="opacity-50">₳0</span>
              </span>
              <span class="flex flex-col items-end">
                <span aria-hidden="true" class="h-1.5 border-l border-slate-400" />
                <span class="opacity-50">
                  <FormattedMoney
                    :microgons="sliderMaximum"
                    :fixedCurrency="UnitOfMeasurement.ARGN"
                    :decimals="6"
                    :trimDecimals="true"
                  />
                </span>
              </span>
            </div>
            <!-- prettier-ignore -->
            <p v-if="lowBid !== roundedLowBid" class="mt-1 text-sm text-slate-500">
              Rounded up to the bid increment:
              <FormattedMoney
                :microgons="roundedLowBid"
                :fixedCurrency="UnitOfMeasurement.ARGN"
                :decimals="6"
                :trimDecimals="true"
              />.
            </p>
          </template>
        </div>
        <div>
          <div class="mb-1 flex items-baseline justify-between gap-3">
            <label for="mining-high-bid" class="font-bold">High Bid</label>
            <div class="flex shrink-0 items-center gap-3 text-sm">
              <button
                type="button"
                class="text-argon-600 cursor-pointer disabled:cursor-default disabled:opacity-40"
                :disabled="seatProjection?.removeSeatBid === undefined || hasFrameChanged || !bot.state?.isBiddingOpen"
                @click="adjustSeatCount(-1)"
              >
                - Seat
              </button>
              <span aria-hidden="true" class="h-4 border-l border-gray-300" />
              <button
                type="button"
                class="text-argon-600 cursor-pointer disabled:cursor-default disabled:opacity-40"
                :disabled="seatProjection?.addSeatBid === undefined || hasFrameChanged || !bot.state?.isBiddingOpen"
                @click="adjustSeatCount(1)"
              >
                + Seat
              </button>
              <span aria-hidden="true" class="h-4 border-l border-gray-300" />
              <button type="button" class="text-argon-600 cursor-pointer" @click="useCalculatedBid">Default</button>
            </div>
          </div>
          <!-- Preserve High Bid when the money input receives a new minimum. -->
          <InputMoney
            :key="roundedLowBid.toString()"
            id="mining-high-bid"
            :modelValue="highBid"
            :min="roundedLowBid"
            :maxDecimals="6"
            :hideArrows="true"
            symbol="₳"
            suffix=" ARGN"
            class="w-full"
            data-testid="MiningHighBid.amount"
            @update:modelValue="setHighBid"
          />
          <SliderRoot
            v-model="highBidSlider"
            :min="0"
            :max="Number(sliderMaximum / bidIncrement)"
            :step="1"
            class="relative mt-2 flex h-5 w-full touch-none items-center select-none"
          >
            <SliderTrack class="relative h-1.5 grow rounded-full bg-gray-500/30">
              <SliderRange class="bg-argon-600/30 absolute h-full rounded-full" />
            </SliderTrack>
            <!-- prettier-ignore -->
            <SliderThumb aria-label="High bid per seat" :aria-valuetext="microgonToArgonNm(roundedHighBid).format('0,0.[000000]') + ' ARGN'" class="block h-6 w-6 scale-85 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none" />
          </SliderRoot>
          <div data-testid="MiningHighBid.range" class="-mt-1 flex justify-between text-sm text-gray-800">
            <span class="flex flex-col items-start">
              <span aria-hidden="true" class="h-1.5 border-l border-slate-400" />
              <span class="opacity-50">₳0</span>
            </span>
            <span class="flex flex-col items-end">
              <span aria-hidden="true" class="h-1.5 border-l border-slate-400" />
              <span class="opacity-50">
                <FormattedMoney
                  :microgons="sliderMaximum"
                  :fixedCurrency="UnitOfMeasurement.ARGN"
                  :decimals="6"
                  :trimDecimals="true"
                />
              </span>
            </span>
          </div>
          <!-- prettier-ignore -->
          <p v-if="highBid !== roundedHighBid" class="mt-1 text-sm text-slate-500">
            Rounded to the bid increment:
            <FormattedMoney
              :microgons="roundedHighBid"
              :fixedCurrency="UnitOfMeasurement.ARGN"
              :decimals="6"
              :trimDecimals="true"
            />.
          </p>
        </div>
        <dl class="grid grid-cols-3 gap-3">
          <div class="rounded-md border border-slate-300 px-3 py-2 text-center">
            <dt class="text-sm text-slate-500">Estimated Seats</dt>
            <dd data-testid="MiningHighBid.seats" class="text-argon-600 font-mono text-lg font-bold">
              <template v-if="seatProjection">
                {{ numeral(seatProjection.affordableSeats).format('0,0') }}–{{
                  numeral(seatProjection.estimatedSeats).format('0,0')
                }}
              </template>
              <template v-else>--</template>
            </dd>
          </div>
          <div class="rounded-md border border-slate-300 px-3 py-2 text-center">
            <dt class="text-sm text-slate-500">Estimated TDR</dt>
            <dd class="text-argon-600 font-mono text-lg font-bold">
              <Returns data-testid="MiningHighBid.tdr" metric="RTD" :showLabel="false" :returns="estimatedReturns" />
            </dd>
          </div>
          <div class="rounded-md border border-slate-300 px-3 py-2 text-center">
            <dt class="text-sm text-slate-500">Estimated APY</dt>
            <dd class="text-argon-600 font-mono text-lg font-bold">
              <Returns data-testid="MiningHighBid.apy" metric="APY" :showLabel="false" :returns="estimatedReturns" />
            </dd>
          </div>
        </dl>
      </div>
      <p v-if="hasFrameChanged" role="alert" class="mt-4 text-amber-700">
        The frame has rolled over. Close and reopen this overlay to set today’s high bid.
      </p>
      <p v-if="savingError" role="alert" class="mt-4 text-red-700">{{ savingError }}</p>
      <footer class="mt-5 flex justify-end gap-3 border-t border-slate-300 pt-3">
        <button
          type="button"
          :disabled="isSaving"
          class="cursor-pointer rounded-md border border-slate-300 px-4 py-1 font-bold text-slate-600 disabled:opacity-50"
          @click="close"
        >
          Cancel
        </button>
        <button
          type="button"
          :disabled="!calculator || isSaving || hasFrameChanged"
          class="bg-argon-button cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:opacity-50"
          @click="save"
        >
          {{ isSaving ? 'Saving...' : 'Save Bids' }}
        </button>
      </footer>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { BiddingCalculator, bigIntMax, Mining, type IMiningAuctionSnapshot } from '@argonprotocol/apps-core';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui';
import OverlayBase from '../OverlayBase.vue';
import InputMoney from '../../components/InputMoney.vue';
import InputMenu from '../../components/InputMenu.vue';
import Returns from '../../components/Returns.vue';
import { getBot } from '../../stores/startup.ts';
import { getConfig } from '../../stores/config.ts';
import { getBiddingCalculator } from '../../stores/mainchain.ts';
import { getCurrency } from '../../stores/currency.ts';
import numeral, { createNumeralHelpers } from '../../lib/numeral.ts';

const props = defineProps<{
  isOpen: boolean;
  frameId: number;
  submittedMaximumBid?: bigint;
  minimumBid?: bigint;
  minimumLowBid?: bigint;
  auction?: IMiningAuctionSnapshot;
  availableCapital?: { microgons: bigint; micronots: bigint };
}>();
const emit = defineEmits<{ (event: 'close'): void }>();
const bot = getBot();
const config = getConfig();
const { microgonToArgonNm } = createNumeralHelpers(getCurrency());
const editingFrameId = props.frameId;
const hasFrameChanged = Vue.computed(() => props.frameId !== editingFrameId);

const calculator = Vue.shallowRef<BiddingCalculator>();
const loadError = Vue.ref<string>();
const bidIncrement = Vue.computed(() => calculator.value?.data.allowedBidIncrementMicrogons ?? 1n);

const lowBidMode = Vue.ref('auto');
const lowBid = Vue.ref(0n);
const roundedLowBid = Vue.computed(() => {
  if (lowBidMode.value === 'auto') return 0n;
  return ((lowBid.value + bidIncrement.value - 1n) / bidIncrement.value) * bidIncrement.value;
});
const lowBidMinimum = Vue.computed(() => {
  const minimum = props.minimumLowBid ?? 0n;
  return ((minimum + bidIncrement.value - 1n) / bidIncrement.value) * bidIncrement.value;
});
const lowBidSlider = Vue.computed({
  get: () => [Number(roundedLowBid.value / bidIncrement.value)],
  set: (values: number[]) => setLowBid(BigInt(values[0]) * bidIncrement.value),
});

const highBid = Vue.ref(0n);
const isUsingCalculatedBid = Vue.ref(false);
const roundedHighBid = Vue.computed(() =>
  bigIntMax(highBid.value - (highBid.value % bidIncrement.value), roundedLowBid.value),
);
const sliderMinimum = Vue.computed(() => {
  const minimum = bigIntMax(props.minimumBid ?? 0n, roundedLowBid.value);
  return ((minimum + bidIncrement.value - 1n) / bidIncrement.value) * bidIncrement.value;
});
const highestSelectedBid = Vue.ref(0n);
const sliderMaximum = Vue.computed(() => {
  const maximum = bigIntMax(
    (calculator.value?.maximumBidAmount ?? 0n) * 2n,
    highestSelectedBid.value,
    sliderMinimum.value,
    lowBidMinimum.value,
    bidIncrement.value,
  );
  return maximum - (maximum % bidIncrement.value);
});
const highBidSlider = Vue.computed({
  get: () => [Number(roundedHighBid.value / bidIncrement.value)],
  set: (values: number[]) => setHighBid(bigIntMax(BigInt(values[0]) * bidIncrement.value, sliderMinimum.value)),
});
const estimatedReturns = Vue.computed(() => ({
  percent: calculator.value?.calculateTenDayYield(roundedHighBid.value),
  apy: calculator.value?.calculateAPY(roundedHighBid.value),
}));
const seatProjection = Vue.computed(() => {
  const auction = props.auction;
  const capital = props.availableCapital;
  if (!auction || !capital || !calculator.value || auction.frameId !== editingFrameId) return;
  return Mining.projectAuctionSeats({
    auction: { ...auction, minimumBid: roundedLowBid.value },
    capital,
    maximumBid: roundedHighBid.value,
    minimumBid: sliderMinimum.value,
    estimatedTransactionFee: calculator.value.data.estimatedTransactionFee,
  });
});

const isSaving = Vue.ref(false);
const savingError = Vue.ref<string>();
let isMounted = true;

async function load() {
  loadError.value = undefined;
  try {
    await bot.loadServerConfig();
    if (!isMounted) return;
    const sharedCalculator = getBiddingCalculator();
    const frameId = await sharedCalculator.data.loadedFrameIdPromise;
    if (!isMounted) return;
    if (frameId !== editingFrameId) throw new Error('Current auction estimates are unavailable. Please try again.');

    const preview = new BiddingCalculator(sharedCalculator.data, config.biddingRules);
    preview.calculateBidAmounts();
    calculator.value = preview;
    const lowOverride = config.biddingRules.lowBidOverride;
    lowBidMode.value = lowOverride?.frameId === editingFrameId ? 'custom' : 'auto';
    lowBid.value = lowOverride?.frameId === editingFrameId ? lowOverride.microgonsPerSeat : 0n;

    const override = config.biddingRules.highBidOverride;
    const savedMaximum = override?.frameId === editingFrameId ? override.microgonsPerSeat : undefined;
    const maximum = props.submittedMaximumBid ?? savedMaximum;
    if (maximum !== undefined) {
      isUsingCalculatedBid.value = false;
      highBid.value = bigIntMax(maximum, roundedLowBid.value);
    } else {
      useCalculatedBid();
    }
    highestSelectedBid.value = highBid.value;
  } catch (error) {
    if (isMounted)
      loadError.value = error instanceof Error ? error.message : 'Could not load today’s high bid. Please try again.';
  }
}

function setLowBidMode(mode: string) {
  lowBidMode.value = mode;
  if (mode === 'custom') setLowBid(lowBid.value);
  else if (isUsingCalculatedBid.value) useCalculatedBid();
}

function setLowBid(value: bigint) {
  lowBidMode.value = 'custom';
  lowBid.value = bigIntMax(value, lowBidMinimum.value);
  if (roundedLowBid.value > highBid.value) {
    setHighBid(roundedLowBid.value);
  }
}

function setHighBid(value: bigint) {
  const bid = bigIntMax(value, roundedLowBid.value);
  if (bid === highBid.value) return;
  highBid.value = bid;
  highestSelectedBid.value = bigIntMax(highestSelectedBid.value, bid);
  isUsingCalculatedBid.value = false;
}

function adjustSeatCount(change: 1 | -1) {
  const bid = change === 1 ? seatProjection.value?.addSeatBid : seatProjection.value?.removeSeatBid;
  if (bid !== undefined && !hasFrameChanged.value && bot.state?.isBiddingOpen) setHighBid(bid);
}

function useCalculatedBid() {
  highBid.value = bigIntMax(calculator.value!.maximumBidAmount, roundedLowBid.value);
  isUsingCalculatedBid.value = true;
}

function close() {
  if (!isSaving.value) emit('close');
}

async function save() {
  if (!calculator.value || isSaving.value || hasFrameChanged.value) return;
  isSaving.value = true;
  savingError.value = undefined;
  try {
    await bot.saveAuctionBids({
      frameId: editingFrameId,
      lowBid: lowBidMode.value === 'custom' ? roundedLowBid.value : undefined,
      highBid: roundedHighBid.value,
    });
    emit('close');
  } catch (error) {
    savingError.value = error instanceof Error ? error.message : 'Could not save today’s bids. Please try again.';
  } finally {
    isSaving.value = false;
  }
}

void load();
Vue.onBeforeUnmount(() => {
  isMounted = false;
});
</script>
