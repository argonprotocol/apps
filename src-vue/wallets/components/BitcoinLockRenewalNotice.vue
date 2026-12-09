<template>
  <CountdownClock :time="dayjs(notice.actionDueAt)" v-slot="{ days, isFinished }">
    <button
      v-bind="$attrs"
      type="button"
      class="mb-3 flex w-full cursor-pointer items-center gap-3 rounded-md border border-l-4 bg-white px-3 py-3 text-left text-sm text-slate-700"
      :class="days < 2 ? 'border-argon-error hover:bg-argon-error/5' : 'border-amber-300 hover:bg-amber-50'"
      @click="basicEmitter.emit('openBitcoinLockRenewal', notice.lock)"
    >
      <AlertIcon class="size-5 shrink-0" :class="days < 2 ? 'text-argon-error' : 'text-amber-700'" />
      <span class="min-w-0 grow">
        <strong class="block text-slate-800">
          {{ currency.symbol }}{{ satToMoneyNm(notice.lock.fundedSatoshis).format('0,0.00') }} in Bitcoin at risk
        </strong>
        <span class="mt-0.5 block text-xs">
          {{ satToBtcNm(notice.lock.fundedSatoshis).format('0,0.[00000000]') }} BTC ·
          <template v-if="isFinished">Renewal deadline passed</template>
          <template v-else>Renew by {{ dayjs(notice.actionDueAt).format('MMM D, YYYY') }}</template>
        </span>
      </span>
      <span class="text-argon-600 font-semibold">{{ isFinished ? 'Review' : 'Renew' }}</span>
      <ChevronRightIcon class="text-argon-600 size-4 shrink-0" />
    </button>
  </CountdownClock>
</template>

<script setup lang="ts">
import dayjs from 'dayjs';
import basicEmitter from '../../emitters/basicEmitter.ts';
import { ChevronRightIcon } from '@heroicons/vue/24/outline';
import AlertIcon from '../../assets/alert.svg?component';
import CountdownClock from '../../components/CountdownClock.vue';
import type { IBitcoinLockExpiryNotice } from '../../lib/Alerts.ts';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';

defineOptions({ inheritAttrs: false });

defineProps<{ notice: IBitcoinLockExpiryNotice }>();
const currency = getCurrency();
const { satToBtcNm, satToMoneyNm } = createNumeralHelpers(currency);
</script>
