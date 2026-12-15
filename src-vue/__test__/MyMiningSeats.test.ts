import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDeferred,
  NetworkConfig,
  type IMiningSeat,
  type IMiningSlot,
  type Mining,
  type MiningFrames,
} from '@argonprotocol/apps-core';
import type { Currency } from '../lib/Currency.ts';
import type { Config } from '../lib/Config.ts';
import { createTestDb } from './helpers/db.ts';
import { MyMiningSeats } from '../lib/MyMiningSeats.ts';
import {
  calculateMiningFrameReturns,
  calculateMiningSeatEarningsByCohort,
  MiningFinancials,
} from '../lib/financials/MyMiningSeats.ts';
import { botEmitter } from '../lib/Bot.ts';
import { toSqlParams } from '../lib/Utils.ts';
import type { IFrameBidRecord } from '../interfaces/db/IFrameBidRecord.ts';
import type { IFrameRecord } from '../interfaces/db/IFrameRecord.ts';
import { nextTick, reactive } from 'vue';
import type { BotWsClient } from '../lib/BotWsClient.ts';
import type {
  IMiningCohortFinancialRecord,
  IMiningCohortFrameFinancialRecord,
} from '../interfaces/db/ICohortFrameRecord.ts';

describe('MyMiningSeats', () => {
  afterEach(() => {
    botEmitter.all.clear();
    vi.restoreAllMocks();
  });

  it('loads seat details only while observed, preserves rows through failure, and ignores a closed session response', async () => {
    const seatSources = createSeatSources();
    const fetchSeats = vi.mocked(seatSources.mining.fetchCurrentMiningSeats);
    fetchSeats.mockResolvedValue([{ slotId: 0, seats: [createSeat(10, 11n)] }]);
    const { myMiningSeats } = createMyMiningSeats({ seatSources });
    const mining = reactive(myMiningSeats);
    await mining.load();
    expect(fetchSeats).not.toHaveBeenCalled();

    mining.subscribeToSeatDetails();
    await vi.waitFor(() => expect(mining.seatDetailGroups[0]?.seats?.[0].miner?.bidAmount).toBe(11n));
    expect(mining.seatDetails.isLoadingActive).toBe(false);

    fetchSeats.mockRejectedValueOnce(new Error('Synthetic chain outage'));
    await mining.refreshActiveSeatDetails();
    expect(mining.seatDetails.activeLoadError).toBe(true);
    expect(mining.seatDetailGroups[0].seats?.[0].miner?.bidAmount).toBe(11n);

    const oldResponse = createDeferred<IMiningSlot[]>();
    fetchSeats.mockReturnValueOnce(oldResponse.promise);
    const oldRefresh = mining.refreshActiveSeatDetails();
    await vi.waitFor(() => expect(fetchSeats).toHaveBeenCalledTimes(3));
    mining.unsubscribeFromSeatDetails();
    expect(mining.seatDetails.isLoadingActive).toBe(false);
    mining.financialRevision += 1;
    mining.miningFrames.currentFrameId += 1;
    await nextTick();
    await mining.refreshActiveSeatDetails();
    expect(fetchSeats).toHaveBeenCalledTimes(3);

    fetchSeats.mockResolvedValue([{ slotId: 0, seats: [createSeat(10, 27n)] }]);
    mining.subscribeToSeatDetails();
    try {
      await vi.waitFor(() => expect(mining.seatDetailGroups[0]?.seats?.[0].miner?.bidAmount).toBe(27n));
      oldResponse.resolve([{ slotId: 0, seats: [createSeat(10, 3n)] }]);
      await oldRefresh;
      expect(mining.seatDetailGroups[0].seats?.[0].miner?.bidAmount).toBe(27n);
      expect(mining.seatDetails.activeLoadError).toBe(false);
      expect(mining.seatDetails.isLoadingActive).toBe(false);
    } finally {
      mining.unsubscribeFromSeatDetails();
    }
  });

  it('publishes a coherent history page, reuses completed cohorts, and lets newer live seats win over delayed history', async () => {
    const seatSources = createSeatSources();
    const client = await seatSources.bot.getClient();
    const fetchHistory = vi.spyOn(client, 'fetch');
    const fetchSeats = vi.mocked(seatSources.mining.fetchCurrentMiningSeats);
    fetchSeats.mockResolvedValue([{ slotId: 0, seats: [createSeat(10, 11n)] }]);
    const { myMiningSeats } = createMyMiningSeats({ seatSources });
    const mining = reactive(myMiningSeats);
    await mining.load();
    mining.miningCohorts = [1, 2].map(createMiningCohort);
    mining.subscribeToSeatDetails();
    try {
      await vi.waitFor(() => expect(mining.seatDetails.activeSeats).toHaveLength(1));
      const lastCohort = createDeferred<Awaited<ReturnType<BotWsClient['fetch']>>>();
      fetchHistory
        .mockResolvedValueOnce({
          frameId: 2,
          totalBidCount: 0,
          winningBids: [],
          slots: [{ slotId: 2, seats: [createSeat(2, 20n)] }],
        })
        .mockReturnValueOnce(lastCohort.promise);
      const firstPage = mining.loadHistoricalSeatDetails([2, 1]);
      await vi.waitFor(() => expect(fetchHistory).toHaveBeenCalledTimes(2));
      expect(mining.seatDetails.seatsByCohort.has(2)).toBe(false);
      expect(mining.seatDetails.isLoadingHistory).toBe(true);
      // The service has the frame, but it has not yet supplied all promised winners.
      lastCohort.resolve({ frameId: 1, totalBidCount: 0, winningBids: [], slots: [] });
      await firstPage;
      expect(mining.seatDetails.historyLoadError).toBe(true);
      expect(mining.seatDetails.seatsByCohort.has(2)).toBe(false);
      expect(mining.seatDetails.activeSeats[0].miner?.bidAmount).toBe(11n);

      fetchHistory
        .mockResolvedValueOnce({
          frameId: 2,
          totalBidCount: 0,
          winningBids: [],
          slots: [{ slotId: 2, seats: [createSeat(2, 20n)] }],
        })
        .mockResolvedValueOnce({
          frameId: 1,
          totalBidCount: 0,
          winningBids: [],
          slots: [{ slotId: 1, seats: [createSeat(1, 10n)] }],
        });
      await mining.loadHistoricalSeatDetails([2, 1]);
      expect(
        mining.seatDetailGroups.filter(group => group.cohortId < 10).map(group => group.seats?.[0].miner?.bidAmount),
      ).toEqual([20n, 10n]);
      expect(mining.seatDetails.historyLoadError).toBe(false);
      mining.unsubscribeFromSeatDetails();
      mining.subscribeToSeatDetails();
      await mining.loadHistoricalSeatDetails([2, 1]);
      expect(fetchHistory).toHaveBeenCalledTimes(4);
      expect(mining.seatDetails.isLoadingHistory).toBe(false);

      mining.miningFrames.currentFrameId = 13;
      mining.miningCohorts = [1, 2, 3].map(createMiningCohort);
      const delayedHistory = createDeferred<Awaited<ReturnType<BotWsClient['fetch']>>>();
      fetchHistory.mockReturnValueOnce(delayedHistory.promise);
      const history = mining.loadHistoricalSeatDetails([3]);
      const sameHistory = mining.loadHistoricalSeatDetails([3]);
      await vi.waitFor(() => expect(fetchHistory).toHaveBeenCalledTimes(5));
      fetchSeats.mockResolvedValue([{ slotId: 3, seats: [createSeat(3, 200n)] }]);
      await mining.refreshActiveSeatDetails();
      delayedHistory.resolve({
        frameId: 3,
        totalBidCount: 0,
        winningBids: [],
        slots: [{ slotId: 3, seats: [createSeat(3, 100n)] }],
      });
      await Promise.all([history, sameHistory]);
      expect(mining.seatDetails.seatsByCohort.get(3)?.[0].miner?.bidAmount).toBe(200n);
      expect(mining.seatDetailGroups.find(group => group.cohortId === 3)?.seats?.[0].miner?.bidAmount).toBe(200n);
      expect(mining.seatDetails.historyLoadError).toBe(false);
      expect(mining.seatDetails.isLoadingHistory).toBe(false);
    } finally {
      mining.unsubscribeFromSeatDetails();
    }
  });

  it.each(['mainnet', 'localnet'] as const)(
    'projects ten-day returns and annualizes a completed day across partially completed seats on %s',
    network => {
      const originalNetwork = NetworkConfig.networkName;
      NetworkConfig.setNetwork(network);
      try {
        const returns = calculateMiningFrameReturns({
          frame: {
            id: 105,
            isProcessed: true,
            seatCountActive: 3,
            microgonsMinedTotal: 16_000_000n,
            microgonsMintedTotal: 2_000_000n,
            micronotsMinedTotal: 2_201_500n,
            microgonFeesCollectedTotal: 500_000n,
          },
          cohorts: [
            { id: 100, seatCountWon: 1, microgonsBidPerSeat: 100_000_000n, transactionFeesTotal: 1_000_000n },
            { id: 105, seatCountWon: 2, microgonsBidPerSeat: 50_000_000n, transactionFeesTotal: 500_000n },
            { id: 95, seatCountWon: 10, microgonsBidPerSeat: 900_000_000n, transactionFeesTotal: 0n },
            { id: 106, seatCountWon: 10, microgonsBidPerSeat: 900_000_000n, transactionFeesTotal: 0n },
          ],
          latestFrameId: 106,
          argonotRateMicrogons: 1_000_000n,
        });
        // ₳20.7015 income - ₳20 bids - ₳0.5 first-day fees, against ₳201.5 original capital = 0.1% daily.
        expect(returns?.percent).toBeCloseTo(1, 8);
        expect(returns?.apy).toBeCloseTo(44.02513134295205, 8);
      } finally {
        if (originalNetwork) NetworkConfig.setNetwork(originalNetwork);
      }
    },
  );

  it('charges the remaining microgon of a rounded bid and reports the actual daily loss', () => {
    const frame = {
      id: 100,
      isProcessed: true,
      seatCountActive: 1,
      microgonsMinedTotal: 1n,
      microgonsMintedTotal: 0n,
      micronotsMinedTotal: 0n,
      microgonFeesCollectedTotal: 0n,
    };
    const cohorts = [{ id: 100, seatCountWon: 1, microgonsBidPerSeat: 11n, transactionFeesTotal: 0n }];
    expect(calculateMiningFrameReturns({ frame, cohorts, latestFrameId: 110, argonotRateMicrogons: 0n })).toEqual({
      percent: 0,
      apy: 0,
    });
    const finalDayReturns = calculateMiningFrameReturns({
      frame: { ...frame, id: 109 },
      cohorts,
      latestFrameId: 110,
      argonotRateMicrogons: 0n,
    });
    // The last day costs 2 microgons and earns 1: a 1/11 loss on the original bid.
    expect(finalDayReturns?.percent).toBeCloseTo(-1000 / 11, 8);
    expect(finalDayReturns?.apy).toBeCloseTo(-100 / 11, 8);
  });

  it('reads changed dashboard frames without losing cumulative earnings or restoring an older refresh', async () => {
    const db = await createTestDb();
    const releaseRead = createDeferred<void>();
    let olderRefresh: Promise<void> | undefined;
    try {
      for (let id = 100; id <= 130; id++) {
        await db.framesTable.insertOrUpdate({
          id,
          firstTick: Date.UTC(2026, 0, 1) / NetworkConfig.tickMillis + id * NetworkConfig.rewardTicksPerFrame,
          firstBlockNumber: id * 100,
          lastBlockNumber: id * 100 + 99,
          rewardTicksRemaining: 0,
          microgonToUsd: [],
          microgonToBtc: [],
          microgonToArgonot: [1_000_000n],
          progress: 100,
        });
        await db.framesTable.update({
          id,
          allMinersCount: 100,
          seatCountActive: 1,
          seatCostTotalFramed: 10n,
          blocksMinedTotal: 1,
          microgonsMinedTotal: 100n,
          microgonsMintedTotal: 0n,
          micronotsMinedTotal: 1n,
          microgonFeesCollectedTotal: 0n,
          isProcessed: true,
        });
      }
      for (const id of [100, 110, 120, 130]) {
        await db.cohortsTable.insertOrUpdate(createMiningCohort(id));
        if (id < 130) await db.cohortsTable.setArgonotPriceAtCompletion(id, 1_000_000n);
      }
      for (let id = 100; id <= 130; id++) {
        await db.cohortFramesTable.insertOrUpdate({
          frameId: id,
          cohortActivationFrameId: 100 + Math.floor((id - 100) / 10) * 10,
          blocksMinedTotal: 1,
          microgonsMinedTotal: 100n,
          microgonsMintedTotal: 0n,
          micronotsMinedTotal: 1n,
          microgonFeesCollectedTotal: 0n,
        });
      }
      const mining = new MyMiningSeats(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve() } as Config,
        { isLoadedPromise: Promise.resolve(), microgonsPer: { ARGNOT: 1_000_000n } } as Currency,
        {
          currentFrameId: 131,
          framesById: { 99: { frameStartTick: 99, dateStart: new Date('2026-01-01T00:00:00Z') } },
          load: async () => undefined,
          getFrameDate: (frameId: number) =>
            new Date(Date.UTC(2026, 0, 1) + frameId * NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis),
        } as unknown as MiningFrames,
        createSeatSources(),
      );
      await mining.load();
      await mining.subscribeToDashboard();
      expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_131n);
      const paddingDate = mining.frames.find(frame => frame.id === 99)?.date;
      const financials = new MiningFinancials(mining);
      const projectCohorts = () => {
        const heldMicronots = mining.miningCohorts.reduce((sum, cohort) => {
          if (cohort.id + NetworkConfig.framesPerCohort <= mining.latestFrameId) return sum;
          return sum + cohort.micronotsStakedPerSeat * BigInt(cohort.seatCountWon);
        }, 0n);
        const frameIds = new Set(
          mining.miningCohorts.flatMap(cohort => [cohort.id, cohort.id + NetworkConfig.framesPerCohort]),
        );
        return financials
          .createFinancialPositions({
            cohorts: mining.miningCohorts,
            cohortFrames: mining.financialCohortFrames,
            processedFrames: mining.financialProcessedFrames,
            argonotPrices: mining.financialArgonotPrices,
            latestFrameId: mining.latestFrameId,
            pendingBids: [],
            heldMicronots,
            miningBotAddress: '5SyntheticMiningBot',
            miningBotMicronots: heldMicronots,
            liveArgonotRateMicrogons: 1_000_000n,
            hasConfirmedHistoryCoverage: false,
            frameDates: new Map([...frameIds].map(id => [id, mining.miningFrames.getFrameDate(id)] as const)),
          })
          .filter(position => position.kind === 'mining-cohort');
      };
      const initialClosed = projectCohorts().find(position => position.cohort.id === 100)!;
      expect(initialClosed.paidIncome).toBe(1_010n);

      const fetchHistory = db.framesTable.fetchHistory.bind(db.framesTable);
      const historyReads = vi.spyOn(db.framesTable, 'fetchHistory');
      await db.execute('UPDATE Frames SET microgonsMinedTotal = ? WHERE id = ?', toSqlParams([200n, 130]));
      await db.execute('UPDATE CohortFrames SET microgonsMinedTotal = ? WHERE frameId = ?', toSqlParams([200n, 130]));
      botEmitter.emit('updated-mining-state', 131);
      await vi.waitFor(() => expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_231n));
      expect(mining.frames.find(frame => frame.id === 99)?.date).toBe(paddingDate);
      expect(projectCohorts().find(position => position.cohort.id === 100)).toBe(initialClosed);
      const recentFrames: IFrameRecord[] = await historyReads.mock.results.at(-1)!.value;
      expect(recentFrames.map(frame => frame.id)).toEqual(Array.from({ length: 10 }, (_, index) => 121 + index));

      await db.execute('UPDATE Frames SET microgonsMinedTotal = ? WHERE id = ?', toSqlParams([200n, 105]));
      await db.execute('UPDATE CohortFrames SET microgonsMinedTotal = ? WHERE frameId = ?', toSqlParams([200n, 105]));
      botEmitter.emit('updated-cohort-history', 105);
      await vi.waitFor(() => expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_331n));
      expect(projectCohorts().find(position => position.cohort.id === 100)?.paidIncome).toBe(1_110n);
      expect(initialClosed.paidIncome).toBe(1_010n);
      // The cutoff falls in synthetic padding, so the real history must be read from the beginning.
      expect((await historyReads.mock.results.at(-1)!.value)[0].id).toBe(100);

      const readStarted = createDeferred<void>();
      historyReads.mockImplementationOnce(async fromFrameId => {
        const records = await fetchHistory(fromFrameId);
        readStarted.resolve();
        await releaseRead.promise;
        return records;
      });
      olderRefresh = mining.refresh();
      await readStarted.promise;
      await db.execute('UPDATE Frames SET microgonsMinedTotal = ? WHERE id = ?', toSqlParams([200n, 106]));
      await db.execute('UPDATE CohortFrames SET microgonsMinedTotal = ? WHERE frameId = ?', toSqlParams([200n, 106]));
      botEmitter.emit('updated-cohort-history', 106);
      await vi.waitFor(() => expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_431n));
      releaseRead.resolve();
      await olderRefresh;
      expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_431n);

      await db.execute('UPDATE Frames SET microgonsMinedTotal = ? WHERE id = ?', toSqlParams([200n, 107]));
      await db.execute('UPDATE CohortFrames SET microgonsMinedTotal = ? WHERE frameId = ?', toSqlParams([200n, 107]));
      historyReads.mockRejectedValueOnce(new Error('Synthetic SQL interruption'));
      await expect(mining.refresh()).rejects.toThrow('Synthetic SQL interruption');
      expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_431n);
      botEmitter.emit('updated-current-bids', 131);
      await vi.waitFor(() => expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_531n));

      await db.execute('UPDATE Frames SET microgonToArgonot = ? WHERE id = ?', ['["2000000n"]', 106]);
      botEmitter.emit('updated-cohort-history', 106);
      await vi.waitFor(() => expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_532n));
      const repriced = projectCohorts().find(position => position.cohort.id === 100)!;
      expect(repriced.dailyReturns?.[6].endingCapital).toBe(18_000_202n);

      const getFrameDate = mining.miningFrames.getFrameDate.bind(mining.miningFrames);
      vi.spyOn(mining.miningFrames, 'getFrameDate').mockImplementation(id => {
        const date = getFrameDate(id);
        return new Date(date.getTime() + (id === 100 ? NetworkConfig.tickMillis : 0));
      });
      expect(
        projectCohorts()
          .find(position => position.cohort.id === 100)
          ?.startedAt?.valueOf(),
      ).toBe(getFrameDate(100).getTime() + NetworkConfig.tickMillis);
      await mining.unsubscribeFromDashboard();
    } finally {
      releaseRead.resolve();
      await olderRefresh?.catch(() => undefined);
      await db.close();
    }
  });

  it('makes missing cost and historical price facts available to mining returns', async () => {
    const db = await createTestDb();
    try {
      for (const id of [100, 105]) {
        await db.framesTable.insertOrUpdate({
          id,
          firstTick: 29_000_000 + (id - 100) * NetworkConfig.rewardTicksPerFrame,
          firstBlockNumber: id * 100,
          lastBlockNumber: id * 100 + 99,
          rewardTicksRemaining: 0,
          microgonToUsd: [],
          microgonToBtc: [],
          microgonToArgonot: id === 105 ? [1_000_000n] : [2_000_000n],
          progress: 100,
        });
      }
      await db.framesTable.update({
        id: 105,
        allMinersCount: 100,
        seatCountActive: 3,
        seatCostTotalFramed: 20_000_000n,
        blocksMinedTotal: 2,
        microgonsMinedTotal: 16_000_000n,
        microgonsMintedTotal: 2_000_000n,
        micronotsMinedTotal: 2_201_500n,
        microgonFeesCollectedTotal: 500_000n,
        isProcessed: true,
      });
      const currency = {
        isLoadedPromise: Promise.resolve(),
        microgonsPer: { ARGNOT: 99_000_000n },
      } as Currency;
      const mining = new MyMiningSeats(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve() } as Config,
        currency,
        {
          currentFrameId: 106,
          framesById: {},
          load: async () => undefined,
          getFrameDate: (frameId: number) =>
            new Date((29_000_000 + (frameId - 100) * NetworkConfig.rewardTicksPerFrame) * NetworkConfig.tickMillis),
        } as unknown as MiningFrames,
        createSeatSources(),
      );
      await mining.load();
      await mining.subscribeToDashboard();
      const returns = () => {
        const frame = mining.frames.at(-1)!;
        return calculateMiningFrameReturns({
          frame,
          cohorts: mining.miningCohorts,
          latestFrameId: mining.latestFrameId,
          argonotRateMicrogons: frame.microgonToArgonot.at(-1) ?? 0n,
        });
      };
      expect(returns()).toBeUndefined();
      expect(mining.frames.at(-1)?.microgonValueOfRewards).toBe(20_201_500n);

      for (const cohort of [
        { ...createMiningCohort(100), microgonsBidPerSeat: 100_000_000n, transactionFeesTotal: 1_000_000n },
        {
          ...createMiningCohort(105),
          seatCountWon: 2,
          microgonsBidPerSeat: 50_000_000n,
          transactionFeesTotal: 500_000n,
        },
      ])
        await db.cohortsTable.insertOrUpdate(cohort);
      for (const [cohortId, micronots, fees] of [
        [100, 1_000_000n, 200_000n],
        [105, 1_201_500n, 300_000n],
      ] as const) {
        await db.cohortFramesTable.insertOrUpdate({
          frameId: 105,
          cohortActivationFrameId: cohortId,
          blocksMinedTotal: 1,
          microgonsMinedTotal: 8_000_000n,
          microgonsMintedTotal: 1_000_000n,
          micronotsMinedTotal: micronots,
          microgonFeesCollectedTotal: fees,
        });
      }
      botEmitter.emit('updated-cohort-history', 105);
      await vi.waitFor(() => {
        expect(returns()?.percent).toBeCloseTo(1, 8);
        expect(returns()?.apy).toBeCloseTo(44.02513134295205, 8);
      });

      currency.microgonsPer.ARGNOT = 199_000_000n;
      await mining.refresh();
      expect(returns()?.percent).toBeCloseTo(1, 8);
      expect(returns()?.apy).toBeCloseTo(44.02513134295205, 8);

      await db.execute('UPDATE Frames SET microgonToArgonot = ? WHERE id = ?', ['[]', 105]);
      await mining.refresh();
      expect(returns()).toBeUndefined();
      expect(mining.frames.at(-1)?.microgonsMinedTotal).toBe(16_000_000n);
      await db.execute('UPDATE Frames SET microgonToArgonot = ? WHERE id = ?', ['["1000000n"]', 105]);
      await mining.refresh();
      expect(returns()?.percent).toBeCloseTo(1, 8);
      expect(returns()?.apy).toBeCloseTo(44.02513134295205, 8);
      await db.framesTable.insertOrUpdate({
        id: 117,
        firstTick: 29_000_000 + 17 * NetworkConfig.rewardTicksPerFrame,
        firstBlockNumber: 11_700,
        lastBlockNumber: 11_799,
        rewardTicksRemaining: 0,
        microgonToUsd: [],
        microgonToBtc: [],
        microgonToArgonot: [3_000_000n],
        progress: 100,
      });
      await db.framesTable.update({
        id: 117,
        allMinersCount: 100,
        seatCountActive: 1,
        seatCostTotalFramed: 10n,
        blocksMinedTotal: 1,
        microgonsMinedTotal: 7n,
        microgonsMintedTotal: 0n,
        micronotsMinedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
        isProcessed: true,
      });
      await db.cohortsTable.insertOrUpdate(createMiningCohort(117));
      await db.cohortFramesTable.insertOrUpdate({
        frameId: 117,
        cohortActivationFrameId: 117,
        blocksMinedTotal: 1,
        microgonsMinedTotal: 7n,
        microgonsMintedTotal: 0n,
        micronotsMinedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
      });
      const recentHistory = vi.spyOn(db.cohortFramesTable, 'fetchFinancialHistory');
      botEmitter.emit('updated-mining-state', 117);
      await vi.waitFor(() => expect(mining.latestFrameId).toBe(117));
      const rowsRead: IMiningCohortFrameFinancialRecord[] = await recentHistory.mock.results.at(-1)!.value;
      expect(rowsRead.map(row => row.cohortId)).toEqual([117]);
      expect(mining.financialCohortFrames.map(row => `${row.cohortId}:${row.frameId}`)).toEqual([
        '100:105',
        '105:105',
        '117:117',
      ]);
      expect(mining.financialArgonotPrices.get(105)).toBe(1_000_000n);
      expect(mining.financialArgonotPrices.get(117)).toBe(3_000_000n);

      await db.execute('UPDATE Frames SET microgonToArgonot = ? WHERE id = ?', ['[]', 117]);
      botEmitter.emit('updated-current-bids', 118);
      await vi.waitFor(() => expect(mining.latestFrameId).toBe(118));
      const revision = mining.financialRevision;
      recentHistory.mockClear();
      botEmitter.emit('updated-cohort-history', 117);
      await vi.waitFor(() => expect(mining.financialRevision).toBeGreaterThan(revision));
      await vi.waitFor(() => expect(recentHistory).toHaveBeenCalledWith(107));
      const repairedRows: IMiningCohortFrameFinancialRecord[] = await recentHistory.mock.results.at(-1)!.value;
      expect(repairedRows.map(row => row.cohortId)).toEqual([117]);
      expect(mining.financialCohortFrames.map(row => `${row.cohortId}:${row.frameId}`)).toEqual([
        '100:105',
        '105:105',
        '117:117',
      ]);
      expect(mining.financialArgonotPrices.has(117)).toBe(false);
      expect(mining.financialArgonotPrices.get(105)).toBe(1_000_000n);
    } finally {
      await db.close();
    }
  });

  it('accumulates earnings independently of seat cost and keeps zero-earning frames flat', async () => {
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
        createSeatSources(),
      );
      await mining.load();
      await mining.subscribeToDashboard();
      const frames = mining.frames.filter(frame => frame.id >= 9);

      expect(frames.map(frame => frame.profitPct)).toEqual([9_999, 9_999, 10, 0]);
      expect(frames[0].microgonValueOfRewards).toBe(1_000_000n);
      expect(frames.map(frame => frame.earningsToDateMicrogons)).toEqual([
        1_000_000n,
        2_000_000n,
        3_100_000n,
        3_100_000n,
      ]);
      await mining.refresh();
      expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(3_100_000n);
    } finally {
      await db.close();
    }
  });

  it('carries older earnings into the visible year and recomputes after missing historical prices are repaired', async () => {
    const db = await createTestDb();
    try {
      for (let id = 9; id <= 375; id++) {
        await db.framesTable.insertOrUpdate({
          id,
          firstTick: 29_000_000 + id * 1_440,
          firstBlockNumber: id * 100,
          lastBlockNumber: id * 100 + 99,
          rewardTicksRemaining: 0,
          microgonToUsd: [],
          microgonToBtc: [],
          microgonToArgonot: id === 9 ? [2_000_000n] : [],
          progress: id === 375 ? 50 : 100,
        });
        await db.framesTable.update({
          id,
          allMinersCount: 100,
          seatCountActive: 1,
          seatCostTotalFramed: 1_000_000n,
          blocksMinedTotal: 0,
          micronotsMinedTotal: id === 9 ? 1_000_000n : 0n,
          microgonsMinedTotal: id === 9 ? 2_000_000n : 0n,
          microgonsMintedTotal: id === 11 ? 1_000_000n : 0n,
          microgonFeesCollectedTotal: 0n,
          isProcessed: id !== 375,
        });
      }
      await db.cohortsTable.insertOrUpdate({ ...createMiningCohort(9), seatCountWon: 2 });
      for (const frameId of [9, 11]) {
        await db.cohortFramesTable.insertOrUpdate({
          frameId,
          cohortActivationFrameId: 9,
          blocksMinedTotal: 0,
          microgonsMinedTotal: frameId === 9 ? 2_000_000n : 0n,
          microgonsMintedTotal: frameId === 11 ? 1_000_000n : 0n,
          micronotsMinedTotal: frameId === 9 ? 1_000_000n : 0n,
          microgonFeesCollectedTotal: 0n,
        });
      }
      const currency = {
        isLoadedPromise: Promise.resolve(),
        microgonsPer: { ARGNOT: 99_000_000n },
      } as Currency;
      const mining = new MyMiningSeats(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve() } as Config,
        currency,
        { currentFrameId: 375, framesById: {}, load: async () => undefined } as unknown as MiningFrames,
        createSeatSources(),
      );
      await mining.load();
      await mining.subscribeToDashboard();
      expect(mining.financialCohortFrames.find(frame => frame.frameId === 9)?.microgonToArgonot).toEqual([2_000_000n]);
      expect(mining.frames[0]).toMatchObject({ id: 11, earningsToDateMicrogons: 5_000_000n });
      expect(mining.frames.at(-1)).toMatchObject({ id: 375, earningsToDateMicrogons: 5_000_000n });
      expect(
        calculateMiningSeatEarningsByCohort({
          cohorts: mining.miningCohorts,
          frames: mining.financialCohortFrames,
        }).get(9),
      ).toBe(2_500_000n);

      currency.microgonsPer.ARGNOT = 199_000_000n;
      await mining.refresh();
      expect(mining.frames[0].earningsToDateMicrogons).toBe(5_000_000n);
      await db.execute('UPDATE Frames SET microgonToArgonot = ? WHERE id = ?', ['[]', 9]);
      await mining.refresh();
      expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBeNull();
      expect(
        calculateMiningSeatEarningsByCohort({
          cohorts: mining.miningCohorts,
          frames: mining.financialCohortFrames,
        }).get(9),
      ).toBeUndefined();
      await db.execute('UPDATE Frames SET microgonToArgonot = ? WHERE id = ?', ['["2000000n"]', 9]);
      await mining.refresh();
      expect(mining.frames.at(-1)?.earningsToDateMicrogons).toBe(5_000_000n);
      expect(
        calculateMiningSeatEarningsByCohort({
          cohorts: mining.miningCohorts,
          frames: mining.financialCohortFrames,
        }).get(9),
      ).toBe(2_500_000n);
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

    await vi.waitFor(() => expect(fetchFinancialPositions).toHaveBeenCalledWith(2));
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
    seatSources?: ConstructorParameters<typeof MyMiningSeats>[4];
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
    args.seatSources ?? createSeatSources(),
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

function createSeatSources() {
  const fetchCurrentMiningSeats = vi.fn<Mining['fetchCurrentMiningSeats']>().mockResolvedValue([]);
  const fetch = vi.fn<BotWsClient['fetch']>();
  const client = { fetch } as unknown as BotWsClient;
  return {
    mining: { fetchCurrentMiningSeats },
    bot: { getClient: vi.fn(async () => client) },
    managedByAccount: '5SyntheticMiningBot',
  };
}

function createSeat(startingFrameId: number, bidAmount: bigint): IMiningSeat {
  const slotId = startingFrameId % 10;
  return {
    id: `${String.fromCharCode(65 + slotId)}1`,
    index: 0,
    slotId,
    bid: null,
    miner: {
      startingFrameId,
      bidAmount,
      address: `5SyntheticMiner${startingFrameId}`,
      isOurs: true,
      micronotsStaked: 1n,
    },
  };
}
