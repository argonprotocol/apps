import * as Vue from 'vue';
import BigNumber from 'bignumber.js';
import { bigIntMax, bigIntMin, bigNumberToBigInt } from '@argonprotocol/apps-core';
import basicEmitter from '../../emitters/basicEmitter.ts';
import { MyVault } from '../../lib/MyVault.ts';
import { getTransactionFailureMessage } from '../../lib/TransactionInfo.ts';
import { existentialDepositMicronots } from '../../lib/WalletForArgon.ts';
import { getMyVault } from '../../stores/vaults.ts';
import { useWallets } from '../../stores/wallets.ts';
import { getConfig } from '../../stores/config.ts';
import { VaultingSetupStatus } from '../../interfaces/IConfig.ts';

export function useVaultCapitalChange(asset: 'ARGN' | 'ARGNOT') {
  const myVault = getMyVault();
  const wallets = useWallets();
  const config = getConfig();
  const vault = Vue.computed(() => myVault.createdVault);
  const isSetup = Vue.computed(
    () =>
      asset === 'ARGN' &&
      myVault.data.isLoaded &&
      !vault.value &&
      config.vaultingSetupStatus === VaultingSetupStatus.Checklist,
  );
  const currentTarget = Vue.computed(() =>
    asset === 'ARGN'
      ? (vault.value?.securitizationTarget ?? (isSetup.value ? config.vaultSetup.securitizationMicrogons : 0n))
      : myVault.argonotSecuritizationTarget,
  );
  const held = Vue.computed(() =>
    asset === 'ARGN' ? (vault.value?.securitization ?? 0n) : myVault.data.argonotCommitment.heldMicronots,
  );
  const pendingTransaction = Vue.computed(() => myVault.data.pendingAllocateTxInfo);

  const isOpen = Vue.ref(false);
  const returnToInvite = Vue.ref(false);
  const target = Vue.ref(currentTarget.value);
  const setupMicronots = Vue.ref(config.vaultSetup.committedMicronots);
  const setupFunding = Vue.computed(() =>
    MyVault.getFundingState(
      {
        vaultSetup: {
          ...config.vaultSetup,
          securitizationMicrogons: target.value,
          committedMicronots: setupMicronots.value,
        },
        vaultingSetupStatus: config.vaultingSetupStatus,
        hasSavedVaultSetup: config.hasSavedVaultSetup,
      },
      wallets.defaultArgonWallet,
    ),
  );
  const txFee = Vue.ref(0n);
  const isCheckingFee = Vue.ref(false);
  const isSubmitting = Vue.ref(false);
  const draftError = Vue.ref('');
  let feeRequest = 0;
  let fixedTarget: bigint | undefined;

  const minimumTarget = Vue.computed(() => {
    if (isSetup.value) return MyVault.minimumSetupSecuritizationMicrogons;
    return asset === 'ARGN' ? 0n : bigIntMin(currentTarget.value, myVault.data.argonotCommitment.encumberedMicronots);
  });
  const walletMaximumTarget = Vue.computed(() => {
    if (asset === 'ARGN') {
      const fee = isSetup.value ? setupFunding.value.feeBudgetMicrogons : txFee.value;
      return held.value + bigIntMax(0n, wallets.defaultArgonSpendableMicrogons - fee);
    }
    return held.value + bigIntMax(0n, wallets.defaultArgonWallet.availableMicronots - existentialDepositMicronots);
  });
  const maximumTarget = Vue.computed(() => {
    return bigIntMax(minimumTarget.value, currentTarget.value, walletMaximumTarget.value);
  });
  const slider = Vue.computed<number[]>({
    get: () => {
      const range = maximumTarget.value - minimumTarget.value;
      if (range <= 0n) return [0];
      const percent = BigNumber(target.value - minimumTarget.value)
        .div(range)
        .times(100)
        .toNumber();
      return [Math.max(0, Math.min(100, percent))];
    },
    set: ([percent = 0]) => {
      target.value =
        minimumTarget.value +
        bigNumberToBigInt(
          BigNumber(maximumTarget.value - minimumTarget.value)
            .times(Math.max(0, Math.min(100, percent)))
            .div(100),
        );
    },
  });
  const change = Vue.computed<Parameters<MyVault['estimateSecuritizationFee']>[0]>(() =>
    asset === 'ARGN' ? { securitizationMicrogons: target.value } : { committedMicronots: target.value },
  );
  const added = Vue.computed(() => bigIntMax(0n, target.value - currentTarget.value));
  const withdrawn = Vue.computed(() => bigIntMax(0n, currentTarget.value - target.value));
  const deposit = Vue.computed(() => bigIntMax(0n, target.value - held.value));
  const walletShortfall = Vue.computed(() =>
    isSetup.value
      ? setupFunding.value.additionalMicrogonsNeeded
      : bigIntMax(0n, (asset === 'ARGN' ? deposit.value : 0n) + txFee.value - wallets.defaultArgonSpendableMicrogons),
  );
  const argonotShortfall = Vue.computed(() => {
    if (isSetup.value) return setupFunding.value.additionalMicronotsNeeded;
    if (asset !== 'ARGNOT') return 0n;
    const available = bigIntMax(0n, wallets.defaultArgonWallet.availableMicronots - existentialDepositMicronots);
    return bigIntMax(0n, deposit.value - available);
  });
  const withdrawalCancellation = Vue.computed(() =>
    bigIntMin(added.value, bigIntMax(0n, held.value - currentTarget.value)),
  );

  const transaction = Vue.shallowRef<MyVault['data']['pendingAllocateTxInfo']>(null);
  const progress = Vue.reactive({ percent: 0, label: '', error: '', isComplete: false });
  const canSubmit = Vue.computed(() => {
    if (isSetup.value) {
      return (
        (target.value !== currentTarget.value || setupMicronots.value !== config.vaultSetup.committedMicronots) &&
        target.value >= minimumTarget.value &&
        setupMicronots.value >= 0n &&
        !isSubmitting.value
      );
    }
    return (
      !!vault.value &&
      target.value !== currentTarget.value &&
      target.value >= minimumTarget.value &&
      !pendingTransaction.value &&
      !transaction.value &&
      !isSubmitting.value &&
      !isCheckingFee.value &&
      !draftError.value &&
      walletShortfall.value === 0n &&
      argonotShortfall.value === 0n
    );
  });

  function openOverlay(request?: { returnToInvite?: boolean } | void) {
    fixedTarget = undefined;
    returnToInvite.value = request ? (request.returnToInvite ?? false) : false;
    if (progress.isComplete) transaction.value = null;
    if (!transaction.value) {
      target.value = currentTarget.value;
      setupMicronots.value = config.vaultSetup.committedMicronots;
    }
    draftError.value = '';
    isOpen.value = true;
  }

  function closeOverlay() {
    if (isSubmitting.value) return;
    isOpen.value = false;
    feeRequest += 1;
    if (returnToInvite.value) {
      returnToInvite.value = false;
      basicEmitter.emit('openMemberInviteOverlay', { preserveDraft: true });
    }
  }

  function selectTarget(amount: bigint) {
    fixedTarget = amount;
    target.value = amount;
  }

  function selectWalletMaximum() {
    fixedTarget = undefined;
    target.value = isSetup.value ? walletMaximumTarget.value : maximumTarget.value;
  }

  async function updateFee() {
    const request = ++feeRequest;
    if (
      !isOpen.value ||
      !vault.value ||
      target.value === currentTarget.value ||
      target.value < minimumTarget.value ||
      transaction.value ||
      pendingTransaction.value
    ) {
      txFee.value = 0n;
      isCheckingFee.value = false;
      return;
    }
    const atWalletMaximum = target.value === maximumTarget.value;
    isCheckingFee.value = true;
    draftError.value = '';
    try {
      const fee = await myVault.estimateSecuritizationFee(change.value, wallets.defaultArgonWallet.address);
      if (request !== feeRequest) return;
      txFee.value = fee;
      if (atWalletMaximum && target.value !== fixedTarget) target.value = maximumTarget.value;
    } catch (error) {
      if (request !== feeRequest) return;
      draftError.value = error instanceof Error ? error.message : 'Unable to calculate the transaction fee.';
    } finally {
      if (request === feeRequest) isCheckingFee.value = false;
    }
  }

  async function submitChange() {
    if (!canSubmit.value) return;
    isSubmitting.value = true;
    draftError.value = '';
    try {
      if (isSetup.value) {
        await config.saveVaultSetup({
          ...config.vaultSetup,
          securitizationMicrogons: target.value,
          committedMicronots: setupMicronots.value,
        });
        isSubmitting.value = false;
        closeOverlay();
        return;
      }
      await updateFee();
      if (
        draftError.value ||
        walletShortfall.value > 0n ||
        argonotShortfall.value > 0n ||
        target.value < minimumTarget.value ||
        pendingTransaction.value
      )
        return;
      const info = await myVault.setVaultSecuritization(change.value);
      isSubmitting.value = false;
      await info.waitForPostProcessing;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update securitization.';
      if (transaction.value) progress.error = message;
      else draftError.value = message;
    } finally {
      isSubmitting.value = false;
    }
  }

  async function retryChange() {
    const info = transaction.value;
    if (!info || pendingTransaction.value || isSubmitting.value) return;
    if (!info.getStatus().isFinalized || getTransactionFailureMessage(info)) {
      transaction.value = null;
      draftError.value = '';
      target.value = currentTarget.value;
      return;
    }
    isSubmitting.value = true;
    try {
      await myVault.recordFinalizedVaultCapital(info);
      progress.error = '';
      progress.isComplete = true;
      target.value = currentTarget.value;
    } catch (error) {
      progress.error = error instanceof Error ? error.message : 'Unable to refresh securitization.';
    } finally {
      isSubmitting.value = false;
    }
  }

  async function openWallet() {
    const showGuidance = isSetup.value;
    if (showGuidance && canSubmit.value) {
      await submitChange();
      if (isOpen.value) return;
    }
    closeOverlay();
    basicEmitter.emit('openWalletOverlay', {
      wallet: wallets.argonWallets.defaultArgonWallet,
      ...(showGuidance ? { showGuidance: true, guidanceContext: 'vaulting' as const } : {}),
    });
  }

  Vue.watch([() => myVault.data.isLoaded, () => vault.value?.vaultId, isSetup], () => {
    if (!isOpen.value || !myVault.data.isLoaded || transaction.value || isSubmitting.value) return;
    target.value = currentTarget.value;
    setupMicronots.value = config.vaultSetup.committedMicronots;
  });

  Vue.watch(
    target,
    amount => {
      if (amount !== fixedTarget) fixedTarget = undefined;
    },
    { flush: 'sync' },
  );
  Vue.watch([target, isOpen, pendingTransaction], () => {
    if (!isSubmitting.value) void updateFee();
  });
  Vue.watch(
    pendingTransaction,
    info => {
      if (!info) return;
      const metadata = info.tx.metadataJson;
      if (asset === 'ARGN' ? metadata.securitizationMicrogons !== undefined : metadata.committedMicronots !== undefined)
        transaction.value = info;
    },
    { immediate: true, flush: 'sync' },
  );
  Vue.watch(
    transaction,
    (info, _, onCleanup) => {
      if (!info) return;
      progress.percent = info.getStatus().progressPct;
      progress.label = 'Waiting for transaction finalization…';
      progress.error = getTransactionFailureMessage(info) ?? '';
      progress.isComplete = false;
      const unsubscribe = info.subscribeToProgress((status, error) => {
        progress.percent = status.progressPct;
        progress.label = status.progressMessage;
        progress.error = error?.message ?? getTransactionFailureMessage(info) ?? '';
      });
      let observing = true;
      void info.waitForPostProcessing.then(
        () => {
          if (!observing) return;
          progress.isComplete = true;
          progress.error = '';
          target.value = currentTarget.value;
        },
        error => {
          if (!observing) return;
          progress.error = error instanceof Error ? error.message : 'Unable to finish securitization.';
        },
      );
      onCleanup(() => {
        observing = false;
        unsubscribe();
      });
    },
    { immediate: true },
  );

  const openEvent = asset === 'ARGN' ? 'openVaultingArgonCapitalOverlay' : 'openVaultingArgonotCapitalOverlay';
  const otherOpenEvent = asset === 'ARGN' ? 'openVaultingArgonotCapitalOverlay' : 'openVaultingArgonCapitalOverlay';
  function hideOverlay() {
    isOpen.value = false;
    returnToInvite.value = false;
    feeRequest += 1;
  }
  basicEmitter.on(openEvent, openOverlay);
  basicEmitter.on(otherOpenEvent, hideOverlay);
  basicEmitter.on('closeAllOverlays', hideOverlay);
  Vue.onBeforeUnmount(() => {
    feeRequest += 1;
    basicEmitter.off(openEvent, openOverlay);
    basicEmitter.off(otherOpenEvent, hideOverlay);
    basicEmitter.off('closeAllOverlays', hideOverlay);
  });

  return {
    myVault,
    vault,
    isSetup,
    setupMicronots,
    setupFunding,
    isOpen,
    target,
    selectTarget,
    selectWalletMaximum,
    currentTarget,
    held,
    minimumTarget,
    maximumTarget,
    walletMaximumTarget,
    slider,
    added,
    withdrawn,
    walletShortfall,
    argonotShortfall,
    withdrawalCancellation,
    txFee,
    isCheckingFee,
    isSubmitting,
    draftError,
    pendingTransaction,
    transaction,
    progress,
    canSubmit,
    closeOverlay,
    updateFee,
    submitChange,
    retryChange,
    openWallet,
  };
}
