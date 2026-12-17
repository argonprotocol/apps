import {
  BitcoinLock,
  emptyCollectAmounts,
  type AccountCommitmentReady,
  type IBitcoinCooperativeReleaseRequest,
} from '@argonprotocol/apps-core';
import { useEarnings } from '../../../src-vue/stores/earnings.ts';
import { useFinancials } from '../../../src-vue/stores/financials.ts';
import { getCurrency } from '../../../src-vue/stores/currency.ts';
import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { within } from 'storybook/test';
import * as Vue from 'vue';
import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import CollectOverlay from '../../../src-vue/overlays/CollectOverlay.vue';
import CollectAlert from '../../../src-vue/alerts/CollectAlert.vue';
import { getCollectAlertNotice } from '../../../src-vue/lib/Alerts.ts';
import { getMyVault } from '../../../src-vue/stores/vaults.ts';
import { useCertificationController } from '../../../src-vue/stores/certificationController.ts';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { createExternalBitcoinLock } from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { setupCollectScenario } from '../../scenarios/setupCollectScenario.ts';
import { createScenarioVault } from '../../scenarios/createScenarioVault.ts';
import AppScreen from '../../components/AppScreen.vue';

const meta = {
  title: 'Vaulting/Collect Bitcoin requests',
  component: CollectOverlay,
  beforeEach: () => {
    setupAppScenario({ selectedTab: TopTab.Vaulting });
  },
  render: () => ({
    components: { CollectOverlay },
    setup() {
      Vue.onMounted(async () => {
        await Vue.nextTick();
        const dialog = document.querySelector('[role="dialog"]');
        dialog?.querySelectorAll('button').forEach(button => {
          const label = button.getAttribute('aria-label');
          if (label === 'Mining token breakdown' || label === 'About this return') return;
          button.disabled = true;
        });
        dialog?.querySelectorAll('details').forEach(details => (details.open = true));
      });
    },
    template:
      '<div class="fixed top-2 right-3 z-[10000] rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600">Fixed state preview</div><CollectOverlay />',
  }),
} satisfies Meta<typeof CollectOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Requests: Story = {
  beforeEach: () => {
    showReturns();
    const { data } = getMyVault();
    data.pendingCollectRevenue = 2_000_000n;
    data.expiringCollectAmount = data.pendingCollectRevenue;
    data.nextCollectDueDate = Date.now() + 24 * 60 * 60 * 1_000;
    data.nextCosignDueDate = data.nextCollectDueDate;
    const lock = {
      ...createExternalBitcoinLock().lockDetails,
      lockId: 43,
      ownerAccount: '5SyntheticRiverOwner',
      fundedSatoshis: 1_000_000n,
      securitizedSatoshis: 1_000_000n,
      securitizationCoverageMicrogons: 1_000_000_000n,
      securitizationCollateralMicrogons: 1_000_000_000n,
      securitizationRatio: 1,
      fundingUtxos: [{ utxoRef: { txid: `0x${'43'.repeat(32)}`, vout: 0 }, satoshis: 1_000_000n }],
    };
    data.pendingCosignLocksById.set(lock.lockId, {
      lock,
      targetValue: lock.securitizationCoverageMicrogons,
      releaseNumber: 1,
      releaseRequest: {
        ...request,
        lockId: lock.lockId,
        destinationSatoshis: 999_000n,
        releaseNumber: 1,
        cosignDueFrame: 100,
        securitizationAtRisk: lock.securitizationCoverageMicrogons,
      },
    });
    getMyVault().bitcoinLocks.cooperativeReleases.data.requests[1].verificationError =
      'Argon is still checking this deposit.';
  },
};

export const BlockedReturns: Story = {
  beforeEach: () => {
    showReturns();
    for (const record of getMyVault().bitcoinLocks.cooperativeReleases.data.requests) {
      record.verificationError =
        'The history needed to return this Bitcoin is incomplete. In the wallet that received this Bitcoin, run the Missing Data Scanner under Troubleshooting, then try the return again.';
    }
  },
};

export const Renewals: Story = {
  beforeEach: () => {
    showReturns();
    const lock = new BitcoinLock(createExternalBitcoinLock().lockDetails);
    const successor = new BitcoinLock({
      ...lock,
      lockId: 802,
      fundedSatoshis: 0n,
      fundingUtxos: [],
      vaultClaimHeight: lock.vaultClaimHeight + 52_560,
    });
    getMyVault().data.pendingRollovers = [
      {
        lock,
        successor,
        request: {
          successorLockId: successor.lockId,
          bitcoinNetworkFee: 1_000n,
          redemptionAmount: 0n,
          expectedTransactionId: `0x${'ab'.repeat(32)}`,
          ownerSignatures: [],
          expiresAtBitcoinHeight: 900_000,
        },
        acceptance: null,
        settlement: null,
      },
    ];
  },
};

export const ServerUnavailable: Story = {
  beforeEach: () => {
    showReturns();
    getMyVault().bitcoinLocks.cooperativeReleases.data.refreshError = 'The operator server is unavailable.';
  },
};

const request: IBitcoinCooperativeReleaseRequest = {
  version: 1,
  releaseId: 'synthetic-return-1',
  ownerAccount: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
  vaultId: 7,
  lockId: 42,
  createdAtArgonBlock: 123,
  utxoRef: { txid: `0x${'42'.repeat(32)}`, outputIndex: 0 },
  satoshis: 100_000n,
  toScriptPubkey: `0x0014${'12'.repeat(20)}`,
  destinationSatoshis: 99_000n,
  changeSatoshis: 0n,
  bitcoinNetworkFee: 1_000n,
  feeRatePerSatVb: 5n,
  expectedTransactionId: `0x${'24'.repeat(32)}`,
  requestSignature: `0x${'11'.repeat(65)}`,
};

function showReturns() {
  useCertificationController().setOperationalInvites([
    {
      id: 1,
      name: 'Northstar',
      fromName: 'Atlas',
      inviteCode: 'synthetic-northstar',
      defaultAccountId: request.ownerAccount,
      createdAt: new Date('2026-10-06T12:00:00Z'),
    },
    {
      id: 2,
      name: 'River',
      fromName: 'Atlas',
      inviteCode: 'synthetic-river',
      defaultAccountId: '5SyntheticRiverOwner',
      createdAt: new Date('2026-10-06T12:00:00Z'),
    },
  ]);
  getMyVault().bitcoinLocks.cooperativeReleases.data.requests = [0, 1].map(index => ({
    request: {
      ...request,
      releaseId: `synthetic-return-${index + 1}`,
      utxoRef: { ...request.utxoRef, outputIndex: index },
    },
    createdAt: new Date('2026-10-06T12:00:00Z'),
    updatedAt: new Date('2026-10-06T12:00:00Z'),
  }));
}

export const AllEarningCategories: Story = {
  beforeEach: async () => {
    setupAppScenario({ selectedTab: TopTab.Vaulting, myVaultId: 7 });
    await setupCollectScenario();
    getCurrency().microgonsPer.ARGNOT = 2_000_000n;
    const vault = getMyVault();
    vault.data.createdVault = createScenarioVault();
    vault.data.pendingCollectRevenue = 2_000_000n;
    vault.data.expiringCollectAmount = 500_000n;
    vault.data.nextCollectDueDate = Date.now() + (6 * 24 + 1) * 60 * 60 * 1_000;
    const available = {
      ...emptyCollectAmounts(),
      bondEarnings: 2_500_000n,
      stakeEarnings: 1_250_000n,
      bitcoinEarnings: 750_000n,
      stabilizerPoolEarnings: 500_000n,
      stabilizerBuyEarnings: 4_000_000n,
      liquidRepaymentEarnings: 250_000n,
      vaultEarnings: 2_000_000n,
      miningEarnings: 5_000_000n,
      miningMints: 1_000_000n,
      miningMicronots: 125_000n,
    };
    const financials = useFinancials();
    const snapshot = financials.accountSnapshot!;
    snapshot.accounts[0].earnings!.available = available;
    snapshot.accounts[0].earnings!.collectionEstimateBasis.settledGross = available;
    snapshot.accounts[0].earnings!.collected = emptyCollectAmounts();
    snapshot.collections = [];
    for (const group of financials.financialPositionAggregate.groups) group.returnCheckpoints = [];
  },
};

const reducedCommitmentSnapshot: AccountCommitmentReady = {
  status: 'ready',
  account: '5SyntheticCollectAccount',
  defaultAccount: '5SyntheticCollectAccount',
  frameId: 50,
  hasEnrolled: true,
  currentTerms: { noticeFrames: 30, exitCirculation: 10_000_000_000n * 1_000_000n },
  rewardShareParts: 488_000,
  baseRewardShareParts: 10_000,
  circulationAtFrameStart: 2_000_000_000n * 1_000_000n,
  programExitCirculation: 1_000_000_000_000n * 1_000_000n,
  maxNoticeFrames: 365,
  netExternalInvestmentInMicrogons: 1_000_000_000n,
  reservedWithdrawableValueInMicrogons: 0n,
  notices: [],
  held: { Argon: { total: 0n, eligible: 0n }, Argonot: { total: 0n, eligible: 0n } },
};

export const ReducedCommitment: Story = {
  beforeEach: async () => {
    setupAppScenario({ selectedTab: TopTab.Vaulting });
    await setupCollectScenario();
    const earnings = useFinancials().accountSnapshot!.accounts[0].earnings!;
    earnings.collectionEstimateBasis.settledGross = {
      ...emptyCollectAmounts(),
      bondEarnings: 9_000_000n,
      stakeEarnings: 6_000_000n,
      bitcoinEarnings: 12_000_000n,
      miningEarnings: 3_000_000n,
      vaultEarnings: 3_300_000n,
      miningMicronots: 320_000n,
    };
    earnings.available = earnings.collectionEstimateBasis.settledGross;
  },
  render: () => ({
    components: { AppScreen, CollectOverlay },
    setup() {
      const account = useEarnings().accounts[0]?.address ?? reducedCommitmentSnapshot.account;
      return { snapshot: { ...reducedCommitmentSnapshot, account, defaultAccount: account } };
    },
    template:
      '<AppScreen scenarioLabel="Fixed reduced-share Collect preview" /><CollectOverlay :commitmentSnapshot="snapshot" />',
  }),
  play: async () => {
    const dialog = await within(document.body).findByRole('dialog');
    for (const button of dialog.querySelectorAll('button')) {
      if (button.hasAttribute('tooltip')) continue;
      button.disabled = true;
    }
  },
};

export const SelectedCommitment: Story = {
  ...ReducedCommitment,
  render: () => ({
    components: { AppScreen, CollectOverlay },
    setup() {
      const account = useEarnings().accounts[0]?.address ?? reducedCommitmentSnapshot.account;
      return {
        snapshot: { ...reducedCommitmentSnapshot, account, defaultAccount: account },
        selection: {
          account,
          terms: { noticeFrames: 365, exitCirculation: reducedCommitmentSnapshot.programExitCirculation },
          withdrawableArgons: 20_000_000n,
          withdrawableArgonots: 0n,
        },
      };
    },
    template:
      '<AppScreen scenarioLabel="Fixed commitment selected for Collect" /><CollectOverlay :commitmentSnapshot="snapshot" :commitmentSelection="selection" />',
  }),
};

export const CollectionReady: Story = {
  beforeEach: async () => {
    await setupCollectScenario({ finalizeOnCollect: true });
  },
  render: () => ({
    components: { CollectOverlay },
    template:
      '<div class="pointer-events-none fixed top-2 right-3 z-[10000] rounded-full border border-emerald-500/40 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800">Interactive scenario</div><CollectOverlay />',
  }),
};

export const RestoredCollection: Story = {
  beforeEach: async () => {
    await setupCollectScenario({ restored: true });
  },
};

export const TreasuryEarnings: Story = {
  ...AllEarningCategories,
  render: () => ({
    components: { CollectAlert },
    setup() {
      const earnings = useEarnings();
      return {
        notice: Vue.computed(() =>
          getCollectAlertNotice({
            vault: null,
            earnings,
            argonotPriceMicrogons: earnings.argonotPriceMicrogons,
            isCollecting: false,
          }),
        ),
      };
    },
    template: `
      <div class="h-screen bg-slate-800 pt-12">
        <div class="pointer-events-none fixed top-2 right-3 z-50 rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600">Fixed state preview</div>
        <CollectAlert v-if="notice" :notice="notice" variant="bar" inert />
      </div>
    `,
  }),
};
