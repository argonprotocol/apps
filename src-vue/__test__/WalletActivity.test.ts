// @vitest-environment vue-client
import { describe, expect, it, vi } from 'vitest';
import { h, shallowReactive, watch } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import {
  MoveFrom,
  MoveTo,
  MoveToken,
  NetworkConfig,
  emptyCollectAmounts,
  createArgonClient,
  type BlockWatch,
  type MainchainClients,
  type RuntimeEvent,
  type RuntimeSystemEventRecord,
  TxResult,
  Currency,
  type IBotApiResponse,
} from '@argonprotocol/apps-core';
import { buildWalletActivity, getRelatedTransactions } from '../lib/WalletActivity.ts';
import {
  decodeTransaction,
  decodeWalletActivity,
  getTransactionReceiptChanges,
  groupConsecutiveTransactionRows,
  getTransactionActivityKey,
  readTransactionNetworkDetails,
  type ITransactionActivityRow,
} from '../lib/TransactionDetails.ts';
import {
  getOfflineRegistry,
  createMiningBidCommitment,
  type ArgonClient as PolkadotArgonClient,
} from '@argonprotocol/mainchain';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import { decorateExtrinsics } from '@polkadot/types/metadata/decorate';
import type { IObservedTransactionRecord } from '../lib/db/ObservedTransactionsTable.ts';
import { createCrosschainTransferProgress } from '../lib/CrosschainTransferProgress.ts';
import { CrosschainInboundTransferStatus } from '../lib/db/CrosschainInboundTransfersTable.ts';
import type { EthereumClient } from '../lib/EthereumClient.ts';
import type { ITransactionMoveMetadata } from '../lib/txs/Balance.transfer.ts';
import { TransactionStatus, ExtrinsicType } from '../lib/db/TransactionsTable.ts';
import type { ITransactionRecord } from '../lib/db/TransactionsTable.ts';
import type { IWalletTransferRecord } from '../lib/db/WalletTransfersTable.ts';
import TransactionsOverlay from '../overlays/TransactionsOverlay.vue';
import WalletTransactionHistory from '../wallets/components/WalletTransactionHistory.vue';
import basicEmitter from '../emitters/basicEmitter.ts';
import { setDbPromise } from '../stores/helpers/dbPromise.ts';
import { useWalletActivity } from '../stores/walletActivity.ts';
import { createTestDb } from './helpers/db.ts';
import { readCollectionReceipts, WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import * as walletStores from '../stores/wallets.ts';
import { botEmitter } from '../lib/Bot.ts';
import { WalletHistoryRecovery } from '../lib/recovery/WalletHistory.ts';
import { getBot } from '../stores/startup.ts';
import { readWalletReceipts } from '../lib/recovery/WalletReceipts.ts';
import {
  BitcoinReleaseKind,
  BitcoinReleaseStatus,
  type IBitcoinReleaseRecord,
} from '../interfaces/IBitcoinReleaseRecord.ts';
import { CrosschainOutboundTransferStatus } from '../lib/db/CrosschainOutboundTransfersTable.ts';
import { createVueTestRenderer, findByTestId, renderedText } from './helpers/vueRenderer.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import { getTransactionTracker } from '../stores/transactions.ts';
import { buildTransactionHistoryCsv } from '../lib/TransactionHistoryCsv.ts';
import {
  BitcoinUtxoSpendStatus,
  BitcoinUtxoStatus,
  type IBitcoinUtxoRecord,
} from '../interfaces/IBitcoinUtxoRecord.ts';

vi.mock('../overlays/OverlayBase.vue', () => ({
  default: {
    props: ['isOpen'],
    setup:
      (props: { isOpen: boolean }, { slots }: { slots: Record<string, () => ReturnType<typeof h>[]> }) =>
      () =>
        props.isOpen ? h('section', slots.default?.()) : null,
  },
}));
vi.mock('../components/InputMenu.vue', () => ({ default: { render: () => null } }));
vi.mock('../components/Tooltip.vue', () => ({
  default: {
    setup:
      (_props: unknown, { slots }: { slots: Record<string, () => ReturnType<typeof h>[]> }) =>
      () =>
        slots.default?.(),
  },
}));
vi.mock('../stores/mainchain.ts', () => ({ getBlockWatch: vi.fn() }));
vi.mock('../stores/startup.ts', () => ({ getBot: vi.fn() }));
vi.mock('../stores/myMiningSeats.ts', () => ({ getMyMiningSeats: () => ({ miningCohorts: [] }) }));
vi.mock('../stores/addressBook.ts', () => ({ getAddressBook: () => ({ getName: () => undefined }) }));
vi.mock('../stores/ethereum.ts', () => ({ createEthereumClient: vi.fn() }));
vi.mock('../stores/bitcoin.ts', () => ({
  getBitcoinLocks: () => ({ utxoTracking: { data: { utxosById: {} } }, releases: { data: { releasesById: {} } } }),
}));
vi.mock('../stores/moveFromEthereum.ts', () => ({ getEthereumMoveTracker: () => ({ data: { recordsById: {} } }) }));
vi.mock('../stores/moveToEthereum.ts', () => ({
  getEthereumOutboundTransferTracker: () => ({ data: { recordsById: {} } }),
}));
vi.mock('../stores/basics.ts', () => ({ useBasics: () => ({ overlayIsOpen: false }) }));
vi.mock('../stores/currency.ts', async () => {
  const { Currency } = await import('@argonprotocol/apps-core');
  const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
  return { getCurrency: () => currency };
});
vi.mock('../stores/wallets.ts', () => ({
  getWalletHistoryRecovery: () => ({
    data: { state: 'ready', completedCount: 0, totalCount: 0, throughBlock: 0, targetBlock: 0, error: '' },
    retry: async () => undefined,
  }),
  getWalletKeys: () => ({}),
  useWallets: () => ({
    on: () => () => undefined,
    argonWallets: { blockWatch: {}, readReceiptHistory: async () => [], readCollectionHistory: async () => [] },
  }),
}));
vi.mock('../stores/transactions.ts', () => ({
  getTransactionTracker: vi.fn(() => ({ data: { readiness: 'ready', txInfos: [], txInfosByType: {} } })),
}));
vi.mock('../stores/pendingTransactions.ts', () => ({
  usePendingTransactions: () => ({
    pendingCount: 0,
    failedCount: 0,
    items: [],
    transferForTransaction: () => undefined,
    needsAcknowledgement: (record: ITransactionRecord) => !record.isFailureAcknowledged,
  }),
}));
vi.mock('../wallets/components/TransactionDetailsPopover.vue', () => ({
  default: {
    setup:
      (_props: unknown, { slots }: { slots: Record<string, () => ReturnType<typeof h>[]> }) =>
      () =>
        h('tr', slots.default?.()),
  },
}));

const walletAddress = '5GrwvaEF5zXb26Fz9rcQpDWSxY4CcdkNAW4rNBWb7xGg';

function createTransfer(overrides: Partial<IWalletTransferRecord> = {}): IWalletTransferRecord {
  return {
    id: 1,
    walletAddress,
    walletName: 'argon',
    amount: 25n,
    currency: 'argon',
    otherParty: '5Other',
    transferType: 'transfer',
    isInternal: false,
    extrinsicIndex: 3,
    microgonsForArgonot: 1n,
    microgonsForUsd: 1n,
    blockNumber: 10,
    blockHash: '0xblock',
    createdAt: new Date('2026-03-20T20:00:00Z'),
    updatedAt: new Date('2026-03-20T20:00:00Z'),
    ...overrides,
  };
}

function createTransaction(overrides: Partial<ITransactionRecord> = {}): ITransactionRecord {
  return {
    id: 1,
    status: TransactionStatus.Submitted,
    extrinsicHash: '0xtx',
    extrinsicMethodJson: {},
    extrinsicType: ExtrinsicType.Transfer,
    metadataJson: {},
    accountAddress: walletAddress,
    submittedAtTime: new Date('2026-03-20T20:00:00Z'),
    submittedAtBlockHeight: 8,
    submissionErrorJson: null,
    txTip: undefined,
    txFeePlusTip: undefined,
    blockHeight: undefined,
    blockHash: undefined,
    blockTime: undefined,
    blockExtrinsicIndex: undefined,
    blockExtrinsicEventsJson: [],
    blockExtrinsicErrorJson: undefined,
    finalizedHeadHeight: undefined,
    finalizedHeadTime: undefined,
    isFinalized: false,
    createdAt: new Date('2026-03-20T20:00:00Z'),
    updatedAt: new Date('2026-03-20T20:00:00Z'),
    ...overrides,
  };
}

function createObservedTransaction(overrides: Partial<IObservedTransactionRecord> = {}): IObservedTransactionRecord {
  return {
    id: 1,
    extrinsicHash: '0xobserved',
    extrinsicHex: '0x00',
    extrinsicMethodJson: { section: 'miningSlot', method: 'bid', args: { bid: '1,250,000' } },
    runtimeVersionJson: { specVersion: 163 },
    accountAddress: walletAddress,
    blockExtrinsicEventsJson: [],
    txFeePlusTip: 1_300n,
    blockHeight: 10,
    blockHash: '0xblock',
    blockTime: new Date('2026-03-20T20:00:00Z'),
    blockExtrinsicIndex: 3,
    ...overrides,
  };
}

describe('WalletActivity', () => {
  it('exports full-precision recorded token amounts and receipt details without account valuation', () => {
    const activities = buildWalletActivity({
      transfers: [
        createTransfer({ id: 1, amount: 9_007_199_254_740_993n }),
        createTransfer({ id: 2, currency: 'argonot', amount: 1_234_567n }),
        createTransfer({ id: 3, amount: 0n }),
      ],
    });
    const deposit: IBitcoinUtxoRecord = {
      id: 4,
      lockId: 1,
      txid: 'synthetic-deposit',
      vout: 0,
      satoshis: 1n,
      network: 'testnet',
      status: BitcoinUtxoStatus.FundingUtxo,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-03-20T20:00:00Z'),
      firstSeenBitcoinHeight: 1,
      createdAt: new Date('2026-03-20T20:00:00Z'),
      updatedAt: new Date('2026-03-20T20:00:00Z'),
    };
    const rows: ITransactionActivityRow[] = [...activities, deposit].map(activity => ({
      key: getTransactionActivityKey(activity),
      activity,
      details: decodeWalletActivity(activity),
    }));
    const csv = buildTransactionHistoryCsv(rows);
    expect(csv).toContain(',9007199254.740993,');
    expect(csv).toContain(',1.234567,');
    expect(csv).toContain(',0.00000001,');
    expect(csv).toContain(',0,');
    expect(csv).toContain('2026-03-20T20:00:00.000Z');
    expect(csv).toContain('Bitcoin amount: 0.00000001 BTC');
    expect(csv).not.toContain('Account Value');
    expect(csv).toContain('"Category"');
    expect(csv).toContain('"Raw events (JSON)"');
    const event = {
      section: 'balances',
      method: 'Transfer',
      data: { from: walletAddress, to: '5Recipient', amount: 5n },
    } as const;
    const [recorded] = buildWalletActivity({
      transfers: [],
      transactions: [createTransaction({ blockExtrinsicEventsJson: [{ event }] })],
    });
    const recordedCsv = buildTransactionHistoryCsv([
      { key: recorded.id, activity: recorded, details: decodeWalletActivity(recorded) },
    ]);
    expect(recordedCsv).toContain('""section"":""balances""');
    expect(recordedCsv).toContain('""amount"":""5n""');

    const named = { ...rows[0], details: { ...rows[0].details, title: '=Recipient, "quoted"' } };
    expect(buildTransactionHistoryCsv([named])).toContain('"\'=Recipient, ""quoted"""');
  });

  it('decodes explicit mining ceilings from saved proxy batches without including fees', () => {
    const registry = getOfflineRegistry();
    const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
    const tx = decorateExtrinsics(registry, metadata.asLatest, metadata.version);
    const keys = { grandpa: new Uint8Array(32).fill(1), blockSealAuthority: new Uint8Array(32).fill(2) };
    const bid = tx.miningSlot.bid(1_250_000n, keys, null, null, null);
    const higherBid = tx.miningSlot.bid(2_000_000n, keys, null, null, null);
    const batch = tx.utility.batch([bid, higherBid]);
    const call = tx.proxy.proxy(new Uint8Array(32).fill(3), null, batch);
    const observed = createObservedTransaction({ extrinsicMethodJson: call.toHuman() });
    const [activity] = buildWalletActivity({ transfers: [], observedTransactions: [observed] });
    const details = decodeWalletActivity(activity);
    expect(details).toMatchObject({
      title: 'Mining bid',
      amountLabel: 'Bid maximum per seat',
      category: 'mining',
      amounts: { ARGN: 1_250_000n },
      amountRanges: { ARGN: { minimum: 1_250_000n, maximum: 2_000_000n } },
    });
    const csv = buildTransactionHistoryCsv([{ key: activity.id, activity, details }]);
    expect(csv).toContain('"Bid maximum per seat"');
    expect(csv).toContain(',1.25,2,');
    expect(getTransactionReceiptChanges(activity, details)).toMatchObject([
      { token: MoveToken.ARGN, label: 'Bid maximum per seat', amount: 1_250_000n, separateFee: 1_300n },
    ]);

    const limit = tx.miningSlot.bidMax(3_500_000n, null, null, 11);
    const [limitActivity] = buildWalletActivity({
      transfers: [],
      observedTransactions: [{ ...observed, extrinsicMethodJson: limit.toHuman() }],
    });
    expect(decodeWalletActivity(limitActivity)).toMatchObject({
      title: 'Mining bid',
      amountLabel: 'Bid maximum per seat',
      amountRanges: { ARGN: { minimum: 3_500_000n, maximum: 3_500_000n } },
    });
    const bidHistory = [bid, limit, higherBid, tx.miningSlot.bidMax(5_000_000n, null, null, 11)].map((entry, index) =>
      createObservedTransaction({
        id: index + 1,
        extrinsicHash: `0xmining${index}`,
        blockExtrinsicIndex: 4 - index,
        extrinsicMethodJson: entry.toHuman(),
      }),
    );
    const bidActivities = buildWalletActivity({ transfers: [], observedTransactions: bidHistory });
    const stacks = groupConsecutiveTransactionRows(
      bidActivities.map(entry => ({ key: entry.id, activity: entry, details: decodeWalletActivity(entry) })),
    );
    expect(stacks).toHaveLength(1);
    expect(stacks[0].rows).toHaveLength(4);
    expect(stacks[0].amountRanges).toEqual({ ARGN: { minimum: 1_250_000n, maximum: 5_000_000n } });
    expect(stacks[0].argonFees).toBe(5_200n);

    const mixed = tx.utility.batch([bid, tx.system.remark('0x')]);
    const [mixedActivity] = buildWalletActivity({
      transfers: [],
      observedTransactions: [{ ...observed, extrinsicMethodJson: mixed.toHuman() }],
    });
    expect(decodeWalletActivity(mixedActivity).amounts).toEqual({});
  });

  it('shows one verified bid intent with its revealed ceiling and every recorded execution fee', () => {
    const registry = getOfflineRegistry();
    const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
    const tx = decorateExtrinsics(registry, metadata.asLatest, metadata.version);
    const client = createArgonClient({
      registry,
      tx,
      genesisHash: registry.createType('Hash', '0x' + '11'.repeat(32)),
    } as unknown as PolkadotArgonClient);
    const funding = registry.createType('AccountId32', '0x' + '22'.repeat(32)).toString();
    const miner = registry.createType('AccountId32', '0x' + '33'.repeat(32)).toString();
    const keys = registry.createType(registry.createLookupType(tx.miningSlot.bid.meta.fields[1].type), {
      grandpa: '0x' + '44'.repeat(32),
      blockSealAuthority: '0x' + '55'.repeat(32),
    });
    const range = {
      targetFrameId: 11n,
      fundingAccount: funding,
      miningAccount: miner,
      bid: 0n,
      max: 3_500_000n,
      keys: keys.toU8a(),
      salt: new Uint8Array(32).fill(6),
    };
    const proof = createMiningBidCommitment(client.raw, range);
    const openingCall = tx.proxy.proxy(
      funding,
      null,
      tx.utility.batch([tx.miningSlot.bid(0n, keys, miner, null, proof.maxHash)]),
    );
    const revealCall = tx.proxy.proxy(
      funding,
      null,
      tx.utility.batch([tx.miningSlot.bidMax(range.max, proof.salt, miner, 11)]),
    );
    const opening = createObservedTransaction({
      extrinsicMethodJson: openingCall.toHuman(),
      blockExtrinsicEventsJson: [
        {
          eventIndex: 1,
          event: { section: 'miningSlot', method: 'BidCommitted', data: { accountId: miner, targetFrameId: 11 } },
        },
      ],
    });
    const reveal = createObservedTransaction({
      id: 2,
      extrinsicHash: '0xrevealed',
      blockHeight: 11,
      blockHash: '0xnext',
      extrinsicMethodJson: revealCall.toHuman(),
      blockExtrinsicEventsJson: [
        { eventIndex: 1, event: { section: 'miningSlot', method: 'BidRevealed', data: { accountId: miner } } },
      ],
    });
    const items = buildWalletActivity({
      transfers: [],
      observedTransactions: [reveal, opening],
      miningBidClient: client,
    });
    expect(items).toHaveLength(1);
    expect(items[0].observedTransactions).toEqual([opening, reveal]);
    expect(decodeWalletActivity(items[0])).toMatchObject({
      title: 'Mining bid',
      miningFrameId: 11,
      amounts: { ARGN: 3_500_000n },
    });
    expect(getTransactionReceiptChanges(items[0], decodeWalletActivity(items[0]))).toMatchObject([
      { amount: 3_500_000n, separateFee: 2_600n },
    ]);
    expect(
      decodeWalletActivity(buildWalletActivity({ transfers: [], observedTransactions: [opening] })[0]).amounts,
    ).toEqual({});

    const differentProof = createMiningBidCommitment(client.raw, { ...range, max: 4_000_000n });
    const differentReveal = {
      ...reveal,
      extrinsicMethodJson: tx.proxy
        .proxy(funding, null, tx.utility.batch([tx.miningSlot.bidMax(4_000_000n, differentProof.salt, miner, 11)]))
        .toHuman(),
    };
    expect(
      buildWalletActivity({ transfers: [], observedTransactions: [opening, differentReveal], miningBidClient: client }),
    ).toHaveLength(2);
    const failedReveal = { ...reveal, blockExtrinsicErrorJson: { message: 'Synthetic partial batch error.' } };
    const failed = buildWalletActivity({
      transfers: [],
      observedTransactions: [opening, failedReveal],
      miningBidClient: client,
    });
    expect(failed).toHaveLength(2);
    expect(failed.some(item => decodeWalletActivity(item).status === 'Failed')).toBe(true);

    const proxyFailure = {
      ...reveal,
      blockExtrinsicEventsJson: [
        {
          eventIndex: 1,
          event: {
            section: 'proxy' as const,
            method: 'ProxyExecuted' as const,
            data: { result: { type: 'Err' as const, value: { type: 'BadOrigin' as const, value: null } } },
          },
        },
      ],
    };
    const failedProxyItems = buildWalletActivity({
      transfers: [],
      observedTransactions: [opening, proxyFailure],
      miningBidClient: client,
    });
    const failedProxyRows = failedProxyItems.map(activity => ({
      key: activity.id,
      activity,
      details: decodeWalletActivity(activity),
    }));
    expect(failedProxyRows.some(row => row.details.status === 'Failed')).toBe(true);
    expect(groupConsecutiveTransactionRows(failedProxyRows)).toHaveLength(2);

    const explicitOpening = {
      ...opening,
      extrinsicMethodJson: tx.proxy
        .proxy(funding, null, tx.utility.batch([tx.miningSlot.bid(0n, keys, miner, 11, proof.maxHash)]))
        .toHuman(),
      blockExtrinsicEventsJson: [],
    };
    const retainedReveal = { ...reveal, blockExtrinsicEventsJson: [] };
    const withoutEvents = buildWalletActivity({
      transfers: [],
      observedTransactions: [explicitOpening, retainedReveal],
      miningBidClient: client,
    });
    expect(withoutEvents).toHaveLength(1);
    expect(decodeWalletActivity(withoutEvents[0]).amounts).toEqual({ ARGN: 3_500_000n });

    const retry = { ...opening, id: 3, extrinsicHash: '0xretry', blockHeight: 12, blockHash: '0xretry-block' };
    const repeated = buildWalletActivity({
      transfers: [],
      observedTransactions: [opening, reveal, retry],
      miningBidClient: client,
    });
    expect(repeated).toHaveLength(1);
    expect(repeated[0].observedTransactions).toHaveLength(3);
    expect(getTransactionReceiptChanges(repeated[0], decodeWalletActivity(repeated[0]))[0].separateFee).toBe(3_900n);

    const otherMiner = registry.createType('AccountId32', '0x' + '66'.repeat(32)).toString();
    const otherProof = createMiningBidCommitment(client.raw, {
      ...range,
      miningAccount: otherMiner,
      max: 7_000_000n,
      salt: new Uint8Array(32).fill(33),
    });
    const batchedOpening = {
      ...opening,
      extrinsicMethodJson: tx.proxy
        .proxy(
          funding,
          null,
          tx.utility.batch([
            tx.miningSlot.bid(0n, keys, miner, 11, proof.maxHash),
            tx.miningSlot.bid(0n, keys, otherMiner, 11, otherProof.maxHash),
          ]),
        )
        .toHuman(),
    };
    const otherReveal = {
      ...reveal,
      id: 4,
      extrinsicHash: '0xotherReveal',
      blockHeight: 13,
      blockHash: '0xother-reveal-block',
      extrinsicMethodJson: tx.proxy
        .proxy(funding, null, tx.utility.batch([tx.miningSlot.bidMax(7_000_000n, otherProof.salt, otherMiner, 11)]))
        .toHuman(),
    };
    const splitReveals = buildWalletActivity({
      transfers: [],
      observedTransactions: [batchedOpening, reveal, otherReveal],
      miningBidClient: client,
    });
    expect(splitReveals).toHaveLength(1);
    expect(splitReveals[0].observedTransactions).toHaveLength(3);
    expect(decodeWalletActivity(splitReveals[0]).amountRanges).toEqual({
      ARGN: { minimum: 3_500_000n, maximum: 7_000_000n },
    });
    expect(getTransactionReceiptChanges(splitReveals[0], decodeWalletActivity(splitReveals[0]))[0].separateFee).toBe(
      3_900n,
    );

    const partiallyMatchedReveal = {
      ...reveal,
      extrinsicMethodJson: tx.proxy
        .proxy(
          funding,
          null,
          tx.utility.batch([
            tx.miningSlot.bidMax(range.max, proof.salt, miner, 11),
            tx.miningSlot.bidMax(7_000_000n, otherProof.salt, otherMiner, 11),
          ]),
        )
        .toHuman(),
    };
    const incompleteHistory = buildWalletActivity({
      transfers: [],
      observedTransactions: [opening, partiallyMatchedReveal],
      miningBidClient: client,
    });
    expect(incompleteHistory).toHaveLength(2);
    expect(incompleteHistory.every(item => item.observedTransactions?.length === 1)).toBe(true);
  });

  it('stacks adjacent completed actions with bid ranges while keeping pending work and failures visible', () => {
    const observations = [1_250_000n, 2_000_000n, 1_500_000n, 2_500_000n, 2_750_000n].map((price, index) =>
      createObservedTransaction({
        id: index + 1,
        extrinsicHash: `0xbid${index}`,
        blockExtrinsicIndex: 5 - index,
        extrinsicMethodJson: { section: 'miningSlot', method: 'bid', args: { bid: price.toString() } },
        blockTime: new Date(Date.UTC(2026, 2, 20, 20, 5 - index)),
      }),
    );
    observations[2].blockExtrinsicErrorJson = { message: 'Synthetic rejected bid.' };
    const activities = buildWalletActivity({ transfers: [], observedTransactions: observations });
    const rows: ITransactionActivityRow[] = activities.map(activity => ({
      key: activity.id,
      activity,
      details: decodeWalletActivity(activity),
    }));
    const [pendingActivity] = buildWalletActivity({
      transfers: [],
      transactions: [createTransaction({ extrinsicType: ExtrinsicType.OperationalClaimRewards })],
    });
    rows[3] = { key: pendingActivity.id, activity: pendingActivity, details: decodeWalletActivity(pendingActivity) };
    const groups = groupConsecutiveTransactionRows(rows);
    expect(groups.map(group => group.rows.map(row => row.key))).toEqual([
      ['observed:1', 'observed:2'],
      ['observed:3'],
      ['transaction:1'],
      ['observed:5'],
    ]);
    expect(groups[0].amountRanges).toEqual({ ARGN: { minimum: 1_250_000n, maximum: 2_000_000n } });
    expect(groups[0].argonFees).toBe(2_600n);
    expect(groups[0].feesAreComplete).toBe(true);
    expect(groups.flatMap(group => group.rows.map(row => row.activity))).toEqual(rows.map(row => row.activity));

    const newerBid = { ...rows[0], key: 'observed:new' };
    expect(groupConsecutiveTransactionRows([newerBid, ...rows])[0].key).toBe(groups[0].key);
  });

  it('keeps distinct gateway credits and counts their shared execution fee once', () => {
    const observation = createObservedTransaction({
      extrinsicMethodJson: { section: 'balances', method: 'transferKeepAlive' },
      txFeePlusTip: 5n,
    });
    const activities = buildWalletActivity({
      transfers: [
        createTransfer({ id: 1, amount: 25n, transferType: 'tokenGateway', gatewayActivityNonce: 1n }),
        createTransfer({ id: 2, amount: 50n, transferType: 'tokenGateway', gatewayActivityNonce: 2n }),
      ],
      observedTransactions: [observation],
    });
    const groups = groupConsecutiveTransactionRows(
      activities.map(activity => ({ key: activity.id, activity, details: decodeWalletActivity(activity) })),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].rows).toHaveLength(2);
    expect(groups[0].amountRanges).toEqual({ ARGN: { minimum: 75n, maximum: 75n } });
    expect(groups[0].argonFees).toBe(5n);
    expect(groups[0].rows.map(row => row.details.amounts.ARGN)).toEqual([50n, 25n]);

    // Restored workflows can have an observed execution without a local submission.
    for (const activity of activities) {
      activity.source = 'workflow';
      activity.transactions = [];
    }
    const recovered = groupConsecutiveTransactionRows(
      activities.map(activity => ({ key: activity.id, activity, details: decodeWalletActivity(activity) })),
    );
    expect(recovered[0].argonFees).toBe(5n);
    expect(recovered[0].feesAreComplete).toBe(true);
    delete activities[0].observedTransaction;
    activities[0].observedTransactions = [];
    expect(
      groupConsecutiveTransactionRows(
        activities.map(activity => ({ key: activity.id, activity, details: decodeWalletActivity(activity) })),
      )[0].feesAreComplete,
    ).toBe(false);
  });

  it('sums recorded Bitcoin mint credits without replacing their individual history', () => {
    const activities = buildWalletActivity({
      transfers: [],
      receipts: [10_000_000n, 25_000_000n].map((amount, index) => ({
        blockHash: `0xmint${index}`,
        blockNumber: 20 + index,
        blockTime: new Date('2026-03-20T20:00:00Z'),
        eventIndex: index,
        entryIndex: 0,
        recipient: walletAddress,
        currency: 'argon' as const,
        amount,
        source: 'bitcoinMint' as const,
      })),
    });
    const stacks = groupConsecutiveTransactionRows(
      activities.map(activity => ({
        key: activity.id,
        activity,
        details: decodeWalletActivity(activity),
      })),
    );
    expect(stacks).toHaveLength(1);
    expect(stacks[0].amountRanges).toEqual({ ARGN: { minimum: 35_000_000n, maximum: 35_000_000n } });
    expect(stacks[0].rows.map(row => row.details.amounts.ARGN)).toEqual([25_000_000n, 10_000_000n]);
  });

  it('shows a published auction average and seats once without attributing them to every bid intent', () => {
    const records = [11, 11, 0, 11, 12].map((frame, index) =>
      createObservedTransaction({
        id: index + 1,
        extrinsicHash: `0xauction${index}`,
        blockHeight: 30 - index,
        extrinsicMethodJson: frame
          ? {
              section: 'miningSlot',
              method: 'bidMax',
              args: { max: '4,000,000', salt: null, target_frame_id: String(frame) },
            }
          : { section: 'bootstrap', method: 'setEndpoint' },
      }),
    );
    const activities = buildWalletActivity({ transfers: [], observedTransactions: records });
    const result = { id: 11, seatCountWon: 4, microgonsBidPerSeat: 2_000_000n };
    const stacks = groupConsecutiveTransactionRows(
      activities.map(activity => ({ key: activity.id, activity, details: decodeWalletActivity(activity) })),
      [result],
    );
    expect(stacks.map(stack => stack.rows.length)).toEqual([2, 1, 2]);
    expect(stacks[0].miningResult).toEqual(result);
    expect(stacks.slice(1).every(stack => !stack.miningResult)).toBe(true);
    expect(stacks[0].rows.every(row => row.details.amounts.ARGN === 4_000_000n)).toBe(true);

    const unknownFrame = {
      ...records[0],
      id: 6,
      extrinsicHash: '0xunknownFrame',
      blockHeight: 31,
      extrinsicMethodJson: { section: 'miningSlot', method: 'bid', args: { bid: '1,000,000' } },
    };
    const gaps = buildWalletActivity({ transfers: [], observedTransactions: [unknownFrame, records[0], records[4]] });
    const gapStacks = groupConsecutiveTransactionRows(
      gaps.map(activity => ({ key: activity.id, activity, details: decodeWalletActivity(activity) })),
      [result],
    );
    expect(gapStacks.map(stack => stack.rows.length)).toEqual([3]);
    expect(gapStacks.every(stack => !stack.miningResult)).toBe(true);
  });

  it('stacks consecutive mining bids across auction frames without replacing their maxima with auction results', () => {
    const observations = [11, 12, 13, 14, 15, 16].map((frame, index) =>
      createObservedTransaction({
        id: index + 1,
        extrinsicHash: `0xsuccessiveAuction${index}`,
        blockHeight: 30 - index,
        extrinsicMethodJson: {
          section: 'miningSlot',
          method: 'bidMax',
          args: { max: String(1_000_000 + index * 250_000), salt: null, target_frame_id: String(frame) },
        },
      }),
    );
    const activities = buildWalletActivity({ transfers: [], observedTransactions: observations });
    const rows = activities.map(activity => ({ key: activity.id, activity, details: decodeWalletActivity(activity) }));
    const results = [14, 15, 16].map(id => ({ id, seatCountWon: 1, microgonsBidPerSeat: 500_000n }));
    const stacks = groupConsecutiveTransactionRows(rows, results);
    expect(stacks).toHaveLength(1);
    expect(stacks[0].rows).toEqual(rows);
    expect(stacks[0].amountRanges).toEqual({ ARGN: { minimum: 1_000_000n, maximum: 2_250_000n } });
    expect(stacks[0].miningResult).toBeUndefined();
    expect(stacks[0].rows.map(row => row.details.miningFrameId)).toEqual([11, 12, 13, 14, 15, 16]);
    expect(stacks[0].rows.map(row => row.details.amounts.ARGN)).toEqual([
      1_000_000n,
      1_250_000n,
      1_500_000n,
      1_750_000n,
      2_000_000n,
      2_250_000n,
    ]);
  });

  it('recovers missing bridge context and associates fees with the exact gateway nonce', async () => {
    const db = await createTestDb();
    const network = NetworkConfig.networkName;
    NetworkConfig.setNetwork('testnet');
    const hashes = [`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`] as const;
    const events: RuntimeEvent[] = [
      ...[0n, 1n].map(gatewayActivityNonce => ({
        section: 'crosschainTransfer' as const,
        method: 'TransferToArgonSettled' as const,
        data: {
          sourceChain: { type: 'Ethereum' as const },
          transfer: {
            gatewayActivityNonce,
            from: '0xsender',
            to: walletAddress,
            amount: 25n,
            asset: { type: 'Argon' as const },
          },
        },
      })),
      {
        section: 'transactionPayment',
        method: 'TransactionFeePaid',
        data: { who: walletAddress, actualFee: 12n, tip: 2n },
      },
    ];
    const blockWatch = {
      getEventsWithSpec: async () => ({
        events: events.map(event => ({ event, phase: { type: 'ApplyExtrinsic', value: 3 } })),
      }),
    } as unknown as BlockWatch;
    let receiptUnavailable = true;
    const ethereumClient = {
      publicClient: {
        getTransactionReceipt: async () => {
          if (receiptUnavailable) throw new Error('Ethereum RPC unavailable');
          return { gasUsed: 21_000n, effectiveGasPrice: 3n };
        },
      },
    } as unknown as EthereumClient;
    try {
      for (const [index, gatewayActivityNonce] of [0n, 1n].entries()) {
        await db.crosschainInboundTransfersTable.upsert({
          id: `synthetic-inbound-${index}`,
          sourceChain: 'Ethereum',
          token: MoveToken.ARGN,
          amountBaseUnits: 25_000_000_000_000n,
          argonDestinationAddress: walletAddress,
          sourceTxHash: hashes[index],
          gatewayActivityNonce,
          status: CrosschainInboundTransferStatus.ArgonFinalized,
          progressJson: createCrosschainTransferProgress(['Ethereum', 'Argon']),
        });
      }
      const [activity] = buildWalletActivity({
        transfers: [createTransfer({ transferType: 'ethereum', gatewayActivityNonce: 0n })],
        transactions: [
          createTransaction({
            extrinsicType: ExtrinsicType.CrosschainTransferProve,
            blockHash: '0xblock',
            blockHeight: 10,
            blockExtrinsicIndex: 3,
            blockExtrinsicEventsJson: [{ event: events[2] }],
          }),
        ],
      });
      const unavailable = await readTransactionNetworkDetails(activity, { db, blockWatch, ethereumClient });
      expect(unavailable.argonFee).toMatchObject({ actualFee: 12n, tip: 2n });
      expect(unavailable.argonFeeIsShared).toBe(true);
      expect(unavailable.ethereumFees.size).toBe(0);
      expect(unavailable.errors).toContain('An Ethereum transaction fee could not be loaded.');
      receiptUnavailable = false;
      const details = await readTransactionNetworkDetails(activity, { db, blockWatch, ethereumClient }, unavailable);
      expect([...details.ethereumFees]).toEqual([[hashes[0], 63_000n]]);
      expect(details.links).toContainEqual({ network: 'Argon', url: 'https://argon.statescan.io/#/extrinsics/10-3' });
      expect(details.links.some(link => link.network === 'Ethereum' && link.url.endsWith(hashes[0]))).toBe(true);
      expect(details.links.some(link => link.url.endsWith(hashes[1]))).toBe(false);
      expect(details.errors).toEqual([]);
    } finally {
      NetworkConfig.networkName = network;
      await db.close();
    }
  });

  it('shows vault capital from its own creation receipts', () => {
    const transaction = createTransaction({
      extrinsicType: ExtrinsicType.VaultCreate,
      isFinalized: true,
      blockExtrinsicEventsJson: [
        {
          event: {
            section: 'vaults',
            method: 'VaultCreated',
            data: { vaultId: 7, securitization: 500_000_000n, operatorAccountId: walletAddress, openedTick: 1 },
          },
        },
        {
          event: {
            section: 'vaults',
            method: 'ArgonotSecuritizationSet',
            data: { vaultId: 8, amount: 999n, operatorAccountId: walletAddress },
          },
        },
        {
          event: {
            section: 'vaults',
            method: 'ArgonotSecuritizationSet',
            data: { vaultId: 7, amount: 20_000_000n, operatorAccountId: walletAddress },
          },
        },
      ],
    });
    expect(decodeTransaction(transaction)).toMatchObject({
      amountLabel: 'Vault capital',
      amounts: { ARGN: 500_000_000n, ARGNOT: 20_000_000n },
    });
    transaction.blockExtrinsicEventsJson = [];
    expect(decodeTransaction(transaction).amounts).toEqual({});
    transaction.blockExtrinsicEventsJson = [{ raw: '0x0000', human: {} }];
    expect(decodeTransaction(transaction).amounts).toEqual({});
  });

  it('describes guarantee setup without presenting requested Bitcoin coverage as a transfer', () => {
    const transaction = createTransaction({
      extrinsicType: ExtrinsicType.BitcoinRequestLock,
      metadataJson: { bitcoin: { uuid: 'synthetic-guarantee', vaultId: 7, satoshis: 250_000n } },
      txFeePlusTip: 1_300n,
    });
    expect(decodeTransaction(transaction)).toMatchObject({
      title: 'Create cosigner guarantee',
      amountLabel: 'Bitcoin covered',
      amounts: { BTC: 250_000n },
    });
    transaction.isFinalized = true;
    transaction.status = TransactionStatus.Finalized;
    const [activity] = buildWalletActivity({ transfers: [], transactions: [transaction] });
    expect(decodeWalletActivity(activity)).toMatchObject({
      title: 'Cosigner guarantee created',
      amountLabel: 'Bitcoin covered',
      amounts: { BTC: 250_000n },
    });
    expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token: MoveToken.BTC, label: 'Bitcoin covered', amount: 250_000n }),
        expect.objectContaining({ token: MoveToken.ARGN, separateFee: 1_300n }),
      ]),
    );
  });

  it('shows the replacement amount through pending and finalized Liquid close action rows', () => {
    const first = createTransaction({
      id: 1,
      extrinsicType: ExtrinsicType.BitcoinLiquidClose,
      status: TransactionStatus.TimedOutWaitingForBlock,
      isFinalized: false,
      followOnTxId: 2,
      metadataJson: { liquidId: 4, fissionIds: [3], redemptionAmount: 2_000_000n },
    });
    const replacement = createTransaction({
      id: 2,
      extrinsicType: ExtrinsicType.BitcoinLiquidClose,
      replacesTxId: first.id,
      status: TransactionStatus.Submitted,
      isFinalized: false,
      metadataJson: { liquidId: 4, fissionIds: [3], redemptionAmount: 4_000_000n },
    });
    const transactions = [first, replacement];
    const [activity] = buildWalletActivity({ transfers: [], transactions: [first] });
    const action = { ...activity, transactions: getRelatedTransactions(first, transactions) };
    expect(decodeWalletActivity(action)).toMatchObject({
      status: 'Pending',
      amounts: { ARGN: 4_000_000n },
      amountsAreRequested: true,
    });

    replacement.status = TransactionStatus.Finalized;
    replacement.isFinalized = true;
    replacement.blockExtrinsicEventsJson = [
      {
        event: {
          section: 'bitcoinFissions',
          method: 'FissionClosed',
          data: { accountId: walletAddress, fissionId: 3, redemptionAmount: 3_000_000n },
        },
      },
    ];
    expect(decodeWalletActivity(action)).toMatchObject({
      status: 'Finalized',
      amounts: { ARGN: 3_000_000n },
      amountsAreRequested: false,
    });
    expect(decodeTransaction(first).amounts).toEqual({ ARGN: 2_000_000n });
  });

  it('shows only the assets submitted by each allocation leg', () => {
    const legs = [
      { moveFrom: MoveFrom.DefaultArgon, moveTo: MoveTo.MiningBot, assetsToMove: { ARGN: 25n } },
      { moveFrom: MoveFrom.MiningBot, moveTo: MoveTo.DefaultArgon, assetsToMove: { ARGNOT: 50n } },
    ] satisfies NonNullable<ITransactionMoveMetadata['allocationChange']>['legs'];
    const transactions = legs.map((leg, index) =>
      createTransaction({
        id: index + 1,
        metadataJson: {
          ...leg,
          allocationChange: {
            id: 'synthetic-allocation',
            targetMicrogons: 25n,
            targetMicronots: 50n,
            legIndex: index,
            legs,
          },
        } satisfies ITransactionMoveMetadata,
      }),
    );
    const items = buildWalletActivity({ transfers: [], transactions });
    expect(decodeWalletActivity(items.find(item => item.transaction?.id === 1)!).amounts).toEqual({ ARGN: 25n });
    expect(decodeWalletActivity(items.find(item => item.transaction?.id === 2)!).amounts).toEqual({ ARGNOT: 50n });
    const primary = items.find(item => item.transaction?.id === 1)!;
    const action = { ...primary, transactions, amount: 25n, currency: 'argon' as const };
    expect(decodeWalletActivity(action).amounts).toEqual({ ARGN: 25n, ARGNOT: 50n });
    expect(decodeWalletActivity({ ...action, transactions: [transactions[0]] }).amounts).toEqual({ ARGN: 25n });

    const replaced = { ...transactions[1], id: 3, replacesTxId: transactions[1].id };
    expect(decodeWalletActivity({ ...action, transactions: [...transactions, replaced] }).amounts).toEqual({
      ARGN: 25n,
      ARGNOT: 50n,
    });
  });
  it('retains finalized actions without monetary effects and keeps linked attempts inspectable', () => {
    const first = createTransaction({
      id: 1,
      extrinsicType: ExtrinsicType.OperationalSetProfileName,
      isFinalized: true,
      status: TransactionStatus.Finalized,
      followOnTxId: 2,
      txFeePlusTip: undefined,
    });
    const next = createTransaction({
      id: 2,
      extrinsicType: ExtrinsicType.OperationalSetProfileName,
      isFinalized: true,
      status: TransactionStatus.Finalized,
      txFeePlusTip: undefined,
    });
    const items = buildWalletActivity({ transfers: [], transactions: [first, next] });
    expect(items.map(item => item.transaction?.id).sort()).toEqual([1, 2]);
    expect(getRelatedTransactions(first, [first, next]).map(record => record.id)).toEqual([1, 2]);
    expect(decodeTransaction(first).title).toBe('Operational profile updated');
  });
  it('links a persisted transfer to its submitted transaction', () => {
    const [activity] = buildWalletActivity({
      transfers: [createTransfer()],
      transactions: [
        createTransaction({
          status: TransactionStatus.Finalized,
          blockHeight: 10,
          blockHash: '0xblock',
          blockExtrinsicIndex: 3,
          isFinalized: true,
          metadataJson: { assetsToMove: { ARGN: 100n } },
        }),
      ],
    });

    expect(activity.source).toBe('walletTransfer');
    expect(activity.activityType).toBe('transfer');
    expect(activity.amount).toBe(25n);
    expect(activity.transaction?.id).toBe(1);
    expect(decodeWalletActivity(activity)).toMatchObject({ amounts: { ARGN: 25n }, amountsAreRequested: false });
  });

  it('keeps pending submitted transactions without matching transfers', () => {
    const [activity] = buildWalletActivity({ transfers: [], transactions: [createTransaction()] });

    expect(activity.source).toBe('submittedTransaction');
    expect(activity.blockNumber).toBe(8);
    expect(activity.isFinalized).toBe(false);
  });

  it('preserves the amount from direct submitted transfers', () => {
    const transaction = createTransaction({
      status: TransactionStatus.Error,
      metadataJson: {
        moveFrom: 'HoldingArgon',
        moveTo: 'Mining',
        amount: 25_704_390_000n,
      },
    });

    const [activity] = buildWalletActivity({ transfers: [], transactions: [transaction] });

    expect(activity.amount).toBe(25_704_390_000n);
    expect(activity.currency).toBe('argon');
    expect(decodeWalletActivity(activity)).toMatchObject({
      amounts: { ARGN: 25_704_390_000n },
      amountsAreRequested: true,
      status: 'Failed',
    });
  });

  it.each([
    { data: { vaultId: 7, collectedRevenueMicrogons: 0n, grossRevenueMicrogons: 40n }, paid: 0n, isFinalized: true },
    { data: { vaultId: 7, revenue: 35n }, paid: 35n, isFinalized: true },
    {
      data: { vaultId: 7, collectedRevenueMicrogons: 20n, grossRevenueMicrogons: 40n },
      paid: undefined,
      isFinalized: false,
    },
  ])('shows $paid for a vault receipt with finalization $isFinalized', ({ data, paid, isFinalized }) => {
    const event = { section: 'vaults', method: 'VaultCollected', data } satisfies RuntimeEvent;
    const [activity] = buildWalletActivity({
      transfers: [createTransfer()],
      transactions: [
        createTransaction({
          extrinsicType: ExtrinsicType.VaultCollect,
          status: isFinalized ? TransactionStatus.Finalized : TransactionStatus.Error,
          isFinalized,
          blockHash: '0xblock',
          blockExtrinsicIndex: 3,
          metadataJson: { vaultId: 7, actionType: 'collectRevenue', expectedCollectRevenue: 40n },
          blockExtrinsicEventsJson: [{ event }],
        }),
      ],
    });

    expect(activity.amount).toBe(paid);
  });

  it('uses recorded vault history for an older receipt and shows an estimate while awaiting a receipt', () => {
    const pending = createTransaction({
      extrinsicType: ExtrinsicType.VaultCollect,
      metadataJson: { vaultId: 7, actionType: 'collectRevenue', expectedCollectRevenue: 40n },
    });
    const finalized = createTransaction({
      ...pending,
      status: TransactionStatus.Finalized,
      isFinalized: true,
      blockHash: '0xblock',
      blockExtrinsicIndex: 3,
      blockExtrinsicEventsJson: [{ raw: '0x001122' }],
    });
    const payment = {
      id: 1,
      source: 'vaultCollect' as const,
      blockNumber: 10,
      blockHash: '0xblock',
      extrinsicIndex: 3,
      amount: 32n,
      createdAt: finalized.createdAt,
      updatedAt: finalized.updatedAt,
    };

    expect(buildWalletActivity({ transfers: [], transactions: [pending] })[0].amount).toBe(40n);
    expect(buildWalletActivity({ transfers: [], transactions: [finalized] })[0].amount).toBeUndefined();
    expect(
      buildWalletActivity({
        transfers: [],
        transactions: [finalized],
        vaultRevenueEvents: [
          payment,
          { ...payment, id: 2, blockHash: '0xother', amount: 54n },
          { ...payment, id: 3, extrinsicIndex: 4, amount: 75n },
        ],
      })[0].amount,
    ).toBe(32n);
  });

  it('updates inline and full-history vault rows when a payment finalizes or a submission expires', async () => {
    setActivePinia(createPinia());
    const db = await createTestDb();
    const { renderer, root } = createVueTestRenderer();
    const tracker = new TransactionTracker(Promise.resolve(db), {} as BlockWatch);
    tracker.data = shallowReactive(tracker.data);
    vi.mocked(getTransactionTracker).mockReturnValueOnce(tracker);
    const app = renderer.createApp({
      render: () =>
        h('div', [
          h('div', { 'data-testid': 'full-history' }, [h(TransactionsOverlay)]),
          h('div', { 'data-testid': 'inline-history' }, [h(WalletTransactionHistory, { compact: true })]),
        ]),
    });
    setDbPromise(Promise.resolve(db));
    try {
      app.mount(root);
      const submission = {
        extrinsicHash: '0x1234',
        extrinsicMethodJson: { section: 'treasuryPositions', method: 'collect' },
        extrinsicType: ExtrinsicType.VaultCollect,
        accountAddress: walletAddress,
        metadataJson: { vaultId: 7, actionType: 'collectRevenue', expectedCollectRevenue: 40_000_000n },
        submittedAtBlockHeight: 9,
        submittedAtTime: new Date('2026-03-20T20:00:00Z'),
      };
      const record = await db.transactionsTable.insert(submission);
      const pending = await db.transactionsTable.insert({
        ...submission,
        extrinsicHash: '0x5678',
        metadataJson: { ...submission.metadataJson, expectedCollectRevenue: 50_000_000n },
      });
      basicEmitter.emit('openTransactionsOverlay');
      const fullHistory = findByTestId(root, 'full-history')!;
      const inlineHistory = findByTestId(root, 'inline-history')!;
      await vi.waitFor(() => {
        expect(renderedText(fullHistory)).toContain('40.00 ARGN');
        expect(renderedText(fullHistory)).toContain('50.00 ARGN');
        expect(renderedText(inlineHistory)).toContain('40.00 ARGN');
        expect(renderedText(inlineHistory)).toContain('50.00 ARGN');
      });

      await db.transaction(async transaction => {
        await transaction.transactionsTable.recordInBlock(record, {
          blockHash: '0xabc',
          blockNumber: 10,
          blockTime: new Date('2026-03-20T20:01:00Z'),
          feePlusTip: 1n,
          tip: 0n,
          extrinsicIndex: 3,
          transactionEvents: [
            {
              section: 'vaults',
              method: 'VaultCollected',
              data: { vaultId: 7, collectedRevenueMicrogons: 20_000_000n, grossRevenueMicrogons: 40_000_000n },
            },
          ],
        });
        await transaction.transactionsTable.markFinalized(record);
        expect(renderedText(root)).toContain('40.00 ARGN');
      });

      await vi.waitFor(() => {
        expect(renderedText(fullHistory)).toContain('20.00 ARGN');
        expect(renderedText(inlineHistory)).toContain('20.00 ARGN');
      });
      expect(renderedText(root)).not.toContain('40.00 ARGN');

      await db.transactionsTable.markExpiredWaitingForBlock(pending);
      await vi.waitFor(() => expect(renderedText(root)).not.toContain('50.00 ARGN'));
      expect(renderedText(root)).toContain('20.00 ARGN');

      const rawReceipt = await db.transactionsTable.insert({ ...submission, extrinsicHash: '0xraw' });
      await db.transactionsTable.recordInBlock(rawReceipt, {
        blockHash: '0xrawblock',
        blockNumber: 11,
        blockTime: new Date('2026-03-20T20:02:00Z'),
        feePlusTip: 1n,
        tip: 0n,
        extrinsicIndex: 4,
        transactionEvents: [],
      });
      await db.sql.execute('UPDATE Transactions SET blockExtrinsicEventsJson = ? WHERE id = ?', [
        JSON.stringify([{ raw: '0x001122' }]),
        rawReceipt.id,
      ]);
      await db.transactionsTable.markFinalized(rawReceipt);
      await vi.waitFor(() =>
        expect(useWalletActivity().items.find(item => item.transaction?.id === rawReceipt.id)).toBeDefined(),
      );
      expect(useWalletActivity().items.find(item => item.transaction?.id === rawReceipt.id)?.amount).toBeUndefined();
      await db.transaction(async transaction => {
        await transaction.vaultRevenueEventsTable.insert({
          source: 'vaultCollect',
          amount: 32_000_000n,
          blockNumber: 11,
          blockHash: '0xrawblock',
          extrinsicIndex: 4,
        });
        expect(renderedText(root)).not.toContain('32.00 ARGN');
      });
      await vi.waitFor(() => expect(renderedText(root)).toContain('52.00 ARGN'));
      expect(useWalletActivity().items.find(item => item.transaction?.id === rawReceipt.id)?.amount).toBe(32_000_000n);
      const info = new TransactionInfo({
        tx: (await db.transactionsTable.fetchAll()).find(saved => saved.id === record.id)!,
        txResult: new TxResult({
          signedHash: record.extrinsicHash,
          method: record.extrinsicMethodJson,
          accountAddress: record.accountAddress,
          nonce: 0,
          submittedTime: record.submittedAtTime,
          submittedAtBlockNumber: record.submittedAtBlockHeight,
        }),
      });
      const postProcessor = info.createPostProcessor();
      postProcessor.reject(new Error('Synthetic receipt publication failed'));
      await expect(info.waitForPostProcessing).rejects.toThrow('Synthetic receipt publication failed');
      tracker.data.txInfos = [info];
      await vi.waitFor(() => {
        expect(renderedText(fullHistory)).toContain('Needs attention');
        expect(renderedText(inlineHistory)).toContain('Needs attention');
      });
      expect(info.tx.isFinalized).toBe(true);
    } finally {
      app.unmount();
      setDbPromise(undefined);
      await db.close();
    }
  });

  it('collapses both wallet perspectives of an internal transfer', () => {
    const sourceAddress = '5Source';
    const destinationAddress = '5Destination';
    const activities = buildWalletActivity({
      transfers: [
        createTransfer({
          id: 2,
          walletAddress: destinationAddress,
          walletName: 'vaulting',
          amount: 25n,
          otherParty: sourceAddress,
          isInternal: true,
        }),
        createTransfer({
          walletAddress: sourceAddress,
          walletName: 'miningBot',
          amount: -25n,
          otherParty: destinationAddress,
          isInternal: true,
        }),
      ],
    });

    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      walletAddress: sourceAddress,
      walletName: 'miningBot',
      amount: -25n,
      otherParty: destinationAddress,
      otherPartyName: 'vaulting',
    });
  });

  it.each(['ethereum', 'tokenGateway'] as const)(
    'labels recovered %s transfers by network and preserves the address for details',
    transferType => {
      const ethereumAddress = '0x1111111111111111111111111111111111111111';
      for (const amount of [25n, -25n]) {
        const [activity] = buildWalletActivity({
          transfers: [createTransfer({ transferType, amount, otherParty: ethereumAddress })],
        });
        expect(decodeWalletActivity(activity).title).toBe(amount > 0n ? 'Ethereum → Argon' : 'Argon → Ethereum');
        expect(activity.otherParty).toBe(ethereumAddress);
      }
    },
  );
  it('keeps auction summaries stable while committed details and bid corrections reach an existing consumer', async () => {
    setActivePinia(createPinia());
    const db = await createTestDb();
    setDbPromise(Promise.resolve(db));
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const blockWatch = { finalizedBlockHeader: { frameId: 12, blockNumber: 300 } } as unknown as BlockWatch;
    const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
    const owner = new WalletsForArgon({ walletKeys: keys, dbPromise: Promise.resolve(db), blockWatch, currency });
    const walletSource = walletStores.useWallets();
    const wallets = vi.spyOn(walletStores, 'useWallets').mockReturnValue({
      ...walletSource,
      argonWallets: owner,
      on: owner.events.on.bind(owner.events),
    });
    let history: ReturnType<typeof useWalletActivity> | undefined;
    let stop: (() => void) | undefined;
    try {
      for (const id of [10, 11, 12]) {
        await db.framesTable.insertOrUpdate({
          id,
          firstTick: id * 100,
          rewardTicksRemaining: 0,
          firstBlockNumber: id * 10,
          lastBlockNumber: id * 10 + 9,
          microgonToUsd: [],
          microgonToBtc: [],
          microgonToArgonot: [],
          progress: 100,
        });
      }
      const winning = {
        id: 11,
        transactionFeesTotal: 5_000n,
        micronotsStakedPerSeat: 0n,
        microgonsBidPerSeat: 2_000_000n,
        seatCountWon: 2,
        microgonsToBeMinedPerSeat: 0n,
        micronotsToBeMinedPerSeat: 0n,
        argonotPriceAtBid: 0n,
      };
      await db.cohortsTable.insertOrUpdate(winning);
      await db.cohortsTable.insertOrUpdate({
        ...winning,
        id: 12,
        seatCountWon: 0,
        microgonsBidPerSeat: 0n,
        transactionFeesTotal: 4_000n,
      });
      history = useWalletActivity();
      const visible: (string | number)[][] = [];
      stop = watch(
        () => history!.entries.map(activity => activity.id),
        ids => visible.push(ids),
        { immediate: true },
      );
      await history.refresh();
      const ids = history.entries.map(activity => activity.id);
      expect(ids).toEqual(['mining:auction:12', 'mining:auction:11']);
      const initial = history.entries.find(activity => activity.id === 'mining:auction:11')!;
      expect(decodeWalletActivity(initial).amounts).toEqual({ ARGN: 2_000_000n });
      const zeroSeats = history.entries.find(activity => activity.id === 'mining:auction:12')!;
      expect(decodeWalletActivity(zeroSeats).amounts).toEqual({});
      expect(getTransactionReceiptChanges(zeroSeats, decodeWalletActivity(zeroSeats))).toEqual([
        { key: 'argon-fee', token: MoveToken.ARGN, label: 'Recorded Argon fees', amount: -4_000n, details: [] },
      ]);
      const stored = createObservedTransaction({
        blockHeight: 101,
        blockHash: '0xsynthetic101',
        blockExtrinsicIndex: 0,
        runtimeVersionJson: { specVersion: 164 },
        extrinsicMethodJson: {
          section: 'miningSlot',
          method: 'bid',
          args: {
            bid: '0',
            mining_account_id: keys.miningBotAddress,
            target_frame_id: null,
            max_hash: '0x' + 'ab'.repeat(32),
          },
        },
        blockExtrinsicEventsJson: [
          {
            eventIndex: 0,
            event: {
              section: 'miningSlot',
              method: 'BidCommitted',
              data: { accountId: keys.miningBotAddress, targetFrameId: 11 },
            },
          },
        ],
      });
      const { id: _id, ...observed } = stored;
      await owner.recordObservedTransactions([observed], { registry: getOfflineRegistry() });
      await vi.waitFor(() => {
        const auction = history!.entries.find(activity => activity.id === 'mining:auction:11');
        expect('activityType' in auction! && auction.observedTransactions?.map(record => record.extrinsicHash)).toEqual(
          [observed.extrinsicHash],
        );
      });
      expect(history.entries.map(activity => activity.id)).toEqual(ids);
      const loaded = history.entries.find(activity => activity.id === 'mining:auction:11')!;
      expect('activityType' in loaded && history.transactionSteps(loaded)).toHaveLength(1);
      expect(getTransactionReceiptChanges(loaded, decodeWalletActivity(loaded))).toContainEqual({
        key: 'argon-fee',
        token: MoveToken.ARGN,
        label: 'Recorded Argon fees',
        amount: -5_000n,
        details: [],
      });
      const groups = groupConsecutiveTransactionRows(
        history.entries.map(activity => ({
          key: getTransactionActivityKey(activity),
          activity,
          details: decodeWalletActivity(activity),
        })),
      );
      expect(groups.map(group => group.key)).toEqual(ids);
      const updated = { ...winning, microgonsBidPerSeat: 3_000_000n, transactionFeesTotal: 9_000n };
      await db.cohortsTable.insertOrUpdate(updated);
      botEmitter.emit('updated-mining-bids', updated);
      await vi.waitFor(() =>
        expect(
          decodeWalletActivity(history!.entries.find(activity => activity.id === 'mining:auction:11')!).amounts,
        ).toEqual({ ARGN: 3_000_000n }),
      );
      expect(history.entries.map(activity => activity.id)).toEqual(ids);
      expect(visible.at(-1)).toEqual(ids);
      const reads = vi.spyOn(db.cohortsTable, 'fetchBidHistory');
      for (let update = 0; update < 20; update++) botEmitter.emit('updated-mining-bids', updated);
      await Promise.resolve();
      expect(reads).not.toHaveBeenCalled();
      reads.mockRestore();
    } finally {
      stop?.();
      history?.$dispose();
      wallets.mockRestore();
      setDbPromise(undefined);
      await db.close();
    }
  });

  it.each(['current', 'previous'] as const)(
    'retrieves proxy-paid failures with a %s bot response and keeps the auction visible',
    async version => {
      setActivePinia(createPinia());
      const db = await createTestDb();
      setDbPromise(Promise.resolve(db));
      const keys = createMockWalletKeys('//Alice', { canSign: false });
      const proxy = createMockWalletKeys('//Bob', { canSign: false }).defaultArgonAddress;
      const registry = getOfflineRegistry();
      const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
      const tx = decorateExtrinsics(registry, metadata.asLatest, metadata.version);
      const runtimeVersion = registry.createType('RuntimeVersion', { specVersion: 164, transactionVersion: 1 });
      const sessionKeys = { grandpa: new Uint8Array(32).fill(1), blockSealAuthority: new Uint8Array(32).fill(2) };
      const bid = tx.miningSlot.bid(1_000_000n, sessionKeys, null, 11, null);
      const calls = [tx.proxy.proxy(keys.miningBotAddress, null, bid), bid].map((method, nonce) => {
        const extrinsic = registry.createType('Extrinsic', { method });
        extrinsic.signFake(nonce === 0 ? proxy : keys.miningBotAddress, {
          runtimeVersion,
          nonce,
          genesisHash: registry.createType('Hash'),
          blockHash: registry.createType('Hash'),
        });
        return extrinsic;
      });
      const events: RuntimeSystemEventRecord[] = [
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
            data: { who: keys.miningBotAddress, actualFee: 6n, tip: 0n },
          },
        },
        {
          topics: [],
          phase: { type: 'ApplyExtrinsic', value: 1 },
          event: {
            section: 'miningSlot',
            method: 'SlotBidderAdded',
            data: { accountId: keys.miningBotAddress, bidAmount: 1_000_000n, index: 0 },
          },
        },
      ];
      const block = { blockNumber: 100, blockHash: '0xsynthetic-bid-block', blockTime: 1_000, frameId: 10 };
      const getHeader = vi.fn(async () => block);
      const getBlock = vi.fn(async () => ({ block: { extrinsics: calls } }));
      const blockWatch = {
        finalizedBlockHeader: { blockNumber: 200, frameId: 11 },
        getHeader,
        getBlock,
        getEventsWithSpec: async () => ({ api: { registry, runtimeVersion }, specVersion: 164, events }),
        withBackgroundArchiveRead: async <T>(read: () => Promise<T>) => await read(),
      } as unknown as BlockWatch;
      const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
      const owner = new WalletsForArgon({ walletKeys: keys, dbPromise: Promise.resolve(db), blockWatch, currency });
      const recovery = new WalletHistoryRecovery({
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
        recoveryWallets: [owner.miningBotWallet],
        ownedAddresses: owner.ownedAddresses,
        walletReceiptsOwner: owner,
      });
      const wallets = vi
        .spyOn(walletStores, 'useWallets')
        .mockReturnValue({ ...walletStores.useWallets(), argonWallets: owner, on: owner.events.on.bind(owner.events) });
      const recoverySource = vi.spyOn(walletStores, 'getWalletHistoryRecovery').mockReturnValue(recovery);
      let response: Awaited<IBotApiResponse<'/bids'>> = {
        cohortBiddingFrameId: 10,
        cohortActivationFrameId: 11,
        biddingFrameRewardTicksRemaining: 0,
        lastBlockNumber: 100,
        microgonsBidTotal: 1_000_000n,
        transactionFeesByBlock: { 100: 6n },
        micronotsStakedPerSeat: 0n,
        microgonsToBeMinedPerBlock: 0n,
        seatCountWon: 1,
        allMinersCount: 1,
      };
      vi.mocked(getBot, { partial: true }).mockReturnValue({ readMiningBidSnapshot: async () => response });
      let history: ReturnType<typeof useWalletActivity> | undefined;
      try {
        for (const id of [10, 11])
          await db.framesTable.insertOrUpdate({
            id,
            firstTick: id * 100,
            rewardTicksRemaining: 0,
            firstBlockNumber: id * 10,
            lastBlockNumber: id * 10 + 9,
            microgonToUsd: [],
            microgonToBtc: [],
            microgonToArgonot: [],
            progress: 100,
          });
        await db.cohortsTable.insertOrUpdate({
          id: 11,
          transactionFeesTotal: 6n,
          micronotsStakedPerSeat: 0n,
          microgonsBidPerSeat: 1_000_000n,
          seatCountWon: 1,
          microgonsToBeMinedPerSeat: 0n,
          micronotsToBeMinedPerSeat: 0n,
          argonotPriceAtBid: 0n,
        });
        history = useWalletActivity();
        await history.refresh();
        const auction = history.entries.find(activity => 'activityType' in activity && activity.miningAuction)!;
        expect('activityType' in auction).toBe(true);
        if (!('activityType' in auction)) throw new Error('Expected the saved auction summary');
        if (version === 'previous') {
          await expect(history.retrieveMiningDetails(auction)).rejects.toThrow('Update your mining server');
          expect(getHeader).not.toHaveBeenCalled();
          const registration = {
            extrinsicMethodJson: tx.proxy.addProxy(proxy, 'MiningBidRealPaysFee', 0).toHuman(),
            extrinsicType: ExtrinsicType.MiningBidProxySetup,
            accountAddress: keys.miningBotAddress,
            submittedAtTime: new Date(0),
            submittedAtBlockHeight: 1,
          };
          await db.transactionsTable.insert({
            ...registration,
            extrinsicHash: '0xother-setup',
            metadataJson: { fundingAccountId: keys.defaultArgonAddress, proxyAccountId: proxy },
          });
          await history.refresh();
          await expect(history.retrieveMiningDetails(auction)).rejects.toThrow('Update your mining server');
          expect(getHeader).not.toHaveBeenCalled();
          await db.transactionsTable.insert({
            ...registration,
            extrinsicHash: '0xmatching-setup',
            metadataJson: { fundingAccountId: keys.miningBotAddress, proxyAccountId: proxy },
          });
          await history.refresh();
        } else {
          Object.defineProperty(owner, 'feeWalletAddresses', {
            get: () => {
              throw new Error('Public bot identity must not read signer-derived fallbacks');
            },
          });
          response = { ...response, feePayerAddresses: [keys.defaultArgonAddress, proxy] };
          await expect(history.retrieveMiningDetails(auction)).rejects.toThrow(
            'Connect the mining server for this wallet',
          );
          expect(getHeader).not.toHaveBeenCalled();
          response = { ...response, feePayerAddresses: [keys.miningBotAddress, proxy] };
        }
        await history.retrieveMiningDetails(auction);
        const records = await db.observedTransactionsTable.fetchAll();
        expect(records.map(record => record.extrinsicHash).sort()).toEqual(calls.map(call => call.hash.toHex()).sort());
        expect(records.find(record => record.extrinsicHash === calls[0].hash.toHex())).toMatchObject({
          feePayerAddress: proxy,
          txFeePlusTip: 4n,
          blockExtrinsicErrorJson: { message: expect.stringContaining('Not enough available funds') },
        });
        const loaded = history.entries.find(activity => activity.id === 'mining:auction:11')!;
        expect(decodeWalletActivity(loaded).status).toBe('Finalized');
        expect('activityType' in loaded && loaded.observedTransactions).toHaveLength(2);
        getBlock.mockImplementation(async () => {
          throw new Error('Saved transaction bodies must be reused');
        });
        if (!('activityType' in loaded)) throw new Error('Expected the saved auction summary');
        await history.retrieveMiningDetails(loaded);
        expect(await db.observedTransactionsTable.fetchAll()).toHaveLength(2);
      } finally {
        history?.$dispose();
        wallets.mockRestore();
        recoverySource.mockRestore();
        vi.mocked(getBot).mockReset();
        setDbPromise(undefined);
        await db.close();
      }
    },
  );

  it('uses replacement transfer facts after the real history store reads the action', async () => {
    setActivePinia(createPinia());
    const db = await createTestDb();
    setDbPromise(Promise.resolve(db));
    let history: ReturnType<typeof useWalletActivity> | undefined;
    try {
      const first = await db.transactionsTable.insert({
        extrinsicHash: '0xsynthetic-multi-asset',
        extrinsicMethodJson: {},
        extrinsicType: ExtrinsicType.Transfer,
        metadataJson: {
          moveFrom: MoveFrom.DefaultArgon,
          moveTo: MoveTo.External,
          externalAddress: 'synthetic-first-recipient',
          assetsToMove: { ARGN: 2_000_000n },
        },
        accountAddress: walletAddress,
        submittedAtTime: new Date('2026-01-01T00:00:00Z'),
        submittedAtBlockHeight: 10,
      });
      await db.transactionsTable.markExpiredWaitingForBlock(first);
      const transaction = await db.transactionsTable.insert({
        ...first,
        extrinsicHash: '0xsynthetic-replacement',
        replacesTxId: first.id,
        metadataJson: {
          ...first.metadataJson,
          externalAddress: '5Other',
          assetsToMove: { ARGN: 25_000_000n, ARGNOT: 7_000_000n },
        },
      });
      await db.transactionsTable.recordInBlock(transaction, {
        blockHash: '0xblock',
        blockNumber: 11,
        blockTime: new Date('2026-01-01T00:01:00Z'),
        extrinsicIndex: 3,
        feePlusTip: 1_000n,
        tip: 0n,
        transactionEvents: [],
      });
      await db.transactionsTable.markFinalized(transaction);
      for (const [index, currency, amount] of [
        [1, 'argon', -25_000_000n],
        [2, 'argonot', -7_000_000n],
      ] as const) {
        const { id, createdAt, updatedAt, ...transfer } = createTransfer({
          id: index,
          currency,
          amount,
          eventIndex: index,
          blockNumber: 11,
        });
        await db.walletTransfersTable.insert(transfer);
      }
      history = useWalletActivity();
      await history.refresh();
      expect(history.entries).toHaveLength(1);
      expect(decodeWalletActivity(history.entries[0])).toMatchObject({
        amounts: { ARGN: 25_000_000n, ARGNOT: 7_000_000n },
        recipientAddress: '5Other',
        trackUrl: 'https://argon.statescan.io/#/extrinsics/11-3',
      });
      expect(history.entries[0]).toMatchObject({ transactions: [{ id: first.id }, { id: transaction.id }] });
    } finally {
      history?.$dispose();
      setDbPromise(undefined);
      await db.close();
    }
  });

  it('decodes retained funding calls and recovered whole-bond purchases with their real call shapes', async () => {
    const registry = new TypeRegistry();
    const source = await readRuntimeSource('1.8.2');
    const metadata = new Metadata(registry, JSON.parse(source.metadataSource!).result);
    registry.setMetadata(metadata);
    const tx = decorateExtrinsics(registry, metadata.asLatest, metadata.version);
    const [bond] = buildWalletActivity({
      transfers: [],
      observedTransactions: [
        createObservedTransaction({ extrinsicMethodJson: tx.treasury.buyBonds(4, 25, null).toHuman() }),
      ],
    });
    expect(decodeWalletActivity(bond).amounts).toEqual({ ARGN: 25_000_000n });
    bond.observedTransaction!.blockExtrinsicErrorJson = { message: 'Synthetic insufficient balance' };
    expect(getTransactionReceiptChanges(bond, decodeWalletActivity(bond))).toEqual(
      expect.arrayContaining([expect.objectContaining({ amount: 25_000_000n, source: 'requested' })]),
    );

    const funding = createTransaction({
      extrinsicType: ExtrinsicType.VaultTopUpBitcoinLockDelegate,
      metadataJson: { vaultId: 4, delegateAddress: walletAddress },
      extrinsicMethodJson: tx.balances.transferKeepAlive(new Uint8Array(32).fill(3), 10_000_000n).toHuman(),
    });
    expect(decodeTransaction(funding)).toMatchObject({
      amounts: { ARGN: 10_000_000n },
      amountsAreRequested: true,
      amountLabel: 'Funding amount',
    });
    funding.blockExtrinsicEventsJson = [
      {
        event: {
          section: 'balances',
          method: 'Transfer',
          data: { from: walletAddress, to: '5SyntheticDelegate', amount: 8_000_000n },
        },
      },
    ];
    expect(decodeTransaction(funding)).toMatchObject({ amounts: { ARGN: 8_000_000n }, amountsAreRequested: false });

    const register = createTransaction({
      extrinsicType: ExtrinsicType.MiningBidProxySetup,
      metadataJson: { phase: 'register' },
    });
    const fund = {
      ...funding,
      id: 2,
      extrinsicHash: '0xfunding',
      extrinsicType: ExtrinsicType.MiningBidProxySetup,
      metadataJson: { phase: 'fund', fundingAccountId: walletAddress, proxyAccountId: '5SyntheticDelegate' },
      blockExtrinsicEventsJson: [],
    };
    expect(decodeTransaction(register, [register, fund]).amounts).toEqual({ ARGN: 10_000_000n });

    const create = tx.vaults.create({
      terms: { bitcoinAnnualPercentRate: 0n, bitcoinBaseFee: 1_000_000n },
      securitization: 100_000_000n,
      bitcoinXpubkey: new Uint8Array(78),
      delegateAccountId: '0x' + '03'.repeat(32),
    });
    const vault = createTransaction({
      extrinsicType: ExtrinsicType.VaultCreate,
      metadataJson: {},
      extrinsicMethodJson: tx.utility.batchAll([create, tx.vaults.setArgonotSecuritization(5_000_000n)]).toHuman(),
    });
    expect(decodeTransaction(vault)).toMatchObject({
      amounts: { ARGN: 100_000_000n, ARGNOT: 5_000_000n },
      amountsAreRequested: true,
    });
    const commitment = createObservedTransaction({
      extrinsicMethodJson: tx.accountCommitments.setCommitment(null, 2_000_000n, 3_000_000n).toHuman(),
    });
    const [reserved] = buildWalletActivity({ transfers: [], observedTransactions: [commitment] });
    expect(decodeWalletActivity(reserved)).toMatchObject({
      amountLabel: 'Funds reserved',
      amounts: { ARGN: 2_000_000n, ARGNOT: 3_000_000n },
    });
  });

  it('shows finalized liquidity promises and net guarantee charges rather than earlier quotes', () => {
    const transaction = createTransaction({
      extrinsicType: ExtrinsicType.BitcoinLiquidCreate,
      isFinalized: true,
      status: TransactionStatus.Finalized,
      metadataJson: {
        liquidId: 4,
        fissions: [
          { fissionId: 3, lockId: 2, satoshis: 1_500_000n, liquidityPromised: 300_000_000n, securityFee: 60_000n },
        ],
        resecuritizations: [],
      },
      blockExtrinsicEventsJson: [
        {
          event: {
            section: 'balances',
            method: 'TransferAndHold',
            data: {
              source: walletAddress,
              dest: '5SyntheticVault',
              transferred: 6_000n,
              reason: { type: 'Vaults', value: { type: 'PendingCollect' } },
            },
          },
        },
        {
          event: {
            section: 'bitcoinFissions',
            method: 'FissionCreated',
            data: {
              accountId: walletAddress,
              fissionId: 3,
              liquidId: 4,
              lockId: 2,
              satoshis: 1_500_000n,
              microgonsAtTargetPerBtc: 20_000_000_000n,
              liquidityPromised: 290_000_000n,
            },
          },
        },
      ],
    });
    const [activity] = buildWalletActivity({ transfers: [], transactions: [transaction] });
    const changes = getTransactionReceiptChanges(activity, decodeWalletActivity(activity));
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token: MoveToken.BTC, amount: 1_500_000n, source: undefined }),
        expect.objectContaining({ label: 'Liquidity promised', amount: 290_000_000n, source: undefined }),
        expect.objectContaining({ feeLabel: 'Guarantee fee', separateFee: 6_000n, source: undefined }),
      ]),
    );
    transaction.blockExtrinsicEventsJson.shift();
    expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity))).toEqual(
      expect.arrayContaining([expect.objectContaining({ feeLabel: 'Guarantee fee', separateFee: 0n })]),
    );
  });

  it('uses current ratchet mint, burn, and resulting-liquidity facts', () => {
    const transaction = createTransaction({
      extrinsicType: ExtrinsicType.BitcoinRatchet,
      isFinalized: true,
      metadataJson: {
        liquidId: 4,
        fissionIds: [3],
        resecuritizedLockIds: [],
        guaranteePurchases: [{ fissionId: 3, lockId: 2, securityFee: 50_000n }],
      },
      blockExtrinsicEventsJson: [
        {
          event: {
            section: 'bitcoinFissions',
            method: 'FissionRatcheted',
            data: {
              accountId: walletAddress,
              fissionId: 3,
              ratchetNumber: 1,
              microgonsAtTargetPerBtc: 20_000_000_000n,
              liquidityPromised: 301_000_000n,
              amountMinted: 3_000_000n,
              amountBurned: 2_000_000n,
            },
          },
        },
      ],
    });
    const [activity] = buildWalletActivity({ transfers: [], transactions: [transaction] });
    expect(decodeWalletActivity(activity).amounts).toEqual({ ARGN: 1_000_000n });
    expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Liquidity to mint', amount: 3_000_000n }),
        expect.objectContaining({ label: 'ARGN redeemed', amount: 2_000_000n }),
        expect.objectContaining({ label: 'Resulting liquidity promised', amount: 301_000_000n }),
      ]),
    );
  });

  it('keeps capital changes signed and includes reserves, collateral and renewal estimates', () => {
    const capital = createTransaction({
      extrinsicType: ExtrinsicType.VaultIncreaseAllocation,
      metadataJson: {
        vaultId: 4,
        securitizationMicrogons: 100_000_000n,
        securitizationChangeMicrogons: -20_000_000n,
        committedMicronots: 8_000_000n,
        argonotChangeMicronots: 3_000_000n,
      },
    });
    expect(decodeTransaction(capital)).toMatchObject({
      amountLabel: 'Capital change',
      amounts: { ARGN: -20_000_000n, ARGNOT: 3_000_000n },
    });
    const reserved = createTransaction({
      extrinsicType: ExtrinsicType.AccountCommitmentRequestWithdrawable,
      metadataJson: { asset: 'Argonot', amount: 5_000_000n },
    });
    expect(decodeTransaction(reserved)).toMatchObject({
      amountLabel: 'Funds reserved',
      amounts: { ARGNOT: 5_000_000n },
    });
    reserved.extrinsicType = ExtrinsicType.AccountCommitmentCommitWithdrawable;
    expect(decodeTransaction(reserved)).toMatchObject({
      amountLabel: 'Funds recommitted',
      amounts: { ARGNOT: 5_000_000n },
    });
    const collateral = createTransaction({
      extrinsicType: ExtrinsicType.CrosschainTransferAuthorize,
      metadataJson: { authorizations: [{ microgonCollateral: 3_000_000n, micronotCollateral: 4_000_000n }] },
    });
    expect(decodeTransaction(collateral)).toMatchObject({
      amountLabel: 'Collateral committed',
      amounts: { ARGN: 3_000_000n, ARGNOT: 4_000_000n },
    });
    const renewal = createTransaction({
      extrinsicType: ExtrinsicType.BitcoinRequestRenewal,
      metadataJson: { lockId: 4, redemptionAmount: 2_000_000n, bitcoinNetworkFee: 500n },
    });
    const [activity] = buildWalletActivity({ transfers: [], transactions: [renewal] });
    expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Backing repaid', amount: 2_000_000n, source: 'requested' }),
        expect.objectContaining({ token: MoveToken.BTC, feeLabel: 'Bitcoin fee', separateFee: 500n, source: 'quoted' }),
      ]),
    );
  });

  it('keeps the owned proxy collateral and preserves an actual burn in a partially failed transfer', () => {
    const registry = getOfflineRegistry();
    const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
    const tx = decorateExtrinsics(registry, metadata.asLatest, metadata.version);
    const owned = registry.createType('AccountId32', new Uint8Array(32).fill(3)).toString();
    const foreign = registry.createType('AccountId32', new Uint8Array(32).fill(4)).toString();
    const transferId = '0x' + '11'.repeat(32);
    const foreignId = '0x' + '22'.repeat(32);
    const method = tx.utility.batch([
      tx.proxy.proxy(
        owned,
        null,
        tx.crosschainTransfer.collateralizeTransfer(transferId, new Uint8Array(65), 3_000_000n, 4_000_000n),
      ),
      tx.proxy.proxy(
        foreign,
        null,
        tx.crosschainTransfer.collateralizeTransfer(foreignId, new Uint8Array(65), 90_000_000n, 80_000_000n),
      ),
    ]);
    const observed = createObservedTransaction({
      extrinsicMethodJson: method.toHuman(),
      blockExtrinsicEventsJson: [
        {
          eventIndex: 0,
          event: {
            section: 'crosschainTransfer',
            method: 'TransferCollateralized',
            data: {
              transferId,
              destinationSigningKey: '0xsynthetic',
              microgonCollateral: 3_000_000n,
              micronotCollateral: 4_000_000n,
            },
          },
        },
        {
          eventIndex: 1,
          event: {
            section: 'crosschainTransfer',
            method: 'TransferCollateralized',
            data: {
              transferId: foreignId,
              destinationSigningKey: '0xsynthetic',
              microgonCollateral: 90_000_000n,
              micronotCollateral: 80_000_000n,
            },
          },
        },
      ],
    });
    const [activity] = buildWalletActivity({ transfers: [], observedTransactions: [observed] });
    expect(decodeWalletActivity(activity, undefined, [owned]).amounts).toEqual({
      ARGN: 3_000_000n,
      ARGNOT: 4_000_000n,
    });
    const transfer = createTransaction({
      metadataJson: { assetsToMove: { ARGN: 20_000_000n } },
      blockExtrinsicErrorJson: { message: 'Synthetic later batch step failed' },
      blockExtrinsicEventsJson: [
        {
          event: {
            section: 'balances',
            method: 'Transfer',
            data: { from: walletAddress, to: '5SyntheticRecipient', amount: 10_000_000n },
          },
        },
        { event: { section: 'balances', method: 'BurnedHeld', data: { who: walletAddress, amount: 2_000_000n } } },
      ],
    });
    const [partial] = buildWalletActivity({ transfers: [], transactions: [transfer] });
    expect(getTransactionReceiptChanges(partial, decodeWalletActivity(partial))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ amount: 10_000_000n, source: undefined }),
        expect.objectContaining({ label: 'Amount burned', amount: 2_000_000n, source: undefined }),
      ]),
    );
  });

  it('shows recovered withheld-only settlement and keeps automatic hook payments as independent history', () => {
    const block = { blockNumber: 10, blockHash: '0xblock', blockTime: 1_000 };
    const withholding: RuntimeSystemEventRecord[] = [
      {
        phase: { type: 'ApplyExtrinsic', value: 3 },
        topics: [],
        event: {
          section: 'treasuryPositions',
          method: 'RewardsWithheld',
          data: { account: walletAddress, amounts: { ...emptyCollectAmounts(), bondEarnings: 6_000_000n } },
        },
      },
    ];
    const collections = readCollectionReceipts(
      { ...block, tick: 1, frameId: 1, isFinalized: true, parentHash: '0xparent', author: 'synthetic-author' },
      withholding,
      [walletAddress],
    );
    const observed = createObservedTransaction({
      extrinsicMethodJson: {},
      blockExtrinsicEventsJson: withholding.map(({ event }, eventIndex) => ({ event, eventIndex })),
    });
    const [settlement] = buildWalletActivity({ transfers: [], collections, observedTransactions: [observed] });
    expect(settlement.collections).toHaveLength(1);
    expect(decodeWalletActivity(settlement).title).toBe('Earnings settled');
    expect(getTransactionReceiptChanges(settlement, decodeWalletActivity(settlement))).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: 'Bond earnings withheld', amount: 6_000_000n })]),
    );
    const mintEvents: RuntimeSystemEventRecord[] = [
      {
        phase: { type: 'Initialization' },
        topics: [],
        event: { section: 'balances', method: 'Minted', data: { who: walletAddress, amount: 12_000_000n } },
      },
      {
        phase: { type: 'Initialization' },
        topics: [],
        event: {
          section: 'mint',
          method: 'BitcoinMint',
          data: { accountId: walletAddress, amount: 12_000_000n, fissionId: 4 },
        },
      },
    ];
    const receipts = readWalletReceipts(block, mintEvents, [walletAddress]);
    const activities = buildWalletActivity({ transfers: [], collections, observedTransactions: [observed], receipts });
    expect(activities).toHaveLength(2);
    const payment = activities.find(activity => activity.activityType === 'automaticPayment')!;
    expect(payment.extrinsicIndex).toBeNull();
    expect(decodeWalletActivity(payment).amounts).toEqual({ ARGN: 12_000_000n });
    expect(
      getTransactionReceiptChanges(payment, decodeWalletActivity(payment)).filter(
        change => change.amount === 12_000_000n,
      ),
    ).toHaveLength(1);
  });

  it('keeps observed outbound protocol tips distinct from the native fee when the native transaction array is empty', () => {
    const observed = createObservedTransaction({
      extrinsicMethodJson: {},
      txFeePlusTip: 9_000n,
      blockExtrinsicEventsJson: [
        {
          eventIndex: 0,
          event: {
            section: 'crosschainTransfer',
            method: 'TransferOutStarted',
            data: {
              destinationChain: { type: 'Ethereum' },
              transferId: '0xsynthetic',
              accountId: walletAddress,
              asset: { type: 'Argon' },
              amount: 20_000_000n,
              mintingAuthorityTip: 300_000n,
            },
          },
        },
      ],
    });
    const [activity] = buildWalletActivity({ transfers: [], observedTransactions: [observed] });
    activity.transactions = [];
    activity.outboundTransfer = {
      id: 'synthetic-outbound',
      token: MoveToken.ARGN,
      amount: 20_000_000n,
      destinationChain: 'Ethereum',
      argonSourceAddress: walletAddress,
      destinationAddress: '0x' + '11'.repeat(20),
      isFailureAcknowledged: false,
      progressJson: createCrosschainTransferProgress(['Finalizing on Argon']),
      status: CrosschainOutboundTransferStatus.TransferReturnedToArgon,
      createdAt: observed.blockTime,
      updatedAt: observed.blockTime,
    };
    expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Original minting-authority tip reserved', amount: 300_000n }),
        expect.objectContaining({ feeLabel: 'Argon fee', separateFee: 9_000n }),
      ]),
    );
  });

  it('uses canonical release fees and keeps unbroadcast estimates separate from charged amounts', async () => {
    const db = await createTestDb();
    const release: IBitcoinReleaseRecord = {
      id: 'synthetic-release',
      sendId: 'synthetic-send',
      kind: BitcoinReleaseKind.Lock,
      lockId: 7,
      releaseNumber: 1,
      status: BitcoinReleaseStatus.Complete,
      inputUtxoIds: [1],
      toScriptPubkey: '0x0014synthetic',
      bitcoinNetworkFee: 500n,
      destinationSatoshis: 9_500n,
      changeSatoshis: 0n,
      argonTxFeeMicrogons: 1_000n,
      compensationMicrogons: 2_000n,
      vaultSignatures: [],
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:05:00Z'),
    };
    const [activity] = buildWalletActivity({ transfers: [], transactions: [createTransaction()] });
    delete activity.transaction;
    activity.transactions = [];
    activity.bitcoinReleases = [release];
    expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token: MoveToken.ARGN, separateFee: 1_000n }),
        expect.objectContaining({ label: 'Recorded compensation', amount: 2_000n }),
      ]),
    );
    activity.bitcoinReleases = [release, { ...release, id: 'synthetic-second', compensationMicrogons: 0n }];
    const changes = getTransactionReceiptChanges(activity, decodeWalletActivity(activity));
    expect(changes.some(change => change.token === MoveToken.ARGN && change.separateFee !== undefined)).toBe(false);
    expect(changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: 'Argon request fee total', unavailable: true })]),
    );
    activity.bitcoinReleases = [
      { ...release, bitcoinTxid: 'synthetic-confirmed' },
      {
        ...release,
        id: 'synthetic-failed',
        status: BitcoinReleaseStatus.Failed,
        bitcoinTxid: 'synthetic-prepared',
        bitcoinNetworkFee: 700n,
      },
      { ...release, id: 'synthetic-cancelled', status: BitcoinReleaseStatus.Cancelled, bitcoinNetworkFee: 300n },
    ];
    try {
      const network = await readTransactionNetworkDetails(activity, { db, blockWatch: {} as BlockWatch });
      expect(network).toMatchObject({ bitcoinFee: 500n, estimatedBitcoinFee: 1_000n });
      expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity), network)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ token: MoveToken.BTC, separateFee: 500n, feeLabel: 'Bitcoin fee' }),
          expect.objectContaining({ token: MoveToken.BTC, separateFee: 1_000n, source: 'quoted' }),
        ]),
      );
      activity.bitcoinReleases = [{ ...release, bitcoinTxid: 'synthetic-prepared', bitcoinConfirmedHeight: 10 }];
      const confirmed = await readTransactionNetworkDetails(activity, { db, blockWatch: {} as BlockWatch }, network);
      expect(confirmed.bitcoinFee).toBe(500n);
      expect(confirmed.estimatedBitcoinFee).toBeUndefined();
    } finally {
      await db.close();
    }
  });

  it('keeps a replacement stake purchase separate from the owned lot it bumps and uses the actual fee including tip', () => {
    const events: RuntimeEvent[] = [
      {
        section: 'treasury',
        method: 'BondLotReleaseScheduled',
        data: {
          programId: { type: 'Argonot' },
          bondLotId: 1,
          accountId: walletAddress,
          bonds: 3,
          releaseFrameId: 12,
          reason: { type: 'Bumped' },
        },
      },
      {
        section: 'treasury',
        method: 'BondLotPurchased',
        data: { programId: { type: 'Argonot' }, bondLotId: 2, accountId: walletAddress, bonds: 6 },
      },
      {
        section: 'transactionPayment',
        method: 'TransactionFeePaid',
        data: { who: walletAddress, actualFee: 7_000n, tip: 2_000n },
      },
    ];
    const native = createTransaction({
      extrinsicType: ExtrinsicType.TreasuryBuyArgonotBonds,
      isFinalized: true,
      metadataJson: { bondPurchaseMicronots: 6_000_000n },
      txFeePlusTip: 9_000n,
      txTip: 2_000n,
      blockExtrinsicEventsJson: events.map(event => ({ event })),
    });
    const [activity] = buildWalletActivity({ transfers: [], transactions: [native] });
    expect(decodeWalletActivity(activity).amounts).toEqual({ ARGNOT: 6_000_000n });
    expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Previous lot release scheduled', amount: 3_000_000n }),
        expect.objectContaining({ feeLabel: 'Argon fee', separateFee: 7_000n }),
      ]),
    );
    const [recovered] = buildWalletActivity({
      transfers: [],
      observedTransactions: [
        createObservedTransaction({
          extrinsicMethodJson: { section: 'treasury', method: 'buyArgonotBonds', args: { bonds: '6' } },
          blockExtrinsicEventsJson: events.map((event, eventIndex) => ({ event, eventIndex })),
        }),
      ],
    });
    expect(decodeWalletActivity(recovered).amounts).toEqual({ ARGNOT: 6_000_000n });
    native.blockExtrinsicEventsJson.at(-1).event.data.actualFee = 0n;
    native.blockExtrinsicEventsJson.at(-1).event.data.tip = 0n;
    expect(getTransactionReceiptChanges(activity, decodeWalletActivity(activity))).toEqual(
      expect.arrayContaining([expect.objectContaining({ separateFee: 0n })]),
    );
  });

  it('sums only the owned renewal requests without also counting their fission repayments', () => {
    const registry = getOfflineRegistry();
    const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
    const tx = decorateExtrinsics(registry, metadata.asLatest, metadata.version);
    const owned = registry.createType('AccountId32', new Uint8Array(32).fill(3)).toString();
    const foreign = registry.createType('AccountId32', new Uint8Array(32).fill(4)).toString();
    const method = tx.utility.batch([
      tx.proxy.proxy(owned, null, tx.bitcoinLocks.requestRollover(4, 100, 500n, 20_000_000_000n, 3_000_000n, [])),
      tx.proxy.proxy(owned, null, tx.bitcoinLocks.requestRollover(5, 100, 500n, 20_000_000_000n, 3_000_000n, [])),
      tx.proxy.proxy(foreign, null, tx.bitcoinLocks.requestRollover(6, 100, 500n, 20_000_000_000n, 9_000_000n, [])),
    ]);
    const events: RuntimeEvent[] = [
      {
        section: 'bitcoinFissions',
        method: 'FissionRepaid',
        data: {
          accountId: owned,
          fissionId: 3,
          satoshis: 500n,
          liquidityRepaid: 1_000_000n,
          redemptionAmount: 1_000_000n,
        },
      },
      {
        section: 'bitcoinLocks',
        method: 'BitcoinLockRolloverRequested',
        data: {
          lockId: 4,
          successorLockId: 14,
          redemptionAmount: 1_000_000n,
          expectedTransactionId: '0xsynthetic-four',
          expiresAtBitcoinHeight: 100,
        },
      },
      {
        section: 'bitcoinLocks',
        method: 'BitcoinLockRolloverRequested',
        data: {
          lockId: 5,
          successorLockId: 15,
          redemptionAmount: 2_000_000n,
          expectedTransactionId: '0xsynthetic-five',
          expiresAtBitcoinHeight: 100,
        },
      },
      {
        section: 'bitcoinLocks',
        method: 'BitcoinLockRolloverRequested',
        data: {
          lockId: 6,
          successorLockId: 16,
          redemptionAmount: 8_000_000n,
          expectedTransactionId: '0xsynthetic-six',
          expiresAtBitcoinHeight: 100,
        },
      },
    ];
    const [activity] = buildWalletActivity({
      transfers: [],
      observedTransactions: [
        createObservedTransaction({
          extrinsicMethodJson: method.toHuman(),
          blockExtrinsicEventsJson: events.map((event, eventIndex) => ({ event, eventIndex })),
        }),
      ],
    });
    expect(decodeWalletActivity(activity, undefined, [owned])).toMatchObject({
      amountLabel: 'Backing repaid',
      amounts: { ARGN: 3_000_000n },
      amountsAreRequested: false,
    });
  });
});
