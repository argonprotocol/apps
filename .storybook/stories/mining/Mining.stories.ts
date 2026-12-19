import * as Vue from 'vue';
import { Chart } from 'chart.js';
import type { Meta, StoryObj } from '@storybook/vue3-vite';
import {
  createTypedEventEmitter,
  MICROGONS_PER_ARGON,
  MICRONOTS_PER_ARGONOT,
  MINING_BID_PROXY_FEE_FLOAT,
} from '@argonprotocol/apps-core';
import { fn, mocked, userEvent, within } from 'storybook/test';
import AppScreen from '../../components/AppScreen.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { setupMiningPortfolioScenario } from '../../scenarios/setupMiningPortfolioScenario.ts';
import { setCertificationGuide } from '../../scenarios/setupCertificationScenario.ts';
import {
  InstallStepErrorType,
  InstallStepKey,
  InstallStepStatus,
  MiningSetupStatus,
  TopTab,
  type IConfig,
} from '../../../src-vue/interfaces/IConfig.ts';
import { Config } from '../../../src-vue/lib/Config.ts';
import type { TransactionInfo } from '../../../src-vue/lib/TransactionInfo.ts';
import { getBot, getInstaller } from '../../../src-vue/stores/startup.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { getMiningSetup, getWalletKeys, useWallets } from '../../../src-vue/stores/wallets.ts';
import { getMyMiningSeats } from '../../../src-vue/stores/myMiningSeats.ts';
import { useMiningAssetBreakdown } from '../../../src-vue/stores/miningAssetBreakdown.ts';
import { useFinancials } from '../../../src-vue/stores/financials.ts';
import { getDbPromise } from '../../../src-vue/stores/helpers/dbPromise.ts';
import { OperationalStepId } from '../../../src-vue/stores/certificationController.ts';
import { calculatePositionReturn } from '../../../src-vue/lib/financials/index.ts';
import Mining from '../../../src-vue/screens/Mining.vue';
import MiningCapitalInvestedOverlay from '../../../src-vue/overlays/mining/MiningCapitalInvestedOverlay.vue';
import CapitalCollectedOverlay from '../../../src-vue/overlays/mining/CapitalCollectedOverlay.vue';
import AlertBars from '../../../src-vue/navigation/AlertBars.vue';
import { getMainchainClients } from '../../../src-vue/stores/mainchain.ts';
import { getTransactionTracker } from '../../../src-vue/stores/transactions.ts';
import { createScenarioTransactionInfo } from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { ExtrinsicType } from '../../../src-vue/interfaces/ITransactionRecord.ts';
import { getBitcoinLocks } from '../../../src-vue/stores/bitcoin.ts';
import BotEditOverlay from '../../../src-vue/overlays/BotEditOverlay.vue';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';

const biddingRules = {
  ...(Config.getDefault('biddingRules') as IConfig['biddingRules']),
  initialMicrogonRequirement: 500n * BigInt(MICROGONS_PER_ARGON),
  initialMicronotRequirement: 100n * BigInt(MICRONOTS_PER_ARGONOT),
};

const meta = {
  title: 'Mining/Overview',
  component: Mining,
  render: (_args, { parameters }) => ({
    components: { AppScreen, Mining, BotEditOverlay },
    setup() {
      function preventCommands(event: Event) {
        if (event instanceof KeyboardEvent && ['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        if (event.target instanceof Element && event.target.closest('[data-chart-history]')) return;
        if (event.target instanceof Element && event.target.closest('[aria-label="View mining returns history"]'))
          return;
        event.preventDefault();
        event.stopPropagation();
      }
      return { hoverInfo: Boolean(parameters.hoverInfo), preventCommands };
    },
    template:
      '<AppScreen :interactive="hoverInfo" :scenarioLabel="hoverInfo ? \'Chart details preview\' : undefined"><div class="h-full" @click.capture="preventCommands" @keydown.capture="preventCommands"><Mining /><BotEditOverlay /></div></AppScreen>',
  }),
} satisfies Meta<typeof Mining>;

export default meta;
type Story = StoryObj<typeof meta>;

async function inspectMiningDay(canvasElement: HTMLElement, index = -1) {
  await userEvent.click(await within(canvasElement).findByRole('button', { name: /^View mining returns history$/ }));
  const canvas = await within(canvasElement.ownerDocument.body).findByLabelText('Earnings history');
  const chart = Chart.getChart(canvas as HTMLCanvasElement)!;
  const point = chart.getDatasetMeta(1).data.at(index)!;
  const bounds = canvas.getBoundingClientRect();
  await userEvent.pointer({
    target: canvas,
    coords: { clientX: bounds.left + point.x, clientY: bounds.top + point.y },
    keys: '[MouseLeft]',
  });
}

function setupMiningSetupErrorScenario(retrySucceeds = false) {
  setupMiningPortfolioScenario();
  Object.assign(getConfig(), {
    miningSetupStatus: MiningSetupStatus.Installing,
    isServerAdded: true,
    isServerInstalled: true,
    isServerInstalling: false,
    hasSavedBiddingRules: true,
    biddingRules,
  });

  const ensure = fn().mockRejectedValue(new Error('Unable to submit the mining setup transaction.'));
  if (retrySucceeds) {
    ensure.mockRejectedValueOnce(new Error('Unable to submit the mining setup transaction.')).mockResolvedValue({
      kind: 'ready',
    });
  }
  mocked(getMiningSetup, { partial: true }).mockReturnValue({ ensure });
}

export const Start: Story = {
  beforeEach: () => {
    setupAppScenario({ selectedTab: TopTab.Mining });
  },
  render: () => ({
    components: { AppScreen, Mining, BotEditOverlay },
    setup() {
      return {
        config: getConfig(),
        MiningSetupStatus,
      };
    },
    template: `
      <AppScreen :interactive="config.miningSetupStatus === MiningSetupStatus.None">
        <Mining /><BotEditOverlay />
      </AppScreen>
    `,
  }),
};

export const ServerRequired: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Mining,
      config: { miningSetupStatus: MiningSetupStatus.Checklist },
    });
  },
};

export const BiddingRules: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    Object.assign(getConfig(), { hasSavedBiddingRules: true });
    getBot().loadServerConfig = fn(async () => undefined);
  },
  render: () => ({
    components: { AppScreen, Mining, BotEditOverlay },
    setup() {
      Vue.onMounted(() => {
        basicEmitter.emit('openBotEditOverlay');
      });
    },
    template:
      '<AppScreen scenarioLabel="Bot settings and projections · Fixed state preview"><Mining /><BotEditOverlay /></AppScreen>',
  }),
  play: async ({ canvasElement }) => {
    const preview = within(canvasElement.ownerDocument.body);
    const dialog = await preview.findByRole('dialog');
    await within(dialog).findByText('Minimum 10-Day Return');
    await within(dialog).findByText('Estimated Revenue Per Mining Seat');
    dialog.setAttribute('inert', '');
  },
};

export const ReturnSettingsRequired: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    getBitcoinLocks().getActiveLocks = fn(() => []);
    mocked(getMainchainClients, { partial: true }).mockReturnValue({
      hasConnectedClient: fn(() => true),
      events: createTypedEventEmitter(),
    });
    Object.assign(getBot(), {
      isReady: false,
      isBroken: true,
      serverError: 'Update Argon Desktop and save your minimum 10-day return in Bot Settings before bidding.',
    });
  },
  render: () => ({
    components: { AppScreen, AlertBars, Mining, BotEditOverlay },
    template:
      '<AppScreen scenarioLabel="Return settings required · Fixed state preview"><AlertBars /><Mining /><BotEditOverlay /></AppScreen>',
  }),
};

export const ServerInstalling: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Mining,
      config: {
        miningSetupStatus: MiningSetupStatus.Checklist,
        isServerAdded: true,
        serverAdd: { localComputer: {} },
      },
    });
  },
};

export const BotStartupFailed: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Mining,
      config: {
        miningSetupStatus: MiningSetupStatus.Installing,
        isServerAdded: true,
        isServerInstalled: false,
        isServerInstalling: true,
      },
    });
    const config = getConfig();
    config.serverInstaller = Config.getDefault('serverInstaller') as IConfig['serverInstaller'];
    for (const step of Object.values(InstallStepKey)) {
      config.serverInstaller[step].status =
        step === InstallStepKey.MiningLaunch ? InstallStepStatus.Failed : InstallStepStatus.Completed;
      config.serverInstaller[step].progress = step === InstallStepKey.MiningLaunch ? 0 : 100;
    }
    config.serverInstaller.errorType = InstallStepErrorType.MiningLaunch;
    config.serverInstaller.errorMessage = 'Bot startup failed: Local client has not synchronized';
  },
};

export const MiningSetupTransactionRecovery: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Mining,
      config: {
        miningSetupStatus: MiningSetupStatus.Installing,
        isServerAdded: true,
        isServerInstalled: true,
        isServerInstalling: false,
        hasSavedBiddingRules: true,
        biddingRules,
      },
    });
    mocked(getMiningSetup, { partial: true }).mockReturnValue({
      ensure: fn(async () => ({
        kind: 'transaction' as const,
        txInfo: {
          tx: { id: 42 },
          getStatus: fn(() => ({ progressPct: 62 })),
          subscribeToProgress: fn((callback: Parameters<TransactionInfo['subscribeToProgress']>[0]) => {
            void callback({
              progressPct: 62,
              progressMessage: 'Waiting for 4th Block...',
              confirmations: 2,
              expectedConfirmations: 4,
              isMaxed: false,
            });
            return fn();
          }),
        } as any,
        waitForCompletion: new Promise<void>(() => undefined),
      })),
    });
  },
};

export const MiningSetupTransactionError: Story = {
  beforeEach: () => {
    setupMiningSetupErrorScenario();
  },
};

export const MiningSetupTransactionRetry: Story = {
  beforeEach: () => {
    setupMiningSetupErrorScenario(true);
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await userEvent.click(await canvas.findByRole('button', { name: 'Retry Mining Setup' }));
  },
};

export const ServerUpdatingWithoutBotApi: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    Object.assign(getBot(), { isReady: false });
    getConfig().isServerInstalling = true;
  },
};

export const ServerUpdatingWithBotApi: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    getConfig().isServerInstalling = true;
  },
};

export const ServerUpdateFailed: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    Object.assign(getBot(), { isReady: false });

    const config = getConfig();
    config.isServerInstalling = true;
    config.serverInstaller = Config.getDefault('serverInstaller') as IConfig['serverInstaller'];
    config.serverInstaller.errorType = InstallStepErrorType.ArgonInstall;
    config.serverInstaller.errorMessage = 'Argon syncstatus returned error JSON too many times';

    mocked(getInstaller, { partial: true }).mockReturnValue({
      runFailedStep: fn(async () => undefined),
    });
  },
};

export const RulesRequired: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Mining,
      config: {
        miningSetupStatus: MiningSetupStatus.Checklist,
        isServerAdded: true,
        isServerInstalled: true,
        serverAdd: { localComputer: {} },
      },
    });
  },
};

export const FundingRequired: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Mining,
      config: {
        miningSetupStatus: MiningSetupStatus.Checklist,
        isServerAdded: true,
        isServerInstalled: true,
        serverAdd: { localComputer: {} },
        hasSavedBiddingRules: true,
        biddingRules,
      },
    });
  },
};

export const ReadyToLaunch: Story = {
  beforeEach: () => {
    const { wallets } = setupAppScenario({
      selectedTab: TopTab.Mining,
      config: {
        miningSetupStatus: MiningSetupStatus.Checklist,
        isServerAdded: true,
        isServerInstalled: true,
        serverAdd: { localComputer: {} },
        hasSavedBiddingRules: true,
        biddingRules,
      },
    });

    wallets.totalMiningMicrogons = biddingRules.initialMicrogonRequirement + MINING_BID_PROXY_FEE_FLOAT;
    wallets.miningBotWallet.availableMicronots = biddingRules.initialMicronotRequirement;
  },
};

export const ChartHistory: Story = {
  parameters: { hoverInfo: true },
  beforeEach: async () => {
    const frameDetails = setupMiningPortfolioScenario();
    getBot().state!.finalizedFrameId = 117;

    const frame = getMyMiningSeats().frames.at(-2)!;
    frame.allMinersCount = 0;
    frame.seatCostTotalFramed = 0n;
    frame.profitPct = 9_999;

    const client = await getBot().getClient();
    const detail = structuredClone(await client.fetch('/mining-frame', frame.id));
    detail.totalBidCount = 144;
    for (const [index, bid] of detail.winningBids.entries()) {
      bid.bidPosition = index;
      bid.microgonsPerSeat = BigInt(58 - index * 2) * 1_000_000n;
    }
    for (let index = detail.winningBids.length; index < 144; index++) {
      detail.winningBids.push({
        address: `5SyntheticAuctionMiner${index}`,
        bidPosition: index,
        microgonsPerSeat: BigInt(52 + (index % 7)) * 1_000_000n,
        micronotsStakedPerSeat: 5_000_000n,
      });
    }
    for (const [index, bid] of detail.winningBids.entries()) {
      bid.address = `5SyntheticNetworkMiner${index}`;
      delete bid.subAccountIndex;
    }
    frameDetails.set(frame.id, detail);

    const emptyAuctionFrame = getMyMiningSeats().frames.at(-3)!;
    const emptyAuction = structuredClone(await client.fetch('/mining-frame', emptyAuctionFrame.id));
    emptyAuction.totalBidCount = 0;
    emptyAuction.auctionSeatCount = 10;
    emptyAuction.winningBids = [];
    frameDetails.set(emptyAuctionFrame.id, emptyAuction);

    const mockedClient = mocked(client);
    const fetch = mockedClient.fetch.getMockImplementation()!;
    mockedClient.fetch.mockImplementation((async (method: string, frameId: number) => {
      if (method === '/history') return { activities: [] };
      return fetch('/mining-frame', frameId);
    }) as typeof client.fetch);
    mocked(getBot().getClient).mockResolvedValue(client);
  },
  play: ({ canvasElement }) => inspectMiningDay(canvasElement, -2),
};

export const OwnedSeatPortfolio: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);

    await userEvent.hover(await canvas.findByText('A1'));
  },
};

export const BidUpdateInProgress: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    getBot().miningActivities = {
      version: 1,
      revision: 1,
      biddingRulesRevision: 1,
      bid: {
        revision: 1,
        frameId: getBot().state!.currentFrameId,
        kind: 'increasing-high-bid',
        origin: 'user',
        status: 'pending',
        from: 85_000_000n,
        target: 90_000_000n,
        minimumBid: 0n,
        maximumBid: 90_000_000n,
        transactions: [
          {
            hash: `0x${'01'.repeat(32)}`,
            kind: 'maximum',
            status: 'in-block',
            submissionStatus: 'submitted',
            preparedAtBlock: 123450,
            submittedAtBlock: 123450,
            expiresAtBlock: 123458,
            checkedThroughBlock: 123450,
            observedAtBlock: 123453,
            inclusion: { blockNumber: 123452, blockHash: `0x${'02'.repeat(32)}` },
            confirmations: 2,
          },
        ],
      },
    };
    Object.assign(getBot().state!, {
      isBidInProgress: true,
      pendingBidIncreaseMaxMicrogonsPerSeat: 90_000_000n,
      nextBid: undefined,
    });
  },
};

export const CurrentValue: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
  },
  render: () => ({
    components: { AppScreen, Mining },
    setup() {
      function preventOtherCommands(event: Event) {
        if (
          event.target instanceof Element &&
          event.target.closest(
            '[aria-label="View estimated revenue per mining seat"], [aria-label="View expected return per mining seat"], [data-testid="MiningSeatValueOverlay"]',
          )
        )
          return;
        event.preventDefault();
        event.stopPropagation();
      }
      return { preventOtherCommands };
    },
    template:
      '<AppScreen interactive scenarioLabel="Seat estimates preview · Example values"><div class="h-full" @click.capture="preventOtherCommands" @keydown.capture="preventOtherCommands"><Mining /></div></AppScreen>',
  }),
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', { name: 'View estimated revenue per mining seat' }),
    );
  },
};

export const ExpectedReturn: Story = {
  ...CurrentValue,
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', { name: 'View expected return per mining seat' }),
    );
  },
};

export const RevenueHistory: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
  },
  render: () => ({
    components: { AppScreen, Mining, BotEditOverlay },
    setup() {
      function preventOtherCommands(event: Event) {
        const element = event.target instanceof Element ? event.target : null;
        if (element?.closest('[aria-label="View mining revenue history"], [data-testid="CapitalCollectedOverlay"]'))
          return;
        event.preventDefault();
        event.stopPropagation();
      }
      return { preventOtherCommands };
    },
    template:
      '<AppScreen interactive scenarioLabel="Revenue history preview · Example values"><div class="h-full" @click.capture="preventOtherCommands" @keydown.capture="preventOtherCommands"><Mining /><BotEditOverlay /></div></AppScreen>',
  }),
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole('button', { name: /^View mining revenue history$/ }));
  },
};

export const PriceHistory: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario({ blockTime: Date.UTC(2026, 7, 15, 12) });
  },
  render: () => ({
    components: { AppScreen, Mining },
    setup() {
      function preventOtherCommands(event: Event) {
        if (
          event.target instanceof Element &&
          event.target.closest('[aria-label="View mining price history"], [data-testid="MiningPriceHistoryOverlay"]')
        )
          return;
        event.preventDefault();
        event.stopPropagation();
      }
      return { preventOtherCommands };
    },
    template:
      '<AppScreen interactive scenarioLabel="Price history preview · Example values"><div class="h-full" @click.capture="preventOtherCommands" @keydown.capture="preventOtherCommands"><Mining /></div></AppScreen>',
  }),
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole('button', { name: 'View mining price history' }));
  },
};

export const ReturnsHistory: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    getConfig().returnMetric = 'APY';
  },
  render: () => ({
    components: { AppScreen, Mining },
    setup() {
      function preventOtherCommands(event: Event) {
        if (
          event.target instanceof Element &&
          event.target.closest('[aria-label="View mining returns history"], [data-testid="MiningReturnsOverlay"]')
        )
          return;
        event.preventDefault();
        event.stopPropagation();
      }
      return { preventOtherCommands };
    },
    template:
      '<AppScreen interactive scenarioLabel="Mining charts preview · Example values"><div class="h-full" @click.capture="preventOtherCommands" @keydown.capture="preventOtherCommands"><Mining /></div></AppScreen>',
  }),
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole('button', { name: 'View mining returns history' }));
  },
};

export const CapitalInvested: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
  },
  render: () => ({
    components: { AppScreen, Mining, BotEditOverlay },
    setup() {
      function preventCommands(event: Event) {
        if (event.target instanceof Element && event.target.closest('[aria-label="View mining capital invested"]'))
          return;
        event.preventDefault();
        event.stopPropagation();
      }
      return { preventCommands };
    },
    template:
      '<AppScreen interactive scenarioLabel="Capital invested preview · Example values"><div class="h-full" @click.capture="preventCommands" @keydown.capture="preventCommands"><Mining /><BotEditOverlay /></div></AppScreen>',
  }),
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole('button', { name: 'View mining capital invested' }));
  },
};

export const CapitalInvestedHistoryUnavailable: Story = {
  ...CapitalInvested,
  beforeEach: async () => {
    setupMiningPortfolioScenario();
    const db = await getDbPromise();
    mocked(db.walletTransfersTable).fetchByWalletAddress.mockRejectedValue(
      new Error('Synthetic wallet history failure'),
    );
  },
};

export const CapitalInvestedLoading: Story = {
  beforeEach: async () => {
    setupMiningPortfolioScenario();
    const db = await getDbPromise();
    mocked(db.walletTransfersTable).fetchByWalletAddress.mockImplementation(() => new Promise(() => undefined));
  },
  render: () => ({
    components: { AppScreen, MiningCapitalInvestedOverlay },
    template:
      '<AppScreen scenarioLabel="Loading mining capital · Fixed preview"><MiningCapitalInvestedOverlay :isOpen="true" inert /></AppScreen>',
  }),
};

export const RevenueHistoryLoading: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
  },
  render: () => ({
    components: { AppScreen, CapitalCollectedOverlay },
    template:
      '<AppScreen scenarioLabel="Loading mining earnings · Fixed preview"><CapitalCollectedOverlay :isOpen="true" :frames="[]" :cohorts="[]" :latestFrameId="120" :isLoaded="false" :isHistoricalMetricsPending="true" :hasHistoryError="false" inert /></AppScreen>',
  }),
};

export const LiveBiddingBeforeEarningsImport: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    Object.assign(getBot().state!, { isBidInProgress: true, nextBid: undefined });
    const seats = getMyMiningSeats();
    seats.frames = seats.frames.filter(frame => frame.id < seats.latestFrameId);
  },
};

export const CurrentDayInProgress: Story = {
  parameters: { hoverInfo: true },
  beforeEach: () => {
    setupMiningPortfolioScenario();
    Object.assign(getMyMiningSeats().frames.at(-1)!, { progress: 50, profitPct: 1.4 });
  },
  play: ({ canvasElement }) => inspectMiningDay(canvasElement),
};

export const CurrentAuctionSettling: Story = {
  parameters: { hoverInfo: true },
  beforeEach: () => {
    const frameDetails = setupMiningPortfolioScenario();
    const frameId = getMyMiningSeats().latestFrameId;
    frameDetails.get(frameId)!.auctionCloseTick = 1_000;
    Object.assign(getBot().state!, { isBiddingOpen: false, nextBid: undefined });
  },
  play: ({ canvasElement }) => inspectMiningDay(canvasElement),
};

export const FirstMiningDay: Story = {
  parameters: { hoverInfo: true },
  beforeEach: () => {
    setupMiningPortfolioScenario();
    const seats = getMyMiningSeats();
    seats.frames = seats.frames.filter(frame => frame.id === seats.latestFrameId);
    Object.assign(seats.frames[0], {
      progress: 1,
      profitPct: -100,
      earningsToDateMicrogons: 0n,
      blocksMinedTotal: 0,
      microgonsMinedTotal: 0n,
      microgonsMintedTotal: 0n,
      micronotsMinedTotal: 0n,
      microgonValueOfRewards: 0n,
    });
  },
  play: ({ canvasElement }) => inspectMiningDay(canvasElement),
};

export const RestoringHistoricalEarnings: Story = {
  parameters: { hoverInfo: true },
  beforeEach: () => {
    setupMiningPortfolioScenario();
    Object.assign(getMyMiningSeats(), { frames: [], miningCohorts: [] });
    const bot = getBot();
    Object.assign(bot.state!, { isSyncing: true, syncProgress: 64.5 });
    bot.syncProgress = 58.05;
  },
};

export const HistoricalEarningsRecoveryNeedsAttention: Story = {
  parameters: { hoverInfo: true },
  beforeEach: () => {
    setupMiningPortfolioScenario();
    const bot = getBot();
    Object.assign(bot.state!, { isSyncing: true, historyError: 'Archive RPC is unavailable' });
  },
};

export const UpdatingHistoricalMiningData: Story = {
  parameters: { hoverInfo: true },
  beforeEach: () => {
    setupMiningPortfolioScenario();
    Object.assign(getMyMiningSeats(), { frames: [], miningCohorts: [] });
    Object.assign(getBot(), { historicalDbProgress: 58, syncProgress: 95.8 });
  },
};

export const PartiallyRecoveredMiningHistory: Story = {
  parameters: { hoverInfo: true },
  beforeEach: () => {
    setupMiningPortfolioScenario();
    const seats = getMyMiningSeats();
    seats.frames = seats.frames.filter(frame => frame.id < seats.latestFrameId);
    seats.global.framesCompleted = 5;
    seats.global.framesRemaining = 56;
    Object.assign(getBot(), { historicalDbProgress: 98, syncProgress: 99.8 });
  },
};

export const UpdatingWithPreviousTotals: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
  },
  render: () => ({
    components: { AppScreen, Mining, BotEditOverlay },
    setup() {
      Vue.onMounted(() => {
        getBot().historicalDbProgress = 58;
        getBot().syncProgress = 95.8;
        const seats = getMyMiningSeats();
        seats.global.framesCompleted = 5;
        seats.global.framesRemaining = 56;
        const summary = useFinancials().financialPositionAggregate.groupSummaries.mining.returnSummary;
        summary.investedCost = 200_000_000n;
        summary.returnAmount = 40_000_000n;
        summary.percent = 20;
      });
      return {};
    },
    template:
      '<AppScreen :interactive="true" scenarioLabel="Tooltip preview"><div class="h-full" @click.capture.stop.prevent @pointerdown.capture.stop.prevent @keydown.capture.stop.prevent><Mining /><BotEditOverlay /></div></AppScreen>',
  }),
};

export const HistoricalMiningDataNeedsAttention: Story = {
  parameters: { hoverInfo: true },
  beforeEach: () => {
    setupMiningPortfolioScenario();
    Object.assign(getBot(), { historicalDbProgress: 58, historicalDbError: 'Unable to fetch an old frame' });
  },
};

export const ExistingMinerWithCertificationGuide: Story = {
  name: 'Existing miner with certification guide',
  beforeEach: () => {
    setupMiningPortfolioScenario();
    setCertificationGuide(OperationalStepId.FirstMiningSeat);
  },
};

export const BotConnecting: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    getConfig().hasMiningSeats = false;
    Object.assign(getBot(), { isReady: false });
  },
};

export const BotSyncing: Story = {
  beforeEach: () => {
    setupMiningPortfolioScenario();
    getConfig().hasMiningSeats = false;
    Object.assign(getBot(), { isReady: false, isSyncing: true, syncProgress: 60 });
  },
};

export const AwaitingFirstBid: Story = {
  beforeEach: () => {
    const frameDetails = setupMiningPortfolioScenario();
    Object.assign(getConfig(), { hasMiningSeats: false, hasMiningBids: false });
    const seats = getMyMiningSeats();
    seats.frames = [];
    seats.miningCohorts = [];
    seats.allWinningBids = [];
    seats.pendingBids = { bidCount: 0, microgonsBidTotal: 0n, micronotsStakedTotal: 0n };
    Object.assign(seats.global, {
      seatsTotal: 0,
      framesCompleted: 0,
      framesRemaining: 0,
      framedCost: 0n,
      microgonsBidTotal: 0n,
      transactionFeesTotal: 0n,
      micronotsMinedTotal: 0n,
      microgonsMinedTotal: 0n,
      microgonsMintedTotal: 0n,
      microgonValueOfRewards: 0n,
    });
    seats.activeSeats = {
      seatCount: 0,
      microgonsBidTotal: 0n,
      micronotsStakedTotal: 0n,
      microgonsMinedTotal: 0n,
      micronotsMinedTotal: 0n,
      microgonsMintedTotal: 0n,
      microgonsToBeMined: 0n,
      microgonsToBeMinted: 0n,
      micronotsToBeMined: 0n,
      microgonValueRemaining: 0n,
    };
    const detail = frameDetails.get(seats.latestFrameId)!;
    for (const slot of detail.slots) {
      for (const seat of slot.seats) {
        if (seat.miner) seat.miner.isOurs = false;
        seat.bid = null;
      }
    }
    detail.winningBids = [];
    detail.myLastBidMicrogons = undefined;
    mocked(getWalletKeys, { partial: true }).mockReturnValue({
      ...getWalletKeys(),
      getMiningBotSubaccounts: fn(async () => ({})),
    });
    Object.assign(useWallets().miningBotWallet, {
      availableMicrogons: 500_000_000n,
      availableMicronots: 250_000_000n,
      reservedMicrogons: 0n,
      reservedMicronots: 0n,
    });
    Object.assign(getBot().state!, {
      winningBids: [],
      bidsInCurrentFrame: 0,
      lastBid: undefined,
      nextBid: undefined,
      botCapital: { microgons: 500_000_000n, micronots: 250_000_000n },
    });
    Object.assign(useMiningAssetBreakdown(), { auctionBidCount: 0, seatActiveCount: 0 });
    useFinancials().financialPositionAggregate.groupSummaries.mining.returnSummary = calculatePositionReturn([]);
  },
};

export const FirstMiningSeatGuide: Story = {
  beforeEach: () => {
    setupAppScenario({ selectedTab: TopTab.Mining });
    setCertificationGuide(OperationalStepId.FirstMiningSeat);
  },
};

export const TransactionsPending: Story = {
  beforeEach: () => {
    setupAppScenario({ selectedTab: TopTab.Mining });
    const pending = createScenarioTransactionInfo({ extrinsicType: ExtrinsicType.TreasuryBuyBonds, metadata: {} });
    getTransactionTracker().data.txInfos = Vue.reactive([pending]) as ReturnType<
      typeof getTransactionTracker
    >['data']['txInfos'];
  },
};
