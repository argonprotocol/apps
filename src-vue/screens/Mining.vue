<!-- prettier-ignore -->
<template>
  <div data-testid="MiningScreen" class="relative isolate h-full w-full">
    <BlankSlate v-if="config.miningSetupStatus === MiningSetupStatus.None && !config.miningBotAccountPreviousHistory" />
    <SetupInstalling v-else-if="config.miningSetupStatus === MiningSetupStatus.Installing" />
    <SetupChecklist v-else-if="config.miningSetupStatus === MiningSetupStatus.Checklist || (config.miningSetupStatus === MiningSetupStatus.Finished && !config.serverDetails.ipAddress)" />
    <template v-else-if="config.miningSetupStatus === MiningSetupStatus.Finished">
      <Dashboard v-if="bot.isReady || config.isServerInstalling" />
      <StartingBot v-else />
    </template>
    <SyncingOverlay v-if="bot.isSyncing" />
    <MiningCapitalOverlay :isOpen="isCapitalOpen" @close="isCapitalOpen = false" />
    <MiningGoalsOverlay v-if="isGoalsOpen" :isOpen="true" @close="isGoalsOpen = false" />
    <WinningBidsOverlay :isOpen="isWinningBidsOpen" @close="isWinningBidsOpen = false" />
    <MiningSeatsOverlay :isOpen="isSeatsOpen" :initialView="seatsView" @close="isSeatsOpen = false" />
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import BlankSlate from './mining-screen/BlankSlate.vue';
import SetupChecklist from './mining-screen/SetupChecklist.vue';
import SetupInstalling from './mining-screen/SetupInstalling.vue';
import Dashboard from './mining-screen/Dashboard.vue';
import StartingBot from './mining-screen/StartingBot.vue';
import SyncingOverlay from '../overlays/SyncingOverlay.vue';
import MiningSeatsOverlay from '../overlays/mining/MiningSeatsOverlay.vue';
import MiningCapitalOverlay from '../overlays/mining/MiningCapitalOverlay.vue';
import MiningGoalsOverlay from '../overlays/mining/MiningGoalsOverlay.vue';
import WinningBidsOverlay from '../overlays/mining/WinningBidsOverlay.vue';
import basicEmitter from '../emitters/basicEmitter.ts';
import { getConfig } from '../stores/config.ts';
import { getBot } from '../stores/startup.ts';
import { MiningSetupStatus } from '../interfaces/IConfig.ts';

const config = getConfig();
const bot = getBot();
const isCapitalOpen = Vue.ref(false);
const isGoalsOpen = Vue.ref(false);
const isWinningBidsOpen = Vue.ref(false);
const isSeatsOpen = Vue.ref(false);
const seatsView = Vue.ref<'working' | 'completed'>('working');

function openCapital() {
  isCapitalOpen.value = true;
}

function openGoals() {
  isGoalsOpen.value = true;
}

function openSeats(view: 'working' | 'completed' = 'working') {
  seatsView.value = view;
  isSeatsOpen.value = true;
}

function openWinningBids() {
  isWinningBidsOpen.value = true;
}

basicEmitter.on('openMiningCapitalOverlay', openCapital);
basicEmitter.on('openMiningGoalsOverlay', openGoals);
basicEmitter.on('openMiningSeatsOverlay', openSeats);
basicEmitter.on('openMiningWinningBidsOverlay', openWinningBids);

Vue.onBeforeUnmount(() => {
  basicEmitter.off('openMiningCapitalOverlay', openCapital);
  basicEmitter.off('openMiningGoalsOverlay', openGoals);
  basicEmitter.off('openMiningSeatsOverlay', openSeats);
  basicEmitter.off('openMiningWinningBidsOverlay', openWinningBids);
});
</script>
