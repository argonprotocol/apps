<template>
  <PopoverRoot :open="isOpen" @update:open="setOpen">
    <PopoverAnchor as-child>
      <button
        ref="trigger"
        type="button"
        :aria-label="`${assetName} below target`"
        aria-haspopup="dialog"
        :aria-expanded="isOpen"
        :aria-controls="content?.id"
        class="focus-visible:outline-argon-600 absolute -top-1.5 left-1/2 z-10 -translate-x-1/2 cursor-pointer rounded-sm bg-white text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2"
        @pointerenter="openPreview"
        @pointerleave="queueClose"
        @focus="openPreview"
        @blur="queueClose"
        @click.stop="togglePinned"
        @keydown.tab="focusAction"
      >
        <AlertIcon class="size-6" aria-hidden="true" />
      </button>
    </PopoverAnchor>
    <PopoverPortal>
      <PopoverContent
        data-stabilization-alert
        :aria-label="`${assetName} below target`"
        side="bottom"
        :sideOffset="8"
        :collisionPadding="16"
        :style="floatingZIndex"
        class="w-xs rounded-md border border-gray-800/20 bg-white px-4 py-3 text-left text-base leading-5.5 text-gray-600 shadow-xl"
        @open-auto-focus="onOpenAutoFocus"
        @close-auto-focus.prevent="content = undefined"
        @pointerenter="cancelClose"
        @pointerleave="queueClose"
        @focusin="cancelClose"
        @focusout="queueClose"
        @interact-outside="onInteractOutside"
        @escape-key-down="trigger?.focus()"
        @click="closeAfterAction"
      >
        <p class="mb-2 font-bold text-slate-700">{{ assetName }} below target</p>
        <p v-if="earningsIncreasePercent !== undefined" class="text-argon-600 mb-3">
          <slot name="earningsEstimate" :percent="earningsIncreasePercent">
            Estimated
            <strong><FormattedPercent :value="earningsIncreasePercent" /></strong>
            increase in vault earnings when filled.
          </slot>
        </p>
        <p v-else class="mb-3 text-slate-500">Estimated earnings increase unavailable.</p>
        <slot />
        <PopoverPanelArrow />
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<script setup lang="ts">
import FormattedPercent from '../../components/FormattedPercent.vue';
import * as Vue from 'vue';
import { PopoverAnchor, PopoverContent, PopoverPortal, PopoverRoot } from 'reka-ui';
import AlertIcon from '../../assets/alert.svg?component';
import PopoverPanelArrow from '../../components/PopoverPanelArrow.vue';
import { useFloatingZIndex } from '../../overlays/helpers/OverlayZIndex.ts';

defineProps<{
  assetName: string;
  earningsIncreasePercent?: number;
}>();

const trigger = Vue.ref<HTMLButtonElement>();
const content = Vue.ref<HTMLElement>();
const floatingZIndex = useFloatingZIndex();
const isOpen = Vue.ref(false);
const isPinned = Vue.ref(false);
let closeTimer: ReturnType<typeof setTimeout> | undefined;

Vue.onBeforeUnmount(cancelClose);

function setOpen(open: boolean) {
  cancelClose();
  isOpen.value = open;
  if (!open) isPinned.value = false;
}

function openPreview() {
  cancelClose();
  isOpen.value = true;
}

function togglePinned() {
  if (isPinned.value) setOpen(false);
  else {
    setOpen(true);
    isPinned.value = true;
  }
}

function onOpenAutoFocus(event: Event) {
  event.preventDefault();
  if (event.target instanceof HTMLElement) {
    content.value = event.target.querySelector<HTMLElement>('[role="dialog"]') ?? event.target;
  }
}

function focusAction(event: KeyboardEvent) {
  if (event.shiftKey || !isOpen.value) return;
  const action = content.value?.querySelector('button');
  if (!action) return;
  event.preventDefault();
  action.focus();
}

function onInteractOutside(event: Event) {
  if (event.target instanceof Node && trigger.value?.contains(event.target)) event.preventDefault();
}

function closeAfterAction(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('button')) setOpen(false);
}

function queueClose() {
  cancelClose();
  if (isPinned.value) return;
  closeTimer = setTimeout(() => {
    if (trigger.value === document.activeElement || content.value?.contains(document.activeElement)) return;
    setOpen(false);
  }, 150);
}

function cancelClose() {
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = undefined;
}
</script>
