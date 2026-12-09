<!-- prettier-ignore -->
<template>
  <div data-testid="VaultingDashboard" class="flex min-h-0 flex-col h-full">
    <div class="flex min-h-0 flex-col h-full gap-y-2 justify-stretch grow">
      <section box DashboardOperations class="flex flex-col px-2 text-center">
        <header class="flex flex-row justify-between px-2 text-slate-900/80 select-none">
          <span class="flex flex-row items-center text-lg leading-6 font-bold text-slate-700/50">
            Vaulting Operations
          </span>
          <div class="flex flex-row items-center gap-x-4">
            <button @click="openVaultEditOverlay" class="flex flex-row items-center font-light text-base cursor-pointer group hover:opacity-80">
              Edit Settings
            </button>
            <div class="w-px h-8/12 bg-slate-600/30" />
            <button @click="manageVaultCapital" class="flex flex-row items-center font-light text-base cursor-pointer group hover:opacity-80">
              Adjust Capital
            </button>
          </div>
        </header>
      </section>
      <TooltipProvider :disableHoverableContent="true">
        <section class="flex flex-row gap-x-2 h-[12%]">
          <TooltipRoot>
            <TooltipTrigger as="button" type="button" aria-label="View vault members" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="basicEmitter.emit('openVaultingMembersOverlay')">
              <span>{{ numeral(vaultingBreakdown.memberCount).format('0,0') }}</span>
              <label>Member{{ vaultingBreakdown.memberCount === 1 ? '' : 's' }}</label>
            </TooltipTrigger>
            <TooltipContent side="bottom" :sideOffset="-10" align="start" :collisionPadding="9" class="text-md bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 py-4 px-5 w-xs text-slate-900/60">
              Your vault's own account, plus unique accounts with Bitcoin locked or active bonds in your vault.
              <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
            </TooltipContent>
          </TooltipRoot>
          <TooltipRoot>
            <TooltipTrigger as="button" type="button" aria-label="View vault assets" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="basicEmitter.emit('openVaultingAssetsOverlay')">
              <span>{{ numeral(vaultingBreakdown.stabilizationAssetCount).format('0,0') }}</span>
              <label>Stabilization Asset{{ vaultingBreakdown.stabilizationAssetCount === 1 ? '' : 's' }}</label>
            </TooltipTrigger>
            <TooltipContent side="bottom" :sideOffset="-10" align="center" :collisionPadding="9" class="text-center text-md bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 py-4 px-5 w-sm text-slate-900/60">
              The number of active bond lots and Bitcoin liquid locks attached to your vault, plus one if any argonots are attached.
              <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
            </TooltipContent>
          </TooltipRoot>
          <TooltipRoot>
            <TooltipTrigger as="button" type="button" aria-label="View Argon securitization history" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="showCapitalInvestedOverlay = true">
              <span>
                {{ currency.symbol}}{{ microgonToMoneyNm(vaultingBreakdown.securityMicrogons).formatIfElse('< 1_000', '0,0.00', '0,0') }}
              </span>
              <label>Capital Invested</label>
            </TooltipTrigger>
            <TooltipContent side="bottom" :sideOffset="-10" align="center" :collisionPadding="9" class="text-center text-md bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 py-4 px-5 w-sm text-slate-900/60">
              Your vault's capital held in Argon Securitization.
              <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
            </TooltipContent>
          </TooltipRoot>
          <TooltipRoot>
            <TooltipTrigger as="button" type="button" aria-label="View earnings by frame" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="showEarningsOverlay = true">
              <span v-if="revenueMicrogons !== undefined">{{ microgonToMoneyNm(revenueMicrogons).formatCurrency(currency.symbol, 1_000) }}</span>
              <span v-else>--</span>
              <label>Capital Collected</label>
            </TooltipTrigger>
            <TooltipContent side="bottom" :sideOffset="-10" align="end" :collisionPadding="9" class="text-right text-md bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 py-4 px-5 w-sm text-slate-900/60">
              Your vault's collected earnings, excluding income attributed to your bonds.
              <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
            </TooltipContent>
          </TooltipRoot>
          <TooltipRoot>
            <TooltipTrigger as="button" type="button" aria-label="View vaulting returns history" box stat-box class="flex flex-col w-[20%] !py-4 group cursor-pointer" @click="showReturnsOverlay = true">
              <Returns :returns="financials.financialPositionAggregate.groupSummaries.vaulting.returnSummary" :showLabel="false" />
              <label>Vaulting {{ config.returnMetric }}</label>
            </TooltipTrigger>
            <TooltipContent side="bottom" :sideOffset="-10" align="end" :collisionPadding="9" class="text-right text-md bg-white border border-gray-800/20 rounded-md shadow-2xl z-50 py-4 px-5 w-sm text-slate-900/60">
              <template v-if="config.returnMetric === 'APR'">Your annualized return without compounding</template>
              <template v-else-if="config.returnMetric === 'APY'">Your annualized return assuming reinvestment at the same rate</template>
              <template v-else>Your return to date</template>
              across the vault's capital, collected earnings, and uncollected revenue.
              <TooltipArrow :width="27" :height="15" class="fill-white stroke-[0.5px] stroke-gray-800/20 -mt-px" />
            </TooltipContent>
          </TooltipRoot>
        </section>
      </TooltipProvider>

      <div class="vaulting-charts grid min-h-0 grow gap-y-2">
        <section box class="flex min-h-0 flex-col px-2 !pt-0 text-center">
          <header DashboardHeader class="flex flex-row justify-between pb-2 px-2 text-slate-900/80 select-none">
            <span class="flex flex-row items-center text-lg leading-6 font-bold text-slate-700/50">
              Stabilization Assets
            </span>
            <div class="flex flex-row items-center gap-x-3">
              <TreasuryMenu :showDocumentation="false">
                <template #trigger>
                  <button type="button" class="flex flex-row items-center gap-x-1 font-light text-base cursor-pointer group hover:opacity-80">
                    Add Asset
                    <ChevronDownIcon class="w-4" aria-hidden="true" />
                  </button>
                </template>
              </TreasuryMenu>
            </div>
          </header>
          <div class="grid min-h-0 grow grid-cols-4 gap-x-4 px-2 text-sm text-slate-500">
            <div class="relative flex min-h-0 flex-col gap-y-2">
              <StabilizationAssetAlert v-if="vaultingBreakdown.upstreamContribution && vaultingBreakdown.upstreamContribution.requiredMicrogons > 0n && vaultingBreakdown.upstreamContribution.contributedMicrogons < vaultingBreakdown.upstreamContribution.requiredMicrogons" assetName="Upstream" :earningsIncreasePercent="vaultingBreakdown.revenuePotential?.earningsIncreasePercent.upstream">
                <template #earningsEstimate="{ percent }">
                  Estimated <strong>{{ numeral(percent).formatPercent() }}</strong> increase in vault earnings from full upstream participation, at current network totals.
                </template>
                <p>Your upstream assets contribute {{ microgonToMoneyNm(vaultingBreakdown.upstreamContribution.contributedMicrogons).formatCurrency(currency.symbol, 1_000) }} of the {{ microgonToMoneyNm(vaultingBreakdown.upstreamContribution.requiredMicrogons).formatCurrency(currency.symbol, 1_000) }} target.</p>
                <p class="mt-2">Your contribution is {{ microgonToMoneyNm(vaultingBreakdown.upstreamContribution.requiredMicrogons - vaultingBreakdown.upstreamContribution.contributedMicrogons).formatCurrency(currency.symbol, 1_000) }} below target. Add bonds or Bitcoin Liquids in your upstream operator's vault. Each asset has its own contribution limit, and available capacity may limit additions.</p>
                <div class="mt-3 flex flex-wrap gap-2">
                  <button type="button" class="asset-alert-action" @click="basicEmitter.emit('openBondPurchaseOverlay')">Buy Argon Bonds</button>
                  <button type="button" class="asset-alert-action" @click="createBitcoinLiquid">Create Bitcoin Liquid</button>
                </div>
              </StabilizationAssetAlert>
              <button type="button" aria-label="View Upstream" class="flex min-h-0 grow cursor-pointer flex-col gap-y-2 text-center group" @click="basicEmitter.emit('openVaultingAssetsOverlay', { section: 'upstream' })">
                <StabilizationAssetChart :valueMicrogons="vaultingBreakdown.upstreamContribution?.contributedMicrogons" :capacityMicrogons="vaultingBreakdown.upstreamContribution?.targetMicrogons" @overflowClick="manageVaultCapital">
                  <template v-if="vaultingBreakdown.upstreamContribution">{{ microgonToMoneyNm(vaultingBreakdown.upstreamContribution.contributedMicrogons).formatCurrency(currency.symbol, 1_000) }}</template>
                  <template v-else>&mdash;</template>
                  <template #icon><UpstreamIcon class="size-full" /></template>
                  <template v-if="controller.hasLoadedInitialOperationalProgress && !controller.chainProgress.hasUpstreamAccount" #empty>
                    <span class="text-slate-400 italic">You have<br />no upstream</span>
                  </template>
                </StabilizationAssetChart>
                <div>Upstream</div>
              </button>
            </div>
            <div class="relative flex min-h-0 flex-col">
              <StabilizationAssetTooltip v-if="vaultingBreakdown.argonotStakeMicrogons !== undefined && vaultingBreakdown.argonotFundingPotential && vaultingBreakdown.argonotFundingPotential.additionalMicronots > 0n" assetName="Argonots" @click="basicEmitter.emit('openVaultingArgonotCapitalOverlay')">
                <p v-if="vaultingBreakdown.argonotFundingPotential.earningsIncreasePercent !== undefined">
                  Adding {{ micronotToMoneyNm(vaultingBreakdown.argonotFundingPotential.additionalMicronots).formatCurrency(currency.symbol, 1_000) }} in Argonots will increase your vault returns by an estimated <strong>{{ numeral(vaultingBreakdown.argonotFundingPotential.earningsIncreasePercent).formatPercent(1, true) }}.</strong>
                </p>
                <p v-else>Estimated earnings increase unavailable.</p>
              </StabilizationAssetTooltip>
              <button type="button" aria-label="View Argonots" class="flex min-h-0 grow cursor-pointer flex-col gap-y-2 text-center group" @click="basicEmitter.emit('openVaultingAssetsOverlay', { section: 'argonots' })">
                <StabilizationAssetChart :valueMicrogons="vaultingBreakdown.argonotStakeMicrogons" :capacityMicrogons="vaultingBreakdown.argonotFundingPotential ? currency.convertMicronotTo(vaultingBreakdown.argonotFundingPotential.totalMicronots, UnitOfMeasurement.Microgon) : undefined" @overflowClick="basicEmitter.emit('openVaultingArgonotCapitalOverlay')">
                  <template v-if="vaultingBreakdown.argonotStakeMicrogons !== undefined">{{ microgonToMoneyNm(vaultingBreakdown.argonotStakeMicrogons).formatCurrency(currency.symbol, 1_000) }}</template>
                  <template v-else>&mdash;</template>
                  <template #icon><StakeIcon class="size-full" /></template>
                </StabilizationAssetChart>
                <div>Argonots</div>
              </button>
            </div>
            <div class="relative flex min-h-0 flex-col">
              <StabilizationAssetTooltip v-if="vaultingBreakdown.treasuryBondSpace?.state === 'underfilled'" assetName="Argon Bonds" @click="basicEmitter.emit('openBondPurchaseOverlay')">
                <p v-if="vaultingBreakdown.revenuePotential?.earningsIncreasePercent.bonds !== undefined">
                  Adding {{ microgonToMoneyNm(vaultingBreakdown.treasuryBondSpace.remainingMicrogons).formatCurrency(currency.symbol, 1_000) }} in Argon Bonds will increase your vault returns by an estimated <strong>{{ numeral(vaultingBreakdown.revenuePotential.earningsIncreasePercent.bonds).formatPercent() }}.</strong>
                </p>
                <p v-else>Estimated earnings increase unavailable.</p>
              </StabilizationAssetTooltip>
              <button type="button" aria-label="View Argon Bonds" class="flex min-h-0 grow cursor-pointer flex-col gap-y-2 text-center group" @click="basicEmitter.emit('openVaultingAssetsOverlay', { section: 'bonds' })">
                <StabilizationAssetChart :valueMicrogons="vaultingBreakdown.treasuryBondMicrogons" :capacityMicrogons="vaultingBreakdown.treasuryBondCapacityMicrogons" :overflowMicrogons="vaultingBreakdown.treasuryBondSpace?.overflowMicrogons" @overflowClick="manageVaultCapital">
                  {{ microgonToMoneyNm(vaultingBreakdown.treasuryBondMicrogons).formatCurrency(currency.symbol, 1_000) }}
                  <template #icon><BondIcon class="size-full" /></template>
                </StabilizationAssetChart>
                <div>Argon Bonds</div>
              </button>
            </div>
            <div class="relative flex min-h-0 flex-col">
              <StabilizationAssetTooltip v-if="vaultingBreakdown.bitcoinLiquidSpace?.state === 'underfilled'" assetName="Bitcoin Liquids" @click="createBitcoinLiquid">
                <p v-if="vaultingBreakdown.bitcoinFundingIncreasePercent !== undefined">
                  Adding {{ microgonToMoneyNm(vaultingBreakdown.bitcoinLiquidSpace.remainingMicrogons).formatCurrency(currency.symbol, 1_000) }} of new Bitcoin could increase vault earnings by an estimated <strong>{{ numeral(vaultingBreakdown.bitcoinFundingIncreasePercent).formatPercent(1, true) }}.</strong> Converting Bitcoin already secured here into Liquids adds no Bitcoin rewards.
                </p>
                <p v-else>Estimated earnings increase unavailable.</p>
              </StabilizationAssetTooltip>
              <button type="button" aria-label="View Bitcoin Liquids" class="flex min-h-0 grow cursor-pointer flex-col gap-y-2 text-center group" @click="basicEmitter.emit('openVaultingAssetsOverlay', { section: 'bitcoin' })">
                <StabilizationAssetChart :valueMicrogons="vaultingBreakdown.bitcoinLiquidMicrogons" :capacityMicrogons="vaultingBreakdown.securityMicrogons" :overflowMicrogons="vaultingBreakdown.bitcoinLiquidSpace?.overflowMicrogons" @overflowClick="manageVaultCapital">
                  <template v-if="vaultingBreakdown.bitcoinLiquidMicrogons !== undefined">{{ microgonToMoneyNm(vaultingBreakdown.bitcoinLiquidMicrogons).formatCurrency(currency.symbol, 1_000) }}</template>
                  <template v-else>&mdash;</template>
                  <template #icon><BitcoinLiquidIcon class="size-full" /></template>
                </StabilizationAssetChart>
                <div>Bitcoin Liquids</div>
              </button>
            </div>
          </div>
        </section>

        <section box class="securitization-panel relative flex min-h-0 min-w-0 flex-col px-4 text-left">
          <header class="-mx-2 flex items-center justify-between gap-x-4 border-b border-slate-200 px-2 pt-0.5 pb-1 text-lg font-bold text-slate-700/50 select-none">
            <span>
              Underlying Securitization
              <span class="font-normal">
                ({{ microgonToMoneyNm(vaultingBreakdown.securityMicrogons).formatCurrency(currency.symbol, 0) }})
              </span>
            </span>
            <button
              type="button"
              aria-label="Adjust vault capital"
              class="focus-visible:outline-argon-600 shrink-0 cursor-pointer hover:text-argon-600 focus-visible:outline-2"
              @click="manageVaultCapital"
            >
              <PencilSquareIcon class="size-5" aria-hidden="true" />
            </button>
          </header>
          <div role="figure" aria-label="Underlying vault securitization" class="securitization-figure relative flex min-h-0 grow flex-col">
            <button
              type="button"
              aria-label="Manage vault securitization"
              data-testid="Dashboard.manageVaultCapital()"
              class="focus-visible:outline-argon-600 group flex min-h-0 w-full grow cursor-pointer flex-col items-center justify-center text-left focus-visible:outline-2"
              @click="manageVaultCapital"
            >
              <template v-if="securitizationUsage">
                <svg
                  v-if="vaultingBreakdown.securityMicrogons > 0n"
                  ref="securitizationChartRef"
                  :viewBox="`${-securitizationChartSize.width / 2} ${-securitizationChartSize.height / 2} ${securitizationChartSize.width} ${securitizationChartSize.height}`"
                  class="h-full min-h-0 w-full grow translate-y-2 overflow-visible"
                  aria-label="Securitization allocation"
                >
                  <g>
                    <foreignObject
                      :x="-securitizationChartRadius"
                      :y="-securitizationChartRadius"
                      :width="securitizationChartRadius * 2"
                      :height="securitizationChartRadius * 2"
                      class="pointer-events-none overflow-visible"
                    >
                      <div class="size-full rounded-full bg-white group-hover:shadow-lg" />
                    </foreignObject>
                    <template v-for="slice in securitizationSlices" :key="slice.data.key">
                      <path
                        v-if="slice.data.microgons > 0n"
                        :d="slice.path"
                        :data-securitization-slice="slice.data.key"
                        class="stroke-slate-400"
                        :class="{
                          'fill-yellow-600/30': slice.data.key === 'locked',
                          'fill-yellow-700/15': slice.data.key === 'awaiting',
                          'fill-white [stroke-dasharray:3_3]': slice.data.key === 'available',
                        }"
                      />
                    </template>
                  </g>
                  <g v-for="slice in securitizationSlices" :key="slice.data.key">
                    <polyline :points="slice.connector" class="fill-none stroke-slate-300" />
                    <foreignObject :x="slice.labelX" :y="slice.labelY" :width="slice.labelWidth" height="50" class="overflow-visible">
                      <div
                        :data-testid="
                          {
                            locked: 'Dashboard.securitizationLocked',
                            awaiting: 'Dashboard.securitizationAwaiting',
                            available: 'Dashboard.securitizationAvailable',
                          }[slice.data.key]
                        "
                        class="securitization-detail text-sm leading-tight font-light text-slate-500"
                        :class="{ 'text-right': slice.labelX > 0, 'ml-2': slice.labelX < 0 }"
                      >
                        <span class="whitespace-nowrap">
                          {{ numeral(slice.data.percent).format('0,0.[00]') }}%
                          <template v-if="slice.data.key === 'locked'">Used</template>
                          <template v-else-if="slice.data.key === 'awaiting'">Awaiting</template>
                          <template v-else>Unused</template>
                        </span>
                        <span class="block">
                          ({{ microgonToMoneyNm(slice.data.microgons).formatCurrency(currency.symbol) }})
                        </span>
                      </div>
                    </foreignObject>
                  </g>
                </svg>
                <p v-else class="py-4 text-sm text-slate-500">No Argon securitization has been deposited.</p>
                <p
                  v-if="
                    vaultingBreakdown.securityMicrogons > 0n &&
                    securitizationUsage.lockedMicrogons === 0n &&
                    securitizationUsage.awaitingMicrogons === 0n
                  "
                  class="pb-2 text-center text-sm text-slate-500"
                >
                  None of your securitization is being used
                </p>
              </template>
              <div v-else class="text-sm text-slate-500">Bitcoin value unavailable</div>
            </button>
            <Tooltip v-if="securitizationAlert" asChild>
              <button
                type="button"
                data-testid="Dashboard.securitizationAlert"
                :aria-label="securitizationAlert === 'empty' ? 'No Bitcoin locked' : 'Less than 20% available'"
                class="focus-visible:outline-argon-600 absolute top-3 right-3 rounded-sm bg-yellow-50 text-slate-950 focus-visible:outline-2"
                @click="manageVaultCapital"
              >
                <AlertIcon class="size-6" aria-hidden="true" />
              </button>
              <template #content>
                <template v-if="securitizationAlert === 'empty'">No Bitcoin has been locked in your vault yet.</template>
                <template v-else>
                  Less than 20% of your securitization is available for use. Manage capital to increase your vault’s
                  capacity.
                </template>
              </template>
            </Tooltip>
          </div>
          <div class="securitization-summary absolute top-14 right-4 bottom-2 -mt-4 flex min-h-0 w-2/5 flex-col overflow-y-auto text-right text-slate-500" :style="securitizationSummaryTop === undefined ? undefined : { top: `${securitizationSummaryTop}px` }">
            <p class="shrink-0 pb-2 text-base">
              Securitization determines the size of your vault and therefore its earning potential. You can
              add your own capital or source it through network alliances.
            </p>
            <dl class="grid min-h-0 grow grid-rows-2 divide-y divide-slate-200 border-t border-slate-200 text-base">
              <div class="px-5 py-5">
                <dt class="mb-1">Sourced By You</dt>
                <dd class="text-argon-600 font-bold">
                  {{ microgonToMoneyNm(vaultingBreakdown.securityMicrogons).formatCurrency(currency.symbol, 1_000) }} @ 100% Payout
                </dd>
              </div>
              <Tooltip asChild followCursor content="Feature coming soon!">
                <div tabindex="0" class="cursor-help px-5 py-5">
                  <dt class="mb-1 opacity-70">Sourced By Alliances</dt>
                  <dd class="text-argon-600 font-bold opacity-40">
                    {{ microgonToMoneyNm(0n).formatCurrency(currency.symbol) }} @ 50% Payout
                  </dd>
                </div>
              </Tooltip>
            </dl>
          </div>
        </section>
      </div>
    </div>

    <!-- Overlays -->


    <VaultingCapitalInvestedOverlay v-if="showCapitalInvestedOverlay" :isOpen="true" @close="showCapitalInvestedOverlay = false" />
    <VaultingEarningsOverlay v-if="showEarningsOverlay" :isOpen="true" @close="showEarningsOverlay = false" />
    <VaultingReturnsOverlay v-if="showReturnsOverlay" :isOpen="true" :chart="earningsChart" @close="showReturnsOverlay = false" />

  </div>
</template>

<script lang="ts">
import type { IChartItem } from '../../interfaces/IChartItem.ts';
import type { IVaultFrameRecord } from '../../interfaces/IVaultFrameRecord.ts';
import * as Vue from 'vue';
import Returns from '../../components/Returns.vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import VaultingRevenueChart from '../../components/VaultingRevenueChart.vue';

const currentFrame = Vue.ref<IVaultFrameRecord>({ id: 0, date: '', firstTick: 0 });

dayjs.extend(utc);
const frameRecords = Vue.ref<IVaultFrameRecord[]>([]);
const chartItems = Vue.ref<IChartItem[]>([]);
</script>

<script setup lang="ts">
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { UnitOfMeasurement } from '../../lib/Currency.ts';
import numeral from '../../lib/numeral.ts';
import { getMyVault, getVaults } from '../../stores/vaults.ts';
import { getConfig } from '../../stores/config.ts';
import VaultingCapitalInvestedOverlay from '../../overlays/VaultingCapitalInvestedOverlay.vue';
import VaultingEarningsOverlay from '../../overlays/VaultingEarningsOverlay.vue';
import VaultingReturnsOverlay from '../../overlays/VaultingReturnsOverlay.vue';
import StabilizationAssetAlert from './StabilizationAssetAlert.vue';
import StabilizationAssetChart from './StabilizationAssetChart.vue';
import StabilizationAssetTooltip from './StabilizationAssetTooltip.vue';
import UpstreamIcon from '../../assets/upstream.svg?component';
import StakeIcon from '../../assets/stake.svg?component';
import BondIcon from '../../assets/bond.svg?component';
import BitcoinLiquidIcon from '../../assets/bitcoin-liquid.svg?component';
import type { IAllVaultStats, IVaultFrameStats } from '@argonprotocol/apps-core';
import { TooltipProvider, TooltipRoot, TooltipTrigger, TooltipContent, TooltipArrow } from 'reka-ui';
import { getMainchainClient, getMiningFrames } from '../../stores/mainchain.ts';
import basicEmitter from '../../emitters/basicEmitter.ts';
import { ProfitAnalysis } from '../../lib/ProfitAnalysis.ts';
import { useVaultingAssetBreakdown } from '../../stores/vaultingAssetBreakdown.ts';
import { getArgonBonds } from '../../stores/argonBonds.ts';
import { useFinancials } from '../../stores/financials.ts';
import { ChevronDownIcon, PencilSquareIcon } from '@heroicons/vue/24/outline';
import TreasuryMenu from '../../navigation/TreasuryMenu.vue';
import Tooltip from '../../components/Tooltip.vue';
import AlertIcon from '../../assets/alert.svg?component';
import { arc, pie } from 'd3';
import { useResizeObserver } from '@vueuse/core';
import { useCertificationController } from '../../stores/certificationController.ts';
import { TopTab } from '../../interfaces/IConfig.ts';

dayjs.extend(utc);

const myVault = getMyVault();
const vaults = getVaults();

const config = getConfig();
const currency = getCurrency();
const argonBonds = getArgonBonds();
const financials = useFinancials();

const vaultingBreakdown = useVaultingAssetBreakdown();
const securitizationUsage = Vue.toRef(vaultingBreakdown, 'securitizationUsage');
const controller = useCertificationController();

const securitizationAlert = Vue.computed(() => {
  const vault = myVault.createdVault;
  if (!vault) return;
  if (vault.totalSatoshis === 0n) return 'empty';
  const usage = securitizationUsage.value;
  if (usage && (vault.securitization === 0n || usage.availableMicrogons * 5n < vault.securitization)) {
    return 'low-capacity';
  }
});

const securitizationChartRef = Vue.ref<SVGSVGElement>();
const securitizationChartTop = Vue.ref<number>();
const securitizationChartSize = Vue.reactive({ width: 420, height: 250 });
useResizeObserver(securitizationChartRef, ([{ contentRect, target }]) => {
  if (contentRect.width && contentRect.height) {
    securitizationChartSize.width = contentRect.width;
    securitizationChartSize.height = contentRect.height;
    const panel = target.closest('section')!;
    securitizationChartTop.value =
      target.getBoundingClientRect().top - panel.getBoundingClientRect().top - panel.clientTop;
  }
});

const securitizationChartRadius = Vue.computed(() => {
  const { width, height } = securitizationChartSize;
  const labelWidth = Math.min(108, width / 3);
  return Math.max(0, Math.min((width - labelWidth * 2) / 2 - 8, height / 2 - 16));
});

const securitizationSlices = Vue.computed(() => {
  const usage = securitizationUsage.value;
  if (!usage) return [];

  const slices = [
    { key: 'locked' as const, microgons: usage.lockedMicrogons, percent: usage.lockedPercent },
    { key: 'awaiting' as const, microgons: usage.awaitingMicrogons, percent: usage.awaitingPercent },
    { key: 'available' as const, microgons: usage.availableMicrogons, percent: usage.availablePercent },
  ];
  const arcs = pie<(typeof slices)[number]>()
    .sort(null)
    .value(slice => Number(slice.microgons))
    .endAngle(-2 * Math.PI)(slices);
  const { width, height } = securitizationChartSize;
  const labelWidth = Math.min(108, width / 3);
  const radius = securitizationChartRadius.value;
  const shape = arc<(typeof arcs)[number]>().innerRadius(0).outerRadius(radius);
  const anchor = arc<(typeof arcs)[number]>()
    .innerRadius(radius + 4)
    .outerRadius(radius + 4);
  const labelConnectorOffset = 12;
  const labels = arcs.map(slice => {
    const [x, y] = anchor.centroid(slice);
    return {
      slice,
      x,
      y,
      labelX: x < 0 ? -width / 2 : width / 2 - labelWidth,
      labelY: Math.max(-height / 2 + 8, Math.min(height / 2 - 44, y - labelConnectorOffset)),
    };
  });
  for (const side of [-width / 2, width / 2 - labelWidth]) {
    const column = labels.filter(label => label.labelX === side).sort((a, b) => a.labelY - b.labelY);
    for (let index = 1; index < column.length; index++) {
      column[index].labelY = Math.max(column[index].labelY, column[index - 1].labelY + 52);
    }
    const overflow = Math.max(0, (column.at(-1)?.labelY ?? 0) - (height / 2 - 44));
    for (const label of column) label.labelY -= overflow;
  }
  return labels.map(({ slice, x, y, labelX, labelY }) => {
    const elbowX = x < 0 ? -radius - 6 : radius + 6;
    const labelEdgeX = x < 0 ? -width / 2 + labelWidth + 4 : width / 2 - labelWidth - 4;
    const connectorY = labelY + labelConnectorOffset;
    return {
      ...slice,
      path: shape(slice)!,
      labelX,
      labelY,
      labelWidth,
      connector:
        labelY === y - labelConnectorOffset
          ? `${x},${y} ${labelEdgeX},${y}`
          : `${x},${y} ${elbowX},${y} ${elbowX},${connectorY} ${labelEdgeX},${connectorY}`,
    };
  });
});

const securitizationSummaryTop = Vue.computed(() => {
  if (!securitizationChartRef.value || securitizationChartTop.value === undefined) return;
  if (!securitizationSlices.value.length) return;
  const labelTop = Math.min(...securitizationSlices.value.map(slice => slice.labelY));
  return securitizationChartTop.value + securitizationChartSize.height / 2 + labelTop;
});

const { microgonToMoneyNm, micronotToMoneyNm } = createNumeralHelpers(currency);

const chartStatsByFrame = Vue.shallowRef<Record<number, IVaultFrameStats>>({});
const chartNetworkPoolsByFrame = Vue.shallowRef<NonNullable<IAllVaultStats['networkPoolsByFrame']>>({});

const revenueMicrogons = Vue.computed(() => {
  const group = financials.financialPositionAggregate.groupSummaries.vaulting;
  if (group.state === 'ready' || group.state === 'stale') return group.returnSummary.paidIncome;
});

const showCapitalInvestedOverlay = Vue.ref(false);
const showEarningsOverlay = Vue.ref(false);
const showReturnsOverlay = Vue.ref(false);

const sliderFrameIndex = Vue.computed(() => {
  const lastIndex = Math.max(frameRecords.value.length - 1, 0);
  const selectedIndex = frameRecords.value.findIndex(frame => frame.id === currentFrame.value.id);
  return Math.min(Math.max(selectedIndex >= 0 ? selectedIndex : lastIndex, 0), lastIndex);
});

const earningsChart = Vue.computed(() => ({
  chartItems: chartItems.value,
  frameRecords: frameRecords.value,
  statsByFrame: chartStatsByFrame.value,
  networkPoolsByFrame: chartNetworkPoolsByFrame.value,
  selectedIndex: sliderFrameIndex.value,
}));

function updateSliderFrame(newFrameIndex: number) {
  const lastIndex = Math.max(frameRecords.value.length - 1, 0);
  const nextFrameIndex = Math.min(Math.max(newFrameIndex, 0), lastIndex);
  const nextFrame = frameRecords.value[nextFrameIndex];
  if (!nextFrame) return;

  currentFrame.value = nextFrame;
}

function openVaultEditOverlay(event?: Event) {
  if (event?.target instanceof Element && event.target.closest('a')) return;
  basicEmitter.emit('openVaultSettingsOverlay');
}

async function createBitcoinLiquid() {
  controller.setTab(TopTab.BitcoinLocks);
  await Vue.nextTick();
  basicEmitter.emit('openBitcoinLiquidCreationOverlay', undefined);
}

function manageVaultCapital() {
  basicEmitter.emit('openVaultingArgonCapitalOverlay');
}

const miningFrames = getMiningFrames();

function loadChartData(currentFrameId?: number) {
  const profitAnalysis = new ProfitAnalysis(myVault, miningFrames, argonBonds, currentFrameId);
  profitAnalysis.update();

  chartItems.value = profitAnalysis.items;
  frameRecords.value = profitAnalysis.records;
  const stats = vaults.stats?.vaultsById[myVault.vaultId!] ?? myVault.data.stats;
  chartStatsByFrame.value = Object.fromEntries((stats?.changesByFrame ?? []).map(frame => [frame.frameId, frame]));
  chartNetworkPoolsByFrame.value = vaults.stats?.networkPoolsByFrame ?? {};
  const targetFrameId = currentFrameId ?? currentFrame.value.id;
  currentFrame.value =
    frameRecords.value.find(frame => frame.id === targetFrameId) ?? frameRecords.value.at(-1) ?? currentFrame.value;
}

async function refreshCurrentFrameBonds() {
  if (myVault.vaultId == null || !myVault.createdVault) return;

  const client = await getMainchainClient(false);
  await argonBonds.refreshVault(
    {
      vaultId: myVault.vaultId,
      operatorAddress: myVault.createdVault.operatorAccountId,
      accountId: myVault.walletKeys.vaultingAddress,
      frameId: currentFrame.value.id,
    },
    client,
  );
}

let onFrameSubscription: { unsubscribe: () => void };

Vue.watch(
  () => [myVault.data.stats, vaults.currentState.statsRevision, argonBonds.data.financialRevision] as const,
  () => loadChartData(miningFrames.currentFrameId),
  { deep: true, immediate: true },
);

Vue.onMounted(async () => {
  onFrameSubscription = miningFrames.onFrameId(async frameId => {
    loadChartData(frameId);
    await refreshCurrentFrameBonds();
  });

  const client = await getMainchainClient(false);
  await argonBonds.subscribeGlobal(client);

  await refreshCurrentFrameBonds();
});

Vue.onUnmounted(() => {
  onFrameSubscription?.unsubscribe();
});
</script>

<style scoped>
@reference "../../main.css";

[box] {
  @apply rounded border-[1px] border-slate-400/30 bg-white py-2 shadow;
}

.vaulting-charts {
  grid-template-rows: minmax(min-content, 1fr) minmax(0, 1fr);
}

.securitization-summary {
  container: securitization / size;
}

.securitization-summary p {
  margin-block-end: clamp(var(--spacing), 4cqh, calc(var(--spacing) * 4));
}

.securitization-summary dl > div {
  @apply flex flex-col justify-center;
}

.securitization-figure {
  container: securitization-chart / size;
  /* Retain the former half-row width, accounting for the gap, padding, and borders. */
  width: calc((100% - var(--spacing) * 10 - 2px) / 2);
}

@container securitization-chart (min-height: 12rem) {
  .securitization-detail {
    @apply leading-normal;
  }
}

@container securitization (max-height: 24rem) {
  .securitization-summary p {
    @apply text-sm leading-tight;
  }
  .securitization-summary dl {
    @apply text-xs;
  }
  .securitization-summary dl > div {
    @apply flex-row items-center justify-between gap-x-2 px-0;
    padding-block: clamp(var(--spacing), 2cqh, calc(var(--spacing) * 3));
  }
  .securitization-summary dt {
    @apply mb-0;
  }
  .securitization-summary dd {
    @apply whitespace-nowrap;
  }
}

@container securitization (min-height: 12rem) and (max-height: 24rem) {
  .securitization-summary p {
    @apply text-base leading-normal;
  }
  .securitization-summary dl {
    @apply text-sm;
  }
  .securitization-summary dl > div {
    padding-block: clamp(calc(var(--spacing) * 2), 4cqh, calc(var(--spacing) * 4));
  }
}

@container securitization (min-height: 12rem) and (min-width: 24rem) {
  .securitization-summary dl {
    @apply text-base;
  }
}

@container securitization (min-height: 14rem) {
  .securitization-summary dl > div {
    @apply flex-col items-stretch justify-center;
  }
  .securitization-summary dt {
    @apply mb-1;
  }
}

@container securitization (max-height: 8rem) {
  .securitization-summary p {
    @apply text-xs;
  }
  .securitization-summary dl > div {
    @apply py-px;
  }
}

.asset-alert-action {
  @apply bg-argon-button enabled:hover:bg-argon-button-hover cursor-pointer rounded-md px-3 py-1.5 text-sm font-semibold text-white;
}

[stat-box] {
  @apply text-argon-600 relative flex flex-col items-center justify-center;
  &:hover::before {
    @apply bg-argon-200/10 absolute top-2 right-2 bottom-2 left-2 rounded;
    content: '';
  }
  &[no-padding]:hover::before {
    @apply top-0 right-0 bottom-0 left-0;
  }
  span {
    @apply font-mono text-3xl font-bold;
  }
  label {
    @apply group-hover:text-argon-600/60 mt-1 text-sm text-gray-500;
  }
}

[spinner] {
  @apply h-6 min-h-6 w-6 min-w-6;
  &.active {
    border-radius: 50%;
    border: 10px solid;
    border-color: rgba(166, 0, 212, 0.15) rgba(166, 0, 212, 0.25) rgba(166, 0, 212, 0.35) rgba(166, 0, 212, 0.5);
    animation: rotation 1s linear infinite;
  }
}
</style>
