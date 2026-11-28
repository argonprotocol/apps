import type { CurrentRuntimeQueries, RuntimeQueryResult } from '@argonprotocol/runtime-client';
import type { ArgonClient, ArgonCurrentQueryClient } from './MainchainClients.js';
import type { RuntimeEvent } from './TxResult.js';
import type { PreviousRuntimeSpec } from './runtimeCompatibility.js';
import { bigIntMax, bigIntMin } from './utils.js';
import { FIXED_U128_ONE, U128_MAX } from './FixedU128.js';
import { JsonExt } from './JsonExt.js';

type Position = NonNullable<RuntimeQueryResult<CurrentRuntimeQueries['treasuryPositions']['positionsByAccount']>>;
type Indexes = RuntimeQueryResult<CurrentRuntimeQueries['treasuryPositions']['earningsIndexes']>;
export type CollectAmounts = Position['collectAccrued'];
export type CollectCategory = keyof CollectAmounts;
export type AccountEarnings = NonNullable<Awaited<ReturnType<TreasuryPositions['readAccounts']>>>[number];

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

export function emptyCollectAmounts(): CollectAmounts {
  return Object.fromEntries(collectCategories.map(category => [category, 0n])) as CollectAmounts;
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

/** Current account earnings; historical translation remains with account recovery. */
export class TreasuryPositions {
  private poolPositions = new Map<
    string,
    NonNullable<RuntimeQueryResult<CurrentRuntimeQueries['stabilizerPools']['positionIdsByAccount']>>
  >();
  private poolSettlement?: { key: string; accounts: ReadonlySet<string> };
  private readonly indexedEarnings = new Map<
    string,
    { key: string; result: Awaited<ReturnType<typeof TreasuryPositions.readIndexedEarnings>> }
  >();

  public static buildCollectTx(client: ArgonClient, { vaultId, account }: { vaultId?: number; account?: string } = {}) {
    const transactions = client.tx as typeof client.tx & PreviousRuntimeSpec.Transactions<'promise'>;
    if (account) {
      if (!transactions.treasuryPositions?.collectFor)
        throw new Error('Collecting linked earnings requires a network runtime upgrade.');
      return transactions.treasuryPositions.collectFor(account);
    }
    if (transactions.treasuryPositions?.collect) return transactions.treasuryPositions.collect();
    if (vaultId === undefined) throw new Error('Collect requires a network runtime upgrade.');
    return transactions.vaults.collect(vaultId);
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
    { frameId, refreshPools = true }: { frameId?: number; refreshPools?: boolean } = {},
  ) {
    const indexes = await client.query.treasuryPositions.earningsIndexes();
    if (!indexes) return;

    const [positions, mintIndex, poolPositions] = await Promise.all([
      client.query.treasuryPositions.positionsByAccount.multi(accounts),
      client.query.treasuryPositions.miningMintIndex(),
      client.query.stabilizerPools.positionIdsByAccount.multi(accounts),
    ]);
    if (!mintIndex) throw new Error('Mining earnings are temporarily unavailable.');
    this.poolPositions = new Map(accounts.map((account, index) => [account, poolPositions?.[index] ?? []]));
    let poolSettlement: ReadonlySet<string> = new Set();
    if (poolPositions?.some(owned => owned.length)) {
      frameId ??= (await client.query.miningSlot.nextFrameId()) - 1;
      const key = JsonExt.stringify([frameId, [...this.poolPositions]]);
      if (refreshPools || this.poolSettlement?.key !== key) {
        this.poolSettlement = { key, accounts: await this.readPoolSettlement(client, frameId) };
      }
      poolSettlement = this.poolSettlement.accounts;
    }
    for (const account of this.indexedEarnings.keys()) {
      if (!accounts.includes(account)) this.indexedEarnings.delete(account);
    }

    return await Promise.all(
      positions.map(async (position, index) => {
        if (!position || !('collectAccrued' in position)) {
          return {
            account: accounts[index],
            earningsStartFrame: indexes.startFrame,
            available: emptyCollectAmounts(),
            collected: emptyCollectAmounts(),
            hasMoreIndexedEarnings: false,
            hasPoolPositions: (poolPositions?.[index]?.length ?? 0) > 0,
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
        available.miningMints +=
          bigIntMax(0n, mintIndex.microgonsPerSeat - position.miningMintCheckpoint) * BigInt(position.miningSeats);
        return {
          account: accounts[index],
          earningsStartFrame: indexes.startFrame,
          available,
          collected: position.collected,
          hasMoreIndexedEarnings,
          hasPoolPositions: (poolPositions?.[index]?.length ?? 0) > 0,
          canSettlePoolEarnings: poolSettlement.has(accounts[index]),
        };
      }),
    );
  }

  /** Current membership identifies pool changes that omit their beneficiary. */
  public isAccountEvent(event: RuntimeEvent, accounts: readonly string[], poolsOnly = false): boolean {
    if (event.section === 'treasuryPositions') {
      if (event.method === 'FrameEarningsIndexed') return true;
      if (poolsOnly && event.method !== 'Collected') return false;
      return 'account' in event.data && accounts.includes(event.data.account);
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
    if (maxChanges === undefined) throw new Error('The network does not support account earnings settlement.');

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
  /** Offer settlement only when Collect can advance a proven frame or retire an expired enrollment. */
  private async readPoolSettlement(client: ArgonCurrentQueryClient, frameId: number): Promise<ReadonlySet<string>> {
    const constants = client.consts.stabilizerPools;
    if (!('claimWindowFrames' in constants)) throw new Error('Pool settlement requires a network runtime upgrade.');
    const positions = [...this.poolPositions.values()].flat();
    const [registrations, checkpoints, continuations, starts] = await Promise.all([
      client.query.stabilizerPools.stabilizerPoolRegistrations.multi(positions),
      client.query.stabilizerPools.positionCheckpoints.multi(positions.map(p => [p.positionManager, p.uniswapNftId])),
      client.query.stabilizerPools.positionContinuations.multi(positions),
      client.query.stabilizerPools.stabilizerPoolFrameStartMillis(),
    ]);
    if (!registrations || !checkpoints || !continuations || !starts)
      throw new Error('Pool settlement requires a network runtime upgrade.');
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
    if (!rates || !retiredCheckpoints) throw new Error('Pool settlement requires a network runtime upgrade.');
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
      let coverage = ('provenThroughBlock' in checkpoint ? checkpoint.provenThroughBlock : checkpoint.provenThrough)
        .timestampMillis;
      const periodIndex = continuation.earningPeriods.findIndex(period => frame < period.replacementStartFrameId);
      if (periodIndex >= 0) {
        const period = continuation.earningPeriods[periodIndex];
        const previous = history.get(JsonExt.stringify(period.retiredPositionId));
        const successorId = continuation.earningPeriods[periodIndex + 1]?.retiredPositionId;
        const successor = successorId ? history.get(JsonExt.stringify(successorId)) : checkpoint;
        if (!previous || !successor)
          throw new Error('A continued pool earnings checkpoint is temporarily unavailable.');
        firstEligibleFrame = period.firstEligibleFrameId;
        const proven = 'provenThroughBlock' in previous ? previous.provenThroughBlock : previous.provenThrough;
        const maintained =
          'maintainedSinceBlock' in successor ? successor.maintainedSinceBlock : successor.maintainedSince;
        coverage = bigIntMax(proven.timestampMillis, maintained.timestampMillis);
        if (frame + 1 === period.replacementStartFrameId) {
          const provenSuccessor =
            'provenThroughBlock' in successor ? successor.provenThroughBlock : successor.provenThrough;
          coverage = provenSuccessor.timestampMillis;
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
