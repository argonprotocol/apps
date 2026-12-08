import { createVaultingFlowContext, type IVaultingFlowContext } from '../contexts/vaultingContext.ts';
import { sudoFundWallet } from '../helpers/sudoFundWallet.ts';
import { pollEvery } from '../helpers/utils.ts';
import vaultingActivateTab from './Vaulting.op.activateTab.ts';
import { OperationalFlow } from './index.ts';
import type { IE2EFlowRuntime, IE2EOperationInspectState } from '../types.ts';

type SettingsState = IE2EOperationInspectState<{ hasVault: boolean }, { completed: boolean }>;

export default new OperationalFlow<IVaultingFlowContext, SettingsState>(import.meta, {
  description: 'Change Argon and Argonot capital through their overlays and configure Bitcoin fees.',
  defaultTimeoutMs: 120_000,
  createContext: createVaultingFlowContext,
  async inspect({ flow }) {
    const hasVault = await flow.queryApp(refs => !!refs.myVault.createdVault);
    const completed = !!flow.getData('updatedVaultSettings');
    return {
      chainState: { hasVault: !!hasVault },
      uiState: { completed },
      state: completed ? 'complete' : hasVault ? 'runnable' : 'processing',
      blockers: hasVault ? [] : ['Create a vault before changing its settings.'],
    };
  },
  async run({ flow }) {
    await flow.run(vaultingActivateTab);
    await flow.waitFor('VaultingDashboard', { timeoutMs: 60_000 });
    const initial = await flow.queryApp(refs => ({
      argons: refs.myVault.createdVault!.securitizationTarget.toString(),
      argonots: refs.myVault.data.argonotCommitment.heldMicronots.toString(),
      flatFee: (
        refs.myVault.createdVault!.pendingTerms?.[1] ?? refs.myVault.createdVault!.terms
      ).bitcoinBaseFee.toString(),
      walletAddress: refs.wallets.defaultArgonWallet.address,
    }));
    if (!initial) throw new Error('Vault settings are unavailable.');
    await sudoFundWallet({
      address: initial.walletAddress,
      microgons: 1_000_000_000n,
      micronots: 100_000_000n,
      archiveUrl: flow.getData<string>('sessionArchiveUrl'),
    });
    await pollEvery(
      250,
      async () => {
        const available = await flow.queryApp(refs => refs.wallets.defaultArgonWallet.availableMicronots.toString());
        return BigInt(available ?? '0') >= 10_000_000n;
      },
      { timeoutMs: 30_000 },
    );

    await flow.click('Dashboard.openVaultEditOverlay()');
    await flow.type({ selector: '[data-testid="VaultSettingsPanel.flatFee"] [data-testid="input-number"]' }, '9', {
      clear: true,
    });
    await flow.click('VaultSettingsPanel.closeOverlay()');
    const cancelledFee = await flow.queryApp(refs => refs.config.vaultSetup.btcFlatFee.toString());
    if (cancelledFee !== initial.flatFee) throw new Error('Cancelled Bitcoin fee changes were retained.');

    await flow.click('Dashboard.manageVaultCapital()');
    await flow.type(
      { selector: '[data-testid="VaultingArgonCapitalOverlay.target"] [data-testid="input-number"]' },
      ((BigInt(initial.argons) + 10_000_000n) / 1_000_000n).toString(),
      { clear: true },
    );
    await waitForCapitalDraft(flow, 'VaultingArgonCapitalOverlay');
    await flow.click('VaultingArgonCapitalOverlay.submitChange()');
    await flow.waitFor({ selector: '[aria-label="Argon securitization transaction in progress"]' });
    await flow.click('VaultingArgonCapitalOverlay.closeOverlay()');
    await flow.waitFor('VaultingArgonCapitalOverlay', { state: 'missing' });
    await flow.click('Dashboard.manageVaultCapital()');
    await flow.waitFor('VaultingArgonCapitalOverlay');
    const reopenedDraft = await flow.isVisible({
      selector: '[data-testid="VaultingArgonCapitalOverlay.target"] [data-testid="input-number"]',
    });
    // Finalization can publish the new target while the overlay is closed.
    if (!reopenedDraft.visible) await waitForCapitalToFinish(flow, 'VaultingArgonCapitalOverlay');
    const addedArgons = await flow.queryApp(refs => refs.myVault.createdVault!.securitizationTarget.toString());
    if (addedArgons !== (BigInt(initial.argons) + 10_000_000n).toString())
      throw new Error('The Argon capital overlay did not publish the selected target.');
    await flow.click('VaultingArgonCapitalOverlay.closeOverlay()');

    await flow.click({ selector: '[aria-label="View Argonots"]' });
    await flow.click({
      selector: '[data-testid="VaultingAssetsOverlay"] [aria-labelledby="vault-assets-argonots"] > div > button',
    });
    await flow.type(
      { selector: '[data-testid="VaultingArgonotCapitalOverlay.target"] [data-testid="input-number"]' },
      ((BigInt(initial.argonots) + 10_000_000n) / 1_000_000n).toString(),
      { clear: true },
    );
    await waitForCapitalDraft(flow, 'VaultingArgonotCapitalOverlay');
    await flow.click('VaultingArgonotCapitalOverlay.submitChange()');
    await waitForCapitalToFinish(flow, 'VaultingArgonotCapitalOverlay');
    const addedArgonots = await flow.queryApp(refs => refs.myVault.data.argonotCommitment.heldMicronots.toString());
    if (addedArgonots !== (BigInt(initial.argonots) + 10_000_000n).toString())
      throw new Error('The Argonot capital overlay did not publish the selected target.');
    await flow.click('VaultingArgonotCapitalOverlay.closeOverlay()');
    await flow.waitFor('VaultingArgonotCapitalOverlay', { state: 'missing' });
    await flow.click({ selector: '[data-testid="VaultingAssetsOverlay"] h2 button' });
    await flow.waitFor('VaultingAssetsOverlay', { state: 'missing' });

    await pollEvery(
      500,
      async () => {
        const committed = await flow.queryApp(refs => refs.myVault.createdVault!.committedMicrogons.toString());
        return BigInt(committed ?? '0') >= BigInt(initial.argons) + 10_000_000n;
      },
      { timeoutMs: 60_000 },
    );
    await flow.click('Dashboard.manageVaultCapital()');
    await flow.type(
      { selector: '[data-testid="VaultingArgonCapitalOverlay.target"] [data-testid="input-number"]' },
      (BigInt(initial.argons) / 1_000_000n).toString(),
      { clear: true },
    );
    await waitForCapitalDraft(flow, 'VaultingArgonCapitalOverlay');
    await flow.click('VaultingArgonCapitalOverlay.submitChange()');
    await waitForCapitalToFinish(flow, 'VaultingArgonCapitalOverlay');
    const withdrawal = await flow.queryApp(refs => ({
      target: refs.myVault.createdVault!.securitizationTarget.toString(),
      pending: refs.myVault
        .createdVault!.scheduledArgonWithdrawals.reduce((total, [, amount]) => total + amount, 0n)
        .toString(),
    }));
    if (withdrawal?.target !== initial.argons || withdrawal.pending !== '10000000')
      throw new Error('Withdraw did not lower the finalized ARGN target and schedule the committed funds.');
    const exitSchedule = await flow.getText({ selector: '[aria-label="Argon exit schedule"]' });
    if (!/\b10\s+ARGN\b/.test(exitSchedule) || !exitSchedule.includes('Eligible'))
      throw new Error('The finalized ARGN withdrawal was not displayed in the Argon capital exit schedule.');
    await flow.click('VaultingArgonCapitalOverlay.closeOverlay()');
    await flow.click('Dashboard.openVaultEditOverlay()');
    const settingsText = await flow.getText('VaultSettingsPanel');
    if (/Argon(?:ot)? Securitization|Exit Schedule/.test(settingsText))
      throw new Error('Capital controls or the exit schedule remain in Configure Vault Settings.');

    await flow.type({ selector: '[data-testid="VaultSettingsPanel.flatFee"] [data-testid="input-number"]' }, '3', {
      clear: true,
    });
    // The fee transaction finalizes before Config saves.
    // Fail only the subsequent local write to exercise retry after chain success.
    await flow.queryApp(refs => {
      const { db } = refs;
      const execute = db.execute.bind(db);
      db.execute = async (query, values) => {
        if (query.startsWith('INSERT INTO Config') && values?.includes('vaultSetup')) {
          db.execute = execute;
          throw new Error('Synthetic vault settings persistence failure');
        }
        return execute(query, values);
      };
    });
    await flow.click('VaultSettingsPanel.saveFees()');
    await flow.waitFor({ selector: '[aria-label="Bitcoin locking fees"] [role="alert"]' }, { timeoutMs: 60_000 });
    const failure = await flow.getText({ selector: '[aria-label="Bitcoin locking fees"] [role="alert"]' });
    if (!failure.includes('Synthetic vault settings persistence failure'))
      throw new Error(`Unexpected fee save failure: ${failure}`);
    const editable = await flow.getAttribute(
      { selector: '[data-testid="VaultSettingsPanel.flatFee"] [data-testid="input-number"]' },
      'contenteditable',
    );
    if (editable !== 'false')
      throw new Error('Finalized Bitcoin fees can still be edited before retry, diverging from the chain.');
    await flow.click('VaultSettingsPanel.saveFees()');
    await pollEvery(
      250,
      async () =>
        (await flow.getAttribute(
          { selector: '[data-testid="VaultSettingsPanel.flatFee"] [data-testid="input-number"]' },
          'contenteditable',
        )) === 'true',
      { timeoutMs: 60_000, timeoutMessage: 'Bitcoin fee persistence did not finish after retry.' },
    );
    const result = await flow.queryApp(refs => {
      const vault = refs.myVault.createdVault!;
      const terms = vault.pendingTerms?.[1] ?? vault.terms;
      return {
        argons: vault.securitizationTarget.toString(),
        argonots: refs.myVault.data.argonotCommitment.heldMicronots.toString(),
        flatFee: terms.bitcoinBaseFee.toString(),
        configuredFlatFee: refs.config.vaultSetup.btcFlatFee.toString(),
      };
    });
    flow.setData('updatedVaultSettings', result);
    await flow.click('VaultSettingsPanel.closeOverlay()');
  },
});

async function waitForCapitalDraft(flow: IE2EFlowRuntime, overlay: string): Promise<void> {
  let retriedFee = false;
  await pollEvery(
    250,
    async () => {
      if ((await flow.isVisible(`${overlay}.submitChange()`)).clickable) return true;
      if (retriedFee || !(await flow.isVisible(`${overlay}.updateFee()`)).clickable) return false;
      retriedFee = true;
      await flow.click(`${overlay}.updateFee()`);
      return false;
    },
    { timeoutMs: 120_000, timeoutMessage: 'Capital draft did not become ready after fee estimation.' },
  );
}

async function waitForCapitalToFinish(flow: IE2EFlowRuntime, overlay: string): Promise<void> {
  const complete = { selector: `[data-testid="${overlay}"] [data-testid="VaultCapitalProgress.complete"]` };
  const retry = { selector: `[data-testid="${overlay}"] [aria-label="Retry vault capital change"]` };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await pollEvery(
      250,
      async () => (await flow.isVisible(complete)).visible || (await flow.isVisible(retry)).clickable,
      { timeoutMs: 60_000 },
    );
    if ((await flow.isVisible(complete)).visible) return;
    const action = (await flow.getText(retry)).trim();
    if (action !== 'Try Again') throw new Error(`Capital change could not be reconciled: ${action}`);
    if (attempt === 2) throw new Error('Capital change still needs retry after two refresh attempts.');
    await flow.click(retry);
  }
}
