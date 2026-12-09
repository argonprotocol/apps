<!-- prettier-ignore -->
<template>
  <OverlayBase
    :isOpen="isOpen"
    :showCloseIcon="true"
    :title="overlayTitle"
    @close="closeOverlay"
    class="w-9/12 text-[#505050]">
    <template #title>
      <span class="grow px-5 pt-1 text-[#505050]">{{ overlayTitle }}</span>
    </template>
    <template #default="{ floatingZIndex }">
      <div box class="flex flex-col gap-y-6 px-8 py-5 text-base">
      <div
        v-if="!showCollectSection && !showMintingAuthorizeSection"
        class="rounded-md border border-slate-200 bg-slate-50 px-4 py-5 text-slate-600">
        No vault actions are currently available.
      </div>

      <section v-if="showCollectSection" class="flex flex-col gap-y-3">
        <p v-if="myVault.data.bitcoinCosignRefreshError" class="text-argon-error">{{ myVault.data.bitcoinCosignRefreshError }} Last displayed requests are preserved.</p>
        <p v-if="cooperativeReleases.data.refreshError" class="text-argon-error">{{ cooperativeReleases.data.refreshError }}</p>
        <CountdownClock v-if="showExpiryWarning" :time="nextCollectDueDate" v-slot="{ hours, minutes, days, seconds }">
          <div v-if="hours || minutes || days || seconds" role="alert" class="flex items-center rounded border border-yellow-400/70 bg-yellow-100 px-3 py-3 text-yellow-900">
            <AlertIcon class="mr-2 h-4 shrink-0 text-yellow-700" aria-hidden="true" />
            <p>
              {{ currency.symbol }}{{ microgonToMoneyNm(myVault.data.expiringCollectAmount).formatIfElse('< 0.01', '0,0.00[0000]', '0,0.00') }}
              in potential vault revenue expires in
              <span>
                <span v-if="days > 0">{{ days }} day{{ days === 1 ? '' : 's' }}</span>
                <span v-else-if="hours || minutes > 0">
                  <span class="mr-2" v-if="hours">{{ hours }} hour{{ hours === 1 ? '' : 's' }}</span>
                  <span v-if="minutes">{{ minutes }} minute{{ minutes === 1 ? '' : 's' }}</span>
                </span>
                <span v-else-if="seconds">{{ seconds }} second{{ seconds === 1 ? '' : 's' }}</span>
              </span>.
            </p>
          </div>
        </CountdownClock>

        <p v-if="(collectNotice?.signatureCount ?? 0)">
          <strong>
            {{ (collectNotice?.signatureCount ?? 0) }} transaction{{ (collectNotice?.signatureCount ?? 0) === 1 ? '' : 's' }}
          </strong>{{ ' ' }}
          <template v-if="(collectNotice?.collectRevenue ?? 0n) > 0n">will be cosigned when you collect.</template>
          <template v-else>will be cosigned.</template>
          <template v-if="(collectNotice?.signaturePenalty ?? 0n) > 0n">
            Failure to do so within
            <CountdownClock :time="nextCosignDueDate" v-slot="{ hours, minutes, days }">
              <span v-if="days > 0">{{ days }} day{{ days === 1 ? '' : 's' }}</span>
              <template v-else>
                <span class="mr-2" v-if="hours">{{ hours }} hour{{ hours === 1 ? '' : 's' }}</span>
                <span v-if="minutes">{{ minutes }} minute{{ minutes === 1 ? '' : 's' }}</span>
              </template>
            </CountdownClock>
            will result in your vault forfeiting
            <strong>
              {{ currency.symbol
              }}{{ microgonToMoneyNm((collectNotice?.signaturePenalty ?? 0n)).format('0,0.00') }}
            </strong>
            in securitization.
          </template>
        </p>

        <CollectEarnings
          v-if="earnings.isSupported"
          :amounts="collectedAmounts ?? submittedAmounts ?? earnings.available"
          :collected="!!collectedAmounts"
          :payments="collectionView.payments"
          :groups="collectionView.groups"
          :accountSnapshot="collectionView.accountSnapshot"
          :hasPoolPositions="earnings.hasPoolPositions"
          :argonotPriceMicrogons="collectionView.argonotPriceMicrogons"
        />

        <details
          v-if="bitcoinSigningRequests.length"
          :open="bitcoinSigningRequests.some(request => request.verificationError)">
          <summary class="cursor-pointer underline decoration-dotted underline-offset-2">View cosigning requests</summary>
          <div class="mt-3 flex max-h-96 flex-col gap-3 overflow-y-auto">
            <div
              v-for="(request, index) in bitcoinSigningRequests"
              :key="request.mailbox?.request.releaseId ?? `${request.kind}-${index}`"
              class="rounded-md border border-slate-200 bg-slate-50 px-4 py-3">
              <p>
                <strong>{{ request.ownerName }}</strong>
                <template v-if="request.kind === 'Rollover'"> is renewing </template>
                <template v-else> is returning </template>
                <strong>{{ satToBtcNm(request.releaseRequest.destinationSatoshis + request.releaseRequest.bitcoinNetworkFee).format('0,0.[00000000]') }}</strong>{{ ' ' }}
                <strong>BTC</strong>
                <span v-if="request.kind !== 'Rollover'" class="text-slate-600">
                  ({{ currency.symbol }}{{ microgonToMoneyNm(request.securitizationReleased ?? 0n).format('0,0') }} securitization)
                </span>
              </p>
              <p v-if="request.verificationError" role="alert" class="text-argon-error mt-2">
                <strong>Cannot sign:</strong> {{ request.verificationError }}
              </p>
            </div>
          </div>
        </details>

        <button
          v-if="cooperativeReleases.data.refreshError || bitcoinSigningRequests.some(request => request.mailbox?.verificationError)"
          type="button"
          :disabled="cooperativeReleases.data.isRefreshing || isCollectBusy"
          @click="cooperativeReleases.refresh({ vaultId: myVault.vaultId!, server: getServerApiClient() })"
          class="text-argon-600 self-start cursor-pointer underline disabled:cursor-default disabled:opacity-40">
          <template v-if="cooperativeReleases.data.isRefreshing">Checking Bitcoin returns...</template>
          <template v-else>Retry verification</template>
        </button>

        <p v-if="cooperativeReleases.data.deliveryMessage" class="text-slate-600">{{ cooperativeReleases.data.deliveryMessage }}</p>

        <div
          v-if="(collectNotice?.councilApprovalCount ?? 0)"
          class="rounded-md bg-slate-50 px-4 py-3 text-slate-700">
          <p>
            <template v-if="(collectNotice?.collectRevenue ?? 0n) || (collectNotice?.signatureCount ?? 0)">This transaction will also record </template>
            <template v-else>The next transaction will record </template>
            <PopoverRoot v-if="myVault.globalCouncil.data.pendingApprovals.length" as="span">
              <PopoverTrigger as-child>
                <button
                  type="button"
                  class="focus-visible:ring-argon-500 inline cursor-pointer appearance-none rounded-sm bg-transparent p-0 text-left text-inherit underline decoration-dotted underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1">
                  <strong>
                    {{ (collectNotice?.councilApprovalCount ?? 0) }} council approval{{ (collectNotice?.councilApprovalCount ?? 0) === 1 ? '' : 's' }}
                  </strong>
                </button>
              </PopoverTrigger>
              <PopoverPortal>
                <PopoverContent
                  side="top"
                  align="center"
                  :sideOffset="10"
                  :collisionPadding="24"
                  :avoidCollisions="true"
                  :style="{ zIndex: floatingZIndex }"
                  class="relative w-[min(520px,calc(100vw-2rem))] rounded-lg border border-gray-300 bg-white text-left text-base text-slate-700 shadow-lg">
                  <PopoverPanelArrow />
                  <div class="max-h-[min(420px,calc(100vh-3rem))] overflow-y-auto px-5 py-4">
                    <h2 class="mb-3 text-base font-bold text-slate-800">Pending Ethereum Gateway Updates</h2>
                    <div class="flex flex-col gap-3">
                      <div
                        v-for="approval in myVault.globalCouncil.data.pendingApprovals"
                        :key="approval.approvalHash"
                        class="rounded-md border border-slate-200 bg-slate-50 px-4 py-3">
                        <div class="font-semibold text-slate-800">
                          {{ formatCouncilTarget(approval.targetKind) }}
                        </div>
                        <CrosschainActivityDetails
                          class="mt-3"
                          :queueNonce="approval.queueNonce"
                          :targetKind="approval.targetKind"
                          :targetValue="approval.targetKind === 'globalIssuanceCouncilRotation'
                            ? approval.targetCouncilHash
                            : approval.targetSigningKey"
                          :authorityOwnerAccount="approval.targetKind === 'globalIssuanceCouncilRotation'
                            ? undefined
                            : approval.authorityOwnerAccount"
                          :authorityOwnerIdentity="approval.targetKind === 'globalIssuanceCouncilRotation' || !approval.authorityOwnerAccount
                            ? undefined
                            : getSourceIdentity(approval.authorityOwnerAccount)"
                          :councilChange="approval.targetKind === 'globalIssuanceCouncilRotation'
                            ? approval.councilChange
                            : undefined"
                        />
                      </div>
                    </div>
                  </div>
                </PopoverContent>
              </PopoverPortal>
            </PopoverRoot>
            <strong v-else>
              {{ (collectNotice?.councilApprovalCount ?? 0) }} council approval{{ (collectNotice?.councilApprovalCount ?? 0) === 1 ? '' : 's' }}
            </strong>
            for pending Ethereum gateway updates.
          </p>
        </div>

        <div v-if="collectError" class="border-argon-error/30 bg-argon-error/5 text-argon-error rounded-md border px-4 py-3">
          {{ collectError }}
        </div>

        <div v-if="!isCollectBusy" class="sticky bottom-0 z-10 flex items-center justify-end gap-x-3 bg-white py-3">
          <button type="button" @click="closeOverlay" class="cursor-pointer rounded-md border border-[#999] px-10 py-3 hover:bg-[#f5f5f5]">{{ collectedAmounts ? 'Close' : 'Cancel' }}</button>
          <button v-if="!collectedAmounts || hasCollectWork || collectError" @click="submitCollect" :disabled="!hasCollectWork || myVault.data.isRefreshingBitcoinCosigns" class="min-w-64 cursor-pointer rounded-md bg-[#af17c8] px-10 py-3 text-base font-bold text-white hover:brightness-95 disabled:cursor-default disabled:opacity-40">
            <template v-if="collectButtonLabel === 'Collect'">Collect Into <span class="font-light">Internal App Wallet</span></template>
            <template v-else>{{ collectButtonLabel }}</template>
          </button>
        </div>

        <div v-if="showCollectProgress" class="rounded-md border border-slate-200 bg-slate-50 px-4 py-4">
          <div class="mb-3 font-semibold text-slate-700">
            {{
              activeCollectTransactionCount <= 1
                ? 'Submitting 1 transaction...'
                : `Submitting ${activeCollectTransactionCount} transactions...`
            }}
          </div>

          <ProgressBar :progress="collectProgressPct" :showLabel="false" class="h-4" />

          <div class="mt-3 text-slate-500">
            {{ collectProgressLabel || 'Preparing transaction...' }}
          </div>
          <p v-if="isCollectBusy" class="mt-1 text-slate-400">
            You can close this window without stopping the transaction.
          </p>
        </div>
      </section>

      <section v-if="showMintingAuthorizeSection" class="flex flex-col gap-y-3 border-t border-slate-200 pt-6">
        <div>
          <div class="text-base font-semibold text-slate-800">Authorize Crosschain Transfers</div>
          <p v-if="isMintingAuthorizeBusy && (collectNotice?.pendingAuthorizedTransferCount ?? 0) > 0" class="mt-2 text-slate-600">
            Authorizing
            <strong>
              {{ (collectNotice?.pendingAuthorizedTransferCount ?? 0) }} crosschain transfer{{
                (collectNotice?.pendingAuthorizedTransferCount ?? 0) === 1 ? '' : 's'
              }}
            </strong>
            <template v-if="(collectNotice?.pendingAuthorizedTransferRewardAmount ?? 0n) > 0n">
              for
              <strong>
                {{ currency.symbol
                }}{{ microgonToMoneyNm((collectNotice?.pendingAuthorizedTransferRewardAmount ?? 0n)).format('0,0.00') }}
              </strong>.
            </template>
            <span v-else>.</span>
          </p>

          <p v-else-if="mintingAuthorizeOpportunityCount > 0" class="mt-2 text-slate-600">
            You have
            <PopoverRoot v-if="myVault.mintingAuthorities.data.pendingMintingAuthorizations.length" as="span">
              <PopoverTrigger as-child>
                <button
                  type="button"
                  class="focus-visible:ring-argon-500 inline cursor-pointer appearance-none rounded-sm bg-transparent p-0 text-left text-inherit underline decoration-dotted underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1">
                  <strong>
                    {{ mintingAuthorizeOpportunityCount }} crosschain authorization{{
                      mintingAuthorizeOpportunityCount === 1 ? '' : 's'
                    }}
                  </strong>
                </button>
              </PopoverTrigger>
              <PopoverPortal>
                <PopoverContent
                  side="top"
                  align="center"
                  :sideOffset="10"
                  :collisionPadding="24"
                  :avoidCollisions="true"
                  :style="{ zIndex: floatingZIndex }"
                  class="relative w-2xl max-w-[calc(100vw-2rem)] rounded-lg border border-gray-300 bg-white text-left text-base text-slate-700 shadow-lg">
                  <PopoverPanelArrow />
                  <div class="max-h-[min(480px,calc(100vh-3rem))] overflow-y-auto px-5 py-4">
                    <div class="mb-3">
                      <h2 class="text-base font-bold text-slate-800">Crosschain Authorizations</h2>
                      <p class="text-slate-500">Click a transfer for details.</p>
                    </div>
                    <div class="overflow-hidden rounded-md border border-slate-200">
                      <details
                        v-for="authorization in myVault.mintingAuthorities.data.pendingMintingAuthorizations"
                        :key="authorization.transferId"
                        class="group border-b border-slate-200 last:border-b-0">
                        <summary class="flex cursor-pointer list-none items-center gap-x-4 px-4 py-3 hover:bg-slate-50">
                          <div class="min-w-0 grow">
                            <div class="flex items-center gap-x-2">
                              <span class="font-semibold text-slate-800">
                                Authorize {{ authorization.moveToken }} to Ethereum
                              </span>
                              <CrosschainIdentityLabel
                                v-if="getSourceIdentity(authorization.sourceAccount)"
                                :identity="getSourceIdentity(authorization.sourceAccount)!"
                                compact
                              />
                            </div>
                            <div class="mt-0.5 text-slate-500">Waiting for your minting-authority signature</div>
                          </div>
                          <div class="shrink-0 text-right">
                            <div class="font-mono font-semibold text-slate-700">
                              {{ formatTokenAmount(authorization.finalizeRequest.amount, authorization.moveToken) }}
                            </div>
                            <div class="mt-0.5 text-slate-500">
                              {{ formatTokenAmount(authorization.mintingAuthorityTipShare, authorization.moveToken) }} tip
                            </div>
                          </div>
                          <div class="text-slate-400 transition-transform group-open:rotate-90">›</div>
                        </summary>

                        <div class="border-t border-dashed border-slate-200 bg-slate-50/70 px-6 py-4">
                          <CrosschainTransferDetails
                            :transfer="authorization"
                            :sourceIdentity="getSourceIdentity(authorization.sourceAccount)"
                            :sourceTotals="getSourceTotals(authorization.sourceAccount)"
                            :recipientSeen="crosschainHistory.hasSeenRecipient(
                              authorization.finalizeRequest.recipient,
                              authorization.transferId,
                            )"
                            progress="Waiting for your minting-authority signature"
                          />
                        </div>
                      </details>
                    </div>
                  </div>
                </PopoverContent>
              </PopoverPortal>
            </PopoverRoot>
            <strong v-else>
              {{ mintingAuthorizeOpportunityCount }} crosschain authorization{{
                mintingAuthorizeOpportunityCount === 1 ? '' : 's'
              }}
            </strong>
            ready on Argon
            <template v-if="mintingAuthorizeRewardAmount > 0n">
              for
              <strong>
                {{ currency.symbol
                }}{{ microgonToMoneyNm(mintingAuthorizeRewardAmount).format('0,0.00') }}
              </strong>.
            </template>
            <span v-else>.</span>
          </p>

          <p
            v-if="!isMintingAuthorizeBusy && mintingAuthorizeOpportunityCount === 0"
            class="mt-2 text-slate-600">
            No crosschain authorizations are currently available.
          </p>
        </div>

        <div
          v-if="mintingAuthorizeUpdateMessage"
          class="border-argon-100 bg-argon-20 text-argon-800 rounded-md border px-4 py-3">
          {{ mintingAuthorizeUpdateMessage }}
        </div>

        <div v-if="mintingAuthorizeError" class="border-argon-error/30 bg-argon-error/5 text-argon-error rounded-md border px-4 py-3">
          {{ mintingAuthorizeError }}
        </div>

        <button
          @click="submitMintingAuthorize"
          :disabled="isMintingAuthorizeBusy || (collectNotice?.authorizedTransferCount ?? 0) === 0"
          class="bg-argon-600 hover:bg-argon-700 mt-2 mb-1 cursor-pointer rounded-md px-6 py-2 text-base font-bold text-white disabled:cursor-default disabled:opacity-40">
          {{ mintingAuthorizeButtonLabel }}
        </button>

        <div v-if="showMintingAuthorizeProgress" class="rounded-md border border-slate-200 bg-slate-50 px-4 py-4">
          <div class="mb-3 font-semibold text-slate-700">
            {{
              activeMintingAuthorizeTransactionCount === 1
                ? 'Submitting crosschain authorization on Argon...'
                : `Submitting ${activeMintingAuthorizeTransactionCount} crosschain authorizations on Argon...`
            }}
          </div>

          <ProgressBar :progress="mintingAuthorizeProgressPct" :showLabel="false" class="h-4" />

          <div class="mt-3 text-slate-500">
            {{ mintingAuthorizeProgressLabel || 'Preparing transaction...' }}
          </div>
        </div>
      </section>
      </div>
    </template>
  </OverlayBase>
</template>

<script setup lang="ts">
import { getServerApiClient } from '../stores/server.ts';
import * as Vue from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import {
  MICROGONS_PER_ARGON,
  MICRONOTS_PER_ARGONOT,
  MoveToken,
  collectCategories,
  emptyCollectAmounts,
} from '@argonprotocol/apps-core';
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import CountdownClock from '../components/CountdownClock.vue';
import CrosschainActivityDetails from '../components/CrosschainActivityDetails.vue';
import CrosschainIdentityLabel from '../components/CrosschainIdentityLabel.vue';
import CrosschainTransferDetails from '../components/CrosschainTransferDetails.vue';
import PopoverPanelArrow from '../components/PopoverPanelArrow.vue';
import { getCrosschainHistory, getKnownCrosschainSourceIdentities, getMyVault } from '../stores/vaults.ts';
import { getCurrency } from '../stores/currency.ts';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { formatCouncilTarget } from '../lib/CrosschainTransferView.ts';
import ProgressBar from '../components/ProgressBar.vue';
import OverlayBase from './OverlayBase.vue';
import { useCertificationController } from '../stores/certificationController.ts';
import { getActiveTransactionInfos, trackTransactionProgress } from '../lib/TransactionProgress.ts';
import { getTransactionFailureMessage, type TransactionInfo } from '../lib/TransactionInfo.ts';
import type { IMintingAuthorityAuthorizeMetadata } from '../lib/MintingAuthorities.ts';
import type { IVaultCollectMetadata } from '../lib/VaultCollectBuilder.ts';
import CollectEarnings from '../components/CollectEarnings.vue';
import AlertIcon from '../assets/alert.svg?component';
import { getCollect, useEarnings } from '../stores/earnings.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { sumCollectedEarnings } from '@argonprotocol/apps-core';
import { getMiningFrames } from '../stores/mainchain.ts';
import { compareReturnLocations } from '../lib/financials/collections.ts';
import type { ICollectPayment } from '../lib/financials/CollectionEarnings.ts';
import type { IFinancialGroupSummary } from '../interfaces/IFinancialPosition.ts';
import type { IArgonAccountSnapshot } from '../lib/WalletsForArgon.ts';
import { useFinancials } from '../stores/financials.ts';

dayjs.extend(utc);

const emit = defineEmits<{
  close: [];
}>();

const myVault = getMyVault();
const earnings = useEarnings();
const financials = useFinancials();
const transactionTracker = getTransactionTracker();
const submitted = Vue.shallowRef<{
  payments: ICollectPayment[];
  groups: readonly IFinancialGroupSummary[];
  accountSnapshot?: IArgonAccountSnapshot;
  argonotPriceMicrogons?: bigint;
}>();
const previewPayments = Vue.computed<ICollectPayment[]>(() => {
  if (!earnings.observation) return [];
  const { observedAt: blockTime, blockNumber } = earnings.observation;
  let frameId: number | undefined;
  if (blockNumber !== undefined) {
    frameId = getMiningFrames().frames.findLast(
      frame => frame.firstBlockNumber !== null && frame.firstBlockNumber <= blockNumber,
    )?.frameId;
  }
  return earnings.accounts.map(({ address, earnings: accountEarnings }) => ({
    account: address,
    amounts: { ...accountEarnings!.available },
    blockTime,
    frameId,
    hasMoreIndexedEarnings: accountEarnings!.hasMoreIndexedEarnings,
    canSettlePoolEarnings: accountEarnings!.canSettlePoolEarnings,
  }));
});
const submittedAmounts = Vue.computed(() => {
  if (!submitted.value) return;
  const amounts = { ...emptyCollectAmounts() };
  for (const payment of submitted.value.payments) {
    for (const category of collectCategories) amounts[category] += payment.amounts[category];
  }
  return amounts;
});
const collectionIds = Vue.ref<number[]>([]);
const collectedAmounts = Vue.computed(() => {
  const infos = transactionTracker.data.txInfos.filter(info => collectionIds.value.includes(info.tx.id));
  if (!infos.length || infos.some(info => !info.tx.isFinalized && !getTransactionFailureMessage(info))) return;
  const finalized = infos.filter(info => info.tx.isFinalized);
  if (!finalized.length) return;
  const amounts = sumCollectedEarnings(finalized.flatMap(info => info.txResult.events));
  return amounts;
});

const collectionReceipts = Vue.computed(() => {
  const transactions = transactionTracker.data.txInfos.filter(info => collectionIds.value.includes(info.tx.id));
  return earnings.collectionHistory.filter(receipt =>
    transactions.some(
      info => info.tx.blockHeight === receipt.blockNumber && info.tx.blockExtrinsicIndex === receipt.extrinsicIndex,
    ),
  );
});
const collectionView = Vue.computed(() => {
  const preview = submitted.value ?? {
    payments: previewPayments.value,
    groups: financials.financialPositionAggregate.groups,
    accountSnapshot: financials.accountSnapshot,
    argonotPriceMicrogons: earnings.argonotPriceMicrogons,
  };
  if (!collectedAmounts.value) return preview;
  const receipts = collectionReceipts.value.toSorted(compareReturnLocations);
  const amounts = { ...emptyCollectAmounts() };
  const byAccount = new Map<string, ICollectPayment>();
  for (const receipt of receipts) {
    const previous = byAccount.get(receipt.account);
    const accountAmounts = { ...(previous?.amounts ?? emptyCollectAmounts()) };
    for (const category of collectCategories) {
      accountAmounts[category] += receipt.amounts[category];
      amounts[category] += receipt.amounts[category];
    }
    byAccount.set(receipt.account, {
      ...receipt,
      amounts: accountAmounts,
      receipts: [...(previous?.receipts ?? []), receipt],
    });
  }
  if (collectCategories.some(category => amounts[category] !== collectedAmounts.value![category])) return preview;
  return {
    ...preview,
    payments: [...byAccount.values()],
    groups: financials.financialPositionAggregate.groups,
    accountSnapshot: financials.accountSnapshot,
  };
});
const cooperativeReleases = myVault.bitcoinLocks.cooperativeReleases;
const crosschainHistory = getCrosschainHistory();
const currency = getCurrency();
const controller = useCertificationController();
const { microgonToArgonNm, microgonToMoneyNm, micronotToArgonotNm, satToBtcNm } = createNumeralHelpers(currency);

const knownSourceIdentities = Vue.computed(() => {
  return getKnownCrosschainSourceIdentities();
});

const isOpen = Vue.ref(true);
const autoCloseRequested = Vue.ref(false);
const bitcoinSigningRequests = Vue.computed(() => {
  return myVault.collectBuilder.getBitcoinSigningRequests().map(request => {
    const member = controller.operationalInvites.find(invite => invite.defaultAccountId === request.ownerAccount);
    const ownerName = member?.name?.trim() || knownSourceIdentities.value.get(request.ownerAccount)?.name;
    return {
      ...request,
      ownerName: ownerName || `${request.ownerAccount.slice(0, 6)}…${request.ownerAccount.slice(-6)}`,
    };
  });
});

Vue.onMounted(() => {
  void crosschainHistory.refresh();
  void myVault.refreshBitcoinCosigns();
  if (myVault.vaultId) void cooperativeReleases.refresh({ vaultId: myVault.vaultId, server: getServerApiClient() });
});

const collectNotice = Vue.computed(() => myVault.collectBuilder.getNotice());
const nextCollectDueDate = Vue.computed(() => dayjs.utc(collectNotice.value?.nextCollectDueDate ?? 0));
const nextCosignDueDate = Vue.computed(() => dayjs.utc(collectNotice.value?.nextCosignDueDate ?? 0));

const isSubmittingCollect = Vue.ref(false);
const collectProgressPct = Vue.ref(0);
const collectProgressLabel = Vue.ref('');
const collectError = Vue.ref('');
const activeCollectTransactionCount = Vue.ref(0);

const isSubmittingMintingAuthorize = Vue.ref(false);
const mintingAuthorizeProgressPct = Vue.ref(0);
const mintingAuthorizeProgressLabel = Vue.ref('');
const mintingAuthorizeError = Vue.ref('');
const mintingAuthorizeUpdateMessage = Vue.ref('');
const activeMintingAuthorizeTransactionCount = Vue.ref(0);

const latestMyPendingBitcoinCosignTxInfo = Vue.computed(() => {
  return Array.from(myVault.data.myPendingBitcoinCosignTxInfosByLockId.values()).at(-1);
});

const activeCollectTxInfos = Vue.computed(() => {
  const txInfos: TransactionInfo[] = [...earnings.pendingCollections];
  const pendingCollectTxInfo = myVault.data.pendingCollectTxInfo;
  if (pendingCollectTxInfo && !pendingCollectTxInfo.isPostProcessed) {
    txInfos.push(pendingCollectTxInfo);
  }

  const pendingBitcoinCosignTxInfo = latestMyPendingBitcoinCosignTxInfo.value;
  if (pendingBitcoinCosignTxInfo && !pendingBitcoinCosignTxInfo.isPostProcessed) {
    txInfos.push(pendingBitcoinCosignTxInfo);
  }

  return getActiveTransactionInfos(txInfos);
});

const activeMintingAuthorizeTxInfos = Vue.computed(() => {
  return getActiveTransactionInfos([
    ...myVault.mintingAuthorities.data.pendingMintingAuthorizeTxInfosByTransferId.values(),
  ]) as TransactionInfo<IMintingAuthorityAuthorizeMetadata>[];
});

const activeCollectActionType = Vue.computed<IVaultCollectMetadata['actionType'] | undefined>(() => {
  const pendingCollectTxInfo = myVault.data.pendingCollectTxInfo;
  if (pendingCollectTxInfo && !pendingCollectTxInfo.isPostProcessed) {
    return pendingCollectTxInfo.tx.metadataJson.actionType;
  }

  const pendingBitcoinCosignTxInfo = latestMyPendingBitcoinCosignTxInfo.value;
  if (pendingBitcoinCosignTxInfo && !pendingBitcoinCosignTxInfo.isPostProcessed) {
    return 'cosignBitcoin';
  }
});

const hasCollectWork = Vue.computed(() => {
  return (
    earnings.hasEarnings ||
    earnings.failedCollections.length > 0 ||
    (collectNotice.value?.collectRevenue ?? 0n) > 0n ||
    (collectNotice.value?.signatureCount ?? 0) > 0 ||
    (collectNotice.value?.councilApprovalCount ?? 0) > 0
  );
});

const isCollectBusy = Vue.computed(() => {
  return isSubmittingCollect.value || activeCollectTxInfos.value.length > 0 || cooperativeReleases.data.isSigning;
});

const showExpiryWarning = Vue.computed(() => {
  if ((collectNotice.value?.collectRevenue ?? 0n) <= 0n || myVault.data.expiringCollectAmount <= 0n) return false;
  if (!submitted.value) return true;
  if (isCollectBusy.value || collectedAmounts.value?.vaultEarnings) return false;
  return !!collectError.value;
});

const isMintingAuthorizeBusy = Vue.computed(() => {
  return isSubmittingMintingAuthorize.value || activeMintingAuthorizeTxInfos.value.length > 0;
});

const showCollectSection = Vue.computed(() => {
  if (earnings.isSupported || hasCollectWork.value || isCollectBusy.value) return true;

  if (myVault.data.isRefreshingBitcoinCosigns || cooperativeReleases.data.isRefreshing) return true;

  if (collectError.value || myVault.data.bitcoinCosignRefreshError || cooperativeReleases.data.refreshError) {
    return true;
  }

  return bitcoinSigningRequests.value.length > 0 || !!cooperativeReleases.data.deliveryMessage;
});

const showMintingAuthorizeSection = Vue.computed(() => {
  return (
    myVault.mintingAuthorities.data.authorities.length > 0 &&
    ((collectNotice.value?.authorizedTransferCount ?? 0) > 0 ||
      isMintingAuthorizeBusy.value ||
      !!mintingAuthorizeError.value ||
      !!mintingAuthorizeUpdateMessage.value)
  );
});

const showCollectProgress = Vue.computed(() => {
  return isCollectBusy.value || collectProgressPct.value > 0;
});

const showMintingAuthorizeProgress = Vue.computed(() => {
  return isMintingAuthorizeBusy.value || mintingAuthorizeProgressPct.value > 0;
});

const mintingAuthorizeOpportunityCount = Vue.computed(() => {
  return collectNotice.value?.authorizedTransferCount ?? 0;
});

const mintingAuthorizeRewardAmount = Vue.computed(() => {
  return collectNotice.value?.authorizedTransferRewardAmount ?? 0n;
});

const overlayTitle = Vue.computed(() => {
  if (earnings.isSupported) return 'Collect Your Earnings';
  if (isCollectBusy.value) {
    return getCollectActionTitle(activeCollectActionType.value);
  }
  if ((collectNotice.value?.collectRevenue ?? 0n) > 0n && (collectNotice.value?.signatureCount ?? 0) > 0) {
    return 'Collect Revenue and Cosign';
  }
  if ((collectNotice.value?.collectRevenue ?? 0n) > 0n) {
    return 'Collect';
  }
  return 'Vault Approvals';
});

const collectButtonLabel = Vue.computed(() => {
  if (earnings.failedCollections.length) return 'Retry Updating Results';
  if (earnings.isSupported) return 'Collect';
  if (
    (collectNotice.value?.collectRevenue ?? 0n) > 0n &&
    (collectNotice.value?.signatureCount ?? 0) === 0 &&
    (collectNotice.value?.councilApprovalCount ?? 0) === 0
  ) {
    return 'Collect';
  }
  if (
    (collectNotice.value?.collectRevenue ?? 0n) === 0n &&
    (collectNotice.value?.signatureCount ?? 0) > 0 &&
    (collectNotice.value?.councilApprovalCount ?? 0) === 0
  ) {
    return 'Cosign Bitcoin Transactions';
  }
  if (
    (collectNotice.value?.collectRevenue ?? 0n) === 0n &&
    (collectNotice.value?.signatureCount ?? 0) === 0 &&
    (collectNotice.value?.councilApprovalCount ?? 0) > 0
  ) {
    return 'Approve Council Updates';
  }
  return 'Submit Vault Actions';
});

const mintingAuthorizeButtonLabel = Vue.computed(() => {
  if (isMintingAuthorizeBusy.value) {
    return 'Submitting...';
  }
  if (mintingAuthorizeOpportunityCount.value === 1) {
    return 'Crosschain Transfer Authorization';
  }
  if (mintingAuthorizeOpportunityCount.value === 0) {
    return 'Crosschain Transfer Authorizations';
  }
  return `${mintingAuthorizeOpportunityCount.value} Crosschain Transfer Authorizations`;
});

function closeOverlay() {
  isOpen.value = false;
  emit('close');
}

function getSourceIdentity(accountId: string) {
  return knownSourceIdentities.value.get(accountId);
}

function getSourceTotals(accountId: string) {
  return myVault.mintingAuthorities.data.sourceTotalsByAccount.get(accountId);
}

function formatTokenAmount(amount: bigint, moveToken: MoveToken.ARGN | MoveToken.ARGNOT) {
  if (moveToken === MoveToken.ARGNOT) {
    const value =
      amount > 0n && amount < BigInt(MICRONOTS_PER_ARGONOT) / 100n
        ? '<0.01'
        : micronotToArgonotNm(amount).format('0,0.[00]');
    return `${value} ARGNOT`;
  }

  const value =
    amount > 0n && amount < BigInt(MICROGONS_PER_ARGON) / 100n ? '<0.01' : microgonToArgonNm(amount).format('0,0.[00]');
  return `${value} ARGN`;
}

async function submitCollect() {
  if (isCollectBusy.value || !hasCollectWork.value) {
    return;
  }

  isSubmittingCollect.value = true;
  autoCloseRequested.value = !earnings.isSupported;
  if (!earnings.failedCollections.length || !submitted.value) {
    submitted.value = {
      payments: previewPayments.value,
      groups: financials.financialPositionAggregate.groups,
      accountSnapshot: financials.accountSnapshot,
      argonotPriceMicrogons: earnings.argonotPriceMicrogons,
    };
  }
  collectionIds.value = [];
  collectError.value = '';
  collectProgressLabel.value = 'Preparing transaction...';

  try {
    const transactions = await getCollect().collect(earnings.accounts);
    collectionIds.value.push(...transactions.map(info => info.tx.id));
  } catch (error) {
    collectError.value = error instanceof Error ? error.message : `${error}`;
  } finally {
    // Transaction progress owns the busy state while post-processing remains active.
    if (!activeCollectTxInfos.value.length) {
      isSubmittingCollect.value = false;
      collectProgressPct.value = 0;
      collectProgressLabel.value = '';
    }
  }
}

async function submitMintingAuthorize() {
  if (isMintingAuthorizeBusy.value || (collectNotice.value?.authorizedTransferCount ?? 0) === 0) {
    return;
  }

  isSubmittingMintingAuthorize.value = true;
  autoCloseRequested.value = true;
  mintingAuthorizeError.value = '';
  mintingAuthorizeUpdateMessage.value = '';
  mintingAuthorizeProgressLabel.value = 'Preparing transaction...';

  try {
    await myVault.mintingAuthorities.authorize();
  } catch (error) {
    mintingAuthorizeError.value = error instanceof Error ? error.message : `${error}`;
  } finally {
    if (!activeMintingAuthorizeTxInfos.value.length) {
      isSubmittingMintingAuthorize.value = false;
      mintingAuthorizeProgressPct.value = 0;
      mintingAuthorizeProgressLabel.value = '';
    }
  }
}

Vue.watch(
  activeCollectTxInfos,
  (txInfos, previousTxInfos, onCleanup) => {
    if (txInfos.length && !earnings.isSupported) autoCloseRequested.value = true;
    const failure =
      previousTxInfos
        ?.map(info => getTransactionFailureMessage(info) ?? info.postProcessingError?.message)
        .find(Boolean) ?? collectError.value;

    trackTransactionProgress({
      txInfos,
      isSubmitting: isSubmittingCollect,
      progressPct: collectProgressPct,
      progressLabel: collectProgressLabel,
      activeTransactionCount: activeCollectTransactionCount,
      error: collectError,
      onCleanup,
    });
    if (failure) collectError.value = failure;
  },
  { immediate: true },
);

Vue.watch(
  activeMintingAuthorizeTxInfos,
  (txInfos, previousTxInfos, onCleanup) => {
    if (txInfos.length) autoCloseRequested.value = true;

    if (!txInfos.length && previousTxInfos?.length) {
      const mintingAuthorizeCompletionMessage = getMintingAuthorizeCompletionMessage(previousTxInfos);
      if (mintingAuthorizeCompletionMessage) {
        mintingAuthorizeError.value = '';
        mintingAuthorizeUpdateMessage.value = mintingAuthorizeCompletionMessage;
      }
    }

    trackTransactionProgress({
      txInfos,
      isSubmitting: isSubmittingMintingAuthorize,
      progressPct: mintingAuthorizeProgressPct,
      progressLabel: mintingAuthorizeProgressLabel,
      activeTransactionCount: activeMintingAuthorizeTransactionCount,
      error: mintingAuthorizeError,
      onCleanup,
    });
  },
  { immediate: true },
);

// Recheck after signing, refresh, and submission settle, including restored transactions.
Vue.watchEffect(() => {
  if (!autoCloseRequested.value || !isOpen.value) return;
  maybeCloseOverlay();
});

Vue.watch(
  () => ({
    transactions: [...activeCollectTxInfos.value, ...earnings.failedCollections],
    observation: earnings.observation,
    isSupported: earnings.isSupported,
  }),
  ({ transactions: tracked, observation, isSupported }) => {
    if (!isSupported || !tracked.length) return;
    for (const info of tracked) {
      if (!collectionIds.value.includes(info.tx.id)) collectionIds.value.push(info.tx.id);
    }
    if (submitted.value || !observation) return;
    const payments = previewPayments.value.map(payment => ({ ...payment, amounts: { ...payment.amounts } }));
    for (const info of tracked) {
      // A pre-inclusion snapshot still contains the claim; adding the receipt would count it twice.
      if (info.tx.blockHeight === undefined || (earnings.observation?.blockNumber ?? -1) < info.tx.blockHeight)
        continue;
      for (const payment of payments) {
        const included = sumCollectedEarnings(
          info.txResult.events.filter(
            event =>
              event.section === 'treasuryPositions' &&
              event.method === 'Collected' &&
              event.data.account === payment.account,
          ),
        );
        for (const category of collectCategories) payment.amounts[category] += included[category];
      }
    }
    submitted.value ??= { ...collectionView.value, payments };
  },
  { immediate: true },
);

function maybeCloseOverlay() {
  if (earnings.isSupported) return;

  // Keep the overlay open until submitted transactions and Bitcoin signing finish.
  if (isCollectBusy.value || isMintingAuthorizeBusy.value) return;

  // Wait for refreshed requests before deciding there is nothing left to collect.
  if (myVault.data.isRefreshingBitcoinCosigns || cooperativeReleases.data.isRefreshing) return;

  // Keep the overlay open while revenue, approvals, or signing requests remain.
  if (
    (collectNotice.value?.collectRevenue ?? 0n) !== 0n ||
    (collectNotice.value?.signatureCount ?? 0) !== 0 ||
    (collectNotice.value?.councilApprovalCount ?? 0) !== 0 ||
    (collectNotice.value?.authorizedTransferCount ?? 0) !== 0
  ) {
    return;
  }
  if (bitcoinSigningRequests.value.length > 0) return;

  // Keep failures visible so the vault owner can read them.
  if (
    collectError.value ||
    myVault.data.bitcoinCosignRefreshError ||
    cooperativeReleases.data.refreshError ||
    mintingAuthorizeError.value
  ) {
    return;
  }

  // Keep completion and delivery feedback visible instead of auto-closing.
  if (cooperativeReleases.data.deliveryMessage || mintingAuthorizeUpdateMessage.value) return;

  closeOverlay();
}

function getCollectActionTitle(actionType?: IVaultCollectMetadata['actionType']) {
  if (actionType === 'collectRevenue') {
    return 'Collect';
  }
  if (actionType === 'cosignBitcoin') {
    return 'Cosign Bitcoin Transactions';
  }
  return 'Vault Approvals';
}

function getMintingAuthorizeCompletionMessage(txInfos: TransactionInfo[]) {
  let attemptedCount = 0;
  let completedCount = 0;
  let earnedRewardAmount = 0n;

  for (const txInfo of txInfos as TransactionInfo<{
    authorizations: Array<{ mintingAuthorityTip: bigint; mintingAuthorityTipValueMicrogons?: bigint }>;
  }>[]) {
    const errorCode = txInfo.tx.blockExtrinsicErrorJson?.errorCode;
    if (errorCode && errorCode !== 'TransferOutAlreadyReady' && errorCode !== 'InvalidTransferCollateralUpdate') {
      return '';
    }

    const authorizations = txInfo.tx.metadataJson.authorizations;
    const completedForTx = txInfo.tx.blockExtrinsicErrorJson
      ? (txInfo.tx.blockExtrinsicErrorJson.batchInterruptedIndex ?? 0)
      : authorizations.length;

    attemptedCount += authorizations.length;
    completedCount += completedForTx;
    earnedRewardAmount += authorizations
      .slice(0, completedForTx)
      .reduce(
        (sum, { mintingAuthorityTip, mintingAuthorityTipValueMicrogons }) =>
          sum + (mintingAuthorityTipValueMicrogons ?? mintingAuthorityTip),
        0n,
      );
  }

  if (completedCount === attemptedCount) {
    return '';
  }

  if (completedCount > 0) {
    return `Authorized ${completedCount} of ${attemptedCount} crosschain transfer${
      attemptedCount === 1 ? '' : 's'
    }, earning ${currency.symbol}${microgonToMoneyNm(earnedRewardAmount).format('0,0.00')}. Any missed authorizations will stay available as needed.`;
  }

  return 'Another minting authority claimed this opportunity before your transaction landed. Any remaining minting authorizations will stay available.';
}
</script>
