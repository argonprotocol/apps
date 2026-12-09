import * as Vue from 'vue';
import {
  BotActivityType,
  BiddingCalculator,
  BiddingCalculatorData,
  Currency,
  getPercent,
  createTypedEventEmitter,
  createDeferred,
  type IBlockHeaderInfo,
  type RuntimeSystemEventRecord,
  numericToAlpha,
  NetworkConfig,
  type IHistoryFile,
  type IMiningFrameDetail,
  type IMiningSlot,
  type IWinningBid,
} from '@argonprotocol/apps-core';
import { fn, mocked } from 'storybook/test';
import type { IWalletTransferRecord } from '../../src-vue/lib/db/WalletTransfersTable.ts';
import type { IMiningCohortFinancialRecord } from '../../src-vue/interfaces/db/ICohortFrameRecord.ts';
import type { ICohortRecord } from '../../src-vue/interfaces/db/ICohortRecord.ts';
import type { IDashboardFrameStats } from '../../src-vue/interfaces/IMiningSeatStats.ts';
import { createMiningCohortFinancialPosition } from '../../src-vue/lib/financials/MyMiningSeats.ts';
import { reduceFinancialPositions } from '../../src-vue/lib/financials/index.ts';
import { MiningSetupStatus, TopTab } from '../../src-vue/interfaces/IConfig.ts';
import { getBot } from '../../src-vue/stores/startup.ts';
import { getServerApiClient } from '../../src-vue/stores/server.ts';
import { getCurrency } from '../../src-vue/stores/currency.ts';
import { useFinancials } from '../../src-vue/stores/financials.ts';
import { getDbPromise } from '../../src-vue/stores/helpers/dbPromise.ts';
import {
  getBiddingCalculator,
  getBiddingCalculatorData,
  getBlockWatch,
  getMining,
  getMiningFrames,
} from '../../src-vue/stores/mainchain.ts';
import { useMiningAssetBreakdown } from '../../src-vue/stores/miningAssetBreakdown.ts';
import { getMyMiningSeats } from '../../src-vue/stores/myMiningSeats.ts';
import { getWalletKeys, useWallets } from '../../src-vue/stores/wallets.ts';
import { setupAppScenario } from './setupAppScenario.ts';
import type { BotWsClient } from '../../src-vue/lib/BotWsClient.ts';
import { Bot } from '../../src-vue/lib/Bot.ts';
import { MyMiningSeats } from '../../src-vue/lib/MyMiningSeats.ts';
import { resetOnlyOneInstance } from '../../src-vue/lib/Utils.ts';
import type { Config } from '../../src-vue/lib/Config.ts';
import type { Currency as AppCurrency } from '../../src-vue/lib/Currency.ts';

export function setupMiningPortfolioScenario({ blockTime }: { blockTime?: number } = {}) {
  const { config } = setupAppScenario({
    selectedTab: TopTab.Mining,
    config: {
      miningSetupStatus: MiningSetupStatus.Finished,
      hasMiningSeats: true,
      isServerInstalled: true,
    },
  });
  config.serverDetails.ipAddress = '192.0.2.1';

  const frames = Array.from({ length: 12 }, (_, index) => createFrame(109 + index));
  const miningCohorts: ICohortRecord[] = Array.from({ length: 8 }, (_, index) => ({
    id: 113 + index,
    progress: 100,
    transactionFeesTotal: 0n,
    micronotsStakedPerSeat: 1_000_000n,
    // Each new seat adds the difference between consecutive frames' daily bid costs.
    microgonsBidPerSeat: (44_000_000n - BigInt(index) * 2_000_000n) * BigInt(NetworkConfig.framesPerCohort),
    seatCountWon: 1,
    microgonsToBeMinedPerSeat: 140_000_000n,
    micronotsToBeMinedPerSeat: 20_000_000n,
    argonotPriceAtBid: 14_000_000n,
    createdAt: '2026-08-08T00:00:00.000Z',
    updatedAt: '2026-08-08T00:00:00.000Z',
  }));
  let earningsToDateMicrogons = 0n;
  for (const frame of frames) {
    earningsToDateMicrogons += frame.microgonValueOfRewards;
    frame.earningsToDateMicrogons = earningsToDateMicrogons;
  }
  const liveSlots = createMiningSlots(120);
  const historicalSlots = createMiningSlots(118, true);
  const winningBids = createWinningBids();
  const detailsByFrame = new Map<number, IMiningFrameDetail>([
    [120, createFrameDetail(120, liveSlots, winningBids)],
    [118, createFrameDetail(118, historicalSlots, winningBids.slice(1))],
  ]);
  const previewState = {
    isLoaded: true,
    isLoadedPromise: Promise.resolve(),
    latestFrameId: 120,
    selectedFrameId: 120,
    frames,
    global: {
      seatsTotal: 23,
      framesCompleted: 17,
      framesRemaining: 44,
      framedCost: 875_000_000n,
      microgonsBidTotal: 1_280_000_000n,
      transactionFeesTotal: 2_300_000n,
      micronotsMinedTotal: 86_000_000n,
      microgonsMinedTotal: 340_000_000n,
      microgonsMintedTotal: 52_000_000n,
      microgonValueOfRewards: 465_000_000n,
    },
    allWinningBids: winningBids,
    currentFrameBids: [],
    pendingBids: {
      bidCount: 2,
      microgonsBidTotal: 120_000_000n,
      micronotsStakedTotal: 15_500_000n,
    },
    miningCohorts,
    currency: getCurrency(),
    activeSeats: {
      seatCount: 6,
      microgonsBidTotal: 420_000_000n,
      micronotsStakedTotal: 24_000_000n,
      microgonsMinedTotal: 180_000_000n,
      micronotsMinedTotal: 31_000_000n,
      microgonsMintedTotal: 22_000_000n,
      microgonsToBeMined: 95_000_000n,
      microgonsToBeMinted: 15_000_000n,
      micronotsToBeMined: 12_000_000n,
      microgonValueRemaining: 210_000_000n,
    },
    selectFrameId: fn((frameId: number) => {
      myMiningSeats.selectedFrameId = frameId;
      return true;
    }),
    subscribeToDashboard: fn(async () => undefined),
    subscribeToActivity: fn(async () => undefined),
    unsubscribeFromDashboard: fn(async () => undefined),
    unsubscribeFromActivity: fn(async () => undefined),
    refresh: fn(async () => undefined),
  };
  const wallets = useWallets();
  Object.assign(wallets, { defaultArgonSpendableMicrogons: 8_833_860_000n });
  wallets.defaultArgonWallet.availableMicronots = 250_000n;
  wallets.miningBotWallet.availableMicrogons = 1_533_860_000n;
  wallets.miningBotWallet.reservedMicrogons = 0n;
  wallets.defaultArgonWallet.availableMicrogons = 8_834_860_000n;
  wallets.miningBotWallet.availableMicronots = 10_250_000n;
  wallets.miningBotWallet.reservedMicronots = 39_074_000_000n;
  mocked(useMiningAssetBreakdown, { partial: true }).mockReturnValue(
    Vue.reactive({ auctionBidCount: 100, seatActiveCount: 100 }),
  );
  const botClientEvents: BotWsClient['events'] = createTypedEventEmitter();
  const botClient = {
    events: botClientEvents,
    connectDeferred: createDeferred<void>(),
    fetch: fn(async (path: string, frameId: number) => {
      if (path === '/history') {
        if (frameId === 121) {
          const lowestBid = winningBids.at(-1)!;
          return {
            activities: [
              ...winningBids.map((bid, index) => ({
                id: index + 1,
                tick: 2_000_040,
                frameId,
                blockNumber: 23_980,
                type: BotActivityType.BidReceived as const,
                data: {
                  bidderAddress: bid.address,
                  bidPosition: bid.bidPosition,
                  microgonsPerSeat: index === winningBids.length - 1 ? 40_000_000n : bid.microgonsPerSeat!,
                },
              })),
              {
                id: 5,
                tick: 2_000_030,
                frameId,
                blockNumber: 23_990,
                type: BotActivityType.BidReceived,
                data: {
                  bidderAddress: lowestBid.address,
                  bidPosition: lowestBid.bidPosition,
                  previousBidPosition: lowestBid.bidPosition,
                  previousMicrogonsPerSeat: 40_000_000n,
                  microgonsPerSeat: 46_000_000n,
                },
              },
              {
                id: 6,
                tick: 2_000_020,
                frameId,
                blockNumber: 24_000,
                type: BotActivityType.BidReceived,
                data: {
                  bidderAddress: lowestBid.address,
                  bidPosition: lowestBid.bidPosition,
                  previousBidPosition: lowestBid.bidPosition,
                  previousMicrogonsPerSeat: 46_000_000n,
                  microgonsPerSeat: 52_000_000n,
                },
              },
            ],
          } satisfies IHistoryFile;
        }
        return {
          activities: [
            {
              id: 1,
              tick: 2_000_050,
              frameId,
              type: BotActivityType.BidsSubmitted,
              data: {
                microgonsPerSeat: 56_000_000n,
                submittedCount: frameId === 120 ? 3 : 1,
                txFeePlusTip: 100_000n,
              },
            },
            {
              id: 2,
              tick: 2_000_060,
              frameId,
              type: BotActivityType.BidsRejected,
              data: { microgonsPerSeat: 57_000_000n, submittedCount: 2, rejectedCount: 1 },
            },
            {
              id: 3,
              tick: 2_000_080,
              frameId,
              type: BotActivityType.BidsSubmitted,
              data: { microgonsPerSeat: 58_000_000n, submittedCount: 2, txFeePlusTip: 100_000n },
            },
          ],
        } satisfies IHistoryFile;
      }
      return detailsByFrame.get(frameId) ?? createFrameDetail(frameId, createMiningSlots(frameId), winningBids);
    }),
  };
  botClient.connectDeferred.resolve();
  resetOnlyOneInstance(Bot);
  const bot = new Bot(config as Config, getDbPromise(), getServerApiClient());
  Object.defineProperties(bot, {
    isReady: { value: true, configurable: true, writable: true },
    isSyncing: { value: false, configurable: true, writable: true },
    isBroken: { value: false, configurable: true, writable: true },
    blockWatch: { get: () => getBlockWatch(), configurable: true },
  });
  mocked(getBot).mockReturnValue(
    Vue.reactive(
      Object.assign(bot, {
        syncProgress: 100,
        historicalDbProgress: 100,
        state: {
          currentFrameId: 120,
          botLastActiveBlockNumber: 24_004,
          winningBids: winningBids.map(bid => ({ ...bid, fundedMaxMicrogonsPerSeat: 80_000_000n })),
          auctionSnapshot: {
            frameId: 120,
            blockNumber: 24_004,
            seatCount: 144,
            seatGoal: 144,
            bidIncrement: 10_000n,
            minimumBid: 0n,
            micronotsPerSeat: 9_000_000n,
            availableMinerCount: 142,
            paidBids: [63_000_000n, 57_000_000n],
            fundedMicrogons: 120_000_000n,
            protectedMicrogons: 10_000n,
            rivalMaximums: [80_000_000n, 80_000_000n],
            isBiddingOpen: true,
          },
          currentAuctionSeatCount: 144,
          maximumBidMicrogonsPerSeat: 600_000_000n,
          botCapital: { microgons: 42_344_000_000n, micronots: 545_000_000n },
          bidsInCurrentFrame: 240,
          isBiddingOpen: true,
          currentTick: 2_000_100,
          maxSeatsInPlay: 100,
          finalizedFrameId: 120,
          lastBid: {
            submittedAtTick: 2_000_080,
            expectedFinalizationTick: 2_000_085,
            isFinalized: true,
            microgonsPerSeat: 58_000_000n,
            seats: 2,
          },
          nextBid: { atTick: 2_000_130, microgonsPerSeat: 63_000_000n, alreadyWinningSeats: 1, seats: 2 },
        },
        refreshState: fn(async () => undefined),
        getClient: fn(async () => botClient),
      }),
    ) as unknown as ReturnType<typeof getBot>,
  );
  mocked(getMining, { partial: true }).mockReturnValue({
    fetchCurrentMiningSeats: fn(async () => liveSlots),
    fetchTickAtStartOfAuctionClosing: fn(async () => 2_000_120),
  });
  mocked(getMiningFrames, { partial: true }).mockReturnValue({
    currentTick: 2_000_100,
    currentFrameId: 120,
    onFrameId: fn<ReturnType<typeof getMiningFrames>['onFrameId']>(callback => {
      void callback(getMiningFrames().currentFrameId);
      return { unsubscribe: fn() };
    }),
    framesById: Object.fromEntries(
      frames.map(frame => [
        frame.id,
        {
          frameId: frame.id,
          frameStartTick: frame.firstTick,
          dateStart: new Date(frame.date),
          firstBlockNumber: null,
          firstBlockHash: null,
          firstBlockTick: null,
          firstBlockSpecVersion: null,
        },
      ]),
    ),
    load: fn(async () => undefined),
    getTickStart: fn((frameId: number) => 2_000_000 + frameId * 10 - 9),
    getTickEnd: fn((frameId: number) => 2_000_000 + frameId * 10),
    estimateTickEnd: fn((frameId: number) => 2_000_000 + frameId * 10),
    getCurrentFrameProgress: fn(() => 62),
    getFrameDate: fn((frameId: number) => new Date(Date.UTC(2026, 7, frameId - 100))),
    onTick: fn(() => ({ unsubscribe: fn() })),
  });
  const calculatorData = new BiddingCalculatorData(getMining(), getMiningFrames());
  Object.assign(calculatorData, {
    loadingFrameId: 120,
    loadedFrameIdPromise: Promise.resolve(120),
    microgonsToMineThisSeat: 640_000_000n,
    micronotsToMineThisSeat: 8_000_000n,
    currentMicronotsForBid: 390_740_000n,
    nextCohortSize: 144,
    previousDayLowBid: 573_000_000n,
    previousDayMidBid: 600_000_000n,
    previousDayHighBid: 630_000_000n,
    microgonExchangeRateTo: { USD: 1_000_000n, ARGNOT: 14_000_000n },
  });
  const calculator = new BiddingCalculator(calculatorData, config.biddingRules);
  calculator.calculateBidAmounts();
  Object.assign(calculator, {
    onLoad: fn((callback: () => void) => {
      callback();
      return { unsubscribe: fn() };
    }),
    load: fn(async () => undefined),
  });
  mocked(getBiddingCalculator).mockReturnValue(calculator);
  mocked(getBiddingCalculatorData).mockReturnValue(calculatorData);
  const miners = liveSlots.flatMap(slot => slot.seats).filter(seat => seat.miner);
  const latestBlockTime = blockTime ?? Date.now() - 21_000;
  const headers: IBlockHeaderInfo[] = Array.from({ length: 7 }, (_, index) => ({
    isFinalized: index < 5,
    blockNumber: 23_998 + index,
    blockHash: `0x${(23_998 + index).toString(16).padStart(64, '0')}`,
    parentHash: `0x${(23_997 + index).toString(16).padStart(64, '0')}`,
    author: miners[Math.max(0, index - 2)].miner!.address,
    blockTime: latestBlockTime - (6 - index) * 60_000,
    tick: 2_000_094 + index,
    frameId: 120,
  }));
  const blockEvents = createTypedEventEmitter<{ 'best-blocks': (headers: IBlockHeaderInfo[]) => void }>();
  mocked(getBlockWatch).mockReturnValue({
    getLatestFinalizedSnapshot: fn(async () => ({
      block: headers[4],
      api: {
        query: {
          system: {
            account: {
              // eslint-disable-next-line argon/no-redundant-contextual-parameter-types -- The partial RPC mock has no account-address context.
              multi: async (addresses: string[]) =>
                addresses.map(address => {
                  const wallets = useWallets();
                  const wallet =
                    address === wallets.miningBotWallet.address ? wallets.miningBotWallet : wallets.defaultArgonWallet;
                  return { data: { free: wallet.availableMicrogons, reserved: wallet.reservedMicrogons } };
                }),
            },
          },
          ownership: {
            account: {
              // eslint-disable-next-line argon/no-redundant-contextual-parameter-types -- The partial RPC mock has no account-address context.
              multi: async (addresses: string[]) =>
                addresses.map(address => {
                  const wallets = useWallets();
                  const wallet =
                    address === wallets.miningBotWallet.address ? wallets.miningBotWallet : wallets.defaultArgonWallet;
                  return { free: wallet.availableMicronots, reserved: wallet.reservedMicronots };
                }),
            },
          },
          miningSlot: {
            bidsForNextSlotCohort: async () =>
              getMyMiningSeats().allWinningBids.map(bid => ({
                accountId: bid.address,
                externalFundingAccount:
                  typeof bid.subAccountIndex === 'number'
                    ? useWallets().miningBotWallet.address
                    : '5SyntheticOtherFunding',
                bidAtTick: bid.lastBidAtTick,
                bid: bid.microgonsPerSeat ?? 0n,
                argonots: bid.micronotsStakedPerSeat ?? 0n,
              })),
          },
        },
      },
    })),
    latestHeaders: headers.slice(-3),
    finalizedBlockHeader: headers[4],
    bestBlockHeader: headers.at(-1),
    getBlockTime: fn(async (blockNumber: number) => new Date(latestBlockTime + (blockNumber - 24_004) * 60_000)),
    start: fn(async () => undefined),
    getParentHeader: fn(
      async (header: IBlockHeaderInfo) => headers.find(item => item.blockHash === header.parentHash)!,
    ),
    getEvents: fn(
      async (): Promise<RuntimeSystemEventRecord[]> => [
        {
          phase: { type: 'Finalization' },
          topics: [],
          event: {
            section: 'blockRewards',
            method: 'RewardCreated',
            data: {
              rewards: [
                {
                  accountId: '5SyntheticNetworkMiner',
                  rewardType: { type: 'Miner' },
                  blockSealAuthority: null,
                  argons: 5_450_000n,
                  ownership: 4_900_000n,
                },
              ],
            },
          },
        },
        ...Array.from(
          { length: 8 },
          (_, index): RuntimeSystemEventRecord => ({
            phase: { type: 'ApplyExtrinsic', value: index },
            topics: [],
            event: {
              section: 'system',
              method: 'ExtrinsicSuccess',
              data: {
                dispatchInfo: {
                  weight: { refTime: 0n, proofSize: 0n },
                  class: { type: 'Normal' },
                  paysFee: { type: 'Yes' },
                },
              },
            },
          }),
        ),
      ],
    ),
    events: blockEvents,
  } as unknown as ReturnType<typeof getBlockWatch>);
  mocked(getWalletKeys, { partial: true }).mockReturnValue({
    defaultArgonAddress: '5SyntheticInternalWallet',
    getMiningBotSubaccounts: fn(async () => ({
      '5SyntheticOurBid1': { index: 0 },
      '5SyntheticOurBid2': { index: 1 },
    })),
  });
  const capitalTransfers = [
    {
      walletAddress: wallets.miningBotWallet.address,
      currency: 'argon' as const,
      amount: 500_000_000n,
      otherParty: wallets.defaultArgonWallet.address,
    },
    {
      walletAddress: wallets.miningBotWallet.address,
      currency: 'argonot' as const,
      amount: 25_000_000n,
      otherParty: wallets.defaultArgonWallet.address,
    },
    {
      walletAddress: wallets.miningBotWallet.address,
      currency: 'argon' as const,
      amount: 125_000_000n,
      otherParty: '5SyntheticExternalFunder',
    },
    {
      walletAddress: wallets.miningBotWallet.address,
      currency: 'argon' as const,
      amount: -100_000_000n,
      otherParty: wallets.defaultArgonWallet.address,
    },
    {
      walletAddress: wallets.defaultArgonWallet.address,
      currency: 'argon' as const,
      amount: -500_000_000n,
      otherParty: wallets.miningBotWallet.address,
    },
    {
      walletAddress: wallets.miningBotWallet.address,
      currency: 'argon' as const,
      amount: 10_000_000n,
      otherParty: wallets.miningBotWallet.address,
    },
    {
      walletAddress: wallets.miningBotWallet.address,
      currency: 'argonot' as const,
      amount: -5_000_000n,
      otherParty: wallets.defaultArgonWallet.address,
    },
  ].map<IWalletTransferRecord>((transfer, index) => ({
    ...transfer,
    id: index + 1,
    walletName: transfer.walletAddress === wallets.miningBotWallet.address ? 'miningBot' : 'argon',
    transferType: 'transfer',
    isInternal: transfer.otherParty !== '5SyntheticExternalFunder',
    extrinsicIndex: 2,
    microgonsForArgonot: 14_000_000n,
    microgonsForUsd: 1_000_000n,
    blockNumber: 18_000 + index * 10,
    blockHash: `0x${(index + 1).toString(16).padStart(64, '0')}`,
    blockTime: new Date(Date.UTC(2026, 7, 3 + index, 12)),
    createdAt: new Date('2026-08-15T12:00:00Z'),
    updatedAt: new Date('2026-08-15T12:00:00Z'),
  }));
  mocked(getDbPromise).mockReturnValue(
    getDbPromise().then(db => ({
      ...db,
      bitcoinFissionsTable: { fetchAll: fn(async () => []) },
      walletTransfersTable: {
        fetchByWalletAddress: fn(async (address: string) =>
          capitalTransfers.filter(record => record.walletAddress === address).reverse(),
        ),
      },
      cohortsTable: {
        fetchByIds: fn(async (ids: number[]) =>
          ids.map(id => ({
            id,
            microgonsToBeMinedPerSeat: 42_000_000n,
            micronotsToBeMinedPerSeat: 8_000_000n,
            argonotPriceAtBid: 14_000_000n,
          })),
        ),
      },
    })) as ReturnType<typeof getDbPromise>,
  );
  mocked(useFinancials).mockReturnValue(
    Vue.reactive({
      financialPositionAggregate: reduceFinancialPositions([
        {
          group: 'mining',
          state: 'ready',
          observation: { observedAt: new Date('2026-08-15T12:00:00Z') },
          positions: [108, 118].map(id => {
            const cohort: IMiningCohortFinancialRecord = {
              id,
              progress: id === 108 ? 100 : 20,
              seatCountWon: id === 108 ? 10 : 5,
              microgonsBidPerSeat: id === 108 ? 50_000_000n : 74_600_000n,
              transactionFeesTotal: 1_000_000n,
              micronotsStakedPerSeat: 4_000_000n,
              microgonsToBeMinedPerSeat: 42_000_000n,
              micronotsToBeMinedPerSeat: 8_000_000n,
              argonotPriceAtBid: 14_000_000n,
              closingArgonotPrice: 14_000_000n,
              microgonsMinedTotal: id === 108 ? 650_000_000n : 122_600_000n,
              microgonsMintedTotal: 0n,
              micronotsMinedTotal: 0n,
              microgonFeesCollectedTotal: 0n,
              createdAt: '2026-08-03T12:00:00Z',
              updatedAt: '2026-08-15T12:00:00Z',
            };
            return createMiningCohortFinancialPosition({
              cohort,
              latestFrameId: 120,
              liveArgonotRateMicrogons: 14_000_000n,
              frameDates: new Map([
                [108, new Date('2026-08-03T12:00:00Z')],
                [118, new Date('2026-08-13T12:00:00Z')],
              ]),
            });
          }),
        },
      ]),
    }) as unknown as ReturnType<typeof useFinancials>,
  );
  resetOnlyOneInstance(MyMiningSeats.prototype.constructor);
  const myMiningSeats = Vue.reactive(
    Object.assign(
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- Vue unwraps private members required by the domain constructors.
      new MyMiningSeats(getDbPromise(), config as Config, getCurrency() as AppCurrency, getMiningFrames(), {
        mining: getMining(),
        bot: getBot(),
        managedByAccount: wallets.miningBotWallet.address,
      }),
      previewState,
    ),
  );
  mocked(getMyMiningSeats).mockReturnValue(myMiningSeats);
  return detailsByFrame;
}

function createFrame(id: number): IDashboardFrameStats {
  const activeSeatCount = Math.max(0, id - 112);
  const microgonsMinedTotal = BigInt(activeSeatCount) * 11_000_000n;
  const microgonsMintedTotal = BigInt(activeSeatCount) * 3_000_000n;
  const micronotsMinedTotal = BigInt(activeSeatCount) * 2_000_000n;
  const argonotPrice = 14_000_000n;
  const progress = id === 120 ? 62 : 100;
  const seatCostTotalFramed =
    (BigInt(activeSeatCount) * (45_000_000n - BigInt(activeSeatCount) * 1_000_000n) * BigInt(progress)) / 100n;
  const microgonValueOfRewards = Currency.microgonValueOfMiningRewards({
    microgonsMined: microgonsMinedTotal,
    microgonsMinted: microgonsMintedTotal,
    micronotsMined: micronotsMinedTotal,
    argonotPrice,
  });
  const profit = microgonValueOfRewards - seatCostTotalFramed;
  const profitPct = getPercent(profit, seatCostTotalFramed);

  const frame: IDashboardFrameStats = {
    id,
    isProcessed: id < 120,
    date: `2026-08-${String(id - 105).padStart(2, '0')}`,
    firstTick: 2_000_000 + id * 10 - 9,
    allMinersCount: 40 + (id % 8),
    seatCountActive: activeSeatCount,
    seatCostTotalFramed,
    blocksMinedTotal: activeSeatCount * 74,
    microgonToUsd: [1_000_000n],
    microgonToArgonot: [argonotPrice],
    microgonsMinedTotal,
    microgonsMintedTotal,
    micronotsMinedTotal,
    microgonFeesCollectedTotal: BigInt(activeSeatCount) * 500_000n,
    microgonValueOfRewards,
    progress,
    profit: Number(profit),
    profitPct,
    earningsToDateMicrogons: 0n,
    expected: {
      blocksMinedTotal: activeSeatCount * 95,
      micronotsMinedTotal: BigInt(activeSeatCount) * 3_000_000n,
      microgonsMinedTotal: BigInt(activeSeatCount) * 14_000_000n,
      microgonsMintedTotal: BigInt(activeSeatCount) * 4_000_000n,
      microgonValueOfRewards: BigInt(activeSeatCount) * 17_000_000n,
    },
  };
  return frame;
}

function createFrameDetail(
  frameId: number,
  slots: IMiningSlot[],
  winningBids: (IWinningBid & { micronotsStakedPerSeat: bigint })[],
): IMiningFrameDetail {
  return {
    frameId,
    totalBidCount: 47,
    auctionSeatCount: 144,
    myLastBidMicrogons: 58_000_000n,
    winningBids,
    slots,
    expectedAuctionCloseTick: 2_000_160,
  };
}

function createWinningBids(): (IWinningBid & { micronotsStakedPerSeat: bigint })[] {
  return [
    {
      address: '5SyntheticOurBid1',
      subAccountIndex: 0,
      bidPosition: 2,
      microgonsPerSeat: 63_000_000n,
      micronotsStakedPerSeat: 9_000_000n,
    },
    {
      address: '5SyntheticCompetitor1',
      bidPosition: 4,
      microgonsPerSeat: 60_000_000n,
      micronotsStakedPerSeat: 7_500_000n,
    },
    {
      address: '5SyntheticOurBid2',
      subAccountIndex: 1,
      bidPosition: 7,
      microgonsPerSeat: 57_000_000n,
      micronotsStakedPerSeat: 6_500_000n,
    },
    {
      address: '5SyntheticCompetitor2',
      bidPosition: 9,
      microgonsPerSeat: 52_000_000n,
      micronotsStakedPerSeat: 5_000_000n,
    },
  ];
}

function createMiningSlots(frameId: number, historical = false): IMiningSlot[] {
  return Array.from({ length: 10 }, (_, slotId) => ({
    slotId,
    seats: Array.from({ length: 5 }, (_, index) => {
      const isOurs = (slotId + index) % 7 === 0;
      const isEmpty = (slotId + index) % 6 === 0;
      const hasBid = slotId === frameId % 10 && index >= 2;
      return {
        id: `${numericToAlpha(slotId)}${index + 1}`,
        index,
        slotId,
        miner: isEmpty
          ? null
          : {
              startingFrameId: frameId - ((slotId + index) % 9),
              address: isOurs ? '5SyntheticOurMiner' : `5SyntheticCompetitor${slotId}${index}`,
              isOurs,
              bidAmount: BigInt(48 + slotId + index) * 1_000_000n,
              micronotsStaked: BigInt(5 + index) * 1_000_000n,
            },
        bid: hasBid
          ? {
              startingFrameId: frameId + (historical ? 0 : 10),
              slotId,
              address: index === 2 ? '5SyntheticOurBid1' : `5SyntheticChallenger${index}`,
              bidAmount: BigInt(64 - index) * 1_000_000n,
              micronotsStaked: BigInt(8 - index) * 1_000_000n,
            }
          : null,
      };
    }),
  }));
}
