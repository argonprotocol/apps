import BigNumber from 'bignumber.js';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import { WalletHistoryRecovery } from '../lib/recovery/WalletHistory.ts';
import { AccountActivityKind, NetworkConfig, setFetchImplementation } from '@argonprotocol/apps-core';
import { expect, it, vi } from 'vitest';
import { computed, nextTick, reactive } from 'vue';
import {
  BitcoinFission,
  MiningFrames,
  createDeferred,
  type ArgonApi,
  type ArgonCurrentQueryClient,
  Currency,
  MainchainClients,
  emptyCollectAmounts,
  TxResult,
  type ArgonClient,
  type BlockWatch,
  type IBlockHeaderInfo,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { AccountCollect, type IAccountCollectMetadata } from '../lib/txs/Earnings.collect.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys, createTestCall } from './helpers/wallet.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { getCollectAlertNotice } from '../lib/Alerts.ts';
import { buildWalletActivity } from '../lib/WalletActivity.ts';
import { decodeWalletActivity, groupConsecutiveTransactionRows } from '../lib/TransactionDetails.ts';
import type { IVaultCollectMetadata } from '../lib/VaultCollectBuilder.ts';

vi.mock('../stores/mainchain.ts', () => ({ getMainchainClient: vi.fn() }));

it.each([15n, 0n])('groups old separate Collect submissions with %s mining ARGN and ARGNOT', async miningEarnings => {
  const db = await createTestDb();
  const keys = createMockWalletKeys();
  const blockHash = `0x${'11'.repeat(32)}`;
  const blockTime = new Date('2026-01-11T00:00:00Z');
  const amounts = [
    { ...emptyCollectAmounts(), vaultEarnings: 40n },
    { ...emptyCollectAmounts(), miningEarnings, miningMicronots: 3n },
  ];
  try {
    for (const [index, collected] of amounts.entries()) {
      let metadata: IAccountCollectMetadata | Partial<IVaultCollectMetadata> = { accounts: [keys.miningBotAddress] };
      if (index === 0) metadata = { vaultId: 1, actionType: 'collectRevenue', expectedCollectRevenue: 40n };
      const record = await db.transactionsTable.insert({
        extrinsicHash: `0x${String(index + 1).repeat(64)}`,
        extrinsicMethodJson: { section: 'treasuryPositions', method: index === 0 ? 'collect' : 'collectFor' },
        extrinsicType: index === 0 ? ExtrinsicType.VaultCollect : ExtrinsicType.EarningsCollect,
        accountAddress: keys.defaultArgonAddress,
        submittedAtBlockHeight: 9,
        submittedAtTime: blockTime,
        txNonce: index,
        metadataJson: metadata,
      });
      const events: RuntimeSystemEventRecord['event'][] = [
        {
          section: 'treasuryPositions',
          method: 'Collected',
          data: {
            account: index === 0 ? keys.defaultArgonAddress : keys.miningBotAddress,
            recipient: keys.defaultArgonAddress,
            amounts: collected,
          },
        },
      ];
      if (index === 0) {
        events.unshift({
          section: 'vaults',
          method: 'VaultCollected',
          data: { vaultId: 1, collectedRevenueMicrogons: 40n, grossRevenueMicrogons: 40n },
        });
      }
      await db.transactionsTable.recordInBlock(record, {
        blockNumber: 10,
        blockHash,
        blockTime,
        extrinsicIndex: index,
        tip: 0n,
        feePlusTip: BigInt(index + 3),
        transactionEvents: events,
      });
      await db.transactionsTable.markFinalized(record);
    }
    const transactions = await db.transactionsTable.fetchAll();
    const activities = buildWalletActivity({
      transfers: [],
      transactions,
      collections: amounts.map((collected, index) => ({
        account: index === 0 ? keys.defaultArgonAddress : keys.miningBotAddress,
        recipient: keys.defaultArgonAddress,
        amounts: collected,
        blockNumber: 10,
        blockHash,
        blockTime,
        extrinsicIndex: index,
        collectionIndex: 0,
      })),
    });
    const rows = activities.map(activity => ({ key: activity.id, activity, details: decodeWalletActivity(activity) }));
    const groups = groupConsecutiveTransactionRows(rows);
    expect(groups).toHaveLength(1);
    expect(groups[0].details.title).toBe('Collected earnings');
    expect(groups[0].details.amounts).toEqual({ ARGN: 40n + miningEarnings, ARGNOT: 3n });
    expect(groups[0].argonFees).toBe(7n);
    expect(groups[0].feesAreComplete).toBe(true);
    expect(groups[0].rows).toEqual(rows);
    const mining = rows.find(row => row.activity.transaction?.extrinsicType === ExtrinsicType.EarningsCollect)!;
    expect(mining.details.title).toBe('Collected mining earnings');
    expect(
      decodeWalletActivity({
        ...mining.activity,
        collections: mining.activity.collections?.map(receipt => ({
          ...receipt,
          amounts: { ...receipt.amounts, bondEarnings: 5n },
        })),
      }).title,
    ).not.toBe('Collected mining earnings');
    expect(new Set(groups[0].rows.map(row => row.details.trackUrl)).size).toBe(2);
    expect(await db.transactionsTable.fetchAll()).toEqual(transactions);

    const renamed = rows.map((row, index) => ({
      ...row,
      details: { ...row.details, title: `Different title ${index}`, amountLabel: `Different label ${index}` },
    }));
    expect(groupConsecutiveTransactionRows(renamed)).toHaveLength(1);
    const withoutReceipts = activities.map(activity => {
      const retained = { ...activity, collections: [] };
      return { key: retained.id, activity: retained, details: decodeWalletActivity(retained) };
    });
    const retainedGroup = groupConsecutiveTransactionRows(withoutReceipts);
    expect(retainedGroup).toHaveLength(1);
    expect(retainedGroup[0].details.amounts).toEqual({ ARGN: 40n + miningEarnings, ARGNOT: 3n });
    expect(
      withoutReceipts.find(row => row.activity.transaction?.extrinsicType === ExtrinsicType.EarningsCollect)?.details
        .title,
    ).toBe('Collected mining earnings');

    const signingOnly = withoutReceipts.map(row => {
      const transaction = row.activity.transaction!;
      if (transaction.extrinsicType !== ExtrinsicType.VaultCollect) return row;
      return {
        ...row,
        activity: {
          ...row.activity,
          transaction: {
            ...transaction,
            metadataJson: { ...transaction.metadataJson, actionType: 'cosignBitcoin' },
            blockExtrinsicEventsJson: [],
          },
        },
      };
    });
    expect(groupConsecutiveTransactionRows(signingOnly)).toHaveLength(2);

    const settled = activities.map(activity => ({
      ...activity,
      collections: activity.collections?.map(receipt => ({
        ...receipt,
        withheld: receipt.amounts,
        amounts: emptyCollectAmounts(),
      })),
    }));
    const settledGroup = groupConsecutiveTransactionRows(
      settled.map(activity => ({
        key: activity.id,
        activity,
        details: decodeWalletActivity(activity),
      })),
    );
    expect(settledGroup).toHaveLength(1);
    expect(settledGroup[0].details.title).toBe('Earnings settled');
    expect(settledGroup[0].details.amounts).toEqual({});

    const pending = { ...rows[0], details: { ...rows[0].details, status: 'Pending' } };
    expect(groupConsecutiveTransactionRows([pending, rows[1]])).toHaveLength(2);
    const failed = { ...rows[0], details: { ...rows[0].details, status: 'Failed' } };
    expect(groupConsecutiveTransactionRows([failed, rows[1]])).toHaveLength(2);
  } finally {
    await db.close();
  }
});

it('retries a linked collection publication without another payment and retains the receipt after restart', async () => {
  const db = await createTestDb();
  const keys = createMockWalletKeys();
  const block: IBlockHeaderInfo = {
    blockNumber: 10,
    blockHash: `0x${'11'.repeat(32)}`,
    parentHash: `0x${'22'.repeat(32)}`,
    blockTime: new Date('2026-01-11T00:00:00Z').getTime(),
    tick: 10,
    frameId: 3,
    author: 'synthetic-author',
    isFinalized: true,
  };
  const ambientBlock = {
    ...block,
    blockNumber: 11,
    blockHash: `0x${'55'.repeat(32)}`,
    parentHash: block.blockHash,
    blockTime: block.blockTime + 1_000,
  };
  const getHeader = vi.fn(async (source: number | Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>) => {
    const height = typeof source === 'number' ? source : source.blockNumber;
    return height === 10 ? block : ambientBlock;
  });
  const registry = getOfflineRegistry();
  const runtimeVersion = registry.createType('RuntimeVersion', { specVersion: 163, transactionVersion: 1 });
  const api = { registry, runtimeVersion };
  const collectionCalls = [0, 1].map(nonce => {
    const extrinsic = registry.createType('Extrinsic', {
      method: createTestCall(registry, 'TreasuryPositions', 'collect_for', { account: keys.miningBotAddress }),
    });
    extrinsic.signFake(keys.defaultArgonAddress, {
      runtimeVersion,
      nonce,
      genesisHash: registry.createType('Hash'),
      blockHash: registry.createType('Hash'),
    });
    return extrinsic;
  });
  const unrelatedCall = registry.createType('Extrinsic', {
    method: createTestCall(registry, 'System', 'remark', { remark: '0x' }),
  });
  const signedBlocks = [
    registry.createType('SignedBlock', { block: { extrinsics: [unrelatedCall, unrelatedCall, collectionCalls[0]] } }),
    registry.createType('SignedBlock', { block: { extrinsics: [collectionCalls[1], unrelatedCall] } }),
  ];
  let nativeEvents: readonly RuntimeSystemEventRecord[] = [];
  const blockWatch = {
    start: async () => undefined,
    getHeader,
    getBlock: async (header: IBlockHeaderInfo) => signedBlocks[header.blockNumber - 10],
    getEventsWithSpec: async () => ({ events: nativeEvents, api, specVersion: 163 }),
    withBackgroundArchiveRead: async <T>(read: () => Promise<T>) => read(),
    finalizedBlockHeader: block,
    bestBlockHeader: block,
    events: { on: () => () => undefined },
  } as unknown as BlockWatch;
  const currency = new Currency({ events: { on: vi.fn() } } as unknown as MainchainClients);
  const wallets = new WalletsForArgon({ walletKeys: keys, dbPromise: Promise.resolve(db), blockWatch, currency });
  const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
  tracker.data = reactive(tracker.data) as TransactionTracker['data'];
  vi.mocked(getMainchainClient).mockResolvedValue({ registry: getOfflineRegistry() } as unknown as ArgonClient);
  const amounts = { ...emptyCollectAmounts(), bondEarnings: 12n, miningMicronots: 3n };
  const earningAccount = keys.miningBotAddress;
  const event: RuntimeSystemEventRecord['event'] = {
    section: 'treasuryPositions',
    method: 'Collected',
    data: { account: earningAccount, recipient: keys.defaultArgonAddress, amounts },
  };
  const unrelated: RuntimeSystemEventRecord = {
    event: { section: 'balances', method: 'Deposit', data: { who: 'synthetic-unrelated-account', amount: 1n } },
    phase: { type: 'ApplyExtrinsic', value: 1 },
    topics: [],
  };
  const paymentRecord: RuntimeSystemEventRecord = { event, phase: { type: 'ApplyExtrinsic', value: 2 }, topics: [] };
  const withheld = { ...emptyCollectAmounts(), bondEarnings: 8n };
  const withheldRecord: RuntimeSystemEventRecord = {
    event: {
      section: 'treasuryPositions',
      method: 'RewardsWithheld',
      data: { account: earningAccount, amounts: withheld },
    },
    phase: paymentRecord.phase,
    topics: [],
  };
  nativeEvents = [unrelated, withheldRecord, paymentRecord];
  try {
    const tx = await db.transactionsTable.insert({
      extrinsicHash: collectionCalls[0].hash.toHex(),
      extrinsicMethodJson: collectionCalls[0].method.toHuman(),
      metadataJson: { accounts: [earningAccount] },
      extrinsicType: ExtrinsicType.EarningsCollect,
      accountAddress: keys.defaultArgonAddress,
      submittedAtBlockHeight: 9,
      submittedAtTime: new Date('2026-01-10T00:00:00Z'),
      txNonce: 0,
    });
    await db.transactionsTable.recordSubmissionError(tx, new Error('Synthetic subscription disconnect'));
    await db.transactionsTable.recordInBlock(tx, {
      blockNumber: block.blockNumber,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      tip: 0n,
      feePlusTip: 1n,
      extrinsicIndex: 2,
      transactionEvents: [withheldRecord.event, event],
    });
    const client = { registry } as unknown as ArgonClient;
    const result = new TxResult({
      signedHash: tx.extrinsicHash,
      method: tx.extrinsicMethodJson,
      accountAddress: tx.accountAddress,
      nonce: 0,
      submittedTime: tx.submittedAtTime,
      submittedAtBlockNumber: tx.submittedAtBlockHeight,
    });
    await result.setSeenInBlock(client, {
      blockHash: new Uint8Array(32).fill(17),
      blockNumber: 10,
      extrinsicIndex: 2,
      events: [withheldRecord.event, event],
    });
    await result.setFinalized(client);
    tracker.data.txInfos.push(new TransactionInfo<IAccountCollectMetadata>({ tx, txResult: result }));
    await db.execute(
      "CREATE TRIGGER fail_collection BEFORE INSERT ON AccountCollections BEGIN SELECT RAISE(ABORT, 'collection write failed'); END",
    );
    let publications = 0;
    wallets.events.on('collections:changed', () => {
      publications += 1;
    });
    const operation = new AccountCollect(tracker, wallets);
    const info = tracker.data.txInfos[0] as TransactionInfo<IAccountCollectMetadata>;
    operation.resume(info);
    const pending = computed(() => info.hasPendingPostProcessing);
    const alert = computed(() =>
      getCollectAlertNotice({
        vault: null,
        isCollecting: pending.value,
        hasFailedPostProcessing: info.hasFailedPostProcessing,
      }),
    );
    expect(pending.value).toBe(true);
    expect(alert.value?.isCollecting).toBe(true);
    await expect(info.waitForPostProcessing).rejects.toThrow('collection write failed');
    await nextTick();
    expect(pending.value).toBe(false);
    expect(alert.value).toMatchObject({ isCollecting: false, hasFailedPostProcessing: true });
    expect(info.hasFailedPostProcessing).toBe(true);
    expect(await db.accountCollectionsTable.fetchAll()).toEqual([]);
    expect(publications).toBe(0);

    await db.execute('DROP TRIGGER fail_collection');
    await tracker.reconcileFinalizedTransaction(
      {
        extrinsicHash: tx.extrinsicHash,
        extrinsicHex: collectionCalls[0].toHex(),
        extrinsicMethodJson: tx.extrinsicMethodJson,
        runtimeVersionJson: runtimeVersion.toJSON(),
        blockHeight: block.blockNumber,
        blockHash: block.blockHash,
        blockTime: new Date(block.blockTime),
        blockExtrinsicIndex: 2,
        blockExtrinsicEventsJson: [withheldRecord, paymentRecord].map((entry, index) => ({
          event: entry.event,
          eventIndex: index + 1,
        })),
      },
      client,
    );
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await db.accountCollectionsTable.fetchAll()).toEqual([]);
    expect(info.hasFailedPostProcessing).toBe(true);
    expect(operation.getPendingForAccount(keys.miningBotAddress)).toBe(info);
    operation.resume(info);
    expect(alert.value?.isCollecting).toBe(true);
    await info.waitForPostProcessing;
    await nextTick();
    expect(pending.value).toBe(false);
    expect(alert.value).toBeNull();
    expect(info.hasFailedPostProcessing).toBe(false);
    expect(operation.getPendingForAccount(keys.miningBotAddress)).toBeUndefined();
    expect(await wallets.readCollectionHistory()).toEqual([
      {
        ...event.data,
        withheld,
        blockNumber: 10,
        blockHash: block.blockHash,
        blockTime: new Date(block.blockTime),
        extrinsicIndex: 2,
        collectionIndex: 0,
        eventIndex: 2,
        frameId: 3,
      },
    ]);
    expect(publications).toBe(1);
    expect(await db.transactionsTable.fetchAll()).toHaveLength(1);

    nativeEvents = [unrelated, withheldRecord, paymentRecord];
    (wallets as unknown as { finalizedHistoryBlock: IBlockHeaderInfo }).finalizedHistoryBlock = {
      ...block,
      blockNumber: 9,
    };
    await (
      wallets as unknown as { processFinalizedBlocks(blocks: IBlockHeaderInfo[]): Promise<void> }
    ).processFinalizedBlocks([block]);
    expect(await db.accountCollectionsTable.fetchAll()).toHaveLength(1);
    expect(publications).toBe(1);

    const ambientEvent: RuntimeSystemEventRecord['event'] = {
      section: 'treasuryPositions',
      method: 'Collected',
      data: {
        account: keys.miningBotAddress,
        recipient: keys.defaultArgonAddress,
        amounts: { ...emptyCollectAmounts(), miningEarnings: 4n },
      },
    };
    nativeEvents = [{ event: ambientEvent, phase: { type: 'ApplyExtrinsic', value: 0 }, topics: [] }];
    const expired = await db.transactionsTable.insert({
      ...tx,
      extrinsicHash: collectionCalls[1].hash.toHex(),
      extrinsicMethodJson: collectionCalls[1].method.toHuman(),
      submittedAtBlockHeight: 10,
      txNonce: 1,
    });
    await db.transactionsTable.markExpiredWaitingForBlock(expired);
    const expiredResult = new TxResult({
      ...result.extrinsic,
      signedHash: expired.extrinsicHash,
      method: expired.extrinsicMethodJson,
      submittedAtBlockNumber: 10,
      nonce: 1,
    });
    expiredResult.submissionError = new Error('Synthetic expired collection');
    tracker.data.txInfos.unshift(
      new TransactionInfo<IAccountCollectMetadata>({ tx: expired, txResult: expiredResult }),
    );
    const expiredInfo = tracker.data.txInfos[0] as TransactionInfo<IAccountCollectMetadata>;
    operation.resume(expiredInfo);
    await expect(expiredInfo.waitForPostProcessing).rejects.toThrow('Synthetic expired collection');
    await tracker.reconcileFinalizedTransaction(
      {
        extrinsicHash: expired.extrinsicHash,
        extrinsicHex: collectionCalls[1].toHex(),
        extrinsicMethodJson: expired.extrinsicMethodJson,
        runtimeVersionJson: runtimeVersion.toJSON(),
        blockHeight: ambientBlock.blockNumber,
        blockHash: ambientBlock.blockHash,
        blockTime: new Date(ambientBlock.blockTime),
        blockExtrinsicIndex: 0,
        blockExtrinsicEventsJson: [{ event: ambientEvent, eventIndex: 0 }],
      },
      client,
    );
    await vi.waitFor(async () => {
      expect(await wallets.readCollectionHistory()).toHaveLength(2);
      expect(expiredInfo.hasFailedPostProcessing).toBe(false);
      expect(expiredInfo.hasPendingPostProcessing).toBe(false);
    });
    expect(operation.getPendingForAccount(keys.miningBotAddress)).toBeUndefined();
    expect(publications).toBe(2);
    await (
      wallets as unknown as { processFinalizedBlocks(blocks: IBlockHeaderInfo[]): Promise<void> }
    ).processFinalizedBlocks([ambientBlock]);
    expect(await wallets.readCollectionHistory()).toHaveLength(2);
    expect(publications).toBe(2);

    const recoveryDb = await createTestDb();
    NetworkConfig.setNetwork('dev-docker');
    NetworkConfig.setRuntimeOverride('dev-docker', { indexerHost: 'https://indexer.test' });
    setFetchImplementation(
      async () =>
        new Response(
          JSON.stringify({
            blocks: [10, 11].map(blockNumber => ({
              blockNumber,
              blockHash: blockNumber === 10 ? block.blockHash : ambientBlock.blockHash,
              specVersion: 163,
              activityMask: AccountActivityKind.Transfer,
            })),
            asOfBlock: 11,
            definitionVersion: 6,
            coverage: { fromBlock: 0, toBlock: 11, gaps: [] },
          }),
        ),
    );
    const recoveryWatch = Object.assign(Object.create(blockWatch), {
      getEventsWithSpec: async (header: IBlockHeaderInfo) => ({
        api,
        specVersion: 163,
        events: [
          ...(header.blockNumber === 10 ? [unrelated, withheldRecord] : []),
          {
            event: header.blockNumber === 10 ? event : ambientEvent,
            phase: { type: 'ApplyExtrinsic', value: header.blockNumber === 10 ? 2 : 0 },
            topics: [],
          },
        ],
      }),
    }) as BlockWatch;
    const recovery = new WalletHistoryRecovery({
      walletReceiptsOwner: wallets,
      dbPromise: Promise.resolve(recoveryDb),
      blockWatch: recoveryWatch,
      currency,
      recoveryWallets: wallets.wallets,
      ownedAddresses: wallets.ownedAddresses,
    });
    try {
      await recovery.prepare();
      await recovery.recoverNow(11);
      expect(await recoveryDb.accountCollectionsTable.fetchAll()).toEqual(await wallets.readCollectionHistory());
    } finally {
      await recovery.close();
      await recoveryDb.close();
      setFetchImplementation();
      NetworkConfig.clearRuntimeOverride('dev-docker');
    }

    const zeroPayment = await db.transactionsTable.insert({
      extrinsicHash: `0x${'44'.repeat(32)}`,
      extrinsicMethodJson: {},
      metadataJson: {},
      extrinsicType: ExtrinsicType.EarningsCollect,
      accountAddress: keys.defaultArgonAddress,
      submittedAtBlockHeight: 10,
      submittedAtTime: new Date(block.blockTime),
      txNonce: 2,
    });
    await db.transactionsTable.recordInBlock(zeroPayment, {
      blockNumber: 11,
      blockHash: `0x${'55'.repeat(32)}`,
      blockTime: new Date(block.blockTime + 1_000),
      tip: 0n,
      feePlusTip: 1n,
      extrinsicIndex: 1,
      transactionEvents: [
        {
          section: 'system',
          method: 'ExtrinsicSuccess',
          data: {
            dispatchInfo: {
              weight: { refTime: 0n, proofSize: 0n },
              class: { type: 'Normal' },
              paysFee: { type: 'Yes' },
            },
          },
        },
      ],
    });
    await db.transactionsTable.markFinalized(zeroPayment);
    const receiptsBeforeRestart = await wallets.readCollectionHistory();
    await db.execute('DELETE FROM AccountCollections WHERE blockNumber = 11');
    const headerReads = getHeader.mock.calls.length;
    const restartedWallets = new WalletsForArgon({
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch,
      currency,
    });
    const restartedTracker = new TransactionTracker(Promise.resolve(db), blockWatch);
    await new AccountCollect(restartedTracker, restartedWallets).load();
    await vi.waitFor(async () => {
      expect(await restartedWallets.readCollectionHistory()).toEqual(receiptsBeforeRestart);
    });
    expect(restartedTracker.data.txInfos[0].hasPendingPostProcessing).toBe(false);
    expect(
      getHeader.mock.calls
        .slice(headerReads)
        .map(([source]) => (typeof source === 'number' ? source : source.blockNumber)),
    ).toEqual([11]);
    restartedWallets.configureDefaultArgonWallet('synthetic-other-default');
    const retainedAccounts = [keys.miningBotAddress, keys.miningBotAddress];
    expect((await restartedWallets.readCollectionHistory()).map(receipt => receipt.account)).toEqual(retainedAccounts);
    restartedWallets.configureDefaultArgonWallet(keys.defaultArgonAddress);
    expect(await restartedWallets.readCollectionHistory()).toHaveLength(2);
    await db.execute('UPDATE AccountCollections SET eventIndex = NULL, frameId = NULL WHERE blockNumber = 10');
    const revisionBeforeRepair = db.accountCollectionsTable.state.revision;
    await wallets.recordCollections(block, [unrelated, withheldRecord, paymentRecord]);
    expect((await db.accountCollectionsTable.fetchAll())[0].eventIndex).toBe(2);
    expect((await db.accountCollectionsTable.fetchAll())[0].frameId).toBe(3);
    expect(await db.accountCollectionsTable.fetchAll()).toHaveLength(2);
    expect(db.accountCollectionsTable.state.revision).toBe(revisionBeforeRepair + 1);
    expect(publications).toBe(3);
    await wallets.recordCollections(block, [unrelated, withheldRecord, paymentRecord]);
    expect(db.accountCollectionsTable.state.revision).toBe(revisionBeforeRepair + 1);
    expect(publications).toBe(3);
    await db.execute('UPDATE AccountCollections SET withheld = NULL WHERE blockNumber = 10');
    let failReceiptRead = true;
    Object.assign(blockWatch, {
      getEventsWithSpec: async () => {
        if (failReceiptRead) throw new Error('Synthetic archive read interrupted');
        return { events: [unrelated, withheldRecord, paymentRecord], api: {}, specVersion: 163 };
      },
    });
    const receiptRecovery = new WalletHistoryRecovery({
      walletReceiptsOwner: wallets,
      dbPromise: Promise.resolve(db),
      blockWatch,
      currency,
      recoveryWallets: wallets.wallets,
      ownedAddresses: wallets.ownedAddresses,
    });
    const repairedWallets = new WalletsForArgon({
      getHistoryRecovery: () => receiptRecovery,
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch,
      currency,
    });
    const hasMissingWithholding = reactive({ value: true });
    let repairPublications = 0;
    repairedWallets.events.on('collections:changed', () => {
      repairPublications += 1;
      void repairedWallets.readCollectionHistory().then(receipts => {
        hasMissingWithholding.value = receipts.some(receipt => receipt.withheld === undefined);
      });
    });
    const repairRevision = db.accountCollectionsTable.state.revision;
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const retained = await repairedWallets.readCollectionHistory();
    await vi.waitFor(() => expect(warning).toHaveBeenCalled());
    warning.mockRestore();
    expect((await db.accountCollectionsTable.fetchAll())[0].withheld).toBeUndefined();
    expect(db.accountCollectionsTable.state.revision).toBe(repairRevision);
    expect(hasMissingWithholding.value).toBe(true);
    expect(repairPublications).toBe(0);

    failReceiptRead = false;
    expect(await repairedWallets.readCollectionHistory()).toBe(retained);
    await vi.waitFor(() => expect(hasMissingWithholding.value).toBe(false));
    expect((await repairedWallets.readCollectionHistory())[0].withheld).toEqual(withheld);
    expect(await db.accountCollectionsTable.fetchAll()).toHaveLength(2);
    expect(db.accountCollectionsTable.state.revision).toBe(repairRevision + 1);
    expect(repairPublications).toBe(1);
    await repairedWallets.close();
    await restartedTracker.shutdown();
  } finally {
    await tracker.shutdown();
    await db.close();
  }
});

it.each([
  {
    name: 'a reserved portion that outlives its remainder',
    reserveHalf: true,
    firstQuantity: 200n,
    secondQuantity: 200n,
    frame2: 10n,
    frame3: 15n,
    finalIndex: 30n,
    payments: [20n, 65n],
    withheld: [0n, 0n],
    expected: [{ 11: 20n }, { 11: 25n, 22: 40n }],
    firstPaid: 45n,
  },
  {
    name: 'unequal earning periods',
    firstQuantity: 100n,
    secondQuantity: 200n,
    frame2: 10n,
    frame3: 15n,
    finalIndex: 30n,
    payments: [10n, 45n],
    withheld: [0n, 0n],
    expected: [{ 11: 10n }, { 11: 5n, 22: 40n }],
    firstPaid: 15n,
  },
  {
    name: 'fractional earnings across closure',
    firstQuantity: 1n,
    secondQuantity: 1n,
    frame2: 50n,
    frame3: 75n,
    finalIndex: 175n,
    payments: [1n, 1n],
    withheld: [0n, 0n],
    expected: [{ 11: 1n }, { 22: 1n }],
    firstPaid: 1n,
  },
  {
    name: 'a reduced collection followed by full earnings',
    firstQuantity: 100n,
    secondQuantity: 200n,
    frame2: 10n,
    frame3: 15n,
    finalIndex: 30n,
    payments: [5n, 45n],
    withheld: [5n, 0n],
    expected: [{ 11: 5n }, { 11: 5n, 22: 40n }],
    firstPaid: 10n,
  },
  {
    name: 'a withholding-only collection followed by full earnings',
    firstQuantity: 100n,
    secondQuantity: 200n,
    frame2: 10n,
    frame3: 15n,
    finalIndex: 30n,
    payments: [0n, 45n],
    withheld: [10n, 0n],
    expected: [{ 11: 0n }, { 11: 5n, 22: 40n }],
    firstPaid: 5n,
  },
  {
    name: 'a full collection before a withholding-only call in the same batch',
    firstQuantity: 100n,
    secondQuantity: 200n,
    frame2: 10n,
    frame3: 15n,
    finalIndex: 30n,
    payments: [10n, 0n],
    withheld: [0n, 45n],
    expected: [{ 11: 10n }, { 11: 0n, 22: 0n }],
    firstPaid: 10n,
  },
])('persists Bitcoin payout attribution for $name with a migrated Lock through retry and restart', async scenario => {
  const db = await createTestDb();
  const keys = createMockWalletKeys();
  const owner = keys.defaultArgonAddress;
  const registry = getOfflineRegistry();
  const precision = 1_000_000_000_000_000_000n;
  const block = (height: number): IBlockHeaderInfo => ({
    blockNumber: height,
    blockHash: `0x${height.toString(16).padStart(64, '0')}`,
    parentHash: `0x${(height - 1).toString(16).padStart(64, '0')}`,
    blockTime: Date.UTC(2026, 0, height + 1),
    tick: height,
    frameId: Math.floor(height / 10),
    author: 'synthetic-author',
    isFinalized: true,
  });
  // A migrated Lock Liquid earns immediately in frame 1; the newer Liquid starts in frame 2.
  const indexes = new Map([
    [20, (scenario.frame2 * precision) / 100n],
    [30, (scenario.frame3 * precision) / 100n],
    [40, (scenario.finalIndex * precision) / 100n],
    [50, ((scenario.finalIndex + 100n) * precision) / 100n],
  ]);
  const nativeCollected = scenario.payments.reduce((sum, amount) => sum + amount, 0n);
  let reads = 0;
  const apiAt = (height: number) => {
    const index = indexes.get(height) ?? 0n;
    return runtimeClient({
      query: {
        treasuryPositions: {
          earningsIndexes: async () => {
            reads += 1;
            if (height === 10) return undefined;
            return registry.createType('PalletTreasuryPositionsEarningsIndexState', {
              startFrame: 1,
              lastProcessedFrame: Math.floor(height / 10) - 1,
              values: { bitcoinLiquidity: index },
            });
          },
          positionsByAccount: async () => {
            reads += 1;
            return registry.createType('Option<PalletTreasuryPositionsPosition>', {
              collected: { bitcoinEarnings: nativeCollected + (height >= 50 ? scenario.secondQuantity : 0n) },
              withheld: { bitcoinEarnings: scenario.withheld.reduce((sum, amount) => sum + amount, 0n) },
              collectAccrued: { bitcoinEarnings: 0n },
              earningPositions: { bitcoinLiquidity: { quantity: scenario.secondQuantity, checkpoint: { index } } },
            });
          },
        },
      },
    }) as unknown as ArgonApi;
  };
  const chain = {
    start: async () => undefined,
    getHeader: async (source: number | Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>) =>
      block(typeof source === 'number' ? source : source.blockNumber),
    getApi: async ({ blockNumber }: { blockNumber: number }) => apiAt(blockNumber),
    events: { on: () => () => undefined },
    finalizedBlockHeader: block(40),
    getEventsWithSpec: async () => ({ events: collectionEvents, api: {}, specVersion: 163 }),
    withBackgroundArchiveRead: async <T>(read: () => Promise<T>) => read(),
  } as unknown as BlockWatch;
  NetworkConfig.setNetwork('dev-docker');
  const frameReady = createDeferred<void>();
  const frames = new MiningFrames({} as MainchainClients, chain);
  Object.defineProperty(frames, 'isLoadedPromise', { value: frameReady.promise });
  const first = BitcoinFission.createRecordFromEvent({
    block: block(10),
    event: {
      section: 'bitcoinFissions',
      method: 'FissionCreated',
      data: {
        accountId: owner,
        fissionId: 1,
        liquidId: 11,
        lockId: 101,
        satoshis: 100_000_000n,
        microgonsAtTargetPerBtc: scenario.firstQuantity,
        liquidityPromised: scenario.firstQuantity,
      },
    },
  });
  first.origin = 'lock-migration';
  first.ratchets[0].source = 'lock';
  delete first.ratchets[0].liquidityPromised;
  first.closedAtArgonBlock = 20;
  first.closedAtTick = 20;
  first.closedBlockTime = new Date(block(20).blockTime);
  const second = BitcoinFission.createRecordFromEvent({
    block: block(11),
    event: {
      section: 'bitcoinFissions',
      method: 'FissionCreated',
      data: {
        accountId: owner,
        fissionId: 2,
        liquidId: 22,
        lockId: 202,
        satoshis: 100_000_000n,
        microgonsAtTargetPerBtc: scenario.secondQuantity,
        liquidityPromised: scenario.secondQuantity,
      },
    },
  });
  const fissionRecords = [first, second];
  if (scenario.reserveHalf) {
    const { original, reserved } = BitcoinFission.applyRepaymentReservation({
      record: first,
      block: block(19),
      eventIndex: 0,
      event: {
        section: 'bitcoinFissions',
        method: 'FissionRepaymentReserved',
        data: {
          accountId: owner,
          fissionId: 1,
          reservedFissionId: 3,
          gatewayActivityNonce: 91n,
          satoshis: 50_000_000n,
          liquidityPromised: 100n,
        },
      },
    });
    Object.assign(first, original);
    reserved!.closedAtArgonBlock = 30;
    reserved!.closedAtTick = 30;
    reserved!.closedBlockTime = new Date(block(30).blockTime);
    fissionRecords.push(reserved!);
  }
  await db.bitcoinFissionsTable.replaceRecords(fissionRecords);
  const domain = new BitcoinFissions(Promise.resolve(db), owner, chain, undefined, frames);
  domain.data = reactive(domain.data);
  domain.data.readiness = 'ready';
  // Publish through the actual domain handoff, rather than injecting an allocation into a fixture.
  await domain.publishRecoveredHistory(fissionRecords);
  const wallets = new WalletsForArgon({
    walletKeys: keys,
    dbPromise: Promise.resolve(db),
    blockWatch: chain,
    currency: new Currency({ events: { on: vi.fn() } } as unknown as MainchainClients),
  });
  const receiptRecovery = new WalletHistoryRecovery({
    walletReceiptsOwner: wallets,
    dbPromise: Promise.resolve(db),
    blockWatch: chain,
    currency: new Currency({ events: { on: vi.fn() } } as unknown as MainchainClients),
    recoveryWallets: wallets.wallets,
    ownedAddresses: wallets.ownedAddresses,
  });
  const receipt = (amount: bigint, extrinsic: number): RuntimeSystemEventRecord => ({
    event: {
      section: 'treasuryPositions',
      method: 'Collected',
      data: {
        account: owner,
        recipient: owner,
        amounts: { ...emptyCollectAmounts(), bitcoinEarnings: amount },
      },
    },
    phase: { type: 'ApplyExtrinsic', value: extrinsic },
    topics: [],
  });
  const collectionEvents = scenario.payments.flatMap((amount, index) => {
    const events: RuntimeSystemEventRecord[] = [];
    if (scenario.withheld[index] > 0n) {
      events.push({
        event: {
          section: 'treasuryPositions',
          method: 'RewardsWithheld',
          data: { account: owner, amounts: { ...emptyCollectAmounts(), bitcoinEarnings: scenario.withheld[index] } },
        },
        phase: { type: 'ApplyExtrinsic', value: 1 },
        topics: [],
      });
    }
    if (amount > 0n) events.push(receipt(amount, 1));
    events.push({
      event: { section: 'utility', method: 'ItemCompleted', data: {} },
      phase: { type: 'ApplyExtrinsic', value: 1 },
      topics: [],
    });
    return events;
  });
  const visible = computed(() =>
    domain.data.collections.reduce((total, collection) => total + (collection.bitcoinEarningsByLiquid?.[11] ?? 0n), 0n),
  );
  try {
    // Two collections in the same block can drain an older bounded settlement before the rest.
    await wallets.recordCollections(block(40), collectionEvents);
    await db.execute(
      "CREATE TRIGGER fail_breakdown BEFORE UPDATE OF bitcoinEarningsByLiquid ON AccountCollections BEGIN SELECT RAISE(ABORT, 'breakdown write failed'); END",
    );
    const pendingAttribution = domain.refreshDisbursements();
    await nextTick();
    expect(reads).toBe(0);
    expect((await db.accountCollectionsTable.fetchAll()).every(collection => !collection.bitcoinEarningsByLiquid)).toBe(
      true,
    );
    for (let frame = 0; frame <= 4; frame += 1) {
      frames.framesById[frame] = {
        frameId: frame,
        frameStartTick: frame * 10,
        dateStart: new Date(block(frame * 10).blockTime),
        firstBlockNumber: frame * 10,
        firstBlockHash: block(frame * 10).blockHash,
        firstBlockTick: frame * 10,
        firstBlockSpecVersion: 162,
      };
    }
    frames.currentFrameId = 4;
    frameReady.resolve();
    await pendingAttribution;
    expect(domain.data.disbursementError?.message).toContain('breakdown write failed');
    expect(await wallets.readCollectionHistory()).toHaveLength(2);
    expect(visible.value).toBe(0n);
    await db.execute('DROP TRIGGER fail_breakdown');
    if (scenario.withheld.some(amount => amount > 0n)) {
      await db.execute('UPDATE AccountCollections SET withheld = NULL WHERE blockNumber = 40');
      if (scenario.payments.some(amount => amount === 0n)) {
        await db.execute('DELETE FROM AccountCollections WHERE blockNumber = 40 AND collectionIndex < 0');
      }
      await domain.refreshDisbursements();
      expect(
        (await db.accountCollectionsTable.fetchAll()).every(receipt => receipt.bitcoinEarningsByLiquid === undefined),
      ).toBe(true);
      expect(visible.value).toBe(0n);

      const repairingWallets = new WalletsForArgon({
        getHistoryRecovery: () => receiptRecovery,
        walletKeys: keys,
        dbPromise: Promise.resolve(db),
        blockWatch: chain,
        currency: new Currency({ events: { on: vi.fn() } } as unknown as MainchainClients),
      });
      repairingWallets.events.on('collections:changed', () => domain.refreshDisbursements());
      await repairingWallets.readCollectionHistory();
      await vi.waitFor(() =>
        expect(domain.data.collections.map(receipt => receipt.bitcoinEarningsByLiquid)).toEqual(scenario.expected),
      );
      await repairingWallets.close();
    }
    await domain.refreshDisbursements();
    await nextTick();
    expect(domain.data.disbursementError).toBeUndefined();
    expect(visible.value).toBe(scenario.firstPaid);
    expect(domain.data.collections.map(collection => collection.bitcoinEarningsByLiquid)).toEqual(scenario.expected);
    await db.execute('UPDATE AccountCollections SET withheld = NULL WHERE blockNumber = 40');
    const repairingWallets = new WalletsForArgon({
      getHistoryRecovery: () => receiptRecovery,
      walletKeys: keys,
      dbPromise: Promise.resolve(db),
      blockWatch: chain,
      currency: new Currency({ events: { on: vi.fn() } } as unknown as MainchainClients),
    });
    await repairingWallets.readCollectionHistory();
    await vi.waitFor(async () => {
      expect((await db.accountCollectionsTable.fetchAll()).every(receipt => receipt.withheld !== undefined)).toBe(true);
    });
    expect((await db.accountCollectionsTable.fetchAll()).map(receipt => receipt.bitcoinEarningsByLiquid)).toEqual(
      scenario.expected,
    );
    await repairingWallets.close();
    // Re-observation and restart consume the persisted cash attribution without rereading history.
    const readsAfterAllocation = reads;
    await wallets.recordCollections(block(40), collectionEvents);
    await domain.refreshDisbursements();
    expect(reads).toBe(readsAfterAllocation);
    frames.framesById[5] = {
      ...frames.framesById[4],
      frameId: 5,
      frameStartTick: 50,
      firstBlockNumber: 50,
      firstBlockHash: block(50).blockHash,
    };
    frames.currentFrameId = 5;
    await wallets.recordCollections(block(50), [receipt(scenario.secondQuantity, 1)]);
    await db.execute(
      "CREATE TRIGGER fail_new_breakdown BEFORE UPDATE OF bitcoinEarningsByLiquid ON AccountCollections BEGIN SELECT RAISE(ABORT, 'new breakdown write failed'); END",
    );
    await domain.refreshDisbursements();
    await nextTick();
    expect(visible.value).toBe(scenario.firstPaid);
    expect(domain.data.disbursementError?.message).toContain('new breakdown write failed');
    expect(domain.data.collections.slice(0, 2).map(collection => collection.bitcoinEarningsByLiquid)).toEqual(
      scenario.expected,
    );
    await db.execute('DROP TRIGGER fail_new_breakdown');
    await domain.refreshDisbursements();
    expect(domain.data.disbursementError).toBeUndefined();
    expect(domain.data.collections[2].bitcoinEarningsByLiquid).toEqual({ 22: scenario.secondQuantity });
    for (const collection of domain.data.collections) {
      expect(Object.values(collection.bitcoinEarningsByLiquid!).reduce((sum, amount) => sum + amount, 0n)).toBe(
        collection.amounts.bitcoinEarnings,
      );
    }
    const finalReads = reads;
    await db.bitcoinFissionsTable.replaceRecords([
      { ...second, closedAtArgonBlock: 50, closedAtTick: 50, closedBlockTime: new Date(block(50).blockTime) },
    ]);
    Object.assign(chain, {
      subscriptionClient: {
        consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber('0.05') } },
        query: {
          bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
          mint: {
            pendingMintIndicesByLockId: { multi: async (lockIds: number[]) => lockIds.map(() => []) },
            pendingBitcoinMintsByIndex: { multi: async () => [] },
          },
        },
      } as unknown as ArgonCurrentQueryClient,
    });
    const restored = new BitcoinFissions(Promise.resolve(db), owner, chain, undefined, frames);
    await restored.load();
    expect(restored.data.readiness).toBe('ready');
    expect(restored.data.collections.map(collection => collection.bitcoinEarningsByLiquid)).toEqual([
      ...scenario.expected,
      { 22: scenario.secondQuantity },
    ]);
    expect(reads).toBe(finalReads);
    await restored.shutdown();
  } finally {
    await domain.shutdown();
    await wallets.close();
    await db.close();
  }
});
