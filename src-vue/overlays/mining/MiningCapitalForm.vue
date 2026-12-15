<template>
  <div>
    <div
      v-if="
        walletShortfalls.microgons > 0n ||
        walletShortfalls.micronots > 0n ||
        (auctionSeatProjection && auctionSeatProjection.fundingShortfall.microgons > 0n) ||
        (auctionSeatProjection && auctionSeatProjection.fundingShortfall.micronots > 0n) ||
        reportedFundingBlocker
      "
      data-testid="MiningCapitalForm.capitalNotice"
      class="-mt-2 mb-6 flex items-center rounded border border-yellow-400/70 bg-yellow-100 px-3 py-2 text-yellow-900"
    >
      <AlertIcon class="mr-2 h-4 shrink-0 text-yellow-700" />
      <div
        v-if="walletShortfalls.microgons > 0n"
        data-testid="MiningCapitalForm.argonShortfall"
        class="flex grow items-center"
      >
        <span>
          Your wallet needs
          <FormattedMoney
            :decimals="6"
            trimDecimals
            :microgons="walletShortfalls.microgons"
            :fixedCurrency="UnitOfMeasurement.ARGN"
          />
          more ARGN.
        </span>
        <button
          type="button"
          :disabled="isSaving"
          class="ml-auto shrink-0 cursor-pointer pl-3 font-semibold hover:underline disabled:opacity-50"
          @click="emit('open-wallet')"
        >
          Open
        </button>
      </div>
      <div
        v-else-if="walletShortfalls.micronots > 0n"
        data-testid="MiningCapitalForm.argonotShortfall"
        class="flex grow items-center"
      >
        <span>
          Your wallet needs
          <FormattedMoney
            :micronots="walletShortfalls.micronots"
            :fixedCurrency="UnitOfMeasurement.ARGNOT"
            :decimals="6"
            :trimDecimals="true"
          />
          more ARGNOT.
        </span>
        <button
          type="button"
          :disabled="isSaving"
          class="ml-auto shrink-0 cursor-pointer pl-3 font-semibold hover:underline disabled:opacity-50"
          @click="emit('open-wallet')"
        >
          Open
        </button>
      </div>
      <!-- prettier-ignore -->
      <div
        v-else-if="auctionSeatProjection && auctionSeatProjection.fundingShortfall.microgons > 0n"
        data-testid="MiningCapitalForm.argonRequirement"
      >
        <span v-if="supportedSeatCounts?.argon === 0">There's not enough ARGN to fund a seat.</span>
        <span v-else>
          There's only enough ARGN to fund {{ supportedSeatCounts?.argon }} of {{ estimatedSeats }}
          {{ estimatedSeats === 1 ? 'seat' : 'seats' }}.
        </span>
        Add more below.
      </div>
      <div
        v-else-if="auctionSeatProjection && auctionSeatProjection.fundingShortfall.micronots > 0n"
        data-testid="MiningCapitalForm.argonotRequirement"
      >
        <span v-if="supportedSeatCounts?.argonot === 0">There's not enough ARGNOT to fund a seat.</span>
        <span v-else>
          There's only enough ARGNOT to fund {{ supportedSeatCounts?.argonot }} of {{ estimatedSeats }}
          {{ estimatedSeats === 1 ? 'seat' : 'seats' }}.
        </span>
        Add more below.
      </div>
      <span v-else-if="reportedFundingBlocker === 'insufficient-argon-balance'">
        More ARGN needed to fund mining bids.
      </span>
      <span v-else-if="reportedFundingBlocker === 'insufficient-argonot-balance'">
        More ARGNOT needed to stake for mining seats.
      </span>
    </div>

    <section data-testid="MiningCapitalForm.argonSection">
      <div class="mb-2 flex items-baseline justify-between">
        <label class="grow font-bold opacity-40">ARGN</label>
        <div class="flex items-baseline text-sm">
          <button
            type="button"
            class="text-argon-600 hover:text-argon-700 cursor-pointer disabled:cursor-default disabled:opacity-40"
            :disabled="argonSeatSteps.remove === undefined || isSaving"
            @click="setArgonCapital(argonSeatSteps.remove)"
          >
            - Seat
          </button>
          <span class="mx-2 text-gray-300">|</span>
          <button
            type="button"
            class="text-argon-600 hover:text-argon-700 cursor-pointer disabled:cursor-default disabled:opacity-40"
            :disabled="argonSeatSteps.add === undefined || isSaving"
            @click="setArgonCapital(argonSeatSteps.add)"
          >
            + Seat
          </button>
          <span class="mx-2 text-gray-300">|</span>
          <button
            type="button"
            class="text-argon-600 hover:text-argon-700 cursor-pointer disabled:cursor-default disabled:opacity-40"
            :disabled="!suggestedCapital || isSaving"
            @click="setArgonCapital(suggestedCapital?.microgons)"
          >
            Suggested
          </button>
        </div>
      </div>
      <InputToken
        v-model="argonTarget"
        :min="lockedMicrogons"
        :max="maximumMicrogons"
        :maxDecimals="2"
        suffix=" ARGN"
        :hideArrows="true"
        class="w-full"
        data-testid="MiningCapitalOverlay.argonTarget"
        @input="handleArgonEdit"
      >
        <template #trailing>
          Supports {{ supportedSeatCounts?.argon ?? '--' }} {{ supportedSeatCounts?.argon === 1 ? 'Seat' : 'Seats' }}
        </template>
      </InputToken>
      <SliderRoot
        v-model="argonSlider"
        class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
        :min="0"
        :max="100"
        :step="0.01"
        @update:modelValue="handleArgonEdit"
      >
        <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
          <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
        </SliderTrack>
        <!-- prettier-ignore -->
        <SliderThumb aria-label="ARGN bidding capital" class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none" />
      </SliderRoot>
      <div class="-mt-1 flex justify-between text-sm text-gray-800">
        <span class="flex flex-col items-start">
          <span aria-hidden="true" class="h-1.5 border-l border-slate-400" />
          <span class="opacity-50">0</span>
        </span>
        <span v-if="lockedMicrogons > 0n" class="self-end opacity-50">
          <FormattedMoney :microgons="lockedMicrogons" :fixedCurrency="UnitOfMeasurement.ARGN" />
          locked
        </span>
        <span class="flex flex-col items-end">
          <span aria-hidden="true" class="h-1.5 border-l border-slate-400" />
          <span class="opacity-50">
            <FormattedMoney :microgons="maximumMicrogons" :fixedCurrency="UnitOfMeasurement.ARGN" />
            max
          </span>
        </span>
      </div>
    </section>

    <section data-testid="MiningCapitalForm.argonotSection" class="mt-4">
      <div class="mb-2 flex items-baseline justify-between">
        <label class="grow font-bold opacity-40">ARGNOT</label>
        <div class="flex items-baseline text-sm">
          <button
            type="button"
            class="text-argon-600 hover:text-argon-700 cursor-pointer disabled:cursor-default disabled:opacity-40"
            :disabled="argonotSeatSteps.remove === undefined || isSaving"
            @click="setArgonotCapital(argonotSeatSteps.remove)"
          >
            - Seat
          </button>
          <span class="mx-2 text-gray-300">|</span>
          <button
            type="button"
            class="text-argon-600 hover:text-argon-700 cursor-pointer disabled:cursor-default disabled:opacity-40"
            :disabled="argonotSeatSteps.add === undefined || isSaving"
            @click="setArgonotCapital(argonotSeatSteps.add)"
          >
            + Seat
          </button>
          <span class="mx-2 text-gray-300">|</span>
          <button
            type="button"
            class="text-argon-600 hover:text-argon-700 cursor-pointer disabled:cursor-default disabled:opacity-40"
            :disabled="!suggestedCapital || isSaving"
            @click="setArgonotCapital(suggestedCapital?.micronots)"
          >
            Suggested
          </button>
        </div>
      </div>
      <InputToken
        v-model="argonotTarget"
        :min="minimumAllocatedMicronots"
        :max="maximumMicronots"
        :maxDecimals="2"
        roundUp
        suffix=" ARGNOT"
        :hideArrows="true"
        class="w-full"
        data-testid="MiningCapitalOverlay.argonotTarget"
        @input="
          argonotCapitalMode = 'manual';
          emit('edit');
        "
      >
        <template #trailing>
          Supports {{ supportedSeatCounts?.argonot ?? '--' }}
          {{ supportedSeatCounts?.argonot === 1 ? 'Seat' : 'Seats' }}
        </template>
      </InputToken>
      <SliderRoot
        v-model="argonotSlider"
        class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
        :min="0"
        :max="100"
        :step="0.01"
        @update:modelValue="emit('edit')"
        @pointerdown="argonotCapitalMode = 'manual'"
        @keydown="argonotCapitalMode = 'manual'"
      >
        <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
          <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
        </SliderTrack>
        <!-- prettier-ignore -->
        <SliderThumb aria-label="ARGNOT bidding capital" class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none" />
      </SliderRoot>
      <div class="-mt-1 flex justify-between text-sm text-gray-800">
        <span class="flex flex-col items-start">
          <span aria-hidden="true" class="h-1.5 border-l border-slate-400" />
          <span class="opacity-50">0</span>
        </span>
        <span v-if="lockedMicronots > 0n" class="self-end opacity-50">
          <FormattedMoney :micronots="lockedMicronots" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
          locked
        </span>
        <span class="flex flex-col items-end">
          <span aria-hidden="true" class="h-1.5 border-l border-slate-400" />
          <span class="opacity-50">
            <FormattedMoney :micronots="maximumMicronots" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
            max
          </span>
        </span>
      </div>
    </section>

    <div v-if="error" class="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-700">
      {{ error }}
    </div>

    <footer class="mt-4 flex justify-end gap-2 border-t border-slate-300 pt-3">
      <button
        type="button"
        class="cursor-pointer rounded-md border border-slate-300 px-4 py-1 font-bold text-slate-600 hover:bg-slate-50"
        @click="emit('close')"
      >
        Cancel
      </button>
      <button
        type="button"
        :disabled="isSaving"
        class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:cursor-default disabled:opacity-50"
        @click="saveCapital"
      >
        Save Changes
      </button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from '../../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import BigNumber from 'bignumber.js';
import {
  bigIntMax,
  bigIntMin,
  bigNumberToBigInt,
  MICROGONS_PER_ARGON,
  MICRONOTS_PER_ARGONOT,
  Mining,
} from '@argonprotocol/apps-core';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui';
import AlertIcon from '../../assets/alert.svg?component';
import InputToken from '../../components/InputToken.vue';
import { getConfig } from '../../stores/config.ts';
import { getBot } from '../../stores/startup.ts';

import { getBiddingCalculator, getBiddingCalculatorData, getMiningFrames } from '../../stores/mainchain.ts';
import { existentialDepositMicronots } from '../../lib/WalletForArgon.ts';
import { MiningSetupStatus } from '../../interfaces/IConfig.ts';
import type { IAllocationSnapshot } from '../../lib/MoveCapital.ts';
import type { BotWsClient } from '../../lib/BotWsClient.ts';
import { getSpendableDefaultArgonMicrogons } from '../../lib/WalletForArgon.ts';

const props = defineProps<{
  isOpen: boolean;
  error?: string;
  allocation: IAllocationSnapshot;
  isSaving?: boolean;
}>();

const emit = defineEmits<{
  (event: 'edit'): void;
  (event: 'close'): void;
  (event: 'open-wallet'): void;
  (event: 'save', value: { microgons: bigint; micronots: bigint }): void;
}>();

const config = getConfig();
const bot = getBot();
const miningFrames = getMiningFrames();
const biddingCalculator = getBiddingCalculator();
const biddingCalculatorData = getBiddingCalculatorData();

const botMicrogons = Vue.computed(() => props.allocation.microgons);
const botMicronots = Vue.computed(() => props.allocation.micronots);
const walletMicronots = Vue.computed(() =>
  bigIntMax(props.allocation.sourceBalance.availableMicronots - existentialDepositMicronots, 0n),
);
const lockedMicrogons = Vue.computed(() => props.allocation.lockedMicrogons);
const lockedMicronots = Vue.computed(() => props.allocation.allocatedBalance.reservedMicronots);
const minimumAllocatedMicronots = Vue.computed(() => {
  const walletMinimum =
    botMicronots.value -
    bigIntMax(props.allocation.allocatedBalance.availableMicronots - existentialDepositMicronots, 0n);
  const biddingMinimum = bigIntMin(lockedMicronots.value + existentialDepositMicronots, botMicronots.value);
  return bigIntMax(walletMinimum, biddingMinimum);
});
const argonTarget = Vue.ref(botMicrogons.value);
const argonotTarget = Vue.ref(botMicronots.value);
const argonotCapitalMode = Vue.ref<'initial' | 'following-argon' | 'manual'>('initial');
let initialArgonTarget = argonTarget.value;

const clientMaximumBidMicrogons = Vue.ref<bigint | undefined>(biddingCalculator.maximumBidAmount);
const clientMicronotsPerSeat = Vue.ref(biddingCalculatorData.currentMicronotsForBid);
const clientTransactionFee = Vue.ref(biddingCalculatorData.estimatedTransactionFee);
const currentFrameId = Vue.ref(miningFrames.currentFrameId);
const submittedMaximumBidMicrogons = Vue.computed(() => {
  const state = bot.isReady ? bot.state : undefined;
  if (state?.submittedBidRange !== undefined) return state.submittedBidRange?.maximum;
  let maximum: bigint | undefined;
  for (const bid of state?.winningBids ?? []) {
    if (typeof bid.subAccountIndex !== 'number') continue;
    if (bid.maxMicrogonsPerSeat === undefined) return;
    maximum = bigIntMax(maximum ?? 0n, bid.maxMicrogonsPerSeat);
  }
  return maximum;
});
const maximumBidMicrogons = Vue.computed(() => {
  const state = bot.isReady ? bot.state : undefined;
  const override = config.biddingRules.highBidOverride;
  const savedMaximum = override?.frameId === state?.currentFrameId ? override?.microgonsPerSeat : undefined;
  return (
    submittedMaximumBidMicrogons.value ??
    savedMaximum ??
    state?.maximumBidMicrogonsPerSeat ??
    clientMaximumBidMicrogons.value
  );
});
const micronotsPerSeat = Vue.computed(
  () => (bot.isReady ? bot.state?.currentAuctionMicronotsPerSeat : undefined) ?? clientMicronotsPerSeat.value,
);
const isAuctionConnectionFresh = Vue.ref(false);
let observedBotClient: BotWsClient | undefined;
let calculatorLoadSubscription: { unsubscribe: () => void } | undefined;
let frameSubscription: { unsubscribe: () => void } | undefined;

const maximumMicrogons = Vue.computed(
  () => botMicrogons.value + getSpendableDefaultArgonMicrogons(props.allocation.sourceBalance.availableMicrogons),
);
const maximumMicronots = Vue.computed(() => botMicronots.value + walletMicronots.value);
const currentAuction = Vue.computed(() => {
  const state = bot.isReady ? bot.state : undefined;
  const auction = state?.auctionSnapshot;
  if (
    !isAuctionConnectionFresh.value ||
    bot.isSyncing ||
    !state?.isBiddingOpen ||
    !auction?.isBiddingOpen ||
    auction.frameId !== state.currentFrameId ||
    auction.frameId !== currentFrameId.value
  )
    return;
  return auction;
});
const auctionSeatProjection = Vue.computed(() => {
  const auction = currentAuction.value;
  const maximumBid = maximumBidMicrogons.value;
  if (!auction || maximumBid === undefined) return;
  return Mining.projectAuctionSeats({
    auction,
    capital: {
      microgons: bigIntMax(argonTarget.value - lockedMicrogons.value, 0n),
      micronots: bigIntMax(argonotTarget.value - lockedMicronots.value, 0n),
    },
    maximumBid,
    minimumBid: auction.minimumBid,
    estimatedTransactionFee: clientTransactionFee.value,
    submittedMaximum: submittedMaximumBidMicrogons.value,
  });
});
const reportedFundingBlocker = Vue.computed(() => {
  const state = bot.isReady ? bot.state : undefined;
  const projection = auctionSeatProjection.value;
  // Zero competitive seats cannot quantify a bot-reported funding blocker.
  if (
    (projection && projection.estimatedSeats > 0) ||
    !isAuctionConnectionFresh.value ||
    bot.isSyncing ||
    !state?.isBiddingOpen ||
    state.currentFrameId !== currentFrameId.value
  )
    return;
  const reason = state.maxSeatsReductionReason;
  if (reason === 'insufficient-argon-balance' || reason === 'insufficient-argonot-balance') return reason;
});
const capitalLevels = Vue.computed(() => {
  const auction = currentAuction.value;
  const maximumBid = maximumBidMicrogons.value;
  if (!auction || maximumBid === undefined) return;
  return Mining.projectAuctionCapital({
    auction,
    maximumBid,
    estimatedTransactionFee: clientTransactionFee.value,
    submittedMaximum: submittedMaximumBidMicrogons.value,
    includeAllSeats: true,
  }).map(level => ({
    seatCount: level.seatCount,
    microgons: lockedMicrogons.value + level.microgons,
    micronots: bigIntMax(lockedMicronots.value + level.micronots, minimumAllocatedMicronots.value),
  }));
});
const estimatedSeats = Vue.computed(() => auctionSeatProjection.value?.estimatedSeats);
const suggestedCapital = Vue.computed(() => {
  const seatCount = estimatedSeats.value;
  if (seatCount === undefined) return;
  return capitalLevels.value?.[seatCount];
});
const walletShortfalls = Vue.computed(() => {
  const shortfall = auctionSeatProjection.value?.fundingShortfall;
  return {
    microgons: argonTarget.value === maximumMicrogons.value ? (shortfall?.microgons ?? 0n) : 0n,
    micronots: argonotTarget.value === maximumMicronots.value ? (shortfall?.micronots ?? 0n) : 0n,
  };
});
const supportedSeatCounts = Vue.computed(() => {
  const levels = capitalLevels.value;
  if (!levels) return;
  return {
    argon: levels.findLast(level => level.microgons <= argonTarget.value)?.seatCount ?? 0,
    argonot: levels.findLast(level => level.micronots <= argonotTarget.value)?.seatCount ?? 0,
  };
});
defineExpose({ estimatedSeats });
const argonSeatSteps = Vue.computed(() =>
  getSeatSteps({ asset: 'microgons', value: argonTarget.value, maximum: maximumMicrogons.value }),
);
const argonotSeatSteps = Vue.computed(() =>
  getSeatSteps({ asset: 'micronots', value: argonotTarget.value, maximum: maximumMicronots.value }),
);

const argonFundedSeatCount = Vue.computed(() => {
  const seatCount = supportedSeatCounts.value?.argon;
  if (seatCount !== undefined) return BigInt(seatCount);
  if (!maximumBidMicrogons.value || maximumBidMicrogons.value <= 0n) return 0n;

  const affordableSeatCount = argonTarget.value / maximumBidMicrogons.value;
  const maximumSeatCount = BigInt(
    (bot.isReady ? bot.state?.currentAuctionSeatCount : undefined) ?? biddingCalculatorData.nextCohortSize ?? 0,
  );
  return bigIntMin(affordableSeatCount, maximumSeatCount);
});
const requiredMicronotsForArgon = Vue.computed(() => {
  const levels = capitalLevels.value;
  if (levels)
    return levels.findLast(level => level.microgons <= argonTarget.value)?.micronots ?? minimumAllocatedMicronots.value;
  // A stale auction cannot replace the last valid collateral amount with a rough setup estimate.
  if (bot.state?.auctionSnapshot) return;
  return argonFundedSeatCount.value * micronotsPerSeat.value;
});
const minimumMicronotTarget = Vue.computed(() => {
  return bigIntMin(
    bigIntMax(requiredMicronotsForArgon.value ?? minimumAllocatedMicronots.value, minimumAllocatedMicronots.value),
    maximumMicronots.value,
  );
});

const argonSlider = createSliderModel(
  argonTarget,
  () => lockedMicrogons.value,
  maximumMicrogons,
  BigInt(MICROGONS_PER_ARGON),
);
const argonotSlider = createSliderModel(
  argonotTarget,
  () => minimumAllocatedMicronots.value,
  maximumMicronots,
  BigInt(MICRONOTS_PER_ARGONOT),
);

Vue.onMounted(() => {
  frameSubscription = miningFrames.onFrameId(frameId => {
    currentFrameId.value = frameId;
  });
  calculatorLoadSubscription = biddingCalculator.onLoad(() => {
    clientMaximumBidMicrogons.value = biddingCalculator.maximumBidAmount;
    clientMicronotsPerSeat.value = biddingCalculatorData.currentMicronotsForBid;
    clientTransactionFee.value = biddingCalculatorData.estimatedTransactionFee;
  });
});

Vue.onUnmounted(() => {
  frameSubscription?.unsubscribe();
  calculatorLoadSubscription?.unsubscribe();
});

Vue.watch(
  [() => bot.isReady, () => Boolean(bot.state)],
  async ([isReady, hasState], _previous, onCleanup) => {
    let active = true;
    let unsubscribe: VoidFunction | undefined;
    onCleanup(() => {
      active = false;
      unsubscribe?.();
      observedBotClient = undefined;
      isAuctionConnectionFresh.value = false;
    });
    if (!isReady || !hasState) return;
    try {
      // A ready bot already owns its client; observe the existing connection without another read.
      const client = await bot.getClient();
      if (!active) return;
      observedBotClient = client;
      isAuctionConnectionFresh.value = client.connectDeferred.isResolved;
      unsubscribe = client.events.on('ws:disconnected', () => {
        isAuctionConnectionFresh.value = false;
      });
    } catch {
      if (active) isAuctionConnectionFresh.value = false;
    }
  },
  { immediate: true },
);
Vue.watch(
  () => bot.state,
  () => {
    if (observedBotClient) isAuctionConnectionFresh.value = observedBotClient.connectDeferred.isResolved;
  },
);

Vue.watch(
  () => props.isOpen,
  isOpen => {
    if (!isOpen) return;
    argonotCapitalMode.value = 'initial';
    if (config.miningSetupStatus === MiningSetupStatus.Checklist && config.hasSavedBiddingRules) {
      argonTarget.value = bigIntMin(
        maximumMicrogons.value,
        bigIntMax(botMicrogons.value, config.biddingRules.initialMicrogonRequirement),
      );
      argonotTarget.value = bigIntMin(
        maximumMicronots.value,
        bigIntMax(botMicronots.value, config.biddingRules.initialMicronotRequirement),
      );
    } else {
      argonTarget.value = botMicrogons.value;
      argonotTarget.value = botMicronots.value;
    }
    initialArgonTarget = argonTarget.value;
  },
  { immediate: true },
);

Vue.watch(
  [argonotCapitalMode, minimumMicronotTarget, requiredMicronotsForArgon],
  ([mode, minimumMicronots, requirement]) => {
    if (mode === 'following-argon' && requirement !== undefined) {
      argonotTarget.value = bigIntMax(argonotTarget.value, minimumMicronots);
    }
  },
);

Vue.watch(lockedMicrogons, minimum => {
  if (argonTarget.value < minimum) argonTarget.value = minimum;
});

Vue.watch(minimumAllocatedMicronots, minimum => {
  if (argonotTarget.value < minimum) argonotTarget.value = minimum;
});

function getSeatSteps({
  asset,
  value,
  maximum,
}: {
  asset: 'microgons' | 'micronots';
  value: bigint;
  maximum: bigint;
}): { add?: bigint; remove?: bigint } {
  let add: bigint | undefined;
  let remove: bigint | undefined;
  for (const level of capitalLevels.value ?? []) {
    const amount = level[asset];
    if (amount < value && (remove === undefined || amount > remove)) remove = amount;
    const nextAmount = bigIntMin(amount, maximum);
    if (nextAmount > value && (add === undefined || nextAmount < add)) add = nextAmount;
  }
  return { add, remove };
}

function handleArgonEdit() {
  if (argonotCapitalMode.value === 'initial' && argonTarget.value !== initialArgonTarget)
    argonotCapitalMode.value = 'following-argon';
  emit('edit');
}

function setArgonCapital(amount?: bigint) {
  if (amount === undefined || props.isSaving || !capitalLevels.value) return;
  argonTarget.value = bigIntMin(bigIntMax(amount, lockedMicrogons.value), maximumMicrogons.value);
  handleArgonEdit();
}

function setArgonotCapital(amount?: bigint) {
  if (amount === undefined || props.isSaving || !capitalLevels.value) return;
  argonotCapitalMode.value = 'manual';
  argonotTarget.value = bigIntMin(bigIntMax(amount, minimumAllocatedMicronots.value), maximumMicronots.value);
  emit('edit');
}

function createSliderModel(
  value: Vue.Ref<bigint>,
  minimum: () => bigint,
  maximum: Vue.ComputedRef<bigint>,
  unitsPerToken: bigint,
): Vue.WritableComputedRef<number[]> {
  return Vue.computed<number[]>({
    get: () => {
      if (maximum.value === 0n) return [0];
      return [BigNumber(value.value.toString()).dividedBy(maximum.value.toString()).multipliedBy(100).toNumber()];
    },
    set: ([percentage]) => {
      if ((percentage ?? 0) >= 100) {
        value.value = maximum.value;
        return;
      }

      const unsnappedValue = bigNumberToBigInt(
        BigNumber(maximum.value.toString())
          .multipliedBy(percentage ?? 0)
          .dividedBy(100),
      );
      if (unsnappedValue <= minimum()) {
        value.value = minimum();
        return;
      }
      const step = unsnappedValue < unitsPerToken * 10n ? unitsPerToken : unitsPerToken * 10n;
      let snappedValue = ((unsnappedValue + step / 2n) / step) * step;
      if (unsnappedValue > value.value && snappedValue <= value.value) {
        snappedValue = ((value.value + step) / step) * step;
      } else if (unsnappedValue < value.value && snappedValue >= value.value) {
        snappedValue = ((value.value - 1n) / step) * step;
      }
      value.value = bigIntMin(bigIntMax(snappedValue, minimum()), maximum.value);
    },
  });
}

function saveCapital() {
  emit('save', { microgons: argonTarget.value, micronots: argonotTarget.value });
}
</script>
