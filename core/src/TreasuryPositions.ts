import type { LiveQueryRecord, RuntimeQueryResult, CurrentRuntimeQueries } from '@argonprotocol/runtime-client';
import type { ArgonClient, ArgonCurrentQueryClient } from './MainchainClients.js';
import type { RuntimeEvent } from './TxResult.js';
import { bigIntMax, bigIntMin, bigNumberToBigInt } from './utils.js';
import { FIXED_U128_ONE, U128_MAX, fixedU128Divide, fixedU128Multiply, fixedU128Rational } from './FixedU128.js';
import { JsonExt } from './JsonExt.js';

type Position = NonNullable<LiveQueryRecord<'treasuryPositions', 'positionsByAccount'>>;
type Indexes = RuntimeQueryResult<CurrentRuntimeQueries['treasuryPositions']['earningsIndexes']>;
type MintIndex = RuntimeQueryResult<CurrentRuntimeQueries['treasuryPositions']['miningMintIndex']>;
type MiningPosition = Extract<Position, { readonly uncollectedMiningProfit: unknown }>;
type MiningReward = NonNullable<MiningPosition['pendingMiningRewards'][number]>;
type MiningAmounts = Pick<MutableCollectAmounts, 'miningEarnings' | 'miningMints' | 'miningMicronots'>;
type EarningsDependencies = {
  rewardOwners?: ReadonlySet<string>;
  watchesActivation?: boolean;
  watchesCurrentPrice: boolean;
  priceExpiresAtTick?: number;
};
export type CollectAmounts = Position['collectAccrued'];
export type CollectCategory = keyof CollectAmounts;
type MutableCollectAmounts = { -readonly [Category in CollectCategory]: bigint };
export type AccountEarnings = Awaited<ReturnType<TreasuryPositions['readAccounts']>>[number];
export type CollectionEstimatePartialReason =
  | 'pending-mining-rewards'
  | 'pending-bid-cost-recovery'
  | 'unsettled-mining-mints'
  | 'pending-pool-settlement'
  | 'bounded-index-settlement'
  | 'vault-collection';
export type CollectionEstimateBasis = {
  settledGross: CollectAmounts;
  withheldToDate: CollectAmounts;
  pendingBidCostRecovery: CollectAmounts;
  /** Exclusive earning-frame boundary of the mining profit already held for Collect. */
  miningSettledThroughFrame?: number;
  partialReasons: readonly CollectionEstimatePartialReason[];
};

export const collectCategories = [
  'bondEarnings',
  'stakeEarnings',
  'bitcoinEarnings',
  'stabilizerPoolEarnings',
  'stabilizerBuyEarnings',
  'liquidRepaymentEarnings',
  'vaultEarnings',
  'miningEarnings',
  'miningMints',
  'miningMicronots',
] as const satisfies readonly CollectCategory[];

export function emptyCollectAmounts(): MutableCollectAmounts {
  return Object.fromEntries(collectCategories.map(category => [category, 0n])) as MutableCollectAmounts;
}

export function totalCollectArgons(amounts: CollectAmounts): bigint {
  return collectCategories.reduce((sum, category) => {
    if (category === 'miningMicronots') return sum;
    return sum + amounts[category];
  }, 0n);
}

export function sumCollectedEarnings(events: readonly RuntimeEvent[]): CollectAmounts {
  const amounts = { ...emptyCollectAmounts() };
  for (const event of events) {
    if (event.section !== 'treasuryPositions' || event.method !== 'Collected') continue;
    for (const category of collectCategories) amounts[category] += event.data.amounts[category];
  }
  return amounts;
}

/** Project only settled gross earnings. The caller supplies the share from the same runtime snapshot. */
export function estimateCollectionPayout(basis: CollectionEstimateBasis, rewardShareParts: number) {
  const payableFromSettled = { ...emptyCollectAmounts() };
  const withheldFromSettled = { ...emptyCollectAmounts() };
  for (const category of collectCategories) {
    payableFromSettled[category] = (basis.settledGross[category] * BigInt(rewardShareParts)) / 1_000_000n;
    withheldFromSettled[category] = basis.settledGross[category] - payableFromSettled[category];
  }
  return {
    status: basis.partialReasons.length ? ('partial' as const) : ('complete' as const),
    settledGross: basis.settledGross,
    payableFromSettled,
    withheldFromSettled,
    partialReasons: basis.partialReasons,
  };
}

/** Current account earnings; historical translation remains with account recovery. */
export class TreasuryPositions {
  // Match invalidation to the earnings array the wallet actually cached.
  private readonly snapshotDependencies = new WeakMap<object, EarningsDependencies>();
  private poolPositions = new Map<
    string,
    NonNullable<RuntimeQueryResult<CurrentRuntimeQueries['stabilizerPools']['positionIdsByAccount']>>
  >();
  private poolSettlement?: { key: string; accounts: ReadonlySet<string> };
  private readonly indexedEarnings = new Map<
    string,
    { key: string; result: Awaited<ReturnType<typeof TreasuryPositions.readIndexedEarnings>> }
  >();

  /** Split one earning frame before the commitment share; bid recovery is never shared. */
  public static calculateMiningFrameProfit({
    microgons,
    micronots,
    mints,
    cost,
    argonotPrice,
  }: Pick<MiningReward, 'microgons' | 'micronots'> & {
    mints: bigint;
    cost: bigint;
    argonotPrice?: bigint;
  }): MiningAmounts {
    let argonotValue: bigint | undefined;
    if (micronots === 0n) argonotValue = 0n;
    else if (argonotPrice !== undefined) {
      const value = (micronots * argonotPrice) / 1_000_000n;
      if (value <= U128_MAX) argonotValue = value;
    }

    const argonValue = bigIntMin(U128_MAX, microgons + mints);
    let argonShare = FIXED_U128_ONE;
    if (cost > 0n) {
      argonShare = argonValue === 0n ? 0n : fixedU128Rational(bigIntMax(0n, argonValue - cost), argonValue);
    }

    const unpaidCost = bigIntMax(0n, cost - argonValue);
    let argonotShare = FIXED_U128_ONE;
    if (unpaidCost > 0n) {
      if (argonotValue !== undefined && argonotValue > 0n) {
        argonotShare = fixedU128Rational(bigIntMax(0n, argonotValue - unpaidCost), argonotValue);
      } else {
        argonotShare = 0n;
      }
    }

    return {
      miningEarnings: (microgons * argonShare) / FIXED_U128_ONE,
      miningMints: (mints * argonShare) / FIXED_U128_ONE,
      miningMicronots: (micronots * argonotShare) / FIXED_U128_ONE,
    };
  }

  public static buildCollectTx(client: ArgonClient, { account }: { account?: string } = {}) {
    if (account) return client.tx.treasuryPositions.collectFor(account);
    return client.tx.treasuryPositions.collect();
  }

  public static async validateCollectAccounts(
    client: ArgonCurrentQueryClient,
    { recipient, accounts }: { recipient: string; accounts: readonly string[] },
  ): Promise<void> {
    const addresses = [
      ...new Set(
        [recipient, ...accounts].map(address => client.registry.createType('AccountId32', address).toString()),
      ),
    ];
    if (addresses.length === 1) return;
    const [operationalAccounts, linkedOwners] = await Promise.all([
      client.query.operationalAccounts.operationalAccounts.multi(addresses),
      client.query.operationalAccounts.operationalAccountBySubAccount.multi(addresses),
    ]);
    // The runtime recognizes an operational account itself before checking its linked-account lookup.
    const owners = addresses.map((address, index) => (operationalAccounts?.[index] ? address : linkedOwners?.[index]));
    const recipientOwner = owners[0];
    if (!recipientOwner || owners.slice(1).some(owner => owner !== recipientOwner)) {
      throw new Error(
        'Link the earning accounts to the receiving wallet before collecting. Complete operational registration or select the wallet already registered with them.',
      );
    }
  }

  public async readAccounts(
    client: ArgonCurrentQueryClient,
    accounts: readonly string[],
    { frameId, tick, refreshPools = true }: { frameId?: number; tick?: number; refreshPools?: boolean } = {},
  ) {
    const indexes = await client.query.treasuryPositions.earningsIndexes();
    const [positions, mintIndex, poolPositions] = await Promise.all([
      client.query.treasuryPositions.positionsByAccount.multi(accounts),
      client.query.treasuryPositions.miningMintIndex(),
      client.query.stabilizerPools.positionIdsByAccount.multi(accounts),
    ]);
    this.poolPositions = new Map(accounts.map((account, index) => [account, poolPositions[index] ?? []]));
    const pendingRewards = positions.map(position => {
      const pending = position && 'pendingMiningRewards' in position ? position.pendingMiningRewards : undefined;
      return pending && 'frameId' in pending ? [pending] : (pending ?? []);
    });
    const hasPoolPositions = poolPositions.some(owned => owned.length);
    if (
      frameId === undefined &&
      (hasPoolPositions || pendingRewards.some(rewards => rewards.some(reward => reward !== null)))
    ) {
      frameId = (await client.query.miningSlot.nextFrameId()) - 1;
    }

    let poolSettlement: ReadonlySet<string> = new Set();
    if (hasPoolPositions) {
      const key = JsonExt.stringify([frameId, [...this.poolPositions]]);
      if (refreshPools || this.poolSettlement?.key !== key) {
        this.poolSettlement = { key, accounts: await this.readPoolSettlement(client, frameId!) };
      }
      poolSettlement = this.poolSettlement.accounts;
    }
    for (const account of this.indexedEarnings.keys()) {
      if (!accounts.includes(account)) this.indexedEarnings.delete(account);
    }

    const dependencies: EarningsDependencies = { watchesCurrentPrice: false };
    const mining = await this.readMiningEarnings(client, {
      positions,
      pendingRewards,
      mintIndex,
      frameId,
      tick,
      dependencies,
    });
    const earnings = await Promise.all(
      positions.map(async (position, index) => {
        if (!position) {
          const partialReasons: CollectionEstimatePartialReason[] = [];
          if (poolSettlement.has(accounts[index])) partialReasons.push('pending-pool-settlement');
          const collectionEstimateBasis: CollectionEstimateBasis = {
            settledGross: emptyCollectAmounts(),
            withheldToDate: emptyCollectAmounts(),
            pendingBidCostRecovery: emptyCollectAmounts(),
            partialReasons,
          };
          return {
            account: accounts[index],
            earningsStartFrame: indexes.startFrame,
            available: emptyCollectAmounts(),
            collected: emptyCollectAmounts(),
            collectionEstimateBasis,
            hasMoreIndexedEarnings: false,
            hasPoolPositions: (poolPositions[index]?.length ?? 0) > 0,
            canSettlePoolEarnings: poolSettlement.has(accounts[index]),
          };
        }
        // Funded quantity boundaries are immutable. A new mining accrual must not reread the same queue.
        const key = JsonExt.stringify([
          position.earningPositions,
          indexes,
          client.consts.treasuryPositions.maxEarningChangesPerCall,
        ]);
        let indexed = this.indexedEarnings.get(accounts[index]);
        if (indexed?.key !== key) {
          const result = await TreasuryPositions.readIndexedEarnings(
            client,
            accounts[index],
            {
              ...position,
              collectAccrued: emptyCollectAmounts(),
            },
            indexes,
          );
          indexed = { key, result };
          this.indexedEarnings.set(accounts[index], indexed);
        }
        const available = { ...position.collectAccrued };
        for (const category of collectCategories) available[category] += indexed.result.available[category];
        const { hasMoreIndexedEarnings } = indexed.result;
        const pendingMints =
          bigIntMax(0n, mintIndex.microgonsPerSeat - position.miningMintCheckpoint) * BigInt(position.miningSeats);

        const settledGross = { ...position.collectAccrued };
        for (const category of collectCategories) settledGross[category] += indexed.result.available[category];
        const pendingBidCostRecovery = { ...emptyCollectAmounts() };
        let withheldToDate = emptyCollectAmounts();
        if ('uncollectedMiningProfit' in position) {
          const profit = position.uncollectedMiningProfit;
          settledGross.miningEarnings = profit.blockRewardMicrogons;
          settledGross.miningMints = profit.expansionMintMicrogons;
          settledGross.miningMicronots = profit.blockRewardMicronots;
          pendingBidCostRecovery.miningEarnings = bigIntMax(
            0n,
            position.collectAccrued.miningEarnings - profit.blockRewardMicrogons,
          );
          pendingBidCostRecovery.miningMints = bigIntMax(
            0n,
            position.collectAccrued.miningMints - profit.expansionMintMicrogons,
          );
          pendingBidCostRecovery.miningMicronots = bigIntMax(
            0n,
            position.collectAccrued.miningMicronots - profit.blockRewardMicronots,
          );
          withheldToDate = position.withheld;
        }

        const partialReasons: CollectionEstimatePartialReason[] = [];
        if (collectCategories.some(category => pendingBidCostRecovery[category] > 0n)) {
          partialReasons.push('pending-bid-cost-recovery');
        }
        if (hasMoreIndexedEarnings) partialReasons.push('bounded-index-settlement');
        if (pendingMints > 0n) partialReasons.push('unsettled-mining-mints');
        if (poolSettlement.has(accounts[index])) partialReasons.push('pending-pool-settlement');
        if (settledGross.vaultEarnings > 0n) partialReasons.push('vault-collection');
        if (pendingRewards[index].some(Boolean)) partialReasons.push('pending-mining-rewards');
        const miningSettledThroughFrame =
          frameId === undefined || pendingMints > 0n
            ? undefined
            : Math.min(frameId, ...pendingRewards[index].flatMap(reward => (reward ? [reward.frameId] : [])));
        const collectionEstimateBasis: CollectionEstimateBasis = {
          settledGross,
          withheldToDate,
          pendingBidCostRecovery,
          miningSettledThroughFrame,
          partialReasons,
        };
        Object.assign(available, mining[index]);
        return {
          account: accounts[index],
          earningsStartFrame: indexes.startFrame,
          available,
          collected: position.collected,
          collectionEstimateBasis,
          hasMoreIndexedEarnings,
          hasPoolPositions: (poolPositions[index]?.length ?? 0) > 0,
          canSettlePoolEarnings: poolSettlement.has(accounts[index]),
        };
      }),
    );
    const payingAccounts = earnings.flatMap((earning, index) =>
      hasMiningProfit(positions[index]) && collectCategories.some(category => earning.available[category] > 0n)
        ? [earning.account]
        : [],
    );
    const shares = await this.readRewardShares(client, { accounts: payingAccounts, frameId, dependencies });
    for (const earning of earnings) {
      const share = shares.get(earning.account);
      if (share === undefined) continue;
      for (const category of collectCategories)
        earning.available[category] = (earning.available[category] * share) / 1_000_000n;
    }
    this.snapshotDependencies.set(earnings, dependencies);
    return earnings;
  }

  public isEarningsSnapshotStale(earnings: readonly AccountEarnings[], tick: number): boolean {
    const expires = this.snapshotDependencies.get(earnings)?.priceExpiresAtTick;
    return expires !== undefined && tick >= expires;
  }

  /** Current membership identifies pool changes that omit their beneficiary. */
  public isAccountEvent(
    event: RuntimeEvent,
    accounts: readonly string[],
    { poolsOnly = false, earnings }: { poolsOnly?: boolean; earnings?: readonly AccountEarnings[] } = {},
  ): boolean {
    if (event.section === 'treasuryPositions') {
      if (event.method === 'FrameEarningsIndexed') return true;
      if (poolsOnly && event.method !== 'Collected') return false;
      return 'account' in event.data && accounts.includes(event.data.account);
    }
    if (!poolsOnly) {
      const dependencies = earnings ? this.snapshotDependencies.get(earnings) : undefined;
      const owns = (account?: string) => account !== undefined && dependencies?.rewardOwners?.has(account) === true;
      if (event.section === 'accountCommitments') {
        if (event.method === 'Activated') return dependencies?.watchesActivation === true;
        return event.method === 'CommitmentChanged' && owns(event.data.defaultAccount);
      }
      if (event.section === 'accountSecurity') {
        if (event.method === 'GroupLinked') return owns(event.data.defaultAccount);
        return event.method === 'FeeWalletsLinked' && (owns(event.data.account) || event.data.wallets.some(owns));
      }
      if (event.section === 'operationalAccounts' && event.method === 'OperationalAccountRegistered') {
        const { operationalAccount, vaultAccount, miningAccount } = event.data;
        return owns(operationalAccount) || owns(vaultAccount) || owns(miningAccount);
      }
      if (event.section === 'priceIndex')
        return event.method === 'NewIndex' && dependencies?.watchesCurrentPrice === true;
    }
    if (event.section !== 'stabilizerPools') return false;

    let position;
    if (event.method === 'PositionCheckpointed') {
      if (accounts.includes(event.data.checkpoint.beneficiary)) return true;
      position = { positionManager: event.data.positionManager, uniswapNftId: event.data.tokenId };
    } else if ('position' in event.data) {
      if ('account' in event.data && accounts.includes(event.data.account)) return true;
      position = event.data.position;
    }
    if (!position) return false;
    // A report can arrive while the first membership snapshot is still loading.
    if (accounts.some(account => !this.poolPositions.has(account))) return true;
    return accounts.some(account =>
      this.poolPositions
        .get(account)
        ?.some(
          owned => owned.positionManager === position.positionManager && owned.uniswapNftId === position.uniswapNftId,
        ),
    );
  }

  /** Mirrors the runtime's bounded settlement, including fractional carry at quantity changes. */
  public static async readIndexedEarnings(
    client: ArgonCurrentQueryClient,
    account: string,
    position: Position,
    indexes: Indexes,
  ) {
    const amounts = { ...position.collectAccrued };
    const earning = structuredClone(position.earningPositions);
    const maxChanges = client.consts.treasuryPositions.maxEarningChangesPerCall;
    let changes = 0;
    while (
      earning.nextChangeFrame !== null &&
      indexes.lastProcessedFrame !== null &&
      indexes.lastProcessedFrame >= earning.nextChangeFrame - 1 &&
      changes < maxChanges
    ) {
      const frame = earning.nextChangeFrame;
      const [boundary, change] = await Promise.all([
        client.query.treasuryPositions.earningsIndexesAtFrameStart(frame),
        client.query.treasuryPositions.earningPositionChanges(account, frame),
      ]);
      if (!boundary?.values || !change) throw new Error('An account earnings boundary is temporarily unavailable.');

      settleEarnings(amounts, earning, boundary.values);
      Object.assign(earning.bonds, { quantity: change.quantities.bonds });
      Object.assign(earning.stakes, { quantity: change.quantities.stakes });
      Object.assign(earning.bitcoinLiquidity, { quantity: change.quantities.fissionLiquidity });
      Object.assign(earning, { nextChangeFrame: change.nextFrame });
      changes += 1;
    }

    const hasReadyChange =
      earning.nextChangeFrame !== null &&
      indexes.lastProcessedFrame !== null &&
      indexes.lastProcessedFrame >= earning.nextChangeFrame - 1;
    if (!hasReadyChange) settleEarnings(amounts, earning, indexes.values);
    return { available: amounts, hasMoreIndexedEarnings: hasReadyChange };
  }

  private async readMiningEarnings(
    client: ArgonCurrentQueryClient,
    {
      positions,
      pendingRewards,
      mintIndex,
      frameId,
      tick,
      dependencies,
    }: {
      positions: readonly (Position | null)[];
      pendingRewards: readonly (readonly (MiningReward | null)[])[];
      mintIndex: MintIndex;
      frameId?: number;
      tick?: number;
      dependencies: EarningsDependencies;
    },
  ): Promise<MiningAmounts[]> {
    const needsMintHistory = positions.some(
      position =>
        hasMiningProfit(position) &&
        position.miningSeats > 0 &&
        mintIndex.microgonsPerSeat > position.miningMintCheckpoint,
    );
    const mintFrames = needsMintHistory ? await client.query.treasuryPositions.miningMintPerSeatByFrame() : [];
    if (mintFrames === null) throw new Error('Mining mint history is temporarily unavailable.');
    const plans = positions.map((position, index) => {
      const profit = hasMiningProfit(position) ? position.uncollectedMiningProfit : undefined;
      const amounts: MiningAmounts = {
        miningEarnings: profit?.blockRewardMicrogons ?? position?.collectAccrued.miningEarnings ?? 0n,
        miningMints: profit?.expansionMintMicrogons ?? position?.collectAccrued.miningMints ?? 0n,
        miningMicronots: profit?.blockRewardMicronots ?? position?.collectAccrued.miningMicronots ?? 0n,
      };
      const frames: (MiningReward & { mints: bigint })[] = [];
      if (!position) return { amounts, frames, cost: 0n };
      const unassignedMints =
        bigIntMax(0n, mintIndex.microgonsPerSeat - position.miningMintCheckpoint) * BigInt(position.miningSeats);
      if (!profit) {
        amounts.miningMints += unassignedMints;
        for (const pending of pendingRewards[index]) {
          if (pending && pending.frameId < frameId!) {
            amounts.miningEarnings += pending.microgons;
            amounts.miningMicronots += pending.micronots;
          }
        }
        return { amounts, frames, cost: 0n };
      }

      const pending = new Map(
        pendingRewards[index].filter(reward => reward !== null).map(reward => [reward.frameId, reward]),
      );
      if (unassignedMints > 0n) {
        let frameEndIndex = mintIndex.microgonsPerSeat;
        for (const mint of [...mintFrames].reverse()) {
          if (frameEndIndex <= position.miningMintCheckpoint) break;
          const reward = pending.get(mint.frameId);
          pending.delete(mint.frameId);
          frames.push({
            frameId: mint.frameId,
            microgons: reward?.microgons ?? 0n,
            micronots: reward?.micronots ?? 0n,
            mints: mint.microgonsPerSeat * BigInt(position.miningSeats),
          });
          frameEndIndex = bigIntMax(0n, frameEndIndex - mint.microgonsPerSeat);
        }
      }
      const closedThrough = Math.min(
        (frameId ?? 0) - 1,
        Math.max(mintIndex.lastProcessedFrame ?? -1, (frameId ?? 0) - 2),
      );
      for (const reward of pending.values()) {
        if (reward.frameId <= closedThrough) frames.push({ ...reward, mints: 0n });
      }
      const basis = 'miningCostBasisMicrogons' in position ? position.miningCostBasisMicrogons : 0n;
      const cost = basis === 0n ? 0n : basis / BigInt(Math.max(1, client.consts.miningSlot.framesPerMiningTerm));
      return { amounts, frames, cost };
    });

    const priceFrames = [
      ...new Set(
        plans.flatMap(plan =>
          plan.cost > 0n ? plan.frames.filter(frame => frame.micronots > 0n).map(frame => frame.frameId) : [],
        ),
      ),
    ];
    const prices = new Map<number, bigint | undefined>();
    if (priceFrames.length) {
      const retained = await client.query.treasuryPositions.miningArgonotPriceByFrame.multi(priceFrames);
      if (retained === null) throw new Error('Mining frame prices are temporarily unavailable.');
      priceFrames.forEach((frame, index) => {
        const price = retained[index]?.microgonsPerArgonot;
        prices.set(frame, price && price > 0n ? price : undefined);
      });
      const missing = priceFrames.filter(frame => prices.get(frame) === undefined);
      if (missing.length) {
        const averages = await client.query.priceIndex.historicArgonotAverageByFrame();
        for (const frame of missing) {
          const average = averages[String(frame)];
          if (average > 0n) prices.set(frame, average);
        }
      }
      const needsCurrent = priceFrames.filter(frame => prices.get(frame) === undefined);
      if (needsCurrent.length) {
        dependencies.watchesCurrentPrice = true;
        const [quote, currentTick] = await Promise.all([
          client.query.priceIndex.current(),
          tick === undefined ? client.query.ticks.currentTick() : Promise.resolve(tick),
        ]);
        const maxAge = client.consts.priceIndex.maxDowntimeTicksBeforeReset;
        if (
          quote &&
          quote.tick >= Math.max(0, currentTick - maxAge) &&
          quote.argonUsdPrice.gt(0) &&
          quote.argonotUsdPrice.gt(0)
        ) {
          const ratio = fixedU128Divide(
            bigNumberToBigInt(quote.argonotUsdPrice.times(FIXED_U128_ONE.toString())),
            bigNumberToBigInt(quote.argonUsdPrice.times(FIXED_U128_ONE.toString())),
          );
          const price = ratio === undefined ? 0n : bigIntMin(U128_MAX, (ratio * 1_000_000n) / FIXED_U128_ONE);
          if (price > 0n) {
            dependencies.priceExpiresAtTick = quote.tick + maxAge + 1;
            for (const frame of needsCurrent) prices.set(frame, price);
          }
        }
      }
    }
    for (const { amounts, frames, cost } of plans) {
      for (const frame of frames) {
        const price = prices.get(frame.frameId);
        const profit = TreasuryPositions.calculateMiningFrameProfit({ ...frame, cost, argonotPrice: price });
        amounts.miningEarnings = bigIntMin(U128_MAX, amounts.miningEarnings + profit.miningEarnings);
        amounts.miningMints = bigIntMin(U128_MAX, amounts.miningMints + profit.miningMints);
        amounts.miningMicronots = bigIntMin(U128_MAX, amounts.miningMicronots + profit.miningMicronots);
      }
    }
    return plans.map(plan => plan.amounts);
  }

  private async readRewardShares(
    client: ArgonCurrentQueryClient,
    {
      accounts,
      frameId,
      dependencies,
    }: { accounts: readonly string[]; frameId?: number; dependencies: EarningsDependencies },
  ): Promise<Map<string, bigint>> {
    const shares = new Map<string, bigint>();
    if (!accounts.length) return shares;
    if (!(await client.query.accountCommitments.activated())) {
      dependencies.watchesActivation = true;
      return shares;
    }
    const constants = client.consts.accountCommitments;
    const base = bigNumberToBigInt(constants.baseRewardShare.times(1_000_000));
    const supply = await client.query.accountCommitments.circulationAtFrameStart();
    if (supply === null || supply >= constants.programExitCirculation) {
      for (const account of accounts) shares.set(account, supply === null ? base : 1_000_000n);
      return shares;
    }

    const managed = await client.query.accountSecurity.managedWalletOwnerByAccount.multi(accounts);
    if (managed === null) throw new Error('Account reward ownership is temporarily unavailable.');
    const primaryByAccount = new Map(accounts.map((account, index) => [account, managed[index] ?? account]));
    const primaries = [...new Set(primaryByAccount.values())];
    const [direct, linked] = await Promise.all([
      client.query.operationalAccounts.operationalAccounts.multi(primaries),
      client.query.operationalAccounts.operationalAccountBySubAccount.multi(primaries),
    ]);
    if (linked === null) throw new Error('Account reward ownership is temporarily unavailable.');
    const operations = new Map(primaries.map((primary, index) => [primary, direct[index]] as const));
    const missingOwners = [
      ...new Set(
        linked.flatMap((owner, index) => (!direct[index] && owner !== null && !operations.has(owner) ? [owner] : [])),
      ),
    ];
    if (missingOwners.length) {
      const records = await client.query.operationalAccounts.operationalAccounts.multi(missingOwners);
      missingOwners.forEach((owner, index) => operations.set(owner, records[index]));
    }
    const defaults = new Map(
      primaries.map((primary, index) => [
        primary,
        operations.get(primary)?.vaultAccount ?? operations.get(linked[index] ?? '')?.vaultAccount ?? primary,
      ]),
    );
    const owners = [...new Set(defaults.values())];
    dependencies.rewardOwners = new Set([...accounts, ...primaries, ...missingOwners, ...owners]);
    const records = await client.query.accountCommitments.commitmentsByDefaultAccount.multi(owners);
    if (records === null) throw new Error('Account reward commitments are temporarily unavailable.');
    const commitments = new Map(owners.map((owner, index) => [owner, records[index].commitment]));
    if (frameId === undefined && records.some(record => record.commitment !== null))
      frameId = (await client.query.miningSlot.nextFrameId()) - 1;

    for (const account of accounts) {
      shares.set(account, base);
      const owner = defaults.get(primaryByAccount.get(account)!)!;
      const commitment = commitments.get(owner);
      if (!commitment) continue;
      const { initial, changedAtFrame, change } = commitment;
      const remaining = Math.max(0, initial.noticeFrames - Math.max(0, frameId! - changedAtFrame));
      let notice = initial.noticeFrames;
      let exit = initial.exitCirculation;
      if (change.type === 'Shorten') notice = Math.max(remaining, change.value.noticeFrames);
      if (change.type === 'Replace') {
        if (remaining > 0) notice = remaining;
        else if (change.value) ({ noticeFrames: notice, exitCirculation: exit } = change.value);
        else continue;
      }
      if (supply >= bigIntMin(exit, constants.programExitCirculation)) continue;
      const noticeStrength = fixedU128Rational(
        BigInt(Math.min(notice, constants.maxNoticeFrames)),
        BigInt(constants.maxNoticeFrames),
      );
      const exitStrength = fixedU128Rational(
        bigIntMin(exit, constants.programExitCirculation),
        constants.programExitCirculation,
      );
      const strength = bigIntMax((base * FIXED_U128_ONE) / 1_000_000n, fixedU128Multiply(noticeStrength, exitStrength));
      const progress = fixedU128Rational(supply, constants.programExitCirculation);
      const share = strength + fixedU128Multiply(FIXED_U128_ONE - strength, progress);
      shares.set(account, (share * 1_000_000n + FIXED_U128_ONE / 2n) / FIXED_U128_ONE);
    }
    return shares;
  }

  /** Offer settlement only when Collect can advance a proven frame or retire an expired enrollment. */
  private async readPoolSettlement(client: ArgonCurrentQueryClient, frameId: number): Promise<ReadonlySet<string>> {
    const constants = client.consts.stabilizerPools;
    const positions = [...this.poolPositions.values()].flat();
    const [registrations, checkpoints, continuations, starts] = await Promise.all([
      client.query.stabilizerPools.stabilizerPoolRegistrations.multi(positions),
      client.query.stabilizerPools.positionCheckpoints.multi(positions.map(p => [p.positionManager, p.uniswapNftId])),
      client.query.stabilizerPools.positionContinuations.multi(positions),
      client.query.stabilizerPools.stabilizerPoolFrameStartMillis(),
    ]);
    const oldestFrame = Math.max(0, frameId - constants.claimWindowFrames - 1);
    const frames = registrations.map((registration, index) => {
      const enrollment =
        registration?.type === 'Enrolled' ? registration.value : continuations[index]?.reportedEnrollment?.enrollment;
      return Math.max(oldestFrame, enrollment?.nextClaimFrameId ?? frameId);
    });
    const retired = continuations.flatMap(continuation =>
      continuation.earningPeriods.map(period => period.retiredPositionId),
    );
    const [rates, retiredCheckpoints] = await Promise.all([
      client.query.treasury.stabilizerPoolRewardFrames.multi(frames),
      retired.length
        ? client.query.stabilizerPools.positionCheckpoints.multi(retired.map(p => [p.positionManager, p.uniswapNftId]))
        : Promise.resolve([]),
    ]);
    const history = new Map(retired.map((position, index) => [JsonExt.stringify(position), retiredCheckpoints[index]]));
    const ready = new Set<string>();
    for (let index = 0; index < positions.length; index += 1) {
      const checkpoint = checkpoints[index];
      if (!checkpoint) throw new Error('A pool earnings checkpoint is temporarily unavailable.');
      const continuation = continuations[index];
      const report = continuation.reportedEnrollment;
      const registration = registrations[index];
      const enrollment = registration?.type === 'Enrolled' ? registration.value : report?.enrollment;
      if (!enrollment) continue;
      const frame = frames[index];
      const closed = report !== null && frameId >= report.recoveryDeadlineFrameId;
      if (closed && (report.reportedFrameId <= oldestFrame || enrollment.nextClaimFrameId >= report.reportedFrameId)) {
        ready.add(checkpoint.beneficiary);
        continue;
      }
      if (frame >= frameId - 1) continue;
      const end = starts[String(frame + 1)];
      const excluded = continuation.earningPeriods.some(period => period.excludedFrameId === frame);
      if (
        starts[String(frame)] === undefined ||
        end === undefined ||
        excluded ||
        (report && frame >= report.reportedFrameId)
      ) {
        ready.add(checkpoint.beneficiary);
        continue;
      }

      let firstEligibleFrame = enrollment.firstEligibleFrameId;
      let coverage = checkpoint.provenThroughBlock.timestampMillis;
      const periodIndex = continuation.earningPeriods.findIndex(period => frame < period.replacementStartFrameId);
      if (periodIndex >= 0) {
        const period = continuation.earningPeriods[periodIndex];
        const previous = history.get(JsonExt.stringify(period.retiredPositionId));
        const successorId = continuation.earningPeriods[periodIndex + 1]?.retiredPositionId;
        const successor = successorId ? history.get(JsonExt.stringify(successorId)) : checkpoint;
        if (!previous || !successor)
          throw new Error('A continued pool earnings checkpoint is temporarily unavailable.');
        firstEligibleFrame = period.firstEligibleFrameId;
        const proven = previous.provenThroughBlock;
        const maintained = successor.maintainedSinceBlock;
        coverage = bigIntMax(proven.timestampMillis, maintained.timestampMillis);
        if (frame + 1 === period.replacementStartFrameId) {
          coverage = successor.provenThroughBlock.timestampMillis;
        }
      }
      if (frame < firstEligibleFrame) {
        ready.add(checkpoint.beneficiary);
        continue;
      }
      if (end > coverage) {
        if (closed) ready.add(checkpoint.beneficiary);
        continue;
      }
      if (rates[index]?.type === 'Finalized') {
        ready.add(checkpoint.beneficiary);
      }
    }
    return ready;
  }
}

export function settleEarnings(
  amounts: { -readonly [Key in CollectCategory]: bigint },
  positions: Position['earningPositions'],
  indexes: Indexes['values'],
): void {
  for (const [source, category] of [
    ['bonds', 'bondEarnings'],
    ['stakes', 'stakeEarnings'],
    ['bitcoinLiquidity', 'bitcoinEarnings'],
  ] as const) {
    const position = positions[source];
    const rate = bigIntMax(0n, indexes[source] - position.checkpoint.index);
    const remainder =
      (((position.quantity % FIXED_U128_ONE) * (rate % FIXED_U128_ONE)) % FIXED_U128_ONE) +
      position.checkpoint.microgonRemainder;
    const amount = bigIntMin(U128_MAX, (rate * position.quantity) / FIXED_U128_ONE);
    amounts[category] = bigIntMin(
      U128_MAX,
      amounts[category] + bigIntMin(U128_MAX, amount + remainder / FIXED_U128_ONE),
    );
    Object.assign(position.checkpoint, {
      index: indexes[source],
      microgonRemainder: remainder % FIXED_U128_ONE,
    });
  }
}

function hasMiningProfit(position: Position | null): position is MiningPosition {
  return position !== null && 'uncollectedMiningProfit' in position;
}
