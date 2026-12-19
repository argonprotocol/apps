import { expect, it, onTestFinished, vi } from 'vitest';
import { TransactionInfo } from '../lib/TransactionInfo';
import { ITransactionRecord } from '../lib/db/TransactionsTable';
import { TxResult, type ArgonClient } from '@argonprotocol/apps-core';

it('should update progress before the transaction has been added to a block', async () => {
  const progressUpdates: { progressPct: number; confirmations: number }[] = [];
  const txInfo = new TransactionInfo({
    tx: {
      blockHeight: undefined,
    } as ITransactionRecord,
    txResult: {} as TxResult,
  });
  txInfo.finalizedHeadHeight = 95;
  const unsubscribe = txInfo.subscribeToProgress(
    (args: { progressPct: number; confirmations: number; isMaxed: boolean }, error: Error | undefined) => {
      progressUpdates.push(args);
    },
  );

  await new Promise(resolve => setTimeout(resolve, 2_100));
  unsubscribe();

  // Timer cadence can vary slightly across CI runners.
  expect(progressUpdates.length).toBeGreaterThanOrEqual(18);
  expect(progressUpdates[0].progressPct).toBeGreaterThanOrEqual(0);
  expect(progressUpdates[0].progressPct).toBeLessThan(1);
  expect(progressUpdates[0].confirmations).toBe(-1);
});

it('should update progress throughout the entire finalization process', async () => {
  const progressUpdates: { progressPct: number; confirmations: number }[] = [];
  const txInfo = new TransactionInfo({
    tx: {
      blockHeight: undefined,
    } as ITransactionRecord,
    txResult: {} as TxResult,
  });
  const postProcessor = txInfo.createPostProcessor();

  let resolve: (value: unknown) => void | undefined;
  let finalizedBlockHeight: number | undefined = undefined;

  txInfo.subscribeToProgress(
    (args: { progressPct: number; confirmations: number; isMaxed: boolean }, error: Error | undefined) => {
      const { progressPct, confirmations, isMaxed } = args;

      if (progressPct === 99) {
        txInfo.tx.isFinalized = true;
        postProcessor.resolve();
      } else if (progressPct === 100) {
        resolve?.(undefined);
      } else if (isMaxed) {
        txInfo.tx.blockHeight = 100;
        finalizedBlockHeight = finalizedBlockHeight ? finalizedBlockHeight + 1 : 95;
      }
      txInfo.finalizedHeadHeight = finalizedBlockHeight!;
      progressUpdates.push(args);
    },
  );

  await new Promise(res => {
    resolve = res;
    setTimeout(res, 20_000);
  });

  // Timer scheduling differs across CI runners; keep this strict enough to ensure incremental updates
  // without requiring an exact callback count.
  expect(progressUpdates.length).toBeGreaterThanOrEqual(120);

  const firstProgressUpdate = progressUpdates[0];
  expect(firstProgressUpdate.progressPct).toBeLessThan(2);
  expect(firstProgressUpdate.confirmations).toBe(-1);

  const lastProgressUpdate = progressUpdates[progressUpdates.length - 1];
  expect(lastProgressUpdate.progressPct).toBe(100);
  expect(lastProgressUpdate.confirmations).toBe(5);
}, 60_000);

it('treats a watched finalized tx result as finalized before the record is persisted', () => {
  const txInfo = new TransactionInfo({
    tx: {
      blockHeight: 100,
      isFinalized: false,
    } as ITransactionRecord,
    txResult: {
      isFinalized: true,
    } as TxResult,
  });

  txInfo.finalizedHeadHeight = 100;

  expect(txInfo.getStatus()).toMatchObject({
    progressPct: 100,
    isFinalized: true,
  });
});

it('reports an included transaction as on chain before the finalized head catches up', async () => {
  const txInfo = new TransactionInfo({
    tx: {
      blockHeight: 100,
      isFinalized: false,
      createdAt: new Date(),
    } as ITransactionRecord,
    txResult: {
      isFinalized: false,
    } as TxResult,
  });
  let unsubscribe: () => void = () => undefined;

  const progressMessage = await new Promise<string>(resolve => {
    unsubscribe = txInfo.subscribeToProgress(args => resolve(args.progressMessage));
  });
  unsubscribe();

  expect(progressMessage).toBe('Included in Block #100 · Waiting for Finalization...');
});

it.each([new Error('vault setup failed'), 'Synthetic SQL failure', new Error('')])(
  'keeps a visible failure when post-processing rejects with %s',
  async error => {
    const txInfo = new TransactionInfo({
      tx: {
        blockHeight: 100,
        isFinalized: true,
      } as ITransactionRecord,
      txResult: {
        isFinalized: true,
        waitForFinalizedBlock: Promise.resolve(undefined),
      } as unknown as TxResult,
    });
    expect(txInfo.hasPendingPostProcessing).toBe(false);

    const postProcessor = txInfo.createPostProcessor();
    const waitForPostProcessing = txInfo.waitForPostProcessing;
    expect(txInfo.hasPendingPostProcessing).toBe(true);

    postProcessor.reject(error);

    await expect(waitForPostProcessing).rejects.toBe(error);
    expect(txInfo.postProcessingError).toBeInstanceOf(Error);
    expect(txInfo.postProcessingError?.message).toBeTruthy();
    expect(txInfo.hasPendingPostProcessing).toBe(false);
    expect(txInfo.hasFailedPostProcessing).toBe(true);

    const retry = txInfo.createPostProcessor();
    expect(txInfo.hasPendingPostProcessing).toBe(true);
    expect(txInfo.hasFailedPostProcessing).toBe(false);

    retry.resolve();
    await txInfo.waitForPostProcessing;
    expect(txInfo.isPostProcessed).toBe(true);
  },
);

it('keeps setup progress active across an unresolved link and its funding transaction', async () => {
  const registration = new TransactionInfo({
    tx: { blockHeight: 100, isFinalized: true } as ITransactionRecord,
    txResult: { isFinalized: true } as TxResult,
  });
  const linking = new TransactionInfo({
    tx: { blockHeight: 101, isFinalized: true } as ITransactionRecord,
    txResult: { isFinalized: true } as TxResult,
  });
  const waitingForLink = registration.registerDeferredFollowOnTx();
  registration.finalizedHeadHeight = 102;
  linking.finalizedHeadHeight = 102;
  expect(registration.getStatus().progressPct).toBeLessThan(100);

  const waitingForFunding = linking.registerDeferredFollowOnTx();
  waitingForLink.resolve(linking);
  await Promise.resolve();
  expect(registration.getStatus().progressPct).toBeLessThan(100);

  const funding = new TransactionInfo({
    tx: {
      blockHeight: 102,
      isFinalized: true,
      blockExtrinsicErrorJson: { message: 'Synthetic funding failure' },
    } as ITransactionRecord,
    txResult: { isFinalized: true } as TxResult,
  });
  waitingForFunding.resolve(funding);
  funding.finalizedHeadHeight = 102;
  await Promise.resolve();
  expect(registration.getStatus().error?.message).toBe('Synthetic funding failure');

  const retry = linking.registerDeferredFollowOnTx();
  expect(registration.getStatus().progressPct).toBeLessThan(100);
  retry.resolve(undefined);
  await Promise.resolve();
  expect(registration.getStatus()).toMatchObject({ progressPct: 100, error: undefined });
});

it('tracks the first unfinished queued transaction and waits for every native result and post-processor', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const steps = [1, 2, 3].map(id => {
    const txResult = new TxResult({
      signedHash: `0x${id}`,
      method: {},
      nonce: id,
      accountAddress: 'synthetic-account',
      submittedTime: new Date(),
      submittedAtBlockNumber: 99,
    });
    txResult.blockHash = new Uint8Array([id]);
    txResult.blockNumber = 100 + id;
    return new TransactionInfo({ tx: { id, blockHeight: 100 + id } as ITransactionRecord, txResult });
  });
  const [registration, linking, funding] = steps;
  registration.registerDeferredFollowOnTx().resolve(linking);
  linking.registerDeferredFollowOnTx().resolve(funding);
  const publication = registration.createPostProcessor();
  let complete = false;
  const completion = registration.waitForCompletion.then(() => {
    complete = true;
  });
  await Promise.resolve();

  registration.finalizedHeadHeight = 100;
  expect(registration.getStatus().progressMessage).toBe('Waiting for 5th Block...');
  expect(registration.getStatus().progressPct).toBe(Math.min(...steps.map(step => step.getStatus().progressPct)));
  await registration.txResult.setFinalized({} as ArgonClient);
  expect(registration.getStatus().progressMessage).toBe(linking.getStatus().progressMessage);
  expect(registration.getStatus().isFinalized).toBe(false);

  await linking.txResult.setFinalized({} as ArgonClient);
  await funding.txResult.setFinalized({} as ArgonClient);
  await Promise.resolve();
  expect(complete).toBe(false);
  expect(registration.getStatus().progressPct).toBe(99);
  publication.resolve();
  await completion;
  expect(registration.getStatus().progressPct).toBe(100);

  // A later successful child cannot hide the earlier transaction's dispatch failure.
  registration.tx.blockExtrinsicErrorJson = {
    message: 'Synthetic role registration failed',
  } as ITransactionRecord['blockExtrinsicErrorJson'];
  registration.tx.isFinalized = true;
  expect(registration.getStatus().error?.message).toBe('Synthetic role registration failed');
});
