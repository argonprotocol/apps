import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlockWatch, type IBlockHeaderInfo, type RuntimeSystemEventRecord } from '../src/BlockWatch.ts';
import { MainchainClients } from '../src/MainchainClients.ts';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { createDeferred } from '../src/Deferred.ts';

const getMainchainClient = vi.hoisted(() => vi.fn());

vi.mock('../src/MainchainRpcProvider.ts', () => ({ getMainchainClient }));

type IBlockApi = Awaited<ReturnType<BlockWatch['getApi']>>;

describe('BlockWatch archive recovery', () => {
  afterEach(() => {
    getMainchainClient.mockReset();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('limits concurrent background archive reads across callers', async () => {
    vi.useFakeTimers();
    const blockWatch = new BlockWatch(createClients({}, {}) as any);
    let activeReads = 0;
    let maximumActiveReads = 0;

    const reads = Array.from({ length: 7 }, (_, index) =>
      blockWatch.withBackgroundArchiveRead(async () => {
        activeReads += 1;
        maximumActiveReads = Math.max(maximumActiveReads, activeReads);
        await new Promise(resolve => setTimeout(resolve, 10));
        activeReads -= 1;
        return index;
      }),
    );

    await vi.advanceTimersByTimeAsync(100);
    await expect(Promise.all(reads)).resolves.toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(maximumActiveReads).toBe(3);
  });

  it('backs off and retries a rate-limited archive read', async () => {
    vi.useFakeTimers();
    const blockWatch = new BlockWatch(createClients({}, {}) as any);
    let attempts = 0;

    const read = blockWatch.withBackgroundArchiveRead(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('429 Too Many Requests');
      return 'ok';
    });

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(read).resolves.toBe('ok');
    expect(attempts).toBe(2);
  });

  it('stops retrying a persistently rate-limited read and continues processing', async () => {
    vi.useFakeTimers();
    const blockWatch = new BlockWatch(createClients({}, {}) as any);
    let attempts = 0;

    const failedRead = blockWatch.withBackgroundArchiveRead(async () => {
      attempts += 1;
      throw new Error('429 Too Many Requests');
    });
    const rejection = expect(failedRead).rejects.toThrow('429 Too Many Requests');

    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;
    expect(attempts).toBe(4);
    await expect(blockWatch.withBackgroundArchiveRead(async () => 'next')).resolves.toBe('next');
  });

  it('retries parent header lookup on archive when pruned state was discarded', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const parentHeader = createHeaderInfo(109, '0xparent', '0xgrandparent');
    const prunedClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockRejectedValue(new Error('4003: State already discarded for 0xparent')),
        },
      },
    };
    const archiveClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockResolvedValue({ __info: parentHeader }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
    getInternalBlockWatch(blockWatch).activeSource = 'pruned';

    const result = await blockWatch.getParentHeader(createHeaderInfo(110, '0xchild', '0xparent'));

    expect(prunedClient.rpc.chain.getHeader).toHaveBeenCalledWith('0xparent');
    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith('0xparent');
    expect(result).toBe(parentHeader);
  });

  it('retries historical header lookup on archive when block hash resolution fails on pruned', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const historicalHeader = createHeaderInfo(108, '0x108', '0x107');
    const prunedClient = {
      rpc: {
        chain: {
          getBlockHash: vi.fn().mockRejectedValue(new Error('4003: Api called for an unknown Block')),
          getHeader: vi.fn(),
        },
      },
    };
    const archiveClient = {
      rpc: {
        chain: {
          getBlockHash: vi.fn().mockResolvedValue('0x108'),
          getHeader: vi.fn().mockResolvedValue({ __info: historicalHeader }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
    getInternalBlockWatch(blockWatch).activeSource = 'pruned';

    const result = await blockWatch.getHeader(108);

    expect(prunedClient.rpc.chain.getBlockHash).toHaveBeenCalledWith(108);
    expect(archiveClient.rpc.chain.getBlockHash).toHaveBeenCalledWith(108);
    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith('0x108');
    expect(result).toBe(historicalHeader);
  });

  it('uses a known historical block hash without looking it up again', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const historicalHeader = createHeaderInfo(108, '0x108', '0x107');
    const archiveClient = {
      rpc: {
        chain: {
          getBlockHash: vi.fn(),
          getHeader: vi.fn().mockResolvedValue({ __info: historicalHeader }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(archiveClient, archiveClient) as any);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];

    await expect(blockWatch.getHeader({ blockNumber: 108, blockHash: '0x108' })).resolves.toBe(historicalHeader);
    expect(archiveClient.rpc.chain.getBlockHash).not.toHaveBeenCalled();
    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith('0x108');
  });

  it('retries historical header lookup on archive when the selected client query times out', async () => {
    vi.useFakeTimers();
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    try {
      const historicalHeader = createHeaderInfo(108, '0x108', '0x107');
      const prunedClient = {
        rpc: {
          chain: {
            getBlockHash: vi.fn().mockImplementation(() => new Promise(() => undefined)),
            getHeader: vi.fn(),
          },
        },
      };
      const archiveClient = {
        rpc: {
          chain: {
            getBlockHash: vi.fn().mockResolvedValue('0x108'),
            getHeader: vi.fn().mockResolvedValue({ __info: historicalHeader }),
          },
        },
      };
      const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
      blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
      getInternalBlockWatch(blockWatch).activeSource = 'pruned';

      const resultPromise = blockWatch.getHeaderByBlockNumber(108);
      await vi.advanceTimersByTimeAsync(120e3);

      await expect(resultPromise).resolves.toBe(historicalHeader);
      expect(prunedClient.rpc.chain.getBlockHash).toHaveBeenCalledWith(108);
      expect(archiveClient.rpc.chain.getBlockHash).toHaveBeenCalledWith(108);
      expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith('0x108');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries block api lookup on archive when pruned cannot decorate the supplied hash', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const blockApi = { query: { system: { events: vi.fn() } } };
    const prunedClient = {
      at: vi.fn().mockRejectedValue(new Error('Unable to retrieve header and parent from supplied hash')),
    };
    const archiveClient = {
      at: vi.fn().mockResolvedValue(blockApi),
    };
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
    getInternalBlockWatch(blockWatch).activeSource = 'pruned';

    const result = await blockWatch.getApi(createHeaderInfo(110, '0xblock', '0xparent'));

    expect(prunedClient.at).toHaveBeenCalledWith('0xblock');
    expect(archiveClient.at).toHaveBeenCalledWith('0xblock');
    expect(result).toBe(blockApi);
  });

  it('replaces a decorated pruned snapshot when its event storage has been discarded', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const specVersion = getOfflineRegistry().createType('u32', 163);
    const events: RuntimeSystemEventRecord[] = [
      {
        event: { section: 'balances', method: 'Issued', data: { amount: 12n } },
        phase: { type: 'Initialization' },
        topics: [],
      },
    ];
    const prunedApi = {
      runtimeVersion: { specVersion },
      query: { system: { events: vi.fn().mockRejectedValue(new Error('4003: State already discarded for 0xblock')) } },
    };
    const archiveApi = {
      runtimeVersion: { specVersion },
      query: {
        system: {
          events: vi.fn().mockRejectedValueOnce(new Error('Archive temporarily unavailable')).mockResolvedValue(events),
        },
      },
    };
    const prunedClient = { at: vi.fn().mockResolvedValue(prunedApi) };
    const archiveClient = { at: vi.fn().mockResolvedValue(archiveApi) };
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
    getInternalBlockWatch(blockWatch).activeSource = 'pruned';
    const block = createHeaderInfo(110, '0xblock', '0xparent');
    expect(await blockWatch.getApi(block)).toBe(prunedApi);

    await expect(blockWatch.getEventsWithSpec(block)).rejects.toThrow('Archive temporarily unavailable');
    const recovered = await blockWatch.getEventsWithSpec(block);
    expect(recovered).toEqual({ events, specVersion: 163, api: archiveApi });
    expect(await blockWatch.getApi(block)).toBe(archiveApi);
    expect(await blockWatch.getEventsWithSpec(block)).toBe(recovered);
    expect(archiveApi.query.system.events).toHaveBeenCalledTimes(2);
  });

  it('does not query archive block state before archive has finalized the requested height', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const archiveFinalizedHeader = createHeaderInfo(109, '0xarchive-finalized', '0x108');
    const error = new Error('Unable to retrieve header and parent from supplied hash');
    const prunedClient = {
      at: vi.fn().mockRejectedValue(error),
    };
    const archiveClient = {
      at: vi.fn().mockRejectedValue(error),
      rpc: {
        chain: {
          getFinalizedHead: vi.fn().mockResolvedValue(archiveFinalizedHeader.blockHash),
          getHeader: vi.fn().mockResolvedValue({ __info: archiveFinalizedHeader }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
    getInternalBlockWatch(blockWatch).activeSource = 'pruned';

    await expect(blockWatch.getApi(createHeaderInfo(110, '0xblock', '0xparent'))).rejects.toBe(error);

    expect(archiveClient.rpc.chain.getFinalizedHead).toHaveBeenCalledOnce();
    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith(archiveFinalizedHeader.blockHash);
    expect(archiveClient.at).not.toHaveBeenCalled();
  });

  it('shares one timeout across archive finality checks', async () => {
    vi.useFakeTimers();
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    try {
      const error = new Error('Unable to retrieve header and parent from supplied hash');
      const prunedClient = {
        at: vi.fn().mockRejectedValue(error),
      };
      const archiveClient = {
        at: vi.fn(),
        rpc: {
          chain: {
            getFinalizedHead: vi.fn(
              () => new Promise(resolve => setTimeout(() => resolve('0xarchive-finalized'), 80e3)),
            ),
            getHeader: vi.fn(() => new Promise(() => undefined)),
          },
        },
      };
      const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
      blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
      getInternalBlockWatch(blockWatch).activeSource = 'pruned';

      const resultPromise = blockWatch.getApi(createHeaderInfo(110, '0xblock', '0xparent'));
      const resultAssertion = expect(resultPromise).rejects.toBe(error);
      await vi.advanceTimersByTimeAsync(120e3);

      await resultAssertion;
      expect(archiveClient.rpc.chain.getFinalizedHead).toHaveBeenCalledOnce();
      expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith('0xarchive-finalized');
      expect(archiveClient.at).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves repeated archive state failures after finality is covered', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const finalizedHeader = createHeaderInfo(110, '0xarchive-finalized', '0x109');
    const archiveClient = {
      at: vi.fn(() => Promise.reject(new Error('4003: State already discarded for 0xblock'))),
      on: vi.fn(),
      rpc: {
        chain: {
          getFinalizedHead: vi.fn().mockResolvedValue(finalizedHeader.blockHash),
          getHeader: vi.fn().mockResolvedValue({ __info: finalizedHeader }),
        },
      },
    };
    const prunedClient = {
      at: vi.fn().mockRejectedValue(new Error('Unable to retrieve header and parent from supplied hash')),
    };
    getMainchainClient.mockResolvedValueOnce(archiveClient);
    const clients = new MainchainClients('ws://archive', () => false);
    clients.prunedClientPromise = Promise.resolve(prunedClient as any);
    const degraded = vi.fn();
    clients.events.on('degraded', degraded);

    const blockWatch = new BlockWatch(clients);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
    getInternalBlockWatch(blockWatch).activeSource = 'pruned';

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(blockWatch.getApi(createHeaderInfo(110, '0xblock', '0xparent'))).rejects.toThrow(
        'State already discarded',
      );
    }

    expect(archiveClient.rpc.chain.getFinalizedHead).toHaveBeenCalledOnce();
    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledOnce();
    expect(archiveClient.at).toHaveBeenCalledTimes(6);
    expect(degraded).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('4003') }),
      'archive',
    );
  });

  it('retries start after an initial startup failure without an explicit stop', async () => {
    const blockWatch = new BlockWatch(createClients({}, {}) as any);
    const startSubscription = vi
      .spyOn(blockWatch as any, 'startSubscription')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(undefined);

    await expect(blockWatch.start('archive')).rejects.toThrow('offline');
    await expect(blockWatch.start('archive')).resolves.toBeUndefined();

    expect(startSubscription).toHaveBeenCalledTimes(2);
    expect(blockWatch.isLoaded.isResolved).toBe(true);
  });

  it('starts before the initial best-chain catchup finishes', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const finalizedHeader = createHeaderInfo(100, '0x100', '0x099');
    finalizedHeader.isFinalized = true;
    const parentHeader = createHeaderInfo(101, '0x101', finalizedHeader.blockHash);
    const bestHeader = createHeaderInfo(102, '0x102', parentHeader.blockHash);
    const pendingParent = createDeferredPromise<unknown>();
    const client = createSubscriptionClient(finalizedHeader);
    client.rpc.chain.getHeader.mockImplementation(async (hash?: string) => {
      if (hash === finalizedHeader.blockHash) return { __info: finalizedHeader };
      if (!hash) return { __info: bestHeader };
      if (hash === parentHeader.blockHash) return await pendingParent.promise;
      throw new Error(`Unexpected header ${hash}`);
    });
    const blockWatch = new BlockWatch(createClients(client, client) as any);

    await blockWatch.start('archive');

    expect(blockWatch.finalizedBlockHeader).toBe(finalizedHeader);
    expect(blockWatch.bestBlockHeader).toBe(bestHeader);
    expect(blockWatch.latestHeaders).toEqual([finalizedHeader, bestHeader]);
    expect(blockWatch.isLoaded.isResolved).toBe(false);
    expect(client.rpc.chain.subscribeNewHeads).toHaveBeenCalledOnce();
    expect(client.rpc.chain.subscribeFinalizedHeads).toHaveBeenCalledOnce();

    pendingParent.resolve({ __info: parentHeader });
    await vi.waitFor(() => {
      expect(blockWatch.latestHeaders).toEqual([finalizedHeader, parentHeader, bestHeader]);
      expect(blockWatch.isLoaded.isResolved).toBe(true);
    });
  });

  it('repairs stale subscriptions after resume and notifies existing observers', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const initialFinalized = createHeaderInfo(100, '0x100', '0x099');
    initialFinalized.isFinalized = true;
    const initialBest = createHeaderInfo(101, '0x101', initialFinalized.blockHash);
    const resumed102 = createHeaderInfo(102, '0x102', initialBest.blockHash);
    const resumed103 = createHeaderInfo(103, '0x103', resumed102.blockHash);
    const resumed104 = createHeaderInfo(104, '0x104', resumed103.blockHash);
    const resumedFinalized = createHeaderInfo(105, '0x105', resumed104.blockHash);
    resumedFinalized.isFinalized = true;
    const resumedBest = createHeaderInfo(106, '0x106', resumedFinalized.blockHash);
    const staleParent = createHeaderInfo(102, '0x102-stale', initialBest.blockHash);
    const staleHead = createHeaderInfo(103, '0x103-stale', staleParent.blockHash);
    const staleParentRead = createDeferredPromise<unknown>();
    const recoveredTailParentRead = createDeferredPromise<unknown>();
    const replayParentRead = createDeferredPromise<unknown>();
    let finalizedHeader = initialFinalized;
    let bestHeader = initialBest;
    let onNewHead!: (header: unknown) => Promise<void>;
    let resumedFinalizedReads = 0;
    const headersByHash = new Map(
      [initialFinalized, initialBest, resumed102, resumed103, resumed104, resumedFinalized, resumedBest].map(header => [
        header.blockHash,
        header,
      ]),
    );
    const unsubscribeNewHeads = vi.fn();
    const unsubscribeFinalizedHeads = vi.fn();
    const client = {
      rpc: {
        chain: {
          getFinalizedHead: vi.fn(async () => finalizedHeader.blockHash),
          getHeader: vi.fn(async (hash?: string) => {
            if (hash === staleParent.blockHash) return await staleParentRead.promise;
            if (hash === resumed104.blockHash) return await replayParentRead.promise;
            if (hash === resumedFinalized.blockHash && finalizedHeader === resumedFinalized) {
              resumedFinalizedReads += 1;
              if (resumedFinalizedReads > 2) return await recoveredTailParentRead.promise;
            }
            return { __info: hash ? headersByHash.get(hash)! : bestHeader };
          }),
          subscribeNewHeads: vi.fn(async callback => {
            onNewHead = callback;
            return unsubscribeNewHeads;
          }),
          subscribeFinalizedHeads: vi.fn(async (callback: (header: unknown) => Promise<void>) => {
            if (finalizedHeader === resumedFinalized) {
              void callback({
                hash: { toHex: () => resumedBest.blockHash },
                number: { toNumber: () => resumedBest.blockNumber },
              });
            }
            return unsubscribeFinalizedHeads;
          }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(client, client) as any);
    const bestUpdates: IBlockHeaderInfo[][] = [];
    const finalizedUpdates: IBlockHeaderInfo[][] = [];

    await blockWatch.start('archive');
    await blockWatch.isLoaded.promise;
    blockWatch.events.on('best-blocks', headers => bestUpdates.push(headers));
    blockWatch.events.on('finalized', headers => finalizedUpdates.push(headers));

    void onNewHead({ __info: staleHead });
    await vi.waitFor(() => expect(client.rpc.chain.getHeader).toHaveBeenCalledWith(staleParent.blockHash));
    finalizedHeader = resumedFinalized;
    bestHeader = resumedBest;
    vi.useFakeTimers();
    const refresh = blockWatch.refreshAfterResume();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.rpc.chain.subscribeFinalizedHeads).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    recoveredTailParentRead.resolve({ __info: resumedFinalized });
    await vi.waitFor(() => expect(client.rpc.chain.getHeader).toHaveBeenCalledWith(resumed104.blockHash));
    replayParentRead.resolve({ __info: resumed104 });
    await refresh;
    staleParentRead.resolve({ __info: staleParent });
    await vi.waitFor(() => expect(finalizedUpdates).toHaveLength(2));

    expect(unsubscribeNewHeads).toHaveBeenCalledOnce();
    expect(unsubscribeFinalizedHeads).toHaveBeenCalledOnce();
    expect(client.rpc.chain.subscribeNewHeads).toHaveBeenCalledTimes(2);
    expect(client.rpc.chain.subscribeFinalizedHeads).toHaveBeenCalledTimes(2);
    expect(blockWatch.finalizedBlockHeader).toEqual(resumedBest);
    expect(blockWatch.bestBlockHeader).toEqual(resumedBest);
    expect(finalizedUpdates[0]).toEqual([initialBest, resumed102, resumed103, resumed104, resumedFinalized]);
    expect(finalizedUpdates[1]).toEqual([resumedFinalized, resumedBest]);
    expect(finalizedUpdates.flat().every(header => header.isFinalized)).toBe(true);
    expect(blockWatch.finalizedHashes).toMatchObject({
      101: initialBest.blockHash,
      102: resumed102.blockHash,
      103: resumed103.blockHash,
      104: resumed104.blockHash,
      105: resumedFinalized.blockHash,
    });
    expect(bestUpdates.at(-1)?.at(-1)).toEqual(resumedBest);
  });

  it('keeps current subscriptions when finalized is current despite best-head churn', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const finalizedHeader = createHeaderInfo(100, '0x100', '0x099');
    finalizedHeader.isFinalized = true;
    const initialBest = createHeaderInfo(101, '0x101', finalizedHeader.blockHash);
    const churnedBest = createHeaderInfo(110, '0x110', '0x109');
    const client = createSubscriptionClient(finalizedHeader);
    client.rpc.chain.getHeader.mockImplementation(async (hash?: string) => ({
      __info: hash ? finalizedHeader : initialBest,
    }));
    const blockWatch = new BlockWatch(createClients(client, client) as any);

    await blockWatch.start('archive');
    await blockWatch.isLoaded.promise;
    blockWatch.latestHeaders = [finalizedHeader, churnedBest];
    client.rpc.chain.getHeader.mockClear();
    client.rpc.chain.getHeader.mockImplementation(async (hash?: string) => ({
      __info: hash ? finalizedHeader : churnedBest,
    }));
    vi.useFakeTimers();

    const refresh = blockWatch.refreshAfterResume();
    await vi.advanceTimersByTimeAsync(10_000);
    await refresh;

    expect(client.rpc.chain.getHeader).toHaveBeenCalledOnce();
    expect(client.rpc.chain.getHeader).toHaveBeenCalledWith(finalizedHeader.blockHash);
    expect(client.rpc.chain.subscribeNewHeads).toHaveBeenCalledOnce();
    expect(client.rpc.chain.subscribeFinalizedHeads).toHaveBeenCalledOnce();
    expect(blockWatch.bestBlockHeader).toEqual(churnedBest);
  });

  it.each([
    {
      name: 'repairs a subscription that advances but remains more than four finalized blocks behind',
      archiveFinalizedNumber: 619,
      expectedRestarts: 1,
    },
    {
      name: 'keeps a subscription that catches up within four finalized blocks',
      archiveFinalizedNumber: 105,
      expectedRestarts: 0,
    },
  ])('$name during the resume grace period', async ({ archiveFinalizedNumber, expectedRestarts }) => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const watchedFinalized = createHeaderInfo(100, '0x100', '0x099');
    watchedFinalized.isFinalized = true;
    const resumedFinalized = createHeaderInfo(101, '0x101-finalized', watchedFinalized.blockHash);
    resumedFinalized.isFinalized = true;
    const archiveFinalized = createHeaderInfo(
      archiveFinalizedNumber,
      `0x${archiveFinalizedNumber}`,
      `0x${archiveFinalizedNumber - 1}`,
    );
    archiveFinalized.isFinalized = true;
    const client = createSubscriptionClient(watchedFinalized);
    const blockWatch = new BlockWatch(createClients(client, client) as any);

    await blockWatch.start('archive');
    await blockWatch.isLoaded.promise;
    client.rpc.chain.getFinalizedHead.mockResolvedValue(archiveFinalized.blockHash);
    client.rpc.chain.getHeader.mockResolvedValue({ __info: archiveFinalized });
    const restart = vi.spyOn(getInternalBlockWatch(blockWatch), 'restart').mockResolvedValue();
    vi.useFakeTimers();

    const refresh = blockWatch.refreshAfterResume();
    blockWatch.latestHeaders = [resumedFinalized];
    await vi.advanceTimersByTimeAsync(10_000);
    await refresh;

    expect(restart).toHaveBeenCalledTimes(expectedRestarts);
  });

  it('times out a stalled resume probe without restarting subscriptions', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const finalizedHeader = createHeaderInfo(100, '0x100', '0x099');
    finalizedHeader.isFinalized = true;
    const client = createSubscriptionClient(finalizedHeader);
    const blockWatch = new BlockWatch(createClients(client, client) as any);

    await blockWatch.start('archive');
    await blockWatch.isLoaded.promise;
    client.rpc.chain.getHeader.mockImplementation(() => new Promise(() => undefined));
    const restart = vi.spyOn(getInternalBlockWatch(blockWatch), 'restart');
    vi.useFakeTimers();

    const refresh = blockWatch.refreshAfterResume();
    const rejection = expect(refresh).rejects.toThrow(
      '[BlockWatch] Query timed out after 5000ms (getFinalizedHeaderAfterResume)',
    );
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;

    expect(restart).not.toHaveBeenCalled();
  });

  it('retries with a newer best block when the previous best head becomes unreadable', async () => {
    const finalizedHeader = createHeaderInfo(100, '0xfinalized', '0x099');
    finalizedHeader.isFinalized = true;
    const initialBestHeader = createHeaderInfo(110, '0xbest-1', '0x109');
    const newerBestHeader = createHeaderInfo(111, '0xbest-2', '0x110');
    const newerBestApi = runtimeClient({ query: { system: { events: vi.fn() } } }) as unknown as IBlockApi;
    const blockWatch = new BlockWatch(createClients({}, {}) as any);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    blockWatch.latestHeaders = [finalizedHeader, initialBestHeader];
    const getApiMock = vi.spyOn(blockWatch, 'getApi').mockImplementation(async block => {
      if (block.blockHash === initialBestHeader.blockHash) {
        blockWatch.latestHeaders = [finalizedHeader, newerBestHeader];
        throw new Error('Unable to retrieve header and parent from supplied hash');
      }
      if (block.blockHash === newerBestHeader.blockHash) {
        return newerBestApi;
      }
      throw new Error(`Unexpected block hash ${block.blockHash}`);
    });

    await expect(blockWatch.getCurrentApi()).resolves.toBe(newerBestApi);

    expect(getApiMock.mock.calls).toEqual([[initialBestHeader], [newerBestHeader]]);
    expect(warnSpy).toHaveBeenCalledWith(
      '[BlockWatch]: Failed to decorate best block, retrying with newer best block',
      expect.objectContaining({
        bestBlockNumber: 110,
        latestBestBlockNumber: 111,
      }),
    );
  });

  it('retries with the archive best block when no newer readable watched best is available', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const finalizedHeader = createHeaderInfo(100, '0xfinalized', '0x099');
    finalizedHeader.isFinalized = true;
    const bestHeader = createHeaderInfo(110, '0xbest', '0x109');
    const archiveBestHeader = createHeaderInfo(112, '0xarchive-best', '0x111');
    const archiveBestApi = runtimeClient({ query: { system: { events: vi.fn() } } }) as unknown as IBlockApi;
    const archiveClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockResolvedValue({ __info: archiveBestHeader }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients({}, archiveClient) as any);
    const error = new Error('Unable to retrieve header and parent from supplied hash');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    blockWatch.latestHeaders = [finalizedHeader, bestHeader];
    const getApiMock = vi.spyOn(blockWatch, 'getApi').mockImplementation(async block => {
      if (block.blockHash === bestHeader.blockHash) {
        throw error;
      }
      if (block.blockHash === archiveBestHeader.blockHash) {
        return archiveBestApi;
      }
      throw new Error(`Unexpected block hash ${block.blockHash}`);
    });

    await expect(blockWatch.getCurrentApi()).resolves.toBe(archiveBestApi);

    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith();
    expect(getApiMock.mock.calls).toEqual([[bestHeader], [archiveBestHeader]]);
    expect(warnSpy).toHaveBeenCalledWith(
      '[BlockWatch]: Failed to decorate watched best block, retrying with archive best block',
      expect.objectContaining({
        bestBlockNumber: 110,
        archiveBestBlockNumber: 112,
      }),
    );
  });

  it('throws when archive best matches the unreadable watched best', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const finalizedHeader = createHeaderInfo(100, '0xfinalized', '0x099');
    finalizedHeader.isFinalized = true;
    const bestHeader = createHeaderInfo(110, '0xbest', '0x109');
    const archiveClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockResolvedValue({ __info: bestHeader }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients({}, archiveClient) as any);
    const error = new Error('Unable to retrieve header and parent from supplied hash');

    blockWatch.latestHeaders = [finalizedHeader, bestHeader];
    const getApiMock = vi.spyOn(blockWatch, 'getApi').mockRejectedValue(error);

    await expect(blockWatch.getCurrentApi()).rejects.toBe(error);

    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith();
    expect(getApiMock.mock.calls).toEqual([[bestHeader]]);
  });

  it('retries signed block lookup on archive when the selected client disconnects', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const signedBlock = { block: { extrinsics: [] } };
    const prunedClient = {
      rpc: {
        chain: {
          getBlock: vi.fn().mockRejectedValue(new Error('WebSocket is not connected')),
        },
      },
    };
    const archiveClient = {
      rpc: {
        chain: {
          getBlock: vi.fn().mockResolvedValue(signedBlock),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
    getInternalBlockWatch(blockWatch).activeSource = 'pruned';

    const result = await blockWatch.getBlock(createHeaderInfo(110, '0xblock', '0xparent'));

    expect(prunedClient.rpc.chain.getBlock).toHaveBeenCalledWith('0xblock');
    expect(archiveClient.rpc.chain.getBlock).toHaveBeenCalledWith('0xblock');
    expect(result).toBe(signedBlock);
  });

  it('retries header lookup on archive when the pruned websocket drops mid-query', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const parentHeader = createHeaderInfo(109, '0xparent', '0xgrandparent');
    const prunedClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockRejectedValue(new Error('WebSocket is not connected')),
        },
      },
    };
    const archiveClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockResolvedValue({ __info: parentHeader }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
    blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
    getInternalBlockWatch(blockWatch).activeSource = 'pruned';

    const result = await blockWatch.getParentHeader(createHeaderInfo(110, '0xchild', '0xparent'));

    expect(prunedClient.rpc.chain.getHeader).toHaveBeenCalledWith('0xparent');
    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith('0xparent');
    expect(result).toBe(parentHeader);
  });

  it('retries gap recovery on archive when the selected client times out', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const finalizedHeader = createHeaderInfo(100, '0x100', '0x099');
    const bestHeader = createHeaderInfo(101, '0x101', '0x100');
    const prunedClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockRejectedValue(new Error('No response received from RPC endpoint in 60s')),
        },
      },
    };
    const archiveClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockImplementation(async (hash?: string) => {
            if (hash) {
              return { __info: finalizedHeader };
            }
            return { __info: bestHeader };
          }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
    blockWatch.latestHeaders = [finalizedHeader];
    const blockWatchInternal = getInternalBlockWatch(blockWatch);
    blockWatchInternal.activeSource = 'pruned';

    await blockWatchInternal.setFinalizedHeader(createHeader(bestHeader));

    expect(prunedClient.rpc.chain.getHeader).toHaveBeenCalledWith();
    expect(prunedClient.rpc.chain.getHeader).toHaveBeenCalledWith('0x100');
    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith();
    expect(archiveClient.rpc.chain.getHeader).toHaveBeenCalledWith('0x100');
    expect(blockWatch.bestBlockHeader.blockNumber).toBe(101);
    expect(blockWatch.finalizedBlockHeader.blockNumber).toBe(101);
  });

  it('retains an announced finalized head when the queried best head is stale', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const previousFinalizedHeader = createHeaderInfo(100, '0x100', '0x099');
    previousFinalizedHeader.isFinalized = true;
    const announcedFinalizedHeader = createHeaderInfo(101, '0x101', '0x100');
    const archiveClient = {
      rpc: {
        chain: {
          getHeader: vi.fn().mockResolvedValue({ __info: previousFinalizedHeader }),
        },
      },
    };
    const blockWatch = new BlockWatch(createClients(archiveClient, archiveClient) as any);
    blockWatch.latestHeaders = [previousFinalizedHeader];

    await getInternalBlockWatch(blockWatch).setFinalizedHeader(createHeader(announcedFinalizedHeader));

    expect(blockWatch.latestHeaders).toEqual([{ ...announcedFinalizedHeader, isFinalized: true }]);
  });

  it('keeps restarted headers when stale finalized recovery completes', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const oldFinalizedHeader = createHeaderInfo(100, '0x100', '0x099');
    const staleFinalizedHeader = createHeaderInfo(101, '0x101', '0x100');
    const restartedHeaders = [createHeaderInfo(200, '0x200', '0x199'), createHeaderInfo(201, '0x201', '0x200')];
    const staleBestHeader = createDeferredPromise<unknown>();
    const getHeader = vi.fn(() => staleBestHeader.promise);
    const archiveClient = { rpc: { chain: { getHeader } } };
    const blockWatch = new BlockWatch(createClients({}, archiveClient) as any);
    const blockWatchInternal = getInternalBlockWatch(blockWatch);
    blockWatch.latestHeaders = [oldFinalizedHeader];
    blockWatchInternal.subscriptionGeneration = 1;

    const staleUpdate = blockWatchInternal.setFinalizedHeader(createHeader(staleFinalizedHeader), 1);
    await vi.waitFor(() => expect(getHeader).toHaveBeenCalledOnce());

    blockWatchInternal.subscriptionGeneration = 2;
    blockWatch.latestHeaders = restartedHeaders;
    staleBestHeader.resolve({ __info: staleFinalizedHeader });
    await staleUpdate;

    expect(blockWatch.latestHeaders).toEqual(restartedHeaders);
  });

  it('starts on archive when the pruned client fails during startup', async () => {
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    const finalizedHeader = createHeaderInfo(100, '0x100', '0x099');
    const prunedClient = {
      rpc: {
        chain: {
          getFinalizedHead: vi.fn().mockRejectedValue(new Error('WebSocket is not connected')),
        },
      },
    };
    const archiveClient = createSubscriptionClient(finalizedHeader);
    const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);

    await blockWatch.start('pruned');

    expect(prunedClient.rpc.chain.getFinalizedHead).toHaveBeenCalledOnce();
    expect(archiveClient.rpc.chain.getFinalizedHead).toHaveBeenCalledOnce();
    expect(archiveClient.rpc.chain.subscribeNewHeads).toHaveBeenCalledOnce();
    expect(getInternalBlockWatch(blockWatch).activeSource).toBe('archive');
    expect(blockWatch.finalizedBlockHeader).toBe(finalizedHeader);
  });

  it('moves forced pruned subscriptions to archive on degradation and restores them after promotion', async () => {
    vi.useFakeTimers();
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const finalizedHeader = createHeaderInfo(100, '0x100', '0x099');
      const prunedClient = createSubscriptionClient(finalizedHeader);
      const archiveClient = createSubscriptionClient(finalizedHeader);
      const archiveFinalizedHead = createDeferredPromise<string>();
      archiveClient.rpc.chain.getFinalizedHead.mockImplementation(() => archiveFinalizedHead.promise);
      let onDegraded!: (error: Error | undefined, clientType: 'archive' | 'pruned') => void;
      let onPrunedClient!: () => void;
      const clients = {
        prunedClientPromise: Promise.resolve(prunedClient) as Promise<typeof prunedClient> | undefined,
        archiveClientPromise: Promise.resolve(archiveClient),
        events: {
          on: vi.fn((event: string, callback: (...args: any[]) => void) => {
            if (event === 'degraded') onDegraded = callback;
            if (event === 'on-pruned-client') onPrunedClient = callback;
            return () => undefined;
          }),
        },
      };
      const blockWatch = new BlockWatch(clients as any, true);

      await blockWatch.start();
      expect(blockWatch.subscriptionClient).toBe(prunedClient);

      clients.prunedClientPromise = undefined;
      onDegraded(undefined, 'pruned');
      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => expect(archiveClient.rpc.chain.getFinalizedHead).toHaveBeenCalledOnce());

      clients.prunedClientPromise = Promise.resolve(prunedClient);
      onPrunedClient();
      archiveFinalizedHead.resolve(finalizedHeader.blockHash);
      await vi.waitFor(() => expect(archiveClient.rpc.chain.subscribeNewHeads).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => expect(prunedClient.rpc.chain.subscribeNewHeads).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps concurrent startup callers attached when the pruned client connects', async () => {
    vi.useFakeTimers();
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    try {
      const finalizedHeader = createHeaderInfo(100, '0x100', '0x099');
      const finalizedHead = createDeferredPromise<string>();
      const archiveClient = createSubscriptionClient(finalizedHeader);
      archiveClient.rpc.chain.getFinalizedHead.mockImplementation(() => finalizedHead.promise);
      const prunedClient = createSubscriptionClient(finalizedHeader);
      let onPrunedClient!: () => void;
      const clients = {
        prunedClientPromise: Promise.resolve(prunedClient),
        archiveClientPromise: Promise.resolve(archiveClient),
        events: {
          on: vi.fn((event: string, callback: () => void) => {
            if (event === 'on-pruned-client') {
              onPrunedClient = callback;
            }
            return () => undefined;
          }),
        },
      };
      const blockWatch = new BlockWatch(clients as any);

      const firstStart = blockWatch.start('archive');
      const concurrentStart = blockWatch.start('archive');
      await vi.waitFor(() => expect(archiveClient.rpc.chain.getFinalizedHead).toHaveBeenCalledOnce());

      onPrunedClient();
      await vi.advanceTimersByTimeAsync(250);
      finalizedHead.resolve(finalizedHeader.blockHash);

      await expect(Promise.all([firstStart, concurrentStart])).resolves.toEqual([undefined, undefined]);
      expect(prunedClient.rpc.chain.getFinalizedHead).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues the current subscription after an unreadable new-head ancestry', async () => {
    vi.useFakeTimers();
    vi.spyOn(BlockWatch, 'readHeader').mockImplementation(readMockHeader);

    try {
      const finalizedHeader = createHeaderInfo(100, '0x100', '0x099');
      finalizedHeader.isFinalized = true;
      const staleHead = createHeaderInfo(102, '0x102-stale', '0x101-stale');
      const recoveredHeaders = [
        createHeaderInfo(101, '0x101', '0x100'),
        createHeaderInfo(102, '0x102', '0x101'),
        createHeaderInfo(103, '0x103', '0x102'),
      ];
      const recoveredHeadersByHash = new Map(recoveredHeaders.map(header => [header.blockHash, header]));
      const nextHeader = createHeaderInfo(104, '0x104', '0x103');
      let onNewHead!: (header: unknown) => Promise<void>;
      const prunedClient = {
        rpc: {
          chain: {
            getFinalizedHead: vi.fn().mockResolvedValue(finalizedHeader.blockHash),
            getHeader: vi.fn().mockImplementation(async (hash?: string) => {
              if (!hash || hash === finalizedHeader.blockHash) return { __info: finalizedHeader };

              const recoveredHeader = recoveredHeadersByHash.get(hash);
              if (recoveredHeader) return { __info: recoveredHeader };

              throw new Error('Unable to retrieve header and parent from supplied hash');
            }),
            subscribeNewHeads: vi.fn(async callback => {
              onNewHead = callback;
              return vi.fn();
            }),
            subscribeFinalizedHeads: vi.fn(async () => vi.fn()),
          },
        },
      };
      const archiveClient = {
        rpc: {
          chain: {
            getFinalizedHead: vi.fn().mockResolvedValue(finalizedHeader.blockHash),
            getHeader: vi.fn().mockImplementation(async (hash?: string) => {
              if (!hash) return { __info: recoveredHeaders.at(-1) };
              if (hash === finalizedHeader.blockHash) return { __info: finalizedHeader };

              const recoveredHeader = recoveredHeadersByHash.get(hash);
              if (recoveredHeader) return { __info: recoveredHeader };

              throw new Error('Unable to retrieve header and parent from supplied hash');
            }),
            subscribeNewHeads: vi.fn(async () => vi.fn()),
            subscribeFinalizedHeads: vi.fn(async () => vi.fn()),
          },
        },
      };
      const blockWatch = new BlockWatch(createClients(prunedClient, archiveClient) as any);
      const emittedBestBlocks: IBlockHeaderInfo[][] = [];
      blockWatch.events.on('best-blocks', headers => emittedBestBlocks.push(headers));

      await blockWatch.start('pruned');
      await onNewHead({ __info: staleHead });
      await vi.waitFor(() => expect(archiveClient.rpc.chain.getFinalizedHead).toHaveBeenCalledOnce());
      await vi.runAllTimersAsync();

      expect(getInternalBlockWatch(blockWatch).activeSource).toBe('pruned');
      expect(archiveClient.rpc.chain.subscribeNewHeads).not.toHaveBeenCalled();
      expect(archiveClient.rpc.chain.getHeader).not.toHaveBeenCalledWith(staleHead.parentHash);
      expect(blockWatch.latestHeaders).toEqual([finalizedHeader]);

      await onNewHead({ __info: nextHeader });
      await vi.waitFor(() => expect(emittedBestBlocks).toEqual([[...recoveredHeaders, nextHeader]]));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['success', 'failure'] as const)(
    'drops stopped block APIs when an event read finishes with %s',
    async outcome => {
      const events = createDeferred<RuntimeSystemEventRecord[]>();
      const firstBlockApi = {
        runtimeVersion: { specVersion: getOfflineRegistry().createType('u32', 163) },
        query: { system: { events: vi.fn(() => events.promise) } },
      };
      const secondBlockApi = { query: { system: { events: vi.fn() } } };
      const firstPrunedClient = { at: vi.fn().mockResolvedValue(firstBlockApi) };
      const secondPrunedClient = { at: vi.fn().mockResolvedValue(secondBlockApi) };
      const clients = createClients(firstPrunedClient, {}) as any;
      const blockWatch = new BlockWatch(clients);
      blockWatch.latestHeaders = [createHeaderInfo(100, '0xfinalized', '0xfinalized-parent')];
      getInternalBlockWatch(blockWatch).activeSource = 'pruned';

      const block = createHeaderInfo(110, '0xblock', '0xparent');
      expect(await blockWatch.getApi(block)).toBe(firstBlockApi);
      const oldRead = blockWatch.getEventsWithSpec(block).catch((error: unknown) => error);
      await vi.waitFor(() => expect(firstBlockApi.query.system.events).toHaveBeenCalled());

      clients.prunedClientPromise = Promise.resolve(secondPrunedClient);
      blockWatch.stop();

      expect(await blockWatch.getApi(block)).toBe(secondBlockApi);
      if (outcome === 'success') {
        events.resolve([]);
        expect(await oldRead).toMatchObject({ events: [], api: firstBlockApi });
      } else {
        const error = new Error('The stopped event request failed');
        events.reject(error);
        expect(await oldRead).toBe(error);
      }
      expect(await blockWatch.getApi(block)).toBe(secondBlockApi);
      expect(secondPrunedClient.at).toHaveBeenCalledOnce();
    },
  );

  it('retries a failed restart until subscriptions recover', async () => {
    vi.useFakeTimers();

    try {
      const blockWatch = new BlockWatch(createClients({}, {}) as any);
      const blockWatchInternal = getInternalBlockWatch(blockWatch);
      const previousHeaders = [createHeaderInfo(100, '0x100', '0x099'), createHeaderInfo(101, '0x101', '0x100')];

      blockWatch.latestHeaders = previousHeaders;
      blockWatchInternal.unsubscribe = vi.fn();
      const startMock = vi.spyOn(blockWatch, 'startWithCatchup').mockImplementation(async () => {
        blockWatchInternal.unsubscribe = vi.fn();
        if (startMock.mock.calls.length === 1) {
          blockWatch.latestHeaders = [previousHeaders[0]];
          throw new Error('offline');
        }
      });

      await blockWatchInternal.restart('archive', 'Detected archive client degradation');
      expect(startMock).toHaveBeenCalledTimes(1);
      expect(blockWatch.latestHeaders).toEqual(previousHeaders);

      await vi.advanceTimersByTimeAsync(2_500);
      expect(startMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps recovered state private and closes its subscriptions when finalized replay fails', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const blockWatch = new BlockWatch(createClients({}, {}) as any);
    const blockWatchInternal = getInternalBlockWatch(blockWatch);
    const previousHeaders = [createHeaderInfo(100, '0x100', '0x099'), createHeaderInfo(101, '0x101', '0x100')];
    const recoveredFinalized = createHeaderInfo(105, '0x105', '0x104');
    recoveredFinalized.isFinalized = true;
    const recoveredBest = createHeaderInfo(106, '0x106', recoveredFinalized.blockHash);
    const recoveredUnsubscribe = vi.fn();
    const bestUpdates: IBlockHeaderInfo[][] = [];
    const finalizedUpdates: IBlockHeaderInfo[][] = [];

    blockWatch.latestHeaders = previousHeaders;
    blockWatchInternal.unsubscribe = vi.fn();
    vi.spyOn(blockWatch, 'startWithCatchup').mockImplementation(async () => {
      blockWatch.latestHeaders = [recoveredFinalized, recoveredBest];
      blockWatchInternal.unsubscribe = recoveredUnsubscribe;
    });
    vi.spyOn(blockWatchInternal, 'fillNewHeadGap').mockRejectedValue(new Error('archive unavailable'));
    blockWatch.events.on('best-blocks', headers => bestUpdates.push(headers));
    blockWatch.events.on('finalized', headers => finalizedUpdates.push(headers));

    await blockWatchInternal.restart('archive', 'Detected archive client degradation');

    expect(blockWatch.latestHeaders).toEqual(previousHeaders);
    expect(bestUpdates).toEqual([]);
    expect(finalizedUpdates).toEqual([]);
    expect(recoveredUnsubscribe).toHaveBeenCalledOnce();
    blockWatch.destroy();
  });

  it('unsubscribes client event listeners on destroy', () => {
    const clientEventUnsubscribes = [vi.fn(), vi.fn(), vi.fn()];
    const blockWatch = new BlockWatch(createClients({}, {}, clientEventUnsubscribes) as any);

    blockWatch.destroy();

    for (const unsubscribe of clientEventUnsubscribes) {
      expect(unsubscribe).toHaveBeenCalledOnce();
    }
  });
});

function createHeaderInfo(blockNumber: number, blockHash: string, parentHash: string): IBlockHeaderInfo {
  return {
    isFinalized: false,
    blockNumber,
    blockHash,
    blockTime: blockNumber * 1_000,
    parentHash,
    author: 'author',
    tick: blockNumber,
  };
}

function createClients(prunedClient: unknown, archiveClient: unknown, clientEventUnsubscribes?: Array<() => void>) {
  const archive = archiveClient as any;
  archive.rpc ??= {};
  archive.rpc.chain ??= {};
  if (!archive.rpc.chain.getFinalizedHead) {
    const finalizedHash = '0xtest-archive-finalized';
    const getHeader = archive.rpc.chain.getHeader as ((hash?: string) => Promise<unknown>) | undefined;
    archive.rpc.chain.getFinalizedHead = vi.fn().mockResolvedValue(finalizedHash);
    archive.rpc.chain.getHeader = vi.fn(async (hash?: string) => {
      if (hash === finalizedHash) {
        return { __info: createHeaderInfo(Number.MAX_SAFE_INTEGER, finalizedHash, '0xparent') };
      }
      return getHeader ? await getHeader(hash) : undefined;
    });
  }

  let unsubscribeIndex = 0;
  return {
    prunedClientPromise: Promise.resolve(prunedClient),
    archiveClientPromise: Promise.resolve(archiveClient),
    events: {
      on: vi.fn().mockImplementation(() => clientEventUnsubscribes?.[unsubscribeIndex++] ?? (() => undefined)),
    },
  };
}

function createHeader(header: IBlockHeaderInfo) {
  return {
    __info: header,
    hash: { toHex: () => header.blockHash },
    number: { toNumber: () => header.blockNumber },
  };
}

function createSubscriptionClient(finalizedHeader: IBlockHeaderInfo) {
  return {
    rpc: {
      chain: {
        getFinalizedHead: vi.fn().mockResolvedValue(finalizedHeader.blockHash),
        getHeader: vi.fn().mockResolvedValue({ __info: finalizedHeader }),
        subscribeNewHeads: vi.fn(async () => vi.fn()),
        subscribeFinalizedHeads: vi.fn(async () => vi.fn()),
      },
    },
  };
}

function getInternalBlockWatch(blockWatch: BlockWatch) {
  return blockWatch as unknown as {
    activeSource: 'archive' | 'pruned';
    fillNewHeadGap(previousHeader: IBlockHeaderInfo, newHeader: IBlockHeaderInfo): Promise<IBlockHeaderInfo[]>;
    restart(source: 'archive' | 'pruned', reason: string): Promise<void>;
    setFinalizedHeader(header: ReturnType<typeof createHeader>, generation?: number): Promise<void>;
    subscriptionGeneration: number;
    unsubscribe?: () => void;
  };
}

function readMockHeader(header: unknown): IBlockHeaderInfo {
  return (header as { __info: IBlockHeaderInfo }).__info;
}

function createDeferredPromise<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
