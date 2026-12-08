import type { CurrentRuntimeConstants, LiveQueryRecord } from '@argonprotocol/runtime-client';
import { stringToU8a, u8aConcat, u8aToU8a } from '@polkadot/util';
import BigNumber from 'bignumber.js';
import type { PriceIndex } from '@argonprotocol/mainchain';
import type { ArgonCurrentQueryClient, ArgonQueryClient } from './MainchainClients.js';
import type { Vault } from './Vault.js';
import { TreasuryBonds } from './TreasuryBonds.js';
import { BondLot } from './BondLot.js';
import { SATS_PER_BTC } from './BitcoinLock.js';
import { bigIntMax, bigIntMin, bigNumberToBigInt } from './utils.js';
import { FIXED_U128_ONE, U128_MAX, fixedU128Divide, fixedU128Multiply, fixedU128Rational } from './FixedU128.js';

type FrameCapital = NonNullable<LiveQueryRecord<'treasury', 'currentFrameVaultCapital'>>;
type FrameBitcoin = NonNullable<LiveQueryRecord<'treasury', 'currentFrameVaultBitcoin'>>;
type VaultPosition = FrameCapital['vaultSecuritizationPositions'][string];
type RewardConstants = Pick<
  CurrentRuntimeConstants['treasury'],
  'argonotSecuritizationMultiplier' | 'minimumVaultProfitPercent' | 'percentForVaultPool'
> &
  Partial<Pick<CurrentRuntimeConstants['treasury'], 'vaultBitcoinRewardPercent'>>;
type FrameParticipation = NonNullable<LiveQueryRecord<'treasury', 'currentFrameArgonotParticipation'>>;
type FramePolicy = NonNullable<LiveQueryRecord<'treasury', 'currentFrameRewardTaperingPolicy'>>;
type ArgonotSecuritization = NonNullable<LiveQueryRecord<'vaults', 'argonotSecuritizationByVaultId'>>;

/** Reward projections from one runtime's frozen frame capital and reward constants. */
export class TreasuryRewards {
  public capital: FrameCapital;
  public bitcoin?: FrameBitcoin;
  public constants: RewardConstants;
  public fullBidPool: bigint;
  public averageMicrogonsPerArgonot?: bigint;
  public argonotParticipation?: FrameParticipation;
  public taperingPolicy?: FramePolicy;
  public argonPriceRatio?: BigNumber;

  constructor({
    capital,
    bitcoin,
    constants,
    fullBidPool,
    averageMicrogonsPerArgonot,
    argonotParticipation,
    taperingPolicy,
    argonPriceRatio,
  }: {
    capital: FrameCapital;
    bitcoin?: FrameBitcoin;
    constants: RewardConstants;
    fullBidPool: bigint;
    averageMicrogonsPerArgonot?: bigint;
    argonotParticipation?: FrameParticipation;
    taperingPolicy?: FramePolicy;
    argonPriceRatio?: BigNumber;
  }) {
    this.capital = capital;
    this.bitcoin = bitcoin;
    this.constants = constants;
    this.fullBidPool = fullBidPool;
    this.averageMicrogonsPerArgonot = averageMicrogonsPerArgonot;
    this.argonotParticipation = argonotParticipation;
    this.taperingPolicy = taperingPolicy;
    this.argonPriceRatio = argonPriceRatio;
  }

  public static async read(client: ArgonCurrentQueryClient): Promise<TreasuryRewards | undefined> {
    const constants = client.consts.treasury;
    if (!('percentForVaultPool' in constants)) return;

    const capital = await client.query.treasury.currentFrameVaultCapital();
    if (!capital || !('vaultSecuritizationPositions' in capital)) return;

    const [bitcoin, prices, account, participation, tapering] = await Promise.all([
      client.query.treasury.currentFrameVaultBitcoin?.(),
      client.query.priceIndex.historicArgonotAverageByFrame(),
      client.query.system.account(this.getBidPoolAccountId(client)),
      'currentFrameArgonotParticipation' in client.query.treasury
        ? client.query.treasury.currentFrameArgonotParticipation()
        : undefined,
      'currentFrameRewardTaperingPolicy' in client.query.treasury
        ? client.query.treasury.currentFrameRewardTaperingPolicy()
        : undefined,
    ]);
    let argonotParticipation: FrameParticipation | undefined;
    if ('currentFrameArgonotParticipation' in client.query.treasury) {
      // Frames frozen before configurable participation have no Argonot requirement.
      argonotParticipation =
        participation?.frameId === capital.frameId
          ? participation
          : { frameId: capital.frameId, factor: new BigNumber(0) };
    }
    const taperingPolicy = tapering?.frameId === capital.frameId ? tapering : undefined;
    let argonPriceRatio: BigNumber | undefined;
    if (taperingPolicy?.policy.vaultRevenue.targetDailyReturnWithPriceBelowTarget) {
      const [history, frameTicks] = await Promise.all([
        client.query.priceIndex.historicArgonCPI(),
        client.query.miningSlot.frameStartTicks(),
      ]);
      const start = frameTicks[capital.frameId];
      const end = frameTicks[capital.frameId + 1];
      if (start !== undefined) {
        let totalCpi = 0n;
        let measurements = 0n;
        for (const bucket of history) {
          if (bucket.tickRange[0] < start || (end !== undefined && bucket.tickRange[1] > end)) continue;
          totalCpi += bucket.totalCpi;
          measurements += BigInt(bucket.measurementsCount);
        }
        const average = measurements > 0n ? totalCpi / measurements : 0n;
        // Settlement averages reported CPI (target/market - 1), then inverts it.
        const ratio = fixedU128Divide(FIXED_U128_ONE, FIXED_U128_ONE + average);
        if (ratio !== undefined) argonPriceRatio = BigNumber(ratio).div(FIXED_U128_ONE);
      }
    }
    return new TreasuryRewards({
      capital,
      bitcoin: bitcoin?.frameId === capital.frameId ? bitcoin : undefined,
      constants,
      fullBidPool: account.data.free,
      averageMicrogonsPerArgonot: prices?.[Math.max(0, capital.frameId - 1)],
      argonotParticipation,
      taperingPolicy,
      argonPriceRatio,
    });
  }

  public static getBidPoolAccountId(client: ArgonQueryClient): Uint8Array {
    const palletId = u8aToU8a(client.consts.treasury.palletId);
    const raw = u8aConcat(stringToU8a('modl'), palletId, new Uint8Array(32 - 4 - palletId.length));
    return client.registry.createType('AccountId32', raw).toU8a();
  }

  public static async readOperationalRewardFunds(client: ArgonCurrentQueryClient): Promise<bigint | undefined> {
    const constants = client.consts.treasury;
    const treasuryReservesAccount =
      'treasuryReservesAccount' in constants ? constants.treasuryReservesAccount : undefined;
    if (treasuryReservesAccount) {
      const account = await client.query.system.account(treasuryReservesAccount.toString());
      return account.data.free;
    }
    if ('rewardReserves' in client.query.treasury) {
      return (await client.query.treasury.rewardReserves()).marketing;
    }
  }

  /** Read funded upstream amounts and nominal requirements from one runtime snapshot. */
  public static async readUpstreamContribution(client: ArgonCurrentQueryClient, vaultAccount: string) {
    const constants = client.consts.treasury;
    if (!('upstreamBitcoinTarget' in constants)) return;
    const targetMicrogons = constants.upstreamBitcoinTarget + constants.upstreamBondTarget;
    const contribution = {
      vaultId: undefined as number | undefined,
      targetMicrogons,
      requiredMicrogons: 0n,
      contributedMicrogons: 0n,
      bondTargetMicrogons: constants.upstreamBondTarget,
      bitcoinTargetMicrogons: constants.upstreamBitcoinTarget,
      bondMicrogons: 0n,
      bitcoinMicrogons: 0n,
    };

    const [position, factor, owner] = await client.queryMulti([
      [client.query.treasuryPositions.positionsByAccount, vaultAccount],
      client.query.treasury.upstreamParticipationFactor,
      [client.query.operationalAccounts.operationalAccountBySubAccount, vaultAccount],
    ]);
    // The relationship can exist before its maintained holdings subset has bound to a vault.
    const account = await client.query.operationalAccounts.operationalAccounts(owner ?? vaultAccount);
    if (!account?.upstreamAccount) return contribution;
    const upstreamAccount = await client.query.operationalAccounts.operationalAccounts(account.upstreamAccount);
    if (!upstreamAccount) return contribution;
    const vaultId = await client.query.vaults.vaultIdByOperator(upstreamAccount.vaultAccount);
    if (vaultId == null) return contribution;
    const upstream = position?.upstream;
    const holdings = upstream?.vaultId === vaultId ? upstream : undefined;
    contribution.vaultId = vaultId;
    contribution.bondMicrogons = bigIntMin(holdings?.bondPrincipal ?? 0n, constants.upstreamBondTarget);
    contribution.bitcoinMicrogons = bigIntMin(holdings?.bitcoinSecuritization ?? 0n, constants.upstreamBitcoinTarget);
    contribution.contributedMicrogons = contribution.bondMicrogons + contribution.bitcoinMicrogons;
    contribution.requiredMicrogons = factor.isZero() ? 0n : targetMicrogons;
    return contribution;
  }

  public vaultRevenuePotential(vaultId: number, fullBidPool = this.fullBidPool) {
    const position = this.capital.vaultSecuritizationPositions[vaultId];
    if (!position) return;

    const multiplier = BigInt(this.constants.argonotSecuritizationMultiplier);
    const maximumPosition = {
      ...position,
      activatedSecuritization: position.securitization,
      bitcoinLockedMicrogons: position.securitization,
      activeBondMicrogons: position.securitization,
      argonotSecuritizationInMicrogons: bigIntMin(U128_MAX, position.securitization * multiplier),
      upstreamParticipation: new BigNumber(1),
    };
    const maximumArgonotPosition = {
      ...position,
      argonotSecuritizationInMicrogons: maximumPosition.argonotSecuritizationInMicrogons,
    };

    let maximumBitcoin = this.bitcoin;
    if (maximumBitcoin) {
      const covered = maximumBitcoin.vaultSecuritizedSatoshis[vaultId] ?? 0n;
      let maximumCovered = covered;
      if (maximumBitcoin.targetSecuritizedSatoshis !== null && this.capital.targetSecuritization > 0n) {
        maximumCovered = bigIntMax(
          covered,
          (position.securitization * maximumBitcoin.targetSecuritizedSatoshis) / this.capital.targetSecuritization,
        );
      }
      maximumBitcoin = {
        ...maximumBitcoin,
        totalNetworkSecuritizedSatoshis: maximumBitcoin.totalNetworkSecuritizedSatoshis + maximumCovered - covered,
        vaultSecuritizedSatoshis: { ...maximumBitcoin.vaultSecuritizedSatoshis, [vaultId]: maximumCovered },
      };
    }
    const maximumActiveBonds =
      this.capital.totalActiveBonds +
      bigIntMax(0n, position.securitization - position.activeBondMicrogons) / 1_000_000n;
    const actualRate = this.vaultEarningsRate(vaultId, position);
    const maximumRate = this.vaultEarningsRate(vaultId, maximumPosition, maximumBitcoin, maximumActiveBonds);
    const maximumArgonotRate = this.vaultEarningsRate(vaultId, maximumArgonotPosition);

    // Participation-score estimate at fixed network totals; funding allocations are separate.
    const filledUpstreamRate = this.vaultEarningsRate(vaultId, {
      ...position,
      upstreamParticipation: new BigNumber(1),
    });
    const filledBondMicrogons = bigIntMax(
      position.activeBondMicrogons,
      BondLot.bondsToMicrogons(TreasuryBonds.getBondPurchaseCapacity(position.securitization)),
    );
    const filledBondRate = this.vaultEarningsRate(
      vaultId,
      { ...position, activeBondMicrogons: filledBondMicrogons },
      this.bitcoin,
      this.capital.totalActiveBonds + (filledBondMicrogons - position.activeBondMicrogons) / 1_000_000n,
    );
    const filledBitcoinRate = this.vaultEarningsRate(
      vaultId,
      {
        ...position,
        activatedSecuritization: bigIntMax(position.activatedSecuritization, position.securitization),
        // Filling coverage does not remove an existing excess-Bitcoin reward reduction.
        bitcoinLockedMicrogons: bigIntMax(position.bitcoinLockedMicrogons, position.securitization),
      },
      maximumBitcoin,
    );
    const canEstimateBitcoin =
      !this.bitcoin || (this.bitcoin.targetSecuritizedSatoshis !== null && this.capital.targetSecuritization > 0n);

    let capturedPercent: number | undefined;
    let capturedWithMaximumArgonotsPercent: number | undefined;
    if (maximumRate > 0n) {
      capturedPercent = BigNumber(actualRate).div(maximumRate).times(100).toNumber();
      capturedWithMaximumArgonotsPercent = BigNumber(maximumArgonotRate).div(maximumRate).times(100).toNumber();
    }

    const actualEarnings = this.calculateVaultEarnings(actualRate, position, fullBidPool);
    const increase = (rate: bigint, filledPosition = position) =>
      this.taperingPolicy
        ? this.earningsIncreasePercent(actualEarnings, this.calculateVaultEarnings(rate, filledPosition, fullBidPool))
        : this.earningsIncreasePercent(actualRate, rate);
    return {
      actualEarnings,
      maximumEarnings: this.calculateVaultEarnings(maximumRate, maximumPosition, fullBidPool),
      upstreamParticipationPercent: position.upstreamParticipation.times(100).toNumber(),
      capturedPercent,
      capturedWithMaximumArgonotsPercent,
      // Participation scores remain independent of funding; payout increases include tapering.
      earningsIncreasePercent: {
        upstream: increase(filledUpstreamRate),
        argonots: increase(maximumArgonotRate, maximumArgonotPosition),
        bonds: increase(filledBondRate),
        bitcoin: canEstimateBitcoin ? increase(filledBitcoinRate) : undefined,
      },
    };
  }

  /** Estimate newly secured Bitcoin at current prices, holding other frame reward inputs fixed. */
  public bitcoinFundingIncreasePercent({
    vault,
    additionalMicrogons,
    priceIndex,
    fullBidPool = this.fullBidPool,
  }: {
    vault: Vault;
    /** Liquid value at the Argon target price, as displayed by the funding prompt. */
    additionalMicrogons: bigint;
    priceIndex: PriceIndex;
    fullBidPool?: bigint;
  }): number | undefined {
    const frozenPosition = this.capital.vaultSecuritizationPositions[vault.vaultId];
    if (
      !frozenPosition ||
      !this.bitcoin ||
      this.bitcoin.targetSecuritizedSatoshis === null ||
      !priceIndex.btcUsdPrice?.gt(0) ||
      !priceIndex.argonUsdPrice?.gt(0) ||
      !priceIndex.argonUsdTargetPrice?.gt(0)
    )
      return;

    const targetMicrogonsPerBtc = priceIndex.getSatoshiPriceInTargetMicrogons(SATS_PER_BTC);
    const marketMicrogonsPerBtc = priceIndex.getSatoshiPriceInMarketMicrogons(SATS_PER_BTC);
    if (targetMicrogonsPerBtc <= 0n || marketMicrogonsPerBtc <= 0n) return;

    const additionalSatoshis = (additionalMicrogons * SATS_PER_BTC) / targetMicrogonsPerBtc;
    const position = {
      ...frozenPosition,
      securitization: vault.securitization,
      activatedSecuritization: vault.activatedSecuritization(),
      bitcoinLockedMicrogons: priceIndex.getSatoshiPriceInMarketMicrogons(vault.totalSatoshis),
    };
    const covered = vault.securitizedSatoshis;
    const bitcoin = {
      ...this.bitcoin,
      targetSecuritizedSatoshis: (this.capital.targetSecuritization * SATS_PER_BTC) / marketMicrogonsPerBtc,
      totalNetworkSecuritizedSatoshis:
        this.bitcoin.totalNetworkSecuritizedSatoshis +
        covered -
        (this.bitcoin.vaultSecuritizedSatoshis[vault.vaultId] ?? 0n),
      vaultSecuritizedSatoshis: { ...this.bitcoin.vaultSecuritizedSatoshis, [vault.vaultId]: covered },
    };
    const current = new TreasuryRewards({
      ...this,
      capital: {
        ...this.capital,
        totalSecuritization: this.capital.totalSecuritization + position.securitization - frozenPosition.securitization,
        vaultSecuritizationPositions: { ...this.capital.vaultSecuritizationPositions, [vault.vaultId]: position },
      },
      bitcoin,
      argonPriceRatio: priceIndex.rValue,
    });
    const fundedPosition = {
      ...position,
      bitcoinLockedMicrogons: priceIndex.getSatoshiPriceInMarketMicrogons(vault.totalSatoshis + additionalSatoshis),
    };
    const fundedBitcoin = {
      ...bitcoin,
      totalNetworkSecuritizedSatoshis: bitcoin.totalNetworkSecuritizedSatoshis + additionalSatoshis,
      vaultSecuritizedSatoshis: { ...bitcoin.vaultSecuritizedSatoshis, [vault.vaultId]: covered + additionalSatoshis },
    };
    const currentRate = current.vaultEarningsRate(vault.vaultId, position);
    const fundedRate = current.vaultEarningsRate(vault.vaultId, fundedPosition, fundedBitcoin);
    return this.taperingPolicy
      ? this.earningsIncreasePercent(
          current.calculateVaultEarnings(currentRate, position, fullBidPool),
          current.calculateVaultEarnings(fundedRate, fundedPosition, fullBidPool),
        )
      : this.earningsIncreasePercent(currentRate, fundedRate);
  }

  /** Project current backing at the frame's prices and network totals without changing frozen rewards. */
  public argonotFundingPotential({
    vault,
    argonotSecuritization,
    fullBidPool = this.fullBidPool,
  }: {
    vault: Vault;
    argonotSecuritization: ArgonotSecuritization;
    fullBidPool?: bigint;
  }) {
    const backing = this.argonotRewardBacking({ vault, argonotSecuritization });
    if (!backing) return;
    const frozenPosition = this.capital.vaultSecuritizationPositions[vault.vaultId];
    if (!frozenPosition) return { ...backing, earningsIncreasePercent: undefined };

    const microgonsPerMicronot = fixedU128Rational(this.averageMicrogonsPerArgonot ?? 0n, 1_000_000n);
    const position = {
      ...frozenPosition,
      securitization: vault.securitization,
      argonotSecuritizationInMicrogons: fixedU128Multiply(microgonsPerMicronot, argonotSecuritization.heldMicronots),
    };
    const filledPosition = {
      ...position,
      argonotSecuritizationInMicrogons: bigIntMin(
        U128_MAX,
        position.securitization * BigInt(this.constants.argonotSecuritizationMultiplier),
      ),
    };
    const currentRate = this.vaultEarningsRate(vault.vaultId, position);
    const filledRate = this.vaultEarningsRate(vault.vaultId, filledPosition);
    const earningsIncreasePercent = this.taperingPolicy
      ? this.earningsIncreasePercent(
          this.calculateVaultEarnings(currentRate, position, fullBidPool),
          this.calculateVaultEarnings(filledRate, filledPosition, fullBidPool),
        )
      : this.earningsIncreasePercent(currentRate, filledRate);

    return { ...backing, earningsIncreasePercent };
  }

  public argonotSecuritizationTarget(securitizationMicrogons: bigint): bigint | undefined {
    const multiplier = this.constants.argonotSecuritizationMultiplier;
    if (this.argonotParticipation?.factor.isZero()) return 0n;
    if (multiplier === 0 || securitizationMicrogons <= 0n) return 0n;

    const price = this.averageMicrogonsPerArgonot;
    if (!price || price <= 0n) return;

    const capacity = bigIntMin(U128_MAX, securitizationMicrogons * FIXED_U128_ONE * BigInt(multiplier));
    const microgonsPerMicronot = fixedU128Rational(price, 1_000_000n);
    const required = fixedU128Divide(capacity, microgonsPerMicronot) ?? 0n;
    const roundedUp = ((required + FIXED_U128_ONE - 1n) / FIXED_U128_ONE) * FIXED_U128_ONE;
    // FixedU128::ceil saturates before saturating_mul_int(1) removes the fixed-point scale.
    return bigIntMin(U128_MAX, roundedUp) / FIXED_U128_ONE;
  }

  public argonotRewardBacking({
    vault,
    argonotSecuritization,
    securitizationMicrogons = vault.securitization,
  }: {
    vault: Vault;
    argonotSecuritization: ArgonotSecuritization;
    securitizationMicrogons?: bigint;
  }) {
    const totalMicronots = this.argonotSecuritizationTarget(bigIntMax(securitizationMicrogons, vault.securitization));
    if (totalMicronots === undefined) return;

    let pendingWithdrawals = 0n;
    for (const entry of vault.securitizationReleaseSchedule.values()) pendingWithdrawals += entry.argonotWithdrawals;
    const { heldMicronots } = argonotSecuritization;
    const requestedMicronots = heldMicronots - pendingWithdrawals;
    return {
      totalMicronots,
      additionalMicronots: bigIntMax(totalMicronots - heldMicronots, 0n),
      withdrawalCancellationMicronots: bigIntMax(bigIntMin(totalMicronots, heldMicronots) - requestedMicronots, 0n),
    };
  }

  private calculateVaultEarnings(rate: bigint, position: VaultPosition, fullBidPool: bigint): bigint {
    const proposed = fixedU128Multiply(rate, fullBidPool);
    const program = this.taperingPolicy?.policy.vaultRevenue;
    if (!program) return proposed;

    let dailyReturn = bigNumberToBigInt(program.targetDailyReturn.times(FIXED_U128_ONE));
    const lowPrice = program.targetDailyReturnWithPriceBelowTarget;
    if (lowPrice && this.argonPriceRatio !== undefined) {
      const dropForTarget = bigNumberToBigInt(lowPrice.argonPriceDropForTarget.times(FIXED_U128_ONE));
      const shortfall = bigIntMax(0n, FIXED_U128_ONE - bigNumberToBigInt(this.argonPriceRatio.times(FIXED_U128_ONE)));
      if (dropForTarget > 0n && shortfall > 0n) {
        const fraction = fixedU128Divide(bigIntMax(0n, dropForTarget - shortfall), dropForTarget)!;
        dailyReturn =
          bigNumberToBigInt(lowPrice.targetDailyReturn.times(FIXED_U128_ONE)) +
          fixedU128Multiply(
            bigIntMax(0n, dailyReturn - bigNumberToBigInt(lowPrice.targetDailyReturn.times(FIXED_U128_ONE))),
            fraction,
          );
      }
    }
    const argonotCapital =
      this.argonotParticipation?.factor.isZero() === false
        ? bigIntMin(
            position.argonotSecuritizationInMicrogons,
            bigIntMin(U128_MAX, position.securitization * BigInt(this.constants.argonotSecuritizationMultiplier)),
          )
        : 0n;
    const capital = bigIntMin(U128_MAX, position.securitization + argonotCapital);
    if (capital === 0n) return 0n;
    const threshold = fixedU128Multiply(dailyReturn, capital);
    const excess = bigIntMax(0n, proposed - threshold);
    const paidExcess = bigNumberToBigInt(program.excessRewardPayoutPercent.times(excess));
    return proposed - excess + paidExcess;
  }

  private earningsIncreasePercent(actualRate: bigint, filledRate: bigint): number | undefined {
    if (actualRate <= 0n) return;
    return BigNumber(bigIntMax(0n, filledRate - actualRate))
      .div(actualRate)
      .times(100)
      .toNumber();
  }

  private vaultEarningsRate(
    vaultId: number,
    position: VaultPosition,
    bitcoin = this.bitcoin,
    totalActiveBonds = this.capital.totalActiveBonds,
  ): bigint {
    if (position.securitization <= 0n) return 0n;

    const denominator = bigIntMax(this.capital.targetSecuritization, this.capital.totalSecuritization);
    const coverage = fixedU128Rational(position.securitization, denominator);
    if (!bitcoin) return fixedU128Multiply(coverage, this.vaultRewardRateWithoutBitcoinSnapshot(position));

    let bitcoinShare = 0n;
    if (bitcoin.targetSecuritizedSatoshis !== null) {
      const bitcoinDenominator = bigIntMax(bitcoin.targetSecuritizedSatoshis, bitcoin.totalNetworkSecuritizedSatoshis);
      if (bitcoinDenominator > 0n) {
        bitcoinShare = fixedU128Rational(bitcoin.vaultSecuritizedSatoshis[vaultId] ?? 0n, bitcoinDenominator);
      }
    }
    const bondDenominator = bigIntMax(
      this.capital.targetSecuritization,
      bigIntMin(U128_MAX, totalActiveBonds * 1_000_000n),
    );
    let bondShare = 0n;
    if (bondDenominator > 0n) bondShare = fixedU128Rational(position.activeBondMicrogons, bondDenominator);

    const minimumRate = bigNumberToBigInt(this.constants.minimumVaultProfitPercent.times(FIXED_U128_ONE));
    const variableRate = bigIntMax(
      0n,
      bigNumberToBigInt(this.constants.percentForVaultPool.times(FIXED_U128_ONE)) - minimumRate,
    );
    const bitcoinRate = bigIntMin(
      variableRate,
      bigNumberToBigInt(this.constants.vaultBitcoinRewardPercent!.times(FIXED_U128_ONE)),
    );
    const bondRate = variableRate - bitcoinRate;

    const multiplier = BigInt(this.constants.argonotSecuritizationMultiplier);
    const argonotCapacity = bigIntMin(U128_MAX, position.securitization * multiplier);
    const argonotValue = bigIntMin(position.argonotSecuritizationInMicrogons, argonotCapacity);
    if (this.argonotParticipation) {
      let utilization = FIXED_U128_ONE;
      if (argonotCapacity > 0n) utilization = fixedU128Rational(argonotValue, argonotCapacity);
      const weight = bigNumberToBigInt(this.argonotParticipation.factor.times(FIXED_U128_ONE));
      const argonotParticipation = FIXED_U128_ONE - weight + fixedU128Multiply(weight, utilization);
      const excess = bigIntMax(0n, position.bitcoinLockedMicrogons - position.securitization);
      const excessRatio = fixedU128Rational(bigIntMin(excess, position.securitization), position.securitization);
      const bitcoinFactor = FIXED_U128_ONE - fixedU128Multiply(excessRatio, FIXED_U128_ONE / 5n);
      const bitcoinEarnings = fixedU128Multiply(fixedU128Multiply(bitcoinShare, bitcoinRate), bitcoinFactor);
      const bondEarnings = fixedU128Multiply(bondShare, bondRate);
      const upstream = bigNumberToBigInt(position.upstreamParticipation.times(FIXED_U128_ONE));
      const variableEarnings = fixedU128Multiply(
        fixedU128Multiply(bitcoinEarnings + bondEarnings, argonotParticipation),
        upstream,
      );
      return fixedU128Multiply(coverage, minimumRate) + variableEarnings;
    }
    let argonotBonusRate = 0n;
    let argonotUtilization = 0n;
    if (multiplier > 0n) argonotBonusRate = (29n * FIXED_U128_ONE) / 100n;
    if (argonotCapacity > 0n) argonotUtilization = fixedU128Rational(argonotValue, argonotCapacity);
    const maximumBacking = fixedU128Multiply((1n + multiplier) * FIXED_U128_ONE, FIXED_U128_ONE + argonotBonusRate);
    const backing = fixedU128Rational(
      bigIntMin(U128_MAX, position.securitization + argonotValue),
      position.securitization,
    );
    const bonus = FIXED_U128_ONE + fixedU128Multiply(argonotBonusRate, argonotUtilization);

    const excessBitcoin = bigIntMax(0n, position.bitcoinLockedMicrogons - position.securitization);
    const excessRatio = fixedU128Rational(bigIntMin(excessBitcoin, position.securitization), position.securitization);
    const bitcoinRewardFactor = FIXED_U128_ONE - fixedU128Multiply(excessRatio, FIXED_U128_ONE / 5n);
    const bitcoinEarnings = fixedU128Multiply(
      fixedU128Multiply(bitcoinShare, fixedU128Divide(bitcoinRate, maximumBacking) ?? 0n),
      bitcoinRewardFactor,
    );
    const bondEarnings = fixedU128Multiply(bondShare, fixedU128Divide(bondRate, maximumBacking) ?? 0n);
    const backedEarnings = fixedU128Multiply(fixedU128Multiply(bitcoinEarnings + bondEarnings, backing), bonus);
    const participation = bigNumberToBigInt(position.upstreamParticipation.times(FIXED_U128_ONE));
    return fixedU128Multiply(coverage, minimumRate) + fixedU128Multiply(backedEarnings, participation);
  }

  /** Runtime 160 and frames frozen before the Bitcoin snapshot retain the utilization formula. */
  private vaultRewardRateWithoutBitcoinSnapshot(position: VaultPosition): bigint {
    const {
      securitization,
      activatedSecuritization,
      bitcoinLockedMicrogons,
      activeBondMicrogons,
      argonotSecuritizationInMicrogons,
      upstreamParticipation,
    } = position;
    if (securitization <= 0n) return 0n;

    const excessBitcoinValue = bigIntMax(0n, bitcoinLockedMicrogons - securitization);
    const activatedBitcoin = bigIntMin(activatedSecuritization, securitization);
    const bitcoinUtilization = fixedU128Rational(bigIntMax(0n, activatedBitcoin - excessBitcoinValue), securitization);
    const bondUtilization = fixedU128Rational(bigIntMin(activeBondMicrogons, securitization), securitization);

    const multiplier =
      this.argonotParticipation === undefined ? BigInt(this.constants.argonotSecuritizationMultiplier) : 0n;
    const argonotCapacity = bigIntMin(U128_MAX, securitization * multiplier);
    const argonotValue = bigIntMin(argonotSecuritizationInMicrogons, argonotCapacity);
    let argonotUtilization = 0n;
    if (argonotCapacity > 0n) argonotUtilization = fixedU128Rational(argonotValue, argonotCapacity);

    const maximumRate = bigNumberToBigInt(this.constants.percentForVaultPool.times(FIXED_U128_ONE));
    // Mainchain settles frames frozen before the Bitcoin snapshot at their original 1% floor.
    const minimumRate = FIXED_U128_ONE / 100n;
    let maximumCoreRate = maximumRate;
    if (multiplier > 0n) {
      const maximumMultiplier = ((1n + multiplier) * 129n * FIXED_U128_ONE) / 100n;
      maximumCoreRate = fixedU128Divide(maximumRate, maximumMultiplier) ?? 0n;
    }

    const bondWeight = fixedU128Multiply(FIXED_U128_ONE / 10n, bondUtilization);
    const coreUtilization = fixedU128Multiply(bitcoinUtilization, (9n * FIXED_U128_ONE) / 10n + bondWeight);
    const variableRate = fixedU128Multiply(coreUtilization, bigIntMax(0n, maximumCoreRate - minimumRate));
    const coreRate = minimumRate + variableRate;

    const backedCapital = bigIntMin(U128_MAX, securitization + argonotValue);
    const capitalMultiplier = fixedU128Rational(backedCapital, securitization);
    const argonotBonusRate = fixedU128Multiply((29n * FIXED_U128_ONE) / 100n, argonotUtilization);
    const argonotBonus = FIXED_U128_ONE + fixedU128Multiply(argonotBonusRate, bitcoinUtilization);
    const capitalAdjustedRate = fixedU128Multiply(coreRate, capitalMultiplier);
    const profitRate = bigIntMin(maximumRate, fixedU128Multiply(capitalAdjustedRate, argonotBonus));

    // The frame already includes the upstream factor in this effective participation score.
    const participation = bigNumberToBigInt(upstreamParticipation.times(FIXED_U128_ONE));
    const profitAboveMinimum = bigIntMax(0n, profitRate - minimumRate);
    return minimumRate + fixedU128Multiply(participation, profitAboveMinimum);
  }
}
