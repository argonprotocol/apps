<template>
  <PopoverRoot v-model:open="isOpen">
    <PopoverTrigger
      ref="trigger"
      type="button"
      class="inline-flex appearance-none bg-transparent p-0 text-left focus:outline-none"
    >
      <slot>
        <span
          class="border-argon-300 text-argon-600 hover:bg-argon-50/40 hover:border-argon-600 mt-10 cursor-pointer rounded border px-7 py-2 text-center text-lg font-bold whitespace-nowrap transition-all duration-300"
        >
          View Bitcoin Blocks
        </span>
      </slot>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent
        @openAutoFocus="onAutoFocus"
        @closeAutoFocus="onAutoFocus"
        as="div"
        :side="popoverSide"
        align="center"
        :sideOffset="10"
        :collisionPadding="24"
        :avoidCollisions="true"
        :style="floatingZIndex"
        class="group relative h-140 w-150 rounded-lg border border-gray-300 bg-white text-center text-lg font-bold shadow-lg"
      >
        <PopoverPanelArrow />
        <div ref="content" class="flex h-full max-w-full flex-col px-6 pt-4 pb-2 text-base">
          <h2 class="mb-2 text-left text-2xl font-bold">Recent Bitcoin Blocks</h2>
          <table class="text-md w-full max-w-full grow font-mono">
            <thead>
              <tr class="text-md table-fixed text-left text-gray-500">
                <th class="w-[20%] border-b border-slate-400/30 py-2 pl-1">Block</th>
                <th class="w-[40%] border-b border-slate-400/30 py-2">Time</th>
                <th class="w-[25%] border-b border-slate-400/30 py-2">Transactions</th>
                <th class="w-[20%] border-b border-slate-400/30 py-2 pr-3 text-right">Size</th>
              </tr>
            </thead>
            <tbody class="text-left font-light">
              <tr v-for="block in blocks" :key="block.height" class="text-gray-500">
                <td class="border-t border-slate-400/30 text-left">
                  {{ numeral(block.height).format('0,0') }}
                </td>
                <td class="border-t border-slate-400/30 text-left">
                  {{ dayjs(block.time * 1000).fromNow() }}
                </td>
                <td class="border-t border-slate-400/30 text-left">{{ numeral(block.nTx).format('0,0') }}</td>
                <td class="relative border-t border-slate-400/30 text-right">
                  {{ numeral(block.size / (1024 * 1024)).format('0,0.[0]') }} MB
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="!blocks.length" class="flex grow flex-col items-center justify-center pt-8">
            <span>
              <img src="/mining.gif" class="relative -left-1 inline-block w-16 opacity-20" />
            </span>
            <div class="mt-5 flex flex-col items-center opacity-30">
              <div class="text-lg font-bold">No Blocks Have Been Mined</div>
              <div>(miners are actively working on first block)</div>
            </div>
          </div>
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<script setup lang="ts">
import { type IBitcoinBlockMeta } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { WatchHandle } from 'vue';
import numeral from '../lib/numeral.ts';
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import dayjs from 'dayjs';
import { getMyMiningSeats } from '../stores/myMiningSeats.ts';
import { getBot } from '../stores/startup.ts';
import { getConfig } from '../stores/config.ts';
import PopoverPanelArrow from '../components/PopoverPanelArrow.vue';
import { useFloatingZIndex } from './helpers/OverlayZIndex.ts';
import { useHoverPopover } from './helpers/useHoverPopover.ts';

const myMiningSeats = getMyMiningSeats();
const bot = getBot();
const config = getConfig();
const floatingZIndex = useFloatingZIndex();

const blocks = Vue.ref<IBitcoinBlockMeta[]>([]);

const props = withDefaults(
  defineProps<{
    position?: 'left' | 'right' | 'top';
    hover?: boolean;
  }>(),
  {
    position: 'top',
  },
);

const isOpen = Vue.ref(false);
const { trigger, content, onAutoFocus } = useHoverPopover(isOpen, () => props.hover);
Vue.watch(isOpen, onOpen);

const popoverSide = Vue.computed(() => {
  if (props.position === 'left') {
    return 'left';
  }

  return props.position === 'right' ? 'right' : 'top';
});

async function onOpen(open: boolean) {
  if (open) {
    await load();
  } else {
    unload();
  }
}

let lastBlockNumber = 0;
let watcher: WatchHandle | undefined;
let loadGeneration = 0;

async function load() {
  const generation = ++loadGeneration;
  if (!config.isServerInstalled) {
    blocks.value = [];
    return;
  }
  const client = await bot.getClient();
  const latestBlocks = await client.fetch('/bitcoin-recent-blocks');
  if (generation !== loadGeneration) return;
  blocks.value = latestBlocks;
  watcher = Vue.watch(
    myMiningSeats.serverState,
    async value => {
      if (value.bitcoinLocalNodeBlockNumber === lastBlockNumber) {
        return;
      }
      lastBlockNumber = value.bitcoinLocalNodeBlockNumber;
      const latestBlocks = await client.fetch('/bitcoin-recent-blocks');
      if (generation === loadGeneration) blocks.value = latestBlocks;
    },
    { deep: true },
  );
}

function unload() {
  loadGeneration += 1;
  watcher?.stop();
  watcher = undefined;
}

Vue.onBeforeUnmount(unload);
</script>
