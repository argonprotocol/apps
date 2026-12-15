<template>
  <div class="flex flex-col gap-6 text-slate-700">
    <div>
      <div
        v-if="
          myVault.vaultId !== undefined &&
          vaultingBreakdown.treasuryBondSpace &&
          vaultingBreakdown.treasuryBondSpace.state !== 'full'
        "
        role="status"
        aria-label="Argon Bonds capacity"
        class="mb-1 flex items-center gap-3 px-3 py-2 text-sm"
        :class="
          vaultingBreakdown.treasuryBondSpace.state === 'overflow'
            ? 'bg-argon-600 text-white'
            : 'border border-b-0 border-dashed border-slate-400/70 text-gray-600'
        "
      >
        <AlertIcon
          v-if="vaultingBreakdown.treasuryBondSpace.state !== 'available'"
          class="size-6 shrink-0"
          aria-hidden="true"
        />
        <p v-if="vaultingBreakdown.treasuryBondSpace.state === 'overflow'" class="grow">
          OVERFILLED by
          <FormattedMoney
            :microgons="vaultingBreakdown.treasuryBondSpace.overflowMicrogons"
            :fixedCurrency="UnitOfMeasurement.ARGN"
          />
          Bonds. Maximize your earnings by adding securitization.
        </p>
        <p v-else-if="vaultingBreakdown.treasuryBondSpace.state === 'underfilled'" class="grow">
          <FormattedMoney
            :microgons="vaultingBreakdown.treasuryBondSpace.remainingMicrogons"
            :fixedCurrency="UnitOfMeasurement.ARGN"
          />
          Bonds in unused bond space. Maximize your earnings by adding bonds.
        </p>
        <p v-else class="grow">
          <FormattedMoney
            :microgons="vaultingBreakdown.treasuryBondSpace.remainingMicrogons"
            :fixedCurrency="UnitOfMeasurement.ARGN"
          />
          Bonds in unused bond space remaining.
        </p>
        <button
          v-if="vaultingBreakdown.treasuryBondSpace.state === 'overflow'"
          type="button"
          class="bg-argon-button shrink-0 cursor-pointer rounded-md px-4 py-1.5 font-semibold text-white"
          @click="basicEmitter.emit('openVaultingArgonCapitalOverlay')"
        >
          Add Securitization
        </button>
        <button
          v-else
          type="button"
          class="bg-argon-button shrink-0 cursor-pointer rounded-md px-4 py-1.5 font-semibold text-white"
          @click="basicEmitter.emit('openBondPurchaseOverlay', { vaultId: myVault.vaultId })"
        >
          Buy Bonds
        </button>
      </div>
      <div class="h-64">
        <TreemapChart
          v-if="bondMapTotal"
          :total="bondMapTotal"
          :items="bondMapItems"
          theme="argon"
          remainder-label="Unused Space"
          :remainder-minimum="10000"
          :remainder-display-value="formatMoney(bondMapRemainder)"
          @tile-click="handleBondTileClick"
        >
          <template #label="{ item }">
            <span
              v-if="bondLotsByMapId[item.key]?.lot.isFlexible"
              aria-label="Flexible bonds"
              class="inline-flex items-center gap-1.5"
            >
              <span
                v-if="item.width >= 80"
                class="shrink-0 rounded border border-current/40 px-1 py-0.5 text-xs leading-none font-semibold"
              >
                {{ item.isCompact || item.width < 100 ? 'F' : 'FLEX' }}
              </span>
              {{ item.label }}
            </span>
            <template v-else>{{ item.label }}</template>
          </template>
          <template #tooltip="{ item }">
            <div v-if="bondLotsByMapId[item.key]">
              <div class="flex items-center gap-2 font-semibold text-slate-700">
                <span v-if="bondLotsByMapId[item.key].lot.owner === myVault.createdVault?.operatorAccountId">
                  {{ controller.operatorName || 'You' }}
                </span>
                <span v-else>
                  {{
                    controller.operationalInvites.find(
                      invite => invite.defaultAccountId === bondLotsByMapId[item.key].lot.owner,
                    )?.name ?? 'External User'
                  }}
                </span>
                <template v-if="bondLotsByMapId[item.key].lot.isFlexible">
                  <span aria-hidden="true" class="ml-auto">·</span>
                  <!-- prettier-ignore -->
                  <span class="shrink-0 rounded border border-current/40 px-1 py-0.5 text-xs leading-none font-semibold">
                    Flex
                  </span>
                </template>
              </div>
              <div
                v-if="bondLotsByMapId[item.key].status === 'pending'"
                class="mt-2 border-t border-slate-400/30 pt-2 font-medium"
              >
                Activates
                {{
                  dayjs
                    .utc((miningFrames.currentTick + miningFrames.getFrameRewardTicksRemaining()) * TICK_MILLIS)
                    .local()
                    .format('MMMM D, h:mmA')
                }}
              </div>
              <dl
                v-else-if="
                  bondLotsByMapId[item.key].lot.isFlexible &&
                  bondLotsByMapId[item.key].capacityMicrogons < bondLotsByMapId[item.key].lot.bondMicrogons
                "
                class="mt-2 border-t border-slate-400/30 pt-2"
              >
                <div class="flex justify-between gap-4">
                  <dt>Displaced:</dt>
                  <dd class="text-right font-medium">
                    <FormattedMoney
                      :microgons="
                        bondLotsByMapId[item.key].lot.bondMicrogons - bondLotsByMapId[item.key].capacityMicrogons
                      "
                    />
                  </dd>
                </div>
              </dl>
            </div>
          </template>
        </TreemapChart>
        <div
          v-else
          class="flex h-full w-full flex-col items-center justify-center border-2 border-dashed border-slate-400/50 text-slate-400/70"
        >
          No Bonds Available
        </div>
      </div>
    </div>
    <VaultingAssetTable :assets="assets" label="Argon Bonds assets" @select="emit('select', $event)" />
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { bigIntMax, BondLot, TreasuryBonds } from '@argonprotocol/apps-core';
import { createNumeralHelpers } from '../lib/numeral.ts';
import { TICK_MILLIS } from '../lib/Env.ts';
import { getMyVault } from '../stores/vaults.ts';
import { getCurrency } from '../stores/currency.ts';
import { getArgonBonds } from '../stores/argonBonds.ts';
import { getMiningFrames } from '../stores/mainchain.ts';
import { useCertificationController } from '../stores/certificationController.ts';
import { useVaultingAssetBreakdown } from '../stores/vaultingAssetBreakdown.ts';
import VaultingAssetTable from '../components/VaultingAssetTable.vue';
import type { IVaultStabilizationAsset } from '../stores/vaultingAssetBreakdown.ts';
import TreemapChart, { type ITreemapItem, type TileStatus } from '../components/TreemapChart.vue';
import AlertIcon from '../assets/alert.svg?component';
import basicEmitter from '../emitters/basicEmitter.ts';

dayjs.extend(utc);

const emit = defineEmits<{ select: [asset: IVaultStabilizationAsset] }>();

type IBondMapLot = {
  id: string;
  lot: BondLot;
  status: TileStatus;
  capacityMicrogons: bigint;
};

const myVault = getMyVault();
const currency = getCurrency();
const argonBonds = getArgonBonds();
const miningFrames = getMiningFrames();
const controller = useCertificationController();
const vaultingBreakdown = useVaultingAssetBreakdown();

const { microgonToMoneyNm } = createNumeralHelpers(currency);

const vaultBondState = Vue.computed(() => {
  const vaultId = myVault.vaultId;
  return vaultId == null ? undefined : argonBonds.data.vaultsById[vaultId];
});
const currentBondMapLots = Vue.computed((): IBondMapLot[] => {
  const activeBondLots = (vaultBondState.value?.bondLots ?? []).filter(bondLot => bondLot.activeBonds > 0);
  const { flexibleBonds = 0, displacedFlexibleBonds = 0 } = vaultBondState.value ?? {};

  return activeBondLots.map(bondLot => {
    let capacityMicrogons = bondLot.activeBondMicrogons;
    if (bondLot.isFlexible && flexibleBonds > 0) {
      capacityMicrogons = (capacityMicrogons * BigInt(flexibleBonds - displacedFlexibleBonds)) / BigInt(flexibleBonds);
    }
    const participatesInFrame = vaultingBreakdown.currentFrameBondLotIds.has(bondLot.id);
    let status: TileStatus = 'pending';
    if (participatesInFrame) status = 'active';

    return {
      id: bondLot.id > 0 ? `lot:${bondLot.id}` : `account:${bondLot.owner}:${bondLot.id}`,
      lot: bondLot,
      status,
      capacityMicrogons,
    };
  });
});

const assets = Vue.computed((): IVaultStabilizationAsset[] =>
  currentBondMapLots.value.map(({ id, lot }) => ({ id, kind: 'bond', ownerAccount: lot.owner, bondLot: lot })),
);

const bondLotsByMapId = Vue.computed(() => Object.fromEntries(currentBondMapLots.value.map(lot => [lot.id, lot])));

const bondMapItems = Vue.computed(() =>
  currentBondMapLots.value.map(
    bondLot =>
      ({
        id: bondLot.id,
        label: formatMoney(bondLot.capacityMicrogons),
        amount: bondLot.capacityMicrogons,
        emphasis: bondLot.lot.owner === myVault.createdVault?.operatorAccountId ? 'strong' : 'default',
        status: bondLot.status,
      }) satisfies ITreemapItem,
  ),
);

const bondMapTotal = Vue.computed(() => {
  const used = bondMapItems.value.reduce((sum, item) => sum + item.amount, 0n);
  const capacity = BondLot.bondsToMicrogons(
    TreasuryBonds.getBondPurchaseCapacity(vaultingBreakdown.treasuryBondCapacityMicrogons),
  );
  return bigIntMax(used, capacity);
});

const bondMapRemainder = Vue.computed(() => {
  const used = bondMapItems.value.reduce((sum, item) => sum + item.amount, 0n);
  return bigIntMax(0n, bondMapTotal.value - used);
});

function handleBondTileClick(key: string) {
  const asset = assets.value.find(asset => asset.id === key);
  if (asset) emit('select', asset);
}

function formatMoney(value: bigint) {
  return microgonToMoneyNm(value).formatCurrency(currency.symbol, 1_000);
}
</script>
