import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import type { getMyVault } from '../stores/vaults.ts';
import type { getArgonBonds } from '../stores/argonBonds.ts';

declare global {
  interface Window {
    vaultMembersFixture: {
      myVault: ReturnType<typeof getMyVault>;
      bonds: ReturnType<typeof getArgonBonds>;
    };
  }
}

describe('Vault members and assets', { tags: ['no-argon-network'] }, () => {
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
        if ((await fetch(`${baseUrl}/index.json`, { signal: AbortSignal.timeout(1000) })).ok) break;
      } catch {
        // The owned preview is still starting.
      }
      await new Promise(resolve => setTimeout(resolve, 100));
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
    page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-members--current-members&viewMode=story`);
    await page.getByTestId('MembersOverlay').waitFor();
    await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.hasAttribute('inert'));
    await page.evaluate(() => document.querySelector('[role="dialog"]')!.removeAttribute('inert'));
    await page.keyboard.press('Escape');
    await page.getByTestId('MembersOverlay').waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      // Only external store accessors are synthetic. The app frame, navigation,
      // Vaulting screen, breakdown selectors and overlays run production code.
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
      const { default: AppScreen } = await browserImport<typeof import('../../.storybook/components/AppScreen.vue')>(
        '/.storybook/components/AppScreen.vue',
      );
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      const { getWalletKeys } =
        await browserImport<typeof import('../stores/wallets.ts')>('/src-vue/stores/wallets.ts');
      const { getArgonBonds } = await browserImport<typeof import('../stores/argonBonds.ts')>(
        '/src-vue/stores/argonBonds.ts',
      );
      window.vaultMembersFixture = { myVault: getMyVault(), bonds: getArgonBonds() };
      getWalletKeys().defaultArgonAddress = getMyVault().walletKeys.vaultingAddress;
      window.vaultMembersFixture.myVault.data.isLoaded = true;
      const host = document.createElement('div');
      host.style.cssText = 'width:1200px;height:850px';
      document.body.append(host);
      Vue.createApp({
        components: { AppScreen, Vaulting },
        template:
          '<AppScreen interactive interactiveNavigation scenarioLabel="Synthetic navigation scenario"><Vaulting /></AppScreen>',
      }).mount(host);
    });
  });

  it('opens the matching overlay from dashboard and LeftBar controls, including empty holdings', async () => {
    const dashboard = page.getByTestId('VaultingDashboard');
    const membersOverlay = page.getByTestId('MembersOverlay');
    const assetsOverlay = page.getByTestId('VaultingAssetsOverlay');
    const members = membersOverlay.getByRole('table', { name: 'Vault members' });
    const assets = assetsOverlay.getByRole('table', { name: 'Vault assets' });

    await dashboard.getByRole('button', { name: 'View vault members', exact: true }).click();
    expect(await page.getByRole('dialog', { name: 'Members', exact: true }).isVisible()).toBe(true);
    expect(await assetsOverlay.count()).toBe(0);
    await expect.poll(() => members.locator('tbody tr').count()).toBe(3);
    expect(await members.locator('tbody tr').first().locator('td').allInnerTexts()).toEqual([
      expect.stringMatching(/5Synthet\.\.\.ltOperator\s*You/),
      '560',
      '3 (0.2 BTC, ₳2,400)',
    ]);
    expect(
      await members
        .getByRole('row', { name: /Northstar Member/ })
        .locator('td')
        .allInnerTexts(),
    ).toEqual([expect.stringContaining('Northstar Member'), '310', '1 (0.037 BTC, ₳444)']);
    expect(await members.getByTitle('5SyntheticPendingBondOwner', { exact: true }).count()).toBe(1);
    const ownAccount = members
      .locator('tbody tr')
      .first()
      .getByRole('button', { name: /^Copy member account address:/ });
    expect(await ownAccount.locator('[title]').getAttribute('title')).toBe('5SyntheticVaultOperator');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await ownAccount.click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('5SyntheticVaultOperator');
    await page.keyboard.press('Escape');
    await membersOverlay.waitFor({ state: 'detached' });

    await dashboard.getByRole('button', { name: 'View vault assets', exact: true }).click();
    expect(await page.getByRole('dialog', { name: 'Stabilization Assets', exact: true }).isVisible()).toBe(true);
    expect(await membersOverlay.count()).toBe(0);
    expect(await assets.locator('tbody tr').count()).toBe(8);
    await page.keyboard.press('Escape');
    await assetsOverlay.waitFor({ state: 'detached' });

    const vaultingLinks = page.getByTestId('LeftBar.goto(TopTab.Vaulting)');
    await vaultingLinks.getByRole('button', { name: /3 Members/ }).click();
    expect(await members.isVisible()).toBe(true);
    expect(await assetsOverlay.count()).toBe(0);
    await page.keyboard.press('Escape');
    await membersOverlay.waitFor({ state: 'detached' });
    await vaultingLinks.getByRole('button', { name: /8 Stabilization Assets/ }).click();
    expect(await assets.isVisible()).toBe(true);
    expect(await membersOverlay.count()).toBe(0);
    await page.keyboard.press('Escape');
    await assetsOverlay.waitFor({ state: 'detached' });

    await page.evaluate(() => {
      const { myVault, bonds } = window.vaultMembersFixture;
      myVault.bitcoinLocks.getAllLocks = () => [];
      bonds.data.vaultsById[7].bondLots = [];
      myVault.data.externalLocks = {};
      myVault.data.argonotCommitment = {
        ...myVault.data.argonotCommitment,
        heldMicronots: 0n,
        committedMicronots: 0n,
      };
    });
    const memberCount = dashboard.getByRole('button', { name: 'View vault members' });
    await expect.poll(() => memberCount.innerText()).toMatch(/1\s+Member$/);
    await memberCount.click();
    expect(await members.locator('tbody tr').count()).toBe(1);
    expect(await members.locator('tbody tr').first().locator('td').allInnerTexts()).toEqual([
      expect.stringMatching(/5Synthet\.\.\.ltOperator\s*You/),
      '0',
      '0 (0 BTC, ₳0)',
    ]);
    expect(await assetsOverlay.count()).toBe(0);
    await page.keyboard.press('Escape');
    await membersOverlay.waitFor({ state: 'detached' });

    const assetCount = dashboard.getByRole('button', { name: 'View vault assets' });
    expect(await assetCount.innerText()).toMatch(/0\s+Stabilization Assets$/);
    await assetCount.click();
    expect(await assets.innerText()).toContain('No assets attached to this vault.');
    expect(await membersOverlay.count()).toBe(0);
    await page.keyboard.press('Escape');
    await assetsOverlay.waitFor({ state: 'detached' });

    await dashboard.getByRole('button', { name: 'View vault assets', exact: true }).focus();
    await page.keyboard.press('Space');
    await assets.waitFor();
    expect(await assets.innerText()).toContain('No assets attached to this vault.');
    expect(await membersOverlay.count()).toBe(0);
  });

  it('replaces ten loading rows with the published members in the mounted overlay', async () => {
    await page.goto(`${baseUrl}/iframe.html?id=vaulting-members--loading&viewMode=story`);
    const overlay = page.getByTestId('MembersOverlay');
    await overlay.waitFor();
    await page.evaluate(() => document.querySelector('[role="dialog"]')!.removeAttribute('inert'));
    const table = overlay.getByRole('table', { name: 'Vault members' });
    expect(await table.getAttribute('aria-busy')).toBe('true');
    expect(await table.locator('tbody tr').count()).toBe(10);
    expect(await table.locator('tbody td').count()).toBe(30);
    expect(await overlay.getByRole('button', { name: 'Previous', exact: true }).isDisabled()).toBe(true);
    expect(await overlay.getByRole('button', { name: 'Next', exact: true }).isDisabled()).toBe(true);
    await page.evaluate(async () => {
      // Only the domain's published readiness changes; member selection and rendering remain real.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { getMyVault } = await browserImport<typeof import('../stores/vaults.ts')>('/src-vue/stores/vaults.ts');
      getMyVault().data.isLoaded = true;
    });
    await expect.poll(() => table.getAttribute('aria-busy')).toBe('false');
    expect(await table.locator('tbody tr').count()).toBe(3);
    expect(await table.getByTitle('5SyntheticVaultOperator', { exact: true }).count()).toBe(1);
    expect(await overlay.getByRole('navigation', { name: 'Members pagination' }).count()).toBe(0);
  });

  it('paginates members, uses saved contact labels, resets on reopen and clamps after membership shrinks', async () => {
    await page.evaluate(async () => {
      // Real bond lots feed the production breakdown; only published external inputs are synthetic.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { getAddressBook } = await browserImport<typeof import('../stores/addressBook.ts')>(
        '/src-vue/stores/addressBook.ts',
      );
      const { myVault, bonds } = window.vaultMembersFixture;
      myVault.bitcoinLocks.getAllLocks = () => [];
      myVault.data.externalLocks = {};
      const state = bonds.data.vaultsById[myVault.vaultId!];
      const { id: _id, ...lotState } = state.bondLots[0];
      state.bondLots = Array.from(
        { length: 22 },
        (_, index) =>
          new BondLot(100 + index, { ...lotState, owner: `5SyntheticVaultMember${index + 1}`, bonds: index + 1 }),
      );
      getAddressBook().data.contacts = [
        {
          address: '5SyntheticVaultMember1',
          name: 'Saved Member',
          createdAt: new Date('2026-08-01T00:00:00Z'),
          updatedAt: new Date('2026-08-01T00:00:00Z'),
        },
      ];
    });
    const button = page.getByTestId('VaultingDashboard').getByRole('button', { name: 'View vault members' });
    await button.click();
    const overlay = page.getByTestId('MembersOverlay');
    const rows = overlay.locator('tbody tr');
    const pagination = overlay.getByRole('navigation', { name: 'Members pagination' });
    const next = pagination.getByRole('button', { name: 'Next', exact: true });
    expect(await rows.count()).toBe(10);
    expect(await pagination.innerText()).toContain('Page 1 of 3');
    expect(await rows.nth(1).getByText('Saved Member', { exact: true }).count()).toBe(1);
    expect(await rows.nth(1).getByTitle('5SyntheticVaultMember1', { exact: true }).count()).toBe(1);
    await next.click();
    expect(await pagination.innerText()).toContain('Page 2 of 3');
    expect(await rows.first().getByTitle('5SyntheticVaultMember10', { exact: true }).count()).toBe(1);
    expect(await rows.first().locator('td').nth(1).innerText()).toBe('10');
    await next.click();
    expect(await rows.count()).toBe(3);
    expect(await next.isDisabled()).toBe(true);
    await page.keyboard.press('Escape');
    await overlay.waitFor({ state: 'detached' });
    await button.click();
    expect(await pagination.innerText()).toContain('Page 1 of 3');
    await next.click();
    await next.click();
    await page.evaluate(() => {
      const { myVault, bonds } = window.vaultMembersFixture;
      bonds.data.vaultsById[myVault.vaultId!].bondLots = bonds.data.vaultsById[myVault.vaultId!].bondLots.slice(0, 4);
    });
    await expect.poll(() => rows.count()).toBe(5);
    expect(await rows.first().getByText('You', { exact: true }).count()).toBe(1);
    expect(await pagination.count()).toBe(0);
  });

  it('keeps individual assets and member totals live across separate overlays', async () => {
    const dashboard = page.getByTestId('VaultingDashboard');
    await dashboard.getByRole('button', { name: 'View vault assets' }).click();
    const assetsOverlay = page.getByTestId('VaultingAssetsOverlay');
    const assets = assetsOverlay.getByRole('table', { name: 'Vault assets' });
    expect(await assets.locator('tbody tr').count()).toBe(8);
    expect(
      (
        await assets
          .getByRole('row', { name: /Argonots/ })
          .locator('td')
          .allInnerTexts()
      ).map(text => text.trim()),
    ).toEqual(['Argonots', expect.stringMatching(/5Synthet\.\.\.ltOperator\s*You/), 'Held', '750 ARGNOT']);
    expect(
      (
        await assets
          .getByRole('row', { name: /Lot #71/ })
          .locator('td')
          .allInnerTexts()
      ).map(text => text.trim()),
    ).toEqual([
      expect.stringContaining('Argon Bonds'),
      expect.stringMatching(/5Synthet\.\.\.ltOperator\s*You/),
      'Active',
      '560 bonds',
    ]);
    expect(
      (
        await assets
          .getByRole('row', { name: /Lock #2001/ })
          .locator('td')
          .allInnerTexts()
      ).map(text => text.trim()),
    ).toEqual([
      expect.stringContaining('Bitcoin Liquid'),
      expect.stringMatching(/5Synthet\.\.\.ltOperator\s*You/),
      'Secured',
      '0.131 BTC',
    ]);
    const ownAccount = assets
      .getByRole('row', { name: /Lot #71/ })
      .getByRole('button', { name: 'Copy owner account address' });
    expect(await ownAccount.locator('[title]').getAttribute('title')).toBe('5SyntheticVaultOperator');
    const addressBounds = (await ownAccount.locator('.font-mono').boundingBox())!;
    const ownLabelBounds = (await ownAccount.getByText('You', { exact: true }).boundingBox())!;
    expect(ownLabelBounds.x).toBeGreaterThan(addressBounds.x);
    expect(ownLabelBounds.y).toBeLessThan(addressBounds.y + addressBounds.height);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await ownAccount.click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('5SyntheticVaultOperator');
    const invitedOwner = assets
      .getByRole('row', { name: /Lot #72/ })
      .locator('td')
      .nth(1);
    expect(await invitedOwner.getByText('Northstar Member', { exact: true }).isVisible()).toBe(true);
    expect(
      await assets
        .getByRole('row', { name: /Lot #73/ })
        .locator('.rounded-full')
        .count(),
    ).toBe(0);
    expect(await dashboard.locator('[aria-label="View vault assets"]').innerText()).toMatch(
      /8\s+Stabilization Assets$/,
    );

    await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const browserImport = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
      const { BondLot } = await browserImport<typeof import('../../core/src/BondLot.ts')>('/core/src/BondLot.ts');
      const { myVault, bonds } = window.vaultMembersFixture;
      const localLocks = myVault.bitcoinLocks.getAllLocks();
      const duplicate = { ...localLocks[0], ...myVault.data.externalLocks[2101].lockDetails, uuid: 'duplicate-lock' };
      myVault.bitcoinLocks.getAllLocks = () => [...localLocks, duplicate];
      myVault.data.externalLocks = { ...myVault.data.externalLocks };
      const state = bonds.data.vaultsById[7];
      const { id: _id, ...lotState } = state.bondLots[1];
      state.bondLots = [...state.bondLots, new BondLot(74, { ...lotState, bonds: 40 })];
    });
    await expect.poll(() => assets.locator('tbody tr').count()).toBe(9);
    expect(await assets.getByRole('row', { name: /Lock #2101/ }).count()).toBe(1);
    expect(await assets.getByRole('row', { name: /Lot #74/ }).innerText()).toContain('40 bonds');

    await page.evaluate(() => {
      const { bonds } = window.vaultMembersFixture;
      bonds.data.vaultsById[7].bondLots = bonds.data.vaultsById[7].bondLots.filter(lot => lot.id !== 73);
    });
    await expect.poll(() => assets.locator('tbody tr').count()).toBe(8);
    expect(await assets.getByRole('row', { name: /Lot #73/ }).count()).toBe(0);
    expect(await dashboard.locator('[aria-label="View vault assets"]').innerText()).toMatch(
      /8\s+Stabilization Assets$/,
    );
    await page.keyboard.press('Escape');
    await assetsOverlay.waitFor({ state: 'detached' });

    await dashboard.getByRole('button', { name: 'View vault members' }).click();
    const membersOverlay = page.getByTestId('MembersOverlay');
    const members = membersOverlay.getByRole('table', { name: 'Vault members' });
    expect(await members.locator('tbody tr').count()).toBe(2);
    const member = members.getByRole('row', { name: /Northstar Member/ });
    expect(await member.locator('td').allInnerTexts()).toEqual([
      expect.stringContaining('Northstar Member'),
      '350',
      '1 (0.037 BTC, ₳444)',
    ]);
    expect(await assetsOverlay.count()).toBe(0);
    await page.evaluate(() => {
      const { bonds } = window.vaultMembersFixture;
      bonds.data.vaultsById[7].bondLots = bonds.data.vaultsById[7].bondLots.filter(lot => lot.id !== 74);
    });
    await expect
      .poll(() => member.locator('td').allInnerTexts())
      .toEqual([expect.stringContaining('Northstar Member'), '310', '1 (0.037 BTC, ₳444)']);
    expect(await dashboard.locator('[aria-label="View vault members"]').innerText()).toMatch(/2\s+Members$/);

    await page.evaluate(() => {
      const { myVault } = window.vaultMembersFixture;
      const lock = myVault.data.externalLocks[2101];
      myVault.data.externalLocks = {
        ...myVault.data.externalLocks,
        2101: { ...lock, lockDetails: { ...lock.lockDetails, fissionedSatoshis: 1_234_567n } },
      };
    });
    await expect.poll(() => member.locator('td').last().innerText()).toBe('1 (0.01234567 BTC, ₳148)');
    await page.keyboard.press('Escape');
    await membersOverlay.waitFor({ state: 'detached' });

    await dashboard.getByRole('button', { name: 'View vault assets', exact: true }).click();
    expect(await assets.locator('tbody tr').count()).toBe(7);
    expect(await assets.getByRole('row', { name: /Lot #74/ }).count()).toBe(0);
    expect(await dashboard.locator('[aria-label="View vault assets"]').innerText()).toMatch(
      /7\s+Stabilization Assets$/,
    );
  });
});
