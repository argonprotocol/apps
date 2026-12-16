<template>
  <DialogRoot v-if="openWallet" :open="true" :modal="true" @update:open="handleDialogOpen">
    <DialogPortal>
      <DialogOverlay asChild>
        <BgOverlay
          class="bg-black/40"
          :style="{ zIndex: getOverlayBackdropZIndex(openWallet.zIndex) }"
          :blurContent="true"
          @pointerdown.capture="dialogDismissRequested = false"
          @close="closeFromBackdrop"
        />
      </DialogOverlay>
      <DialogContent
        :aria-describedby="undefined"
        :style="{ zIndex: openWallet.zIndex }"
        @escapeKeyDown.prevent="closeOverlay"
        class="pointer-events-none! fixed inset-0"
      >
        <DialogTitle class="sr-only">Internal App Wallet</DialogTitle>
        <div
          :ref="setWalletRef"
          data-testid="WalletOverlay"
          :style="{
            top: `calc(50% + ${draggable.modalPosition.y}px)`,
            left: `calc(50% + ${draggable.modalPosition.x}px)`,
            transform: 'translate(-50%, -50%)',
          }"
          class="pointer-events-auto absolute z-10 flex min-h-140 items-stretch focus:outline-none"
          @mousedown="focusWallet"
        >
          <div>
            <div
              :class="
                twMerge(
                  openWallet.centerView.type === 'addEthereum' ? '' : 'bg-neutral-600',
                  activeConnectorId ? 'bg-neutral-600/50' : '',
                )
              "
              class="relative z-20 flex h-full w-120 shrink-0 p-2"
            >
              <div
                v-if="openWallet.centerView.type !== 'addEthereum'"
                aria-hidden="true"
                class="pointer-events-none absolute inset-0.5 shadow-sm/40"
              >
                <svg class="h-full w-full overflow-visible text-neutral-400">
                  <rect
                    x="0"
                    y="0"
                    width="100%"
                    height="100%"
                    rx="8"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="4"
                    stroke-dasharray="8 4"
                  />
                </svg>
              </div>
              <div
                :class="activeConnectorId ? 'bg-neutral-300/80' : 'bg-white'"
                class="absolute top-2 right-2 bottom-2 left-2 rounded-lg border border-black/60 shadow-sm/30"
              />
              <section
                :class="activeConnectorId ? 'pointer-events-none opacity-70' : ''"
                class="relative w-full overflow-visible"
              >
                <ArrowCalloutButton
                  v-if="
                    !connectorSelectionIsActive &&
                    (controller.bitcoinGuideStep === 'liquid' || controller.bitcoinGuideStep === 'pending')
                  "
                  guidance="Close your wallet, then open Bitcoin Liquids to continue."
                  class="absolute top-4 right-3 z-50 translate-x-[calc(100%+0.75rem)]"
                />
                <WalletViewMain
                  v-if="openWallet.centerView.type === 'main'"
                  :bitcoinExpiryNotices="bitcoinExpiryNotices"
                  :bitcoinRenewals="bitcoinRenewals"
                  :bitcoinRenewalLockUuid="openWallet.centerView.bitcoinRenewalLockUuid"
                  :commitmentSnapshot="commitmentSnapshot"
                  :withdrawalNotices="withdrawalNotices ?? undefined"
                  :isDragging="draggable.isDragging"
                  :showGuidance="openWallet.showGuidance"
                  :guidanceContext="openWallet.guidanceContext"
                  @dragStart="draggable.onMouseDown($event)"
                  @goto="showView"
                  @openBitcoinConnector="openBitcoinConnector"
                  @close="closeOverlay"
                />
                <WalletViewBitcoinRenewal
                  v-else-if="openWallet.centerView.type === 'bitcoinRenewal'"
                  :key="openWallet.centerView.lockUuid"
                  :lockUuid="openWallet.centerView.lockUuid"
                  :isDragging="draggable.isDragging"
                  @dragStart="draggable.onMouseDown($event)"
                  @goto="showView"
                  @close="closeOverlay"
                />
                <WalletViewSend
                  v-else-if="
                    openWallet.centerView.type === 'send' ||
                    (openWallet.centerView.type === 'withdrawals' && openWallet.centerView.returnTo === 'send')
                  "
                  v-show="openWallet.centerView.type === 'send'"
                  :commitmentSnapshot="commitmentSnapshot"
                  :isCommitmentLoading="
                    earnings.isCommitmentPending ||
                    (earnings.commitmentSnapshot?.status !== 'not-activated' &&
                      !commitmentSnapshot &&
                      (earnings.isCommitmentLoading || isLoadingWithdrawalNotices))
                  "
                  :commitmentError="earnings.commitmentError || withdrawalNoticesError"
                  :moveToken="openWallet.centerView.type === 'send' ? openWallet.centerView.moveToken : undefined"
                  :isDragging="draggable.isDragging"
                  :showBack="openWallet.showBack"
                  :activeConnector="openWallet.activeConnector"
                  @dragStart="draggable.onMouseDown($event)"
                  @goto="showView"
                  @close="closeOverlay"
                  @refreshCommitment="refreshWalletCommitment"
                />
                <WalletViewWithdrawals
                  v-if="openWallet.centerView.type === 'withdrawals'"
                  :isDragging="draggable.isDragging"
                  :initialAsset="openWallet.centerView.asset"
                  :notices="withdrawalNotices"
                  :noticesError="withdrawalNoticesError"
                  :transactions="activeWithdrawalTransactions"
                  @dragStart="draggable.onMouseDown($event)"
                  @back="showView(openWallet.centerView.returnTo ?? 'main')"
                  @close="closeOverlay"
                  @refresh="refreshWalletCommitment"
                />
                <WalletViewReceive
                  v-else-if="openWallet.centerView.type === 'receive'"
                  :isDragging="draggable.isDragging"
                  :showBack="openWallet.showBack"
                  :showGuidance="openWallet.showGuidance"
                  :guidanceContext="openWallet.guidanceContext"
                  @dragStart="draggable.onMouseDown($event)"
                  @goto="showView"
                  @openBitcoinConnector="openBitcoinConnector"
                  @close="closeOverlay"
                />
                <WalletViewPrivateKey
                  v-else-if="openWallet.centerView.type === 'privateKey'"
                  :isDragging="draggable.isDragging"
                  :showBack="openWallet.showBack"
                  :showGuidance="openWallet.showGuidance"
                  :guidanceContext="openWallet.guidanceContext"
                  @dragStart="draggable.onMouseDown($event)"
                  @goto="showView"
                  @close="closeOverlay"
                />
                <WalletViewUnattachedBitcoinList
                  v-else-if="openWallet.centerView.type === 'unattachedBitcoinList'"
                  :isDragging="draggable.isDragging"
                  @dragStart="draggable.onMouseDown($event)"
                  @goto="showView"
                  @close="closeOverlay"
                />
                <template v-else-if="openWallet.centerView.type === 'unattachedBitcoin'">
                  <WalletViewUnattachedBitcoin
                    v-if="unattachedBitcoinView"
                    :key="unattachedBitcoinView.record.id"
                    :record="unattachedBitcoinView.record"
                    :lock="unattachedBitcoinView.lock"
                    :isDragging="draggable.isDragging"
                    :showBack="openWallet.showBack"
                    @dragStart="draggable.onMouseDown($event)"
                    @goto="showView"
                    @close="closeOverlay"
                  />
                </template>
                <WalletViewAddConnector
                  v-else-if="openWallet.centerView.type === 'addEthereum'"
                  :initialStep="openWallet.centerView.initialStep"
                  :isDragging="draggable.isDragging"
                  @dragStart="draggable.onMouseDown($event)"
                  @close="closeOverlay"
                  @complete="completeAddConnector"
                />
              </section>
            </div>
            <section
              v-if="openWallet.centerView.type !== 'addEthereum'"
              class="absolute top-0 right-full flex h-full flex-col justify-between py-5"
            >
              <article
                :class="
                  connectorSelectionIsActive && highlightedConnectorId !== WalletType.bitcoin
                    ? 'pointer-events-none opacity-20'
                    : ''
                "
                class="flex flex-row items-center"
              >
                <Connector
                  :wallet="walletStore.bitcoinWallet"
                  :guidance="
                    controller.bitcoinGuideStep === 'wallet' &&
                    !connectorSelectionIsActive &&
                    !bitcoinTransferDirections.includes('inbound')
                      ? 'Choose Bitcoin to send Bitcoin to your wallet.'
                      : undefined
                  "
                  :bitcoinChannelUuid="openWallet.bitcoinChannelUuid"
                  :bitcoinChannelVaultId="openWallet.bitcoinChannelVaultId"
                  direction="left"
                  :open="openWallet.activeConnector === walletStore.bitcoinWallet"
                  :transferDirections="bitcoinTransferDirections"
                  @update:open="updateBitcoinConnector($event)"
                />
                <ConnectorTransferActivity side="left" :transferDirections="bitcoinTransferDirections" />
              </article>
              <article
                v-for="wallet of leftExternalConnectors"
                :key="wallet.id"
                :class="
                  connectorSelectionIsActive && highlightedConnectorId !== wallet.id
                    ? 'pointer-events-none opacity-20'
                    : ''
                "
                class="flex flex-row items-center"
              >
                <Connector
                  direction="left"
                  :wallet="wallet"
                  :guidance="
                    controller.isTransferGuideActive &&
                    !connectorSelectionIsActive &&
                    !pendingGuideTransfer &&
                    wallet === transferGuideWallet
                      ? 'Open your Ethereum wallet to transfer ARGN.'
                      : undefined
                  "
                  :transferGuidance="
                    controller.isTransferGuideActive && wallet === transferGuideWallet
                      ? 'Transfer ARGN into your app wallet.'
                      : undefined
                  "
                  :open="isEthereumConnectorOpen(wallet)"
                  :transferDirections="getTransferDirections(wallet.id!)"
                  @update:open="updateEthereumConnector(wallet, $event)"
                />
                <ConnectorTransferActivity side="left" :transferDirections="getTransferDirections(wallet.id!)" />
              </article>
              <article
                v-for="slot in 2 - leftExternalConnectors.length"
                :key="`left-external-connector-${slot}`"
                :class="connectorSelectionIsActive ? 'pointer-events-none opacity-20' : ''"
                class="flex flex-row items-center"
              >
                <Connector direction="left" :open="false" @addConnector="openAddConnectorFromOverlay" />
                <svg aria-hidden="true" class="relative mx-1 h-1 w-40 text-neutral-400/80 shadow-sm/40">
                  <line x1="0" x2="100%" y1="2" y2="2" stroke="currentColor" stroke-width="4" stroke-dasharray="8 4" />
                </svg>
              </article>
            </section>

            <section
              v-if="openWallet.centerView.type !== 'addEthereum'"
              class="absolute top-0 left-full flex h-full flex-col justify-between py-5"
            >
              <article
                v-for="wallet of rightExternalConnectors"
                :key="wallet.id"
                :class="
                  connectorSelectionIsActive && highlightedConnectorId !== wallet.id
                    ? 'pointer-events-none opacity-20'
                    : ''
                "
                class="flex flex-row items-center"
              >
                <ConnectorTransferActivity side="right" :transferDirections="getTransferDirections(wallet.id!)" />
                <Connector
                  direction="right"
                  :wallet="wallet"
                  :guidance="
                    controller.isTransferGuideActive &&
                    !connectorSelectionIsActive &&
                    !pendingGuideTransfer &&
                    wallet === transferGuideWallet
                      ? 'Open your Ethereum wallet to transfer ARGN.'
                      : undefined
                  "
                  :transferGuidance="
                    controller.isTransferGuideActive && wallet === transferGuideWallet
                      ? 'Transfer ARGN into your app wallet.'
                      : undefined
                  "
                  :open="isEthereumConnectorOpen(wallet)"
                  :transferDirections="getTransferDirections(wallet.id!)"
                  @update:open="updateEthereumConnector(wallet, $event)"
                />
              </article>
              <article
                v-for="slot in 3 - rightExternalConnectors.length"
                :key="`right-external-connector-${slot}`"
                :class="connectorSelectionIsActive ? 'pointer-events-none opacity-20' : ''"
                class="flex flex-row items-center"
              >
                <svg aria-hidden="true" class="relative mx-1 h-1 w-40 text-neutral-400/80 shadow-sm/40">
                  <line x1="0" x2="100%" y1="2" y2="2" stroke="currentColor" stroke-width="4" stroke-dasharray="8 4" />
                </svg>
                <Connector
                  direction="right"
                  :open="false"
                  :guidance="
                    controller.isTransferGuideActive &&
                    !connectorSelectionIsActive &&
                    !ethereumWallets.length &&
                    slot === 1
                      ? 'Connect your Ethereum wallet.'
                      : undefined
                  "
                  @addConnector="openAddConnectorFromOverlay"
                />
              </article>
            </section>
          </div>
        </div>
        <WalletBottomBar
          v-if="openWallet.centerView.type !== 'addEthereum'"
          :showTransferGuide="controller.isTransferGuideActive && !connectorSelectionIsActive"
          :showBitcoinGuide="controller.bitcoinGuideStep === 'wallet' && !connectorSelectionIsActive"
          :class="activeConnectorId ? 'opacity-30' : ''"
        />
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { MoveToken, type AccountWithdrawalNotice } from '@argonprotocol/apps-core';
import { DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { twMerge } from 'tailwind-merge';
import BgOverlay from '../components/BgOverlay.vue';
import ArrowCalloutButton from '../components/ArrowCalloutButton.vue';
import { useCertificationController } from '../stores/certificationController.ts';
import basicEmitter, { type IWalletGuidanceContext, type IWalletOverlayOptions } from '../emitters/basicEmitter.ts';
import type { WalletForEthereum } from '../lib/WalletForEthereum.ts';
import { WalletType } from '../lib/Wallet.ts';
import Draggable from '../overlays/helpers/Draggable.ts';
import {
  getOverlayBackdropZIndex,
  provideOverlayContentZIndex,
  releaseOverlayZIndex,
  reserveOverlayZIndex,
} from '../overlays/helpers/OverlayZIndex.ts';
import { useBasics } from '../stores/basics.ts';
import { getBitcoinLocks } from '../stores/bitcoin.ts';
import { getEthereumMoveTracker } from '../stores/moveFromEthereum.ts';
import { getEthereumOutboundTransferTracker } from '../stores/moveToEthereum.ts';
import { getWalletsForArgon, useWallets } from '../stores/wallets.ts';
import { useEarnings } from '../stores/earnings.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import type { TransactionInfo } from '../lib/TransactionInfo.ts';
import WalletBottomBar from './components/WalletBottomBar.vue';
import Connector from './components/Connector.vue';
import ConnectorTransferActivity from './components/ConnectorTransferActivity.vue';
import { isCrosschainTransferActive, type ICrosschainTransferDirection } from './components/crosschainTransferView.ts';
import WalletViewAddConnector from './components/WalletViewAddConnector.vue';
import WalletViewMain from './components/WalletViewMain.vue';
import WalletViewBitcoinRenewal from './components/WalletViewBitcoinRenewal.vue';
import WalletViewPrivateKey from './components/WalletViewPrivateKey.vue';
import WalletViewReceive from './components/WalletViewReceive.vue';
import WalletViewSend from './components/WalletViewSend.vue';
import WalletViewWithdrawals from './components/WalletViewWithdrawals.vue';
import WalletViewUnattachedBitcoin from './components/WalletViewUnattachedBitcoin.vue';
import WalletViewUnattachedBitcoinList from './components/WalletViewUnattachedBitcoinList.vue';
import {
  getInitialAddWalletOverlayState,
  getInitialWalletOverlayState,
  showAddWalletInOverlay,
  showWalletView,
  type IWalletConnector,
  type IWalletOverlayState,
  type IWalletView,
  type IBitcoinRenewalProgress,
} from './walletOverlayState.ts';
import type { IBitcoinLockExpiryNotice } from '../lib/Alerts.ts';

defineProps<{
  bitcoinExpiryNotices?: IBitcoinLockExpiryNotice[];
  bitcoinRenewals?: IBitcoinRenewalProgress[];
}>();

type IOpenWallet = IWalletOverlayState & {
  bitcoinChannelUuid?: string;
  bitcoinChannelVaultId?: number;
  showGuidance: boolean;
  guidanceContext?: IWalletGuidanceContext;
  zIndex: number;
};

const basics = useBasics();
const controller = useCertificationController();
const bitcoinLocks = getBitcoinLocks();
const walletStore = useWallets();
const walletsForArgon = getWalletsForArgon();
const earnings = useEarnings();
const transactionTracker = getTransactionTracker();
const openWallet = Vue.ref<IOpenWallet>();
const commitmentSnapshot = Vue.computed(() => {
  if (earnings.commitmentSnapshot?.status === 'ready') return earnings.commitmentSnapshot;
});
const withdrawalNotices = Vue.shallowRef<AccountWithdrawalNotice[] | null>();
const isLoadingWithdrawalNotices = Vue.ref(false);
const withdrawalNoticesError = Vue.ref('');
const observedWithdrawalTransactions = new WeakSet<Promise<void>>();
const withdrawalTransactionRevision = Vue.ref(0);
let withdrawalNoticesRead = 0;
let withdrawalNoticesAccount = '';

const activeWithdrawalTransactions = Vue.computed(() => {
  void withdrawalTransactionRevision.value;
  return transactionTracker.data.txInfos.filter(info => {
    if (info.tx.accountAddress !== walletStore.defaultArgonWallet.address) return false;
    if (
      info.tx.extrinsicType !== ExtrinsicType.AccountCommitmentRequestWithdrawable &&
      info.tx.extrinsicType !== ExtrinsicType.AccountCommitmentCommitWithdrawable
    ) {
      return false;
    }
    return !info.isPostProcessed;
  });
});

Vue.watch(
  activeWithdrawalTransactions,
  transactions => {
    for (const info of transactions) {
      const postProcessing = info.waitForPostProcessing;
      if (observedWithdrawalTransactions.has(postProcessing)) continue;
      observedWithdrawalTransactions.add(postProcessing);
      void postProcessing.then(
        () => {
          withdrawalTransactionRevision.value++;
          return refreshWalletCommitment();
        },
        () => {
          withdrawalTransactionRevision.value++;
        },
      );
    }
  },
  { immediate: true },
);
const unattachedBitcoinView = Vue.computed(() => {
  const centerView = openWallet.value?.centerView;
  if (centerView?.type !== 'unattachedBitcoin') return;
  // Retain completed returns while still leaving this view if the deposit becomes lock funding.
  const record = walletStore.bitcoinWallet
    .getUnattachedDeposits({ includeReturned: true })
    .find(record => record.id === centerView.recordId);
  const lock = record ? bitcoinLocks.getLockById(record.lockId) : undefined;
  return record && lock ? { record, lock } : undefined;
});
Vue.watch(unattachedBitcoinView, view => {
  if (!view && openWallet.value?.centerView.type === 'unattachedBitcoin') showView('main');
});
const ethereumWallets = Vue.computed(() => walletStore.ethereumWallets.persistedWallets);

const activeConnectorId = Vue.computed<string | number | undefined>(() => {
  if (openWallet.value?.activeConnector?.type === WalletType.bitcoin) return WalletType.bitcoin;
  return openWallet.value?.activeConnector?.id;
});
const connectorSelectionIsActive = Vue.computed(() => activeConnectorId.value !== undefined);
const highlightedConnectorId = activeConnectorId;
const draggable = Vue.reactive(new Draggable({ constrainToViewport: false }));
const inboundTracker = getEthereumMoveTracker();
const outboundTracker = getEthereumOutboundTransferTracker();
const pendingGuideTransfer = Vue.computed(() =>
  Object.values(inboundTracker.data.transfersById).find(
    transfer => transfer.moveToken === MoveToken.ARGN && isCrosschainTransferActive(transfer.transferState),
  ),
);
const transferGuideWallet = Vue.computed(() => {
  const sourceAddress =
    pendingGuideTransfer.value?.persistedRecord?.sourceAddress ?? pendingGuideTransfer.value?.sourceAddress;
  return (
    ethereumWallets.value.find(wallet => wallet.address.toLowerCase() === sourceAddress?.toLowerCase()) ??
    ethereumWallets.value.find(wallet => wallet.data.availableMicrogons > 0n) ??
    ethereumWallets.value[0]
  );
});
const leftExternalConnectors = Vue.computed(() => {
  return ethereumWallets.value.filter((_, index) => index % 2 === 1).slice(0, 2);
});
const rightExternalConnectors = Vue.computed(() => {
  return ethereumWallets.value.filter((_, index) => index % 2 === 0).slice(0, 3);
});
const bitcoinTransferDirections = Vue.computed<ICrosschainTransferDirection[]>(() => {
  const directions: ICrosschainTransferDirection[] = [];
  if (walletStore.bitcoinWallet.getPendingInboundUtxos().length > 0) directions.push('inbound');
  if (walletStore.bitcoinWallet.getPendingChannelReleases().length > 0) directions.push('outbound');
  return directions;
});
const activeTransferDirectionsByWalletRecordId = Vue.computed(() => {
  const walletRecordIdByAddress = new Map(
    ethereumWallets.value.map(wallet => [wallet.address.toLowerCase(), wallet.id!]),
  );
  const directionsByWalletRecordId = new Map<number, ICrosschainTransferDirection[]>();

  function addDirection(address: string | undefined, direction: ICrosschainTransferDirection) {
    if (!address) return;
    const walletRecordId = walletRecordIdByAddress.get(address.toLowerCase());
    if (walletRecordId === undefined) return;
    const directions = directionsByWalletRecordId.get(walletRecordId) ?? [];
    if (!directions.includes(direction)) directions.push(direction);
    directionsByWalletRecordId.set(walletRecordId, directions);
  }

  for (const transfer of Object.values(inboundTracker.data.transfersById)) {
    if (!isCrosschainTransferActive(transfer.transferState)) continue;
    addDirection(transfer.persistedRecord?.sourceAddress ?? transfer.sourceAddress, 'inbound');
  }

  for (const transfer of Object.values(outboundTracker.data.transfersById)) {
    if (!isCrosschainTransferActive(transfer.transferState)) continue;
    addDirection(transfer.persistedRecord?.destinationAddress ?? transfer.destinationAddress, 'outbound');
  }

  return directionsByWalletRecordId;
});
let dialogDismissRequested = false;

provideOverlayContentZIndex(Vue.computed(() => openWallet.value?.zIndex ?? 0));

function focusWallet() {
  if (!openWallet.value) return;
  openWallet.value.zIndex = reserveOverlayZIndex(openWallet.value.zIndex);
}

function updateActiveConnector(wallet: IWalletConnector | undefined) {
  if (!openWallet.value) return;
  openWallet.value.activeConnector = wallet;
}

async function refreshWalletCommitment(): Promise<void> {
  await earnings.refreshCommitment();
  await refreshWithdrawalNotices();
}

async function refreshWithdrawalNotices(): Promise<void> {
  const read = ++withdrawalNoticesRead;
  const account = walletStore.defaultArgonWallet.address;
  if (account !== withdrawalNoticesAccount) {
    withdrawalNotices.value = undefined;
    withdrawalNoticesAccount = account;
  }
  isLoadingWithdrawalNotices.value = false;
  withdrawalNoticesError.value = '';

  if (read !== withdrawalNoticesRead || account !== walletStore.defaultArgonWallet.address) return;
  if (earnings.commitmentSnapshot?.status === 'ready') {
    withdrawalNotices.value = undefined;
    return;
  }

  isLoadingWithdrawalNotices.value = true;
  try {
    const notices = await walletsForArgon.readAccountWithdrawalNotices();
    if (read === withdrawalNoticesRead && account === walletStore.defaultArgonWallet.address) {
      withdrawalNotices.value = notices;
    }
  } catch (error) {
    if (read === withdrawalNoticesRead && account === walletStore.defaultArgonWallet.address) {
      withdrawalNoticesError.value = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (read === withdrawalNoticesRead && account === walletStore.defaultArgonWallet.address) {
      isLoadingWithdrawalNotices.value = false;
    }
  }
}

const openWalletOverlay = async (options: IWalletOverlayOptions) => {
  if (!walletStore.isLoaded) {
    try {
      await walletStore.load();
    } catch (error) {
      console.error('Failed to load wallets before opening wallet overlay', error);
    }
  }

  if (!requestedWalletIsAvailable(options.wallet)) {
    console.error(`Requested ${options.wallet.type} wallet is no longer available.`);
    return;
  }
  const activeConnector = options.wallet.type === WalletType.argon ? undefined : options.wallet;

  if (activeConnector?.type === WalletType.ethereum) await refreshEthereumWalletIfNeeded(activeConnector);
  void refreshWalletCommitment();

  if (openWallet.value) {
    Object.assign(openWallet.value, getInitialWalletOverlayState(activeConnector, options.view));
    openWallet.value.bitcoinChannelUuid = options.bitcoinChannelUuid;
    openWallet.value.bitcoinChannelVaultId = options.bitcoinChannelVaultId;
    openWallet.value.showGuidance = options.showGuidance ?? false;
    openWallet.value.guidanceContext = options.guidanceContext;
    focusWallet();
    return;
  }

  resetOverlayPresentation();
  const initialState = getInitialWalletOverlayState(activeConnector, options.view);
  openWallet.value = {
    ...initialState,
    bitcoinChannelUuid: options.bitcoinChannelUuid,
    bitcoinChannelVaultId: options.bitcoinChannelVaultId,
    showGuidance: options.showGuidance ?? false,
    guidanceContext: options.guidanceContext,
    zIndex: reserveOverlayZIndex(),
  };
  syncOverlayState();
};

function openBitcoinLockRenewalNotice({ uuid }: Pick<IBitcoinLockExpiryNotice['lock'], 'uuid'>) {
  void openWalletOverlay({
    wallet: walletStore.argonWallets.defaultArgonWallet,
    view: { type: 'main', bitcoinRenewalLockUuid: uuid },
  });
}

function openBitcoinLockRenewal({ uuid }: Pick<IBitcoinLockExpiryNotice['lock'], 'uuid'>) {
  basicEmitter.emit('closeAllOverlays');
  void openWalletOverlay({
    wallet: walletStore.argonWallets.defaultArgonWallet,
    view: { type: 'bitcoinRenewal', lockUuid: uuid },
  });
}

function showView(view: IWalletView) {
  if (!openWallet.value) return;
  Object.assign(openWallet.value, showWalletView(openWallet.value, view, openWallet.value.activeConnector));
}

function openAddConnectorFromOverlay() {
  if (!openWallet.value) return;
  Object.assign(openWallet.value, showAddWalletInOverlay(openWallet.value, 'external'));
}

function openBitcoinConnector() {
  if (!openWallet.value) return;
  Object.assign(openWallet.value, showWalletView(openWallet.value, 'main', walletStore.bitcoinWallet));
}

async function completeAddConnector(wallet: WalletForEthereum) {
  if (!openWallet.value) return;
  await refreshEthereumWalletIfNeeded(wallet);
  Object.assign(openWallet.value, showWalletView(openWallet.value, 'main', wallet));
}

async function openAddWalletPanel(
  initialStep: 'choice' | 'external',
  showGuidance = false,
  guidanceContext?: IWalletGuidanceContext,
) {
  if (!walletStore.isLoaded) {
    try {
      await walletStore.load();
    } catch (error) {
      console.error('Failed to load wallets before opening Add Wallet', error);
    }
  }
  if (openWallet.value) {
    Object.assign(openWallet.value, showAddWalletInOverlay(openWallet.value, initialStep));
    openWallet.value.showGuidance = showGuidance;
    openWallet.value.guidanceContext = guidanceContext;
    focusWallet();
    return;
  }

  resetOverlayPresentation();
  openWallet.value = {
    ...getInitialAddWalletOverlayState(initialStep),
    showGuidance,
    guidanceContext,
    zIndex: reserveOverlayZIndex(),
  };
  syncOverlayState();
}

function requestedWalletIsAvailable(wallet: IWalletOverlayOptions['wallet']): boolean {
  if (wallet.type === WalletType.argon) return wallet === walletStore.argonWallets.defaultArgonWallet;
  if (wallet.type === WalletType.bitcoin) return wallet === walletStore.bitcoinWallet;
  return walletStore.ethereumWallets.persistedWallets.includes(wallet);
}

async function refreshEthereumWalletIfNeeded(wallet: WalletForEthereum) {
  if (!wallet.data.balanceUpdatedAt) await wallet.refresh();
}

function refreshEthereumBalancesOnFocus() {
  if (!openWallet.value) return;
  void Promise.all(ethereumWallets.value.map(wallet => wallet.refresh())).catch(error => {
    console.error('Failed to refresh Ethereum balances after window focus', error);
  });
}

function ethereumWalletDisconnected({ wallet }: { wallet: WalletForEthereum }) {
  if (openWallet.value?.activeConnector === wallet) {
    openWallet.value.activeConnector = undefined;
  }
}

function closeOverlay() {
  if (openWallet.value) releaseOverlayZIndex(openWallet.value.zIndex);
  openWallet.value = undefined;
  syncOverlayState();
}

function syncOverlayState() {
  basics.overlayIsOpen = openWallet.value !== undefined;
}

function isEthereumConnectorOpen(wallet: WalletForEthereum) {
  return openWallet.value?.activeConnector === wallet;
}

function getTransferDirections(walletRecordId: number) {
  return activeTransferDirectionsByWalletRecordId.value.get(walletRecordId) ?? [];
}

function updateBitcoinConnector(isOpen: boolean) {
  updateActiveConnector(isOpen ? walletStore.bitcoinWallet : undefined);
}

function updateEthereumConnector(wallet: WalletForEthereum, isOpen: boolean) {
  updateActiveConnector(isOpen ? wallet : undefined);
}

function setWalletRef(element: Element | Vue.ComponentPublicInstance | null) {
  draggable.setModalRef(element);
}

function handleDialogOpen(isOpen: boolean) {
  if (!isOpen) dialogDismissRequested = true;
}

function closeFromBackdrop() {
  if (!dialogDismissRequested) return;
  dialogDismissRequested = false;
  closeOverlay();
}

function resetOverlayPresentation() {
  draggable.modalPosition.x = 0;
  draggable.modalPosition.y = 0;
  dialogDismissRequested = false;
}

let lastFinalizedFrameId: number | undefined;
const unsubscribeFinalized = walletsForArgon.events.on('sync:finalized', header => {
  if (header.frameId === undefined || header.frameId === lastFinalizedFrameId) return;
  lastFinalizedFrameId = header.frameId;
  const view = openWallet.value?.centerView.type;
  if (view === 'main' || view === 'send' || view === 'withdrawals') void refreshWithdrawalNotices();
});

basicEmitter.on('openWalletOverlay', openWalletOverlay);
basicEmitter.on('openBitcoinLockRenewalNotice', openBitcoinLockRenewalNotice);
basicEmitter.on('openBitcoinLockRenewal', openBitcoinLockRenewal);
basicEmitter.on('openWalletOverlayAddConnector', openAddWalletPanel);
basicEmitter.on('ethereumWalletDisconnected', ethereumWalletDisconnected);
window.addEventListener('focus', refreshEthereumBalancesOnFocus);
Vue.onUnmounted(() => {
  basicEmitter.off('openWalletOverlay', openWalletOverlay);
  basicEmitter.off('openBitcoinLockRenewalNotice', openBitcoinLockRenewalNotice);
  basicEmitter.off('openBitcoinLockRenewal', openBitcoinLockRenewal);
  basicEmitter.off('openWalletOverlayAddConnector', openAddWalletPanel);
  basicEmitter.off('ethereumWalletDisconnected', ethereumWalletDisconnected);
  window.removeEventListener('focus', refreshEthereumBalancesOnFocus);
  unsubscribeFinalized();
  closeOverlay();
});
</script>
