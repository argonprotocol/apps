<template>
  <TooltipProvider :disableHoverableContent="true" :delayDuration="0">
    <TooltipRoot v-slot="{ open }">
      <TooltipTrigger as-child>
        <button
          type="button"
          :aria-label="`${assetName} below target`"
          aria-haspopup="dialog"
          :aria-describedby="open ? contentId : undefined"
          class="focus-visible:outline-argon-600 absolute -top-1.5 left-1/2 z-10 -translate-x-1/2 cursor-pointer rounded-sm bg-white text-slate-900 hover:shadow-lg focus-visible:outline-2 focus-visible:outline-offset-2"
          @click.stop="emit('click')"
        >
          <AlertIcon class="size-6" aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipPortal>
        <div class="pointer-events-none contents">
          <TooltipContent
            :id="contentId"
            data-stabilization-alert
            role="tooltip"
            side="top"
            :sideOffset="8"
            :collisionPadding="16"
            :style="floatingZIndex"
            class="pointer-events-none! w-xs rounded-md border border-gray-800/20 bg-white px-4 py-3 text-left text-base leading-5.5 text-gray-600 shadow-xl"
          >
            <slot />
            <TooltipArrow :width="27" :height="15" class="-mt-px fill-white stroke-gray-800/20 stroke-[0.5px]" />
          </TooltipContent>
        </div>
      </TooltipPortal>
    </TooltipRoot>
  </TooltipProvider>
</template>

<script setup lang="ts">
import { useId } from 'vue';
import { TooltipArrow, TooltipContent, TooltipPortal, TooltipProvider, TooltipRoot, TooltipTrigger } from 'reka-ui';
import AlertIcon from '../../assets/alert.svg?component';
import { useFloatingZIndex } from '../../overlays/helpers/OverlayZIndex.ts';

defineProps<{ assetName: string }>();
const emit = defineEmits<{ click: [] }>();

const contentId = useId();
const floatingZIndex = useFloatingZIndex();
</script>
