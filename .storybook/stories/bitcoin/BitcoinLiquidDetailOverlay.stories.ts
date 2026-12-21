import { Keyring } from '@argonprotocol/mainchain';

import type { KeyringPair } from '@argonprotocol/mainchain';
import { BitcoinFission, TxSigner, emptyCollectAmounts } from '@argonprotocol/apps-core';

import type { Meta, StoryObj } from '@storybook/vue3-vite';
import BigNumber from 'bignumber.js';
import * as Vue from 'vue';
import { fn, mocked, userEvent, within } from 'storybook/test';

import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import type { IBitcoinSecuritizationTerm } from '../../../src-vue/interfaces/IBitcoinSecuritizationTerm.ts';
import { createFinancialPosition } from '../../../src-vue/interfaces/IFinancialPosition.ts';
import { BitcoinLiquid } from '../../../src-vue/lib/BitcoinLiquid.ts';
import { reduceFinancialPositions } from '../../../src-vue/lib/financials/index.ts';
import type { TransactionInfo } from '../../../src-vue/lib/TransactionInfo.ts';
import { BitcoinLiquidClose } from '../../../src-vue/lib/txs/BitcoinLiquid.close.ts';
import { BitcoinLiquidRatchet } from '../../../src-vue/lib/txs/BitcoinLiquid.ratchet.ts';
import type { IBitcoinLiquidRatchetPreview } from '../../../src-vue/lib/txs/BitcoinLiquid.ratchet.ts';
import BitcoinLiquidDetailOverlay from '../../../src-vue/overlays/BitcoinLiquidDetailOverlay.vue';
import {
  getBitcoinFissions,
  getBitcoinLocks,
  getBitcoinTransactionOperations,
} from '../../../src-vue/stores/bitcoin.ts';
import { getCurrency } from '../../../src-vue/stores/currency.ts';
import { useFinancials } from '../../../src-vue/stores/financials.ts';
import { getMainchainClient } from '../../../src-vue/stores/mainchain.ts';
import { getMyVault, getVaults } from '../../../src-vue/stores/vaults.ts';
import { getWalletKeys } from '../../../src-vue/stores/wallets.ts';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { createBitcoinLock, createBitcoinLockSummary } from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { createScenarioVault } from '../../scenarios/createScenarioVault.ts';

const fissions = [
  new BitcoinFission({
    ownerAccount: 'owner-account',
    fissionId: 1,
    liquidId: 1,
    lockId: 101,
    satoshis: 30_000_000n,
    microgonsAtTargetPerBtc: 68_000_000_000n,
    liquidityPromised: 20_400_000_000n,
    createdAtArgonBlock: 12_400,
    ratchetNumber: 2,
    lastUpdatedArgonBlock: 18_200,
    ratchets: [
      {
        source: 'fission',
        sourceRatchetIndex: 0,
        ratchetNumber: 0,
        microgonsAtTargetPerBtc: 64_000_000_000n,
        liquidityPromised: 19_200_000_000n,
        amountMinted: 19_200_000_000n,
        amountBurned: 0n,
        mintPending: 0n,
        txFee: 180_000n,
        blockNumber: 12_400,
        blockTime: new Date('2026-04-03T15:00:00Z'),
        extrinsicIndex: 2,
      },
      {
        source: 'fission',
        sourceRatchetIndex: 1,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 68_000_000_000n,
        liquidityPromised: 20_400_000_000n,
        amountMinted: 1_200_000_000n,
        amountBurned: 0n,
        mintPending: 0n,
        txFee: 190_000n,
        blockNumber: 18_200,
        blockTime: new Date('2026-07-18T11:30:00Z'),
        extrinsicIndex: 1,
      },
    ],
  }),
  new BitcoinFission({
    ownerAccount: 'owner-account',
    fissionId: 2,
    liquidId: 1,
    lockId: 202,
    satoshis: 20_000_000n,
    microgonsAtTargetPerBtc: 68_000_000_000n,
    liquidityPromised: 13_600_000_000n,
    createdAtArgonBlock: 12_400,
    ratchetNumber: 2,
    lastUpdatedArgonBlock: 18_200,
    ratchets: [
      {
        source: 'fission',
        sourceRatchetIndex: 0,
        ratchetNumber: 0,
        microgonsAtTargetPerBtc: 64_000_000_000n,
        liquidityPromised: 12_800_000_000n,
        amountMinted: 12_800_000_000n,
        amountBurned: 0n,
        mintPending: 0n,
        txFee: 180_000n,
        blockNumber: 12_400,
        blockTime: new Date('2026-04-03T15:00:00Z'),
        extrinsicIndex: 2,
      },
      {
        source: 'fission',
        sourceRatchetIndex: 1,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 68_000_000_000n,
        liquidityPromised: 13_600_000_000n,
        amountMinted: 800_000_000n,
        amountBurned: 0n,
        mintPending: 0n,
        txFee: 190_000n,
        blockNumber: 18_200,
        blockTime: new Date('2026-07-18T11:30:00Z'),
        extrinsicIndex: 1,
      },
    ],
  }),
];

const securitizationTerms: IBitcoinSecuritizationTerm[] = [
  {
    lockId: 101,
    termIndex: 0,
    origin: 'created',
    startTick: 0,
    startBlockNumber: 12_400,
    startExtrinsicIndex: 2,
    securitizedSatoshis: 30_000_000n,
    cumulativeNetSecurityFee: 4_000_000n,
    addedNetSecurityFee: 4_000_000n,
  },
  {
    lockId: 202,
    termIndex: 0,
    origin: 'created',
    startTick: 0,
    startBlockNumber: 12_400,
    startExtrinsicIndex: 2,
    securitizedSatoshis: 20_000_000n,
    cumulativeNetSecurityFee: 2_750_000n,
    addedNetSecurityFee: 2_750_000n,
  },
  {
    lockId: 101,
    termIndex: 1,
    origin: 'resecuritized',
    startTick: 0,
    startBlockNumber: 18_200,
    startExtrinsicIndex: 1,
    securitizedSatoshis: 30_000_000n,
    cumulativeNetSecurityFee: 5_600_000n,
    addedNetSecurityFee: 1_600_000n,
  },
  {
    lockId: 202,
    termIndex: 1,
    origin: 'resecuritized',
    startTick: 0,
    startBlockNumber: 18_200,
    startExtrinsicIndex: 1,
    securitizedSatoshis: 20_000_000n,
    cumulativeNetSecurityFee: 3_850_000n,
    addedNetSecurityFee: 1_100_000n,
  },
];

const creationOnlyFissions = fissions.map(
  fission => new BitcoinFission({ ...fission, ratchets: fission.ratchets.slice(0, 1) }),
);
const downRatchetFissions = fissions.map(fission => {
  const microgonsAtTargetPerBtc = 60_000_000_000n;
  const liquidityPromised = (fission.satoshis * microgonsAtTargetPerBtc) / 100_000_000n;
  return new BitcoinFission({
    ...fission,
    microgonsAtTargetPerBtc,
    liquidityPromised,
    ratchetNumber: 3,
    lastUpdatedArgonBlock: 20_100,
    ratchets: [
      ...fission.ratchets,
      {
        source: 'fission',
        sourceRatchetIndex: 2,
        ratchetNumber: 2,
        microgonsAtTargetPerBtc,
        liquidityPromised,
        amountMinted: liquidityPromised,
        amountBurned: fission.liquidityPromised,
        mintPending: 0n,
        txFee: 210_000n,
        blockNumber: 20_100,
        blockTime: new Date('2026-08-08T09:15:00Z'),
        extrinsicIndex: 3,
      },
    ],
  });
});
const fullHistoryFissions = downRatchetFissions.map(fission => {
  const microgonsAtTargetPerBtc = 66_000_000_000n;
  const liquidityPromised = (fission.satoshis * microgonsAtTargetPerBtc) / 100_000_000n;
  return new BitcoinFission({
    ...fission,
    microgonsAtTargetPerBtc,
    liquidityPromised,
    ratchetNumber: 4,
    lastUpdatedArgonBlock: 22_300,
    ratchets: [
      ...fission.ratchets,
      {
        source: 'fission',
        sourceRatchetIndex: 3,
        ratchetNumber: 3,
        microgonsAtTargetPerBtc,
        liquidityPromised,
        amountMinted: liquidityPromised - fission.liquidityPromised,
        amountBurned: 0n,
        mintPending: 0n,
        txFee: 220_000n,
        blockNumber: 22_300,
        blockTime: new Date('2026-08-21T17:45:00Z'),
        extrinsicIndex: 1,
      },
    ],
  });
});

const defaultRatchetPreview: IBitcoinLiquidRatchetPreview = {
  liquidId: 1,
  fissionIds: [1, 2],
  skippedFissionIds: [],
  sourceLiquidity: 34_000_000_000n,
  newLiquidity: 35_600_000_000n,
  amountToMint: 1_600_000_000n,
  amountToBurn: 0n,
  lockChanges: [],
  errors: [],
  canRatchet: true,
};
const unavailableRatchetPreview: IBitcoinLiquidRatchetPreview = {
  ...defaultRatchetPreview,
  newLiquidity: defaultRatchetPreview.sourceLiquidity,
  amountToMint: 0n,
  canRatchet: false,
};
const downRatchetPreview: IBitcoinLiquidRatchetPreview = {
  ...defaultRatchetPreview,
  newLiquidity: 30_000_000_000n,
  amountToMint: 30_000_000_000n,
  amountToBurn: 30_000_000_000n,
};

let liquid: BitcoinLiquid;

function setupDetails(
  args: {
    ratchetPercent?: number;
    isRatchetAvailable?: boolean;
    isRatchetLoading?: boolean;
    isRatcheting?: boolean;
    ratchetProgressPct?: number;
    ratchetProgressLabel?: string;
    ratchetPreview?: IBitcoinLiquidRatchetPreview;
    ratchetRequiredWalletBalanceMicrogons?: bigint;
    ratchetAvailableWalletBalanceMicrogons?: bigint;
    ratchetUnavailableReason?: string;
    ratchetQuoteError?: string;
    ratchetCompletes?: boolean;
    pendingLiquidity?: bigint;
    pendingMintPerFrame?: bigint;
    myVaultId?: number;
    closeQuoteLoading?: boolean;
    isClosing?: boolean;
    closeProgressPct?: number;
    closeProgressLabel?: string;
    closeError?: string;
    closeQuoteError?: string;
    closeFeeMicrogons?: bigint;
    closeAvailableWalletBalanceMicrogons?: bigint;
    isBitcoinSettlementPending?: boolean;
    fissions?: BitcoinFission[];
    flexibleLockIds?: number[];
    displayLiquidWithoutTerms?: boolean;
  } = {},
) {
  setupAppScenario({ selectedTab: TopTab.BitcoinLocks, myVaultId: args.myVaultId });
  getCurrency().priceIndex = Vue.shallowReactive(getCurrency().priceIndex);
  const ratchetPercent = args.ratchetPercent ?? 4.75;
  const ratchetRate = BigInt(Math.round(68_000_000_000 * (1 + ratchetPercent / 100)));
  getCurrency().priceIndex.btcUsdPrice = BigNumber(ratchetRate.toString()).dividedBy(1_000_000);

  const scenarioFissions = (args.fissions ?? fissions).map(fission => {
    const clone = new BitcoinFission({ ...fission });
    clone.pendingMints.splice(0);
    return clone;
  });
  const pendingLiquidity = args.pendingLiquidity ?? 6_800_000_000n;
  if (pendingLiquidity) {
    scenarioFissions[0].pendingMints.push({
      queueIndex: 1n,
      fissionId: scenarioFissions[0].fissionId,
      lockId: scenarioFissions[0].lockId,
      ownerAccount: scenarioFissions[0].ownerAccount,
      remainingAmount: pendingLiquidity,
      maxAmountPerFrame: args.pendingMintPerFrame ?? 680_000_000n,
    });
  }

  const financialLiquid = BitcoinLiquid.create({
    liquidId: scenarioFissions[0].liquidId,
    fissions: scenarioFissions,
    terms: securitizationTerms,
  });
  liquid = args.displayLiquidWithoutTerms
    ? BitcoinLiquid.create({ liquidId: scenarioFissions[0].liquidId, fissions: scenarioFissions })
    : financialLiquid;
  const receivedLiquidity =
    financialLiquid.history.reduce((total, entry) => total + entry.liquidityUnlocked, 0n) -
    financialLiquid.pendingLiquidity;
  const bitcoinLocks = getBitcoinLocks();
  bitcoinLocks.data.oracleBitcoinBlockHeight = 250_000;
  const lockSummaries = [
    { lockId: 101, vaultId: 11, satoshis: 30_000_000n, unlockAmount: 20_400_000_000n, expiresAtHeight: 258_640 },
    { lockId: 202, vaultId: 22, satoshis: 20_000_000n, unlockAmount: 13_600_000_000n, expiresAtHeight: 254_320 },
  ].map(({ lockId, vaultId, satoshis, unlockAmount, expiresAtHeight }) => {
    const record = createBitcoinLock({
      uuid: `synthetic-liquid-lock-${lockId}`,
      lockId,
      vaultId,
      isFlexible: args.flexibleLockIds?.includes(lockId) ?? false,
      fundedSatoshis: satoshis,
      securitizedSatoshis: satoshis,
      fissionedSatoshis: satoshis,
    });
    record.scriptDetails!.vaultClaimHeight = expiresAtHeight;
    record.scriptDetails!.openClaimHeight = expiresAtHeight + 100;
    if (args.isBitcoinSettlementPending) record.activeReleaseId = 'synthetic-partial-release';
    bitcoinLocks.data.locksByLockId[lockId] = record;
    return { ...createBitcoinLockSummary(record), unlockAmount };
  });
  bitcoinLocks.getLockById = fn(lockId => bitcoinLocks.data.locksByLockId[lockId]);
  const hasOwnedFlexibleLock = lockSummaries.some(
    summary => summary.record.vaultId === args.myVaultId && summary.record.isFlexible,
  );
  if (hasOwnedFlexibleLock) {
    getMyVault().data.createdVault = createScenarioVault({
      vaultId: args.myVaultId,
      securitization: 10_000_000n,
      securitizationLocked: 12_000_000n,
      flexibleSecuritizationLocked: 5_000_000n,
    });
  }
  getBitcoinFissions().data.collections = [
    {
      account: 'owner-account',
      recipient: 'owner-account',
      blockNumber: 22_000,
      blockHash: '0xsynthetic-collection',
      blockTime: new Date('2026-08-20T16:00:00Z'),
      extrinsicIndex: 1,
      collectionIndex: 0,
      amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 225_000_000n },
      bitcoinEarningsByLiquid: { 1: 225_000_000n },
    },
  ];
  const position = createFinancialPosition(
    'bitcoin-liquid',
    {
      id: 'bitcoin-liquid:1',
      label: 'Bitcoin Liquid 1',
      lifecycle: 'active',
      liquidId: 1,
      liquid: financialLiquid,
      locks: lockSummaries.map(summary => summary.record),
      cosignerGuaranteeCost: 12_000_000n,
      transactionFees: 500_000n,
      totalFees: 12_500_000n,
      receivedLiquidity,
      pendingLiquidity: liquid.pendingLiquidity,
      repaymentAmount: 34_000_000_000n,
      performanceEndingCapital: (liquid.liquidityPromised * 1404n) / 1000n + 225_000_000n,
      startedAt: new Date('2026-04-03T15:00:00Z'),
    },
    {
      currentValue: 0n,
      investedCost: liquid.liquidityPromised,
      paidIncome: 225_000_000n,
      settledPrincipalValue: 0n,
    },
  );
  mocked(useFinancials).mockReturnValue(
    Vue.reactive({
      financialPositionAggregate: reduceFinancialPositions([
        {
          group: 'bitcoin',
          state: 'ready',
          positions: [position],
          observation: { observedAt: new Date('2026-08-21T17:45:00Z'), blockNumber: 22_300 },
        },
      ]),
      liquidAllRecords: lockSummaries,
      bitcoinLockDisplayRecords: lockSummaries,
    }) as unknown as ReturnType<typeof useFinancials>,
  );
  mocked(getVaults, { partial: true }).mockReturnValue({
    operatorNamesByVaultId: Vue.reactive({
      11: 'Atlas Operator',
      22: 'Meridian Vault',
    }),
  });
  const isRatchetAvailable = args.isRatchetAvailable ?? false;
  const unavailableReason =
    args.ratchetUnavailableReason ?? 'No locked Bitcoin has reached the minimum 5% price change.';
  const preview = {
    ...(args.ratchetPreview ?? (isRatchetAvailable ? defaultRatchetPreview : unavailableRatchetPreview)),
    canRatchet: isRatchetAvailable,
    errors: isRatchetAvailable ? [] : [unavailableReason],
  };
  const ratchetRequiredWalletBalanceMicrogons = args.ratchetRequiredWalletBalanceMicrogons ?? 3_500_000n;
  let ratchetQuoteAttempts = 0;
  const bitcoinLiquidRatchet = Object.assign(Object.create(BitcoinLiquidRatchet.prototype), {
    getPendingRatchetTxInfo: fn(() =>
      args.isRatcheting
        ? createPendingTransaction(args.ratchetProgressPct ?? 0, args.ratchetProgressLabel ?? '')
        : undefined,
    ),
    previewRatchet: fn(async () => preview),
    prepare: fn(async () => {
      if (args.ratchetQuoteError && ratchetQuoteAttempts++ === 0) throw new Error(args.ratchetQuoteError);
      return {
        client: { consts: { balances: { existentialDeposit: { toBigInt: () => 0n } } } },
        includeExistentialDeposit: false,
        unavailableBalance: ratchetRequiredWalletBalanceMicrogons - 2_500_000n,
        txFeePlusTip: 2_500_000n,
        availableBalance: args.ratchetAvailableWalletBalanceMicrogons ?? 10_000_000n,
      };
    }),
    submit: fn(async () => createPendingTransaction(0, 'Preparing transaction...', undefined, args.ratchetCompletes)),
  });
  let closeQuoteAttempts = 0;
  const bitcoinLiquidClose = Object.assign(Object.create(BitcoinLiquidClose.prototype), {
    getPendingLiquidTxInfo: fn(() => {
      if (args.closeError) return createPendingTransaction(0, '', args.closeError);
      if (args.isClosing) {
        return createPendingTransaction(args.closeProgressPct ?? 0, args.closeProgressLabel ?? '');
      }
    }),
    prepare: fn(async () => {
      if (args.closeQuoteLoading) return new Promise<never>(() => undefined);
      if (args.closeQuoteError && closeQuoteAttempts++ === 0) throw new Error(args.closeQuoteError);
      return {
        client: { consts: { balances: { existentialDeposit: { toBigInt: () => 0n } } } },
        unavailableBalance: 33_999_998_867n,
        txFeePlusTip: args.closeFeeMicrogons ?? 500_000n,
        availableBalance: args.closeAvailableWalletBalanceMicrogons ?? 40_000_000_000n,
      };
    }),
    submit: fn(async () => createPendingTransaction(0, 'Preparing transaction...')),
  });
  mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({
    bitcoinLiquidClose,
    bitcoinLiquidRatchet,
  });
  if (args.isRatchetLoading) {
    mocked(getMainchainClient).mockReturnValue(new Promise(() => undefined));
  } else {
    mocked(getMainchainClient).mockResolvedValue({
      query: { bitcoinLocks: { microgonPerBtcHistory: fn(async () => [[0, ratchetRate]]) } },
    } as never);
  }
  Object.assign(getWalletKeys(), {
    getLiquidLockingSigner: fn(async () => new TxSigner(new Keyring({ type: 'sr25519' }).createFromUri('//Alice'))),
  });
}

function createPendingTransaction(
  progressPct: number,
  progressMessage: string,
  error?: string,
  completes = false,
): TransactionInfo {
  return {
    subscribeToProgress: fn((callback: Parameters<TransactionInfo['subscribeToProgress']>[0]) => {
      void callback(
        { progressPct, progressMessage, confirmations: 0, expectedConfirmations: 4, isMaxed: false },
        error ? new Error(error) : undefined,
      );
      return fn();
    }),
    waitForPostProcessing: completes ? Promise.resolve() : new Promise<void>(() => undefined),
    getStatus: fn(() => ({ error: undefined })),
  } as unknown as TransactionInfo;
}

const meta = {
  title: 'Bitcoin/Liquid Details',
  afterEach: () => {
    document.querySelectorAll('[role="dialog"], [role="menu"]').forEach(dialog => dialog.setAttribute('inert', ''));
  },
  render: () => ({
    components: { BitcoinLiquidDetailOverlay },
    setup() {
      const isOpen = Vue.ref(true);
      return { isOpen, liquid };
    },
    template: `
      <div class="fixed top-2 right-3 z-[10000] rounded-full border border-slate-400/40 bg-white/90 px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-sm">Fixed state preview</div>
      <BitcoinLiquidDetailOverlay v-if="isOpen" :liquid="liquid" @close="isOpen = false" />
    `,
  }),
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Active: Story = {
  beforeEach: () => setupDetails({ isRatchetAvailable: true }),
};

export const OptionsMenu: Story = {
  beforeEach: () => setupDetails({ isRatchetAvailable: true }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
  },
};

export const RatchetExplanation: Story = {
  beforeEach: () => setupDetails({ isRatchetAvailable: true }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.hover(canvas.getByRole('button', { name: 'What is a ratchet?' }));
    await canvas.findAllByRole('tooltip', { hidden: true });
  },
};

export const PartialRatchetAvailable: Story = {
  beforeEach: () => setupDetails({ ratchetPercent: 2.55, isRatchetAvailable: true }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Start Ratchet' }));
  },
};

export const CompletedRatchetKeepsDetailsOpen: Story = {
  beforeEach: () => setupDetails({ isRatchetAvailable: true, ratchetCompletes: true }),
};

export const DownRatchetAvailable: Story = {
  beforeEach: () =>
    setupDetails({
      ratchetPercent: -11.76,
      isRatchetAvailable: true,
      ratchetPreview: downRatchetPreview,
      ratchetRequiredWalletBalanceMicrogons: 30_003_500_000n,
      ratchetAvailableWalletBalanceMicrogons: 35_000_000_000n,
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Ratchet' }));
  },
};

export const PriceAtPar: Story = {
  beforeEach: () => setupDetails({ ratchetPercent: 0, pendingLiquidity: 0n }),
};

export const LockedBitcoin: Story = {
  beforeEach: () => setupDetails(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByTitle('Show locked Bitcoin details'));
  },
};

export const LockedBitcoinInMyVault: Story = {
  beforeEach: () => setupDetails({ fissions: [fissions[0]], myVaultId: 11 }),
};

export const LockedBitcoinAcrossVaults: Story = {
  beforeEach: () => setupDetails({ myVaultId: 11 }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByTitle('Show locked Bitcoin details'));
  },
};

export const FlexibleLockedBitcoinAcrossVaults: Story = {
  beforeEach: () => setupDetails({ myVaultId: 11, flexibleLockIds: [101] }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByTitle('Show locked Bitcoin details'));
  },
};

export const History: Story = {
  beforeEach: () => setupDetails({ isRatchetAvailable: true }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.hover(canvas.getByRole('button', { name: /unlocked/ }));
    await canvas.findByText('Bitcoin price target');
  },
};

export const CreationHistory: Story = {
  beforeEach: () => setupDetails({ fissions: creationOnlyFissions, displayLiquidWithoutTerms: true }),
};

export const DownRatchetHistory: Story = {
  beforeEach: () => setupDetails({ fissions: downRatchetFissions }),
};

export const RatchetAvailabilityLoading: Story = {
  beforeEach: () => setupDetails({ isRatchetLoading: true }),
};

export const BitcoinSettlementPending: Story = {
  beforeEach: () =>
    setupDetails({
      isBitcoinSettlementPending: true,
      isRatchetAvailable: true,
      pendingLiquidity: 0n,
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
  },
};

export const RatchetBelowMinimum: Story = {
  beforeEach: () =>
    setupDetails({
      ratchetPercent: 1.2,
      ratchetUnavailableReason: 'No locked Bitcoin has reached the minimum 5% price change.',
    }),
};

export const RatchetWithoutVaultCapacity: Story = {
  beforeEach: () =>
    setupDetails({
      ratchetPercent: 8.25,
      ratchetPreview: defaultRatchetPreview,
      ratchetUnavailableReason: 'Testing does not have enough available securitization for this ratchet.',
    }),
};

export const RatchetFeeUnavailable: Story = {
  beforeEach: () =>
    setupDetails({
      isRatchetAvailable: true,
      ratchetQuoteError: 'The transaction fee service is temporarily unavailable.',
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Ratchet' }));
  },
};

export const RatchetFeeRetry: Story = {
  beforeEach: () =>
    setupDetails({
      isRatchetAvailable: true,
      ratchetQuoteError: 'The transaction fee service is temporarily unavailable.',
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Ratchet' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Retry fee estimate' }));
  },
};

export const RatchetWithoutEnoughWalletBalance: Story = {
  beforeEach: () =>
    setupDetails({
      ratchetPercent: -11.76,
      isRatchetAvailable: true,
      ratchetPreview: downRatchetPreview,
      ratchetRequiredWalletBalanceMicrogons: 30_003_500_000n,
      ratchetAvailableWalletBalanceMicrogons: 1_000_000_000n,
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Ratchet' }));
  },
};

export const FullHistory: Story = {
  beforeEach: () => setupDetails({ fissions: fullHistoryFissions }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Show full history' }));
    const fullHistory = canvas.getByRole('heading', { name: 'Full history' }).parentElement!;
    await userEvent.click(within(fullHistory).getAllByRole('button', { name: /unlocked|pocketed/ })[0]);
  },
};

export const CloseConfirmation: Story = {
  beforeEach: () => setupDetails({ closeFeeMicrogons: 1_688n }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Repay to Release' }));
  },
};

export const CloseQuoteLoading: Story = {
  beforeEach: () => setupDetails({ closeQuoteLoading: true }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Repay to Release' }));
  },
};

export const CloseWithoutEnoughWalletBalance: Story = {
  beforeEach: () => setupDetails({ closeAvailableWalletBalanceMicrogons: 1_000_000_000n }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Repay to Release' }));
  },
};

export const CloseFeeUnavailable: Story = {
  beforeEach: () => setupDetails({ closeQuoteError: 'The close fee service is temporarily unavailable.' }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Repay to Release' }));
  },
};

export const CloseFeeRetry: Story = {
  beforeEach: () => setupDetails({ closeQuoteError: 'The close fee service is temporarily unavailable.' }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Repay to Release' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Retry fee estimate' }));
  },
};

export const Closing: Story = {
  beforeEach: () =>
    setupDetails({
      isClosing: true,
      closeProgressPct: 42,
      closeProgressLabel: 'Waiting for Argon block 2 of 4',
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Liquid options' }));
    await userEvent.click(await canvas.findByRole('menuitem', { name: 'Repaying Liquid' }));
  },
};

export const Ratcheting: Story = {
  beforeEach: () =>
    setupDetails({
      isRatchetAvailable: true,
      isRatcheting: true,
      ratchetProgressPct: 42,
      ratchetProgressLabel: 'Waiting for Argon block 2 of 4',
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Ratcheting...' }));
  },
};

export const CloseError: Story = {
  beforeEach: () => setupDetails({ closeError: 'The repayment amount changed. Review the Liquid and try again.' }),
};
