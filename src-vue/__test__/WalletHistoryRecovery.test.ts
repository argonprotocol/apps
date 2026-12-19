import { afterEach, describe, expect, it, vi } from 'vitest';
import { WalletForArgon } from '../lib/WalletForArgon.ts';
import { WalletHistoryRecovery } from '../lib/recovery/WalletHistory.ts';
import { SyncStateKeys } from '../lib/db/SyncStateTable.ts';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { getBundledMetadata } from '@argonprotocol/runtime-client';
import {
  Currency,
  AccountActivityKind,
  NetworkConfig,
  setFetchImplementation,
  type ArgonClient,
  BlockWatch,
  type MainchainClients,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { createMockWalletKeys, createTestCall } from './helpers/wallet.ts';
import { createTestDb } from './helpers/db.ts';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { buildWalletActivity } from '../lib/WalletActivity.ts';
import { decodeWalletActivity, getTransactionReceiptChanges } from '../lib/TransactionDetails.ts';
import { ExtrinsicType, TransactionStatus } from '../interfaces/ITransactionRecord.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import * as mainchain from '../stores/mainchain.ts';

const withBackgroundArchiveRead = async <T>(read: () => Promise<T>): Promise<T> => await read();

describe('WalletHistoryRecovery', () => {
  afterEach(() => {
    setFetchImplementation();
    NetworkConfig.clearRuntimeOverride('dev-docker');
  });

  it('keeps every account activity kind when owned accounts share a block', async () => {
    NetworkConfig.setNetwork('dev-docker');
    NetworkConfig.setRuntimeOverride('dev-docker', { indexerHost: 'https://indexer.test' });
    setFetchImplementation(async input => {
      const address = new URL(String(input)).pathname.split('/').at(-1);
      const activityMask = address === '5default' ? AccountActivityKind.Transfer : AccountActivityKind.Crosschain;
      return new Response(
        JSON.stringify({
          blocks: [{ blockNumber: 10, blockHash: '0x10', specVersion: 141, activityMask }],
          asOfBlock: 10,
          definitionVersion: 1,
          coverage: { fromBlock: 0, toBlock: 10, gaps: [] },
        }),
      );
    });
    const dbPromise = Promise.resolve({} as any);
    const recovery = new WalletHistoryRecovery({
      walletReceiptsOwner: {
        recordFinalizedReceipts: vi.fn(async () => undefined),
        recordObservedTransactions: vi.fn(async () => undefined),
      },
      dbPromise,
      blockWatch: { clients: { events: { on: vi.fn() } } } as any,
      currency: {} as any,
      recoveryWallets: [
        new WalletForArgon('argon', '5default', dbPromise),
        new WalletForArgon('operational', '5operational', dbPromise),
      ],
      ownedAddresses: ['5default', '5operational'],
    });
    const blocks = new Map();

    await recovery.findActivityBlocks('5default', blocks, [0, 10]);
    await recovery.findActivityBlocks('5operational', blocks, [0, 10]);

    expect(blocks.get(10)?.activityMask).toBe(AccountActivityKind.Transfer | AccountActivityKind.Crosschain);
    await recovery.close();
  });

  it('retains exact calls, fees and errors across live collection, backfill retry and restart', async () => {
    const db = await createTestDb();
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const registry = new TypeRegistry();
    const metadata = Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-157'))![1];
    registry.setMetadata(new Metadata(registry, metadata), undefined, undefined, true);
    const runtimeVersion = registry.createType('RuntimeVersion', { specVersion: 157, transactionVersion: 1 });
    const recipient = createMockWalletKeys('//Bob', { canSign: false }).defaultArgonAddress;
    const calls = [0, 1].map(nonce => {
      const extrinsic = registry.createType('Extrinsic', {
        method: createTestCall(registry, 'Balances', 'transfer_allow_death', { dest: recipient, value: 25n }),
      });
      extrinsic.signFake(keys.defaultArgonAddress, {
        runtimeVersion,
        nonce,
        genesisHash: registry.createType('Hash'),
        blockHash: registry.createType('Hash'),
      });
      return extrinsic;
    });
    const block = { blockNumber: 10, blockHash: '0x10', blockTime: 1000 };
    const events: RuntimeSystemEventRecord[] = [
      {
        topics: [],
        phase: { type: 'ApplyExtrinsic', value: 0 },
        event: {
          section: 'balances',
          method: 'Transfer',
          data: { from: keys.defaultArgonAddress, to: recipient, amount: 25n },
        },
      },
      {
        topics: [],
        phase: { type: 'ApplyExtrinsic', value: 0 },
        event: {
          section: 'transactionPayment',
          method: 'TransactionFeePaid',
          data: { who: keys.defaultArgonAddress, actualFee: 12n, tip: 2n },
        },
      },
      {
        topics: [],
        phase: { type: 'ApplyExtrinsic', value: 1 },
        event: {
          section: 'transactionPayment',
          method: 'TransactionFeePaid',
          data: { who: keys.defaultArgonAddress, actualFee: 7n, tip: 0n },
        },
      },
      {
        topics: [],
        phase: { type: 'ApplyExtrinsic', value: 1 },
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
      },
    ];
    const snapshot = { api: { registry, runtimeVersion }, specVersion: 157, events };
    const getBlock = vi.fn(async () => ({ block: { extrinsics: calls } }));
    const blockWatch = {
      start: async () => undefined,
      finalizedBlockHeader: block,
      bestBlockHeader: block,
      getBlock,
      getHeader: async () => block,
      getEventsWithSpec: async () => snapshot,
      withBackgroundArchiveRead,
    } as unknown as BlockWatch;
    const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
    vi.spyOn(currency, 'fetchMainchainRatesAtBlock').mockResolvedValue({ USD: 1n, ARGNOT: 1n, BTC: 1n });
    vi.spyOn(mainchain, 'getMainchainClient').mockResolvedValue({ registry } as unknown as ArgonClient);
    const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
    const owner = new WalletsForArgon({
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch,
      currency,
      getTransactionTracker: () => tracker,
    });
    const published: number[] = [];
    owner.events.on('transactions:observed', () => published.push(db.observedTransactionsTable.state.revision));
    const recovery = new WalletHistoryRecovery({
      dbPromise: Promise.resolve(db),
      blockWatch,
      currency,
      recoveryWallets: [owner.defaultArgonWallet],
      ownedAddresses: owner.ownedAddresses,
      walletReceiptsOwner: owner,
    });
    vi.spyOn(recovery, 'findActivityBlocks').mockImplementation(async (_address, blocks) => {
      blocks.set(10, { ...block, specVersion: 157, activityMask: AccountActivityKind.Fee });
      return { asOfBlock: 10, definitionVersion: 1 };
    });
    try {
      await db.execute(
        `CREATE TRIGGER reject_observation BEFORE INSERT ON ObservedTransactions BEGIN SELECT RAISE(ABORT, 'observation write failed'); END`,
      );
      await recovery.prepare();
      await expect(recovery.recoverNow(10)).rejects.toThrow('observation write failed');
      expect(await db.observedTransactionsTable.fetchAll()).toEqual([]);
      expect(published).toEqual([]);
      await db.execute('DROP TRIGGER reject_observation');
      await recovery.recoverNow(10);
      let records = await db.observedTransactionsTable.fetchAll();
      expect(records.map(record => [record.blockExtrinsicIndex, record.txFeePlusTip, record.txTip])).toEqual([
        [1, 7n, 0n],
        [0, 12n, 2n],
      ]);
      expect(records[0].blockExtrinsicErrorJson?.errorCode).toBe('Token.FundsUnavailable');
      expect(records[0].extrinsicHash).toBe(calls[1].hash.toHex());
      expect(records[0].extrinsicMethodJson).toMatchObject({ section: 'balances', method: 'transferAllowDeath' });
      expect(records[0].blockExtrinsicEventsJson[1].eventIndex).toBe(3);
      const rows = buildWalletActivity({ transfers: [], observedTransactions: records });
      expect(decodeWalletActivity(rows[0])).toMatchObject({ title: 'ARGN transfer', status: 'Failed' });
      expect(getTransactionReceiptChanges(rows[1], decodeWalletActivity(rows[1]))).toMatchObject([
        { separateFee: 12n },
      ]);
      expect(published).toHaveLength(1);
      await owner['processFinalizedBlock'](block as Parameters<typeof owner.recordCollections>[0]);
      expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(2);
      expect(published).toHaveLength(1);
      const restartedOwner = new WalletsForArgon({
        walletKeys: keys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
      });
      await restartedOwner['processFinalizedBlock'](block as Parameters<typeof owner.recordCollections>[0]);
      expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(2);
      const local = await db.transactionsTable.insert({
        extrinsicHash: calls[0].hash.toHex(),
        extrinsicMethodJson: calls[0].method.toHuman(),
        extrinsicType: ExtrinsicType.Transfer,
        metadataJson: {},
        accountAddress: keys.defaultArgonAddress,
        submittedAtTime: new Date(500),
        submittedAtBlockHeight: 9,
      });
      records = await db.observedTransactionsTable.fetchAll();
      expect(records.map(record => record.extrinsicHash)).toEqual([calls[1].hash.toHex()]);
      await db.transactionsTable.markExpiredWaitingForBlock(local);
      await tracker.load();
      const loaded = tracker.data.txInfos[0];
      await db.execute(
        `CREATE TRIGGER reject_finalization BEFORE UPDATE ON Transactions WHEN NEW.isFinalized = 1 BEGIN SELECT RAISE(ABORT, 'finalization write failed'); END`,
      );
      await expect(recovery.recoverNow(10, true)).rejects.toThrow('finalization write failed');
      expect(loaded.tx.status).toBe(TransactionStatus.TimedOutWaitingForBlock);
      expect((await db.transactionsTable.fetchAll())[0].status).toBe(TransactionStatus.TimedOutWaitingForBlock);
      await db.execute('DROP TRIGGER reject_finalization');
      await recovery.recoverNow(10, true);
      expect(loaded.tx).toMatchObject({
        status: TransactionStatus.Finalized,
        isFinalized: true,
        blockExtrinsicIndex: 0,
        txFeePlusTip: 12n,
      });
      await expect(loaded.txResult.waitForFinalizedBlock).resolves.toBeDefined();
      expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(1);
      expect(
        buildWalletActivity({
          transfers: [],
          transactions: [local],
          observedTransactions: [...records, { ...records[0], extrinsicHash: local.extrinsicHash }],
        }),
      ).toHaveLength(2);
    } finally {
      await recovery.close();
      await tracker.shutdown();
      vi.restoreAllMocks();
      await db.close();
    }
  });

  it('finishes fee-history recovery after a rate-limited block read', async () => {
    const db = await createTestDb();
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const block = { blockNumber: 10, blockHash: '0x10', blockTime: 1000 };
    const registry = new TypeRegistry();
    const metadata = Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-164'))![1];
    registry.setMetadata(new Metadata(registry, metadata), undefined, undefined, true);
    const runtimeVersion = registry.createType('RuntimeVersion', { specVersion: 164, transactionVersion: 1 });
    const extrinsic = registry.createType('Extrinsic', {
      method: createTestCall(registry, 'System', 'remark', { remark: '0x' }),
    });
    extrinsic.signFake(keys.defaultArgonAddress, {
      runtimeVersion,
      nonce: 0,
      genesisHash: registry.createType('Hash'),
      blockHash: registry.createType('Hash'),
    });
    const getBlock = vi.fn(async () => ({ block: { extrinsics: [extrinsic] } }));
    getBlock.mockRejectedValueOnce(new Error('429: Too Many Requests'));
    const watch = Object.assign(
      new BlockWatch({ events: { on: () => () => undefined } } as unknown as MainchainClients),
      {
        getHeader: async () => block,
        getEventsWithSpec: async () => ({
          api: { registry, runtimeVersion },
          specVersion: 164,
          events: [
            {
              phase: { type: 'ApplyExtrinsic', value: 0 },
              event: {
                section: 'transactionPayment',
                method: 'TransactionFeePaid',
                data: { who: keys.defaultArgonAddress, actualFee: 12n, tip: 0n },
              },
              topics: [],
            },
          ],
        }),
        getBlock,
      },
    );
    const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
    const owner = new WalletsForArgon({
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch: watch,
      currency,
    });
    const recovery = new WalletHistoryRecovery({
      dbPromise: Promise.resolve(db),
      blockWatch: watch,
      currency,
      recoveryWallets: [owner.defaultArgonWallet],
      ownedAddresses: owner.ownedAddresses,
      walletReceiptsOwner: owner,
    });
    vi.spyOn(recovery, 'findActivityBlocks').mockImplementation(async (_address, blocks) => {
      blocks.set(10, { ...block, specVersion: 164, activityMask: AccountActivityKind.Fee });
      return { asOfBlock: 10, definitionVersion: 1 };
    });
    vi.useFakeTimers();
    try {
      await recovery.prepare();
      const attempt = recovery.recoverNow(10);
      await vi.advanceTimersByTimeAsync(130_000);
      await attempt;
      expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(10);
      expect(await db.observedTransactionsTable.fetchAll()).toMatchObject([
        { extrinsicHash: extrinsic.hash.toHex(), txFeePlusTip: 12n },
      ]);
    } finally {
      await recovery.close();
      vi.useRealTimers();
      await db.close();
    }
  });

  it('advances the checkpoint when the indexer reports no transfer blocks', async () => {
    const state = new Map<string, unknown>();
    const db = {
      syncStateTable: {
        get: vi.fn(async key => state.get(key)),
        upsert: vi.fn(async (key, value) => state.set(key, value)),
      },
      walletTransfersTable: { revision: 0 },
    };
    const blockWatch = {
      clients: { events: { on: vi.fn() } },
      getEventsWithSpec: vi.fn(),
    };
    const dbPromise = Promise.resolve(db as any);
    const onRecovered = vi.fn();
    const fetchMainchainRatesAtBlock = vi.fn();
    const recovery = new WalletHistoryRecovery({
      walletReceiptsOwner: {
        recordFinalizedReceipts: vi.fn(async () => undefined),
        recordObservedTransactions: vi.fn(async () => undefined),
      },
      dbPromise,
      blockWatch: blockWatch as any,
      currency: { fetchMainchainRatesAtBlock } as any,
      recoveryWallets: [new WalletForArgon('argon', '5default', dbPromise)],
      ownedAddresses: ['5default'],
      onRecovered,
    });
    vi.spyOn(recovery, 'findActivityBlocks').mockImplementation(async () => {
      return { asOfBlock: 1, definitionVersion: 1 };
    });

    await expect(recovery.prepare()).resolves.toBe(true);
    await recovery.recoverNow(1);

    expect(blockWatch.getEventsWithSpec).not.toHaveBeenCalled();
    expect(fetchMainchainRatesAtBlock).not.toHaveBeenCalled();
    expect(onRecovered).toHaveBeenCalledWith({ transfers: 0, argonotCustody: 0, asOfBlock: 1 });
    expect(state.get(SyncStateKeys.WalletHistory)).toMatchObject({ asOfBlock: 1, definitionVersion: 1 });
    await expect(recovery.prepare()).resolves.toBe(false);
    await expect(recovery.hasCompleteCoverage(1)).resolves.toBe(true);
    await expect(recovery.hasCompleteCoverage(2)).resolves.toBe(false);

    recovery.advanceLiveCoverage(2);
    await expect(recovery.hasCompleteCoverage(2)).resolves.toBe(true);

    recovery.markLiveGap({ afterBlock: 2, toBlock: 4 });
    recovery.advanceLiveCoverage(4);
    await expect(recovery.hasCompleteCoverage(4)).resolves.toBe(false);

    state.set(SyncStateKeys.WalletHistory, {
      ...(state.get(SyncStateKeys.WalletHistory) as object),
      addresses: ['5other'],
    });
    await expect(recovery.hasCompleteCoverage(1)).resolves.toBe(false);
    await recovery.close();
  });

  it('recovers a cross-chain send that changed only account holds', async () => {
    const db = await createTestDb();
    const eventData = {
      destinationChain: { type: 'Ethereum' },
      transferId: '0xtransfer',
      accountId: '5default',
      asset: { type: 'Argonot' },
      amount: 40n,
      mintingAuthorityTip: 0n,
    };
    const registry = new TypeRegistry();
    registry.setMetadata(
      new Metadata(registry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-157'))![1]),
      undefined,
      undefined,
      true,
    );
    const encodedCall = registry.createType('Extrinsic', {
      method: createTestCall(registry, 'CrosschainTransfer', 'transfer_out', {
        destinationChain: 'Ethereum',
        asset: 'Argonot',
        destinationAccount: `0x${'22'.repeat(20)}`,
        amount: 40n,
      }),
    });
    const api = {
      registry,
      runtimeVersion: registry.createType('RuntimeVersion', { specVersion: 157, transactionVersion: 1 }),
      events: {
        balances: { BalanceSet: { is: () => false }, Transfer: { is: () => false } },
        ownership: { BalanceSet: { is: () => false }, Transfer: { is: () => false } },
        crosschainTransfer: {
          TransferOutStarted: {
            is: (event: { section: string; method: string }) => {
              return event.section === 'crosschainTransfer' && event.method === 'TransferOutStarted';
            },
          },
          TransferToArgonSettled: { is: () => false },
        },
        transactionPayment: { TransactionFeePaid: { is: () => false } },
      },
    };
    const blockWatch = {
      clients: { events: { on: vi.fn() } },
      withBackgroundArchiveRead,
      getHeader: vi.fn(async blockNumber => ({
        blockNumber,
        blockHash: `0x${blockNumber}`,
        blockTime: blockNumber,
        parentHash: `0x${Math.max(0, blockNumber - 1)}`,
      })),
      getEventsWithSpec: vi.fn(async () => ({
        api,
        specVersion: 157,
        events: [
          {
            event: { section: 'crosschainTransfer', method: 'TransferOutStarted', data: eventData },
            phase: { type: 'ApplyExtrinsic', value: 2 },
          },
        ],
      })),
      getBlock: async () => ({ block: { extrinsics: [encodedCall, encodedCall, encodedCall] } }),
    };
    const dbPromise = Promise.resolve(db as any);
    const recovery = new WalletHistoryRecovery({
      walletReceiptsOwner: {
        recordFinalizedReceipts: vi.fn(async () => undefined),
        recordObservedTransactions: vi.fn(async () => undefined),
      },
      dbPromise,
      blockWatch: blockWatch as any,
      currency: { fetchMainchainRatesAtBlock: vi.fn(async () => ({ USD: 1n, ARGNOT: 2n })) } as any,
      recoveryWallets: [new WalletForArgon('argon', '5default', dbPromise)],
      ownedAddresses: ['5default'],
    });
    vi.spyOn(recovery, 'findActivityBlocks').mockImplementation(async (_address, blocks) => {
      blocks.set(1, {
        blockNumber: 1,
        blockHash: '0x1',
        specVersion: 157,
        activityMask: AccountActivityKind.Crosschain,
      });
      return { asOfBlock: 1, definitionVersion: 1 };
    });

    await recovery.prepare();
    await recovery.recoverNow(1);

    expect(await db.walletTransfersTable.fetchAll()).toEqual([
      expect.objectContaining({
        walletAddress: '5default',
        amount: -40n,
        currency: 'argonot',
        transferType: 'ethereum',
        tokenGatewayCommitmentHash: '0xtransfer',
      }),
    ]);
    await recovery.close();
    await db.close();
  });
});
