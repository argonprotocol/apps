import type { Meta, StoryObj } from '@storybook/vue3-vite';
import * as Vue from 'vue';
import { fn, mocked, userEvent, within } from 'storybook/test';
import { MotionGlobalConfig } from 'motion-v';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import basicEmitter from '../../../src-vue/emitters/basicEmitter.ts';
import {
  ExtrinsicType,
  TransactionStatus,
  type ITransactionRecord,
} from '../../../src-vue/interfaces/ITransactionRecord.ts';
import TransactionsOverlay from '../../../src-vue/overlays/TransactionsOverlay.vue';
import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import { getDbPromise } from '../../../src-vue/stores/helpers/dbPromise.ts';
import { createMiningBidHistory } from '../../scenarios/createMiningBidHistory.ts';
import { useWallets } from '../../../src-vue/stores/wallets.ts';
import { getMyMiningSeats } from '../../../src-vue/stores/myMiningSeats.ts';
import { activeMiningCohorts } from '../../scenarios/miningOverlayFixtures.ts';
import { getAddressBook } from '../../../src-vue/stores/addressBook.ts';
import { save } from '@tauri-apps/plugin-dialog';

const pendingCapitalTransaction = {
  id: 47,
  status: TransactionStatus.InBlock,
  followOnTxId: undefined,
  extrinsicHash: '0xcapital-change',
  extrinsicMethodJson: {},
  extrinsicType: ExtrinsicType.Transfer,
  metadataJson: {
    moveFrom: 'DefaultArgon',
    moveTo: 'MiningBot',
    assetsToMove: {
      ARGN: 8_833_860_000n,
      ARGNOT: 5_000_000_000n,
    },
    allocationChange: {
      id: 'mining-capital-47',
      targetMicrogons: 67_667_720_000n,
      targetMicronots: 44_084_250_000n,
      legIndex: 0,
      legs: [
        {
          moveFrom: 'DefaultArgon',
          moveTo: 'MiningBot',
          assetsToMove: {
            ARGN: 8_833_860_000n,
            ARGNOT: 5_000_000_000n,
          },
        },
      ],
    },
  },
  accountAddress: '5SyntheticInternalWallet',
  submittedAtTime: new Date('2026-09-02T12:00:00Z'),
  submittedAtBlockHeight: 2_000_100,
  submissionErrorJson: undefined,
  txNonce: 7,
  txTip: 0n,
  txFeePlusTip: 12_000n,
  blockHeight: 2_000_101,
  blockHash: '0xblock',
  blockTime: new Date('2026-09-02T12:01:00Z'),
  blockExtrinsicIndex: 2,
  blockExtrinsicEventsJson: [],
  blockExtrinsicErrorJson: undefined,
  finalizedHeadHeight: 2_000_102,
  finalizedHeadTime: new Date('2026-09-02T12:02:00Z'),
  isFinalized: false,
  createdAt: new Date('2026-09-02T12:00:00Z'),
  updatedAt: new Date('2026-09-02T12:02:00Z'),
};
const pendingExternalTransaction = {
  ...pendingCapitalTransaction,
  id: 48,
  status: TransactionStatus.Submitted,
  extrinsicHash: '0xexternal-transfer',
  metadataJson: {
    moveFrom: 'DefaultArgon',
    moveTo: 'External',
    externalAddress: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
    assetsToMove: { ARGN: 125_000_000n },
  },
  submittedAtBlockHeight: 2_000_103,
  blockHeight: undefined,
  blockHash: undefined,
  blockTime: undefined,
  blockExtrinsicIndex: undefined,
  finalizedHeadHeight: 2_000_102,
  isFinalized: false,
};

const meta = {
  title: 'Wallets/Transactions overlay',
  component: TransactionsOverlay,
  beforeEach: async () => {
    MotionGlobalConfig.skipAnimations = true;
    const { wallets } = setupAppScenario({ selectedTab: TopTab.Mining });
    Object.assign(wallets, { on: fn(() => fn()) });
    mocked(save).mockResolvedValue(null);
    const addressBook = getAddressBook();
    await addressBook.load();
    addressBook.data.contacts = [
      {
        address: pendingExternalTransaction.metadataJson.externalAddress,
        name: 'Example Recipient',
        createdAt: new Date('2026-09-01T00:00:00Z'),
        updatedAt: new Date('2026-09-01T00:00:00Z'),
      },
    ];
    mocked(getDbPromise).mockReturnValue(
      Promise.resolve({
        walletTransfersTable: { fetchAll: fn(async () => []) },
        cohortsTable: { fetchBidHistory: fn(async () => []) },
        observedTransactionsTable: { fetchAll: fn(async () => []) },
        transactionsTable: {
          fetchAll: fn(async () => [pendingExternalTransaction, pendingCapitalTransaction]),
          terminalStatusRevision: 0,
          fetchStatusHistory: fn(async () => []),
        },
        vaultRevenueEventsTable: { fetchAll: fn(async () => []), revision: 0 },
      }) as unknown as ReturnType<typeof getDbPromise>,
    );
  },
  render: () => ({
    components: { TransactionsOverlay },
    setup() {
      Vue.onMounted(() => basicEmitter.emit('openTransactionsOverlay'));
      return {};
    },
    template: '<TransactionsOverlay />',
  }),
  play: async () => {
    await within(document.body).findByRole('heading', { name: 'Transactions' });
  },
} satisfies Meta<typeof TransactionsOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const MoveTransactions: Story = {
  beforeEach: async () => {
    const db = await getDbPromise();
    const transactions = await db.transactionsTable.fetchAll();
    Object.assign(db.transactionsTable, {
      fetchAll: fn(async () => [
        ...transactions,
        {
          ...pendingCapitalTransaction,
          id: 49,
          extrinsicHash: '0xsynthetic-guarantee',
          extrinsicType: ExtrinsicType.BitcoinRequestLock,
          metadataJson: { bitcoin: { uuid: 'synthetic-guarantee', vaultId: 7, satoshis: 250_000n } },
          status: TransactionStatus.Finalized,
          isFinalized: true,
          blockHash: '0xguarantee',
        },
      ]),
    });
  },
  play: async () => {
    await userEvent.click(await within(document.body).findByRole('button', { name: 'Transaction options' }));
  },
};

export const VaultSetup: Story = {
  beforeEach: async () => {
    const db = await getDbPromise();
    const records: ITransactionRecord[] = [
      {
        ...pendingCapitalTransaction,
        id: 61,
        actionId: 'synthetic-vault-setup',
        followOnTxId: 62,
        extrinsicType: ExtrinsicType.VaultCreate,
        metadataJson: {},
        blockExtrinsicEventsJson: [
          { event: { section: 'vaults', method: 'VaultCreated', data: { vaultId: 4, securitization: 100_000_000n } } },
        ],
      },
      {
        ...pendingCapitalTransaction,
        id: 62,
        actionId: 'synthetic-vault-setup',
        followOnTxId: 63,
        extrinsicType: ExtrinsicType.AccountSecurityLinkFeeWallets,
        metadataJson: {},
      },
      {
        ...pendingCapitalTransaction,
        id: 63,
        actionId: 'synthetic-vault-setup',
        extrinsicType: ExtrinsicType.VaultTopUpBitcoinLockDelegate,
        metadataJson: {},
        extrinsicMethodJson: {
          section: 'balances',
          method: 'transferKeepAlive',
          args: { dest: '5SyntheticDelegate', value: '10,000,000' },
        },
        blockExtrinsicEventsJson: [
          {
            event: {
              section: 'balances',
              method: 'Transfer',
              data: { from: '5SyntheticInternalWallet', to: '5SyntheticDelegate', amount: 10_000_000n },
            },
          },
        ],
      },
    ].map((record, index) => ({
      ...record,
      extrinsicHash: `0xsynthetic-vault-step-${index}`,
      blockExtrinsicIndex: index + 1,
      status: TransactionStatus.Finalized,
      isFinalized: true,
      txFeePlusTip: BigInt(index + 1) * 3_000n,
    }));
    db.transactionsTable.fetchAll = fn(async () => records);
  },
};

export const VaultSetupTransactions: Story = {
  beforeEach: VaultSetup.beforeEach,
  play: async () => {
    const canvas = within(document.body);
    await userEvent.click(await canvas.findByRole('row', { name: 'Expand 3 transactions: Vault created' }));
    await userEvent.hover(await canvas.findByRole('row', { name: 'View details for Vault background signer funded' }));
    await canvas.findByRole('table', { name: 'Transaction breakdown' });
  },
};

export const ConsecutiveMiningBids: Story = {
  beforeEach: async () => {
    const db = await getDbPromise();
    const { client, records } = createMiningBidHistory(6);
    useWallets().argonWallets.blockWatch.subscriptionClient = client;
    getMyMiningSeats().miningCohorts = [404, 405, 406].map(id => ({
      ...activeMiningCohorts[0],
      id,
      seatCountWon: 1,
      microgonsBidPerSeat: 400_000n,
    }));
    db.transactionsTable.fetchAll = fn(async () => []);
    db.observedTransactionsTable.fetchAll = fn(async () => records);
  },
};

export const MiningBidDetails: Story = {
  beforeEach: ConsecutiveMiningBids.beforeEach,
  play: async () => {
    const canvas = within(document.body);
    await canvas.findByRole('heading', { name: 'Transactions' });
    await userEvent.click(await canvas.findByRole('row', { name: 'Expand 6 transactions: Mining bid' }));
    const bids = await canvas.findAllByRole('row', { name: 'View details for Mining bid' });
    await userEvent.hover(bids.at(-1)!);
    await canvas.findByRole('table', { name: 'Transaction breakdown' });
  },
};

export const RepeatedBitcoinMints: Story = {
  beforeEach: () => {
    useWallets().argonWallets.readReceiptHistory = fn(async () =>
      [12_500_000n, 7_250_000n].map((amount, index) => ({
        blockHash: `0xsynthetic-mint-${index}`,
        blockNumber: 2_000_000 + index,
        blockTime: new Date(Date.UTC(2026, 8, 3, 12, index)),
        eventIndex: index,
        entryIndex: 0,
        recipient: '5SyntheticInternalWallet',
        currency: 'argon' as const,
        amount,
        source: 'bitcoinMint' as const,
      })),
    );
  },
};

export const BitcoinLiquidDetails: Story = {
  beforeEach: async () => {
    const db = await getDbPromise();
    db.transactionsTable.fetchAll = fn(async () => [
      {
        ...pendingCapitalTransaction,
        id: 70,
        extrinsicType: ExtrinsicType.BitcoinLiquidCreate,
        metadataJson: {},
        isFinalized: true,
        status: TransactionStatus.Finalized,
        txFeePlusTip: 5_000n,
        blockExtrinsicEventsJson: [
          {
            event: {
              section: 'balances',
              method: 'TransferAndHold',
              data: {
                source: '5SyntheticInternalWallet',
                dest: '5SyntheticVault',
                transferred: 600_000n,
                reason: { type: 'Vaults', value: { type: 'PendingCollect' } },
              },
            },
          },
          {
            event: {
              section: 'bitcoinFissions',
              method: 'FissionCreated',
              data: {
                accountId: '5SyntheticInternalWallet',
                fissionId: 3,
                liquidId: 4,
                lockId: 2,
                satoshis: 1_500_000n,
                microgonsAtTargetPerBtc: 20_000_000_000n,
                liquidityPromised: 300_000_000n,
              },
            },
          },
        ],
      },
    ]);
  },
  play: async () => {
    const canvas = within(document.body);
    await userEvent.hover(await canvas.findByRole('row', { name: 'View details for Bitcoin Liquid opened' }));
    await canvas.findByRole('table', { name: 'Transaction breakdown' });
  },
};
