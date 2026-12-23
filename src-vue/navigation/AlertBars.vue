<!-- prettier-ignore -->
<template>
  <AlertBarRow
    DbMigrationError
    v-if="config.hasDbMigrationError"
    tone="error"
    showDefaultIcon>
    <div class="font-bold">DATABASE CORRUPTION. Your database has become corrupted, and requires a hard reset.</div>
    <template #action>
      <button
        @click="restartDatabase"
        :disabled="isRestarting || servers.isRestarting">
        Hard Reset
      </button>
    </template>
  </AlertBarRow>

  <AlertBarRow
    BotBroken
    v-else-if="bot.isBroken"
    tone="error"
    showDefaultIcon>
    <div><span class="font-bold">Server Error</span> {{ bot.serverError || 'Your server has encountered an unknown error. Restarting might resolve it.' }}</div>
    <template #action>
      <button
        @click="restartBot"
        :disabled="isRestarting || servers.isRestarting">
        {{ isRestarting ? 'Restarting...' : 'Restart' }}
      </button>
    </template>
  </AlertBarRow>

  <AlertBarRow
    ServerDegraded
    v-if="isApiClientDegraded"
    tone="warn"
    showDefaultIcon>
    <div><span class="font-bold">Degraded Performance</span> The api for Argon is experiencing issues, which might impact some parts of this app (eg, your wallet balance).</div>
  </AlertBarRow>

  <PopoverRoot
    v-else
    data-testid="AlertsRoot"
    class="relative z-40 w-full"
    :open="isExpanded"
    @update:open="isExpanded = $event">
    <div v-if="realAlertCount">
      <CollectAlert
        v-if="realAlertCount === 1 && collectAlert"
        :notice="collectAlert"
        variant="bar"
        @open="openVaultCollect()" />

      <AlertBarRow
        v-else-if="realAlertCount === 1 && singleBitcoinAlert"
        tone="warn">
        <template #icon>
          <BitcoinIcon class="h-5 w-5 text-white opacity-100" />
        </template>

        <div class="pr-3 text-white">
          Bitcoin unlock needs attention.
        </div>
        <template #action>
          <button @click="openBitcoinUnlock(singleBitcoinAlert.lock)">Open Details</button>
        </template>
      </AlertBarRow>

      <AlertBarRow
        v-else-if="realAlertCount === 1 && pendingOperationsUpgrade"
        tone="warn"
        showDefaultIcon>
        <div class="pr-3 text-white">
          <strong v-if="pendingOperationsUpgradeRequests.length === 1">
            {{ pendingOperationsUpgradeRequests[0]?.name }} requested an Operations upgrade.
          </strong>
          <strong v-else>{{ pendingOperationsUpgradeRequests.length }} members requested Operations upgrades.</strong>
        </div>
        <template #action>
          <button @click="openOperationsUpgradeRequests">Review Requests</button>
        </template>
      </AlertBarRow>

      <template v-else>
        <PopoverAnchor as-child>
          <AlertBarRow tone="warn" showDefaultIcon>
            <div class="pr-3 text-white">
              {{
                buildAlertSummary({
                  count: realAlertCount,
                  formattedEarnings: formatAlertMoney(collectAlert?.earningsValueMicrogons ?? 0n),
                  formattedAtRisk: formatAlertMoney(
                    (collectAlert?.amountAtRiskMicrogons ?? 0n) + sumBitcoinAlertAmount(bitcoinAlerts),
                  ),
                })
              }}
            </div>
            <template #action>
              <PopoverTrigger as-child>
                <button>
                  {{ isExpanded ? 'Collapse' : 'Expand' }}
                </button>
              </PopoverTrigger>
            </template>
          </AlertBarRow>
        </PopoverAnchor>

        <PopoverPortal>
          <PopoverContent
            data-testid="AlertsRoot.details"
            side="bottom"
            align="start"
            :sideOffset="0"
            :collisionPadding="0"
            :avoidCollisions="false"
            :style="floatingZIndex"
            @open-auto-focus.prevent
            class="w-[var(--reka-popover-trigger-width)] max-w-none outline-none">
            <div class="alerts-popover-shell pointer-events-auto">
              <div class="alerts-popover-panel">
                <div class="alerts-popover-body max-h-[min(62vh,560px)] overflow-y-auto px-3 py-3">
                  <div>
                    <CollectAlert
                      v-if="collectAlert"
                      :notice="collectAlert"
                      :isLast="displayBitcoinAlerts.length === 0 && !pendingOperationsUpgrade"
                      @open="openVaultCollect()" />

                    <BitcoinAlert
                      v-for="entry in displayBitcoinAlerts"
                      :key="entry.key"
                      :notice="entry.alert"
                      :isPreview="entry.isPreview"
                      :isLast="entry.isLast"
                      @open-unlock="openBitcoinUnlock($event.lock)" />

                    <AlertDetailRow
                      v-if="pendingOperationsUpgrade"
                      dataTestid="OperationsUpgradeAlert"
                      title="Operations upgrade requests"
                      buttonLabel="Review Requests"
                      :isLast="true"
                      @open="openOperationsUpgradeRequests">
                      <template #icon>
                        <AlertIcon class="mt-1 h-8 w-8 text-argon-700/70" />
                      </template>
                      <template #subline>
                        Review the requests and approve members who have completed Treasury certification.
                      </template>
                    </AlertDetailRow>
                  </div>
                </div>
              </div>
            </div>
          </PopoverContent>
        </PopoverPortal>
      </template>
    </div>

    <CollectOverlay
      v-if="showCollectOverlay"
      :commitmentSnapshot="earnings.commitmentSnapshot?.status === 'ready' || earnings.commitmentSnapshot?.status === 'not-activated' ? earnings.commitmentSnapshot : undefined"
      :commitmentSelection="collectCommitment"
      :commitmentSubmission="commitmentSubmission"
      :isCommitmentLoading="earnings.isCommitmentLoading"
      :commitmentError="collectCommitmentError"
      @reviewCommitment="openCommitmentEditor"
      @close="showCollectOverlay = false" />

    <AccountCommitmentOverlay
      v-if="showCommitmentEditor && earnings.commitmentSnapshot?.status === 'ready' && !isCommitmentReleased && !(earnings.commitmentSnapshot.treasuryFullRewardNoticeFrames !== undefined && earnings.commitmentSnapshot.isOperator)"
      :snapshot="earnings.commitmentSnapshot"
      :freeBalance="wallets.defaultArgonWallet"
      :initialSelection="editorSelection"
      :fromCollect="commitmentEntry === 'collect'"
      :submission="commitmentSubmission"
      :submissionError="commitmentSubmissionError"
      @continueToCollect="useCommitmentForCollect"
      @submit="submitCommitment"
      @close="closeCommitmentEditor" />

    <OverlayBase
      v-else-if="showCommitmentEditor && !(earnings.commitmentSnapshot?.status === 'ready' && earnings.commitmentSnapshot.isOperator && earnings.commitmentSnapshot.treasuryFullRewardNoticeFrames !== undefined)"
      :isOpen="true"
      :showCloseIcon="true"
      title="Your Network Commitment"
      class="w-11/12 max-w-5xl text-slate-700"
      @close="closeCommitmentEditor">
      <div class="px-6 py-4 text-base">
        <p v-if="isCommitmentReleased">The commitment program has ended. All earnings are paid in full and withdrawal restrictions have ended.</p>
        <p v-else-if="earnings.commitmentError" role="alert">
          {{ earnings.commitmentError }}
          <button type="button" class="text-argon-700 cursor-pointer font-semibold" @click="earnings.refreshCommitment()">Retry</button>
        </p>
        <p v-else-if="earnings.isCommitmentLoading">Loading your commitment...</p>
        <p v-else-if="earnings.commitmentSnapshot?.status === 'history-incomplete'">Your investment history is still being imported. Commitment settings will be available when it finishes.</p>
        <p v-else>Commitments have not been enabled on this network yet.</p>
      </div>
    </OverlayBase>

    <BitcoinUnlockingOverlay
      v-if="showBitcoinUnlockingOverlay && selectedUnlockLock"
      :personalLock="selectedUnlockLock"
      @close="closeBitcoinUnlockingOverlay" />
  </PopoverRoot>

  <!-- <div
    InsufficientFunds
    v-else-if="hasInsufficientFunds"
    @click="openFundMiningWalletOverlay"
    class="group flex flex-row items-center gap-x-3 cursor-pointer bg-argon-error hover:bg-argon-error-darker text-white px-3.5 py-2 border-b border-argon-error-darkest"
    style="box-shadow: inset 0 2px 2px rgba(0, 0, 0, 0.1)"
  >
    <AlertIcon class="w-4 h-4 text-white relative left-1 inline-block" />
    <div class="font-bold grow">BIDDING DISABLED. Your wallet no longer has enough funds to continue bidding.</div>
    <span
      class="cursor-pointer font-bold inline-block rounded-full bg-argon-error-darkest/60 group-hover:bg-argon-error-darkest hover:bg-black/80 px-3"
    >
      Add Funds
    </span>
  </div>
  <div
    MaxBudgetTooLow
    v-else-if="maxBudgetIsTooLow"
    @click="openBotCreateOverlay"
    class="group flex flex-row items-center gap-x-3 cursor-pointer bg-argon-error hover:bg-argon-error-darker text-white px-3.5 py-2 border-b border-argon-error-darkest"
    style="box-shadow: inset 0 2px 2px rgba(0, 0, 0, 0.1)"
  >
    <AlertIcon class="w-4 h-4 text-white relative left-1 inline-block" />
    <div class="font-bold grow">
      BIDDING DISABLED. Your bot has stopped submitting bids because your budget has been reached.
    </div>
    <span
      class="cursor-pointer font-bold inline-block rounded-full bg-argon-error-darkest/60 group-hover:bg-argon-error-darkest hover:bg-black/80 px-3"
    >
      Open Bidding Rules
    </span>
  </div>
  <div
    MaxBidTooLow
    v-else-if="maxBidIsTooLow"
    @click="openBotCreateOverlay"
    class="group flex flex-row items-center gap-x-3 cursor-pointer bg-argon-error hover:bg-argon-error-darker text-white px-3.5 py-2 border-b border-argon-error-darkest"
    style="box-shadow: inset 0 2px 2px rgba(0, 0, 0, 0.1)"
  >
    <AlertIcon class="w-4 h-4 text-white relative left-1 inline-block" />
    <div class="font-bold grow">BIDDING DISABLED. The auction's lowest price has climbed above your Maximum Price.</div>
    <span
      class="cursor-pointer font-bold inline-block rounded-full bg-argon-error-darkest/60 group-hover:bg-argon-error-darkest hover:bg-black/80 px-3"
    >
      Open Bidding Rules
    </span>
  </div>
  <div
    LowFunds
    v-else-if="hasLowFunds"
    @click="openFundMiningWalletOverlay"
    class="flex flex-row items-center gap-x-3 cursor-pointer bg-argon-500 hover:bg-argon-600 text-white px-3.5 py-2 border-b border-argon-700"
    style="box-shadow: inset 0 2px 2px rgba(0, 0, 0, 0.1)"
  >
    <AlertIcon class="w-4 h-4 text-white relative left-1 inline-block" />
    <div class="font-bold grow">WARNING. Your mining wallet is low on usable argons which may inhibit bidding.</div>
    <span class="cursor-pointer font-bold inline-block rounded-full bg-argon-700 hover:bg-black/90 px-3">
      Add Funds
    </span>
  </div> -->
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { NetworkConfig } from '@argonprotocol/apps-core';
import { PopoverAnchor, PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { getConfig } from '../stores/config.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import type { IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import { getBot, getServers } from '../stores/startup.ts';
import { createNumeralHelpers } from '../lib/numeral.ts';
import Restarter from '../lib/Restarter.ts';
import { getDbPromise } from '../stores/helpers/dbPromise.ts';
import { getMainchainClient, getMainchainClients } from '../stores/mainchain.ts';
import { getBitcoinLocks } from '../stores/bitcoin.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMyVault } from '../stores/vaults.ts';
import { getArgonBonds } from '../stores/argonBonds.ts';
import { useCertificationController } from '../stores/certificationController.ts';
import { TopTab } from '../interfaces/IConfig.ts';
import AlertIcon from '../assets/alert.svg?component';
import BitcoinIcon from '../assets/wallets/bitcoin.svg?component';
import CollectOverlay from '../overlays/CollectOverlay.vue';
import AccountCommitmentOverlay from '../overlays/AccountCommitmentOverlay.vue';
import OverlayBase from '../overlays/OverlayBase.vue';
import BitcoinUnlockingOverlay from '../overlays/BitcoinUnlockingOverlay.vue';
import AlertBarRow from '../alerts/AlertBarRow.vue';
import AlertDetailRow from '../alerts/AlertDetailRow.vue';
import BitcoinAlert from '../alerts/BitcoinAlert.vue';
import CollectAlert from '../alerts/CollectAlert.vue';
import {
  buildAlertSummary,
  getBitcoinAlertNotices,
  getCollectAlertNotice,
  sumBitcoinAlertAmount,
} from '../lib/Alerts.ts';
import { useFloatingZIndex } from '../overlays/helpers/OverlayZIndex.ts';
import { getWalletsForArgon, useWallets } from '../stores/wallets.ts';
import { getCollect, useEarnings } from '../stores/earnings.ts';
import type { TransactionInfo } from '../lib/TransactionInfo.ts';
import { getTransactionFailureMessage } from '../lib/TransactionInfo.ts';
import type { CommitmentTerms } from '@argonprotocol/apps-core';
import { getSetAccountCommitment, getLinkFeeWallets } from '../stores/transactionOperations.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import type { SetAccountCommitmentMetadata } from '../lib/txs/AccountCommitment.set.ts';

const config = getConfig();
const wallets = useWallets();
const bot = getBot();
const servers = getServers();
const dbPromise = getDbPromise();
const clients = getMainchainClients();
const myVault = getMyVault();
const transactionTracker = getTransactionTracker();
const bitcoinLocks = getBitcoinLocks();
const currency = getCurrency();
const argonBonds = getArgonBonds();
const controller = useCertificationController();
const earnings = useEarnings();
const isCommitmentReleased = Vue.computed(() => {
  const snapshot = earnings.commitmentSnapshot;
  if (snapshot?.status !== 'ready') return false;
  if (snapshot.treasuryFullRewardNoticeFrames !== undefined) return snapshot.programEnded === true;
  return (snapshot.circulationAtFrameStart ?? 0n) >= snapshot.programExitCirculation;
});
const { microgonToMoneyNm } = createNumeralHelpers(currency);
const floatingZIndex = useFloatingZIndex();

const isRestarting = Vue.ref(false);
const isApiClientDegraded = Vue.ref(!clients.hasConnectedClient());
const isExpanded = Vue.ref(false);
const showCollectOverlay = Vue.ref(false);
const showCommitmentEditor = Vue.ref(false);
const commitmentEntry = Vue.ref<'collect' | 'menu'>('collect');
const commitmentSubmission = Vue.computed(() => getWalletsForArgon().data.commitmentSubmission);
const commitmentSubmissionError = Vue.ref('');
const menuCommitment = Vue.ref<SetAccountCommitmentMetadata>();
const selectedCommitment = Vue.ref<{
  account: string;
  terms: CommitmentTerms | null;
  withdrawableArgons: bigint;
  withdrawableArgonots: bigint;
}>();
const collectCommitment = Vue.computed(() => {
  if (selectedCommitment.value?.account === wallets.defaultArgonWallet.address) return selectedCommitment.value;
});
const editorSelection = Vue.computed(() => {
  if (commitmentEntry.value === 'collect') return collectCommitment.value;
  if (menuCommitment.value) return { ...menuCommitment.value, terms: menuCommitment.value.terms };
});
Vue.watch(
  () => wallets.defaultArgonWallet.address,
  () => {
    selectedCommitment.value = undefined;
  },
);
const collectCommitmentError = Vue.computed(() => {
  if (earnings.commitmentError) return earnings.commitmentError;
  if (earnings.commitmentSnapshot?.status === 'history-incomplete')
    return 'Investment history import is still running. Commitment terms are unavailable.';
  return '';
});
const showBitcoinUnlockingOverlay = Vue.ref(false);
const selectedUnlockLock = Vue.ref<IBitcoinLockRecord | undefined>(undefined);
let unsubscribeArgonBondVault: VoidFunction | undefined;
let operationalInviteRefreshInterval: ReturnType<typeof setInterval> | undefined;

const collectAlert = Vue.computed(() =>
  getCollectAlertNotice({
    vault: myVault.collectBuilder.getNotice(),
    earnings: earnings.isSupported ? earnings : undefined,
    argonotPriceMicrogons: earnings.argonotPriceMicrogons,
    isCollecting: earnings.pendingCollections.length > 0,
    hasFailedPostProcessing: earnings.failedCollections.length > 0,
  }),
);
const bitcoinAlerts = Vue.computed(() => getBitcoinAlertNotices(bitcoinLocks));
const pendingOperationsUpgradeRequests = Vue.computed(() => {
  return controller.operationalInvites.filter(invite => {
    return !!invite.operationsUpgradeRequestedAt && !invite.accessProof && !invite.operationsUpgradedAt;
  });
});
const pendingOperationsUpgrade = Vue.computed(() => pendingOperationsUpgradeRequests.value.length > 0);

const realAlertCount = Vue.computed(() => {
  return (collectAlert.value ? 1 : 0) + bitcoinAlerts.value.length + (pendingOperationsUpgrade.value ? 1 : 0);
});

const displayBitcoinAlerts = Vue.computed(() => {
  const alerts = bitcoinAlerts.value.map((alert, index) => ({
    key: `${alert.kind}:${alert.lock.uuid}:${alert.lock.lockId ?? 'pending'}:${index}`,
    alert,
    isPreview: false,
    isLast: false,
  }));

  alerts.forEach((entry, index) => {
    entry.isLast = index === alerts.length - 1 && !pendingOperationsUpgrade.value;
  });

  return alerts;
});

const singleBitcoinAlert = Vue.computed(() => {
  if (collectAlert.value || bitcoinAlerts.value.length !== 1) return null;
  return bitcoinAlerts.value[0];
});

clients.events.on('connection-state-changed', hasConnectedClient => {
  isApiClientDegraded.value = !hasConnectedClient;
});

function openBotCreateOverlay() {
  basicEmitter.emit('openBotEditOverlay');
}

async function restartDatabase() {
  await config.isLoadedPromise;
  const restarter = new Restarter(dbPromise, config as any);
  await restarter.migrateToFreshLocalDatabase(true);
}

async function restartBot() {
  if (servers.isRestarting) return;
  isRestarting.value = true;
  try {
    await bot.restart();
  } catch (error) {
    console.error('Could not restart bot:', error);
  } finally {
    isRestarting.value = false;
  }
}

function closeSharedOverlays() {
  showCollectOverlay.value = false;
  showCommitmentEditor.value = false;
  showBitcoinUnlockingOverlay.value = false;
  selectedUnlockLock.value = undefined;
}

function openVaultCollect() {
  isExpanded.value = false;
  closeSharedOverlays();
  showCollectOverlay.value = true;
  void earnings.refreshCommitment();
}

function openCommitmentEditor(): void {
  if (earnings.commitmentSnapshot?.status !== 'ready') return;
  if (
    earnings.commitmentSnapshot.treasuryFullRewardNoticeFrames !== undefined &&
    earnings.commitmentSnapshot.isOperator
  )
    return;

  commitmentEntry.value = 'collect';
  showCollectOverlay.value = false;
  showCommitmentEditor.value = true;
}

function openAccountCommitment(): void {
  const snapshot = earnings.commitmentSnapshot;
  if (snapshot?.status === 'ready' && snapshot.treasuryFullRewardNoticeFrames !== undefined && snapshot.isOperator)
    return;
  if (getCollect().data.submission) {
    openVaultCollect();
    return;
  }

  const latest = transactionTracker.findLatestTxInfo<SetAccountCommitmentMetadata>(info => {
    if (info.tx.accountAddress !== wallets.defaultArgonWallet.address) return false;
    return (
      info.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet ||
      info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCollect
    );
  });

  if (
    latest?.tx.extrinsicType === ExtrinsicType.AccountCommitmentCollect &&
    (!latest.tx.isFinalized ||
      latest.hasPendingPostProcessing ||
      latest.hasFailedPostProcessing ||
      getTransactionFailureMessage(latest))
  ) {
    openVaultCollect();
    return;
  }

  if (!commitmentSubmission.value && !commitmentSubmissionError.value) {
    menuCommitment.value = undefined;
    if (
      latest?.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet &&
      (!latest.tx.isFinalized || latest.hasFailedPostProcessing || getTransactionFailureMessage(latest))
    ) {
      menuCommitment.value = latest.tx.metadataJson;
    }
  }

  closeSharedOverlays();
  commitmentEntry.value = 'menu';
  showCommitmentEditor.value = true;
  void earnings.refreshCommitment();
}

function submitCommitment(selection: NonNullable<typeof editorSelection.value>): void {
  if (commitmentSubmission.value) return;

  menuCommitment.value = selection;
  commitmentSubmissionError.value = '';

  void getWalletsForArgon()
    .setCommitment(
      { ...selection, txSigner: myVault.walletKeys.getDefaultArgonSigner() },
      { linkFeeWallets: getLinkFeeWallets(), setAccountCommitment: getSetAccountCommitment() },
    )
    .then(() => {
      menuCommitment.value = undefined;
    })
    .catch(error => {
      commitmentSubmissionError.value = error instanceof Error ? error.message : String(error);
    });
}

function closeCommitmentEditor(): void {
  showCommitmentEditor.value = false;
  if (commitmentEntry.value === 'collect') showCollectOverlay.value = true;
}

function useCommitmentForCollect(selection: {
  terms: CommitmentTerms | null;
  withdrawableArgons: bigint;
  withdrawableArgonots: bigint;
}): void {
  selectedCommitment.value = { account: wallets.defaultArgonWallet.address, ...selection };
  showCommitmentEditor.value = false;
  showCollectOverlay.value = true;
}

const observedCommitments = new WeakSet<Promise<void>>();
Vue.watch(
  () =>
    getTransactionTracker().data.txInfos.filter(
      info =>
        info.tx.accountAddress === wallets.defaultArgonWallet.address &&
        (info.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet ||
          info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCollect) &&
        info.hasPendingPostProcessing,
    ),
  attempts => {
    for (const info of attempts) {
      const postProcessing = info.waitForPostProcessing;
      if (observedCommitments.has(postProcessing)) continue;
      observedCommitments.add(postProcessing);
      const selection = selectedCommitment.value;
      void postProcessing.then(
        () => {
          if (getTransactionFailureMessage(info)) return;
          if (selectedCommitment.value === selection) selectedCommitment.value = undefined;
        },
        () => undefined,
      );
    }
  },
  { immediate: true },
);

function openBitcoinUnlock(lock: IBitcoinLockRecord) {
  isExpanded.value = false;
  closeSharedOverlays();
  if (bitcoinLocks.getLockUnlockReleaseState(lock).isReleaseStatus) {
    basicEmitter.emit('openWalletOverlay', { wallet: wallets.argonWallets.defaultArgonWallet });
    return;
  }
  selectedUnlockLock.value = lock;
  showBitcoinUnlockingOverlay.value = true;
}

function closeBitcoinUnlockingOverlay() {
  showBitcoinUnlockingOverlay.value = false;
  selectedUnlockLock.value = undefined;
}

function openOperationsUpgradeRequests() {
  isExpanded.value = false;
  controller.setTab(TopTab.Onboarding);
}

async function loadAttentionData() {
  await myVault.load().catch(() => undefined);
  if (myVault.createdVault) {
    await myVault.subscribe().catch(() => undefined);
  }
}

async function loadOperationalInvites() {
  if (!config.hasExtensionOperations || !config.isServerInstalled || !config.serverDetails.ipAddress) return;
  if (controller.selectedTab === TopTab.Onboarding) return;

  await controller.loadOperationalInvites().catch(() => undefined);
}

async function subscribeArgonBondVault() {
  const vault = myVault.createdVault;
  const vaultId = myVault.vaultId;
  if (!vault || vaultId == null) return;

  const client = await getMainchainClient(false);
  await argonBonds.subscribeGlobal(client);

  unsubscribeArgonBondVault?.();
  unsubscribeArgonBondVault = await argonBonds.subscribeVault(
    {
      vaultId,
      operatorAddress: vault.operatorAccountId,
      accountId: myVault.walletKeys.vaultingAddress,
    },
    client,
  );
}

Vue.watch(
  () => myVault.createdVault?.vaultId,
  vaultId => {
    if (!vaultId) return;
    void myVault.subscribe().catch(() => undefined);
    void subscribeArgonBondVault().catch(() => undefined);
  },
  { immediate: true },
);

function formatAlertMoney(value: bigint): string | undefined {
  return value > 0n
    ? `${currency.symbol}${microgonToMoneyNm(value).formatIfElse('< 1_000', '0,0.00', '0,0')}`
    : undefined;
}

Vue.watch(realAlertCount, count => {
  if (count === 0) {
    isExpanded.value = false;
  }
});

Vue.onMounted(() => {
  void loadAttentionData();
  void loadOperationalInvites();

  operationalInviteRefreshInterval = setInterval(
    () => {
      void loadOperationalInvites();
    },
    Math.max(NetworkConfig.tickMillis, 5_000),
  );

  basicEmitter.on('openVaultCollect', openVaultCollect);
  basicEmitter.on('openAccountCommitment', openAccountCommitment);
  basicEmitter.on('openBitcoinUnlock', openBitcoinUnlock);
  basicEmitter.on('closeAllOverlays', closeSharedOverlays);
});

Vue.onUnmounted(() => {
  unsubscribeArgonBondVault?.();
  if (operationalInviteRefreshInterval) clearInterval(operationalInviteRefreshInterval);

  basicEmitter.off('openVaultCollect', openVaultCollect);
  basicEmitter.off('openAccountCommitment', openAccountCommitment);
  basicEmitter.off('openBitcoinUnlock', openBitcoinUnlock);
  basicEmitter.off('closeAllOverlays', closeSharedOverlays);
});
</script>
<style scoped>
@reference "../main.css";

.alerts-popover-shell {
  @apply rounded-b-lg;
  box-shadow:
    0 18px 36px rgba(15, 23, 42, 0.16),
    0 8px 18px rgba(15, 23, 42, 0.08);
}

.alerts-popover-panel {
  @apply rounded-b-lg border border-slate-300/35 bg-white/98 backdrop-blur-sm;
}
</style>
