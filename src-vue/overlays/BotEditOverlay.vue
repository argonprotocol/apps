<template>
  <DialogRoot :open="isOpen">
    <DialogPortal>
      <DialogOverlay asChild>
        <BgOverlay :style="{ zIndex: overlayZIndex.backdropZIndex }" @close="cancelOverlay" />
      </DialogOverlay>
      <DialogContent
        asChild
        @escapeKeyDown.prevent="cancelOverlay"
        :aria-describedby="undefined"
        :style="{ zIndex: overlayZIndex.contentZIndex }"
      >
        <div
          :ref="draggable.setModalRef"
          :style="{
            top: `calc(50% + ${draggable.modalPosition.y}px)`,
            left: `calc(50% + ${draggable.modalPosition.x}px)`,
            transform: 'translate(-50%, -50%)',
          }"
          class="BotEditOverlay absolute flex max-h-11/12 w-9/12 max-w-5xl flex-col rounded-lg border border-black/30 bg-white text-left shadow-xl focus:outline-none"
        >
          <header
            @mousedown="draggable.onMouseDown($event)"
            :style="{ cursor: draggable.isDragging ? 'grabbing' : 'grab' }"
            class="mx-3 flex shrink-0 items-center justify-between border-b border-slate-300 px-4 py-5 text-gray-600"
          >
            <DialogTitle as="h2" class="text-3xl font-bold">Edit Bot Settings</DialogTitle>
            <button
              type="button"
              NotDraggable
              aria-label="Close mining configuration"
              :disabled="isSaving"
              @click="cancelOverlay"
              class="cursor-pointer rounded-md p-1 text-gray-500 hover:bg-slate-100"
            >
              <XMarkIcon class="h-6 w-6" />
            </button>
          </header>

          <div v-if="isOpen && isLoaded" class="min-h-0 grow overflow-y-auto">
            <BotSettings v-model:isFormValid="isFormValid" :inert="isSaving" @update:data="updateCapitalRequirements" />
          </div>
          <div v-else-if="loadError" class="flex grow flex-col items-center justify-center gap-4 px-8 text-center">
            <p role="alert" class="text-red-700">{{ loadError }}</p>
            <button
              type="button"
              class="cursor-pointer rounded-md border border-slate-300 px-4 py-1 font-bold text-slate-600"
              @click="loadRules"
            >
              Try Again
            </button>
          </div>
          <div v-else class="flex grow items-center justify-center">Loading...</div>

          <p v-if="savingError" role="alert" class="mx-7 mb-3 text-red-700">{{ savingError }}</p>
          <footer class="mx-3 flex shrink-0 items-center justify-end gap-4 border-t border-slate-300 px-3 py-4">
            <ActiveBidsOverlayButton v-if="isOpen && isSetup" :loadFromMainchain="true" class="mr-auto">
              <span class="text-argon-600/70 cursor-pointer">Show Existing Mining Bids</span>
            </ActiveBidsOverlayButton>
            <button
              type="button"
              @click="cancelOverlay"
              :disabled="isSaving"
              class="w-40 cursor-pointer rounded-md border border-slate-400 bg-slate-200 px-7 py-2 text-lg text-slate-600 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              @click="saveRules"
              :disabled="!isLoaded || isSaving || !isFormValid"
              class="bg-argon-button w-48 cursor-pointer rounded-md px-7 py-2 text-lg font-bold text-white disabled:opacity-50"
            >
              <span v-if="isSaving">Saving...</span>
              <span v-else>Save</span>
            </button>
          </footer>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { XMarkIcon } from '@heroicons/vue/24/outline';
import { useBasics } from '../stores/basics.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import BgOverlay from '../components/BgOverlay.vue';
import BotSettings from '../components/BotSettings.vue';
import ActiveBidsOverlayButton from './ActiveBidsOverlayButton.vue';
import Draggable from './helpers/Draggable.ts';
import { provideOverlayContentZIndex, useOverlayZIndex } from './helpers/OverlayZIndex.ts';
import { useMiningBiddingRules } from './helpers/useMiningBiddingRules.ts';

const basics = useBasics();
const isOpen = Vue.toRef(basics, 'miningSettingsIsOpen');
const draggable = Vue.reactive(new Draggable());
const overlayZIndex = useOverlayZIndex(() => isOpen.value);
provideOverlayContentZIndex(Vue.toRef(overlayZIndex, 'contentZIndex'));

const {
  isSetup,
  isLoaded,
  isSaving,
  isFormValid,
  loadError,
  savingError,
  startEditing,
  loadRules,
  cancelOverlay,
  saveRules,
  updateCapitalRequirements,
} = useMiningBiddingRules({
  isOpen,
  onClose: () => {
    isOpen.value = false;
  },
});

function openOverlay() {
  if (isOpen.value) return;
  isOpen.value = true;
  startEditing();
}

basicEmitter.on('openBotEditOverlay', openOverlay);
Vue.onUnmounted(() => {
  basicEmitter.off('openBotEditOverlay', openOverlay);
  isOpen.value = false;
});
</script>
