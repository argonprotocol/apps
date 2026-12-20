import { createPinia, setActivePinia } from 'pinia';
import { reactive } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import {
  MoveToken,
  TxResult,
  Currency,
  type MainchainClients,
  type BlockWatch,
  type ArgonClient,
} from '@argonprotocol/apps-core';
import { getOfflineRegistry, ExtrinsicError } from '@argonprotocol/mainchain';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import { ExtrinsicType, TransactionStatus, type ITransactionRecord } from '../interfaces/ITransactionRecord.ts';
import { createCrosschainTransferProgress, OUTBOUND_TRANSFER_STEP_TITLES } from '../lib/CrosschainTransferProgress.ts';
import {
  EthereumOutboundTransferTracker,
  type IEthereumOutboundActiveTransfer,
} from '../lib/EthereumOutboundTransferTracker.ts';
import { AccountSecurityBatch } from '../lib/AccountSecurity.ts';
import { CrosschainOutboundTransferStatus } from '../lib/db/CrosschainOutboundTransfersTable.ts';
import { usePendingTransactions, type PendingTransfer } from '../stores/pendingTransactions.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { getEthereumMoveTracker } from '../stores/moveFromEthereum.ts';
import { getEthereumOutboundTransferTracker } from '../stores/moveToEthereum.ts';
import { getBitcoinLocks, getBitcoinTransactionOperations } from '../stores/bitcoin.ts';
import { useWallets } from '../stores/wallets.ts';
import { getConfig } from '../stores/config.ts';
import { getMiningFrames, getMainchainClient } from '../stores/mainchain.ts';
import { getMyVault, getVaults } from '../stores/vaults.ts';
import { BitcoinReleaseKind, BitcoinReleaseStatus } from '../interfaces/IBitcoinReleaseRecord.ts';
import { createCurrentLock, createLock, createStore } from './helpers/bitcoin.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { useWalletActivity } from '../stores/walletActivity.ts';
import { setDbPromise } from '../stores/helpers/dbPromise.ts';
import type { IObservedTransactionRecord } from '../lib/db/ObservedTransactionsTable.ts';
import { WalletForBitcoin } from '../lib/WalletForBitcoin.ts';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import {
  BitcoinUtxoSpendStatus,
  BitcoinUtxoStatus,
  type IBitcoinUtxoRecord,
} from '../interfaces/IBitcoinUtxoRecord.ts';
import {
  decodeWalletActivity,
  decodeTransaction,
  getTransactionReceiptChanges,
  readTransactionNetworkDetails,
} from '../lib/TransactionDetails.ts';

vi.mock('../stores/transactions.ts', () => ({ getTransactionTracker: vi.fn() }));
vi.mock('../stores/moveFromEthereum.ts', () => ({ getEthereumMoveTracker: vi.fn() }));
vi.mock('../stores/moveToEthereum.ts', () => ({ getEthereumOutboundTransferTracker: vi.fn() }));
vi.mock('../stores/bitcoin.ts', () => ({ getBitcoinLocks: vi.fn(), getBitcoinTransactionOperations: vi.fn() }));
vi.mock('../stores/wallets.ts', () => ({
  useWallets: vi.fn(),
  getWalletHistoryRecovery: () => ({
    data: { state: 'ready', completedCount: 0, totalCount: 0, throughBlock: 0, targetBlock: 0, error: '' },
    retry: async () => undefined,
  }),
}));
vi.mock('../stores/config.ts', () => ({ getConfig: vi.fn() }));
vi.mock('../stores/mainchain.ts', () => ({ getMiningFrames: vi.fn(), getMainchainClient: vi.fn() }));
vi.mock('../stores/vaults.ts', () => ({ getMyVault: vi.fn(), getVaults: vi.fn() }));

describe('PendingTransactions', () => {
  it.each([false, true])(
    'keeps one mining action through finalization and reload (child failure: %s)',
    async childFails => {
      setActivePinia(createPinia());
      const db = await createTestDb();
      setDbPromise(Promise.resolve(db));
      const keys = createMockWalletKeys('//Alice', { canSign: false });
      const block = { blockNumber: 100, blockHash: '0x64', blockTime: 100_000 };
      const blockWatch = {
        start: async () => undefined,
        bestBlockHeader: block,
        finalizedBlockHeader: block,
      } as unknown as BlockWatch;
      const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
      tracker.data = reactive(tracker.data) as TransactionTracker['data'];
      tracker.data.readiness = 'ready';
      const locks = createStore({ db, transactionTracker: tracker, walletKeys: keys });
      vi.mocked(getBitcoinLocks).mockReturnValue(locks);
      vi.mocked(getTransactionTracker).mockReturnValue(tracker);
      vi.mocked(getEthereumMoveTracker, { partial: true }).mockReturnValue({
        data: reactive({
          readiness: 'ready' as const,
          loadError: '',
          transfersById: {},
          recordsById: {},
          latestTransferIdByToken: {},
        }),
      });
      vi.mocked(getEthereumOutboundTransferTracker, { partial: true }).mockReturnValue({
        data: reactive({
          readiness: 'ready' as const,
          loadError: '',
          transfersById: {},
          recordsById: {},
          latestTransferIdByToken: {},
        }),
      });
      const owner = new WalletsForArgon({
        walletKeys: keys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency: new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients),
      });
      vi.mocked(useWallets, { partial: true }).mockReturnValue({
        argonWallets: owner,
        on: owner.events.on.bind(owner.events),
        bitcoinWallet: new WalletForBitcoin(
          () => locks,
          () => keys.defaultArgonAddress,
          {} as never,
        ),
      });
      vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({});
      vi.mocked(getConfig, { partial: true }).mockReturnValue({});
      vi.mocked(getMiningFrames, { partial: true }).mockReturnValue({});
      vi.mocked(getMyVault, { partial: true }).mockReturnValue({});
      vi.mocked(getVaults, { partial: true }).mockReturnValue({ operatorNamesByVaultId: {} });
      vi.mocked(getMainchainClient).mockResolvedValue({ registry: getOfflineRegistry() } as unknown as ArgonClient);
      let history = useWalletActivity();
      let pending = usePendingTransactions();
      try {
        const records = [];
        let key: string | number = '';
        for (const [index, phase] of ['register', 'link', 'fund'].entries()) {
          const tx = await db.transactionsTable.insert({
            extrinsicHash: `0x0${index + 1}`,
            extrinsicMethodJson: {},
            metadataJson: { phase },
            extrinsicType:
              phase === 'link' ? ExtrinsicType.AccountSecurityLinkFeeWallets : ExtrinsicType.MiningBidProxySetup,
            accountAddress: keys.miningBotAddress,
            submittedAtBlockHeight: 99,
            submittedAtTime: new Date(99_000),
          });
          records.push(tx);
          tracker.data.txInfos.push(
            new TransactionInfo({
              tx,
              txResult: new TxResult({
                signedHash: tx.extrinsicHash,
                method: tx.extrinsicMethodJson,
                nonce: 0,
                accountAddress: tx.accountAddress,
                submittedAtBlockNumber: 99,
                submittedTime: tx.submittedAtTime,
              }),
            }),
          );
          if (index === 0) {
            await history.refresh();
            expect(history.entries).toHaveLength(1);
            key = history.entries[0].id;
          } else {
            const parent = tracker.data.txInfos[index - 1];
            tracker.createIntentForFollowOnTx(parent).resolve(tracker.data.txInfos[index]);
            await parent.followOnTxInfo;
          }
        }
        await history.refresh();
        expect(pending.pendingCount).toBe(1);
        expect(history.entries).toHaveLength(1);
        expect(history.entries[0]).toMatchObject({
          id: key,
          transactions: records.map(record => ({ id: record.id })),
        });
        expect(decodeWalletActivity(history.entries[0]).title).toBe('Set up mining');
        const root = tracker.data.txInfos[0];
        const child = tracker.data.txInfos.at(-1)!;
        if (childFails) {
          const processing = root.createPostProcessor();
          void child.waitForPostProcessing.then(processing.resolve, processing.reject);
        }
        for (const [index, info] of tracker.data.txInfos.entries()) {
          let error: IObservedTransactionRecord['blockExtrinsicErrorJson'];
          if (childFails && index === 2)
            error = { message: 'Token.FundsUnavailable', errorCode: 'Token.FundsUnavailable' };
          const events: IObservedTransactionRecord['blockExtrinsicEventsJson'] = [];
          if (error)
            events.push({
              eventIndex: 0,
              event: {
                section: 'system',
                method: 'ExtrinsicFailed',
                data: {
                  dispatchError: { type: 'Token', value: { type: 'FundsUnavailable' } },
                  dispatchInfo: {
                    weight: { refTime: 0n, proofSize: 0n },
                    class: { type: 'Normal' },
                    paysFee: { type: 'Yes' },
                  },
                },
              },
            });
          await tracker.reconcileFinalizedTransaction(
            {
              extrinsicHash: info.tx.extrinsicHash,
              extrinsicHex: '0x00',
              extrinsicMethodJson: info.tx.extrinsicMethodJson,
              runtimeVersionJson: {},
              blockHeight: block.blockNumber,
              blockHash: block.blockHash,
              blockTime: new Date(block.blockTime),
              blockExtrinsicIndex: index,
              txFeePlusTip: 1n,
              txTip: 0n,
              blockExtrinsicEventsJson: events,
              blockExtrinsicErrorJson: error,
            },
            { registry: getOfflineRegistry() } as unknown as ArgonClient,
          );
        }
        if (childFails) {
          await expect(root.waitForPostProcessing).rejects.toThrow();
          expect(root.hasFailedPostProcessing).toBe(true);
          expect(pending.failedCount).toBe(1);
          await pending.dismiss(pending.items[0]);
          expect(
            (await db.transactionsTable.fetchAll())
              .filter(record => record.isFailureAcknowledged)
              .map(record => record.id)
              .sort(),
          ).toEqual([root.tx.id, child.tx.id]);
          expect(
            (await db.transactionsTable.fetchAll()).find(record => record.id === child.tx.id)?.blockExtrinsicErrorJson
              ?.errorCode,
          ).toBe('Token.FundsUnavailable');
        }
        await history.refresh();
        expect(pending.items).toEqual([]);
        expect(history.entries).toHaveLength(1);
        expect(history.entries[0].id).toBe(key);
        expect(decodeWalletActivity(history.entries[0]).status).toBe(childFails ? 'Failed' : 'Finalized');
        expect(tracker.data.txInfos.map(info => decodeTransaction(info.tx).title)).toEqual([
          'Mining fee wallet registered',
          'Fee wallets linked',
          childFails ? 'Fund mining fees' : 'Mining fees funded',
        ]);
        history.$dispose();
        pending.$dispose();
        const restarted = new TransactionTracker(Promise.resolve(db), blockWatch);
        restarted.data = reactive(restarted.data) as TransactionTracker['data'];
        await restarted.load();
        vi.mocked(getTransactionTracker).mockReturnValue(restarted);
        setActivePinia(createPinia());
        history = useWalletActivity();
        pending = usePendingTransactions();
        await history.refresh();
        expect(history.entries).toHaveLength(1);
        expect(history.entries[0]).toMatchObject({
          id: key,
          transactions: records.map(record => ({ id: record.id })),
        });
        expect(pending.items).toEqual([]);
        await restarted.shutdown();
      } finally {
        history.$dispose();
        pending.$dispose();
        setDbPromise(undefined);
        await tracker.shutdown();
        await db.close();
      }
    },
  );

  it('retains both equal Bitcoin outputs in history when funding leaves pending', async () => {
    setActivePinia(createPinia());
    const db = await createTestDb();
    setDbPromise(Promise.resolve(db));
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const tracker = new TransactionTracker(Promise.resolve(db), {} as BlockWatch);
    tracker.data.readiness = 'ready';
    const locks = createStore({ db, transactionTracker: tracker, walletKeys: keys });
    locks.data = reactive(locks.data);
    locks.utxoTracking.data = reactive(locks.utxoTracking.data);
    const pendingLock = await db.bitcoinLocksTable.insertPending(
      createLock({
        uuid: 'synthetic-funding',
        utxoId: 7,
        status: BitcoinLockStatus.LockPendingFunding,
        createdAt: '2026-12-01T12:00:00Z',
      }),
    );
    const current = createCurrentLock({ lockId: 7, fundedSatoshis: 0n, fundingUtxos: [] });
    const lock = await db.bitcoinLocksTable.finalizePending({ uuid: pendingLock.uuid, lock: current });
    locks.data.locksByLockId[7] = lock;
    const bitcoinWallet = new WalletForBitcoin(
      () => locks,
      () => keys.defaultArgonAddress,
      {} as never,
    );
    const firstSeenAt = new Date('2026-12-01T12:01:00Z');
    const deposits: IBitcoinUtxoRecord[] = [];
    for (const vout of [0, 1]) {
      const deposit = await db.bitcoinUtxosTable.insert({
        lockId: 7,
        txid: 'ab'.repeat(32),
        vout,
        satoshis: 125_000n,
        network: 'testnet',
        status: BitcoinUtxoStatus.SeenOnMempool,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        firstSeenAt,
        firstSeenBitcoinHeight: 0,
      });
      deposits.push(locks.utxoTracking.publishUtxo(deposit));
    }
    vi.mocked(getBitcoinLocks).mockReturnValue(locks);
    vi.mocked(getTransactionTracker).mockReturnValue(tracker);
    vi.mocked(getEthereumMoveTracker, { partial: true }).mockReturnValue({
      data: reactive({
        readiness: 'ready' as const,
        loadError: '',
        transfersById: {},
        recordsById: {},
        latestTransferIdByToken: {},
      }),
    });
    vi.mocked(getEthereumOutboundTransferTracker, { partial: true }).mockReturnValue({
      data: reactive({
        readiness: 'ready' as const,
        loadError: '',
        transfersById: {},
        recordsById: {},
        latestTransferIdByToken: {},
      }),
    });
    vi.mocked(useWallets, { partial: true }).mockReturnValue({
      on: () => () => undefined,
      bitcoinWallet,
      argonWallets: {
        blockWatch: {} as BlockWatch,
        readReceiptHistory: async () => [],
        readCollectionHistory: async () => [],
      } as unknown as ReturnType<typeof useWallets>['argonWallets'],
      ethereumWallets: { findByAddress: () => undefined } as unknown as ReturnType<
        typeof useWallets
      >['ethereumWallets'],
    });
    vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({});
    vi.mocked(getConfig, { partial: true }).mockReturnValue({});
    vi.mocked(getMiningFrames, { partial: true }).mockReturnValue({});
    vi.mocked(getMyVault, { partial: true }).mockReturnValue({});
    vi.mocked(getVaults, { partial: true }).mockReturnValue({ operatorNamesByVaultId: {} });
    const history = useWalletActivity();
    const pending = usePendingTransactions();
    try {
      await history.refresh();
      expect(pending.pendingCount).toBe(2);
      expect(history.entries).toHaveLength(2);

      await locks.utxoTracking.syncFundingUtxos(
        lock,
        createCurrentLock({
          ...current,
          fundedSatoshis: 125_000n,
          fundingUtxos: [{ utxoRef: { txid: deposits[0].txid, vout: 0 }, satoshis: 125_000n }],
        }),
      );
      expect(pending.pendingCount).toBe(1);
      expect(history.entries).toHaveLength(2);
      const accepted = history.entries.find(entry => 'txid' in entry && entry.id === deposits[0].id)!;
      expect(accepted).toMatchObject({ id: deposits[0].id, firstSeenAt, satoshis: 125_000n });
      expect(decodeWalletActivity(accepted)).toMatchObject({
        title: 'Bitcoin sent to wallet',
        status: 'Finalized',
        amounts: { BTC: 125_000n },
      });
      expect(decodeWalletActivity(accepted).trackUrl).toContain(`/tx/${deposits[0].txid}`);

      await locks.utxoTracking.syncFundingUtxos(
        lock,
        createCurrentLock({
          ...current,
          fundedSatoshis: 250_000n,
          fundingUtxos: deposits.map(deposit => ({
            utxoRef: { txid: deposit.txid, vout: deposit.vout },
            satoshis: deposit.satoshis,
          })),
        }),
      );
      expect(pending.items).toEqual([]);
      expect(history.entries.map(entry => entry.id).sort()).toEqual(deposits.map(deposit => deposit.id).sort());
      locks.utxoTracking.publishUtxo({ ...deposits[0], id: 999, vout: 2, createdByReleaseId: 'synthetic-change' });
      expect(history.entries).toHaveLength(2);
    } finally {
      history.$dispose();
      pending.$dispose();
      setDbPromise(undefined);
      await db.close();
    }
  });

  it('counts an Ethereum workflow once, preserves unrelated work during an owner error, and removes completed work live', async () => {
    setActivePinia(createPinia());
    const createdAt = new Date('2026-12-01T12:00:00Z');
    const txResult = new TxResult({
      signedHash: '0x01',
      method: {},
      submittedTime: createdAt,
      submittedAtBlockNumber: 1,
      accountAddress: 'synthetic',
      nonce: 0,
    });
    const transferTx = new TransactionInfo({
      tx: {
        id: 1,
        extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
        metadataJson: { localTransferId: 'synthetic-outbound' },
        createdAt,
        updatedAt: createdAt,
        submittedAtTime: createdAt,
        status: TransactionStatus.Submitted,
      } as ITransactionRecord,
      txResult,
    });
    const bondTx = new TransactionInfo({
      tx: { ...transferTx.tx, id: 2, extrinsicType: ExtrinsicType.TreasuryBuyBonds, metadataJson: {} },
      txResult,
    });
    const failedResult = new TxResult(txResult.extrinsic);
    failedResult.submissionError = new Error('Synthetic Bitcoin channel creation failed');
    const failedCreation = new TransactionInfo({
      tx: {
        ...transferTx.tx,
        id: 3,
        extrinsicType: ExtrinsicType.BitcoinRequestLock,
        status: TransactionStatus.Error,
        metadataJson: { bitcoin: { uuid: 'synthetic-failed-channel' } },
      },
      txResult: failedResult,
    });
    const acknowledgedCreation = new TransactionInfo({
      tx: { ...failedCreation.tx, id: 4, metadataJson: { bitcoin: { uuid: 'synthetic-acknowledged-channel' } } },
      txResult: failedResult,
    });
    const transactions = reactive({
      readiness: 'ready' as const,
      txInfos: [transferTx, bondTx, failedCreation, acknowledgedCreation],
      txInfosByType: {},
    });
    vi.mocked(getTransactionTracker, { partial: true }).mockReturnValue({
      data: transactions as ReturnType<typeof getTransactionTracker>['data'],
    });
    const outbound: IEthereumOutboundActiveTransfer = {
      id: 'synthetic-outbound',
      moveToken: MoveToken.ARGN,
      startedAt: createdAt.getTime(),
      destinationAddress: '0x1111111111111111111111111111111111111111',
      transferState: {
        isSubmitting: true,
        hasPersistedTransfer: false,
        needsAttention: false,
        isFailureAcknowledged: false,
        isComplete: false,
        amount: 10_000_000n,
        progress: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
        error: '',
      },
    };
    const outboundData = reactive({
      readiness: 'ready' as const,
      loadError: '',
      recordsById: {},
      transfersById: { [outbound.id]: outbound },
      latestTransferIdByToken: {},
    });
    const inboundData = reactive({
      readiness: 'ready' as 'ready' | 'error',
      loadError: '',
      transfersById: {},
      recordsById: {},
      latestTransferIdByToken: {},
    });
    vi.mocked(getEthereumOutboundTransferTracker, { partial: true }).mockReturnValue({ data: outboundData });
    vi.mocked(getEthereumMoveTracker, { partial: true }).mockReturnValue({ data: inboundData });
    vi.mocked(useWallets, { partial: true }).mockReturnValue({
      bitcoinWallet: {
        getPendingInboundUtxos: () => [],
        getPendingChannelReleases: () => [],
      } as unknown as ReturnType<typeof useWallets>['bitcoinWallet'],
      ethereumWallets: { findByAddress: () => undefined } as unknown as ReturnType<
        typeof useWallets
      >['ethereumWallets'],
    });
    vi.mocked(getBitcoinLocks, { partial: true }).mockReturnValue({
      data: { readiness: 'ready' } as ReturnType<typeof getBitcoinLocks>['data'],
      getAllLocks: () => [
        { uuid: 'synthetic-failed-channel', status: BitcoinLockStatus.LockFailed } as IBitcoinLockRecord,
        {
          uuid: 'synthetic-acknowledged-channel',
          status: BitcoinLockStatus.LockFailedAcknowledged,
        } as IBitcoinLockRecord,
      ],
      getActiveLocks: () => [],
      releases: {
        data: { releasesById: {} },
        getUnacknowledgedFailedLockReleases: () => [],
        getActiveDepositReleases: () => [],
      } as unknown as ReturnType<typeof getBitcoinLocks>['releases'],
    });
    vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({});
    vi.mocked(getConfig, { partial: true }).mockReturnValue({});
    vi.mocked(getMiningFrames, { partial: true }).mockReturnValue({});
    vi.mocked(getMyVault, { partial: true }).mockReturnValue({});
    vi.mocked(getVaults, { partial: true }).mockReturnValue({ operatorNamesByVaultId: {} });

    const pending = usePendingTransactions();
    try {
      expect(pending.pendingCount).toBe(2);
      expect(pending.failedCount).toBe(1);
      expect(pending.items.filter(item => 'txInfo' in item).map(item => item.id)).toEqual(['argon:2', 'argon:3']);
      inboundData.readiness = 'error';
      inboundData.loadError = 'Synthetic upstream unavailable';
      expect(pending.pendingCount).toBe(2);
      expect(pending.error).toBeTruthy();
      expect(pending.isLoading).toBe(false);

      outboundData.transfersById[outbound.id].transferState.isComplete = true;
      expect(pending.items.map(item => item.id)).toEqual(['argon:2', 'argon:3']);
      transactions.txInfos[1].tx.isFinalized = true;
      expect(pending.items.map(item => item.id)).toEqual(['argon:3']);
      inboundData.readiness = 'ready';
      inboundData.loadError = '';
      expect(pending.error).toBe('');
    } finally {
      pending.$dispose();
    }
  });

  it('acknowledges a failed Bitcoin send through its owner from history and status while preserving attempts', async () => {
    setActivePinia(createPinia());
    const db = await createTestDb();
    setDbPromise(Promise.resolve(db));
    const tracker = new TransactionTracker(Promise.resolve(db), {} as BlockWatch);
    tracker.data.readiness = 'ready';
    const locks = createStore({
      db,
      transactionTracker: tracker,
      walletKeys: createMockWalletKeys('//Alice', { canSign: false }),
    });
    locks.releases.data = reactive(locks.releases.data);
    for (const lockId of [7, 8]) {
      locks.data.locksByLockId[lockId] = createLock({
        uuid: `synthetic-lock-${lockId}`,
        utxoId: lockId,
        status: BitcoinLockStatus.LockFunded,
        createdAt: '2026-12-01T12:00:00Z',
      });
    }
    const release = await db.bitcoinReleasesTable.insert({
      id: 'synthetic-release',
      kind: BitcoinReleaseKind.Lock,
      lockId: 7,
      sendId: 'synthetic-send',
      releaseNumber: 1,
      status: BitcoinReleaseStatus.Failed,
      statusError: 'Synthetic request failed',
      inputUtxoIds: [],
      toScriptPubkey: '0014' + '11'.repeat(20),
      bitcoinNetworkFee: 1n,
      destinationSatoshis: 100n,
      changeSatoshis: 0n,
      vaultSignatures: [],
    });
    locks.releases.data.releasesById[release.id] = release;
    const secondRelease = await db.bitcoinReleasesTable.insert({
      ...release,
      id: 'synthetic-second-release',
      lockId: 8,
    });
    locks.releases.data.releasesById[secondRelease.id] = secondRelease;
    const record = await db.transactionsTable.insert({
      extrinsicHash: '0xrequest',
      extrinsicMethodJson: {},
      extrinsicType: ExtrinsicType.BitcoinRequestRelease,
      accountAddress: 'synthetic',
      metadataJson: { releaseId: release.id },
      submittedAtTime: new Date('2026-12-01T12:00:00Z'),
      submittedAtBlockHeight: 1,
    });
    await db.transactionsTable.recordSubmissionError(record, new Error('Synthetic request failed'));
    vi.mocked(getBitcoinLocks).mockReturnValue(locks);
    vi.mocked(getTransactionTracker).mockReturnValue(tracker);
    vi.mocked(getEthereumMoveTracker, { partial: true }).mockReturnValue({
      data: reactive({
        readiness: 'ready' as const,
        loadError: '',
        transfersById: {},
        recordsById: {},
        latestTransferIdByToken: {},
      }),
    });
    vi.mocked(getEthereumOutboundTransferTracker, { partial: true }).mockReturnValue({
      data: reactive({
        readiness: 'ready' as const,
        loadError: '',
        recordsById: {},
        transfersById: {},
        latestTransferIdByToken: {},
      }),
    });
    vi.mocked(useWallets, { partial: true }).mockReturnValue({
      on: () => () => undefined,
      argonWallets: {
        blockWatch: {} as BlockWatch,
        readReceiptHistory: async () => [],
        readCollectionHistory: async () => [],
      } as unknown as ReturnType<typeof useWallets>['argonWallets'],
      bitcoinWallet: new WalletForBitcoin(
        () => locks,
        () => 'synthetic',
        {} as never,
      ),
      ethereumWallets: { findByAddress: () => undefined } as unknown as ReturnType<
        typeof useWallets
      >['ethereumWallets'],
    });
    vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({
      bitcoinLockRelease: { getPendingReleaseTxInfo: () => undefined } as unknown as ReturnType<
        typeof getBitcoinTransactionOperations
      >['bitcoinLockRelease'],
    });
    vi.mocked(getConfig, { partial: true }).mockReturnValue({});
    vi.mocked(getMiningFrames, { partial: true }).mockReturnValue({});
    vi.mocked(getMyVault, { partial: true }).mockReturnValue({});
    vi.mocked(getVaults, { partial: true }).mockReturnValue({ operatorNamesByVaultId: {} });
    const history = useWalletActivity();
    const pending = usePendingTransactions();
    try {
      await history.refresh();
      expect(history.entries).toHaveLength(1);
      expect(history.entries[0]).toMatchObject({
        id: 'bitcoin:send:synthetic-send',
        bitcoinReleases: [release, secondRelease],
      });
      expect(decodeWalletActivity(history.entries[0]).amounts).toEqual({ BTC: 200n });
      const pendingSend = pending.items.find(
        (item): item is PendingTransfer => 'moveToken' in item && !!item.bitcoinRelease,
      )!;
      const pendingDetails = decodeWalletActivity(pendingSend);
      expect(pendingDetails.amounts).toEqual({ BTC: 200n });
      const networkDetails = await readTransactionNetworkDetails(pendingSend, { db, blockWatch: {} as BlockWatch });
      expect(networkDetails.bitcoinFee).toBeUndefined();
      expect(networkDetails.estimatedBitcoinFee).toBe(2n);
      expect(getTransactionReceiptChanges(pendingSend, pendingDetails, networkDetails)).toMatchObject([
        { token: MoveToken.BTC, amount: 200n },
        { token: MoveToken.BTC, separateFee: 2n, source: 'quoted' },
      ]);
      const activity = history.items.find(item => item.transaction?.id === record.id)!;
      expect(history.needsAcknowledgement(activity)).toBe(true);
      await history.acknowledge(activity);
      expect((await db.bitcoinReleasesTable.getById(release.id))?.status).toBe(BitcoinReleaseStatus.FailedAcknowledged);
      expect(locks.releases.getUnacknowledgedFailedLockReleases()).toEqual([]);
      expect((await db.bitcoinReleasesTable.getById(secondRelease.id))?.status).toBe(
        BitcoinReleaseStatus.FailedAcknowledged,
      );
      expect(history.entries).toHaveLength(1);
      expect(decodeWalletActivity(history.entries[0]).amounts).toEqual({ BTC: 200n });
      expect(history.needsAcknowledgement(activity)).toBe(false);
      expect((await db.transactionsTable.fetchAll()).find(tx => tx.id === record.id)?.status).toBe(
        TransactionStatus.Error,
      );
      expect(history.items.some(item => item.transaction?.id === record.id)).toBe(true);
      await pending.acknowledgeTransaction(record);
      expect(await db.bitcoinReleasesTable.fetchAll()).toHaveLength(2);
    } finally {
      history.$dispose();
      pending.$dispose();
      setDbPromise(undefined);
      await db.close();
    }
  });

  it('keeps dismissed Ethereum request failures out of attention after active removal and restart', async () => {
    setActivePinia(createPinia());
    const db = await createTestDb();
    setDbPromise(Promise.resolve(db));
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const blockWatch = {
      start: async () => undefined,
      events: { on: () => () => undefined },
      finalizedBlockHeader: { blockNumber: 20, blockHash: `0x${'20'.repeat(32)}`, blockTime: Date.now() },
      bestBlockHeader: { blockNumber: 20, blockHash: `0x${'20'.repeat(32)}`, blockTime: Date.now() },
    } as unknown as BlockWatch;
    vi.mocked(getMainchainClient).mockResolvedValue({ registry: getOfflineRegistry() } as unknown as ArgonClient);
    const record = await db.transactionsTable.insert({
      extrinsicHash: `0x${'11'.repeat(32)}`,
      extrinsicMethodJson: {},
      extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
      accountAddress: keys.defaultArgonAddress,
      metadataJson: {
        localTransferId: 'synthetic-failed-outbound',
        moveToken: MoveToken.ARGN,
        amount: 100n,
        destinationAddress: keys.coreEthereumAddress,
        sourceWalletType: 'argon',
      },
      submittedAtTime: new Date('2026-12-01T12:00:00Z'),
      submittedAtBlockHeight: 1,
    });
    await db.transactionsTable.recordInBlock(record, {
      blockNumber: 10,
      blockHash: `0x${'10'.repeat(32)}`,
      blockTime: new Date('2026-12-01T12:01:00Z'),
      tip: 0n,
      feePlusTip: 1n,
      extrinsicError: new ExtrinsicError('InsufficientBalance', undefined, 0),
      extrinsicIndex: 0,
      transactionEvents: [],
    });
    await db.transactionsTable.markFinalized(record);
    await db.crosschainOutboundTransfersTable.upsert({
      id: 'synthetic-failed-outbound',
      token: MoveToken.ARGN,
      amount: 100n,
      destinationChain: 'Ethereum',
      argonSourceAddress: keys.defaultArgonAddress,
      destinationAddress: keys.coreEthereumAddress,
      argonRequestTransactionId: record.id,
      status: CrosschainOutboundTransferStatus.RequestSubmittedToArgon,
      failureReason: 'Synthetic request failure',
      progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
    });
    vi.mocked(getBitcoinLocks).mockReturnValue(createStore({ db, walletKeys: keys }));
    vi.mocked(useWallets, { partial: true }).mockReturnValue({
      on: () => () => undefined,
      argonWallets: {
        blockWatch: {} as BlockWatch,
        readReceiptHistory: async () => [],
        readCollectionHistory: async () => [],
      } as unknown as ReturnType<typeof useWallets>['argonWallets'],
      bitcoinWallet: { getPendingInboundUtxos: () => [], getPendingChannelReleases: () => [] } as unknown as ReturnType<
        typeof useWallets
      >['bitcoinWallet'],
      ethereumWallets: { findByAddress: () => undefined } as unknown as ReturnType<
        typeof useWallets
      >['ethereumWallets'],
    });
    vi.mocked(getEthereumMoveTracker, { partial: true }).mockReturnValue({
      data: reactive({
        readiness: 'ready' as const,
        loadError: '',
        transfersById: {},
        recordsById: {},
        latestTransferIdByToken: {},
      }),
    });
    vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({});
    vi.mocked(getConfig, { partial: true }).mockReturnValue({});
    vi.mocked(getMiningFrames, { partial: true }).mockReturnValue({});
    vi.mocked(getMyVault, { partial: true }).mockReturnValue({});
    vi.mocked(getVaults, { partial: true }).mockReturnValue({ operatorNamesByVaultId: {} });
    let transactions = new TransactionTracker(Promise.resolve(db), blockWatch);
    let outbound = new EthereumOutboundTransferTracker(
      Promise.resolve(db),
      transactions,
      blockWatch,
      keys,
      () => new AccountSecurityBatch(async () => undefined),
      undefined,
    );
    outbound.data = reactive(outbound.data);
    vi.mocked(getTransactionTracker).mockReturnValue(transactions);
    vi.mocked(getEthereumOutboundTransferTracker).mockReturnValue(outbound);
    await outbound.load();
    let history = useWalletActivity();
    let pending = usePendingTransactions();
    try {
      await history.refresh();
      const activity = history.items.find(item => item.transaction?.id === record.id)!;
      expect(pending.failedCount).toBe(1);
      expect(history.entries).toHaveLength(1);
      const workflowKey = history.entries[0].id;
      expect(history.needsAcknowledgement(activity)).toBe(true);
      await history.acknowledge(activity);
      expect(outbound.getTransfer('synthetic-failed-outbound')).toBeUndefined();
      expect(pending.failedCount).toBe(0);
      expect(history.entries).toHaveLength(1);
      expect(history.entries[0].id).toBe(workflowKey);
      expect(history.needsAcknowledgement(activity)).toBe(false);
      expect((await db.transactionsTable.fetchAll())[0].blockExtrinsicErrorJson?.message).toBeTruthy();
      history.$dispose();
      pending.$dispose();
      outbound.shutdown();
      await transactions.shutdown();

      setActivePinia(createPinia());
      transactions = new TransactionTracker(Promise.resolve(db), blockWatch);
      outbound = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        transactions,
        blockWatch,
        keys,
        () => new AccountSecurityBatch(async () => undefined),
        undefined,
      );
      outbound.data = reactive(outbound.data);
      vi.mocked(getTransactionTracker).mockReturnValue(transactions);
      vi.mocked(getEthereumOutboundTransferTracker).mockReturnValue(outbound);
      await outbound.load();
      history = useWalletActivity();
      pending = usePendingTransactions();
      await history.refresh();
      expect(pending.failedCount).toBe(0);
      expect(history.needsAcknowledgement(history.items.find(item => item.transaction?.id === record.id)!)).toBe(false);
      expect(outbound.data.recordsById['synthetic-failed-outbound'].isFailureAcknowledged).toBe(true);
      expect(history.entries).toHaveLength(1);
      expect(history.entries[0].id).toBe(workflowKey);
    } finally {
      history.$dispose();
      pending.$dispose();
      outbound.shutdown();
      await transactions.shutdown();
      setDbPromise(undefined);
      await db.close();
    }
  });
});
