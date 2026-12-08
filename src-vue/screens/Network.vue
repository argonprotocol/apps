<!-- prettier-ignore -->
<template>
  <div class="flex h-full grow flex-col justify-stretch">
    <section box class="grow flex flex-col p-3  overflow-y-scroll">

      <div StatWrapper class="w-full flex flex-col h-full border-b border-slate-400/50">
        <span>{{ currency.symbol }}{{ data.totalMarketValueMicrogons !== undefined ? microgonToMoneyNm(data.totalMarketValueMicrogons).format('0,0') : '---' }}</span>
        <label>Current Global Market Value of Network</label>
      </div>

      <div StatsGrid class="mt-2 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 w-full grow gap-2">

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <Returns :metric="returnMetric" :returns="data.miningReturns" :showLabel="false" />
          <label v-if="miningStats.isUpdating">
            Calculating Mining {{ returnMetric }}<template v-if="miningStats.frameProgress.total > 0"> ({{ miningStats.frameProgress.completed }}/{{ miningStats.frameProgress.total }})</template>
          </label>
          <label v-else>Mining {{ returnMetric }}</label>
          <p v-if="!miningStats.isUpdating && miningStats.error" class="mt-2 text-sm font-light">
            Calculation interrupted.
            <button class="cursor-pointer underline" @click="retryMiningReturns">Retry</button>
          </p>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <Returns :metric="returnMetric" :returns="data.vaultingReturns" :showLabel="false" />
          <label>Vaulting {{ returnMetric }}</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <Returns :metric="returnMetric" :returns="data.bitcoinReturns" :showLabel="false" />
          <label>Bitcoin Liquid {{ returnMetric }}</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <Returns :metric="returnMetric" :returns="data.argonBondsReturns" :showLabel="false" />
          <label>Argon Bonds {{ returnMetric }}</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <Returns :metric="returnMetric" :returns="data.argonotStakingReturns" :showLabel="false" />
          <label>Argonot Stakes {{ returnMetric }}</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span>{{ microgonsInCirculation !== undefined ? microgonToArgonNm(microgonsInCirculation).format('0,0') : '---' }}</span>
          <label>Argons In Circulation</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span>{{ micronotsInCirculation !== undefined ? micronotToArgonotNm(micronotsInCirculation).format('0,0') : '---'}}</span>
          <label>Argonots In Circulation</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span>{{ data.restabilizationLeverage ?? '---' }} <span class="text-xl font-semibold lg:text-2xl">TO</span> {{ data.restabilizationLeverage !== undefined ? '1' : '--'}}</span>
          <label>Restabilization <span class="hidden md:inline">Capacity</span></label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span>
            {{ currency.symbol }}{{ data.mining.activeBidCosts !== undefined ? microgonToMoneyNm(data.mining.activeBidCosts).format('0,0.00') : '---' }}
          </span>
          <label>Mining Expenses</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span>
            {{ currency.symbol }}{{
              data.mining.activeBlockRewards !== undefined ? microgonToMoneyNm(data.mining.activeBlockRewards).format('0,0.00') : '---'
            }}
          </span>
          <label class="whitespace-nowrap">
            Mining Revenue<template v-if="miningStats.frameProgress.total > 0 && miningStats.isUpdating"> ({{ miningStats.frameProgress.completed }}/{{ miningStats.frameProgress.total }})</template>
          </label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span>{{ data.vaulting.bitcoinLocked !== undefined ? numeral(data.vaulting.bitcoinLocked).format('0,0.[00000]') : '---' }}</span>
          <label>Bitcoin In Vaults</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span class="block md:hidden">{{ currency.symbol }}{{ data.pricePerBitcoin !== undefined ? numeral(data.pricePerBitcoin).format('0,0') : '---'}}</span>
          <span class="hidden md:block">{{ currency.symbol }}{{ data.pricePerBitcoin !== undefined ? numeral(data.pricePerBitcoin).formatIfElse('<1_000', '0,0.00', '0,0') : '---.--'}}</span>
          <label>Price Per Bitcoin</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
            <span>
              {{ currentBlockNumber !== undefined ? numeral(currentBlockNumber).format('0,0') : '---' }}
            </span>
          <label>Mined Blocks</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span>{{ data.vaulting.count !== undefined ? data.vaulting.count : '---' }}</span>
          <label>Active Vaults</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
            <span>
              {{ currency.symbol }}{{ data.vaulting.microgonValueInVaults !== undefined ? microgonToMoneyNm(data.vaulting.microgonValueInVaults).format('0,0.00') : '---' }}
            </span>
          <label>Total Value In Vaults</label>
        </div>

        <div StatWrapper class="flex flex-col h-full border-b border-slate-400/50">
          <span>{{ data.mining.activeSeatCount ?? '---' }}</span>
          <label>Active Mining Seats</label>
        </div>
      </div>

      <TokenPrices />
    </section>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import Returns from '../components/Returns.vue';
import TokenPrices from './network-screen/TokenPrices.vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import { calculateRestabilizationLeverage } from '@argonprotocol/apps-core';
import { getCurrency } from '../stores/currency.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { useMiningStats } from '../stores/miningStats.ts';
import { useVaultingStats } from '../stores/vaultingStats.ts';
import { getVaults } from '../stores/vaults.ts';
import { getConfig } from '../stores/config.ts';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import { UnitOfMeasurement } from '../lib/Currency.ts';

dayjs.extend(utc);

const config = getConfig();
const returnMetric = Vue.computed(() => (config.returnMetric === 'RTD' ? 'APR' : config.returnMetric));

const miningStats = useMiningStats();
const vaultingStats = useVaultingStats();
const currency = getCurrency();

const { microgonToMoneyNm, microgonToArgonNm, micronotToArgonotNm } = createNumeralHelpers(currency);

const currentBlockNumber = Vue.ref<number>();
const microgonsInCirculation = Vue.ref<bigint>();
const micronotsInCirculation = Vue.ref<bigint>();

const data = Vue.computed(() => {
  const microgonValueOfArgonots = currency.convertMicronotTo(
    micronotsInCirculation.value ?? 0n,
    UnitOfMeasurement.Microgon,
  );
  const totalEconomicValue = (microgonsInCirculation.value ?? 0n) + microgonValueOfArgonots;
  const currencyPerUsd = currency.isLoaded ? currency.convertMicrogonTo(currency.microgonsPer.USD, currency.key) : 0;
  const restabilizationLeverage = calculateRestabilizationLeverage({
    argonBurnCapacity: vaultingStats.argonBurnCapacity,
    microgonsInCirculation: microgonsInCirculation.value ?? 0n,
  });
  let miningRevenue: bigint | undefined;
  if (miningStats.averageAPY !== undefined) miningRevenue = miningStats.activeBlockRewards;

  return {
    totalMarketValueMicrogons:
      currency.isLoaded && microgonsInCirculation.value !== undefined && micronotsInCirculation.value !== undefined
        ? totalEconomicValue
        : undefined,
    miningReturns: { apr: miningStats.averageAPR, apy: miningStats.averageAPY },
    vaultingReturns: vaultingStats.isLoaded
      ? { apr: vaultingStats.averageAPR, apy: vaultingStats.averageAPY }
      : undefined,
    bitcoinReturns: { apr: vaultingStats.bitcoinAPR, apy: vaultingStats.bitcoinAPY },
    argonBondsReturns: { apr: vaultingStats.argonBondsAPR, apy: vaultingStats.argonBondsAPY },
    argonotStakingReturns: vaultingStats.isLoaded
      ? { apr: vaultingStats.argonotStakingAPR, apy: vaultingStats.argonotStakingAPY }
      : undefined,
    pricePerBitcoin: currency.isLoaded
      ? currency.priceIndex.btcUsdPrice?.multipliedBy(currencyPerUsd).toNumber()
      : undefined,
    restabilizationLeverage:
      vaultingStats.isLoaded && microgonsInCirculation.value !== undefined ? restabilizationLeverage : undefined,
    mining: {
      activeSeatCount: miningStats.hasCurrentStats ? miningStats.activeMiningSeatCount : undefined,
      activeBidCosts: currency.isLoaded && miningStats.hasCurrentStats ? miningStats.activeBidCosts : undefined,
      activeBlockRewards: currency.isLoaded ? miningRevenue : undefined,
    },
    vaulting: {
      count: vaultingStats.isLoaded ? vaultingStats.vaultCount : undefined,
      microgonValueInVaults:
        currency.isLoaded && vaultingStats.isLoaded ? vaultingStats.microgonValueInVaults : undefined,
      bitcoinLocked: vaultingStats.isLoaded ? vaultingStats.bitcoinLocked : undefined,
    },
  };
});

async function retryMiningReturns() {
  await miningStats.update(true).catch(error => console.warn('[Network] Unable to refresh mining statistics', error));
}

async function loadData() {
  void miningStats.update().catch(error => console.warn('[Network] Unable to refresh mining statistics', error));
  void vaultingStats
    .update()
    .then(() => getVaults().updateRevenue())
    .then(() => vaultingStats.update())
    .catch(error => console.warn('[Network] Unable to refresh vaulting statistics', error));

  try {
    await currency.load();
    const client = await getMainchainClient(false);
    const [blockNumber, microgons, micronots] = await Promise.all([
      client.query.system.number(),
      currency.fetchMicrogonsInCirculation(client),
      currency.fetchMicronotsInCirculation(),
    ]);

    currentBlockNumber.value = blockNumber;
    microgonsInCirculation.value = microgons;
    micronotsInCirculation.value = micronots;
  } catch (error) {
    console.error('[Network] Unable to load live network statistics', error);
  }
}

Vue.onMounted(loadData);
</script>

<style scoped>
@reference "../main.css";

[box] {
  @apply h-full rounded border-[1px] border-slate-400/30 bg-white shadow;
}

[StatsGrid] > [StatWrapper] {
  @apply sm:border-r-slate-500/30 sm:odd:border-r xl:border-r;

  &:nth-child(4n) {
    @apply xl:border-r-0;
  }
}

[StatWrapper] {
  @apply flex min-w-0 flex-col items-center justify-center px-3 py-6 text-slate-800/70 sm:py-8 lg:py-10 xl:py-12;
  /* rounded border border-slate-500/20 bg-white/90 shadow-md */

  & > span {
    @apply max-w-full text-center text-3xl leading-none font-bold break-words sm:text-4xl;
  }

  label {
    @apply mt-2 px-2 text-center text-sm leading-snug font-light sm:text-base;
  }
}
</style>
