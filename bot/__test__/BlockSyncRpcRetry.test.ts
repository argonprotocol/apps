import { expect, it, vi } from 'vitest';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import Path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { getOfflineRegistry, keyringFromSuri, u8aToHex } from '@argonprotocol/mainchain';
import { xxhashAsHex } from '@polkadot/util-crypto';
import { Accountset, MainchainClients, MiningFrames, NetworkConfig, TxSigner } from '@argonprotocol/apps-core';
import { getBundledMetadata } from '@argonprotocol/runtime-client';
import { BlockWatch } from '@argonprotocol/apps-core/src/BlockWatch.ts';
import { BlockSync } from '../src/BlockSync.ts';
import { Storage } from '../src/Storage.ts';
import runtimeVersion from '../../runtime-client/__test__/fixtures/runtime-159.json' with { type: 'json' };
import Bot from '../src/Bot.ts';
import { DockerStatus } from '../src/DockerStatus.ts';
import { startServer } from '../src/server.ts';
import { loadBotSigningOptions } from '../src/utils.ts';

const outcomes = ['recovery', 'shutdown', 'finalized-lag', 'finalized-lag-shutdown', 'keyless'] as const;

it('requires both wallets and the mining session secret with literal tildes in their paths', async () => {
  const datadir = await fs.mkdtemp(Path.join(os.tmpdir(), 'bot-missing-wallet~-'));
  const miningWallet = Path.join(datadir, 'walletMiningBot.json');
  const vaultWallet = Path.join(datadir, 'walletVaultDelegate.json');
  const home = vi.spyOn(os, 'homedir').mockReturnValue(datadir);
  vi.stubEnv('BIDDER_KEYPAIR_PATH', miningWallet);
  vi.stubEnv('VAULT_DELEGATE_KEYPAIR_PATH', vaultWallet);
  vi.stubEnv('BOT_WATCH_ONLY', undefined);
  vi.stubEnv('SESSION_MINI_SECRET', undefined);

  try {
    await expect(loadBotSigningOptions()).rejects.toMatchObject({ code: 'ENOENT', path: miningWallet });
    await fs.writeFile(miningWallet, JSON.stringify(keyringFromSuri('//Alice').toJson('')));
    await expect(loadBotSigningOptions()).rejects.toMatchObject({ code: 'ENOENT', path: vaultWallet });
    await fs.writeFile(vaultWallet, JSON.stringify(keyringFromSuri('//Bob').toJson('')));
    await expect(loadBotSigningOptions()).rejects.toThrow('SESSION_MINI_SECRET');

    vi.stubEnv('BIDDER_KEYPAIR_PATH', '~/walletMiningBot.json');
    vi.stubEnv('VAULT_DELEGATE_KEYPAIR_PATH', '~/walletVaultDelegate.json');
    vi.stubEnv('SESSION_MINI_SECRET', 'synthetic-session-secret');
    await expect(loadBotSigningOptions()).resolves.toMatchObject({
      bidderKeypair: { address: keyringFromSuri('//Alice').address },
      bitcoinInitializerDelegateKeypair: { address: keyringFromSuri('//Bob').address },
      sessionMiniSecret: 'synthetic-session-secret',
    });
  } finally {
    home.mockRestore();
    vi.unstubAllEnvs();
    await fs.rm(datadir, { recursive: true });
  }
});

it.each(outcomes)('handles %s while local RPC state recovers', async outcome => {
  NetworkConfig.setNetwork('dev-docker');
  const registry = getOfflineRegistry();
  const genesisHash = '0xee11bf2ff8838fcb0832c09085c5319a08ba6111c225ecd899fe659872d9d45d';
  const finalizedHeader = registry.createType('Header', {
    number: 8,
    parentHash: genesisHash,
    digest: {
      logs: [
        { preRuntime: ['aura', u8aToHex(registry.createType('u64', NetworkConfig.get().genesisTick + 8).toU8a())] },
        { preRuntime: ['pow_', registry.createType('AccountId32', `0x${'11'.repeat(32)}`).toHex()] },
        {
          consensus: [
            'fram',
            registry
              .createType('ArgonPrimitivesDigestsFrameInfo', {
                frameId: 0,
                isNewFrame: false,
                frameRewardTicksRemaining: 2,
              })
              .toHex(),
          ],
        },
      ],
    },
  });
  const bestHeader = registry.createType('Header', {
    ...finalizedHeader.toJSON(),
    number: 9,
    parentHash: finalizedHeader.hash.toHex(),
    digest: {
      logs: [
        { preRuntime: ['aura', u8aToHex(registry.createType('u64', NetworkConfig.get().genesisTick + 9).toU8a())] },
        ...finalizedHeader.digest.logs.slice(1),
      ],
    },
  });
  const archiveHeaders = [finalizedHeader, bestHeader];
  for (let number = 10; number <= 19; number++) {
    archiveHeaders.push(
      registry.createType('Header', {
        ...bestHeader.toJSON(),
        number,
        parentHash: archiveHeaders.at(-1)!.hash.toHex(),
      }),
    );
  }
  const archiveAheadHeader = archiveHeaders.at(-1)!;
  const systemNumberKey = xxhashAsHex('System', 128) + xxhashAsHex('Number', 128).slice(2);
  const methods = [
    'chain_getBlockHash',
    'chain_getHeader',
    'chain_getFinalizedHead',
    'chain_subscribeNewHeads',
    'chain_subscribeNewHead',
    'chain_subscribeFinalizedHeads',
    'chain_unsubscribeNewHeads',
    'chain_unsubscribeFinalizedHeads',
    'state_getRuntimeVersion',
    'state_getMetadata',
    'state_subscribeRuntimeVersion',
    'state_unsubscribeRuntimeVersion',
    'state_queryStorageAt',
    'state_getStorage',
    'state_subscribeStorage',
    'state_unsubscribeStorage',
    'state_getKeysPaged',
    'system_chain',
    'system_properties',
    'system_health',
    'rpc_methods',
  ];
  let headerIsMissing = true;
  let prunedStateIsMissing = false;
  let prunedFinalizedHash = finalizedHeader.hash.toHex();
  let archiveFinalizedHash = finalizedHeader.hash.toHex();
  let archiveAheadHeaderRequested = false;
  let archiveFinalizedReads = 0;
  let releaseArchiveHeader: (() => void) | undefined;
  const prunedSockets = new Set<WebSocket>();
  const prunedFinalizedSubscriptions = new Map<WebSocket, string>();
  let nextSubscription = 0;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address === 'string' || !address) throw new Error('Missing test RPC address');
  const archiveUrl = `ws://127.0.0.1:${address.port}/archive`;
  const prunedUrl = `ws://127.0.0.1:${address.port}/pruned`;

  server.on('connection', (socket, request) => {
    if (request.url === '/pruned') prunedSockets.add(socket);
    socket.on('message', bytes => {
      const { id, method, params } = JSON.parse(bytes.toString());
      if (
        request.url === '/pruned' &&
        prunedStateIsMissing &&
        (method === 'state_queryStorageAt' || method === 'state_getStorage')
      ) {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: 4003, message: 'Client error: UnknownBlock: State already discarded' },
          }),
        );
        return;
      }

      let result: unknown;
      let updateMethod: string | undefined;
      let update: unknown;
      const archiveIsAhead = request.url === '/archive' && archiveFinalizedHash === archiveAheadHeader.hash.toHex();
      const storageChanges = (keys: string[]) => ({
        block: bestHeader.hash.toHex(),
        changes: keys.map(key => [
          key,
          key === systemNumberKey ? u8aToHex(registry.createType('u32', 9).toU8a()) : null,
        ]),
      });
      switch (method) {
        case 'chain_getBlockHash':
          if (Number(params[0]) === 0) {
            result = genesisHash;
          } else {
            result = archiveHeaders.find(header => header.number.toNumber() === Number(params[0]))?.hash.toHex();
            result ??= bestHeader.hash.toHex();
          }
          break;
        case 'chain_getHeader':
          if (params[0] === archiveAheadHeader.hash.toHex()) {
            archiveAheadHeaderRequested = true;
            if (outcome === 'finalized-lag-shutdown') {
              releaseArchiveHeader = () =>
                socket.send(JSON.stringify({ jsonrpc: '2.0', id, result: archiveAheadHeader.toJSON() }));
              return;
            }
            result = archiveAheadHeader.toJSON();
          } else if (params[0] === bestHeader.hash.toHex()) {
            result = headerIsMissing ? null : bestHeader.toJSON();
          } else {
            const header = archiveHeaders.find(header => header.hash.toHex() === params[0]);
            result = header?.toJSON() ?? (archiveIsAhead ? archiveAheadHeader.toJSON() : bestHeader.toJSON());
          }
          break;
        case 'chain_getFinalizedHead':
          if (request.url === '/archive') archiveFinalizedReads++;
          result = request.url === '/pruned' ? prunedFinalizedHash : archiveFinalizedHash;
          break;
        case 'state_getRuntimeVersion':
          result = runtimeVersion;
          break;
        case 'state_getMetadata':
          result = getBundledMetadata()[`${genesisHash}-${runtimeVersion.specVersion}`];
          break;
        case 'system_chain':
          result = 'Argon';
          break;
        case 'system_properties':
          result = { ss58Format: 42, tokenDecimals: 6, tokenSymbol: 'ARGN' };
          break;
        case 'system_health':
          result = { peers: 1, isSyncing: false, shouldHavePeers: false };
          break;
        case 'rpc_methods':
          result = { version: 1, methods };
          break;
        case 'state_queryStorageAt':
          result = [storageChanges(params[0])];
          break;
        case 'state_getStorage':
          result = params[0] === systemNumberKey ? u8aToHex(registry.createType('u32', 9).toU8a()) : null;
          break;
        case 'state_getKeysPaged':
          result = [];
          break;
        case 'state_subscribeStorage':
          updateMethod = 'state_storage';
          update = storageChanges(params[0]);
          break;
        case 'state_subscribeRuntimeVersion':
          updateMethod = 'state_runtimeVersion';
          update = runtimeVersion;
          break;
        case 'chain_subscribeNewHeads':
        case 'chain_subscribeNewHead':
          updateMethod = 'chain_newHead';
          update = archiveIsAhead ? archiveAheadHeader.toJSON() : bestHeader.toJSON();
          break;
        case 'chain_subscribeFinalizedHeads': {
          updateMethod = 'chain_finalizedHead';
          const finalizedHash = request.url === '/pruned' ? prunedFinalizedHash : archiveFinalizedHash;
          update = archiveHeaders.find(header => header.hash.toHex() === finalizedHash)!.toJSON();
          break;
        }
        default:
          if (typeof method === 'string' && method.includes('unsubscribe')) result = true;
          else {
            socket.send(
              JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unexpected RPC ${method}` } }),
            );
            return;
          }
      }
      if (updateMethod) result = String(++nextSubscription);
      if (request.url === '/pruned' && method === 'chain_subscribeFinalizedHeads') {
        prunedFinalizedSubscriptions.set(socket, String(result));
      }
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
      if (updateMethod)
        socket.send(
          JSON.stringify({ jsonrpc: '2.0', method: updateMethod, params: { subscription: result, result: update } }),
        );
    });
  });

  const botDataDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'block-sync-rpc-retry-'));
  const storage = new Storage(botDataDir);
  const clients = new MainchainClients(archiveUrl, () => false);
  const blockWatch = new BlockWatch(clients, true);
  const miningFrames = new MiningFrames(clients, blockWatch);
  let blockSync: BlockSync | undefined;
  try {
    const localClient = await clients.setPrunedClient(prunedUrl);
    const accountset = new Accountset({
      client: localClient,
      txSubmitter: new TxSigner(keyringFromSuri('//Alice')),
      subaccountRange: [],
    });
    blockSync = new BlockSync(accountset, storage, clients, miningFrames, blockWatch, 0);
    // A valid saved checkpoint still needs its historical API during startup.
    storage.updateBotState(state => {
      state.lastProcessedBlockNumber = 9;
      state.lastProcessedBlockHash = bestHeader.hash.toHex();
      state.lastFinalizedProcessedBlockNumber = 8;
      state.lastFinalizedProcessedBlockHash = finalizedHeader.hash.toHex();
    });
    const savedCheckpoint = storage.getBotState();

    if (outcome === 'keyless') {
      headerIsMissing = false;
      prunedFinalizedHash = bestHeader.hash.toHex();
      const bidder = keyringFromSuri('//Bob').address;
      vi.stubEnv('BOT_WATCH_ONLY', 'true');
      const signingOptions = await loadBotSigningOptions();
      vi.unstubAllEnvs();
      const bot = new Bot({
        datadir: botDataDir,
        fundingAccountId: keyringFromSuri('//Alice').address,
        bidderAccountId: bidder,
        ...signingOptions,
        vaultOperatorAddress: keyringFromSuri('//Charlie').address,
        localRpcUrl: prunedUrl,
        archiveRpcUrl: archiveUrl,
        oldestFrameIdToSync: 0,
        shouldSkipDockerSync: true,
      });
      const api = startServer(bot, 0);
      const argonStatus = vi
        .spyOn(DockerStatus, 'getArgonBlockNumbers')
        .mockResolvedValue({ localNode: 9, mainNode: 9 });
      const bitcoinStatus = vi
        .spyOn(DockerStatus, 'getBitcoinBlockNumbers')
        .mockResolvedValue({ localNode: 1, mainNode: 1, localNodeBlockTime: 1 });
      try {
        await bot.start();
        await vi.waitFor(() => expect(bot.isSyncing).toBe(false), { timeout: 10_000 });
        const state = await bot.state();
        expect(state).toMatchObject({ isReady: true, isBiddingOpen: false, isBidInProgress: false });
        expect(bot.accountset.txSigner.address).toBe(bidder);
        expect(() => bot.accountset.txSigner.sign(new Uint8Array([1]))).toThrow();
        expect(bot.storage.getBotState().lastFinalizedProcessedBlockNumber).toBe(9);
        await api.waitForListening();
        const { host, port } = api.getAddress();
        for (const route of [
          'bitcoin-lock-fee-coupons/sign',
          'treasury-member-proofs/sign',
          'ethereum-relay-request',
        ]) {
          const response = await fetch(`http://${host}:${port}/${route}`, { method: 'POST', body: '{}' });
          expect(response.status).toBe(503);
          expect(await response.json()).toMatchObject({ error: 'This server has no vault delegate signing key.' });
        }
      } finally {
        await api.close();
        await bot.shutdown();
        argonStatus.mockRestore();
        bitcoinStatus.mockRestore();
      }
      return;
    }

    if (outcome === 'finalized-lag' || outcome === 'finalized-lag-shutdown') {
      headerIsMissing = false;
      archiveFinalizedHash = archiveAheadHeader.hash.toHex();
      if (outcome === 'finalized-lag-shutdown') prunedFinalizedHash = bestHeader.hash.toHex();
      const readiness = blockSync.ensureCurrentStateReady();
      void readiness.catch(() => undefined);
      await vi.waitFor(() => expect(archiveAheadHeaderRequested).toBe(true));
      await expect(Promise.race([readiness.then(() => 'ready'), setImmediate('pending')])).resolves.toBe('pending');
      expect(storage.getBotState()).toEqual(savedCheckpoint);

      if (outcome === 'finalized-lag') {
        for (const socket of prunedSockets) socket.terminate();
        await vi.waitFor(() => expect(blockWatch.finalizedBlockHeader.blockNumber).toBe(19), { timeout: 5_000 });
        expect(blockWatch.subscriptionClient).toBe(await clients.archiveClientPromise);

        await vi.waitFor(() => expect(clients.prunedClientPromise).toBeDefined(), { timeout: 5_000 });
        const readsAfterRecovery = archiveFinalizedReads;
        await expect(
          Promise.race([
            readiness.then(() => 'ready'),
            vi
              .waitFor(() => expect(archiveFinalizedReads).toBeGreaterThan(readsAfterRecovery), { timeout: 3_000 })
              .then(() => 'polled'),
          ]),
        ).resolves.toBe('polled');
        await expect(Promise.race([readiness.then(() => 'ready'), setImmediate('pending')])).resolves.toBe('pending');
      }

      prunedFinalizedHash = bestHeader.hash.toHex();
      if (outcome === 'finalized-lag-shutdown') {
        for (const [socket, subscription] of prunedFinalizedSubscriptions) {
          socket.send(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'chain_finalizedHead',
              params: { subscription, result: bestHeader.toJSON() },
            }),
          );
        }
        await vi.waitFor(() => expect(blockWatch.finalizedBlockHeader.blockNumber).toBe(9));
        await blockSync.stop();
        releaseArchiveHeader!();
        await expect(readiness).rejects.toThrow('Block sync is stopping');
        return;
      }

      await expect(readiness).resolves.toBeUndefined();
      expect(storage.getBotState()).toEqual(savedCheckpoint);
      return;
    }

    await expect(blockSync.load()).rejects.toThrow('Unable to retrieve header and parent from supplied hash');
    expect(storage.getBotState()).toEqual(savedCheckpoint);

    headerIsMissing = false;
    prunedFinalizedHash = bestHeader.hash.toHex();
    prunedStateIsMissing = true;
    await expect(localClient.query.system.number()).rejects.toThrow('State already discarded');
    await vi.waitFor(() => expect(clients.prunedClientPromise).toBeUndefined());

    // Startup must wait for the client's existing recovery, rather than turn a transient demotion into a fatal error.
    expect(blockSync.calculateSyncProgress()).toBe(0);
    const load = blockSync.load();
    void load.catch(() => undefined);
    await expect(Promise.race([load.then(() => 'complete'), setImmediate('pending')])).resolves.toBe('pending');
    expect(storage.getBotState()).toEqual(savedCheckpoint);

    if (outcome === 'shutdown') {
      // Shutdown cannot depend on local RPC recovery: the bot disconnects its clients only after this stop.
      const stop = blockSync.stop();
      await vi.waitFor(
        async () => {
          await expect(Promise.race([stop.then(() => 'stopped'), setImmediate('pending')])).resolves.toBe('stopped');
        },
        { timeout: 1_000 },
      );
      await expect(load).rejects.toThrow('Block sync is stopping');
      await expect(blockSync.ensureCurrentStateReady()).rejects.toThrow('Block sync is stopping');
      expect(storage.getBotState()).toEqual(savedCheckpoint);

      prunedStateIsMissing = false;
      await expect(clients.setPrunedClient(prunedUrl)).resolves.toBe(localClient);
      await blockSync.start();
      expect(blockSync.calculateSyncProgress()).toBe(0);
      expect(storage.getBotState()).toEqual(savedCheckpoint);
      return;
    }

    prunedStateIsMissing = false;
    const retainedClient = await clients.archiveClientPromise;
    await expect(load).resolves.toBeUndefined();
    expect(await clients.archiveClientPromise).toBe(retainedClient);
    expect(await clients.prunedClientPromise).toBe(localClient);
    expect(blockSync.calculateSyncProgress()).toBe(100);
    await vi.waitFor(() => expect(blockWatch.finalizedBlockHeader.blockNumber).toBe(9));
    await blockSync.start();
    storage.close();
    const reopenedStorage = new Storage(botDataDir);
    try {
      const saved = reopenedStorage.getBotState();
      expect(saved.lastProcessedBlockNumber).toBe(9);
      expect(saved.lastProcessedBlockHash).toBe(bestHeader.hash.toHex());
      expect(saved.lastFinalizedProcessedBlockNumber).toBe(9);
      expect(saved.lastFinalizedProcessedBlockHash).toBe(bestHeader.hash.toHex());
    } finally {
      reopenedStorage.close();
    }

    clients.clearPrunedClient();
    await expect(blockSync.ensureCurrentStateReady()).rejects.toThrow('Pruned client is not available');
  } finally {
    await blockSync?.stop();
    await miningFrames.stop();
    blockWatch.destroy();
    await clients.disconnect();
    storage.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(botDataDir, { recursive: true, force: true });
  }
});
