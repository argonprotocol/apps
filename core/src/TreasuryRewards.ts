import type { CurrentRuntimeConstants, LiveQueryRecord } from '@argonprotocol/runtime-client';
import { stringToU8a, u8aConcat, u8aToU8a } from '@polkadot/util';
import BigNumber from 'bignumber.js';
import type { ArgonCurrentQueryClient, ArgonQueryClient } from './MainchainClients.js';
import type { Vault } from './Vault.js';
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

    let currentPrice: Promise<LiveQueryRecord<'priceIndex', 'current'>> = Promise.resolve(null);
    if ('currentFrameRewardTaperingPolicy' in client.query.treasury) currentPrice = client.query.priceIndex.current();
    const [bitcoin, prices, account, argonotParticipation, taperingPolicy, price] = await Promise.all([
      client.query.treasury.currentFrameVaultBitcoin?.(),
      client.query.priceIndex.historicArgonotAverageByFrame(),
      client.query.system.account(this.getBidPoolAccountId(client)),
      client.query.treasury.currentFrameArgonotParticipation(),
      client.query.treasury.currentFrameRewardTaperingPolicy(),
      currentPrice,
    ]);
    return new TreasuryRewards({
      capital,
      bitcoin: bitcoin?.frameId === capital.frameId ? bitcoin : undefined,
      constants,
      fullBidPool: account.data.free,
      averageMicrogonsPerArgonot: prices?.[Math.max(0, capital.frameId - 1)],
      argonotParticipation: argonotParticipation?.frameId === capital.frameId ? argonotParticipation : undefined,
      taperingPolicy: taperingPolicy?.frameId === capital.frameId ? taperingPolicy : undefined,
      argonPriceRatio:
        price && price.argonUsdTargetPrice.gt(0) ? price.argonUsdPrice.div(price.argonUsdTargetPrice) : undefined,
    });
  }

  public static getBidPoolAccountId(client: ArgonQueryClient): Uint8Array {
    const palletId = u8aToU8a(client.consts.treasury.palletId);
    const raw = u8aConcat(stringToU8a('modl'), palletId, new Uint8Array(32 - 4 - palletId.length));
    return client.registry.createType('AccountId32', raw).toU8a();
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

    const actualEarnings = this.calculateVaultEarnings(actualRate, position, fullBidPool);
    const maximumEarnings = this.calculateVaultEarnings(maximumRate, maximumPosition, fullBidPool);
    let capturedPercent: number | undefined;
    let capturedWithMaximumArgonotsPercent: number | undefined;
    if (maximumRate > 0n) {
      capturedPercent = BigNumber(actualRate).div(maximumRate).times(100).toNumber();
      capturedWithMaximumArgonotsPercent = BigNumber(maximumArgonotRate).div(maximumRate).times(100).toNumber();
    }

    return {
      actualEarnings,
      maximumEarnings,
      upstreamParticipationPercent: position.upstreamParticipation.times(100).toNumber(),
      capturedPercent,
      capturedWithMaximumArgonotsPercent,
    };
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
    const policy = this.taperingPolicy?.policy.vaultRevenue;
    if (!policy) return proposed;

    let dailyReturn = policy.targetDailyReturn;
    const lowPrice = policy.targetDailyReturnWithPriceBelowTarget;
    if (lowPrice && this.argonPriceRatio) {
      const shortfall = BigNumber.maximum(0, BigNumber(1).minus(this.argonPriceRatio));
      const drop = lowPrice.argonPriceDropForTarget;
      if (drop.gt(0) && shortfall.gt(0)) {
        if (shortfall.gte(drop)) dailyReturn = lowPrice.targetDailyReturn;
        else {
          const fraction = bigNumberToBigInt(drop.minus(shortfall).div(drop).times(FIXED_U128_ONE));
          dailyReturn =
            lowPrice.targetDailyReturn +
            fixedU128Multiply(bigIntMax(0n, policy.targetDailyReturn - lowPrice.targetDailyReturn), fraction);
        }
      }
    }
    let argonotValue = 0n;
    if (!this.argonotParticipation?.factor.isZero()) {
      const capacity = bigIntMin(
        U128_MAX,
        position.securitization * BigInt(this.constants.argonotSecuritizationMultiplier),
      );
      argonotValue = bigIntMin(position.argonotSecuritizationInMicrogons, capacity);
    }
    const threshold = fixedU128Multiply(dailyReturn, bigIntMin(U128_MAX, position.securitization + argonotValue));
    const excess = bigIntMax(0n, proposed - threshold);
    return proposed - excess + bigNumberToBigInt(policy.excessRewardPayoutPercent.times(excess));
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

    const multiplier = BigInt(this.constants.argonotSecuritizationMultiplier);
    const argonotCapacity = bigIntMin(U128_MAX, securitization * multiplier);
    const argonotValue = bigIntMin(argonotSecuritizationInMicrogons, argonotCapacity);
    let argonotUtilization = 0n;
    if (argonotCapacity > 0n) argonotUtilization = fixedU128Rational(argonotValue, argonotCapacity);

    const maximumRate = bigNumberToBigInt(this.constants.percentForVaultPool.times(FIXED_U128_ONE));
    const minimumRate = bigNumberToBigInt(this.constants.minimumVaultProfitPercent.times(FIXED_U128_ONE));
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
