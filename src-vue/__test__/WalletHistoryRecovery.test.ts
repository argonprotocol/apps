import { afterEach, describe, expect, it, vi } from 'vitest';
import { WalletForArgon } from '../lib/WalletForArgon.ts';
import { WalletHistoryRecovery } from '../lib/recovery/WalletHistory.ts';
import { SyncStateKeys } from '../lib/db/SyncStateTable.ts';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { getBundledMetadata } from '@argonprotocol/runtime-client';
import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import {
  Currency,
  AccountActivityKind,
  NetworkConfig,
  setFetchImplementation,
  type ArgonClient,
  BlockWatch,
  type MainchainClients,
  type RuntimeSystemEventRecord,
  createDeferred,
  type IBidsFile,
} from '@argonprotocol/apps-core';
import { createMockWalletKeys, createTestCall } from './helpers/wallet.ts';
import { createTestDb } from './helpers/db.ts';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { buildWalletActivity } from '../lib/WalletActivity.ts';
import { WalletFinancials } from '../lib/financials/WalletBalances.ts';
import { decodeWalletActivity, getTransactionReceiptChanges } from '../lib/TransactionDetails.ts';
import { ExtrinsicType, TransactionStatus } from '../interfaces/ITransactionRecord.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import * as mainchain from '../stores/mainchain.ts';
import { shallowReactive, watch } from 'vue';

const withBackgroundArchiveRead = async <T>(read: () => Promise<T>): Promise<T> => await read();

describe('WalletHistoryRecovery', () => {
  afterEach(() => {
    setFetchImplementation();
    NetworkConfig.clearRuntimeOverride('dev-docker');
  });

  it.each(['released', 'broader'] as const)(
    'resumes a %s checkpoint without replaying dense mining history',
    async scope => {
      NetworkConfig.setNetwork('dev-docker');
      NetworkConfig.setRuntimeOverride('dev-docker', { indexerHost: 'https://indexer.' + scope + '.test' });
      const db = await createTestDb();
      const keys = createMockWalletKeys('//Alice', { canSign: false });
      const getHeader = vi.fn();
      const getEventsWithSpec = vi.fn();
      const getBlock = vi.fn();
      const blockWatch = { getHeader, getEventsWithSpec, getBlock } as unknown as BlockWatch;
      const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
      const owner = new WalletsForArgon({ walletKeys: keys, dbPromise: Promise.resolve(db), blockWatch, currency });
      const activityMask = AccountActivityKind.Transfer | AccountActivityKind.Crosschain;
      const checkpoint = {
        asOfBlock: 100,
        addresses: [...owner.ownedAddresses].sort(),
        activityMasks: {
          [keys.defaultArgonAddress]:
            scope === 'released'
              ? activityMask
              : activityMask | AccountActivityKind.Fee | AccountActivityKind.MiningSeat,
        },
        definitionVersion: 8,
      };
      await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, checkpoint);
      const requests: URL[] = [];
      setFetchImplementation(async input => {
        requests.push(new URL(String(input)));
        return new Response(
          JSON.stringify({
            blocks: Array.from({ length: 10_000 }, (_, index) => ({
              blockNumber: 101 + index,
              blockHash: '0x' + (101 + index).toString(16),
              specVersion: 164,
              activityMask: AccountActivityKind.Fee | AccountActivityKind.MiningSeat,
            })),
            asOfBlock: 110,
            definitionVersion: 8,
            coverage: { fromBlock: 0, toBlock: 110, gaps: [] },
          }),
        );
      });
      const recovery = new WalletHistoryRecovery({
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
        recoveryWallets: [owner.defaultArgonWallet],
        ownedAddresses: owner.ownedAddresses,
        walletReceiptsOwner: owner,
      });
      try {
        expect(await recovery.prepare()).toBe(false);
        expect(await recovery.hasCompleteCoverage(100)).toBe(true);
        await recovery.recoverNow(100);
        expect(requests).toEqual([]);
        expect(await db.syncStateTable.get(SyncStateKeys.WalletHistory)).toEqual(checkpoint);

        await recovery.recoverNow(110);
        expect(requests).toHaveLength(1);
        expect(requests[0].searchParams.get('afterBlock')).toBe('100');
        expect(
          Number(requests[0].searchParams.get('activityMask')) &
            (AccountActivityKind.Fee | AccountActivityKind.MiningSeat),
        ).toBe(0);
        expect(getHeader).not.toHaveBeenCalled();
        expect(getEventsWithSpec).not.toHaveBeenCalled();
        expect(getBlock).not.toHaveBeenCalled();
        expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(110);
        vi.spyOn(db.syncStateTable, 'get').mockRejectedValueOnce(new Error('Synthetic checkpoint read failure'));
        await expect(recovery.prepare()).rejects.toThrow('Synthetic checkpoint read failure');
        expect(recovery.data.state).toBe('error');
        await recovery.retry();
        expect(recovery.data.state).toBe('ready');
        expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(110);
      } finally {
        await recovery.close();
        await db.close();
      }
    },
  );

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

  it('retains transfer calls and fees across live collection, backfill retry and restart without discovering fee-only commands', async () => {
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
    const getEventsWithSpec = vi.fn(async () => snapshot);
    const blockWatch = {
      start: async () => undefined,
      finalizedBlockHeader: block,
      bestBlockHeader: block,
      getBlock,
      getHeader: async () => block,
      getEventsWithSpec,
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
    recovery.data = shallowReactive(recovery.data);
    const states: string[] = [];
    const stop = watch(
      () => recovery.data.state,
      state => states.push(state),
      { flush: 'sync' },
    );
    vi.spyOn(recovery, 'findActivityBlocks').mockImplementation(async (_address, blocks) => {
      blocks.set(10, { ...block, specVersion: 157, activityMask: AccountActivityKind.Transfer });
      return { asOfBlock: 10, definitionVersion: 1 };
    });
    try {
      await db.execute(
        `CREATE TRIGGER reject_observation BEFORE INSERT ON ObservedTransactions BEGIN SELECT RAISE(ABORT, 'observation write failed'); END`,
      );
      await recovery.prepare();
      await expect(recovery.recoverNow(10)).rejects.toThrow('observation write failed');
      expect(recovery.data).toMatchObject({ state: 'error', completedCount: 0, totalCount: 1 });
      expect(await db.observedTransactionsTable.fetchAll()).toEqual([]);
      expect(published).toEqual([]);
      await db.execute('DROP TRIGGER reject_observation');
      await recovery.retry();
      expect(recovery.data).toMatchObject({ state: 'ready', completedCount: 1, totalCount: 1, throughBlock: 10 });
      let records = await db.observedTransactionsTable.fetchAll();
      expect(records.map(record => [record.blockExtrinsicIndex, record.txFeePlusTip, record.txTip])).toEqual([
        [0, 12n, 2n],
      ]);
      const observedTransfer = records[0];
      expect(records[0].extrinsicHash).toBe(calls[0].hash.toHex());
      expect(records[0].extrinsicMethodJson).toMatchObject({ section: 'balances', method: 'transferAllowDeath' });
      expect(records[0].blockExtrinsicEventsJson[1].eventIndex).toBe(1);
      const rows = buildWalletActivity({ transfers: [], observedTransactions: records });
      expect(decodeWalletActivity(rows[0])).toMatchObject({ title: 'ARGN transfer', status: 'Finalized' });
      expect(getTransactionReceiptChanges(rows[0], decodeWalletActivity(rows[0]))).toMatchObject([
        { separateFee: 12n },
      ]);
      expect(published).toHaveLength(1);
      await owner['processFinalizedBlock'](block as Parameters<typeof owner.recordCollections>[0]);
      expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(1);
      expect(published).toHaveLength(1);
      const restartedOwner = new WalletsForArgon({
        walletKeys: keys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
      });
      await restartedOwner['processFinalizedBlock'](block as Parameters<typeof owner.recordCollections>[0]);
      expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(1);

      const bodyReads = getBlock.mock.calls.length;
      getEventsWithSpec.mockResolvedValueOnce({
        ...snapshot,
        events: events.filter(event => event.phase.type === 'ApplyExtrinsic' && event.phase.value === 1),
      });
      await restartedOwner['processFinalizedBlock']({ ...block, blockNumber: 11 } as Parameters<
        typeof owner.recordCollections
      >[0]);
      expect(getBlock.mock.calls).toHaveLength(bodyReads);
      expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(1);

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
      expect(records).toEqual([]);
      await db.transactionsTable.markExpiredWaitingForBlock(local);
      await tracker.load();
      const loaded = tracker.data.txInfos[0];
      await db.execute(
        `CREATE TRIGGER reject_finalization BEFORE UPDATE ON Transactions WHEN NEW.isFinalized = 1 BEGIN SELECT RAISE(ABORT, 'finalization write failed'); END`,
      );
      await expect(recovery.recoverNow(10, true)).rejects.toThrow('finalization write failed');
      expect(recovery.data.state).toBe('error');
      expect(loaded.tx.status).toBe(TransactionStatus.TimedOutWaitingForBlock);
      expect((await db.transactionsTable.fetchAll())[0].status).toBe(TransactionStatus.TimedOutWaitingForBlock);
      await db.execute('DROP TRIGGER reject_finalization');
      await recovery.retry();
      expect(recovery.data.state).toBe('ready');
      expect(states).toContain('restoring');
      expect(states.filter(state => state === 'error')).toHaveLength(2);
      expect(loaded.tx).toMatchObject({
        status: TransactionStatus.Finalized,
        isFinalized: true,
        blockExtrinsicIndex: 0,
        txFeePlusTip: 12n,
      });
      await expect(loaded.txResult.waitForFinalizedBlock).resolves.toBeDefined();
      expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(0);
      expect(
        buildWalletActivity({
          transfers: [],
          transactions: [loaded.tx],
          observedTransactions: [observedTransfer],
        }),
      ).toHaveLength(1);
    } finally {
      stop();
      await recovery.close();
      await tracker.shutdown();
      vi.restoreAllMocks();
      await db.close();
    }
  });

  it('retrieves only missing bodies for recorded bid blocks and preserves saved executions through retry and restart', async () => {
    const db = await createTestDb();
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const proxy = createMockWalletKeys('//Bob', { canSign: false }).defaultArgonAddress;
    const other = createMockWalletKeys('//Charlie', { canSign: false }).defaultArgonAddress;
    const registry = new TypeRegistry();
    const metadata = Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-157'))![1];
    registry.setMetadata(new Metadata(registry, metadata), undefined, undefined, true);
    const runtimeVersion = registry.createType('RuntimeVersion', { specVersion: 157, transactionVersion: 1 });
    const bidCalls = [25n, 35n, 45n, 55n, 65n].map(bid =>
      createTestCall(registry, 'MiningSlot', 'bid', {
        bid,
        keys: registry.createType('Lookup44'),
        mining_account_id: keys.miningBotAddress,
      }),
    );
    const transfer = createTestCall(registry, 'Balances', 'transfer_allow_death', { dest: other, value: 5n });
    const methods = [
      createTestCall(registry, 'Proxy', 'proxy', {
        real: keys.defaultArgonAddress,
        force_proxy_type: null,
        call: bidCalls[0],
      }),
      bidCalls[1],
      bidCalls[2],
      transfer,
      createTestCall(registry, 'Utility', 'batch_all', { calls: [bidCalls[3], transfer] }),
      createTestCall(registry, 'Proxy', 'proxy', {
        real: keys.defaultArgonAddress,
        force_proxy_type: null,
        call: bidCalls[4],
      }),
      bidCalls[0],
    ];
    const calls = methods.map((method, nonce) => {
      const extrinsic = registry.createType('Extrinsic', { method });
      let signer = keys.defaultArgonAddress;
      if (nonce === 0 || nonce === 5) signer = proxy;
      else if (nonce === 2) signer = other;
      extrinsic.signFake(signer, {
        runtimeVersion,
        nonce,
        genesisHash: registry.createType('Hash'),
        blockHash: registry.createType('Hash'),
      });
      return extrinsic;
    });
    const blocks = new Map([
      [100, { blockNumber: 100, blockHash: '0xsynthetic100', blockTime: 1_000, frameId: 10 }],
      [101, { blockNumber: 101, blockHash: '0xsynthetic101', blockTime: 2_000, frameId: 10 }],
    ]);
    const events = new Map<number, RuntimeSystemEventRecord[]>();
    const firstFees: [number, string, bigint][] = [
      [0, proxy, 10n],
      [1, keys.defaultArgonAddress, 5n],
      [2, other, 7n],
      [3, keys.defaultArgonAddress, 8n],
      [4, keys.defaultArgonAddress, 9n],
    ];
    events.set(
      100,
      firstFees.map<RuntimeSystemEventRecord>(([index, who, actualFee]) => ({
        topics: [],
        phase: { type: 'ApplyExtrinsic', value: index },
        event: { section: 'transactionPayment', method: 'TransactionFeePaid', data: { who, actualFee, tip: 0n } },
      })),
    );
    events.set(101, [
      {
        topics: [],
        phase: { type: 'ApplyExtrinsic', value: 0 },
        event: {
          section: 'transactionPayment',
          method: 'TransactionFeePaid',
          data: { who: proxy, actualFee: 4n, tip: 0n },
        },
      },
      {
        topics: [],
        phase: { type: 'ApplyExtrinsic', value: 0 },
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
      {
        topics: [],
        phase: { type: 'ApplyExtrinsic', value: 1 },
        event: {
          section: 'transactionPayment',
          method: 'TransactionFeePaid',
          data: { who: keys.defaultArgonAddress, actualFee: 6n, tip: 0n },
        },
      },
    ]);
    for (const [number, bidsAtBlock] of [
      [
        100,
        [
          [0, 25n],
          [1, 35n],
          [4, 55n],
        ],
      ],
      [101, [[1, 25n]]],
    ] as const) {
      for (const [index, bidAmount] of bidsAtBlock)
        events.get(number)!.push({
          topics: [],
          phase: { type: 'ApplyExtrinsic', value: index },
          event: {
            section: 'miningSlot',
            method: 'SlotBidderAdded',
            data: { accountId: keys.miningBotAddress, bidAmount, index },
          },
        });
    }
    const getBlock = vi.fn(async (block: { blockNumber: number }) => ({
      block: { extrinsics: block.blockNumber === 100 ? calls.slice(0, 5) : calls.slice(5) },
    }));
    const blockWatch = {
      finalizedBlockHeader: { blockNumber: 200, frameId: 11 },
      getHeader: async (number: number) => blocks.get(number)!,
      getEventsWithSpec: async (block: { blockNumber: number }) => ({
        api: { registry, runtimeVersion },
        specVersion: 157,
        events: events.get(block.blockNumber)!,
      }),
      getBlock,
      withBackgroundArchiveRead,
    } as unknown as BlockWatch;
    const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
    const owner = new WalletsForArgon({ walletKeys: keys, dbPromise: Promise.resolve(db), blockWatch, currency });
    const bids: IBidsFile = {
      cohortBiddingFrameId: 10,
      cohortActivationFrameId: 11,
      biddingFrameRewardTicksRemaining: 0,
      lastBlockNumber: 101,
      microgonsBidTotal: 70n,
      transactionFeesByBlock: { 100: 24n, 101: 6n },
      micronotsStakedPerSeat: 0n,
      microgonsToBeMinedPerBlock: 0n,
      seatCountWon: 2,
      allMinersCount: 2,
    };
    const native = await db.transactionsTable.insert({
      extrinsicHash: calls[3].hash.toHex(),
      extrinsicMethodJson: calls[3].method.toHuman(),
      extrinsicType: ExtrinsicType.Transfer,
      metadataJson: { amount: 5n },
      accountAddress: keys.defaultArgonAddress,
      submittedAtTime: new Date(500),
      submittedAtBlockHeight: 99,
    });
    await db.transactionsTable.recordInBlock(native, {
      blockNumber: 100,
      blockHash: blocks.get(100)!.blockHash,
      blockTime: new Date(1_000),
      extrinsicIndex: 3,
      transactionEvents: [],
    });
    await db.transactionsTable.markFinalized(native);
    const originalNative = (await db.transactionsTable.fetchAll())[0];
    let visible: ReturnType<typeof buildWalletActivity> = [];
    owner.events.on('transactions:observed', () => {
      void db.observedTransactionsTable.fetchAll().then(records => {
        visible = buildWalletActivity({ transfers: [], observedTransactions: records });
      });
    });
    let recovery = new WalletHistoryRecovery({
      dbPromise: Promise.resolve(db),
      blockWatch,
      currency,
      recoveryWallets: [owner.defaultArgonWallet],
      ownedAddresses: owner.ownedAddresses,
      walletReceiptsOwner: owner,
    });
    try {
      await db.execute(
        `CREATE TRIGGER reject_bid_details BEFORE INSERT ON ObservedTransactions WHEN NEW.blockHeight = 101 BEGIN SELECT RAISE(ABORT, 'details write failed'); END`,
      );
      await expect(recovery.retrieveMiningBidDetails(bids, [...owner.ownedAddresses, proxy])).rejects.toThrow(
        'details write failed',
      );
      expect((await db.observedTransactionsTable.fetchAll()).map(record => record.blockExtrinsicIndex).sort()).toEqual([
        0, 1, 4,
      ]);
      await vi.waitFor(() => expect(visible).toHaveLength(3));
      await db.execute('DROP TRIGGER reject_bid_details');
      getBlock.mockClear();
      recovery = new WalletHistoryRecovery({
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
        recoveryWallets: [owner.defaultArgonWallet],
        ownedAddresses: owner.ownedAddresses,
        walletReceiptsOwner: owner,
      });
      await recovery.retrieveMiningBidDetails(bids, [...owner.ownedAddresses, proxy]);
      expect(getBlock.mock.calls.map(([block]) => block.blockNumber)).toEqual([101]);
      const records = await db.observedTransactionsTable.fetchAll();
      expect(records).toHaveLength(5);
      expect(records.some(record => record.extrinsicHash === calls[2].hash.toHex())).toBe(false);
      expect(records.some(record => record.extrinsicHash === native.extrinsicHash)).toBe(false);
      expect(records.find(record => record.extrinsicHash === calls[5].hash.toHex())).toMatchObject({
        feePayerAddress: proxy,
        txFeePlusTip: 4n,
        blockExtrinsicErrorJson: { message: expect.stringContaining('Not enough available funds') },
      });
      expect((await db.transactionsTable.fetchAll())[0]).toEqual(originalNative);
      await vi.waitFor(() => expect(visible).toHaveLength(5));
      const saved = records.find(record => record.extrinsicHash === calls[0].hash.toHex())!;
      await db.execute(
        `UPDATE ObservedTransactions SET txFeePlusTip = NULL, txTip = NULL, blockExtrinsicEventsJson = '[]' WHERE id = ?`,
        [saved.id],
      );
      getBlock.mockImplementation(async () => {
        throw new Error('A saved body must not be downloaded again');
      });
      await recovery.retrieveMiningBidDetails(bids, [...owner.ownedAddresses, proxy]);
      const repaired = (await db.observedTransactionsTable.fetchAll()).find(record => record.id === saved.id)!;
      expect(repaired.extrinsicHex).toBe(saved.extrinsicHex);
      expect(repaired.extrinsicHash).toBe(saved.extrinsicHash);
      expect(repaired.txFeePlusTip).toBe(10n);
      expect(repaired.blockExtrinsicEventsJson.map(entry => entry.event.method)).toEqual([
        'TransactionFeePaid',
        'SlotBidderAdded',
      ]);
      expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(5);
    } finally {
      await db.close();
    }
  });

  it('finishes transfer-history recovery after a rate-limited block read', async () => {
    const db = await createTestDb();
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const block = { blockNumber: 10, blockHash: '0x10', blockTime: 1000 };
    const registry = new TypeRegistry();
    const source = await readRuntimeSource('1.8.2');
    registry.setMetadata(new Metadata(registry, JSON.parse(source.metadataSource!).result), undefined, undefined, true);
    const runtimeVersion = registry.createType('RuntimeVersion', { specVersion: 164, transactionVersion: 1 });
    const extrinsic = registry.createType('Extrinsic', {
      method: createTestCall(registry, 'Balances', 'transfer_allow_death', {
        dest: createMockWalletKeys('//Bob', { canSign: false }).defaultArgonAddress,
        value: 25n,
      }),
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
                section: 'balances',
                method: 'Transfer',
                data: {
                  from: keys.defaultArgonAddress,
                  to: createMockWalletKeys('//Bob', { canSign: false }).defaultArgonAddress,
                  amount: 25n,
                },
              },
              topics: [],
            },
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
    vi.spyOn(currency, 'fetchMainchainRatesAtBlock').mockResolvedValue({ USD: 1n, ARGNOT: 1n, BTC: 1n });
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

  it('bounds an archive outage and automatically resumes the remaining receipts', async () => {
    vi.useFakeTimers();
    NetworkConfig.setNetwork('dev-docker');
    NetworkConfig.setRuntimeOverride('dev-docker', { indexerHost: 'https://outage.test' });
    const db = await createTestDb();
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
    let archiveUnavailable = true;
    let isolatedBlockUnavailable = true;
    const reads: number[] = [];
    const blockWatch = {
      finalizedBlockHeader: { blockNumber: 100 },
      withBackgroundArchiveRead,
      getHeader: async (blockNumber: number) => {
        reads.push(blockNumber);
        if (archiveUnavailable) throw new Error('Archive RPC timed out');
        if (blockNumber === 25 && isolatedBlockUnavailable) {
          isolatedBlockUnavailable = false;
          throw new Error('Archive RPC timed out');
        }
        return { blockNumber, blockHash: `0x${blockNumber}`, blockTime: blockNumber * 1_000 };
      },
      getEventsWithSpec: async () => ({
        api: {},
        specVersion: 157,
        events: [
          {
            phase: { type: 'Initialization' },
            topics: [],
            event: {
              section: 'mint',
              method: 'BitcoinMint',
              data: {
                accountId: keys.defaultArgonAddress,
                amount: 5n,
                utxoId: 6,
              },
            },
          },
        ],
      }),
    } as unknown as BlockWatch;
    const owner = new WalletsForArgon({ walletKeys: keys, dbPromise: Promise.resolve(db), blockWatch, currency });
    setFetchImplementation(
      async () =>
        new Response(
          JSON.stringify({
            blocks: Array.from({ length: 30 }, (_, index) => ({
              blockNumber: index + 1,
              blockHash: `0x${index + 1}`,
              specVersion: 157,
              activityMask: AccountActivityKind.BitcoinMint,
            })),
            asOfBlock: 100,
            definitionVersion: 8,
            coverage: { fromBlock: 0, toBlock: 100, gaps: [] },
          }),
        ),
    );
    const recovery = new WalletHistoryRecovery({
      dbPromise: Promise.resolve(db),
      blockWatch,
      currency,
      recoveryWallets: [owner.defaultArgonWallet],
      ownedAddresses: owner.ownedAddresses,
      walletReceiptsOwner: owner,
    });
    try {
      await expect(recovery.recoverNow(100, true)).rejects.toThrow();
      expect(reads).toEqual(Array.from({ length: 10 }, (_, index) => index + 1));
      expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.scannedThroughBlock).toBe(10);
      expect(await db.walletReceiptsTable.fetchAll()).toEqual([]);

      archiveUnavailable = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(recovery.data.state).toBe('error');
      expect(await db.walletReceiptsTable.fetchAll()).toHaveLength(29);
      expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(24);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(recovery.data.state).toBe('ready');
      expect((await db.walletReceiptsTable.fetchAll()).map(record => record.blockNumber).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 30 }, (_, index) => index + 1),
      );
      expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(100);
    } finally {
      await recovery.close();
      vi.useRealTimers();
      await db.close();
    }
  });

  it('retains later Bitcoin receipts through index and archive gaps, then retries only holes after restart', async () => {
    NetworkConfig.setNetwork('dev-docker');
    NetworkConfig.setRuntimeOverride('dev-docker', { indexerHost: 'https://bitcoin-repair.test' });
    const db = await createTestDb();
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
    let rejectBlock = true;
    let indexHasGap = true;
    let indexedThroughBlock = 100;
    const archiveReads: number[] = [];
    const getBlock = vi.fn();
    const watch = {
      finalizedBlockHeader: { blockNumber: 100 },
      withBackgroundArchiveRead,
      getHeader: async (blockNumber: number) => {
        archiveReads.push(blockNumber);
        if (blockNumber === 20 && rejectBlock) {
          rejectBlock = false;
          throw new Error('Synthetic block unavailable');
        }
        return { blockNumber, blockHash: '0x' + blockNumber, blockTime: blockNumber * 1000 };
      },
      getEventsWithSpec: async () => ({
        api: {},
        specVersion: 157,
        events: [
          {
            phase: { type: 'Initialization' },
            topics: [],
            event: {
              section: 'mint',
              method: 'BitcoinMint',
              data: { accountId: keys.defaultArgonAddress, amount: 5n, utxoId: 6 },
            },
          },
        ],
      }),
      getBlock,
    } as unknown as BlockWatch;
    const owner = new WalletsForArgon({
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch: watch,
      currency,
    });
    await db.syncStateTable.upsert(SyncStateKeys.WalletHistory, {
      asOfBlock: 10,
      addresses: [...owner.ownedAddresses].sort(),
      definitionVersion: 8,
      activityMasks: { [keys.defaultArgonAddress]: AccountActivityKind.Transfer | AccountActivityKind.Crosschain },
    });
    await db.walletTransfersTable.insert({
      walletAddress: keys.defaultArgonAddress,
      walletName: 'argon',
      amount: 1_000_000n,
      currency: 'argonot',
      transferType: 'transfer',
      isInternal: false,
      extrinsicIndex: 0,
      microgonsForArgonot: 2_000_000n,
      microgonsForUsd: 1_000_000n,
      blockNumber: 5,
      blockHash: '0x5',
      blockTime: new Date(5_000),
    });
    const financials = new WalletFinancials(owner);
    const positionArgs = {
      accounts: [
        {
          address: keys.defaultArgonAddress,
          wallet: owner.defaultArgonWallet,
          availableMicrogons: 0n,
          reservedMicrogons: 0n,
          availableMicronots: 1_000_000n,
          reservedMicronots: 0n,
          microgonHolds: [],
          micronotHolds: [],
        },
      ],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3_000_000n,
    };
    const requestedMasks: number[] = [];
    const discoveryStarted = createDeferred<void>();
    const releaseDiscovery = createDeferred<void>();
    setFetchImplementation(async input => {
      requestedMasks.push(Number(new URL(String(input)).searchParams.get('activityMask')));
      const isRepair = (requestedMasks.at(-1)! & AccountActivityKind.BitcoinMint) !== 0;
      if (requestedMasks.length === 1) {
        discoveryStarted.resolve();
        await releaseDiscovery.promise;
      }
      return new Response(
        JSON.stringify({
          blocks: (indexHasGap ? [20, 30] : [20, 30, 40, 190])
            .filter(blockNumber => blockNumber <= indexedThroughBlock)
            .map(blockNumber => ({
              blockNumber,
              blockHash: '0x' + blockNumber,
              specVersion: 157,
              activityMask: AccountActivityKind.BitcoinMint,
            })),
          asOfBlock: indexedThroughBlock,
          definitionVersion: 8,
          coverage: {
            fromBlock: 0,
            toBlock: indexedThroughBlock,
            gaps: indexHasGap && isRepair ? [{ fromBlock: 40, toBlock: 45, reason: 'Indexing delayed' }] : [],
          },
        }),
      );
    });
    let recovery = new WalletHistoryRecovery({
      dbPromise: Promise.resolve(db),
      blockWatch: watch,
      currency,
      recoveryWallets: [owner.defaultArgonWallet],
      ownedAddresses: owner.ownedAddresses,
      walletReceiptsOwner: owner,
    });
    try {
      const ordinary = recovery.recoverNow(100);
      await discoveryStarted.promise;
      const repair = recovery.recoverNow(100, true);
      const rejectedRepair = expect(repair).rejects.toThrow();
      releaseDiscovery.resolve();
      await ordinary;
      await rejectedRepair;
      expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(100);
      expect(recovery.data.throughBlock).toBe(19);
      expect((await db.walletReceiptsTable.fetchAll()).map(record => record.blockNumber)).toEqual([30]);
      expect(await recovery.hasCompleteCoverage(100)).toBe(true);
      expect(recovery.data.state).toBe('error');
      const positions = await financials.loadPositions({
        ...positionArgs,
        hasConfirmedHistoryCoverage: await recovery.hasCompleteCoverage(100),
      });
      expect(positions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'wallet-holding',
            lifecycle: 'active',
            investedCost: 2_000_000n,
            currentValue: 3_000_000n,
          }),
        ]),
      );

      await recovery.close();
      indexHasGap = false;
      archiveReads.length = 0;
      recovery = new WalletHistoryRecovery({
        dbPromise: Promise.resolve(db),
        blockWatch: watch,
        currency,
        recoveryWallets: [owner.defaultArgonWallet],
        ownedAddresses: owner.ownedAddresses,
        walletReceiptsOwner: owner,
      });
      expect(await recovery.prepare()).toBe(true);
      expect(await recovery.hasCompleteCoverage(100)).toBe(true);
      await recovery.retry();
      expect(requestedMasks[0] & AccountActivityKind.BitcoinMint).toBe(0);
      expect(requestedMasks.slice(1).every(mask => (mask & AccountActivityKind.BitcoinMint) !== 0)).toBe(true);
      expect((await db.walletReceiptsTable.fetchAll()).map(record => record.blockNumber).sort()).toEqual([20, 30, 40]);
      expect(archiveReads.sort()).toEqual([20, 40]);
      expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(100);
      expect(recovery.data).toMatchObject({ state: 'ready', completedCount: 2, totalCount: 2 });
      indexedThroughBlock = 180;
      watch.finalizedBlockHeader.blockNumber = 200;
      await recovery.recoverNow(200, true);
      expect(recovery.data.state).toBe('waiting');
      expect(
        ((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.activityMasks[keys.defaultArgonAddress] ?? 0) &
          AccountActivityKind.BitcoinMint,
      ).not.toBe(0);
      await recovery.close();
      indexedThroughBlock = 200;
      archiveReads.length = 0;
      recovery = new WalletHistoryRecovery({
        dbPromise: Promise.resolve(db),
        blockWatch: watch,
        currency,
        recoveryWallets: [owner.defaultArgonWallet],
        ownedAddresses: owner.ownedAddresses,
        walletReceiptsOwner: owner,
      });
      expect(await recovery.prepare()).toBe(true);
      await recovery.retry();
      expect(archiveReads).toEqual([190]);
      expect((await db.walletReceiptsTable.fetchAll()).map(record => record.blockNumber).sort((a, b) => a - b)).toEqual(
        [20, 30, 40, 190],
      );
      expect(recovery.data.state).toBe('ready');
      expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(200);
      expect(getBlock).not.toHaveBeenCalled();
    } finally {
      await recovery.close();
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
