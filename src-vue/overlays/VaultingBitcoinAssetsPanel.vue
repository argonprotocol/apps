<template>
  <div class="flex flex-col gap-6 text-slate-700">
    <div>
      <p v-if="vaultingBreakdown.bitcoinLiquidMicrogons === undefined" class="mb-3 text-sm text-slate-500">
        Secured Liquid value unavailable
      </p>
      <div
        v-if="
          myVault.vaultId !== undefined &&
          vaultingBreakdown.bitcoinLiquidSpace &&
          vaultingBreakdown.bitcoinLiquidSpace.state !== 'full'
        "
        role="status"
        aria-label="Bitcoin Liquids capacity"
        class="mb-1 flex items-center gap-3 px-3 py-2 text-sm"
        :class="
          vaultingBreakdown.bitcoinLiquidSpace.state === 'overflow'
            ? 'bg-argon-600 text-white'
            : 'border border-b-0 border-dashed border-slate-400/70 text-gray-600'
        "
      >
        <AlertIcon
          v-if="vaultingBreakdown.bitcoinLiquidSpace.state !== 'available'"
          class="size-6 shrink-0"
          aria-hidden="true"
        />
        <!-- prettier-ignore -->
        <p v-if="vaultingBreakdown.bitcoinLiquidSpace.state === 'overflow'" class="grow">
          OVERFILLED by
          <FormattedMoney :microgons="vaultingBreakdown.bitcoinLiquidSpace.overflowMicrogons" />. Maximize your earnings by adding securitization.
        </p>
        <p v-else-if="vaultingBreakdown.bitcoinLiquidSpace.state === 'underfilled'" class="grow">
          <FormattedMoney :microgons="vaultingBreakdown.bitcoinLiquidSpace.remainingMicrogons" />
          in unused Liquid space. Maximize your earnings by creating Bitcoin Liquids.
        </p>
        <p v-else class="grow">
          <FormattedMoney :microgons="vaultingBreakdown.bitcoinLiquidSpace.remainingMicrogons" />
          in unused Liquid space remaining.
        </p>
        <button
          v-if="vaultingBreakdown.bitcoinLiquidSpace.state === 'overflow'"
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
          @click="emit('createLiquid', myVault.vaultId)"
        >
          Create Bitcoin Liquid
        </button>
      </div>
      <div class="h-64">
        <TreemapChart
          :total="vaultingBreakdown.securityMicrogons"
          :items="bitcoinMapItems"
          theme="btc"
          remainder-label="Unused Space"
          :remainder-minimum="currency.priceIndex.getSatoshiPriceInTargetMicrogons(1000n)"
          :remainder-display-value="formatMoney(bitcoinMapRemainder)"
          @tile-click="handleBitcoinTileClick"
        >
          <template #label="{ item }">
            <span
              v-if="bitcoinMapLocks[item.key]?.isFlexible"
              aria-label="Flexible Bitcoin"
              class="inline-flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1"
            >
              <span
                v-if="item.width >= 80"
                class="shrink-0 rounded border border-current/40 px-1 py-0.5 text-xs leading-none font-semibold"
              >
                {{ item.isCompact || item.width < 100 ? 'F' : 'FLEX' }}
              </span>
              <span>{{ item.label }}</span>
            </span>
            <template v-else>{{ item.label }}</template>
          </template>
          <template #tooltip="{ item }">
            <div v-if="bitcoinMapLocks[item.key]">
              <div class="mb-2 flex items-center gap-2 border-b border-slate-400/30 pb-2 font-semibold text-slate-700">
                <span v-if="localLocksByUuid[item.key]">{{ controller.operatorName || 'You' }}</span>
                <span v-else>
                  {{
                    controller.operationalInvites.find(
                      invite => invite.defaultAccountId === bitcoinMapLocks[item.key].ownerAccount,
                    )?.name ?? 'External User'
                  }}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {{
                    numeral(
                      currency.convertSatToBtc(
                        bitcoinMapLocks[item.key].fundedSatoshis || bitcoinMapLocks[item.key].securitizedSatoshis,
                      ),
                    ).format('0,0.[00000000]')
                  }}
                  BTC
                </span>
                <template v-if="bitcoinMapLocks[item.key].isFlexible">
                  <span aria-hidden="true" class="ml-auto">·</span>
                  <!-- prettier-ignore -->
                  <span class="shrink-0 rounded border border-current/40 px-1 py-0.5 text-xs leading-none font-semibold">
                    Flex
                  </span>
                </template>
              </div>
              <dl>
                <div class="flex justify-between gap-4">
                  <dt>Market Value:</dt>
                  <dd class="text-right font-medium">
                    {{ currency.symbol
                    }}{{
                      satToMoneyNm(
                        bitcoinMapLocks[item.key].fundedSatoshis || bitcoinMapLocks[item.key].securitizedSatoshis,
                      ).format('0,0.[00]')
                    }}
                  </dd>
                </div>
                <div class="flex justify-between gap-4">
                  <dt>Securitization Used:</dt>
                  <dd class="text-right font-medium">
                    <template v-if="bitcoinMapSecuritization[item.key] > 0n">
                      <FormattedMoney
                        :microgons="bitcoinMapSecuritization[item.key]"
                        :fixedCurrency="UnitOfMeasurement.ARGN"
                      />
                    </template>
                    <template v-else>Pending</template>
                  </dd>
                </div>
              </dl>
              <!-- prettier-ignore -->
              <p v-if="item.key === bitcoinMapOverflow.lock?.id" class="mt-2 max-w-xs text-yellow-800">
                Bitcoin exceeds your vault's capacity by
                <FormattedMoney :microgons="bitcoinMapOverflow.microgons" />. Add securitization to cover it.
              </p>
            </div>
          </template>
          <template #displayValue="{ item }">
            <span
              v-if="item.key === bitcoinMapOverflow.lock?.id"
              aria-label="Bitcoin exceeds vault capacity"
              class="inline-flex items-center gap-1 text-yellow-800"
            >
              <AlertIcon class="size-4 shrink-0" />
              {{ item.displayValue }}
            </span>
            <span v-else class="opacity-60">{{ item.displayValue }}</span>
          </template>
          <template #footer="{ rectangles }">
            <Tooltip
              v-if="
                bitcoinMapOverflow.lock &&
                !rectangles.some(rect => rect.key === bitcoinMapOverflow.lock?.id && !rect.isCompact)
              "
              as-child
            >
              <div
                tabindex="0"
                aria-label="Bitcoin exceeds vault capacity"
                class="flex items-center justify-center gap-1 rounded border border-yellow-400 bg-yellow-100 px-2 py-1 text-sm text-yellow-800"
              >
                <AlertIcon class="size-4 shrink-0" />
                {{ bitcoinMapOverflow.lock?.label }} · {{ bitcoinMapOverflow.lock?.displayValue }}
              </div>
              <!-- prettier-ignore -->
              <template #content>
                Bitcoin exceeds your vault’s capacity by
                <FormattedMoney :microgons="bitcoinMapOverflow.microgons" />. Add securitization to cover it.
              </template>
            </Tooltip>
          </template>
        </TreemapChart>
      </div>
    </div>
    <VaultingAssetTable :assets="assets" label="Bitcoin Liquids assets" @select="emit('select', $event)">
      <template #status="{ asset }">
        <template v-if="asset.kind === 'liquid'">
          <span v-if="'isHistoryRecoveryPending' in asset.lock && asset.lock.isHistoryRecoveryPending">
            Details loading
          </span>
          <span v-else-if="asset.lock.fundedSatoshis === 0n">Awaiting funding</span>
          <span v-else-if="asset.lock.isFlexible">
            Flexible
            <template v-if="vaultingBreakdown.flexibleBitcoinDisplacementPercent === undefined">
              (displacement unavailable)
            </template>
            <!-- prettier-ignore -->
            <template v-else>
              (<FormattedPercent :value="vaultingBreakdown.flexibleBitcoinDisplacementPercent" />
              displaced)
            </template>
          </span>
          <span v-else-if="bitcoinMapItemsById[asset.id]?.status === 'pending'">Awaiting securitization</span>
          <span v-else-if="(asset.lock.fissionedSatoshis ?? 0n) > 0n">Liquid</span>
          <span v-else>Locked</span>
        </template>
      </template>
    </VaultingAssetTable>
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from '../components/FormattedMoney.vue';
import FormattedPercent from '../components/FormattedPercent.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { bigIntMax, type IBitcoinLock } from '@argonprotocol/apps-core';
import type { IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import type { IExternalBitcoinLock } from '../lib/MyVault.ts';
import numeral, { createNumeralHelpers } from '../lib/numeral.ts';
import { getMyVault } from '../stores/vaults.ts';
import { getCurrency } from '../stores/currency.ts';
import { getBitcoinLocks } from '../stores/bitcoin.ts';
import { useCertificationController } from '../stores/certificationController.ts';
import { allocateBitcoinVaultSpace, useVaultingAssetBreakdown } from '../stores/vaultingAssetBreakdown.ts';
import VaultingAssetTable from '../components/VaultingAssetTable.vue';
import type { IVaultStabilizationAsset } from '../stores/vaultingAssetBreakdown.ts';
import TreemapChart, { type ITreemapItem } from '../components/TreemapChart.vue';
import Tooltip from '../components/Tooltip.vue';
import AlertIcon from '../assets/alert.svg?component';
import basicEmitter from '../emitters/basicEmitter.ts';

const emit = defineEmits<{ select: [asset: IVaultStabilizationAsset]; createLiquid: [vaultId: number] }>();

type BitcoinMapItem = ITreemapItem & {
  id: string;
  amount: bigint;
  requiredMicrogons?: bigint;
  isLiquid?: boolean;
};

const myVault = getMyVault();
const bitcoinLocks = getBitcoinLocks();
const currency = getCurrency();
const controller = useCertificationController();
const vaultingBreakdown = useVaultingAssetBreakdown();

const { microgonToMoneyNm, satToMoneyNm } = createNumeralHelpers(currency);

const localVaultLocks = Vue.computed(() => {
  const vaultId = myVault.createdVault?.vaultId;
  if (!vaultId) return [];

  return bitcoinLocks
    .getAllLocks({ includeHistoryRecoveryPending: true })
    .filter(lock => lock.vaultId === vaultId && !bitcoinLocks.isInactiveForVaultDisplay(lock));
});

const localLocksByUuid = Vue.computed(() => {
  const map: Record<string, IBitcoinLockRecord> = {};
  for (const lock of localVaultLocks.value) {
    map[lock.uuid] = lock;
  }
  return map;
});

const bitcoinMapLocks = Vue.computed(() => {
  const locks: Record<string, IBitcoinLockRecord | IBitcoinLock> = { ...localLocksByUuid.value };
  for (const lock of Object.values(myVault.data.externalLocks)) {
    locks[`chain:${lock.lockId}`] = lock.lockDetails;
  }
  return locks;
});

const bitcoinMapSecuritization = Vue.computed(() => {
  const collateral: Record<string, bigint> = {};
  for (const [key, lock] of Object.entries(bitcoinMapLocks.value)) {
    if (
      lock.lockId === undefined ||
      lock.fundedSatoshis === 0n ||
      ('isHistoryRecoveryPending' in lock && lock.isHistoryRecoveryPending)
    ) {
      collateral[key] = 0n;
      continue;
    }
    collateral[key] = myVault.data.bitcoinCollateralByLockId[lock.lockId] ?? 0n;
  }
  return collateral;
});

const bitcoinMapItems = Vue.computed((): BitcoinMapItem[] => {
  const items: BitcoinMapItem[] = [];
  const allocations = allocateBitcoinVaultSpace(
    [...localVaultLocks.value, ...Object.values(myVault.data.externalLocks).map(lock => lock.lockDetails)],
    vaultingBreakdown.securityMicrogons,
    currency.priceIndex,
    myVault.data.bitcoinCollateralByLockId,
  );

  for (const lock of localVaultLocks.value) {
    const allocation = allocations.get(lock)!;
    const isLiquid = (lock.fissionedSatoshis ?? 0n) > 0n;
    const needsSecuritization = allocation.allocatedMicrogons < allocation.requiredMicrogons;
    const tileIsPending = bitcoinMapSecuritization.value[lock.uuid] === 0n || needsSecuritization;

    items.push({
      id: lock.uuid,
      label: formatLockLabel(lock),
      amount: allocation.allocatedMicrogons,
      requiredMicrogons: allocation.requiredMicrogons,
      isLiquid,
      displayValue: formatMoney(allocation.requiredMicrogons),
      emphasis: bitcoinLocks.isLockFunded(lock) && !lock.isHistoryRecoveryPending ? 'strong' : 'default',
      status: tileIsPending ? 'pending' : 'active',
    });
  }

  for (const extLock of Object.values(myVault.data.externalLocks)) {
    const allocation = allocations.get(extLock.lockDetails)!;
    const isLiquid = extLock.lockDetails.fissionedSatoshis > 0n;
    const needsSecuritization = allocation.allocatedMicrogons < allocation.requiredMicrogons;

    items.push({
      id: `chain:${extLock.lockId}`,
      label: formatLockLabel(extLock),
      amount: allocation.allocatedMicrogons,
      requiredMicrogons: allocation.requiredMicrogons,
      isLiquid,
      displayValue: formatMoney(allocation.requiredMicrogons),
      emphasis: 'strong',
      status:
        bitcoinMapSecuritization.value[`chain:${extLock.lockId}`] === 0n || needsSecuritization ? 'pending' : 'active',
    });
  }

  return items;
});

const bitcoinMapItemsById = Vue.computed(() => Object.fromEntries(bitcoinMapItems.value.map(item => [item.id, item])));

const bitcoinMapRemainder = Vue.computed(() => {
  const used = bitcoinMapItems.value.reduce((sum, item) => sum + item.amount, 0n);
  return bigIntMax(0n, vaultingBreakdown.securityMicrogons - used);
});

const bitcoinMapOverflow = Vue.computed(() => {
  let requiredTotal = 0n;
  let largestLock: BitcoinMapItem | undefined;
  let largestLiquid: BitcoinMapItem | undefined;
  for (const item of bitcoinMapItems.value) {
    const required = item.requiredMicrogons ?? item.amount;
    requiredTotal += required;
    if (item.amount === 0n) continue;

    if (item.isLiquid) {
      if (!largestLiquid || required > largestLiquid.requiredMicrogons!) largestLiquid = item;
      continue;
    }

    // The largest displayed ordinary lock carries the vault-wide warning, even if a later lock overflows.
    if (!largestLock || required > largestLock.requiredMicrogons!) largestLock = item;
  }
  const microgons = bigIntMax(0n, requiredTotal - vaultingBreakdown.securityMicrogons);
  if (microgons === 0n) return { microgons };
  return { microgons, lock: largestLock ?? largestLiquid };
});

const assets = Vue.computed((): IVaultStabilizationAsset[] =>
  Object.entries(bitcoinMapLocks.value).map(([id, lock]) => ({
    id,
    kind: 'liquid',
    ownerAccount: lock.ownerAccount,
    lock,
  })),
);

function handleBitcoinTileClick(key: string) {
  const asset = assets.value.find(asset => asset.id === key);
  if (asset) emit('select', asset);
}

function formatMoney(value: bigint) {
  return microgonToMoneyNm(value).formatCurrency(currency.symbol, 1_000);
}

function formatLockLabel(lock: Pick<IExternalBitcoinLock, 'satoshis'> | IBitcoinLockRecord): string {
  const satoshis = 'satoshis' in lock ? lock.satoshis : lock.fundedSatoshis || lock.securitizedSatoshis;
  const btc = currency.convertSatToBtc(satoshis);
  return `${numeral(btc).format('0,0.[0000]')} BTC`;
}
</script>
