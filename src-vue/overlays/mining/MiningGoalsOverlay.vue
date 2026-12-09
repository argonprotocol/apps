<template>
  <OverlayBase
    title="Mining Goals"
    :isOpen="isOpen"
    class="w-6/12 max-w-lg text-base"
    data-testid="MiningGoalsOverlay"
    @close="close"
    @pressEsc="close"
  >
    <div class="px-6 py-5 text-slate-700">
      <p class="mb-4">
        Save a personal target for how many mining seats to win. Goals do not change your bot's bidding strategy or
        capital. They're only used to provide alerts.
      </p>
      <label class="mb-1 block font-bold">Quantity to Win</label>
      <div class="grid grid-cols-3 items-center gap-2">
        <InputMenu
          v-model="draft.type"
          ariaLabel="Goal quantity type"
          :options="[
            { name: 'Min', value: 'Min' },
            { name: 'Min Percent', value: 'MinPercent' },
          ]"
        />
        <InputNumber
          v-if="draft.type === 'MinPercent'"
          v-model="draft.percent"
          :min="0"
          :max="100"
          suffix="% of Seats"
          class="w-full"
        />
        <InputNumber
          v-else
          :modelValue="draft.count"
          :min="0"
          :maxDecimals="0"
          :dragByMin="1"
          suffix=" Seats"
          class="w-full"
          @update:modelValue="draft.count = Math.round($event)"
        />
        <InputMenu
          v-model="draft.period"
          ariaLabel="Goal period"
          :options="[
            { name: 'Per Day', value: 'Day' },
            { name: 'Total', value: 'Total' },
          ]"
        />
      </div>
      <p class="mt-3 text-sm text-slate-500">Set the minimum to zero if you do not want to keep the goal.</p>
      <p v-if="error" role="alert" class="mt-3 text-red-700">{{ error }}</p>
      <footer class="mt-5 flex justify-end gap-3 border-t border-slate-300 pt-3">
        <button
          type="button"
          :disabled="isSaving"
          class="cursor-pointer rounded-md border border-slate-300 px-4 py-1 font-bold text-slate-600"
          @click="close"
        >
          Cancel
        </button>
        <button
          type="button"
          :disabled="isSaving"
          class="bg-argon-button cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:opacity-50"
          @click="save"
        >
          {{ isSaving ? 'Saving...' : 'Save Changes' }}
        </button>
      </footer>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import OverlayBase from '../OverlayBase.vue';
import InputMenu from '../../components/InputMenu.vue';
import InputNumber from '../../components/InputNumber.vue';
import { getConfig } from '../../stores/config.ts';

const props = defineProps<{ isOpen: boolean }>();
const emit = defineEmits<{ (event: 'close'): void }>();
const config = getConfig();

const draft = Vue.ref({ ...config.miningGoals });
const isSaving = Vue.ref(false);
const error = Vue.ref<string>();

function close() {
  if (!isSaving.value) emit('close');
}

async function save() {
  if (isSaving.value) return;
  isSaving.value = true;
  error.value = undefined;
  try {
    await config.saveMiningGoals({ ...draft.value });
    emit('close');
  } catch {
    error.value = 'Could not save mining goals. Please try again.';
  } finally {
    isSaving.value = false;
  }
}

Vue.watch(
  () => props.isOpen,
  isOpen => {
    if (!isOpen) return;
    draft.value = { ...config.miningGoals };
    error.value = undefined;
  },
);
</script>
