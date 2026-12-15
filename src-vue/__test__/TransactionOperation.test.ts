import { TxResult, type ArgonClient } from '@argonprotocol/apps-core';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { expect, it, vi } from 'vitest';

import { TransactionInfo } from '../lib/TransactionInfo.ts';
import type { TransactionTracker } from '../lib/TransactionTracker.ts';
import type BitcoinLocks from '../lib/BitcoinLocks.ts';
import type { Currency } from '../lib/Currency.ts';
import type { UpstreamOperatorClient } from '../lib/UpstreamOperatorClient.ts';
import { ExtrinsicType, type ITransactionRecord, TransactionStatus } from '../lib/db/TransactionsTable.ts';
import { BitcoinLockResecuritize, type IBitcoinResecuritizationMetadata } from '../lib/txs/BitcoinLock.resecuritize.ts';
import { TransactionOperation, type TransactionOperationBuild } from '../lib/txs/TransactionOperation.ts';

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
