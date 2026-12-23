import { expect, it, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { computed, reactive, shallowReactive } from 'vue';
import {
  emptyCollectAmounts,
  BlockWatch,
  TransactionEvents,
  type MainchainClients,
  type ArgonClient,
  type AccountCommitmentSnapshot,
  TxResult,
} from '@argonprotocol/apps-core';
import type { IArgonAccountSnapshot } from '../lib/WalletsForArgon.ts';
import { getOfflineRegistry, PriceIndex } from '@argonprotocol/mainchain';
import BigNumber from 'bignumber.js';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import { ExtrinsicType } from '../lib/db/TransactionsTable.ts';
import { TransactionHistoryStatus, TransactionHistorySource } from '../lib/db/TransactionStatusHistoryTable.ts';
import { createTestDb } from './helpers/db.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { getCollectAlertNotice } from '../lib/Alerts.ts';
import { useEarnings } from '../stores/earnings.ts';
import { getWalletsForArgon } from '../stores/wallets.ts';
import { projectCollectionPayout } from '../lib/financials/CollectionEarnings.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';

const sources = vi.hoisted(() => ({
  financials: { accountSnapshot: undefined as IArgonAccountSnapshot | undefined },
  currency: {
    isLoaded: true,
    microgonsPer: { ARGNOT: 2_000_000n, BTC: 50_000_000_000n },
    priceIndex: undefined as PriceIndex | undefined,
  },
}));

vi.mock('../stores/financials.ts', () => ({ useFinancials: () => sources.financials }));
vi.mock('../stores/mainchain.ts', () => ({ getMainchainClient: vi.fn() }));
vi.mock('../stores/currency.ts', () => ({ getCurrency: () => sources.currency }));
vi.mock('../stores/transactions.ts', () => ({ getTransactionTracker: vi.fn(() => ({ data: { txInfos: [] } })) }));
vi.mock('../stores/vaults.ts', () => ({ getMyVault: () => undefined }));
vi.mock('../stores/wallets.ts', () => ({
  getWalletsForArgon: vi.fn(() => ({
    defaultArgonWallet: { address: 'primary' },
    addresses: ['primary'],
    ownedAddresses: ['primary'],
    data: { commitmentSnapshots: new Map(), isCommitmentLoading: false, commitmentError: '' },
    refreshCommitment: async () => undefined,
  })),
}));
vi.mock('../stores/server.ts', () => ({ getServerApiClient: () => undefined }));
vi.mock('../stores/transactionOperations.ts', () => ({
  getAccountCommitmentCollect: () => undefined,
  getLinkFeeWallets: () => undefined,
}));
vi.mock('../lib/EarningsCollect.ts', () => ({
  EarningsCollect: class {
    public data = { error: '' };
    public async load() {}
  },
}));

const currentPrices = new PriceIndex();
currentPrices.argonUsdTargetPrice = BigNumber(1);
currentPrices.argonotUsdPrice = BigNumber(2);
currentPrices.btcUsdPrice = BigNumber(50_000);
sources.currency.priceIndex = currentPrices;

it('revalues pending Collect at current target-normalized prices and waits for missing quotes', () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  sources.currency = shallowReactive(sources.currency);
  sources.currency.microgonsPer = reactive(sources.currency.microgonsPer);
  sources.financials.accountSnapshot = {
    observation: { observedAt: new Date('2026-01-01T00:00:00Z'), blockNumber: 50 },
    accounts: [
      {
        address: 'primary',
        wallet: getWalletsForArgon().defaultArgonWallet,
        availableMicrogons: 0n,
        availableMicronots: 0n,
        reservedMicrogons: 0n,
        reservedMicronots: 0n,
        microgonHolds: [],
        micronotHolds: [],
        earnings: {
          account: 'primary',
          available: { ...emptyCollectAmounts(), bondEarnings: 8n, miningMicronots: 10n },
          collectionEstimateBasis: {
            settledGross: { ...emptyCollectAmounts(), bondEarnings: 8n, miningMicronots: 10n },
            withheldToDate: emptyCollectAmounts(),
            pendingBidCostRecovery: emptyCollectAmounts(),
            partialReasons: [],
          },
          collected: emptyCollectAmounts(),
          hasPoolPositions: false,
          earningsStartFrame: 1,
          hasMoreIndexedEarnings: false,
          canSettlePoolEarnings: false,
        },
      },
    ],
  } as IArgonAccountSnapshot;

  try {
    const earnings = useEarnings();
    const notice = computed(() =>
      getCollectAlertNotice({
        vault: null,
        earnings,
        argonotPriceMicrogons: earnings.argonotPriceMicrogons,
        isCollecting: false,
      }),
    );
    expect(notice.value?.earningsValueMicrogons).toBe(28n);

    sources.currency.microgonsPer.ARGNOT = 5_000_000n;
    expect(notice.value?.earningsValueMicrogons).toBe(58n);
    expect(earnings.bitcoinPriceMicrogons).toBe(50_000_000_000n);

    sources.currency.isLoaded = false;
    expect(earnings.bitcoinPriceMicrogons).toBeUndefined();
    expect(notice.value?.earningsValueMicrogons).toBeUndefined();
    expect(earnings.hasEarnings).toBe(true);
    sources.currency.isLoaded = true;
    sources.currency.microgonsPer.ARGNOT = 0n;
    expect(notice.value?.earningsValueMicrogons).toBeUndefined();
    sources.currency.microgonsPer.ARGNOT = 3_000_000n;
    expect(notice.value?.earningsValueMicrogons).toBe(38n);
    const missingTarget = new PriceIndex();
    missingTarget.argonUsdTargetPrice = BigNumber(0);
    sources.currency.priceIndex = missingTarget;
    expect(earnings.argonotPriceMicrogons).toBeUndefined();
    expect(earnings.bitcoinPriceMicrogons).toBeUndefined();
    const missingArgonot = new PriceIndex();
    missingArgonot.argonUsdTargetPrice = BigNumber(1);
    missingArgonot.btcUsdPrice = BigNumber(50_000);
    sources.currency.priceIndex = missingArgonot;
    expect(earnings.argonotPriceMicrogons).toBeUndefined();
    expect(earnings.bitcoinPriceMicrogons).toBe(50_000_000_000n);
    const missingBitcoin = new PriceIndex();
    missingBitcoin.argonUsdTargetPrice = BigNumber(1);
    missingBitcoin.argonotUsdPrice = BigNumber(2);
    sources.currency.priceIndex = missingBitcoin;
    expect(earnings.argonotPriceMicrogons).toBe(3_000_000n);
    expect(earnings.bitcoinPriceMicrogons).toBeUndefined();
    sources.currency.priceIndex = new PriceIndex();
    expect(earnings.argonotPriceMicrogons).toBeUndefined();
    expect(earnings.bitcoinPriceMicrogons).toBeUndefined();
    sources.currency.priceIndex = currentPrices;
  } finally {
    disposePinia(pinia);
  }
});

it('makes the full payout available when Collect opens before wallet earnings finish loading', async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  sources.financials = shallowReactive({ accountSnapshot: undefined as IArgonAccountSnapshot | undefined });
  vi.mocked(getWalletsForArgon, { partial: true, deep: true }).mockReturnValue({
    defaultArgonWallet: { address: 'primary' },
    addresses: ['primary', 'mining'],
    data: shallowReactive({
      commitmentSnapshots: new Map(
        ['primary', 'mining'].map(account => [
          account,
          {
            status: 'not-activated',
            defaultAccount: account,
            rewardShareParts: 1_000_000,
          } satisfies AccountCommitmentSnapshot,
        ]),
      ),
      isCommitmentLoading: false,
      commitmentError: '',
    }),
    refreshCommitment: async () => undefined,
  });

  try {
    const earnings = useEarnings();
    const payout = computed(() =>
      projectCollectionPayout({
        payments: earnings.accounts.map(account => ({
          account: account.address,
          amounts: account.earnings!.available,
          blockTime: new Date('2026-01-01T00:00:00Z'),
        })),
        accountEarnings: earnings.accounts.map(account => account.earnings!),
        commitments: earnings.commitmentSnapshots,
      }),
    );
    await earnings.refreshCommitment();
    expect(payout.value).toBeUndefined();

    sources.financials.accountSnapshot = {
      observation: { observedAt: new Date('2026-01-01T00:00:00Z'), blockNumber: 50 },
      accounts: ['primary', 'mining'].map(address => ({
        address,
        wallet: getWalletsForArgon().defaultArgonWallet,
        availableMicrogons: 0n,
        availableMicronots: 0n,
        reservedMicrogons: 0n,
        reservedMicronots: 0n,
        microgonHolds: [],
        micronotHolds: [],
        earnings: {
          account: address,
          available: { ...emptyCollectAmounts(), bondEarnings: 10n },
          collected: emptyCollectAmounts(),
          collectionEstimateBasis: {
            settledGross: { ...emptyCollectAmounts(), bondEarnings: 10n },
            withheldToDate: emptyCollectAmounts(),
            pendingBidCostRecovery: emptyCollectAmounts(),
            partialReasons: [],
          },
          earningsStartFrame: 1,
          hasPoolPositions: false,
          hasMoreIndexedEarnings: false,
          canSettlePoolEarnings: false,
        },
      })),
    };
    expect(payout.value?.amounts.bondEarnings).toBe(20n);
    expect(earnings.isCommitmentLoading).toBe(false);
    expect(earnings.commitmentError).toBe('');
  } finally {
    disposePinia(pinia);
    vi.mocked(getWalletsForArgon).mockReset();
  }
});

it('keeps withdrawal readiness pending through an ambiguous commitment error until its finalized snapshot is published', async () => {
  const db = await createTestDb();
  const pinia = createPinia();
  setActivePinia(pinia);
  const block = {
    blockNumber: 100,
    blockHash: `0x${'11'.repeat(32)}`,
    parentHash: `0x${'10'.repeat(32)}`,
    blockTime: Date.parse('2026-01-01T00:00:00Z'),
    tick: 100,
    frameId: 10,
    author: 'synthetic-miner',
    isFinalized: true,
  };
  const included = { ...block, blockNumber: 101, blockHash: `0x${'22'.repeat(32)}` };
  const watch = new BlockWatch({ events: { on: () => () => undefined } } as unknown as MainchainClients);
  vi.spyOn(watch, 'start').mockResolvedValue(undefined);
  watch.latestHeaders = [block];
  vi.mocked(getMainchainClient).mockResolvedValue({ registry: getOfflineRegistry() } as unknown as ArgonClient);
  const lookup = vi
    .spyOn(TransactionEvents, 'findByExtrinsicHash')
    .mockRejectedValue(new Error('Synthetic archive unavailable'));
  const tracker = new TransactionTracker(Promise.resolve(db), watch);
  tracker.data = reactive(tracker.data) as TransactionTracker['data'];
  vi.mocked(getTransactionTracker).mockReturnValue(tracker);
  const walletData = shallowReactive({
    commitmentSnapshots: new Map<string, AccountCommitmentSnapshot>(),
    commitmentObservation: { blockNumber: 100, blockHash: block.blockHash },
    isCommitmentLoading: false,
    commitmentError: '',
  });
  vi.mocked(getWalletsForArgon, { partial: true, deep: true }).mockReturnValue({
    defaultArgonWallet: { address: 'primary' },
    addresses: ['primary'],
    ownedAddresses: ['primary'],
    data: walletData,
    refreshCommitment: async () => undefined,
  });

  try {
    const record = await db.transactionsTable.insert({
      extrinsicHash: `0x${'44'.repeat(32)}`,
      extrinsicMethodJson: {},
      metadataJson: {},
      extrinsicType: ExtrinsicType.AccountCommitmentSet,
      accountAddress: 'primary',
      submittedAtBlockHeight: 100,
      submittedAtTime: new Date(block.blockTime),
      txNonce: 0,
    });
    await db.transactionStatusHistoryTable.record({
      transactionId: record.id,
      status: TransactionHistoryStatus.InBlock,
      source: TransactionHistorySource.Watch,
      blockHash: included.blockHash,
    });
    await db.transactionsTable.recordSubmissionError(record, new Error('Synthetic inclusion lookup interrupted'));
    await tracker.load();
    const earnings = useEarnings();
    expect(earnings.isCommitmentPending).toBe(true);

    lookup.mockResolvedValue({
      blockNumber: 101,
      blockHash: included.blockHash,
      blockTime: included.blockTime,
      fee: 1n,
      tip: 0n,
      extrinsicIndex: 0,
      extrinsicEvents: [],
    });
    watch.latestHeaders = [included];
    await tracker.getTxAttemptState(tracker.data.txInfos[0], 2);
    expect(tracker.data.txInfos[0].tx.isFinalized).toBe(true);
    expect(earnings.isCommitmentPending).toBe(true);

    walletData.commitmentError = 'Synthetic snapshot refresh interrupted';
    expect(earnings.isCommitmentPending).toBe(true);
    walletData.commitmentObservation = { blockNumber: 101, blockHash: included.blockHash };
    walletData.commitmentError = '';
    expect(earnings.isCommitmentPending).toBe(false);
  } finally {
    lookup.mockRestore();
    await tracker.shutdown();
    watch.destroy();
    disposePinia(pinia);
    await db.close();
  }
});

it.each([ExtrinsicType.VaultCollect, ExtrinsicType.CrosschainTransferApproveCouncil])(
  'keeps account earnings pending in %s and clears the superseded collection error',
  async extrinsicType => {
    const db = await createTestDb();
    const pinia = createPinia();
    setActivePinia(pinia);
    const data = shallowReactive({ txInfos: [] as TransactionInfo[] });
    vi.mocked(getTransactionTracker, { partial: true, deep: true }).mockReturnValue({ data });
    vi.mocked(getWalletsForArgon, { partial: true, deep: true }).mockReturnValue({
      defaultArgonWallet: { address: 'primary' },
      ownedAddresses: ['primary', 'mining'],
      data: { commitmentSnapshots: new Map() },
      refreshCommitment: async () => undefined,
    });
    try {
      const previous = await db.transactionsTable.insert({
        extrinsicHash: `0x${'55'.repeat(32)}`,
        extrinsicMethodJson: {},
        metadataJson: { accounts: ['mining'] },
        extrinsicType: ExtrinsicType.EarningsCollect,
        accountAddress: 'primary',
        submittedAtBlockHeight: 100,
        submittedAtTime: new Date('2026-01-01T00:00:00Z'),
        txNonce: 0,
      });
      await db.transactionsTable.recordSubmissionError(previous, new Error('Synthetic collection rejection'));
      data.txInfos = [
        new TransactionInfo({
          tx: previous,
          txResult: new TxResult({
            signedHash: previous.extrinsicHash,
            method: {},
            accountAddress: 'primary',
            nonce: 0,
            submittedTime: previous.submittedAtTime,
            submittedAtBlockNumber: 100,
          }),
        }),
      ];
      const earnings = useEarnings();
      expect(earnings.collectionError).toBe('Transaction ended with status Error.');

      const combined = await db.transactionsTable.insert({
        ...previous,
        extrinsicHash: `0x${'66'.repeat(32)}`,
        extrinsicType,
        metadataJson: { accounts: ['mining'] },
        txNonce: 1,
      });
      const info = reactive(
        new TransactionInfo({
          tx: combined,
          txResult: new TxResult({
            signedHash: combined.extrinsicHash,
            method: {},
            accountAddress: 'primary',
            nonce: 1,
            submittedTime: combined.submittedAtTime,
            submittedAtBlockNumber: 100,
          }),
        }),
      ) as TransactionInfo;
      const publication = info.createPostProcessor();
      data.txInfos = [data.txInfos[0], info];
      expect(earnings.collectionError).toBe('');
      expect(earnings.pendingCollections.map(info => info.tx.id)).toEqual([combined.id]);

      await db.transactionsTable.markFinalized(info.tx);
      expect(earnings.pendingCollections.map(info => info.tx.id)).toEqual([combined.id]);
      publication.resolve();
      await info.waitForPostProcessing;
      expect(earnings.pendingCollections).toEqual([]);
      expect(earnings.collectionError).toBe('');
    } finally {
      disposePinia(pinia);
      await db.close();
    }
  },
);
