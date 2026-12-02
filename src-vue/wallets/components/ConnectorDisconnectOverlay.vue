<template>
  <OverlayBase
    :title="wallet ? `Disconnect ${getEthereumWalletDisplayName(wallet.name)}?` : ''"
    :isOpen="isOpen"
    class="w-xl"
    @close="closeOverlay"
    @pressEsc="closeOverlay"
  >
    <div v-if="wallet" class="px-6 py-5 text-gray-700">
      <p v-if="!isDisconnecting && !quote && !errorMessage" role="status">Checking balances and network fees…</p>
      <template v-if="quote">
        <p v-if="quote.needsDestination || quote.transfers.length">
          Move the funds this wallet can send before disconnecting. Network fees come from its ETH balance.
        </p>
        <p v-else-if="quote.balanceWei || quote.remainingTokens.length">
          This wallet can’t cover another transfer. Its remaining funds will stay at this address when you disconnect.
        </p>
        <p v-else>This wallet has no tracked funds to move.</p>
      </template>

      <fieldset
        v-if="
          destinationOptions.length > 1 ||
          (destinationOptions.length && (quote?.needsDestination || quote?.transfers.length))
        "
        class="mt-4"
        :disabled="isDisconnecting"
      >
        <legend class="mb-1 font-bold text-gray-500/80">Move funds to</legend>
        <InputMenu v-model="destinationAddress" :options="destinationOptions" ariaLabel="Move funds to" />
      </fieldset>
      <p v-else-if="quote?.needsDestination" class="mt-3">Connect another Ethereum wallet to receive these funds.</p>

      <dl v-if="quote?.transfers.length" class="mt-4 space-y-3 text-sm">
        <div>
          <dt class="text-slate-500">Receiving address</dt>
          <dd class="mt-0.5 font-mono break-all">{{ quote.destinationAddress }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">Estimated network fee</dt>
          <dd class="mt-0.5">
            Up to {{ weiToEthNm(quote.feeEstimateWei).format('0.[00000000]') }} ETH
            <template v-if="currency.hasEthPrice">
              ({{ currency.symbol }}{{ weiToMoneyNm(quote.feeEstimateWei).format('0,0.00') }})
            </template>
          </dd>
        </div>
      </dl>
      <div v-if="quote && !quote.needsDestination && quote.remainingTokens.length" class="mt-3 text-sm">
        <p class="text-slate-500">Tokens staying at this address</p>
        <ul>
          <li v-for="token in quote.remainingTokens" :key="token.address!">
            {{ formatUnits(token.value, token.decimals) }} {{ token.symbol }}
          </li>
        </ul>
      </div>
      <div v-if="isDisconnecting" role="status" class="mt-5 text-sm">
        <p v-if="moveProgress.completedTransfers >= (quote?.transfers.length ?? 0)">Disconnecting wallet…</p>
        <p v-else>Moving funds…</p>
        <ProgressBar
          :progress="progressPct"
          :showLabel="false"
          role="progressbar"
          aria-label="Disconnect progress"
          :aria-valuenow="Math.round(progressPct)"
          :aria-valuemin="0"
          :aria-valuemax="100"
          class="mt-2 h-4"
        />
        <p v-if="moveProgress.transaction" class="mt-1 text-slate-500">
          {{
            Math.max(
              0,
              Math.min(moveProgress.transaction.confirmations, moveProgress.transaction.expectedConfirmations),
            )
          }}
          of {{ moveProgress.transaction.expectedConfirmations }} confirmations
        </p>
      </div>
      <p v-if="errorMessage" role="alert" class="mt-4 text-sm text-red-700">
        {{ errorMessage }}
      </p>

      <div class="mt-6 flex flex-row justify-end gap-3 border-t border-slate-300 pt-4">
        <button
          type="button"
          class="border-argon-button text-argon-button hover:border-argon-button-hover hover:text-argon-button-hover rounded border bg-white px-5 py-2 disabled:opacity-50"
          @click="closeOverlay"
        >
          <template v-if="isDisconnecting">Close</template>
          <template v-else>Cancel</template>
        </button>
        <button
          type="button"
          :disabled="isDisconnecting || (!errorMessage && (!quote || quote.needsDestination))"
          class="bg-argon-button border-argon-button-hover hover:bg-argon-button-hover rounded border px-5 py-2 font-bold text-white disabled:cursor-default disabled:opacity-50"
          @click="disconnectWallet"
        >
          <template v-if="isDisconnecting">Disconnecting…</template>
          <template v-else-if="errorMessage">Retry estimate</template>
          <template v-else-if="quote?.transfers.length || quote?.needsDestination">Move funds and disconnect</template>
          <template v-else>Disconnect</template>
        </button>
      </div>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { raceWithTimeout } from '@argonprotocol/apps-core';
import { useDebounceFn } from '@vueuse/core';
import { formatUnits } from 'viem';
import basicEmitter from '../../emitters/basicEmitter.ts';
import type { WalletForEthereum } from '../../lib/WalletForEthereum.ts';
import { getEthereumWalletDisplayName } from '../../lib/Wallet.ts';
import type { IEthereumWalletMoveProgress, IEthereumWalletMoveQuote } from '../../lib/EthereumClient.ts';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { createEthereumClient } from '../../stores/ethereum.ts';
import InputMenu from '../../components/InputMenu.vue';
import ProgressBar from '../../components/ProgressBar.vue';
import { getAccountSecurity, useWallets } from '../../stores/wallets.ts';
import OverlayBase from '../../overlays/OverlayBase.vue';
import { getEthereumMoveTracker } from '../../stores/moveFromEthereum.ts';
import { getEthereumOutboundTransferTracker } from '../../stores/moveToEthereum.ts';

const { ethereumWallets } = useWallets();
const currency = getCurrency();
const { weiToEthNm, weiToMoneyNm } = createNumeralHelpers(currency);

const wallet = Vue.shallowRef<WalletForEthereum>();
const isOpen = Vue.ref(false);
const isDisconnecting = Vue.ref(false);
const errorMessage = Vue.ref('');
const moveProgress = Vue.shallowRef<IEthereumWalletMoveProgress>({ completedTransfers: 0 });
const progressPct = Vue.computed(() => {
  const completed = moveProgress.value.completedTransfers;
  const confirmationProgress = (moveProgress.value.transaction?.progressPct ?? 0) / 100;
  const steps = (quote.value?.transfers.length ?? 0) + 1;
  return ((completed + confirmationProgress) / steps) * 100;
});

const destinationAddress = Vue.ref('');
const destinationOptions = Vue.computed(() =>
  ethereumWallets.persistedWallets
    .filter(other => other !== wallet.value)
    .map(other => ({ name: other.name, value: other.address })),
);
const destinationWallet = Vue.computed(() =>
  ethereumWallets.persistedWallets.find(other => other.address === destinationAddress.value),
);

const quote = Vue.shallowRef<IEthereumWalletMoveQuote>();
const previews = new Map<string, IEthereumWalletMoveQuote>();
let pending: { address: string; controller: AbortController } | undefined;

const requestEstimate = useDebounceFn(async () => {
  const source = wallet.value;
  const destination = destinationWallet.value;
  const address = destination?.address ?? '';
  if (!source || quote.value || pending?.address === address) return;

  pending?.controller.abort();
  const controller = new AbortController();
  pending = { address, controller };
  try {
    const ethereumClient = createEthereumClient(controller.signal);
    if (!ethereumClient) throw new Error('An Ethereum connection is needed to move funds.');
    const estimate = await raceWithTimeout(
      ethereumClient.estimateWalletMove({ wallet: source, destination }),
      15_000,
      () => {
        throw new Error('The fee estimate timed out. Check your connection and try again.');
      },
    );
    if (controller.signal.aborted) return;
    previews.set(address, estimate);
    if (destination === destinationWallet.value) quote.value = estimate;
  } catch (error) {
    if (!controller.signal.aborted && destination === destinationWallet.value) {
      errorMessage.value = error instanceof Error ? error.message : 'Unable to estimate the network fee.';
    }
  } finally {
    controller.abort();
    if (pending?.controller === controller) pending = undefined;
  }
}, 300);

function refreshEstimate() {
  errorMessage.value = '';
  const saved = previews.get(destinationWallet.value?.address ?? '');
  quote.value = saved && Date.now() < saved.expiresAt ? saved : undefined;
  if (quote.value) {
    pending?.controller.abort();
    pending = undefined;
  } else if (wallet.value) {
    void requestEstimate();
  }
}

Vue.watch([wallet, destinationWallet], refreshEstimate);

function clearEstimates() {
  pending?.controller.abort();
  pending = undefined;
  previews.clear();
  quote.value = undefined;
}

function openOverlay({ wallet: selectedWallet }: { wallet: WalletForEthereum }) {
  if (isDisconnecting.value || wallet.value === selectedWallet) {
    isOpen.value = true;
    return;
  }
  clearEstimates();
  errorMessage.value = '';
  wallet.value = ethereumWallets.persistedWallets.includes(selectedWallet) ? selectedWallet : undefined;
  isOpen.value = !!wallet.value;
  destinationAddress.value = '';
  if (destinationOptions.value.length === 1) {
    destinationAddress.value = destinationOptions.value[0].value;
  }
}

function closeOverlay() {
  isOpen.value = false;
  if (isDisconnecting.value) return;
  clearEstimates();
  wallet.value = undefined;
  errorMessage.value = '';
}

async function disconnectWallet() {
  const selectedWallet = wallet.value;
  if (!selectedWallet || isDisconnecting.value) return;

  const reviewedQuote = quote.value;
  if (errorMessage.value || (reviewedQuote && Date.now() >= reviewedQuote.expiresAt)) {
    refreshEstimate();
    return;
  }
  if (!reviewedQuote || reviewedQuote.needsDestination) return;
  if (reviewedQuote.destinationAddress?.toLowerCase() !== destinationWallet.value?.address.toLowerCase()) return;

  isDisconnecting.value = true;
  moveProgress.value = { completedTransfers: 0 };
  errorMessage.value = '';
  try {
    const inboundTracker = getEthereumMoveTracker();
    const outboundTracker = getEthereumOutboundTransferTracker();
    await Promise.all([inboundTracker.load(), outboundTracker.load()]);
    if (
      inboundTracker.hasSignerDependentTransfer(selectedWallet.address) ||
      outboundTracker.hasSignerDependentTransfer(selectedWallet.address)
    ) {
      throw new Error(
        'This wallet is still needed to sign a pending transfer. Wait for it to be submitted before disconnecting.',
      );
    }
    const ethereumClient = createEthereumClient();
    if (!ethereumClient) throw new Error('Connect to Ethereum to verify the wallet balance.');
    if (reviewedQuote.transfers.length)
      await getAccountSecurity().authenticate('move funds and disconnect your Ethereum wallet');
    await ethereumWallets.disconnect(selectedWallet, ethereumClient, reviewedQuote, progress => {
      moveProgress.value = progress;
    });

    clearEstimates();
    isOpen.value = false;
    wallet.value = undefined;
    basicEmitter.emit('ethereumWalletDisconnected', { wallet: selectedWallet });
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : 'Unable to disconnect the wallet.';
    clearEstimates();
  } finally {
    isDisconnecting.value = false;
  }
}

basicEmitter.on('openWalletDisconnectOverlay', openOverlay);
Vue.onBeforeUnmount(() => {
  wallet.value = undefined;
  clearEstimates();
  basicEmitter.off('openWalletDisconnectOverlay', openOverlay);
});
</script>
