import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Accountset,
  BiddingRulesSchema,
  MicronotPriceChangeType,
  BlockWatch,
  BotActivityType,
  createTypedEventEmitter,
  createArgonClient,
  createDeferred,
  getRange,
  MainchainClients,
  Mining,
  MiningFrames,
  NetworkConfig,
  RangeCohortBidder,
  TxResult,
  TxSubmitter,
  JsonExt,
  type IHistoryFile,
  type IBotState,
  type IBlockHeaderInfo,
  type ArgonClient,
  TxSigner,
} from '@argonprotocol/apps-core';
import { getOfflineRegistry, Keyring, mnemonicGenerate } from '@argonprotocol/mainchain';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import { Storage } from '../src/Storage.ts';
import { AutoBidder } from '../src/AutoBidder.ts';
import { History } from '../src/History.ts';
import { MiningFrameHistory } from '../src/MiningFrameHistory.ts';
import BiddingCalculator from '@argonprotocol/apps-core/src/BiddingCalculator.ts';
import BiddingCalculatorData from '@argonprotocol/apps-core/src/BiddingCalculatorData.ts';
import * as Fs from 'node:fs';
import Bot from '../src/Bot.ts';
import { DockerStatus } from '../src/DockerStatus.ts';
import { runtimeClient } from '@argonprotocol/runtime-client';

const reconcileAuction = Object.getOwnPropertyDescriptor(AutoBidder.prototype, 'reloadActiveCohort')!.value as (
  this: AutoBidder,
  refreshOptions?: boolean,
) => Promise<void>;
const openAuctionClient = {
  query: { miningSlot: { isNextSlotBiddingOpen: async () => true, nextFrameId: async () => 12 } },
};
const onBiddingEnd = Object.getOwnPropertyDescriptor(AutoBidder.prototype, 'onBiddingEnd')!.value as (
  this: AutoBidder,
  cohortActivationFrameId: number,
  waitForFinalBids?: boolean,
) => Promise<void>;

describe('AutoBidder', () => {
  it.each([500_000n, undefined])(
    'restores bid bounds with high bid %s for their saved frame and expires them at rollover',
    async highBid => {
      const directory = await mkdtemp(Path.join(tmpdir(), 'high-bid-'));
      const file = Path.join(directory, 'biddingRules.json');
      const rules = BiddingRulesSchema.parse({
        argonCirculationGrowthPctMin: 0,
        argonCirculationGrowthPctMax: 0,
        argonotPriceChangeType: MicronotPriceChangeType.Exactly,
        argonotPriceChangePctMin: 0,
        argonotPriceChangePctMax: 0,
        minimumTenDayReturnPct: 50,
        initialMicrogonRequirement: 0n,
        initialMicronotRequirement: 0n,
        lowBidOverride: { frameId: 11, microgonsPerSeat: 250_000n },
        highBidOverride: highBid === undefined ? undefined : { frameId: 11, microgonsPerSeat: highBid },
      });
      try {
        await Fs.promises.writeFile(file, JsonExt.stringify(rules));
        // Restart from the server's saved policy. Chain frame data is the only pricing boundary mocked.
        for (const activationFrameId of [12, 12, 13]) {
          const bot = Object.create(Bot.prototype) as Bot;
          Object.assign(bot, { options: { biddingRulesPath: file } });
          const loadRules = Object.getOwnPropertyDescriptor(Bot.prototype, 'loadBiddingRules')!.value as (
            this: Bot,
          ) => typeof rules;
          const restored = loadRules.call(bot);
          const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
          vi.spyOn(data, 'load').mockImplementation(async () => {
            data.nextCohortSize = 10;
            data.microgonsToMineThisSeat = 225_000n;
          });
          const calculator = new BiddingCalculator(data, restored);
          const bidder = new AutoBidder(
            {} as Accountset,
            {} as MainchainClients,
            {} as History,
            null,
            {} as MiningFrames,
          );
          // @ts-expect-error Exercise the production policy without opening network subscriptions.
          const params = await bidder.createBidderParams(activationFrameId, calculator);
          expect(calculator.maximumBidAmount).toBe(50_000n);
          expect(params).toEqual({
            minBid: activationFrameId === 12 ? 250_000n : 0n,
            maxBid: activationFrameId === 12 ? (highBid ?? 250_000n) : 50_000n,
            maxSeats: 10,
          });
          expect(calculator.biddingRules.minimumTenDayReturnPct).toBe(50);
          if (activationFrameId === 12) expect(calculator.meetsMinimumTenDayReturn(params.maxBid)).toBe(false);
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each(['Max', 'MaxPercent'])(
    'uses protocol capacity even when restored %s rules disabled bidding',
    async seatGoalType => {
      // Bot.loadBiddingRules reads the JSON directly, so keep the retired fields in the actual policy input.
      const rules = {
        argonCirculationGrowthPctMin: 0,
        argonCirculationGrowthPctMax: 0,
        argonotPriceChangeType: MicronotPriceChangeType.Between,
        argonotPriceChangePctMin: 0,
        argonotPriceChangePctMax: 0,
        minimumTenDayReturnPct: 50,
        initialMicrogonRequirement: 0n,
        initialMicronotRequirement: 0n,
        seatGoalType,
        seatGoalCount: 0,
        seatGoalPercent: 0,
        seatGoalInterval: 'Frame',
      };
      const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
      // Frame data is the external chain boundary; pricing and policy use the real production code.
      vi.spyOn(data, 'load').mockImplementation(async () => {
        data.nextCohortSize = 10;
        data.microgonsToMineThisSeat = 225_000n;
      });
      const calculator = new BiddingCalculator(data, rules);
      const autoBidder = new AutoBidder(
        {} as Accountset,
        {} as MainchainClients,
        {} as History,
        null,
        {} as MiningFrames,
      );
      // @ts-expect-error Exercise the policy consumed by the real cohort bidder without starting network subscriptions.
      const params = await autoBidder.createBidderParams(12, calculator);
      expect(params).toEqual({ minBid: 0n, maxBid: 50_000n, maxSeats: 10 });
      rules.minimumTenDayReturnPct = 100;
      // @ts-expect-error The same production auction boundary recalculates the tighter return target.
      const tighterParams = await autoBidder.createBidderParams(12, calculator);
      expect(tighterParams).toEqual({ minBid: 0n, maxBid: 10_000n, maxSeats: 10 });
    },
  );
  it('admits free seats only when their projected return meets the target', async () => {
    const rules = BiddingRulesSchema.parse({
      argonCirculationGrowthPctMin: 0,
      argonCirculationGrowthPctMax: 0,
      argonotPriceChangeType: MicronotPriceChangeType.Between,
      argonotPriceChangePctMin: -100,
      argonotPriceChangePctMax: -100,
      minimumTenDayReturnPct: 50,
      initialMicrogonRequirement: 0n,
      initialMicronotRequirement: 0n,
    });
    const data = new BiddingCalculatorData({} as Mining, {} as MiningFrames);
    Object.assign(data, {
      microgonsToMineThisSeat: 1_000_000n,
      currentMicronotsForBid: 1_000_000n,
      nextCohortSize: 10,
      microgonExchangeRateTo: { USD: 1_000_000n, ARGNOT: 1_000_000n },
    });
    vi.spyOn(data, 'load').mockResolvedValue(undefined);
    const calculator = new BiddingCalculator(data, rules);
    const bidder = new AutoBidder({} as Accountset, {} as MainchainClients, {} as History, null, {} as MiningFrames);
    // @ts-expect-error Exercise the real auction-policy boundary with external frame data only stubbed.
    const infeasible = await bidder.createBidderParams(12, calculator);
    expect(calculator.calculateTenDayYield(0n)).toBe(-9.09);
    expect(infeasible).toEqual({ minBid: 0n, maxBid: 0n, maxSeats: 0 });
    data.microgonsToMineThisSeat = 1_650_000n;
    // @ts-expect-error The same boundary now has enough rewards for a valid free bid.
    const feasible = await bidder.createBidderParams(12, calculator);
    expect(calculator.calculateTenDayYield(0n)).toBe(50);
    expect(feasible).toEqual({ minBid: 0n, maxBid: 0n, maxSeats: 10 });
  });

  it('stops admitting bids from an older client and resumes after return settings are saved', async () => {
    const directory = await mkdtemp(Path.join(tmpdir(), 'return-rules-'));
    const file = Path.join(directory, 'biddingRules.json');
    const history = new History({} as Storage, 12);
    const autoBidder = new AutoBidder({} as Accountset, {} as MainchainClients, history, null, {} as MiningFrames);
    const active = { isBiddingOpen: true };
    Object.assign(autoBidder, { cohortBiddersByActivationFrameId: new Map([[12, active]]) });
    const bot = Object.create(Bot.prototype) as Bot;
    Object.assign(bot, {
      options: { biddingRulesPath: file },
      autobidder: autoBidder,
      biddingRulesJson: 'previous policy',
      errorMessage: null,
    });
    const reload = Object.getOwnPropertyDescriptor(Bot.prototype, 'reloadBiddingRules')!.value as (
      this: Bot,
    ) => Promise<void>;
    const rules = BiddingRulesSchema.parse({
      argonCirculationGrowthPctMin: 0,
      argonCirculationGrowthPctMax: 0,
      argonotPriceChangeType: MicronotPriceChangeType.Between,
      argonotPriceChangePctMin: 0,
      argonotPriceChangePctMax: 0,
      initialMicrogonRequirement: 0n,
      initialMicronotRequirement: 0n,
    });
    try {
      const { minimumTenDayReturnPct: _minimum, ...olderRules } = rules;
      await Fs.promises.writeFile(
        file,
        JsonExt.stringify({ ...olderRules, maximumBidFormulaType: 'Custom', maximumBidCustom: 1_000_000n }),
      );
      await reload.call(bot);
      expect(active.isBiddingOpen).toBe(false);
      expect(bot.errorMessage).toContain('Update Argon Desktop');
      await Fs.promises.writeFile(file, JsonExt.stringify(rules));
      await reload.call(bot);
      expect(bot.errorMessage).toBeNull();
      // Read the real coordinator's accepted calculator and evaluate its next auction policy.
      const calculator = Object.getOwnPropertyDescriptor(autoBidder, 'biddingCalculator')!.value as BiddingCalculator;
      expect(calculator.biddingRules.minimumTenDayReturnPct).toBe(50);
      vi.spyOn(calculator.data, 'load').mockImplementation(async () => {
        calculator.data.microgonsToMineThisSeat = 3_000_000n;
        calculator.data.nextCohortSize = 10;
      });
      // @ts-expect-error Exercise the real auction policy without starting network subscriptions.
      expect(await autoBidder.createBidderParams(12, calculator)).toEqual({
        minBid: 0n,
        maxBid: 1_900_000n,
        maxSeats: 10,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.for([
    { firstRangeFrame: undefined, message: 'Upgrade the connected node before bidding' },
    { firstRangeFrame: 13, message: 'Range bidding activates at frame 13' },
  ])(
    'rejects unsupported auctions before registering keys or subscribing ($firstRangeFrame)',
    async ({ firstRangeFrame, message }) => {
      NetworkConfig.setNetwork('dev-docker');
      const registry = getOfflineRegistry();
      const queryMulti = vi.fn();
      const client = createArgonClient({
        registry,
        queryMulti,
        consts: { miningSlot: { sharedBidBudgetVersion: 1 } },
        query: {
          miningSlot: {
            nextFrameId: async () => registry.createType('u64', 12),
            ...(firstRangeFrame === undefined
              ? {}
              : {
                  auctionRulesStartAt: async () => registry.createType('u64', firstRangeFrame),
                }),
          },
        },
      } as unknown as Parameters<typeof createArgonClient>[0]);
      const accountset = new Accountset({
        client,
        txSubmitter: new TxSigner(new Keyring({ type: 'sr25519' }).addFromUri('//Alice')),
        sessionMiniSecretOrMnemonic: mnemonicGenerate(),
      });
      const registerKeys = vi.spyOn(accountset, 'registerKeys').mockResolvedValue(undefined);
      const clients = {
        events: createTypedEventEmitter(),
        prunedClientOrArchivePromise: Promise.resolve(client),
      } as MainchainClients;
      const bidder = new AutoBidder(
        accountset,
        clients,
        new History({} as Storage, 12),
        {} as never,
        new MiningFrames(clients),
      );

      vi.useFakeTimers();
      await expect(bidder.start('http://synthetic-keystore')).rejects.toThrow(message);
      expect(bidder.currentBidder).toBeUndefined();
      expect(registerKeys).not.toHaveBeenCalled();
      expect(queryMulti).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.for([
    {
      scenario: 'handles delayed storage before broadcast',
      storageOutcome: 'delayed',
      resumeBidding: true,
      infeasiblePolicy: false,
    },
    {
      scenario: 'handles failed storage before broadcast',
      storageOutcome: 'failed',
      resumeBidding: true,
      infeasiblePolicy: false,
    },
    {
      scenario: 'publishes a recovered winner while bidding stays disabled',
      storageOutcome: 'delayed',
      resumeBidding: false,
      infeasiblePolicy: false,
    },
    {
      scenario: 'reveals recovered commitments and reduces exposure when the return target cannot be met',
      storageOutcome: 'delayed',
      resumeBidding: false,
      infeasiblePolicy: true,
    },
  ])('$scenario', async ({ storageOutcome, resumeBidding, infeasiblePolicy }) => {
    NetworkConfig.setNetwork('dev-docker');
    const directory = await mkdtemp(Path.join(tmpdir(), 'autobidder-prepared-'));
    let storage = new Storage(directory);
    let history = new History(storage, 10);
    const registry = getOfflineRegistry();
    const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
    const bidMeta = registry.lookup
      .getSiType(pallet.calls.unwrap().type)
      .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
    const funding = new Keyring({ type: 'sr25519' }).addFromUri('//Alice');
    const address = Accountset.createMiningSubaccount(funding.address, 0);
    const nextAddress = Accountset.createMiningSubaccount(funding.address, 1);
    let settled = false;
    let evicted = false;
    let standingMaximum = 1_000_000n;
    let biddingOpen = true;
    let pendingBlock: number | undefined;
    let maxHash = '';
    const account = registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free: 100_000_000n } });
    const client = createArgonClient({
      registry,
      genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
      consts: {
        balances: { existentialDeposit: 10_000n },
        miningSlot: { bidRevealBlocks: 5, bidIncrements: 10_000n, sharedBidBudgetVersion: 1 },
      },
      tx: { miningSlot: { bid: { meta: bidMeta } } },
      queryMulti: async () => () => undefined,
      query: {
        system: {
          account: Object.assign(async () => account, {
            multi: async (addresses: string[]) => addresses.map(() => account),
          }),
        },
        ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 1_000_000n }) },
        miningSlot: {
          nextFrameId: async () => registry.createType('u64', 10),
          auctionRulesStartAt: async () => registry.createType('u64', 1),
          nextCohortSize: async () => registry.createType('u32', 10),
          argonotsPerMiningSeat: async () => registry.createType('u128', 10_000n),
          isNextSlotBiddingOpen: async () => biddingOpen,
          auctionAdmissionClosed: async () => false,
          bidsForNextSlotCohort: async () => {
            const bids = [];
            if (settled && !evicted) {
              bids.push({
                accountId: address,
                externalFundingAccount: funding.address,
                bid: 10_000n,
                argonots: 10_000n,
              });
            }
            return registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', bids);
          },
          standingBids: {
            multi: async () => {
              if (!settled || evicted) return [];
              return [
                registry.createType('Option<PalletMiningSlotStandingBid>', { max: standingMaximum, submittedAt: 100 }),
              ];
            },
          },
          pendingBids: {
            multi: async (addresses: string[]) =>
              addresses.map(miner => {
                if (pendingBlock === undefined || settled || miner !== address) {
                  return registry.createType('Option<PalletMiningSlotPendingBid>', null);
                }
                return registry.createType('Option<PalletMiningSlotPendingBid>', {
                  block: pendingBlock,
                  frame: 10,
                  funding: funding.address,
                  miner: address,
                  bid: 10_000n,
                  maxHash,
                });
              }),
          },
        },
      },
      at: async () => client,
    } as unknown as Parameters<typeof createArgonClient>[0]);
    const accountset = new Accountset({
      client,
      txSubmitter: new TxSigner(funding),
      subaccountRange: [0, 1],
      sessionMiniSecretOrMnemonic: mnemonicGenerate(),
    });
    const commitment = accountset.miningBidCommitment({ address, frameId: 10, bidAmount: 10_000n, maxBid: 1_000_000n });
    maxHash = commitment.maxHash;
    vi.spyOn(accountset, 'registerKeys').mockResolvedValue(undefined);
    vi.spyOn(accountset, 'loadRegisteredMiners').mockResolvedValue([
      { subaccountIndex: 0, address, isLastDay: false },
      { subaccountIndex: 1, address: nextAddress, isLastDay: false },
    ]);

    const clients = {
      events: createTypedEventEmitter(),
      prunedClientOrArchivePromise: Promise.resolve(client),
    } as MainchainClients;
    const blockWatch = new BlockWatch(clients);
    const header = {
      isFinalized: false,
      blockNumber: 100,
      blockHash: `0x${'01'.repeat(32)}`,
      parentHash: `0x${'00'.repeat(32)}`,
      tick: 100,
      frameId: 9,
      frameRewardTicksRemaining: 30,
      blockTime: 100_000,
      author: '',
    };
    blockWatch.latestHeaders = [{ ...header, isFinalized: true, blockNumber: 96 }, header];
    blockWatch.subscriptionClient = client;
    vi.spyOn(blockWatch, 'start').mockResolvedValue(undefined);
    const frames = new MiningFrames(clients, blockWatch);
    vi.spyOn(frames, 'load').mockResolvedValue(undefined);
    let autoBidder = new AutoBidder(accountset, clients, history, {} as never, frames);
    // Pricing is unchanged; keep controller, bidder, persistence and reveal decisions real.
    const loadPricing = vi.spyOn(BiddingCalculator.prototype, 'load').mockResolvedValue(undefined);
    Object.defineProperty(autoBidder, 'createBidderParams', {
      value: async () => ({ minBid: 10_000n, maxBid: 1_000_000n, maxSeats: 1 }),
    });

    const saveGate = createDeferred<void>();
    const pricingGate = createDeferred<void>();
    const save = history.saveBidMaxima.bind(history);
    vi.spyOn(history, 'saveBidMaxima').mockImplementation(async (frameId, maxima) => {
      await saveGate.promise;
      await save(frameId, maxima);
    });
    const commitResult = new TxResult({
      signedHash: `0x${'11'.repeat(32)}`,
      method: {},
      submittedTime: new Date(),
      submittedAtBlockNumber: 100,
      accountAddress: funding.address,
      nonce: 0,
    });
    const revealResult = new TxResult({ ...commitResult.extrinsic, signedHash: `0x${'22'.repeat(32)}`, nonce: 1 });
    const commitSubmitter = new TxSubmitter(client, registry.createType('Extrinsic') as never, new TxSigner(funding));
    const revealSubmitter = new TxSubmitter(client, registry.createType('Extrinsic') as never, new TxSigner(funding));
    for (const submitter of [commitSubmitter, revealSubmitter]) {
      vi.spyOn(submitter, 'feeEstimate').mockResolvedValue(1_000n);
      vi.spyOn(submitter, 'signMortal').mockResolvedValue({
        signedTx: submitter.tx,
        birthBlock: 96,
        deathBlock: 108,
        tip: 0n,
      });
    }
    let broadcastHash = maxHash;
    const commitments = vi.spyOn(accountset, 'createMiningBidTx').mockImplementation(async args => {
      broadcastHash = accountset.miningBidCommitment({
        address: args.subaccounts[0].address,
        bidAmount: args.bidAmount,
        maxBid: args.maxBid!,
        frameId: args.frameId!,
      }).maxHash;
      return commitSubmitter;
    });
    const revealRequests = vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(revealSubmitter);
    const committedMaxima: bigint[] = [];
    const broadcasts: number[] = [];
    vi.spyOn(commitSubmitter, 'submitSigned').mockImplementation(async () => {
      broadcasts.push(blockWatch.bestBlockHeader.blockNumber);
      const saved: IHistoryFile = JsonExt.parse(await readFile(storage.getPath('bot-history/frame-10.json'), 'utf8'));
      committedMaxima.push(saved.preparedBidMaxima![broadcastHash]);
      return commitResult;
    });
    const revealedAt: number[] = [];
    vi.spyOn(revealSubmitter, 'submitSigned').mockImplementation(async () => {
      revealedAt.push(blockWatch.bestBlockHeader.blockNumber);
      return revealResult;
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await autoBidder.start('http://synthetic-keystore');
      await new Promise(setImmediate);
      expect(broadcasts).toEqual([]);
      expect(committedMaxima).toEqual([]);
      expect(await history.getBidMaxima(10)).toEqual({});
      if (storageOutcome === 'failed') {
        vi.spyOn(Fs.promises, 'rename').mockRejectedValueOnce(
          Object.assign(new Error('intent write failed'), { code: 'ENOENT' }),
        );
        saveGate.resolve();
        await vi.waitFor(() => expect(autoBidder.currentBidder?.isBidInProgress).toBe(false));
        expect(broadcasts).toEqual([]);
        expect(committedMaxima).toEqual([]);
        expect(await history.getBidMaxima(10)).toEqual({});
        return;
      }

      saveGate.resolve();
      await vi.waitFor(() => expect(committedMaxima).toEqual([1_000_000n]));
      expect(autoBidder.currentBidder?.isAwaitingBidApplication).toBe(true);
      await autoBidder.updateBiddingRules(null);
      expect(autoBidder.currentBidder).toBeInstanceOf(RangeCohortBidder);
      expect(autoBidder.currentBidder?.isBiddingOpen).toBe(false);
      expect(autoBidder.currentBidder?.seatGoalCount).toBe(0);

      await autoBidder.stop();
      await history.handleShutdown();
      await storage.close();
      storage = new Storage(directory);
      history = new History(storage, 10);
      const restoredRules = infeasiblePolicy
        ? BiddingRulesSchema.parse({
            argonCirculationGrowthPctMin: 0,
            argonCirculationGrowthPctMax: 0,
            argonotPriceChangeType: MicronotPriceChangeType.Between,
            argonotPriceChangePctMin: -100,
            argonotPriceChangePctMax: -100,
            minimumTenDayReturnPct: 50,
            initialMicrogonRequirement: 0n,
            initialMicronotRequirement: 0n,
          })
        : null;
      if (infeasiblePolicy) {
        vi.spyOn(BiddingCalculatorData.prototype, 'load').mockImplementation(async function (
          this: BiddingCalculatorData,
        ) {
          this.microgonsToMineThisSeat = 1_000_000n;
          this.currentMicronotsForBid = 1_000_000n;
          this.nextCohortSize = 10;
          this.microgonExchangeRateTo = { USD: 1_000_000n, ARGNOT: 1_000_000n };
        });
      }
      autoBidder = new AutoBidder(accountset, clients, history, restoredRules, frames);
      await autoBidder.start('http://synthetic-keystore');
      expect(autoBidder.currentBidder).toBeInstanceOf(RangeCohortBidder);
      expect(autoBidder.currentBidder?.seatGoalCount).toBe(0);

      let updating: Promise<void> | undefined;
      if (resumeBidding) {
        history.handleSeatFluctuation({
          tick: header.tick,
          blockNumber: header.blockNumber,
          newMaxSeats: 0,
          reason: 'max-bid-too-low',
          availableMicrogons: 100_000_000n,
          availableMicronots: 10_000_000n,
          frameId: 10,
        });
        expect(history.maxSeatsReductionReason).toBe('max-bid-too-low');
        Object.defineProperty(autoBidder, 'createBidderParams', {
          value: async () => ({ minBid: 10_000n, maxBid: 500_000n, maxSeats: 2 }),
        });
        loadPricing.mockImplementationOnce(() => pricingGate.promise);
        updating = autoBidder.updateBiddingRules({} as never);
        await new Promise(setImmediate);
        expect(history.maxSeatsReductionReason).toBeUndefined();
      }
      const draining = autoBidder.currentBidder;
      expect(draining?.isBiddingOpen).toBe(infeasiblePolicy);

      pendingBlock = 100;
      for (const blockNumber of [101, 102]) {
        const next = { ...header, blockNumber, blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}` };
        blockWatch.latestHeaders.push(next);
        blockWatch.events.emit('best-blocks', [next]);
        await vi.waitFor(() => expect(autoBidder.currentBidder?.latestBlockNumber).toBe(blockNumber));
        expect(autoBidder.currentBidder?.myAddresses.has(address)).toBe(true);
        await vi.waitFor(() => expect(revealedAt).toEqual([101]));
      }
      const next = { ...header, blockNumber: 103, blockHash: `0x${'03'.repeat(32)}` };
      blockWatch.latestHeaders.push(next);
      blockWatch.events.emit('best-blocks', [next]);
      await vi.waitFor(() => expect(revealedAt).toEqual([101]));
      expect(revealRequests).toHaveBeenLastCalledWith({
        bids: [{ address, maxBid: 1_000_000n, salt: commitment.salt }],
        frameId: 10,
      });
      expect(committedMaxima).toEqual([1_000_000n]);

      if (!resumeBidding) {
        settled = true;
        const winner = { ...header, blockNumber: 104, blockHash: `0x${'04'.repeat(32)}` };
        blockWatch.latestHeaders.push(winner);
        blockWatch.events.emit('best-blocks', [winner]);
        await vi.waitFor(() => expect(draining?.myWinningBids.map(bid => bid.address)).toEqual([address]));
        expect(history.maxSeatsInPlay).toBe(1);
        expect(draining?.seatGoalCount).toBe(0);
        expect(committedMaxima).toEqual([1_000_000n]);
        if (infeasiblePolicy) {
          await vi.waitFor(() => expect(revealedAt).toEqual([101, 104]));
          expect(revealRequests).toHaveBeenLastCalledWith({
            bids: [{ address, maxBid: 10_000n, salt: null }],
            frameId: 10,
          });
          standingMaximum = 10_000n;
          const reduced = { ...header, blockNumber: 105, blockHash: `0x${'05'.repeat(32)}` };
          blockWatch.latestHeaders.push(reduced);
          blockWatch.events.emit('best-blocks', [reduced]);
          await vi.waitFor(() => expect(draining?.latestBlockNumber).toBe(105));
          expect(committedMaxima).toEqual([1_000_000n]);
          return;
        }

        evicted = true;
        const eviction = { ...header, blockNumber: 105, blockHash: `0x${'05'.repeat(32)}` };
        blockWatch.latestHeaders.push(eviction);
        blockWatch.events.emit('best-blocks', [eviction]);
        await vi.waitFor(() => expect(draining?.myWinningBids).toEqual([]));
        expect(history.maxSeatsInPlay).toBe(0);
        expect(committedMaxima).toEqual([1_000_000n]);
        return;
      }

      pricingGate.resolve();
      await updating;
      expect(autoBidder.currentBidder).toBe(draining);
      expect(autoBidder.currentBidder?.options.maxBid).toBe(500_000n);
      expect(history.maxSeatsReductionReason).toBeUndefined();
      const following = { ...header, blockNumber: 104, blockHash: `0x${'04'.repeat(32)}` };
      blockWatch.latestHeaders.push(following);
      blockWatch.events.emit('best-blocks', [following]);
      await vi.waitFor(() => expect(autoBidder.currentBidder?.latestBlockNumber).toBe(104));
      expect(revealedAt).toEqual([101]);

      // Finish the original reveal, then reduce its standing ceiling before admitting another miner.
      settled = true;
      const settlement = { ...header, blockNumber: 105, blockHash: `0x${'05'.repeat(32)}` };
      blockWatch.latestHeaders.push(settlement);
      blockWatch.events.emit('best-blocks', [settlement]);
      await vi.waitFor(() => expect(revealedAt).toEqual([101, 105]));
      expect(revealRequests).toHaveBeenLastCalledWith({
        bids: [{ address, maxBid: 500_000n, salt: null }],
        frameId: 10,
      });
      expect(committedMaxima).toEqual([1_000_000n]);
      expect(autoBidder.currentBidder?.isBidInProgress).toBe(true);

      standingMaximum = 500_000n;
      const reduced = { ...header, blockNumber: 106, blockHash: `0x${'06'.repeat(32)}` };
      blockWatch.latestHeaders.push(reduced);
      blockWatch.events.emit('best-blocks', [reduced]);
      await vi.waitFor(() => expect(committedMaxima).toEqual([1_000_000n, 500_000n]));
      expect(commitments).toHaveBeenLastCalledWith(
        expect.objectContaining({
          subaccounts: [{ address: nextAddress }],
          maxBid: 500_000n,
        }),
      );
      expect(autoBidder.currentBidder?.myWinningBids.map(bid => bid.address)).toEqual([address]);

      // Reconciliation also closes admission if its subscription notification was missed.
      biddingOpen = false;
      await reconcileAuction.call(autoBidder);
      expect(autoBidder.currentBidder).toBe(draining);
      expect(draining?.isBiddingOpen).toBe(false);
      expect(draining?.myWinningBids.map(bid => bid.address)).toEqual([address]);
    } finally {
      saveGate.resolve();
      pricingGate.resolve();
      commitResult.submissionError = new Error('Test transport closed');
      revealResult.submissionError = new Error('Test transport closed');
      await autoBidder.stop();
      await history.handleShutdown();
      await storage.close();
      blockWatch.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('publishes empty capacity for the current auction while the mining bid proxy is unavailable', async () => {
    vi.useFakeTimers();

    const history = new History({} as any, 11);
    vi.spyOn(history, 'getBidMaxima').mockResolvedValue({});
    history.maxSeatsInPlay = 10;
    history.maxSeatsReductionReason = 'insufficient-argonot-balance';
    const autoBidder = new AutoBidder(
      {
        isProxy: true,
        pendingMiningBids: vi.fn().mockResolvedValue([]),
        planMiningBidProxySetup: vi.fn().mockResolvedValue({ kind: 'tx' }),
      } as any,
      { prunedClientOrArchivePromise: Promise.resolve(openAuctionClient) } as any,
      history,
      {} as any,
      {} as any,
    );
    const onUpdated = vi.fn();
    autoBidder.subscribeToUpdates(onUpdated);
    const createBidderParams = vi.fn();
    const reloadActiveCohort = vi.fn().mockResolvedValue(undefined);
    Object.assign(autoBidder, {
      createBidderParams,
      reloadActiveCohort,
    });

    await reconcileAuction.call(autoBidder);

    expect(createBidderParams).not.toHaveBeenCalled();
    expect(history.maxSeatsInPlay).toBe(0);
    expect(history.maxSeatsReductionReason).toBeUndefined();
    expect(onUpdated).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(reloadActiveCohort).toHaveBeenCalledOnce();
  });

  it('clears a pending proxy retry once bidding can start', async () => {
    vi.useFakeTimers();

    const initCohort = vi.fn();
    const autoBidder = new AutoBidder(
      {
        isProxy: true,
        pendingMiningBids: vi.fn().mockResolvedValue([]),
        planMiningBidProxySetup: vi.fn().mockResolvedValueOnce({ kind: 'tx' }).mockResolvedValueOnce({ kind: 'ready' }),
      } as any,
      { prunedClientOrArchivePromise: Promise.resolve(openAuctionClient) } as any,
      { initCohort, getBidMaxima: async () => ({}) } as any,
      {} as any,
      {} as any,
    );
    const reloadActiveCohort = vi.fn().mockResolvedValue(undefined);
    const createBidderParams = vi.fn().mockResolvedValue({
      minBid: 0n,
      maxBid: 0n,
      maxSeats: 0,
    });
    Object.assign(autoBidder, {
      createBidderParams,
      reloadActiveCohort,
    });

    await reconcileAuction.call(autoBidder);
    await reconcileAuction.call(autoBidder);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(reloadActiveCohort).not.toHaveBeenCalled();
    expect(createBidderParams).toHaveBeenCalledWith(12, expect.anything());
  });

  it('starts bidding without checking proxy setup', async () => {
    const planMiningBidProxySetup = vi.fn();
    const history = new History({} as any, 11);
    vi.spyOn(history, 'getBidMaxima').mockResolvedValue({});
    history.maxSeatsInPlay = 10;
    history.maxSeatsReductionReason = 'insufficient-argon-balance';
    const autoBidder = new AutoBidder(
      {
        isProxy: false,
        pendingMiningBids: vi.fn().mockResolvedValue([]),
        client: { query: { miningSlot: {} } },
        planMiningBidProxySetup,
      } as any,
      { prunedClientOrArchivePromise: Promise.resolve(openAuctionClient) } as any,
      history,
      {} as any,
      {} as any,
    );
    const onUpdated = vi.fn();
    autoBidder.subscribeToUpdates(onUpdated);
    const createBidderParams = vi.fn().mockResolvedValue({
      minBid: 0n,
      maxBid: 0n,
      maxSeats: 0,
    });
    Object.assign(autoBidder, {
      createBidderParams,
    });

    await reconcileAuction.call(autoBidder);

    expect(planMiningBidProxySetup).not.toHaveBeenCalled();
    expect(createBidderParams).toHaveBeenCalledWith(12, expect.anything());
    expect(history.maxSeatsInPlay).toBe(0);
    expect(history.maxSeatsReductionReason).toBeUndefined();
    expect(onUpdated).toHaveBeenCalledOnce();
  });

  it.for(['auction read', 'bidder start'])('retries a failed %s while the auction remains open', async failure => {
    vi.useFakeTimers();

    const client = {
      query: {
        miningSlot: {
          isNextSlotBiddingOpen: vi.fn().mockResolvedValue(true),
          nextFrameId: vi.fn().mockResolvedValue(12),
        },
      },
    };
    if (failure === 'auction read')
      client.query.miningSlot.isNextSlotBiddingOpen.mockRejectedValueOnce(new Error('temporary RPC failure'));
    const history = new History({} as any, 11);
    vi.spyOn(history, 'getBidMaxima').mockResolvedValue({});
    vi.spyOn(history, 'getSubmittedBidCount').mockResolvedValue(0);
    const autoBidder = new AutoBidder(
      {
        isProxy: false,
        pendingMiningBids: vi.fn().mockResolvedValue([]),
        client: { query: { miningSlot: {} } },
        txSigner: { address: '5FundingAccount' },
        miningSeatsAndBids: vi.fn().mockResolvedValue([]),
        getAvailableMinerAccounts: vi.fn().mockResolvedValue([{ index: 0, isRebid: false, address: '5MiningAccount' }]),
      } as any,
      {
        prunedClientOrArchivePromise: Promise.resolve(client),
      } as any,
      history,
      {} as any,
      {} as any,
    );
    const createBidderParams = vi.fn().mockResolvedValue({
      minBid: 100_000n,
      maxBid: 1_000_000n,
      maxSeats: 1,
    });
    const startBidder = vi.spyOn(RangeCohortBidder.prototype, 'start').mockResolvedValue(undefined);
    if (failure === 'bidder start') startBidder.mockRejectedValueOnce(new Error('temporary RPC failure'));
    vi.spyOn(RangeCohortBidder.prototype, 'stop').mockResolvedValue([]);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(autoBidder, {
      biddingCalculator: {},
      createBidderParams,
    });
    const onUpdated = vi.fn();
    autoBidder.subscribeToUpdates(onUpdated);

    await reconcileAuction.call(autoBidder);

    expect(autoBidder.currentBidder).toBeUndefined();
    expect(history.maxSeatsInPlay).toBe(0);
    expect(history.maxSeatsReductionReason).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1_000);
    await (autoBidder as any).lifecycleQueue;

    expect(autoBidder.currentBidder?.cohortStartingFrameId).toBe(12);
  });

  it.for(['cohort notification', 'frame notification'])(
    'bids in the next frame before the previous auction finalizes through a %s',
    async notification => {
      NetworkConfig.setNetwork('dev-docker');
      const directory = await mkdtemp(Path.join(tmpdir(), 'autobidder-rollover-'));
      const storage = new Storage(directory);
      const history = new History(storage, 10);
      const registry = getOfflineRegistry();
      const funding = new Keyring({ type: 'sr25519' }).addFromUri('//Alice');
      const addresses = [0, 1].map(index => Accountset.createMiningSubaccount(funding.address, index));
      let nextFrameId = 10;
      let biddingOpen = true;
      let notifyCohort = (_values: unknown[]): void => {};
      const client = createArgonClient({
        registry,
        consts: {
          balances: { existentialDeposit: 10_000n },
          miningSlot: { bidIncrements: 10_000n, sharedBidBudgetVersion: 1 },
        },
        queryMulti: async (_queries: unknown[], callback: typeof notifyCohort) => {
          notifyCohort = callback;
          return () => undefined;
        },
        query: {
          system: {
            account: Object.assign(
              async () => registry.createType('FrameSystemAccountInfo', { data: { free: 100_000_000n } }),
              {
                multi: async (addresses: string[]) =>
                  addresses.map(() => registry.createType('FrameSystemAccountInfo', { data: { free: 100_000_000n } })),
              },
            ),
          },
          ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 1_000_000n }) },
          miningSlot: {
            nextFrameId: async () => registry.createType('u64', nextFrameId),
            auctionRulesStartAt: async () => registry.createType('u64', 1),
            nextCohortSize: async () => registry.createType('u32', 10),
            argonotsPerMiningSeat: async () => registry.createType('u128', 10_000n),
            isNextSlotBiddingOpen: async () => biddingOpen,
            auctionAdmissionClosed: async () => false,
            bidsForNextSlotCohort: async () =>
              registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', []),
            pendingBids: { multi: async () => [] },
            standingBids: { multi: async () => [] },
            minersByCohort: async () =>
              registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
                { accountId: addresses[0], externalFundingAccount: funding.address, bid: 10_000n, argonots: 10_000n },
              ]),
          },
        },
        rpc: { chain: { getFinalizedHead: async () => blockWatch.finalizedBlockHeader.blockHash } },
        at: async () => client,
      } as unknown as Parameters<typeof createArgonClient>[0]);
      const accountset = new Accountset({
        client,
        txSubmitter: new TxSigner(funding),
        subaccountRange: [0, 1],
        sessionMiniSecretOrMnemonic: mnemonicGenerate(),
      });
      vi.spyOn(accountset, 'registerKeys').mockResolvedValue(undefined);
      vi.spyOn(accountset, 'loadRegisteredMiners').mockImplementation(async () =>
        addresses.map((address, index) => ({
          address,
          subaccountIndex: index,
          isLastDay: false,
          seat: nextFrameId === 11 && index === 0 ? { startingFrameId: 10, index: 0, bidAmount: 10_000n } : undefined,
        })),
      );
      const clients = {
        events: createTypedEventEmitter(),
        prunedClientOrArchivePromise: Promise.resolve(client),
      } as MainchainClients;
      const blockWatch = new BlockWatch(clients);
      const header = {
        isFinalized: true,
        blockNumber: 100,
        blockHash: `0x${'01'.repeat(32)}`,
        parentHash: `0x${'00'.repeat(32)}`,
        tick: 100,
        frameId: 9,
        frameRewardTicksRemaining: 1,
        blockTime: 100_000,
        author: '',
      };
      blockWatch.latestHeaders = [header];
      blockWatch.subscriptionClient = client;
      vi.spyOn(blockWatch, 'start').mockResolvedValue(undefined);
      const frames = new MiningFrames(clients, blockWatch);
      vi.spyOn(frames, 'load').mockResolvedValue(undefined);
      vi.spyOn(BiddingCalculator.prototype, 'load').mockResolvedValue(undefined);
      const autoBidder = new AutoBidder(accountset, clients, history, {} as never, frames);
      Object.defineProperty(autoBidder, 'createBidderParams', {
        value: async () => ({ minBid: 10_000n, maxBid: 10_000n, maxSeats: 1 }),
      });
      const broadcasts: { frameId: number; blockNumber: number; addresses: string[] }[] = [];
      const results: TxResult[] = [];
      vi.spyOn(accountset, 'createMiningBidTx').mockImplementation(async options => {
        const submitter = new TxSubmitter(client, registry.createType('Extrinsic') as never, new TxSigner(funding));
        vi.spyOn(submitter, 'feeEstimate').mockResolvedValue(1_000n);
        vi.spyOn(submitter, 'signMortal').mockResolvedValue({
          signedTx: submitter.tx,
          birthBlock: 96,
          deathBlock: 108,
          tip: 0n,
        });
        vi.spyOn(submitter, 'submitSigned').mockImplementation(async () => {
          const blockNumber = blockWatch.bestBlockHeader.blockNumber;
          broadcasts.push({
            frameId: options.frameId!,
            blockNumber,
            addresses: options.subaccounts.map(x => x.address),
          });
          const result = new TxResult({
            signedHash: `0x${String(results.length + 1).padStart(64, '0')}`,
            method: {},
            submittedTime: new Date(),
            submittedAtBlockNumber: blockNumber,
            accountAddress: funding.address,
            nonce: results.length,
          });
          results.push(result);
          return result;
        });
        return submitter;
      });

      try {
        await autoBidder.start('http://synthetic-keystore');
        await vi.waitFor(() => expect(broadcasts).toHaveLength(1));
        const previous = autoBidder.currentBidder!;
        await results[0].setSeenInBlock(client, {
          blockHash: registry.createType('H256', header.blockHash).toU8a(),
          blockNumber: 100,
          extrinsicIndex: 0,
          events: [],
        });
        await results[0].setFinalized(client);
        await vi.waitFor(async () => expect(await history.getSubmittedBidCount(10)).toBe(1));

        if (notification === 'cohort notification') {
          biddingOpen = false;
          notifyCohort([false, registry.createType('u64', 10)]);
          await vi.waitFor(() => expect(previous.isBiddingOpen).toBe(false));
        }

        nextFrameId = 11;
        biddingOpen = true;
        const next = {
          ...header,
          isFinalized: false,
          blockNumber: 101,
          blockHash: `0x${'02'.repeat(32)}`,
          frameId: 10,
          tick: 101,
          frameRewardTicksRemaining: NetworkConfig.rewardTicksPerFrame,
        };
        blockWatch.latestHeaders.push(next);
        blockWatch.events.emit('best-blocks', [next]);
        if (notification === 'cohort notification') notifyCohort([true, registry.createType('u64', 11)]);
        frames.events.emit('on-frame', { frameId: 10, blockNumber: 101, blockHash: next.blockHash });

        await vi.waitFor(() =>
          expect(broadcasts).toEqual([
            { frameId: 10, blockNumber: 100, addresses: [addresses[0]] },
            { frameId: 11, blockNumber: 101, addresses: [addresses[1]] },
          ]),
        );
        const current = autoBidder.currentBidder!;
        expect(blockWatch.finalizedBlockHeader.frameId).toBe(9);
        expect(autoBidder.previousBidder).toBe(previous);
        expect(previous.isBiddingOpen).toBe(false);
        expect(previous.isStopping).toBe(false);
        expect(history.maxSeatsInPlay).toBe(1);

        previous.callbacks?.onBidParamsAdjusted?.({
          tick: 100,
          blockNumber: 100,
          maxSeats: 0,
          winningBidCount: 0,
          reason: 'max-bid-too-low',
          availableBalanceForBids: 100_000_000n,
          availableMicronots: 1_000_000n,
        });
        expect(history.maxSeatsInPlay).toBe(1);
        expect(history.maxSeatsReductionReason).toBeUndefined();

        next.isFinalized = true;
        blockWatch.latestHeaders = [next];
        blockWatch.events.emit('finalized', [next]);
        await vi.waitFor(() => expect(autoBidder.previousBidder).toBeUndefined());
        expect(previous.myWinningBids.map(bid => bid.address)).toEqual([addresses[0]]);
        expect(autoBidder.currentBidder).toBe(current);
        expect(current.isBiddingOpen).toBe(true);
        expect(history.maxSeatsInPlay).toBe(1);
        expect(await history.getSubmittedBidCount(10)).toBe(1);

        await autoBidder.updateBiddingRules(null);
        nextFrameId = 12;
        const disabled = {
          ...next,
          isFinalized: false,
          blockNumber: 102,
          blockHash: `0x${'03'.repeat(32)}`,
          frameId: 11,
          tick: 101 + NetworkConfig.rewardTicksPerFrame,
        };
        blockWatch.latestHeaders.push(disabled);
        blockWatch.events.emit('best-blocks', [disabled]);
        frames.events.emit('on-frame', { frameId: 11, blockNumber: 102, blockHash: disabled.blockHash });
        await vi.waitFor(() => expect(history.maxSeatsInPlay).toBe(0));
        expect(autoBidder.currentBidder).toBeUndefined();
        expect(autoBidder.previousBidder).toBe(current);
        expect(blockWatch.finalizedBlockHeader.frameId).toBe(10);
        expect(history.maxSeatsReductionReason).toBeUndefined();
      } finally {
        for (const result of results) result.submissionError = new Error('Test transport closed');
        await autoBidder.stop();
        await history.handleShutdown();
        await storage.close();
        blockWatch.destroy();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('shuts down during a stalled finalized cohort activation without clearing valid capacity', async () => {
    const directory = await mkdtemp(Path.join(tmpdir(), 'autobidder-shutdown-'));
    const storage = new Storage(directory);
    const history = new History(storage, 12);
    const clients = { events: createTypedEventEmitter() } as MainchainClients;
    const blockWatch = new BlockWatch(clients);
    blockWatch.latestHeaders.push({
      isFinalized: true,
      blockNumber: 100,
      blockHash: `0x${'01'.repeat(32)}`,
      parentHash: `0x${'00'.repeat(32)}`,
      blockTime: 100_000,
      tick: 100,
      author: '',
      frameId: 11,
      frameRewardTicksRemaining: 1,
    });
    NetworkConfig.setNetwork('dev-docker');
    const miningFrames = new MiningFrames(clients, blockWatch);
    const accountset = new Accountset({
      client: {} as Accountset['client'],
      txSubmitter: new TxSigner(new Keyring({ type: 'sr25519' }).addFromUri('//Alice')),
      subaccountRange: getRange(0, 0),
      sessionMiniSecretOrMnemonic: mnemonicGenerate(),
      name: 'shutdown',
    });
    const cohortBidder = new RangeCohortBidder(accountset, miningFrames, 12, [], {
      minBid: 10_000n,
      maxBid: 10_000n,
    });
    const autoBidder = new AutoBidder(accountset, clients, history, null, miningFrames);
    Object.assign(autoBidder, {
      nextCohortActivationFrameId: 12,
      cohortBiddersByActivationFrameId: new Map([[12, cohortBidder]]),
    });
    history.maxSeatsInPlay = 4;
    try {
      // @ts-expect-error reproduce the queued production bidding-end callback
      const biddingEnd = autoBidder.queueLifecycle(async () => {
        // @ts-expect-error exercise background finalization used by the subscription callback
        autoBidder.finalizeCohort(12);
      });
      await biddingEnd;
      expect(cohortBidder.isBiddingOpen).toBe(false);
      expect(history.maxSeatsInPlay).toBe(4);

      await autoBidder.stop();
      await biddingEnd;

      expect(autoBidder.currentBidder).toBeUndefined();
      expect(history.maxSeatsInPlay).toBe(4);
      expect(blockWatch.finalizedBlockHeader.frameId).toBe(11);
    } finally {
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 1_000);

  it('starts the range bidder after admission closes only while a maximum is pending', async () => {
    const directory = await mkdtemp(Path.join(tmpdir(), 'autobidder-closed-restart-'));
    const storage = new Storage(directory);
    const history = new History(storage, 12);
    const registry = getOfflineRegistry();
    const funding = new Keyring({ type: 'sr25519' }).addFromUri('//Alice');
    const address = Accountset.createMiningSubaccount(funding.address, 0);
    let pendingBid = registry.createType('Option<PalletMiningSlotPendingBid>', {
      block: 100,
      frame: 12,
      funding: funding.address,
      miner: address,
      bid: 10_000n,
      maxHash: `0x${'11'.repeat(32)}`,
    });
    const client = createArgonClient({
      query: {
        miningSlot: {
          auctionRulesStartAt: async () => registry.createType('u64', 1),
          isNextSlotBiddingOpen: async () => false,
          nextFrameId: async () => 12,
          pendingBids: { multi: async () => [pendingBid] },
        },
      },
    } as unknown as Parameters<typeof createArgonClient>[0]);
    const accountset = new Accountset({
      client,
      txSubmitter: new TxSigner(funding),
      subaccountRange: [0],
      sessionMiniSecretOrMnemonic: mnemonicGenerate(),
    });
    vi.spyOn(accountset, 'miningSeatsAndBids').mockResolvedValue([
      {
        address,
        subaccountIndex: 0,
        isLastDay: false,
        hasWinningBid: false,
      },
    ]);
    const clients = { prunedClientOrArchivePromise: Promise.resolve(client) } as MainchainClients;
    const autoBidder = new AutoBidder(accountset, clients, history, null, {} as MiningFrames);
    Object.assign(autoBidder, {
      biddingCalculator: {},
      createBidderParams: async () => ({
        minBid: 10_000n,
        maxBid: 1_000_000n,
        maxSeats: 1,
      }),
    });
    const drain = createDeferred<void>();
    const start = vi.spyOn(RangeCohortBidder.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(RangeCohortBidder.prototype, 'stop').mockImplementation(async () => {
      await drain.promise;
      return [];
    });

    try {
      // @ts-expect-error exercise the production current-state startup reconciliation
      const restarting = autoBidder.reloadActiveCohort();
      await vi.waitFor(() => expect(autoBidder.currentBidder).toBeInstanceOf(RangeCohortBidder));
      expect(autoBidder.currentBidder?.cohortStartingFrameId).toBe(12);
      expect(autoBidder.currentBidder?.isBiddingOpen).toBe(false);
      expect(autoBidder.currentBidder?.myAddresses.has(address)).toBe(true);
      expect(history.maxSeatsInPlay).toBe(1);
      drain.resolve();
      await restarting;

      pendingBid = registry.createType('Option<PalletMiningSlotPendingBid>', null);
      // @ts-expect-error exercise the same production startup reconciliation without pending work
      await autoBidder.reloadActiveCohort();
      expect(autoBidder.currentBidder).toBeUndefined();
      expect(start).toHaveBeenCalledOnce();
    } finally {
      drain.resolve();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('restores winning positions and all submitted bids after restarting without historical bid files', async () => {
    NetworkConfig.setNetwork('dev-docker');
    const directory = await mkdtemp(Path.join(tmpdir(), 'autobidder-submissions-'));
    const storage = new Storage(directory);
    const history = new History(storage, 12);
    history.handleBidsSubmitted({
      tick: 1,
      blockNumber: 1,
      frameId: 12,
      microgonsPerSeat: 42n,
      maxMicrogonsPerSeat: 50n,
      submittedCount: 2,
      txFeePlusTip: 0n,
    });
    history.handleBidsRejected({
      tick: 2,
      blockNumber: 2,
      frameId: 12,
      microgonsPerSeat: 41n,
      maxMicrogonsPerSeat: 60n,
      submittedCount: 3,
      rejectedCount: 3,
    });
    history.handleBidsSubmitted({
      kind: 'maximum',
      tick: 3,
      blockNumber: 3,
      frameId: 12,
      microgonsPerSeat: 42n,
      maxMicrogonsPerSeat: 80n,
      submittedCount: 2,
      txFeePlusTip: 0n,
    });
    expect(await history.getSubmittedBidCount(12)).toBe(7);

    await history.handleShutdown();
    await storage.close();
    const restoredStorage = new Storage(directory);
    const restoredHistory = new History(restoredStorage, 12);
    const restored = await restoredStorage.historyFile(12).get();
    expect(Mining.summarizeBidHistory(restored)?.maximumMicrogons).toBe(80n);
    // @ts-expect-error this selector needs only the real persisted history, without chain/service dependencies
    expect(MiningFrameHistory.prototype.extractMyLastBidMicrogons(restored)).toBe(41n);
    const accountset = {
      isProxy: false,
      pendingMiningBids: vi.fn().mockResolvedValue([]),
      client: { query: { miningSlot: {} } },
      txSigner: { address: '5FundingAccount' },
      subAccountsByAddress: {
        '5AlreadyWinning': { index: 2 },
        '5Available': { index: 3 },
      },
      miningSeatsAndBids: vi.fn().mockResolvedValue([
        { address: '5AlreadyWinning', subaccountIndex: 2, hasWinningBid: true },
        { address: '5Available', subaccountIndex: 3, hasWinningBid: false },
      ]),
      getAvailableMinerAccounts: vi.fn().mockResolvedValue([{ index: 3, isRebid: false, address: '5Available' }]),
    };
    const autoBidder = new AutoBidder(
      accountset as any,
      { prunedClientOrArchivePromise: Promise.resolve(openAuctionClient) } as any,
      restoredHistory,
      {} as any,
      {} as any,
    );
    vi.spyOn(RangeCohortBidder.prototype, 'start').mockResolvedValue(undefined);
    Object.assign(autoBidder, {
      biddingCalculator: {},
      createBidderParams: vi.fn().mockResolvedValue({ maxSeats: 2 }),
    });

    try {
      await reconcileAuction.call(autoBidder);

      expect(autoBidder.currentBidder?.subaccounts).toEqual([
        { index: 2, isRebid: true, address: '5AlreadyWinning' },
        { index: 3, isRebid: false, address: '5Available' },
      ]);
      expect(accountset.miningSeatsAndBids).toHaveBeenCalledOnce();
      expect(autoBidder.currentBidder?.bidsAttempted).toBe(7);
      expect(await restoredHistory.getSubmittedBidCount(11)).toBe(0);
    } finally {
      await restoredStorage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'existing winning seats', ownershipGrows: false },
    { name: 'winning ownership grows during the auction', ownershipGrows: true },
  ])('provisions replacement identities for shared-budget bidding: $name', async ({ ownershipGrows }) => {
    NetworkConfig.setNetwork('dev-docker');
    const registry = getOfflineRegistry();
    const directory = await mkdtemp(Path.join(tmpdir(), 'shared-bid-provisioning-'));
    const storage = new Storage(directory);
    const history = new History(storage, 10);
    const funding = new Keyring({ type: 'sr25519' }).addFromUri('//Alice');
    const rival = new Keyring({ type: 'sr25519' }).addFromUri('//Bob');
    const addresses: string[] = [];
    let paidFloors = ownershipGrows ? [] : [80_000n, 10_000n, 10_000n];
    let spendable = ownershipGrows ? 0n : 5_000n;
    const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
    const bidMeta = registry.lookup
      .getSiType(pallet.calls.unwrap().type)
      .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
    const miningConstants = { bidIncrements: 10_000n, sharedBidBudgetVersion: 1 };
    const api = createArgonClient({
      registry,
      genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
      consts: {
        balances: { existentialDeposit: 10_000n },
        miningSlot: miningConstants,
      },
      tx: { miningSlot: { bid: { meta: bidMeta } } },
      query: {
        system: {
          account: Object.assign(
            async () =>
              registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free: spendable + 10_000n } }),
            {
              multi: async (funders: string[]) =>
                funders.map(address =>
                  registry.createType('FrameSystemAccountInfo', {
                    providers: 1,
                    data: { free: address === funding.address ? spendable + 10_000n : 5_000_000n },
                  }),
                ),
            },
          ),
        },
        ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 20_000n }) },
        miningSlot: {
          nextFrameId: async () => registry.createType('u64', 10),
          nextCohortSize: async () => registry.createType('u32', 4),
          argonotsPerMiningSeat: async () => registry.createType('u128', 10_000n),
          auctionRulesStartAt: async () => registry.createType('u64', 0),
          isNextSlotBiddingOpen: async () => true,
          auctionAdmissionClosed: async () => false,
          minersByCohort: { entries: async () => [] },
          pendingBids: {
            multi: async (miners: string[]) =>
              miners.map(() => registry.createType('Option<PalletMiningSlotPendingBid>', null)),
          },
          bidsForNextSlotCohort: async () =>
            registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
              ...paidFloors.map((bid, index) => ({
                accountId: addresses[index],
                externalFundingAccount: funding.address,
                bid,
                argonots: 10_000n,
              })),
              { accountId: rival.address, externalFundingAccount: rival.address, bid: 10_000n, argonots: 10_000n },
            ]),
          standingBids: {
            multi: async (miners: string[]) =>
              miners.map((miner, index) =>
                registry.createType('Option<PalletMiningSlotStandingBid>', {
                  bid: miner === addresses[0] ? 80_000n : 10_000n,
                  max: miner === rival.address ? 10_000n : 100_000n,
                  fixed: miner === rival.address,
                  submittedAt: 1,
                  position: index,
                }),
              ),
          },
        },
      },
      at: async () => api,
    } as unknown as Parameters<typeof createArgonClient>[0]);
    const accountset = new Accountset({
      client: api,
      txSubmitter: new TxSigner(funding),
      subaccountRange: getRange(0, 8),
      sessionMiniSecretOrMnemonic: 'test test test test test test test test test test test junk',
    });
    addresses.push(...accountset.getAccountsInRange().map(account => account.address));
    const clients = {
      events: createTypedEventEmitter(),
      prunedClientOrArchivePromise: Promise.resolve(api),
    } as MainchainClients;
    const watch = new BlockWatch(clients);
    watch.subscriptionClient = api;
    watch.latestHeaders = [
      {
        blockNumber: 100,
        blockHash: `0x${'01'.repeat(32)}`,
        parentHash: `0x${'00'.repeat(32)}`,
        isFinalized: false,
        tick: 100,
        frameId: 9,
        frameRewardTicksRemaining: 30,
        blockTime: 100_000,
        author: '',
      },
    ];
    vi.spyOn(watch, 'start').mockResolvedValue(undefined);
    const frames = new MiningFrames(clients, watch);
    vi.spyOn(frames, 'load').mockResolvedValue(undefined);
    // The price projection is external to provisioning; keep the calculator and its return decision real.
    vi.spyOn(BiddingCalculatorData.prototype, 'load').mockImplementation(async function (this: BiddingCalculatorData) {
      this.nextCohortSize = 4;
      this.microgonsToMineThisSeat = 300_000n;
    });
    const autoBidder = new AutoBidder(
      accountset,
      clients,
      history,
      BiddingRulesSchema.parse({
        argonCirculationGrowthPctMin: 0,
        argonCirculationGrowthPctMax: 0,
        argonotPriceChangeType: MicronotPriceChangeType.Between,
        argonotPriceChangePctMin: 0,
        argonotPriceChangePctMax: 0,
        minimumTenDayReturnPct: 50,
        initialMicrogonRequirement: 0n,
        initialMicronotRequirement: 0n,
      }),
      frames,
    );
    vi.spyOn(accountset, 'registerKeys').mockResolvedValue(undefined);
    vi.spyOn(autoBidder.mining, 'onCohortChange').mockResolvedValue({ unsubscribe: () => undefined });
    const submitter = new TxSubmitter(api, registry.createType('Extrinsic') as never, accountset.txSigner);
    const fees = createDeferred<void>();
    vi.spyOn(submitter, 'feeEstimate').mockImplementation(async () => {
      await fees.promise;
      return 1_000n;
    });
    const preparedBids = vi.spyOn(accountset, 'createMiningBidTx').mockResolvedValue(submitter);
    const maximums = vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(submitter);
    vi.spyOn(submitter, 'signMortal').mockResolvedValue({
      signedTx: submitter.tx,
      birthBlock: 100,
      deathBlock: 108,
      tip: 0n,
    });
    const receipt = new TxResult({
      signedHash: `0x${'02'.repeat(32)}`,
      method: {},
      submittedTime: new Date(0),
      submittedAtBlockNumber: 100,
      accountAddress: funding.address,
      nonce: 0,
    });
    const updatedReceipt = new TxResult({ ...receipt.extrinsic, signedHash: `0x${'04'.repeat(32)}`, nonce: 1 });
    const broadcast = vi.spyOn(submitter, 'submitSigned').mockResolvedValue(receipt);
    try {
      if (ownershipGrows) fees.resolve();
      await autoBidder.start('http://synthetic-keystore');
      const startedBidder = autoBidder.currentBidder;

      if (ownershipGrows) {
        await vi.waitFor(() => expect(startedBidder?.isBidInProgress).toBe(false));
        paidFloors = [80_000n, 10_000n, 10_000n];
        spendable = 5_000n;
        watch.latestHeaders.push({ ...watch.bestBlockHeader, blockNumber: 101, blockHash: `0x${'03'.repeat(32)}` });
        watch.events.emit('best-blocks', [watch.bestBlockHeader]);
      }
      expect(history.maxSeatsInPlay).toBeLessThanOrEqual(4);
      fees.resolve();

      await vi.waitFor(() => expect(autoBidder.currentBidder?.pendingBidTxResult).toBe(receipt));
      const bidder = autoBidder.currentBidder!;
      expect(preparedBids.mock.lastCall?.[0]).toMatchObject({
        subaccounts: addresses.slice(3, 5).map(address => ({ address })),
        bidAmount: 20_000n,
        maxBid: 100_000n,
        frameId: 10,
      });
      expect(bidder.bidsAttempted).toBe(2);
      expect(Object.values(await history.getBidMaxima(10))).toEqual([100_000n, 100_000n]);
      expect(history.maxSeatsInPlay).toBe(4);
      receipt.submissionError = new Error('Synthetic opening transaction expired');
      await vi.waitFor(() => expect(bidder.isBidInProgress).toBe(false));
      broadcast.mockResolvedValue(updatedReceipt);
      const settingsBlock = watch.bestBlockHeader.blockNumber;
      await autoBidder.updateBiddingRules({
        ...autoBidder.appliedBiddingRules!,
        highBidOverride: { frameId: 9, microgonsPerSeat: 150_000n },
      });
      await vi.waitFor(() => expect(bidder.pendingBidRange).toEqual({ minimum: 10_000n, maximum: 150_000n }));
      expect(watch.bestBlockHeader.blockNumber).toBe(settingsBlock);
      expect(autoBidder.currentBidder).toBe(startedBidder);
      expect(maximums.mock.lastCall?.[0]).toEqual({
        bids: addresses.slice(0, 3).map(address => ({ address, maxBid: 150_000n, salt: null })),
        frameId: 10,
      });
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBe(150_000n);
      expect(bidder.submittedBidRange?.maximum).toBe(100_000n);
      expect(bidder.subaccounts.length).toBeGreaterThan(4);
    } finally {
      fees.resolve();
      receipt.submissionError = new Error('Synthetic transport stopped');
      updatedReceipt.submissionError = new Error('Synthetic transport stopped');
      await autoBidder.stop();
      watch.destroy();
      await history.handleShutdown();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps an unrecorded finalized bid error in its original cohort history', async () => {
    NetworkConfig.setNetwork('dev-docker');
    const directory = await mkdtemp(Path.join(tmpdir(), 'autobidder-history-'));
    const storage = new Storage(directory);
    const history = new History(storage, 12);
    const accountset = {
      isProxy: false,
      pendingMiningBids: vi.fn().mockResolvedValue([]),
      client: { query: { miningSlot: {} } },
      txSigner: { address: 'synthetic-funding' },
      subAccountsByAddress: { 'synthetic-seat': { index: 0 } },
      miningSeatsAndBids: vi.fn().mockResolvedValue([]),
      getAvailableMinerAccounts: vi.fn().mockResolvedValue([{ index: 0, isRebid: false, address: 'synthetic-seat' }]),
    };
    const autoBidder = new AutoBidder(
      accountset as any,
      { prunedClientOrArchivePromise: Promise.resolve(openAuctionClient) } as any,
      history,
      {} as any,
      {} as any,
    );
    vi.spyOn(RangeCohortBidder.prototype, 'start').mockResolvedValue(undefined);
    Object.assign(autoBidder, {
      biddingCalculator: {},
      createBidderParams: vi.fn().mockResolvedValue({ maxSeats: 1 }),
    });

    try {
      await reconcileAuction.call(autoBidder);
      history.initCohort({ cohortStartingFrameId: 13, myAddresses: new Set() });
      const bidder = autoBidder.currentBidder!;
      if (!(bidder instanceof RangeCohortBidder)) throw new Error('Expected the range bidder');
      bidder.miningFrames = {
        blockWatch: { getHeader: vi.fn().mockRejectedValue(new Error('archive unavailable')) },
      } as unknown as MiningFrames;
      const txResult = new TxResult({
        signedHash: `0x${'01'.repeat(32)}`,
        method: {},
        submittedTime: new Date(),
        submittedAtBlockNumber: 100,
        accountAddress: 'synthetic-payer',
        nonce: 0,
      });
      await txResult.setSeenInBlock({} as ArgonClient, {
        blockHash: Buffer.from('02'.repeat(32), 'hex'),
        blockNumber: 101,
        events: [],
        extrinsicIndex: 0,
      });

      // @ts-expect-error exercising production finalization through the AutoBidder history callback
      const finalization = bidder.awaitFinalization({
        txResult,
        tip: 0n,
        deathBlock: 108,
        microgonsPerSeat: 500_000n,
        subaccounts: ['synthetic-seat'],
      });
      await txResult.setFinalized({} as ArgonClient);
      await finalization;
      await history.handleShutdown();

      const original = await storage.historyFile(12).get();
      expect(original.activities).toContainEqual(
        expect.objectContaining({
          frameId: 12,
          type: BotActivityType.Error,
          data: expect.objectContaining({ message: expect.stringContaining('Finalized bid at block 101') }),
        }),
      );
      const current = await storage.historyFile(13).get();
      expect(current.activities).not.toContainEqual(expect.objectContaining({ type: BotActivityType.Error }));
    } finally {
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('clears the completed auction capacity when bidding ends', async () => {
    const history = new History({} as any, 12);
    vi.spyOn(history, 'getBidMaxima').mockResolvedValue({});
    history.maxSeatsInPlay = 4;
    history.maxSeatsReductionReason = 'insufficient-argon-balance';
    const autoBidder = new AutoBidder({} as any, {} as any, history, {} as any, {} as any);
    const bidder = {
      isBiddingOpen: true,
      stop: vi.fn().mockResolvedValue([]),
    };
    Object.assign(autoBidder, {
      nextCohortActivationFrameId: 12,
      cohortBiddersByActivationFrameId: new Map([[12, bidder]]),
    });
    const onUpdated = vi.fn();
    autoBidder.subscribeToUpdates(onUpdated);

    await onBiddingEnd.call(autoBidder, 12, false);

    expect(autoBidder.currentBidder).toBeUndefined();
    expect(history.maxSeatsInPlay).toBe(0);
    expect(history.maxSeatsReductionReason).toBeUndefined();
    expect(onUpdated).toHaveBeenCalledOnce();
  });

  it('reconciles a stale bidder when a new frame arrives without a cohort notification', async () => {
    const client = {
      consts: { miningSlot: { sharedBidBudgetVersion: 1 } },
      queryMulti: vi.fn().mockResolvedValue(() => undefined),
      query: {
        miningSlot: {
          isNextSlotBiddingOpen: vi.fn().mockResolvedValue(true),
          nextFrameId: vi.fn().mockResolvedValue(539),
          auctionRulesStartAt: async () => 1,
        },
      },
    };
    const miningFrames = {
      events: createTypedEventEmitter<{
        'on-frame': (frame: { frameId: number; blockNumber: number; blockHash: string }) => void;
      }>(),
    };
    const history = new History({} as any, 537);
    vi.spyOn(history, 'getBidMaxima').mockResolvedValue({});
    history.maxSeatsInPlay = 10;
    history.maxSeatsReductionReason = 'insufficient-argon-balance';
    const autoBidder = new AutoBidder(
      {
        isProxy: false,
        pendingMiningBids: vi.fn().mockResolvedValue([]),
        client: { query: { miningSlot: {} } },
        registerKeys: vi.fn(),
      } as any,
      {
        prunedClientOrArchivePromise: Promise.resolve(client),
        events: createTypedEventEmitter(),
      } as any,
      history,
      {} as any,
      miningFrames as any,
    );
    const staleBidder = {
      isBiddingOpen: true,
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const createBidderParams = vi.fn().mockResolvedValue({ maxSeats: 0 });
    Object.assign(autoBidder, {
      biddingCalculator: {
        load: vi.fn(),
        unload: vi.fn(),
      },
      cohortBiddersByActivationFrameId: new Map([[537, staleBidder]]),
      nextCohortActivationFrameId: 537,
      createBidderParams,
    });

    await autoBidder.start('ws://argon-miner:9944');

    miningFrames.events.emit('on-frame', {
      frameId: 538,
      blockNumber: 876_000,
      blockHash: '0xframe538',
    });
    await (autoBidder as any).lifecycleQueue;

    expect(autoBidder.currentBidder).toBeUndefined();
    expect(staleBidder.stop).toHaveBeenCalledOnce();
    expect(createBidderParams).toHaveBeenCalledWith(539, expect.anything());
    expect(history.maxSeatsInPlay).toBe(0);
    expect(history.maxSeatsReductionReason).toBeUndefined();
  });
});

it('publishes funding identity separately from miner ownership in live bids', async () => {
  const registry = getOfflineRegistry();
  const client = runtimeClient({
    registry,
    query: {},
    at: async () => ({
      consts: {
        miningSlot: { bidIncrements: 10_000n, sharedBidBudgetVersion: 1 },
        balances: { existentialDeposit: 10_000n },
      },
      query: {
        miningSlot: {
          bidsForNextSlotCohort: async () =>
            registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
              { accountId: miners[0].address, externalFundingAccount: null, bid: 10_000n },
              { accountId: miners[1].address, externalFundingAccount: accountset.fundingAccountId, bid: 20_000n },
              { accountId: miners[2].address, externalFundingAccount: miners[0].address, bid: 30_000n },
            ]),
          pendingBids: { multi: async () => [] },
          standingBids: { multi: async () => [] },
          auctionAdmissionClosed: async () => true,
          isNextSlotBiddingOpen: async () => false,
        },
        system: {
          account: {
            multi: async (addresses: string[]) =>
              addresses.map(() =>
                registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free: 1_000_000n } }),
              ),
          },
        },
      },
    }),
  }) as unknown as ArgonClient;
  NetworkConfig.setNetwork('dev-docker');
  const blockWatch = new BlockWatch({ events: createTypedEventEmitter() } as MainchainClients);
  blockWatch.subscriptionClient = client;
  const header: IBlockHeaderInfo = {
    blockNumber: 100,
    author: '5SyntheticAuthor',
    blockHash: `0x${'64'.padStart(64, '0')}`,
    parentHash: `0x${'63'.padStart(64, '0')}`,
    blockTime: 6_000_000,
    tick: 100,
    frameId: 9,
    isFinalized: true,
  };
  blockWatch.latestHeaders.push(header);
  const frames = new MiningFrames({ events: createTypedEventEmitter() } as MainchainClients, blockWatch);
  const accountset = new Accountset({
    client,
    txSubmitter: new TxSigner(new Keyring({ type: 'sr25519' }).addFromUri('//Alice')),
    sessionMiniSecretOrMnemonic: 'test test test test test test test test test test test junk',
  });
  const accounts = accountset.getAccountsInRange([0]).map(account => ({ ...account, isRebid: false }));
  const bidder = new RangeCohortBidder(accountset, frames, 10, accounts, { minBid: 10_000n, maxBid: 1_000_000n });
  const miners = accountset.getAccountsInRange([0, 1, 2]);
  bidder.isBiddingOpen = false;
  try {
    // @ts-expect-error exercise the production current auction observer with only the chain mocked
    await bidder.onHeader(blockWatch.bestBlockHeader, true);
    expect(bidder.currentBids.bids.map(bid => ({ address: bid.address, fundingAddress: bid.fundingAddress }))).toEqual([
      { address: miners[0].address, fundingAddress: miners[0].address },
      { address: miners[1].address, fundingAddress: accountset.fundingAccountId },
      { address: miners[2].address, fundingAddress: miners[0].address },
    ]);
    const readArgonBlockNumbers = vi
      .spyOn(DockerStatus, 'getArgonBlockNumbers')
      .mockResolvedValue({ localNode: 100, mainNode: 100 });
    vi.spyOn(DockerStatus, 'getBitcoinBlockNumbers').mockResolvedValue({
      localNode: 100,
      mainNode: 100,
      localNodeBlockTime: 0,
    });
    const bot = Object.assign(Object.create(Bot.prototype) as Bot, {
      isReady: true,
      autobidder: { currentBidder: bidder },
      miningFrames: { currentFrameId: 9 },
      blockSync: {
        botStateFile: {
          get: async () => ({
            bidsLastModifiedAt: new Date(0),
            earningsLastModifiedAt: new Date(0),
            oldestFrameIdToSync: 9,
            lastProcessedBlockNumber: 100,
            lastProcessedBlockHash: header.blockHash,
            lastFinalizedProcessedBlockNumber: 100,
            lastFinalizedProcessedBlockHash: header.blockHash,
            syncProgress: 100,
            hasMiningBids: true,
            hasMiningSeats: false,
            currentTick: 100,
            currentFrameId: 9,
            finalizedFrameId: 9,
          }),
        },
        calculateSyncProgress: () => 100,
      },
      history: { getSubmittedBidCount: () => 0, maxSeatsInPlay: 0 },
      ethereumGatewayProverService: { state: () => undefined },
    });
    // The unchanged downstream transport decodes this additive service field through JsonExt.
    const received = JsonExt.parse<IBotState>(JsonExt.stringify(await bot.state()));
    expect(received.winningBids).toMatchObject([
      { address: miners[0].address, fundingAddress: miners[0].address, subAccountIndex: 0, microgonsPerSeat: 10_000n },
      { address: miners[1].address, fundingAddress: accountset.fundingAccountId, microgonsPerSeat: 20_000n },
      { address: miners[2].address, fundingAddress: miners[0].address, microgonsPerSeat: 30_000n },
    ]);
    const statusRead = createDeferred<Awaited<ReturnType<typeof DockerStatus.getArgonBlockNumbers>>>();
    readArgonBlockNumbers.mockReturnValueOnce(statusRead.promise);
    const inFlightState = bot.state();
    Object.assign(bot.autobidder, { currentBidder: undefined });
    Object.assign(bot.miningFrames, { currentFrameId: 10 });
    statusRead.resolve({ localNode: 100, mainNode: 100 });
    const beforeRollover = await inFlightState;
    expect(beforeRollover.currentFrameId).toBe(9);
    expect(beforeRollover.currentAuctionSeatCount).toBe(received.currentAuctionSeatCount);
    expect(beforeRollover.winningBids).toEqual(received.winningBids);
  } finally {
    await bidder.stop(false);
    blockWatch.destroy();
  }
});
