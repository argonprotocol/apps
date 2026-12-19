import { TxResult, TxSubmitter, type ArgonClient, type BlockWatch } from '@argonprotocol/apps-core';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { expect, it, vi } from 'vitest';

import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import type BitcoinLocks from '../lib/BitcoinLocks.ts';
import type { Currency } from '../lib/Currency.ts';
import type { UpstreamOperatorClient } from '../lib/UpstreamOperatorClient.ts';
import { ExtrinsicType, type ITransactionRecord, TransactionStatus } from '../lib/db/TransactionsTable.ts';
import { BitcoinLockResecuritize, type IBitcoinResecuritizationMetadata } from '../lib/txs/BitcoinLock.resecuritize.ts';
import { TransactionOperation, type TransactionOperationBuild } from '../lib/txs/TransactionOperation.ts';
import { getPendingArgonTransactions } from '../lib/TransactionProgress.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys, createTestCall } from './helpers/wallet.ts';

vi.mock('../stores/mainchain.ts', () => ({
  getMainchainClient: vi.fn(),
}));

it('resumes restored transactions at load without restarting them when pending state is read', async () => {
  const txResult = new TxResult({
    accountAddress: '5synthetic',
    method: {},
    nonce: 0,
    mortalityPeriod: 0,
    signedHash: '0x01',
    submittedTime: new Date(),
    submittedAtBlockNumber: 100,
  });
  const txInfo = new TransactionInfo({
    tx: {
      id: 1,
      status: TransactionStatus.Submitted,
      extrinsicType: ExtrinsicType.Transfer,
      isFinalized: false,
      createdAt: new Date(),
    } as ITransactionRecord,
    txResult,
  });
  const transactionTracker = {
    data: { txInfos: [txInfo] },
    load: vi.fn().mockResolvedValue(undefined),
    pendingBlockTxInfosAtLoad: [txInfo],
  } as unknown as TransactionTracker;
  let wasPendingWhenPostProcessed: boolean | undefined;
  const onPostProcessed = vi.fn(async (processedTxInfo: TransactionInfo) => {
    wasPendingWhenPostProcessed = processedTxInfo.hasPendingPostProcessing;
  });
  const operation = new TestTransactionOperation(transactionTracker, { onPostProcessed });

  expect(operation.readPendingTransactions()).toEqual([txInfo]);
  expect(txInfo.hasPendingPostProcessing).toBe(false);

  await operation.load();
  expect(txInfo.hasPendingPostProcessing).toBe(true);

  const client = { registry: getOfflineRegistry() } as unknown as ArgonClient;
  await txResult.setSeenInBlock(client, {
    blockHash: new Uint8Array(32).fill(1),
    blockNumber: 100,
    extrinsicIndex: 0,
    events: [],
  });
  await txResult.setFinalized(client);
  await txInfo.waitForPostProcessing;
  await Promise.resolve();
  expect(operation.finalizationCount).toBe(1);
  expect(onPostProcessed).toHaveBeenCalledOnce();
  expect(wasPendingWhenPostProcessed).toBe(false);
  expect(operation.readPendingTransactions()).toEqual([]);
  expect(operation.getPending()).toBeUndefined();

  operation.readPendingTransactions();
  operation.readPendingTransactions();
  await Promise.resolve();
  expect(operation.finalizationCount).toBe(1);
});

it('persists an operation replacement with the earlier action and retains its other submitted steps', async () => {
  const db = await createTestDb();
  const keys = createMockWalletKeys('//Alice', { canSign: false });
  const registry = getOfflineRegistry();
  const encoded = registry.createType('Extrinsic', {
    method: createTestCall(registry, 'System', 'remark', { remark: '0x' }),
  });
  const signed = Object.assign(encoded, { send: async () => () => undefined });
  const sign = vi
    .spyOn(TxSubmitter.prototype, 'sign')
    .mockResolvedValue(signed as unknown as Awaited<ReturnType<TxSubmitter['sign']>>);
  const client = {
    registry,
    tx: (tx: unknown) => tx,
    rpc: {
      chain: { getHeader: async () => ({ number: registry.createType('u32', 100) }) },
      system: { accountNextIndex: async () => registry.createType('u32', 0) },
    },
  } as unknown as ArgonClient;
  vi.mocked(getMainchainClient).mockResolvedValue(client);
  const block = { blockNumber: 100, blockHash: '0x64', blockTime: 100_000 };
  const watch = {
    start: async () => undefined,
    bestBlockHeader: block,
    finalizedBlockHeader: block,
    events: { on: () => () => undefined },
    getHeader: async () => block,
    getRpcClient: async () => client,
    getBlock: async () => ({ block: { header: registry.createType('Header', { number: 100 }), extrinsics: [] } }),
    getApi: async () => ({ query: { system: { account: async () => ({ nonce: 0 }) } } }),
  } as unknown as BlockWatch;
  const tracker = new TransactionTracker(Promise.resolve(db), watch);
  const operation = new TestTransactionOperation(tracker);
  try {
    const first = await db.transactionsTable.insert({
      extrinsicHash: '0x01',
      extrinsicMethodJson: {},
      extrinsicType: ExtrinsicType.Transfer,
      metadataJson: {},
      accountAddress: keys.defaultArgonAddress,
      submittedAtTime: new Date(99_000),
      submittedAtBlockHeight: 99,
      actionId: 'synthetic-action',
    });
    await db.transactionsTable.recordSubmissionError(first, new Error('Synthetic rejected first attempt'));
    const later = await db.transactionsTable.insert({
      ...first,
      extrinsicHash: '0x02',
      extrinsicType: ExtrinsicType.AccountSecurityLinkFeeWallets,
    });
    await db.transactionsTable.markFinalized(later, {
      blockNumber: block.blockNumber,
      blockTime: new Date(block.blockTime),
    });
    await db.transactionsTable.recordFollowOnTxId(first, later.id);
    await tracker.load();
    const replacement = await operation.submit(undefined, {
      client,
      txs: [],
      tx: encoded as unknown as Parameters<TransactionTracker['submitAndWatch']>[0]['tx'],
      txSigner: { address: keys.defaultArgonAddress } as Parameters<
        TransactionTracker['submitAndWatch']
      >[0]['txSigner'],
      metadata: {},
      operationKey: 'test',
      txFeePlusTip: 1n,
      availableBalance: 100n,
      canAfford: true,
    });
    const records = await db.transactionsTable.fetchAll();
    expect(records).toHaveLength(3);
    expect(records.find(record => record.id === replacement.tx.id)).toMatchObject({
      replacesTxId: first.id,
      actionId: 'synthetic-action',
    });
    expect(records.find(record => record.id === first.id)?.followOnTxId).toBe(replacement.tx.id);
    expect(records.find(record => record.id === later.id)?.isFinalized).toBe(true);
    expect(getPendingArgonTransactions(tracker.data.txInfos).map(info => info.tx.id)).toEqual([replacement.tx.id]);
    const restarted = new TransactionTracker(Promise.resolve(db), watch);
    await restarted.load();
    expect(getPendingArgonTransactions(restarted.data.txInfos).map(info => info.tx.id)).toEqual([replacement.tx.id]);
    await restarted.shutdown();
  } finally {
    sign.mockRestore();
    await tracker.shutdown();
    await db.close();
  }
});

it('wakes an already-waiting operation only after recovered finalization commits', async () => {
  const db = await createTestDb();
  const client = { registry: getOfflineRegistry() } as unknown as ArgonClient;
  vi.mocked(getMainchainClient).mockResolvedValue(client);
  const block = { blockNumber: 100, blockHash: `0x${'11'.repeat(32)}`, blockTime: 100_000 };
  const blockWatch = { bestBlockHeader: block, finalizedBlockHeader: block } as unknown as BlockWatch;
  const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
  const tx = await db.transactionsTable.insert({
    extrinsicHash: `0x${'22'.repeat(32)}`,
    extrinsicMethodJson: {},
    extrinsicType: ExtrinsicType.Transfer,
    metadataJson: {},
    accountAddress: '5synthetic',
    submittedAtTime: new Date(99_000),
    submittedAtBlockHeight: 99,
  });
  const originalResult = new TxResult({
    signedHash: tx.extrinsicHash,
    method: tx.extrinsicMethodJson,
    accountAddress: tx.accountAddress,
    nonce: 0,
    submittedTime: tx.submittedAtTime,
    submittedAtBlockNumber: tx.submittedAtBlockHeight,
  });
  const info = new TransactionInfo({ tx, txResult: originalResult });
  tracker.data.txInfos.push(info);
  const operation = new TestTransactionOperation(tracker);
  operation.resume(info);
  let committedAtWake = false;
  const originalWaiter = originalResult.waitForFinalizedBlock.then(async () => {
    committedAtWake = (await db.transactionsTable.fetchAll())[0].isFinalized;
  });
  const observed = {
    extrinsicHash: tx.extrinsicHash,
    extrinsicHex: '0x00',
    extrinsicMethodJson: {},
    runtimeVersionJson: {},
    blockHeight: block.blockNumber,
    blockHash: block.blockHash,
    blockTime: new Date(block.blockTime),
    blockExtrinsicIndex: 0,
    blockExtrinsicEventsJson: [],
  };
  try {
    await db.execute(`CREATE TRIGGER reject_recovered_finalization BEFORE UPDATE ON Transactions WHEN NEW.isFinalized = 1
      BEGIN SELECT RAISE(ABORT, 'temporary finalization failure'); END`);
    await expect(tracker.reconcileFinalizedTransaction(observed, client)).rejects.toThrow(
      'temporary finalization failure',
    );
    expect((await db.transactionsTable.fetchAll())[0].isFinalized).toBe(false);
    expect(info.tx.isFinalized).toBe(false);
    expect(info.txResult).toBe(originalResult);
    expect(committedAtWake).toBe(false);
    expect(getPendingArgonTransactions(tracker.data.txInfos)).toEqual([info]);
    await db.execute('DROP TRIGGER reject_recovered_finalization');
    await tracker.reconcileFinalizedTransaction(observed, client);
    await vi.waitFor(() => expect(info.hasPendingPostProcessing).toBe(false), { timeout: 500 });
    await originalWaiter;
    await info.waitForPostProcessing;
    expect(committedAtWake).toBe(true);
    expect(info.hasFailedPostProcessing).toBe(false);
    expect(getPendingArgonTransactions(tracker.data.txInfos)).toEqual([]);
  } finally {
    await tracker.shutdown();
    await db.close();
  }
});

it('retries failed post-processing on the finalized transaction', async () => {
  const txInfo = new TransactionInfo({
    tx: {
      id: 1,
      status: TransactionStatus.Finalized,
      extrinsicType: ExtrinsicType.Transfer,
      isFinalized: true,
      createdAt: new Date(),
    } as ITransactionRecord,
    txResult: {
      isFinalized: true,
      waitForFinalizedBlock: Promise.resolve(),
    } as unknown as TxResult,
  });
  const transactionTracker = {
    data: { txInfos: [txInfo] },
  } as unknown as TransactionTracker;
  const operation = new TestTransactionOperation(transactionTracker);
  operation.finalizationError = new Error('local publication failed');

  operation.resume(txInfo);
  await expect(txInfo.waitForPostProcessing).rejects.toThrow('local publication failed');
  expect(operation.readPendingTransactions()).toEqual([txInfo]);

  operation.finalizationError = undefined;
  operation.resume(txInfo);
  await txInfo.waitForPostProcessing;

  expect(operation.finalizationCount).toBe(2);
  expect(operation.readPendingTransactions()).toEqual([]);
});

it('publishes a failed restored transaction after post-processing is no longer pending', async () => {
  const finalizationError = new Error('Transaction failed.');
  const txInfo = new TransactionInfo({
    tx: {
      id: 2,
      status: TransactionStatus.Submitted,
      extrinsicType: ExtrinsicType.Transfer,
      isFinalized: false,
      createdAt: new Date(),
    } as ITransactionRecord,
    txResult: {
      waitForFinalizedBlock: Promise.reject(finalizationError),
    } as unknown as TxResult,
  });
  const transactionTracker = {
    data: { txInfos: [txInfo] },
    load: vi.fn().mockResolvedValue(undefined),
    pendingBlockTxInfosAtLoad: [txInfo],
  } as unknown as TransactionTracker;
  let wasPendingWhenPostProcessed: boolean | undefined;
  const onPostProcessed = vi.fn(async (processedTxInfo: TransactionInfo) => {
    wasPendingWhenPostProcessed = processedTxInfo.hasPendingPostProcessing;
  });
  const operation = new TestTransactionOperation(transactionTracker, { onPostProcessed });

  await operation.load();
  await expect(txInfo.waitForPostProcessing).rejects.toThrow('Transaction failed.');
  await Promise.resolve();

  expect(onPostProcessed).toHaveBeenCalledWith(txInfo, finalizationError);
  expect(wasPendingWhenPostProcessed).toBe(false);
});

it('finds the pending guarantee transaction for a restored Bitcoin channel', () => {
  const otherChannel = createResecuritizationTxInfo(1, 100);
  const pendingChannel = createResecuritizationTxInfo(2, 101);
  const transactionTracker = {
    data: { txInfos: [otherChannel, pendingChannel] },
  } as unknown as TransactionTracker;
  const operation = new BitcoinLockResecuritize(
    {} as BitcoinLocks,
    transactionTracker,
    {} as Currency,
    {} as UpstreamOperatorClient,
  );

  expect(operation.getPendingResecuritizationTxInfo(101)).toBe(pendingChannel);
});

function createResecuritizationTxInfo(id: number, lockId: number): TransactionInfo<IBitcoinResecuritizationMetadata> {
  return new TransactionInfo({
    tx: {
      id,
      status: TransactionStatus.InBlock,
      extrinsicType: ExtrinsicType.BitcoinResecuritize,
      isFinalized: false,
      metadataJson: {
        bitcoin: {
          lockId,
          vaultId: 7,
          securitizedSatoshis: 12_500_000n,
          microgonsAtTargetPerBtc: 6_800_000_000n,
          securityFee: 4_500_000n,
        },
      },
      createdAt: new Date(),
    } as ITransactionRecord<IBitcoinResecuritizationMetadata>,
    txResult: {} as TxResult,
  });
}

class TestTransactionOperation extends TransactionOperation<void, unknown, TransactionOperationBuild<unknown>> {
  public finalizationCount = 0;
  public finalizationError?: Error;
  protected readonly extrinsicType = ExtrinsicType.Transfer;

  public readPendingTransactions(): TransactionInfo[] {
    return super.getPendingTransactions(() => true);
  }

  protected getOperationKey(): string {
    return 'test';
  }

  protected matches(): boolean {
    return true;
  }

  protected async build(): Promise<TransactionOperationBuild<unknown>> {
    throw new Error('Not used by this lifecycle test.');
  }

  protected async onFinalized(): Promise<void> {
    this.finalizationCount += 1;
    if (this.finalizationError) throw this.finalizationError;
  }
}
