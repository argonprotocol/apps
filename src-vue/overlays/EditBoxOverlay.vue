<!-- prettier-ignore -->
<template>
  <div
    ref="modalElem"
    class="absolute bg-white border border-slate-500/60 rounded-md shadow-lg text-base"
    :style="[positionStyle, editBoxZIndex, { cursor: isDragging ? 'grabbing' : 'default' }]"
  >
    <div class="flex flex-col">
      <div class="flex flex-row items-center justify-center text-xl font-bold font-sans text-argon-600/70 mx-2 text-center border-b border-slate-400/30 select-none">
        <ChevronLeftIcon v-if="previousId" class="w-5 h-5 text-argon-600/70 cursor-pointer opacity-50 hover:opacity-100" @click="goToPrevious" />
        <span @mousedown="onDragStart" class="grow pt-4 pb-1 cursor-grab">{{ titles[id as keyof typeof titles] }}</span>
        <ChevronRightIcon v-if="nextId" class="w-5 h-5 text-argon-600/70 cursor-pointer opacity-50 hover:opacity-100" @click="toToNext" />
      </div>

      <div class="flex flex-col grow text-md px-5 mt-4">

        <VaultBtcLockingFees v-if="id === 'btcLockingFees'" @update:data="updateData" ref="editorInstance" />
      </div>

      <div v-if="shouldHideSaveButton" class="flex flex-row justify-end pb-3 pr-3 space-x-3 mt-5 mx-2 border-t border-slate-400/50 pt-3">
        <button @click="cancelOverlay" class="text-slate-800/70 border border-slate-400 px-3 rounded-md cursor-pointer">Close</button>
      </div>
      <div v-else class="flex flex-row justify-end pb-3 pr-3 space-x-3 mt-5 mx-2 border-t border-slate-400/50 pt-3">
        <button @click="cancelOverlay" class="text-slate-800/70 border border-slate-400 px-3 rounded-md cursor-pointer">Cancel</button>
        <button @click="saveOverlay" class="text-white bg-argon-button border border-argon-600 px-3 rounded-md cursor-pointer">{{ saveButtonLabel }}</button>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import * as Vue from 'vue';

export interface IEditBoxChildExposed {
  beforeSave?: (stopSaveFn: () => void) => void | Promise<void>;
  beforeCancel?: (stopCancelFn: () => void) => void | Promise<void>;
  saveButtonLabel?: Vue.Ref<string>;
  shouldHideSaveButton?: Vue.Ref<boolean>;
  isAlertShowing?: Vue.Ref<boolean>;
}

export type IEditBoxOverlayTypeForVaulting = 'btcLockingFees';

export type IEditBoxOverlayType = IEditBoxOverlayTypeForVaulting;
</script>

<script setup lang="ts">
import VaultBtcLockingFees from './edit-box/VaultBtcLockingFees.vue';
import { ChevronLeftIcon, ChevronRightIcon } from '@heroicons/vue/24/outline';
import { getConfig } from '../stores/config.ts';
import { JsonExt } from '@argonprotocol/apps-core';
import type { IConfig } from '../interfaces/IConfig.ts';
import { useFloatingZIndex } from './helpers/OverlayZIndex.ts';

const props = defineProps<{
  id: IEditBoxOverlayType;
  position?: { top?: number; left?: number; width?: number };
  previousId?: IEditBoxOverlayType;
  nextId?: IEditBoxOverlayType;
}>();

const emit = defineEmits<{
  (e: 'close', id: IEditBoxOverlayType): void;
  (e: 'update:data'): void;
  (e: 'goTo', id: IEditBoxOverlayType | undefined): void;
}>();

const config = getConfig();
const editBoxZIndex = useFloatingZIndex(2);

const editorInstance = Vue.ref<IEditBoxChildExposed | null>(null);
const saveButtonLabel = Vue.ref('Save');
const shouldHideSaveButton = Vue.ref(false);

const previousVaultSetup = JsonExt.stringify(config.vaultSetup);
let lastBoundingClientRect: DOMRect | null = null;

const titles = {

  btcLockingFees: 'Bitcoin Locking Fees',
};

// --- Draggable Modal Logic ---
const hasDragged = Vue.ref(false);
const isDragging = Vue.ref(false);
const dragStart = Vue.ref({ x: 0, y: 0 });
const mouseStart = Vue.ref({ x: 0, y: 0 });
const modalElem = Vue.ref<HTMLElement | null>(null);

// Reactive position that can be mutated during dragging
const currentPosition = Vue.ref({ top: 0, left: 0, width: 0 });

// Initialize position from props
Vue.watchEffect(() => {
  if (props.position) {
    currentPosition.value = calculatePropsPosition();
  }
});

function calculatePropsPosition() {
  return {
    top: (props.position?.top || 0) - 22,
    left: (props.position?.left || 0) - 22,
    width: (props.position?.width || 0) + 44,
  };
}

const positionStyle = Vue.computed(() => {
  return {
    top: `${currentPosition.value.top}px`,
    left: `${currentPosition.value.left}px`,
    width: `${currentPosition.value.width}px`,
  };
});

function updateData() {
  emit('update:data');
}

async function cancelOverlay(e?: MouseEvent) {
  let stopCancel = false;
  let stopCancelFn = () => {
    stopCancel = true;
  };
  await editorInstance.value?.beforeCancel?.(stopCancelFn);
  if (stopCancel) return;

  if (props.id === 'btcLockingFees') {
    const { btcFlatFee, btcPctFee } = JsonExt.parse<IConfig['vaultSetup']>(previousVaultSetup);
    Object.assign(config.vaultSetup, { btcFlatFee, btcPctFee });
  }
  emit('close', props.id);
  e?.preventDefault();
  e?.stopPropagation();
}

function goToPrevious() {
  emit('goTo', props.previousId);
}

function toToNext() {
  emit('goTo', props.nextId);
}

async function saveOverlay() {
  let stopSave = false;
  let stopSaveFn = () => {
    stopSave = true;
  };
  await editorInstance.value?.beforeSave?.(stopSaveFn);
  if (stopSave) return;

  emit('close', props.id);
}

function handleKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    cancelOverlay();
  }
}

function onDragStart(e: MouseEvent) {
  console.log('drag start');
  isDragging.value = true;
  hasDragged.value = true;
  mouseStart.value = { x: e.clientX, y: e.clientY };
  dragStart.value = { x: currentPosition.value.left, y: currentPosition.value.top };
  window.addEventListener('mousemove', onDragMove);
  window.addEventListener('mouseup', onDragEnd);
}

function constrainToViewport(x: number, y: number): { x: number; y: number } {
  if (!modalElem.value || !modalElem.value.parentElement) return { x, y };

  const rect = modalElem.value.getBoundingClientRect();
  const parentRect = modalElem.value.parentElement.getBoundingClientRect();
  // get position relative to viewport

  const modalWidth = rect.width;
  const modalHeight = rect.height;

  const padding = 10;

  // Constrain the modal to stay within viewport bounds with padding
  // Boundaries relative to the parent container
  const maxX = parentRect.width - modalWidth - padding;
  const maxY = parentRect.height - modalHeight - padding;

  return {
    x: Math.max(padding, Math.min(maxX, x)),
    y: Math.min(maxY, y),
  };
}

function onDragMove(e: MouseEvent) {
  if (!isDragging.value) return;
  const dx = e.clientX - mouseStart.value.x;
  const dy = e.clientY - mouseStart.value.y;

  let newX = dragStart.value.x + dx;
  let newY = dragStart.value.y + dy;

  const constrained = constrainToViewport(newX, newY);
  currentPosition.value.left = constrained.x;
  currentPosition.value.top = constrained.y;
}

function onDragEnd() {
  isDragging.value = false;
  window.removeEventListener('mousemove', onDragMove);
  window.removeEventListener('mouseup', onDragEnd);
}

function handleResize(boundingClientRect: DOMRect) {
  const heightDiff = boundingClientRect.height - (lastBoundingClientRect?.height || 0);
  if (!hasDragged.value && heightDiff < 0) {
    const newTop = currentPosition.value.top + -heightDiff;
    const propsPosition = calculatePropsPosition();
    return {
      x: currentPosition.value.left,
      y: Math.min(newTop, propsPosition.top),
    };
  }
  return constrainToViewport(currentPosition.value.left, currentPosition.value.top);
}

const observer = new ResizeObserver(checkForCollisions);

function checkForCollisions() {
  if (!modalElem.value) return;
  const boundingClientRect = modalElem.value.getBoundingClientRect();
  const constrained = handleResize(boundingClientRect);
  // Update position if it was constrained
  if (constrained.x !== currentPosition.value.left || constrained.y !== currentPosition.value.top) {
    currentPosition.value.left = constrained.x;
    currentPosition.value.top = constrained.y;
  }

  lastBoundingClientRect = boundingClientRect;
}

Vue.watch(
  () => editorInstance.value?.saveButtonLabel,
  label => {
    saveButtonLabel.value = label || 'Save';
  },
);

Vue.watch(
  () => editorInstance.value?.shouldHideSaveButton,
  value => {
    shouldHideSaveButton.value = value || false;
  },
);

Vue.watch(
  () => editorInstance.value?.isAlertShowing,
  () => {
    requestAnimationFrame(() => checkForCollisions());
  },
);

Vue.onMounted(() => {
  if (modalElem.value) {
    observer.observe(modalElem.value);
  }
});

Vue.onBeforeMount(async () => {
  window.addEventListener('keydown', handleKeydown);
});

Vue.onBeforeUnmount(() => {
  if (observer && modalElem.value) {
    observer.unobserve(modalElem.value);
  }
  window.removeEventListener('keydown', handleKeydown);
});
</script>
