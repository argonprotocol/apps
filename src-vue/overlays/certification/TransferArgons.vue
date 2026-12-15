<template>
  <div class="pl-2">
    <p class="text-md leading-7">
      ARGN can be purchased through decentralized exchanges like Uniswap on Ethereum. You'll need to add
      <FormattedMoney
        symbol=""
        :microgons="props.minimumTransferMicrogons"
        :fixedCurrency="UnitOfMeasurement.ARGN"
        :decimals="6"
        :trimDecimals="true"
      />
      ARGN to your wallet to complete the Treasury certification steps.
    </p>
    <p class="text-md mt-4 leading-7">
      When you start this task, we'll guide you to connect your Ethereum wallet and transfer ARGN into your Internal App
      Wallet.
    </p>
  </div>
</template>

<script setup lang="ts">
import FormattedMoney from '../../components/FormattedMoney.vue';
import { UnitOfMeasurement } from '@argonprotocol/apps-core';

const props = defineProps<{ minimumTransferMicrogons: bigint }>();
</script>
