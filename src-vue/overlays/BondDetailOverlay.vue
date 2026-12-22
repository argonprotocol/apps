<template>
  <OverlayBase
    :isOpen="true"
    :title="programType === 'Argonot' ? 'Stake Details' : 'Bond Details'"
    class="BondDetailOverlay min-h-60 w-240 text-sm"
    data-testid="BondDetailOverlay"
    @close="emit('close')"
    @pressEsc="emit('close')"
  >
    <template #title>
      <div class="mr-6 flex min-w-0 grow items-center justify-start gap-2">
        <span class="text-xl font-bold text-slate-800/80">
          {{ programType === 'Argonot' ? 'Stake' : 'Bond' }} Details
        </span>
        <span
          v-if="displayContext === 'vault' && displayedLot?.isOwn"
          class="bg-argon-600 inline-block rounded px-1.5 pb-px align-middle text-sm text-white"
        >
          YOURS
        </span>
        <span
          v-else-if="displayContext === 'vault'"
          class="inline-block rounded bg-slate-500 px-1.5 pb-px align-middle text-sm text-white"
        >
          {{ externalMemberName ?? 'EXTERNAL' }}
        </span>
      </div>
    </template>

    <template #actions="{ floatingZIndex }">
      <DropdownMenuRoot v-if="canLiquidate || isLiquidating || liquidationError" :modal="false">
        <DropdownMenuTrigger
          ref="actionsMenuTrigger"
          NotDraggable
          data-testid="BondDetailOverlay.openActionsMenu"
          aria-label="Lot options"
          class="z-10 flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-md border border-slate-400/60 text-sm/6 font-semibold text-[#B74CBA] hover:border-slate-500/60 hover:bg-[#f1f3f7] focus:outline-none"
          @click.stop
          @pointerdown.stop
          @mousedown.stop
        >
          <MoreIcon class="h-5 w-5" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            align="end"
            :alignOffset="-8"
            :sideOffset="4"
            :collisionPadding="24"
            :style="{ zIndex: floatingZIndex }"
            class="bg-argon-menu-bg flex min-w-48 flex-col rounded p-1 text-sm/6 text-gray-900 shadow-lg ring-1 ring-gray-900/20"
            @closeAutoFocus="liquidationPopoverOpen && $event.preventDefault()"
          >
            <DropdownMenuItem
              data-testid="BondDetailOverlay.openLiquidationReview"
              class="hover:bg-argon-menu-hover focus:bg-argon-menu-hover flex cursor-pointer items-center justify-end gap-x-2 rounded px-3 py-2 text-right font-bold whitespace-nowrap focus:outline-none"
              @select="liquidationPopoverOpen = true"
            >
              <template v-if="isLiquidating">
                Liquidating {{ programType === 'Argonot' ? 'Stake' : 'Bond' }} Lot
              </template>
              <template v-else>Liquidate {{ programType === 'Argonot' ? 'Stake' : 'Bond' }} Lot</template>
              <ArrowPathIcon v-if="isLiquidating" class="size-4 shrink-0 animate-spin" aria-hidden="true" />
              <TrashIcon v-else class="size-4 shrink-0" aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuArrow :width="22" :height="12" class="fill-argon-menu-bg stroke-gray-300" />
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
      <PopoverRoot v-model:open="liquidationPopoverOpen">
        <PopoverPortal>
          <PopoverContent
            :reference="actionsMenuTrigger?.$el"
            :aria-label="programType === 'Argonot' ? 'Stake liquidation' : 'Bond liquidation'"
            @closeAutoFocus.prevent="actionsMenuTrigger?.$el.focus()"
            side="bottom"
            align="end"
            :alignOffset="-8"
            :sideOffset="4"
            :collisionPadding="24"
            :style="{ zIndex: floatingZIndex }"
            class="w-110 rounded-md border border-gray-800/20 bg-white px-5 py-4 text-sm text-slate-600 shadow-xl"
          >
            <template v-if="isLiquidating">
              <h2 class="font-bold text-slate-700">
                Liquidating {{ programType === 'Argonot' ? 'Stake' : 'Bond' }} Lot
              </h2>
              <TransactionProgress :progress="liquidationProgressPct" :label="liquidationProgressLabel" class="mt-3" />
            </template>
            <template v-else>
              <h2 class="font-bold text-slate-700">Review liquidation</h2>
              <p class="mt-2">
                Liquidate this {{ programType === 'Argonot' ? 'stake' : 'bond' }} lot to schedule its return.
              </p>
              <p v-if="liquidationError" role="alert" class="mt-3 text-red-700">{{ liquidationError }}</p>
              <button
                type="button"
                data-testid="BondDetailOverlay.confirmLiquidation"
                :disabled="!canLiquidate || isLiquidating"
                class="bg-argon-600 hover:bg-argon-700 mt-4 w-full cursor-pointer rounded-md px-5 py-2 font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40"
                @click="liquidateBondLot"
              >
                {{ liquidationError ? 'Try Again' : 'Confirm Liquidation' }}
              </button>
            </template>
            <PopoverArrow :width="24" :height="12" class="-mt-px fill-white stroke-gray-400/30" />
          </PopoverContent>
        </PopoverPortal>
      </PopoverRoot>
    </template>

    <template #default>
      <div class="px-10 py-5">
        <div class="flex flex-wrap items-baseline gap-x-2">
          <h1 class="text-2xl font-bold text-slate-700">
            {{ numeral(bondCount).format('0,0') }} {{ programType === 'Argonot' ? 'Stakes' : 'Bonds' }}
          </h1>
          <template v-if="displayContext === 'portfolio' && programType === 'Vault'">
            <span class="text-2xl font-light text-slate-400">&middot;</span>
            <span class="text-2xl font-light text-slate-500">Vault: {{ bondVaultLabel }}</span>
          </template>
        </div>

        <div class="mt-3 flex flex-wrap items-center gap-x-2 text-sm font-semibold text-slate-500">
          <template v-if="displayedLot?.isFlexible">
            <span data-testid="Bond.details.flexible">Flexible</span>
            <template v-if="isVaultOperator">
              <span>&middot;</span>
              <span data-testid="Bond.details.flexibleDisplacement">
                <template v-if="flexibleBondDisplacementPercent === undefined">Displacement unavailable</template>
                <template v-else>
                  <FormattedPercent :value="flexibleBondDisplacementPercent" />
                  displaced
                </template>
              </span>
              <Tooltip
                :asChild="true"
                content="Flexible bonds yield capacity to regular bonds. Current displacement applies when the next frame locks its earnings terms."
                side="top"
              >
                <button type="button" aria-label="Explain flexible bond displacement" class="cursor-help">
                  <InformationCircleIcon class="size-3.5" />
                </button>
              </Tooltip>
            </template>
            <span>&middot;</span>
          </template>
          <span>Purchased {{ purchasedAtLabel }}</span>
        </div>

        <section class="border-argon-600/30 mt-6 rounded-md border">
          <div class="flex flex-row py-6 text-center">
            <div class="w-1/3 px-3">
              <header class="text-sm font-bold opacity-40">COST BASIS</header>
              <div data-testid="Bond.details.costBasis" class="py-1 text-2xl font-bold text-slate-600">
                <template v-if="costBasis !== undefined">
                  <FormattedMoney :microgons="costBasis" />
                </template>
                <template v-else>&mdash;</template>
              </div>
              <div class="text-sm text-slate-500">At purchase</div>
            </div>
            <div class="min-h-full min-w-px bg-slate-600/20" />
            <div class="w-1/3 px-3">
              <header class="text-sm font-bold opacity-40">LIFETIME DISTRIBUTIONS</header>
              <div data-testid="Bond.details.distributions" class="py-1 text-2xl font-bold text-slate-600">
                <template v-if="lifetimeEarnings !== undefined">
                  <FormattedMoney :microgons="lifetimeEarnings" />
                </template>
                <template v-else>&mdash;</template>
              </div>
              <div class="text-sm text-slate-500">Recorded earnings</div>
            </div>
            <div class="min-h-full min-w-px bg-slate-600/20" />
            <div class="w-1/3 px-3">
              <header class="text-sm font-bold opacity-40">{{ config.returnMetric }}</header>
              <div data-testid="Bond.details.return" class="py-1 text-2xl font-bold text-slate-600">
                <Returns :returns="bondReturns" :showLabel="false" />
              </div>
              <div class="text-sm text-slate-500">
                <template v-if="positionReturn?.isStale">Last complete calculation; updating</template>
                <template v-else-if="isBondHistoryRecovering && (displayedLot?.isOwn || history)">
                  Restoring history
                </template>
                <template v-else-if="position?.returnIsComplete === false">
                  History incomplete; run Find Missing Data
                </template>
                <template v-else>Since purchase</template>
              </div>
            </div>
          </div>
        </section>

        <div
          v-if="displayedLot?.isReleasing && releaseAtLabel"
          class="mt-3 flex flex-row items-start gap-6 text-sm text-slate-600"
        >
          <div class="text-amber-700">Returns on {{ releaseAtLabel }}</div>
        </div>
        <p v-if="history" class="mt-3 text-sm text-slate-500">
          Archived
          <template v-if="history.releaseBlockTime">
            · Returned {{ dayjs(history.releaseBlockTime).format('M/D/YYYY [at] h:mm a') }}
          </template>
        </p>

        <section v-if="displayedLot?.isOwn || history" class="mt-6 border-t border-slate-200 pt-4">
          <h2 class="font-bold text-slate-700">Daily Earnings</h2>
          <p v-if="isBondHistoryRecovering" class="mt-1 text-sm text-slate-500">
            Restoring daily earnings. Records will appear when recovery finishes.
          </p>
          <p v-else-if="!earningsHistory.isComplete" class="mt-1 text-sm text-slate-500">
            Daily history is incomplete. Run Find Missing Data to recover available records.
          </p>
          <p v-if="!dailyEarnings.length && !isBondHistoryRecovering" class="mt-3 text-sm text-slate-500">
            No daily earnings recorded yet.
          </p>
          <table v-if="dailyEarnings.length" class="mt-3 w-full text-sm tabular-nums">
            <thead class="border-b border-slate-200 text-slate-500">
              <tr>
                <th class="py-2 text-left font-medium">Date</th>
                <th v-if="showDisplacedBonds" class="py-2 text-right font-medium">
                  <span class="inline-flex items-center gap-1">
                    Displaced
                    <Tooltip
                      :asChild="true"
                      content="Flexible bonds displaced by other bonds during this frame. Displaced bonds do not earn for that frame."
                      side="top"
                    >
                      <button type="button" aria-label="Explain displaced bonds" class="cursor-help">
                        <InformationCircleIcon class="size-3.5" />
                      </button>
                    </Tooltip>
                  </span>
                </th>
                <th class="py-2 text-right font-medium">Daily Earnings</th>
                <th class="py-2 text-right font-medium">APY</th>
                <th class="py-2 text-right font-medium">Lifetime</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 text-slate-600">
              <tr
                v-for="record in showAllEarnings ? dailyEarnings : dailyEarnings.slice(0, 5)"
                :key="record.frameId"
                :data-testid="`Bond.earnings-${record.frameId}`"
              >
                <td class="py-2">{{ dayjs(miningFrames.getFrameDate(record.frameId + 1)).format('M/D/YYYY') }}</td>
                <td v-if="showDisplacedBonds" class="py-2 text-right">
                  <template v-if="record.displacedMicrogons != null">
                    <FormattedMoney :microgons="record.displacedMicrogons" :fixedCurrency="UnitOfMeasurement.ARGN" />
                  </template>
                  <template v-else>&mdash;</template>
                </td>
                <td class="py-2 text-right">
                  <template v-if="record.earningsMicrogons != null">
                    <FormattedMoney :microgons="record.earningsMicrogons" />
                  </template>
                  <template v-else>Unavailable</template>
                </td>
                <td class="py-2 text-right">
                  <Returns :returns="{ apy: record.apy }" metric="APY" :showLabel="false" />
                </td>
                <td class="py-2 text-right">
                  <template v-if="record.cumulativeEarningsMicrogons !== undefined">
                    <FormattedMoney :microgons="record.cumulativeEarningsMicrogons" />
                  </template>
                  <template v-else>&mdash;</template>
                </td>
              </tr>
            </tbody>
          </table>
          <button
            v-if="dailyEarnings.length > 5"
            type="button"
            class="text-argon-600 mt-3 cursor-pointer text-sm"
            @click="showAllEarnings = !showAllEarnings"
          >
            {{ showAllEarnings ? 'Collapse earnings' : 'Show all earnings' }}
          </button>
        </section>
      </div>

      <div class="sticky bottom-0 z-10 flex shrink-0 justify-end border-t border-slate-200 bg-white px-10 py-4">
        <button
          type="button"
          class="cursor-pointer rounded-md border border-slate-300 px-6 py-2 font-semibold text-slate-600 hover:bg-slate-50"
          @click="emit('close')"
        >
          Done
        </button>
      </div>
    </template>
  </OverlayBase>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import FormattedPercent from '../components/FormattedPercent.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import {
  DropdownMenuArrow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
  PopoverRoot,
  PopoverPortal,
  PopoverContent,
  PopoverArrow,
} from 'reka-ui';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import { TrashIcon, ArrowPathIcon, InformationCircleIcon } from '@heroicons/vue/24/outline';
import numeral from '../lib/numeral.ts';
import MoreIcon from '../assets/more.svg';
import OverlayBase from './OverlayBase.vue';
import Tooltip from '../components/Tooltip.vue';
import TransactionProgress from '../components/TransactionProgress.vue';

import { getMiningFrames } from '../stores/mainchain.ts';
import { getMyVault, getVaults } from '../stores/vaults.ts';
import { BondLot, calculateAnnualPercentageYield, getPercent, MICRONOTS_PER_ARGONOT } from '@argonprotocol/apps-core';
import Returns from '../components/Returns.vue';
import { getConfig } from '../stores/config.ts';
import { getWalletKeys } from '../stores/wallets.ts';
import { type TransactionInfo } from '../lib/TransactionInfo.ts';
import { generateProgressLabel } from '../lib/Utils.ts';
import { getArgonBonds, getBondTransactionOperations } from '../stores/argonBonds.ts';
import { calculatePositionReturn } from '../lib/financials/index.ts';
import { useFinancials } from '../stores/financials.ts';
import type { IBondFinancialPosition } from '../interfaces/IFinancialPosition.ts';
import { useCertificationController } from '../stores/certificationController.ts';
import { useFinancialHistory } from '../stores/financialHistory.ts';

dayjs.extend(utc);

const config = getConfig();
const miningFrames = getMiningFrames();
const myVault = getMyVault();
const vaults = getVaults();
const walletKeys = getWalletKeys();
const bondLotRelease = getBondTransactionOperations().bondLotRelease;
const argonBonds = getArgonBonds();
const controller = useCertificationController();
const financialHistory = useFinancialHistory();
const financials = useFinancials();

const props = withDefaults(
  defineProps<{
    bondLot?: BondLot;
    position?: IBondFinancialPosition;
    displayContext?: 'portfolio' | 'vault';
    liquidationAccount?: 'default' | 'vaulting';
  }>(),
  {
    displayContext: 'portfolio',
    liquidationAccount: 'default',
  },
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'submitted'): void;
}>();

const liquidationPopoverOpen = Vue.ref(false);
const actionsMenuTrigger = Vue.ref<InstanceType<typeof DropdownMenuTrigger>>();
const isLiquidating = Vue.ref(false);
const liquidationError = Vue.ref('');
const liquidationProgressPct = Vue.ref(0);
const liquidationProgressLabel = Vue.ref('');

const showAllEarnings = Vue.ref(false);

let unsubscribeLiquidationProgress: VoidFunction | undefined;

const displayedLot = Vue.computed(() => props.bondLot ?? props.position?.bondLot);
const history = Vue.computed(() => props.position?.history);

const costBasis = Vue.computed(() => {
  if (props.position) return props.position.investedCost;

  return displayedLot.value?.principalMicrogons;
});

const lifetimeEarnings = Vue.computed(() => {
  if (props.position) return props.position.paidIncome;

  return displayedLot.value?.cumulativeEarnings;
});

const positionReturn = Vue.computed(() => {
  if (!props.position) return;
  return calculatePositionReturn([props.position], financials.financialPositionAggregate.groupSummaries.bonds);
});

const bondReturns = Vue.computed(() => {
  if (props.position) return positionReturn.value;

  if (costBasis.value === undefined) return;
  if (lifetimeEarnings.value === undefined) return;

  return { percent: getPercent(lifetimeEarnings.value, costBasis.value) };
});

const lotId = Vue.computed(() => displayedLot.value?.id ?? history.value!.bondLotId);
const programType = Vue.computed(() => displayedLot.value?.programType ?? history.value!.programType);
const vaultId = Vue.computed(() => displayedLot.value?.vaultId ?? history.value?.vaultId);
const isVaultOperator = Vue.computed(() => vaultId.value != null && vaultId.value === myVault.vaultId);
const bondCount = Vue.computed(() => {
  if (displayedLot.value) return displayedLot.value.bonds;
  if (programType.value === 'Argonot') return Number(history.value!.nativePrincipal / BigInt(MICRONOTS_PER_ARGONOT));
  return BondLot.microgonsToWholeBonds(history.value!.nativePrincipal);
});
const earningsHistory = Vue.computed(() => argonBonds.getEarningsHistory(lotId.value));
const dailyEarnings = Vue.computed(() => {
  const rows = [];
  const startingValue = costBasis.value;
  let cumulativeEarningsMicrogons: bigint | undefined = 0n;

  for (const record of earningsHistory.value.records) {
    if (record.earningsMicrogons == null) {
      cumulativeEarningsMicrogons = undefined;
    } else if (cumulativeEarningsMicrogons !== undefined) {
      cumulativeEarningsMicrogons += record.earningsMicrogons;
    }

    let apy: number | undefined;
    if (startingValue !== undefined && startingValue > 0n && record.earningsMicrogons != null) {
      apy = calculateAnnualPercentageYield({
        startingValue,
        endingValue: startingValue + record.earningsMicrogons,
        periodDays: 1,
      });
    }
    rows.push({ ...record, cumulativeEarningsMicrogons, apy });
  }

  return rows.reverse();
});
const showDisplacedBonds = Vue.computed(() => {
  if (displayedLot.value?.isFlexible) return true;

  return earningsHistory.value.records.some(record => (record.displacedMicrogons ?? 0n) > 0n);
});
const isBondHistoryRecovering = Vue.computed(() =>
  ['checking', 'restoring', 'waiting'].includes(financialHistory.historyRecoveryByDomain.bonds.state),
);

const purchasedAtLabel = Vue.computed(() => {
  const createdFrame = displayedLot.value?.createdFrameId ?? history.value?.createdFrame;
  const purchase = argonBonds.data.bondHistory.find(record => record.bondLotId === lotId.value);
  const date = purchase?.purchaseBlockTime ?? props.position?.startedAt;
  if (!date && !createdFrame) return 'before frame tracking started';
  return dayjs
    .utc(date ?? miningFrames.getFrameDate(createdFrame!))
    .local()
    .format('M/D/YYYY [at] h:mm a');
});

Vue.watch(lotId, () => {
  showAllEarnings.value = false;
});

const externalMemberName = Vue.computed(() => {
  return controller.operationalInvites.find(invite => invite.defaultAccountId === displayedLot.value?.owner)?.name;
});

const bondVaultLabel = Vue.computed(() => {
  if (vaultId.value === myVault.vaultId) return 'Yours';
  if (vaultId.value == null) return 'Unknown';
  return vaults.operatorNamesByVaultId[vaultId.value] ?? `#${vaultId.value}`;
});

const releaseAtLabel = Vue.computed(() => {
  if (displayedLot.value?.releaseFrameId == null) return '';
  return dayjs
    .utc(miningFrames.getFrameDate(displayedLot.value?.releaseFrameId))
    .local()
    .format('M/D/YYYY [at] h:mm a');
});

const flexibleBondDisplacementPercent = Vue.computed(() => {
  if (!displayedLot.value?.isFlexible || vaultId.value == null) return;
  return argonBonds.getFlexibleBondDisplacementPercent(vaultId.value);
});

const canLiquidate = Vue.computed(() => {
  return props.bondLot?.canRelease && !props.bondLot.isReleasing;
});

Vue.watch([isLiquidating, liquidationError], ([pending, error]) => {
  if (pending || error) liquidationPopoverOpen.value = true;
});

function trackLiquidationTxInfo(info: TransactionInfo) {
  unsubscribeLiquidationProgress?.();
  isLiquidating.value = true;

  unsubscribeLiquidationProgress = info.subscribeToProgress((args, error) => {
    liquidationProgressPct.value = args.progressPct;
    liquidationProgressLabel.value = generateProgressLabel(args.confirmations, args.expectedConfirmations);

    if (error) {
      liquidationError.value = error.message || 'Unable to liquidate bond lot.';
      isLiquidating.value = false;
      return;
    }

    if (args.progressPct >= 100) {
      emit('submitted');
      emit('close');
    }
  });
}

async function liquidateBondLot() {
  if (!props.bondLot || !canLiquidate.value || isLiquidating.value) return;

  liquidationError.value = '';
  liquidationProgressPct.value = 0;
  liquidationProgressLabel.value = 'Submitting transaction...';
  isLiquidating.value = true;

  try {
    const signer =
      props.liquidationAccount === 'vaulting'
        ? await walletKeys.getVaultingSigner()
        : await walletKeys.getDefaultArgonSigner();
    const info = await bondLotRelease.submit({
      bondLot: props.bondLot,
      txSigner: signer,
    });
    trackLiquidationTxInfo(info);
  } catch (error) {
    liquidationError.value = error instanceof Error ? error.message : 'Unable to liquidate bond lot.';
    liquidationProgressPct.value = 0;
    liquidationProgressLabel.value = '';
    isLiquidating.value = false;
  }
}

Vue.onMounted(async () => {
  if (!props.bondLot?.isOwn) return;
  const lotId = props.bondLot.id;
  await bondLotRelease.load();
  if (props.bondLot?.id !== lotId) return;
  const liquidationAddress =
    props.liquidationAccount === 'vaulting' ? walletKeys.vaultingAddress : walletKeys.defaultArgonAddress;

  const pendingLiquidationTxInfo = bondLotRelease.getPendingForLot(lotId, liquidationAddress);

  if (pendingLiquidationTxInfo) {
    trackLiquidationTxInfo(pendingLiquidationTxInfo);
  }
});

Vue.onUnmounted(() => {
  unsubscribeLiquidationProgress?.();
});
</script>
