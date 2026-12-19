<template>
  <span class="inline-flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
    <span
      v-for="token in tokenChoices"
      :key="token"
      :title="tokenNames[token]"
      class="inline-flex items-center gap-2 whitespace-nowrap"
    >
      <component :is="tokenIcons[token]" aria-hidden="true" class="size-5 shrink-0" />
      <span class="sr-only">{{ tokenNames[token] }}</span>
    </span>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { MoveToken, UnitOfMeasurement } from '@argonprotocol/apps-core';
import ArgonIcon from '../../assets/resources/argon.svg';
import ArgonotIcon from '../../assets/resources/argonot.svg';
import BitcoinIcon from '../../assets/wallets/tokens/bitcoin.svg';
import EthereumIcon from '../../assets/wallets/networks/ethereum.svg';

const props = defineProps<{
  token?: MoveToken | UnitOfMeasurement.ETH;
  tokens?: (MoveToken | UnitOfMeasurement.ETH)[];
}>();
const tokenIcons = {
  [MoveToken.ARGN]: ArgonIcon,
  [MoveToken.ARGNOT]: ArgonotIcon,
  [MoveToken.BTC]: BitcoinIcon,
  [UnitOfMeasurement.ETH]: EthereumIcon,
};
const tokenNames = {
  [MoveToken.ARGN]: 'Argon (ARGN)',
  [MoveToken.ARGNOT]: 'Argonot (ARGNOT)',
  [MoveToken.BTC]: 'Bitcoin (BTC)',
  [UnitOfMeasurement.ETH]: 'Ether (ETH)',
};
const tokenChoices = computed(() => props.tokens ?? (props.token ? [props.token] : []));
</script>
