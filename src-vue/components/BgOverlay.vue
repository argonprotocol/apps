<!-- prettier-ignore -->
<template>
  <div :class="[roundedClass]" class="absolute top-0 left-0 w-full h-full overflow-hidden pointer-events-none">
    <div
      v-if="enableTopBar || blurContent"
      :class="[
        roundedTopClass,
        blurContent ? 'pointer-events-auto' : 'pointer-events-none',
      ]"
      class="absolute top-0 left-0 w-full h-14 bg-black/40"
      data-tauri-drag-region
    >
      <div
        v-if="showWindowControls"
        class="pointer-events-none absolute top-0 left-0 flex min-h-14 w-full flex-row items-center"
      >
        <div @click.stop class="pointer-events-auto relative top-px flex flex-row items-center">
          <WindowControls />
        </div>
      </div>
    </div>
    <div
      @click="emitClose"
      @pointerdown="handlePointerDown"
      @pointermove="handlePointerMove"
      class="absolute bg-black/40 pointer-events-auto"
      :class="[
        enableTopBar || blurContent ? 'top-14 bottom-0 inset-x-0' : 'inset-0',
        enableTopBar || blurContent ? roundedBottomClass : roundedClass,
        blurContent ? 'backdrop-blur-xs' : '',
      ]"
      data-testid="BgOverlay.close()"
      data-tauri-drag-region
    >
      <div
        v-if="showWindowControls && !(enableTopBar || blurContent)"
        class="pointer-events-none absolute top-0 left-0 flex min-h-14 w-full flex-row items-center"
      >
        <div @click.stop class="pointer-events-auto relative top-px flex flex-row items-center">
          <WindowControls />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import WindowControls from '../tauri-controls/WindowControls.vue';

const props = withDefaults(
  defineProps<{
    showWindowControls?: boolean;
    enableTopBar?: boolean;
    blurContent?: boolean;
    rounded?: 'none' | 'sm' | 'md' | 'lg';
  }>(),
  {
    showWindowControls: true,
    enableTopBar: false,
    rounded: 'lg',
  },
);

const roundedClass = Vue.computed(() => {
  return props.rounded === 'none' ? '' : `rounded-${props.rounded}`;
});

const roundedTopClass = Vue.computed(() => {
  return props.rounded === 'none' ? '' : `rounded-t-${props.rounded}`;
});

const roundedBottomClass = Vue.computed(() => {
  return props.rounded === 'none' ? '' : `rounded-b-${props.rounded}`;
});

const emit = defineEmits(['close']);
const DRAG_THRESHOLD = 5;

let dragStartX = 0;
let dragStartY = 0;
let wasDragged = false;

function emitClose(e: MouseEvent) {
  if (wasDragged) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  emit('close');
}

function handlePointerDown(e: PointerEvent) {
  dragStartX = e.screenX;
  dragStartY = e.screenY;
  wasDragged = false;
}

function handlePointerMove(e: PointerEvent) {
  if (Math.abs(e.screenX - dragStartX) > DRAG_THRESHOLD || Math.abs(e.screenY - dragStartY) > DRAG_THRESHOLD) {
    wasDragged = true;
  }
}
</script>
