import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MiningFrames } from '@argonprotocol/apps-core';
import type { Currency } from '../lib/Currency.ts';
import type { Config } from '../lib/Config.ts';
import { createTestDb } from './helpers/db.ts';
import { MyMiningSeats } from '../lib/MyMiningSeats.ts';
import { botEmitter } from '../lib/Bot.ts';
import type { IFrameBidRecord } from '../interfaces/db/IFrameBidRecord.ts';
import type { IMiningCohortFinancialRecord } from '../interfaces/db/ICohortFrameRecord.ts';

describe('MyMiningSeats', () => {
  afterEach(() => {
    botEmitter.all.clear();
    vi.restoreAllMocks();
  });

  it('plots capped returns for earned rewards from free seats without turning empty frames into gains', async () => {
    const db = await createTestDb();
    const inputs = [
      { id: 9, cost: 0n, earned: 1_000_000n },
      { id: 10, cost: 1n, earned: 1_000_000n },
      { id: 11, cost: 1_000_000n, earned: 1_100_000n },
      { id: 12, cost: 0n, earned: 0n },
    ];
    try {
      for (const { id, cost, earned } of inputs) {
        await db.framesTable.insertOrUpdate({
          id,
          firstTick: 29_000_000 + id * 1_440,
          firstBlockNumber: id * 100,
          lastBlockNumber: id * 100 + 99,
          rewardTicksRemaining: 0,
          microgonToUsd: [],
          microgonToBtc: [],
          microgonToArgonot: [],
          progress: 100,
        });
        await db.framesTable.update({
          id,
          allMinersCount: 100,
          seatCountActive: 1,
          seatCostTotalFramed: cost,
          blocksMinedTotal: 1,
          micronotsMinedTotal: 0n,
          microgonsMinedTotal: earned,
          microgonsMintedTotal: 0n,
          microgonFeesCollectedTotal: 0n,
          isProcessed: true,
        });
      }
      const mining = new MyMiningSeats(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve() } as Config,
        { isLoadedPromise: Promise.resolve(), microgonsPer: { ARGNOT: 1_000_000n } } as Currency,
        { currentFrameId: 12, framesById: {}, load: async () => undefined } as unknown as MiningFrames,
      );
      await mining.load();
      await mining.subscribeToDashboard();
      const frames = mining.frames.filter(frame => frame.id >= 9);

      expect(frames.map(frame => frame.profitPct)).toEqual([9_999, 9_999, 10, 0]);
      expect(frames[0].microgonValueOfRewards).toBe(1_000_000n);
      expect(frames[0].score).toBeGreaterThan(0);
      expect(frames[1].score).toBe(frames[0].score);
      expect(frames[3].score).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('waits on the active load instead of resolving early', async () => {
    let resolveCurrencyReady!: () => void;
    const currencyReady = new Promise<void>(resolve => {
      resolveCurrencyReady = resolve;
    });
    const { myMiningSeats, currency } = createMyMiningSeats({
      currency: {
        isLoadedPromise: currencyReady,
      },
    });

    const firstLoad = myMiningSeats.load();
    const secondLoad = myMiningSeats.load();
    let didSecondLoadResolve = false;
    void secondLoad.then(() => {
      didSecondLoadResolve = true;
    });

    await Promise.resolve();
    expect(didSecondLoadResolve).toBe(false);

    resolveCurrencyReady();
    await Promise.all([firstLoad, secondLoad]);

    expect(currency.load).not.toHaveBeenCalled();
  });

  it('loads mining state once currency rates are ready without waiting for its live subscription', async () => {
    const { myMiningSeats, currency, updateMiningSeats, updateMiningBids, updateServerState } = createMyMiningSeats({
      currency: {
        isLoadedPromise: Promise.resolve(),
        load: vi.fn(() => new Promise<void>(() => undefined)),
      },
    });

    await expect(myMiningSeats.load()).resolves.toBeUndefined();

    expect(currency.load).not.toHaveBeenCalled();
    expect(updateMiningSeats).toHaveBeenCalledOnce();
    expect(updateMiningBids).toHaveBeenCalledOnce();
    expect(updateServerState).toHaveBeenCalledOnce();
  });

  it('does not reread server state after a cohort update from the same bot sync', async () => {
    const { myMiningSeats, updateServerState } = createMyMiningSeats();
    await myMiningSeats.load();
    updateServerState.mockClear();
    const fetchFinancialPositions = vi.fn().mockResolvedValue([]);
    myMiningSeats.db = {
      cohortsTable: { fetchFinancialPositions },
      cohortFramesTable: { fetchFinancialHistory: vi.fn().mockResolvedValue([]) },
      framesTable: { state: { processedFrames: {} }, fetchFinancialArgonotPrices: vi.fn(async () => []) },
      frameBidsTable: { fetchForFrameId: vi.fn().mockResolvedValue([]) },
    } as any;

    botEmitter.emit('updated-server-state');
    botEmitter.emit('updated-mining-state', 13);

    await vi.waitFor(() => {
      expect(myMiningSeats.latestFrameId).toBe(13);
    });
    expect(fetchFinancialPositions).toHaveBeenCalledOnce();
    expect(fetchFinancialPositions).toHaveBeenCalledWith(3);
    expect(updateServerState).toHaveBeenCalledOnce();
  });

  it('publishes the new frame bid and seat projection at one revision', async () => {
    const { myMiningSeats, updateMiningSeats, updateMiningBids } = createMyMiningSeats();
    await myMiningSeats.load();
    const startingRevision = myMiningSeats.financialRevision;
    updateMiningSeats.mockRestore();
    updateMiningBids.mockRestore();
    const fetchForFrameId = vi.fn((frameId: number) => Promise.resolve([createFrameBid(frameId)]));
    let finishSeatRefresh!: () => void;
    const fetchFinancialPositions = vi.fn(
      () =>
        new Promise<[]>(resolve => {
          finishSeatRefresh = () => resolve([]);
        }),
    );
    myMiningSeats.db = {
      cohortsTable: { fetchFinancialPositions },
      cohortFramesTable: { fetchFinancialHistory: vi.fn().mockResolvedValue([]) },
      framesTable: { state: { processedFrames: {} }, fetchFinancialArgonotPrices: vi.fn(async () => []) },
      frameBidsTable: { fetchForFrameId },
    } as any;

    botEmitter.emit('updated-mining-state', 13);

    await vi.waitFor(() => expect(fetchForFrameId).toHaveBeenCalledWith(13));
    expect(myMiningSeats.pendingBids.microgonsBidTotal).toBe(0n);
    expect(myMiningSeats.financialRevision).toBe(startingRevision);
    myMiningSeats.selectFrameId(11, { isUserAction: true, skipDashboardUpdate: true });
    finishSeatRefresh();

    await vi.waitFor(() => {
      expect(myMiningSeats.pendingBids.microgonsBidTotal).toBe(13n);
      expect(myMiningSeats.financialRevision).toBe(startingRevision + 1);
    });
    expect(myMiningSeats.latestFrameId).toBe(13);
    expect(myMiningSeats.selectedFrameId).toBe(11);
  });

  it('publishes the ten overlapping cohorts without exposing a future cohort', async () => {
    const { myMiningSeats, updateMiningSeats } = createMyMiningSeats({
      currency: { microgonsPer: { ARGNOT: 2_000_000n } },
      miningFrames: { getFrameDate: vi.fn((frameId: number) => new Date(2026, 0, frameId)) },
    });
    await myMiningSeats.load();
    updateMiningSeats.mockRestore();
    const cohorts = Array.from({ length: 11 }, (_, index) => createMiningCohort(index + 3));
    const fetchFinancialPositions = vi.fn().mockResolvedValue(cohorts);
    const fetchFinancialHistory = vi.fn().mockResolvedValue([]);
    myMiningSeats.db = {
      cohortsTable: { fetchFinancialPositions },
      cohortFramesTable: { fetchFinancialHistory },
      framesTable: { state: { processedFrames: {} }, fetchFinancialArgonotPrices: vi.fn(async () => []) },
      frameBidsTable: { fetchForFrameId: vi.fn().mockResolvedValue([]) },
    } as any;

    botEmitter.emit('updated-cohort-history', 12);

    await vi.waitFor(() => expect(fetchFinancialPositions).toHaveBeenCalledWith(0));
    await vi.waitFor(() =>
      expect(myMiningSeats.miningCohorts.map(cohort => cohort.id)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
    );
    expect(myMiningSeats.activeSeats.seatCount).toBe(10);

    const matchingCohorts = cohorts.map(cohort => (cohort.id === 12 ? { ...cohort, microgonsMinedTotal: 5n } : cohort));
    fetchFinancialPositions.mockResolvedValue(matchingCohorts);
    fetchFinancialPositions.mockResolvedValueOnce(
      cohorts.map(cohort => (cohort.id === 12 ? { ...cohort, microgonsMinedTotal: 10n } : cohort)),
    );
    fetchFinancialHistory.mockResolvedValue([
      {
        cohortId: 12,
        frameId: 12,
        blocksMinedTotal: 1,
        microgonsMinedTotal: 5n,
        microgonsMintedTotal: 0n,
        micronotsMinedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
      },
    ]);
    const revision = myMiningSeats.financialRevision;
    botEmitter.emit('updated-mining-state', 13);

    await vi.waitFor(() => expect(myMiningSeats.financialRevision).toBe(revision + 1));
    expect(fetchFinancialPositions).toHaveBeenCalledWith(0);
    expect(myMiningSeats.latestFrameId).toBe(13);
    expect(myMiningSeats.miningCohorts.at(-1)?.id).toBe(13);
    expect(myMiningSeats.miningCohorts.find(cohort => cohort.id === 12)?.microgonsMinedTotal).toBe(5n);
    expect(myMiningSeats.financialCohortFrames[0].microgonsMinedTotal).toBe(5n);
    expect(myMiningSeats.activeSeats.seatCount).toBe(10);
  });

  it('retries a failed bootstrap without duplicating bot subscriptions', async () => {
    const onSpy = vi.spyOn(botEmitter, 'on');
    const { myMiningSeats, currency } = createMyMiningSeats({
      currency: {
        isLoadedPromise: Promise.reject(new Error('bootstrap failed')),
      },
    });

    const firstLoadedPromise = myMiningSeats.isLoadedPromise;
    await expect(myMiningSeats.load()).rejects.toThrow('bootstrap failed');
    await expect(firstLoadedPromise).rejects.toThrow('bootstrap failed');
    expect(onSpy).not.toHaveBeenCalled();

    currency.isLoadedPromise = Promise.resolve();
    await expect(myMiningSeats.load()).resolves.toBeUndefined();
    await expect(myMiningSeats.isLoadedPromise).resolves.toBeUndefined();

    expect(onSpy).toHaveBeenCalledTimes(4);
  });

  it('advances automatically but only moves backward for explicit frame navigation', () => {
    const { myMiningSeats } = createMyMiningSeats();
    myMiningSeats.latestFrameId = 13;
    myMiningSeats.selectedFrameId = 12;

    expect(myMiningSeats.selectFrameId(13, { skipDashboardUpdate: true })).toBe(true);
    expect(myMiningSeats.selectedFrameId).toBe(13);

    expect(myMiningSeats.selectFrameId(12, { skipDashboardUpdate: true })).toBe(false);
    expect(myMiningSeats.selectedFrameId).toBe(13);

    expect(myMiningSeats.selectFrameId(12, { isUserAction: true, skipDashboardUpdate: true })).toBe(true);
    expect(myMiningSeats.selectedFrameId).toBe(12);
  });
});

function createFrameBid(frameId: number): IFrameBidRecord {
  return {
    frameId,
    confirmedAtBlockNumber: frameId,
    address: `address-${frameId}`,
    subAccountIndex: 0,
    lastBidAtTick: frameId,
    bidPosition: 0,
    microgonsPerSeat: BigInt(frameId),
    micronotsStakedPerSeat: BigInt(frameId),
    createdAt: '2026-09-05T00:00:00.000Z',
    updatedAt: '2026-09-05T00:00:00.000Z',
  };
}

function createMiningCohort(id: number): IMiningCohortFinancialRecord {
  return {
    id,
    progress: 50,
    transactionFeesTotal: 0n,
    micronotsStakedPerSeat: 10_000_000n,
    microgonsBidPerSeat: 20_000_000n,
    seatCountWon: 1,
    microgonsToBeMinedPerSeat: 0n,
    micronotsToBeMinedPerSeat: 0n,
    argonotPriceAtBid: 2_000_000n,
    closingArgonotPrice: 0n,
    micronotsMinedTotal: 0n,
    microgonsMinedTotal: 0n,
    microgonsMintedTotal: 0n,
    microgonFeesCollectedTotal: 0n,
    createdAt: '2026-09-05T00:00:00.000Z',
    updatedAt: '2026-09-05T00:00:00.000Z',
  };
}

function createMyMiningSeats(
  args: {
    config?: Record<string, any>;
    currency?: Record<string, any>;
    miningFrames?: Record<string, any>;
  } = {},
) {
  const currency = {
    isLoadedPromise: Promise.resolve(),
    load: vi.fn().mockResolvedValue(undefined),
    ...args.currency,
  };
  const myMiningSeats = new MyMiningSeats(
    Promise.resolve({} as any),
    {
      isLoadedPromise: Promise.resolve(),
      ...args.config,
    } as any,
    currency as any,
    {
      currentFrameId: 12,
      load: vi.fn().mockResolvedValue(undefined),
      ...args.miningFrames,
    } as any,
  );

  const updateMiningSeats = vi.spyOn(myMiningSeats as any, 'updateMiningSeats').mockResolvedValue(undefined);
  const updateMiningBids = vi.spyOn(myMiningSeats as any, 'updateMiningBids').mockResolvedValue(undefined);
  const updateServerState = vi.spyOn(myMiningSeats as any, 'updateServerState').mockResolvedValue(undefined);

  return {
    myMiningSeats,
    updateMiningSeats,
    updateMiningBids,
    updateServerState,
    currency,
  };
}
