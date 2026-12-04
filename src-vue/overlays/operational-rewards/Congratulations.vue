<template>
  <div class="px-6 pt-6">
    <div
      class="relative overflow-hidden rounded-2xl border border-[#CCCEDA] bg-white px-8 pt-10 pb-8 text-center shadow-[0_1px_0_rgba(15,23,42,0.03)]"
    >
      <div class="relative z-10">
        <div class="mb-4 flex items-center justify-center text-xs tracking-widest text-slate-500 uppercase">
          <div class="h-px w-24 bg-slate-300" />
          <div class="px-4">Certification Activated</div>
          <div class="h-px w-24 bg-slate-300" />
        </div>

        <div class="text-argon-700 text-5xl leading-none font-bold">So What’s Next?</div>

        <p class="mt-5 text-base leading-7 text-slate-700">
          You’ve earned an upgrade code. Use the Onboarding tab to upgrade a treasury user you trust to an operator.
          When they complete the Argon Operational Certification, you both earn {{ currency.symbol
          }}{{ microgonToMoneyNm(controller.rewardConfig.operationalActivationReward).format('0,0.[00]') }}.
        </p>

        <div class="text-argon-700 mt-6 text-4xl leading-tight font-bold">
          Every {{ controller.rewardConfig.operationalReferralsPerBonusReward }} successful referrals earns a
          {{ currency.symbol
          }}{{ microgonToMoneyNm(controller.rewardConfig.operationalReferralBonusReward).format('0,0.[00]') }}
          bonus.
        </div>

        <p class="text-md mt-3 leading-7 text-slate-600">
          Spread what you learned and bring more operators into Argon. You can unlock more upgrade codes by adding
          Bitcoin to your vault, earning more mining seats, or onboarding successful operators.
        </p>
      </div>
    </div>

    <div class="mt-6 grid grid-cols-2 gap-4">
      <div
        class="border-argon-300/60 bg-argon-600/5 rounded-2xl border px-5 py-5 text-center shadow-[inset_0_1px_0_rgba(255,255,255,0.9)]"
      >
        <div class="text-argon-700/70 text-xs font-semibold tracking-widest uppercase">Rewards</div>
        <div class="text-argon-700 mt-2 text-4xl font-bold">
          {{ currency.symbol
          }}{{ microgonToMoneyNm(controller.inviteSlotProgress.rewardsEarnedAmount).format('0,0.[00]') }}
        </div>
        <div class="mt-2 text-sm leading-6 text-slate-500">
          {{ currency.symbol
          }}{{ microgonToMoneyNm(controller.inviteSlotProgress.rewardsCollectedAmount).format('0,0.[00]') }} has been
          claimed. {{ currency.symbol }}{{ microgonToMoneyNm(controller.pendingRewardsAmount).format('0,0.[00]') }} is
          waiting for you to claim.
        </div>
      </div>

      <div
        class="border-argon-300/60 bg-argon-600/5 rounded-2xl border px-5 py-5 text-center shadow-[inset_0_1px_0_rgba(255,255,255,0.9)]"
      >
        <div class="text-argon-700/70 text-xs font-semibold tracking-widest uppercase">Upgrade Codes Unlocked</div>
        <div class="text-argon-700 mt-2 text-4xl font-bold">{{ controller.chainProgress.availableAccessCodes }}</div>
        <div class="mt-2 text-sm leading-6 text-slate-500">
          You can now use one upgrade code in the Onboarding tab to upgrade a treasury user to an operator.
        </div>
      </div>
    </div>

    <div
      v-if="referrerRewardName"
      class="border-argon-300/60 bg-argon-600/5 mt-5 rounded-2xl border px-5 py-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)]"
    >
      <div class="text-argon-700/70 text-xs font-semibold tracking-widest uppercase">Referrer Reward</div>
      <div class="mt-2 text-sm leading-6 text-slate-600">
        {{ referrerRewardName }} also received {{ currency.symbol
        }}{{ microgonToMoneyNm(controller.rewardConfig.operationalActivationReward).format('0,0.[00]') }}
        because you activated your certification through their invite code.
      </div>
    </div>

    <div class="mt-7 flex items-center justify-end gap-3">
      <button
        type="button"
        class="rounded-lg px-4 py-2 text-sm font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-700"
        @click="emit('close')"
      >
        Not Now
      </button>
      <button
        type="button"
        class="bg-argon-button hover:bg-argon-button-hover rounded-lg px-5 py-2.5 text-sm font-semibold text-white"
        @click="openOnboarding"
      >
        Open Onboarding Tab
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { TopTab } from '../../interfaces/IConfig.ts';
import { useCertificationController } from '../../stores/certificationController.ts';
import { getConfig } from '../../stores/config.ts';
import { getCurrency } from '../../stores/currency.ts';
import { createNumeralHelpers } from '../../lib/numeral.ts';

const emit = defineEmits<{
  close: [];
}>();

const controller = useCertificationController();
const config = getConfig();
const currency = getCurrency();

const { microgonToMoneyNm } = createNumeralHelpers(currency);
const referrerRewardName = Vue.computed(() => {
  const upstreamOperator = config.upstreamOperator;
  if (!upstreamOperator?.name) return '';

  return upstreamOperator.name.trim();
});

function openOnboarding() {
  controller.setTab(TopTab.Onboarding);
  emit('close');
}
</script>
