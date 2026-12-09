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
        :disabled="isRestarting">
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
        :disabled="isRestarting">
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
          <template v-if="singleBitcoinAlert.kind === 'securitizationHoldExpiring'">
            Unused Bitcoin cosigner guarantee is expiring.
          </template>
          <template v-else-if="singleBitcoinAlert.kind === 'unlockNeedsAttention'">
            Bitcoin unlock needs attention.
          </template>
          <template v-else>Bitcoin lock nearing expiration - at risk of loss.</template>
        </div>
        <template #action>
          <button @click="openSingleBitcoinAlert()">
            <template v-if="singleBitcoinAlert.kind === 'unlockExpiring'">Unlock Bitcoin</template>
            <template v-else>Open Details</template>
          </button>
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
                      @open-lock="openBitcoinChannel($event.lock)"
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
      @close="showCollectOverlay = false" />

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
import { getBot, getInstaller } from '../stores/startup.ts';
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
import { useWallets } from '../stores/wallets.ts';
import { useEarnings } from '../stores/earnings.ts';

const config = getConfig();
const wallets = useWallets();
const bot = getBot();
const installer = getInstaller();
const dbPromise = getDbPromise();
const clients = getMainchainClients();
const myVault = getMyVault();
const bitcoinLocks = getBitcoinLocks();
const currency = getCurrency();
const argonBonds = getArgonBonds();
const controller = useCertificationController();
const earnings = useEarnings();
const { microgonToMoneyNm } = createNumeralHelpers(currency);
const floatingZIndex = useFloatingZIndex();

const isRestarting = Vue.ref(false);
const isApiClientDegraded = Vue.ref(!clients.hasConnectedClient());
const isExpanded = Vue.ref(false);
const showCollectOverlay = Vue.ref(false);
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
  showBitcoinUnlockingOverlay.value = false;
  selectedUnlockLock.value = undefined;
}

function openVaultCollect() {
  isExpanded.value = false;
  closeSharedOverlays();
  showCollectOverlay.value = true;
}

function openBitcoinChannel(lock: IBitcoinLockRecord) {
  isExpanded.value = false;
  closeSharedOverlays();
  selectedUnlockLock.value = undefined;
  basicEmitter.emit('openWalletOverlay', {
    wallet: wallets.bitcoinWallet,
    bitcoinChannelUuid: lock.uuid,
  });
}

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

function openSingleBitcoinAlert() {
  if (!singleBitcoinAlert.value) return;

  if (singleBitcoinAlert.value.kind === 'securitizationHoldExpiring') {
    openBitcoinChannel(singleBitcoinAlert.value.lock);
    return;
  }

  openBitcoinUnlock(singleBitcoinAlert.value.lock);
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
  basicEmitter.on('openBitcoinUnlock', openBitcoinUnlock);
  basicEmitter.on('closeAllOverlays', closeSharedOverlays);
});

Vue.onUnmounted(() => {
  unsubscribeArgonBondVault?.();
  if (operationalInviteRefreshInterval) clearInterval(operationalInviteRefreshInterval);

  basicEmitter.off('openVaultCollect', openVaultCollect);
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
