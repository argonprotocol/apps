<template>
  <h2
    :style="{ cursor: props.isDragging ? 'grabbing' : 'grab' }"
    class="z-20 mx-1 flex shrink-0 flex-row items-center gap-x-2.5 border-b border-slate-400/50 pt-3 pr-3 pb-2 pl-2 text-2xl font-bold text-slate-800/70 select-none"
    @mousedown="emit('dragStart', $event)"
  >
    <span class="flex grow flex-row items-center">
      <button
        v-if="props.showHome"
        type="button"
        aria-label="Back"
        NotDraggable
        class="group hover:bg-argon-100/20 flex h-8 cursor-pointer flex-row items-center rounded-md py-1 pr-2 pl-1"
        @click="back"
      >
        <BackIcon class="relative -top-0.25 w-4 cursor-pointer opacity-50 group-hover:opacity-100" />
      </button>
      <span class="min-w-0 grow text-left text-xl font-bold text-slate-800/70">
        <slot name="name">{{ props.name }}</slot>
      </span>
    </span>
    <slot v-if="!hideControls && $slots.actions" name="actions" />
    <template v-else-if="!hideControls">
      <ButtonCopy :address="defaultArgonWallet.address" />
      <WalletMenu
        :wallet="defaultArgonWallet"
        :walletIsOpen="true"
        :showBorders="true"
        :testIdPrefix="'defaultArgonWalletAddress'"
        class="h-[34px] shrink-0"
        @click.stop
        @pointerdown.stop
        @mousedown.stop
      />
    </template>
    <ButtonClose v-if="!hideControls" @close="emit('close')" />
  </h2>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import BackIcon from '../../assets/back.svg';
import { useWallets } from '../../stores/wallets.ts';
import type { IWalletView } from '../walletOverlayState.ts';
import WalletMenu from './WalletMenu.vue';
import ButtonCopy from './ButtonCopy.vue';
import ButtonClose from './ButtonClose.vue';

const props = defineProps<{
  name: string;
  isDragging: boolean;
  showHome?: boolean;
  backView?: IWalletView;
  hideControls?: boolean;
}>();

const emit = defineEmits<{
  (event: 'dragStart', mouseEvent: MouseEvent): void;
  (event: 'close'): void;
  (event: 'goto', view: IWalletView): void;
}>();

const wallets = useWallets();

const defaultArgonWallet = computed(() => wallets.defaultArgonWallet);

function back() {
  emit('goto', props.backView ?? 'main');
}
</script>
