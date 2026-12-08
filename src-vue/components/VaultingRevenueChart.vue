<template>
  <FrameSlider
    :navigationDisabled="true"
    :monthCount="monthCount"
    :chartItems="chartItems"
    :selectedIndex="selectedIndex"
    :valueForItem="chartValueForItem"
    :label="view === 'accrued' ? 'Earnings history' : 'Vaulting metric history'"
    :fitYAxis="fitYAxis"
    @changedFrame="emit('changedFrame', $event)"
  >
    <template #tooltipHeader="{ item }">
      {{ dayjs.utc(item.date).local().format('MMMM D, h:mm A') }} to
      {{
        dayjs
          .utc((miningFrames.getTickEnd(item.id) + 1) * TICK_MILLIS)
          .local()
          .format('MMMM D, h:mm A')
      }}
    </template>
    <template #tooltip="{ item }">
      <div v-if="chartReturnsByFrame[item.id]" class="space-y-3 whitespace-nowrap">
        <div class="grid grid-cols-3 divide-x divide-slate-300 border-b border-slate-200 py-1 pb-4 text-center">
          <div class="px-4">
            <header v-if="view === 'accrued'" class="font-semibold text-slate-500">Earnings to date</header>
            <header v-else-if="view === 'revenue'" class="font-semibold text-slate-500">Daily Revenue</header>
            <header v-else class="font-semibold text-slate-500">Daily Returns</header>
            <div
              data-testid="VaultingRevenueChart.inspectedValue"
              class="text-argon-600 pt-1 font-mono text-3xl font-bold"
            >
              <template v-if="chartValueForItem(item) === null">&mdash;</template>
              <template v-else-if="view === 'returns'">
                {{ numeral(chartReturnsByFrame[item.id].frameProfitPercent).format('0,0.[00]') }}%
              </template>
              <template v-else-if="view === 'revenue'">
                {{
                  microgonToArgonNm(chartReturnsByFrame[item.id].earningsMicrogons!).formatIfElse(
                    '< 100',
                    '0,0.00',
                    '0,0',
                  )
                }}
                ARGN
              </template>
              <template v-else>
                {{
                  microgonToArgonNm(chartReturnsByFrame[item.id].earningsToDateMicrogons!).formatIfElse(
                    '< 100',
                    '0,0.00',
                    '0,0',
                  )
                }}
                ARGN
              </template>
            </div>
            <!-- prettier-ignore -->
            <p v-if="view === 'accrued' && chartReturnsByFrame[item.id].earningsMicrogons !== undefined" class="mt-1 text-slate-500">
              {{ microgonToArgonNm(chartReturnsByFrame[item.id].earningsMicrogons!).format('0,0.[00]') }} ARGN this
              frame
            </p>
            <p class="mt-1 text-slate-500">
              <!-- prettier-ignore -->
              <template v-if="chartReturnsByFrame[item.id].earningsMicrogons !== undefined && chartReturnsByFrame[item.id].earningsToDateMicrogons === undefined">
                History unavailable
              </template>
              <template v-else-if="chartReturnsByFrame[item.id].frameProfitPercent !== undefined">
                <!-- prettier-ignore -->
                <template v-if="chartReturnsByFrame[item.id].frameProfitPercent! > 0 && chartReturnsByFrame[item.id].frameProfitPercent! < 0.1">
                  &lt;0.1%
                </template>
                <template v-else>
                  {{ numeral(chartReturnsByFrame[item.id].frameProfitPercent).format('0,0.[0]') }}%
                </template>
                return
              </template>
              <template v-else-if="chartReturnsByFrame[item.id].earningsMicrogons === 0n">
                No earnings this frame
              </template>
              <template v-else-if="item.isFiller">Not active</template>
              <template v-else-if="item.id === miningFrames.currentFrameId">In progress</template>
              <template v-else>Unavailable</template>
            </p>
          </div>
          <div class="px-4">
            <header class="font-semibold text-slate-500">Bitcoin Locked</header>
            <div class="text-argon-600 pt-1 font-mono text-3xl font-bold">
              <template v-if="statsByFrame[item.id]?.securitization > 0n">
                {{
                  numeral(
                    getCappedPercent(
                      statsByFrame[item.id].securitizationActivated,
                      statsByFrame[item.id].securitization,
                    ),
                  ).format('0,0.[0]')
                }}%
              </template>
              <template v-else>&mdash;</template>
            </div>
            <p class="mt-1 text-slate-500">of space filled</p>
          </div>
          <div class="px-4">
            <header class="font-semibold text-slate-500">Argon Bonds</header>
            <div class="text-argon-600 pt-1 font-mono text-3xl font-bold">
              <template v-if="statsByFrame[item.id]?.securitization > 0n">
                {{
                  numeral(
                    getPercent(
                      statsByFrame[item.id].treasuryPool.externalCapital +
                        statsByFrame[item.id].treasuryPool.vaultCapital,
                      statsByFrame[item.id].securitization,
                    ),
                  ).format('0,0.[0]')
                }}%
              </template>
              <template v-else>&mdash;</template>
            </div>
            <p class="mt-1 text-slate-500">of space filled</p>
          </div>
        </div>
        <!-- prettier-ignore -->
        <div v-if="chartReturnsByFrame[item.id].earningsMicrogons !== undefined && statsByFrame[item.id]?.bitcoinFeeCouponValueUsed !== undefined">
          <h4 class="mb-2 font-semibold text-slate-700">Earnings Breakdown</h4>
          <div class="space-y-1">
            <p class="flex justify-between gap-6">
              <span class="text-slate-500">Bitcoin Locking Fees</span>
              <span>
                {{ currency.symbol
                }}{{
                  microgonToMoneyNm(
                    statsByFrame[item.id].bitcoinFeeRevenue - statsByFrame[item.id].bitcoinFeeCouponValueUsed!,
                  ).format('0,0.00')
                }}
              </span>
            </p>
            <p class="flex justify-between gap-6">
              <span class="text-slate-500">Vault Rewards</span>
              <span>
                {{ currency.symbol
                }}{{
                  microgonToMoneyNm(
                    chartReturnsByFrame[item.id].earningsMicrogons! -
                      statsByFrame[item.id].bitcoinFeeRevenue +
                      statsByFrame[item.id].bitcoinFeeCouponValueUsed!,
                  ).format('0,0.00')
                }}
              </span>
            </p>
          </div>
        </div>
        <div v-if="statsByFrame[item.id]?.securitization > 0n" class="border-t border-slate-200 pt-3">
          <h4 class="mb-2 font-semibold text-slate-700">Vault Securitization</h4>
          <p class="flex justify-between gap-6">
            <span class="text-slate-500">Argon Securitization</span>
            <span>{{ microgonToArgonNm(statsByFrame[item.id].securitization).format('0,0.[00]') }} ARGN</span>
          </p>
          <p
            v-if="statsByFrame[item.id].argonotSecuritizationMicronots !== undefined"
            class="mt-1 flex justify-between gap-6"
          >
            <span class="text-slate-500">Argonot Securitization</span>
            <span>
              {{ micronotToArgonotNm(statsByFrame[item.id].argonotSecuritizationMicronots!).format('0,0.[00]') }} ARGNOT
            </span>
          </p>
          <p v-if="statsByFrame[item.id].upstreamParticipation !== undefined" class="mt-1 flex justify-between gap-6">
            <span class="text-slate-500">Upstream Participation</span>
            <span>
              {{ numeral(statsByFrame[item.id].upstreamParticipation!.times(100).toNumber()).formatPercent() }}
            </span>
          </p>
        </div>
        <div class="border-t border-slate-200 pt-3">
          <h4 class="mb-2 font-semibold text-slate-700">Network</h4>
          <p class="flex justify-between gap-6">
            <span class="text-slate-500">Auction Pool</span>
            <span v-if="networkPoolsByFrame[item.id]">
              {{ microgonToArgonNm(networkPoolsByFrame[item.id].auctionPoolMicrogons).format('0,0.[00]') }} ARGN
            </span>
            <span v-else>&mdash;</span>
          </p>
          <p class="mt-1 flex justify-between gap-6">
            <span class="text-slate-500">
              <template v-if="networkPoolsByFrame[item.id]?.includesBondPayments">Vault &amp; Bond Pool</template>
              <template v-else>Vault Rewards Pool</template>
            </span>
            <span v-if="networkPoolsByFrame[item.id]?.vaultPoolMicrogons !== undefined">
              {{ microgonToArgonNm(networkPoolsByFrame[item.id].vaultPoolMicrogons!).format('0,0.[00]') }} ARGN
            </span>
            <span v-else>&mdash;</span>
          </p>
        </div>
      </div>
    </template>
  </FrameSlider>
</template>

<script lang="ts">
export type VaultingChartView = 'accrued' | 'revenue' | 'returns';
</script>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { getPercent, type IAllVaultStats, type IVaultFrameStats } from '@argonprotocol/apps-core';
import { MICROGONS_PER_ARGON } from '@argonprotocol/mainchain';
import FrameSlider from './FrameSlider.vue';
import type { IChartItem } from '../interfaces/IChartItem.ts';
import type { IVaultFrameRecord } from '../interfaces/IVaultFrameRecord.ts';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import { getCappedPercent } from '../lib/Utils.ts';
import { TICK_MILLIS } from '../lib/Env.ts';
import { getCurrency } from '../stores/currency.ts';
import { getMiningFrames } from '../stores/mainchain.ts';

const props = withDefaults(
  defineProps<{
    chartItems: IChartItem[];
    frameRecords: IVaultFrameRecord[];
    statsByFrame: Record<number, IVaultFrameStats>;
    networkPoolsByFrame: NonNullable<IAllVaultStats['networkPoolsByFrame']>;
    selectedIndex?: number;
    monthCount?: number;
    view?: VaultingChartView;
    fitYAxis?: boolean;
  }>(),
  { view: 'accrued' },
);
const emit = defineEmits<{ changedFrame: [index: number] }>();

dayjs.extend(utc);
const currency = getCurrency();
const miningFrames = getMiningFrames();
const { microgonToMoneyNm, microgonToArgonNm, micronotToArgonotNm } = createNumeralHelpers(currency);
const chartReturnsByFrame = Vue.computed(() => Object.fromEntries(props.frameRecords.map(frame => [frame.id, frame])));
const chartValueForItem = Vue.computed(() => {
  const view = props.view;
  const records = chartReturnsByFrame.value;
  return (item: IChartItem): number | null => {
    if (view === 'accrued') {
      return item.earningsToDateMicrogons === null ? null : Number(item.earningsToDateMicrogons) / MICROGONS_PER_ARGON;
    }
    const frame = records[item.id];
    if (view === 'returns') return frame?.frameProfitPercent ?? null;
    return frame?.earningsMicrogons === undefined ? null : Number(frame.earningsMicrogons) / MICROGONS_PER_ARGON;
  };
});
</script>
