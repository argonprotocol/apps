import { describe, expect, it, vi } from 'vitest';
import { VaultHistory } from '../lib/recovery/MyVault.ts';
import { VaultFinancials } from '../lib/financials/MyVault.ts';
import { calculatePositionReturn } from '../lib/financials/index.ts';
import { createTestDb } from './helpers/db.ts';
import type { IBlockHeaderInfo, RuntimeSystemEventRecord } from '@argonprotocol/apps-core';

const vaultFinancials = new VaultFinancials({ vaults: { stats: undefined } } as any, {
  lastFinalizedCompletedFrameId: 0,
  data: { bondLots: [], bondHistory: [], dailyEarnings: [], isLoaded: true },
});

describe('VaultHistory financial positions', () => {
  it('recovers known-vault receipts without granting capital history from current ownership or live revenue', async () => {
    const db = await createTestDb();
    const history = new VaultHistory(Promise.resolve(db), '5owner', undefined, () => ({
      vaultId: 7,
      operatorAccountId: '5owner',
    }));
    const block = {
      blockNumber: 10,
      blockHash: '0x10',
      blockTime: Date.UTC(2026, 5, 1),
    } as IBlockHeaderInfo;
    const events: RuntimeSystemEventRecord[] = [7, 8].map(vaultId => ({
      event: { section: 'vaults', method: 'VaultCollected', data: { vaultId, revenue: 20n } },
      phase: { type: 'ApplyExtrinsic', value: 0 },
      topics: [],
    }));
    try {
      expect((await history.loadPositionHistory()).revenue).toEqual([]);
      await history.importBlock({ ...block, blockNumber: 9, blockHash: '0x9' }, [events[1]], 159);
      expect((await history.loadPositionHistory()).revenue).toEqual([]);
      await history.importBlock(block, [events[0]], 159);
      expect((await history.loadPositionHistory()).revenue).toMatchObject([{ source: 'vaultCollect', amount: 20n }]);
      await history.recordFinalizedRevenue(
        { ...block, blockNumber: 11, blockHash: '0x11' },
        [
          {
            event: {
              section: 'vaults',
              method: 'VaultRevenueUncollected',
              data: { vaultId: 7, frameId: 1, amount: 3n },
            },
            phase: { type: 'Initialization' },
            topics: [],
          },
        ],
        7,
        159,
      );
      await history.importBlock(
        { ...block, blockNumber: 12, blockHash: '0x12' },
        [
          {
            event: { section: 'vaults', method: 'FundsReleased', data: { vaultId: 7, amount: 99n } },
            phase: { type: 'ApplyExtrinsic', value: 0 },
            topics: [],
          },
        ],
        159,
      );
      await history.importBlock(block, [events[0]], 159);
      const restarted = new VaultHistory(Promise.resolve(db), '5owner');
      const restored = await restarted.loadPositionHistory();
      expect(restored.capital).toEqual([]);
      expect(restored.revenue.map(({ source, amount }) => ({ source, amount }))).toEqual([
        { source: 'vaultCollect', amount: 20n },
        { source: 'vaultBurn', amount: 3n },
      ]);
    } finally {
      await db.close();
    }
  });

  it('uses the currently configured default account instead of its construction-time address', async () => {
    let accountId = '5initial';
    const fetchAllByWallet = vi.fn(async (_address: string) => []);
    const fetchVaultIds = vi.fn(async (_address: string) => []);
    const history = new VaultHistory(
      Promise.resolve({
        syncStateTable: { get: async () => undefined },
        vaultCapitalHistoryTable: { revision: 0, fetchAllByWallet, fetchVaultIds },
        vaultRevenueEventsTable: { revision: 0, fetchAll: vi.fn(async () => []) },
      } as any),
      () => accountId,
    );

    await history.loadPositionHistory();
    accountId = '5configured';
    await history.loadPositionHistory();
    await history.importBlock({ blockNumber: 1 } as any, [], 159);

    expect(fetchAllByWallet.mock.calls.map(([address]) => address)).toEqual(['5initial', '5configured']);
    expect(fetchVaultIds).toHaveBeenCalledWith('5configured');
  });

  it('recovers one stored completed vault and assigns its revenue', async () => {
    const startedAt = new Date('2026-07-01T00:00:00Z');
    const endedAt = new Date('2026-07-03T00:00:00Z');
    const capital = [
      {
        id: 1,
        walletAddress: '5owner',
        vaultId: 7,
        eventType: 'created',
        securitization: 100n,
        blockNumber: 10,
        blockHash: '0x10',
        blockTime: startedAt,
        createdAt: new Date(),
      },
      {
        id: 2,
        walletAddress: '5owner',
        vaultId: 7,
        eventType: 'closed',
        securitizationRemaining: 40n,
        securitizationReleased: 60n,
        blockNumber: 20,
        blockHash: '0x20',
        blockTime: new Date('2026-07-02T00:00:00Z'),
        createdAt: new Date(),
      },
      {
        id: 3,
        walletAddress: '5owner',
        vaultId: 7,
        eventType: 'released',
        securitization: 40n,
        blockNumber: 25,
        blockHash: '0x25',
        blockTime: endedAt,
        createdAt: new Date(),
      },
    ];
    const revenue = [
      {
        id: 1,
        amount: 10n,
        source: 'vaultCollect',
        blockNumber: 15,
        blockHash: '0x15',
        blockTime: new Date('2026-07-01T12:00:00Z'),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: 2,
        amount: 20n,
        source: 'vaultCollect',
        blockNumber: 35,
        blockHash: '0x35',
        blockTime: new Date('2026-07-05T00:00:00Z'),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];
    const history = new VaultHistory(
      Promise.resolve({
        syncStateTable: { get: async () => undefined },
        vaultCapitalHistoryTable: {
          revision: 0,
          fetchAllByWallet: async () => capital,
        },
        vaultRevenueEventsTable: {
          revision: 0,
          fetchAll: async () => revenue,
        },
      } as any),
      '5owner',
    );

    const stored = await history.loadPositionHistory();
    const positions = vaultFinancials.createFinancialPositions({
      capitalHistory: stored.capital,
      revenueHistory: stored.revenue,
    });

    expect(positions).toHaveLength(1);
    const position = positions[0];
    expect(position.kind).toBe('vault');
    if (position.kind !== 'vault') throw new Error('Expected a vault investment position');

    expect(position).toMatchObject({
      id: 'vault:7',
      lifecycle: 'completed',
      currentValue: 0n,
      investedCost: 100n,
      paidIncome: 30n,
      settledPrincipalValue: 100n,
      startedAt,
      endedAt,
      capitalFlows: [
        { amount: 100n, occurredAt: startedAt },
        { amount: -60n, occurredAt: new Date('2026-07-02T00:00:00Z') },
        { amount: -40n, occurredAt: endedAt },
      ],
    });
    expect(position.revenueHistory).toEqual(revenue);
  });

  it('keeps lost capital in the return exposure instead of treating it as withdrawn', () => {
    const startedAt = new Date('2026-07-01T00:00:00Z');
    const endedAt = new Date('2026-07-31T00:00:00Z');
    const positions = vaultFinancials.createFinancialPositions({
      capitalHistory: [
        {
          vaultId: 7,
          eventType: 'created',
          securitization: 100n,
          blockTime: startedAt,
        },
        {
          vaultId: 7,
          eventType: 'capitalLost',
          amount: 20n,
          blockTime: new Date('2026-07-10T00:00:00Z'),
        },
        {
          vaultId: 7,
          eventType: 'closed',
          securitizationRemaining: 0n,
          securitizationReleased: 80n,
          blockTime: endedAt,
        },
      ] as any,
      revenueHistory: [],
    });

    expect(positions[0]).toMatchObject({
      capitalFlows: [
        { amount: 100n, occurredAt: startedAt },
        { amount: -80n, occurredAt: endedAt },
      ],
    });
    expect(calculatePositionReturn(positions).percent).toBe(-20);
  });

  it('excludes a completed vault until its closing time is known', () => {
    const positions = vaultFinancials.createFinancialPositions({
      capitalHistory: [
        {
          vaultId: 7,
          eventType: 'created',
          securitization: 100n,
          blockTime: new Date('2026-07-01T00:00:00Z'),
        },
        {
          vaultId: 7,
          eventType: 'closed',
          securitizationRemaining: 0n,
          securitizationReleased: 100n,
        },
      ] as any,
      revenueHistory: [],
    });

    expect(calculatePositionReturn(positions)).toMatchObject({
      availability: 'unavailable',
      eligiblePositionCount: 0,
    });
  });
});
