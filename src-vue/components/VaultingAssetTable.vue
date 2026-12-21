<template>
  <div ref="tableRef" class="-mx-6">
    <table class="w-full table-fixed border-separate border-spacing-0 bg-white text-sm" :aria-label="label">
      <thead
        ref="headerRef"
        class="sticky z-10 bg-white outline outline-white"
        style="top: var(--vault-assets-tabs-height, 0px)"
      >
        <tr
          class="h-11 text-left font-bold text-slate-600"
          :class="tableTop < headerTop ? 'bg-argon-100/10' : 'bg-white'"
        >
          <th class="w-1/4 border-b border-slate-300 py-2 pr-2 pl-5">Asset</th>
          <th class="border-b border-slate-300 px-2 py-2">Owner</th>
          <th class="w-1/5 border-b border-slate-300 px-2 py-2">Status</th>
          <th class="w-1/4 border-b border-slate-300 py-2 pr-5 pl-2 text-right">Amount</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="asset in assets" :key="asset.id" class="h-11" :data-asset-id="asset.id">
          <td class="border-b border-slate-200 py-2 pr-2 pl-5">
            <button
              type="button"
              class="cursor-pointer text-left whitespace-nowrap hover:underline disabled:cursor-default disabled:no-underline"
              :disabled="
                asset.kind === 'liquid' &&
                'isHistoryRecoveryPending' in asset.lock &&
                asset.lock.isHistoryRecoveryPending
              "
              @click="emit('select', asset)"
            >
              <template v-if="asset.kind === 'argonot'">Argonots</template>
              <template v-else-if="asset.kind === 'bond'">
                Argon Bonds
                <span v-if="asset.bondLot.id > 0" class="text-sm text-slate-500">(Lot #{{ asset.bondLot.id }})</span>
              </template>
              <template v-else>
                <span v-if="(asset.lock.fissionedSatoshis ?? 0n) > 0n">Bitcoin Liquid</span>
                <span v-else>Bitcoin Lock</span>
                <span v-if="asset.lock.lockId !== undefined" class="text-sm text-slate-500">
                  (Lock #{{ asset.lock.lockId }})
                </span>
              </template>
            </button>
          </td>
          <td class="border-b border-slate-200 px-2 py-2">
            <CopyToClipboard
              v-if="asset.ownerAccount"
              :content="asset.ownerAccount"
              class="inline-block max-w-full align-middle"
            >
              <button type="button" aria-label="Copy owner account address" class="block max-w-full cursor-pointer">
                <ContactAddress
                  :address="asset.ownerAccount"
                  :label="addressBook.getName(asset.ownerAccount)"
                  :isOwn="addressBook.isOwnAddress(asset.ownerAccount)"
                />
              </button>
              <template #copying>
                <span class="text-argon-600 pointer-events-none rounded bg-white px-2 font-bold">Copied</span>
              </template>
            </CopyToClipboard>
            <span v-else class="text-slate-500">Unknown Account</span>
          </td>
          <td class="border-b border-slate-200 px-2 py-2 text-slate-500">
            <slot name="status" :asset="asset">
              <span v-if="asset.kind === 'argonot'">Held</span>
              <template v-else-if="asset.kind === 'bond'">
                <span v-if="!breakdown.currentFrameBondLotIds.has(asset.bondLot.id)">Activates next financial day</span>
                <span v-else-if="asset.bondLot.isFlexible">
                  Flexible
                  <template v-if="breakdown.flexibleBondDisplacementPercent === undefined">
                    (displacement unavailable)
                  </template>
                  <!-- prettier-ignore -->
                  <template v-else>
                    (<FormattedPercent :value="breakdown.flexibleBondDisplacementPercent" />
                    displaced)
                  </template>
                </span>
                <span v-else>Active</span>
              </template>
              <span v-else-if="'isHistoryRecoveryPending' in asset.lock && asset.lock.isHistoryRecoveryPending">
                Details loading
              </span>
              <span v-else-if="asset.lock.isFlexible">
                Flexible
                <template v-if="breakdown.flexibleBitcoinDisplacementPercent === undefined">
                  (displacement unavailable)
                </template>
                <!-- prettier-ignore -->
                <template v-else>
                  (<FormattedPercent :value="breakdown.flexibleBitcoinDisplacementPercent" />
                  displaced)
                </template>
              </span>
              <span v-else>Secured</span>
            </slot>
          </td>
          <td class="border-b border-slate-200 py-2 pr-5 pl-2 text-right font-mono">
            <template v-if="asset.kind === 'argonot'">
              <FormattedMoney
                :micronots="asset.micronots"
                :fixedCurrency="UnitOfMeasurement.ARGNOT"
                :decimals="6"
                :trimDecimals="true"
              />
              ARGNOT
            </template>
            <template v-else-if="asset.kind === 'bond'">
              {{ numeral(asset.bondLot.activeBonds).format('0,0') }} bonds
            </template>
            <template v-else-if="(asset.lock.fissionedSatoshis ?? 0n) > 0n">
              {{ numeral(currency.convertSatToBtc(asset.lock.fissionedSatoshis ?? 0n)).format('0,0.[00000000]') }} BTC
            </template>
            <template v-else>
              {{
                numeral(currency.convertSatToBtc(asset.lock.fundedSatoshis || asset.lock.securitizedSatoshis)).format(
                  '0,0.[00000000]',
                )
              }}
              BTC
            </template>
          </td>
        </tr>
        <tr v-if="!assets.length">
          <td colspan="4" class="px-5 py-8 text-center text-slate-500">
            <slot name="empty">No assets attached to this vault.</slot>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from './FormattedMoney.vue';
import FormattedPercent from './FormattedPercent.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';
import { ref } from 'vue';
import { useElementBounding } from '@vueuse/core';
import ContactAddress from './ContactAddress.vue';
import CopyToClipboard from './CopyToClipboard.vue';
import numeral from '../lib/numeral.ts';
import { getCurrency } from '../stores/currency.ts';
import { getAddressBook } from '../stores/addressBook.ts';
import { useVaultingAssetBreakdown, type IVaultStabilizationAsset } from '../stores/vaultingAssetBreakdown.ts';

defineProps<{ assets: IVaultStabilizationAsset[]; label: string }>();
const emit = defineEmits<{ select: [asset: IVaultStabilizationAsset] }>();

const tableRef = ref<HTMLElement>();
const headerRef = ref<HTMLElement>();
const { top: tableTop } = useElementBounding(tableRef);
const { top: headerTop } = useElementBounding(headerRef);

const currency = getCurrency();
const addressBook = getAddressBook();
const breakdown = useVaultingAssetBreakdown();
</script>
