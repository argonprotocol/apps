import { bigIntMax, type TxSigner, type Vault } from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import type { IBitcoinLockProcessingDetails } from '../interfaces/IBitcoinLockSummary.ts';
import {
  BitcoinUtxoStatus,
  BitcoinUtxoSpendStatus,
  type IBitcoinUtxoRecord,
} from '../interfaces/IBitcoinUtxoRecord.ts';
import { BitcoinReleaseKind, BitcoinReleaseStatus } from '../interfaces/IBitcoinReleaseRecord.ts';
import BitcoinLocks, { type IOperatorBitcoinLockCouponRoute } from './BitcoinLocks.ts';
import type { BitcoinLockCreate } from './txs/BitcoinLock.create.ts';
import { WalletForChain, WalletType } from './Wallet.ts';

export class WalletForBitcoin extends WalletForChain<WalletType.bitcoin> {
  private readonly channelCreationsByVaultId = Vue.reactive(new Map<number, Promise<IBitcoinLockRecord>>());

  constructor(
    private readonly getBitcoinLocks: () => BitcoinLocks,
    private readonly getLockOwner: () => string,
    private readonly bitcoinLockCreate: BitcoinLockCreate,
    address = '',
  ) {
    super({ address, type: WalletType.bitcoin });
  }

  public async loadChannels(): Promise<void> {
    await this.getBitcoinLocks().currentLoadPromise;
  }

  public getChannelsWithActiveSecuritizationHold(vaultId?: number, channelUuid?: string): IBitcoinLockRecord[] {
    return this.getBitcoinLocks()
      .getActiveLocks()
      .filter(lock => {
        if (vaultId != null && lock.vaultId !== vaultId) return false;
        if (channelUuid != null && lock.uuid !== channelUuid) return false;
        return this.hasActiveSecuritizationHold(lock);
      })
      .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime());
  }

  public findReusableChannelLock(args: { vaultId: number; isOwnedVault: boolean }): IBitcoinLockRecord | undefined {
    const { vaultId, isOwnedVault } = args;
    const bitcoinLocks = this.getBitcoinLocks();
    const candidates = bitcoinLocks.getActiveLocks().filter(lock => lock.vaultId === vaultId);
    const ready = candidates.find(lock => {
      if (lock.status !== BitcoinLockStatus.LockPendingFunding && lock.status !== BitcoinLockStatus.LockFunded) {
        return false;
      }

      const holdIsOpen = this.hasActiveSecuritizationHold(lock);
      if (isOwnedVault) return holdIsOpen;

      const hasUnusedCoverage = this.getRemainingChannelCoverage(lock) > 0n;
      const isEmptyWithoutCoverage = (lock.securitizationCoverageMicrogons ?? 0n) === 0n && lock.fundedSatoshis === 0n;
      return hasUnusedCoverage || holdIsOpen || isEmptyWithoutCoverage;
    });
    return ready ?? candidates.find(lock => lock.status === BitcoinLockStatus.LockIsProcessingOnArgon);
  }

  public hasActiveSecuritizationHold(lock: IBitcoinLockRecord): boolean {
    return !this.getBitcoinLocks().isSecuritizationHoldExpired(lock);
  }

  public getArchivedChannels(): IBitcoinLockRecord[] {
    return this.getBitcoinLocks()
      .getAllLocks()
      .filter(lock => lock.status === BitcoinLockStatus.Released)
      .sort((left, right) => {
        const leftReleasedAt = left.removalBlockTime ?? left.updatedAt;
        const rightReleasedAt = right.removalBlockTime ?? right.updatedAt;
        return rightReleasedAt.getTime() - leftReleasedAt.getTime();
      });
  }

  public getPendingInboundUtxos(): IBitcoinUtxoRecord[] {
    const bitcoinLocks = this.getBitcoinLocks();
    return bitcoinLocks
      .getActiveLocks()
      .flatMap(lock => {
        const release = bitcoinLocks.releases.getActiveForLock(lock);
        return bitcoinLocks.utxoTracking.getUtxosForLock(lock.lockId!).filter(record => {
          if (record.spendStatus === BitcoinUtxoSpendStatus.Spent || record.activeReleaseId) return false;
          if (record.status !== BitcoinUtxoStatus.SeenOnMempool) return false;
          if (record.fundingRejectionReason && record.isDepositAcknowledged) return false;
          return !(
            release?.expectedTransactionId === record.txid &&
            release.changeSatoshis === record.satoshis &&
            record.vout === 1
          );
        });
      })
      .sort((left, right) => right.firstSeenAt.getTime() - left.firstSeenAt.getTime());
  }

  public getPendingChannelReleases(): IBitcoinLockRecord[] {
    const bitcoinLocks = this.getBitcoinLocks();
    return bitcoinLocks
      .getAllLocks()
      .filter(lock => {
        const releaseState = bitcoinLocks.getLockUnlockReleaseState(lock);
        return releaseState.isReleaseStatus && !releaseState.isReleaseComplete;
      })
      .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime());
  }

  public getSendableChannels(toScriptPubkey?: string): IBitcoinLockRecord[] {
    const bitcoinLocks = this.getBitcoinLocks();
    const destinationScript = toScriptPubkey?.replace(/^0x/, '').toLowerCase();

    return bitcoinLocks.getAllLocks().filter(lock => {
      if (!bitcoinLocks.isLockFunded(lock)) return false;
      if (lock.fundedSatoshis <= (lock.fissionedSatoshis ?? 0n)) return false;

      if (!destinationScript) return true;

      const sourceScript = lock.scriptDetails?.p2wshScriptHashHex.replace(/^0x/, '').toLowerCase();
      return sourceScript !== destinationScript;
    });
  }

  public getUnattachedDeposits({ includeReturned = false }: { includeReturned?: boolean } = {}): IBitcoinUtxoRecord[] {
    const bitcoinLocks = this.getBitcoinLocks();
    // Use durable deposit IDs so confirmation checks cannot change discovery order.
    return bitcoinLocks
      .getAllLocks()
      .flatMap(lock =>
        bitcoinLocks.getUtxosForLock(lock).filter(record => {
          if (record.status === BitcoinUtxoStatus.FundingUtxo) return false;
          if (record.spendStatus === BitcoinUtxoSpendStatus.Spent) return includeReturned;

          if (
            includeReturned &&
            bitcoinLocks.releases.getLatestForUtxo(record)?.status === BitcoinReleaseStatus.Complete
          )
            return true;

          const release = bitcoinLocks.releases.getActiveForUtxo(record);
          if (!release) {
            return (
              bitcoinLocks.releases.canRequestDepositReturn(lock, record) ||
              bitcoinLocks.releases.getLatestForUtxo(record)?.kind === BitcoinReleaseKind.Cooperative
            );
          }
          return (
            release.status === BitcoinReleaseStatus.SubmittingRequestOnArgon ||
            release.status === BitcoinReleaseStatus.WaitingForVaultCosign ||
            release.status === BitcoinReleaseStatus.ReadyForBitcoinBroadcast ||
            release.status === BitcoinReleaseStatus.ConfirmingOnBitcoin
          );
        }),
      )
      .sort((left, right) => right.id - left.id);
  }

  public getRemainingChannelCoverage(lock: IBitcoinLockRecord): bigint {
    const bitcoinLocks = this.getBitcoinLocks();
    const fundedCoverageMicrogons = bitcoinLocks.argonLiquidityForSatoshis(
      lock.fundedSatoshis,
      lock.microgonsAtTargetPerBtc,
    );
    return bigIntMax((lock.securitizationCoverageMicrogons ?? 0n) - fundedCoverageMicrogons, 0n);
  }

  public getChannel(uuid: string): IBitcoinLockRecord | undefined {
    return this.getBitcoinLocks()
      .getAllLocks()
      .find(lock => lock.uuid === uuid);
  }

  public getChannelProgress(lock: IBitcoinLockRecord): IBitcoinLockProcessingDetails {
    return this.getBitcoinLocks().getLockProcessingDetails(lock);
  }

  public getChannelError(lock: IBitcoinLockRecord): string {
    return this.getBitcoinLocks().getLockProcessingError(lock);
  }

  public getChannelFundingAddress(lock: IBitcoinLockRecord): string {
    const bitcoinLocks = this.getBitcoinLocks();
    if (bitcoinLocks.isTerminalLock(lock)) {
      throw new Error('This Bitcoin channel no longer accepts funding.');
    }
    bitcoinLocks.confirmAddress(lock);
    return bitcoinLocks.formatP2wshAddress(lock.scriptDetails!.p2wshScriptHashHex);
  }

  public async getMaximumChannelLiquidity(vault: Vault): Promise<bigint> {
    const { availableLiquidityMicrogons } = await this.getBitcoinLocks().getLockableBitcoinCapacity({
      vault,
      lockOwner: this.getLockOwner(),
    });
    return availableLiquidityMicrogons;
  }

  public isCreatingChannel(vaultId: number): boolean {
    return this.channelCreationsByVaultId.has(vaultId);
  }

  public createChannel(args: {
    vault: Vault;
    liquidityMicrogons: bigint;
    txSigner: TxSigner;
    operatorCoupon?: IOperatorBitcoinLockCouponRoute;
    isOwnedVault?: boolean;
  }): Promise<IBitcoinLockRecord> {
    const vaultId = args.vault.vaultId;
    const reusableLock = this.findReusableChannelLock({ vaultId, isOwnedVault: args.isOwnedVault ?? false });
    if (reusableLock) return Promise.resolve(reusableLock);

    const existingCreation = this.channelCreationsByVaultId.get(vaultId);
    if (existingCreation) return existingCreation;

    const creation = this.beginChannelCreation(args).finally(() => {
      if (this.channelCreationsByVaultId.get(vaultId) === creation) {
        this.channelCreationsByVaultId.delete(vaultId);
      }
    });
    this.channelCreationsByVaultId.set(vaultId, creation);
    return creation;
  }

  private async beginChannelCreation(args: {
    vault: Vault;
    liquidityMicrogons: bigint;
    txSigner: TxSigner;
    operatorCoupon?: IOperatorBitcoinLockCouponRoute;
  }): Promise<IBitcoinLockRecord> {
    const { vault, liquidityMicrogons, txSigner, operatorCoupon } = args;
    if (liquidityMicrogons < 0n) throw new Error('The Bitcoin cosigner guarantee cannot be negative.');

    const bitcoinLocks = this.getBitcoinLocks();
    const availableLiquidityMicrogons = await this.getMaximumChannelLiquidity(vault);
    if (liquidityMicrogons > availableLiquidityMicrogons) {
      throw new Error("This amount is above the vault's remaining Bitcoin capacity.");
    }

    const txInfo = await this.bitcoinLockCreate.submit({
      vault,
      satoshis: liquidityMicrogons === 0n ? 0n : await bitcoinLocks.satoshisForArgonLiquidity(liquidityMicrogons),
      txSigner,
      operatorCoupon,
    });
    const pendingLock = bitcoinLocks.getLockByUuid(txInfo.tx.metadataJson.bitcoin.uuid);
    if (!pendingLock) throw new Error('Pending Bitcoin lock was not published after submission.');
    return pendingLock;
  }
}
