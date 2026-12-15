import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { createKeyringPair, Keyring, mnemonicGenerate } from '@argonprotocol/mainchain';
import { SKIP_E2E } from '@argonprotocol/testing';
import {
  Accountset,
  type ArgonClient,
  BotActivityType,
  getRange,
  MainchainClients,
  NetworkConfig,
  Mining,
  MiningFrames,
  RangeCohortBidder,
  TransactionEvents,
  type IMiningBidTransaction,
  type TxResult,
  TxSubmitter,
} from '@argonprotocol/apps-core';
import { integrationAccountUri } from '@argonprotocol/apps-core/__test__/integrationNetwork.ts';
import { waitFor } from '@argonprotocol/apps-core/__test__/helpers/waitFor.ts';
import type { IBotActivityBidsSubmitted } from '@argonprotocol/apps-core/src/interfaces/IHistoryFile.ts';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { sudoFundWallet } from '@argonprotocol/apps-core/__test__/helpers/sudoFundWallet.ts';
import type { ICohortBidCapacity } from '@argonprotocol/apps-core/src/CohortBidderBase.ts';
import { History } from '../src/History.ts';
import { Storage } from '../src/Storage.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { startArgonTestNetwork } from '@argonprotocol/apps-core/__test__/startArgonTestNetwork.ts';
import Path from 'node:path';
import { sudoSubmitAndFinalize } from '@argonprotocol/apps-core/__test__/helpers/mainchain.ts';

describe.skipIf(SKIP_E2E)('Range cohort bidder', { tags: ['isolated-argon-network'] }, () => {
  const fundingAccount = new Keyring({ type: 'sr25519' }).addFromUri(
    integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, 'funded'),
  );
  const sessionMiniSecretOrMnemonic = mnemonicGenerate();
  const rivalAccount = fundingAccount.derive('//rival');
  const bidders: RangeCohortBidder[] = [];
  let network: Awaited<ReturnType<typeof startArgonTestNetwork>>;
  let clients: MainchainClients;
  let frames: MiningFrames;
  let client: ArgonClient;
  let accountset: Accountset;
  let rival: Accountset;

  beforeAll(async () => {
    const setupStartedAt = Date.now();
    // Empty bootstrap frames count every compute block. Allow a delayed commit/reveal retry,
    // finality, and the competing batch to fit in the same auction.
    network = await startArgonTestNetwork(`range-bidder-${randomUUID()}`, {
      ticksBetweenSlots: 40,
      runtimeWasmPath: process.env.ARGON_TEST_RUNTIME_WASM,
      profiles: ['bob', 'price-oracle'],
      registerTeardown: false,
    });
    console.info(`[Range cohort bidder] Network ready after ${Date.now() - setupStartedAt}ms`);

    const fundingStartedAt = Date.now();
    clients = new MainchainClients(network.archiveUrl, () => false);
    client = await clients.get(false);
    const miningSlot = client.consts.miningSlot;
    console.info('[Range cohort bidder] Runtime capability', {
      specVersion: client.runtimeVersion.specVersion,
      sharedBidBudget: 'sharedBidBudgetVersion' in miningSlot ? miningSlot.sharedBidBudgetVersion : undefined,
    });
    NetworkConfig.setNetwork('dev-docker');
    await NetworkConfig.updateConfig(client);
    NetworkConfig.setRuntimeOverride('dev-docker', network.networkConfigOverride);
    await sudoFundWallet({
      client,
      address: fundingAccount.address,
      microgons: 500_000_000n,
      micronots: (await client.query.miningSlot.argonotsPerMiningSeat()) * BigInt(client.consts.mint.maxPossibleMiners),
    });
    frames = new MiningFrames(clients);
    accountset = new Accountset({
      client,
      txSubmitter: fundingAccount,
      subaccountRange: getRange(0, 49),
      sessionMiniSecretOrMnemonic,
    });

    rival = new Accountset({
      client,
      txSubmitter: rivalAccount,
      subaccountRange: getRange(0, 49),
      sessionMiniSecretOrMnemonic: mnemonicGenerate(),
    });
    await sudoFundWallet({
      client,
      address: rivalAccount.address,
      microgons: 100_000_000n,
      micronots: (await client.query.miningSlot.argonotsPerMiningSeat()) * BigInt(client.consts.mint.maxPossibleMiners),
    });

    console.info(`[Range cohort bidder] Accounts funded after ${Date.now() - fundingStartedAt}ms`);

    const keyRegistrationStartedAt = Date.now();
    await accountset.registerKeys(network.archiveUrl);
    await rival.registerKeys(network.archiveUrl);
    console.info(`[Range cohort bidder] Keys registered after ${Date.now() - keyRegistrationStartedAt}ms`);

    const framesStartedAt = Date.now();
    await frames.load();
    console.info(`[Range cohort bidder] Frames loaded after ${Date.now() - framesStartedAt}ms`);
  }, 5 * 60_000);

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await Promise.allSettled(bidders.map(bidder => bidder.stop(false)));
    await frames?.stop();
    await clients?.disconnect();
    await network?.stop();
  });

  it('keeps high maximums while adding seats and funds survivors after prices rise', async () => {
    const miningSlot = client.consts.miningSlot;
    expect('sharedBidBudgetVersion' in miningSlot && miningSlot.sharedBidBudgetVersion).toBe(1);
    const funding = fundingAccount.derive('//shared-wallet');
    const accounts = new Accountset({
      client,
      txSubmitter: funding,
      subaccountRange: getRange(0, 7),
      sessionMiniSecretOrMnemonic,
    });
    const stake = await client.query.miningSlot.argonotsPerMiningSeat();
    await sudoFundWallet({
      client,
      address: funding.address,
      microgons: 100_000_000n,
      micronots: stake * BigInt(client.consts.mint.maxPossibleMiners),
    });
    await accounts.registerKeys(network.archiveUrl);
    await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(rival.fundingAccountId, 1_000_000_000n));
    const frameId = await prepareNextAuction();
    const seats = await accounts.getAvailableMinerAccounts(4);
    expect(seats).toHaveLength(4);
    const addresses = new Set(seats.map(seat => seat.address));
    const maximum = 10_000_000n;
    const opening = 1_000_000n;
    const initial = await accounts.createMiningBidTx({
      subaccounts: seats.slice(0, 3),
      bidAmount: opening,
      maxBid: maximum,
      frameId,
    });
    const committed = await initial.submit({ useLatestNonce: true, tip: 600_000n });
    await committed.waitForInFirstBlock;
    expect(committed.extrinsicError).toBeUndefined();
    const reveal = await accounts.createMiningBidMaxTx({
      bids: seats.slice(0, 3).map(({ address }) => ({
        address,
        maxBid: maximum,
        salt: accounts.miningBidCommitment({ address, bidAmount: opening, maxBid: maximum, frameId }).salt,
      })),
      frameId,
    });
    const revealed = await reveal.submit({ useLatestNonce: true, tip: 600_000n });
    // Continue setup after inclusion; the four-maxima snapshot below verifies finalization.
    await revealed.waitForInFirstBlock;
    expect(revealed.extrinsicError).toBeUndefined();
    await waitFor(
      30_000,
      'three canonical shared-wallet bids',
      async () =>
        (await client.query.miningSlot.bidsForNextSlotCohort()).filter(bid => addresses.has(bid.accountId)).length ===
        3,
    );
    await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(funding.address, 15_000_000n));
    const bidder = new RangeCohortBidder(accounts, frames, frameId, seats, {
      minBid: opening,
      maxBid: maximum,
      maxSeats: 4,
      tipPerTransaction: 600_000n,
    });
    bidders.push(bidder);
    try {
      await bidder.start();
      await waitFor(45_000, 'four winning shared-wallet seats', () => bidder.myWinningBids.length === 4);
      const beforeSnapshot = await waitFor(30_000, 'all four finalized high standing maximums', async () => {
        const hash = await client.rpc.chain.getFinalizedHead();
        const api = runtimeClient(await client.at(hash));
        const standing = await api.query.miningSlot.standingBids.multi(seats.map(seat => seat.address));
        if (standing.every(bid => bid?.max === maximum)) return { hash, api };
      });
      await bidder.stop(false);
      const before = await beforeSnapshot.api.query.miningSlot.bidsForNextSlotCohort();
      const paid = before.filter(bid => addresses.has(bid.accountId)).reduce((sum, bid) => sum + bid.bid, 0n);
      const balanceBefore = await beforeSnapshot.api.query.system.account(funding.address);
      const availableBefore = Mining.availableBidBalance(balanceBefore, client.consts.balances.existentialDeposit);
      const stakeBefore = (await beforeSnapshot.api.query.ownership.account(funding.address)).free;
      const budget = availableBefore + paid;
      const increment = client.consts.miningSlot.bidIncrements;
      const higherPrice = (budget / 3n / increment) * increment - increment;
      expect(higherPrice).toBeLessThan(maximum);
      const cohort = await client.query.miningSlot.nextCohortSize();
      const competingSeats = await rival.getAvailableMinerAccounts(cohort - 2);
      const competition = await rival.createMiningBidTx({
        subaccounts: competingSeats,
        bidAmount: higherPrice,
        frameId,
      });
      const competed = await competition.submit({ useLatestNonce: true, tip: 600_000n });
      await competed.waitForFinalizedBlock;
      expect(competed.extrinsicError).toBeUndefined();
      const afterSnapshot = await waitFor(30_000, 'three finalized affordable shared-wallet survivors', async () => {
        const hash = await client.rpc.chain.getFinalizedHead();
        const api = runtimeClient(await client.at(hash));
        const winners = await api.query.miningSlot.bidsForNextSlotCohort();
        if (winners.filter(bid => addresses.has(bid.accountId)).length === 3) return { hash, api, winners };
      });
      const { winners, api: afterApi } = afterSnapshot;
      const ours = winners.filter(bid => addresses.has(bid.accountId));
      expect(ours.every(bid => bid.bid > opening)).toBe(true);
      const previousPaid = new Map(before.map(bid => [bid.accountId, bid.bid]));
      const increases = ours.reduce((sum, bid) => sum + bid.bid - previousPaid.get(bid.accountId)!, 0n);
      expect(increases).toBeGreaterThan(availableBefore);
      const standing = await afterApi.query.miningSlot.standingBids.multi(ours.map(bid => bid.accountId));
      expect(standing.every(bid => bid?.max === maximum)).toBe(true);
      const beforeHeight = (await client.rpc.chain.getHeader(beforeSnapshot.hash)).number.toNumber();
      const afterHeight = (await client.rpc.chain.getHeader(afterSnapshot.hash)).number.toNumber();
      let fees = 0n;
      let dust = 0n;
      // Repricing can reap a sub-deposit remainder; reconcile actual finalized debits.
      for (let height = beforeHeight + 1; height <= afterHeight; height += 1) {
        const api = runtimeClient(await client.at(await client.rpc.chain.getBlockHash(height)));
        for (const { event } of await api.query.system.events()) {
          if (
            event.section === 'transactionPayment' &&
            event.method === 'TransactionFeePaid' &&
            event.data.who === funding.address
          ) {
            fees += event.data.actualFee;
          }
          if (event.section === 'balances' && event.method === 'DustLost' && event.data.account === funding.address) {
            dust += event.data.amount;
          }
        }
      }
      const balanceAfter = await afterApi.query.system.account(funding.address);
      expect(balanceAfter.data.free + ours.reduce((sum, bid) => sum + bid.bid, 0n)).toBe(
        balanceBefore.data.free + paid - fees - dust,
      );
      expect((await afterApi.query.ownership.account(funding.address)).free).toBe(stakeBefore + stake);
      expect(winners).toHaveLength(cohort);
    } finally {
      await bidder.stop(false);
    }
  }, 300_000);

  it('publishes all six batch seats in the submission block before revealing their maxima', async () => {
    const batchFunding = fundingAccount.derive('//batch-pricing');
    const batchRivalFunding = rivalAccount.derive('//batch-pricing');
    const batchAccounts = new Accountset({
      client,
      txSubmitter: batchFunding,
      subaccountRange: getRange(0, 6),
      sessionMiniSecretOrMnemonic: mnemonicGenerate(),
    });
    const batchRival = new Accountset({
      client,
      txSubmitter: batchRivalFunding,
      subaccountRange: getRange(0, client.consts.mint.maxPossibleMiners),
      sessionMiniSecretOrMnemonic: mnemonicGenerate(),
    });
    const batchFunders = [batchFunding, batchRivalFunding];
    for (const account of batchFunders) {
      await sudoFundWallet({
        client,
        address: account.address,
        microgons: 100_000_000n,
        micronots:
          (await client.query.miningSlot.argonotsPerMiningSeat()) * BigInt(client.consts.mint.maxPossibleMiners),
      });
    }
    await batchAccounts.registerKeys(network.archiveUrl);
    await batchRival.registerKeys(network.archiveUrl);
    const frameId = await prepareNextAuction();
    expect(await client.query.miningSlot.liveAuctionStartAt()).toBeLessThanOrEqual(frameId);
    const cohortSize = await client.query.miningSlot.nextCohortSize();
    expect(cohortSize).toBeGreaterThanOrEqual(6);
    // The previous auction can raise collateral as this frame starts.
    const requiredStake = (await client.query.miningSlot.argonotsPerMiningSeat()) * BigInt(cohortSize);
    const balances = await client.query.ownership.account.multi(batchFunders.map(account => account.address));
    const topups = [];
    for (const [index, account] of batchFunders.entries()) {
      if (balances[index].free >= requiredStake) continue;
      topups.push(client.tx.ownership.forceSetBalance(account.address, requiredStake));
    }
    if (topups.length) await sudoSubmitAndFinalize(client, client.tx.utility.batchAll(topups));
    const rivals = await batchRival.getAvailableMinerAccounts(cohortSize);
    const keys = batchRival.keys();
    const rivalBids = new TxSubmitter(
      client,
      client.tx.utility.batch(
        rivals.map(({ address }, index) =>
          Mining.createBidTx(client, {
            address,
            frameId,
            bidAmount: index < 6 ? BigInt(index + 1) * 100_000n : 2_000_000n,
            keys: { grandpa: keys.gran.rawPublicKey, blockSealAuthority: keys.seal.rawPublicKey },
          }),
        ),
      ),
      batchRival.txSigner,
    );
    const seeded = await rivalBids.submit({ useLatestNonce: true, tip: 600_000n });
    await seeded.waitForFinalizedBlock;
    expect(seeded.extrinsicError).toBeUndefined();
    expect(await client.query.miningSlot.bidsForNextSlotCohort()).toHaveLength(cohortSize);

    const seats = await batchAccounts.getAvailableMinerAccounts(6);
    expect(seats).toHaveLength(6);
    const addresses = new Set(seats.map(seat => seat.address));
    const publishedWinningBlocks: number[] = [];
    const bidder = new RangeCohortBidder(
      batchAccounts,
      frames,
      frameId,
      seats,
      {
        minBid: 0n,
        maxBid: 1_000_000n,
        maxSeats: 6,
        tipPerTransaction: 600_000n,
      },
      {
        onBidsUpdated: ({ bids, atBlockNumber }) => {
          if (bids.filter(bid => addresses.has(bid.address)).length === 6) publishedWinningBlocks.push(atBlockNumber);
        },
      },
    );
    bidders.push(bidder);
    try {
      await bidder.start();
      const commitment = await waitFor(30_000, 'batch inclusion', () => {
        const result = bidder.pendingBidTxResult;
        if (result?.blockHash && result.blockNumber !== undefined) return result;
      });
      const inclusionBlock = commitment.blockNumber!;
      const included = runtimeClient(await client.at(commitment.blockHash!));
      const [pending, winners] = await Promise.all([
        included.query.miningSlot.pendingBids.multi(seats.map(seat => seat.address)),
        included.query.miningSlot.bidsForNextSlotCohort(),
      ]);
      expect(pending).toHaveLength(6);
      for (const bid of pending ?? []) {
        expect(bid).toMatchObject({
          block: inclusionBlock,
          max: null,
          bid: 600_000n + client.consts.miningSlot.bidIncrements,
        });
        expect(bid?.maxHash).not.toBeNull();
      }
      expect(
        winners
          .filter(winner => addresses.has(winner.accountId))
          .map(winner => winner.accountId)
          .sort(),
      ).toEqual([...addresses].sort());
      await waitFor(10_000, 'six published winners before reveal', () =>
        publishedWinningBlocks.some(block => block >= inclusionBlock && block < inclusionBlock + 3),
      );
      await commitment.waitForFinalizedBlock;
      expect(commitment.extrinsicError).toBeUndefined();
    } finally {
      await bidder.stop(false);
    }
  }, 360_000);

  it.for([
    { outcome: 'wins at the clearing price', rivalBid: 400_000n },
    { outcome: 'loses above its ceiling', rivalBid: 2_000_000n },
  ])('$outcome', { timeout: 360_000 }, async ({ rivalBid }) => {
    const frameId = await prepareNextAuction();
    const cohortSize = await client.query.miningSlot.nextCohortSize();
    expect(cohortSize).toBeGreaterThan(1);
    const seats = await accountset.getAvailableMinerAccounts(1);
    const rivalSeats = await rival.getAvailableMinerAccounts(cohortSize);
    expect(seats).toHaveLength(1);
    expect(rivalSeats).toHaveLength(cohortSize);

    await Mining.assertRangeBidding(client, frameId);

    const capacities: ICohortBidCapacity[] = [];
    const bidder = new RangeCohortBidder(
      accountset,
      frames,
      frameId,
      seats,
      { minBid: 0n, maxBid: 1_000_000n, tipPerTransaction: 600_000n },
      { onBidParamsAdjusted: capacity => capacities.push(capacity) },
    );
    bidders.push(bidder);

    // Reproduce an RPC response arriving after the next block. The previous bidder cancelled
    // these valid bids because the queried block was no longer the best block.
    const at = client.raw.at.bind(client.raw);
    vi.spyOn(client.raw, 'at').mockImplementation(async (...args) => {
      const api = await at(...args);
      const pendingBids = api.query.miningSlot.pendingBids.multi;
      if (!vi.isMockFunction(pendingBids)) {
        vi.spyOn(api.query.miningSlot.pendingBids, 'multi').mockImplementation(
          new Proxy(pendingBids, {
            async apply(readPending, receiver, queryArgs: [unknown[], ...unknown[]]): Promise<unknown> {
              // Preserve the native callback overload; this scenario delays promise-based reads.
              if (queryArgs.length > 1) return Reflect.apply(readPending, receiver, queryArgs);

              const height = frames.blockWatch.bestBlockHeader.blockNumber;
              const result = await readPending(queryArgs[0]);
              const hasUnrevealedBid = result.some(entry => {
                const bid = entry.unwrapOr(null);
                return bid?.miner.toString() === seats[0].address && bid.max.isNone;
              });
              // Delay the full auction observation, leaving the final per-bid revalidation native.
              if (hasUnrevealedBid && queryArgs[0].length === Object.keys(accountset.subAccountsByAddress).length) {
                await waitFor(10_000, 'canonical head to advance during pending bid read', () => {
                  return frames.blockWatch.bestBlockHeader.blockNumber > height;
                });
              }
              return result;
            },
          }),
        );
      }
      // Logged snapshot proxies can differ while sharing the same underlying query.
      const nextFrameId = api.query.miningSlot.nextFrameId;
      if (!vi.isMockFunction(nextFrameId)) {
        vi.spyOn(api.query.miningSlot, 'nextFrameId').mockImplementation(async (...queryArgs) => {
          const height = frames.blockWatch.bestBlockHeader.blockNumber;
          const result = await nextFrameId(...queryArgs);
          // Delay delivery of the real response; keep the data from the originally queried block.
          await waitFor(10_000, 'canonical head to advance during preflight', () => {
            return frames.blockWatch.bestBlockHeader.blockNumber > height;
          });
          return result;
        });
      }
      return api;
    });

    await bidder.start();
    const established = await waitFor(45_000, 'finalized standing range ceiling', async () => {
      const hash = await client.rpc.chain.getFinalizedHead();
      const api = runtimeClient(await client.at(hash));
      const standing = await api.query.miningSlot.standingBids(seats[0].address);
      if (standing?.max !== 1_000_000n) return;
      const header = await client.rpc.chain.getHeader(hash);
      return { api, blockNumber: header.number.toNumber() };
    });

    // Once the ceiling is established, competition must change price without another bid from us.
    expect(await established.api.query.miningSlot.bidsForNextSlotCohort()).toMatchObject([
      { accountId: seats[0].address, bid: 0n },
    ]);
    expect(await established.api.query.miningSlot.standingBids(seats[0].address)).toMatchObject({
      max: 1_000_000n,
      fixed: false,
    });

    const challenge = await rival.createMiningBidTx({ bidAmount: rivalBid, frameId, subaccounts: rivalSeats });
    const challengeResult = await challenge.submit({ useLatestNonce: true, tip: 600_000n });
    await challengeResult.waitForFinalizedBlock;
    expect(challengeResult.extrinsicError).toBeUndefined();
    await waitFor(30_000, 'rival batch settlement', async () => {
      return (await client.query.miningSlot.pendingBids(rivalSeats[0].address)) === null;
    });

    const expectedPrice = rivalBid + client.consts.miningSlot.bidIncrements;
    if (rivalBid < bidder.options.maxBid) {
      await waitFor(30_000, 'published automatic price increase', () => {
        return (
          bidder.myWinningBids.length === seats.length &&
          bidder.myWinningBids.every(bid => bid.bidMicrogons === expectedPrice)
        );
      });
    } else {
      await waitFor(30_000, 'bidder to stop at its ceiling', () => {
        return capacities.some(capacity => capacity.maxSeats === 0 && capacity.reason === 'max-bid-too-low');
      });
    }

    const winners = await bidder.stop(true);
    const finalized = await client.at(await client.rpc.chain.getFinalizedHead());
    const cohort = await finalized.query.miningSlot.minersByCohort(frameId);
    let expectedMiners = rivalSeats.map(seat => seat.address);
    if (rivalBid < bidder.options.maxBid) {
      expectedMiners = [seats[0].address, ...rivalSeats.slice(0, cohortSize - 1).map(seat => seat.address)];
      expect(winners.map(winner => winner.address).sort()).toEqual(seats.map(seat => seat.address).sort());
      for (const winner of winners) expect(winner.bidMicrogons).toBe(expectedPrice);
    } else {
      expect(winners).toEqual([]);
    }
    expect(cohort?.map(miner => miner.accountId).sort()).toEqual(expectedMiners.sort());
    for (const miner of cohort ?? []) {
      if (bidder.myAddresses.has(miner.accountId)) expect(miner.bid).toBe(expectedPrice);
      else expect(miner.bid).toBe(rivalBid);
    }

    const finalizedHeight = frames.blockWatch.finalizedBlockHeader.blockNumber;
    const committedMiners: string[] = [];
    const revealedMiners: string[] = [];
    for (let height = established.blockNumber + 1; height <= finalizedHeight; height += 1) {
      const hash = await client.rpc.chain.getBlockHash(height);
      const api = await client.raw.at(hash);
      for (const { event } of await api.query.system.events()) {
        if (
          client.events.miningSlot.BidCommitted.is(event) &&
          bidder.myAddresses.has(event.data.accountId.toString())
        ) {
          committedMiners.push(event.data.accountId.toString());
        }
        if (client.events.miningSlot.BidRevealed.is(event) && bidder.myAddresses.has(event.data.accountId.toString())) {
          revealedMiners.push(event.data.accountId.toString());
        }
      }
    }
    expect(committedMiners).toEqual([]);
    expect(revealedMiners).toEqual([]);
  });

  it('raises an existing bid to a custom low after funding and a transport retry, preserving its ceiling and collateral', async () => {
    const funding = fundingAccount.derive('//custom-low');
    const accounts = new Accountset({
      client,
      txSubmitter: funding,
      subaccountRange: getRange(0, 1),
      sessionMiniSecretOrMnemonic,
    });
    await sudoFundWallet({
      client,
      address: funding.address,
      microgons: 500_000_000n,
      micronots: await client.query.miningSlot.argonotsPerMiningSeat(),
    });
    await accounts.registerKeys(network.archiveUrl);
    const frameId = await prepareNextAuction();
    const seats = await accounts.getAvailableMinerAccounts(1);
    expect(seats).toHaveLength(1);
    const directory = await mkdtemp(Path.join(tmpdir(), 'range-bid-custom-low-'));
    const storage = new Storage(directory);
    const history = new History(storage, frameId);
    const maximum = 1_000_000n;
    const floor = 150_000n;
    let capacity: ICohortBidCapacity | undefined;
    const callbacks = {
      loadBidMaxima: () => history.getBidMaxima(frameId),
      onBidMaximaPrepared: (maxima: Record<string, bigint>) => history.saveBidMaxima(frameId, maxima),
      onBidParamsAdjusted: (value: ICohortBidCapacity) => (capacity = value),
      onBidsSubmitted: (submission: Omit<Parameters<History['handleBidsSubmitted']>[0], 'frameId'>) =>
        history.handleBidsSubmitted({ ...submission, frameId }),
    };
    const initial = new RangeCohortBidder(
      accounts,
      frames,
      frameId,
      seats,
      { minBid: 10_000n, maxBid: maximum, maxSeats: 1, tipPerTransaction: 600_000n },
      callbacks,
    );
    bidders.push(initial);
    try {
      await initial.start();
      await waitFor(30_000, 'settled initial automatic bid', async () => {
        return (await client.query.miningSlot.standingBids(seats[0].address))?.max === maximum;
      });
      await initial.stop(false);
      const before = (await client.query.miningSlot.bidsForNextSlotCohort()).find(
        bid => bid.accountId === seats[0].address,
      )!;
      expect(before.bid).toBe(10_000n);
      const staked = (await client.query.ownership.account(funding.address)).reserved;
      const maxima = await history.getBidMaxima(frameId);
      await sudoFundWallet({
        client,
        address: funding.address,
        microgons: client.consts.balances.existentialDeposit,
        micronots: 0n,
      });
      const raised = new RangeCohortBidder(
        accounts,
        frames,
        frameId,
        seats,
        { minBid: floor, maxBid: maximum, maxSeats: 1, tipPerTransaction: 600_000n },
        callbacks,
      );
      bidders.push(raised);
      await raised.start();
      await waitFor(30_000, 'funding shortfall with the original seat retained', () => {
        return (
          capacity?.reason === 'insufficient-argon-balance' && raised.myWinningBids[0]?.bidMicrogons === before.bid
        );
      });
      expect(raised.bidsAttempted).toBe(0);

      // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with its original receiver below
      const submitSigned = TxSubmitter.prototype.submitSigned;
      let transportFailed = false;
      vi.spyOn(TxSubmitter.prototype, 'submitSigned').mockImplementation(function (this: TxSubmitter, ...args) {
        if (this.address === funding.address && !transportFailed) {
          transportFailed = true;
          return Promise.reject(new Error('Temporary custom-low transport failure'));
        }
        return submitSigned.apply(this, args);
      });
      await sudoFundWallet({ client, address: funding.address, microgons: 10_000_000n, micronots: 0n });
      await waitFor(45_000, 'raised existing bid after funding and retry', () => {
        return raised.myWinningBids[0]?.bidMicrogons === floor && !raised.isBidInProgress;
      });
      expect(transportFailed).toBe(true);
      const standing = (await client.query.miningSlot.standingBids(seats[0].address))!;
      expect(standing.max).toBe(maximum);
      expect(standing.fixed).toBe(false);
      expect(await client.query.miningSlot.pendingBids(seats[0].address)).toBeNull();
      expect(await history.getBidMaxima(frameId)).toEqual(maxima);
      expect(await client.query.ownership.account(funding.address)).toMatchObject({ free: 0n, reserved: staked });
      expect(raised.myWinningBids.map(bid => bid.address)).toEqual([seats[0].address]);
      expect(raised.bidsAttempted).toBe(1);
      await waitFor(30_000, 'persisted custom-low increase and its fee', async () => {
        const saved = await storage.historyFile(frameId).get();
        return saved.activities.some(
          activity =>
            activity.type === BotActivityType.BidsSubmitted &&
            activity.data.microgonsPerSeat === floor &&
            activity.data.maxMicrogonsPerSeat === maximum &&
            activity.data.submittedCount === 1 &&
            activity.data.txFeePlusTip > 0n,
        );
      });
      const after = await client.query.system.account(funding.address);
      expect(after.data.free).toBe(10_000_000n - (floor - before.bid) - raised.txFees);
      raised.updateBiddingOptions({ minBid: 0n, maxBid: maximum, maxSeats: 1, tipPerTransaction: 600_000n }, seats);
      await waitFor(30_000, 'automatic pricing resumes without reducing the paid bid', () => {
        return raised.auctionSnapshot?.minimumBid === 0n && !raised.isBidInProgress;
      });
      expect(raised.myWinningBids[0]?.bidMicrogons).toBe(floor);
      expect(raised.bidsAttempted).toBe(1);
    } finally {
      await Promise.allSettled(bidders.map(bidder => bidder.stop(false)));
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 300_000);

  // Account setup, a fresh auction, and its finalized activation share the overall deadline.
  it('updates a standing maximum without changing its paid bid or collateral', async () => {
    // This account has no active seat, so mining rewards cannot replenish its zero free stake.
    const renewalFunding = fundingAccount.derive('//ceiling-update');
    const renewalAccountset = new Accountset({
      client,
      txSubmitter: renewalFunding,
      subaccountRange: getRange(0, 49),
      sessionMiniSecretOrMnemonic,
    });
    await sudoFundWallet({
      client,
      address: renewalFunding.address,
      microgons: 500_000_000n,
      micronots: (await client.query.miningSlot.argonotsPerMiningSeat()) * BigInt(client.consts.mint.maxPossibleMiners),
    });
    await renewalAccountset.registerKeys(network.archiveUrl);
    const frameId = await prepareNextAuction();
    const seats = await renewalAccountset.getAvailableMinerAccounts(1);
    expect(seats).toHaveLength(1);
    await Mining.assertRangeBidding(client, frameId);

    const directory = await mkdtemp(Path.join(tmpdir(), 'range-bid-renewal-'));
    const storage = new Storage(directory);
    const history = new History(storage, frameId);
    const callbacks = {
      loadBidMaxima: () => history.getBidMaxima(frameId),
      onBidMaximaPrepared: (maxima: Record<string, bigint>) => history.saveBidMaxima(frameId, maxima),
      onBidsSubmitted: (submission: Omit<Parameters<History['handleBidsSubmitted']>[0], 'frameId'>) =>
        history.handleBidsSubmitted({ ...submission, frameId }),
    };
    const initial = new RangeCohortBidder(
      renewalAccountset,
      frames,
      frameId,
      seats,
      {
        minBid: 10_000n,
        maxBid: 1_000_000n,
        tipPerTransaction: 600_000n,
      },
      callbacks,
    );
    bidders.push(initial);

    try {
      await initial.start();
      await waitFor(30_000, 'initial standing ceiling', async () => {
        return (await client.query.miningSlot.standingBids(seats[0].address))?.max === 1_000_000n;
      });
      await initial.stop(false);

      const maxBid = 1_500_000n;
      const update = new TxSubmitter(
        client,
        client.tx.utility.batch([client.tx.miningSlot.bidMax(maxBid, null, seats[0].address, frameId)]),
        renewalAccountset.txSigner,
      );
      const tip = 600_000n;
      const fees = (await update.feeEstimate(tip)) + tip;
      const currentBid = (await client.query.miningSlot.bidsForNextSlotCohort()).find(
        bid => bid.accountId === seats[0].address,
      )!;
      const staked = (await client.query.ownership.account(renewalFunding.address)).reserved;
      const preparedMaxima = await history.getBidMaxima(frameId);
      await sudoFundWallet({
        client,
        address: renewalFunding.address,
        microgons: maxBid - currentBid.bid + fees + client.consts.balances.existentialDeposit + 5_000_000n,
        micronots: 0n,
      });
      expect((await client.query.ownership.account(renewalFunding.address)).reserved).toBe(staked);

      const increased = new RangeCohortBidder(
        renewalAccountset,
        frames,
        frameId,
        seats,
        {
          minBid: 10_000n,
          maxBid,
          tipPerTransaction: tip,
        },
        callbacks,
      );
      bidders.push(increased);
      // The next header must retry a transport failure without replacing the standing bid.
      vi.spyOn(TxSubmitter.prototype, 'submitSigned').mockRejectedValueOnce(
        new Error('Temporary bid transport failure'),
      );
      await increased.start();
      await waitFor(30_000, 'increased standing ceiling without new collateral', async () => {
        return (await client.query.miningSlot.standingBids(seats[0].address))?.max === maxBid;
      });
      expect((await client.query.ownership.account(renewalFunding.address)).free).toBe(0n);
      expect((await client.query.ownership.account(renewalFunding.address)).reserved).toBe(staked);
      const updatedBid = (await client.query.miningSlot.bidsForNextSlotCohort()).find(
        bid => bid.accountId === seats[0].address,
      )!;
      expect(updatedBid.bid).toBe(currentBid.bid);
      expect(await client.query.miningSlot.pendingBids(seats[0].address)).toBeNull();
      expect(await history.getBidMaxima(frameId)).toEqual(preparedMaxima);
      expect(increased.bidsAttempted).toBe(1);
      await waitFor(30_000, 'persisted maximum update', async () => {
        const saved = await storage.historyFile(frameId).get();
        return Mining.summarizeBidHistory(saved)?.maximumMicrogons === maxBid;
      });
      const saved = await storage.historyFile(frameId).get();
      expect(saved.activities).toContainEqual(
        expect.objectContaining({
          type: 'BidsSubmitted',
          data: expect.objectContaining({
            kind: 'maximum',
            microgonsPerSeat: currentBid.bid,
            maxMicrogonsPerSeat: maxBid,
            submittedCount: 1,
          }),
        }),
      );
      await increased.stop(false);

      expect(await client.query.miningSlot.auctionAdmissionClosed()).toBe(false);
      const lowered = new RangeCohortBidder(
        renewalAccountset,
        frames,
        frameId,
        seats,
        {
          minBid: 10_000n,
          maxBid: 500_000n,
          tipPerTransaction: tip,
        },
        callbacks,
      );
      bidders.push(lowered);
      await lowered.start();
      await waitFor(30_000, 'lowered standing ceiling', async () => {
        return (await client.query.miningSlot.standingBids(seats[0].address))?.max === 500_000n;
      });
      await waitFor(30_000, 'persisted lower maximum with no pending update', async () => {
        const saved = await storage.historyFile(frameId).get();
        return (
          saved.activities.some(
            activity =>
              activity.type === BotActivityType.BidsSubmitted &&
              activity.data.kind === 'maximum' &&
              activity.data.microgonsPerSeat === currentBid.bid &&
              activity.data.maxMicrogonsPerSeat === 500_000n,
          ) && !lowered.isBidInProgress
        );
      });
      expect(lowered.bidsAttempted).toBe(1);

      lowered.updateBiddingOptions({ minBid: 10_000n, maxBid: 0n, tipPerTransaction: tip }, seats);
      await waitFor(30_000, 'standing ceiling clamped to the current paid bid', async () => {
        return (await client.query.miningSlot.standingBids(seats[0].address))?.max === currentBid.bid;
      });
      await waitFor(30_000, 'persisted paid floor with no pending update', async () => {
        const saved = await storage.historyFile(frameId).get();
        return (
          saved.activities.some(
            activity =>
              activity.type === BotActivityType.BidsSubmitted &&
              activity.data.kind === 'maximum' &&
              activity.data.microgonsPerSeat === currentBid.bid &&
              activity.data.maxMicrogonsPerSeat === currentBid.bid,
          ) && !lowered.isBidInProgress
        );
      });
      expect(
        (await client.query.miningSlot.bidsForNextSlotCohort()).find(bid => bid.accountId === seats[0].address)?.bid,
      ).toBe(currentBid.bid);
      expect((await client.query.ownership.account(renewalFunding.address)).reserved).toBe(staked);
      expect(await client.query.miningSlot.pendingBids(seats[0].address)).toBeNull();
      expect(await history.getBidMaxima(frameId)).toEqual(preparedMaxima);
      const winners = await lowered.stop(true);
      expect(lowered.bidsAttempted).toBe(2);
      expect(winners.map(winner => winner.address)).toEqual([seats[0].address]);
    } finally {
      await Promise.allSettled(bidders.map(bidder => bidder.stop(false)));
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 300_000);

  it('reveals the original maximum after restart with a lower ceiling and no new seat goal', async () => {
    const funding = fundingAccount.derive('//affordable-restart');
    const accounts = new Accountset({
      client,
      txSubmitter: funding,
      subaccountRange: getRange(0, 49),
      sessionMiniSecretOrMnemonic,
    });
    await sudoFundWallet({
      client,
      address: funding.address,
      microgons: 50_000_000n,
      micronots: (await client.query.miningSlot.argonotsPerMiningSeat()) * BigInt(client.consts.mint.maxPossibleMiners),
    });
    await accounts.registerKeys(network.archiveUrl);
    await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(funding.address, 6_000_000n));
    const frameId = await prepareNextAuction();
    await Mining.assertRangeBidding(client, frameId);
    const seats = await accounts.getAvailableMinerAccounts(1);
    expect(seats).toHaveLength(1);

    const directory = await mkdtemp(Path.join(tmpdir(), 'range-bid-restart-'));
    const storage = new Storage(directory);
    const history = new History(storage, frameId);
    const initial = new RangeCohortBidder(
      accounts,
      frames,
      frameId,
      seats,
      { minBid: 10_000n, maxBid: 10_000_000n, tipPerTransaction: 600_000n },
      {
        loadBidMaxima: () => history.getBidMaxima(frameId),
        onBidMaximaPrepared: maxima => history.saveBidMaxima(frameId, maxima),
      },
    );
    bidders.push(initial);
    let restoredStorage: Storage | undefined;

    try {
      await initial.start();
      const commitment = await waitFor(30_000, 'affordable bid commitment', async () => initial.pendingBidTxResult);
      await initial.stop(false);
      await commitment.waitForInFirstBlock;
      expect(commitment.extrinsicError).toBeUndefined();
      const maxima = await history.getBidMaxima(frameId);
      const [committedMaximum] = Object.values(maxima);
      expect(Object.values(maxima)).toHaveLength(1);
      expect(committedMaximum).toBe(10_000_000n);
      const committed = runtimeClient(await client.at(commitment.blockHash!));
      const pending = await committed.query.miningSlot.pendingBids(seats[0].address);
      expect(pending?.maxHash).toBe(Object.keys(maxima)[0]);
      expect(pending?.maxHash).toBe(
        accounts.miningBidCommitment({
          address: seats[0].address,
          frameId,
          bidAmount: 10_000n,
          maxBid: committedMaximum,
        }).maxHash,
      );
      await storage.close();
      restoredStorage = new Storage(directory);
      const restoredHistory = new History(restoredStorage, frameId);

      const restarted = new Accountset({
        client,
        txSubmitter: funding,
        subaccountRange: getRange(0, 49),
        sessionMiniSecretOrMnemonic,
      });
      const bidder = new RangeCohortBidder(
        restarted,
        frames,
        frameId,
        [],
        { minBid: 10_000n, maxBid: 500_000n, maxSeats: 0, tipPerTransaction: 600_000n },
        { loadBidMaxima: () => restoredHistory.getBidMaxima(frameId) },
      );
      bidders.push(bidder);

      const starting = bidder.start();
      const closing = bidder.stop(true);
      await starting;
      const winners = await closing;
      const expectedMiners = seats.map(seat => seat.address).sort();
      expect(winners.map(winner => winner.address).sort()).toEqual(expectedMiners);

      const constants = client.consts.miningSlot;
      if (!('bidRevealBlocks' in constants)) throw new Error('Range bidding reveal window is unavailable');
      const revealBlocks = constants.bidRevealBlocks;
      const revealedMiners = new Set<string>();
      for (let height = commitment.blockNumber! + 1; height <= commitment.blockNumber! + revealBlocks; height += 1) {
        const hash = await client.rpc.chain.getBlockHash(height);
        const api = await client.raw.at(hash);
        const events = await api.query.system.events();
        for (const { event } of events) {
          if (client.events.miningSlot.BidRevealed.is(event)) {
            revealedMiners.add(event.data.accountId.toString());
            expect(height).toBeGreaterThan(commitment.blockNumber!);
          }
        }
      }
      expect([...revealedMiners].sort()).toEqual(expectedMiners);
      const settledHash = await client.rpc.chain.getBlockHash(commitment.blockNumber! + revealBlocks);
      const settled = runtimeClient(await client.at(settledHash));
      const standing = await settled.query.miningSlot.standingBids.multi(seats.map(seat => seat.address));
      for (const bid of standing ?? []) expect(bid?.max).toBe(committedMaximum);
      const settledBid = (await settled.query.miningSlot.bidsForNextSlotCohort()).find(
        bid => bid.accountId === seats[0].address,
      )!;
      const { maxima: maximaByMiner } = await Mining.fetchAuctionFunding({
        client: settled,
        bids: [settledBid],
        fundingAccountId: funding.address,
      });
      const available =
        Mining.availableBidBalance(
          await settled.query.system.account(funding.address),
          settled.consts.balances.existentialDeposit,
        ) + settledBid.bid;
      const fundedMaximum = available - (available % settled.consts.miningSlot.bidIncrements);
      expect(maximaByMiner.get(seats[0].address)).toEqual({
        maxMicrogons: committedMaximum,
        fundedMaxMicrogons: fundedMaximum,
      });
      expect(fundedMaximum).toBeLessThan(committedMaximum);
      expect(bidder.bidsAttempted).toBe(0);
    } finally {
      await storage.close();
      await restoredStorage?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 360_000);

  it('observes a sponsored maximum and admits additional seats before that transaction expires', async () => {
    const funding = fundingAccount.derive('//sponsored-progression');
    const proxy = createKeyringPair({});
    const accounts = new Accountset({
      client,
      fundingAccountId: funding.address,
      isProxy: true,
      txSubmitter: proxy,
      subaccountRange: getRange(0, 7),
      sessionMiniSecretOrMnemonic,
    });
    const stake = await client.query.miningSlot.argonotsPerMiningSeat();
    await sudoFundWallet({ client, address: funding.address, microgons: 100_000_000n, micronots: stake * 8n });
    const setup = await accounts.planMiningBidProxySetup();
    if (setup.kind !== 'tx') throw new Error(`Expected proxy setup transaction, got ${setup.kind}`);
    for (const step of setup.steps) {
      await (
        await new TxSubmitter(client, step.tx, funding).submit({ useLatestNonce: true })
      ).waitForFinalizedBlock;
    }
    const frameId = await prepareNextAuction();
    const seats = await accounts.getAvailableMinerAccounts(4);
    const prepared: IMiningBidTransaction[] = [];
    const includedAt = new Map<string, number>();
    const finalizedAt = new Map<string, number>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with its original receiver below
    const submitSigned = TxSubmitter.prototype.submitSigned;
    vi.spyOn(TxSubmitter.prototype, 'submitSigned').mockImplementation(async function (this: TxSubmitter, ...args) {
      const result = await submitSigned.apply(this, args);
      void result.waitForInFirstBlock
        .then(() => includedAt.set(result.extrinsic.signedHash, frames.blockWatch.bestBlockHeader.blockNumber))
        .catch(() => undefined);
      void result.waitForFinalizedBlock
        .then(() => finalizedAt.set(result.extrinsic.signedHash, frames.blockWatch.bestBlockHeader.blockNumber))
        .catch(() => undefined);
      return result;
    });
    const bidder = new RangeCohortBidder(
      accounts,
      frames,
      frameId,
      seats,
      { minBid: 10_000n, maxBid: 1_000_000n, maxSeats: 1, tipPerTransaction: 600_000n },
      {
        onBidTransactionPrepared: async ({ transaction }) => {
          prepared.push(transaction);
        },
      },
    );
    bidders.push(bidder);
    try {
      await bidder.start();
      await waitFor(
        30_000,
        'one sponsored standing bid',
        async () => (await client.query.miningSlot.standingBids(seats[0].address))?.max === 1_000_000n,
      );
      bidder.updateBiddingOptions({ ...bidder.options, maxBid: 2_000_000n, maxSeats: 4 }, seats);
      const maximum = await waitFor(30_000, 'sponsored maximum transaction', () =>
        prepared.find(transaction => transaction.kind === 'maximum'),
      );
      await waitFor(45_000, 'four fully revealed sponsored bids', async () => {
        const standing = await client.query.miningSlot.standingBids.multi(seats.map(seat => seat.address));
        return (
          bidder.myWinningBids.length === 4 &&
          standing.every(bid => bid?.max === 2_000_000n) &&
          finalizedAt.has(maximum.hash)
        );
      });
      expect(includedAt.get(maximum.hash)).toBeLessThan(maximum.expiresAtBlock);
      const additional = prepared.find(
        transaction => transaction.kind === 'bid' && transaction.preparedAtBlock >= maximum.preparedAtBlock,
      );
      expect(additional).toBeDefined();
      expect(additional!.preparedAtBlock).toBeLessThan(maximum.expiresAtBlock);
      expect(bidder.myWinningBids.map(bid => bid.address).sort()).toEqual(seats.map(seat => seat.address).sort());
    } finally {
      await bidder.stop(false);
    }
  }, 120_000);

  it('broadcasts the first sponsored reveal at commitment inclusion and accounts for both transaction fees', async () => {
    const proxyAccount = createKeyringPair({});
    const proxyAccountset = new Accountset({
      client,
      fundingAccountId: fundingAccount.address,
      isProxy: true,
      txSubmitter: proxyAccount,
      subaccountRange: getRange(0, 49),
      sessionMiniSecretOrMnemonic,
    });
    const setup = await proxyAccountset.planMiningBidProxySetup();
    if (setup.kind !== 'tx') throw new Error(`Expected proxy setup transaction, got ${setup.kind}`);
    for (const step of setup.steps) {
      const setupResult = await new TxSubmitter(client, step.tx, fundingAccount).submit({ useLatestNonce: true });
      await setupResult.waitForFinalizedBlock;
    }

    const frameId = await prepareNextAuction();
    await Mining.assertRangeBidding(client, frameId);

    const seats = await proxyAccountset.getAvailableMinerAccounts(5);
    expect(seats).toHaveLength(5);
    const submittedBids: IBotActivityBidsSubmitted[] = [];
    const reveals: IMiningBidTransaction[] = [];
    const bidder = new RangeCohortBidder(
      proxyAccountset,
      frames,
      frameId,
      seats,
      { minBid: 10_000n, maxBid: 1_000_000n, tipPerTransaction: 600_000n },
      {
        onBidsSubmitted: bid => submittedBids.push(bid),
        onBidTransactionPrepared: async ({ transaction }) => {
          if (transaction.kind === 'reveal') reveals.push(transaction);
        },
        onBidTransactionSubmitted: async ({ hash, submittedAtBlock }) => {
          const reveal = reveals.find(transaction => transaction.hash === hash);
          if (reveal) reveal.submittedAtBlock = submittedAtBlock;
        },
      },
    );
    bidders.push(bidder);

    const startingBlock = (await client.rpc.chain.getHeader()).number.toNumber();
    await bidder.start();
    const commitment = await waitFor(30_000, 'proxy commitment submission', async () => bidder.pendingBidTxResult);
    const winners = await bidder.stop(true);
    expect(winners.map(winner => winner.address).sort()).toEqual(seats.map(seat => seat.address).sort());
    await commitment.waitForFinalizedBlock;
    expect(reveals).toHaveLength(1);
    expect(reveals[0].preparedAtBlock).toBe(commitment.blockNumber);
    expect(reveals[0].submittedAtBlock).toBe(commitment.blockNumber);

    const committedApi = runtimeClient(await client.at(commitment.blockHash!));
    const pending = await committedApi.query.miningSlot.pendingBids.multi(seats.map(seat => seat.address));
    expect(pending).toHaveLength(5);
    for (const [index, { address }] of seats.entries()) {
      expect(pending?.[index]).toMatchObject({
        miner: address,
        funding: fundingAccount.address,
        frame: frameId,
        bid: 10_000n,
        max: null,
        maxHash: proxyAccountset.miningBidCommitment({
          address,
          bidAmount: 10_000n,
          maxBid: 1_000_000n,
          frameId,
        }).maxHash,
      });
    }

    const constants = client.consts.miningSlot;
    if (!('bidRevealBlocks' in constants)) throw new Error('Range bidding reveal window is unavailable');
    const settlementHash = await client.rpc.chain.getBlockHash(commitment.blockNumber! + constants.bidRevealBlocks);
    const settlementApi = runtimeClient(await client.at(settlementHash));
    const standing = await settlementApi.query.miningSlot.standingBids.multi(seats.map(seat => seat.address));
    expect(standing).toHaveLength(5);
    for (const index of seats.keys()) {
      expect(standing?.[index]).toMatchObject({
        max: 1_000_000n,
        fixed: false,
        submittedAt: commitment.blockNumber,
      });
    }

    const finalizedHash = await client.rpc.chain.getFinalizedHead();
    const finalizedBlock = (await client.rpc.chain.getHeader(finalizedHash)).number.toNumber();
    const transactionFees: bigint[] = [];
    let revealedAtBlock: number | undefined;
    for (let height = startingBlock; height <= finalizedBlock; height += 1) {
      const hash = await client.rpc.chain.getBlockHash(height);
      const [block, api] = await Promise.all([client.rpc.chain.getBlock(hash), client.raw.at(hash)]);
      const events = await api.query.system.events();
      for (const { phase, event } of events) {
        if (!phase.isApplyExtrinsic) continue;
        const extrinsic = block.block.extrinsics[phase.asApplyExtrinsic.toNumber()];
        if (!extrinsic.isSigned || !extrinsic.signer.eq(proxyAccount.address)) continue;
        if (extrinsic.hash.toHex() === reveals[0].hash) revealedAtBlock = height;
        if (client.events.transactionPayment.TransactionFeePaid.is(event)) {
          expect(event.data.who.eq(fundingAccount.address)).toBe(true);
          transactionFees.push(event.data.actualFee.toBigInt());
        }
      }
    }

    expect(transactionFees).toHaveLength(2);
    expect(revealedAtBlock).toBeGreaterThan(commitment.blockNumber!);
    expect(revealedAtBlock).toBeLessThanOrEqual(commitment.blockNumber! + constants.bidRevealBlocks);
    expect(transactionFees.every(fee => fee <= 1_000_000n)).toBe(true);
    const totalFees = transactionFees.reduce((total, fee) => total + fee, 0n);
    expect(totalFees).toBeGreaterThan(1_000_000n);
    expect(bidder.txFees).toBe(totalFees);
    expect(submittedBids).toEqual([
      expect.objectContaining({ microgonsPerSeat: 10_000n, maxMicrogonsPerSeat: 1_000_000n, submittedCount: 5 }),
    ]);
    const proxyBalance = await client.query.system.account(proxyAccount.address);
    expect(proxyBalance.data.free).toBe(1_000_000n);
  }, 180_000);

  it('retries a fee-rejected sponsored reveal after funding arrives within its deadline', async () => {
    const funding = fundingAccount.derive('//reveal-retry');
    const proxy = createKeyringPair({});
    const accounts = new Accountset({
      client,
      fundingAccountId: funding.address,
      isProxy: true,
      txSubmitter: proxy,
      subaccountRange: [0],
      sessionMiniSecretOrMnemonic,
    });
    await sudoFundWallet({
      client,
      address: funding.address,
      microgons: 50_000_000n,
      micronots: (await client.query.miningSlot.argonotsPerMiningSeat()) * BigInt(client.consts.mint.maxPossibleMiners),
    });
    await accounts.registerKeys(network.archiveUrl);
    const setup = await accounts.planMiningBidProxySetup();
    if (setup.kind !== 'tx') throw new Error(`Expected proxy setup transaction, got ${setup.kind}`);
    for (const step of setup.steps) {
      const setupResult = await new TxSubmitter(client, step.tx, funding).submit({ useLatestNonce: true });
      await setupResult.waitForFinalizedBlock;
    }

    // The untipped commitment is affordable; its fee leaves too little for the reveal's tip.
    const tip = 600_000n;
    await sudoSubmitAndFinalize(
      client,
      client.tx.balances.forceSetBalance(funding.address, tip + client.consts.balances.existentialDeposit),
    );
    const frameId = await prepareNextAuction();
    const seats = await accounts.getAvailableMinerAccounts(1);
    expect(seats).toHaveLength(1);
    const submission = await accounts.createMiningBidTx({
      subaccounts: seats,
      frameId,
      bidAmount: 10_000n,
      maxBid: 5_000_000n,
    });
    const commitment = await submission.submit({ useLatestNonce: true });
    await commitment.waitForInFirstBlock;
    expect(commitment.extrinsicError).toBeUndefined();
    const free = (await client.query.system.account(funding.address)).data.free;
    expect(free).toBeGreaterThan(client.consts.balances.existentialDeposit + 10_000n);
    expect(free).toBeLessThan(tip);

    const constants = client.consts.miningSlot;
    if (!('bidRevealBlocks' in constants)) throw new Error('Range bidding reveal window is unavailable');
    const deadline = commitment.blockNumber! + constants.bidRevealBlocks;
    const attempts: TxResult[] = [];
    let refill: Promise<TxResult> | undefined;
    // Submit the refill only after the node has rejected the unfunded reveal.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with its original receiver below
    const submitSigned = TxSubmitter.prototype.submitSigned;
    const observeSubmission = vi.spyOn(TxSubmitter.prototype, 'submitSigned').mockImplementation(async function (
      this: TxSubmitter,
      signedTx,
      options,
    ) {
      const result = await submitSigned.call(this, signedTx, options);
      if (this.address === proxy.address) {
        attempts.push(result);
        if (!refill) {
          refill = new TxSubmitter(
            client,
            client.tx.balances.transferKeepAlive(funding.address, 10_000_000n),
            fundingAccount,
          ).submit({ useLatestNonce: true });
        }
      }
      return result;
    });
    const bidder = new RangeCohortBidder(accounts, frames, frameId, seats, {
      minBid: 10_000n,
      maxBid: 5_000_000n,
      tipPerTransaction: tip,
    });
    bidder.isBiddingOpen = false;
    bidders.push(bidder);

    try {
      await bidder.start();
      const settled = await waitFor(45_000, 'finalized reveal settlement', async () => {
        const hash = await client.rpc.chain.getFinalizedHead();
        if ((await client.rpc.chain.getHeader(hash)).number.toNumber() < deadline) return;
        return runtimeClient(await client.at(await client.rpc.chain.getBlockHash(deadline)));
      });
      const refillResult = await refill;
      expect(refillResult).toBeDefined();
      await refillResult!.waitForFinalizedBlock;
      expect(refillResult!.extrinsicError).toBeUndefined();
      expect(refillResult!.blockNumber).toBeLessThanOrEqual(deadline);

      const receipts = [];
      for (let height = commitment.blockNumber! + 1; height <= deadline; height += 1) {
        const header = await frames.blockWatch.getHeader(height);
        const block = await frames.blockWatch.getBlock(header);
        for (const extrinsic of block.block.extrinsics) {
          if (!extrinsic.isSigned || !extrinsic.signer.eq(proxy.address)) continue;
          receipts.push(
            (await TransactionEvents.findByExtrinsicHashInBlock({
              blockWatch: frames.blockWatch,
              extrinsicHash: extrinsic.hash.toHex(),
              block: header,
            }))!,
          );
        }
      }
      expect(attempts.length).toBeGreaterThanOrEqual(2);
      expect(attempts[0].submissionError?.message).toMatch(/payment|pay.*fee/i);
      const successfulAttempt = attempts.at(-1)!;
      expect(successfulAttempt.submissionError).toBeUndefined();
      expect(successfulAttempt.extrinsic.nonce).toBe(attempts[0].extrinsic.nonce);
      expect(await settled.query.miningSlot.standingBids(seats[0].address)).toMatchObject({ max: 5_000_000n });
      expect(receipts).toHaveLength(1);
      expect(receipts[0].blockNumber).toBeGreaterThan(commitment.blockNumber!);
      expect(receipts[0].blockNumber).toBeLessThanOrEqual(deadline);
      expect(receipts[0].error).toBeUndefined();

      expect(await settled.query.miningSlot.bidsForNextSlotCohort()).toMatchObject([
        { accountId: seats[0].address, bid: 10_000n },
      ]);
      const expectedFees = receipts.reduce((sum, receipt) => sum + receipt.fee, 0n);
      await waitFor(30_000, 'finalized reveal fee', () => bidder.txFees === expectedFees);
    } finally {
      observeSubmission.mockRestore();
      await bidder.stop(false);
    }
  }, 300_000);

  async function prepareNextAuction() {
    // Finish funding before the auction starts so setup does not consume its bidding window.
    const requiredStake =
      (await client.query.miningSlot.argonotsPerMiningSeat()) * BigInt(client.consts.mint.maxPossibleMiners);
    const addresses = [fundingAccount.address, rivalAccount.address];
    const balances = await client.query.ownership.account.multi(addresses);
    const funding = [];
    for (const [index, address] of addresses.entries()) {
      if (balances[index].free < requiredStake)
        funding.push(client.tx.ownership.forceSetBalance(address, requiredStake));
    }
    if (funding.length) {
      const result = await sudoSubmitAndFinalize(client, client.tx.utility.batchAll(funding), { useLatestNonce: true });
      expect(result.extrinsicError).toBeUndefined();
    }

    const startingFrame = await client.query.miningSlot.nextFrameId();
    // Empty-bootstrap frames advance through compute blocks, whose wall-clock spacing can vary.
    return await waitFor(240_000, 'next open auction', async () => {
      const header = frames.blockWatch.bestBlockHeader;
      const api = runtimeClient(await client.at(header.blockHash));
      const [frameId, open] = await Promise.all([
        api.query.miningSlot.nextFrameId(),
        api.query.miningSlot.isNextSlotBiddingOpen(),
      ]);
      if (frameId > startingFrame && open && header.frameId! + 1 === frameId) return frameId;
    });
  }
});
