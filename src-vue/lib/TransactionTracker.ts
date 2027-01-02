import {
  type GenericEvent,
  hexToU8a,
  isOutdatedTransactionError,
  type ISubmittableResult,
  SignedBlock,
  SubmittableExtrinsic,
  TxSubmissionError,
  TxSubmissionErrorCode,
} from '@argonprotocol/mainchain';
import { toRuntimeEvent, type HistoricalEvent } from '@argonprotocol/runtime-client';
import { Db } from './Db.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import {
  BlockWatch,
  type ArgonClient,
  createDeferred,
  createRuntimeExtrinsicError,
  IBlockHeaderInfo,
  IDeferred,
  TransactionEvents,
  ISubmittableOptions,
  type TxSigner,
  TxSubmitter,
  TxResult,
} from '@argonprotocol/apps-core';
import { ExtrinsicType, ITransactionRecord, TransactionsTable, TransactionStatus } from './db/TransactionsTable.ts';
import { LRU } from 'tiny-lru';
import type { IObservedTransactionRecord } from './db/ObservedTransactionsTable.ts';
import { getRelatedTransactions } from './WalletActivity.ts';
import {
  getTransactionFailureMessage,
  getTransactionRecordFailureMessage,
  TransactionInfo,
} from './TransactionInfo.ts';
import {
  TransactionHistorySource,
  TransactionHistoryStatus,
  type TransactionStatusHistoryTable,
} from './db/TransactionStatusHistoryTable.ts';

type IWatchedTxStatus = {
  isBroadcast: boolean;
  isInBlock: boolean;
  isFinalized: boolean;
  isRetracted: boolean;
  isUsurped: boolean;
  isDropped: boolean;
  isInvalid: boolean;
  blockHash?: string;
  blockNumber?: number;
  replacementTxHash?: string;
};

export enum TxAttemptState {
  Pending = 'Pending',
  Finalized = 'Finalized',
  Replace = 'Replace',
}

enum TxReconciliationState {
  Included = 'Included',
  InPool = 'InPool',
  Absent = 'Absent',
  Unavailable = 'Unavailable',
  NonceConsumed = 'NonceConsumed',
}

export class TransactionTracker {
  public data: {
    readiness: 'loading' | 'ready' | 'error';
    loadError?: string;
    txInfos: TransactionInfo[];
    txInfosByType: Partial<Record<ExtrinsicType, TransactionInfo>>;
  };

  #waitForLoad?: IDeferred;
  #table?: TransactionsTable;
  #historyTable?: TransactionStatusHistoryTable;
  #blockCache = new LRU<SignedBlock>(25);
  #bestHeadKey?: string;
  #watchUnsubscribe?: () => void;
  #nonceLaneByAddress = new Map<string, Promise<void>>();
  #statusLaneByTxId = new Map<number, Promise<void>>();
  #pendingWatchResultsByTxId = new Map<number, number>();
  #reconciliationByTxId = new Map<number, { head: string; state: TxReconciliationState }>();
  #isClosed = false;

  constructor(
    private readonly dbPromise: Promise<Db>,
    private blockWatch: BlockWatch,
  ) {
    this.data = {
      readiness: 'loading',
      txInfos: [],
      txInfosByType: {},
    };
  }

  public async acknowledgeFailure(id: number): Promise<void> {
    if (this.#waitForLoad?.isRunning) await this.#waitForLoad.promise.catch(() => undefined);
    await this.runInTransactionStatusLane(id, async () => {
      const txInfo = this.data.txInfos.find(info => info.tx.id === id);
      const table = await this.getTable();
      const record = txInfo?.tx ?? (await table.fetchAll()).find(record => record.id === id);
      if (!record) return;
      if (!getTransactionRecordFailureMessage(record) && !txInfo?.getStatus({ includeFollowOn: false }).error) return;
      await table.acknowledgeFailure(id);
      if (txInfo) txInfo.tx.isFailureAcknowledged = true;
    });
  }

  /** Finalized history can resolve a local timeout without creating another submission. */
  public async reconcileFinalizedTransaction(
    observed: Omit<IObservedTransactionRecord, 'id'>,
    api: Pick<ArgonClient, 'registry'>,
  ): Promise<void> {
    const db = await this.dbPromise;
    const matching = (await db.transactionsTable.fetchAll()).filter(
      record => record.extrinsicHash === observed.extrinsicHash,
    );
    for (const record of matching) {
      await this.runInTransactionStatusLane(record.id, async () => {
        const current = (await db.transactionsTable.fetchAll()).find(candidate => candidate.id === record.id);
        if (!current || current.isFinalized) return;

        const info = this.data.txInfos.find(candidate => candidate.tx.id === current.id);
        const inclusion = {
          blockHash: hexToU8a(observed.blockHash),
          blockNumber: observed.blockHeight,
          extrinsicIndex: observed.blockExtrinsicIndex,
          events: observed.blockExtrinsicEventsJson.map(entry => entry.event),
        };
        let client: ArgonClient | undefined;
        let result: TxResult | undefined;
        if (info) {
          client = await getMainchainClient(false);
          result = new TxResult(info.txResult.extrinsic);
          await result.setSeenInBlock(api, inclusion);
          await result.setFinalized(client);
        }

        const finalized = { ...current };
        if (!this.hasSameIncludedOutcome(current, observed)) finalized.isFailureAcknowledged = false;
        await db.transaction(async transaction => {
          await transaction.transactionsTable.recordInBlock(finalized, {
            blockNumber: observed.blockHeight,
            blockHash: observed.blockHash,
            blockTime: observed.blockTime,
            feePlusTip: observed.txFeePlusTip,
            tip: observed.txTip,
            extrinsicIndex: observed.blockExtrinsicIndex,
            extrinsicError: observed.blockExtrinsicErrorJson
              ? createRuntimeExtrinsicError(api, observed.blockExtrinsicErrorJson)
              : undefined,
            transactionEvents: inclusion.events,
          });
          await transaction.transactionsTable.markFinalized(finalized, {
            blockNumber: Math.max(observed.blockHeight, this.blockWatch.finalizedBlockHeader.blockNumber),
            blockTime:
              this.blockWatch.finalizedBlockHeader.blockNumber >= observed.blockHeight
                ? new Date(this.blockWatch.finalizedBlockHeader.blockTime)
                : observed.blockTime,
          });
        });
        if (info) {
          const previous = info.txResult;
          Object.assign(info.tx, finalized);
          if (result && client) {
            info.txResult = result;
            // Wake existing operations after commit; rejected results already settled their waiters.
            if (!previous.isFinalized && !previous.submissionError) {
              await previous.setSeenInBlock(api, inclusion);
              previous.extrinsicError = result.extrinsicError;
              await previous.setFinalized(client);
            }
          }
          await this.updateCanonicalInclusion(info);
          void previous.waitForFinalizedBlock
            .catch(() => info.retryPostProcessing())
            .catch(error => {
              console.warn(`[TransactionTracker] Unable to finish recovered transaction #${info.tx.id}`, error);
            });
        }
      });
    }
  }

  public get pendingBlockTxInfosAtLoad(): TransactionInfo<any>[] {
    return this.data.txInfos.filter(x => this.isPendingTxInfoAtLoad(x));
  }

  public async load(reload = false): Promise<void> {
    this.#isClosed = false;
    if (this.#waitForLoad?.isRunning) return this.#waitForLoad.promise;
    if (!reload && this.#waitForLoad?.isResolved) return this.#waitForLoad.promise;

    if (reload || this.#waitForLoad?.isRejected) {
      this.#waitForLoad = createDeferred();
    } else {
      this.#waitForLoad ??= createDeferred();
    }
    this.data.readiness = 'loading';
    this.data.loadError = undefined;
    try {
      const table = await this.getTable();
      const txs = await table.fetchAll();
      const historyTable = await this.getHistoryTable();
      const latestHistoryByTxId = await historyTable.fetchLatestForTransactions();
      for (const [id, latest] of latestHistoryByTxId) {
        if (latest.status !== TransactionHistoryStatus.Error) continue;

        // A failed local lookup does not retract a node's earlier inclusion report.
        const history = await historyTable.fetchByTransactionId(id);
        const previous = history.findLast(entry => entry.status !== TransactionHistoryStatus.Error);
        if (previous) latestHistoryByTxId.set(id, previous);
        else latestHistoryByTxId.delete(id);
      }
      const client = await getMainchainClient(false);
      await this.blockWatch.start();

      this.#reconciliationByTxId.clear();
      this.data.txInfos.length = 0;
      for (const extrinsicType of Object.keys(this.data.txInfosByType)) {
        delete this.data.txInfosByType[extrinsicType as ExtrinsicType];
      }
      for (const tx of txs) {
        const txResult = new TxResult({
          accountAddress: tx.accountAddress,
          method: tx.extrinsicMethodJson,
          nonce: tx.txNonce ?? 0,
          mortalityPeriod: tx.mortalityPeriod,
          signedHash: tx.extrinsicHash,
          submittedTime: tx.submittedAtTime,
          submittedAtBlockNumber: tx.submittedAtBlockHeight,
        });
        txResult.isBroadcast = true;
        if (tx.submissionErrorJson) {
          txResult.submissionError = new Error(tx.submissionErrorJson.message);
        }
        txResult.finalFee = tx.txFeePlusTip ?? 0n;
        txResult.finalFeeTip = tx.txTip ?? 0n;
        if (tx.blockHeight) {
          void txResult.setSeenInBlock(client, {
            blockHash: hexToU8a(tx.blockHash),
            blockNumber: tx.blockHeight,
            extrinsicIndex: tx.blockExtrinsicIndex!,
            events: [],
          });
        }
        const txInfo = new TransactionInfo({ tx, txResult }, this.watchForUpdates.bind(this));
        txInfo.observedStatus = latestHistoryByTxId.get(tx.id);
        if (this.shouldRestoreStoredEventsAtLoad(txInfo)) {
          await this.ensureStoredEvents(txInfo);
        }
        if (tx.blockExtrinsicErrorJson) {
          txResult.extrinsicError = createRuntimeExtrinsicError(client, {
            ...tx.blockExtrinsicErrorJson,
            txFee: txResult.finalFee,
          });
        } else if (tx.status === TransactionStatus.TimedOutWaitingForBlock) {
          txResult.extrinsicError = new Error('Transaction expired waiting for block inclusion');
        }

        if (tx.isFinalized || txResult.submissionError || tx.status === TransactionStatus.TimedOutWaitingForBlock) {
          await txResult.setFinalized(client);
        }
        this.data.txInfos.push(txInfo);
        const published = this.data.txInfos.at(-1)!;
        this.data.txInfosByType[tx.extrinsicType] = published;
        await this.updateCanonicalInclusion(published);
      }
      for (const txInfo of this.data.txInfos) {
        if (txInfo.tx.followOnTxId === txInfo.tx.id) {
          await table.recordFollowOnTxId(txInfo.tx, undefined);
        }
        if (txInfo.tx.followOnTxId) {
          const followOnTx = this.data.txInfos.find(x => x.tx.id === txInfo.tx.followOnTxId);
          if (followOnTx) {
            txInfo.registerDeferredFollowOnTx().resolve(followOnTx);
          }
        }
      }
      if (this.data.txInfos.some(x => this.isTrackedAsPending(x))) {
        await this.watchForUpdates();
      } else {
        this.stopWatching();
      }
      this.data.readiness = 'ready';
      this.#waitForLoad.resolve();
    } catch (error) {
      this.data.readiness = 'error';
      this.data.loadError = error instanceof Error ? error.message : String(error);
      console.error('[TransactionTracker] Error restoring transactions', error);
      this.#waitForLoad.reject(error as Error);
    }
    return this.#waitForLoad.promise;
  }

  public async ensureStoredEvents(txInfo: TransactionInfo): Promise<void | Error> {
    if (!txInfo.tx.blockExtrinsicEventsJson?.length) return;

    const snapshot = { ...txInfo.tx };
    const storedEvents = snapshot.blockExtrinsicEventsJson as (
      | { raw: string; human: unknown; eventIndex?: number }
      | { event: HistoricalEvent; eventIndex?: number }
    )[];
    const nativeEvents = storedEvents.flatMap(storedEvent => ('event' in storedEvent ? [storedEvent.event] : []));
    if (nativeEvents.length === storedEvents.length) {
      txInfo.txResult.events = nativeEvents;
      return;
    }

    const decodeStoredEvents = ({ registry }: Pick<ArgonClient, 'registry'>) =>
      storedEvents.map(storedEvent => {
        if ('event' in storedEvent) return storedEvent;

        const { raw, human: _human, ...location } = storedEvent;
        const event = registry.createType<GenericEvent>('GenericEvent', hexToU8a(raw));
        const decoded = toRuntimeEvent(event);
        if (!decoded) return storedEvent;
        return { ...location, event: decoded };
      });

    try {
      // Existing rows retain raw codec bytes and are decoded lazily against their block metadata.
      let entries: typeof storedEvents;
      if (snapshot.blockHash && snapshot.blockHeight != null) {
        const historicalApi = await this.blockWatch.getApi({
          blockNumber: snapshot.blockHeight,
          blockHash: snapshot.blockHash,
        });
        entries = decodeStoredEvents(historicalApi);
      } else {
        entries = decodeStoredEvents(await getMainchainClient(false));
      }

      await this.runInTransactionStatusLane(snapshot.id, async () => {
        const table = await this.getTable();
        const updated = await table.updateStoredEvents(snapshot, entries);
        if (!updated) {
          const current = (await table.fetchAll(snapshot.blockHash)).find(record => record.id === snapshot.id);
          if (!current || current.blockHash !== snapshot.blockHash) return;
          if (current.blockExtrinsicIndex !== snapshot.blockExtrinsicIndex) return;
          entries = current.blockExtrinsicEventsJson;
        }
        if (txInfo.tx.blockHash !== snapshot.blockHash) return;
        if (txInfo.tx.blockExtrinsicIndex !== snapshot.blockExtrinsicIndex) return;

        txInfo.tx.blockExtrinsicEventsJson = entries;
        txInfo.txResult.events = entries.flatMap(entry => ('event' in entry ? [entry.event] : []));
      });
    } catch (error) {
      console.error(
        `[TransactionTracker] Error restoring events for transaction #${txInfo.tx.id} (${txInfo.tx.extrinsicType})`,
        error,
      );
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  public async reconcileUnconfirmedTransaction(txInfo: TransactionInfo, maxBlocksToCheck: number): Promise<boolean> {
    await this.load();
    if (txInfo.tx.isFinalized) return false;

    return await this.runInTransactionStatusLane(txInfo.tx.id, async () => {
      if (txInfo.tx.isFinalized) return false;
      const finalizedBlockHeader = { ...this.blockWatch.finalizedBlockHeader };
      const inclusionWindow = Math.max(maxBlocksToCheck, txInfo.tx.mortalityPeriod ?? 0);
      const state = await this.reconcilePendingTransaction({
        txInfo,
        bestBlockInfo: { ...this.blockWatch.bestBlockHeader },
        finalizedBlockHeader,
        finalizedAccountNonceByAddress: new Map(),
        maxBlocksToCheck: inclusionWindow,
      });
      if (state === TxReconciliationState.NonceConsumed) return true;
      return (
        txInfo.tx.mortalityPeriod !== 0 &&
        state === TxReconciliationState.Absent &&
        finalizedBlockHeader.blockNumber - txInfo.tx.submittedAtBlockHeight > inclusionWindow
      );
    });
  }

  public async submitAndWatch<T>(
    args: {
      client?: ArgonClient;
      tx: SubmittableExtrinsic;
      txSigner: TxSigner;
      extrinsicType: ExtrinsicType;
      metadata?: T;
      followOnFrom?: TransactionInfo;
      replaces?: TransactionInfo;
    } & ISubmittableOptions,
  ): Promise<TransactionInfo<T>> {
    args.followOnFrom?.registerDeferredFollowOnTx();
    try {
      await this.load();
      const txInfo = await this.submitAttempt({ ...args, actionId: crypto.randomUUID() });
      void this.watchForUpdates().catch(error => {
        console.error('[TransactionTracker] Error starting transaction status watch:', error);
      });
      return txInfo;
    } catch (error) {
      args.followOnFrom?.registerDeferredFollowOnTx().reject(error);
      throw error;
    }
  }

  private async submitAttempt<T>(
    args: {
      client?: ArgonClient;
      tx: SubmittableExtrinsic;
      txSigner: TxSigner;
      extrinsicType: ExtrinsicType;
      metadata?: T;
      followOnFrom?: TransactionInfo;
      replaces?: TransactionInfo;
      actionId: string;
    } & ISubmittableOptions,
    outdatedNonceAttempt = 1,
  ): Promise<TransactionInfo<T>> {
    const {
      client: providedClient,
      tx,
      txSigner,
      extrinsicType,
      metadata,
      followOnFrom,
      replaces,
      actionId,
      useLatestNonce,
      ...providedOptions
    } = args;
    const client = providedClient ?? (await getMainchainClient(false));
    const submissionTx = client.tx(tx);
    console.log('[TransactionTracker] SUBMITTING TRANSACTION', extrinsicType);
    const shouldRetryLatestNonce = useLatestNonce && providedOptions.nonce === undefined;
    const apiOptions = { ...providedOptions };
    const retryArgs = shouldRetryLatestNonce
      ? {
          ...args,
          client,
          tx: submissionTx,
        }
      : undefined;
    let releaseNonceReservation: VoidFunction | undefined;
    if (shouldRetryLatestNonce) {
      const reservation = await this.reserveLatestNonce(client, txSigner.address);
      apiOptions.nonce = reservation.nonce;
      releaseNonceReservation = reservation.release;
    }

    let txInfo: TransactionInfo<T>;

    try {
      const signedTx = await new TxSubmitter(client, submissionTx, txSigner, this.blockWatch).sign(apiOptions);
      const submittedAtBlockHeight = await client.rpc.chain.getHeader().then(x => x.number.toNumber());

      const txResultExtrinsic = {
        signedHash: signedTx.hash.toHex(),
        method: signedTx.method.toHuman(),
        nonce: signedTx.nonce.toNumber(),
        mortalityPeriod: signedTx.era.isMortalEra ? signedTx.era.asMortalEra.period.toNumber() : 0,
        accountAddress: txSigner.address,
        submittedTime: new Date(),
        submittedAtBlockNumber: submittedAtBlockHeight,
      };
      const txResult = new TxResult(txResultExtrinsic);
      txInfo = await this.registerTxResult({
        txResult,
        extrinsicType,
        metadata,
        followOnFrom,
        replaces,
        actionId,
      });

      let shouldRetryOutdatedNonce = false;
      try {
        await signedTx.send(result => {
          if (this.#isClosed) {
            return;
          }
          txResult.onSubscriptionResult(client, result);
          void this.handleWatchedResult(txInfo.tx, txResult, result);
        });
      } catch (error) {
        if (this.#isClosed) {
          return txInfo;
        }
        txResult.submissionError = error as Error;
        await this.recordSubmissionError(txInfo.tx, txResult.submissionError);
        shouldRetryOutdatedNonce =
          retryArgs !== undefined && outdatedNonceAttempt < 3 && isOutdatedTransactionError(error);
      }

      if (shouldRetryOutdatedNonce && retryArgs) {
        releaseNonceReservation?.();
        releaseNonceReservation = undefined;
        return await this.submitAttempt({ ...retryArgs, replaces: txInfo }, outdatedNonceAttempt + 1);
      }
    } finally {
      releaseNonceReservation?.();
    }

    return txInfo;
  }

  public async shutdown(): Promise<void> {
    this.#isClosed = true;
    this.stopWatching();
    for (const info of this.data.txInfos) {
      info.rejectCanonicalInclusionWaiters(new Error('Transaction tracking stopped before inclusion.'));
    }
    await Promise.all(this.#statusLaneByTxId.values());
  }

  public createIntentForFollowOnTx<T>(txInfo: TransactionInfo): IDeferred<TransactionInfo<T> | undefined> {
    const published = txInfo.registerDeferredFollowOnTx<T>();
    const intent = createDeferred<TransactionInfo<T> | undefined>();
    void intent.promise
      .then(async child => {
        if (child?.tx.id === txInfo.tx.id) throw new Error('A transaction cannot continue with itself.');

        const db = await this.dbPromise;
        if (child) {
          await db.transaction(transaction => this.associateAction(transaction, txInfo.tx.id, child.tx.id));
        } else {
          await db.transactionsTable.recordFollowOnTxId(txInfo.tx);
        }
        published.resolve(child);
      })
      .catch(error => published.reject(error));
    return intent;
  }

  public findLatestTxInfo<MetadataType = unknown>(
    matcher: (txInfo: TransactionInfo<MetadataType>) => boolean,
  ): TransactionInfo<MetadataType> | undefined {
    return this.data.txInfos.find(txInfo => matcher(txInfo as TransactionInfo<MetadataType>)) as
      | TransactionInfo<MetadataType>
      | undefined;
  }

  public async findLatestTxAttempt<MetadataType = unknown>(args: {
    extrinsicType: ExtrinsicType | ExtrinsicType[];
    waitForConfirmations: number;
    matches?: (txInfo: TransactionInfo<MetadataType>) => boolean;
  }): Promise<{ txInfo: TransactionInfo<MetadataType>; txAttemptState: TxAttemptState } | undefined> {
    await this.load();

    const extrinsicTypes = Array.isArray(args.extrinsicType) ? args.extrinsicType : [args.extrinsicType];
    const txInfo = this.findLatestTxInfo<MetadataType>(candidate => {
      return extrinsicTypes.includes(candidate.tx.extrinsicType) && (args.matches?.(candidate) ?? true);
    });
    if (!txInfo) return;

    return {
      txInfo,
      txAttemptState: await this.getTxAttemptState(txInfo, args.waitForConfirmations),
    };
  }

  public hasUnresolvedInclusion(txInfo: TransactionInfo): boolean {
    if (txInfo.tx.isFinalized || txInfo.tx.status === TransactionStatus.TimedOutWaitingForBlock) return false;

    const error = txInfo.txResult.submissionError;
    if (!error && !txInfo.tx.submissionErrorJson) return false;

    const status = txInfo.observedStatus?.status;
    return (
      status === TransactionHistoryStatus.InBlock ||
      status === TransactionHistoryStatus.Finalized ||
      status === TransactionHistoryStatus.Retracted
    );
  }

  public async getTxAttemptState(txInfo: TransactionInfo, waitForConfirmations: number): Promise<TxAttemptState> {
    return await this.runInTransactionStatusLane(txInfo.tx.id, async () => {
      if (txInfo.tx.isFinalized) {
        if (txInfo.tx.blockExtrinsicErrorJson) return TxAttemptState.Replace;
        return TxAttemptState.Finalized;
      }
      if (
        !this.hasUnresolvedInclusion(txInfo) &&
        (txInfo.tx.submissionErrorJson ||
          txInfo.tx.blockExtrinsicErrorJson ||
          txInfo.tx.status === TransactionStatus.Error ||
          txInfo.tx.status === TransactionStatus.TimedOutWaitingForBlock)
      ) {
        return TxAttemptState.Replace;
      }

      const latestHistoryStatus = txInfo.observedStatus?.status;
      if (
        latestHistoryStatus === TransactionHistoryStatus.Dropped ||
        latestHistoryStatus === TransactionHistoryStatus.Usurped ||
        latestHistoryStatus === TransactionHistoryStatus.Invalid
      ) {
        return TxAttemptState.Replace;
      }

      if (
        latestHistoryStatus === TransactionHistoryStatus.Retracted &&
        !this.hasUnresolvedInclusion(txInfo) &&
        txInfo.tx.txNonce != null
      ) {
        for (const otherTxInfo of this.data.txInfos) {
          if (otherTxInfo.tx.id === txInfo.tx.id) continue;
          if (otherTxInfo.tx.accountAddress !== txInfo.tx.accountAddress) continue;
          if (otherTxInfo.tx.txNonce == null || otherTxInfo.tx.txNonce < txInfo.tx.txNonce) continue;

          if (otherTxInfo.tx.status === TransactionStatus.Finalized) {
            return TxAttemptState.Replace;
          }

          if (otherTxInfo.tx.status !== TransactionStatus.InBlock) {
            continue;
          }

          const { blockHash, blockHeight } = otherTxInfo.tx;
          if (!blockHash || blockHeight == null) {
            continue;
          }

          const header = await this.blockWatch.getHeader(blockHeight).catch(() => undefined);
          if (header?.blockHash === blockHash) {
            return TxAttemptState.Replace;
          }
        }
      }

      let reconciliationState: TxReconciliationState | undefined;
      if (this.isTrackedAsPending(txInfo)) {
        try {
          reconciliationState = await this.reconcilePendingTransaction({
            txInfo,
            bestBlockInfo: { ...this.blockWatch.bestBlockHeader },
            finalizedBlockHeader: { ...this.blockWatch.finalizedBlockHeader },
            finalizedAccountNonceByAddress: new Map(),
          });
        } catch (error) {
          console.warn('[TransactionTracker] Unable to reconcile transaction before choosing an attempt', {
            transactionId: txInfo.tx.id,
            error,
          });
          return TxAttemptState.Pending;
        }
      }

      if (txInfo.tx.isFinalized) {
        if (txInfo.tx.blockExtrinsicErrorJson) return TxAttemptState.Replace;
        return TxAttemptState.Finalized;
      }
      if (!this.hasUnresolvedInclusion(txInfo) && (txInfo.txResult.submissionError || txInfo.txResult.extrinsicError)) {
        return TxAttemptState.Replace;
      }
      if (this.hasUnresolvedInclusion(txInfo)) return TxAttemptState.Pending;
      if (txInfo.tx.status === TransactionStatus.Finalized) {
        return TxAttemptState.Finalized;
      }
      if (
        reconciliationState === TxReconciliationState.Included ||
        reconciliationState === TxReconciliationState.InPool
      ) {
        return TxAttemptState.Pending;
      }

      const finalizedHeight = this.blockWatch.finalizedBlockHeader.blockNumber;
      const attemptHeight = txInfo.tx.blockHeight ?? txInfo.tx.submittedAtBlockHeight;
      if (finalizedHeight - attemptHeight <= waitForConfirmations) {
        return TxAttemptState.Pending;
      }
      if (txInfo.tx.status !== TransactionStatus.Submitted && txInfo.tx.status !== TransactionStatus.InBlock) {
        return TxAttemptState.Replace;
      }
      if (reconciliationState === TxReconciliationState.Unavailable) {
        return TxAttemptState.Pending;
      }

      try {
        if (await this.isInTransactionPool(txInfo.tx.extrinsicHash)) {
          return TxAttemptState.Pending;
        }
      } catch (error) {
        console.warn('[TransactionTracker] Unable to check transaction pool before replacing transaction', {
          transactionId: txInfo.tx.id,
          error,
        });
        return TxAttemptState.Pending;
      }

      try {
        reconciliationState = await this.reconcilePendingTransaction({
          txInfo,
          bestBlockInfo: { ...this.blockWatch.bestBlockHeader },
          finalizedBlockHeader: { ...this.blockWatch.finalizedBlockHeader },
          finalizedAccountNonceByAddress: new Map(),
        });
      } catch (error) {
        console.warn('[TransactionTracker] Unable to reconcile transaction before replacing it', {
          transactionId: txInfo.tx.id,
          error,
        });
        return TxAttemptState.Pending;
      }
      if (
        reconciliationState === TxReconciliationState.Included ||
        reconciliationState === TxReconciliationState.InPool ||
        reconciliationState === TxReconciliationState.Unavailable
      ) {
        return TxAttemptState.Pending;
      }
      if (!this.isTrackedAsPending(txInfo)) {
        return TxAttemptState.Replace;
      }
      if (this.#pendingWatchResultsByTxId.has(txInfo.tx.id)) {
        return TxAttemptState.Pending;
      }

      await this.recordHistoryStatus({
        transactionId: txInfo.tx.id,
        status: TransactionHistoryStatus.Dropped,
        source: TransactionHistorySource.Local,
      });
      return TxAttemptState.Replace;
    });
  }

  public async trackTxResult<T>(
    args: {
      txResult: TxResult;
      extrinsicType: ExtrinsicType;
      metadata?: T;
    } & ISubmittableOptions,
  ): Promise<TransactionInfo<T>> {
    await this.load();
    const txInfo = await this.registerTxResult({ ...args, actionId: crypto.randomUUID() });
    await this.watchForUpdates();

    return txInfo;
  }

  private async registerTxResult<T>(args: {
    txResult: TxResult;
    extrinsicType: ExtrinsicType;
    metadata?: T;
    followOnFrom?: TransactionInfo;
    replaces?: TransactionInfo;
    actionId: string;
  }): Promise<TransactionInfo<T>> {
    const { txResult, extrinsicType, metadata, followOnFrom, replaces, actionId } = args;
    const table = await this.getTable();
    const txNonce = txResult.extrinsic.nonce;

    const extrinsicHash = txResult.extrinsic.signedHash;
    const insert = {
      extrinsicHash,
      actionId,
      replacesTxId: replaces?.tx.id,
      extrinsicMethodJson: txResult.extrinsic.method,
      metadataJson: metadata ?? {},
      extrinsicType,
      accountAddress: txResult.extrinsic.accountAddress,
      submittedAtBlockHeight: txResult.extrinsic.submittedAtBlockNumber,
      submittedAtTime: txResult.extrinsic.submittedTime,
      txNonce,
      mortalityPeriod: txResult.extrinsic.mortalityPeriod,
    };
    let record: ITransactionRecord;
    if (followOnFrom) {
      const existing = this.data.txInfos.find(info => info.tx.id === followOnFrom.tx.followOnTxId);
      if (existing && !getTransactionFailureMessage(existing) && !existing.hasFailedPostProcessing) {
        throw new Error('Resume the existing follow-on transaction before submitting another.');
      }
    }
    const parent = followOnFrom ?? replaces;
    if (parent) {
      const db = await this.dbPromise;
      record = await db.transaction(async transaction => {
        const child = await transaction.transactionsTable.insert(insert);
        child.actionId = await this.associateAction(transaction, parent.tx.id, child.id);
        return child;
      });
    } else {
      record = await table.insert(insert);
    }

    this.data.txInfos.unshift(new TransactionInfo<T>({ tx: record, txResult }, this.watchForUpdates.bind(this)));
    // Submission callbacks must update the same observable object that consumers read.
    const txInfo = this.data.txInfos[0] as TransactionInfo<T>;
    this.data.txInfosByType[extrinsicType] = txInfo;
    followOnFrom?.registerDeferredFollowOnTx<T>().resolve(txInfo);
    if (txResult.submissionError) {
      await this.recordSubmissionError(txInfo.tx, txResult.submissionError);
    }

    return txInfo;
  }

  private async associateAction(transaction: Db, parentId: number, childId: number): Promise<string> {
    const records = await transaction.transactionsTable.fetchAll();
    const parent = records.find(record => record.id === parentId);
    const child = records.find(record => record.id === childId);
    if (!parent || !child) throw new Error('Cannot link a transaction that has not been saved.');

    const parents = getRelatedTransactions(parent, records);
    const children = getRelatedTransactions(child, records);
    const members = [...new Map([...parents, ...children].map(record => [record.id, record])).values()];
    const actionId = parent.actionId ?? `transaction:${parents[0].id}`;
    await transaction.transactionsTable.recordActionId(members, actionId);
    await transaction.transactionsTable.recordFollowOnTxId(parent, childId);
    transaction.afterCommit(() => {
      const ids = new Set(members.map(record => record.id));
      for (const info of this.data.txInfos) {
        if (ids.has(info.tx.id)) info.tx.actionId = actionId;
        if (info.tx.id === parentId) info.tx.followOnTxId = childId;
      }
    });
    return actionId;
  }

  private async watchForUpdates() {
    const currentHead = this.blockWatch.bestBlockHeader;
    this.#bestHeadKey = `${currentHead.blockNumber}:${currentHead.blockHash}`;
    this.#watchUnsubscribe ??= this.blockWatch.events.on('best-blocks', async best => {
      try {
        const head = best.at(-1)!;
        const headKey = `${head.blockNumber}:${head.blockHash}`;
        if (headKey !== this.#bestHeadKey) {
          this.#bestHeadKey = headKey;
          await this.updatePendingStatuses(best.at(-1)!);
        }
      } catch (error) {
        console.error('[TransactionTracker] Error watching for transaction updates:', error);
      }
    });
    await this.updatePendingStatuses(this.blockWatch.bestBlockHeader);
  }

  private stopWatching() {
    this.#watchUnsubscribe?.();
    this.#watchUnsubscribe = undefined;
  }

  private async updatePendingStatuses(bestBlockInfo: IBlockHeaderInfo): Promise<void> {
    const finalizedBlockHeader = { ...this.blockWatch.finalizedBlockHeader };
    const finalizedAccountNonceByAddress = new Map<string, Promise<number | undefined>>();

    for (const txInfo of this.data.txInfos) {
      if (!this.isTrackedAsPending(txInfo) && !txInfo.hasPendingCanonicalInclusionWaiters) {
        continue;
      }
      try {
        await this.runInTransactionStatusLane(txInfo.tx.id, async () => {
          if (this.isTrackedAsPending(txInfo)) {
            await this.reconcilePendingTransaction({
              txInfo,
              bestBlockInfo,
              finalizedBlockHeader,
              finalizedAccountNonceByAddress,
            });
          }
          await this.updateCanonicalInclusion(txInfo);
        });
      } catch (error) {
        console.error(`[TransactionTracker] Error updating pending transaction #${txInfo.tx.id} status:`, error);
      }
    }
    if (this.data.txInfos.every(info => !this.isTrackedAsPending(info) && !info.hasPendingCanonicalInclusionWaiters)) {
      this.stopWatching();
    }
  }

  private async updateCanonicalInclusion(txInfo: TransactionInfo): Promise<void> {
    const { blockHeight, blockHash, isFinalized } = txInfo.tx;
    let failure = getTransactionFailureMessage(txInfo);
    if (this.hasUnresolvedInclusion(txInfo) && !txInfo.txResult.extrinsicError && !txInfo.tx.blockExtrinsicErrorJson) {
      failure = undefined;
    }
    const watchStatus = txInfo.observedStatus?.status;
    if (!isFinalized && this.isNonResumableWatchStatus(watchStatus)) {
      txInfo.setCanonicalInclusion(undefined, 0, new Error(failure ?? `Transaction ended with status ${watchStatus}.`));
      return;
    }
    if (blockHeight === undefined) {
      txInfo.setCanonicalInclusion(undefined, 0, failure ? new Error(failure) : undefined);
      return;
    }

    const bestBlockHeight = this.blockWatch.bestBlockHeader.blockNumber;
    if (isFinalized) {
      txInfo.setCanonicalInclusion(
        { blockNumber: blockHeight, blockHash: blockHash! },
        bestBlockHeight,
        failure ? new Error(failure) : undefined,
      );
      return;
    }
    if (watchStatus === TransactionHistoryStatus.Retracted) {
      txInfo.setCanonicalInclusion(undefined, bestBlockHeight);
      return;
    }

    const header = this.blockWatch.latestHeaders.find(block => block.blockNumber === blockHeight);
    const isCanonical = header !== undefined && header.blockHash === blockHash;
    if (!isCanonical) {
      txInfo.setCanonicalInclusion(undefined, bestBlockHeight);
      if (header && blockHash) {
        await this.recordHistoryStatus({
          transactionId: txInfo.tx.id,
          status: TransactionHistoryStatus.Retracted,
          source: TransactionHistorySource.Block,
        });
        this.#reconciliationByTxId.delete(txInfo.tx.id);
      }
      return;
    }

    txInfo.setCanonicalInclusion(
      { blockNumber: blockHeight, blockHash },
      bestBlockHeight,
      failure ? new Error(failure) : undefined,
    );
  }

  private async reconcilePendingTransaction(args: {
    txInfo: TransactionInfo;
    bestBlockInfo: IBlockHeaderInfo;
    finalizedBlockHeader: IBlockHeaderInfo;
    finalizedAccountNonceByAddress: Map<string, Promise<number | undefined>>;
    maxBlocksToCheck?: number;
  }): Promise<TxReconciliationState> {
    const { txInfo, bestBlockInfo, finalizedBlockHeader, finalizedAccountNonceByAddress } = args;
    const { tx, txResult } = txInfo;
    const finalizedHeight = finalizedBlockHeader.blockNumber;
    const finalizedBlockTime = finalizedBlockHeader.blockTime;
    const inclusionWindow = Math.max(args.maxBlocksToCheck ?? 60, tx.mortalityPeriod ?? 0);
    const reconciliationHead = `${bestBlockInfo.blockNumber}:${bestBlockInfo.blockHash}:${finalizedHeight}:${finalizedBlockHeader.blockHash}:${inclusionWindow}`;
    const cachedReconciliation = this.#reconciliationByTxId.get(tx.id);
    if (cachedReconciliation?.head === reconciliationHead) {
      return cachedReconciliation.state;
    }

    const table = await this.getTable();
    let reconciliationState: TxReconciliationState | undefined;
    const client = await getMainchainClient(false);
    const latestHistoryStatus = txInfo.observedStatus?.status;
    const shouldRescanBestBlockTx =
      latestHistoryStatus === TransactionHistoryStatus.Retracted || this.isNonResumableWatchStatus(latestHistoryStatus);

    if (tx.blockHeight) {
      if (tx.blockHeight <= finalizedHeight) {
        const finalizedHash = await this.blockWatch.getFinalizedHash(tx.blockHeight);
        if (finalizedHash === tx.blockHash) {
          await table.markFinalized(tx, {
            blockNumber: finalizedHeight,
            blockTime: new Date(finalizedBlockTime),
          });
          await txResult.setFinalized(client);
          reconciliationState = TxReconciliationState.Included;
        }
      } else if (!shouldRescanBestBlockTx) {
        reconciliationState = TxReconciliationState.Included;
      }
    }

    if (!reconciliationState) {
      const searchStartBlockHeight = this.getSearchStartBlockHeight(tx);
      const maxBlocksToCheck = Math.min(
        inclusionWindow,
        Math.max(0, bestBlockInfo.blockNumber - searchStartBlockHeight),
      );
      const findTransactionResult = await TransactionEvents.findByExtrinsicHash({
        blockWatch: this.blockWatch,
        extrinsicHash: tx.extrinsicHash,
        maxBlocksToCheck,
        bestBlockHeight: bestBlockInfo.blockNumber,
        searchStartBlockHeight,
        blockCache: this.#blockCache,
      });
      if (findTransactionResult) {
        reconciliationState = TxReconciliationState.Included;
        if (tx.blockHash === findTransactionResult.blockHash) {
          const { extrinsicEvents, ...txResultDetails } = findTransactionResult;
          console.log('[TransactionTracker] No change in block', {
            id: tx.id,
            ...txResultDetails,
            transactionEvents: extrinsicEvents,
          });
        } else {
          const { blockHash, blockNumber, blockTime, fee, tip, error, extrinsicEvents, extrinsicIndex } =
            findTransactionResult;
          const included = { ...tx, isFailureAcknowledged: false };
          await table.recordInBlock(included, {
            blockNumber,
            blockHash,
            blockTime: new Date(blockTime),
            feePlusTip: fee,
            tip,
            extrinsicError: error,
            transactionEvents: extrinsicEvents,
            extrinsicIndex,
          });
          Object.assign(tx, included);
          await txResult.setSeenInBlock(client, {
            blockHash: hexToU8a(blockHash),
            blockNumber,
            events: extrinsicEvents,
            extrinsicIndex,
          });

          if (blockNumber <= finalizedHeight) {
            await table.markFinalized(tx, {
              blockNumber: finalizedHeight,
              blockTime: new Date(finalizedBlockTime),
            });
            await txResult.setFinalized(client);
          }
        }
        if (shouldRescanBestBlockTx) {
          await this.recordHistoryStatus({
            transactionId: tx.id,
            status: TransactionHistoryStatus.InBlock,
            source: TransactionHistorySource.Block,
            blockHeight: findTransactionResult.blockNumber,
            blockHash: findTransactionResult.blockHash,
          });
        }
      } else {
        reconciliationState = TxReconciliationState.Absent;
        console.log('[TransactionTracker] No transaction found as of block', {
          bestBlockNumber: bestBlockInfo.blockNumber,
          id: tx.id,
        });

        if (tx.txNonce != null && tx.finalizedHeadHeight !== finalizedHeight) {
          let finalizedAccountNoncePromise = finalizedAccountNonceByAddress.get(tx.accountAddress);
          if (!finalizedAccountNoncePromise) {
            finalizedAccountNoncePromise = (async () => {
              try {
                const api = await this.blockWatch.getApi(finalizedBlockHeader);
                const account = await api.query.system.account(tx.accountAddress);
                return account.nonce;
              } catch (error) {
                console.warn('[TransactionTracker] Unable to check finalized account nonce', {
                  accountAddress: tx.accountAddress,
                  finalizedHeight,
                  error,
                });
              }
            })();
            finalizedAccountNonceByAddress.set(tx.accountAddress, finalizedAccountNoncePromise);
          }

          const finalizedAccountNonce = await finalizedAccountNoncePromise;
          if (finalizedAccountNonce === undefined) {
            reconciliationState = TxReconciliationState.Unavailable;
          } else if (finalizedAccountNonce > tx.txNonce) {
            const error = new TxSubmissionError(
              TxSubmissionErrorCode.Invalid,
              'Transaction nonce was already used by another transaction.',
            );
            txResult.submissionError = error;
            await this.recordHistoryStatus({
              transactionId: tx.id,
              status: TransactionHistoryStatus.Invalid,
              source: TransactionHistorySource.Local,
            });
            await this.recordSubmissionError(tx, error);
            return TxReconciliationState.NonceConsumed;
          }
        }

        if (
          reconciliationState === TxReconciliationState.Absent &&
          tx.mortalityPeriod !== 0 &&
          finalizedHeight - tx.submittedAtBlockHeight > inclusionWindow
        ) {
          try {
            if (await this.isInTransactionPool(tx.extrinsicHash)) {
              reconciliationState = TxReconciliationState.InPool;
            } else {
              console.log(`[TransactionTracker] Marking transaction #${tx.id} expired:`, tx.extrinsicHash);
              txResult.extrinsicError = new Error('Transaction expired waiting for block inclusion');
              await txResult.setFinalized(client);
              await table.markExpiredWaitingForBlock(tx);
            }
          } catch (error) {
            console.warn('[TransactionTracker] Unable to check transaction pool before expiring transaction', {
              transactionId: tx.id,
              error,
            });
            reconciliationState = TxReconciliationState.Unavailable;
          }
        }
      }
    }

    if (reconciliationState === TxReconciliationState.Unavailable) {
      return reconciliationState;
    }
    if (tx.status !== TransactionStatus.Finalized && tx.status !== TransactionStatus.Error) {
      await table.updateFinalizedHead(tx, {
        blockNumber: finalizedHeight,
        blockTime: new Date(finalizedBlockTime),
      });
      txInfo.finalizedHeadHeight = finalizedHeight;
    }
    if (reconciliationState === TxReconciliationState.InPool) {
      return reconciliationState;
    }

    this.#reconciliationByTxId.set(tx.id, { head: reconciliationHead, state: reconciliationState });
    return reconciliationState;
  }

  private async isInTransactionPool(extrinsicHash: string): Promise<boolean> {
    const client = await getMainchainClient(false);
    const pendingExtrinsics = await client.rpc.author.pendingExtrinsics();
    return pendingExtrinsics.some(extrinsic => extrinsic.hash.toHex() === extrinsicHash);
  }

  private async getTable(): Promise<TransactionsTable> {
    this.#table ??= await this.dbPromise.then(x => x.transactionsTable);
    return this.#table;
  }

  private async getHistoryTable(): Promise<TransactionStatusHistoryTable> {
    this.#historyTable ??= await this.dbPromise.then(x => x.transactionStatusHistoryTable);
    return this.#historyTable;
  }

  private getSearchStartBlockHeight(tx: ITransactionRecord): number {
    if (tx.finalizedHeadHeight === undefined) {
      return tx.submittedAtBlockHeight;
    }

    // Start from the last finalized head we processed so a tx that reappears on
    // the canonical chain at that boundary is still rediscovered.
    return Math.max(tx.submittedAtBlockHeight, tx.finalizedHeadHeight);
  }

  private async recordSubmissionError(record: ITransactionRecord, error: Error) {
    if (record.status === TransactionStatus.Error) return;
    const table = await this.getTable();
    await table.recordSubmissionError(record, error);
  }

  private async runInTransactionStatusLane<T>(transactionId: number, callback: () => Promise<T>): Promise<T> {
    const priorLane = this.#statusLaneByTxId.get(transactionId) ?? Promise.resolve();
    let releaseLane!: VoidFunction;
    const lane = new Promise<void>(resolve => {
      releaseLane = resolve;
    });
    const currentLane = priorLane.then(() => lane);
    this.#statusLaneByTxId.set(transactionId, currentLane);

    await priorLane;
    try {
      return await callback();
    } finally {
      releaseLane();
      if (this.#statusLaneByTxId.get(transactionId) === currentLane) {
        this.#statusLaneByTxId.delete(transactionId);
      }
    }
  }

  private async reserveLatestNonce(
    client: Awaited<ReturnType<typeof getMainchainClient>>,
    address: string,
  ): Promise<{ nonce: number; release: VoidFunction }> {
    const priorLane = this.#nonceLaneByAddress.get(address) ?? Promise.resolve();
    let releaseLane!: VoidFunction;
    const lane = new Promise<void>(resolve => {
      releaseLane = resolve;
    });
    const currentLane = priorLane.then(() => lane);
    this.#nonceLaneByAddress.set(address, currentLane);

    await priorLane;
    try {
      const nextChainNonce = (await client.rpc.system.accountNextIndex(address)).toNumber();
      return {
        nonce: Math.max(nextChainNonce, this.getNextPendingNonce(address)),
        release: () => {
          releaseLane();
          if (this.#nonceLaneByAddress.get(address) === currentLane) {
            this.#nonceLaneByAddress.delete(address);
          }
        },
      };
    } catch (error) {
      releaseLane();
      if (this.#nonceLaneByAddress.get(address) === currentLane) {
        this.#nonceLaneByAddress.delete(address);
      }
      throw error;
    }
  }

  private getNextPendingNonce(address: string): number {
    let nextNonce = 0;

    for (const txInfo of this.data.txInfos) {
      if (!this.reservesNonceLane(txInfo, address) || txInfo.tx.txNonce == null) continue;
      nextNonce = Math.max(nextNonce, txInfo.tx.txNonce + 1);
    }

    return nextNonce;
  }

  private async handleWatchedResult(record: ITransactionRecord, txResult: TxResult, result: ISubmittableResult) {
    if (this.#isClosed) {
      return;
    }
    this.#pendingWatchResultsByTxId.set(record.id, (this.#pendingWatchResultsByTxId.get(record.id) ?? 0) + 1);

    try {
      await this.runInTransactionStatusLane(record.id, async () => {
        if (this.#isClosed) {
          return;
        }
        const { status } = result;
        const isInBlock = status.isInBlock;
        const isFinalized = status.isFinalized || txResult.isFinalized;
        let blockHash: string | undefined;
        if (isInBlock) {
          blockHash = status.asInBlock.toHex();
        } else if (status.isFinalized) {
          blockHash = status.asFinalized.toHex();
        }
        const submissionError = txResult.submissionError;

        await this.recordWatchStatus(record, {
          isBroadcast: status.isBroadcast,
          isInBlock,
          isFinalized,
          isRetracted: status.isRetracted,
          isUsurped: status.isUsurped,
          isDropped: status.isDropped,
          isInvalid: status.isInvalid,
          blockHash,
          blockNumber: txResult.blockNumber,
          replacementTxHash: status.isUsurped ? status.asUsurped.toHex() : undefined,
        });
        if (submissionError) {
          await this.recordSubmissionError(record, submissionError);
        }
        const txInfo = this.data.txInfos.find(info => info.tx.id === record.id)!;
        await this.updateCanonicalInclusion(txInfo);
      });
    } catch (error) {
      console.error(`[TransactionTracker] Error handling watched tx #${record.id} update`, error);
    } finally {
      const pendingWatchResults = (this.#pendingWatchResultsByTxId.get(record.id) ?? 1) - 1;
      if (pendingWatchResults > 0) {
        this.#pendingWatchResultsByTxId.set(record.id, pendingWatchResults);
      } else {
        this.#pendingWatchResultsByTxId.delete(record.id);
      }
    }
  }

  private async recordWatchStatus(
    record: ITransactionRecord,
    {
      isBroadcast,
      isInBlock,
      isFinalized,
      isRetracted,
      isUsurped,
      isDropped,
      isInvalid,
      blockHash,
      blockNumber,
      replacementTxHash,
    }: IWatchedTxStatus,
  ) {
    this.#reconciliationByTxId.delete(record.id);

    if (isBroadcast) {
      await this.recordHistoryStatus({
        transactionId: record.id,
        status: TransactionHistoryStatus.Broadcast,
        source: TransactionHistorySource.Watch,
      });
    }

    if (isInBlock) {
      await this.recordHistoryStatus({
        transactionId: record.id,
        status: TransactionHistoryStatus.InBlock,
        source: TransactionHistorySource.Watch,
        blockHeight: blockNumber,
        blockHash,
      });
    }

    if (isFinalized) {
      await this.recordHistoryStatus({
        transactionId: record.id,
        status: TransactionHistoryStatus.Finalized,
        source: TransactionHistorySource.Watch,
        blockHeight: blockNumber,
        blockHash,
      });
    }

    if ((isInBlock || isFinalized) && blockNumber != null && blockHash) {
      const findTransactionResult = await TransactionEvents.findByExtrinsicHashInBlock({
        blockWatch: this.blockWatch,
        extrinsicHash: record.extrinsicHash,
        block: {
          blockNumber,
          blockHash,
        },
        blockCache: this.#blockCache,
      });

      if (findTransactionResult) {
        const table = await this.getTable();
        const {
          blockNumber: includedBlockNumber,
          blockHash,
          blockTime,
          fee,
          tip,
          error,
          extrinsicEvents,
          extrinsicIndex,
        } = findTransactionResult;

        const included = { ...record };
        if (
          !this.hasSameIncludedOutcome(record, {
            blockHash,
            blockExtrinsicIndex: extrinsicIndex,
            blockExtrinsicErrorJson: error,
          })
        ) {
          included.isFailureAcknowledged = false;
        }
        await table.recordInBlock(included, {
          blockNumber: includedBlockNumber,
          blockHash,
          blockTime: new Date(blockTime),
          feePlusTip: fee,
          tip,
          extrinsicError: error,
          transactionEvents: extrinsicEvents,
          extrinsicIndex,
        });

        Object.assign(record, included);

        if (isFinalized) {
          const finalizedHeadBlockNumber = Math.max(
            this.blockWatch.finalizedBlockHeader.blockNumber,
            includedBlockNumber,
          );
          const finalizedHeadBlockTime =
            finalizedHeadBlockNumber === includedBlockNumber
              ? new Date(blockTime)
              : new Date(this.blockWatch.finalizedBlockHeader.blockTime);

          await table.markFinalized(record, {
            blockNumber: finalizedHeadBlockNumber,
            blockTime: finalizedHeadBlockTime,
          });
        }
      }
    }

    if (isRetracted) {
      await this.recordHistoryStatus({
        transactionId: record.id,
        status: TransactionHistoryStatus.Retracted,
        source: TransactionHistorySource.Watch,
      });
    }

    if (isUsurped && replacementTxHash) {
      await this.recordHistoryStatus({
        transactionId: record.id,
        status: TransactionHistoryStatus.Usurped,
        source: TransactionHistorySource.Watch,
        replacementTxHash,
      });
    }

    if (isDropped) {
      await this.recordHistoryStatus({
        transactionId: record.id,
        status: TransactionHistoryStatus.Dropped,
        source: TransactionHistorySource.Watch,
      });
    }

    if (isInvalid) {
      await this.recordHistoryStatus({
        transactionId: record.id,
        status: TransactionHistoryStatus.Invalid,
        source: TransactionHistorySource.Watch,
      });
    }
  }

  private async recordHistoryStatus(entry: Parameters<TransactionStatusHistoryTable['record']>[0]) {
    const historyTable = await this.getHistoryTable();
    const latest = await historyTable.record(entry);
    if (!latest) return;
    if (latest.status === TransactionHistoryStatus.Error) return;

    const info = this.data.txInfos.find(info => info.tx.id === entry.transactionId);
    if (info) info.observedStatus = latest;
  }

  private isPendingTxInfoAtLoad(txInfo: TransactionInfo) {
    if (this.hasUnresolvedInclusion(txInfo)) return true;
    if (txInfo.statusAtLoad !== TransactionStatus.Submitted && txInfo.statusAtLoad !== TransactionStatus.InBlock) {
      return false;
    }

    const latestWatchStatus = txInfo.observedStatus?.status;
    return !this.isNonResumableWatchStatus(latestWatchStatus);
  }

  private isTrackedAsPending(txInfo: TransactionInfo) {
    if (this.hasUnresolvedInclusion(txInfo)) return true;
    if (txInfo.tx.status !== TransactionStatus.Submitted && txInfo.tx.status !== TransactionStatus.InBlock) {
      return false;
    }
    if (txInfo.txResult.submissionError) {
      return false;
    }
    return !this.isNonResumableWatchStatus(txInfo.observedStatus?.status);
  }

  private reservesNonceLane(txInfo: TransactionInfo, address: string) {
    if (txInfo.tx.accountAddress !== address) return false;
    if (!this.isTrackedAsPending(txInfo)) return false;
    return !this.isNonResumableWatchStatus(txInfo.observedStatus?.status);
  }

  private isNonResumableWatchStatus(status?: TransactionHistoryStatus) {
    if (!status) return false;
    return (
      status === TransactionHistoryStatus.Dropped ||
      status === TransactionHistoryStatus.Usurped ||
      status === TransactionHistoryStatus.Invalid
    );
  }

  private shouldRestoreStoredEventsAtLoad(txInfo: TransactionInfo) {
    return !!txInfo.tx.blockExtrinsicEventsJson?.length && this.isPendingTxInfoAtLoad(txInfo);
  }

  private hasSameIncludedOutcome(
    record: ITransactionRecord,
    observed: Pick<IObservedTransactionRecord, 'blockHash' | 'blockExtrinsicIndex' | 'blockExtrinsicErrorJson'>,
  ): boolean {
    if (record.blockHash !== observed.blockHash || record.blockExtrinsicIndex !== observed.blockExtrinsicIndex)
      return false;

    const previousError = record.blockExtrinsicErrorJson;
    const observedError = observed.blockExtrinsicErrorJson;
    if (!previousError || !observedError) return !previousError && !observedError;
    if (previousError.batchInterruptedIndex !== observedError.batchInterruptedIndex) return false;
    if (previousError.errorCode && observedError.errorCode) return previousError.errorCode === observedError.errorCode;
    return previousError.message === observedError.message;
  }
}
