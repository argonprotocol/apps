import * as Vue from 'vue';
import { defineStore } from 'pinia';
import BigNumber from 'bignumber.js';
import {
  bigIntMax,
  bigIntMin,
  bigNumberToBigInt,
  BondLot,
  percentOf,
  type IBitcoinLock,
} from '@argonprotocol/apps-core';
import type { PriceIndex } from '@argonprotocol/mainchain';
import type { IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import { getMyVault, getVaults } from './vaults.ts';
import { getArgonBonds } from './argonBonds.ts';
import { getCurrency } from './currency.ts';
import { UnitOfMeasurement } from '../lib/Currency.ts';
import { getCappedPercent } from '../lib/Utils.ts';
import { BitcoinLiquid } from '../lib/BitcoinLiquid.ts';

export type IVaultStabilizationAsset = { id: string; ownerAccount?: string } & (
  | { kind: 'argonot'; micronots: bigint }
  | { kind: 'bond'; bondLot: BondLot }
  | { kind: 'liquid'; lock: IBitcoinLockRecord | IBitcoinLock }
);

export const useVaultingAssetBreakdown = defineStore('vaultingAssetBreakdown', () => {
  const myVault = getMyVault();
  const argonBonds = getArgonBonds();
  const vaults = getVaults();
  const currency = getCurrency();

  // Security

  const securityMicrogons = Vue.computed(() => {
    return myVault.createdVault?.securitization ?? 0n;
  });

  const securityMicrogonsPending = Vue.computed(() => {
    return myVault.createdVault?.securitizationPendingActivation ?? 0n;
  });

  const securityMicrogonsActivated = Vue.computed<bigint>(() => {
    return myVault.createdVault?.activatedSecuritization() ?? 0n;
  });

  const flexibleBitcoinDisplacementPercent = Vue.computed(() =>
    myVault.createdVault?.flexibleSecuritizationDisplacementPercent(),
  );

  const bitcoinLockedValueMicrogons = Vue.computed(() => {
    const vault = myVault.createdVault;
    if (!vault) return;
    const price = currency.priceIndex;
    if (!price.btcUsdPrice?.gt(0) || !price.argonUsdTargetPrice?.gt(0)) return;

    return currency.convertSatToMicrogon(vault.totalSatoshis);
  });

  const bitcoinRequiredSecuritizationMicrogons = Vue.computed(() => {
    const vault = myVault.createdVault;
    if (!vault) return;
    if (vault.totalSatoshis === 0n) return 0n;
    const price = currency.priceIndex;
    if (!price.btcUsdPrice?.gt(0) || !price.argonUsdPrice?.gt(0)) return;

    return price.getSatoshiPriceInMarketMicrogons(vault.totalSatoshis);
  });

  const bitcoinAwaitingSecuritizationMicrogons = Vue.computed(() => {
    const vault = myVault.createdVault;
    if (!vault) return;
    const uncoveredSatoshis = bigIntMax(0n, vault.totalSatoshis - vault.securitizedSatoshis);
    if (uncoveredSatoshis === 0n) return 0n;
    const price = currency.priceIndex;
    if (!price.btcUsdPrice?.gt(0) || !price.argonUsdPrice?.gt(0)) return;
    return bigNumberToBigInt(
      BigNumber(price.getSatoshiPriceInMarketMicrogons(uncoveredSatoshis)).times(vault.securitizationRatio ?? 1),
      true,
    );
  });

  const securitizationUsage = Vue.computed(() => {
    const vault = myVault.createdVault;
    const bitcoinAwaiting = bitcoinAwaitingSecuritizationMicrogons.value;
    if (!vault || bitcoinAwaiting === undefined) return;

    const totalMicrogons = securityMicrogons.value;
    const lockedMicrogons = bigIntMin(vault.securitizationLocked, totalMicrogons);
    const awaitingMicrogons = bigIntMin(bitcoinAwaiting, totalMicrogons - lockedMicrogons);
    const availableMicrogons = totalMicrogons - lockedMicrogons - awaitingMicrogons;

    return {
      lockedMicrogons,
      awaitingMicrogons,
      availableMicrogons,
      lockedPercent: getCappedPercent(lockedMicrogons, totalMicrogons),
      awaitingPercent: getCappedPercent(awaitingMicrogons, totalMicrogons),
      availablePercent: getCappedPercent(availableMicrogons, totalMicrogons),
    };
  });

  const collateralChart = Vue.computed(() => {
    const bitcoinMicrogons = bitcoinRequiredSecuritizationMicrogons.value;
    if (bitcoinMicrogons === undefined) {
      return {
        bitcoinPercent: undefined,
        bufferPercent: undefined,
        bufferMicrogons: undefined,
        bitcoinFundedPercent: undefined,
        bufferFundedPercent: undefined,
        shortfallMicrogons: undefined,
      };
    }

    const unusedMicrogons = bigIntMax(0n, securityMicrogons.value - bitcoinMicrogons);
    const bufferMicrogons = bigIntMax(unusedMicrogons, percentOf(bitcoinMicrogons, 20, true));
    const totalMicrogons = bitcoinMicrogons + bufferMicrogons;
    return {
      bitcoinPercent: getCappedPercent(bitcoinMicrogons, totalMicrogons),
      bufferPercent: getCappedPercent(bufferMicrogons, totalMicrogons),
      bufferMicrogons,
      bitcoinFundedPercent: getCappedPercent(securityMicrogons.value, bitcoinMicrogons),
      bufferFundedPercent: getCappedPercent(unusedMicrogons, bufferMicrogons),
      shortfallMicrogons: bigIntMax(0n, totalMicrogons - securityMicrogons.value),
    };
  });

  const bitcoinUndersecuritized = Vue.computed(() => {
    if (bitcoinRequiredSecuritizationMicrogons.value === undefined) return false;
    const shortfall = bitcoinRequiredSecuritizationMicrogons.value - securityMicrogons.value;
    if (shortfall <= 0n) return false;
    return shortfall * 100n >= securityMicrogons.value;
  });

  const bitcoinFundingShortfallMicrogons = Vue.computed(() => {
    if (bitcoinRequiredSecuritizationMicrogons.value === undefined) return 0n;
    return bigIntMax(
      0n,
      bitcoinRequiredSecuritizationMicrogons.value - (myVault.createdVault?.securitizationTarget ?? 0n),
    );
  });

  const securityMicronots = Vue.computed(() => myVault.data.argonotCommitment.heldMicronots);

  const argonotStakeMicrogons = Vue.computed(() => {
    if (securityMicronots.value === 0n) return 0n;
    const price = currency.priceIndex;
    if (!price.argonotUsdPrice?.gt(0) || !price.argonUsdTargetPrice?.gt(0)) return;
    return currency.convertMicronotTo(securityMicronots.value, UnitOfMeasurement.Microgon);
  });

  const argonotStakePercent = Vue.computed(() => {
    if (argonotStakeMicrogons.value === undefined) return;
    return getCappedPercent(argonotStakeMicrogons.value, securityMicrogons.value * 2n);
  });

  const upstreamContribution = Vue.computed(() => myVault.data.upstreamContribution);
  const upstreamAssets = Vue.computed((): IVaultStabilizationAsset[] => {
    const vaultId = upstreamContribution.value?.vaultId;
    if (vaultId === undefined) return [];

    const ownerAccount = myVault.walletKeys.vaultingAddress;
    const assets: IVaultStabilizationAsset[] = [];
    for (const bondLot of argonBonds.data.bondLots) {
      if (bondLot.vaultId !== vaultId || bondLot.owner !== ownerAccount || bondLot.activeBonds <= 0) continue;
      assets.push({ id: `bond:${bondLot.id}:${bondLot.owner}`, kind: 'bond', ownerAccount, bondLot });
    }
    const bitcoinLocks = myVault.bitcoinLocks;
    for (const lock of bitcoinLocks.getAllLocks({ includeHistoryRecoveryPending: true })) {
      if (
        lock.vaultId !== vaultId ||
        lock.ownerAccount !== ownerAccount ||
        (lock.fissionedSatoshis ?? 0n) <= 0n ||
        bitcoinLocks.isInactiveForVaultDisplay(lock)
      ) {
        continue;
      }
      assets.push({ id: `liquid:${lock.uuid}`, kind: 'liquid', ownerAccount, lock });
    }
    return assets;
  });
  const upstreamContributionPercent = Vue.computed(() => {
    const contribution = upstreamContribution.value;
    if (!contribution) return;
    if (contribution.targetMicrogons === 0n) return 0;
    return BigNumber(contribution.contributedMicrogons).div(contribution.targetMicrogons).times(100).toNumber();
  });

  // Treasury

  const vaultBondState = Vue.computed(() => {
    const vaultId = myVault.vaultId;
    return vaultId == null ? undefined : argonBonds.data.vaultsById[vaultId];
  });

  const currentFrameBondLotIds = Vue.computed<ReadonlySet<number>>(
    () => new Set((vaultBondState.value?.currentFrame.bondLots ?? []).map(entry => entry.lot.id)),
  );

  const flexibleBondDisplacementPercent = Vue.computed(() => {
    const vaultId = myVault.vaultId;
    return vaultId == null ? undefined : argonBonds.getFlexibleBondDisplacementPercent(vaultId);
  });

  const treasuryBondTotals = Vue.computed(() => {
    return BondLot.getTotals(vaultBondState.value?.bondLots ?? []);
  });

  const members = Vue.computed(() => {
    const vaultId = myVault.vaultId;
    if (vaultId == null) return [];

    const ownerAccountId = myVault.walletKeys.vaultingAddress;
    const accounts = new Map([
      [ownerAccountId, { accountId: ownerAccountId, bondCount: 0, liquidCount: 0, liquidSatoshis: 0n }],
    ]);
    const locksById = new Map<
      number | string,
      Pick<IBitcoinLockRecord, 'ownerAccount' | 'fundedSatoshis' | 'fissionedSatoshis'>
    >();
    const bitcoinLocks = myVault.bitcoinLocks;
    for (const lock of bitcoinLocks.getAllLocks({ includeHistoryRecoveryPending: true })) {
      if (lock.vaultId !== vaultId || bitcoinLocks.isInactiveForVaultDisplay(lock)) continue;
      locksById.set(lock.lockId ?? lock.uuid, lock);
    }
    for (const { lockDetails } of Object.values(myVault.data.externalLocks)) {
      locksById.set(lockDetails.lockId, lockDetails);
    }
    for (const lock of locksById.values()) {
      if (lock.fundedSatoshis <= 0n || !lock.ownerAccount) continue;
      const member = accounts.get(lock.ownerAccount) ?? {
        accountId: lock.ownerAccount,
        bondCount: 0,
        liquidCount: 0,
        liquidSatoshis: 0n,
      };
      const fissionedSatoshis = lock.fissionedSatoshis ?? 0n;
      if (fissionedSatoshis > 0n) {
        member.liquidCount += 1;
        member.liquidSatoshis += fissionedSatoshis;
      }
      accounts.set(lock.ownerAccount, member);
    }
    for (const lot of vaultBondState.value?.bondLots ?? []) {
      if (lot.activeBonds <= 0) continue;
      const member = accounts.get(lot.owner) ?? {
        accountId: lot.owner,
        bondCount: 0,
        liquidCount: 0,
        liquidSatoshis: 0n,
      };
      member.bondCount += lot.activeBonds;
      accounts.set(lot.owner, member);
    }
    return [...accounts.values()];
  });

  const memberCount = Vue.computed(() => members.value.length);

  const bitcoinLiquidLocksById = Vue.computed(() => {
    const locksById = new Map<number, IBitcoinLockRecord | IBitcoinLock>();
    const vaultId = myVault.vaultId;
    if (vaultId == null) return locksById;

    const bitcoinLocks = myVault.bitcoinLocks;
    for (const lock of bitcoinLocks.getAllLocks({ includeHistoryRecoveryPending: true })) {
      if (lock.vaultId !== vaultId || bitcoinLocks.isInactiveForVaultDisplay(lock)) continue;
      const fissionedSatoshis = lock.fissionedSatoshis ?? 0n;
      if (lock.lockId !== undefined && fissionedSatoshis > 0n) {
        locksById.set(lock.lockId, lock);
      }
    }
    for (const { lockDetails } of Object.values(myVault.data.externalLocks)) {
      if (lockDetails.fissionedSatoshis > 0n) {
        locksById.set(lockDetails.lockId, lockDetails);
      }
    }
    return locksById;
  });

  const bitcoinLiquidMicrogons = Vue.computed(() => {
    return myVault.data.bitcoinLiquidSecuredValueMicrogons;
  });

  const bitcoinLiquidPercent = Vue.computed(() => {
    if (bitcoinLiquidMicrogons.value === undefined) return;
    return getCappedPercent(bitcoinLiquidMicrogons.value, securityMicrogons.value);
  });

  const bitcoinLiquidSpace = Vue.computed(() => {
    const securedMicrogons = bitcoinLiquidMicrogons.value;
    if (securedMicrogons === undefined) return;

    const capacity = securityMicrogons.value;
    const remainingMicrogons = bigIntMax(0n, capacity - securedMicrogons);
    const overflowMicrogons = bigIntMax(0n, securedMicrogons - capacity);
    let state: 'overflow' | 'underfilled' | 'available' | 'full' = 'full';
    if (overflowMicrogons > 0n) {
      state = 'overflow';
    } else if (remainingMicrogons > 0n) {
      const price = currency.priceIndex;
      if (!price.btcUsdPrice?.gt(0) || !price.argonUsdTargetPrice?.gt(0)) return;

      const minimumMicrogons = price.getSatoshiPriceInTargetMicrogons(BitcoinLiquid.minimumSatoshis);
      if (remainingMicrogons > minimumMicrogons && remainingMicrogons * 10n > capacity) {
        state = 'underfilled';
      } else if (remainingMicrogons >= minimumMicrogons) {
        state = 'available';
      }
    }

    return { state, remainingMicrogons, overflowMicrogons };
  });

  const bitcoinFundingIncreasePercent = Vue.computed(() => {
    const vault = myVault.createdVault;
    const space = bitcoinLiquidSpace.value;
    if (!vault || !space) return;

    return vaults.rewards?.bitcoinFundingIncreasePercent({
      vault,
      additionalMicrogons: space.remainingMicrogons,
      priceIndex: currency.priceIndex,
      fullBidPool: argonBonds.data.fullBidPool,
    });
  });

  const stabilizationAssets = Vue.computed((): IVaultStabilizationAsset[] => {
    if (myVault.vaultId == null) return [];

    const assets: IVaultStabilizationAsset[] = [];
    if (securityMicronots.value > 0n) {
      assets.push({
        id: 'argonot',
        kind: 'argonot',
        ownerAccount: myVault.walletKeys.vaultingAddress,
        micronots: securityMicronots.value,
      });
    }
    for (const bondLot of vaultBondState.value?.bondLots ?? []) {
      if (bondLot.activeBonds <= 0) continue;
      assets.push({
        id: `bond:${bondLot.id}:${bondLot.owner}`,
        kind: 'bond',
        ownerAccount: bondLot.owner,
        bondLot,
      });
    }
    for (const [lockId, lock] of bitcoinLiquidLocksById.value) {
      assets.push({ id: `liquid:${lockId}`, kind: 'liquid', ownerAccount: lock.ownerAccount, lock });
    }
    return assets;
  });

  const stabilizationAssetCount = Vue.computed(() => stabilizationAssets.value.length);

  // The bond capacity supported by this vault.
  const treasuryBondCapacityMicrogons = Vue.computed(() => {
    if (!myVault.createdVault) return 0n;

    return myVault.createdVault.bondCapacityMicrogons();
  });

  const treasuryBondMicrogons = Vue.computed(() => treasuryBondTotals.value.activeBondMicrogons);

  const treasuryBondSpace = Vue.computed(() => {
    const bondState = vaultBondState.value;
    if (!bondState?.isLoaded) return;

    const capacity = treasuryBondCapacityMicrogons.value;
    const remainingMicrogons = bigIntMax(0n, capacity - treasuryBondMicrogons.value);
    const overflowMicrogons = bigIntMax(0n, treasuryBondMicrogons.value - capacity);
    const minimumPurchaseMicrogons = BondLot.bondsToMicrogons(bondState.minimumPurchaseBonds);
    let state: 'overflow' | 'underfilled' | 'available' | 'full' = 'full';
    if (overflowMicrogons > 0n) {
      state = 'overflow';
    } else if (remainingMicrogons > minimumPurchaseMicrogons && remainingMicrogons * 10n > capacity) {
      state = 'underfilled';
    } else if (remainingMicrogons >= minimumPurchaseMicrogons) {
      state = 'available';
    }

    return { state, remainingMicrogons, overflowMicrogons };
  });

  const treasuryBondCapacityUsedMicrogons = Vue.computed(() => {
    return bigIntMin(treasuryBondTotals.value.activeBondMicrogons, treasuryBondCapacityMicrogons.value);
  });

  const treasuryBondCapacityUsedPct = Vue.computed(() => {
    if (treasuryBondCapacityMicrogons.value <= 0n) return 0;
    return BigNumber(treasuryBondCapacityUsedMicrogons.value)
      .div(BigNumber(treasuryBondCapacityMicrogons.value))
      .multipliedBy(100)
      .toNumber();
  });

  const suggestedSecuritizationMicrogons = Vue.computed(() => {
    const vault = myVault.createdVault;
    const bitcoinAwaiting = bitcoinAwaitingSecuritizationMicrogons.value;
    const bitcoinRequired = bitcoinRequiredSecuritizationMicrogons.value;
    const bitcoinLiquid = bitcoinLiquidMicrogons.value;
    if (
      !vault ||
      vault.isClosed ||
      bitcoinAwaiting === undefined ||
      bitcoinRequired === undefined ||
      bitcoinLiquid === undefined ||
      !vaultBondState.value?.isLoaded
    )
      return;

    // Commitments may exceed the displayed, capped slices. Keep at least 20% of the total free.
    const committedMicrogons = vault.securitizationLocked + bitcoinAwaiting;
    const withFreeCapacity = (committedMicrogons * 5n + 3n) / 4n;
    return bigIntMax(
      vault.securitization,
      vault.securitizationTarget,
      withFreeCapacity,
      bitcoinRequired,
      bitcoinLiquid,
      treasuryBondMicrogons.value,
    );
  });

  const revenuePotential = Vue.computed(() => {
    const vault = myVault.createdVault;
    return vault ? vaults.rewards?.vaultRevenuePotential(vault.vaultId, argonBonds.data.fullBidPool) : undefined;
  });

  const argonotFundingPotential = Vue.computed(() => {
    const vault = myVault.createdVault;
    const rewards = vaults.rewards;
    if (!vault || !rewards) return;
    return rewards.argonotFundingPotential({
      vault,
      argonotSecuritization: myVault.data.argonotCommitment,
      fullBidPool: argonBonds.data.fullBidPool,
    });
  });

  const revenueCapturedPct = Vue.computed(() => {
    return revenuePotential.value?.capturedPercent;
  });

  return {
    upstreamContribution,
    upstreamAssets,
    upstreamContributionPercent,
    securityMicrogons,
    securityMicronots,
    securityMicrogonsPending,
    securityMicrogonsActivated,
    flexibleBitcoinDisplacementPercent,
    bitcoinLockedValueMicrogons,
    bitcoinRequiredSecuritizationMicrogons,
    securitizationUsage,
    suggestedSecuritizationMicrogons,
    collateralChart,
    bitcoinUndersecuritized,
    bitcoinFundingShortfallMicrogons,
    argonotStakeMicrogons,
    argonotStakePercent,
    bitcoinLiquidMicrogons,
    bitcoinLiquidPercent,
    bitcoinLiquidSpace,
    bitcoinFundingIncreasePercent,

    currentFrameBondLotIds,
    flexibleBondDisplacementPercent,
    treasuryBondMicrogons,
    treasuryBondSpace,
    treasuryBondCapacityMicrogons,
    treasuryBondCapacityUsedMicrogons,
    treasuryBondCapacityUsedPct,
    members,
    memberCount,
    stabilizationAssets,
    stabilizationAssetCount,

    revenueCapturedPct,
    revenuePotential,
    argonotFundingPotential,
  };
});

/** Keep liquid collateral, then fill the remaining chart space with the largest Bitcoin locks. */
export function allocateBitcoinVaultSpace(
  locks: readonly Pick<IBitcoinLockRecord, 'lockId' | 'fundedSatoshis' | 'fissionedSatoshis'>[],
  securitization: bigint,
  price: PriceIndex,
  collateralByLockId: Readonly<Record<number, bigint>>,
) {
  const allocations = new Map<(typeof locks)[number], { allocatedMicrogons: bigint; requiredMicrogons: bigint }>();
  let liquidTotal = 0n;

  for (const lock of locks) {
    const collateral = lock.lockId === undefined ? 0n : (collateralByLockId[lock.lockId] ?? 0n);
    // Liquids and unfunded locks use their reserved collateral; ordinary funded locks use Bitcoin value.
    let amount = collateral;
    const isLiquid = (lock.fissionedSatoshis ?? 0n) > 0n;
    if (!isLiquid && lock.fundedSatoshis > 0n && price.btcUsdPrice?.gt(0) && price.argonUsdPrice?.gt(0)) {
      amount = price.getSatoshiPriceInMarketMicrogons(lock.fundedSatoshis);
    }
    allocations.set(lock, { allocatedMicrogons: amount, requiredMicrogons: amount });
    if (isLiquid) liquidTotal += amount;
  }

  // Keep every liquid visible, scaling only if their combined collateral exceeds the whole vault.
  const available = bigIntMax(0n, securitization);
  const liquidSpace = bigIntMin(liquidTotal, available);
  if (liquidTotal > liquidSpace) {
    for (const [lock, allocation] of allocations) {
      if ((lock.fissionedSatoshis ?? 0n) === 0n) continue;
      allocation.allocatedMicrogons = (allocation.requiredMicrogons * liquidSpace) / liquidTotal;
    }
  }

  const ordinaryLocks = [...allocations].filter(([lock]) => (lock.fissionedSatoshis ?? 0n) === 0n);
  ordinaryLocks.sort(([a, aAllocation], [b, bAllocation]) => {
    if (aAllocation.requiredMicrogons > bAllocation.requiredMicrogons) return -1;
    if (aAllocation.requiredMicrogons < bAllocation.requiredMicrogons) return 1;
    return (a.lockId ?? 0) - (b.lockId ?? 0);
  });

  let remaining = available - liquidSpace;
  for (const [, allocation] of ordinaryLocks) {
    allocation.allocatedMicrogons = bigIntMin(allocation.requiredMicrogons, remaining);
    remaining -= allocation.allocatedMicrogons;
  }
  return allocations;
}
