<template>
  <NavigationMenuItem v-if="notificationCount" value="attention">
    <NavigationMenuTrigger
      :aria-label="`Notifications (${notificationCount})`"
      class="text-argon-600/70 flex h-[30px] cursor-pointer items-center gap-2 rounded-md border border-slate-400/50 px-2.5 text-base font-semibold hover:bg-slate-400/10"
    >
      <BellAlertIcon
        class="attention-bell size-5"
        :class="{ 'attention-bell-ringing': attention.hasUnseenActions }"
        :style="{ animationPlayState: isWindowFocused && visibility === 'visible' ? 'running' : 'paused' }"
      />
      <span>{{ notificationCount }}</span>
    </NavigationMenuTrigger>
    <NavigationMenuContent class="w-160">
      <!-- prettier-ignore -->
      <div class="bg-argon-menu-bg max-h-128 divide-y divide-slate-300/60 overflow-y-auto rounded px-5 shadow-lg ring-1 ring-gray-900/20">
        <div v-for="renewal in bitcoinRenewals" :key="renewal.lock.uuid" class="py-4">
          <AlertDetailRow
            title="Bitcoin lock renewal"
            buttonLabel="View renewal"
            :isLast="true"
            @open="
              emit('close');
              basicEmitter.emit('openBitcoinLockRenewal', renewal.lock);
            "
          >
            <template #icon><BitcoinIcon class="text-argon-700/70 size-8" /></template>
            <template #subline>
              {{ satToBtcNm(renewal.lock.fundedSatoshis).format('0,0.[00000000]') }} BTC ·
              {{ renewal.progress.error ? 'Needs attention' : renewal.progress.stepLabel }}
            </template>
          </AlertDetailRow>
        </div>
        <div v-for="notice in bitcoinExpiryNotices" :key="notice.lock.uuid" class="py-4">
          <CountdownClock :time="dayjs(notice.actionDueAt)" v-slot="{ days, isFinished }">
            <AlertDetailRow
              :dataTestid="`BitcoinLockExpiryAlert.${notice.lock.uuid}`"
              :title="`${currency.symbol}${satToMoneyNm(notice.lock.fundedSatoshis).format('0,0.00')} in Bitcoin at risk`"
              :buttonLabel="isFinished ? 'Review lock' : 'Renew lock'"
              :isLast="true"
              @open="
                emit('close');
                basicEmitter.emit('openBitcoinLockRenewal', notice.lock);
              "
            >
              <template #icon>
                <AlertIcon class="mt-1 size-8" :class="days < 2 ? 'text-argon-error' : 'text-amber-600'" />
              </template>
              <template #subline>
                {{ satToBtcNm(notice.lock.fundedSatoshis).format('0,0.[00000000]') }} BTC ·
                <template v-if="isFinished">Renewal deadline passed</template>
                <template v-else>Renew by {{ dayjs(notice.actionDueAt).format('MMM D, YYYY') }}</template>
              </template>
            </AlertDetailRow>
          </CountdownClock>
        </div>
        <div v-if="attention.stabilizerBuyOpportunity" class="py-4">
          <AlertDetailRow
            title="Stabilizer Buy Opportunity"
            buttonLabel="Buy ARGN"
            :isLast="true"
            @open="openNotice(attention.stabilizerBuyOpportunity)"
          >
            <template #icon><EthereumIcon class="text-argon-700/70 h-9 w-9" /></template>
            <template #subline>
              <div class="text-argon-600 font-semibold">
                <Returns
                  :returns="{ apy: attention.stabilizerBuyOpportunity.apy }"
                  metric="APY"
                  :showLabel="false"
                  :hideDecimalsAt="10"
                />
                estimated APY ·
                {{
                  numeral(attention.stabilizerBuyOpportunity.discountPercent).formatIfElse(
                    Math.abs(attention.stabilizerBuyOpportunity.discountPercent) < 10,
                    '0,0.[0]',
                    '0,0',
                  )
                }}% below target
              </div>
              <div class="mt-1">
                Your current quote buys
                {{ microgonToArgonNm(attention.stabilizerBuyOpportunity.quote.quotedMicrogonsOut).format('0,0.[00]') }}
                ARGN.
              </div>
            </template>
          </AlertDetailRow>
        </div>

        <div v-if="attention.stabilizerBid" class="py-4">
          <AlertDetailRow
            :title="attention.stabilizerBid.bid ? 'Stabilizer Buy Bonus at Risk' : 'Stabilizer Buy Bidding Is Open'"
            :buttonLabel="attention.stabilizerBid.bid ? 'Adjust Bid' : 'Submit Bid'"
            :isLast="true"
            @open="openNotice(attention.stabilizerBid)"
          >
            <template #icon><AlertIcon class="text-argon-700/70 h-8 w-8" /></template>
            <template #subline>
              <template v-if="attention.stabilizerBid.bid">
                <div>
                  Your {{ attention.stabilizerBid.bid.latestBid }}% bid currently qualifies for an estimated
                  <strong>
                    {{ currency.symbol
                    }}{{ microgonToMoneyNm(attention.stabilizerBid.bid.fundingEstimate).format('0,0.00') }}
                  </strong>
                  of {{ currency.symbol
                  }}{{ microgonToMoneyNm(attention.stabilizerBid.bid.requestedReward).format('0,0.00') }} in bonuses.
                </div>
                <div class="mt-1">A smaller percentage can move your bid ahead.</div>
              </template>
              <template v-else>
                You have {{ currency.symbol
                }}{{ microgonToMoneyNm(attention.stabilizerBid.position.purchase.principal).format('0,0.00') }}
                in held buys. Submit your first bid to qualify for a bonus.
              </template>
            </template>
          </AlertDetailRow>
        </div>
      </div>
    </NavigationMenuContent>
  </NavigationMenuItem>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue';
import { useDocumentVisibility, useWindowFocus } from '@vueuse/core';
import { updateAppBadge } from '../lib/SystemNotifications.ts';
import { NavigationMenuItem, NavigationMenuTrigger, NavigationMenuContent } from 'reka-ui';
import { BellAlertIcon } from '@heroicons/vue/24/outline';
import AlertDetailRow from '../alerts/AlertDetailRow.vue';
import AlertIcon from '../assets/alert.svg?component';
import EthereumIcon from '../assets/wallets/networks/ethereum.svg?component';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import Returns from '../components/Returns.vue';
import { getCurrency } from '../stores/currency.ts';
import { useAttention, openStabilizerBuyNotice } from '../stores/attention.ts';
import type { IStabilizerBuyOpportunity } from '../interfaces/IStabilizerBuyPurchase.ts';
import dayjs from 'dayjs';
import CountdownClock from '../components/CountdownClock.vue';
import basicEmitter from '../emitters/basicEmitter.ts';
import type { IBitcoinLockExpiryNotice } from '../lib/Alerts.ts';
import type { IBitcoinRenewalProgress } from '../wallets/walletOverlayState.ts';
import BitcoinIcon from '../assets/wallets/networks/bitcoin.svg?component';

const attention = useAttention();
const currency = getCurrency();
const { microgonToMoneyNm, microgonToArgonNm } = createNumeralHelpers(currency);
const emit = defineEmits<{ close: [] }>();
const props = withDefaults(
  defineProps<{
    isOpen: boolean;
    bitcoinExpiryNotices?: IBitcoinLockExpiryNotice[];
    bitcoinRenewals?: IBitcoinRenewalProgress[];
  }>(),
  { bitcoinExpiryNotices: () => [], bitcoinRenewals: () => [] },
);
const { satToBtcNm, satToMoneyNm } = createNumeralHelpers(currency);
const notificationCount = computed(
  () => attention.count + props.bitcoinExpiryNotices.length + props.bitcoinRenewals.length,
);

const isWindowFocused = useWindowFocus();
const visibility = useDocumentVisibility();

watch(
  [() => props.isOpen, () => attention.actionKeys],
  () => {
    if (props.isOpen) attention.markViewed();
  },
  { immediate: true },
);

watch(
  notificationCount,
  count => {
    void updateAppBadge(count).catch(error => console.warn('[Attention] Unable to update the app badge', error));
  },
  { immediate: true },
);

function openNotice(notice: IStabilizerBuyOpportunity) {
  emit('close');
  openStabilizerBuyNotice(notice);
}
</script>

<style scoped>
.attention-bell {
  transform-origin: 50% 15%;
}

.attention-bell-ringing {
  animation: attention-bell-shiver 60s ease-in-out infinite;
}

@keyframes attention-bell-shiver {
  0%,
  1.2%,
  100% {
    transform: rotate(0deg);
  }
  0.2% {
    transform: rotate(-4deg);
  }
  0.4% {
    transform: rotate(4deg);
  }
  0.6% {
    transform: rotate(-3deg);
  }
  0.8% {
    transform: rotate(2deg);
  }
  1% {
    transform: rotate(-1deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .attention-bell-ringing {
    animation: none;
  }
}
</style>
