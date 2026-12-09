import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { WebSocket, WebSocketServer } from 'ws';
import { createDeferred } from '@argonprotocol/apps-core';
import type { Config } from '../lib/Config.ts';
import { BootstrapType } from '../interfaces/IConfig.ts';
import { RpcStats } from '../../core/src/RpcStats.ts';
import { logDefaultAppFailureDiagnostics } from '../../e2e/flows/helpers/operationFailure.ts';
import type { IE2EFlowRuntime } from '../../e2e/flows/types.ts';

const state = vi.hoisted(() => ({
  startup: undefined as unknown,
  controller: undefined as unknown,
  archiveClient: undefined as unknown,
  preferredClient: undefined as unknown,
  config: undefined as unknown as Pick<
    Config,
    | 'isLoadedPromise'
    | 'showWelcomeOverlay'
    | 'hasExtensionTreasury'
    | 'hasExtensionOperations'
    | 'bootstrapDetails'
    | 'save'
  >,
}));
vi.mock('../stores/startup.ts', () => ({ useStartupStore: () => state.startup }));
vi.mock('../stores/certificationController.ts', () => ({ useCertificationController: () => state.controller }));
vi.mock('../stores/config.ts', () => ({ getConfig: () => state.config }));
vi.mock('../stores/mainchain.ts', () => ({
  getMiningFrames: () => ({ load: async () => undefined }),
  getMainchainClient: (historical: boolean) =>
    Promise.resolve(historical ? state.archiveClient : state.preferredClient),
}));
vi.mock('../stores/vaults.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../stores/vaults.ts')>()),
  getMyVault: () => {
    throw new Error('Vault loading is unavailable');
  },
}));

beforeEach(() => {
  vi.resetModules();
  state.config = {
    isLoadedPromise: Promise.resolve(),
    showWelcomeOverlay: true,
    hasExtensionTreasury: false,
    hasExtensionOperations: false,
    bootstrapDetails: undefined,
    save: vi.fn(async () => undefined),
  };
  vi.stubGlobal('__ARGON_E2E_AUTO_ENABLE_OPERATIONS__', false);
});

afterEach(() => vi.unstubAllGlobals());

it.each([
  { history: 'imported account', autoEnable: true, welcome: false, bootstrap: false, expectedOperations: true },
  { history: 'first-run welcome', autoEnable: true, welcome: true, bootstrap: false, expectedOperations: false },
  { history: 'recovered access only', autoEnable: false, welcome: false, bootstrap: false, expectedOperations: false },
  { history: 'restored bootstrap', autoEnable: true, welcome: true, bootstrap: true, expectedOperations: true },
])(
  'connects before Config and preserves access after readiness: $history',
  async ({ autoEnable, welcome, bootstrap, expectedOperations }) => {
    const configReady = createDeferred<void>(false);
    state.config = {
      ...state.config,
      isLoadedPromise: configReady.promise,
      showWelcomeOverlay: welcome,
      bootstrapDetails: bootstrap ? { type: BootstrapType.Public, routerHost: '127.0.0.1' } : undefined,
    };
    const startup = reactive({ startup: { isReady: false }, errorMessage: '' });
    state.startup = startup;
    state.controller = { isLoadedPromise: Promise.resolve() };
    vi.stubGlobal('__ARGON_E2E_AUTO_ENABLE_OPERATIONS__', autoEnable);
    const events = new EventTarget();
    vi.stubGlobal('window', {
      setTimeout,
      clearTimeout,
      addEventListener: events.addEventListener.bind(events),
      __ARGON_E2E_VISUALS__: false,
    });
    vi.stubGlobal('document', { querySelectorAll: () => [] });
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('WebSocket', WebSocket);
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>(resolve => server.once('listening', resolve));
    const port = (server.address() as import('node:net').AddressInfo).port;
    vi.stubGlobal('__ARGON_DRIVER_WS__', `ws://127.0.0.1:${port}/?session=synthetic`);
    vi.stubGlobal('__ARGON_APP_ID__', 'synthetic');
    vi.stubGlobal('__ARGON_APP_NAME__', 'Synthetic');
    vi.stubGlobal('__ARGON_APP_INSTANCE__', 'synthetic');
    vi.stubGlobal('__ARGON_NETWORK_NAME__', 'dev-docker');

    const hello = createDeferred<Record<string, unknown>>(false);
    const response = createDeferred<Record<string, unknown>>(false);
    const readyResponse = createDeferred<Record<string, unknown>>(false);
    const connected = createDeferred<WebSocket>(false);
    server.on('connection', socket => {
      connected.resolve(socket);
      socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as Record<string, unknown>;
        if (message.type === 'client.hello') hello.resolve(message);
        if (message.type === 'client.commandResult' && message.id === 'bootstrap') response.resolve(message);
        if (message.type === 'client.commandResult' && message.id === 'ready') readyResponse.resolve(message);
      });
    });
    const { initE2EClient } = await import('../e2e/init.ts');
    const originalConsoleError = console.error;
    const initializing = initE2EClient();
    let deadline = setTimeout(
      () => hello.reject(new Error('Driver did not connect while Config was unavailable.')),
      1_000,
    );

    try {
      expect(await hello.promise).toMatchObject({ type: 'client.hello', session: 'synthetic' });
      clearTimeout(deadline);
      deadline = setTimeout(() => response.reject(new Error('Bootstrap controls waited for Config.')), 1_000);
      (await connected.promise).send(
        JSON.stringify({
          type: 'driver.command',
          id: 'bootstrap',
          command: 'ui.isVisible',
          args: { testId: 'AccountAuthenticationOverlay' },
          session: 'synthetic',
        }),
      );
      expect(await response.promise).toMatchObject({ ok: true, result: { exists: false } });
      expect(state.config.hasExtensionOperations).toBe(false);

      configReady.resolve();
      startup.startup.isReady = true;
      clearTimeout(deadline);
      deadline = setTimeout(() => readyResponse.reject(new Error('Ready account did not become available.')), 1_000);
      (await connected.promise).send(
        JSON.stringify({
          type: 'driver.command',
          id: 'ready',
          command: 'app.waitForReady',
          args: { timeoutMs: 500 },
          session: 'synthetic',
        }),
      );
      expect(await readyResponse.promise).toMatchObject({ ok: true });
      expect(state.config.hasExtensionOperations).toBe(expectedOperations);
      expect(state.config.hasExtensionTreasury).toBe(false);
      expect(state.config.showWelcomeOverlay).toBe(welcome && !bootstrap);
    } finally {
      clearTimeout(deadline);
      configReady.resolve();
      await initializing;
      (await connected.promise).terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      console.error = originalConsoleError;
    }
  },
);

it('does not report a loaded Config as ready before startup and the main UI are ready', async () => {
  const startup = reactive({ startup: { isReady: false }, errorMessage: '' });
  const controllerReady = createDeferred<void>(false);
  state.startup = startup;
  state.controller = { isLoadedPromise: controllerReady.promise };
  vi.stubGlobal('window', { setTimeout, clearTimeout, __ARGON_E2E_VISUALS__: false });
  vi.stubGlobal('document', { querySelectorAll: () => [] });
  const { runCommand } = await import('../e2e/commands.ts');
  expect(
    await runCommand(
      'ui.isVisible',
      { testId: 'AccountAuthenticationOverlay', readyTimeoutMs: 50 },
      { session: 'synthetic' },
    ),
  ).toMatchObject({ ok: true });
  let settled = false;
  const waiting = runCommand('app.waitForReady', { timeoutMs: 1_000 }, { session: 'synthetic' }).then(result => {
    settled = true;
    return result;
  });

  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    startup.startup.isReady = true;
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    controllerReady.resolve();
    expect(await waiting).toMatchObject({ ok: true });
  } finally {
    startup.startup.isReady = true;
    controllerReady.resolve();
    await waiting;
  }
});

it('reports startup failure for account queries before entering account domains', async () => {
  state.startup = reactive({ startup: undefined, errorMessage: 'Synthetic import could not finish.' });
  vi.stubGlobal('__ARGON_DRIVER_WS__', 'ws://127.0.0.1:1');
  vi.stubGlobal('window', { setTimeout, clearTimeout, __ARGON_E2E_VISUALS__: false });
  const { runCommand } = await import('../e2e/commands.ts');

  expect(
    await runCommand(
      'command.queryApp',
      { fn: '(refs) => refs.config.showWelcomeOverlay', timeoutMs: 100 },
      { session: 'synthetic' },
    ),
  ).toMatchObject({ ok: false, error: { code: 'startup_failed', message: 'Synthetic import could not finish.' } });
});

it('reports RPC failures without entering unavailable domain loading', async () => {
  vi.stubGlobal('__ARGON_DRIVER_WS__', 'ws://127.0.0.1:1');
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  const archiveStats = new RpcStats();
  await archiveStats.request('chain_getHeader', [], false, async () => null);
  const stats = new RpcStats();
  await stats
    .request('state_call', ['TransactionPaymentApi_query_info', 'synthetic-payload'], false, async () => {
      throw new Error('Synthetic RPC timeout');
    })
    .catch(() => undefined);
  state.archiveClient = {
    get stats() {
      return { calls: archiveStats.snapshot() };
    },
  };
  state.preferredClient = {
    get stats() {
      return { calls: stats.snapshot() };
    },
  };
  const { runCommand } = await import('../e2e/commands.ts');

  const result = await runCommand('app.getRpcStats', { timeoutMs: 100 }, { session: 'synthetic' });

  expect(result).toMatchObject({
    ok: true,
    result: {
      preferredUsesArchive: false,
      archive: { calls: { methods: { chain_getHeader: { requests: 1, errors: 0 } } } },
      preferred: { calls: { methods: { 'state_call.TransactionPaymentApi_query_info': { requests: 1, errors: 1 } } } },
    },
  });
  expect(JSON.stringify(result)).not.toContain('synthetic-payload');

  const flow: Pick<IE2EFlowRuntime, 'command' | 'isVisible' | 'count' | 'getAttribute' | 'getText'> = {
    command: async <T>(command: string, args?: Record<string, unknown>) => {
      const response = await runCommand(command, args ?? {}, { session: 'synthetic' });
      if (!response.ok) throw new Error('Synthetic driver command failed');
      return response.result as T;
    },
    isVisible: async () => ({ ok: true, visible: false, exists: false, enabled: false, clickable: false }),
    count: async () => 0,
    getAttribute: async () => null,
    getText: async () => '',
  };
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await logDefaultAppFailureDiagnostics({ flow }, 'synthetic-operation', {}, new Error('Synthetic RPC timeout'));
    const message = String(log.mock.calls[0][0]);
    const diagnostics = JSON.parse(message.split('default diagnostics ')[1]);
    expect(diagnostics).toMatchObject({
      rpcStats: {
        preferred: {
          calls: { methods: { 'state_call.TransactionPaymentApi_query_info': { requests: 1, errors: 1 } } },
        },
      },
    });
    expect(message).not.toContain('synthetic-payload');
  } finally {
    log.mockRestore();
  }

  state.preferredClient = new Promise(() => undefined);
  expect(await runCommand('app.getRpcStats', { timeoutMs: 10 }, { session: 'synthetic' })).toMatchObject({
    ok: false,
    error: { code: 'timeout' },
  });
});
