import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import { createDeferred, createTypedEventEmitter, MiningFrames, NetworkConfig } from '../src/index.ts';
import type { IBlockHeaderInfo } from '../src/BlockWatch.ts';
import type { IFrameHistory } from '../src/interfaces/IFramesHistory.ts';

describe('MiningFrames frame refresh recovery', () => {
  afterEach(() => {
    NetworkConfig.clearRuntimeOverride('dev-docker');
    vi.restoreAllMocks();
  });

  it('resolves blocks inside sparse frame history from exact metadata or bracketed timing', async () => {
    NetworkConfig.setNetwork('dev-docker');
    const getHeader = vi.fn(async (blockNumber: number) =>
      createHeaderInfo(blockNumber, `0xblock${blockNumber}`, '0xparent', 16, 1_650),
    );
    const miningFrames = new MiningFrames(createClientsWithGenesis('0xgenesis') as any, { getHeader } as any);
    miningFrames.framesById = {
      ...Object.fromEntries(Array.from({ length: 18 }, (_, id) => [id, createFrameHistory(id)])),
      16: { ...createFrameHistory(16), firstBlockNumber: null },
    };
    miningFrames.currentFrameId = 17;

    await expect(miningFrames.getForBlock(165)).resolves.toBe(16);
    getHeader.mockResolvedValueOnce(createHeaderInfo(166, '0x166', '0x165', undefined, 1_660));
    await expect(miningFrames.getForBlock(166)).resolves.toBe(16);

    delete miningFrames.framesById[16];
    await expect(miningFrames.getForBlock(165)).resolves.toBe(16);
    getHeader.mockResolvedValueOnce(createHeaderInfo(166, '0x166', '0x165', undefined, 1_660));
    await expect(miningFrames.getForBlock(166)).rejects.toThrow('Frame timing is unavailable for block 166');

    getHeader.mockClear();
    await expect(miningFrames.getForBlock(172)).resolves.toBe(17);
    expect(getHeader).not.toHaveBeenCalled();
  });

  it('keeps live ticks moving after genesis when runtime frame history starts at frame one', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const firstFrame = createHeaderInfo(4, '0xframe1', '0x3', 1, 100);
    const latestHeader = createHeaderInfo(5, '0x5', firstFrame.blockHash, 1, 101);
    const frameStarts = vi.fn().mockResolvedValue([4]);
    const api = {
      query: { miningSlot: { frameStartBlockNumbers: frameStarts } },
      runtimeVersion: { specVersion: createNumberLike(163) },
    };
    const events = createTypedEventEmitter<{ 'best-blocks': (headers: IBlockHeaderInfo[]) => void }>();
    const blockWatch = {
      latestHeaders: [latestHeader],
      start: async () => undefined,
      getApi: async () => api,
      getHeader: async () => firstFrame,
      events,
    };
    const miningFrames = new MiningFrames(createClientsWithGenesis('0xgenesis') as any, blockWatch as any);
    const unavailableHistory = createDeferred<number[]>();

    try {
      await miningFrames.load();
      expect(miningFrames.framesById[0].firstBlockNumber).toBe(0);
      expect(miningFrames.getTickStart(1)).toBe(100);

      // An unrelated historical read must not block ordinary live updates after bootstrap.
      frameStarts.mockReturnValue(unavailableHistory.promise);
      const nextHeader = {
        ...createHeaderInfo(6, '0x6', latestHeader.blockHash, 1, 102),
        frameRewardTicksRemaining: 8,
      };
      events.emit('best-blocks', [nextHeader]);

      await vi.waitFor(() => expect(miningFrames.currentTick).toBe(102));
      expect(miningFrames.currentFrameRewardTicksRemaining).toBe(8);
      expect(miningFrames.getTickEnd(1)).toBe(110);
      expect(miningFrames.getTickStart(1)).toBe(100);
    } finally {
      unavailableHistory.resolve([]);
      await miningFrames.stop();
    }
  });

  it('repairs the saved frame at startup and reads history only when the frame changes', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const latestHeader = {
      ...createHeaderInfo(182, '0xlatest', '0x181', 18, 1_820),
      isNewFrame: false,
      frameRewardTicksRemaining: 10,
    };
    let frameHeader = createHeaderInfo(181, '0xframe', '0x180', 18, 1_810);
    const frameApi = {
      query: { miningSlot: { frameStartBlockNumbers: vi.fn().mockResolvedValue([181]) } },
      runtimeVersion: { specVersion: createNumberLike(153) },
    };
    const getApi = vi.fn().mockResolvedValue(frameApi);
    const blockWatch = {
      latestHeaders: [latestHeader],
      start: vi.fn(),
      getApi,
      getHeader: vi.fn(async (_blockNumber: number) => frameHeader),
      events: { on: vi.fn().mockReturnValue(vi.fn()) },
    };
    const updatesWriter = {
      read: async () =>
        JSON.stringify([
          ...Array.from({ length: 18 }, (_, frameId) => createFrameHistory(frameId)),
          {
            frameId: 18,
            frameStartTick: 1_800,
            dateStart: new Date(1_800_000),
            firstBlockNumber: 181,
            firstBlockHash: '0xstale',
            firstBlockTick: 1_800,
            firstBlockSpecVersion: 152,
          },
        ]),
      write: vi.fn(),
    };
    const miningFrames = new MiningFrames(
      createClientsWithGenesis('0xgenesis') as any,
      blockWatch as any,
      updatesWriter,
    );
    await miningFrames.load();

    expect(getApi).toHaveBeenNthCalledWith(1, latestHeader);
    expect(getApi).toHaveBeenNthCalledWith(2, frameHeader);
    expect(miningFrames.framesById[18]).toMatchObject({
      firstBlockNumber: 181,
      firstBlockHash: '0xframe',
      firstBlockTick: 1_810,
      firstBlockSpecVersion: 153,
    });

    const ordinaryHeader = {
      ...latestHeader,
      blockNumber: 183,
      blockHash: '0xordinary',
      parentHash: latestHeader.blockHash,
      tick: 1_830,
    };
    const startupApiReads = getApi.mock.calls.length;
    await miningFrames['onBestBlocks']([ordinaryHeader]);
    expect(getApi).toHaveBeenCalledTimes(startupApiReads);
    expect(blockWatch.getHeader).toHaveBeenCalledOnce();
    expect(miningFrames.currentTick).toBe(1_830);

    frameHeader = { ...frameHeader, blockHash: '0xreplacement', tick: 1_812, isNewFrame: true };
    getApi.mockRejectedValueOnce(new Error('The frame snapshot is temporarily unavailable'));
    await miningFrames['onBestBlocks']([frameHeader]);
    expect(miningFrames.framesById[18].firstBlockHash).toBe('0xframe');
    await miningFrames['onBestBlocks']([{ ...ordinaryHeader, blockNumber: 184, blockHash: '0xreplacement-tip' }]);
    expect(miningFrames.framesById[18]).toMatchObject({ firstBlockHash: '0xreplacement', firstBlockTick: 1_812 });
    frameHeader = { ...frameHeader, blockHash: '0xresumed-frame', tick: 1_814 };
    await miningFrames['onBestBlocks']([{ ...ordinaryHeader, blockNumber: 184, blockHash: '0xresumed-tip' }]);
    expect(miningFrames.framesById[18]).toMatchObject({ firstBlockHash: '0xresumed-frame', firstBlockTick: 1_814 });
    let newerStart = { ...createHeaderInfo(191, '0xoriginal-19', '0x190', 19, 1_910), isNewFrame: true };
    frameApi.query.miningSlot.frameStartBlockNumbers.mockResolvedValue([191, 181]);
    blockWatch.getHeader.mockImplementation(async blockNumber => (blockNumber === 191 ? newerStart : frameHeader));
    await miningFrames['onBestBlocks']([newerStart]);
    expect(miningFrames.currentFrameId).toBe(19);
    expect(miningFrames.framesById[19].firstBlockHash).toBe('0xoriginal-19');

    frameHeader = { ...frameHeader, blockHash: '0xfork-18', tick: 1_816 };
    newerStart = { ...newerStart, blockHash: '0xfork-19' };
    await miningFrames['onBestBlocks']([
      frameHeader,
      newerStart,
      { ...newerStart, blockNumber: 192, blockHash: '0xfork-tip', parentHash: newerStart.blockHash, isNewFrame: false },
    ]);
    expect(miningFrames.framesById[18]).toMatchObject({ firstBlockHash: '0xfork-18', firstBlockTick: 1_816 });
    expect(miningFrames.framesById[19]).toMatchObject({ firstBlockHash: '0xfork-19', firstBlockTick: 1_910 });
    await miningFrames.stop();
  });

  it('repairs an older gap at startup and persists it without negative frames hiding the gap', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const directory = await mkdtemp(Path.join(tmpdir(), 'mining-frame-gap-'));
    const historyPath = Path.join(directory, 'frames.json');
    const savedFrames = Array.from({ length: 21 }, (_, index) => createFrameHistory(index - 2)).filter(
      frame => frame.frameId !== 17,
    );
    await writeFile(historyPath, JSON.stringify(savedFrames));
    const updatesWriter = {
      read: () => readFile(historyPath, 'utf8'),
      write: (data: string) => writeFile(historyPath, data),
    };
    const latestHeader = createHeaderInfo(182, '0xlatest', '0x181', 18, 1_820);
    const api = {
      query: { miningSlot: { frameStartBlockNumbers: vi.fn().mockResolvedValue([181, 171, 161]) } },
      runtimeVersion: { specVersion: createNumberLike(153) },
    };
    const blockWatch = {
      latestHeaders: [latestHeader],
      start: vi.fn(),
      getApi: vi.fn().mockResolvedValue(api),
      getHeader: vi.fn(async (blockNumber: number) => {
        const frameId = Math.floor(blockNumber / 10);
        return createHeaderInfo(blockNumber, `0xframe${frameId}`, '0xparent', frameId, frameId * 100 + 10);
      }),
      events: { on: vi.fn().mockReturnValue(vi.fn()) },
    };
    const log = vi.spyOn(console, 'log');
    const miningFrames = new MiningFrames({} as any, blockWatch as any, updatesWriter);
    let restored: MiningFrames | undefined;
    try {
      await miningFrames.load();

      expect(miningFrames.getTickStart(17)).toBe(1_710);
      expect(miningFrames.currentFrameId).toBe(18);
      expect(miningFrames.getTickStart(16)).toBe(1_610);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('(1 missing)'));
      const persisted = JSON.parse(await readFile(historyPath, 'utf8')) as IFrameHistory[];
      expect(persisted.find(frame => frame.frameId === 17)).toMatchObject({
        frameStartTick: 1_710,
        firstBlockNumber: 171,
        firstBlockHash: '0xframe17',
      });
      expect(persisted.map(frame => frame.frameId)).toEqual(Array.from({ length: 21 }, (_, index) => index - 2));

      await miningFrames.stop();
      blockWatch.getHeader.mockClear();
      restored = new MiningFrames({} as any, blockWatch as any, updatesWriter);
      await restored.load();
      expect(restored.getTickStart(17)).toBe(1_710);
      expect(blockWatch.getHeader.mock.calls.map(([number]) => number)).toEqual([181]);
    } finally {
      await miningFrames.stop();
      await restored?.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps an exhausted gap pending and repairs it on the next block without regressing current observers', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const latestHeader = createHeaderInfo(182, '0xlatest', '0x181', 18, 1_820);
    const api = {
      query: { miningSlot: { frameStartBlockNumbers: vi.fn().mockResolvedValue([181]) } },
      runtimeVersion: { specVersion: createNumberLike(153) },
    };
    const blockWatch = {
      latestHeaders: [latestHeader],
      start: vi.fn(),
      getApi: vi.fn().mockResolvedValue(api),
      getHeader: vi.fn(async (blockNumber: number) => {
        const frameId = Math.floor(blockNumber / 10);
        return createHeaderInfo(blockNumber, `0xframe${frameId}`, '0xparent', frameId, frameId * 100 + 10);
      }),
      events: { on: vi.fn().mockReturnValue(vi.fn()) },
    };
    const miningFrames = new MiningFrames({} as any, blockWatch as any, {
      read: async () =>
        JSON.stringify(
          Array.from({ length: 19 }, (_, id) => createFrameHistory(id)).filter(
            x => x.frameId !== 15 && x.frameId !== 17,
          ),
        ),
      write: vi.fn(),
    });
    await miningFrames.load();
    const observedFrame = vi.fn<(frameId: number) => void>();
    const observedTick = vi.fn<(tick: number) => void>();
    const frameSubscription = miningFrames.onFrameId(observedFrame);
    const tickSubscription = miningFrames.onTick(observedTick);
    try {
      expect(miningFrames.getTickStart(16)).toBe(1_610);
      const historyReadsBeforeWaiting = blockWatch.getApi.mock.calls.length;
      const waiting = await Promise.allSettled(
        Array.from({ length: 10 }, (_, index) => miningFrames.waitForFrameId(index % 2 === 0 ? 15 : 17)),
      );
      expect(waiting.every(result => result.status === 'rejected')).toBe(true);
      expect(blockWatch.getApi.mock.calls.length).toBe(historyReadsBeforeWaiting);

      const history = createDeferred<number[]>();
      api.query.miningSlot.frameStartBlockNumbers.mockReturnValueOnce(history.promise);
      const refreshes: Promise<void>[] = [];
      let parentHash = latestHeader.blockHash;
      for (let blockNumber = 183; blockNumber <= 186; blockNumber++) {
        const header = {
          ...latestHeader,
          blockNumber,
          blockHash: `0x${blockNumber}`,
          parentHash,
          tick: blockNumber * 10,
          frameRewardTicksRemaining: 7,
        };
        parentHash = header.blockHash;
        blockWatch.latestHeaders = [header];
        refreshes.push(miningFrames['onBestBlocks']([header]));
      }
      expect(miningFrames.currentTick).toBe(1_860);
      expect(miningFrames.currentFrameRewardTicksRemaining).toBe(7);

      api.query.miningSlot.frameStartBlockNumbers.mockResolvedValue([181, 171, 161, 151, 141]);
      history.resolve([181, 171, 161, 151, 141]);
      await Promise.all(refreshes);

      await expect(miningFrames.waitForFrameId(17)).resolves.toBeUndefined();
      expect(miningFrames.getTickStart(15)).toBe(1_510);
      expect(miningFrames.getTickStart(17)).toBe(1_710);
      expect(miningFrames.getTickStart(16)).toBe(1_610);
      expect(miningFrames.currentFrameId).toBe(18);
      expect(observedFrame.mock.calls.map(([id]) => id)).toEqual([18, 18, 18]);
      expect(observedTick).toHaveBeenLastCalledWith(1_860);
    } finally {
      frameSubscription.unsubscribe();
      tickSubscription.unsubscribe();
      await miningFrames.stop();
    }
  });

  it('waits for the requested future record when a newer frame is published first', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const latestHeader = createHeaderInfo(182, '0xlatest', '0x181', 18, 1_820);
    const missingHeader = createDeferred<IBlockHeaderInfo>();
    const api = {
      query: { miningSlot: { frameStartBlockNumbers: vi.fn().mockResolvedValue([181]) } },
      runtimeVersion: { specVersion: createNumberLike(153) },
    };
    const blockWatch = {
      latestHeaders: [latestHeader],
      start: vi.fn(),
      getApi: vi.fn().mockResolvedValue(api),
      getHeader: vi.fn(async (blockNumber: number) => {
        if (blockNumber === 191) return await missingHeader.promise;
        const frameId = Math.floor(blockNumber / 10);
        return createHeaderInfo(blockNumber, `0xframe${frameId}`, '0xparent', frameId, frameId * 100 + 10);
      }),
      events: { on: vi.fn().mockReturnValue(vi.fn()) },
    };
    const miningFrames = new MiningFrames({} as any, blockWatch as any, {
      read: async () => JSON.stringify(Array.from({ length: 19 }, (_, id) => createFrameHistory(id))),
      write: vi.fn(),
    });
    await miningFrames.load();
    let requestedFrameIsReady = false;
    const waiting = miningFrames.waitForFrameId(19).then(() => {
      requestedFrameIsReady = true;
    });
    api.query.miningSlot.frameStartBlockNumbers.mockResolvedValue([201, 191, 181]);
    const update = miningFrames['onBestBlocks']([createHeaderInfo(202, '0xnew-tip', '0x201', 20, 2_020)]);
    try {
      await vi.waitFor(() => expect(blockWatch.getHeader).toHaveBeenCalledWith(191));
      expect(miningFrames.currentFrameId).toBe(20);
      expect(requestedFrameIsReady).toBe(false);
    } finally {
      missingHeader.resolve(createHeaderInfo(191, '0xframe19', '0xparent', 19, 1_910));
      await update;
      await waiting;
      await miningFrames.stop();
    }
    expect(requestedFrameIsReady).toBe(true);
    expect(miningFrames.getTickStart(19)).toBe(1_910);
  });

  it('refreshes and retries a stale persisted frame behind a valid newer frame', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const latestHeader = createHeaderInfo(192, '0xlatest', '0x191', 19, 1_920);
    const newerFrameHeader = createHeaderInfo(191, '0xnewer-frame', '0x190', 19, 1_910);
    const frameHeader = createHeaderInfo(181, '0xframe', '0x180', 18, 1_810);
    const unreadableError = new Error('Unable to retrieve header and parent from supplied hash');
    const currentApi = {
      query: {
        miningSlot: {
          frameStartBlockNumbers: vi.fn().mockResolvedValue([191, 181]),
        },
      },
    };
    const frameApi = {
      query: {
        miningSlot: {
          frameStartBlockNumbers: vi.fn().mockResolvedValue([181]),
        },
      },
      runtimeVersion: {
        specVersion: createNumberLike(153),
      },
    };
    const pendingFrameApi = createDeferred<typeof frameApi>();
    let frameApiCalls = 0;
    const getApi = vi.fn(async ({ blockHash }: IBlockHeaderInfo) => {
      if (blockHash === '0xstale') throw unreadableError;
      if (blockHash === latestHeader.blockHash) return currentApi;
      if (blockHash === newerFrameHeader.blockHash) return frameApi;
      if (blockHash === frameHeader.blockHash) {
        frameApiCalls += 1;
        return frameApiCalls === 1 ? frameApi : await pendingFrameApi.promise;
      }
      throw new Error(`Unexpected block hash ${blockHash}`);
    });
    const blockWatch = {
      latestHeaders: [latestHeader],
      getApi,
      getHeader: vi.fn(async (blockNumber: number) => {
        if (blockNumber === newerFrameHeader.blockNumber) return newerFrameHeader;
        if (blockNumber === frameHeader.blockNumber) return frameHeader;
        throw new Error(`Unexpected block number ${blockNumber}`);
      }),
      events: { on: vi.fn() },
    };
    const miningFrames = new MiningFrames({} as any, blockWatch as any);
    miningFrames.framesById[18] = {
      frameId: 18,
      frameStartTick: 1_800,
      dateStart: new Date(1_800_000),
      firstBlockNumber: 21_101,
      firstBlockHash: '0xstale',
      firstBlockTick: 1_800,
      firstBlockSpecVersion: 152,
    };
    miningFrames.framesById[19] = {
      frameId: 19,
      frameStartTick: 1_910,
      dateStart: new Date(1_910_000),
      firstBlockNumber: 191,
      firstBlockHash: '0xnewer-frame',
      firstBlockTick: 1_910,
      firstBlockSpecVersion: 153,
    };

    const frameStartPromise = miningFrames.getFrameStart(18);
    await vi.waitFor(() => expect(frameApiCalls).toBe(2));

    Object.assign(miningFrames.framesById[18], {
      firstBlockNumber: 182,
      firstBlockHash: '0xnext-frame',
    });
    pendingFrameApi.resolve(frameApi);
    const frameStart = await frameStartPromise;

    expect(frameStart.api).toBe(frameApi);
    expect(frameStart.frame).toMatchObject({
      firstBlockNumber: 181,
      firstBlockHash: '0xframe',
      firstBlockTick: 1_810,
      firstBlockSpecVersion: 153,
    });
  });

  it('does not reject higher callers when frame refresh hits a retryable API miss', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const latestHeader = createHeaderInfo(182, '0xlatest', '0x181', 18, 1_820);
    const frameHeader = createHeaderInfo(181, '0xframe', '0x180', 18, 1_810);
    const currentApi = {
      query: {
        miningSlot: {
          frameStartBlockNumbers: vi.fn().mockResolvedValue([181]),
        },
      },
    };
    const blockWatch = {
      getApi: vi
        .fn()
        .mockResolvedValueOnce(currentApi)
        .mockRejectedValueOnce(new Error('Unable to retrieve header and parent from supplied hash')),
      getHeader: vi.fn().mockResolvedValue(frameHeader),
      events: { on: vi.fn() },
    };
    const miningFrames = new MiningFrames({} as any, blockWatch as any);
    const checkForFrameChange = getCheckForFrameChange(miningFrames);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(checkForFrameChange.call(miningFrames, [latestHeader])).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledWith(
      '[Mining Frames] Failed to refresh frame history, will retry on the next block',
      expect.any(Error),
    );
    expect(miningFrames.framesById[18]).toBeUndefined();
  });

  it('retries load after an initial bootstrap failure and cleans up the temporary subscription', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const latestHeader = createHeaderInfo(0, '0xgenesis', '0xparent', 0, 0);
    const unsubscribeFirst = vi.fn();
    const unsubscribeSecond = vi.fn();
    const blockWatch = {
      latestHeaders: [latestHeader],
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
      isLoaded: { isRejected: false },
      events: {
        on: vi.fn().mockReturnValueOnce(unsubscribeFirst).mockReturnValueOnce(unsubscribeSecond),
      },
    };
    const clients = createClientsWithGenesis('0xgenesis');
    const miningFrames = new MiningFrames(clients as any, blockWatch as any);
    const onBestBlocks = vi
      .spyOn(miningFrames as any, 'onBestBlocks')
      .mockRejectedValueOnce(new Error('bootstrap failed'))
      .mockResolvedValueOnce(undefined);

    await expect(miningFrames.load()).rejects.toThrow('bootstrap failed');
    await expect(miningFrames.load()).resolves.toBeUndefined();

    expect(blockWatch.events.on).toHaveBeenCalledTimes(2);
    expect(unsubscribeFirst).toHaveBeenCalledOnce();
    expect(unsubscribeSecond).not.toHaveBeenCalled();
    expect(onBestBlocks).toHaveBeenCalledTimes(2);
  });

  it('retries load after a failed startup', async () => {
    NetworkConfig.setNetwork('dev-docker');

    const latestHeader = {
      ...createHeaderInfo(0, '0xgenesis', '0xparent', 0, 0),
      frameRewardTicksRemaining: 12,
    };
    const blockWatch = {
      latestHeaders: [latestHeader],
      start: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined),
      events: { on: vi.fn().mockReturnValue(vi.fn()) },
    };
    const clients = createClientsWithGenesis('0xgenesis');
    const miningFrames = new MiningFrames(clients as any, blockWatch as any);

    await expect(miningFrames.load()).rejects.toThrow('offline');
    await expect(miningFrames.load()).resolves.toBeUndefined();

    expect(blockWatch.start).toHaveBeenCalledTimes(2);
    expect(miningFrames.currentFrameRewardTicksRemaining).toBe(12);
  });
});

function createHeaderInfo(
  blockNumber: number,
  blockHash: string,
  parentHash: string,
  frameId?: number,
  tick = blockNumber,
): IBlockHeaderInfo {
  return {
    isFinalized: blockNumber <= 100,
    blockNumber,
    blockHash,
    blockTime: blockNumber * 1_000,
    parentHash,
    author: 'author',
    tick,
    frameId,
    frameRewardTicksRemaining: 10,
  };
}

function createNumberLike(value: number) {
  return {
    toNumber: () => value,
  };
}

function createFrameHistory(frameId: number): IFrameHistory {
  const tick = frameId * 100 + 10;
  return {
    frameId,
    frameStartTick: tick,
    dateStart: MiningFrames.getTickDate(tick),
    firstBlockNumber: frameId * 10 + 1,
    firstBlockHash: `0xframe${frameId}`,
    firstBlockTick: tick,
    firstBlockSpecVersion: 153,
  };
}

function createClientsWithGenesis(genesisHash: string) {
  return {
    prunedClientOrArchivePromise: Promise.resolve({
      genesisHash: { toHex: () => genesisHash },
      runtimeVersion: {
        specVersion: createNumberLike(153),
      },
    }),
  };
}

function getCheckForFrameChange(miningFrames: MiningFrames): (headers: IBlockHeaderInfo[]) => Promise<void> {
  return Reflect.get(miningFrames, 'checkForFrameChange') as (headers: IBlockHeaderInfo[]) => Promise<void>;
}
