import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { encodeAddress } from '@polkadot/util-crypto';
import type { IMiningFrameDetail } from '@argonprotocol/apps-core';
import type { getBot } from '../stores/startup.ts';
import type { getMiningFrames } from '../stores/mainchain.ts';
import type { getMyMiningSeats } from '../stores/myMiningSeats.ts';

declare global {
  interface Window {
    resolveAddressLookup?: () => void;
    addressConfirmation?: { message: string; respond: (accepted: boolean) => void; count: number };
    winningBidsFixture: {
      bot: ReturnType<typeof getBot>;
      miningFrames: ReturnType<typeof getMiningFrames>;
      myMiningSeats: ReturnType<typeof getMyMiningSeats>;
      client: Awaited<ReturnType<ReturnType<typeof getBot>['getClient']>>;
      fetch: Awaited<ReturnType<ReturnType<typeof getBot>['getClient']>>['fetch'];
      resolveCurrent?: (detail: IMiningFrameDetail) => void;
      pendingFrame?: IMiningFrameDetail;
    };
  }
}

describe('Winning bids overlay', { tags: ['no-argon-network'] }, () => {
  let server: ChildProcess;
  let browser: Browser;
  let page: Page;
  let baseUrl: string;

  beforeAll(async () => {
    const listener = createServer();
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('No local preview port');
    const port = address.port;
    await new Promise<void>((resolve, reject) => listener.close(error => (error ? reject(error) : resolve())));
    baseUrl = `http://127.0.0.1:${port}`;

    server = spawn(process.execPath, ['node_modules/.bin/storybook', 'dev', '-p', String(port), '--ci', '--no-open'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: { ...process.env, STORYBOOK: 'true' },
      stdio: 'pipe',
    });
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
    await page.goto(`${baseUrl}/iframe.html?id=mining-winning-bids--current-auction&viewMode=story`);
    await page.getByTestId('WinningBidsOverlay').waitFor();
    await page.evaluate(async () => {
      // Import the same mocked external store boundaries used by the preview;
      // the overlay and bid table themselves execute production code.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const startup = await browserImport<typeof import('../stores/startup.ts')>('/src-vue/stores/startup.ts');
      const mainchain = await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const miningSeats = await browserImport<typeof import('../stores/myMiningSeats.ts')>(
        '/src-vue/stores/myMiningSeats.ts',
      );
      const bot = startup.getBot();
      const client = await bot.getClient();
      window.winningBidsFixture = {
        bot,
        miningFrames: mainchain.getMiningFrames(),
        myMiningSeats: miningSeats.getMyMiningSeats(),
        client,
        fetch: client.fetch.bind(client),
      };
    });
  });

  afterEach(async () => {
    await page?.close();
  });

  it('opens current-frame winning bids directly from the LeftBar and dashboard', async () => {
    const overlay = page.getByTestId('WinningBidsOverlay');
    await overlay.locator('h2 button').click();
    await overlay.waitFor({ state: 'hidden' });
    const winningBids = page.getByTestId('LeftBar.goto(TopTab.Mining)').getByRole('button', { name: /Winning Bids?/ });
    await winningBids.click();
    await expect
      .poll(() =>
        overlay.getByRole('heading', { name: 'Winning Bids In Current Frame', exact: true }).first().isVisible(),
      )
      .toBe(true);
    expect(await overlay.getByRole('table', { name: 'Current auction bids' }).isVisible()).toBe(true);
    expect(await overlay.locator('tbody tr').count()).toBe(4);
    expect(await page.getByRole('heading', { name: 'Bidding Bot', exact: true }).count()).toBe(0);

    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'View winning mining bids', exact: true }).click();
    await overlay.waitFor();
    expect(await overlay.locator('tbody tr').count()).toBe(4);
    await overlay.locator('h2 button').click();
    await overlay.waitFor({ state: 'hidden' });
    await winningBids.click();
    await overlay.waitFor();
  });

  it('validates and saves a contact through the address book overlay', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=wallets-address-book--your-address&viewMode=story`);
    const overlay = page.getByTestId('AddressBookOverlay');
    await overlay.waitFor();
    expect(await overlay.getByRole('list', { name: 'Contacts' }).innerText()).toContain('You');
    expect(await overlay.getByLabel('Main wallet address').count()).toBe(0);
    const add = overlay.locator('h2').getByRole('button', { name: 'Add contact', exact: true });
    await add.click();
    expect(await overlay.getByRole('list', { name: 'Contacts' }).count()).toBe(0);
    const save = overlay.getByRole('button', { name: 'Add Contact', exact: true });
    await save.click();
    await expect.poll(() => overlay.getByRole('alert').innerText()).toContain('Enter a contact name');
    await overlay.getByLabel('Name', { exact: true }).fill('Test Contact');
    await overlay.getByLabel('Main wallet address').fill('invalid');
    await save.click();
    await expect.poll(() => overlay.getByRole('alert').innerText()).toContain('valid Argon address');
    const address = encodeAddress(new Uint8Array(32).fill(23));
    await overlay.getByLabel('Main wallet address').fill(address);
    await overlay.getByRole('button', { name: 'Look up names' }).click();
    await expect.poll(() => overlay.getByLabel('Name', { exact: true }).inputValue()).toBe('ExampleOperator');
    const miningAddress = encodeAddress(new Uint8Array(32).fill(33));
    expect(await overlay.getByLabel('Bidding account address').inputValue()).toBe(miningAddress);
    await expect.poll(() => overlay.getByLabel('Upstream', { exact: false }).inputValue()).toBe('ExampleUpstream');
    const [addressBounds, nameBounds, upstreamBounds] = await Promise.all([
      overlay.getByLabel('Main wallet address').boundingBox(),
      overlay.getByLabel('Name', { exact: true }).boundingBox(),
      overlay.getByLabel('Upstream', { exact: false }).boundingBox(),
    ]);
    expect(addressBounds!.y).toBeLessThan(nameBounds!.y);
    expect(nameBounds!.y).toBe(upstreamBounds!.y);
    expect(nameBounds!.x + nameBounds!.width).toBeLessThan(upstreamBounds!.x);
    await overlay.getByLabel('Name', { exact: true }).fill('Test Contact');
    await save.click();
    await expect.poll(() => overlay.getByRole('list').innerText()).toContain('Test Contact');
    expect(await overlay.getByRole('list').innerText()).toContain('Upstream: ExampleUpstream');
    expect(await overlay.getByRole('list').innerText()).toContain(miningAddress);
    expect(await overlay.getByLabel('Main wallet address').count()).toBe(0);
    await add.click();
    expect(await overlay.getByLabel('Name', { exact: true }).inputValue()).toBe('');
    expect(await overlay.getByLabel('Upstream', { exact: false }).inputValue()).toBe('');
    expect(await overlay.getByRole('alert').count()).toBe(0);
    await overlay.getByLabel('Name', { exact: true }).fill('Duplicate');
    await overlay.getByLabel('Main wallet address').fill(encodeAddress(new Uint8Array(32).fill(23), 0));
    await save.click();
    await expect.poll(() => overlay.getByRole('alert').innerText()).toContain('already in your address book');
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(await overlay.getByRole('listitem').count()).toBe(2);
    await overlay.getByRole('button', { name: 'Edit Test Contact', exact: true }).click();
    await overlay.getByLabel('Upstream', { exact: false }).fill('Custom Upstream');
    await overlay.getByRole('button', { name: 'Look up names' }).click();
    await expect.poll(() => overlay.getByRole('status').innerText()).toBe('Registered accounts loaded.');
    expect(await overlay.getByLabel('Name', { exact: true }).inputValue()).toBe('Test Contact');
    expect(await overlay.getByLabel('Upstream', { exact: false }).inputValue()).toBe('Custom Upstream');

    await overlay.getByLabel('Name', { exact: true }).fill('');
    await overlay.getByLabel('Upstream', { exact: false }).fill('   ');
    await overlay.getByRole('button', { name: 'Look up names' }).click();
    await expect.poll(() => overlay.getByLabel('Name', { exact: true }).inputValue()).toBe('ExampleOperator');
    expect(await overlay.getByLabel('Upstream', { exact: false }).inputValue()).toBe('ExampleUpstream');

    await overlay.getByLabel('Name', { exact: true }).fill('   ');
    await overlay.getByLabel('Upstream', { exact: false }).fill('');
    await overlay.getByRole('button', { name: 'Look up names' }).click();
    await expect.poll(() => overlay.getByLabel('Name', { exact: true }).inputValue()).toBe('ExampleOperator');
    expect(await overlay.getByLabel('Upstream', { exact: false }).inputValue()).toBe('ExampleUpstream');

    await overlay.getByLabel('Name', { exact: true }).fill('Updated Contact');
    await overlay.getByRole('button', { name: 'Save Contact', exact: true }).click();
    await expect.poll(() => overlay.getByRole('list').innerText()).toContain('Updated Contact');
    expect(await overlay.getByRole('list').innerText()).toContain('Upstream: ExampleUpstream');
    expect(await overlay.getByRole('listitem').count()).toBe(2);
    await add.click();
    await overlay.getByLabel('Name', { exact: true }).fill('Unsaved Contact');
    await overlay.getByRole('button', { name: 'Back', exact: true }).click();
    expect(await overlay.getByRole('listitem').count()).toBe(2);
    await add.click();
    expect(await overlay.getByLabel('Name', { exact: true }).inputValue()).toBe('');
    await overlay.press('Escape');
    await overlay.waitFor({ state: 'hidden' });
  });

  it('confirms a bid address replacement and preserves the form on cancellation or a stale confirmation', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=wallets-address-book--your-address&viewMode=story`);
    const overlay = page.getByTestId('AddressBookOverlay');
    await overlay.waitFor();
    await overlay.getByRole('button', { name: 'Add contact', exact: true }).click();
    await page.evaluate(async () => {
      const dialogUrl = performance
        .getEntriesByType('resource')
        .find(entry => entry.name.includes('plugin-dialog.js'))!.name;
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { confirm } = await browserImport<typeof import('@tauri-apps/plugin-dialog')>(dialogUrl);
      (confirm as Mock<typeof confirm>).mockImplementation(
        message =>
          new Promise(resolve => {
            window.addressConfirmation = {
              message,
              respond: resolve,
              count: (window.addressConfirmation?.count ?? 0) + 1,
            };
          }),
      );
    });
    const address = overlay.getByLabel('Main wallet address');
    const miningAddress = overlay.getByLabel('Bidding account address');
    const name = overlay.getByLabel('Name', { exact: true });
    const upstream = overlay.getByLabel('Upstream', { exact: false });
    const lookup = overlay.getByRole('button', { name: 'Look up names' });
    const bidAddress = encodeAddress(new Uint8Array(32).fill(35));
    const mainAddress = encodeAddress(new Uint8Array(32).fill(23));
    const manualMiningAddress = encodeAddress(new Uint8Array(32).fill(37));
    const otherAddress = encodeAddress(new Uint8Array(32).fill(36));
    await address.fill(bidAddress);
    await miningAddress.fill(manualMiningAddress);
    await name.fill('Manual Contact');
    await upstream.fill('Manual Upstream');
    await lookup.click();
    await expect.poll(() => page.evaluate(() => window.addressConfirmation?.message)).toContain(mainAddress);
    expect(await address.inputValue()).toBe(bidAddress);
    expect(await miningAddress.inputValue()).toBe(manualMiningAddress);
    expect(await name.inputValue()).toBe('Manual Contact');
    expect(await upstream.inputValue()).toBe('Manual Upstream');
    expect(await overlay.getByRole('button', { name: 'Add Contact', exact: true }).isEnabled()).toBe(false);
    await page.evaluate(() => window.addressConfirmation!.respond(false));
    await expect.poll(() => lookup.isEnabled()).toBe(true);
    expect(await address.inputValue()).toBe(bidAddress);
    expect(await miningAddress.inputValue()).toBe(manualMiningAddress);
    expect(await name.inputValue()).toBe('Manual Contact');
    expect(await upstream.inputValue()).toBe('Manual Upstream');

    await lookup.click();
    await expect.poll(() => page.evaluate(() => window.addressConfirmation?.count)).toBe(2);
    await address.fill(otherAddress);
    await page.evaluate(() => window.addressConfirmation!.respond(true));
    await expect.poll(() => lookup.getAttribute('aria-busy')).toBe('false');
    expect(await address.inputValue()).toBe(otherAddress);
    expect(await name.inputValue()).toBe('Manual Contact');
    expect(await upstream.inputValue()).toBe('Manual Upstream');

    await address.fill(bidAddress);
    await lookup.click();
    await expect.poll(() => page.evaluate(() => window.addressConfirmation?.count)).toBe(3);
    await page.evaluate(() => window.addressConfirmation!.respond(true));
    await expect.poll(() => address.inputValue()).toBe(mainAddress);
    expect(await miningAddress.inputValue()).toBe(encodeAddress(new Uint8Array(32).fill(33)));
    expect(await name.inputValue()).toBe('ExampleOperator');
    expect(await upstream.inputValue()).toBe('ExampleUpstream');
    expect(await lookup.getAttribute('aria-busy')).toBe('false');

    await address.fill(encodeAddress(new Uint8Array(32).fill(23), 0));
    await lookup.click();
    await expect.poll(() => overlay.getByRole('status').innerText()).toBe('Registered accounts loaded.');
    expect(await page.evaluate(() => window.addressConfirmation?.count)).toBe(3);
  });

  it('preserves editable contact names when a lookup is stale, fails, or finds no profile', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=wallets-address-book--your-address&viewMode=story`);
    const overlay = page.getByTestId('AddressBookOverlay');
    await overlay.waitFor();
    await overlay.getByRole('button', { name: 'Add contact', exact: true }).click();
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMainchainClient } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const client = await getMainchainClient(false);
      const queries = client.query.operationalAccounts;
      const read = queries.operationalAccounts;
      Object.assign(queries, {
        operationalAccounts: async (address: string) => {
          await new Promise<void>(resolve => {
            window.resolveAddressLookup = () => {
              Object.assign(queries, { operationalAccounts: read });
              resolve();
            };
          });
          return read(address);
        },
      });
    });
    const address = overlay.getByLabel('Main wallet address');
    const name = overlay.getByLabel('Name', { exact: true });
    const upstream = overlay.getByLabel('Upstream', { exact: false });
    const lookup = overlay.getByRole('button', { name: 'Look up names' });
    await address.fill(encodeAddress(new Uint8Array(32).fill(23)));
    await lookup.click();
    expect(await lookup.getAttribute('aria-busy')).toBe('true');
    await overlay.getByRole('button', { name: 'Back', exact: true }).click();
    expect(await overlay.getByRole('list', { name: 'Contacts' }).innerText()).toContain('You');
    await overlay.getByRole('button', { name: 'Add contact', exact: true }).click();
    await address.fill(encodeAddress(new Uint8Array(32).fill(36)));
    await name.fill('Manual Contact');
    await upstream.fill('Manual Upstream');
    await page.evaluate(async () => {
      window.resolveAddressLookup!();
      await new Promise(requestAnimationFrame);
    });
    expect(await name.inputValue()).toBe('Manual Contact');
    expect(await upstream.inputValue()).toBe('Manual Upstream');
    await lookup.click();
    await expect.poll(() => overlay.getByRole('status').innerText()).toContain('No registered account found');
    expect(await name.inputValue()).toBe('Manual Contact');
    expect(await upstream.inputValue()).toBe('Manual Upstream');

    await page.evaluate(
      async accountId => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { useCertificationController } = await browserImport<
          typeof import('../stores/certificationController.ts')
        >('/src-vue/stores/certificationController.ts');
        useCertificationController().setOperationalInvites([
          {
            id: 99,
            name: 'Invited Member',
            fromName: 'Synthetic Operator',
            inviteCode: 'synthetic-lookup-member',
            defaultAccountId: accountId,
            createdAt: new Date('2026-08-01T00:00:00.000Z'),
          },
        ]);
      },
      encodeAddress(new Uint8Array(32).fill(36)),
    );
    await lookup.click();
    await expect.poll(() => name.inputValue()).toBe('Invited Member');
    expect(await overlay.getByRole('status').innerText()).toContain('Name loaded from your invites');
    expect(await upstream.inputValue()).toBe('Manual Upstream');
    await name.fill('Manual Contact');

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMainchainClient } =
        await browserImport<typeof import('../stores/mainchain.ts')>('/src-vue/stores/mainchain.ts');
      const queries = (await getMainchainClient(false)).query.operationalAccounts;
      const read = queries.operationalAccounts;
      Object.assign(queries, {
        operationalAccounts: async () => {
          Object.assign(queries, { operationalAccounts: read });
          throw new Error('Synthetic lookup failure');
        },
      });
    });
    await lookup.click();
    await expect.poll(() => overlay.getByRole('alert').innerText()).toContain('Could not look up names');
    expect(await lookup.isEnabled()).toBe(true);
    expect(await name.inputValue()).toBe('Manual Contact');
    await address.fill(encodeAddress(new Uint8Array(32).fill(23)));
    await lookup.click();
    await expect.poll(() => name.inputValue()).toBe('ExampleOperator');
    expect(await upstream.inputValue()).toBe('ExampleUpstream');
  });

  it('updates mounted contact labels and upstream tooltips while copying the full bidding address', async () => {
    const address = encodeAddress(new Uint8Array(32).fill(23));
    const fundingAddress = encodeAddress(new Uint8Array(32).fill(30));
    const walletAddress = encodeAddress(new Uint8Array(32).fill(31));
    const name = `Test Competitor ${'x'.repeat(180)}`;
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      getConfig().upstreamOperator = { name: 'Your Synthetic Upstream' };
    });
    await page.evaluate(
      ({ address, fundingAddress }) => {
        window.winningBidsFixture.bot.state!.winningBids[1].address = address;
        window.winningBidsFixture.bot.state!.winningBids[1].fundingAddress = fundingAddress;
      },
      { address, fundingAddress },
    );
    const cell = page.getByTestId('WinningBidsOverlay').locator('tbody tr').nth(1).locator('td').last();
    await expect.poll(() => cell.innerText()).toContain(address.slice(0, 8));
    await page.evaluate(
      async ({ address, name }) => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
          '/src-vue/stores/addressBook.ts',
        );
        await getAddressBook().saveContact({ name, address });
      },
      { address: walletAddress, name },
    );
    expect(await cell.innerText()).not.toContain(name);
    await page.evaluate(
      async ({ walletAddress, fundingAddress, name }) => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
          '/src-vue/stores/addressBook.ts',
        );
        await getAddressBook().saveContact({
          previousAddress: walletAddress,
          address: walletAddress,
          miningAddress: fundingAddress,
          name,
          upstreamName: 'Synthetic Contact Upstream',
        });
      },
      { walletAddress, fundingAddress, name },
    );
    await expect.poll(() => cell.innerText()).toContain(name);
    const abbreviatedAddress = `${address.slice(0, 8)}...${address.slice(-10)}`;
    expect(await cell.getByText(abbreviatedAddress, { exact: true }).isVisible()).toBe(true);
    expect(await cell.locator('[title]').getAttribute('title')).toBe('Upstream: Synthetic Contact Upstream');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(() => navigator.clipboard.writeText('synthetic clipboard sentinel'));
    await cell.getByRole('button', { name: 'Copy bidding account address' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);
    expect(await cell.getByText(name, { exact: true }).evaluate(label => getComputedStyle(label).backgroundColor)).toBe(
      'oklch(0.929 0.013 255.508)',
    );
    const ownCell = page.getByTestId('WinningBidsOverlay').locator('tbody tr').first().locator('td').last();
    expect(
      await ownCell.getByText('You', { exact: true }).evaluate(label => getComputedStyle(label).backgroundColor),
    ).toBe('rgb(166, 0, 212)');
    expect(await ownCell.locator('.font-mono').innerText()).toBe('5SyntheticOurBid1');
    expect(await ownCell.locator('[title]').getAttribute('title')).toBe('Upstream: Your Synthetic Upstream');
    const otherAddress = encodeAddress(new Uint8Array(32).fill(25));
    await page.evaluate(async address => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
        '/src-vue/stores/addressBook.ts',
      );
      const bid = window.winningBidsFixture.bot.state!.winningBids.at(-1)!;
      bid.address = address;
      await getAddressBook().saveContact({ name: 'You', address });
    }, otherAddress);
    const otherCell = page.getByTestId('WinningBidsOverlay').locator('tbody tr').last().locator('td').last();
    expect(
      await otherCell.getByText('You', { exact: true }).evaluate(label => getComputedStyle(label).backgroundColor),
    ).toBe('oklch(0.929 0.013 255.508)');
    expect(
      await cell.evaluate(cell => {
        const table = cell.closest('table')!;
        return table.getBoundingClientRect().width <= table.parentElement!.getBoundingClientRect().width;
      }),
    ).toBe(true);
    expect(await cell.getByText(name, { exact: true }).evaluate(label => label.scrollWidth > label.clientWidth)).toBe(
      true,
    );
    await page.evaluate(() => {
      delete window.winningBidsFixture.bot.state!.winningBids[1].fundingAddress;
    });
    await expect.poll(() => cell.innerText()).not.toContain(name);
    expect(await cell.locator('[title]').getAttribute('title')).toBe('');
    await page.evaluate(fundingAddress => {
      window.winningBidsFixture.bot.state!.winningBids[1].fundingAddress = fundingAddress;
    }, fundingAddress);
    await expect.poll(() => cell.innerText()).toContain(name);
    expect(await cell.locator('[title]').getAttribute('title')).toBe('Upstream: Synthetic Contact Upstream');
    await page.evaluate(async address => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
        '/src-vue/stores/addressBook.ts',
      );
      await getAddressBook().saveContact({ name: 'Individual Miner', address });
    }, address);
    await expect.poll(() => cell.innerText()).toContain('Individual Miner');
    expect(await cell.innerText()).not.toContain(name);
    expect(await cell.locator('[title]').getAttribute('title')).toBe('');
    await page.evaluate(async address => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
        '/src-vue/stores/addressBook.ts',
      );
      await getAddressBook().saveContact({
        previousAddress: address,
        address,
        name: 'Individual Miner',
        upstreamName: 'Individual Synthetic Upstream',
      });
    }, address);
    await expect
      .poll(() => cell.locator('[title]').getAttribute('title'))
      .toBe('Upstream: Individual Synthetic Upstream');
    const ownMinerAddress = encodeAddress(new Uint8Array(32).fill(33));
    await page.evaluate(async address => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
        '/src-vue/stores/addressBook.ts',
      );
      const bid = window.winningBidsFixture.bot.state!.winningBids.at(-1)!;
      bid.address = address;
      bid.fundingAddress = getAddressBook().ownAddress;
    }, ownMinerAddress);
    await expect
      .poll(() =>
        otherCell.getByText('You', { exact: true }).evaluate(label => getComputedStyle(label).backgroundColor),
      )
      .toBe('rgb(166, 0, 212)');
    expect(await otherCell.locator('[title]').getAttribute('title')).toBe('Upstream: Your Synthetic Upstream');
    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getConfig } = await browserImport<typeof import('../stores/config.ts')>('/src-vue/stores/config.ts');
      getConfig().upstreamOperator = undefined;
    });
    await expect.poll(() => ownCell.locator('[title]').getAttribute('title')).toBe('');
  });

  it('shows current winning bid ranges and counts other submissions from the loaded frame', async () => {
    const overlay = page.getByTestId('WinningBidsOverlay');
    const table = overlay.getByRole('table', { name: 'Current auction bids' });
    await expect.poll(() => table.locator('tbody tr').count()).toBe(4);
    expect(await table.locator('tbody tr td:nth-child(2)').allInnerTexts()).toEqual([
      '₳63.00 – ₳80.00',
      '₳60.00 – ₳90.00',
      '₳57.00 – ₳100.00',
      '₳52.00 – ₳110.00',
    ]);
    expect(await table.getByRole('columnheader', { name: 'Bid Range', exact: true }).count()).toBe(1);
    expect(await overlay.getByRole('button', { name: /hidden bid|Collapse/ }).count()).toBe(0);
    expect(await overlay.getByRole('button', { name: /Show Previous Frame|Show Current Frame/ }).count()).toBe(0);
    expect(await overlay.locator('footer').count()).toBe(1);
    await expect
      .poll(() => overlay.locator('footer').innerText())
      .toBe('43 other bids were submitted and are no longer in the winning list.');
    expect(await overlay.innerText()).not.toMatch(/Frame #|Closes in|winning bids,|by you/);
  });

  it('caps the overlay height, sticks column headings, and reveals other submissions at the bottom', async () => {
    await page.evaluate(
      addresses => {
        const state = window.winningBidsFixture.bot.state!;
        state.winningBids = addresses.map((address, bidPosition) => ({
          ...state.winningBids[0],
          address,
          bidPosition,
          microgonsPerSeat: 1_234_000_000_000n,
          fundedMaxMicrogonsPerSeat: 1_345_000_000_000n,
        }));
      },
      Array.from({ length: 40 }, (_, index) => encodeAddress(new Uint8Array(32).fill(index + 1))),
    );

    const overlay = page.getByTestId('WinningBidsOverlay');
    const table = overlay.getByRole('table', { name: 'Current auction bids' });
    await expect.poll(() => table.locator('tbody tr').count()).toBe(40);
    const header = overlay.getByRole('heading', { name: 'Winning Bids In Current Frame' }).first();
    for (const width of [1280, 1100]) {
      await page.setViewportSize({ width, height: 700 });
      const headerBefore = await header.boundingBox();
      const overlayBounds = await overlay.boundingBox();
      expect(overlayBounds!.height).toBeLessThanOrEqual((700 * 2) / 3);
      const geometry = await table.evaluate(table => {
        const overlay = table.closest('[data-testid="WinningBidsOverlay"]')!;
        const title = overlay.querySelector('h2')!;
        const head = table.querySelector('thead')!;
        const footer = overlay.querySelector('footer')!;
        const row = table.querySelector('tbody tr')!;
        const cells = row.querySelectorAll('td');
        let scroller = table.parentElement!;
        while (!['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) {
          scroller = scroller.parentElement!;
        }

        scroller.scrollTop = 0;
        const bounds = scroller.getBoundingClientRect();
        const tableBounds = table.getBoundingClientRect();
        const initialHeadTop = head.getBoundingClientRect().top;
        const rightEdge =
          overlay.getBoundingClientRect().right - parseFloat(getComputedStyle(overlay).borderRightWidth);
        const initial = {
          rightInset: rightEdge - bounds.right,
          tableLeftInset: tableBounds.left - bounds.left,
          tableWidth: tableBounds.width,
          contentWidth: scroller.clientWidth,
          topGap: initialHeadTop - bounds.top,
          titleLeftInset: title.getBoundingClientRect().left - bounds.left,
          titleRightInset: rightEdge - title.getBoundingClientRect().right,
          titlePadding: [getComputedStyle(title).paddingLeft, getComputedStyle(title).paddingRight],
          cellPadding: [getComputedStyle(cells[0]).paddingLeft, getComputedStyle(cells[2]).paddingRight],
          rowHeight: row.getBoundingClientRect().height,
          cellsOverflow: [...cells].some(cell => cell.scrollWidth > cell.clientWidth),
          hasOverflow: scroller.scrollHeight > scroller.clientHeight,
          footerBelowScroll: footer.getBoundingClientRect().top >= bounds.bottom,
        };

        scroller.scrollTop = 1;
        const initialScroll = initialHeadTop - head.getBoundingClientRect().top;

        scroller.scrollTop = 80;
        const pinnedTop = head.getBoundingClientRect().top;
        const rowTop = row.getBoundingClientRect().top;

        scroller.scrollTop = 160;
        const headBounds = head.getBoundingClientRect();
        const firstHeading = head.querySelector('th')!.getBoundingClientRect();
        const headerAboveRows =
          document.elementFromPoint(firstHeading.left + 4, headBounds.top + headBounds.height / 2)?.closest('thead') ===
          head;
        const scrolling = {
          initialScroll,
          pinnedInset: pinnedTop - bounds.top,
          pinnedMovement: headBounds.top - pinnedTop,
          rowsScrolled: rowTop - row.getBoundingClientRect().top,
          headerAboveRows,
        };

        scroller.scrollTop = scroller.scrollHeight;
        const footerBounds = footer.getBoundingClientRect();
        return {
          ...initial,
          ...scrolling,
          footerAfterRows: footerBounds.top >= table.getBoundingClientRect().bottom,
          footerVisibleAtBottom: footerBounds.top >= bounds.top && footerBounds.bottom <= bounds.bottom,
        };
      });
      expect(geometry.topGap).toBeCloseTo(2, 0);
      expect(geometry.tableLeftInset).toBeCloseTo(0, 0);
      expect(geometry.titleLeftInset).toBeCloseTo(0, 0);
      expect(geometry.titleRightInset).toBeCloseTo(0, 0);
      expect(geometry.tableWidth).toBeCloseTo(geometry.contentWidth, 0);
      expect(geometry.rightInset).toBeCloseTo(0, 0);
      expect(geometry.pinnedInset).toBeCloseTo(0, 0);
      expect(geometry.pinnedMovement).toBeCloseTo(0, 0);
      expect(geometry).toMatchObject({
        titlePadding: ['20px', '20px'],
        cellPadding: ['20px', '20px'],
        rowHeight: 44,
        cellsOverflow: false,
        hasOverflow: true,
        initialScroll: 1,
        rowsScrolled: 80,
        headerAboveRows: true,
        footerBelowScroll: true,
        footerAfterRows: true,
        footerVisibleAtBottom: true,
      });
      const lastRow = await table.locator('tbody tr').last().boundingBox();
      expect(await overlay.locator('footer').innerText()).toContain('43 other bids');
      expect(lastRow!.y).toBeGreaterThan(headerBefore!.y + headerBefore!.height);
      expect(lastRow!.y + lastRow!.height).toBeLessThan(overlayBounds!.y + overlayBounds!.height);
      expect(await header.boundingBox()).toEqual(headerBefore);
    }
  });

  it('opens capital directly from both dashboard actions and discards cancelled edits', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-capital--change-capital&viewMode=story`);
    await page.getByTestId('MiningCapitalOverlay').getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('MiningCapitalOverlay').waitFor({ state: 'hidden' });
    const dashboard = page.getByTestId('MiningDashboard');
    await dashboard.getByRole('button', { name: /Available Capital/ }).click();
    const overlay = page.getByTestId('MiningCapitalOverlay');
    await overlay.waitFor();
    expect(await overlay.getByRole('heading', { name: 'Adjust Available Capital' }).first().isVisible()).toBe(true);
    const argonInput = overlay.getByTestId('MiningCapitalForm.argonSection').getByTestId('input-number');
    const initialArgon = await argonInput.innerText();
    const capitalBefore = await dashboard.getByTestId('MiningDashboard.botCapital').innerText();
    await argonInput.fill('60000');
    await argonInput.press('Tab');
    expect(await argonInput.innerText()).not.toBe(initialArgon);
    await overlay.getByRole('button', { name: 'Cancel' }).click();
    await overlay.waitFor({ state: 'hidden' });
    expect(await dashboard.getByTestId('MiningDashboard.botCapital').innerText()).toBe(capitalBefore);
    await dashboard.getByRole('button', { name: 'Adjust Capital', exact: true }).click();
    await overlay.waitFor();
    expect(await argonInput.innerText()).toBe(initialArgon);
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'hidden' });
  });

  it('uses zero-based capital scales and stops both sliders at the locked allocation', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-capital--change-capital&viewMode=story`);
    await page.getByTestId('MiningCapitalOverlay').getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('MiningCapitalOverlay').waitFor({ state: 'hidden' });
    await page.evaluate(`Promise.all([
      import('/src-vue/stores/wallets.ts'), import('/src-vue/stores/myMiningSeats.ts')
    ]).then(([{ useWallets }, { getMyMiningSeats }]) => {
      const wallets = useWallets();
      Object.assign(wallets.defaultArgonWallet, {
        availableMicrogons: 751000000n, availableMicronots: 750010000n,
      });
      Object.assign(wallets.miningBotWallet, {
        availableMicrogons: 149500000n, reservedMicrogons: 100500000n,
        availableMicronots: 149510000n, reservedMicronots: 100490000n,
      });
      getMyMiningSeats().allWinningBids = [];
    })`);
    await page.getByTestId('MiningDashboard').getByRole('button', { name: 'Adjust Capital', exact: true }).click();
    const overlay = page.getByTestId('MiningCapitalOverlay');

    for (const asset of ['argon', 'argonot']) {
      const section = overlay.getByTestId(`MiningCapitalForm.${asset}Section`);
      const input = section.getByTestId('input-number');
      const slider = section.getByRole('slider');
      await input.fill('250');
      await input.press('Tab');
      await expect.poll(() => slider.getAttribute('aria-valuenow')).toBe('25');
      expect(await section.getByText('0', { exact: true }).isVisible()).toBe(true);
      expect(await section.getByText('1,000 max', { exact: true }).isVisible()).toBe(true);

      const track = await slider.locator('..').boundingBox();
      const nib = await slider.boundingBox();
      expect(track).not.toBeNull();
      expect(nib).not.toBeNull();
      expect((nib!.x - track!.x) / (track!.width - nib!.width)).toBeCloseTo(0.25, 2);

      // A pointer below the locked portion must stop at the exact minimum,
      // even when that amount is between the slider's whole-token steps.
      await page.mouse.move(nib!.x + nib!.width / 2, nib!.y + nib!.height / 2);
      await page.mouse.down();
      await page.mouse.move(track!.x + track!.width * 0.05, track!.y + track!.height / 2, { steps: 5 });
      await expect.poll(() => input.innerText()).toBe('100.50');
      expect(Number(await slider.getAttribute('aria-valuenow'))).toBeCloseTo(10.05, 6);
      await page.mouse.up();
      const stoppedNib = await slider.boundingBox();
      expect((stoppedNib!.x - track!.x) / (track!.width - stoppedNib!.width)).toBeCloseTo(0.1005, 2);

      await slider.press('ArrowLeft');
      expect(await input.innerText()).toBe('100.50');
      await slider.press('ArrowRight');
      expect(await input.innerText()).toBe('110.00');
      await slider.press('End');
      expect(await input.innerText()).toBe('1,000.00');
      await slider.press('Home');
      expect(await input.innerText()).toBe('100.50');
      expect(Number(await slider.getAttribute('aria-valuenow'))).toBeCloseTo(10.05, 6);
    }
  });

  it('refreshes committed capital after a deposit with bidding paused and preserves it through a retry', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-capital--change-capital&viewMode=story`);
    await page.getByTestId('MiningCapitalOverlay').getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('MiningCapitalOverlay').waitFor({ state: 'hidden' });
    await page.evaluate(`Promise.all([
      import('/src-vue/stores/wallets.ts'), import('/src-vue/stores/myMiningSeats.ts'), import('/src-vue/stores/startup.ts')
    ]).then(([{ useWallets }, { getMyMiningSeats }, { getBot }]) => {
      Object.assign(useWallets().miningBotWallet, { availableMicrogons: 250000000n, reservedMicrogons: 0n });
      getMyMiningSeats().allWinningBids = [{ address: '5SyntheticCurrentBid', subAccountIndex: 0, bidPosition: 0, lastBidAtTick: 2000096, microgonsPerSeat: 500000000n, micronotsStakedPerSeat: 0n }];
      getBot().state.botCapital.microgons = 750000000n;
      getBot().state.isBiddingOpen = false;
    })`);
    const dashboard = page.getByTestId('MiningDashboard');
    const overlay = page.getByTestId('MiningCapitalOverlay');
    const argonSection = overlay.getByTestId('MiningCapitalForm.argonSection');
    const argonInput = argonSection.getByTestId('input-number');
    await dashboard.getByRole('button', { name: /Available Capital/ }).click();
    await expect.poll(() => argonInput.innerText()).toBe('750.00');
    expect(await argonSection.innerText()).toContain('500 locked');
    expect(await dashboard.getByTestId('MiningDashboard.botCapital').innerText()).toContain('250.00 ARGN');
    await overlay.getByRole('button', { name: 'Cancel' }).click();
    await overlay.waitFor({ state: 'hidden' });

    await page.evaluate(`Promise.all([import('/src-vue/stores/wallets.ts'), import('/src-vue/lib/MoveCapital.ts')]).then(([wallets, { MoveCapital }]) => {
      // The external wallet owner has observed a completed deposit; the paused bot still reports 750.
      wallets.useWallets().miningBotWallet.availableMicrogons = 400000000n;
      const actual = new MoveCapital(wallets.getWalletKeys(), {
        data: { txInfos: [] }, pendingBlockTxInfosAtLoad: [], load: async () => undefined,
        findLatestTxAttempt: async () => { throw new Error('Unexpected duplicate capital transfer'); },
      }, async () => {});
      wallets.getMoveCapital().changeAllocation = async input => {
        const result = await actual.changeAllocation(input);
        window.miningCapitalSaved = result === undefined;
        return result;
      };
    })`);
    await dashboard.getByRole('button', { name: 'Adjust Capital', exact: true }).click();
    await expect.poll(() => argonInput.innerText()).toBe('900.00');
    expect(await dashboard.getByTestId('MiningDashboard.botCapital').innerText()).toContain('400.00 ARGN');
    await overlay.getByRole('button', { name: 'Save Changes' }).click();
    await expect.poll(() => page.evaluate<boolean>('Boolean(window.miningCapitalSaved)')).toBe(true);
    await overlay.waitFor({ state: 'hidden' });

    await page.evaluate(`import('/src-vue/stores/mainchain.ts').then(({ getBlockWatch }) => {
      const watch = getBlockWatch();
      const read = watch.getLatestFinalizedSnapshot;
      watch.getLatestFinalizedSnapshot = async () => { watch.getLatestFinalizedSnapshot = read; throw new Error('Synthetic read failure'); };
    })`);
    await dashboard.getByRole('button', { name: 'Adjust Capital', exact: true }).click();
    await expect.poll(() => overlay.getByRole('alert').innerText()).toContain('Mining capital could not be updated');
    expect(await dashboard.getByTestId('MiningDashboard.botCapital').innerText()).toContain('400.00 ARGN');
    await overlay.getByRole('button', { name: 'Try Again' }).click();
    await expect.poll(() => argonInput.innerText()).toBe('900.00');
    expect(await overlay.getByRole('alert').count()).toBe(0);
  });

  it('retains an existing capital transfer across close and reopen and shows its completion', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-capital--capital-change-resumes&viewMode=story`);
    const overlay = page.getByTestId('MiningCapitalOverlay');
    await expect.poll(() => overlay.innerText()).toContain('Changing Mining Capital');
    await expect.poll(() => overlay.innerText()).toContain('Waiting for 3rd Block...');
    expect(await overlay.getByRole('button', { name: 'Save Changes' }).count()).toBe(0);
    await overlay.getByRole('button', { name: 'Close', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    await page.getByTestId('MiningDashboard').getByRole('button', { name: 'Adjust Capital', exact: true }).click();
    await expect.poll(() => overlay.innerText()).toContain('Waiting for 3rd Block...');
    await page.evaluate(`import('/src-vue/stores/wallets.ts').then(({ getMoveCapital }) => {
      getMoveCapital().data.pendingAllocationChange = undefined;
    })`);
    await expect.poll(() => overlay.innerText()).toContain('Your mining capital change is complete.');
    expect(await overlay.getByText('Waiting for 3rd Block...', { exact: true }).count()).toBe(0);
    await overlay.getByRole('button', { name: 'Close', exact: true }).click();
    await overlay.waitFor({ state: 'hidden' });
    await page
      .getByTestId('MiningDashboard')
      .getByRole('button', { name: /Available Capital/ })
      .click();
    await overlay.getByRole('button', { name: 'Save Changes' }).waitFor();
  });

  it('returns from capital progress to an actionable form when the transfer fails', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-capital--capital-change-resumes&viewMode=story`);
    const overlay = page.getByTestId('MiningCapitalOverlay');
    await expect.poll(() => overlay.innerText()).toContain('Changing Mining Capital');
    await page.evaluate(`import('/src-vue/stores/wallets.ts').then(({ getMoveCapital }) => {
      const moveCapital = getMoveCapital();
      moveCapital.data.allocationError = 'Synthetic allocation transfer failure';
      moveCapital.data.pendingAllocationChange = undefined;
    })`);
    await expect.poll(() => overlay.innerText()).toContain('Synthetic allocation transfer failure');
    await overlay.getByRole('button', { name: 'Save Changes' }).waitFor();
    expect(await overlay.getByText('Your mining capital change is complete.', { exact: true }).count()).toBe(0);
    await overlay.getByRole('button', { name: 'Cancel' }).click();
    await overlay.waitFor({ state: 'hidden' });
  });

  it('keeps capital edits visible after a submission error', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=mining-capital--capital-change-submission-error&viewMode=story`);
    const overlay = page.getByTestId('MiningCapitalOverlay');
    await overlay.waitFor();
    const argonInput = overlay.getByTestId('MiningCapitalForm.argonSection').getByTestId('input-number');
    await argonInput.fill('60000');
    await argonInput.press('Tab');
    const editedArgon = await argonInput.innerText();
    await overlay.getByRole('button', { name: 'Save Changes' }).click();
    await expect.poll(() => overlay.innerText()).toContain('The mining capital change could not be signed.');
    expect(await argonInput.innerText()).toBe(editedArgon);
    await overlay.getByRole('button', { name: 'Cancel' }).click();
    await overlay.waitFor({ state: 'hidden' });
  });

  it('distinguishes unavailable current bids after rollover from an empty auction and exits the error state on retry', async () => {
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.client.fetch = (async () => {
        throw new Error('Synthetic current-frame transport failure');
      }) as typeof fixture.client.fetch;
      fixture.miningFrames.currentFrameId = 121;
      fixture.myMiningSeats.latestFrameId = 121;
    });
    const overlay = page.getByTestId('WinningBidsOverlay');
    await expect.poll(() => overlay.getByRole('alert').innerText()).toContain('Unable to load winning bids');
    expect(await overlay.getByText('No current bids').count()).toBe(0);
    expect(await overlay.locator('footer').count()).toBe(0);
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.client.fetch = (async (...args) => {
        const detail = await fixture.fetch('/mining-frame', 120);
        return { ...detail, frameId: args[1] as number, totalBidCount: 1, winningBids: [] };
      }) as typeof fixture.client.fetch;
    });
    await overlay.getByRole('button', { name: 'Try Again' }).click();
    await expect.poll(() => overlay.innerText()).toContain('No current bids');
    expect(await overlay.getByRole('alert').count()).toBe(0);
    expect(await overlay.locator('footer').innerText()).toBe(
      '1 other bid was submitted and is no longer in the winning list.',
    );
  });

  it('rejects a delayed current-frame result after rollover and follows the published mining frame', async () => {
    await page.evaluate(async () => {
      const fixture = window.winningBidsFixture;
      fixture.pendingFrame = await fixture.fetch('/mining-frame', 120);
      fixture.client.fetch = (async (...args) => {
        if (args[1] === 120)
          return new Promise<IMiningFrameDetail>(resolve => {
            fixture.resolveCurrent = resolve;
          });
        const detail = await fixture.fetch('/mining-frame', 120);
        return { ...detail, frameId: args[1] as number, winningBids: [] };
      }) as typeof fixture.client.fetch;
      Object.assign(fixture.bot, { isReady: false });
    });
    const overlay = page.getByTestId('WinningBidsOverlay');
    await expect.poll(() => page.evaluate(() => Boolean(window.winningBidsFixture.resolveCurrent))).toBe(true);
    expect(await overlay.innerText()).toContain('₳63.00');
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      // MiningFrames is deliberately a raw class object; the reactive domain
      // publication is what must move an already-mounted consumer to frame 121.
      fixture.miningFrames.currentFrameId = 121;
      fixture.myMiningSeats.latestFrameId = 121;
    });
    await expect.poll(() => overlay.innerText()).toContain('No current bids');
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.resolveCurrent?.(fixture.pendingFrame!);
    });
    expect(await overlay.innerText()).toContain('No current bids');
    expect(await overlay.innerText()).not.toContain('₳63.00');
  });

  it('retains the latest live bids through a connection failure and replaces them after a successful refresh', async () => {
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.bot.state!.winningBids = [
        { address: '5SyntheticNewWinningBid', subAccountIndex: 0, microgonsPerSeat: 42_000_000n },
      ];
    });
    const overlay = page.getByTestId('WinningBidsOverlay');
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(1);
    await expect.poll(() => overlay.innerText()).toContain('₳42.00');
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.client.fetch = (async () => {
        throw new Error('Synthetic disconnected bot');
      }) as typeof fixture.client.fetch;
      Object.assign(fixture.bot, { isReady: false });
    });
    await expect.poll(() => overlay.getByRole('alert').innerText()).toContain('Showing the last available results');
    expect(await overlay.innerText()).toContain('₳42.00');
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.client.fetch = (async () => {
        const detail = await fixture.fetch('/mining-frame', 120);
        return { ...detail, winningBids: [] };
      }) as typeof fixture.client.fetch;
    });
    await overlay.getByRole('button', { name: 'Try Again' }).click();
    await expect.poll(() => overlay.innerText()).toContain('No current bids');
    expect(await overlay.getByRole('alert').count()).toBe(0);
  });

  it('refreshes current chain bids while the connected bot has no active bidder', async () => {
    const overlay = page.getByTestId('WinningBidsOverlay');
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(4);
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.client.fetch = (async () => {
        const detail = await fixture.fetch('/mining-frame', 120);
        return {
          ...detail,
          totalBidCount: 1,
          winningBids: [
            { address: '5SyntheticExternalBid', microgonsPerSeat: 77_000_000n, micronotsStakedPerSeat: 0n },
          ],
        };
      }) as typeof fixture.client.fetch;
      fixture.bot.state!.currentAuctionSeatCount = undefined;
      fixture.bot.state!.winningBids = [];
      fixture.bot.state!.currentTick += 1;
    });
    await expect.poll(() => overlay.innerText()).toContain('₳77.00');
    expect(await overlay.locator('tbody tr').count()).toBe(1);
    expect(await overlay.locator('footer').innerText()).toBe(
      '0 other bids were submitted and are no longer in the winning list.',
    );
    expect(await overlay.getByText('You', { exact: true }).count()).toBe(0);
  });

  it('does not replace newer live bids with an older pending read when the bidder stops', async () => {
    const overlay = page.getByTestId('WinningBidsOverlay');
    await expect.poll(() => overlay.locator('tbody tr').count()).toBe(4);
    await overlay.locator('h2 button').click();
    await page.evaluate(async () => {
      const fixture = window.winningBidsFixture;
      fixture.pendingFrame = await fixture.fetch('/mining-frame', 120);
      fixture.client.fetch = (async () =>
        new Promise<IMiningFrameDetail>(resolve => {
          fixture.resolveCurrent = resolve;
        })) as typeof fixture.client.fetch;
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const code = await (await fetch('/src-vue/overlays/mining/WinningBidsOverlay.vue')).text();
      const vuePath = code.match(/from "([^"]*\/vue\.js[^"]*)"/)![1];
      const Vue = await browserImport<typeof import('vue')>(vuePath);
      const { default: WinningBidsOverlay } = await browserImport<
        typeof import('../overlays/mining/WinningBidsOverlay.vue')
      >('/src-vue/overlays/mining/WinningBidsOverlay.vue');
      Vue.createApp(WinningBidsOverlay, { isOpen: true }).mount(
        document.body.appendChild(document.createElement('div')),
      );
    });
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.bot.state!.winningBids = [
        { address: '5SyntheticNewWinningBid', subAccountIndex: 0, microgonsPerSeat: 200_000_000n },
      ];
    });
    await expect.poll(() => overlay.innerText()).toContain('₳200.00');
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.bot.state!.currentAuctionSeatCount = undefined;
      fixture.bot.state!.winningBids = [];
    });
    await page.evaluate(() => {
      const fixture = window.winningBidsFixture;
      fixture.resolveCurrent?.(fixture.pendingFrame!);
    });
    await expect.poll(() => overlay.innerText()).toContain('₳200.00');
    expect(await overlay.innerText()).not.toContain('₳63.00');
  });
});
