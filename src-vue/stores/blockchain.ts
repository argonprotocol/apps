import * as Vue from 'vue';
import { defineStore } from 'pinia';
import type { Dayjs } from 'dayjs';
import { getBlockWatch, getMining } from './mainchain.ts';
import { RecentBlocks } from '../lib/RecentBlocks.ts';

export type { IBlock } from '../lib/RecentBlocks.ts';

export type IActiveBid = {
  cohortId: number;
  accountId: string;
  amount: number;
  submittedAt: Dayjs;
  isMine?: boolean;
};

export const useBlockchainStore = defineStore('blockchain', () => {
  const activeMiningSeatCount = Vue.ref(0);
  const aggregatedBidCosts = Vue.ref(0n);
  const aggregatedBlockRewards = Vue.ref({ microgons: 0n, micronots: 0n });
  const recentBlocks = Vue.shallowReactive(new RecentBlocks(getBlockWatch()));

  async function updateActiveMiningSeatCount() {
    const mainchain = getMining();
    activeMiningSeatCount.value = await mainchain.fetchActiveMinersCount();
  }

  async function updateAggregateBidCosts() {
    aggregatedBidCosts.value = await getMining().fetchAggregateBidCosts();
  }

  async function updateAggregateBlockRewards() {
    aggregatedBlockRewards.value = await getMining().fetchAggregateBlockRewards();
  }

  return {
    aggregatedBidCosts,
    aggregatedBlockRewards,
    activeMiningSeatCount,
    recentBlocks,
    subscribeToBlocks: recentBlocks.subscribeToBlocks.bind(recentBlocks),
    updateAggregateBidCosts,
    updateAggregateBlockRewards,
    updateActiveMiningSeatCount,
    fetchBlocks: recentBlocks.fetchBlocks.bind(recentBlocks),
  };
});
