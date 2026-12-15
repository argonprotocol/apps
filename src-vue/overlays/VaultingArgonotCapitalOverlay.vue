<template>
  <OverlayBase
    title="Adjust Argonot Capital"
    :isOpen="isOpen"
    :disallowClose="isSubmitting"
    class="w-6/12 max-w-lg text-base"
    data-testid="VaultingArgonotCapitalOverlay"
    @close="closeOverlay"
  >
    <div v-if="vault" class="px-6 py-5 text-slate-700">
      <p class="mb-4">Choose how much ARGNOT to hold as securitization for your vault.</p>
      <template v-if="transaction">
        <p class="mb-3 text-center font-mono">
          <FormattedMoney
            :micronots="transaction.tx.metadataJson.committedMicronots ?? currentTarget"
            :fixedCurrency="UnitOfMeasurement.ARGNOT"
          />
          ARGNOT target
        </p>
        <VaultCapitalProgress
          :transaction="transaction"
          :progress="progress"
          :isSubmitting="isSubmitting"
          :isPending="!!pendingTransaction"
          aria-label="Argonot securitization transaction in progress"
          @retry="retryChange"
        />
      </template>
      <template v-else>
        <p v-if="pendingTransaction" role="status" class="mb-4 text-sm text-slate-500">
          Another vault capital change is finishing. You can save after it completes.
        </p>
        <fieldset :disabled="isSubmitting || !!pendingTransaction">
          <div class="mb-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <label for="vault-argonot-target" class="font-bold text-slate-500">Argonot Securitization</label>
            <div class="flex items-baseline text-sm">
              <template v-if="argonotRewardsEnabled && rewardBacking">
                <button
                  type="button"
                  class="text-argon-600 cursor-pointer"
                  @click="target = bigIntMax(minimumTarget, rewardBacking.totalMicronots)"
                >
                  Suggested
                </button>
                <span class="mx-2 text-gray-300">|</span>
              </template>
              <button type="button" class="text-argon-600 cursor-pointer" @click="selectWalletMaximum">
                Wallet Max
              </button>
            </div>
          </div>
          <InputToken
            id="vault-argonot-target"
            v-model="target"
            :min="minimumTarget"
            :max="maximumTarget"
            :minDecimals="0"
            :maxDecimals="6"
            suffix=" ARGNOT"
            :hideArrows="true"
            :disabled="isSubmitting || !!pendingTransaction"
            data-testid="VaultingArgonotCapitalOverlay.target"
          />
          <SliderRoot
            v-model="slider"
            :min="0"
            :max="100"
            :step="0.01"
            :disabled="isSubmitting || !!pendingTransaction || maximumTarget === minimumTarget"
            class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
          >
            <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
              <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
            </SliderTrack>
            <SliderThumb
              aria-label="Argonot securitization target"
              class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
            />
          </SliderRoot>
          <div class="mt-1 flex justify-between text-sm text-slate-500">
            <span>
              <FormattedMoney :micronots="minimumTarget" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
              min
            </span>
            <span>
              <FormattedMoney :micronots="maximumTarget" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
              max
            </span>
          </div>
          <p v-if="!argonotRewardsEnabled" class="mt-4 text-sm text-slate-500">
            Argonot securitization currently has no impact on vault rewards.
          </p>
          <p v-else-if="!rewardBacking" class="mt-4 text-sm text-slate-500">Maximum rewards guidance is unavailable.</p>
        </fieldset>
        <WalletFundingCallout
          v-if="walletShortfall > 0n || argonotShortfall > 0n"
          :showArrow="false"
          class="mt-4"
          @open-wallet="openWallet"
        >
          <span v-if="argonotShortfall > 0n">
            Add
            <FormattedMoney
              :decimals="6"
              trimDecimals
              :micronots="argonotShortfall"
              :fixedCurrency="UnitOfMeasurement.ARGNOT"
            />
            ARGNOT to your wallet.
          </span>
          <span v-if="walletShortfall > 0n">
            Add
            <FormattedMoney
              symbol=""
              :microgons="walletShortfall"
              :fixedCurrency="UnitOfMeasurement.ARGN"
              :decimals="6"
              :trimDecimals="true"
            />
            ARGN for the transaction fee.
          </span>
        </WalletFundingCallout>
        <p v-if="draftError" role="alert" class="mt-3 text-sm text-red-700">
          {{ draftError }}
          <button
            type="button"
            :disabled="isSubmitting || isCheckingFee"
            class="cursor-pointer underline"
            @click="updateFee"
          >
            Retry
          </button>
        </p>
        <div class="mt-4 border-t border-slate-200 pt-3 text-sm">
          <p v-if="added > 0n">
            Adding
            <FormattedMoney :micronots="added" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
            ARGNOT
          </p>
          <p v-else-if="withdrawn > 0n">
            Requesting withdrawal of
            <FormattedMoney :micronots="withdrawn" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
            ARGNOT
          </p>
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
          <p v-if="withdrawn > 0n" class="mt-3">
            Returned immediately:
            <FormattedMoney :micronots="immediateReturn" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
            ARGNOT
          </p>
          <VaultExitSchedule
            v-if="target !== currentTarget"
            asset="ARGNOT"
            :withdrawals="proposedWithdrawals"
            :isPreview="true"
            aria-label="Argonot exit schedule after change"
          />
          <p v-if="withdrawalCancellation > 0n" class="mt-3 text-slate-500">
            Cancels
            <FormattedMoney :micronots="withdrawalCancellation" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
            ARGNOT of pending withdrawals.
          </p>
        </div>
      </template>
      <VaultExitSchedule asset="ARGNOT" :withdrawals="pendingWithdrawals" aria-label="Argonot exit schedule" />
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
          {{ isSubmitting ? 'Submitting…' : 'Save Changes' }}
        </button>
      </footer>
    </div>
    <div v-else class="px-6 py-5 text-slate-500">Loading vault capital…</div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { bigIntMax, bigIntMin } from '@argonprotocol/apps-core';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui';
import OverlayBase from './OverlayBase.vue';
import VaultCapitalProgress from './VaultCapitalProgress.vue';
import VaultExitSchedule from './VaultExitSchedule.vue';
import InputToken from '../components/InputToken.vue';
import WalletFundingCallout from '../components/WalletFundingCallout.vue';

import { getBitcoinLocks } from '../stores/bitcoin.ts';

import { getVaults } from '../stores/vaults.ts';
import { useVaultCapitalChange } from './helpers/useVaultCapitalChange.ts';

const {
  myVault,
  vault,
  isOpen,
  target,
  currentTarget,
  held,
  minimumTarget,
  maximumTarget,
  selectWalletMaximum,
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
} = useVaultCapitalChange('ARGNOT');

const bitcoinLocks = getBitcoinLocks();
const vaults = getVaults();
const argonotRewardsEnabled = Vue.computed(
  () =>
    vaults.currentState.argonotParticipationFactor?.gt(0) ?? vaults.currentState.argonotSecuritizationRewardRatio > 0,
);
const rewardBacking = Vue.computed(() =>
  vault.value
    ? vaults.rewards?.argonotRewardBacking({
        vault: vault.value,
        argonotSecuritization: myVault.data.argonotCommitment,
        securitizationMicrogons: vault.value.securitizationTarget,
      })
    : undefined,
);

const pendingWithdrawals = Vue.computed(
  () =>
    vault.value?.previewArgonotWithdrawals(
      currentTarget.value,
      myVault.data.argonotCommitment,
      bitcoinLocks.data.oracleBitcoinBlockHeight,
    ) ?? new Map<number, bigint>(),
);
const proposedWithdrawals = Vue.computed(
  () =>
    vault.value?.previewArgonotWithdrawals(
      target.value,
      myVault.data.argonotCommitment,
      bitcoinLocks.data.oracleBitcoinBlockHeight,
    ) ?? new Map<number, bigint>(),
);
const immediateReturn = Vue.computed(() =>
  bigIntMin(withdrawn.value, vault.value?.availableArgonotWithdrawal(myVault.data.argonotCommitment) ?? 0n),
);
</script>
