import { Metadata, TypeRegistry } from '@polkadot/types';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  type FrameSupportTokensMiscIdAmountRuntimeHoldReason,
  getOfflineRegistry,
  PriceIndex,
  type PalletTreasuryBondLot,
} from '@argonprotocol/mainchain';
import BigNumber from 'bignumber.js';
import { getBundledMetadata, runtimeClient, toPlain } from '@argonprotocol/runtime-client';
import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import {
  BitcoinFission,
  FIXED_U128_ONE,
  TreasuryPositions,
  emptyCollectAmounts,
  BondLot,
  NetworkConfig,
  MiningFrames,
  type ArgonCurrentQueryClient,
  type MainchainClients,
  type IAllVaultStats,
  type Vault,
  type IVaultFrameStats,
  type IVaultCapitalEvent,
} from '@argonprotocol/apps-core';
import type { IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import type { IBitcoinFissionRecord } from '../interfaces/IBitcoinFissionRecord.ts';
import { BitcoinReleaseKind, BitcoinReleaseStatus } from '../interfaces/IBitcoinReleaseRecord.ts';
import type { IBitcoinSecuritizationTerm } from '../interfaces/IBitcoinSecuritizationTerm.ts';
import type {
  IBondFinancialPosition,
  IFinancialGroupSnapshot,
  IFinancialObservedGroupSnapshot,
  IFinancialPosition,
  IFinancialCollectionReturn,
} from '../interfaces/IFinancialPosition.ts';
import { createFinancialPosition, financialGroups } from '../interfaces/IFinancialPosition.ts';
import { type IWallet, WalletType } from '../lib/Wallet.ts';
import { BitcoinLockStatus } from '../lib/db/BitcoinLocksTable.ts';
import type { IBondLotHistoryRecord } from '../lib/db/BondLotHistoryTable.ts';
import type { Currency } from '../lib/Currency.ts';
import type { IWalletTransferRecord } from '../lib/db/WalletTransfersTable.ts';
import type { IAccountCollectionRecord } from '../lib/db/AccountCollectionsTable.ts';
import type { IVaultCapitalHistoryRecord } from '../lib/db/VaultCapitalHistoryTable.ts';
import { type IArgonAccountBalance, WalletsForArgon } from '../lib/WalletsForArgon.ts';
import type {
  IMiningCohortFinancialRecord,
  IMiningCohortFrameFinancialRecord,
} from '../interfaces/db/ICohortFrameRecord.ts';
import BitcoinLocks from '../lib/BitcoinLocks.ts';
import type { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import {
  BitcoinFinancials,
  applyBitcoinFissionValuation,
  createBitcoinLiquidPositions,
  createBitcoinReturnCheckpoints,
} from '../lib/financials/BitcoinLocks.ts';
import type { IBitcoinLockSummary } from '../interfaces/IBitcoinLockSummary.ts';
import { ArgonBondsFinancials } from '../lib/financials/ArgonBonds.ts';
import { ArgonBonds } from '../lib/ArgonBonds.ts';
import type { Db } from '../lib/Db.ts';
import type { WalletKeys } from '../lib/WalletKeys.ts';
import type { WalletForArgon } from '../lib/WalletForArgon.ts';
import {
  createMiningCollectionReturns,
  calculateMiningSeatEarningsByCohort,
  calculateMiningSeatTermReturn,
  createMiningCohortFinancialPosition,
  MiningFinancials,
} from '../lib/financials/MyMiningSeats.ts';
import { VaultFinancials } from '../lib/financials/MyVault.ts';
import { ProfitAnalysis } from '../lib/ProfitAnalysis.ts';
import { calculatePositionReturn, FinancialPositionBook, reduceFinancialPositions } from '../lib/financials/index.ts';
import { WalletFinancials } from '../lib/financials/WalletBalances.ts';
import { calculateRecognizedPerformance } from '../lib/financials/collections.ts';
import { calculateCollectionEarnings, projectCollectionPayout } from '../lib/financials/CollectionEarnings.ts';

const wallet: IWallet = {
  type: WalletType.argon,
  address: '5wallet',
  availableMicrogons: 0n,
  availableMicronots: 0n,
  reservedMicrogons: 0n,
  reservedMicronots: 0n,
  totalMicrogons: 0n,
  totalMicronots: 0n,
  otherTokens: [],
  fetchErrorMsg: '',
};
const miningFinancials = new MiningFinancials({} as any);
const bondFinancials = new ArgonBondsFinancials({} as any);
const emptyBitcoinFissions = {
  ownerAccount: '5owner',
  loadActive: vi.fn(async () => []),
} as unknown as BitcoinFissions;
const emptyBitcoinFissionHistory = Promise.resolve({
  bitcoinFissionsTable: { fetchAll: vi.fn(async () => []) },
}) as never;
const bitcoinFinancials = new BitcoinFinancials({} as BitcoinLocks, emptyBitcoinFissions, emptyBitcoinFissionHistory);
const bitcoinPriceIndex = new PriceIndex();
bitcoinPriceIndex.btcUsdPrice = new BigNumber(1);
bitcoinPriceIndex.argonUsdPrice = new BigNumber(1);
bitcoinPriceIndex.argonUsdTargetPrice = new BigNumber(1);

function createBitcoinFinancialLock(overrides: Partial<IBitcoinLockRecord> = {}): IBitcoinLockRecord {
  const now = new Date('2026-01-01T00:00:00Z');
  return {
    uuid: 'bitcoin-lock',
    lockId: 7,
    status: BitcoinLockStatus.LockFunded,
    securitizedSatoshis: 10_000n,
    ownerAccount: '5owner',
    securityFees: 0n,
    couponFeesPaid: 0n,
    fundHoldExtensionsByBitcoinExpirationHeight: {},
    fundedSatoshis: 10_000n,
    fundingUtxoIds: [],
    cosignVersion: 'v1',
    network: 'Bitcoin',
    hdPath: "m/84'/0'/0'",
    vaultId: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createBitcoinFissionFixture(overrides: Partial<IBitcoinFissionRecord> = {}) {
  const now = new Date('2026-01-01T00:00:00Z');
  const record: IBitcoinFissionRecord = {
    origin: 'lock-migration',
    ownerAccount: '5owner',
    fissionId: 7,
    liquidId: 7,
    lockId: 7,
    satoshis: 10_000n,
    microgonsAtTargetPerBtc: 100n,
    liquidityPromised: 100n,
    createdAtArgonBlock: 1,
    ratchetNumber: 0,
    lastUpdatedArgonBlock: 1,
    ratchets: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  if (
    record.feeHistoryCompleteThroughBlock === undefined &&
    record.ratchets.length > 0 &&
    record.ratchets.every(ratchet => ratchet.txFee !== undefined) &&
    (record.origin === 'lock-migration' || record.closedAtArgonBlock === undefined || record.closeTxFee !== undefined)
  ) {
    record.feeHistoryCompleteThroughBlock = Math.max(record.lastUpdatedArgonBlock, record.closedAtArgonBlock ?? 0);
  }
  return new BitcoinFission(record);
}

function readySnapshots(positions: IFinancialPosition[] = []): IFinancialObservedGroupSnapshot[] {
  return financialGroups.map(group => ({
    group,
    state: 'ready',
    positions: positions.filter(position => position.group === group),
    observation: {
      observedAt: new Date('2026-07-14T12:00:00Z'),
    },
  }));
}

describe('financial position accounting', () => {
  it('shows vault principal returned by releases, funding reductions and closure without counting capacity or losses', () => {
    const events: IVaultCapitalEvent[] = [
      { eventType: 'created', vaultId: 1, securitization: 100n },
      { eventType: 'released', vaultId: 1, securitization: 40n },
      { eventType: 'modified', vaultId: 1, securitization: 100n, securitizationTarget: 80n },
      { eventType: 'releaseScheduled', vaultId: 1, securitization: 20n, releaseHeight: 100n },
      { eventType: 'released', vaultId: 1, securitization: 20n },
      { eventType: 'capitalLost', vaultId: 1, amount: 10n },
      { eventType: 'modified', vaultId: 1, securitization: 60n, securitizationTarget: 50n },
      { eventType: 'closed', vaultId: 1, securitizationRemaining: 20n, securitizationReleased: 40n },
      { eventType: 'released', vaultId: 1, securitization: 20n },
    ];
    const capitalHistory: IVaultCapitalHistoryRecord[] = events.map((event, index) => ({
      ...event,
      id: index + 1,
      walletAddress: '5SyntheticVaultOperator',
      blockNumber: index + 1,
      blockHash: `0xsynthetic${index + 1}`,
      createdAt: new Date('2026-08-01T12:00:00Z'),
    }));
    const history = VaultFinancials.getCapitalHistory({ securitization: 0n, capitalHistory });
    expect(history.hasCompleteCapitalHistory).toBe(true);
    expect(history.transfers.map(({ record, amount }) => [record.id, amount])).toEqual([
      [9, -20n],
      [8, -40n],
      [7, -10n],
      [5, -20n],
      [1, 100n],
    ]);

    // Missing creation turns the first observed balance into a baseline, not a deposit.
    const partial = VaultFinancials.getCapitalHistory({ securitization: 0n, capitalHistory: capitalHistory.slice(2) });
    expect(partial.hasCompleteCapitalHistory).toBe(false);
    expect(partial.transfers.map(transfer => transfer.amount)).toEqual([-20n, -40n, -10n, -20n]);
  });

  it('shows the explicit vault closure payout even when earlier balances are missing', () => {
    const capitalHistory: IVaultCapitalHistoryRecord[] = [
      {
        id: 1,
        vaultId: 1,
        walletAddress: '5SyntheticVaultOperator',
        eventType: 'closed',
        securitizationRemaining: 20n,
        securitizationReleased: 40n,
        blockNumber: 10,
        blockHash: '0xsynthetic10',
        createdAt: new Date('2026-08-01T12:00:00Z'),
      },
    ];
    const history = VaultFinancials.getCapitalHistory({ securitization: 20n, capitalHistory });
    expect(history.hasCompleteCapitalHistory).toBe(false);
    expect(history.transfers.map(transfer => transfer.amount)).toEqual([-40n]);
  });

  it.each(['liquid', 'ethereum', 'base'] as const)('keeps verified returns available while %s assets load', group => {
    const cohort = createMiningCohort({
      seatCountWon: 1,
      microgonsBidPerSeat: 100_000_000n,
      transactionFeesTotal: 0n,
      microgonsMinedTotal: 110_000_000n,
      microgonsMintedTotal: 0n,
      micronotsMinedTotal: 0n,
      microgonFeesCollectedTotal: 0n,
    });
    const position = createMiningCohortFinancialPosition({
      cohort,
      latestFrameId: cohort.id + NetworkConfig.framesPerCohort,
      frameDates: new Map([
        [cohort.id, new Date('2026-07-01T00:00:00Z')],
        [cohort.id + NetworkConfig.framesPerCohort, new Date('2026-07-11T00:00:00Z')],
      ]),
    });
    const snapshots: IFinancialGroupSnapshot[] = readySnapshots([position]);
    const assets = snapshots.find(snapshot => snapshot.group === group)!;
    assets.state = 'loading';

    const aggregate = reduceFinancialPositions(snapshots);
    expect(aggregate.readiness).toBe('partial');
    if (group === 'liquid') expect(aggregate.netWorth).toBeUndefined();
    expect(aggregate.groupSummaries.mining.returnSummary.availability).toBe('available');
    expect(aggregate.accountReturn).toMatchObject({ availability: 'available', percent: 10 });

    assets.state = 'ready';
    expect(reduceFinancialPositions(snapshots).readiness).toBe('ready');
    expect(reduceFinancialPositions(snapshots).netWorth).toBe(0n);

    // A missing investment producer can still contain returns we have not loaded.
    snapshots.find(snapshot => snapshot.group === 'bonds')!.state = 'loading';
    expect(reduceFinancialPositions(snapshots).accountReturn.availability).toBe('partial');
  });

  it('keeps returns partial when new capital has no elapsed time or daily history', () => {
    const completed = createFinancialPosition(
      'vault',
      {
        id: 'established-vault',
        label: 'Vault',
        lifecycle: 'completed',
        vaultId: 1,
        securitization: 100n,
        uncollectedRevenue: 0n,
        capitalHistory: [],
        revenueHistory: [],
        startedAt: new Date('2026-07-01T00:00:00Z'),
        endedAt: new Date('2026-07-02T00:00:00Z'),
        returnIsComplete: true,
        performanceEndingCapital: 110n,
        dailyReturns: [{ startingCapital: 100n, endingCapital: 110n }],
        dailyReturnPeriodDays: 1,
      },
      { currentValue: 100n, investedCost: 100n, paidIncome: 10n, settledPrincipalValue: 0n },
    );
    const justOpened = {
      ...completed,
      id: 'new-vault',
      lifecycle: 'active' as const,
      startedAt: completed.endedAt,
      dailyReturns: null,
      performanceEndingCapital: 100n,
      paidIncome: 0n,
    };
    const positions = [completed, justOpened];
    const returns = calculatePositionReturn(positions, { positions, returnCheckpoints: [] });

    expect(returns.apy).toBeDefined();
    expect(returns.availability).toBe('partial');
  });

  it('reduces signed current values into assets, liabilities, and net worth', () => {
    const positions: IFinancialPosition[] = [
      {
        id: 'wallet-argon',
        kind: 'wallet-balance',
        group: 'liquid',
        label: 'Available ARGN',
        lifecycle: 'available',

        currentValue: 100n,
        wallet,
        balanceType: 'transferable',
        asset: 'ARGN',
      },
      {
        id: 'bitcoin-debt-1',
        kind: 'bitcoin-liability',
        group: 'bitcoin',
        label: 'Bitcoin redemption',
        lifecycle: 'active',

        currentValue: -40n,
        lock: {} as IBitcoinLockRecord,
      },
    ];

    const aggregate = reduceFinancialPositions(readySnapshots(positions));

    expect(aggregate.grossAssets).toBe(100n);
    expect(aggregate.grossLiabilities).toBe(40n);
    expect(aggregate.netWorth).toBe(60n);
    expect(aggregate.accountReturn).toMatchObject({
      availability: 'not-applicable',
      eligiblePositionCount: 0,
      investmentPositionCount: 0,
    });
  });

  it('keeps EVM balances in assets without treating wallet balances as investments', () => {
    const positions: IFinancialPosition[] = [
      {
        id: 'argon-wallet',
        kind: 'wallet-balance',
        group: 'liquid',
        label: 'Available ARGN',
        lifecycle: 'available',
        currentValue: 100n,
        wallet,
        balanceType: 'transferable',
        asset: 'ARGN',
      },
      {
        id: 'base-wallet',
        kind: 'base-wallet-balance',
        group: 'base',
        label: 'Base ARGN',
        lifecycle: 'available',
        currentValue: 200n,
        wallet,
        asset: 'base:ARGN',
      },
      {
        id: 'ethereum-wallet',
        kind: 'ethereum-wallet-balance',
        group: 'ethereum',
        label: 'Ethereum ARGN',
        lifecycle: 'available',
        currentValue: 300n,
        wallet,
        asset: 'ethereum:ARGN',
      },
      {
        id: 'bitcoin-debt',
        kind: 'bitcoin-liability',
        group: 'bitcoin',
        label: 'Bitcoin redemption',
        lifecycle: 'active',
        currentValue: -40n,
        lock: {} as IBitcoinLockRecord,
      },
    ];

    const snapshots = readySnapshots(positions);
    const aggregate = reduceFinancialPositions(snapshots);

    expect(aggregate.grossAssets).toBe(600n);
    expect(aggregate.grossLiabilities).toBe(40n);
    expect(aggregate.netWorth).toBe(560n);
  });

  it('does not invent a return for cash or add paid income and settlement marks to current value', () => {
    const positions: IFinancialPosition[] = [
      {
        id: 'wallet-argon',
        kind: 'wallet-balance',
        group: 'liquid',
        label: 'Available ARGN',
        lifecycle: 'available',

        currentValue: 50n,
        wallet,
        balanceType: 'transferable',
        asset: 'ARGN',
      },
      {
        id: 'vault-1',
        kind: 'vault',
        group: 'vaulting',
        label: 'Vault 1',
        vaultId: 1,
        lifecycle: 'active',

        currentValue: 100n,
        investedCost: 100n,
        paidIncome: 5n,
        settledPrincipalValue: 10n,
        startedAt: new Date('2026-01-01T00:00:00Z'),
        vault: {} as Vault,
        securitization: 100n,
        uncollectedRevenue: 0n,
        capitalHistory: [],
        revenueHistory: [],
      },
    ];

    const aggregate = reduceFinancialPositions(readySnapshots(positions));
    const liquid = aggregate.groupSummaries.liquid;
    const vaulting = aggregate.groupSummaries.vaulting;

    expect(aggregate.netWorth).toBe(150n);
    expect(liquid?.returnSummary.availability).toBe('not-applicable');
    expect(liquid?.returnSummary.percent).toBeUndefined();
    expect(vaulting?.currentValue).toBe(100n);
    expect(vaulting?.returnSummary.returnAmount).toBe(15n);
    expect(vaulting?.returnSummary.percent).toBe(15);
    expect(aggregate.accountReturn).toMatchObject({
      availability: 'available',
      eligiblePositionCount: 1,
      investmentPositionCount: 1,
      percent: 15,
    });
  });

  it.each(['mainnet', 'dev-docker'] as const)(
    'weights vault and stabilizer-buy returns over simulated days on %s',
    network => {
      const previousNetwork = NetworkConfig.networkName!;
      onTestFinished(() => NetworkConfig.setNetwork(previousNetwork));
      NetworkConfig.setNetwork(network);
      const now = new Date('2026-07-14T12:00:00Z');
      const startedAt = new Date(now.getTime() - 10 * NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis);
      const positions: IFinancialPosition[] = [
        {
          id: 'vault-1',
          kind: 'vault',
          group: 'vaulting',
          label: 'Vault 1',
          vaultId: 1,
          lifecycle: 'active',

          currentValue: 120n,
          investedCost: 100n,
          paidIncome: 0n,
          settledPrincipalValue: 0n,
          startedAt,
          vault: {} as Vault,
          securitization: 120n,
          uncollectedRevenue: 0n,
          capitalHistory: [],
          revenueHistory: [],
        },
        {
          id: 'stabilizer-buy-1',
          kind: 'stabilizer-buy',
          group: 'stabilizer',
          label: 'Stabilizer Buy',
          lifecycle: 'held',

          currentValue: 330n,
          investedCost: 300n,
          paidIncome: 0n,
          settledPrincipalValue: 0n,
          startedAt,
          returnIsComplete: true,
        },
      ];

      const accountReturn = reduceFinancialPositions(readySnapshots(positions)).accountReturn;

      expect(accountReturn).toMatchObject({
        availability: 'available',
        eligiblePositionCount: 2,
        investmentPositionCount: 2,
        percent: 12.5,
      });
      expect(accountReturn.apr).toBeCloseTo(456.25);
      expect(accountReturn.apy).toBeCloseTo(((1.2 ** 36.5 - 1) / 4 + ((1.1 ** 36.5 - 1) * 3) / 4) * 100);
    },
  );

  it('keeps an unavailable investment return unavailable instead of reporting zero percent', () => {
    const positions: IFinancialPosition[] = [
      {
        id: 'stabilizer-buy-1',
        kind: 'stabilizer-buy',
        group: 'stabilizer',
        label: 'Stabilizer Buy',
        lifecycle: 'held',

        currentValue: 100n,
        paidIncome: 0n,
        settledPrincipalValue: 0n,
        startedAt: new Date('2026-01-01T00:00:00Z'),
        returnIsComplete: false,
      },
    ];

    const aggregate = reduceFinancialPositions(readySnapshots(positions));
    const stabilizerBuys = aggregate.groupSummaries.stabilizer;

    expect(stabilizerBuys?.returnSummary.availability).toBe('unavailable');
    expect(stabilizerBuys?.returnSummary.percent).toBeUndefined();
    expect(stabilizerBuys?.returnSummary.returnAmount).toBeUndefined();
  });

  it('adds Collect earnings to net worth only when collection credits the wallet', async () => {
    const account = createArgonAccount({ availableMicrogons: 100n });
    const registry = getOfflineRegistry();
    let processedFrame = 6;
    let record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: {
        bondEarnings: 5n,
        stakeEarnings: 7n,
        bitcoinEarnings: 11n,
        stabilizerPoolEarnings: 13n,
        stabilizerBuyEarnings: 17n,
        liquidRepaymentEarnings: 19n,
        vaultEarnings: 23n,
        miningMints: 3n,
      },
      pendingMiningRewards: [null, { frameId: 7, microgons: 13n, micronots: 2_000_000n }],
      uncollectedMiningProfit: { expansionMintMicrogons: 3n },
    });
    const client = runtimeClient({
      consts: { treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 2) } },
      query: {
        accountCommitments: { activated: async () => registry.createType('bool', false) },
        treasuryPositions: {
          positionsByAccount: { multi: async () => [record] },
          earningsIndexes: async () => registry.createType('PalletTreasuryPositionsEarningsIndexState'),
          miningMintIndex: async () =>
            registry.createType('PalletTreasuryPositionsMiningMintIndexState', { lastProcessedFrame: processedFrame }),
        },
        stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
      },
    }) as unknown as ArgonCurrentQueryClient;
    const positions = new TreasuryPositions();
    [account.earnings] = await positions.readAccounts(client, [account.address], { frameId: 7 });
    expect(account.earnings.available.miningEarnings).toBe(0n);
    expect(account.earnings.available.miningMicronots).toBe(0n);

    const source = createWalletsForFinancialTest(account.address);
    const before = await source.loadPositions({
      accounts: [account],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3n,
    });
    const beforeTotal = reduceFinancialPositions(readySnapshots(before));
    expect(beforeTotal.netWorth).toBe(100n);
    expect(beforeTotal.accountReturn.availability).toBe('not-applicable');

    processedFrame = 7;
    [account.earnings] = await positions.readAccounts(client, [account.address], { frameId: 8 });
    expect(account.earnings.available.miningEarnings).toBe(13n);
    expect(account.earnings.available.miningMicronots).toBe(2_000_000n);
    const matured = await source.loadPositions({
      accounts: [account],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3n,
    });
    expect(reduceFinancialPositions(readySnapshots(matured)).netWorth).toBe(beforeTotal.netWorth);

    account.availableMicrogons = 211n;
    account.availableMicronots = 2_000_000n;
    record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collected: {
        bondEarnings: 5n,
        stakeEarnings: 7n,
        bitcoinEarnings: 11n,
        stabilizerPoolEarnings: 13n,
        stabilizerBuyEarnings: 17n,
        liquidRepaymentEarnings: 19n,
        vaultEarnings: 23n,
        miningEarnings: 13n,
        miningMints: 3n,
        miningMicronots: 2_000_000n,
      },
    });
    [account.earnings] = await positions.readAccounts(client, [account.address], { frameId: 8 });
    const after = await source.loadPositions({
      accounts: [account],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3n,
    });
    expect(reduceFinancialPositions(readySnapshots(after)).netWorth).toBe(217n);
  });

  it('keeps wallet value ready while Collect earnings are incomplete', async () => {
    const account = createArgonAccount({ availableMicrogons: 100n });
    const available = {
      ...emptyCollectAmounts(),
      bondEarnings: 5n,
      stabilizerPoolEarnings: 7n,
      miningMicronots: 2_000_000n,
    };
    account.earnings = {
      account: account.address,
      available,
      collectionEstimateBasis: {
        settledGross: available,
        withheldToDate: emptyCollectAmounts(),
        pendingBidCostRecovery: emptyCollectAmounts(),
        partialReasons: ['bounded-index-settlement'],
      },
      collected: emptyCollectAmounts(),
      hasPoolPositions: true,
      canSettlePoolEarnings: false,
      earningsStartFrame: 1,
      hasMoreIndexedEarnings: true,
    };
    const positions = await createWalletsForFinancialTest(account.address).loadPositions({
      accounts: [account],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
    });
    expect(reduceFinancialPositions(readySnapshots(positions))).toMatchObject({ readiness: 'ready', netWorth: 100n });
  });

  it('values wallet ARGNOT without reporting it as an investment return', () => {
    const positions: IFinancialPosition[] = [
      {
        id: 'wallet-holding-known',
        kind: 'wallet-holding',
        group: 'liquid',
        label: 'ARGNOT holding',
        lifecycle: 'active',

        currentValue: 12n,
        investedCost: 8n,
        paidIncome: 0n,
        settledPrincipalValue: 0n,
        startedAt: new Date('2026-01-01T00:00:00Z'),
        accountId: '5wallet',
        nativeAsset: 'ARGNOT',
        nativeAmount: 4n,
        entryArgonotRateMicrogons: 2_000_000n,
      },
      {
        id: 'wallet-holding-unknown',
        kind: 'wallet-holding',
        group: 'liquid',
        label: 'ARGNOT holding basis unavailable',
        lifecycle: 'unavailable',

        currentValue: 0n,
        paidIncome: 0n,
        accountId: '5wallet',
        nativeAsset: 'ARGNOT',
        nativeAmount: 2n,
      },
    ];

    const aggregate = reduceFinancialPositions(readySnapshots(positions));

    expect(aggregate.readiness).toBe('ready');
    expect(aggregate.groupSummaries.liquid.returnSummary).toMatchObject({
      availability: 'not-applicable',
      eligiblePositionCount: 0,
      investmentPositionCount: 0,
    });
    expect(aggregate.accountReturn).toMatchObject({
      availability: 'not-applicable',
      eligiblePositionCount: 0,
      investmentPositionCount: 0,
    });
    expect(aggregate.netWorth).toBe(12n);
  });

  it('counts newly held pending mining collateral once without diluting term RTD', () => {
    const cohort = createMiningCohort({
      progress: 30,
      transactionFeesTotal: 1_000_000n,
      microgonsBidPerSeat: 100_000_000n,
      microgonsToBeMinedPerSeat: 10_000_000n,
      micronotsToBeMinedPerSeat: 10_000_000n,
      micronotsMinedTotal: 10_000_000n,
      microgonsMinedTotal: 10_000_000n,
      microgonFeesCollectedTotal: 5_000_000n,
      closingArgonotPrice: 0n,
      updatedAt: '2026-07-01T00:00:00Z',
    });
    const pendingBid = {
      frameId: 21,
      confirmedAtBlockNumber: 500,
      address: '5miner',
      subAccountIndex: 0,
      microgonsPerSeat: 50_000_000n,
      micronotsStakedPerSeat: 10_000_000n,
      bidPosition: 0,
      createdAt: '2026-07-14T00:00:00Z',
      updatedAt: '2026-07-14T00:00:00Z',
    };

    const positions = miningFinancials.createFinancialPositions({
      cohorts: [cohort],
      latestFrameId: 21,
      pendingBids: [pendingBid],
      heldMicronots: 20_000_000n,
      liveArgonotRateMicrogons: 3_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 20_000_000n,
      frameDates: new Map([[12, new Date('2026-07-01T00:00:00Z')]]),
    });
    const active = positions.find(position => position.kind === 'mining-cohort');
    const custody = positions.find(position => position.kind === 'mining-argonot');
    const pending = positions.find(position => position.kind === 'mining-bid');
    const aggregate = reduceFinancialPositions(readySnapshots(positions));
    const mining = aggregate.groupSummaries.mining;

    expect(positions.filter(position => position.kind === 'mining-argonot')).toHaveLength(1);
    expect(active).toMatchObject({
      currentValue: 70_000_000n,
      investedCost: 101_000_000n,
      paidIncome: 45_000_000n,
      remainingSeatValue: 70_000_000n,
      performanceEndingCapital: 115_000_000n,
    });
    expect(custody).toMatchObject({
      source: 'collateral',
      lifecycle: 'held',
      currentValue: 30_000_000n,
      investedCost: 20_000_000n,
      micronots: 10_000_000n,
    });
    expect(pending).toMatchObject({
      currentValue: 80_000_000n,
      investedCost: 80_000_000n,
      nativeStakedMicronots: 10_000_000n,
    });
    expect(mining?.currentValue).toBe(180_000_000n);
    expect(mining?.returnSummary).toMatchObject({
      investedCost: 101_000_000n,
      returnAmount: 14_000_000n,
      percent: expect.closeTo((14 / 101) * 100, 12),
    });
  });

  it.each(['mainnet', 'dev-docker'] as const)('projects the full mining term with recorded income on %s', network => {
    const previousNetwork = NetworkConfig.networkName!;
    onTestFinished(() => NetworkConfig.setNetwork(previousNetwork));
    NetworkConfig.setNetwork(network);
    const cohort = createMiningCohort({
      progress: 30,
      seatCountWon: 2,
      microgonsBidPerSeat: 100_000_000n,
      transactionFeesTotal: 2_000_000n,
      microgonsToBeMinedPerSeat: 20_000_000n,
      micronotsToBeMinedPerSeat: 10_000_000n,
      microgonsMinedTotal: 24_000_000n,
      microgonsMintedTotal: 20_000_000n,
      micronotsMinedTotal: 6_000_000n,
      microgonFeesCollectedTotal: 10_000_000n,
      closingArgonotPrice: 0n,
    });
    const position = createMiningCohortFinancialPosition({
      cohort,
      latestFrameId: cohort.id + 3,
      liveArgonotRateMicrogons: 3_000_000n,
      frameDates: new Map(),
    });
    const returns = calculateMiningSeatTermReturn({ position: position, bidAmount: cohort.microgonsBidPerSeat })!;

    // Recorded income is 72 ARGN. The remaining 70% projects 140 ARGN, including minting.
    // The entire bid and transaction costs are 202 ARGN; returned collateral is excluded.
    expect(returns.percent).toBeCloseTo((212 / 202 - 1) * 100, 2);
    expect(returns.apr).toBeCloseTo((212 / 202 - 1) * (365 / 10) * 100, 6);
    expect(returns.apy).toBeCloseTo(((212 / 202) ** (365 / 10) - 1) * 100, 6);

    const appreciated = createMiningCohortFinancialPosition({
      cohort,
      latestFrameId: cohort.id + 3,
      liveArgonotRateMicrogons: 4_000_000n,
      frameDates: new Map(),
    });
    expect(
      calculateMiningSeatTermReturn({ position: appreciated, bidAmount: cohort.microgonsBidPerSeat })?.percent,
    ).toBeCloseTo((218 / 202 - 1) * 100, 2);
  });

  it('values seat earnings at each frame close and waits for a missing reward price to be repaired', () => {
    const cohort = createMiningCohort({
      id: 12,
      seatCountWon: 2,
      closingArgonotPrice: 99_000_000n,
      argonotPriceAtBid: 88_000_000n,
      microgonsMinedTotal: 6_000_000n,
      microgonsMintedTotal: 1_000_000n,
      microgonFeesCollectedTotal: 1_000_000n,
      micronotsMinedTotal: 4_000_000n,
    });
    const frames: IMiningCohortFrameFinancialRecord[] = [
      {
        frameId: 12,
        microgonsMinedTotal: 2_000_000n,
        microgonsMintedTotal: 1_000_000n,
        microgonFeesCollectedTotal: 1_000_000n,
        micronotsMinedTotal: 2_000_000n,
        microgonToArgonot: [1_000_000n, 2_000_000n],
      },
      {
        frameId: 13,
        microgonsMinedTotal: 4_000_000n,
        microgonsMintedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
        micronotsMinedTotal: 2_000_000n,
        microgonToArgonot: [20_000_000n, 5_000_000n],
      },
    ].map(frame => ({
      ...frame,
      cohortId: cohort.id,
      blocksMinedTotal: 1,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-02T00:00:00.000Z',
    }));
    // Frame values are 8 and 14 ARGN; two seats share the 22 ARGN earned.
    expect(calculateMiningSeatEarningsByCohort({ cohorts: [cohort], frames }).get(cohort.id)).toBe(11_000_000n);

    frames[1].microgonToArgonot = [];
    expect(calculateMiningSeatEarningsByCohort({ cohorts: [cohort], frames }).get(cohort.id)).toBeUndefined();
    frames[1].microgonToArgonot = [5_000_000n, 6_000_000n];
    expect(calculateMiningSeatEarningsByCohort({ cohorts: [cohort], frames }).get(cohort.id)).toBe(12_000_000n);

    for (const frame of frames) {
      frame.microgonsMinedTotal = 1n;
      frame.microgonsMintedTotal = 0n;
      frame.microgonFeesCollectedTotal = 0n;
      frame.micronotsMinedTotal = 0n;
      frame.microgonToArgonot = [];
    }
    cohort.microgonsMinedTotal = 2n;
    cohort.microgonsMintedTotal = 0n;
    cohort.microgonFeesCollectedTotal = 0n;
    cohort.micronotsMinedTotal = 0n;
    // Sum the two microgons before allocating them; neither frame's half-share is rounded away.
    expect(calculateMiningSeatEarningsByCohort({ cohorts: [cohort], frames }).get(cohort.id)).toBe(1n);
  });

  it('keeps mining seat APY at least as high as TDR for a losing term', () => {
    const cohort = createMiningCohort({
      seatCountWon: 1,
      transactionFeesTotal: 0n,
      microgonsBidPerSeat: 100_000_000n,
      microgonsMinedTotal: 50_000_000n,
      microgonsMintedTotal: 0n,
      microgonFeesCollectedTotal: 0n,
      micronotsMinedTotal: 0n,
    });
    const position = createMiningCohortFinancialPosition({
      cohort,
      latestFrameId: cohort.id + NetworkConfig.framesPerCohort,
      frameDates: new Map(),
    });
    const returns = calculateMiningSeatTermReturn({ position, bidAmount: cohort.microgonsBidPerSeat })!;
    expect(returns.percent).toBe(-50);
    expect(returns.apy).toBe(-50);
  });

  it('freezes the final mining term return at the closing mark without projected rewards', () => {
    const cohort = createMiningCohort({
      seatCountWon: 2,
      microgonsBidPerSeat: 100_000_000n,
      transactionFeesTotal: 2_000_000n,
      microgonsToBeMinedPerSeat: 20_000_000n,
      micronotsToBeMinedPerSeat: 10_000_000n,
      microgonsMinedTotal: 80_000_000n,
      microgonsMintedTotal: 40_000_000n,
      micronotsMinedTotal: 20_000_000n,
      microgonFeesCollectedTotal: 20_000_000n,
      closingArgonotPrice: 4_000_000n,
    });
    const position = createMiningCohortFinancialPosition({
      cohort,
      latestFrameId: cohort.id + NetworkConfig.framesPerCohort,
      liveArgonotRateMicrogons: 9_000_000n,
      frameDates: new Map(),
    });
    const returns = calculateMiningSeatTermReturn({ position: position, bidAmount: cohort.microgonsBidPerSeat })!;
    expect(returns.percent).toBeCloseTo((220 / 202 - 1) * 100, 2);
    expect(returns.apy).toBeCloseTo(((220 / 202) ** (365 / 10) - 1) * 100, 6);

    const repriced = createMiningCohortFinancialPosition({
      cohort,
      latestFrameId: cohort.id + NetworkConfig.framesPerCohort,
      liveArgonotRateMicrogons: 1_000_000n,
      frameDates: new Map(),
    });
    expect(calculateMiningSeatTermReturn({ position: repriced, bidAmount: cohort.microgonsBidPerSeat })).toEqual(
      returns,
    );
  });

  it('uses each seat bid rather than the cohort average for projected and final term returns', () => {
    const cohort = createMiningCohort({
      progress: 0,
      seatCountWon: 2,
      microgonsBidPerSeat: 100_000_000n,
      microgonsToBeMinedPerSeat: 200_000_000n,
      microgonsMinedTotal: 0n,
    });
    for (const completed of [false, true]) {
      const position = createMiningCohortFinancialPosition({
        cohort: { ...cohort, progress: completed ? 100 : 0, microgonsMinedTotal: completed ? 400_000_000n : 0n },
        latestFrameId: cohort.id + (completed ? NetworkConfig.framesPerCohort : 0),
        liveArgonotRateMicrogons: 3_000_000n,
        frameDates: new Map(),
      });
      const lowBid = calculateMiningSeatTermReturn({ position, bidAmount: 50_000_000n })!;
      const highBid = calculateMiningSeatTermReturn({ position, bidAmount: 150_000_000n })!;
      expect(lowBid.percent).toBe(300);
      expect(highBid.percent).toBeCloseTo((200 / 150 - 1) * 100, 2);
      expect(lowBid.apy).toBe((4 ** (365 / 10) - 1) * 100);
      expect(highBid.apy).toBeCloseTo(((200 / 150) ** (365 / 10) - 1) * 100, 6);
    }

    const floorPosition = createMiningCohortFinancialPosition({
      cohort: { ...cohort, microgonsToBeMinedPerSeat: 20_000_000n, micronotsToBeMinedPerSeat: 10_000_000n },
      latestFrameId: cohort.id,
      liveArgonotRateMicrogons: 3_000_000n,
      frameDates: new Map(),
    });
    expect(calculateMiningSeatTermReturn({ position: floorPosition, bidAmount: 50_000_000n })?.percent).toBe(0);
    expect(calculateMiningSeatTermReturn({ position: floorPosition, bidAmount: 150_000_000n })?.percent).toBe(0);
  });

  it('projects a newly started mining term and leaves unknown reward marks unavailable', () => {
    const cohort = createMiningCohort({
      progress: 0,
      transactionFeesTotal: 1_000_000n,
      microgonsBidPerSeat: 100_000_000n,
      microgonsToBeMinedPerSeat: 20_000_000n,
      micronotsToBeMinedPerSeat: 10_000_000n,
      microgonsMinedTotal: 0n,
      closingArgonotPrice: 0n,
    });
    const position = createMiningCohortFinancialPosition({
      cohort,
      latestFrameId: cohort.id,
      liveArgonotRateMicrogons: 3_000_000n,
      frameDates: new Map(),
    });
    expect(
      calculateMiningSeatTermReturn({ position: position, bidAmount: cohort.microgonsBidPerSeat })?.percent,
    ).toBeCloseTo((100 / 101 - 1) * 100, 2);

    const unpriced = createMiningCohortFinancialPosition({
      cohort,
      latestFrameId: cohort.id,
      frameDates: new Map(),
    });
    expect(
      calculateMiningSeatTermReturn({ position: unpriced, bidAmount: cohort.microgonsBidPerSeat }),
    ).toBeUndefined();

    const unpricedCompleted = createMiningCohortFinancialPosition({
      cohort: { ...cohort, progress: 100, micronotsMinedTotal: 10_000_000n },
      latestFrameId: cohort.id + NetworkConfig.framesPerCohort,
      liveArgonotRateMicrogons: 3_000_000n,
      frameDates: new Map(),
    });
    expect(
      calculateMiningSeatTermReturn({ position: unpricedCompleted, bidAmount: cohort.microgonsBidPerSeat }),
    ).toBeUndefined();
  });

  it('keeps newly activated collateral held while cohort details catch up', () => {
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [
        createMiningCohort({
          id: 12,
          progress: 30,
          micronotsStakedPerSeat: 7_000_000n,
          closingArgonotPrice: 0n,
        }),
      ],
      latestFrameId: 12,
      pendingBids: [],
      heldMicronots: 12_000_000n,
      liveArgonotRateMicrogons: 3_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 12_000_000n,
      frameDates: new Map([[12, new Date('2026-07-01T00:00:00Z')]]),
    });

    expect(positions).toContainEqual(
      expect.objectContaining({
        kind: 'mining-balance',
        lifecycle: 'held',
        asset: 'ARGNOT',
        amount: 5_000_000n,
        currentValue: 15_000_000n,
      }),
    );
    expect(positions.filter(position => position.kind === 'mining-argonot' && position.lifecycle === 'held')).toEqual([
      expect.objectContaining({ micronots: 7_000_000n }),
    ]);
  });

  it('uses live pending holds without requiring custody attribution', () => {
    const pendingBids = [0, 1].map(subAccountIndex => ({
      frameId: 21,
      confirmedAtBlockNumber: 500,
      address: `5miner-${subAccountIndex}`,
      subAccountIndex,
      microgonsPerSeat: 50_000_000n,
      micronotsStakedPerSeat: 5_000_000n,
      bidPosition: subAccountIndex,
      createdAt: '2026-07-14T00:00:00Z',
      updatedAt: '2026-07-14T00:00:00Z',
    }));
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [],
      latestFrameId: 21,
      pendingBids,
      heldMicronots: 4_000_000n,
      liveArgonotRateMicrogons: 3_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 10_000_000n,
      frameDates: new Map(),
      custodyTransfers: [
        createWalletTransfer({
          id: 9,
          amount: -10_000_000n,
          otherParty: '5miner',
          isInternal: true,
          microgonsForArgonot: 2_000_000n,
        }),
      ],
    });

    expect(
      positions.filter(position => position.kind === 'mining-bid').map(position => position.nativeStakedMicronots),
    ).toEqual([4_000_000n, 0n]);
    expect(reduceFinancialPositions(readySnapshots(positions)).groupSummaries.mining.currentValue).toBe(130_000_000n);
  });

  it('does not require released ARGNOT custody for a pending bid', () => {
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [],
      latestFrameId: 21,
      pendingBids: [
        {
          frameId: 21,
          confirmedAtBlockNumber: 500,
          address: '5miner',
          subAccountIndex: 0,
          microgonsPerSeat: 50_000_000n,
          micronotsStakedPerSeat: 10_000_000n,
          bidPosition: 0,
          createdAt: '2026-07-14T00:00:00Z',
          updatedAt: '2026-07-14T00:00:00Z',
        },
      ],
      heldMicronots: 0n,
      liveArgonotRateMicrogons: 3_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 0n,
      frameDates: new Map(),
    });

    expect(positions.find(position => position.kind === 'mining-bid')).toMatchObject({
      currentValue: 50_000_000n,
      investedCost: 50_000_000n,
    });
  });

  it('counts idle mining ARGN without treating it as an investment return', () => {
    const args = {
      cohorts: [],
      latestFrameId: 21,
      pendingBids: [],
      heldMicronots: 0n,
      liveArgonotRateMicrogons: 3_000_000n,
      miningBotAddress: '5miner',
      miningBotMicrogons: 2_000_000n,
      miningBotMicronots: 0n,
      frameDates: new Map<number, Date>(),
    };

    const positions = miningFinancials.createFinancialPositions(args);
    const mining = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.mining;

    expect(positions).toContainEqual(
      expect.objectContaining({
        kind: 'mining-balance',
        asset: 'ARGN',
        currentValue: 2_000_000n,
      }),
    );
    expect(mining.returnSummary.availability).toBe('not-applicable');
  });

  it('does not count held bid ARGN again as an idle mining balance', async () => {
    const registry = getOfflineRegistry();
    const account = createArgonAccount({
      address: '5miner',
      availableMicrogons: 100n,
      microgonHolds: [
        toPlain(
          registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
            'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
            {
              id: { MiningSlot: 'RegisterAsMiner' },
              amount: 40n,
            },
          ),
        ) as IArgonAccountBalance['microgonHolds'][number],
      ],
    });
    const financials = new MiningFinancials({
      load: vi.fn(),
      miningCohorts: [],
      latestFrameId: 21,
      currentFrameBids: [
        {
          frameId: 21,
          confirmedAtBlockNumber: 500,
          address: '5miner-0',
          subAccountIndex: 0,
          microgonsPerSeat: 40n,
          micronotsStakedPerSeat: 0n,
          bidPosition: 0,
          createdAt: '2026-07-14T00:00:00Z',
          updatedAt: '2026-07-14T00:00:00Z',
        },
      ],
      currency: { microgonsPer: { ARGNOT: 0n } },
      miningFrames: { getFrameDate: vi.fn() },
      financialCohortFrames: [],
      financialProcessedFrames: {},
    } as any);

    const positions = await financials.loadPositions({
      accounts: [account],
      frameId: 21,
      miningBotAddress: '5miner',
      hasConfirmedHistoryCoverage: false,
    });

    expect(positions.find(position => position.kind === 'mining-balance')).toMatchObject({
      asset: 'ARGN',
      currentValue: 60n,
    });
    expect(reduceFinancialPositions(readySnapshots(positions)).groupSummaries.mining.currentValue).toBe(100n);
  });

  it('retires a completed mining seat while withholding RTD when its closing ARGNOT mark is missing', () => {
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [
        createMiningCohort({
          transactionFeesTotal: 1_000_000n,
          microgonsBidPerSeat: 100_000_000n,
          microgonsToBeMinedPerSeat: 10_000_000n,
          micronotsToBeMinedPerSeat: 10_000_000n,
          closingArgonotPrice: 0n,
          micronotsMinedTotal: 10_000_000n,
          microgonsMinedTotal: 100_000_000n,
        }),
      ],
      latestFrameId: 22,
      pendingBids: [],
      heldMicronots: 0n,
      liveArgonotRateMicrogons: 3_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 20_000_000n,
      frameDates: new Map([
        [12, new Date('2026-07-01T00:00:00Z')],
        [22, new Date('2026-07-11T00:00:00Z')],
      ]),
    });
    const aggregate = reduceFinancialPositions(readySnapshots(positions));
    const mining = aggregate.groupSummaries.mining;

    expect(positions[0]).toMatchObject({
      kind: 'mining-cohort',
      currentValue: 0n,
      settledPrincipalValue: 0n,
    });
    const collateral = positions.find(
      position => position.kind === 'mining-argonot' && position.source === 'collateral',
    );
    const rewards = positions.find(position => position.kind === 'mining-argonot' && position.source === 'rewards');

    expect(collateral).toMatchObject({
      lifecycle: 'active',
      currentValue: 30_000_000n,
      investedCost: 20_000_000n,
    });
    expect(rewards).toMatchObject({
      lifecycle: 'active',
      currentValue: 30_000_000n,
      investedCost: undefined,
    });
    expect(mining?.returnSummary.availability).toBe('unavailable');
    expect(mining?.returnSummary.returnAmount).toBeUndefined();
  });

  it('keeps unbased mining ARGNOT in net worth without making the investment return partial', () => {
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [
        createMiningCohort({
          progress: 30,
          micronotsStakedPerSeat: 7_000_000n,
          microgonsBidPerSeat: 100_000_000n,
          microgonsToBeMinedPerSeat: 10_000_000n,
          micronotsToBeMinedPerSeat: 10_000_000n,
          closingArgonotPrice: 0n,
          microgonsMinedTotal: 10_000_000n,
          updatedAt: '2026-07-01T00:00:00Z',
        }),
      ],
      latestFrameId: 12,
      pendingBids: [],
      heldMicronots: 7_000_000n,
      liveArgonotRateMicrogons: 3_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 10_000_000n,
      frameDates: new Map([[12, new Date('2026-07-01T00:00:00Z')]]),
      hasConfirmedHistoryCoverage: false,
    });
    const custody = positions.filter(position => position.kind === 'mining-argonot');
    const unbasedBalance = positions.find(position => {
      return position.kind === 'mining-balance' && position.asset === 'ARGNOT';
    });
    const mining = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.mining;

    expect(custody).toEqual([
      expect.objectContaining({
        source: 'collateral',
        lifecycle: 'held',
        currentValue: 21_000_000n,
        investedCost: 14_000_000n,
        micronots: 7_000_000n,
      }),
    ]);
    expect(unbasedBalance).toMatchObject({
      lifecycle: 'available',
      currentValue: 9_000_000n,
      amount: 3_000_000n,
    });
    expect(mining.currentValue).toBe(100_000_000n);
    expect(mining.returnSummary.availability).toBe('available');
  });

  it('does not publish released mining ARGNOT that left without a recovered custody boundary', () => {
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [createMiningCohort()],
      latestFrameId: 22,
      pendingBids: [],
      heldMicronots: 0n,
      liveArgonotRateMicrogons: 4_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 0n,
      frameDates: new Map([
        [12, new Date('2026-07-01T00:00:00Z')],
        [22, new Date('2026-07-11T00:00:00Z')],
      ]),
    });

    expect(positions.filter(position => position.kind === 'mining-argonot')).toEqual([]);
  });

  it('compounds finalized vault revenue across a frame with no payout', async () => {
    const previousNetwork = NetworkConfig.networkName!;
    onTestFinished(() => {
      NetworkConfig.setNetwork(previousNetwork);
      vi.useRealTimers();
    });
    NetworkConfig.setNetwork('mainnet');
    vi.useFakeTimers();
    vi.setSystemTime('2026-01-04T00:00:00Z');

    const frame: IVaultFrameStats = {
      frameId: 1,
      securitization: 1_000n,
      securitizationActivated: 1_000n,
      bitcoinFeeRevenue: 0n,
      bitcoinFeeCouponValueUsed: 0n,
      bitcoinLocksCreated: 0,
      treasuryPool: { vaultEarnings: 100n, totalEarnings: 100n, externalCapital: 0n, vaultCapital: 1_000n },
    };
    const stats: IAllVaultStats = {
      synchedToFrame: 1,
      argonotStakingByFrame: [],
      vaultsById: {
        1: {
          openedTick: 0,
          baseline: { feeRevenue: 0n, bitcoinLocks: 0 },
          changesByFrame: [
            { ...frame, frameId: 3, treasuryPool: { ...frame.treasuryPool, vaultEarnings: 200n } },
            frame,
          ],
        },
      },
    };
    const miningFrames = financialFrames([0, 1, 2, 3, 4, 5]);
    const vault = {
      vaults: {
        operatorNamesByVaultId: {},
        miningFrames: { getForTick: () => 0, frames: miningFrames.frames, framesById: miningFrames.framesById },
        stats,
      },
      get createdVault() {
        return positionArgs.liveVault;
      },
      data: { stats: stats.vaultsById[1] },
      loadPublishedFinancialHistory: async () => ({
        capital: positionArgs.capitalHistory!,
        revenue: positionArgs.revenueHistory!,
        revenueCoverage: { fromBlock: 0, throughBlock: 100 },
      }),
      pendingRevenueFrames: [],
    };
    const source = new VaultFinancials(vault as any, {
      lastFinalizedCompletedFrameId: 3,
      data: { bondLots: [], bondHistory: [], dailyEarnings: [], isLoaded: true },
    });
    const startedAt = new Date('2026-01-01T00:00:00Z');
    const positionArgs: Parameters<VaultFinancials['createFinancialPositions']>[0] = {
      liveVault: { vaultId: 1, openedTick: 0, securitization: 1_000n, isClosed: false } as Vault,
      account: createArgonAccount({ microgonVaultHold: 1_000n }),
      capitalHistory: [
        {
          id: 1,
          walletAddress: '5test',
          vaultId: 1,
          eventType: 'created',
          securitization: 1_000n,
          blockNumber: 1,
          blockHash: '0x1',
          blockTime: startedAt,
          createdAt: startedAt,
        },
      ],
      revenueHistory: [
        {
          id: 1,
          amount: 300n,
          source: 'vaultCollect',
          blockNumber: 2,
          blockHash: '0x2',
          blockTime: startedAt,
          createdAt: startedAt,
          updatedAt: startedAt,
        },
      ],
    };
    const [initial] = source.createFinancialPositions(positionArgs);
    const initialApy = calculatePositionReturn([initial]).apy;
    expect(Math.log1p(initialApy! / 100)).toBeCloseTo(Math.log(1.1) * 365);

    stats.synchedToFrame = 3;
    stats.revenueBackfill = { nextFrame: 3, throughFrame: 3 };
    const [backfilling] = source.createFinancialPositions(positionArgs);
    expect(calculatePositionReturn([backfilling]).apy).toBe(initialApy);

    delete stats.revenueBackfill;
    const latestFrame = stats.vaultsById[1].changesByFrame[0];
    latestFrame.bitcoinFeeCouponValueUsed = undefined;
    const [incompleteFrame] = source.createFinancialPositions(positionArgs);
    expect(incompleteFrame).toMatchObject({ kind: 'vault', dailyReturnPeriodDays: 2 });
    expect(Math.log1p(calculatePositionReturn([incompleteFrame]).apy! / 100)).toBeCloseTo(Math.log(1.1) * (365 / 2));

    latestFrame.bitcoinFeeCouponValueUsed = 0n;
    const [position] = source.createFinancialPositions(positionArgs);
    const returns = calculatePositionReturn([position]);
    expect(returns.percent).toBe(30);
    expect(Math.log1p(returns.apy! / 100)).toBeCloseTo(Math.log(1.1 * 1.2) * (365 / 3));

    const collections = [2, 4].map((frameId, index) => ({
      frameId,
      account: '5test',
      recipient: '5test',
      blockNumber: frameId * 10,
      blockHash: `0x${frameId}`,
      blockTime: new Date(Date.UTC(2026, 0, frameId + 1)),
      extrinsicIndex: 0,
      collectionIndex: 0,
      withheld: emptyCollectAmounts(),
      amounts: { ...emptyCollectAmounts(), vaultEarnings: index === 0 ? 100n : 200n },
    }));
    const collectedReturns = await source.loadCollectionReturns(collections, '5test');
    expect(Math.log1p(calculateRecognizedPerformance(collectedReturns)!.apy! / 100)).toBeCloseTo(
      Math.log(1.1 * 1.2) * (365 / 3),
    );
    const reducedCollections = [
      {
        ...collections[0],
        amounts: { ...emptyCollectAmounts(), vaultEarnings: 50n },
        withheld: { ...emptyCollectAmounts(), vaultEarnings: 50n },
      },
      collections[1],
    ];
    const netCheckpoints = await source.loadCollectionReturns(reducedCollections, '5test');
    const netReturn = calculatePositionReturn([position], { positions: [position], returnCheckpoints: netCheckpoints });
    expect(Math.log1p(netReturn.apy! / 100)).toBeCloseTo(Math.log(1.05 * 1.2) * (365 / 3));

    const [closed] = source.createFinancialPositions({
      ...positionArgs,
      liveVault: undefined,
      capitalHistory: [
        ...positionArgs.capitalHistory!,
        {
          ...positionArgs.capitalHistory![0],
          id: 2,
          eventType: 'closed',
          securitizationRemaining: 0n,
          securitizationReleased: 1_000n,
          blockNumber: 4,
          blockTime: new Date('2026-02-01T00:00:00Z'),
        },
      ],
    });
    expect(closed).toMatchObject({ kind: 'vault', dailyReturnPeriodDays: 3 });
    expect(Math.log1p(calculatePositionReturn([closed]).apy! / 100)).toBeCloseTo(Math.log(1.1 * 1.2) * (365 / 3));

    const [lost] = source.createFinancialPositions({
      ...positionArgs,
      liveVault: { ...positionArgs.liveVault!, securitization: 500n } as Vault,
      account: createArgonAccount({ microgonVaultHold: 500n }),
      capitalHistory: [
        ...positionArgs.capitalHistory!,
        {
          ...positionArgs.capitalHistory![0],
          id: 2,
          eventType: 'capitalLost',
          amount: 500n,
          blockNumber: 4,
          blockTime: new Date('2026-01-04T00:00:00Z'),
        },
      ],
    });
    const book = new FinancialPositionBook();
    book.setScope({ ownedAccounts: ['5test'] });
    const observation = { observedAt: new Date('2026-01-04T00:00:00Z') };
    book.publish(book.beginRefresh('vaulting'), [position], observation);
    book.publish(book.beginRefresh('vaulting'), [lost], observation);
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.vaulting.returnSummary).toMatchObject({
      availability: 'available',
      percent: -20,
      apy: undefined,
    });
  });

  it.each([
    { specVersion: 164, age: 0 },
    { specVersion: 165, age: NetworkConfig.framesPerCohort - 1 },
  ])(
    'uses full mining capital and charges only the covered day, runtime $specVersion at seat age $age',
    async ({ specVersion, age }) => {
      const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
      const cohort = createMiningCohort({
        id: 100,
        seatCountWon: 2,
        microgonsBidPerSeat: 100_000_000n,
        micronotsStakedPerSeat: 10_000_000n,
        transactionFeesTotal: 100_000n,
      });
      const earnedFrame = cohort.id + age;
      const cutoff = earnedFrame + 1;
      const frames = financialFrames(
        Array.from({ length: 14 }, (_, day) => 100 + day),
        dayMillis,
      );
      const rewards = {
        cohortId: cohort.id,
        frameId: earnedFrame,
        blocksMinedTotal: 1,
        microgonsMinedTotal: age === 0 ? 20_400_000n : 20_300_000n,
        micronotsMinedTotal: 50_000n,
        microgonsMintedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      };
      const position = createMiningCohortFinancialPosition({
        cohort,
        frameRewards: [rewards],
        processedFrames: { [earnedFrame]: true },
        latestFrameId: cutoff + 1,
        liveArgonotRateMicrogons: 2_000_000n,
        frameDates: new Map(frames.frames.map(frame => [frame.frameId, frame.dateStart])),
      });
      const newerSeats = createMiningCohortFinancialPosition({
        cohort: { ...cohort, id: cutoff, microgonsBidPerSeat: 1_000_000_000n },
        latestFrameId: cutoff + 1,
        frameDates: new Map(frames.frames.map(frame => [frame.frameId, frame.dateStart])),
      });
      const previous: IAccountCollectionRecord = {
        account: '5synthetic-miner',
        recipient: '5synthetic-miner',
        blockNumber: earnedFrame * 10 + 1,
        blockHash: '0xprior-mining',
        frameId: earnedFrame,
        blockTime: frames.getFrameDate(earnedFrame),
        extrinsicIndex: 0,
        collectionIndex: 0,
        withheld: emptyCollectAmounts(),
        amounts: { ...emptyCollectAmounts(), miningEarnings: 1n },
      };
      const registry = new TypeRegistry();
      const source = await readRuntimeSource(specVersion === 164 ? '1.8.2' : '1.8.2-dev.9ab30a22');
      registry.setMetadata(new Metadata(registry, JSON.parse(source.metadataSource!).result));
      let accountCommitments;
      if (specVersion === 164) {
        accountCommitments = { activated: async () => registry.createType('bool', false) };
      } else {
        accountCommitments = {
          programState: async () => registry.createType('PalletAccountCommitmentsProgramStatus', 'Inactive'),
        };
      }
      const client = runtimeClient({
        registry,
        consts: {
          miningSlot: { framesPerMiningTerm: registry.createType('u32', NetworkConfig.framesPerCohort) },
          treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 2) },
        },
        query: {
          accountCommitments,
          stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
          treasuryPositions: {
            positionsByAccount: {
              multi: async () => [
                registry.createType('Option<PalletTreasuryPositionsPosition>', {
                  miningCostBasisMicrogons: cohort.microgonsBidPerSeat * BigInt(cohort.seatCountWon),
                  collected: previous.amounts,
                  pendingMiningRewards: [
                    {
                      frameId: earnedFrame,
                      microgons: rewards.microgonsMinedTotal,
                      micronots: rewards.micronotsMinedTotal,
                    },
                    // The next frame is still waiting for its closing mint index.
                    { frameId: cutoff, microgons: 100_000_000n, micronots: 0n },
                  ],
                }),
              ],
            },
            earningsIndexes: async () =>
              registry.createType('PalletTreasuryPositionsEarningsIndexState', { startFrame: cohort.id }),
            miningMintIndex: async () =>
              registry.createType('PalletTreasuryPositionsMiningMintIndexState', { lastProcessedFrame: earnedFrame }),
            miningArgonotPriceByFrame: {
              multi: async () => [
                registry.createType('Option<PalletTreasuryPositionsMiningArgonotFrame>', {
                  microgonsPerArgonot: 1_000_000n,
                  pendingAccounts: 1,
                }),
              ],
            },
          },
        },
      }) as unknown as ArgonCurrentQueryClient;
      const accountEarnings = await new TreasuryPositions().readAccounts(client, [previous.account], {
        frameId: cutoff + 1,
      });
      const amounts = accountEarnings[0].available;
      const payout = projectCollectionPayout({
        payments: [
          { account: previous.account, amounts, frameId: cutoff + 1, blockTime: frames.getFrameDate(cutoff + 1) },
        ],
        accountEarnings,
        commitments: new Map([
          [
            previous.account,
            {
              status: 'not-activated',
              defaultAccount: previous.account,
              rewardShareParts: 1_000_000,
            },
          ],
        ]),
      })!;
      const args = {
        groups: reduceFinancialPositions(readySnapshots([position, newerSeats])).groups,
        collections: [previous],
        accountEarnings,
        miningFrames: frames,
        argonotPriceMicrogons: 2_000_000n,
      };
      const pending = calculateCollectionEarnings({ ...args, payments: payout.payments });
      const mining = pending.rows.get('miningEarnings');
      expect(mining).toMatchObject({
        eligibleCapitalInvested: 240_000_000n,
        totalProfits: 400_000n,
        percent: expect.closeTo((0.4 / 240) * 100, 12),
        isPartial: false,
      });
      expect(mining?.apy).toBeCloseTo(((1 + 0.4 / 240) ** 365 - 1) * 100, 8);
      const receipt: IAccountCollectionRecord = {
        ...previous,
        frameId: cutoff,
        blockNumber: cutoff * 10 + 1,
        blockHash: '0xcurrent-mining',
        blockTime: frames.getFrameDate(cutoff),
        amounts,
      };
      expect(calculateCollectionEarnings({ ...args, payments: [{ ...receipt, receipts: [receipt] }] })).toEqual(
        pending,
      );
      const firstBlockReceipt = {
        ...receipt,
        frameId: cutoff + 1,
        blockNumber: (cutoff + 1) * 10,
        blockTime: frames.getFrameDate(cutoff + 1),
      };
      expect(
        calculateCollectionEarnings({ ...args, payments: [{ ...firstBlockReceipt, receipts: [firstBlockReceipt] }] }),
      ).toEqual(pending);
      const withholding = { ...emptyCollectAmounts(), miningEarnings: 100_000n };
      const reduced = calculateCollectionEarnings({
        ...args,
        payments: [
          {
            ...payout.payments[0],
            amounts: { ...amounts, miningEarnings: amounts.miningEarnings - 100_000n },
            withheld: withholding,
          },
        ],
      });
      expect(reduced.total).toMatchObject({ totalProfits: 300_000n, eligibleCapitalInvested: 240_000_000n });
      expect(
        calculateCollectionEarnings({
          ...args,
          payments: [{ ...payout.payments[0], miningSettledThroughFrame: undefined }],
        }).total,
      ).toBeUndefined();
      delete position.processedFrames;
      expect(calculateCollectionEarnings({ ...args, payments: payout.payments }).total).toBeUndefined();
    },
  );

  it('keeps portfolio mining history while Collect uses full target-priced capital and completed days', () => {
    const cohort = createMiningCohort({
      progress: 20,
      microgonsMinedTotal: 7_000_000n,
      micronotsMinedTotal: 2_000_000n,
    });
    const cohortFrames = [
      { frameId: 12, microgonsMinedTotal: 4_000_000n, microgonToArgonot: [1_000_000n] },
      { frameId: 13, microgonsMinedTotal: 3_000_000n, microgonToArgonot: [4_000_000n] },
    ].map(frame => ({
      cohortId: cohort.id,
      blocksMinedTotal: 1,
      micronotsMinedTotal: 1_000_000n,
      microgonsMintedTotal: 0n,
      microgonFeesCollectedTotal: 0n,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      ...frame,
    }));
    const args = {
      cohorts: [cohort],
      cohortFrames,
      processedFrames: { 12: true, 13: true } as Record<number, boolean>,
      argonotPrices: new Map([
        [12, 1_000_000n],
        [13, 4_000_000n],
      ]),
      latestFrameId: 14,
      pendingBids: [],
      heldMicronots: 10_000_000n,
      liveArgonotRateMicrogons: 3_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 10_000_000n,
      frameDates: new Map([[12, new Date('2026-01-01T00:00:00Z')]]),
    };
    const positions = miningFinancials.createFinancialPositions(args);
    const cohortPosition = positions.find(position => position.kind === 'mining-cohort')!;
    const returns = calculatePositionReturn([cohortPosition]);

    expect(returns.percent).toBe(45);
    expect(Math.log1p(returns.apy! / 100)).toBeCloseTo(Math.log(1.15 * 1.25) * (365 / 2));

    const miningFrames = financialFrames([12, 13, 14, 15]);
    const grossMining = calculateCollectionEarnings({
      payments: [
        {
          account: '5miner',
          amounts: { ...emptyCollectAmounts(), miningEarnings: 50_000n, miningMints: 10_000n, miningMicronots: 1_000n },
          blockTime: new Date(
            new Date(cohortPosition.startedAt!).getTime() +
              2 * NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis,
          ),
        },
      ],
      groups: reduceFinancialPositions(readySnapshots(positions)).groups,
      collections: [],
      miningFrames: financialFrames([12, 13, 14, 15], NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis),
      argonotPriceMicrogons: 2_000_000n,
    });
    expect(grossMining.rows.get('miningEarnings')).toMatchObject({
      totalProfits: 7_000_000n,
      percent: 17.5,
      isPartial: false,
    });
    expect(grossMining.total?.apy).toBeCloseTo(((1 + 7_000_000 / 40_000_000) ** (365 / 2) - 1) * 100);

    const resumedFrames = financialFrames(
      [12, 13, 14, 15],
      NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis,
    );
    for (const frame of resumedFrames.frames) {
      if (frame.frameId === 12) continue;
      const pauseMillis = 7 * 86_400_000;
      frame.frameStartTick += pauseMillis / NetworkConfig.tickMillis;
      frame.dateStart = new Date(frame.dateStart.getTime() + pauseMillis);
    }
    const midFrameCollection = calculateCollectionEarnings({
      payments: [
        {
          account: '5miner',
          amounts: { ...emptyCollectAmounts(), miningEarnings: 50_000n, miningMints: 10_000n, miningMicronots: 1_000n },
          blockTime: new Date(
            (resumedFrames.getFrameDate(14).getTime() + resumedFrames.getFrameDate(15).getTime()) / 2,
          ),
        },
      ],
      groups: reduceFinancialPositions(readySnapshots(positions)).groups,
      collections: [],
      miningFrames: resumedFrames,
      argonotPriceMicrogons: 2_000_000n,
    });
    expect(midFrameCollection.total?.apy).toBe(grossMining.total?.apy);
    const collections = [13, 14].map((frameId, index) => ({
      frameId,
      account: '5miner',
      recipient: '5miner',
      blockNumber: frameId * 10 + 1,
      blockHash: `0x${frameId}`,
      blockTime: miningFrames.getFrameDate(frameId),
      extrinsicIndex: 0,
      collectionIndex: 0,
      withheld: emptyCollectAmounts(),
      amounts: {
        ...emptyCollectAmounts(),
        miningEarnings: index === 0 ? 4_000_000n : 3_000_000n,
        miningMicronots: 1_000_000n,
      },
    }));
    const history = {
      miningCohorts: args.cohorts,
      financialCohortFrames: args.cohortFrames,
      financialProcessedFrames: args.processedFrames,
      financialArgonotPrices: args.argonotPrices,
      miningFrames,
    };
    const book = new FinancialPositionBook();
    book.setScope({ ownedAccounts: ['5miner'] });
    const initial = createMiningCollectionReturns(history, collections, '5miner');
    for (const frame of miningFrames.frames) frame.firstBlockNumber = null;
    expect(
      createMiningCollectionReturns(history, collections, '5miner').every(checkpoint => !checkpoint.investments),
    ).toBe(true);
    for (const frame of miningFrames.frames) frame.firstBlockNumber = frame.frameId * 10;
    expect(
      createMiningCollectionReturns({ ...history, miningCohorts: [] }, collections, '5miner').every(
        snapshot => snapshot.investments === undefined,
      ),
    ).toBe(true);
    book.commit([
      {
        refresh: book.beginRefresh('mining'),
        positions,
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: initial,
      },
    ]);
    const collected = reduceFinancialPositions(book.snapshots).groupSummaries.mining.returnSummary.apy;
    expect(Math.log1p(collected! / 100)).toBeCloseTo(Math.log(1.15 * 1.25) * (365 / 2));
    const incompleteBond: IFinancialCollectionReturn = {
      categories: ['bondEarnings'],
      collection: { ...collections[1], amounts: { ...emptyCollectAmounts(), bondEarnings: 1n } },
    };
    expect(calculateRecognizedPerformance([...initial, incompleteBond])).toMatchObject({
      apy: collected,
      isPartial: true,
    });
    book.commit([
      {
        refresh: book.beginRefresh('bonds'),
        positions: [],
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: [incompleteBond],
      },
    ]);
    expect(reduceFinancialPositions(book.snapshots).accountReturn).toMatchObject({
      apy: collected,
      availability: 'partial',
    });
    const unpricedTerm = {
      categories: ['stabilizerBuyEarnings'],
      collection: { ...collections[1], amounts: { ...emptyCollectAmounts(), stabilizerBuyEarnings: 10n } },
      investments: [
        {
          positionId: 'stabilizer:5miner:frame:12',
          startingDate: collections[0].blockTime,
          endingDate: collections[1].blockTime,
          startingCapital: 100n,
          endingCapital: 110n,
          termDays: null,
        },
      ],
    } satisfies IFinancialCollectionReturn;
    expect(calculateRecognizedPerformance([...initial, unpricedTerm])).toMatchObject({
      apy: collected,
      isPartial: true,
    });
    expect(initial[0].investments?.[0].dailyReturnPeriodDays).toBe(1);
    expect(initial[1].investments?.[0].dailyReturnPeriodDays).toBe(2);
    // New rewards, a new cohort and a new price do not enter an earlier collection's calculation.
    history.miningCohorts = [
      { ...cohort, progress: 30, microgonsMinedTotal: 27_000_000n, micronotsMinedTotal: 3_000_000n },
      createMiningCohort({ id: 14, progress: 10, microgonsMinedTotal: 0n }),
    ];
    history.financialCohortFrames = [
      ...cohortFrames,
      { ...cohortFrames[0], frameId: 14, microgonsMinedTotal: 20_000_000n, microgonToArgonot: [8_000_000n] },
    ];
    history.financialProcessedFrames = { ...args.processedFrames, 14: true };
    history.financialArgonotPrices.set(14, 8_000_000n);
    const futurePositions = miningFinancials.createFinancialPositions({
      ...args,
      cohorts: history.miningCohorts,
      cohortFrames: history.financialCohortFrames,
      processedFrames: { ...args.processedFrames, 14: true },
      argonotPrices: history.financialArgonotPrices,
      heldMicronots: 20_000_000n,
      miningBotMicronots: 20_000_000n,
      latestFrameId: 15,
      liveArgonotRateMicrogons: 100_000_000n,
    });
    book.commit([
      {
        refresh: book.beginRefresh('mining'),
        positions: futurePositions,
        observation: { observedAt: miningFrames.getFrameDate(15) },
        returnCheckpoints: createMiningCollectionReturns(history, collections, '5miner'),
      },
    ]);
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.mining.returnSummary.apy).toBe(collected);
    expect(reduceFinancialPositions(book.snapshots).accountReturn.apy).toBe(collected);

    collections.push({
      ...collections[1],
      blockNumber: 151,
      frameId: 15,
      blockHash: '0x15',
      blockTime: miningFrames.getFrameDate(15),
      amounts: { ...emptyCollectAmounts(), miningEarnings: 20_000_000n, miningMicronots: 1_000_000n },
    });
    history.financialArgonotPrices.delete(13);
    book.commit([
      {
        refresh: book.beginRefresh('mining'),
        positions: futurePositions,
        observation: { observedAt: collections[2].blockTime },
        returnCheckpoints: createMiningCollectionReturns(history, collections, '5miner'),
      },
    ]);
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.mining.returnSummary).toMatchObject({
      apy: collected,
      isStale: true,
    });

    // A freshly opened portfolio has no in-memory APY. Frame 12 is still fully priced.
    const restored = calculateRecognizedPerformance(createMiningCollectionReturns(history, collections, '5miner'));
    expect(restored?.isStale).toBe(true);
    expect(Math.log1p(restored!.apy! / 100)).toBeCloseTo(Math.log(1.15) * 365);

    history.financialArgonotPrices.set(13, 4_000_000n);
    book.commit([
      {
        refresh: book.beginRefresh('mining'),
        positions: futurePositions,
        observation: { observedAt: collections[2].blockTime },
        returnCheckpoints: createMiningCollectionReturns(history, collections, '5miner'),
      },
    ]);
    const updated = reduceFinancialPositions(book.snapshots).groupSummaries.mining.returnSummary;
    const expected = ((((1.15 * 1.25 * 2.3) ** (365 / 3) - 1) * 3 + (0.9 ** 365 - 1)) * 100) / 4;
    expect(Math.log1p(updated.apy! / 100)).toBeCloseTo(Math.log1p(expected / 100));
    expect(updated.isStale).not.toBe(true);

    const unpriced = miningFinancials.createFinancialPositions({ ...args, argonotPrices: new Map([[12, 1_000_000n]]) });
    expect(calculatePositionReturn(unpriced).apy).toBeUndefined();

    const pricedTerm = {
      ...unpricedTerm,
      investments: unpricedTerm.investments.map(investment => ({ ...investment, termDays: 10 })),
    };
    book.commit([
      {
        refresh: book.beginRefresh('stabilizer'),
        positions: [],
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: [pricedTerm],
      },
    ]);
    const withStabilizerApy = reduceFinancialPositions(book.snapshots).accountReturn.apy;
    book.commit([
      {
        refresh: book.beginRefresh('stabilizer'),
        positions: [],
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: [unpricedTerm],
      },
    ]);
    expect(reduceFinancialPositions(book.snapshots).accountReturn.apy).toBe(withStabilizerApy);
  });

  it('keeps each mining settlement’s withholding out of daily APY without sharing bid recovery', () => {
    const bid = 30_000_000n * BigInt(NetworkConfig.framesPerCohort);
    const cohort = createMiningCohort({
      microgonsBidPerSeat: bid,
      progress: 30,
      microgonsMinedTotal: 90_000_000n,
      microgonsMintedTotal: 40_000_000n,
      microgonFeesCollectedTotal: 10_000_000n,
      micronotsMinedTotal: 30_000_000n,
    });
    const miningFrames = financialFrames([12, 13, 14, 15]);
    const argonotPrices = new Map([
      [12, 2_000_000n],
      [13, 3_000_000n],
      [14, 4_000_000n],
    ]);
    const cohortFrames = [
      { frameId: 12, microgonsMinedTotal: 20_000_000n, microgonsMintedTotal: 0n, microgonFeesCollectedTotal: 0n },
      {
        frameId: 13,
        microgonsMinedTotal: 30_000_000n,
        microgonsMintedTotal: 20_000_000n,
        microgonFeesCollectedTotal: 10_000_000n,
      },
      {
        frameId: 14,
        microgonsMinedTotal: 40_000_000n,
        microgonsMintedTotal: 20_000_000n,
        microgonFeesCollectedTotal: 0n,
      },
    ].map(frame => ({
      ...frame,
      cohortId: cohort.id,
      blocksMinedTotal: 1,
      micronotsMinedTotal: 10_000_000n,
      microgonToArgonot: [argonotPrices.get(frame.frameId)!],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }));
    const history = {
      miningCohorts: [cohort],
      financialCohortFrames: cohortFrames,
      financialProcessedFrames: { 12: true, 13: true, 14: true },
      financialArgonotPrices: argonotPrices,
      miningFrames,
    };
    const collections: IAccountCollectionRecord[] = [
      {
        ...emptyCollectAmounts(),
        miningEarnings: 0n,
        miningMints: 0n,
        miningMicronots: 50_000n,
      },
      { ...emptyCollectAmounts(), miningEarnings: 10_000_000n, miningMints: 5_000_000n, miningMicronots: 5_000_000n },
      { ...emptyCollectAmounts(), miningEarnings: 20_000_000n, miningMints: 10_000_000n, miningMicronots: 10_000_000n },
    ].map((amounts, index) => ({
      account: '5miner',
      recipient: '5miner',
      frameId: 13 + index,
      blockNumber: (13 + index) * 10 + 1,
      blockHash: `0x${13 + index}`,
      blockTime: miningFrames.getFrameDate(13 + index),
      extrinsicIndex: 0,
      collectionIndex: 0,
      amounts,
      withheld: [
        { ...emptyCollectAmounts(), miningMicronots: 4_950_000n },
        { ...emptyCollectAmounts(), miningEarnings: 10_000_000n, miningMints: 5_000_000n, miningMicronots: 5_000_000n },
        emptyCollectAmounts(),
      ][index],
    }));
    const [position] = miningFinancials.createFinancialPositions({
      cohorts: [cohort],
      cohortFrames,
      processedFrames: history.financialProcessedFrames,
      argonotPrices: history.financialArgonotPrices,
      latestFrameId: 15,
      pendingBids: [],
      heldMicronots: 10_000_000n,
      miningBotMicronots: 10_000_000n,
      miningBotAddress: '5miner',
      frameDates: new Map([[12, miningFrames.getFrameDate(12)]]),
      liveArgonotRateMicrogons: 4_000_000n,
    });

    const first = createMiningCollectionReturns(history, collections.slice(0, 1), '5miner');
    expect(first[0].investments?.[0].dailyReturns).toEqual([{ startingCapital: bid, endingCapital: bid + 100_000n }]);
    expect(
      Math.log1p(
        calculatePositionReturn([position], {
          positions: [position],
          returnCheckpoints: first,
        }).apy! / 100,
      ),
    ).toBeCloseTo(Math.log1p(100_000 / Number(bid)) * 365);

    const pendingRepair = { ...collections[1] };
    delete pendingRepair.withheld;
    const incomplete = createMiningCollectionReturns(history, [collections[0], pendingRepair], '5miner');
    const pendingReturn = calculatePositionReturn([position], { positions: [position], returnCheckpoints: incomplete });
    expect(pendingReturn.apy).toBe(
      calculatePositionReturn([position], { positions: [position], returnCheckpoints: first }).apy,
    );
    expect(pendingReturn.isStale).toBe(true);

    const partial = createMiningCollectionReturns(history, collections.slice(0, 2), '5miner');
    const repairedReturn = calculatePositionReturn([position], { positions: [position], returnCheckpoints: partial });
    expect(repairedReturn.apy).not.toBe(pendingReturn.apy);
    expect(repairedReturn.isStale).not.toBe(true);
    expect(partial.at(-1)?.investments?.[0].dailyReturns).toEqual([
      { startingCapital: bid, endingCapital: bid + 100_000n },
      { startingCapital: bid, endingCapital: bid + 30_000_000n },
    ]);

    const final = createMiningCollectionReturns(history, collections, '5miner');
    const investment = final.at(-1)?.investments?.[0];
    expect(investment?.dailyReturns).toEqual([
      { startingCapital: bid, endingCapital: bid + 100_000n },
      { startingCapital: bid, endingCapital: bid + 30_000_000n },
      { startingCapital: bid, endingCapital: bid + 70_000_000n },
    ]);
    expect(investment?.endingCapital).toBe(bid + 100_100_000n);
    const returned = calculatePositionReturn([position], { positions: [position], returnCheckpoints: final });
    const expectedGrowth =
      (1 + 100_000 / Number(bid)) * (1 + 30_000_000 / Number(bid)) * (1 + 70_000_000 / Number(bid));
    expect(Math.log1p(returned.apy! / 100)).toBeCloseTo((Math.log(expectedGrowth) * 365) / 3);

    // At the runtime's 1% floor, a native profit below 100 units can be withheld in full.
    const tinyHistory = {
      ...history,
      miningCohorts: [
        createMiningCohort({
          microgonsBidPerSeat: bid / 100_000n,
          microgonsMinedTotal: 200n,
          micronotsMinedTotal: 100n,
          progress: 10,
        }),
      ],
      financialCohortFrames: [{ ...cohortFrames[0], microgonsMinedTotal: 200n, micronotsMinedTotal: 100n }],
    };
    const tinyReceipt = {
      ...collections[0],
      amounts: emptyCollectAmounts(),
      withheld: { ...emptyCollectAmounts(), miningMicronots: 50n },
    };
    const tiny = createMiningCollectionReturns(tinyHistory, [tinyReceipt], '5miner');
    expect(tiny[0].investments?.[0].dailyReturns).toEqual([
      {
        startingCapital: bid / 100_000n,
        endingCapital: bid / 100_000n,
      },
    ]);

    // A first-block Collect still has the preceding frame pending; the next receipt settles it.
    const firstBlockReceipt = {
      ...collections[0],
      frameId: 14,
      blockNumber: 140,
      blockTime: miningFrames.getFrameDate(14),
    };
    const firstBlock = createMiningCollectionReturns(history, [firstBlockReceipt], '5miner');
    expect(firstBlock[0].investments).toEqual(first[0].investments);
    const carried = createMiningCollectionReturns(history, [firstBlockReceipt, ...collections.slice(1)], '5miner');
    expect(carried.at(-1)?.investments).toEqual(final.at(-1)?.investments);

    // Matching aggregate totals cannot prove two frames' different ARGNOT recovery prices.
    const ambiguous = {
      ...history,
      financialCohortFrames: cohortFrames.slice(0, 2).map(frame => ({
        ...frame,
        microgonsMinedTotal: 20_000_000n,
        microgonsMintedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
        micronotsMinedTotal: 1_000_000n,
        microgonToArgonot: [frame.frameId === 12 ? 40_000_000n : 20_000_000n],
      })),
      financialArgonotPrices: new Map([
        [12, 40_000_000n],
        [13, 20_000_000n],
      ]),
    };
    const ambiguousReceipt = {
      ...collections[1],
      amounts: { ...emptyCollectAmounts(), miningMicronots: 625_000n },
      withheld: { ...emptyCollectAmounts(), miningMicronots: 625_000n },
    };
    expect(createMiningCollectionReturns(ambiguous, [ambiguousReceipt], '5miner')[0].investments).toBeUndefined();

    // A losing day cannot reduce the following day's runtime profit before sharing.
    const losingCohort = createMiningCohort({
      microgonsBidPerSeat: 100_000_000n,
      microgonsMinedTotal: 23_000_000n,
      micronotsMinedTotal: 0n,
      progress: 20,
    });
    const losingHistory = {
      ...history,
      miningCohorts: [losingCohort],
      financialCohortFrames: cohortFrames.slice(0, 2).map((frame, index) => ({
        ...frame,
        microgonsMinedTotal: [7_000_000n, 16_000_000n][index],
        microgonsMintedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
        micronotsMinedTotal: 0n,
      })),
    };
    const lossReceipt = {
      ...collections[1],
      amounts: { ...emptyCollectAmounts(), miningEarnings: 3_000_000n },
      withheld: { ...emptyCollectAmounts(), miningEarnings: 3_000_000n },
    };
    const losingCheckpoints = createMiningCollectionReturns(losingHistory, [lossReceipt], '5miner');
    expect(losingCheckpoints[0].investments?.[0].dailyReturns).toEqual([
      { startingCapital: 100_000_000n, endingCapital: 97_000_000n },
      { startingCapital: 100_000_000n, endingCapital: 103_000_000n },
    ]);
    const losingPosition = createMiningCohortFinancialPosition({
      cohort: losingCohort,
      latestFrameId: 14,
      frameDates: new Map([[12, miningFrames.getFrameDate(12)]]),
    });
    expect(
      calculatePositionReturn([losingPosition], {
        positions: [losingPosition],
        returnCheckpoints: losingCheckpoints,
      }).apy,
    ).toBeCloseTo(-0.09);
  });

  it('preserves active collateral when available mining custody left without a recovered boundary', () => {
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [
        createMiningCohort({
          id: 12,
          progress: 30,
          micronotsStakedPerSeat: 7_000_000n,
          closingArgonotPrice: 0n,
        }),
      ],
      latestFrameId: 12,
      pendingBids: [],
      heldMicronots: 7_000_000n,
      liveArgonotRateMicrogons: 4_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 7_000_000n,
      frameDates: new Map([
        [12, new Date('2026-07-01T00:00:00Z')],
        [22, new Date('2026-07-11T00:00:00Z')],
      ]),
      custodyTransfers: [
        createWalletTransfer({
          id: 9,
          amount: -5_000_000n,
          otherParty: '5miner',
          isInternal: true,
          microgonsForArgonot: 3_000_000n,
          blockTime: new Date('2026-07-02T00:00:00Z'),
        }),
      ],
    });

    expect(positions.filter(position => position.kind === 'mining-argonot')).toEqual([
      expect.objectContaining({
        source: 'collateral',
        lifecycle: 'held',
        micronots: 7_000_000n,
      }),
    ]);
  });

  it('starts return tracking at the ordinary-to-mining ARGNOT handoff', async () => {
    const receivedAt = new Date('2026-06-20T00:00:00Z');
    const committedAt = new Date('2026-07-01T00:00:00Z');
    const transfers: IWalletTransferRecord[] = [
      createWalletTransfer({
        id: 1,
        amount: 10_000_000n,
        microgonsForArgonot: 2_000_000n,
        blockNumber: 90,
        blockTime: receivedAt,
      }),
      createWalletTransfer({
        id: 2,
        amount: -5_000_000n,
        otherParty: '5legacy',
        isInternal: true,
        blockNumber: 100,
        blockTime: committedAt,
      }),
      createWalletTransfer({
        id: 3,
        amount: -5_000_000n,
        otherParty: '5legacy',
        isInternal: true,
        blockNumber: 101,
        blockTime: committedAt,
      }),
      createWalletTransfer({
        id: 4,
        walletAddress: '5legacy',
        amount: -10_000_000n,
        otherParty: '5miner',
        isInternal: true,
        extrinsicIndex: 2,
        microgonsForArgonot: 3_000_000n,
        blockNumber: 102,
        blockTime: committedAt,
      }),
    ];
    const ordinary = await createWalletsForFinancialTest('5default', transfers).loadPositions({
      accounts: [createArgonAccount({ address: '5default' })],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 4_000_000n,
    });
    const mining = miningFinancials.createFinancialPositions({
      cohorts: [
        createMiningCohort({
          argonotPriceAtBid: 3_000_000n,
        }),
      ],
      latestFrameId: 22,
      pendingBids: [],
      heldMicronots: 0n,
      liveArgonotRateMicrogons: 4_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 10_000_000n,
      frameDates: new Map([
        [12, committedAt],
        [22, new Date('2026-07-11T00:00:00Z')],
      ]),
    });

    const aggregate = reduceFinancialPositions(readySnapshots([...ordinary, ...mining]));
    expect(ordinary).toContainEqual(
      expect.objectContaining({
        id: 'wallet-holding:transfer:1:exit:4',
        nativeAmount: 10_000_000n,
      }),
    );
    expect(aggregate.groupSummaries.liquid.returnSummary).toMatchObject({
      availability: 'not-applicable',
      investmentPositionCount: 0,
    });
    expect(aggregate.groupSummaries.mining.returnSummary.returnAmount).toBe(0n);
    expect(aggregate.accountReturn).toMatchObject({
      availability: 'available',
      basisPoints: 0n,
      investmentPositionCount: 1,
    });
  });

  it('keeps uncommitted mining-bot ARGNOT as a basis-bearing mining custody position', () => {
    const depositedAt = new Date('2026-06-30T00:00:00Z');
    const bidAt = new Date('2026-07-01T00:00:00Z');
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [
        createMiningCohort({
          progress: 0,
          micronotsStakedPerSeat: 7_000_000n,
          argonotPriceAtBid: 3_000_000n,
          closingArgonotPrice: 0n,
          microgonsMinedTotal: 0n,
          createdAt: bidAt.toISOString(),
          updatedAt: bidAt.toISOString(),
        }),
      ],
      latestFrameId: 12,
      pendingBids: [],
      heldMicronots: 7_000_000n,
      liveArgonotRateMicrogons: 4_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 10_000_000n,
      frameDates: new Map([
        [12, bidAt],
        [22, new Date('2026-07-11T00:00:00Z')],
      ]),
      custodyTransfers: [
        createWalletTransfer({
          id: 9,
          amount: -10_000_000n,
          otherParty: '5miner',
          isInternal: true,
          microgonsForArgonot: 2_000_000n,
          blockNumber: 90,
          blockTime: depositedAt,
        }),
      ],
    });
    const custody = positions.filter(position => position.kind === 'mining-argonot');

    expect(custody).toEqual([
      expect.objectContaining({
        source: 'custody',
        lifecycle: 'completed',
        micronots: 7_000_000n,
        investedCost: 14_000_000n,
        settledPrincipalValue: 21_000_000n,
      }),
      expect.objectContaining({
        source: 'custody',
        lifecycle: 'active',
        micronots: 3_000_000n,
        investedCost: 6_000_000n,
        currentValue: 12_000_000n,
      }),
      expect.objectContaining({
        source: 'collateral',
        lifecycle: 'held',
        micronots: 7_000_000n,
        investedCost: 21_000_000n,
        currentValue: 28_000_000n,
      }),
    ]);
  });

  it('hands matured mining ARGNOT into the next cohort at one continuous FIFO mark', () => {
    const firstCohort = createMiningCohort({ id: 1 });
    const secondCohort = {
      ...firstCohort,
      id: 11,
      progress: 0,
      microgonsBidPerSeat: 30_000_000n,
      argonotPriceAtBid: 3_000_000n,
      closingArgonotPrice: 0n,
      microgonsMinedTotal: 0n,
      createdAt: '2026-07-11T00:00:00Z',
      updatedAt: '2026-07-11T00:00:00Z',
    };

    const positions = miningFinancials.createFinancialPositions({
      cohorts: [firstCohort, secondCohort],
      latestFrameId: 11,
      pendingBids: [],
      heldMicronots: 10_000_000n,
      liveArgonotRateMicrogons: 4_000_000n,
      miningBotAddress: '5miner',
      miningBotMicronots: 10_000_000n,
      frameDates: new Map([
        [1, new Date('2026-07-01T00:00:00Z')],
        [11, new Date('2026-07-11T00:00:00Z')],
        [21, new Date('2026-07-21T00:00:00Z')],
      ]),
    });
    const custody = positions.filter(position => position.kind === 'mining-argonot');

    expect(custody).toEqual([
      expect.objectContaining({
        lifecycle: 'completed',
        investedCost: 20_000_000n,
        settledPrincipalValue: 30_000_000n,
        closingArgonotRateMicrogons: 3_000_000n,
      }),
      expect.objectContaining({
        lifecycle: 'held',
        investedCost: 30_000_000n,
        currentValue: 40_000_000n,
        entryArgonotRateMicrogons: 3_000_000n,
      }),
    ]);
  });

  it('closes internal and recorded external FIFO exits from released mining ARGNOT', () => {
    const blockTime = new Date('2026-07-12T00:00:00Z');
    const positions = miningFinancials.createFinancialPositions({
      cohorts: [createMiningCohort({ id: 1 })],
      latestFrameId: 12,
      pendingBids: [],
      heldMicronots: 0n,
      liveArgonotRateMicrogons: 4_000_000n,
      frameDates: new Map([
        [1, new Date('2026-07-01T00:00:00Z')],
        [11, new Date('2026-07-11T00:00:00Z')],
      ]),
      custodyTransfers: [
        createWalletTransfer({
          id: 7,
          amount: 4_000_000n,
          otherParty: '5miner',
          isInternal: true,
          extrinsicIndex: 2,
          microgonsForArgonot: 3_500_000n,
          blockNumber: 100,
          blockTime,
        }),
        createWalletTransfer({
          id: 8,
          walletAddress: '5miner',
          walletName: 'miningBot',
          amount: -2_000_000n,
          otherParty: '5outside',
          microgonsForArgonot: 3_600_000n,
          blockNumber: 101,
          blockTime: new Date('2026-07-13T00:00:00Z'),
        }),
      ],
      miningBotAddress: '5miner',
      miningBotMicronots: 4_000_000n,
    });
    const custody = positions.filter(position => position.kind === 'mining-argonot');

    expect(custody).toEqual([
      expect.objectContaining({
        lifecycle: 'completed',
        micronots: 4_000_000n,
        investedCost: 8_000_000n,
        settledPrincipalValue: 14_000_000n,
      }),
      expect.objectContaining({
        lifecycle: 'completed',
        micronots: 2_000_000n,
        investedCost: 4_000_000n,
        settledPrincipalValue: 7_200_000n,
      }),
      expect.objectContaining({
        lifecycle: 'active',
        micronots: 4_000_000n,
        investedCost: 8_000_000n,
        currentValue: 16_000_000n,
      }),
    ]);
  });

  it('does not invent address-level pending mining collateral when aggregate holds are ambiguous', () => {
    const pendingBids = [
      {
        frameId: 21,
        confirmedAtBlockNumber: 500,
        address: '5miner-1',
        subAccountIndex: 0,
        microgonsPerSeat: 50_000_000n,
        micronotsStakedPerSeat: 10_000_000n,
        bidPosition: 0,
        createdAt: '2026-07-14T00:00:00Z',
        updatedAt: '2026-07-14T00:00:00Z',
      },
      {
        frameId: 21,
        confirmedAtBlockNumber: 500,
        address: '5miner-2',
        subAccountIndex: 1,
        microgonsPerSeat: 50_000_000n,
        micronotsStakedPerSeat: 10_000_000n,
        bidPosition: 1,
        createdAt: '2026-07-14T00:00:00Z',
        updatedAt: '2026-07-14T00:00:00Z',
      },
    ];

    expect(() =>
      miningFinancials.createFinancialPositions({
        cohorts: [],
        latestFrameId: 21,
        pendingBids,
        heldMicronots: 10_000_000n,
        liveArgonotRateMicrogons: 3_000_000n,
        miningBotAddress: '5miner',
        miningBotMicronots: 0n,
        frameDates: new Map(),
      }),
    ).toThrow('ARGNOT MiningSlot holds exceed the mining account balance');
  });

  it('subtracts burned Bitcoin liquidity while keeping the lock as an asset instead of an investment position', () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'lock-1',
      securityFees: 15n,
      couponFeesPaid: 5n,
      securitizationCoverageMicrogons: 60n,
    });
    const fission = createBitcoinFissionFixture({
      liquidityPromised: 120n,
      ratchets: [
        {
          source: 'lock',
          sourceRatchetIndex: 0,
          microgonsAtTargetPerBtc: 100n,
          amountMinted: 30n,
          amountBurned: 4n,
          mintPending: 10n,
          securityFee: 7n,
          txFee: 3n,
          blockNumber: 1,
        },
        {
          source: 'lock',
          sourceRatchetIndex: 1,
          microgonsAtTargetPerBtc: 120n,
          amountMinted: 20n,
          amountBurned: 1n,
          mintPending: 0n,
          securityFee: 8n,
          txFee: 2n,
          blockNumber: 2,
        },
      ],
    });
    const currency = {
      priceIndex: {},
      convertSatToBtc: vi.fn(() => 0.0001),
      convertBtcToMicrogon: vi.fn(() => 150n),
    } as unknown as Currency;
    const bitcoinLocks = new BitcoinLocks(
      Promise.resolve({} as never),
      {} as never,
      {} as never,
      currency,
      {} as never,
      {} as never,
    );
    vi.spyOn(bitcoinLocks, 'getLockProcessingDetails').mockReturnValue({ confirmations: 3 } as never);
    vi.spyOn(bitcoinLocks, 'getLockProcessingError').mockReturnValue('');
    vi.spyOn(bitcoinLocks, 'hasObservedFundingSignal').mockReturnValue(true);
    const summary = applyBitcoinFissionValuation({
      summary: bitcoinLocks.createLockSummary(lock),
      fissions: [fission],
      activeFissionIds: new Set(),
      currentRedemptionAmount: 60n,
    });
    const positions = bitcoinFinancials.createFinancialPositions({ summaries: [summary], hasCurrentPrice: true });
    const aggregate = reduceFinancialPositions(readySnapshots(positions));
    const bitcoin = aggregate.groupSummaries.bitcoin;

    expect(summary).toMatchObject({
      valueOfBtc: 150n,
      totalLiquidity: 50n,
      pendingLiquidity: 10n,
      receivedLiquidity: 35n,
      valueBeyondLiquidity: 30n,
      startingCapital: 45n,
      endingCapital: 45n,
      securityFees: 10n,
      totalFees: 15n,
      unlockAmount: 60n,
      totalReturn: 0,
    });
    expect(positions.map(position => position.id)).toEqual([
      `bitcoin-asset:${lock.uuid}`,
      `bitcoin-liability:${lock.uuid}`,
    ]);
    expect(positions.map(position => [position.kind, position.currentValue])).toEqual([
      ['bitcoin-asset', 160n],
      ['bitcoin-liability', -60n],
    ]);
    expect(positions.every(position => position.kind === 'bitcoin-liquid' || position.lock.uuid === lock.uuid)).toBe(
      true,
    );
    expect(positions[0]).not.toHaveProperty('investedCost');
    expect(positions[0]).not.toHaveProperty('paidIncome');
    expect(bitcoin).toMatchObject({ grossAssets: 160n, grossLiabilities: 60n, currentValue: 100n });
    expect(bitcoin.returnSummary).toMatchObject({
      availability: 'not-applicable',
      eligiblePositionCount: 0,
      investmentPositionCount: 0,
    });
  });

  it('keeps complete Liquid accounting visible when the chain advances beyond its history', async () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'lock-return-bases',
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: 10_000n,
      valueOfBtc: 90n,
      startingCapital: 80n,
      endingCapital: 88n,
      pendingLiquidity: 0n,
      receivedLiquidity: 80n,
      securityFees: 0n,
      totalFees: 0n,
      unlockAmount: 120n,
      record: lock,
    } as IBitcoinLockSummary;
    const fission = createBitcoinFissionFixture({
      liquidityPromised: 80n,
      createdAtTick: 1,
      ratchets: [
        {
          source: 'lock',
          sourceRatchetIndex: 0,
          microgonsAtTargetPerBtc: 100n,
          amountMinted: 80n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 0n,
          blockNumber: 1,
        },
      ],
    });
    const getPublishedSnapshot = vi.fn(async () => ({
      asOfBlock: 99,
      terms: [
        {
          lockId: 7,
          termIndex: 0,
          origin: 'created' as const,
          startTick: 0,
          startBlockNumber: 1,
          securitizedSatoshis: 10_000n,
          cumulativeNetSecurityFee: 10n,
          addedNetSecurityFee: 10n,
        },
      ],
    }));
    const financials = new BitcoinFinancials(
      {
        load: vi.fn(),
        getAllLocks: () => [lock],
        createLockSummary: () => summary,
        isLockFunded: () => true,
        isReleaseStatus: () => false,
      } as unknown as BitcoinLocks,
      {
        ownerAccount: '5owner',
        getAll: () => [fission],
        getRecords: () => [fission],
        data: { collections: [] },
      } as unknown as BitcoinFissions,
      Promise.resolve({
        bitcoinSecuritizationHistoryTable: { getPublishedSnapshot },
      }) as never,
    );

    const snapshot = await financials.loadSnapshot({
      clientAt: {} as never,
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });

    expect(snapshot.positions[0]).not.toHaveProperty('investedCost');
    expect(snapshot.positions.find(position => position.kind === 'bitcoin-liquid')).toMatchObject({
      cosignerGuaranteeCost: 10n,
    });
    expect(snapshot.positions.find(position => position.kind === 'bitcoin-liquid')?.totalReturn).toBeTypeOf('number');
    const currentRedemptionAmount = fission.calculateRedemptionAmount(bitcoinPriceIndex);
    expect(snapshot.currentBitcoinDebt).toBe(currentRedemptionAmount);
    expect(snapshot.positions.find(position => position.kind === 'bitcoin-liability')).toMatchObject({
      currentValue: -currentRedemptionAmount,
    });
    expect(reduceFinancialPositions(readySnapshots(snapshot.positions)).groupSummaries.bitcoin.currentValue).toBe(90n);
  });

  it('starts the first collected return at the native earnings cutover for an existing bond', async () => {
    const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
    const frames = financialFrames([7, 20, 25], dayMillis);
    const lot = createBondLot({ id: 105, bonds: 1_000, cumulativeEarnings: 0n });
    lot.earningsDestination = 'Collect';
    const registry = getOfflineRegistry();
    const client = runtimeClient({
      consts: { treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 2) } },
      query: {
        treasuryPositions: {
          earningsIndexes: async () =>
            registry.createType('PalletTreasuryPositionsEarningsIndexState', {
              startFrame: 20,
              lastProcessedFrame: 24,
              values: { bonds: 5_000n * FIXED_U128_ONE },
            }),
          miningMintIndex: async () => registry.createType('PalletTreasuryPositionsMiningMintIndexState'),
          positionsByAccount: {
            multi: async () => [
              registry.createType('Option<PalletTreasuryPositionsPosition>', {
                earningPositions: { bonds: { quantity: 1_000 } },
              }),
            ],
          },
        },
        stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
      },
    });
    const accountEarnings = await new TreasuryPositions().readAccounts(client as unknown as ArgonCurrentQueryClient, [
      lot.owner,
    ]);
    const positions = bondFinancials.createFinancialPositions({
      bondLots: [lot],
      frameDates: new Map(frames.frames.map(frame => [frame.frameId, frame.dateStart])),
    });
    const result = calculateCollectionEarnings({
      payments: [
        { account: lot.owner, frameId: 25, blockTime: frames.getFrameDate(25), amounts: accountEarnings[0].available },
      ],
      groups: reduceFinancialPositions(readySnapshots(positions)).groups,
      collections: [],
      accountEarnings,
      miningFrames: frames,
    });
    expect(result.rows.get('bondEarnings')).toMatchObject({ totalProfits: 5_000_000n, percent: 0.5, isPartial: false });
    expect(result.total?.apy).toBeCloseTo((1.005 ** (365 / 5) - 1) * 100, 8);
  });

  it.each([false, true])(
    'keeps the full matured purchase term and excludes directly paid rewards, with prior Collect = %s',
    hasPrevious => {
      const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
      const frames = financialFrames([90, 100, 108, 110, 111], dayMillis);
      const position = createFinancialPosition(
        'stabilizer-buy',
        {
          id: 'collected-purchase',
          label: 'Purchase',
          lifecycle: 'completed',
          admissionFrame: 100,
          frameRewards: {
            awardedReward: 20_000_000n,
            repaymentRewards: [
              {
                admissionFrame: 100,
                amount: 5_000_000n,
                blockNumber: 1100,
                blockHash: '0xrepayment',
                eventIndex: 0,
                blockTime: frames.getFrameDate(110).getTime(),
              },
            ],
          },
          startedAt: frames.getFrameDate(100),
          endedAt: frames.getFrameDate(110),
          termDays: 10,
          returnIsComplete: true,
          capitalFlows: [{ amount: 10_000_000_000n, occurredAt: frames.getFrameDate(100) }],
        },
        {
          currentValue: 0n,
          investedCost: 10_000_000_000n,
          paidIncome: 25_000_000n,
          settledPrincipalValue: 10_000_000_000n,
        },
      );
      const previous: IAccountCollectionRecord = {
        account: '5collector',
        recipient: '5collector',
        blockNumber: 1080,
        blockHash: '0xprevious',
        frameId: 108,
        blockTime: frames.getFrameDate(108),
        extrinsicIndex: 0,
        collectionIndex: 0,
        amounts: emptyCollectAmounts(),
      };
      const directlyPaid = {
        ...position,
        id: 'previously-paid-purchase',
        admissionFrame: 90,
        frameRewards: { ...position.frameRewards!, repaymentRewards: [] },
        startedAt: frames.getFrameDate(90),
        endedAt: frames.getFrameDate(100),
        capitalFlows: [{ amount: 100_000_000_000n, occurredAt: frames.getFrameDate(90) }],
        rewardPayout: {
          blockNumber: 1000,
          blockHash: '0xpaid',
          eventIndex: 0,
          blockTime: frames.getFrameDate(100).getTime(),
        },
      };
      const result = calculateCollectionEarnings({
        payments: [
          {
            account: '5collector',
            frameId: 111,
            blockTime: frames.getFrameDate(111),
            amounts: {
              ...emptyCollectAmounts(),
              stabilizerBuyEarnings: 20_000_000n,
              liquidRepaymentEarnings: 5_000_000n,
            },
          },
        ],
        groups: reduceFinancialPositions(readySnapshots([directlyPaid, position])).groups,
        collections: hasPrevious ? [previous] : [],
        accountEarnings: [{ account: previous.account, earningsStartFrame: 108, collected: emptyCollectAmounts() }],
        miningFrames: frames,
      });
      expect(result.rows.size).toBe(1);
      expect(result.total).toMatchObject({ totalProfits: 25_000_000n, percent: 0.25, isPartial: false });
      expect(result.total?.apy).toBeCloseTo((1.0025 ** (365 / 10) - 1) * 100, 8);
    },
  );

  it('keeps admitted purchase terms through delayed awards, separate repayment settlements and incomplete costs', () => {
    const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
    const frames = financialFrames(
      Array.from({ length: 40 }, (_, index) => index + 4),
      dayMillis,
    );
    const positions = [
      { admissionFrame: 7, termDays: 30, purchaseFrame: 4, capital: 1_000_000_000n, income: 3_000_000n },
      { admissionFrame: 27, termDays: 10, purchaseFrame: 20, capital: 2_000_000_000n, income: 10_000_000n },
    ].map(({ admissionFrame, termDays, purchaseFrame, capital, income }) =>
      createFinancialPosition(
        'stabilizer-buy',
        {
          id: `purchase:${admissionFrame}`,
          label: 'Purchase',
          lifecycle: 'completed',
          admissionFrame,
          termDays,
          startedAt: frames.getFrameDate(purchaseFrame),
          endedAt: frames.getFrameDate(37),
          returnIsComplete: true,
          capitalFlows: [{ amount: capital, occurredAt: frames.getFrameDate(purchaseFrame) }],
          frameRewards: {
            awardedReward: income,
            rewardAward: {
              admissionFrame,
              amount: income,
              maturesAtFrame: 37,
              blockNumber: 390,
              blockHash: '0xdelayed-award',
              blockTime: frames.getFrameDate(39).getTime(),
              eventIndex: 0,
            },
            repaymentRewards: [],
          },
        },
        { currentValue: 0n, investedCost: capital, paidIncome: 0n, settledPrincipalValue: capital },
      ),
    );
    const previous: IAccountCollectionRecord = {
      account: '5synthetic-buyer',
      recipient: '5synthetic-buyer',
      frameId: 38,
      blockNumber: 380,
      blockHash: '0xprevious-purchase',
      blockTime: frames.getFrameDate(38),
      eventIndex: 5,
      extrinsicIndex: 0,
      collectionIndex: 0,
      amounts: { ...emptyCollectAmounts(), stabilizerBuyEarnings: 1n },
      withheld: { ...emptyCollectAmounts(), liquidRepaymentEarnings: 1n },
    };
    const payment = {
      account: previous.account,
      frameId: 40,
      blockTime: frames.getFrameDate(40),
      amounts: { ...emptyCollectAmounts(), stabilizerBuyEarnings: 13_000_000n },
      withheld: { ...emptyCollectAmounts(), liquidRepaymentEarnings: 1n },
    };
    positions[0].frameRewards!.repaymentRewards = [
      {
        admissionFrame: 7,
        amount: 1n,
        blockNumber: 380,
        blockHash: previous.blockHash,
        eventIndex: 4,
        blockTime: previous.blockTime.getTime(),
      },
      {
        admissionFrame: 7,
        amount: 1n,
        blockNumber: 395,
        blockHash: '0xwithheld-bonus',
        eventIndex: 0,
        blockTime: frames.getFrameDate(39).getTime(),
      },
    ];
    const args = {
      groups: reduceFinancialPositions(readySnapshots(positions)).groups,
      collections: [previous],
      miningFrames: frames,
    };
    const pending = calculateCollectionEarnings({ ...args, payments: [payment] });
    const tenDayReturn = ((1.003 ** (10 / 30) - 1) * 30_000 + 0.005 * 20_000) / 50_000;
    expect(pending.total).toMatchObject({
      totalProfits: 13_000_000n,
      eligibleCapitalInvested: 3_000_000_000n,
      isPartial: false,
    });
    expect(pending.total?.apy).toBeCloseTo(((1 + tenDayReturn) ** (365 / 10) - 1) * 100, 8);
    const receipt = {
      ...previous,
      ...payment,
      blockNumber: 401,
      blockHash: '0xpurchase-collected',
      eventIndex: 9,
      withheld: payment.withheld,
    };
    for (const position of positions)
      position.rewardPayout = {
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        eventIndex: receipt.eventIndex,
        blockTime: receipt.blockTime.getTime(),
      };
    expect(calculateCollectionEarnings({ ...args, payments: [{ ...receipt, receipts: [receipt] }] })).toEqual(pending);

    positions[0].frameRewards!.repaymentRewards.push({
      admissionFrame: 7,
      amount: 500_000n,
      blockNumber: 415,
      blockHash: '0xnew-bonus',
      eventIndex: 0,
      blockTime: frames.getFrameDate(41).getTime(),
    });
    const bonus = {
      ...payment,
      frameId: 42,
      blockTime: frames.getFrameDate(42),
      amounts: { ...emptyCollectAmounts(), liquidRepaymentEarnings: 500_000n },
      withheld: emptyCollectAmounts(),
    };
    const bonusArgs = { ...args, collections: [previous, receipt], payments: [bonus] };
    const delayedBonus = calculateCollectionEarnings(bonusArgs);
    expect(delayedBonus.total).toMatchObject({
      totalProfits: 500_000n,
      eligibleCapitalInvested: 1_000_000_000n,
      isPartial: false,
    });
    expect(delayedBonus.total?.apy).toBeCloseTo((1.0005 ** (365 / 30) - 1) * 100, 8);
    positions[0].returnIsComplete = false;
    positions[0].investedCost = undefined;
    expect(calculateCollectionEarnings(bonusArgs).total).toBeUndefined();
  });

  it('values Collect stakes and vault collateral at the current target rate before combining row returns', () => {
    const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
    const frames = financialFrames([7, 8], dayMillis);
    const bond = createBondLot({ id: 201, bonds: 1_000, cumulativeEarnings: 0n });
    const stake = createBondLot({ id: 202, bonds: 1_000, cumulativeEarnings: 0n, program: { Argonot: null } });
    bond.earningsDestination = 'Collect';
    stake.earningsDestination = 'Collect';
    const positions: IFinancialPosition[] = bondFinancials.createFinancialPositions({
      bondLots: [bond, stake],
      liveArgonotRateMicrogons: 1_000_000n,
      frameDates: new Map(frames.frames.map(frame => [frame.frameId, frame.dateStart])),
    });
    expect(
      positions.find(
        (position): position is IBondFinancialPosition => position.kind === 'bond' && position.nativeAsset === 'ARGNOT',
      )?.investedCost,
    ).toBeUndefined();
    const vault = createFinancialPosition(
      'vault',
      {
        id: 'target-priced-vault',
        label: 'Vault',
        lifecycle: 'active',
        vaultId: 8,
        startedAt: frames.getFrameDate(7),
        securitization: 1_000_000_000n,
        uncollectedRevenue: 10_000_000n,
        capitalFlows: [{ amount: 1_000_000_000n, occurredAt: frames.getFrameDate(7) }],
        capitalHistory: [],
        revenueHistory: [],
        frameCapital: [{ frameId: 7, securitization: 1_000_000_000n, argonotSecuritizationMicronots: 500_000_000n }],
      },
      { currentValue: 1_000_000_000n, investedCost: 1_000_000_000n, paidIncome: 0n },
    );
    positions.push(vault);
    const args = {
      payments: [
        {
          account: bond.owner,
          frameId: 8,
          blockTime: frames.getFrameDate(8),
          amounts: {
            ...emptyCollectAmounts(),
            bondEarnings: 10_000_000n,
            stakeEarnings: 10_000_000n,
            vaultEarnings: 10_000_000n,
          },
        },
      ],
      groups: reduceFinancialPositions(readySnapshots(positions)).groups,
      collections: [],
      miningFrames: frames,
    };
    const result = calculateCollectionEarnings({ ...args, argonotPriceMicrogons: 2_000_000n });
    expect(result.rows.get('bondEarnings')).toMatchObject({
      eligibleCapitalInvested: 1_000_000_000n,
      percent: 1,
      isPartial: false,
    });
    expect(result.rows.get('stakeEarnings')).toMatchObject({
      eligibleCapitalInvested: 2_000_000_000n,
      percent: 0.5,
      isPartial: false,
    });
    expect(result.rows.get('vaultEarnings')).toMatchObject({
      eligibleCapitalInvested: 2_000_000_000n,
      percent: 0.5,
      isPartial: false,
    });
    expect(result.rows.get('bondEarnings')?.apy).toBeCloseTo((1.01 ** 365 - 1) * 100, 8);
    for (const category of ['stakeEarnings', 'vaultEarnings'] as const) {
      expect(result.rows.get(category)?.apy).toBeCloseTo((1.005 ** 365 - 1) * 100, 8);
    }
    expect(result.total).toMatchObject({
      totalProfits: 30_000_000n,
      eligibleCapitalInvested: 5_000_000_000n,
      percent: 0.6,
      isPartial: false,
    });
    expect(result.total?.apy).toBeCloseTo((1.006 ** 365 - 1) * 100, 8);
    const missingQuote = calculateCollectionEarnings(args);
    expect([...missingQuote.rows.keys()]).toEqual(['bondEarnings']);
    expect(missingQuote.total?.isPartial).toBe(true);
    delete vault.frameCapital;
    expect(calculateCollectionEarnings({ ...args, argonotPriceMicrogons: 2_000_000n }).rows.has('vaultEarnings')).toBe(
      false,
    );
  });

  it('keeps unpaid vault revenue on its earning interval when another category collects first', () => {
    const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
    const frames = financialFrames([100, 105, 110], dayMillis);
    const openedAt = frames.getFrameDate(100);
    const position = createFinancialPosition(
      'vault',
      {
        id: 'carried-vault',
        label: 'Vault',
        lifecycle: 'active',
        vaultId: 7,
        startedAt: openedAt,
        securitization: 1_000_000_000n,
        uncollectedRevenue: 10_000_000n,
        capitalFlows: [{ amount: 1_000_000_000n, occurredAt: openedAt }],
        capitalHistory: [],
        frameCapital: [{ frameId: 100, securitization: 1_000_000_000n, argonotSecuritizationMicronots: 0n }],
        revenueHistory: [
          {
            id: 1,
            amount: 1n,
            source: 'vaultCollect',
            frameId: 100,
            blockNumber: 1000,
            blockHash: '0xvault-paid',
            blockTime: openedAt,
            createdAt: openedAt,
            updatedAt: openedAt,
          },
        ],
      },
      { investedCost: 1_000_000_000n, currentValue: 1_000_000_000n, paidIncome: 0n, settledPrincipalValue: 0n },
    );
    const result = calculateCollectionEarnings({
      payments: [
        {
          account: '5collector',
          frameId: 110,
          blockTime: frames.getFrameDate(110),
          amounts: { ...emptyCollectAmounts(), vaultEarnings: 10_000_000n },
        },
      ],
      groups: reduceFinancialPositions(readySnapshots([position])).groups,
      collections: [
        {
          account: '5collector',
          recipient: '5collector',
          frameId: 105,
          blockNumber: 1050,
          blockHash: '0xblocked-vault',
          blockTime: frames.getFrameDate(105),
          extrinsicIndex: 0,
          collectionIndex: 0,
          amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 1n },
        },
      ],
      miningFrames: frames,
    });
    expect(result.rows.get('vaultEarnings')).toMatchObject({ percent: 1, totalProfits: 10_000_000n, isPartial: false });
    expect(result.rows.get('vaultEarnings')?.apy).toBeCloseTo((1.01 ** (365 / 10) - 1) * 100, 8);
  });

  it('measures collection income with each account cutoff and the capital that was actually invested', () => {
    const startedAt = new Date('2026-01-01T00:00:00Z');
    const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
    const frames = financialFrames([7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17], dayMillis);
    const first = createBondLot({ id: 101, bonds: 1_000, cumulativeEarnings: 0n });
    first.earningsDestination = 'Collect';
    const addition = new BondLot(102, { ...first, createdFrameId: 12 }, first.owner);
    const second = new BondLot(103, { ...first, owner: '5SecondCollector', createdFrameId: 15 }, '5SecondCollector');
    const unpaid = createBondLot({ id: 104, bonds: 1_000_000, cumulativeEarnings: 0n, program: { Argonot: null } });
    unpaid.earningsDestination = 'Collect';
    const positions: IFinancialPosition[] = bondFinancials.createFinancialPositions({
      bondLots: [first, addition, second, unpaid],
      frameDates: new Map(frames.frames.map(frame => [frame.frameId, frame.dateStart])),
    });
    positions.push(
      createFinancialPosition(
        'vault',
        {
          id: 'collection-vault',
          label: 'Vault',
          lifecycle: 'active',
          startedAt,
          vaultId: 7,
          securitization: 3_000_000_000n,
          uncollectedRevenue: 0n,
          capitalFlows: [{ amount: 3_000_000_000n, occurredAt: startedAt }],
          capitalHistory: [],
          frameCapital: [{ frameId: 7, securitization: 3_000_000_000n, argonotSecuritizationMicronots: 0n }],
          revenueHistory: [],
        },
        { currentValue: 3_000_000_000n, investedCost: 3_000_000_000n, paidIncome: 0n, settledPrincipalValue: 0n },
      ),
    );
    const groups = reduceFinancialPositions(readySnapshots(positions)).groups;
    const previous = [first.owner, second.owner].map(
      (account, index): IAccountCollectionRecord => ({
        account,
        recipient: account,
        frameId: index === 0 ? 7 : 15,
        blockNumber: index === 0 ? 70 : 150,
        blockHash: `0xprior-${index}`,
        blockTime: frames.getFrameDate(index === 0 ? 7 : 15),
        extrinsicIndex: 0,
        collectionIndex: 0,
        amounts: { ...emptyCollectAmounts(), bondEarnings: 1n },
      }),
    );
    const payments = [
      {
        account: first.owner,
        amounts: { ...emptyCollectAmounts(), bondEarnings: 3_000_000n, vaultEarnings: 30_000_000n },
        frameId: 17,
        blockTime: frames.getFrameDate(17),
      },
      {
        account: second.owner,
        amounts: { ...emptyCollectAmounts(), bondEarnings: 400_000n },
        frameId: 17,
        blockTime: frames.getFrameDate(17),
      },
    ];
    const preview = calculateCollectionEarnings({ payments, groups, collections: previous, miningFrames: frames });
    expect(preview.rows.get('bondEarnings')).toMatchObject({
      totalProfits: 3_400_000n,
      percent: expect.closeTo(((3 * 10 + 0.4 * 2) / (1_000 * 15 + 1_000 * 2)) * 100, 12),
      isPartial: false,
    });
    expect(preview.rows.has('stakeEarnings')).toBe(false);
    const vaultApy = (1.01 ** (365 / 10) - 1) * 100;
    expect(preview.rows.get('vaultEarnings')?.apy).toBeCloseTo(vaultApy, 8);
    const combinedTwoDayReturn = ((1.002 ** (2 / 10) - 1) * 15 + 0.0004 * 2 + (1.01 ** (2 / 10) - 1) * 30) / 47;
    expect(preview.total?.apy).toBeCloseTo(((1 + combinedTwoDayReturn) ** (365 / 2) - 1) * 100, 8);
    const withPool = calculateCollectionEarnings({
      payments: [{ ...payments[0], amounts: { ...payments[0].amounts, stabilizerPoolEarnings: 100n } }, payments[1]],
      groups,
      collections: previous,
      miningFrames: frames,
    });
    expect(withPool.total).toMatchObject({ apy: preview.total!.apy, isPartial: true });
    expect(withPool.rows.has('stabilizerPoolEarnings')).toBe(false);
    const pendingPool = calculateCollectionEarnings({
      payments: [{ ...payments[0], canSettlePoolEarnings: true }, payments[1]],
      groups,
      collections: previous,
      miningFrames: frames,
    });
    expect(pendingPool.total).toMatchObject({ apy: preview.total!.apy, isPartial: true });

    const receipts: IAccountCollectionRecord[] = payments.map((payment, index) => ({
      ...payment,
      recipient: payment.account,
      blockNumber: 170 + index,
      blockHash: `0xpaid-${index}`,
      extrinsicIndex: 0,
      collectionIndex: 0,
    }));
    const collected = calculateCollectionEarnings({
      payments: payments.map((payment, index) => ({ ...payment, receipts: [receipts[index]] })),
      groups,
      collections: [...previous, ...receipts],
      miningFrames: frames,
    });
    expect(collected).toEqual(preview);
    const missingReceipt = calculateCollectionEarnings({
      payments,
      groups,
      collections: previous,
      miningFrames: frames,
      accountEarnings: [
        { account: first.owner, earningsStartFrame: 1, collected: { ...emptyCollectAmounts(), bondEarnings: 2n } },
      ],
    });
    expect(missingReceipt.rows.get('bondEarnings')?.isPartial).toBe(true);
    expect(missingReceipt.total?.isPartial).toBe(true);
    expect(missingReceipt.total?.apy).toBe(preview.total?.apy);

    // A stopped dev chain resumes in the next frame; the wall-clock gap earns no extra financial days.
    const pauseMillis = 30 * 86_400_000;
    for (const frame of frames.frames) {
      if (frame.frameId === 7) continue;
      frame.frameStartTick += pauseMillis / NetworkConfig.tickMillis;
      frame.dateStart = new Date(frame.dateStart.getTime() + pauseMillis);
    }
    const resumedPositions = bondFinancials.createFinancialPositions({
      bondLots: [first, addition, second, unpaid],
      frameDates: new Map(frames.frames.map(frame => [frame.frameId, frame.dateStart])),
    });
    const resumed = calculateCollectionEarnings({
      payments: payments.map(payment => ({ ...payment, blockTime: frames.getFrameDate(payment.frameId) })),
      groups: reduceFinancialPositions(readySnapshots([...resumedPositions, positions.at(-1)!])).groups,
      collections: previous.map(receipt => ({ ...receipt, blockTime: frames.getFrameDate(receipt.frameId!) })),
      miningFrames: frames,
    });
    expect(resumed).toEqual(preview);
  });

  it('updates each Liquid APY at ratchets, collections and closes without aging unrelated Liquids', () => {
    const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
    const startedAt = new Date('2026-01-01T00:00:00Z');
    const fissions = [1, 2].map(id =>
      createBitcoinFissionFixture({
        origin: 'created',
        fissionId: id,
        liquidId: id,
        lockId: id,
        satoshis: 100_000_000n,
        liquidityPromised: BigInt(id) * 100n,
        microgonsAtTargetPerBtc: BigInt(id) * 100n,
        createdAtArgonBlock: 100,
        lastUpdatedArgonBlock: 100,
        createdAt: startedAt,
        createdAtTick: startedAt.getTime() / NetworkConfig.tickMillis,
        ratchets: [
          {
            source: 'fission',
            sourceRatchetIndex: 0,
            ratchetNumber: 0,
            microgonsAtTargetPerBtc: BigInt(id) * 100n,
            liquidityPromised: BigInt(id) * 100n,
            amountMinted: BigInt(id) * 100n,
            amountBurned: 0n,
            mintPending: 0n,
            txFee: BigInt(id) * 5n,
            blockNumber: 100,
            extrinsicIndex: 0,
            tick: startedAt.getTime() / NetworkConfig.tickMillis,
          },
        ],
      }),
    );
    const summaries = fissions.map(fission => {
      const lock = createBitcoinFinancialLock({
        uuid: `liquid-${fission.liquidId}`,
        lockId: fission.lockId,
        fundedSatoshis: 100_000_000n,
        securitizedSatoshis: 100_000_000n,
      });
      return { record: lock, lockId: lock.lockId, satoshis: lock.fundedSatoshis } as IBitcoinLockSummary;
    });
    const terms: IBitcoinSecuritizationTerm[] = fissions.map(fission => ({
      lockId: fission.lockId,
      termIndex: 0,
      origin: 'created',
      startTick: fission.createdAtTick!,
      startBlockNumber: 100,
      securitizedSatoshis: 100_000_000n,
      securitizationCoverageMicrogons: fission.liquidityPromised,
      cumulativeNetSecurityFee: 0n,
      addedNetSecurityFee: 0n,
    }));
    const collections: IAccountCollectionRecord[] = [];
    const args = { account: '5owner', fissions, summaries, terms, collections };
    const book = new FinancialPositionBook();
    book.setScope({ ownedAccounts: ['5owner'] });
    const positions = createBitcoinLiquidPositions({
      ...args,
      activeFissionIds: new Set([1, 2]),
      hasCurrentPrice: false,
    });
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions,
        observation: { observedAt: new Date(startedAt.getTime() + 10 * dayMillis) },
        returnCheckpoints: createBitcoinReturnCheckpoints(args),
      },
    ]);
    let group = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin;
    expect(calculatePositionReturn([positions[0]], group).apy).toBeCloseTo(-5);
    const payment = {
      account: '5owner',
      amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 5n },
      blockTime: new Date(startedAt.getTime() + 10 * dayMillis),
    };
    const incomeOnly = calculateCollectionEarnings({
      payments: [payment],
      groups: [group],
      collections: [],
      bitcoinPriceMicrogons: 200n,
      miningFrames: financialFrames(
        Array.from({ length: 51 }, (_, frame) => frame),
        dayMillis,
      ),
    });
    expect(incomeOnly.rows.get('bitcoinEarnings')).toMatchObject({
      totalProfits: 5n,
      percent: expect.closeTo((5 / 400) * 100, 12),
      isPartial: false,
    });
    expect(incomeOnly.total?.apy).toBeCloseTo(((1 + 5 / 400) ** (365 / 10) - 1) * 100);

    // Collect's capital is still known when creation fee history is not yet available.
    fissions[0].ratchets[0].txFee = undefined;
    const feesPending = createBitcoinLiquidPositions({
      ...args,
      activeFissionIds: new Set([1, 2]),
      hasCurrentPrice: false,
    });
    const missingFeeReturns = calculateCollectionEarnings({
      payments: [payment],
      groups: reduceFinancialPositions(readySnapshots(feesPending)).groups,
      collections: [],
      bitcoinPriceMicrogons: 200n,
      miningFrames: financialFrames(
        Array.from({ length: 51 }, (_, frame) => frame),
        dayMillis,
      ),
    });
    expect(missingFeeReturns.total).toEqual(incomeOnly.total);
    expect(calculatePositionReturn([feesPending[0]]).apy).toBeUndefined();
    fissions[0].ratchets[0].txFee = 5n;

    collections.push({
      account: '5owner',
      recipient: '5owner',
      blockNumber: 110,
      blockHash: '0x110',
      blockTime: new Date(startedAt.getTime() + 10 * dayMillis),
      extrinsicIndex: 0,
      collectionIndex: 0,
      amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 40n },
      bitcoinEarningsByLiquid: { 1: 10n, 2: 30n },
    });
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions,
        observation: { observedAt: collections[0].blockTime },
        returnCheckpoints: createBitcoinReturnCheckpoints(args),
      },
    ]);
    group = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin;
    const firstApy = (1.05 ** (365 / 10) - 1) * 100;
    const secondApy = (1.1 ** (365 / 10) - 1) * 100;
    expect(calculatePositionReturn([positions[0]], group).apy).toBeCloseTo(firstApy);
    expect(calculatePositionReturn([positions[1]], group).apy).toBeCloseTo(secondApy);
    expect(group.returnSummary.apy).toBeCloseTo((firstApy + 2 * secondApy) / 3);

    fissions[0].ratchets.push({
      ...fissions[0].ratchets[0],
      sourceRatchetIndex: 1,
      ratchetNumber: 1,
      blockNumber: 120,
      microgonsAtTargetPerBtc: 120n,
      liquidityPromised: 120n,
      amountMinted: 20n,
      txFee: 2n,
      tick: (startedAt.getTime() + 15 * dayMillis) / NetworkConfig.tickMillis,
      blockTime: new Date(startedAt.getTime() + 15 * dayMillis),
    });
    fissions[0].microgonsAtTargetPerBtc = 120n;
    fissions[0].liquidityPromised = 120n;
    fissions[0].feeHistoryCompleteThroughBlock = 120;
    const livePositions = createBitcoinLiquidPositions({
      ...args,
      activeFissionIds: new Set([1, 2]),
      hasCurrentPrice: false,
    });
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions: livePositions,
        observation: { observedAt: new Date(startedAt.getTime() + 20 * dayMillis) },
        returnCheckpoints: createBitcoinReturnCheckpoints(args),
      },
    ]);
    group = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin;
    const ratchetApy = (1.23 ** (365 / 15) - 1) * 100;
    expect(calculatePositionReturn([livePositions[0]], group).apy).toBeCloseTo(ratchetApy);
    expect(calculatePositionReturn([livePositions[1]], group).apy).toBeCloseTo(secondApy);
    // The ratchet's gain and fees exist independently of Treasury payments.
    const withoutCollections = createBitcoinReturnCheckpoints({ ...args, collections: [] });
    expect(calculateRecognizedPerformance(withoutCollections)?.apy).toBeCloseTo((1.13 ** (365 / 15) - 1) * 100);

    // New actions can arrive before their fee history. Keep the newer valid ratchet, not the older collection.
    for (const [blockNumber, days] of [
      [121, 17],
      [122, 18],
    ]) {
      fissions[0].ratchets.push({
        ...fissions[0].ratchets[1],
        sourceRatchetIndex: fissions[0].ratchets.length,
        ratchetNumber: fissions[0].ratchets.length,
        amountMinted: 0n,
        txFee: undefined,
        blockNumber,
        blockTime: new Date(startedAt.getTime() + days * dayMillis),
      });
    }
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions: livePositions,
        observation: { observedAt: new Date(startedAt.getTime() + 19 * dayMillis) },
        returnCheckpoints: createBitcoinReturnCheckpoints(args),
      },
    ]);
    group = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin;
    expect(calculatePositionReturn([livePositions[0]], group)).toMatchObject({ apy: ratchetApy, isStale: true });
    const restored = calculateRecognizedPerformance(
      createBitcoinReturnCheckpoints(args),
      new Set([livePositions[0].id]),
    );
    expect(restored?.apy).toBeCloseTo(ratchetApy);
    expect(restored?.isStale).toBe(true);
    fissions[0].ratchets[2].txFee = 0n;
    fissions[0].ratchets[3].txFee = 0n;
    fissions[0].feeHistoryCompleteThroughBlock = 122;

    collections.push({
      ...collections[0],
      blockNumber: 130,
      blockHash: '0x130',
      blockTime: new Date(startedAt.getTime() + 20 * dayMillis),
      amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 30n },
      bitcoinEarningsByLiquid: undefined,
    });
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions: livePositions,
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: createBitcoinReturnCheckpoints(args),
      },
    ]);
    group = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin;
    expect(calculatePositionReturn([livePositions[0]], group)).toMatchObject({
      apy: (1.23 ** (365 / 18) - 1) * 100,
      isStale: true,
    });

    collections[1].bitcoinEarningsByLiquid = { 1: 20n, 2: 10n };
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions: livePositions,
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: createBitcoinReturnCheckpoints(args),
      },
    ]);
    group = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin;
    expect(calculatePositionReturn([livePositions[0]], group).apy).toBeCloseTo((1.43 ** (365 / 20) - 1) * 100);
    expect(calculatePositionReturn([livePositions[1]], group).apy).toBeCloseTo((1.15 ** (365 / 20) - 1) * 100);
    expect(calculatePositionReturn([livePositions[0]], group).isStale).not.toBe(true);

    Object.assign(fissions[0], {
      closedAtArgonBlock: 140,
      closedAtTick: (startedAt.getTime() + 25 * dayMillis) / NetworkConfig.tickMillis,
      closedBlockTime: new Date(startedAt.getTime() + 25 * dayMillis),
      closedExtrinsicIndex: 0,
      closeReason: 'closed',
      redemptionAmount: 120n,
      closeTxFee: 3n,
      lastUpdatedArgonBlock: 140,
      feeHistoryCompleteThroughBlock: 140,
    });
    const closedPositions = createBitcoinLiquidPositions({
      ...args,
      activeFissionIds: new Set([2]),
      hasCurrentPrice: false,
    });
    for (const days of [25, 40]) {
      book.commit([
        {
          refresh: book.beginRefresh('bitcoin'),
          positions: closedPositions,
          observation: { observedAt: new Date(startedAt.getTime() + days * dayMillis) },
          returnCheckpoints: createBitcoinReturnCheckpoints(args),
        },
      ]);
      group = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin;
      expect(calculatePositionReturn([closedPositions[0]], group).apy).toBeCloseTo((1.4 ** (365 / 25) - 1) * 100);
      expect(calculatePositionReturn([closedPositions[1]], group).apy).toBeCloseTo((1.15 ** (365 / 20) - 1) * 100);
      // A close changes the overall APY cutoff.
    }

    // Later payments to another Liquid leave the closed Liquid APY fixed.
    for (const [blockNumber, days] of [
      [150, 35],
      [160, 40],
      [170, 45],
    ]) {
      collections.push({
        ...collections[0],
        blockNumber,
        blockHash: `0x${blockNumber}`,
        blockTime: new Date(startedAt.getTime() + days * dayMillis),
        amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 10n },
        bitcoinEarningsByLiquid: { 2: 10n },
      });
      book.commit([
        {
          refresh: book.beginRefresh('bitcoin'),
          positions: closedPositions,
          observation: { observedAt: collections.at(-1)!.blockTime },
          returnCheckpoints: createBitcoinReturnCheckpoints(args),
        },
      ]);
      group = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin;
      expect(calculatePositionReturn([closedPositions[0]], group).apy).toBeCloseTo((1.4 ** (365 / 25) - 1) * 100);
    }
    const openedLater = new Date(startedAt.getTime() + 46 * dayMillis);
    const newLiquid = createBitcoinFissionFixture({
      origin: 'created',
      fissionId: 3,
      liquidId: 3,
      lockId: 3,
      satoshis: 100_000_000n,
      liquidityPromised: 100n,
      microgonsAtTargetPerBtc: 100n,
      createdAt: openedLater,
      createdBlockTime: openedLater,
      createdAtTick: openedLater.getTime() / NetworkConfig.tickMillis,
      createdAtArgonBlock: 180,
      lastUpdatedArgonBlock: 180,
      ratchets: [
        {
          ...fissions[0].ratchets[0],
          blockNumber: 180,
          blockTime: openedLater,
          tick: openedLater.getTime() / NetworkConfig.tickMillis,
        },
      ],
    });
    fissions.push(newLiquid);
    const newLock = createBitcoinFinancialLock({
      uuid: 'liquid-3',
      lockId: 3,
      fundedSatoshis: 100_000_000n,
      securitizedSatoshis: 100_000_000n,
    });
    summaries.push({ record: newLock, lockId: 3, satoshis: 100_000_000n } as IBitcoinLockSummary);
    terms.push({ ...terms[0], lockId: 3, startTick: newLiquid.createdAtTick!, startBlockNumber: 180 });

    collections.push({
      ...collections[0],
      blockNumber: 190,
      blockHash: '0x190',
      blockTime: new Date(startedAt.getTime() + 50 * dayMillis),
      amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 35n },
      bitcoinEarningsByLiquid: { 2: 10n, 3: 25n },
    });
    const periodWithNewLiquid = calculateCollectionEarnings({
      bitcoinPriceMicrogons: 200n,
      payments: [{ ...collections.at(-1)!, receipts: [collections.at(-1)!] }],
      groups: reduceFinancialPositions(
        readySnapshots(
          createBitcoinLiquidPositions({
            ...args,
            activeFissionIds: new Set([2, 3]),
            hasCurrentPrice: false,
          }),
        ),
      ).groups,
      collections,
      miningFrames: financialFrames(
        Array.from({ length: 51 }, (_, frame) => frame),
        dayMillis,
      ),
    });
    // Current BTC capital is 200 per Liquid, weighted over five and four earning days.
    expect(periodWithNewLiquid.total?.percent).toBeCloseTo(((35 * 5) / (200 * 5 + 200 * 4)) * 100);
    expect(periodWithNewLiquid.total?.isPartial).toBe(false);
  });

  it('publishes one return-only financial position per Liquid with its recorded action fees', () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'liquid-lock',
      fundedSatoshis: 100_000_000n,
      securitizedSatoshis: 100_000_000n,
      securitizationCoverageMicrogons: 80n,
      securitizationTick: 5,
      securityFees: 10n,
      createdAtArgonBlock: 150,
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 100n,
      startingCapital: 100n,
      endingCapital: 155n,
      pendingLiquidity: 0n,
      receivedLiquidity: 100n,
      securityFees: 10n,
      totalFees: 15n,
      unlockAmount: 80n,
      record: lock,
    } as IBitcoinLockSummary;
    const fission = createBitcoinFissionFixture({
      origin: 'created',
      fissionId: 21,
      liquidId: 12,
      satoshis: 100_000_000n,
      liquidityPromised: 100n,
      createdAtArgonBlock: 159,
      lastUpdatedArgonBlock: 159,
      createdAtTick: 10,
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: 100n,
          liquidityPromised: 100n,
          amountMinted: 100n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 5n,
          blockNumber: 159,
          extrinsicIndex: 0,
          tick: 10,
        },
      ],
    });

    const terms: IBitcoinSecuritizationTerm[] = [
      {
        lockId: 7,
        termIndex: 0,
        origin: 'created',
        startTick: 10,
        startBlockNumber: 150,
        securitizedSatoshis: 100_000_000n,
        securitizationCoverageMicrogons: 80n,
        cumulativeNetSecurityFee: 10n,
        addedNetSecurityFee: 10n,
      },
    ];
    const currentPrice = new PriceIndex();
    currentPrice.btcUsdPrice = new BigNumber(0.00015);
    currentPrice.argonUsdPrice = new BigNumber(1);
    currentPrice.argonUsdTargetPrice = new BigNumber(1);
    const [position] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
    });

    expect(position).toMatchObject({
      id: 'bitcoin-liquid:12',
      kind: 'bitcoin-liquid',
      liquidId: 12,
      lifecycle: 'active',
      currentValue: 0n,
      investedCost: 100n,
      paidIncome: 0n,
      settledPrincipalValue: 0n,
      performanceEndingCapital: 85n,
      totalReturn: -15,
      cosignerGuaranteeCost: 10n,
      transactionFees: 5n,
    });
    expect(position.liquid.history[0]).toMatchObject({ securityFee: 10n, transactionFee: 5n, actionFees: 15n });

    const collections = [
      {
        account: fission.ownerAccount,
        recipient: fission.ownerAccount,
        blockNumber: 159,
        blockHash: '0x159',
        blockTime: new Date('2026-01-02T00:00:00Z'),
        extrinsicIndex: 1,
        collectionIndex: 0,
        amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 20n },
        bitcoinEarningsByLiquid: { 12: 20n },
      },
    ];
    const collected = createBitcoinReturnCheckpoints({
      collections,
      account: fission.ownerAccount,
      summaries: [summary],
      fissions: [fission],
      terms,
    });
    expect(collected[0].investments?.[0]).toMatchObject({ startingCapital: 100n, endingCapital: 105n });

    const remainder = createBitcoinFissionFixture({
      ...fission,
      initialSatoshis: 100_000_000n,
      satoshis: 60_000_000n,
      liquidityPromised: 60n,
      lastUpdatedArgonBlock: 160,
      feeHistoryCompleteThroughBlock: 160,
      repaymentReservations: [
        {
          accountId: fission.ownerAccount,
          fissionId: 21,
          reservedFissionId: 22,
          gatewayActivityNonce: 91n,
          satoshis: 40_000_000n,
          liquidityPromised: 40n,
          blockNumber: 160,
          blockHash: '0x160',
          blockTime: new Date('2026-01-02T00:00:00Z'),
          tick: 20,
          eventIndex: 0,
        },
      ],
    });
    const reserved = createBitcoinFissionFixture({
      ...fission,
      origin: 'repayment-reservation',
      originalFissionId: 21,
      fissionId: 22,
      initialSatoshis: 40_000_000n,
      satoshis: 40_000_000n,
      liquidityPromised: 40n,
      ratchets: [],
      closedAtArgonBlock: 162,
      closedAtTick: 30,
      closedBlockTime: new Date('2026-01-03T00:00:00Z'),
      redemptionAmount: 40n,
      closeTxFee: 0n,
      lastUpdatedArgonBlock: 162,
      feeHistoryCompleteThroughBlock: 162,
    });
    const splitArgs = {
      account: fission.ownerAccount,
      summaries: [summary],
      fissions: [remainder, reserved],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: false,
      collections: [{ ...collections[0], blockNumber: 161 }],
    };
    const [splitPosition] = createBitcoinLiquidPositions(splitArgs);
    expect(splitPosition).toMatchObject({
      investedCost: 100n,
      receivedLiquidity: 100n,
      performanceEndingCapital: 105n,
    });
    expect(splitPosition.capitalFlows?.map(flow => flow.amount)).toEqual([100n, -40n]);
    const splitCheckpoints = createBitcoinReturnCheckpoints(splitArgs);
    const beforeSettlement = splitCheckpoints.find(checkpoint => 'collection' in checkpoint);
    const afterSettlement = splitCheckpoints.find(checkpoint => 'action' in checkpoint);
    expect(beforeSettlement?.investments?.[0]).toMatchObject({ startingCapital: 100n, endingCapital: 105n });
    expect(beforeSettlement?.investments?.[0].capitalFlows?.map(flow => flow.amount)).toEqual([100n]);
    expect(afterSettlement?.investments?.[0]).toMatchObject({ startingCapital: 100n, endingCapital: 105n });
    expect(afterSettlement?.investments?.[0].capitalFlows?.map(flow => flow.amount)).toEqual([100n, -40n]);

    const sameBlockRepayment = {
      satoshis: 20_000_000n,
      liquidityRepaid: 20n,
      redemptionAmount: 20n,
      blockNumber: 160,
      blockHash: '0x160',
      blockTime: new Date('2026-01-02T00:00:00Z'),
      tick: 20,
      eventIndex: 0,
    };
    const sameBlockRemainder = createBitcoinFissionFixture({
      ...remainder,
      satoshis: 40_000_000n,
      liquidityPromised: 40n,
      repayments: [sameBlockRepayment],
      repaymentReservations: [{ ...remainder.repaymentReservations[0], eventIndex: 1, extrinsicIndex: 0 }],
    });
    const endOfBlock = createBitcoinReturnCheckpoints({
      ...splitArgs,
      fissions: [sameBlockRemainder, reserved],
    }).find(checkpoint => 'action' in checkpoint && checkpoint.action.blockNumber === 160);
    // The whole block contains both the 20-unit repayment and the 40-unit reservation.
    expect(endOfBlock?.investments?.[0]).toMatchObject({ startingCapital: 100n, endingCapital: 85n });
    expect(endOfBlock?.investments?.[0].capitalFlows?.map(flow => flow.amount)).toEqual([100n, -20n]);

    const withholdingOnly = {
      ...collections[0],
      amounts: emptyCollectAmounts(),
      withheld: { ...emptyCollectAmounts(), bitcoinEarnings: 20n },
      bitcoinEarningsByLiquid: { 12: 0n },
    };
    const unrelatedLiquid = createBitcoinFissionFixture({ ...fission, fissionId: 22, liquidId: 13 });
    const withholdingArgs = {
      account: fission.ownerAccount,
      summaries: [summary],
      fissions: [fission, unrelatedLiquid],
      terms,
    };
    const waitingAttribution = createBitcoinReturnCheckpoints({
      ...withholdingArgs,
      collections: [{ ...withholdingOnly, bitcoinEarningsByLiquid: undefined }],
    });
    expect(waitingAttribution.every(checkpoint => checkpoint.investments === undefined)).toBe(true);
    const withheldReturns = createBitcoinReturnCheckpoints({ ...withholdingArgs, collections: [withholdingOnly] });
    expect(withheldReturns.map(checkpoint => checkpoint.positionId)).toEqual(['bitcoin-liquid:12']);
    expect(withheldReturns[0].investments?.[0]).toMatchObject({ startingCapital: 100n, endingCapital: 85n });

    const [distributed] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
      collections: [{ ...collections[0], bitcoinEarningsByLiquid: { 12: 20n } }],
    });
    expect(distributed).toMatchObject({ paidIncome: 20n, performanceEndingCapital: 105n, totalReturn: 5 });
    const [awaitingBreakdown] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
      collections: [
        { ...collections[0], bitcoinEarningsByLiquid: { 12: 20n } },
        {
          ...collections[0],
          blockNumber: 160,
          amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 30n },
          bitcoinEarningsByLiquid: undefined,
        },
      ],
    });
    expect(awaitingBreakdown.paidIncome).toBe(20n);
    expect(awaitingBreakdown.performanceEndingCapital).toBeUndefined();
    const [missingReceipts] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
      collections: [],
      collectedBitcoinEarnings: 55n,
    });
    expect(missingReceipts).toMatchObject({ paidIncome: 0n, disbursementsAreComplete: false });
    expect(missingReceipts.performanceEndingCapital).toBeUndefined();
    expect(
      createBitcoinReturnCheckpoints({
        collections,
        account: fission.ownerAccount,
        summaries: [{ ...summary, securityFees: 30n }],
        fissions: [fission],
        terms: [],
      })[0].investments,
    ).toBeUndefined();

    fission.initialSatoshis = 100_000_000n;
    fission.satoshis = 40_000_000n;
    fission.liquidityPromised = 40n;
    const [awaitingRepayment] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
    });
    expect(awaitingRepayment.totalReturn).toBeUndefined();

    fission.repayments.push({
      satoshis: 60_000_000n,
      liquidityRepaid: 60n,
      redemptionAmount: 60n,
      blockNumber: 160,
      blockHash: `0x${'16'.repeat(32)}`,
      eventIndex: 0,
      tick: 20,
      blockTime: new Date('2026-01-02T00:00:00Z'),
    });
    const [partiallyRepaid] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
    });
    expect(partiallyRepaid).toMatchObject({
      investedCost: 100n,
      receivedLiquidity: 100n,
      repaymentAmount: 40n,
      performanceEndingCapital: 85n,
      totalReturn: -15,
    });
    expect(partiallyRepaid.capitalFlows?.map(flow => flow.amount)).toEqual([100n, -60n]);
    fission.feeHistoryCompleteThroughBlock = 160;
    const repaymentReturn = createBitcoinReturnCheckpoints({
      account: fission.ownerAccount,
      collections: [],
      fissions: [fission],
      summaries: [summary],
      terms,
    }).find(checkpoint => 'action' in checkpoint);
    expect(repaymentReturn && 'action' in repaymentReturn && repaymentReturn.action.blockTime).toEqual(
      new Date('2026-01-02T00:00:00Z'),
    );
    expect(repaymentReturn?.investments?.[0]).toMatchObject({ startingCapital: 100n, endingCapital: 85n });
    expect(repaymentReturn?.investments?.[0].capitalFlows?.map(flow => flow.amount)).toEqual([100n, -60n]);

    fission.satoshis = 100_000_000n;
    fission.liquidityPromised = 100n;
    fission.repayments = [];

    const lowerPrice = new PriceIndex();
    lowerPrice.btcUsdPrice = new BigNumber(0.00008);
    lowerPrice.argonUsdPrice = new BigNumber(1);
    lowerPrice.argonUsdTargetPrice = new BigNumber(1);
    const [positionAfterPriceDrop] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: lowerPrice,
    });
    expect(positionAfterPriceDrop).toMatchObject({
      performanceEndingCapital: 85n,
      totalReturn: -15,
    });

    const [positionWithoutCurrentPrice] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: false,
    });
    expect(positionWithoutCurrentPrice).toMatchObject({
      performanceEndingCapital: 85n,
      totalReturn: -15,
    });

    const underlying = bitcoinFinancials.createFinancialPositions({
      summaries: [
        {
          ...summary,
          valueOfBtc: 150n,
          totalLiquidity: 100n,
          pendingLiquidity: 0n,
          receivedLiquidity: 100n,
          totalFees: 15n,
        } as IBitcoinLockSummary,
      ],
      hasCurrentPrice: true,
    });
    const bitcoin = reduceFinancialPositions(readySnapshots([...underlying, position])).groupSummaries.bitcoin;

    expect(bitcoin.currentValue).toBe(70n);
    expect(bitcoin.returnSummary).toMatchObject({
      investmentPositionCount: 1,
      eligiblePositionCount: 1,
      returnAmount: -15n,
      percent: -15,
    });

    const [positionUsingCurrentCoverageFallback] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms: [],
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
    });
    expect(positionUsingCurrentCoverageFallback).toMatchObject({
      cosignerGuaranteeCost: 10n,
      transactionFees: 5n,
      totalFees: 15n,
    });
    expect(positionUsingCurrentCoverageFallback.totalReturn).toBeTypeOf('number');

    const currentBitcoin = reduceFinancialPositions(
      readySnapshots([...underlying, positionUsingCurrentCoverageFallback]),
    ).groupSummaries.bitcoin;
    expect(currentBitcoin.currentValue).toBe(70n);
    expect(currentBitcoin.returnSummary.availability).toBe('available');

    fission.ratchets.push({
      source: 'fission',
      sourceRatchetIndex: 1,
      ratchetNumber: 1,
      microgonsAtTargetPerBtc: 120n,
      liquidityPromised: 120n,
      amountMinted: 20n,
      amountBurned: 0n,
      mintPending: 0n,
      txFee: 2n,
      blockNumber: 160,
      tick: 20,
    });
    fission.microgonsAtTargetPerBtc = 120n;
    fission.liquidityPromised = 120n;
    fission.ratchetNumber = 1;
    fission.lastUpdatedArgonBlock = 160;
    fission.feeHistoryCompleteThroughBlock = 160;
    const [positionAfterUpRatchet] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
    });
    expect(positionAfterUpRatchet).toMatchObject({
      performanceEndingCapital: 103n,
      totalReturn: 3,
    });

    fission.ratchets.splice(1);
    fission.ratchets.push({
      source: 'fission',
      sourceRatchetIndex: 1,
      ratchetNumber: 1,
      microgonsAtTargetPerBtc: 80n,
      liquidityPromised: 80n,
      amountMinted: 80n,
      amountBurned: 80n,
      mintPending: 0n,
      txFee: 2n,
      blockNumber: 160,
      tick: 20,
    });
    fission.microgonsAtTargetPerBtc = 80n;
    fission.liquidityPromised = 80n;
    fission.ratchetNumber = 1;
    fission.lastUpdatedArgonBlock = 160;
    fission.feeHistoryCompleteThroughBlock = 160;
    const [positionAfterDownRatchet] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: lowerPrice,
    });
    expect(positionAfterDownRatchet).toMatchObject({
      receivedLiquidity: 100n,
      performanceEndingCapital: 103n,
      totalReturn: 3,
    });

    fission.ratchets.push({
      source: 'fission',
      sourceRatchetIndex: 2,
      ratchetNumber: 2,
      microgonsAtTargetPerBtc: 120n,
      liquidityPromised: 120n,
      amountMinted: 40n,
      amountBurned: 0n,
      mintPending: 0n,
      txFee: 3n,
      blockNumber: 170,
      tick: 30,
    });
    fission.microgonsAtTargetPerBtc = 120n;
    fission.liquidityPromised = 120n;
    fission.ratchetNumber = 2;
    fission.lastUpdatedArgonBlock = 170;
    fission.feeHistoryCompleteThroughBlock = 170;
    const [positionAfterBothRatchets] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: currentPrice,
    });
    expect(positionAfterBothRatchets).toMatchObject({
      receivedLiquidity: 140n,
      performanceEndingCapital: 140n,
      totalReturn: 40,
    });
    expect(
      createBitcoinReturnCheckpoints({
        collections,
        account: fission.ownerAccount,
        summaries: [summary],
        fissions: [fission],
        terms,
      })[0].investments,
    ).toEqual(collected[0].investments);

    fission.ratchets[0].txFee = undefined;
    const [positionWithoutTransactionHistory] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
    });
    expect(positionWithoutTransactionHistory.transactionFees).toBeUndefined();
    expect(positionWithoutTransactionHistory.totalFees).toBeUndefined();
    expect(positionWithoutTransactionHistory.totalReturn).toBeUndefined();
  });

  it('advances Liquid returns after renewal carries its paid guarantee to the new lock', () => {
    const lock = createBitcoinFinancialLock({
      fundedSatoshis: 100_000_000n,
      securitizedSatoshis: 100_000_000n,
      securitizationCoverageMicrogons: 80n,
      securitizationTick: 5,
      securityFees: 10n,
      createdAtArgonBlock: 100,
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      securityFees: 10n,
      record: lock,
    } as IBitcoinLockSummary;
    const fission = createBitcoinFissionFixture({
      origin: 'created',
      satoshis: 100_000_000n,
      createdAtArgonBlock: 110,
      createdAtTick: 10,
      createdBlockTime: new Date('2026-01-01T18:00:00Z'),
      lastUpdatedArgonBlock: 110,
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: 100n,
          liquidityPromised: 100n,
          amountMinted: 100n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 5n,
          blockNumber: 110,
          tick: 10,
        },
      ],
    });
    const terms: IBitcoinSecuritizationTerm[] = [
      {
        lockId: lock.lockId!,
        termIndex: 0,
        origin: 'created',
        startTick: 5,
        startBlockNumber: 100,
        securitizedSatoshis: 100_000_000n,
        securitizationCoverageMicrogons: 80n,
        cumulativeNetSecurityFee: 10n,
        addedNetSecurityFee: 10n,
      },
    ];
    const collections: IAccountCollectionRecord[] = [
      {
        account: fission.ownerAccount,
        recipient: fission.ownerAccount,
        blockNumber: 150,
        blockHash: '0x150',
        blockTime: new Date('2026-01-02T00:00:00Z'),
        extrinsicIndex: 0,
        collectionIndex: 0,
        amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 20n },
        bitcoinEarningsByLiquid: { 7: 20n },
      },
    ];
    const args = {
      account: fission.ownerAccount,
      summaries: [summary],
      fissions: [fission],
      terms,
      collections,
      activeFissionIds: new Set([fission.fissionId]),
      hasCurrentPrice: false,
    };
    const book = new FinancialPositionBook();
    book.setScope({ ownedAccounts: [fission.ownerAccount] });
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions: createBitcoinLiquidPositions(args),
        observation: { observedAt: collections[0].blockTime },
        returnCheckpoints: createBitcoinReturnCheckpoints(args),
      },
    ]);
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin.returnSummary).toMatchObject({
      availability: 'available',
      percent: 5,
    });

    const renewedLock = createBitcoinFinancialLock({
      ...lock,
      uuid: 'renewed-lock',
      lockId: 8,
      renewedFromLockId: lock.lockId,
      renewedAtArgonBlock: 210,
      createdAtArgonBlock: 200,
    });
    args.summaries.push({ ...summary, uuid: renewedLock.uuid, lockId: renewedLock.lockId, record: renewedLock });
    fission.lockId = renewedLock.lockId!;
    collections.push({
      ...collections[0],
      blockNumber: 250,
      blockHash: '0x250',
      blockTime: new Date('2026-01-03T00:00:00Z'),
      amounts: { ...emptyCollectAmounts(), bitcoinEarnings: 30n },
      bitcoinEarningsByLiquid: { 7: 30n },
    });
    const checkpoints = createBitcoinReturnCheckpoints(args);
    expect(checkpoints.at(-1)?.investments?.[0]).toMatchObject({ startingCapital: 100n, endingCapital: 135n });
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions: createBitcoinLiquidPositions(args),
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: checkpoints,
      },
    ]);
    const returns = reduceFinancialPositions(book.snapshots).groupSummaries.bitcoin.returnSummary;
    expect(returns).toMatchObject({ availability: 'available', percent: 35 });
    expect(returns.isStale).not.toBe(true);

    // Backfilled Liquids that closed before renewal retain the original lock ID.
    args.fissions.unshift(
      createBitcoinFissionFixture({
        ...fission,
        fissionId: 6,
        liquidId: 6,
        lockId: lock.lockId,
        createdAtArgonBlock: 101,
        createdAtTick: 5,
        createdBlockTime: new Date('2026-01-01T00:00:00Z'),
        lastUpdatedArgonBlock: 109,
        feeHistoryCompleteThroughBlock: 109,
        ratchets: [{ ...fission.ratchets[0], blockNumber: 101, tick: 5 }],
        closedAtArgonBlock: 109,
        closedAtTick: 9,
        closedBlockTime: new Date('2026-01-01T12:00:00Z'),
        redemptionAmount: 100n,
        closeTxFee: 1n,
      }),
    );
    const restoredCheckpoints = createBitcoinReturnCheckpoints(args);
    const latestActiveCheckpoint = restoredCheckpoints.find(
      checkpoint =>
        checkpoint.positionId === 'bitcoin-liquid:7' &&
        'collection' in checkpoint &&
        checkpoint.collection.blockNumber === 250,
    );
    expect(latestActiveCheckpoint?.investments?.[0]).toMatchObject({ startingCapital: 100n, endingCapital: 143n });
    const restoredPositions = createBitcoinLiquidPositions(args);
    book.commit([
      {
        refresh: book.beginRefresh('bitcoin'),
        positions: restoredPositions,
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: restoredCheckpoints,
      },
    ]);
    const restoredGroup = book.snapshots.find(snapshot => snapshot.group === 'bitcoin')!;
    const activeReturn = calculatePositionReturn(
      restoredPositions.filter(position => position.liquidId === fission.liquidId),
      restoredGroup,
    );
    expect(activeReturn).toMatchObject({ availability: 'available', percent: 43 });
    expect(activeReturn.isStale).not.toBe(true);
  });

  it('freezes completed Liquid returns from its realized proceeds rather than the Bitcoin market value', () => {
    const lock = createBitcoinFinancialLock({
      fundedSatoshis: 100_000_000n,
      securitizedSatoshis: 100_000_000n,
      securitizationCoverageMicrogons: 80n,
      securitizationTick: 0,
      securityFees: 10n,
      createdAtArgonBlock: 150,
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 150n,
      startingCapital: 100n,
      endingCapital: 155n,
      pendingLiquidity: 0n,
      receivedLiquidity: 100n,
      securityFees: 10n,
      totalFees: 22n,
      unlockAmount: 80n,
      record: lock,
    } as IBitcoinLockSummary;
    const fission = createBitcoinFissionFixture({
      origin: 'created',
      fissionId: 21,
      liquidId: 12,
      satoshis: 100_000_000n,
      liquidityPromised: 100n,
      createdAtTick: 10,
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: 100n,
          liquidityPromised: 100n,
          amountMinted: 100n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 5n,
          blockNumber: 159,
          tick: 10,
        },
      ],
    });

    const [activePosition] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms: [],
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });
    expect(activePosition).toMatchObject({ lifecycle: 'active', cosignerGuaranteeCost: 10n, totalFees: 15n });
    expect(activePosition.totalReturn).toBeTypeOf('number');

    const close = {
      closedAtArgonBlock: 170,
      closedAtTick: 20,
      closedBlockTime: new Date('2026-01-02T00:00:00Z'),
      closeReason: 'closed',
      redemptionAmount: 90n,
      closeTxFee: 7n,
      feeHistoryCompleteThroughBlock: 170,
      btcPriceAtCloseMicrogons: 150n,
    };
    Object.assign(fission, close);

    const [position] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms: [],
      activeFissionIds: new Set(),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });

    expect(position).toMatchObject({
      lifecycle: 'completed',
      cosignerGuaranteeCost: 10n,
      transactionFees: 12n,
      totalFees: 22n,
      performanceEndingCapital: 88n,
      totalReturn: -12,
    });

    fission.btcPriceAtCloseMicrogons = 80n;
    fission.redemptionAmount = 80n;
    const [positionClosedBelowTarget] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms: [],
      activeFissionIds: new Set(),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });
    expect(positionClosedBelowTarget).toMatchObject({
      performanceEndingCapital: 98n,
      totalReturn: -2,
    });

    fission.btcPriceAtCloseMicrogons = undefined;
    const [positionMissingClosingPrice] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms: [],
      activeFissionIds: new Set(),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });
    expect(positionMissingClosingPrice).toMatchObject({
      performanceEndingCapital: 98n,
      totalReturn: -2,
    });

    fission.closeReason = 'lock-spent';
    for (const [redemptionAmount, totalReturn] of [
      [80n, -2],
      [0n, 78],
    ] as const) {
      fission.redemptionAmount = redemptionAmount;
      const [terminatedPosition] = createBitcoinLiquidPositions({
        summaries: [summary],
        fissions: [fission],
        terms: [],
        activeFissionIds: new Set(),
        hasCurrentPrice: false,
      });
      expect(terminatedPosition.totalReturn).toBe(totalReturn);
    }

    fission.redemptionAmount = undefined;
    fission.closeTxFee = 0n;
    const [spentPosition] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms: [],
      activeFissionIds: new Set(),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });
    expect(spentPosition.totalFees).toBeDefined();
    expect(spentPosition.totalReturn).toBeUndefined();
    expect(spentPosition.performanceEndingCapital).toBeUndefined();
  });

  it('uses recovered fee history without enriching the current Fission model', () => {
    const lock = createBitcoinFinancialLock({
      fundedSatoshis: 100_000_000n,
      securitizedSatoshis: 100_000_000n,
      securitizationCoverageMicrogons: 80n,
      securitizationTick: 0,
      securityFees: 10n,
      createdAtArgonBlock: 150,
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 150n,
      securityFees: 10n,
      unlockAmount: 80n,
      record: lock,
    } as IBitcoinLockSummary;
    const current = new BitcoinFission({
      ownerAccount: '5owner',
      fissionId: 21,
      liquidId: 12,
      lockId: 7,
      satoshis: 100_000_000n,
      microgonsAtTargetPerBtc: 100n,
      liquidityPromised: 100n,
      createdAtArgonBlock: 159,
      ratchetNumber: 0,
      lastUpdatedArgonBlock: 159,
    });
    const recovered: IBitcoinFissionRecord = {
      ...current,
      origin: 'created',
      createdAtArgonBlock: 159,
      lastUpdatedArgonBlock: 159,
      createdAtTick: 10,
      createdBlockTime: new Date('2026-01-01T00:00:00Z'),
      feeHistoryCompleteThroughBlock: 159,
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: 100n,
          liquidityPromised: 100n,
          amountMinted: 100n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 5n,
          blockNumber: 159,
          tick: 10,
        },
      ],
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    };

    const [position] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [new BitcoinFission(recovered)],
      terms: [],
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });

    expect(position).toMatchObject({ transactionFees: 5n, totalFees: 15n });
    expect(current.ratchets).toEqual([]);
  });

  it('keeps known fees through pending mint, ratchet, and close checkpoints', () => {
    const lock = createBitcoinFinancialLock({
      fundedSatoshis: 100_000_000n,
      securitizedSatoshis: 100_000_000n,
      securitizationCoverageMicrogons: 80n,
      securitizationTick: 0,
      securityFees: 10n,
      createdAtArgonBlock: 150,
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 150n,
      startingCapital: 100n,
      endingCapital: 155n,
      pendingLiquidity: 0n,
      receivedLiquidity: 100n,
      securityFees: 10n,
      totalFees: 15n,
      unlockAmount: 80n,
      record: lock,
    } as IBitcoinLockSummary;
    const fission = createBitcoinFissionFixture({
      origin: 'created',
      fissionId: 21,
      liquidId: 12,
      satoshis: 100_000_000n,
      liquidityPromised: 100n,
      createdAtTick: 10,
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: 100n,
          liquidityPromised: 100n,
          amountMinted: 100n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 5n,
          blockNumber: 159,
          tick: 10,
        },
      ],
    });
    const project = (activeFissionIds: ReadonlySet<number>) =>
      createBitcoinLiquidPositions({
        summaries: [summary],
        fissions: [fission],
        terms: [],
        activeFissionIds,
        hasCurrentPrice: true,
        priceIndex: bitcoinPriceIndex,
      })[0];

    expect(project(new Set([21]))).toMatchObject({ transactionFees: 5n, cosignerGuaranteeCost: 10n, totalFees: 15n });

    fission.pendingMints.push({
      queueIndex: 1n,
      fissionId: 21,
      lockId: 7,
      ownerAccount: '5owner',
      remainingAmount: 40n,
      maxAmountPerFrame: 10n,
    });
    expect(project(new Set([21]))).toMatchObject({ pendingLiquidity: 40n, totalFees: 15n });

    fission.pendingMints = [];
    fission.ratchets.push({
      source: 'fission',
      sourceRatchetIndex: 1,
      ratchetNumber: 1,
      microgonsAtTargetPerBtc: 120n,
      liquidityPromised: 120n,
      amountMinted: 20n,
      amountBurned: 0n,
      mintPending: 0n,
      txFee: 7n,
      blockNumber: 160,
      tick: 20,
    });
    fission.ratchetNumber = 1;
    fission.lastUpdatedArgonBlock = 160;
    fission.feeHistoryCompleteThroughBlock = 160;
    expect(project(new Set([21]))).toMatchObject({ transactionFees: 12n, cosignerGuaranteeCost: 10n, totalFees: 22n });

    const close = {
      closedAtArgonBlock: 170,
      closedAtTick: 30,
      closedBlockTime: new Date('2026-01-02T00:00:00Z'),
      closeReason: 'closed',
      redemptionAmount: 90n,
      closeTxFee: 3n,
      lastUpdatedArgonBlock: 170,
      feeHistoryCompleteThroughBlock: 170,
      btcPriceAtCloseMicrogons: 150n,
    };
    Object.assign(fission, close);
    expect(project(new Set())).toMatchObject({ lifecycle: 'completed', transactionFees: 15n, totalFees: 25n });
  });

  it.each([10n, 27n])('preserves direct Fission fees when a removed Lock counter records %s', nativeNetFees => {
    const lock = createBitcoinFinancialLock({
      status: BitcoinLockStatus.Released,
      securityFees: nativeNetFees,
      fundedSatoshis: 200_000_000n,
    });
    const fission = createBitcoinFissionFixture({
      origin: 'created',
      fissionId: 21,
      liquidId: 12,
      lockId: lock.lockId!,
      satoshis: 200_000_000n,
      createdAtTick: 0,
      closedAtArgonBlock: 170,
      closedAtTick: 20,
      closedBlockTime: new Date('2026-01-02T00:00:00Z'),
      closeTxFee: 0n,
      closeReason: 'closed',
      redemptionAmount: 90n,
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          microgonsAtTargetPerBtc: 50n,
          liquidityPromised: 100n,
          amountMinted: 100n,
          amountBurned: 0n,
          mintPending: 0n,
          netSecurityFee: 17n,
          txFee: 3n,
          blockNumber: 160,
          tick: 0,
        },
      ],
    });
    const summary = {
      lockId: lock.lockId,
      record: lock,
      securityFees: nativeNetFees,
      valueOfBtc: 150n,
      satoshis: lock.fundedSatoshis,
    } as IBitcoinLockSummary;
    const terms: IBitcoinSecuritizationTerm[] = [
      {
        lockId: lock.lockId!,
        termIndex: 0,
        origin: 'created',
        startTick: 0,
        startBlockNumber: 150,
        securitizedSatoshis: 100_000_000n,
        cumulativeNetSecurityFee: 10n,
        addedNetSecurityFee: 10n,
      },
    ];
    const projected = applyBitcoinFissionValuation({
      summary,
      fissions: [fission],
      activeFissionIds: new Set(),
      currentRedemptionAmount: undefined,
      terms,
    });
    expect(projected).toMatchObject({ securityFees: 27n, totalFees: 30n, endingCapital: 130n });
    expect(lock.securityFees).toBe(nativeNetFees);
    const [position] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms,
      activeFissionIds: new Set(),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });
    expect(position).toMatchObject({ cosignerGuaranteeCost: 27n, transactionFees: 3n, totalFees: 30n });
    expect(position.liquid.history[0]).toMatchObject({ securityFee: 27n, actionFees: 30n });
    expect(position.totalReturn).toBe(-20);
  });

  it('splits lock cosigner guarantee when fission capacity is reused by a later Liquid', () => {
    const lock = createBitcoinFinancialLock({
      fundedSatoshis: 100_000_000n,
      securitizedSatoshis: 100_000_000n,
      securitizationCoverageMicrogons: 80n,
      securitizationTick: 0,
      securityFees: 10n,
      createdAtArgonBlock: 150,
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 150n,
      startingCapital: 100n,
      endingCapital: 155n,
      pendingLiquidity: 0n,
      receivedLiquidity: 100n,
      securityFees: 10n,
      totalFees: 15n,
      unlockAmount: 80n,
      record: lock,
    } as IBitcoinLockSummary;
    const openingRatchet = {
      source: 'fission' as const,
      sourceRatchetIndex: 0,
      ratchetNumber: 0,
      microgonsAtTargetPerBtc: 100n,
      liquidityPromised: 100n,
      amountMinted: 100n,
      amountBurned: 0n,
      mintPending: 0n,
      txFee: 5n,
      blockNumber: 159,
      tick: 10,
    };
    const first = createBitcoinFissionFixture({
      origin: 'created',
      fissionId: 21,
      liquidId: 12,
      satoshis: 100_000_000n,
      liquidityPromised: 100n,
      createdAtTick: 10,
      ratchets: [openingRatchet],
      closedAtArgonBlock: 170,
      closedAtTick: 20,
      closedBlockTime: new Date('2026-01-02T00:00:00Z'),
      closeReason: 'closed',
      redemptionAmount: 90n,
      closeTxFee: 3n,
      btcPriceAtCloseMicrogons: 150n,
    });
    const second = createBitcoinFissionFixture({
      origin: 'created',
      fissionId: 22,
      liquidId: 13,
      satoshis: 100_000_000n,
      liquidityPromised: 100n,
      createdAtArgonBlock: 180,
      lastUpdatedArgonBlock: 180,
      createdAtTick: 30,
      createdAt: new Date('2026-01-03T00:00:00Z'),
      ratchets: [{ ...openingRatchet, blockNumber: 180, tick: 30 }],
    });

    const positions = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [first, second],
      terms: [
        {
          lockId: 7,
          termIndex: 0,
          origin: 'created',
          startTick: 0,
          startBlockNumber: 150,
          securitizedSatoshis: 100_000_000n,
          securitizationCoverageMicrogons: 80n,
          cumulativeNetSecurityFee: 10n,
          addedNetSecurityFee: 10n,
        },
      ],
      activeFissionIds: new Set([22]),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });

    expect(positions).toHaveLength(2);
    expect(positions.map(position => position.cosignerGuaranteeCost)).toEqual([7n, 3n]);
    expect(positions.map(position => position.totalFees)).toEqual([15n, 8n]);
    expect(positions.every(position => typeof position.totalReturn === 'number')).toBe(true);
  });

  it.each([
    { label: 'member', gross: 3n, coupon: 0n, net: 3n },
    { label: 'operator', gross: 3n, coupon: 3n, net: 0n },
  ])('assigns the $label lock cosigner guarantee share to native Liquid creation', ({ gross, coupon, net }) => {
    const lock = createBitcoinFinancialLock({
      fundedSatoshis: 100_000_000n,
      securitizedSatoshis: 100_000_000n,
      securitizationTick: 0,
      securityFees: gross,
      couponFeesPaid: coupon,
    });
    const fission = createBitcoinFissionFixture({
      origin: 'created',
      fissionId: 21,
      liquidId: 12,
      satoshis: 100_000_000n,
      createdAtTick: 0,
      ratchets: [
        {
          source: 'fission',
          sourceRatchetIndex: 0,
          ratchetNumber: 0,
          microgonsAtTargetPerBtc: 100n,
          liquidityPromised: 100n,
          amountMinted: 100n,
          amountBurned: 0n,
          mintPending: 0n,
          txFee: 0n,
          blockNumber: 159,
          tick: 0,
        },
      ],
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 150n,
      securityFees: net,
      unlockAmount: 80n,
      record: lock,
    } as IBitcoinLockSummary;
    const [position] = createBitcoinLiquidPositions({
      summaries: [summary],
      fissions: [fission],
      terms: [],
      activeFissionIds: new Set([21]),
      hasCurrentPrice: true,
      priceIndex: bitcoinPriceIndex,
    });

    expect(position).toMatchObject({ cosignerGuaranteeCost: net, totalFees: net });
  });

  it('counts shared create and close fees once for a multi-Fission Liquid', () => {
    const locks = [
      createBitcoinFinancialLock({ uuid: 'liquid-lock-1', lockId: 7, fundedSatoshis: 50_000_000n }),
      createBitcoinFinancialLock({ uuid: 'liquid-lock-2', lockId: 8, fundedSatoshis: 50_000_000n }),
    ];
    const summaries = locks.map(
      lock =>
        ({
          uuid: lock.uuid,
          lockId: lock.lockId,
          status: lock.status,
          satoshis: lock.fundedSatoshis,
          valueOfBtc: 60n,
          startingCapital: 50n,
          endingCapital: 55n,
          pendingLiquidity: 0n,
          receivedLiquidity: 50n,
          securityFees: 0n,
          totalFees: 0n,
          unlockAmount: 50n,
          record: lock,
        }) as IBitcoinLockSummary,
    );
    const fissionFixtures = locks.map((lock, index) =>
      createBitcoinFissionFixture({
        origin: 'created',
        fissionId: 21 + index,
        liquidId: 12,
        lockId: lock.lockId!,
        satoshis: 50_000_000n,
        liquidityPromised: 50n,
        createdAtTick: 10,
        closedAtArgonBlock: 160,
        closedAtTick: 11,
        closedBlockTime: new Date('2026-01-02T00:00:00Z'),
        closedExtrinsicIndex: 4,
        closeReason: 'closed',
        redemptionAmount: 45n,
        closeTxFee: 4n,
        btcPriceAtCloseMicrogons: 120n,
        ratchets: [
          {
            source: 'fission',
            sourceRatchetIndex: 0,
            ratchetNumber: 0,
            microgonsAtTargetPerBtc: 100n,
            liquidityPromised: 50n,
            amountMinted: 50n,
            amountBurned: 0n,
            mintPending: 0n,
            txFee: 5n,
            blockNumber: 159,
            tick: 10,
            extrinsicIndex: 3,
          },
        ],
      }),
    );
    const fissions = fissionFixtures;

    const [position] = createBitcoinLiquidPositions({
      summaries,
      fissions,
      terms: [],
      activeFissionIds: new Set(),
      hasCurrentPrice: true,
    });

    expect(position.transactionFees).toBe(9n);
  });

  it('keeps historical fees separate from the current Bitcoin value', () => {
    const lock = createBitcoinFinancialLock({
      fundedSatoshis: 10_000_000n,
      securitizedSatoshis: 10_000_000n,
      securitizationCoverageMicrogons: 8_000n,
      securityFees: 10n,
      btcPriceAtRemovalMicrogons: 60_000n,
    });
    const fission = createBitcoinFissionFixture({
      satoshis: 10_000_000n,
      liquidityPromised: 8_000n,
      createdAtTick: 0,
      closedAtArgonBlock: 3,
      closedAtTick: 10,
      closedBlockTime: new Date('2026-01-02T00:00:00Z'),
      closeReason: 'closed',
      redemptionAmount: 7_000n,
      btcPriceAtCloseMicrogons: 60_000n,
      ratchets: [
        {
          source: 'lock',
          sourceRatchetIndex: 0,
          microgonsAtTargetPerBtc: 9_000n,
          amountMinted: 8_500n,
          amountBurned: 0n,
          mintPending: 0n,
          securityFee: 10n,
          txFee: 5n,
          blockNumber: 1,
        },
        {
          source: 'lock',
          sourceRatchetIndex: 1,
          microgonsAtTargetPerBtc: 8_000n,
          amountMinted: 0n,
          amountBurned: 0n,
          mintPending: 0n,
          securityFee: 0n,
          txFee: 0n,
          blockNumber: 2,
        },
      ],
    });
    const currency = {
      priceIndex: {},
      convertSatToBtc: () => 0.1,
      convertBtcToMicrogon: () => 7_000n,
    } as unknown as Currency;
    const bitcoinLocks = new BitcoinLocks(
      Promise.resolve({} as never),
      {} as never,
      {} as never,
      currency,
      {} as never,
      {} as never,
    );
    vi.spyOn(bitcoinLocks, 'getLockProcessingDetails').mockReturnValue({ confirmations: 3 } as never);
    vi.spyOn(bitcoinLocks, 'getLockProcessingError').mockReturnValue('');
    vi.spyOn(bitcoinLocks, 'hasObservedFundingSignal').mockReturnValue(true);
    bitcoinLocks.releases.data.releasesById['release-1'] = {
      id: 'release-1',
      sendId: 'release-1',
      kind: BitcoinReleaseKind.Lock,
      lockId: lock.lockId!,
      releaseNumber: 1,
      status: BitcoinReleaseStatus.Complete,
      inputUtxoIds: [],
      toScriptPubkey: '0x0014abcd',
      bitcoinNetworkFee: 100_000n,
      destinationSatoshis: 0n,
      changeSatoshis: 0n,
      argonTxFeeMicrogons: 3n,
      vaultSignatures: [],
      createdAt: new Date('2026-01-02T00:00:00Z'),
      updatedAt: new Date('2026-01-02T00:00:00Z'),
    };
    const applyValuation = () =>
      applyBitcoinFissionValuation({
        summary: bitcoinLocks.createLockSummary(lock),
        fissions: [fission],
        activeFissionIds: new Set(),
        currentRedemptionAmount: undefined,
      });

    const completeSummary = applyValuation();
    expect(completeSummary).toMatchObject({
      valueOfBtc: 7_000n,
      securityFees: 10n,
      transactionFees: 5n,
      totalFees: 15n,
      unlockAmount: 7_000n,
      historicalTransactionFees: 68n,
      historicalTotalFees: 78n,
    });
    const [position] = createBitcoinLiquidPositions({
      summaries: [completeSummary],
      fissions: [fission],
      terms: [
        {
          lockId: 7,
          termIndex: 0,
          origin: 'created',
          startTick: 0,
          startBlockNumber: 1,
          securitizedSatoshis: 10_000_000n,
          cumulativeNetSecurityFee: 10n,
          addedNetSecurityFee: 10n,
          endTick: 10,
        },
      ],
      activeFissionIds: new Set(),
      hasCurrentPrice: false,
    });
    expect(position).toMatchObject({ transactionFees: 68n, cosignerGuaranteeCost: 10n, totalFees: 78n });
  });

  it('keeps retained down-ratchet liquidity in the Bitcoin asset without treating the lock as an investment', () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'down-ratchet',
      status: BitcoinLockStatus.LockFunded,
      securitizationCoverageMicrogons: 100n,
    });
    const fission = createBitcoinFissionFixture({
      liquidityPromised: 100n,
      ratchets: [
        {
          source: 'lock',
          sourceRatchetIndex: 0,
          microgonsAtTargetPerBtc: 120n,
          amountMinted: 120n,
          amountBurned: 0n,
          mintPending: 0n,
          liquidityPromised: 120n,
          securityFee: 0n,
          txFee: 0n,
          blockNumber: 1,
        },
        {
          source: 'lock',
          sourceRatchetIndex: 1,
          microgonsAtTargetPerBtc: 100n,
          amountMinted: 100n,
          amountBurned: 100n,
          mintPending: 100n,
          liquidityPromised: 100n,
          securityFee: 0n,
          txFee: 0n,
          blockNumber: 2,
        },
      ],
    });
    const currency = {
      priceIndex: {},
      convertSatToBtc: vi.fn(() => 0.0001),
      convertBtcToMicrogon: vi.fn(() => 100n),
    } as unknown as Currency;
    const bitcoinLocks = new BitcoinLocks(
      Promise.resolve({} as never),
      {} as never,
      {} as never,
      currency,
      {} as never,
      {} as never,
    );
    vi.spyOn(bitcoinLocks, 'getLockProcessingDetails').mockReturnValue({ confirmations: 3 } as never);
    vi.spyOn(bitcoinLocks, 'getLockProcessingError').mockReturnValue('');
    vi.spyOn(bitcoinLocks, 'hasObservedFundingSignal').mockReturnValue(true);
    const summary = applyBitcoinFissionValuation({
      summary: bitcoinLocks.createLockSummary(lock),
      fissions: [fission],
      activeFissionIds: new Set(),
      currentRedemptionAmount: 100n,
    });
    const positions = bitcoinFinancials.createFinancialPositions({ summaries: [summary], hasCurrentPrice: true });
    const bitcoin = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.bitcoin;

    expect(summary).toMatchObject({
      valueOfBtc: 100n,
      pendingLiquidity: 100n,
      receivedLiquidity: 20n,
      startingCapital: 120n,
      endingCapital: 140n,
      totalReturn: 16.666666666666668,
    });
    expect(bitcoin).toMatchObject({
      grossAssets: 200n,
      grossLiabilities: 100n,
      currentValue: 100n,
    });
    expect(bitcoin.returnSummary).toMatchObject({
      availability: 'not-applicable',
      eligiblePositionCount: 0,
      investmentPositionCount: 0,
    });
  });

  it('preserves native Bitcoin quantity while converted values wait for a current price', () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'lock-2',
      fundedSatoshis: 20_000n,
      securitizedSatoshis: 20_000n,
    });
    const summary = {
      uuid: lock.uuid,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 1n,
      startingCapital: 100n,
      totalLiquidity: 30n,
      pendingLiquidity: 0n,
      receivedLiquidity: 30n,
      totalFees: 5n,
      unlockAmount: 1n,
      endingCapital: 124n,
      record: lock,
    } as IBitcoinLockSummary;

    const positions = bitcoinFinancials.createFinancialPositions({ summaries: [summary], hasCurrentPrice: false });
    const aggregate = reduceFinancialPositions(readySnapshots(positions));

    expect(positions).toHaveLength(2);
    expect(positions[0]?.kind === 'bitcoin-asset' && positions[0].lock.fundedSatoshis).toBe(20_000n);
    expect(positions[0]).not.toHaveProperty('investedCost');
    expect(positions.every(position => position.currentValue === undefined)).toBe(true);
    expect(aggregate.readiness).toBe('partial');
    expect(aggregate.groupSummaries.bitcoin.returnSummary.availability).toBe('not-applicable');
  });

  it('keeps pending mint from a released Bitcoin lock as an asset', () => {
    const removedAt = new Date('2026-01-31T12:00:00Z');
    const lock = createBitcoinFinancialLock({
      uuid: 'lock-released',
      status: BitcoinLockStatus.Released,
      removalBlockTime: removedAt,
      removalReason: 'released',
      btcPriceAtRemovalMicrogons: 1_200_000n,
      updatedAt: new Date('2026-02-01T00:00:00Z'),
    });
    const summary = {
      uuid: lock.uuid,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 999n,
      startingCapital: 100n,
      totalLiquidity: 30n,
      pendingLiquidity: 10n,
      receivedLiquidity: 30n,
      totalFees: 5n,
      historicalTotalFees: 20n,
      unlockAmount: 999n,
      endingCapital: 999n,
      record: lock,
    } as IBitcoinLockSummary;

    const positions = bitcoinFinancials.createFinancialPositions({
      summaries: [summary],
      hasCurrentPrice: true,
    });
    const bitcoin = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.bitcoin;

    expect(positions).toEqual([
      expect.objectContaining({
        lifecycle: 'completed',
        currentValue: 10n,
      }),
    ]);
    expect(bitcoin?.currentValue).toBe(10n);
    expect(bitcoin?.returnSummary.availability).toBe('not-applicable');
  });

  it('does not turn a released Bitcoin lock into an investment position', () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'lock-released-profit',
      status: BitcoinLockStatus.Released,
      fundedSatoshis: 13_146_391n,
      securitizedSatoshis: 13_146_391n,
      removalBlockTime: new Date('2026-07-02T20:51:01Z'),
      removalReason: 'released',
      btcPriceAtRemovalMicrogons: 58_105_590_350n,
      createdAt: new Date('2026-06-11T00:00:00Z'),
    });
    const summary = {
      uuid: lock.uuid,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 7_638_788_100n,
      startingCapital: 8_672_857_884n,
      totalLiquidity: 8_672_857_884n,
      pendingLiquidity: 0n,
      receivedLiquidity: 8_672_857_884n,
      totalFees: 56_794n,
      historicalTotalFees: 550_309n,
      unlockAmount: 7_597_981_840n,
      endingCapital: 9_747_183_619n,
      record: lock,
    } as IBitcoinLockSummary;

    const positions = bitcoinFinancials.createFinancialPositions({
      summaries: [summary],
      hasCurrentPrice: true,
    });
    const bitcoin = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.bitcoin;

    expect(positions[0]).not.toHaveProperty('investedCost');
    expect(positions[0]).not.toHaveProperty('performanceEndingCapital');
    expect(bitcoin?.returnSummary.availability).toBe('not-applicable');
  });

  it('keeps an incomplete released lock visible without inventing a settlement return', () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'lock-released-incomplete',
      status: BitcoinLockStatus.Released,
      removalReason: 'released',
      removalBlockTime: new Date('2026-02-01T00:00:00Z'),
      btcPriceAtRemovalMicrogons: 1_200_000n,
    });
    const summary = {
      uuid: lock.uuid,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 999n,
      startingCapital: 100n,
      totalLiquidity: 30n,
      pendingLiquidity: 6n,
      receivedLiquidity: 30n,
      totalFees: 5n,
      unlockAmount: 999n,
      endingCapital: 999n,
      record: lock,
    } as IBitcoinLockSummary;

    const positions = bitcoinFinancials.createFinancialPositions({ summaries: [summary], hasCurrentPrice: true });
    const bitcoin = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.bitcoin;

    expect(positions).toEqual([
      expect.objectContaining({
        id: `bitcoin-asset:${lock.uuid}`,
        lifecycle: 'completed',
        currentValue: 6n,
      }),
    ]);
    expect(bitcoin?.currentValue).toBe(6n);
    expect(bitcoin?.returnSummary.availability).toBe('not-applicable');
    expect(bitcoin?.returnSummary.returnAmount).toBeUndefined();
  });

  it('keeps only recovered pending mint after removed Bitcoin locks stop being live', () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'lock-expired-unspent',
      status: BitcoinLockStatus.Releasing,
      removalReason: 'expired',
      removalBlockTime: new Date('2026-02-01T00:00:00Z'),
      btcPriceAtRemovalMicrogons: 1_200_000n,
    });
    const summary = {
      uuid: lock.uuid,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 150n,
      startingCapital: 100n,
      totalLiquidity: 30n,
      pendingLiquidity: 10n,
      receivedLiquidity: 20n,
      totalFees: 5n,
      unlockAmount: 40n,
      endingCapital: 125n,
      record: lock,
    } as IBitcoinLockSummary;
    const spentLock = {
      ...lock,
      uuid: 'lock-spent',
      status: BitcoinLockStatus.Released,
      removalReason: 'spent',
    } as IBitcoinLockRecord;
    const spentSummary = {
      ...summary,
      uuid: spentLock.uuid,
      status: spentLock.status,
      valueOfBtc: 999n,
      pendingLiquidity: 7n,
      record: spentLock,
    } as IBitcoinLockSummary;

    const positions = bitcoinFinancials.createFinancialPositions({
      summaries: [summary, spentSummary],
      hasCurrentPrice: true,
    });
    const bitcoin = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.bitcoin;

    expect(positions).toEqual([
      expect.objectContaining({
        id: `bitcoin-asset:${lock.uuid}`,
        label: 'Expired Bitcoin lock',
        lifecycle: 'held',
        currentValue: 160n,
      }),
      expect.objectContaining({
        id: `bitcoin-asset:${spentLock.uuid}`,
        label: 'Spent Bitcoin lock',
        lifecycle: 'completed',
        currentValue: 7n,
      }),
    ]);
    expect(bitcoin?.grossAssets).toBe(167n);
    expect(bitcoin?.grossLiabilities).toBe(0n);
    expect(bitcoin?.returnSummary.availability).toBe('not-applicable');
  });

  it('does not make an active Bitcoin lock an investment when a spent lock has no value', () => {
    const lock = createBitcoinFinancialLock({
      uuid: 'lock-active',
    });
    const summary = {
      uuid: lock.uuid,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 150n,
      startingCapital: 100n,
      totalLiquidity: 100n,
      pendingLiquidity: 0n,
      receivedLiquidity: 100n,
      totalFees: 0n,
      unlockAmount: 100n,
      endingCapital: 150n,
      record: lock,
    } as IBitcoinLockSummary;
    const spentLock = {
      ...lock,
      uuid: 'lock-spent-without-value',
      status: BitcoinLockStatus.Released,
      removalReason: 'spent',
      removalBlockTime: new Date('2026-02-01T00:00:00Z'),
    } as IBitcoinLockRecord;
    const spentSummary = {
      ...summary,
      uuid: spentLock.uuid,
      status: spentLock.status,
      valueOfBtc: 0n,
      pendingLiquidity: 0n,
      endingCapital: 0n,
      record: spentLock,
    } as IBitcoinLockSummary;

    const positions = bitcoinFinancials.createFinancialPositions({
      summaries: [summary, spentSummary],
      hasCurrentPrice: true,
    });
    const bitcoin = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.bitcoin;

    expect(positions.map(position => position.id)).toEqual([
      `bitcoin-asset:${lock.uuid}`,
      `bitcoin-liability:${lock.uuid}`,
    ]);
    expect(bitcoin.returnSummary).toMatchObject({
      availability: 'not-applicable',
      eligiblePositionCount: 0,
      investmentPositionCount: 0,
    });
  });

  it('does not report Liquid debt after a funded Bitcoin lock is no longer fissioned', () => {
    const lock = createBitcoinFinancialLock({
      fissionedSatoshis: 0n,
      securitizationCoverageMicrogons: 1_500_000_000n,
    });
    const summary = {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      satoshis: lock.fundedSatoshis,
      valueOfBtc: 1_500_000_000n,
      pendingLiquidity: 0n,
      unlockAmount: 1_500_000_000n,
      record: lock,
    } as IBitcoinLockSummary;

    const positions = bitcoinFinancials.createFinancialPositions({ summaries: [summary], hasCurrentPrice: true });
    const bitcoin = reduceFinancialPositions(readySnapshots(positions)).groupSummaries.bitcoin;

    expect(positions).toEqual([
      expect.objectContaining({
        id: `bitcoin-asset:${lock.uuid}`,
        kind: 'bitcoin-asset',
      }),
    ]);
    expect(bitcoin.grossLiabilities).toBe(0n);
  });

  it('excludes ARGNOT principal price movement from bond and account returns', async () => {
    const vaultLot = createBondLot({ id: 1, bonds: 10, cumulativeEarnings: 1_000_000n });
    const argonotLot = createBondLot({
      id: 2,
      bonds: 10,
      cumulativeEarnings: 4_000_000n,
      program: { Argonot: null },
    });
    const vaultHistoryRecord: IBondLotHistoryRecord = {
      id: 1,
      accountId: vaultLot.owner,
      programType: vaultLot.programType,
      bondLotId: vaultLot.id,
      vaultId: vaultLot.vaultId,
      nativeAsset: vaultLot.nativeAsset,
      nativePrincipal: vaultLot.bondMicrogons,
      createdFrame: vaultLot.createdFrameId,
      firstObservedBlockNumber: 1,
      firstObservedBlockHash: '0x01',
      flexibilityHistory: [],
      flexibilityHistoryComplete: true,
      lastObservedBlockNumber: 1,
      earningsDestination: 'VaultForFlexible',
      earningsBackfills: [],
      earningsHistoryThroughFrame: 9,
      earningsComplete: true,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    };
    const account = createArgonAccount({
      address: vaultLot.owner,
      availableMicrogons: 15_000_000n,
      reservedMicrogons: 10_000_000n,
      availableMicronots: 15_000_000n,
      reservedMicronots: 10_000_000n,
      microgonTreasuryHold: 10_000_000n,
      micronotTreasuryHold: 10_000_000n,
    });
    const walletPositions = await createWalletsForFinancialTest(account.address).loadPositions({
      accounts: [account],
      claimedHolds: { treasury: true, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 3_000_000n,
    });
    const argonotHistory = {
      ...vaultHistoryRecord,
      id: 2,
      bondLotId: argonotLot.id,
      programType: argonotLot.programType,
      nativeAsset: argonotLot.nativeAsset,
      nativePrincipal: argonotLot.principalMicronots!,
      entryArgonotRateMicrogons: 2_000_000n,
      participatedFrames: 2,
      cumulativeEarningsMicrogons: 4_000_000n,
    } satisfies IBondLotHistoryRecord;
    const argonotDailyEarnings = [8, 9].map(frameId => ({
      accountId: argonotLot.owner,
      programType: 'Argonot' as const,
      bondLotId: argonotLot.id,
      frameId,
      earningsMicrogons: 2_000_000n,
      earningsDestination: 'Owner' as const,
      payoutBlockNumber: frameId + 100,
      payoutBlockHash: `0x${frameId}`,
    }));
    const bonds = bondFinancials.createFinancialPositions({
      bondLots: [vaultLot, argonotLot],
      historyRecords: [vaultHistoryRecord, argonotHistory],
      dailyEarnings: argonotDailyEarnings,
      liveArgonotRateMicrogons: 3_000_000n,
      frameDates: new Map([[argonotLot.createdFrameId, new Date('2026-01-01T00:00:00Z')]]),
    });
    const vaultPosition = bonds.find(position => position.bondLot?.id === 1);
    const argonotPosition = bonds.find(position => position.bondLot?.id === 2);

    const [unconfirmedBond] = bondFinancials.createFinancialPositions({
      bondLots: [vaultLot],
      historyRecords: [{ ...vaultHistoryRecord, flexibilityHistoryComplete: false }],
      frameDates: new Map(),
    });
    expect(unconfirmedBond.currentValue).toBe(10_000_000n);
    expect(calculatePositionReturn([unconfirmedBond])).toMatchObject({
      availability: 'unavailable',
      paidIncome: 1_000_000n,
    });

    const [archivedBond] = bondFinancials.createFinancialPositions({
      bondLots: [],
      historyRecords: [
        {
          ...vaultHistoryRecord,
          releaseBlockNumber: 10,
          releaseBlockHash: '0x0a',
          releaseBlockTime: new Date('2026-02-01T00:00:00Z'),
          cumulativeEarningsMicrogons: 1_000_000n,
        },
      ],
      frameDates: new Map([[vaultLot.createdFrameId, new Date('2026-01-01T00:00:00Z')]]),
    });
    expect(archivedBond.returnIsComplete).toBe(true);
    expect(calculatePositionReturn([archivedBond])).toMatchObject({ availability: 'available' });

    expect(vaultPosition).toMatchObject({
      nativeAsset: 'ARGN',
      nativePrincipal: 10_000_000n,
      investedCost: 10_000_000n,
      currentValue: 10_000_000n,
      paidIncome: 1_000_000n,
    });
    expect(argonotPosition).toMatchObject({
      nativeAsset: 'ARGNOT',
      nativePrincipal: 10_000_000n,
      investedCost: 20_000_000n,
      currentValue: 30_000_000n,
      paidIncome: 4_000_000n,
    });
    expect(calculatePositionReturn([argonotPosition!])).toMatchObject({
      investedCost: 20_000_000n,
      paidIncome: 4_000_000n,
      returnAmount: 4_000_000n,
      percent: 20,
    });
    const previousNetwork = NetworkConfig.networkName!;
    onTestFinished(() => NetworkConfig.setNetwork(previousNetwork));
    NetworkConfig.setNetwork('mainnet');
    const argonotReturn = calculatePositionReturn([{ ...argonotPosition!, endedAt: new Date('2026-01-03T00:00:00Z') }]);
    expect(Math.log1p(argonotReturn.apy! / 100)).toBeCloseTo(Math.log(1.1 ** 2) * (365 / 2));
    const [releasedArgonot] = bondFinancials.createFinancialPositions({
      historyRecords: [
        {
          ...argonotHistory,
          releaseFrame: 10,
          releaseBlockNumber: 120,
          releaseBlockHash: '0x78',
          releaseBlockTime: new Date('2026-02-01T00:00:00Z'),
          closingArgonotRateMicrogons: 2_000_000n,
          earningsHistoryThroughFrame: 20,
        },
      ],
      dailyEarnings: argonotDailyEarnings,
      frameDates: new Map([[argonotLot.createdFrameId, new Date('2026-01-01T00:00:00Z')]]),
    });
    expect(releasedArgonot.dailyReturnPeriodDays).toBe(2);
    expect(calculatePositionReturn([releasedArgonot]).apy).toBeCloseTo(argonotReturn.apy!);

    const advancedArgonotLot = new BondLot(
      argonotLot.id,
      { ...argonotLot, participatedFrames: 3, cumulativeEarnings: 6_000_000n },
      argonotLot.ownAddress,
    );
    const restoredArgs = {
      bondLots: [advancedArgonotLot],
      historyRecords: [{ ...argonotHistory, participatedFrames: 3, cumulativeEarningsMicrogons: 6_000_000n }],
      dailyEarnings: argonotDailyEarnings,
      liveArgonotRateMicrogons: 3_000_000n,
      frameDates: new Map([[argonotLot.createdFrameId, new Date('2026-01-01T00:00:00Z')]]),
    };
    const [restoredArgonot] = bondFinancials.createFinancialPositions(restoredArgs);
    expect(calculatePositionReturn([restoredArgonot])).toMatchObject({
      availability: 'partial',
      isStale: true,
      apy: argonotReturn.apy,
    });
    expect(calculatePositionReturn([restoredArgonot]).percent).toBeUndefined();
    const [changedPrincipal] = bondFinancials.createFinancialPositions({
      ...restoredArgs,
      historyRecords: [{ ...argonotHistory, nativePrincipal: argonotHistory.nativePrincipal + 1n }],
    });
    expect(calculatePositionReturn([changedPrincipal]).apy).toBeUndefined();

    const [incompleteArgonot] = bondFinancials.createFinancialPositions({
      bondLots: [advancedArgonotLot],
      historyRecords: [argonotHistory],
      dailyEarnings: [{ ...argonotDailyEarnings[0], earningsMicrogons: undefined }],
      liveArgonotRateMicrogons: 3_000_000n,
      frameDates: new Map([[argonotLot.createdFrameId, new Date('2026-01-01T00:00:00Z')]]),
    });
    expect(incompleteArgonot.dailyReturns).toBeNull();

    const book = new FinancialPositionBook();
    book.setScope({ ownedAccounts: [argonotLot.owner] });
    const observedAt = new Date('2026-01-03T00:00:00Z');
    book.publish(book.beginRefresh('bonds'), [argonotPosition!], { observedAt });
    const priorApy = reduceFinancialPositions(book.snapshots).groupSummaries.bonds.returnSummary.apy;
    book.publish(book.beginRefresh('bonds'), [incompleteArgonot], { observedAt });
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.bonds.returnSummary).toMatchObject({
      paidIncome: 4_000_000n,
      percent: 20,
      apy: priorApy,
      isStale: true,
    });

    const vaultBondGroup = reduceFinancialPositions(readySnapshots([vaultPosition!])).groupSummaries.bonds;
    expect(vaultBondGroup?.returnSummary).toMatchObject({
      investedCost: 10_000_000n,
      paidIncome: 1_000_000n,
      returnAmount: 1_000_000n,
      percent: 10,
    });

    const [operatorBond] = bondFinancials.createFinancialPositions({
      bondLots: [vaultLot],
      historyRecords: [vaultHistoryRecord],
      frameDates: new Map([[vaultLot.createdFrameId, new Date('2026-01-01T00:00:00Z')]]),
    });
    const operatorAggregate = reduceFinancialPositions(readySnapshots([operatorBond]));
    expect(operatorAggregate.groupSummaries.bonds.returnSummary.percent).toBe(10);
    expect(operatorAggregate.groupSummaries.bonds.currentValue).toBe(10_000_000n);
    expect(operatorAggregate.grossAssets).toBe(10_000_000n);
    expect(operatorAggregate.netWorth).toBe(10_000_000n);
    expect(operatorAggregate.accountReturn).toMatchObject({
      availability: 'available',
      eligiblePositionCount: 1,
      investmentPositionCount: 1,
      percent: 10,
    });

    const mixedAggregate = reduceFinancialPositions(readySnapshots([operatorBond, argonotPosition!]));
    expect(mixedAggregate.groupSummaries.bonds.returnSummary).toMatchObject({
      investedCost: 30_000_000n,
      paidIncome: 5_000_000n,
      returnAmount: 5_000_000n,
      percent: expect.closeTo((5 / 30) * 100, 12),
    });
    expect(mixedAggregate.accountReturn).toMatchObject({
      availability: 'available',
      eligiblePositionCount: 2,
      investmentPositionCount: 2,
      percent: expect.closeTo((5 / 30) * 100, 12),
    });
    expect(mixedAggregate.grossAssets).toBe(40_000_000n);
    expect(mixedAggregate.netWorth).toBe(40_000_000n);

    const aggregate = reduceFinancialPositions(readySnapshots([...walletPositions, ...bonds]));
    const bondGroup = aggregate.groupSummaries.bonds;

    expect(bondGroup?.currentValue).toBe(40_000_000n);
    expect(bondGroup?.returnSummary.paidIncome).toBe(5_000_000n);
    expect(bondGroup?.returnSummary.returnAmount).toBe(5_000_000n);

    const miningFrames = financialFrames([7, 8, 9, 10, 11]);
    const nativeHistory: IBondLotHistoryRecord = {
      ...argonotHistory,
      earningsDestination: 'Collect',
      cumulativeEarningsMicrogons: 0n,
    };
    const nativeEarnings = argonotDailyEarnings.map(record => ({
      ...record,
      earningsDestination: 'Collect' as const,
      payoutBlockNumber: (record.frameId + 1) * 10,
    }));
    const state = { bondLots: [argonotLot], bondHistory: [nativeHistory], dailyEarnings: nativeEarnings };
    const nativeSource = new ArgonBondsFinancials({ data: state, miningFrames } as unknown as ArgonBonds);
    const collections = [9, 10].map(frameId => ({
      frameId,
      account: argonotLot.owner,
      recipient: argonotLot.owner,
      blockNumber: frameId * 10,
      blockHash: `0x${frameId}`,
      blockTime: miningFrames.getFrameDate(frameId),
      extrinsicIndex: 0,
      collectionIndex: 0,
      amounts: { ...emptyCollectAmounts(), stakeEarnings: 2_000_000n },
    }));
    const vaultHistory = { capital: [], revenue: [] };
    const nativeReturns = nativeSource.getCollectionReturns(collections, vaultHistory);
    const collectedApy = calculateRecognizedPerformance(nativeReturns)?.apy;
    const reducedCollections = collections.map((receipt, index) => ({
      ...receipt,
      amounts: { ...receipt.amounts, stakeEarnings: index === 0 ? 1_000_000n : 2_000_000n },
      withheld: { ...emptyCollectAmounts(), stakeEarnings: index === 0 ? 1_000_000n : 0n },
    }));
    const reducedReturns = nativeSource.getCollectionReturns(reducedCollections, vaultHistory);
    expect(reducedReturns.at(-1)?.investments?.[0].dailyReturns).toEqual([
      { startingCapital: 20_000_000n, endingCapital: 21_000_000n },
      { startingCapital: 20_000_000n, endingCapital: 22_000_000n },
    ]);
    expect(calculateRecognizedPerformance(reducedReturns)?.isStale).toBe(false);
    const nativeLot = new BondLot(argonotLot.id, { ...argonotLot, cumulativeEarnings: 0n }, argonotLot.owner);
    const currentArgs = {
      bondLots: [nativeLot],
      historyRecords: [nativeHistory],
      dailyEarnings: nativeEarnings,
      collections: reducedCollections,
      liveArgonotRateMicrogons: 3_000_000n,
      frameDates: new Map([[nativeLot.createdFrameId, miningFrames.getFrameDate(nativeLot.createdFrameId)]]),
    };
    const [netPosition] = nativeSource.createFinancialPositions(currentArgs);
    expect(netPosition.paidIncome).toBe(3_000_000n);
    expect(calculatePositionReturn([netPosition])).toMatchObject({ percent: 15 });
    const [withLaterAccrual] = nativeSource.createFinancialPositions({
      ...currentArgs,
      historyRecords: [{ ...nativeHistory, participatedFrames: 3, earningsHistoryThroughFrame: 10 }],
      dailyEarnings: [...nativeEarnings, { ...nativeEarnings[0], frameId: 10, payoutBlockNumber: 110 }],
    });
    expect(withLaterAccrual.paidIncome).toBe(5_000_000n);
    const [legacyPaid] = nativeSource.createFinancialPositions({
      ...currentArgs,
      bondLots: [argonotLot],
      historyRecords: [argonotHistory],
      dailyEarnings: argonotDailyEarnings,
      collections: [],
      withheldToDate: { ...emptyCollectAmounts(), stakeEarnings: 1_000_000n },
    });
    expect(legacyPaid.paidIncome).toBe(4_000_000n);
    expect(calculatePositionReturn([legacyPaid]).availability).toBe('available');

    expect(Math.log1p(collectedApy! / 100)).toBeCloseTo(Math.log(1.1) * 365);
    const bondReturn: IFinancialCollectionReturn = {
      ...nativeReturns.at(-1)!,
      categories: ['bondEarnings'],
      investments: nativeReturns
        .at(-1)!
        .investments!.map(investment => ({ ...investment, positionId: operatorBond.id })),
    };
    const collectionBook = new FinancialPositionBook();
    collectionBook.setScope({ ownedAccounts: [argonotLot.owner] });
    const [currentBond] = bondFinancials.createFinancialPositions({
      bondLots: [vaultLot],
      historyRecords: [vaultHistoryRecord],
      dailyEarnings: argonotDailyEarnings.map(record => ({
        ...record,
        programType: 'Vault',
        bondLotId: vaultLot.id,
        earningsMicrogons: 500_000n,
      })),
      frameDates: new Map([[vaultLot.createdFrameId, miningFrames.getFrameDate(7)]]),
    });
    const currentPositions = [currentBond, argonotPosition!];
    collectionBook.commit([
      {
        refresh: collectionBook.beginRefresh('bonds'),
        positions: currentPositions,
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: [],
      },
    ]);
    let currentAggregate = reduceFinancialPositions(collectionBook.snapshots);
    const currentBondApy = (1.05 ** 365 - 1) * 100;
    const currentStakeApy = (1.1 ** 365 - 1) * 100;
    expect(calculatePositionReturn([currentBond], currentAggregate.groupSummaries.bonds).apy).toBeCloseTo(
      currentBondApy,
    );
    expect(
      calculatePositionReturn([argonotPosition!], currentAggregate.groupSummaries.bonds).apy! / currentStakeApy,
    ).toBeCloseTo(1, 10);
    const beforeCollectionApy = (currentBondApy + 2 * currentStakeApy) / 3;
    expect(currentAggregate.groupSummaries.bonds.returnSummary.apy! / beforeCollectionApy).toBeCloseTo(1, 10);
    expect(currentAggregate.accountReturn.apy! / beforeCollectionApy).toBeCloseTo(1, 10);
    // Bonds switch to collected history while Stakes keep their current calculation.
    collectionBook.commit([
      {
        refresh: collectionBook.beginRefresh('bonds'),
        positions: currentPositions,
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: [bondReturn],
      },
    ]);
    currentAggregate = reduceFinancialPositions(collectionBook.snapshots);
    expect(calculatePositionReturn([currentBond], currentAggregate.groupSummaries.bonds).apy).toBe(collectedApy);
    expect(
      calculatePositionReturn([argonotPosition!], currentAggregate.groupSummaries.bonds).apy! / currentStakeApy,
    ).toBeCloseTo(1, 10);
    // The frozen Bond input has twice the current Bond's capital, and the same age as the Stake.
    const mixedApy = (collectedApy! + currentStakeApy) / 2;
    expect(currentAggregate.groupSummaries.bonds.returnSummary.apy! / mixedApy).toBeCloseTo(1, 10);
    expect(currentAggregate.accountReturn.apy! / mixedApy).toBeCloseTo(1, 10);
    const incompleteStake = reduceFinancialPositions([
      {
        group: 'bonds',
        state: 'ready',
        positions: [currentBond, { ...argonotPosition!, dailyReturns: null }],
        observation: { observedAt: collections[1].blockTime },
        returnCheckpoints: [bondReturn],
      },
    ]);
    expect(
      calculatePositionReturn(
        incompleteStake.groupSummaries.bonds.positions.filter(
          position => position.kind === 'bond' && position.nativeAsset === 'ARGNOT',
        ),
        incompleteStake.groupSummaries.bonds,
      ).apy,
    ).toBeUndefined();
    expect(incompleteStake.groupSummaries.bonds.returnSummary).toMatchObject({
      apy: collectedApy,
      availability: 'partial',
    });
    expect(incompleteStake.accountReturn).toMatchObject({ apy: collectedApy, availability: 'partial' });
    const previousRuntime = reduceFinancialPositions(
      readySnapshots([...incompleteStake.groupSummaries.bonds.positions]),
    );
    expect(previousRuntime.accountReturn.apy).toBeUndefined();

    const update = {
      positions: [operatorBond, argonotPosition!],
      observation: { observedAt: collections[1].blockTime },
      returnCheckpoints: [bondReturn, nativeReturns.at(-1)!],
    };
    collectionBook.commit([{ ...update, refresh: collectionBook.beginRefresh('bonds') }]);
    collectionBook.commit([
      {
        ...update,
        refresh: collectionBook.beginRefresh('bonds'),
        returnCheckpoints: [{ ...bondReturn, investments: undefined }, nativeReturns.at(-1)!],
      },
    ]);
    const retained = reduceFinancialPositions(collectionBook.snapshots).groupSummaries.bonds;
    expect(calculatePositionReturn([operatorBond], retained).apy).toBe(collectedApy);

    // A first receipt with missing attribution must not fall back to the live return.
    const incompleteFirst = reduceFinancialPositions([
      {
        group: 'bonds',
        state: 'ready',
        positions: currentPositions,
        observation: update.observation,
        returnCheckpoints: [{ ...bondReturn, investments: undefined }],
      },
    ]);
    expect(calculatePositionReturn([currentBond], incompleteFirst.groupSummaries.bonds).apy).toBeUndefined();
    expect(
      calculatePositionReturn([argonotPosition!], incompleteFirst.groupSummaries.bonds).apy! / currentStakeApy,
    ).toBeCloseTo(1, 10);
    expect(incompleteFirst.groupSummaries.bonds.returnSummary).toMatchObject({
      apy: calculatePositionReturn([argonotPosition!], incompleteFirst.groupSummaries.bonds).apy,
      availability: 'partial',
    });

    // A partial cash payment cannot stand in for the complete funded daily history.
    const partial = collections.map((receipt, index) =>
      index === 1 ? { ...receipt, amounts: { ...receipt.amounts, stakeEarnings: 1_000_000n } } : receipt,
    );
    expect(nativeSource.getCollectionReturns(partial, vaultHistory).at(-1)?.investments).toBeUndefined();
    const batched = collections.map((receipt, collectionIndex) => ({
      ...receipt,
      blockNumber: 100,
      frameId: 10,
      blockHash: '0xbatch',
      blockTime: miningFrames.getFrameDate(10),
      extrinsicIndex: 0,
      collectionIndex,
    }));
    const batchedReturns = nativeSource.getCollectionReturns(batched, vaultHistory);
    expect(batchedReturns[0].investments).toBeUndefined();
    expect(batchedReturns[1].investments).toBeDefined();
    state.dailyEarnings.push({
      ...nativeEarnings[0],
      frameId: 10,
      payoutBlockNumber: 110,
      earningsMicrogons: 9_000_000n,
    });
    nativeHistory.releaseBlockNumber = 111;
    nativeHistory.releaseBlockTime = miningFrames.getFrameDate(11);
    nativeHistory.releaseFrame = 11;
    expect(calculateRecognizedPerformance(nativeSource.getCollectionReturns(collections, vaultHistory))?.apy).toBe(
      collectedApy,
    );
  });

  it('completes ARGNOT Collect returns through the last finalized frame without a Vault bond', async () => {
    const lot = createBondLot({
      id: 3,
      bonds: 10,
      cumulativeEarnings: 0n,
      program: { Argonot: null },
      releaseFrameId: 12,
    });
    lot.earningsDestination = 'Collect';
    const miningFrames = financialFrames([7, 8, 9, 10, 11]);
    Object.assign(miningFrames, { blockWatch: { finalizedBlockHeader: { frameId: 11 } } });
    const bonds = new ArgonBonds(
      Promise.resolve({} as Db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      {} as Currency,
      miningFrames,
      { defaultArgonAddress: lot.owner } as WalletKeys,
    );
    bonds.data.bondLots = [lot];
    bonds.data.currentFrameId = 11;
    bonds.data.bondHistory = [
      {
        id: 3,
        accountId: lot.owner,
        programType: 'Argonot',
        bondLotId: lot.id,
        nativeAsset: 'ARGNOT',
        nativePrincipal: lot.principalMicronots!,
        createdFrame: lot.createdFrameId,
        firstObservedBlockNumber: 1,
        firstObservedBlockHash: '0x01',
        flexibilityHistory: [],
        flexibilityHistoryComplete: true,
        lastObservedBlockNumber: 100,
        earningsDestination: 'Collect',
        earningsBackfills: [],
        earningsHistoryThroughFrame: 10,
        earningsComplete: true,
        releaseFrame: 12,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      },
    ];
    bonds.data.dailyEarnings = [8, 9, 10].map(frameId => ({
      accountId: lot.owner,
      programType: 'Argonot',
      bondLotId: lot.id,
      frameId,
      earningsMicrogons: 2_000_000n,
      earningsDestination: 'Collect',
      payoutBlockNumber: frameId * 10,
      payoutBlockHash: `0x${frameId}`,
    }));
    const account = createArgonAccount({ address: lot.owner, micronotTreasuryHold: lot.principalMicronots! });

    const [position] = await new ArgonBondsFinancials(bonds).loadPositions({
      account,
      liveArgonotRateMicrogons: 1_000_000n,
    });
    expect(position.returnIsComplete).toBe(true);
    expect(position.dailyReturnPeriodDays).toBe(3);
  });

  it('keeps flexible principal and income with the bond while preserving vault custody', () => {
    const startedAt = new Date('2026-01-01T00:00:00Z');
    const flexibleLot = createBondLot({ id: 3, bonds: 10, cumulativeEarnings: 2_000_000n, isFlexible: true });
    const history = {
      accountId: flexibleLot.owner,
      programType: 'Vault',
      bondLotId: 3,
      vaultId: 1,
      createdFrame: flexibleLot.createdFrameId,
      nativePrincipal: 10_000_000n,
      flexibilityHistory: [
        {
          isFlexible: true,
          source: 'flexibility-change',
          blockTime: startedAt,
          cumulativeEarningsMicrogons: 2_000_000n,
        },
      ],
      flexibilityHistoryComplete: true,
      earningsBackfills: [],
      earningsHistoryThroughFrame: 9,
      participatedFrames: 2,
      cumulativeEarningsMicrogons: 2_000_000n,
    } as unknown as IBondLotHistoryRecord;
    const flexibleEarnings = {
      accountId: flexibleLot.owner,
      programType: 'Vault' as const,
      bondLotId: 3,
      frameId: 9,
      bonds: 10,
      isFlexible: true,
      displacedMicrogons: 0n,
      earningsMicrogons: 500_000n,
      earningsDestination: 'Vault' as const,
      payoutBlockNumber: 100,
      payoutBlockHash: '0x100',
    };
    const dailyEarnings = [
      {
        accountId: flexibleLot.owner,
        programType: 'Vault' as const,
        bondLotId: 3,
        frameId: 8,
        bonds: 10,
        isFlexible: false,
        displacedMicrogons: 0n,
        earningsMicrogons: 2_000_000n,
        earningsDestination: 'Owner' as const,
        payoutBlockNumber: 90,
        payoutBlockHash: '0x90',
      },
      flexibleEarnings,
    ];
    const bondPositions = bondFinancials.createFinancialPositions({
      bondLots: [flexibleLot],
      historyRecords: [history],
      dailyEarnings,
      completedFrame: 9,
      frameDates: new Map([[flexibleLot.createdFrameId, startedAt]]),
    });
    expect(bondPositions).toEqual([
      expect.objectContaining({
        lifecycle: 'active',
        currentValue: 10_000_000n,
        investedCost: 10_000_000n,
        paidIncome: 2_500_000n,
        startedAt,
      }),
    ]);
    const previousNetwork = NetworkConfig.networkName!;
    onTestFinished(() => {
      NetworkConfig.setNetwork(previousNetwork);
      vi.useRealTimers();
    });
    NetworkConfig.setNetwork('mainnet');
    vi.useFakeTimers();
    vi.setSystemTime('2026-01-03T00:00:00Z');
    const bondReturn = calculatePositionReturn(bondPositions);
    expect(bondReturn.percent).toBe(25);
    expect(Math.log1p(bondReturn.apy! / 100)).toBeCloseTo(Math.log(1.2 * 1.05) * (365 / 2));

    const advancedLot = new BondLot(
      flexibleLot.id,
      {
        ...flexibleLot,
        participatedFrames: 3,
        cumulativeEarnings: 3_000_000n,
        lastFrameEarningsFrameId: 10,
        lastFrameEarnings: 500_000n,
      },
      flexibleLot.ownAddress,
    );
    const [advancedPosition] = bondFinancials.createFinancialPositions({
      bondLots: [advancedLot],
      historyRecords: [history],
      dailyEarnings,
      completedFrame: 9,
      frameDates: new Map([[advancedLot.createdFrameId, startedAt]]),
    });
    vi.setSystemTime('2026-01-04T00:00:00Z');
    const advancedReturn = calculatePositionReturn([advancedPosition]);
    expect(advancedReturn.percent).toBe(25);
    expect(advancedReturn.isStale).toBeUndefined();
    expect(advancedReturn.apy).toBeCloseTo(bondReturn.apy!);

    const vault = {
      vaults: { operatorNamesByVaultId: {} },
      pendingRevenueFrames: [{ frameId: 9, uncollectedEarnings: 3_000_000n }],
    };
    const { id: _id, ownAddress: _ownAddress, earningsDestination: _destination, ...lotState } = flexibleLot;
    const newLot = new BondLot(
      4,
      {
        ...lotState,
        createdFrameId: 9,
        participatedFrames: 0,
        cumulativeEarnings: 0n,
        lastFrameEarningsFrameId: null,
        lastFrameEarnings: null,
      },
      flexibleLot.ownAddress,
    );
    const source = new VaultFinancials(vault as any, {
      lastFinalizedCompletedFrameId: 9,
      data: { bondLots: [flexibleLot, newLot], bondHistory: [history], dailyEarnings, isLoaded: true },
    });
    const capitalHistory = [
      {
        id: 1,
        walletAddress: flexibleLot.owner,
        vaultId: 1,
        eventType: 'created' as const,
        securitization: 5_000_000n,
        blockNumber: 1,
        blockHash: '0x1',
        blockTime: startedAt,
        createdAt: startedAt,
      },
    ];
    const liveVault = { vaultId: 1, securitization: 5_000_000n, isClosed: false } as Vault;
    const pendingAccount = createArgonAccount({ address: flexibleLot.owner, microgonVaultHold: 5_000_000n });
    pendingAccount.microgonHolds.push({
      id: { type: 'Vaults', value: { type: 'PendingCollect' } },
      amount: 3_000_000n,
    });
    const [pending] = source.createFinancialPositions({
      liveVault,
      account: pendingAccount,
      capitalHistory,
      revenueCoverage: { fromBlock: 0, throughBlock: 100 },
    });
    expect(pending).toMatchObject({
      currentValue: 8_000_000n,
      uncollectedRevenue: 3_000_000n,
      investedCost: 5_000_000n,
      paidIncome: 0n,
      returnIsComplete: true,
      performanceEndingCapital: 7_500_000n,
      capitalFlows: [{ amount: 5_000_000n, occurredAt: startedAt }],
    });
    expect(calculatePositionReturn([...bondPositions, pending]).returnAmount).toBe(5_000_000n);
    const protocolAccount = createArgonAccount({ address: flexibleLot.owner, microgonVaultHold: 5_000_000n });
    const available = { ...emptyCollectAmounts(), vaultEarnings: 3_000_000n };
    protocolAccount.earnings = {
      account: protocolAccount.address,
      available,
      collectionEstimateBasis: {
        settledGross: available,
        withheldToDate: emptyCollectAmounts(),
        pendingBidCostRecovery: emptyCollectAmounts(),
        partialReasons: ['vault-collection'],
      },
      collected: emptyCollectAmounts(),
      earningsStartFrame: 1,
      hasMoreIndexedEarnings: false,
      hasPoolPositions: false,
      canSettlePoolEarnings: false,
    };
    const [protocolCustody] = source.createFinancialPositions({
      liveVault,
      account: protocolAccount,
      capitalHistory,
      revenueCoverage: { fromBlock: 0, throughBlock: 100 },
    });
    expect(protocolCustody).toMatchObject({
      currentValue: 5_000_000n,
      uncollectedRevenue: 3_000_000n,
      performanceEndingCapital: 7_500_000n,
    });
    expect(calculatePositionReturn([...bondPositions, protocolCustody]).returnAmount).toBe(5_000_000n);

    // The same total hold from a different frame cannot prove this bond income is still pending.
    vault.pendingRevenueFrames[0].frameId = 10;
    const [unknown] = source.createFinancialPositions({ liveVault, account: pendingAccount, capitalHistory });
    expect(unknown).toMatchObject({ currentValue: 8_000_000n, paidIncome: undefined, returnIsComplete: false });
    expect(calculatePositionReturn([...bondPositions, unknown]).paidIncome).toBeUndefined();
    vault.pendingRevenueFrames[0].frameId = 9;
    const [collected] = source.createFinancialPositions({
      liveVault,
      account: createArgonAccount({ address: flexibleLot.owner, microgonVaultHold: 5_000_000n }),
      capitalHistory,
      revenueCoverage: { fromBlock: 0, throughBlock: 101 },
      revenueHistory: [
        {
          id: 1,
          amount: 3_000_000n,
          source: 'vaultCollect',
          blockNumber: 101,
          blockHash: '0x101',
          blockTime: startedAt,
          createdAt: startedAt,
          updatedAt: startedAt,
        },
      ],
    });
    expect(collected).toMatchObject({
      currentValue: 5_000_000n,
      investedCost: 5_000_000n,
      paidIncome: 2_500_000n,
      performanceEndingCapital: 7_500_000n,
    });
    const aggregate = reduceFinancialPositions(readySnapshots([...bondPositions, collected]));
    expect(aggregate.netWorth).toBe(15_000_000n);
    expect(aggregate.groupSummaries.bonds.returnSummary).toMatchObject({
      investedCost: 10_000_000n,
      paidIncome: 2_500_000n,
      returnAmount: 2_500_000n,
    });
    expect(aggregate.groupSummaries.vaulting.returnSummary).toMatchObject({
      investedCost: 5_000_000n,
      paidIncome: 2_500_000n,
      returnAmount: 2_500_000n,
    });
    expect(calculatePositionReturn([...bondPositions, collected])).toMatchObject({
      investedCost: 15_000_000n,
      paidIncome: 5_000_000n,
      returnAmount: 5_000_000n,
    });

    // The chart must attribute by earning frame, independent of collection time.
    const frame: IVaultFrameStats = {
      frameId: 9,
      securitization: 100_000_000n,
      securitizationActivated: 100_000_000n,
      bitcoinFeeRevenue: 1_000_000n,
      bitcoinFeeCouponValueUsed: 1_000_000n,
      bitcoinLocksCreated: 0,
      treasuryPool: {
        vaultEarnings: 3_000_000n,
        totalEarnings: 9_000_000n,
        externalCapital: 500_000_000n,
        vaultCapital: 10_000_000n,
      },
    };
    const stats = {
      openedTick: 7 * 1_440,
      baseline: { feeRevenue: 0n, bitcoinLocks: 0 },
      changesByFrame: [frame, { ...frame, frameId: 10 }],
    };
    const chartBonds = {
      bondLots: [] as BondLot[], // Released lots still own their historical income.
      bondHistory: [{ ...history, releaseFrame: 11 }],
      dailyEarnings: [flexibleEarnings, { ...flexibleEarnings, frameId: 10, earningsDestination: 'Owner' as const }],
      isLoaded: true,
      currentFrameId: 11,
    };
    const analysis = new ProfitAnalysis(
      { vaultId: 1, vaults: {}, data: { stats } } as any,
      { currentFrameId: 11, getTickStart: (id: number) => id * 1_440 } as any,
      { data: chartBonds } as any,
    );
    analysis.update();
    // The flexible bond keeps its 0.5 share; the remaining margin stays with the vault.
    expect(analysis.records.find(record => record.id === 9)).toMatchObject({
      frameProfitPercent: 2.5,
      earningsMicrogons: 2_500_000n,
    });
    expect(analysis.items.find(item => item.id === 9)?.earningsToDateMicrogons).toBe(2_500_000n);
    expect(analysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBe(5_500_000n);
    // 160 owner-paid income is already outside vault revenue.
    expect(analysis.records.find(record => record.id === 10)).toMatchObject({
      frameProfitPercent: 3,
      earningsMicrogons: 3_000_000n,
    });

    chartBonds.bondLots.push(newLot);
    analysis.update();
    expect(analysis.records.find(record => record.id === 9)?.earningsMicrogons).toBe(2_500_000n);
    chartBonds.bondLots.pop();
    analysis.update();

    expect(analysis.items.find(item => item.id === 6)).toMatchObject({ earningsToDateMicrogons: null, isFiller: true });
    expect(analysis.items.find(item => item.id === 8)).toMatchObject({
      earningsToDateMicrogons: 0n,
      isFiller: false,
    });
    expect(analysis.items.at(-1)).toMatchObject({ id: 11, earningsToDateMicrogons: 5_500_000n });

    chartBonds.dailyEarnings[0] = { ...flexibleEarnings, earningsMicrogons: undefined } as any;
    analysis.update();
    expect(analysis.items.find(item => item.id === 9)).toMatchObject({
      earningsToDateMicrogons: null,
      isFiller: false,
    });
    expect(analysis.records.find(record => record.id === 9)?.earningsMicrogons).toBeUndefined();
    expect(analysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBeNull();
    expect(analysis.records.find(record => record.id === 10)).toMatchObject({
      frameProfitPercent: 3,
      earningsMicrogons: 3_000_000n,
    });
    chartBonds.dailyEarnings[0] = flexibleEarnings;
    analysis.update();
    expect(analysis.records.find(record => record.id === 9)).toMatchObject({
      frameProfitPercent: 2.5,
      earningsMicrogons: 2_500_000n,
    });

    expect(analysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBe(5_500_000n);
    analysis.update();
    expect(analysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBe(5_500_000n);

    stats.changesByFrame = [{ ...frame, treasuryPool: { ...frame.treasuryPool, vaultEarnings: 500_000n } }];
    analysis.update();
    expect(analysis.items.find(item => item.id === 9)?.earningsToDateMicrogons).toBe(0n);

    const publishedStats: Pick<IAllVaultStats, 'synchedToFrame' | 'revenueBackfill' | 'vaultsById'> = {
      synchedToFrame: 10,
      revenueBackfill: { throughFrame: 9, nextFrame: 10 },
      vaultsById: { 1: stats },
    };
    // A scanned frame without a revenue entry is zero; an unscanned interval is unknown.
    stats.changesByFrame = [{ ...frame, frameId: 10 }];
    const backfillAnalysis = new ProfitAnalysis(
      { vaultId: 1, vaults: { stats: publishedStats }, data: { stats } } as any,
      { getTickStart: (id: number) => id * 1_440 } as any,
      { data: chartBonds } as any,
      11,
    );
    backfillAnalysis.update();
    expect(backfillAnalysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBeNull();
    expect(backfillAnalysis.records.find(record => record.id === 10)?.earningsMicrogons).toBe(3_000_000n);
    publishedStats.revenueBackfill!.nextFrame = 9;
    backfillAnalysis.update();
    expect(backfillAnalysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBeNull();
    delete publishedStats.revenueBackfill;
    stats.changesByFrame.push(frame);
    backfillAnalysis.update();
    expect(backfillAnalysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBe(5_500_000n);

    const unavailableAnalysis = new ProfitAnalysis(
      { vaultId: 1, vaults: {}, createdVault: { openedTick: 7 * 1_440 }, data: { stats: null } } as any,
      { getTickStart: (id: number) => id * 1_440 } as any,
      { data: chartBonds } as any,
      11,
    );
    unavailableAnalysis.update();
    expect(unavailableAnalysis.records.find(record => record.id === 10)?.earningsMicrogons).toBeUndefined();
    expect(unavailableAnalysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBeNull();

    // A zero-capital, zero-income frame must not invalidate later accumulated income.
    stats.changesByFrame[0] = {
      ...frame,
      frameId: 10,
      securitization: 0n,
      treasuryPool: { ...frame.treasuryPool, vaultEarnings: 0n },
    };
    backfillAnalysis.update();
    expect(backfillAnalysis.items.find(item => item.id === 10)?.earningsToDateMicrogons).toBe(2_500_000n);
    expect(backfillAnalysis.records.find(record => record.id === 10)?.earningsMicrogons).toBe(0n);

    // Earnings before the visible year remain in its opening balance.
    stats.changesByFrame = [
      { ...frame, treasuryPool: { ...frame.treasuryPool, vaultEarnings: 100_000_000n } },
      { ...frame, frameId: 10 },
    ];
    const laterAnalysis = new ProfitAnalysis(
      { vaultId: 1, vaults: {}, data: { stats } } as any,
      { getTickStart: (id: number) => id * 1_440 } as any,
      { data: chartBonds } as any,
      375,
    );
    laterAnalysis.update();
    expect(laterAnalysis.items[0]).toMatchObject({ id: 10, earningsToDateMicrogons: 102_500_000n });
  });

  it('partitions transferable and unattributed Argon balances without double counting named holds', async () => {
    const registry = getOfflineRegistry();
    const account = createArgonAccount({
      availableMicrogons: 30n,
      reservedMicrogons: 20n,
      availableMicronots: 300n,
      reservedMicronots: 200n,
      microgonHolds: [
        toPlain(
          registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
            'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
            {
              id: { BlockRewards: 'MaturationPeriod' },
              amount: 10n,
            },
          ),
        ) as IArgonAccountBalance['microgonHolds'][number],
        toPlain(
          registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
            'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
            {
              id: { MiningSlot: 'RegisterAsMiner' },
              amount: 5n,
            },
          ),
        ) as IArgonAccountBalance['microgonHolds'][number],
      ],
      micronotHolds: [
        toPlain(
          registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
            'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
            {
              id: { CrosschainTransfer: 'TransferOutMintingAuthorityTip' },
              amount: 100n,
            },
          ),
        ) as IArgonAccountBalance['micronotHolds'][number],
      ],
    });
    const result = await createWalletsForFinancialTest(account.address).loadPositions({
      accounts: [account],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 1_000_000n,
    });

    const balances = result.filter(position => position.kind === 'wallet-balance');
    expect(balances.map(position => [position.asset, position.balanceType, position.nativeAmount])).toEqual([
      ['ARGN', 'transferable', 30n],
      ['ARGN', 'unattributed-hold', 20n],
      ['ARGNOT', 'transferable', 300n],
      ['ARGNOT', 'unattributed-hold', 200n],
    ]);
  });

  it('does not remove a claimed vault commitment from the free ARGNOT balance twice', async () => {
    const registry = getOfflineRegistry();
    const account = createArgonAccount({
      availableMicronots: 7n,
      reservedMicronots: 10n,
      micronotHolds: [
        toPlain(
          registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
            'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
            {
              id: { Vaults: 'EnterVault' },
              amount: 10n,
            },
          ),
        ) as IArgonAccountBalance['micronotHolds'][number],
      ],
    });
    const result = await createWalletsForFinancialTest(account.address, [
      createWalletTransfer({ id: 1, amount: 17n, walletAddress: account.address }),
    ]).loadPositions({
      accounts: [account],
      claimedHolds: { treasury: false, miningSlot: false, vaults: true },
      claimedMicronotsByAccount: new Map([[account.address, 10n]]),
      liveArgonotRateMicrogons: 1_000_000n,
    });

    expect(result).toContainEqual(
      expect.objectContaining({
        kind: 'wallet-holding',
        nativeAmount: 7n,
        investedCost: 7n,
        currentValue: 7n,
      }),
    );
  });

  it('does not mark an empty ARGNOT balance unavailable while history catches up', async () => {
    const account = createArgonAccount({ availableMicrogons: 10n });
    const positions = await createWalletsForFinancialTest(account.address).loadPositions({
      accounts: [account],
      claimedHolds: { treasury: false, miningSlot: false, vaults: false },
      liveArgonotRateMicrogons: 1_000_000n,
      hasConfirmedHistoryCoverage: false,
    });

    expect(positions).not.toContainEqual(expect.objectContaining({ lifecycle: 'unavailable' }));
  });

  it('fails the wallet group when holds exceed the reserved chain balance', async () => {
    const account = createArgonAccount({
      reservedMicrogons: 9n,
      microgonTreasuryHold: 10n,
    });

    await expect(
      createWalletsForFinancialTest(account.address).loadPositions({
        accounts: [account],
        claimedHolds: { treasury: false, miningSlot: false, vaults: false },
        liveArgonotRateMicrogons: 1_000_000n,
      }),
    ).rejects.toThrow('ARGN holds exceed reserved balance');
  });

  it('uses live vault holds while subscription data catches up', async () => {
    const registry = getOfflineRegistry();
    const account = createArgonAccount({
      reservedMicrogons: 8n,
      reservedMicronots: 400n,
      microgonHolds: [
        toPlain(
          registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
            'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
            {
              id: { Vaults: 'EnterVault' },
              amount: 8n,
            },
          ),
        ) as IArgonAccountBalance['microgonHolds'][number],
      ],
      micronotHolds: [
        toPlain(
          registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
            'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
            {
              id: { Vaults: 'EnterVault' },
              amount: 400n,
            },
          ),
        ) as IArgonAccountBalance['micronotHolds'][number],
      ],
    });
    const loadVault = vi.fn(async () => undefined);
    const source = new VaultFinancials(
      {
        load: loadVault,
        createdVault: { vaultId: 10, securitization: 8n, isClosed: false } as Vault,
        vaults: { operatorNamesByVaultId: {} },
        data: {
          pendingCollectRevenue: 100n,
          argonotCommitment: { heldMicronots: 500n, committedMicronots: 500n },
        },
        loadPublishedFinancialHistory: vi.fn(async () => ({ capital: [], revenue: [] })),
      } as any,
      { lastFinalizedCompletedFrameId: -1, data: { bondLots: [], bondHistory: [], dailyEarnings: [], isLoaded: true } },
    );
    const positions = await source.loadPositions({
      account,
      liveArgonotRateMicrogons: 1_000_000n,
    });

    expect(loadVault).not.toHaveBeenCalled();

    expect(positions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'vault-balance',
          asset: 'ARGNOT',
          amount: 400n,
        }),
        expect.objectContaining({
          kind: 'vault',
          id: 'vault:10',
          uncollectedRevenue: 0n,
        }),
      ]),
    );
  });
});

describe('financial group snapshots', () => {
  it.each([undefined, []])('publishes complete returns without annualized history (%j)', returnCheckpoints => {
    const book = new FinancialPositionBook();
    book.setScope({ ownedAccounts: ['5wallet'] });
    const observation = { observedAt: new Date('2026-01-11T00:00:00Z') };
    const position = {
      id: 'vault-1',
      kind: 'vault',
      group: 'vaulting',
      label: 'Vault 1',
      lifecycle: 'active',
      currentValue: 110n,
      investedCost: 100n,
      paidIncome: 0n,
      settledPrincipalValue: 0n,
      startedAt: new Date('2026-01-01T00:00:00Z'),
      termDays: null,
      dailyReturns: null,
      vaultId: 1,
      securitization: 110n,
      uncollectedRevenue: 0n,
      capitalHistory: [],
      revenueHistory: [],
    } satisfies IFinancialPosition;
    book.publish(book.beginRefresh('vaulting'), [position], observation);
    book.commit([
      {
        refresh: book.beginRefresh('vaulting'),
        positions: [{ ...position, currentValue: 120n }],
        observation,
        returnCheckpoints,
      },
    ]);

    expect(reduceFinancialPositions(book.snapshots).groupSummaries.vaulting.returnSummary).toMatchObject({
      availability: 'available',
      percent: 20,
      apy: undefined,
    });
    expect(book.snapshots.find(snapshot => snapshot.group === 'vaulting')?.retainedReturns).toBeUndefined();
  });

  it('retains incomplete bond returns independently while other lots and values advance', () => {
    const book = new FinancialPositionBook();
    const observation = { observedAt: new Date('2026-07-14T12:00:00Z') };
    const argon = {
      id: 'bond-1',
      kind: 'bond',
      group: 'bonds',
      label: 'Vault bond',
      lifecycle: 'active',
      nativeAsset: 'ARGN',
      nativePrincipal: 100_000_000n,
      investedCost: 100_000_000n,
      currentValue: 100_000_000n,
      paidIncome: 10_000_000n,
      settledPrincipalValue: 0n,
      returnIsComplete: true,
      startedAt: new Date('2026-07-01T12:00:00Z'),
      bondLot: createBondLot({ id: 1, bonds: 100, cumulativeEarnings: 10_000_000n }),
    } satisfies IBondFinancialPosition;
    const argonot = {
      ...argon,
      id: 'bond-2',
      nativeAsset: 'ARGNOT',
      paidIncome: 20_000_000n,
      bondLot: createBondLot({ id: 2, bonds: 100, cumulativeEarnings: 20_000_000n, program: { Argonot: null } }),
    } satisfies IBondFinancialPosition;
    book.setScope({ ownedAccounts: ['5wallet'] });
    book.publish(book.beginRefresh('bonds'), [argon, argonot], observation);
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.bonds.returnSummary.percent).toBe(15);

    const incompleteArgon = { ...argon, returnIsComplete: false };
    const updatedArgonot = { ...argonot, currentValue: 150_000_000n, paidIncome: 30_000_000n };
    const newLot = {
      ...argonot,
      id: 'bond-3',
      returnIsComplete: false,
      paidIncome: 0n,
      bondLot: createBondLot({ id: 3, bonds: 100, cumulativeEarnings: 0n, program: { Argonot: null } }),
    };
    book.publish(book.beginRefresh('bonds'), [incompleteArgon, updatedArgonot, newLot], observation);

    const aggregate = reduceFinancialPositions(book.snapshots);
    expect(aggregate.groupSummaries.bonds.currentValue).toBe(350_000_000n);
    expect(aggregate.groupSummaries.bonds.returnSummary).toMatchObject({
      availability: 'partial',
      isStale: true,
      percent: 20,
      eligiblePositionCount: 2,
      investmentPositionCount: 3,
    });
    expect(aggregate.accountReturn.percent).toBe(20);

    book.publish(
      book.beginRefresh('bonds'),
      [incompleteArgon, { ...updatedArgonot, paidIncome: 40_000_000n }],
      observation,
    );
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.bonds.returnSummary.percent).toBe(25);

    book.publish(book.beginRefresh('bonds'), [updatedArgonot], observation);
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.bonds.returnSummary).toMatchObject({
      availability: 'available',
      percent: 30,
      eligiblePositionCount: 1,
    });
    book.publish(book.beginRefresh('bonds'), [incompleteArgon], observation);
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.bonds.returnSummary.availability).toBe(
      'unavailable',
    );
  });

  it('calculates active returns at the financial observation rather than the render time', () => {
    const book = new FinancialPositionBook();
    const observation = { observedAt: new Date('2026-01-11T00:00:00Z') };
    const position = {
      id: 'vault-1',
      kind: 'vault',
      group: 'vaulting',
      label: 'Vault 1',
      lifecycle: 'active',
      currentValue: 220n,
      investedCost: 200n,
      paidIncome: 0n,
      settledPrincipalValue: 0n,
      startedAt: new Date('2026-01-01T00:00:00Z'),
      capitalFlows: [
        { amount: 100n, occurredAt: new Date('2026-01-01T00:00:00Z') },
        { amount: 100n, occurredAt: new Date('2026-01-06T00:00:00Z') },
      ],
      vaultId: 1,
      securitization: 220n,
      uncollectedRevenue: 0n,
      capitalHistory: [],
      revenueHistory: [],
    } satisfies IFinancialPosition;
    book.setScope({ ownedAccounts: ['5wallet'] });
    book.publish(book.beginRefresh('vaulting'), [position], observation);

    vi.setSystemTime('2026-01-21T00:00:00Z');
    const first = reduceFinancialPositions(book.snapshots);
    vi.setSystemTime('2026-02-21T00:00:00Z');
    const second = reduceFinancialPositions(book.snapshots);

    expect(first.groupSummaries.vaulting.returnSummary.percent).toBeCloseTo((20 / 150) * 100, 12);
    expect(second.groupSummaries.vaulting.returnSummary).toEqual(first.groupSummaries.vaulting.returnSummary);
    expect(second.accountReturn).toEqual(first.accountReturn);
    vi.useRealTimers();

    book.publish(book.beginRefresh('vaulting'), [{ ...position, currentValue: 300n, investedCost: undefined }], {
      observedAt: new Date('2026-01-21T00:00:00Z'),
    });
    const retained = reduceFinancialPositions(book.snapshots);
    expect(retained.groupSummaries.vaulting.returnSummary).toMatchObject({
      percent: expect.closeTo((20 / 150) * 100, 12),
      apr: first.groupSummaries.vaulting.returnSummary.apr,
      apy: first.groupSummaries.vaulting.returnSummary.apy,
      isStale: true,
    });
    expect(retained.accountReturn).toMatchObject({
      percent: expect.closeTo((20 / 150) * 100, 12),
      apr: first.accountReturn.apr,
      apy: first.accountReturn.apy,
    });

    book.setScope({ ownedAccounts: ['5other-wallet'] });
    book.publish(
      book.beginRefresh('vaulting'),
      [{ ...position, currentValue: 300n, investedCost: undefined }],
      observation,
    );
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.vaulting.returnSummary).toMatchObject({
      availability: 'unavailable',
    });
    expect(reduceFinancialPositions(book.snapshots).groupSummaries.vaulting.returnSummary.percent).toBeUndefined();
  });

  it('rejects duplicate position ids across financial groups', () => {
    const book = new FinancialPositionBook();
    const observation = { observedAt: new Date('2026-07-14T12:00:00Z') };
    book.setScope({ ownedAccounts: ['5wallet'] });
    book.publish(
      book.beginRefresh('liquid'),
      [
        {
          id: 'shared-position',
          kind: 'wallet-balance',
          group: 'liquid',
          label: 'Available ARGN',
          lifecycle: 'available',

          currentValue: 75n,
          wallet,
          balanceType: 'transferable',
          asset: 'ARGN',
        },
      ],
      observation,
    );

    expect(() => {
      book.publish(
        book.beginRefresh('bitcoin'),
        [
          {
            id: 'shared-position',
            kind: 'bitcoin-liability',
            group: 'bitcoin',
            label: 'Bitcoin redemption',
            lifecycle: 'active',

            currentValue: -50n,
            lock: { uuid: 'lock-1' } as IBitcoinLockRecord,
          },
        ],
        observation,
      );
    }).toThrow('Financial position id shared-position is already used by liquid');
  });

  it('retains a coherent receivable handoff until every group covers the required observation', () => {
    const block10 = {
      observedAt: new Date('2026-07-14T12:00:00Z'),
      blockNumber: 10,
      blockHash: '0x10',
    };
    const block11 = {
      observedAt: new Date('2026-07-14T12:01:00Z'),
      blockNumber: 11,
      blockHash: '0x11',
    };
    const walletPosition = {
      id: 'wallet-settlement',
      kind: 'wallet-balance',
      group: 'liquid',
      label: 'Available ARGN',
      lifecycle: 'available',

      currentValue: 100n,
      wallet,
      balanceType: 'transferable',
      asset: 'ARGN',
    } satisfies IFinancialPosition;
    const receivables: IFinancialPosition[] = [
      {
        id: 'bitcoin-pending-mint',
        kind: 'bitcoin-asset',
        group: 'bitcoin',
        label: 'Pending Bitcoin mint',
        lifecycle: 'active',

        currentValue: 20n,
        lock: { uuid: 'lock-1' } as IBitcoinLockRecord,
      },
      {
        id: 'mining-seat',
        kind: 'mining-cohort',
        group: 'mining',
        label: 'Remaining mining seat',
        lifecycle: 'active',

        currentValue: 20n,
        paidIncome: 0n,
        settledPrincipalValue: 0n,
        cohort: {} as IMiningCohortFinancialRecord,
        recoveredValue: 0n,
        remainingSeatValue: 20n,
      },
    ];

    for (const receivable of receivables) {
      const book = new FinancialPositionBook();
      book.setScope({ ownedAccounts: ['5wallet'] });
      book.publish(book.beginRefresh('liquid'), [walletPosition], block10);
      book.publish(book.beginRefresh(receivable.group), [receivable], block10, block10);
      expect(reduceFinancialPositions(book.snapshots).netWorth).toBe(120n);

      const didCommit = book.commit([
        {
          refresh: book.beginRefresh('liquid'),
          positions: [{ ...walletPosition, currentValue: 120n }],
          observation: block11,
        },
        {
          refresh: book.beginRefresh(receivable.group),
          positions: [receivable],
          observation: block10,
          requiredObservation: block11,
        },
      ]);

      expect(didCommit).toBe(false);
      const aggregate = reduceFinancialPositions(book.snapshots);
      const group = aggregate.groupSummaries[receivable.group];
      expect(aggregate.netWorth).toBe(120n);
      expect(aggregate.readiness).toBe('partial');
      expect(aggregate.groupSummaries.liquid).toMatchObject({ state: 'stale', currentValue: 100n });
      expect(group).toMatchObject({ state: 'stale', currentValue: 20n });

      const revisionBeforeCompletion = book.revision;
      const didComplete = book.commit([
        {
          refresh: book.beginRefresh('liquid'),
          positions: [{ ...walletPosition, currentValue: 120n }],
          observation: block11,
        },
        {
          refresh: book.beginRefresh(receivable.group),
          positions: [],
          observation: block11,
          requiredObservation: block11,
        },
      ]);
      expect(didComplete).toBe(true);
      expect(book.revision).toBe(revisionBeforeCompletion + 1);
      expect(book.snapshots.find(snapshot => snapshot.group === receivable.group)).toMatchObject({
        state: 'ready',
        positions: [],
      });
    }
  });

  it('keeps prior bond principal or vault revenue when hold reconciliation cannot align', () => {
    const observation = {
      observedAt: new Date('2026-07-14T12:10:00Z'),
      blockNumber: 20,
      blockHash: '0x20',
    };
    const releasedNativeValue = {
      id: 'wallet-with-unattributed-release',
      kind: 'wallet-balance',
      group: 'liquid',
      label: 'Available and held ARGN',
      lifecycle: 'available',

      currentValue: 120n,
      wallet,
      balanceType: 'unattributed-hold',
      asset: 'ARGN',
    } satisfies IFinancialPosition;
    const positions: IFinancialPosition[] = [
      {
        id: 'bond-1',
        kind: 'bond',
        group: 'bonds',
        label: 'Vault bond',
        lifecycle: 'active',

        currentValue: 20n,
        paidIncome: 0n,
        settledPrincipalValue: 0n,
        bondLot: createBondLot({ id: 1, bonds: 20, cumulativeEarnings: 0n }),
        nativeAsset: 'ARGN',
        nativePrincipal: 20n,
      },
      {
        id: 'vault-1',
        kind: 'vault',
        group: 'vaulting',
        label: 'Vault 1',
        vaultId: 1,
        lifecycle: 'active',

        currentValue: 20n,
        paidIncome: 0n,
        settledPrincipalValue: 0n,
        vault: {} as Vault,
        securitization: 0n,
        uncollectedRevenue: 20n,
        capitalHistory: [],
        revenueHistory: [],
      },
    ];

    for (const position of positions) {
      const book = new FinancialPositionBook();
      book.setScope({ ownedAccounts: ['5wallet'] });
      book.publish(book.beginRefresh('liquid'), [releasedNativeValue], observation);
      book.publish(book.beginRefresh(position.group), [position], observation);
      expect(reduceFinancialPositions(book.snapshots).netWorth).toBe(140n);

      book.fail(
        [book.beginRefresh('liquid'), book.beginRefresh(position.group)],
        'Native holds do not match domain state',
      );

      const aggregate = reduceFinancialPositions(book.snapshots);
      expect(aggregate.netWorth).toBe(140n);
      expect(aggregate.readiness).toBe('partial');
      expect(aggregate.groupSummaries.liquid).toMatchObject({ state: 'stale', currentValue: 120n });
      expect(aggregate.groupSummaries[position.group]).toMatchObject({
        state: 'stale',
        currentValue: 20n,
      });
    }
  });
});

function financialFrames(frameIds: number[], dayMillis = 86_400_000): MiningFrames {
  const frames = new MiningFrames({ events: { on: () => () => undefined } } as unknown as MainchainClients);
  frames.currentFrameId = frameIds.at(-1)!;
  frames.framesById = Object.fromEntries(
    frameIds.map(frameId => {
      const dateStart = new Date(Date.UTC(2026, 0, 1) + (frameId - frameIds[0]) * dayMillis);
      const tick = dateStart.getTime() / NetworkConfig.tickMillis;
      return [
        frameId,
        {
          frameId,
          frameStartTick: tick,
          dateStart,
          firstBlockNumber: frameId * 10,
          firstBlockHash: `0x${frameId}`,
          firstBlockTick: tick,
          firstBlockSpecVersion: 162,
        },
      ];
    }),
  );
  return frames;
}

function createWalletsForFinancialTest(
  defaultArgonAddress: string,
  transfers: readonly IWalletTransferRecord[] = [],
): WalletFinancials {
  const wallets = new WalletsForArgon({
    walletKeys: {
      defaultArgonAddress,
      miningBotAddress: '5miner',
      operationalAddress: '5operational',
      legacyMiningHoldAddress: '5legacy',
    } as any,
    dbPromise: Promise.resolve({
      walletTransfersTable: { revision: 0, fetchArgonotCustody: async () => transfers },
    } as any),
    blockWatch: {} as any,
    currency: {} as any,
  });
  return new WalletFinancials(wallets);
}

function createArgonAccount(
  values: Partial<
    Pick<
      IArgonAccountBalance,
      | 'availableMicrogons'
      | 'reservedMicrogons'
      | 'availableMicronots'
      | 'reservedMicronots'
      | 'microgonHolds'
      | 'micronotHolds'
    >
  > & {
    address?: string;
    microgonTreasuryHold?: bigint;
    microgonVaultHold?: bigint;
    micronotTreasuryHold?: bigint;
  },
): IArgonAccountBalance {
  const registry = getOfflineRegistry();
  const microgonHolds = [...(values.microgonHolds ?? [])];
  const micronotHolds = [...(values.micronotHolds ?? [])];

  if (values.microgonTreasuryHold !== undefined) {
    microgonHolds.push(
      toPlain(
        registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
          'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
          {
            id: { Treasury: 'ContributedToTreasury' },
            amount: values.microgonTreasuryHold,
          },
        ),
      ) as IArgonAccountBalance['microgonHolds'][number],
    );
  }
  if (values.microgonVaultHold !== undefined) {
    microgonHolds.push(
      toPlain(
        registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
          'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
          {
            id: { Vaults: 'EnterVault' },
            amount: values.microgonVaultHold,
          },
        ),
      ) as IArgonAccountBalance['microgonHolds'][number],
    );
  }
  if (values.micronotTreasuryHold !== undefined) {
    micronotHolds.push(
      toPlain(
        registry.createType<FrameSupportTokensMiscIdAmountRuntimeHoldReason>(
          'FrameSupportTokensMiscIdAmountRuntimeHoldReason',
          {
            id: { Treasury: 'ContributedToTreasury' },
            amount: values.micronotTreasuryHold,
          },
        ),
      ) as IArgonAccountBalance['micronotHolds'][number],
    );
  }

  return {
    address: values.address ?? '5default',
    wallet: { ...wallet, address: values.address ?? '5default' } as unknown as WalletForArgon,
    availableMicrogons: values.availableMicrogons ?? 0n,
    reservedMicrogons: values.reservedMicrogons ?? 0n,
    availableMicronots: values.availableMicronots ?? 0n,
    reservedMicronots: values.reservedMicronots ?? 0n,
    microgonHolds,
    micronotHolds,
  };
}

function createWalletTransfer(
  values: Pick<IWalletTransferRecord, 'id' | 'amount'> & Partial<IWalletTransferRecord>,
): IWalletTransferRecord {
  const blockNumber = values.blockNumber ?? values.id;
  const blockTime = values.blockTime ?? new Date('2026-07-01T00:00:00Z');

  return {
    walletAddress: '5default',
    walletName: 'argon',
    currency: 'argonot',
    transferType: 'transfer',
    isInternal: false,
    extrinsicIndex: 1,
    microgonsForArgonot: 1_000_000n,
    microgonsForUsd: 1_000_000n,
    blockHash: `0x${blockNumber}`,
    ...values,
    blockNumber,
    blockTime,
    createdAt: values.createdAt ?? blockTime,
    updatedAt: values.updatedAt ?? blockTime,
  };
}

function createMiningCohort(values: Partial<IMiningCohortFinancialRecord> = {}): IMiningCohortFinancialRecord {
  return {
    id: 12,
    progress: 100,
    transactionFeesTotal: 0n,
    micronotsStakedPerSeat: 10_000_000n,
    microgonsBidPerSeat: 20_000_000n,
    seatCountWon: 1,
    microgonsToBeMinedPerSeat: 0n,
    micronotsToBeMinedPerSeat: 0n,
    argonotPriceAtBid: 2_000_000n,
    closingArgonotPrice: 3_000_000n,
    micronotsMinedTotal: 0n,
    microgonsMinedTotal: 20_000_000n,
    microgonsMintedTotal: 0n,
    microgonFeesCollectedTotal: 0n,
    createdAt: '2026-07-01T00:00:00Z',
    updatedAt: '2026-07-11T00:00:00Z',
    ...values,
  };
}

function createBondLot(args: {
  id: number;
  bonds: number;
  cumulativeEarnings: bigint;
  isFlexible?: boolean;
  releaseFrameId?: number;
  program?: { Vault: { vaultId: number; sharingPercent: number; bonusPercent: number } } | { Argonot: null };
}): BondLot {
  const historicalRegistry = new TypeRegistry();
  historicalRegistry.setMetadata(
    new Metadata(historicalRegistry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-159'))![1]),
  );
  const lot = historicalRegistry.createType<PalletTreasuryBondLot>('PalletTreasuryBondLot', {
    owner: `0x${'11'.repeat(32)}`,
    program: args.program ?? { Vault: { vaultId: 1, sharingPercent: 0, bonusPercent: 0 } },
    bonds: args.bonds,
    createdFrameId: 7,
    participatedFrames: 2,
    lastFrameEarningsFrameId: 8,
    lastFrameEarnings: args.cumulativeEarnings,
    cumulativeEarnings: args.cumulativeEarnings,
    isFlexible: args.isFlexible ?? false,
    releaseFrameId: args.releaseFrameId ?? null,
    releaseReason: null,
  });

  return new BondLot(args.id, toPlain(lot) as Parameters<typeof BondLot.fromRuntime>[1], lot.owner.toString());
}
