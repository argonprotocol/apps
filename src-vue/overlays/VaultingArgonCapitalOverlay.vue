<template>
  <OverlayBase
    title="Adjust Vaulting Capital"
    :isOpen="isOpen"
    :disallowClose="isSubmitting"
    class="w-6/12 max-w-lg text-base"
    data-testid="VaultingArgonCapitalOverlay"
    @close="closeOverlay"
  >
    <div v-if="vault || isSetup" class="px-6 py-5 text-slate-700">
      <p class="mb-4">Argon securitization supports your vault’s Bitcoin locks and treasury bonds.</p>
      <p v-if="isSetup" class="mb-4 text-sm text-slate-500">
        Set the capital for your new vault. These amounts will be allocated when you launch it.
      </p>
      <template v-if="transaction">
        <p class="mb-3 text-center font-mono">
          <FormattedMoney
            symbol=""
            :microgons="transaction.tx.metadataJson.securitizationMicrogons ?? currentTarget"
            :fixedCurrency="UnitOfMeasurement.ARGN"
          />
          ARGN target
        </p>
        <VaultCapitalProgress
          :transaction="transaction"
          :progress="progress"
          :isSubmitting="isSubmitting"
          :isPending="!!pendingTransaction"
          aria-label="Argon securitization transaction in progress"
          @retry="retryChange"
        />
      </template>
      <template v-else>
        <p v-if="pendingTransaction" role="status" class="mb-4 text-sm text-slate-500">
          Another vault capital change is finishing. You can save after it completes.
        </p>
        <fieldset :disabled="isSubmitting || !!pendingTransaction">
          <div class="mb-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <label for="vault-argon-target" class="font-bold text-slate-500">Argon Securitization</label>
            <div class="flex items-baseline text-sm">
              <button type="button" class="text-argon-600 cursor-pointer" @click="selectTarget(minimumTarget)">
                Min
              </button>
              <span class="mx-2 text-gray-300">|</span>
              <button
                type="button"
                :disabled="suggestedTarget === undefined"
                class="text-argon-600 cursor-pointer disabled:opacity-40"
                @click="selectTarget(suggestedTarget ?? target)"
              >
                Suggested
              </button>
              <span class="mx-2 text-gray-300">|</span>
              <button
                type="button"
                :disabled="isSetup && walletMaximumTarget < minimumTarget"
                class="text-argon-600 cursor-pointer disabled:opacity-40"
                @click="selectWalletMaximum"
              >
                Wallet Max
              </button>
            </div>
          </div>
          <InputToken
            id="vault-argon-target"
            v-model="target"
            :min="minimumTarget"
            :max="isSetup ? undefined : bigIntMax(maximumTarget, suggestedTarget ?? 0n)"
            :minDecimals="0"
            :maxDecimals="6"
            suffix=" ARGN"
            :hideArrows="true"
            :disabled="isSubmitting || !!pendingTransaction"
            data-testid="VaultingArgonCapitalOverlay.target"
          />
          <SliderRoot
            v-model="slider"
            :min="0"
            :max="100"
            :step="0.01"
            :disabled="isSubmitting || !!pendingTransaction || maximumTarget === 0n"
            class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
          >
            <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
              <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
            </SliderTrack>
            <SliderThumb
              aria-label="Argon securitization target"
              class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
            />
          </SliderRoot>
          <div class="mt-1 flex justify-between text-sm text-slate-500">
            <span>
              <FormattedMoney symbol="" :microgons="minimumTarget" :fixedCurrency="UnitOfMeasurement.ARGN" />
              ARGN
            </span>
            <span>
              <FormattedMoney :microgons="maximumTarget" :fixedCurrency="UnitOfMeasurement.ARGN" />
              max
            </span>
          </div>
          <div
            v-if="vaultingBreakdown.bitcoinFundingShortfallMicrogons > 0n"
            class="mt-4 rounded border border-yellow-400/70 bg-yellow-100 px-3 py-3 text-sm text-yellow-900"
          >
            <p>
              Add
              <FormattedMoney :microgons="vaultingBreakdown.bitcoinFundingShortfallMicrogons" />
              to fully back your Bitcoin for rewards.
            </p>
            <button
              type="button"
              class="mt-1 cursor-pointer font-semibold underline"
              @click="target = currentTarget + vaultingBreakdown.bitcoinFundingShortfallMicrogons"
            >
              Full Securitization
            </button>
          </div>
        </fieldset>
        <fieldset v-if="isSetup" :disabled="isSubmitting" class="mt-4">
          <label for="vault-setup-argonot-target" class="mb-2 block font-bold text-slate-500">
            Argonot Securitization
          </label>
          <InputToken
            id="vault-setup-argonot-target"
            v-model="setupMicronots"
            :min="0n"
            :maxDecimals="6"
            suffix=" ARGNOT"
            :hideArrows="true"
            data-testid="VaultingArgonCapitalOverlay.setupArgonots"
          />
          <p class="mt-3 text-sm text-slate-500">
            Setup fee reserve:
            <FormattedMoney
              :decimals="6"
              trimDecimals
              symbol=""
              :microgons="setupFunding.feeBudgetMicrogons"
              :fixedCurrency="UnitOfMeasurement.ARGN"
            />
            ARGN
          </p>
        </fieldset>
        <WalletFundingCallout
          v-if="walletShortfall > 0n || (isSetup && argonotShortfall > 0n)"
          :showArrow="false"
          class="mt-4"
          data-testid="VaultingArgonCapitalOverlay.funding"
          @open-wallet="openWallet"
        >
          <span>
            Add
            <template v-if="walletShortfall > 0n">
              <FormattedMoney
                :decimals="6"
                trimDecimals
                symbol=""
                :microgons="walletShortfall"
                :fixedCurrency="UnitOfMeasurement.ARGN"
              />
              ARGN
            </template>
            <template v-if="isSetup && argonotShortfall > 0n">
              <span v-if="walletShortfall > 0n">and&nbsp;</span>
              <FormattedMoney
                :decimals="6"
                trimDecimals
                :micronots="argonotShortfall"
                :fixedCurrency="UnitOfMeasurement.ARGNOT"
              />
              ARGNOT
            </template>
            <template v-if="isSetup">to your wallet to fund your vault setup.</template>
            <template v-else>to your wallet for this change and its transaction fees.</template>
          </span>
        </WalletFundingCallout>
        <p v-if="draftError" role="alert" class="mt-3 text-sm text-red-700">
          {{ draftError }}
          <button
            type="button"
            :disabled="isSubmitting || isCheckingFee"
            class="cursor-pointer underline"
            @click="isSetup ? submitChange() : updateFee()"
          >
            Retry
          </button>
        </p>
        <div v-if="vault" class="mt-4 border-t border-slate-200 pt-3 text-sm">
          <p v-if="added > 0n">
            Adding
            <FormattedMoney symbol="" :microgons="added" :fixedCurrency="UnitOfMeasurement.ARGN" />
            ARGN
          </p>
          <p v-else-if="withdrawn > 0n">
            Requesting withdrawal of
            <FormattedMoney symbol="" :microgons="withdrawn" :fixedCurrency="UnitOfMeasurement.ARGN" />
            ARGN
          </p>
          <div class="mt-2 flex justify-between text-slate-500">
            <span>Bitcoin capacity after change</span>
            <span>
              {{
                numeral(
                  currency.convertMicrogonTo(vault.bitcoinCapacityMicrogons(target), UnitOfMeasurement.BTC),
                ).format('0,0.[0000]')
              }}
              BTC
            </span>
          </div>
          <div class="mt-2 flex justify-between text-slate-500">
            <span>Transaction fee</span>
            <span v-if="isCheckingFee">Estimating…</span>
            <span v-else>
              <FormattedMoney
                symbol=""
                :microgons="txFee"
                :fixedCurrency="UnitOfMeasurement.ARGN"
                :decimals="6"
                :trimDecimals="true"
              />
              ARGN
            </span>
          </div>
          <template v-if="withdrawn > 0n">
            <p class="mt-3">
              Returned immediately:
              <FormattedMoney symbol="" :microgons="immediateReturn" :fixedCurrency="UnitOfMeasurement.ARGN" />
              ARGN
            </p>
            <p
              v-if="
                vault.operationalMinimumReleaseTick != null &&
                currentTick < vault.operationalMinimumReleaseTick &&
                target < vault.operationalMinimumMicrogons
              "
              class="mt-2 text-slate-500"
            >
              Certification minimum remains held until
              {{
                new Date(vault.operationalMinimumReleaseTick * vault.tickDuration).toLocaleDateString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                })
              }}.
            </p>
          </template>
          <VaultExitSchedule
            v-if="target !== currentTarget"
            asset="ARGN"
            :withdrawals="proposedWithdrawals"
            :isPreview="true"
            aria-label="Argon exit schedule after change"
          />
          <p v-if="withdrawalCancellation > 0n" class="mt-3 text-slate-500">
            Cancels
            <FormattedMoney symbol="" :microgons="withdrawalCancellation" :fixedCurrency="UnitOfMeasurement.ARGN" />
            ARGN of pending withdrawals.
          </p>
        </div>
      </template>
      <VaultExitSchedule v-if="vault" asset="ARGN" :withdrawals="pendingWithdrawals" aria-label="Argon exit schedule" />
      <footer class="mt-4 flex justify-end gap-2 border-t border-slate-300 pt-3">
        <button
          type="button"
          :disabled="isSubmitting"
          class="cursor-pointer rounded-md border border-slate-300 px-4 py-1 font-bold text-slate-600 hover:bg-slate-50"
          @click="closeOverlay"
        >
          {{ transaction ? 'Close' : 'Cancel' }}
        </button>
        <button
          v-if="!transaction"
          type="button"
          :disabled="!canSubmit"
          class="bg-argon-button hover:bg-argon-button-hover cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:opacity-40"
          @click="submitChange"
        >
          <template v-if="isSubmitting">{{ isSetup ? 'Saving…' : 'Submitting…' }}</template>
          <template v-else>Save Changes</template>
        </button>
      </footer>
    </div>
    <div v-else class="px-6 py-5 text-slate-500">Loading vault capital…</div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import * as Vue from 'vue';
import { bigIntMax, bigIntMin, UnitOfMeasurement } from '@argonprotocol/apps-core';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui';
import OverlayBase from './OverlayBase.vue';
import VaultCapitalProgress from './VaultCapitalProgress.vue';
import VaultExitSchedule from './VaultExitSchedule.vue';
import InputToken from '../components/InputToken.vue';
import WalletFundingCallout from '../components/WalletFundingCallout.vue';
import numeral from '../lib/numeral.ts';
import { getBitcoinLocks } from '../stores/bitcoin.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMiningFrames } from '../stores/mainchain.ts';
import { useVaultingAssetBreakdown } from '../stores/vaultingAssetBreakdown.ts';
import { useVaultCapitalChange } from './helpers/useVaultCapitalChange.ts';

const {
  vault,
  isSetup,
  setupMicronots,
  setupFunding,
  isOpen,
  target,
  selectTarget,
  selectWalletMaximum,
  currentTarget,
  held,
  minimumTarget,
  maximumTarget,
  walletMaximumTarget,
  slider,
  added,
  withdrawn,
  walletShortfall,
  argonotShortfall,
  withdrawalCancellation,
  txFee,
  isCheckingFee,
  isSubmitting,
  draftError,
  pendingTransaction,
  transaction,
  progress,
  canSubmit,
  closeOverlay,
  updateFee,
  submitChange,
  retryChange,
  openWallet,
} = useVaultCapitalChange('ARGN');

const currency = getCurrency();

const bitcoinLocks = getBitcoinLocks();
const vaultingBreakdown = useVaultingAssetBreakdown();

const suggestedTarget = Vue.computed(() => {
  const suggested = isSetup.value ? minimumTarget.value : vaultingBreakdown.suggestedSecuritizationMicrogons;
  if (suggested === undefined) return;
  return bigIntMax(suggested, held.value, currentTarget.value, minimumTarget.value, target.value);
});

const miningFrames = getMiningFrames();
const currentTick = Vue.ref(miningFrames.currentTick);
const tickSubscription = miningFrames.onTick(tick => {
  currentTick.value = tick;
});
Vue.onBeforeUnmount(() => tickSubscription.unsubscribe());

const pendingWithdrawals = Vue.computed(
  () =>
    vault.value?.previewArgonWithdrawals(
      currentTarget.value,
      bitcoinLocks.data.oracleBitcoinBlockHeight,
      currentTick.value,
    ) ?? new Map<number, bigint>(),
);
const proposedWithdrawals = Vue.computed(
  () =>
    vault.value?.previewArgonWithdrawals(target.value, bitcoinLocks.data.oracleBitcoinBlockHeight, currentTick.value) ??
    new Map<number, bigint>(),
);
const immediateReturn = Vue.computed(() =>
  bigIntMin(withdrawn.value, vault.value?.availableArgonWithdrawal(currentTick.value) ?? 0n),
);
</script>
