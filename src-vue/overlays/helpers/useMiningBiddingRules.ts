import * as Vue from 'vue';
import { type BiddingCalculator, type IBiddingRules, JsonExt } from '@argonprotocol/apps-core';
import { getConfig } from '../../stores/config.ts';
import { getBiddingCalculator } from '../../stores/mainchain.ts';
import { getBot } from '../../stores/startup.ts';
import { BiddingRulesUpgradeRequiredError } from '../../lib/ServerAdmin.ts';
import { MiningSetupStatus } from '../../interfaces/IConfig.ts';

export function useMiningBiddingRules({ isOpen, onClose }: { isOpen: Vue.Ref<boolean>; onClose: () => void }) {
  const config = getConfig();
  const bot = getBot();
  const isSetup = Vue.ref(false);
  const isLoaded = Vue.ref(false);
  const isSaving = Vue.ref(false);
  const isFormValid = Vue.ref(true);
  const loadError = Vue.ref<string>();
  const savingError = Vue.ref<string>();
  let previousBiddingRules: string | undefined;
  let calculator: BiddingCalculator | undefined;
  let loadRequestId = 0;

  function startEditing() {
    isSetup.value = config.miningSetupStatus !== MiningSetupStatus.Finished || !config.serverDetails.ipAddress;
    isLoaded.value = false;
    isFormValid.value = true;
    previousBiddingRules = undefined;
    savingError.value = undefined;
    void loadRules();
  }

  async function loadRules() {
    const requestId = ++loadRequestId;
    isLoaded.value = false;
    loadError.value = undefined;

    try {
      if (!isSetup.value) {
        await bot.loadServerConfig();
      }
      if (!isOpen.value || requestId !== loadRequestId) return;

      calculator = getBiddingCalculator();
      await calculator.load();
      if (!isOpen.value || requestId !== loadRequestId) return;

      previousBiddingRules = JsonExt.stringify(config.biddingRules);
      calculator.updateBiddingRules(config.biddingRules);
      config.biddingRules = calculator.createEditableRules();
      calculator.updateBiddingRules(config.biddingRules);
      calculator.calculateBidAmounts();
      isLoaded.value = true;
      updateCapitalRequirements();
    } catch (error) {
      if (!isOpen.value || requestId !== loadRequestId) return;
      console.error('Failed to load bidding rules:', error);
      loadError.value = 'Failed to load bidding rules. Please try again.';
    }
  }

  function cancelOverlay() {
    if (isSaving.value) return;
    loadRequestId += 1;
    if (isLoaded.value && previousBiddingRules && calculator) {
      const acknowledgedRules = isSetup.value ? undefined : bot.miningActivities?.biddingRules;
      config.biddingRules = JsonExt.parse<IBiddingRules>(
        acknowledgedRules ? JsonExt.stringify(acknowledgedRules) : previousBiddingRules,
      );
      calculator.updateBiddingRules(config.biddingRules);
      calculator.calculateBidAmounts();
    }
    isLoaded.value = false;
    onClose();
  }

  async function saveRules() {
    if (!isLoaded.value || !calculator || isSaving.value || !isFormValid.value) return;
    isSaving.value = true;
    savingError.value = undefined;

    try {
      calculator.updateBiddingRules(config.biddingRules);
      config.biddingRules = calculator.createEditableRules();
      updateCapitalRequirements();
      if (!isSetup.value) {
        await bot.resyncBiddingRules();
        // A later local-save failure cannot roll back rules already accepted by the running bot.
        previousBiddingRules = JsonExt.stringify(config.biddingRules);
      }
      if (isSetup.value) await config.saveBiddingRules();
      isLoaded.value = false;
      onClose();
    } catch (error) {
      console.error('Failed to save bidding rules:', error);
      if (error instanceof BiddingRulesUpgradeRequiredError) {
        savingError.value = error.message;
      } else {
        savingError.value = 'Failed to save bidding rules. Please try again.';
      }
    } finally {
      isSaving.value = false;
    }
  }

  function updateCapitalRequirements() {
    if (!isOpen.value || !isLoaded.value || !isSetup.value || !calculator) return;
    const projections = calculator.runProjections(config.biddingRules);
    config.biddingRules.initialMicrogonRequirement = projections.microgonRequirement;
    config.biddingRules.initialMicronotRequirement = projections.micronotRequirement;
  }

  Vue.onBeforeUnmount(() => {
    loadRequestId += 1;
    if (!isSaving.value) cancelOverlay();
  });

  return {
    isSetup,
    isLoaded,
    isSaving,
    isFormValid,
    loadError,
    savingError,
    startEditing,
    loadRules,
    cancelOverlay,
    saveRules,
    updateCapitalRequirements,
  };
}
