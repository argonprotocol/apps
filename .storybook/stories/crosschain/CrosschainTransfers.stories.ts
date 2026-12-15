import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { MICRONOTS_PER_ARGONOT, MoveToken, UnitOfMeasurement } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { fn, mocked } from 'storybook/test';
import AppScreen from '../../components/AppScreen.vue';
import { setupAppScenario } from '../../scenarios/setupAppScenario.ts';
import { TopTab } from '../../../src-vue/interfaces/IConfig.ts';
import { CrosschainHistory, type ICrosschainHistoryRecord } from '../../../src-vue/lib/CrosschainHistory.ts';
import { createKnownCrosschainSourceIdentities } from '../../../src-vue/lib/CrosschainTransferView.ts';
import CrosschainTransfers from '../../../src-vue/screens/CrosschainTransfers.vue';
import { getCurrency } from '../../../src-vue/stores/currency.ts';
import {
  getCrosschainHistory,
  getKnownCrosschainSourceIdentities,
  getMyVault,
  getVaults,
} from '../../../src-vue/stores/vaults.ts';
import { getWalletKeys } from '../../../src-vue/stores/wallets.ts';
import { createScenarioVault } from '../../scenarios/createScenarioVault.ts';

const meta = {
  title: 'Crosschain/Overview',
  component: CrosschainTransfers,
  render: () => ({
    components: { AppScreen, CrosschainTransfers },
    template: '<AppScreen><CrosschainTransfers /></AppScreen>',
  }),
} satisfies Meta<typeof CrosschainTransfers>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NavigationRefreshesRecoveredTips: Story = {
  render: () => ({
    components: { AppScreen },
    template: '<AppScreen><div data-testid="AccountOverview" /></AppScreen>',
  }),
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.Home,
      config: { hasActivatedCrosschain: true },
    });
    setupCurrency();

    const history = createHistory();
    history.refresh = fn(async () => {
      history.data.records = [recoveredAuthorization];
    });
    mocked(getCrosschainHistory).mockReturnValue(history);
  },
};

export const RecoveredTransferTips: Story = {
  beforeEach: () => {
    setupAppScenario({
      selectedTab: TopTab.CrosschainTransfers,
      config: { hasActivatedCrosschain: true },
    });

    selectUsdCurrency();

    getMyVault().globalCouncil.data.transferOutMicrogonsPerArgonot = 10_000_000n;

    const vault = createScenarioVault({ operatorAccountId: recoveredSourceAccount });
    const vaults = getVaults();
    vaults.vaultsById[vault.vaultId] = vault;
    mocked(vaults).load.mockImplementation(async () => {
      vaults.operatorNamesByVaultId[vault.vaultId] = 'Atlas';
    });
    mocked(getKnownCrosschainSourceIdentities).mockImplementation(() =>
      createKnownCrosschainSourceIdentities({
        networkName: 'localnet',
        vaultsById: vaults.vaultsById,
        operatorNamesByVaultId: vaults.operatorNamesByVaultId,
        localAccountIds: [getWalletKeys().defaultArgonAddress],
        sourceOperatorDetailsByAccount: new Map([
          [upstreamOnlySourceAccount, { upstreamVaultAccount: recoveredSourceAccount }],
        ]),
      }),
    );

    const history = createHistory();
    history.data.records = [recoveredAuthorization, upstreamOnlyRecoveredAuthorization];

    mocked(getCrosschainHistory).mockReturnValue(history);
  },
};

export const CouncilAwaitingEthereumRelay: Story = {
  beforeEach: () => setupCouncilApprovalScenario(),
};

export const CouncilAppliedOnEthereum: Story = {
  beforeEach: () => setupCouncilApprovalScenario(7n),
};

const recoveredSourceAccount = '5source';
const upstreamOnlySourceAccount = '5upstream-only-source';

function setupCouncilApprovalScenario(ethereumApprovalNonce?: bigint) {
  setupAppScenario({ selectedTab: TopTab.CrosschainTransfers, config: { hasActivatedCrosschain: true } });
  selectUsdCurrency();
  const council = getMyVault().globalCouncil;
  council.data.isActiveCouncilMember = true;
  council.data.approvalQueue = [
    {
      approvalHash: `0x${'07'.repeat(32)}`,
      queueNonce: 7n,
      targetKind: 'globalIssuanceCouncilRotation',
      targetCouncilHash: `0x${'08'.repeat(32)}`,
      status: 'readyForRelay',
      approvalProgress: { approvedWeight: 3n, totalWeight: 3n, signatureCount: 3, memberCount: 3 },
      councilChange: { vaultCount: 3, newVaultCount: 1, leavingVaultCount: 1, epochMicrogonsPerArgonot: 10_000_000n },
    },
  ];
  if (ethereumApprovalNonce !== undefined) council.data.ethereumApprovalNonce = ethereumApprovalNonce;
}

function setupCurrency() {
  const currency = getCurrency();
  currency._key = UnitOfMeasurement.ARGN;
  currency.record = currency.recordsByKey[UnitOfMeasurement.ARGN];
  currency.symbol = currency.record.symbol;
  currency.isLoaded = true;
}

function createHistory() {
  const history = new CrosschainHistory(
    { vaultingAddress: '5SyntheticVaultingWallet' },
    {
      start: fn(async () => undefined),
      finalizedBlockHeader: { blockNumber: 10 },
    } as any,
    undefined,
    fn(async () => ({
      blocks: [],
      asOfBlock: 10,
      definitionVersion: 1,
      coverage: { fromBlock: 0, toBlock: 10, gaps: [] },
    })),
  );
  history.data = Vue.reactive(history.data) as typeof history.data;
  return history;
}

const recoveredAuthorization = {
  accountId: '5SyntheticVaultingWallet',
  id: '0xblock:2',
  blockNumber: 10,
  blockTime: new Date('2026-08-15T12:00:00.000Z'),
  extrinsicIndex: 1,
  eventIndex: 2,
  details: {
    kind: 'transferAuthorization',
    transferId: '0xtransfer',
    authoritySigningKey: '0xauthority',
    authorityOwnerAccount: '5SyntheticVaultingWallet',
    sourceAccount: recoveredSourceAccount,
    destinationAccount: '0xrecipient',
    moveToken: MoveToken.ARGNOT,
    amount: 5n * BigInt(MICRONOTS_PER_ARGONOT),
    microgonsPerArgonot: 4_000_000n,
    tip: 500_000n,
    tipValueMicrogons: 2_000_000n,
    microgonCollateral: 0n,
    micronotCollateral: 2_000_000n,
  },
} satisfies ICrosschainHistoryRecord;

const upstreamOnlyRecoveredAuthorization: ICrosschainHistoryRecord = {
  ...recoveredAuthorization,
  id: '0xblock:3',
  eventIndex: 3,
  details: {
    ...recoveredAuthorization.details,
    transferId: '0xtransfer-upstream-only',
    sourceAccount: upstreamOnlySourceAccount,
  },
};

function selectUsdCurrency() {
  const currency = getCurrency();
  currency._key = UnitOfMeasurement.USD;
  currency.record = currency.recordsByKey[UnitOfMeasurement.USD];
  currency.symbol = currency.record.symbol;
  currency.isLoaded = true;
}
