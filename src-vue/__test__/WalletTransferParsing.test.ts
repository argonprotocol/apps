import { describe, expect, it } from 'vitest';
import { AccountEventsFilter, type RuntimeSystemEventRecord } from '@argonprotocol/apps-core';
import { createTestDb, createTestDbAtMigration } from './helpers/db.ts';
import { WalletForArgon } from '../lib/WalletForArgon.ts';
import { toSqlParams } from '../lib/Utils.ts';

describe('wallet transfer parsing', () => {
  it('upgrades old receipts and replaces aggregates atomically with distinct equal gateway settlements', async () => {
    const { db, migrateToLatest } = await createTestDbAtMigration(52);
    const transfer = {
      walletAddress: '5default',
      walletName: 'argon',
      amount: 25n,
      currency: 'argon' as const,
      transferType: 'ethereum' as const,
      isInternal: false,
      extrinsicIndex: 2,
      microgonsForArgonot: 1n,
      microgonsForUsd: 1n,
      blockNumber: 10,
      blockHash: '0xblock',
    };
    try {
      const fields = Object.keys(transfer);
      await db.execute(
        `INSERT INTO WalletTransfers (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
        toSqlParams(Object.values(transfer)),
      );
      const oldRecords = await db.walletTransfersTable.fetchAll();
      await migrateToLatest();
      expect(await db.walletTransfersTable.fetchAll()).toEqual(oldRecords);
      const filter = new AccountEventsFilter('5default', ['5default']);
      filter.process(
        [0n, 1n].map(gatewayActivityNonce =>
          event('crosschainTransfer', 'TransferToArgonSettled', [
            { type: 'Ethereum' },
            { to: '5default', from: '0xsender', amount: 25n, asset: { type: 'Argon' }, gatewayActivityNonce },
          ]),
        ),
      );
      const wallet = new WalletForArgon('argon', '5default', Promise.resolve(db));
      const history = {
        block: { blockNumber: 10, blockHash: '0xblock', blockTime: 10, isFinalized: true },
        transfers: filter.transfers,
      };
      const before = await db.walletTransfersTable.fetchAll();
      const revision = db.walletTransfersTable.revision;
      await expect(
        db.transaction(async transaction => {
          await wallet.saveFinalizedTransfers(history, { USD: 1n, ARGNOT: 1n }, transaction);
          throw new Error('Interrupted before publication');
        }),
      ).rejects.toThrow('Interrupted before publication');
      expect(await db.walletTransfersTable.fetchAll()).toEqual(before);
      expect(db.walletTransfersTable.revision).toBe(revision);
      await wallet.saveFinalizedTransfers(history, { USD: 1n, ARGNOT: 1n });
      const records = (await db.walletTransfersTable.fetchAll()).toSorted(
        (left, right) => left.eventIndex! - right.eventIndex!,
      );
      expect(records).toMatchObject([
        { amount: 25n, eventIndex: 0, gatewayActivityNonce: 0n, otherParty: '0xsender' },
        { amount: 25n, eventIndex: 1, gatewayActivityNonce: 1n, otherParty: '0xsender' },
      ]);
      const afterRevision = db.walletTransfersTable.revision;
      await wallet.saveFinalizedTransfers(history, { USD: 1n, ARGNOT: 1n });
      expect(await db.walletTransfersTable.fetchAll()).toHaveLength(2);
      expect(db.walletTransfersTable.revision).toBe(afterRevision);
      await wallet.saveFinalizedTransfers({ ...history, transfers: [] }, { USD: 1n, ARGNOT: 1n });
      expect(await db.walletTransfersTable.fetchAll()).toHaveLength(2);
    } finally {
      await db.close();
    }
  });

  it('records direct ARGN and ARGNOT transfers inside proxy and batch event sets', () => {
    const argon = [
      event('proxy', 'ProxyExecuted', []),
      event('balances', 'Transfer', ['5outside', '5default', 25n]),
      event('system', 'ExtrinsicSuccess', []),
    ];
    const argonot = [
      event('utility', 'ItemCompleted', []),
      event('ownership', 'Transfer', ['5default', '5mining', 9n]),
      event('system', 'ExtrinsicSuccess', []),
    ];

    const argonFilter = new AccountEventsFilter('5default', ['5default', '5mining']);
    argonFilter.process(argon);
    expect(argonFilter.transfers).toEqual([
      expect.objectContaining({
        from: '5outside',
        to: '5default',
        amount: 25n,
        currency: 'argon',
        isInbound: true,
        isInternal: false,
      }),
    ]);
    const argonotFilter = new AccountEventsFilter('5default', ['5default', '5mining']);
    argonotFilter.process(argonot);
    expect(argonotFilter.transfers).toEqual([
      expect.objectContaining({
        from: '5default',
        to: '5mining',
        amount: 9n,
        currency: 'argonot',
        isInbound: false,
        isInternal: true,
      }),
    ]);
  });

  it('does not mistake a balance movement from another operation for a user transfer', () => {
    const records = [
      event('vaults', 'VaultCollected', []),
      event('balances', 'Transfer', ['5vault', '5default', 25n]),
      event('system', 'ExtrinsicSuccess', []),
    ];

    const filter = new AccountEventsFilter('5default', ['5default']);
    filter.process(records);
    expect(filter.transfers).toEqual([]);
  });

  it('retains separate identities for equal transfers emitted by one batch', () => {
    const records = [
      event('utility', 'ItemCompleted', []),
      event('balances', 'Transfer', ['5default', '5outside', 25n]),
      event('balances', 'Transfer', ['5default', '5outside', 25n]),
      event('system', 'ExtrinsicSuccess', []),
    ];

    const filter = new AccountEventsFilter('5default', ['5default']);
    filter.process(records);
    expect(filter.transfers).toEqual([
      expect.objectContaining({ from: '5default', to: '5outside', amount: 25n, isInbound: false, eventIndex: 1 }),
      expect.objectContaining({ from: '5default', to: '5outside', amount: 25n, isInbound: false, eventIndex: 2 }),
    ]);
  });

  it('keeps a transfer item when another batch item emits domain events', () => {
    const records = [
      event('vaults', 'VaultModified', []),
      event('utility', 'ItemCompleted', []),
      event('balances', 'Transfer', ['5default', '5outside', 25n]),
      event('utility', 'ItemCompleted', []),
      event('utility', 'BatchCompleted', []),
      event('system', 'ExtrinsicSuccess', []),
    ];

    const filter = new AccountEventsFilter('5default', ['5default']);
    filter.process(records);
    expect(filter.transfers).toEqual([
      expect.objectContaining({ from: '5default', to: '5outside', amount: 25n, isInbound: false }),
    ]);
  });

  it('records faucet funding and current cross-chain settlement', () => {
    const records = [
      event('balances', 'BalanceSet', ['5default', 100n]),
      event('ownership', 'BalanceSet', ['5default', 7n]),
      event('crosschainTransfer', 'TransferToArgonSettled', [
        {},
        {
          to: '5default',
          from: '0xsender',
          amount: 40n,
          asset: { type: 'Argonot' },
        },
      ]),
    ];

    const filter = new AccountEventsFilter('5default', ['5default']);
    filter.process(records);
    expect(filter.transfers).toEqual([
      expect.objectContaining({ transferType: 'faucet', currency: 'argon', amount: 100n }),
      expect.objectContaining({ transferType: 'faucet', currency: 'argonot', amount: 7n }),
      expect.objectContaining({
        transferType: 'ethereum',
        currency: 'argonot',
        amount: 40n,
      }),
    ]);
  });

  it('records current cross-chain sends from the lifecycle event', () => {
    const outbound = event('crosschainTransfer', 'TransferOutStarted', [
      { type: 'Ethereum' },
      '0xtransfer',
      '5default',
      { type: 'Argonot' },
      40n,
      0n,
    ]);

    const filter = new AccountEventsFilter('5default', ['5default']);
    filter.process([outbound]);

    expect(filter.transfers).toEqual([
      expect.objectContaining({
        to: 'Ethereum',
        from: '5default',
        transferType: 'ethereum',
        currency: 'argonot',
        amount: 40n,
        isInbound: false,
        tokenGatewayCommitmentHash: '0xtransfer',
      }),
    ]);
  });

  it('records a settled stabilizer purchase once as inbound ARGN custody', () => {
    const records = [
      event('balances', 'Transfer', ['5gateway', '5default', 150_000_000n]),
      event('stabilizerBuys', 'PurchaseRecorded', []),
      event('crosschainTransfer', 'TransferToArgonFromSwapSettled', [
        { type: 'Ethereum' },
        { to: '5default', amount: 150_000_000n, asset: { type: 'Argon' } },
        {},
        50,
      ]),
    ];
    const filter = new AccountEventsFilter('5default', ['5default']);
    filter.process(records);

    expect(filter.transfers).toEqual([
      expect.objectContaining({
        transferType: 'ethereum',
        currency: 'argon',
        amount: 150_000_000n,
        isInbound: true,
        isInternal: false,
      }),
    ]);
    expect(filter.eventsByExtrinsic[0]).toContainEqual(
      expect.objectContaining({ pallet: 'stabilizerBuys', method: 'PurchaseRecorded' }),
    );
  });

  it('retains only the fee event group paid by this account', () => {
    const ownFee = [event('transactionPayment', 'TransactionFeePaid', ['5default', 2n, 0n])];
    const otherFee = [event('transactionPayment', 'TransactionFeePaid', ['5other', 2n, 0n], 3)];
    const filter = new AccountEventsFilter('5default', ['5default']);

    filter.process([...ownFee, ...otherFee]);

    expect(filter.transfers).toEqual([]);
    expect(filter.eventsByExtrinsic).toHaveLength(1);
    expect(filter.eventsByExtrinsic[0][1]).toMatchObject({
      pallet: 'transactionPayment',
      method: 'TransactionFeePaid',
    });
  });

  it('records historical token-gateway receipts and sends', () => {
    const received = [
      event('ownership', 'Minted', ['5default', 60n]),
      event('transactionPayment', 'TransactionFeePaid', ['5default', 60n, 0n]),
      event('balances', 'Minted', ['5other', 60n]),
      event('tokenGateway', 'AssetReceived', ['5default', 60n, {}]),
    ];
    const sent = [
      event('ownership', 'Burned', ['5default', 30n]),
      event('balances', 'Burned', ['5default', 30n], 3),
      event('tokenGateway', 'AssetTeleported', ['5default', '0xrecipient', 30n, {}, '0xcommitment']),
    ];

    const receivedFilter = new AccountEventsFilter('5default', ['5default']);
    receivedFilter.process(received);
    expect(receivedFilter.transfers).toEqual([
      expect.objectContaining({
        transferType: 'tokenGateway',
        currency: 'argonot',
        amount: 60n,
        isInbound: true,
      }),
    ]);
    const sentFilter = new AccountEventsFilter('5default', ['5default']);
    sentFilter.process(sent);
    expect(sentFilter.transfers).toEqual([
      expect.objectContaining({
        transferType: 'tokenGateway',
        currency: 'argonot',
        amount: 30n,
        isInbound: false,
        tokenGatewayCommitmentHash: '0xcommitment',
      }),
    ]);
  });

  it('updates recovered transfer classification without duplicating a missing counterparty', async () => {
    const db = await createTestDb();
    const transfer = {
      walletAddress: '5default',
      walletName: 'argon',
      amount: 25n,
      currency: 'argon' as const,
      transferType: 'ethereum' as const,
      isInternal: true,
      extrinsicIndex: 2,
      microgonsForArgonot: 1n,
      microgonsForUsd: 1n,
      blockNumber: 10,
      blockHash: '0xblock',
    };

    try {
      await db.walletTransfersTable.insert(transfer);
      await db.walletTransfersTable.insert({ ...transfer, isInternal: false });

      const records = await db.walletTransfersTable.fetchAll();
      expect(records).toHaveLength(1);
      expect(records[0].isInternal).toBe(false);
    } finally {
      await db.close();
    }
  });
});

function event(section: string, method: string, values: unknown[], extrinsicIndex = 2): RuntimeSystemEventRecord {
  const fieldNames: Record<string, string[]> = {
    'balances.BalanceSet': ['who', 'free'],
    'balances.Transfer': ['from', 'to', 'amount'],
    'ownership.BalanceSet': ['who', 'free'],
    'ownership.Transfer': ['from', 'to', 'amount'],
    'crosschainTransfer.TransferOutStarted': [
      'destinationChain',
      'transferId',
      'accountId',
      'asset',
      'amount',
      'mintingAuthorityTip',
    ],
    'crosschainTransfer.TransferToArgonSettled': ['transferId', 'transfer'],
    'crosschainTransfer.TransferToArgonFromSwapSettled': ['sourceChain', 'transfer', 'purchase', 'purchaseTick'],
    'transactionPayment.TransactionFeePaid': ['who', 'actualFee', 'tip'],
    'tokenGateway.AssetReceived': ['beneficiary', 'amount', 'source'],
    'tokenGateway.AssetTeleported': ['from', 'to', 'amount', 'dest', 'commitment'],
    'ownership.Burned': ['who', 'amount'],
    'ownership.Minted': ['who', 'amount'],
    'balances.Burned': ['who', 'amount'],
    'balances.Minted': ['who', 'amount'],
  };
  const names = fieldNames[`${section}.${method}`] ?? [];
  return {
    event: {
      section,
      method,
      data: Object.fromEntries(names.map((name, index) => [name, values[index]])),
    } as RuntimeSystemEventRecord['event'],
    phase: { type: 'ApplyExtrinsic', value: extrinsicIndex },
    topics: [],
  };
}
