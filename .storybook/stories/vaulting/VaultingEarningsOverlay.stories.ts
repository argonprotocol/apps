import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { fn } from 'storybook/test';
import VaultingEarningsOverlay from '../../../src-vue/overlays/VaultingEarningsOverlay.vue';
import Vaulting from '../../../src-vue/screens/Vaulting.vue';
import AppScreen from '../../components/AppScreen.vue';
import { setupVaultingPortfolioScenario } from '../../scenarios/setupVaultingPortfolioScenario.ts';
import { getMyVault, getVaults } from '../../../src-vue/stores/vaults.ts';
import { getMiningFrames } from '../../../src-vue/stores/mainchain.ts';
import { getArgonBonds } from '../../../src-vue/stores/argonBonds.ts';
import { useFinancials } from '../../../src-vue/stores/financials.ts';
import { useWallets } from '../../../src-vue/stores/wallets.ts';
import { VaultFinancials } from '../../../src-vue/lib/financials/MyVault.ts';
import { reduceFinancialPositions } from '../../../src-vue/lib/financials/index.ts';
import type { IArgonAccountBalance } from '../../../src-vue/lib/WalletsForArgon.ts';

const meta = {
  title: 'Vaulting/Earnings',
  component: VaultingEarningsOverlay,
  beforeEach: () => {
    setupVaultingPortfolioScenario();
    const myVault = getMyVault();
    const vaults = getVaults();
    const miningFrames = getMiningFrames();
    const bonds = getArgonBonds();
    const vault = myVault.createdVault!;
    Object.assign(myVault, { vaults });
    const completedFrame = miningFrames.currentFrameId - 1;
    const firstFrame = completedFrame - 13;
    vault.openedTick = miningFrames.getTickStart(firstFrame);
    vaults.miningFrames = miningFrames;
    miningFrames.framesById = Object.fromEntries(
      Array.from({ length: 15 }, (_, index) => {
        const frameId = firstFrame + index;
        return [
          frameId,
          {
            frameId,
            dateStart: miningFrames.getFrameDate(frameId),
            frameStartTick: miningFrames.getTickStart(frameId),
            firstBlockNumber: frameId * 10,
            firstBlockHash: null,
            firstBlockTick: miningFrames.getTickStart(frameId),
            firstBlockSpecVersion: null,
          },
        ];
      }),
    );
    miningFrames.getForTick = fn(
      tick =>
        firstFrame +
        Math.floor((tick - vault.openedTick) / (miningFrames.getTickStart(firstFrame + 1) - vault.openedTick)),
    );
    const stats = vaults.stats!;
    const vaultStats = stats.vaultsById[vault.vaultId];
    vaultStats.openedTick = vault.openedTick;
    vaultStats.changesByFrame = vaultStats.changesByFrame.map((frame, index) => ({
      ...frame,
      treasuryPool: { ...frame.treasuryPool, vaultEarnings: BigInt(index + 4) * 1_000_000n },
    }));
    myVault.data.stats = vaultStats;
    Object.assign(bonds.data, { bondLots: [], bondHistory: [], dailyEarnings: [], isLoaded: true });
    Object.defineProperty(bonds, 'lastFinalizedCompletedFrameId', { value: completedFrame, configurable: true });
    const pendingRevenueFrames = [{ frameId: completedFrame, uncollectedEarnings: 17_000_000n }];
    Object.defineProperty(myVault, 'pendingRevenueFrames', { value: pendingRevenueFrames, configurable: true });
    const date = miningFrames.getFrameDate(completedFrame);
    const history: Awaited<ReturnType<typeof myVault.loadPublishedFinancialHistory>> = {
      capital: [
        {
          id: 1,
          walletAddress: vault.operatorAccountId,
          vaultId: vault.vaultId,
          eventType: 'created',
          securitization: vault.securitization,
          blockNumber: firstFrame * 10,
          blockHash: '0x01',
          blockTime: miningFrames.getFrameDate(firstFrame),
          createdAt: date,
        },
      ],
      revenue: [
        {
          id: 1,
          source: 'vaultCollect',
          amount: 138_000_000n,
          blockNumber: completedFrame * 10 + 5,
          blockHash: '0x02',
          blockTime: date,
          createdAt: date,
          updatedAt: date,
        },
        {
          id: 2,
          source: 'vaultBurn',
          frameId: firstFrame + 1,
          amount: 6_000_000n,
          blockNumber: (completedFrame - 1) * 10,
          blockHash: '0x03',
          blockTime: date,
          createdAt: date,
          updatedAt: date,
        },
      ],
      revenueCoverage: { fromBlock: 0, throughBlock: miningFrames.currentFrameId * 10 },
    };
    myVault.loadPublishedFinancialHistory = fn(async () => history);
    const account: IArgonAccountBalance = {
      address: vault.operatorAccountId,
      wallet: useWallets().argonWallets.defaultArgonWallet,
      availableMicrogons: 0n,
      reservedMicrogons: vault.securitization + 17_000_000n,
      availableMicronots: 0n,
      reservedMicronots: 0n,
      microgonHolds: [
        { id: { type: 'Vaults', value: { type: 'EnterVault' } }, amount: vault.securitization },
        { id: { type: 'Vaults', value: { type: 'PendingCollect' } }, amount: 17_000_000n },
      ],
      micronotHolds: [],
    };
    const positions = new VaultFinancials(myVault, bonds).createFinancialPositions({
      liveVault: vault,
      account,
      capitalHistory: history.capital,
      revenueHistory: history.revenue,
      revenueCoverage: history.revenueCoverage,
    });
    Object.assign(useFinancials(), {
      financialPositionAggregate: reduceFinancialPositions([
        {
          group: 'vaulting',
          state: 'ready',
          observation: { observedAt: date, blockNumber: miningFrames.currentFrameId * 10 },
          positions,
        },
      ]),
    });
  },
  afterEach: () => {
    document.querySelectorAll('[role="dialog"]').forEach(dialog => dialog.setAttribute('inert', ''));
  },
  render: args => ({
    components: { VaultingEarningsOverlay, Vaulting, AppScreen },
    setup: () => ({ isOpen: Vue.ref(args.isOpen) }),
    template:
      '<AppScreen scenarioLabel="Fixed earnings preview · Example values"><Vaulting /></AppScreen><VaultingEarningsOverlay :isOpen="isOpen" @close="isOpen = false" />',
  }),
  args: { isOpen: true },
} satisfies Meta<typeof VaultingEarningsOverlay>;
export default meta;
type Story = StoryObj<typeof meta>;

export const FrameHistory: Story = {};

export const Loading: Story = {
  beforeEach: () => {
    Object.assign(useFinancials(), {
      financialPositionAggregate: reduceFinancialPositions([{ group: 'vaulting', state: 'loading', positions: [] }]),
    });
  },
  render: () => ({
    components: { VaultingEarningsOverlay },
    template:
      '<div class="fixed top-2 right-3 z-50 rounded-full border bg-white px-3 py-1 text-xs text-slate-600">Loading earnings history · Fixed preview</div><VaultingEarningsOverlay :isOpen="true" inert />',
  }),
};
