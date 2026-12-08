import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { Chart } from 'chart.js';
import { BondLot, MICROGONS_PER_ARGON, NetworkConfig } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import BigNumber from 'bignumber.js';
import { fn, mocked, userEvent, within } from 'storybook/test';
import AppScreen from '../../components/AppScreen.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { setCertificationGuide } from '../../scenarios/setupCertificationScenario.ts';
import {
  onboardingMemberInvite,
  setupVaultingPortfolioScenario,
} from '../../scenarios/setupVaultingPortfolioScenario.ts';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import { TopTab, VaultingSetupStatus, type IConfig } from '../../../src-vue/interfaces/IConfig.ts';
import { BitcoinLockStatus } from '../../../src-vue/interfaces/IBitcoinLockRecord.ts';
import { Config } from '../../../src-vue/lib/Config.ts';
import { VaultCollectBuilder } from '../../../src-vue/lib/VaultCollectBuilder.ts';
import CollectOverlay from '../../../src-vue/overlays/CollectOverlay.vue';
import CollectAlert from '../../../src-vue/alerts/CollectAlert.vue';
import { getCollectAlertNotice } from '../../../src-vue/lib/Alerts.ts';
import VaultingArgonCapitalOverlay from '../../../src-vue/overlays/VaultingArgonCapitalOverlay.vue';
import { useFinancials } from '../../../src-vue/stores/financials.ts';
import { useWallets } from '../../../src-vue/stores/wallets.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { getMyVault, getVaults } from '../../../src-vue/stores/vaults.ts';
import { getArgonBonds } from '../../../src-vue/stores/argonBonds.ts';
import { getCurrency } from '../../../src-vue/stores/currency.ts';
import { getBitcoinLocks } from '../../../src-vue/stores/bitcoin.ts';
import { useVaultingAssetBreakdown } from '../../../src-vue/stores/vaultingAssetBreakdown.ts';
import { OperationalStepId, useCertificationController } from '../../../src-vue/stores/certificationController.ts';
import { getMiningFrames } from '../../../src-vue/stores/mainchain.ts';
import Vaulting from '../../../src-vue/screens/Vaulting.vue';

const vaultSetup = Config.getDefault('vaultSetup') as IConfig['vaultSetup'];
const assetPreviewIsFixed = Vue.ref(false);
let assetPreviewInteractionsEnabled = false;

const meta = {
  title: 'Vaulting/Overview',
  component: Vaulting,
  beforeEach: () => {
    assetPreviewIsFixed.value = false;
    assetPreviewInteractionsEnabled = true;
    const interactions = new AbortController();
    window.addEventListener(
      'click',
      event => {
        if (!(event.target instanceof Element)) return;
        if (
          !event.target.closest(
            '[data-revenue-capture], [aria-label="Maximizing Daily Revenue"], [data-stabilization-alert] button',
          )
        )
          return;
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      { capture: true, signal: interactions.signal },
    );
    return () => interactions.abort();
  },
  afterEach: () => {
    assetPreviewInteractionsEnabled = false;
    if (!document.querySelector('[data-testid="VaultingAssetsOverlay"], [data-testid="VaultingReturnsOverlay"]'))
      return;
    assetPreviewIsFixed.value = true;
    document.querySelectorAll('[role="dialog"]').forEach(dialog => dialog.setAttribute('inert', ''));
  },
  render: () => ({
    components: { AppScreen, Vaulting },
    setup() {
      function preventCommands(event: Event) {
        if (!(event.target instanceof Element)) return;
        if (event.target.closest('[data-chart-history]')) return;
        if (
          assetPreviewInteractionsEnabled &&
          event.target.closest(
            '[aria-label="View Bitcoin Liquids"], [aria-label="View Argon Bonds"], [aria-label$="below target"], [aria-label="View earnings by frame"], [aria-label="View vaulting returns history"]',
          )
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
      }
      return { preventCommands, assetPreviewIsFixed };
    },
    template:
      '<AppScreen :interactive="!assetPreviewIsFixed" :scenarioLabel="assetPreviewIsFixed ? \'Fixed dashboard preview\' : \'Synthetic dashboard preview\'"><div class="h-full" @click.capture="preventCommands"><Vaulting /></div></AppScreen>',
  }),
} satisfies Meta<typeof Vaulting>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Start: Story = {
  beforeEach: () => {
    setupAppScenario({ selectedTab: TopTab.Vaulting });
  },
  render: () => ({
    components: { AppScreen, Vaulting },
    setup() {
      return {
        config: getConfig(),
        VaultingSetupStatus,
      };
    },
    template: `
      <AppScreen :interactive="config.vaultingSetupStatus === VaultingSetupStatus.None">
        <Vaulting />
      </AppScreen>
    `,
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await userEvent.click(canvas.getByRole('button', { name: 'Set Up Your Stabilization Vault' }));
    getConfig().vaultingSetupStatus = VaultingSetupStatus.None;
    await Vue.nextTick();
  },
};

export const ServerRequired: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Vaulting,
      config: { vaultingSetupStatus: VaultingSetupStatus.Checklist },
    });
  },
};

export const ServerInstalling: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Vaulting,
      config: {
        vaultingSetupStatus: VaultingSetupStatus.Checklist,
        isServerAdded: true,
        serverAdd: { localComputer: {} },
      },
    });
  },
};

export const SettingsRequired: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Vaulting,
      config: {
        vaultingSetupStatus: VaultingSetupStatus.Checklist,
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
      selectedTab: TopTab.Vaulting,
      config: {
        vaultingSetupStatus: VaultingSetupStatus.Checklist,
        isServerAdded: true,
        isServerInstalled: true,
        serverAdd: { localComputer: {} },
        hasSavedVaultSetup: true,
        vaultSetup: {
          ...vaultSetup,
          securitizationMicrogons: 2_400_000_000n,
          committedMicronots: 50_000_000n,
        },
      },
    });
  },
};

export const ReadyToLaunch: Story = {
  beforeEach: () => {
    const { wallets } = setupAppScenario({
      selectedTab: TopTab.Vaulting,
      config: {
        vaultingSetupStatus: VaultingSetupStatus.Checklist,
        isServerAdded: true,
        isServerInstalled: true,
        serverAdd: { localComputer: {} },
        hasSavedVaultSetup: true,
        vaultSetup,
      },
    });

    wallets.defaultArgonWallet.availableMicrogons =
      vaultSetup.securitizationMicrogons + 2n * BigInt(MICROGONS_PER_ARGON);
    wallets.defaultArgonWallet.availableMicronots = vaultSetup.committedMicronots;
  },
};

export const Portfolio: Story = {
  name: 'Portfolio with securitization buffer shortfall',
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    Object.assign(getConfig(), { hasSavedVaultSetup: false });
  },
};

export const StabilizationAssetLevels: Story = {
  name: 'Stabilization assets with full, empty, partial and excess values',
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    assetPreviewIsFixed.value = true;
    const myVault = getMyVault();
    myVault.data.upstreamContribution = {
      ...myVault.data.upstreamContribution!,
      bondMicrogons: 5_000_000_000n,
      bitcoinMicrogons: 5_000_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 5_000_000_000n,
      contributedMicrogons: 10_000_000_000n,
    };
    myVault.data.argonotCommitment = { heldMicronots: 0n, committedMicronots: 0n, encumberedMicronots: 0n };
    const liquid = getBitcoinLocks().getAllLocks()[0];
    Object.assign(liquid, {
      fundedSatoshis: 20_400_000n,
      securitizedSatoshis: 20_400_000n,
      fissionedSatoshis: 20_400_000n,
      microgonsAtTargetPerBtc: 12_000_000_000n,
    });
    getBitcoinLocks().getAllLocks = fn(() => [liquid]);
    myVault.data.externalLocks = {};
    myVault.data.bitcoinLiquidSecuredValueMicrogons = 2_448_000_000n;
  },
};

export const StabilizationAssetShortfall: Story = {
  name: 'Stabilization asset earnings estimate',
  beforeEach: setupVaultingPortfolioScenario,
  play: async ({ canvasElement }) => {
    await userEvent.hover(within(canvasElement).getByRole('button', { name: 'Argonots below target' }));
    await within(canvasElement.ownerDocument.body).findByRole('tooltip');
    assetPreviewIsFixed.value = true;
  },
};

export const UnusedSecuritization: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const myVault = getMyVault();
    Object.assign(myVault.createdVault!, {
      securitization: 2_500_000_000n,
      securitizationTarget: 2_500_000_000n,
      securitizationLocked: 0n,
      flexibleSecuritizationLocked: 0n,
      securitizationPendingActivation: 0n,
      totalSatoshis: 0n,
      securitizedSatoshis: 0n,
    });
    mocked(getBitcoinLocks(), true).getAllLocks.mockReturnValue([]);
    myVault.data.externalLocks = {};
    myVault.data.bitcoinCollateralByLockId = {};
    myVault.data.bitcoinLiquidSecuredValueMicrogons = 0n;
  },
};

export const SecuritizationInUse: Story = {
  name: 'Securitization with guarantees, awaiting coverage and free capacity',
  beforeEach: async () => {
    await setupBitcoinHoverScenario();
    const myVault = getMyVault();
    const currency = getCurrency();
    currency.priceIndex.btcUsdPrice = BigNumber(12_500);
    currency.priceIndex.argonUsdPrice = BigNumber(1);
    currency.microgonsPer.BTC = 12_500_000_000n;
    const liquid = getBitcoinLocks().getAllLocks()[0];
    Object.assign(liquid, {
      fundedSatoshis: 3_500_000n,
      securitizedSatoshis: 3_500_000n,
      fissionedSatoshis: 3_500_000n,
      microgonsAtTargetPerBtc: 12_500_000_000n,
      securitizationCoverageMicrogons: 437_500_000n,
    });
    const pending = myVault.data.externalLocks[2_101];
    pending.satoshis = 10_900_000n;
    pending.lockDetails.fundedSatoshis = pending.satoshis;
    myVault.data.bitcoinCollateralByLockId = { [liquid.lockId!]: 437_500_000n };
    myVault.data.bitcoinLiquidSecuredValueMicrogons = 437_500_000n;
    Object.assign(myVault.createdVault!, {
      securitization: 2_500_000_000n,
      securitizationTarget: 2_500_000_000n,
      securitizationLocked: 437_500_000n,
      flexibleSecuritizationLocked: 437_500_000n,
      totalSatoshis: 14_400_000n,
      securitizedSatoshis: 3_500_000n,
    });
  },
};

export const BitcoinLocksFillRemainingSpace: Story = {
  name: 'Bitcoin locks exceed vault capacity',
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const myVault = getMyVault();
    const locks = getBitcoinLocks().getAllLocks();
    const liquid = locks[0];
    liquid.fundedSatoshis = 5_000_000n;
    liquid.securitizedSatoshis = liquid.fundedSatoshis;
    liquid.microgonsAtTargetPerBtc = 12_000_000_000n;
    liquid.securitizationCoverageMicrogons = 600_000_000n;
    myVault.data.bitcoinLiquidSecuredValueMicrogons = 600_000_000n;
    liquid.fissionedSatoshis = liquid.fundedSatoshis;
    const lock = locks[1];
    lock.status = BitcoinLockStatus.LockFunded;
    lock.securitizationCoverageMicrogons = 0n;
    myVault.data.bitcoinCollateralByLockId = {
      [liquid.lockId!]: liquid.securitizationCoverageMicrogons,
      [lock.lockId!]: 0n,
    };
    lock.fissionedSatoshis = 0n;
    lock.fundedSatoshis = 50_000_000n;
    lock.securitizedSatoshis = lock.fundedSatoshis;
    lock.microgonsAtTargetPerBtc = liquid.microgonsAtTargetPerBtc;
    getBitcoinLocks().getAllLocks = fn(() => [liquid, lock]);
    myVault.data.externalLocks = {};
    myVault.createdVault!.securitizationLocked = 600_000_000n;
    myVault.createdVault!.securitizationPendingActivation = 0n;
    myVault.createdVault!.totalSatoshis = liquid.fundedSatoshis + lock.fundedSatoshis;
    myVault.createdVault!.securitizedSatoshis = liquid.fundedSatoshis;

    // Isolate Bitcoin overflow with sufficient ARGNOT backing and a matching frame snapshot.
    myVault.data.argonotCommitment = {
      heldMicronots: 2_400_000_000n,
      committedMicronots: 2_400_000_000n,
      encumberedMicronots: 0n,
    };
    const capital = getVaults().currentState.rewards!.capital;
    getVaults().currentState.rewards!.capital = {
      ...capital,
      vaultSecuritizationPositions: {
        ...capital.vaultSecuritizationPositions,
        [myVault.vaultId!]: {
          ...capital.vaultSecuritizationPositions[myVault.vaultId!],
          activatedSecuritization: myVault.createdVault!.activatedSecuritization(),
          bitcoinLockedMicrogons: getCurrency().priceIndex.getSatoshiPriceInMarketMicrogons(
            myVault.createdVault!.totalSatoshis,
          ),
          argonotSecuritizationInMicrogons: 4_800_000_000n,
        },
      },
    };
  },
};

export const BitcoinSecuritizationHover: Story = {
  name: 'Bitcoin securitization details',
  beforeEach: setupBitcoinHoverScenario,
  play: async ({ canvasElement }) => {
    const overlay = await openAssetMap(canvasElement, 'Bitcoin Liquids');
    await userEvent.hover(overlay.querySelector('[data-treemap-key="synthetic-vault-lock-1"]')!);
    await within(canvasElement.ownerDocument.body).findByRole('tooltip');
  },
};

export const BitcoinPendingSecuritizationHover: Story = {
  name: 'Bitcoin awaiting securitization details',
  beforeEach: setupBitcoinHoverScenario,
  play: async ({ canvasElement }) => {
    const overlay = await openAssetMap(canvasElement, 'Bitcoin Liquids');
    await userEvent.hover(overlay.querySelector('[data-treemap-key="chain:2101"]')!);
    await within(canvasElement.ownerDocument.body).findByRole('tooltip');
  },
};

export const ChartHistory: Story = {
  beforeEach: setupVaultingPortfolioScenario,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'View vaulting returns history' }));
    const canvas = await within(canvasElement.ownerDocument.body).findByLabelText('Earnings history');
    const bounds = canvas.getBoundingClientRect();
    const point = Chart.getChart(canvas as HTMLCanvasElement)!
      .getDatasetMeta(1)
      .data.at(-2)!;
    await userEvent.pointer({
      target: canvas,
      coords: { clientX: bounds.left + point.x, clientY: bounds.top + point.y },
    });
  },
};

export const ReturnsHistory: Story = {
  beforeEach: setupVaultingPortfolioScenario,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'View vaulting returns history' }));
    await within(canvasElement.ownerDocument.body).findByTestId('VaultingReturnsOverlay');
  },
};

export const HistoryWhileSubscriptionPending: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const pendingLoad = new Promise<void>(() => {
      // Keep external initialization pending while saved history is ready.
    });
    getMyVault().load = fn(() => pendingLoad);
    getArgonBonds().subscribeGlobal = fn(() => pendingLoad);
  },
  play: ChartHistory.play,
};

export const LocalChainHistory: Story = {
  beforeEach: () => {
    const network = NetworkConfig.networkName!;
    NetworkConfig.setNetwork('dev-docker');
    setupVaultingPortfolioScenario();

    const frames = getMiningFrames();
    const firstTick = frames.getTickStart(frames.currentFrameId);
    const ticksPerFrame = NetworkConfig.rewardTicksPerFrame;
    frames.getTickStart = fn(frameId => firstTick - (frames.currentFrameId - frameId) * ticksPerFrame);
    frames.getTickEnd = fn(frameId => frames.getTickStart(frameId) + ticksPerFrame - 1);
    const openedTick = frames.getTickStart(frames.currentFrameId - 14);
    getMyVault().createdVault!.openedTick = openedTick;
    getMyVault().data.stats!.openedTick = openedTick;
    return () => NetworkConfig.setNetwork(network);
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'View vaulting returns history' }));
    const canvas = await within(canvasElement.ownerDocument.body).findByLabelText('Earnings history');
    const marker = await within(canvasElement.ownerDocument.body).findByLabelText('Latest earnings');
    const endpoint = marker.getBoundingClientRect();
    await userEvent.pointer({
      target: canvas,
      coords: { clientX: endpoint.left + endpoint.width / 2, clientY: endpoint.top + endpoint.height / 2 },
    });
  },
};

export const SmallEarnings: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    useFinancials().financialPositionAggregate.groupSummaries.vaulting.returnSummary.paidIncome = 4_321n;
  },
};

export const SmallUncollectedRevenue: Story = {
  beforeEach: () => {
    setupAppScenario({ selectedTab: TopTab.Vaulting });
    const myVault = getMyVault();
    myVault.data.pendingCollectRevenue = 4_321n;
    myVault.data.expiringCollectAmount = 1_234n;
    myVault.data.nextCollectDueDate = Date.now() + 86_400_000;
    Object.assign(myVault, { collectBuilder: new VaultCollectBuilder(myVault) });
  },
  render: () => ({
    components: { CollectAlert, CollectOverlay },
    setup: () => ({
      notice: getCollectAlertNotice({ vault: getMyVault().collectBuilder.getNotice(), isCollecting: false }),
    }),
    template: `
      <div class="fixed top-2 right-3 z-[10000] rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-sm">Fixed state preview</div>
      <CollectAlert v-if="notice" :notice="notice" variant="bar" inert />
      <CollectOverlay inert />
    `,
  }),
};

export const ArgonotRewardShortfall: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getVaults().currentState.argonotSecuritizationRewardRatio = 2;
    getCurrency().microgonsPer.BTC = 6_000_000_000n;
    getCurrency().priceIndex.btcUsdPrice = BigNumber(6_000);
    getMyVault().data.argonotCommitment = {
      ...getMyVault().data.argonotCommitment,
      heldMicronots: 600_000_000n,
    };
  },
  play: async ({ canvasElement }) => {
    await userEvent.hover(within(canvasElement).getByRole('button', { name: 'Argonots below target' }));
  },
};

export const BitcoinCaptureDefinition: Story = {
  beforeEach: ArgonotRewardShortfall.beforeEach,
  play: async ({ canvasElement }) => {
    await userEvent.hover(within(canvasElement).getByRole('button', { name: 'Bitcoin Liquids below target' }));
  },
};

export const BondCaptureDefinition: Story = {
  beforeEach: ArgonotRewardShortfall.beforeEach,
  play: async ({ canvasElement }) => {
    await userEvent.hover(within(canvasElement).getByRole('button', { name: 'Argon Bonds below target' }));
  },
};

export const ArgonotCaptureDefinition: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getVaults().currentState.argonotSecuritizationRewardRatio = 2;
    getCurrency().microgonsPer.BTC = 6_000_000_000n;
    getCurrency().priceIndex.btcUsdPrice = BigNumber(6_000);
    getVaults().currentState.rewards!.averageMicrogonsPerArgonot = 7_000_000n;
  },
  play: async ({ canvasElement }) => {
    await userEvent.hover(within(canvasElement).getByRole('button', { name: 'Argonots below target' }));
  },
};

export const UpstreamParticipationDefinition: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const vaultId = getMyVault().vaultId!;
    const capital = getVaults().currentState.rewards!.capital;
    getVaults().currentState.rewards!.capital = {
      ...capital,
      vaultSecuritizationPositions: {
        ...capital.vaultSecuritizationPositions,
        [vaultId]: { ...capital.vaultSecuritizationPositions[vaultId], upstreamParticipation: BigNumber(0.975) },
      },
    };
  },
  play: async ({ canvasElement }) => {
    await userEvent.hover(within(canvasElement).getByRole('button', { name: 'Upstream below target' }));
  },
};

export const LargeArgonotRequirement: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getVaults().currentState.argonotSecuritizationRewardRatio = 2;
    getCurrency().microgonsPer.BTC = 6_000_000_000n;
    getCurrency().priceIndex.btcUsdPrice = BigNumber(6_000);
    getVaults().currentState.rewards!.averageMicrogonsPerArgonot = 700n;
  },
  play: ArgonotCaptureDefinition.play,
};

export const ArgonotFundedAwaitingFrame: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getCurrency().microgonsPer.BTC = 6_000_000_000n;
    getCurrency().priceIndex.btcUsdPrice = BigNumber(6_000);
    getMyVault().data.argonotCommitment = { ...getMyVault().data.argonotCommitment, heldMicronots: 2_400_000_000n };
  },
};

export const SmallNetworkSecuritizationShare: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const capital = getVaults().currentState.rewards!.capital;
    getVaults().currentState.rewards!.capital = { ...capital, targetSecuritization: 1_000_000_123_456_789n };
  },
};

export const FullBitcoinSpaceUndersecuritized: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const vault = getMyVault().createdVault!;
    vault.securitizationPendingActivation = 0n;
  },
};

export const BitcoinSecuritizationWarning: Story = {
  beforeEach: FullBitcoinSpaceUndersecuritized.beforeEach,
};

export const WithinBitcoinSecuritizationTolerance: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getMyVault().createdVault!.securitizationPendingActivation = 0n;
    getCurrency().microgonsPer.BTC = 10_686_075_949n;
    getCurrency().priceIndex.btcUsdPrice = BigNumber(10_177.21519).times(1.05);
    getCurrency().priceIndex.argonUsdPrice = BigNumber(1.05);
    const capital = getVaults().currentState.rewards!.capital;
    const vaultId = getMyVault().vaultId!;
    const position = capital.vaultSecuritizationPositions[vaultId];
    getVaults().currentState.rewards!.capital = {
      ...capital,
      vaultSecuritizationPositions: {
        ...capital.vaultSecuritizationPositions,
        [vaultId]: { ...position, bitcoinLockedMicrogons: (position.securitization * 1005n) / 1000n },
      },
    };
  },
};

export const BitcoinFundedAwaitingFrame: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getMyVault().createdVault!.securitizationPendingActivation = 0n;
    getMyVault().createdVault!.securitization = 3_000_000_000n;
  },
};

export const SmallArgonotShortfall: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getMyVault().data.argonotCommitment = {
      ...getMyVault().data.argonotCommitment,
      heldMicronots: 2_399_990_000n,
    };
  },
};

export const ArgonotBackingWithPartialUtilization: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const vaultId = getMyVault().vaultId!;
    getMyVault().data.argonotCommitment = { ...getMyVault().data.argonotCommitment, heldMicronots: 2_400_000_000n };
    const capital = getVaults().currentState.rewards!.capital;
    getVaults().currentState.rewards!.capital = {
      ...capital,
      vaultSecuritizationPositions: {
        ...capital.vaultSecuritizationPositions,
        [vaultId]: {
          ...capital.vaultSecuritizationPositions[vaultId],
          argonotSecuritizationInMicrogons: 4_800_000_000n,
        },
      },
    };
  },
};

export const RevenueCaptureWithoutBitcoin: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const myVault = getMyVault();
    myVault.createdVault!.totalSatoshis = 0n;
    myVault.data.externalLocks = {};
    getBitcoinLocks().getAllLocks = () => [];
    myVault.data.argonotCommitment = {
      heldMicronots: 2_400_000_000n,
      committedMicronots: 2_400_000_000n,
      encumberedMicronots: 0n,
    };
    const capital = getVaults().currentState.rewards!.capital;
    getVaults().currentState.rewards!.capital = {
      ...capital,
      vaultSecuritizationPositions: {
        ...capital.vaultSecuritizationPositions,
        [myVault.vaultId!]: {
          ...capital.vaultSecuritizationPositions[myVault.vaultId!],
          activatedSecuritization: 0n,
          bitcoinLockedMicrogons: 0n,
          argonotSecuritizationInMicrogons: 4_800_000_000n,
        },
      },
    };
    const breakdown = useVaultingAssetBreakdown();
    mocked(useVaultingAssetBreakdown).mockReturnValue({
      ...breakdown,
      securityMicrogonsActivated: 0n,
    });
  },
};

export const RevenueCaptureUnavailable: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getVaults().currentState.rewards!.capital = {
      ...getVaults().currentState.rewards!.capital,
      vaultSecuritizationPositions: {},
    };
  },
  play: ArgonotCaptureDefinition.play,
};

export const ArgonotPendingWithdrawal: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getMyVault().data.argonotCommitment = { ...getMyVault().data.argonotCommitment, heldMicronots: 2_400_000_000n };
    getMyVault().createdVault!.securitizationReleaseSchedule.set(860_720, {
      lockedCommitments: 0n,
      relockableCommitments: 0n,
      argonWithdrawals: 0n,
      argonotWithdrawals: 400_000_000n,
    });
  },
};

export const ArgonotGuidanceUnavailable: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getVaults().currentState.argonotSecuritizationRewardRatio = 2;
    getVaults().currentState.rewards!.averageMicrogonsPerArgonot = undefined;
  },
};

export const ArgonotInstructionUnavailable: Story = {
  beforeEach: RevenueCaptureUnavailable.beforeEach,
  play: StabilizationAssetShortfall.play,
};

export const ExistingVaultWithCertificationGuide: Story = {
  name: 'Existing vault with certification guide',
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    setCertificationGuide(OperationalStepId.ActivateVault);
  },
};

export const ExternalBondDetails: Story = {
  beforeEach: setupVaultingPortfolioScenario,
  play: async ({ canvasElement }) => {
    useCertificationController().setOperationalInvites([onboardingMemberInvite]);
    const overlay = await openAssetMap(canvasElement, 'Argon Bonds');
    await userEvent.click(overlay.querySelector('[data-treemap-key="lot:72"]')!);
  },
};

export const UnderSecuritized: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const myVault = getMyVault();
    const [liquid, lock] = getBitcoinLocks().getAllLocks();
    liquid.fundedSatoshis = 19_800_000n;
    liquid.securitizedSatoshis = liquid.fundedSatoshis;
    liquid.microgonsAtTargetPerBtc = 12_000_000_000n;
    liquid.fissionedSatoshis = liquid.fundedSatoshis;
    liquid.securitizationCoverageMicrogons = 2_376_000_000n;
    myVault.data.bitcoinLiquidSecuredValueMicrogons = 2_376_000_000n;
    lock.fundedSatoshis = 1_000_000n;
    lock.status = BitcoinLockStatus.LockFunded;
    lock.securitizedSatoshis = lock.fundedSatoshis;
    lock.microgonsAtTargetPerBtc = liquid.microgonsAtTargetPerBtc;
    lock.fissionedSatoshis = 0n;
    lock.securitizationCoverageMicrogons = 0n;
    myVault.data.bitcoinCollateralByLockId = {
      [liquid.lockId!]: liquid.securitizationCoverageMicrogons,
      [lock.lockId!]: 0n,
    };
    getBitcoinLocks().getAllLocks = fn(() => [liquid, lock]);
    myVault.data.externalLocks = {};
    myVault.createdVault!.securitizationLocked = liquid.securitizationCoverageMicrogons;
    myVault.createdVault!.securitizationPendingActivation = 0n;
    myVault.createdVault!.totalSatoshis = liquid.fundedSatoshis + lock.fundedSatoshis;
    myVault.createdVault!.securitizedSatoshis = liquid.fundedSatoshis;

    myVault.data.argonotCommitment = {
      heldMicronots: 2_400_000_000n,
      committedMicronots: 2_400_000_000n,
      encumberedMicronots: 0n,
    };
    const capital = getVaults().currentState.rewards!.capital;
    getVaults().currentState.rewards!.capital = {
      ...capital,
      vaultSecuritizationPositions: {
        ...capital.vaultSecuritizationPositions,
        [myVault.vaultId!]: {
          ...capital.vaultSecuritizationPositions[myVault.vaultId!],
          activatedSecuritization: myVault.createdVault!.activatedSecuritization(),
          bitcoinLockedMicrogons: getCurrency().priceIndex.getSatoshiPriceInMarketMicrogons(
            myVault.createdVault!.totalSatoshis,
          ),
          argonotSecuritizationInMicrogons: 4_800_000_000n,
        },
      },
    };
  },
  play: async ({ canvasElement }) => {
    const overlay = await openAssetMap(canvasElement, 'Bitcoin Liquids');
    await userEvent.hover(within(overlay).getByLabelText('Bitcoin exceeds vault capacity'));
    await within(document.body).findAllByRole('tooltip', { hidden: true });
  },
};

export const SecuritizationShortfall: Story = {
  beforeEach: setupVaultingPortfolioScenario,
  render: () => ({
    components: { AppScreen, Vaulting, VaultingArgonCapitalOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openVaultingArgonCapitalOverlay'));
    },
    template:
      '<AppScreen scenarioLabel="Fixed vault capital preview"><Vaulting /><VaultingArgonCapitalOverlay inert /></AppScreen>',
  }),
};

export const VaultActivationGuide: Story = {
  beforeEach: () => {
    setupAppScenario({ selectedTab: TopTab.Vaulting });
    setCertificationGuide(OperationalStepId.ActivateVault);
  },
};

export const IncompleteEarnings: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const summary = useFinancials().financialPositionAggregate.groupSummaries.vaulting.returnSummary;
    summary.paidIncome = undefined;
    summary.percent = undefined;
  },
};

export const LoadingEarnings: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const group = useFinancials().financialPositionAggregate.groupSummaries.vaulting;
    group.state = 'loading';
    group.returnSummary.paidIncome = 0n;
    group.returnSummary.percent = undefined;
  },
};

export const IncompleteEarningsChart: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const myVault = getMyVault();
    myVault.createdVault!.openedTick -= 30 * NetworkConfig.rewardTicksPerFrame;
    myVault.data.stats!.openedTick = myVault.createdVault!.openedTick;

    const earnings = getArgonBonds().data.dailyEarnings[1];
    earnings.earningsDestination = 'Vault';
    earnings.earningsMicrogons = undefined;
  },
};

export const ZeroEarningsChart: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    for (const frame of getMyVault().data.stats!.changesByFrame) {
      frame.bitcoinFeeRevenue = 0n;
      frame.treasuryPool.vaultEarnings = 0n;
    }
  },
};

export const NoCompletedEarnings: Story = {
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    getMyVault().data.stats!.changesByFrame = [];
  },
};

export const FlexibleBondsInUse: Story = {
  beforeEach: () => setupFlexibleBonds(1_000),
};

export const FlexibleBondsPartiallyDisplaced: Story = {
  beforeEach: async () => {
    await setupFlexibleBonds(1_900);
    const breakdown = useVaultingAssetBreakdown();
    mocked(useVaultingAssetBreakdown).mockReturnValue({
      ...breakdown,
      treasuryBondCapacityMicrogons: 2_400_750_000n,
    });
  },
};

export const FlexibleBondsFullyDisplaced: Story = {
  beforeEach: () => setupFlexibleBonds(2_400),
};

export const CompactFlexibleBond: Story = {
  beforeEach: () => setupFlexibleBonds(2_100),
};

export const NarrowFlexibleBond: Story = {
  beforeEach: () => setupFlexibleBonds(2_000),
};

export const TinyFlexibleBond: Story = {
  beforeEach: () => setupFlexibleBonds(2_300),
};

export const FlexibleBondBreakdown: Story = {
  ...FlexibleBondsPartiallyDisplaced,
  play: async ({ canvasElement }) => {
    const overlay = await openAssetMap(canvasElement, 'Argon Bonds');
    await userEvent.hover(await within(overlay).findByLabelText('Flexible bonds'));
    await within(canvasElement.ownerDocument.body).findByRole('tooltip');
  },
};

export const RegularBondBreakdown: Story = {
  ...FlexibleBondsPartiallyDisplaced,
  play: async ({ canvasElement }) => {
    const overlay = await openAssetMap(canvasElement, 'Argon Bonds');
    await userEvent.hover(overlay.querySelector('[data-treemap-key="lot:72"]')!);
    await within(canvasElement.ownerDocument.body).findByRole('tooltip');
  },
};

export const PendingBondBreakdown: Story = {
  beforeEach: setupVaultingPortfolioScenario,
  play: async ({ canvasElement }) => {
    const overlay = await openAssetMap(canvasElement, 'Argon Bonds');
    await userEvent.hover(overlay.querySelector('[data-treemap-key="lot:73"]')!);
    await within(canvasElement.ownerDocument.body).findByRole('tooltip');
  },
};

async function openAssetMap(canvasElement: HTMLElement, asset: 'Bitcoin Liquids' | 'Argon Bonds') {
  await userEvent.click(within(canvasElement).getByRole('button', { name: `View ${asset}` }));
  return within(canvasElement.ownerDocument.body).findByTestId('VaultingAssetsOverlay');
}

async function setupFlexibleBonds(regularBonds: number) {
  setupVaultingPortfolioScenario();
  const bonds = getArgonBonds();
  const state = bonds.data.vaultsById[getMyVault().vaultId!];
  const [operator, external] = state.bondLots;
  const flexible = new BondLot(operator.id, { ...operator, bonds: 700, isFlexible: true }, operator.ownAddress);
  const regular = new BondLot(external.id, { ...external, bonds: regularBonds });
  const flexibleInUse = Math.min(700, 2_400 - regularBonds);
  state.bondLots = [flexible, regular];
  state.flexibleBonds = 700;
  state.regularBonds = regularBonds;
  state.displacedFlexibleBonds = 700 - flexibleInUse;
  state.currentFrame.vaultBonds = regularBonds + flexibleInUse;
  state.currentFrame.flexibleBondsEligible = flexibleInUse;
  state.currentFrame.bondLots = [
    {
      lot: flexible,
      eligibleMicrogons: BondLot.bondsToMicrogons(flexibleInUse),
    },
    {
      lot: regular,
      eligibleMicrogons: BondLot.bondsToMicrogons(regularBonds),
    },
  ];
  const breakdown = useVaultingAssetBreakdown();
  mocked(useVaultingAssetBreakdown).mockReturnValue({
    ...breakdown,
    treasuryBondCapacityUsedMicrogons: BondLot.bondsToMicrogons(state.currentFrame.vaultBonds),
    treasuryBondCapacityUsedPct: (state.currentFrame.vaultBonds / 2_400) * 100,
  });

  await Vue.nextTick();
  const controller = useCertificationController();
  controller.operatorName = 'Atlas Operator';
  controller.setOperationalInvites([onboardingMemberInvite]);
}

export const ChecklistNeedsArgonots: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Vaulting,
      config: {
        vaultingSetupStatus: VaultingSetupStatus.Checklist,
        hasSavedVaultSetup: true,
        isServerAdded: true,
        vaultSetup: {
          ...vaultSetup,
          securitizationMicrogons: 2_400_000_000n,
          committedMicronots: 50_000_000n,
        },
      },
    });
    useWallets().defaultArgonWallet.availableMicrogons = 2_402_000_000n;
  },
};

export const ChecklistFunded: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Vaulting,
      config: {
        vaultingSetupStatus: VaultingSetupStatus.Checklist,
        hasSavedVaultSetup: true,
        isServerAdded: true,
        vaultSetup: {
          ...vaultSetup,
          securitizationMicrogons: 2_400_000_000n,
          committedMicronots: 50_000_000n,
        },
      },
    });
    useWallets().defaultArgonWallet.availableMicrogons = 2_402_000_000n;
    useWallets().defaultArgonWallet.availableMicronots = 50_000_000n;
  },
};

async function setupBitcoinHoverScenario() {
  setupVaultingPortfolioScenario();
  const bitcoinLocks = getBitcoinLocks();
  const currency = getCurrency();
  const myVault = getMyVault();
  const vault = myVault.createdVault!;

  const securedLock = bitcoinLocks.getAllLocks()[0];
  securedLock.isFlexible = true;
  securedLock.fundedSatoshis = 5_000_000n;
  securedLock.securitizedSatoshis = securedLock.fundedSatoshis;
  securedLock.fissionedSatoshis = securedLock.fundedSatoshis;
  securedLock.microgonsAtTargetPerBtc = currency.priceIndex.getSatoshiPriceInTargetMicrogons(100_000_000n);
  myVault.data.bitcoinLiquidSecuredValueMicrogons =
    (securedLock.fissionedSatoshis * securedLock.microgonsAtTargetPerBtc) / 100_000_000n;
  securedLock.securitizationCoverageMicrogons = currency.priceIndex.getSatoshiPriceInMarketMicrogons(
    securedLock.fundedSatoshis,
  );
  myVault.data.bitcoinCollateralByLockId = {
    [securedLock.lockId!]: securedLock.securitizationCoverageMicrogons,
  };
  mocked(bitcoinLocks, true).getAllLocks.mockReturnValue([securedLock]);

  const pendingLock = myVault.data.externalLocks[2_101];
  pendingLock.satoshis = 3_000_000n;
  pendingLock.securitizationCoverageMicrogons = 0n;
  pendingLock.lockDetails.fundedSatoshis = pendingLock.satoshis;
  pendingLock.lockDetails.securitizedSatoshis = 0n;
  pendingLock.lockDetails.securitizationCoverageMicrogons = 0n;
  pendingLock.lockDetails.fissionedSatoshis = 0n;
  myVault.data.externalLocks = { [pendingLock.lockId]: pendingLock };

  vault.totalSatoshis = securedLock.fundedSatoshis + pendingLock.satoshis;
  vault.securitizedSatoshis = securedLock.securitizedSatoshis;
  vault.securitizationLocked = securedLock.securitizationCoverageMicrogons;
  vault.flexibleSecuritizationLocked = vault.securitizationLocked;
  vault.securitizationPendingActivation = 0n;
  const rewards = getVaults().rewards!;
  rewards.capital = {
    ...rewards.capital,
    vaultSecuritizationPositions: {
      ...rewards.capital.vaultSecuritizationPositions,
      [vault.vaultId]: {
        ...rewards.capital.vaultSecuritizationPositions[vault.vaultId],
        bitcoinLockedMicrogons: currency.priceIndex.getSatoshiPriceInMarketMicrogons(vault.totalSatoshis),
        activatedSecuritization: vault.activatedSecuritization(),
      },
    },
  };

  await Vue.nextTick();
  const controller = useCertificationController();
  controller.operatorName = 'Atlas Operator';
  controller.setOperationalInvites([onboardingMemberInvite]);
}
