// @vitest-environment vue-client
import { describe, expect, it, vi } from 'vitest';
import { h } from 'vue';
import type { MainchainClients, RuntimeEvent } from '@argonprotocol/apps-core';
import { buildWalletActivity } from '../lib/WalletActivity.ts';
import { TransactionStatus, ExtrinsicType } from '../lib/db/TransactionsTable.ts';
import type { ITransactionRecord } from '../lib/db/TransactionsTable.ts';
import type { IWalletTransferRecord } from '../lib/db/WalletTransfersTable.ts';
import TransactionsOverlay from '../overlays/TransactionsOverlay.vue';
import basicEmitter from '../emitters/basicEmitter.ts';
import { setDbPromise } from '../stores/helpers/dbPromise.ts';
import { createTestDb } from './helpers/db.ts';
import { createVueTestRenderer, renderedText } from './helpers/vueRenderer.ts';

vi.mock('../overlays/OverlayBase.vue', () => ({
  default: {
    props: ['isOpen'],
    setup:
      (props: { isOpen: boolean }, { slots }: { slots: Record<string, () => ReturnType<typeof h>[]> }) =>
      () =>
        props.isOpen ? h('section', slots.default?.()) : null,
  },
}));
vi.mock('../stores/basics.ts', () => ({ useBasics: () => ({ overlayIsOpen: false }) }));
vi.mock('../stores/currency.ts', async () => {
  const { Currency } = await import('@argonprotocol/apps-core');
  const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients);
  return { getCurrency: () => currency };
});
vi.mock('../stores/wallets.ts', () => ({
  getWalletKeys: () => ({}),
  useWallets: () => ({ on: () => () => undefined }),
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

describe('WalletActivity', () => {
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
        }),
      ],
    });

    expect(activity.source).toBe('walletTransfer');
    expect(activity.activityType).toBe('transfer');
    expect(activity.amount).toBe(25n);
    expect(activity.transaction?.id).toBe(1);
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

  it('updates open vault rows when a payment finalizes or a submission expires', async () => {
    const db = await createTestDb();
    const { renderer, root } = createVueTestRenderer();
    const app = renderer.createApp(TransactionsOverlay);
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
      await vi.waitFor(() => expect(renderedText(root)).toContain('40 ARGN'));
      expect(renderedText(root)).toContain('50 ARGN');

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
        expect(renderedText(root)).toContain('40 ARGN');
      });

      await vi.waitFor(() => expect(renderedText(root)).toContain('20 ARGN'));
      expect(renderedText(root)).not.toContain('40 ARGN');

      await db.transactionsTable.markExpiredWaitingForBlock(pending);
      await vi.waitFor(() => expect(renderedText(root)).not.toContain('50 ARGN'));
      expect(renderedText(root)).toContain('20 ARGN');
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
});
