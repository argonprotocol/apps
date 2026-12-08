import { afterEach, describe, expect, it } from 'vitest';
import { NetworkConfig, type IAllVaultStats, type IVaultFrameStats, type MiningFrames } from '@argonprotocol/apps-core';
import { VaultFinancials } from '../lib/financials/MyVault.ts';
import { getVaultBondEarnings } from '../lib/BondEarnings.ts';
import type { IVaultRevenueEventsRecord } from '../lib/db/VaultRevenueEventsTable.ts';
import type { ArgonBonds } from '../lib/ArgonBonds.ts';
import type { IBondLotHistoryRecord } from '../lib/db/BondLotHistoryTable.ts';

describe('vault frame earnings', () => {
  const initialNetwork = NetworkConfig.networkName;
  afterEach(() => {
    NetworkConfig.networkName = initialNetwork;
  });

  it.each(['mainnet', 'dev-docker'] as const)(
    'attributes frame earnings and annualizes each financial day on %s',
    network => {
      NetworkConfig.setNetwork(network);
      const date = new Date('2026-08-01T12:00:00Z');
      const frame: IVaultFrameStats = {
        frameId: 1,
        bitcoinFeeRevenue: 30n,
        bitcoinFeeCouponValueUsed: 10n,
        bitcoinLocksCreated: 1,
        securitization: 100_000n,
        securitizationActivated: 100_000n,
        treasuryPool: { vaultEarnings: 80n, totalEarnings: 80n, externalCapital: 0n, vaultCapital: 100_000n },
      };
      const stats: IAllVaultStats = {
        synchedToFrame: 5,
        argonotStakingByFrame: [],
        vaultsById: {
          7: {
            openedTick: NetworkConfig.rewardTicksPerFrame,
            baseline: { feeRevenue: 0n, bitcoinLocks: 0 },
            changesByFrame: [
              frame,
              { ...frame, frameId: 2, securitization: 200_000n },
              { ...frame, frameId: 4 },
              { ...frame, frameId: 5 },
            ],
          },
        },
      };
      const miningFrames: Pick<MiningFrames, 'framesById' | 'getForTick'> = {
        getForTick: tick => tick / NetworkConfig.rewardTicksPerFrame,
        framesById: Object.fromEntries(
          Array.from({ length: 6 }, (_, index) => {
            const frameId = index + 1;
            return [
              frameId,
              {
                frameId,
                frameStartTick: frameId * NetworkConfig.rewardTicksPerFrame,
                dateStart: new Date(
                  date.getTime() + (frameId - 1) * NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis,
                ),
                firstBlockNumber: frameId * 10,
                firstBlockHash: null,
                firstBlockTick: frameId * NetworkConfig.rewardTicksPerFrame,
                firstBlockSpecVersion: null,
              },
            ];
          }),
        ),
      };
      const pendingRevenueFrames = [
        { frameId: 5, uncollectedEarnings: 80n },
        { frameId: 4, uncollectedEarnings: 0n },
      ];
      const revenueHistory: IVaultRevenueEventsRecord[] = [
        {
          id: 1,
          source: 'vaultCollect',
          amount: 120n,
          blockNumber: 25,
          blockHash: '0x25',
          createdAt: date,
          updatedAt: date,
        },
        {
          id: 2,
          source: 'vaultBurn',
          frameId: 2,
          amount: 80n,
          blockNumber: 50,
          blockHash: '0x50',
          createdAt: date,
          updatedAt: date,
        },
        {
          id: 3,
          source: 'vaultCollect',
          amount: 120n,
          blockNumber: 55,
          blockHash: '0x55',
          createdAt: date,
          updatedAt: date,
        },
      ];
      const bonds: Pick<ArgonBonds['data'], 'bondLots' | 'bondHistory' | 'dailyEarnings' | 'isLoaded'> = {
        bondLots: [],
        bondHistory: [],
        dailyEarnings: [],
        isLoaded: true,
      };
      const revenueCoverage = { fromBlock: 0, throughBlock: 60 };
      const readRows = () =>
        VaultFinancials.getFrameEarningsHistory({
          vaultId: 7,
          stats,
          miningFrames,
          completedFrame: 5,
          bonds,
          bondEarnings: getVaultBondEarnings(bonds, 7, 5, revenueHistory, revenueCoverage, pendingRevenueFrames),
          pendingRevenueFrames,
          revenueHistory,
          revenueCoverage,
        })!;

      expect(
        readRows().map(({ frameId, earningsMicrogons, collectionStatus }) => ({
          frameId,
          earningsMicrogons,
          collectionStatus,
        })),
      ).toEqual([
        { frameId: 5, earningsMicrogons: 100n, collectionStatus: 'waiting' },
        { frameId: 4, earningsMicrogons: 100n, collectionStatus: 'collected' },
        { frameId: 3, earningsMicrogons: 0n, collectionStatus: 'none' },
        { frameId: 2, earningsMicrogons: 100n, collectionStatus: 'missed' },
        { frameId: 1, earningsMicrogons: 100n, collectionStatus: 'collected' },
      ]);
      expect(readRows().find(row => row.frameId === 1)?.apy).toBeCloseTo((1.001 ** 365 - 1) * 100, 8);
      expect(readRows().find(row => row.frameId === 2)?.apy).toBeCloseTo((1.0005 ** 365 - 1) * 100, 8);
      // A known-empty frame has no recorded capital from which to annualize a rate.
      expect(readRows().find(row => row.frameId === 3)?.apy).toBeUndefined();

      // Frame 5's fee was collected in frame 5; its later treasury payout is still pending.
      revenueHistory.push({
        id: 4,
        source: 'vaultCollect',
        amount: 80n,
        blockNumber: 60,
        blockHash: '0x60',
        createdAt: date,
        updatedAt: date,
      });
      pendingRevenueFrames[0].uncollectedEarnings = 0n;
      expect(
        readRows()
          .slice(0, 2)
          .map(row => row.collectionStatus),
      ).toEqual(['collected', 'collected']);
      // Expiry evidence stays attached to its earning frame after later collections.
      expect(readRows().find(row => row.frameId === 2)?.collectionStatus).toBe('missed');

      revenueCoverage.fromBlock = 15;
      expect(readRows().find(row => row.frameId === 1)?.collectionStatus).toBe('unavailable');
      // A retained runtime row proves collection without an older event history.
      expect(readRows()[0].collectionStatus).toBe('collected');
      stats.revenueBackfill = { throughFrame: 4, nextFrame: 4 };
      expect(readRows().find(row => row.frameId === 3)).toMatchObject({
        earningsMicrogons: undefined,
        collectionStatus: 'unavailable',
      });
      expect(readRows().find(row => row.frameId === 3)?.apy).toBeUndefined();
      frame.securitization = 0n;
      expect(readRows().find(row => row.frameId === 1)?.apy).toBeUndefined();
      const zeroIncomeFrame = stats.vaultsById[7].changesByFrame.find(row => row.frameId === 4)!;
      zeroIncomeFrame.bitcoinFeeRevenue = 0n;
      zeroIncomeFrame.bitcoinFeeCouponValueUsed = 0n;
      zeroIncomeFrame.treasuryPool = { ...zeroIncomeFrame.treasuryPool, vaultEarnings: 0n };
      expect(readRows().find(row => row.frameId === 4)?.apy).toBe(0);
    },
  );

  it('keeps a frame collected when only its bond-holder income is pending or missed', () => {
    const date = new Date('2026-08-01T12:00:00Z');
    const history: IBondLotHistoryRecord = {
      id: 1,
      accountId: '5SyntheticBondOwner',
      programType: 'Vault',
      bondLotId: 1,
      vaultId: 7,
      nativeAsset: 'ARGN',
      nativePrincipal: 10_000_000n,
      createdFrame: 1,
      releaseFrame: 3,
      firstObservedBlockNumber: 10,
      firstObservedBlockHash: '0x10',
      lastObservedBlockNumber: 40,
      participatedFrames: 1,
      cumulativeEarningsMicrogons: 500_000n,
      earningsDestination: 'VaultForFlexible',
      flexibilityHistory: [],
      flexibilityHistoryComplete: true,
      earningsBackfills: [],
      earningsComplete: true,
      earningsHistoryThroughFrame: 2,
      createdAt: date,
      updatedAt: date,
    };
    const bonds: Pick<ArgonBonds['data'], 'bondLots' | 'bondHistory' | 'dailyEarnings' | 'isLoaded'> = {
      isLoaded: true,
      bondLots: [],
      bondHistory: [history],
      dailyEarnings: [
        {
          accountId: history.accountId,
          programType: 'Vault',
          bondLotId: 1,
          frameId: 2,
          earningsMicrogons: 500_000n,
          earningsDestination: 'Vault',
          payoutBlockNumber: 30,
          payoutBlockHash: '0x30',
        },
      ],
    };
    const stats: IAllVaultStats = {
      synchedToFrame: 2,
      argonotStakingByFrame: [],
      vaultsById: {
        7: {
          openedTick: 2,
          baseline: { feeRevenue: 0n, bitcoinLocks: 0 },
          changesByFrame: [
            {
              frameId: 2,
              bitcoinFeeRevenue: 1_000_000n,
              bitcoinFeeCouponValueUsed: 0n,
              bitcoinLocksCreated: 1,
              securitization: 10_000_000n,
              securitizationActivated: 10_000_000n,
              treasuryPool: {
                vaultEarnings: 500_000n,
                totalEarnings: 500_000n,
                vaultCapital: 10_000_000n,
                externalCapital: 0n,
              },
            },
          ],
        },
      },
    };
    const miningFrames: Pick<MiningFrames, 'getForTick' | 'framesById'> = {
      getForTick: tick => tick,
      framesById: Object.fromEntries(
        [2, 3].map(frameId => [
          frameId,
          {
            frameId,
            dateStart: date,
            frameStartTick: frameId,
            firstBlockNumber: frameId * 10,
            firstBlockHash: null,
            firstBlockTick: frameId,
            firstBlockSpecVersion: null,
          },
        ]),
      ),
    };
    const pendingRevenueFrames = [{ frameId: 2, uncollectedEarnings: 500_000n }];
    const revenueCoverage = { fromBlock: 0, throughBlock: 40 };
    const revenueHistory: IVaultRevenueEventsRecord[] = [
      {
        id: 1,
        source: 'vaultCollect',
        amount: 1_000_000n,
        blockNumber: 25,
        blockHash: '0x25',
        createdAt: date,
        updatedAt: date,
      },
    ];
    const readRows = () =>
      VaultFinancials.getFrameEarningsHistory({
        vaultId: 7,
        stats,
        miningFrames,
        completedFrame: 2,
        bonds,
        pendingRevenueFrames,
        revenueHistory,
        revenueCoverage,
        bondEarnings: getVaultBondEarnings(bonds, 7, 2, revenueHistory, revenueCoverage, pendingRevenueFrames),
      })!;
    // The fee was collected before the treasury deposited the bond-holder's payout.
    expect(readRows()).toEqual([
      expect.objectContaining({ earningsMicrogons: 1_000_000n, collectionStatus: 'collected' }),
    ]);
    expect(readRows()[0].apy).toBe((1.1 ** 365 - 1) * 100);
    pendingRevenueFrames.length = 0;
    revenueHistory.push({
      id: 2,
      source: 'vaultBurn',
      frameId: 2,
      amount: 500_000n,
      blockNumber: 40,
      blockHash: '0x40',
      createdAt: date,
      updatedAt: date,
    });
    expect(readRows()).toEqual([
      expect.objectContaining({ earningsMicrogons: 1_000_000n, collectionStatus: 'collected' }),
    ]);
    // Missing payout attribution must not turn bond income into operator earnings.
    bonds.dailyEarnings[0].earningsMicrogons = undefined;
    expect(readRows()).toEqual([
      expect.objectContaining({ earningsMicrogons: undefined, collectionStatus: 'unavailable' }),
    ]);
    expect(readRows()[0].apy).toBeUndefined();
  });
});
