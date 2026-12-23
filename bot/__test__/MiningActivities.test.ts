import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import {
  Accountset,
  BlockWatch,
  createArgonClient,
  createDeferred,
  createTypedEventEmitter,
  JsonExt,
  MiningFrames,
  RangeCohortBidder,
  TxResult,
  NetworkConfig,
  TxSubmitter,
  TxSigner,
  type MainchainClients,
  BiddingRulesSchema,
  MicronotPriceChangeType,
  type IBiddingRules,
  type IBotState,
  type IMiningCapitalNotice,
} from '@argonprotocol/apps-core';
import { getOfflineRegistry, Keyring } from '@argonprotocol/mainchain';
import { LRU } from 'tiny-lru';
import { execFileSync } from 'node:child_process';
import BiddingCalculatorData from '@argonprotocol/apps-core/src/BiddingCalculatorData.ts';
import Bot from '../src/Bot.ts';
import { AutoBidder } from '../src/AutoBidder.ts';
import { History } from '../src/History.ts';
import { atomicWrite } from '../src/JsonStore.ts';
import { Storage } from '../src/Storage.ts';
import { MiningActivities } from '../src/MiningActivities.ts';
import { BlockSync } from '../src/BlockSync.ts';
import { DockerStatus } from '../src/DockerStatus.ts';

const rules = BiddingRulesSchema.parse({
  argonCirculationGrowthPctMin: 0,
  argonCirculationGrowthPctMax: 0,
  argonotPriceChangeType: MicronotPriceChangeType.Exactly,
  argonotPriceChangePctMin: 0,
  argonotPriceChangePctMax: 0,
  minimumTenDayReturnPct: 50,
  initialMicrogonRequirement: 0n,
  initialMicronotRequirement: 0n,
});
const owned = (paid: bigint, maximum: bigint, index = 0) => ({
  address: `synthetic-miner-${index}`,
  subAccountIndex: index,
  microgonsPerSeat: paid,
  maxMicrogonsPerSeat: maximum,
  fundedMaxMicrogonsPerSeat: paid,
});
const facts = (winningBids: IBotState['winningBids']) => ({
  currentFrameId: 11,
  winningBids,
  isBiddingOpen: true,
  isBidInProgress: false,
  maximumBidMicrogonsPerSeat: 2_000_000n,
});

describe('server mining activities', () => {
  const stores: Storage[] = [];
  const directories: string[] = [];
  async function open(directory?: string) {
    const path = directory ?? (await mkdtemp(Path.join(tmpdir(), 'mining-activities-')));
    if (!directory) directories.push(path);
    const storage = new Storage(path);
    stores.push(storage);
    return { directory: path, storage, activities: new MiningActivities(storage) };
  }
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const store of stores.splice(0)) store.close();
    await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  });

  it('keeps the latest high target through restart and ignores an earlier increase settling on chain', async () => {
    const first = await open();
    await first.activities.initializeRules(rules);
    const increase: IBiddingRules = { ...rules, highBidOverride: { frameId: 11, microgonsPerSeat: 5_000_000n } };
    await first.activities.acceptRules({
      policyPending: false,
      rules: increase,
      frameId: 11,
      minimumBid: 0n,
      maximumBid: 5_000_000n,
      previousMaximum: 2_000_000n,
    });
    const decrease: IBiddingRules = { ...rules, highBidOverride: { frameId: 11, microgonsPerSeat: 3_000_000n } };
    const latest = await first.activities.acceptRules({
      policyPending: false,
      rules: decrease,
      frameId: 11,
      minimumBid: 0n,
      maximumBid: 3_000_000n,
      previousMaximum: 5_000_000n,
    });
    first.storage.close();
    const { activities } = await open(first.directory);
    expect((await activities.snapshot()).bid).toMatchObject({
      kind: 'decreasing-high-bid',
      from: 5_000_000n,
      target: 3_000_000n,
    });
    await activities.observeBids({ facts: facts([owned(1_000_000n, 5_000_000n)]), blockNumber: 100, finalized: true });
    expect((await activities.snapshot()).bid?.status).toBe('pending');
    await activities.observeBids({
      facts: facts([owned(1_000_000n, 3_000_000n)]),
      blockNumber: 101,
      finalized: true,
      currentFacts: facts([owned(1_000_000n, 5_000_000n)]),
    });
    expect((await activities.snapshot()).bid?.status).toBe('pending');
    await activities.observeBids({ facts: facts([owned(1_000_000n, 3_000_000n)]), blockNumber: 102, finalized: true });
    expect((await activities.snapshot()).bid).toMatchObject({
      revision: latest.bid!.revision,
      status: 'complete',
      completedAtBlock: 102,
    });
    // Equal desired policy is an acknowledgment retry, not a new activity or another workflow.
    expect(
      (
        await activities.acceptRules({
          policyPending: false,
          rules: decrease,
          frameId: 11,
          minimumBid: 0n,
          maximumBid: 3_000_000n,
        })
      ).revision,
    ).toBe((await activities.snapshot()).revision);
  });

  it('completes a custom low floor through ordinary observations while retaining its original amount', async () => {
    const { activities } = await open();
    const custom = { ...rules, lowBidOverride: { frameId: 11, microgonsPerSeat: 1_250_000n } };
    await activities.acceptRules({
      policyPending: false,
      rules: custom,
      frameId: 11,
      minimumBid: 1_250_000n,
      maximumBid: 2_000_000n,
      previousMinimum: 1_000_000n,
    });
    await activities.observeBids({
      facts: facts([owned(1_250_000n, 2_000_000n), owned(1_100_000n, 2_000_000n, 1)]),
      blockNumber: 100,
      finalized: true,
    });
    expect((await activities.snapshot()).bid).toMatchObject({
      status: 'pending',
      from: 1_000_000n,
      target: 1_250_000n,
    });
    await activities.observeBids({ facts: facts([]), blockNumber: 101, finalized: true });
    expect((await activities.snapshot()).bid?.status).toBe('pending');
    // The funded maxima stay lower; willingness, not funded exposure, is the high-bid target.
    await activities.observeBids({
      facts: facts([owned(1_250_000n, 2_000_000n), owned(1_300_000n, 2_000_000n, 1)]),
      blockNumber: 102,
      finalized: true,
    });
    expect((await activities.snapshot()).bid?.status).toBe('complete');
  });

  it('creates Submitting Bids from automatic work and resolves it without any frontend command', async () => {
    const first = await open();
    await first.activities.observeBids({
      facts: { ...facts([]), isBidInProgress: true },
      blockNumber: 90,
      finalized: false,
    });
    expect((await first.activities.snapshot()).bid).toMatchObject({
      kind: 'submitting-bids',
      origin: 'bot',
      status: 'pending',
    });
    first.storage.close();
    const { activities } = await open(first.directory);
    await activities.observeBids({ facts: facts([owned(1_000_000n, 2_000_000n)]), blockNumber: 95, finalized: true });
    expect((await activities.snapshot()).bid?.status).toBe('complete');
    await activities.observeBids({ facts: { ...facts([]), isBidInProgress: true }, blockNumber: 96, finalized: false });
    await activities.observeBids({ facts: { ...facts([]), isBiddingOpen: false }, blockNumber: 99, finalized: true });
    expect((await activities.snapshot()).bid).toMatchObject({
      status: 'invalidated',
      reason: 'The auction closed before this change was applied.',
    });
  });

  it.each([null, { minimum: 1_000_000n, maximum: 2_000_000n }])(
    'ends automatic feedback without winners as soon as inclusion work ends (%s)',
    async submittedBidRange => {
      const { activities } = await open();
      const current = { ...facts([]), submittedBidRange, isBidInProgress: true };
      await activities.observeBids({ facts: current, blockNumber: 90, finalized: false });
      await activities.observeBids({ facts: current, blockNumber: 91, finalized: false });
      expect((await activities.snapshot()).bid?.status).toBe('pending');
      await activities.observeBids({
        facts: { ...current, isBidInProgress: false },
        blockNumber: 92,
        finalized: false,
      });
      expect((await activities.snapshot()).bid).toMatchObject({ status: 'complete', completedAtBlock: 92 });
    },
  );

  it('restores capital progress, verifies every leg, and fences older notices and replaced attempts', async () => {
    const first = await open();
    const notice: IMiningCapitalNotice = {
      allocationId: 'synthetic-allocation-a',
      legCount: 2,
      transfers: [
        {
          legIndex: 0,
          hash: '0x' + '01'.repeat(32),
          submittedAtBlockNumber: 100,
          mortalityPeriod: 64,
          sourceAddress: 'synthetic-source',
          destinationAddress: 'synthetic-mining',
          microgons: 1_000_000n,
          micronots: 0n,
        },
      ],
    };
    const accepted = await first.activities.notifyCapital(notice, 0);
    await first.activities.observeCapital({
      allocationId: notice.allocationId,
      hash: notice.transfers[0].hash,
      legIndex: 0,
      checkedThroughBlock: 101,
      applied: true,
    });
    expect((await first.activities.snapshot()).capital?.status).toBe('pending');
    first.storage.close();
    const { activities } = await open(first.directory);
    const second = {
      ...notice,
      transfers: [
        { ...notice.transfers[0], legIndex: 1, hash: '0x' + '02'.repeat(32), microgons: 0n, micronots: 1_000_000n },
      ],
    };
    const updated = await activities.notifyCapital(second, accepted.activities.capital!.revision);
    expect(updated.accepted).toBe(true);
    await activities.observeCapital({
      allocationId: notice.allocationId,
      hash: second.transfers[0].hash,
      legIndex: 1,
      checkedThroughBlock: 103,
      error: 'Transfer rejected on chain',
    });
    const retry = { ...second, transfers: [{ ...second.transfers[0], hash: '0x' + '03'.repeat(32) }] };
    const retried = await activities.notifyCapital(retry, updated.activities.capital!.revision);
    await activities.observeCapital({
      allocationId: notice.allocationId,
      hash: second.transfers[0].hash,
      legIndex: 1,
      checkedThroughBlock: 104,
      applied: true,
    });
    expect((await activities.snapshot()).capital?.status).toBe('pending');
    await activities.observeCapital({
      allocationId: notice.allocationId,
      hash: retry.transfers[0].hash,
      legIndex: 1,
      checkedThroughBlock: 105,
      applied: true,
    });
    expect((await activities.snapshot()).capital).toMatchObject({ status: 'complete', completedLegs: [0, 1] });
    const completed = await activities.snapshot();
    const lateReplacement = { ...notice, transfers: [{ ...notice.transfers[0], hash: `0x${'44'.repeat(32)}` }] };
    expect((await activities.notifyCapital(lateReplacement, completed.capital!.revision)).accepted).toBe(true);
    expect((await activities.snapshot()).capital).toEqual(completed.capital);

    const next = await activities.notifyCapital(
      { ...notice, allocationId: 'synthetic-allocation-b' },
      retried.activities.capital!.revision,
    );
    expect(next.accepted).toBe(true);
    expect((await activities.notifyCapital(notice, accepted.activities.capital!.revision)).accepted).toBe(false);
    expect((await activities.snapshot()).capital?.allocationId).toBe('synthetic-allocation-b');
  });

  it('does not acknowledge a change whose activity could not be persisted', async () => {
    const { storage, activities } = await open();
    await activities.initializeRules(rules);
    const published: number[] = [];
    storage.events.on('data:updated', () => published.push(storage.getMiningActivities().revision));
    storage.sql.exec('PRAGMA query_only = ON');
    await expect(
      activities.acceptRules({
        rules: { ...rules, highBidOverride: { frameId: 11, microgonsPerSeat: 3_000_000n } },
        frameId: 11,
        minimumBid: 0n,
        maximumBid: 3_000_000n,
        policyPending: false,
      }),
    ).rejects.toThrow(/readonly|read-only/);
    expect((await activities.snapshot()).bid).toBeUndefined();
    const notice: IMiningCapitalNotice = {
      allocationId: 'synthetic-unpersisted',
      legCount: 1,
      transfers: [
        {
          legIndex: 0,
          hash: `0x${'12'.repeat(32)}`,
          submittedAtBlockNumber: 100,
          mortalityPeriod: 64,
          sourceAddress: 'synthetic-source',
          destinationAddress: 'synthetic-destination',
          microgons: 100n,
          micronots: 0n,
        },
      ],
    };
    await expect(activities.notifyCapital(notice, 0)).rejects.toThrow(/readonly|read-only/);
    expect((await activities.snapshot()).capital).toBeUndefined();
    expect(published).toEqual([]);
    storage.sql.exec('PRAGMA query_only = OFF');
    await activities.notifyCapital(notice, 0);
    expect((await activities.snapshot()).capital?.status).toBe('pending');
    expect(published).toHaveLength(1);
    await activities.notifyCapital(notice, (await activities.snapshot()).capital!.revision);
    expect(published).toHaveLength(1);
  });

  // This exercises the Linux server installer's native symlink behavior.
  it.runIf(process.platform === 'linux')(
    'keeps existing desktop uploads compatible with the writable atomic server rules path',
    async () => {
      const { directory } = await open();
      const originalPath = Path.join(directory, 'biddingRules.json');
      const writablePath = Path.join(directory, 'bidding/biddingRules.json');
      const keyPath = Path.join(directory, 'walletMiningBot.json');
      await writeFile(originalPath, JsonExt.stringify(rules));
      await writeFile(keyPath, 'synthetic-key-file');
      const migrate = () => execFileSync('bash', ['server/scripts/prepare_bidding_rules.sh', directory]);
      migrate();
      const next = { ...rules, highBidOverride: { frameId: 11, microgonsPerSeat: 5_000_000n } };
      expect(await atomicWrite(writablePath, JsonExt.stringify(next))).toBe(true);
      expect(JsonExt.parse(await readFile(originalPath, 'utf8'))).toEqual(next);
      // The existing SSH uploader uses cat > path, which follows this symlink.
      execFileSync('sh', ['-c', 'cat > "$1"', 'upload', originalPath], { input: JsonExt.stringify(rules) });
      expect(JsonExt.parse(await readFile(writablePath, 'utf8'))).toEqual(rules);
      migrate();
      expect(await readFile(keyPath, 'utf8')).toBe('synthetic-key-file');
    },
  );

  it('acknowledges the requested goal during a deferred cohort reload and completes through the unchanged retry and chain observer', async () => {
    vi.useFakeTimers();
    NetworkConfig.setNetwork('dev-docker');
    const { directory, storage, activities } = await open();
    const registry = getOfflineRegistry();
    const key = new Keyring({ type: 'sr25519' }).addFromUri('//Alice');
    const address = Accountset.createMiningSubaccount(key.address, 0);
    let chainMaximum = 2_000_000n;
    let failAuctionRead = false;
    const balance = registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free: 100_000_000n } });
    const client = createArgonClient({
      registry,
      consts: {
        balances: { existentialDeposit: 10_000n },
        miningSlot: { bidIncrements: 10_000n, sharedBidBudgetVersion: 1 },
      },
      query: {
        system: {
          account: Object.assign(async () => balance, {
            multi: async (addresses: string[]) => addresses.map(() => balance),
          }),
        },
        ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 1_000_000n }) },
        miningSlot: {
          auctionRulesStartAt: async () => registry.createType('u64', 1),
          auctionAdmissionClosed: async () => false,
          nextCohortSize: async () => registry.createType('u32', 1),
          argonotsPerMiningSeat: async () => registry.createType('u128', 10_000n),
          pendingBids: { multi: async () => [] },
          nextFrameId: async () => registry.createType('u64', 12),
          isNextSlotBiddingOpen: async () => {
            if (failAuctionRead) {
              failAuctionRead = false;
              throw new Error('temporary auction read failure');
            }
            return true;
          },
          bidsForNextSlotCohort: async () =>
            registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
              {
                accountId: address,
                externalFundingAccount: key.address,
                bid: 1_000_000n,
                argonots: 10_000n,
              },
            ]),
          standingBids: {
            multi: async () => [
              registry.createType('Option<PalletMiningSlotStandingBid>', { max: chainMaximum, submittedAt: 90 }),
            ],
          },
        },
      },
      at: async () => client,
    } as unknown as Parameters<typeof createArgonClient>[0]);
    const clients = {
      events: createTypedEventEmitter(),
      prunedClientOrArchivePromise: Promise.resolve(client),
    } as MainchainClients;
    const watch = new BlockWatch(clients);
    watch.subscriptionClient = client;
    vi.spyOn(watch, 'start').mockResolvedValue();
    const header = {
      isFinalized: true,
      blockNumber: 100,
      blockHash: `0x${'01'.repeat(32)}`,
      parentHash: `0x${'00'.repeat(32)}`,
      tick: 100,
      frameId: 11,
      blockTime: 100_000,
      author: '',
    };
    watch.latestHeaders = [header];
    const frames = new MiningFrames(clients, watch);
    Object.defineProperty(frames, 'currentFrameId', { value: 11 });
    const loadFrames = vi.spyOn(frames, 'load').mockResolvedValue();
    vi.spyOn(frames, 'onFrameId').mockImplementation(callback => {
      queueMicrotask(() => void callback(11));
      return { unsubscribe: () => undefined };
    });
    const loadPricing = vi.spyOn(BiddingCalculatorData.prototype, 'load').mockImplementation(async function (
      this: BiddingCalculatorData,
    ) {
      this.microgonsToMineThisSeat = 3_000_000n;
      this.currentMicronotsForBid = 10_000n;
      this.nextCohortSize = 1;
      this.microgonExchangeRateTo = { USD: 1_000_000n, ARGNOT: 1_000_000n };
    });
    const accounts = [{ index: 0, address, isRebid: true }];
    const accountset = {
      subAccountsByAddress: { [address]: accounts[0] },
      client,
      fundingAccountId: key.address,
      isProxy: false,
      pendingMiningBids: async () => [],
      miningSeatsAndBids: async () => [],
      getAvailableMinerAccounts: async () => accounts,
    } as unknown as Accountset;
    const history = new History(storage, 11);
    const coordinator = new AutoBidder(accountset, clients, history, rules, frames, activities);
    const bidder = new RangeCohortBidder(accountset, frames, 12, accounts, {
      minBid: 0n,
      maxBid: 2_000_000n,
      maxSeats: 1,
    });
    bidder.isBiddingOpen = true;
    bidder.currentBids.bids = [
      {
        address,
        bidMicrogons: 1_000_000n,
        micronotsStaked: 10_000n,
        bidAtTick: 90,
        maxMicrogons: chainMaximum,
        fundedMaxMicrogons: 1_000_000n,
      },
    ];
    Object.assign(coordinator, {
      cohortBiddersByActivationFrameId: new Map([[12, bidder]]),
      nextCohortActivationFrameId: 12,
      unsubscribe: () => undefined,
      localRpcUrl: 'http://synthetic-keystore',
      hasRegisteredKeys: true,
    });
    const file = Path.join(directory, 'biddingRules.json');
    await writeFile(file, JsonExt.stringify(rules));
    await activities.initializeRules(rules);
    // Skip process/service construction; exercise the real command, coordinator, bidder and durable observer.
    const bot = Object.create(Bot.prototype) as Bot;
    Object.assign(bot, { options: { biddingRulesPath: file }, biddingRulesUpdates: Promise.resolve() });
    Object.assign(bot, {
      isReady: true,
      autobidder: coordinator,
      accountset,
      miningFrames: frames,
      blockWatch: watch,
      storage,
      miningActivities: activities,
      biddingRules: rules,
      biddingRulesJson: JsonExt.stringify(rules),
      localClient: client,
    });
    bidder.submittedBidRange = { minimum: 1_000_000n, maximum: 2_000_000n };
    // @ts-expect-error inspect the actual domain observation at the independently refreshed frame boundary
    expect(bot.miningActivityFacts().submittedBidRange).toEqual(bidder.submittedBidRange);
    bidder.cohortStartingFrameId = 13;
    // @ts-expect-error a new bidder must not publish its range under the still-previous live frame
    expect(bot.miningActivityFacts().submittedBidRange).toBeUndefined();
    bidder.cohortStartingFrameId = 12;
    bidder.submittedBidRange = undefined;

    // Publish an actual in-flight attempt through the bot's live state, including the frame fence.
    Object.assign(bot, {
      history,
      blockSync: new BlockSync(accountset, storage, clients, frames, watch),
      ethereumGatewayProverService: { state: () => ({}) },
    });
    vi.spyOn(DockerStatus, 'getArgonBlockNumbers').mockResolvedValue({ localNode: 100, mainNode: 100 });
    vi.spyOn(DockerStatus, 'getBitcoinBlockNumbers').mockResolvedValue({
      localNode: 100,
      mainNode: 100,
      localNodeBlockTime: 0,
    });
    const pending = new TxResult({
      signedHash: `0x${'02'.repeat(32)}`,
      method: {},
      submittedTime: new Date(0),
      submittedAtBlockNumber: 100,
      accountAddress: address,
      nonce: 0,
    });
    // @ts-expect-error the actual receipt observer owns the attempt; only its external transport is supplied
    const tracking = bidder.trackReceipt(pending, 108, {
      txResult: pending,
      deathBlock: 108,
      tip: 0n,
      microgonsPerSeat: 1_000_000n,
      maxMicrogonsPerSeat: 4_000_000n,
      subaccounts: [address],
    });
    expect(JsonExt.parse<IBotState>(JsonExt.stringify(await bot.state())).pendingBidRange).toEqual({
      minimum: 1_000_000n,
      maximum: 4_000_000n,
    });
    bidder.cohortStartingFrameId = 13;
    expect((await bot.state()).pendingBidRange).toBeUndefined();
    bidder.cohortStartingFrameId = 12;
    pending.submissionError = new Error('Synthetic submission failed');
    await tracking;
    expect((await bot.state()).pendingBidRange).toBeUndefined();

    // Planning includes fee/data reads but has not submitted work; it must not manufacture Submitting Bids.
    Object.assign(bidder, { pendingRequest: new Promise<void>(() => undefined) });
    expect(bidder.isBidInProgress).toBe(true);
    await bot.reconcileMiningActivities();
    expect((await activities.snapshot()).bid).toBeUndefined();
    Object.assign(bidder, { pendingRequest: undefined });
    failAuctionRead = true;
    const nextRules = { ...rules, highBidOverride: { frameId: 11, microgonsPerSeat: 5_123_000n } };
    const response = await bot.saveMiningBiddingRules({ frameId: 11, expectedRevision: 0, biddingRules: nextRules });
    expect(response.accepted).toBe(true);
    expect(response.activities.bid).toMatchObject({
      kind: 'increasing-high-bid',
      target: 5_123_000n,
      policyPending: true,
      status: 'pending',
    });
    expect(bidder.options.maxBid).toBe(2_000_000n);
    await bot.reconcileMiningActivities();
    expect((await activities.snapshot()).bid?.status).toBe('pending');
    await vi.advanceTimersByTimeAsync(1_000);
    await (coordinator as unknown as { lifecycleQueue: Promise<void> }).lifecycleQueue;
    expect(coordinator.appliedBiddingRules).toEqual(nextRules);
    expect(bidder.options.maxBid).toBe(5_120_000n);
    await bot.reconcileMiningActivities();
    expect((await activities.snapshot()).bid).toMatchObject({
      target: 5_120_000n,
      policyPending: false,
      status: 'pending',
    });
    chainMaximum = 5_120_000n;
    bidder.currentBids.bids[0].maxMicrogons = chainMaximum;
    watch.latestHeaders = [{ ...header, blockNumber: 101, blockHash: `0x${'02'.repeat(32)}` }];
    await bot.reconcileMiningActivities();
    expect((await activities.snapshot()).bid).toMatchObject({ status: 'complete', completedAtBlock: 101 });
    for (const precedingOutcome of ['applied', 'failed']) {
      // A legacy upload can arrive while an API command is waiting for another policy reload.
      const enteredPricing = createDeferred<void>();
      const finishPricing = createDeferred<void>();
      loadPricing.mockImplementationOnce(async function (this: BiddingCalculatorData) {
        enteredPricing.resolve();
        await finishPricing.promise;
        if (precedingOutcome === 'failed') throw new Error('synthetic pricing read failure');
        this.microgonsToMineThisSeat = 3_000_000n;
        this.currentMicronotsForBid = 10_000n;
        this.nextCohortSize = 1;
        this.microgonExchangeRateTo = { USD: 1_000_000n, ARGNOT: 1_000_000n };
      });
      await writeFile(
        file,
        JsonExt.stringify({ ...rules, highBidOverride: { frameId: 11, microgonsPerSeat: 4_000_000n } }),
      );
      // @ts-expect-error invoke the same production entry point as watchFile
      const reloading = bot.reloadBiddingRules().catch((error: Error) => {
        expect(precedingOutcome).toBe('failed');
        expect(error.message).toBe('synthetic pricing read failure');
      });
      await enteredPricing.promise;
      const apiRules = { ...rules, highBidOverride: { frameId: 11, microgonsPerSeat: 6_000_000n } };
      const saving = bot.saveMiningBiddingRules({
        frameId: 11,
        expectedRevision: (await activities.snapshot()).biddingRulesRevision,
        biddingRules: apiRules,
      });
      await vi.waitFor(async () => expect(JsonExt.parse(await readFile(file, 'utf8'))).toEqual(apiRules));
      const uploadedRules = { ...rules, highBidOverride: { frameId: 11, microgonsPerSeat: 3_000_000n } };
      await writeFile(file, JsonExt.stringify(uploadedRules));
      finishPricing.resolve();
      await reloading;
      const conflict = await saving;
      expect(conflict.accepted).toBe(false);
      expect(conflict.activities.biddingRules).toEqual(uploadedRules);
      expect((await activities.snapshot()).bid?.target).toBe(3_000_000n);
      expect(coordinator.appliedBiddingRules).toEqual(uploadedRules);
      expect(JsonExt.parse(await readFile(file, 'utf8'))).toEqual(uploadedRules);
    }
    // Saving the still-active policy after another save failed clears the shared error without creating a new policy revision.
    const canonical = await activities.snapshot();
    await activities.failBidSave(11, 'synthetic rejected edit');
    const restoredPolicy = await bot.saveMiningBiddingRules({
      frameId: 11,
      expectedRevision: canonical.biddingRulesRevision,
      biddingRules: canonical.biddingRules!,
    });
    expect(restoredPolicy.accepted).toBe(true);
    expect(restoredPolicy.activities.biddingRulesRevision).toBe(canonical.biddingRulesRevision);
    expect(restoredPolicy.activities.bid).toMatchObject({ status: 'pending', kind: 'updating-settings' });
    expect(restoredPolicy.activities.bid?.error).toBeUndefined();

    // Automatic bidding can move the paid price above a previously configured custom floor.
    const oldFloorRules = {
      ...canonical.biddingRules!,
      lowBidOverride: { frameId: 11, microgonsPerSeat: 750_000n },
    };
    await bot.saveMiningBiddingRules({
      frameId: 11,
      expectedRevision: restoredPolicy.activities.biddingRulesRevision,
      biddingRules: oldFloorRules,
    });
    bidder.currentBids.bids[0].bidMicrogons = 1_500_000n;
    const pennies = await bot.saveMiningBiddingRules({
      frameId: 11,
      expectedRevision: (await activities.snapshot()).biddingRulesRevision,
      biddingRules: { ...oldFloorRules, lowBidOverride: { frameId: 11, microgonsPerSeat: 1_520_000n } },
    });
    expect(pennies.activities.bid).toMatchObject({
      kind: 'increasing-low-bid',
      from: 1_500_000n,
      target: 1_520_000n,
    });
    expect(pennies.activities.bid!.target! - pennies.activities.bid!.from!).toBe(20_000n);
    const pendingEdit = await bot.saveMiningBiddingRules({
      frameId: 11,
      expectedRevision: pennies.activities.biddingRulesRevision,
      biddingRules: { ...oldFloorRules, lowBidOverride: { frameId: 11, microgonsPerSeat: 1_540_000n } },
    });
    expect(pendingEdit.activities.bid).toMatchObject({ from: 1_520_000n, target: 1_540_000n });
    bidder.currentBids.bids[0].bidMicrogons = 1_530_000n;
    const repeatedEdit = await bot.saveMiningBiddingRules({
      frameId: 11,
      expectedRevision: pendingEdit.activities.biddingRulesRevision,
      biddingRules: pendingEdit.activities.biddingRules!,
    });
    expect(repeatedEdit.activities.bid).toMatchObject({
      revision: pendingEdit.activities.bid!.revision,
      kind: pendingEdit.activities.bid!.kind,
      target: pendingEdit.activities.bid!.target,
      minimumBid: pendingEdit.activities.bid!.minimumBid,
    });
    expect(repeatedEdit.activities.biddingRulesRevision).toBe(pendingEdit.activities.biddingRulesRevision);
    await bot.reconcileMiningActivities();

    // A newly created bidder can submit during start, before the policy reload returns to the API.
    (
      coordinator as unknown as { cohortBiddersByActivationFrameId: Map<number, RangeCohortBidder> }
    ).cohortBiddersByActivationFrameId.clear();
    const activatingRules = {
      ...pendingEdit.activities.biddingRules!,
      highBidOverride: { frameId: 11, microgonsPerSeat: 6_123_000n },
    };
    loadFrames.mockImplementationOnce(async () => {
      expect((await activities.snapshot()).bid).toMatchObject({
        origin: 'user',
        kind: 'increasing-high-bid',
        target: 6_123_000n,
        status: 'pending',
      });
    });
    const signedTx = registry.createType('Extrinsic');
    const receipt = new TxResult({
      signedHash: signedTx.hash.toHex(),
      method: {},
      accountAddress: key.address,
      nonce: 0,
      submittedTime: new Date(0),
      submittedAtBlockNumber: 101,
    });
    const submitter = new TxSubmitter(client, signedTx as never, new TxSigner(key));
    vi.spyOn(submitter, 'feeEstimate').mockResolvedValue(0n);
    vi.spyOn(submitter, 'signMortal').mockResolvedValue({
      signedTx: submitter.tx,
      birthBlock: 100,
      deathBlock: 109,
      tip: 0n,
    });
    vi.spyOn(submitter, 'submitSigned').mockResolvedValue(receipt);
    Object.assign(accountset, { createMiningBidMaxTx: async () => submitter });
    const activated = await bot.saveMiningBiddingRules({
      frameId: 11,
      expectedRevision: (await activities.snapshot()).biddingRulesRevision,
      biddingRules: activatingRules,
    });
    expect(activated.accepted).toBe(true);
    // @ts-expect-error await the real first command launched by the newly created bidder
    await coordinator.currentBidder!.pendingRequest;
    expect((await activities.snapshot()).bid).toMatchObject({
      origin: 'user',
      kind: 'increasing-high-bid',
      target: 6_120_000n,
      policyPending: false,
      transactions: [{ hash: signedTx.hash.toHex(), submissionStatus: 'submitted', submittedAtBlock: 101 }],
    });
    receipt.submissionError = new Error('Synthetic transport closed');
    await coordinator.stop();
    storage.close();
    const restoredActivities = await open(directory);
    expect((await restoredActivities.activities.snapshot()).bid).toMatchObject({
      kind: 'increasing-high-bid',
      target: 6_120_000n,
      transactions: [{ hash: signedTx.hash.toHex(), submissionStatus: 'submitted', submittedAtBlock: 101 }],
    });
  });

  it('restores bid receipts after broadcast, resets confirmations on a reorg, and retains finality across another restart', async () => {
    const first = await open();
    const registry = getOfflineRegistry();
    const tx = registry.createType('Extrinsic', {
      method: registry.createType('Call', { callIndex: Uint8Array.of(0, 0), args: ['0x0102'] }),
    });
    const blocks = new Map(
      Array.from({ length: 10 }, (_, i) => {
        const number = 100 + i;
        return [
          number,
          registry.createType('SignedBlock', {
            block: { header: { number }, extrinsics: number === 101 ? [tx] : [] },
          }),
        ];
      }),
    );
    const requests: string[] = [];
    let failReads = false;
    let heldRead: ReturnType<typeof createDeferred<void>> | undefined;
    const readEntered = createDeferred<void>();
    let receiptEvents = registry.createType('Vec<EventRecord>', []);
    const local = createArgonClient({
      registry,
      rpc: {
        chain: {
          getBlockHash: async (number: number) => {
            if (failReads) throw new Error('Synthetic node unavailable');
            const hold = heldRead;
            if (hold) {
              readEntered.resolve();
              await hold.promise;
            }
            requests.push('local.chain_getBlockHash');
            return blocks.get(number)!.block.header.hash;
          },
          getBlock: async (hash: string) => {
            requests.push('local.chain_getBlock');
            return [...blocks.values()].find(block => block.block.header.hash.toHex() === hash)!;
          },
        },
      },
      query: {
        system: {
          events: async () => {
            requests.push('local.system.events');
            return receiptEvents;
          },
        },
      },
      at: async () => local,
    } as unknown as Parameters<typeof createArgonClient>[0]);
    const watch = {
      bestBlockHeader: BlockWatch.readHeader(blocks.get(102)!.block.header),
      finalizedBlockHeader: BlockWatch.readHeader(blocks.get(100)!.block.header, true),
    };
    const restoreBot = (activities: MiningActivities) => {
      const bot = Object.create(Bot.prototype) as Bot;
      Object.assign(bot, {
        miningActivities: activities,
        blockWatch: watch,
        localClient: local,
        activityBlocks: new LRU(128),
      });
      return bot;
    };
    await first.activities.prepareBidTransaction({
      frameId: 11,
      minimumBid: 0n,
      maximumBid: 2_000_000n,
      transaction: {
        hash: tx.hash.toHex(),
        kind: 'maximum',
        preparedAtBlock: 100,
        expiresAtBlock: 108,
        observedAtBlock: 100,
        checkedThroughBlock: 99,
        confirmations: 0,
        status: 'pending',
        submissionStatus: 'preparing',
      },
    });
    // The process stopped after broadcast and before saving the node's acknowledgment.
    first.storage.close();
    const restored = await open(first.directory);
    const bot = restoreBot(restored.activities);
    // @ts-expect-error exercise the real current receipt reconciliation with only node I/O replaced
    await bot.reconcileBidTransactions();
    expect((await restored.activities.snapshot()).bid?.transactions?.[0]).toMatchObject({
      status: 'in-block',
      inclusion: { blockNumber: 101 },
      confirmations: 2,
      checkedThroughBlock: 100,
    });
    await restored.activities.observeBidBroadcast({
      hash: tx.hash.toHex(),
      status: 'submitted',
      submittedAtBlock: 101,
    });
    expect((await restored.activities.snapshot()).bid?.transactions?.[0]).toMatchObject({
      status: 'in-block',
      preparedAtBlock: 100,
      submittedAtBlock: 101,
    });
    failReads = true;
    // @ts-expect-error a transient node failure preserves the last verified inclusion
    await bot.reconcileBidTransactions();
    expect((await restored.activities.snapshot()).bid?.transactions?.[0]).toMatchObject({
      status: 'in-block',
      inclusion: { blockNumber: 101 },
      confirmations: 2,
      verificationFailures: 1,
    });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // @ts-expect-error failures at the same chain snapshot have a bounded retry budget
      await bot.reconcileBidTransactions();
    }
    expect((await restored.activities.snapshot()).bid?.transactions?.[0]?.verificationFailures).toBe(5);
    failReads = false;
    watch.bestBlockHeader = BlockWatch.readHeader(blocks.get(103)!.block.header);
    // @ts-expect-error the ordinary retry clears only the verification failure, not a valid receipt
    await bot.reconcileBidTransactions();
    const retriedTransaction = (await restored.activities.snapshot()).bid?.transactions?.[0];
    expect(retriedTransaction?.status).toBe('in-block');
    expect(retriedTransaction?.error).toBeUndefined();
    expect(retriedTransaction?.verificationError).toBeUndefined();
    blocks.set(
      101,
      registry.createType('SignedBlock', {
        block: { header: { number: 101, parentHash: `0x${'01'.repeat(32)}` }, extrinsics: [] },
      }),
    );
    // @ts-expect-error a best-chain reorg invalidates inclusion but never advances a finalized absence cursor
    await bot.reconcileBidTransactions();
    expect((await restored.activities.snapshot()).bid?.transactions?.[0]).toMatchObject({
      status: 'pending',
      confirmations: 0,
      checkedThroughBlock: 100,
    });
    expect((await restored.activities.snapshot()).bid?.transactions?.[0]?.inclusion).toBeUndefined();
    blocks.set(
      103,
      registry.createType('SignedBlock', {
        block: { header: { number: 103, parentHash: `0x${'03'.repeat(32)}` }, extrinsics: [tx] },
      }),
    );
    watch.bestBlockHeader = BlockWatch.readHeader(blocks.get(104)!.block.header);
    // @ts-expect-error the same signed transaction can be included again on the canonical fork
    await bot.reconcileBidTransactions();
    expect((await restored.activities.snapshot()).bid?.transactions?.[0]).toMatchObject({
      status: 'in-block',
      inclusion: { blockNumber: 103 },
      confirmations: 2,
    });
    watch.finalizedBlockHeader = BlockWatch.readHeader(blocks.get(103)!.block.header, true);
    // @ts-expect-error finality must be observed, not inferred from a confirmation threshold
    await bot.reconcileBidTransactions();
    expect((await restored.activities.snapshot()).bid?.transactions?.[0]).toMatchObject({
      status: 'finalized',
      inclusion: { blockNumber: 103 },
      confirmations: 2,
    });
    restored.storage.close();
    const again = await open(first.directory);
    const finalizedRequests = requests.length;
    // @ts-expect-error a new bot instance retains terminal receipts without any chain reads
    await restoreBot(again.activities).reconcileBidTransactions();
    expect((await again.activities.snapshot()).bid?.transactions?.[0]?.status).toBe('finalized');
    expect(requests.length).toBe(finalizedRequests);

    // Replacing the user's goal also replaces its receipt identity; an older result cannot attach itself.
    const previous = (await again.activities.snapshot()).bid!;
    await again.activities.acceptRules({
      rules,
      frameId: 11,
      minimumBid: 0n,
      maximumBid: 3_000_000n,
      previousMaximum: 2_000_000n,
      policyPending: false,
    });
    await again.activities.observeBidTransaction(previous.revision, previous.transactions![0]);
    expect((await again.activities.snapshot()).bid).toMatchObject({ status: 'pending', target: 3_000_000n });
    expect((await again.activities.snapshot()).bid?.transactions).toBeUndefined();

    const rejected = registry.createType('Extrinsic', {
      method: registry.createType('Call', { callIndex: Uint8Array.of(0, 0), args: ['0x0304'] }),
    });
    blocks.set(105, registry.createType('SignedBlock', { block: { header: { number: 105 }, extrinsics: [rejected] } }));
    const utility = registry.metadata.pallets.find(pallet => pallet.name.eq('Utility'))!;
    const interrupted = registry.lookup
      .getSiType(utility.events.unwrap().type)
      .def.asVariant.variants.find(event => event.name.eq('BatchInterrupted'))!;
    const eventIndex = Uint8Array.of(utility.index.toNumber(), interrupted.index.toNumber());
    const Data = registry.findMetaEvent(eventIndex);
    const eventData = new Data(registry, [1, { Other: null }]);
    receiptEvents = registry.createType('Vec<EventRecord>', [
      {
        phase: { ApplyExtrinsic: 0 },
        topics: [],
        event: registry.createType('Event', Uint8Array.from([...eventIndex, ...eventData.toU8a()])),
      },
    ]);
    const retry = restoreBot(again.activities);
    await again.activities.prepareBidTransaction({
      frameId: 11,
      minimumBid: 0n,
      maximumBid: 3_000_000n,
      transaction: {
        hash: rejected.hash.toHex(),
        kind: 'maximum',
        status: 'pending',
        submissionStatus: 'preparing',
        preparedAtBlock: 104,
        checkedThroughBlock: 103,
        expiresAtBlock: 108,
        observedAtBlock: 104,
        confirmations: 0,
      },
    });
    heldRead = createDeferred<void>();
    // @ts-expect-error the verification snapshot predates the real durable acknowledgment
    const checking = retry.reconcileBidTransactions();
    await readEntered.promise;
    await again.activities.observeBidBroadcast({
      hash: rejected.hash.toHex(),
      status: 'submitted',
      submittedAtBlock: 105,
    });
    heldRead.resolve();
    heldRead = undefined;
    await checking;
    expect((await again.activities.snapshot()).bid!.transactions!.at(-1)).toMatchObject({
      status: 'pending',
      submissionStatus: 'submitted',
      preparedAtBlock: 104,
      submittedAtBlock: 105,
    });
    watch.bestBlockHeader = BlockWatch.readHeader(blocks.get(107)!.block.header);
    watch.finalizedBlockHeader = BlockWatch.readHeader(blocks.get(106)!.block.header, true);
    // @ts-expect-error a finalized partial batch is a failed attempt, never a successful transaction
    await retry.reconcileBidTransactions();
    const failed = (await again.activities.snapshot()).bid!.transactions!.at(-1)!;
    expect(failed).toMatchObject({ status: 'failed', inclusion: { blockNumber: 105 } });
    expect(failed.error).toBeTruthy();

    await again.activities.prepareBidTransaction({
      frameId: 11,
      minimumBid: 0n,
      maximumBid: 3_000_000n,
      transaction: {
        hash: `0x${'03'.repeat(32)}`,
        kind: 'maximum',
        status: 'pending',
        submissionStatus: 'unknown',
        preparedAtBlock: 106,
        checkedThroughBlock: 105,
        observedAtBlock: 106,
        expiresAtBlock: 108,
        confirmations: 0,
      },
    });
    failReads = true;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // @ts-expect-error verification failures cannot invent acknowledgment for an uncertain submission
      await retry.reconcileBidTransactions();
    }
    failReads = false;
    watch.bestBlockHeader = BlockWatch.readHeader(blocks.get(108)!.block.header);
    // @ts-expect-error an absence after node recovery is still unacknowledged
    await retry.reconcileBidTransactions();
    expect((await again.activities.snapshot()).bid!.transactions!.at(-1)).toMatchObject({
      status: 'pending',
      submissionStatus: 'unknown',
      verificationFailures: 0,
    });
    expect((await again.activities.snapshot()).bid!.transactions!.at(-1)?.submittedAtBlock).toBeUndefined();
    watch.bestBlockHeader = BlockWatch.readHeader(blocks.get(109)!.block.header);
    watch.finalizedBlockHeader = BlockWatch.readHeader(blocks.get(108)!.block.header, true);
    // @ts-expect-error only absence through the finalized mortality deadline can expire an uncertain broadcast
    await retry.reconcileBidTransactions();
    expect((await again.activities.snapshot()).bid!.transactions!.at(-1)).toMatchObject({
      status: 'failed',
      confirmations: 0,
      error: 'Transaction expired before block inclusion.',
    });
  });

  it('verifies both capital legs from finalized native receipts, shares block reads, and resumes its durable cursor', async () => {
    NetworkConfig.setNetwork('dev-docker');
    const { directory, storage, activities } = await open();
    const registry = getOfflineRegistry();
    const keys = new Keyring({ type: 'sr25519' });
    const source = keys.addFromUri('//Alice').address;
    const destination = keys.addFromUri('//Bob').address;
    const extrinsics = ['0x01', '0x02'].map(remark =>
      registry.createType('Extrinsic', {
        method: registry.createType('Call', { callIndex: Uint8Array.of(0, 0), args: [remark] }),
      }),
    );
    const blocks = [100, 101, 102].map(number =>
      registry.createType('SignedBlock', {
        block: { header: { number }, extrinsics: number === 101 ? extrinsics : [] },
      }),
    );
    const events = extrinsics.map((_, index) => {
      const pallet = registry.metadata.pallets.find(item => item.name.eq(index ? 'Ownership' : 'Balances'))!;
      const transfer = registry.lookup
        .getSiType(pallet.events.unwrap().type)
        .def.asVariant.variants.find(item => item.name.eq('Transfer'))!;
      const eventIndex = Uint8Array.of(pallet.index.toNumber(), transfer.index.toNumber());
      const Data = registry.findMetaEvent(eventIndex);
      const data = new Data(registry, [source, destination, index ? 200n : 100n]);
      return {
        phase: { ApplyExtrinsic: index },
        event: registry.createType('Event', Uint8Array.from([...eventIndex, ...data.toU8a()])),
        topics: [],
      };
    });
    const counters: Record<string, number> = {};
    const readStarted = createDeferred<void>();
    const finishRead = createDeferred<void>();
    let pauseRead = false;
    const count = (name: string) => {
      counters[name] = (counters[name] ?? 0) + 1;
    };
    const nativeArchive = {
      registry,
      runtimeVersion: registry.createType('RuntimeVersion', { specVersion: 162 }),
      on: () => undefined,
      disconnect: async () => undefined,
      rpc: {
        chain: {
          getBlockHash: async (number: number) => {
            if (pauseRead) {
              readStarted.resolve();
              await finishRead.promise;
            }
            count('archive.chain_getBlockHash');
            return blocks[number - 100].block.header.hash;
          },
          getHeader: async (hash: string) => {
            count('archive.chain_getHeader');
            return blocks.find(block => block.block.header.hash.toHex() === hash.toString())!.block.header;
          },
          getBlock: async (hash: string) => {
            count('archive.chain_getBlock');
            return blocks.find(block => block.block.header.hash.toHex() === hash.toString())!;
          },
        },
      },
      query: {
        system: {
          events: async () => {
            count('archive.system.events');
            return registry.createType('Vec<EventRecord>', events);
          },
        },
      },
      at: async () => {
        count('archive.at');
        return archive;
      },
    } as unknown as Parameters<typeof createArgonClient>[0];
    const archive = createArgonClient(nativeArchive);
    const clients = {
      events: createTypedEventEmitter(),
      archiveClientPromise: Promise.resolve(archive),
      prunedClientPromise: Promise.resolve(archive),
    } as MainchainClients;
    const watch = new BlockWatch(clients);
    watch.latestHeaders = [BlockWatch.readHeader(blocks[2].block.header, true)];
    Object.assign(watch, { activeSource: 'pruned' });
    const rpc = await import('@argonprotocol/apps-core/src/MainchainRpcProvider.ts');
    vi.spyOn(rpc, 'getMainchainClient').mockResolvedValue(nativeArchive);
    const restoreBot = (store: Storage, currentActivities: MiningActivities) => {
      const bot = new Bot({
        watchOnly: true,
        datadir: directory,
        fundingAccountId: source,
        vaultOperatorAddress: destination,
        localRpcUrl: 'ws://synthetic-local',
        archiveRpcUrl: 'ws://synthetic-archive',
      });
      Object.assign(bot, {
        isReady: true,
        autobidder: { stop: async () => undefined },
        miningFrames: { currentFrameId: 11 },
        blockWatch: watch,
        storage: store,
        miningActivities: currentActivities,
      });
      return bot;
    };
    let bot = restoreBot(storage, activities);
    await bot.reconcileMiningActivities();
    expect(counters).toEqual({});
    const notice: IMiningCapitalNotice = {
      allocationId: 'synthetic-native-transfer',
      legCount: 2,
      transfers: extrinsics.map((tx, legIndex) => ({
        legIndex,
        hash: tx.hash.toHex(),
        submittedAtBlockNumber: 100,
        mortalityPeriod: 64,
        sourceAddress: source,
        destinationAddress: destination,
        microgons: legIndex ? 0n : 100n,
        micronots: legIndex ? 200n : 0n,
      })),
    };
    await activities.notifyCapital(notice, 0);
    await bot.reconcileMiningActivities({ onlyBidReceipts: true });
    expect(counters).toEqual({});
    pauseRead = true;
    const reconciliation = bot.reconcileMiningActivities();
    await readStarted.promise;
    const stopping = bot.shutdown();
    try {
      await expect(bot.notifyMiningCapital({ notice, expectedRevision: 0 })).rejects.toThrow('shutting down');
      expect(storage.sql.isOpen).toBe(true);
    } finally {
      finishRead.resolve();
      await Promise.all([reconciliation, stopping]);
    }
    expect(storage.sql.isOpen).toBe(false);
    const restored = await open(directory);
    bot = restoreBot(restored.storage, restored.activities);
    expect((await restored.activities.snapshot()).capital).toMatchObject({
      status: 'complete',
      completedLegs: [0, 1],
      completedAtBlock: 101,
    });
    expect(counters['archive.chain_getBlock']).toBe(2);
    expect(counters['archive.system.events']).toBe(1);
    const completedCounters = { ...counters };
    await bot.reconcileMiningActivities();
    expect(counters).toEqual(completedCounters);
    expect((await restored.activities.snapshot()).capital?.status).toBe('complete');
    await bot.shutdown();
    console.log('Mining activity RPC profile (synthetic connections; baseline idle=0):', counters);
  });
});
