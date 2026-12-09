<template>
  <div class="flex min-h-0 grow flex-col">
    <section class="mt-5 flex flex-row items-end gap-x-2 px-9 text-center">
      <div class="w-1/3 border-b border-slate-400/30 py-5">
        <div class="text-argon-600 inline-flex text-5xl font-bold">
          <span>{{ currency.symbol }}</span>
          <FormattedMoney
            :isLoaded="isSummaryReady"
            :value="bondsSummary?.currentValue ?? 0n"
            :hideDecimalsAt="1_000"
          />
        </div>
        <div>Current Bond Value</div>
      </div>
      <div class="h-full w-px bg-slate-400/30" />
      <div class="w-1/3 border-b border-slate-400/30 py-5">
        <div class="text-argon-600 inline-flex text-5xl font-bold">
          <FormattedMoney
            v-if="!isSummaryReady || bondsSummary?.returnSummary.paidIncome !== undefined"
            :isLoaded="isSummaryReady"
            :value="bondsSummary?.returnSummary.paidIncome ?? 0n"
            :symbol="currency.symbol"
            :hideDecimalsAt="1_000"
          />
          <span v-else>{{ currency.symbol }}&mdash;</span>
        </div>
        <div>Distributed Income</div>
      </div>
      <div class="h-full w-px bg-slate-400/30" />
      <div class="w-1/3 border-b border-slate-400/30 py-5">
        <div class="text-argon-600 text-5xl font-bold">
          <Returns
            :returns="bondsSummary?.returnSummary"
            :showLabel="false"
            :hideDecimalsAt="1_000"
            decimalFormat="0,0.00"
          />
        </div>
        <div>
          {{ config.returnMetric }}
          <span v-if="bondsSummary?.returnSummary.isStale">· Updating</span>
          <span v-else-if="bondsSummary?.returnSummary.availability === 'partial'">· Partial</span>
        </div>
      </div>
    </section>

    <div class="relative flex min-h-0 grow flex-col">
      <div class="flex grow flex-col overflow-y-auto pt-10">
        <div class="flex flex-row items-center px-9 text-slate-800/70">
          <span class="grow">
            You have {{ bondLots.length + archivedPositions.length }} bond transaction{{
              bondLots.length + archivedPositions.length === 1 ? '' : 's'
            }}...
          </span>
          <div class="flex flex-row items-center gap-x-3">
            <span class="relative flex items-center">
              <button
                type="button"
                :disabled="!canBuyWithArgn"
                class="text-argon-600 cursor-pointer whitespace-nowrap disabled:cursor-default disabled:opacity-40"
                @click="openBondPurchaseOverlay"
              >
                Buy Argon Bonds
              </button>
              <ArrowCalloutButton
                v-if="controller.activeGuideId === OperationalStepId.AcquireArgonBonds && canBuyWithArgn"
                guidance="Purchase the required Treasury Bonds here."
                class="absolute top-1/2 right-0 z-50 translate-x-[calc(100%+0.75rem)] -translate-y-1/2"
              />
            </span>
            <div class="w-px self-stretch bg-slate-400/50" />
            <button
              v-if="argonBonds.data.historyError"
              type="button"
              title="Bond history incomplete. Retry sync"
              class="text-argon-600 cursor-pointer whitespace-nowrap"
              @click="retryHistory"
            >
              Retry History
            </button>
            <div v-if="argonBonds.data.historyError" class="w-px self-stretch bg-slate-400/50" />
            <a
              :href="`${NetworkConfig.websiteHost}/docs`"
              target="_blank"
              class="text-argon-600 cursor-pointer whitespace-nowrap"
            >
              View Docs
            </a>
          </div>
        </div>

        <section class="mt-4 flex grow flex-col gap-y-3 px-9 pb-10">
          <BondRecord
            v-for="bondLot in bondLots"
            :key="bondLot.id"
            :data-testid="`Bond.bond-${bondLot.id}`"
            :bondLot="bondLot"
            :isReleasing="bondLot.isReleasing"
            :ownedVaultId="myVault.vaultId"
            :position="bondPositionsByLotId.get(bondLot.id)"
            :returns="bondReturnsByLotId.get(bondLot.id)"
            @click="openDetail(bondLot.id)"
          />
          <details v-if="archivedPositions.length" class="group mt-5">
            <summary class="flex cursor-pointer list-none items-center gap-2 px-1 text-slate-400">
              {{ archivedPositions.length }} Argon Bond{{ archivedPositions.length === 1 ? '' : 's' }}
              {{ archivedPositions.length === 1 ? 'has' : 'have' }} been archived
              <ChevronDownIcon class="size-4 self-center text-slate-400 transition-transform group-open:rotate-180" />
            </summary>
            <div class="mt-3 flex flex-col gap-y-3">
              <BondRecord
                v-for="position in archivedPositions"
                :key="position.history!.bondLotId"
                :data-testid="`Bond.bond-${position.history!.bondLotId}`"
                :position="position"
                :ownedVaultId="myVault.vaultId"
                :returns="bondReturnsByLotId.get(position.history!.bondLotId)"
                @click="openDetail(position.history!.bondLotId)"
              />
            </div>
          </details>
        </section>
        <div class="relative px-0.5 pb-0.5">
          <img src="/treasury-footers/argon-bonds.png" class="w-full opacity-50" alt="" />
        </div>
      </div>
      <div class="absolute top-0 left-0 h-10 w-full bg-linear-to-b from-white to-transparent" />
    </div>
  </div>

  <BondDetailOverlay
    v-if="showDetailOverlay && (selectedBondLot || selectedPosition)"
    :bondLot="selectedBondLot"
    :position="selectedPosition"
    @close="closeDetail"
    @submitted="onLiquidationSubmitted"
  />
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import Returns from '../../components/Returns.vue';
import { ChevronDownIcon } from '@heroicons/vue/24/outline';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { getMyVault, getVaults } from '../../stores/vaults.ts';
import { getWalletKeys, useWallets } from '../../stores/wallets.ts';
import { getMainchainClient } from '../../stores/mainchain.ts';
import { getConfig } from '../../stores/config.ts';
import { BondLot, NetworkConfig } from '@argonprotocol/apps-core';
import { getArgonBonds } from '../../stores/argonBonds.ts';
import basicEmitter from '../../emitters/basicEmitter.ts';
import FormattedMoney from '../../components/FormattedMoney.vue';
import { useFinancials } from '../../stores/financials.ts';
import { calculatePositionReturn } from '../../lib/financials';
import BondRecord from '../treasury-screens/components/BondRecord.vue';
import BondDetailOverlay from '../../overlays/BondDetailOverlay.vue';
import ArrowCalloutButton from '../../components/ArrowCalloutButton.vue';
import { OperationalStepId, useCertificationController } from '../../stores/certificationController.ts';
import type { IBondFinancialPosition } from '../../interfaces/IFinancialPosition.ts';

const currency = getCurrency();
const controller = useCertificationController();
const financials = useFinancials();
const myVault = getMyVault();
const vaults = getVaults();
const walletKeys = getWalletKeys();
const wallets = useWallets();
const config = getConfig();
const argonBonds = getArgonBonds();

const { microgonToArgonNm } = createNumeralHelpers(currency);

const isLoaded = Vue.computed(() => argonBonds.data.isLoaded);
const showBondsOverlay = Vue.ref(false);
const showDetailOverlay = Vue.ref(false);
const purchaseProgramType = Vue.ref<BondLot['programType']>('Vault');
const selectedBondLotId = Vue.ref<number>();
const selectedBondLot = Vue.computed(() => bondLots.value.find(lot => lot.id === selectedBondLotId.value));
const bondLots = Vue.computed(() =>
  argonBonds.data.bondLots
    .filter(bondLot => bondLot.programType === 'Vault')
    .toSorted((left, right) => right.createdFrameId - left.createdFrameId || right.id - left.id),
);
const bondsSummary = Vue.computed(() => {
  return financials.bondSummariesByAsset.ARGN;
});
const bondPositionsByLotId = Vue.computed(() => {
  const positions = new Map<number, IBondFinancialPosition>();

  for (const position of financials.financialPositionAggregate.groupSummaries.bonds.positions) {
    if (position.kind !== 'bond' || position.nativeAsset !== 'ARGN') continue;

    positions.set(position.bondLot?.id ?? position.history!.bondLotId, position);
  }

  return positions;
});
const archivedPositions = Vue.computed(() =>
  [...bondPositionsByLotId.value.values()]
    .filter(position => position.lifecycle === 'completed')
    .toSorted((a, b) => b.history!.bondLotId - a.history!.bondLotId),
);
const selectedPosition = Vue.computed(() => {
  if (selectedBondLotId.value === undefined) return;
  return bondPositionsByLotId.value.get(selectedBondLotId.value);
});
const bondReturnsByLotId = Vue.computed(() => {
  const returns = new Map<number, ReturnType<typeof calculatePositionReturn>>();
  const group = financials.financialPositionAggregate.groupSummaries.bonds;

  for (const [bondLotId, position] of bondPositionsByLotId.value) {
    returns.set(bondLotId, calculatePositionReturn([position], group));
  }

  return returns;
});
const isSummaryReady = Vue.computed(() => {
  const state = financials.financialPositionAggregate.groupSummaries.bonds.state;
  return state === 'ready' || state === 'stale';
});
const canBuyWithArgn = Vue.computed(() => financials.savingsTotalReadyToUse > 0n);

function openBondPurchaseOverlay() {
  basicEmitter.emit('openBondPurchaseOverlay');
}

function retryHistory(): void {
  void argonBonds.retryHistory().catch(() => undefined);
}

async function onPurchaseSubmitted() {
  showBondsOverlay.value = false;
  if (purchaseProgramType.value === 'Vault') await refreshMarketData();
}

async function onLiquidationSubmitted() {
  if (selectedBondLot.value?.programType === 'Vault') await refreshMarketData();
}

function openDetail(bondLotId: number) {
  selectedBondLotId.value = bondLotId;
  showDetailOverlay.value = true;
}

function closeDetail() {
  showDetailOverlay.value = false;
  selectedBondLotId.value = undefined;
}

async function refreshMarketData() {
  const vaultId = argonBonds.data.vaultId;
  if (!vaultId) return;

  try {
    const client = await getMainchainClient(false);
    const vault = vaults.vaultsById[vaultId] ?? (await vaults.refreshVault(vaultId));
    if (!vault) return;

    vaultBondSubscription?.();
    vaultBondSubscription = await argonBonds.subscribeVault(
      {
        vaultId,
        operatorAddress: vault.operatorAccountId,
        accountId: walletKeys.defaultArgonAddress,
      },
      client,
    );
  } catch (error) {
    console.warn(`[ArgonBonds] Unable to refresh vault ${vaultId} market data`, error);
  }
}

let unsubVault: (() => void) | undefined;
let vaultBondSubscription: (() => void) | undefined;

Vue.onMounted(async () => {
  await config.isLoadedPromise;
  await argonBonds.load();

  const client = await getMainchainClient(false);

  const vaultId = argonBonds.data.vaultId;
  if (vaultId) {
    let initialVaultUpdate = true;
    unsubVault = await vaults.subscribeToVault(vaultId, () => {
      if (initialVaultUpdate) {
        initialVaultUpdate = false;
        return;
      }
      void refreshMarketData();
    });
  }

  await argonBonds.subscribeGlobal(client);
  await refreshMarketData();
});

Vue.onUnmounted(() => {
  unsubVault?.();
  vaultBondSubscription?.();
});
</script>
