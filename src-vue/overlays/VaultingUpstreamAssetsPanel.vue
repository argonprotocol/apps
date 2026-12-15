<template>
  <div
    v-if="controller.hasLoadedInitialOperationalProgress && !controller.chainProgress.hasUpstreamAccount"
    class="flex h-64 items-center justify-center text-center"
  >
    <span class="text-slate-400 italic">
      You have
      <br />
      no upstream
    </span>
  </div>
  <div v-else class="flex flex-col gap-6 text-slate-700">
    <div>
      <div v-if="breakdown.upstreamContribution" class="upstream-map h-64" aria-label="Upstream contribution map">
        <TreemapChart :total="breakdown.upstreamContribution.targetMicrogons" :items="mapItems" theme="argon">
          <template #label="{ item }">
            <div>{{ item.label }}</div>
            <div v-if="!item.isCompact" class="mt-1 text-sm font-normal opacity-60">
              <template v-if="item.key.startsWith('bonds-')">
                <FormattedMoney :microgons="BigInt(item.value)" :fixedCurrency="UnitOfMeasurement.ARGN" />
                bonds
              </template>
              <template v-else>
                <FormattedMoney :microgons="BigInt(item.value)" :fixedCurrency="UnitOfMeasurement.ARGN" />
              </template>
            </div>
          </template>
          <template #tooltip="{ item }">
            <div class="font-semibold">{{ item.label }}</div>
            <div v-if="item.key.startsWith('bonds-')">
              <FormattedMoney :microgons="BigInt(item.value)" :fixedCurrency="UnitOfMeasurement.ARGN" />
              bonds
            </div>
            <div v-else>
              <FormattedMoney :microgons="BigInt(item.value)" :fixedCurrency="UnitOfMeasurement.ARGN" />
            </div>
          </template>
        </TreemapChart>
      </div>
      <p v-else class="text-sm text-slate-500">Upstream contribution is unavailable.</p>
      <div v-if="upstreamVaultId !== undefined" class="mt-5 flex flex-wrap gap-3">
        <button
          type="button"
          class="bg-argon-button cursor-pointer rounded-md px-4 py-2 font-semibold text-white"
          @click="basicEmitter.emit('openBondPurchaseOverlay', { vaultId: upstreamVaultId })"
        >
          Buy Argon Bonds
        </button>
        <button
          type="button"
          class="cursor-pointer rounded-md border border-slate-300 px-4 py-2"
          @click="emit('createLiquid', upstreamVaultId)"
        >
          Create Bitcoin Liquid
        </button>
      </div>
    </div>
    <p
      v-if="breakdown.upstreamContribution?.vaultId !== undefined && bitcoinLocks.data.readiness === 'error'"
      role="status"
      class="text-sm text-slate-500"
    >
      Upstream Liquid records are unavailable.
    </p>
    <VaultingAssetTable
      :assets="breakdown.upstreamAssets"
      label="Upstream vault assets"
      :aria-busy="upstreamAssetsLoading"
      @select="emit('select', $event)"
    >
      <template #empty>
        <span v-if="upstreamAssetsLoading">Loading upstream asset records…</span>
        <span v-else-if="!breakdown.upstreamContribution">Upstream asset records are unavailable.</span>
        <span v-else-if="bitcoinLocks.data.readiness === 'error'">No upstream bonds to display.</span>
        <span v-else>No assets attached to this vault.</span>
      </template>
      <template #status="{ asset }">
        <template v-if="asset.kind === 'bond'">
          <span v-if="asset.bondLot.createdFrameId >= miningFrames.currentFrameId">Activates next financial day</span>
          <span v-else-if="asset.bondLot.isFlexible">Flexible</span>
          <span v-else>Active</span>
        </template>
        <template v-else-if="asset.kind === 'liquid'">
          <span v-if="'isHistoryRecoveryPending' in asset.lock && asset.lock.isHistoryRecoveryPending">
            Details loading
          </span>
          <span v-else-if="asset.lock.isFlexible">Flexible</span>
          <span v-else>Liquid</span>
        </template>
      </template>
    </VaultingAssetTable>
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import TreemapChart, { type ITreemapItem } from '../components/TreemapChart.vue';
import VaultingAssetTable from '../components/VaultingAssetTable.vue';
import basicEmitter from '../emitters/basicEmitter.ts';

import { getConfig } from '../stores/config.ts';
import { getArgonBonds } from '../stores/argonBonds.ts';
import { getBitcoinLocks } from '../stores/bitcoin.ts';

import { getMiningFrames } from '../stores/mainchain.ts';
import { useCertificationController } from '../stores/certificationController.ts';
import { useVaultingAssetBreakdown, type IVaultStabilizationAsset } from '../stores/vaultingAssetBreakdown.ts';

const emit = defineEmits<{ select: [asset: IVaultStabilizationAsset]; createLiquid: [vaultId: number] }>();

const config = getConfig();
const controller = useCertificationController();
const argonBonds = getArgonBonds();
const bitcoinLocks = getBitcoinLocks();
const breakdown = useVaultingAssetBreakdown();
const miningFrames = getMiningFrames();

const upstreamVaultId = Vue.computed(() => breakdown.upstreamContribution?.vaultId ?? config.upstreamOperator?.vaultId);
const upstreamAssetsLoading = Vue.computed(
  () =>
    breakdown.upstreamContribution?.vaultId !== undefined &&
    (!argonBonds.data.isLoaded || ['idle', 'loading'].includes(bitcoinLocks.data.readiness)),
);

const mapItems = Vue.computed((): ITreemapItem[] => {
  const contribution = breakdown.upstreamContribution;
  if (!contribution) return [];

  return [
    { id: 'bonds-filled', label: 'Bonds filled', amount: contribution.bondMicrogons, emphasis: 'strong' },
    {
      id: 'bonds-unfilled',
      label: 'Bonds unfilled',
      amount: contribution.bondTargetMicrogons - contribution.bondMicrogons,
      status: 'unclaimed',
    },
    { id: 'liquids-filled', label: 'Liquids filled', amount: contribution.bitcoinMicrogons, emphasis: 'strong' },
    {
      id: 'liquids-unfilled',
      label: 'Liquids unfilled',
      amount: contribution.bitcoinTargetMicrogons - contribution.bitcoinMicrogons,
      status: 'unclaimed',
    },
  ];
});
</script>

<style scoped>
.upstream-map :deep(.treemap__tile) {
  cursor: default;
}

.upstream-map :deep(.treemap[data-theme] .treemap__tile--unclaimed[data-treemap-kind='item']) {
  background: rgba(255, 255, 255, 0.15);
}
</style>
