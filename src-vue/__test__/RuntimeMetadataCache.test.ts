import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { u8aToHex } from '@polkadot/util';
import type { HexString } from '@polkadot/util/types';
import { getBundledMetadata } from '@argonprotocol/runtime-client';
import type { MainchainClients } from '@argonprotocol/apps-core';

const mainnetGenesis = '0xee11bf2ff8838fcb0832c09085c5319a08ba6111c225ecd899fe659872d9d45d';
const syntheticGenesis = `0x${'99'.repeat(32)}`;
const storageKey = 'argon-runtime-metadata:dev-docker';
const stored = new Map<string, string>();
const registry = new TypeRegistry();
let genesis: string;
let metadata: HexString;
let metadataUnavailable: boolean;
let metadataRequests: number;
let server: WebSocketServer;
let url: string;
const clients: MainchainClients[] = [];

beforeEach(async () => {
  vi.resetModules();
  stored.clear();
  genesis = syntheticGenesis;
  metadata = getBundledMetadata()[`${mainnetGenesis}-159`];
  metadataUnavailable = false;
  metadataRequests = 0;
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing RPC address');
  url = `ws://127.0.0.1:${address.port}`;
  vi.stubGlobal('__ARGON_NETWORK_CONFIG_OVERRIDE__', { archiveUrl: url });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });

  server.on('connection', socket => {
    socket.on('message', bytes => {
      const { id, method, params } = JSON.parse(bytes.toString());
      let result: unknown;
      const fail = (message: string) =>
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }));
      if (method === 'state_getMetadata' || method === 'state_call') {
        metadataRequests++;
        if (metadataUnavailable) return fail('Metadata download unavailable');
      }
      switch (method) {
        case 'chain_getBlockHash':
          result = Number(params[0]) === 0 ? genesis : `0x${'11'.repeat(32)}`;
          break;
        case 'chain_getHeader':
          result = registry.createType('Header', { number: 11, parentHash: `0x${'10'.repeat(32)}` }).toJSON();
          break;
        case 'state_getRuntimeVersion': {
          const current = new Metadata(registry, metadata);
          const version = current.asLatest.pallets
            .find(pallet => pallet.name.eq('System'))!
            .constants.find(constant => constant.name.eq('Version'))!;
          result = registry.createType('RuntimeVersion', version.value).toJSON();
          break;
        }
        case 'state_call':
          if (params[0] === 'Metadata_metadata_versions')
            result = u8aToHex(registry.createType('Vec<u32>', [15]).toU8a());
          else result = u8aToHex(registry.createType('Option<OpaqueMetadata>', metadata).toU8a());
          break;
        case 'state_getMetadata':
          result = metadata;
          break;
        case 'state_subscribeRuntimeVersion':
          result = 'runtime';
          break;
        case 'state_unsubscribeRuntimeVersion':
          result = true;
          break;
        case 'system_chain':
          result = 'Argon';
          break;
        case 'system_properties':
          result = { ss58Format: 42, tokenDecimals: 6, tokenSymbol: 'ARGN' };
          break;
        case 'rpc_methods':
          result = {
            version: 1,
            methods: [
              'chain_getBlockHash',
              'chain_getHeader',
              'state_getRuntimeVersion',
              'state_getMetadata',
              'state_call',
              'state_subscribeRuntimeVersion',
              'state_unsubscribeRuntimeVersion',
              'system_chain',
              'system_properties',
              'rpc_methods',
            ],
          };
          break;
        default:
          return fail(`Unsupported RPC ${method}`);
      }
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.disconnect()));
  for (const socket of server.clients) socket.terminate();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllGlobals();
});

it('reuses connected metadata after app reconstruction and downloads a changed runtime only once', async () => {
  const app = await import('../stores/mainchain.ts');
  const initial = app.getMainchainClients();
  clients.push(initial);
  expect((await initial.get(false)).consts.system.version.specVersion).toBe(159);
  expect(stored.has(storageKey)).toBe(true);
  expect(JSON.parse(stored.get(storageKey)!)[`${genesis}-159`]).toBe(metadata);
  const coldRequests = metadataRequests;
  expect(coldRequests).toBeGreaterThan(0);
  await initial.disconnect();

  metadataUnavailable = true;
  vi.resetModules();
  const reloaded = (await import('../stores/mainchain.ts')).getMainchainClients();
  clients.push(reloaded);
  expect((await reloaded.get(false)).consts.system.version.specVersion).toBe(159);
  expect(metadataRequests).toBe(coldRequests);
  metadataUnavailable = false;
  metadata = getBundledMetadata()[`${mainnetGenesis}-160`];
  const nextMetadata = new Metadata(registry, metadata);
  const nextVersion = nextMetadata.asLatest.pallets
    .find(pallet => pallet.name.eq('System'))!
    .constants.find(constant => constant.name.eq('Version'))!;
  for (const socket of server.clients) {
    socket.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'state_runtimeVersion',
        params: {
          subscription: 'runtime',
          result: registry.createType('RuntimeVersion', nextVersion.value).toJSON(),
        },
      }),
    );
  }
  await vi.waitFor(() => expect(JSON.parse(stored.get(storageKey)!)[`${genesis}-160`]).toBe(metadata));
  expect((await reloaded.get(false)).consts.system.version.specVersion).toBe(160);
  expect(JSON.parse(stored.get(storageKey)!)[`${genesis}-160`]).toBe(metadata);
  expect(metadataRequests).toBeGreaterThan(coldRequests);
  const upgradedRequests = metadataRequests;
  await reloaded.disconnect();

  metadataUnavailable = true;
  vi.resetModules();
  const restarted = (await import('../stores/mainchain.ts')).getMainchainClients();
  clients.push(restarted);
  expect((await restarted.get(false)).consts.system.version.specVersion).toBe(160);
  expect(metadataRequests).toBe(upgradedRequests);
});

it('repairs undecodable saved metadata without discarding another cached runtime', async () => {
  const previousMetadata = getBundledMetadata()[`${mainnetGenesis}-158`];
  stored.set(storageKey, JSON.stringify({ [`${genesis}-158`]: previousMetadata, [`${genesis}-159`]: '0x1234' }));
  const client = (await import('../stores/mainchain.ts')).getMainchainClients();
  clients.push(client);
  const connected = await client.get(false);
  expect(connected.runtimeVersion.specVersion.toNumber()).toBe(159);
  expect(connected.consts.system.version.specVersion).toBe(159);
  expect(metadataRequests).toBeGreaterThan(0);
  const saved = JSON.parse(stored.get(storageKey)!);
  expect(Object.keys(saved)).toEqual([`${genesis}-158`, `${genesis}-159`]);
  expect(saved[`${genesis}-158`]).toBe(previousMetadata);
  expect(saved[`${genesis}-159`]).toBe(metadata);
});

it('keeps readiness and in-memory reuse when saved JSON is invalid and storage writes fail', async () => {
  stored.set(storageKey, 'invalid JSON');
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new Error('Storage full');
  });
  const client = (await import('../stores/mainchain.ts')).getMainchainClients();
  clients.push(client);
  expect((await client.get(false)).consts.system.version.specVersion).toBe(159);
  const downloaded = metadataRequests;
  metadataUnavailable = true;
  await client.setArchiveClient(`${url}/replacement`);
  expect((await client.get(false)).consts.system.version.specVersion).toBe(159);
  expect(metadataRequests).toBe(downloaded);
});
