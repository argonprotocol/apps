<template>
  <template v-if="miningResult">
    <span v-if="!miningResult.seatCountWon">No seats won</span>
    <template v-else>
      <span class="block whitespace-nowrap">
        <FormattedMoney :microgons="miningResult.microgonsBidPerSeat" fixedCurrency="ARGN" symbol="" />
        ARGN / seat
      </span>
      <span class="block font-sans text-xs text-slate-500">
        {{ miningResult.seatCountWon }} {{ miningResult.seatCountWon === 1 ? 'seat' : 'seats' }} won · average
      </span>
    </template>
  </template>
  <span v-else-if="!Object.keys(amounts).length">--</span>
  <template v-else>
    <template v-for="(amount, token) in amounts" :key="token">
      <span v-if="amount !== undefined" class="block whitespace-nowrap">
        <template v-if="perSeat && (!ranges?.[token] || ranges[token].minimum === ranges[token].maximum)">
          Up to&nbsp;
        </template>
        <template v-if="token === MoveToken.ARGN">
          <FormattedMoney :microgons="ranges?.ARGN?.minimum ?? amount" fixedCurrency="ARGN" symbol="" />
          <template v-if="ranges?.ARGN && ranges.ARGN.maximum !== ranges.ARGN.minimum">
            –
            <FormattedMoney :microgons="ranges.ARGN.maximum" fixedCurrency="ARGN" symbol="" />
          </template>
        </template>
        <template v-else-if="token === MoveToken.ARGNOT">
          <FormattedMoney :micronots="ranges?.ARGNOT?.minimum ?? amount" fixedCurrency="ARGNOT" symbol="" />
          <template v-if="ranges?.ARGNOT && ranges.ARGNOT.maximum !== ranges.ARGNOT.minimum">
            –
            <FormattedMoney :micronots="ranges.ARGNOT.maximum" fixedCurrency="ARGNOT" symbol="" />
          </template>
        </template>
        <template v-else>
          <FormattedMoney :satoshis="ranges?.BTC?.minimum ?? amount" fixedCurrency="BTC" symbol="" />
          <template v-if="ranges?.BTC && ranges.BTC.maximum !== ranges.BTC.minimum">
            –
            <FormattedMoney :satoshis="ranges.BTC.maximum" fixedCurrency="BTC" symbol="" />
          </template>
        </template>
        {{ token }}
        <template v-if="perSeat">/ seat</template>
        <template v-else-if="coverage">covered</template>
      </span>
    </template>
  </template>
</template>

<script setup lang="ts">
import { MoveToken } from '@argonprotocol/apps-core';
import type { ITransactionAmountRange } from '../../lib/TransactionDetails.ts';
import FormattedMoney from '../../components/FormattedMoney.vue';
import type { IMiningCohortFinancialRecord } from '../../interfaces/db/ICohortFrameRecord.ts';

defineProps<{
  amounts: Partial<Record<MoveToken, bigint>>;
  ranges?: Partial<Record<MoveToken, ITransactionAmountRange>>;
  perSeat?: boolean;
  coverage?: boolean;
  miningResult?: Pick<IMiningCohortFinancialRecord, 'id' | 'seatCountWon' | 'microgonsBidPerSeat'>;
}>();
</script>
