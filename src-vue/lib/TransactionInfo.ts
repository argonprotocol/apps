import type { ITransactionStatusHistoryRecord } from './db/TransactionStatusHistoryTable.ts';
import { ITransactionRecord, TransactionStatus } from './db/TransactionsTable';
import { createDeferred, IDeferred, TxResult, type IBlockHeaderInfo } from '@argonprotocol/apps-core';
import { u8aToHex } from '@argonprotocol/mainchain';
import { TICK_MILLIS } from './Env.ts';
import { BlockProgress } from './BlockProgress.ts';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import type { IObservedTransactionRecord } from './db/ObservedTransactionsTable.ts';

export function getObservedTransactionFailureMessage(record: IObservedTransactionRecord): string | undefined {
  if (record.blockExtrinsicErrorJson?.message) return record.blockExtrinsicErrorJson.message;
  for (const { event } of record.blockExtrinsicEventsJson) {
    if (event.section === 'proxy' && event.method === 'ProxyExecuted' && event.data.result.type === 'Err')
      return 'Proxy execution failed.';
  }
}

dayjs.extend(utc);

type IProgressCallbackArgs = {
  progressPct: number;
  progressMessage: string;
  confirmations: number;
  expectedConfirmations: number;
  isMaxed: boolean;
};
type IProgressCallback = (args: IProgressCallbackArgs, error?: Error) => void | Promise<void>;

const REQUIRED_FINALIZATION_BLOCKS = 4;

export function getArgonFinalityBlocks() {
  return REQUIRED_FINALIZATION_BLOCKS;
}

export function getArgonFinalityMillis() {
  return getArgonFinalityBlocks() * TICK_MILLIS;
}

export class TransactionInfo<MetadataType = unknown> {
  public tx: ITransactionRecord<MetadataType>;
  public txResult: TxResult;
  public statusAtLoad?: TransactionStatus;
  public observedStatus?: ITransactionStatusHistoryRecord;
  public postProcessingError?: Error;
  public canonicalInclusion?: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>;
  public canonicalConfirmations = 0;

  public get isPostProcessed(): boolean {
    return this.postProcessingStatus !== 'pending';
  }

  public get hasPendingPostProcessing(): boolean {
    return this.postProcessingStatus === 'pending';
  }

  public get hasFailedPostProcessing(): boolean {
    return this.postProcessingStatus === 'failed';
  }

  public get waitForPostProcessing(): Promise<void> {
    return this.postProcessor?.promise ?? this.txResult.waitForFinalizedBlock.then(() => undefined);
  }

  public get followOnTxInfo(): Promise<TransactionInfo | undefined> {
    return this.followOnTxInfoDeferred?.promise ?? Promise.resolve(undefined);
  }

  public get waitForCompletion(): Promise<void> {
    return (async () => {
      await this.waitForPostProcessing;
      const next = await this.followOnTxInfo;
      if (next) await next.waitForCompletion;
    })();
  }

  public get hasPendingCanonicalInclusionWaiters(): boolean {
    return [...this.canonicalInclusionWaiters].some(waiter => !waiter.result.isSettled);
  }

  /** Confirmations count best-chain blocks, including the inclusion block. */
  public async waitForCanonicalInclusion(minimumConfirmations = 1): Promise<void> {
    if (this.canonicalInclusionError) throw this.canonicalInclusionError;
    if (this.canonicalInclusion && this.canonicalConfirmations >= minimumConfirmations) return;

    const waiter = { minimumConfirmations, result: createDeferred() };
    this.canonicalInclusionWaiters.add(waiter);
    try {
      await Promise.all([this.onAwaitCanonicalInclusion?.(), waiter.result.promise]);
    } finally {
      this.canonicalInclusionWaiters.delete(waiter);
    }
  }

  public setCanonicalInclusion(
    inclusion: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'> | undefined,
    bestBlockHeight: number,
    error?: Error,
  ): void {
    this.canonicalInclusion = inclusion;
    this.canonicalConfirmations = inclusion ? bestBlockHeight - inclusion.blockNumber + 1 : 0;
    this.canonicalInclusionError = error;
    if (error) {
      this.rejectCanonicalInclusionWaiters(error);
      return;
    }
    if (!inclusion) return;

    for (const waiter of this.canonicalInclusionWaiters) {
      if (this.canonicalConfirmations >= waiter.minimumConfirmations) waiter.result.resolve();
    }
  }

  public rejectCanonicalInclusionWaiters(error: Error): void {
    for (const waiter of this.canonicalInclusionWaiters) waiter.result.reject(error);
  }

  private postProcessor?: IDeferred;
  private postProcessingRetry?: () => void;
  private postProcessingStatus?: 'pending' | 'complete' | 'failed';
  private followOnTxInfoDeferred?: IDeferred<TransactionInfo | undefined>;
  private followOnError?: Error;
  private resolvedFollowOnTxInfo?: TransactionInfo;

  private progressCallbacks: { runFn: IProgressCallback; unsubscribeFn: () => void }[] = [];
  private blockProgress: BlockProgress;
  private canonicalInclusionError?: Error;
  private canonicalInclusionWaiters = new Set<{ minimumConfirmations: number; result: IDeferred }>();

  constructor(
    args: { tx: ITransactionRecord; txResult: TxResult },
    private readonly onAwaitCanonicalInclusion?: () => Promise<void>,
  ) {
    this.tx = args.tx;
    this.txResult = args.txResult;
    this.statusAtLoad = args.tx.status;

    const timeOfLastBlock = args.tx.finalizedHeadTime ? args.tx.finalizedHeadTime : args.tx.createdAt;
    const includedAtBlockHeight = args.tx.blockHeight;
    const finalizedHeadHeight = args.tx.finalizedHeadHeight;

    this.blockProgress = new BlockProgress({
      blockHeightGoal: includedAtBlockHeight,
      blockHeightCurrent: finalizedHeadHeight,
      minimumConfirmations: REQUIRED_FINALIZATION_BLOCKS,
      millisPerBlock: TICK_MILLIS,
      timeOfLastBlock: dayjs.utc(timeOfLastBlock),
    });
  }

  public async retryPostProcessing(): Promise<void> {
    if (!this.tx.isFinalized) return;
    const previous = this.postProcessor;
    if (!previous) return;

    await previous.promise.catch(() => undefined);
    if (this.postProcessor !== previous) return;
    if (this.postProcessingStatus !== 'failed') return;
    this.postProcessingRetry?.();
  }

  public createPostProcessor(resume?: () => void): IDeferred {
    if (resume) this.postProcessingRetry = resume;

    if (!this.postProcessor || this.postProcessingStatus === 'failed') {
      this.postProcessor = createDeferred(false);
      this.postProcessingStatus = 'pending';
      this.postProcessingError = undefined;
      void this.postProcessor.promise.then(
        () => {
          this.postProcessingStatus = 'complete';
          this.updateProgress();
        },
        (error: unknown) => {
          this.postProcessingStatus = 'failed';
          this.postProcessingError = error instanceof Error ? error : new Error(String(error));
          if (!this.postProcessingError.message) this.postProcessingError = new Error('Transaction processing failed.');
          this.updateProgress();
        },
      );
    }

    return this.postProcessor;
  }

  public async getFinalizedBlock(): Promise<Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>> {
    if (this.tx.isFinalized) {
      return { blockNumber: this.tx.blockHeight!, blockHash: this.tx.blockHash! };
    }
    const blockHash = await this.txResult.waitForFinalizedBlock;
    return { blockNumber: this.txResult.blockNumber!, blockHash: u8aToHex(blockHash) };
  }

  public registerDeferredFollowOnTx<L>(): IDeferred<TransactionInfo<L> | undefined> {
    const child = this.resolvedFollowOnTxInfo;
    const childFailed = child && (getTransactionFailureMessage(child) || child.hasFailedPostProcessing);
    if (!this.followOnTxInfoDeferred || this.followOnTxInfoDeferred.isRejected || childFailed) {
      this.resolvedFollowOnTxInfo = undefined;
      this.followOnError = undefined;
      this.followOnTxInfoDeferred = createDeferred<TransactionInfo<L> | undefined>(false);
      void this.followOnTxInfoDeferred.promise.then(
        next => {
          this.resolvedFollowOnTxInfo = next;
          this.updateProgress();
        },
        error => {
          this.followOnError = error instanceof Error ? error : new Error(String(error));
          this.updateProgress();
        },
      );
    }

    return this.followOnTxInfoDeferred as IDeferred<TransactionInfo<L> | undefined>;
  }

  public subscribeToProgress(callback: IProgressCallback): () => void {
    if (!this.progressCallbacks.length) {
      this.blockProgress.resetTimeOfLastBlock();
      setTimeout(() => this.updateProgress(), 0);
    }

    const runFn = (args: IProgressCallbackArgs, error?: Error) => callback(args, error);
    const unsubscribeFn = () => {
      const index = this.progressCallbacks.findIndex(x => x.runFn === runFn);
      if (index !== -1) {
        this.progressCallbacks.splice(index, 1);
      }
    };

    this.progressCallbacks.push({ runFn, unsubscribeFn });

    return unsubscribeFn;
  }

  public unsubscribeFromProgress() {
    if (!this.progressCallbacks.length) return;
    this.progressCallbacks = [];
  }

  public set finalizedHeadHeight(value: number) {
    this.blockProgress.setCurrentBlockHeight(value);
  }

  private getWaitingForFinalizationMessage(status: {
    expectedConfirmations: number;
    confirmations: number;
    isFinalized: boolean;
  }): string {
    const { expectedConfirmations, confirmations, isFinalized } = status;
    if (isFinalized) {
      return `Finalized in Block #${this.tx.blockHeight}`;
    }

    if (confirmations === -1) {
      if (this.tx.blockHeight) {
        return `Included in Block #${this.tx.blockHeight} · Waiting for Finalization...`;
      }
      return 'Waiting for 1st Block...';
    } else if (confirmations === 0 && expectedConfirmations > 0) {
      return 'Waiting for 2nd Block...';
    } else if (confirmations === 1 && expectedConfirmations > 1) {
      return 'Waiting for 3rd Block...';
    } else if (confirmations === 2 && expectedConfirmations > 2) {
      return 'Waiting for 4th Block...';
    } else if (confirmations === 3 && expectedConfirmations > 3) {
      return 'Waiting for 5th Block...';
    } else if (confirmations === 4 && expectedConfirmations > 4) {
      return 'Waiting for 6th Block...';
    } else if (confirmations === 5 && expectedConfirmations > 5) {
      return 'Waiting for 7th Block...';
    } else if (confirmations === 6 && expectedConfirmations > 6) {
      return 'Waiting for 8th Block...';
    } else {
      return 'Waiting for Finalization...';
    }
  }

  public getStatus({ includeFollowOn = true } = {}): IProgressCallbackArgs & { error?: Error; isFinalized: boolean } {
    const isFinalized = this.tx.isFinalized || this.txResult.isFinalized;

    this.blockProgress.setIsFinalized(isFinalized);
    this.blockProgress.setBlockHeightGoal(this.tx.blockHeight);
    const progress = this.blockProgress.getProgress();
    let progressPct = progress.progressPct;
    const confirmations = this.blockProgress.getConfirmations();
    const expectedConfirmations = this.blockProgress.expectedConfirmations;

    if (progressPct > 99 && this.hasPendingPostProcessing) {
      progressPct = 99;
    }

    const failure = getTransactionFailureMessage(this);
    let error = this.postProcessingError ?? this.followOnError;
    if (failure) error = this.txResult.extrinsicError ?? new Error(failure);
    const status = {
      progressPct,
      confirmations,
      expectedConfirmations,
      error,
      isFinalized,
      isMaxed: progress.isMaxed,
    };
    let progressMessage = this.getWaitingForFinalizationMessage(status);
    if (status.error || !includeFollowOn) return { ...status, progressMessage };

    if (this.followOnTxInfoDeferred && !this.followOnTxInfoDeferred.isSettled) {
      status.progressPct = Math.min(status.progressPct, 99);
      status.isFinalized = false;
      if (isFinalized) progressMessage = 'Preparing next transaction...';
    } else if (this.resolvedFollowOnTxInfo) {
      const currentBlockHeight = this.blockProgress.blockHeightCurrent;
      if (currentBlockHeight !== undefined) this.resolvedFollowOnTxInfo.finalizedHeadHeight = currentBlockHeight;
      const childStatus = this.resolvedFollowOnTxInfo.getStatus();
      status.progressPct = Math.min(status.progressPct, childStatus.progressPct);
      status.isFinalized &&= childStatus.isFinalized;
      status.error = childStatus.error;
      if (isFinalized || childStatus.error) {
        status.confirmations = childStatus.confirmations;
        status.expectedConfirmations = childStatus.expectedConfirmations;
        progressMessage = childStatus.progressMessage;
      }
    }
    return { ...status, progressMessage };
  }

  private updateProgress() {
    if (!this.progressCallbacks.length) return;

    const status = this.getStatus();

    for (const { runFn } of this.progressCallbacks) {
      try {
        void runFn(status, status.error);
      } catch (e) {
        console.error('Error in transaction progress callback', e);
      }
    }

    if (status.progressPct === 100) {
      this.unsubscribeFromProgress();
    } else {
      const milliPerInterval = Math.max(100, Math.ceil(TICK_MILLIS / 60));
      setTimeout(() => this.updateProgress(), milliPerInterval);
    }
  }
}

export function getTransactionFailureMessage(txInfo?: TransactionInfo): string | undefined {
  if (!txInfo) return undefined;

  // The durable finalized result supersedes an earlier subscription or submission failure.
  if (txInfo.tx.isFinalized) return txInfo.tx.blockExtrinsicErrorJson?.message;

  const submissionError = txInfo.txResult.submissionError;
  if (submissionError) return submissionError.message || String(submissionError);

  const extrinsicError = txInfo.txResult.extrinsicError;
  if (extrinsicError) {
    return extrinsicError.message || String(extrinsicError);
  }

  if ([TransactionStatus.Error, TransactionStatus.TimedOutWaitingForBlock].includes(txInfo.tx.status)) {
    return `Transaction ended with status ${txInfo.tx.status}.`;
  }

  return undefined;
}

export function getTransactionRecordFailureMessage(tx: ITransactionRecord): string | undefined {
  if (tx.isFinalized) return tx.blockExtrinsicErrorJson?.message;
  if (tx.submissionErrorJson) return String(tx.submissionErrorJson.message ?? 'Transaction submission failed.');
  if (tx.blockExtrinsicErrorJson) return tx.blockExtrinsicErrorJson.message;
  if ([TransactionStatus.Error, TransactionStatus.TimedOutWaitingForBlock].includes(tx.status)) {
    return `Transaction ended with status ${tx.status}.`;
  }
}
