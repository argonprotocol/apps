import type { CurrentRuntimeQueries, LiveQueryRecord, RuntimeQueryResult } from '@argonprotocol/runtime-client';
import type { ArgonClient, ArgonCurrentQueryClient, ArgonQueryClient } from './MainchainClients.js';
import BigNumber from 'bignumber.js';
import {
  FIXED_U128_DECIMALS,
  toFixedNumber,
  type ArgonPrimitivesVaultVaultTerms,
  type PalletVaultsVaultConfig,
} from '@argonprotocol/mainchain';
import { bigNumberToBigInt, bigIntMax, bigIntMin } from './utils.js';

type RuntimeVault = NonNullable<RuntimeQueryResult<CurrentRuntimeQueries['vaults']['vaultsById']>>;
type SecuritizationScheduleEntry = RuntimeVault['securitizationReleaseSchedule'][string];

export class Vault implements Omit<RuntimeVault, 'securitizationReleaseSchedule'> {
  public operatorAccountId: RuntimeVault['operatorAccountId'];
  public delegateAccountId: RuntimeVault['delegateAccountId'];
  public securitization: RuntimeVault['securitization'];
  public securitizationTarget: RuntimeVault['securitizationTarget'];
  public securitizationLocked: RuntimeVault['securitizationLocked'];
  public flexibleSecuritizationLocked: RuntimeVault['flexibleSecuritizationLocked'];
  public reservedSecuritizationSpace: RuntimeVault['reservedSecuritizationSpace'];
  public securitizationPendingActivation: RuntimeVault['securitizationPendingActivation'];
  public securitizedSatoshis: RuntimeVault['securitizedSatoshis'];
  public totalSatoshis: RuntimeVault['totalSatoshis'];
  public committedMicrogons: RuntimeVault['committedMicrogons'];
  public securitizationRatio?: BigNumber;
  public isClosed: RuntimeVault['isClosed'];
  public terms: RuntimeVault['terms'];
  public pendingTerms: RuntimeVault['pendingTerms'];
  public openedTick: RuntimeVault['openedTick'];

  public openedDate: Date;
  public securitizationReleaseSchedule: Map<number, SecuritizationScheduleEntry>;
  /** Deployed-runtime bonds share vault income; the new vault pool pays operators directly. */
  public bondProfitSharing?: BigNumber;
  public pendingBondProfitSharing?: BigNumber;
  public operationalMinimumReleaseTick?: number | null;
  public operationalMinimumMicrogons = 0n;

  constructor(
    public vaultId: number,
    vault: NonNullable<LiveQueryRecord<'vaults', 'vaultsById'>>,
    public tickDuration: number,
    public securitizationExitNoticeBlocks?: number,
  ) {
    this.operatorAccountId = vault.operatorAccountId;
    this.delegateAccountId = vault.delegateAccountId;
    this.securitization = vault.securitization;
    this.securitizationTarget = vault.securitizationTarget;
    this.securitizationLocked = vault.securitizationLocked;
    this.flexibleSecuritizationLocked = vault.flexibleSecuritizationLocked;
    this.reservedSecuritizationSpace = vault.reservedSecuritizationSpace;
    this.securitizationPendingActivation = vault.securitizationPendingActivation;
    this.securitizedSatoshis = vault.securitizedSatoshis;
    this.totalSatoshis = vault.totalSatoshis;
    this.committedMicrogons = vault.committedMicrogons;
    this.isClosed = vault.isClosed;
    this.terms = vault.terms;
    this.pendingTerms = vault.pendingTerms;
    this.openedTick = vault.openedTick;
    this.openedDate = new Date(this.openedTick * tickDuration);
    this.securitizationReleaseSchedule = new Map(
      Object.entries(vault.securitizationReleaseSchedule).map(([height, entry]) => [Number(height), entry]),
    );
  }

  public static fromRuntime(
    id: number,
    vault: NonNullable<LiveQueryRecord<'vaults', 'vaultsById'>>,
    tickDuration: number,
    constants: Pick<ArgonCurrentQueryClient['consts'], 'vaults' | 'operationalAccounts'>,
  ): Vault {
    return new Vault(id, vault, tickDuration, constants.vaults.securitizationExitNoticeBlocks);
  }

  /**
   * ARGN scheduled to leave the vault, in microgons, keyed by its earliest Bitcoin release height.
   * On the deployed runtime, scheduled collateral releases are still relockable until that height.
   */
  public get scheduledArgonWithdrawals(): readonly (readonly [bitcoinHeight: number, microgons: bigint])[] {
    return [...this.securitizationReleaseSchedule].map(([height, entry]) => [
      height,
      this.securitizationExitNoticeBlocks === undefined ? entry.relockableCommitments : entry.argonWithdrawals,
    ]);
  }

  /** Preview ARGN withdrawals using the funding command's commitment and collateral constraints. */
  public previewArgonWithdrawals(amount: bigint, bitcoinHeight: number, currentTick: number): Map<number, bigint> {
    const withdrawals = new Map(
      this.scheduledArgonWithdrawals.filter(([, value]) => value > 0n).sort(([a], [b]) => a - b),
    );
    if (this.securitizationExitNoticeBlocks === undefined) {
      // Collateral leaving a Bitcoin lock only returns to the wallet above the saved funding amount.
      let pending = bigIntMax(0n, this.securitization - this.securitizationTarget);
      for (const [height, value] of withdrawals) {
        const release = bigIntMin(value, pending);
        if (release === 0n) withdrawals.delete(height);
        else withdrawals.set(height, release);
        pending -= release;
      }
      return withdrawals;
    }
    return this.previewWithdrawals(
      withdrawals,
      amount - this.securitizationTarget,
      this.availableArgonWithdrawal(currentTick),
      bitcoinHeight,
    );
  }

  /** ARGN that can return immediately, excluding commitments and Bitcoin collateral. */
  public availableArgonWithdrawal(currentTick: number): bigint {
    let committedMicrogons = this.committedMicrogons;
    if (this.operationalMinimumReleaseTick != null && currentTick < this.operationalMinimumReleaseTick) {
      committedMicrogons = bigIntMax(committedMicrogons, this.operationalMinimumMicrogons);
    }

    return bigIntMin(
      bigIntMax(0n, this.securitization - committedMicrogons),
      bigIntMin(
        bigIntMax(0n, this.securitization - this.securitizationLocked - this.getRelockCapacity()),
        this.availableSecuritizationSpace(),
      ),
    );
  }

  /** Preview pending ARGNOT withdrawals after a funding change, without changing held funds. */
  public previewArgonotWithdrawals(
    amount: bigint,
    {
      heldMicronots,
      committedMicronots,
      encumberedMicronots,
    }: NonNullable<LiveQueryRecord<'vaults', 'argonotSecuritizationByVaultId'>>,
    bitcoinHeight: number,
  ): Map<number, bigint> {
    const withdrawals = new Map(
      [...this.securitizationReleaseSchedule]
        .filter(([, entry]) => entry.argonotWithdrawals > 0n)
        .sort(([a], [b]) => a - b)
        .map(([height, entry]) => [height, entry.argonotWithdrawals]),
    );
    const pending = [...withdrawals.values()].reduce((total, value) => total + value, 0n);
    const change = amount - (heldMicronots - pending);
    const available = this.availableArgonotWithdrawal({ heldMicronots, committedMicronots, encumberedMicronots });
    return this.previewWithdrawals(withdrawals, change, available, bitcoinHeight);
  }

  /** ARGNOT that can return immediately, excluding reward and minting commitments. */
  public availableArgonotWithdrawal({
    heldMicronots,
    committedMicronots,
    encumberedMicronots,
  }: NonNullable<LiveQueryRecord<'vaults', 'argonotSecuritizationByVaultId'>>): bigint {
    return bigIntMax(0n, heldMicronots - bigIntMax(committedMicronots, encumberedMicronots));
  }

  public get pendingTermsChangeTick(): number | undefined {
    return this.pendingTerms ? Number(this.pendingTerms[0]) : undefined;
  }

  public bondCapacityMicrogons(): bigint {
    if (this.isClosed) return 0n;
    return this.securitization;
  }

  public bitcoinCapacityMicrogons(securitization = this.securitization): bigint {
    if (!this.securitizationRatio) return securitization;
    return bigNumberToBigInt(BigNumber(securitization).div(this.securitizationRatio));
  }

  public availableBitcoinSpace(lockOwner?: string, isFlexible = false): bigint {
    return this.bitcoinCapacityMicrogons(this.availableSecuritizationSpace(lockOwner, isFlexible));
  }

  public availableSecuritizationSpace(lockOwner?: string, isFlexible = false): bigint {
    if (isFlexible) return bigIntMax(this.securitization - this.securitizationLocked, 0n);
    const regularSecuritizationLocked =
      this.securitizationLocked > this.flexibleSecuritizationLocked
        ? this.securitizationLocked - this.flexibleSecuritizationLocked
        : 0n;
    const securitizationSpace =
      this.securitization > regularSecuritizationLocked ? this.securitization - regularSecuritizationLocked : 0n;
    const available =
      securitizationSpace > this.reservedSecuritizationSpace
        ? securitizationSpace - this.reservedSecuritizationSpace
        : 0n;

    if (lockOwner === this.operatorAccountId) {
      const physicallyAvailable =
        this.securitization > this.securitizationLocked ? this.securitization - this.securitizationLocked : 0n;
      return available < physicallyAvailable ? available : physicallyAvailable;
    }

    return available;
  }

  public getRelockCapacity(): bigint {
    return [...this.securitizationReleaseSchedule.values()].reduce((acc, val) => acc + val.relockableCommitments, 0n);
  }

  public activatedSecuritization(): bigint {
    return bigIntMax(0n, this.securitizationLocked - this.securitizationPendingActivation);
  }

  public flexibleSecuritizationDisplacementPercent(): number | undefined {
    if (this.flexibleSecuritizationLocked === 0n) return;

    return new BigNumber(this.displacedFlexibleSecuritization())
      .div(this.flexibleSecuritizationLocked.toString())
      .multipliedBy(100)
      .toNumber();
  }

  public calculateBitcoinFee(amount: bigint): bigint {
    const feeBn = this.terms.bitcoinAnnualPercentRate.multipliedBy(amount).integerValue(BigNumber.ROUND_CEIL);
    return BigInt(feeBn.toString()) + this.terms.bitcoinBaseFee;
  }

  /** Encode current Bitcoin terms against the connected runtime's actual terms schema. */
  public static encodeTerms(registry: ArgonClient['registry'], terms: RuntimeVault['terms']) {
    return registry.createType<ArgonPrimitivesVaultVaultTerms>('ArgonPrimitivesVaultVaultTerms', {
      bitcoinAnnualPercentRate: toFixedNumber(terms.bitcoinAnnualPercentRate, FIXED_U128_DECIMALS),
      bitcoinBaseFee: terms.bitcoinBaseFee,
    });
  }

  public static buildCreateTx(
    client: ArgonClient,
    config: Exclude<
      Parameters<ArgonClient['tx']['vaults']['create']>[0],
      string | Uint8Array | PalletVaultsVaultConfig
    >,
    securitizationRatio = new BigNumber(1),
  ) {
    const encoded = client.registry.createType<PalletVaultsVaultConfig>('PalletVaultsVaultConfig', {
      ...config,
      securitizationRatio: toFixedNumber(securitizationRatio, FIXED_U128_DECIMALS),
    });
    return client.tx.vaults.create(encoded);
  }

  public buildModifyFundingTx(client: ArgonClient, securitization: bigint) {
    return client.tx.vaults.modifyFunding(this.vaultId, securitization);
  }

  public static async get(
    client: ArgonCurrentQueryClient,
    vaultId: number,
    tickDurationMillis?: number,
  ): Promise<Vault> {
    const rawVault = await client.query.vaults.vaultsById(vaultId);
    if (!rawVault) {
      throw new Error(`Vault with id ${vaultId} not found`);
    }
    const tickDuration =
      tickDurationMillis ?? (await client.query.ticks.genesisTicker().then(x => x.tickDurationMillis))!;
    return Vault.fromRuntime(vaultId, rawVault, tickDuration, client.consts);
  }

  public static async getArgonotSecuritization(client: ArgonQueryClient, vaultId: number) {
    return await client.query.vaults.argonotSecuritizationByVaultId(vaultId);
  }

  public static async getPendingCosigns(client: ArgonCurrentQueryClient, vaultId: number) {
    const lockIds: number[] = [];
    const orphanCounts = new Map<string, number>();
    const requests = await client.query.vaults.pendingCosignsByVault?.keys(vaultId);
    if (requests) {
      for (const key of requests) {
        const request = key.args[1][1];
        if (request.type === 'Lock') lockIds.push(Number(request.value));
        else {
          const owner = request.value.owner;
          orphanCounts.set(owner, (orphanCounts.get(owner) ?? 0) + 1);
        }
      }
      return { lockIds, orphanCounts };
    }

    const [pendingLocks, owners] = await Promise.all([
      client.query.vaults.pendingCosignByVaultId(vaultId),
      client.query.vaults.orphanedUtxoAccountsByVaultId.entries(vaultId),
    ]);
    for (const [key, count] of owners ?? []) orphanCounts.set(key.args[1], count);
    return { lockIds: pendingLocks ?? [], orphanCounts };
  }

  public static buildSetArgonotSecuritizationTx(client: ArgonClient, amount: bigint) {
    return client.tx.vaults.setArgonotSecuritization(amount);
  }

  private previewWithdrawals(
    withdrawals: Map<number, bigint>,
    change: bigint,
    available: bigint,
    bitcoinHeight: number,
  ): Map<number, bigint> {
    if (change > 0n) {
      let cancellation = change;
      for (const [height, value] of [...withdrawals].reverse()) {
        const cancelled = bigIntMin(value, cancellation);
        cancellation -= cancelled;
        if (cancelled === value) withdrawals.delete(height);
        else withdrawals.set(height, value - cancelled);
        if (cancellation === 0n) break;
      }
    } else if (change < 0n && this.securitizationExitNoticeBlocks !== undefined) {
      const notice = bigIntMax(0n, -change - available);
      if (notice > 0n) {
        // The runtime groups withdrawal notices into 144-block Bitcoin days.
        const height = Math.ceil((bitcoinHeight + this.securitizationExitNoticeBlocks) / 144) * 144;
        withdrawals.set(height, (withdrawals.get(height) ?? 0n) + notice);
      }
    }
    return new Map([...withdrawals].sort(([a], [b]) => a - b));
  }

  private displacedFlexibleSecuritization(): bigint {
    return bigIntMin(
      this.flexibleSecuritizationLocked,
      bigIntMax(0n, this.activatedSecuritization() - this.securitization),
    );
  }
}

export type ITerms = RuntimeVault['terms'];
