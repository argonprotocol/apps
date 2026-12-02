<!-- prettier-ignore -->
<template>
  <div :data-testid="triggerTestId" ref="$el" class="relative" @click="copyContent">
    <slot></slot>
    <div
      v-if="isCopied || hasNotCopied"
      class="absolute top-0 left-0 w-full h-full transition-all duration-1000"
      :class="[isFading ? 'opacity-0 -translate-y-20' : 'opacity-100', hasNotCopied ? 'invisible' : 'visible']"
    >
      <slot name="copying"></slot>
    </div>
    <span v-if="copyFailed" role="alert" class="absolute bottom-full left-0 z-10 rounded bg-red-700 px-2 py-1 text-xs whitespace-nowrap text-white">
      Copy failed. Click to retry.
    </span>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';

const props = defineProps<{
  content: string;
  dataTestid?: string;
}>();

const triggerTestId = Vue.computed(() => {
  const target = props.dataTestid ?? 'CopyToClipboard';
  return `${target}.copyContent()`;
});

const hasNotCopied = Vue.ref(true);
const isCopied = Vue.ref(false);
const isFading = Vue.ref(false);
const copyFailed = Vue.ref(false);
const $el = Vue.ref<typeof HTMLElement>();

defineExpose({
  $el,
  copy: copyContent,
});

let fadeTimeout: ReturnType<typeof setTimeout> | undefined;
let resetTimeout: ReturnType<typeof setTimeout> | undefined;
let latestAttempt = 0;

Vue.watch(
  () => props.content,
  () => {
    latestAttempt++;
    isCopied.value = false;
    copyFailed.value = false;
  },
  { flush: 'sync' },
);

async function copyContent(event?: MouseEvent) {
  event?.stopImmediatePropagation();

  const attempt = ++latestAttempt;
  clearTimeout(fadeTimeout);
  clearTimeout(resetTimeout);

  hasNotCopied.value = false;
  isCopied.value = false;
  copyFailed.value = false;

  try {
    await navigator.clipboard.writeText(props.content);
  } catch {
    if (attempt === latestAttempt) copyFailed.value = true;
    return;
  }

  if (attempt !== latestAttempt) return;

  isCopied.value = true;
  isFading.value = false;

  fadeTimeout = setTimeout(() => {
    isFading.value = true;

    resetTimeout = setTimeout(() => {
      isCopied.value = false;
      isFading.value = false;
    }, 1000);
  }, 200);
}
</script>
