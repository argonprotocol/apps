// server.test.ts
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import type { ArgonClient } from '@argonprotocol/mainchain';
import WebSocket from 'ws';
import { type BotServer, startServer } from '../src/server.ts';
import Bot from '../src/Bot.ts';
import type { AutoBidder } from '../src/AutoBidder.ts';
import { Storage } from '../src/Storage.ts';
import { History } from '../src/History.ts';
import {
  BotActivityType,
  createDeferred,
  JsonExt,
  NetworkConfig,
  type IEthereumGatewayRelayStatus,
  type JsonRpcResponse,
} from '@argonprotocol/apps-core';

it('drains persisted bot state before exiting on SIGTERM', async () => {
  const directory = await fs.mkdtemp(Path.join(tmpdir(), 'bot-signal-shutdown-'));
  const originalListeners = {
    SIGINT: new Set(process.listeners('SIGINT')),
    SIGTERM: new Set(process.listeners('SIGTERM')),
  };
  const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
  const serverModule = await import('../src/server.ts');
  const serve = vi.spyOn(serverModule, 'startServer');
  const rpc = await import('@argonprotocol/apps-core/src/MainchainRpcProvider.ts');
  vi.spyOn(rpc, 'getMainchainClient').mockResolvedValue({
    query: {},
    on: () => undefined,
    disconnect: async () => undefined,
  } as unknown as ArgonClient);
  let bot: Bot | undefined;
  let stopping: unknown[] = [];

  vi.stubEnv('DATADIR', directory);
  vi.stubEnv('ARCHIVE_NODE_URL', 'ws://127.0.0.1:1');
  vi.stubEnv('LOCAL_RPC_URL', 'ws://127.0.0.1:1');
  vi.stubEnv('MINING_FUNDING_ACCOUNT_ID', 'synthetic-miner');
  vi.stubEnv('VAULT_OPERATOR_ADDRESS', 'synthetic-operator');
  vi.stubEnv('BOT_WATCH_ONLY', 'true');
  vi.stubEnv('PORT', '0');
  vi.doMock('../src/configureNetwork.ts', () => ({
    configureNetwork: async () => NetworkConfig.setNetwork('dev-docker'),
  }));
  vi.spyOn(Bot.prototype, 'start').mockImplementation(async function (this: Bot) {
    this.storage = new Storage(directory);
    this.history = new History(this.storage, 11);
    this.autobidder = {
      stop: async () => undefined,
      subscribeToUpdates: () => undefined,
    } as unknown as AutoBidder;
    this.history.handleReady();
    await this.history.recent;
    this.storage.updateMiningActivities(state => {
      state.revision = 1;
    });
  });

  try {
    await import('../src/index.ts');
    bot = (serve.mock.results[0]?.value as BotServer).bot;
    const handlers = process.listeners('SIGTERM').filter(handler => !originalListeners.SIGTERM.has(handler));
    stopping = handlers.map(handler => handler('SIGTERM'));
    await vi.waitFor(() => expect(bot!.storage.sql.isOpen).toBe(false));
    await Promise.all(stopping);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);

    const reopened = new Storage(directory);
    try {
      expect(reopened.history.get(11).activities.map(activity => activity.type)).toEqual([
        BotActivityType.Ready,
        BotActivityType.Shutdown,
      ]);
      expect(reopened.getMiningActivities().revision).toBe(1);
    } finally {
      reopened.close();
    }
  } finally {
    await Promise.allSettled(stopping);
    const server = serve.mock.results[0]?.value as BotServer | undefined;
    await server?.close().catch(() => undefined);
    bot?.storage.close();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      for (const handler of process.listeners(signal)) {
        if (!originalListeners[signal].has(handler)) process.removeListener(signal, handler);
      }
    }
    vi.doUnmock('../src/configureNetwork.ts');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createMockBot(overrides: Record<string, any> = {}): Bot {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-return
  return {
    isReady: true,
    errorMessage: '',
    currentFrameId: 123,
    miningFeePayerAddresses: ['5SyntheticFunding', '5SyntheticProxy'],
    state: async (startupError: string) => ({ startupError, ok: true }),
    ethereumGatewayProverService: {
      getRelayStatus: async () => ({ isReady: true }),
      runToCheckpoint: async () => ({ outcome: 'Noop' }),
      shutdown: async () => undefined,
    },
    history: { recent: Promise.resolve({ activities: [{ id: 'a1' }] }) },
    storage: {
      bidsFile: (_start: number, _end: number) => ({ get: async () => ({ bids: [] }) }),
      earningsFile: (_frameId: number) => ({ get: async () => ({ earnings: [] }) }),
    },
    ...overrides,
  } as any;
}

describe('BotServer basic behavior', () => {
  let server: BotServer;

  afterEach(async () => {
    if (server) await server.close();
  });

  it('GET /is-ready returns bot.isReady', async () => {
    server = startServer(createMockBot({ isReady: true }), 0);
    await server.waitForListening();
    const { host, port } = server.getAddress();

    const response = await fetch(`http://${host}:${port}/is-ready`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type') ?? '').toContain('application/json');

    const body = await response.json();
    expect(body).toBe(true);
  });

  it('GET /is-ready reports a terminal startup failure', async () => {
    server = startServer(createMockBot({ isReady: false }), 0);
    await server.waitForListening();
    const { host, port } = server.getAddress();

    const pending = await fetch(`http://${host}:${port}/is-ready`);
    expect(pending.status).toBe(200);
    expect(await pending.json()).toBe(false);

    server.startupError = 'Local client has not synchronized';
    const failed = await fetch(`http://${host}:${port}/is-ready`);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: 'Local client has not synchronized' });
  });

  it('GET /ethereum-relay-status returns the gateway prover relay status', async () => {
    server = startServer(
      createMockBot({
        ethereumGatewayProverService: {
          getRelayStatus: async () => ({
            isReady: false,
            reason: 'Vault delegate cannot afford Ethereum gateway relay.',
          }),
        },
      }),
      0,
    );
    await server.waitForListening();
    const { host, port } = server.getAddress();

    const response = await fetch(`http://${host}:${port}/ethereum-relay-status`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type') ?? '').toContain('application/json');

    const body = JsonExt.parse<IEthereumGatewayRelayStatus>(await response.text());
    expect(body).toEqual({
      isReady: false,
      reason: 'Vault delegate cannot afford Ethereum gateway relay.',
    });
  });

  it('WS sends /heartbeat event periodically (we see at least one)', async () => {
    // To avoid waiting 30s, this test just checks we can connect and receive *something*
    // NOTE: With the current implementation, first heartbeat is at 30s.
    // If you want this test fast, see the note below about making heartbeat interval injectable.
    server = startServer(createMockBot(), 0, 100);
    await server.waitForListening();
    const { host, port } = server.getAddress();

    const ws = new WebSocket(`ws://${host}:${port}`);

    const got2Heartbeats = createDeferred<boolean>();
    let heartbeatCount = 0;
    const firstMessage = await new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for message')), 5000);

      ws.on('message', data => {
        const msg: JsonRpcResponse = JsonExt.parse(readMessageData(data));
        if ('event' in msg && msg.event === '/heartbeat') {
          heartbeatCount += 1;
          if (heartbeatCount >= 2) {
            got2Heartbeats.resolve(true);
            clearTimeout(timeout);
            ws.close();
          }
        }
        try {
          resolve(msg);
        } catch (e) {
          reject(e);
        }
      });

      ws.on('error', err => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    expect(firstMessage).toMatchObject({
      jsonrpc: '2.0',
      event: '/heartbeat',
      data: null,
    });
    await expect(got2Heartbeats.promise).resolves.toBe(true);
  });

  it('JSON-RPC routes to /state if bot not ready (or has errors)', async () => {
    server = startServer(
      createMockBot({
        isReady: false,
      }),
      0,
    );
    await server.waitForListening();
    const { host, port } = server.getAddress();

    const ws = new WebSocket(`ws://${host}:${port}`);

    const response = await new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for rpc response')), 5_000);

      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: '/bids', // should be forced to /state because isReady=false
            params: [],
          }),
        );
      });

      ws.on('message', data => {
        const msg = JSON.parse(readMessageData(data));
        if (msg.id === 1) {
          clearTimeout(timeout);
          resolve(msg);
          ws.close();
        }
      });

      ws.on('error', err => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    expect(response.jsonrpc).toBe('2.0');
    expect(response.id).toBe(1);
    expect(response.error).toBeUndefined();
    // From our mock bot.state()
    expect(response.result).toMatchObject({ ok: true });
  });

  it('unknown RPC method returns Method not found error', async () => {
    server = startServer(createMockBot(), 0);
    await server.waitForListening();
    const { host, port } = server.getAddress();

    const ws = new WebSocket(`ws://${host}:${port}`);

    const response = await new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for rpc response')), 5_000);

      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: '/definitely-not-a-real-method',
            params: [],
          }),
        );
      });

      ws.on('message', data => {
        const msg = JSON.parse(readMessageData(data));
        if (msg.id === 2) {
          clearTimeout(timeout);
          resolve(msg);
          ws.close();
        }
      });

      ws.on('error', err => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    expect(response.id).toBe(2);
    expect(response.result).toBeUndefined();
    expect(response.error).toMatchObject({
      code: -32000,
    });
    expect(String(response.error.message)).toContain('Method not found');
  });

  it.each(['/mining-bidding-rules', '/mining-capital-change'])(
    'rejects %s while starting instead of returning a successful state snapshot',
    async method => {
      server = startServer(createMockBot({ isReady: false }), 0);
      await server.waitForListening();
      const { host, port } = server.getAddress();
      const ws = new WebSocket(`ws://${host}:${port}`);
      const response = await new Promise<JsonRpcResponse>((resolve, reject) => {
        ws.once('open', () => ws.send(JsonExt.stringify({ jsonrpc: '2.0', id: 1, method, params: [{}] })));
        ws.once('message', data => resolve(JsonExt.parse(readMessageData(data))));
        ws.once('error', reject);
      });
      ws.close();
      expect(response).toMatchObject({
        id: 1,
        error: { message: expect.stringContaining('The bot is not ready. Try again shortly.') },
      });
      expect(response).not.toHaveProperty('result');
    },
  );
});

function readMessageData(data: WebSocket.RawData): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return data.toString('utf8');
}
