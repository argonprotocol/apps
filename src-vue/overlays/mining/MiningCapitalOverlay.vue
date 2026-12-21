<template>
  <OverlayBase
    title="Adjust Available Capital"
    :isOpen="isOpen"
    class="w-8/12 max-w-2xl text-base"
    data-testid="MiningCapitalOverlay"
    @close="close"
    @pressEsc="close"
  >
    <div class="px-6 py-5 text-slate-700">
      <template v-if="capitalTransfer">
        <h3 class="mb-3 text-center font-bold">
          {{ capitalTransfer.isComplete ? 'Mining Capital Updated' : 'Changing Mining Capital' }}
        </h3>
        <p class="text-center font-mono">
          <FormattedMoney symbol="" :microgons="capitalTransfer.microgons" :fixedCurrency="UnitOfMeasurement.ARGN" />
          ARGN
          <span class="mx-1 text-slate-400">·</span>
          <FormattedMoney :micronots="capitalTransfer.micronots" :fixedCurrency="UnitOfMeasurement.ARGNOT" />
          ARGNOT
        </p>
        <p v-if="capitalTransfer.isComplete" class="mt-3 text-center text-slate-500">
          Your mining capital change is complete.
        </p>
        <template v-else>
          <ProgressBar
            :progress="capitalTransfer.progressPct"
            :hasError="!!(capitalChangeError || capitalTransfer.error)"
            class="mt-3 h-7"
          />
          <p class="mt-2 text-center text-slate-500">
            {{ capitalChangeError || capitalTransfer.error || capitalTransfer.progressLabel }}
          </p>
        </template>
        <div v-if="capitalNoticeError" role="alert" class="mt-3 text-red-700">
          {{ capitalNoticeError }}
          <button
            type="button"
            :disabled="isSaving"
            class="cursor-pointer underline disabled:opacity-50"
            @click="retryCapitalNotice"
          >
            Retry bot update
          </button>
        </div>
        <footer class="mt-4 flex justify-end gap-3 border-t border-slate-300 pt-3">
          <button
            v-if="moveCapital.data.pendingAllocationChange?.hasFailedPostProcessing && moveCapital.data.allocationError"
            type="button"
            class="cursor-pointer rounded-md border border-slate-300 px-4 py-1 font-bold text-slate-600 hover:bg-slate-50"
            :disabled="isSaving"
            @click="retryCapitalTransfer"
          >
            Retry transfer
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-md border border-slate-300 px-4 py-1 font-bold text-slate-600 hover:bg-slate-50"
            @click="close"
          >
            Close
          </button>
        </footer>
      </template>
      <template v-else>
        <p class="text-md mb-6">
          Use the following form to change how much ARGN and ARGNOT is allocated to your mining bot. Your current
          <button
            type="button"
            :disabled="
              isSaving ||
              config.miningSetupStatus !== MiningSetupStatus.Finished ||
              !config.serverDetails.ipAddress ||
              (!bot.isReady && !config.isServerInstalling)
            "
            class="text-argon-600 cursor-pointer underline disabled:cursor-default disabled:opacity-50"
            @click="openHighBidSettings"
          >
            High Bid settings
          </button>
          allow you to win up to
          <strong>{{ capitalForm?.estimatedSeats ?? '--' }}</strong>
          {{ capitalForm?.estimatedSeats === 1 ? 'seat' : 'seats' }}.
        </p>
        <WalletFundingCallout
          v-if="
            (config.miningSetupStatus === MiningSetupStatus.Checklist ||
              (config.miningSetupStatus === MiningSetupStatus.Finished && !config.serverDetails.ipAddress)) &&
            (!config.hasSavedBiddingRules || !funding.isFullyFunded)
          "
          :showArrow="false"
          class="mb-4"
          data-testid="MiningCapitalOverlay.funding"
          @open-wallet="openWallet"
        >
          <span v-if="config.hasSavedBiddingRules">
            Add
            <template v-if="funding.additionalMicrogonsNeeded > 0n">
              <FormattedMoney
                :decimals="6"
                trimDecimals
                symbol=""
                :microgons="funding.additionalMicrogonsNeeded"
                :fixedCurrency="UnitOfMeasurement.ARGN"
              />
              ARGN
            </template>
            <template v-if="funding.additionalMicronotsNeeded > 0n">
              <span v-if="funding.additionalMicrogonsNeeded > 0n">and&nbsp;</span>
              <FormattedMoney
                :decimals="6"
                trimDecimals
                :micronots="funding.additionalMicronotsNeeded"
                :fixedCurrency="UnitOfMeasurement.ARGNOT"
              />
              ARGNOT
            </template>
            to your wallet to fund your mining setup.
          </span>
          <span v-else>Add funds to your wallet to allocate mining capital.</span>
        </WalletFundingCallout>
        <template v-if="allocationReadState === 'loading'">
          <p role="status">Updating mining capital…</p>
        </template>
        <div v-else-if="allocationReadState === 'error'" role="alert">
          <p>{{ allocationReadError }}</p>
          <button
            type="button"
            class="text-argon-600 mt-3 cursor-pointer font-semibold hover:underline"
            @click="refreshAllocation"
          >
            Try Again
          </button>
        </div>
        <MiningCapitalForm
          v-else-if="allocation"
          ref="capitalForm"
          :isOpen="isOpen"
          :allocation="allocation"
          :isSaving="isSaving"
          :error="capitalChangeError"
          @edit="capitalChangeError = undefined"
          @close="emit('close')"
          @open-wallet="openWallet"
          @save="changeMiningCapital"
        />
      </template>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { MoveFrom, MoveTo } from '@argonprotocol/apps-core';
import OverlayBase from '../OverlayBase.vue';
import MiningCapitalForm from './MiningCapitalForm.vue';
import ProgressBar from '../../components/ProgressBar.vue';

import type { ITransactionMoveMetadata } from '../../lib/txs/Balance.transfer.ts';
import type { TransactionInfo } from '../../lib/TransactionInfo.ts';

import { getMoveCapital, useWallets } from '../../stores/wallets.ts';
import { getConfig } from '../../stores/config.ts';
import { MiningSetupStatus } from '../../interfaces/IConfig.ts';
import { getMiningFundingState } from '../../screens/mining-screen/miningFunding.ts';
import WalletFundingCallout from '../../components/WalletFundingCallout.vue';
import basicEmitter from '../../emitters/basicEmitter.ts';
import { getBot } from '../../stores/startup.ts';

interface IMiningCapitalTransferProgress {
  progressPct: number;
  progressLabel: string;
  microgons: bigint;
  micronots: bigint;
  error?: string;
  isComplete?: boolean;
}

const props = defineProps<{ isOpen: boolean }>();
const emit = defineEmits<{ (event: 'close'): void }>();

const wallets = useWallets();
const config = getConfig();
const bot = getBot();
const moveCapital = getMoveCapital();
const capitalForm = Vue.useTemplateRef<InstanceType<typeof MiningCapitalForm>>('capitalForm');

const capitalTransfer = Vue.ref<IMiningCapitalTransferProgress>();
const capitalChangeError = Vue.ref<string>();
const capitalNoticeError = Vue.ref<string>();
const allocationReadState = Vue.ref<'loading' | 'ready' | 'error'>('loading');
const allocationReadError = Vue.ref<string>();
const isSaving = Vue.ref(false);
let allocationReadGeneration = 0;
const allocation = Vue.computed(() => {
  const snapshot = moveCapital.data.allocationSnapshot;
  if (
    snapshot?.sourceAddress === wallets.defaultArgonWallet.address &&
    snapshot.allocatedAddress === wallets.miningBotWallet.address
  )
    return snapshot;
  return undefined;
});
let stopCapitalProgress: VoidFunction | undefined;

const funding = Vue.computed(() =>
  getMiningFundingState({
    hasSavedBiddingRules: config.hasSavedBiddingRules,
    miningSetupStatus: config.miningSetupStatus,
    initialMicrogonRequirement: config.biddingRules.initialMicrogonRequirement,
    initialMicronotRequirement: config.biddingRules.initialMicronotRequirement,
    miningMicrogonsOnHand: wallets.totalMiningMicrogons,
    miningMicronotsOnHand: wallets.totalMiningMicronots,
  }),
);

function openWallet() {
  emit('close');
  basicEmitter.emit('openWalletOverlay', { wallet: wallets.argonWallets.defaultArgonWallet, showGuidance: true });
}

function openHighBidSettings() {
  if (isSaving.value) return;
  emit('close');
  basicEmitter.emit('openMiningHighBidOverlay');
}

async function changeMiningCapital({ microgons, micronots }: { microgons: bigint; micronots: bigint }) {
  capitalChangeError.value = undefined;
  capitalNoticeError.value = undefined;
  isSaving.value = true;
  try {
    const trackOnServer = config.miningSetupStatus === MiningSetupStatus.Finished && !!config.serverDetails.ipAddress;
    const activities = trackOnServer ? await getBot().requireMiningActivities() : undefined;
    await moveCapital.changeAllocation({
      miningActivityRevision: activities?.capital?.revision ?? (activities ? 0 : undefined),
      targetMicrogons: microgons,
      targetMicronots: micronots,
      sourceWallet: wallets.defaultArgonWallet,
      allocatedWallet: wallets.miningBotWallet,
      allocateFrom: MoveFrom.DefaultArgon,
      allocateTo: MoveTo.MiningBot,
    });
    if (trackOnServer) {
      try {
        await getBot().notifyCapitalChange();
        emit('close');
      } catch (error) {
        capitalNoticeError.value = `The transfer was submitted, but the bot update failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  } catch (error) {
    capitalChangeError.value = error instanceof Error ? error.message : String(error);
    console.error('[Mining Capital Overlay] Unable to change mining capital', error);
  } finally {
    isSaving.value = false;
  }
}

function close() {
  if (!isSaving.value || capitalTransfer.value) emit('close');
}

async function retryCapitalTransfer() {
  const allocationId = moveCapital.data.pendingAllocationChange?.tx.metadataJson.allocationChange?.id;
  if (!allocationId || isSaving.value) return;
  isSaving.value = true;
  capitalChangeError.value = undefined;
  try {
    await moveCapital.retryAllocationChange({ allocationId });
  } catch (error) {
    if (moveCapital.data.latestAllocationChange?.tx.metadataJson.allocationChange?.id === allocationId) {
      capitalChangeError.value = error instanceof Error ? error.message : String(error);
    }
  } finally {
    isSaving.value = false;
  }
}

async function retryCapitalNotice() {
  if (isSaving.value) return;
  isSaving.value = true;
  try {
    await getBot().notifyCapitalChange();
    emit('close');
  } catch (error) {
    capitalNoticeError.value = `The transfer remains submitted. ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    isSaving.value = false;
  }
}

async function refreshAllocation() {
  const generation = ++allocationReadGeneration;
  allocationReadState.value = 'loading';
  allocationReadError.value = undefined;
  try {
    await moveCapital.readAllocation({
      sourceWallet: wallets.defaultArgonWallet,
      allocatedWallet: wallets.miningBotWallet,
    });
    if (generation === allocationReadGeneration) allocationReadState.value = 'ready';
  } catch {
    if (generation !== allocationReadGeneration) return;
    allocationReadError.value = 'Mining capital could not be updated. Try again.';
    allocationReadState.value = 'error';
  }
}

function trackCapitalTransfer(txInfo: TransactionInfo<ITransactionMoveMetadata>) {
  capitalChangeError.value = undefined;
  stopCapitalProgress?.();
  const operation = txInfo.tx.metadataJson.allocationChange;
  if (!operation) return;

  const amounts = operation.legs.reduce(
    (total, leg) => ({
      microgons: total.microgons + (leg.assetsToMove.ARGN ?? 0n),
      micronots: total.micronots + (leg.assetsToMove.ARGNOT ?? 0n),
    }),
    { microgons: 0n, micronots: 0n },
  );
  capitalTransfer.value = {
    progressPct: txInfo.getStatus().progressPct,
    progressLabel: 'Preparing transaction...',
    ...amounts,
  };
  stopCapitalProgress = txInfo.subscribeToProgress((progress, error) => {
    capitalTransfer.value = {
      progressPct: progress.progressPct,
      progressLabel: progress.progressMessage,
      error: error?.message,
      ...amounts,
    };
  });
}

Vue.watch(
  () => props.isOpen,
  isOpen => {
    if (!isOpen) {
      allocationReadGeneration += 1;
      if (capitalTransfer.value?.isComplete) capitalTransfer.value = undefined;
    } else {
      capitalChangeError.value = moveCapital.data.pendingAllocationChange?.hasFailedPostProcessing
        ? moveCapital.data.allocationError
        : undefined;
      void refreshAllocation();
    }
  },
  { immediate: true },
);

Vue.watch(
  () => [moveCapital.data.pendingAllocationChange, moveCapital.data.allocationError] as const,
  ([txInfo, allocationError]) => {
    if (txInfo) {
      trackCapitalTransfer(txInfo);
      capitalChangeError.value = allocationError;
    } else if (capitalTransfer.value) {
      stopCapitalProgress?.();
      stopCapitalProgress = undefined;
      const error = moveCapital.data.allocationError ?? capitalTransfer.value?.error;
      if (error) {
        capitalChangeError.value = error;
        capitalTransfer.value = undefined;
        if (props.isOpen) void refreshAllocation();
      } else {
        capitalTransfer.value = { ...capitalTransfer.value, progressPct: 100, isComplete: true };
      }
    }
  },
  { immediate: true },
);

Vue.onBeforeUnmount(() => stopCapitalProgress?.());
</script>
