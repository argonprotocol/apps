import { emptyCollectAmounts, MoveFrom, MoveTo, NetworkConfig } from '@argonprotocol/apps-core';
import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { fn, mocked, userEvent, within } from 'storybook/test';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import {
  ExtrinsicType,
  type ITransactionRecord,
  TransactionStatus,
} from '../../../src-vue/interfaces/ITransactionRecord.ts';
import {
  TransactionHistorySource,
  TransactionHistoryStatus,
} from '../../../src-vue/lib/db/TransactionStatusHistoryTable.ts';
import TransactionsOverlay from '../../../src-vue/overlays/TransactionsOverlay.vue';
import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import { getDbPromise } from '../../../src-vue/stores/helpers/dbPromise.ts';
import { getWalletHistoryRecovery, useWallets } from '../../../src-vue/stores/wallets.ts';
import type { IWalletReceipt } from '../../../src-vue/lib/db/WalletReceiptsTable.ts';
import { setupWalletScenario } from '../../scenarios/setupWalletScenario.ts';
import { createScenarioTransactionInfo } from '../../scenarios/setupBitcoinOverlayScenario.ts';
import { getTransactionTracker } from '../../../src-vue/stores/transactions.ts';
import type { IAllocationChangeLeg, ITransactionMoveMetadata } from '../../../src-vue/lib/txs/Balance.transfer.ts';
import { createMiningBidHistory } from '../../scenarios/createMiningBidHistory.ts';

const meta = {
  title: 'System/Transactions',
  component: TransactionsOverlay,
  render: () => ({
    components: { TransactionsOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openTransactionsOverlay'));
    },
    template: `
      <div class="relative h-screen w-screen overflow-hidden">
        <TransactionsOverlay />
        <div
          data-testid="TransactionsOverlay.fixedPreviewGuard"
          class="fixed inset-0 z-[999] cursor-not-allowed"
          aria-label="Transaction controls are disabled in this fixed preview"
          title="Transaction controls are disabled in this fixed preview"
        />
      </div>
    `,
  }),
  play: async () => {
    await within(document.body).findByRole('heading', { name: 'Transactions' });
  },
} satisfies Meta<typeof TransactionsOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

function setupTransactionHistoryScenario() {
  setupAppScenario({ selectedTab: TopTab.Home });
  const wallets = useWallets();
  wallets.on = fn(() => fn());

  const transactions = [
    createTransaction(1, ExtrinsicType.BitcoinResecuritize, {
      bitcoin: {
        lockId: 2,
        vaultId: 1,
        securitizedSatoshis: 709_140n,
        microgonsAtTargetPerBtc: 113_207_547_169n,
        securityFee: 29_193_414n,
      },
    }),
    createTransaction(2, ExtrinsicType.BitcoinRequestRelease, {
      lockId: 2,
      toScriptPubkey: '0014prior',
      bitcoinNetworkFee: 1_000n,
    }),
    createTransaction(3, ExtrinsicType.BitcoinRequestRelease, {
      lockId: 3,
      toScriptPubkey: '0014current',
      bitcoinNetworkFee: 1_000n,
      redemptionAmount: 16_500_000n,
    }),
    createTransaction(4, ExtrinsicType.BitcoinRatchet, {
      lockId: 4,
      addedSecuritizationMicrogons: 12_500_000n,
    }),
    createTransaction(5, ExtrinsicType.BitcoinRatchet, {
      liquidId: 5,
      fissionIds: [10],
      resecuritizedLockIds: [],
    }),
    createTransaction(6, ExtrinsicType.TreasuryReleaseBondLot, {
      bondLotId: 6,
      releasedBondMicrogons: 45_000_000n,
    }),
    createTransaction(7, ExtrinsicType.OperationalSetProfileName, { operatorName: 'Atlas' }),
    createTransaction(8, ExtrinsicType.OperationalClaimRewards, {
      amount: 12_000_000n,
      claimAccount: 'argon',
    }),
    createTransaction(9, ExtrinsicType.OperationalActivateAndClaim, {
      rewardAccount: 'argon',
      vaultLockMicrogons: 100_000_000n,
      rewardMicrogons: 50_000_000n,
      claimedMicrogons: 50_000_000n,
    }),
    createTransaction(10, ExtrinsicType.CrosschainTransferRegisterMintingAuthority, {
      actionType: 'registerMintingAuthority',
      authorityIndex: 1,
      destinationSigningKey: '0x01',
      microgonCollateral: 10_000_000n,
      micronotCollateral: 2_000_000n,
    }),
  ];

  const collected = createTransaction(11, ExtrinsicType.EarningsCollect, {});
  collected.blockExtrinsicEventsJson = [
    {
      section: 'treasuryPositions',
      method: 'Collected',
      data: {
        account: collected.accountAddress,
        recipient: collected.accountAddress,
        amounts: {
          ...emptyCollectAmounts(),
          bondEarnings: 12_000_000n,
          miningEarnings: 6_000_000n,
          miningMicronots: 125_000n,
        },
      },
    },
  ];
  transactions.push(collected);

  mocked(getDbPromise).mockReturnValue(
    Promise.resolve({
      walletTransfersTable: { fetchAll: fn(async () => []) },
      cohortsTable: { fetchBidHistory: fn(async () => []) },
      observedTransactionsTable: { fetchAll: fn(async () => []) },
      transactionsTable: {
        fetchAll: fn(async () => transactions),
        terminalStatusRevision: 0,
        fetchStatusHistory: fn(async () => []),
      },
      vaultRevenueEventsTable: { fetchAll: fn(async () => []), revision: 0 },
    }) as unknown as ReturnType<typeof getDbPromise>,
  );
}

export const CurrentAndPriorRecords: Story = { beforeEach: setupTransactionHistoryScenario };

export const MiningAuctions: Story = {
  beforeEach: async () => {
    setupTransactionHistoryScenario();
    const { client, records, auction } = createMiningBidHistory();
    const blockWatch = useWallets().argonWallets.blockWatch;
    blockWatch.subscriptionClient = client;
    Object.defineProperty(blockWatch, 'finalizedBlockHeader', {
      configurable: true,
      value: { ...blockWatch.finalizedBlockHeader, frameId: 405 },
    });
    const db = await getDbPromise();
    db.transactionsTable.fetchAll = fn(async () => []);
    db.observedTransactionsTable.fetchAll = fn(async () => records);
    db.cohortsTable.fetchBidHistory = fn(async () => [
      auction,
      {
        ...auction,
        id: 405,
        firstTick: auction.firstTick! + NetworkConfig.rewardTicksPerFrame,
        firstBlockNumber: auction.lastBlockNumber! + 1,
        lastBlockNumber: auction.lastBlockNumber! + 100,
        seatCountWon: 0,
        microgonsBidPerSeat: 0n,
        transactionFeesTotal: 2_400n,
      },
    ]);
  },
  play: async () => {
    const canvas = within(document.body);
    const guard = canvas.getByTestId('TransactionsOverlay.fixedPreviewGuard');
    guard.style.pointerEvents = 'none';
    await userEvent.click(await canvas.findByRole('row', { name: 'Expand 4 transactions: Mining bids' }));
    guard.style.pointerEvents = '';
  },
};

export const GroupedMiningSetup: Story = {
  beforeEach: async () => {
    setupAppScenario({ selectedTab: TopTab.Home });
    const db = await getDbPromise();
    const registration = createTransaction(1, ExtrinsicType.MiningBidProxySetup, { phase: 'register' });
    const link = createTransaction(2, ExtrinsicType.AccountSecurityLinkFeeWallets, {
      group: '5SyntheticDefault',
      feeWallets: ['5SyntheticFeeWallet'],
    });
    const funding = createTransaction(3, ExtrinsicType.MiningBidProxySetup, { phase: 'fund' });
    registration.followOnTxId = link.id;
    link.followOnTxId = funding.id;
    db.transactionsTable.fetchAll = fn(async () => [registration, link, funding]);
  },
  play: async () => {
    const canvas = within(document.body);
    const guard = canvas.getByTestId('TransactionsOverlay.fixedPreviewGuard');
    guard.style.pointerEvents = 'none';
    await userEvent.click(await canvas.findByRole('row', { name: 'Expand 3 transactions: Mining set up' }));
    guard.style.pointerEvents = '';
  },
};

export const PendingAndAttention: Story = {
  beforeEach: () => {
    setupWalletScenario('pendingBitcoinFunding');
    const pending = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.TreasuryBuyBonds,
      metadata: { bondPurchaseMicrogons: 75_123_456n },
    });
    const preparation = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.MiningBidProxySetup,
      metadata: { phase: 'register' },
      status: TransactionStatus.Finalized,
    });
    preparation.tx.id = 992;
    const failed = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.MiningBidProxySetup,
      metadata: { phase: 'fund' },
      error: new Error('Synthetic insufficient funds.'),
    });
    failed.tx.id = 993;
    preparation.tx.followOnTxId = failed.tx.id;
    getTransactionTracker().data.txInfos = Vue.reactive([pending, preparation, failed]) as ReturnType<
      typeof getTransactionTracker
    >['data']['txInfos'];
  },
  play: async () => {
    const canvas = within(document.body);
    const guard = canvas.getByTestId('TransactionsOverlay.fixedPreviewGuard');
    guard.style.pointerEvents = 'none';
    await userEvent.hover(await canvas.findByRole('row', { name: 'Expand 2 transactions: Set up mining' }));
    await canvas.findByRole('button', { name: 'Mark Seen' });
    guard.style.pointerEvents = '';
  },
};

export const RestoringHistory: Story = {
  beforeEach: async () => {
    setupTransactionHistoryScenario();
    Object.assign(getWalletHistoryRecovery().data, {
      state: 'restoring',
      completedCount: 18,
      totalCount: 40,
      throughBlock: 2_200,
      targetBlock: 2_250,
    });
    const pending = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.TreasuryBuyBonds,
      metadata: { bondPurchaseMicrogons: 75_000_000n },
    });
    getTransactionTracker().data.txInfos = Vue.reactive([pending]) as ReturnType<
      typeof getTransactionTracker
    >['data']['txInfos'];

    const db = await getDbPromise();
    const records = await db.transactionsTable.fetchAll();
    const legs: IAllocationChangeLeg[] = [{ ARGN: 25_000_000n }, { ARGNOT: 50_000_000n }].map(assetsToMove => ({
      moveFrom: MoveFrom.DefaultArgon,
      moveTo: MoveTo.MiningBot,
      assetsToMove,
    }));
    for (const [index, leg] of legs.entries()) {
      records.push(
        createTransaction(20 + index, ExtrinsicType.Transfer, {
          ...leg,
          allocationChange: {
            id: 'synthetic-capital-change',
            legIndex: index,
            targetMicrogons: 25_000_000n,
            targetMicronots: 50_000_000n,
            legs,
          },
        } satisfies ITransactionMoveMetadata),
      );
    }
  },
};

export const FailedAndReplacedDetails: Story = {
  beforeEach: async () => {
    setupTransactionHistoryScenario();
    const db = await getDbPromise();
    const records = await db.transactionsTable.fetchAll();
    const failed = createTransaction(12, ExtrinsicType.Transfer, {
      moveFrom: 'DefaultArgon',
      moveTo: 'External',
      externalAddress: '5SyntheticRecipient',
      assetsToMove: { ARGN: 25_000_000n },
    });
    failed.isFinalized = false;
    failed.status = TransactionStatus.TimedOutWaitingForBlock;
    failed.submissionErrorJson = { message: 'The first attempt expired before inclusion.' };
    failed.followOnTxId = 13;
    delete failed.blockHash;
    delete failed.blockHeight;
    delete failed.blockExtrinsicIndex;
    delete failed.txFeePlusTip;
    const replacement = createTransaction(13, ExtrinsicType.Transfer, failed.metadataJson);
    records.push(failed, replacement);
    db.transactionsTable.fetchStatusHistory = fn(async transactionId => [
      {
        id: transactionId,
        transactionId,
        status: TransactionHistoryStatus.Submitted,
        source: TransactionHistorySource.Local,
        createdAt: failed.submittedAtTime,
      },
    ]);
  },
  play: async () => {
    const canvas = within(document.body);
    const guard = canvas.getByTestId('TransactionsOverlay.fixedPreviewGuard');
    guard.style.pointerEvents = 'none';
    await userEvent.click(await canvas.findByRole('row', { name: /Expand 2 transactions: Sent to/ }));
    guard.style.pointerEvents = '';
  },
};

export const AutomaticPayments: Story = {
  beforeEach: () => {
    setupTransactionHistoryScenario();
    const owner = useWallets().argonWallets;
    owner.readReceiptHistory = fn(
      async (): Promise<IWalletReceipt[]> => [
        {
          blockHash: '0xsynthetic-mint',
          blockNumber: 2300,
          blockTime: new Date('2026-09-02T12:00:00Z'),
          eventIndex: 4,
          entryIndex: 0,
          recipient: owner.defaultArgonWallet.address,
          currency: 'argon',
          amount: 8_000_000n,
          source: 'bitcoinMint',
          sourceJson: { lockId: 8, fissionId: 9 },
        },
      ],
    );
    owner.readCollectionHistory = fn(async () => [
      {
        account: owner.miningBotWallet.address,
        recipient: owner.defaultArgonWallet.address,
        amounts: { ...emptyCollectAmounts(), miningEarnings: 6_000_000n, miningMints: 2_000_000n },
        blockNumber: 2301,
        blockHash: '0xsynthetic-collect',
        blockTime: new Date('2026-09-02T12:01:00Z'),
        extrinsicIndex: 1,
        collectionIndex: 0,
      },
    ]);
  },
};

function createTransaction(id: number, extrinsicType: ExtrinsicType, metadataJson: unknown): ITransactionRecord {
  const occurredAt = new Date(`2026-09-01T22:${String(30 + id).padStart(2, '0')}:00.000Z`);
  return {
    id,
    status: TransactionStatus.Finalized,
    extrinsicHash: `0x${id}`,
    extrinsicMethodJson: {},
    extrinsicType,
    metadataJson,
    accountAddress: useWallets().defaultArgonWallet.address,
    submittedAtTime: occurredAt,
    submittedAtBlockHeight: 2_190 + id,
    submissionErrorJson: undefined,
    txTip: 0n,
    txFeePlusTip: 100n,
    blockHeight: 2_190 + id,
    blockHash: `0xblock${id}`,
    blockTime: occurredAt,
    blockExtrinsicIndex: id,
    blockExtrinsicEventsJson: [],
    blockExtrinsicErrorJson: undefined,
    finalizedHeadHeight: 2_210,
    finalizedHeadTime: new Date('2026-09-01T23:00:00.000Z'),
    isFinalized: true,
    createdAt: occurredAt,
    updatedAt: occurredAt,
  };
}
