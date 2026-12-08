import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';

describe('Ethereum connector transfer progress', { tags: ['no-argon-network'] }, () => {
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
    server.stdout?.on('data', data => (output = (output + data).slice(-4000)));
    server.stderr?.on('data', data => (output = (output + data).slice(-4000)));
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
    page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
    page.setDefaultTimeout(15_000);
    await page.goto(`${baseUrl}/iframe.html?id=wallets-cross-chain-transfer--inbound-relay&viewMode=story`);
    await page.getByRole('button', { name: 'Create Another Transaction' }).waitFor();
    await page.evaluate(`import('/src-vue/stores/wallets.ts').then(({ useWallets }) => {
      Object.assign(useWallets().ethereumWallets.find(41).data, {
        availableMicrogons: 0n,
        availableMicronots: 0n,
        totalMicrogons: 0n,
        totalMicronots: 0n,
      });
    })`);
  });

  afterEach(async () => {
    await page?.close();
  });

  it('retains pending progress across click-away and close, until Create Another Transaction is selected', async () => {
    const close = page.getByTestId('ConnectorTransfer.close()');
    const progress = page.getByRole('dialog').filter({ has: close });
    const connector = page.locator('[data-wallet-connector-id="41"]').getByRole('button').first();
    expect(await progress.innerText()).toContain('Waiting for Argon proof of 18 Ethereum blocks');

    await page.mouse.click(800, 350);
    await close.waitFor({ state: 'hidden' });
    await page.evaluate(`Promise.all([
      import('/src-vue/stores/moveFromEthereum.ts'),
      import('/src-vue/lib/CrosschainTransferProgress.ts'),
    ]).then(([{ getEthereumMoveTracker }, { setInboundRelayStepProgress }]) => {
      const transfer = getEthereumMoveTracker().data.transfersById['storybook-inbound-transfer'];
      transfer.transferState.progress = setInboundRelayStepProgress(transfer.transferState.progress, {
        progressPct: 70,
        detail: 'Waiting for Argon proof of 24 Ethereum blocks',
      });
    })`);
    await connector.click();
    await expect.poll(() => progress.innerText()).toContain('Waiting for Argon proof of 24 Ethereum blocks');
    expect(await progress.innerText()).not.toContain('Your wallet is empty.');

    await close.click();
    await close.waitFor({ state: 'hidden' });
    await connector.click();
    await expect.poll(() => progress.innerText()).toContain('Waiting for Argon proof of 24 Ethereum blocks');
    await progress.getByRole('button', { name: 'Create Another Transaction' }).click();
    await expect.poll(() => progress.innerText()).toContain('Your wallet is empty. There are no tokens to send.');
    expect(await progress.getByRole('button', { name: 'Create Another Transaction' }).count()).toBe(0);

    await close.click();
    await close.waitFor({ state: 'hidden' });
    await connector.click();
    await expect.poll(() => progress.innerText()).toContain('Your wallet is empty. There are no tokens to send.');
  });

  it.each(['open', 'closed'])('returns to the empty wallet when reopened after completing while %s', async state => {
    const close = page.getByTestId('ConnectorTransfer.close()');
    const progress = page.getByRole('dialog').filter({ has: close });
    if (state === 'closed') {
      await close.click();
      await close.waitFor({ state: 'hidden' });
    }

    await page.evaluate(`Promise.all([
      import('/src-vue/stores/moveFromEthereum.ts'),
      import('/src-vue/lib/CrosschainTransferProgress.ts'),
    ]).then(([{ getEthereumMoveTracker }, { completeInboundTransferProgress }]) => {
      const transfer = getEthereumMoveTracker().data.transfersById['storybook-inbound-transfer'];
      transfer.transferState.progress = completeInboundTransferProgress(transfer.transferState.progress, 'Confirmed on Argon.');
      transfer.transferState.isComplete = true;
      transfer.transferState.hasPersistedTransfer = false;
      transfer.transferState.isSubmitting = false;
    })`);

    if (state === 'open') {
      await expect.poll(() => progress.innerText()).toContain('100.00%');
      expect(await progress.innerText()).toContain('Confirmed on Argon.');
      await close.click();
      await close.waitFor({ state: 'hidden' });
    }
    await page.locator('[data-wallet-connector-id="41"]').getByRole('button').first().click();
    await expect.poll(() => progress.innerText()).toContain('Your wallet is empty. There are no tokens to send.');
    expect(await progress.getByRole('button', { name: 'Create Another Transaction' }).count()).toBe(0);
  });
});
