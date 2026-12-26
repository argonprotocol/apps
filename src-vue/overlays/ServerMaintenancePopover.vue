<template>
  <PopoverRoot v-model:open="isOpen">
    <PopoverTrigger ref="trigger" @click.capture.stop="pinOpen" as-child>
      <slot />
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent
        @openAutoFocus="onAutoFocus"
        @closeAutoFocus="onAutoFocus"
        side="bottom"
        :sideOffset="10"
        :collisionPadding="24"
        :style="floatingZIndex"
        class="relative w-120 max-w-[var(--reka-popover-content-available-width)] rounded-lg border border-gray-300 bg-white text-left text-slate-700 shadow-lg"
      >
        <PopoverPanelArrow />
        <PopoverClose
          v-if="isPinned"
          aria-label="Close update details"
          class="hover:text-argon-600 focus-visible:outline-argon-600 absolute top-2 right-2 inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-slate-400 focus-visible:outline-2"
        >
          <XMarkIcon class="size-4" />
        </PopoverClose>
        <div ref="content" class="p-4">
          <ServerMaintenancePanel
            @pin="pinOpen"
            @troubleshoot="
              isOpen = false;
              emit('troubleshoot');
            "
            @replace="
              isOpen = false;
              emit('replace');
            "
          />
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { PopoverClose, PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { XMarkIcon } from '@heroicons/vue/24/outline';
import PopoverPanelArrow from '../components/PopoverPanelArrow.vue';
import ServerMaintenancePanel from '../components/ServerMaintenancePanel.vue';
import { useFloatingZIndex } from './helpers/OverlayZIndex.ts';
import { useHoverPopover } from './helpers/useHoverPopover.ts';

const emit = defineEmits<{ troubleshoot: []; replace: [] }>();
const isOpen = Vue.ref(false);
const floatingZIndex = useFloatingZIndex();
const { trigger, content, onAutoFocus, pinOpen, isPinned } = useHoverPopover(isOpen, () => true);
</script>
