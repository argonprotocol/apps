import {
  Accountset,
  type BlockWatch,
  RangeCohortBidder,
  getRange,
  type IBlockHeaderInfo,
  type MiningFrames,
  TransactionEvents,
  TxResult,
  TxSigner,
} from '../src/index.ts';
import { sudo } from '@argonprotocol/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mnemonicGenerate } from '@argonprotocol/mainchain';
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
