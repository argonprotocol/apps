<template>
  <OverlayBase
    :isOpen="isOpen"
    :showCloseIcon="true"
    :title="overlayTitle"
    @close="closeOverlay"
    class="w-11/12 max-w-5xl text-[#505050]"
  >
    <template #title>
      <span class="grow px-5 pt-1 text-[#505050]">{{ overlayTitle }}</span>
    </template>
    <template #default="{ floatingZIndex }">
      <div box class="flex flex-col gap-y-6 px-8 py-5 text-base">
        <div v-if="!showCollectSection" class="rounded-md border border-slate-200 bg-slate-50 px-4 py-5 text-slate-600">
          No earnings or vault actions are ready to collect.
        </div>

        <section v-if="showCollectSection" class="flex flex-col gap-y-3">
          <!-- prettier-ignore -->
          <p v-if="collectionAmounts && collectionView.potential && !collectedAmounts" class="mb-2 leading-relaxed">
            You've accrued
            <FormattedMoney
              :microgons="totalCollectArgons(collectionView.potential.amounts)"
              :fixedCurrency="UnitOfMeasurement.ARGN"
              showTokenUnit
            />
            <template v-if="collectionView.potential.amounts.miningMicronots">
              and
              <FormattedMoney
                :micronots="collectionView.potential.amounts.miningMicronots"
                :fixedCurrency="UnitOfMeasurement.ARGNOT"
                showTokenUnit
              />
            </template>.
            <template v-if="collectionProjection?.rewardShareParts !== 1_000_000">
              <template v-if="commitmentSelection">With your selected commitment,</template>
              <template v-else>Based on your current commitment level,</template>
              you are eligible to collect
              <FormattedMoney
                :microgons="totalCollectArgons(collectionAmounts)"
                :fixedCurrency="UnitOfMeasurement.ARGN"
              />
              of these ARGN<template v-if="collectionView.potential.amounts.miningMicronots">
                and
                <FormattedMoney
                  :micronots="collectionAmounts.miningMicronots"
                  :fixedCurrency="UnitOfMeasurement.ARGNOT"
                />
                of these ARGNOT</template>.
              <template v-if="!commitmentSelection && canEnrollCommitment">
                <button
                  type="button"
                  :disabled="!!commitmentError || isCommitmentLoading || isCollectBusy"
                  class="text-argon-600 hover:text-argon-700 cursor-pointer font-bold disabled:cursor-default disabled:opacity-40"
                  @click="emit('reviewCommitment')"
                >
                  Adjust Your Commitment
                </button>
                before collecting to maximize today's return.
              </template>
            </template>
          </p>
          <p v-if="myVault.data.bitcoinCosignRefreshError" class="text-argon-error">
            {{ myVault.data.bitcoinCosignRefreshError }} Last displayed requests are preserved.
          </p>
          <p v-if="cooperativeReleases.data.refreshError" class="text-argon-error">
            {{ cooperativeReleases.data.refreshError }}
          </p>
          <CountdownClock
            v-if="
              showExpiryWarning &&
              (!earnings.isSupported || !collectionAmounts || !collectionView.potential?.amounts.vaultEarnings)
            "
            :time="nextCollectDueDate"
            v-slot="{ hours, minutes, days, seconds }"
          >
            <div
              v-if="hours || minutes || days || seconds"
              role="alert"
              class="flex items-center rounded border border-yellow-400/70 bg-yellow-100 px-3 py-3 text-yellow-900"
            >
              <AlertIcon class="mr-2 h-4 shrink-0 text-yellow-700" aria-hidden="true" />
              <!-- prettier-ignore -->
              <p>
                <FormattedMoney :microgons="myVault.data.expiringCollectAmount" />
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

          <p v-if="collectNotice?.signatureCount ?? 0">
            <strong>
              {{ collectNotice?.signatureCount ?? 0 }} transaction{{
                (collectNotice?.signatureCount ?? 0) === 1 ? '' : 's'
              }}
            </strong>
            {{ ' ' }}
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
                <FormattedMoney :microgons="collectNotice?.signaturePenalty ?? 0n" />
              </strong>
              in securitization.
            </template>
          </p>

          <CollectEarnings
            v-if="earnings.isSupported && collectionAmounts"
            :amounts="collectionAmounts"
            :collected="!!collectedAmounts"
            :payments="collectionView.payments"
            :groups="collectionView.groups"
            :accountSnapshot="collectionView.accountSnapshot"
            :hasPoolPositions="earnings.hasPoolPositions"
            :argonotPriceMicrogons="collectionView.argonotPriceMicrogons"
            :bitcoinPriceMicrogons="collectionView.bitcoinPriceMicrogons"
            :potential="collectedAmounts ? undefined : collectionView.potential"
          >
            <template #vaultExpiry>
              <CountdownClock
                v-if="showExpiryWarning"
                :time="nextCollectDueDate"
                v-slot="{ days, hours, minutes, seconds }"
              >
                <!-- prettier-ignore -->
                <span class="ml-1 font-normal text-gray-400">
                  (expires in
                  <template v-if="days">{{ days }} day{{ days === 1 ? '' : 's' }}</template>
                  <template v-else-if="hours">{{ hours }} hour{{ hours === 1 ? '' : 's' }}</template>
                  <template v-else-if="minutes">{{ minutes }} minute{{ minutes === 1 ? '' : 's' }}</template>
                  <template v-else>{{ seconds }} second{{ seconds === 1 ? '' : 's' }}</template>)
                </span>
              </CountdownClock>
            </template>
          </CollectEarnings>
          <p v-if="collectionProjection?.isPartial && !collectedAmounts" class="text-sm text-slate-500">
            Estimated from settled earnings. Pending earnings will be included when they settle.
          </p>

          <div
            v-if="commitmentError"
            class="rounded-md border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600"
          >
            Commitment information is unavailable: {{ commitmentError }}
            <button
              type="button"
              class="text-argon-700 cursor-pointer font-semibold underline underline-offset-2"
              @click="earnings.refreshCommitment()"
            >
              Retry
            </button>
          </div>

          <p v-if="selectedCommitmentPreview.error" role="alert" class="text-argon-error">
            {{ selectedCommitmentPreview.error }}
          </p>

          <details
            v-if="bitcoinSigningRequests.length"
            :open="bitcoinSigningRequests.some(request => request.verificationError)"
          >
            <summary class="cursor-pointer underline decoration-dotted underline-offset-2">
              View cosigning requests
            </summary>
            <div class="mt-3 flex max-h-96 flex-col gap-3 overflow-y-auto">
              <div
                v-for="(request, index) in bitcoinSigningRequests"
                :key="request.mailbox?.request.releaseId ?? `${request.kind}-${index}`"
                class="rounded-md border border-slate-200 bg-slate-50 px-4 py-3"
              >
                <p>
                  <strong>{{ request.ownerName }}</strong>
                  <template v-if="request.kind === 'Rollover'">&nbsp;is renewing&nbsp;</template>
                  <template v-else>&nbsp;is returning&nbsp;</template>
                  <strong>
                    {{
                      satToBtcNm(
                        request.releaseRequest.destinationSatoshis + request.releaseRequest.bitcoinNetworkFee,
                      ).format('0,0.[00000000]')
                    }}
                  </strong>
                  {{ ' ' }}
                  <strong>BTC</strong>
                  <!-- prettier-ignore -->
                  <span v-if="request.kind !== 'Rollover'" class="text-slate-600">
                    (<FormattedMoney :microgons="request.securitizationReleased ?? 0n" />
                    securitization)
                  </span>
                </p>
                <p v-if="request.verificationError" role="alert" class="text-argon-error mt-2">
                  <strong>Cannot sign:</strong>
                  {{ request.verificationError }}
                </p>
              </div>
            </div>
          </details>

          <button
            v-if="
              cooperativeReleases.data.refreshError ||
              bitcoinSigningRequests.some(request => request.mailbox?.verificationError)
            "
            type="button"
            :disabled="cooperativeReleases.data.isRefreshing || isCollectBusy"
            @click="cooperativeReleases.refresh({ vaultId: myVault.vaultId!, server: getServerApiClient() })"
            class="text-argon-600 cursor-pointer self-start underline disabled:cursor-default disabled:opacity-40"
          >
            <template v-if="cooperativeReleases.data.isRefreshing">Checking Bitcoin returns...</template>
            <template v-else>Retry verification</template>
          </button>

          <p v-if="cooperativeReleases.data.deliveryMessage" class="text-slate-600">
            {{ cooperativeReleases.data.deliveryMessage }}
          </p>

          <div v-if="collectNotice?.councilApprovalCount ?? 0" class="rounded-md bg-slate-50 px-4 py-3 text-slate-700">
            <p>
              <template v-if="(collectNotice?.collectRevenue ?? 0n) || (collectNotice?.signatureCount ?? 0)">
                This transaction will also record
              </template>
              <template v-else>The next transaction will record</template>
              <PopoverRoot v-if="myVault.globalCouncil.data.pendingApprovals.length" as="span">
                <PopoverTrigger as-child>
                  <button
                    type="button"
                    class="focus-visible:ring-argon-500 inline cursor-pointer appearance-none rounded-sm bg-transparent p-0 text-left text-inherit underline decoration-dotted underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1"
                  >
                    <strong>
                      {{ collectNotice?.councilApprovalCount ?? 0 }} council approval{{
                        (collectNotice?.councilApprovalCount ?? 0) === 1 ? '' : 's'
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
                    class="relative w-[min(520px,calc(100vw-2rem))] rounded-lg border border-gray-300 bg-white text-left text-base text-slate-700 shadow-lg"
                  >
                    <PopoverPanelArrow />
                    <div class="max-h-[min(420px,calc(100vh-3rem))] overflow-y-auto px-5 py-4">
                      <h2 class="mb-3 text-base font-bold text-slate-800">Pending Ethereum Gateway Updates</h2>
                      <div class="flex flex-col gap-3">
                        <div
                          v-for="approval in myVault.globalCouncil.data.pendingApprovals"
                          :key="approval.approvalHash"
                          class="rounded-md border border-slate-200 bg-slate-50 px-4 py-3"
                        >
                          <div class="font-semibold text-slate-800">
                            {{ formatCouncilTarget(approval.targetKind) }}
                          </div>
                          <CrosschainActivityDetails
                            class="mt-3"
                            :queueNonce="approval.queueNonce"
                            :targetKind="approval.targetKind"
                            :targetValue="
                              approval.targetKind === 'globalIssuanceCouncilRotation'
                                ? approval.targetCouncilHash
                                : approval.targetSigningKey
                            "
                            :authorityOwnerAccount="
                              approval.targetKind === 'globalIssuanceCouncilRotation'
                                ? undefined
                                : approval.authorityOwnerAccount
                            "
                            :authorityOwnerIdentity="
                              approval.targetKind === 'globalIssuanceCouncilRotation' || !approval.authorityOwnerAccount
                                ? undefined
                                : knownSourceIdentities.get(approval.authorityOwnerAccount)
                            "
                            :councilChange="
                              approval.targetKind === 'globalIssuanceCouncilRotation'
                                ? approval.councilChange
                                : undefined
                            "
                          />
                        </div>
                      </div>
                    </div>
                  </PopoverContent>
                </PopoverPortal>
              </PopoverRoot>
              <strong v-else>
                {{ collectNotice?.councilApprovalCount ?? 0 }} council approval{{
                  (collectNotice?.councilApprovalCount ?? 0) === 1 ? '' : 's'
                }}
              </strong>
              for pending Ethereum gateway updates.
            </p>
          </div>

          <div
            v-if="collectError"
            class="border-argon-error/30 bg-argon-error/5 text-argon-error rounded-md border px-4 py-3"
          >
            {{ collectError }}
          </div>

          <div
            v-if="!isCollectBusy"
            class="sticky bottom-0 z-10 -mx-6 mt-6 -mb-5 flex items-center justify-end gap-x-4 border-t border-[#cfcfcf] bg-white px-6 py-4"
          >
            <div
              v-if="editableCommitment && (editableCommitment.hasEnrolled || selectedCommitmentPreview.preview)"
              class="mr-auto flex items-center gap-2 text-sm font-semibold"
            >
              <CheckIcon class="text-argon-600 size-5 shrink-0" aria-hidden="true" />
              <span>
                <template v-if="collectionProjection?.rewardShareParts !== undefined">
                  Keep
                  <FormattedPercent :value="collectionProjection.rewardShareParts / 10_000" />
                  of eligible earnings with
                </template>
                <template v-else>Review</template>
                {{ ' ' }}
                <button
                  type="button"
                  :disabled="!!commitmentError || isCommitmentLoading"
                  class="text-argon-600 hover:text-argon-700 cursor-pointer font-bold disabled:cursor-default disabled:opacity-40"
                  @click="emit('reviewCommitment')"
                >
                  your commitment
                </button>
              </span>
            </div>
            <div
              v-else-if="
                collectionProjection &&
                collectionProjection.rewardShareParts !== undefined &&
                collectionProjection.rewardShareParts < 1_000_000 &&
                !collectedAmounts
              "
              class="mr-auto flex items-center gap-2 text-sm font-semibold"
            >
              <Tooltip :asChild="true">
                <button
                  type="button"
                  aria-label="About forfeited earnings"
                  class="inline-flex cursor-help items-center gap-2 rounded-sm text-left focus-visible:outline focus-visible:outline-offset-2"
                >
                  <AlertIcon class="size-5 shrink-0" aria-hidden="true" />
                  <span>
                    <FormattedPercent :value="(1_000_000 - collectionProjection.rewardShareParts) / 10_000" />
                    of your eligible earnings will be withheld
                  </span>
                </button>
                <template #content>
                  <p class="font-semibold">Forfeited if you collect now</p>
                  <p class="mt-2">
                    Your commitment determines how much you keep. The difference between your full earnings and this
                    payout is permanently forfeited when you collect.
                  </p>
                </template>
              </Tooltip>
            </div>
            <button
              type="button"
              @click="closeOverlay"
              class="cursor-pointer rounded-md border border-[#999] px-10 py-3 hover:bg-[#f5f5f5]"
            >
              {{ collectedAmounts ? 'Close' : 'Cancel' }}
            </button>
            <button
              v-if="!collectedAmounts || hasCollectWork || collectError"
              @click="submitCollect"
              :disabled="
                !hasCollectWork ||
                myVault.data.isRefreshingBitcoinCosigns ||
                isCommitmentDraftBlocked ||
                isConfirmingCollect
              "
              class="min-w-64 shrink-0 cursor-pointer rounded-md bg-[#af17c8] px-10 py-3 text-base font-bold whitespace-nowrap text-white hover:brightness-95 disabled:cursor-default disabled:opacity-40"
            >
              <template v-if="earnings.failedCollections.length">Retry Updating Results</template>
              <template v-else-if="earnings.isSupported && collectionProjection?.amounts">
                Collect
                <FormattedMoney
                  :microgons="totalCollectArgons(collectionProjection.amounts)"
                  :fixedCurrency="UnitOfMeasurement.ARGN"
                  showTokenUnit
                />
                <template v-if="collectionProjection.amounts.miningMicronots > 0n">
                  +
                  <FormattedMoney
                    :micronots="collectionProjection.amounts.miningMicronots"
                    :fixedCurrency="UnitOfMeasurement.ARGNOT"
                    showTokenUnit
                  />
                </template>
              </template>
              <template v-else>{{ collectButtonLabel }}</template>
            </button>
          </div>

          <div
            v-if="isCollectBusy"
            class="sticky bottom-0 z-10 -mx-6 mt-6 -mb-5 border-t border-[#cfcfcf] bg-white px-6 py-4"
          >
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
      </div>
    </template>
  </OverlayBase>
</template>

<script setup lang="ts">
import Tooltip from '../components/Tooltip.vue';
import FormattedMoney from '../components/FormattedMoney.vue';
import FormattedPercent from '../components/FormattedPercent.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import { getServerApiClient } from '../stores/server.ts';
import * as Vue from 'vue';
import { confirm } from '@tauri-apps/plugin-dialog';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import {
  collectCategories,
  emptyCollectAmounts,
  previewAccountCommitmentChange,
  totalCollectArgons,
  type AccountCommitmentSnapshot,
} from '@argonprotocol/apps-core';
import { CheckIcon } from '@heroicons/vue/24/outline';
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import CountdownClock from '../components/CountdownClock.vue';
import CrosschainActivityDetails from '../components/CrosschainActivityDetails.vue';
import PopoverPanelArrow from '../components/PopoverPanelArrow.vue';
import { getKnownCrosschainSourceIdentities, getMyVault } from '../stores/vaults.ts';
import { getCurrency } from '../stores/currency.ts';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { formatCouncilTarget } from '../lib/CrosschainTransferView.ts';
import ProgressBar from '../components/ProgressBar.vue';
import OverlayBase from './OverlayBase.vue';
import { useCertificationController } from '../stores/certificationController.ts';
import { getActiveTransactionInfos, trackTransactionProgress } from '../lib/TransactionProgress.ts';
import { getTransactionFailureMessage, type TransactionInfo } from '../lib/TransactionInfo.ts';
import type { IVaultCollectMetadata } from '../lib/VaultCollectBuilder.ts';
import CollectEarnings from '../components/CollectEarnings.vue';
import AlertIcon from '../assets/alert.svg?component';
import { getCollect, useEarnings } from '../stores/earnings.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { ExtrinsicType } from '../lib/db/TransactionsTable.ts';
import { sumCollectedEarnings } from '@argonprotocol/apps-core';
import { getMiningFrames } from '../stores/mainchain.ts';
import { compareCollectionLocations } from '../lib/db/AccountCollectionsTable.ts';
import { projectCollectionPayout, type ICollectPayment } from '../lib/financials/CollectionEarnings.ts';
import type { IFinancialGroupSummary } from '../interfaces/IFinancialPosition.ts';
import type { IArgonAccountSnapshot } from '../lib/WalletsForArgon.ts';
import type { AccountCommitmentCollectInput } from '../lib/txs/AccountCommitment.collect.ts';
import type { FeeWalletLinkMetadata } from '../lib/txs/AccountSecurity.linkFeeWallets.ts';
import { useFinancials } from '../stores/financials.ts';

dayjs.extend(utc);

const props = defineProps<{
  commitmentSnapshot?: Extract<AccountCommitmentSnapshot, { status: 'ready' | 'not-activated' }>;
  commitmentSelection?: Pick<AccountCommitmentCollectInput, 'terms' | 'withdrawableArgons' | 'withdrawableArgonots'> & {
    account: string;
  };
  isCommitmentLoading?: boolean;
  commitmentError?: string;
  commitmentSubmission?: Promise<unknown>;
}>();
const emit = defineEmits<{
  close: [];
  reviewCommitment: [];
  commitmentSubmitted: [info: TransactionInfo];
}>();

const myVault = getMyVault();
const earnings = useEarnings();
const collect = getCollect();
const financials = useFinancials();
const transactionTracker = getTransactionTracker();

const editableCommitment = Vue.computed(() => {
  const snapshot = props.commitmentSnapshot;
  if (snapshot?.status !== 'ready') return;
  if (snapshot.treasuryFullRewardNoticeFrames !== undefined && snapshot.isOperator) return;
  return snapshot;
});
const canEnrollCommitment = Vue.computed(() => {
  const snapshot = editableCommitment.value;
  if (!snapshot || snapshot.hasEnrolled) return false;
  return snapshot.rewardShareParts < 1_000_000;
});

const selectedCommitmentPreview = Vue.computed<{
  preview?: ReturnType<typeof previewAccountCommitmentChange>;
  error?: string;
}>(() => {
  const selection = props.commitmentSelection;
  if (!selection) return {};
  const snapshot = props.commitmentSnapshot;
  if (snapshot?.status !== 'ready') return { error: 'Commitment terms are unavailable. Review them again.' };
  try {
    return { preview: previewAccountCommitmentChange(snapshot, selection.terms) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
});
const isCommitmentDraftBlocked = Vue.computed(() => {
  if (!props.commitmentSelection || earnings.failedCollections.length) return false;
  return !!props.isCommitmentLoading || !selectedCommitmentPreview.value.preview;
});
const submitted = Vue.shallowRef<{
  payments: ICollectPayment[];
  groups: readonly IFinancialGroupSummary[];
  accountSnapshot?: IArgonAccountSnapshot;
  argonotPriceMicrogons?: bigint;
  bitcoinPriceMicrogons?: bigint;
  potential?: NonNullable<ReturnType<typeof projectCollectionPayout>>['potential'];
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
const collectionProjection = Vue.computed(() => {
  const commitments = new Map(earnings.commitmentSnapshots);
  const snapshot = props.commitmentSnapshot;
  if (snapshot?.status === 'ready') commitments.set(snapshot.account, snapshot);
  let selection: typeof props.commitmentSelection;
  if (!earnings.failedCollections.length && selectedCommitmentPreview.value.preview) {
    selection = props.commitmentSelection;
  }
  return projectCollectionPayout({
    payments: previewPayments.value,
    accountEarnings: earnings.accounts.map(account => account.earnings!),
    commitments,
    selection,
    argonotPriceMicrogons: earnings.argonotPriceMicrogons,
  });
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
const collectionAmounts = Vue.computed(
  () => collectedAmounts.value ?? submittedAmounts.value ?? collectionProjection.value?.amounts,
);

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
    payments: collectionProjection.value?.payments ?? [],
    groups: financials.financialPositionAggregate.groups,
    accountSnapshot: financials.accountSnapshot,
    argonotPriceMicrogons: earnings.argonotPriceMicrogons,
    potential: collectionProjection.value?.potential,
    bitcoinPriceMicrogons: earnings.bitcoinPriceMicrogons,
  };
  if (!collectedAmounts.value) return preview;
  const receipts = collectionReceipts.value.toSorted(compareCollectionLocations);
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
const currency = getCurrency();
const controller = useCertificationController();
const { satToBtcNm } = createNumeralHelpers(currency);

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
  void myVault.refreshBitcoinCosigns();
  if (myVault.vaultId) void cooperativeReleases.refresh({ vaultId: myVault.vaultId, server: getServerApiClient() });
});

const collectNotice = Vue.computed(() => myVault.collectBuilder.getNotice());
const nextCollectDueDate = Vue.computed(() => dayjs.utc(collectNotice.value?.nextCollectDueDate ?? 0));
const nextCosignDueDate = Vue.computed(() => dayjs.utc(collectNotice.value?.nextCosignDueDate ?? 0));

const isConfirmingCollect = Vue.ref(false);
const collectProgressPct = Vue.ref(0);
const collectProgressLabel = Vue.ref('');
const collectError = Vue.computed({
  get: () => collect.data.error || earnings.collectionError,
  set: value => (collect.data.error = value),
});
const activeCollectTransactionCount = Vue.ref(0);

const latestMyPendingBitcoinCosignTxInfo = Vue.computed(() => {
  return Array.from(myVault.data.myPendingBitcoinCosignTxInfosByLockId.values()).at(-1);
});

const activeCollectTxInfos = Vue.computed(() => {
  const txInfos: TransactionInfo[] = [...earnings.pendingCollections];
  txInfos.push(
    ...transactionTracker.data.txInfos.filter(
      info =>
        info.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet &&
        info.tx.accountAddress === myVault.walletKeys.defaultArgonAddress &&
        !info.canonicalInclusion &&
        !getTransactionFailureMessage(info),
    ),
  );
  if (collect.data.submission || props.commitmentSubmission) {
    txInfos.push(
      ...transactionTracker.data.txInfos.filter(info => {
        if (info.tx.extrinsicType !== ExtrinsicType.AccountSecurityLinkFeeWallets) return false;
        const metadata = info.tx.metadataJson as FeeWalletLinkMetadata;
        if ((metadata.group ?? info.tx.accountAddress) !== myVault.walletKeys.defaultArgonAddress) return false;
        return (!info.tx.isFinalized || info.hasPendingPostProcessing) && !getTransactionFailureMessage(info);
      }),
    );
  }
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

const activeCollectActionType = Vue.computed<IVaultCollectMetadata['actionType'] | undefined>(() => {
  const pendingCollectTxInfo = myVault.data.pendingCollectTxInfo;
  if (pendingCollectTxInfo && !pendingCollectTxInfo.isPostProcessed) {
    const metadata = pendingCollectTxInfo.tx.metadataJson;
    const vaultMetadata = 'terms' in metadata ? metadata.vault : metadata;
    return vaultMetadata?.actionType;
  }

  const pendingBitcoinCosignTxInfo = latestMyPendingBitcoinCosignTxInfo.value;
  if (pendingBitcoinCosignTxInfo && !pendingBitcoinCosignTxInfo.isPostProcessed) {
    return 'cosignBitcoin';
  }
});

const hasCollectWork = Vue.computed(() => {
  return (
    !!props.commitmentSelection ||
    earnings.hasEarnings ||
    earnings.failedCollections.length > 0 ||
    (collectNotice.value?.collectRevenue ?? 0n) > 0n ||
    (collectNotice.value?.signatureCount ?? 0) > 0 ||
    (collectNotice.value?.councilApprovalCount ?? 0) > 0
  );
});

const isCollectBusy = Vue.computed(() => {
  if (props.commitmentSubmission ?? collect.data.submission) return true;
  if (activeCollectTxInfos.value.length) return true;
  return cooperativeReleases.data.isSigning;
});

const showExpiryWarning = Vue.computed(() => {
  if ((collectNotice.value?.collectRevenue ?? 0n) <= 0n || myVault.data.expiringCollectAmount <= 0n) return false;
  if (!submitted.value) return true;
  if (isCollectBusy.value || collectedAmounts.value?.vaultEarnings) return false;
  return !!collectError.value;
});

const showCollectSection = Vue.computed(() => {
  if (hasCollectWork.value || isCollectBusy.value || collectedAmounts.value) return true;

  if (myVault.data.isRefreshingBitcoinCosigns || cooperativeReleases.data.isRefreshing) return true;

  if (collectError.value || myVault.data.bitcoinCosignRefreshError || cooperativeReleases.data.refreshError) {
    return true;
  }

  return bitcoinSigningRequests.value.length > 0 || !!cooperativeReleases.data.deliveryMessage;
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
  if (props.commitmentSelection) return 'Set Commitment and Collect';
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

function closeOverlay() {
  isOpen.value = false;
  emit('close');
}

async function submitCollect() {
  if (isConfirmingCollect.value || isCollectBusy.value || !hasCollectWork.value || isCommitmentDraftBlocked.value) {
    return;
  }

  try {
    const projection = collectionProjection.value;
    if (!projection) {
      collectError.value = 'Earnings or commitment information is unavailable. Wait for it to load before collecting.';
      return;
    }
    if (projection.hasWithholding) {
      isConfirmingCollect.value = true;
      const accepted = await confirm(
        'With this commitment level, part of your earnings will be permanently forfeited when you collect. You can cancel and adjust your commitment to keep more of your earnings.',
        { title: 'Forfeit part of your earnings?', kind: 'warning', okLabel: 'Collect Anyway', cancelLabel: 'Cancel' },
      );
      if (!accepted || !isOpen.value || isCollectBusy.value) return;
    }

    autoCloseRequested.value = !earnings.isSupported;
    if (!earnings.failedCollections.length || !submitted.value) {
      submitted.value = {
        payments: projection.payments,
        groups: financials.financialPositionAggregate.groups,
        accountSnapshot: financials.accountSnapshot,
        argonotPriceMicrogons: earnings.argonotPriceMicrogons,
        bitcoinPriceMicrogons: earnings.bitcoinPriceMicrogons,
        potential: projection.potential,
      };
    }
    collectionIds.value = [];
    collectError.value = '';
    collectProgressLabel.value = 'Preparing transaction...';

    const selection = props.commitmentSelection;
    if (earnings.failedCollections.length) {
      const transactions = await getCollect().collect(earnings.accounts);
      collectionIds.value.push(...transactions.map(info => info.tx.id));
      const commitment = transactions.find(info => info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCollect);
      if (commitment) emit('commitmentSubmitted', commitment);
    } else if (selection) {
      const txSigner = myVault.walletKeys.getDefaultArgonSigner();
      const { account: _account, ...terms } = selection;
      const info = await collect.collectWithCommitment({ txSigner, ...terms }, () => earnings.accounts);
      collectionIds.value.push(info.tx.id);
      emit('commitmentSubmitted', info);
    } else {
      const transactions = await getCollect().collect(earnings.accounts);
      collectionIds.value.push(...transactions.map(info => info.tx.id));
    }
  } catch (error) {
    collectError.value = error instanceof Error ? error.message : `${error}`;
  } finally {
    isConfirmingCollect.value = false;
    // Transaction progress owns the busy state while post-processing remains active.
    if (!activeCollectTxInfos.value.length) {
      collectProgressPct.value = 0;
      collectProgressLabel.value = '';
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
  if (isCollectBusy.value) return;

  // Wait for refreshed requests before deciding there is nothing left to collect.
  if (myVault.data.isRefreshingBitcoinCosigns || cooperativeReleases.data.isRefreshing) return;

  // Keep the overlay open while revenue, approvals, or signing requests remain.
  if (
    (collectNotice.value?.collectRevenue ?? 0n) !== 0n ||
    (collectNotice.value?.signatureCount ?? 0) !== 0 ||
    (collectNotice.value?.councilApprovalCount ?? 0) !== 0
  ) {
    return;
  }
  if (bitcoinSigningRequests.value.length > 0) return;

  // Keep failures visible so the vault owner can read them.
  if (collectError.value || myVault.data.bitcoinCosignRefreshError || cooperativeReleases.data.refreshError) {
    return;
  }

  // Keep completion and delivery feedback visible instead of auto-closing.
  if (cooperativeReleases.data.deliveryMessage) return;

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
</script>
