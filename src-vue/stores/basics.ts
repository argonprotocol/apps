import * as Vue from 'vue';
import { defineStore } from 'pinia';
import type { IMiningFrameDetail } from '@argonprotocol/apps-core';

export const useBasics = defineStore('basics', () => {
  const overlayIsOpen = Vue.ref(false);
  const miningSettingsIsOpen = Vue.ref(false);
  // Presentation snapshot of the dashboard's existing auction reads; opening settings performs no extra reads.
  const miningAuction = Vue.shallowRef<
    Pick<IMiningFrameDetail, 'frameId' | 'auctionCloseTick' | 'expectedAuctionCloseTick'> & {
      lowestBidMicrogons: bigint | null;
    }
  >();

  return {
    overlayIsOpen,
    miningSettingsIsOpen,
    miningAuction,
  };
});
