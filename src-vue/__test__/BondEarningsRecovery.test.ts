import BigNumber from 'bignumber.js';
import { reactive, watch } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { getOfflineRegistry, type PalletTreasuryBondLot } from '@argonprotocol/mainchain';
import {
  BondLot,
  MiningFrames,
  NetworkConfig,
  type BlockWatch,
  type IBlockHeaderInfo,
  type MainchainClients,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { Metadata, TypeRegistry, type Option } from '@polkadot/types';
import { getBundledMetadata, runtimeClient, toPlain } from '@argonprotocol/runtime-client';
import { ArgonBonds } from '../lib/ArgonBonds.ts';
import { getBondEarnings } from '../lib/BondEarnings.ts';
import { ArgonBondsFinancials } from '../lib/financials/ArgonBonds.ts';
import { VaultFinancials } from '../lib/financials/MyVault.ts';
import { calculatePositionReturn } from '../lib/financials/index.ts';
import type { IArgonAccountBalance } from '../lib/WalletsForArgon.ts';
import { VaultHistory } from '../lib/recovery/MyVault.ts';
import { ArgonBondsRecovery, didFailedReleaseRemoveHold, readHistoricalBondLot } from '../lib/recovery/ArgonBonds.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { SyncStateKeys } from '../lib/db/SyncStateTable.ts';

const registry = new TypeRegistry();
registry.setMetadata(
  new Metadata(registry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-161'))![1]),
  undefined,
  undefined,
  true,
);
const owner = registry.createType('AccountId32', `0x${'22'.repeat(32)}`).toString();
const block: IBlockHeaderInfo = {
  blockNumber: 150,
  blockHash: '0x150',
  parentHash: '0x149',
  blockTime: Date.UTC(2026, 6, 1),
  isFinalized: true,
  tick: 150,
  frameId: 10,
  author: owner,
};
const backfill: RuntimeSystemEventRecord = {
  event: {
    section: 'treasury',
    method: 'BondLotEarningsBackfilled',
    data: { bondLotId: 7, addedFrames: 2, addedEarnings: 2_000_000n },
  },
  phase: { type: 'ApplyExtrinsic', value: 1 },
  topics: [],
};

function storedLot(earnings: bigint, releaseFrameId: number | null = null, isFlexible = true) {
  return registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', {
    owner,
    program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
    bonds: 10,
    createdFrameId: 3,
    participatedFrames: 3,
    cumulativeEarnings: earnings,
    lastFrameEarningsFrameId: 9,
    lastFrameEarnings: 1_000_000n,
    releaseFrameId,
    releaseReason: releaseFrameId === null ? null : 'UserLiquidation',
    isFlexible,
    lockedFrameTerms: null,
  });
}

describe('native bond earnings recovery', () => {
  it('publishes backfill attribution atomically, preserves newer metrics, and retries after restart without duplicating income', async () => {
    const db = await createTestDb();
    const deployed = new TypeRegistry();
    const metadata = Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-159'))![1];
    deployed.setMetadata(new Metadata(deployed, metadata));
    const deployedLot = deployed.createType('Option<PalletTreasuryBondLot>', {
      owner,
      program: { Vault: { vaultId: 4, sharingPercent: 400_000, bonusPercent: 0 } },
      bonds: 10,
      createdFrameId: 6,
      participatedFrames: 0,
      cumulativeEarnings: 0,
      lastFrameEarningsFrameId: null,
      lastFrameEarnings: null,
      isFlexible: true,
      releaseReason: null,
      releaseFrameId: null,
    });
    const deployedCapital = {
      vaults: {
        4: {
          regularBondAllocations: [],
          flexibleBondsEligible: 10,
          flexibleProrata: 500_000_000_000_000_000n,
          eligibleBonds: 10,
        },
      },
    };
    const candidateCapital = {
      totalActiveBonds: 10,
      targetSecuritization: 100_000_000n,
      totalSecuritization: 100_000_000n,
      vaultSecuritizationPositions: {},
    };
    const candidateLots = [0n, 1_000_000n, 1_800_000n, 2_800_000n].map((earnings, index) =>
      registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', {
        ...Object.fromEntries(storedLot(earnings).unwrap()),
        createdFrameId: 6,
        participatedFrames: index,
        lastFrameEarningsFrameId: [null, 8, 8, 9][index],
        lastFrameEarnings: index === 0 ? null : 1_000_000n,
      }),
    );
    // Frame 7 pays the vault on 159. The upgrade seeds frame 8 without paying;
    // 160 pays frames 8 and 9 to the owner, with a separate metrics backfill between them.
    const snapshots = new Map(
      [
        { height: 100, frameId: 7, lot: deployedLot, capital: deployedCapital },
        { height: 125, frameId: 8, lot: deployedLot, capital: deployedCapital },
        { height: 149, frameId: 8, lot: candidateLots[0], capital: candidateCapital },
        { height: 150, frameId: 9, lot: candidateLots[1], capital: candidateCapital },
        { height: 175, frameId: 9, lot: candidateLots[2], capital: candidateCapital },
        { height: 200, frameId: 10, lot: candidateLots[3], capital: candidateCapital },
      ].map(({ height, frameId, lot, capital }) => {
        const source = lot.registry;
        const api = runtimeClient({
          runtimeVersion: { specVersion: source.createType('u32', height <= 125 ? 159 : 160) },
          query: {
            treasury: {
              bondLotIdsByAccount: { keys: async () => [{ args: [owner, 7] }] },
              bondLotById: Object.assign(async () => lot, { multi: async () => [lot] }),
              currentFrameVaultCapital: async () =>
                source.createType('Option<PalletTreasuryFrameVaultCapital>', { ...capital, frameId }),
              currentFrameArgonotBondParticipants: async () =>
                source.createType('Option<PalletTreasuryFrameArgonotBondParticipants>', null),
              bondLotsByVault: async () =>
                source.createType('PalletTreasuryVaultBondState', {
                  regularBondLots: [],
                  regularBonds: 0,
                  flexibleBonds: 10,
                  displacedFlexibleBonds: 0,
                  reservedBondSpace: 0,
                  lockedFrameTerms: null,
                }),
            },
            vaults: {
              revenuePerFrameByVault: async () =>
                deployed.createType('Vec<PalletVaultsVaultFrameRevenue>', [
                  { frameId: 7, treasuryTotalEarnings: 4_000_000n, treasuryVaultEarnings: 2_000_000n },
                ]),
            },
          },
        });
        return [height, api] as const;
      }),
    );
    const events = new Map<number, RuntimeSystemEventRecord[]>(
      [125, 150, 200].map((height, index) => [
        height,
        [
          {
            event: {
              section: 'treasury',
              method: 'FrameEarningsDistributed',
              data: {
                frameId: index + 7,
                bidPoolDistributed: height === 125 ? 4_000_000n : 1_000_000n,
                treasuryReserves: 0n,
                participatingVaults: 1,
                ...(height === 125
                  ? {}
                  : {
                      argonBondPoolDistributed: 1_000_000n,
                      stakePoolDistributed: 0n,
                      vaultPoolDistributed: 0n,
                      burned: 0n,
                    }),
              },
            },
            phase: { type: 'Initialization' },
            topics: [],
          },
        ],
      ]),
    );
    const backfillBlock = { ...block, blockNumber: 175, blockHash: '0x175', frameId: 9 };
    const earningsBackfill: RuntimeSystemEventRecord = {
      ...backfill,
      event: {
        section: 'treasury',
        method: 'BondLotEarningsBackfilled',
        data: { bondLotId: 7, addedFrames: 1, addedEarnings: 800_000n },
      },
    };
    const current = snapshots.get(200)!;
    const liveRegistry = getOfflineRegistry();
    const liveRecord = liveRegistry.createType('Option<PalletTreasuryBondLot>', candidateLots[3].toJSON());
    const liveApi = runtimeClient({
      registry: liveRegistry,
      query: {
        treasury: {
          bondLotIdsByAccount: { keys: async () => [{ args: [owner, 7] }] },
          bondLotById: Object.assign(async () => liveRecord, { multi: async () => [liveRecord] }),
        },
      },
    });
    const liveLot = (await BondLot.get(liveApi as any, 7, owner))!;
    const chainWatch = {
      finalizedBlockHeader: { ...block, blockNumber: 200, blockHash: '0x200' },
      getHeader: async (height: number) => ({ ...block, blockNumber: height, blockHash: `0x${height}` }),
      getApi: async (header: IBlockHeaderInfo) => {
        const height = [...snapshots.keys()].filter(value => value <= header.blockNumber).at(-1)!;
        return snapshots.get(height)!;
      },
      getEvents: async (header: IBlockHeaderInfo) => events.get(header.blockNumber) ?? [],
      getCurrentApi: async () => liveApi,
    };
    const miningFrames = {
      blockWatch: chainWatch,
      frames: [
        { frameId: 8, firstBlockNumber: 125, firstBlockSpecVersion: 159 },
        { frameId: 9, firstBlockNumber: 150, firstBlockSpecVersion: 160 },
        { frameId: 10, firstBlockNumber: 200, firstBlockSpecVersion: 160 },
      ],
      getFrameStart: async (frameId: number) => ({
        api: snapshots.get(
          new Map([
            [7, 100],
            [8, 125],
            [9, 150],
          ]).get(frameId)!,
        )!,
      }),
    } as unknown as MiningFrames;
    const createDomain = () => {
      const domain = new ArgonBonds(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
        { fetchMainchainRatesAtBlock: vi.fn() } as any,
        miningFrames,
        { defaultArgonAddress: owner } as any,
      );
      domain.data = reactive(domain.data) as ArgonBonds['data'];
      domain.data.currentFrameId = 10;
      return domain;
    };
    // 159 paid flexible yield to the vault without updating this lot's counters.
    const deployedSnapshot = (await readHistoricalBondLot(snapshots.get(125) as any, 7, owner))!;
    await db.bondLotHistoryTable.recordObservation({
      lot: deployedSnapshot,
      blockNumber: 125,
      blockHash: '0x125',
    });
    const imported = createDomain();
    imported.data.bondLots = [deployedSnapshot];
    await imported.refreshHistory();
    expect(imported.data.bondHistory[0]).toMatchObject({
      cumulativeEarningsMicrogons: 0n,
      participatedFrames: 0,
      flexibilityHistoryComplete: false,
    });
    expect(imported.getEarningsHistory(7).isComplete).toBe(false);

    const newerLot = (await readHistoricalBondLot(current as any, 7, owner))!;
    await db.bondLotHistoryTable.recordObservation({
      lot: newerLot,
      blockNumber: 200,
      blockHash: '0x200',
    });
    // The purchase frame was already scanned; missing daily history starts at frame 7.
    await db.bondLotHistoryTable.recordEarningsCoverage(owner, 6, 6);
    const incorrectEarnings = {
      accountId: owner,
      programType: 'Vault' as const,
      bondLotId: 7,
      frameId: 7,
      earningsMicrogons: 2_000_000n,
      earningsDestination: 'Vault' as const,
      payoutBlockNumber: 125,
      payoutBlockHash: '0x125',
    };
    await db.bondEarningsTable.upsert(incorrectEarnings);
    const domain = createDomain();
    domain.data.bondLots = [liveLot];
    domain.data.isLoaded = true;
    await domain.refreshHistory();
    let visiblePosition = new ArgonBondsFinancials(domain).createFinancialPositions({
      bondLots: domain.data.bondLots,
      historyRecords: domain.data.bondHistory,
      dailyEarnings: domain.data.dailyEarnings,
      completedFrame: 9,
      frameDates: new Map([[6, new Date(block.blockTime)]]),
    })[0];
    // Current Owner metrics do not prove that earlier vault-paid flexible income was recovered.
    expect(domain.data.bondHistory[0].earningsDestination).toBe('Owner');
    expect(domain.getEarningsHistory(7).isComplete).toBe(false);
    expect(visiblePosition.returnIsComplete).toBe(false);
    const stopObserver = watch(
      () => domain.data.financialRevision,
      () => {
        visiblePosition = new ArgonBondsFinancials(domain).createFinancialPositions({
          bondLots: domain.data.bondLots,
          historyRecords: domain.data.bondHistory,
          dailyEarnings: domain.data.dailyEarnings,
          completedFrame: 9,
          frameDates: new Map([[6, new Date(block.blockTime)]]),
        })[0];
      },
      { flush: 'sync' },
    );
    const earningsProgress: number[][] = [];
    await domain.recoverDailyEarnings(200, 0, (completed, total) => earningsProgress.push([completed, total]));
    expect(earningsProgress).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    await domain.publishRecoveredHistory();

    // Live metrics can include the backfill before its finalized event reaches local history.
    await domain.refreshBondLots(liveApi as any);
    expect(domain.data.bondHistory[0].earningsBackfills).toEqual([]);
    expect(visiblePosition).toMatchObject({ paidIncome: 2_800_000n, returnIsComplete: true });

    const visibleBefore = visiblePosition;
    const before = domain.data.bondHistory;
    const beforeEarnings = domain.data.dailyEarnings;
    const revision = domain.data.financialRevision;
    await domain.importHistoryBlock(backfillBlock, [earningsBackfill]);
    await db.execute(`
      CREATE TEMP TRIGGER FailBondBackfill
      BEFORE UPDATE OF earningsBackfills ON BondLotHistory
      WHEN NEW.earningsBackfills <> OLD.earningsBackfills
      BEGIN
        SELECT RAISE(ABORT, 'disk temporarily unavailable');
      END;
    `);
    await expect(domain.publishRecoveredHistory(200)).rejects.toThrow('disk temporarily unavailable');
    expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toBeNull();
    expect(domain.data.bondHistory).toBe(before);
    expect(visiblePosition).toEqual(visibleBefore);
    expect(domain.data.bondLots).toEqual([liveLot]);
    expect(domain.data.dailyEarnings).toEqual(beforeEarnings);
    expect(await db.bondEarningsTable.fetchAll(owner)).toEqual(beforeEarnings);
    expect(domain.data.bondHistory[0].earningsHistoryThroughFrame).toBe(9);
    expect((await db.bondLotHistoryTable.fetchAll(owner))[0].earningsBackfills).toEqual([]);
    await db.execute('DROP TRIGGER FailBondBackfill');
    await domain.publishRecoveredHistory(200);
    expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 200 });
    expect(domain.data.financialRevision).toBeGreaterThan(revision);
    expect(visiblePosition).toMatchObject({
      currentValue: 10_000_000n,
      paidIncome: 2_800_000n,
      returnIsComplete: true,
    });
    stopObserver();
    expect(domain.data.bondHistory[0]).toMatchObject({
      cumulativeEarningsMicrogons: 2_800_000n,
      lastObservedBlockNumber: 200,
      earningsBackfills: [{ addedEarnings: 800_000n }],
    });
    expect(domain.data.dailyEarnings).toEqual([
      expect.objectContaining({ frameId: 7, earningsMicrogons: 800_000n, earningsDestination: 'Vault' }),
      expect.objectContaining({ frameId: 8, earningsMicrogons: 1_000_000n, earningsDestination: 'Owner' }),
      expect.objectContaining({ frameId: 9, earningsMicrogons: 1_000_000n, earningsDestination: 'Owner' }),
    ]);
    expect(domain.getEarningsHistory(7)).toMatchObject({
      lifetimeEarnings: 2_800_000n,
      vaultEarnings: 800_000n,
      isComplete: true,
    });
    const restarted = createDomain();
    restarted.data.bondLots = [liveLot];
    restarted.data.isLoaded = true;
    await restarted.refreshHistory();
    await restarted.importHistoryBlock(backfillBlock, [earningsBackfill]);
    await restarted.recoverDailyEarnings(200, 0);
    await restarted.publishRecoveredHistory();
    const [position] = new ArgonBondsFinancials(restarted).createFinancialPositions({
      bondLots: restarted.data.bondLots,
      historyRecords: restarted.data.bondHistory,
      dailyEarnings: restarted.data.dailyEarnings,
      completedFrame: 9,
      frameDates: new Map([[6, new Date(block.blockTime)]]),
    });
    expect(restarted.data.bondHistory[0].earningsBackfills).toHaveLength(1);
    expect(restarted.data.dailyEarnings).toEqual(domain.data.dailyEarnings);
    expect(position).toMatchObject({ currentValue: 10_000_000n, paidIncome: 2_800_000n, returnIsComplete: true });
  });

  it.each([
    { payout: false, scheduledExit: false },
    { payout: true, scheduledExit: false },
    { payout: true, scheduledExit: true },
  ])(
    'retains deleted-lot earnings with payout=$payout and prior scheduled exit=$scheduledExit',
    async ({ payout, scheduledExit }) => {
      const db = await createTestDb();
      const releaseBlock = { ...block, frameId: 20 };
      const parent = runtimeClient({
        runtimeVersion: { specVersion: registry.createType('u32', 160) },
        consts: { treasury: { treasuryExitDelayFrames: 10n } },
        query: {
          treasury: {
            bondLotById: async () => storedLot(1_000_000n, scheduledExit ? 20 : null, !scheduledExit),
          },
        },
      });
      const current = runtimeClient({
        runtimeVersion: { specVersion: registry.createType('u32', 160) },
        query: {
          treasury: {
            bondLotById: async () =>
              registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', null),
          },
        },
      });
      const domain = new ArgonBonds(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
        { fetchMainchainRatesAtBlock: vi.fn() } as any,
        {
          blockWatch: {
            getHeader: async () => ({ ...releaseBlock, blockNumber: 149, blockHash: '0x149', frameId: 19 }),
            getParentHeader: async () => ({ ...releaseBlock, blockNumber: 149, blockHash: '0x149', frameId: 19 }),
            getApi: async (header: IBlockHeaderInfo) => (header.blockNumber === 149 ? parent : current),
          },
        } as unknown as MiningFrames,
        { defaultArgonAddress: owner } as any,
      );
      const events: RuntimeSystemEventRecord[] = [
        {
          event: {
            section: 'treasury',
            method: 'BondLotReleased',
            data: {
              frameId: 20,
              programId: { type: 'Vault', value: { vaultId: 4 } },
              accountId: owner,
              bondLotId: 7,
              bonds: 10,
            },
          },
          phase: { type: 'ApplyExtrinsic', value: 2 },
          topics: [],
        },
      ];
      if (!scheduledExit) {
        events.unshift(backfill, {
          ...backfill,
          event: {
            section: 'treasury',
            method: 'BondLotEarningsBackfilled',
            data: { bondLotId: 7, addedFrames: 1, addedEarnings: 500_000n },
          },
        });
      }
      if (payout)
        events.unshift({
          event: {
            section: 'treasury',
            method: 'FrameEarningsDistributed',
            data: {
              frameId: 19,
              bidPoolDistributed: 0n,
              stakePoolDistributed: 0n,
              argonBondPoolDistributed: 0n,
              vaultPoolDistributed: 0n,
              burned: 0n,
              treasuryReserves: 0n,
              participatingVaults: 0,
            },
          },
          phase: { type: 'Initialization' },
          topics: [],
        });
      if (scheduledExit) {
        await db.bondLotHistoryTable.recordRelease({
          lot: (await readHistoricalBondLot(parent as any, 7, owner))!,
          parentBlockNumber: 149,
          parentBlockHash: '0x149',
          release: {
            frameId: 20,
            blockNumber: 150,
            blockHash: releaseBlock.blockHash,
            blockTime: new Date(releaseBlock.blockTime),
            extrinsicIndex: 2,
            earningsComplete: false,
          },
        });
        expect((await db.bondLotHistoryTable.fetchAll(owner))[0].earningsComplete).toBe(false);
      }
      await domain.importHistoryBlock(releaseBlock, events);
      await domain.publishRecoveredHistory();
      const expectedEarnings = scheduledExit ? 1_000_000n : 3_500_000n;
      let expectedBackfills: Array<{ addedEarnings: bigint }> = [];
      if (!scheduledExit) {
        expectedBackfills = [{ addedEarnings: 2_000_000n }, { addedEarnings: 500_000n }];
      }
      expect(domain.data.bondHistory[0]).toMatchObject({
        releaseBlockNumber: 150,
        cumulativeEarningsMicrogons: expectedEarnings,
        earningsComplete: !payout || scheduledExit,
        earningsBackfills: expectedBackfills,
      });
      expect((await db.bondLotHistoryTable.fetchAll(owner))[0].earningsComplete).toBe(!payout || scheduledExit);
      const [position] = new ArgonBondsFinancials(domain).createFinancialPositions({
        historyRecords: domain.data.bondHistory,
        frameDates: new Map([[3, new Date(block.blockTime)]]),
      });
      expect(position).toMatchObject({
        lifecycle: 'completed',
        paidIncome: expectedEarnings,
        returnIsComplete: scheduledExit,
      });
    },
  );

  it('persists native earnings attribution when a release schedule is the first observed history', async () => {
    const db = await createTestDb();
    const client = runtimeClient({
      runtimeVersion: { specVersion: registry.createType('u32', 160) },
      query: { treasury: { bondLotById: async () => storedLot(1_000_000n, 12) } },
    });
    const domain = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      { fetchMainchainRatesAtBlock: vi.fn() } as any,
      { blockWatch: { getApi: async () => client } } as unknown as MiningFrames,
      { defaultArgonAddress: owner } as any,
    );
    await domain.importHistoryBlock(block, [
      {
        event: {
          section: 'treasury',
          method: 'BondLotReleaseScheduled',
          data: {
            programId: { type: 'Vault', value: { vaultId: 4 } },
            accountId: owner,
            bondLotId: 7,
            bonds: 10,
            releaseFrameId: 12,
            reason: { type: 'UserLiquidation' },
          },
        },
        phase: { type: 'ApplyExtrinsic', value: 1 },
        topics: [],
      },
    ]);
    await domain.publishRecoveredHistory();
    expect((await db.bondLotHistoryTable.fetchAll(owner))[0]).toMatchObject({
      earningsDestination: 'Owner',
      cumulativeEarningsMicrogons: 1_000_000n,
      lastObservedBlockNumber: 150,
      releaseFrame: 12,
      releaseReason: 'UserLiquidation',
    });
  });
});

it('keeps frozen displacement, zero payouts and missing payouts distinct across finalized ingestion, recovery and restart', async () => {
  const db = await createTestDb();
  const parent = { ...block, blockNumber: 149, blockHash: '0x149', frameId: 9 };
  const payoutEvent = {
    event: {
      section: 'treasury',
      method: 'FrameEarningsDistributed',
      data: {
        frameId: 9,
        bidPoolDistributed: 1_000_000n,
        stakePoolDistributed: 0n,
        argonBondPoolDistributed: 1_000_000n,
        vaultPoolDistributed: 0n,
        burned: 0n,
        treasuryReserves: 0n,
        participatingVaults: 1,
      },
    },
    phase: { type: 'Initialization' },
    topics: [],
  } satisfies RuntimeSystemEventRecord;
  const flexible = registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', {
    ...Object.fromEntries(storedLot(4_000_000n).unwrap()),
    lastFrameEarningsFrameId: 8,
    lockedFrameTerms: { bonds: 1, isFlexible: true },
  });
  const deleted = registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', {
    ...Object.fromEntries(storedLot(2_000_000n).unwrap()),
    bonds: 2,
    isFlexible: false,
    releaseFrameId: 10,
    releaseReason: 'UserLiquidation',
    lockedFrameTerms: { bonds: 2, isFlexible: false },
  });
  const stake = registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', {
    ...Object.fromEntries(storedLot(0n).unwrap()),
    program: { Argonot: null },
    bonds: 6,
    isFlexible: false,
    lastFrameEarningsFrameId: 8,
    lastFrameEarnings: 0n,
  });
  const paidStake = registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', {
    ...Object.fromEntries(stake.unwrap()),
    lastFrameEarningsFrameId: 9,
    participatedFrames: 1,
  });
  const snapshot = (lots: Map<number, ReturnType<typeof storedLot>>, earningFrame: number) =>
    runtimeClient({
      runtimeVersion: { specVersion: registry.createType('u32', 160) },
      query: {
        treasury: {
          bondLotIdsByAccount: { keys: async () => [...lots.keys()].map(id => ({ args: [owner, id] })) },
          bondLotById: Object.assign(
            async (id: number) =>
              lots.get(id) ?? registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', null),
            {
              multi: async (ids: number[]) =>
                ids.map(
                  id =>
                    lots.get(id) ??
                    registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', null),
                ),
            },
          ),
          currentFrameVaultCapital: async () =>
            registry.createType('Option<PalletTreasuryFrameVaultCapital>', {
              frameId: earningFrame,
              totalActiveBonds: 4,
              targetSecuritization: 100_000_000n,
              totalSecuritization: 100_000_000n,
              vaultSecuritizationPositions: {},
            }),
          currentFrameArgonotBondParticipants: async () =>
            registry.createType('Option<PalletTreasuryFrameArgonotBondParticipants>', {
              frameId: earningFrame,
              totalBonds: 2,
              bondLots: [{ bondLotId: 9, bonds: 2 }],
            }),
          bondLotsByVault: async () =>
            registry.createType('PalletTreasuryVaultBondState', {
              regularBonds: 100,
              flexibleBonds: 100,
              displacedFlexibleBonds: 0,
              reservedBondSpace: 0,
              lockedFrameTerms: { flexibleBonds: 3, displacedFlexibleBonds: 1 },
            }),
        },
      },
    });
  const before = snapshot(
    new Map([
      [7, flexible],
      [8, deleted],
      [9, stake],
    ]),
    9,
  );
  const paid = snapshot(
    new Map([
      [7, storedLot(5_000_000n)],
      [9, paidStake],
    ]),
    10,
  );
  const newer = snapshot(
    new Map([
      [7, storedLot(9_000_000n)],
      [9, paidStake],
    ]),
    11,
  );
  const blockWatch = {
    bestBlockHeader: parent,
    finalizedBlockHeader: parent,
    start: async () => undefined,
    events: { on: () => () => undefined },
    getHeader: async (height: number) => (height === 149 ? parent : block),
    getEvents: async (_header: IBlockHeaderInfo) => [payoutEvent],
    getApi: async (header: IBlockHeaderInfo) => (header.blockNumber === 150 ? paid : before),
    getCurrentApi: async () => newer,
  };
  const miningFrames = {
    blockWatch,
    load: async () => undefined,
    frames: [
      { frameId: 10, firstBlockNumber: 150, firstBlockSpecVersion: 160 },
      { frameId: 11, firstBlockNumber: 151, firstBlockSpecVersion: 160 },
    ],
    getFrameStart: async (frameId: number) => ({ api: frameId === 10 ? paid : before }),
    getFrameDate: () => new Date('2026-07-01T00:00:00Z'),
  } as unknown as MiningFrames;
  const createDomain = () => {
    const domain = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      { isLoadedPromise: Promise.resolve(), fetchMainchainRatesAtBlock: vi.fn() } as any,
      miningFrames,
      { defaultArgonAddress: owner } as any,
    );
    domain.data = reactive(domain.data) as ArgonBonds['data'];
    return domain;
  };
  await db.syncStateTable.upsert(SyncStateKeys.BondHistory, { accountId: owner, blockNumber: 149, blockHash: '0x149' });
  await db.bondLotHistoryTable.recordObservation({
    lot: (await readHistoricalBondLot(newer as any, 7, owner))!,
    blockNumber: 200,
    blockHash: '0x200',
  });
  await db.bondEarningsTable.upsert({
    accountId: owner,
    programType: 'Vault',
    bondLotId: 7,
    frameId: 8,
    bonds: 10,
    isFlexible: true,
    displacedMicrogons: 0n,
    earningsMicrogons: 3_000_000n,
    earningsDestination: 'Owner',
    payoutBlockNumber: 100,
    payoutBlockHash: '0x100',
  });
  const previousRows = await db.bondEarningsTable.fetchAll(owner);
  const domain = createDomain();
  await domain.load();
  await db.bondLotHistoryTable.recordObservation({
    lot: (await readHistoricalBondLot(before as any, 9, owner))!,
    blockNumber: 100,
    blockHash: '0x100',
    purchase: { blockTime: new Date('2026-07-01T00:00:00Z'), entryArgonotRateMicrogons: 1_000_000n },
  });
  await db.bondLotHistoryTable.recordEarningsCoverage(owner, 3, 8);
  let visible = domain.data.dailyEarnings;
  let visibleStakeHistory = domain.getEarningsHistory(9);
  const stop = watch(
    () => domain.data.financialRevision,
    () => {
      visible = domain.data.dailyEarnings;
      visibleStakeHistory = domain.getEarningsHistory(9);
    },
    { flush: 'sync' },
  );
  await db.execute(`CREATE TEMP TRIGGER FailDailyEarnings BEFORE INSERT ON BondEarnings
    BEGIN SELECT RAISE(ABORT, 'disk temporarily unavailable'); END`);
  blockWatch.finalizedBlockHeader = { ...block, frameId: 10 };
  await expect(domain.recordFinalizedTransaction(150)).rejects.toThrow('disk temporarily unavailable');
  expect(visible).toEqual(previousRows);
  expect(await db.bondEarningsTable.fetchAll(owner)).toEqual(previousRows);
  expect((await db.syncStateTable.get(SyncStateKeys.BondHistory))?.blockNumber).toBe(149);
  expect(domain.data.bondHistory.find(x => x.bondLotId === 7)?.cumulativeEarningsMicrogons).toBe(9_000_000n);
  await db.execute('DROP TRIGGER FailDailyEarnings');
  await domain.retryHistory();
  expect(visible).toEqual([
    previousRows[0],
    expect.objectContaining({
      bondLotId: 7,
      frameId: 9,
      bonds: 1,
      displacedMicrogons: 333_334n,
      earningsMicrogons: 1_000_000n,
    }),
    expect.objectContaining({ bondLotId: 8, bonds: 2, displacedMicrogons: 0n }),
    expect.objectContaining({ bondLotId: 9, bonds: 2, displacedMicrogons: 0n, earningsMicrogons: 0n }),
  ]);
  expect(visible.find(x => x.bondLotId === 8)?.earningsMicrogons == null).toBe(true);
  expect((await db.syncStateTable.get(SyncStateKeys.BondHistory))?.blockNumber).toBe(150);
  expect(domain.data.historyError).toBeUndefined();
  expect(domain.getEarningsHistory(7)).toMatchObject({ lifetimeEarnings: 9_000_000n, isComplete: false });
  expect(domain.getEarningsHistory(9)).toMatchObject({ lifetimeEarnings: 0n, isComplete: true });

  // Best-head counters can advance before this payout enters finalized daily history.
  const nextStake = registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', {
    ...Object.fromEntries(paidStake.unwrap()),
    participatedFrames: 2,
    cumulativeEarnings: 1_000_000n,
    lastFrameEarningsFrameId: 10,
    lastFrameEarnings: 1_000_000n,
  });
  const live = snapshot(
    new Map([
      [7, storedLot(9_000_000n)],
      [9, nextStake],
    ]),
    11,
  );
  domain.data.currentFrameId = 11;
  await domain.refreshBondLots(live as any);
  expect(visibleStakeHistory).toMatchObject({ lifetimeEarnings: 0n, isComplete: true });
  expect(visible.filter(record => record.bondLotId === 9)).toHaveLength(1);
  const positions = new ArgonBondsFinancials(domain).createFinancialPositions({
    bondLots: domain.data.bondLots,
    historyRecords: domain.data.bondHistory,
    dailyEarnings: domain.data.dailyEarnings,
    completedFrame: 10,
    frameDates: new Map([[3, new Date(block.blockTime)]]),
  });
  expect(positions.find(position => position.bondLot?.id === 9)).toMatchObject({
    paidIncome: 0n,
    returnIsComplete: true,
  });

  const nextBlock = { ...block, blockNumber: 151, blockHash: '0x151', parentHash: '0x150', frameId: 11 };
  const nextPayout = {
    ...payoutEvent,
    event: {
      ...payoutEvent.event,
      data: {
        ...payoutEvent.event.data,
        frameId: 10,
        stakePoolDistributed: 1_000_000n,
        bidPoolDistributed: 2_000_000n,
      },
    },
  } satisfies RuntimeSystemEventRecord;
  blockWatch.getHeader = async height => {
    if (height === 149) return parent;
    return height === 151 ? nextBlock : block;
  };
  blockWatch.getEvents = async header => [header.blockNumber === 151 ? nextPayout : payoutEvent];
  blockWatch.getApi = async header => {
    if (header.blockNumber === 151) return live;
    return header.blockNumber === 150 ? paid : before;
  };
  blockWatch.getCurrentApi = async () => live;
  blockWatch.finalizedBlockHeader = nextBlock;
  await domain.recordFinalizedTransaction(151);
  expect(visibleStakeHistory).toMatchObject({ lifetimeEarnings: 1_000_000n, isComplete: true });
  expect(visible.filter(record => record.bondLotId === 9)).toEqual([
    expect.objectContaining({ frameId: 9, earningsMicrogons: 0n }),
    expect.objectContaining({ frameId: 10, earningsMicrogons: 1_000_000n }),
  ]);
  // A new live payout must not invalidate the prior coherent positive return.
  const financials = new ArgonBondsFinancials(domain);
  const totals = BondLot.getTotals(domain.data.bondLots);
  const account = {
    address: owner,
    microgonHolds: [{ id: { type: 'Treasury' }, amount: totals.totalBondMicrogons }],
    micronotHolds: [{ id: { type: 'Treasury' }, amount: totals.totalArgonotBondMicronots }],
  } as IArgonAccountBalance;
  const previousPosition = (await financials.loadPositions({ account })).find(position => position.bondLot?.id === 9)!;
  const previousReturn = calculatePositionReturn([previousPosition]);
  expect(previousReturn.availability).toBe('available');
  expect(previousReturn.apy).toBeGreaterThan(0);

  const laterStake = registry.createType<Option<PalletTreasuryBondLot>>('Option<PalletTreasuryBondLot>', {
    ...Object.fromEntries(nextStake.unwrap()),
    participatedFrames: 3,
    cumulativeEarnings: 2_000_000n,
    lastFrameEarningsFrameId: 11,
  });
  const later = snapshot(
    new Map([
      [7, storedLot(9_000_000n)],
      [9, laterStake],
    ]),
    12,
  );
  const laterBlock = { ...nextBlock, blockNumber: 152, blockHash: '0x152', parentHash: '0x151', frameId: 12 };
  blockWatch.finalizedBlockHeader = laterBlock;
  blockWatch.getCurrentApi = async () => later;
  await domain.refreshBondLots(later as any);
  const pendingPosition = (await financials.loadPositions({ account })).find(position => position.bondLot?.id === 9)!;
  expect(pendingPosition.paidIncome).toBe(1_000_000n);
  expect(calculatePositionReturn([pendingPosition])).toMatchObject({
    availability: 'available',
    paidIncome: previousReturn.paidIncome,
    percent: previousReturn.percent,
    apy: previousReturn.apy,
  });
  expect(calculatePositionReturn([pendingPosition]).isStale).toBeUndefined();

  blockWatch.getHeader = async height => (height === 152 ? laterBlock : nextBlock);
  blockWatch.getApi = async header => (header.blockNumber === 152 ? later : live);
  blockWatch.getEvents = async () => [
    {
      ...nextPayout,
      event: { ...nextPayout.event, data: { ...nextPayout.event.data, frameId: 11 } },
    },
  ];
  await db.execute(`CREATE TEMP TRIGGER FailDailyEarnings BEFORE INSERT ON BondEarnings
    BEGIN SELECT RAISE(ABORT, 'disk temporarily unavailable'); END`);
  await expect(domain.recordFinalizedTransaction(152)).rejects.toThrow('disk temporarily unavailable');
  const failedPosition = (await financials.loadPositions({ account })).find(position => position.bondLot?.id === 9)!;
  expect(calculatePositionReturn([failedPosition])).toMatchObject({ apy: previousReturn.apy, isStale: true });
  await db.execute('DROP TRIGGER FailDailyEarnings');
  await domain.retryHistory();
  const updatedPosition = (await financials.loadPositions({ account })).find(position => position.bondLot?.id === 9)!;
  expect(updatedPosition).toMatchObject({ paidIncome: 2_000_000n, returnIsComplete: true });
  expect(calculatePositionReturn([updatedPosition]).isStale).toBeUndefined();

  stop();
  const durable = await db.bondEarningsTable.fetchAll(owner);
  const restarted = createDomain();
  await restarted.load();
  restarted.beginHistoryReplay();
  await restarted.recoverDailyEarnings(152, 0);
  await restarted.publishRecoveredHistory();
  expect(restarted.data.dailyEarnings).toEqual(durable);
  expect(restarted.data.bondHistory.find(x => x.bondLotId === 7)?.cumulativeEarningsMicrogons).toBe(9_000_000n);
});

it.each([157, 159])('recovers flexible payouts from runtime %s', async specVersion => {
  const deployed = new TypeRegistry();
  const metadata = Object.entries(getBundledMetadata()).find(([key]) => key.endsWith(`-${specVersion}`))![1];
  deployed.setMetadata(new Metadata(deployed, metadata));
  const flexibilityField = specVersion === 157 ? 'isBackfill' : 'isFlexible';
  const lots = new Map(
    [7, 8].map(id => [
      id,
      deployed.createType('Option<PalletTreasuryBondLot>', {
        owner,
        program: {
          Vault: {
            vaultId: 4,
            sharingPercent: id === 7 ? 400_000 : 500_000,
            bonusPercent: id === 7 ? 100_000 : 200_000,
          },
        },
        bonds: id - 6,
        createdFrameId: 3,
        participatedFrames: 0,
        cumulativeEarnings: 0,
        lastFrameEarningsFrameId: null,
        lastFrameEarnings: null,
        [flexibilityField]: true,
        releaseReason: null,
        releaseFrameId: null,
      }),
    ]),
  );
  let participation;
  let bondState;
  if (specVersion === 157) {
    participation = {
      bondLotAllocations: [],
      backfillBondsEligible: 2,
      backfillProrata: 500_000_000_000_000_000n,
      eligibleBonds: 2,
    };
    bondState = { bondLots: [], backfillBonds: 3, backfillBondsReserved: 0 };
  } else {
    participation = {
      regularBondAllocations: [],
      flexibleBondsEligible: 2,
      flexibleProrata: 500_000_000_000_000_000n,
      eligibleBonds: 2,
    };
    bondState = { regularBondLots: [], flexibleBonds: 3, reservedBondSpace: 0 };
  }
  const frameCapital = deployed.createType('Option<PalletTreasuryFrameVaultCapital>', {
    frameId: 9,
    vaults: { 4: participation },
  });
  const api = (hasLots: boolean) =>
    runtimeClient({
      runtimeVersion: { specVersion: deployed.createType('u32', specVersion) },
      query: {
        treasury: {
          bondLotIdsByAccount: {
            keys: async () => (hasLots ? [...lots.keys()].map(id => ({ args: [owner, id] })) : []),
          },
          bondLotById: Object.assign(async (id: number) => lots.get(id), {
            multi: async (ids: number[]) => ids.map(id => lots.get(id)),
          }),
          currentFrameVaultCapital: async () => frameCapital,
          currentFrameArgonotBondParticipants: async () =>
            deployed.createType('Option<PalletTreasuryFrameArgonotBondParticipants>', null),
          bondLotsByVault: async () => deployed.createType('PalletTreasuryVaultBondState', bondState),
        },
        vaults: {
          revenuePerFrameByVault: async () =>
            deployed.createType('Vec<PalletVaultsVaultFrameRevenue>', [
              { frameId: 9, treasuryTotalEarnings: 11n, treasuryVaultEarnings: 5n },
            ]),
        },
      },
    });
  const start = api(true);
  const payout = api(false);
  const db = await createTestDb();
  const events: RuntimeSystemEventRecord[] = [
    {
      event: {
        section: 'treasury',
        method: 'FrameEarningsDistributed',
        data: {
          frameId: 9,
          bidPoolDistributed: 11n,
          treasuryReserves: 0n,
          participatingVaults: 1,
        },
      },
      phase: { type: 'Initialization' },
      topics: [],
    },
  ];
  const domain = new ArgonBonds(
    Promise.resolve(db),
    { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
    { fetchMainchainRatesAtBlock: vi.fn() } as any,
    {
      frames: Array.from({ length: 8 }, (_, i) => ({
        frameId: i + 3,
        firstBlockNumber: 101 + i * 7,
        firstBlockSpecVersion: specVersion,
      })),
      getFrameStart: async () => ({ api: start }),
      blockWatch: {
        getHeader: async (height: number) => ({ ...block, blockNumber: height }),
        getApi: async (header: IBlockHeaderInfo) => (header.blockNumber === 150 ? payout : start),
        getEvents: async () => events,
      },
    } as unknown as MiningFrames,
    { defaultArgonAddress: owner } as any,
  );
  // Both lots have already left current storage; lifecycle recovery supplies their historical identity.
  for (const id of lots.keys()) {
    await domain.importHistoryBlock({ ...block, blockNumber: 100 }, [
      {
        event: {
          section: 'treasury',
          method: 'BondLotPurchased',
          data: {
            programId: { type: 'Vault', value: { vaultId: 4 } },
            accountId: owner,
            bondLotId: id,
            bonds: id - 6,
          },
        },
        phase: { type: 'ApplyExtrinsic', value: 1 },
        topics: [],
      },
    ]);
  }
  await domain.recoverDailyEarnings(150, 0);
  await domain.publishRecoveredHistory();
  expect(domain.data.dailyEarnings).toEqual([
    expect.objectContaining({
      bondLotId: 7,
      earningsMicrogons: 1n,
      earningsDestination: 'Vault',
      bonds: 1,
      displacedMicrogons: 333_334n,
    }),
    expect.objectContaining({
      bondLotId: 8,
      earningsMicrogons: 2n,
      earningsDestination: 'Vault',
      bonds: 2,
      displacedMicrogons: 666_667n,
    }),
  ]);
  // Recovery must retain attribution after both lots have left current storage.
  for (const id of lots.keys()) {
    await domain.importHistoryBlock(
      { ...block, blockNumber: 151, blockHash: '0x151', blockTime: block.blockTime + 86_400_000 },
      [
        {
          event: {
            section: 'treasury',
            method: 'BondLotReleased',
            data: {
              frameId: 10,
              programId: { type: 'Vault', value: { vaultId: 4 } },
              accountId: owner,
              bondLotId: id,
              bonds: id - 6,
            },
          },
          phase: { type: 'ApplyExtrinsic', value: 1 },
          topics: [],
        },
      ],
    );
  }
  await domain.publishRecoveredHistory();
  domain.data.isLoaded = true;
  domain.data.currentFrameId = 10;
  const bondPositions = new ArgonBondsFinancials(domain).createFinancialPositions({
    historyRecords: domain.data.bondHistory,
    dailyEarnings: domain.data.dailyEarnings,
    frameDates: new Map([[3, new Date(block.blockTime)]]),
  });
  expect(bondPositions).toEqual([
    expect.objectContaining({
      lifecycle: 'completed',
      currentValue: 0n,
      paidIncome: 1n,
      settledPrincipalValue: 1_000_000n,
    }),
    expect.objectContaining({
      lifecycle: 'completed',
      currentValue: 0n,
      paidIncome: 2n,
      settledPrincipalValue: 2_000_000n,
    }),
  ]);
  const vaultHistory = new VaultHistory(Promise.resolve(db), owner);
  await vaultHistory.importBlock(
    { ...block, blockNumber: 90, blockHash: '0x90' },
    [
      {
        event: {
          section: 'vaults',
          method: 'VaultCreated',
          data: {
            vaultId: 4,
            operatorAccountId: owner,
            securitization: 100_000_000n,
            securitizationRatio: new BigNumber(1),
          },
        },
        phase: { type: 'ApplyExtrinsic', value: 1 },
        topics: [],
      },
    ],
    specVersion,
  );
  const burnEvents: RuntimeSystemEventRecord[] = [9, 10].map(frameId => ({
    event: { section: 'vaults', method: 'VaultRevenueUncollected', data: { vaultId: 4, frameId, amount: 5n } },
    phase: { type: 'Initialization' },
    topics: [],
  }));
  const expired = { ...block, blockNumber: 160, blockHash: '0x160' };
  for (let height = 150; height <= 160; height += 1) {
    await vaultHistory.recordFinalizedRevenue(
      { ...block, blockNumber: height },
      height === 160 ? burnEvents : [],
      4,
      specVersion,
    );
  }
  await vaultHistory.importBlock(expired, burnEvents, specVersion);
  await vaultHistory.recordFinalizedRevenue(
    { ...block, blockNumber: 161, blockHash: '0x161' },
    [
      {
        event: { section: 'vaults', method: 'VaultCollected', data: { vaultId: 4, revenue: 6n } },
        phase: { type: 'ApplyExtrinsic', value: 1 },
        topics: [],
      },
    ],
    4,
    specVersion,
  );
  const restartedHistory = new VaultHistory(Promise.resolve(db), owner);
  const recovered = await restartedHistory.loadPositionHistory();
  expect(recovered.revenue.map(({ source, frameId, amount }) => ({ source, frameId, amount }))).toEqual([
    { source: 'vaultBurn', frameId: 9, amount: 5n },
    { source: 'vaultBurn', frameId: 10, amount: 5n },
    { source: 'vaultCollect', frameId: undefined, amount: 6n },
  ]);
  const vaultSource = new VaultFinancials({ vaults: { operatorNamesByVaultId: {} } } as any, {
    data: domain.data,
    lastFinalizedCompletedFrameId: 9,
  });
  const [vaultPosition] = vaultSource.createFinancialPositions({
    liveVault: { vaultId: 4, securitization: 100_000_000n, isClosed: false } as any,
    account: {
      microgonHolds: [{ id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: 100_000_000n }],
      micronotHolds: [],
    } as any,
    capitalHistory: recovered.capital,
    revenueHistory: recovered.revenue,
    revenueCoverage: recovered.revenueCoverage,
  });
  // The vault missed collection, so the lost bond income offsets its own six
  // microgons of collected income. Custody and total account profit stay exact.
  expect(vaultPosition).toMatchObject({
    currentValue: 100_000_000n,
    investedCost: 100_000_000n,
    paidIncome: 6n,
    performanceEndingCapital: 100_000_003n,
  });
  expect(calculatePositionReturn([...bondPositions, vaultPosition]).returnAmount).toBe(6n);
});

describe('failed bond release reconstruction', () => {
  it.each([
    {
      description: 'recognizes a failed Vault release alongside an Argonot purchase',
      releasedProgram: 'Vault' as const,
      purchasedProgram: 'Argonot' as const,
      holdPallet: 'balances' as const,
      purchasedLotExists: true,
      expected: true,
    },
    {
      description: 'recognizes a failed Argonot release alongside a Vault purchase',
      releasedProgram: 'Argonot' as const,
      purchasedProgram: 'Vault' as const,
      holdPallet: 'ownership' as const,
      purchasedLotExists: true,
      expected: true,
    },
    {
      description: 'rejects a failed Vault release alongside a Vault purchase',
      releasedProgram: 'Vault' as const,
      purchasedProgram: 'Vault' as const,
      holdPallet: 'balances' as const,
      purchasedLotExists: true,
      expected: false,
    },
    {
      description: 'rejects reconciliation when the purchased lot is unavailable',
      releasedProgram: 'Vault' as const,
      purchasedProgram: 'Argonot' as const,
      holdPallet: 'balances' as const,
      purchasedLotExists: false,
      expected: false,
    },
  ])('$description', async ({ releasedProgram, purchasedProgram, holdPallet, purchasedLotExists, expected }) => {
    const releasedLotId = 10;
    const purchasedLotId = 11;
    const principal = 10_000_000n;
    const releasedCodec = releaseLot({
      owner,
      bonds: 10,
      programType: releasedProgram,
      releaseReason: 'UserLiquidation',
    });
    const purchasedCodec = releaseLot({ owner, bonds: 5, programType: purchasedProgram });
    const releasedLot = new BondLot(releasedLotId, toPlain(releasedCodec) as any, owner);
    const parentApi = {
      runtimeVersion: { specVersion: registry.createType('u32', 160) },
      query: {
        treasury: {
          bondLotById: vi.fn(async (id: number) => (id === releasedLotId ? toPlain(releasedCodec) : null)),
        },
        [holdPallet]: {
          holds: vi.fn(async () => [{ id: { type: 'Treasury' }, amount: principal }]),
        },
      },
    };
    const api = {
      runtimeVersion: { specVersion: registry.createType('u32', 160) },
      query: {
        treasury: {
          bondLotById: vi.fn(async (id: number) =>
            purchasedLotExists && id === purchasedLotId ? toPlain(purchasedCodec) : null,
          ),
        },
        [holdPallet]: { holds: vi.fn(async () => []) },
      },
    };
    const events = [
      {
        event: {
          section: 'treasury',
          method: 'CouldNotReleaseBondLot',
          data: {
            frameId: 2,
            programId: releasedProgram === 'Vault' ? { type: 'Vault', value: { vaultId: 1 } } : { type: 'Argonot' },
            bondLotId: releasedLotId,
            accountId: owner,
            amount: principal,
            dispatchError: { type: 'ConsumerRemaining' },
          },
        },
        phase: { type: 'Initialization' },
        topics: [],
      },
      {
        event: {
          section: 'treasury',
          method: 'BondLotPurchased',
          data: {
            programId: purchasedProgram === 'Vault' ? { type: 'Vault', value: { vaultId: 1 } } : { type: 'Argonot' },
            bondLotId: purchasedLotId,
            accountId: owner,
            bonds: 5,
          },
        },
        phase: { type: 'ApplyExtrinsic', value: 1 },
        topics: [],
      },
    ];

    await expect(
      didFailedReleaseRemoveHold({
        accountId: owner,
        lot: releasedLot,
        events: events as any,
        parentApi: parentApi as any,
        api: api as any,
      }),
    ).resolves.toBe(expected);
  });
  function releaseLot({
    owner,
    bonds,
    programType,
    releaseReason,
  }: {
    owner: string;
    bonds: number;
    programType: 'Vault' | 'Argonot';
    releaseReason?: 'UserLiquidation';
  }) {
    let program: object = { Argonot: null };
    if (programType === 'Vault') program = { Vault: { vaultId: 1, sharingPercent: 0, bonusPercent: 0 } };
    return registry.createType('PalletTreasuryBondLot', {
      owner,
      program,
      bonds,
      isFlexible: false,
      createdFrameId: 1,
      participatedFrames: 0,
      lastFrameEarningsFrameId: null,
      lastFrameEarnings: null,
      cumulativeEarnings: 0,
      releaseFrameId: releaseReason ? 2 : null,
      releaseReason: releaseReason ?? null,
      lockedFrameTerms: null,
    });
  }
});

it('publishes indexed bond income after collection without losing first-block participation, and retries the durable handoff', async () => {
  const currentRegistry = getOfflineRegistry();
  const db = await createTestDb();
  const parent = { ...block, blockNumber: 149, blockHash: '0x149', frameId: 9 };
  const first = { ...parent, blockNumber: 140, blockHash: '0x140' };
  const beforeFirst = { ...first, blockNumber: 139, blockHash: '0x139', frameId: 8 };
  const allocated: RuntimeSystemEventRecord = {
    phase: { type: 'Initialization' },
    topics: [],
    event: {
      section: 'treasury',
      method: 'FrameEarningsAllocated',
      data: {
        frameId: 9,
        bidPoolAllocated: 3_000n,
        bondEarnings: 3_000n,
        stakeEarnings: 0n,
        bitcoinEarnings: 0n,
        vaultEarnings: 0n,
        reservedFromCirculation: 0n,
        participatingVaults: 1,
      },
    },
  };
  const nativeLots = (released: boolean) =>
    new Map(
      [7, 8].map(id => [
        id,
        currentRegistry.createType('Option<PalletTreasuryBondLot>', {
          owner,
          program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
          bonds: id === 7 ? 2 : 1,
          createdFrameId: 8,
          releaseReason: id === 8 && released ? 'UserLiquidation' : null,
          releaseFrameId: id === 8 && released ? 12 : null,
        }),
      ]),
    );
  const snapshot = (released: boolean, collected: boolean) => {
    const lots = nativeLots(released);
    return runtimeClient({
      runtimeVersion: { specVersion: currentRegistry.createType('u32', 163) },
      consts: { treasuryPositions: { maxEarningChangesPerCall: currentRegistry.createType('u32', 64) } },
      query: {
        miningSlot: {
          frameStartBlockNumbers: async () => currentRegistry.createType('Vec<u32>', [150, 140]),
        },
        treasury: {
          bondLotIdsByAccount: { keys: async () => [...lots.keys()].map(id => ({ args: [owner, id] })) },
          bondLotById: Object.assign(async (id: number) => lots.get(id), {
            multi: async (ids: number[]) => ids.map(id => lots.get(id)),
          }),
        },
        treasuryPositions: {
          positionsByAccount: async () =>
            currentRegistry.createType('Option<PalletTreasuryPositionsPosition>', {
              earningPositions: {
                bonds: {
                  quantity: collected ? 2 : 3,
                  checkpoint: { index: collected ? 1_000_000_000_000_000_000_000n : 0 },
                },
              },
              collected: { bondEarnings: collected ? 3_000 : 0 },
            }),
          earningsIndexes: async () =>
            currentRegistry.createType('PalletTreasuryPositionsEarningsIndexState', {
              values: { bonds: collected ? 1_000_000_000_000_000_000_000n : 0 },
              startFrame: 9,
              lastProcessedFrame: collected ? 9 : 8,
            }),
        },
      },
    });
  };
  const start = snapshot(false, false);
  const released = snapshot(true, false);
  const paid = snapshot(true, true);
  const watchState = {
    bestBlockHeader: parent,
    finalizedBlockHeader: parent as IBlockHeaderInfo,
    events: { on: () => () => undefined },
    start: async () => undefined,
    getHeader: async (height: number) => {
      if (height === 139) return beforeFirst;
      if (height === 140) return first;
      if (height === 149) return parent;
      return block;
    },
    getEvents: async (header: IBlockHeaderInfo) => (header.blockNumber === 150 ? [allocated] : []),
    getApi: async (header: IBlockHeaderInfo) => {
      if (header.blockNumber === 139) return start;
      if (header.blockNumber === 150) return paid;
      return released;
    },
    getCurrentApi: async () => paid,
  };
  const miningFrames = {
    blockWatch: watchState,
    load: async () => undefined,
    frames: [
      { frameId: 9, firstBlockNumber: 140, firstBlockSpecVersion: 162 },
      { frameId: 10, firstBlockNumber: 150, firstBlockSpecVersion: 162 },
    ],
    getFrameStart: async () => ({ frame: { firstBlockNumber: 140 }, api: released }),
    framesById: { 9: { firstBlockNumber: 140 } },
  } as unknown as MiningFrames;
  const createDomain = () => {
    const domain = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      { isLoadedPromise: Promise.resolve() } as any,
      miningFrames,
      { defaultArgonAddress: owner } as any,
    );
    domain.data = reactive(domain.data) as ArgonBonds['data'];
    return domain;
  };
  await db.syncStateTable.upsert(SyncStateKeys.BondHistory, { accountId: owner, blockNumber: 149, blockHash: '0x149' });
  const domain = createDomain();
  await domain.load();
  const liveLot = domain.data.bondLots.find(lot => lot.id === 7)!;
  expect(liveLot.earningsDestination).toBe('Collect');
  expect(
    getBondEarnings(
      liveLot,
      domain.data.bondHistory.find(history => history.bondLotId === 7),
      domain.data.dailyEarnings,
      9,
    ).attributionIsComplete,
  ).toBe(false);
  let visible = domain.data.dailyEarnings;
  const stop = watch(
    () => domain.data.financialRevision,
    () => {
      visible = domain.data.dailyEarnings;
    },
    { flush: 'sync' },
  );
  await domain.beginHistoryReplay();
  await domain.recoverDailyEarnings(150, 139);
  await db.execute(
    "CREATE TEMP TRIGGER FailIndexedIncome BEFORE INSERT ON BondEarnings BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END",
  );
  await expect(domain.publishRecoveredHistory(150)).rejects.toThrow('storage unavailable');
  expect(visible).toEqual([]);
  expect(await db.bondEarningsTable.fetchAll(owner)).toEqual([]);
  await db.execute('DROP TRIGGER FailIndexedIncome');
  watchState.finalizedBlockHeader = block;
  await domain.publishRecoveredHistory(150);
  expect(visible).toEqual([
    expect.objectContaining({ bondLotId: 7, earningsMicrogons: 2_000n, earningsDestination: 'Collect' }),
    expect.objectContaining({ bondLotId: 8, earningsMicrogons: 1_000n, earningsDestination: 'Collect' }),
  ]);
  expect(domain.getEarningsHistory(7).lifetimeEarnings).toBe(2_000n);
  const positions = new ArgonBondsFinancials(domain).createFinancialPositions({
    bondLots: domain.data.bondLots,
    historyRecords: domain.data.bondHistory,
    dailyEarnings: visible,
    completedFrame: 9,
    frameDates: new Map([[8, new Date(block.blockTime - 86_400_000)]]),
  });
  const returns = calculatePositionReturn(positions, {
    positions,
    observation: { observedAt: new Date(block.blockTime) },
  });
  expect(returns.paidIncome).toBe(3_000n);
  expect(returns.apy).toBeCloseTo((Math.pow(1.001, 365) - 1) * 100, 5);
  const restarted = createDomain();
  await restarted.load();
  expect(restarted.data.dailyEarnings).toEqual(visible);
  expect(restarted.getEarningsHistory(7).lifetimeEarnings).toBe(2_000n);

  // A live timeline can advance beyond an absent older entry. The earnings
  // reader must request repair from the frame owner before retrying this payout.
  const liveFrames = new MiningFrames({} as MainchainClients, watchState as unknown as BlockWatch);
  liveFrames.currentFrameId = 10;
  liveFrames.framesById[10] = {
    frameId: 10,
    frameStartTick: block.tick,
    dateStart: new Date(block.blockTime),
    firstBlockNumber: block.blockNumber,
    firstBlockHash: block.blockHash,
    firstBlockTick: block.tick,
    firstBlockSpecVersion: 163,
  };
  const reader = new ArgonBondsRecovery({ fetchMainchainRatesAtBlock: vi.fn() }, liveFrames, owner);
  await expect(reader.readFrameEarnings(block, 9, [allocated])).rejects.toThrow();

  await liveFrames['onBestBlocks']([
    { ...block, blockNumber: 151, blockHash: '0x151', parentHash: block.blockHash, frameRewardTicksRemaining: 0 },
  ]);
  expect(liveFrames.framesById[9]?.firstBlockNumber).toBe(140);
  const repairedIncome = await reader.readFrameEarnings(block, 9, [allocated]);
  expect(repairedIncome).toEqual([
    expect.objectContaining({
      kind: 'daily-earnings',
      record: expect.objectContaining({ bondLotId: 7, earningsMicrogons: 2_000n }),
    }),
    expect.objectContaining({
      kind: 'daily-earnings',
      record: expect.objectContaining({ bondLotId: 8, earningsMicrogons: 1_000n }),
    }),
  ]);
  await liveFrames.stop();
  stop();
});

it('attributes the first indexed payout to the migrated lots despite equal-weight purchases and releases later in the frame', async () => {
  const currentRegistry = getOfflineRegistry();
  const headerReads: number[] = [];
  const allocation: RuntimeSystemEventRecord = {
    phase: { type: 'Initialization' },
    topics: [],
    event: {
      section: 'treasury',
      method: 'FrameEarningsAllocated',
      data: {
        frameId: 9,
        bidPoolAllocated: 3_000n,
        bondEarnings: 0n,
        stakeEarnings: 3_000n,
        bitcoinEarnings: 0n,
        vaultEarnings: 0n,
        reservedFromCirculation: 0n,
        participatingVaults: 0,
      },
    },
  };
  const miningFrames = {
    framesById: { 9: { firstBlockNumber: 140 } },
    blockWatch: {
      getHeader: async (height: number) => {
        headerReads.push(height);
        return { ...block, blockNumber: height, blockHash: `0x${height.toString(16)}` };
      },
      getApi: async (header: IBlockHeaderInfo) => {
        const height = header.blockNumber;
        const lotRegistry = height < 145 ? registry : currentRegistry;
        const ids = [7];
        if (height >= 142) ids.push(8);
        if (height >= 147) ids.push(9);
        const lots = new Map(
          ids.map(id => [
            id,
            lotRegistry.createType('Option<PalletTreasuryBondLot>', {
              owner,
              program: { Argonot: null },
              bonds: id === 8 ? 1 : 2,
              createdFrameId: id === 7 ? 8 : 9,
              releaseReason: id === 7 && height >= 147 ? 'UserLiquidation' : null,
              releaseFrameId: id === 7 && height >= 147 ? 10 : null,
            }),
          ]),
        );
        const query = {
          treasury: {
            bondLotIdsByAccount: { keys: async () => ids.map(id => ({ args: [owner, id] })) },
            bondLotById: Object.assign(async (id: number) => lots.get(id), {
              multi: async (lotIds: number[]) => lotIds.map(id => lots.get(id)),
            }),
          },
        };
        if (height >= 145) {
          Object.assign(query, {
            treasuryPositions: {
              positionsByAccount: async () =>
                currentRegistry.createType('Option<PalletTreasuryPositionsPosition>', {
                  earningPositions: { stakes: { quantity: 3 } },
                }),
              earningsIndexes: async () =>
                currentRegistry.createType('PalletTreasuryPositionsEarningsIndexState', {
                  values: { stakes: height === 150 ? 1_000_000_000_000_000_000_000n : 0 },
                  startFrame: 9,
                  lastProcessedFrame: height === 150 ? 9 : null,
                }),
            },
          });
        }
        return runtimeClient({ registry: lotRegistry, query });
      },
    },
  } as unknown as MiningFrames;
  const recovery = new ArgonBondsRecovery({} as any, miningFrames, owner);
  const previousNetwork = NetworkConfig.networkName;
  NetworkConfig.setNetwork('dev-docker');
  NetworkConfig.setRuntimeOverride('dev-docker', {
    indexedEarningsOpeningBlock: { blockNumber: 144, blockHash: '0x90' },
  });
  try {
    const facts = await recovery.readFrameEarnings(block, 9, [allocation]);
    expect(facts.filter(fact => fact.kind === 'daily-earnings').map(fact => fact.record)).toEqual([
      expect.objectContaining({ bondLotId: 7, earningsMicrogons: 2_000n, earningsDestination: 'Collect' }),
      expect.objectContaining({ bondLotId: 8, earningsMicrogons: 1_000n, earningsDestination: 'Collect' }),
    ]);
    expect(headerReads).toEqual([139, 144, 149]);

    NetworkConfig.setRuntimeOverride('dev-docker', {
      indexedEarningsOpeningBlock: { blockNumber: 144, blockHash: '0xdead' },
    });
    await expect(recovery.readFrameEarnings(block, 9, [allocation])).rejects.toThrow(
      'Recorded indexed earnings opening block does not match the connected chain',
    );
  } finally {
    NetworkConfig.clearRuntimeOverride('dev-docker');
    NetworkConfig.networkName = previousNetwork;
  }
});

it('advances finalized bond history past the genesis-frame payout', async () => {
  const db = await createTestDb();
  const keys = createMockWalletKeys();
  const currentRegistry = getOfflineRegistry();
  const genesis = { ...block, blockNumber: 0, blockHash: '0x0', frameId: 0 };
  const payout = { ...block, blockNumber: 1, blockHash: '0x1', parentHash: '0x0', frameId: 1 };
  const allocation: RuntimeSystemEventRecord = {
    phase: { type: 'Initialization' },
    topics: [],
    event: {
      section: 'treasury',
      method: 'FrameEarningsAllocated',
      data: {
        frameId: 0,
        bidPoolAllocated: 0n,
        bondEarnings: 0n,
        stakeEarnings: 0n,
        bitcoinEarnings: 0n,
        vaultEarnings: 0n,
        reservedFromCirculation: 0n,
        participatingVaults: 0,
      },
    },
  };
  const api = runtimeClient({
    query: {
      treasury: {
        bondLotIdsByAccount: { keys: async () => [] },
        bondLotById: { multi: async () => [] },
      },
      treasuryPositions: {
        positionsByAccount: async () => currentRegistry.createType('Option<PalletTreasuryPositionsPosition>'),
        earningsIndexes: async () =>
          currentRegistry.createType('PalletTreasuryPositionsEarningsIndexState', {
            startFrame: 0,
            lastProcessedFrame: 0,
          }),
      },
    },
  });
  const watchState = {
    bestBlockHeader: genesis,
    finalizedBlockHeader: genesis,
    start: async () => undefined,
    events: { on: () => () => undefined },
    getHeader: async (height: number) => {
      if (height < 0) throw new Error('There is no block before genesis');
      return height === 0 ? genesis : payout;
    },
    getApi: async () => api,
    getEvents: async (header: IBlockHeaderInfo) => (header.blockNumber === 1 ? [allocation] : []),
  };
  const frames = {
    load: async () => undefined,
    blockWatch: watchState,
    frames: [
      { frameId: 0, firstBlockNumber: 0 },
      { frameId: 1, firstBlockNumber: 1 },
    ],
    framesById: { 0: { firstBlockNumber: 0 } },
  } as unknown as MiningFrames;
  const domain = new ArgonBonds(
    Promise.resolve(db),
    { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
    { isLoadedPromise: Promise.resolve(), fetchMainchainRatesAtBlock: vi.fn() },
    frames,
    keys,
  );
  try {
    await domain.load();
    watchState.finalizedBlockHeader = payout;
    await domain.recordFinalizedTransaction(1);
    expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({
      accountId: keys.defaultArgonAddress,
      blockNumber: 1,
      blockHash: '0x1',
    });
    expect(domain.data.historyError).toBeUndefined();
    expect(domain.data.historyCoveragePending).toBe(false);
  } finally {
    await db.close();
  }
});
