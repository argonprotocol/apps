<template>
  <div v-if="hasTokens">
    <div class="mt-4 flex flex-col">
      <label class="mb-1 font-bold text-gray-500/80">Amount to Send</label>
      <div class="flex flex-row">
        <div :data-testid="props.testIdPrefix + '.amount'" class="w-8/12">
          <InputToken
            v-model="tokensToMove"
            :min="minimumAmount"
            :max="maxValue"
            :unitsPerToken="selectedMoveToken === MoveToken.BTC ? SATOSHIS_PER_BITCOIN : undefined"
            :maxDecimals="selectedMoveToken === MoveToken.BTC ? 8 : 2"
            class="rounded-r-none border-r-0"
          />
        </div>
        <div class="w-4/12">
          <InputMenu
            v-model="selectedMoveToken"
            :options="tokenOptions"
            :dataTestid="props.testIdPrefix + '.token'"
            class="rounded-l-none"
          />
        </div>
      </div>
      <SliderRoot
        v-model="sliderValue"
        class="relative mt-2 flex h-5 w-full touch-none items-center select-none"
        :min="0"
        :max="100"
        :disabled="maxValue < minimumAmount"
        :step="selectedMoveToken === MoveToken.BTC ? 1 : 0.01"
        @pointerdown.capture="isSliding = true"
        @pointerup="isSliding = false"
        @pointercancel="isSliding = false"
        @lostpointercapture="isSliding = false"
      >
        <SliderTrack class="relative h-2 grow rounded-full bg-gray-500/30">
          <SliderRange class="bg-argon-600/50 absolute h-full rounded-full" />
        </SliderTrack>
        <!-- prettier-ignore -->
        <SliderThumb class="block h-6 w-6 rounded-full border border-gray-400 bg-white shadow-sm focus:outline-none" />
      </SliderRoot>
      <div class="mt-1 flex justify-between text-xs text-stone-400">
        <span>{{ microgonToArgonNm(minimumAmount).format('0,0.[00]') }} {{ selectedMoveToken }}</span>
        <span v-if="selectedMoveToken === MoveToken.BTC" :data-testid="props.testIdPrefix + '.maximum'">
          {{ satToBtcNm(maxValue).format('0,0.[00000000]') }} BTC
        </span>
        <span v-else>{{ microgonToArgonNm(maxValue).format('0,0.[00]') }} {{ selectedMoveToken }}</span>
      </div>
    </div>

    <div :data-testid="props.testIdPrefix + '.destination'" class="mt-6 flex flex-col gap-x-3">
      <label class="mb-1 font-bold text-gray-500/80">Send To</label>
      <InputMenu
        v-if="showDestinationMenu"
        v-model="destination"
        :options="destinationOptions"
        :selectFirst="true"
        :dataTestid="props.testIdPrefix + '.destinationMenu'"
        class="w-full"
      />
      <div
        v-else
        class="grow truncate rounded-md border border-slate-900/20 px-2 py-1.5 whitespace-nowrap text-gray-500/80"
      >
        {{ destinationLabel }}
      </div>
      <input
        v-if="showDestinationAddress && (!selectedBitcoinVault || !!selectedBitcoinVault.address)"
        v-model="destinationAddress"
        :readonly="!!selectedBitcoinVault"
        data-testid="WalletTransferForm.destinationAddress"
        type="text"
        autocomplete="off"
        spellcheck="false"
        :placeholder="destinationAddressPlaceholder"
        class="mt-2 h-[30px] w-full rounded-md border bg-white px-2 font-mono text-sm outline-none placeholder:text-gray-400"
        :class="destinationAddressError ? 'border-red-400' : 'border-slate-700/50'"
      />
      <div v-if="destinationAddressError" class="mt-2 text-sm text-red-700">{{ destinationAddressError }}</div>
      <p
        v-if="isBitcoinTransfer && bitcoinDestinationScript && availableBitcoinSatoshis === 0n"
        class="mt-2 text-sm text-slate-500"
      >
        No Bitcoin is available outside this destination channel.
      </p>
    </div>

    <div v-if="isBitcoinTransfer" class="mt-6 flex flex-col gap-x-3">
      <label class="mb-1 font-bold text-gray-500/80">Bitcoin Network Speed</label>
      <InputMenu
        v-model="selectedBitcoinFeeRateKey"
        :options="bitcoinFeeRateOptions"
        :dataTestid="props.testIdPrefix + '.bitcoinFeeRate'"
      />
    </div>

    <div v-if="showFees" :data-testid="props.testIdPrefix + '.cost'" class="mt-6 flex flex-col gap-x-3">
      <label class="mb-1 font-bold text-gray-500/80">Cost of Send</label>
      <div class="border-b border-gray-300 text-sm">
        <div v-if="isBitcoinTransfer" class="flex flex-row border-t border-gray-300 py-2">
          <div class="grow">
            <Tooltip :asChild="true" content="The Bitcoin network fee is deducted from the amount you choose to send.">
              <span class="inline-flex cursor-help items-center gap-1">
                Bitcoin Network
                <InformationCircleIcon class="size-3.5 text-gray-400" />
              </span>
            </Tooltip>
          </div>
          <div class="relative ml-4 text-right">
            <span :class="{ 'opacity-20': isEstimatingFees }">
              {{ satToBtcNm(bitcoinFeeEstimate?.bitcoinFee ?? 0n).format('0,0.[00000000]') }} BTC ({{ currency.symbol
              }}{{
                microgonToMoneyNm(currency.convertSatToMicrogon(bitcoinFeeEstimate?.bitcoinFee ?? 0n)).format(
                  '0,0.000',
                )
              }})
            </span>
            <span
              v-if="isEstimatingFees"
              class="border-t-argon-600 absolute top-1/2 right-0 ml-2 size-3 -translate-y-1/2 animate-spin rounded-full border-2 border-slate-300"
            />
          </div>
        </div>
        <div v-if="feeEstimateWei != null" class="flex flex-row border-t border-gray-300 py-2">
          <div class="grow">Ethereum Network</div>
          <div class="relative">
            <span :class="{ 'opacity-20': isEstimatingFees }">
              {{ weiToEthNm(feeEstimateWei).format('0.[00000000000000000000000000000]') }} ETH
              <template v-if="currency.hasEthPrice">
                ({{ currency.symbol }}{{ weiToMoneyNm(feeEstimateWei).format('0,0.000') }})
              </template>
            </span>
            <span
              v-if="isEstimatingFees"
              class="border-t-argon-600 absolute top-1/2 right-0 ml-2 size-3 -translate-y-1/2 animate-spin rounded-full border-2 border-slate-300"
            />
          </div>
        </div>
        <div v-if="isBitcoinTransfer || argonFeeEstimate != null" class="flex flex-row border-t border-gray-300 py-2">
          <div class="grow">Argon Network</div>
          <div class="relative">
            <span :class="{ 'opacity-20': isEstimatingFees }">
              {{ microgonToArgonNm(argonFeeEstimate ?? 0n).format('0.[00000000]') }} ARGN ({{ currency.symbol
              }}{{ microgonToMoneyNm(argonFeeEstimate ?? 0n).format('0,0.000') }})
            </span>
            <span
              v-if="isEstimatingFees"
              class="border-t-argon-600 absolute top-1/2 right-0 ml-2 size-3 -translate-y-1/2 animate-spin rounded-full border-2 border-slate-300"
            />
          </div>
        </div>
        <div v-if="feeEstimateMicronot" class="flex flex-row">
          <div class="relative grow">
            &nbsp;
            <div class="absolute top-0 right-0 h-px w-1/2 bg-linear-to-r from-transparent to-gray-300" />
          </div>
          <div class="relative border-t border-gray-300 py-2">
            <span :class="{ 'opacity-20': isEstimatingFees }">
              {{ micronotToArgonotNm(feeEstimateMicronot).format('0.[00000000]') }} ARGNOT ({{ currency.symbol
              }}{{ micronotToMoneyNm(feeEstimateMicronot).format('0,0.000') }})
            </span>
            <span
              v-if="isEstimatingFees"
              class="border-t-argon-600 absolute top-1/2 right-0 ml-2 size-3 -translate-y-1/2 animate-spin rounded-full border-2 border-slate-300"
            />
          </div>
        </div>
      </div>
      <div
        v-if="showFeeError"
        class="mt-3 flex flex-row items-center rounded border border-red-100 bg-red-100/50 px-2 py-2 text-sm text-red-500"
      >
        <AlertIcon class="mr-2 w-5" />
        <span class="grow">
          <template v-if="feeEstimateError">{{ feeEstimateError }}</template>
          <template v-else-if="isBitcoinTransfer">Your Internal App Wallet does not have enough ARGN.</template>
          <template v-else-if="!hasSufficientArgonFeeBalance">
            Your Internal App Wallet does not have enough ARGN for the network fee.
          </template>
          <template v-else>Your {{ destinationLabel }} wallet does not have enough ETH.</template>
        </span>
        <button
          v-if="feeEstimateError"
          type="button"
          class="ml-3 shrink-0 cursor-pointer font-semibold underline"
          @click="feeEstimateRetry += 1"
        >
          Retry fee estimate
        </button>
      </div>
    </div>

    <div
      v-if="formError"
      data-testid="WalletTransferForm.error"
      class="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
    >
      {{ formError }}
    </div>
  </div>
  <div v-else class="mt-4">Your wallet is empty. There are no tokens to send.</div>
</template>

<script setup lang="ts">
import { DEFAULT_BITCOIN_FEE_RATES } from '../../lib/BitcoinMempool.ts';
import * as Vue from 'vue';
import {
  bigIntMax,
  ETHEREUM_MIN_TRANSFER_AMOUNT,
  getPercent,
  isValidArgonAccountAddress,
  MoveToken,
  percentOf,
  raceWithTimeout,
  SATOSHIS_PER_BITCOIN,
  type Vault,
} from '@argonprotocol/apps-core';
import { EvmContracts } from '@argonprotocol/mainchain';
import { addressBytesHex } from '@argonprotocol/bitcoin';
import { InformationCircleIcon } from '@heroicons/vue/24/outline';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui';
import AlertIcon from '../../assets/alert.svg';
import InputMenu, { type IOption } from '../../components/InputMenu.vue';
import InputToken from '../../components/InputToken.vue';
import Tooltip from '../../components/Tooltip.vue';
import { validateBitcoinAddressForNetwork } from '../../lib/BitcoinAddressValidation.ts';
import BitcoinLocks from '../../lib/BitcoinLocks.ts';
import BitcoinReleases from '../../lib/BitcoinReleases.ts';
import type { IEthereumMoveToken } from '../../lib/EthereumClient.ts';
import type { IArgonWalletType } from '../../interfaces/IEthereumInboundTransferTracker.ts';
import { WalletType } from '../../lib/Wallet.ts';
import { existentialDepositMicrogons, type WalletForArgon } from '../../lib/WalletForArgon.ts';
import type { WalletForBitcoin } from '../../lib/WalletForBitcoin.ts';
import type { WalletForEthereum } from '../../lib/WalletForEthereum.ts';
import { createNumeralHelpers } from '../../lib/numeral.ts';
import { getCurrency } from '../../stores/currency.ts';
import { getBitcoinLocks, getBitcoinTransactionOperations } from '../../stores/bitcoin.ts';
import { getEthereumMoveTracker } from '../../stores/moveFromEthereum.ts';
import { getEthereumOutboundTransferTracker } from '../../stores/moveToEthereum.ts';
import { getMoveCapital, getWalletKeys } from '../../stores/wallets.ts';
import { getMyVault } from '../../stores/vaults.ts';
import { getConfig } from '../../stores/config.ts';
import { BitcoinLockStatus } from '../../interfaces/IBitcoinLockRecord.ts';

type ITransferArgonWallet = WalletForArgon<'argon'> | WalletForArgon<'miningBot'>;
export type ITransferWallet = ITransferArgonWallet | WalletForEthereum | WalletForBitcoin;

type BitcoinVaultOption = IOption & {
  vaultId: number;
  isOwnedVault: boolean;
  address?: string;
  channelUuid?: string;
  error?: string;
};

const props = withDefaults(
  defineProps<{
    fromWallet: ITransferWallet;
    toWallets: ITransferWallet[];
    testIdPrefix?: string;
  }>(),
  { testIdPrefix: 'WalletTransferForm' },
);
const emit = defineEmits<{
  (event: 'selectDestinationWallet', wallet: ITransferWallet | undefined): void;
}>();

const currency = getCurrency();
const config = getConfig();
const myVault = getMyVault();
const bitcoinLocks = getBitcoinLocks();
const { bitcoinLockCreate, bitcoinLockRelease } = getBitcoinTransactionOperations();
const inboundTracker = getEthereumMoveTracker();
const outboundTracker = getEthereumOutboundTransferTracker();
const moveCapital = getMoveCapital();

const {
  microgonToArgonNm,
  microgonToMoneyNm,
  micronotToArgonotNm,
  micronotToMoneyNm,
  satToBtcNm,
  weiToEthNm,
  weiToMoneyNm,
} = createNumeralHelpers(currency);

const tokensToMove = Vue.ref(0n);
const selectedMoveToken = Vue.ref<MoveToken>(MoveToken.ARGN);
const isSliding = Vue.ref(false);

const destination = Vue.ref('');
const enteredAddress = Vue.ref('');
const feeEstimateRetry = Vue.ref(0);

const bitcoinWallet = Vue.computed(() =>
  props.toWallets.find((wallet): wallet is WalletForBitcoin => wallet.type === WalletType.bitcoin),
);
const bitcoinVaultOptions = Vue.computed(() => {
  const wallet = bitcoinWallet.value;
  const options: BitcoinVaultOption[] = [];
  if (selectedMoveToken.value !== MoveToken.BTC) return options;
  if (!wallet) return options;

  // Retrying rechecks funding windows that may have expired without a chain update.
  void feeEstimateRetry.value;

  const ownVaultId = myVault.createdVault?.vaultId ?? myVault.vaultId;
  const vaultChoices = [];
  if (ownVaultId != null) vaultChoices.push({ vaultId: ownVaultId, name: 'Your Vault' });

  const upstream = config.upstreamOperator;
  if (upstream?.vaultId != null && upstream.vaultId !== ownVaultId) {
    vaultChoices.push({ vaultId: upstream.vaultId, name: upstream.name || `Vault ${upstream.vaultId}` });
  }

  for (const choice of vaultChoices) {
    const isOwnedVault = choice.vaultId === ownVaultId;
    const channel = wallet.findReusableChannelLock({ vaultId: choice.vaultId, isOwnedVault });
    const option = { ...choice, value: `bitcoin:${choice.vaultId}`, isOwnedVault, channelUuid: channel?.uuid };

    if (!channel) {
      if (isOwnedVault) options.push(option);
      continue;
    }

    if (channel.status === BitcoinLockStatus.LockIsProcessingOnArgon) {
      if (isOwnedVault) options.push(option);
      continue;
    }

    try {
      const address = wallet.getChannelFundingAddress(channel);
      options.push({ ...option, value: `${option.value}:${address}`, address });
    } catch {
      if (isOwnedVault) options.push({ ...option, error: 'Unable to verify your vault’s receiving address.' });
    }
  }

  return options;
});

const selectedBitcoinVault = Vue.computed(() =>
  bitcoinVaultOptions.value.find(
    option => option.value === destination.value || `bitcoin:${option.vaultId}` === destination.value,
  ),
);
const receivingVault = Vue.computed(() => {
  const selected = selectedBitcoinVault.value;
  if (!selected?.isOwnedVault || selected.address || selected.error) return;

  const vault = myVault.createdVault;
  if (vault?.vaultId === selected.vaultId) return vault;
});
const destinationAddress = Vue.computed({
  get: () => {
    const vault = selectedBitcoinVault.value;
    if (vault) return vault.address ?? '';

    return enteredAddress.value;
  },
  set: (address: string) => (enteredAddress.value = address),
});

const destinationWallets = Vue.computed(() =>
  props.toWallets.filter(wallet =>
    selectedMoveToken.value === MoveToken.BTC ? wallet.type === WalletType.bitcoin : wallet.type !== WalletType.bitcoin,
  ),
);
const destinationOptions = Vue.computed<IOption[]>(() => [
  ...destinationWallets.value.map(wallet => ({
    name: getDestinationLabel(wallet),
    value: getDestinationValue(wallet),
  })),
  ...bitcoinVaultOptions.value,
]);
const selectedDestinationWallet = Vue.computed(() => {
  if (selectedBitcoinVault.value) return bitcoinWallet.value;

  return destinationWallets.value.find(wallet => getDestinationValue(wallet) === destination.value);
});

const destinationLabel = Vue.computed(() =>
  selectedDestinationWallet.value ? getDestinationLabel(selectedDestinationWallet.value) : '',
);
const showDestinationMenu = Vue.computed(
  () =>
    destinationOptions.value.length > 0 && (!isEthereumWallet(props.fromWallet) || destinationOptions.value.length > 1),
);
const showDestinationAddress = Vue.computed(
  () => isArgonWallet(props.fromWallet) && !isEthereumWallet(selectedDestinationWallet.value),
);
const destinationAddressPlaceholder = Vue.computed(() =>
  selectedDestinationWallet.value?.type === WalletType.bitcoin
    ? 'Enter Bitcoin network address'
    : 'Enter Argon network address',
);

const selectedEthereumMoveToken = Vue.computed<IEthereumMoveToken | undefined>(() => {
  if (selectedMoveToken.value === MoveToken.BTC) return;

  return selectedMoveToken.value;
});
const selectedEthereumWallet = Vue.computed(() => {
  if (isEthereumWallet(props.fromWallet)) return props.fromWallet;

  return isEthereumWallet(selectedDestinationWallet.value) ? selectedDestinationWallet.value : undefined;
});

const isDirectArgonTransfer = Vue.computed(
  () => isArgonWallet(props.fromWallet) && isArgonWallet(selectedDestinationWallet.value),
);
const isOutboundTransfer = Vue.computed(
  () => isArgonWallet(props.fromWallet) && isEthereumWallet(selectedDestinationWallet.value),
);
const isBitcoinTransfer = Vue.computed(
  () => selectedMoveToken.value === MoveToken.BTC && selectedDestinationWallet.value?.type === WalletType.bitcoin,
);
const minimumAmount = Vue.computed(() => (isEthereumWallet(props.fromWallet) ? ETHEREUM_MIN_TRANSFER_AMOUNT : 0n));

const bitcoinDestinationScript = Vue.computed(() => {
  const address = destinationAddress.value.trim();
  if (!address || validateBitcoinAddressForNetwork(address, bitcoinLocks.bitcoinNetwork)) return;

  return addressBytesHex(address, bitcoinLocks.bitcoinNetwork);
});
const sendableBitcoinChannels = Vue.computed(
  () => bitcoinWallet.value?.getSendableChannels(bitcoinDestinationScript.value) ?? [],
);

const minimumBitcoinRetainedSatoshis = Vue.ref<bigint>();
let minimumBitcoinRetainedSatoshisPromise: Promise<bigint> | undefined;
const availableBitcoinSatoshis = Vue.computed(() =>
  sendableBitcoinChannels.value.reduce((total, channel) => {
    const fissionedSatoshis = channel.fissionedSatoshis ?? 0n;
    if (fissionedSatoshis === 0n) return total + channel.fundedSatoshis;

    const retainedSatoshis = bigIntMax(fissionedSatoshis, minimumBitcoinRetainedSatoshis.value ?? fissionedSatoshis);
    return total + bigIntMax(channel.fundedSatoshis - retainedSatoshis, 0n);
  }, 0n),
);

const tokenOptions = Vue.computed<IOption[]>(() => {
  const options: IOption[] = [
    {
      name: 'ARGN',
      value: MoveToken.ARGN,
      disabled: getWalletAvailableAmount(props.fromWallet, MoveToken.ARGN) <= 0n,
    },
    {
      name: 'ARGNOT',
      value: MoveToken.ARGNOT,
      disabled: getWalletAvailableAmount(props.fromWallet, MoveToken.ARGNOT) <= 0n,
    },
  ];

  if (isArgonWallet(props.fromWallet)) {
    options.push({
      name: 'BTC',
      value: MoveToken.BTC,
      disabled: !bitcoinWallet.value?.getSendableChannels().length,
    });
  }

  return options;
});
const hasTokens = Vue.computed(() => {
  const sourceWallet = props.fromWallet;
  const hasArgonTokens = sourceWallet.data.availableMicrogons > 0n || sourceWallet.data.availableMicronots > 0n;
  if (isEthereumWallet(sourceWallet)) return hasArgonTokens;
  if (isArgonWallet(sourceWallet)) return hasArgonTokens || !!bitcoinWallet.value?.getSendableChannels().length;

  return false;
});

const maximumSpendableAmount = Vue.ref<bigint>();
const maximumTransferError = Vue.ref('');
const isCalculatingMaximum = Vue.ref(false);
const availableAmount = Vue.computed(() => {
  const moveToken = selectedEthereumMoveToken.value;
  if (moveToken && isEthereumWallet(props.fromWallet)) {
    return inboundTracker.getAvailableAmount(props.fromWallet, moveToken);
  }

  const rawAmount = getWalletAvailableAmount(props.fromWallet, selectedMoveToken.value);
  if (moveToken && isArgonWallet(props.fromWallet) && isEthereumWallet(selectedDestinationWallet.value)) {
    return bigIntMax(
      rawAmount -
        outboundTracker.getPendingAmount(props.fromWallet.address, selectedDestinationWallet.value.address, moveToken),
      0n,
    );
  }
  return rawAmount;
});
const maxValue = Vue.computed(() => maximumSpendableAmount.value ?? availableAmount.value);

const sliderValue = Vue.computed<number[]>({
  get: () => {
    const range = maxValue.value - minimumAmount.value;
    if (range <= 0n) return [0];

    return [getPercent(bigIntMax(tokensToMove.value - minimumAmount.value, 0n), range)];
  },
  set: ([percentage]) => {
    const range = maxValue.value - minimumAmount.value;
    if (range < 0n) return;

    tokensToMove.value = minimumAmount.value + percentOf(range, percentage ?? 0);
  },
});

const bitcoinFeeRates = Vue.ref(DEFAULT_BITCOIN_FEE_RATES);
const bitcoinFeeRateOptions = Vue.computed<IOption[]>(() =>
  Object.entries(bitcoinFeeRates.value).map(([key, rate]) => ({
    name: `${key.charAt(0).toUpperCase() + key.slice(1)} = ~${rate.estimatedMinutes} min`,
    value: key,
    sats: rate.feeRate,
  })),
);
const selectedBitcoinFeeRateKey = Vue.ref('medium');
const bitcoinFeeRatePerSatVb = Vue.computed(
  () =>
    bitcoinFeeRateOptions.value.find(option => option.value === selectedBitcoinFeeRateKey.value)?.sats ??
    DEFAULT_BITCOIN_FEE_RATES.medium.feeRate,
);

const bitcoinFeeEstimate = Vue.shallowRef<Awaited<ReturnType<typeof estimateBitcoinTransfer>>>();

const outboundQuote = Vue.ref<Awaited<ReturnType<typeof outboundTracker.quoteTransferOut>>>();
const directArgonFeeMicrogons = Vue.ref<bigint>();
const feeEstimateWei = Vue.ref<bigint>();
const feeEstimateMicrogon = Vue.ref<bigint>();
const feeEstimateMicronot = Vue.computed(() => {
  if (selectedMoveToken.value !== MoveToken.ARGNOT) return;

  return outboundQuote.value?.mintingAuthorityTip;
});

const showEthereumFees = Vue.computed(() => !!selectedEthereumMoveToken.value && !!selectedEthereumWallet.value);
const showFees = Vue.computed(
  () =>
    showEthereumFees.value ||
    (isDirectArgonTransfer.value && directArgonFeeMicrogons.value !== undefined) ||
    isBitcoinTransfer.value,
);

const ethereumBalanceWei = Vue.computed(
  () => selectedEthereumWallet.value?.data.otherTokens.find(token => token.symbol === 'ETH')?.value ?? 0n,
);
const hasSufficientEthereumFeeBalance = Vue.computed(
  () => !showEthereumFees.value || (feeEstimateWei.value != null && ethereumBalanceWei.value >= feeEstimateWei.value),
);
const hasSufficientArgonFeeBalance = Vue.computed(() => {
  if (!isOutboundTransfer.value || selectedMoveToken.value !== MoveToken.ARGNOT) return true;

  return (
    isArgonWallet(props.fromWallet) &&
    feeEstimateMicrogon.value != null &&
    props.fromWallet.data.availableMicrogons >= feeEstimateMicrogon.value + existentialDepositMicrogons
  );
});

const amountFeeEstimateError = Vue.ref('');
const isEstimatingFees = Vue.ref(false);
const argonFeeEstimate = Vue.computed(() => bitcoinFeeEstimate.value?.argonFee ?? feeEstimateMicrogon.value);
const feeEstimateError = Vue.computed(() => {
  if (amountFeeEstimateError.value) return amountFeeEstimateError.value;
  if (isOutboundTransfer.value) return maximumTransferError.value;

  return '';
});
const showFeeError = Vue.computed(() => {
  if (!showFees.value || tokensToMove.value <= 0n || isEstimatingFees.value) return false;
  if (feeEstimateError.value) return true;
  if (isOutboundTransfer.value && feeEstimateWei.value != null && !hasSufficientEthereumFeeBalance.value) return true;
  if (!hasSufficientArgonFeeBalance.value) return true;

  return isBitcoinTransfer.value && bitcoinFeeEstimate.value?.canAfford === false;
});

const bitcoinDestinationError = Vue.computed(() => {
  if (!isBitcoinTransfer.value) return '';

  const address = destinationAddress.value.trim();
  if (!address) return '';

  return validateBitcoinAddressForNetwork(address, bitcoinLocks.bitcoinNetwork);
});
const destinationAddressError = Vue.computed(() => {
  const selectedVault = selectedBitcoinVault.value;
  if (selectedVault?.error) return selectedVault.error;
  if (selectedVault && !selectedVault.address && !receivingVault.value) {
    return 'Your vault details are unavailable. Reopen Send once your vault has loaded.';
  }

  const address = destinationAddress.value.trim();
  if (!isDirectArgonTransfer.value || !address || isValidArgonAccountAddress(address)) return '';

  return 'Enter a valid Argon address.';
});
const hasValidDestination = Vue.computed(() => {
  if (!selectedDestinationWallet.value) return false;
  if (destinationAddressError.value) return false;
  if (!showDestinationAddress.value) return true;
  if (receivingVault.value) return true;

  return !!destinationAddress.value.trim();
});

const submissionError = Vue.ref('');
const formError = Vue.computed(() => {
  if (tokensToMove.value > 0n && tokensToMove.value < minimumAmount.value) {
    return `The minimum transfer from Ethereum is 0.01 ${selectedMoveToken.value}.`;
  }
  if (submissionError.value) return submissionError.value;
  if (!isOutboundTransfer.value && maximumTransferError.value) return maximumTransferError.value;

  return bitcoinDestinationError.value;
});
const isReady = Vue.computed(() => {
  if (isSliding.value || isCalculatingMaximum.value || isEstimatingFees.value) return false;
  if (feeEstimateError.value) return false;
  if (!hasValidDestination.value) return false;
  if (isBitcoinTransfer.value) {
    if (bitcoinDestinationError.value) return false;
  } else if (formError.value) {
    return false;
  }
  if (tokensToMove.value <= 0n || tokensToMove.value > maxValue.value) return false;

  if (isDirectArgonTransfer.value) return directArgonFeeMicrogons.value !== undefined;
  if (isBitcoinTransfer.value) return bitcoinFeeEstimate.value?.canAfford === true;
  if (isOutboundTransfer.value) {
    if (!outboundQuote.value?.amountToTransfer || !hasSufficientArgonFeeBalance.value) return false;
  }
  if (showEthereumFees.value) {
    if (isOutboundTransfer.value) return hasSufficientEthereumFeeBalance.value;

    return feeEstimateWei.value != null;
  }
  return true;
});

function getWalletAvailableAmount(wallet: ITransferWallet, moveToken: MoveToken): bigint {
  if (moveToken === MoveToken.ARGN) return wallet.data.availableMicrogons;
  if (moveToken === MoveToken.ARGNOT) return wallet.data.availableMicronots;

  return availableBitcoinSatoshis.value;
}

function getDestinationValue(wallet: ITransferWallet): string {
  if (wallet.type === WalletType.bitcoin) return WalletType.bitcoin;
  if (isEthereumWallet(wallet)) return `${WalletType.ethereum}:${wallet.id ?? wallet.address}`;

  return `${wallet.type}:${wallet.address}`;
}

function getDestinationLabel(wallet: ITransferWallet): string {
  if (isEthereumWallet(wallet)) return wallet.name;
  if (wallet.type === WalletType.bitcoin) return 'Bitcoin Network Address';

  return isEthereumWallet(props.fromWallet) ? 'Internal App Wallet' : 'Another Argon Wallet';
}

function isEthereumWallet(wallet: ITransferWallet | undefined): wallet is WalletForEthereum {
  return wallet?.type === WalletType.ethereum;
}

function isArgonWallet(wallet: ITransferWallet | undefined): wallet is ITransferArgonWallet {
  return wallet?.type === WalletType.argon;
}

function setFormError(error: string): void {
  submissionError.value = error;
}

function setMoveToken(moveToken: MoveToken): void {
  if (tokenOptions.value.some(option => option.value === moveToken)) selectedMoveToken.value = moveToken;
}

Vue.watch(
  destinationOptions,
  options => {
    if (options.some(option => option.value === destination.value)) return;

    // Keep a selected vault when its first receiving address becomes ready.
    const readyVault = bitcoinVaultOptions.value.find(
      option => option.address && destination.value === `bitcoin:${option.vaultId}`,
    );
    destination.value = readyVault?.value ?? options[0]?.value ?? '';
    enteredAddress.value = '';
  },
  { immediate: true },
);

Vue.watch(selectedDestinationWallet, wallet => emit('selectDestinationWallet', wallet), {
  immediate: true,
  flush: 'post',
});

Vue.watch(
  () => [tokensToMove.value, selectedMoveToken.value, destination.value, destinationAddress.value] as const,
  () => {
    submissionError.value = '';
    outboundQuote.value = undefined;
  },
);

Vue.watch(
  () =>
    [
      selectedMoveToken.value,
      destination.value,
      destinationAddress.value,
      availableAmount.value,
      props.fromWallet.data.availableMicrogons,
      feeEstimateRetry.value,
    ] as const,
  async ([moveToken, _destination, address, available], _oldValues, onCleanup) => {
    maximumTransferError.value = '';
    maximumSpendableAmount.value = undefined;
    directArgonFeeMicrogons.value = undefined;

    const destinationWallet = selectedDestinationWallet.value;
    if (!isArgonWallet(props.fromWallet) || moveToken === MoveToken.BTC || available <= 0n) {
      isCalculatingMaximum.value = false;
      return;
    }
    if (!isEthereumWallet(destinationWallet) && !isArgonWallet(destinationWallet)) {
      isCalculatingMaximum.value = false;
      return;
    }
    if (isArgonWallet(destinationWallet) && !isValidArgonAccountAddress(address.trim())) {
      isCalculatingMaximum.value = false;
      return;
    }

    let cancelled = false;
    onCleanup(() => (cancelled = true));

    isCalculatingMaximum.value = true;

    try {
      if (isEthereumWallet(destinationWallet)) {
        const quote = await raceWithTimeout(
          outboundTracker.quoteTransferOut({
            amount: available,
            availableAmount: available,
            moveToken,
            sourceWalletType: WalletType.argon,
            ethereumWallet: destinationWallet,
          }),
          30_000,
          () => {
            throw new Error('Fee estimation timed out. Check your connection and try again.');
          },
        );
        if (!cancelled) maximumSpendableAmount.value = quote.amountToTransfer;
      } else {
        const quote = await moveCapital.getExternalTransferQuote({
          destinationAddress: address,
          moveToken,
          availableMicrogons: props.fromWallet.data.availableMicrogons,
          availableMicronots: props.fromWallet.data.availableMicronots,
        });
        if (!cancelled) {
          maximumSpendableAmount.value = quote.maximumAmount;
          directArgonFeeMicrogons.value = quote.transactionFeeMicrogons;
          feeEstimateMicrogon.value = quote.transactionFeeMicrogons;
        }
      }
    } catch (error) {
      if (!cancelled) {
        let errorMessage = 'Unable to calculate the maximum transfer.';
        if (error instanceof Error) errorMessage = error.message;
        maximumTransferError.value = errorMessage;
      }
    } finally {
      if (!cancelled) isCalculatingMaximum.value = false;
    }
  },
  { immediate: true },
);

Vue.watch(
  maxValue,
  max => {
    if (tokensToMove.value === 0n || tokensToMove.value > max) tokensToMove.value = max;
  },
  { immediate: true },
);

Vue.watch(
  [
    isSliding,
    tokensToMove,
    selectedMoveToken,
    destination,
    destinationAddress,
    receivingVault,
    bitcoinFeeRatePerSatVb,
    feeEstimateRetry,
    availableAmount,
  ],
  async ([sliding, amount], _oldValues, onCleanup) => {
    amountFeeEstimateError.value = '';
    outboundQuote.value = undefined;
    if (sliding) {
      isEstimatingFees.value = false;
      return;
    }

    if (isBitcoinTransfer.value) {
      bitcoinFeeEstimate.value = undefined;
      feeEstimateWei.value = undefined;
      feeEstimateMicrogon.value = undefined;
      isEstimatingFees.value = false;
      if (amount <= 0n) return;

      const address = destinationAddress.value.trim();
      const vault = receivingVault.value;
      if (!address && !vault) return;
      if (destinationAddressError.value) return;
      if (bitcoinDestinationError.value) return;

      const input = { amount, address, feeRate: bitcoinFeeRatePerSatVb.value, receivingVault: vault };
      let cancelled = false;
      onCleanup(() => (cancelled = true));

      isEstimatingFees.value = true;

      try {
        const quote = await raceWithTimeout(estimateBitcoinTransfer(input), 30_000, () => {
          throw new Error('Fee estimation timed out. Check your connection and try again.');
        });
        if (!cancelled) bitcoinFeeEstimate.value = quote;
      } catch (error) {
        if (!cancelled) {
          amountFeeEstimateError.value =
            error instanceof Error ? error.message : 'Unable to estimate the transfer fees.';
        }
      } finally {
        if (!cancelled) isEstimatingFees.value = false;
      }
      return;
    }

    bitcoinFeeEstimate.value = undefined;
    const moveToken = selectedEthereumMoveToken.value;
    const ethereumWallet = selectedEthereumWallet.value;
    if (isDirectArgonTransfer.value || amount <= 0n || !moveToken || !ethereumWallet) {
      feeEstimateWei.value = undefined;
      feeEstimateMicrogon.value = directArgonFeeMicrogons.value;
      isEstimatingFees.value = false;
      return;
    }

    let cancelled = false;
    onCleanup(() => (cancelled = true));

    isEstimatingFees.value = true;

    try {
      if (isEthereumWallet(props.fromWallet)) {
        const estimate = await inboundTracker.estimateFeeWei({
          moveToken,
          amountBaseUnits: amount * EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE,
          targetWalletType: WalletType.argon,
          ethereumWallet: props.fromWallet,
        });
        if (!cancelled) {
          feeEstimateWei.value = estimate;
          feeEstimateMicrogon.value = undefined;
        }
      } else if (isArgonWallet(props.fromWallet) && isEthereumWallet(selectedDestinationWallet.value)) {
        const quote = await outboundTracker.quoteTransferOut({
          amount,
          availableAmount: availableAmount.value,
          moveToken,
          sourceWalletType: WalletType.argon,
          ethereumWallet: selectedDestinationWallet.value,
        });
        if (cancelled) return;

        if (quote.amountToTransfer <= 0n) throw new Error('Enter a larger amount to cover the transfer costs.');
        if (quote.amountToTransfer !== amount) {
          tokensToMove.value = quote.amountToTransfer;
          return;
        }

        const ethereumFeeRange = await outboundTracker.estimateFeeRangeWei({
          moveToken,
          amount: quote.amountToTransfer,
          ethereumWallet: selectedDestinationWallet.value,
        });

        if (!cancelled) {
          let argonNetworkCost = quote.transactionFeeMicrogons;
          if (moveToken === MoveToken.ARGN) {
            argonNetworkCost += quote.mintingAuthorityTip;
          }

          outboundQuote.value = quote;
          feeEstimateWei.value = ethereumFeeRange?.[1];
          feeEstimateMicrogon.value = argonNetworkCost;
        }
      }
    } catch (error) {
      if (!cancelled) {
        feeEstimateWei.value = undefined;
        feeEstimateMicrogon.value = undefined;
        let errorMessage = 'Unable to estimate the transfer fees.';
        if (error instanceof Error) errorMessage = error.message;
        amountFeeEstimateError.value = errorMessage;
      }
    } finally {
      if (!cancelled) isEstimatingFees.value = false;
    }
  },
  { immediate: true },
);

Vue.onMounted(() => {
  void getMinimumBitcoinRetainedSatoshis().catch(error => {
    console.warn('Failed to load the minimum retained Bitcoin amount', error);
  });

  void BitcoinLocks.getFeeRates(bitcoinLocks.bitcoinNetwork)
    .then(latestFeeRates => {
      bitcoinFeeRates.value = latestFeeRates;
    })
    .catch(error => {
      console.warn('Failed to update Bitcoin fee rates, using defaults', error);
    });
});

async function estimateBitcoinTransfer({
  amount,
  address,
  feeRate,
  receivingVault,
}: {
  amount: bigint;
  address: string;
  feeRate: bigint;
  receivingVault?: Vault;
}) {
  const txSigner = await getWalletKeys().getLiquidLockingSigner();
  const minimumRetained = await getMinimumBitcoinRetainedSatoshis();
  const script = address ? addressBytesHex(address, bitcoinLocks.bitcoinNetwork) : undefined;
  const channels = bitcoinWallet.value?.getSendableChannels(script) ?? [];

  // Estimate the P2WSH output size until a real receiving address exists. Never submit this preview.
  const feeAddress = address || bitcoinLocks.formatP2wshAddress('0020' + '00'.repeat(32));

  const sources = await Promise.all(
    channels.map(async channel => {
      const canFullyRelease = (channel.fissionedSatoshis ?? 0n) === 0n;
      const [fullReleaseFee, partialReleaseFee] = await Promise.all([
        canFullyRelease ? bitcoinLocks.calculateBitcoinNetworkFee(channel, feeRate, feeAddress) : 0n,
        bitcoinLocks.calculateBitcoinNetworkFee(channel, feeRate, feeAddress, true),
      ]);
      return { channel, fullReleaseFee, partialReleaseFee };
    }),
  );

  // The approved quote must keep a snapshot of each source's funding.
  const plan = BitcoinReleases.createSendPlan(sources, amount, minimumRetained).map(release => ({
    ...release,
    channel: { lockId: release.channel.lockId, fundedSatoshis: release.channel.fundedSatoshis },
  }));

  const sendId = crypto.randomUUID();
  const preparedReleases = await Promise.all(
    plan.map(release =>
      bitcoinLockRelease.prepare({
        lockId: release.channel.lockId!,
        sendId,
        bitcoinNetworkFee: release.bitcoinNetworkFee,
        destinationSatoshis: release.destinationSatoshis,
        toScriptPubkey: feeAddress,
        txSigner,
      }),
    ),
  );
  const releaseArgonFee = preparedReleases.reduce((total, release) => total + release.txFeePlusTip, 0n);
  const availableArgons = preparedReleases[0]?.availableBalance ?? 0n;

  let creationFee = 0n;
  let requiredBalance = releaseArgonFee;
  if (receivingVault && !selectedBitcoinVault.value?.channelUuid) {
    const preview = await bitcoinLockCreate.preview({ vault: receivingVault, satoshis: 0n, txSigner });
    creationFee = preview.securityFee + preview.txFeePlusTip;
    requiredBalance += preview.requiredWalletBalanceMicrogons;
  }

  return {
    plan,
    sendId,
    address,
    receivingVault,
    feeRate,
    argonFee: releaseArgonFee + creationFee,
    bitcoinFee: plan.reduce((total, release) => total + release.bitcoinNetworkFee, 0n),
    canAfford: availableArgons >= requiredBalance,
  };
}

function getMinimumBitcoinRetainedSatoshis(): Promise<bigint> {
  minimumBitcoinRetainedSatoshisPromise ??= bitcoinLocks
    .minimumSatoshiPerLock()
    .then(minimumSatoshis => {
      minimumBitcoinRetainedSatoshis.value = minimumSatoshis;
      return minimumSatoshis;
    })
    .catch(error => {
      minimumBitcoinRetainedSatoshisPromise = undefined;
      throw error;
    });
  return minimumBitcoinRetainedSatoshisPromise;
}

defineExpose({
  availableAmount,
  bitcoinFeeEstimate,
  selectedBitcoinVault,
  destinationAddress,
  hasTokens,
  isReady,
  outboundQuote,
  selectedDestinationWallet,
  selectedMoveToken,
  setFormError,
  setMoveToken,
  tokensToMove,
});
</script>
