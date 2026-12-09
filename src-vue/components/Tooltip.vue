<template>
  <TooltipProvider :disableClosingTrigger="true" :delayDuration="300">
    <TooltipRoot
      v-bind="props.open === undefined ? {} : { open: props.open }"
      @update:open="handleOpen"
      :disableClosingTrigger="true"
      :disableHoverableContent="props.followCursor"
      :disabled="props.disabled"
    >
      <TooltipTrigger
        :asChild="props.asChild || undefined"
        :reference="cursorReference"
        tooltip
        @pointermove="trackPointer"
        @pointerleave="cursorReference = undefined"
        @focus="cursorReference = undefined"
      >
        <slot />
      </TooltipTrigger>
      <TooltipPortal>
        <div class="contents" :class="{ 'pointer-events-none': props.followCursor }">
          <TooltipContent
            :side="cursorReference ? 'top' : (props.side ?? 'bottom')"
            :sideFlip="!cursorReference"
            :alignFlip="!cursorReference"
            :sideOffset="cursorReference ? 12 : -5"
            :align="cursorReference ? 'start' : 'center'"
            :alignOffset="cursorReference ? 12 : 0"
            :avoidCollisions="true"
            :collisionPadding="30"
            :style="[floatingZIndex, { width: width, maxWidth: maxWidth }]"
            :class="{ 'pointer-events-none!': props.followCursor }"
            role="tooltip"
            class="data-[state=delayed-open]:data-[side=top]:animate-slideDownAndFade data-[state=delayed-open]:data-[side=right]:animate-slideLeftAndFade data-[state=delayed-open]:data-[side=left]:animate-slideRightAndFade data-[state=delayed-open]:data-[side=bottom]:animate-slideUpAndFade text-md rounded-md border border-gray-800/20 bg-white px-4 py-3 text-left leading-5.5 text-gray-600 shadow-xl will-change-[transform,opacity] select-none"
          >
            <slot name="content">{{ content }}</slot>
            <TooltipArrow
              v-if="!cursorReference"
              :width="24"
              :height="12"
              class="fill-white stroke-gray-400/30 shadow-xl/50"
            />
          </TooltipContent>
        </div>
      </TooltipPortal>
    </TooltipRoot>
  </TooltipProvider>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import type { TooltipRootEmits, TooltipRootProps, TooltipTriggerProps } from 'reka-ui';
import { TooltipArrow, TooltipContent, TooltipPortal, TooltipProvider, TooltipRoot, TooltipTrigger } from 'reka-ui';
import { useFloatingZIndex } from '../overlays/helpers/OverlayZIndex.ts';

const props = withDefaults(
  defineProps<
    TooltipRootProps & {
      content?: string;
      side?: 'top' | 'bottom' | 'left' | 'right';
      asChild?: boolean;
      followCursor?: boolean;
      calculateWidth?: () => string | undefined;
    }
  >(),
  { open: undefined },
);
const emits = defineEmits<TooltipRootEmits>();

const width = Vue.ref('fit-content');
const maxWidth = Vue.ref();
const floatingZIndex = useFloatingZIndex();

const cursorReference = Vue.shallowRef<TooltipTriggerProps['reference']>();

function handleOpen(isOpen: boolean) {
  emits('update:open', isOpen);
  if (!isOpen) return;
  const calculatedWidth = props.calculateWidth?.();
  if (calculatedWidth) {
    width.value = calculatedWidth;
    maxWidth.value = undefined;
  } else {
    width.value = 'fit-content';
    maxWidth.value = '400px';
  }
}

function trackPointer({ clientX, clientY, pointerType }: PointerEvent) {
  if (!props.followCursor || pointerType === 'touch') return;
  cursorReference.value = {
    getBoundingClientRect: () => new DOMRect(clientX, clientY, 0, 0),
  };
}
</script>
