import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import { type FrameSystemEventRecord, getOfflineRegistry } from '@argonprotocol/mainchain';
import {
  toPlain,
  getBundledMetadata,
  runtimeClient,
  type HistoricalQueryRecord,
  type LiveQueryRecord,
} from '@argonprotocol/runtime-client';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateConstants } from '@polkadot/types/metadata/decorate';
import { describe, expect, it, vi } from 'vitest';
import BigNumber from 'bignumber.js';
import { ArgonBonds } from '../lib/ArgonBonds.ts';
import { BondBuy } from '../lib/txs/Bond.buy.ts';
import { ArgonBondsFinancials } from '../lib/financials/ArgonBonds.ts';
import { calculatePositionReturn } from '../lib/financials/index.ts';
import { createTestDb, createTestDbAtMigration } from './helpers/db.ts';
import {
  BondLot,
  createDeferred,
  createTypedEventEmitter,
  Currency,
  type IBlockHeaderInfo,
  type MiningFrames,
  type RuntimeSystemEventRecord,
  MICROGONS_PER_ARGON,
  NetworkConfig,
  TreasuryBonds,
  TxSubmitter,
  Vault,
  ACCOUNT_ACTIVITY_DEFINITION_VERSION,
  AccountActivityKind,
} from '@argonprotocol/apps-core';
import type { WalletForArgon } from '../lib/WalletForArgon.ts';
import type { WalletKeys } from '../lib/WalletKeys.ts';
import { encodeAddress } from '@polkadot/util-crypto';
import { numberCodec } from '../../core/__test__/helpers/codecs.ts';
import { TransactionStatus } from '../lib/db/TransactionsTable.ts';
import { SyncStateKeys } from '../lib/db/SyncStateTable.ts';
import { createScenarioVault } from '../../.storybook/scenarios/createScenarioVault.ts';
import { createPinia, setActivePinia } from 'pinia';
import { reactive } from 'vue';
import { Currency as AppCurrency } from '../lib/Currency.ts';
import * as vaultStore from '../stores/vaults.ts';
import * as bondStore from '../stores/argonBonds.ts';
import * as currencyStore from '../stores/currency.ts';
import { allocateBitcoinVaultSpace, useVaultingAssetBreakdown } from '../stores/vaultingAssetBreakdown.ts';
import * as indexerClient from '../lib/IndexerClient.ts';
import { restoreFinancialHistory } from '../lib/recovery/index.ts';
import { createCurrentLock, createLock, createStore as createBitcoinLocks } from './helpers/bitcoin.ts';
import { BitcoinLockStatus } from '../interfaces/IBitcoinLockRecord.ts';
import type { IExternalBitcoinLock } from '../lib/MyVault.ts';

const registry = getOfflineRegistry();
const accountId = encodeAddress(new Uint8Array(32).fill(0x22));

describe('ArgonBonds', () => {
  it('refreshes owned lots on their events and frame turns, retaining them during unrelated activity', async () => {
    const otherAccount = encodeAddress(new Uint8Array(32).fill(0x33));
    let lot = toPlain(registry.createType('PalletTreasuryBondLot', { owner: accountId, bonds: 100 })) as NonNullable<
      LiveQueryRecord<'treasury', 'bondLotById'>
    >;
    const ownKeys = vi.fn(async () => [{ args: [accountId, 7] }]);
    const client = {
      registry,
      consts: { treasury: { palletId: new Uint8Array(8), percentForArgonBondPool: new BigNumber(0.8) } },
      query: {
        system: { account: async () => ({ data: { free: 0n } }) },
        treasury: {
          bondLotIdsByAccount: { keys: ownKeys },
          bondLotById: { multi: async () => [lot] },
        },
      },
    };
    const events = createTypedEventEmitter<{ 'best-blocks': (blocks: IBlockHeaderInfo[]) => void }>();
    let blockEvents: RuntimeSystemEventRecord[] = [];
    const bonds = new ArgonBonds(
      Promise.resolve(null!),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      null!,
      {
        blockWatch: {
          bestBlockHeader: { frameId: 10 },
          start: async () => undefined,
          events,
          getApi: async () => client,
          getEvents: async () => blockEvents,
        },
      } as unknown as MiningFrames,
      { defaultArgonAddress: accountId } as WalletKeys,
    );
    await bonds.subscribeGlobal(client as any);
    bonds.data.isLoaded = true;
    await bonds.refreshBondLots(client as any);
    const loaded = bonds.data.bondLots;

    lot = { ...lot, bonds: 200 };
    blockEvents = [
      {
        event: { section: 'treasury', method: 'BondLotPurchased', data: { accountId: otherAccount, bondLotId: 8 } },
      },
    ] as RuntimeSystemEventRecord[];
    events.emit('best-blocks', [{ blockNumber: 101, blockHash: '0x101', frameId: 10 } as IBlockHeaderInfo]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ownKeys).toHaveBeenCalledTimes(1);
    expect(bonds.data.bondLots).toBe(loaded);

    blockEvents = [
      {
        event: { section: 'treasury', method: 'BondLotFlexibilityChanged', data: { bondLotId: 7, isFlexible: true } },
      },
    ] as RuntimeSystemEventRecord[];
    events.emit('best-blocks', [{ blockNumber: 102, blockHash: '0x102', frameId: 10 } as IBlockHeaderInfo]);
    await vi.waitFor(() => expect(bonds.data.bondLots[0].bonds).toBe(200));

    lot = { ...lot, bonds: 300 };
    blockEvents = [];
    events.emit('best-blocks', [
      { blockNumber: 103, blockHash: '0x103', frameId: 11, isNewFrame: true } as IBlockHeaderInfo,
    ]);
    await vi.waitFor(() => expect(bonds.data.bondLots[0].bonds).toBe(300));
  });

  it.each(['FrameEarningsDistributed', 'FrameEarningsAllocated'] as const)(
    'refreshes the subscribed bid pool after standing bids and zero-payment %s',
    async frameEarningsEvent => {
      let poolBalance = 100n;
      let poolEvents = [
        {
          event: {
            section: 'miningSlot',
            method: 'WinningBidPriceChanged',
            data: { accountId, bidAmount: 200n },
          },
        },
      ] as RuntimeSystemEventRecord[];
      const events = createTypedEventEmitter<{ 'best-blocks': (blocks: IBlockHeaderInfo[]) => void }>();
      const client = {
        registry,
        consts: { treasury: { palletId: new Uint8Array(8), percentForArgonBondPool: new BigNumber(0.8) } },
        query: { system: { account: async () => ({ data: { free: poolBalance } }) } },
      };
      const miningFrames = {
        blockWatch: {
          bestBlockHeader: { frameId: 10 },
          start: async () => undefined,
          events,
          getApi: async () => client,
          getEvents: async () => poolEvents,
        },
      } as unknown as MiningFrames;
      const bonds = new ArgonBonds(Promise.resolve(null!), null!, null!, miningFrames, {
        defaultArgonAddress: accountId,
      } as any);
      await bonds.subscribeGlobal(client as any);
      expect(bonds.data.distributableBidPool).toBe(80n);
      expect(bonds.data.fullBidPool).toBe(100n);

      poolBalance = 200n;
      events.emit('best-blocks', [{ blockNumber: 101, blockHash: '0x101', frameId: 10 } as IBlockHeaderInfo]);
      await vi.waitFor(() => expect(bonds.data.distributableBidPool).toBe(160n));
      expect(bonds.data.fullBidPool).toBe(200n);

      //162 can remove the entire pool into reserves without paying any participant.
      poolBalance = 0n;
      poolEvents = [
        {
          event: {
            section: 'treasury',
            method: frameEarningsEvent,
            data: {
              frameId: 10,
              ...(frameEarningsEvent === 'FrameEarningsAllocated'
                ? { bidPoolAllocated: 0n }
                : { bidPoolDistributed: 0n }),
              reservedFromCirculation: 200n,
            },
          },
        },
      ] as RuntimeSystemEventRecord[];
      events.emit('best-blocks', [{ blockNumber: 102, blockHash: '0x102', frameId: 11 } as IBlockHeaderInfo]);
      await vi.waitFor(() => expect(bonds.data.fullBidPool).toBe(0n));
      expect(bonds.data.distributableBidPool).toBe(0n);
    },
  );

  it('compares current Bitcoin backing at market prices and updates after funding', () => {
    vi.spyOn(vaultStore, 'getVaults').mockReturnValue({ rewards: undefined } as ReturnType<
      typeof vaultStore.getVaults
    >);
    setActivePinia(createPinia());
    const oneArgon = BigInt(MICROGONS_PER_ARGON);
    const vault = reactive(
      createScenarioVault({
        totalSatoshis: 100_000_000n,
        securitization: 100n * oneArgon,
        securitizationTarget: 100n * oneArgon,
        securitizationLocked: 25n * oneArgon,
      }),
    );
    const currency = reactive(new AppCurrency({ events: { on: vi.fn() } } as any, {} as any));
    currency.priceIndex.btcUsdPrice = BigNumber(104);
    currency.priceIndex.argonUsdPrice = BigNumber(1.05);
    currency.priceIndex.argonUsdTargetPrice = BigNumber(1);
    currency.microgonsPer = { ...currency.microgonsPer, BTC: 104n * oneArgon };
    const vaultAccessor = vi
      .spyOn(vaultStore, 'getMyVault')
      .mockReturnValue(reactive({ createdVault: vault }) as ReturnType<typeof vaultStore.getMyVault>);
    const bondAccessor = vi.spyOn(bondStore, 'getArgonBonds').mockReturnValue({} as ArgonBonds);
    const currencyAccessor = vi.spyOn(currencyStore, 'getCurrency').mockReturnValue(currency as AppCurrency);

    try {
      const breakdown = useVaultingAssetBreakdown();
      // Target-price display conversion is 104 ARGN; actual Bitcoin backing is below 100 ARGN.
      expect(breakdown.bitcoinLockedValueMicrogons).toBe(104n * oneArgon);
      expect(breakdown.bitcoinUndersecuritized).toBe(false);
      expect(breakdown.bitcoinRequiredSecuritizationMicrogons).toBe(99_047_619n);
      expect(breakdown.bitcoinFundingShortfallMicrogons).toBe(0n);

      currency.priceIndex.argonUsdPrice = BigNumber(1);
      expect(breakdown.bitcoinUndersecuritized).toBe(true);
      expect(breakdown.bitcoinFundingShortfallMicrogons).toBe(4n * oneArgon);
      vault.securitization = 104n * oneArgon;
      vault.securitizationTarget = 104n * oneArgon;
      expect(breakdown.bitcoinUndersecuritized).toBe(false);
      expect(breakdown.bitcoinFundingShortfallMicrogons).toBe(0n);

      currency.priceIndex.btcUsdPrice = BigNumber(105.039999);
      expect(breakdown.bitcoinUndersecuritized).toBe(false);
      currency.priceIndex.btcUsdPrice = BigNumber(105.04);
      expect(breakdown.bitcoinUndersecuritized).toBe(true);

      // Excess securitization expands the unused band, rather than disappearing above a fixed buffer.
      currency.priceIndex.btcUsdPrice = BigNumber(100);
      vault.securitization = 150n * oneArgon;
      expect(breakdown.collateralChart.bitcoinPercent).toBeCloseTo(66.666667);
      expect(breakdown.collateralChart.bufferPercent).toBeCloseTo(33.333333);
      expect(breakdown.collateralChart.bufferMicrogons).toBe(50n * oneArgon);
      expect(breakdown.collateralChart.shortfallMicrogons).toBe(0n);
      expect(breakdown.collateralChart.bitcoinFundedPercent).toBe(100);
      expect(breakdown.collateralChart.bufferFundedPercent).toBe(100);

      // All BTC counts even with no guarantee; guarantee changes cannot change the chart.
      vault.securitizationLocked = 0n;
      vault.securitizedSatoshis = 0n;
      expect(breakdown.collateralChart.bitcoinPercent).toBeCloseTo(66.666667);
      vault.securitizationLocked = 150n * oneArgon;
      expect(breakdown.collateralChart.bitcoinPercent).toBeCloseTo(66.666667);

      // At full use, retain the required 20% buffer and expose the unfunded amount.
      vault.securitization = 100n * oneArgon;
      expect(breakdown.collateralChart.bitcoinPercent).toBeCloseTo(83.333333);
      expect(breakdown.collateralChart.bufferPercent).toBeCloseTo(16.666667);
      expect(breakdown.collateralChart.bufferMicrogons).toBe(20n * oneArgon);
      expect(breakdown.collateralChart.shortfallMicrogons).toBe(20n * oneArgon);
      expect(breakdown.collateralChart.bitcoinFundedPercent).toBe(100);
      expect(breakdown.collateralChart.bufferFundedPercent).toBe(0);
      vault.securitization = 110n * oneArgon;
      expect(breakdown.collateralChart.bufferFundedPercent).toBe(50);
      vault.securitization = 120n * oneArgon;
      expect(breakdown.collateralChart.shortfallMicrogons).toBe(0n);
      expect(breakdown.collateralChart.bufferFundedPercent).toBe(100);
      vault.securitization = 60n * oneArgon;
      expect(breakdown.collateralChart.bitcoinFundedPercent).toBe(60);
      expect(breakdown.collateralChart.shortfallMicrogons).toBe(60n * oneArgon);

      // The mounted store recomputes from prices and funding, including unavailable prices and zero BTC.
      vault.securitization = 150n * oneArgon;
      currency.priceIndex.btcUsdPrice = BigNumber(200);
      expect(breakdown.collateralChart.bufferMicrogons).toBe(40n * oneArgon);
      expect(breakdown.collateralChart.bitcoinFundedPercent).toBe(75);
      expect(breakdown.collateralChart.shortfallMicrogons).toBe(90n * oneArgon);
      currency.priceIndex.btcUsdPrice = BigNumber(0);
      expect(breakdown.collateralChart.bitcoinPercent).toBeUndefined();
      expect(breakdown.collateralChart.bufferMicrogons).toBeUndefined();
      expect(breakdown.collateralChart.shortfallMicrogons).toBeUndefined();
      expect(breakdown.securityMicrogons).toBe(150n * oneArgon);
      currency.priceIndex.btcUsdPrice = BigNumber(100);
      expect(breakdown.collateralChart.bitcoinPercent).toBeCloseTo(66.666667);

      vault.totalSatoshis = 0n;
      vault.securitization = 0n;
      currency.priceIndex.argonUsdPrice = BigNumber(0);
      expect(breakdown.bitcoinRequiredSecuritizationMicrogons).toBe(0n);
      expect(breakdown.bitcoinUndersecuritized).toBe(false);
      expect(breakdown.collateralChart.bitcoinPercent).toBe(0);
      expect(breakdown.collateralChart.bufferPercent).toBe(0);
      expect(breakdown.collateralChart.bufferMicrogons).toBe(0n);
      expect(breakdown.collateralChart.shortfallMicrogons).toBe(0n);
      expect(breakdown.collateralChart.bitcoinFundedPercent).toBe(0);
      expect(breakdown.collateralChart.bufferFundedPercent).toBe(0);
      vault.securitization = 50n * oneArgon;
      expect(breakdown.collateralChart.bitcoinPercent).toBe(0);
      expect(breakdown.collateralChart.bufferPercent).toBe(100);
      expect(breakdown.collateralChart.bufferMicrogons).toBe(50n * oneArgon);
      expect(breakdown.collateralChart.bufferFundedPercent).toBe(100);
    } finally {
      useVaultingAssetBreakdown().$dispose();
      vaultAccessor.mockRestore();
      bondAccessor.mockRestore();
      currencyAccessor.mockRestore();
    }
  });

  it('publishes first-load bond overflow and values stabilization assets against their capacity', async () => {
    setActivePinia(createPinia());
    const oneArgon = BigInt(MICROGONS_PER_ARGON);
    const vault = reactive(createScenarioVault({ securitization: 100n * oneArgon }));
    const bitcoinLocks = createBitcoinLocks();
    bitcoinLocks.data = reactive(bitcoinLocks.data);
    const bonds = new ArgonBonds(Promise.resolve(null!), null!, null!, null!, {
      defaultArgonAddress: accountId,
    } as WalletKeys);
    bonds.data = reactive(bonds.data) as ArgonBonds['data'];
    bonds.data.currentFrameId = 10;
    const data = reactive({
      externalLocks: {} as Record<number, IExternalBitcoinLock>,
      bitcoinLiquidSecuredValueMicrogons: 0n,
      argonotCommitment: { heldMicronots: 0n, committedMicronots: 0n, encumberedMicronots: 0n },
    });
    const currency = reactive(new AppCurrency({ events: { on: vi.fn() } } as any, {} as any));
    currency.priceIndex.argonUsdTargetPrice = BigNumber(1);
    currency.priceIndex.argonotUsdPrice = BigNumber(2);
    currency.priceIndex.btcUsdPrice = BigNumber(100);
    currency.microgonsPer = { ...currency.microgonsPer, ARGNOT: 2n * oneArgon, BTC: 100n * oneArgon };
    const vaultAccessor = vi.spyOn(vaultStore, 'getMyVault').mockReturnValue({
      vaultId: vault.vaultId,
      createdVault: vault,
      bitcoinLocks,
      data,
    } as ReturnType<typeof vaultStore.getMyVault>);
    const bondAccessor = vi.spyOn(bondStore, 'getArgonBonds').mockReturnValue(bonds);
    const vaultsAccessor = vi
      .spyOn(vaultStore, 'getVaults')
      .mockReturnValue({} as ReturnType<typeof vaultStore.getVaults>);
    const currencyAccessor = vi.spyOn(currencyStore, 'getCurrency').mockReturnValue(currency as AppCurrency);

    try {
      const breakdown = useVaultingAssetBreakdown();
      expect(breakdown.argonotStakeMicrogons).toBe(0n);
      expect(breakdown.argonotStakePercent).toBe(0);
      expect(breakdown.treasuryBondCapacityUsedPct).toBe(0);
      expect(breakdown.bitcoinLiquidMicrogons).toBe(0n);
      expect(breakdown.bitcoinLiquidPercent).toBe(0);

      const lots = [false, true].map(isFlexible =>
        toPlain(
          createRuntimeBondLot({
            owner: accountId,
            program: { Vault: { vaultId: vault.vaultId } },
            bonds: 100,
            isFlexible,
            createdFrameId: 9,
          }),
        ),
      );
      const client = {
        consts: { treasury: { minimumArgonsPerContributor: 100n * oneArgon } },
        query: {
          treasury: {
            currentFrameVaultCapital: async () =>
              toPlain(
                registry.createType('PalletTreasuryFrameVaultCapital', {
                  frameId: 10,
                  totalActiveBonds: 100,
                  targetSecuritization: 100n * oneArgon,
                  totalSecuritization: 100n * oneArgon,
                }),
              ),
            bondLotsByVault: async () =>
              toPlain(
                registry.createType('PalletTreasuryVaultBondState', {
                  regularBonds: 100,
                  flexibleBonds: 100,
                  displacedFlexibleBonds: 100,
                }),
              ),
            bondLotIdsByVault: { keys: async () => lots.map((_, index) => ({ args: [vault.vaultId, index + 1] })) },
            bondLotIdsByAccount: { keys: async () => lots.map((_, index) => ({ args: [accountId, index + 1] })) },
            bondLotById: { multi: async (ids: number[]) => ids.map(id => lots[id - 1]) },
          },
        },
      };
      // Observe the new entry during the first real asynchronous publication,
      // before its readiness gate opens. The same selector must then converge.
      const firstLoad = bonds.refreshVault({ vaultId: vault.vaultId, operatorAddress: accountId }, client as any);
      expect(breakdown.treasuryBondSpace).toBeUndefined();
      await firstLoad;
      const vaultBonds = bonds.data.vaultsById[vault.vaultId];
      expect(vaultBonds.isLoaded).toBe(true);
      expect(bonds.getFlexibleBondDisplacementPercent(vault.vaultId)).toBe(100);
      expect(breakdown.treasuryBondMicrogons).toBe(200n * oneArgon);
      expect(breakdown.treasuryBondSpace).toEqual({
        state: 'overflow',
        remainingMicrogons: 0n,
        overflowMicrogons: 100n * oneArgon,
      });

      data.argonotCommitment.heldMicronots = 50_000_000n;
      const localLock = {
        ...createLock({ uuid: 'liquid-lock', status: BitcoinLockStatus.LockFunded, createdAt: '2026-11-01' }),
        lockId: 1,
        vaultId: vault.vaultId,
        fundedSatoshis: 100_000_000n,
        fissionedSatoshis: 25_000_000n,
      };
      bitcoinLocks.data.locksByLockId = {
        1: localLock,
        2: { ...localLock, lockId: 2, fissionedSatoshis: 0n },
        3: { ...localLock, lockId: 3, vaultId: vault.vaultId + 1 },
        4: { ...localLock, lockId: 4, status: BitcoinLockStatus.Released },
      };
      const externalLock = createCurrentLock({
        lockId: 10,
        vaultId: vault.vaultId,
        fundedSatoshis: 100_000_000n,
        fissionedSatoshis: 50_000_000n,
      });
      data.externalLocks[10] = {
        lockId: 10,
        satoshis: externalLock.fundedSatoshis,
        securitizationCoverageMicrogons: externalLock.securitizationCoverageMicrogons,
        isPending: false,
        isReleasing: false,
        lockDetails: externalLock,
      };
      vaultBonds.bondLots = [
        BondLot.fromRuntime(
          1,
          createRuntimeBondLot({ program: { Vault: { vaultId: vault.vaultId } }, bonds: 60 }),
          accountId,
        ),
      ];

      // 50 ARGNOT at 2 ARGN uses half of the 200 ARGN stake maximum.
      expect(breakdown.argonotStakeMicrogons).toBe(100n * oneArgon);
      expect(breakdown.argonotStakePercent).toBe(50);
      expect(breakdown.treasuryBondCapacityUsedPct).toBe(60);
      // The vault publishes the liquid value at its recorded secured prices.
      data.bitcoinLiquidSecuredValueMicrogons = 75n * oneArgon;
      expect(breakdown.bitcoinLiquidMicrogons).toBe(75n * oneArgon);
      expect(breakdown.bitcoinLiquidPercent).toBe(75);

      data.argonotCommitment.heldMicronots = 250_000_000n;
      vault.securitization = 50n * oneArgon;
      expect(breakdown.argonotStakeMicrogons).toBe(500n * oneArgon);
      expect(breakdown.argonotStakePercent).toBe(100);
      expect(breakdown.treasuryBondCapacityUsedPct).toBe(100);
      expect(breakdown.bitcoinLiquidMicrogons).toBe(75n * oneArgon);
      expect(breakdown.bitcoinLiquidPercent).toBe(100);

      vault.securitization = 0n;
      expect(breakdown.argonotStakePercent).toBe(0);
      expect(breakdown.treasuryBondCapacityUsedPct).toBe(0);
      expect(breakdown.bitcoinLiquidPercent).toBe(0);

      vault.securitization = 100n * oneArgon;
      currency.priceIndex.argonotUsdPrice = BigNumber(0);
      currency.priceIndex.btcUsdPrice = BigNumber(0);
      expect(breakdown.argonotStakeMicrogons).toBeUndefined();
      expect(breakdown.argonotStakePercent).toBeUndefined();
      expect(breakdown.bitcoinLiquidMicrogons).toBe(75n * oneArgon);
      expect(breakdown.bitcoinLiquidPercent).toBe(75);

      currency.priceIndex.argonotUsdPrice = BigNumber(1);
      currency.priceIndex.btcUsdPrice = BigNumber(40);
      currency.microgonsPer = { ...currency.microgonsPer, ARGNOT: oneArgon, BTC: 40n * oneArgon };
      data.argonotCommitment.heldMicronots = 50_000_000n;
      expect(breakdown.argonotStakeMicrogons).toBe(50n * oneArgon);
      expect(breakdown.argonotStakePercent).toBe(25);
      expect(breakdown.bitcoinLiquidMicrogons).toBe(75n * oneArgon);
      expect(breakdown.bitcoinLiquidPercent).toBe(75);
    } finally {
      useVaultingAssetBreakdown().$dispose();
      vaultAccessor.mockRestore();
      bondAccessor.mockRestore();
      vaultsAccessor.mockRestore();
      currencyAccessor.mockRestore();
    }
  });

  it('counts current vault members and stabilization assets and updates with holdings', () => {
    setActivePinia(createPinia());
    const [operator, sharedOwner, bitcoinOwner, bondOwner, pendingOwner, formerOwner, foreignOwner] = Array.from(
      { length: 7 },
      (_, index) => encodeAddress(new Uint8Array(32).fill(0x30 + index)),
    );
    const bitcoinLocks = createBitcoinLocks();
    bitcoinLocks.data = reactive(bitcoinLocks.data);
    const bonds = new ArgonBonds(Promise.resolve(null!), null!, null!, null!, {
      defaultArgonAddress: operator,
    } as WalletKeys);
    bonds.data = reactive(bonds.data) as ArgonBonds['data'];
    bonds.getVaultBonds(7);
    const vaultBonds = bonds.data.vaultsById[7];
    const data = reactive({
      externalLocks: {} as Record<number, IExternalBitcoinLock>,
      argonotCommitment: { heldMicronots: 0n, committedMicronots: 0n, encumberedMicronots: 0n },
    });
    const vaultAccessor = vi.spyOn(vaultStore, 'getMyVault').mockReturnValue({
      vaultId: 7,
      walletKeys: { vaultingAddress: operator },
      bitcoinLocks,
      data,
    } as ReturnType<typeof vaultStore.getMyVault>);
    const bondAccessor = vi.spyOn(bondStore, 'getArgonBonds').mockReturnValue(bonds);
    const vaultsAccessor = vi
      .spyOn(vaultStore, 'getVaults')
      .mockReturnValue({} as ReturnType<typeof vaultStore.getVaults>);
    const currencyAccessor = vi.spyOn(currencyStore, 'getCurrency').mockReturnValue({} as AppCurrency);

    try {
      const breakdown = useVaultingAssetBreakdown();
      expect(breakdown.memberCount).toBe(1);
      expect(breakdown.members).toEqual([{ accountId: operator, bondCount: 0, liquidCount: 0, liquidSatoshis: 0n }]);
      expect(breakdown.stabilizationAssets).toEqual([]);
      expect(breakdown.stabilizationAssetCount).toBe(0);

      const operatorLock = {
        ...createLock({ uuid: 'operator-lock', status: BitcoinLockStatus.LockFunded, createdAt: '2026-11-01' }),
        vaultId: 7,
        ownerAccount: operator,
        fundedSatoshis: 1_000n,
        fissionedSatoshis: 1_000n,
        isHistoryRecoveryPending: true,
      };
      const sharedLock = createCurrentLock({
        lockId: 10,
        vaultId: 7,
        ownerAccount: sharedOwner,
        fissionedSatoshis: 1_000n,
      });
      const externalLock = {
        lockId: 10,
        satoshis: sharedLock.fundedSatoshis,
        securitizationCoverageMicrogons: sharedLock.securitizationCoverageMicrogons,
        isPending: false,
        isReleasing: false,
        lockDetails: sharedLock,
      } satisfies IExternalBitcoinLock;
      data.externalLocks = {
        10: externalLock,
        11: {
          ...externalLock,
          lockId: 11,
          isReleasing: true,
          lockDetails: createCurrentLock({ lockId: 11, vaultId: 7, ownerAccount: bitcoinOwner }),
        },
        12: {
          ...externalLock,
          lockId: 12,
          isPending: true,
          lockDetails: createCurrentLock({ lockId: 12, vaultId: 7, ownerAccount: pendingOwner, fundedSatoshis: 0n }),
        },
      };
      // The vault remains a member when only other accounts hold assets.
      expect(breakdown.memberCount).toBe(3);

      bitcoinLocks.data.locksByLockId = {
        1: { ...operatorLock, lockId: 1 },
        2: { ...operatorLock, uuid: 'second-operator-lock', lockId: 2, fissionedSatoshis: 0n },
        3: { ...operatorLock, lockId: 3, ownerAccount: foreignOwner, vaultId: 8 },
        4: { ...operatorLock, lockId: 4, ownerAccount: formerOwner, status: BitcoinLockStatus.Released },
        10: { ...operatorLock, uuid: 'shared-lock', lockId: 10, ownerAccount: sharedOwner },
      };
      vaultBonds.bondLots = [operator, sharedOwner, bondOwner, formerOwner].map((owner, index) =>
        BondLot.fromRuntime(
          index + 1,
          createRuntimeBondLot({
            owner,
            program: { Vault: { vaultId: 7 } },
            bonds: 10,
            isFlexible: owner === bondOwner,
            releaseReason: owner === formerOwner ? 'UserLiquidation' : null,
          }),
          operator,
        ),
      );

      // Two operator locks and an account holding both assets each count as one member.
      expect(breakdown.memberCount).toBe(4);
      expect(breakdown.members).toEqual([
        { accountId: operator, bondCount: 10, liquidCount: 1, liquidSatoshis: 1_000n },
        { accountId: sharedOwner, bondCount: 10, liquidCount: 1, liquidSatoshis: 1_000n },
        { accountId: bitcoinOwner, bondCount: 0, liquidCount: 0, liquidSatoshis: 0n },
        { accountId: bondOwner, bondCount: 10, liquidCount: 0, liquidSatoshis: 0n },
      ]);

      bitcoinLocks.data.locksByLockId[2].fissionedSatoshis = 500n;
      expect(breakdown.members.find(member => member.accountId === operator)).toMatchObject({
        liquidCount: 2,
        liquidSatoshis: 1_500n,
      });
      bitcoinLocks.data.locksByLockId[2].fissionedSatoshis = 0n;
      expect(breakdown.members.find(member => member.accountId === operator)).toMatchObject({
        liquidCount: 1,
        liquidSatoshis: 1_000n,
      });

      // Three active lots (including the operator's) and two liquids; ordinary, foreign, and released locks do not count.
      expect(breakdown.stabilizationAssetCount).toBe(5);
      expect(breakdown.stabilizationAssets.map(asset => [asset.id, asset.ownerAccount])).toEqual([
        [`bond:1:${operator}`, operator],
        [`bond:2:${sharedOwner}`, sharedOwner],
        [`bond:3:${bondOwner}`, bondOwner],
        ['liquid:1', operator],
        ['liquid:10', sharedOwner],
      ]);

      const additionalLot = BondLot.fromRuntime(
        5,
        createRuntimeBondLot({ owner: sharedOwner, program: { Vault: { vaultId: 7 } }, bonds: 7 }),
        operator,
      );
      vaultBonds.bondLots.push(additionalLot);
      expect(breakdown.members.find(member => member.accountId === sharedOwner)?.bondCount).toBe(17);
      expect(breakdown.stabilizationAssets.find(asset => asset.id === `bond:5:${sharedOwner}`)).toMatchObject({
        kind: 'bond',
        bondLot: { activeBonds: 7 },
      });
      expect(breakdown.stabilizationAssetCount).toBe(6);
      vaultBonds.bondLots.pop();

      data.argonotCommitment.heldMicronots = 1n;
      expect(breakdown.stabilizationAssetCount).toBe(6);
      expect(breakdown.stabilizationAssets[0]).toEqual({
        id: 'argonot',
        kind: 'argonot',
        ownerAccount: operator,
        micronots: 1n,
      });
      data.argonotCommitment.heldMicronots = 10_000_000n;
      expect(breakdown.stabilizationAssetCount).toBe(6);
      expect(breakdown.stabilizationAssets[0]).toMatchObject({ kind: 'argonot', micronots: 10_000_000n });
      data.argonotCommitment.heldMicronots = 0n;
      expect(breakdown.stabilizationAssetCount).toBe(5);

      // An unfunded reservation becomes a member only after Bitcoin arrives.
      data.externalLocks[12].lockDetails.fundedSatoshis = 1_000n;
      expect(breakdown.memberCount).toBe(5);
      expect(breakdown.stabilizationAssetCount).toBe(5);

      // The existing store observes removal without rebuilding the dashboard.
      delete data.externalLocks[11];
      expect(breakdown.memberCount).toBe(4);
      vaultBonds.bondLots = vaultBonds.bondLots.filter(lot => lot.owner !== bondOwner);
      expect(breakdown.memberCount).toBe(3);
      expect(breakdown.members.some(member => member.accountId === bondOwner)).toBe(false);
      expect(breakdown.stabilizationAssetCount).toBe(4);
      expect(breakdown.stabilizationAssets.some(asset => asset.id === `bond:3:${bondOwner}`)).toBe(false);

      delete data.externalLocks[10];
      delete bitcoinLocks.data.locksByLockId[10];
      expect(breakdown.stabilizationAssetCount).toBe(3);
      bitcoinLocks.data.locksByLockId[1].status = BitcoinLockStatus.Released;
      expect(breakdown.stabilizationAssetCount).toBe(2);
      expect(breakdown.stabilizationAssets.some(asset => asset.id === 'liquid:1')).toBe(false);

      bitcoinLocks.data.locksByLockId = {};
      data.externalLocks = {};
      vaultBonds.bondLots = [];
      expect(breakdown.memberCount).toBe(1);
      expect(breakdown.members).toEqual([{ accountId: operator, bondCount: 0, liquidCount: 0, liquidSatoshis: 0n }]);
      expect(breakdown.stabilizationAssets).toEqual([]);
      expect(breakdown.stabilizationAssetCount).toBe(0);
    } finally {
      useVaultingAssetBreakdown().$dispose();
      vaultAccessor.mockRestore();
      bondAccessor.mockRestore();
      vaultsAccessor.mockRestore();
      currencyAccessor.mockRestore();
    }
  });

  it('keeps liquids and fills the remaining Bitcoin chart space with the largest locks first', () => {
    const currency = new Currency({ events: { on: vi.fn() } } as any);
    currency.priceIndex.btcUsdPrice = BigNumber(1_000);
    currency.priceIndex.argonUsdPrice = BigNumber(1);
    const oneArgon = BigInt(MICROGONS_PER_ARGON);
    const liquid = {
      lockId: 2,
      fundedSatoshis: 25_000_000n,
      fissionedSatoshis: 25_000_000n,
    };
    const collateralByLockId = { 2: 100n * oneArgon, 4: 40n * oneArgon };
    const lock = { lockId: 5, fundedSatoshis: 100_000_000n, fissionedSatoshis: 0n };
    const otherLock = { lockId: 3, fundedSatoshis: 50_000_000n, fissionedSatoshis: 0n };
    const locks = [otherLock, liquid, lock];

    const allocations = allocateBitcoinVaultSpace(locks, 875n * oneArgon, currency.priceIndex, collateralByLockId);
    expect(allocations.get(liquid)).toEqual({
      allocatedMicrogons: 100n * oneArgon,
      requiredMicrogons: 100n * oneArgon,
    });
    expect(allocations.get(lock)).toEqual({
      allocatedMicrogons: 775n * oneArgon,
      requiredMicrogons: 1_000n * oneArgon,
    });
    expect(allocations.get(otherLock)).toEqual({
      allocatedMicrogons: 0n,
      requiredMicrogons: 500n * oneArgon,
    });
    expect([...allocations.values()].reduce((sum, { allocatedMicrogons }) => sum + allocatedMicrogons, 0n)).toBe(
      875n * oneArgon,
    );

    // With more funding, locks stop at their Bitcoin value and leave genuinely unused space.
    const funded = allocateBitcoinVaultSpace(locks, 2_000n * oneArgon, currency.priceIndex, collateralByLockId);
    expect(funded.get(liquid)?.allocatedMicrogons).toBe(100n * oneArgon);
    expect(funded.get(lock)?.allocatedMicrogons).toBe(1_000n * oneArgon);
    expect(funded.get(otherLock)?.allocatedMicrogons).toBe(500n * oneArgon);

    // Once the largest lock fits, the next one gets only the space still available.
    const partlyFull = allocateBitcoinVaultSpace(locks, 1_200n * oneArgon, currency.priceIndex, collateralByLockId);
    expect(partlyFull.get(lock)?.allocatedMicrogons).toBe(1_000n * oneArgon);
    expect(partlyFull.get(otherLock)?.allocatedMicrogons).toBe(100n * oneArgon);

    // Keep all liquids visible even when their combined collateral exceeds held funding.
    const anotherLiquid = { ...liquid, lockId: 4 };
    const full = allocateBitcoinVaultSpace(
      [...locks, anotherLiquid],
      70n * oneArgon,
      currency.priceIndex,
      collateralByLockId,
    );
    expect(full.get(liquid)).toEqual({ allocatedMicrogons: 50n * oneArgon, requiredMicrogons: 100n * oneArgon });
    expect(full.get(anotherLiquid)).toEqual({ allocatedMicrogons: 20n * oneArgon, requiredMicrogons: 40n * oneArgon });
    expect(full.get(lock)?.allocatedMicrogons).toBe(0n);
    expect(full.get(otherLock)?.allocatedMicrogons).toBe(0n);

    // Equal-sized locks retain their selection when refreshed records arrive in another order.
    const equalLock = { ...otherLock, lockId: 7 };
    const tied = allocateBitcoinVaultSpace(
      [equalLock, otherLock],
      300n * oneArgon,
      currency.priceIndex,
      collateralByLockId,
    );
    const reordered = allocateBitcoinVaultSpace(
      [otherLock, equalLock],
      300n * oneArgon,
      currency.priceIndex,
      collateralByLockId,
    );
    expect(tied.get(otherLock)?.allocatedMicrogons).toBe(300n * oneArgon);
    expect(tied.get(equalLock)?.allocatedMicrogons).toBe(0n);
    expect(reordered.get(otherLock)).toEqual(tied.get(otherLock));
    expect(reordered.get(equalLock)).toEqual(tied.get(equalLock));
  });

  it('keeps owner purchases within bond space not occupied by flexible bonds', () => {
    const bonds = new ArgonBonds(
      Promise.resolve({} as any),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      new Currency({ events: { on: vi.fn() } } as any),
      {} as any,
      { defaultArgonAddress: accountId } as any,
    );
    const oneArgon = BigInt(MICROGONS_PER_ARGON);
    const vault = createScenarioVault({ vaultId: 4, securitization: 2_168n * oneArgon });
    const state = bonds.getVaultBonds(4);
    state.isLoaded = true;
    state.flexibleBonds = 1_900;

    expect(bonds.availableBondSpace(vault)).toBe(2_168n * oneArgon);
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(268n * oneArgon);

    state.regularBonds = 300;
    expect(bonds.availableBondSpace(vault)).toBe(1_868n * oneArgon);
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(0n);

    state.flexibleBonds = 0;
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(1_868n * oneArgon);

    // Reservations and pending withdrawals limit admission, but do not also
    // displace flexible bonds. Compare the limits instead of subtracting both.
    vault.securitization = 2_400n * oneArgon;
    state.regularBonds = 100;
    state.flexibleBonds = 200;
    state.reservedBondSpace = 300;
    expect(bonds.availableBondSpace(vault)).toBe(2_000n * oneArgon);
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(2_000n * oneArgon);

    vault.securitizationReleaseSchedule.set(1_000, {
      lockedCommitments: 0n,
      relockableCommitments: 0n,
      argonWithdrawals: 500n * oneArgon,
      argonotWithdrawals: 0n,
    });
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(1_800n * oneArgon);

    vault.securitizationReleaseSchedule.clear();
    state.reservedBondSpace = 0;
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(2_100n * oneArgon);
  });

  it('keeps bond capacity and owner purchase limits tied to securitization when Bitcoin prices change', () => {
    const currency = new Currency({ events: { on: vi.fn() } } as any);
    currency.priceIndex.btcUsdPrice = BigNumber(10_000);
    currency.priceIndex.argonUsdPrice = BigNumber(1);
    const bonds = new ArgonBonds(
      Promise.resolve({} as any),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      currency,
      {} as any,
      { defaultArgonAddress: accountId } as any,
    );
    const rawVault = registry.createType('ArgonPrimitivesVault', {
      operatorAccountId: accountId,
      securitization: 2_400_000_000n,
      securitizedSatoshis: 10_000_000n,
    });
    const vault = Vault.fromRuntime(
      4,
      toPlain(rawVault) as NonNullable<LiveQueryRecord<'vaults', 'vaultsById'>>,
      60_000,
      {
        vaults: {},
        operationalAccounts: { operationalMinimumVaultSecuritization: 0n },
      } as any,
    );
    const state = bonds.getVaultBonds(4);
    Object.assign(state, { isLoaded: true, regularBonds: 100, flexibleBonds: 1_900 });

    expect(bonds.availableBondSpace(vault)).toBe(2_300_000_000n);
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(400_000_000n);

    currency.priceIndex.btcUsdPrice = BigNumber(20_000);
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(400_000_000n);
    currency.priceIndex.argonUsdPrice = BigNumber(2);
    expect(bonds.availableBondSpace(vault)).toBe(2_300_000_000n);
    expect(bonds.availableBondSpaceWithoutFlexibleDisplacement(vault)).toBe(400_000_000n);
  });

  it('rejects a prepared owner purchase that would displace flexible bonds and allows retry after more funding', async () => {
    const vault = createScenarioVault({ vaultId: 4, operatorAccountId: accountId, securitization: 2_168_000_000n });
    const bondState = {
      regularBonds: 100,
      flexibleBonds: 1_900,
      reservedBondSpace: 0,
      replacementBonds: 0,
    };
    const readVault = vi.spyOn(Vault, 'get').mockResolvedValue(vault);
    const readBonds = vi.spyOn(TreasuryBonds, 'getVaultBondState').mockResolvedValue(bondState as any);
    const affordability = vi.spyOn(TxSubmitter.prototype, 'canAfford').mockResolvedValue({
      canAfford: true,
      availableBalance: 10_000_000_000n,
      txFee: 1n,
    });
    const client = {
      tx: { treasury: { buyBonds: vi.fn(() => ({})) } },
      rpc: { chain: { getFinalizedHead: vi.fn(async () => '0xfinalized') } },
      raw: { at: vi.fn(async () => ({ query: {} })) },
    };
    const tracker = {
      findLatestTxAttempt: vi.fn(async () => undefined),
      submitAndWatch: vi.fn(async () => {
        throw new Error('Reached external chain submission');
      }),
    };
    const operation = new BondBuy({} as any, { defaultArgonAddress: accountId } as any, tracker as any);
    const input = {
      vaultId: 4,
      bondPurchaseMicrogons: 169_000_000n,
      txSigner: { address: accountId, signer: {} } as any,
      client: client as any,
    };

    try {
      const prepared = await operation.prepare(input);
      await expect(operation.submit(input, prepared)).rejects.toThrow('remaining bond capacity');
      expect(tracker.submitAndWatch).not.toHaveBeenCalled();

      vault.securitization = 2_169_000_000n;
      await expect(operation.submit(input, prepared)).rejects.toThrow('Reached external chain submission');

      // A member buying in another operator's vault may replace flexible capacity.
      vault.securitization = 2_168_000_000n;
      vault.operatorAccountId = encodeAddress(new Uint8Array(32).fill(0x33));
      await expect(operation.submit(input, prepared)).rejects.toThrow('Reached external chain submission');
    } finally {
      readVault.mockRestore();
      readBonds.mockRestore();
      affordability.mockRestore();
    }
  });

  it('publishes recovered history after an in-flight finalized publication', async () => {
    const db = await createTestDb();
    const lotCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
      bonds: 10,
      createdFrameId: 3,
      participatedFrames: 0,
      lastFrameEarningsFrameId: null,
      lastFrameEarnings: null,
      cumulativeEarnings: 0,
      isFlexible: true,
      releaseFrameId: 7,
      releaseReason: 'UserLiquidation',
    });
    const lot = BondLot.fromRuntime(7, lotCodec, accountId);
    const currentClient = {} as Parameters<ArgonBonds['refreshBondLots']>[0];
    const purchasedLot = BondLot.fromRuntime(
      8,
      { ...lotCodec, bonds: 20, releaseFrameId: null, releaseReason: null },
      accountId,
    );
    await db.bondLotHistoryTable.recordObservation({ lot, blockNumber: 100, blockHash: '0x100' });
    const publisherStarted = createDeferred<void>(false);
    const resumePublisher = createDeferred<void>(false);
    const block = {
      blockNumber: 101,
      blockHash: '0x101',
      blockTime: new Date('2026-07-01T12:00:00Z').getTime(),
    };
    const bonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      new Currency({ events: { on: vi.fn() } } as any),
      {
        blockWatch: {
          getCurrentApi: vi.fn(async () => {
            publisherStarted.resolve();
            await resumePublisher.promise;
            return {};
          }),
          getApi: vi.fn(async () => ({
            runtimeVersion: { specVersion: registry.createType('u32', 160) },
            query: { treasury: { bondLotById: vi.fn(async () => lotCodec) } },
          })),
        },
      } as any,
      { defaultArgonAddress: accountId } as any,
    );
    vi.spyOn(bonds, 'load').mockResolvedValue();
    const getBondLots = vi
      .spyOn(TreasuryBonds, 'getBondLotsByAccount')
      .mockImplementation(async client => (client === currentClient ? [lot, purchasedLot] : [lot]));
    try {
      const finalized = bonds.recordBondReleaseRequest(lot, block as any);
      await publisherStarted.promise;
      await bonds.refreshBondLots(currentClient);
      expect(bonds.data.bondLots.map(lot => lot.id)).toEqual([7, 8]);
      await bonds.importHistoryBlock({ ...block, blockNumber: 102, blockHash: '0x102' } as any, [
        {
          event: {
            section: 'treasury',
            method: 'BondLotBackfillChanged',
            data: { vaultId: 4, bondLotId: 7, isBackfill: true },
          },
          phase: { type: 'ApplyExtrinsic', value: 2 },
        } as any,
      ]);
      const recovered = bonds.publishRecoveredHistory();
      resumePublisher.resolve();
      await Promise.all([finalized, recovered]);

      expect(bonds.data.bondHistory[0]).toMatchObject({
        releaseFrame: 7,
        flexibilityHistory: [expect.objectContaining({ blockNumber: 102, isFlexible: true })],
      });
      expect(bonds.data.bondHistory).toEqual(await db.bondLotHistoryTable.fetchAll(accountId));
      expect(bonds.data.bondLots.map(lot => lot.id)).toEqual([7, 8]);
    } finally {
      getBondLots.mockRestore();
    }
  });

  it('adds flexibility history to existing bond records without losing their financial basis', async () => {
    const { db, migrateToLatest } = await createTestDbAtMigration(33);
    const lot = BondLot.fromRuntime(
      7,
      createRuntimeBondLot({
        owner: accountId,
        program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
        bonds: 10,
        createdFrameId: 3,
        participatedFrames: 2,
        lastFrameEarningsFrameId: 4,
        lastFrameEarnings: 1_000_000n,
        cumulativeEarnings: 2_000_000n,
        isFlexible: true,
        releaseFrameId: null,
        releaseReason: null,
      }),
      accountId,
    );
    await db.execute(
      `INSERT INTO BondLotHistory
      (accountId, programType, bondLotId, vaultId, nativeAsset, nativePrincipal, createdFrame, firstObservedBlockNumber, firstObservedBlockHash)
      VALUES (?, 'Vault', ?, ?, 'ARGN', ?, ?, 100, '0x100')`,
      [lot.owner, lot.id, lot.vaultId, lot.bondMicrogons.toString(), lot.createdFrameId],
    );

    await migrateToLatest();

    const [history] = await db.bondLotHistoryTable.fetchAll(accountId);
    expect(history).toMatchObject({
      firstObservedBlockNumber: 100,
      nativePrincipal: lot.bondMicrogons,
      flexibilityHistory: [],
      flexibilityHistoryComplete: false,
    });
    const transition = {
      isFlexible: true,
      cumulativeEarningsMicrogons: lot.cumulativeEarnings,
      source: 'flexibility-change',
      blockNumber: 110,
      blockHash: '0x110',
      blockTime: new Date('2026-07-02T12:00:00Z'),
    } as const;
    await db.bondLotHistoryTable.recordFlexibility(lot, transition);
    await db.bondLotHistoryTable.recordFlexibility(lot, transition);
    expect((await db.bondLotHistoryTable.fetchAll(accountId))[0]?.flexibilityHistory).toHaveLength(1);
  });

  it.each([162, 163])('keeps live admission separate from frozen participation on runtime %s', async spec => {
    const registry = spec === 163 ? getOfflineRegistry() : new TypeRegistry();
    if (spec !== 163) {
      registry.setMetadata(
        new Metadata(registry, JSON.parse((await readRuntimeSource('1.7.0')).metadataSource!).result),
      );
    }
    const runtimeVault = registry.createType('ArgonPrimitivesVault', {
      operatorAccountId: accountId,
      securitization: 1_000_000_000n,
      securitizationTarget: 400_000_000n,
      committedMicrogons: 100_000_000n,
      securitizationReleaseSchedule: { 1000: { argonWithdrawals: 600_000_000n } },
    });
    const vault = Vault.fromRuntime(4, toPlain(runtimeVault) as any, 60_000, {
      vaults: { securitizationExitNoticeBlocks: 52_560 },
    } as any);
    let currentBondState = registry.createType('PalletTreasuryVaultBondState', {
      regularBonds: 100,
      flexibleBonds: 900,
      displacedFlexibleBonds: 0,
      lockedFrameTerms: { flexibleBonds: 900, displacedFlexibleBonds: 0 },
    });
    let vaultUnavailable = true;
    let retryVaultReads = 0;
    const lots = new Map([
      [
        1,
        toPlain(
          registry.createType('PalletTreasuryBondLot', {
            owner: accountId,
            bonds: 100,
            program: { Vault: { vaultId: 4 } },
            createdFrameId: 9,
          }),
        ),
      ],
      [
        2,
        toPlain(
          registry.createType('PalletTreasuryBondLot', {
            owner: accountId,
            bonds: 900,
            isFlexible: true,
            program: { Vault: { vaultId: 4 } },
            createdFrameId: 9,
            lockedFrameTerms: { bonds: 900, isFlexible: true },
          }),
        ),
      ],
    ]);
    const client = {
      registry,
      consts: {
        treasury: {
          palletId: '0x61722f7472656173',
          percentForVaultPool: new BigNumber(0.51),
          percentForArgonBondPool: new BigNumber(0.49),
          minimumArgonsPerContributor: 100_000_000n,
        },
      },
      query: {
        system: { account: async () => ({ data: { free: 9_000_000_000n } }) },
        treasury: {
          bondLotsByVault: async (vaultId: number) => {
            if (vaultId === 7) {
              retryVaultReads += 1;
              if (vaultUnavailable) throw new Error('vault unavailable');
              return toPlain(registry.createType('PalletTreasuryVaultBondState'));
            }
            return toPlain(currentBondState);
          },
          bondLotIdsByVault: {
            keys: async (vaultId: number) => (vaultId === 4 ? [...lots.keys()].map(id => ({ args: [4, id] })) : []),
          },
          bondLotIdsByAccount: { keys: async () => [...lots.keys()].map(id => ({ args: [accountId, id] })) },
          bondLotById: { multi: async (ids: number[]) => ids.map(id => lots.get(id)) },
          currentFrameVaultCapital: async () =>
            toPlain(
              registry.createType('PalletTreasuryFrameVaultCapital', {
                frameId: 10,
                totalActiveBonds: 1000,
                targetSecuritization: 10_000_000_000n,
                totalSecuritization: 1_000_000_000n,
                vaultSecuritizationPositions: {
                  4: {
                    operatorAccountId: accountId,
                    securitization: 1_000_000_000n,
                    activatedSecuritization: 1_000_000_000n,
                    bitcoinLockedMicrogons: 1_000_000_000n,
                    activeBondMicrogons: 1_000_000_000n,
                    upstreamParticipation: 10n ** 18n,
                  },
                },
              }),
            ),
        },
      },
    };
    let onBestBlocks: ((blocks: IBlockHeaderInfo[]) => void) | undefined;
    let hasMarketEvent = true;
    let marketEvent = { section: 'vaults', method: 'VaultModified', data: { vaultId: 4, accountId } };
    const olderEvents = createDeferred<void>(false);
    const olderSnapshotRead = createDeferred<void>(false);
    let olderClient = client;
    const argonBonds = new ArgonBonds(
      Promise.resolve({} as any),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      new Currency({ events: { on: vi.fn() } } as any),
      {
        blockWatch: {
          events: {
            on: (name: string, listener: typeof onBestBlocks) => {
              if (name === 'best-blocks') onBestBlocks = listener;
              return () => undefined;
            },
          },
          start: async () => undefined,
          bestBlockHeader: { frameId: 10 },
          getApi: async (block: IBlockHeaderInfo) => {
            if (block.blockHash !== '0x103a') return client;
            olderSnapshotRead.resolve();
            return olderClient;
          },
          getEvents: async (block: IBlockHeaderInfo) => {
            if (block.blockHash === '0x103a') await olderEvents.promise;
            return hasMarketEvent ? [{ event: marketEvent }] : [];
          },
        },
      } as any,
      { defaultArgonAddress: accountId } as any,
    );
    await argonBonds.subscribeGlobal(client as any);
    await argonBonds.subscribeVault({ vaultId: 4, operatorAddress: accountId }, client as any);
    const staleCleanup = await argonBonds.subscribeVault({ vaultId: 4, operatorAddress: accountId }, client as any);
    const purchaseCleanup = await argonBonds.subscribeVault({ vaultId: 4, operatorAddress: accountId }, client as any);
    staleCleanup();
    purchaseCleanup();
    const retryCleanup = await argonBonds
      .subscribeVault({ vaultId: 7, operatorAddress: accountId }, client as any)
      .catch(() => undefined);
    expect(argonBonds.getVaultBonds(7).isLoaded).toBe(false);
    vaultUnavailable = false;
    hasMarketEvent = false;
    onBestBlocks!([{ blockNumber: 100, blockHash: '0x100', frameId: 10 } as IBlockHeaderInfo]);
    await vi.waitFor(() => expect(argonBonds.getVaultBonds(7).isLoaded).toBe(true));
    retryCleanup!();

    // A failed refresh retains last valid state, but cancelling the subscription
    // also cancels its retry intent.
    vaultUnavailable = true;
    const cancelledCleanup = await argonBonds.subscribeVault({ vaultId: 7, operatorAddress: accountId }, client as any);
    expect(argonBonds.getVaultBonds(7).isLoaded).toBe(true);
    cancelledCleanup();
    const readsBeforeCleanup = retryVaultReads;
    onBestBlocks!([{ blockNumber: 100, blockHash: '0x100b', frameId: 10 } as IBlockHeaderInfo]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(retryVaultReads).toBe(readsBeforeCleanup);
    hasMarketEvent = true;
    expect(argonBonds.availableBondSpace(vault)).toBe(300_000_000n);
    expect(argonBonds.getVaultBonds(4).minimumPurchaseBonds).toBe(100);
    expect(argonBonds.getFlexibleBondDisplacementPercent(4)).toBe(0);

    // Cancellation restores room; a regular purchase then displaces flexible
    // holdings immediately while their already-frozen payout remains unchanged.
    vault.securitizationReleaseSchedule.clear();
    vault.securitizationTarget = vault.securitization;
    expect(argonBonds.availableBondSpace(vault)).toBe(900_000_000n);
    lots.set(
      3,
      toPlain(
        registry.createType('PalletTreasuryBondLot', {
          owner: accountId,
          bonds: 900,
          program: { Vault: { vaultId: 4 } },
          createdFrameId: 10,
          lockedFrameTerms: { bonds: 0, isFlexible: false },
        }),
      ),
    );
    currentBondState = registry.createType('PalletTreasuryVaultBondState', {
      regularBonds: 1000,
      flexibleBonds: 900,
      displacedFlexibleBonds: 900,
      lockedFrameTerms: { flexibleBonds: 900, displacedFlexibleBonds: 0 },
    });
    await argonBonds.refreshVault({ vaultId: 4, operatorAddress: accountId }, client as any);
    expect(argonBonds.getFlexibleBondDisplacementPercent(4)).toBe(100);
    expect(argonBonds.getVaultBonds(4).currentFrame.flexibleBondsEligible).toBe(900);
    expect(argonBonds.getVaultBonds(4).currentFrame.vaultBonds).toBe(1000);
    expect(argonBonds.getVaultBonds(4).currentFrame.bondLots.map(({ lot }) => lot.id)).toEqual([1, 2]);

    // Closing the purchase overlays must leave the dashboard subscription alive.
    // A capital change refreshes current displacement without a new frame.
    vault.securitization = 2_000_000_000n;
    currentBondState = registry.createType('PalletTreasuryVaultBondState', {
      regularBonds: 1000,
      flexibleBonds: 900,
      displacedFlexibleBonds: 0,
      lockedFrameTerms: { flexibleBonds: 900, displacedFlexibleBonds: 0 },
    });
    onBestBlocks!([{ blockNumber: 101, blockHash: '0x101', frameId: 10 } as IBlockHeaderInfo]);
    await vi.waitFor(() => expect(argonBonds.getFlexibleBondDisplacementPercent(4)).toBe(0));
    expect(argonBonds.availableBondSpace(vault)).toBe(1_000_000_000n);
    expect(argonBonds.getVaultBonds(7).isLoaded).toBe(true);

    marketEvent = { section: 'treasury', method: 'BondLotPurchased', data: { vaultId: 7, accountId } };

    // The next best notification can arrive while an older block's events are
    // still loading. A same-height replacement must win for both market and lots.
    argonBonds.data.isLoaded = true;
    await argonBonds.refreshBondLots(client as any);
    const olderLots = new Map(lots);
    const olderBondState = currentBondState;
    olderClient = {
      ...client,
      query: {
        ...client.query,
        treasury: {
          ...client.query.treasury,
          bondLotsByVault: async () => toPlain(olderBondState),
          bondLotIdsByVault: { keys: async () => [...olderLots.keys()].map(id => ({ args: [4, id] })) },
          bondLotIdsByAccount: { keys: async () => [...olderLots.keys()].map(id => ({ args: [accountId, id] })) },
          bondLotById: { multi: async (ids: number[]) => ids.map(id => olderLots.get(id)) },
        },
      },
    };
    onBestBlocks!([{ blockNumber: 103, blockHash: '0x103a', frameId: 10 } as IBlockHeaderInfo]);
    lots.delete(3);
    currentBondState = registry.createType('PalletTreasuryVaultBondState', {
      regularBonds: 100,
      flexibleBonds: 900,
      displacedFlexibleBonds: 0,
      lockedFrameTerms: { flexibleBonds: 900, displacedFlexibleBonds: 0 },
    });
    onBestBlocks!([{ blockNumber: 103, blockHash: '0x103b', frameId: 10 } as IBlockHeaderInfo]);
    await vi.waitFor(() => {
      expect(argonBonds.availableBondSpace(vault)).toBe(1_900_000_000n);
      expect(argonBonds.data.bondLots.map(lot => lot.id)).toEqual([1, 2]);
    });
    olderEvents.resolve();
    await olderSnapshotRead.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect.soft(argonBonds.availableBondSpace(vault)).toBe(1_900_000_000n);
    expect.soft(argonBonds.data.bondLots.map(lot => lot.id)).toEqual([1, 2]);
  });

  it.each([['candidate', registry]] as const)(
    'shares frame reads across vaults without losing newer state or retries on %s',
    async (runtime, codecs) => {
      const olderRead = createDeferred<void>(false);
      let failFrameRead = false;
      const metadata = new Metadata(codecs, { metadata: { V16: codecs.metadata } });
      const consts = runtimeClient({
        query: {},
        consts: decorateConstants(codecs, metadata.asLatest, metadata.version),
      }).consts;
      const clients = [10, 20, 30, 40].map(bonds => ({
        registry: codecs,
        consts,
        query: {
          system: { account: vi.fn(async () => ({ data: { free: BigInt(bonds) * 1_000_000n } })) },
          treasury: {
            currentFrameVaultCapital: vi.fn(async () => {
              if (bonds === 20) await olderRead.promise;
              if (failFrameRead) throw new Error('frame temporarily unavailable');
              return toPlain(
                codecs.createType('PalletTreasuryFrameVaultCapital', {
                  frameId: 10,
                  totalActiveBonds: bonds * 2,
                  targetSecuritization: 2n * BigInt(bonds) * 1_000_000n,
                  totalSecuritization: 2n * BigInt(bonds) * 1_000_000n,
                  vaultSecuritizationPositions: Object.fromEntries(
                    [4, 7].map(vaultId => [
                      vaultId,
                      {
                        operatorAccountId: accountId,
                        securitization: BigInt(bonds) * 1_000_000n,
                        activatedSecuritization: BigInt(bonds) * 1_000_000n,
                        bitcoinLockedMicrogons: BigInt(bonds) * 1_000_000n,
                        activeBondMicrogons: BigInt(bonds) * 1_000_000n,
                        argonotSecuritizationInMicrogons: 2n * BigInt(bonds) * 1_000_000n,
                        upstreamParticipation: 500_000_000_000_000_000n,
                      },
                    ]),
                  ),
                  vaults: Object.fromEntries(
                    [4, 7].map(vaultId => [
                      vaultId,
                      {
                        eligibleBonds: bonds,
                        regularBondAllocations: [{ bondLotId: vaultId, prorata: 10n ** 18n }],
                      },
                    ]),
                  ),
                }),
              );
            }),
            bondLotsByVault: async (vaultId: number) =>
              toPlain(
                codecs.createType('PalletTreasuryVaultBondState', {
                  regularBonds: bonds,
                  regularBondLots: [{ bondLotId: vaultId, bonds }],
                }),
              ),
            bondLotIdsByVault: { keys: async (vaultId: number) => [{ args: [vaultId, vaultId] }] },
            bondLotIdsByAccount: { keys: async () => [4, 7].map(id => ({ args: [accountId, id] })) },
            bondLotById: {
              multi: async (ids: number[]) =>
                ids.map(id =>
                  toPlain(
                    codecs.createType('PalletTreasuryBondLot', {
                      owner: accountId,
                      program: { Vault: { vaultId: id } },
                      bonds,
                    }),
                  ),
                ),
            },
          },
        },
      }));
      let currentClient = clients[0];
      let onBestBlocks!: (blocks: IBlockHeaderInfo[]) => void;
      const argonBonds = new ArgonBonds(
        Promise.resolve({} as any),
        { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
        new Currency({ events: { on: vi.fn() } } as any),
        {
          blockWatch: {
            events: {
              on: (name: string, listener: typeof onBestBlocks) => {
                if (name === 'best-blocks') onBestBlocks = listener;
                return () => undefined;
              },
            },
            start: async () => undefined,
            bestBlockHeader: { frameId: 10 },
            getCurrentApi: async () => currentClient,
            getApi: async () => currentClient,
            getEvents: async () => [],
          },
        } as any,
        { defaultArgonAddress: accountId } as any,
      );
      await argonBonds.subscribeGlobal(currentClient as any);
      for (const vaultId of [4, 7])
        await argonBonds.subscribeVault({ vaultId, operatorAddress: accountId }, currentClient as any);
      argonBonds.data.isLoaded = true;
      currentClient.query.treasury.currentFrameVaultCapital.mockClear();
      await argonBonds.refreshActiveState();

      expect(currentClient.query.treasury.currentFrameVaultCapital).toHaveBeenCalledTimes(1);
      expect(argonBonds.data.totalActiveBonds).toBe(20);
      for (const vaultId of [4, 7]) {
        const vault = argonBonds.getVaultBonds(vaultId);
        expect(vault.currentFrame.vaultBonds).toBe(10);
        expect(vault.currentFrame.bondLots.map(({ lot, eligibleMicrogons }) => [lot.id, eligibleMicrogons])).toEqual([
          [vaultId, 10_000_000n],
        ]);
      }

      currentClient = clients[1];
      const oldRefresh = argonBonds.refreshActiveState();
      await vi.waitFor(() => expect(clients[1].query.treasury.currentFrameVaultCapital).toHaveBeenCalledTimes(1));
      currentClient = clients[2];
      await argonBonds.refreshActiveState();
      olderRead.resolve();
      await oldRefresh;
      expect(argonBonds.data.totalActiveBonds).toBe(60);
      for (const vaultId of [4, 7]) {
        expect(argonBonds.getVaultBonds(vaultId)).toMatchObject({ regularBonds: 30, currentFrame: { vaultBonds: 30 } });
      }

      // A shared-read failure must preserve both loaded vaults and leave both
      // subscribed for an event-neutral next-block retry.
      failFrameRead = true;
      await expect(argonBonds.refreshActiveState()).rejects.toThrow('frame temporarily unavailable');
      for (const vaultId of [4, 7]) {
        expect(argonBonds.getVaultBonds(vaultId)).toMatchObject({ isLoaded: true, currentFrame: { vaultBonds: 30 } });
      }
      failFrameRead = false;
      currentClient = clients[3];
      onBestBlocks([{ blockNumber: 104, blockHash: '0x104', frameId: 10 } as IBlockHeaderInfo]);
      await vi.waitFor(() => {
        for (const vaultId of [4, 7]) expect(argonBonds.getVaultBonds(vaultId).currentFrame.vaultBonds).toBe(40);
      });
      expect(argonBonds.data.totalActiveBonds).toBe(80);
      expect(currentClient.query.treasury.currentFrameVaultCapital).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps best-chain bond purchases visible during active-state recovery', async () => {
    const lotCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 20,
      createdFrameId: 4,
      participatedFrames: 0,
      lastFrameEarningsFrameId: null,
      lastFrameEarnings: null,
      cumulativeEarnings: 0,
      releaseFrameId: null,
      releaseReason: null,
    });
    const finalizedLot = BondLot.fromRuntime(7, lotCodec, accountId);
    const bestChainLot = BondLot.fromRuntime(8, lotCodec, accountId);
    const currentClient = {};
    const blockWatch = {
      bestBlockHeader: { frameId: 4 },
      getCurrentApi: vi.fn(async () => currentClient),
    };
    const getBondLots = vi.spyOn(TreasuryBonds, 'getBondLotsByAccount').mockImplementation(async client => {
      return client === currentClient ? [finalizedLot, bestChainLot] : [finalizedLot];
    });
    const argonBonds = new ArgonBonds(
      Promise.resolve({} as any),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      new Currency({ events: { on: vi.fn() } } as any),
      { blockWatch } as any,
      { defaultArgonAddress: accountId } as any,
    );
    argonBonds.data.isLoaded = true;
    argonBonds.data.bondLots = [finalizedLot, bestChainLot];

    await argonBonds.refreshActiveState();

    expect(argonBonds.data.bondLots.map(lot => lot.id)).toEqual([7, 8]);
    getBondLots.mockRestore();
  });

  it('records automatic releases from finalized frame blocks', async () => {
    const db = await createTestDb();
    const lot = createRuntimeBondLot({
      owner: accountId,
      program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
      bonds: 10,
      createdFrameId: 3,
      participatedFrames: 0,
      lastFrameEarningsFrameId: null,
      lastFrameEarnings: null,
      cumulativeEarnings: 0,
      isFlexible: true,
      releaseFrameId: null,
      releaseReason: null,
    });
    const block = {
      blockNumber: 100,
      blockHash: '0x100',
      blockTime: new Date('2026-07-01T12:00:00Z').getTime(),
      isFinalized: true,
    };
    const api = {
      runtimeVersion: { specVersion: numberCodec(156) },
      query: {
        treasury: {
          bondLotById: vi.fn(async () => lot),
        },
      },
    };
    const parent = { ...block, blockNumber: 109, blockHash: '0x109' };
    let finalizedListener!: (blocks: any[]) => void;
    let finalizedEvents: FrameSystemEventRecord[] = [];
    const blockWatch = {
      bestBlockHeader: { ...parent, frameId: 12 },
      finalizedBlockHeader: parent,
      start: vi.fn(async () => undefined),
      events: {
        on: vi.fn((eventName: string, listener: (blocks: any[]) => void) => {
          if (eventName === 'finalized') finalizedListener = listener;
          return () => undefined;
        }),
      },
      getApi: vi.fn(async () => api),
      getCurrentApi: vi.fn(async () => api),
      getHeader: vi.fn(async () => ({ ...block, blockNumber: 110, blockHash: '0x110', parentHash: '0x109' })),
      getParentHeader: vi.fn(async () => parent),
      getEvents: vi.fn(async () => finalizedEvents),
    };
    const currency = { isLoadedPromise: Promise.resolve(), fetchMainchainRatesAtBlock: vi.fn() };
    const argonBonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      currency as any,
      { load: vi.fn(async () => undefined), blockWatch } as any,
      { defaultArgonAddress: accountId } as any,
    );
    const data = {
      programId: { type: 'Vault', value: { vaultId: 4 } },
      bondLotId: 7,
      accountId,
      bonds: 10,
    };

    await argonBonds.importHistoryBlock(block as any, [
      {
        event: { section: 'treasury', method: 'BondLotPurchased', data },
        phase: { type: 'ApplyExtrinsic', value: 2 },
      } as any,
    ]);
    await argonBonds.publishRecoveredHistory();
    await db.syncStateTable.upsert(SyncStateKeys.BondHistory, {
      accountId,
      blockNumber: 109,
      blockHash: '0x109',
    });
    const releaseBlock = { ...block, blockNumber: 110, blockHash: '0x110', isNewFrame: true };
    finalizedEvents = [
      {
        event: {
          section: 'treasury',
          method: 'BondLotReleased',
          data: {
            frameId: 12,
            programId: { type: 'Vault', value: { vaultId: 4 } },
            bondLotId: 7,
            accountId,
            bonds: 10,
          },
        },
        phase: { type: 'Initialization' },
      } as any,
    ];

    vi.spyOn(argonBonds, 'refreshVault').mockResolvedValue();
    const getBondLots = vi.spyOn(TreasuryBonds, 'getBondLotsByAccount').mockResolvedValue([]);
    await argonBonds.load();
    await argonBonds.subscribeVault({ vaultId: 4, operatorAddress: accountId }, {} as any);
    finalizedListener([releaseBlock as any]);

    await vi.waitFor(async () => {
      const [record] = await db.bondLotHistoryTable.fetchAll(accountId);
      expect(record).toMatchObject({
        bondLotId: 7,
        purchaseBlockNumber: 100,
        purchaseBlockHash: '0x100',
        purchaseExtrinsicIndex: 2,
        releaseBlockNumber: 110,
        releaseBlockHash: '0x110',
        releaseParentHash: '0x109',
        nativePrincipal: 10_000_000n,
      });
      expect((await db.bondLotHistoryTable.fetchAll(accountId))[0]?.flexibilityHistory).toEqual([
        expect.objectContaining({
          isFlexible: true,
          source: 'purchase',
          blockNumber: 100,
        }),
        expect.objectContaining({
          isFlexible: false,
          source: 'release',
          blockNumber: 110,
        }),
      ]);
    });
    getBondLots.mockRestore();
  });

  it('publishes a failed release as closed when the finalized Treasury hold was removed', async () => {
    const db = await createTestDb();
    const codec = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 20,
      createdFrameId: 3,
      participatedFrames: 1,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 0n,
      cumulativeEarnings: 0n,
      releaseFrameId: 6,
      releaseReason: 'UserLiquidation',
    });
    const lot = BondLot.fromRuntime(68, codec, accountId);
    await db.syncStateTable.upsert(SyncStateKeys.BondHistory, { accountId, blockNumber: 99, blockHash: '0x99' });
    const parent = { blockNumber: 99, blockHash: '0x99', isFinalized: true };
    const block = {
      blockNumber: 100,
      blockHash: '0x100',
      parentHash: '0x99',
      blockTime: Date.parse('2026-07-02T00:00:00Z'),
      isFinalized: true,
    };
    const blockWatch = {
      bestBlockHeader: { ...block, frameId: 6 },
      finalizedBlockHeader: block,
      start: vi.fn(async () => undefined),
      events: { on: vi.fn(() => () => undefined) },
      getHeader: vi.fn(async () => block),
      getParentHeader: vi.fn(async () => parent),
      getApi: vi.fn(async (header: typeof block) => ({
        runtimeVersion: { specVersion: registry.createType('u32', 160) },
        query: {
          treasury: { bondLotById: vi.fn(async () => codec) },
          ownership: {
            holds: vi.fn(async () =>
              header.blockNumber === 99 ? [{ id: { type: 'Treasury' }, amount: 20_000_000n }] : [],
            ),
          },
        },
      })),
      getCurrentApi: vi.fn(async () => ({})),
      getEvents: vi.fn(async () => [
        {
          event: {
            section: 'treasury',
            method: 'CouldNotReleaseBondLot',
            data: { bondLotId: 68, accountId, amount: 20_000_000n },
          },
          phase: { type: 'Initialization' },
        },
      ]),
    };
    const getBondLots = vi.spyOn(TreasuryBonds, 'getBondLotsByAccount').mockResolvedValue([lot]);
    const bonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      {
        isLoadedPromise: Promise.resolve(),
        fetchMainchainRatesAtBlock: vi.fn(async () => ({ ARGNOT: 1_000_000n })),
      } as any,
      { load: vi.fn(async () => undefined), blockWatch } as any,
      { defaultArgonAddress: accountId } as any,
    );
    await bonds.load();
    await vi.waitFor(async () => {
      expect((await db.bondLotHistoryTable.fetchAll(accountId))[0]?.releaseBlockNumber).toBe(100);
      expect(bonds.data.bondLots).toEqual([]);
    });
    expect(bonds.data.historyError).toBeUndefined();
    getBondLots.mockRestore();
  });

  it('recovers a failed release only when its Treasury hold actually left custody, including after restart', async () => {
    const db = await createTestDb();
    const releasedCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 20,
      createdFrameId: 3,
      participatedFrames: 2,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 1_000_000n,
      cumulativeEarnings: 2_000_000n,
      releaseFrameId: 6,
      releaseReason: 'UserLiquidation',
    });
    const retainedCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 30,
      createdFrameId: 4,
      participatedFrames: 1,
      lastFrameEarningsFrameId: 5,
      lastFrameEarnings: 0n,
      cumulativeEarnings: 0n,
      releaseFrameId: 7,
      releaseReason: 'UserLiquidation',
    });
    const releasedLot = BondLot.fromRuntime(68, releasedCodec, accountId);
    const retainedLot = BondLot.fromRuntime(69, retainedCodec, accountId);
    for (const lot of [releasedLot, retainedLot]) {
      await db.bondLotHistoryTable.recordObservation({
        lot,
        blockNumber: 90,
        blockHash: '0x90',
        purchase: {
          blockTime: new Date('2026-07-01T00:00:00Z'),
          entryArgonotRateMicrogons: 1_000_000n,
        },
      });
    }
    const blockTime = new Date('2026-07-02T00:00:00Z').getTime();
    const headers = [99, 100, 101].map(blockNumber => ({
      blockNumber,
      blockHash: `0x${blockNumber}`,
      blockTime,
      isFinalized: true,
    }));
    const blockWatch = {
      finalizedBlockHeader: { ...headers[2], frameId: 7 },
      getApi: vi.fn(async (header: { blockNumber: number }) => ({
        runtimeVersion: { specVersion: registry.createType('u32', 160) },
        query: {
          treasury: {
            bondLotById: vi.fn(async (id: number) => (id === 68 ? releasedCodec : retainedCodec)),
          },
          ownership: {
            holds: vi.fn(async () => [
              {
                id: { type: 'Treasury' },
                amount: header.blockNumber === 99 ? 50_000_000n : 30_000_000n,
              },
            ]),
          },
        },
      })),
      getParentHeader: vi.fn(async (header: { blockNumber: number }) => headers[header.blockNumber - 100]),
    };
    const currency = {
      fetchMainchainRatesAtBlock: vi.fn(async () => ({ ARGNOT: 1_000_000n })),
    };
    const miningFrames = {
      blockWatch,
      getFrameDate: () => new Date('2026-07-01T00:00:00Z'),
    };
    const argonBonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      currency as any,
      miningFrames as any,
      { defaultArgonAddress: accountId } as any,
    );
    argonBonds.data.bondLots = [releasedLot, retainedLot];
    for (const [index, lot] of [releasedLot, retainedLot].entries()) {
      await argonBonds.importHistoryBlock(headers[index + 1] as any, [
        {
          event: {
            section: 'treasury',
            method: 'CouldNotReleaseBondLot',
            data: {
              frameId: 6 + index,
              programId: { type: 'Argonot' },
              bondLotId: lot.id,
              accountId,
              amount: lot.principalMicronots,
              dispatchError: { type: 'ConsumerRemaining' },
            },
          },
          phase: { type: 'Initialization' },
        } as any,
      ]);
    }
    await argonBonds.publishRecoveredHistory();

    const records = await db.bondLotHistoryTable.fetchAll(accountId);
    expect(records.find(record => record.bondLotId === 68)).toMatchObject({
      releaseBlockNumber: 100,
      releaseBlockHash: '0x100',
      closingArgonotRateMicrogons: 1_000_000n,
      cumulativeEarningsMicrogons: 2_000_000n,
    });
    expect(records.find(record => record.bondLotId === 69)?.releaseBlockNumber).toBeUndefined();
    expect(argonBonds.data.bondLots.map(lot => lot.id)).toEqual([69]);

    const restarted = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      currency as any,
      miningFrames as any,
      { defaultArgonAddress: accountId } as any,
    );
    restarted.data.bondLots = [releasedLot, retainedLot];
    await restarted.refreshHistory();
    expect(restarted.data.bondLots.map(lot => lot.id)).toEqual([69]);
    const positions = await new ArgonBondsFinancials(restarted).loadPositions({
      account: {
        address: accountId,
        wallet: { address: accountId } as WalletForArgon,
        availableMicrogons: 0n,
        reservedMicrogons: 0n,
        availableMicronots: 20_000_000n,
        reservedMicronots: 0n,
        microgonHolds: [],
        micronotHolds: [{ id: { type: 'Treasury' }, amount: 30_000_000n }],
      } as any,
    });
    expect(positions).toEqual([
      expect.objectContaining({ id: `bond:${accountId}:argonot:69`, lifecycle: 'releasing' }),
      expect.objectContaining({
        id: `bond:${accountId}:argonot:68`,
        lifecycle: 'completed',
        investedCost: 20_000_000n,
        settledPrincipalValue: 20_000_000n,
        paidIncome: 2_000_000n,
      }),
    ]);
    expect(calculatePositionReturn(positions.filter(position => position.lifecycle === 'completed'))).toMatchObject({
      availability: 'available',
      returnAmount: 2_000_000n,
      percent: 10,
    });
  });

  it('recovers a failed release alongside a successful release when both holds leave custody', async () => {
    const db = await createTestDb();
    const failedCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 20,
      createdFrameId: 3,
      participatedFrames: 1,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 0n,
      cumulativeEarnings: 0n,
      releaseFrameId: 6,
      releaseReason: 'UserLiquidation',
    });
    const successfulCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 30,
      createdFrameId: 3,
      participatedFrames: 1,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 0n,
      cumulativeEarnings: 0n,
      releaseFrameId: 6,
      releaseReason: 'UserLiquidation',
    });
    const failedLot = BondLot.fromRuntime(68, failedCodec, accountId);
    const parent = {
      blockNumber: 99,
      blockHash: '0x99',
      blockTime: Date.parse('2026-07-01T00:00:00Z'),
      isFinalized: true,
    };
    const block = {
      blockNumber: 100,
      blockHash: '0x100',
      blockTime: Date.parse('2026-07-02T00:00:00Z'),
      isFinalized: true,
    };
    const blockWatch = {
      finalizedBlockHeader: { ...block, frameId: 7 },
      getParentHeader: vi.fn(async () => parent),
      getApi: vi.fn(async (header: typeof block) => ({
        runtimeVersion: { specVersion: registry.createType('u32', 160) },
        query: {
          treasury: { bondLotById: vi.fn(async (id: number) => (id === 68 ? failedCodec : successfulCodec)) },
          ownership: {
            holds: vi.fn(async () =>
              header.blockNumber === 99 ? [{ id: { type: 'Treasury' }, amount: 50_000_000n }] : [],
            ),
          },
        },
      })),
    };
    const miningFrames = { blockWatch, getFrameDate: () => new Date('2026-07-01T00:00:00Z') };
    const argonBonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      { fetchMainchainRatesAtBlock: vi.fn(async () => ({ ARGNOT: 1_000_000n })) } as any,
      miningFrames as any,
      { defaultArgonAddress: accountId } as any,
    );
    argonBonds.data.bondLots = [failedLot];
    await argonBonds.importHistoryBlock(block as any, [
      {
        event: {
          section: 'treasury',
          method: 'BondLotReleased',
          data: { frameId: 6, programId: { type: 'Argonot' }, bondLotId: 69, accountId, bonds: 30 },
        },
        phase: { type: 'Initialization' },
      } as any,
      {
        event: {
          section: 'treasury',
          method: 'CouldNotReleaseBondLot',
          data: {
            frameId: 6,
            programId: { type: 'Argonot' },
            bondLotId: 68,
            accountId,
            amount: 20_000_000n,
            dispatchError: { type: 'ConsumerRemaining' },
          },
        },
        phase: { type: 'Initialization' },
      } as any,
    ]);
    await argonBonds.publishRecoveredHistory();

    const records = await db.bondLotHistoryTable.fetchAll(accountId);
    expect(records.map(record => [record.bondLotId, record.releaseBlockNumber])).toEqual([
      [68, 100],
      [69, 100],
    ]);
    expect(argonBonds.data.bondLots).toEqual([]);
    await expect(
      new ArgonBondsFinancials(argonBonds).loadPositions({
        account: {
          address: accountId,
          wallet: { address: accountId } as WalletForArgon,
          microgonHolds: [],
          micronotHolds: [],
        } as any,
      }),
    ).resolves.toEqual([
      expect.objectContaining({ id: `bond:${accountId}:argonot:68`, lifecycle: 'completed' }),
      expect.objectContaining({ id: `bond:${accountId}:argonot:69`, lifecycle: 'completed' }),
    ]);
  });

  it('replays missed finalized bond events from the durable cursor after restart', async () => {
    const db = await createTestDb();
    const lotCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
      bonds: 10,
      createdFrameId: 2,
      participatedFrames: 1,
      lastFrameEarningsFrameId: 3,
      lastFrameEarnings: 1_000_000,
      cumulativeEarnings: 1_000_000,
      isFlexible: true,
      releaseFrameId: null,
      releaseReason: null,
    });
    const lot = BondLot.fromRuntime(7, lotCodec, accountId);
    await db.bondLotHistoryTable.recordObservation({ lot, blockNumber: 100, blockHash: '0x100' });
    await db.bondLotHistoryTable.confirmFlexibilityHistory(accountId);
    await db.bondEarningsTable.upsert({
      accountId,
      programType: 'Vault',
      bondLotId: 7,
      frameId: 3,
      earningsMicrogons: 1_000_000n,
      earningsDestination: 'Owner',
      payoutBlockNumber: 100,
      payoutBlockHash: '0x100',
    });
    await db.bondLotHistoryTable.recordEarningsCoverage(accountId, 2, 3);
    await db.syncStateTable.upsert(SyncStateKeys.BondHistory, {
      accountId,
      blockNumber: 100,
      blockHash: '0x100',
    });

    const eventsAt101 = createDeferred<FrameSystemEventRecord[]>(false);
    const eventsAt103 = createDeferred<FrameSystemEventRecord[]>(false);
    const eventsAt106 = createDeferred<FrameSystemEventRecord[]>(false);
    const eventsAt110 = createDeferred<FrameSystemEventRecord[]>(false);
    const refreshedLots = createDeferred<BondLot[]>(false);
    let onFinalized: ((blocks: { blockNumber: number }[]) => void) | undefined;
    const blockWatch = {
      bestBlockHeader: { blockNumber: 102, blockHash: '0x102', frameId: 5 },
      finalizedBlockHeader: { blockNumber: 102, blockHash: '0x102', frameId: 5 },
      start: vi.fn(async () => undefined),
      events: {
        on: vi.fn((name: string, listener: (blocks: { blockNumber: number }[]) => void) => {
          if (name === 'finalized') onFinalized = listener;
          return () => undefined;
        }),
      },
      getHeader: vi.fn(async (input: number | Pick<IBlockHeaderInfo, 'blockNumber'>) => {
        const blockNumber = typeof input === 'number' ? input : input.blockNumber;
        return {
          blockNumber,
          blockHash: `0x${blockNumber}`,
          parentHash: `0x${blockNumber - 1}`,
          blockTime: new Date('2026-07-02T12:00:00Z').getTime(),
          isFinalized: true,
        };
      }),
      getApi: vi.fn(async () => ({
        runtimeVersion: { specVersion: registry.createType('u32', 160) },
        query: {
          treasury: {
            bondLotIdsByAccount: { keys: async () => [{ args: [accountId, 7] }] },
            bondLotById: Object.assign(
              vi.fn(async () => lotCodec),
              { multi: async () => [lotCodec] },
            ),
          },
        },
      })),
      getCurrentApi: vi.fn(async () => ({})),
      getEvents: vi.fn(async (block: { blockNumber: number }) => {
        if (block.blockNumber === 101) return eventsAt101.promise;
        if (block.blockNumber === 103) return eventsAt103.promise;
        if (block.blockNumber === 106) return eventsAt106.promise;
        if (block.blockNumber === 110) return eventsAt110.promise;
        if (block.blockNumber === 90) {
          return [
            {
              event: { section: 'treasury', method: 'BondLotPurchased', data: { accountId, bondLotId: 7 } },
              phase: { type: 'ApplyExtrinsic', value: 1 },
            },
          ];
        }
        if (block.blockNumber === 104) {
          return [
            {
              event: {
                section: 'treasury',
                method: 'BondLotFlexibilityChanged',
                data: { bondLotId: 7, isFlexible: false },
              },
              phase: { type: 'ApplyExtrinsic', value: 1 },
            },
          ];
        }
        return [];
      }),
      getEventsWithSpec: async (
        block: IBlockHeaderInfo,
      ): Promise<{ events: RuntimeSystemEventRecord[]; specVersion: number }> => ({
        events: (await blockWatch.getEvents(block)) as RuntimeSystemEventRecord[],
        specVersion: 160,
      }),
      withBackgroundArchiveRead: async <T>(read: () => Promise<T>) => await read(),
    };
    const getBondLots = vi
      .spyOn(TreasuryBonds, 'getBondLotsByAccount')
      .mockResolvedValueOnce([
        BondLot.fromRuntime(7, { ...lotCodec, participatedFrames: 2, cumulativeEarnings: 2_000_000n }, accountId),
      ])
      .mockImplementation(() => refreshedLots.promise);
    const argonBonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      { isLoadedPromise: Promise.resolve(), fetchMainchainRatesAtBlock: vi.fn() } as any,
      { load: vi.fn(async () => undefined), blockWatch, frames: [], earliestWithSpec: () => 0 } as any,
      { defaultArgonAddress: accountId } as any,
    );

    await argonBonds.load();
    expect(argonBonds.data.bondLots[0].cumulativeEarnings).toBe(2_000_000n);
    expect(argonBonds.data.historyCoveragePending).toBe(true);
    expect(argonBonds.getEarningsHistory(7).isComplete).toBe(true);
    const positions = new ArgonBondsFinancials(argonBonds).createFinancialPositions({
      bondLots: argonBonds.data.bondLots,
      historyRecords: argonBonds.data.bondHistory,
      dailyEarnings: argonBonds.data.dailyEarnings,
      completedFrame: 4,
      frameDates: new Map([[2, new Date('2026-07-01T12:00:00Z')]]),
    });
    const priorReturn = calculatePositionReturn(positions);
    expect(priorReturn.availability).toBe('available');
    expect(priorReturn.isStale).toBeUndefined();
    expect(priorReturn.percent).toBe(10);
    expect(Math.log1p(priorReturn.apy! / 100)).toBeCloseTo(Math.log(1.1) * 365);
    const initialRevision = argonBonds.data.financialRevision;
    eventsAt101.resolve([
      {
        event: { section: 'treasury', method: 'BondLotFlexibilityChanged', data: { bondLotId: 7, isFlexible: true } },
        phase: { type: 'ApplyExtrinsic', value: 1 },
      } as any,
    ]);

    await vi.waitFor(() => expect(getBondLots).toHaveBeenCalledTimes(2));
    expect(argonBonds.data.bondHistory[0]?.flexibilityHistory).toEqual([]);
    expect(argonBonds.data.financialRevision).toBe(initialRevision);
    refreshedLots.resolve([lot]);

    await vi.waitFor(async () => {
      expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 102 });
      expect(argonBonds.data.historyCoveragePending).toBe(false);
      expect(argonBonds.data.bondHistory[0]?.flexibilityHistory).toEqual([
        expect.objectContaining({ isFlexible: true, blockNumber: 101 }),
      ]);
    });

    const financialRevision = argonBonds.data.financialRevision;
    blockWatch.finalizedBlockHeader = { blockNumber: 103, blockHash: '0x103', frameId: 5 };
    expect(onFinalized).toBeDefined();
    onFinalized?.([{ blockNumber: 103 }]);
    expect(argonBonds.data.historyCoveragePending).toBe(false);
    eventsAt103.resolve([]);
    await vi.waitFor(async () => {
      expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 103 });
      expect(argonBonds.data.historyCoveragePending).toBe(false);
      expect(argonBonds.data.financialRevision).toBe(financialRevision);
    });

    blockWatch.getCurrentApi.mockRejectedValueOnce(new Error('offline'));
    blockWatch.finalizedBlockHeader = { blockNumber: 104, blockHash: '0x104', frameId: 5 };
    onFinalized?.([{ blockNumber: 104 }]);
    await vi.waitFor(() => expect(argonBonds.data.historyError).toContain('offline'));
    expect(argonBonds.data.bondHistory[0]?.flexibilityHistory).toHaveLength(1);

    // A user retry republishes the already-committed block without waiting for another finality event.
    await argonBonds.retryHistory();
    expect(argonBonds.data.historyError).toBeUndefined();
    expect(argonBonds.data.bondHistory[0]?.flexibilityHistory).toHaveLength(2);

    blockWatch.finalizedBlockHeader = { blockNumber: 105, blockHash: '0x105', frameId: 5 };
    onFinalized?.([{ blockNumber: 105 }]);
    await vi.waitFor(async () => {
      expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 105 });
      expect(argonBonds.data.historyError).toBeUndefined();
      expect(argonBonds.data.bondHistory[0]?.flexibilityHistory).toHaveLength(2);
    });
    // Indexed recovery must publish without waiting for every block in an old cursor gap.
    blockWatch.finalizedBlockHeader = { blockNumber: 190, blockHash: '0x190', frameId: 5 };
    onFinalized?.([{ blockNumber: 190 }]);
    await vi.waitFor(() =>
      expect(blockWatch.getEvents).toHaveBeenCalledWith(expect.objectContaining({ blockNumber: 106 })),
    );
    const replayStarted = createDeferred<void>(false);
    getBondLots.mockResolvedValue([lot]);
    const findActivity = vi.spyOn(indexerClient, 'findAddressActivity').mockResolvedValue({
      asOfBlock: 190,
      definitionVersion: ACCOUNT_ACTIVITY_DEFINITION_VERSION,
      coverage: { fromBlock: 0, toBlock: 190, gaps: [] },
      blocks: [90, 101, 104].map(blockNumber => ({
        blockNumber,
        blockHash: `0x${blockNumber}`,
        specVersion: 160,
        activityMask: AccountActivityKind.BondPosition,
      })),
    });
    const restore = restoreFinancialHistory({
      db,
      blockWatch: blockWatch as any,
      accountId,
      argonBonds,
      vaultHistory: {} as any,
      enabledDomains: ['bonds'],
      recoverMissingCheckpointsFor: ['bonds'],
      force: true,
      onProgress: () => replayStarted.resolve(),
    });
    void restore.catch(() => undefined);
    try {
      await replayStarted.promise;
      const purchasedAfterCutoff = BondLot.fromRuntime(8, { ...lotCodec, createdFrameId: 5 }, accountId);
      getBondLots.mockResolvedValue([lot, purchasedAfterCutoff]);
      await argonBonds.refreshBondLots({} as any);
      eventsAt106.resolve([]);
      await restore;
      await vi.waitFor(async () => {
        expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 190 });
        expect(argonBonds.data.bondHistory[0]).toMatchObject({
          purchaseBlockNumber: 90,
          flexibilityHistoryComplete: true,
        });
        expect(argonBonds.data.historyCoveragePending).toBe(false);
      });
      expect(argonBonds.data.bondLots.map(lot => lot.id)).toEqual([7, 8]);
      expect(await db.bondLotHistoryTable.fetchAll(accountId)).toHaveLength(1);
      expect(argonBonds.data.bondHistory[0].flexibilityHistory).toEqual([
        expect.objectContaining({ source: 'purchase', blockNumber: 90, isFlexible: true }),
        expect.objectContaining({ blockNumber: 101, isFlexible: true }),
        expect.objectContaining({ blockNumber: 104, isFlexible: false }),
      ]);
    } finally {
      eventsAt110.resolve([]);
      await restore.catch(() => undefined);
      findActivity.mockRestore();
      getBondLots.mockRestore();
    }
  });

  it.each(['never held', 'released before the gap', 'release only scheduled'] as const)(
    'uses confirmed bond lifetimes during long catch-up (%s)',
    async lifetime => {
      const db = await createTestDb();
      if (lifetime !== 'never held') {
        const lot = BondLot.fromRuntime(
          7,
          createRuntimeBondLot({
            owner: accountId,
            program: { Argonot: null },
            bonds: 10,
            createdFrameId: 1,
            releaseFrameId: 3,
            releaseReason: 'UserLiquidation',
            participatedFrames: 1,
            cumulativeEarnings: 1_000_000n,
          }),
          accountId,
        );
        if (lifetime === 'release only scheduled') {
          await db.bondLotHistoryTable.recordReleaseSchedule({ lot, blockNumber: 95, blockHash: '0x95' });
        } else {
          await db.bondLotHistoryTable.recordRelease({
            lot,
            parentBlockNumber: 94,
            parentBlockHash: '0x94',
            release: { frameId: 3, blockNumber: 95, blockHash: '0x95', blockTime: new Date('2026-07-01T00:00:00Z') },
          });
        }
      }
      const priorHistory = await db.bondLotHistoryTable.fetchAll(accountId);
      await db.syncStateTable.upsert(SyncStateKeys.BondHistory, { accountId, blockNumber: 100, blockHash: '0x100' });
      const findActivity = vi.spyOn(indexerClient, 'findAddressActivity').mockResolvedValue({
        asOfBlock: 500,
        definitionVersion: ACCOUNT_ACTIVITY_DEFINITION_VERSION,
        coverage: { fromBlock: 100, toBlock: 500, gaps: [] },
        blocks: [],
      });
      const getLots = vi.spyOn(TreasuryBonds, 'getBondLotsByAccount').mockResolvedValue([]);
      const blockWatch = {
        bestBlockHeader: { blockNumber: 500, blockHash: '0x500', frameId: 6 },
        finalizedBlockHeader: { blockNumber: 500, blockHash: '0x500', frameId: 6 },
        start: async () => undefined,
        events: { on: () => () => undefined },
        getHeader: vi.fn(async (blockNumber: number) => ({
          blockNumber,
          blockHash: `0x${blockNumber}`,
          parentHash: `0x${blockNumber - 1}`,
          isFinalized: true,
        })),
        getApi: async ({ blockNumber }: Pick<IBlockHeaderInfo, 'blockNumber'>) => {
          if (blockNumber !== 500) throw new Error('An unrelated payout snapshot was queried');
          return {};
        },
        getCurrentApi: async () => ({}),
        getEvents: vi.fn(async ({ blockNumber }: Pick<IBlockHeaderInfo, 'blockNumber'>) => {
          if (blockNumber === 500) return [];
          return [
            {
              event: {
                section: 'treasury',
                method: 'FrameEarningsDistributed',
                data: { frameId: blockNumber / 100 + 1, argonBondPoolDistributed: 1n },
              },
            },
          ];
        }),
      };
      const bonds = new ArgonBonds(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
        { isLoadedPromise: Promise.resolve(), fetchMainchainRatesAtBlock: vi.fn() },
        {
          load: async () => undefined,
          blockWatch,
          frames: [4, 5, 6].map(frameId => ({ frameId, firstBlockNumber: (frameId - 2) * 100 })),
        } as unknown as MiningFrames,
        { defaultArgonAddress: accountId } as WalletKeys,
      );
      try {
        await bonds.load();
        if (lifetime === 'release only scheduled') {
          await expect(bonds.retryHistory()).rejects.toThrow('An unrelated payout snapshot was queried');
          expect(bonds.data.historyCoveragePending).toBe(true);
          expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 100 });
          expect(await db.bondLotHistoryTable.fetchAll(accountId)).toEqual(priorHistory);
          return;
        }
        await bonds.retryHistory();
        expect(bonds.data.historyError).toBeUndefined();
        expect(bonds.data.historyCoveragePending).toBe(false);
        expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({
          blockNumber: 500,
          blockHash: '0x500',
        });
        expect(await db.bondLotHistoryTable.fetchAll(accountId)).toEqual(priorHistory);
        expect(bonds.data.bondHistory).toEqual(priorHistory);
        expect(await db.bondEarningsTable.fetchAll(accountId)).toEqual([]);
        expect(blockWatch.getHeader.mock.calls.map(([number]) => number)).toEqual([100, 500]);
        expect(blockWatch.getEvents.mock.calls.map(([block]) => block.blockNumber)).toEqual([500]);
      } finally {
        findActivity.mockRestore();
        getLots.mockRestore();
        await db.close();
      }
    },
  );

  it('retains indexed purchase, payouts and release when the entire bond lifetime happened while closed', async () => {
    const db = await createTestDb();
    await db.syncStateTable.upsert(SyncStateKeys.BondHistory, { accountId, blockNumber: 100, blockHash: '0x100' });
    const header = (blockNumber: number) => ({
      blockNumber,
      blockHash: `0x${blockNumber}`,
      parentHash: `0x${blockNumber - 1}`,
      blockTime: new Date('2026-07-01T00:00:00Z').getTime() + blockNumber * 1_000,
      frameId: blockNumber < 200 ? 3 : Math.floor(blockNumber / 100) + 3,
      isFinalized: true,
    });
    const lotAt = (blockNumber: number) => {
      if (blockNumber < 150 || blockNumber >= 350) return null;
      let participatedFrames = 0;
      let earnings = 0n;
      let lastFrameEarnings = null;
      let lastFrameEarningsFrameId = null;
      if (blockNumber >= 200) {
        participatedFrames = 1;
        earnings = 1_000_000n;
        lastFrameEarnings = 1_000_000n;
        lastFrameEarningsFrameId = 4;
      }
      if (blockNumber >= 300) {
        participatedFrames = 2;
        earnings = 3_000_000n;
        lastFrameEarnings = 2_000_000n;
        lastFrameEarningsFrameId = 5;
      }
      return createRuntimeBondLot({
        owner: accountId,
        program: { Argonot: null },
        bonds: 10,
        createdFrameId: 3,
        participatedFrames,
        cumulativeEarnings: earnings,
        lastFrameEarnings,
        lastFrameEarningsFrameId,
        ...(blockNumber >= 349 ? { releaseFrameId: 6, releaseReason: 'UserLiquidation' } : {}),
      });
    };
    const blockWatch = {
      bestBlockHeader: header(500),
      finalizedBlockHeader: header(500),
      start: async () => undefined,
      events: { on: () => () => undefined },
      getHeader: vi.fn(async (blockNumber: number) => header(blockNumber)),
      getParentHeader: async (block: IBlockHeaderInfo) => header(block.blockNumber - 1),
      getApi: async ({ blockNumber }: Pick<IBlockHeaderInfo, 'blockNumber'>) => ({
        query: {
          treasury: {
            bondLotIdsByAccount: { keys: async () => (lotAt(blockNumber) ? [{ args: [accountId, 7] }] : []) },
            bondLotById: Object.assign(async () => lotAt(blockNumber), {
              multi: async (ids: number[]) => ids.map(() => lotAt(blockNumber)),
            }),
            currentFrameVaultCapital: async () => null,
          },
        },
      }),
      getCurrentApi: async () => ({}),
      getEvents: async ({ blockNumber }: Pick<IBlockHeaderInfo, 'blockNumber'>) => {
        if (blockNumber === 150)
          return [
            {
              event: { section: 'treasury', method: 'BondLotPurchased', data: { accountId, bondLotId: 7 } },
              phase: { type: 'ApplyExtrinsic', value: 1 },
            },
          ];
        if (blockNumber === 350)
          return [
            {
              event: {
                section: 'treasury',
                method: 'BondLotReleased',
                data: { accountId, bondLotId: 7, amount: 10_000_000n },
              },
              phase: { type: 'Initialization' },
            },
          ];
        if ([200, 300, 400].includes(blockNumber))
          return [
            {
              event: {
                section: 'treasury',
                method: 'FrameEarningsDistributed',
                data: { frameId: blockNumber / 100 + 2, argonBondPoolDistributed: 1n },
              },
            },
          ];
        return [];
      },
    };
    const findActivity = vi.spyOn(indexerClient, 'findAddressActivity').mockResolvedValue({
      asOfBlock: 500,
      definitionVersion: ACCOUNT_ACTIVITY_DEFINITION_VERSION,
      coverage: { fromBlock: 100, toBlock: 500, gaps: [] },
      blocks: [150, 350].map(blockNumber => ({
        blockNumber,
        blockHash: `0x${blockNumber}`,
        specVersion: 160,
        activityMask: AccountActivityKind.BondPosition,
      })),
    });
    const getLots = vi.spyOn(TreasuryBonds, 'getBondLotsByAccount').mockResolvedValue([]);
    const bonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      { isLoadedPromise: Promise.resolve(), fetchMainchainRatesAtBlock: async () => ({ ARGNOT: 1_000_000n }) } as any,
      {
        load: async () => undefined,
        blockWatch,
        frames: [5, 6, 7].map(frameId => ({ frameId, firstBlockNumber: (frameId - 3) * 100 })),
      } as unknown as MiningFrames,
      { defaultArgonAddress: accountId } as WalletKeys,
    );
    try {
      await bonds.load();
      await bonds.retryHistory();
      expect(bonds.data.historyError).toBeUndefined();
      expect(bonds.data.historyCoveragePending).toBe(false);
      expect(bonds.data.bondLots).toEqual([]);
      expect(bonds.data.bondHistory).toMatchObject([
        {
          bondLotId: 7,
          purchaseBlockNumber: 150,
          releaseBlockNumber: 350,
          nativePrincipal: 10_000_000n,
          cumulativeEarningsMicrogons: 3_000_000n,
        },
      ]);
      expect(bonds.data.dailyEarnings.map(record => [record.frameId, record.earningsMicrogons])).toEqual([
        [4, 1_000_000n],
        [5, 2_000_000n],
      ]);
      expect(await db.bondEarningsTable.fetchAll(accountId)).toEqual(bonds.data.dailyEarnings);
      expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 500 });
    } finally {
      findActivity.mockRestore();
      getLots.mockRestore();
      await db.close();
    }
  });

  it.each(['Vault', 'Argonot'] as const)(
    'repairs a long %s earnings gap without losing verified APY',
    async programType => {
      const db = await createTestDb();
      const previousNetwork = NetworkConfig.networkName!;
      NetworkConfig.setNetwork('mainnet');
      const priorCodec = createRuntimeBondLot({
        owner: accountId,
        program:
          programType === 'Vault' ? { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } } : { Argonot: null },
        bonds: 10,
        createdFrameId: 2,
        participatedFrames: 1,
        lastFrameEarningsFrameId: 3,
        lastFrameEarnings: 1_000_000,
        cumulativeEarnings: 1_000_000,
        isFlexible: programType === 'Vault',
      });
      const prior = BondLot.fromRuntime(7, priorCodec, accountId);
      const currentCodec = {
        ...priorCodec,
        participatedFrames: 2,
        lastFrameEarningsFrameId: 4,
        lastFrameEarnings: 2_000_000n,
        cumulativeEarnings: 3_000_000n,
      };
      const current = BondLot.fromRuntime(7, currentCodec, accountId);
      await db.bondLotHistoryTable.recordObservation({
        lot: prior,
        blockNumber: 100,
        blockHash: '0x100',
        purchase: { blockTime: new Date('2026-07-01T12:00:00Z'), entryArgonotRateMicrogons: 1_000_000n },
      });
      await db.bondLotHistoryTable.confirmFlexibilityHistory(accountId);
      await db.bondLotHistoryTable.recordEarningsCoverage(accountId, 2, 3);
      await db.bondEarningsTable.upsert({
        accountId,
        programType,
        bondLotId: 7,
        frameId: 3,
        earningsMicrogons: 1_000_000n,
        earningsDestination: 'Owner',
        payoutBlockNumber: 100,
        payoutBlockHash: '0x100',
      });
      await db.syncStateTable.upsert(SyncStateKeys.BondHistory, { accountId, blockNumber: 100, blockHash: '0x100' });

      const indexRead = createDeferred<Awaited<ReturnType<typeof indexerClient.findAddressActivity>>>(false);
      const indexed = {
        asOfBlock: 500,
        definitionVersion: ACCOUNT_ACTIVITY_DEFINITION_VERSION,
        blocks: [],
        coverage: { fromBlock: 100, toBlock: 500, gaps: [] },
      };
      const findActivity = vi
        .spyOn(indexerClient, 'findAddressActivity')
        .mockImplementationOnce(() => indexRead.promise)
        .mockResolvedValue(indexed);
      const getLots = vi.spyOn(TreasuryBonds, 'getBondLotsByAccount').mockResolvedValue([current]);
      const blockWatch = {
        bestBlockHeader: {
          blockNumber: 500,
          blockHash: '0x500',
          frameId: 5,
          blockTime: new Date('2026-07-03T12:00:00Z').getTime(),
        },
        finalizedBlockHeader: { blockNumber: 500, blockHash: '0x500', frameId: 5 },
        start: async () => undefined,
        events: { on: () => () => undefined },
        getHeader: vi.fn(async (blockNumber: number) => ({
          blockNumber,
          blockHash: `0x${blockNumber}`,
          parentHash: `0x${blockNumber - 1}`,
          blockTime: new Date('2026-07-03T12:00:00Z').getTime(),
          isFinalized: true,
        })),
        getApi: async ({ blockNumber }: Pick<IBlockHeaderInfo, 'blockNumber'>) => ({
          query: {
            treasury: {
              bondLotIdsByAccount: { keys: async () => [{ args: [accountId, 7] }] },
              bondLotById: { multi: async () => [blockNumber >= 200 ? currentCodec : priorCodec] },
              currentFrameVaultCapital: async () => null,
            },
          },
        }),
        getCurrentApi: async () => ({}),
        getEvents: async ({ blockNumber }: Pick<IBlockHeaderInfo, 'blockNumber'>) => {
          if (blockNumber !== 200) return [];
          return [
            {
              event: {
                section: 'treasury',
                method: 'FrameEarningsDistributed',
                data: { frameId: 4, argonBondPoolDistributed: 1n },
              },
            },
          ];
        },
      };
      const bonds = new ArgonBonds(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
        { isLoadedPromise: Promise.resolve(), fetchMainchainRatesAtBlock: vi.fn() },
        {
          load: async () => undefined,
          blockWatch,
          frames: [
            { frameId: 2, firstBlockNumber: 150 },
            { frameId: 5, firstBlockNumber: 200 },
          ],
        } as unknown as MiningFrames,
        { defaultArgonAddress: accountId } as WalletKeys,
      );
      const financials = new ArgonBondsFinancials(bonds);
      const readReturn = () =>
        calculatePositionReturn(
          financials.createFinancialPositions({
            bondLots: bonds.data.bondLots,
            historyRecords: bonds.data.bondHistory,
            dailyEarnings: bonds.data.dailyEarnings,
            completedFrame: 4,
            liveArgonotRateMicrogons: 1_000_000n,
            frameDates: new Map([[2, new Date('2026-07-01T12:00:00Z')]]),
          }),
        );
      try {
        await bonds.load();
        expect(Math.log1p(readReturn().apy! / 100)).toBeCloseTo(Math.log(1.1) * 365);
        indexRead.resolve({
          ...indexed,
          coverage: { ...indexed.coverage, gaps: [{ fromBlock: 101, toBlock: 199, reason: 'unavailable' }] },
        });
        await vi.waitFor(() =>
          expect(bonds.data).toMatchObject({ historyError: expect.stringContaining('coverage gap') }),
        );
        expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 100 });
        expect(Math.log1p(readReturn().apy! / 100)).toBeCloseTo(Math.log(1.1) * 365);

        await bonds.retryHistory();
        expect(bonds.data.historyError).toBeUndefined();
        expect(bonds.data.historyCoveragePending).toBe(false);
        expect(await db.syncStateTable.get(SyncStateKeys.BondHistory)).toMatchObject({ blockNumber: 500 });
        expect((await db.bondLotHistoryTable.fetchAll(accountId))[0]).toMatchObject({
          cumulativeEarningsMicrogons: 3_000_000n,
          earningsHistoryThroughFrame: 4,
        });
        expect(readReturn().percent).toBe(30);
        expect(Math.log1p(readReturn().apy! / 100)).toBeCloseTo(Math.log(1.1 * 1.2) * (365 / 2));
        expect(blockWatch.getHeader.mock.calls.map(([blockNumber]) => blockNumber)).toEqual([100, 200, 199, 500]);
      } finally {
        indexRead.resolve(indexed);
        findActivity.mockRestore();
        getLots.mockRestore();
        NetworkConfig.setNetwork(previousNetwork);
        await db.close();
      }
    },
  );

  it('retains one bond investment through recovered pre-flexibility-name transitions', async () => {
    const db = await createTestDb();
    const lotCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
      bonds: 10,
      createdFrameId: 3,
      participatedFrames: 2,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 1_000_000n,
      cumulativeEarnings: 2_000_000n,
      isFlexible: true,
      releaseFrameId: null,
      releaseReason: null,
    });
    const block = {
      blockNumber: 110,
      blockHash: '0x110',
      blockTime: new Date('2026-07-02T12:00:00Z').getTime(),
      isFinalized: true,
    };
    const argonBonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      new Currency({ events: { on: vi.fn() } } as any),
      {
        blockWatch: {
          getApi: vi.fn(async () => ({
            runtimeVersion: { specVersion: registry.createType('u32', 160) },
            query: { treasury: { bondLotById: vi.fn(async () => lotCodec) } },
          })),
        },
      } as any,
      { defaultArgonAddress: accountId } as any,
    );
    const event = {
      event: {
        section: 'treasury',
        method: 'BondLotBackfillChanged',
        data: { vaultId: 4, bondLotId: 7, isBackfill: true },
      },
      phase: { type: 'ApplyExtrinsic', value: 2 },
    } as any;

    await argonBonds.importHistoryBlock(block as any, [event]);
    await argonBonds.importHistoryBlock(block as any, [event]);
    expect(await db.bondLotHistoryTable.fetchAll(accountId)).toEqual([]);
    await argonBonds.publishRecoveredHistory();

    const history = await db.bondLotHistoryTable.fetchAll(accountId);
    const transitions = history[0]?.flexibilityHistory;
    expect(transitions).toEqual([
      expect.objectContaining({
        isFlexible: true,
        source: 'flexibility-change',
        blockNumber: 110,
        blockTime: new Date(block.blockTime),
      }),
    ]);
    const positions = new ArgonBondsFinancials(argonBonds).createFinancialPositions({
      bondLots: [BondLot.fromRuntime(7, lotCodec, accountId)],
      historyRecords: history,
      frameDates: new Map([[3, new Date('2026-07-01T12:00:00Z')]]),
    });
    expect(positions).toEqual([
      expect.objectContaining({
        lifecycle: 'active',
        startedAt: new Date('2026-07-01T12:00:00Z'),
        investedCost: 10_000_000n,
        paidIncome: 2_000_000n,
      }),
    ]);
    expect(calculatePositionReturn(positions)).toMatchObject({
      availability: 'unavailable',
      paidIncome: 2_000_000n,
    });
  });

  it('retains each flexibility change when a lot changes repeatedly in one extrinsic', async () => {
    const db = await createTestDb();
    const lotCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
      bonds: 10,
      createdFrameId: 3,
      participatedFrames: 0,
      lastFrameEarningsFrameId: null,
      lastFrameEarnings: null,
      cumulativeEarnings: 0,
      isFlexible: true,
      releaseFrameId: null,
      releaseReason: null,
    });
    const block = {
      blockNumber: 110,
      blockHash: '0x110',
      blockTime: new Date('2026-07-02T12:00:00Z').getTime(),
      isFinalized: true,
    };
    const argonBonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      new Currency({ events: { on: vi.fn() } } as any),
      {
        blockWatch: {
          getApi: vi.fn(async () => ({
            runtimeVersion: { specVersion: registry.createType('u32', 160) },
            query: { treasury: { bondLotById: vi.fn(async () => lotCodec) } },
          })),
        },
      } as any,
      { defaultArgonAddress: accountId } as any,
    );
    await argonBonds.importHistoryBlock(block as any, [
      {
        event: { section: 'treasury', method: 'BondLotFlexibilityChanged', data: { bondLotId: 7, isFlexible: true } },
        phase: { type: 'ApplyExtrinsic', value: 2 },
      } as any,
      {
        event: { section: 'treasury', method: 'BondLotFlexibilityChanged', data: { bondLotId: 7, isFlexible: false } },
        phase: { type: 'ApplyExtrinsic', value: 2 },
      } as any,
      {
        event: { section: 'treasury', method: 'BondLotFlexibilityChanged', data: { bondLotId: 7, isFlexible: true } },
        phase: { type: 'ApplyExtrinsic', value: 2 },
      } as any,
    ]);
    expect(await db.bondLotHistoryTable.fetchAll(accountId)).toEqual([]);
    await argonBonds.publishRecoveredHistory();

    const [history] = await db.bondLotHistoryTable.fetchAll(accountId);
    expect(history.flexibilityHistory).toEqual([
      expect.objectContaining({ isFlexible: true, extrinsicIndex: 2, eventIndex: 0 }),
      expect.objectContaining({ isFlexible: false, extrinsicIndex: 2, eventIndex: 1 }),
      expect.objectContaining({ isFlexible: true, extrinsicIndex: 2, eventIndex: 2 }),
    ]);
    expect(history.flexibilityHistoryComplete).toBe(true);
  });

  // Fixed metadata fixtures represent stored formats, not a growing list of runtime releases.
  it.each([
    { format: 'ordinary lots without flexibility', metadataSpec: 156, backfillSetter: false, changes: [] },
    {
      format: 'backfill flag and repeated setters',
      metadataSpec: 157,
      backfillSetter: true,
      changes: [true, false, true],
    },
    { format: 'flexibility flag without setters', metadataSpec: 158, backfillSetter: false, changes: [] },
    {
      format: 'flexibility flag and repeated setters',
      metadataSpec: 158,
      backfillSetter: false,
      changes: [true, false],
    },
    { format: 'frozen lot terms', metadataSpec: 160, backfillSetter: false, changes: [true] },
  ])(
    'keeps cursor and recovered purchase history equal for $format',
    async ({ metadataSpec, backfillSetter, changes }) => {
      const liveDb = await createTestDb();
      const recoveredDb = await createTestDb();
      const block: IBlockHeaderInfo = {
        blockNumber: 100,
        blockHash: '0x100',
        parentHash: '0x99',
        blockTime: new Date('2026-07-02T12:00:00Z').getTime(),
        isFinalized: true,
        author: accountId,
        tick: 100,
        frameId: 3,
      };
      const { isFlexible: _, ...ordinaryLot } = createRuntimeBondLot({
        owner: accountId,
        program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
        bonds: 10,
        createdFrameId: 3,
        participatedFrames: 0,
        lastFrameEarningsFrameId: null,
        lastFrameEarnings: null,
        cumulativeEarnings: 0,
        isFlexible: false,
        releaseFrameId: null,
        releaseReason: null,
      });
      // The first setter enables flexibility; storage contains the final state of the block.
      const finalFlexibility = changes.at(-1) ?? false;
      const source = new TypeRegistry();
      source.setMetadata(
        new Metadata(
          source,
          Object.entries(getBundledMetadata()).find(([key]) => key.endsWith(`-${metadataSpec}`))![1],
        ),
      );
      const storedLot = toPlain(
        source.createType('PalletTreasuryBondLot', {
          ...ordinaryLot,
          program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
          isBackfill: finalFlexibility,
          isFlexible: finalFlexibility,
          lockedFrameTerms: null,
        }),
      ) as NonNullable<HistoricalQueryRecord<'treasury', 'bondLotById'>>;
      const purchasedLot = { ...storedLot, isBackfill: false, isFlexible: false };
      const events: RuntimeSystemEventRecord[] = [
        {
          event: {
            section: 'treasury',
            method: 'BondLotPurchased',
            data: { accountId, bondLotId: 7, bonds: 10, programId: { type: 'Vault', value: { vaultId: 4 } } },
          },
          phase: { type: 'ApplyExtrinsic', value: 2 },
          topics: [],
        },
        ...changes.map((isFlexible): RuntimeSystemEventRecord => {
          let event: RuntimeSystemEventRecord['event'];
          if (backfillSetter) {
            event = {
              section: 'treasury',
              method: 'BondLotBackfillChanged',
              data: { vaultId: 4, bondLotId: 7, isBackfill: isFlexible },
            };
          } else {
            event = {
              section: 'treasury',
              method: 'BondLotFlexibilityChanged',
              data: { vaultId: 4, bondLotId: 7, isFlexible },
            };
          }
          return { event, phase: { type: 'ApplyExtrinsic', value: 2 }, topics: [] };
        }),
      ];
      let currentLot = toPlain(
        registry.createType('PalletTreasuryBondLot', {
          ...ordinaryLot,
          program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
          isFlexible: finalFlexibility,
          lockedFrameTerms: null,
        }),
      ) as NonNullable<LiveQueryRecord<'treasury', 'bondLotById'>>;
      const api = {
        query: {
          treasury: {
            bondLotIdsByAccount: { keys: async () => [{ args: [accountId, 7] }] },
            bondLotById: Object.assign(async () => currentLot, { multi: async () => [currentLot] }),
          },
        },
      };
      const miningFrames = {
        load: async () => undefined,
        blockWatch: {
          bestBlockHeader: { ...block, blockNumber: 102, blockHash: '0x102' },
          finalizedBlockHeader: { ...block, blockNumber: 102, blockHash: '0x102' },
          start: async () => undefined,
          events: { on: () => () => undefined },
          getHeader: async (height: number) => ({
            ...block,
            blockNumber: height,
            blockHash: `0x${height}`,
            parentHash: `0x${height - 1}`,
          }),
          getApi: async (header: IBlockHeaderInfo) => {
            if (header.blockNumber >= 102) return api;
            const lot = header.blockNumber === 100 ? purchasedLot : storedLot;
            return {
              ...api,
              query: {
                treasury: {
                  ...api.query.treasury,
                  bondLotById: Object.assign(async () => lot, { multi: async () => [lot] }),
                },
              },
            };
          },
          getCurrentApi: async () => api,
          getEvents: async (header: IBlockHeaderInfo) => {
            if (header.blockNumber === 100) return events.slice(0, 1);
            if (header.blockNumber === 101) return events.slice(1);
            return [];
          },
        },
      } as unknown as MiningFrames;
      const currency = new Currency({ events: { on: vi.fn() } } as any);
      currency.isLoadedPromise = Promise.resolve();
      const createBonds = (db: typeof liveDb) =>
        new ArgonBonds(
          Promise.resolve(db),
          { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
          currency,
          miningFrames,
          { defaultArgonAddress: accountId } as any,
        );
      await liveDb.syncStateTable.upsert(SyncStateKeys.BondHistory, {
        accountId,
        blockNumber: 99,
        blockHash: '0x99',
      });
      const live = createBonds(liveDb);
      await live.load();
      await live.recordFinalizedTransaction(102);
      await recoveredDb.syncStateTable.upsert(SyncStateKeys.BondHistory, {
        accountId,
        blockNumber: 102,
        blockHash: '0x102',
      });
      const recovered = createBonds(recoveredDb);
      await recovered.load();
      const revisionBeforeRecovery = recovered.data.financialRevision;
      await recovered.importHistoryBlock(block, events.slice(0, 1));
      await recovered.importHistoryBlock({ ...block, blockNumber: 101, blockHash: '0x101' }, events.slice(1));
      expect(await recoveredDb.bondLotHistoryTable.fetchAll(accountId)).toEqual(recovered.data.bondHistory);
      expect(recovered.data.bondHistory[0]?.purchaseBlockNumber).toBeUndefined();
      expect(recovered.data.bondLots).toEqual(live.data.bondLots);
      await recovered.publishRecoveredHistory();
      expect(recovered.data.financialRevision).toBeGreaterThan(revisionBeforeRecovery);

      const [liveHistory] = await liveDb.bondLotHistoryTable.fetchAll(accountId);
      const [recoveredHistory] = await recoveredDb.bondLotHistoryTable.fetchAll(accountId);
      const { createdAt: _liveCreated, updatedAt: _liveUpdated, ...liveRecord } = liveHistory;
      const { createdAt: _recoveredCreated, updatedAt: _recoveredUpdated, ...recoveredRecord } = recoveredHistory;
      expect(liveRecord).toEqual(recoveredRecord);
      expect(liveHistory).toMatchObject({
        nativePrincipal: 10_000_000n,
        purchaseBlockNumber: 100,
        purchaseExtrinsicIndex: 2,
        flexibilityHistoryComplete: true,
        flexibilityHistory: changes.map((isFlexible, index) => ({
          isFlexible,
          source: 'flexibility-change',
          eventIndex: index,
        })),
      });
      expect(live.getEarningsHistory(7)).toMatchObject({ lifetimeEarnings: 0n, isComplete: true });
      expect(recovered.getEarningsHistory(7)).toMatchObject({ lifetimeEarnings: 0n, isComplete: true });
      const positions = new ArgonBondsFinancials(live).createFinancialPositions({
        bondLots: live.data.bondLots,
        historyRecords: live.data.bondHistory,
        completedFrame: block.frameId! - 1,
        frameDates: new Map([[3, new Date(block.blockTime)]]),
      });
      expect(positions).toEqual(
        new ArgonBondsFinancials(recovered).createFinancialPositions({
          bondLots: recovered.data.bondLots,
          historyRecords: recovered.data.bondHistory,
          completedFrame: block.frameId! - 1,
          frameDates: new Map([[3, new Date(block.blockTime)]]),
        }),
      );
      expect(positions.at(-1)).toMatchObject({
        lifecycle: 'active',
        investedCost: 10_000_000n,
        paidIncome: 0n,
        returnIsComplete: true,
        startedAt: new Date(block.blockTime),
      });

      expect(positions).toHaveLength(1);
      if (changes.includes(true)) {
        const [purchaseFrame] = new ArgonBondsFinancials(live).createFinancialPositions({
          bondLots: live.data.bondLots,
          historyRecords: live.data.bondHistory,
          completedFrame: block.frameId!,
          frameDates: new Map([[3, new Date(block.blockTime)]]),
        });
        expect(purchaseFrame.returnIsComplete).toBe(true);

        const [missingPayout] = new ArgonBondsFinancials(live).createFinancialPositions({
          bondLots: live.data.bondLots,
          historyRecords: live.data.bondHistory,
          completedFrame: block.frameId! + 1,
          frameDates: new Map([[3, new Date(block.blockTime)]]),
        });
        expect(missingPayout.returnIsComplete).toBe(false);
      }

      const restarted = createBonds(liveDb);
      await restarted.load();
      await restarted.recordFinalizedTransaction(102);
      expect(restarted.data.bondHistory).toEqual([{ ...liveHistory, updatedAt: expect.any(Date) }]);
      expect(restarted.getEarningsHistory(7)).toMatchObject({ lifetimeEarnings: 0n, isComplete: true });
      currentLot = {
        ...currentLot,
        cumulativeEarnings: 1_000_000n,
        participatedFrames: 1,
        lastFrameEarningsFrameId: 4,
        lastFrameEarnings: 1_000_000n,
      };
      await restarted.refreshBondLots(await miningFrames.blockWatch.getCurrentApi());
      const newerLot = BondLot.fromRuntime(
        7,
        {
          ...currentLot,
          isFlexible: currentLot.isFlexible ?? ('isBackfill' in currentLot ? (currentLot.isBackfill ?? false) : false),
        },
        accountId,
      );
      const revisionBeforeBackfill = restarted.data.financialRevision;
      await restarted.importHistoryBlock(block, events.slice(0, 1));
      await restarted.importHistoryBlock({ ...block, blockNumber: 101, blockHash: '0x101' }, events.slice(1));
      await restarted.publishRecoveredHistory();
      expect(restarted.data.bondHistory[0]?.flexibilityHistory).toEqual(liveHistory.flexibilityHistory);
      expect(restarted.data.bondLots).toEqual([newerLot]);
      expect(restarted.data.financialRevision).toBeGreaterThan(revisionBeforeBackfill);
      expect(restarted.needsHistoryRepair).toBe(false);
      expect(restarted.data.historyCoveragePending).toBe(false);
    },
  );

  it('recovers a finalized purchase after local reconciliation fails and the app restarts', async () => {
    const db = await createTestDb();
    const lotCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
      bonds: 10,
      createdFrameId: 3,
      participatedFrames: 0,
      lastFrameEarningsFrameId: null,
      lastFrameEarnings: null,
      cumulativeEarnings: 0,
      isFlexible: false,
      releaseFrameId: null,
      releaseReason: null,
    });
    const lot = BondLot.fromRuntime(7, lotCodec, accountId);
    let failedReads = 4;
    const blockWatch = {
      bestBlockHeader: { blockNumber: 100, blockHash: '0x100', frameId: 4 },
      finalizedBlockHeader: { blockNumber: 100, blockHash: '0x100', frameId: 4 },
      start: vi.fn(async () => undefined),
      events: { on: vi.fn(() => () => undefined) },
      getHeader: vi.fn(async (blockNumber: number) => ({
        blockNumber,
        blockHash: `0x${blockNumber}`,
        parentHash: `0x${blockNumber - 1}`,
        blockTime: new Date('2026-07-02T12:00:00Z').getTime(),
        isFinalized: true,
      })),
      getApi: vi.fn(async () => ({
        runtimeVersion: { specVersion: registry.createType('u32', 160) },
        query: { treasury: { bondLotById: vi.fn(async () => lotCodec) } },
      })),
      getCurrentApi: vi.fn(async () => ({})),
      getEvents: vi.fn(async ({ blockNumber }: { blockNumber: number }) => {
        if (blockNumber !== 99) return [];
        if (failedReads-- > 0) throw new Error('archive temporarily unavailable');
        return [
          {
            event: { section: 'treasury', method: 'BondLotPurchased', data: { accountId, bondLotId: 7 } },
            phase: { type: 'ApplyExtrinsic', value: 2 },
          },
        ];
      }),
    };
    const createBonds = () =>
      new ArgonBonds(
        Promise.resolve(db),
        { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
        { isLoadedPromise: Promise.resolve(), fetchMainchainRatesAtBlock: vi.fn() } as any,
        { load: vi.fn(async () => undefined), blockWatch } as any,
        { defaultArgonAddress: accountId } as any,
      );
    const getBondLots = vi.spyOn(TreasuryBonds, 'getBondLotsByAccount').mockResolvedValue([lot]);
    const first = createBonds();
    await first.load();
    await vi.waitFor(() => expect(first.data.historyError).toContain('archive temporarily unavailable'));
    expect(first.data.bondHistory[0]?.purchaseBlockNumber).toBeUndefined();

    const finalized = createDeferred<void>(false);
    const tracker = {
      ensureStoredEvents: vi.fn(async () => {
        throw new Error('receipt temporarily unavailable');
      }),
    };
    new BondBuy(first, { defaultArgonAddress: accountId } as any, tracker as any).resume({
      hasPendingPostProcessing: false,
      createPostProcessor: () => finalized,
      tx: { accountAddress: accountId, blockHeight: 99, status: TransactionStatus.InBlock },
      txResult: { waitForFinalizedBlock: Promise.resolve() },
    } as any);
    await expect(finalized.promise).resolves.toBeUndefined();
    expect((await db.syncStateTable.get(SyncStateKeys.BondHistory))?.blockNumber).toBe(98);

    const restarted = createBonds();
    await restarted.load();
    await vi.waitFor(() => expect(restarted.data.historyError).toContain('archive temporarily unavailable'));
    const revisionBeforeReceipt = restarted.data.financialRevision;
    const receiptProcessed = createDeferred<void>(false);
    new BondBuy(
      restarted,
      { defaultArgonAddress: accountId } as any,
      { ensureStoredEvents: vi.fn(async () => undefined) } as any,
    ).resume({
      hasPendingPostProcessing: false,
      createPostProcessor: () => receiptProcessed,
      tx: { accountAddress: accountId, blockHeight: 99, status: TransactionStatus.InBlock },
      txResult: {
        waitForFinalizedBlock: Promise.resolve(),
        events: [{ section: 'treasury', method: 'BondLotPurchased', data: { accountId, bondLotId: 7 } }],
      },
    } as any);
    await expect(receiptProcessed.promise).resolves.toBeUndefined();
    expect(restarted.data.bondHistory[0]?.purchaseBlockNumber).toBe(99);
    expect(restarted.data.financialRevision).toBeGreaterThan(revisionBeforeReceipt);
    await vi.waitFor(() => expect(failedReads).toBe(0));

    const afterAnotherRestart = createBonds();
    await afterAnotherRestart.load();
    await vi.waitFor(async () => {
      expect((await db.syncStateTable.get(SyncStateKeys.BondHistory))?.blockNumber).toBe(100);
      expect(afterAnotherRestart.data.bondHistory[0]?.purchaseBlockNumber).toBe(99);
    });
    expect(await db.bondLotHistoryTable.fetchAll(accountId)).toHaveLength(1);
    expect(afterAnotherRestart.data.historyError).toBeUndefined();
    getBondLots.mockRestore();
  });

  it('replays a release schedule without overwriting later observed earnings', async () => {
    const db = await createTestDb();
    const activeCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 10,
      createdFrameId: 3,
      participatedFrames: 2,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 1_000_000n,
      cumulativeEarnings: 2_000_000n,
      releaseFrameId: null,
      releaseReason: null,
    });
    const releasingCodec = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 10,
      createdFrameId: 3,
      participatedFrames: 2,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 1_000_000n,
      cumulativeEarnings: 2_000_000n,
      releaseFrameId: 7,
      releaseReason: 'UserLiquidation',
    });
    const activeLot = BondLot.fromRuntime(7, activeCodec, accountId);
    await db.bondLotHistoryTable.recordObservation({
      lot: activeLot,
      blockNumber: 90,
      blockHash: '0x90',
    });
    const block = {
      blockNumber: 100,
      blockHash: '0x100',
      blockTime: new Date('2026-07-01T12:00:00Z').getTime(),
      isFinalized: true,
    };
    const bonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      new Currency({ events: { on: vi.fn() } } as any),
      {
        blockWatch: {
          getApi: vi.fn(async () => ({
            runtimeVersion: { specVersion: registry.createType('u32', 160) },
            query: { treasury: { bondLotById: vi.fn(async () => releasingCodec) } },
          })),
        },
      } as any,
      { defaultArgonAddress: accountId } as any,
    );
    const events = [
      {
        event: {
          section: 'treasury',
          method: 'BondLotReleaseScheduled',
          data: { accountId, bondLotId: 7 },
        },
        phase: { type: 'ApplyExtrinsic', value: 2 },
      },
    ] as any;

    await bonds.importHistoryBlock(block as any, events);
    await bonds.publishRecoveredHistory();
    expect((await db.bondLotHistoryTable.fetchAll(accountId))[0]).toMatchObject({
      releaseFrame: 7,
      releaseReason: 'UserLiquidation',
    });

    const laterLot = BondLot.fromRuntime(
      7,
      createRuntimeBondLot({
        owner: accountId,
        program: { Argonot: null },
        bonds: 10,
        createdFrameId: 3,
        participatedFrames: 3,
        lastFrameEarningsFrameId: 5,
        lastFrameEarnings: 2_000_000n,
        cumulativeEarnings: 4_000_000n,
        releaseFrameId: 7,
        releaseReason: 'UserLiquidation',
      }),
      accountId,
    );
    await db.bondLotHistoryTable.recordObservation({ lot: laterLot, blockNumber: 150, blockHash: '0x150' });
    await bonds.importHistoryBlock(block as any, events);
    await bonds.publishRecoveredHistory();
    expect((await db.bondLotHistoryTable.fetchAll(accountId))[0]).toMatchObject({
      releaseFrame: 7,
      releaseReason: 'UserLiquidation',
      cumulativeEarningsMicrogons: 4_000_000n,
    });
  });

  it('rejects bond positions when Treasury holds do not match their principal', async () => {
    const lot = createRuntimeBondLot({
      owner: accountId,
      program: { Vault: { vaultId: 4, sharingPercent: 0, bonusPercent: 0 } },
      bonds: 10,
      createdFrameId: 3,
      participatedFrames: 0,
      lastFrameEarningsFrameId: null,
      lastFrameEarnings: null,
      cumulativeEarnings: 0,
      releaseFrameId: null,
      releaseReason: null,
    });
    const currency = new Currency({ events: { on: vi.fn() } } as any);
    const argonBonds = new ArgonBonds(
      Promise.resolve({} as any),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      currency,
      { getFrameDate: () => new Date('2026-07-01T00:00:00Z') } as any,
      { defaultArgonAddress: accountId } as any,
    );
    argonBonds.data.bondLots = [BondLot.fromRuntime(7, lot, accountId)];
    argonBonds.data.isLoaded = true;
    const getOwnBondLots = vi.spyOn(argonBonds, 'getOwnBondLots');
    const account = {
      address: accountId,
      wallet: { address: accountId } as WalletForArgon,
      availableMicrogons: 10_000_000n,
      reservedMicrogons: 0n,
      availableMicronots: 0n,
      reservedMicronots: 0n,
      microgonHolds: [
        {
          id: { type: 'Treasury' },
          amount: 9_000_000n,
        },
      ],
      micronotHolds: [],
    };

    await expect(
      new ArgonBondsFinancials(argonBonds).loadPositions({
        account: account as any,
      }),
    ).rejects.toThrow(`ARGN Treasury holds do not match live bond principal for ${accountId}`);
    expect(getOwnBondLots).not.toHaveBeenCalled();
  });

  it('requires release evidence before removing overdue stakes from the balance sheet', async () => {
    const db = await createTestDb();
    const activeLot = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 20,
      createdFrameId: 4,
      participatedFrames: 2,
      lastFrameEarningsFrameId: 5,
      lastFrameEarnings: 1_000_000n,
      cumulativeEarnings: 2_000_000n,
      releaseFrameId: null,
      releaseReason: null,
    });
    const releasedLot = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 25,
      createdFrameId: 3,
      participatedFrames: 2,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 1_000_000n,
      cumulativeEarnings: 2_000_000n,
      releaseFrameId: 6,
      releaseReason: 'UserLiquidation',
    });
    const releasingLot = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 30,
      createdFrameId: 5,
      participatedFrames: 1,
      lastFrameEarningsFrameId: 6,
      lastFrameEarnings: 1_000_000n,
      cumulativeEarnings: 1_000_000n,
      releaseFrameId: 8,
      releaseReason: 'UserLiquidation',
    });
    const argonBonds = new ArgonBonds(
      Promise.resolve(db),
      { isLoadedPromise: Promise.resolve(), upstreamOperator: undefined },
      new Currency({ events: { on: vi.fn() } } as any),
      {
        blockWatch: { finalizedBlockHeader: { frameId: 7 } },
        getFrameDate: () => new Date('2026-07-01T00:00:00Z'),
      } as any,
      { defaultArgonAddress: accountId } as any,
    );
    argonBonds.data.currentFrameId = 7;
    argonBonds.data.bondLots = [
      BondLot.fromRuntime(8, activeLot, accountId),
      BondLot.fromRuntime(9, releasedLot, accountId),
      BondLot.fromRuntime(10, releasingLot, accountId),
    ];
    argonBonds.data.isLoaded = true;

    const missingHoldAccount = {
      address: accountId,
      wallet: { address: accountId } as WalletForArgon,
      availableMicrogons: 0n,
      reservedMicrogons: 0n,
      availableMicronots: 25_000_000n,
      reservedMicronots: 0n,
      microgonHolds: [],
      micronotHolds: [{ id: { type: 'Treasury' }, amount: 50_000_000n }],
    } as any;
    await expect(new ArgonBondsFinancials(argonBonds).loadPositions({ account: missingHoldAccount })).rejects.toThrow(
      'an overdue release has no verified close event or hold transition',
    );

    const failedReleasePositions = await new ArgonBondsFinancials(argonBonds).loadPositions({
      account: {
        address: accountId,
        wallet: { address: accountId } as WalletForArgon,
        availableMicrogons: 0n,
        reservedMicrogons: 0n,
        availableMicronots: 0n,
        reservedMicronots: 0n,
        microgonHolds: [],
        micronotHolds: [{ id: { type: 'Treasury' }, amount: 75_000_000n }],
      } as any,
    });
    expect(failedReleasePositions).toEqual([
      expect.objectContaining({ id: `bond:${accountId}:argonot:8`, lifecycle: 'active' }),
      expect.objectContaining({ id: `bond:${accountId}:argonot:9`, lifecycle: 'releasing' }),
      expect.objectContaining({ id: `bond:${accountId}:argonot:10`, lifecycle: 'releasing' }),
    ]);

    const ghost = argonBonds.data.bondLots.find(lot => lot.id === 9)!;
    await db.bondLotHistoryTable.recordObservation({
      lot: ghost,
      blockNumber: 100,
      blockHash: '0x100',
      purchase: {
        blockTime: new Date('2026-07-01T00:00:00Z'),
        entryArgonotRateMicrogons: 1_000_000n,
      },
    });
    await db.bondLotHistoryTable.recordRelease({
      lot: ghost,
      parentBlockNumber: 109,
      parentBlockHash: '0x109',
      release: {
        blockNumber: 110,
        blockHash: '0x110',
        blockTime: new Date('2026-07-02T00:00:00Z'),
        closingArgonotRateMicrogons: 1_000_000n,
      },
    });
    await argonBonds.refreshHistory();
    expect(argonBonds.data.bondLots.map(lot => lot.id)).toEqual([8, 10]);

    const positions = await new ArgonBondsFinancials(argonBonds).loadPositions({ account: missingHoldAccount });
    expect(positions).toEqual([
      expect.objectContaining({ id: `bond:${accountId}:argonot:8`, lifecycle: 'active' }),
      expect.objectContaining({ id: `bond:${accountId}:argonot:10`, lifecycle: 'releasing' }),
      expect.objectContaining({ id: `bond:${accountId}:argonot:9`, lifecycle: 'completed' }),
    ]);

    const secondOverdueLot = createRuntimeBondLot({
      owner: accountId,
      program: { Argonot: null },
      bonds: 35,
      createdFrameId: 3,
      participatedFrames: 2,
      lastFrameEarningsFrameId: 4,
      lastFrameEarnings: 1_000_000n,
      cumulativeEarnings: 2_000_000n,
      releaseFrameId: 6,
      releaseReason: 'UserLiquidation',
    });
    argonBonds.data.bondLots.push(BondLot.fromRuntime(11, secondOverdueLot, accountId));
    const heldAccount = {
      ...missingHoldAccount,
      micronotHolds: [{ id: { type: 'Treasury' }, amount: 85_000_000n }],
    };
    const heldPositions = await new ArgonBondsFinancials(argonBonds).loadPositions({ account: heldAccount });
    expect(heldPositions).toContainEqual(
      expect.objectContaining({ id: `bond:${accountId}:argonot:11`, lifecycle: 'releasing' }),
    );
    await expect(new ArgonBondsFinancials(argonBonds).loadPositions({ account: missingHoldAccount })).rejects.toThrow(
      'an overdue release has no verified close event or hold transition',
    );
  });
});

function createRuntimeBondLot(value: unknown): NonNullable<LiveQueryRecord<'treasury', 'bondLotById'>> {
  return toPlain(registry.createType('PalletTreasuryBondLot', value)) as NonNullable<
    LiveQueryRecord<'treasury', 'bondLotById'>
  >;
}
