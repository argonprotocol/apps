<!-- prettier-ignore -->
<template>
  <div DashBox class="flex flex-col h-full w-full relative">
    <div v-if="!config.miningBotAccountPreviousHistory" @click="goBack" class="absolute flex flex-row gap-x-2 z-10 top-3 pb-3 pr-10 left-5 items-center text-slate-400/50 hover:text-slate-600 cursor-pointer">
      <ArrowLeftIcon class="size-4 " />
      <div>
        {{controller.backButtonTriggersHome ? 'Back to Home' : 'Back to Beginning'}}
      </div>
      <div class="absolute bottom-0 left-0 w-[200%] h-px bg-gradient-to-r from-slate-400/30 from-0% via-slate-400/30 via-50% to-transparent to-100%"></div>
    </div>
    <div class="relative px-[15%] pt-2 pb-12 grow max-h-220">
      <div class="flex flex-col grow h-full" :class="[isLaunchingMiningBot || !wallets.isLoaded ? 'opacity-30 pointer-events-none' : '']">

        <h1 class="text-4xl font-bold text-left mt-24 whitespace-nowrap text-argon-text-primary">
          Start Mining In Three Steps
        </h1>

        <p class="text-argon-text-primary leading-7 mt-6 mb-8">
          Setting up your mining operation only takes a few minutes. This page walks you through the entire process. We recommend
          completing each item in the order they're listed, but you're free to do as you please.
          <a target="_blank" :href="`${NetworkConfig.websiteHost}/docs/assets-and-entities/mining-operations`">Learn more about mining</a>.
        </p>

        <div class="h-px w-full bg-[#CCCEDA]" />

        <section
          @click="openServerConnectPanel"
          class="flex flex-row cursor-pointer py-5 grow items-center"
        >
          <div class="flex flex-row">
            <Checkbox :isChecked="serverConnectIsChecked" />
            <div class="px-4 text-slate-600">
              <h2 class="text-argon-600 relative inline-block text-2xl font-bold">
                Connect a Cloud Machine
                <span v-if="config.isServerAdded && !config.isServerInstalled" class="installing-badge relative -top-0.5 text-base rounded bg-argon-600/80 px-2 py-0.5 text-white">INSTALLING</span>
                <ArrowCalloutButton
                  v-else-if="currentStep === 'ServerConnect'"
                  guidance="A cloud machine is required for your mining bot."
                  class="pointer-events-none absolute top-1/2 -right-3 -translate-y-1/2 translate-x-full z-50 -mt-0.5"
                />
              </h2>
              <p v-if="config.isServerAdded">
                <template v-if="config.serverAdd?.localComputer">This local computer will be used to run your mining software. We've already checked its requirements.</template>
                <template v-else-if="config.serverAdd?.digitalOcean">Your Digital Ocean API Key is ready to go. We will do all the work of creating and setting up your server.</template>
                <template v-else>Your custom server is connected and verified. We'll do the work of installing and configuring the software.</template>
              </p>
              <p v-else>
                Argon's mining software is runnable on cheap virtual cloud machines. We'll show you how to add one.
              </p>
            </div>
          </div>
        </section>

        <div class="h-px w-full bg-[#CCCEDA]" />

        <section
          @click="openBotSettingsOverlay"
          class="flex flex-row cursor-pointer py-5 grow items-center hover:bg-argon-menu-hover"
          ref="botCreateOverlayReferenceElement"
        >
          <div class="flex flex-row">
            <Checkbox :isChecked="wallets.isLoaded && config.hasSavedBiddingRules" />
            <div class="px-4 text-slate-600">
              <h2 class="text-argon-600 relative inline-block text-2xl font-bold">
                Confirm Your Bidding Rules
                <ArrowCalloutButton
                  v-if="currentStep === 'BiddingRules'"
                  guidance="We've already setup recommended bidding rules. All you need to do is confirm."
                  class="pointer-events-none absolute top-1/2 -right-3 -translate-y-1/2 translate-x-full z-50 -mt-0.5"
                />
              </h2>
              <p v-if="!config.hasSavedBiddingRules">
                Set your maximum bid and expected ecosystem growth rates.
              </p>
              <p v-else-if="calculatorLoadError">
                Live bidding estimates are temporarily unavailable. You can still start mining.
              </p>
              <p v-else>
                Your bidding rules expect a
                <BotCapital align="start" :alignOffset="alignOffsetForBotCapital">
                  <span @mouseenter="alignOffsetForBotCapital = calculateAlignOffset($event, botCreateOverlayReferenceElement, 'start')" class="underline decoration-dashed underline-offset-4 decoration-slate-600/80 cursor-pointer">
                    capital commitment of
                    <FormattedMoney :microgons="capitalCommitment || 0n" />
                  </span>
                </BotCapital>
                with an
                <BotReturns align="end" :alignOffset="alignOffsetForBotReturns">
                  <span @mouseenter="alignOffsetForBotReturns = calculateAlignOffset($event, botCreateOverlayReferenceElement, 'end')" class="inline-block underline decoration-dashed underline-offset-4 decoration-slate-600/80 cursor-pointer">
                    average expected return of <Returns metric="APY" :returns="{ apy: averageAPY }" :showLabel="false" />
                  </span>
                </BotReturns>
                (APY).
              </p>
            </div>
          </div>
        </section>

        <div class="h-px w-full bg-[#CCCEDA]" />

        <section
          @click="openFundMiningAccountOverlay"
          class="flex flex-row cursor-pointer py-5 grow items-center"
        >
          <div class="flex flex-row">
            <Checkbox :isChecked="walletIsFullyFunded" />
            <div class="px-4 text-slate-600">
              <h2 class="text-argon-600 relative inline-block text-2xl font-bold">
                {{ walletIsPartiallyFunded ? 'Finish' : '' }} Fund{{ walletIsPartiallyFunded ? 'ing' : '' }}
                Your Wallet
                <ArrowCalloutButton
                  v-if="currentStep === 'FundWallet' && !basics.overlayIsOpen"
                  guidance="You must fund your bidding bot before proceeding."
                  class="pointer-events-none absolute top-1/2 -right-3 -translate-y-1/2 translate-x-full z-50 -mt-0.5"
                />
              </h2>
              <p v-if="walletIsFullyFunded">
                Your account has been fully funded with enough argons and argonots to begin bidding.
              </p>
              <p v-else-if="walletIsPartiallyFunded">
                Your account already has
                <template v-if="wallets.totalMiningMicrogons">
                  <FormattedMoney  :microgons="wallets.totalMiningMicrogons" :fixedCurrency="UnitOfMeasurement.ARGN" :decimals="8" :trimDecimals="true" /> argon{{
                    microgonToArgonNm(wallets.totalMiningMicrogons).format('0.00000000') === '1.00000000' ? '' : 's'
                  }}
                </template>
                <template v-if="wallets.totalMiningMicrogons && wallets.miningBotWallet.availableMicronots">
                  and
                </template>
                <template v-if="wallets.miningBotWallet.availableMicronots">
                  <FormattedMoney :micronots="wallets.miningBotWallet.availableMicronots || 0n" :fixedCurrency="UnitOfMeasurement.ARGNOT" :decimals="8" :trimDecimals="true" /> argonot{{
                    micronotToArgonotNm(wallets.miningBotWallet.availableMicronots || 0n).format('0.00000000') === '1.00000000' ? '' : 's'
                  }}
                </template>.

                However you <strong class="opacity-80">still need</strong> another

                <template v-if="additionalMicrogonsNeeded">
                  <FormattedMoney  :microgons="additionalMicrogonsNeeded" :fixedCurrency="UnitOfMeasurement.ARGN" :decimals="8" :trimDecimals="true" /> argon{{
                    microgonToArgonNm(additionalMicrogonsNeeded).format('0.00000000') === '1.00000000' ? '' : 's'
                  }}
                </template>
                <template v-if="additionalMicrogonsNeeded && additionalMicronotsNeeded">
                  and
                </template>
                <template v-if="additionalMicronotsNeeded">
                  <FormattedMoney :micronots="additionalMicronotsNeeded" :fixedCurrency="UnitOfMeasurement.ARGNOT" :decimals="8" :trimDecimals="true" /> argonot{{
                    micronotToArgonotNm(additionalMicronotsNeeded).format('0.00000000') === '1.00000000' ? '' : 's'
                  }}
                </template>.
                Complete this step by moving the missing tokens to your account.
              </p>
              <p v-else-if="config.hasSavedBiddingRules">
                Your account needs a minimum of
                <FormattedMoney  :microgons="minimumMicrogonsNeeded" :fixedCurrency="UnitOfMeasurement.ARGN" :decimals="8" :trimDecimals="true" /> argon{{
                  microgonToArgonNm(minimumMicrogonsNeeded).format('0.00000000') === '1.00000000' ? '' : 's'
                }}
                and
                <FormattedMoney :micronots="config.biddingRules?.initialMicronotRequirement || 0n" :fixedCurrency="UnitOfMeasurement.ARGNOT" :decimals="8" :trimDecimals="true" />
                argonot{{
                  micronotToArgonotNm(config.biddingRules?.initialMicronotRequirement || 0n).format('0.00000000') === '1.00000000' ? '' : 's'
                }}
                to submit auction bids.
              </p>
              <p v-else>
                Your account needs both argons and argonots to submit auction bids and start mining.
              </p>
            </div>
          </div>
        </section>

        <div class="h-px w-full bg-[#CCCEDA]" />

        <button
          @click="launchMiningBot"
          :class="[
          canLaunchMiningBot
            ? 'text-white'
            : 'text-white/70 pointer-events-none opacity-30',
          isLaunchingMiningBot ? 'opacity-30 pointer-events-none' : '',
        ]"
          class="bg-argon-button border border-argon-button-hover text-2xl font-bold px-4 py-4 mt-10 rounded-md w-full cursor-pointer hover:bg-argon-button-hover hover:inner-button-shadow"
        >
          <template v-if="isLaunchingMiningBot">
            Launching Mining Bot...
          </template>
          <span v-else class="relative">
            Launch Mining Bot
            <ArrowCalloutButton
              v-if="currentStep === 'ClickButton'"
              guidance="You're almost done! Click this button to launch your vault."
              position="top"
              class="absolute top-1/2 -right-3 -translate-y-1/2 translate-x-full z-50"
            />
          </span>
        </button>
      </div>
    </div>
  </div>
  <BotCreatePriceChangeOverlay v-if="!basics.miningSettingsIsOpen" />
</template>

<script setup lang="ts">
import FormattedMoney from '../../components/FormattedMoney.vue';
import * as Vue from 'vue';
import Returns from '../../components/Returns.vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import basicEmitter from '../../emitters/basicEmitter.ts';
import { getConfig } from '../../stores/config.ts';
import { useWallets } from '../../stores/wallets.ts';
import { getCurrency } from '../../stores/currency.ts';
import Checkbox from '../../components/Checkbox.vue';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { ArrowLeftIcon } from '@heroicons/vue/24/outline';
import { getBiddingCalculator } from '../../stores/mainchain.ts';
import BotReturns from '../../overlays/bot/BotReturns.vue';
import BotCapital from '../../overlays/bot/BotCapital.vue';
import { OperationalStepId, useCertificationController } from '../../stores/certificationController.ts';
import BotCreatePriceChangeOverlay from '../../overlays/BotCreatePriceChangeOverlay.vue';
import { UnitOfMeasurement } from '../../lib/Currency.ts';
import { MiningSetupStatus, TopTab } from '../../interfaces/IConfig.ts';
import ArrowCalloutButton from '../../components/ArrowCalloutButton.vue';
import { useBasics } from '../../stores/basics.ts';
import { getMiningFundingState } from './miningFunding.ts';
import { NetworkConfig } from '@argonprotocol/apps-core';

dayjs.extend(utc);

const config = getConfig();
const basics = useBasics();
const wallets = useWallets();
const currency = getCurrency();
const controller = useCertificationController();
const calculator = getBiddingCalculator();

const { microgonToArgonNm, micronotToArgonotNm } = createNumeralHelpers(currency);

const botCreateOverlayReferenceElement = Vue.ref<HTMLElement | null>(null);
const alignOffsetForBotReturns = Vue.ref(0);
const alignOffsetForBotCapital = Vue.ref(0);

const capitalCommitment = Vue.ref(0n);
const isLaunchingMiningBot = Vue.ref(false);
const averageAPY = Vue.ref(0);
const calculatorLoadError = Vue.ref(false);

const serverConnectIsChecked = Vue.computed(() => {
  return wallets.isLoaded && config.isServerAdded;
});

const currentStep = Vue.computed(() => {
  if (controller.activeGuideId !== OperationalStepId.FirstMiningSeat) {
    return null;
  } else if (!serverConnectIsChecked.value) {
    return 'ServerConnect';
  } else if (!config.hasSavedBiddingRules) {
    return 'BiddingRules';
  } else if (!walletIsFullyFunded.value) {
    return 'FundWallet';
  } else {
    return 'ClickButton';
  }
});

const availableMicrogons = Vue.computed(() => {
  return wallets.defaultArgonSpendableMicrogons + wallets.miningBotWallet.availableMicrogons;
});

const reservedMicronots = Vue.computed(() => {
  return wallets.defaultArgonWallet.reservedMicronots + wallets.miningBotWallet.reservedMicronots;
});

const availableMicronots = Vue.computed(() => {
  return wallets.defaultArgonWallet.availableMicronots + wallets.miningBotWallet.availableMicronots;
});

const miningMicronotsOnHand = Vue.computed(() => {
  return availableMicronots.value + reservedMicronots.value;
});

const fundingState = Vue.computed(() => {
  return getMiningFundingState({
    hasSavedBiddingRules: config.hasSavedBiddingRules,
    miningSetupStatus: config.miningSetupStatus,
    miningMicrogonsOnHand: wallets.totalMiningMicrogons,
    miningMicronotsOnHand: miningMicronotsOnHand.value,
    initialMicrogonRequirement: config.biddingRules.initialMicrogonRequirement,
    initialMicronotRequirement: config.biddingRules.initialMicronotRequirement,
  });
});

const walletIsPartiallyFunded = Vue.computed(() => {
  if (!config.hasSavedBiddingRules) {
    return false;
  }
  return wallets.totalMiningMicrogons > 0n || availableMicronots.value > 0n;
});

const minimumMicrogonsNeeded = Vue.computed(() => {
  return fundingState.value.requiredMicrogons;
});

const additionalMicrogonsNeeded = Vue.computed(() => {
  return fundingState.value.additionalMicrogonsNeeded;
});

const additionalMicronotsNeeded = Vue.computed(() => {
  return fundingState.value.additionalMicronotsNeeded;
});

const walletIsFullyFunded = Vue.computed(() => {
  return fundingState.value.isFullyFunded;
});

const canLaunchMiningBot = Vue.computed(() => {
  return (
    walletIsFullyFunded.value &&
    config.isServerAdded &&
    config.isServerInstalled &&
    !basics.overlayIsOpen &&
    !basics.miningSettingsIsOpen
  );
});

function calculateAlignOffset(event: MouseEvent, parentElement: HTMLElement | null, align: 'start' | 'end') {
  const element = event.target as HTMLElement;
  if (!element || !parentElement) {
    return 0;
  }

  const elementRect = element.getBoundingClientRect();
  const parentRect = parentElement.getBoundingClientRect();

  // Calculate the difference between the right edge of element and the right edge of botCreateOverlayReferenceElement
  const elementRightEdge = elementRect.left + (align === 'start' ? 0 : elementRect.width);
  const parentRightEdge = parentRect.left + (align === 'start' ? 0 : parentRect.width);
  const offset = elementRightEdge - parentRightEdge;

  return align === 'start' ? -offset : offset;
}

function openBotSettingsOverlay() {
  basicEmitter.emit('openBotEditOverlay');
}

function openFundMiningAccountOverlay() {
  basicEmitter.emit('openMiningCapitalOverlay');
}

function openServerConnectPanel() {
  if (config.isServerAdded) {
    basicEmitter.emit('openServerOverlay');
  } else {
    basicEmitter.emit('openServerConnectPanel');
  }
}

function goBack() {
  config.miningSetupStatus = MiningSetupStatus.None;
  if (controller.backButtonTriggersHome) {
    controller.setTab(TopTab.Home);
  }
}

async function launchMiningBot() {
  if (isLaunchingMiningBot.value || !canLaunchMiningBot.value) return;

  isLaunchingMiningBot.value = true;

  const biddingRules = config.biddingRules;
  const micronotsAsMicrogons = currency.convertMicronotTo(availableMicronots.value, UnitOfMeasurement.Microgon);

  biddingRules.initialCapitalCommitment = availableMicrogons.value + micronotsAsMicrogons;

  try {
    config.biddingRules = biddingRules;
    config.miningSetupStatus = MiningSetupStatus.Installing;
    await config.save();
  } catch (error) {
    if (config.miningSetupStatus === MiningSetupStatus.Installing) {
      config.miningSetupStatus = MiningSetupStatus.Checklist;
      await config.save().catch(saveError => {
        console.error('[SetupChecklist] Failed to restore mining checklist after launch error', saveError);
      });
    }
    throw error;
  } finally {
    isLaunchingMiningBot.value = false;
  }
}

async function updateAPYs() {
  if (calculatorLoadError.value) return;

  calculator.updateBiddingRules(config.biddingRules);
  calculator.calculateBidAmounts();
  averageAPY.value = calculator.maximumBidAPY;

  const projections = calculator.runProjections(config.biddingRules);
  capitalCommitment.value = config.biddingRules.initialCapitalCommitment || projections.capitalCommitment;
}

Vue.watch(config.biddingRules, () => updateAPYs(), { deep: true });

Vue.onMounted(() => {
  void calculator
    .load()
    .then(updateAPYs)
    .catch(error => {
      calculatorLoadError.value = true;
      console.error('[SetupChecklist] Failed to load bidding estimates', error);
    });
});
</script>

<style scoped>
@reference "../../main.css";

section:hover {
  background: linear-gradient(to right, transparent 0%, #f7edf8 10%, #f7edf8 90%, transparent 100%);
}

section p {
  @apply mt-1 ml-0.5 opacity-60;
}

.installing-badge {
  animation: installing-fade 1.2s ease-in-out infinite alternate;
}

@keyframes installing-fade {
  from {
    opacity: 0.3;
  }
  to {
    opacity: 1;
  }
}
</style>
