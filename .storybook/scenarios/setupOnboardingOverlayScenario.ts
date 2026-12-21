import * as Vue from 'vue';
import {
  bigIntMin,
  BitcoinLock,
  BondLot,
  TreasuryBonds,
  TxSigner,
  TxSubmitter,
  type IBitcoinLock,
  Vault,
} from '@argonprotocol/apps-core';
import type { IMemberInvite } from '@argonprotocol/apps-router';

import BigNumber from 'bignumber.js';
import { fn, mocked, spyOn } from 'storybook/test';
import { TopTab } from '../../src-vue/interfaces/IConfig.ts';
import { ExtrinsicType, TransactionStatus } from '../../src-vue/lib/db/TransactionsTable.ts';
import {
  buildOperationalActivationRewardClaimTx,
  buildOperationalRewardsClaimTx,
  getOperationalProfileName,
  getOperationalRewardsClaimAvailability,
  loadOperationalAccount,
} from '../../src-vue/lib/OperationalAccount.ts';
import { getArgonBonds } from '../../src-vue/stores/argonBonds.ts';
import { getBitcoinLocks } from '../../src-vue/stores/bitcoin.ts';
import { getDbPromise } from '../../src-vue/stores/helpers/dbPromise.ts';
import { getWalletKeys } from '../../src-vue/stores/wallets.ts';
import { getMiningFrames, getMainchainClient } from '../../src-vue/stores/mainchain.ts';
import { MyVault } from '../../src-vue/lib/MyVault.ts';
import { ArgonBonds } from '../../src-vue/lib/ArgonBonds.ts';
import { getCurrency } from '../../src-vue/stores/currency.ts';
import { getConfig } from '../../src-vue/stores/config.ts';
import { createScenarioTransactionInfo, createExternalBitcoinLock } from './setupBitcoinOverlayScenario.ts';
import { getServerApiClient } from '../../src-vue/stores/server.ts';
import { getTransactionTracker } from '../../src-vue/stores/transactions.ts';
import { getMyVault, getVaults } from '../../src-vue/stores/vaults.ts';
import type { TransactionInfo } from '../../src-vue/lib/TransactionInfo.ts';
import { createScenarioVault } from './createScenarioVault.ts';
import { setupAppScenario } from './setupAppScenario.ts';
import type { LinkFeeWallets } from '../../src-vue/lib/txs/AccountSecurity.linkFeeWallets.ts';

const feeWalletLink = { load: async () => undefined, ensure: async () => undefined } as unknown as LinkFeeWallets;

export function setupOperationalProfileScenario(state: 'draft' | 'loadError' | 'settings') {
  const { controller } = setupAppScenario({ selectedTab: TopTab.Onboarding });

  if (state === 'settings') {
    controller.operatorName = 'AtlasOperator';
    const client = {
      tx: {
        bitcoinLocks: { setFlexible: fn() },
        treasury: { setBondLotFlexible: fn() },
        vaults: {},
      },
    } as unknown as Awaited<ReturnType<typeof getMainchainClient>>;
    mocked(getMainchainClient).mockResolvedValue(client);
    mocked(loadOperationalAccount).mockResolvedValue({} as Awaited<ReturnType<typeof loadOperationalAccount>>);
    mocked(getOperationalProfileName).mockReturnValue('AtlasOperator');
    return;
  }

  if (state === 'loadError') {
    const currentMyVault = getMyVault();
    const createdVault = createScenarioVault();
    mocked(getMyVault).mockReturnValue({
      ...currentMyVault,
      data: Vue.shallowReactive({ ...currentMyVault.data, createdVault }),
      createdVault,
      vaultId: createdVault.vaultId,
    } as unknown as ReturnType<typeof getMyVault>);
  }

  mocked(loadOperationalAccount).mockResolvedValue({} as Awaited<ReturnType<typeof loadOperationalAccount>>);
  mocked(getOperationalProfileName).mockReturnValue('AtlasOperator');
  mocked(getMainchainClient).mockImplementation(async () => {
    if (state === 'loadError') throw new Error('The operational profile could not be loaded.');
    return {} as Awaited<ReturnType<typeof getMainchainClient>>;
  });
}

export function setupFlexibleAssetsScenario(
  state:
    | 'empty'
    | 'loading'
    | 'eligible'
    | 'partiallyDisplaced'
    | 'fullyDisplaced'
    | 'displacementUnavailable'
    | 'progress'
    | 'progressError',
) {
  setupAppScenario({ selectedTab: TopTab.Onboarding });

  const currentMyVault = getMyVault();
  const createdVault = createScenarioVault({
    securitizationLocked: 1_662_500_000n,
    flexibleSecuritizationLocked: 950_000_000n,
  });
  if (state === 'partiallyDisplaced') createdVault.securitization = 1_282_500_000n;
  if (state === 'fullyDisplaced') createdVault.securitization = 712_500_000n;
  if (state === 'displacementUnavailable') createdVault.flexibleSecuritizationLocked = 0n;
  currentMyVault.data.createdVault = createdVault;
  currentMyVault.data.metadata = {
    id: 7,
    hdPath: 'synthetic-vault',
    createdAtBlockHeight: 1,
    isClosed: false,
    createdAt: new Date('2026-08-01T00:00:00Z'),
    updatedAt: new Date('2026-08-01T00:00:00Z'),
  };

  const bonds = [createFlexibleBond(71, false), createFlexibleBond(72, true), createFlexibleBond(73, false)];
  const locks = [
    { lockId: 81, securitizedSatoshis: 12_500_000n, securitizationCoverageMicrogons: 475_000_000n, isFlexible: false },
    { lockId: 82, securitizedSatoshis: 25_000_000n, securitizationCoverageMicrogons: 950_000_000n, isFlexible: true },
    { lockId: 83, securitizedSatoshis: 6_250_000n, securitizationCoverageMicrogons: 237_500_000n, isFlexible: false },
  ].map(lock => ({
    ...createExternalBitcoinLock().lockDetails,
    ...lock,
    vaultId: 7,
    fundedSatoshis: lock.securitizedSatoshis,
    ownerAccount: '5SyntheticVaultingWallet',
  }));
  mocked(getBitcoinLocks).mockReturnValue({
    ...getBitcoinLocks(),
    getAllLocks: fn(() => []),
    getEligibleFlexibleLocks: fn(async () => (state === 'empty' ? [] : locks)),
  } as unknown as ReturnType<typeof getBitcoinLocks>);
  const assetBonds = new ArgonBonds(getDbPromise(), getConfig(), getCurrency(), getMiningFrames(), getWalletKeys());
  assetBonds.data = Vue.reactive(assetBonds.data) as ArgonBonds['data'];
  spyOn(TreasuryBonds, 'getVaultBondState').mockImplementation(async () => ({
    regularBonds: 0,
    flexibleBonds: 0,
    displacedFlexibleBonds: 0,
    lockedFrameTerms: null,
    reservedBondSpace: 0,
    replacementBonds: 0,
    minimumPurchaseBonds: 1,
    isAtBondLotLimit: false,
    bondLots: state === 'empty' ? [] : bonds,
  }));
  spyOn(assetBonds, 'getFlexibleBondDisplacementPercent').mockImplementation(() => {
    if (state === 'displacementUnavailable') return;
    if (state === 'partiallyDisplaced') return 50;
    if (state === 'fullyDisplaced') return 100;
    return 0;
  });
  mocked(getArgonBonds).mockReturnValue(assetBonds);

  const client = {
    query: { treasury: { currentFrameVaultCapital: async () => null } },
    tx: { bitcoinLocks: { setFlexible: fn() }, treasury: { setBondLotFlexible: fn() }, utility: { batchAll: fn() } },
  } as unknown as Awaited<ReturnType<typeof getMainchainClient>>;
  mocked(getMainchainClient).mockResolvedValue(client);
  setupVaultSettingsDomain({ loading: state === 'loading' });
  const tracker = getTransactionTracker();
  if (state === 'progress' || state === 'progressError') {
    const info = createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.VaultSetFlexibleAssets,
      metadata: { bitcoinChanges: [{ utxoId: 81, isBackfill: true }], bondChanges: [] },
      error: state === 'progressError' ? new Error('The transaction could not be completed.') : undefined,
      progress: { progressPct: 48, confirmations: 2, expectedConfirmations: 5 },
    });
    info.tx.accountAddress = '5SyntheticVaultingWallet';
    tracker.data.txInfos.push(info);
  }
}

// Both the focused Settings preview and the full vault screen use the actual settings owner.
export function setupVaultSettingsDomain({ loading = false }: { loading?: boolean } = {}): MyVault {
  const source = getMyVault();
  const vault = source.createdVault;
  const header = { blockNumber: 18_512, blockHash: '0xsynthetic' };
  const frames = {
    ...getMiningFrames(),
    blockWatch: {
      bestBlockHeader: header,
      getApi: async () => (loading ? await new Promise<never>(() => undefined) : await getMainchainClient(false)),
      getHeader: async () => header,
    },
  } as unknown as ReturnType<typeof getMiningFrames>;
  spyOn(Vault, 'get').mockImplementation(async () => {
    if (!vault) throw new Error('No vault is configured in this scenario.');
    return vault;
  });
  spyOn(Vault, 'getArgonotSecuritization').mockResolvedValue(null);
  spyOn(BitcoinLock, 'getReleaseRequest').mockResolvedValue(undefined);
  spyOn(TxSubmitter.prototype, 'canAfford').mockResolvedValue({
    canAfford: true,
    availableBalance: 100_000_000n,
    txFee: 125_000n,
  });
  const keys = Object.assign(Object.create(Object.getPrototypeOf(getWalletKeys())), getWalletKeys(), {
    getVaultingSigner: async () => new TxSigner({ address: '5SyntheticVaultingWallet', signer: {} }),
  });
  const myVault = new MyVault(
    getDbPromise(),
    getVaults(),
    keys,
    getTransactionTracker(),
    getBitcoinLocks(),
    frames,
    source.globalCouncil,
    source.mintingAuthorities,
    getArgonBonds,
    feeWalletLink,
  );
  myVault.data = source.data;
  myVault.load = source.load.bind(source);
  mocked(getMyVault).mockReturnValue(myVault);
  return myVault;
}

export function setupMemberInviteScenario(
  state:
    | 'vaultRequired'
    | 'loading'
    | 'loadError'
    | 'currentRuntime'
    | 'onboardingInactive'
    | 'bitcoinSpaceRequired'
    | 'insufficientBitcoinWaiver'
    | 'insufficientBondCapacity'
    | 'setupProgress'
    | 'creating'
    | 'createError',
) {
  const { config, controller } = setupAppScenario({ selectedTab: TopTab.Onboarding });
  if (state === 'vaultRequired') return;

  const currentMyVault = getMyVault();
  const createdVault = createScenarioVault({
    terms: {
      bitcoinAnnualPercentRate: BigNumber(0.034),
      bitcoinBaseFee: 2_000_000n,
    },
  });
  mocked(getMyVault).mockReturnValue({
    ...currentMyVault,
    data: Vue.shallowReactive({ ...currentMyVault.data, createdVault }),
    createdVault,
    vaultId: createdVault.vaultId,
    load: fn(async () => undefined),
    refreshFlexibleAssets: fn(async () => undefined),
    ensureVaultDelegateReady: fn(async () => {
      if (state === 'setupProgress') return createInviteSetupTransaction();
    }),
  } as unknown as ReturnType<typeof getMyVault>);

  if (state !== 'loading' && state !== 'loadError') {
    const getVault = spyOn(Vault, 'get').mockResolvedValue(createdVault);
    const client = {
      tx: {
        bitcoinLocks: {
          setFlexible: fn(),
        },
        treasury: { setBondLotFlexible: fn() },
        operationalAccounts: { setName: fn() },
      },
    } as unknown as Awaited<ReturnType<typeof getMainchainClient>>;
    mocked(getMainchainClient).mockResolvedValue(client);
    mocked(loadOperationalAccount).mockResolvedValue({} as Awaited<ReturnType<typeof loadOperationalAccount>>);
    mocked(getOperationalProfileName).mockReturnValue(
      state === 'onboardingInactive' ? 'Atlas Operator' : 'AtlasOperator',
    );
    mocked(getArgonBonds, { partial: true }).mockReturnValue({
      availableBondSpace: fn(() => (state === 'insufficientBondCapacity' ? 100_000_000n : 300_000_000n)),
    });
    let availableLiquidityMicrogons = 2_000_000_000n;
    if (state === 'bitcoinSpaceRequired') {
      availableLiquidityMicrogons = 500_000n;
    } else if (state === 'insufficientBitcoinWaiver') {
      availableLiquidityMicrogons = 300_000_000n;
    }
    mocked(getBitcoinLocks, { partial: true }).mockReturnValue({
      ...getBitcoinLocks(),
      getLockableBitcoinCapacity: fn(async () => ({
        availableSatoshis: 29_411_764n,
        availableLiquidityMicrogons,
        vaultCapacitySatoshis: 29_411_764n,
        vaultCapacityLiquidityMicrogons: availableLiquidityMicrogons,
      })),
    });
    controller.rewardConfig.treasuryMinimumBonds = 200_000_000n;

    if (state === 'setupProgress' || state === 'creating' || state === 'createError') {
      config.serverDetails.ipAddress = '127.0.0.1';
      mocked(getServerApiClient, { partial: true }).mockReturnValue({
        createInvite: fn(() => {
          if (state === 'creating') return new Promise<IMemberInvite>(() => undefined);
          if (state === 'createError') return Promise.reject(new Error('The invite service is unavailable.'));
          return new Promise<IMemberInvite>(() => undefined);
        }),
      });
    }

    return () => getVault.mockRestore();
  }

  mocked(getMainchainClient).mockImplementation(() => {
    if (state === 'loading') return new Promise(() => undefined);
    return Promise.reject(new Error('The vault capacity could not be loaded.'));
  });
}

export function setupOperationalRewardsScenario(
  state: 'activationReady' | 'congratulations' | 'claim' | 'treasuryLimited' | 'runtimeUnavailable',
) {
  const { config, controller, wallets } = setupAppScenario({ selectedTab: TopTab.Onboarding });
  wallets.defaultArgonWallet.availableMicrogons = 25_000_000n;
  config.setCertificationDetails({ hasSavedMnemonic: true });
  controller.chainProgress = {
    ...controller.chainProgress,
    hasOperationalAccount: true,
    hasVault: state === 'activationReady',
    hasUniswapTransfer: state === 'activationReady',
    hasTreasuryUniswapTransfer: true,
    hasTreasuryBondParticipation: true,
    hasFirstMiningSeat: state === 'activationReady',
    hasSecondMiningSeat: state === 'activationReady',
    hasBitcoinLock: true,
    availableAccessCodes: 2,
    rewardsEarnedAmount: 8_500_000_000n,
    rewardsCollectedAmount: 2_000_000_000n,
    isUpgradedToOperations: true,
    isOperational: state !== 'activationReady',
  };

  const pendingRewards = 6_500_000_000n;
  const treasuryReserves = state === 'treasuryLimited' ? 2_250_000_000n : 20_000_000_000n;
  mocked(getOperationalRewardsClaimAvailability).mockResolvedValue({
    pendingRewards,
    treasuryReserves,
    claimableNow: bigIntMin(treasuryReserves, pendingRewards),
    minimumClaimAmount: 1_000_000n,
    canClaimRewards: state !== 'runtimeUnavailable',
  });
  mocked(buildOperationalRewardsClaimTx).mockResolvedValue({
    paymentInfo: fn(async () => ({ partialFee: { toBigInt: () => 125_000n } })),
  } as unknown as Awaited<ReturnType<typeof buildOperationalRewardsClaimTx>>);
  mocked(buildOperationalActivationRewardClaimTx).mockResolvedValue({
    paymentInfo: fn(async () => ({ partialFee: { toBigInt: () => 125_000n } })),
  } as unknown as Awaited<ReturnType<typeof buildOperationalActivationRewardClaimTx>>);
}

function createFlexibleBond(id: number, isFlexible: boolean) {
  return new BondLot(
    id,
    {
      owner: '5SyntheticVaultingWallet',
      program: {
        type: 'Vault',
        value: { vaultId: 7, sharingPercent: new BigNumber(1), bonusPercent: new BigNumber(0.02) },
      },
      bonds: 20 + id - 70,
      createdFrameId: 10_000,
      participatedFrames: 12,
      lastFrameEarningsFrameId: 10_011,
      lastFrameEarnings: 50_000n,
      cumulativeEarnings: 600_000n,
      lockedFrameTerms: null,
      releaseFrameId: null,
      releaseReason: null,
      isFlexible,
    },
    '5SyntheticVaultingWallet',
  );
}

function createInviteSetupTransaction(): TransactionInfo {
  const subscribeToProgress: TransactionInfo['subscribeToProgress'] = callback => {
    queueMicrotask(() =>
      callback({
        progressPct: 54,
        progressMessage: 'Waiting for Argon finalization…',
        confirmations: 1,
        expectedConfirmations: 4,
        isMaxed: false,
      }),
    );
    return fn();
  };

  return {
    subscribeToProgress,
    txResult: { waitForInFirstBlock: new Promise(() => undefined) },
  } as unknown as TransactionInfo;
}
