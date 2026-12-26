<!-- prettier-ignore -->
<template>
  <PopoverRoot v-model:open="isOpen">
    <PopoverTrigger ref="trigger" type="button" class="inline-flex appearance-none bg-transparent p-0 text-left focus:outline-none">
      <slot>
        <span class="text-argon-600/50 hover:text-argon-600 cursor-pointer">View bot status</span>
      </slot>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent
        @openAutoFocus="onAutoFocus"
        @closeAutoFocus="onAutoFocus"
        :side="props.position"
        align="center"
        :sideOffset="10"
        :collisionPadding="24"
        :avoidCollisions="true"
        :style="floatingZIndex"
        class="group relative w-140 max-w-[var(--reka-popover-content-available-width)] rounded-lg border border-gray-300 bg-white text-left text-base shadow-lg"
      >
        <PopoverPanelArrow />
        <div ref="content" class="px-5 pt-4 pb-3 text-slate-700">
          <h2 class="pb-4 text-2xl font-bold">Bot Status</h2>
          <dl class="grid grid-cols-2 gap-x-6 gap-y-3">
            <dt class="text-gray-500">Operational</dt>
            <dd>
              <template v-if="isRefreshing">Checking…</template>
              <template v-else-if="refreshError">Unknown</template>
              <template v-else-if="state?.serverError">Needs attention</template>
              <template v-else-if="state?.isReady">Yes</template>
              <template v-else-if="state?.isSyncing">Waiting for sync</template>
              <template v-else>Starting</template>
            </dd>

            <dt class="text-gray-500">Sync</dt>
            <dd>
              <template v-if="isRefreshing">Checking…</template>
              <template v-else-if="refreshError">Unknown</template>
              <template v-else-if="state?.isSyncing">Catching up</template>
              <template v-else-if="state?.isReady">Up to date</template>
              <template v-else>Waiting for the bot</template>
            </dd>

            <dt class="text-gray-500">Synced through</dt>
            <dd class="font-mono font-light">
              <template v-if="state && 'lastProcessedBlockNumber' in state">Block #{{ numeral(state.lastProcessedBlockNumber).format('0,0') }}</template>
              <template v-else>--</template>
            </dd>

            <dt class="text-gray-500">Last activity</dt>
            <dd class="font-mono font-light">
              <CountupClock as="span" :time="state && 'botLastActiveDate' in state ? dayjs(state.botLastActiveDate) : null" v-slot="{ hours, minutes, seconds, isNull }">
                <template v-if="isNull">--</template>
                <template v-else-if="hours">{{ hours }}h ago</template>
                <template v-else-if="minutes">{{ minutes }}m ago</template>
                <template v-else>{{ seconds }}s ago</template>
              </CountupClock>
            </dd>
          </dl>
          <p v-if="refreshError" role="alert" class="mt-3 text-argon-error">{{ refreshError }}</p>
          <p v-else-if="state?.serverError" role="alert" class="mt-3 text-argon-error">{{ state.serverError }}</p>
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { raceWithTimeout, type IBotState, type IBotStateStarting } from '@argonprotocol/apps-core';
import CountupClock from '../components/CountupClock.vue';
import PopoverPanelArrow from '../components/PopoverPanelArrow.vue';
import numeral from '../lib/numeral.ts';
import { getBot } from '../stores/startup.ts';
import { useFloatingZIndex } from './helpers/OverlayZIndex.ts';
import { useHoverPopover } from './helpers/useHoverPopover.ts';

const props = withDefaults(defineProps<{ position?: 'left' | 'right' | 'top'; hover?: boolean }>(), {
  position: 'top',
});
const bot = getBot();
const floatingZIndex = useFloatingZIndex();

const isOpen = Vue.ref(false);
const state = Vue.shallowRef<IBotState | IBotStateStarting | null>(bot.state);
const isRefreshing = Vue.ref(false);
const refreshError = Vue.ref('');
const { trigger, content, onAutoFocus } = useHoverPopover(isOpen, () => props.hover);

Vue.watch(isOpen, open => {
  if (open) void refreshStatus();
});

async function refreshStatus() {
  if (isRefreshing.value) return;
  isRefreshing.value = true;
  refreshError.value = '';
  try {
    state.value = await raceWithTimeout(
      bot.getClient().then(client => client.fetch('/state')),
      15_000,
      () => {
        throw new Error('Bot status request timed out.');
      },
    );
  } catch {
    refreshError.value = 'Could not verify the bot’s current status. Last reported block and activity are shown.';
  } finally {
    isRefreshing.value = false;
  }
}
</script>
