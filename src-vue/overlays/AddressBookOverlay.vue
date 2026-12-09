<template>
  <OverlayBase
    title="Address Book"
    :isOpen="isOpen"
    :disallowClose="isSaving"
    :showGoBack="isShowingForm"
    class="w-7/12 max-w-2xl text-base"
    data-testid="AddressBookOverlay"
    @close="close"
    @pressEsc="close"
    @goBack="returnToContacts"
  >
    <template #title>
      <div class="flex grow items-center gap-2 pt-1">
        <span v-if="isShowingForm">{{ previousAddress ? 'Edit Contact' : 'Add Contact' }}</span>
        <span v-else>Address Book</span>
        <button
          v-if="!isShowingForm"
          type="button"
          aria-label="Add contact"
          title="Add contact"
          NotDraggable
          class="text-argon-600 cursor-pointer rounded-md border border-slate-400/70 p-1 hover:bg-slate-100"
          @click="add"
        >
          <PlusIcon class="h-5 w-5" />
        </button>
      </div>
    </template>

    <div class="space-y-5 px-6 py-5 text-slate-700">
      <p v-if="addressBook.data.loadError" role="alert" class="text-red-700">
        {{ addressBook.data.loadError }}
        <button type="button" class="cursor-pointer underline" @click="getAddressBook()">Retry</button>
      </p>
      <p v-else-if="!addressBook.data.isLoaded" role="status" class="text-slate-500">Loading contacts…</p>

      <ul v-if="!isShowingForm" class="divide-y divide-slate-200" aria-label="Contacts">
        <li class="py-3">
          <div class="font-bold">You</div>
          <CopyableArgonAddress :address="addressBook.ownAddress" class="text-sm text-slate-500" />
        </li>
        <li v-for="contact in addressBook.data.contacts" :key="contact.address" class="py-3">
          <div class="flex items-center justify-between gap-3">
            <div class="truncate font-bold" :title="contact.name">{{ contact.name }}</div>
            <button
              type="button"
              :aria-label="`Edit ${contact.name}`"
              :disabled="isSaving"
              class="text-argon-600 shrink-0 cursor-pointer text-sm font-semibold underline disabled:opacity-50"
              @click="edit(contact)"
            >
              Edit
            </button>
          </div>
          <div v-if="contact.upstreamName" class="truncate text-sm text-slate-500" :title="contact.upstreamName">
            Upstream: {{ contact.upstreamName }}
          </div>
          <div class="mt-1 flex items-center gap-1 text-sm text-slate-500">
            <span class="shrink-0 font-semibold">Main wallet:</span>
            <CopyableArgonAddress :address="contact.address" />
          </div>
          <div v-if="contact.miningAddress" class="flex items-center gap-1 text-sm text-slate-500">
            <span class="shrink-0 font-semibold">Bidding account:</span>
            <CopyableArgonAddress :address="contact.miningAddress" />
          </div>
        </li>
      </ul>

      <form v-else class="space-y-3" @submit.prevent="save">
        <div>
          <label for="contact-address" class="mb-1 block text-sm font-bold">Main wallet address</label>
          <div class="flex items-center gap-2">
            <input
              id="contact-address"
              v-model="address"
              type="text"
              autocomplete="off"
              spellcheck="false"
              :disabled="isSaving"
              class="inner-input-shadow focus:border-argon-500 min-w-0 flex-1 rounded-md border border-slate-400/70 px-3 py-2 font-mono text-sm outline-none"
            />
            <button
              type="button"
              aria-label="Look up names"
              title="Look up registered accounts, name, and upstream"
              :disabled="isSaving || isLookingUp || !address.trim()"
              :aria-busy="isLookingUp"
              class="text-argon-600 cursor-pointer rounded-md border border-slate-400/70 p-2 disabled:opacity-50"
              @click="lookup"
            >
              <ArrowPathIcon v-if="isLookingUp" class="h-5 w-5 animate-spin" />
              <MagnifyingGlassIcon v-else class="h-5 w-5" />
            </button>
          </div>
          <p class="mt-1 text-sm text-slate-500">Enter either account to look up both addresses.</p>
        </div>
        <div>
          <label for="contact-mining-address" class="mb-1 block text-sm font-bold">
            Bidding account address
            <span class="font-normal">(optional)</span>
          </label>
          <input
            id="contact-mining-address"
            v-model="miningAddress"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :disabled="isSaving"
            class="inner-input-shadow focus:border-argon-500 w-full rounded-md border border-slate-400/70 px-3 py-2 font-mono text-sm outline-none"
          />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="contact-name" class="mb-1 block text-sm font-bold">Name</label>
            <input
              id="contact-name"
              v-model="name"
              type="text"
              autocomplete="off"
              :disabled="isSaving || isLookingUp"
              class="inner-input-shadow focus:border-argon-500 w-full rounded-md border border-slate-400/70 px-3 py-2 outline-none"
            />
          </div>
          <div>
            <label for="contact-upstream" class="mb-1 block text-sm font-bold">
              Upstream
              <span class="font-normal">(optional)</span>
            </label>
            <input
              id="contact-upstream"
              v-model="upstreamName"
              type="text"
              autocomplete="off"
              :disabled="isSaving || isLookingUp"
              class="inner-input-shadow focus:border-argon-500 w-full rounded-md border border-slate-400/70 px-3 py-2 outline-none"
            />
          </div>
        </div>
        <p v-if="lookupMessage" role="status" class="text-sm text-slate-500">{{ lookupMessage }}</p>
        <p v-if="error" role="alert" class="text-red-700">{{ error }}</p>
        <footer class="flex justify-end gap-3 pt-2">
          <button
            type="button"
            :disabled="isSaving"
            class="text-argon-600 cursor-pointer font-semibold underline disabled:opacity-50"
            @click="returnToContacts"
          >
            Cancel
          </button>
          <button
            type="submit"
            :disabled="isSaving || isLookingUp || !addressBook.data.isLoaded"
            class="bg-argon-button cursor-pointer rounded-md px-4 py-1 font-bold text-white disabled:opacity-50"
          >
            <template v-if="isSaving">Saving…</template>
            <template v-else-if="previousAddress">Save Contact</template>
            <template v-else>Add Contact</template>
          </button>
        </footer>
      </form>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { ArrowPathIcon, MagnifyingGlassIcon, PlusIcon } from '@heroicons/vue/24/outline';
import { confirm } from '@tauri-apps/plugin-dialog';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import OverlayBase from './OverlayBase.vue';
import CopyableArgonAddress from '../components/CopyableArgonAddress.vue';
import { getAddressBook } from '../stores/addressBook.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import type { IContactRecord } from '../lib/db/ContactsTable.ts';

const addressBook = getAddressBook();
const isOpen = Vue.ref(false);
const isShowingForm = Vue.ref(false);
const address = Vue.ref('');
const miningAddress = Vue.ref('');
const previousAddress = Vue.ref<string>();
const name = Vue.ref('');
const upstreamName = Vue.ref('');
const isSaving = Vue.ref(false);
const error = Vue.ref('');

const isLookingUp = Vue.ref(false);
const lookupMessage = Vue.ref('');
let lookupRequestId = 0;
Vue.watch(
  [address, miningAddress],
  () => {
    lookupRequestId++;
    isLookingUp.value = false;
    lookupMessage.value = '';
    error.value = '';
  },
  { flush: 'sync' },
);

function open() {
  if (isSaving.value) return;
  getAddressBook();
  returnToContacts();
  isOpen.value = true;
}

function close() {
  if (isSaving.value) return;
  isOpen.value = false;
  returnToContacts();
}

function returnToContacts() {
  if (isSaving.value) return;
  resetForm();
  isShowingForm.value = false;
}

function add() {
  resetForm();
  isShowingForm.value = true;
}

function edit(contact: IContactRecord) {
  resetForm();
  previousAddress.value = contact.address;
  address.value = contact.address;
  miningAddress.value = contact.miningAddress ?? '';
  name.value = contact.name;
  upstreamName.value = contact.upstreamName ?? '';
  isShowingForm.value = true;
}

function resetForm() {
  lookupRequestId++;
  isLookingUp.value = false;
  previousAddress.value = undefined;
  name.value = '';
  upstreamName.value = '';
  address.value = '';
  miningAddress.value = '';
  lookupMessage.value = '';
  error.value = '';
}

async function lookup() {
  if (isSaving.value || isLookingUp.value) return;
  const requestId = ++lookupRequestId;
  const enteredAddress = address.value;
  isLookingUp.value = true;
  lookupMessage.value = '';
  error.value = '';
  try {
    const result = await addressBook.lookupContact(enteredAddress);
    if (requestId !== lookupRequestId || !isOpen.value) return;
    if (result.address && result.address !== encodeAddress(decodeAddress(enteredAddress.trim()))) {
      const accepted = await confirm(
        `A main wallet address was found for this address:\n\n${result.address}\n\nWould you like to use it?`,
        { title: 'Use main wallet address?', kind: 'info', okLabel: 'Use Main Address', cancelLabel: 'Cancel' },
      );
      if (!accepted || requestId !== lookupRequestId || !isOpen.value) return;
    }
    if (result.address) address.value = result.address;
    if (result.miningAddress) miningAddress.value = result.miningAddress;
    if (result.name && (!previousAddress.value || !name.value.trim())) name.value = result.name;
    if (result.upstreamName && (!previousAddress.value || !upstreamName.value.trim())) {
      upstreamName.value = result.upstreamName;
    }
    if (result.address) {
      lookupMessage.value = 'Registered accounts loaded.';
    } else if (result.name) {
      lookupMessage.value = 'Name loaded from your invites. You can edit it before saving.';
    } else {
      lookupMessage.value = 'No registered account found. You can enter the addresses and names manually.';
    }
  } catch (cause) {
    if (requestId !== lookupRequestId || !isOpen.value) return;
    error.value = cause instanceof Error ? cause.message : 'Could not look up names. Please try again.';
  } finally {
    if (requestId === lookupRequestId) isLookingUp.value = false;
  }
}

async function save() {
  if (isSaving.value || isLookingUp.value || !addressBook.data.isLoaded) return;
  isSaving.value = true;
  error.value = '';
  try {
    await addressBook.saveContact({
      name: name.value,
      address: address.value,
      miningAddress: miningAddress.value,
      upstreamName: upstreamName.value,
      previousAddress: previousAddress.value,
    });
    resetForm();
    isShowingForm.value = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Could not save the contact. Please try again.';
  } finally {
    isSaving.value = false;
  }
}

basicEmitter.on('openAddressBookOverlay', open);
basicEmitter.on('closeAllOverlays', close);
Vue.onUnmounted(() => {
  lookupRequestId++;
  basicEmitter.off('openAddressBookOverlay', open);
  basicEmitter.off('closeAllOverlays', close);
});
</script>
