import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { TypeRegistry } from '@polkadot/types';
import { MainchainApi } from '@argonprotocol/runtime-client';
import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import { MainchainHttpProvider, MainchainWsProvider } from '../src/MainchainRpcProvider.ts';
import { RpcStats } from '../src/RpcStats.ts';
import { createDeferred } from '../src/Deferred.ts';

describe.each([
  { name: 'WebSocket', Provider: MainchainWsProvider, scheme: 'ws' },
  { name: 'HTTP', Provider: MainchainHttpProvider, scheme: 'http' },
])('$name RPC cache', ({ Provider, scheme }) => {
  let server: ReturnType<typeof createServer>;
  let websocketServer: WebSocketServer;
  let provider: MainchainHttpProvider | MainchainWsProvider;
  let result: unknown;
  let shouldFail: boolean;
  let responseGate: Promise<void> | undefined;
  let respondWith: ((method: string, params: unknown[]) => unknown) | undefined;
  const blockHash = `0x${'11'.repeat(32)}`;
  const header = { number: '0x9', parentHash: `0x${'22'.repeat(32)}` };

  beforeEach(async () => {
    result = null;
    shouldFail = false;
    responseGate = undefined;
    respondWith = undefined;
    async function respond(body: string) {
      const { id, method, params } = JSON.parse(body);
      if (shouldFail) {
        return JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: 'Historical state temporarily unavailable' },
        });
      }

      const value = respondWith ? await respondWith(method, params) : result;
      return JSON.stringify({ jsonrpc: '2.0', id, result: value });
    }

    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      await responseGate;
      response.setHeader('Content-Type', 'application/json');
      response.end(await respond(Buffer.concat(chunks).toString()));
    });
    websocketServer = new WebSocketServer({ server });
    websocketServer.on('connection', socket => {
      socket.on('message', async bytes => {
        await responseGate;
        socket.send(await respond(bytes.toString()));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test RPC address');
    provider = new Provider(`${scheme}://127.0.0.1:${address.port}`);
    if ('isReady' in provider) await provider.isReady;
  });

  afterEach(async () => {
    await provider?.disconnect();
    for (const socket of websocketServer.clients) socket.terminate();
    await new Promise<void>(resolve => websocketServer.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('recovers missing and failed historical reads, retains valid cached data through an RPC outage, and reads advancing live headers', async () => {
    await expect(provider.send('chain_getHeader', [blockHash], true)).resolves.toBeNull();

    result = header;
    await expect(provider.send('chain_getHeader', [blockHash], true)).resolves.toEqual(header);
    shouldFail = true;
    await expect(provider.send('chain_getHeader', [blockHash], true)).resolves.toEqual(header);

    const otherHash = `0x${'33'.repeat(32)}`;
    await expect(provider.send('chain_getHeader', [otherHash], true)).rejects.toThrow(
      'Historical state temporarily unavailable',
    );
    shouldFail = false;
    await expect(provider.send('chain_getHeader', [otherHash], true)).resolves.toEqual(header);

    await expect(provider.send('chain_getHeader', [], false)).resolves.toEqual(header);
    result = { ...header, number: '0xa' };
    await expect(provider.send('chain_getHeader', [], false)).resolves.toEqual(result);

    expect(provider.stats.calls.total).toMatchObject({ requests: 6, cacheHits: 1, errors: 1, pending: 0 });
    expect(provider.stats.total.requests).toBe(6);
    expect(provider.stats.calls.methods.chain_getHeader).toMatchObject({ requests: 6, cacheHits: 1, errors: 1 });
  });

  it('measures network concurrency and batched storage reads without retaining account keys or results', async () => {
    const accountPrefix = `0x${'ab'.repeat(32)}`;
    const eventsPrefix = `0x${'cd'.repeat(32)}`;
    const accountSuffix = '1234567890abcdef'.repeat(4);
    provider.rpcStats.nameStorage(accountPrefix, 'system.account');
    provider.rpcStats.nameStorage(eventsPrefix, 'system.events');
    result = 'private-response-value';

    let release!: () => void;
    responseGate = new Promise<void>(resolve => (release = resolve));
    const first = provider.send('state_getStorage', [accountPrefix + accountSuffix], true);
    const duplicate = provider.send('state_getStorage', [accountPrefix + accountSuffix], true);
    const batch = provider.send('state_queryStorageAt', [[accountPrefix + accountSuffix, eventsPrefix]], true);
    try {
      expect(provider.stats.calls.total).toMatchObject({ requests: 2, cacheHits: 1, pending: 2, peakPending: 2 });
      expect(provider.stats.calls.storage).toEqual({ 'system.account': 2, 'system.events': 1 });
    } finally {
      release();
      await Promise.all([first, duplicate, batch]);
    }

    const stats = provider.stats;
    expect(stats.total.requests).toBe(2);
    expect(stats.calls.total).toMatchObject({ requests: 2, cacheHits: 1, pending: 0, peakPending: 2 });
    expect(stats.calls.total.totalMs).toBeGreaterThan(0);
    expect(JSON.stringify(stats)).not.toContain(accountSuffix);
    expect(JSON.stringify(stats)).not.toContain(result);
  });

  it('recovers decoded reads on the same client after a missing header while another block read completes', async () => {
    const source = await readRuntimeSource('1.8.2');
    const metadata = JSON.parse(source.metadataSource!).result;
    const genesisHash = `0x${'33'.repeat(32)}`;
    const metadataKey = `${genesisHash}-164`;
    const registry = new TypeRegistry();
    const recoveringHeader = registry.createType('Header', { ...header, number: 9 });
    const recoveringHash = recoveringHeader.hash.toHex();
    const healthyHeader = registry.createType('Header', { number: 10, parentHash: recoveringHash });
    const healthyHash = healthyHeader.hash.toHex();
    const runtimeVersion = registry.createType('RuntimeVersion', { specName: 'argon', specVersion: 164 }).toJSON();
    const healthyRequested = createDeferred<void>();
    const releaseHealthy = createDeferred<void>();
    let headerMissing = false;
    let holdHealthyBlock = false;

    respondWith = async (method, params) => {
      if (method === 'chain_getBlockHash') return genesisHash;
      if (method === 'system_chain') return 'Argon Cache Test';
      if (method === 'system_properties') return { ss58Format: 42 };
      if (method === 'rpc_methods') return { version: 1, methods: [] };
      if (method === 'state_getRuntimeVersion') return runtimeVersion;
      if (method === 'state_subscribeRuntimeVersion') return 1;
      if (method === 'state_unsubscribeRuntimeVersion') return true;
      if (method === 'chain_getHeader') {
        if (params[0] === recoveringHash && headerMissing) return null;
        return params[0] === healthyHash ? healthyHeader.toJSON() : recoveringHeader.toJSON();
      }
      if (method === 'chain_getBlock') {
        if (params[0] === healthyHash && holdHealthyBlock) {
          healthyRequested.resolve();
          await releaseHealthy.promise;
        }
        const blockHeader = params[0] === healthyHash ? healthyHeader : recoveringHeader;
        return { block: { header: blockHeader.toJSON(), extrinsics: [] }, justifications: null };
      }
      throw new Error(`Unexpected test RPC method: ${method}`);
    };

    const client = await MainchainApi.create({
      provider,
      metadata: { [metadataKey]: metadata },
      noInitWarn: true,
      throwOnConnect: true,
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    try {
      expect((await client.rpc.chain.getBlock(healthyHash)).block.header.number.toNumber()).toBe(10);
      const warmRequests = provider.rpcStats.snapshot().total.requests;
      expect((await client.rpc.chain.getBlock(healthyHash)).block.header.hash.toHex()).toBe(healthyHash);
      expect(provider.rpcStats.snapshot().total.requests).toBe(warmRequests);
      await vi.advanceTimersByTimeAsync(2_000);

      // Expire transport results while keeping the successful registry lookup warm.
      clock.mockReturnValue(32_000);
      holdHealthyBlock = true;
      const healthy = client.rpc.chain.getBlock(healthyHash);
      await healthyRequested.promise;
      headerMissing = true;
      await expect(client.rpc.chain.getBlock(recoveringHash)).rejects.toThrow('Unable to retrieve header and parent');
      releaseHealthy.resolve();
      expect((await healthy).block.header.hash.toHex()).toBe(healthyHash);

      headerMissing = false;
      expect(await client.rpc.chain.getHeader.raw(recoveringHash)).not.toBeNull();
      const recovered = await client.rpc.chain.getBlock(recoveringHash);
      expect(recovered.block.header.hash.toHex()).toBe(recoveringHash);
      expect(recovered.block.header.number.toNumber()).toBe(9);
      await vi.advanceTimersByTimeAsync(2_000);

      // Resetting the resolver also removes successful hashes; account for their rereads.
      clock.mockReturnValue(63_000);
      const before = provider.rpcStats.snapshot();
      expect((await client.rpc.chain.getBlock(healthyHash)).block.header.hash.toHex()).toBe(healthyHash);
      const after = provider.rpcStats.snapshot();
      expect(after.methods.chain_getHeader.requests - before.methods.chain_getHeader.requests).toBe(1);
      expect(after.methods.state_getRuntimeVersion.requests - before.methods.state_getRuntimeVersion.requests).toBe(1);
      expect(after.methods.chain_getBlock.requests - before.methods.chain_getBlock.requests).toBe(1);
    } finally {
      releaseHealthy.resolve();
      clock.mockRestore();
      vi.useRealTimers();
      await client.disconnect();
    }
  });
});

it('keeps bounded request-start windows and includes earlier requests in peak concurrency', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const stats = new RpcStats();
    let release!: () => void;
    const first = stats.request('chain_getHeader', [], false, () => new Promise<void>(resolve => (release = resolve)));
    clock.mockReturnValue(10_000);
    const second = stats.request(
      'state_call',
      ['TransactionPaymentApi_query_info', 'private-payload'],
      false,
      async () => 1,
    );
    expect(stats.snapshot().windows[1].peakPending).toBe(2);
    release();
    await Promise.all([first, second]);

    for (let index = 2; index <= 61; index++) {
      clock.mockReturnValue(index * 10_000);
      await stats.request('chain_getHeader', [], false, async () => 1);
    }
    const snapshot = stats.snapshot();
    expect(snapshot.windows).toHaveLength(60);
    expect(snapshot.windows[0].fromMs).toBe(20_000);
    expect(snapshot.total).toMatchObject({ requests: 62, pending: 0, peakPending: 2 });
    expect(snapshot.methods['state_call.TransactionPaymentApi_query_info'].requests).toBe(1);
    expect(JSON.stringify(snapshot)).not.toContain('private-payload');
  } finally {
    clock.mockRestore();
  }
});
