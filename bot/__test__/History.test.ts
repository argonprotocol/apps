import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BotActivityType, NetworkConfig, type IHistoryFile } from '@argonprotocol/apps-core';
import { getOfflineRegistry, Keyring } from '@argonprotocol/mainchain';
import { getMainchainClient } from '@argonprotocol/apps-core/src/MainchainRpcProvider.ts';
import type { Codec } from '@polkadot/types/types';
import { History } from '../src/History.ts';
import { Storage } from '../src/Storage.ts';
import Bot from '../src/Bot.ts';

vi.mock('@argonprotocol/apps-core/src/MainchainRpcProvider.ts', () => ({ getMainchainClient: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

it('retains bid funding identity through price changes, removal and file reload', async () => {
  NetworkConfig.setNetwork('dev-docker');
  const directory = await mkdtemp(Path.join(tmpdir(), 'bid-funding-history-'));
  const storage = new Storage(directory);
  const history = new History(storage, 11);
  try {
    const bid = { address: 'synthetic-miner', fundingAddress: 'synthetic-funder', bidMicrogons: 10n };
    history.handleIncomingBids({
      tick: 1,
      blockNumber: 100,
      frameId: 11,
      nextEntrants: [bid],
      isReloadingInitialState: false,
    });
    history.handleIncomingBids({
      tick: 2,
      blockNumber: 101,
      frameId: 11,
      nextEntrants: [{ ...bid, bidMicrogons: 20n }],
      isReloadingInitialState: false,
    });
    history.handleIncomingBids({
      tick: 3,
      blockNumber: 102,
      frameId: 11,
      nextEntrants: [],
      isReloadingInitialState: false,
    });
    await history.handleShutdown();
  } finally {
    await storage.close();
  }
  const restored = new Storage(directory);
  try {
    const saved = await restored.historyFile(11).get();
    expect(
      saved.activities.filter(activity => activity.type === BotActivityType.BidReceived).map(activity => activity.data),
    ).toEqual([
      { bidderAddress: 'synthetic-miner', fundingAddress: 'synthetic-funder', microgonsPerSeat: 10n, bidPosition: 0 },
      {
        bidderAddress: 'synthetic-miner',
        fundingAddress: 'synthetic-funder',
        microgonsPerSeat: 20n,
        bidPosition: 0,
        previousMicrogonsPerSeat: 10n,
        previousBidPosition: 0,
      },
      {
        bidderAddress: 'synthetic-miner',
        fundingAddress: 'synthetic-funder',
        microgonsPerSeat: 20n,
        bidPosition: null,
        previousBidPosition: 0,
      },
    ]);
  } finally {
    await restored.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('repairs historical funding from each finalized block, preserves removals, and retains the repair after restart', async () => {
  NetworkConfig.setNetwork('dev-docker');
  const directory = await mkdtemp(Path.join(tmpdir(), 'bid-funding-repair-'));
  let storage = new Storage(directory);
  const registry = getOfflineRegistry();
  const miner = new Keyring({ type: 'sr25519' }).addFromUri('//Alice').address;
  const funder = new Keyring({ type: 'sr25519' }).addFromUri('//Bob').address;
  const laterFunder = new Keyring({ type: 'sr25519' }).addFromUri('//Charlie').address;
  const history = new History(storage, 11);
  for (const [blockNumber, nextEntrants] of [
    [100, [{ address: miner, bidMicrogons: 10n }]],
    [101, [{ address: miner, bidMicrogons: 20n }]],
    [102, []],
  ] as const) {
    history.handleIncomingBids({
      tick: blockNumber,
      blockNumber,
      frameId: 11,
      nextEntrants: [...nextEntrants],
      isReloadingInitialState: false,
    });
  }
  await history.handleShutdown();
  const original = await storage.historyFile(11).get();
  const reads: number[] = [];
  const bot = createHistoryBot(directory, storage, async block => {
    reads.push(block);
    if (block !== 100 && block !== 101) throw new Error('Unexpected historical block');
    return registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
      {
        accountId: miner,
        externalFundingAccount: block === 100 ? funder : laterFunder,
        bid: block === 100 ? 10n : 20n,
      },
    ]);
  });
  try {
    // Existing prices return immediately; the next ordinary refresh observes the repaired labels.
    expect(await bot.getHistoryForFrame(11)).toEqual(original);
    await expect
      .poll(async () => bidFunding(await bot.getHistoryForFrame(11)))
      .toEqual([funder, laterFunder, laterFunder]);
    const repaired = await storage.historyFile(11).get();
    expect(
      repaired.activities.map(activity => ({ ...activity, data: { ...activity.data, fundingAddress: undefined } })),
    ).toEqual(original.activities);
    expect(reads).toEqual([100, 101]);
    await storage.close();
    storage = new Storage(directory);
    const restarted = createHistoryBot(directory, storage, async () => {
      throw new Error('A persisted repair must not read the chain again');
    });
    expect(bidFunding(await restarted.getHistoryForFrame(11))).toEqual([funder, laterFunder, laterFunder]);
    expect(bidFunding(await storage.historyFile(11).get())).toEqual([funder, laterFunder, laterFunder]);
    restarted.blockWatch.destroy();
  } finally {
    bot.blockWatch.destroy();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps valid history after a failed read, backs off, and merges a retry without losing a concurrent live bid', async () => {
  NetworkConfig.setNetwork('dev-docker');
  const directory = await mkdtemp(Path.join(tmpdir(), 'bid-funding-retry-'));
  const storage = new Storage(directory);
  const registry = getOfflineRegistry();
  const miner = new Keyring({ type: 'sr25519' }).addFromUri('//Alice').address;
  const funder = new Keyring({ type: 'sr25519' }).addFromUri('//Bob').address;
  const history = new History(storage, 11);
  history.handleIncomingBids({
    tick: 1,
    blockNumber: 100,
    frameId: 11,
    nextEntrants: [{ address: miner, bidMicrogons: 10n }],
    isReloadingInitialState: false,
  });
  await history.handleShutdown();
  const original = await storage.historyFile(11).get();
  let attempts = 0;
  let release!: () => void;
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const bot = createHistoryBot(directory, storage, async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('Synthetic archive failure');
    await new Promise<void>(resolve => {
      release = resolve;
    });
    return registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
      { accountId: miner, externalFundingAccount: funder, bid: 10n },
    ]);
  });
  try {
    expect(await bot.getHistoryForFrame(11)).toEqual(original);
    await expect.poll(() => warning.mock.calls.length).toBe(1);
    expect(await bot.getHistoryForFrame(11)).toEqual(original);
    expect(attempts).toBe(1);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
    expect(await bot.getHistoryForFrame(11)).toEqual(original);
    await expect.poll(() => Boolean(release)).toBe(true);
    bot.history.handleIncomingBids({
      tick: 2,
      blockNumber: 103,
      frameId: 11,
      nextEntrants: [{ address: miner, fundingAddress: funder, bidMicrogons: 30n }],
      isReloadingInitialState: false,
    });
    await expect
      .poll(async () => (await storage.historyFile(11).get()).activities.length)
      .toBe(original.activities.length + 1);
    release();
    await expect.poll(async () => bidFunding(await bot.getHistoryForFrame(11))).toEqual([funder, funder]);
    const repaired = await storage.historyFile(11).get();
    expect(repaired.activities[0]).toEqual({
      ...original.activities[0],
      data: { ...original.activities[0].data, fundingAddress: funder },
    });
    expect(repaired.activities.at(-1)).toMatchObject({
      blockNumber: 103,
      data: { microgonsPerSeat: 30n, fundingAddress: funder },
    });
  } finally {
    release?.();
    bot.blockWatch.destroy();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function bidFunding(history: IHistoryFile) {
  return history.activities
    .filter(activity => activity.type === BotActivityType.BidReceived)
    .map(activity => activity.data.fundingAddress);
}

function createHistoryBot(directory: string, storage: Storage, readBids: (blockNumber: number) => Promise<Codec>) {
  const registry = getOfflineRegistry();
  const transport = {
    registry,
    query: {},
    tx: {},
    on: () => undefined,
    at: async (hash: string) => ({
      registry,
      query: { miningSlot: { bidsForNextSlotCohort: () => readBids(Number(BigInt(hash))) } },
    }),
  } as unknown as Awaited<ReturnType<typeof getMainchainClient>>;
  vi.mocked(getMainchainClient).mockResolvedValue(transport);
  const key = new Keyring({ type: 'sr25519' }).addFromUri('//Alice');
  const bot = new Bot({
    datadir: directory,
    fundingAccountId: key.address,
    bidderKeypair: key,
    vaultOperatorAddress: key.address,
    bitcoinInitializerDelegateKeypair: key,
    localRpcUrl: 'ws://127.0.0.1:1',
    archiveRpcUrl: 'ws://127.0.0.1:1',
    biddingRulesPath: Path.join(directory, 'rules.json'),
    sessionMiniSecret: `0x${'01'.repeat(32)}`,
  });
  bot.storage = storage;
  bot.history = new History(storage, 11);
  bot.blockWatch.latestHeaders = Array.from({ length: 102 }, (_, index) => {
    const blockNumber = 200 - index;
    return {
      blockNumber,
      blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
      parentHash: `0x${'00'.repeat(32)}`,
      blockTime: blockNumber * 1000,
      tick: blockNumber,
      author: '',
      isFinalized: true,
    };
  });
  return bot;
}
