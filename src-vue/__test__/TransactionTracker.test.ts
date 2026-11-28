import { AccountSecurityBatch } from '../lib/AccountSecurity.ts';
import { TransactionEvents, type ArgonClient, type BlockWatch, MoveToken, TxSubmitter } from '@argonprotocol/apps-core';
import { ExtrinsicError, getOfflineRegistry } from '@argonprotocol/mainchain';
import { SubmittableResult } from '@polkadot/api/submittable/Result';
import type { ISubmittableResult } from '@polkadot/types/types';
import { TypeRegistry } from '@polkadot/types';
import { computed, reactive } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { numberCodec } from '../../core/__test__/helpers/codecs.ts';
import { TxAttemptState, TransactionTracker } from '../lib/TransactionTracker.ts';
import { ExtrinsicType, type ITransactionRecord, TransactionStatus } from '../lib/db/TransactionsTable.ts';
import { TransactionHistorySource, TransactionHistoryStatus } from '../lib/db/TransactionStatusHistoryTable.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { EthereumOutboundTransferTracker } from '../lib/EthereumOutboundTransferTracker.ts';
import { EthereumClient } from '../lib/EthereumClient.ts';
import { createCrosschainTransferProgress, OUTBOUND_TRANSFER_STEP_TITLES } from '../lib/CrosschainTransferProgress.ts';

vi.mock('../stores/mainchain.ts', () => ({
  getMainchainClient: vi.fn(async () => ({})),
}));

type ITransactionTrackerTestApi = {
  handleWatchedResult: (tx: ITransactionRecord, txResult: any, result: any) => Promise<void>;
  updatePendingStatuses: (bestBlockInfo: { blockNumber: number }) => Promise<void>;
  watchForUpdates: () => Promise<void>;
};

describe('TransactionTracker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(TxSubmitter.prototype, 'sign').mockImplementation(async function (this: TxSubmitter, options = {}) {
      const signed = await this.tx.signAsync(this.signer.address, options);
      Object.assign(signed, {
        era: new TypeRegistry().createType('ExtrinsicEra', 0),
      });
      return signed;
    });
  });

  it('retries a failed load and clears stale tx type entries on reload', async () => {
    let resolveReload!: (value: ITransactionRecord[]) => void;
    const reloadRows = new Promise<ITransactionRecord[]>(resolve => {
      resolveReload = resolve;
    });
    const initialTx = createTransaction({
      id: 20,
      extrinsicType: ExtrinsicType.VaultCollect,
      status: TransactionStatus.Finalized,
      isFinalized: true,
    });
    const reloadedTx = createTransaction({
      id: 21,
      extrinsicType: ExtrinsicType.Transfer,
      status: TransactionStatus.Finalized,
      isFinalized: true,
    });
    const { tracker, table, blockWatch } = createLoadTracker({
      txsByLoad: [[], [initialTx], reloadRows],
      blockWatch: {
        start: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined),
      },
    });

    await expect(tracker.load()).rejects.toThrow('offline');
    await tracker.load();

    expect(blockWatch.start).toHaveBeenCalledTimes(2);
    expect(tracker.data.txInfosByType[ExtrinsicType.VaultCollect]?.tx.id).toBe(initialTx.id);

    const reloadPromise = tracker.load(true);
    let didReloadResolve = false;
    void reloadPromise.then(() => {
      didReloadResolve = true;
    });
    await Promise.resolve();

    expect(table.fetchAll).toHaveBeenCalledTimes(3);
    expect(didReloadResolve).toBe(false);

    resolveReload([reloadedTx]);
    await reloadPromise;

    expect(tracker.data.txInfos).toHaveLength(1);
    expect(tracker.data.txInfos[0].tx.id).toBe(reloadedTx.id);
    expect(tracker.data.txInfosByType[ExtrinsicType.Transfer]?.tx.id).toBe(reloadedTx.id);
    expect(tracker.data.txInfosByType[ExtrinsicType.VaultCollect]).toBeUndefined();
  });

  it('restores a durable timeout as a terminal error that allows retry after restart', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const blockWatch = {
      start: vi.fn(async () => undefined),
      events: { on: vi.fn() },
    } as unknown as BlockWatch;
    const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
    vi.mocked(getMainchainClient).mockResolvedValueOnce({ registry: getOfflineRegistry() } as unknown as ArgonClient);

    try {
      const record = await db.transactionsTable.insert({
        extrinsicHash: '0x01',
        extrinsicMethodJson: {},
        metadataJson: {},
        extrinsicType: ExtrinsicType.VaultCreate,
        accountAddress: walletKeys.vaultingAddress,
        submittedAtBlockHeight: 10,
        submittedAtTime: new Date('2026-09-01T12:00:00Z'),
        txNonce: 0,
      });
      await db.transactionsTable.markExpiredWaitingForBlock(record);

      await tracker.load();
      const txInfo = tracker.data.txInfos[0];
      expect(txInfo.getStatus().error?.message).toBe('Transaction expired waiting for block inclusion');
      await expect(txInfo.txResult.waitForInFirstBlock).rejects.toThrow('Transaction expired');
      await expect(txInfo.waitForPostProcessing).rejects.toThrow('Transaction expired');
      await expect(tracker.getTxAttemptState(txInfo, 2)).resolves.toBe(TxAttemptState.Replace);
      expect(tracker.pendingBlockTxInfosAtLoad).toHaveLength(0);
    } finally {
      await tracker.shutdown();
      await db.close();
    }
  });

  it('reads latest transaction history beyond the SQLite parameter limit', async () => {
    const db = await createTestDb();

    try {
      await db.execute(`WITH RECURSIVE ids(id) AS (
        SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 32767
      )
      INSERT INTO Transactions (
        id, extrinsicHash, extrinsicMethodJson, extrinsicType, metadataJson,
        accountAddress, submittedAtTime, submittedAtBlockHeight
      )
      SELECT id, '0x01', '{}', 'Transfer', '{}', '5test', '2026-01-01', 1 FROM ids`);
      await db.transactionStatusHistoryTable.record({
        transactionId: 1,
        status: TransactionHistoryStatus.Submitted,
        source: TransactionHistorySource.Local,
      });
      await db.transactionStatusHistoryTable.record({
        transactionId: 32_767,
        status: TransactionHistoryStatus.Finalized,
        source: TransactionHistorySource.Block,
      });

      const history = await db.transactionStatusHistoryTable.fetchLatestForTransactions();
      expect([...history].map(([id, record]) => [id, record.status])).toEqual([
        [1, TransactionHistoryStatus.Submitted],
        [32_767, TransactionHistoryStatus.Finalized],
      ]);
    } finally {
      await db.close();
    }
  });

  it('waits for the initial load before finding the latest transaction attempt', async () => {
    let resolveLoad!: (value: ITransactionRecord[]) => void;
    const loadRows = new Promise<ITransactionRecord[]>(resolve => {
      resolveLoad = resolve;
    });
    const tx = createTransaction({
      id: 22,
      extrinsicType: ExtrinsicType.MiningBidProxySetup,
      status: TransactionStatus.Finalized,
      isFinalized: true,
    });
    const { tracker, table } = createLoadTracker({ txsByLoad: [loadRows] });

    const attemptPromise = tracker.findLatestTxAttempt({
      extrinsicType: ExtrinsicType.MiningBidProxySetup,
      waitForConfirmations: 2,
    });

    await vi.waitFor(() => expect(table.fetchAll).toHaveBeenCalledOnce());
    expect(tracker.data.txInfos).toHaveLength(0);

    resolveLoad([tx]);

    await expect(attemptPromise).resolves.toMatchObject({
      txInfo: { tx: { id: tx.id } },
      txAttemptState: TxAttemptState.Finalized,
    });
  });

  it('does not resume dropped attempts at load, but keeps tracking them on-chain', async () => {
    const tx = createTransaction({
      id: 1,
      status: TransactionStatus.Submitted,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const { tracker } = await createTracker({
      txs: [tx],
      finalizedHeight: 100,
      latestHistoryByTxId: new Map([
        [
          tx.id,
          {
            id: 1,
            transactionId: tx.id,
            status: TransactionHistoryStatus.Dropped,
            source: TransactionHistorySource.Watch,
            createdAt: new Date('2026-03-21T10:00:00Z'),
          },
        ],
      ]),
    });

    expect(tracker.pendingBlockTxInfosAtLoad).toHaveLength(0);
    expect(tracker.data.txInfos[0].txResult.submissionError).toBeUndefined();
  });

  it('restores in-block extrinsic errors without finalizing non-finalized transactions', async () => {
    vi.mocked(getMainchainClient).mockResolvedValueOnce({ registry: getOfflineRegistry() } as unknown as ArgonClient);
    const tx = createTransaction({
      id: 12,
      status: TransactionStatus.InBlock,
      isFinalized: false,
      blockExtrinsicErrorJson: {
        errorCode: 'bitcoinLocks.InsufficientVaultFunds',
        details: 'bitcoinLocks.InsufficientVaultFunds',
        message: 'bitcoinLocks.InsufficientVaultFunds',
      },
    });
    const { tracker } = await createTracker({
      txs: [tx],
      finalizedHeight: 101,
    });

    const txResult = tracker.data.txInfos[0].txResult;
    expect(txResult.extrinsicError?.message).toBe(
      "There aren't enough funds in the vault to cover the requested bitcoin lock",
    );
    expect(txResult.isFinalized).toBe(false);
  });

  it.each([
    [
      'Token.FundsUnavailable',
      'Not enough available funds to cover the transaction and its fees. Reduce the amount or add funds, then try again.',
    ],
    [
      '{"token":"FundsUnavailable"}',
      'Not enough available funds to cover the transaction and its fees. Reduce the amount or add funds, then try again.',
    ],
    [
      'bitcoinLocks.AccountWouldGoBelowMinimumBalance',
      'Your account needs to keep a minimum balance. Reduce the amount and try again.',
    ],
    [
      'Arithmetic.Overflow',
      'The transaction could not be completed. Please try again or contact support if the problem continues. (Error code: Arithmetic.Overflow)',
    ],
    [
      '{"module":{"index":9,"error":"0x08000000"}}',
      'The transaction could not be completed. Please try again or contact support if the problem continues. (Error code: {"module":{"index":9,"error":"0x08000000"}})',
    ],
  ])(
    'restores readable transaction progress and transfer failure notices from a stored %s error',
    async (errorCode, message) => {
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys();
      const blockWatch = {
        start: vi.fn(async () => undefined),
        events: { on: vi.fn() },
      } as unknown as BlockWatch;
      const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
      vi.mocked(getMainchainClient).mockResolvedValueOnce({ registry: getOfflineRegistry() } as unknown as ArgonClient);

      try {
        const record = await db.transactionsTable.insert({
          extrinsicHash: '0x01',
          extrinsicMethodJson: {},
          metadataJson: {},
          extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
          accountAddress: walletKeys.vaultingAddress,
          submittedAtBlockHeight: 10,
          submittedAtTime: new Date('2026-09-01T12:00:00Z'),
          txNonce: 0,
        });
        await db.transactionsTable.recordInBlock(record, {
          blockNumber: 11,
          blockHash: '0x02',
          blockTime: new Date('2026-09-01T12:00:06Z'),
          feePlusTip: 35_000n,
          tip: 5_000n,
          extrinsicIndex: 0,
          transactionEvents: [],
          extrinsicError: new ExtrinsicError(errorCode, undefined, 2),
        });
        await db.transactionsTable.markFinalized(record);
        await db.crosschainOutboundTransfersTable.recordRequestSubmittedToArgon({
          id: 'failed-argon-request',
          destinationChain: 'Ethereum',
          token: MoveToken.ARGN,
          amount: 100_000n,
          argonSourceAddress: walletKeys.vaultingAddress,
          destinationAddress: walletKeys.coreEthereumAddress,
          argonRequestTransactionId: record.id,
          progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
        });
        // The named token case restarts before the outbound failure notice has been saved.
        if (errorCode !== 'Token.FundsUnavailable') {
          await db.crosschainOutboundTransfersTable.recordFailed({
            id: 'failed-argon-request',
            failureReason: errorCode,
          });
        }

        // A new tracker reconstructs the old failure from the durable database.
        await tracker.load();
        const txInfo = tracker.data.txInfos[0];
        expect(txInfo.txResult.extrinsicError).toMatchObject({
          errorCode,
          message,
          batchInterruptedIndex: 2,
          txFee: 35_000n,
        });
        await expect(txInfo.txResult.waitForFinalizedBlock).rejects.toThrow(message);
        const progressError = await new Promise<Error | undefined>(resolve => {
          txInfo.subscribeToProgress((_progress, error) => resolve(error));
        });
        expect(progressError).toBe(txInfo.txResult.extrinsicError);
        expect(progressError?.message).toBe(message);
        txInfo.unsubscribeFromProgress();

        const outbound = new EthereumOutboundTransferTracker(
          Promise.resolve(db),
          tracker,
          blockWatch,
          walletKeys,
          () => new AccountSecurityBatch(async () => {}),
          new EthereumClient(walletKeys, 'https://ethereum.test'),
        );
        await outbound.load();
        await vi.waitFor(() => {
          expect(outbound.getTransfer('failed-argon-request')?.transferState).toMatchObject({
            needsAttention: true,
            isSubmitting: false,
            error: message,
          });
        });
        if (errorCode === 'Token.FundsUnavailable') {
          expect((await db.crosschainOutboundTransfersTable.get('failed-argon-request'))?.failureReason).toBe(message);
        }
      } finally {
        tracker.shutdown();
        await db.close();
      }
    },
  );

  it('treats a recent submitted attempt as pending', async () => {
    const tx = createTransaction({
      id: 2,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    const { tracker } = await createTracker({
      txs: [tx],
      finalizedHeight: 101,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
    expect(findTransaction).toHaveBeenCalledOnce();
    findTransaction.mockRestore();
  });

  it('replaces a recent submitted attempt when its finalized nonce was already used', async () => {
    const tx = createTransaction({
      id: 3,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      txNonce: 4,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    const { tracker, historyTable } = await createTracker({
      txs: [tx],
      finalizedHeight: 101,
      finalizedAccountNonce: 5,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Replace);
    expect(historyTable.record).toHaveBeenCalledWith({
      transactionId: tx.id,
      status: TransactionHistoryStatus.Invalid,
      source: TransactionHistorySource.Local,
    });
    findTransaction.mockRestore();
  });

  it('preserves a consumed nonce error when the submitted attempt is overdue', async () => {
    const tx = createTransaction({
      id: 4,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      txNonce: 4,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    const { tracker } = await createTracker({
      txs: [tx],
      finalizedHeight: 161,
      finalizedAccountNonce: 5,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Replace);

    const txResult = tracker.data.txInfos[0].txResult;
    expect(txResult.submissionError?.message).toBe('Transaction nonce was already used by another transaction.');
    expect(txResult.extrinsicError).toBeUndefined();
    expect(txResult.isFinalized).toBe(false);
    findTransaction.mockRestore();
  });

  it.each([0, 5])(
    'does not expire an immortal attempt unless its finalized nonce is consumed (%s)',
    async finalizedAccountNonce => {
      const tx = {
        ...createTransaction({
          id: 4,
          status: TransactionStatus.Submitted,
          submittedAtBlockHeight: 100,
          txNonce: 4,
          blockHeight: undefined,
          blockHash: undefined,
        }),
        mortalityPeriod: 0,
      };
      const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
      const { tracker } = await createTracker({ txs: [tx], finalizedHeight: 200, finalizedAccountNonce });
      try {
        expect(await tracker.reconcileUnconfirmedTransaction(tracker.data.txInfos[0], 64)).toBe(
          finalizedAccountNonce > 4,
        );
        expect(tx.status).not.toBe(TransactionStatus.TimedOutWaitingForBlock);
      } finally {
        findTransaction.mockRestore();
      }
    },
  );

  it('drops a stale submitted attempt and releases its nonce for replacement', async () => {
    const tx = createTransaction({
      id: 3,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      txNonce: 4,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const replacementTx = {
      signAsync: vi.fn(async (_signer, options) => ({
        hash: { toHex: () => '0xreplacement' },
        method: { toHuman: () => ({ section: 'proxy', method: 'addProxy' }) },
        nonce: numberCodec(options.nonce),
        send: vi.fn(async () => undefined),
      })),
    };
    const client = {
      tx: vi.fn(() => replacementTx),
      rpc: {
        author: {
          pendingExtrinsics: vi.fn(async () => []),
        },
        chain: {
          getHeader: vi.fn(async () => ({ number: numberCodec(103) })),
        },
        system: {
          accountNextIndex: vi.fn(async () => numberCodec(4)),
        },
      },
    };
    vi.mocked(getMainchainClient).mockResolvedValue(client as any);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce(undefined);
    const { tracker, historyTable } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Replace);
    expect(historyTable.record).toHaveBeenCalledWith({
      transactionId: tx.id,
      status: TransactionHistoryStatus.Dropped,
      source: TransactionHistorySource.Local,
    });

    await tracker.submitAndWatch({
      client: client as any,
      tx: replacementTx as any,
      txSigner: { address: tx.accountAddress } as any,
      extrinsicType: tx.extrinsicType,
      useLatestNonce: true,
    });
    expect(replacementTx.signAsync).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ nonce: 4 }));
    findTransaction.mockRestore();
  });

  it('keeps a stale submitted attempt pending while it remains in the transaction pool', async () => {
    const tx = createTransaction({
      id: 3,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    vi.mocked(getMainchainClient).mockResolvedValue({
      rpc: {
        author: {
          pendingExtrinsics: vi.fn(async () => [{ hash: { toHex: () => tx.extrinsicHash } }]),
        },
      },
    } as any);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce(undefined);
    const { tracker, historyTable } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
    expect(historyTable.record).not.toHaveBeenCalled();
    findTransaction.mockRestore();
  });

  it('keeps an overdue submitted attempt pending while it remains in the transaction pool', async () => {
    const tx = createTransaction({
      id: 4,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      txNonce: 4,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    vi.mocked(getMainchainClient).mockResolvedValue({
      rpc: {
        author: {
          pendingExtrinsics: vi.fn(async () => [{ hash: { toHex: () => tx.extrinsicHash } }]),
        },
      },
    } as any);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    const { tracker, table, historyTable } = await createTracker({
      txs: [tx],
      finalizedHeight: 161,
      finalizedAccountNonce: 4,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
    expect(table.markExpiredWaitingForBlock).not.toHaveBeenCalled();
    expect(historyTable.record).not.toHaveBeenCalled();
    findTransaction.mockRestore();
  });

  it('keeps a stale submitted attempt pending when found in a canonical block', async () => {
    const tx = createTransaction({
      id: 3,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const pendingExtrinsics = vi.fn(async () => []);
    vi.mocked(getMainchainClient).mockResolvedValue({
      rpc: {
        author: { pendingExtrinsics },
      },
    } as any);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce({
      blockNumber: 102,
      blockHash: '0xcanonical',
      blockTime: new Date('2026-03-20T20:04:00Z').getTime(),
      extrinsicIndex: 1,
      fee: 1n,
      tip: 0n,
      extrinsicEvents: [],
    });
    const { tracker, table, historyTable } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
    expect(table.recordInBlock).toHaveBeenCalledWith(tx, {
      blockNumber: 102,
      blockHash: '0xcanonical',
      blockTime: new Date('2026-03-20T20:04:00Z'),
      feePlusTip: 1n,
      tip: 0n,
      extrinsicError: undefined,
      transactionEvents: [],
      extrinsicIndex: 1,
    });
    expect(pendingExtrinsics).not.toHaveBeenCalled();
    expect(historyTable.record).not.toHaveBeenCalled();
    findTransaction.mockRestore();
  });

  it('rechecks canonical blocks when the best head changes during the transaction pool lookup', async () => {
    const tx = createTransaction({
      id: 3,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const canonicalTransaction = {
      blockNumber: 104,
      blockHash: '0xcanonical',
      blockTime: new Date('2026-03-20T20:06:00Z').getTime(),
      extrinsicIndex: 1,
      fee: 1n,
      tip: 0n,
      extrinsicEvents: [],
    };
    const findTransaction = vi
      .spyOn(TransactionEvents, 'findByExtrinsicHash')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(canonicalTransaction);
    const { tracker, table, historyTable, blockWatch } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });
    vi.mocked(getMainchainClient).mockResolvedValue({
      rpc: {
        author: {
          pendingExtrinsics: vi.fn(async () => {
            blockWatch.bestBlockHeader = { blockNumber: 104 };
            return [];
          }),
        },
      },
    } as any);

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
    expect(findTransaction).toHaveBeenCalledTimes(2);
    expect(table.recordInBlock).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ blockNumber: 104, blockHash: '0xcanonical' }),
    );
    expect(historyTable.record).not.toHaveBeenCalled();
    findTransaction.mockRestore();
  });

  it('does not rescan a transaction after it is dropped while a status update is queued', async () => {
    const tx = createTransaction({
      id: 3,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    let finishPoolLookup!: () => void;
    const poolLookup = new Promise<void>(resolve => {
      finishPoolLookup = resolve;
    });
    const pendingExtrinsics = vi.fn(async () => {
      await poolLookup;
      return [];
    });
    vi.mocked(getMainchainClient).mockResolvedValue({
      rpc: { author: { pendingExtrinsics } },
    } as any);
    const findTransaction = vi
      .spyOn(TransactionEvents, 'findByExtrinsicHash')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        blockNumber: 104,
        blockHash: '0xlate',
        blockTime: new Date('2026-03-20T20:06:00Z').getTime(),
        extrinsicIndex: 1,
        fee: 1n,
        tip: 0n,
        extrinsicEvents: [],
      });
    const { tracker, table } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });
    const attemptState = tracker.getTxAttemptState(tracker.data.txInfos[0], 2);
    await vi.waitFor(() => expect(pendingExtrinsics).toHaveBeenCalledOnce());

    const statusUpdate = (tracker as unknown as ITransactionTrackerTestApi).updatePendingStatuses({
      blockNumber: 104,
    });
    finishPoolLookup();

    await expect(attemptState).resolves.toBe(TxAttemptState.Replace);
    await statusUpdate;
    expect(findTransaction).toHaveBeenCalledOnce();
    expect(table.recordInBlock).not.toHaveBeenCalled();
    findTransaction.mockRestore();
  });

  it('keeps an attempt pending when an in-block watch update arrives during the pool lookup', async () => {
    const tx = createTransaction({
      id: 7,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    let finishPoolLookup!: () => void;
    const poolLookup = new Promise<void>(resolve => {
      finishPoolLookup = resolve;
    });
    const pendingExtrinsics = vi.fn(async () => {
      await poolLookup;
      return [];
    });
    vi.mocked(getMainchainClient).mockResolvedValue({
      rpc: { author: { pendingExtrinsics } },
    } as any);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    let finishWatchLookup!: () => void;
    const watchLookup = new Promise<void>(resolve => {
      finishWatchLookup = resolve;
    });
    const findWatchedTransaction = vi
      .spyOn(TransactionEvents, 'findByExtrinsicHashInBlock')
      .mockImplementation(async () => {
        await watchLookup;
        return {
          blockNumber: 102,
          blockHash: '0xin-block',
          blockTime: new Date('2026-03-20T20:04:00Z').getTime(),
          extrinsicIndex: 1,
          fee: 1n,
          tip: 0n,
          extrinsicEvents: [],
        };
      });
    const { tracker, historyTable } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });
    const attemptState = tracker.getTxAttemptState(tracker.data.txInfos[0], 2);
    await vi.waitFor(() => expect(pendingExtrinsics).toHaveBeenCalledOnce());

    const watchUpdate = (tracker as unknown as ITransactionTrackerTestApi).handleWatchedResult(
      tx,
      {
        blockNumber: 102,
        isFinalized: false,
      },
      {
        status: {
          isBroadcast: false,
          isInBlock: true,
          isFinalized: false,
          isRetracted: false,
          isUsurped: false,
          isDropped: false,
          isInvalid: false,
          asInBlock: { toHex: () => '0xin-block' },
        },
      },
    );
    await Promise.resolve();
    finishPoolLookup();

    await expect(attemptState).resolves.toBe(TxAttemptState.Pending);
    finishWatchLookup();
    await watchUpdate;
    expect(historyTable.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: TransactionHistoryStatus.Dropped }),
    );
    findTransaction.mockRestore();
    findWatchedTransaction.mockRestore();
  });

  it('keeps a stale submitted attempt pending when the transaction pool is unavailable', async () => {
    const tx = createTransaction({
      id: 3,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      blockHeight: undefined,
      blockHash: undefined,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    vi.mocked(getMainchainClient).mockResolvedValue({
      rpc: {
        author: {
          pendingExtrinsics: vi.fn().mockRejectedValue(new Error('Transaction pool unavailable')),
        },
      },
    } as any);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce(undefined);
    const { tracker, historyTable } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
    expect(historyTable.record).not.toHaveBeenCalled();
    findTransaction.mockRestore();
  });

  it('replaces an in-block attempt missing from canonical history after the grace window', async () => {
    const tx = createTransaction({
      id: 4,
      status: TransactionStatus.InBlock,
      blockHeight: 100,
      blockHash: '0xmissing',
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    vi.mocked(getMainchainClient).mockResolvedValue({
      rpc: {
        author: {
          pendingExtrinsics: vi.fn(async () => []),
        },
      },
    } as any);
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    const { tracker, blockWatch } = await createTracker({
      txs: [tx],
      finalizedHeight: 101,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);

    blockWatch.finalizedBlockHeader.blockNumber = 103;
    blockWatch.getFinalizedHash.mockResolvedValue('0xcanonical');

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Replace);
    findTransaction.mockRestore();
  });

  it('keeps an in-block attempt pending when its finalized hash remains canonical', async () => {
    const tx = createTransaction({
      id: 5,
      status: TransactionStatus.InBlock,
      blockHeight: 100,
      blockHash: '0xcanonical',
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const { tracker, blockWatch } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });
    blockWatch.getFinalizedHash.mockResolvedValue('0xcanonical');

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
  });

  it('keeps a stale in-block attempt pending when canonical history is unavailable', async () => {
    const tx = createTransaction({
      id: 6,
      status: TransactionStatus.InBlock,
      blockHeight: 100,
      blockHash: '0xunknown',
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const { tracker, blockWatch } = await createTracker({
      txs: [tx],
      finalizedHeight: 103,
    });
    blockWatch.getFinalizedHash.mockRejectedValue(new Error('Finalized history unavailable'));

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Pending);
  });

  it('does not retry a transaction based only on its nonce finalizing elsewhere', async () => {
    const db = await createTestDb();
    const call = { section: 'crosschainTransfer', method: 'collateralizeTransfer' };
    const createUnsignedTx = (method = call) => ({
      method,
      signAsync: vi.fn(async (_signer, options) => ({
        hash: { toHex: () => `0x${options.nonce}` },
        method: { toHuman: () => method },
        nonce: numberCodec(options.nonce),
        send: vi.fn(async () => undefined),
      })),
    });
    const client = {
      rpc: {
        chain: {
          getHeader: vi.fn(async () => ({ number: numberCodec(100) })),
        },
        system: {
          accountNextIndex: vi.fn(async () => numberCodec(7)),
        },
      },
      tx: vi.fn((tx: { method: typeof call }) => createUnsignedTx(tx.method)),
    };
    const blockWatch = {
      start: vi.fn().mockResolvedValue(undefined),
      bestBlockHeader: { blockNumber: 105, blockHash: '0x69' },
      finalizedBlockHeader: {
        blockNumber: 105,
        blockTime: new Date('2026-03-20T20:05:00Z').getTime(),
        blockHash: '0x69',
      },
      getApi: vi.fn(async () => ({
        query: {
          system: {
            account: vi.fn(async () => ({ nonce: 8 })),
          },
        },
      })),
      events: { on: vi.fn() },
    };
    const tracker = new TransactionTracker(Promise.resolve(db), blockWatch as any);
    vi.spyOn(tracker as any, 'watchForUpdates').mockResolvedValue(undefined);

    try {
      await tracker.load();
      const originalTxInfo = await tracker.submitAndWatch({
        client: client as any,
        tx: createUnsignedTx() as any,
        txSigner: { address: '5Alice' } as any,
        extrinsicType: ExtrinsicType.CrosschainTransferAuthorize,
        useLatestNonce: true,
      });
      vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce(undefined);
      await (tracker as unknown as ITransactionTrackerTestApi).updatePendingStatuses({ blockNumber: 105 });

      const storedTxs = await db.transactionsTable.fetchAll();
      const originalStoredTx = storedTxs.find(record => record.id === originalTxInfo.tx.id)!;
      const history = await db.transactionStatusHistoryTable.fetchByTransactionId(originalTxInfo.tx.id);
      expect(storedTxs).toHaveLength(1);
      expect(originalStoredTx.followOnTxId).toBeUndefined();
      expect(originalStoredTx.status).toBe(TransactionStatus.Error);
      expect(originalStoredTx.submissionErrorJson?.message).toBe(
        'Transaction nonce was already used by another transaction.',
      );
      expect(history.map(({ status, source }) => [status, source])).toEqual([
        [TransactionHistoryStatus.Submitted, TransactionHistorySource.Local],
        [TransactionHistoryStatus.Invalid, TransactionHistorySource.Local],
        [TransactionHistoryStatus.Error, TransactionHistorySource.Local],
      ]);
    } finally {
      tracker.shutdown();
      await db.close();
    }
  });

  it('retries only a latest-nonce transaction rejected as outdated', async () => {
    const db = await createTestDb();
    const call = { section: 'crosschainTransfer', method: 'collateralizeTransfer' };
    let nextNonce = 7;
    let rejectedNonce = 7;
    let submissionError = new Error('1010: Invalid Transaction: Transaction is outdated');
    const createUnsignedTx = () => ({
      signAsync: vi.fn(async (_signer, options) => ({
        hash: { toHex: () => `0x${options.nonce}` },
        method: { toHuman: () => call },
        nonce: numberCodec(options.nonce),
        send: vi.fn(async () => {
          if (options.nonce === rejectedNonce) {
            nextNonce += 1;
            throw submissionError;
          }
        }),
      })),
    });
    const client = {
      rpc: {
        chain: {
          getHeader: vi.fn(async () => ({ number: numberCodec(100) })),
        },
        system: {
          accountNextIndex: vi.fn(async () => numberCodec(nextNonce)),
        },
      },
      tx: vi.fn(() => createUnsignedTx()),
    };
    const blockWatch = {
      start: vi.fn().mockResolvedValue(undefined),
      bestBlockHeader: { blockNumber: 100, blockHash: '0x64' },
      finalizedBlockHeader: {
        blockNumber: 100,
        blockTime: new Date('2026-03-20T20:00:00Z').getTime(),
        blockHash: '0x64',
      },
      events: { on: vi.fn() },
    };
    const tracker = new TransactionTracker(Promise.resolve(db), blockWatch as any);
    vi.spyOn(tracker as any, 'watchForUpdates').mockResolvedValue(undefined);

    try {
      const txInfo = await tracker.submitAndWatch({
        client: client as any,
        tx: createUnsignedTx() as any,
        txSigner: { address: '5Alice' } as any,
        extrinsicType: ExtrinsicType.CrosschainTransferAuthorize,
        useLatestNonce: true,
      });

      const storedTxs = await db.transactionsTable.fetchAll();
      expect(storedTxs).toHaveLength(2);
      expect(storedTxs.map(record => record.txNonce).sort()).toEqual([7, 8]);
      expect(storedTxs.find(record => record.txNonce === 7)?.status).toBe(TransactionStatus.Error);
      expect(txInfo.tx.txNonce).toBe(8);
      expect(txInfo.tx.status).toBe(TransactionStatus.Submitted);

      nextNonce = 9;
      rejectedNonce = 9;
      submissionError = new Error('1010: Invalid Transaction: Payment');
      const rejectedTxInfo = await tracker.submitAndWatch({
        client: client as any,
        tx: createUnsignedTx() as any,
        txSigner: { address: '5Alice' } as any,
        extrinsicType: ExtrinsicType.CrosschainTransferAuthorize,
        useLatestNonce: true,
      });

      const storedTxsAfterGenericError = await db.transactionsTable.fetchAll();
      expect(storedTxsAfterGenericError).toHaveLength(3);
      expect(storedTxsAfterGenericError.find(record => record.id === rejectedTxInfo.tx.id)?.status).toBe(
        TransactionStatus.Error,
      );
      expect(storedTxsAfterGenericError.some(record => record.txNonce === 10)).toBe(false);
    } finally {
      tracker.shutdown();
      await db.close();
    }
  });

  it('checks the account nonce at the finalized block used for the status scan', async () => {
    const tx = createTransaction({
      id: 5,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      txNonce: 7,
      blockHeight: undefined,
      blockHash: undefined,
    });
    const { tracker, blockWatch } = await createTracker({
      txs: [tx],
      finalizedHeight: 105,
      finalizedAccountNonce: 7,
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce(undefined);

    const statusUpdate = trackerApi.updatePendingStatuses({ blockNumber: 105 });
    blockWatch.finalizedBlockHeader = {
      blockNumber: 106,
      blockHash: '0x6a',
      blockTime: new Date('2026-03-20T20:06:00Z').getTime(),
    };
    await statusUpdate;

    expect(blockWatch.getApi).toHaveBeenCalledWith({
      blockNumber: 105,
      blockHash: '0x69',
      blockTime: expect.any(Number),
    });
  });

  it('shares a finalized nonce query across same-account transactions in one status scan', async () => {
    const txs = [
      createTransaction({
        id: 5,
        status: TransactionStatus.Submitted,
        txNonce: 7,
        blockHeight: undefined,
        blockHash: undefined,
      }),
      createTransaction({
        id: 6,
        status: TransactionStatus.Submitted,
        txNonce: 8,
        blockHeight: undefined,
        blockHash: undefined,
      }),
    ];
    const { tracker, finalizedAccountQuery } = await createTracker({
      txs,
      finalizedHeight: 105,
      finalizedAccountNonce: 7,
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);

    await trackerApi.updatePendingStatuses({ blockNumber: 105 });
    await trackerApi.updatePendingStatuses({ blockNumber: 105 });

    expect(finalizedAccountQuery).toHaveBeenCalledOnce();
  });

  it('retries a failed finalized nonce query without waiting for a new finalized block', async () => {
    const tx = createTransaction({
      id: 6,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 100,
      txNonce: 7,
      blockHeight: undefined,
      blockHash: undefined,
    });
    const { tracker, table, finalizedAccountQuery } = await createTracker({
      txs: [tx],
      finalizedHeight: 105,
      finalizedAccountError: new Error('WebSocket is not connected'),
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);

    await trackerApi.updatePendingStatuses({ blockNumber: 105 });
    await trackerApi.updatePendingStatuses({ blockNumber: 105 });

    expect(finalizedAccountQuery).toHaveBeenCalledTimes(2);
    expect(table.updateFinalizedHead).not.toHaveBeenCalled();
  });

  it('keeps an overdue transaction pending when the finalized nonce lookup fails', async () => {
    const tx = createTransaction({
      id: 6,
      status: TransactionStatus.Submitted,
      submittedAtBlockHeight: 60,
      txNonce: 7,
      blockHeight: undefined,
      blockHash: undefined,
    });
    const { tracker, table } = await createTracker({
      txs: [tx],
      finalizedHeight: 125,
      finalizedAccountError: new Error('WebSocket is not connected'),
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce(undefined);

    await trackerApi.updatePendingStatuses({ blockNumber: 125 });

    expect(table.markExpiredWaitingForBlock).not.toHaveBeenCalled();
  });

  it('treats a dropped attempt as replaceable', async () => {
    const tx = createTransaction({
      id: 4,
      status: TransactionStatus.Submitted,
      txNonce: 7,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
    });
    const { tracker } = await createTracker({
      txs: [tx],
      finalizedHeight: 100,
      latestHistoryByTxId: new Map([
        [
          tx.id,
          {
            id: 1,
            transactionId: tx.id,
            status: TransactionHistoryStatus.Dropped,
            source: TransactionHistorySource.Watch,
            createdAt: new Date('2026-03-21T10:00:00Z'),
          },
        ],
      ]),
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Replace);
  });

  it('treats a retracted attempt as replaceable once a newer nonce finalized', async () => {
    const originalTx = createTransaction({
      id: 5,
      status: TransactionStatus.InBlock,
      extrinsicType: ExtrinsicType.VaultCosignBitcoinRelease,
      txNonce: 7,
      blockHeight: 100,
      blockHash: '0xaaa',
    });
    const newerTx = createTransaction({
      id: 6,
      status: TransactionStatus.Finalized,
      extrinsicType: ExtrinsicType.VaultCollect,
      txNonce: 8,
      accountAddress: originalTx.accountAddress,
    });
    const { tracker } = await createTracker({
      txs: [newerTx, originalTx],
      finalizedHeight: 101,
      latestHistoryByTxId: new Map([
        [
          originalTx.id,
          {
            id: 2,
            transactionId: originalTx.id,
            status: TransactionHistoryStatus.Retracted,
            source: TransactionHistorySource.Watch,
            createdAt: new Date('2026-03-21T10:05:00Z'),
          },
        ],
      ]),
      headerByHeight: { 100: '0xaaa' },
    });

    const originalTxInfo = tracker.data.txInfos.find(x => x.tx.id === originalTx.id)!;
    await expect(tracker.getTxAttemptState(originalTxInfo, 2)).resolves.toBe(TxAttemptState.Replace);
  });

  it('treats a failed finalized attempt as replaceable', async () => {
    const tx = createTransaction({
      id: 7,
      status: TransactionStatus.Finalized,
      extrinsicType: ExtrinsicType.VaultCollect,
      blockExtrinsicErrorJson: { message: 'PendingCosignsBeforeCollect' },
      isFinalized: true,
    });
    const { tracker } = await createTracker({
      txs: [tx],
      finalizedHeight: 101,
    });

    await expect(tracker.getTxAttemptState(tracker.data.txInfos[0], 2)).resolves.toBe(TxAttemptState.Replace);
  });

  it('rescans from the finalized boundary when an in-block tx is reorged out', async () => {
    const tx = createTransaction({
      submittedAtBlockHeight: 100,
      blockHeight: 100,
      blockHash: '0xold-block',
      finalizedHeadHeight: 120,
    });
    const { tracker, table } = await createTracker({
      txs: [tx],
      finalizedHeight: 121,
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    const findSpy = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce(undefined);

    await trackerApi.updatePendingStatuses({ blockNumber: 125 });

    expect(findSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        extrinsicHash: tx.extrinsicHash,
        searchStartBlockHeight: 120,
        bestBlockHeight: 125,
        maxBlocksToCheck: 5,
      }),
    );
    expect(table.markFinalized).not.toHaveBeenCalled();
    expect(table.updateFinalizedHead).toHaveBeenCalledWith(tx, expect.objectContaining({ blockNumber: 121 }));
  });

  it('does not rescan a tx that is already in a non-finalized block', async () => {
    const tx = createTransaction({
      submittedAtBlockHeight: 120,
      blockHeight: 130,
      blockHash: '0xbest-block',
      finalizedHeadHeight: 121,
    });
    const { tracker, table, blockWatch } = await createTracker({
      txs: [tx],
      finalizedHeight: 125,
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    const findSpy = vi.spyOn(TransactionEvents, 'findByExtrinsicHash');

    await trackerApi.updatePendingStatuses({ blockNumber: 132 });

    expect(findSpy).not.toHaveBeenCalled();
    expect(blockWatch.getFinalizedHash).not.toHaveBeenCalled();
    expect(table.markFinalized).not.toHaveBeenCalled();
    expect(table.updateFinalizedHead).toHaveBeenCalledWith(tx, expect.objectContaining({ blockNumber: 125 }));
  });

  it('rescans a non-finalized block after a retracted watch event', async () => {
    const tx = createTransaction({
      id: 8,
      submittedAtBlockHeight: 120,
      blockHeight: 130,
      blockHash: '0xretracted-block',
      finalizedHeadHeight: 121,
    });
    const { tracker } = await createTracker({
      txs: [tx],
      finalizedHeight: 125,
      latestHistoryByTxId: new Map([
        [
          tx.id,
          {
            id: 3,
            transactionId: tx.id,
            status: TransactionHistoryStatus.Retracted,
            source: TransactionHistorySource.Watch,
            createdAt: new Date('2026-03-21T10:06:00Z'),
          },
        ],
      ]),
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    const findSpy = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValueOnce(undefined);

    await trackerApi.updatePendingStatuses({ blockNumber: 132 });

    expect(findSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        extrinsicHash: tx.extrinsicHash,
        searchStartBlockHeight: 121,
        bestBlockHeight: 132,
        maxBlocksToCheck: 11,
      }),
    );
  });

  it('does not advance finalized head when a pending status scan fails', async () => {
    const tx = createTransaction({
      id: 9,
      blockHeight: 100,
      blockHash: '0xpending-block',
      finalizedHeadHeight: 101,
    });
    const { tracker, table, blockWatch } = await createTracker({
      txs: [tx],
      finalizedHeight: 125,
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    blockWatch.getFinalizedHash.mockRejectedValueOnce(new Error('WebSocket is not connected'));

    await trackerApi.updatePendingStatuses({ blockNumber: 132 });

    expect(table.markFinalized).not.toHaveBeenCalled();
    expect(table.updateFinalizedHead).not.toHaveBeenCalled();
    expect(tx.finalizedHeadHeight).toBe(101);
  });

  it('records finalized watch updates at the canonical block returned for the watched hash', async () => {
    const tx = createTransaction({
      id: 10,
      blockHeight: 130,
      blockHash: '0xold-block',
      finalizedHeadHeight: 129,
    });
    const { tracker, table } = await createTracker({
      txs: [tx],
      finalizedHeight: 130,
    });
    const recordWatchStatus = (
      tracker as unknown as {
        recordWatchStatus: (tx: ITransactionRecord, watchUpdate: any) => Promise<void>;
      }
    ).recordWatchStatus.bind(tracker) as (tx: ITransactionRecord, watchUpdate: any) => Promise<void>;
    const findSpy = vi.spyOn(TransactionEvents, 'findByExtrinsicHashInBlock').mockResolvedValueOnce({
      blockNumber: 131,
      blockHash: '0xwatched-block',
      blockTime: new Date('2026-03-20T20:10:00Z').getTime(),
      extrinsicIndex: 2,
      fee: 5n,
      tip: 2n,
      extrinsicEvents: [],
    });

    await recordWatchStatus(tx, {
      isBroadcast: false,
      isInBlock: false,
      isFinalized: true,
      isRetracted: false,
      isUsurped: false,
      isDropped: false,
      isInvalid: false,
      blockNumber: 130,
      blockHash: '0xwatched-block',
    });

    expect(findSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        extrinsicHash: tx.extrinsicHash,
        block: {
          blockNumber: 130,
          blockHash: '0xwatched-block',
        },
      }),
    );
    expect(table.recordInBlock).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        blockNumber: 131,
        blockHash: '0xwatched-block',
        extrinsicIndex: 2,
        feePlusTip: 5n,
        tip: 2n,
      }),
    );
    expect(table.markFinalized).toHaveBeenCalledWith(tx, expect.objectContaining({ blockNumber: 131 }));
  });

  it('ignores non-block watch updates without touching finalized accessors', async () => {
    const tx = createTransaction({
      id: 11,
      status: TransactionStatus.Submitted,
      blockHeight: undefined,
      blockHash: undefined,
    });
    const { tracker } = await createTracker({
      txs: [tx],
      finalizedHeight: 130,
    });
    const handleWatchedResult = (
      tracker as unknown as {
        handleWatchedResult: (tx: ITransactionRecord, txResult: any, result: any) => Promise<void>;
      }
    ).handleWatchedResult.bind(tracker) as (tx: ITransactionRecord, txResult: any, result: any) => Promise<void>;

    await expect(
      handleWatchedResult(
        tx,
        { isFinalized: true },
        {
          status: {
            isBroadcast: true,
            isInBlock: false,
            isFinalized: false,
            isRetracted: false,
            isUsurped: false,
            isDropped: false,
            isInvalid: false,
            get asFinalized() {
              throw new Error('should not touch asFinalized');
            },
          },
        },
      ),
    ).resolves.toBeUndefined();
  });

  it('reserves local nonces above restored pending submissions for concurrent same-account work', async () => {
    vi.mocked(getMainchainClient).mockResolvedValue({
      tx: vi.fn((tx: unknown) => tx),
      rpc: {
        chain: {
          getHeader: vi.fn(async () => ({ number: numberCodec(125) })),
        },
        system: {
          accountNextIndex: vi.fn(async () => numberCodec(7)),
        },
      },
    } as any);

    const { tracker } = await createTracker({
      txs: [
        createTransaction({
          id: 10,
          status: TransactionStatus.Submitted,
          txNonce: 7,
          accountAddress: '5Alice',
          blockHeight: undefined,
          blockHash: undefined,
        }),
      ],
      finalizedHeight: 125,
    });
    let releaseFirstSign!: () => void;
    const firstSign = new Promise<void>(resolve => {
      releaseFirstSign = resolve;
    });
    const usedNonces: number[] = [];
    const createSignedTx = (nonce: number, hash: string) => ({
      hash: { toHex: () => hash },
      method: { toHuman: () => ({ section: 'balances', method: 'transferKeepAlive' }) },
      nonce: numberCodec(nonce),
      send: vi.fn(async () => undefined),
    });

    const firstTx = {
      signAsync: vi.fn(async (_signer, options) => {
        usedNonces.push(options.nonce);
        await firstSign;
        return createSignedTx(options.nonce, '0xfirst');
      }),
    };
    const secondTx = {
      signAsync: vi.fn(async (_signer, options) => {
        usedNonces.push(options.nonce);
        return createSignedTx(options.nonce, '0xsecond');
      }),
    };

    const firstSubmit = tracker.submitAndWatch({
      tx: firstTx as any,
      txSigner: { address: '5Alice' } as any,
      extrinsicType: ExtrinsicType.Transfer,
      useLatestNonce: true,
    });
    const secondSubmit = tracker.submitAndWatch({
      tx: secondTx as any,
      txSigner: { address: '5Alice' } as any,
      extrinsicType: ExtrinsicType.Transfer,
      useLatestNonce: true,
    });

    await Promise.resolve();
    await Promise.resolve();
    releaseFirstSign();
    await Promise.all([firstSubmit, secondSubmit]);

    expect(usedNonces).toEqual([8, 9]);
  });

  it('uses the provided client and publishes watched collection finalization to reactive consumers', async () => {
    const db = await createTestDb();
    const blockWatch = {
      start: vi.fn(async () => undefined),
      finalizedBlockHeader: { blockNumber: 126, blockTime: new Date('2026-01-01T00:00:00Z').getTime() },
      getHeader: vi.fn(async () => ({ blockNumber: 126 })),
    } as unknown as BlockWatch;
    const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
    tracker.data = reactive(tracker.data) as TransactionTracker['data'];
    vi.spyOn(tracker as any, 'watchForUpdates').mockResolvedValue(undefined);
    vi.mocked(getMainchainClient).mockResolvedValueOnce({ registry: getOfflineRegistry() } as unknown as ArgonClient);
    await tracker.load();
    const client = {
      tx: vi.fn((tx: unknown) => tx),
      rpc: {
        chain: {
          getHeader: vi.fn(async () => ({ number: numberCodec(126) })),
        },
      },
    };
    const registry = getOfflineRegistry();
    const finalizedHash = registry.createType('Hash', `0x${'12'.repeat(32)}`);
    let publishResult!: (result: ISubmittableResult) => void;
    const signedTx = {
      hash: { toHex: () => '0xsubmitted' },
      method: { toHuman: () => ({ section: 'treasuryPositions', method: 'collect' }) },
      nonce: numberCodec(4),
      send: vi.fn(async (callback: (result: ISubmittableResult) => void) => {
        publishResult = callback;
      }),
    };
    const tx = {
      signAsync: vi.fn().mockResolvedValue(signedTx),
    };
    vi.mocked(getMainchainClient).mockClear();

    vi.spyOn(TransactionEvents, 'findByExtrinsicHashInBlock').mockResolvedValue({
      blockNumber: 126,
      blockHash: finalizedHash.toHex(),
      blockTime: new Date('2026-01-01T00:00:00Z').getTime(),
      fee: 1n,
      tip: 0n,
      extrinsicEvents: [],
      extrinsicIndex: 0,
    });

    try {
      const txInfo = await tracker.submitAndWatch({
        client: client as any,
        tx: tx as any,
        txSigner: { address: 'synthetic-collection-account' } as any,
        extrinsicType: ExtrinsicType.EarningsCollect,
      });
      const pendingCollections = computed(() => tracker.data.txInfos.filter(info => !info.tx.isFinalized));
      expect(pendingCollections.value).toHaveLength(1);

      publishResult(
        new SubmittableResult({
          status: registry.createType('ExtrinsicStatus', { Finalized: finalizedHash }),
          txHash: registry.createType('Hash', `0x${'34'.repeat(32)}`),
          txIndex: 0,
          blockNumber: registry.createType('BlockNumber', 126),
        }),
      );

      expect(getMainchainClient).not.toHaveBeenCalled();
      await expect(txInfo.txResult.waitForFinalizedBlock).resolves.toEqual(Uint8Array.from(finalizedHash));
      await vi.waitFor(() => expect(txInfo.tx.isFinalized).toBe(true));
      expect(pendingCollections.value).toHaveLength(0);
      expect(txInfo.txResult.blockNumber).toBe(126);
      expect(txInfo.tx.submittedAtBlockHeight).toBe(126);
      expect(await db.transactionsTable.fetchAll()).toMatchObject([
        { id: txInfo.tx.id, status: TransactionStatus.Finalized, isFinalized: true },
      ]);
    } finally {
      await tracker.shutdown();
      await db.close();
    }
  });

  it('submits and tracks on the preferred client when it changes after transaction construction', async () => {
    const { tracker } = await createTracker({
      txs: [],
      finalizedHeight: 125,
    });
    const archiveBlockHash = Object.assign(Uint8Array.from([1]), { toHex: () => '0x01' });
    const prunedBlockHash = Object.assign(Uint8Array.from([2]), { toHex: () => '0x02' });
    const createFinalizedResult = (blockHash: Uint8Array) => ({
      events: [],
      isFinalized: true,
      txIndex: 0,
      status: {
        isBroadcast: false,
        isInBlock: false,
        isRetracted: false,
        isUsurped: false,
        isDropped: false,
        isInvalid: false,
        isFinalized: true,
        asFinalized: blockHash,
      },
    });
    const createSignedTx = (blockHash: Uint8Array) => ({
      hash: { toHex: () => '0xsubmitted' },
      method: { toHuman: () => ({ section: 'balances', method: 'transferAllowDeath' }) },
      nonce: numberCodec(4),
      send: vi.fn(async (callback: (result: unknown) => void) => {
        callback(createFinalizedResult(blockHash));
      }),
    });
    const archiveTx = {
      signAsync: vi.fn().mockResolvedValue(createSignedTx(archiveBlockHash)),
    };
    const prunedTx = {
      signAsync: vi.fn().mockResolvedValue(createSignedTx(prunedBlockHash)),
    };
    const prunedClient = {
      tx: vi.fn(() => prunedTx),
      rpc: {
        chain: {
          getHeader: vi.fn(async (blockHash?: Uint8Array) => {
            if (blockHash?.[0] === archiveBlockHash[0]) {
              throw new Error('Unable to retrieve header and parent from supplied hash');
            }
            return { number: numberCodec(126) };
          }),
        },
      },
    };
    vi.mocked(getMainchainClient).mockResolvedValue(prunedClient as any);

    const txInfo = await tracker.submitAndWatch({
      tx: archiveTx as any,
      txSigner: { address: '5Alice' } as any,
      extrinsicType: ExtrinsicType.Transfer,
    });

    await expect(txInfo.txResult.waitForFinalizedBlock).resolves.toEqual(Uint8Array.from([2]));
    expect(txInfo.txResult.submissionError).toBeUndefined();
  });

  it('returns a submitted transaction without waiting for pending status reconciliation', async () => {
    const { tracker } = await createTracker({
      txs: [],
      finalizedHeight: 125,
    });
    let finishStatusScan!: () => void;
    const statusScan = new Promise<void>(resolve => {
      finishStatusScan = resolve;
    });
    const trackerApi = tracker as unknown as ITransactionTrackerTestApi;
    vi.mocked(trackerApi.watchForUpdates).mockImplementationOnce(async () => await statusScan);

    const signedTx = {
      hash: { toHex: () => '0xsubmitted' },
      method: { toHuman: () => ({ section: 'bitcoinLocks', method: 'initialize' }) },
      nonce: numberCodec(4),
      send: vi.fn(async () => undefined),
    };
    const submission = tracker.submitAndWatch({
      client: {
        tx: vi.fn((tx: unknown) => tx),
        rpc: {
          chain: {
            getHeader: vi.fn(async () => ({ number: numberCodec(126) })),
          },
        },
      } as any,
      tx: { signAsync: vi.fn().mockResolvedValue(signedTx) } as any,
      txSigner: { address: '5Alice' } as any,
      extrinsicType: ExtrinsicType.BitcoinRequestLock,
    });

    await vi.waitFor(() => expect(signedTx.send).toHaveBeenCalledOnce());
    await expect(submission).resolves.toMatchObject({
      tx: { status: TransactionStatus.Submitted },
    });
    finishStatusScan();
  });
});

async function createTracker(args: {
  txs: ITransactionRecord[];
  finalizedHeight: number;
  finalizedAccountNonce?: number;
  finalizedAccountError?: Error;
  latestHistoryByTxId?: Map<number, any>;
  headerByHeight?: Record<number, string>;
}) {
  let insertedId = Math.max(0, ...args.txs.map(tx => tx.id));
  const finalizedAccountQuery = vi.fn(async () => {
    if (args.finalizedAccountError) throw args.finalizedAccountError;
    return { nonce: args.finalizedAccountNonce ?? 0 };
  });
  const table = {
    fetchAll: vi.fn().mockResolvedValue(args.txs),
    insert: vi.fn(async (record: Partial<ITransactionRecord>) =>
      createTransaction({
        ...record,
        id: ++insertedId,
        status: TransactionStatus.Submitted,
        blockHeight: undefined,
        blockHash: undefined,
        blockTime: undefined,
        isFinalized: false,
      }),
    ),
    markFinalized: vi.fn(async (record: ITransactionRecord) => record),
    recordInBlock: vi.fn(async (record: ITransactionRecord) => record),
    recordSubmissionError: vi.fn(async (record: ITransactionRecord) => record),
    markExpiredWaitingForBlock: vi.fn(async (record: ITransactionRecord) => record),
    updateFinalizedHead: vi.fn(
      async (record: ITransactionRecord, finalizedDetails: { blockNumber: number; blockTime: Date }) => {
        record.finalizedHeadHeight = finalizedDetails.blockNumber;
        record.finalizedHeadTime = finalizedDetails.blockTime;
        return record;
      },
    ),
  };
  const historyTable = {
    fetchLatestForTransactions: vi.fn().mockResolvedValue(args.latestHistoryByTxId ?? new Map()),
    record: vi.fn(async (entry: Record<string, unknown>) => ({
      id: 1,
      createdAt: new Date('2026-03-20T20:05:00Z'),
      ...entry,
    })),
  };
  const blockWatch = {
    start: vi.fn().mockResolvedValue(undefined),
    bestBlockHeader: { blockNumber: args.finalizedHeight },
    finalizedBlockHeader: {
      blockNumber: args.finalizedHeight,
      blockTime: new Date('2026-03-20T20:05:00Z').getTime(),
      blockHash: `0x${args.finalizedHeight.toString(16)}`,
    },
    getFinalizedHash: vi.fn(async (blockHeight: number) => args.headerByHeight?.[blockHeight] ?? '0xfinalized-block'),
    getApi: vi.fn(async () => ({
      query: {
        system: {
          account: finalizedAccountQuery,
        },
      },
    })),
    getHeader: vi.fn(async (blockHeight: number) => {
      return {
        blockNumber: blockHeight,
        blockHash: args.headerByHeight?.[blockHeight] ?? `0x${blockHeight.toString(16)}`,
      };
    }),
    events: { on: vi.fn() },
  };
  const tracker = new TransactionTracker(
    Promise.resolve({
      transactionsTable: table,
      transactionStatusHistoryTable: historyTable,
    } as any),
    blockWatch as any,
  );
  vi.spyOn(tracker as any, 'watchForUpdates').mockResolvedValue(undefined);
  await tracker.load();

  return { tracker, table, historyTable, blockWatch, finalizedAccountQuery };
}

function createLoadTracker(args: {
  txsByLoad: Array<ITransactionRecord[] | Promise<ITransactionRecord[]>>;
  blockWatch?: Record<string, any>;
}) {
  const txLoads = [...args.txsByLoad];
  const table = {
    fetchAll: vi.fn().mockImplementation(async () => await txLoads.shift()),
  };
  const historyTable = {
    fetchLatestForTransactions: vi.fn().mockResolvedValue(new Map()),
  };
  const blockWatch = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
    isLoaded: { isRejected: false },
    bestBlockHeader: { blockNumber: 100 },
    finalizedBlockHeader: {
      blockNumber: 100,
      blockTime: new Date('2026-03-20T20:05:00Z').getTime(),
      blockHash: '0x64',
    },
    getFinalizedHash: vi.fn(async () => '0xfinalized-block'),
    events: { on: vi.fn() },
    ...args.blockWatch,
  };
  const tracker = new TransactionTracker(
    Promise.resolve({
      transactionsTable: table,
      transactionStatusHistoryTable: historyTable,
    } as any),
    blockWatch as any,
  );

  return { tracker, table, blockWatch };
}

function createTransaction(overrides: Partial<ITransactionRecord> = {}): ITransactionRecord {
  const now = new Date('2026-03-20T20:00:00Z');
  return {
    id: overrides.id ?? 1,
    status: overrides.status ?? TransactionStatus.InBlock,
    followOnTxId: overrides.followOnTxId,
    extrinsicHash: overrides.extrinsicHash ?? '0x123',
    extrinsicMethodJson: overrides.extrinsicMethodJson ?? {},
    extrinsicType: overrides.extrinsicType ?? ExtrinsicType.VaultCosignBitcoinRelease,
    metadataJson: overrides.metadataJson ?? {},
    accountAddress: overrides.accountAddress ?? '5Alice',
    submittedAtTime: overrides.submittedAtTime ?? now,
    submittedAtBlockHeight: overrides.submittedAtBlockHeight ?? 100,
    submissionErrorJson: overrides.submissionErrorJson,
    txNonce: overrides.txNonce,
    txTip: overrides.txTip,
    txFeePlusTip: overrides.txFeePlusTip,
    blockHeight: 'blockHeight' in overrides ? overrides.blockHeight : 100,
    blockHash: 'blockHash' in overrides ? overrides.blockHash : '0xold-block',
    blockTime: overrides.blockTime ?? now,
    blockExtrinsicIndex: overrides.blockExtrinsicIndex,
    blockExtrinsicEventsJson: overrides.blockExtrinsicEventsJson ?? [],
    blockExtrinsicErrorJson: overrides.blockExtrinsicErrorJson,
    finalizedHeadHeight: overrides.finalizedHeadHeight,
    finalizedHeadTime: overrides.finalizedHeadTime ?? now,
    isFinalized: overrides.isFinalized ?? false,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}
