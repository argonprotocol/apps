import { afterEach, expect, it, vi } from 'vitest';
import { Keyring, mnemonicGenerate, hexToU8a, getOfflineRegistry } from '@argonprotocol/mainchain';
import { runtimeClient } from '@argonprotocol/runtime-client';
import {
  Accountset,
  type ArgonClient,
  BlockWatch,
  createDeferred,
  createTypedEventEmitter,
  getRange,
  type IBlockHeaderInfo,
  type ICohortBidCapacity,
  type ICohortBidderCallbacks,
  type MainchainClients,
  MiningFrames,
  Mining,
  NetworkConfig,
  RangeCohortBidder,
  TransactionEvents,
  TxResult,
  TxSubmitter,
  TxSigner,
} from '../src/index.ts';

afterEach(() => vi.restoreAllMocks());

it.for([
  { paid: [10_000n, 10_000n], free: 12_000n, batches: [{ maximum: 50_000n, indices: [0, 1] }], reason: undefined },
  {
    paid: [60_000n, 90_000n],
    free: 12_000n,
    batches: [
      { maximum: 60_000n, indices: [0] },
      { maximum: 90_000n, indices: [1] },
    ],
    reason: undefined,
  },
  {
    paid: [10_000n, 10_000n],
    free: 11_000n,
    batches: [{ maximum: 50_000n, indices: [0] }],
    reason: 'insufficient-argon-balance',
  },
  { paid: [10_000n, 10_000n], free: 10_999n, batches: [], reason: 'insufficient-argon-balance' },
])('lowers existing ceilings to the paid floor with $free free microgons', async ({ paid, free, batches, reason }) => {
  const { bidder, accountset, blockWatch } = createReceiptScenario();
  const registry = getOfflineRegistry();
  const accounts = accountset.getAccountsInRange([0, 1]).map(account => ({ ...account, isRebid: false }));
  const capacities: ICohortBidCapacity[] = [];
  bidder.callbacks = { onBidParamsAdjusted: capacity => capacities.push(capacity) };
  Object.assign(bidder, { subaccounts: accounts, nextCohortSize: 2, minIncrement: 10_000n });
  bidder.options = { minBid: 250_000n, maxBid: 50_000n, maxSeats: 1 };
  for (const [index, account] of accounts.entries()) {
    bidder.myAddresses.add(account.address);
    bidder.currentBids.bids.push({
      address: account.address,
      bidMicrogons: paid[index],
      micronotsStaked: 10_000n,
      bidAtTick: 100,
      maxMicrogons: 1_000_000n,
      fundedMaxMicrogons: 1_000_000n,
    });
  }
  const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
  const bidMeta = registry.lookup
    .getSiType(pallet.calls.unwrap().type)
    .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
  let remaining = free;
  const api = runtimeClient({
    registry,
    genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
    consts: { balances: { existentialDeposit: 10_000n } },
    tx: { miningSlot: { bid: { meta: bidMeta } } },
    query: {
      system: {
        account: async () => registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free: remaining } }),
      },
      ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 0n }) },
    },
  });
  Object.assign(accountset, { client: api });
  const submitter = new TxSubmitter(
    api as unknown as ArgonClient,
    registry.createType('Extrinsic') as never,
    accountset.txSigner,
  );
  let updateCount = 0;
  vi.spyOn(submitter, 'feeEstimate').mockImplementation(async () => BigInt(updateCount) * 1_000n);
  vi.spyOn(accountset, 'createMiningBidMaxTx').mockImplementation(async ({ bids }) => {
    updateCount = bids.length;
    return submitter;
  });

  try {
    for (const { maximum, indices } of batches) {
      // @ts-expect-error exercise the production planner with external balances and fee quotes mocked
      const plan = await bidder.planBid({
        header: blockHeader(100),
        options: bidder.options,
        api: api as unknown as ArgonClient,
        walletDemand: [],
        account: await api.query.system.account(accountset.fundingAccountId),
      });
      const expectedBids = indices.map(index => bidder.currentBids.bids[index]);
      expect(plan).toEqual({ kind: 'maximum', bids: expectedBids, maxBid: maximum });
      expect(bidder.nextBid).toBeUndefined();
      for (const bid of expectedBids) bid.maxMicrogons = maximum;
      remaining -= BigInt(expectedBids.length) * 1_000n;
    }
    expect(
      // @ts-expect-error an applied cap must not be resubmitted, and an unpaid fee cannot use released exposure
      await bidder.planBid({
        header: blockHeader(100),
        options: bidder.options,
        api: api as unknown as ArgonClient,
        walletDemand: [],
        account: await api.query.system.account(accountset.fundingAccountId),
      }),
    ).toBeUndefined();
    expect(capacities.at(-1)).toMatchObject({
      winningBidCount: 2,
      maxSeats: 2,
      reason,
    });
  } finally {
    blockWatch.destroy();
  }
});

it.for([
  { firstRangeFrame: undefined, message: 'Upgrade the connected node before bidding' },
  { firstRangeFrame: 11, message: 'Range bidding activates at frame 11' },
])('rejects an unsupported auction before starting ($firstRangeFrame)', async ({ firstRangeFrame, message }) => {
  const { bidder, accountset, blockWatch } = createReceiptScenario();
  const registry = getOfflineRegistry();
  const miningSlot =
    firstRangeFrame === undefined
      ? {}
      : { auctionRulesStartAt: async () => registry.createType('u64', firstRangeFrame) };
  Object.assign(accountset, {
    client: runtimeClient({ consts: { miningSlot: { sharedBidBudgetVersion: 1 } }, query: { miningSlot } }),
  });

  await expect(bidder.start()).rejects.toThrow(message);
  expect(bidder.nextBid).toBeUndefined();
  expect(bidder.pendingBidTxResult).toBeUndefined();
  blockWatch.destroy();
});

it('publishes the mining reserve before its first winning bid so funding guidance matches admission', async () => {
  const { bidder, accountset, blockWatch } = createReceiptScenario();
  const registry = getOfflineRegistry();
  const account = registry.createType('FrameSystemAccountInfo', {
    providers: 1,
    data: { free: 100_000n, frozen: 90_000n, reserved: 0n },
  });
  const snapshot = {
    registry,
    consts: {
      balances: { existentialDeposit: 10_000n },
      miningSlot: { bidIncrements: 10_000n, sharedBidBudgetVersion: 1 },
    },
    query: {
      system: {
        account: Object.assign(async () => account, {
          multi: async (addresses: string[]) => addresses.map(() => account),
        }),
      },
      ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 10_000n }) },
      miningSlot: {
        bidsForNextSlotCohort: async () => registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', []),
        pendingBids: { multi: async () => [] },
        standingBids: { multi: async () => [] },
        auctionAdmissionClosed: async () => false,
        isNextSlotBiddingOpen: async () => true,
      },
    },
  };
  const api = runtimeClient({ ...snapshot, at: async () => snapshot }) as unknown as ArgonClient;
  blockWatch.subscriptionClient = api;
  Object.assign(accountset, { client: api });
  Object.assign(bidder, { nextCohortSize: 1, micronotsPerSeat: 10_000n, minIncrement: 10_000n });
  bidder.options = { minBid: 50_000n, maxBid: 100_000n, maxSeats: 1 };
  vi.spyOn(blockWatch, 'getHeader').mockResolvedValue(blockHeader(100));

  try {
    // @ts-expect-error exercise real header collection at its external chain-read boundary
    await bidder.onHeader(blockHeader(100), false);
    // @ts-expect-error wait for the production admission decision queued by the header
    await bidder.pendingRequest;
    expect(
      Mining.projectAuctionSeats({
        auction: bidder.auctionSnapshot!,
        capital: bidder.botCapital!,
        maximumBid: bidder.options.maxBid,
        minimumBid: bidder.options.minBid,
        estimatedTransactionFee: 2_000n,
      }),
    ).toMatchObject({
      estimatedSeats: 1,
      affordableSeats: 0,
      fundingShortfall: { microgons: 42_000n, micronots: 0n },
    });
    expect(bidder.auctionSnapshot?.protectedMicrogons).toBe(90_000n);
    expect(bidder.nextBid).toBeUndefined();
    expect(bidder.pendingBidTxResult).toBeUndefined();
  } finally {
    blockWatch.destroy();
  }
});

it.each(['idle', 'auction read', 'fee quote', 'signing', 'block notification'])(
  'submits the latest settings without another block when changed during %s',
  async phase => {
    const { bidder, accountset, blockWatch } = createReceiptScenario();
    const registry = getOfflineRegistry();
    const address = bidder.subaccounts[0].address;
    const blocked = createDeferred<void>();
    const release = createDeferred<void>();
    let holdWork = false;
    const waitAt = async (stage: string) => {
      const blockedStage = phase === 'block notification' ? 'fee quote' : phase;
      if (!holdWork || blockedStage !== stage) return;
      blocked.resolve();
      await release.promise;
    };
    const balance = registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free: 100_000n } });
    const snapshot = {
      registry,
      consts: {
        balances: { existentialDeposit: 10_000n },
        miningSlot: { bidIncrements: 10_000n, sharedBidBudgetVersion: 1 },
      },
      query: {
        system: { account: { multi: async (addresses: string[]) => addresses.map(() => balance) } },
        ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 0n }) },
        miningSlot: {
          auctionRulesStartAt: async () => 1,
          nextFrameId: async () => 10,
          nextCohortSize: async () => 1,
          argonotsPerMiningSeat: async () => 10_000n,
          bidsForNextSlotCohort: async () => {
            await waitAt('auction read');
            return registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [
              {
                accountId: address,
                externalFundingAccount: accountset.fundingAccountId,
                bid: 10_000n,
                argonots: 10_000n,
              },
            ]);
          },
          pendingBids: { multi: async () => [] },
          standingBids: {
            multi: async () => [registry.createType('Option<PalletMiningSlotStandingBid>', { max: 1_000_000n })],
          },
          auctionAdmissionClosed: async () => false,
          isNextSlotBiddingOpen: async () => true,
        },
      },
    };
    const api = runtimeClient({ ...snapshot, at: async () => snapshot }) as unknown as ArgonClient;
    blockWatch.subscriptionClient = api;
    Object.assign(accountset, { client: api });
    vi.spyOn(blockWatch, 'start').mockResolvedValue(undefined);
    vi.spyOn(bidder.miningFrames, 'load').mockResolvedValue(undefined);
    const submitter = new TxSubmitter(api, registry.createType('Extrinsic') as never, accountset.txSigner);
    const maxima = vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(submitter);
    vi.spyOn(submitter, 'feeEstimate').mockImplementation(async () => {
      await waitAt('fee quote');
      return 1_000n;
    });
    let signedMaximum: bigint | undefined;
    vi.spyOn(submitter, 'signMortal').mockImplementation(async () => {
      signedMaximum = maxima.mock.lastCall?.[0].bids[0].maxBid;
      await waitAt('signing');
      return { signedTx: submitter.tx, birthBlock: 100, deathBlock: 108, tip: 0n };
    });
    const broadcasts: (bigint | undefined)[] = [];
    const result = receipt(0);
    vi.spyOn(submitter, 'submitSigned').mockImplementation(async () => {
      broadcasts.push(signedMaximum);
      return result;
    });

    try {
      await bidder.start();
      await vi.waitFor(() => expect(bidder.isBidInProgress).toBe(false));
      expect(bidder.submittedBidRange).toEqual({ minimum: 10_000n, maximum: 1_000_000n });
      holdWork = true;
      bidder.updateBiddingOptions({ ...bidder.options, maxBid: 750_000n }, bidder.subaccounts);
      if (phase !== 'idle') await blocked.promise;
      bidder.updateBiddingOptions({ ...bidder.options, maxBid: 600_000n }, bidder.subaccounts);
      bidder.updateBiddingOptions({ ...bidder.options, maxBid: 500_000n }, bidder.subaccounts);
      if (phase === 'block notification') {
        blockWatch.latestHeaders.push(blockHeader(101));
        blockWatch.events.emit('best-blocks', [blockWatch.bestBlockHeader]);
      }
      release.resolve();

      await vi.waitFor(() => expect(bidder.pendingBidRange).toEqual({ minimum: 10_000n, maximum: 500_000n }));
      expect(blockWatch.bestBlockHeader.blockNumber).toBe(phase === 'block notification' ? 101 : 100);
      expect(broadcasts).toEqual([500_000n]);
      expect(bidder.isAwaitingBidApplication).toBe(true);
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBeNull();
      expect(bidder.submittedBidRange).toEqual({ minimum: 10_000n, maximum: 1_000_000n });
      expect(bidder.myWinningBids.map(bid => bid.address)).toEqual([address]);
    } finally {
      release.resolve();
      result.submissionError = new Error('Synthetic transport stopped');
      await bidder.stop(false);
      blockWatch.destroy();
    }
  },
);

it('publishes the committed range at inclusion before reveal and removes it when the commitment leaves the chain', async () => {
  const { bidder, accountset, blockWatch } = createReceiptScenario();
  const registry = getOfflineRegistry();
  const miner = bidder.subaccounts[0].address;
  const maximum = 1_000_000n;
  const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
  const bidMeta = registry.lookup
    .getSiType(pallet.calls.unwrap().type)
    .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
  let maxHash = '';
  let included = true;
  const snapshot = {
    registry,
    genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
    tx: { miningSlot: { bid: { meta: bidMeta } } },
    consts: {
      balances: { existentialDeposit: 10_000n },
      miningSlot: { bidIncrements: 10_000n, bidRevealBlocks: 5 },
    },
    query: {
      system: {
        account: {
          multi: async (addresses: string[]) => addresses.map(() => registry.createType('FrameSystemAccountInfo')),
        },
      },
      miningSlot: {
        bidsForNextSlotCohort: async () => registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', []),
        pendingBids: {
          multi: async () =>
            included
              ? [
                  registry.createType('Option<PalletMiningSlotPendingBid>', {
                    block: 100,
                    frame: 10,
                    funding: accountset.fundingAccountId,
                    miner,
                    bid: 10_000n,
                    maxHash,
                  }),
                ]
              : [],
        },
        standingBids: { multi: async () => [] },
        auctionAdmissionClosed: async () => false,
        isNextSlotBiddingOpen: async () => true,
      },
    },
  };
  const api = runtimeClient({ ...snapshot, at: async () => snapshot }) as unknown as ArgonClient;
  blockWatch.subscriptionClient = api;
  Object.assign(accountset, { client: api });
  maxHash = accountset.miningBidCommitment({
    address: miner,
    bidAmount: 10_000n,
    maxBid: maximum,
    frameId: 10,
  }).maxHash;
  Object.assign(bidder, { nextCohortSize: 1, micronotsPerSeat: 10_000n });
  bidder.callbacks = { loadBidMaxima: async () => ({ [maxHash]: maximum }) };
  bidder.options.maxBid = 2_000_000n;
  bidder.isBiddingOpen = false;
  try {
    // @ts-expect-error restore the production commitment maximum through the persistence boundary
    await bidder.initialize();
    blockWatch.latestHeaders.push(blockHeader(101));
    // @ts-expect-error native chain storage is the external boundary; collection and publication stay real
    await bidder.onHeader(blockWatch.bestBlockHeader, false);
    // @ts-expect-error allow the reveal scheduler to finish its pre-window check
    await bidder.pendingRequest;
    expect(bidder.currentBids.bids).toEqual([]);
    expect(bidder.submittedBidRange).toEqual({ minimum: 10_000n, maximum });
    expect(bidder.isAwaitingBidApplication).toBe(false);

    included = false;
    blockWatch.latestHeaders.push(blockHeader(102));
    // @ts-expect-error a newer canonical snapshot no longer contains this commitment
    await bidder.onHeader(blockWatch.bestBlockHeader, false);
    expect(bidder.submittedBidRange).toBeNull();
  } finally {
    await bidder.stop(false);
    blockWatch.destroy();
  }
});

it.for([500_000n, 1_500_000n])(
  'keeps a maximum update to %s pending until every canonical ceiling is applied or the receipt fails',
  async maximum => {
    const snapshot = {
      query: {
        miningSlot: {
          isNextSlotBiddingOpen: async () => true,
          auctionAdmissionClosed: async () => false,
          nextFrameId: async () => 10,
        },
      },
    };
    const api = runtimeClient({ ...snapshot, at: async () => snapshot }) as unknown as ArgonClient;
    const { bidder, accountset, blockWatch } = createReceiptScenario(api);
    const registry = getOfflineRegistry();
    const bids = accountset.getAccountsInRange([0, 1]).map(({ address }) => ({
      address,
      bidMicrogons: 10_000n,
      micronotsStaked: 10_000n,
      bidAtTick: 100,
      maxMicrogons: 1_000_000n,
      fundedMaxMicrogons: 1_000_000n,
    }));
    bidder.currentBids.bids = bids;
    bidder.options.maxBid = maximum < 1_000_000n ? maximum : 2_000_000n;
    const result = receipt(0);
    const submitter = new TxSubmitter(api, registry.createType('Extrinsic') as never, accountset.txSigner);
    vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(submitter);
    vi.spyOn(submitter, 'signMortal').mockResolvedValue({
      signedTx: submitter.tx,
      birthBlock: 100,
      deathBlock: 108,
      tip: 0n,
    });
    const broadcast = vi.spyOn(submitter, 'submitSigned').mockResolvedValue(result);

    try {
      expect(bidder.isBidInProgress).toBe(false);
      expect(bidder.pendingBidRange).toBeUndefined();
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBeUndefined();
      bidder.callbacks = {
        onBidTransactionPrepared: async () => {
          throw new Error('Synthetic disk failure');
        },
      };
      // @ts-expect-error a failed durable write must prevent the real submission from broadcasting
      await bidder.submitBid(blockHeader(100), { kind: 'maximum', bids, maxBid: maximum });
      expect(broadcast).not.toHaveBeenCalled();
      expect(bidder.isBidInProgress).toBe(false);
      const saved = createDeferred<void>();
      let preparing = false;
      let preparedAtBlock: number | undefined;
      let submittedAtBlock: number | undefined;
      bidder.callbacks = {
        onBidTransactionPrepared: async ({ transaction }) => {
          preparing = true;
          preparedAtBlock = transaction.preparedAtBlock;
          await saved.promise;
        },
        onBidTransactionSubmitted: async args => {
          submittedAtBlock = args.submittedAtBlock;
          throw new Error('Synthetic acknowledgment write failed');
        },
      };
      // @ts-expect-error only signing/transport and disk I/O are mocked; real submission owns the maximum attempt
      const submission = bidder.submitBid(blockHeader(100), { kind: 'maximum', bids, maxBid: maximum });
      await expect.poll(() => preparing).toBe(true);
      expect(broadcast).not.toHaveBeenCalled();
      blockWatch.latestHeaders.push(blockHeader(101));
      result.extrinsic.submittedAtBlockNumber = 101;
      saved.resolve();
      await submission;
      expect(preparedAtBlock).toBe(100);
      expect(submittedAtBlock).toBe(101);
      // A failed post-broadcast save must leave receipt tracking active.
      expect(bidder.isBidInProgress).toBe(true);
      expect(bidder.pendingBidRange).toEqual({ minimum: 10_000n, maximum });
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBe(maximum > 1_000_000n ? maximum : null);
      bidder.currentBids.bids = [];
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBe(maximum > 1_000_000n ? maximum : null);
      bidder.currentBids.bids = bids;
      bids[0].maxMicrogons = maximum;
      expect(bidder.isBidInProgress).toBe(true);
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBe(maximum > 1_000_000n ? maximum : null);
      bids[1].maxMicrogons = maximum;
      expect(bidder.isBidInProgress).toBe(false);
      expect(bidder.pendingBidRange).toBeUndefined();
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBeUndefined();
      // A newer canonical snapshot can remove an inclusion before finalization.
      bids[1].maxMicrogons = 1_000_000n;
      expect(bidder.isBidInProgress).toBe(true);
      expect(bidder.pendingBidRange).toEqual({ minimum: 10_000n, maximum });
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBe(maximum > 1_000_000n ? maximum : null);
      result.submissionError = new Error('Synthetic maximum update expired');
      expect(bidder.isBidInProgress).toBe(false);
      expect(bidder.pendingBidRange).toBeUndefined();
      expect(bidder.pendingBidIncreaseMaxMicrogonsPerSeat).toBeUndefined();
    } finally {
      result.submissionError ??= new Error('Synthetic transport closed');
      await bidder.stop(false);
      blockWatch.destroy();
    }
  },
);

it.for([false, true])(
  'records maximum updates at standing prices, including a failed batch suffix (%s)',
  async failedSuffix => {
    const { bidder, blockWatch, accountset, bid } = createReceiptScenario();
    const header = blockHeader(101);
    vi.spyOn(blockWatch, 'getHeader').mockResolvedValue(header);
    const bids = accountset.getAccountsInRange([0, 1]).map((account, index) => ({
      address: account.address,
      bidMicrogons: BigInt(index + 1) * 10_000n,
      micronotsStaked: 10_000n,
      bidAtTick: 100,
    }));
    const submissions: Parameters<NonNullable<ICohortBidderCallbacks['onBidsSubmitted']>>[0][] = [];
    const rejections: Parameters<NonNullable<ICohortBidderCallbacks['onBidsRejected']>>[0][] = [];
    bidder.callbacks = {
      onBidsSubmitted: submission => submissions.push(submission),
      onBidsRejected: rejection => rejections.push(rejection),
    };
    const previousBid = {
      submittedAtTick: 100,
      expectedFinalizationTick: 100,
      microgonsPerSeat: 10_000n,
      seats: 2,
      isFinalized: true,
    };
    bidder.lastBid = previousBid;
    const result = receipt(0);
    // @ts-expect-error exercise actual activity normalization with only the external receipt supplied
    const tracking = bidder.trackReceipt(result, 108, {
      ...bid,
      kind: 'maximum',
      txResult: result,
      deathBlock: 108,
      bids,
      subaccounts: bids.map(entry => entry.address),
      maxMicrogonsPerSeat: 2_000_000n,
    });
    await result.setSeenInBlock(accountset.client, {
      blockHash: hexToU8a(header.blockHash),
      blockNumber: header.blockNumber,
      extrinsicIndex: 0,
      events: [
        {
          section: 'transactionPayment',
          method: 'TransactionFeePaid',
          data: { who: accountset.fundingAccountId, actualFee: 100n, tip: 0n },
        },
      ],
    });
    if (failedSuffix) {
      // utility.batch can finalize after its first call succeeds and a later call fails.
      result.batchInterruptedIndex = 1;
      result.extrinsicError = new Error('Synthetic batch suffix failure');
    }
    await result.setFinalized(accountset.client);
    await tracking;

    const expected = [
      {
        kind: 'maximum',
        microgonsPerSeat: 10_000n,
        maxMicrogonsPerSeat: 2_000_000n,
        submittedCount: 1,
        txFeePlusTip: 100n,
      },
      {
        kind: 'maximum',
        microgonsPerSeat: 20_000n,
        maxMicrogonsPerSeat: 2_000_000n,
        submittedCount: 1,
        txFeePlusTip: 0n,
      },
    ];
    expect(submissions).toMatchObject(failedSuffix ? expected.slice(0, 1) : expected);
    if (failedSuffix) {
      expect(rejections).toMatchObject([
        {
          kind: 'maximum',
          microgonsPerSeat: 20_000n,
          maxMicrogonsPerSeat: 2_000_000n,
          submittedCount: 1,
          rejectedCount: 1,
        },
      ]);
    } else {
      expect(rejections).toEqual([]);
    }
    expect(bidder.lastBid).toBe(previousBid);
    expect(bidder.txFees).toBe(100n);
    blockWatch.destroy();
  },
);

it.each([false, true])(
  'reveals at canonical inclusion, including a reorg during signing: %s',
  async reorgDuringSigning => {
    const { bidder, accountset, blockWatch } = createReceiptScenario();
    const registry = getOfflineRegistry();
    const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
    const bidMeta = registry.lookup
      .getSiType(pallet.calls.unwrap().type)
      .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
    let canonicalInclusion = 100;
    let maxHash = '';
    const client = runtimeClient({
      registry,
      genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
      consts: { miningSlot: { bidRevealBlocks: 5 } },
      tx: { miningSlot: { bid: { meta: bidMeta } } },
      query: {
        miningSlot: {
          pendingBids: {
            multi: async () => [
              registry.createType('Option<PalletMiningSlotPendingBid>', {
                block: canonicalInclusion,
                frame: 10,
                funding: accountset.fundingAccountId,
                miner: bidder.subaccounts[0].address,
                bid: 10_000n,
                maxHash,
              }),
            ],
          },
        },
      },
      at: async () => client,
    }) as unknown as ArgonClient;
    blockWatch.subscriptionClient = client;
    Object.assign(accountset, { client });
    maxHash = accountset.miningBidCommitment({
      address: bidder.subaccounts[0].address,
      bidAmount: 10_000n,
      maxBid: 1_000_000n,
      frameId: 10,
    }).maxHash;

    const submitter = new TxSubmitter(client, registry.createType('Extrinsic') as never, accountset.txSigner);
    vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(submitter);
    vi.spyOn(submitter, 'signMortal').mockImplementation(async () => {
      if (reorgDuringSigning) {
        canonicalInclusion = 101;
        blockWatch.latestHeaders.push(blockHeader(101));
        reorgDuringSigning = false;
      }
      return { signedTx: submitter.tx, birthBlock: 96, deathBlock: 108, tip: 0n };
    });
    const submittedAt: number[] = [];
    const result = receipt(0);
    vi.spyOn(submitter, 'submitSigned').mockImplementation(async () => {
      submittedAt.push(blockWatch.bestBlockHeader.blockNumber);
      return result;
    });

    try {
      blockWatch.latestHeaders = [blockHeader(99)];
      const original = (await client.query.miningSlot.pendingBids.multi([bidder.subaccounts[0].address])).filter(
        bid => bid !== null,
      );
      // @ts-expect-error a pending snapshot cannot be used before its canonical inclusion block
      await bidder.revealMaxima(original, blockWatch.bestBlockHeader);
      expect(submittedAt).toEqual([]);

      blockWatch.latestHeaders.push(blockHeader(100));
      // @ts-expect-error exercise the reveal decision with signing and chain RPC as external boundaries
      await bidder.revealMaxima(original, blockWatch.bestBlockHeader);
      if (canonicalInclusion === 101) {
        expect(submittedAt).toEqual([]);
        const moved = (await client.query.miningSlot.pendingBids.multi([bidder.subaccounts[0].address])).filter(
          bid => bid !== null,
        );
        // @ts-expect-error the original signed reveal was discarded; retry against its new canonical inclusion
        await bidder.revealMaxima(moved, blockWatch.bestBlockHeader);
      }
      expect(submittedAt).toEqual([canonicalInclusion]);

      blockWatch.latestHeaders.push(blockHeader(canonicalInclusion + 5));
      // @ts-expect-error no transaction can be sent in time once the next block would miss the reveal deadline
      await bidder.revealMaxima(original, blockWatch.bestBlockHeader);
      expect(submittedAt).toEqual([canonicalInclusion]);
    } finally {
      result.submissionError = new Error('Test transaction transport closed');
      await bidder.stop(false);
      blockWatch.destroy();
    }
  },
);

it('reveals late pending snapshots without publishing them over newer auction reads', async () => {
  const registry = getOfflineRegistry();
  const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
  const bidMeta = registry.lookup
    .getSiType(pallet.calls.unwrap().type)
    .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
  const earlierReadStarted = createDeferred<void>();
  const newerReadStarted = createDeferred<void>();
  const releaseEarlier = createDeferred<void>();
  const releaseNewer = createDeferred<void>();
  let newerPendingReads = 0;
  let maxHash = '';
  const client = runtimeClient({
    registry,
    genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
    consts: { miningSlot: { bidRevealBlocks: 5 }, balances: { existentialDeposit: 10_000n } },
    tx: { miningSlot: { bid: { meta: bidMeta } } },
    query: {},
    at: async (hash: string) => ({
      consts: { miningSlot: { bidIncrements: 10_000n }, balances: { existentialDeposit: 10_000n } },
      query: {
        miningSlot: {
          bidsForNextSlotCohort: async () => registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', []),
          pendingBids: {
            multi: async (addresses: string[]) => {
              if (hash === blockHeader(102).blockHash) {
                earlierReadStarted.resolve();
                await releaseEarlier.promise;
              } else if (hash === blockHeader(103).blockHash && ++newerPendingReads === 1) {
                newerReadStarted.resolve();
                await releaseNewer.promise;
              }
              return addresses.map(miner =>
                registry.createType(
                  'Option<PalletMiningSlotPendingBid>',
                  hash === blockHeader(99).blockHash || miner !== address
                    ? null
                    : { block: 100, frame: 10, funding: accountset.fundingAccountId, miner, bid: 10_000n, maxHash },
                ),
              );
            },
          },
          standingBids: { multi: async () => [] },
          auctionAdmissionClosed: async () => true,
          isNextSlotBiddingOpen: async () => false,
        },
        system: {
          account: {
            multi: async (addresses: string[]) =>
              addresses.map(() => registry.createType('FrameSystemAccountInfo', { providers: 1 })),
          },
        },
      },
    }),
  }) as unknown as ArgonClient;
  const { bidder, accountset, blockWatch } = createReceiptScenario(client);
  const address = bidder.subaccounts[0].address;
  Object.assign(bidder, { nextCohortSize: 2, minIncrement: 10_000n, micronotsPerSeat: 10_000n });
  bidder.isBiddingOpen = false;
  maxHash = accountset.miningBidCommitment({ address, bidAmount: 10_000n, maxBid: 1_000_000n, frameId: 10 }).maxHash;

  const submitter = new TxSubmitter(client, registry.createType('Extrinsic') as never, accountset.txSigner);
  vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(submitter);
  vi.spyOn(submitter, 'signMortal').mockResolvedValue({
    signedTx: submitter.tx,
    birthBlock: 98,
    deathBlock: 106,
    tip: 0n,
  });
  const submittedAt: number[] = [];
  const result = receipt(0);
  vi.spyOn(submitter, 'submitSigned').mockImplementation(async () => {
    submittedAt.push(blockWatch.bestBlockHeader.blockNumber);
    return result;
  });
  vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);

  blockWatch.latestHeaders = [blockHeader(99)];
  // @ts-expect-error load the last coherent auction view through the production observer
  await bidder.onHeader(blockWatch.bestBlockHeader, true);
  blockWatch.latestHeaders.push(blockHeader(102));
  // @ts-expect-error the pending RPC for this snapshot is delayed across a newer head
  const earlier = bidder.onHeader(blockWatch.bestBlockHeader, false);
  await earlierReadStarted.promise;
  blockWatch.latestHeaders.push(blockHeader(103));
  // @ts-expect-error leave the newer observer in flight while the older RPC completes
  const newer = bidder.onHeader(blockWatch.bestBlockHeader, false);
  await newerReadStarted.promise;

  try {
    releaseEarlier.resolve();
    await earlier;
    await vi.waitFor(() => expect(submittedAt).toEqual([103]));
    expect(bidder.currentBids.atBlockNumber).toBe(99);
    expect(bidder.auctionSnapshot?.blockNumber).toBe(99);

    releaseNewer.resolve();
    await newer;
    expect(bidder.auctionSnapshot?.blockNumber).toBe(103);
    expect(
      Mining.projectAuctionSeats({
        auction: bidder.auctionSnapshot!,
        capital: { microgons: 100_000n, micronots: 10_000n },
        maximumBid: 10_000n,
        minimumBid: 0n,
        estimatedTransactionFee: 1_000n,
      }).estimatedSeats,
    ).toBe(1);
    expect(bidder.currentBids.atBlockNumber).toBe(103);
    expect(submittedAt).toEqual([103]);
  } finally {
    releaseEarlier.resolve();
    releaseNewer.resolve();
    await Promise.allSettled([earlier, newer]);
    result.submissionError = new Error('Test transaction transport closed');
    await bidder.stop(false);
    blockWatch.destroy();
  }
});

it('preserves the finalized winner scope when other miners share the funding account', async () => {
  const { bidder, blockWatch, accountset } = createReceiptScenario();
  const managedAddress = bidder.subaccounts[0].address;
  const otherAddress = new Keyring({ type: 'sr25519' }).addFromUri('//Bob').address;
  const registry = getOfflineRegistry();
  const winners = registry.createType(
    'Vec<ArgonPrimitivesBlockSealMiningRegistration>',
    [managedAddress, otherAddress].map(accountId => ({
      accountId,
      externalFundingAccount: accountset.fundingAccountId,
      bid: 10_000n,
      argonots: 10_000n,
    })),
  );
  const header = { ...blockHeader(110), frameId: 10, isFinalized: true };
  blockWatch.latestHeaders = [header];
  blockWatch.subscriptionClient = runtimeClient({
    query: {},
    rpc: { chain: { getFinalizedHead: async () => header.blockHash } },
    at: async () => ({ query: { miningSlot: { minersByCohort: async () => winners } } }),
  }) as unknown as ArgonClient;

  const rangeWinners = await bidder.stop(true);
  expect(rangeWinners.map(winner => winner.address)).toEqual([managedAddress]);

  blockWatch.destroy();
});

it('keeps a pending reveal in flight and permits replacement when its canonical inclusion is reorged', async () => {
  const { bidder, blockWatch, accountset } = createReceiptScenario();
  const registry = getOfflineRegistry();
  const client = runtimeClient({ registry, query: {} }) as unknown as ArgonClient;
  blockWatch.subscriptionClient = client;
  const extrinsic = registry.createType('Extrinsic');
  const pending = registry.createType('SignedBlock', { block: { header: { number: 103 }, extrinsics: [] } });
  const included = registry.createType('SignedBlock', {
    block: { header: { number: 104 }, extrinsics: [extrinsic] },
  });
  const reorged = registry.createType('SignedBlock', {
    block: { header: { number: 104, stateRoot: `0x${'11'.repeat(32)}` }, extrinsics: [] },
  });
  let currentBlock = included;
  vi.spyOn(blockWatch, 'getRpcClient').mockResolvedValue(client);
  vi.spyOn(blockWatch, 'getBlock').mockImplementation(async block => {
    if (block.blockNumber === 103) return pending;
    return currentBlock;
  });
  vi.spyOn(blockWatch, 'getEvents').mockResolvedValue([
    {
      phase: { type: 'ApplyExtrinsic', value: 0 },
      event: {
        section: 'transactionPayment',
        method: 'TransactionFeePaid',
        data: { who: accountset.fundingAccountId, actualFee: 100n, tip: 0n },
      },
      topics: [],
    },
  ]);
  const result = receipt(0);
  result.extrinsic.signedHash = extrinsic.hash.toHex();
  result.extrinsic.submittedAtBlockNumber = 103;
  Object.assign(bidder, { revealAttempt: { txResult: result, tip: 0n } });

  try {
    blockWatch.latestHeaders.push({ ...blockHeader(103), blockHash: pending.block.header.hash.toHex() });
    // @ts-expect-error exercise real receipt lookup with only block/event RPC boundaries mocked
    expect(await bidder.reconcileReveal(blockWatch.bestBlockHeader)).toBe(false);
    expect(result.blockNumber).toBeUndefined();

    blockWatch.latestHeaders.push({ ...blockHeader(104), blockHash: included.block.header.hash.toHex() });
    // @ts-expect-error canonical inclusion consumes the nonce without waiting for finalization
    expect(await bidder.reconcileReveal(blockWatch.bestBlockHeader)).toBe(true);
    expect(result.blockNumber).toBe(104);
    expect(result.finalFee).toBe(100n);
    expect(result.isFinalized).toBe(false);

    currentBlock = reorged;
    blockWatch.latestHeaders.pop();
    blockWatch.latestHeaders.push({ ...blockHeader(104), blockHash: reorged.block.header.hash.toHex() });
    // @ts-expect-error the missing canonical receipt now permits a nonce-aware replacement
    expect(await bidder.reconcileReveal(blockWatch.bestBlockHeader)).toBe(true);
    expect(result.isFinalized).toBe(false);
  } finally {
    blockWatch.destroy();
  }
});

it.each([false, true])(
  'reveals a new canonical commitment while its older reveal is unseen (nonce consumed: %s)',
  async consumed => {
    const { bidder, blockWatch, accountset } = createReceiptScenario();
    const registry = getOfflineRegistry();
    const miner = bidder.subaccounts[0].address;
    const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
    const bidMeta = registry.lookup
      .getSiType(pallet.calls.unwrap().type)
      .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
    const nonce = consumed ? 2 : 1;
    let maxHash = '';
    const balance = registry.createType('FrameSystemAccountInfo', { nonce, providers: 1, data: { free: 10_000_000n } });
    const emptyBlock = registry.createType('SignedBlock', { block: { header: { number: 103 }, extrinsics: [] } });
    const snapshot = {
      registry,
      genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
      consts: {
        balances: { existentialDeposit: 10_000n },
        system: { blockHashCount: 256 },
        miningSlot: { bidRevealBlocks: 5, bidIncrements: 10_000n },
      },
      tx: { miningSlot: { bid: { meta: bidMeta } } },
      rpc: {
        chain: {
          getBlock: async () => emptyBlock,
          getBlockHash: async (number: number) =>
            number === 103 ? emptyBlock.block.header.hash : registry.createType('H256', blockHeader(number).blockHash),
        },
      },
      query: {
        system: {
          account: Object.assign(async () => balance, {
            multi: async (addresses: string[]) => addresses.map(() => balance),
          }),
          events: async () => registry.createType('Vec<EventRecord>', []),
        },
        miningSlot: {
          bidsForNextSlotCohort: async () => registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', []),
          pendingBids: {
            multi: async () => [
              registry.createType('Option<PalletMiningSlotPendingBid>', {
                block: 104,
                frame: 10,
                funding: accountset.fundingAccountId,
                miner,
                bid: 10_000n,
                maxHash,
              }),
            ],
          },
          standingBids: { multi: async () => [] },
          auctionAdmissionClosed: async () => false,
          isNextSlotBiddingOpen: async () => true,
        },
      },
    };
    const client = runtimeClient({ ...snapshot, at: async () => snapshot }) as unknown as ArgonClient;
    blockWatch.subscriptionClient = client;
    Object.assign(accountset, { client, isProxy: true });
    Object.assign(bidder, { nextCohortSize: 1, micronotsPerSeat: 10_000n });
    bidder.isBiddingOpen = false;
    maxHash = accountset.miningBidCommitment({
      address: miner,
      bidAmount: 10_000n,
      maxBid: 1_000_000n,
      frameId: 10,
    }).maxHash;
    bidder.callbacks = { loadBidMaxima: async () => ({ [maxHash]: 1_000_000n }) };
    // @ts-expect-error restore the original commitment through the production persistence boundary
    await bidder.initialize();
    const [commitment] = (await client.query.miningSlot.pendingBids.multi([miner])).filter(bid => bid !== null);
    const oldReveal = receipt(1);
    oldReveal.extrinsic.submittedAtBlockNumber = 103;
    Object.assign(bidder, {
      revealAttempt: { txResult: oldReveal, tip: 0n, commitments: [{ ...commitment, block: 100 }] },
    });
    blockWatch.latestHeaders.push(
      { ...blockHeader(103), blockHash: emptyBlock.block.header.hash.toHex() },
      blockHeader(104),
    );
    vi.spyOn(blockWatch, 'getRpcClient').mockResolvedValue(client);
    const transaction = registry.createType('Extrinsic', {
      method: registry.createType('Call', { callIndex: Uint8Array.of(0, 0), args: ['0x0102'] }),
    });
    const submitter = new TxSubmitter(client, transaction as never, accountset.txSigner);
    // Transaction encoding, fee RPC, cryptographic signing, and submission are the external boundaries.
    vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(submitter);
    vi.spyOn(submitter, 'feeEstimate').mockResolvedValue(1_000n);
    vi.spyOn(submitter, 'sign').mockImplementation(async options => {
      transaction.addSignature(
        accountset.txSigner.address,
        registry.createType('MultiSignature', { Sr25519: new Uint8Array(64).fill(1) }).toHex(),
        {
          era: registry.createType('ExtrinsicEra', options?.era ?? 0),
          nonce: registry.createType('u32', options?.nonce ?? nonce).toNumber(),
          tip: options?.tip ?? 0n,
          blockHash: options?.blockHash ?? snapshot.genesisHash.toHex(),
          genesisHash: snapshot.genesisHash,
          method: transaction.method.toHex(),
          specVersion: 1,
          transactionVersion: 1,
        },
      );
      return transaction as never;
    });
    const sent: (typeof transaction)[] = [];
    const replacement = receipt(nonce);
    vi.spyOn(submitter, 'submitSigned').mockImplementation(async signed => {
      sent.push(registry.createType('Extrinsic', signed.toHex()));
      return replacement;
    });
    try {
      // @ts-expect-error run actual header selection, reveal gating and nonce-safe signing
      await bidder.onHeader(blockWatch.bestBlockHeader, false);
      // @ts-expect-error wait for the production reveal workflow
      await bidder.pendingRequest;
      expect(sent).toHaveLength(1);
      expect(sent[0].nonce.toNumber()).toBe(nonce);
      expect(sent[0].tip.toBigInt()).toBe(consumed ? 0n : 100_000n);
      expect(sent[0].era.asMortalEra.death(104)).toBe(110);
      expect(oldReveal.submissionError).toBeUndefined();
      expect(bidder.submittedBidRange).toEqual({ minimum: 10_000n, maximum: 1_000_000n });
    } finally {
      replacement.submissionError = new Error('Synthetic transport closed');
      oldReveal.submissionError = new Error('Synthetic transport closed');
      await bidder.stop(false);
      blockWatch.destroy();
    }
  },
);

it.each(['opening', 'maximum'] as const)(
  'replans an orphaned sponsored %s with its unconsumed nonce before expiry',
  async kind => {
    NetworkConfig.setNetwork('dev-docker');
    const registry = getOfflineRegistry();
    const clients = { events: createTypedEventEmitter() } as MainchainClients;
    const blockWatch = new BlockWatch(clients);
    const frames = new MiningFrames(clients, blockWatch);
    let included = false;
    const blocks = new Map(
      [93, 100, 101, 102].map(number => [
        number,
        registry.createType('SignedBlock', { block: { header: { number }, extrinsics: [] } }),
      ]),
    );
    const account = registry.createType('FrameSystemAccountInfo', {
      nonce: 7,
      providers: 1,
      data: { free: 1_000_000n },
    });
    const snapshot = {
      registry,
      consts: {
        balances: { existentialDeposit: 10_000n },
        system: { blockHashCount: 256 },
        miningSlot: { bidIncrements: 10_000n },
      },
      rpc: {
        chain: {
          getBlockHash: async (number: number) => blocks.get(number)!.block.header.hash,
          getBlock: async (hash: string) =>
            [...blocks.values()].find(block => block.block.header.hash.toHex() === hash)!,
        },
      },
      query: {
        system: {
          account: Object.assign(async () => account, {
            multi: async (addresses: string[]) => addresses.map(() => account),
          }),
          events: async () => registry.createType('Vec<EventRecord>', []),
        },
        ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 100_000n }) },
        miningSlot: {
          bidsForNextSlotCohort: async () =>
            registry.createType(
              'Vec<ArgonPrimitivesBlockSealMiningRegistration>',
              kind === 'maximum' || included
                ? [
                    {
                      accountId: miner,
                      externalFundingAccount: accounts.fundingAccountId,
                      bid: 10_000n,
                      argonots: 10_000n,
                    },
                  ]
                : [],
            ),
          standingBids: {
            multi: async () =>
              kind === 'maximum' || included
                ? [
                    registry.createType('Option<PalletMiningSlotStandingBid>', {
                      max: kind === 'maximum' ? (included ? 30_000n : 20_000n) : 10_000n,
                    }),
                  ]
                : [],
          },
          pendingBids: { multi: async () => [] },
          auctionAdmissionClosed: async () => false,
          isNextSlotBiddingOpen: async () => true,
          nextFrameId: async () => 10,
        },
      },
    };
    const client = runtimeClient({ ...snapshot, at: async () => snapshot }) as unknown as ArgonClient;
    blockWatch.subscriptionClient = client;
    const accounts = new Accountset({
      client,
      fundingAccountId: new Keyring({ type: 'sr25519' }).addFromUri('//Bob').address,
      isProxy: true,
      txSubmitter: new TxSigner(new Keyring({ type: 'sr25519' }).addFromUri('//Alice')),
      subaccountRange: [0],
    });
    const subaccounts = accounts.getAccountsInRange([0]).map(account => ({ ...account, isRebid: false }));
    const miner = subaccounts[0].address;
    const bidder = new RangeCohortBidder(accounts, frames, 10, subaccounts, {
      minBid: 10_000n,
      maxBid: kind === 'maximum' ? 30_000n : 10_000n,
      maxSeats: 1,
    });
    Object.assign(bidder, { nextCohortSize: 1, micronotsPerSeat: 10_000n });
    const publish = (number: number) => {
      const header = { ...BlockWatch.readHeader(blocks.get(number)!.block.header), frameId: 9 };
      blockWatch.latestHeaders.push(header);
      return header;
    };
    publish(100);
    const transaction = registry.createType('Extrinsic', {
      method: registry.createType('Call', { callIndex: Uint8Array.of(0, 0), args: ['0x0102'] }),
    });
    const submitter = new TxSubmitter(client, transaction as never, accounts.txSigner);
    vi.spyOn(accounts, 'createMiningBidTx').mockResolvedValue(submitter);
    vi.spyOn(accounts, 'createMiningBidMaxTx').mockResolvedValue(submitter);
    vi.spyOn(submitter, 'feeEstimate').mockResolvedValue(1_000n);
    vi.spyOn(submitter, 'sign').mockImplementation(async options => {
      transaction.addSignature(
        accounts.txSigner.address,
        registry.createType('MultiSignature', { Sr25519: new Uint8Array(64).fill(1) }).toHex(),
        {
          era: registry.createType('ExtrinsicEra', options?.era ?? 0),
          nonce: registry.createType('u32', options?.nonce ?? 7).toNumber(),
          tip: options?.tip ?? 0n,
          blockHash: options?.blockHash ?? blockHeader(100).blockHash,
          genesisHash: blockHeader(0).blockHash,
          method: transaction.method.toHex(),
          specVersion: 1,
          transactionVersion: 1,
        },
      );
      return transaction as never;
    });
    const sent: (typeof transaction)[] = [];
    const receipts: TxResult[] = [];
    vi.spyOn(submitter, 'submitSigned').mockImplementation(async signed => {
      sent.push(registry.createType('Extrinsic', signed.toHex()));
      const result = new TxResult({
        signedHash: signed.hash.toHex(),
        method: {},
        submittedTime: new Date(0),
        submittedAtBlockNumber: blockWatch.bestBlockHeader.blockNumber,
        accountAddress: accounts.txSigner.address,
        nonce: signed.nonce.toNumber(),
      });
      receipts.push(result);
      return result;
    });
    try {
      // @ts-expect-error exercise actual planning and command preparation against native node snapshots
      await bidder.onHeader(blockWatch.bestBlockHeader, true);
      // @ts-expect-error await the real financial workflow
      await bidder.pendingRequest;
      expect(sent).toHaveLength(1);
      included = true;
      blocks.set(
        101,
        registry.createType('SignedBlock', { block: { header: { number: 101 }, extrinsics: [sent[0]] } }),
      );
      // @ts-expect-error the real observer makes the included attempt available to subsequent planning
      await bidder.onHeader(publish(101), false);
      // @ts-expect-error await any real financial workflow
      await bidder.pendingRequest;
      expect(receipts[0].blockNumber).toBe(101);

      included = false;
      blocks.set(
        101,
        registry.createType('SignedBlock', {
          block: { header: { number: 101, parentHash: `0x${'71'.repeat(32)}` }, extrinsics: [] },
        }),
      );
      blockWatch.latestHeaders.pop();
      // @ts-expect-error canonical orphaning must unblock the planner before the original death block
      await bidder.onHeader(publish(101), false);
      // @ts-expect-error await replacement signing and broadcast
      await bidder.pendingRequest;
      expect(sent).toHaveLength(2);
      expect(sent[1].nonce.toNumber()).toBe(7);
      expect(sent[1].tip.toBigInt()).toBe(100_000n);
      expect(blockWatch.bestBlockHeader.blockNumber).toBeLessThan(108);
      expect(receipts[0].submissionError).toBeUndefined();

      included = true;
      blocks.set(
        102,
        registry.createType('SignedBlock', { block: { header: { number: 102 }, extrinsics: [sent[1]] } }),
      );
      // @ts-expect-error the replacement must publish the actual resulting winning state
      await bidder.onHeader(publish(102), false);
      // @ts-expect-error await the workflow before inspecting the published domain
      await bidder.pendingRequest;
      expect(bidder.myWinningBids.map(bid => bid.address)).toEqual([miner]);
      expect(bidder.submittedBidRange).toEqual({ minimum: 10_000n, maximum: kind === 'maximum' ? 30_000n : 10_000n });
      expect(bidder.isAwaitingBidApplication).toBe(false);
    } finally {
      for (const receipt of receipts) receipt.submissionError ??= new Error('Synthetic transport closed');
      await bidder.stop(false);
      blockWatch.destroy();
    }
  },
);

it('publishes the finalized bid when its first inclusion header lookup fails', async () => {
  const { bidder, blockWatch, accountset, bid } = createReceiptScenario();
  const header = blockHeader(101);
  const getHeader = vi
    .spyOn(blockWatch, 'getHeader')
    .mockRejectedValueOnce(new Error('temporary RPC failure'))
    .mockResolvedValue(header);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const result = receipt(0);
  // @ts-expect-error exercise the real receipt observer at its external transaction boundary
  bidder.trackReceipt(result, 108, { ...bid, txResult: result, deathBlock: 108 });
  blockWatch.latestHeaders.push(header);
  await result.setSeenInBlock(accountset.client, {
    blockNumber: 101,
    blockHash: hexToU8a(header.blockHash),
    extrinsicIndex: 0,
    events: [],
  });
  await vi.waitFor(() => expect(getHeader).toHaveBeenCalledOnce());
  expect(bidder.lastBid).toBeUndefined();

  await result.setFinalized(accountset.client);
  await vi.waitFor(() => expect(bidder.lastBid?.isFinalized).toBe(true));
  expect(bidder.lastBid).toMatchObject({ submittedAtTick: 100, microgonsPerSeat: 10_000n, seats: 1, seatsWon: 0 });
  await bidder.stop(false);
  blockWatch.destroy();
});

it('keeps a newer included bid when an older bid finalizes in the same tick', async () => {
  const { bidder, blockWatch, accountset, bid } = createReceiptScenario();
  vi.spyOn(blockWatch, 'getHeader').mockImplementation(async block =>
    blockHeader(typeof block === 'number' ? block : block.blockNumber),
  );
  const first = receipt(0);
  // @ts-expect-error exercise the real receipt observer at its external transaction boundary
  bidder.trackReceipt(first, 108, { ...bid, txResult: first, deathBlock: 108 });
  blockWatch.latestHeaders.push(blockHeader(101));
  await first.setSeenInBlock(accountset.client, {
    blockNumber: 101,
    blockHash: hexToU8a(blockHeader(101).blockHash),
    extrinsicIndex: 0,
    events: [],
  });
  await vi.waitFor(() => expect(bidder.lastBid?.microgonsPerSeat).toBe(10_000n));

  const second = receipt(1);
  // @ts-expect-error exercise overlapping real receipt observers, with only header RPC mocked
  bidder.trackReceipt(second, 115, {
    txResult: second,
    deathBlock: 115,
    ...bid,
    subaccounts: [...bid.subaccounts],
    microgonsPerSeat: 20_000n,
  });
  blockWatch.latestHeaders.push(blockHeader(107));
  await second.setSeenInBlock(accountset.client, {
    blockNumber: 107,
    blockHash: hexToU8a(blockHeader(107).blockHash),
    extrinsicIndex: 0,
    events: [],
  });
  await vi.waitFor(() => expect(bidder.lastBid?.microgonsPerSeat).toBe(20_000n));
  await first.setFinalized(accountset.client);
  await new Promise(setImmediate);
  expect(bidder.lastBid).toMatchObject({ submittedAtTick: 100, microgonsPerSeat: 20_000n, isFinalized: false });

  await second.setFinalized(accountset.client);
  await vi.waitFor(() => expect(bidder.lastBid?.isFinalized).toBe(true));
  expect(bidder.lastBid?.microgonsPerSeat).toBe(20_000n);
  await bidder.stop(false);
  blockWatch.destroy();
});

it('clears its published pending bid when receipt reconciliation fails before finalization', async () => {
  const { bidder, blockWatch, accountset, bid } = createReceiptScenario();
  const header = blockHeader(101);
  vi.spyOn(blockWatch, 'getHeader').mockResolvedValue(header);
  const result = receipt(0);
  // @ts-expect-error exercise the real observer of the submitted transaction
  bidder.trackReceipt(result, 108, { ...bid, maxMicrogonsPerSeat: 2_000_000n, txResult: result, deathBlock: 108 });
  expect(bidder.isAwaitingBidApplication).toBe(true);
  bidder.updateBiddingOptions({ ...bidder.options, maxBid: 3_000_000n }, bidder.subaccounts);
  expect(bidder.pendingBidRange).toEqual({ minimum: 10_000n, maximum: 2_000_000n });
  blockWatch.latestHeaders.push(header);
  await result.setSeenInBlock(accountset.client, {
    blockNumber: 101,
    blockHash: hexToU8a(header.blockHash),
    extrinsicIndex: 0,
    events: [],
  });
  await vi.waitFor(() => expect(bidder.lastBid?.isFinalized).toBe(false));
  expect(bidder.isAwaitingBidApplication).toBe(false);
  expect(bidder.pendingBidRange).toBeUndefined();

  result.submissionError = new Error('Recovered bid transaction was reorged before finalization');
  await vi.waitFor(() => expect(bidder.lastBid).toBeUndefined());
  expect(bidder.isAwaitingBidApplication).toBe(false);
  expect(bidder.pendingBidRange).toBeUndefined();
  await bidder.stop(false);
  blockWatch.destroy();
});

it.for([
  {
    name: 'adds a fourth seat without reserving the three higher ceilings',
    minimum: 0n,
    paid: [100_000n, 100_000n, 100_000n],
    free: 400_000n,
    maximum: 500_000n,
    cohort: 4,
    goal: 4,
    stake: 2,
    rivals: [150_000n],
    count: 1,
    opening: 160_000n,
  },
  {
    name: 'chooses the most seats affordable at competitive prices',
    minimum: 0n,
    paid: [100_000n, 100_000n, 100_000n],
    free: 400_000n,
    maximum: 500_000n,
    cohort: 5,
    goal: 5,
    stake: 2,
    rivals: [120_000n, 150_000n],
    count: 1,
    opening: 130_000n,
  },
  {
    name: 'recycles an expensive paid floor to fund more inexpensive seats',
    minimum: 0n,
    paid: [80_000n, 10_000n, 10_000n],
    free: 5_000n,
    maximum: 100_000n,
    cohort: 4,
    goal: 4,
    stake: 2,
    rivals: [10_000n],
    count: 2,
    opening: 20_000n,
  },
  {
    name: 'cannot spend paid escrow on the fee for replacement seats',
    minimum: 0n,
    paid: [100_000n, 100_000n, 100_000n],
    free: 0n,
    maximum: 500_000n,
    cohort: 4,
    goal: 4,
    stake: 2,
    rivals: [10_000n],
    count: 0,
    opening: undefined,
  },
  {
    name: 'raises only bids below the custom floor with the seat goal already met and no free stake',
    minimum: 150_000n,
    paid: [100_000n, 150_000n, 200_000n],
    free: 51_000n,
    maximum: 500_000n,
    cohort: 3,
    goal: 3,
    stake: 0,
    rivals: [],
    count: 1,
    opening: 150_000n,
    raiseIndices: [0],
  },
  {
    name: 'can replace an expensive seat when custom-low increases are unaffordable',
    minimum: 20_000n,
    paid: [80_000n, 10_000n, 10_000n],
    free: 5_000n,
    maximum: 100_000n,
    cohort: 4,
    goal: 4,
    stake: 2,
    rivals: [10_000n],
    count: 2,
    opening: 20_000n,
  },
  {
    name: 'raises an affordable subset using only the increase plus its fee',
    minimum: 150_000n,
    paid: [10_000n, 140_000n, 150_000n, 200_000n],
    free: 11_000n,
    maximum: 500_000n,
    cohort: 4,
    goal: 4,
    stake: 0,
    rivals: [],
    count: 1,
    opening: 150_000n,
    raiseIndices: [1],
  },
  {
    name: 'keeps the paid bid when the increase is funded but its fee is not',
    minimum: 150_000n,
    paid: [100_000n],
    free: 50_000n,
    maximum: 500_000n,
    cohort: 1,
    goal: 1,
    stake: 0,
    rivals: [],
    count: 0,
    opening: undefined,
    raiseIndices: [],
  },
])('shares the wallet rather than protecting every maximum: $name', async scenario => {
  const { bidder, accountset, blockWatch } = createReceiptScenario();
  const registry = getOfflineRegistry();
  const accounts = accountset.getAccountsInRange(getRange(0, 7)).map(account => ({ ...account, isRebid: false }));
  const fundingAddress = accountset.fundingAccountId;
  const rivalFunder = new Keyring({ type: 'sr25519' }).addFromUri('//Bob').address;
  bidder.subaccounts = accounts;
  for (const account of accounts) bidder.myAddresses.add(account.address);
  Object.assign(bidder, { nextCohortSize: scenario.cohort, minIncrement: 10_000n, micronotsPerSeat: 10_000n });
  bidder.options = { minBid: scenario.minimum, maxBid: scenario.maximum, maxSeats: scenario.goal };
  bidder.currentBids.bids = scenario.paid.map((paid, index) => ({
    address: accounts[index].address,
    fundingAddress,
    bidMicrogons: paid,
    maxMicrogons: scenario.maximum,
    fundedMaxMicrogons: scenario.maximum,
    micronotsStaked: 10_000n,
    bidAtTick: 100,
  }));
  const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
  const bidMeta = registry.lookup
    .getSiType(pallet.calls.unwrap().type)
    .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
  const registrations = registry.createType(
    'Vec<ArgonPrimitivesBlockSealMiningRegistration>',
    scenario.rivals.map((maximum, index) => ({
      accountId: new Keyring({ type: 'sr25519' }).addFromUri(`//Bob//${index}`).address,
      externalFundingAccount: rivalFunder,
      bid: maximum,
    })),
  );
  // These rivals share a budget large enough to fund their stated prices.
  const standing = scenario.rivals.map((maximum, position) =>
    registry.createType('Option<PalletMiningSlotStandingBid>', {
      bid: maximum,
      max: maximum,
      fixed: true,
      submittedAt: 1,
      position,
    }),
  );
  const api = runtimeClient({
    registry,
    genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
    consts: {
      balances: { existentialDeposit: 10_000n },
      miningSlot: { bidIncrements: 10_000n, sharedBidBudgetVersion: 1 },
    },
    tx: { miningSlot: { bid: { meta: bidMeta } } },
    query: {
      system: {
        account: Object.assign(
          async () =>
            registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free: scenario.free + 10_000n } }),
          {
            multi: async (addresses: string[]) =>
              addresses.map(address =>
                registry.createType('FrameSystemAccountInfo', {
                  providers: 1,
                  data: { free: address === fundingAddress ? scenario.free + 10_000n : 5_000_000n },
                }),
              ),
          },
        ),
      },
      ownership: {
        account: async () =>
          registry.createType('PalletBalancesAccountData', { free: BigInt(scenario.stake) * 10_000n }),
      },
      miningSlot: { bidsForNextSlotCohort: async () => registrations, standingBids: { multi: async () => standing } },
    },
  });
  Object.assign(accountset, { client: api });
  const submitter = new TxSubmitter(
    api as unknown as ArgonClient,
    registry.createType('Extrinsic') as never,
    accountset.txSigner,
  );
  vi.spyOn(submitter, 'feeEstimate').mockResolvedValue(1_000n);
  vi.spyOn(accountset, 'createMiningBidTx').mockResolvedValue(submitter);
  vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(submitter);
  try {
    const bids = await api.query.miningSlot.bidsForNextSlotCohort();
    const { walletDemand } = await Mining.fetchAuctionFunding({
      client: api as unknown as ArgonClient,
      bids,
      fundingAccountId: fundingAddress,
    });
    // @ts-expect-error run the real planner with chain records and fee estimation as the external boundaries
    const plan = await bidder.planBid({
      header: blockHeader(100),
      options: bidder.options,
      api: api as unknown as ArgonClient,
      walletDemand,
      account: await api.query.system.account(accountset.fundingAccountId),
    });
    const expectedKind = scenario.raiseIndices !== undefined ? 'increase' : 'opening';
    expect(plan?.kind).toBe(scenario.count ? expectedKind : undefined);
    expect(plan?.maxBid).toBe(scenario.count ? scenario.maximum : undefined);
    expect(bidder.nextBid?.subaccounts ?? []).toEqual(
      scenario.raiseIndices !== undefined
        ? scenario.raiseIndices.map(index => accounts[index].address)
        : accounts.slice(3, 3 + scenario.count).map(account => account.address),
    );
    expect(bidder.nextBid?.microgonsPerSeat).toBe(scenario.opening);
    expect(bidder.currentBids.bids.map(bid => bid.maxMicrogons)).toEqual(scenario.paid.map(() => scenario.maximum));
    if (scenario.count === 0 && scenario.minimum === 0n) {
      expect(
        Mining.projectAuctionSeats({
          auction: {
            frameId: 9,
            blockNumber: 100,
            seatCount: scenario.cohort,
            seatGoal: scenario.goal,
            bidIncrement: 10_000n,
            minimumBid: 0n,
            micronotsPerSeat: 10_000n,
            availableMinerCount: accounts.length - scenario.paid.length,
            paidBids: bidder.currentBids.bids.map(bid => bid.bidMicrogons),
            fundedMicrogons: 300_000n,
            protectedMicrogons: 10_000n,
            rivalMaximums: walletDemand.flatMap(wallet => wallet.maxima),
            isBiddingOpen: true,
          },
          capital: { microgons: 10_000n, micronots: 20_000n },
          maximumBid: scenario.maximum,
          minimumBid: 100_000n,
          estimatedTransactionFee: 1_000n,
        }),
      ).toMatchObject({ estimatedSeats: 4, fundingShortfall: { microgons: 2_000n, micronots: 0n } });
    }
  } finally {
    blockWatch.destroy();
  }
});

it('publishes funding before an uncompetitive ceiling and reevaluates when capital arrives', async () => {
  const { bidder, accountset, blockWatch } = createReceiptScenario();
  const registry = getOfflineRegistry();
  const capacities: ICohortBidCapacity[] = [];
  bidder.callbacks = { onBidParamsAdjusted: capacity => capacities.push(capacity) };
  const accounts = accountset.getAccountsInRange([0, 1, 2]).map(account => ({ ...account, isRebid: false }));
  bidder.subaccounts = accounts;
  for (const account of accounts) bidder.myAddresses.add(account.address);
  Object.assign(bidder, { nextCohortSize: 3, minIncrement: 10_000n, micronotsPerSeat: 10_000n });
  let free = 10_000n;
  const api = runtimeClient({
    registry,
    consts: { balances: { existentialDeposit: 10_000n } },
    query: {
      system: {
        account: async () => registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free } }),
      },
      ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 30_000n }) },
    },
  });
  Object.assign(accountset, { client: api });
  const submitter = new TxSubmitter(
    api as unknown as ArgonClient,
    registry.createType('Extrinsic') as never,
    accountset.txSigner,
  );
  const feeQuote = vi.spyOn(submitter, 'feeEstimate').mockResolvedValue(1_000n);
  vi.spyOn(accountset, 'createMiningBidTx').mockResolvedValue(submitter);
  vi.spyOn(accountset, 'createMiningBidMaxTx').mockResolvedValue(submitter);
  vi.spyOn(blockWatch, 'getHeader').mockImplementation(async () => blockWatch.bestBlockHeader);
  const rivalFundingAddress = new Keyring({ type: 'sr25519' }).addFromUri('//Bob').address;

  try {
    for (const [index, step] of [
      { free: 10_000n, maximum: 400_000n, reason: 'insufficient-argon-balance', seats: 0 },
      { free: 520_000n, maximum: 400_000n, reason: 'insufficient-argon-balance', seats: 0 },
      { free: 521_000n, maximum: 400_000n, reason: 'max-bid-too-low', seats: 0 },
      { free: 521_000n, maximum: 510_000n, reason: 'insufficient-argon-balance', seats: 1 },
    ].entries()) {
      free = step.free;
      bidder.options = { minBid: 0n, maxBid: step.maximum, maxSeats: 3 };
      blockWatch.latestHeaders.push(blockHeader(101 + index));
      // @ts-expect-error run the real planner with balances and fee quotes as the external boundaries
      const plan = await bidder.planBid({
        header: blockWatch.bestBlockHeader,
        options: bidder.options,
        api: api as unknown as ArgonClient,
        walletDemand: [{ fundingAddress: rivalFundingAddress, maxima: [2_000_000n, 900_000n, 500_000n] }],
        account: await api.query.system.account(accountset.fundingAccountId),
      });
      expect(capacities.at(-1)).toMatchObject({
        reason: step.reason,
        winningBidCount: 0,
        maxSeats: step.seats,
      });
      if (step.seats) {
        expect(plan).toMatchObject({ kind: 'opening', maxBid: 510_000n });
        expect(bidder.nextBid).toMatchObject({ microgonsPerSeat: 510_000n, subaccounts: [accounts[0].address] });
      } else {
        expect(plan).toBeUndefined();
        expect(bidder.nextBid).toBeUndefined();
      }
      // No quote is needed when principal is unaffordable; only the next admission needs a quote otherwise.
      expect(feeQuote.mock.calls.length).toBe(index === 0 ? 0 : 1);
      feeQuote.mockClear();
    }
  } finally {
    blockWatch.destroy();
  }
});

it.for([
  { free: 0n, seats: 0, quotes: 2 },
  { free: 15_000n, seats: 7, quotes: 20 },
])('bounds fee queries while choosing an affordable batch with $free free microgons', async scenario => {
  const { bidder, accountset, blockWatch } = createReceiptScenario();
  const registry = getOfflineRegistry();
  const accounts = accountset.getAccountsInRange(getRange(0, 144)).map(account => ({ ...account, isRebid: false }));
  bidder.subaccounts = accounts;
  bidder.options = { minBid: 0n, maxBid: 1_000_000n, maxSeats: 144 };
  for (const account of accounts) bidder.myAddresses.add(account.address);
  Object.assign(bidder, { nextCohortSize: 144, minIncrement: 10_000n, micronotsPerSeat: 10_000n });
  const pallet = registry.metadata.pallets.find(entry => entry.name.eq('MiningSlot'))!;
  const bidMeta = registry.lookup
    .getSiType(pallet.calls.unwrap().type)
    .def.asVariant.variants.find(entry => entry.name.eq('bid'))!;
  const api = runtimeClient({
    registry,
    genesisHash: registry.createType('H256', `0x${'00'.repeat(32)}`),
    consts: {
      balances: { existentialDeposit: 10_000n },
      miningSlot: { sharedBidBudgetVersion: 1 },
    },
    tx: { miningSlot: { bid: { meta: bidMeta } } },
    query: {
      system: {
        account: async () =>
          registry.createType('FrameSystemAccountInfo', { providers: 1, data: { free: scenario.free + 10_000n } }),
      },
      ownership: { account: async () => registry.createType('PalletBalancesAccountData', { free: 1_440_000n }) },
    },
  });
  Object.assign(accountset, { client: api });
  let feeQuotes = 0;
  const quote = (count: number) => {
    const submitter = new TxSubmitter(
      api as unknown as ArgonClient,
      registry.createType('Extrinsic') as never,
      accountset.txSigner,
    );
    vi.spyOn(submitter, 'feeEstimate').mockImplementation(async () => {
      feeQuotes += 1;
      return BigInt(count) * 1_000n;
    });
    return submitter;
  };
  vi.spyOn(accountset, 'createMiningBidTx').mockImplementation(async ({ subaccounts }) => quote(subaccounts.length));
  vi.spyOn(accountset, 'createMiningBidMaxTx').mockImplementation(async ({ bids }) => quote(bids.length));
  try {
    // @ts-expect-error chain balance and transaction fee queries are the external boundaries
    const plan = await bidder.planBid({
      header: blockHeader(100),
      options: bidder.options,
      api: api as unknown as ArgonClient,
      walletDemand: [],
      account: await api.query.system.account(accountset.fundingAccountId),
    });
    if (scenario.seats) {
      expect(plan).toMatchObject({ kind: 'opening', maxBid: 1_000_000n });
      expect(bidder.nextBid?.subaccounts).toEqual(accounts.slice(0, scenario.seats).map(account => account.address));
      expect(bidder.nextBid?.microgonsPerSeat).toBe(0n);
    } else {
      expect(plan).toBeUndefined();
      expect(bidder.nextBid).toBeUndefined();
    }
    expect(feeQuotes).toBeLessThanOrEqual(scenario.quotes);
  } finally {
    blockWatch.destroy();
  }
});

function createReceiptScenario(client?: ArgonClient) {
  NetworkConfig.setNetwork('dev-docker');
  const clients = { events: createTypedEventEmitter() } as MainchainClients;
  const blockWatch = new BlockWatch(clients);
  if (client) blockWatch.subscriptionClient = client;
  blockWatch.latestHeaders.push(blockHeader(100));
  const frames = new MiningFrames(clients, blockWatch);
  const accountset = new Accountset({
    client: blockWatch.subscriptionClient,
    txSubmitter: new TxSigner(new Keyring({ type: 'sr25519' }).addFromUri('//Alice')),
    sessionMiniSecretOrMnemonic: mnemonicGenerate(),
  });
  const accounts = accountset.getAccountsInRange([0]).map(account => ({ ...account, isRebid: false }));
  const bidder = new RangeCohortBidder(accountset, frames, 10, accounts, { minBid: 10_000n, maxBid: 1_000_000n });
  const bid = {
    microgonsPerSeat: 10_000n,
    subaccounts: accounts.map(account => account.address),
    alreadyWinningSeats: 0,
    bidAtTick: 100,
    tip: 0n,
  };
  return { bidder, blockWatch, accountset, bid };
}

function receipt(nonce: number) {
  return new TxResult({
    signedHash: `0x${(nonce + 1).toString(16).padStart(64, '0')}`,
    method: {},
    submittedTime: new Date(0),
    submittedAtBlockNumber: 100,
    accountAddress: 'synthetic-signer',
    nonce,
  });
}

function blockHeader(blockNumber: number): IBlockHeaderInfo {
  return {
    blockNumber,
    blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
    parentHash: `0x${'00'.repeat(32)}`,
    tick: 100,
    frameId: 9,
    frameRewardTicksRemaining: 20,
    isFinalized: false,
    blockTime: 100_000,
    author: '',
  };
}
