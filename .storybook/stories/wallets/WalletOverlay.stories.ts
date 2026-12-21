import { TransactionStatus, ExtrinsicType } from '../../../src-vue/interfaces/ITransactionRecord.ts';
import { BitcoinSigner } from '../../../src-vue/lib/BitcoinSigner.ts';
import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import {
  BitcoinFission,
  BitcoinLock,
  MoveToken,
  UnitOfMeasurement,
  type AccountCommitmentReady,
} from '@argonprotocol/apps-core';
import { BitcoinNetwork, HDKey, Transaction } from '@argonprotocol/bitcoin';
import { encodeAddress } from '@polkadot/util-crypto';
import { getAddress } from 'viem';
import { BitcoinLockStatus } from '../../../src-vue/lib/db/BitcoinLocksTable.ts';
import { fn, mocked, spyOn, userEvent, within } from 'storybook/test';
import {
  setupWalletScenario,
  setupWalletTransferScenario,
  type WalletScenario,
} from '../../scenarios/setupWalletScenario.ts';
import basicEmitter, { type IWalletOverlayOptions } from '../../../src-vue/emitters/basicEmitter.ts';
import { WalletType } from '../../../src-vue/lib/Wallet.ts';
import WalletOverlay from '../../../src-vue/wallets/WalletOverlay.vue';
import TransactionsOverlay from '../../../src-vue/overlays/TransactionsOverlay.vue';
import UpgradeToTreasuryOverlay from '../../../src-vue/overlays/UpgradeToTreasuryOverlay.vue';
import ConnectorDisconnectOverlay from '../../../src-vue/wallets/components/ConnectorDisconnectOverlay.vue';
import { WalletForEthereum } from '../../../src-vue/lib/WalletForEthereum.ts';
import { useVaultingStats } from '../../../src-vue/stores/vaultingStats.ts';
import {
  getAccountSecurity,
  getWalletKeys,
  getWalletHistoryRecovery,
  useWallets,
} from '../../../src-vue/stores/wallets.ts';
import {
  getBitcoinFissions,
  getBitcoinLocks,
  getBitcoinRenewals,
  getBitcoinTransactionOperations,
} from '../../../src-vue/stores/bitcoin.ts';
import { getTransactionTracker } from '../../../src-vue/stores/transactions.ts';
import { createScenarioVault } from '../../scenarios/createScenarioVault.ts';
import { getMyVault, getVaults } from '../../../src-vue/stores/vaults.ts';
import { createEthereumClient } from '../../../src-vue/stores/ethereum.ts';
import { getConfig } from '../../../src-vue/stores/config.ts';
import { getCurrency } from '../../../src-vue/stores/currency.ts';
import { useFinancials } from '../../../src-vue/stores/financials.ts';
import { useEarnings } from '../../../src-vue/stores/earnings.ts';
import { getMainchainClient, getMiningFrames } from '../../../src-vue/stores/mainchain.ts';
import { OperationalStepId, useCertificationController } from '../../../src-vue/stores/certificationController.ts';
import { BitcoinReleaseKind, BitcoinReleaseStatus } from '../../../src-vue/interfaces/IBitcoinReleaseRecord.ts';
import { createBitcoinRelease, createScenarioTransactionInfo } from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { BitcoinUtxoSpendStatus, BitcoinUtxoStatus } from '../../../src-vue/interfaces/IBitcoinUtxoRecord.ts';
import type { IBitcoinLockExpiryNotice } from '../../../src-vue/lib/Alerts.ts';
import { BitcoinLockRenew } from '../../../src-vue/lib/txs/BitcoinLock.renew.ts';
import type { IBitcoinRenewalProgress } from '../../../src-vue/wallets/walletOverlayState.ts';
import { createBitcoinRenewalNotices, setPendingBitcoinRenewal } from '../../scenarios/createBitcoinRenewalNotices.ts';
import { createMiningBidHistory } from '../../scenarios/createMiningBidHistory.ts';
import { getDbPromise } from '../../../src-vue/stores/helpers/dbPromise.ts';
import { useWalletActivity } from '../../../src-vue/stores/walletActivity.ts';
import type { IWalletTransferRecord } from '../../../src-vue/lib/db/WalletTransfersTable.ts';
import { getBot } from '../../../src-vue/stores/startup.ts';

let request: IWalletOverlayOptions;
let showTreasuryUpgrade = false;
const isInteractive = Vue.ref(false);
let bitcoinExpiryNotices: IBitcoinLockExpiryNotice[] = [];
let bitcoinRenewals: IBitcoinRenewalProgress[] = [];

const sendCommitmentSnapshot: AccountCommitmentReady = {
  status: 'ready',
  account: '5StorybookInternalArgonWallet',
  defaultAccount: '5StorybookInternalArgonWallet',
  frameId: 200,
  hasEnrolled: true,
  currentTerms: { noticeFrames: 365, exitCirculation: 1_000_000_000_000_000_000n },
  rewardShareParts: 1_000_000,
  baseRewardShareParts: 10_000,
  circulationAtFrameStart: 20_000_000_000_000_000n,
  programExitCirculation: 1_000_000_000_000_000_000n,
  maxNoticeFrames: 365,
  netExternalInvestmentInMicrogons: 400_000_000n,
  reservedWithdrawableValueInMicrogons: 320_000_000n,
  notices: [
    { asset: 'Argon', amount: 50_000_000n, valueInMicrogons: 50_000_000n, maturesAtFrame: 190, eligibleNow: true },
    { asset: 'Argon', amount: 200_000_000n, valueInMicrogons: 200_000_000n, maturesAtFrame: 220, eligibleNow: false },
    { asset: 'Argonot', amount: 7_000_000n, valueInMicrogons: 70_000_000n, maturesAtFrame: 255, eligibleNow: false },
  ],
  held: { Argon: { total: 250_000_000n, eligible: 50_000_000n }, Argonot: { total: 7_000_000n, eligible: 0n } },
};

const meta = {
  title: 'Wallets/Overview',
  beforeEach: () => {
    bitcoinExpiryNotices = [];
    bitcoinRenewals = [];
  },
  render: () => ({
    components: { WalletOverlay, TransactionsOverlay, UpgradeToTreasuryOverlay },
    setup() {
      Vue.onMounted(() => {
        document.addEventListener('keydown', preventFixedPreviewKeyboard, true);
        basicEmitter.emit('openWalletOverlay', request);
      });
      Vue.onUnmounted(() => {
        document.removeEventListener('keydown', preventFixedPreviewKeyboard, true);
      });
      return {
        isInteractive,
        showTreasuryUpgrade,
        bitcoinExpiryNotices,
        bitcoinRenewals,
      };

      function preventFixedPreviewKeyboard(event: KeyboardEvent) {
        if (isInteractive.value) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    template: `
      <div class="relative h-screen w-screen overflow-hidden">
        <WalletOverlay
          :bitcoinExpiryNotices="bitcoinExpiryNotices"
          :bitcoinRenewals="bitcoinRenewals"
        />
        <TransactionsOverlay />
        <UpgradeToTreasuryOverlay v-if="showTreasuryUpgrade" />
        <div
          v-if="!isInteractive"
          data-testid="WalletOverlay.fixedPreviewGuard"
          class="pointer-events-auto fixed inset-0 z-[9999] cursor-not-allowed"
          aria-label="Wallet controls are disabled in this fixed preview"
          title="Wallet controls are disabled in this fixed preview"
        >
          <span class="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 rounded bg-slate-900 px-3 py-1.5 text-sm font-semibold text-white shadow">
            Controls are disabled in this fixed preview.
          </span>
        </div>
      </div>
    `,
  }),
} satisfies Meta<typeof WalletOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

function useScenario(
  walletType: WalletType.argon | WalletType.bitcoin,
  view?: IWalletOverlayOptions['view'],
  scenario: WalletScenario = 'defaultArgon',
  interactive = false,
) {
  setupWalletScenario(scenario);
  showTreasuryUpgrade = false;
  Object.assign(useEarnings(), { commitmentSnapshot: undefined });
  const wallets = useWallets();
  request = {
    wallet: walletType === WalletType.argon ? wallets.argonWallets.defaultArgonWallet : wallets.bitcoinWallet,
    view,
  };
  isInteractive.value = interactive;
}

async function openTokenMenu({
  moveToken,
  rightClick = false,
  rowFraction = 0.5,
}: {
  moveToken: MoveToken;
  rightClick?: boolean;
  rowFraction?: number;
}) {
  const row = await within(document.body).findByRole('button', { name: `${moveToken} actions` });
  const bounds = row.getBoundingClientRect();
  await userEvent.pointer({
    target: row,
    keys: rightClick ? '[MouseRight]' : '[MouseLeft]',
    coords: { clientX: bounds.left + bounds.width * rowFraction, clientY: bounds.top + bounds.height / 2 },
  });
}

function useEthereumMenuScenario() {
  setupWalletTransferScenario('inboundArgonOnly');
  showTreasuryUpgrade = false;
  isInteractive.value = true;
  request = { wallet: useWallets().ethereumWallets.persistedWallets[0] };
}

function useDefaultEthereumMenuScenario() {
  useEthereumMenuScenario();
  const wallets = useWallets();
  const importedWallet = wallets.ethereumWallets.persistedWallets[0];
  const coreRecord = {
    ...importedWallet.record!,
    address: getWalletKeys().coreEthereumAddress,
    name: 'Default Ethereum',
    secretKind: 'coreMnemonic' as const,
  };
  delete coreRecord.encryptedSecret;
  const coreWallet = new WalletForEthereum(coreRecord.address, undefined, coreRecord, true);
  coreWallet.data = Vue.reactive({ ...importedWallet.data, address: coreRecord.address });
  coreWallet.refresh = fn(async () => undefined);
  Object.assign(wallets.ethereumWallets, {
    coreWallet,
    persistedWallets: [coreWallet],
    length: 1,
    find: fn((recordId: number) => (recordId === coreWallet.id ? coreWallet : undefined)),
    findByAddress: fn((address: string) =>
      address.toLowerCase() === coreWallet.address.toLowerCase() ? coreWallet : undefined,
    ),
  });
  request = { wallet: coreWallet };
}

function useBitcoinWalletDetailsScenario() {
  useScenario(WalletType.argon, undefined, 'bitcoinWalletDetails', true);
}

function useBitcoinWalletGuaranteePendingScenario() {
  useScenario(WalletType.argon, undefined, 'bitcoinWalletGuaranteePending', true);
}

function useBitcoinWalletGuaranteeSubmittingScenario() {
  useScenario(WalletType.argon, undefined, 'bitcoinWalletGuaranteeSubmitting', true);
}

function useBitcoinWalletGuaranteeErrorScenario() {
  useScenario(WalletType.argon, undefined, 'bitcoinWalletGuaranteeError', true);
}

function useBitcoinReleaseWaitingScenario() {
  useScenario(WalletType.argon, undefined, 'bitcoinWalletReleaseWaiting', true);
}

function useBitcoinReleaseErrorScenario() {
  useScenario(WalletType.argon, undefined, 'bitcoinWalletReleaseError', true);
}

function useBitcoinUnattachedDepositScenario() {
  useScenario(WalletType.argon, undefined, 'bitcoinUnattachedDeposit', true);
}

async function waitForWalletOverlay() {
  await within(document.body).findByTestId('WalletOverlay');
}

export const MainWallet: Story = {
  beforeEach: () => useScenario(WalletType.argon),
  play: waitForWalletOverlay,
};

export const RecentTransactions: Story = {
  beforeEach: () => {
    useScenario(WalletType.argon, undefined, 'pendingBitcoinFunding', true);
    const funding = Object.values(getBitcoinLocks().utxoTracking.data.utxosById)[0];
    funding.satoshis = 12_345_678n;
    const bond = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.TreasuryBuyBonds,
      metadata: { bondPurchaseMicrogons: 125_000_000n },
      status: TransactionStatus.Finalized,
    });
    const anotherBond = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.TreasuryBuyBonds,
      metadata: { bondPurchaseMicrogons: 175_000_000n },
      status: TransactionStatus.Finalized,
    });
    anotherBond.tx.id = 994;
    anotherBond.tx.extrinsicHash = '0xsynthetic-second-bond';
    const failed = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.Transfer,
      metadata: {
        moveFrom: 'DefaultArgon',
        moveTo: 'External',
        externalAddress: '5SyntheticRecipient',
        assetsToMove: { ARGN: 25_000_000n, ARGNOT: 1_234_567_890_000_000n },
      },
      error: new Error('Synthetic insufficient funds.'),
    });
    failed.tx.id = 992;
    const claim = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.OperationalActivateAndClaim,
      metadata: { claimedMicrogons: 75_000_000n },
      status: TransactionStatus.Finalized,
    });
    claim.tx.id = 993;
    getTransactionTracker().data.txInfos = Vue.reactive([bond, anotherBond, failed, claim]) as ReturnType<
      typeof getTransactionTracker
    >['data']['txInfos'];
  },
  play: async () => {
    await openRecentTransactions();
    isInteractive.value = false;
  },
};

export const RecentTransactionDetails: Story = {
  beforeEach: RecentTransactions.beforeEach,
  play: async () => {
    await openRecentTransactions();
    await userEvent.click(
      await within(document.body).findByRole('row', {
        name: 'View details for Certification activated and rewards claimed',
      }),
    );
    isInteractive.value = false;
  },
};

export const UpdatingTransactionHistory: Story = {
  beforeEach: () => {
    useScenario(WalletType.argon, undefined, 'defaultArgon', true);
    Object.assign(getWalletHistoryRecovery().data, { state: 'restoring', completedCount: 18, totalCount: 40 });
    const bond = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.TreasuryBuyBonds,
      metadata: { bondPurchaseMicrogons: 125_000_000n },
      status: TransactionStatus.Finalized,
    });
    getTransactionTracker().data.txInfos = Vue.reactive([bond]) as ReturnType<
      typeof getTransactionTracker
    >['data']['txInfos'];
  },
  play: RecentTransactions.play,
};

export const EthereumTransactionDetails: Story = {
  beforeEach: async () => {
    useScenario(WalletType.argon, undefined, 'defaultArgon', true);
    const wallets = useWallets();
    const ethereum = wallets.ethereumWallets.persistedWallets[0];
    const occurredAt = new Date('2026-09-03T12:00:00Z');
    const db = await getDbPromise();
    db.walletTransfersTable.fetchAll = fn(async () => [
      {
        id: 401,
        walletAddress: wallets.defaultArgonWallet.address,
        walletName: 'argon',
        amount: 250_000_000n,
        currency: 'argon',
        otherParty: ethereum.address,
        transferType: 'ethereum',
        isInternal: false,
        extrinsicIndex: 1,
        microgonsForArgonot: 1n,
        microgonsForUsd: 1n,
        blockNumber: 2_200,
        blockHash: '0xsynthetic-ethereum-credit',
        blockTime: occurredAt,
        createdAt: occurredAt,
        updatedAt: occurredAt,
      } satisfies IWalletTransferRecord,
    ]);
    useWalletActivity().readNetworkDetails = fn(async () => ({
      links: [],
      ethereumFees: new Map(),
      argonFeeIsShared: false,
      errors: [],
    }));
  },
  play: async () => {
    await openRecentTransactions();
    await userEvent.click(await within(document.body).findByRole('row', { name: 'View details for Ethereum → Argon' }));
    isInteractive.value = false;
  },
};

export const ExpandedMiningBids: Story = {
  beforeEach: async () => {
    useScenario(WalletType.argon, undefined, 'defaultArgon', true);
    const { client, records, auction, bids, funding } = createMiningBidHistory(40);
    useWallets().argonWallets.miningBotWallet.data.address = funding;
    useWallets().argonWallets.blockWatch.subscriptionClient = client;
    const blockWatch = useWallets().argonWallets.blockWatch;
    Object.defineProperty(blockWatch, 'finalizedBlockHeader', {
      configurable: true,
      value: { ...blockWatch.finalizedBlockHeader, frameId: 405 },
    });
    const db = await getDbPromise();
    db.transactionsTable.fetchAll = fn(async () => []);
    db.observedTransactionsTable.fetchAll = fn(async () => records);
    db.cohortsTable.fetchBidHistory = fn(async () => [auction]);
    getBot().readMiningBidSnapshot = fn(async () => bids);
    getWalletHistoryRecovery().retrieveMiningBidDetails = fn(async () => undefined);
  },
  play: async () => {
    await openRecentTransactions();
    await userEvent.click(
      await within(document.body).findByRole('row', { name: 'Expand 40 transactions: Mining bids' }),
    );
    isInteractive.value = false;
  },
};

export const RetrieveMiningDetails: Story = {
  beforeEach: async () => {
    useScenario(WalletType.argon, undefined, 'defaultArgon', true);
    const { client, records, auction, bids, funding } = createMiningBidHistory();
    useWallets().argonWallets.miningBotWallet.data.address = funding;
    const blockWatch = useWallets().argonWallets.blockWatch;
    blockWatch.subscriptionClient = client;
    Object.defineProperty(blockWatch, 'finalizedBlockHeader', {
      configurable: true,
      value: { ...blockWatch.finalizedBlockHeader, frameId: 405 },
    });
    const db = await getDbPromise();
    db.transactionsTable.fetchAll = fn(async () => []);
    db.cohortsTable.fetchBidHistory = fn(async () => [auction]);
    getBot().readMiningBidSnapshot = fn(async () => bids);
    getWalletHistoryRecovery().retrieveMiningBidDetails = fn(async () => {
      db.observedTransactionsTable.fetchAll = fn(async () => records);
    });
  },
  play: async () => {
    await openRecentTransactions();
    const canvas = within(document.body);
    await userEvent.hover(await canvas.findByRole('row', { name: 'View details for Mining bids' }));
    await userEvent.click(await canvas.findByRole('button', { name: 'Retrieve transaction details' }));
    await canvas.findByText('Winning bid spend');
    isInteractive.value = false;
  },
};

async function openRecentTransactions() {
  await waitForWalletOverlay();
  await userEvent.click(await within(document.body).findByRole('button', { name: 'Transactions' }));
}

export const MainWalletWithCommitment: Story = {
  beforeEach: () => {
    useCommittedWalletScenario();
    isInteractive.value = true;
  },
  play: async () => {
    await waitForWalletOverlay();
    const canvas = within(document.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Show ARGN details' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Show ARGNOT details' }));
    isInteractive.value = false;
  },
};

export const BitcoinWalletDetails: Story = {
  beforeEach: useBitcoinWalletDetailsScenario,
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Show Bitcoin details' }));
  },
};

function useBitcoinRenewalScenario(withoutLiquid = false, urgent = false) {
  useBitcoinWalletDetailsScenario();
  const locks = getBitcoinLocks().getAllLocks();
  const lock = locks.find(lock => {
    if (lock.status !== BitcoinLockStatus.LockFunded) return false;
    if (withoutLiquid) return (lock.fissionedSatoshis ?? 0n) === 0n;
    return (lock.fissionedSatoshis ?? 0n) > 0n;
  })!;
  const financials = useFinancials();
  const currency = getCurrency();
  const previousBitcoinValue =
    currency.convertSatToMicrogon(financials.bitcoinWalletTotalSatoshis) + financials.bitcoinLiquidPendingMintMicrogons;
  currency.microgonsPer.BTC = 68_000_000_000n;

  if (withoutLiquid) locks.splice(0, locks.length, lock);

  const bitcoinWalletTotalSatoshis = locks.reduce((total, lock) => {
    if (lock.status !== BitcoinLockStatus.LockFunded) return total;
    return total + lock.fundedSatoshis - (lock.fissionedSatoshis ?? 0n);
  }, 0n);
  const bitcoinLiquidPendingMintMicrogons = withoutLiquid ? 0n : financials.bitcoinLiquidPendingMintMicrogons;
  const bitcoinValue = currency.convertSatToMicrogon(bitcoinWalletTotalSatoshis) + bitcoinLiquidPendingMintMicrogons;
  mocked(useFinancials, { partial: true }).mockReturnValue({
    ...financials,
    bitcoinWalletTotalSatoshis,
    bitcoinLiquidPendingMintMicrogons,
    savingsTotalValue: financials.savingsTotalValue - previousBitcoinValue + bitcoinValue,
  });
  let actionDueAt = Date.now() + 17 * 24 * 60 * 60_000;
  if (urgent) actionDueAt = Date.now() + 36 * 60 * 60_000;
  bitcoinExpiryNotices = createBitcoinRenewalNotices(getBitcoinLocks(), [
    {
      lock,
      actionDueAt,
    },
  ]);
}

export const BitcoinLockRenewal: Story = {
  beforeEach: () => useBitcoinRenewalScenario(),
  play: async () => {
    if (bitcoinExpiryNotices.length) {
      basicEmitter.emit('openBitcoinLockRenewalNotice', { uuid: bitcoinExpiryNotices[0].lock.uuid });
      await Vue.nextTick();
    } else {
      await userEvent.click(await within(document.body).findByRole('button', { name: 'Show Bitcoin details' }));
    }
    isInteractive.value = false;
  },
};

export const BitcoinLockRenewalWithoutLiquid: Story = {
  beforeEach: () => useBitcoinRenewalScenario(true),
  play: BitcoinLockRenewal.play,
};

export const BitcoinLockRenewalUrgent: Story = {
  beforeEach: () => useBitcoinRenewalScenario(true, true),
  play: BitcoinLockRenewal.play,
};

function useBitcoinRenewalReviewScenario(withoutLiquid = false) {
  useBitcoinRenewalScenario(withoutLiquid);
  const renewal = new BitcoinLockRenew(getBitcoinFissions(), getTransactionTracker());
  getWalletKeys().getBitcoinSigner = fn(
    async () => new BitcoinSigner(HDKey.fromMasterSeed(new Uint8Array(32).fill(1)), BitcoinNetwork.Regtest),
  );
  getAccountSecurity().authenticate = fn(async () => undefined);
  renewal.getPending = fn(() => undefined);
  renewal.submit = fn(async (_input, prepared) =>
    createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.BitcoinRequestRenewal,
      metadata: prepared!.metadata,
      status: TransactionStatus.Finalized,
    }),
  );
  const actionDueAt = bitcoinExpiryNotices[0].actionDueAt;
  renewal.prepare = fn<BitcoinLockRenew['prepare']>(async ({ lockId }) => {
    const lock = (await BitcoinLock.get(await getMainchainClient(false), lockId))!;
    return {
      lock,
      quote: {
        currentVaultClaimHeight: lock.vaultClaimHeight,
        vaultClaimHeight: lock.vaultClaimHeight + 52_560,
        openClaimHeight: lock.vaultClaimHeight + 54_000,
        psbt: new Transaction(),
        bitcoinNetworkFee: 2_000n,
        microgonsAtTargetPerBtc: lock.microgonsAtTargetPerBtc,
        redemptionAmount: lock.fissionedSatoshis > 0n ? 1_500_000n : 0n,
      },
      txFeePlusTip: 20_000n,
      canAfford: true,
      expiresAt: Date.now() + 60_000,
      renewalTermBlocks: 52_560,
      currentExpirationAt: actionDueAt + 10 * 24 * 60 * 60_000,
      actionDueAt,
      newActionDueAt: actionDueAt + 365 * 24 * 60 * 60_000,
    } as Awaited<ReturnType<BitcoinLockRenew['prepare']>>;
  });
  Object.assign(getBitcoinTransactionOperations(), { bitcoinLockRenew: renewal });
}

async function openBitcoinRenewalReview() {
  const body = within(document.body);
  await userEvent.click(await body.findByRole('button', { name: /in Bitcoin at risk/ }));
}

export const BitcoinRenewalReview: Story = {
  beforeEach: () => useBitcoinRenewalReviewScenario(),
  play: async () => {
    await openBitcoinRenewalReview();
    await within(document.body).findByText('Cost of Renewal');
    isInteractive.value = false;
  },
};

export const BitcoinRenewalReviewWithoutLiquid: Story = {
  beforeEach: () => useBitcoinRenewalReviewScenario(true),
  play: BitcoinRenewalReview.play,
};

export const BitcoinRenewalReviewLoading: Story = {
  beforeEach: () => {
    useBitcoinRenewalReviewScenario();
    spyOn(getBitcoinTransactionOperations().bitcoinLockRenew, 'prepare').mockImplementation(
      () => new Promise(() => undefined),
    );
  },
  play: async () => {
    await openBitcoinRenewalReview();
    await within(document.body).findByText('Loading renewal fees...');
    isInteractive.value = false;
  },
};

export const BitcoinRenewalReviewUnavailable: Story = {
  beforeEach: () => {
    useBitcoinRenewalReviewScenario();
    spyOn(getBitcoinTransactionOperations().bitcoinLockRenew, 'prepare').mockRejectedValue(
      new Error('Unable to reach the network. Try again.'),
    );
  },
  play: async () => {
    await openBitcoinRenewalReview();
    await within(document.body).findByText('Unable to load renewal terms');
    isInteractive.value = false;
  },
};

export const BitcoinRenewalInProgress: Story = {
  beforeEach: () => {
    useBitcoinRenewalReviewScenario(true);
    setPendingBitcoinRenewal(getBitcoinLocks(), bitcoinExpiryNotices[0].lock);
    bitcoinRenewals = getBitcoinRenewals(getBitcoinLocks(), getTransactionTracker());
    bitcoinExpiryNotices = [];
  },
  play: BitcoinLockRenewal.play,
};

export const BitcoinRenewalProgressDetails: Story = {
  beforeEach: BitcoinRenewalInProgress.beforeEach,
  play: async () => {
    const body = within(document.body);
    await userEvent.click(await body.findByRole('button', { name: 'Show Bitcoin details' }));
    await userEvent.click(await body.findByTestId('WalletViewMain.bitcoinRenewal'));
    await body.findByText('Waiting for cosigner');
    isInteractive.value = false;
  },
};

export const BitcoinWalletHistoricalChannel: Story = {
  name: 'Bitcoin wallet with historical channel',
  beforeEach: () => {
    useBitcoinWalletDetailsScenario();
    getBitcoinLocks().getAllLocks()[1].removalReason = 'expired';
  },
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Show Bitcoin details' }));
    isInteractive.value = false;
  },
};

export const FundedBitcoinConnector: Story = {
  name: 'Funded Bitcoin connector receive',
  beforeEach: useBitcoinConnectorReceiveScenario,
  play: async () => {
    const connector = document.querySelector<HTMLElement>('[data-wallet-connector-id="bitcoin"]');
    if (!connector) throw new Error('Bitcoin connector was not rendered');

    await userEvent.click(within(connector).getByText('Bitcoin', { exact: true }));
    isInteractive.value = false;
  },
};

function useBitcoinConnectorReceiveScenario() {
  useBitcoinWalletDetailsScenario();
  getConfig().upstreamOperator = { name: 'Testing', vaultId: 101 };
  const reservationExpiresAt = Date.now() + (12 * 60 + 27) * 60_000;
  getBitcoinLocks().getSecuritizationHoldExpirationTime = fn(() => reservationExpiresAt);
  useWallets().bitcoinWallet.getChannelFundingAddress = lock =>
    getBitcoinLocks().formatP2wshAddress(lock.scriptDetails!.p2wshScriptHashHex);
}

export const UpdateGuaranteePending: Story = {
  beforeEach: useBitcoinWalletGuaranteePendingScenario,
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(await canvas.findByRole('button', { name: 'Show Bitcoin details' }));
    const channelRow = canvas.getAllByRole('button', { name: /Channel/ })[0];
    await userEvent.click(channelRow);
  },
};

export const UpdatingGuarantee: Story = {
  beforeEach: useBitcoinWalletGuaranteeSubmittingScenario,
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(await canvas.findByRole('button', { name: 'Show Bitcoin details' }));
    await userEvent.click(canvas.getAllByRole('button', { name: /Channel/ })[0]);
    const guaranteeOverlay = await canvas.findByTestId('ConnectorChannel');
    const amount = within(guaranteeOverlay).getByTestId('input-number');
    await userEvent.click(amount);
    await userEvent.keyboard('{Control>}a{/Control}600');
    await userEvent.click(within(guaranteeOverlay).getByRole('button', { name: 'Update Cosigner Guarantee' }));
    await new Promise(resolve => setTimeout(resolve, 350));
  },
};

export const UpdateGuaranteeError: Story = {
  beforeEach: useBitcoinWalletGuaranteeErrorScenario,
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(await canvas.findByRole('button', { name: 'Show Bitcoin details' }));
    await userEvent.click(canvas.getAllByRole('button', { name: /Channel/ })[0]);
    const guaranteeOverlay = await canvas.findByTestId('ConnectorChannel');
    const amount = within(guaranteeOverlay).getByTestId('input-number');
    await userEvent.click(amount);
    await userEvent.keyboard('{Control>}a{/Control}600');
    await userEvent.click(within(guaranteeOverlay).getByRole('button', { name: 'Update Cosigner Guarantee' }));
    await within(guaranteeOverlay).findByText('Unable to update Bitcoin cosigner guarantee.');
  },
};

export const TreasuryAddEthereumWalletGuide: Story = {
  beforeEach: () => {
    useScenario(WalletType.argon);
    const wallets = useWallets();
    wallets.ethereumWallets.persistedWallets.splice(0);
    getConfig().hasExtensionTreasury = true;
    const controller = useCertificationController();
    controller.chainProgress.hasOperationalAccount = true;
    controller.chainProgress.hasTreasuryUniswapTransfer = false;
    controller.activeGuideId = OperationalStepId.TreasuryTransfer;
  },
};

export const EthereumMenu: Story = {
  beforeEach: useEthereumMenuScenario,
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Ethereum Treasury options' }));
    await canvas.findByRole('menuitem', { name: 'Uniswap Market for ARGNOT' });
    isInteractive.value = false;
  },
};

export const DefaultEthereumMenu: Story = {
  beforeEach: useDefaultEthereumMenuScenario,
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Default Ethereum options' }));
    isInteractive.value = false;
  },
};

export const DefaultEthereumPrivateKeyShown: Story = {
  beforeEach: useDefaultEthereumMenuScenario,
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Default Ethereum options' }));
    await userEvent.click(canvas.getByRole('menuitem', { name: 'Export Private Key' }));
    await userEvent.click(await canvas.findByRole('button', { name: 'Show' }));
    isInteractive.value = false;
  },
};

export const RenameEthereumWallet: Story = {
  beforeEach: useEthereumMenuScenario,
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Ethereum Treasury options' }));
    await userEvent.click(canvas.getByRole('menuitem', { name: 'Rename' }));
    isInteractive.value = false;
  },
};

export const RemoveEthereumWallet: Story = {
  beforeEach: useEthereumMenuScenario,
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Ethereum Treasury options' }));
    await userEvent.click(canvas.getByRole('menuitem', { name: 'Remove' }));
    isInteractive.value = false;
  },
};

export const TreasuryTransferPendingGuide: Story = {
  beforeEach: () => {
    const scenario = setupWalletTransferScenario('existingInbound');
    showTreasuryUpgrade = false;
    isInteractive.value = false;
    request = { wallet: useWallets().argonWallets.defaultArgonWallet };
    getConfig().hasExtensionTreasury = true;
    const controller = useCertificationController();
    controller.chainProgress.hasOperationalAccount = true;
    controller.chainProgress.hasTreasuryUniswapTransfer = false;
    controller.activeGuideId = OperationalStepId.TreasuryTransfer;
    return scenario.cleanup;
  },
};

function useBitcoinReceiveGuideScenario(scenario: WalletScenario = 'defaultArgon') {
  useScenario(WalletType.argon, undefined, scenario, true);
  const config = getConfig();
  config.hasExtensionTreasury = true;
  config.upstreamOperator = { name: 'Testing', vaultId: 7 };
  const vaults = getVaults();
  vaults.vaultsById[7] = createScenarioVault({ vaultId: 7 });
  vaults.refreshVault = fn(async (vaultId: number) => vaults.vaultsById[vaultId]);
  Object.assign(getBitcoinLocks(), {
    getLockableBitcoinCapacity: fn(async () => ({
      availableSatoshis: 1_000_000n,
      availableLiquidityMicrogons: 600_000_000n,
      vaultCapacitySatoshis: 1_000_000n,
      vaultCapacityLiquidityMicrogons: 600_000_000n,
    })),
  });
  Object.assign(getBitcoinTransactionOperations(), {
    bitcoinLockCreate: {
      preview: fn(async () => ({
        canAfford: true,
        requiredWalletBalanceMicrogons: 125_000n,
        securityFee: 0n,
        txFeePlusTip: 125_000n,
      })),
    },
  });
  const controller = useCertificationController();
  controller.chainProgress.hasOperationalAccount = true;
  controller.chainProgress.hasBitcoinLock = false;
  controller.activeGuideId = OperationalStepId.LiquidLock;
}

async function openBitcoinReceiveConnector(vaultId?: number, openGuide = true) {
  await waitForWalletOverlay();
  const connector = document.querySelector<HTMLElement>('[data-wallet-connector-id="bitcoin"]');
  if (!connector) throw new Error('Bitcoin connector was not rendered');
  await userEvent.click(within(connector).getByText('Bitcoin', { exact: true }));
  await within(document.body).findByTestId('ConnectorChannel');
  if (vaultId !== undefined) {
    await userEvent.click(within(document.body).getByTestId(`ConnectorChannel.selectVault-${vaultId}`));
  }
  if (openGuide) await showBitcoinGuide();
  else isInteractive.value = false;
}

async function showBitcoinGuide() {
  await userEvent.click(await within(document.body).findByRole('button', { name: 'Task guidance' }));
  isInteractive.value = false;
}

export const BitcoinReceiveGuide: Story = {
  beforeEach: () => useBitcoinReceiveGuideScenario(),
  play: async () => {
    await waitForWalletOverlay();
    await showBitcoinGuide();
  },
};

export const BitcoinReceivePersonalAddressGuide: Story = {
  beforeEach: () => {
    useBitcoinReceiveGuideScenario();
    getMyVault().data.createdVault = createScenarioVault({ vaultId: 8 });
  },
  play: () => openBitcoinReceiveConnector(8),
};

export const BitcoinReceiveProgressGuide: Story = {
  beforeEach: () => useBitcoinReceiveGuideScenario('pendingBitcoinFunding'),
  play: async () => {
    await waitForWalletOverlay();
    isInteractive.value = false;
  },
};

export const BitcoinReceiveLoadErrorGuide: Story = {
  beforeEach: () => {
    useBitcoinReceiveGuideScenario();
    useWallets().bitcoinWallet.loadChannels = fn(async () => {
      throw new Error('Unable to load Bitcoin receive options.');
    });
  },
  play: () => openBitcoinReceiveConnector(),
};

export const BitcoinFundingConfirmedGuide: Story = {
  beforeEach: () => {
    useScenario(WalletType.argon, undefined, 'bitcoinSend', true);
    getConfig().hasExtensionTreasury = true;
    const controller = useCertificationController();
    controller.chainProgress.hasOperationalAccount = true;
    controller.chainProgress.hasBitcoinLock = false;
    controller.activeGuideId = OperationalStepId.LiquidLock;
  },
  play: async () => {
    await waitForWalletOverlay();
    await showBitcoinGuide();
  },
};

export const BitcoinConnector: Story = {
  beforeEach: () => useScenario(WalletType.argon, undefined, 'defaultArgon', true),
  play: async () => {
    await waitForWalletOverlay();
    await userEvent.click(await within(document.body).findByText('Create Channel', { exact: true }));
    isInteractive.value = false;
  },
};

export const TransactionsPending: Story = {
  beforeEach: () => {
    useScenario(WalletType.argon, undefined, 'pendingBitcoinFunding', true);
    const pending = createScenarioTransactionInfo({ extrinsicType: ExtrinsicType.TreasuryBuyBonds, metadata: {} });
    const failed = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.Transfer,
      metadata: {},
      error: new Error('Synthetic insufficient funds.'),
    });
    failed.tx.id = 992;
    getTransactionTracker().data.txInfos = Vue.reactive([pending, failed]) as ReturnType<
      typeof getTransactionTracker
    >['data']['txInfos'];
  },
  play: async () => {
    await userEvent.click(await within(document.body).findByRole('button', { name: /Open transaction tracker:/ }));
    isInteractive.value = false;
  },
};

export const BitcoinChannelFundingPending: Story = {
  beforeEach: () => useScenario(WalletType.argon, undefined, 'pendingBitcoinFunding', true),
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(await canvas.findByRole('button', { name: /Open transaction tracker:/ }));
  },
};

export const BitcoinPendingOutbound: Story = {
  beforeEach: useBitcoinReleaseWaitingScenario,
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(await canvas.findByRole('button', { name: 'Show Bitcoin details' }));
  },
};

export const BitcoinPendingOutboundError: Story = {
  beforeEach: useBitcoinReleaseErrorScenario,
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(await canvas.findByRole('button', { name: 'Show Bitcoin details' }));
    await userEvent.click(canvas.getByTestId('WalletViewMain.bitcoinSend'));
    await canvas.findByText('Unable to broadcast this Bitcoin transaction.');
  },
};

export const BitcoinUnattachedDeposit: Story = {
  beforeEach: () => {
    useBitcoinUnattachedDepositScenario();
    const locks = getBitcoinLocks();
    const records = locks.utxoTracking.getUtxosForLock(101);
    const orphan = records.find(record => record.status === BitcoinUtxoStatus.Orphaned)!;
    const waiting = {
      ...orphan,
      id: 203,
      vout: 2,
      satoshis: 50_000n,
      isOnArgonChain: false,
      activeReleaseId: 'synthetic-waiting-return',
    };
    const failed = { ...orphan, id: 204, vout: 3, isOnArgonChain: false };
    const returned = { ...orphan, id: 205, vout: 4, spendStatus: BitcoinUtxoSpendStatus.Spent };
    const spent = { ...orphan, id: 206, vout: 5, spendStatus: BitcoinUtxoSpendStatus.Spent };
    locks.utxoTracking.load([...records, waiting, failed, returned, spent]);
    const release = createBitcoinRelease({
      id: waiting.activeReleaseId,
      kind: BitcoinReleaseKind.Cooperative,
      lockId: waiting.lockId,
      inputUtxoIds: [waiting.id],
      status: BitcoinReleaseStatus.WaitingForVaultCosign,
    });
    locks.releases.data.releasesById[release.id] = release;

    const failedRelease = createBitcoinRelease({
      id: 'synthetic-failed-return',
      kind: BitcoinReleaseKind.Cooperative,
      lockId: failed.lockId,
      inputUtxoIds: [failed.id],
      status: BitcoinReleaseStatus.Failed,
      statusError: 'The vault declined this cooperative return.',
    });
    locks.releases.data.releasesById[failedRelease.id] = failedRelease;

    const completedRelease = createBitcoinRelease({
      id: 'synthetic-archived-return',
      kind: BitcoinReleaseKind.Orphan,
      lockId: returned.lockId,
      inputUtxoIds: [returned.id],
      status: BitcoinReleaseStatus.Complete,
    });
    locks.releases.data.releasesById[completedRelease.id] = completedRelease;
  },
  play: waitForWalletOverlay,
};

export const BitcoinUnattachedDepositList: Story = {
  beforeEach: BitcoinUnattachedDeposit.beforeEach,
  play: async () => {
    await userEvent.click(await within(document.body).findByTestId('WalletViewMain.unattachedBitcoinDeposit'));
    isInteractive.value = false;
  },
};

export const BitcoinUnattachedDepositListEmpty: Story = {
  beforeEach: () => {
    useBitcoinUnattachedDepositScenario();
    getBitcoinLocks().utxoTracking.load([]);
  },
  play: async () => {
    await openTokenMenu({ moveToken: MoveToken.BTC });
    await userEvent.click(await within(document.body).findByRole('menuitem', { name: 'Find missing deposits' }));
    isInteractive.value = false;
  },
};

export const BitcoinUnattachedDepositReturn: Story = {
  beforeEach: useBitcoinUnattachedDepositScenario,
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(await canvas.findByTestId('WalletViewMain.unattachedBitcoinDeposit'));
  },
};

export const BitcoinUnattachedDepositWaiting: Story = {
  beforeEach: () => {
    useBitcoinUnattachedDepositScenario();
    const record = getBitcoinLocks().utxoTracking.getUtxoRecordById(202)!;
    record.isOnArgonChain = false;
    mocked(getMainchainClient).mockResolvedValue({
      query: {
        bitcoinUtxos: {
          synchedBitcoinBlock: fn(async () => ({ blockHeight: 250_020, blockHash: `0x${'34'.repeat(32)}` })),
        },
      },
    } as never);
    request.view = { type: 'unattachedBitcoin', recordId: record.id };
    isInteractive.value = false;
  },
  play: waitForWalletOverlay,
};

export const BitcoinUnattachedDepositReturned: Story = {
  beforeEach: () => {
    useBitcoinUnattachedDepositScenario();
    const locks = getBitcoinLocks();
    const record = locks.utxoTracking
      .getUtxosForLock(101)
      .find(record => record.status === BitcoinUtxoStatus.Orphaned)!;
    record.spendStatus = BitcoinUtxoSpendStatus.Spent;
    const release = createBitcoinRelease({
      id: 'synthetic-complete-return',
      kind: BitcoinReleaseKind.Cooperative,
      lockId: record.lockId,
      inputUtxoIds: [record.id],
      status: BitcoinReleaseStatus.Complete,
      bitcoinTxid: `0x${'57'.repeat(32)}`,
    });
    locks.releases.data.releasesById[release.id] = release;
    request.view = { type: 'unattachedBitcoin', recordId: record.id };
    isInteractive.value = false;
  },
  play: waitForWalletOverlay,
};

export const SendTokens: Story = {
  beforeEach: () => useScenario(WalletType.argon, 'send'),
  play: waitForWalletOverlay,
};

function useCommittedWalletScenario(view?: IWalletOverlayOptions['view']) {
  useScenario(WalletType.argon, view, 'defaultArgon', view === 'send');
  getMiningFrames().currentFrameId = sendCommitmentSnapshot.frameId;
  Object.assign(useEarnings(), { commitmentSnapshot: sendCommitmentSnapshot });
  const wallet = useWallets().defaultArgonWallet;
  Object.assign(wallet, {
    availableMicrogons: 100_000_000n,
    reservedMicrogons: 250_000_000n,
    totalMicrogons: 350_000_000n,
    availableMicronots: 5_000_000n,
    reservedMicronots: 7_000_000n,
    totalMicronots: 12_000_000n,
  });
  const financials = useFinancials();
  const currency = getCurrency();
  Object.assign(financials, {
    walletWithdrawalBalances: { microgons: 250_000_000n, micronots: 7_000_000n },
    savingsTotalValue:
      wallet.totalMicrogons +
      currency.convertMicronotTo(wallet.totalMicronots, UnitOfMeasurement.Microgon) +
      financials.bitcoinLiquidPendingMintMicrogons +
      currency.convertSatToMicrogon(financials.bitcoinWalletTotalSatoshis),
  });
  useWallets().ethereumWallets.find(41)!.data.otherTokens = [
    {
      symbol: 'ETH',
      decimals: 18,
      address: null,
      chain: 'ethereum',
      unitOfMeasurement: UnitOfMeasurement.ETH,
      value: 3n * 10n ** 18n,
    },
  ];
}

export const SendWithWithdrawals: Story = {
  beforeEach: () => useCommittedWalletScenario('send'),
  play: async () => {
    await waitForWalletOverlay();
    const amount = within(within(document.body).getByTestId('WalletViewSend.amount')).getByTestId('input-number');
    await userEvent.clear(amount);
    await userEvent.type(amount, '50');
    await userEvent.click(within(document.body).getByTestId('WalletViewSend.unavailable'));
    isInteractive.value = false;
  },
};

export const ManageWithdrawalsFromSend: Story = {
  beforeEach: () => useCommittedWalletScenario('send'),
  play: async () => {
    await waitForWalletOverlay();
    const canvas = within(document.body);
    const amount = within(canvas.getByTestId('WalletViewSend.amount')).getByTestId('input-number');
    await userEvent.clear(amount);
    await userEvent.type(amount, '50');
    await userEvent.click(canvas.getByTestId('WalletViewSend.requestWithdrawal'));
    const withdrawalAmount = within(canvas.getByTestId('WalletViewWithdrawals.amount')).getByTestId('input-number');
    await userEvent.clear(withdrawalAmount);
    await userEvent.type(withdrawalAmount, '20');
    await userEvent.hover(canvas.getByRole('button', { name: 'View release schedule' }));
    isInteractive.value = false;
  },
};

export const ManageWithdrawalsProcessing: Story = {
  beforeEach: () => {
    useCommittedWalletScenario({ type: 'withdrawals', asset: 'Argon' });
    const info = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.AccountCommitmentRequestWithdrawable,
      metadata: { asset: 'Argon', amount: 20_000_000n },
      progress: { progressPct: 45, confirmations: 2, expectedConfirmations: 4 },
    });
    info.tx.accountAddress = useWallets().defaultArgonWallet.address;
    info.createPostProcessor();
    getTransactionTracker().data.txInfos.push(info);
  },
  play: waitForWalletOverlay,
};

export const ManageWithdrawalsReinvest: Story = {
  beforeEach: () => useCommittedWalletScenario('send'),
  play: async () => {
    await waitForWalletOverlay();
    const canvas = within(document.body);
    const sendAmount = within(canvas.getByTestId('WalletViewSend.amount')).getByTestId('input-number');
    await userEvent.clear(sendAmount);
    await userEvent.type(sendAmount, '50');
    await userEvent.click(canvas.getByTestId('WalletViewSend.requestWithdrawal'));
    await userEvent.click(canvas.getByRole('tab', { name: 'Reinvest' }));
    const reinvestAmount = within(canvas.getByTestId('WalletViewWithdrawals.amount')).getByTestId('input-number');
    await userEvent.clear(reinvestAmount);
    await userEvent.type(reinvestAmount, '200');
    isInteractive.value = false;
  },
};

export const SendBitcoinFromChannels: Story = {
  beforeEach: () => useScenario(WalletType.argon, 'send', 'bitcoinSend', true),
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(canvas.getByTestId('WalletViewSend.token'));
    await userEvent.click(canvas.getByTestId('BTC'));
    const amount = within(canvas.getByTestId('WalletViewSend.amount')).getByTestId('input-number');
    await userEvent.clear(amount);
    await userEvent.type(amount, '0.025');
    await userEvent.type(
      canvas.getByTestId('WalletTransferForm.destinationAddress'),
      'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
    );
  },
};

export const ReceiveTokens: Story = {
  beforeEach: () => {
    useScenario(WalletType.argon, 'receive');
    useWallets().defaultArgonWallet.address = encodeAddress(new Uint8Array(32).fill(1));
  },
  play: waitForWalletOverlay,
};

export const PrivateKey: Story = {
  beforeEach: () => useScenario(WalletType.argon, 'privateKey', 'defaultArgon', true),
  play: async () => {
    const canvas = within(document.body);

    await userEvent.click(await canvas.findByRole('button', { name: 'Show' }));
  },
};

export const DisconnectEthereumWallet = {
  render: () => ({
    components: { ConnectorDisconnectOverlay },
    template: '<ConnectorDisconnectOverlay />',
  }),
  beforeEach: () => {
    setupWalletScenario('defaultArgon');
    mocked(createEthereumClient, { partial: true }).mockReturnValue({
      estimateWalletMove: async ({ wallet, destination }) => {
        const destinationAddress = destination && getAddress(destination.address);
        const gas = 21_000n;
        const maxFeePerGas = 1_000_000_000n;
        const balanceWei = wallet.id === 41 ? 10_000_000_000_000_000n : 0n;
        const feeEstimateWei = balanceWei ? gas * maxFeePerGas : 0n;
        const remainingTokens = balanceWei
          ? []
          : [
              {
                symbol: 'USDC',
                unitOfMeasurement: UnitOfMeasurement.USDC,
                decimals: 6,
                chain: 'ethereum' as const,
                address: getAddress('0x3333333333333333333333333333333333333333'),
                value: 2_500_000n,
              },
            ];
        return {
          chainId: 1,
          sourceAddress: getAddress(wallet.address),
          destinationAddress,
          expiresAt: Date.now() + 60_000,
          balanceWei,
          feeEstimateWei,
          maxFeePerGas,
          maxPriorityFeePerGas: maxFeePerGas,
          needsDestination: balanceWei > 0n && !destinationAddress,
          remainingTokens,
          tokens: [
            {
              symbol: 'ETH',
              unitOfMeasurement: UnitOfMeasurement.ETH,
              decimals: 18,
              chain: 'ethereum',
              address: null,
              value: balanceWei,
            },
            ...remainingTokens,
          ],
          transfers:
            destinationAddress && balanceWei
              ? [{ to: destinationAddress, data: '0x', value: balanceWei - feeEstimateWei, gas }]
              : [],
        };
      },
    });
  },
  play: async () => {
    basicEmitter.emit('openWalletDisconnectOverlay', { wallet: useWallets().ethereumWallets.find(41)! });
    await within(document.body).findByRole('button', { name: 'Move funds and disconnect' });
  },
} satisfies Story;
