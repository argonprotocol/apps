import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { TopTab } from '../interfaces/IConfig.ts';
import type { getMyVault, getVaults } from '../stores/vaults.ts';
import type { getArgonBonds } from '../stores/argonBonds.ts';
import type { getBitcoinLocks } from '../stores/bitcoin.ts';
import type { getCurrency } from '../stores/currency.ts';
import type { getConfig } from '../stores/config.ts';
import type { useCertificationController } from '../stores/certificationController.ts';

declare global {
  interface Window {
    liquidPreviewVaultIds: number[][];
    vaultAssetsFixture: {
      myVault: ReturnType<typeof getMyVault>;
      vaults: ReturnType<typeof getVaults>;
      bonds: ReturnType<typeof getArgonBonds>;
      bitcoinLocks: ReturnType<typeof getBitcoinLocks>;
      currency: ReturnType<typeof getCurrency>;
      config: ReturnType<typeof getConfig>;
      controller: ReturnType<typeof useCertificationController>;
      commands: string[];
    };
  }
}

describe('Vault stabilization asset overlays', { tags: ['no-argon-network'] }, () => {
  let server: ChildProcess | undefined;
  let browser: Browser;
  let page: Page;
  let baseUrl = process.env.VAULT_ASSETS_PREVIEW_URL;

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
          // The owned synthetic preview is starting.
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
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-stabilization-assets--bitcoin-map&viewMode=story`, {
      timeout: 60_000,
    });
    await page.getByTestId('VaultingAssetsOverlay').waitFor();
    await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.hasAttribute('inert'));
    await page.evaluate(() => document.querySelector('[role="dialog"]')!.removeAttribute('inert'));
    await page.keyboard.press('Escape');
    await page.getByTestId('VaultingAssetsOverlay').waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      // Store accessors supply synthetic chain/account data. Dashboard, treemaps,
      // member aggregation, tab controls and both detail overlays remain real.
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
      const { getMyVault, getVaults } =
        await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(
        '/src-vue/stores/argonBonds.ts',
      );
      const { getBitcoinLocks } =
        await browserImport<typeof import('../stores/bitcoin.ts')>('/src-vue/stores/bitcoin.ts');
      const { useFinancials } = await browserImport<typeof import('../stores/financials.ts')>(
        '/src-vue/stores/financials.ts',
      );
      const { default: BitcoinLocks } =
        await browserImport<typeof import('../lib/BitcoinLocks.ts')>('/src-vue/lib/BitcoinLocks.ts');
      const { default: BitcoinReleases } = await browserImport<typeof import('../lib/BitcoinReleases.ts')>(
        '/src-vue/lib/BitcoinReleases.ts',
      );
      const { createBitcoinLockSummary } = await browserImport<
        typeof import('../../.storybook/scenarios/setupBitcoinOverlayScenario.ts')
      >('/.storybook/scenarios/setupBitcoinOverlayScenario.ts');
      const myVault = getMyVault();
      const vaults = getVaults();
      // The fixed scenario spread materializes the getter; restore the real accessor contract.
      Object.defineProperty(vaults, 'rewards', { configurable: true, get: () => vaults.currentState.rewards });
      const bitcoinLocks = getBitcoinLocks();
      myVault.data.createdVault = Vue.shallowReactive(myVault.createdVault!);
      Object.assign(useFinancials(), { liquidAllRecords: [], bitcoinLockPerformanceByUuid: {} });
      Object.assign(bitcoinLocks, {
        createLockSummary: createBitcoinLockSummary,
        getFundingUtxos: () => [],
        getLockTermProgress: BitcoinLocks.prototype.getLockTermProgress.bind(bitcoinLocks),
        unlockDeadlineTime: () => Date.UTC(2026, 8, 15),
        releases: Object.assign(Object.create(BitcoinReleases.prototype), { data: { releasesById: {} } }),
      });
      myVault.data.pendingCosignLocksById = new Map();
      const { getCurrency } =
        await browserImport<typeof import('../stores/currency.ts')>('/src-vue/stores/currency.ts');
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      const { useCertificationController } = await browserImport<typeof import('../stores/certificationController.ts')>(
        '/src-vue/stores/certificationController.ts',
      );
      const { default: basicEmitter } = await browserImport<typeof import('../emitters/basicEmitter.ts')>(
        '/src-vue/emitters/basicEmitter.ts',
      );
      const commands: string[] = [];
      // Observe the existing application command boundary; no purchases or transactions run here.
      basicEmitter.on('openVaultingArgonotCapitalOverlay', () => commands.push('argonot-capital'));
      basicEmitter.on('openVaultingArgonCapitalOverlay', () => commands.push('argon-capital'));
      basicEmitter.on('openBondPurchaseOverlay', () => commands.push('buy-bonds'));
      basicEmitter.on('openBitcoinLiquidCreationOverlay', () => commands.push('create-liquid'));
      window.vaultAssetsFixture = {
        myVault,
        vaults: getVaults(),
        bitcoinLocks,
        bonds: getArgonBonds(),
        currency: getCurrency(),
        config: getConfig(),
        controller: useCertificationController(),
        commands,
      };
      // Recreate the selector after making the external vault snapshot reactive.
      // The fixed overlay preview evaluated it against its original inert snapshot.
      const { useVaultingAssetBreakdown } = await browserImport<typeof import('../stores/vaultingAssetBreakdown.ts')>(
        '/src-vue/stores/vaultingAssetBreakdown.ts',
      );
      useVaultingAssetBreakdown().$dispose();
      const host = document.createElement('div');
      host.style.cssText = 'width:1200px;height:850px';
      document.body.append(host);
      myVault.data.isLoaded = true;
      Vue.createApp(Vaulting).mount(host);
    });
  });

  it('explains each underfilled column and exposes its existing resolution command by mouse and keyboard', async () => {
    await page.evaluate(async () => {
      // Native frame inputs exercise the real TreasuryRewards model, store and tooltip.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { TreasuryRewards } =
        await browserImport<typeof import('../../core/src/TreasuryRewards.ts')>('/core/src/TreasuryRewards.ts');
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault, vaults, bitcoinLocks, bonds, currency } = window.vaultAssetsFixture;
      myVault.createdVault!.securitization = 4_000_000_000n;
      myVault.data.bitcoinLiquidSecuredValueMicrogons = 2_000_000_000n;
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        targetMicrogons: 1_000_000_000n,
        requiredMicrogons: 1_000_000_000n,
        contributedMicrogons: 250_000_000n,
      };
      myVault.data.argonotCommitment = { heldMicronots: 0n, committedMicronots: 0n, encumberedMicronots: 0n };
      myVault.data.externalLocks = {};
      currency.microgonsPer.BTC = 40_000_000_000n;
      currency.priceIndex.btcUsdPrice = currency.priceIndex.btcUsdPrice!.times(0).plus(40_000);
      const lock = bitcoinLocks.getAllLocks()[0];
      bitcoinLocks.getAllLocks = () => [{ ...lock, fundedSatoshis: 5_000_000n, fissionedSatoshis: 5_000_000n }];
      myVault.createdVault!.totalSatoshis = 5_000_000n;
      myVault.createdVault!.securitizedSatoshis = 5_000_000n;
      const lot = bonds.data.vaultsById[7].bondLots[0];
      bonds.data.vaultsById[7].bondLots = [new BondLot(lot.id, { ...lot, bonds: 2_000 })];
      const rewards = vaults.rewards!;
      vaults.currentState.rewards = new TreasuryRewards({
        capital: {
          frameId: rewards.capital.frameId,
          totalActiveBonds: 40_000n,
          quantities: { bonds: 40_000n, stakes: 0n, fissionLiquidity: 0n },
          targetSecuritization: 40_000_000_000n,
          totalSecuritization: 40_000_000_000n,
          vaultSecuritizationPositions: {
            7: {
              operatorAccountId: myVault.createdVault!.operatorAccountId,
              securitization: 4_000_000_000n,
              activatedSecuritization: 2_000_000_000n,
              bitcoinLockedMicrogons: 2_000_000_000n,
              activeBondMicrogons: 2_000_000_000n,
              argonotSecuritizationInMicrogons: 0n,
              upstreamParticipation: vaults.currentState.upstreamParticipationFactor!.times(0).plus(0.9625),
            },
          },
        },
        bitcoin: {
          frameId: rewards.capital.frameId,
          totalNetworkSecuritizedSatoshis: 100_000_000n,
          targetSecuritizedSatoshis: 100_000_000n,
          vaultSecuritizedSatoshis: { 7: 5_000_000n },
        },
        constants: { ...rewards.constants, argonotSecuritizationMultiplier: 0 },
        fullBidPool: 0n,
      });
    });
    const dashboard = page.getByTestId('VaultingDashboard');
    // Argonot rewards are disabled in this frame, so they do not advertise a funding benefit.
    await expect.poll(() => dashboard.getByRole('button', { name: /below target/ }).count()).toBe(3);

    const upstream = dashboard.getByRole('button', { name: 'Upstream below target', exact: true });
    await upstream.hover();
    const upstreamDetails = page.getByRole('dialog', { name: 'Upstream below target', exact: true });
    await upstreamDetails.waitFor();
    expect(await upstreamDetails.innerText()).toContain('₳250.00 of the ₳1,000 target');
    expect(await upstreamDetails.innerText()).toContain('₳750.00');
    expect(await upstreamDetails.innerText()).toMatch(/Estimated\s+3\.2%\s+increase in vault earnings/);
    expect(await upstreamDetails.innerText()).toContain('full upstream participation, at current network totals');
    expect(await upstream.getAttribute('aria-controls')).toBe(await upstreamDetails.getAttribute('id'));
    await upstream.click();
    await upstream.click();
    await upstreamDetails.waitFor({ state: 'detached' });
    await upstream.click();
    await upstreamDetails.getByRole('button', { name: 'Buy Argon Bonds', exact: true }).click();
    await upstreamDetails.waitFor({ state: 'detached' });
    expect(await page.getByTestId('VaultingAssetsOverlay').count()).toBe(0);

    const coveredBitcoinExplanation = 'Converting Bitcoin already secured here into Liquids adds no Bitcoin rewards.';
    for (const { asset, amount, percent } of [
      { asset: 'Argon Bonds', amount: '₳2,000', percent: '5.1%' },
      { asset: 'Bitcoin Liquids', amount: '₳2,000', percent: '68.7%' },
    ]) {
      const alert = dashboard.getByRole('button', { name: `${asset} below target`, exact: true });
      const chart = dashboard
        .getByRole('button', { name: `View ${asset}`, exact: true })
        .locator('.stabilization-asset');
      await alert.hover();
      const details = page.getByRole('tooltip');
      await details.waitFor();
      const expectedDescription =
        asset === 'Bitcoin Liquids'
          ? `Adding ${amount} of new Bitcoin could increase vault earnings by an estimated ${percent}. ${coveredBitcoinExplanation}`
          : `Adding ${amount} in ${asset} will increase your vault returns by an estimated ${percent}.`;
      expect((await details.locator('p').innerText()).replace(/\s+/g, ' ').trim()).toBe(expectedDescription);
      expect(await details.locator('strong').innerText()).toBe(`${percent}.`);
      expect(await details.getByRole('button').count()).toBe(0);
      expect(await alert.getAttribute('aria-describedby')).toBe(await details.getAttribute('id'));
      await expect.poll(() => details.getAttribute('data-side')).toBe('top');
      const tooltipBox = (await details.boundingBox())!;
      expect(tooltipBox.y + tooltipBox.height).toBeLessThan((await alert.boundingBox())!.y);
      expect(await alert.evaluate(element => getComputedStyle(element).boxShadow)).not.toBe('none');
      expect(await chart.evaluate(element => getComputedStyle(element).boxShadow)).toBe('none');
      expect(
        await details.evaluate(element => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return element.parentElement!.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }),
      ).toBe(false);
      await page.mouse.move(tooltipBox.x + tooltipBox.width / 2, tooltipBox.y + tooltipBox.height / 2);
      await details.waitFor({ state: 'detached' });
      await chart.hover();
      expect(await chart.evaluate(element => getComputedStyle(element).boxShadow)).not.toBe('none');
      await alert.hover();
      expect(await alert.evaluate(element => getComputedStyle(element).boxShadow)).not.toBe('none');
      expect(await chart.evaluate(element => getComputedStyle(element).boxShadow)).toBe('none');
    }

    await dashboard.getByRole('button', { name: 'Argon Bonds below target', exact: true }).click();
    expect(await page.getByRole('tooltip').count()).toBe(0);
    expect(await page.getByTestId('VaultingAssetsOverlay').count()).toBe(0);

    const bitcoinAlert = dashboard.getByRole('button', { name: 'Bitcoin Liquids below target', exact: true });
    await bitcoinAlert.focus();
    const bitcoinDetails = page.getByRole('tooltip');
    await bitcoinDetails.waitFor();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { TreasuryRewards } =
        await browserImport<typeof import('../../core/src/TreasuryRewards.ts')>('/core/src/TreasuryRewards.ts');
      const { vaults } = window.vaultAssetsFixture;
      const rewards = vaults.rewards!;
      vaults.currentState.rewards = new TreasuryRewards({
        ...rewards,
        bitcoin: { ...rewards.bitcoin!, targetSecuritizedSatoshis: null },
      });
    });
    await expect.poll(() => bitcoinDetails.locator('p').innerText()).toBe('Estimated earnings increase unavailable.');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { TreasuryRewards } =
        await browserImport<typeof import('../../core/src/TreasuryRewards.ts')>('/core/src/TreasuryRewards.ts');
      const { vaults } = window.vaultAssetsFixture;
      const rewards = vaults.rewards!;
      vaults.currentState.rewards = new TreasuryRewards({
        ...rewards,
        bitcoin: { ...rewards.bitcoin!, targetSecuritizedSatoshis: 100_000_000n },
      });
    });
    await expect.poll(() => bitcoinDetails.locator('p').innerText()).toMatch(/estimated\s+68\.7%\./);
    await page.evaluate(async () => {
      // Capital grew after a frame in which this vault already had full Bitcoin coverage.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { TreasuryRewards } =
        await browserImport<typeof import('../../core/src/TreasuryRewards.ts')>('/core/src/TreasuryRewards.ts');
      const { myVault, vaults } = window.vaultAssetsFixture;
      const rewards = vaults.rewards!;
      myVault.createdVault!.securitization = 6_000_000_000n;
      myVault.createdVault!.totalSatoshis = 10_000_000n;
      myVault.createdVault!.securitizedSatoshis = 10_000_000n;
      myVault.data.bitcoinLiquidSecuredValueMicrogons = 4_000_000_000n;
      vaults.currentState.rewards = new TreasuryRewards({
        ...rewards,
        bitcoin: { ...rewards.bitcoin!, vaultSecuritizedSatoshis: { 7: 10_000_000n } },
      });
    });
    // At $40k/BTC the quoted 2,000 ARGN adds 0.05 BTC: 10/100 becomes 15/105.
    // Capital is now 6,000/42,000; bonds and upstream participation stay fixed.
    await expect
      .poll(async () => (await bitcoinDetails.locator('p').innerText()).replace(/\s+/g, ' ').trim())
      .toBe(
        `Adding ₳2,000 of new Bitcoin could increase vault earnings by an estimated 35.4%. ${coveredBitcoinExplanation}`,
      );
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.createdVault!.totalSatoshis = 12_500_000n;
      myVault.createdVault!.securitizedSatoshis = 12_500_000n;
      myVault.data.bitcoinLiquidSecuredValueMicrogons = 5_000_000_000n;
    });
    // Half the addition is now secured. Rebase the network too: 12.5/102.5 -> 15/105.
    await expect
      .poll(async () => (await bitcoinDetails.locator('p').innerText()).replace(/\s+/g, ' ').trim())
      .toBe(
        `Adding ₳1,000 of new Bitcoin could increase vault earnings by an estimated 14.6%. ${coveredBitcoinExplanation}`,
      );
    await page.keyboard.press('Escape');
    await bitcoinDetails.waitFor({ state: 'detached' });
    await bitcoinAlert.click();
    await bitcoinDetails.waitFor({ state: 'detached' });
    expect(await page.evaluate(() => window.vaultAssetsFixture.controller.selectedTab)).toBe('BitcoinLocks');
    expect(await page.getByTestId('VaultingAssetsOverlay').count()).toBe(0);
    await page.evaluate(tab => window.vaultAssetsFixture.controller.setTab(tab), TopTab.Vaulting);
    await bitcoinAlert.blur();
    await bitcoinAlert.focus();
    await bitcoinDetails.waitFor();
    await page.keyboard.press('Enter');
    await bitcoinDetails.waitFor({ state: 'detached' });
    expect(await page.evaluate(() => window.vaultAssetsFixture.controller.selectedTab)).toBe('BitcoinLocks');
    expect(await page.evaluate(() => window.vaultAssetsFixture.commands)).toEqual([
      'buy-bonds',
      'buy-bonds',
      'create-liquid',
      'create-liquid',
    ]);
  });

  it('reduces the remaining Argonot return estimate as holdings change within a frozen reward frame', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { TreasuryRewards } =
        await browserImport<typeof import('../../core/src/TreasuryRewards.ts')>('/core/src/TreasuryRewards.ts');
      const { myVault, vaults, currency } = window.vaultAssetsFixture;
      const rewards = vaults.rewards!;
      const one = currency.priceIndex.argonotUsdPrice!.times(0).plus(1);
      myVault.createdVault!.securitization = 10_000_000_000n;
      myVault.data.argonotCommitment = { heldMicronots: 0n, committedMicronots: 0n, encumberedMicronots: 0n };
      currency.priceIndex.argonotUsdPrice = one;
      currency.microgonsPer.ARGNOT = 1_000_000n;
      vaults.currentState.rewards = new TreasuryRewards({
        capital: {
          frameId: rewards.capital.frameId,
          totalActiveBonds: 100_000n,
          quantities: { bonds: 100_000n, stakes: 0n, fissionLiquidity: 0n },
          targetSecuritization: 100_000_000_000n,
          totalSecuritization: 100_000_000_000n,
          vaultSecuritizationPositions: {
            7: {
              operatorAccountId: myVault.createdVault!.operatorAccountId,
              securitization: 10_000_000_000n,
              activatedSecuritization: 10_000_000_000n,
              bitcoinLockedMicrogons: 10_000_000_000n,
              activeBondMicrogons: 10_000_000_000n,
              argonotSecuritizationInMicrogons: 0n,
              upstreamParticipation: one,
            },
          },
        },
        bitcoin: {
          frameId: rewards.capital.frameId,
          totalNetworkSecuritizedSatoshis: 100_000_000n,
          targetSecuritizedSatoshis: 100_000_000n,
          vaultSecuritizedSatoshis: { 7: 10_000_000n },
        },
        constants: { ...rewards.constants, argonotSecuritizationMultiplier: 2 },
        averageMicrogonsPerArgonot: 2_000_000n,
        argonotParticipation: { frameId: rewards.capital.frameId, factor: one.times(0.2) },
        fullBidPool: 0n,
      });
    });
    const alert = page.getByTestId('VaultingDashboard').getByRole('button', { name: 'Argonots below target' });
    await alert.hover();
    const details = page.getByRole('tooltip');
    // With no backing, the 5% floor plus 80% of the 46% variable tier earns 41.8 of 51.
    await expect.poll(() => details.locator('strong').innerText()).toBe('22%.');
    await alert.click();
    await details.waitFor({ state: 'detached' });
    expect(await page.evaluate(() => window.vaultAssetsFixture.commands)).toEqual(['argonot-capital']);
    await page.mouse.move(0, 0);
    await alert.hover();
    await details.waitFor();
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, heldMicronots: 7_500_000_000n };
    });
    // At 75% backing, earnings become 48.7 of 51; the remaining uplift is 2.3 / 48.7.
    await expect.poll(() => details.locator('strong').innerText()).toBe('4.7%.');
    expect((await details.locator('p').innerText()).replace(/\s+/g, ' ').trim()).toBe(
      'Adding ₳2,500 in Argonots will increase your vault returns by an estimated 4.7%.',
    );
    const chart = page.getByRole('button', { name: 'View Argonots', exact: true }).locator('.stabilization-asset');
    expect(await chart.evaluate(element => element.style.getPropertyValue('--asset-fill'))).toBe('75%');
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, heldMicronots: 10_000_000_000n };
    });
    await expect.poll(() => alert.count()).toBe(0);
    await details.waitFor({ state: 'detached' });
    expect(await chart.evaluate(element => element.style.getPropertyValue('--asset-fill'))).toBe('100%');
    // Filling at the protocol average reaches the target even though the market quote is lower.
    const frozen = await page.evaluate(() => {
      const rewards = window.vaultAssetsFixture.vaults.rewards!;
      return {
        backing: rewards.capital.vaultSecuritizationPositions[7].argonotSecuritizationInMicrogons.toString(),
        increase: rewards.vaultRevenuePotential(7)!.earningsIncreasePercent.argonots,
      };
    });
    expect(frozen.backing).toBe('0');
    expect(frozen.increase).toBeCloseTo(((51 - 41.8) / 41.8) * 100, 8);
  });

  it('updates alerts at the exact targets and distinguishes unavailable values from zero holdings', async () => {
    await page.evaluate(async () => {
      // Native lots, Bitcoin locks and currency inputs feed the real breakdown selectors.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault, bitcoinLocks, bonds, currency, config, controller } = window.vaultAssetsFixture;
      // Import can restore holdings before local upstream metadata or chain membership is ready.
      config.upstreamOperator = undefined;
      controller.hasLoadedInitialOperationalProgress = false;
      controller.chainProgress.hasUpstreamAccount = false;
      myVault.createdVault!.securitization = 1_000_000_000n;
      myVault.data.bitcoinLiquidSecuredValueMicrogons = 1_000_000_000n;
      currency.microgonsPer.ARGNOT = 2_000_000n;
      currency.microgonsPer.BTC = 10_000_000_000n;
      const lot = bonds.data.vaultsById[7].bondLots[0];
      bonds.data.vaultsById[7].bondLots = [new BondLot(lot.id, { ...lot, bonds: 1_000 })];
      const lock = bitcoinLocks.getAllLocks()[0];
      bitcoinLocks.getAllLocks = () => [{ ...lock, fundedSatoshis: 10_000_000n, fissionedSatoshis: 10_000_000n }];
      myVault.data.externalLocks = {};
      myVault.data.argonotCommitment = {
        heldMicronots: 1_000_000_000n,
        committedMicronots: 0n,
        encumberedMicronots: 0n,
      };
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        targetMicrogons: 1_000_000_000n,
        requiredMicrogons: 1_000_000_000n,
        contributedMicrogons: 1_000_000_000n,
      };
    });
    const alerts = page.getByTestId('VaultingDashboard').getByRole('button', { name: /below target/ });
    await expect.poll(() => alerts.count()).toBe(0);
    const upstream = page.getByRole('button', { name: 'View Upstream', exact: true });
    expect(await upstream.locator('.asset-value').innerText()).toContain('₳1,000');
    await page.evaluate(() => {
      const { controller } = window.vaultAssetsFixture;
      controller.chainProgress.hasUpstreamAccount = true;
      controller.hasLoadedInitialOperationalProgress = true;
    });
    expect(await upstream.locator('.asset-value').innerText()).toContain('₳1,000');
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.createdVault!.securitization += 1n;
      myVault.data.upstreamContribution = { ...myVault.data.upstreamContribution!, contributedMicrogons: 999_999_999n };
    });
    await expect.poll(() => alerts.count()).toBe(2);
    // No upstream replaces the nominal zero holdings with a message.
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        targetMicrogons: 1_000_000_000n,
        requiredMicrogons: 0n,
        contributedMicrogons: 0n,
      };
      window.vaultAssetsFixture.controller.chainProgress.hasUpstreamAccount = false;
    });
    const upstreamAlert = page
      .getByTestId('VaultingDashboard')
      .getByRole('button', { name: 'Upstream below target', exact: true });
    await expect.poll(() => alerts.count()).toBe(1);
    expect(await upstreamAlert.count()).toBe(0);
    await expect.poll(() => upstream.innerText()).toMatch(/You have\s+no upstream/);
    expect(await upstream.locator('.asset-value, .asset-icon').count()).toBe(0);
    // An upstream with zero contributions retains its balance and icon without local metadata.
    await page.evaluate(() => {
      window.vaultAssetsFixture.controller.chainProgress.hasUpstreamAccount = true;
    });
    await expect.poll(() => upstream.locator('.asset-value').innerText()).toContain('₳0.00');
    expect(await upstream.locator('.asset-icon svg').count()).toBe(1);
    expect(await upstream.innerText()).not.toMatch(/You have\s+no upstream/);
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        requiredMicrogons: 1_000_000_000n,
      };
    });
    await expect.poll(() => upstreamAlert.count()).toBe(1);
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.createdVault!.securitization -= 1n;
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        contributedMicrogons: 1_000_000_000n,
      };
    });
    await expect.poll(() => alerts.count()).toBe(0);
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.createdVault!.securitization += 1n;
      myVault.data.upstreamContribution = { ...myVault.data.upstreamContribution!, contributedMicrogons: 999_999_999n };
    });
    await expect.poll(() => alerts.count()).toBe(2);
    // A missing market quote cannot erase or revalue the recorded secured Liquid price.
    await page.evaluate(() => {
      const { myVault, currency } = window.vaultAssetsFixture;
      myVault.data.upstreamContribution = undefined;
      currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.times(0);
      currency.priceIndex.btcUsdPrice = currency.priceIndex.btcUsdPrice!.times(0);
    });
    await expect.poll(() => alerts.count()).toBe(0);
    const liquids = page
      .getByTestId('VaultingDashboard')
      .getByRole('button', { name: 'View Bitcoin Liquids', exact: true });
    expect(await liquids.innerText()).toContain('₳1,000');
    await page.evaluate(() => {
      window.vaultAssetsFixture.myVault.data.bitcoinLiquidSecuredValueMicrogons = undefined;
    });
    await expect.poll(() => alerts.count()).toBe(0);
    expect(await liquids.innerText()).toContain('—');
    await page.evaluate(() => {
      window.vaultAssetsFixture.myVault.createdVault!.securitization = 0n;
    });
    await expect.poll(() => alerts.count()).toBe(0);
  });

  it('fills the Argonot map from the bottom against twice securitization as holdings and prices change', async () => {
    await page.evaluate(() => {
      const { myVault, currency } = window.vaultAssetsFixture;
      myVault.createdVault!.securitization = 1_000_000_000n;
      currency.microgonsPer.ARGNOT = 2_000_000n;
      currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.times(0).plus(2);
      currency.priceIndex.argonUsdTargetPrice = currency.priceIndex.argonUsdTargetPrice!.times(0).plus(1);
      myVault.data.argonotCommitment = {
        heldMicronots: 250_000_000n,
        committedMicronots: 0n,
        encumberedMicronots: 0n,
      };
    });
    await page.getByTestId('VaultingDashboard').getByRole('button', { name: 'View Argonots', exact: true }).click();
    const overlay = page.getByTestId('VaultingAssetsOverlay');
    const map = overlay.getByTestId('TreemapChart');
    const unused = map.locator('[data-treemap-kind="remainder"]');
    const filled = map.locator('[data-treemap-key="argonots"]');
    const banner = overlay.getByRole('status', { name: 'Argonots capacity', exact: true });
    expect(await map.locator('[data-treemap-kind]').count()).toBe(2);
    expect(await unused.innerText()).toContain('Unused Argonot Space');
    expect(await unused.innerText()).toContain('₳1,500');
    expect(await filled.innerText()).toContain('Argonots');
    expect(await filled.innerText()).toContain('₳500');
    expect(await banner.count()).toBe(0);
    expect(await overlay.getByRole('heading', { name: 'Exit Schedule', exact: true }).isVisible()).toBe(true);
    expect(await overlay.innerText()).not.toMatch(/Committed to rewards|Encumbered by minting|Adjust Capital/);

    await expect
      .poll(async () => {
        const box = (await filled.boundingBox())!;
        return Math.abs(box.height - (await map.boundingBox())!.height * 0.25);
      })
      .toBeLessThanOrEqual(2);
    const unusedBox = (await unused.boundingBox())!;
    const filledBox = (await filled.boundingBox())!;
    const mapBox = (await map.boundingBox())!;
    expect(unusedBox.x).toBeCloseTo(filledBox.x, 0);
    expect(unusedBox.width).toBeCloseTo(filledBox.width, 0);
    expect(unusedBox.y + unusedBox.height).toBeLessThan(filledBox.y);
    expect(filledBox.y + filledBox.height).toBeCloseTo(mapBox.y + mapBox.height, 0);

    // A mounted panel responds to the same live vault and market inputs as the dashboard.
    await page.evaluate(() => {
      window.vaultAssetsFixture.myVault.createdVault!.securitization = 500_000_000n;
    });
    await expect
      .poll(async () => Math.abs((await filled.boundingBox())!.height - (await map.boundingBox())!.height * 0.5))
      .toBeLessThanOrEqual(2);
    await page.evaluate(() => {
      const { currency } = window.vaultAssetsFixture;
      currency.microgonsPer.ARGNOT = 3_800_000n;
      currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.times(0).plus(3.8);
    });
    // Even a small remainder stays proportional above the filled area.
    await expect
      .poll(async () => Math.abs((await unused.boundingBox())!.height - (await map.boundingBox())!.height * 0.05))
      .toBeLessThanOrEqual(2);
    await page.evaluate(() => {
      const { currency } = window.vaultAssetsFixture;
      currency.microgonsPer.ARGNOT = 4_000_000n;
      currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.times(0).plus(4);
    });
    await expect.poll(() => unused.count()).toBe(0);
    expect(await banner.count()).toBe(0);
    expect(await filled.innerText()).toContain('₳1,000');
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, heldMicronots: 300_000_000n };
    });
    await expect.poll(() => banner.innerText()).toContain('OVERFILLED by ₳200');
    expect(await unused.count()).toBe(0);
    expect(await filled.innerText()).toContain('₳1,200');
    await banner.getByRole('button', { name: 'Add Securitization', exact: true }).click();
    expect(await page.evaluate(() => window.vaultAssetsFixture.commands)).toContain('argon-capital');

    await page.evaluate(() => {
      const { currency } = window.vaultAssetsFixture;
      currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.times(0);
    });
    await expect.poll(() => map.count()).toBe(0);
    expect(await overlay.innerText()).toContain('Argonot value unavailable');
    expect(await banner.count()).toBe(0);
    await page.evaluate(() => {
      const { myVault, currency } = window.vaultAssetsFixture;
      currency.priceIndex.argonotUsdPrice = currency.priceIndex.argonotUsdPrice!.plus(4);
      myVault.createdVault!.securitization = 0n;
    });
    await expect.poll(() => banner.innerText()).toContain('OVERFILLED by ₳1,200');
    expect(await filled.count()).toBe(1);
    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.data.argonotCommitment = { ...myVault.data.argonotCommitment, heldMicronots: 0n };
    });
    await expect.poll(() => map.count()).toBe(0);
    expect(await banner.count()).toBe(0);
    expect(await overlay.innerText()).toContain('No Argonot Space Available');
    await page.evaluate(() => {
      window.vaultAssetsFixture.myVault.createdVault!.securitization = 1_000_000_000n;
    });
    await expect.poll(() => unused.innerText()).toContain('₳2,000');
    expect(await filled.count()).toBe(0);
  });

  it('uses the purchase minimum and 90% threshold consistently in the bond column and tab across currency switches', async () => {
    const dashboard = page.getByTestId('VaultingDashboard');
    const column = dashboard.getByRole('button', { name: 'View Argon Bonds', exact: true, includeHidden: true });
    const alert = dashboard.getByRole('button', { name: 'Argon Bonds below target', exact: true, includeHidden: true });
    await column.click();
    const overlay = page.getByTestId('VaultingAssetsOverlay');
    const banner = overlay.getByRole('status', { name: 'Argon Bonds capacity', exact: true });
    expect(await overlay.getByRole('heading', { name: 'Argon Bonds', exact: true }).count()).toBe(0);
    expect(await overlay.innerText()).not.toContain('capacity used');

    // Current chain holdings and securitization can change independently while both views are mounted.
    for (const { capacity, bonds, minimum, state } of [
      { capacity: 2_000, bonds: 1_799, minimum: 100, state: 'underfilled' },
      { capacity: 2_000, bonds: 1_800, minimum: 100, state: 'available' },
      { capacity: 2_000, bonds: 1_850, minimum: 100, state: 'available' },
      { capacity: 2_000, bonds: 1_900, minimum: 100, state: 'available' },
      { capacity: 2_000, bonds: 1_901, minimum: 100, state: 'full' },
      { capacity: 500, bonds: 401, minimum: 100, state: 'full' },
      { capacity: 500, bonds: 400, minimum: 100, state: 'available' },
      { capacity: 500, bonds: 399, minimum: 100, state: 'underfilled' },
      { capacity: 2_000, bonds: 1_799, minimum: 250, state: 'full' },
      { capacity: 2_000, bonds: 2_000, minimum: 100, state: 'full' },
      { capacity: 2_000, bonds: 2_150, minimum: 100, state: 'overflow' },
      { capacity: 0, bonds: 150, minimum: 100, state: 'overflow' },
      { capacity: 0, bonds: 0, minimum: 100, state: 'full' },
    ]) {
      await page.evaluate(
        async ({ capacity, bonds: count, minimum }) => {
          // eslint-disable-next-line @typescript-eslint/no-implied-eval
          const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
          const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
          const { myVault, bonds } = window.vaultAssetsFixture;
          myVault.createdVault!.securitization = BigInt(capacity) * 1_000_000n;
          const snapshot = bonds.data.vaultsById[7];
          const lot = snapshot.bondLots[0];
          snapshot.bondLots = [new BondLot(lot.id, { ...lot, bonds: count })];
          snapshot.minimumPurchaseBonds = minimum;
        },
        { capacity, bonds, minimum },
      );

      await expect
        .poll(() => alert.count(), { message: `${capacity} capacity, ${bonds} bonds, ${minimum} minimum` })
        .toBe(state === 'underfilled' ? 1 : 0);
      await expect.poll(() => column.locator('.asset-overflow').count()).toBe(state === 'overflow' ? 1 : 0);
      await expect.poll(() => banner.count()).toBe(state === 'full' ? 0 : 1);
      if (state === 'full') continue;

      expect(await banner.locator('svg').count()).toBe(state === 'available' ? 0 : 1);
      for (const currencyKey of ['ARGN', 'USD', 'ARGN'] as const) {
        await page.evaluate(key => {
          const { currency } = window.vaultAssetsFixture;
          currency.microgonsPer.USD = 2_000_000n;
          currency.setKey(currency.recordsByKey[key].key, false);
        }, currencyKey);

        if (state === 'overflow') {
          await expect.poll(() => banner.innerText()).toContain('OVERFILLED by 150 Bonds');
        } else {
          await expect.poll(() => banner.innerText()).toContain(`${capacity - bonds} Bonds in unused bond space`);
          expect(await banner.innerText()).toContain(
            state === 'underfilled' ? 'Maximize your earnings by adding bonds.' : 'remaining.',
          );
        }
      }

      if (state === 'overflow') {
        expect(await column.locator('.asset-overflow').innerText()).toContain('₳150');
        await banner.getByRole('button', { name: 'Add Securitization', exact: true }).click();
      } else {
        await banner.getByRole('button', { name: 'Buy Bonds', exact: true }).click();
      }
    }
    const commands = await page.evaluate(() => window.vaultAssetsFixture.commands);
    expect(commands).toContain('buy-bonds');
    expect(commands).toContain('argon-capital');
  });

  it('uses the Liquid creation minimum and 90% threshold consistently in the Bitcoin column and tab', async () => {
    await page.evaluate(() => {
      const { myVault, currency } = window.vaultAssetsFixture;
      myVault.data.bitcoinLiquidSecuredValueMicrogons = undefined;
      currency.priceIndex.argonUsdTargetPrice = currency.priceIndex.argonUsdTargetPrice!.times(0).plus(1);
    });
    const dashboard = page.getByTestId('VaultingDashboard');
    const column = dashboard.getByRole('button', { name: 'View Bitcoin Liquids', exact: true, includeHidden: true });
    const alert = dashboard.getByRole('button', {
      name: 'Bitcoin Liquids below target',
      exact: true,
      includeHidden: true,
    });
    await column.click();
    const overlay = page.getByTestId('VaultingAssetsOverlay');
    const banner = overlay.getByRole('status', { name: 'Bitcoin Liquids capacity', exact: true });
    expect(await banner.count()).toBe(0);
    expect(await overlay.innerText()).toContain('Secured Liquid value unavailable');
    expect(await overlay.getByRole('heading', { name: 'Bitcoin Liquids', exact: true }).count()).toBe(0);

    // Recorded secured value stays fixed as current pricing changes the minimum
    // new Liquid amount. Both mounted views consume the same published inputs.
    for (const { capacity, value, price, state } of [
      { capacity: 2_000, value: 1_799, price: 100_000, state: 'underfilled' },
      { capacity: 2_000, value: 1_800, price: 100_000, state: 'available' },
      { capacity: 2_000, value: 1_850, price: 100_000, state: 'available' },
      { capacity: 2_000, value: 1_900, price: 100_000, state: 'available' },
      { capacity: 2_000, value: 1_901, price: 100_000, state: 'full' },
      { capacity: 500, value: 399, price: 100_000, state: 'underfilled' },
      { capacity: 500, value: 400, price: 100_000, state: 'available' },
      { capacity: 500, value: 401, price: 100_000, state: 'full' },
      { capacity: 2_000, value: 1_799, price: 250_000, state: 'full' },
      { capacity: 2_000, value: 1_799, price: 0, state: 'unavailable' },
      { capacity: 2_000, value: 1_799, price: 100_000, state: 'underfilled' },
      { capacity: 2_000, value: 2_000, price: 100_000, state: 'full' },
      { capacity: 2_000, value: 2_150, price: 0, state: 'overflow' },
      { capacity: 0, value: 150, price: 100_000, state: 'overflow' },
      { capacity: 0, value: 0, price: 0, state: 'full' },
    ]) {
      await page.evaluate(
        ({ capacity, value, price }) => {
          const { myVault, currency } = window.vaultAssetsFixture;
          myVault.createdVault!.securitization = BigInt(capacity) * 1_000_000n;
          myVault.data.bitcoinLiquidSecuredValueMicrogons = BigInt(value) * 1_000_000n;
          currency.priceIndex.btcUsdPrice = currency.priceIndex.btcUsdPrice!.times(0).plus(price);
        },
        { capacity, value, price },
      );
      await expect
        .poll(() => alert.count(), { message: `${capacity} capacity, ${value} secured value, ${price} BTC price` })
        .toBe(state === 'underfilled' ? 1 : 0);
      await expect.poll(() => column.locator('.asset-overflow').count()).toBe(state === 'overflow' ? 1 : 0);
      await expect.poll(() => banner.count()).toBe(['full', 'unavailable'].includes(state) ? 0 : 1);
      expect(await column.innerText()).toContain(value.toLocaleString('en-US'));
      if (state === 'full' || state === 'unavailable') continue;

      expect(await banner.locator('svg').count()).toBe(state === 'available' ? 0 : 1);
      if (state === 'overflow') {
        expect(await banner.innerText()).toContain('OVERFILLED by ₳150');
        expect(await column.locator('.asset-overflow').innerText()).toContain('₳150');
        await banner.getByRole('button', { name: 'Add Securitization', exact: true }).click();
      } else {
        expect(await banner.innerText()).toContain(`₳${capacity - value} in unused Liquid space`);
        expect(await banner.innerText()).toContain(
          state === 'underfilled' ? 'Maximize your earnings by creating Bitcoin Liquids.' : 'remaining.',
        );
        expect(await banner.getByRole('button', { name: 'Create Bitcoin Liquid', exact: true }).count()).toBe(1);
      }
    }
    expect(await page.evaluate(() => window.vaultAssetsFixture.commands)).toContain('argon-capital');
  });

  it('positions matching asset icons around the fill and shows the uncapped excess', async () => {
    await page.evaluate(async () => {
      // Store boundaries supply recorded holdings; the real selectors and chart render them.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault, bonds } = window.vaultAssetsFixture;
      myVault.createdVault!.securitization = 1_000_000_000n;
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        targetMicrogons: 1_000_000_000n,
        requiredMicrogons: 1_000_000_000n,
        contributedMicrogons: 1_000_000_000n,
      };
      myVault.data.argonotCommitment = { heldMicronots: 0n, committedMicronots: 0n, encumberedMicronots: 0n };
      const lot = bonds.data.vaultsById[7].bondLots[0];
      bonds.data.vaultsById[7].bondLots = [new BondLot(lot.id, { ...lot, bonds: 500 })];
      myVault.data.bitcoinLiquidSecuredValueMicrogons = 1_020_000_000n;
    });
    const dashboard = page.getByTestId('VaultingDashboard');
    const charts = dashboard.locator('.stabilization-asset');
    await expect.poll(() => charts.locator('.asset-icon svg').count()).toBe(4);
    expect(await charts.locator('.asset-value').allTextContents()).toEqual([
      expect.stringContaining('₳1,000'),
      expect.stringContaining('₳0.00'),
      expect.stringContaining('₳500.00'),
      expect.stringContaining('₳1,020'),
    ]);
    const metrics = await charts.evaluateAll(elements =>
      elements.map(element => {
        const fill = element.querySelector('.asset-fill')!.getBoundingClientRect();
        const content = element.querySelector('.asset-content')!;
        const group = content.getBoundingClientRect();
        const value = element.querySelector('.asset-value')!.getBoundingClientRect();
        const icon = element.querySelector('.asset-icon svg')!;
        const bounds = icon.getBoundingClientRect();
        return {
          width: bounds.width,
          height: bounds.height,
          color: getComputedStyle(icon).color,
          gap: bounds.top - value.bottom,
          opacity: getComputedStyle(content).opacity,
          top: group.top,
          bottom: group.bottom,
          center: (group.top + group.bottom) / 2,
          fillTop: fill.top,
          fillBottom: fill.bottom,
          fillHeight: fill.height,
          chartHeight: element.getBoundingClientRect().height,
        };
      }),
    );
    for (const metric of metrics) {
      expect(metric.width).toBe(40);
      expect(metric.height).toBe(40);
      expect(metric.color).toBe(metrics[0].color);
      expect(metric.gap).toBe(5);
      expect(metric.fillHeight).toBeLessThanOrEqual(metric.chartHeight);
    }
    expect(metrics.map(metric => metric.opacity)).toEqual(['1', '0.5', '1', '1']);
    expect(metrics[1].bottom).toBeLessThan(metrics[1].fillTop);
    for (const index of [0, 2, 3]) {
      expect(metrics[index].top).toBeGreaterThan(metrics[index].fillTop);
      expect(metrics[index].bottom).toBeLessThan(metrics[index].fillBottom);
      expect(metrics[index].center).toBeCloseTo(metrics[index].fillTop + metrics[index].fillHeight * 0.45, 0);
    }
    expect(await charts.nth(0).locator('.asset-overflow').count()).toBe(0);
    expect(await charts.nth(3).locator('.asset-overflow').innerText()).toContain('₳20.00');
    expect(await charts.nth(3).locator('.asset-overflow').innerText()).not.toMatch(/[+%]/);
    expect(await charts.nth(3).locator('.asset-overflow svg').count()).toBe(1);
    expect(await charts.nth(3).locator('.asset-overflow svg path').count()).toBe(2);
    await charts.nth(3).locator('.asset-overflow').hover();
    expect(
      await charts
        .nth(3)
        .locator('.asset-overflow')
        .evaluate(element => getComputedStyle(element).boxShadow),
    ).not.toBe('none');
    expect(await charts.nth(3).evaluate(element => getComputedStyle(element).boxShadow)).toBe('none');

    for (const height of [1047, 900, 700]) {
      await page.setViewportSize({ width: 1100, height });
      const headerInsets = await dashboard
        .locator('header')
        .evaluateAll(headers =>
          headers
            .slice(0, 2)
            .map(
              header =>
                header.querySelector('span')!.getBoundingClientRect().top -
                header.parentElement!.getBoundingClientRect().top,
            ),
        );
      expect(headerInsets[1]).toBe(headerInsets[0]);
    }
    // Match the dashboard space at the native 1100x700 minimum, including the app frame.
    await dashboard.evaluate(element => {
      element.parentElement!.style.cssText = 'width:772px;height:628px';
    });
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { bonds } = window.vaultAssetsFixture;
      const lot = bonds.data.vaultsById[7].bondLots[0];
      bonds.data.vaultsById[7].bondLots = [new BondLot(lot.id, { ...lot, bonds: 430 })];
    });
    const bondColumn = charts.nth(2);
    const bondFill = (await bondColumn.locator('.asset-fill').boundingBox())!;
    const bondContent = (await bondColumn.locator('.asset-content').boundingBox())!;
    const bondAlert = (await dashboard
      .getByRole('button', { name: 'Argon Bonds below target', exact: true })
      .boundingBox())!;
    expect(bondContent.y).toBeGreaterThan(bondAlert.y + bondAlert.height);
    expect(bondContent.y + bondContent.height).toBeLessThan(bondFill.y);
    expect(bondContent.y).toBeGreaterThan((await bondColumn.boundingBox())!.y);
    const bitcoinColumn = charts.nth(3);
    const borderBeforeHover = await bitcoinColumn.evaluate(
      element => getComputedStyle(element, '::after').borderLeftColor,
    );
    await bitcoinColumn.hover();
    expect(await bitcoinColumn.evaluate(element => getComputedStyle(element, '::after').borderLeftColor)).not.toBe(
      borderBeforeHover,
    );

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault, bonds, currency } = window.vaultAssetsFixture;
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        contributedMicrogons: 1_020_000_000n,
      };
      currency.microgonsPer.ARGNOT = 2_000_000n;
      myVault.data.argonotCommitment = {
        heldMicronots: 1_020_000_000n,
        committedMicronots: 0n,
        encumberedMicronots: 0n,
      };
      const lot = bonds.data.vaultsById[7].bondLots[0];
      bonds.data.vaultsById[7].bondLots = [new BondLot(lot.id, { ...lot, bonds: 1_020 })];
    });
    await expect
      .poll(() => charts.locator('.asset-overflow').allTextContents())
      .toEqual([
        expect.stringContaining('₳20.00'),
        expect.stringContaining('₳40.00'),
        expect.stringContaining('₳20.00'),
        expect.stringContaining('₳20.00'),
      ]);
    expect((await charts.locator('.asset-overflow').allTextContents()).join('')).not.toMatch(/[+%]/);
    // A short positive fill places the complete group above it, without dimming.
    await page.evaluate(() => {
      window.vaultAssetsFixture.myVault.data.bitcoinLiquidSecuredValueMicrogons = 10_000_000n;
    });
    await expect.poll(() => charts.nth(3).locator('.asset-value').innerText()).toContain('₳10.00');
    const shortFill = (await charts.nth(3).locator('.asset-fill').boundingBox())!;
    const above = (await charts.nth(3).locator('.asset-content').boundingBox())!;
    expect(above.y + above.height).toBeLessThan(shortFill.y);
    expect(
      await charts
        .nth(3)
        .locator('.asset-content')
        .evaluate(element => getComputedStyle(element).opacity),
    ).toBe('1');
    expect(await charts.nth(3).locator('.asset-overflow').count()).toBe(0);

    await page.evaluate(() => {
      const { myVault } = window.vaultAssetsFixture;
      myVault.data.bitcoinLiquidSecuredValueMicrogons = undefined;
      myVault.data.upstreamContribution = { ...myVault.data.upstreamContribution!, targetMicrogons: 0n };
    });
    await expect.poll(() => charts.nth(3).locator('.asset-value').innerText()).toBe('—');
    expect(
      await charts
        .nth(3)
        .locator('.asset-content')
        .evaluate(element => getComputedStyle(element).opacity),
    ).toBe('1');
    expect(await charts.nth(0).locator('.asset-overflow').count()).toBe(0);
  });

  it('opens every dashboard entry in the shared workspace without starting a transaction', async () => {
    const dashboard = page.getByTestId('VaultingDashboard');
    const workspace = page.getByTestId('VaultingAssetsOverlay');
    for (const [entry, tab] of [
      ['View vault assets', 'All Assets'],
      ['View Upstream', 'Upstream'],
      ['View Argonots', 'Argonots'],
      ['View Argon Bonds', 'Argon Bonds'],
      ['View Bitcoin Liquids', 'Bitcoin Liquids'],
    ]) {
      await dashboard.getByRole('button', { name: entry, exact: true }).click();
      expect(await workspace.getByRole('tab', { name: tab, exact: true }).getAttribute('aria-selected')).toBe('true');
      expect(await page.getByRole('dialog', { name: 'Stabilization Assets', exact: true }).count()).toBe(1);
      if (tab === 'All Assets') {
        const pendingLot = workspace.getByRole('row', { name: /Lot #73/ });
        expect(await pendingLot.innerText()).toContain('Activates next financial day');
        await page.evaluate(() => {
          const state = window.vaultAssetsFixture.bonds.data.vaultsById[7];
          const lot = state.bondLots.find(lot => lot.id === 73)!;
          state.currentFrame.bondLots.push({ lot, eligibleMicrogons: lot.activeBondMicrogons });
        });
        await expect.poll(() => pendingLot.locator('td').nth(2).innerText()).toBe('Active');
      }
      await page.keyboard.press('Escape');
      await workspace.waitFor({ state: 'detached' });
    }
    expect(await page.evaluate(() => window.vaultAssetsFixture.commands)).toEqual([]);
    await dashboard.getByRole('button', { name: 'View Argonots', exact: true }).click();
    expect(await workspace.innerText()).toContain('Unused Argonot Space');
    expect(await workspace.getByTestId('TreemapChart').count()).toBe(1);
    await workspace.getByRole('tab', { name: 'Argonots', exact: true }).focus();
    await page.keyboard.press('ArrowLeft');
    expect(await workspace.getByRole('tab', { name: 'Upstream', exact: true }).getAttribute('aria-selected')).toBe(
      'true',
    );
    await page.keyboard.press('Home');
    expect(await workspace.getByRole('table', { name: 'Vault assets' }).isVisible()).toBe(true);
  });

  it('keeps asset table headers visible below the tabs while scrolling and resizing', async () => {
    await page.evaluate(async () => {
      // Extend the synthetic chain snapshots so every asset table needs scrolling.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault, bonds } = window.vaultAssetsFixture;
      const state = bonds.data.vaultsById[7];
      const lock = myVault.data.externalLocks[2_101];
      state.bondLots = [
        ...state.bondLots,
        ...Array.from({ length: 12 }, (_, index) => {
          const lot = { ...state.bondLots[0], id: 100 + index };
          return new BondLot(lot.id, lot);
        }),
      ];
      myVault.data.externalLocks = {
        ...myVault.data.externalLocks,
        ...Object.fromEntries(
          Array.from({ length: 12 }, (_, index) => {
            const lockId = 3_000 + index;
            return [lockId, { ...lock, lockId, lockDetails: { ...lock.lockDetails, lockId } }];
          }),
        ),
      };
    });
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.getByRole('button', { name: 'View vault assets', exact: true }).click();
    const overlay = page.getByTestId('VaultingAssetsOverlay');
    const tabs = overlay.getByRole('tablist');
    const scrollArea = overlay.locator('.overflow-y-auto');
    const singleRowHeight = (await tabs.boundingBox())!.height;

    // Resize the mounted, scrolled overlay; the narrower view wraps its tabs.
    for (const width of [1100, 640]) {
      await page.setViewportSize({ width, height: 700 });
      if (width === 640) {
        await expect.poll(async () => (await tabs.boundingBox())!.height).toBeGreaterThan(singleRowHeight);
      }
      for (const [tab, label] of [
        ['All Assets', 'Vault assets'],
        ['Argon Bonds', 'Argon Bonds assets'],
        ['Bitcoin Liquids', 'Bitcoin Liquids assets'],
      ]) {
        await tabs.getByRole('tab', { name: tab, exact: true }).click();
        const table = overlay.getByRole('table', { name: label, exact: true });
        await scrollArea.evaluate(element => (element.scrollTop = element.scrollHeight));
        expect(await scrollArea.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
        await expect
          .poll(async () => {
            const tabBounds = (await tabs.boundingBox())!;
            const headerBounds = (await table.locator('thead').boundingBox())!;
            return Math.abs(headerBounds.y - tabBounds.y - tabBounds.height);
          })
          .toBeLessThan(1);
        const headerBounds = (await table.locator('thead').boundingBox())!;
        const firstRowBounds = (await table.locator('tbody tr').first().boundingBox())!;
        expect(firstRowBounds.y + firstRowBounds.height).toBeLessThan(headerBounds.y);
        expect(
          await table.getByRole('columnheader').evaluateAll(headers =>
            headers.every(header => {
              const bounds = header.getBoundingClientRect();
              return header.contains(
                document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2),
              );
            }),
          ),
        ).toBe(true);
      }
    }
  });

  it('shows current flexible displacement across the asset tables and retains pending statuses', async () => {
    await page.evaluate(async () => {
      // Supply current domain snapshots, with different frozen terms to catch stale displacement.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault, bonds, bitcoinLocks } = window.vaultAssetsFixture;
      const state = bonds.data.vaultsById[7];
      state.bondLots = state.bondLots.map(lot => new BondLot(lot.id, { ...lot, isFlexible: lot.id !== 72 }));
      state.regularBonds = 310;
      state.flexibleBonds = 730;
      state.displacedFlexibleBonds = 146;
      state.lockedFrameTerms = { flexibleBonds: 0, displacedFlexibleBonds: 0 };
      Object.assign(myVault.createdVault!, {
        securitization: 1_850_000_000n,
        securitizationLocked: 2_400_000_000n,
        securitizationPendingActivation: 0n,
        flexibleSecuritizationLocked: 1_100_000_000n,
      });
      for (const lock of bitcoinLocks.getAllLocks()) {
        if (lock.lockId === 2001 || lock.lockId === 2003) lock.isFlexible = true;
      }
    });
    await page.getByRole('button', { name: 'View vault assets', exact: true }).click();
    const overlay = page.getByTestId('VaultingAssetsOverlay');
    const table = overlay.getByRole('table', { name: 'Vault assets', exact: true });
    const bondStatus = table
      .getByRole('row', { name: /Lot #71/ })
      .locator('td')
      .nth(2);
    const bitcoinStatus = table
      .getByRole('row', { name: /Lock #2001/ })
      .locator('td')
      .nth(2);
    await expect.poll(() => bondStatus.innerText()).toBe('Flexible (20% displaced)');
    expect(await bitcoinStatus.innerText()).toBe('Flexible (50% displaced)');
    expect(
      await table
        .getByRole('row', { name: /Lot #72/ })
        .locator('td')
        .nth(2)
        .innerText(),
    ).toBe('Active');
    expect(
      await table
        .getByRole('row', { name: /Lot #73/ })
        .locator('td')
        .nth(2)
        .innerText(),
    ).toBe('Activates next financial day');

    await page.evaluate(() => {
      const { myVault, bonds } = window.vaultAssetsFixture;
      bonds.data.vaultsById[7].displacedFlexibleBonds = 0;
      myVault.createdVault!.securitization = 2_400_000_000n;
    });
    await expect.poll(() => bondStatus.innerText()).toBe('Flexible (0% displaced)');
    expect(await bitcoinStatus.innerText()).toBe('Flexible (0% displaced)');

    await page.evaluate(() => {
      const { myVault, bonds } = window.vaultAssetsFixture;
      bonds.data.vaultsById[7].isLoaded = false;
      myVault.createdVault!.flexibleSecuritizationLocked = 0n;
    });
    await expect.poll(() => bondStatus.innerText()).toBe('Flexible (displacement unavailable)');
    expect(await bitcoinStatus.innerText()).toBe('Flexible (displacement unavailable)');

    await page.evaluate(() => {
      const { myVault, bonds } = window.vaultAssetsFixture;
      Object.assign(bonds.data.vaultsById[7], { isLoaded: true, displacedFlexibleBonds: 146 });
      myVault.createdVault!.securitization = 1_850_000_000n;
      myVault.createdVault!.flexibleSecuritizationLocked = 1_100_000_000n;
    });
    await overlay.getByRole('tab', { name: 'Argon Bonds', exact: true }).click();
    const bondsTable = overlay.getByRole('table', { name: 'Argon Bonds assets', exact: true });
    expect(
      await bondsTable
        .getByRole('row', { name: /Lot #71/ })
        .locator('td')
        .nth(2)
        .innerText(),
    ).toBe('Flexible (20% displaced)');
    expect(
      await bondsTable
        .getByRole('row', { name: /Lot #73/ })
        .locator('td')
        .nth(2)
        .innerText(),
    ).toBe('Activates next financial day');
    await overlay.getByRole('tab', { name: 'Bitcoin Liquids', exact: true }).click();
    const bitcoinTable = overlay.getByRole('table', { name: 'Bitcoin Liquids assets', exact: true });
    expect(
      await bitcoinTable
        .getByRole('row', { name: /Lock #2001/ })
        .locator('td')
        .nth(2)
        .innerText(),
    ).toBe('Flexible (50% displaced)');
    expect(
      await bitcoinTable
        .getByRole('row', { name: /Lock #2003/ })
        .locator('td')
        .nth(2)
        .innerText(),
    ).toBe('Awaiting funding');
    expect(
      await bitcoinTable
        .getByRole('row', { name: /Lock #2004/ })
        .locator('td')
        .nth(2)
        .innerText(),
    ).toBe('Details loading');
  });

  it('opens Bitcoin from its dashboard column and opens local and external liquid details', async () => {
    await page.getByRole('button', { name: 'View Bitcoin Liquids', exact: true }).click();
    const overlay = page.getByTestId('VaultingAssetsOverlay');
    expect(await overlay.getByRole('tab', { name: 'Bitcoin Liquids', exact: true }).getAttribute('aria-selected')).toBe(
      'true',
    );
    const table = overlay.getByRole('table', { name: 'Bitcoin Liquids assets' });
    expect(await table.locator('tbody tr').count()).toBe(6);
    expect(await table.getByRole('row', { name: /Bitcoin Lock/ }).count()).toBe(2);
    const mapBounds = (await overlay.getByTestId('TreemapChart').boundingBox())!;
    const tableBounds = (await table.boundingBox())!;
    expect(mapBounds.y + mapBounds.height).toBeLessThanOrEqual(tableBounds.y);

    await overlay.locator('[data-treemap-key="synthetic-vault-lock-1"]').click();
    const detail = page.getByTestId('BitcoinLockDetailOverlay');
    await expect.poll(() => detail.innerText()).toContain('0.131 BTC');
    expect(await detail.getByTestId('LockDetail.unlock()').isVisible()).toBe(true);
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'detached' });
    expect(await overlay.isVisible()).toBe(true);
    await overlay.locator('[data-treemap-key="chain:2101"]').click();
    await expect.poll(() => detail.innerText()).toContain('0.037 BTC');
    expect(await detail.getByTestId('LockDetail.unlock()').count()).toBe(0);
    await page.evaluate(() => {
      const myVault = window.vaultAssetsFixture.myVault;
      myVault.data.externalLocks = Object.fromEntries(
        Object.entries(myVault.data.externalLocks).filter(([id]) => id !== '2101'),
      );
    });
    await expect.poll(() => detail.innerText()).toContain('This bitcoin has been unlocked and returned to the owner.');
    expect(await detail.innerText()).toContain('0.037 BTC');
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'detached' });
    await table.locator('[data-asset-id="synthetic-vault-lock-1"]').getByRole('button').first().click();
    await expect.poll(() => detail.innerText()).toContain('0.131 BTC');
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'detached' });
    await page.evaluate(() => {
      window.vaultAssetsFixture.myVault.data.externalLocks = {};
    });
    await expect.poll(() => table.locator('tbody tr').count()).toBe(4);
    expect(await overlay.getByTestId('TreemapChart').isVisible()).toBe(true);
  });

  it('opens the same active and pending bond details from the treemap and individual asset table', async () => {
    await page.getByRole('button', { name: 'View Argon Bonds', exact: true }).click();
    const overlay = page.getByTestId('VaultingAssetsOverlay');
    const table = overlay.getByRole('table', { name: 'Argon Bonds assets' });
    expect(await table.locator('tbody tr').count()).toBe(3);
    const mapBounds = (await overlay.getByTestId('TreemapChart').boundingBox())!;
    const tableBounds = (await table.boundingBox())!;
    expect(mapBounds.y + mapBounds.height).toBeLessThanOrEqual(tableBounds.y);
    expect(await table.getByRole('row', { name: /Lot #73/ }).innerText()).toContain('Activates next financial day');

    const pending = overlay.locator('[data-treemap-key="lot:73"]');
    expect(await pending.getAttribute('class')).toContain('treemap__tile--pending');
    await overlay.locator('[data-treemap-key="lot:72"]').click();
    const detail = page.getByTestId('BondDetailOverlay');
    await expect.poll(() => detail.innerText()).toContain('310 Bonds');
    expect(await detail.getByTestId('Bond.details.distributions').innerText()).toContain('18');
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'detached' });
    expect(await overlay.isVisible()).toBe(true);
    await pending.click();
    await expect.poll(() => detail.innerText()).toContain('170 Bonds');
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'detached' });
    await page.evaluate(() => {
      const { bonds } = window.vaultAssetsFixture;
      const lot = bonds.data.bondLots.find(lot => lot.id === 71)!;
      bonds.data.dailyEarnings = [560_000n, 0n, undefined, 112_000n].map((earningsMicrogons, index) => ({
        accountId: lot.owner,
        programType: lot.programType,
        bondLotId: lot.id,
        frameId: bonds.data.currentFrameId - 4 + index,
        bonds: lot.bonds,
        isFlexible: true,
        displacedMicrogons: 56_000_000n,
        earningsMicrogons,
        earningsDestination: 'Owner',
        payoutBlockNumber: 20_000 + index,
        payoutBlockHash: `0x${String(index + 1).repeat(64)}`,
      }));
    });
    await overlay.locator('[data-treemap-key="lot:71"]').click();
    await expect.poll(() => detail.innerText()).toContain('560 Bonds');
    expect(await detail.innerText()).toContain('YOURS');
    expect((await detail.getByRole('columnheader').allTextContents()).map(text => text.trim())).toEqual([
      'Date',
      'Displaced',
      'Daily Earnings',
      'APY',
      'Lifetime',
    ]);
    // Each payout is one financial day on the full 560-argon cost basis,
    // including the 56 displaced bonds. The global return metric remains RTD.
    expect(
      (await detail.getByTestId('Bond.earnings-10000').locator('td').allTextContents()).map(text => text.trim()),
    ).toEqual(['8/12/2026', '56', '₳0.56', '44%', '₳0.56']);
    expect((await detail.getByTestId('Bond.earnings-10001').locator('td').nth(3).innerText()).trim()).toBe('0%');
    expect((await detail.getByTestId('Bond.earnings-10002').locator('td').nth(3).innerText()).trim()).toBe('--');
    expect((await detail.getByTestId('Bond.earnings-10003').locator('td').nth(3).innerText()).trim()).toBe('7.57%');
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'detached' });
    await table
      .getByRole('row', { name: /Lot #72/ })
      .getByRole('button')
      .first()
      .click();
    await expect.poll(() => detail.innerText()).toContain('310 Bonds');
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'detached' });
    await page.evaluate(() => {
      const { bonds } = window.vaultAssetsFixture;
      bonds.data.vaultsById[7].bondLots = bonds.data.vaultsById[7].bondLots.filter(lot => lot.id !== 73);
    });
    await expect.poll(() => table.locator('tbody tr').count()).toBe(2);
    expect(await table.innerText()).not.toContain('5SyntheticPendingBondOwner');
    expect(await overlay.getByTestId('TreemapChart').isVisible()).toBe(true);
  });

  it('maps the separate upstream targets and lists only your upstream bonds and Liquids with working details', async () => {
    await page.evaluate(async () => {
      // Published chain/account inputs feed the real breakdown, treemap, table and detail selection.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault, bonds, bitcoinLocks, config } = window.vaultAssetsFixture;
      const vaultId = 4;
      const owner = myVault.walletKeys.vaultingAddress;
      config.upstreamOperator = { vaultId, name: 'Example Upstream' };
      myVault.data.upstreamContribution = {
        vaultId,
        targetMicrogons: 10_000_000_000n,
        requiredMicrogons: 10_000_000_000n,
        contributedMicrogons: 4_000_000_000n,
        bondTargetMicrogons: 5_000_000_000n,
        bitcoinTargetMicrogons: 5_000_000_000n,
        bondMicrogons: 1_000_000_000n,
        bitcoinMicrogons: 3_000_000_000n,
      };
      const { id: originalLotId, ...lot } = bonds.data.bondLots[0];
      if (lot.program.type !== 'Vault') throw new Error('Expected the synthetic vault bond');
      const program = { type: 'Vault' as const, value: { ...lot.program.value, vaultId } };
      bonds.data.bondLots = [
        ...bonds.data.bondLots,
        new BondLot(originalLotId + 10, { ...lot, program, bonds: 1_000, owner }, owner),
        new BondLot(originalLotId + 11, { ...lot, program, bonds: 900, owner: '5SyntheticOtherMember' }, owner),
        new BondLot(
          originalLotId + 12,
          { ...lot, program, bonds: 700, releaseReason: { type: 'UserLiquidation' } },
          owner,
        ),
      ];
      const locks = bitcoinLocks.getAllLocks();
      const upstreamLock = {
        ...locks[0],
        uuid: 'synthetic-upstream-liquid',
        lockId: 81,
        vaultId,
        ownerAccount: owner,
        fundedSatoshis: 25_000_000n,
        fissionedSatoshis: 25_000_000n,
      };
      const upstreamLocks = [
        ...locks,
        upstreamLock,
        { ...upstreamLock, uuid: 'synthetic-upstream-plain-lock', lockId: 82, fissionedSatoshis: 0n },
        { ...upstreamLock, uuid: 'synthetic-upstream-foreign-lock', lockId: 83, ownerAccount: '5SyntheticOtherMember' },
      ];
      bitcoinLocks.data.readiness = 'error';
      bitcoinLocks.getAllLocks = () => (bitcoinLocks.data.readiness === 'error' ? locks : upstreamLocks);
    });
    await page.getByRole('button', { name: 'View Upstream', exact: true }).click();
    const overlay = page.getByTestId('VaultingAssetsOverlay');
    const map = overlay.getByTestId('TreemapChart');
    const tiles = map.locator('[data-treemap-kind="item"]');
    await expect.poll(() => tiles.count()).toBe(4);
    for (const [key, value] of [
      ['bonds-filled', '1,000 bonds'],
      ['bonds-unfilled', '4,000 bonds'],
      ['liquids-filled', '₳3,000'],
      ['liquids-unfilled', '₳2,000'],
    ]) {
      expect(await map.locator(`[data-treemap-key="${key}"]`).innerText()).toContain(value);
    }
    const areas = await tiles.evaluateAll(elements => {
      const result: Record<string, number> = {};
      for (const element of elements) {
        const bounds = element.getBoundingClientRect();
        result[element.getAttribute('data-treemap-key')!] = bounds.width * bounds.height;
      }
      return result;
    });
    const totalArea = Object.values(areas).reduce((sum, area) => sum + area, 0);
    for (const [key, fraction] of Object.entries({
      'bonds-filled': 0.1,
      'bonds-unfilled': 0.4,
      'liquids-filled': 0.3,
      'liquids-unfilled': 0.2,
    })) {
      expect(Math.abs(areas[key] / totalArea - fraction)).toBeLessThan(0.02);
    }
    const table = overlay.getByRole('table', { name: 'Upstream vault assets', exact: true });
    expect(await table.locator('tbody tr').count()).toBe(1);
    expect(await table.innerText()).toContain('1,000 bonds');
    expect(await overlay.getByRole('status').count()).toBe(1);
    expect(await overlay.getByRole('status').innerText()).toBe('Upstream Liquid records are unavailable.');
    expect(await tiles.count()).toBe(4);
    await page.evaluate(() => {
      window.vaultAssetsFixture.bitcoinLocks.data.readiness = 'ready';
    });
    await expect.poll(() => table.locator('tbody tr').count()).toBe(2);
    expect(await overlay.getByRole('status').count()).toBe(0);
    expect(await table.locator('tbody tr').count()).toBe(2);
    expect(await table.locator('tbody tr').first().innerText()).toMatch(/Lot #81.*Active.*1,000 bonds/s);
    expect(await table.locator('tbody tr').last().innerText()).toMatch(/Lock #81.*Liquid.*0\.25 BTC/s);
    expect(await table.innerText()).not.toMatch(/#71|#82|#83|Argonots/);

    await table.getByRole('button', { name: 'Argon Bonds (Lot #81)' }).click();
    const bondDetail = page.getByTestId('BondDetailOverlay');
    await bondDetail.waitFor();
    expect(await bondDetail.innerText()).toContain('1,000 Bonds');
    await page.keyboard.press('Escape');
    await bondDetail.waitFor({ state: 'detached' });
    await table.getByRole('button', { name: 'Bitcoin Liquid (Lock #81)' }).click();
    const liquidDetail = page.getByTestId('BitcoinLockDetailOverlay');
    await liquidDetail.waitFor();
    expect(await liquidDetail.innerText()).toContain('0.25');
    await page.keyboard.press('Escape');
    await liquidDetail.waitFor({ state: 'detached' });

    // New finalized holdings update the mounted map; a different market quote cannot change credited contributions.
    await page.evaluate(() => {
      const { myVault, currency } = window.vaultAssetsFixture;
      currency.microgonsPer.BTC = 1n;
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        bondMicrogons: 5_000_000_000n,
        bitcoinMicrogons: 5_000_000_000n,
        contributedMicrogons: 10_000_000_000n,
      };
    });
    await expect.poll(() => tiles.count()).toBe(2);
    expect(await map.locator('[data-treemap-key="bonds-filled"]').innerText()).toContain('5,000 bonds');
    expect(await map.locator('[data-treemap-key="liquids-filled"]').innerText()).toContain('₳5,000');
    expect(await table.locator('tbody tr').count()).toBe(2);

    // A mounted table leaves loading when its domain inputs finish, without replacing the valid contribution map.
    await page.evaluate(() => {
      const { bonds, bitcoinLocks, myVault } = window.vaultAssetsFixture;
      bonds.data.isLoaded = false;
      bonds.data.bondLots = [];
      bitcoinLocks.getAllLocks = () => [];
      bitcoinLocks.data.readiness = 'loading';
      myVault.data.upstreamContribution = { ...myVault.data.upstreamContribution! };
    });
    await expect.poll(() => table.innerText()).toContain('Loading upstream asset records…');
    expect(await tiles.count()).toBe(2);
    await page.evaluate(() => {
      const { bonds, bitcoinLocks } = window.vaultAssetsFixture;
      bonds.data.isLoaded = true;
      bitcoinLocks.data.readiness = 'ready';
    });
    await expect.poll(() => table.innerText()).toContain('No assets attached to this vault.');
    expect(await overlay.getByRole('button', { name: 'Buy Argon Bonds', exact: true }).isVisible()).toBe(true);
    expect(await overlay.getByRole('button', { name: 'Create Bitcoin Liquid', exact: true }).isVisible()).toBe(true);

    await page.evaluate(() => {
      const { myVault, config } = window.vaultAssetsFixture;
      config.upstreamOperator = undefined;
      myVault.data.upstreamContribution = {
        ...myVault.data.upstreamContribution!,
        vaultId: undefined,
        requiredMicrogons: 0n,
        bondMicrogons: 0n,
        bitcoinMicrogons: 0n,
        contributedMicrogons: 0n,
      };
    });
    await expect.poll(() => table.innerText()).toContain('No assets attached to this vault.');
    expect(await tiles.count()).toBe(2);
    expect(await map.innerText()).toContain('5,000 bonds');
    expect(await map.innerText()).toContain('₳5,000');
    expect(await overlay.getByRole('button', { name: 'Buy Argon Bonds', exact: true }).count()).toBe(0);
    expect(await overlay.getByRole('button', { name: 'Create Bitcoin Liquid', exact: true }).count()).toBe(0);
    await page.evaluate(() => {
      window.vaultAssetsFixture.myVault.data.upstreamContribution = undefined;
    });
    await expect.poll(() => overlay.getByTestId('TreemapChart').count()).toBe(0);
    expect(await overlay.innerText()).toContain('Upstream contribution is unavailable.');
  });

  it('keeps the map and table visible when the vault has no assets or capacity', async () => {
    await page.evaluate(() => {
      const { myVault, bitcoinLocks, bonds } = window.vaultAssetsFixture;
      bitcoinLocks.getAllLocks = () => [];
      myVault.data.externalLocks = {};
      myVault.createdVault!.securitization = 0n;
      bonds.data.vaultsById[7].bondLots = [];
    });
    await page.getByRole('button', { name: 'View Bitcoin Liquids', exact: true }).click();
    const bitcoin = page.getByTestId('VaultingAssetsOverlay');
    expect(await bitcoin.getByTestId('TreemapChart').isVisible()).toBe(true);
    expect(await bitcoin.getByRole('table').innerText()).toContain('No assets attached to this vault.');
    await page.keyboard.press('Escape');
    await bitcoin.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'View Argon Bonds', exact: true }).click();
    const bonds = page.getByTestId('VaultingAssetsOverlay');
    expect(await bonds.innerText()).toContain('No Bonds Available');
    expect(await bonds.getByRole('table').innerText()).toContain('No assets attached to this vault.');
  });
  it('opens the real bond purchase form in the vault selected by the workspace', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const Vue = await browserImport<typeof import('vue')>(
        performance
          .getEntriesByType('resource')
          .map(item => item.name)
          .find(name => /\/vue\.js(?:\?|$)/.test(name))!,
      );
      const { setupBondPurchaseScenario } = await browserImport<
        typeof import('../../.storybook/scenarios/setupPurchaseOverlayScenario.ts')
      >('/.storybook/scenarios/setupPurchaseOverlayScenario.ts');
      setupBondPurchaseScenario('ownerFlexibleSelection');
      const { useCertificationController } = await browserImport<typeof import('../stores/certificationController.ts')>(
        '/src-vue/stores/certificationController.ts',
      );
      useCertificationController().chainProgress.hasUpstreamAccount = true;
      const { useVaultingAssetBreakdown } = await browserImport<typeof import('../stores/vaultingAssetBreakdown.ts')>(
        '/src-vue/stores/vaultingAssetBreakdown.ts',
      );
      (useVaultingAssetBreakdown as Mock<typeof useVaultingAssetBreakdown>).mockRestore();
      useVaultingAssetBreakdown().$dispose();
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(
        '/src-vue/stores/argonBonds.ts',
      );
      // Complete the store boundary with the same published empty frame shape used by the dashboard.
      Object.assign(getArgonBonds().data.vaultsById[12], {
        isLoaded: true,
        bondLots: [],
        currentFrame: { bondLots: [] },
      });
      const { default: Workspace } = await browserImport<typeof import('../overlays/VaultingAssetsOverlay.vue')>(
        '/src-vue/overlays/VaultingAssetsOverlay.vue',
      );
      const { default: Purchase } = await browserImport<typeof import('../overlays/BondPurchaseOverlay.vue')>(
        '/src-vue/overlays/BondPurchaseOverlay.vue',
      );
      const host = document.createElement('div');
      document.body.append(host);
      Vue.createApp({
        components: { Workspace, Purchase },
        template: '<Workspace :isOpen="true" initialSection="upstream" /><Purchase />',
      }).mount(host);
    });
    const workspace = page.getByTestId('VaultingAssetsOverlay');
    await workspace.getByRole('button', { name: 'Buy Argon Bonds', exact: true }).click();
    // The selection fixture has two eligible vaults. Context must bypass the picker and show the upstream destination.
    const purchaseDialog = page.getByRole('dialog').filter({ hasText: 'Choose Your Bond Amount' });
    await purchaseDialog.getByText('Atlas', { exact: true }).waitFor();
    expect(await purchaseDialog.getByRole('button', { name: 'Select Vault', exact: true }).count()).toBe(0);
    await page.keyboard.press('Escape');
    await purchaseDialog.waitFor({ state: 'detached' });
    expect(await workspace.getByRole('tab', { name: 'Upstream', exact: true }).getAttribute('aria-selected')).toBe(
      'true',
    );
    await workspace.getByRole('tab', { name: 'Argon Bonds', exact: true }).click();
    await workspace.getByRole('button', { name: 'Buy Bonds', exact: true }).click();
    await purchaseDialog.getByText('Yours', { exact: true }).waitFor();
    expect(await workspace.isVisible()).toBe(true);
  });
  it('creates Liquids from the requested vault and returns to the same workspace section', async () => {
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const Vue = await browserImport<typeof import('vue')>(
        performance
          .getEntriesByType('resource')
          .map(item => item.name)
          .find(name => /\/vue\.js(?:\?|$)/.test(name))!,
      );
      const metadata = window.vaultAssetsFixture.myVault.metadata!;
      const { getWalletKeys } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { setupBitcoinPortfolioScenario } = await browserImport<
        typeof import('../../.storybook/scenarios/setupBitcoinPortfolioScenario.ts')
      >('/.storybook/scenarios/setupBitcoinPortfolioScenario.ts');
      setupBitcoinPortfolioScenario({ feeWaiver: true });
      const { getBitcoinLocks, getBitcoinFissions, getBitcoinTransactionOperations } =
        await browserImport<typeof import('../stores/bitcoin.ts')>('/src-vue/stores/bitcoin.ts');
      const { getMyVault, getVaults } =
        await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const { BitcoinLockStatus } = await browserImport<typeof import('../interfaces/IBitcoinLockRecord.ts')>(
        '/src-vue/interfaces/IBitcoinLockRecord.ts',
      );
      const { default: BitcoinLocks } =
        await browserImport<typeof import('../lib/BitcoinLocks.ts')>('/src-vue/lib/BitcoinLocks.ts');
      const locks = getBitcoinLocks();
      const records = locks
        .getAllLocks()
        .filter(lock => lock.status === BitcoinLockStatus.LockFunded && !lock.isHistoryRecoveryPending)
        .slice(0, 2);
      Object.assign(records[0], {
        vaultId: 7,
        fundedSatoshis: 10_000_000n,
        securitizedSatoshis: 10_000_000n,
        fissionedSatoshis: 0n,
      });
      Object.assign(records[1], {
        vaultId: 12,
        fundedSatoshis: 20_000_000n,
        securitizedSatoshis: 20_000_000n,
        fissionedSatoshis: 0n,
      });
      locks.getAllLocks = () => records;
      locks.isInactiveForVaultDisplay = BitcoinLocks.prototype.isInactiveForVaultDisplay.bind(locks);
      getBitcoinFissions().data.fissionsById = {};
      getBitcoinFissions().data.activeFissionIds = new Set();
      const myVault = getMyVault();
      myVault.data.metadata = { ...metadata, id: 12 };
      myVault.data.createdVault = getVaults().vaultsById[12];
      myVault.data.bitcoinLiquidSecuredValueMicrogons = 0n;
      Object.assign(myVault, { bitcoinLocks: locks, walletKeys: getWalletKeys() });
      const operation = getBitcoinTransactionOperations().bitcoinLiquidCreate;
      const preview = operation.preview.bind(operation);
      window.liquidPreviewVaultIds = [];
      // Capture the genuine external preview request; allocation and selection stay production code.
      operation.preview = async request => {
        window.liquidPreviewVaultIds.push(request.allocations.map(allocation => allocation.lock.vaultId));
        return preview(request);
      };
      const { useVaultingAssetBreakdown } = await browserImport<typeof import('../stores/vaultingAssetBreakdown.ts')>(
        '/src-vue/stores/vaultingAssetBreakdown.ts',
      );
      (useVaultingAssetBreakdown as Mock<typeof useVaultingAssetBreakdown>).mockRestore();
      useVaultingAssetBreakdown().$dispose();
      const { default: Workspace } = await browserImport<typeof import('../overlays/VaultingAssetsOverlay.vue')>(
        '/src-vue/overlays/VaultingAssetsOverlay.vue',
      );
      const host = document.createElement('div');
      document.body.append(host);
      Vue.createApp({
        components: { Workspace },
        template: '<Workspace :isOpen="true" initialSection="upstream" />',
      }).mount(host);
    });
    const workspace = page.getByTestId('VaultingAssetsOverlay');
    await workspace.getByRole('button', { name: 'Create Bitcoin Liquid', exact: true }).click();
    const creation = page.getByRole('dialog').filter({ hasText: 'Liquid Amount' });
    await creation.waitFor();
    await expect.poll(() => page.evaluate(() => window.liquidPreviewVaultIds.at(-1))).toEqual([7]);
    expect(await creation.innerText()).toContain('Atlas Operator');
    expect(Number.parseFloat(await creation.getByTestId('input-number').locator('..').innerText())).toBe(0.1);
    await page.keyboard.press('Escape');
    await creation.waitFor({ state: 'detached' });
    expect(await workspace.getByRole('tab', { name: 'Upstream', exact: true }).getAttribute('aria-selected')).toBe(
      'true',
    );
    await workspace.getByRole('tab', { name: 'Bitcoin Liquids', exact: true }).click();
    await workspace.getByRole('button', { name: 'Create Bitcoin Liquid', exact: true }).click();
    await creation.waitFor();
    await expect.poll(() => page.evaluate(() => window.liquidPreviewVaultIds.at(-1))).toEqual([12]);
    expect(await creation.innerText()).toContain('Your Vault');
    expect(Number.parseFloat(await creation.getByTestId('input-number').locator('..').innerText())).toBe(0.2);
    await creation.getByRole('button', { name: 'Min', exact: true }).click();
    await expect
      .poll(async () => Number.parseFloat(await creation.getByTestId('input-number').locator('..').innerText()))
      .toBe(0.001);
    await page.keyboard.press('Escape');
    await creation.waitFor({ state: 'detached' });
    await workspace.getByRole('table', { name: 'Bitcoin Liquids assets' }).waitFor();
  });
});
