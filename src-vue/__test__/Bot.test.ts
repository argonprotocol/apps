import './helpers/mocks.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BotActivityType,
  createDeferred,
  createTypedEventEmitter,
  JsonExt,
  type IBiddingRules,
  type IBidsFile,
  type IBotState,
  type IBotStateStarting,
  type IMiningCapitalRequest,
  type IMiningBiddingRulesRequest,
  type IHistoryFile,
  type ArgonClient,
  type Mining,
  type MiningFrames,
} from '@argonprotocol/apps-core';
import { encodeAddress, getOfflineRegistry } from '@argonprotocol/mainchain';
import { runtimeClient } from '@argonprotocol/runtime-client';
import type { BlockWatch } from '@argonprotocol/apps-core/src/BlockWatch.ts';
import { Bot } from '../lib/Bot.ts';
import { ServerAdmin } from '../lib/ServerAdmin.ts';
import { MiningSetupStatus } from '../interfaces/IConfig.ts';
import { BotStatus, BotSyncer } from '../lib/BotSyncer.ts';
import { BotWsClient } from '../lib/BotWsClient.ts';
import { Config } from '../lib/Config.ts';
import type { Db } from '../lib/Db.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import { Storage } from '../../bot/src/Storage.ts';
import MiningBot from '../../bot/src/Bot.ts';
import { startServer, type BotServer } from '../../bot/src/server.ts';
import { MiningActivities } from '../../bot/src/MiningActivities.ts';
import type { MoveCapital } from '../lib/MoveCapital.ts';
import { createTestDb } from './helpers/db.ts';
import { instanceChecks } from '../lib/Utils.ts';
import type Installer from '../lib/Installer.ts';
import type { ServerApiClient } from '../lib/ServerApiClient.ts';

vi.hoisted(() => {
  process.env.ROUTER_URL ??= 'na';
});

describe('Bot', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serves public bid fee identities through the existing client without changing stored auctions', async () => {
    const directory = await mkdtemp(Path.join(tmpdir(), 'bid-response-'));
    const storage = new Storage(directory);
    const bot = Object.assign(Object.create(MiningBot.prototype) as MiningBot, {
      storage,
      isReady: true,
      errorMessage: '',
    });
    Object.assign(bot, {
      options: { fundingAccountId: '5SyntheticFunding', bidderKeypair: { address: '5SyntheticProxy' } },
    });
    Object.defineProperty(
      bot,
      'miningFeePayerAddresses',
      Object.getOwnPropertyDescriptor(MiningBot.prototype, 'miningFeePayerAddresses')!,
    );
    let client: BotWsClient | undefined;
    let server: BotServer | undefined;
    try {
      storage.auctions.import({
        ...storage.auctions.get(10, 11),
        lastBlockNumber: 100,
        transactionFeesByBlock: { 100: 6n },
        microgonsBidTotal: 25n,
        seatCountWon: 1,
      });
      server = startServer(bot, 0);
      await server.waitForListening();
      const { host, port } = server.getAddress();
      client = await BotWsClient.connectToServerGateway({
        getAdminOperatorSessionId: async () => 'synthetic-session',
        getGatewayWebsocketUrl: () => `ws://${host}:${port}`,
      } as unknown as ServerApiClient);
      const response = await client.fetch('/bids', 10);
      expect(response).toMatchObject({
        cohortBiddingFrameId: 10,
        cohortActivationFrameId: 11,
        microgonsBidTotal: 25n,
        transactionFeesByBlock: { 100: 6n },
        feePayerAddresses: ['5SyntheticFunding', '5SyntheticProxy'],
      });
      expect(storage.auctions.get(10, 11)).not.toHaveProperty('feePayerAddresses');
      Object.assign(bot, {
        options: { fundingAccountId: '5SyntheticFunding', bidderKeypair: { address: '5SyntheticFunding' } },
      });
      expect((await client.fetch('/bids', 10)).feePayerAddresses).toEqual(['5SyntheticFunding']);

      Object.assign(bot, {
        options: { watchOnly: true, fundingAccountId: '5SyntheticFunding', bidderAccountId: '5SyntheticProxy' },
      });
      expect((await client.fetch('/bids', 10)).feePayerAddresses).toEqual(['5SyntheticFunding', '5SyntheticProxy']);

      Object.assign(bot, {
        options: { watchOnly: true, fundingAccountId: '5SyntheticFunding' },
      });
      expect((await client.fetch('/bids', 10)).feePayerAddresses).toEqual(['5SyntheticFunding']);
    } finally {
      client?.dispose();
      await server?.close();
      storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('bounds explicit bid-summary reads and rejects a provisional or different auction without persisting a copy', async () => {
    const config = createConfigStub({ isLoadedPromise: Promise.resolve() });
    const bot = new Bot(config as unknown as Config, Promise.resolve({} as Db), {
      canAccessServer: true,
    } as ServerApiClient);
    vi.spyOn(bot, 'loadServerConfig').mockResolvedValue();
    vi.spyOn(BotSyncer.prototype, 'load').mockResolvedValue();
    const moveCapital = {
      events: createTypedEventEmitter<{ 'allocation-updated': () => void }>(),
      getMiningCapitalRequest: () => undefined,
    } as MoveCapital;
    await bot.load(
      {} as Installer,
      {} as Mining,
      { blockWatch: { finalizedBlockHeader: { blockNumber: 200, frameId: 11 } } } as unknown as MiningFrames,
      moveCapital,
    );
    const bids: IBidsFile = {
      cohortBiddingFrameId: 10,
      cohortActivationFrameId: 11,
      biddingFrameRewardTicksRemaining: 0,
      lastBlockNumber: 100,
      microgonsBidTotal: 5n,
      transactionFeesByBlock: { 100: 2n },
      micronotsStakedPerSeat: 0n,
      microgonsToBeMinedPerBlock: 0n,
      seatCountWon: 1,
      allMinersCount: 1,
    };
    const client = createDeferred<BotWsClient>();
    const connection = vi.spyOn(bot, 'getClient').mockReturnValue(client.promise);
    vi.useFakeTimers();
    try {
      const timedOut = expect(bot.readMiningBidSnapshot(11)).rejects.toThrow('Reconnect your mining server');
      await vi.advanceTimersByTimeAsync(10_000);
      await timedOut;
      const fetch = vi.fn(async () => bids);
      connection.mockResolvedValue({ fetch } as unknown as BotWsClient);
      await expect(bot.readMiningBidSnapshot(11)).resolves.toEqual(bids);
      fetch.mockResolvedValueOnce({ ...bids, cohortActivationFrameId: 12 });
      await expect(bot.readMiningBidSnapshot(11)).rejects.toThrow('different auction');
      fetch.mockResolvedValueOnce({ ...bids, lastBlockNumber: 201 });
      await expect(bot.readMiningBidSnapshot(11)).rejects.toThrow('finalize');
      fetch.mockResolvedValueOnce({ ...bids, transactionFeesByBlock: { 201: 2n } });
      await expect(bot.readMiningBidSnapshot(11)).rejects.toThrow('finalize');
      fetch.mockResolvedValueOnce({ ...bids, biddingFrameRewardTicksRemaining: 1 });
      await expect(bot.readMiningBidSnapshot(11)).rejects.toThrow('not finished recording');
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes completed pushed activities while local server metadata is still syncing', async () => {
    const db = await createTestDb();
    const directory = await mkdtemp(Path.join(tmpdir(), 'desktop-mining-push-'));
    const storage = new Storage(directory);
    const timestamp = createDeferred<Date>();
    let syncer: BotSyncer | undefined;
    try {
      instanceChecks.delete(Config);
      const config = new Config(Promise.resolve(db));
      await config.load();
      const activities = new MiningActivities(storage);
      await activities.initializeRules(config.biddingRules);
      const facts = {
        currentFrameId: 11,
        winningBids: [],
        isBiddingOpen: true,
        isBidInProgress: true,
        maximumBidMicrogonsPerSeat: 2_000_000n,
      };
      await activities.observeBids({ facts, blockNumber: 100, finalized: false });
      const pending = await activities.snapshot();
      const state: IBotState = {
        ...facts,
        isReady: true,
        isSyncing: true,
        serverError: '',
        miningActivities: pending,
        botLastActiveBlockNumber: 100,
        botLastActiveDate: new Date('2026-01-01T00:00:00Z'),
        argonBlockNumbers: { localNode: 100, mainNode: 100 },
        bitcoinBlockNumbers: { localNode: 1, mainNode: 1, localNodeBlockTime: 1 },
        bidsInCurrentFrame: 0,
        bidsInPreviousFrame: 0,
        maxSeatsInPlay: 1,
        syncProgress: 100,
        bidsLastModifiedAt: new Date('2026-01-01T00:00:00Z'),
        earningsLastModifiedAt: new Date('2026-01-01T00:00:00Z'),
        oldestFrameIdToSync: 11,
        lastProcessedBlockNumber: 100,
        lastProcessedBlockHash: '0x100',
        lastFinalizedProcessedBlockNumber: 99,
        lastFinalizedProcessedBlockHash: '0x99',
        hasMiningBids: true,
        hasMiningSeats: false,
        currentTick: 100,
        finalizedFrameId: 10,
      };
      const server = { isGatewayReady: async () => true } as unknown as ServerApiClient;
      const bot = new Bot(config, Promise.resolve(db), server);
      bot.updateState({ ...state, argonBlockNumbers: { localNode: 99, mainNode: 99 } });
      const events = createTypedEventEmitter<{ '/state': (snapshot: IBotState | IBotStateStarting) => void }>();
      const client = { events, dispose: vi.fn() } as unknown as BotWsClient;
      vi.spyOn(BotWsClient, 'connectToServerGateway').mockResolvedValue(client);
      const getBlockTime = vi.fn(() => timestamp.promise);
      syncer = new BotSyncer(
        config,
        db,
        {} as Installer,
        server,
        {} as Mining,
        { blockWatch: { getBlockTime } } as unknown as MiningFrames,
        {
          onEvent: vi.fn(),
          setStatus: vi.fn(),
          setServerSyncProgress: vi.fn(),
          setDbSyncProgress: vi.fn(),
          setDbHistoryError: vi.fn(),
          setServerError: vi.fn(),
          setBotState: snapshot => bot.updateState(snapshot),
          setMiningActivities: snapshot => bot['applyMiningActivities'](snapshot),
        },
      );
      await syncer.getClient();
      events.emit('/state', state);
      await vi.waitFor(() => expect(getBlockTime).toHaveBeenCalled());

      await activities.observeBids({
        facts: { ...facts, isBidInProgress: false, submittedBidRange: { minimum: 100_000n, maximum: 2_000_000n } },
        blockNumber: 101,
        finalized: true,
      });
      const complete = await activities.snapshot();
      events.emit('/state', { ...state, miningActivities: complete });
      expect(bot.miningActivities?.bid?.status).toBe('complete');
      expect(bot.state?.argonBlockNumbers.localNode).toBe(99);
      events.emit('/state', state);
      expect(bot.miningActivities?.revision).toBe(complete.revision);

      timestamp.resolve(new Date('2026-01-01T00:00:00Z'));
      await vi.waitFor(() => expect(bot.state?.argonBlockNumbers.localNode).toBe(100));
      expect(bot.miningActivities?.bid?.status).toBe('complete');
    } finally {
      timestamp.resolve(new Date('2026-01-01T00:00:00Z'));
      syncer?.dispose();
      storage.close();
      await rm(directory, { recursive: true, force: true });
      await db.close();
    }
  });

  it('applies the acknowledged server activity before saving resolves and keeps the server policy after cache failure', async () => {
    const db = await createTestDb();
    const directory = await mkdtemp(Path.join(tmpdir(), 'desktop-mining-activity-'));
    const storage = new Storage(directory);
    try {
      instanceChecks.delete(Config);
      const config = new Config(Promise.resolve(db));
      await config.load();
      const activities = new MiningActivities(storage);
      await activities.initializeRules(config.biddingRules);
      const bot = new Bot(config, Promise.resolve(db), {} as any);
      Object.assign(bot, {
        status: BotStatus.Ready,
        state: { currentFrameId: 11, isBiddingOpen: true, winningBids: [] },
        blockWatch: { bestBlockHeader: { frameId: 11 } },
        miningActivities: await activities.snapshot(),
      });
      const accepted = createDeferred<void>();
      const client = {
        fetch: vi.fn(async (method: string, request?: IMiningBiddingRulesRequest) => {
          if (method === '/mining-activities') return activities.snapshot();
          if (method !== '/mining-bidding-rules' || !request) throw new Error('Unexpected mining request');
          await accepted.promise;
          return {
            accepted: true,
            activities: await activities.acceptRules({
              policyPending: false,
              rules: request.biddingRules,
              frameId: request.frameId,
              minimumBid: request.biddingRules.lowBidOverride!.microgonsPerSeat,
              maximumBid: request.biddingRules.highBidOverride!.microgonsPerSeat,
              previousMinimum: 100_000n,
            }),
          };
        }),
      };
      vi.spyOn(bot, 'getClient').mockResolvedValue(client as unknown as BotWsClient);
      const saving = bot.saveAuctionBids({ frameId: 11, lowBid: 200_000n, highBid: 500_000n });
      await vi.waitFor(() => expect(client.fetch).toHaveBeenCalledWith('/mining-bidding-rules', expect.anything()));
      expect(bot.miningActivities!.bid).toBeUndefined();
      accepted.resolve();
      await saving;
      expect(bot.miningActivities!.bid).toMatchObject({
        kind: 'increasing-low-bid',
        from: 100_000n,
        target: 200_000n,
        status: 'pending',
      });
      instanceChecks.delete(Config);
      const restored = new Config(Promise.resolve(db));
      await restored.load();
      expect(restored.biddingRules.lowBidOverride?.microgonsPerSeat).toBe(200_000n);
      config.biddingRules = { ...config.biddingRules, highBidOverride: { frameId: 11, microgonsPerSeat: 450_000n } };
      await bot.requireMiningActivities();
      expect(config.biddingRules.highBidOverride?.microgonsPerSeat).toBe(450_000n);
      await db.sql.execute(
        `CREATE TRIGGER RejectBidCache BEFORE UPDATE ON Config WHEN NEW.key = 'biddingRules' BEGIN SELECT RAISE(ABORT, 'synthetic cache failure'); END;`,
      );
      await bot.saveAuctionBids({ frameId: 11, lowBid: 300_000n, highBid: 600_000n });
      expect(bot.miningActivities!.bid!.target).toBe(300_000n);
      expect((await activities.snapshot()).biddingRules!.highBidOverride?.microgonsPerSeat).toBe(600_000n);
      expect(config.biddingRules.highBidOverride?.microgonsPerSeat).toBe(600_000n);
    } finally {
      storage.close();
      await rm(directory, { recursive: true, force: true });
      await db.close();
    }
  });

  it('delivers only the latest queued bid settings and rejects unsupported servers before writing', async () => {
    const db = await createTestDb();
    try {
      instanceChecks.delete(Config);
      const config = new Config(Promise.resolve(db));
      await config.load();
      const bot = new Bot(config, Promise.resolve(db), {} as any);
      Object.assign(bot, {
        status: BotStatus.Ready,
        state: { currentFrameId: 11, isBiddingOpen: true },
        blockWatch: { bestBlockHeader: { frameId: 11 } },
      });
      const getClient = vi.spyOn(bot, 'getClient');
      await expect(bot.saveAuctionBids({ frameId: 11, highBid: 500_000n })).rejects.toThrow(
        'Upgrade your mining server',
      );
      expect(getClient).not.toHaveBeenCalled();
      Object.assign(bot, { miningActivities: { version: 1, revision: 0, biddingRulesRevision: 0 } });
      const gate = createDeferred<void>();
      const received: bigint[] = [];
      const client = {
        fetch: vi.fn(async (method: string, request?: IMiningBiddingRulesRequest) => {
          if (method === '/mining-activities') {
            await gate.promise;
            return bot.miningActivities;
          }
          if (!request) throw new Error('Missing request');
          received.push(request.biddingRules.highBidOverride!.microgonsPerSeat);
          return {
            accepted: true,
            activities: {
              version: 1,
              revision: received.length,
              biddingRulesRevision: received.length,
              biddingRules: request.biddingRules,
              bid: {
                revision: received.length,
                frameId: 11,
                kind: 'decreasing-high-bid',
                origin: 'user',
                status: 'pending',
                minimumBid: 0n,
                maximumBid: request.biddingRules.highBidOverride!.microgonsPerSeat,
              },
            },
          };
        }),
      };
      getClient.mockResolvedValue(client as unknown as BotWsClient);
      const first = bot.saveAuctionBids({ frameId: 11, highBid: 500_000n });
      const latest = bot.saveAuctionBids({ frameId: 11, highBid: 300_000n });
      gate.resolve();
      await Promise.all([first, latest]);
      expect(received).toEqual([300_000n]);
      expect(config.biddingRules.highBidOverride?.microgonsPerSeat).toBe(300_000n);
      expect(bot.miningActivities!.bid!.maximumBid).toBe(300_000n);
    } finally {
      await db.close();
    }
  });

  it('does not let restored older capital history replace a newer server activity, while merging later legs of its own allocation', async () => {
    const directory = await mkdtemp(Path.join(tmpdir(), 'desktop-capital-activity-'));
    const storage = new Storage(directory);
    const activities = new MiningActivities(storage);
    try {
      const transfer = {
        legIndex: 0,
        hash: `0x${'11'.repeat(32)}`,
        submittedAtBlockNumber: 100,
        mortalityPeriod: 64,
        sourceAddress: 'synthetic-source',
        destinationAddress: 'synthetic-destination',
        microgons: 100n,
        micronots: 0n,
      };
      const newer = await activities.notifyCapital(
        { allocationId: 'synthetic-newer', legCount: 1, transfers: [transfer] },
        0,
      );
      let request: IMiningCapitalRequest = {
        expectedRevision: 0,
        notice: { allocationId: 'synthetic-older', legCount: 1, transfers: [transfer] },
      };
      const moveCapital = { getMiningCapitalRequest: () => JsonExt.parse(JsonExt.stringify(request)) } as MoveCapital;
      const bot = new Bot(createConfigStub() as any, Promise.resolve({} as any), {} as any);
      Object.assign(bot, { moveCapital });
      bot.miningActivities = newer.activities;
      vi.spyOn(bot, 'getClient').mockResolvedValue({
        fetch: async (_method: string, input: IMiningCapitalRequest) =>
          activities.notifyCapital(input.notice, input.expectedRevision),
      } as unknown as BotWsClient);
      await bot.notifyCapitalChange();
      expect(bot.miningActivities.capital?.allocationId).toBe('synthetic-newer');
      expect((await activities.snapshot()).capital?.allocationId).toBe('synthetic-newer');
      request = {
        expectedRevision: newer.activities.capital!.revision,
        notice: { allocationId: 'synthetic-current', legCount: 2, transfers: [transfer] },
      };
      await bot.notifyCapitalChange();
      const acceptedRevision = bot.miningActivities.capital!.revision;
      expect(bot.miningActivities.capital).toMatchObject({ allocationId: 'synthetic-current', status: 'pending' });
      request.notice.transfers.push({ ...transfer, legIndex: 1, hash: `0x${'22'.repeat(32)}` });
      await bot.notifyCapitalChange();
      expect(bot.miningActivities.capital!.transfers.map(item => item.legIndex)).toEqual([0, 1]);
      expect(bot.miningActivities.capital!.revision).toBeGreaterThan(acceptedRevision);
    } finally {
      storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('repairs settings from a ready error snapshot and resumes synchronization after a failed rebuild', async () => {
    const rules = { ...(Config.getDefault('biddingRules') as IBiddingRules), minimumTenDayReturnPct: 60 };
    const config = createConfigStub({ isLoadedPromise: Promise.resolve(), biddingRules: rules });
    const bot = new Bot(config as any, Promise.resolve({} as any), { canAccessServer: true } as any);
    vi.spyOn(bot, 'loadServerConfig').mockResolvedValue();
    vi.spyOn(BotSyncer.prototype, 'load').mockResolvedValue();
    const moveCapital = {
      events: createTypedEventEmitter<{ 'allocation-updated': () => void }>(),
      getMiningCapitalRequest: () => undefined,
    } as MoveCapital;
    await bot.load({} as any, {} as any, { blockWatch: { bestBlockHeader: { frameId: 11 } } } as any, moveCapital);
    const { botSyncer } = bot as unknown as { botSyncer: BotSyncer };
    const syncer = botSyncer as unknown as { runSync(state: IBotStateStarting): Promise<void> };
    const state: IBotStateStarting = {
      isReady: false,
      isSyncing: false,
      syncProgress: 0,
      argonBlockNumbers: { localNode: 0, mainNode: 0 },
      bitcoinBlockNumbers: { localNode: 0, mainNode: 0, localNodeBlockTime: 0 },
      serverError: 'Save your minimum 10-day return in Bot Settings before bidding.',
    };
    await syncer.runSync(state);
    expect(bot.isBroken).toBe(true);
    expect(bot.serverError).toBe(state.serverError);
    expect(bot.state).toBeNull();
    expect(bot.miningActivities).toBeUndefined();

    const readyState = {
      ...state,
      isReady: true,
      isSyncing: true,
      currentFrameId: 11,
      miningActivities: { version: 1, revision: 0, biddingRulesRevision: 0 },
    } satisfies IBotStateStarting & Pick<IBotState, 'currentFrameId'>;
    await syncer.runSync(readyState);
    vi.spyOn(bot, 'getClient').mockResolvedValue({
      fetch: vi.fn(async (method: string, request?: IMiningBiddingRulesRequest) => {
        if (method === '/mining-activities') return readyState.miningActivities;
        if (method !== '/mining-bidding-rules' || !request) throw new Error('Unexpected mining request');
        if (request.frameId !== readyState.currentFrameId) throw new Error('The auction frame changed.');
        if (request.expectedRevision !== readyState.miningActivities.biddingRulesRevision)
          throw new Error('The bidding rules revision changed.');
        return {
          accepted: true,
          activities: { version: 1, revision: 1, biddingRulesRevision: 1, biddingRules: request.biddingRules },
        };
      }),
    } as unknown as BotWsClient);
    await bot.resyncBiddingRules();
    expect(bot.state?.currentFrameId).toBe(11);
    expect(bot.miningActivities?.biddingRules).toEqual(rules);
    expect(bot.miningActivities?.biddingRulesRevision).toBe(1);
    expect(bot.isReady).toBe(false);
    expect(bot.isBroken).toBe(true);
    expect(bot.serverError).toBe(state.serverError);
    expect(botSyncer.isPaused).toBe(false);

    vi.spyOn(ServerAdmin.prototype, 'stopBotDocker').mockResolvedValue();
    const start = vi
      .spyOn(ServerAdmin.prototype, 'startBotDocker')
      .mockRejectedValue(new Error('Synthetic build failure'));
    await expect(bot.restart()).rejects.toThrow('Synthetic build failure');
    expect(botSyncer.isPaused).toBe(false);
    expect(bot.serverError).toBe('Synthetic build failure');
    expect(bot.isBroken).toBe(true);

    start.mockResolvedValue();
    await bot.restart();
    expect(botSyncer.isPaused).toBe(false);
    expect(bot.isReady).toBe(false);
    await syncer.runSync({ ...state, serverError: null });
    expect(bot.serverError).toBeNull();
    expect(bot.isStarting).toBe(true);
  });

  it('reconstructs the lowest winning price after whole blocks, including replacements and automatic increases', () => {
    const history: IHistoryFile = {
      activities: [
        {
          id: 1,
          tick: 1,
          frameId: 11,
          blockNumber: 100,
          type: BotActivityType.BidReceived,
          data: { bidderAddress: 'synthetic-a', microgonsPerSeat: 2_000_000n, bidPosition: 0 },
        },
        {
          id: 2,
          tick: 1,
          frameId: 11,
          blockNumber: 100,
          type: BotActivityType.BidReceived,
          data: { bidderAddress: 'synthetic-b', microgonsPerSeat: 1_000_000n, bidPosition: 1 },
        },
        // A replacement and the displaced bidder's removal are one observed block, not separate prices.
        {
          id: 3,
          tick: 2,
          frameId: 11,
          blockNumber: 101,
          type: BotActivityType.BidReceived,
          data: { bidderAddress: 'synthetic-c', microgonsPerSeat: 3_000_000n, bidPosition: 0 },
        },
        {
          id: 4,
          tick: 2,
          frameId: 11,
          blockNumber: 101,
          type: BotActivityType.BidReceived,
          data: { bidderAddress: 'synthetic-a', microgonsPerSeat: 2_000_000n, bidPosition: 1, previousBidPosition: 0 },
        },
        {
          id: 5,
          tick: 2,
          frameId: 11,
          blockNumber: 101,
          type: BotActivityType.BidReceived,
          data: { bidderAddress: 'synthetic-b', microgonsPerSeat: 1_000_000n, previousBidPosition: 1 },
        },
        {
          id: 6,
          tick: 2,
          frameId: 11,
          blockNumber: 102,
          type: BotActivityType.BidReceived,
          data: {
            bidderAddress: 'synthetic-a',
            microgonsPerSeat: 2_500_000n,
            bidPosition: 1,
            previousMicrogonsPerSeat: 2_000_000n,
            previousBidPosition: 1,
          },
        },
        {
          id: 7,
          tick: 2,
          frameId: 11,
          blockNumber: 102,
          type: BotActivityType.BidReceived,
          data: {
            bidderAddress: 'synthetic-c',
            microgonsPerSeat: 4_000_000n,
            bidPosition: 0,
            previousMicrogonsPerSeat: 3_000_000n,
            previousBidPosition: 0,
          },
        },
        {
          id: 8,
          tick: 3,
          frameId: 11,
          blockNumber: 103,
          type: BotActivityType.BidsSubmitted,
          data: { kind: 'maximum', microgonsPerSeat: 20_000_000n, submittedCount: 1, txFeePlusTip: 0n },
        },
        {
          id: 9,
          tick: 3,
          frameId: 11,
          blockNumber: 104,
          type: BotActivityType.BidReceived,
          data: {
            bidderAddress: 'synthetic-c',
            microgonsPerSeat: 5_000_000n,
            bidPosition: 0,
            previousMicrogonsPerSeat: 4_000_000n,
            previousBidPosition: 0,
          },
        },
        {
          id: 10,
          tick: 4,
          frameId: 12,
          blockNumber: 104,
          type: BotActivityType.BidReceived,
          data: { bidderAddress: 'synthetic-other-frame', microgonsPerSeat: 1n, bidPosition: 0 },
        },
        {
          id: 11,
          tick: 5,
          frameId: 11,
          blockNumber: 105,
          type: BotActivityType.BidReceived,
          data: {
            bidderAddress: 'synthetic-a',
            microgonsPerSeat: 6_000_000n,
            bidPosition: 0,
            previousMicrogonsPerSeat: 2_500_000n,
            previousBidPosition: 1,
          },
        },
      ],
    };
    const result = Bot.summarizeBidPriceHistory({
      history,
      snapshot: {
        currentFrameId: 10,
        botLastActiveBlockNumber: 104,
        winningBids: [
          { address: 'synthetic-c', bidPosition: 0, microgonsPerSeat: 5_000_000n },
          { address: 'synthetic-a', bidPosition: 1, microgonsPerSeat: 2_500_000n },
        ],
      },
    });

    expect(result).toEqual({
      points: [
        { blockNumber: 100, microgonsPerSeat: 1_000_000n, bidderAddress: 'synthetic-a' },
        { blockNumber: 101, microgonsPerSeat: 2_000_000n, bidderAddress: 'synthetic-c' },
        { blockNumber: 102, microgonsPerSeat: 2_500_000n, bidderAddress: 'synthetic-c' },
      ],
      hasGap: false,
    });
  });

  it('does not attribute a price change to a removed bid', () => {
    const result = Bot.summarizeBidPriceHistory({
      history: {
        activities: [
          {
            id: 1,
            tick: 1,
            frameId: 11,
            blockNumber: 100,
            type: BotActivityType.BidReceived,
            data: { bidderAddress: 'synthetic-a', microgonsPerSeat: 2_000_000n, bidPosition: 0 },
          },
          {
            id: 2,
            tick: 1,
            frameId: 11,
            blockNumber: 100,
            type: BotActivityType.BidReceived,
            data: { bidderAddress: 'synthetic-b', microgonsPerSeat: 1_000_000n, bidPosition: 1 },
          },
          {
            id: 3,
            tick: 2,
            frameId: 11,
            blockNumber: 101,
            type: BotActivityType.BidReceived,
            data: { bidderAddress: 'synthetic-b', microgonsPerSeat: 1_000_000n, previousBidPosition: 1 },
          },
        ],
      },
      snapshot: {
        currentFrameId: 10,
        botLastActiveBlockNumber: 101,
        winningBids: [{ address: 'synthetic-a', microgonsPerSeat: 2_000_000n, bidPosition: 0 }],
      },
    });

    expect(result).toEqual({
      points: [
        { blockNumber: 100, microgonsPerSeat: 1_000_000n, bidderAddress: 'synthetic-a' },
        { blockNumber: 101, microgonsPerSeat: 2_000_000n, bidderAddress: undefined },
      ],
      hasGap: false,
    });
  });

  it('stops before a recording gap instead of extending newer prices into unknown history', () => {
    const result = Bot.summarizeBidPriceHistory({
      history: {
        activities: [
          {
            id: 1,
            tick: 1,
            frameId: 11,
            blockNumber: 100,
            type: BotActivityType.BidReceived,
            data: { bidderAddress: 'synthetic-a', microgonsPerSeat: 1_000_000n, bidPosition: 0 },
          },
          // The bot resumed with a different price, then observed another automatic increase.
          {
            id: 2,
            tick: 2,
            frameId: 11,
            blockNumber: 110,
            type: BotActivityType.BidReceived,
            data: {
              bidderAddress: 'synthetic-a',
              microgonsPerSeat: 4_000_000n,
              previousMicrogonsPerSeat: 3_000_000n,
              bidPosition: 0,
              previousBidPosition: 0,
            },
          },
        ],
      },
      snapshot: {
        currentFrameId: 10,
        botLastActiveBlockNumber: 110,
        winningBids: [{ address: 'synthetic-a', bidPosition: 0, microgonsPerSeat: 4_000_000n }],
      },
    });

    expect(result).toEqual({
      points: [{ blockNumber: 110, microgonsPerSeat: 4_000_000n, bidderAddress: 'synthetic-a', gapBefore: true }],
      hasGap: true,
    });
  });

  it.each(['activity', 'snapshot', 'missing'] as const)(
    'uses recorded bid funding identity without guessing from %s while summarizing prices',
    source => {
      const fundingAddress = 'synthetic-funder';
      const result = Bot.summarizeBidPriceHistory({
        history: {
          activities: [
            {
              id: 1,
              tick: 1,
              frameId: 11,
              blockNumber: 100,
              type: BotActivityType.BidReceived,
              data: {
                bidderAddress: 'synthetic-miner',
                bidPosition: 0,
                microgonsPerSeat: 10n,
                ...(source === 'activity' ? { fundingAddress } : {}),
              },
            },
          ],
        },
        snapshot: {
          currentFrameId: 10,
          botLastActiveBlockNumber: 100,
          winningBids: [
            {
              address: 'synthetic-miner',
              bidPosition: 0,
              microgonsPerSeat: 10n,
              ...(source === 'snapshot' ? { fundingAddress } : {}),
            },
          ],
        },
      });
      expect(result.points).toEqual([
        {
          blockNumber: 100,
          bidderAddress: 'synthetic-miner',
          microgonsPerSeat: 10n,
          ...(source === 'activity' ? { fundingAddress } : {}),
        },
      ]);
      expect(result.hasGap).toBe(false);
    },
  );

  it('uses block times for existing history despite decreasing bid ticks and caches only finalized times', async () => {
    const history: IHistoryFile = {
      activities: Array.from({ length: 4 }, (_, index) => ({
        id: index + 1,
        tick: 4 - index,
        blockNumber: 100 + index,
        frameId: 11,
        type: BotActivityType.BidReceived,
        data: {
          bidderAddress: 'synthetic-a',
          bidPosition: 0,
          microgonsPerSeat: BigInt(index + 1) * 1_000_000n,
          ...(index ? { previousBidPosition: 0, previousMicrogonsPerSeat: BigInt(index) * 1_000_000n } : {}),
        },
      })),
    };
    let activeReads = 0;
    let maximumActiveReads = 0;
    const blockWatch = {
      finalizedBlockHeader: {
        blockNumber: 102,
        blockHash: `0x${'01'.repeat(32)}`,
        parentHash: `0x${'02'.repeat(32)}`,
        blockTime: Date.UTC(2026, 7, 15, 12, 0, 2),
        tick: 100,
        author: 'synthetic-author',
        isFinalized: true,
      },
      getBlockTime: vi.fn(async (blockNumber: number) => {
        activeReads += 1;
        maximumActiveReads = Math.max(maximumActiveReads, activeReads);
        await Promise.resolve();
        if (blockNumber === 103) blockWatch.finalizedBlockHeader.blockNumber = 103;
        activeReads -= 1;
        return new Date(Date.UTC(2026, 7, 15, 12, 0, blockNumber - 100));
      }),
    } satisfies Pick<BlockWatch, 'getBlockTime' | 'finalizedBlockHeader'>;
    const bot = new Bot(createConfigStub() as any, Promise.resolve({} as any), {} as any);
    Object.assign(bot, {
      status: BotStatus.Ready,
      blockWatch,
      state: {
        currentFrameId: 10,
        botLastActiveBlockNumber: 103,
        winningBids: [{ address: 'synthetic-a', bidPosition: 0, microgonsPerSeat: 4_000_000n }],
      },
    });
    const connected = createDeferred<void>();
    connected.resolve();
    vi.spyOn(bot, 'getClient').mockResolvedValue({
      connectDeferred: connected,
      fetch: vi.fn(async () => history),
    } as unknown as BotWsClient);

    const result = await bot.fetchBidPriceHistory(10);
    expect(result.points).toEqual([
      {
        blockNumber: 100,
        microgonsPerSeat: 1_000_000n,
        bidderAddress: 'synthetic-a',
        blockTime: new Date('2026-08-15T12:00:00Z'),
      },
      {
        blockNumber: 101,
        microgonsPerSeat: 2_000_000n,
        bidderAddress: 'synthetic-a',
        blockTime: new Date('2026-08-15T12:00:01Z'),
      },
      {
        blockNumber: 102,
        microgonsPerSeat: 3_000_000n,
        bidderAddress: 'synthetic-a',
        blockTime: new Date('2026-08-15T12:00:02Z'),
      },
      {
        blockNumber: 103,
        microgonsPerSeat: 4_000_000n,
        bidderAddress: 'synthetic-a',
        blockTime: new Date('2026-08-15T12:00:03Z'),
      },
    ]);
    expect(maximumActiveReads).toBeLessThanOrEqual(3);

    blockWatch.getBlockTime.mockRejectedValueOnce(new Error('Synthetic header unavailable'));
    await expect(bot.fetchBidPriceHistory(10)).rejects.toThrow('Synthetic header unavailable');
    blockWatch.getBlockTime.mockResolvedValueOnce(new Date('2026-08-15T12:00:04Z'));
    const refreshed = await bot.fetchBidPriceHistory(10);
    expect(refreshed.points.slice(0, 3)).toEqual(result.points.slice(0, 3));
    expect(refreshed.points.at(-1)).toEqual({
      blockNumber: 103,
      microgonsPerSeat: 4_000_000n,
      bidderAddress: 'synthetic-a',
      blockTime: new Date('2026-08-15T12:00:04Z'),
    });
    expect(blockWatch.getBlockTime.mock.calls.map(([blockNumber]) => blockNumber)).toEqual([
      100, 101, 102, 103, 103, 103,
    ]);

    history.activities = history.activities.map(activity => ({
      ...activity,
      blockNumber: activity.blockNumber! + 100,
      frameId: 12,
    }));
    bot.state!.currentFrameId = 11;
    bot.state!.botLastActiveBlockNumber = 203;
    const controller = new AbortController();
    blockWatch.getBlockTime.mockImplementationOnce(async () => {
      controller.abort();
      return new Date('2026-08-15T12:01:40Z');
    });
    await expect(bot.fetchBidPriceHistory(11, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(blockWatch.getBlockTime.mock.calls.slice(-3).map(([blockNumber]) => blockNumber)).toEqual([200, 201, 202]);
  });

  it('persists downloaded bidding rules through the dedicated config save path', async () => {
    const remoteRules = {
      seatGoal: {
        type: 'static',
        seats: 1,
      },
    };
    vi.spyOn(ServerAdmin.prototype, 'downloadConfigState').mockResolvedValue({
      biddingRules: remoteRules as any,
      oldestFrameIdToSync: 42,
      ethereumBeaconApiUrl: 'https://beacon.example',
      ethereumExecutionRpcUrl: 'https://execution.example',
    });
    const config = createConfigStub();
    const bot = new Bot(config as any, Promise.resolve({} as any), {} as any);

    await bot.loadServerConfig();

    expect(config.biddingRules).toEqual(remoteRules);
    expect(config.oldestFrameIdToSync).toBe(42);
    expect(config.ethereumBeaconApiUrl).toBe('https://beacon.example');
    expect(config.ethereumExecutionRpcUrl).toBe('https://execution.example');
    expect(config.saveBiddingRules).toHaveBeenCalledTimes(1);
    expect(config.save).not.toHaveBeenCalled();
  });

  it('preserves local config when the server omits optional env state fields', async () => {
    vi.spyOn(ServerAdmin.prototype, 'downloadConfigState').mockResolvedValue({
      biddingRules: undefined,
      oldestFrameIdToSync: undefined,
      ethereumBeaconApiUrl: undefined,
      ethereumExecutionRpcUrl: undefined,
    });
    const config = createConfigStub({
      oldestFrameIdToSync: 88,
      ethereumBeaconApiUrl: 'https://local-beacon.example',
      ethereumExecutionRpcUrl: 'https://local-execution.example',
    });
    const bot = new Bot(config as any, Promise.resolve({} as any), {} as any);

    await bot.loadServerConfig();

    expect(config.oldestFrameIdToSync).toBe(88);
    expect(config.ethereumBeaconApiUrl).toBe('https://local-beacon.example');
    expect(config.ethereumExecutionRpcUrl).toBe('https://local-execution.example');
    expect(config.saveBiddingRules).not.toHaveBeenCalled();
    expect(config.save).toHaveBeenCalledTimes(1);
  });

  it('applies an explicitly empty beacon api url from server state', async () => {
    vi.spyOn(ServerAdmin.prototype, 'downloadConfigState').mockResolvedValue({
      biddingRules: undefined,
      oldestFrameIdToSync: undefined,
      ethereumBeaconApiUrl: '',
      ethereumExecutionRpcUrl: undefined,
    });
    const config = createConfigStub({
      ethereumBeaconApiUrl: 'https://local-beacon.example',
    });
    const bot = new Bot(config as any, Promise.resolve({} as any), {} as any);

    await bot.loadServerConfig();

    expect(config.ethereumBeaconApiUrl).toBe('');
    expect(config.save).toHaveBeenCalledTimes(1);
  });
});

function createConfigStub(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    miningSetupStatus: MiningSetupStatus.Finished,
    serverDetails: {
      ipAddress: '127.0.0.1',
      sshUser: 'root',
      workDir: '~',
    },
    biddingRules: {
      seatGoal: {
        type: 'static',
        seats: 2,
      },
    },
    oldestFrameIdToSync: 12,
    ethereumBeaconApiUrl: 'https://default-beacon.example',
    ethereumExecutionRpcUrl: 'https://default-execution.example',
    saveBiddingRules: vi.fn().mockResolvedValue(undefined),
    save: vi.fn(),
    ...overrides,
  };
}
