<!-- prettier-ignore -->
<template>
  <div ref="rootRef">
    <NavigationMenuItem value="frame" class="pointer-events-auto">
      <NavigationMenuTrigger
        Trigger
        class="flex h-[30px] cursor-pointer flex-row items-center justify-center overflow-hidden rounded-md border border-slate-400/50 text-[16.4px] font-semibold text-argon-600/70 hover:border-slate-400/50 hover:bg-slate-400/10 focus:outline-none data-[state=open]:border-slate-400/60 data-[state=open]:bg-slate-400/10"
      >
        <div
          class="group pointer-events-auto flex h-[30px] cursor-pointer flex-row items-center rounded-md border border-slate-400/50 px-3 font-semibold hover:border-slate-400/50 hover:bg-slate-400/10 focus:outline-none"
        >
          <Clock class="w-4 mr-2" />
          <div :data-upstream-operator="config.upstreamOperator ? '' : undefined" class="text-argon-600/70 whitespace-nowrap tabular-nums">
            <template v-if="frameClock.hours">{{ frameClock.hours }}h, </template>
            {{ frameClock.minutes }}m, {{ frameClock.seconds }}s
          </div>
        </div>
      </NavigationMenuTrigger>

      <NavigationMenuContent
        class="data-[motion=from-start]:animate-enterFromLeft data-[motion=from-end]:animate-enterFromRight data-[motion=to-start]:animate-exitToLeft data-[motion=to-end]:animate-exitToRight absolute top-0 left-0 w-full sm:w-auto"
      >
        <div class="w-120 bg-argon-menu-bg flex shrink flex-col rounded p-1 text-base text-gray-900 shadow-lg ring-1 ring-gray-900/20">
          <div class="p-4 font-light">
            <h3 class="mb-2 font-bold">Time Until Next Frame</h3>
            <p>
              The current frame is expected to roll over on
              <strong class="font-semibold">{{ dayjs(frameClock.rolloverAt).format('MMMM D [at] h:mm:ss A') }}</strong>
              (your local time). Each frame counts as one day for mining and earnings.
            </p>
          </div>
        </div>
      </NavigationMenuContent>
    </NavigationMenuItem>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import Clock from '../assets/clock.svg';
import { useTimestamp } from '@vueuse/core';
import { NavigationMenuContent, NavigationMenuItem, NavigationMenuTrigger } from 'reka-ui';
import { getConfig } from '../stores/config.ts';
import { getElapsedTime } from '../lib/ElapsedTime.ts';
import { TICK_MILLIS } from '../lib/Env.ts';
import { getMiningFrames } from '../stores/mainchain.ts';

const config = getConfig();

const rootRef = Vue.ref<HTMLElement>();

const miningFrames = getMiningFrames();
const now = useTimestamp({ interval: 1_000 });
const frameClock = Vue.computed(() => {
  const frameEndTime = (miningFrames.getTickEnd(miningFrames.currentFrameId) + 1) * TICK_MILLIS;
  return {
    ...getElapsedTime(Math.floor((frameEndTime - now.value) / 1_000)),
    rolloverAt: frameEndTime,
  };
});

// Expose the root element to parent components
defineExpose({
  $el: rootRef,
});
</script>

<style scoped>
@reference "../main.css";

[data-reka-collection-item] {
  @apply cursor-pointer pr-3 text-right focus:outline-none;

  &[data-disabled] {
    opacity: 0.3;
    pointer-events: none;
  }
  [ItemWrapper] {
    @apply font-bold whitespace-nowrap text-gray-900;
  }
}
</style>
