import {
  Accountset,
  BlockWatch,
  createArgonClient,
  RangeCohortBidder,
  getRange,
  type IBlockHeaderInfo,
  type MiningFrames,
  type MainchainClients,
  TransactionEvents,
  TxResult,
  TxSigner,
} from '../src/index.ts';
import { sudo } from '@argonprotocol/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getOfflineRegistry, mnemonicGenerate } from '@argonprotocol/mainchain';
import { createTypedEventEmitter } from '../src/utils.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Mining bid receipt tracking', () => {
  let accountset: Accountset;
  const subaccountRange = getRange(0, 49);
  beforeAll(() => {
    accountset = new Accountset({
      client: null as any,
      txSubmitter: new TxSigner(sudo()),
      subaccountRange,
      sessionMiniSecretOrMnemonic: mnemonicGenerate(),
      name: 'alice',
    });
  });

  it('publishes sponsored inclusion and finalized fees before mortality using only the submitting node', async () => {
    const { bidder, watch, blocks, result, publish } = createSponsoredReceiptScenario();
    try {
      // @ts-expect-error exercise the production receipt observer without a transaction subscription
      const completion = bidder.trackReceipt(result, 108);
      publish(101);
      await vi.waitFor(() => expect(result.blockNumber).toBe(101));
      expect(result.finalFee).toBe(123n);
      expect(result.isFinalized).toBe(false);

      watch.latestHeaders.splice(
        0,
        watch.latestHeaders.length,
        BlockWatch.readHeader(blocks.get(101)!.block.header, true),
      );
      watch.events.emit('finalized', [watch.finalizedBlockHeader]);
      await completion;
      expect(result.isFinalized).toBe(true);
      expect(bidder.txFees).toBe(123n);
      expect(watch.bestBlockHeader.blockNumber).toBeLessThan(108);
    } finally {
      result.submissionError ??= new Error('Synthetic transport closed');
      watch.destroy();
    }
  });

  it('retires an orphaned sponsored inclusion only after finalized absence and retries local read failures', async () => {
    const { bidder, watch, blocks, result, publish, client } = createSponsoredReceiptScenario();
    const miner = bidder.subaccounts[0].address;
    const attempt = { txResult: result, deathBlock: 108, tip: 0n, microgonsPerSeat: 10_000n, subaccounts: [miner] };
    try {
      // @ts-expect-error the real bidder owns inclusion, orphaning, and terminal failure
      const completion = bidder.trackReceipt(result, 108, attempt);
      publish(101);
      await vi.waitFor(() => expect(bidder.lastBid?.isFinalized).toBe(false));
      expect(bidder.isBidInProgress).toBe(false);

      const registry = getOfflineRegistry();
      blocks.set(
        101,
        registry.createType('SignedBlock', {
          block: { header: { number: 101, parentHash: `0x${'12'.repeat(32)}` }, extrinsics: [] },
        }),
      );
      watch.latestHeaders.pop();
      publish(101);
      await vi.waitFor(() => expect(attempt).toMatchObject({ needsReplacement: true }));
      expect(bidder.lastBid).toBeUndefined();
      expect(result.submissionError).toBeUndefined();

      const read = vi
        .spyOn(client.rpc.chain, 'getBlockHash')
        .mockRejectedValueOnce(new Error('Synthetic local node unavailable'));
      publish(102);
      await new Promise(setImmediate);
      expect(result.submissionError).toBeUndefined();
      read.mockRestore();
      publish(108);
      await new Promise(setImmediate);
      expect(result.submissionError).toBeUndefined();

      watch.latestHeaders.splice(
        0,
        watch.latestHeaders.length,
        BlockWatch.readHeader(blocks.get(108)!.block.header, true),
      );
      watch.events.emit('finalized', [watch.finalizedBlockHeader]);
      await completion;
      expect(result.submissionError?.message).toBe('Bid transaction expired before block inclusion');
      expect(bidder.lastBid).toBeUndefined();
      expect(bidder.txFees).toBe(0n);
    } finally {
      result.submissionError ??= new Error('Synthetic transport closed');
      watch.destroy();
    }
  });

  it('permits replacing an observed reveal when its block is orphaned and the same commitment returns', async () => {
    const { bidder, watch, blocks, result, publish } = createSponsoredReceiptScenario();
    const registry = getOfflineRegistry();
    const miner = bidder.subaccounts[0].address;
    const pendingClient = createArgonClient({
      registry,
      query: {
        miningSlot: {
          pendingBids: async () =>
            registry.createType('Option<PalletMiningSlotPendingBid>', {
              miner,
              funding: bidder.accountset.fundingAccountId,
              frame: 10,
              block: 100,
              bid: 10_000n,
              max: null,
              maxHash: `0x${'33'.repeat(32)}`,
            }),
        },
      },
    } as unknown as Parameters<typeof createArgonClient>[0]);
    const commitment = (await pendingClient.query.miningSlot.pendingBids(miner))!;
    const reveal = { txResult: result, tip: 0n, commitments: [commitment] };
    Object.assign(bidder, { revealAttempt: reveal });
    try {
      // @ts-expect-error observe the reveal as revealMaxima does, without an opening/maximum attempt
      void bidder.trackReceipt(result, 106);
      publish(101);
      // @ts-expect-error wait for the real shared receipt observer
      await bidder.reconcileSponsoredReceipts();
      expect(result.blockNumber).toBe(101);
      expect(reveal).not.toHaveProperty('inclusion');

      blocks.set(
        101,
        registry.createType('SignedBlock', {
          block: { header: { number: 101, parentHash: `0x${'34'.repeat(32)}` }, extrinsics: [] },
        }),
      );
      watch.latestHeaders.pop();
      publish(101);
      // @ts-expect-error reconcile canonical absence while the commitment's reveal window remains open
      await bidder.reconcileSponsoredReceipts();
      // @ts-expect-error production reveal selection must use the observer's previous inclusion evidence
      expect(await bidder.reconcileReveal(watch.bestBlockHeader, [commitment])).toBe(true);
      expect(result.isFinalized).toBe(false);
      expect(result.submissionError).toBeUndefined();
    } finally {
      result.submissionError ??= new Error('Synthetic transport closed');
      watch.destroy();
    }
  });

  it('does not search when transaction tracking reports finalization normally', async () => {
    const deathBlock = 108;
    const { blockWatch, cohortBidder, includedBlock, txResult } = createBidRecoveryHarness(accountset);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash');

    // @ts-expect-error exercise the real bidder receipt tracking boundary
    void cohortBidder.trackReceipt(txResult, deathBlock);
    const found = createFoundTransaction(includedBlock);
    await txResult.setSeenInBlock(accountset.client, {
      blockHash: Uint8Array.from({ length: 32 }, () => 1),
      blockNumber: found.blockNumber,
      events: found.extrinsicEvents,
      extrinsicIndex: found.extrinsicIndex,
    });
    await txResult.setFinalized(accountset.client);

    const deathHeader = createBlockHeader(deathBlock, `0x${'08'.repeat(32)}`);
    Object.assign(blockWatch, { bestBlockHeader: deathHeader });
    blockWatch.events.emit('best-blocks', [deathHeader]);
    await new Promise(setImmediate);

    expect(findTransaction).not.toHaveBeenCalled();
  });

  it('searches once at mortality and expires an absent transaction', async () => {
    const deathBlock = 108;
    const { blockWatch, cohortBidder, txResult } = createBidRecoveryHarness(accountset);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);

    // @ts-expect-error exercise the real bidder receipt tracking boundary
    void cohortBidder.trackReceipt(txResult, deathBlock);
    const previousHeader = createBlockHeader(deathBlock - 1, `0x${'07'.repeat(32)}`);
    Object.assign(blockWatch, { bestBlockHeader: previousHeader });
    blockWatch.events.emit('best-blocks', [previousHeader]);
    await new Promise(setImmediate);
    expect(findTransaction).not.toHaveBeenCalled();

    const deathHeader = createBlockHeader(deathBlock, `0x${'08'.repeat(32)}`);
    Object.assign(blockWatch, { bestBlockHeader: deathHeader });
    blockWatch.events.emit('best-blocks', [deathHeader]);
    blockWatch.events.emit('best-blocks', [deathHeader]);

    await expect(txResult.waitForInFirstBlock).rejects.toThrow('Bid transaction expired before block inclusion');
    await expect(txResult.waitForFinalizedBlock).rejects.toThrow('Bid transaction expired before block inclusion');
    expect(findTransaction).toHaveBeenCalledTimes(1);
  });

  it('finalizes a silently included transaction recovered at mortality', async () => {
    const deathBlock = 108;
    const { blockWatch, cohortBidder, getFinalizedHash, includedBlock, txResult } =
      createBidRecoveryHarness(accountset);
    const findTransaction = vi
      .spyOn(TransactionEvents, 'findByExtrinsicHash')
      .mockResolvedValue(createFoundTransaction(includedBlock));

    // @ts-expect-error exercise the real bidder receipt tracking boundary
    void cohortBidder.trackReceipt(txResult, deathBlock);
    const deathHeader = createBlockHeader(deathBlock, `0x${'08'.repeat(32)}`);
    Object.assign(blockWatch, { bestBlockHeader: deathHeader });
    blockWatch.events.emit('best-blocks', [deathHeader]);

    await expect(txResult.waitForInFirstBlock).resolves.toHaveLength(32);
    expect(findTransaction).toHaveBeenCalledTimes(1);
    await new Promise(setImmediate);

    const finalizedHeader = { ...includedBlock, isFinalized: true };
    Object.assign(blockWatch, { finalizedBlockHeader: finalizedHeader });
    blockWatch.events.emit('finalized', [finalizedHeader]);

    await expect(txResult.waitForFinalizedBlock).resolves.toHaveLength(32);
    expect(getFinalizedHash).toHaveBeenCalledWith(includedBlock.blockNumber);

    await new Promise(setImmediate);
    blockWatch.events.emit('best-blocks', [deathHeader]);
    blockWatch.events.emit('finalized', [finalizedHeader]);
    await new Promise(setImmediate);
    expect(findTransaction).toHaveBeenCalledTimes(1);
    expect(getFinalizedHash).toHaveBeenCalledTimes(1);
  });

  it('finalizes when transaction tracking stops after reporting inclusion', async () => {
    const deathBlock = 108;
    const { blockWatch, cohortBidder, includedBlock, txResult } = createBidRecoveryHarness(accountset);
    const found = createFoundTransaction(includedBlock);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(found);

    // @ts-expect-error exercise the real bidder receipt tracking boundary
    void cohortBidder.trackReceipt(txResult, deathBlock);
    await txResult.setSeenInBlock(accountset.client, {
      blockHash: Uint8Array.from({ length: 32 }, () => 1),
      blockNumber: found.blockNumber,
      events: found.extrinsicEvents,
      extrinsicIndex: found.extrinsicIndex,
    });

    const deathHeader = createBlockHeader(deathBlock, `0x${'08'.repeat(32)}`);
    Object.assign(blockWatch, { bestBlockHeader: deathHeader });
    blockWatch.events.emit('best-blocks', [deathHeader]);
    await new Promise(setImmediate);

    const finalizedHeader = { ...includedBlock, isFinalized: true };
    Object.assign(blockWatch, { finalizedBlockHeader: finalizedHeader });
    blockWatch.events.emit('finalized', [finalizedHeader]);

    await expect(txResult.waitForFinalizedBlock).resolves.toHaveLength(32);
    expect(findTransaction).toHaveBeenCalledTimes(1);
  });

  it('rejects a recovered transaction reorged before finalization', async () => {
    const deathBlock = 108;
    const { blockWatch, cohortBidder, getFinalizedHash, includedBlock, txResult } =
      createBidRecoveryHarness(accountset);
    vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(createFoundTransaction(includedBlock));
    getFinalizedHash.mockResolvedValue(`0x${'02'.repeat(32)}`);

    // @ts-expect-error exercise the real bidder receipt tracking boundary
    void cohortBidder.trackReceipt(txResult, deathBlock);
    const deathHeader = createBlockHeader(deathBlock, `0x${'08'.repeat(32)}`);
    Object.assign(blockWatch, { bestBlockHeader: deathHeader });
    blockWatch.events.emit('best-blocks', [deathHeader]);

    await expect(txResult.waitForInFirstBlock).resolves.toHaveLength(32);
    await new Promise(setImmediate);

    const finalizedHeader = { ...includedBlock, isFinalized: true };
    Object.assign(blockWatch, { finalizedBlockHeader: finalizedHeader });
    blockWatch.events.emit('finalized', [finalizedHeader]);

    await expect(txResult.waitForFinalizedBlock).rejects.toThrow(
      'Recovered bid transaction was reorged before finalization',
    );
  });

  it('reports an actionable error when mortality lookup remains unavailable', async () => {
    const deathBlock = 108;
    const { blockWatch, cohortBidder, txResult } = createBidRecoveryHarness(accountset);
    const findTransaction = vi
      .spyOn(TransactionEvents, 'findByExtrinsicHash')
      .mockRejectedValue(new Error('temporary rpc failure'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // @ts-expect-error exercise the real bidder receipt tracking boundary
    void cohortBidder.trackReceipt(txResult, deathBlock);
    const deathHeader = createBlockHeader(deathBlock, `0x${'08'.repeat(32)}`);
    Object.assign(blockWatch, { bestBlockHeader: deathHeader });
    vi.useFakeTimers();
    try {
      blockWatch.events.emit('best-blocks', [deathHeader]);
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    await expect(txResult.waitForInFirstBlock).rejects.toThrow('Bid inclusion could not be verified');
    await expect(txResult.waitForFinalizedBlock).rejects.toThrow('Bid inclusion could not be verified');
    expect(findTransaction).toHaveBeenCalledTimes(5);
  });
});

function createSponsoredReceiptScenario() {
  const registry = getOfflineRegistry();
  const extrinsic = registry.createType('Extrinsic');
  const blocks = new Map(
    Array.from({ length: 9 }, (_, i) => {
      const number = 100 + i;
      return [
        number,
        registry.createType('SignedBlock', {
          block: { header: { number }, extrinsics: number === 101 ? [extrinsic] : [] },
        }),
      ];
    }),
  );
  const payment = registry.metadata.pallets.find(pallet => pallet.name.eq('TransactionPayment'))!;
  const paid = registry.lookup
    .getSiType(payment.events.unwrap().type)
    .def.asVariant.variants.find(event => event.name.eq('TransactionFeePaid'))!;
  const eventIndex = Uint8Array.of(payment.index.toNumber(), paid.index.toNumber());
  const FeeData = registry.findMetaEvent(eventIndex);
  const eventData = new FeeData(registry, [sudo().address, 123n, 0n]);
  const snapshot = {
    registry,
    rpc: {
      chain: {
        getBlockHash: async (number: number) => blocks.get(number)!.block.header.hash,
        getBlock: async (hash: string) => [...blocks.values()].find(block => block.block.header.hash.toHex() === hash)!,
      },
    },
    query: {
      system: {
        events: async () =>
          registry.createType('Vec<EventRecord>', [
            {
              phase: { ApplyExtrinsic: 0 },
              event: registry.createType('Event', Uint8Array.from([...eventIndex, ...eventData.toU8a()])),
              topics: [],
            },
          ]),
      },
    },
  };
  const client = createArgonClient({ ...snapshot, at: async () => snapshot } as unknown as Parameters<
    typeof createArgonClient
  >[0]);
  const clients = {
    events: createTypedEventEmitter(),
    get archiveClientPromise() {
      throw new Error('Sponsored receipts must not use archive RPC');
    },
  } as unknown as MainchainClients;
  const watch = new BlockWatch(clients);
  watch.subscriptionClient = client;
  watch.latestHeaders.push(BlockWatch.readHeader(blocks.get(100)!.block.header, true));
  const accounts = new Accountset({
    client,
    txSubmitter: new TxSigner(sudo()),
    fundingAccountId: sudo().derive('//funding').address,
    isProxy: true,
  });
  const bidder = new RangeCohortBidder(
    accounts,
    { blockWatch: watch } as MiningFrames,
    10,
    accounts.getAccountsInRange([0]).map(account => ({ ...account, isRebid: false })),
    { minBid: 10_000n, maxBid: 20_000n },
  );
  const result = new TxResult({
    signedHash: extrinsic.hash.toHex(),
    method: {},
    submittedTime: new Date(0),
    submittedAtBlockNumber: 100,
    accountAddress: accounts.txSigner.address,
    nonce: 0,
  });
  const publish = (number: number) => {
    const header = { ...BlockWatch.readHeader(blocks.get(number)!.block.header), frameId: 9 };
    watch.latestHeaders.push(header);
    watch.events.emit('best-blocks', [header]);
  };
  return { bidder, watch, blocks, result, publish, client };
}

function createBidRecoveryHarness(accountset: Accountset, args: { latestBlockNumber?: number } = {}) {
  const submittedBlock = createBlockHeader(100, `0x${'00'.repeat(32)}`);
  const includedBlock = createBlockHeader(101, `0x${'01'.repeat(32)}`);
  const latestBlock = args.latestBlockNumber === includedBlock.blockNumber ? includedBlock : submittedBlock;
  const events = createTypedEventEmitter();
  const getFinalizedHash = vi.fn(async (blockNumber: number) => {
    return blockNumber === includedBlock.blockNumber ? includedBlock.blockHash : submittedBlock.blockHash;
  });
  const blockWatch = {
    bestBlockHeader: latestBlock,
    finalizedBlockHeader: submittedBlock,
    latestHeaders: [latestBlock],
    events,
    getFinalizedHash,
  } as unknown as BlockWatch;
  const cohortBidder = new RangeCohortBidder(
    accountset,
    { blockWatch } as MiningFrames,
    10,
    accountset.getAccountsInRange([0]).map(account => ({
      address: account.address,
      isRebid: false,
      index: account.index,
    })),
    {
      minBid: 500_000n,
      maxBid: 1_000_000n,
    },
  );
  const txResult = new TxResult({
    signedHash: `0x${'ff'.repeat(32)}`,
    method: {},
    submittedTime: new Date(),
    submittedAtBlockNumber: submittedBlock.blockNumber,
    accountAddress: accountset.txSigner.address,
    nonce: 0,
  });

  return { blockWatch, cohortBidder, getFinalizedHash, includedBlock, txResult };
}

function createBlockHeader(blockNumber: number, blockHash: string): IBlockHeaderInfo {
  return {
    isFinalized: false,
    blockNumber,
    blockHash,
    blockTime: blockNumber * 60_000,
    parentHash: `0x${'00'.repeat(32)}`,
    author: '',
    tick: blockNumber,
    frameId: 9,
    frameRewardTicksRemaining: 20,
  };
}

function createFoundTransaction(block: IBlockHeaderInfo) {
  return {
    blockNumber: block.blockNumber,
    blockHash: block.blockHash,
    blockTime: block.blockTime,
    extrinsicIndex: 0,
    fee: 1n,
    tip: 0n,
    extrinsicEvents: [],
  };
}
