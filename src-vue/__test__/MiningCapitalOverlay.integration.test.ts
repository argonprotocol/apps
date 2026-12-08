import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, type Mocked } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';

describe('Mining capital history', { tags: ['no-argon-network'] }, () => {
  let server: ChildProcess;
  let browser: Browser;
  let page: Page;
  let baseUrl: string;

  beforeAll(async () => {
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
      ['node_modules/.bin/storybook', 'dev', '--host', '127.0.0.1', '-p', String(port), '--ci', '--no-open'],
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
        const response = await fetch(`${baseUrl}/index.json`, { signal: AbortSignal.timeout(1000) });
        if (response.ok) break;
      } catch {
        // The owned local preview is still starting.
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    browser = await chromium.launch({ headless: true });
  }, 90_000);

  afterAll(async () => {
    await browser?.close();
    server?.kill('SIGTERM');
  });

  beforeEach(async () => {
    page = await browser.newPage();
    page.setDefaultTimeout(5_000);
  });

  afterEach(async () => {
    await page?.close();
  });

  async function openCapitalStory(story = 'capital-invested'): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await page.goto(`${baseUrl}/iframe.html?id=mining-overview--${story}&viewMode=story`, {
          timeout: 30_000,
          waitUntil: 'domcontentloaded',
        });
        await page.waitForFunction(
          () => {
            return (
              document.querySelector('[data-testid="MiningDashboard"]') ||
              document.body.innerText.includes("Failed to load the Storybook preview file 'vite-app.js'")
            );
          },
          undefined,
          { timeout: 30_000 },
        );
      } catch (error) {
        const navigationFailed =
          String(error).includes('ERR_NETWORK_CHANGED') || String(error).includes('page.goto: Timeout');
        if (attempt < 2 && navigationFailed) continue;
        throw error;
      }

      if (await page.getByTestId('MiningDashboard').isVisible()) {
        // Storybook may still be scheduling its play interaction.
        await page
          .locator('button[aria-label="View mining capital invested"]')
          .evaluate(button => (button as HTMLButtonElement).click());
        return;
      }
      if (attempt === 2) throw new Error('Storybook could not load its preview JavaScript after three attempts.');
    }
  }

  it('paginates capital history at ten rows, resets on reopen, and clamps after refreshed history shrinks', async () => {
    await openCapitalStory();
    const overlay = page.getByTestId('MiningCapitalInvestedOverlay');
    await overlay.getByRole('table', { name: 'Mining capital history' }).waitFor({ timeout: 30_000 });
    await page.evaluate(async () => {
      // Only the durable wallet-read boundary supplies synthetic records; capital projection and pagination stay real.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
        '/src-vue/stores/helpers/dbPromise.ts',
      );
      const wallets = useWallets();
      const db = await getDbPromise();
      const table = db.walletTransfersTable as Mocked<typeof db.walletTransfersTable>;
      const [record] = await table.fetchByWalletAddress(wallets.miningBotWallet.address);
      table.fetchByWalletAddress.mockResolvedValue(
        Array.from({ length: 23 }, (_, index) => ({
          ...record,
          id: 10_000 + index,
          amount: BigInt(23 - index) * 1_000_000n,
          currency: 'argon',
          otherParty: '5SyntheticExternalFunder',
          blockNumber: 20_023 - index,
        })),
      );
      wallets.argonWallets.events.emit('transfers:updated', wallets.argonWallets.miningBotWallet);
    });
    const rows = overlay.locator('tbody tr');
    await expect.poll(() => rows.count()).toBe(10);
    const pagination = overlay.getByRole('navigation', { name: 'Mining capital pagination' });
    const next = pagination.getByRole('button', { name: 'Next', exact: true });
    const previous = pagination.getByRole('button', { name: 'Previous', exact: true });
    expect(await pagination.innerText()).toContain('Page 1 of 3');
    expect(await previous.isDisabled()).toBe(true);
    expect(await rows.first().getByRole('cell').last().innerText()).toBe('+23.00');
    await next.click();
    expect(await rows.count()).toBe(10);
    expect(await pagination.innerText()).toContain('Page 2 of 3');
    expect(await rows.first().getByRole('cell').last().innerText()).toBe('+13.00');
    await next.click();
    expect(await rows.count()).toBe(3);
    expect((await rows.locator('td:last-child').allTextContents()).map(text => text.trim())).toEqual([
      '+3.00',
      '+2.00',
      '+1.00',
    ]);
    expect(await next.isDisabled()).toBe(true);
    await previous.click();
    expect(await pagination.innerText()).toContain('Page 2 of 3');
    expect(await rows.first().getByRole('cell').last().innerText()).toBe('+13.00');
    expect(
      await page.getByRole('button', { name: 'View mining capital invested', includeHidden: true }).innerText(),
    ).toContain('276');

    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'View mining capital invested' }).click();
    await overlay.waitFor();
    expect(await pagination.innerText()).toContain('Page 1 of 3');
    expect(await rows.first().getByRole('cell').last().innerText()).toBe('+23.00');
    await next.click();
    await next.click();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
        '/src-vue/stores/helpers/dbPromise.ts',
      );
      const wallets = useWallets();
      const db = await getDbPromise();
      const table = db.walletTransfersTable as Mocked<typeof db.walletTransfersTable>;
      const records = await table.fetchByWalletAddress(wallets.miningBotWallet.address);
      table.fetchByWalletAddress.mockResolvedValue(records.slice(0, 5));
      wallets.argonWallets.events.emit('history:recovered', { transfers: 5, argonotCustody: 0, asOfBlock: 20_023 });
    });
    await expect.poll(() => rows.count()).toBe(5);
    expect(await rows.first().getByRole('cell').last().innerText()).toBe('+23.00');
    expect(await pagination.count()).toBe(0);
  });

  it('opens Capital Invested by keyboard and shows recorded mining deposits and withdrawals', async () => {
    await openCapitalStory();
    const overlay = page.getByTestId('MiningCapitalInvestedOverlay');
    await overlay.getByRole('table', { name: 'Mining capital history' }).waitFor({ timeout: 30_000 });
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    const tile = page.getByRole('button', { name: 'View mining capital invested' });
    expect(await tile.innerText()).toContain('975');
    await tile.focus();
    await page.keyboard.press('Enter');
    await overlay.waitFor({ timeout: 30_000 });

    expect(await overlay.getByRole('columnheader').allTextContents()).toEqual(['Date', 'Type', 'Asset', 'Amount']);
    const rows = overlay.locator('tbody tr');
    expect(await rows.count()).toBe(5);
    expect((await rows.nth(0).getByRole('cell').allTextContents()).map(text => text.trim()).slice(1)).toEqual([
      'Withdrawal',
      'ARGNOT',
      '-5.00',
    ]);
    expect((await rows.nth(1).getByRole('cell').allTextContents()).map(text => text.trim()).slice(1)).toEqual([
      'Withdrawal',
      'ARGN',
      '-100.00',
    ]);
    expect((await rows.nth(2).getByRole('cell').allTextContents()).map(text => text.trim()).slice(1)).toEqual([
      'Deposit',
      'ARGN',
      '+125.00',
    ]);
    expect((await rows.nth(3).getByRole('cell').allTextContents()).map(text => text.trim()).slice(1)).toEqual([
      'Deposit',
      'ARGNOT',
      '+25.00',
    ]);
    expect((await rows.nth(4).getByRole('cell').allTextContents()).map(text => text.trim()).slice(1)).toEqual([
      'Deposit',
      'ARGN',
      '+500.00',
    ]);
    expect(await overlay.innerText()).not.toContain('Bid Costs');
  });

  it('updates deposits after live transfers and recovered history without using mining costs or current ARGNOT prices', async () => {
    await openCapitalStory();
    const overlay = page.getByTestId('MiningCapitalInvestedOverlay');
    await overlay.getByRole('table').waitFor({ timeout: 30_000 });
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
        '/src-vue/stores/helpers/dbPromise.ts',
      );
      const { getCurrency } =
        await browserImport<typeof import('../stores/currency.ts')>('/src-vue/stores/currency.ts');
      const { useFinancials } = await browserImport<typeof import('../stores/financials.ts')>(
        '/src-vue/stores/financials.ts',
      );
      const wallets = useWallets();
      const db = await getDbPromise();
      const table = db.walletTransfersTable as Mocked<typeof db.walletTransfersTable>;
      const records = await table.fetchByWalletAddress(wallets.miningBotWallet.address);
      // The real table returns the newest block first.
      table.fetchByWalletAddress.mockResolvedValue([
        {
          ...records[0],
          id: 99,
          amount: 50_000_000n,
          currency: 'argon',
          otherParty: wallets.defaultArgonWallet.address,
          blockNumber: 18_100,
        },
        ...records,
      ]);
      getCurrency().microgonsPer.ARGNOT = 99_000_000n;
      useFinancials().financialPositionAggregate.groupSummaries.mining.returnSummary.investedCost = 9_999_000_000n;
      wallets.argonWallets.events.emit('transfers:updated', wallets.argonWallets.miningBotWallet);
    });
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(6);
    expect(
      (await overlay.locator('tbody tr').first().getByRole('cell').allTextContents()).map(text => text.trim()).slice(1),
    ).toEqual(['Deposit', 'ARGN', '+50.00']);
    expect(
      await page.getByRole('button', { name: 'View mining capital invested', includeHidden: true }).innerText(),
    ).toContain('1,025');

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
        '/src-vue/stores/helpers/dbPromise.ts',
      );
      const wallets = useWallets();
      const db = await getDbPromise();
      const table = db.walletTransfersTable as Mocked<typeof db.walletTransfersTable>;
      const records = await table.fetchByWalletAddress(wallets.miningBotWallet.address);
      table.fetchByWalletAddress.mockResolvedValue([
        ...records,
        {
          ...records[0],
          id: 100,
          amount: 25_000_000n,
          currency: 'argon',
          otherParty: wallets.defaultArgonWallet.address,
          blockNumber: 17_900,
        },
      ]);
      wallets.argonWallets.events.emit('history:recovered', { transfers: 1, argonotCustody: 0, asOfBlock: 17_900 });
    });
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(7);
    expect(
      (await overlay.locator('tbody tr').last().getByRole('cell').allTextContents()).map(text => text.trim()).slice(1),
    ).toEqual(['Deposit', 'ARGN', '+25.00']);
    await expect
      .poll(() => page.getByRole('button', { name: 'View mining capital invested', includeHidden: true }).innerText())
      .toContain('1,050');

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
        '/src-vue/stores/helpers/dbPromise.ts',
      );
      const wallets = useWallets();
      const db = await getDbPromise();
      const table = db.walletTransfersTable as Mocked<typeof db.walletTransfersTable>;
      const records = await table.fetchByWalletAddress(wallets.miningBotWallet.address);
      table.fetchByWalletAddress.mockResolvedValue([
        { ...records[0], id: 101, amount: -70_000_000n, currency: 'argon', blockNumber: 18_110 },
        ...records,
      ]);
      wallets.argonWallets.events.emit('transfers:updated', wallets.argonWallets.miningBotWallet);
    });
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(8);
    expect(
      (
        await overlay
          .locator('tbody tr')
          .filter({ has: page.getByRole('cell', { name: 'Withdrawal', exact: true }) })
          .locator('td:last-child')
          .allTextContents()
      ).map(text => text.trim()),
    ).toEqual(['-70.00', '-5.00', '-100.00']);
    expect(
      await page.getByRole('button', { name: 'View mining capital invested', includeHidden: true }).innerText(),
    ).toContain('1,050');
  });

  it('preserves recorded deposits when a refresh fails and retries in the mounted overlay', async () => {
    await openCapitalStory();
    const overlay = page.getByTestId('MiningCapitalInvestedOverlay');
    await overlay.getByRole('table').waitFor({ timeout: 30_000 });
    const recordedRows = await overlay.locator('tbody').innerText();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
        '/src-vue/stores/helpers/dbPromise.ts',
      );
      const { useMiningCapital } = await browserImport<typeof import('../stores/miningCapital.ts')>(
        '/src-vue/stores/miningCapital.ts',
      );
      const db = await getDbPromise();
      (db.walletTransfersTable.fetchByWalletAddress as Mock).mockRejectedValueOnce(
        new Error('Synthetic database read failure'),
      );
      await useMiningCapital().refresh();
    });
    await overlay.getByRole('alert').waitFor({ timeout: 30_000 });
    expect(await overlay.locator('tbody tr').count()).toBe(5);
    expect(await overlay.locator('tbody').innerText()).toBe(recordedRows);
    expect(await overlay.getByRole('table').getAttribute('aria-busy')).toBe('false');
    await overlay.getByRole('button', { name: 'Try Again', exact: true }).click();
    await expect.poll(() => overlay.getByRole('alert').count()).toBe(0);
    expect(await overlay.locator('tbody tr').count()).toBe(5);
    expect(await overlay.locator('tbody').innerText()).toBe(recordedRows);
    expect(await overlay.getByRole('table').getAttribute('aria-busy')).toBe('false');
  });

  it('shows an actionable initial deposit-history failure and loads records on retry', async () => {
    await openCapitalStory('capital-invested-history-unavailable');
    const overlay = page.getByTestId('MiningCapitalInvestedOverlay');
    await overlay.getByRole('alert').waitFor({ timeout: 30_000 });
    expect(await overlay.innerText()).toContain('Mining capital history could not be loaded.');
    expect(await overlay.innerText()).not.toContain('Loading mining capital history');
    expect(await overlay.locator('table').count()).toBe(0);
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getDbPromise } = await browserImport<typeof import('../stores/helpers/dbPromise.ts')>(
        '/src-vue/stores/helpers/dbPromise.ts',
      );
      const { useWallets } = await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const db = await getDbPromise();
      (db.walletTransfersTable.fetchByWalletAddress as Mock).mockImplementation(
        () =>
          new Promise(resolve => {
            window.addEventListener(
              'release-mining-capital-history',
              () =>
                resolve([
                  {
                    id: 1,
                    walletAddress: useWallets().miningBotWallet.address,
                    walletName: 'miningBot',
                    amount: 200_000_000n,
                    currency: 'argon',
                    otherParty: '5SyntheticExternalFunder',
                    transferType: 'transfer',
                    isInternal: false,
                    extrinsicIndex: 2,
                    microgonsForArgonot: 14_000_000n,
                    microgonsForUsd: 1_000_000n,
                    blockNumber: 18_000,
                    blockHash: '0xsynthetic',
                    blockTime: new Date('2026-08-03T12:00:00Z'),
                    createdAt: new Date('2026-08-03T12:00:00Z'),
                    updatedAt: new Date('2026-08-03T12:00:00Z'),
                  },
                ]),
              { once: true },
            );
          }),
      );
    });
    await overlay.getByRole('button', { name: 'Try Again', exact: true }).click();
    const table = overlay.getByRole('table', { name: 'Mining capital history' });
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('true');
    expect(await table.locator('tbody tr').count()).toBe(10);
    expect(await table.locator('tbody td').count()).toBe(40);
    expect(await overlay.getByRole('button', { name: 'Previous', exact: true }).isDisabled()).toBe(true);
    expect(await overlay.getByRole('button', { name: 'Next', exact: true }).isDisabled()).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event('release-mining-capital-history')));
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('false');
    expect(await table.locator('tbody tr').count()).toBe(1);
    expect(await table.locator('tbody tr').innerText()).toContain('+200');
    expect(await overlay.getByRole('alert').count()).toBe(0);
  });
});
