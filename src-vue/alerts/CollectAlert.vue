<template>
  <AlertBarRow v-if="variant === 'bar'" tone="warn" dataTestid="CollectAlert.bar">
    <template #icon>
      <div class="text-argon-700/70 flex items-center gap-x-1.5">
        <MoneyIcon
          v-if="hasEarnings || notice.isCollecting || notice.hasFailedPostProcessing"
          class="relative top-0.5 h-6 w-6 text-white/85"
        />
        <SigningIcon v-if="notice.signatureCount > 0 || notice.isSigning" class="h-5 w-5 text-white/85" />
      </div>
    </template>

    <div class="min-w-0 leading-tight text-white">
      <!-- prettier-ignore -->
      <strong>{{ title }}<template v-if="!isProcessing && !notice.hasFailedPostProcessing && (notice.earningsAmountMicrogons > 0n || notice.earningsAmountMicronots > 0n)">:&nbsp;</template></strong>
      <template v-if="hasEarnings && !isProcessing && !notice.hasFailedPostProcessing">
        <span v-if="notice.earningsAmountMicrogons > 0n || notice.earningsAmountMicronots > 0n">
          <template v-if="notice.hasUnsettledEarnings">at least</template>
          <template v-if="notice.earningsValueMicrogons !== undefined">
            {{ currency.symbol
            }}{{ microgonToMoneyNm(notice.earningsValueMicrogons).formatIfElse('< 0.01', '0,0.00[0000]', '0,0.00') }}
          </template>
          <template v-else>{{ currency.symbol }}--</template>
        </span>
        <span v-if="notice.signatureCount > 0">
          and {{ notice.signatureCount }} Bitcoin transaction{{ notice.signatureCount === 1 ? '' : 's' }} to sign
        </span>
      </template>

      <!-- prettier-ignore -->
      <span v-if="!isProcessing && !notice.hasFailedPostProcessing && notice.expiringCollectAmount > 0n" class="text-white/80">
        ({{ currency.symbol
        }}{{ microgonToMoneyNm(notice.expiringCollectAmount).formatIfElse('< 0.01', '0,0.00[0000]', '0,0.00') }} expires
        in
        <CountdownClock :time="collectDueDate" v-slot="{ hours, minutes, days, seconds }">
          <span v-if="days > 0">{{ days }} day{{ days === 1 ? '' : 's' }}</span>
          <template v-else-if="hours || minutes > 0">
            <span v-if="hours">{{ hours }} hour{{ hours === 1 ? '' : 's' }}</span>
            <span v-if="hours && minutes">&nbsp;</span>
            <span v-if="minutes">{{ minutes }} minute{{ minutes === 1 ? '' : 's' }}</span>
          </template>
          <span v-else>{{ seconds }} second{{ seconds === 1 ? '' : 's' }}</span>
        </CountdownClock>)
      </span>
      <!-- prettier-ignore -->
      <span v-if="!isProcessing && !notice.hasFailedPostProcessing && notice.signaturePenalty > 0n && notice.nextCosignDueDate > 0" class="text-white/80">
        ({{ currency.symbol }}{{ microgonToMoneyNm(notice.signaturePenalty).format('0,0.00') }} at risk in
        <CountdownClock :time="cosignDueDate" v-slot="{ hours, minutes, days, seconds }">
          <span v-if="days > 0">{{ days }} day{{ days === 1 ? '' : 's' }}</span>
          <template v-else-if="hours || minutes">
            <span v-if="hours">{{ hours }} hour{{ hours === 1 ? '' : 's' }}</span>
            <span v-if="hours && minutes">&nbsp;</span>
            <span v-if="minutes">{{ minutes }} minute{{ minutes === 1 ? '' : 's' }}</span>
          </template>
          <span v-else>{{ seconds }} second{{ seconds === 1 ? '' : 's' }}</span>
        </CountdownClock>)
      </span>
    </div>

    <template #action>
      <button @click="$emit('open')">{{ buttonLabel }}</button>
    </template>
  </AlertBarRow>

  <AlertDetailRow
    v-else
    dataTestid="CollectAlert.card"
    :title="title"
    :buttonLabel="buttonLabel"
    :isLast="isLast"
    @open="$emit('open')"
  >
    <template #icon>
      <div class="text-argon-700/70 flex items-center gap-x-1.5">
        <MoneyIcon
          v-if="hasEarnings || notice.isCollecting || notice.hasFailedPostProcessing"
          class="relative top-0.5 h-9 w-9"
        />
        <SigningIcon v-if="notice.signatureCount > 0 || notice.isSigning" class="h-8 w-8" />
      </div>
    </template>

    <template #subline>
      <template v-if="isProcessing">Waiting for finalization.</template>
      <template v-else-if="notice.hasFailedPostProcessing">
        Your transaction completed. Retry updating its results.
      </template>
      <template v-else>
        <div v-if="notice.earningsAmountMicrogons > 0n || notice.earningsAmountMicronots > 0n">
          <template v-if="notice.hasUnsettledEarnings">At least</template>
          <template v-if="notice.earningsValueMicrogons !== undefined">
            {{ currency.symbol
            }}{{ microgonToMoneyNm(notice.earningsValueMicrogons).formatIfElse('< 0.01', '0,0.00[0000]', '0,0.00') }}
          </template>
          <template v-else>{{ currency.symbol }}--</template>
          available to collect.
        </div>
        <div v-if="notice.hasUnsettledEarnings">Additional earnings are calculated when collected.</div>
        <div v-if="notice.expiringCollectAmount > 0n">
          {{ currency.symbol
          }}{{ microgonToMoneyNm(notice.expiringCollectAmount).formatIfElse('< 0.01', '0,0.00[0000]', '0,0.00') }}
          expires in
          <CountdownClock :time="collectDueDate" v-slot="{ hours, minutes, days, seconds }">
            <span v-if="days > 0">{{ days }} day{{ days === 1 ? '' : 's' }}</span>
            <template v-else-if="hours || minutes > 0">
              <span v-if="hours">{{ hours }} hour{{ hours === 1 ? '' : 's' }}</span>
              <span v-if="hours && minutes">&nbsp;</span>
              <span v-if="minutes">{{ minutes }} minute{{ minutes === 1 ? '' : 's' }}</span>
            </template>
            <span v-else>{{ seconds }} second{{ seconds === 1 ? '' : 's' }}</span>
          </CountdownClock>
        </div>
        <div v-if="notice.signatureCount > 0">
          {{ notice.signatureCount }} Bitcoin transaction{{ notice.signatureCount === 1 ? '' : 's' }} to sign.
          <template v-if="notice.signaturePenalty > 0n && notice.nextCosignDueDate > 0">
            {{ currency.symbol }}{{ microgonToMoneyNm(notice.signaturePenalty).format('0,0.00') }} at risk in
            <CountdownClock :time="cosignDueDate" v-slot="{ hours, minutes, days, seconds }">
              <span v-if="days > 0">{{ days }} day{{ days === 1 ? '' : 's' }}</span>
              <template v-else-if="hours || minutes">
                <span v-if="hours">{{ hours }} hour{{ hours === 1 ? '' : 's' }}</span>
                <span v-if="hours && minutes">&nbsp;</span>
                <span v-if="minutes">{{ minutes }} minute{{ minutes === 1 ? '' : 's' }}</span>
              </template>
              <span v-else>{{ seconds }} second{{ seconds === 1 ? '' : 's' }}</span>
            </CountdownClock>
          </template>
        </div>
      </template>
    </template>
  </AlertDetailRow>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import AlertBarRow from './AlertBarRow.vue';
import AlertDetailRow from './AlertDetailRow.vue';
import MoneyIcon from '../assets/money.svg?component';
import SigningIcon from '../assets/signing.svg?component';
import CountdownClock from '../components/CountdownClock.vue';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { getCurrency } from '../stores/currency.ts';
import type { ICollectAlertNotice } from '../lib/Alerts.ts';

dayjs.extend(utc);

const props = withDefaults(
  defineProps<{
    notice: ICollectAlertNotice;
    variant?: 'bar' | 'card';
    isLast?: boolean;
  }>(),
  { variant: 'card' },
);
defineEmits<{ open: [] }>();

const currency = getCurrency();
const { microgonToMoneyNm } = createNumeralHelpers(currency);
const collectDueDate = Vue.computed(() => dayjs.utc(props.notice.nextCollectDueDate));
const cosignDueDate = Vue.computed(() => dayjs.utc(props.notice.nextCosignDueDate));
const hasEarnings = Vue.computed(
  () =>
    props.notice.earningsAmountMicrogons > 0n ||
    props.notice.earningsAmountMicronots > 0n ||
    props.notice.hasUnsettledEarnings,
);
const isProcessing = Vue.computed(() => props.notice.isCollecting || props.notice.isSigning);

const title = Vue.computed(() => {
  if (props.notice.isCollecting) return 'Collecting earnings';
  if (props.notice.isSigning) return 'Signing Bitcoin transactions';
  if (props.notice.hasFailedPostProcessing) return 'Collection results need updating';
  if (hasEarnings.value) return 'Earnings ready to collect';
  return `${props.notice.signatureCount} Bitcoin transaction${props.notice.signatureCount === 1 ? '' : 's'} to sign`;
});
const buttonLabel = Vue.computed(() => {
  if (isProcessing.value) return 'View Progress';
  if (props.notice.hasFailedPostProcessing) return 'Retry Updating Results';
  if (hasEarnings.value && props.notice.signatureCount > 0) return 'Open Details';
  if (hasEarnings.value) return 'Collect';
  return 'Sign Bitcoin Transactions';
});
</script>
