<template>
  <OverlayBase
    :isOpen="true"
    :showCloseIcon="true"
    :showGoBack="fromCollect"
    title="Your Network Commitment"
    overflowScroll
    class="w-11/12 max-w-5xl text-slate-700"
    @close="emit('close')"
    @goBack="emit('close')"
  >
    <div class="flex flex-col gap-3 px-6 py-4 text-base">
      <p class="text-slate-600">
        Help grow Argon into a full-fledged global stablecoin. You're committing to reinvest funds up to a chosen
        circulation size (but you can still withdraw funds with a notice). The higher/longer your commitment, the larger
        your potential growth.
        <a :href="`${NetworkConfig.websiteHost}/docs/network-rules/account-commitments`" target="_blank">
          Learn more &raquo;
        </a>
      </p>

      <p v-if="snapshot.pendingChange?.requestedTerms === null" class="text-sm text-slate-600">
        Your commitment is scheduled to end in
        {{ Math.max(0, snapshot.pendingChange.effectiveAtFrame - snapshot.frameId) }} days. Submitting new terms will
        cancel that exit.
      </p>

      <div class="grid gap-5 md:grid-cols-[1fr_auto_1fr] md:items-start">
        <div class="flex flex-col gap-2 font-semibold">
          <div class="flex items-center gap-1">
            <span>Commit to hold until</span>
            <Tooltip :asChild="true" side="top">
              <button type="button" aria-label="About the circulation target" class="inline-flex cursor-help">
                <InformationCircleIcon class="size-4 text-slate-400" />
              </button>
              <template #content>
                Your commitment ends when ARGN circulation reaches this target. All commitments end at 1T circulation.
              </template>
            </Tooltip>
          </div>
          <InputNumber
            v-model="exitBillions"
            :disabled="isBusy"
            aria-label="Circulation release in billions of ARGN"
            :min="minimumExitBillions"
            :max="programExitBillions"
            :allowedValues="exitBillionsChoices"
            :dragBy="1"
            :dragByMin="0.01"
            :maxDecimals="2"
            suffix="B circulation"
            class="w-full font-normal"
          />
          <SliderRoot
            v-model="exitBillionsSlider"
            :disabled="isBusy"
            :min="0"
            :max="exitBillionsChoices.length - 1"
            :step="1"
            class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
          >
            <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
              <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
            </SliderTrack>
            <SliderThumb
              aria-label="Circulation release slider"
              :aria-valuetext="`${exitBillions} billion ARGN circulation`"
              class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
            />
          </SliderRoot>
          <span class="flex justify-between text-xs font-normal text-slate-500">
            <span>{{ minimumExitBillions }}B</span>
            <span>1T</span>
          </span>
        </div>

        <span class="pt-9 text-center text-2xl font-light text-slate-400">OR</span>

        <div class="flex flex-col gap-2 font-semibold">
          <div class="flex items-center gap-1">
            <span>Early release with notice</span>
            <Tooltip :asChild="true" side="top">
              <button type="button" aria-label="About withdrawal notice" class="inline-flex cursor-help">
                <InformationCircleIcon class="size-4 text-slate-400" />
              </button>
              <template #content>
                You can request funds to move before your circulation commitment is met, but you must provide advanced
                notice.
              </template>
            </Tooltip>
          </div>
          <InputNumber
            v-model="noticeDays"
            :disabled="isBusy"
            aria-label="Withdrawal notice in financial days"
            :min="minimumTerms?.noticeFrames ?? 30"
            :max="snapshot.maxNoticeFrames"
            :dragBy="1"
            :dragByMin="1"
            :maxDecimals="0"
            suffix=" days"
            class="w-full font-normal"
          />
          <SliderRoot
            v-model="noticeSlider"
            :disabled="isBusy"
            :min="minimumTerms?.noticeFrames ?? 30"
            :max="snapshot.maxNoticeFrames"
            :step="1"
            class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
          >
            <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
              <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
            </SliderTrack>
            <SliderThumb
              aria-label="Withdrawal notice slider"
              class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
            />
          </SliderRoot>
          <span class="flex justify-between text-xs font-normal text-slate-500">
            <span>{{ minimumTerms?.noticeFrames ?? 30 }}</span>
            <span>{{ snapshot.maxNoticeFrames }}</span>
          </span>
        </div>
      </div>

      <p v-if="previewError" role="alert" class="text-argon-error rounded-md bg-red-50 px-3 py-2 text-sm">
        {{ previewError }}
      </p>

      <section class="grid gap-5 border-b border-slate-200 py-6 text-center sm:grid-cols-2">
        <div>
          <p class="text-sm text-slate-500">Today's Collect</p>
          <p v-if="currentPayout" class="mt-1 text-3xl font-bold text-slate-700">
            <FormattedMoney
              :microgons="totalCollectArgons(currentPayout.amounts)"
              :fixedCurrency="UnitOfMeasurement.ARGN"
              :decimals="6"
              :trimDecimals="true"
            />
          </p>
          <p v-else class="mt-1 text-3xl font-bold text-slate-700">—</p>
          <p v-if="currentPayout?.amounts.miningMicronots" class="text-sm text-slate-600">
            +
            <FormattedMoney
              :micronots="currentPayout.amounts.miningMicronots"
              :fixedCurrency="UnitOfMeasurement.ARGNOT"
              :decimals="6"
              :trimDecimals="true"
            />
            ARGNOT
          </p>
          <p class="mt-1 text-sm text-slate-600">
            <Tooltip v-if="currentShareTimeline.length" :asChild="true">
              <button
                type="button"
                aria-label="Earnings share over time"
                class="inline-flex cursor-help items-center gap-1"
              >
                <FormattedPercent :value="currentEarningsShareParts / 10_000" />
                <template v-if="currentPayout?.rewardShareParts !== undefined">of eligible earnings paid</template>
                <template v-else>commitment earnings share</template>
                <InformationCircleIcon class="size-4" />
              </button>
              <template #content>
                <div class="font-semibold">Your earnings share during notice</div>
                <div v-for="point in currentShareTimeline" :key="point.days" class="mt-2 flex justify-between gap-6">
                  <span v-if="point.days === 0">Today</span>
                  <span v-else>
                    In {{ point.days }} days
                    <template v-if="point === currentShareTimeline.at(-1)">· New terms</template>
                  </span>
                  <strong><FormattedPercent :value="point.rewardShareParts / 10_000" /></strong>
                </div>
                <p class="mt-3">
                  Estimates use today's circulation and eligible earnings. Actual percentages can change with
                  circulation.
                </p>
              </template>
            </Tooltip>
            <template v-else>
              <FormattedPercent :value="currentEarningsShareParts / 10_000" />
              <template v-if="currentPayout?.rewardShareParts !== undefined">of eligible earnings paid</template>
              <template v-else>commitment earnings share</template>
            </template>
          </p>
        </div>
        <div>
          <p class="text-sm text-slate-500">Proposed Collect</p>
          <p v-if="proposedPayout" class="text-argon-700 mt-1 text-3xl font-bold">
            <FormattedMoney
              :microgons="totalCollectArgons(proposedPayout.amounts)"
              :fixedCurrency="UnitOfMeasurement.ARGN"
              :decimals="6"
              :trimDecimals="true"
            />
          </p>
          <p v-else class="text-argon-700 mt-1 text-3xl font-bold">—</p>
          <p v-if="proposedPayout?.amounts.miningMicronots" class="text-sm text-slate-600">
            +
            <FormattedMoney
              :micronots="proposedPayout.amounts.miningMicronots"
              :fixedCurrency="UnitOfMeasurement.ARGNOT"
              :decimals="6"
              :trimDecimals="true"
            />
            ARGNOT
          </p>
          <p v-if="proposedEarningsShareParts !== undefined" class="mt-1 text-sm text-slate-600">
            <Tooltip v-if="proposedShareTimeline.length" :asChild="true">
              <button
                type="button"
                aria-label="Proposed earnings share over time"
                class="inline-flex cursor-help items-center gap-1"
              >
                <FormattedPercent :value="proposedEarningsShareParts / 10_000" />
                <template v-if="proposedPayout?.rewardShareParts !== undefined">of eligible earnings paid</template>
                <template v-else>commitment earnings share</template>
                <InformationCircleIcon class="size-4" />
              </button>
              <template #content>
                <div class="font-semibold">Your earnings share during notice</div>
                <div v-for="point in proposedShareTimeline" :key="point.days" class="mt-2 flex justify-between gap-6">
                  <span v-if="point.days === 0">Today</span>
                  <span v-else>
                    In {{ point.days }} days
                    <template v-if="point === proposedShareTimeline.at(-1)">· New terms</template>
                  </span>
                  <strong><FormattedPercent :value="point.rewardShareParts / 10_000" /></strong>
                </div>
                <p class="mt-3">
                  Estimates use today's circulation and eligible earnings. Actual percentages can change with
                  circulation.
                </p>
              </template>
            </Tooltip>
            <template v-else>
              <FormattedPercent :value="proposedEarningsShareParts / 10_000" />
              <template v-if="proposedPayout?.rewardShareParts !== undefined">of eligible earnings paid</template>
              <template v-else>commitment earnings share</template>
            </template>
          </p>
          <p v-if="preview?.pendingChange" class="mt-1 text-xs text-amber-800">
            <template v-if="proposedShareTimeline.length">
              <FormattedPercent :value="proposedShareTimeline.at(-1)!.rewardShareParts / 10_000" />
              when reduced terms take effect in
            </template>
            <template v-else>Reduced terms take effect in</template>
            {{ Math.max(0, preview.pendingChange.effectiveAtFrame - snapshot.frameId) }} days.
          </p>
        </div>
        <p v-if="currentPayout?.isPartial" class="text-sm text-slate-500 sm:col-span-2">
          Estimates cover settled earnings only. Some rewards are still pending settlement.
        </p>
      </section>

      <div class="flex flex-col gap-4">
        <section class="px-2">
          <div class="flex items-center justify-between gap-3">
            <h3 class="font-semibold">Commitment choices and earnings share</h3>
            <div class="flex flex-wrap justify-end gap-x-3 gap-y-1 text-xs text-slate-500">
              <span v-for="(target, index) in referenceExitTargets" :key="target.toString()">
                <span class="mr-1" :style="{ color: referenceLineColors[index % referenceLineColors.length] }">●</span>
                <button type="button" class="cursor-pointer hover:underline" @click="selectExitTarget(target)">
                  {{ target === snapshot.programExitCirculation ? '1T' : `${formatUnits(target, 15)}B` }} target
                </button>
              </span>
              <span v-if="selectedTerms">
                <span class="text-argon-800 mr-1">●</span>
                <template v-if="selectedTerms.exitCirculation === snapshot.programExitCirculation">1T</template>
                <template v-else>{{ formatUnits(selectedTerms.exitCirculation, 15) }}B</template>
                selected
              </span>
            </div>
          </div>
          <svg
            viewBox="0 0 640 180"
            role="img"
            aria-label="Today's earnings share by notice days for hold-until circulation targets, with the selected terms marked"
            class="mt-2 w-full"
          >
            <line x1="36" y1="148" x2="628" y2="148" stroke="#cbd5e1" />
            <line x1="36" y1="16" x2="36" y2="148" stroke="#cbd5e1" />
            <line x1="36" y1="115" x2="628" y2="115" stroke="#e2e8f0" />
            <line x1="36" y1="82" x2="628" y2="82" stroke="#e2e8f0" />
            <line x1="36" y1="49" x2="628" y2="49" stroke="#e2e8f0" />
            <g
              v-for="(target, index) in referenceExitTargets"
              :key="target.toString()"
              class="cursor-pointer hover:opacity-75"
              @click="selectExitTarget(target)"
            >
              <path
                :d="chartPath(target)"
                fill="none"
                :stroke="referenceLineColors[index % referenceLineColors.length]"
                stroke-width="2"
              />
              <path :d="chartPath(target)" fill="none" stroke="transparent" stroke-width="14" />
            </g>
            <path
              v-if="selectedTerms"
              :d="chartPath(selectedTerms.exitCirculation)"
              fill="none"
              stroke="var(--color-argon-800)"
              stroke-width="3"
            />
            <circle
              v-if="selectedChartPoint"
              :cx="selectedChartPoint.x"
              :cy="selectedChartPoint.y"
              r="5"
              fill="var(--color-argon-800)"
            />
            <circle
              v-if="selectedChartPoint"
              :cx="selectedChartPoint.x"
              :cy="selectedChartPoint.y"
              r="14"
              fill="transparent"
              class="cursor-ew-resize touch-none"
              aria-hidden="true"
              @pointerdown="startChartPointDrag"
              @pointermove="moveChartPoint"
              @pointerup="stopChartPointDrag"
              @pointercancel="stopChartPointDrag"
            />
            <text x="36" y="171" class="fill-slate-500 text-xs">{{ minimumTerms?.noticeFrames ?? 30 }} days</text>
            <text x="314" y="171" class="fill-slate-500 text-xs">
              {{ Math.round(((minimumTerms?.noticeFrames ?? 30) + snapshot.maxNoticeFrames) / 2) }} days
            </text>
            <text x="575" y="171" class="fill-slate-500 text-xs">{{ snapshot.maxNoticeFrames }} days</text>
            <text x="2" y="25" class="fill-slate-500 text-xs">100%</text>
            <text x="8" y="53" class="fill-slate-500 text-xs">75%</text>
            <text x="8" y="86" class="fill-slate-500 text-xs">50%</text>
            <text x="8" y="119" class="fill-slate-500 text-xs">25%</text>
          </svg>
          <p class="text-xs text-slate-500">
            Each curve shows a hold-until circulation target. Drag the dot along its curve to change notice days; it
            marks your selected combination at today's frame-opening circulation.
          </p>
          <p v-if="preview?.pendingChange" class="text-xs text-slate-500">
            The dot shows the requested terms. Proposed Collect shows today's payout; your earnings share changes as the
            notice counts down.
          </p>
        </section>

        <section v-if="!snapshot.hasEnrolled" class="border-t border-slate-200 pt-4">
          <h3 class="font-semibold">Exclude starting capital</h3>
          <p class="mt-1 text-sm text-slate-600">
            Keep these tokens ready to send when you first enroll. Add them to your commitment when you want to invest
            them.
          </p>
          <div class="mt-3 grid gap-3 sm:grid-cols-2">
            <div class="flex flex-col gap-1 text-sm font-semibold">
              <label for="commitment-set-aside-argn">ARGN to keep available</label>
              <span class="focus-within:outline-argon-button flex items-center rounded-md border border-slate-700/50 bg-white font-mono text-sm font-normal focus-within:outline-2 focus-within:-outline-offset-2">
                <input
                  id="commitment-set-aside-argn"
                  v-model="withdrawableArgonsInput"
                  type="text"
                  inputmode="decimal"
                  :disabled="isBusy || freeBalance.availableMicrogons === 0n"
                  class="w-full rounded-md bg-transparent px-2 py-1 outline-none disabled:bg-slate-100"
                />
                <span class="pr-2 text-slate-500">ARGN</span>
              </span>
              <SliderRoot
                v-model="argonSetAsideSlider"
                :min="0"
                :max="10000"
                :step="1"
                :disabled="isBusy || freeBalance.availableMicrogons === 0n"
                class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
              >
                <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
                  <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
                </SliderTrack>
                <SliderThumb
                  aria-label="ARGN to keep available slider"
                  class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
                />
              </SliderRoot>
              <span class="flex justify-between text-xs font-normal text-slate-500">
                <span>0</span>
                <span>
                  <FormattedMoney
                    symbol=""
                    :microgons="freeBalance.availableMicrogons"
                    :fixedCurrency="UnitOfMeasurement.ARGN"
                    :decimals="6"
                    :trimDecimals="true"
                  />
                  ARGN free
                </span>
              </span>
            </div>
            <div class="flex flex-col gap-1 text-sm font-semibold">
              <label for="commitment-set-aside-argnot">ARGNOT to keep available</label>
              <span class="focus-within:outline-argon-button flex items-center rounded-md border border-slate-700/50 bg-white font-mono text-sm font-normal focus-within:outline-2 focus-within:-outline-offset-2">
                <input
                  id="commitment-set-aside-argnot"
                  v-model="withdrawableArgonotsInput"
                  type="text"
                  inputmode="decimal"
                  :disabled="isBusy || freeBalance.availableMicronots === 0n"
                  class="w-full rounded-md bg-transparent px-2 py-1 outline-none disabled:bg-slate-100"
                />
                <span class="pr-2 text-slate-500">ARGNOT</span>
              </span>
              <SliderRoot
                v-model="argonotSetAsideSlider"
                :min="0"
                :max="10000"
                :step="1"
                :disabled="isBusy || freeBalance.availableMicronots === 0n"
                class="relative mt-1 flex h-5 w-full touch-none items-center select-none"
              >
                <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
                  <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
                </SliderTrack>
                <SliderThumb
                  aria-label="ARGNOT to keep available slider"
                  class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
                />
              </SliderRoot>
              <span class="flex justify-between text-xs font-normal text-slate-500">
                <span>0</span>
                <span>
                  <FormattedMoney
                    :micronots="freeBalance.availableMicronots"
                    :fixedCurrency="UnitOfMeasurement.ARGNOT"
                    :decimals="6"
                    :trimDecimals="true"
                  />
                  ARGNOT free
                </span>
              </span>
            </div>
          </div>
        </section>
      </div>

      <p v-if="submissionError || transactionError" role="alert" class="text-argon-error">
        {{ submissionError || transactionError }}
      </p>

      <div class="sticky bottom-0 z-10 -mx-6 flex items-center justify-end gap-3 border-t border-slate-200 bg-white px-6 py-3">
        <button
          type="button"
          class="cursor-pointer rounded-md border border-slate-400 px-6 py-2 hover:bg-slate-50"
          @click="emit('close')"
        >
          Close
        </button>
        <div v-if="isBusy" class="grow">
          <ProgressBar :progress="progressPct" :showLabel="false" class="h-4" />
          <p class="mt-2 text-slate-500">{{ progressLabel || 'Preparing transaction...' }}</p>
        </div>
        <button
          v-else
          type="button"
          :disabled="!preview || !!setAsideError"
          class="bg-argon-600 cursor-pointer rounded-md px-6 py-2 font-semibold text-white hover:brightness-95 disabled:cursor-default disabled:opacity-40"
          @click="submitSelection"
        >
          {{ fromCollect ? 'Continue to Collect' : 'Submit Commitment' }}
        </button>
      </div>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedPercent from '../components/FormattedPercent.vue';
import FormattedMoney from '../components/FormattedMoney.vue';
import { NetworkConfig, UnitOfMeasurement } from '@argonprotocol/apps-core';
import { InformationCircleIcon } from '@heroicons/vue/24/outline';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui';
import * as Vue from 'vue';
import { formatUnits, parseUnits } from 'viem';
import {
  accountCommitmentRewardShareAtFrame,
  commitmentRewardShareParts,
  previewAccountCommitmentChange,
  totalCollectArgons,
  type AccountCommitmentReady,
  type CommitmentTerms,
} from '@argonprotocol/apps-core';
import type { IArgonAccountBalance } from '../lib/WalletsForArgon.ts';

import InputNumber from '../components/InputNumber.vue';
import Tooltip from '../components/Tooltip.vue';
import OverlayBase from './OverlayBase.vue';
import ProgressBar from '../components/ProgressBar.vue';
import { useEarnings } from '../stores/earnings.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import { getTransactionFailureMessage } from '../lib/TransactionInfo.ts';
import { trackTransactionProgress } from '../lib/TransactionProgress.ts';
import { projectCollectionPayout } from '../lib/financials/CollectionEarnings.ts';

const props = withDefaults(
  defineProps<{
    snapshot: AccountCommitmentReady;
    freeBalance: Pick<IArgonAccountBalance, 'availableMicrogons' | 'availableMicronots'>;
    initialSelection?: { terms: CommitmentTerms; withdrawableArgons: bigint; withdrawableArgonots: bigint };
    fromCollect?: boolean;
    submission?: Promise<unknown>;
    submissionError?: string;
  }>(),
  { fromCollect: true },
);
const emit = defineEmits<{
  close: [];
  continueToCollect: [selection: { terms: CommitmentTerms; withdrawableArgons: bigint; withdrawableArgonots: bigint }];
  submit: [selection: { terms: CommitmentTerms; withdrawableArgons: bigint; withdrawableArgonots: bigint }];
}>();

const earnings = useEarnings();
const tracker = getTransactionTracker();

const progressPct = Vue.ref(0);
const progressLabel = Vue.ref('');
const progressError = Vue.ref('');
const isTransactionPending = Vue.ref(false);

const latestAttempt = Vue.computed(
  () =>
    tracker.data.txInfos
      .filter(
        info =>
          info.tx.accountAddress === props.snapshot.account &&
          (info.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet ||
            info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCollect),
      )
      .toSorted((left, right) => right.tx.id - left.tx.id)[0],
);
const transactionError = Vue.computed(() => {
  const info = latestAttempt.value;
  if (info) return getTransactionFailureMessage(info) || info.postProcessingError?.message || progressError.value;
  return progressError.value;
});
const activeTransactions = Vue.computed(() =>
  tracker.data.txInfos.filter(info => {
    if (info.tx.accountAddress !== props.snapshot.account || getTransactionFailureMessage(info)) return false;
    if (
      info !== latestAttempt.value &&
      !(props.submission && info.tx.extrinsicType === ExtrinsicType.AccountSecurityLinkFeeWallets)
    )
      return false;
    return !info.tx.isFinalized || info.hasPendingPostProcessing;
  }),
);
const isBusy = Vue.computed(() => !!props.submission || isTransactionPending.value);

Vue.watch(
  activeTransactions,
  (txInfos, _previous, onCleanup) => {
    trackTransactionProgress({
      txInfos,
      isSubmitting: isTransactionPending,
      progressPct,
      progressLabel,
      error: progressError,
      onCleanup,
    });
  },
  { immediate: true },
);
const referenceLineColors = ['var(--color-argon-300)', 'var(--color-argon-400)', 'var(--color-argon-500)'];
const minimumTerms = Vue.computed<CommitmentTerms | null>(() => {
  const supply = props.snapshot.circulationAtFrameStart ?? 0n;
  if (supply >= props.snapshot.programExitCirculation || props.snapshot.maxNoticeFrames < 30) return null;

  const fivePercentOfSupply = (supply + 19n) / 20n;
  const minimumIncrease = 5_000_000n * 1_000_000n;
  const increase = fivePercentOfSupply > minimumIncrease ? fivePercentOfSupply : minimumIncrease;
  const minimumSupply = supply + increase;

  let milestone = 10_000_000n * 1_000_000n;
  while (milestone * 10n <= minimumSupply) milestone *= 10n;

  let exitCirculation = milestone;
  if (exitCirculation < minimumSupply) exitCirculation = milestone * 2n;
  if (exitCirculation < minimumSupply) exitCirculation = milestone * 5n;
  if (exitCirculation < minimumSupply) exitCirculation = milestone * 10n;
  if (exitCirculation > props.snapshot.programExitCirculation) exitCirculation = props.snapshot.programExitCirculation;

  return { noticeFrames: 30, exitCirculation };
});

const noticeDays = Vue.ref(
  props.initialSelection?.terms.noticeFrames ??
    props.snapshot.pendingChange?.requestedTerms?.noticeFrames ??
    props.snapshot.currentTerms?.noticeFrames ??
    props.snapshot.maxNoticeFrames,
);
const exitBillions = Vue.ref(
  Number(
    formatUnits(
      props.initialSelection?.terms.exitCirculation ??
        props.snapshot.pendingChange?.requestedTerms?.exitCirculation ??
        props.snapshot.currentTerms?.exitCirculation ??
        props.snapshot.programExitCirculation,
      15,
    ),
  ),
);

const withdrawableArgonsInput = Vue.ref(formatUnits(props.initialSelection?.withdrawableArgons ?? 0n, 6));
const withdrawableArgonotsInput = Vue.ref(formatUnits(props.initialSelection?.withdrawableArgonots ?? 0n, 6));
const withdrawableArgons = Vue.computed(() =>
  props.snapshot.hasEnrolled ? 0n : parseTokenAmount(withdrawableArgonsInput.value),
);
const withdrawableArgonots = Vue.computed(() =>
  props.snapshot.hasEnrolled ? 0n : parseTokenAmount(withdrawableArgonotsInput.value),
);

const noticeSlider = Vue.computed({
  get: () => [noticeDays.value],
  set: ([value = 30]: number[]) => {
    noticeDays.value = value;
  },
});

const argonSetAsideSlider = Vue.computed({
  get: () => {
    if (props.freeBalance.availableMicrogons === 0n) return [0];

    const value = Number(((withdrawableArgons.value ?? 0n) * 10_000n) / props.freeBalance.availableMicrogons);
    return [Math.min(10_000, value)];
  },
  set: ([value = 0]: number[]) => {
    withdrawableArgonsInput.value = formatUnits((props.freeBalance.availableMicrogons * BigInt(value)) / 10_000n, 6);
  },
});
const argonotSetAsideSlider = Vue.computed({
  get: () => {
    if (props.freeBalance.availableMicronots === 0n) return [0];

    const value = Number(((withdrawableArgonots.value ?? 0n) * 10_000n) / props.freeBalance.availableMicronots);
    return [Math.min(10_000, value)];
  },
  set: ([value = 0]: number[]) => {
    withdrawableArgonotsInput.value = formatUnits((props.freeBalance.availableMicronots * BigInt(value)) / 10_000n, 6);
  },
});

const minimumExitBillions = Vue.computed(() => Number(formatUnits(minimumTerms.value?.exitCirculation ?? 0n, 15)));
const programExitBillions = Vue.computed(() => Number(formatUnits(props.snapshot.programExitCirculation, 15)));
const exitBillionsChoices = Vue.computed(() => {
  const minimum = minimumTerms.value?.exitCirculation;
  if (minimum === undefined) return [programExitBillions.value];

  const choices: bigint[] = [];
  for (let magnitude = 10_000_000n * 1_000_000n; magnitude < props.snapshot.programExitCirculation; magnitude *= 10n) {
    for (const multiplier of [1n, 2n, 5n]) {
      const circulation = magnitude * multiplier;
      if (circulation >= minimum && circulation < props.snapshot.programExitCirculation) choices.push(circulation);
    }
  }
  choices.push(props.snapshot.programExitCirculation);

  return choices.map(circulation => Number(formatUnits(circulation, 15)));
});
const exitBillionsSlider = Vue.computed({
  get: () => [exitBillionsChoices.value.findIndex(circulation => circulation >= exitBillions.value)],
  set: ([index = 0]: number[]) => {
    exitBillions.value = exitBillionsChoices.value[index];
  },
});

const previewState = Vue.computed(() => {
  try {
    const terms = { noticeFrames: noticeDays.value, exitCirculation: parseUnits(exitBillions.value.toFixed(2), 15) };

    if (!minimumTerms.value) throw new Error('The commitment program has ended.');
    if (terms.noticeFrames < minimumTerms.value.noticeFrames)
      throw new Error('Choose at least 30 days of withdrawal notice.');
    if (terms.exitCirculation < minimumTerms.value.exitCirculation)
      throw new Error('Choose a circulation target above the current minimum.');

    return { terms, preview: previewAccountCommitmentChange(props.snapshot, terms) };
  } catch (error) {
    return { error: (error as Error).message };
  }
});
const preview = Vue.computed(() => previewState.value.preview);
const setAsideError = Vue.computed(() => {
  if (withdrawableArgons.value === undefined || withdrawableArgonots.value === undefined)
    return 'Enter an amount with up to six decimal places.';
  if (withdrawableArgons.value > props.freeBalance.availableMicrogons)
    return 'ARGN set aside exceeds this account’s free balance.';
  if (withdrawableArgonots.value > props.freeBalance.availableMicronots)
    return 'ARGNOT set aside exceeds this account’s free balance.';
  return '';
});
const previewError = Vue.computed(() => previewState.value.error ?? setAsideError.value);

const payoutInputs = Vue.computed(() => {
  const commitments = new Map(earnings.commitmentSnapshots);
  commitments.set(props.snapshot.account, props.snapshot);
  return {
    payments: earnings.accounts.map(account => ({
      account: account.address,
      amounts: account.earnings!.available,
      blockTime: earnings.observation?.observedAt ?? new Date(0),
    })),
    accountEarnings: earnings.accounts.map(account => account.earnings!),
    commitments,
    argonotPriceMicrogons: earnings.argonotPriceMicrogons,
  };
});

const currentPayout = Vue.computed(() => projectCollectionPayout(payoutInputs.value));
const proposedPayout = Vue.computed(() => {
  const terms = previewState.value.terms;
  if (!terms) return;
  return projectCollectionPayout({ ...payoutInputs.value, selection: { account: props.snapshot.account, terms } });
});
const currentEarningsShareParts = Vue.computed(
  () => currentPayout.value?.rewardShareParts ?? props.snapshot.rewardShareParts,
);
const proposedEarningsShareParts = Vue.computed(
  () => proposedPayout.value?.rewardShareParts ?? preview.value?.effectiveRewardShareParts,
);
const currentShareTimeline = Vue.computed(() => collectShareTimeline(props.snapshot.pendingChange));
const proposedShareTimeline = Vue.computed(() =>
  collectShareTimeline(preview.value?.pendingChange, previewState.value.terms),
);

const selectedTerms = Vue.computed(() => (preview.value ? previewState.value.terms : undefined));
const referenceExitTargets = Vue.computed(() => {
  const minimum = minimumTerms.value?.exitCirculation;
  if (minimum === undefined) return [];

  return [
    ...new Set([
      minimum,
      props.snapshot.programExitCirculation / 10n,
      props.snapshot.programExitCirculation,
      props.snapshot.currentTerms?.exitCirculation,
    ]),
  ]
    .filter(
      (target): target is bigint =>
        target !== undefined && target >= minimum && target !== selectedTerms.value?.exitCirculation,
    )
    .sort((left, right) => (left < right ? -1 : 1));
});
const selectedChartPoint = Vue.computed(() => {
  const terms = selectedTerms.value;
  if (!terms || !minimumTerms.value) return null;

  const noticeRange = Math.max(1, props.snapshot.maxNoticeFrames - minimumTerms.value.noticeFrames);
  const share = commitmentRewardShareParts({
    terms,
    circulationAtFrameStart: props.snapshot.circulationAtFrameStart,
    maxNoticeFrames: props.snapshot.maxNoticeFrames,
    programExitCirculation: props.snapshot.programExitCirculation,
    baseRewardShareParts: props.snapshot.baseRewardShareParts,
  });
  return {
    x: 36 + (592 * (terms.noticeFrames - minimumTerms.value.noticeFrames)) / noticeRange,
    y: 148 - (132 * share) / 1_000_000,
  };
});

function collectShareTimeline(pending: AccountCommitmentReady['pendingChange'], terms?: CommitmentTerms) {
  if (!pending) return [];

  const remainingDays = Math.max(0, pending.effectiveAtFrame - props.snapshot.frameId);
  const days = [...new Set([0, Math.floor(remainingDays / 2), Math.max(0, remainingDays - 1), remainingDays])];
  const points: { days: number; rewardShareParts: number }[] = [];
  const selection = terms ? { account: props.snapshot.defaultAccount, terms } : undefined;
  let commitment = props.snapshot;
  if (terms) {
    const change = previewAccountCommitmentChange(props.snapshot, terms);
    commitment = { ...commitment, currentTerms: change.effectiveTerms, pendingChange: change.pendingChange };
  }

  for (const daysFromNow of days) {
    const payout = projectCollectionPayout({ ...payoutInputs.value, selection, framesFromNow: daysFromNow });
    const rewardShareParts =
      payout?.rewardShareParts ?? accountCommitmentRewardShareAtFrame(commitment, commitment.frameId + daysFromNow);
    points.push({ days: daysFromNow, rewardShareParts });
  }

  return points;
}

function parseTokenAmount(value: string): bigint | undefined {
  if (!/^\d+(?:\.\d{0,6})?$/.test(value)) return undefined;
  return parseUnits(value, 6);
}

function selectExitTarget(target: bigint): void {
  if (isBusy.value) return;

  const requested = Number(formatUnits(target, 15));
  exitBillions.value =
    exitBillionsChoices.value.find(circulation => circulation >= requested) ?? programExitBillions.value;
}

function startChartPointDrag(event: PointerEvent): void {
  if (isBusy.value) return;
  (event.currentTarget as SVGCircleElement).setPointerCapture(event.pointerId);
}

function moveChartPoint(event: PointerEvent): void {
  if (isBusy.value) return;
  const handle = event.currentTarget as SVGCircleElement;
  if (!handle.hasPointerCapture(event.pointerId)) return;

  const chart = handle.ownerSVGElement?.getBoundingClientRect();
  if (!chart) return;

  const x = ((event.clientX - chart.left) * 640) / chart.width;
  const fraction = Math.max(0, Math.min(1, (x - 36) / 592));
  const minimumNotice = minimumTerms.value?.noticeFrames ?? 30;
  noticeDays.value = minimumNotice + Math.round(fraction * (props.snapshot.maxNoticeFrames - minimumNotice));
}

function stopChartPointDrag(event: PointerEvent): void {
  const handle = event.currentTarget as SVGCircleElement;
  if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
}

function chartPath(exitCirculation: bigint): string {
  const points: string[] = [];
  const minimumNotice = minimumTerms.value?.noticeFrames ?? 30;
  const noticeRange = props.snapshot.maxNoticeFrames - minimumNotice;

  for (let index = 0; index <= 24; index += 1) {
    const noticeFrames = minimumNotice + Math.round((noticeRange * index) / 24);
    const share = commitmentRewardShareParts({
      terms: { noticeFrames, exitCirculation },
      circulationAtFrameStart: props.snapshot.circulationAtFrameStart,
      maxNoticeFrames: props.snapshot.maxNoticeFrames,
      programExitCirculation: props.snapshot.programExitCirculation,
      baseRewardShareParts: props.snapshot.baseRewardShareParts,
    });
    points.push(`${index === 0 ? 'M' : 'L'} ${36 + (592 * index) / 24} ${148 - (132 * share) / 1_000_000}`);
  }
  return points.join(' ');
}

function submitSelection(): void {
  const terms = previewState.value.terms;
  const argons = withdrawableArgons.value;
  const argonots = withdrawableArgonots.value;
  if (isBusy.value || !terms || argons === undefined || argonots === undefined || setAsideError.value) return;

  const selection = { terms, withdrawableArgons: argons, withdrawableArgonots: argonots };
  if (props.fromCollect) emit('continueToCollect', selection);
  else emit('submit', selection);
}
</script>
