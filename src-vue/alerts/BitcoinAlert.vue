<!-- prettier-ignore -->
<template>
  <AlertDetailRow
    :dataTestid="`BitcoinAlert.${notice.kind}`"
    :title="`${currency.symbol}${microgonToMoneyNm(notice.amountMicrogons).formatIfElse('< 1_000', '0,0.00', '0,0')} Bitcoin unlock needs attention`"
    :tooltipContent="`Open details to retry this unlock step. Technical details: ${notice.error}`"
    sublineClass="text-red-700"
    buttonLabel="Open Details"
    :isLast="isLast"
    @open="openNotice">
    <template #icon>
      <div class="mt-1">
        <AlertIcon class="h-8 w-8 text-red-600/80" />
      </div>
    </template>

    <template #subline>
      Retry before the lock expires in
      <CountdownClock :time="lockExpirationTime" v-slot="{ days, hours, minutes }">
        <template v-if="days > 0">{{ days }} day{{ days === 1 ? '' : 's' }}</template>
        <template v-else>{{ hours }}h {{ minutes }}m</template>
      </CountdownClock>
    </template>
  </AlertDetailRow>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import AlertDetailRow from './AlertDetailRow.vue';
import AlertIcon from '../assets/alert.svg?component';
import CountdownClock from '../components/CountdownClock.vue';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { getBitcoinLocks } from '../stores/bitcoin.ts';
import { getCurrency } from '../stores/currency.ts';
import type { IBitcoinAlert } from '../lib/Alerts.ts';

dayjs.extend(utc);

const props = defineProps<{
  notice: IBitcoinAlert;
  isPreview?: boolean;
  isLast?: boolean;
}>();

const emit = defineEmits<{
  (e: 'open-unlock', notice: IBitcoinAlert): void;
}>();

const bitcoinLocks = getBitcoinLocks();
const currency = getCurrency();
const { microgonToMoneyNm } = createNumeralHelpers(currency);

const lockExpirationTime = Vue.computed(() => {
  return dayjs.utc(bitcoinLocks.unlockDeadlineTime(props.notice.lock));
});

function openNotice() {
  if (props.isPreview) return;
  emit('open-unlock', props.notice);
}
</script>
