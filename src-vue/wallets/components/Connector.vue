<template>
  <div
    :data-wallet-connector-id="connectorId"
    :class="[props.wallet ? 'bg-white' : 'bg-black']"
    class="relative z-20 size-24 rounded-full border border-black shadow-md/25"
  >
    <component
      :is="walletType === WalletType.bitcoin ? ConnectorChannel : ConnectorTransfer"
      v-model:open="isConnectorPopoverOpen"
      :connectorId="connectorId"
      :direction="props.direction"
      v-bind="
        walletType === WalletType.bitcoin
          ? {
              wallet: bitcoinWallet,
              channelUuid: props.bitcoinChannelUuid,
              vaultId: props.bitcoinChannelVaultId,
            }
          : {
              moveToken: selectedTransferToken,
              walletName: ethereumWallet?.name,
              transferGuidance: props.transferGuidance,
            }
      "
    >
      <button
        class="relative flex h-full w-full cursor-pointer items-center justify-center rounded-full p-2 text-black/70 focus:outline-none"
        @click="openConnector"
      >
        <div>
          <div
            :class="[
              props.wallet ? 'bg-argon-900/20 hover:bg-argon-900/10' : 'bg-argon-100/30 hover:bg-argon-100/40',
              isConnectorPopoverOpen ? 'bg-argon-900/10!' : '',
              transferPulseClass,
            ]"
            class="pointer-events-none absolute inset-0 rounded-full p-2"
          >
            <div class="h-full w-full rounded-full border border-dashed border-black" />
          </div>
        </div>
        <BitcoinNetworkLogo v-if="walletType === WalletType.bitcoin" class="relative z-10 w-10" />
        <EthereumNetworkLogo v-else-if="walletType === WalletType.ethereum" class="relative z-10 w-10" />
        <span v-else class="text relative -top-1 z-10 text-7xl font-light text-white/20">+</span>
      </button>
    </component>
    <ArrowCalloutButton
      v-if="props.guidance && !isConnectorPopoverOpen"
      :guidance="props.guidance"
      :direction="props.direction"
      class="absolute top-1/2 z-50 -translate-y-1/2"
      :class="props.direction === 'left' ? 'left-full ml-3' : 'right-full mr-3'"
    />
    <div
      v-if="ethereumWallet"
      class="text-md text-argon-900/70 absolute -top-2 left-1/2 flex -translate-x-1/2 flex-row"
    >
      <ConnectorTokensMenu
        :connectorId="connectorId"
        :microgons="ethereumWallet.data.availableMicrogons"
        :micronots="ethereumWallet.data.availableMicronots"
        @selectToken="openTransferPopover"
      >
        <template #default="{ isOpen }">
          <button class="cursor-pointer rounded-lg border border-black/80 bg-white focus:outline-none">
            <span
              class="hover:bg-argon-900/10 block rounded-lg px-2 inset-shadow-xs inset-shadow-white"
              :class="isOpen ? 'bg-argon-900/10' : 'bg-argon-900/20'"
            >
              {{ currency.symbol
              }}{{
                microgonToMoneyNm(getWalletArgonValue(ethereumWallet.data, currency)).formatIfElse(
                  '< 100',
                  '0,0.00',
                  '0,0',
                )
              }}
            </span>
          </button>
        </template>
      </ConnectorTokensMenu>
    </div>
    <template v-else-if="securitizationHoldChannel">
      <!-- prettier-ignore -->
      <div class="text-md text-argon-900/70 absolute -top-2 left-1/2 -translate-x-1/2 rounded-lg border border-black/80 bg-white whitespace-nowrap">
        <span class="bg-argon-900/20 flex items-center gap-1 rounded-lg px-2 inset-shadow-xs inset-shadow-white">
          {{ currency.symbol
          }}{{ microgonToMoneyNm(remainingCoverageMicrogons).formatIfElse('< 100', '0,0.00', '0,0') }}
        </span>
      </div>
    </template>
    <div
      v-if="props.wallet"
      class="absolute top-full left-1/2 -translate-x-1/2 translate-y-1 text-center whitespace-nowrap text-white"
    >
      <div
        class="cursor-pointer text-lg font-bold opacity-60"
        @click="
          openConnector();
          isConnectorPopoverOpen = true;
        "
      >
        <template v-if="walletType === WalletType.bitcoin">Bitcoin</template>
        <template v-else-if="ethereumWallet">{{ ethereumWallet.name }}</template>
      </div>
      <template v-if="walletType === WalletType.bitcoin">
        <CopyToClipboard
          v-if="securitizationHoldChannelAddress"
          :content="securitizationHoldChannelAddress"
          data-testid="Connector.bitcoinChannelAddress"
          class="relative -top-0.5 cursor-pointer font-mono text-sm"
        >
          <span class="flex items-center justify-center gap-1 opacity-60 hover:opacity-80">
            <span>{{ abbreviateAddress(securitizationHoldChannelAddress, 6) }}</span>
            <CopyIcon class="h-3.5 w-3.5 shrink-0" />
          </span>
          <template #copying>
            <span class="flex h-full w-full items-center justify-center gap-1 rounded bg-[#f1f3f7] text-slate-700">
              <span>{{ abbreviateAddress(securitizationHoldChannelAddress, 6) }}</span>
              <CheckIcon class="h-3.5 w-3.5 shrink-0 stroke-2 text-green-700" />
            </span>
          </template>
        </CopyToClipboard>
        <div
          v-else
          class="text-md relative -top-0.5 cursor-pointer font-light italic opacity-60"
          @click="
            openConnector();
            isConnectorPopoverOpen = true;
          "
        >
          {{ channelsWithActiveHold.length > 1 ? 'Receive Bitcoin' : 'Create Channel' }}
        </div>
      </template>
      <template v-else></template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { MoveToken } from '@argonprotocol/apps-core';
import { CheckIcon } from '@heroicons/vue/24/outline';
import * as Vue from 'vue';
import CopyIcon from '../../assets/copy.svg';
import BitcoinNetworkLogo from '../../assets/networks/bitcoin.svg';
import CopyToClipboard from '../../components/CopyToClipboard.vue';
import ArrowCalloutButton from '../../components/ArrowCalloutButton.vue';
import EthereumNetworkLogo from '../../assets/networks/ethereum.svg';
import ConnectorChannel from './ConnectorChannel.vue';
import ConnectorTokensMenu from './ConnectorTokensMenu.vue';
import ConnectorTransfer from './ConnectorTransfer.vue';
import { getCurrency } from '../../stores/currency.ts';
import { getWalletArgonValue, WalletType } from '../../lib/Wallet.ts';
import type { WalletForBitcoin } from '../../lib/WalletForBitcoin.ts';
import type { WalletForEthereum } from '../../lib/WalletForEthereum.ts';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { abbreviateAddress } from '../../lib/Utils.ts';
import type { ICrosschainTransferDirection } from './crosschainTransferView.ts';

const props = withDefaults(
  defineProps<{
    bitcoinChannelUuid?: string;
    bitcoinChannelVaultId?: number;
    direction: 'right' | 'left';
    guidance?: string;
    transferGuidance?: string;
    wallet?: WalletForBitcoin | WalletForEthereum;
    open: boolean;
    transferDirections?: ICrosschainTransferDirection[];
  }>(),
  {},
);

const emit = defineEmits<{
  (event: 'update:open', value: boolean): void;
  (event: 'addConnector'): void;
}>();

const currency = getCurrency();
const isConnectorPopoverOpen = Vue.computed({
  get: () => props.open,
  set: value => emit('update:open', value),
});

const selectedTransferToken = Vue.ref<MoveToken.ARGN | MoveToken.ARGNOT>();
const walletType = Vue.computed(() => props.wallet?.type);

const ethereumWallet = Vue.computed(() => {
  return props.wallet?.type === WalletType.ethereum ? props.wallet : undefined;
});
const bitcoinWallet = Vue.computed(() => {
  return props.wallet?.type === WalletType.bitcoin ? props.wallet : undefined;
});

const channelsWithActiveHold = Vue.computed(
  () =>
    bitcoinWallet.value?.getChannelsWithActiveSecuritizationHold(
      props.bitcoinChannelVaultId,
      props.bitcoinChannelUuid,
    ) ?? [],
);
const securitizationHoldChannel = Vue.computed(() => {
  if (channelsWithActiveHold.value.length === 1) return channelsWithActiveHold.value[0];
});
const remainingCoverageMicrogons = Vue.computed(() => {
  const wallet = bitcoinWallet.value;
  const channel = securitizationHoldChannel.value;
  if (!wallet || !channel) return 0n;

  return wallet.getRemainingChannelCoverage(channel);
});
const securitizationHoldChannelAddress = Vue.computed(() => {
  const channel = securitizationHoldChannel.value;
  if (!channel?.scriptDetails || !bitcoinWallet.value) return '';

  return bitcoinWallet.value.getChannelFundingAddress(channel);
});

const connectorId = Vue.computed(() => {
  if (walletType.value === WalletType.bitcoin) return WalletType.bitcoin;

  return ethereumWallet.value?.id?.toString();
});

const transferPulseClass = Vue.computed(() => {
  if (props.transferDirections?.length === 2) return 'connector-transfer-pulse-both';
  if (props.transferDirections?.[0] === 'inbound') return 'connector-transfer-pulse-inbound';
  if (props.transferDirections?.[0] === 'outbound') return 'connector-transfer-pulse-outbound';

  return '';
});

const { microgonToMoneyNm } = createNumeralHelpers(currency);

function openTransferPopover(moveToken: MoveToken.ARGN | MoveToken.ARGNOT) {
  selectedTransferToken.value = moveToken;
  isConnectorPopoverOpen.value = true;
}

function openConnector() {
  selectedTransferToken.value = undefined;

  if (!props.wallet) emit('addConnector');
}
</script>

<style scoped>
.connector-transfer-pulse-inbound {
  animation: connector-transfer-pulse-inbound 2.6s ease-in-out infinite;
}

.connector-transfer-pulse-outbound {
  animation: connector-transfer-pulse-outbound 2.6s ease-in-out infinite;
}

.connector-transfer-pulse-both {
  animation: connector-transfer-pulse-both 5.2s ease-in-out infinite;
}

@keyframes connector-transfer-pulse-inbound {
  0%,
  16%,
  100% {
    box-shadow: 0 0 0 0 rgb(162 76 184 / 0%);
    transform: scale(1);
  }
  8% {
    box-shadow: 0 0 0 7px rgb(162 76 184 / 20%);
    transform: scale(1.035);
  }
}

@keyframes connector-transfer-pulse-outbound {
  0%,
  68%,
  86%,
  100% {
    box-shadow: 0 0 0 0 rgb(162 76 184 / 0%);
    transform: scale(1);
  }
  77% {
    box-shadow: 0 0 0 7px rgb(162 76 184 / 20%);
    transform: scale(1.035);
  }
}

@keyframes connector-transfer-pulse-both {
  0%,
  8%,
  81%,
  91%,
  100% {
    box-shadow: 0 0 0 0 rgb(162 76 184 / 0%);
    transform: scale(1);
  }
  4%,
  86% {
    box-shadow: 0 0 0 7px rgb(162 76 184 / 20%);
    transform: scale(1.035);
  }
}
</style>
