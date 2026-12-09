<template>
  <OverlayBase
    :isOpen="isOpen"
    :disallowClose="isSavingFees || isSavingSetup"
    :showGoBack="
      !!returnTo &&
      !isSavingFees &&
      !isSavingSetup &&
      (!flexibleAssetProgressActive || isFlexibleAssetProgressComplete || !!flexibleAssetError)
    "
    title="Configure Vault Settings"
    class="bg-argon-menu-bg w-240"
    @close="closeOverlay"
    @goBack="goBack"
  >
    <div v-if="vault || isSetup" class="px-10 py-5">
      <section aria-label="Bitcoin locking fees">
        <h3 class="text-lg font-bold text-slate-800">Bitcoin Locking Fees</h3>
        <p class="mt-3 text-sm leading-6 text-slate-500">
          Paid to your vault when someone locks Bitcoin. Includes a flat ARGN fee and an annual percentage fee for the
          duration of the lock.
        </p>
        <div class="mt-4 grid grid-cols-2 gap-6">
          <div>
            <div class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <div id="vault-flat-fee-label" class="text-sm font-semibold text-slate-800">Flat Fee</div>
              <div class="flex items-baseline gap-2 text-sm">
                <button
                  type="button"
                  :disabled="feeInputsDisabled"
                  class="text-argon-600 cursor-pointer disabled:cursor-default disabled:opacity-40"
                  @click="config.vaultSetup.btcFlatFee = minimumFlatFeeMicrogons"
                >
                  Minimum (₳{{ microgonToArgonNm(minimumFlatFeeMicrogons).format('0,0.00') }})
                </button>
                <span class="text-gray-300">|</span>
                <button
                  type="button"
                  :disabled="feeInputsDisabled"
                  class="text-argon-600 cursor-pointer disabled:cursor-default disabled:opacity-40"
                  @click="config.vaultSetup.btcFlatFee = suggestedFees.btcFlatFee"
                >
                  Suggested (₳{{ microgonToArgonNm(suggestedFees.btcFlatFee).format('0,0.00') }})
                </button>
              </div>
            </div>
            <InputMoney
              v-model="config.vaultSetup.btcFlatFee"
              :disabled="feeInputsDisabled"
              :min="minimumFlatFeeMicrogons"
              :hideArrows="true"
              symbol="₳"
              aria-labelledby="vault-flat-fee-label"
              data-testid="VaultSettingsPanel.flatFee"
              class="w-full"
            />
            <SliderRoot
              v-model="flatFeeSlider"
              :min="1"
              :max="10"
              :step="0.01"
              :disabled="feeInputsDisabled"
              class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
            >
              <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
                <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
              </SliderTrack>
              <SliderThumb
                aria-label="Flat fee"
                class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
              />
            </SliderRoot>
          </div>
          <div>
            <div class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <div id="vault-percent-fee-label" class="text-sm font-semibold text-slate-800">Percentage Fee</div>
              <div class="flex items-baseline gap-2 text-sm">
                <button
                  type="button"
                  :disabled="feeInputsDisabled"
                  class="text-argon-600 cursor-pointer disabled:cursor-default disabled:opacity-40"
                  @click="config.vaultSetup.btcPctFee = 0"
                >
                  Minimum (0%)
                </button>
                <span class="text-gray-300">|</span>
                <button
                  type="button"
                  :disabled="feeInputsDisabled"
                  class="text-argon-600 cursor-pointer disabled:cursor-default disabled:opacity-40"
                  @click="config.vaultSetup.btcPctFee = suggestedFees.btcPctFee"
                >
                  Suggested ({{ numeral(suggestedFees.btcPctFee).format('0.[0]') }}%)
                </button>
              </div>
            </div>
            <InputNumber
              v-model="config.vaultSetup.btcPctFee"
              :disabled="feeInputsDisabled"
              :min="0"
              :dragBy="1"
              :dragByMin="0.1"
              :maxDecimals="1"
              :hideArrows="true"
              format="percent"
              aria-labelledby="vault-percent-fee-label"
              data-testid="VaultSettingsPanel.percentFee"
              class="w-full"
            />
            <SliderRoot
              v-model="percentFeeSlider"
              :min="0"
              :max="10"
              :step="0.1"
              :disabled="feeInputsDisabled"
              class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
            >
              <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
                <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
              </SliderTrack>
              <SliderThumb
                aria-label="Percentage fee"
                class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
              />
            </SliderRoot>
          </div>
        </div>
        <ProgressBar v-if="isSavingFees" :progress="feeProgressPct" class="mt-4" />
        <p v-if="feeSaveError" role="alert" class="mt-3 text-sm text-red-700">{{ feeSaveError }}</p>
        <div v-if="vault" class="mt-5 flex justify-end">
          <button
            type="button"
            :disabled="isSavingFees || !!pendingTransaction || flexibleAssetProgressActive"
            class="bg-argon-button hover:bg-argon-button-hover rounded-md px-5 py-2 text-sm font-semibold text-white disabled:cursor-default disabled:opacity-40"
            @click="saveFees"
          >
            {{ isSavingFees ? 'Saving…' : 'Save Fees' }}
          </button>
        </div>
      </section>
      <section v-if="vault" ref="flexibleAssetsSection" class="mt-6 space-y-5 border-t border-slate-200 pt-5">
        <h3 class="text-lg font-bold text-slate-800">Flexible Assets</h3>
        <p class="text-sm leading-6 text-slate-500">
          Make your Bitcoin and bonds flexible so new vault members can use the capacity they occupy instead of waiting
          for you to add more securitization. Member assets take priority when they arrive; your assets remain yours and
          can use the capacity again when it becomes available.
        </p>

        <div v-if="flexibleAssetProgressActive" class="border-y border-slate-200 py-8">
          <div class="text-center text-lg font-semibold text-slate-800">
            {{ flexibleAssetProgressTitle }}
          </div>
          <p class="mx-auto mt-3 max-w-xl text-center text-sm leading-6 text-slate-500">
            Updating {{ activeChangeCount }} flexible {{ activeChangeCount === 1 ? 'asset' : 'assets' }}. You can close
            this overlay without disrupting the transaction.
          </p>

          <div class="text-argon-700 mt-8 text-center text-4xl font-bold">
            {{ numeral(flexibleAssetProgressPct).format('0.00') }}%
          </div>

          <ProgressBar
            :progress="flexibleAssetProgressPct"
            :hasError="!!flexibleAssetError"
            :showLabel="false"
            class="mt-4 h-4"
          />

          <div class="mt-4 text-center text-sm text-slate-500">
            {{ flexibleAssetProgressLabel }}
          </div>

          <div v-if="flexibleAssetError" class="mt-5 border-l-2 border-red-300 pl-3 text-sm text-red-700">
            {{ flexibleAssetError }}
          </div>

          <div v-if="isFlexibleAssetProgressComplete || flexibleAssetError" class="mt-7 flex justify-end">
            <button
              type="button"
              class="bg-argon-button hover:bg-argon-button-hover rounded-lg px-5 py-2.5 text-sm font-semibold text-white"
              @click="handleFlexibleAssetProgressAction"
            >
              {{ canRetryFlexibleAssetRefresh ? 'Retry Refresh' : 'Back to Assets' }}
            </button>
          </div>
        </div>

        <div
          v-else-if="isLoadingFlexibleAssets"
          class="border-y border-slate-200 py-10 text-center text-sm text-slate-500"
        >
          Loading eligible assets…
        </div>

        <div
          v-else-if="flexibleAssetsLoadError"
          role="alert"
          class="border-l-2 border-red-300 pl-3 text-sm text-red-700"
        >
          {{ flexibleAssetsLoadError }} Close and reopen settings to try again.
        </div>

        <form v-else id="vault-flexible-assets-form" @submit.prevent="submitFlexibleAssets">
          <section>
            <div class="mb-2 text-sm font-semibold text-slate-800">Bitcoin</div>
            <div v-if="eligibleLocks.length" class="border-y border-slate-200">
              <label
                v-for="(lock, index) in eligibleLocks"
                :key="lock.lockId"
                class="flex cursor-pointer items-center gap-4 border-b border-slate-100 px-2 py-3 last:border-0"
              >
                <input v-model="bitcoinSelectionByLockId[lock.lockId]" type="checkbox" class="sr-only" />
                <Checkbox :isChecked="bitcoinSelectionByLockId[lock.lockId]" :size="4" />
                <span class="grow">
                  <span class="block text-sm font-semibold text-slate-800">Bitcoin lock #{{ index + 1 }}</span>
                  <span class="mt-0.5 block text-xs text-slate-400">
                    {{ satToBtcNm(lock.securitizedSatoshis).format('0,0.[00000000]') }} BTC
                    <span
                      v-if="lock.isFlexible && flexibleBitcoinDisplacementPercent !== undefined"
                      class="text-slate-500"
                    >
                      · {{ numeral(flexibleBitcoinDisplacementPercent).format('0,0.[0]') }}% displaced
                    </span>
                  </span>
                </span>
                <span class="font-mono text-sm font-semibold text-slate-800">
                  {{ currency.symbol }}{{ microgonToMoneyNm(lock.securitizationCoverageMicrogons).format('0,0.00') }}
                </span>
              </label>
            </div>
            <div v-else class="border-y border-dashed border-slate-300 py-5 text-center text-sm text-slate-500">
              No eligible Bitcoin locks.
            </div>
          </section>

          <section class="mt-6">
            <div class="mb-2 text-sm font-semibold text-slate-800">Treasury Bonds</div>
            <div v-if="eligibleBondLots.length" class="border-y border-slate-200">
              <label
                v-for="(lot, index) in eligibleBondLots"
                :key="lot.id"
                class="flex cursor-pointer items-center gap-4 border-b border-slate-100 px-2 py-3 last:border-0"
              >
                <input v-model="bondSelectionById[lot.id]" type="checkbox" class="sr-only" />
                <Checkbox :isChecked="bondSelectionById[lot.id]" :size="4" />
                <span class="grow">
                  <span class="block text-sm font-semibold text-slate-800">Bond lot #{{ index + 1 }}</span>
                  <span class="mt-0.5 block text-xs text-slate-400">
                    {{ lot.bonds.toLocaleString() }} bonds
                    <span v-if="lot.isFlexible && flexibleBondDisplacementPercent !== undefined" class="text-slate-500">
                      · {{ numeral(flexibleBondDisplacementPercent).format('0,0.[0]') }}% displaced
                    </span>
                  </span>
                </span>
                <span class="font-mono text-sm font-semibold text-slate-800">
                  {{ currency.symbol }}{{ microgonToMoneyNm(lot.bondMicrogons).format('0,0.00') }}
                </span>
              </label>
            </div>
            <div v-else class="border-y border-dashed border-slate-300 py-5 text-center text-sm text-slate-500">
              No eligible Treasury Bond lots.
            </div>
          </section>
        </form>
      </section>
      <p v-if="setupSaveError" role="alert" class="mt-5 text-sm text-red-700">{{ setupSaveError }}</p>
      <div v-if="isSetup" class="mt-5 flex justify-end gap-3 border-t border-slate-200 pt-4">
        <button
          type="button"
          :disabled="isSavingSetup"
          class="cursor-pointer rounded-md border border-slate-300 px-10 py-2 text-slate-600 hover:bg-slate-50"
          @click="closeOverlay"
        >
          Cancel
        </button>
        <button
          type="button"
          :disabled="isSavingSetup"
          class="bg-argon-button enabled:hover:bg-argon-button-hover cursor-pointer rounded-md px-10 py-2 font-semibold text-white disabled:opacity-40"
          @click="confirmSettings"
        >
          {{ isSavingSetup ? 'Saving…' : 'Confirm Settings' }}
        </button>
      </div>
      <div v-else class="mt-5 flex justify-end gap-3 border-t border-slate-200 pt-4">
        <button
          type="button"
          :disabled="isSavingFees"
          class="cursor-pointer rounded-md border border-slate-300 px-10 py-2 text-slate-600 hover:bg-slate-50"
          @click="closeOverlay"
        >
          Close
        </button>
        <button
          v-if="!flexibleAssetProgressActive && !isLoadingFlexibleAssets && !flexibleAssetsLoadError"
          type="submit"
          form="vault-flexible-assets-form"
          :disabled="!changeCount || !!pendingTransaction || isSavingFees || !!feeTransaction"
          class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-10 py-2 font-semibold text-white disabled:cursor-default disabled:opacity-40"
        >
          Apply Changes
        </button>
      </div>
    </div>
    <div v-else-if="myVault.data.isLoaded" class="px-10 py-10 text-center text-slate-500">
      Create a vault to configure Bitcoin locking fees and manage flexible assets.
    </div>
    <div v-else class="px-10 py-10 text-center text-slate-500">Loading vault settings…</div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { bigNumberToBigInt, MICROGONS_PER_ARGON } from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui';

import OverlayBase from '../overlays/OverlayBase.vue';
import InputMoney from '../components/InputMoney.vue';
import InputNumber from '../components/InputNumber.vue';
import { getConfig } from '../stores/config.ts';
import { Config } from '../lib/Config.ts';
import ProgressBar from '../components/ProgressBar.vue';
import Checkbox from '../components/Checkbox.vue';
import basicEmitter from '../emitters/basicEmitter.ts';
import type { IVaultFlexibleAssetChanges, IVaultFlexibleAssetMetadata } from '../lib/MyVault.ts';
import type { TransactionInfo } from '../lib/TransactionInfo.ts';
import { getTransactionFailureMessage } from '../lib/TransactionInfo.ts';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import { getArgonBonds } from '../stores/argonBonds.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMyVault } from '../stores/vaults.ts';
import { getWalletKeys } from '../stores/wallets.ts';
import { VaultingSetupStatus } from '../interfaces/IConfig.ts';

const argonBonds = getArgonBonds();
const currency = getCurrency();
const config = getConfig();
const myVault = getMyVault();
const walletKeys = getWalletKeys();
const { microgonToArgonNm, microgonToMoneyNm, satToBtcNm } = createNumeralHelpers(currency);

const vault = Vue.computed(() => myVault.createdVault);
const isSetup = Vue.computed(
  () => myVault.data.isLoaded && !vault.value && config.vaultingSetupStatus === VaultingSetupStatus.Checklist,
);
const isSavingSetup = Vue.ref(false);
const setupSaveError = Vue.ref('');
let previousSetup = { ...config.vaultSetup };

const bitcoinTerms = Vue.computed(() => vault.value?.pendingTerms?.[1] ?? vault.value?.terms);
const minimumFlatFeeMicrogons = BigInt(MICROGONS_PER_ARGON);
const suggestedFees = Config.getDefault('vaultSetup') as Config['vaultSetup'];
const flatFeeSlider = Vue.computed<number[]>({
  get: () => [Math.max(1, Math.min(10, BigNumber(config.vaultSetup.btcFlatFee).div(MICROGONS_PER_ARGON).toNumber()))],
  set: ([value = 1]) => {
    config.vaultSetup.btcFlatFee = bigNumberToBigInt(BigNumber(value).times(MICROGONS_PER_ARGON));
  },
});
const percentFeeSlider = Vue.computed<number[]>({
  get: () => [Math.max(0, Math.min(10, config.vaultSetup.btcPctFee))],
  set: ([value = 0]) => {
    config.vaultSetup.btcPctFee = value;
  },
});

const pendingTransaction = Vue.computed(() => myVault.data.pendingAllocateTxInfo);
const isSavingFees = Vue.ref(false);
const feeSaveError = Vue.ref('');
const feeProgressPct = Vue.ref(0);
const feeTransaction = Vue.shallowRef<Awaited<ReturnType<typeof myVault.updateSettings>>>();
const feeInputsDisabled = Vue.computed(
  () =>
    isSavingSetup.value ||
    isSavingFees.value ||
    !!feeTransaction.value ||
    !!pendingTransaction.value ||
    flexibleAssetProgressActive.value,
);
const flexibleAssetsSection = Vue.ref<HTMLElement>();

const isOpen = Vue.ref(false);
Vue.watch([isOpen, () => vault.value?.vaultId], ([open]) => {
  if (!open) return;
  const terms = bitcoinTerms.value;
  if (terms) {
    config.vaultSetup.btcFlatFee = terms.bitcoinBaseFee;
    config.vaultSetup.btcPctFee = terms.bitcoinAnnualPercentRate.times(100).toNumber();
  }
  previousSetup = { ...config.vaultSetup };
});

const isLoadingFlexibleAssets = Vue.ref(false);
const flexibleAssetsLoadError = Vue.ref('');
const returnTo = Vue.ref<'memberInvite' | 'onboardingSettings'>();
const eligibleLocks = Vue.computed(() => myVault.data.flexibleAssets.locks);
const eligibleBondLots = Vue.computed(() => myVault.data.flexibleAssets.bondLots);
const flexibleBitcoinDisplacementPercent = Vue.computed(() =>
  myVault.createdVault?.flexibleSecuritizationDisplacementPercent(),
);
const flexibleBondDisplacementPercent = Vue.computed(() =>
  myVault.vaultId === undefined ? undefined : argonBonds.getFlexibleBondDisplacementPercent(myVault.vaultId),
);
const bitcoinSelectionByLockId = Vue.ref<Record<number, boolean>>({});
const bondSelectionById = Vue.ref<Record<number, boolean>>({});
const activeChangeCount = Vue.ref(0);
const flexibleAssetProgressActive = Vue.ref(false);
const flexibleAssetProgressPct = Vue.ref(0);
const flexibleAssetProgressLabel = Vue.ref('');
const flexibleAssetError = Vue.ref('');

let unsubscribeFlexibleAssetProgress: VoidFunction | undefined;
const flexibleAssetTransaction = Vue.shallowRef<TransactionInfo<IVaultFlexibleAssetMetadata>>();
const canRetryFlexibleAssetRefresh = Vue.computed(() => {
  const transaction = flexibleAssetTransaction.value;
  return (
    !!flexibleAssetError.value &&
    !!transaction?.hasFailedPostProcessing &&
    transaction.getStatus().isFinalized &&
    !getTransactionFailureMessage(transaction)
  );
});
let overlayRequestVersion = 0;

const bitcoinChanges = Vue.computed(() => {
  return eligibleLocks.value.flatMap(lock => {
    const isFlexible = bitcoinSelectionByLockId.value[lock.lockId];
    return isFlexible === lock.isFlexible ? [] : [{ lock, isFlexible }];
  });
});
const bondChanges = Vue.computed(() => {
  return eligibleBondLots.value.flatMap(lot => {
    const isFlexible = bondSelectionById.value[lot.id];
    return isFlexible === lot.isFlexible ? [] : [{ lot, isFlexible }];
  });
});
const changeCount = Vue.computed(() => bitcoinChanges.value.length + bondChanges.value.length);
const isFlexibleAssetProgressComplete = Vue.computed(() => {
  return flexibleAssetProgressPct.value >= 100 && !flexibleAssetError.value;
});
const flexibleAssetProgressTitle = Vue.computed(() => {
  if (flexibleAssetError.value) return 'Flexible asset update needs attention';
  if (isFlexibleAssetProgressComplete.value) return 'Flexible assets updated';
  return 'Updating flexible assets';
});

function closeOverlay() {
  if (isSavingFees.value || isSavingSetup.value) return;
  const transaction = feeTransaction.value;
  if (!transaction?.getStatus().isFinalized || getTransactionFailureMessage(transaction)) {
    const { btcFlatFee, btcPctFee } = previousSetup;
    Object.assign(config.vaultSetup, { btcFlatFee, btcPctFee });
  }
  overlayRequestVersion += 1;
  isLoadingFlexibleAssets.value = false;
  resetFlexibleAssetProgress();
  isOpen.value = false;
  returnTo.value = undefined;
}

async function confirmSettings() {
  if (!isSetup.value || isSavingSetup.value) return;

  isSavingSetup.value = true;
  setupSaveError.value = '';
  try {
    await config.saveVaultSetup();
    previousSetup = { ...config.vaultSetup };
    isSavingSetup.value = false;
    closeOverlay();
  } catch (error) {
    setupSaveError.value = error instanceof Error ? error.message : 'Unable to save vault settings.';
  } finally {
    isSavingSetup.value = false;
  }
}

async function saveFees() {
  if (!vault.value || isSavingFees.value || pendingTransaction.value || flexibleAssetProgressActive.value) return;

  isSavingFees.value = true;
  feeSaveError.value = '';
  let unsubscribe: VoidFunction | undefined;
  try {
    if (feeTransaction.value?.getStatus().isFinalized && !getTransactionFailureMessage(feeTransaction.value)) {
      await myVault.recordFinalizedVaultCapital(feeTransaction.value);
    } else {
      feeProgressPct.value = 0;
      feeTransaction.value = await myVault.updateSettings({
        terms: {
          bitcoinBaseFee: config.vaultSetup.btcFlatFee,
          bitcoinAnnualPercentRate: BigNumber(config.vaultSetup.btcPctFee).div(100),
        },
        txProgressCallback: progress => {
          feeProgressPct.value = progress;
        },
      });
      unsubscribe = feeTransaction.value?.subscribeToProgress(progress => {
        feeProgressPct.value = progress.progressPct;
      });
      await feeTransaction.value?.waitForPostProcessing;
    }
    await config.saveVaultSetup();
    previousSetup = { ...config.vaultSetup };
    feeTransaction.value = undefined;
  } catch (error) {
    feeSaveError.value = error instanceof Error ? error.message : 'Unable to save Bitcoin locking fees.';
  } finally {
    unsubscribe?.();
    isSavingFees.value = false;
  }
}

async function openOverlay(
  request?: {
    returnTo?: 'memberInvite' | 'onboardingSettings';
    flexibleAssetChanges?: IVaultFlexibleAssetChanges;
  } | void,
) {
  const requestVersion = ++overlayRequestVersion;
  previousSetup = { ...config.vaultSetup };
  feeTransaction.value = undefined;
  feeSaveError.value = '';
  setupSaveError.value = '';
  resetFlexibleAssetProgress();
  isLoadingFlexibleAssets.value = true;
  flexibleAssetsLoadError.value = '';
  returnTo.value = request?.returnTo;
  isOpen.value = true;
  try {
    if (!vault.value) return;
    await Vue.nextTick();
    if (request?.returnTo) flexibleAssetsSection.value?.scrollIntoView({ block: 'start' });
    const pending = myVault.flexibleAssets.getPendingUpdate();
    if (pending) {
      trackFlexibleAssetTransaction(pending, requestVersion);
      return;
    }

    await loadFlexibleAssets();
    if (requestVersion !== overlayRequestVersion || !isOpen.value) return;

    for (const change of request?.flexibleAssetChanges?.bitcoinChanges ?? []) {
      bitcoinSelectionByLockId.value[change.lock.lockId] = change.isFlexible;
    }
    for (const change of request?.flexibleAssetChanges?.bondChanges ?? []) {
      bondSelectionById.value[change.lot.id] = change.isFlexible;
    }
  } catch (error) {
    if (requestVersion !== overlayRequestVersion || !isOpen.value) return;
    flexibleAssetsLoadError.value = error instanceof Error ? error.message : 'Unable to load flexible assets.';
  } finally {
    if (requestVersion === overlayRequestVersion && isOpen.value) isLoadingFlexibleAssets.value = false;
  }
}

function goBack() {
  if (isSavingFees.value || isSavingSetup.value) return;
  const destination = returnTo.value;
  if (flexibleAssetProgressActive.value) {
    resetFlexibleAssetProgress();
  }

  if (destination === 'memberInvite') {
    const flexibleAssetChanges = {
      bitcoinChanges: bitcoinChanges.value,
      bondChanges: bondChanges.value,
    };
    closeOverlay();
    basicEmitter.emit('openMemberInviteOverlay', { preserveDraft: true, flexibleAssetChanges });
    return;
  }

  closeOverlay();
  if (destination === 'onboardingSettings') {
    basicEmitter.emit('openOperationalProfileOverlay', { screen: 'settings' });
  }
}

async function handleFlexibleAssetProgressAction() {
  const transaction = flexibleAssetTransaction.value;
  if (transaction && canRetryFlexibleAssetRefresh.value) {
    myVault.flexibleAssets.resume(transaction);
    trackFlexibleAssetTransaction(transaction);
    return;
  }
  resetFlexibleAssetProgress();
  await loadFlexibleAssets();
}

function resetFlexibleAssetSelections() {
  bitcoinSelectionByLockId.value = Object.fromEntries(eligibleLocks.value.map(lock => [lock.lockId, lock.isFlexible]));
  bondSelectionById.value = Object.fromEntries(eligibleBondLots.value.map(lot => [lot.id, lot.isFlexible]));
}

async function loadFlexibleAssets() {
  const requestVersion = overlayRequestVersion;
  if (!myVault.createdVault) return;
  isLoadingFlexibleAssets.value = true;
  flexibleAssetsLoadError.value = '';
  try {
    await myVault.refreshFlexibleAssets();
    if (requestVersion !== overlayRequestVersion || !isOpen.value) return;
    resetFlexibleAssetSelections();
  } catch (error) {
    if (requestVersion === overlayRequestVersion && isOpen.value)
      flexibleAssetsLoadError.value = error instanceof Error ? error.message : 'Unable to load flexible assets.';
  } finally {
    if (requestVersion === overlayRequestVersion && isOpen.value) isLoadingFlexibleAssets.value = false;
  }
}

async function submitFlexibleAssets() {
  if (
    !changeCount.value ||
    flexibleAssetProgressActive.value ||
    pendingTransaction.value ||
    isSavingFees.value ||
    feeTransaction.value
  )
    return;

  const requestVersion = overlayRequestVersion;
  activeChangeCount.value = changeCount.value;
  flexibleAssetProgressActive.value = true;
  flexibleAssetProgressPct.value = 0;
  flexibleAssetProgressLabel.value = 'Submitting transaction…';
  flexibleAssetError.value = '';

  try {
    trackFlexibleAssetTransaction(
      await myVault.setFlexibleAssets({
        bitcoinChanges: bitcoinChanges.value,
        bondChanges: bondChanges.value,
      }),
      requestVersion,
    );
  } catch (error) {
    if (requestVersion !== overlayRequestVersion || !isOpen.value) return;
    flexibleAssetError.value = error instanceof Error ? error.message : 'Transaction failed. Please try again.';
  }
}

function trackFlexibleAssetTransaction(
  info: TransactionInfo<IVaultFlexibleAssetMetadata>,
  requestVersion = overlayRequestVersion,
) {
  if (requestVersion !== overlayRequestVersion || !isOpen.value) return;

  activeChangeCount.value = info.tx.metadataJson.bitcoinChanges.length + info.tx.metadataJson.bondChanges.length;
  flexibleAssetProgressActive.value = true;
  flexibleAssetError.value = '';
  flexibleAssetTransaction.value = info;

  unsubscribeFlexibleAssetProgress?.();
  unsubscribeFlexibleAssetProgress = info.subscribeToProgress(async (progress, error) => {
    if (requestVersion !== overlayRequestVersion || !isOpen.value) return;

    flexibleAssetProgressPct.value = progress.progressPct;
    flexibleAssetProgressLabel.value = progress.progressMessage;

    if (error) {
      flexibleAssetError.value = error.message ?? 'Transaction failed.';
      return;
    }

    if (info.hasFailedPostProcessing) {
      flexibleAssetError.value = `Changes were confirmed on chain, but the latest asset state could not be loaded: ${info.postProcessingError?.message ?? 'Please retry refreshing.'}`;
      return;
    }
    if (progress.progressPct >= 100) resetFlexibleAssetSelections();
  });
}

function resetFlexibleAssetProgress() {
  unsubscribeFlexibleAssetProgress?.();
  unsubscribeFlexibleAssetProgress = undefined;
  flexibleAssetTransaction.value = undefined;
  activeChangeCount.value = 0;
  flexibleAssetProgressActive.value = false;
  flexibleAssetProgressPct.value = 0;
  flexibleAssetProgressLabel.value = '';
  flexibleAssetError.value = '';
}

basicEmitter.on('openVaultSettingsOverlay', openOverlay);
basicEmitter.on('openFlexibleAssetsOverlay', openOverlay);

Vue.onUnmounted(() => {
  basicEmitter.off('openVaultSettingsOverlay', openOverlay);
  basicEmitter.off('openFlexibleAssetsOverlay', openOverlay);
  unsubscribeFlexibleAssetProgress?.();
});
</script>
