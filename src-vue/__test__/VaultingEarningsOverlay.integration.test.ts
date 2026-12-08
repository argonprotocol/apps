import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import type { FinancialPositionBook } from '../lib/financials/index.ts';
import type { VaultFinancials } from '../lib/financials/MyVault.ts';
import type { IArgonAccountBalance } from '../lib/WalletsForArgon.ts';
import type { useFinancials } from '../stores/financials.ts';
import type { Chart } from 'chart.js';

declare global {
  interface Window {
    vaultEarningsFixture: {
      book: FinancialPositionBook;
      source: VaultFinancials;
      account: IArgonAccountBalance;
      financials: ReturnType<typeof useFinancials>;
    };
  }
}

describe('Vault earnings overlay', { tags: ['no-argon-network'] }, () => {
  let server: ChildProcess | undefined;
  let browser: Browser;
  let page: Page;
  let baseUrl = process.env.VAULT_EARNINGS_PREVIEW_URL;

  beforeAll(async () => {
    if (!baseUrl) {
      const listener = createServer();
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', resolve);
      });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('No local preview port');
      await new Promise<void>((resolve, reject) => listener.close(error => (error ? reject(error) : resolve())));
      baseUrl = `http://127.0.0.1:${address.port}`;
      server = spawn(
        process.execPath,
        ['node_modules/.bin/storybook', 'dev', '-p', String(address.port), '--ci', '--no-open'],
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
    await page.addInitScript(() => performance.setResourceTimingBufferSize(2000));
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-earnings--frame-history&viewMode=story`, { timeout: 60_000 });
    await page.getByTestId('VaultingEarningsOverlay').waitFor({ timeout: 60_000 });
    await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.hasAttribute('inert'));
    await page.evaluate(() =>
      document.querySelectorAll('[inert]').forEach(element => element.removeAttribute('inert')),
    );
    await page.keyboard.press('Escape');
    await page.getByTestId('VaultingEarningsOverlay').waitFor({ state: 'detached' });
  });

  it('opens Capital Collected directly as a table with completed earnings and collection statuses', async () => {
    await page.getByRole('button', { name: 'View earnings by frame' }).click();
    const overlay = page.getByTestId('VaultingEarningsOverlay');
    await overlay.waitFor();
    expect(await overlay.getByRole('heading', { name: 'Capital Collected', exact: true }).last().innerText()).toBe(
      'Capital Collected',
    );
    expect(await overlay.getByRole('button', { name: /^(Chart|List)$/ }).count()).toBe(0);
    expect(await overlay.locator('canvas').count()).toBe(0);
    expect(await overlay.getByRole('columnheader').allTextContents()).toEqual([
      'Date',
      'Value Received',
      'APY',
      'Status',
    ]);
    const rows = overlay.getByRole('table', { name: 'Vault earnings by frame' }).locator('tbody tr');
    expect(await rows.count()).toBe(10);
    expect((await rows.first().locator('td').allTextContents()).map(text => text.trim())).toEqual([
      'Aug 14, 2026 at 12:00 PM',
      '₳18.00',
      '1,429%',
      'Waiting',
    ]);
    expect(await overlay.getByRole('navigation', { name: 'Earnings pagination' }).count()).toBe(1);
  });

  it('opens vaulting charts by keyboard and plots accrued earnings, daily revenue, and daily returns with history gaps', async () => {
    const button = page.getByRole('button', { name: 'View vaulting returns history' });
    await button.focus();
    await page.keyboard.press('Enter');
    const overlay = page.getByTestId('VaultingReturnsOverlay');
    await overlay.waitFor();
    expect(
      await overlay.getByRole('button', { name: 'Accrued Returns', exact: true }).getAttribute('aria-pressed'),
    ).toBe('true');

    async function plottedValues() {
      return await page.evaluate(async () => {
        // Read the plotted values from the real Chart.js instance, after the production earnings calculation.
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const chartUrl = performance
          .getEntriesByType('resource')
          .map(item => item.name)
          .find(name => /\/chart__js\.js(?:\?|$)/.test(name))!;
        const { Chart } = await browserImport<{ Chart: typeof import('chart.js').Chart }>(chartUrl);
        const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="VaultingReturnsOverlay"] canvas')!;
        const chart = Chart.getChart(canvas) as Chart<'line', { x: number; y: number | null }[]>;
        return chart.data.datasets[1].data.slice(-3).map(point => point.y);
      });
    }

    // The synthetic chain publishes 5 through 18 ARGN over 14 days on 2,400 ARGN of securitization.
    await expect.poll(plottedValues).toEqual([143, 161, 161]);
    await overlay.locator('[data-chart-history]').focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    const inspected = page.getByTestId('VaultingRevenueChart.inspectedValue');
    await expect.poll(() => inspected.innerText()).toBe('161 ARGN');
    await page.getByRole('button', { name: 'Close chart details', exact: true }).click();

    await overlay.getByRole('button', { name: 'Daily Revenue', exact: true }).click();
    await expect.poll(plottedValues).toEqual([17, 18, null]);
    await overlay.locator('[data-chart-history]').focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => inspected.innerText()).toBe('18.00 ARGN');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getCurrency } =
        await browserImport<typeof import('../stores/currency.ts')>('/src-vue/stores/currency.ts');
      const currency = getCurrency();
      currency.microgonsPer.USD = 2_000_000n;
      currency.setKey(currency.recordsByKey.USD.key, false);
    });
    const details = page.getByLabel('Chart frame details');
    await expect
      .poll(() => details.getByText('Bitcoin Locking Fees', { exact: true }).locator('..').innerText())
      .toContain('$0.50');
    await expect
      .poll(() => details.getByText('Vault Rewards', { exact: true }).locator('..').innerText())
      .toContain('$8.50');
    expect(await inspected.innerText()).toBe('18.00 ARGN');
    await page.getByRole('button', { name: 'Close chart details', exact: true }).click();

    await overlay.getByRole('button', { name: 'Daily Returns', exact: true }).click();
    await expect.poll(plottedValues).toEqual([expect.closeTo((17 / 2400) * 100, 10), 0.75, null]);
    await overlay.locator('[data-chart-history]').focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => inspected.innerText()).toBe('0.75%');
    await page.getByRole('button', { name: 'Close chart details', exact: true }).click();

    await page.evaluate(async () => {
      // Change only the external chain facts: a known zero day and an incomplete coupon record.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const vaultsUrl = performance
        .getEntriesByType('resource')
        .map(item => item.name)
        .find(url => new URL(url).pathname === '/src-vue/stores/vaults.ts')!;
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>(vaultsUrl);
      const frames = getMyVault().data.stats!.changesByFrame;
      const zeroDay = frames.at(-2)!;
      zeroDay.bitcoinFeeRevenue = 0n;
      zeroDay.treasuryPool.vaultEarnings = 0n;
      frames.at(-1)!.bitcoinFeeCouponValueUsed = undefined;
    });
    await expect.poll(plottedValues).toEqual([0, null, null]);
    await overlay.getByRole('button', { name: 'Daily Revenue', exact: true }).click();
    await expect.poll(plottedValues).toEqual([0, null, null]);
    await overlay.getByRole('button', { name: 'Accrued Returns', exact: true }).click();
    await expect.poll(plottedValues).toEqual([126, null, null]);

    await overlay.getByRole('button', { name: 'Daily Returns', exact: true }).click();
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await button.click();
    await overlay.waitFor();
    expect(
      await overlay.getByRole('button', { name: 'Accrued Returns', exact: true }).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('shows ten skeleton rows while earnings history loads and exits loading on failure and retry', async () => {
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
      window.addEventListener('fail-earnings-history', () => book.fail(request, 'Synthetic history failure'), {
        once: true,
      });
      window.addEventListener(
        'retry-earnings-history',
        () => {
          request = book.beginRefresh('vaulting');
        },
        { once: true },
      );
      window.addEventListener(
        'publish-earnings-history',
        () => book.publish(request, published.positions, published.observation!),
        { once: true },
      );
    });
    await page.getByRole('button', { name: 'View earnings by frame' }).click();
    const overlay = page.getByTestId('VaultingEarningsOverlay');
    const table = overlay.getByRole('table', { name: 'Vault earnings by frame' });
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('true');
    expect(await table.locator('tbody tr').count()).toBe(10);
    expect(await table.locator('tbody td').count()).toBe(40);
    expect(await overlay.getByRole('button', { name: 'Previous', exact: true }).isDisabled()).toBe(true);
    expect(await overlay.getByRole('button', { name: 'Next', exact: true }).isDisabled()).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event('fail-earnings-history')));
    await expect.poll(() => overlay.innerText()).toContain('history is unavailable.');
    expect(await table.count()).toBe(0);
    expect(await overlay.getByRole('navigation', { name: 'Earnings pagination' }).count()).toBe(0);
    await page.evaluate(() => window.dispatchEvent(new Event('retry-earnings-history')));
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('true');
    expect(await table.locator('tbody tr').count()).toBe(10);
    await page.evaluate(() => window.dispatchEvent(new Event('publish-earnings-history')));
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('false');
    expect(await table.locator('tbody tr').count()).toBe(10);
    expect(await table.locator('tbody tr').first().innerText()).toContain('₳18.00');
  });

  it('paginates completed frames, resets on reopen, and clamps the page when published history shrinks', async () => {
    const button = page.getByRole('button', { name: 'View earnings by frame' });
    await button.click();
    const overlay = page.getByTestId('VaultingEarningsOverlay');
    const rows = overlay.getByRole('table', { name: 'Vault earnings by frame' }).locator('tbody tr');
    const pagination = overlay.getByRole('navigation', { name: 'Earnings pagination' });
    const previous = pagination.getByRole('button', { name: 'Previous', exact: true });
    const next = pagination.getByRole('button', { name: 'Next', exact: true });

    await expect.poll(() => rows.count()).toBe(10);
    expect(await overlay.getByRole('columnheader', { name: 'APY', exact: true }).count()).toBe(1);
    expect(await rows.first().locator('td').nth(2).innerText()).toBe('1,429%');
    expect((await rows.locator('td:first-child').allTextContents()).map(text => text.trim())).toEqual(
      Array.from({ length: 10 }, (_, index) => `Aug ${14 - index}, 2026 at 12:00 PM`),
    );
    expect(await pagination.innerText()).toContain('Page 1 of 2');
    expect(await previous.isDisabled()).toBe(true);
    expect(await next.isEnabled()).toBe(true);

    await next.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => rows.count()).toBe(4);
    expect((await rows.locator('td:first-child').allTextContents()).map(text => text.trim())).toEqual(
      Array.from({ length: 4 }, (_, index) => `Aug ${4 - index}, 2026 at 12:00 PM`),
    );
    expect(await rows.last().locator('td').nth(2).innerText()).toBe('114%');
    expect(await pagination.innerText()).toContain('Page 2 of 2');
    expect(await previous.isEnabled()).toBe(true);
    expect(await next.isDisabled()).toBe(true);
    await previous.click();
    await expect.poll(() => rows.count()).toBe(10);
    expect(await rows.first().innerText()).toContain('Aug 14, 2026 at 12:00 PM');

    await next.click();
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await button.click();
    await expect.poll(() => pagination.innerText()).toContain('Page 1 of 2');
    expect(await rows.first().innerText()).toContain('Aug 14, 2026 at 12:00 PM');
    await next.click();

    await page.evaluate(async () => {
      // Corrected opening and capital metadata is published through the real financial source.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const resources = performance.getEntriesByType('resource').map(item => item.name);
      const storeUrl = (name: string) => resources.find(url => new URL(url).pathname === `/src-vue/stores/${name}.ts`)!;
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>(storeUrl('vaults'));
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(storeUrl('argonBonds'));
      const { getMiningFrames } = await browserImport<typeof import('../stores/mainchain.ts')>(storeUrl('mainchain'));
      const { useFinancials } = await browserImport<typeof import('../stores/financials.ts')>(storeUrl('financials'));
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>(storeUrl('wallets'));
      const { VaultFinancials } = await browserImport<typeof import('../lib/financials/MyVault.ts')>(
        '/src-vue/lib/financials/MyVault.ts',
      );
      const { reduceFinancialPositions } = await browserImport<typeof import('../lib/financials/index.ts')>(
        '/src-vue/lib/financials/index.ts',
      );
      const myVault = getMyVault();
      const miningFrames = getMiningFrames();
      const vault = myVault.createdVault!;
      const account: IArgonAccountBalance = {
        address: vault.operatorAccountId,
        wallet: useWallets().argonWallets.defaultArgonWallet,
        availableMicrogons: 0n,
        reservedMicrogons: vault.securitization,
        availableMicronots: 0n,
        reservedMicronots: 0n,
        micronotHolds: [],
        microgonHolds: [{ id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: vault.securitization }],
      };
      myVault.vaults.stats!.vaultsById[myVault.vaultId!].openedTick = miningFrames.getTickStart(
        miningFrames.currentFrameId - 5,
      );
      myVault.vaults.stats!.vaultsById[myVault.vaultId!].changesByFrame.find(
        frame => frame.frameId === miningFrames.currentFrameId - 1,
      )!.securitization = 0n;
      const history = await myVault.loadPublishedFinancialHistory();
      const positions = new VaultFinancials(myVault, getArgonBonds()).createFinancialPositions({
        liveVault: vault,
        account,
        capitalHistory: history.capital,
        revenueHistory: history.revenue,
        revenueCoverage: history.revenueCoverage,
        liveArgonotRateMicrogons: 0n,
      });
      const financials = useFinancials();
      const group = financials.financialPositionAggregate.groupSummaries.vaulting;
      Object.assign(financials, {
        financialPositionAggregate: reduceFinancialPositions([
          { group: 'vaulting', state: 'ready', observation: group.observation!, positions },
        ]),
      });
    });
    await expect.poll(() => rows.count()).toBe(5);
    expect((await rows.locator('td:first-child').allTextContents()).map(text => text.trim())).toEqual(
      Array.from({ length: 5 }, (_, index) => `Aug ${14 - index}, 2026 at 12:00 PM`),
    );
    expect(await pagination.count()).toBe(0);
    expect(await rows.first().locator('td').nth(2).innerText()).toBe('--');
  });

  it('opens Capital Collected by keyboard and refreshes Waiting and Missed rows in the mounted overlay', async () => {
    const button = page.getByRole('button', { name: 'View earnings by frame' });
    await button.focus();
    await page.keyboard.press('Space');
    const overlay = page.getByTestId('VaultingEarningsOverlay');
    await overlay.waitFor();
    const rows = overlay.getByRole('table', { name: 'Vault earnings by frame' }).locator('tbody tr');
    expect(await rows.first().innerText()).toMatch(/Aug 14, 2026 at 12:00 PM\s+₳18\.00\s+1,429%\s+Waiting/);
    expect(await overlay.getByText('Waiting', { exact: true }).count()).toBe(1);
    await overlay.getByRole('button', { name: 'Next', exact: true }).click();
    expect(await overlay.getByText('Missed', { exact: true }).count()).toBe(1);

    await page.evaluate(async () => {
      // Only store accessors and their published chain/history inputs are synthetic.
      // The source, publication book, dashboard, and overlay execute production code.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const resources = performance.getEntriesByType('resource').map(item => item.name);
      const storeUrl = (name: string) => resources.find(url => new URL(url).pathname === `/src-vue/stores/${name}.ts`)!;
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>(storeUrl('vaults'));
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(storeUrl('argonBonds'));
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>(storeUrl('wallets'));
      const { getMiningFrames } = await browserImport<typeof import('../stores/mainchain.ts')>(storeUrl('mainchain'));
      const { useFinancials } = await browserImport<typeof import('../stores/financials.ts')>(storeUrl('financials'));
      const { VaultFinancials } = await browserImport<typeof import('../lib/financials/MyVault.ts')>(
        '/src-vue/lib/financials/MyVault.ts',
      );
      const { FinancialPositionBook, reduceFinancialPositions } = await browserImport<
        typeof import('../lib/financials/index.ts')
      >('/src-vue/lib/financials/index.ts');
      const myVault = getMyVault();
      const vault = myVault.createdVault!;
      const source = new VaultFinancials(myVault, getArgonBonds());
      const financials = useFinancials();
      const group = financials.financialPositionAggregate.groupSummaries.vaulting;
      const book = new FinancialPositionBook();
      book.setScope({ ownedAccounts: [vault.operatorAccountId] });
      const account: IArgonAccountBalance = {
        address: vault.operatorAccountId,
        wallet: useWallets().argonWallets.defaultArgonWallet,
        availableMicrogons: 0n,
        reservedMicrogons: vault.securitization,
        availableMicronots: 0n,
        reservedMicronots: 0n,
        micronotHolds: [],
        microgonHolds: [{ id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: vault.securitization }],
      };
      const history = await myVault.loadPublishedFinancialHistory();
      const currentFrame = getMiningFrames().currentFrameId;
      const date = getMiningFrames().getFrameDate(currentFrame);
      history.revenue.push({
        id: 3,
        source: 'vaultCollect',
        amount: 17_000_000n,
        blockNumber: currentFrame * 10,
        blockHash: '0x04',
        blockTime: date,
        createdAt: date,
        updatedAt: date,
      });
      Object.defineProperty(myVault, 'pendingRevenueFrames', {
        value: [{ frameId: currentFrame - 1, uncollectedEarnings: 0n }],
        configurable: true,
      });
      book.publish(
        book.beginRefresh('vaulting'),
        await source.loadPositions({ account, liveArgonotRateMicrogons: 0n }),
        group.observation!,
      );
      Object.assign(financials, { financialPositionAggregate: reduceFinancialPositions(book.snapshots) });
      window.vaultEarningsFixture = { book, source, account, financials };
    });
    expect(await overlay.getByText('Page 2 of 2', { exact: true }).count()).toBe(1);
    expect(await overlay.getByText('Missed', { exact: true }).count()).toBe(1);
    await overlay.getByRole('button', { name: 'Previous', exact: true }).click();
    await expect.poll(() => rows.first().innerText()).toContain('Collected');
    expect(await overlay.getByText('Waiting', { exact: true }).count()).toBe(0);
    expect(await rows.first().innerText()).toContain('₳18.00');
    expect(await rows.first().locator('td').nth(2).innerText()).toBe('1,429%');
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await button.click();
    await overlay.waitFor();
    expect(await rows.first().innerText()).toContain('Collected');

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { reduceFinancialPositions } = await browserImport<typeof import('../lib/financials/index.ts')>(
        '/src-vue/lib/financials/index.ts',
      );
      const { book, financials } = window.vaultEarningsFixture;
      book.fail(book.beginRefresh('vaulting'), 'Synthetic history refresh failure');
      Object.assign(financials, { financialPositionAggregate: reduceFinancialPositions(book.snapshots) });
    });
    await expect.poll(() => overlay.innerText()).toContain('Showing the last available records.');
    expect(await rows.first().innerText()).toContain('₳18.00');
    await overlay.getByRole('button', { name: 'Next', exact: true }).click();
    expect(await overlay.getByText('Missed', { exact: true }).count()).toBe(1);
  });
});
