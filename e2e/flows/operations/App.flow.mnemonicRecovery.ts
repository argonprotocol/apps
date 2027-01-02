import { existsSync, readFileSync, renameSync } from 'node:fs';
import Path from 'node:path';
import { DriverClient } from '../../driver/client.ts';
import type { IE2EFlowRuntime } from '../types.ts';
import { waitForAppReady } from '../helpers/waitForAppReady.ts';
import appPrepareAccess from './App.op.prepareAccess.ts';
import { OperationalFlow } from './index.ts';

export default new OperationalFlow<{ flow: IE2EFlowRuntime }>(import.meta, {
  description: 'Restore a missing wallet through startup recovery while retaining its native keychain entry.',
  defaultTimeoutMs: 120_000,
  createContext: flow => ({ flow }),
  async inspect({ flow }) {
    const originalAddress = flow.getData<string>('mnemonicRecovery.originalAddress');
    if (!originalAddress) return { chainState: {}, uiState: {}, state: 'runnable', blockers: [] };

    const account = await flow.queryApp(refs => ({ address: refs.defaultArgonAddress, canSign: refs.canSign }));
    return {
      chainState: {},
      uiState: account ?? {},
      state: account?.address === originalAddress && account.canSign ? 'complete' : 'uiStateMismatch',
      blockers: [],
    };
  },
  async run({ flow }) {
    await flow.run(appPrepareAccess);
    const originalAddress = await flow.queryApp(refs => refs.defaultArgonAddress);
    const mnemonic = flow.getData<string>('walletMnemonic');
    const directory = flow.getData<string>('appInstanceDirectory');
    if (!originalAddress || !mnemonic || !directory) throw new Error('The isolated account fixture is incomplete.');

    const walletPath = Path.join(directory, 'wallet.json');
    const backupPath = Path.join(directory, 'wallet.json.backup');
    const originalWallet = readFileSync(walletPath, 'utf8');
    renameSync(walletPath, backupPath);
    if (existsSync(`${walletPath}.tmp`)) throw new Error('Unexpected first-wallet staging file after setup.');

    const blockedReload = flow.getAppReloadMarker();
    await flow.command('app.loadInstance', { name: Path.basename(directory) });
    await flow.waitForReload(blockedReload);
    await flow.waitFor({ selector: '[data-testid="AppBootstrap"] [role="alert"]' });
    const startupError = await flow.getText({ selector: '[data-testid="AppBootstrap"] [role="alert"]' });
    if (startupError.trim() !== 'Your saved account could not be found.') throw new Error(startupError);

    await flow.click('AppBootstrap.isRecovering = true');
    await flow.waitFor('FromMnemonic');
    await flow.command('clipboard.write', { text: mnemonic });
    await flow.click({ selector: '[aria-label="Mnemonic word 1"]' });
    await flow.paste({ selector: '[aria-label="Mnemonic word 1"]' });

    await flow.type({ selector: '[aria-label="Mnemonic word 1"]' }, 'notaword');
    await flow.click('FromMnemonic.importAccount()');
    await flow.waitFor('FromMnemonic.importAccount()', { state: 'enabled' });
    if (!(await flow.getText('FromMnemonic')).includes('recovery phrase')) {
      throw new Error('Startup recovery did not reject the invalid mnemonic.');
    }
    if (existsSync(walletPath) || existsSync(Path.join(directory, 'wallet.tmp.json'))) {
      throw new Error('An invalid mnemonic changed the saved account.');
    }

    await flow.command('clipboard.write', { text: mnemonic });
    await flow.paste({ selector: '[aria-label="Mnemonic word 1"]' });
    await flow.command('app.respondToNextDialog', { title: 'Restore Account', accepted: false });
    await flow.click('FromMnemonic.importAccount()');
    await flow.waitFor('FromMnemonic.importAccount()', { state: 'enabled' });
    if ((await flow.getText('FromMnemonic')).includes('Your saved account could not be read.')) {
      throw new Error('Mnemonic recovery still requires the missing saved wallet.');
    }
    if (existsSync(walletPath) || existsSync(Path.join(directory, 'wallet.tmp.json'))) {
      throw new Error('Canceled recovery changed the saved account.');
    }
    if (readFileSync(backupPath, 'utf8') !== originalWallet) throw new Error('Recovery changed the wallet backup.');

    await flow.command('app.respondToNextDialog', { title: 'Restore Account', accepted: true });
    const restoredReload = flow.getAppReloadMarker();
    try {
      await flow.click('FromMnemonic.importAccount()');
    } catch (error) {
      if (!DriverClient.isRetryableConnectionError(error)) throw error;
    }
    await flow.waitForReload(restoredReload);
    await waitForAppReady(flow);
    await flow.waitFor('AppBootstrap', { state: 'missing' });
    if (!existsSync(walletPath)) throw new Error('Recovery did not commit wallet.json.');
    if (existsSync(Path.join(directory, 'wallet.tmp.json'))) throw new Error('Recovery left its import pending.');

    const restored = await flow.queryApp(refs => ({ address: refs.defaultArgonAddress, canSign: refs.canSign }));
    if (restored?.address !== originalAddress || !restored.canSign) {
      throw new Error('Recovery did not restore the original signing account.');
    }

    const persistedReload = flow.getAppReloadMarker();
    await flow.command('app.loadInstance', { name: Path.basename(directory) });
    await flow.waitForReload(persistedReload);
    await waitForAppReady(flow);
    await flow.waitFor('AppBootstrap', { state: 'missing' });
    flow.setData('mnemonicRecovery.originalAddress', originalAddress);
  },
});
