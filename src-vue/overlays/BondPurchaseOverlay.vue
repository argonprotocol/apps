<!-- prettier-ignore -->
<template>
  <OverlayBase :isOpen="isOpen" @close="closeOverlay" @pressEsc="closeOverlay" class="w-240">
    <template #title>
      <StepsHeader :isLoading="isLoading" :hasError="!!loadError" :icon="ArgonIcon" :items="stepItems" />
    </template>

    <div v-if="isLoading" class="flex min-h-60 flex-col items-center justify-center gap-3 text-slate-500">
      <div class="h-8 w-8 animate-spin rounded-full border-3 border-slate-200 border-t-argon-500" />
      <div>Refreshing vault availability...</div>
    </div>
    <div v-else-if="loadError" class="flex min-h-60 flex-col items-center justify-center gap-4 px-8 text-center">
      <div class="text-lg font-semibold text-slate-800">Unable to refresh bond availability</div>
      <div class="text-sm text-slate-500">{{ loadError }}</div>
      <div class="flex gap-3">
        <button class="rounded border border-slate-300 px-4 py-2 text-sm text-slate-600" @click="closeOverlay">Cancel</button>
        <button class="bg-argon-button rounded px-4 py-2 text-sm font-semibold text-white" @click="loadPurchase">
          Retry
        </button>
      </div>
    </div>
    <BondPurchaseComplete
      v-else-if="isComplete"
      :amount="completedPurchaseAmount"
      singularLabel="Argon Bond"
      pluralLabel="Argon Bonds"
      distributionSource="network revenue"
      @close="closeOverlay"
    />
    <div v-else-if="isSelectingVault || !vaultId" class="flex flex-col px-10 py-5">
      <p class="pt-3 leading-relaxed font-light">
        Argon Bonds help secure the network’s stabilization vaults. Each Bond earns a share of network revenue while
        your principal is protected by onchain rules.
        <a :href="`${NetworkConfig.websiteHost}/docs/assets-and-entities/argon-bonds`" target="_blank">Learn more.</a>
      </p>
      <div class="mt-5 border-b border-slate-200" />
      <p class="mt-5 text-sm font-medium text-slate-600">Select the vault to use for this Bond purchase.</p>
      <SelectAVault
        unitType="ArgonBond"
        :vaultIds="eligibleVaultIds"
        :selectedVaultIds="vaultId === undefined ? [] : [vaultId]"
        @select="handleVaultSelected"
      />
      <div class="mt-4 flex flex-row justify-end gap-3 border-t border-slate-200 pt-4">
        <button
          type="button"
          class="cursor-pointer rounded-md border border-slate-300 px-10 py-2 text-slate-600 hover:bg-slate-50"
          @click="closeOverlay"
        >
          Cancel
        </button>
        <button
          type="button"
          :disabled="!vaultId"
          class="bg-argon-button enabled:hover:bg-argon-button-hover cursor-pointer rounded-md px-10 py-2 font-semibold text-white disabled:cursor-default disabled:opacity-40"
          @click="selectVault"
        >
          Select Vault
        </button>
      </div>
    </div>
    <div v-else-if="txInfo" class="px-6 py-5">
      <div class="space-y-5">
        <div class="space-y-3">
          <div class="text-sm font-medium text-slate-600">
            Buying Bonds...
          </div>
          <ProgressBar :progress="progressPct" :hasError="!!progressError" />
          <div class="text-xs text-slate-500">{{ progressMessage }}</div>
          <div
            v-if="progressError"
            class="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {{ progressError }}
          </div>
        </div>

        <div v-if="progressError" class="flex flex-row justify-end gap-3 pt-1">
          <button
            type="button"
            class="rounded border border-slate-300 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50"
            @click="resetProgress"
          >
            Try Again
          </button>
        </div>
      </div>
    </div>
    <div
      v-else-if="vaultAvailableCapacity <= 0n || (isOwnedVault && vaultMaxPurchaseAmount < minPurchaseAllowed)"
      class="flex min-h-105 flex-col items-center justify-center px-10 py-5 text-center"
    >
      <AlertIcon class="h-18 text-yellow-700" />
      <h1 class="mt-8 text-xl font-bold text-yellow-800">
        {{ vaultLabel }} has no available Argon Bond space
      </h1>
      <p class="mt-4 max-w-150 text-lg leading-relaxed font-light">
        <template v-if="isOwnedVault">
          Add Argon securitization to create more Bond space without displacing your flexible bonds.
        </template>
        <template v-else>
          Contact {{ vaultOperatorName || 'the person who invited you' }} to create more Bond space.
        </template>
      </p>
    </div>
    <div v-else class="px-10 py-5">
      <div class="pt-3">
        <h1 class="text-2xl font-bold">Choose Your Bond Amount</h1>
        <p class="font-light leading-relaxed mt-2">
          Argon Bonds help secure the network’s stabilization vaults. Each bond earns a share of network revenue while
          your principal is protected by onchain rules. <a :href="`${NetworkConfig.websiteHost}/docs/assets-and-entities/argon-bonds`">Learn more</a>.
        </p>
        <div class="flex flex-col mt-6">
          <div class="flex flex-row items-center">
            <label class="mb-2 font-bold text-gray-600/60 grow">Purchase Details</label>
            <span v-if="purchaseAmount === minPurchaseAllowed" class="text-sm text-gray-600/60">
              You're At Min Amount
            </span>
            <button
              v-else
              type="button"
              class="text-sm text-argon-600 hover:text-argon-700 cursor-pointer"
              @click="purchaseAmount = minPurchaseAllowed"
            >
              Min
            </button>
            <span class="h-4 border-l border-gray-300 mx-3" />
            <Tooltip
              v-if="certificationPurchaseAmount > 0"
              :asChild="true"
              content="Sets this purchase to the amount still needed for Treasury Certification."
              side="top"
            >
              <span class="inline-flex cursor-help items-center gap-0.5 text-sm">
                <span v-if="purchaseAmount === certificationPurchaseAmount" class="text-gray-600/60">
                  Certification
                </span>
                <button
                  v-else
                  type="button"
                  class="text-argon-600 hover:text-argon-700 cursor-pointer"
                  @click="purchaseAmount = certificationPurchaseAmount"
                >
                  Certification
                </button>
                <InformationCircleIcon class="size-3.5 text-gray-400" />
              </span>
            </Tooltip>
            <span v-if="certificationPurchaseAmount > 0" class="h-4 border-l border-gray-300 mx-3" />
            <span v-if="purchaseAmount === maxPurchaseAmount" class="text-sm text-gray-600/60">
              You're At Max Amount
            </span>
            <button
              v-else
              type="button"
              class="text-sm text-argon-600 hover:text-argon-700 cursor-pointer"
              @click="purchaseAmount = maxPurchaseAmount"
            >
              Max
            </button>
          </div>
          <InputNumber
            v-model="purchaseAmount"
            :min="minPurchaseAllowed"
            :max="isOwnedVault ? vaultMaxPurchaseAmount : undefined"
            :dragBy="1"
            :dragByMin="1"
            :minDecimals="0"
            :maxDecimals="0"
            :suffix="` ${purchaseAmount === 1 ? 'Bond' : 'Bonds'}`"
            class="px-1 py-2 text-[17px]!"
          />
          <div class="mt-2 text-gray-600/70 text-md">
            Cost: {{ numeral(purchaseAmount).format('0,0') }} ARGON (~{{ currency.symbol
            }}{{ bondToMoneyNm(purchaseAmount).format('0,0.00') }}) will be pulled from your Internal App
            Wallet for this acquisition.
          </div>
          <div
            v-if="isOverVaultBondCapacity"
            class="relative mt-3 flex items-center rounded border border-yellow-400/70 bg-yellow-100 px-3 py-3 text-yellow-900"
          >
            <AlertIcon class="mr-2 h-4 shrink-0 text-yellow-700" />
            <span>
              <template
                v-if="
                  certificationPurchaseAmount > vaultMaxPurchaseAmount &&
                  purchaseAmount === certificationPurchaseAmount
                "
              >
                Treasury Certification needs {{ numeral(certificationPurchaseAmount).format('0,0') }} more Argon
                Bonds. {{ vaultLabel }} can only create {{ numeral(vaultMaxPurchaseAmount).format('0,0') }} right now.
              </template>
              <template v-else>
                {{ vaultLabel }} can only create {{ numeral(vaultMaxPurchaseAmount).format('0,0') }} Argon Bonds right
                now.
              </template>
              <template v-if="isOwnedVault">
                Add Argon securitization to create more Bond space without displacing your flexible bonds.
              </template>
              <template v-else>
                Contact {{ vaultOperatorName || 'the person who invited you' }} to create more Bond space.
              </template>
            </span>
          </div>
          <div v-else-if="purchaseAmount < minPurchaseAllowed" class="mt-3 rounded border border-yellow-400/70 bg-yellow-100 px-3 py-3 text-yellow-900">
            The minimum purchase is {{ numeral(minPurchaseAllowed).format('0,0') }} Bonds.
          </div>
          <WalletFundingCallout v-else-if="neededMicrogons" @open-wallet="openWallet">
            <AlertIcon class="h-4 text-yellow-700 mr-2" />
            Your wallet needs {{ availableMicrogons ? '' : 'another' }} <FormattedMoney :decimals="6" trimDecimals symbol="" :microgons="neededMicrogons" :fixedCurrency="UnitOfMeasurement.ARGN" /> ARGN to purchase these
            bonds.
          </WalletFundingCallout>

          <section class="border border-slate-600/30 rounded-md mt-6">
            <div class="flex flex-row text-center py-7">
              <div class="w-1/3">
                <header class="font-bold opacity-40">TERM LENGTH</header>
                <div class="text-3xl text-argon-600 font-bold py-1">10 DAYS</div>
                <div class="font-light opacity-80">With Automatic Rollover</div>
              </div>
              <div class="min-w-px min-h-full bg-slate-600/20" />
              <div class="w-1/3">
                <header class="font-bold opacity-40">AVG BOND RETURNS</header>
                <div class="text-3xl text-argon-600 font-bold py-1">
                  <template v-if="vaultingStats?.argonBondsAPR !== undefined"><Returns metric="APR" :returns="{ apr: vaultingStats.argonBondsAPR }" /></template>
                  <template v-else>&mdash;</template>
                </div>
                <div class="font-light opacity-80">Based on Past Performance<sup>&dagger;</sup></div>
              </div>
              <div class="min-w-px min-h-full bg-slate-600/20" />
              <div class="w-1/3">
                <header class="font-bold opacity-40">PROJECTED EARNINGS</header>
                <div class="text-3xl text-argon-600 font-bold py-1">
                  <template v-if="projectedEarnings !== undefined">+<FormattedMoney :microgons="projectedEarnings" /></template>
                  <template v-else>&mdash;</template>
                </div>
                <div class="font-light opacity-80">Modeled Over One Year<sup>&dagger;</sup></div>
              </div>
            </div>
            <div class="border-t border-slate-600/30 py-2 px-2 mx-2 font-light opacity-80">
              &dagger; Vaulting revenue changes daily, which makes future projections unpredictable.
              <a :href="`${NetworkConfig.websiteHost}/docs/assets-and-entities/argon-bonds`">Learn more</a>.
            </div>
          </section>
        </div>

        <div
          v-if="errorMessage"
          class="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          {{ errorMessage }}
        </div>

        <div class="flex flex-row justify-end gap-3 py-3 mt-3">
          <button
            type="button"
            class="rounded-md border border-slate-300 px-4 py-2 text-slate-600 hover:bg-slate-50 cursor-pointer"
            @click="closeOverlay"
          >
            Cancel
          </button>
          <button
            type="button"
            :disabled="isSubmitting || purchaseAmount < minPurchaseAllowed || isOverVaultBondCapacity || neededMicrogons > 0n"
            class="bg-argon-button hover:bg-argon-button-hover rounded-md px-5 py-2 cursor-pointer font-semibold text-white disabled:opacity-40"
            @click="submit"
          >
            <template v-if="isSubmitting">Submitting...</template>
            <template v-else>Finalize Purchase &raquo;</template>
          </button>
        </div>
      </div>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import Returns from '../components/Returns.vue';
import BigNumber from 'bignumber.js';
import { InformationCircleIcon } from '@heroicons/vue/24/outline';
import OverlayBase from './OverlayBase.vue';
import SelectAVault from '../components/SelectAVault.vue';

import {
  bigNumberToBigInt,
  type Vault,
  MICROGONS_PER_ARGON,
  NetworkConfig,
  TreasuryBonds,
} from '@argonprotocol/apps-core';
import { getConfig } from '../stores/config.ts';
import { getMyVault } from '../stores/vaults.ts';
import { getVaults } from '../stores/vaults.ts';
import { getWalletKeys, useWallets } from '../stores/wallets.ts';
import { getArgonBonds, getBondTransactionOperations } from '../stores/argonBonds.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import InputNumber from '../components/InputNumber.vue';
import Tooltip from '../components/Tooltip.vue';
import ProgressBar from '../components/ProgressBar.vue';
import { type TransactionInfo } from '../lib/TransactionInfo.ts';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import { generateProgressLabel } from '../lib/Utils.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { getSpendableDefaultArgonMicrogons } from '../lib/WalletForArgon.ts';
import type { IBuyBondMetadata } from '../lib/txs/Bond.buy.ts';
import StepsHeader, { IStepHeaderItem } from '../components/StepsHeader.vue';
import ArgonIcon from '../assets/wallets/tokens/argon.svg?component';
import { useVaultingStats } from '../stores/vaultingStats.ts';
import WalletFundingCallout from '../components/WalletFundingCallout.vue';
import AlertIcon from '../assets/alert.svg?component';
import BondPurchaseComplete from './BondPurchaseComplete.vue';
import { useFinancials } from '../stores/financials.ts';
import { OperationalStepId, useCertificationController } from '../stores/certificationController.ts';

const MICROGONS_PER_ARGON_BIGINT = BigInt(MICROGONS_PER_ARGON);

const config = getConfig();
const myVault = getMyVault();
const wallets = useWallets();
const argonBonds = getArgonBonds();
const currency = getCurrency();
const walletKeys = getWalletKeys();
const vaultingStats = Vue.shallowRef<ReturnType<typeof useVaultingStats>>();
const bondPurchase = getBondTransactionOperations().bondBuy;
const vaults = getVaults();
const financials = useFinancials();
const certificationController = useCertificationController();

const { microgonToMoneyNm } = createNumeralHelpers(currency);

const isOpen = Vue.ref(false);
const isLoading = Vue.ref(false);
const loadError = Vue.ref('');
const isSelectingVault = Vue.ref(false);
const vaultId = Vue.ref<number>();
const vault = Vue.ref<Vault>();
const purchaseAmount = Vue.ref(0);
const configuredMinimumPurchase = Vue.ref(1);
const isSubmitting = Vue.ref(false);
const errorMessage = Vue.ref('');
const txInfo = Vue.ref<TransactionInfo>();
const progressPct = Vue.ref(0);
const progressMessage = Vue.ref('');
const progressError = Vue.ref('');
const isComplete = Vue.ref(false);
const completedPurchaseAmount = Vue.ref(0);

let unsubVault: VoidFunction | undefined;
let unsubVaultBonds: VoidFunction | undefined;
let unsubProgress: VoidFunction | undefined;
let purchaseSession = 0;

const availableMicrogons = Vue.computed(() => wallets.defaultArgonWallet.availableMicrogons);
const vaultBondState = Vue.computed(() =>
  vaultId.value === undefined ? undefined : argonBonds.data.vaultsById[vaultId.value],
);
const minPurchaseAllowed = Vue.computed(
  () => vaultBondState.value?.minimumPurchaseBonds ?? configuredMinimumPurchase.value,
);

const vaultAvailableCapacity = Vue.computed(() => {
  if (!vault.value) return 0n;

  return vault.value.vaultId === myVault.vaultId
    ? argonBonds.availableBondSpaceWithoutFlexibleDisplacement(vault.value)
    : argonBonds.availableBondSpace(vault.value);
});

const isOwnedVault = Vue.computed(() => vaultId.value !== undefined && vaultId.value === myVault.vaultId);

const eligibleVaultIds = Vue.computed(() => {
  return [...new Set([myVault.vaultId, config.upstreamOperator?.vaultId].filter((id): id is number => id != null))];
});

const eligibleVaults = Vue.computed(() => {
  return financials.vaultsActiveRecords.filter(vault => eligibleVaultIds.value.includes(vault.vaultId));
});

const vaultOperatorName = Vue.computed(() => {
  if (isOwnedVault.value) return 'Yours';

  const name = vaultId.value === undefined ? undefined : vaults.operatorNamesByVaultId[vaultId.value];
  if (name) return name;
  if (config.upstreamOperator && vaultId.value === config.upstreamOperator.vaultId) {
    return config.upstreamOperator.name.trim();
  }
});

const vaultLabel = Vue.computed(() => {
  if (isOwnedVault.value) return 'Your vault';
  if (vaultOperatorName.value) return `${vaultOperatorName.value}’s Vault`;
  return 'This vault';
});

const spendableWalletBalance = Vue.computed(() => {
  return getSpendableDefaultArgonMicrogons(availableMicrogons.value);
});

const vaultMaxPurchaseAmount = Vue.computed(() => {
  return Number(vaultAvailableCapacity.value / MICROGONS_PER_ARGON_BIGINT);
});

const maxPurchaseAmount = Vue.computed(() => {
  const walletMaxPurchaseAmount = Number(spendableWalletBalance.value / MICROGONS_PER_ARGON_BIGINT);
  return Math.min(vaultMaxPurchaseAmount.value, walletMaxPurchaseAmount);
});

const certificationPurchaseAmount = Vue.computed(() => {
  if (!certificationController.hasLoadedInitialOperationalProgress) return 0;
  if (certificationController.isCertificationStepComplete(OperationalStepId.AcquireArgonBonds)) return 0;

  const remainingMicrogons =
    certificationController.rewardConfig.treasuryMinimumBonds - argonBonds.bondTotals.activeBondMicrogons;
  if (remainingMicrogons <= 0n) return 0;

  const bondsNeeded = Number((remainingMicrogons + MICROGONS_PER_ARGON_BIGINT - 1n) / MICROGONS_PER_ARGON_BIGINT);
  if (isOwnedVault.value && bondsNeeded > vaultMaxPurchaseAmount.value) return 0;
  return bondsNeeded;
});

Vue.watch(vaultMaxPurchaseAmount, maximum => {
  if (isOwnedVault.value && purchaseAmount.value > maximum) purchaseAmount.value = maximum;
});

const isOverVaultBondCapacity = Vue.computed(() => purchaseAmount.value > vaultMaxPurchaseAmount.value);

const neededMicrogons = Vue.computed(() => {
  const purchaseMicrogons = BigInt(purchaseAmount.value) * MICROGONS_PER_ARGON_BIGINT;
  return purchaseMicrogons > spendableWalletBalance.value ? purchaseMicrogons - spendableWalletBalance.value : 0n;
});

const projectedEarnings = Vue.computed(() => {
  if (vaultingStats.value?.argonBondsAPR === undefined) return;
  const bondsAPR = Math.min(999, vaultingStats.value.argonBondsAPR);
  const purchaseMicrogons = BigInt(purchaseAmount.value) * MICROGONS_PER_ARGON_BIGINT;
  return bigNumberToBigInt(BigNumber(purchaseMicrogons.toString()).multipliedBy(bondsAPR).dividedBy(100));
});

function bondToMoneyNm(bonds: number) {
  return microgonToMoneyNm(BigInt(bonds) * MICROGONS_PER_ARGON_BIGINT);
}

function openWallet() {
  basicEmitter.emit('openWalletOverlay', { wallet: wallets.argonWallets.defaultArgonWallet });
}

function showVaultSelection() {
  isSelectingVault.value = true;
}

const stepItems = Vue.computed<IStepHeaderItem[]>(() => [
  {
    label: isSelectingVault.value || !vaultId.value ? 'Choose Vault' : 'Vault',
    value: vaultOperatorName.value,
    tooltip: 'Pick the vault you want to use for your bond purchase.',
    isActive: () => (isSelectingVault.value || !vaultId.value) && !txInfo.value && !isComplete.value,
    click: vaultId.value && !isSubmitting.value && !txInfo.value && !isComplete.value ? showVaultSelection : undefined,
  },
  {
    label: '',
    tooltip: "We'll pull the latest data from the network.",
    isActive: () => false,
  },
  {
    label: 'Choose Amount',
    value: completedPurchaseAmount.value > 0 ? numeral(completedPurchaseAmount.value).format('0,0') : undefined,
    tooltip: 'Choose how many Argon Bonds you want to purchase.',
    isActive: () => !isSelectingVault.value && !!vaultId.value && !txInfo.value && !isComplete.value,
  },
  {
    label: '',
    tooltip: 'Your bond purchase settles directly on the blockchain.',
    isActive: () => !!txInfo.value && !isComplete.value,
  },
  {
    label: 'Collect Argons',
    tooltip: 'Collect daily ARGN distributions funded by network revenue.',
    isActive: () => isComplete.value,
  },
]);

function resetProgress() {
  unsubProgress?.();
  unsubProgress = undefined;
  txInfo.value = undefined;
  progressPct.value = 0;
  progressMessage.value = '';
  progressError.value = '';
  isSubmitting.value = false;
}

function cancelPurchaseActivity() {
  purchaseSession += 1;
  unsubVault?.();
  unsubVault = undefined;
  unsubVaultBonds?.();
  unsubVaultBonds = undefined;
  unsubProgress?.();
  unsubProgress = undefined;
}

function cleanupPurchase() {
  cancelPurchaseActivity();
  resetProgress();
}

function resetPurchase() {
  isSelectingVault.value = false;
  vault.value = undefined;
  purchaseAmount.value = 0;
  completedPurchaseAmount.value = 0;
  isComplete.value = false;
  errorMessage.value = '';
  loadError.value = '';
  isLoading.value = false;
  isSubmitting.value = false;
}

async function loadPurchase() {
  const session = ++purchaseSession;
  isLoading.value = true;
  loadError.value = '';
  try {
    await Promise.all([financials.refreshVaults(eligibleVaultIds.value), argonBonds.refreshBondLots()]);
    if (session !== purchaseSession || !isOpen.value) return;

    if (vaultId.value !== undefined && !eligibleVaults.value.some(vault => vault.vaultId === vaultId.value)) {
      throw new Error('The selected vault is unavailable for this purchase. Close and choose another vault.');
    }

    const ownedVaultId = myVault.createdVault?.vaultId;
    const upstreamVaultId = config.upstreamOperator?.vaultId;
    const hasOwnedAndUpstreamVaults =
      ownedVaultId !== undefined && upstreamVaultId !== undefined && ownedVaultId !== upstreamVaultId;
    if (!vaultId.value && (eligibleVaults.value.length > 1 || hasOwnedAndUpstreamVaults)) {
      isSelectingVault.value = true;
      return;
    }

    if (!vaultId.value) {
      const [onlyVault] = eligibleVaults.value;
      if (!onlyVault) return;
      vaultId.value = onlyVault.vaultId;
    }
    await initializePurchase(session);
  } catch (error) {
    if (session !== purchaseSession || !isOpen.value) return;
    loadError.value = error instanceof Error ? error.message : 'Unable to refresh bond availability.';
  } finally {
    if (session === purchaseSession && isOpen.value) isLoading.value = false;
  }
}

function openOverlay(options?: { vaultId: number }) {
  vaultingStats.value ??= useVaultingStats();
  void vaultingStats.value.update().catch(error => console.warn('[BondPurchaseOverlay] Unable to load returns', error));
  cleanupPurchase();
  resetPurchase();
  vaultId.value = options?.vaultId;
  isOpen.value = true;
  void loadPurchase();
}

function closeOverlay() {
  isOpen.value = false;
  cancelPurchaseActivity();
}

async function onSubmitted() {
  if (isComplete.value) return;

  isComplete.value = true;
  unsubProgress?.();
  unsubProgress = undefined;
  await argonBonds.refreshBondLots();
}

function trackTxInfo(info: TransactionInfo<IBuyBondMetadata>) {
  unsubProgress?.();
  txInfo.value = info;
  isSubmitting.value = false;
  completedPurchaseAmount.value = Number(info.tx.metadataJson.bondPurchaseMicrogons / MICROGONS_PER_ARGON_BIGINT);

  unsubProgress = info.subscribeToProgress((args, error) => {
    progressPct.value = args.progressPct;
    progressMessage.value = generateProgressLabel(args.confirmations, args.expectedConfirmations);

    if (error) {
      progressError.value = error.message ?? 'Transaction failed.';
    }

    if (args.progressPct >= 100 && !error) void onSubmitted();
  });
}

async function submit() {
  if (isSubmitting.value) return;

  const session = purchaseSession;
  errorMessage.value = '';
  isSubmitting.value = true;

  try {
    await refreshSelectedVaultBonds();
    if (session !== purchaseSession || !isOpen.value) return;
    if (purchaseAmount.value < minPurchaseAllowed.value) {
      throw new Error(`The minimum purchase is ${minPurchaseAllowed.value} Bonds.`);
    }
    if (isOverVaultBondCapacity.value) {
      throw new Error(`${vaultLabel.value} does not have enough Bond space for this purchase.`);
    }

    const bondPurchaseMicrogons = BigInt(purchaseAmount.value) * MICROGONS_PER_ARGON_BIGINT;
    const signer = await walletKeys.getDefaultArgonSigner();
    if (session !== purchaseSession || !isOpen.value) return;
    if (!vaultId.value) throw new Error('Select a vault before buying bonds.');
    const info = await bondPurchase.submit({
      vaultId: vaultId.value,
      bondPurchaseMicrogons,
      txSigner: signer,
    });

    if (session !== purchaseSession || !isOpen.value) return;
    trackTxInfo(info);
  } catch (error) {
    if (session !== purchaseSession || !isOpen.value) return;
    errorMessage.value = error instanceof Error ? error.message : 'Transaction failed. Please try again.';
    isSubmitting.value = false;
  }
}

async function initializePurchase(session: number) {
  unsubVault?.();
  unsubVault = undefined;
  unsubVaultBonds?.();
  unsubVaultBonds = undefined;

  await certificationController.isLoadedPromise;
  if (session !== purchaseSession) return;

  if (vaultId.value) {
    const initializingVaultId = vaultId.value;
    vault.value = vaults.vaultsById[initializingVaultId];
    const unsubscribe = await vaults.subscribeToVault(initializingVaultId, updatedVault => {
      if (session === purchaseSession) vault.value = updatedVault;
    });
    if (session !== purchaseSession) {
      unsubscribe();
      return;
    }
    unsubVault = unsubscribe;
    const client = await getMainchainClient(false);
    await argonBonds.subscribeGlobal(client);
    const unsubscribeBonds = await argonBonds.subscribeVault(
      {
        vaultId: initializingVaultId,
        operatorAddress: vault.value!.operatorAccountId,
        accountId: walletKeys.defaultArgonAddress,
      },
      client,
    );
    if (session !== purchaseSession) {
      unsubscribeBonds();
      return;
    }
    unsubVaultBonds = unsubscribeBonds;
  }

  await refreshSelectedVaultBonds();
  if (session !== purchaseSession) return;

  await bondPurchase.load();
  if (session !== purchaseSession) return;

  const pendingBuyTxInfo = vaultId.value ? bondPurchase.getPendingForVault(vaultId.value) : undefined;

  if (pendingBuyTxInfo) {
    trackTxInfo(pendingBuyTxInfo);
  }

  const suggestedPurchaseAmount = Math.max(
    minPurchaseAllowed.value,
    certificationPurchaseAmount.value || maxPurchaseAmount.value,
  );
  if (isOwnedVault.value) {
    purchaseAmount.value = Math.min(suggestedPurchaseAmount, vaultMaxPurchaseAmount.value);
  } else {
    purchaseAmount.value = suggestedPurchaseAmount;
  }
}

async function refreshSelectedVaultBonds() {
  const selectedVault = vault.value;
  if (!selectedVault) return;

  const client = await getMainchainClient(false);
  await argonBonds.refreshVault(
    {
      vaultId: selectedVault.vaultId,
      operatorAddress: selectedVault.operatorAccountId,
      accountId: walletKeys.defaultArgonAddress,
    },
    client,
  );
}

function handleVaultSelected(v: Vault) {
  vaultId.value = v.vaultId;
}

async function selectVault() {
  isSelectingVault.value = false;
  await loadPurchase();
}

Vue.onMounted(async () => {
  basicEmitter.on('openBondPurchaseOverlay', openOverlay);
  basicEmitter.on('closeAllOverlays', closeOverlay);

  const client = await getMainchainClient(false);
  configuredMinimumPurchase.value = TreasuryBonds.getBondMinimumPurchase({
    configuredMinimumMicrounits: client.consts.treasury.minimumArgonsPerContributor,
  });
});

Vue.onUnmounted(() => {
  basicEmitter.off('openBondPurchaseOverlay', openOverlay);
  basicEmitter.off('closeAllOverlays', closeOverlay);
  cleanupPurchase();
});
</script>
