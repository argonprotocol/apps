<template>
  <PopoverRoot v-model:open="isOpen">
    <PopoverAnchor asChild>
      <tr
        ref="detailsTrigger"
        tabindex="0"
        aria-haspopup="dialog"
        aria-keyshortcuts="ArrowRight"
        :aria-description="expandable ? 'Press Right Arrow for details.' : undefined"
        :aria-expanded="isOpen"
        :data-state="isOpen ? 'open' : 'closed'"
        :aria-label="`View details for ${details.title}`"
        class="cursor-pointer outline-none"
        @pointerenter="openOnHover"
        @pointerleave="closeOnHover"
        @click.prevent="activateRow"
        @keydown.enter.prevent="activateRow"
        @keydown.space.prevent="activateRow"
        @keydown.right.prevent="pinDetails"
        v-bind="$attrs"
      >
        <slot />
        <td class="w-px" :class="{ 'p-2': $slots.indicator }"><slot name="indicator" /></td>
      </tr>
    </PopoverAnchor>
    <PopoverPortal>
      <PopoverContent
        side="right"
        align="start"
        :sideFlip="false"
        :alignFlip="false"
        :sideOffset="8"
        :collisionPadding="10"
        prioritizePosition
        :style="floatingZIndex"
        :aria-label="`Details for ${details.title}`"
        class="w-80 rounded-md border border-gray-800/20 bg-white text-left font-sans text-sm leading-5 text-slate-600 shadow-xl xl:w-96"
        @pointerenter="hoverClose.stop()"
        @pointerleave="closeOnHover"
        @interactOutside="onInteractOutside"
        @escapeKeyDown="detailsTrigger?.focus()"
        @closeAutoFocus.prevent
        @openAutoFocus="
          event => {
            if (!isPinned) event.preventDefault();
          }
        "
      >
        <div ref="detailsContent" tabindex="-1" class="max-h-96 overflow-y-auto rounded-md outline-none">
          <header class="space-y-1 border-b border-slate-200 px-5 py-3">
            <div class="font-semibold text-slate-700">
              <template v-if="stack && details.category === 'mining'">Mining bids</template>
              <template v-else>{{ details.title }}</template>
            </div>
            <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <time v-if="occurredAt" :datetime="occurredAt.toISOString()" class="text-slate-500">
                {{ occurredAt.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) }}
              </time>
              <nav v-if="links?.length" class="flex flex-wrap gap-x-3 gap-y-1" aria-label="Transaction details">
                <a
                  v-for="reference in links"
                  :key="reference.url"
                  data-transaction-explorer
                  :aria-label="`View ${reference.network} transaction`"
                  :href="reference.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-argon-600 inline-flex items-center gap-1 hover:underline"
                  @click.prevent="openUrl(reference.url)"
                >
                  <template v-if="reference.network === 'Argon'">Details</template>
                  <template v-else>{{ reference.network }}</template>
                  <ArrowTopRightOnSquareIcon class="size-3" />
                </a>
              </nav>
            </div>
          </header>
          <section v-if="stack" class="space-y-3 px-5 py-3">
            <div class="flex items-baseline justify-between gap-5">
              <span v-if="details.category === 'mining'">Bid maximum per seat</span>
              <span v-else>Total amount</span>
              <TransactionAmounts
                :amounts="details.amounts"
                :ranges="stack.amountRanges"
                :perSeat="details.category === 'mining'"
              />
            </div>
            <div v-if="stack.miningResult" class="flex items-baseline justify-between gap-5">
              <span>Average winning bid per seat</span>
              <TransactionAmounts :amounts="{}" :miningResult="stack.miningResult" />
            </div>
            <div
              v-if="stack.argonFees !== undefined || details.category === 'mining'"
              class="flex justify-between gap-5"
            >
              <span v-if="stack.feesAreComplete">Argon fees</span>
              <span v-else>Recorded Argon fees</span>
              <span v-if="stack.argonFees !== undefined">
                <FormattedMoney :microgons="stack.argonFees" fixedCurrency="ARGN" symbol="" />
                ARGN
              </span>
              <span v-else>Unavailable</span>
            </div>
          </section>
          <section
            v-else-if="
              progress || failure || receiptChanges.length || networkIsLoading || networkErrors.length || miningResult
            "
            class="space-y-3 px-5 py-3"
          >
            <TransactionProgress
              v-if="progress && !failure"
              :progress="progress.progressPct"
              :label="progress.detail || progress.stepLabel"
              :hint="progress.hint"
              compact
            />
            <div
              v-if="failure"
              role="note"
              aria-label="Transaction failure"
              class="rounded border border-yellow-400/70 bg-yellow-100 px-3 py-2 leading-5 text-yellow-900"
            >
              <div
                v-if="
                  currentTransaction?.tx.isFinalized &&
                  currentTransaction.hasFailedPostProcessing &&
                  !getTransactionRecordFailureMessage(currentTransaction.tx)
                "
                class="font-semibold"
              >
                Finalized on chain · App processing failed
              </div>
              <div v-else class="font-semibold">Transaction failed</div>
              <p class="mt-1">{{ failure }}</p>
            </div>
            <p v-if="miningResult && !miningResult.seatCountWon">No seats won in this auction.</p>
            <table v-if="receiptChanges.length" class="receipt-breakdown w-full">
              <caption class="sr-only">Transaction breakdown</caption>
              <tbody v-for="change in receiptChanges" :key="change.key">
                <tr v-if="change.amount !== undefined || change.unavailable">
                  <td class="w-7 pr-2">
                    <TransactionTokens :token="change.token" class="receipt-token-icon" />
                  </td>
                  <th scope="row" class="pr-3 text-left font-normal">
                    <template v-if="miningResult && change.key === MoveToken.ARGN">
                      Average winning bid per seat
                    </template>
                    <template v-else>
                      <template v-if="change.source === 'requested'">Requested</template>
                      <template v-else-if="change.source === 'quoted'">Estimated</template>
                      {{ change.label }}
                    </template>
                  </th>
                  <td class="w-px text-right whitespace-nowrap tabular-nums">
                    <template v-if="change.unavailable">Unavailable</template>
                    <template v-else-if="change.amount !== undefined">
                      <template v-if="details.category === 'mining' && change.key === MoveToken.ARGN && !miningResult">
                        <template
                          v-if="
                            !details.amountRanges?.ARGN ||
                            details.amountRanges.ARGN.minimum === details.amountRanges.ARGN.maximum
                          "
                        >
                          Up to&nbsp;
                        </template>
                      </template>
                      <template v-if="change.token === MoveToken.ARGN">
                        <FormattedMoney :microgons="change.amount" fixedCurrency="ARGN" symbol="" />
                        <template
                          v-if="
                            !miningResult &&
                            details.amountRanges?.ARGN &&
                            details.amountRanges.ARGN.maximum !== details.amountRanges.ARGN.minimum
                          "
                        >
                          –
                          <FormattedMoney
                            :microgons="details.amountRanges.ARGN.maximum"
                            fixedCurrency="ARGN"
                            symbol=""
                          />
                        </template>
                      </template>
                      <FormattedMoney
                        v-else-if="change.token === MoveToken.ARGNOT"
                        :micronots="change.amount"
                        fixedCurrency="ARGNOT"
                        symbol=""
                      />
                      <FormattedMoney
                        v-else-if="change.token === UnitOfMeasurement.ETH"
                        :wei="change.amount"
                        fixedCurrency="ETH"
                        symbol=""
                      />
                      <FormattedMoney v-else :satoshis="change.amount" fixedCurrency="BTC" symbol="" />
                      {{ change.token }}
                      <template v-if="details.category === 'mining' && change.key === MoveToken.ARGN">/ seat</template>
                    </template>
                  </td>
                </tr>

                <tr v-if="miningResult && change.key === MoveToken.ARGN && change.amount !== undefined">
                  <td />
                  <th scope="row" class="pr-3 text-left font-normal">Seats won in auction</th>
                  <td class="text-right">{{ miningResult.seatCountWon }}</td>
                </tr>
                <tr v-for="(detail, index) in change.details" :key="index">
                  <td class="w-7 pr-2">
                    <TransactionTokens :token="change.token" class="receipt-token-icon" />
                  </td>
                  <th scope="row" class="pr-3 text-left font-normal">{{ detail.label }}</th>
                  <td class="w-px text-right whitespace-nowrap tabular-nums">
                    <span class="inline-flex">
                      <span v-if="detail.amount > 0n">+</span>
                      <span v-else-if="detail.amount < 0n">−</span>
                      <FormattedMoney
                        v-if="change.token === MoveToken.ARGN"
                        :microgons="bigIntAbs(detail.amount)"
                        fixedCurrency="ARGN"
                        symbol=""
                      />
                      <FormattedMoney
                        v-else-if="change.token === MoveToken.ARGNOT"
                        :micronots="bigIntAbs(detail.amount)"
                        fixedCurrency="ARGNOT"
                        symbol=""
                      />
                      <FormattedMoney
                        v-else-if="change.token === UnitOfMeasurement.ETH"
                        :wei="bigIntAbs(detail.amount)"
                        fixedCurrency="ETH"
                        symbol=""
                      />
                      <FormattedMoney v-else :satoshis="bigIntAbs(detail.amount)" fixedCurrency="BTC" symbol="" />
                    </span>
                    {{ change.token }}
                  </td>
                </tr>

                <tr v-if="change.separateFee !== undefined">
                  <td class="w-7 pr-2">
                    <TransactionTokens :token="change.token" class="receipt-token-icon" />
                  </td>
                  <th scope="row" class="pr-3 text-left font-normal">
                    <template v-if="change.source === 'quoted'">Estimated</template>
                    {{ change.feeLabel }}
                  </th>
                  <td class="w-px text-right whitespace-nowrap tabular-nums">
                    <span class="inline-flex">
                      <span>−</span>
                      <FormattedMoney
                        v-if="change.token === MoveToken.ARGN"
                        :microgons="change.separateFee"
                        fixedCurrency="ARGN"
                        symbol=""
                      />
                      <FormattedMoney
                        v-else-if="change.token === MoveToken.ARGNOT"
                        :micronots="change.separateFee"
                        fixedCurrency="ARGNOT"
                        symbol=""
                      />
                      <FormattedMoney
                        v-else-if="change.token === UnitOfMeasurement.ETH"
                        :wei="change.separateFee"
                        fixedCurrency="ETH"
                        symbol=""
                      />
                      <FormattedMoney v-else :satoshis="change.separateFee" fixedCurrency="BTC" symbol="" />
                    </span>
                    {{ change.token }}
                  </td>
                </tr>
              </tbody>
            </table>
            <p v-if="networkIsLoading" role="status" class="text-xs text-slate-500">Loading network details...</p>
            <div v-if="networkErrors.length" role="status" class="text-xs text-amber-800">
              <p v-for="message in networkErrors" :key="message">{{ message }}</p>
              <button type="button" class="cursor-pointer underline" @click="loadNetworkDetails(true)">Retry</button>
            </div>
          </section>
          <footer
            v-if="
              !stack &&
              (activity?.miningAuction ||
                ethereumAddress ||
                bitcoinVaultName ||
                details.recipientAddress ||
                error ||
                (failure && !isTransactionStep && (canAcknowledge || activity?.transaction)))
            "
            class="space-y-3 border-t border-slate-200 px-5 py-3 text-slate-500"
          >
            <div v-if="activity?.miningAuction" class="space-y-3">
              <div v-if="bidSnapshot" class="flex items-baseline justify-between gap-5">
                <span>Winning bid spend</span>
                <span class="whitespace-nowrap">
                  <FormattedMoney :microgons="bidSnapshot.microgonsBidTotal" fixedCurrency="ARGN" symbol="" />
                  ARGN
                </span>
              </div>
              <button
                v-if="!bidSnapshot"
                type="button"
                :disabled="isRetrievingDetails"
                class="text-argon-600 cursor-pointer underline disabled:cursor-wait disabled:opacity-50"
                @click="retrieveMiningDetails"
              >
                <template v-if="isRetrievingDetails">Retrieving details...</template>
                <template v-else>Retrieve transaction details</template>
              </button>
            </div>
            <div v-if="ethereumAddress" class="space-y-1">
              <p v-if="ethereumWallet">Ethereum wallet: {{ getEthereumWalletDisplayName(ethereumWallet.name) }}</p>
              <p class="font-mono text-xs break-all">Address: {{ ethereumAddress }}</p>
            </div>
            <p v-if="bitcoinVaultName">Vault: {{ bitcoinVaultName }}</p>
            <p v-if="details.recipientAddress && details.recipientAddress !== ethereumAddress" class="break-words">
              Recipient: {{ details.recipientAddress }}
            </p>
            <p v-if="error" role="alert" class="text-amber-800">{{ error }}</p>
            <div v-if="failure && !isTransactionStep && (canAcknowledge || activity?.transaction)" class="text-right">
              <button
                v-if="canAcknowledge"
                type="button"
                class="border-argon-600 text-argon-600 hover:bg-argon-50 w-full cursor-pointer rounded-lg border px-5 py-2.5 font-semibold outline-none focus-visible:bg-slate-100"
                @click="acknowledge"
              >
                Mark Seen
              </button>
              <span v-else class="text-slate-500">Seen</span>
            </div>
          </footer>
        </div>
        <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { useTimeoutFn } from '@vueuse/core';
import { ArrowTopRightOnSquareIcon } from '@heroicons/vue/20/solid';
import { bigIntAbs, MoveToken, UnitOfMeasurement, type IBidsFile } from '@argonprotocol/apps-core';
import { PopoverAnchor, PopoverArrow, PopoverContent, PopoverPortal, PopoverRoot } from 'reka-ui';
import { open as openUrl } from '@tauri-apps/plugin-shell';
import { getTransactionRecordFailureMessage, getObservedTransactionFailureMessage } from '../../lib/TransactionInfo.ts';
import { ExtrinsicType } from '../../interfaces/ITransactionRecord.ts';
import type { IBitcoinRequestLockMetadata } from '../../lib/BitcoinLocks.ts';
import {
  getTransactionReceiptChanges,
  getTransactionActivityDate,
  type groupConsecutiveTransactionRows,
  type decodeWalletActivity,
  type ITransactionNetworkDetails,
} from '../../lib/TransactionDetails.ts';
import FormattedMoney from '../../components/FormattedMoney.vue';
import TransactionTokens from './TransactionTokens.vue';
import TransactionAmounts from './TransactionAmounts.vue';
import TransactionProgress from '../../components/TransactionProgress.vue';
import { usePendingTransactions } from '../../stores/pendingTransactions.ts';
import { useWalletActivity } from '../../stores/walletActivity.ts';
import { getBitcoinLocks } from '../../stores/bitcoin.ts';
import { getVaults } from '../../stores/vaults.ts';
import { useWallets } from '../../stores/wallets.ts';
import { getEthereumWalletDisplayName } from '../../lib/Wallet.ts';
import { useFloatingZIndex } from '../../overlays/helpers/OverlayZIndex.ts';
import type { IMiningCohortFinancialRecord } from '../../interfaces/db/ICohortFrameRecord.ts';

defineOptions({ inheritAttrs: false });
const props = defineProps<{
  activity: Parameters<typeof decodeWalletActivity>[0];
  details: ReturnType<typeof decodeWalletActivity>;
  miningResult?: Pick<IMiningCohortFinancialRecord, 'id' | 'seatCountWon' | 'microgonsBidPerSeat'>;
  stack?: ReturnType<typeof groupConsecutiveTransactionRows>[number];
  expandable?: boolean;
  isTransactionStep?: boolean;
}>();
const emit = defineEmits<{ toggle: [] }>();
const history = useWalletActivity();
const pending = usePendingTransactions();
const bitcoinLocks = getBitcoinLocks();
const vaults = getVaults();
const wallets = useWallets();
const activity = computed(() => ('activityType' in props.activity ? props.activity : undefined));
const transfer = computed(() => ('progress' in props.activity ? props.activity : undefined));
const ethereumAddress = computed(() => {
  const inbound = activity.value?.inboundTransfer ?? transfer.value?.inboundTransfer;
  if (inbound) return inbound.sourceAddress;
  const outbound = activity.value?.outboundTransfer ?? transfer.value?.outboundTransfer;
  if (outbound) return outbound.destinationAddress;
  if (activity.value?.activityType !== 'ethereum' && activity.value?.activityType !== 'tokenGateway') return;
  const address = activity.value.otherParty;
  if (address?.startsWith('0x')) return address;
});
const ethereumWallet = computed(() => {
  if (!ethereumAddress.value) return;
  return wallets.ethereumWallets.findByAddress(ethereumAddress.value);
});
const bitcoinVaultName = computed(() => {
  if (activity.value?.bitcoinReleases) {
    const ids = new Set(
      activity.value.bitcoinReleases.flatMap(release => {
        const vaultId = bitcoinLocks.getLockById(release.lockId)?.vaultId;
        return vaultId === undefined ? [] : [vaultId];
      }),
    );
    return [...ids].map(id => vaults.operatorNamesByVaultId[id] ?? `Vault ${id}`).join(', ');
  }
  let lockId: number | undefined;
  if ('txid' in props.activity) lockId = props.activity.lockId;
  else lockId = transfer.value?.bitcoinUtxo?.lockId ?? transfer.value?.bitcoinRelease?.lockId;
  let vaultId = transfer.value?.bitcoinCreation?.vaultId;
  if (activity.value?.transaction?.extrinsicType === ExtrinsicType.BitcoinRequestLock) {
    const metadata = activity.value.transaction.metadataJson as IBitcoinRequestLockMetadata;
    vaultId = metadata.bitcoin?.vaultId;
  }
  if (lockId !== undefined) vaultId = bitcoinLocks.getLockById(lockId)?.vaultId;
  if (vaultId === undefined) return;
  return vaults.operatorNamesByVaultId[vaultId] ?? `Vault ${vaultId}`;
});
const occurredAt = computed(() => getTransactionActivityDate(props.activity));
const progress = computed(() => {
  if (props.isTransactionStep) return;
  return transfer.value?.progress ?? (activity.value ? history.progress(activity.value) : undefined);
});
const currentTransaction = computed(() => {
  if (props.isTransactionStep) return;
  return activity.value ? history.transactionInfo(activity.value) : undefined;
});
const failure = computed(() => {
  if (transfer.value) return transfer.value.progress.error;
  if (progress.value?.error) return progress.value.error;
  if (activity.value?.inboundTransfer) return activity.value.inboundTransfer.failureReason ?? '';
  if (activity.value?.outboundTransfer) return activity.value.outboundTransfer.failureReason ?? '';
  if (activity.value?.bitcoinReleases)
    return activity.value.bitcoinReleases.find(release => release.statusError)?.statusError ?? '';
  if (activity.value?.observedTransaction)
    return getObservedTransactionFailureMessage(activity.value.observedTransaction) ?? '';
  if (!activity.value?.transaction) return '';
  return (
    getTransactionRecordFailureMessage(currentTransaction.value?.tx ?? activity.value.transaction) ??
    currentTransaction.value?.postProcessingError?.message ??
    ''
  );
});
const canAcknowledge = computed(() => {
  if (props.isTransactionStep) return false;
  if (transfer.value) return pending.canDismiss(transfer.value);
  return !!activity.value && history.needsAcknowledgement(activity.value);
});
const floatingZIndex = useFloatingZIndex(2);
const detailsTrigger = ref<HTMLTableRowElement>();
const isOpen = ref(false);
const isPinned = ref(false);
const detailsContent = ref<HTMLElement>();
const hoverOpen = useTimeoutFn(
  () => {
    isOpen.value = true;
  },
  300,
  { immediate: false },
);
const hoverClose = useTimeoutFn(
  () => {
    if (!isPinned.value) isOpen.value = false;
  },
  100,
  { immediate: false },
);
const error = ref('');
const isRetrievingDetails = ref(false);
const bidSnapshot = shallowRef<IBidsFile>();
const networkDetails = shallowRef<ITransactionNetworkDetails>();
const networkIsLoading = ref(false);
const networkError = ref('');
const networkErrors = computed(() => [
  ...new Set([...(networkDetails.value?.errors ?? []), ...(networkError.value ? [networkError.value] : [])]),
]);
const receiptChanges = computed(() => {
  if (!props.miningResult) return getTransactionReceiptChanges(props.activity, props.details, networkDetails.value);
  const amounts: typeof props.details.amounts = {};
  if (props.miningResult.seatCountWon) amounts.ARGN = props.miningResult.microgonsBidPerSeat;
  return getTransactionReceiptChanges(props.activity, { ...props.details, amounts }, networkDetails.value);
});
const links = computed(() => {
  if (props.stack) return [];
  const hasMultipleTransactions = (activity.value?.transactions?.length ?? 0) > 1;
  if (networkDetails.value) {
    if (hasMultipleTransactions) return networkDetails.value.links.filter(link => link.network !== 'Argon');
    return networkDetails.value.links;
  }
  if (hasMultipleTransactions) return [];
  if (!props.details.trackUrl) return [];
  let network: ITransactionNetworkDetails['links'][number]['network'] = 'Argon';
  if ('txid' in props.activity) network = 'Bitcoin';
  else if (activity.value?.inboundTransfer || activity.value?.outboundTransfer) network = 'Ethereum';
  else if (activity.value?.transfer?.transferType === 'tokenGateway') network = 'Hyperbridge';
  return [{ network, url: props.details.trackUrl }];
});
const networkIdentity = computed(() => {
  const record = props.activity;
  if ('txid' in record) return JSON.stringify(['bitcoin', record.id, record.txid, record.vout]);
  let releases = record.bitcoinReleases;
  if (!('activityType' in record) && !releases && record.bitcoinRelease) releases = [record.bitcoinRelease];
  const releaseIdentity = releases?.map(release => [
    release.id,
    release.bitcoinTxid,
    release.status,
    release.bitcoinConfirmedHeight,
    release.bitcoinNetworkFee.toString(),
  ]);
  if ('activityType' in record)
    return JSON.stringify([
      record.id,
      record.blockHash,
      record.extrinsicIndex,
      record.transactions?.map(transaction => [transaction.id, transaction.blockHash, transaction.blockExtrinsicIndex]),
      record.observedTransactions?.map(transaction => [
        transaction.id,
        transaction.blockHash,
        transaction.blockExtrinsicIndex,
      ]),
      record.inboundTransfer?.sourceTxHash,
      record.inboundTransfer?.sourceBlockHash,
      record.outboundTransfer?.targetTxHash,
      record.outboundTransfer?.targetBlockHash,
      releaseIdentity,
    ]);
  return JSON.stringify([
    record.direction,
    record.id,
    record.inboundTransfer?.persistedRecord?.sourceTxHash,
    record.inboundTransfer?.persistedRecord?.sourceBlockHash,
    record.outboundTransfer?.persistedRecord?.targetTxHash,
    record.outboundTransfer?.persistedRecord?.targetBlockHash,
    releaseIdentity,
    record.bitcoinUtxo?.txid,
  ]);
});
let networkRequest = 0;
let loadedIdentity = '';
let networkRead: { identity: string; promise: Promise<ITransactionNetworkDetails> } | undefined;
watch([isOpen, networkIdentity], () => {
  networkRequest++;
  if (isOpen.value) void loadNetworkDetails();
  else {
    networkIsLoading.value = false;
    isPinned.value = false;
    hoverOpen.stop();
    hoverClose.stop();
  }
});

function openOnHover(event: PointerEvent): void {
  if (event.pointerType === 'touch') return;
  hoverClose.stop();
  hoverOpen.start();
}

function closeOnHover(): void {
  hoverOpen.stop();
  hoverClose.start();
}

function activateRow(): void {
  if (props.expandable) {
    hoverOpen.stop();
    hoverClose.stop();
    isOpen.value = false;
    emit('toggle');
    return;
  }
  void pinDetails();
}

async function pinDetails(): Promise<void> {
  hoverOpen.stop();
  hoverClose.stop();
  if (isPinned.value) {
    isOpen.value = false;
    return;
  }
  isPinned.value = true;
  isOpen.value = true;
  await nextTick();
  detailsContent.value?.focus({ preventScroll: true });
}

function onInteractOutside(event: Event): void {
  if (event.target instanceof Node && detailsTrigger.value?.contains(event.target)) event.preventDefault();
}

async function loadNetworkDetails(force = false): Promise<void> {
  if (activity.value?.miningAuction) return;
  if (!isOpen.value || props.stack || props.isTransactionStep) return;
  const identity = networkIdentity.value;
  const previous = loadedIdentity === identity ? networkDetails.value : undefined;
  if (previous && !previous.errors.length && !force) return;
  if (loadedIdentity !== identity) networkDetails.value = undefined;
  loadedIdentity = identity;
  const request = ++networkRequest;
  networkIsLoading.value = true;
  networkError.value = '';
  let read = networkRead;
  if (!read || read.identity !== identity) {
    read = { identity, promise: history.readNetworkDetails(props.activity, previous) };
    networkRead = read;
  }
  try {
    const details = await read.promise;
    if (networkRead === read && loadedIdentity === identity && networkIdentity.value === identity)
      networkDetails.value = details;
  } catch {
    if (request === networkRequest) networkError.value = 'Network details could not be loaded.';
  } finally {
    if (networkRead === read) networkRead = undefined;
    if (request === networkRequest) networkIsLoading.value = false;
  }
}

async function retrieveMiningDetails(): Promise<void> {
  if (!activity.value?.miningAuction || isRetrievingDetails.value) return;
  isPinned.value = true;
  isRetrievingDetails.value = true;
  error.value = '';
  try {
    bidSnapshot.value = await history.retrieveMiningDetails(activity.value);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    isRetrievingDetails.value = false;
  }
}

async function acknowledge(): Promise<void> {
  try {
    if (transfer.value) await pending.dismiss(transfer.value);
    else if (activity.value) await history.acknowledge(activity.value);
    error.value = transfer.value ? pending.error : '';
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  }
}
</script>
<style scoped>
@reference "../../main.css";

.receipt-breakdown th,
.receipt-breakdown td {
  @apply py-1.5 align-middle text-sm leading-4;
}

.receipt-token-icon {
  @apply flex;
}
</style>
