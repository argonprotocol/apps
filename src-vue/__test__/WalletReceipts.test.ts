import { afterEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { reactive } from 'vue';
import {
  AccountActivityKind,
  Currency,
  NetworkConfig,
  setFetchImplementation,
  type BlockWatch,
  type MainchainClients,
  type IBlockHeaderInfo,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { readWalletReceipts } from '../lib/recovery/WalletReceipts.ts';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { WalletHistoryRecovery } from '../lib/recovery/WalletHistory.ts';
import { SyncStateKeys } from '../lib/db/SyncStateTable.ts';
import { useWalletActivity } from '../stores/walletActivity.ts';
import { getWalletHistoryRecovery, useWallets } from '../stores/wallets.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { setDbPromise } from '../stores/helpers/dbPromise.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { historyEvent } from './helpers/bitcoin.ts';

vi.mock('../stores/wallets.ts', () => ({ useWallets: vi.fn(), getWalletHistoryRecovery: vi.fn() }));
vi.mock('../stores/transactions.ts', () => ({ getTransactionTracker: vi.fn() }));
vi.mock('../stores/pendingTransactions.ts', () => ({
  usePendingTransactions: () => ({ items: [], transferForTransaction: () => undefined }),
}));
vi.mock('../stores/bitcoin.ts', () => ({
  getBitcoinLocks: () => ({ utxoTracking: { data: { utxosById: {} } }, releases: { data: { releasesById: {} } } }),
}));
vi.mock('../stores/moveFromEthereum.ts', () => ({ getEthereumMoveTracker: () => ({ data: { recordsById: {} } }) }));
vi.mock('../stores/moveToEthereum.ts', () => ({
  getEthereumOutboundTransferTracker: () => ({ data: { recordsById: {} } }),
}));
afterEach(() => setFetchImplementation());

it('reads spec116 mining credits without perMiner and counts frozen rewards only when minted', () => {
  const recipient = createMockWalletKeys('//Alice', { canSign: false }).defaultArgonAddress;
  const block = { blockNumber: 10, blockHash: '0x10', blockTime: 1000 };
  const events = [
    historyEvent(116, 'balances', 'Minted', { who: recipient, amount: 12n }),
    historyEvent(116, 'mint', 'MiningMint', { amount: 120n, argonCpi: 0n, liquidity: 0n }),
    historyEvent(114, 'balances', 'Minted', { who: recipient, amount: 10n }),
    historyEvent(114, 'ownership', 'Minted', { who: recipient, amount: 5n }),
    historyEvent(114, 'blockRewards', 'RewardCreated', {
      maturationBlock: 20,
      rewards: [{ accountId: recipient, argons: 10n, ownership: 5n, rewardType: 'Miner', blockSealAuthority: null }],
    }),
  ];
  expect(
    readWalletReceipts(block, events, [recipient]).map(receipt => [receipt.source, receipt.currency, receipt.amount]),
  ).toEqual([
    ['miningMint', 'argon', 12n],
    ['miningReward', 'argonot', 5n],
    ['miningReward', 'argon', 10n],
  ]);
  const unlock = historyEvent(114, 'blockRewards', 'RewardUnlocked', {
    rewards: [{ accountId: recipient, argons: 10n, ownership: 5n, rewardType: 'Miner', blockSealAuthority: null }],
  });
  expect(readWalletReceipts({ ...block, blockNumber: 20 }, [unlock], [recipient])).toEqual([]);
});

it('records source-proven wallet payments once, preserving equal payments and excluding treasury allocations', () => {
  const events: RuntimeSystemEventRecord[] = [
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: {
        section: 'mint',
        method: 'ArgonsMinted',
        data: { mintType: { type: 'Bitcoin' }, accountId: 'recipient', utxoId: 7, amount: 20n },
      },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: { section: 'balances', method: 'Minted', data: { who: 'recipient', amount: 20n } },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: {
        section: 'mint',
        method: 'BitcoinMint',
        data: { accountId: 'recipient', fissionId: 9, lockId: 8, amount: 20n },
      },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: { section: 'balances', method: 'Minted', data: { who: 'recipient', amount: 10n } },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: { section: 'balances', method: 'Minted', data: { who: 'recipient', amount: 10n } },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: { section: 'ownership', method: 'Minted', data: { who: 'recipient', amount: 5n } },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: {
        section: 'blockRewards',
        method: 'RewardCreated',
        data: {
          rewards: [
            {
              accountId: 'recipient',
              argons: 10n,
              ownership: 5n,
              rewardType: { type: 'Miner' },
              blockSealAuthority: null,
            },
            {
              accountId: 'recipient',
              argons: 10n,
              ownership: 0n,
              rewardType: { type: 'ProfitShare' },
              blockSealAuthority: null,
            },
          ],
        },
      },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: { section: 'balances', method: 'Minted', data: { who: 'treasury', amount: 10n } },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: {
        section: 'blockRewards',
        method: 'RewardCreated',
        data: {
          rewards: [
            {
              accountId: 'recipient',
              argons: 10n,
              ownership: 0n,
              rewardType: { type: 'Miner' },
              blockSealAuthority: null,
            },
          ],
        },
      },
    },
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: {
        section: 'mint',
        method: 'MiningMint',
        data: { amount: 100n, perMiner: 10n, argonCpi: 0n, liquidity: 0n },
      },
    },
  ];
  const receipts = readWalletReceipts({ blockNumber: 10, blockHash: '0x10', blockTime: 1000 }, events, ['recipient']);
  expect(receipts).toHaveLength(5);
  expect(receipts.filter(receipt => receipt.source === 'bitcoinMint')).toMatchObject([
    { amount: 20n, eventIndex: 0, sourceJson: { utxoId: 7 } },
    { amount: 20n, eventIndex: 2, sourceJson: { lockId: 8, fissionId: 9 } },
  ]);
  expect(
    receipts
      .filter(receipt => receipt.currency === 'argon' && receipt.source === 'miningReward')
      .map(receipt => receipt.eventIndex)
      .sort(),
  ).toEqual([3, 4]);
  expect(receipts.find(receipt => receipt.currency === 'argonot')).toMatchObject({ amount: 5n, eventIndex: 5 });
  expect(receipts.some(receipt => receipt.eventIndex >= 7)).toBe(false);
});

it('publishes live and explicitly recovered Bitcoin receipts to an open history through failure and restart', async () => {
  NetworkConfig.setNetwork('dev-docker');
  NetworkConfig.setRuntimeOverride('dev-docker', { indexerHost: 'https://indexer.test' });
  const db = await createTestDb();
  setDbPromise(Promise.resolve(db));
  const keys = createMockWalletKeys('//Alice', { canSign: false });
  const account = keys.defaultArgonAddress;
  const currency = new Currency({ events: { on: vi.fn() } } as unknown as MainchainClients);
  const headers = [
    { blockNumber: 10, blockHash: '0x10', blockTime: 1000 },
    { blockNumber: 11, blockHash: '0x11', blockTime: 2000 },
  ];
  const snapshots: RuntimeSystemEventRecord[][] = [
    [
      {
        phase: { type: 'Initialization' },
        topics: [],
        event: { section: 'mint', method: 'BitcoinMint', data: { accountId: account, amount: 20n, utxoId: 7 } },
      },
    ],
    [
      {
        phase: { type: 'Initialization' },
        topics: [],
        event: {
          section: 'mint',
          method: 'BitcoinMint',
          data: { accountId: account, amount: 30n, utxoId: 8 },
        },
      },
    ],
  ];
  const blockWatch = {
    getHeader: async (number: number) => headers.find(header => header.blockNumber === number),
    getEventsWithSpec: async (block: { blockNumber: number }) => ({
      events: block.blockNumber === 9 ? seed : snapshots[block.blockNumber - 10],
      api: {},
      specVersion: 157,
    }),
    withBackgroundArchiveRead: async (read: () => Promise<unknown>) => read(),
  } as unknown as BlockWatch;
  const owner = new WalletsForArgon({ walletKeys: keys, dbPromise: Promise.resolve(db), blockWatch, currency });
  const recovery = new WalletHistoryRecovery({
    dbPromise: Promise.resolve(db),
    blockWatch,
    currency,
    recoveryWallets: [owner.defaultArgonWallet],
    ownedAddresses: owner.ownedAddresses,
    walletReceiptsOwner: owner,
  });
  recovery.data = reactive(recovery.data);
  vi.mocked(getWalletHistoryRecovery).mockReturnValue(recovery);
  vi.mocked(useWallets, { partial: true }).mockReturnValue({
    argonWallets: owner,
    on: owner.events.on.bind(owner.events),
  });
  vi.mocked(getTransactionTracker, { partial: true }).mockReturnValue({
    data: reactive({ readiness: 'ready' as const, txInfos: [], txInfosByType: {} }),
  });
  setActivePinia(createPinia());
  const activity = useWalletActivity();
  await activity.refresh();
  const seed: RuntimeSystemEventRecord[] = [
    {
      phase: { type: 'Initialization' },
      topics: [],
      event: { section: 'mint', method: 'BitcoinMint', data: { accountId: account, amount: 5n, utxoId: 6 } },
    },
  ];
  await owner['processFinalizedBlock']({ blockNumber: 9, blockHash: '0x09', blockTime: 500 } as IBlockHeaderInfo);
  await vi.waitFor(() => expect(activity.items.map(item => item.amount)).toEqual([5n]));

  setFetchImplementation(
    async () =>
      new Response(
        JSON.stringify({
          blocks: headers.map(header => ({
            ...header,
            activityMask: AccountActivityKind.BitcoinMint,
            specVersion: 157,
          })),
          asOfBlock: 11,
          definitionVersion: 6,
          coverage: { fromBlock: 0, toBlock: 11, gaps: [] },
        }),
      ),
  );
  let failNextReceipt = true;
  const execute = db.sql.execute.bind(db.sql);
  const diskFailure = vi.spyOn(db.sql, 'execute').mockImplementation(async (query, values) => {
    if (failNextReceipt && query.includes('INSERT INTO WalletReceipts') && values?.includes('0x11')) {
      failNextReceipt = false;
      throw new Error('Synthetic receipt disk failure');
    }
    return execute(query, values);
  });
  try {
    await recovery.prepare();
    await expect(recovery.recoverNow(11, true)).rejects.toThrow('Synthetic receipt disk failure');
    await vi.waitFor(() => expect(activity.items.map(item => item.amount)).toEqual([20n, 5n]));
    expect(activity.isLoading).toBe(false);
    expect(activity.recovery.state).toBe('error');
    expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(0);
    expect(await db.walletReceiptsTable.fetchAll()).toHaveLength(2);
    diskFailure.mockRestore();

    await recovery.recoverNow(11);
    await vi.waitFor(() => expect(activity.items.map(item => item.amount)).toEqual([30n, 20n, 5n]));
    expect((await db.syncStateTable.get(SyncStateKeys.WalletHistory))?.asOfBlock).toBe(11);
    expect(activity.recovery.state).toBe('ready');
    const restarted = new WalletsForArgon({ walletKeys: keys, dbPromise: Promise.resolve(db), blockWatch, currency });
    await restarted.recordFinalizedReceipts(readWalletReceipts(headers[0], snapshots[0], restarted.ownedAddresses));
    expect(await restarted.readReceiptHistory()).toHaveLength(3);
  } finally {
    diskFailure.mockRestore();
    activity.$dispose();
    await recovery.close();
    await db.close();
  }
});
