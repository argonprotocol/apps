import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import type { getMyVault } from '../stores/vaults.ts';
import type { getCurrency } from '../stores/currency.ts';
import type { useFinancials as useFinancialsStore } from '../stores/financials.ts';
import type { FinancialPositionBook } from '../lib/financials/index.ts';
import type {
  MyVault,
  IVaultIncreaseAllocationMetadata,
  IVaultFlexibleAssetChanges,
  IVaultFlexibleAssetMetadata,
} from '../lib/MyVault.ts';
import type { TransactionInfo } from '../lib/TransactionInfo.ts';
import type { IConfig } from '../interfaces/IConfig.ts';

declare global {
  interface Window {
    vaultDepositsFixture: {
      myVault: ReturnType<typeof getMyVault>;
      book: FinancialPositionBook;
    };
    vaultCapitalFixture: {
      myVault: ReturnType<typeof getMyVault>;
      currency: ReturnType<typeof getCurrency>;
      transaction?: TransactionInfo<IVaultIncreaseAllocationMetadata>;
      postProcessor?: ReturnType<TransactionInfo['createPostProcessor']>;
      submitted?: Parameters<MyVault['setVaultSecuritization']>[0];
      submitCount: number;
      feeRequests: { resolve: (fee: bigint) => void; reject: (error: Error) => void }[];
    };
    flexibleAssetsFixture: {
      draft?: IVaultFlexibleAssetChanges;
      onboardingReturned: boolean;
      transaction?: TransactionInfo<IVaultFlexibleAssetMetadata>;
      finalize?: VoidFunction;
      submissions?: number;
    };
    vaultFeeFixture: {
      submissions: number;
      terms?: Parameters<MyVault['updateSettings']>[0]['terms'];
      savedSetup?: IConfig['vaultSetup'];
    };
  }
}

describe('Vault capital overlays', { tags: ['no-argon-network'] }, () => {
  let server: ChildProcess | undefined;
  let browser: Browser;
  let page: Page;
  let baseUrl = process.env.VAULT_CAPITAL_PREVIEW_URL;

  beforeAll(async () => {
    if (!baseUrl) {
      const listener = createServer();
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', resolve);
      });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('No local preview port');
      const port = address.port;
      await new Promise<void>((resolve, reject) => listener.close(error => (error ? reject(error) : resolve())));
      baseUrl = `http://127.0.0.1:${port}`;
      server = spawn(
        process.execPath,
        ['node_modules/.bin/storybook', 'dev', '-p', String(port), '--ci', '--no-open'],
        {
          cwd: fileURLToPath(new URL('../../', import.meta.url)),
          env: { ...process.env, STORYBOOK: 'true' },
          stdio: 'pipe',
        },
      );
      let output = '';
      server.stdout?.on('data', data => {
        output = (output + data).slice(-4000);
      });
      server.stderr?.on('data', data => {
        output = (output + data).slice(-4000);
      });
      const deadline = Date.now() + 60_000;
      while (true) {
        if (server.exitCode !== null || Date.now() > deadline) throw new Error(`Storybook did not start: ${output}`);
        try {
          if ((await fetch(`${baseUrl}/index.json`, { signal: AbortSignal.timeout(1000) })).ok) break;
        } catch {
          /* Preview is starting. */
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    browser = await chromium.launch({ headless: true });
  }, 90_000);

  afterAll(async () => {
    await browser?.close();
    server?.kill('SIGTERM');
  });
  afterEach(async () => {
    await page?.close();
  });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1200, height: 900 }, locale: 'en-US', timezoneId: 'UTC' });
    page.setDefaultTimeout(10_000);
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-capital--argon&viewMode=story`, { timeout: 60_000 });
    await page.getByTestId('VaultingArgonCapitalOverlay').waitFor({ timeout: 60_000 });
    await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.hasAttribute('inert'));
    await page.evaluate(async () => {
      // The preview supplies synthetic external stores. The production overlays,
      // core Vault withdrawal calculations, and TransactionInfo remain real.
      // Load the browser's modules rather than Vitest's server module graph.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const { getCurrency } =
        await browserImport<typeof import('../stores/currency.ts')>('/src-vue/stores/currency.ts');
      document.querySelectorAll('[role="dialog"]').forEach(dialog => dialog.removeAttribute('inert'));
      new MutationObserver(() => {
        document.querySelectorAll('[role="dialog"][inert]').forEach(dialog => dialog.removeAttribute('inert'));
      }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert'] });
      window.vaultCapitalFixture = { myVault: getMyVault(), currency: getCurrency(), submitCount: 0, feeRequests: [] };
    });
  });

  async function openSetupCapital(kind: 'mining' | 'vaulting') {
    await page.goto(`${baseUrl}/iframe.html?id=${kind}-capital--setup-capital&viewMode=story`);
    await page.getByTestId(kind === 'mining' ? 'MiningCapitalOverlay' : 'VaultingArgonCapitalOverlay').waitFor();
    // Fixed previews are inert; only this owned browser scenario enables their controls.
    await page.evaluate(() => {
      document.querySelectorAll('[inert]').forEach(element => element.removeAttribute('inert'));
      new MutationObserver(() => {
        document.querySelectorAll('[role="dialog"][inert]').forEach(element => element.removeAttribute('inert'));
      }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert'] });
    });
  }

  it('confirms vault setup fees in shared settings and leaves capital selection in the funding step', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-configuration--creation&viewMode=story`);
    const settings = page.getByRole('dialog', { name: 'Configure Vault Settings', exact: true });
    await settings.getByRole('button', { name: 'Confirm Settings', exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.hasAttribute('inert'));
    await page.evaluate(() => {
      document.querySelectorAll('[inert]').forEach(element => element.removeAttribute('inert'));
      new MutationObserver(() => {
        document.querySelectorAll('[role="dialog"][inert]').forEach(element => element.removeAttribute('inert'));
      }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert'] });
    });
    const readSetup = () =>
      page.evaluate(async () => {
        // The store is the external persistence boundary here; Config's real SQLite retry is covered separately.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
        const config = getConfig();
        return {
          saved: config.hasSavedVaultSetup,
          argons: config.vaultSetup.securitizationMicrogons.toString(),
          argonots: config.vaultSetup.committedMicronots.toString(),
          flatFee: config.vaultSetup.btcFlatFee.toString(),
          percentFee: config.vaultSetup.btcPctFee,
        };
      });
    const initialSetup = await readSetup();
    expect(initialSetup.saved).toBe(false);
    expect(await settings.innerText()).not.toMatch(/Flexible Assets|Argon(?:ot)? Securitization|PROJECTED EARNINGS/);
    await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
    await settings.waitFor({ state: 'detached' });
    await page.getByText('Confirm Your Vault Settings', { exact: true }).click();
    const flatFee = settings.getByTestId('VaultSettingsPanel.flatFee').getByTestId('input-number');
    const percentFee = settings.getByTestId('VaultSettingsPanel.percentFee').getByTestId('input-number');
    expect(await settings.getByTestId('EditBoxOverlay').count()).toBe(0);
    const flatSlider = settings.getByRole('slider', { name: 'Flat fee', exact: true });
    const percentSlider = settings.getByRole('slider', { name: 'Percentage fee', exact: true });
    await page.evaluate(async () => {
      // Selecting a fiat portfolio currency must not relabel the protocol's fixed ARGN fee presets.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getCurrency } =
        await browserImport<typeof import('../stores/currency.ts')>('/src-vue/stores/currency.ts');
      const { UnitOfMeasurement } =
        await browserImport<typeof import('../lib/Currency.ts')>('/src-vue/lib/Currency.ts');
      getCurrency().setKey(UnitOfMeasurement.USD, false);
    });
    await flatFee.fill('5');
    expect(
      (await settings.getByRole('button', { name: /^Minimum \(/ }).allTextContents()).map(text => text.trim()),
    ).toContain('Minimum (₳1.00)');
    await settings.getByRole('button', { name: 'Minimum (₳1.00)', exact: true }).click();
    await settings.getByRole('button', { name: 'Minimum (0%)', exact: true }).click();
    expect(await readSetup()).toMatchObject({ flatFee: '1000000', percentFee: 0 });
    expect(await settings.getByTestId('VaultSettingsPanel.flatFee').innerText()).toMatch(/₳\s*1\.00/);
    await settings.getByRole('button', { name: 'Suggested (₳2.00)', exact: true }).click();
    await settings.getByRole('button', { name: 'Suggested (3.4%)', exact: true }).click();
    expect(await readSetup()).toMatchObject({ flatFee: '2000000', percentFee: 3.4 });
    expect(await flatSlider.getAttribute('aria-valuenow')).toBe('2');
    expect(await percentSlider.getAttribute('aria-valuenow')).toBe('3.4');
    await flatSlider.press('End');
    await percentSlider.press('End');
    expect(await readSetup()).toMatchObject({ flatFee: '10000000', percentFee: 10 });
    await flatSlider.press('ArrowLeft');
    await percentSlider.press('ArrowLeft');
    expect(await readSetup()).toMatchObject({ flatFee: '9990000', percentFee: 9.9 });
    await flatSlider.press('Home');
    await percentSlider.press('Home');
    expect(await readSetup()).toMatchObject({ flatFee: '1000000', percentFee: 0 });
    await flatFee.fill('12.34');
    await percentFee.fill('12.3');
    expect(await readSetup()).toMatchObject({ flatFee: '12340000', percentFee: 12.3 });
    expect(await flatSlider.getAttribute('aria-valuenow')).toBe('10');
    expect(await percentSlider.getAttribute('aria-valuenow')).toBe('10');
    await flatFee.fill('0');
    await flatFee.press('Tab');
    expect((await readSetup()).flatFee).toBe('1000000');
    await flatFee.fill('3');
    await percentFee.fill('4.5');
    expect(await flatSlider.getAttribute('aria-valuenow')).toBe('3');
    expect(await percentSlider.getAttribute('aria-valuenow')).toBe('4.5');
    expect(await settings.getByTestId('VaultSettingsPanel.flatFee').innerText()).toContain('3.00');
    await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
    await settings.waitFor({ state: 'detached' });
    expect(await readSetup()).toEqual(initialSetup);

    await page.getByText('Confirm Your Vault Settings', { exact: true }).click();
    await flatFee.fill('3');
    await percentFee.fill('4.5');
    await page.evaluate(async () => {
      // Fail the external commit once; retry must keep the edited fees and the checklist must remain unconfirmed.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const config = getConfig();
      const save = config.saveVaultSetup;
      config.saveVaultSetup = async () => {
        config.saveVaultSetup = save;
        throw new Error('Settings storage is temporarily unavailable.');
      };
      getMyVault().updateSettings = async () => {
        throw new Error('An uncreated vault cannot submit a fee transaction.');
      };
    });
    await settings.getByRole('button', { name: 'Confirm Settings', exact: true }).click();
    await expect
      .poll(() => settings.getByRole('alert').innerText())
      .toContain('Settings storage is temporarily unavailable.');
    expect((await readSetup()).saved).toBe(false);
    expect(await settings.getByTestId('VaultSettingsPanel.flatFee').innerText()).toContain('3.00');
    await settings.getByRole('button', { name: 'Confirm Settings', exact: true }).click();
    await settings.waitFor({ state: 'detached' });
    expect(await readSetup()).toEqual({ ...initialSetup, saved: true, flatFee: '3000000', percentFee: 4.5 });
    await expect.poll(() => page.getByText('Your vault settings are saved.', { exact: false }).count()).toBe(1);

    await page.getByText('Fund Your Wallet', { exact: true }).click();
    const capital = page.getByTestId('VaultingArgonCapitalOverlay');
    await capital.waitFor();
    await capital.getByTestId('VaultingArgonCapitalOverlay.target').getByTestId('input-number').fill('3000');
    await capital.getByTestId('VaultingArgonCapitalOverlay.setupArgonots').getByTestId('input-number').fill('80');
    await capital.getByRole('button', { name: 'Save Changes', exact: true }).click();
    await capital.waitFor({ state: 'detached' });
    expect(await readSetup()).toEqual({
      saved: true,
      argons: '3000000000',
      argonots: '80000000',
      flatFee: '3000000',
      percentFee: 4.5,
    });
    await page.getByText('Confirm Your Vault Settings', { exact: true }).click();
    expect(await settings.getByTestId('VaultSettingsPanel.flatFee').innerText()).toContain('3.00');
    expect(await settings.innerText()).not.toContain('Flexible Assets');
  });

  it('opens vault setup capital from the funding step and funds the saved draft without a vault transaction', async () => {
    await openSetupCapital('vaulting');
    const overlay = page.getByTestId('VaultingArgonCapitalOverlay');
    await overlay.getByRole('button', { name: 'Cancel' }).click();
    await page.getByText('Fund Your Wallet', { exact: true }).click();
    await overlay.waitFor();
    const input = overlay.getByTestId('VaultingArgonCapitalOverlay.target').getByTestId('input-number');
    await expect.poll(() => overlay.getByTestId('VaultingArgonCapitalOverlay.target').innerText()).toContain('2,500');
    expect(await overlay.innerText()).toContain('2,500 ARGN');
    await input.fill('3000');
    await input.press('Tab');
    await overlay.getByRole('button', { name: 'Suggested', exact: true }).click();
    expect((await input.innerText()).replaceAll(',', '')).toBe('3000');
    await overlay.getByRole('button', { name: 'Min', exact: true }).click();
    await expect.poll(() => input.innerText()).toBe('2,500');
    await input.fill('2400');
    await expect
      .poll(() => overlay.getByTestId('VaultingArgonCapitalOverlay.funding').innerText())
      .toContain('2,502 ARGN');
    await input.fill('3000');
    const slider = overlay.getByRole('slider', { name: 'Argon securitization target' });
    await slider.focus();
    await slider.press('End');
    await expect.poll(() => input.innerText()).toBe('2,500');
    await slider.press('Home');
    await expect.poll(() => input.innerText()).toBe('2,500');
    expect(await page.getByTestId('WalletOverlay').count()).toBe(0);
    const argonots = overlay.getByTestId('VaultingArgonCapitalOverlay.setupArgonots').getByTestId('input-number');
    await input.fill('3000');
    await argonots.fill('80');
    await argonots.press('Tab');
    await page.evaluate(async () => {
      // Fail the external settings commit once; the production overlay must retain its editable draft.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const config = getConfig();
      const save = config.saveVaultSetup;
      config.saveVaultSetup = async () => {
        config.saveVaultSetup = save;
        throw new Error('Settings storage is temporarily unavailable.');
      };
    });
    await overlay.getByRole('button', { name: 'Open Wallet' }).click();
    await expect
      .poll(() => overlay.getByRole('alert').innerText())
      .toContain('Settings storage is temporarily unavailable.');
    expect(await page.getByTestId('WalletOverlay').count()).toBe(0);
    expect(await overlay.getByTestId('VaultingArgonCapitalOverlay.target').innerText()).toContain('3,000');
    await overlay.getByRole('button', { name: 'Open Wallet' }).click();
    await page.getByTestId('WalletOverlay').waitFor();
    await expect
      .poll(() => page.getByTestId('WalletOverlay.microgonsNeeded').getAttribute('data-value'))
      .toBe('3002000000');
    expect(await page.getByTestId('WalletOverlay.micronotsNeeded').getAttribute('data-value')).toBe('80000000');
    await overlay.waitFor({ state: 'detached' });
    const setup = await page.evaluate(async () => {
      // The config store is the external boundary in this UI scenario; Config's SQLite commit is tested separately.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      return { argons: getConfig().vaultSetup.securitizationMicrogons.toString(), vault: getMyVault().createdVault };
    });
    expect(setup).toEqual({ argons: '3000000000', vault: null });
    await page.getByTestId('WalletOverlay.closeRight()').click();
    await page.getByText('Fund Your Wallet', { exact: true }).click();
    await expect.poll(() => overlay.getByTestId('VaultingArgonCapitalOverlay.target').innerText()).toContain('3,000');
    expect(await overlay.getByTestId('VaultingArgonCapitalOverlay.setupArgonots').innerText()).toContain('80');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      useWallets().defaultArgonWallet.availableMicrogons = 4_000_000_000n;
      useWallets().defaultArgonWallet.availableMicronots = 100_000_000n;
    });
    await expect.poll(() => overlay.getByRole('button', { name: 'Open Wallet' }).count()).toBe(0);
    await input.fill('3200');
    await input.press('Tab');
    await overlay.getByRole('button', { name: 'Min', exact: true }).click();
    await overlay.getByRole('button', { name: 'Save Changes' }).click();
    await overlay.waitFor({ state: 'detached' });
    await page.getByText('Finish Funding Your Wallet', { exact: true }).click();
    await expect.poll(() => overlay.getByTestId('VaultingArgonCapitalOverlay.target').innerText()).toContain('2,500');
  });

  it('initializes already-open vault setup capital when the current vault load completes', async () => {
    await openSetupCapital('vaulting');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      getMyVault().data.isLoaded = false;
    });
    const overlay = page.getByTestId('VaultingArgonCapitalOverlay');
    await expect.poll(() => overlay.innerText()).toContain('Loading vault capital');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      getConfig().vaultSetup = { ...getConfig().vaultSetup, securitizationMicrogons: 3_500_000_000n };
      getMyVault().data.isLoaded = true;
    });
    await expect.poll(() => overlay.getByTestId('VaultingArgonCapitalOverlay.target').innerText()).toContain('3,500');
    expect(await overlay.innerText()).not.toContain('Loading vault capital');
  });

  it('opens mining capital from the funding step and offers wallet funding before allocation', async () => {
    await openSetupCapital('mining');
    const overlay = page.getByTestId('MiningCapitalOverlay');
    await overlay.getByRole('button', { name: 'Cancel' }).click();
    await page.getByText('Fund Your Wallet', { exact: true }).click();
    await overlay.waitFor();
    expect(await page.getByTestId('WalletOverlay').count()).toBe(0);
    await overlay.getByRole('button', { name: 'Open Wallet' }).click();
    await page.getByTestId('WalletOverlay').waitFor();
    await expect
      .poll(() => page.getByTestId('WalletOverlay.micronotsNeeded').getAttribute('data-value'))
      .toBe('100000000');
    expect(
      BigInt((await page.getByTestId('WalletOverlay.microgonsNeeded').getAttribute('data-value'))!),
    ).toBeGreaterThan(500_000_000n);
    await overlay.waitFor({ state: 'detached' });
    await page.getByTestId('WalletOverlay.closeRight()').click();
    await page.getByTestId('WalletOverlay').waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      // Removing a server keeps Finished, but Mining.vue still presents this checklist.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const { MiningSetupStatus } = await browserImport<typeof import('../interfaces/IConfig.ts')>(
        '/src-vue/interfaces/IConfig.ts',
      );
      getConfig().miningSetupStatus = MiningSetupStatus.Finished;
      getConfig().serverDetails = { ...getConfig().serverDetails, ipAddress: '' };
    });
    await page.getByText('Fund Your Wallet', { exact: true }).click();
    await overlay.getByRole('button', { name: 'Open Wallet' }).click();
    await page.getByTestId('WalletOverlay').waitFor();
    await page.getByTestId('WalletOverlay.closeRight()').click();
    await page.getByTestId('WalletOverlay').waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      // Publish synthetic external balances, then let the production form choose the saved setup allocation.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const { MiningSetupStatus } = await browserImport<typeof import('../interfaces/IConfig.ts')>(
        '/src-vue/interfaces/IConfig.ts',
      );
      getConfig().miningSetupStatus = MiningSetupStatus.Checklist;
      const wallets = useWallets();
      wallets.defaultArgonWallet.availableMicrogons = 1_000_000_000n;
      wallets.defaultArgonWallet.availableMicronots = 200_000_000n;
      Object.assign(wallets, {
        defaultArgonSpendableMicrogons: 1_000_000_000n,
        totalMiningMicrogons: 1_000_000_000n,
      });
    });
    await page.getByText('Finish Funding Your Wallet', { exact: true }).click();
    await overlay.waitFor();
    await expect.poll(() => overlay.getByTestId('MiningCapitalOverlay.argonTarget').innerText()).toContain('500');
    expect(await overlay.getByTestId('MiningCapitalOverlay.argonotTarget').innerText()).toContain('100');
    expect(await overlay.getByRole('button', { name: 'Open Wallet' }).count()).toBe(0);
  });

  async function mountDepositDashboard() {
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-capital--capital-invested&viewMode=story`);
    await page.getByTestId('VaultingCapitalInvestedOverlay').waitFor();
    await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.hasAttribute('inert'));
    await page.evaluate(() => document.querySelector('[role="dialog"]')!.removeAttribute('inert'));
    await page.keyboard.press('Escape');
    await page.getByTestId('VaultingCapitalInvestedOverlay').waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      // Published financial inputs are synthetic; the book, capital calculations,
      // dashboard, history selector, and overlay render production behavior.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const vueUrl = performance
        .getEntriesByType('resource')
        .map(item => item.name)
        .find(name => /\/vue\.js(?:\?|$)/.test(name))!;
      const Vue = await browserImport<typeof import('vue')>(vueUrl);
      const { default: Dashboard } = await browserImport<typeof import('../screens/vaulting-screen/Dashboard.vue')>(
        '/src-vue/screens/vaulting-screen/Dashboard.vue',
      );
      const { useFinancials } = await browserImport<{ useFinancials: typeof useFinancialsStore }>(
        '/src-vue/stores/financials.ts',
      );
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const { FinancialPositionBook, reduceFinancialPositions } = await browserImport<
        typeof import('../lib/financials/index.ts')
      >('/src-vue/lib/financials/index.ts');
      const financials = useFinancials();
      const group = financials.financialPositionAggregate.groupSummaries.vaulting;
      const book = Vue.shallowReactive(new FinancialPositionBook());
      book.setScope({ ownedAccounts: ['5SyntheticVaultOperator'] });
      book.publish(book.beginRefresh('vaulting'), group.positions, group.observation!);
      Vue.watchEffect(() => {
        void book.revision;
        Object.assign(financials, { financialPositionAggregate: reduceFinancialPositions(book.snapshots) });
      });
      window.vaultDepositsFixture = { myVault: getMyVault(), book };
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;inset:0;background:white';
      document.body.append(host);
      Vue.createApp(Dashboard).mount(host);
    });
  }

  it('opens Capital Invested by keyboard and shows deposits and actual withdrawals', async () => {
    await mountDepositDashboard();
    const capitalInvested = page.getByRole('button', { name: 'View Argon securitization history' });
    await capitalInvested.focus();
    await page.keyboard.press('Space');
    const overlay = page.getByTestId('VaultingCapitalInvestedOverlay');
    const rows = overlay.getByRole('table', { name: 'Argon securitization history' }).locator('tbody tr');
    await overlay.waitFor();
    expect(await rows.count()).toBe(4);
    expect(
      await overlay.getByRole('heading', { name: 'Vaulting Capital Invested', exact: true }).last().innerText(),
    ).toBe('Vaulting Capital Invested');
    expect(await overlay.getByRole('columnheader').allTextContents()).toEqual(['Date', 'Type', 'Asset', 'Amount']);
    expect((await rows.locator('td:nth-child(4)').allTextContents()).map(text => text.trim())).toEqual([
      '+300.00',
      '-300.00',
      '+600.00',
      '+1,800.00',
    ]);
    expect((await rows.locator('td:nth-child(3)').allTextContents()).map(text => text.trim())).toEqual([
      'ARGN',
      'ARGN',
      'ARGN',
      'ARGN',
    ]);
    expect(await rows.first().innerText()).toContain('Aug 11, 2026 at 12:00 PM');
    expect(await rows.last().locator('td').nth(1).innerText()).toBe('Deposit');
    expect(await rows.filter({ hasText: 'Withdrawal' }).count()).toBe(1);
    expect(await overlay.getByText(/history is incomplete/).count()).toBe(0);
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await capitalInvested.click();
    await overlay.waitFor();
    expect(await rows.count()).toBe(4);
  });

  it('shows ten skeleton rows while capital history loads and exits loading on failure and retry', async () => {
    await mountDepositDashboard();
    await page.evaluate(async () => {
      // The real financial book publishes loading, error, and ready snapshots to the mounted consumer.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const vueUrl = performance
        .getEntriesByType('resource')
        .map(item => item.name)
        .find(name => /\/vue\.js(?:\?|$)/.test(name))!;
      const Vue = await browserImport<typeof import('vue')>(vueUrl);
      const { useFinancials } = await browserImport<typeof import('../stores/financials.ts')>(
        '/src-vue/stores/financials.ts',
      );
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const { FinancialPositionBook, reduceFinancialPositions } = await browserImport<
        typeof import('../lib/financials/index.ts')
      >('/src-vue/lib/financials/index.ts');
      const financials = useFinancials();
      const published = financials.financialPositionAggregate.groupSummaries.vaulting;
      const book = Vue.shallowReactive(new FinancialPositionBook());
      book.setScope({ ownedAccounts: [getMyVault().walletKeys.vaultingAddress] });
      let request = book.beginRefresh('vaulting');
      Vue.watchEffect(() => {
        void book.revision;
        Object.assign(financials, { financialPositionAggregate: reduceFinancialPositions(book.snapshots) });
      });
      window.addEventListener('fail-capital-history', () => book.fail(request, 'Synthetic history failure'), {
        once: true,
      });
      window.addEventListener(
        'retry-capital-history',
        () => {
          request = book.beginRefresh('vaulting');
        },
        { once: true },
      );
      window.addEventListener(
        'publish-capital-history',
        () => book.publish(request, published.positions, published.observation!),
        { once: true },
      );
    });
    await page.getByRole('button', { name: 'View Argon securitization history' }).click();
    const overlay = page.getByTestId('VaultingCapitalInvestedOverlay');
    const table = overlay.getByRole('table', { name: 'Argon securitization history' });
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('true');
    expect(await table.locator('tbody tr').count()).toBe(10);
    expect(await table.locator('tbody td').count()).toBe(40);
    expect(await overlay.getByRole('button', { name: 'Previous', exact: true }).isDisabled()).toBe(true);
    expect(await overlay.getByRole('button', { name: 'Next', exact: true }).isDisabled()).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event('fail-capital-history')));
    await expect.poll(() => overlay.innerText()).toContain('history is unavailable.');
    expect(await table.count()).toBe(0);
    expect(await overlay.getByRole('navigation', { name: 'Vaulting capital pagination' }).count()).toBe(0);
    await page.evaluate(() => window.dispatchEvent(new Event('retry-capital-history')));
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('true');
    expect(await table.locator('tbody tr').count()).toBe(10);
    await page.evaluate(() => window.dispatchEvent(new Event('publish-capital-history')));
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('false');
    expect(await table.locator('tbody tr').count()).toBe(4);
    expect(await table.locator('tbody tr').first().innerText()).toContain('+300.00');
  });

  it('paginates capital transfers, resets on reopen, and clamps after published history shrinks', async () => {
    await mountDepositDashboard();
    const button = page.getByRole('button', { name: 'View Argon securitization history' });
    await button.click();
    const overlay = page.getByTestId('VaultingCapitalInvestedOverlay');
    await page.evaluate(() => {
      const { book } = window.vaultDepositsFixture;
      const group = book.snapshots.find(entry => entry.group === 'vaulting')!;
      const position = group.positions.find(entry => entry.kind === 'vault')!;
      const lastRecord = position.capitalHistory.at(-1)!;
      book.publish(
        book.beginRefresh('vaulting'),
        [
          {
            ...position,
            securitization: 3_400_000_000n,
            capitalHistory: [
              ...position.capitalHistory,
              ...Array.from({ length: 10 }, (_, index) => ({
                ...lastRecord,
                id: 7 + index,
                securitization: 2_500_000_000n + BigInt(index) * 100_000_000n,
                securitizationTarget: 2_500_000_000n + BigInt(index) * 100_000_000n,
                blockNumber: 18_060 + index * 10,
                blockTime: new Date(Date.UTC(2026, 7, 16 + index, 12)),
              })),
            ],
          },
        ],
        { observedAt: new Date('2026-08-25T12:00:00Z'), blockNumber: 18_150 },
      );
    });
    const rows = overlay.getByRole('table', { name: 'Argon securitization history' }).locator('tbody tr');
    const pagination = overlay.getByRole('navigation', { name: 'Vaulting capital pagination' });
    const previous = pagination.getByRole('button', { name: 'Previous', exact: true });
    const next = pagination.getByRole('button', { name: 'Next', exact: true });
    await expect.poll(() => rows.count()).toBe(10);
    expect(await rows.first().innerText()).toContain('Aug 25, 2026 at 12:00 PM');
    expect((await rows.locator('td:last-child').allTextContents()).map(text => text.trim())).toEqual(
      Array(10).fill('+100.00'),
    );
    expect(await previous.isDisabled()).toBe(true);
    await next.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => rows.count()).toBe(4);
    expect((await rows.locator('td:last-child').allTextContents()).map(text => text.trim())).toEqual([
      '+300.00',
      '-300.00',
      '+600.00',
      '+1,800.00',
    ]);
    expect(await pagination.innerText()).toContain('Page 2 of 2');
    expect(await next.isDisabled()).toBe(true);
    await previous.click();
    await expect.poll(() => rows.count()).toBe(10);
    await next.click();
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await button.click();
    await expect.poll(() => pagination.innerText()).toContain('Page 1 of 2');
    expect(await rows.first().innerText()).toContain('Aug 25, 2026 at 12:00 PM');
    await next.click();
    await page.evaluate(() => {
      const { book } = window.vaultDepositsFixture;
      const group = book.snapshots.find(entry => entry.group === 'vaulting')!;
      const position = group.positions.find(entry => entry.kind === 'vault')!;
      book.publish(
        book.beginRefresh('vaulting'),
        [{ ...position, securitization: 2_400_000_000n, capitalHistory: position.capitalHistory.slice(0, 6) }],
        group.observation!,
      );
    });
    await expect.poll(() => rows.count()).toBe(4);
    expect(await rows.first().innerText()).toContain('Aug 11, 2026 at 12:00 PM');
    expect(await pagination.count()).toBe(0);
  });

  it('labels partial history, preserves records on failure, and refreshes an already open capital history', async () => {
    await mountDepositDashboard();
    await page.getByRole('button', { name: 'View Argon securitization history' }).click();
    const overlay = page.getByTestId('VaultingCapitalInvestedOverlay');
    const rows = overlay.getByRole('table', { name: 'Argon securitization history' }).locator('tbody tr');
    await overlay.waitFor();
    await page.evaluate(() => {
      const { book } = window.vaultDepositsFixture;
      const group = book.snapshots.find(entry => entry.group === 'vaulting')!;
      const position = group.positions.find(entry => entry.kind === 'vault')!;
      book.publish(
        book.beginRefresh('vaulting'),
        [
          {
            ...position,
            capitalHistory: position.capitalHistory.slice(1).map(record => ({ ...record, blockTime: undefined })),
          },
        ],
        group.observation!,
      );
    });
    await expect.poll(() => rows.count()).toBe(2);
    expect(await rows.first().innerText()).toContain('Date unavailable');
    expect(await rows.first().locator('td').last().innerText()).toBe('+300.00');
    expect(await overlay.innerText()).toContain('Capital history is incomplete.');

    await page.evaluate(() => {
      const { book } = window.vaultDepositsFixture;
      const group = book.snapshots.find(entry => entry.group === 'vaulting')!;
      const position = group.positions.find(entry => entry.kind === 'vault')!;
      const first = position.capitalHistory[0];
      book.publish(
        book.beginRefresh('vaulting'),
        [
          {
            ...position,
            capitalHistory: [
              {
                ...first,
                id: 1,
                eventType: 'created',
                securitization: 1_800_000_000n,
                blockNumber: 18_000,
                blockTime: new Date('2026-08-01T12:00:00Z'),
              },
              ...position.capitalHistory,
            ],
          },
        ],
        group.observation!,
      );
    });
    await expect.poll(() => rows.count()).toBe(4);
    expect(await overlay.getByText(/history is incomplete/).count()).toBe(0);
    await page.evaluate(() => {
      const { book } = window.vaultDepositsFixture;
      book.fail(book.beginRefresh('vaulting'), 'Synthetic chain interruption');
    });
    await expect.poll(() => overlay.innerText()).toContain('Showing the last available records.');
    expect(await rows.count()).toBe(4);

    await page.evaluate(() => {
      const { book, myVault } = window.vaultDepositsFixture;
      const group = book.snapshots.find(entry => entry.group === 'vaulting')!;
      const position = group.positions.find(entry => entry.kind === 'vault')!;
      myVault.createdVault!.securitization = 2_650_000_000n;
      book.publish(
        book.beginRefresh('vaulting'),
        [
          {
            ...position,
            securitization: 2_650_000_000n,
            capitalHistory: [
              ...position.capitalHistory,
              {
                ...position.capitalHistory.at(-1)!,
                id: 7,
                eventType: 'modified',
                securitization: 2_650_000_000n,
                securitizationTarget: 2_650_000_000n,
                blockNumber: 18_060,
                blockTime: new Date('2026-08-15T12:00:00Z'),
              },
            ],
          },
        ],
        { observedAt: new Date('2026-08-15T12:00:00Z'), blockNumber: 18_060 },
      );
    });
    await expect.poll(() => rows.count()).toBe(5);
    expect(await rows.first().locator('td').last().innerText()).toBe('+250.00');
    expect(await overlay.getByText(/temporarily out of date/).count()).toBe(0);
  });

  async function mountSecuritizationDashboard() {
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(async () => {
      // Only external chain/account and currency inputs are synthetic. The vault,
      // breakdown store, dashboard rendering and alert decision remain production code.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const vueUrl = performance
        .getEntriesByType('resource')
        .map(item => item.name)
        .find(name => /\/vue\.js(?:\?|$)/.test(name))!;
      const Vue = await browserImport<typeof import('vue')>(vueUrl);
      const { default: Dashboard } = await browserImport<typeof import('../screens/vaulting-screen/Dashboard.vue')>(
        '/src-vue/screens/vaulting-screen/Dashboard.vue',
      );
      const { default: AppScreen } = await browserImport<typeof import('../../.storybook/components/AppScreen.vue')>(
        '/.storybook/components/AppScreen.vue',
      );
      const { myVault, currency } = window.vaultCapitalFixture;
      Object.assign(myVault.createdVault!, {
        totalSatoshis: 14_400_000n,
        securitizedSatoshis: 3_500_000n,
        securitizationLocked: 437_500_000n,
        securitizationPendingActivation: 0n,
        securitization: 2_500_000_000n,
      });
      currency.priceIndex.btcUsdPrice = currency.priceIndex.btcUsdPrice!.times(0).plus(12_500);
      currency.priceIndex.argonUsdPrice = currency.priceIndex.argonUsdPrice!.times(0).plus(1);
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;inset:0;background:white';
      document.body.append(host);
      Vue.createApp({
        render: () => Vue.h(AppScreen, { interactive: true }, { default: () => Vue.h(Dashboard) }),
      }).mount(host);
    });
  }

  it('separates guarantee commitments, uncovered funded BTC and free securitization as the snapshot changes', async () => {
    await mountSecuritizationDashboard();
    const chart = page.getByRole('figure', { name: 'Underlying vault securitization' });
    const locked = chart.getByTestId('Dashboard.securitizationLocked');
    const awaiting = chart.getByTestId('Dashboard.securitizationAwaiting');
    const available = chart.getByTestId('Dashboard.securitizationAvailable');
    // BTC worth 1,800 ARGN: 437.50 guaranteed, 1,362.50 awaiting, 700 free.
    await expect.poll(() => locked.innerText()).toBe('17.5% Used\n(₳437.50)');
    expect(await awaiting.innerText()).toBe('54.5% Awaiting\n(₳1,362.50)');
    expect(await available.innerText()).toBe('28% Unused\n(₳700.00)');
    expect(await chart.innerText()).toContain('Used');
    expect(await chart.innerText()).toContain('Awaiting');
    expect(await chart.innerText()).toContain('Unused');
    expect(await chart.getByRole('button', { name: 'Less than 20% available' }).count()).toBe(0);
    // Measure the actual rendered sector areas, rather than trusting a supplied percentage.
    const areas = await chart.locator('path[data-securitization-slice]').evaluateAll(paths =>
      paths.map(element => {
        const path = element as SVGPathElement;
        const length = path.getTotalLength();
        const points = Array.from({ length: 1000 }, (_, index) => path.getPointAtLength((index / 1000) * length));
        return (
          Math.abs(
            points.reduce((area, point, index) => {
              const next = points[(index + 1) % points.length];
              return area + point.x * next.y - next.x * point.y;
            }, 0),
          ) / 2
        );
      }),
    );
    expect(areas).toHaveLength(3);
    const totalArea = areas.reduce((sum, area) => sum + area, 0);
    expect(areas.map(area => area / totalArea)).toEqual([
      expect.closeTo(0.175, 3),
      expect.closeTo(0.545, 3),
      expect.closeTo(0.28, 3),
    ]);

    // Currency selection and rate updates keep every callout's complete amount visible.
    await page.evaluate(() => {
      const { currency } = window.vaultCapitalFixture;
      currency.microgonsPer.INR = 12_500n;
      currency.setKey(currency.recordsByKey.INR.key, false);
    });
    await expect.poll(() => locked.innerText()).toBe('17.5% Used\n(₹35,000.00)');
    await page.evaluate(() => {
      window.vaultCapitalFixture.currency.microgonsPer.INR = 1_000_000n;
    });
    await expect.poll(() => locked.innerText()).toBe('17.5% Used\n(₹437.50)');
    await page.evaluate(() => {
      const { myVault, currency } = window.vaultCapitalFixture;
      currency.setKey(currency.recordsByKey.ARGN.key, false);
      Object.assign(myVault.createdVault!, {
        totalSatoshis: 1_440_000_000n,
        securitizedSatoshis: 350_000_000n,
        securitizationLocked: 43_750_000_000n,
        securitization: 250_000_000_000n,
      });
    });
    await expect.poll(() => locked.innerText()).toBe('17.5% Used\n(₳43,750.00)');
    expect(await locked.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.evaluate(() => {
      Object.assign(window.vaultCapitalFixture.myVault.createdVault!, {
        totalSatoshis: 14_400_000n,
        securitizedSatoshis: 3_500_000n,
        securitizationLocked: 437_500_000n,
        securitization: 2_500_000_000n,
      });
    });

    // A guarantee awaiting BTC funding is a commitment, not uncovered funded BTC.
    await page.evaluate(() => {
      Object.assign(window.vaultCapitalFixture.myVault.createdVault!, {
        securitizationLocked: 537_500_000n,
        securitizationPendingActivation: 100_000_000n,
      });
    });
    await expect.poll(() => locked.innerText()).toBe('21.5% Used\n(₳537.50)');
    expect(await awaiting.innerText()).toBe('54.5% Awaiting\n(₳1,362.50)');
    expect(await available.innerText()).toBe('24% Unused\n(₳600.00)');

    await page.evaluate(() => {
      const { currency } = window.vaultCapitalFixture;
      currency.priceIndex.btcUsdPrice = currency.priceIndex.btcUsdPrice!.times(0);
    });
    await expect.poll(() => chart.innerText()).toBe('Bitcoin value unavailable');
    expect(await available.count()).toBe(0);
    expect(await chart.getByRole('button', { name: 'Manage vault securitization', exact: true }).isVisible()).toBe(
      true,
    );
    await page.evaluate(() => {
      const { currency } = window.vaultCapitalFixture;
      currency.priceIndex.btcUsdPrice = currency.priceIndex.btcUsdPrice!.plus(12_500);
    });
    await expect.poll(() => available.innerText()).toBe('24% Unused\n(₳600.00)');

    // Once all funded BTC has guarantees, prices are unnecessary for the split.
    await page.evaluate(() => {
      const { myVault, currency } = window.vaultCapitalFixture;
      Object.assign(myVault.createdVault!, { securitizedSatoshis: 14_400_000n, securitizationLocked: 1_800_000_000n });
      currency.priceIndex.btcUsdPrice = currency.priceIndex.btcUsdPrice!.times(0);
    });
    await expect.poll(() => awaiting.count()).toBe(1);
    expect(await awaiting.innerText()).toBe('0% Awaiting\n(₳0.00)');
    expect(await available.innerText()).toBe('28% Unused\n(₳700.00)');

    // Tiny sectors retain readable callouts in the full-width section at a small viewport.
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.createdVault!.securitizationLocked = 1n;
    });
    await page.setViewportSize({ width: 1100, height: 700 });
    await expect.poll(() => locked.isVisible()).toBe(true);
    expect(await locked.innerText()).toContain('Used');
    const dashboard = page.getByTestId('VaultingDashboard');
    expect(await dashboard.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    const assets = dashboard.locator('section[box]').filter({ hasText: 'Stabilization Assets' }).first();
    const header = (await assets.locator('header').boundingBox())!;
    for (const value of await assets.locator('.asset-value').all()) {
      expect((await value.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
    }
    const assetsBounds = (await assets.boundingBox())!;
    const securitizationSection = (await chart.locator('..').boundingBox())!;
    expect(securitizationSection.y).toBeGreaterThanOrEqual(assetsBounds.y + assetsBounds.height);
    expect(securitizationSection.x).toBeCloseTo(assetsBounds.x, 0);
    expect(securitizationSection.width).toBeCloseTo(assetsBounds.width, 0);
    expect(securitizationSection.y + securitizationSection.height).toBeLessThanOrEqual(700);
    expect(await dashboard.getByText('Network Alliances', { exact: true }).count()).toBe(0);
    const chartBounds = (await chart.boundingBox())!;
    const securitizationHeading = (await chart.locator('..').locator('header > span').boundingBox())!;
    expect(chartBounds.x).toBeCloseTo(securitizationHeading.x, 0);
    expect(chartBounds.x + chartBounds.width).toBeLessThan(securitizationSection.x + securitizationSection.width / 2);
  });

  it('alerts only for no locked BTC or strictly less than 20% free securitization', async () => {
    await mountSecuritizationDashboard();
    const chart = page.getByRole('figure', { name: 'Underlying vault securitization' });
    const lowCapacity = chart.getByRole('button', { name: 'Less than 20% available' });
    const noBitcoin = chart.getByRole('button', { name: 'No Bitcoin locked' });
    await page.evaluate(() => {
      // 1,800 ARGN of commitments leaves exactly 20% of 2,250 available.
      window.vaultCapitalFixture.myVault.createdVault!.securitization = 2_250_000_000n;
    });
    await expect
      .poll(() => chart.getByTestId('Dashboard.securitizationAvailable').innerText())
      .toBe('20% Unused\n(₳450.00)');
    expect(await lowCapacity.count()).toBe(0);
    expect(await noBitcoin.count()).toBe(0);
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.createdVault!.securitization -= 1n;
    });
    await expect.poll(() => lowCapacity.count()).toBe(1);
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.createdVault!.securitization += 2n;
    });
    await expect.poll(() => lowCapacity.count()).toBe(0);

    // Uncovered BTC can exceed capacity; displayed allocations still fit the total.
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.createdVault!.securitization = 1_000_000_000n;
    });
    await expect.poll(() => lowCapacity.count()).toBe(1);
    expect(await chart.getByTestId('Dashboard.securitizationAvailable').count()).toBe(1);
    expect(await chart.getByTestId('Dashboard.securitizationAvailable').innerText()).toBe('0% Unused\n(₳0.00)');
    expect(await chart.getByTestId('Dashboard.securitizationAwaiting').innerText()).toBe('56.25% Awaiting\n(₳562.50)');

    await page.evaluate(() => {
      Object.assign(window.vaultCapitalFixture.myVault.createdVault!, {
        totalSatoshis: 0n,
        securitizedSatoshis: 0n,
        securitizationLocked: 0n,
        securitization: 2_500_000_000n,
      });
    });
    await expect.poll(() => noBitcoin.count()).toBe(1);
    expect(await lowCapacity.count()).toBe(0);
    expect(await chart.innerText()).toContain('None of your securitization is being used');
    expect(await chart.getByTestId('Dashboard.securitizationLocked').innerText()).toBe('0% Used\n(₳0.00)');
    expect(await chart.getByTestId('Dashboard.securitizationAwaiting').innerText()).toBe('0% Awaiting\n(₳0.00)');
    expect(await chart.getByTestId('Dashboard.securitizationAvailable').innerText()).toBe('100% Unused\n(₳2,500.00)');
    expect(await chart.locator('path[data-securitization-slice]').count()).toBe(1);
    await page.setViewportSize({ width: 1100, height: 700 });
    const pieChart = chart.locator('svg[aria-label="Securitization allocation"]');
    const chartBounds = (await pieChart.boundingBox())!;
    await expect
      .poll(() => pieChart.evaluate(element => (element as SVGSVGElement).viewBox.baseVal.height))
      .toBeCloseTo(chartBounds.height, 0);
    for (const label of await chart.locator('.securitization-detail').all()) {
      const [textWidth, labelWidth] = await label.evaluate(element => [element.scrollWidth, element.clientWidth]);
      expect(textWidth).toBeLessThanOrEqual(labelWidth);
    }
    const labelBounds = await Promise.all(
      ['Locked', 'Awaiting', 'Available'].map(key => chart.getByTestId(`Dashboard.securitization${key}`).boundingBox()),
    );
    for (const [index, bounds] of labelBounds.entries()) {
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(chartBounds.x);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(chartBounds.x + chartBounds.width);
      expect(bounds!.y).toBeGreaterThanOrEqual(chartBounds.y);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(chartBounds.y + chartBounds.height);
      for (const other of labelBounds.slice(index + 1)) {
        expect(
          bounds!.x + bounds!.width <= other!.x ||
            other!.x + other!.width <= bounds!.x ||
            bounds!.y + bounds!.height <= other!.y ||
            other!.y + other!.height <= bounds!.y,
        ).toBe(true);
      }
    }
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.createdVault!.securitization = 0n;
    });
    await expect.poll(() => chart.innerText()).toContain('No Argon securitization has been deposited.');
    expect(await noBitcoin.count()).toBe(1);
    expect(await chart.innerText()).not.toMatch(/NaN|Infinity/);
    expect(await chart.locator('path[data-securitization-slice]').count()).toBe(0);
  });

  it('suggests uncapped Bitcoin backing with 20% free and never lowers held, saved or entered capital', async () => {
    await mountSecuritizationDashboard();
    await page.evaluate(async () => {
      // Synthetic chain inputs include funded BTC awaiting its guarantee and one microgon already committed.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(
        '/src-vue/stores/argonBonds.ts',
      );
      getArgonBonds().data.vaultsById[7].bondLots = [];
      const { myVault, currency } = window.vaultCapitalFixture;
      Object.assign(myVault.createdVault!, {
        totalSatoshis: 1_000_000n,
        securitizedSatoshis: 0n,
        securitizationLocked: 1n,
        securitization: 100_000_000n,
        securitizationTarget: 100_000_000n,
        securitizationRatio: currency.priceIndex.argonUsdPrice!.times(0).plus(2),
      });
      myVault.data.bitcoinLiquidSecuredValueMicrogons = 0n;
      currency.priceIndex.btcUsdPrice = currency.priceIndex.btcUsdPrice!.times(0).plus(20_000);
    });
    const lowCapacity = page.getByRole('button', { name: 'Less than 20% available', includeHidden: true });
    await expect.poll(() => lowCapacity.count()).toBe(1);
    await page.getByRole('button', { name: 'Adjust vault capital', exact: true }).click();
    const overlay = page.getByTestId('VaultingArgonCapitalOverlay');
    const input = overlay.getByTestId('VaultingArgonCapitalOverlay.target').getByTestId('input-number');
    await overlay.getByRole('button', { name: 'Suggested', exact: true }).click();
    // 400.000001 of uncapped commitments / 80%, rounded up to a whole microgon.
    await expect.poll(() => input.innerText()).toBe('500.000002');
    await page.evaluate(async () => {
      // Publish the selected capital as a subsequent external snapshot; alert and allocation logic remain real.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useVaultingAssetBreakdown } = await browserImport<typeof import('../stores/vaultingAssetBreakdown.ts')>(
        '/src-vue/stores/vaultingAssetBreakdown.ts',
      );
      window.vaultCapitalFixture.myVault.createdVault!.securitization =
        useVaultingAssetBreakdown().suggestedSecuritizationMicrogons!;
    });
    await expect.poll(() => lowCapacity.count()).toBe(0);
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.createdVault!.securitization -= 1n;
    });
    await expect.poll(() => lowCapacity.count()).toBe(1);

    await page.evaluate(() => {
      Object.assign(window.vaultCapitalFixture.myVault.createdVault!, {
        securitization: 600_000_000n,
        securitizationTarget: 550_000_000n,
        securitizationLocked: 0n,
        totalSatoshis: 0n,
      });
    });
    await overlay.getByRole('button', { name: 'Suggested', exact: true }).click();
    await expect.poll(() => input.innerText()).toBe('600');
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.createdVault!.securitizationTarget = 650_000_000n;
    });
    await overlay.getByRole('button', { name: 'Suggested', exact: true }).click();
    await expect.poll(() => input.innerText()).toBe('650');
    await input.fill('700');
    await overlay.getByRole('button', { name: 'Suggested', exact: true }).click();
    expect(await input.innerText()).toBe('700');
    expect(await overlay.innerText()).not.toContain('Requesting withdrawal');
  });

  it('suggests the full Bitcoin and bond overflow requirement beyond Wallet Max and retains it after fee estimation', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(
        '/src-vue/stores/argonBonds.ts',
      );
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault } = window.vaultCapitalFixture;
      Object.assign(myVault.createdVault!, { securitizationLocked: 0n, totalSatoshis: 0n, securitizedSatoshis: 0n });
      myVault.data.bitcoinLiquidSecuredValueMicrogons = 4_000_000_000n;
      const bonds = getArgonBonds().data.vaultsById[7];
      bonds.bondLots = [new BondLot(71, { ...bonds.bondLots[0], bonds: 5_000 })];
      // Required capital exactly equals the fee-unadjusted Wallet Max. Suggested must keep the full requirement.
      Object.assign(useWallets(), { defaultArgonSpendableMicrogons: 2_600_000_000n });
    });
    const overlay = page.getByTestId('VaultingArgonCapitalOverlay');
    const input = overlay.getByTestId('VaultingArgonCapitalOverlay.target').getByTestId('input-number');
    const suggested = overlay.getByRole('button', { name: 'Suggested', exact: true });
    await overlay.getByRole('slider', { name: 'Argon securitization target' }).press('End');
    await expect.poll(() => input.innerText()).toBe('4,999.99');
    await expect.poll(() => overlay.getByRole('button', { name: 'Save Changes' }).isEnabled()).toBe(true);
    await input.fill('2400');
    await input.press('Tab');
    await expect.poll(() => overlay.getByRole('slider').getAttribute('aria-valuenow')).toBe('48');
    await page.evaluate(() => {
      const fixture = window.vaultCapitalFixture;
      fixture.myVault.estimateSecuritizationFee = () =>
        new Promise((resolve, reject) => fixture.feeRequests.push({ resolve, reject }));
    });
    await suggested.click();
    await expect.poll(() => page.evaluate(() => window.vaultCapitalFixture.feeRequests.length)).toBe(1);
    // The two shortcuts select the same pre-fee amount. The latest intent must win when the fee arrives.
    await overlay.getByRole('button', { name: 'Wallet Max', exact: true }).click();
    await page.evaluate(async () => {
      const fixture = window.vaultCapitalFixture;
      // An external wallet funding update can also arrive while the estimate is in flight.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      Object.assign(useWallets(), { defaultArgonSpendableMicrogons: 2_700_000_000n });
      fixture.myVault.estimateSecuritizationFee = async () => 10_000n;
      fixture.feeRequests[0].resolve(10_000n);
    });
    await expect.poll(() => input.innerText()).toBe('5,099.99');
    await expect.poll(() => overlay.getByRole('button', { name: 'Save Changes' }).isEnabled()).toBe(true);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      Object.assign(useWallets(), { defaultArgonSpendableMicrogons: 2_600_000_000n });
    });
    await input.fill('2400');
    await input.press('Tab');
    await expect.poll(() => overlay.getByRole('slider').getAttribute('aria-valuenow')).toBe('48');
    await page.evaluate(() => {
      const fixture = window.vaultCapitalFixture;
      fixture.myVault.estimateSecuritizationFee = () =>
        new Promise((resolve, reject) => fixture.feeRequests.push({ resolve, reject }));
    });
    await overlay.getByRole('button', { name: 'Wallet Max', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.vaultCapitalFixture.feeRequests.length)).toBe(2);
    await suggested.click();
    await page.evaluate(() => {
      const fixture = window.vaultCapitalFixture;
      fixture.myVault.estimateSecuritizationFee = async () => 10_000n;
      fixture.feeRequests[1].resolve(10_000n);
    });
    await expect.poll(() => input.innerText()).toBe('5,000');
    await expect.poll(() => overlay.innerText()).not.toContain('Estimating');
    expect(await overlay.getByTestId('VaultingArgonCapitalOverlay.funding').innerText()).toContain('0.01 ARGN');
    expect(await overlay.getByRole('button', { name: 'Save Changes' }).isEnabled()).toBe(false);
    // Editing away from Suggested restores the slider's normal fee-reserving maximum behavior.
    await input.fill('2400');
    await input.press('Tab');
    await expect.poll(() => overlay.getByRole('slider').getAttribute('aria-valuenow')).toBe('48');
    await overlay.getByRole('slider', { name: 'Argon securitization target' }).press('End');
    await expect.poll(() => input.innerText()).toBe('4,999.99');
    await expect.poll(() => overlay.getByRole('button', { name: 'Save Changes' }).isEnabled()).toBe(true);
    await overlay.getByRole('button', { name: 'Wallet Max', exact: true }).click();
    await expect.poll(() => input.innerText()).toBe('4,999.99');
    await suggested.click();
    await expect.poll(() => input.innerText()).toBe('5,000');
    await expect.poll(() => overlay.innerText()).not.toContain('Estimating');
    expect(await input.innerText()).toBe('5,000');

    await page.evaluate(async () => {
      // BTC can become the larger overflow after bonds leave the vault.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(
        '/src-vue/stores/argonBonds.ts',
      );
      getArgonBonds().data.vaultsById[7].bondLots = [];
    });
    await overlay.getByRole('button', { name: 'Min', exact: true }).click();
    await suggested.click();
    await expect.poll(() => input.innerText()).toBe('4,000');
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.data.bitcoinLiquidSecuredValueMicrogons = undefined;
    });
    await expect.poll(() => suggested.isDisabled()).toBe(true);
    await page.evaluate(() => {
      window.vaultCapitalFixture.myVault.data.bitcoinLiquidSecuredValueMicrogons = 4_000_000_000n;
    });
    await expect.poll(() => suggested.isEnabled()).toBe(true);
    await suggested.click();
    expect(await input.innerText()).toBe('4,000');
  });

  it('opens capital editors separately and combines fees and flexible assets in settings', async () => {
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    // The fixed preview badge is absent from the app and covers the dashboard header.
    await page
      .getByText('Fixed capital preview · Example values', { exact: true })
      .evaluate(element => element.remove());
    await page.evaluate(async () => {
      // Load the browser's modules rather than Vitest's server module graph.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const vueUrl = performance
        .getEntriesByType('resource')
        .map(item => item.name)
        .find(name => /\/vue\.js(?:\?|$)/.test(name))!;
      const Vue = await browserImport<typeof import('vue')>(vueUrl);
      const { default: Vaulting } = await browserImport<typeof import('../screens/Vaulting.vue')>(
        '/src-vue/screens/Vaulting.vue',
      );
      const { default: Settings } = await browserImport<typeof import('../panels/VaultSettingsPanel.vue')>(
        '/src-vue/panels/VaultSettingsPanel.vue',
      );
      const { getBitcoinLocks } =
        await browserImport<typeof import('../stores/bitcoin.ts')>('/src-vue/stores/bitcoin.ts');
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(
        '/src-vue/stores/argonBonds.ts',
      );
      const { ArgonBonds } = await browserImport<typeof import('../lib/ArgonBonds.ts')>('/src-vue/lib/ArgonBonds.ts');
      getBitcoinLocks().getEligibleFlexibleLocks = async () => [];
      const argonBonds = getArgonBonds();
      argonBonds.getVaultBonds = ArgonBonds.prototype.getVaultBonds.bind(argonBonds);
      argonBonds.getFlexibleBondDisplacementPercent =
        ArgonBonds.prototype.getFlexibleBondDisplacementPercent.bind(argonBonds);
      const vault = window.vaultCapitalFixture.myVault.createdVault!;
      vault.securitizationTarget = 2_100_000_000n;
      vault.securitizationReleaseSchedule.set(912_560, {
        lockedCommitments: 0n,
        relockableCommitments: 0n,
        argonWithdrawals: 300_000_000n,
        argonotWithdrawals: 100_000_000n,
      });
      const host = document.createElement('div');
      host.style.cssText = 'width:1200px;height:850px';
      document.body.append(host);
      Vue.createApp({ render: () => [Vue.h(Vaulting), Vue.h(Settings)] }).mount(host);
    });
    const column = page.getByRole('button', { name: 'View Argonots', exact: true });
    const argonot = page.getByTestId('VaultingArgonotCapitalOverlay');
    await page.evaluate(() => {
      const { myVault } = window.vaultCapitalFixture;
      myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, heldMicronots: 10_000_000_000n };
    });
    await column.locator('.asset-overflow').click();
    expect(await page.getByRole('dialog', { name: 'Adjust Argonot Capital', exact: true }).isVisible()).toBe(true);
    await expect.poll(() => page.getByTestId('VaultingArgonCapitalOverlay').count()).toBe(0);
    expect(await page.getByTestId('VaultingAssetsOverlay').count()).toBe(0);
    await argonot.getByRole('button', { name: 'Cancel', exact: true }).click();
    await argonot.waitFor({ state: 'detached' });
    await page.evaluate(() => {
      const { myVault } = window.vaultCapitalFixture;
      myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, heldMicronots: 750_000_000n };
    });
    await column.focus();
    await column.press('Enter');
    const workspace = page.getByTestId('VaultingAssetsOverlay');
    await expect
      .poll(() => workspace.getByRole('tab', { name: 'Argonots', exact: true }).getAttribute('aria-selected'))
      .toBe('true');
    const unusedArgonots = workspace.getByRole('button', { name: /Unused Argonot Space/ });
    for (const activation of ['pointer', 'Enter', 'Space']) {
      if (activation === 'pointer') {
        await unusedArgonots.click();
      } else {
        await unusedArgonots.focus();
        await unusedArgonots.press(activation);
      }
      await argonot.waitFor();
      expect(await page.getByRole('dialog', { name: 'Adjust Argonot Capital', exact: true }).isVisible()).toBe(true);
      await argonot.getByRole('button', { name: 'Cancel', exact: true }).click();
      await argonot.waitFor({ state: 'detached' });
    }
    // At 95% capacity the visual label is hidden, but the unused space remains a named action.
    await page.evaluate(() => {
      const { currency } = window.vaultCapitalFixture;
      currency.microgonsPer.ARGNOT = 6_080_000n;
      currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.times(0).plus(6.08);
      currency.priceIndex.argonUsdTargetPrice = currency.priceIndex.argonUsdTargetPrice!.times(0).plus(1);
    });
    await expect.poll(() => unusedArgonots.innerText()).toBe('');
    await unusedArgonots.focus();
    await unusedArgonots.press('Enter');
    await argonot.waitFor();
    expect(await argonot.getByTestId('VaultingArgonotCapitalOverlay.target').innerText()).toContain('650');
    expect(await argonot.getByTestId('VaultingArgonCapitalOverlay.target').count()).toBe(0);
    const argonotSchedule = argonot.getByRole('region', { name: 'Argonot exit schedule', exact: true });
    expect(await argonotSchedule.innerText()).toMatch(/100 ARGNOT\s+Eligible Oct 5, 2027/);
    expect(await argonotSchedule.innerText()).not.toMatch(/\bARGN\b/);
    expect(await argonot.getByRole('region', { name: 'Argonot exit schedule after change' }).count()).toBe(0);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBitcoinLocks } =
        await browserImport<typeof import('../stores/bitcoin.ts')>('/src-vue/stores/bitcoin.ts');
      getBitcoinLocks().data.oracleBitcoinBlockHeight = 912_560;
    });
    await expect.poll(() => argonotSchedule.innerText()).toContain('Awaiting Release');
    await argonot.getByRole('button', { name: 'Cancel', exact: true }).click();
    await argonot.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await workspace.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Adjust vault capital', exact: true }).click();
    const argon = page.getByTestId('VaultingArgonCapitalOverlay');
    await argon.waitFor();
    const argonSchedule = argon.getByRole('region', { name: 'Argon exit schedule', exact: true });
    expect(await argonSchedule.innerText()).toMatch(/300 ARGN\s+Awaiting Release/);
    expect(await argonSchedule.innerText()).not.toContain('ARGNOT');
    expect(await page.getByTestId('VaultingArgonotCapitalOverlay').count()).toBe(0);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await argon.waitFor({ state: 'detached' });

    const chart = page.getByRole('figure', { name: 'Underlying vault securitization' });
    for (const activation of ['pointer', 'Enter', 'Space']) {
      if (activation === 'pointer') {
        await chart.click({ position: { x: 12, y: 12 } });
      } else {
        const chartButton = chart.getByRole('button', { name: 'Manage vault securitization', exact: true });
        await chartButton.focus();
        await chartButton.press(activation);
      }
      await argon.waitFor();
      expect(await argonSchedule.innerText()).toMatch(/300 ARGN\s+Awaiting Release/);
      expect(await page.getByTestId('VaultingArgonotCapitalOverlay').count()).toBe(0);
      await argon.getByRole('button', { name: 'Cancel', exact: true }).click();
      await argon.waitFor({ state: 'detached' });
    }

    const settingsButton = page.getByRole('button', { name: 'Edit Settings', exact: true });
    await settingsButton.focus();
    await settingsButton.press('Enter');
    const settings = page.getByRole('dialog', { name: 'Configure Vault Settings' });
    expect(await settings.innerText()).toContain('Bitcoin Locking Fee');
    await settings.getByRole('heading', { name: 'Flexible Assets', exact: true }).waitFor();
    await settings.getByText('Bond lot #1', { exact: true }).waitFor();
    expect(await settings.getByText('No eligible Bitcoin locks.', { exact: true }).isVisible()).toBe(true);
    expect(await page.getByRole('button', { name: 'Flexible Assets', exact: true }).count()).toBe(0);
    expect(await settings.innerText()).not.toContain('Exit Schedule');
    expect(await settings.innerText()).not.toMatch(/Argon(?:ot)? Securitization/);
    const flatFee = settings.getByTestId('VaultSettingsPanel.flatFee').getByTestId('input-number');
    const initialFee = await settings.getByTestId('VaultSettingsPanel.flatFee').innerText();
    await flatFee.fill('9');
    expect(await settings.getByTestId('EditBoxOverlay').count()).toBe(0);
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await settings.waitFor({ state: 'detached' });
    await settingsButton.click();
    await expect.poll(() => settings.getByTestId('VaultSettingsPanel.flatFee').innerText()).toBe(initialFee);
    expect(await settings.getByRole('heading', { name: 'Flexible Assets', exact: true }).isVisible()).toBe(true);
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getBitcoinLocks } =
        await browserImport<typeof import('../stores/bitcoin.ts')>('/src-vue/stores/bitcoin.ts');
      getBitcoinLocks().getEligibleFlexibleLocks = async () => {
        throw new Error('Synthetic eligible asset query failure');
      };
    });
    await settingsButton.focus();
    await settingsButton.press('Enter');
    await settings.getByRole('alert').waitFor();
    expect(await settings.getByRole('alert').innerText()).toContain('Synthetic eligible asset query failure');
    expect(await flatFee.getAttribute('contenteditable')).toBe('true');
  });

  it('saves inline fees and retries local persistence after chain finalization without submitting again', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-settings-preview--settings&viewMode=story`);
    const settings = page.getByRole('dialog', { name: 'Configure Vault Settings' });
    const fees = settings.getByRole('region', { name: 'Bitcoin locking fees', exact: true });
    await fees.getByRole('button', { name: 'Save Fees', exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.hasAttribute('inert'));
    await page.evaluate(async () => {
      // Chain submission/refresh and local storage are external boundaries; the inline save/retry flow remains real.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const { createScenarioTransactionInfo } = await browserImport<
        typeof import('../../.storybook/scenarios/setupBitcoinOverlayScenario.ts')
      >('/.storybook/scenarios/setupBitcoinOverlayScenario.ts');
      const { ExtrinsicType, TransactionStatus } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
        '/src-vue/lib/db/TransactionsTable.ts',
      );
      const myVault = getMyVault();
      const config = getConfig();
      window.vaultFeeFixture = { submissions: 0 };
      myVault.updateSettings = async ({ terms }) => {
        window.vaultFeeFixture.submissions += 1;
        if (window.vaultFeeFixture.submissions === 1) throw new Error('Synthetic fee submission unavailable.');
        window.vaultFeeFixture.terms = terms;
        myVault.createdVault!.pendingTerms = [1n, terms];
        return createScenarioTransactionInfo({
          extrinsicType: ExtrinsicType.VaultModifySettings,
          metadata: {
            btcFlatFee: terms.bitcoinBaseFee,
            btcPctFee: terms.bitcoinAnnualPercentRate.times(100).toNumber(),
          },
          status: TransactionStatus.Finalized,
        });
      };
      myVault.recordFinalizedVaultCapital = async () => undefined;
      let rejectSave = true;
      config.saveVaultSetup = async () => {
        if (rejectSave) {
          rejectSave = false;
          throw new Error('Synthetic fee persistence unavailable.');
        }
        window.vaultFeeFixture.savedSetup = { ...config.vaultSetup };
      };
      document.querySelector('[role="dialog"]')!.removeAttribute('inert');
    });
    const flatFee = fees.getByTestId('VaultSettingsPanel.flatFee').getByTestId('input-number');
    const percentFee = fees.getByTestId('VaultSettingsPanel.percentFee').getByTestId('input-number');
    const save = fees.getByRole('button', { name: 'Save Fees', exact: true });
    await flatFee.fill('3');
    await percentFee.fill('4.5');
    await save.click();
    await expect.poll(() => fees.getByRole('alert').innerText()).toContain('Synthetic fee submission unavailable.');
    expect(await flatFee.getAttribute('contenteditable')).toBe('true');
    expect(await settings.getByTestId('VaultSettingsPanel.flatFee').innerText()).toContain('3.00');

    await save.click();
    await expect.poll(() => fees.getByRole('alert').innerText()).toContain('Synthetic fee persistence unavailable.');
    expect(await flatFee.getAttribute('contenteditable')).toBe('false');
    expect(await percentFee.getAttribute('contenteditable')).toBe('false');
    expect(await fees.getByRole('button', { name: 'Minimum (₳1.00)', exact: true }).isDisabled()).toBe(true);
    expect(await fees.getByRole('button', { name: 'Suggested (3.4%)', exact: true }).isDisabled()).toBe(true);
    const flatSlider = fees.getByRole('slider', { name: 'Flat fee', exact: true });
    const percentSlider = fees.getByRole('slider', { name: 'Percentage fee', exact: true });
    expect(await flatSlider.getAttribute('data-disabled')).not.toBeNull();
    expect(await percentSlider.getAttribute('data-disabled')).not.toBeNull();
    await save.click();
    await expect.poll(() => flatFee.getAttribute('contenteditable')).toBe('true');
    expect(await fees.getByRole('button', { name: 'Minimum (₳1.00)', exact: true }).isEnabled()).toBe(true);
    expect(await flatSlider.getAttribute('data-disabled')).toBeNull();
    expect(await percentSlider.getAttribute('data-disabled')).toBeNull();
    expect(await fees.getByRole('alert').count()).toBe(0);
    expect(
      await page.evaluate(() => ({
        submissions: window.vaultFeeFixture.submissions,
        chainFlatFee: window.vaultFeeFixture.terms!.bitcoinBaseFee.toString(),
        chainAnnualRate: window.vaultFeeFixture.terms!.bitcoinAnnualPercentRate.toNumber(),
        savedFlatFee: window.vaultFeeFixture.savedSetup!.btcFlatFee.toString(),
        savedPercentFee: window.vaultFeeFixture.savedSetup!.btcPctFee,
      })),
    ).toEqual({
      submissions: 2,
      chainFlatFee: '3000000',
      chainAnnualRate: 0.045,
      savedFlatFee: '3000000',
      savedPercentFee: 4.5,
    });
    await flatFee.fill('9');
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await settings.waitFor({ state: 'detached' });
    expect(
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
        return getConfig().vaultSetup.btcFlatFee.toString();
      }),
    ).toBe('3000000');
  });

  it('preserves invite drafts and resumes flexible asset progress in the combined settings overlay', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-settings-preview--settings&viewMode=story`);
    const settings = page.getByRole('dialog', { name: 'Configure Vault Settings' });
    await settings.getByText('Bitcoin lock #1', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.hasAttribute('inert'));
    await page.evaluate(async () => {
      // The production selection and navigation logic consume synthetic chain assets.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { getBitcoinLocks } =
        await browserImport<typeof import('../stores/bitcoin.ts')>('/src-vue/stores/bitcoin.ts');
      const locks = await getBitcoinLocks().getEligibleFlexibleLocks({
        vaultId: 7,
        operatorAddress: '5SyntheticVaultOperator',
      });
      window.flexibleAssetsFixture = { onboardingReturned: false };
      emitter.on('openMemberInviteOverlay', request => {
        if (request?.preserveDraft) window.flexibleAssetsFixture.draft = request.flexibleAssetChanges;
      });
      emitter.on('openOperationalProfileOverlay', request => {
        window.flexibleAssetsFixture.onboardingReturned =
          !!request && 'screen' in request && request.screen === 'settings';
      });
      document.querySelector('[role="dialog"]')!.removeAttribute('inert');
      emitter.emit('openFlexibleAssetsOverlay', {
        returnTo: 'memberInvite',
        flexibleAssetChanges: { bitcoinChanges: [{ lock: locks[0], isFlexible: true }], bondChanges: [] },
      });
    });
    const firstLock = settings.locator('label').filter({ hasText: 'Bitcoin lock #1' }).getByRole('checkbox');
    await expect.poll(() => firstLock.isChecked()).toBe(true);
    await settings.locator('label').filter({ hasText: 'Bond lot #1' }).click();
    await settings.getByTestId('OverlayBase.goBack()').click();
    await settings.waitFor({ state: 'detached' });
    expect(
      await page.evaluate(() => ({
        bitcoin: window.flexibleAssetsFixture.draft?.bitcoinChanges.map(change => [
          change.lock.lockId,
          change.isFlexible,
        ]),
        bonds: window.flexibleAssetsFixture.draft?.bondChanges.map(change => [change.lot.id, change.isFlexible]),
      })),
    ).toEqual({ bitcoin: [[81, true]], bonds: [[71, true]] });

    await page.evaluate(async () => {
      // External submission is controlled; TransactionInfo and the tracker selector remain real.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const { getTransactionTracker } = await browserImport<typeof import('../stores/transactions.ts')>(
        '/src-vue/stores/transactions.ts',
      );
      const { TransactionTracker } = await browserImport<typeof import('../lib/TransactionTracker.ts')>(
        '/src-vue/lib/TransactionTracker.ts',
      );
      const { createScenarioTransactionInfo } = await browserImport<
        typeof import('../../.storybook/scenarios/setupBitcoinOverlayScenario.ts')
      >('/.storybook/scenarios/setupBitcoinOverlayScenario.ts');
      const { ExtrinsicType } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
        '/src-vue/lib/db/TransactionsTable.ts',
      );
      const transactionTracker = getTransactionTracker();
      transactionTracker.findLatestTxInfo = TransactionTracker.prototype.findLatestTxInfo.bind(transactionTracker);
      const { getBitcoinLocks } =
        await browserImport<typeof import('../stores/bitcoin.ts')>('/src-vue/stores/bitcoin.ts');
      const { TreasuryBonds, BondLot } =
        await browserImport<typeof import('@argonprotocol/apps-core')>('/core/src/index.ts');
      const bitcoinLocks = getBitcoinLocks();
      const readLocks = bitcoinLocks.getEligibleFlexibleLocks.bind(bitcoinLocks);
      const readBonds = TreasuryBonds.getVaultBondState.bind(TreasuryBonds);
      let chainApplied = false;
      let failRefresh = false;
      bitcoinLocks.getEligibleFlexibleLocks = async request => {
        if (failRefresh) {
          failRefresh = false;
          throw new Error('Synthetic snapshot outage');
        }
        return (await readLocks(request)).map(lock => ({
          ...lock,
          isFlexible: lock.lockId === 81 && chainApplied ? true : lock.isFlexible,
        }));
      };
      TreasuryBonds.getVaultBondState = async (...args) => {
        const snapshot = await readBonds(...args);
        return {
          ...snapshot,
          bondLots: snapshot.bondLots.map(
            lot =>
              new BondLot(
                lot.id,
                { ...lot, isFlexible: lot.id === 71 && chainApplied ? true : lot.isFlexible },
                lot.ownAddress,
              ),
          ),
        };
      };
      window.flexibleAssetsFixture.submissions = 0;
      transactionTracker.findLatestTxAttempt = async () => undefined;
      transactionTracker.submitAndWatch = (async (args: Parameters<typeof transactionTracker.submitAndWatch>[0]) => {
        window.flexibleAssetsFixture.submissions! += 1;
        const info = createScenarioTransactionInfo<IVaultFlexibleAssetMetadata>({
          extrinsicType: ExtrinsicType.VaultSetFlexibleAssets,
          metadata: args.metadata as IVaultFlexibleAssetMetadata,
          onCleanup: finalize => {
            window.flexibleAssetsFixture.finalize = () => {
              chainApplied = true;
              failRefresh = true;
              info.tx.isFinalized = true;
              finalize();
            };
          },
        });
        info.tx.accountAddress = args.txSigner.address;
        getTransactionTracker().data.txInfos.push(info);
        window.flexibleAssetsFixture.transaction = info;
        return info;
      }) as typeof transactionTracker.submitAndWatch;
      emitter.emit('openFlexibleAssetsOverlay', {
        returnTo: 'memberInvite',
        flexibleAssetChanges: window.flexibleAssetsFixture.draft,
      });
    });
    await expect.poll(() => firstLock.isChecked()).toBe(true);
    expect(await settings.locator('label').filter({ hasText: 'Bond lot #1' }).getByRole('checkbox').isChecked()).toBe(
      true,
    );
    await settings.getByRole('button', { name: 'Apply Changes', exact: true }).click();
    await settings.getByText('Updating flexible assets', { exact: true }).waitFor();
    expect(
      await settings
        .getByTestId('VaultSettingsPanel.flatFee')
        .getByTestId('input-number')
        .getAttribute('contenteditable'),
    ).toBe('false');
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await settings.waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openVaultSettingsOverlay');
    });
    await settings.getByText('Updating flexible assets', { exact: true }).waitFor();
    expect(await settings.innerText()).toContain('Updating 2 flexible assets.');
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await settings.waitFor({ state: 'detached' });
    await page.evaluate(() => window.flexibleAssetsFixture.finalize!());
    await expect
      .poll(() => page.evaluate(() => window.flexibleAssetsFixture.transaction!.hasFailedPostProcessing))
      .toBe(true);
    expect(
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
        return getMyVault().data.flexibleAssets.locks[0].isFlexible;
      }),
    ).toBe(false);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openVaultSettingsOverlay');
    });
    await settings.getByText('Changes were confirmed on chain', { exact: false }).waitFor();
    await settings.getByRole('button', { name: 'Retry Refresh', exact: true }).click();
    await settings.getByText('Flexible assets updated', { exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Back to Assets', exact: true }).click();
    await settings.getByText('Bitcoin lock #1', { exact: true }).waitFor();
    expect(
      await settings
        .getByTestId('VaultSettingsPanel.flatFee')
        .getByTestId('input-number')
        .getAttribute('contenteditable'),
    ).toBe('true');
    expect(await firstLock.isChecked()).toBe(true);
    expect(await settings.locator('label').filter({ hasText: 'Bond lot #1' }).getByRole('checkbox').isChecked()).toBe(
      true,
    );
    expect(await page.evaluate(() => window.flexibleAssetsFixture.submissions)).toBe(1);
    expect(await settings.getByRole('button', { name: 'Apply Changes', exact: true }).isDisabled()).toBe(true);

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      // Mining-only onboarding has loaded successfully and owns no vault.
      getMyVault().data.createdVault = null;
      emitter.emit('openFlexibleAssetsOverlay', { returnTo: 'onboardingSettings' });
    });
    await settings.getByText('Create a vault to configure Bitcoin locking fees and manage flexible assets.').waitFor();
    expect(await settings.getByText('Loading vault settings…', { exact: true }).count()).toBe(0);
    await settings.getByTestId('OverlayBase.goBack()').click();
    await settings.waitFor({ state: 'detached' });
    expect(await page.evaluate(() => window.flexibleAssetsFixture.onboardingReturned)).toBe(true);
  });

  it('previews a committed Argon withdrawal and submits the selected total target', async () => {
    const overlay = page.getByTestId('VaultingArgonCapitalOverlay');
    const input = overlay.getByTestId('VaultingArgonCapitalOverlay.target').getByTestId('input-number');
    await overlay.getByRole('button', { name: 'Min', exact: true }).click();
    await expect.poll(() => input.innerText()).toBe('0');
    await expect.poll(() => overlay.getByRole('button', { name: 'Save Changes' }).isEnabled()).toBe(true);
    await input.fill('2100');
    await input.press('Tab');
    await expect.poll(() => overlay.innerText()).toContain('Requesting withdrawal of 300 ARGN');
    expect(await overlay.innerText()).toContain('Returned immediately: 0 ARGN');
    const currentSchedule = overlay.getByRole('region', { name: 'Argon exit schedule', exact: true });
    const preview = overlay.getByRole('region', { name: 'Argon exit schedule after change', exact: true });
    expect(await currentSchedule.innerText()).toContain('No withdrawals requested.');
    expect(await preview.innerText()).toContain('Exit Schedule After Change');
    expect(await preview.innerText()).toMatch(/300 ARGN\s+Eligible/);
    expect(
      await page.evaluate(() => {
        const { securitization, securitizationTarget } = window.vaultCapitalFixture.myVault.createdVault!;
        return { securitization, securitizationTarget };
      }),
    ).toEqual({ securitization: 2_400_000_000n, securitizationTarget: 2_400_000_000n });
    await page.evaluate(async () => {
      // Load the browser's modules rather than Vitest's server module graph.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { createScenarioTransactionInfo } = await browserImport<
        typeof import('../../.storybook/scenarios/setupBitcoinOverlayScenario.ts')
      >('/.storybook/scenarios/setupBitcoinOverlayScenario.ts');
      const { ExtrinsicType } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
        '/src-vue/lib/db/TransactionsTable.ts',
      );
      const fixture = window.vaultCapitalFixture;
      fixture.myVault.setVaultSecuritization = async change => {
        fixture.submitted = change;
        fixture.submitCount += 1;
        const info = createScenarioTransactionInfo<IVaultIncreaseAllocationMetadata>({
          extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
          metadata: { vaultId: 7, ...change },
        });
        fixture.postProcessor = info.createPostProcessor();
        fixture.transaction = info;
        fixture.myVault.data.pendingAllocateTxInfo = info;
        return info;
      };
    });
    await overlay.getByRole('button', { name: 'Save Changes' }).click();
    await overlay.getByLabel('Argon securitization transaction in progress').waitFor();
    expect(await page.evaluate(() => window.vaultCapitalFixture.submitted)).toEqual({
      securitizationMicrogons: 2_100_000_000n,
    });
    expect(await overlay.innerText()).toContain('2,100 ARGN target');
    expect(
      await page.evaluate(() => {
        const { securitization, securitizationTarget } = window.vaultCapitalFixture.myVault.createdVault!;
        return { securitization, securitizationTarget };
      }),
    ).toEqual({ securitization: 2_400_000_000n, securitizationTarget: 2_400_000_000n });
    expect(await currentSchedule.innerText()).toContain('No withdrawals requested.');
    expect(await preview.count()).toBe(0);
  });

  it('suggests the Argonot rewards target and respects minting encumbrances when withdrawing', async () => {
    await page.evaluate(async () => {
      // Load the browser's modules rather than Vitest's server module graph.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const { getVaults } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const vaults = getVaults();
      vaults.currentState.argonotParticipationFactor = vaults.rewards!.constants.minimumVaultProfitPercent.times(0);
      emitter.emit('openVaultingArgonotCapitalOverlay');
    });
    const overlay = page.getByTestId('VaultingArgonotCapitalOverlay');
    await expect
      .poll(() => overlay.innerText())
      .toContain('Argonot securitization currently has no impact on vault rewards.');
    const suggested = overlay.getByRole('button', { name: 'Suggested', exact: true });
    expect(await suggested.count()).toBe(0);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getVaults } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const vaults = getVaults();
      vaults.currentState.argonotParticipationFactor = vaults.currentState.argonotParticipationFactor!.plus(0.2);
    });
    await suggested.waitFor();
    expect(
      (await overlay.getByRole('button', { name: /^(Suggested|Wallet Max)$/ }).allTextContents()).map(text =>
        text.trim(),
      ),
    ).toEqual(['Suggested', 'Wallet Max']);
    expect(await overlay.getByRole('button', { name: 'Max Returns', exact: true }).count()).toBe(0);
    expect(await overlay.innerText()).not.toContain('ARGNOT for maximum vault rewards.');
    expect(await overlay.innerText()).not.toContain('Argonot securitization currently has no impact on vault rewards.');
    await suggested.click();
    const input = overlay.getByTestId('VaultingArgonotCapitalOverlay.target').getByTestId('input-number');
    await expect.poll(() => input.innerText()).toBe('2,400');
    const slider = overlay.getByRole('slider', { name: 'Argonot securitization target' });
    await slider.focus();
    await slider.press('Home');
    await expect.poll(() => overlay.innerText()).toContain('Requesting withdrawal of 650 ARGNOT');
    expect(await overlay.innerText()).toContain('Returned immediately: 250 ARGNOT');
    expect(await overlay.getByRole('region', { name: 'Argonot exit schedule', exact: true }).innerText()).toContain(
      'No withdrawals requested.',
    );
    expect(
      await overlay.getByRole('region', { name: 'Argonot exit schedule after change', exact: true }).innerText(),
    ).toMatch(/400 ARGNOT\s+Eligible/);
    expect(await overlay.getByTestId('VaultingArgonotCapitalOverlay.target').innerText()).toContain('100');
  });

  it('retains pending progress when reopened and releases the other mounted editor after completion', async () => {
    await page.evaluate(async () => {
      // Load the browser's modules rather than Vitest's server module graph.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { createScenarioTransactionInfo } = await browserImport<
        typeof import('../../.storybook/scenarios/setupBitcoinOverlayScenario.ts')
      >('/.storybook/scenarios/setupBitcoinOverlayScenario.ts');
      const { ExtrinsicType } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
        '/src-vue/lib/db/TransactionsTable.ts',
      );
      const fixture = window.vaultCapitalFixture;
      fixture.myVault.createdVault!.securitizationTarget = 2_100_000_000n;
      fixture.myVault.createdVault!.securitizationReleaseSchedule.set(912_560, {
        lockedCommitments: 0n,
        relockableCommitments: 0n,
        argonWithdrawals: 300_000_000n,
        argonotWithdrawals: 100_000_000n,
      });
      fixture.transaction = createScenarioTransactionInfo<IVaultIncreaseAllocationMetadata>({
        extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
        metadata: { vaultId: 7, securitizationMicrogons: 2_900_000_000n },
      });
      fixture.postProcessor = fixture.transaction.createPostProcessor();
      fixture.myVault.data.pendingAllocateTxInfo = fixture.transaction!;
    });
    const argon = page.getByTestId('VaultingArgonCapitalOverlay');
    await argon.getByLabel('Argon securitization transaction in progress').waitFor();
    await argon.getByRole('button', { name: 'Close', exact: true }).click();
    await argon.waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      // Load the browser's modules rather than Vitest's server module graph.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openVaultingArgonCapitalOverlay');
    });
    await argon.getByLabel('Argon securitization transaction in progress').waitFor();
    expect(await argon.getByTestId('VaultingArgonCapitalOverlay.target').count()).toBe(0);
    expect(await argon.innerText()).toContain('2,900 ARGN target');
    expect(
      await page.evaluate(() => {
        const { securitization, securitizationTarget } = window.vaultCapitalFixture.myVault.createdVault!;
        return { securitization, securitizationTarget };
      }),
    ).toEqual({ securitization: 2_400_000_000n, securitizationTarget: 2_100_000_000n });
    expect(await argon.getByRole('region', { name: 'Argon exit schedule', exact: true }).innerText()).toMatch(
      /300 ARGN\s+Eligible Oct 5, 2027/,
    );
    await page.evaluate(async () => {
      // Load the browser's modules rather than Vitest's server module graph.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { default: emitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      emitter.emit('openVaultingArgonotCapitalOverlay');
    });
    const argonot = page.getByTestId('VaultingArgonotCapitalOverlay');
    await expect.poll(() => argonot.innerText()).toContain('Another vault capital change is finishing');
    expect(await argonot.getByRole('region', { name: 'Argonot exit schedule', exact: true }).innerText()).toMatch(
      /100 ARGNOT\s+Eligible/,
    );
    expect(await argonot.getByRole('button', { name: 'Save Changes' }).isDisabled()).toBe(true);
    await page.evaluate(() => {
      const fixture = window.vaultCapitalFixture;
      fixture.postProcessor!.resolve();
      fixture.myVault.data.pendingAllocateTxInfo = null;
    });
    await expect.poll(() => argonot.innerText()).not.toContain('Another vault capital change is finishing');
    const input = argonot.getByTestId('VaultingArgonotCapitalOverlay.target').getByTestId('input-number');
    await input.fill('800');
    await input.press('Tab');
    await expect.poll(() => argonot.getByRole('button', { name: 'Save Changes' }).isEnabled()).toBe(true);
  });

  it('reconciles a finalized failure without submitting again and leaves the mounted progress state', async () => {
    await page.evaluate(async () => {
      // Load the browser's modules rather than Vitest's server module graph.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { createScenarioTransactionInfo } = await browserImport<
        typeof import('../../.storybook/scenarios/setupBitcoinOverlayScenario.ts')
      >('/.storybook/scenarios/setupBitcoinOverlayScenario.ts');
      const { ExtrinsicType, TransactionStatus } = await browserImport<typeof import('../lib/db/TransactionsTable.ts')>(
        '/src-vue/lib/db/TransactionsTable.ts',
      );
      const fixture = window.vaultCapitalFixture;
      fixture.transaction = createScenarioTransactionInfo<IVaultIncreaseAllocationMetadata>({
        extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
        status: TransactionStatus.Finalized,
        metadata: { vaultId: 7, securitizationMicrogons: 2_900_000_000n },
      });
      fixture.postProcessor = fixture.transaction.createPostProcessor();
      fixture.myVault.data.pendingAllocateTxInfo = fixture.transaction!;
      fixture.myVault.setVaultSecuritization = async () => {
        fixture.submitCount += 1;
        throw new Error('Unexpected resubmission');
      };
      fixture.myVault.recordFinalizedVaultCapital = async () => undefined;
    });
    const overlay = page.getByTestId('VaultingArgonCapitalOverlay');
    await overlay.getByLabel('Argon securitization transaction in progress').waitFor();
    await page.evaluate(() => {
      const fixture = window.vaultCapitalFixture;
      fixture.postProcessor!.reject(new Error('Synthetic local refresh failure'));
      fixture.myVault.data.pendingAllocateTxInfo = null;
    });
    await expect.poll(() => overlay.innerText()).toContain('Synthetic local refresh failure');
    expect(await overlay.innerText()).toContain('2,900 ARGN target');
    expect(
      await page.evaluate(() => {
        const { securitization, securitizationTarget } = window.vaultCapitalFixture.myVault.createdVault!;
        return { securitization, securitizationTarget };
      }),
    ).toEqual({ securitization: 2_400_000_000n, securitizationTarget: 2_400_000_000n });
    await overlay.getByRole('button', { name: 'Retry vault capital change' }).click();
    await overlay.getByTestId('VaultCapitalProgress.complete').waitFor();
    expect(await page.evaluate(() => window.vaultCapitalFixture.submitCount)).toBe(0);
    expect(await overlay.innerText()).not.toContain('Synthetic local refresh failure');
  });

  it('ignores stale fee failures and keeps Wallet Max precise after reserving the ARGN fee', async () => {
    await page.evaluate(() => {
      const fixture = window.vaultCapitalFixture;
      fixture.myVault.estimateSecuritizationFee = () =>
        new Promise((resolve, reject) => {
          fixture.feeRequests.push({ resolve, reject });
        });
    });
    const overlay = page.getByTestId('VaultingArgonCapitalOverlay');
    const input = overlay.getByTestId('VaultingArgonCapitalOverlay.target').getByTestId('input-number');
    await input.fill('2500');
    await input.press('Tab');
    await expect.poll(() => page.evaluate(() => window.vaultCapitalFixture.feeRequests.length)).toBe(1);
    await input.fill('2600');
    await input.press('Tab');
    await expect.poll(() => page.evaluate(() => window.vaultCapitalFixture.feeRequests.length)).toBe(2);
    await page.evaluate(() => {
      const fixture = window.vaultCapitalFixture;
      fixture.feeRequests[1].resolve(10_001n);
      fixture.feeRequests[0].reject(new Error('Stale fee failure'));
      fixture.myVault.estimateSecuritizationFee = async () => 10_001n;
    });
    await expect.poll(() => overlay.getByRole('button', { name: 'Save Changes' }).isEnabled()).toBe(true);
    expect(await overlay.innerText()).not.toContain('Stale fee failure');
    await overlay.getByRole('button', { name: 'Wallet Max', exact: true }).click();
    await expect.poll(() => input.innerText()).toBe('3,399.989999');
    expect(await overlay.getByRole('button', { name: 'Save Changes' }).isEnabled()).toBe(true);
  });
});
