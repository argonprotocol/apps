<template>
  <OverlayBase
    :isOpen="true"
    :showCloseIcon="true"
    :showGoBack="fromCollect"
    title="Your Network Commitment"
    overflowScroll
    class="w-11/12 max-w-3xl text-slate-700"
    @close="emit('close')"
    @goBack="emit('close')"
  >
    <div class="flex flex-col gap-4 px-6 py-4 text-base">
      <p class="text-slate-600">
        Choose your terms to see how much of your eligible earnings you can collect.
        <a :href="`${NetworkConfig.websiteHost}/docs/network-rules/account-commitments`" target="_blank">
          Learn more &raquo;
        </a>
      </p>

      <p v-if="snapshot.pendingChange?.requestedTerms === null" class="text-sm text-slate-600">
        Your commitment is scheduled to end in
        {{ Math.max(0, snapshot.pendingChange.effectiveAtFrame - snapshot.frameId) }} days. Submitting new terms will
        cancel that exit.
      </p>

      <div class="flex flex-col gap-4 rounded-lg border border-slate-200 p-4">
        <div class="flex flex-col gap-2">
          <div class="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <span id="commitment-circulation-label" class="font-semibold">
                Hold until network circulation reaches
              </span>
              <p class="mt-1 text-sm text-slate-500">Total ARGN circulating across the network.</p>
            </div>
            <InputNumber
              v-model="exitBillions"
              :disabled="isBusy"
              aria-labelledby="commitment-circulation-label"
              :min="minimumExitBillions"
              :max="programExitBillions"
              :allowedValues="exitBillionsChoices"
              :dragBy="1"
              :dragByMin="1"
              :maxDecimals="0"
              :formatValue="value => (value === 1_000 ? '1T' : `${value}B`)"
              :parseValue="parseExitBillionsInput"
              suffix=" ARGN"
              class="w-full font-normal sm:w-48"
            />
          </div>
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
              :aria-valuetext="
                exitBillions === 1_000 ? '1 trillion ARGN circulation' : `${exitBillions} billion ARGN circulation`
              "
              class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"
            />
          </SliderRoot>
          <span class="flex justify-between text-xs text-slate-500">
            <span>{{ minimumExitBillions === 1_000 ? '1T' : `${minimumExitBillions}B` }}</span>
            <span>1T</span>
          </span>
        </div>

        <div class="flex flex-col gap-2 border-t border-slate-200 pt-4">
          <div class="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <span id="commitment-notice-label" class="font-semibold">Or to withdraw earlier, give</span>
              <p class="mt-1 text-sm text-slate-500">The notice period starts when you request a withdrawal.</p>
            </div>
            <InputNumber
              v-model="noticeDays"
              :disabled="isBusy"
              aria-labelledby="commitment-notice-label"
              :min="minimumTerms?.noticeFrames ?? 30"
              :max="snapshot.maxNoticeFrames"
              :dragBy="1"
              :dragByMin="1"
              :maxDecimals="0"
              suffix=" days' notice"
              class="w-full font-normal sm:w-48"
            />
          </div>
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
          <span class="flex justify-between text-xs text-slate-500">
            <span>{{ minimumTerms?.noticeFrames ?? 30 }} days</span>
            <span>{{ snapshot.maxNoticeFrames }} days</span>
          </span>
        </div>
      </div>

      <p v-if="previewError" role="alert" class="text-argon-error rounded-md bg-red-50 px-3 py-2 text-sm">
        {{ previewError }}
      </p>

      <div class="flex flex-col gap-4">
        <section class="rounded-lg border border-slate-200">
          <button
            type="button"
            :aria-expanded="showChart"
            aria-controls="commitment-comparison"
            class="flex w-full cursor-pointer items-center gap-3 rounded-lg px-4 py-3 text-left font-semibold hover:bg-slate-50"
            @click="showChart = !showChart"
          >
            <ChartBarIcon class="text-argon-600 size-5 shrink-0" />
            <span>Compare commitment options</span>
            <ChevronRightIcon
              class="ml-auto size-4 shrink-0 transition-transform"
              :class="{ 'rotate-90': showChart }"
            />
          </button>
          <div v-if="showChart" id="commitment-comparison" ref="chartContainer" class="border-t border-slate-200 p-4">
            <div class="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm">
              <span>Eligible earnings</span>
              <span v-if="selectedTerms && selectedChartPoint" class="text-slate-500">
                {{
                  selectedTerms.exitCirculation === snapshot.programExitCirculation
                    ? '1T'
                    : `${formatUnits(selectedTerms.exitCirculation, 15)}B`
                }}
                target &middot; {{ selectedTerms.noticeFrames }} days &middot;
                <FormattedPercent :value="selectedChartPoint.rewardShareParts / 10_000" />
              </span>
            </div>
            <svg
              :viewBox="`0 0 ${chartLayout.width} ${chartLayout.height}`"
              role="img"
              aria-label="Eligible earnings from 0% to 100% by notice days, for the selected circulation target"
              class="h-48 w-full select-none"
              @pointerdown.prevent="startChartPointDrag"
              @pointermove="moveChartPoint"
              @pointerup="stopChartPointDrag"
              @pointercancel="stopChartPointDrag"
              @lostpointercapture="stopChartPointDrag"
            >
              <g v-for="percent in [0, 25, 50, 75, 100]" :key="percent" aria-hidden="true">
                <line
                  :x1="chartLayout.left"
                  :x2="chartLayout.right"
                  :y1="chartLayout.bottom - ((chartLayout.bottom - chartLayout.top) * percent) / 100"
                  :y2="chartLayout.bottom - ((chartLayout.bottom - chartLayout.top) * percent) / 100"
                  class="stroke-slate-200"
                />
                <text
                  :x="chartLayout.left - 6"
                  :y="chartLayout.bottom - ((chartLayout.bottom - chartLayout.top) * percent) / 100 + 4"
                  text-anchor="end"
                  class="fill-slate-500 text-xs"
                >
                  {{ percent }}%
                </text>
              </g>
              <path
                v-if="selectedTerms"
                :d="chartPath(minimumTerms?.noticeFrames ?? 30, selectedTerms.noticeFrames)"
                fill="none"
                stroke="var(--color-argon-700)"
                stroke-width="3"
                stroke-linecap="round"
                class="pointer-events-none"
              />
              <path
                v-if="selectedTerms"
                :d="chartPath(selectedTerms.noticeFrames, snapshot.maxNoticeFrames)"
                fill="none"
                stroke="var(--color-argon-700)"
                stroke-width="3"
                stroke-dasharray="1 7"
                stroke-linecap="round"
                class="pointer-events-none"
              />
              <path
                v-if="selectedTerms"
                :d="chartPath(minimumTerms?.noticeFrames ?? 30, snapshot.maxNoticeFrames)"
                fill="none"
                stroke="transparent"
                stroke-width="28"
                data-commitment-curve
                class="cursor-grab touch-none"
              />
              <circle
                v-if="selectedChartPoint"
                :cx="selectedChartPoint.x"
                :cy="selectedChartPoint.y"
                r="5"
                fill="var(--color-argon-700)"
                class="pointer-events-none"
              />
              <circle
                v-if="selectedChartPoint"
                :cx="selectedChartPoint.x"
                :cy="selectedChartPoint.y"
                r="22"
                fill="transparent"
                data-commitment-nib
                class="cursor-grab touch-none"
                aria-hidden="true"
              />
              <text :x="chartLayout.left" :y="chartLayout.height - 7" class="fill-slate-500 text-xs">
                {{ minimumTerms?.noticeFrames ?? 30 }} days
              </text>
              <text
                v-if="chartLayout.width >= 360"
                :x="(chartLayout.left + chartLayout.right) / 2"
                :y="chartLayout.height - 7"
                text-anchor="middle"
                class="fill-slate-500 text-xs"
              >
                {{ Math.round(((minimumTerms?.noticeFrames ?? 30) + snapshot.maxNoticeFrames) / 2) }} days
              </text>
              <text :x="chartLayout.right" :y="chartLayout.height - 7" text-anchor="end" class="fill-slate-500 text-xs">
                {{ snapshot.maxNoticeFrames }} days
              </text>
            </svg>
            <p class="mt-2 text-xs text-slate-500">
              Drag sideways for notice days, vertically for the circulation target. Each setting remains independent.
              Estimates use today's circulation.
            </p>
            <p v-if="preview?.pendingChange" class="mt-1 text-xs text-slate-500">
              The nib shows requested terms. Today's collection uses the effective commitment while the reduction serves
              notice.
            </p>
          </div>
        </section>

        <section class="bg-argon-50 rounded-lg px-4 py-4">
          <h3 class="font-semibold">Your Release Terms</h3>
          <p v-if="selectedTerms" class="mt-1 text-sm">
            When network circulation reaches
            {{
              selectedTerms.exitCirculation === snapshot.programExitCirculation
                ? '1T'
                : `${formatUnits(selectedTerms.exitCirculation, 15)}B`
            }}
            ARGN. To withdraw sooner, give {{ selectedTerms.noticeFrames }} days' notice.
          </p>
          <p v-if="preview?.pendingChange" class="mt-2 text-sm text-amber-800">
            Reduced terms take effect in
            {{ Math.max(0, preview.pendingChange.effectiveAtFrame - snapshot.frameId) }} days. Today's collection uses
            the effective commitment.
            <template v-if="proposedShareTimeline.length">
              Your estimated earnings share then is
              <FormattedPercent :value="proposedShareTimeline.at(-1)!.rewardShareParts / 10_000" />
            </template>
          </p>
          <dl class="mt-4">
            <div class="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-6">
              <dt class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm font-semibold sm:w-40 sm:shrink-0 sm:pt-2">
                <span>Collect today</span>
                <button
                  type="button"
                  :aria-expanded="showDetails"
                  aria-controls="commitment-details"
                  class="text-argon-700 cursor-pointer text-xs font-normal underline underline-offset-2"
                  @click="showDetails = !showDetails"
                >
                  {{ showDetails ? 'Hide details' : 'View details' }}
                </button>
              </dt>
              <dd aria-live="polite" aria-atomic="true">
                <p v-if="proposedPayout" class="text-argon-700 text-3xl font-bold">
                  <FormattedMoney
                    :microgons="totalCollectArgons(proposedPayout.amounts)"
                    :fixedCurrency="UnitOfMeasurement.ARGN"
                    :decimals="6"
                    :trimDecimals="true"
                  />
                </p>
                <p v-else class="text-argon-700 text-3xl font-bold">—</p>
                <p v-if="proposedPayout?.amounts.miningMicronots" class="mt-1 text-sm">
                  +
                  <FormattedMoney
                    :micronots="proposedPayout.amounts.miningMicronots"
                    :fixedCurrency="UnitOfMeasurement.ARGNOT"
                    :decimals="6"
                    :trimDecimals="true"
                  />
                  ARGNOT
                </p>
                <p v-if="proposedEarningsShareParts !== undefined" class="mt-1 text-sm">
                  <FormattedPercent :value="proposedEarningsShareParts / 10_000" />
                  <template v-if="proposedPayout?.rewardShareParts !== undefined">&nbsp;of eligible earnings</template>
                  <template v-else>&nbsp;commitment earnings share</template>
                </p>
              </dd>
            </div>
          </dl>
          <p v-if="currentPayout?.isPartial" class="mt-3 text-sm text-slate-600">
            Estimates cover settled earnings only. Some rewards are still pending settlement.
          </p>
          <div v-if="showDetails" id="commitment-details" class="border-argon-200 mt-4 border-t pt-4">
            <section class="grid gap-4 text-center sm:grid-cols-2">
              <div>
                <p class="text-sm text-slate-500">Current commitment</p>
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
                      <template v-if="currentPayout?.rewardShareParts !== undefined">
                        &nbsp;of eligible earnings
                      </template>
                      <template v-else>&nbsp;commitment earnings share</template>
                      <InformationCircleIcon class="size-4" />
                    </button>
                    <template #content>
                      <div class="font-semibold">Your earnings share during notice</div>
                      <div
                        v-for="point in currentShareTimeline"
                        :key="point.days"
                        class="mt-2 flex justify-between gap-6"
                      >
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
                    <template v-if="currentPayout?.rewardShareParts !== undefined">&nbsp;of eligible earnings</template>
                    <template v-else>&nbsp;commitment earnings share</template>
                  </template>
                </p>
              </div>
              <div>
                <p class="text-sm text-slate-500">Selected commitment</p>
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
                      <template v-if="proposedPayout?.rewardShareParts !== undefined">
                        &nbsp;of eligible earnings
                      </template>
                      <template v-else>&nbsp;commitment earnings share</template>
                      <InformationCircleIcon class="size-4" />
                    </button>
                    <template #content>
                      <div class="font-semibold">Your earnings share during notice</div>
                      <div
                        v-for="point in proposedShareTimeline"
                        :key="point.days"
                        class="mt-2 flex justify-between gap-6"
                      >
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
                    <template v-if="proposedPayout?.rewardShareParts !== undefined">
                      &nbsp;of eligible earnings
                    </template>
                    <template v-else>&nbsp;commitment earnings share</template>
                  </template>
                </p>
              </div>
            </section>
          </div>
        </section>

        <!--        <section v-if="!snapshot.hasEnrolled" class="border-t border-slate-200 pt-4">-->
        <!--          <h3 class="font-semibold">Exclude starting capital</h3>-->
        <!--          <p class="mt-1 text-sm text-slate-600">-->
        <!--            Keep these tokens ready to send when you first enroll. Add them to your commitment when you want to invest-->
        <!--            them.-->
        <!--          </p>-->
        <!--          <div class="mt-3 grid gap-3 sm:grid-cols-2">-->
        <!--            <div class="flex flex-col gap-1 text-sm font-semibold">-->
        <!--              <label for="commitment-set-aside-argn">ARGN to keep available</label>-->
        <!--              <span class="focus-within:outline-argon-button flex items-center rounded-md border border-slate-700/50 bg-white font-mono text-sm font-normal focus-within:outline-2 focus-within:-outline-offset-2">-->
        <!--                <input-->
        <!--                  id="commitment-set-aside-argn"-->
        <!--                  v-model="withdrawableArgonsInput"-->
        <!--                  type="text"-->
        <!--                  inputmode="decimal"-->
        <!--                  :disabled="isBusy || freeBalance.availableMicrogons === 0n"-->
        <!--                  class="w-full rounded-md bg-transparent px-2 py-1 outline-none disabled:bg-slate-100"-->
        <!--                />-->
        <!--                <span class="pr-2 text-slate-500">ARGN</span>-->
        <!--              </span>-->
        <!--              <SliderRoot-->
        <!--                v-model="argonSetAsideSlider"-->
        <!--                :min="0"-->
        <!--                :max="10000"-->
        <!--                :step="1"-->
        <!--                :disabled="isBusy || freeBalance.availableMicrogons === 0n"-->
        <!--                class="relative mt-1 flex h-5 w-full touch-none items-center select-none"-->
        <!--              >-->
        <!--                <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">-->
        <!--                  <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />-->
        <!--                </SliderTrack>-->
        <!--                <SliderThumb-->
        <!--                  aria-label="ARGN to keep available slider"-->
        <!--                  class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"-->
        <!--                />-->
        <!--              </SliderRoot>-->
        <!--              <span class="flex justify-between text-xs font-normal text-slate-500">-->
        <!--                <span>0</span>-->
        <!--                <span>-->
        <!--                  <FormattedMoney-->
        <!--                    symbol=""-->
        <!--                    :microgons="freeBalance.availableMicrogons"-->
        <!--                    :fixedCurrency="UnitOfMeasurement.ARGN"-->
        <!--                    :decimals="6"-->
        <!--                    :trimDecimals="true"-->
        <!--                  />-->
        <!--                  ARGN free-->
        <!--                </span>-->
        <!--              </span>-->
        <!--            </div>-->
        <!--            <div class="flex flex-col gap-1 text-sm font-semibold">-->
        <!--              <label for="commitment-set-aside-argnot">ARGNOT to keep available</label>-->
        <!--              <span class="focus-within:outline-argon-button flex items-center rounded-md border border-slate-700/50 bg-white font-mono text-sm font-normal focus-within:outline-2 focus-within:-outline-offset-2">-->
        <!--                <input-->
        <!--                  id="commitment-set-aside-argnot"-->
        <!--                  v-model="withdrawableArgonotsInput"-->
        <!--                  type="text"-->
        <!--                  inputmode="decimal"-->
        <!--                  :disabled="isBusy || freeBalance.availableMicronots === 0n"-->
        <!--                  class="w-full rounded-md bg-transparent px-2 py-1 outline-none disabled:bg-slate-100"-->
        <!--                />-->
        <!--                <span class="pr-2 text-slate-500">ARGNOT</span>-->
        <!--              </span>-->
        <!--              <SliderRoot-->
        <!--                v-model="argonotSetAsideSlider"-->
        <!--                :min="0"-->
        <!--                :max="10000"-->
        <!--                :step="1"-->
        <!--                :disabled="isBusy || freeBalance.availableMicronots === 0n"-->
        <!--                class="relative mt-1 flex h-5 w-full touch-none items-center select-none"-->
        <!--              >-->
        <!--                <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">-->
        <!--                  <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />-->
        <!--                </SliderTrack>-->
        <!--                <SliderThumb-->
        <!--                  aria-label="ARGNOT to keep available slider"-->
        <!--                  class="block h-5 w-5 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none"-->
        <!--                />-->
        <!--              </SliderRoot>-->
        <!--              <span class="flex justify-between text-xs font-normal text-slate-500">-->
        <!--                <span>0</span>-->
        <!--                <span>-->
        <!--                  <FormattedMoney-->
        <!--                    :micronots="freeBalance.availableMicronots"-->
        <!--                    :fixedCurrency="UnitOfMeasurement.ARGNOT"-->
        <!--                    :decimals="6"-->
        <!--                    :trimDecimals="true"-->
        <!--                  />-->
        <!--                  ARGNOT free-->
        <!--                </span>-->
        <!--              </span>-->
        <!--            </div>-->
        <!--          </div>-->
        <!--        </section>-->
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
          Save Commitment
        </button>
      </div>
    </div>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedPercent from '../components/FormattedPercent.vue';
import FormattedMoney from '../components/FormattedMoney.vue';
import { NetworkConfig, UnitOfMeasurement } from '@argonprotocol/apps-core';
import { ChartBarIcon, ChevronRightIcon, InformationCircleIcon } from '@heroicons/vue/24/outline';
import { useElementSize, useEventListener } from '@vueuse/core';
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
const minimumTerms = Vue.computed<CommitmentTerms | null>(() => {
  const supply = props.snapshot.circulationAtFrameStart ?? 0n;
  if (supply >= props.snapshot.programExitCirculation || props.snapshot.maxNoticeFrames < 30) return null;

  const fivePercentOfSupply = (supply + 19n) / 20n;
  const minimumIncrease = 5_000_000n * 1_000_000n;
  const increase = fivePercentOfSupply > minimumIncrease ? fivePercentOfSupply : minimumIncrease;
  const minimumSupply = supply + increase;

  const billionMicrogons = 1_000_000_000n * 1_000_000n;
  let exitCirculation = ((minimumSupply + billionMicrogons - 1n) / billionMicrogons) * billionMicrogons;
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

const minimumExitBillions = Vue.computed(() =>
  Math.max(1, Number(formatUnits(minimumTerms.value?.exitCirculation ?? 0n, 15))),
);
const programExitBillions = Vue.computed(() => Number(formatUnits(props.snapshot.programExitCirculation, 15)));
const exitBillionsChoices = Vue.computed(() => {
  if (!minimumTerms.value) return [programExitBillions.value];

  return Array.from(
    { length: programExitBillions.value - minimumExitBillions.value + 1 },
    (_, index) => minimumExitBillions.value + index,
  );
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
const showChart = Vue.ref(true);
const showDetails = Vue.ref(false);
const chartContainer = Vue.ref<HTMLElement | null>(null);
const { width: chartWidth } = useElementSize(chartContainer, { width: 640, height: 192 });
const chartLayout = Vue.computed(() => {
  const width = Math.max(160, Math.round(chartWidth.value || 640));
  return { width, height: 192, left: 40, right: width - 12, top: 12, bottom: 156 };
});
const selectedChartPoint = Vue.computed(() => {
  const terms = selectedTerms.value;
  return terms && minimumTerms.value ? chartPoint(terms) : null;
});
const chartDrag = Vue.shallowRef<{
  svg: SVGSVGElement;
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  startNotice: number;
  startExitBillions: number;
  anchorNotice: number;
}>();

useEventListener('pointerup', stopChartPointDrag, { capture: true });
useEventListener('pointercancel', stopChartPointDrag, { capture: true });
useEventListener('blur', releaseChartDrag);
Vue.onBeforeUnmount(releaseChartDrag);
Vue.watch(showChart, isShown => {
  if (!isShown) releaseChartDrag();
});
Vue.watch(isBusy, busy => {
  if (busy) releaseChartDrag();
});

function submitSelection(): void {
  const terms = previewState.value.terms;
  const argons = withdrawableArgons.value;
  const argonots = withdrawableArgonots.value;
  if (isBusy.value || !terms || argons === undefined || argonots === undefined || setAsideError.value) return;

  releaseChartDrag();
  const selection = { terms, withdrawableArgons: argons, withdrawableArgonots: argonots };
  if (props.fromCollect) emit('continueToCollect', selection);
  else emit('submit', selection);
}

function startChartPointDrag(event: PointerEvent): void {
  const { button, pointerId, pointerType, target, currentTarget } = event;
  if (button !== 0 || isBusy.value || chartDrag.value || !selectedTerms.value) return;
  const element = target as SVGElement;
  const isNib = element.hasAttribute('data-commitment-nib');
  if (!isNib && !element.hasAttribute('data-commitment-curve')) return;

  const svg = currentTarget as SVGSVGElement;
  const { x, y } = chartPosition(event, svg);
  const { left, right } = chartLayout.value;
  const minimumNotice = minimumTerms.value?.noticeFrames ?? 30;
  const fraction = Math.max(0, Math.min(1, (x - left) / (right - left)));
  chartDrag.value = {
    svg,
    pointerId,
    pointerType,
    startX: x,
    startY: y,
    startNotice: noticeDays.value,
    startExitBillions: exitBillions.value,
    anchorNotice: isNib
      ? noticeDays.value
      : minimumNotice + Math.round(fraction * (props.snapshot.maxNoticeFrames - minimumNotice)),
  };
  svg.setPointerCapture(pointerId);
}

function moveChartPoint(event: PointerEvent): void {
  const drag = chartDrag.value;
  if (!drag || event.pointerId !== drag.pointerId || isBusy.value) return;
  if (event.type === 'pointermove' && drag.pointerType === 'mouse' && event.buttons === 0) {
    releaseChartDrag();
    return;
  }

  const { x, y } = chartPosition(event, drag.svg);
  const { left, right, top, bottom } = chartLayout.value;
  const minimumNotice = minimumTerms.value?.noticeFrames ?? 30;
  const maximumNotice = props.snapshot.maxNoticeFrames;
  const deltaNotice = Math.round(((x - drag.startX) * (maximumNotice - minimumNotice)) / (right - left));
  const noticeFrames = Math.max(minimumNotice, Math.min(maximumNotice, drag.startNotice + deltaNotice));
  const anchorNotice = Math.max(minimumNotice, Math.min(maximumNotice, drag.anchorNotice + deltaNotice));
  const deltaY = y - drag.startY;
  let circulation = drag.startExitBillions;
  if (Math.abs(deltaY) > 2) {
    const share = commitmentRewardShareParts({
      ...props.snapshot,
      terms: { noticeFrames: anchorNotice, exitCirculation: parseUnits(drag.startExitBillions.toString(), 15) },
    });
    circulation = exitBillionsForShare({
      rewardShareParts: share - (deltaY * 1_000_000) / (bottom - top),
      noticeFrames: anchorNotice,
      preferredExitBillions: drag.startExitBillions,
    });
  }
  noticeDays.value = noticeFrames;
  exitBillions.value = circulation;
}

function stopChartPointDrag(event: PointerEvent): void {
  const drag = chartDrag.value;
  if (!drag || event.pointerId !== drag.pointerId) return;
  if (event.type === 'pointerup') moveChartPoint(event);
  releaseChartDrag();
}

function releaseChartDrag(): void {
  const drag = chartDrag.value;
  if (!drag) return;
  chartDrag.value = undefined;
  if (drag.svg.hasPointerCapture(drag.pointerId)) drag.svg.releasePointerCapture(drag.pointerId);
}

function chartPosition(event: PointerEvent, svg: SVGSVGElement) {
  const { left, top, width, height } = svg.getBoundingClientRect();
  return {
    x: ((event.clientX - left) * chartLayout.value.width) / width,
    y: ((event.clientY - top) * chartLayout.value.height) / height,
  };
}

function chartPoint(terms: CommitmentTerms) {
  const { left, right, top, bottom } = chartLayout.value;
  const minimumNotice = minimumTerms.value?.noticeFrames ?? 30;
  const noticeRange = Math.max(1, props.snapshot.maxNoticeFrames - minimumNotice);
  const rewardShareParts = commitmentRewardShareParts({ ...props.snapshot, terms });
  return {
    x: left + ((right - left) * (terms.noticeFrames - minimumNotice)) / noticeRange,
    y: bottom - ((bottom - top) * rewardShareParts) / 1_000_000,
    rewardShareParts,
  };
}

function chartPath(firstNotice: number, lastNotice: number): string {
  const terms = selectedTerms.value;
  if (!terms) return '';
  const points: string[] = [];
  for (let noticeFrames = firstNotice; noticeFrames <= lastNotice; noticeFrames += 1) {
    const point = chartPoint({ ...terms, noticeFrames });
    points.push((points.length ? 'L' : 'M') + ' ' + point.x + ' ' + point.y);
  }
  return points.join(' ');
}

function exitBillionsForShare({
  rewardShareParts,
  noticeFrames,
  preferredExitBillions,
}: {
  rewardShareParts: number;
  noticeFrames: number;
  preferredExitBillions: number;
}): number {
  const choices = exitBillionsChoices.value;
  const rewardAt = (circulation: number) =>
    commitmentRewardShareParts({
      ...props.snapshot,
      terms: { noticeFrames, exitCirculation: parseUnits(circulation.toString(), 15) },
    });
  const requested = Math.max(rewardAt(choices[0]), Math.min(rewardAt(choices[choices.length - 1]), rewardShareParts));
  let low = 0;
  let high = choices.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (rewardAt(choices[middle]) < requested) low = middle + 1;
    else high = middle;
  }
  let closest = preferredExitBillions;
  for (const choice of [choices[low], choices[Math.max(0, low - 1)]]) {
    if (Math.abs(rewardAt(choice) - requested) < Math.abs(rewardAt(closest) - requested)) closest = choice;
  }
  return closest;
}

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

function parseExitBillionsInput(value: string): number {
  const match = value
    .trim()
    .replace(/,/g, '')
    .match(/^(\d+(?:\.\d*)?|\.\d+)\s*([BT])?$/i);
  if (!match) return Number.NaN;

  const [, amount, unit] = match;
  return Number(amount) * (unit?.toUpperCase() === 'T' ? 1_000 : 1);
}
</script>
