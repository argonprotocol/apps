import BigNumber from 'bignumber.js';
import BiddingCalculatorData from './BiddingCalculatorData.js';
import { annualizeCompoundedReturn } from './FinancialReturns.js';
import { bigIntAbs, bigIntCeil, bigIntMax, bigNumberToBigInt } from './utils.js';
import { type IBiddingRules } from './interfaces/IBiddingRules.js';
import { MICROGONS_PER_ARGON } from '@argonprotocol/mainchain';

const MICRONOTS_PER_ARGONOT = MICROGONS_PER_ARGON;

export default class BiddingCalculator {
  public data: BiddingCalculatorData;
  public biddingRules: IBiddingRules;

  public maximumBidAmount!: bigint;
  public maximumBidAPY!: number;

  private readonly onLoadSubscribers = new Set<() => void>();
  private hasCalculatedBidAmounts = false;
  private onFrameSubscription: Promise<{ unsubscribe: () => void }> | null = null;

  constructor(calculatorData: BiddingCalculatorData, biddingRules: IBiddingRules) {
    this.data = calculatorData;
    this.biddingRules = biddingRules;
  }

  public onLoad(callbackFn: () => void): { unsubscribe: () => void } {
    this.onLoadSubscribers.add(callbackFn);
    if (this.hasCalculatedBidAmounts) callbackFn();
    return {
      unsubscribe: () => {
        this.onLoadSubscribers.delete(callbackFn);

        if (this.onLoadSubscribers.size === 0) {
          void this.onFrameSubscription?.then(x => x.unsubscribe());
          this.onFrameSubscription = null;
        }
      },
    };
  }

  public unload(): void {
    void this.onFrameSubscription?.then(x => x.unsubscribe());
    this.onFrameSubscription = null;
    this.onLoadSubscribers.clear();
  }

  public async load(): Promise<void> {
    await this.data.miningFrames.load();
    let unsubscribeOnFailure: (() => void) | undefined;
    let isSubscriptionReady = false;
    this.onFrameSubscription ??= new Promise(async (resolve, reject) => {
      const subscription = this.data.miningFrames.onFrameId(async frameId => {
        try {
          await this.data.load(frameId);
          this.calculateBidAmounts();
          this.hasCalculatedBidAmounts = true;
          for (const callbackFn of this.onLoadSubscribers) {
            callbackFn();
          }
        } catch (err) {
          if (!isSubscriptionReady) {
            unsubscribeOnFailure?.();
            reject(err);
          } else {
            console.error('Error loading bidding calculator frame', err);
          }
          return;
        }
        if (!isSubscriptionReady) {
          isSubscriptionReady = true;
          resolve(subscription);
        }
      });
      unsubscribeOnFailure = subscription.unsubscribe;
    });
    try {
      await this.onFrameSubscription;
    } catch (error) {
      this.onFrameSubscription = null;
      throw error;
    }
  }

  public get expectedGrowthRewards(): bigint {
    return this.calculateRewardsThisSeat(
      this.biddingRules.argonCirculationGrowthPctMin,
      this.biddingRules.argonotPriceChangePctMin,
    );
  }

  public createEditableRules(): IBiddingRules {
    this.calculateBidAmounts();
    const rules = { ...this.biddingRules };

    // Save the same expected rates used by both the desktop preview and the bot.
    rules.argonCirculationGrowthPctMax = rules.argonCirculationGrowthPctMin;
    rules.argonotPriceChangePctMax = rules.argonotPriceChangePctMin;
    return rules;
  }

  public get rewardProjection() {
    const baseMicrogons = this.data.microgonsToMineThisSeat;
    const baseMicronots = this.data.micronotsToMineThisSeat;
    const mintedMicrogons = this.calculateMicrogonsToMintThisSeat(this.biddingRules.argonCirculationGrowthPctMin);
    const argonotValueMicrogons = this.micronotMinedAsMicrogonValue(this.biddingRules.argonotPriceChangePctMin);
    const circulationRate = this.convertAnnualToTenDayRate(this.biddingRules.argonCirculationGrowthPctMin);
    return {
      baseMicrogons,
      baseMicronots,
      mintedMicrogons,
      argonotValueMicrogons,
      totalMicrogons: baseMicrogons + mintedMicrogons + argonotValueMicrogons,
      projectedCirculationMicrogons: bigNumberToBigInt(
        BigNumber(this.data.microgonsInCirculation).multipliedBy(1 + circulationRate / 100),
      ),
      projectedArgonotPriceMicrogons: this.projectArgonotPrice(this.biddingRules.argonotPriceChangePctMin),
    };
  }

  public projectArgonotPrice(annualChangePct: number): bigint {
    const termRate = this.convertAnnualToTenDayRate(annualChangePct);
    return bigNumberToBigInt(BigNumber(this.data.microgonExchangeRateTo.ARGNOT).multipliedBy(1 + termRate / 100));
  }

  public annualArgonotPriceChange(projectedPriceMicrogons: bigint): number | undefined {
    const currentPrice = this.data.microgonExchangeRateTo.ARGNOT;
    if (currentPrice <= 0n) return;
    const ratio = BigNumber(projectedPriceMicrogons).dividedBy(currentPrice).toNumber();
    const annualChange = (Math.pow(ratio, 365 / 10) - 1) * 100;
    if (!Number.isFinite(annualChange) || (projectedPriceMicrogons > 0n && annualChange === -100)) return;
    // The saved annual rate must reproduce the entered price to the smallest monetary unit.
    if (bigIntAbs(this.projectArgonotPrice(annualChange) - projectedPriceMicrogons) > 1n) return;
    return annualChange;
  }

  public runProjections(rules: IBiddingRules): {
    estimatedSeats: number;
    microgonRequirement: bigint;
    micronotRequirement: bigint;
    capitalCommitment: bigint;
  } {
    const microgonsPerSeat = this.maximumBidAmount;
    const micronotsPerSeat = this.data.currentMicronotsForBid;

    // A new setup starts with the cost of one seat, independently of desktop alert preferences.
    const estimatedSeats =
      rules.initialCapitalCommitment === undefined
        ? 1n
        : this.calculateMaximumSeats(rules.initialCapitalCommitment, microgonsPerSeat, micronotsPerSeat);

    const microgonRequirement = bigIntCeil(estimatedSeats * microgonsPerSeat, 10_000n);
    const micronotRequirement = bigIntCeil(estimatedSeats * micronotsPerSeat, 10_000n);
    const micronotsAsMicrogons = this.micronotToMicrogon(micronotRequirement);
    const capitalCommitment = bigIntCeil(microgonRequirement + micronotsAsMicrogons, 10_000n);

    return {
      estimatedSeats: Number(estimatedSeats),
      microgonRequirement,
      micronotRequirement,
      capitalCommitment,
    };
  }

  private calculateMaximumSeats(capitalCommitment: bigint, microgonsPerSeat: bigint, micronotsPerSeat: bigint): bigint {
    if (capitalCommitment <= 0n) return 0n;

    const micronotsAsMicrogonsPerSeat = this.micronotToMicrogon(micronotsPerSeat);
    const totalCostPerSeat = microgonsPerSeat + micronotsAsMicrogonsPerSeat;
    if (totalCostPerSeat === 0n) return 0n;

    let seats = capitalCommitment / totalCostPerSeat;

    const maxPossibleSeats = BigInt(this.data.maxPossibleMiningSeatCount);
    if (maxPossibleSeats > 0n && seats > maxPossibleSeats) {
      seats = maxPossibleSeats;
    }

    return seats;
  }

  public updateBiddingRules(biddingRules: IBiddingRules) {
    this.biddingRules = biddingRules;
  }

  public calculateBidAmounts() {
    const allowedCost = BigNumber(this.expectedGrowthRewards)
      .multipliedBy(100)
      .dividedToIntegerBy(BigNumber(100).plus(this.biddingRules.minimumTenDayReturnPct));
    const collateralLoss = this.calculateCostOfArgonotBidLossInMicrogons(this.biddingRules.argonotPriceChangePctMin);
    const ceiling = allowedCost.minus(this.data.estimatedTransactionFee).minus(collateralLoss);
    this.maximumBidAmount = this.roundBidAmount(bigNumberToBigInt(ceiling));

    this.maximumBidAPY = this.calculateAPY();
  }

  private roundBidAmount(price: bigint): bigint {
    return bigIntMax(price - (price % this.data.allowedBidIncrementMicrogons), 0n);
  }

  private calculateCostOfArgonotBidLossInMicrogons(argonotPriceChangePct: number): bigint {
    if (argonotPriceChangePct >= 0) return 0n;

    const tenDayPercent = this.convertAnnualToTenDayRate(argonotPriceChangePct);
    const lossInMicronotsBn = BigNumber(this.data.currentMicronotsForBid).multipliedBy(tenDayPercent).dividedBy(100);

    // this will multiply times a loss, but we want to return a positive number
    const negativeLossMicrogons = this.micronotToMicrogon(bigNumberToBigInt(lossInMicronotsBn));
    return bigIntAbs(negativeLossMicrogons);
  }

  public meetsMinimumTenDayReturn(microgonsBid: bigint = this.maximumBidAmount): boolean {
    const collateralLoss = this.calculateCostOfArgonotBidLossInMicrogons(this.biddingRules.argonotPriceChangePctMin);
    const totalCost = microgonsBid + this.data.estimatedTransactionFee + collateralLoss;
    if (totalCost === 0n) return this.expectedGrowthRewards > 0n || this.biddingRules.minimumTenDayReturnPct === 0;
    return BigNumber(this.expectedGrowthRewards)
      .multipliedBy(100)
      .isGreaterThanOrEqualTo(
        BigNumber(totalCost).multipliedBy(BigNumber(100).plus(this.biddingRules.minimumTenDayReturnPct)),
      );
  }

  public calculateTenDayYield(microgonsBid: bigint = this.maximumBidAmount): number {
    const transactionFee = this.data.estimatedTransactionFee;

    const argonotPriceChangePct = this.biddingRules.argonotPriceChangePctMin;

    const costOfArgonotBidLossInMicrogons = this.calculateCostOfArgonotBidLossInMicrogons(argonotPriceChangePct);
    const totalCostBn = BigNumber(microgonsBid + transactionFee + costOfArgonotBidLossInMicrogons);

    const totalRewardsBn = BigNumber(this.expectedGrowthRewards);

    if (totalCostBn.isZero()) return totalRewardsBn.isZero() ? 0 : Infinity;
    let tenDayYield = totalRewardsBn.minus(totalCostBn).dividedBy(totalCostBn).multipliedBy(100).toNumber();

    if (tenDayYield < 1000) {
      tenDayYield = Math.round(tenDayYield * 100) / 100;
    } else {
      tenDayYield = Math.round(tenDayYield);
    }
    tenDayYield = Math.max(tenDayYield, -100);

    return tenDayYield;
  }

  public calculateAPY(microgonsBid: bigint = this.maximumBidAmount): number {
    const tenDayYield = this.calculateTenDayYield(microgonsBid);
    return annualizeCompoundedReturn(tenDayYield / 100, 10);
  }

  private calculateRewardsThisSeat(argonCirculationGrowthPct: number, argonotPriceChangePct: number): bigint {
    const microgonsToMine = this.data.microgonsToMineThisSeat;
    const microgonsToMint = this.calculateMicrogonsToMintThisSeat(argonCirculationGrowthPct);
    const micronotsMinedAsMicrogons = this.micronotMinedAsMicrogonValue(argonotPriceChangePct);
    return microgonsToMine + microgonsToMint + micronotsMinedAsMicrogons;
  }

  /**
   * Get the end-of-epoch value of the mined argonots as microgons, based on the price change percentage.
   * @param argonotPriceChangePct
   * @private
   */
  private micronotMinedAsMicrogonValue(argonotPriceChangePct: number): bigint {
    const tenDayPriceChangePct = this.convertAnnualToTenDayRate(argonotPriceChangePct);
    const micronots = this.data.micronotsToMineThisSeat;
    const asMicrogons = this.micronotToMicrogon(micronots);
    const priceChangeMultiplierBn = BigNumber(1 + tenDayPriceChangePct / 100);
    const microgonValueBn = BigNumber(asMicrogons).multipliedBy(priceChangeMultiplierBn);
    return bigNumberToBigInt(microgonValueBn);
  }

  private calculateMicrogonsToMintThisSeat(argonCirculationGrowthPct: number): bigint {
    if (!argonCirculationGrowthPct) return 0n;

    const tenDayCirculationGrowthPct = this.convertAnnualToTenDayRate(argonCirculationGrowthPct);
    const microgonsInCirculation = this.data.microgonsInCirculation;
    const epochMultiplier = tenDayCirculationGrowthPct / 100; // one epoch = 10 days

    const microgonsToMintThisEpochBn = BigNumber(microgonsInCirculation).multipliedBy(epochMultiplier);
    const microgonsToMintThisSeatBn =
      this.data.maxPossibleMiningSeatCount === 0
        ? BigNumber(0)
        : microgonsToMintThisEpochBn.dividedBy(this.data.maxPossibleMiningSeatCount);
    return bigNumberToBigInt(microgonsToMintThisSeatBn);
  }

  private micronotToMicrogon(micronots: bigint): bigint {
    if (!micronots) return 0n;
    const argonotsBn = BigNumber(micronots).dividedBy(MICRONOTS_PER_ARGONOT);
    const microgonsBn = argonotsBn.multipliedBy(this.data.microgonExchangeRateTo.ARGNOT);
    return bigNumberToBigInt(microgonsBn);
  }

  private convertAnnualToTenDayRate(annualPct: number): number {
    if (annualPct < -100) {
      throw new RangeError('annualPct cannot go lower than -100');
    }

    const annualFactor = 1 + annualPct / 100;
    const periodsPerYear = 365 / 10;
    const rate = Math.pow(annualFactor, 1 / periodsPerYear) - 1;

    return rate * 100;
  }
}
