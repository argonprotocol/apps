<!-- prettier-ignore -->
<template>
  <div data-testid="VaultingScreen" class="h-full">
    <BlankSlate v-if="config.vaultingSetupStatus === VaultingSetupStatus.None" />
    <SetupChecklist v-else-if="config.vaultingSetupStatus === VaultingSetupStatus.Checklist" />
    <template v-else-if="myVault.data.isLoaded">
      <SetupInstalling v-if="config.vaultingSetupStatus === VaultingSetupStatus.Installing" />
      <Dashboard v-else-if="config.vaultingSetupStatus === VaultingSetupStatus.Finished" />
    </template>
    <template v-else>
      <div class="flex flex-col items-center justify-center h-full">
        <div class="text-2xl font-bold text-slate-600/40 uppercase">Loading...</div>
      </div>
    </template>
    <MembersOverlay v-if="showMembersOverlay" :isOpen="true" @close="showMembersOverlay = false" />
    <VaultingAssetsOverlay v-if="showAssetsOverlay" :isOpen="true" :initialSection="assetsSection" @close="showAssetsOverlay = false" />
  </div>
</template>

<script setup lang="ts">
import BlankSlate from './vaulting-screen/BlankSlate.vue';
import SetupChecklist from './vaulting-screen/SetupChecklist.vue';
import { getConfig } from '../stores/config.ts';
import SetupInstalling from './vaulting-screen/SetupInstalling.vue';
import { getMyVault } from '../stores/vaults.ts';
import Dashboard from './vaulting-screen/Dashboard.vue';
import MembersOverlay from '../overlays/MembersOverlay.vue';
import VaultingAssetsOverlay from '../overlays/VaultingAssetsOverlay.vue';
import basicEmitter, { type VaultingAssetSection } from '../emitters/basicEmitter.ts';
import { onMounted, onBeforeUnmount, ref } from 'vue';
import { VaultingSetupStatus } from '../interfaces/IConfig.ts';

const myVault = getMyVault();
const config = getConfig();

const showMembersOverlay = ref(false);
const showAssetsOverlay = ref(false);
const assetsSection = ref<VaultingAssetSection>('all');

function openMembersOverlay() {
  showMembersOverlay.value = true;
}

function openAssetsOverlay(options?: { section: VaultingAssetSection }) {
  assetsSection.value = options?.section ?? 'all';
  showAssetsOverlay.value = true;
}

basicEmitter.on('openVaultingMembersOverlay', openMembersOverlay);
basicEmitter.on('openVaultingAssetsOverlay', openAssetsOverlay);

onBeforeUnmount(() => {
  basicEmitter.off('openVaultingMembersOverlay', openMembersOverlay);
  basicEmitter.off('openVaultingAssetsOverlay', openAssetsOverlay);
});

onMounted(async () => {
  await myVault.load();
});
</script>
