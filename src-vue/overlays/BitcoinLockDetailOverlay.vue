<template>
  <OverlayBase
    :isOpen="true"
    title="Bitcoin Lock Details"
    data-testid="BitcoinLockDetailOverlay"
    @close="emit('close')"
    @pressEsc="emit('close')"
    class="BitcoinLockDetailOverlay min-h-60 w-240"
  >
    <template #title>
      <div class="mr-6 flex min-w-0 grow items-center justify-start gap-2">
        <span class="text-xl font-bold text-slate-800/80">Bitcoin Lock Details</span>
        <template v-if="config.hasExtensionOperations">
          <span
            v-if="isLocalLock"
            class="bg-argon-600 inline-block rounded px-1.5 pb-px align-middle text-sm text-white"
          >
            YOURS
          </span>
          <span v-else class="inline-block rounded bg-slate-500 px-1.5 pb-px align-middle text-sm text-white">
            {{ externalMemberName ?? 'EXTERNAL' }}
          </span>
        </template>
      </div>
    </template>

    <template #actions="{ floatingZIndex }">
      <DropdownMenuRoot v-if="canManageLock" :modal="false">
        <DropdownMenuTrigger
          ref="actionsMenuTrigger"
          NotDraggable
          data-testid="BitcoinLockDetailOverlay.openActionsMenu"
          aria-label="Bitcoin lock options"
          class="z-10 flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-md border border-slate-400/60 text-sm/6 font-semibold text-[#B74CBA] hover:border-slate-500/60 hover:bg-[#f1f3f7] focus:outline-none"
          @click.stop
          @pointerdown.stop
          @mousedown.stop
        >
          <MoreIcon class="h-5 w-5" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            align="end"
            :alignOffset="-8"
            :sideOffset="4"
            :collisionPadding="24"
            :style="{ zIndex: floatingZIndex }"
            @closeAutoFocus="renewalPopoverOpen && $event.preventDefault()"
            class="bg-argon-menu-bg flex min-w-48 flex-col rounded p-1 text-sm/6 text-gray-900 shadow-lg ring-1 ring-gray-900/20"
          >
            <DropdownMenuItem
              :disabled="!renewal && !canExtendLock"
              class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none data-[disabled]:pointer-events-none data-[disabled]:text-gray-400"
              @select="
                if (renewal) renewalPopoverOpen = true;
                else extendLock();
              "
            >
              <template v-if="renewal?.progress.error">Extension needs attention</template>
              <template v-else-if="renewal">Extending Bitcoin Lock</template>
              <template v-else>Extend</template>
              <ArrowPathIcon
                v-if="renewal && !renewal.progress.error"
                class="size-4 shrink-0 animate-spin"
                aria-hidden="true"
              />
            </DropdownMenuItem>
            <DropdownMenuSeparator class="my-1 h-px bg-slate-400/30" />
            <DropdownMenuItem
              data-testid="LockDetail.unlock()"
              class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none"
              @select="localLock && emit('unlock', localLock)"
            >
              Unlock Bitcoin
            </DropdownMenuItem>
            <DropdownMenuArrow :width="22" :height="12" class="fill-argon-menu-bg stroke-gray-300" />
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
      <PopoverRoot v-model:open="renewalPopoverOpen">
        <PopoverPortal>
          <PopoverContent
            v-if="renewal"
            :reference="actionsMenuTrigger?.$el"
            aria-label="Bitcoin lock extension"
            side="bottom"
            align="end"
            :alignOffset="-8"
            :sideOffset="4"
            :collisionPadding="24"
            :style="{ zIndex: floatingZIndex }"
            class="w-110 rounded-md border border-gray-800/20 bg-white px-5 py-4 text-sm text-slate-600 shadow-xl"
            @closeAutoFocus.prevent="actionsMenuTrigger?.$el.focus()"
          >
            <h2 class="font-bold text-slate-700">Extending Bitcoin Lock</h2>
            <TransactionProgress
              :progress="renewal.progress.progressPct"
              :label="renewal.progress.stepLabel"
              :detail="renewal.progress.detail"
              :error="renewal.progress.error"
              class="mt-3"
            />
            <button
              v-if="renewal.progress.error"
              type="button"
              class="bg-argon-600 hover:bg-argon-700 mt-4 w-full cursor-pointer rounded-md px-5 py-2 font-semibold text-white"
              @click="extendLock"
            >
              Review extension
            </button>
            <p v-else class="mt-3 text-slate-400">You can close this window and return to check your extension.</p>
            <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
          </PopoverContent>
        </PopoverPortal>
      </PopoverRoot>
    </template>

    <LockDetail
      v-if="displayLock"
      :lock="displayLock"
      :pendingCosign="pendingCosign"
      :isReleased="isExternalLockReleased"
    />
    <div class="sticky bottom-0 flex shrink-0 justify-end border-t border-slate-200 bg-white px-10 py-4">
      <button
        type="button"
        class="cursor-pointer rounded-md border border-slate-300 px-6 py-2 font-semibold text-slate-600 hover:bg-slate-50"
        @click="emit('close')"
      >
        Done
      </button>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import {
  DropdownMenuArrow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PopoverArrow,
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
} from 'reka-ui';
import { ArrowPathIcon } from '@heroicons/vue/24/outline';
import MoreIcon from '../assets/more.svg';
import basicEmitter from '../emitters/basicEmitter.ts';
import OverlayBase from './OverlayBase.vue';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import { getMyVault } from '../stores/vaults.ts';
import { getBitcoinLocks, getBitcoinRenewals } from '../stores/bitcoin.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import TransactionProgress from '../components/TransactionProgress.vue';
import LockDetail from './bitcoin-locking/LockDetail.vue';
import type { IExternalBitcoinLock } from '../lib/MyVault.ts';
import { getConfig } from '../stores/config.ts';
import { useCertificationController } from '../stores/certificationController.ts';

const config = getConfig();
const myVault = getMyVault();
const bitcoinLocks = getBitcoinLocks();
const transactionTracker = getTransactionTracker();
const controller = useCertificationController();

const props = defineProps<{
  lock: IBitcoinLockRecord | IExternalBitcoinLock;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'unlock', lock: IBitcoinLockRecord): void;
}>();

const openedExternalLock = Vue.ref('uuid' in props.lock ? undefined : props.lock);

const localLock = Vue.computed<IBitcoinLockRecord | undefined>(() => {
  if (!('uuid' in props.lock)) return undefined;

  const localLock = props.lock;
  return bitcoinLocks.getAllLocks().find(candidate => candidate.uuid === localLock.uuid) ?? localLock;
});

const renewal = Vue.computed(() =>
  getBitcoinRenewals(bitcoinLocks, transactionTracker).find(renewal => renewal.lock.lockId === localLock.value?.lockId),
);
const renewalPopoverOpen = Vue.ref(false);
const actionsMenuTrigger = Vue.ref<InstanceType<typeof DropdownMenuTrigger>>();
Vue.watch(
  () => renewal.value?.lock.lockId,
  lockId => {
    renewalPopoverOpen.value = lockId !== undefined;
  },
  { immediate: true },
);

const canManageLock = Vue.computed(
  () =>
    !!localLock.value &&
    localLock.value.status !== BitcoinLockStatus.LockPendingFunding &&
    localLock.value.status !== BitcoinLockStatus.Released,
);
const canExtendLock = Vue.computed(() => {
  const lock = localLock.value;
  if (!lock) return false;
  const currentLock = bitcoinLocks.getLockByUuid(lock.uuid);
  return (
    bitcoinLocks.data.readiness === 'ready' &&
    bitcoinLocks.data.oracleBitcoinBlockHeight > 0 &&
    !!currentLock?.scriptDetails &&
    !currentLock.activeReleaseId
  );
});

const isLocalLock = Vue.computed(() => 'uuid' in props.lock);
const externalLock = Vue.computed<IExternalBitcoinLock | undefined>(() => {
  if ('uuid' in props.lock) return undefined;

  const liveExternalLock = myVault.data.externalLocks[props.lock.lockId];
  if (liveExternalLock) {
    openedExternalLock.value = liveExternalLock;
  }

  return openedExternalLock.value;
});

const displayLock = Vue.computed(() => localLock.value ?? externalLock.value);

const externalMemberName = Vue.computed(() => {
  const ownerAccount = externalLock.value?.lockDetails.ownerAccount;
  return controller.operationalInvites.find(invite => invite.defaultAccountId === ownerAccount)?.name;
});

const isExternalLockReleased = Vue.computed(() => {
  const lockId = externalLock.value?.lockId;
  if (lockId == null) return false;
  return myVault.data.isLoaded && !myVault.data.externalLocks[lockId];
});

const pendingCosign = Vue.computed(() => {
  const lockId = localLock.value?.lockId ?? externalLock.value?.lockId;
  if (lockId == null) return undefined;
  const cosign = myVault.data.pendingCosignLocksById.get(lockId);
  if (!cosign) return undefined;
  return { dueFrame: cosign.dueFrame };
});

function extendLock(): void {
  const lock = localLock.value;
  if (!lock || !canExtendLock.value) return;
  const currentLock = bitcoinLocks.getLockByUuid(lock.uuid)!;
  emit('close');
  basicEmitter.emit('openBitcoinLockRenewal', currentLock);
}
</script>
