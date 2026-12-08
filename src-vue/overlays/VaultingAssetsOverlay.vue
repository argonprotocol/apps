<template>
  <OverlayBase
    v-bind="$attrs"
    title="Stabilization Assets"
    :isOpen="isOpen"
    class="h-184 w-9/12 max-w-5xl text-base"
    data-testid="VaultingAssetsOverlay"
    @close="emit('close')"
  >
    <div
      ref="tabsRef"
      role="tablist"
      aria-label="Stabilization asset sections"
      class="sticky top-0 z-20 flex shrink-0 flex-wrap gap-x-6 border-b border-slate-300 bg-white px-6"
    >
      <button
        v-for="tab in sections"
        :id="`vault-assets-${tab.id}`"
        :key="tab.id"
        type="button"
        role="tab"
        :aria-selected="section === tab.id"
        aria-controls="vault-assets-content"
        class="aria-selected:border-argon-600 aria-selected:text-argon-600 cursor-pointer border-b-2 border-transparent py-3 text-sm text-slate-500 aria-selected:font-bold"
        @click="section = tab.id"
        @keydown="navigateTabs($event, tab.id)"
      >
        {{ tab.label }}
      </button>
    </div>
    <div
      id="vault-assets-content"
      role="tabpanel"
      :aria-labelledby="`vault-assets-${section}`"
      class="px-6 py-1 text-slate-700"
      :style="{ '--vault-assets-tabs-height': `${tabsHeight}px` }"
    >
      <template v-if="section === 'all'">
        <VaultingAssetTable :assets="breakdown.stabilizationAssets" label="Vault assets" @select="selectAsset" />
      </template>
      <template v-else-if="section === 'upstream'">
        <VaultingUpstreamAssetsPanel class="pt-5" @select="selectAsset" @createLiquid="createLiquid" />
      </template>
      <template v-else-if="section === 'argonots'">
        <VaultingArgonotAssetsPanel class="pt-5" />
        <VaultExitSchedule asset="ARGNOT" :withdrawals="argonotWithdrawals" />
      </template>
      <template v-else-if="section === 'bonds'">
        <VaultingBondAssetsPanel class="pt-5" @select="selectAsset" />
      </template>
      <template v-else>
        <VaultingBitcoinAssetsPanel class="pt-5" @select="selectAsset" @createLiquid="createLiquid" />
      </template>
    </div>
  </OverlayBase>
  <BondDetailOverlay
    v-if="selectedBondLot || selectedBondPosition"
    :bondLot="selectedBondLot"
    :position="selectedBondPosition"
    :displayContext="selectedBondLot?.vaultId === myVault.vaultId ? 'vault' : 'portfolio'"
    :liquidationAccount="selectedBondLot?.vaultId === myVault.vaultId ? 'vaulting' : 'default'"
    @close="selectedBondAsset = undefined"
  />
  <BitcoinLockDetailOverlay
    v-if="selectedLock"
    :lock="selectedLock"
    @close="selectedLock = undefined"
    @unlock="unlock"
  />
  <BitcoinLiquidCreationController v-if="creationMounted" />
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { useElementSize } from '@vueuse/core';
import OverlayBase from './OverlayBase.vue';
import VaultingBondAssetsPanel from './VaultingBondAssetsPanel.vue';
import VaultingArgonotAssetsPanel from './VaultingArgonotAssetsPanel.vue';
import VaultingBitcoinAssetsPanel from './VaultingBitcoinAssetsPanel.vue';
import VaultingUpstreamAssetsPanel from './VaultingUpstreamAssetsPanel.vue';
import VaultingAssetTable from '../components/VaultingAssetTable.vue';
import BondDetailOverlay from './BondDetailOverlay.vue';
import BitcoinLockDetailOverlay from './BitcoinLockDetailOverlay.vue';
import BitcoinLiquidCreationController from './BitcoinLiquidCreationController.vue';
import VaultExitSchedule from './VaultExitSchedule.vue';
import basicEmitter, { type VaultingAssetSection } from '../emitters/basicEmitter.ts';
import { getMyVault } from '../stores/vaults.ts';
import { getBitcoinLocks } from '../stores/bitcoin.ts';
import { useWallets } from '../stores/wallets.ts';
import { useFinancials } from '../stores/financials.ts';
import { useVaultingAssetBreakdown, type IVaultStabilizationAsset } from '../stores/vaultingAssetBreakdown.ts';
import type { IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import type { IExternalBitcoinLock } from '../lib/MyVault.ts';

defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<{ isOpen: boolean; initialSection?: VaultingAssetSection }>(), {
  initialSection: 'all',
});
const emit = defineEmits<{ close: [] }>();

const tabsRef = Vue.ref<HTMLElement>();
const { height: tabsHeight } = useElementSize(tabsRef, undefined, { box: 'border-box' });
const section = Vue.ref<VaultingAssetSection>(props.initialSection);
const sections: { id: VaultingAssetSection; label: string }[] = [
  { id: 'all', label: 'All Assets' },
  { id: 'upstream', label: 'Upstream' },
  { id: 'argonots', label: 'Argonots' },
  { id: 'bonds', label: 'Argon Bonds' },
  { id: 'bitcoin', label: 'Bitcoin Liquids' },
];
Vue.watch(
  () => props.initialSection,
  value => {
    section.value = value;
    selectedBondAsset.value = undefined;
    selectedLock.value = undefined;
  },
);

const myVault = getMyVault();
const bitcoinLocks = getBitcoinLocks();
const wallets = useWallets();
const financials = useFinancials();
const breakdown = useVaultingAssetBreakdown();
const argonotWithdrawals = Vue.computed(
  () =>
    new Map(
      [...(myVault.createdVault?.securitizationReleaseSchedule ?? [])]
        .filter(([, entry]) => entry.argonotWithdrawals > 0n)
        .map(([height, entry]) => [height, entry.argonotWithdrawals]),
    ),
);

const selectedBondAsset = Vue.shallowRef<Extract<IVaultStabilizationAsset, { kind: 'bond' }>>();
const selectedLock = Vue.shallowRef<IBitcoinLockRecord | IExternalBitcoinLock>();
const selectedBondLot = Vue.computed(() => {
  const selected = selectedBondAsset.value;
  if (selected?.kind !== 'bond') return;
  for (const asset of [...breakdown.stabilizationAssets, ...breakdown.upstreamAssets]) {
    if (
      asset.kind === 'bond' &&
      asset.bondLot.id === selected.bondLot.id &&
      asset.bondLot.owner === selected.bondLot.owner
    )
      return asset.bondLot;
  }
});
const selectedBondPosition = Vue.computed(() => {
  const selected = selectedBondAsset.value;
  if (selected?.kind !== 'bond') return;
  const lot = selected.bondLot;
  for (const position of financials.financialPositionAggregate.groupSummaries.bonds.positions) {
    if (position.kind !== 'bond') continue;
    if ((position.bondLot?.id ?? position.history?.bondLotId) === lot.id) return position;
  }
});
function selectAsset(asset: IVaultStabilizationAsset) {
  selectedBondAsset.value = undefined;
  selectedLock.value = undefined;
  if (asset.kind === 'argonot') {
    section.value = 'argonots';
    return;
  }
  if (asset.kind === 'bond') {
    selectedBondAsset.value = asset;
    return;
  }
  if ('uuid' in asset.lock) {
    if (asset.lock.isHistoryRecoveryPending) return;
    if (!bitcoinLocks.isLockFunded(asset.lock) && !bitcoinLocks.isReleaseStatus(asset.lock)) {
      basicEmitter.emit('openWalletOverlay', {
        wallet: wallets.bitcoinWallet,
        bitcoinChannelUuid: asset.lock.uuid,
        bitcoinChannelVaultId: asset.lock.vaultId,
      });
      return;
    }
    selectedLock.value = asset.lock;
  } else {
    selectedLock.value = myVault.data.externalLocks[asset.lock.lockId];
  }
}

function unlock(lock: IBitcoinLockRecord) {
  selectedLock.value = undefined;
  emit('close');
  basicEmitter.emit('openBitcoinUnlock', lock);
}

const creationMounted = Vue.ref(false);
async function createLiquid(vaultId: number) {
  creationMounted.value = true;
  await Vue.nextTick();
  basicEmitter.emit('openBitcoinLiquidCreationOverlay', { vaultId });
}

function navigateTabs(event: KeyboardEvent, current: VaultingAssetSection) {
  const index = sections.findIndex(tab => tab.id === current);
  let next = index;
  if (event.key === 'ArrowRight') next = (index + 1) % sections.length;
  else if (event.key === 'ArrowLeft') next = (index + sections.length - 1) % sections.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = sections.length - 1;
  else return;
  event.preventDefault();
  section.value = sections[next].id;
  document.getElementById(`vault-assets-${section.value}`)?.focus();
}
</script>
