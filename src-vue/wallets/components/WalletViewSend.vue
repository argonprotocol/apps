<template>
  <div class="flex h-full grow flex-col text-black/90">
    <WalletHeader
      :name="
        activeTransfer || activeArgonTransfer || activeBitcoinCreation ? 'Sending From Internal' : 'Send From Internal'
      "
      :showHome="props.showBack"
      :isDragging="props.isDragging"
      @dragStart="emit('dragStart', $event)"
      @goto="emit('goto', $event)"
      @close="emit('close')"
    />

    <div
      v-if="activeTransfer || activeArgonTransfer || activeBitcoinCreation"
      class="flex min-h-0 grow flex-col gap-4 overflow-y-auto px-5 py-4 text-sm text-slate-700"
    >
      <p class="font-light">
        {{ activeBitcoinCreation ? 'Preparing to send' : 'Moving' }}
        <strong>
          <template v-if="activeMoveToken === MoveToken.BTC">
            {{ satToBtcNm(activeTransferAmount).format('0,0.[00000000]') }} BTC
          </template>
          <template v-else-if="activeMoveToken === MoveToken.ARGNOT">
            {{ micronotToArgonotNm(activeTransferAmount).format('0,0.[00]') }} ARGNOT
          </template>
          <template v-else>{{ microgonToArgonNm(activeTransferAmount).format('0,0.[00]') }} ARGN</template>
        </strong>
        from
        <strong>Internal App Wallet</strong>
        to
        <strong>{{ activeDestination }}</strong>
        .
      </p>
      <p class="text-argon-700 text-center text-4xl font-bold">
        {{ numeral(progressView.progressPct).format('0.00') }}%
      </p>
      <ProgressBar
        :progress="progressView.progressPct"
        :hasError="!!progressView.error"
        :showLabel="false"
        class="h-4"
      />
      <div class="text-center font-medium">{{ progressView.stepLabel }}</div>
      <div class="text-center font-light text-slate-500">{{ progressView.detail }}</div>
      <div v-if="progressView.hint" class="text-center text-xs font-light text-slate-500">
        {{ progressView.hint }}
      </div>
      <div
        v-if="progressView.error"
        class="rounded-md border border-red-200 bg-red-50 px-3 py-2 [overflow-wrap:anywhere] whitespace-pre-wrap text-red-700"
      >
        {{ progressView.error }}
      </div>
      <button
        type="button"
        :disabled="isInitiatingTransfer"
        class="border-argon-700 bg-argon-600 hover:bg-argon-700 mt-2 w-full rounded border px-3 py-2 font-semibold text-white disabled:cursor-default disabled:border-gray-400 disabled:bg-gray-300 disabled:text-gray-500"
        @click="createAnotherTransaction"
      >
        Create Another Transaction
      </button>
    </div>

    <!-- Retain the approved form so channel progress can return to the same inputs on failure. -->
    <div
      v-if="activeBitcoinCreation || (!activeTransfer && !activeArgonTransfer)"
      v-show="!activeBitcoinCreation"
      class="min-h-0 grow overflow-y-auto px-5 pb-4"
    >
      <fieldset :inert="isInitiatingTransfer">
        <WalletTransferForm
          :fromWallet="wallets.argonWallets.defaultArgonWallet"
          :toWallets="toWallets"
          :commitmentSnapshot="props.commitmentSnapshot"
          :isCommitmentLoading="props.isCommitmentLoading"
          :commitmentError="props.commitmentError"
          :microgonsToMint="financials.bitcoinLiquidPendingMintMicrogons"
          testIdPrefix="WalletViewSend"
          ref="transferForm"
          @selectDestinationWallet="selectDestinationWallet"
          @requestWithdrawal="emit('goto', { type: 'withdrawals', asset: $event, returnTo: 'send' })"
          @refreshCommitment="emit('refreshCommitment')"
        />
      </fieldset>
      <div v-if="transferForm?.hasTokens" class="mt-8 mb-2 flex flex-row gap-x-2">
        <button
          v-if="!isInitiatingTransfer"
          class="border-argon-600 text-argon-600 cursor-pointer rounded-lg border px-5 py-1"
          @click="emit('goto', 'main')"
        >
          Cancel
        </button>
        <button
          v-if="selectedEthereumWallet || selectedArgonWallet || isBitcoinTransfer"
          :disabled="!canInitiateTransfer"
          class="border-argon-700 bg-argon-600 grow cursor-pointer rounded-lg border px-5 py-1 text-white disabled:cursor-default disabled:border-gray-400 disabled:bg-gray-300 disabled:text-gray-500"
          @click="initiateTransfer"
        >
          <template v-if="isInitiatingTransfer">
            {{ isBitcoinTransfer ? 'Sending Bitcoin...' : 'Initiating Transfer...' }}
          </template>
          <template v-else>{{ isBitcoinTransfer ? 'Send Bitcoin' : 'Initiate Transfer' }}</template>
          &raquo;
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { MoveToken } from '@argonprotocol/apps-core';
import type { AccountCommitmentReady } from '@argonprotocol/apps-core';
import type { IEthereumOutboundActiveTransfer } from '../../lib/EthereumOutboundTransferTracker.ts';
import type { ITransactionMoveMetadata } from '../../lib/txs/Balance.transfer.ts';
import type { TransactionInfo } from '../../lib/TransactionInfo.ts';
import { WalletType } from '../../lib/Wallet.ts';
import type { WalletForEthereum } from '../../lib/WalletForEthereum.ts';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import numeral from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { useFinancials } from '../../stores/financials.ts';
import { getEthereumOutboundTransferTracker } from '../../stores/moveToEthereum.ts';
import { getBitcoinLocks, getBitcoinTransactionOperations } from '../../stores/bitcoin.ts';
import { getTransactionTracker } from '../../stores/transactions.ts';
import type { IBitcoinRequestLockMetadata } from '../../lib/BitcoinLocks.ts';
import { BitcoinLockStatus } from '../../interfaces/IBitcoinLockRecord.ts';
import { getAccountSecurity, getMoveCapital, getWalletKeys, useWallets } from '../../stores/wallets.ts';
import ProgressBar from '../../components/ProgressBar.vue';
import WalletHeader from './WalletHeader.vue';
import WalletTransferForm, { type ITransferWallet } from './WalletTransferForm.vue';
import { getCrosschainTransferProgressView } from './crosschainTransferView.ts';
import type { IWalletConnector, IWalletView } from '../walletOverlayState.ts';

const props = defineProps<{
  isDragging: boolean;
  showBack: boolean;
  activeConnector?: IWalletConnector;
  moveToken?: MoveToken;
  commitmentSnapshot?: AccountCommitmentReady;
  isCommitmentLoading?: boolean;
  commitmentError?: string;
}>();

const emit = defineEmits<{
  (event: 'dragStart', mouseEvent: MouseEvent): void;
  (event: 'goto', view: IWalletView): void;
  (event: 'close'): void;
  (event: 'refreshCommitment'): void;
}>();

const currency = getCurrency();
const financials = useFinancials();
const wallets = useWallets();
const outboundTracker = getEthereumOutboundTransferTracker();
const moveCapital = getMoveCapital();
const bitcoinLocks = getBitcoinLocks();
const { bitcoinLockCreate, bitcoinLockRelease } = getBitcoinTransactionOperations();

const { microgonToArgonNm, micronotToArgonotNm, satToBtcNm } = createNumeralHelpers(currency);

const transferForm = Vue.ref<InstanceType<typeof WalletTransferForm>>();

const selectedDestinationWallet = Vue.ref<ITransferWallet>();
const activeTransfer = Vue.ref<IEthereumOutboundActiveTransfer>();

Vue.watch(
  () => activeTransfer.value?.transferState.isFailureAcknowledged,
  acknowledged => {
    if (acknowledged) activeTransfer.value = undefined;
  },
);

const activeArgonTransfer = Vue.ref<TransactionInfo<ITransactionMoveMetadata>>();
const activeBitcoinCreation = Vue.shallowRef<TransactionInfo<IBitcoinRequestLockMetadata>>();
const bitcoinTransferAmount = Vue.ref(0n);

const isInitiatingTransfer = Vue.ref(false);
const progressNow = Vue.ref(Date.now());
const argonProgress = Vue.reactive({
  progressPct: 0,
  stepLabel: 'Finalizing on Argon',
  detail: 'Preparing transaction...',
  hint: '',
  error: '',
});
let progressRefreshInterval: ReturnType<typeof setInterval> | undefined;
let stopArgonProgress: VoidFunction | undefined;

const toWallets = Vue.computed<ITransferWallet[]>(() => {
  const ethereumWallets = [...wallets.ethereumWallets.persistedWallets];
  const activeConnector = props.activeConnector;
  if (isEthereumWallet(activeConnector)) {
    ethereumWallets.sort(
      (walletA, walletB) => Number(walletB.id === activeConnector.id) - Number(walletA.id === activeConnector.id),
    );
  }

  return [...ethereumWallets, wallets.argonWallets.defaultArgonWallet, wallets.bitcoinWallet];
});
const selectedEthereumWallet = Vue.computed(() =>
  isEthereumWallet(selectedDestinationWallet.value) ? selectedDestinationWallet.value : undefined,
);
const selectedArgonWallet = Vue.computed(() =>
  isArgonWallet(selectedDestinationWallet.value) ? selectedDestinationWallet.value : undefined,
);
const isBitcoinTransfer = Vue.computed(
  () =>
    transferForm.value?.selectedMoveToken === MoveToken.BTC &&
    selectedDestinationWallet.value?.type === WalletType.bitcoin,
);

const canInitiateTransfer = Vue.computed(() => {
  if (!transferForm.value?.isReady || isInitiatingTransfer.value) return false;

  return !!selectedEthereumWallet.value || !!selectedArgonWallet.value || isBitcoinTransfer.value;
});

const progressView = Vue.computed(() => {
  const creation = activeBitcoinCreation.value;
  if (creation) {
    void progressNow.value;
    const status = creation.getStatus();
    let detail = 'Waiting for channel creation on Argon...';
    if (status.isFinalized) {
      detail = 'Finishing channel creation...';
    } else if (status.expectedConfirmations > 0) {
      const confirmation = Math.max(1, status.confirmations + 1);
      detail = `Argon confirmation ${Math.min(confirmation, status.expectedConfirmations)} of ${status.expectedConfirmations}`;
    }

    return {
      progressPct: status.progressPct,
      stepLabel: 'Creating Bitcoin channel',
      detail,
      hint: '',
      error: status.error?.message ?? '',
    };
  }

  if (activeArgonTransfer.value) return argonProgress;

  return getCrosschainTransferProgressView(activeTransfer.value?.transferState, progressNow.value);
});

const activeMoveToken = Vue.computed(() => {
  if (activeBitcoinCreation.value) return MoveToken.BTC;
  if (activeTransfer.value) return activeTransfer.value.moveToken;

  return activeArgonTransfer.value?.tx.metadataJson.assetsToMove[MoveToken.ARGNOT] ? MoveToken.ARGNOT : MoveToken.ARGN;
});
const activeTransferAmount = Vue.computed(() => {
  const moveToken = activeMoveToken.value;
  if (moveToken === MoveToken.BTC) return bitcoinTransferAmount.value;
  if (activeTransfer.value) return activeTransfer.value.transferState.amount ?? 0n;

  return activeArgonTransfer.value?.tx.metadataJson.assetsToMove[moveToken] ?? 0n;
});
const activeDestination = Vue.computed(() => {
  if (activeBitcoinCreation.value) return 'Your Vault';
  if (activeTransfer.value) return selectedEthereumWallet.value?.name ?? 'Ethereum wallet';

  const address = activeArgonTransfer.value?.tx.metadataJson.externalAddress ?? '';
  return address ? `${address.slice(0, 6)}...${address.slice(-4)}` : 'Argon address';
});

function selectDestinationWallet(wallet: ITransferWallet | undefined) {
  selectedDestinationWallet.value = wallet;
}

function isEthereumWallet(wallet: ITransferWallet | IWalletConnector | undefined): wallet is WalletForEthereum {
  return wallet?.type === WalletType.ethereum;
}

function isArgonWallet(wallet: ITransferWallet | undefined) {
  return wallet?.type === WalletType.argon;
}

async function initiateTransfer() {
  const form = transferForm.value;
  if (!form || !canInitiateTransfer.value) return;

  if (selectedArgonWallet.value) {
    await initiateArgonTransfer(form);
    return;
  }

  if (isBitcoinTransfer.value) {
    await initiateBitcoinTransfer(form);
    return;
  }

  const ethereumWallet = selectedEthereumWallet.value;
  const moveToken = form?.selectedMoveToken;
  const amount = form?.outboundQuote?.amountToTransfer;
  const amountToSpend = form?.outboundQuote?.amountToSpend;
  const availableAmount = form?.availableAmount;
  if (
    !ethereumWallet ||
    amount == null ||
    amountToSpend == null ||
    availableAmount == null ||
    (moveToken !== MoveToken.ARGN && moveToken !== MoveToken.ARGNOT)
  ) {
    return;
  }

  isInitiatingTransfer.value = true;
  form.setFormError('');

  try {
    const transfer = await outboundTracker.startMove({
      moveToken,
      amount,
      amountToSpend,
      availableAmount,
      availableArgonAmount: wallets.argonWallets.defaultArgonWallet.data.availableMicrogons,
      sourceWalletType: WalletType.argon,
      ethereumWallet,
    });
    if (transfer) activeTransfer.value = transfer;
  } catch (error) {
    transferForm.value?.setFormError(error instanceof Error ? error.message : 'Unable to start the transfer.');
  } finally {
    isInitiatingTransfer.value = false;
  }
}

async function initiateArgonTransfer(form: InstanceType<typeof WalletTransferForm>) {
  const moveToken = form.selectedMoveToken;
  const amount = form.tokensToMove;
  if (moveToken !== MoveToken.ARGN && moveToken !== MoveToken.ARGNOT) return;

  isInitiatingTransfer.value = true;
  form.setFormError('');

  try {
    const txInfo = await moveCapital.sendToAddress({
      destinationAddress: form.destinationAddress,
      moveToken,
      amount,
      availableMicrogons: wallets.defaultArgonWallet.availableMicrogons,
      availableMicronots: wallets.defaultArgonWallet.availableMicronots,
      withdrawableAmount: form.withdrawableAmount,
    });
    trackArgonTransfer(txInfo);
  } catch (error) {
    form.setFormError(error instanceof Error ? error.message : 'Unable to send the transfer.');
  } finally {
    isInitiatingTransfer.value = false;
  }
}

async function initiateBitcoinTransfer(form: InstanceType<typeof WalletTransferForm>) {
  const quote = form.bitcoinFeeEstimate;
  if (!quote) return;
  const approvedAmount = form.tokensToMove;

  isInitiatingTransfer.value = true;
  form.setFormError('');

  try {
    await getAccountSecurity().authenticate('release the selected Bitcoin');
    const txSigner = await getWalletKeys().getLiquidLockingSigner();

    if (transferForm.value !== form) return;
    if (form.bitcoinFeeEstimate !== quote || !form.isReady) {
      throw new Error('Bitcoin transfer details changed. Review the amount and fees before sending again.');
    }

    let destinationAddress = quote.address;
    let creation: TransactionInfo<IBitcoinRequestLockMetadata> | undefined;
    if (quote.receivingVault) {
      const vault = quote.receivingVault;
      let channel = wallets.bitcoinWallet.findReusableChannelLock({ vaultId: vault.vaultId, isOwnedVault: true });
      let creationError: unknown;

      if (!channel || channel.status === BitcoinLockStatus.LockIsProcessingOnArgon) {
        if (channel) {
          creation = bitcoinLockCreate.getPendingLockTxInfo(channel.uuid);
          if (!creation) throw new Error('The receiving channel transaction is unavailable. Reopen Send to retry.');

          if (creation.hasFailedPostProcessing) bitcoinLockCreate.resume(creation);
        } else {
          const input = { vault, satoshis: 0n, txSigner };
          const prepared = await bitcoinLockCreate.prepare(input);
          if (transferForm.value !== form) return;

          try {
            creation = await bitcoinLockCreate.submit(input, prepared);
          } catch (error) {
            creationError = error;
          }
        }

        if (creation) {
          if (transferForm.value !== form) return;
          bitcoinTransferAmount.value = approvedAmount;
          activeBitcoinCreation.value = creation;

          try {
            await creation.waitForPostProcessing;
          } catch (error) {
            creationError = error;
          }
        }
      }

      if (transferForm.value !== form) return;
      channel = wallets.bitcoinWallet.findReusableChannelLock({ vaultId: vault.vaultId, isOwnedVault: true });
      if (!channel || channel.status === BitcoinLockStatus.LockIsProcessingOnArgon) {
        if (creationError != null) throw creationError;

        throw new Error('Your Vault needs a non-expired receiving channel. Reopen Send to refresh the destination.');
      }

      destinationAddress = wallets.bitcoinWallet.getChannelFundingAddress(channel);
    }

    const requests = await Promise.all(
      quote.plan.map(async release => {
        if (quote.receivingVault) {
          const source = bitcoinLocks.getLockById(release.channel.lockId!);
          if (!source || source.fundedSatoshis !== release.channel.fundedSatoshis) {
            throw new Error('The source Bitcoin changed. Review the amount before sending again.');
          }

          const bitcoinFee = await bitcoinLocks.calculateBitcoinNetworkFee(
            source,
            quote.feeRate,
            destinationAddress,
            release.grossSatoshis < source.fundedSatoshis,
          );
          if (bitcoinFee !== release.bitcoinNetworkFee) {
            throw new Error('The Bitcoin fee changed. Review the updated estimate.');
          }
        }

        const input = {
          lockId: release.channel.lockId!,
          sendId: quote.sendId,
          toScriptPubkey: destinationAddress,
          txSigner,
          destinationSatoshis: release.destinationSatoshis,
          bitcoinNetworkFee: release.bitcoinNetworkFee,
        };

        return { input, prepared: await bitcoinLockRelease.prepare(input) };
      }),
    );

    if (transferForm.value !== form) return;

    // Channel publication refreshes the quote; the approved amount and vault must still match.
    if (form.tokensToMove !== approvedAmount || form.selectedMoveToken !== MoveToken.BTC) {
      throw new Error('Bitcoin transfer details changed. Review the amount before sending again.');
    }
    if (quote.receivingVault && form.selectedBitcoinVault?.vaultId !== quote.receivingVault.vaultId) {
      throw new Error('The receiving vault changed. Review the destination before sending again.');
    }
    if (!quote.receivingVault && form.bitcoinFeeEstimate !== quote) {
      throw new Error('Bitcoin transfer details changed. Review the updated estimate.');
    }

    const selected = form.selectedBitcoinVault;
    if (selected) {
      const channel = wallets.bitcoinWallet.findReusableChannelLock(selected);
      if (
        !channel ||
        channel.uuid !== selected.channelUuid ||
        wallets.bitcoinWallet.getChannelFundingAddress(channel) !== destinationAddress
      ) {
        throw new Error('The receiving channel changed. Reopen Send to refresh the destination.');
      }
    }

    const argonFee = requests.reduce((total, request) => total + request.prepared.txFeePlusTip, 0n);
    if (requests.some(request => request.prepared.availableBalance < argonFee)) {
      throw new Error('There is not enough ARGN to pay the Bitcoin transfer network fees.');
    }

    const results = await Promise.allSettled(
      requests.map(({ input, prepared }) => bitcoinLockRelease.submit(input, prepared)),
    );

    const singleRelease = results.length === 1 ? results[0] : undefined;
    if (creation && !creation.tx.followOnTxId && singleRelease?.status === 'fulfilled') {
      getTransactionTracker().createIntentForFollowOnTx(creation).resolve(singleRelease.value);
    }

    const hasPersistedRelease = requests.some(
      request => bitcoinLocks.releases.getById(request.prepared.metadata.releaseId)?.sendId === quote.sendId,
    );
    if (hasPersistedRelease || results.some(result => result.status === 'fulfilled')) {
      emit('goto', 'main');
      return;
    }

    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  } catch (error) {
    form.setFormError(error instanceof Error ? error.message : 'Unable to send Bitcoin.');
  } finally {
    activeBitcoinCreation.value = undefined;
    isInitiatingTransfer.value = false;
  }
}

async function createAnotherTransaction() {
  if (activeArgonTransfer.value) {
    stopArgonProgress?.();
    stopArgonProgress = undefined;
    activeArgonTransfer.value = undefined;
    return;
  }

  const current = activeTransfer.value;
  if (current?.transferState.needsAttention) {
    await outboundTracker.dismissFailedTransfer(current.id);
  } else if (current?.transferState.isComplete) {
    outboundTracker.clearCompletedTransfer(current.id);
  }

  activeTransfer.value = undefined;
}

function trackArgonTransfer(txInfo: TransactionInfo<ITransactionMoveMetadata>) {
  activeArgonTransfer.value = txInfo;
  stopArgonProgress?.();

  const status = txInfo.getStatus();
  Object.assign(argonProgress, {
    progressPct: status.progressPct,
    detail: status.isFinalized ? 'Finalized on Argon.' : 'Preparing transaction...',
    error: status.error?.message ?? '',
  });

  stopArgonProgress = txInfo.subscribeToProgress((progress, error) => {
    Object.assign(argonProgress, {
      progressPct: progress.progressPct,
      detail: progress.progressMessage,
      error: error?.message ?? '',
    });
  });
}

Vue.watch(
  () => moveCapital.data.pendingExternalTransfer,
  txInfo => {
    if (txInfo && !activeBitcoinCreation.value) trackArgonTransfer(txInfo);
  },
  { immediate: true },
);

Vue.onMounted(() => {
  if (props.moveToken) transferForm.value?.setMoveToken(props.moveToken);
  progressRefreshInterval = setInterval(() => (progressNow.value = Date.now()), 1_000);
});

Vue.onUnmounted(() => {
  if (progressRefreshInterval) clearInterval(progressRefreshInterval);
  stopArgonProgress?.();
});
</script>
