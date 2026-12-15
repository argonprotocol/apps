<!-- prettier-ignore -->
<template>
  <div DashBox class="Screen VaultIsInstalling flex flex-col items-center justify-center px-[15%] h-full w-full pb-[10%]">
    <div>
      <VaultIcon :class="errorMessage ? '' : 'pulse-animation'" class="mx-auto mb-3 block h-28 text-argon-800/80" />
      <h1 class="mt-5 text-5xl font-bold text-center text-argon-600">Initializing Your Vault</h1>

      <p v-if="errorMessage != ''" data-testid="VaultIsInstalling.errorMessage" class="mx-auto w-140 pt-3 text-center font-light">
        There was an error setting up your vault: <span class="text-red-700">{{ errorMessage }}</span>
      </p>

      <p v-else class="pt-1 pb-2 font-light text-center opacity-70">
        {{ abbreviateAddress(walletKeys.vaultingAddress, 20) }}
      </p>

      <div class="mx-auto flex w-140 flex-col pt-7">
        <ProgressBar
          :hasError="errorMessage !== ''"
          :progress="progressPct"
        />
        <div class="text-gray-500 text-center font-light mt-3">
          {{progressLabel}}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import * as Vue from 'vue';
import { Config, getConfig } from '../../stores/config.ts';
import { getMyVault } from '../../stores/vaults.ts';
import ProgressBar from '../../components/ProgressBar.vue';
import { DEFAULT_MASTER_XPUB_PATH } from '../../lib/MyVault.ts';
import VaultIcon from '../../assets/vault.svg?component';
import { abbreviateAddress, generateProgressLabel } from '../../lib/Utils.ts';
import { getWalletKeys } from '../../stores/wallets.ts';
import { VaultingSetupStatus } from '../../interfaces/IConfig.ts';
import type { TransactionInfo } from '../../lib/TransactionInfo.ts';

const config = getConfig();
const walletKeys = getWalletKeys();
const myVault = getMyVault();

const progressPct = Vue.ref(0);
const errorMessage = Vue.ref('');

const blockConfirmations = Vue.ref(-1);

let expectedConfirmations = 0;

const progressLabel = Vue.computed(() => {
  return generateProgressLabel(blockConfirmations.value, expectedConfirmations, {
    prefix: 'Submitted Vault',
    blockType: 'Argon',
  });
});

let unsubscribeCreation: (() => void) | null = null;

async function createVault() {
  await myVault.load();

  try {
    let txInfo: TransactionInfo | undefined;
    if (myVault.createdVault) {
      txInfo = await myVault.ensureVaultDelegateReady();
    } else {
      txInfo = await myVault.createNew({
        vaultSetup: config.vaultSetup,
        masterXpubPath: DEFAULT_MASTER_XPUB_PATH,
        config: config as Config,
      });
    }
    if (!txInfo) {
      progressPct.value = 100;
      finalizeVault();
      return;
    }

    unsubscribeCreation = txInfo.subscribeToProgress(
      (
        args: { progressPct: number; confirmations: number; expectedConfirmations: number },
        error: Error | undefined,
      ) => {
        console.log(`Vault creation progress: Step ${args.progressPct}% - ${args.confirmations} confirmations`);
        blockConfirmations.value = args.confirmations;
        progressPct.value = args.progressPct;
        expectedConfirmations = args.expectedConfirmations;
        if (error) {
          console.error('Error creating vault:', error);
          errorMessage.value = error.message || 'Unknown error occurred while creating vault.';
        }
      },
    );
    void txInfo.waitForCompletion.then(finalizeVault).catch(error => {
      console.error('Error finalizing vault setup:', error);
      errorMessage.value = error instanceof Error ? error.message : String(error);
    });
  } catch (error) {
    console.error('Error creating vault:', error);
    errorMessage.value = error instanceof Error ? error.message : String(error);
  }
}

function finalizeVault() {
  if (errorMessage.value) return;
  if (!myVault.createdVault) {
    errorMessage.value = 'Vault setup did not complete successfully.';
    return;
  }

  progressPct.value = 100;
  config.hasExtensionTreasury = true;
  config.vaultingSetupStatus = VaultingSetupStatus.Finished;
  void config.save();
}

Vue.onUnmounted(() => {
  if (unsubscribeCreation) {
    unsubscribeCreation();
    unsubscribeCreation = null;
  }
});

Vue.onMounted(async () => {
  await createVault();
});
</script>

<style scoped>
.pulse-animation {
  animation: pulse 1.5s ease-in-out infinite;
  transform-origin: center bottom;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 0.8;
    transform: scale(1);
  }
  50% {
    opacity: 1;
    transform: scale(1.05);
  }
}
</style>
