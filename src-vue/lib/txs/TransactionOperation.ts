import { TxSubmitter, type ArgonClient, type ISubmittableOptions, type TxSigner } from '@argonprotocol/apps-core';
import type { SubmittableExtrinsic } from '@argonprotocol/mainchain';

import { getTransactionFailureMessage, type TransactionInfo } from '../TransactionInfo.ts';
import { TxAttemptState, type TransactionTracker } from '../TransactionTracker.ts';
import type { ExtrinsicType } from '../db/TransactionsTable.ts';

export interface TransactionOperationBuild<Metadata> {
  client: ArgonClient;
  txs: SubmittableExtrinsic[];
  txSigner: TxSigner;
  metadata: Metadata;
  tip?: bigint;
  era?: ISubmittableOptions['era'];
  unavailableBalance?: bigint;
  includeExistentialDeposit?: boolean;
  followOnFrom?: TransactionInfo;
}

export type PreparedTransactionOperation<Metadata, Build extends TransactionOperationBuild<Metadata>> = Build & {
  operationKey: string;
  tx: SubmittableExtrinsic;
  txFeePlusTip: bigint;
  availableBalance: bigint;
  canAfford: boolean;
};

export interface TransactionOperationOptions<Metadata> {
  onFinalized?: (txInfo: TransactionInfo<Metadata>) => Promise<void>;
  onPostProcessed?: (txInfo: TransactionInfo<Metadata>, error?: Error) => Promise<void>;
}

export abstract class TransactionOperation<Input, Metadata, Build extends TransactionOperationBuild<Metadata>> {
  protected abstract readonly extrinsicType: ExtrinsicType;
  private readonly submissionsByKey = new Map<string, Promise<TransactionInfo<Metadata>>>();
  private readonly publishedSubmissionIds = new Set<number>();
  private readonly submissionPublicationById = new Map<number, Promise<void>>();

  constructor(
    protected readonly transactionTracker: TransactionTracker,
    private readonly callbacks: TransactionOperationOptions<Metadata> = {},
  ) {}

  public async load(): Promise<void> {
    await this.restorePendingTransactions();
  }

  public async prepare(input: Input): Promise<PreparedTransactionOperation<Metadata, Build>> {
    const build = await this.build(input);
    const { client, txs, txSigner, tip, unavailableBalance, includeExistentialDeposit } = build;
    if (!txs.length) throw new Error('This operation did not generate a transaction.');

    const tx = txs.length === 1 ? txs[0] : client.tx.utility.batchAll(txs);
    const { availableBalance, canAfford, txFee } = await new TxSubmitter(client, tx, txSigner).canAfford({
      tip,
      unavailableBalance,
      includeExistentialDeposit,
    });

    return {
      ...build,
      operationKey: this.getOperationKey(input),
      tx,
      txFeePlusTip: txFee + (tip ?? 0n),
      availableBalance,
      canAfford,
    };
  }

  public async submit(
    input: Input,
    prepared?: PreparedTransactionOperation<Metadata, Build>,
  ): Promise<TransactionInfo<Metadata>> {
    const key = this.getOperationKey(input);
    const activeSubmission = this.submissionsByKey.get(key);
    if (activeSubmission) return await activeSubmission;
    if (prepared && prepared.operationKey !== key) {
      throw new Error('The prepared transaction does not match this operation.');
    }

    const submission = this.submitOperation(input, prepared).finally(() => {
      if (this.submissionsByKey.get(key) === submission) this.submissionsByKey.delete(key);
    });
    this.submissionsByKey.set(key, submission);
    return await submission;
  }

  protected abstract getOperationKey(input: Input): string;

  protected abstract matches(input: Input, txInfo: TransactionInfo<Metadata>): boolean;

  protected abstract build(input: Input): Promise<Build>;

  protected onFinalized?(txInfo: TransactionInfo<Metadata>): Promise<void>;

  protected ownsTransaction(_txInfo: TransactionInfo<Metadata>): boolean {
    return true;
  }

  protected onSubmitted?(txInfo: TransactionInfo<Metadata>): Promise<void>;

  protected onFailed?(txInfo: TransactionInfo<Metadata>, error: Error): Promise<void>;

  protected onSubmissionFailed?(prepared: PreparedTransactionOperation<Metadata, Build>, error: Error): Promise<void>;

  protected beforeSubmit?(prepared: PreparedTransactionOperation<Metadata, Build>): Promise<void>;

  protected createInsufficientFundsError(_prepared: PreparedTransactionOperation<Metadata, Build>): Error {
    return new Error('There are not enough funds to submit this transaction.');
  }

  protected async getTransactionsToRestore(
    transactions: TransactionInfo<Metadata>[],
  ): Promise<TransactionInfo<Metadata>[]> {
    const pendingAtLoad = new Set(this.transactionTracker.pendingBlockTxInfosAtLoad);
    return transactions.filter(txInfo => pendingAtLoad.has(txInfo));
  }

  protected getPendingTransaction(
    matches: (txInfo: TransactionInfo<Metadata>) => boolean,
  ): TransactionInfo<Metadata> | undefined {
    return this.getPendingTransactions(matches)[0];
  }

  protected getPendingTransactions(
    matches: (txInfo: TransactionInfo<Metadata>) => boolean,
  ): TransactionInfo<Metadata>[] {
    return this.getActiveTransactions(matches).filter(txInfo => !getTransactionFailureMessage(txInfo));
  }

  protected getActiveTransactions(
    matches: (txInfo: TransactionInfo<Metadata>) => boolean,
  ): TransactionInfo<Metadata>[] {
    return this.transactionTracker.data.txInfos.filter(candidate => {
      if (candidate.tx.extrinsicType !== this.extrinsicType) return false;
      const isFinalized = candidate.tx.isFinalized || candidate.txResult.isFinalized;
      if (isFinalized && candidate.isPostProcessed && !candidate.hasFailedPostProcessing) return false;
      return matches(candidate as TransactionInfo<Metadata>);
    }) as TransactionInfo<Metadata>[];
  }

  private async submitOperation(
    input: Input,
    preparedOperation?: PreparedTransactionOperation<Metadata, Build>,
  ): Promise<TransactionInfo<Metadata>> {
    const existing = await this.transactionTracker.findLatestTxAttempt<Metadata>({
      extrinsicType: this.extrinsicType,
      waitForConfirmations: 2,
      matches: txInfo => this.matchesActiveTransaction(input, txInfo),
    });
    if (existing && existing.txAttemptState !== TxAttemptState.Replace) {
      await this.publishSubmitted(existing.txInfo);
      this.resume(existing.txInfo);
      return existing.txInfo;
    }

    const prepared = preparedOperation ?? (await this.prepare(input));
    if (!prepared.canAfford) {
      const error = this.createInsufficientFundsError(prepared);
      await this.onSubmissionFailed?.(prepared, error);
      throw error;
    }

    let followOnTx: ReturnType<TransactionTracker['createIntentForFollowOnTx']> | undefined;
    let txInfo: TransactionInfo<Metadata>;
    try {
      await this.beforeSubmit?.(prepared);
      if (existing?.txAttemptState === TxAttemptState.Replace) {
        followOnTx = this.transactionTracker.createIntentForFollowOnTx<Metadata>(existing.txInfo);
      }
      txInfo = await this.transactionTracker.submitAndWatch({
        client: prepared.client,
        tx: prepared.tx,
        txSigner: prepared.txSigner,
        extrinsicType: this.extrinsicType,
        metadata: prepared.metadata,
        tip: prepared.tip,
        era: prepared.era,
        useLatestNonce: true,
        followOnFrom: prepared.followOnFrom,
        replaces: existing?.txAttemptState === TxAttemptState.Replace ? existing.txInfo : undefined,
      });
      followOnTx?.resolve(txInfo);
    } catch (error) {
      followOnTx?.reject(error as Error);
      await this.onSubmissionFailed?.(prepared, error as Error);
      throw error;
    }

    await this.publishSubmitted(txInfo);
    this.resume(txInfo);
    return txInfo;
  }

  public getPending(input: Input): TransactionInfo<Metadata> | undefined {
    return this.getPendingTransaction(txInfo => this.matchesActiveTransaction(input, txInfo));
  }

  public resume(txInfo: TransactionInfo<Metadata>): void {
    if (txInfo.hasPendingPostProcessing) return;

    const postProcessor = txInfo.createPostProcessor(() => this.resume(txInfo));
    if (this.callbacks.onPostProcessed) {
      void txInfo.waitForPostProcessing
        .then(
          () => this.callbacks.onPostProcessed!(txInfo),
          error => this.callbacks.onPostProcessed!(txInfo, error as Error),
        )
        .catch(error => {
          console.error(`[TransactionOperation] Unable to process transaction #${txInfo.tx.id}`, error);
        });
    }
    void this.processFinalization(txInfo).then(postProcessor.resolve, postProcessor.reject);
  }

  private async processFinalization(txInfo: TransactionInfo<Metadata>): Promise<void> {
    await this.publishSubmitted(txInfo);
    try {
      if (!txInfo.tx.isFinalized) await txInfo.txResult.waitForFinalizedBlock;
    } catch (error) {
      if (!txInfo.tx.isFinalized) {
        await this.onFailed?.(txInfo, error as Error);
        // Reconciliation may finalize the durable attempt while its failure hook is publishing.
        if (!txInfo.tx.isFinalized) throw error;
      }
    }

    const failureMessage = getTransactionFailureMessage(txInfo);
    if (failureMessage) {
      const error = new Error(failureMessage);
      await this.onFailed?.(txInfo, error);
      throw error;
    }

    await this.onFinalized?.(txInfo);
    await this.callbacks.onFinalized?.(txInfo);
  }

  private async publishSubmitted(txInfo: TransactionInfo<Metadata>): Promise<void> {
    if (!this.onSubmitted || this.publishedSubmissionIds.has(txInfo.tx.id)) return;

    const activePublication = this.submissionPublicationById.get(txInfo.tx.id);
    if (activePublication) return await activePublication;

    const publication = this.onSubmitted(txInfo)
      .then(() => {
        this.publishedSubmissionIds.add(txInfo.tx.id);
      })
      .finally(() => {
        this.submissionPublicationById.delete(txInfo.tx.id);
      });
    this.submissionPublicationById.set(txInfo.tx.id, publication);
    await publication;
  }

  private async restorePendingTransactions(): Promise<void> {
    await this.transactionTracker.load();
    const ownedTransactions = this.transactionTracker.data.txInfos.filter(
      txInfo =>
        txInfo.tx.extrinsicType === this.extrinsicType && this.ownsTransaction(txInfo as TransactionInfo<Metadata>),
    ) as TransactionInfo<Metadata>[];
    const transactions = (await this.getTransactionsToRestore(ownedTransactions)).reverse();

    for (const txInfo of transactions) {
      if (txInfo.tx.isFinalized && txInfo.isPostProcessed && !txInfo.hasFailedPostProcessing) {
        if (this.publishedSubmissionIds.has(txInfo.tx.id)) continue;
      }
      try {
        await this.publishSubmitted(txInfo);
      } catch (error) {
        console.warn(
          `[TransactionOperation] Unable to publish restored transaction #${txInfo.tx.id}; will retry`,
          error,
        );
      }
      this.resume(txInfo);
      void txInfo.waitForPostProcessing.catch(error => {
        console.warn(`[TransactionOperation] Unable to restore transaction #${txInfo.tx.id}`, error);
      });
    }
  }

  private matchesActiveTransaction(input: Input, txInfo: TransactionInfo<Metadata>): boolean {
    if (!this.matches(input, txInfo)) return false;
    if (getTransactionFailureMessage(txInfo)) return true;
    if (txInfo.hasFailedPostProcessing) return true;
    if (txInfo.tx.isFinalized || txInfo.txResult.isFinalized) return !txInfo.isPostProcessed;
    return true;
  }
}
