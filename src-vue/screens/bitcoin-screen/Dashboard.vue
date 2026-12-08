<template>
  <div class="flex min-h-0 grow flex-col">
    <section class="mt-5 flex flex-row items-end gap-x-2 px-9 text-center">
      <div class="w-1/3 border-b border-slate-400/30 py-5">
        <div class="text-argon-600 inline-flex text-5xl font-bold">
          <span>{{ currency.symbol }}</span>
          <FormattedMoney
            :value="totalLiquidSatoshis"
            :unitOfMeasurement="UnitOfMeasurement.Satoshi"
            :hideDecimalsAt="1_000"
          />
        </div>
        <div>Market Value of Liquid BTC</div>
      </div>
      <div class="h-full w-px bg-slate-400/30" />
      <div class="w-1/3 border-b border-slate-400/30 py-5">
        <div class="text-argon-600 inline-flex text-5xl font-bold">
          <FormattedMoney
            v-if="!isSummaryReady || financials.liquidDistributedEarnings !== undefined"
            :isLoaded="isSummaryReady"
            :value="financials.liquidDistributedEarnings ?? 0n"
            :symbol="currency.symbol"
          />
          <span v-else>{{ currency.symbol }}&mdash;</span>
        </div>
        <div>Distributed Earnings</div>
      </div>
      <div class="h-full w-px bg-slate-400/30" />
      <div class="w-1/3 border-b border-slate-400/30 py-5">
        <div class="text-argon-600 text-5xl font-bold">
          <Returns
            :returns="bitcoinSummary.returnSummary"
            :showLabel="false"
            :hideDecimalsAt="1_000"
            decimalFormat="0,0.00"
          />
        </div>
        <div>
          {{ config.returnMetric }}
          <span v-if="bitcoinSummary.returnSummary.isStale">· Updating</span>
          <span v-else-if="bitcoinSummary.returnSummary.availability === 'partial'">· Partial</span>
        </div>
      </div>
    </section>

    <div class="relative flex min-h-0 grow flex-col">
      <div class="flex min-h-0 grow flex-col overflow-y-auto pt-10">
        <div class="flex flex-row items-center px-9 text-slate-800/70">
          <span class="grow">
            You have {{ activeLiquidRows.length }} active liquid{{ activeLiquidRows.length === 1 ? '' : 's' }}...
            <template v-if="pendingLiquidRows.length">· {{ pendingLiquidRows.length }} creating</template>
          </span>
          <div class="flex flex-row items-stretch gap-x-3">
            <span class="relative">
              <button
                data-testid="Dashboard.openCreateLiquid()"
                class="text-argon-600 relative cursor-pointer"
                @click="basicEmitter.emit('openBitcoinLiquidCreationOverlay', undefined)"
              >
                Create Liquid
              </button>
              <ArrowCalloutButton
                v-if="controller.bitcoinGuideStep === 'liquid' && !basics.overlayIsOpen"
                guidance="Create a liquid from the Bitcoin in your wallet."
                class="absolute right-0 bottom-full z-50 mb-3"
                :showArrow="false"
              />
            </span>
            <div class="w-px bg-slate-400/50" />
            <a
              class="text-argon-600 cursor-pointer whitespace-nowrap"
              :href="`${NetworkConfig.websiteHost}/docs/assets-and-entities/bitcoin-locks`"
              target="_blank"
            >
              View Docs
            </a>
          </div>
        </div>

        <section class="mt-4 flex grow flex-col gap-y-3 px-9 pb-10">
          <article
            v-for="(liquid, index) in pendingLiquidRows"
            :key="liquid.liquidId"
            :data-testid="`PendingBitcoinLiquid-${liquid.liquidId}`"
            class="flex cursor-pointer flex-row items-center gap-2.5 rounded border-[1.5px] border-dashed border-slate-900/30 bg-white px-3.5 py-2 hover:bg-slate-50/50"
            @click="openPendingLiquidDetails(liquid)"
          >
            <BitcoinLiquidIcon class="text-argon-600/60 size-20 animate-spin opacity-50" />
            <div class="grow pl-2">
              <div class="flex flex-row items-center gap-2 pt-3 pb-2 text-slate-800">
                <span class="grow text-lg font-semibold" :class="liquid.error ? 'text-amber-700' : ''">
                  {{ satToBtcNm(liquid.satoshis).format('0,0.[0000]') }} BTC Liquid
                  {{ liquid.error ? 'Needs Attention' : 'Is Being Created' }}
                </span>
                <WalletGuideAnchor
                  :open="controller.bitcoinGuideStep === 'pending' && index === 0 && !basics.overlayIsOpen"
                  side="left"
                  :guidance="
                    liquid.error
                      ? 'Open this Liquid to review the error and continue.'
                      : 'Open this Liquid to watch its progress.'
                  "
                >
                  <button
                    class="border-argon-800/50 text-argon-600 hover:bg-argon-700 cursor-pointer rounded-md border px-4 py-0.5 font-semibold whitespace-nowrap hover:text-white hover:shadow-lg"
                    @click.stop="openPendingLiquidDetails(liquid)"
                  >
                    {{ liquid.error ? 'Review' : 'View Progress' }}
                  </button>
                </WalletGuideAnchor>
              </div>
              <div v-if="liquid.error" class="border-t border-slate-400/30 pt-3 pb-3 text-sm text-amber-700">
                {{ liquid.error }}
              </div>
              <div v-else class="border-t border-slate-400/30 pt-3 pb-3">
                <ProgressBar :progress="liquid.progressPct" class="h-8" />
              </div>
            </div>
          </article>

          <article
            v-for="liquid in activeLiquidRows"
            :key="liquid.model.liquidId"
            class="flex cursor-pointer flex-row items-center gap-2.5 rounded border border-slate-900/30 bg-white px-3.5 py-2 shadow hover:bg-slate-50"
            @click="openLiquidDetails(liquid)"
          >
            <BitcoinLiquidIcon class="text-argon-600/60 size-20" />
            <div
              :data-testid="`BitcoinLiquid.active-${liquid.model.liquidId}`"
              class="liquid-row-content min-w-0 grow pl-2"
            >
              <div class="flex flex-row items-center gap-2 pt-3 pb-2 text-slate-800">
                <span class="shrink-0 text-lg font-semibold">
                  {{ satToBtcNm(liquid.model.satoshis).format('0,0.[0000]') }} BTC Liquid
                </span>
                <span v-if="liquid.model.history[0]?.blockTime" class="liquid-created-at shrink-0 font-light">
                  created {{ dayjs(liquid.model.history[0].blockTime).fromNow() }}
                </span>
                <span
                  v-if="liquid.model.history[0]?.blockTime && liquid.sourceLabel"
                  class="liquid-created-at shrink-0 font-light text-slate-400"
                >
                  ·
                </span>
                <span v-if="liquid.sourceLabel" class="shrink-0 font-light text-slate-500">
                  {{ liquid.sourceLabel }}
                </span>
                <div class="flex grow flex-row items-center justify-end gap-x-2 text-right">
                  <span v-if="isRatchetPending(liquid.model.liquidId)" class="font-semibold text-slate-500">
                    Ratcheting... &middot;
                  </span>
                  <span v-else-if="liquid.ratchet.isAvailable" class="text-argon-600 font-semibold">
                    Ratchet @ {{ liquid.ratchet.percent > 0 ? '+' : ''
                    }}{{ numeral(liquid.ratchet.percent).format('0,0.[00]') }}% &middot;
                  </span>
                  <span class="font-semibold whitespace-nowrap text-slate-500">
                    {{ currency.symbol }}{{ microgonToMoneyNm(liquid.repaymentAmount).format('0,0.00') }} to close
                  </span>
                </div>
              </div>
              <div
                class="flex flex-row items-stretch border-t border-slate-400/30 pt-3 pb-3 whitespace-nowrap text-slate-500"
              >
                <span>
                  <span :data-testid="`BitcoinLiquid.grantedLiquidity-${liquid.model.liquidId}`">
                    {{ currency.symbol }}{{ microgonToMoneyNm(liquid.grantedLiquidity).format('0,0.00') }}
                    liquidity
                  </span>
                  <span v-if="liquid.model.pendingLiquidity" class="ml-1 text-slate-400">
                    ({{ currency.symbol
                    }}{{ microgonToMoneyNm(liquid.model.pendingLiquidity).format('0,0.00') }} pending mint)
                  </span>
                </span>
                <div class="flex grow flex-row items-stretch justify-center">
                  <span class="h-full w-px bg-slate-400/50" />
                </div>
                <span>
                  <template v-if="liquid.position?.totalFees !== undefined">
                    {{ currency.symbol }}{{ microgonToMoneyNm(liquid.position.totalFees).format('0,0.00') }} fees
                  </template>
                  <template v-else>&mdash; fees</template>
                </span>
                <div class="flex grow flex-row items-stretch justify-center">
                  <span class="h-full w-px bg-slate-400/50" />
                </div>
                <span class="pr-1">
                  <Returns :returns="liquid.returns" />
                </span>
              </div>
            </div>
          </article>

          <div
            v-if="!activeLiquidRows.length && !pendingLiquidRows.length"
            class="rounded-lg border border-dashed border-slate-300 px-6 py-12 text-center"
          >
            <div class="text-lg font-semibold text-slate-700">
              {{ closedLiquidRows.length ? 'No active Bitcoin Liquids' : 'No Bitcoin Liquids yet' }}
            </div>
            <div class="mt-1 text-slate-500">Create a Liquid from unallocated Bitcoin in your wallet.</div>
          </div>

          <details v-if="closedLiquidRows.length" class="group mt-5">
            <summary class="flex cursor-pointer list-none items-center gap-2 px-1 text-slate-400">
              {{ closedLiquidRows.length }} Bitcoin Liquid{{ closedLiquidRows.length === 1 ? '' : 's' }}
              {{ closedLiquidRows.length === 1 ? 'has' : 'have' }} been archived
              <ChevronDownIcon class="size-4 self-center text-slate-400 transition-transform group-open:rotate-180" />
            </summary>
            <article
              v-for="liquid in closedLiquidRows"
              :key="liquid.model.liquidId"
              class="mt-3 flex cursor-pointer flex-row items-center gap-2.5 rounded border border-slate-900/20 bg-slate-50 px-3.5 py-2 opacity-60 hover:opacity-80"
              @click="openLiquidDetails(liquid)"
            >
              <BitcoinLiquidIcon class="text-argon-600/60 size-20" />
              <div
                :data-testid="`BitcoinLiquid.archived-${liquid.model.liquidId}`"
                class="liquid-row-content min-w-0 grow pl-2"
              >
                <div class="flex flex-row items-center gap-2 pt-3 pb-2 text-slate-800">
                  <span class="shrink-0 text-lg font-semibold">
                    {{ satToBtcNm(liquid.model.originalSatoshis).format('0,0.[0000]') }} BTC Liquid
                  </span>
                  <span v-if="liquid.model.closedAt" class="liquid-created-at shrink-0 font-light">
                    closed {{ dayjs(liquid.model.closedAt).fromNow() }}
                  </span>
                  <span
                    v-if="liquid.model.closedAt && liquid.sourceLabel"
                    class="liquid-created-at shrink-0 font-light text-slate-400"
                  >
                    ·
                  </span>
                  <span v-if="liquid.sourceLabel" class="shrink-0 font-light text-slate-500">
                    {{ liquid.sourceLabel }}
                  </span>
                  <span class="ml-auto font-semibold text-slate-500">Archived</span>
                </div>
                <div
                  class="flex flex-row items-stretch border-t border-slate-400/30 pt-3 pb-3 whitespace-nowrap text-slate-500"
                >
                  <!-- prettier-ignore -->
                  <span
                  v-if="liquid.position?.performanceEndingCapital !== undefined && liquid.position.investedCost !== undefined"
                  class="tabular-nums"
                >
                  {{ currency.symbol
                  }}{{
                    microgonToMoneyNm(
                      liquid.position.performanceEndingCapital - liquid.position.investedCost,
                    ).format('0,0.00')
                  }}
                  profit
                </span>
                  <span v-else>Profit unavailable</span>
                  <div class="flex grow flex-row items-stretch justify-center">
                    <span class="h-full w-px bg-slate-400/50" />
                  </div>
                  <span class="tabular-nums">
                    <template v-if="liquid.position?.cosignerGuaranteeCost !== undefined">
                      {{ currency.symbol
                      }}{{ microgonToMoneyNm(liquid.position.cosignerGuaranteeCost).format('0,0.00') }} securitization
                      fees
                    </template>
                    <template v-else>Securitization fees unavailable</template>
                  </span>
                  <div class="flex grow flex-row items-stretch justify-center">
                    <span class="h-full w-px bg-slate-400/50" />
                  </div>
                  <span class="tabular-nums">
                    <template v-if="liquid.position?.transactionFees !== undefined">
                      {{ currency.symbol }}{{ microgonToMoneyNm(liquid.position.transactionFees).format('0,0.00') }}
                      transaction fees
                    </template>
                    <template v-else>Transaction fees unavailable</template>
                  </span>
                  <div class="flex grow flex-row items-stretch justify-center">
                    <span class="h-full w-px bg-slate-400/50" />
                  </div>
                  <span class="pr-1 tabular-nums">
                    <Returns :returns="liquid.returns" />
                  </span>
                </div>
              </div>
            </article>
          </details>

          <div v-if="remainingFeeWaiver" class="self-end text-right text-sm text-slate-600">
            Your fee waiver from {{ remainingFeeWaiver.provider }} has {{ remainingFeeWaiver.amount }} remaining ·
            expires in {{ remainingFeeWaiver.timeRemaining }}
          </div>
        </section>

        <div class="relative px-0.5 pb-0.5">
          <img src="/treasury-footers/bitcoin-locks.png" class="w-full opacity-50" />
        </div>
      </div>
      <div class="absolute top-0 left-0 h-10 w-full bg-linear-to-b from-white to-transparent" />
    </div>
  </div>

  <StabilizerBuyOverlay v-if="liquidView" :initialView="liquidView" @close="selectedLiquidId = undefined" />
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import Returns from '../../components/Returns.vue';
import { calculatePositionReturn } from '../../lib/financials/index.ts';
import { ChevronDownIcon } from '@heroicons/vue/24/outline';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { bigIntMax, NetworkConfig, SATOSHIS_PER_BITCOIN, UnitOfMeasurement } from '@argonprotocol/apps-core';

import BitcoinLiquidIcon from '../../assets/bitcoin-liquid.svg?component';
import FormattedMoney from '../../components/FormattedMoney.vue';
import ArrowCalloutButton from '../../components/ArrowCalloutButton.vue';
import WalletGuideAnchor from '../../wallets/components/WalletGuideAnchor.vue';
import { useBasics } from '../../stores/basics.ts';
import { useCertificationController } from '../../stores/certificationController.ts';
import ProgressBar from '../../components/ProgressBar.vue';
import basicEmitter from '../../emitters/basicEmitter.ts';
import numeral, { createNumeralHelpers } from '../../lib/numeral.ts';
import type { BitcoinLiquid } from '../../lib/BitcoinLiquid.ts';
import { getTransactionFailureMessage } from '../../lib/TransactionInfo.ts';
import type { IBitcoinLockSummary } from '../../interfaces/IBitcoinLockSummary.ts';
import type { IBitcoinLiquidFinancialPosition } from '../../interfaces/IFinancialPosition.ts';
import { getBitcoinFissions, getBitcoinLockCoupons, getBitcoinTransactionOperations } from '../../stores/bitcoin.ts';
import { getConfig } from '../../stores/config.ts';
import { getCurrency } from '../../stores/currency.ts';
import { useFinancials } from '../../stores/financials.ts';
import { getMyVault, getVaults } from '../../stores/vaults.ts';
import StabilizerBuyOverlay, { type StabilizerBuyView } from '../../overlays/StabilizerBuyOverlay.vue';

type LiquidDisplay = {
  model: BitcoinLiquid;
  position?: IBitcoinLiquidFinancialPosition;
  returns?: ReturnType<typeof calculatePositionReturn>;
  grantedLiquidity: bigint;
  repaymentAmount: bigint;
  ratchet: ReturnType<BitcoinLiquid['getRatchetStatus']>;
  lockSummaries: IBitcoinLockSummary[];
  sourceLabel?: string;
};

type PendingLiquidDisplay = {
  liquidId: number;
  satoshis: bigint;
  progressPct: number;
  error?: string;
};

dayjs.extend(relativeTime);

const currency = getCurrency();
const config = getConfig();
const financials = useFinancials();
const bitcoinSummary = Vue.computed(() => financials.financialPositionAggregate.groupSummaries.bitcoin);
const isSummaryReady = Vue.computed(
  () => bitcoinSummary.value.state === 'ready' || bitcoinSummary.value.state === 'stale',
);
const basics = useBasics();
const controller = useCertificationController();
const myVault = getMyVault();
const vaults = getVaults();
const bitcoinFissions = getBitcoinFissions();
const { bitcoinLiquidCreate, bitcoinLiquidRatchet } = getBitcoinTransactionOperations();
const selectedLiquidId = Vue.ref<number>();
const bitcoinLockCoupons = getBitcoinLockCoupons();
const { microgonToArgonNm, microgonToMoneyNm, satToBtcNm } = createNumeralHelpers(currency);
const now = Vue.ref(Date.now());

const activeFissions = Vue.computed(() => bitcoinFissions.getAll());
const pendingLiquidCreateTxInfos = Vue.computed(() => bitcoinLiquidCreate.getPendingLiquidTxInfos());
const totalLiquidSatoshis = Vue.computed(() =>
  activeFissions.value.reduce((total, fission) => total + fission.satoshis, 0n),
);

const liquidRows = Vue.computed<LiquidDisplay[]>(() =>
  bitcoinFissions
    .getLiquids()
    .toSorted((left, right) => right.liquidId - left.liquidId)
    .map(liquid => {
      const financialPosition = financials.financialPositionAggregate.groupSummaries.bitcoin.positions.find(
        (position): position is IBitcoinLiquidFinancialPosition =>
          position.kind === 'bitcoin-liquid' && position.liquidId === liquid.liquidId,
      );
      const historicalLiquidity =
        (financialPosition?.receivedLiquidity ?? 0n) + (financialPosition?.pendingLiquidity ?? 0n);
      // Incomplete history cannot reduce the current grant retained on chain.
      const grantedLiquidity = bigIntMax(historicalLiquidity, liquid.liquidityPromised);

      const lockSummaries: IBitcoinLockSummary[] = [];
      const includedLockIds = new Set<number>();
      const currentRate = currency.priceIndex.btcUsdPrice
        ? currency.priceIndex.getSatoshiPriceInTargetMicrogons(SATOSHIS_PER_BITCOIN)
        : undefined;

      for (const fission of liquid.fissions) {
        const lockSummary = financials.bitcoinLockDisplayRecords.find(summary => summary.lockId === fission.lockId);
        if (!lockSummary?.satoshis) continue;

        if (!includedLockIds.has(fission.lockId)) {
          lockSummaries.push(lockSummary);
          includedLockIds.add(fission.lockId);
        }
      }

      const vaultNames = [
        ...new Set(
          lockSummaries.map(summary => {
            const vaultId = summary.record.vaultId;
            return vaultId === myVault.vaultId
              ? 'Yours'
              : (vaults.operatorNamesByVaultId[vaultId] ??
                  (config.upstreamOperator?.vaultId === vaultId ? config.upstreamOperator.name : undefined) ??
                  `#${vaultId}`);
          }),
        ),
      ];
      let sourceLabel: string | undefined;
      if (vaultNames.length === 1) sourceLabel = `Vault: ${vaultNames[0]}`;
      else if (vaultNames.length > 1) sourceLabel = `${vaultNames.length} Vaults`;

      return {
        model: liquid,
        position: financialPosition,
        returns: calculatePositionReturn(
          financialPosition ? [financialPosition] : [],
          financials.financialPositionAggregate.groupSummaries.bitcoin,
        ),
        grantedLiquidity,
        repaymentAmount: liquid.getRepaymentAmount(currency.priceIndex),
        ratchet:
          currentRate === undefined
            ? { percent: 0, isAvailable: false }
            : liquid.getRatchetStatus({
                microgonsAtTargetPerBtc: currentRate,
                minimumRatchetPercent: bitcoinFissions.data.minimumRatchetPercent,
              }),
        lockSummaries,
        sourceLabel,
      };
    }),
);
const activeLiquidRows = Vue.computed(() => liquidRows.value.filter(liquid => !liquid.model.isClosed));
const closedLiquidRows = Vue.computed(() => liquidRows.value.filter(liquid => liquid.model.isClosed));
const pendingLiquidRows = Vue.computed<PendingLiquidDisplay[]>(() => {
  const txInfoByLiquidId = new Map(
    pendingLiquidCreateTxInfos.value.map(txInfo => [txInfo.tx.metadataJson.liquidId, txInfo]),
  );

  return bitcoinFissions
    .getPendingLiquids()
    .map(liquid => {
      const txInfo = txInfoByLiquidId.get(liquid.liquidId);
      return {
        liquidId: liquid.liquidId,
        satoshis: liquid.satoshis,
        progressPct: txInfo?.getStatus().progressPct ?? 0,
        error: getTransactionFailureMessage(txInfo),
      };
    })
    .toSorted((left, right) => right.liquidId - left.liquidId);
});
const liquidView = Vue.computed<StabilizerBuyView | undefined>(() => {
  if (selectedLiquidId.value === undefined) return;
  return { type: 'liquid', liquidId: selectedLiquidId.value };
});

const remainingFeeWaiver = Vue.computed(() => {
  const coupon = bitcoinLockCoupons.currentCoupon;
  const remainingMicrogons = coupon?.remainingFeeCreditMicrogons;
  const expiresAt = coupon?.expiresAt ? new Date(coupon.expiresAt).getTime() : 0;
  if (!remainingMicrogons || remainingMicrogons <= 0n || expiresAt <= now.value) return;

  return {
    amount: `${currency.recordsByKey[UnitOfMeasurement.ARGN].symbol}${microgonToArgonNm(remainingMicrogons).format('0,0.00')}`,
    provider: config.upstreamOperator?.name || 'your upstream operator',
    timeRemaining: dayjs(expiresAt).from(now.value, true),
  };
});

function openLiquidDetails(liquid: LiquidDisplay): void {
  selectedLiquidId.value = liquid.model.liquidId;
}

function openPendingLiquidDetails(liquid: PendingLiquidDisplay): void {
  basicEmitter.emit('openBitcoinLiquidCreationOverlay', { liquidId: liquid.liquidId });
}

function isRatchetPending(liquidId: number): boolean {
  return !!bitcoinLiquidRatchet.getPendingRatchetTxInfo(liquidId);
}

let feeWaiverCountdownInterval: ReturnType<typeof setInterval> | undefined;

Vue.onMounted(() => {
  feeWaiverCountdownInterval = setInterval(() => {
    now.value = Date.now();
  }, 60e3);
  void bitcoinLockCoupons.refresh().catch(error => {
    console.error('Unable to refresh Bitcoin lock coupons', error);
  });
  void bitcoinFissions.refreshCurrent().catch(error => {
    console.error('Unable to refresh current Bitcoin Liquid state', error);
  });
});

Vue.onUnmounted(() => {
  clearInterval(feeWaiverCountdownInterval);
});
</script>

<style scoped>
.liquid-row-content {
  container-type: inline-size;
}

@container (max-width: 48rem) {
  .liquid-created-at {
    display: none;
  }
}
</style>
