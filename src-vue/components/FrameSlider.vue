<template>
  <Chart
    ref="chartRef"
    :monthCount="monthCount"
    :valueForItem="valueForItem"
    :label="label"
    :fitYAxis="fitYAxis"
    @inspectFrame="emit('inspectFrame', $event)"
  >
    <template v-if="$slots.tooltipHeader" #tooltipHeader="{ item }">
      <slot name="tooltipHeader" :item="item" />
    </template>
    <template #tooltip="{ item }"><slot name="tooltip" :item="item" /></template>
  </Chart>
  <NibSlider
    v-if="!navigationDisabled"
    ref="nibSliderRef"
    position="right"
    :pos="sliderLeftPosX"
    :isActive="false"
    @pointerdown="startDrag($event)"
    @pointermove="onDrag($event)"
    @pointerup="stopDrag($event)"
  />
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import Chart from './Chart.vue';
import NibSlider from './NibSlider.vue';
import { useDebounceFn } from '@vueuse/core';
import type { IChartItem } from '../interfaces/IChartItem';

const props = defineProps<{
  chartItems: IChartItem[];
  selectedIndex?: number;
  navigationDisabled?: boolean;
  monthCount?: number;
  valueForItem?: InstanceType<typeof Chart>['$props']['valueForItem'];
  label?: string;
  fitYAxis?: boolean;
}>();

const emit = defineEmits<{
  (e: 'changedFrame', index: number, isUserAction: boolean): void;
  (e: 'inspectFrame', frameId: number | undefined): void;
}>();

let dragMeta: any = {};

const chartRef = Vue.ref<InstanceType<typeof Chart> | null>(null);
const nibSliderRef = Vue.ref<InstanceType<typeof NibSlider> | null>(null);

const isDragging = Vue.ref(false);

const sliderFrameIndex = Vue.ref(0);

const sliderLeftPosX = Vue.ref(0);

function getFrameIndex(index: number | null | undefined, itemCount = props.chartItems.length): number {
  if (!itemCount) return 0;
  return Math.min(Math.max(index ?? itemCount - 1, 0), itemCount - 1);
}

function syncFrameSliderPos(index: number | null | undefined = sliderFrameIndex.value) {
  const nextFrameIndex = getFrameIndex(index);
  const item = props.chartItems[nextFrameIndex];
  if (!item) return;

  sliderFrameIndex.value = nextFrameIndex;
  isUserNavigatingHistory = nextFrameIndex < props.chartItems.length - 1;

  const pointPosition = chartRef.value?.getPointPosition(nextFrameIndex);
  if (pointPosition?.x != null) {
    sliderLeftPosX.value = pointPosition.x;
  }
}

async function goToPrevFrame() {
  const newFrameIndex = Math.max(sliderFrameIndex.value - 1, 0);
  updateFrameSliderPos(newFrameIndex);
}

async function goToNextFrame() {
  const newFrameIndex = Math.min(sliderFrameIndex.value + 1, props.chartItems.length - 1);
  updateFrameSliderPos(newFrameIndex);
}

function startDrag(event: PointerEvent) {
  const elementLeftPos = sliderLeftPosX.value; // TODO: This is not correct
  const cursor = window.getComputedStyle(event.target as Element).cursor;
  const startX = event.clientX;

  isDragging.value = true;
  dragMeta = {
    startX,
    elemOffset: elementLeftPos - startX,
    elemLeftPos: elementLeftPos,
    startIndex: sliderFrameIndex.value,
    hasShiftKey: event.metaKey || event.shiftKey,
  };

  if (cursor === 'grab') {
    document.body.classList.add('isGrabbing');
  } else if (cursor === 'col-resize') {
    document.body.classList.add('isResizing');
  }
  document.body.classList.add('select-none');
}

function onDrag(event: PointerEvent) {
  if (!isDragging.value) return;

  const rawX = event.clientX;
  const currentX = rawX + dragMeta.elemOffset;
  const currentIndex = chartRef.value?.getItemIndexFromEvent(event, { x: currentX });

  dragMeta.wasDragged = dragMeta.wasDragged || currentIndex !== dragMeta.startIndex;

  updateFrameSliderPos(currentIndex || 0);
}

function stopDrag(event: PointerEvent) {
  isDragging.value = false;

  const rawX = event.clientX;
  const currentX = rawX + dragMeta.elemOffset;
  const currentIndex = chartRef.value?.getItemIndexFromEvent(event, { x: currentX });

  updateFrameSliderPos(currentIndex || 0);

  document.body.classList.remove('isGrabbing');
  document.body.classList.remove('isResizing');
  document.body.classList.remove('select-none');
}

let isUserNavigatingHistory = false;
let frameSyncRequestId = 0;

function updateFrameSliderPos(index: number, isUserAction = true) {
  if (props.navigationDisabled && isUserAction) return;
  if (isUserNavigatingHistory && !isUserAction) return;
  const nextFrameIndex = getFrameIndex(index);
  const item = props.chartItems[nextFrameIndex];
  if (!item) return;

  syncFrameSliderPos(nextFrameIndex);
  emit('changedFrame', nextFrameIndex, isUserAction);
}

function handleKeyDown(e: KeyboardEvent) {
  if (props.navigationDisabled) return;
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const action = e.key === 'ArrowRight' ? goToNextFrame : goToPrevFrame;
    action();
  }
}

function doResize() {
  chartRef.value?.doResize();
  void syncFrameSliderPosAfterRender();
}

const handleResize = useDebounceFn(doResize, 100, { maxWait: 250 });

async function syncFrameSliderPosAfterRender(
  index: number | null | undefined = props.selectedIndex,
  options: { emitChange?: boolean; isUserAction?: boolean } = {},
) {
  const requestId = ++frameSyncRequestId;

  await Vue.nextTick();
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
  }

  if (requestId !== frameSyncRequestId) return;

  if (options.emitChange) {
    updateFrameSliderPos(index ?? props.chartItems.length - 1, options.isUserAction ?? false);
    return;
  }

  syncFrameSliderPos(index);
}

Vue.watch(
  () => props.chartItems,
  (newItems, oldItems) => {
    chartRef.value?.reloadData(newItems);

    const hasNewLatestFrame = newItems.at(-1)?.id !== oldItems.at(-1)?.id;
    void syncFrameSliderPosAfterRender(
      props.selectedIndex ?? newItems.length - 1,
      hasNewLatestFrame ? { emitChange: true, isUserAction: false } : {},
    );
  },
  { deep: true, flush: 'post' },
);

Vue.watch(
  () => props.selectedIndex,
  selectedIndex => {
    void syncFrameSliderPosAfterRender(selectedIndex);
  },
  { flush: 'post' },
);

Vue.onMounted(() => {
  window.addEventListener('keydown', handleKeyDown);
  window.addEventListener('resize', handleResize);
  chartRef.value?.reloadData(props.chartItems);
  void syncFrameSliderPosAfterRender(props.selectedIndex);
});

Vue.onUnmounted(() => {
  window.removeEventListener('keydown', handleKeyDown);
  window.removeEventListener('resize', handleResize);
});

defineExpose({
  goToPrevFrame,
  goToNextFrame,
});
</script>
