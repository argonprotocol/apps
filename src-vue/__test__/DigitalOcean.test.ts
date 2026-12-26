// @vitest-environment vue-client
import { expect, it, onTestFinished, vi } from 'vitest';
import { createVNode, nextTick } from 'vue';
import DigitalOcean from '../panels/server-connect/DigitalOcean.vue';
import { createVueTestRenderer } from './helpers/vueRenderer.ts';
import * as configStore from '../stores/config.ts';
import * as walletStore from '../stores/wallets.ts';
import * as tauri from '@tauri-apps/api/core';
import { confirm } from '@tauri-apps/plugin-dialog';
import { AccountSecurity } from '../lib/AccountSecurity.ts';
import { EncryptionSecret, type KeyProtection } from '../lib/EncryptionSecret.ts';
import { createDeferred } from '@argonprotocol/apps-core';

vi.mock('../stores/config.ts', () => ({ getConfig: vi.fn() }));
vi.mock('../stores/wallets.ts', () => ({ getAccountSecurity: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ confirm: vi.fn() }));

it('checks saved provider credentials without revealing them and recovers from rejection in the same form', async () => {
  const savedToken = `dop_v1_${'a'.repeat(64)}`;
  const replacementToken = `dop_v1_${'b'.repeat(64)}`;
  const config = { digitalOceanAccount: { encryptedApiKey: 'saved-ciphertext' }, digitalOceanApiKey: savedToken };
  vi.mocked(configStore.getConfig, { partial: true }).mockReturnValue(config);
  let offline = false;
  vi.stubGlobal('fetch', async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (offline) throw new Error('Network unavailable');
    const token = new Headers(init?.headers).get('Authorization');
    if (token === `Bearer ${savedToken}`) return Response.json({ id: 'Unauthorized' }, { status: 401 });
    if (token === `Bearer ${replacementToken}`) return Response.json({ id: 'unprocessable_entity' }, { status: 422 });
    throw new Error('Unexpected provider credential');
  });

  const { root, renderer } = createVueTestRenderer();
  let ready = false;
  // Render no presentation: keep the production setup, validation, computed state, and ready event active.
  const vnode = createVNode(
    { ...DigitalOcean, render: () => null },
    { mode: 'existing', onReady: (value: boolean) => (ready = value) },
  );
  renderer.render(vnode, root);
  const form = (vnode.component as any).setupState;
  const connect: () => Promise<string | undefined> = form.connect;
  onTestFinished(() => {
    renderer.render(null, root);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  expect(ready).toBe(true);
  expect(form.revealedApiKey).toBe('');
  await expect(connect()).rejects.toThrow('expired or is no longer valid');
  await nextTick();
  expect(ready).toBe(false);
  expect(form.hasApiKeyError).toBe(true);

  form.apiKey = replacementToken;
  await nextTick();
  expect(ready).toBe(true);
  expect(form.hasApiKeyError).toBe(false);
  form.apiKey = '';
  await nextTick();
  expect(ready).toBe(false);
  expect(form.hasApiKeyError).toBe(true);

  form.apiKey = ` ${replacementToken} `;
  await nextTick();
  offline = true;
  await expect(connect()).rejects.toThrow('Network unavailable');
  expect(ready).toBe(true);
  expect(form.hasApiKeyError).toBe(false);
  offline = false;
  await expect(connect()).resolves.toBe(replacementToken);
  expect(form.revealedApiKey).toBe('');
  expect(config.digitalOceanApiKey).toBe(savedToken);
  expect(config.digitalOceanAccount).toEqual({ encryptedApiKey: 'saved-ciphertext' });

  renderer.render(null, root);
  const newAccount = createVNode({ ...DigitalOcean, render: () => null }, { mode: 'new' });
  renderer.render(newAccount, root);
  const newForm = (newAccount.component as any).setupState;
  const connectNewAccount: () => Promise<string | undefined> = newForm.connect;
  expect(newForm.isReady).toBe(false);
  await expect(connectNewAccount()).rejects.toThrow('Enter a DigitalOcean API token');
  newForm.apiKey = replacementToken;
  await nextTick();
  expect(newForm.isReady).toBe(true);
  await expect(connectNewAccount()).resolves.toBe(replacementToken);
});

it('reveals a saved provider token only after approval and clears it on hide and disposal', async () => {
  const token = `dop_v1_${'a'.repeat(64)}`;
  const key = new Uint8Array(32).fill(7);
  const [ciphertext] = await EncryptionSecret.encryptWithKey(key, [token]);
  const config = { digitalOceanAccount: { encryptedApiKey: ciphertext }, digitalOceanApiKey: token };
  vi.mocked(configStore.getConfig, { partial: true }).mockReturnValue(config);

  let protection: KeyProtection = { method: 'none' };
  let nativeError: Error | undefined;
  const pendingDecryption = createDeferred<void>();
  let delayDecryption = false;
  vi.spyOn(tauri, 'invoke').mockImplementation(async (command, args) => {
    if (command === 'keychain_info') return protection;
    if (command === 'keychain_decrypt') {
      if (nativeError) throw nativeError;
      if (delayDecryption) await pendingDecryption.promise;
      return EncryptionSecret.decryptWithKey(key, (args as { ciphertexts: string[] }).ciphertexts);
    }
    throw new Error(`Unexpected native command: ${command}`);
  });
  const security = new AccountSecurity(async prompt => prompt.verify(''));
  vi.spyOn(walletStore, 'getAccountSecurity').mockReturnValue(security);
  vi.mocked(confirm).mockResolvedValue(false);

  const { root, renderer } = createVueTestRenderer();
  const vnode = createVNode({ ...DigitalOcean, render: () => null }, { mode: 'existing' });
  renderer.render(vnode, root);
  const form = (vnode.component as any).setupState;
  const revealApiKey: () => Promise<void> = form.revealApiKey;
  onTestFinished(() => {
    renderer.render(null, root);
    vi.restoreAllMocks();
  });

  await revealApiKey();
  expect(form.revealedApiKey).toBe('');
  vi.mocked(confirm).mockResolvedValue(true);
  await revealApiKey();
  expect(form.revealedApiKey).toBe(token);
  expect(form.apiKey).toBe('');
  await revealApiKey();
  expect(form.revealedApiKey).toBe('');

  protection = { method: 'system' };
  nativeError = new Error('Authentication canceled');
  await revealApiKey();
  expect(form.revealedApiKey).toBe('');
  expect(form.revealError).toContain('Authentication canceled');
  nativeError = undefined;
  await revealApiKey();
  expect(form.revealedApiKey).toBe(token);
  await revealApiKey();

  delayDecryption = true;
  const revealing = revealApiKey();
  await nextTick();
  renderer.render(null, root);
  pendingDecryption.resolve();
  await revealing;
  expect(form.revealedApiKey).toBe('');
  expect(form.apiKey).toBe('');
  expect(config.digitalOceanAccount).toEqual({ encryptedApiKey: ciphertext });
});
