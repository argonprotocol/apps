import {
  type TxSigner,
  AccountActivityKind,
  BitcoinLock,
  JsonExt,
  signBitcoinCooperativeReleaseRequest,
  verifyBitcoinCooperativeReleaseRequest,
  type IBitcoinCooperativeReleaseRequest,
  bigIntMax,
  bigIntMin,
  type ArgonClient,
  type ArgonApi,
  type ArgonCurrentQueryClient,
  type BlockWatch,
  type Currency,
  type IBitcoinLock,
  type IBlockHeaderInfo,
  type IReleaseRequest,
  type IReleaseRequestDetails,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { hexToU8a, u8aToHex } from '@argonprotocol/mainchain';
import { addressBytesHex, type CosignScript } from '@argonprotocol/bitcoin';
import { OutScript } from '@scure/btc-signer';
import { sha256AsU8a } from '@polkadot/util-crypto';
import { nanoid } from 'nanoid';
import { toRuntimeEvent } from '@argonprotocol/runtime-client';

import { BitcoinLockStatus, type IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import {
  BitcoinReleaseKind,
  BitcoinReleaseStatus,
  type IBitcoinReleaseRecord,
} from '../interfaces/IBitcoinReleaseRecord.ts';
import {
  BitcoinUtxoSpendStatus,
  BitcoinUtxoStatus,
  type IBitcoinUtxoRecord,
} from '../interfaces/IBitcoinUtxoRecord.ts';
import type BitcoinUtxoTracking from './BitcoinUtxoTracking.ts';
import type BitcoinLocks from './BitcoinLocks.ts';
import type BitcoinMempool from './BitcoinMempool.ts';
import { closeFinalizedSecuritization, recordFinalizedSecuritization } from './BitcoinSecuritizationTerms.ts';
import type { Db } from './Db.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { getHistoricalBitcoinLockDetails, readBitcoinReleaseChange } from './recovery/BitcoinLockHistory.ts';
import { getTransactionFailureMessage, type TransactionInfo } from './TransactionInfo.ts';
import type { TransactionTracker } from './TransactionTracker.ts';
import { ExtrinsicType, TransactionStatus } from './db/TransactionsTable.ts';
import type { IBitcoinOrphanReleaseMetadata } from './txs/BitcoinOrphan.release.ts';
import { isWalletSigningUnavailableError, type WalletKeys } from './WalletKeys.ts';
import { assignIfUnset } from './Utils.ts';
import { findAddressActivity } from './IndexerClient.ts';
import type { UpstreamOperatorClient } from './UpstreamOperatorClient.ts';
import { BitcoinCooperativeReleases, CooperativeReleaseRejected } from './BitcoinCooperativeReleases.ts';

const releaseProgress: Partial<Record<BitcoinReleaseStatus, number>> = {
  [BitcoinReleaseStatus.SubmittingRequestOnArgon]: 0,
  [BitcoinReleaseStatus.WaitingForVaultCosign]: 1,
  [BitcoinReleaseStatus.ReadyForBitcoinBroadcast]: 2,
  [BitcoinReleaseStatus.ConfirmingOnBitcoin]: 3,
  [BitcoinReleaseStatus.WaitingForArgonRecognition]: 4,
  [BitcoinReleaseStatus.Complete]: 5,
};

export interface IBitcoinSendSource {
  channel: Pick<IBitcoinLockRecord, 'lockId' | 'fundedSatoshis' | 'fissionedSatoshis'>;
  fullReleaseFee: bigint;
  partialReleaseFee: bigint;
}

export interface IBitcoinSendRelease {
  channel: Pick<IBitcoinLockRecord, 'lockId' | 'fundedSatoshis'>;
  bitcoinNetworkFee: bigint;
  grossSatoshis: bigint;
  destinationSatoshis: bigint;
}

export default class BitcoinReleases {
  public data: { releasesById: Record<string, IBitcoinReleaseRecord> } = { releasesById: {} };
  private readonly reportedMissingReleaseForLocks = new Set<string>();
  #orphanCosignCounterSubscriptions = new Map<string, () => void>();
  #orphanEventScanFromBlock?: number;
  #orphanEventScanThroughBlock?: number;
  #cooperativeReleasePoll?: ReturnType<typeof setInterval>;
  #cooperativeReleasePollPromise?: Promise<void>;

  constructor(
    private readonly bitcoinLocks: BitcoinLocks,
    private readonly dbPromise: Promise<Db>,
    private readonly utxoTracking: BitcoinUtxoTracking,
    private readonly mempool: BitcoinMempool,
    private readonly walletKeys: WalletKeys,
    private readonly currency: Currency,
    private readonly blockWatch: BlockWatch,
    private readonly transactionTracker: TransactionTracker,
    private readonly upstreamOperator?: UpstreamOperatorClient,
  ) {}

  public static createSendPlan(
    sources: IBitcoinSendSource[],
    requestedSatoshis: bigint,
    minimumRetainedSatoshis: bigint,
  ): IBitcoinSendRelease[] {
    if (requestedSatoshis <= 0n) return [];
    if (requestedSatoshis > sources.reduce((total, source) => total + source.channel.fundedSatoshis, 0n)) {
      throw new Error('The Bitcoin send amount exceeds the available balance.');
    }

    const ordered = sources
      .map((source, index) => ({ ...source, index }))
      .sort((left, right) => {
        const leftCanFullyRelease = (left.channel.fissionedSatoshis ?? 0n) === 0n;
        const rightCanFullyRelease = (right.channel.fissionedSatoshis ?? 0n) === 0n;
        if (leftCanFullyRelease !== rightCanFullyRelease) return leftCanFullyRelease ? -1 : 1;
        if (left.channel.fundedSatoshis < right.channel.fundedSatoshis) return -1;
        if (left.channel.fundedSatoshis > right.channel.fundedSatoshis) return 1;
        return 0;
      });

    const exactFullRelease = ordered.find(
      source =>
        (source.channel.fissionedSatoshis ?? 0n) === 0n &&
        source.channel.fundedSatoshis === requestedSatoshis &&
        source.channel.fundedSatoshis > source.fullReleaseFee,
    );
    if (exactFullRelease) {
      return [
        {
          channel: exactFullRelease.channel,
          bitcoinNetworkFee: exactFullRelease.fullReleaseFee,
          grossSatoshis: exactFullRelease.channel.fundedSatoshis,
          destinationSatoshis: exactFullRelease.channel.fundedSatoshis - exactFullRelease.fullReleaseFee,
        },
      ];
    }

    let fullyReleasedSatoshis = 0n;
    const fullReleases: Array<IBitcoinSendRelease & { index: number }> = [];
    for (let fullCount = 0; fullCount <= ordered.length; fullCount += 1) {
      const remainingSatoshis = requestedSatoshis - fullyReleasedSatoshis;
      if (remainingSatoshis < 0n) break;

      if (remainingSatoshis === 0n) {
        return fullReleases
          .sort((left, right) => left.index - right.index)
          .map(({ index: _index, ...release }) => release);
      }

      const partialReleases = BitcoinReleases.createPartialSendPlan(
        ordered.slice(fullCount),
        remainingSatoshis,
        minimumRetainedSatoshis,
      );
      if (partialReleases) {
        return [...fullReleases, ...partialReleases]
          .sort((left, right) => left.index - right.index)
          .map(({ index: _index, ...release }) => release);
      }

      const next = ordered[fullCount];
      if (!next || (next.channel.fissionedSatoshis ?? 0n) > 0n || next.channel.fundedSatoshis <= next.fullReleaseFee) {
        break;
      }
      fullReleases.push({
        channel: next.channel,
        bitcoinNetworkFee: next.fullReleaseFee,
        grossSatoshis: next.channel.fundedSatoshis,
        destinationSatoshis: next.channel.fundedSatoshis - next.fullReleaseFee,
        index: next.index,
      });
      fullyReleasedSatoshis += next.channel.fundedSatoshis;
    }

    throw new Error(
      'That amount cannot be released after Bitcoin fees while each retained Channel keeps its required Bitcoin.',
    );
  }

  public async load(): Promise<void> {
    const db = await this.dbPromise;
    const releases = await db.bitcoinReleasesTable.fetchAll();
    for (const release of releases) {
      // Migration 33 preserved destination addresses in this script field.
      const toScriptPubkey = addressBytesHex(release.toScriptPubkey, this.bitcoinLocks.bitcoinNetwork);
      if (toScriptPubkey === release.toScriptPubkey) continue;

      await db.bitcoinReleasesTable.update(release, { toScriptPubkey });
    }

    this.data.releasesById = Object.fromEntries(releases.map(release => [release.id, release]));
    this.#cooperativeReleasePoll ??= setInterval(() => {
      this.#cooperativeReleasePollPromise ??= this.pollCooperativeReleases()
        .catch(error => console.warn('[BitcoinReleases] Unable to refresh cooperative returns; will retry', error))
        .finally(() => {
          this.#cooperativeReleasePollPromise = undefined;
        });
    }, 5 * 60_000);
  }

  private static createPartialSendPlan(
    sources: Array<IBitcoinSendSource & { index: number }>,
    requestedSatoshis: bigint,
    minimumRetainedSatoshis: bigint,
  ): Array<IBitcoinSendRelease & { index: number }> | undefined {
    const candidates = sources
      .map(source => ({
        ...source,
        minimumGrossSatoshis: source.partialReleaseFee + 1n,
        maximumGrossSatoshis:
          source.channel.fundedSatoshis - bigIntMax(minimumRetainedSatoshis, source.channel.fissionedSatoshis ?? 0n),
      }))
      .filter(source => source.maximumGrossSatoshis >= source.minimumGrossSatoshis)
      .sort((left, right) => {
        const leftCapacity = left.maximumGrossSatoshis - left.minimumGrossSatoshis;
        const rightCapacity = right.maximumGrossSatoshis - right.minimumGrossSatoshis;
        if (leftCapacity > rightCapacity) return -1;
        if (leftCapacity < rightCapacity) return 1;
        return 0;
      });

    const selected: typeof candidates = [];
    let minimumTotal = 0n;
    let maximumTotal = 0n;
    for (const candidate of candidates) {
      if (minimumTotal + candidate.minimumGrossSatoshis > requestedSatoshis) continue;
      selected.push(candidate);
      minimumTotal += candidate.minimumGrossSatoshis;
      maximumTotal += candidate.maximumGrossSatoshis;
      if (requestedSatoshis > maximumTotal) continue;

      let unallocatedSatoshis = requestedSatoshis - minimumTotal;
      return selected.map(source => {
        const addedSatoshis = bigIntMin(unallocatedSatoshis, source.maximumGrossSatoshis - source.minimumGrossSatoshis);
        const grossSatoshis = source.minimumGrossSatoshis + addedSatoshis;
        unallocatedSatoshis -= addedSatoshis;
        return {
          channel: source.channel,
          bitcoinNetworkFee: source.partialReleaseFee,
          grossSatoshis,
          destinationSatoshis: grossSatoshis - source.partialReleaseFee,
          index: source.index,
        };
      });
    }
  }

  public mergeRecovered(current: IBitcoinReleaseRecord, recovered: IBitcoinReleaseRecord): IBitcoinReleaseRecord {
    if (current.kind === BitcoinReleaseKind.Lock && current.releaseNumber !== undefined) {
      if (
        recovered.kind !== current.kind ||
        recovered.lockId !== current.lockId ||
        recovered.releaseNumber !== current.releaseNumber ||
        recovered.toScriptPubkey !== current.toScriptPubkey ||
        recovered.bitcoinNetworkFee !== current.bitcoinNetworkFee ||
        recovered.destinationSatoshis !== current.destinationSatoshis ||
        recovered.changeSatoshis !== current.changeSatoshis ||
        (current.expectedTransactionId !== undefined &&
          recovered.expectedTransactionId !== current.expectedTransactionId)
      ) {
        throw new Error(`Bitcoin release ${current.id} recovery does not match its frozen request`);
      }
    }
    const inputsChanged =
      current.inputUtxoIds.length !== recovered.inputUtxoIds.length ||
      current.inputUtxoIds.some((id, index) => id !== recovered.inputUtxoIds[index]);
    if (inputsChanged && current.inputUtxoIds.length) {
      if (
        current.kind !== BitcoinReleaseKind.Lock ||
        current.releaseNumber === undefined ||
        !current.expectedTransactionId ||
        current.expectedTransactionId !== recovered.expectedTransactionId ||
        (current.vaultSignatures.length > 0 && recovered.vaultSignatures.length !== recovered.inputUtxoIds.length)
      ) {
        throw new Error(
          `Bitcoin release ${current.id} cannot repair its frozen inputs without matching request and cosign facts`,
        );
      }
      current.vaultSignatures = [...recovered.vaultSignatures];
    }
    if (inputsChanged) current.inputUtxoIds = [...recovered.inputUtxoIds];
    assignIfUnset(current, recovered, [
      'expectedTransactionId',
      'requestedReleaseAtTick',
      'cosignerGuaranteeMicrogons',
      'argonTxFeeMicrogons',
      'compensationMicrogons',
      'cosignBlockNumber',
      'bitcoinTxid',
      'bitcoinFirstSeenAt',
      'bitcoinFirstSeenHeight',
      'bitcoinFirstSeenOracleHeight',
      'bitcoinLastConfirmationCheckAt',
      'bitcoinLastConfirmationCheckOracleHeight',
      'bitcoinConfirmedHeight',
      'argonCompletionBlockNumber',
      'argonCompletionBlockHash',
      'argonCompletionBlockTime',
      'argonCompletionExtrinsicIndex',
    ]);
    if (!current.vaultSignatures.length) current.vaultSignatures = [...recovered.vaultSignatures];
    const currentProgress = releaseProgress[current.status];
    const recoveredProgress = releaseProgress[recovered.status];
    if (currentProgress !== undefined && recoveredProgress !== undefined && recoveredProgress > currentProgress) {
      current.status = recovered.status;
      current.statusError = recovered.statusError;
    }
    if (recovered.createdAt < current.createdAt) current.createdAt = recovered.createdAt;
    return current;
  }

  public publishRecovered(records: readonly IBitcoinReleaseRecord[]): void {
    for (const recovered of records) {
      const current = this.data.releasesById[recovered.id];
      if (!current) {
        this.data.releasesById[recovered.id] = recovered;
        continue;
      }

      this.mergeRecovered(current, recovered);
    }
  }

  public getById(id: string): IBitcoinReleaseRecord | undefined {
    return this.data.releasesById[id];
  }

  public getActiveForLock(lock: IBitcoinLockRecord): IBitcoinReleaseRecord | undefined {
    return lock.activeReleaseId ? this.getById(lock.activeReleaseId) : undefined;
  }

  public getActiveForUtxo(utxo: Pick<IBitcoinUtxoRecord, 'activeReleaseId'>): IBitcoinReleaseRecord | undefined {
    return utxo.activeReleaseId ? this.getById(utxo.activeReleaseId) : undefined;
  }

  public getActiveDepositReleases(): IBitcoinReleaseRecord[] {
    return Object.values(this.data.releasesById).filter(release => {
      if (release.inputUtxoIds.length !== 1) return false;
      const inputUtxo = this.utxoTracking.getUtxoRecordById(release.inputUtxoIds[0]);
      if (release.kind === BitcoinReleaseKind.Lock) return false;
      if (inputUtxo?.activeReleaseId !== release.id) return false;

      return ![
        BitcoinReleaseStatus.Complete,
        BitcoinReleaseStatus.Cancelled,
        BitcoinReleaseStatus.Failed,
        BitcoinReleaseStatus.FailedAcknowledged,
      ].includes(release.status);
    });
  }

  public getUnacknowledgedFailedLockReleases(): IBitcoinReleaseRecord[] {
    return Object.values(this.data.releasesById).filter(
      release => release.kind === BitcoinReleaseKind.Lock && release.status === BitcoinReleaseStatus.Failed,
    );
  }

  public async acknowledgeFailedSend(sendId: string): Promise<void> {
    const db = await this.dbPromise;
    const acknowledged = await db.bitcoinReleasesTable.acknowledgeFailedSend(sendId);
    for (const persisted of acknowledged) {
      const release = this.data.releasesById[persisted.id];
      if (release) Object.assign(release, persisted);
    }
  }

  public getLatestForLock(lock: IBitcoinLockRecord): IBitcoinReleaseRecord | undefined {
    return Object.values(this.data.releasesById)
      .filter(release => release.kind === BitcoinReleaseKind.Lock && release.lockId === lock.lockId)
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0];
  }

  public getLatestForUtxo(utxo: Pick<IBitcoinUtxoRecord, 'id' | 'lockId'>): IBitcoinReleaseRecord | undefined {
    return Object.values(this.data.releasesById)
      .filter(
        release =>
          release.kind !== BitcoinReleaseKind.Lock &&
          release.lockId === utxo.lockId &&
          release.inputUtxoIds.includes(utxo.id),
      )
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0];
  }

  public getInputUtxos(release: IBitcoinReleaseRecord): IBitcoinUtxoRecord[] {
    return release.inputUtxoIds.map(id => {
      const utxo = this.utxoTracking.getUtxoRecordById(id);
      if (!utxo || utxo.lockId !== release.lockId) {
        throw new Error(`Bitcoin release ${release.id} has an unavailable input UTXO ${id}`);
      }
      return utxo;
    });
  }

  public async createLockRelease(
    lock: IBitcoinLockRecord,
    release: Omit<IBitcoinReleaseRecord, 'createdAt' | 'updatedAt'>,
  ): Promise<IBitcoinReleaseRecord> {
    if (release.kind !== BitcoinReleaseKind.Lock || !lock.lockId || release.lockId !== lock.lockId) {
      throw new Error('Bitcoin release does not belong to the selected lock.');
    }
    if (lock.activeReleaseId && lock.activeReleaseId !== release.id) {
      throw new Error(`Bitcoin lock ${lock.lockId} already has an active release`);
    }

    if (release.inputUtxoIds.toSorted().join(',') !== lock.fundingUtxoIds.toSorted().join(',')) {
      throw new Error(`Bitcoin release ${release.id} does not match the Lock's current funding inputs`);
    }

    const inputUtxos = release.inputUtxoIds.map(id => {
      const utxo = this.utxoTracking.getUtxoRecordById(id);
      if (!utxo || utxo.lockId !== lock.lockId) {
        throw new Error(`Bitcoin release ${release.id} has an unavailable input UTXO ${id}`);
      }
      if (utxo.activeReleaseId && utxo.activeReleaseId !== release.id) {
        throw new Error(`Bitcoin UTXO ${id} already belongs to release ${utxo.activeReleaseId}`);
      }
      if (utxo.spendStatus === BitcoinUtxoSpendStatus.Spent) {
        throw new Error(`Bitcoin UTXO ${id} is already spent`);
      }
      return utxo;
    });

    const db = await this.dbPromise;
    const lockDraft = { ...lock };
    const utxoDrafts = inputUtxos.map(utxo => ({ ...utxo }));
    const persisted = await db.transaction(async transaction => {
      const persisted = await transaction.bitcoinReleasesTable.insert(release);
      if (
        persisted.status === BitcoinReleaseStatus.Failed ||
        persisted.status === BitcoinReleaseStatus.FailedAcknowledged
      ) {
        const { id: _id, kind: _kind, lockId: _lockId, ...retry } = release;
        await transaction.bitcoinReleasesTable.update(persisted, { ...retry, statusError: undefined });
      }
      if (
        persisted.kind !== release.kind ||
        persisted.sendId !== release.sendId ||
        !isSameLockReleaseRequest(persisted, release)
      ) {
        throw new Error(`Bitcoin release ${release.id} already contains a different request`);
      }
      await transaction.bitcoinLocksTable.setActiveRelease(lockDraft, release.id);
      for (const utxo of utxoDrafts) await transaction.bitcoinUtxosTable.setActiveRelease(utxo, release.id);
      return persisted;
    });

    Object.assign(lock, lockDraft);
    utxoDrafts.forEach((utxo, index) => Object.assign(inputUtxos[index], utxo));
    this.data.releasesById[persisted.id] = persisted;
    return persisted;
  }

  public async createDepositRelease(
    utxo: IBitcoinUtxoRecord,
    release: Omit<IBitcoinReleaseRecord, 'createdAt' | 'updatedAt'>,
  ): Promise<IBitcoinReleaseRecord> {
    if (
      release.kind === BitcoinReleaseKind.Lock ||
      release.lockId !== utxo.lockId ||
      release.inputUtxoIds.length !== 1 ||
      release.inputUtxoIds[0] !== utxo.id
    ) {
      throw new Error('Bitcoin deposit release does not belong to the selected UTXO.');
    }
    const isUnavailableOrphan =
      release.kind === BitcoinReleaseKind.Orphan &&
      (utxo.status !== BitcoinUtxoStatus.Orphaned || utxo.isOnArgonChain === false);
    if (isUnavailableOrphan || utxo.spendStatus === BitcoinUtxoSpendStatus.Spent) {
      throw new Error('This orphan return is not currently available.');
    }
    if (utxo.activeReleaseId && utxo.activeReleaseId !== release.id) {
      throw new Error(`Bitcoin UTXO ${utxo.id} already belongs to release ${utxo.activeReleaseId}`);
    }

    const db = await this.dbPromise;
    const utxoDraft = { ...utxo };
    const persisted = await db.transaction(async transaction => {
      const persisted = await transaction.bitcoinReleasesTable.insert(release);
      if (
        persisted.kind !== release.kind ||
        persisted.lockId !== release.lockId ||
        persisted.toScriptPubkey !== release.toScriptPubkey ||
        persisted.bitcoinNetworkFee !== release.bitcoinNetworkFee ||
        JsonExt.stringify(persisted.cooperativeRequest) !== JsonExt.stringify(release.cooperativeRequest) ||
        persisted.inputUtxoIds.length !== 1 ||
        persisted.inputUtxoIds[0] !== utxo.id
      ) {
        throw new Error(`Bitcoin release ${release.id} already contains a different request`);
      }
      await transaction.bitcoinUtxosTable.setActiveRelease(utxoDraft, release.id);
      return persisted;
    });

    Object.assign(utxo, utxoDraft);
    this.data.releasesById[persisted.id] = persisted;
    return persisted;
  }

  public canRequestDepositReturn(lock: IBitcoinLockRecord, utxo: IBitcoinUtxoRecord): boolean {
    if (utxo.spendStatus === BitcoinUtxoSpendStatus.Spent || utxo.status === BitcoinUtxoStatus.FundingUtxo)
      return false;
    if (this.getActiveForUtxo(utxo)) return false;

    if (utxo.status === BitcoinUtxoStatus.Orphaned && utxo.isOnArgonChain !== false) return true;
    if (this.getLatestForUtxo(utxo)?.kind === BitcoinReleaseKind.Cooperative) return false;
    if (utxo.status === BitcoinUtxoStatus.Orphaned || utxo.status === BitcoinUtxoStatus.Unattached) return true;
    return utxo.fundingRejectionReason === 'BelowMinimum' || !!lock.removalBlockNumber;
  }

  public canRetryDepositReturn(utxo: IBitcoinUtxoRecord): boolean {
    if (utxo.status !== BitcoinUtxoStatus.Orphaned || utxo.isOnArgonChain === false) return false;
    if (utxo.spendStatus === BitcoinUtxoSpendStatus.Spent) return false;

    const release = this.getActiveForUtxo(utxo);
    if (release?.kind !== BitcoinReleaseKind.Orphan) return false;
    if (release.status !== BitcoinReleaseStatus.SubmittingRequestOnArgon || !release.statusError) return false;

    const txInfo = this.getOrphanTransactionInfo(release);
    return !txInfo || !!getTransactionFailureMessage(txInfo);
  }

  public prepareCooperativeRelease({
    lock,
    record,
    toScriptPubkey,
    feeRatePerSatVb,
  }: Omit<Parameters<BitcoinReleases['requestCooperativeRelease']>[0], 'owner' | 'toScriptPubkey'> & {
    toScriptPubkey?: string;
  }): {
    cosign: CosignScript;
    releaseRequest: IReleaseRequest;
  } {
    // Before an address is entered, quote the cheapest supported destination: a P2WPKH output.
    // This script is only a size estimate; requestCooperativeRelease requires the actual destination.
    let destination: string;
    if (toScriptPubkey) destination = addressBytesHex(toScriptPubkey, this.bitcoinLocks.bitcoinNetwork);
    else destination = u8aToHex(OutScript.encode({ type: 'wpkh', hash: new Uint8Array(20) }));
    const cosign = this.bitcoinLocks.createCosignScript({ lock, fundedSatoshis: record.satoshis });
    const bitcoinNetworkFee = cosign.calculateFee(feeRatePerSatVb, 1, destination, false);
    if (bitcoinNetworkFee >= record.satoshis)
      throw new Error('This deposit is too small to cover the Bitcoin network fee.');

    if (record.satoshis - bitcoinNetworkFee < BitcoinCooperativeReleases.getMinimumDestinationSatoshis(destination))
      throw new Error('This deposit is too small to pay the fee and create a spendable return.');

    return {
      cosign,
      releaseRequest: {
        toScriptPubkey: destination,
        bitcoinNetworkFee,
        destinationSatoshis: record.satoshis - bitcoinNetworkFee,
        changeSatoshis: 0n,
      },
    };
  }

  public async requestCooperativeRelease({
    lock,
    record,
    toScriptPubkey,
    feeRatePerSatVb,
    owner,
  }: {
    lock: IBitcoinLockRecord;
    record: IBitcoinUtxoRecord;
    toScriptPubkey: string;
    feeRatePerSatVb: bigint;
    owner: TxSigner;
  }): Promise<IBitcoinReleaseRecord> {
    return this.bitcoinLocks.runInQueueForLock(
      lock,
      async () => {
        if (!lock.lockId || !lock.createdAtArgonBlock || lock.ownerAccount !== owner.address)
          throw new Error(
            "Unable to verify this deposit's history and wallet. Run the Missing Data Scanner under Troubleshooting, then reopen this return in the wallet that received the Bitcoin.",
          );
        if (record.lockId !== lock.lockId || !this.canRequestDepositReturn(lock, record))
          throw new Error('This deposit is not available for a cooperative return.');
        if (record.status === BitcoinUtxoStatus.Orphaned && record.isOnArgonChain !== false)
          throw new Error(
            'This deposit needs a different return process. Go back to Unattached Bitcoin, select Find missing deposits, then reopen this return.',
          );

        const spend = await this.bitcoinLocks.utxoTracking.refreshDepositSpend(record);
        if (spend?.isConfirmed) throw new Error('This Bitcoin deposit is already spent.');
        if (spend) throw new Error('Wait for the pending Bitcoin spend to resolve.');

        // Bind owner authorization to the exact transaction before reserving the deposit.
        const { cosign, releaseRequest } = this.prepareCooperativeRelease({
          lock,
          record,
          toScriptPubkey,
          feeRatePerSatVb,
        });
        const request: IBitcoinCooperativeReleaseRequest = {
          version: 1,
          releaseId: nanoid(),
          ownerAccount: owner.address,
          vaultId: lock.vaultId,
          lockId: lock.lockId,
          createdAtArgonBlock: lock.createdAtArgonBlock,
          utxoRef: { txid: record.txid, outputIndex: record.vout },
          satoshis: record.satoshis,
          ...releaseRequest,
          feeRatePerSatVb,
          expectedTransactionId: '',
          requestSignature: '',
        };
        if (lock.removalBlockNumber) request.removalBlockNumber = lock.removalBlockNumber;

        const psbt = cosign.getCosignPsbt({
          releaseRequest: request,
          utxos: [{ utxoRef: { txid: record.txid, vout: record.vout }, satoshis: record.satoshis }],
        });
        // Bitcoin txids use double SHA-256; the PSBT's hash getter requires finalization.
        // Hash the unsigned bytes so the owner can approve the transaction before signing.
        request.expectedTransactionId = u8aToHex(sha256AsU8a(sha256AsU8a(psbt.unsignedTx)));
        request.requestSignature = signBitcoinCooperativeReleaseRequest(owner, request);
        const finalizedClient = await this.blockWatch.getFinalizedApi();
        await this.bitcoinLocks.cooperativeReleases.verifyRequest(request, finalizedClient);

        // Check operator support before creating a durable request that depends on its mailbox.
        const isOwnVault = this.bitcoinLocks.myVault?.vaultId === lock.vaultId;
        if (!isOwnVault) {
          if (!this.upstreamOperator)
            throw new Error('Connect to this vault operator to request a cooperative return.');
          await this.upstreamOperator.checkBitcoinCooperativeReleaseSupport();
        }

        // Reserve the deposit durably before delivering the request or obtaining the vault signature.
        const release = await this.createDepositRelease(record, {
          id: request.releaseId,
          sendId: request.releaseId,
          kind: BitcoinReleaseKind.Cooperative,
          lockId: lock.lockId,
          status: BitcoinReleaseStatus.WaitingForVaultCosign,
          inputUtxoIds: [record.id],
          ...releaseRequest,
          expectedTransactionId: request.expectedTransactionId,
          cooperativeRequest: request,
          vaultSignatures: [],
        });
        await this.reconcileDepositReleases(lock);
        return release;
      },
      { allowOrphanRecovery: true },
    );
  }

  public async recordArgonRequest(
    release: IBitcoinReleaseRecord,
    facts: Pick<IBitcoinReleaseRecord, 'requestedReleaseAtTick'> &
      Partial<
        Pick<
          IBitcoinReleaseRecord,
          'cosignerGuaranteeMicrogons' | 'argonTxFeeMicrogons' | 'cosignDueFrame' | 'expectedTransactionId'
        >
      >,
  ): Promise<void> {
    await this.advance(release, BitcoinReleaseStatus.WaitingForVaultCosign, facts);
  }

  public async recordVaultCosign(
    release: IBitcoinReleaseRecord,
    facts: Pick<IBitcoinReleaseRecord, 'vaultSignatures'> & Partial<Pick<IBitcoinReleaseRecord, 'cosignBlockNumber'>>,
  ): Promise<void> {
    if (facts.vaultSignatures.length !== release.inputUtxoIds.length) {
      throw new Error(
        `Bitcoin release ${release.id} has ${facts.vaultSignatures.length} signatures for ${release.inputUtxoIds.length} inputs`,
      );
    }
    await this.advance(release, BitcoinReleaseStatus.ReadyForBitcoinBroadcast, facts);
  }

  public async applyVaultCosignResult(args: {
    lockId: number;
    releaseNumber: number;
    vaultSignatures: Uint8Array[];
    cosignBlockNumber: number;
  }): Promise<void> {
    const { lockId, releaseNumber, vaultSignatures, cosignBlockNumber } = args;
    const lock = this.bitcoinLocks.getLockById(lockId);
    if (!lock) return;

    await this.bitcoinLocks.runInQueueForLock(
      lock,
      async () => {
        const release = this.getActiveForLock(lock);
        if (release?.releaseNumber !== releaseNumber) return;
        await this.recordVaultCosign(release, { vaultSignatures, cosignBlockNumber });
        await this.reconcileLockRelease(lock, false);
      },
      { skipActionAvailability: true },
    );
  }

  public async recordCompensation(release: IBitcoinReleaseRecord, compensationMicrogons: bigint): Promise<void> {
    await this.update(release, { compensationMicrogons });
  }

  public async recordBitcoinBroadcast(
    release: IBitcoinReleaseRecord,
    facts: Pick<
      IBitcoinReleaseRecord,
      'bitcoinTxid' | 'bitcoinFirstSeenAt' | 'bitcoinFirstSeenHeight' | 'bitcoinFirstSeenOracleHeight'
    >,
  ): Promise<void> {
    await this.advance(release, BitcoinReleaseStatus.ConfirmingOnBitcoin, facts);
  }

  public async recordPreparedBitcoinTransaction(release: IBitcoinReleaseRecord, bitcoinTxid: string): Promise<void> {
    await this.update(release, { bitcoinTxid, statusError: undefined });
  }

  public async recordBitcoinConfirmation(
    release: IBitcoinReleaseRecord,
    facts: Pick<IBitcoinReleaseRecord, 'bitcoinConfirmedHeight'>,
  ): Promise<void> {
    await this.advance(release, BitcoinReleaseStatus.WaitingForArgonRecognition, facts);
  }

  public async recordBitcoinConfirmationCheck(
    release: IBitcoinReleaseRecord,
    bitcoinLastConfirmationCheckOracleHeight: number,
  ): Promise<void> {
    await this.update(release, {
      bitcoinLastConfirmationCheckAt: new Date(),
      bitcoinLastConfirmationCheckOracleHeight,
    });
  }

  public async recordRetryableError(release: IBitcoinReleaseRecord, error: unknown): Promise<void> {
    await this.update(release, { statusError: String(error) });
  }

  public async finalizeLockRequest(
    lock: IBitcoinLockRecord,
    finalized: {
      releaseId: string;
      request: IReleaseRequestDetails;
      inputUtxoIds: number[];
      requestedReleaseAtTick: number;
      argonTxFeeMicrogons: bigint;
    },
  ): Promise<void> {
    if (this.bitcoinLocks.isTerminalLock(lock)) return;
    const release = this.getById(finalized.releaseId);
    if (!release || lock.activeReleaseId !== release.id) return;
    if (
      !isSameLockReleaseRequest(release, {
        ...finalized.request,
        inputUtxoIds: finalized.inputUtxoIds,
      })
    ) {
      throw new Error(`Bitcoin release ${release.id} does not match its finalized Argon request`);
    }

    await this.recordArgonRequest(release, {
      requestedReleaseAtTick: finalized.requestedReleaseAtTick,
      cosignerGuaranteeMicrogons: finalized.request.securitizationAtRisk,
      cosignDueFrame: finalized.request.cosignDueFrame,
      expectedTransactionId: finalized.request.expectedTransactionId,
      argonTxFeeMicrogons: finalized.argonTxFeeMicrogons,
    });
    this.bitcoinLocks.publishFinancialRevision();
  }

  public async finalizeOrphanRequest(release: IBitcoinReleaseRecord, blockHash: Uint8Array): Promise<void> {
    if (
      release.kind !== BitcoinReleaseKind.Orphan ||
      release.status !== BitcoinReleaseStatus.SubmittingRequestOnArgon
    ) {
      return;
    }

    const client = await getMainchainClient(true);
    const api = await client.at(blockHash);
    const currentTick = await api.query.ticks.currentTick();
    if (currentTick === null) throw new Error(`Bitcoin release ${release.id} finalized without a current tick`);

    await this.recordArgonRequest(release, { requestedReleaseAtTick: Number(currentTick) });
    await this.syncOrphanCosignCounterSubscriptions(client);

    const lock = this.bitcoinLocks.getLockById(release.lockId);
    if (lock) await this.reconcileDepositReleases(lock);
  }

  public async reconcileLockRelease(lock: IBitcoinLockRecord, hasNewOracleBitcoinBlockHeight: boolean): Promise<void> {
    if (this.bitcoinLocks.isTerminalLock(lock)) return;

    let release = this.getActiveForLock(lock);
    if (!release) {
      this.reportMissingReleaseForLock(lock);
      return;
    }

    if (release.status === BitcoinReleaseStatus.SubmittingRequestOnArgon) {
      await this.syncLockArgonRequest(lock, await getMainchainClient(true)).catch(error => {
        console.warn(`[BitcoinReleases] Error syncing release request for ${lock.uuid}`, error);
      });
      release = this.getActiveForLock(lock) ?? release;
    }

    if (release.status === BitcoinReleaseStatus.WaitingForVaultCosign) {
      await this.syncLockVaultCosign(lock).catch(error => {
        console.warn(`[BitcoinReleases] Error syncing release cosign for ${lock.uuid}`, error);
      });
      release = this.getActiveForLock(lock) ?? release;
    }

    if (release.status === BitcoinReleaseStatus.ReadyForBitcoinBroadcast) {
      const sinceLastCheck = Date.now() - (release.bitcoinLastConfirmationCheckAt?.getTime() ?? 0);
      if (!hasNewOracleBitcoinBlockHeight && sinceLastCheck < 30_000) return;

      try {
        await this.recordBitcoinConfirmationCheck(release, this.bitcoinLocks.data.oracleBitcoinBlockHeight);
        const observed = await this.findBitcoinTransaction({
          lock,
          release,
          fundingUtxos: this.getInputUtxos(release),
        });
        if (observed) {
          await this.recordBitcoinBroadcast(release, observed);
          if (observed.bitcoinConfirmedHeight !== undefined) {
            await this.recordBitcoinConfirmation(release, observed);
          }
        } else if (this.walletKeys.canSign) {
          await this.submitLockToBitcoin(lock, release);
        }
      } catch (error) {
        await this.recordRetryableError(release, error);
        return;
      }
      release = this.getActiveForLock(lock) ?? release;
    }

    if (release.status === BitcoinReleaseStatus.ConfirmingOnBitcoin) {
      const confirmingRelease = release;
      if (hasNewOracleBitcoinBlockHeight) {
        await this.recordBitcoinConfirmationCheck(
          confirmingRelease,
          this.bitcoinLocks.data.oracleBitcoinBlockHeight,
        ).catch(error =>
          console.warn(`[BitcoinReleases] Error updating release confirmation check for ${lock.uuid}`, error),
        );
      }

      await this.syncLockBitcoinConfirmation(confirmingRelease).catch(async error => {
        await this.recordRetryableError(confirmingRelease, error);
        console.warn(`[BitcoinReleases] Error syncing release completion for ${lock.uuid}`, error);
      });
      release = this.getActiveForLock(lock) ?? confirmingRelease;
    }

    if (release.status === BitcoinReleaseStatus.WaitingForArgonRecognition) {
      await this.reconcileRecognizedLockRelease(lock, release).catch(async error => {
        await this.recordRetryableError(release, error);
        console.warn(`[BitcoinReleases] Error reconciling release completion for ${lock.uuid}`, error);
      });
    }
  }

  public async reconcileDepositReleases(lock: IBitcoinLockRecord, kind?: BitcoinReleaseKind): Promise<void> {
    const releases = this.getActiveDepositReleases().filter(
      release => release.lockId === lock.lockId && (kind === undefined || release.kind === kind),
    );

    for (let release of releases) {
      const utxo = this.getInputUtxos(release)[0];
      if (!utxo || utxo.activeReleaseId !== release.id) continue;

      if (release.kind === BitcoinReleaseKind.Cooperative) {
        // A mailbox reply can make this return ready to broadcast in the same pass.
        if (release.status === BitcoinReleaseStatus.WaitingForVaultCosign && this.walletKeys.canSign)
          await this.syncCooperativeVaultCosign(release);
        if (release.status === BitcoinReleaseStatus.ReadyForBitcoinBroadcast && this.walletKeys.canSign)
          await this.submitDepositToBitcoin(lock, release);
        continue;
      }

      const txInfo =
        release.status === BitcoinReleaseStatus.SubmittingRequestOnArgon
          ? this.getOrphanTransactionInfo(release)
          : undefined;
      const txFailure = getTransactionFailureMessage(txInfo);
      if (txInfo && !txFailure && txInfo.tx.status !== TransactionStatus.Finalized) continue;

      const isBeforeVaultCosign =
        release.status === BitcoinReleaseStatus.SubmittingRequestOnArgon ||
        release.status === BitcoinReleaseStatus.WaitingForVaultCosign;
      if (utxo.isOnArgonChain === false && isBeforeVaultCosign) {
        try {
          await this.reconcileMissingOrphanReturn(lock, utxo, release);
        } catch (error) {
          await this.recordRetryableError(release, error);
          continue;
        }
        release = this.getById(release.id) ?? release;
      }

      if (release.status === BitcoinReleaseStatus.SubmittingRequestOnArgon) {
        if (!txInfo || txFailure) {
          const recoveredFromChain = await this.syncOrphanRequestFromChain(lock, utxo, release);
          if (!recoveredFromChain) {
            await this.recordRetryableError(
              release,
              txFailure ??
                'The return request was not submitted. Retry the return to submit the saved destination and fee.',
            );
            continue;
          }
        } else {
          const blockHash = txInfo.tx.blockHash ?? (await txInfo.txResult.waitForInFirstBlock);
          await this.finalizeOrphanRequest(release, typeof blockHash === 'string' ? hexToU8a(blockHash) : blockHash);
        }
        release = this.getById(release.id) ?? release;
      }

      if (release.status === BitcoinReleaseStatus.WaitingForVaultCosign && this.walletKeys.canSign) {
        await this.syncOrphanVaultCosign(lock, release);
        release = this.getById(release.id) ?? release;
      }

      if (release.status === BitcoinReleaseStatus.ReadyForBitcoinBroadcast && this.walletKeys.canSign) {
        await this.submitDepositToBitcoin(lock, release);
      }
    }
  }

  public async syncDepositBitcoinProcessing(
    oracleBitcoinBlockHeight: number,
    kind?: BitcoinReleaseKind,
  ): Promise<void> {
    const tasks = this.getActiveDepositReleases()
      .filter(release => kind === undefined || release.kind === kind)
      .map(async release => {
        const utxo = this.getInputUtxos(release)[0];
        if (!utxo || utxo.activeReleaseId !== release.id) return;

        // Migration 33 put completed Orphan returns into the Lock's Argon-recognition state.
        if (release.status === BitcoinReleaseStatus.WaitingForArgonRecognition) {
          if (release.bitcoinConfirmedHeight === undefined) return;

          await this.completeDepositRelease(utxo, release, release.bitcoinConfirmedHeight);
          return;
        }
        if (release.status !== BitcoinReleaseStatus.ConfirmingOnBitcoin || !release.bitcoinTxid) return;

        try {
          await this.recordBitcoinConfirmationCheck(release, oracleBitcoinBlockHeight);
        } catch (error) {
          console.warn('[BitcoinReleases] Error updating deposit return confirmation check', error);
        }

        const status = await this.mempool
          .getTxStatus(release.bitcoinTxid, oracleBitcoinBlockHeight)
          .catch(() => undefined);
        if (status && !release.bitcoinFirstSeenAt) {
          await this.recordBitcoinBroadcast(release, {
            bitcoinTxid: release.bitcoinTxid,
            bitcoinFirstSeenAt: new Date(),
            bitcoinFirstSeenHeight: status.transactionBlockHeight,
            bitcoinFirstSeenOracleHeight: oracleBitcoinBlockHeight,
          });
        }
        if (status?.isConfirmed) {
          await this.completeDepositRelease(utxo, release, status.transactionBlockHeight);
        }
      });

    await Promise.allSettled(tasks);
  }

  public async syncOrphanVaultCosign(lock: IBitcoinLockRecord, release: IBitcoinReleaseRecord): Promise<void> {
    if (release.kind !== BitcoinReleaseKind.Orphan || release.status !== BitcoinReleaseStatus.WaitingForVaultCosign) {
      return;
    }

    const myVault = this.bitcoinLocks.myVault;
    if (myVault?.vaultId !== lock.vaultId) return;

    const utxo = this.getInputUtxos(release)[0];
    if (!utxo || utxo.activeReleaseId !== release.id) return;
    if (!(await this.syncOrphanRequestFromChain(lock, utxo, release))) return;

    const signature = await myVault.createVaultSignatureForMyOrphanedUtxoRelease({
      lock,
      txid: utxo.txid,
      vout: utxo.vout,
      satoshis: utxo.satoshis,
      toScriptPubkey: release.toScriptPubkey,
      bitcoinNetworkFee: release.bitcoinNetworkFee,
    });
    if (signature) await this.recordVaultCosign(release, { vaultSignatures: [signature] });
  }

  public async syncOrphanCosignCounterSubscriptions(client: ArgonClient): Promise<void> {
    const subscriptions = new Map<
      string,
      { vaultId: number; ownerAccount: string; utxoRefs: { txid: string; outputIndex: number }[] }
    >();

    for (const release of this.getActiveDepositReleases()) {
      if (release.kind !== BitcoinReleaseKind.Orphan) continue;
      if (release.status !== BitcoinReleaseStatus.WaitingForVaultCosign) continue;
      const lock = this.bitcoinLocks.getLockById(release.lockId);
      if (!lock?.ownerAccount) continue;
      const key = `${lock.vaultId}:${lock.ownerAccount}`;
      let subscription = subscriptions.get(key);
      if (!subscription) {
        subscription = { vaultId: lock.vaultId, ownerAccount: lock.ownerAccount, utxoRefs: [] };
        subscriptions.set(key, subscription);
      }
      for (const utxo of this.getInputUtxos(release)) {
        subscription.utxoRefs.push({ txid: utxo.txid, outputIndex: utxo.vout });
      }
    }

    const activeKeys = new Set<string>();
    for (const [ownerKey, { vaultId, ownerAccount, utxoRefs }] of subscriptions) {
      const key = `${ownerKey}:${utxoRefs
        .map(utxo => `${utxo.txid}:${utxo.outputIndex}`)
        .sort()
        .join(',')}`;
      activeKeys.add(key);
      if (this.#orphanCosignCounterSubscriptions.has(key)) continue;

      let previousCount: number | undefined;
      const unsubscribe = await client.query.bitcoinLocks.orphanedUtxosByAccount.multi(
        utxoRefs.map(utxo => [ownerAccount, utxo] as const),
        orphans => {
          const nextCount = orphans.filter(orphan => orphan?.vaultId === vaultId && orphan.cosignRequest).length;
          if (previousCount !== undefined && nextCount < previousCount) {
            const bestBlockNumber = this.blockWatch.bestBlockHeader.blockNumber;
            const scanThroughBlock = bestBlockNumber + 1;
            const latestProcessedBlock = this.bitcoinLocks.data.latestArgonBlock?.blockNumber ?? bestBlockNumber - 1;
            const scanFromBlock = Math.max(1, Math.min(latestProcessedBlock + 1, bestBlockNumber));

            this.#orphanEventScanFromBlock = Math.min(this.#orphanEventScanFromBlock ?? scanFromBlock, scanFromBlock);
            this.#orphanEventScanThroughBlock = Math.max(
              this.#orphanEventScanThroughBlock ?? scanThroughBlock,
              scanThroughBlock,
            );
          }
          previousCount = nextCount;
        },
      );
      if (unsubscribe) this.#orphanCosignCounterSubscriptions.set(key, unsubscribe);
    }

    for (const [key, unsubscribe] of this.#orphanCosignCounterSubscriptions) {
      if (activeKeys.has(key)) continue;
      unsubscribe();
      this.#orphanCosignCounterSubscriptions.delete(key);
    }
  }

  public async recoverPendingOrphanCosignEvents(settledThroughBlock: number): Promise<void> {
    const requestedThroughBlock = this.#orphanEventScanThroughBlock;
    if (this.#orphanEventScanFromBlock === undefined || requestedThroughBlock === undefined) return;

    const scanThroughBlock = Math.min(requestedThroughBlock, settledThroughBlock);
    if (this.#orphanEventScanFromBlock > scanThroughBlock) return;

    while (this.#orphanEventScanFromBlock !== undefined && this.#orphanEventScanFromBlock <= scanThroughBlock) {
      const block = await this.blockWatch.getHeaderByBlockNumber(this.#orphanEventScanFromBlock);
      const events = await this.blockWatch.getEvents(block);
      await this.applyOrphanCosignEvents(block, events);
      this.#orphanEventScanFromBlock = block.blockNumber + 1;
    }

    if (this.#orphanEventScanFromBlock > requestedThroughBlock) {
      this.#orphanEventScanFromBlock = undefined;
      this.#orphanEventScanThroughBlock = undefined;
    }
  }

  public async applyOrphanCosignEvents(
    block: Pick<IBlockHeaderInfo, 'blockNumber'>,
    events: RuntimeSystemEventRecord[],
  ): Promise<void> {
    for (const { event } of events) {
      const runtimeEvent = toRuntimeEvent(event);
      if (runtimeEvent?.section !== 'bitcoinLocks' || runtimeEvent.method !== 'OrphanedUtxoCosigned') continue;

      const lockId = runtimeEvent.data.lockId ?? runtimeEvent.data.utxoId;
      const { accountId, signature, utxoRef } = runtimeEvent.data;
      if (lockId === undefined) continue;
      const lock = this.bitcoinLocks.getLockById(lockId);
      if (!lock || (accountId && accountId !== lock.ownerAccount)) continue;
      const utxo = this.utxoTracking.getUtxoRecord(lockId, utxoRef.txid, utxoRef.outputIndex);
      if (!utxo) continue;
      const release = this.getActiveForUtxo(utxo);
      if (!release || release.kind !== BitcoinReleaseKind.Orphan) continue;

      await this.recordVaultCosign(release, {
        vaultSignatures: [signature],
        cosignBlockNumber: block.blockNumber,
      });
    }
  }

  public async shutdown(): Promise<void> {
    clearInterval(this.#cooperativeReleasePoll);
    this.#cooperativeReleasePoll = undefined;
    for (const unsubscribe of this.#orphanCosignCounterSubscriptions.values()) unsubscribe();
    this.#orphanCosignCounterSubscriptions.clear();
    await this.#cooperativeReleasePollPromise;
  }

  public async completeLockReleaseFromArgon(
    lock: IBitcoinLockRecord,
    release: IBitcoinReleaseRecord,
    block: IBlockHeaderInfo,
    api: ArgonApi,
    eventRecord: RuntimeSystemEventRecord,
    blockEvents: readonly RuntimeSystemEventRecord[] = [eventRecord],
  ): Promise<void> {
    const runtimeEvent = toRuntimeEvent(eventRecord.event);
    const extrinsicIndex = eventRecord.phase.type === 'ApplyExtrinsic' ? eventRecord.phase.value : undefined;
    const blockTime = new Date(block.blockTime);
    if (runtimeEvent?.section !== 'bitcoinLocks') return;

    if (release.changeSatoshis > 0n) {
      if (runtimeEvent.method !== 'BitcoinSpentAfterRelease') return;
      if (runtimeEvent.data.lockId !== lock.lockId) return;
      if (runtimeEvent.data.releaseNumber !== release.releaseNumber) return;

      if (runtimeEvent.data.bitcoinHeight === undefined) {
        throw new Error(`Bitcoin release ${release.id} settlement has no Bitcoin height`);
      }

      if (extrinsicIndex === undefined) {
        throw new Error(`Bitcoin release ${release.id} settlement is missing its extrinsic index`);
      }

      const settlementLock = await getHistoricalBitcoinLockDetails(api, lock.lockId!);
      const settlementIndex = blockEvents.findIndex(candidate => {
        const event = toRuntimeEvent(candidate.event);
        if (candidate.phase.type !== 'ApplyExtrinsic') return false;
        if (candidate.phase.value !== extrinsicIndex) return false;
        if (event?.section !== 'bitcoinLocks' || event.method !== 'BitcoinSpentAfterRelease') return false;

        return event.data.lockId === release.lockId && event.data.releaseNumber === release.releaseNumber;
      });

      const expiredAfterSettlement =
        settlementIndex >= 0 &&
        blockEvents.slice(settlementIndex + 1).some(candidate => {
          const event = toRuntimeEvent(candidate.event);
          if (candidate.phase.type !== 'ApplyExtrinsic') return false;
          if (candidate.phase.value !== extrinsicIndex) return false;
          if (event?.section !== 'bitcoinLocks' || event.method !== 'BitcoinLockTerminated') return false;

          return event.data.lockId === release.lockId && !event.data.wasUtxoSpent;
        });

      if (!settlementLock && !expiredAfterSettlement) {
        throw new Error(`Bitcoin release ${release.id} did not retain its expected Lock`);
      }

      let removalPrice: bigint | undefined;
      if (!settlementLock) {
        const rates = await this.currency.fetchMainchainRatesAtBlock({ api, block });
        removalPrice = rates.BTC;
      }

      let currentLock: BitcoinLock | undefined;
      if (settlementLock) {
        currentLock = await BitcoinLock.get(await this.blockWatch.getFinalizedApi(), lock.lockId!);
      }

      const db = await this.dbPromise;
      const settled = await db.transaction(async transaction => {
        const releaseDraft = await transaction.bitcoinReleasesTable.getById(release.id);
        const lockDraft = await transaction.bitcoinLocksTable.getByLockId(release.lockId);
        if (!releaseDraft || !lockDraft) return;

        if (lockDraft.activeReleaseId !== release.id) return;
        if (releaseDraft.kind !== BitcoinReleaseKind.Lock) return;
        if (releaseDraft.changeSatoshis === 0n) return;
        if (!releaseDraft.expectedTransactionId) return;

        const changeOutput = readBitcoinReleaseChange(releaseDraft, settlementLock?.fundingUtxos);

        const inputIds = new Set(releaseDraft.inputUtxoIds);
        const inputDrafts = (await transaction.bitcoinUtxosTable.fetchByLockId(release.lockId)).filter(input =>
          inputIds.has(input.id),
        );

        if (inputDrafts.length !== releaseDraft.inputUtxoIds.length) {
          throw new Error(`Bitcoin release ${release.id} no longer owns its funding inputs`);
        }
        if (
          inputDrafts.some(
            input => input.activeReleaseId !== release.id || input.spendStatus === BitcoinUtxoSpendStatus.Spent,
          )
        ) {
          throw new Error(`Bitcoin release ${release.id} no longer owns its funding inputs`);
        }

        const change = await transaction.bitcoinUtxosTable.insert({
          lockId: release.lockId,
          txid: changeOutput.utxoRef.txid,
          vout: changeOutput.utxoRef.vout,
          satoshis: changeOutput.satoshis,
          network: lockDraft.network,
          status: BitcoinUtxoStatus.FundingUtxo,
          spendStatus: BitcoinUtxoSpendStatus.Unspent,
          createdByReleaseId: release.id,
          firstSeenAt: blockTime,
          firstSeenOnArgonAt: blockTime,
          firstSeenBitcoinHeight: Number(runtimeEvent.data.bitcoinHeight),
          firstSeenOracleHeight: Number(runtimeEvent.data.bitcoinHeight),
        });

        await transaction.bitcoinReleasesTable.update(releaseDraft, {
          status: BitcoinReleaseStatus.Complete,
          statusError: undefined,
          argonCompletionBlockNumber: block.blockNumber,
          argonCompletionBlockHash: block.blockHash,
          argonCompletionBlockTime: blockTime,
          argonCompletionExtrinsicIndex: extrinsicIndex,
        });

        for (const input of inputDrafts) await transaction.bitcoinUtxosTable.setSpent(input, release.id);

        // An older settlement must preserve funding already observed in the current Lock.
        const hasNewerFunding = lockDraft.fundingUtxoIds.some(id => !inputIds.has(id));
        let fundingLock: IBitcoinLock | undefined = currentLock;
        if (!fundingLock && !hasNewerFunding) {
          fundingLock = settlementLock;
        }

        let fundingUtxos = [change];
        if (fundingLock) {
          fundingUtxos = await this.utxoTracking.persistFundingUtxos(transaction, lockDraft, fundingLock);
        } else if (!hasNewerFunding) {
          lockDraft.fundingUtxoIds = [change.id];
        }

        if (settlementLock) {
          await transaction.bitcoinLocksTable.clearActiveRelease(lockDraft, BitcoinLockStatus.LockFunded);

          // Record the historical guarantee even when the current Lock has changed since settlement.
          await recordFinalizedSecuritization(transaction, {
            block,
            extrinsicIndex,
            lock: settlementLock,
            origin: 'partial-release',
          });
        } else {
          lockDraft.fundedSatoshis = releaseDraft.changeSatoshis;
          lockDraft.securitizedSatoshis = bigIntMin(lockDraft.securitizedSatoshis, releaseDraft.changeSatoshis);
          await transaction.bitcoinLocksTable.saveRecoveredHistory(lockDraft);
          await transaction.bitcoinLocksTable.recordRemoval(lockDraft, BitcoinLockStatus.Releasing, {
            removalBlockNumber: block.blockNumber,
            removalBlockHash: block.blockHash,
            removalBlockTime: blockTime,
            removalExtrinsicIndex: extrinsicIndex,
            removalReason: 'expired',
            btcPriceAtRemovalMicrogons: removalPrice,
          });
          await transaction.bitcoinLocksTable.clearActiveRelease(lockDraft, BitcoinLockStatus.Releasing);
          await closeFinalizedSecuritization(transaction, {
            ownerAccount: lockDraft.ownerAccount ?? this.walletKeys.defaultArgonAddress,
            lockId: release.lockId,
            block,
            extrinsicIndex,
          });
        }

        return { releaseDraft, lockDraft, inputDrafts, fundingUtxos };
      });
      if (!settled) return;

      Object.assign(release, settled.releaseDraft);
      Object.assign(lock, settled.lockDraft);
      for (const input of settled.inputDrafts) {
        const published = this.utxoTracking.getUtxoRecordById(input.id);
        if (published) Object.assign(published, input);
      }

      for (const utxo of settled.fundingUtxos) this.utxoTracking.publishUtxo(utxo);
      this.data.releasesById[release.id] = release;
      this.bitcoinLocks.publishFinancialRevision();
      return;
    }

    if (runtimeEvent.method !== 'BitcoinUtxoCosigned') return;
    if (runtimeEvent.data.lockId !== lock.lockId) return;
    if (runtimeEvent.data.releaseNumber !== release.releaseNumber) return;

    const rates = await this.currency.fetchMainchainRatesAtBlock({ api, block }).catch(error => {
      console.warn(`[BitcoinReleases] Unable to load removal price for ${lock.uuid}`, error);
      return undefined;
    });

    await this.completeLockRelease(
      lock,
      release,
      {
        argonCompletionBlockNumber: block.blockNumber,
        argonCompletionBlockHash: block.blockHash,
        argonCompletionBlockTime: blockTime,
        argonCompletionExtrinsicIndex: extrinsicIndex,
      },
      {
        removalBlockNumber: block.blockNumber,
        removalBlockHash: block.blockHash,
        removalBlockTime: blockTime,
        removalExtrinsicIndex: extrinsicIndex,
        removalReason: 'released',
        btcPriceAtRemovalMicrogons: rates?.BTC,
      },
      block,
    );
  }

  public async findBitcoinTransaction({
    lock,
    release,
    fundingUtxos,
  }: {
    lock: IBitcoinLockRecord;
    release: IBitcoinReleaseRecord;
    fundingUtxos: IBitcoinUtxoRecord[];
  }): Promise<
    | Pick<
        IBitcoinReleaseRecord,
        | 'bitcoinTxid'
        | 'bitcoinFirstSeenAt'
        | 'bitcoinFirstSeenHeight'
        | 'bitcoinFirstSeenOracleHeight'
        | 'bitcoinConfirmedHeight'
      >
    | undefined
  > {
    const oracleHeight = this.bitcoinLocks.data.oracleBitcoinBlockHeight;
    const cached = this.getById(release.id);
    let txid = release.bitcoinTxid ?? cached?.bitcoinTxid ?? release.expectedTransactionId;
    let status;
    if (txid) {
      const expectedTxid =
        release.expectedTransactionId ?? this.getLockBitcoinTransactionId(lock, release, fundingUtxos);
      if (txid !== expectedTxid) {
        throw new Error(`Bitcoin release ${release.id} has a transaction other than its request`);
      }
    }
    if (txid && cached?.bitcoinTxid === txid && cached.bitcoinConfirmedHeight !== undefined) {
      const {
        bitcoinTxid,
        bitcoinFirstSeenAt,
        bitcoinFirstSeenHeight,
        bitcoinFirstSeenOracleHeight,
        bitcoinConfirmedHeight,
      } = cached;
      return {
        bitcoinTxid,
        bitcoinFirstSeenAt,
        bitcoinFirstSeenHeight,
        bitcoinFirstSeenOracleHeight,
        bitcoinConfirmedHeight,
      };
    }

    if (txid) {
      status = await this.mempool.getTxStatus(txid, oracleHeight);
    } else {
      for (const fundingUtxo of fundingUtxos) {
        const outspend = await this.mempool.getOutspendStatus(fundingUtxo.txid, fundingUtxo.vout, oracleHeight);
        if (!outspend) continue;

        const expectedTxid = this.getLockBitcoinTransactionId(lock, release, fundingUtxos);
        if (outspend.txid !== expectedTxid) {
          throw new Error(`Bitcoin release ${release.id} funding was spent by a different transaction`);
        }
        txid = outspend.txid;
        status = outspend;
        break;
      }
    }
    if (!status || !txid) return;

    return {
      bitcoinTxid: txid,
      bitcoinFirstSeenAt: release.bitcoinFirstSeenAt ?? new Date(status.transactionBlockTime * 1_000 || Date.now()),
      bitcoinFirstSeenHeight: release.bitcoinFirstSeenHeight ?? status.transactionBlockHeight,
      bitcoinFirstSeenOracleHeight: release.bitcoinFirstSeenOracleHeight ?? oracleHeight,
      ...(status.isConfirmed ? { bitcoinConfirmedHeight: status.transactionBlockHeight } : {}),
    };
  }

  public async buildLockBitcoinTransaction(
    lock: IBitcoinLockRecord,
    release: IBitcoinReleaseRecord,
  ): Promise<{ txid: string; bytes: Uint8Array }> {
    if (lock.cosignVersion !== 'v1') {
      throw new Error(`Unsupported cosign version: ${lock.cosignVersion}`);
    }

    const fundingUtxos = this.getInputUtxos(release);
    if (release.vaultSignatures.length !== fundingUtxos.length) {
      throw new Error(`Bitcoin release ${release.id} cosignature count does not match its input count`);
    }
    const outpoints = new Set<string>();
    for (const record of fundingUtxos) {
      const outpoint = `${record.txid}:${record.vout}`;
      if (outpoints.has(outpoint)) {
        throw new Error(`Bitcoin lock ${lock.lockId} has duplicate funding UTXO ${outpoint}`);
      }
      outpoints.add(outpoint);
    }

    const scriptLock = this.bitcoinLocks.getCosignScriptLock({ lock, fundedSatoshis: lock.fundedSatoshis });
    const signer = await this.walletKeys.getBitcoinSigner(lock.hdPath, this.bitcoinLocks.bitcoinNetwork);
    const tx = signer.cosignAndGenerateTx(scriptLock, {
      releaseRequest: release,
      vaultCosignatures: release.vaultSignatures,
      utxos: fundingUtxos.map(record => ({
        utxoRef: { txid: record.txid, vout: record.vout },
        satoshis: record.satoshis,
      })),
    });
    if (!tx?.isFinal) {
      throw new Error(`Failed to build finalized release transaction for lock ${lock.lockId}`);
    }
    const txid = `0x${tx.hash}`;
    if (!release.expectedTransactionId) {
      throw new Error(`Bitcoin release ${release.id} has no finalized transaction commitment`);
    }
    if (release.expectedTransactionId !== txid) {
      throw new Error(`Bitcoin release ${release.id} produced a transaction other than its finalized commitment`);
    }
    return { bytes: tx.toBytes(true, true), txid };
  }

  public async completeLockRelease(
    lock: IBitcoinLockRecord,
    release: IBitcoinReleaseRecord,
    completion: Pick<
      IBitcoinReleaseRecord,
      | 'argonCompletionBlockNumber'
      | 'argonCompletionBlockHash'
      | 'argonCompletionBlockTime'
      | 'argonCompletionExtrinsicIndex'
    >,
    removal: Pick<
      IBitcoinLockRecord,
      | 'removalBlockNumber'
      | 'removalBlockHash'
      | 'removalBlockTime'
      | 'removalExtrinsicIndex'
      | 'removalReason'
      | 'btcPriceAtRemovalMicrogons'
    >,
    finalizedBlock?: IBlockHeaderInfo,
  ): Promise<void> {
    if (release.kind !== BitcoinReleaseKind.Lock || lock.activeReleaseId !== release.id) return;

    const inputUtxos = this.getInputUtxos(release);
    const releaseDraft = { ...release };
    const lockDraft = { ...lock };
    const utxoDrafts = inputUtxos.map(utxo => ({ ...utxo }));
    const db = await this.dbPromise;
    await db.transaction(async transaction => {
      await transaction.bitcoinReleasesTable.update(releaseDraft, {
        ...completion,
        status: BitcoinReleaseStatus.Complete,
        statusError: undefined,
      });
      await transaction.bitcoinLocksTable.recordRemoval(lockDraft, BitcoinLockStatus.Released, removal);
      await transaction.bitcoinLocksTable.setReleased(lockDraft);
      for (const utxo of utxoDrafts) await transaction.bitcoinUtxosTable.setSpent(utxo, release.id);
      if (finalizedBlock) {
        await closeFinalizedSecuritization(transaction, {
          ownerAccount: this.walletKeys.defaultArgonAddress,
          lockId: release.lockId,
          block: finalizedBlock,
          extrinsicIndex: completion.argonCompletionExtrinsicIndex,
        });
      }
    });

    Object.assign(release, releaseDraft);
    Object.assign(lock, lockDraft);
    utxoDrafts.forEach((utxo, index) => Object.assign(inputUtxos[index], utxo));
    this.data.releasesById[release.id] = release;
    this.bitcoinLocks.publishFinancialRevision();
  }

  public async completeDepositRelease(
    utxo: IBitcoinUtxoRecord,
    release: IBitcoinReleaseRecord,
    bitcoinConfirmedHeight: number,
  ): Promise<void> {
    if (
      release.kind === BitcoinReleaseKind.Lock ||
      utxo.activeReleaseId !== release.id ||
      release.inputUtxoIds.length !== 1 ||
      release.inputUtxoIds[0] !== utxo.id
    ) {
      return;
    }

    const releaseDraft = { ...release };
    const utxoDraft = { ...utxo };
    const db = await this.dbPromise;
    await db.transaction(async transaction => {
      await transaction.bitcoinReleasesTable.update(releaseDraft, {
        status: BitcoinReleaseStatus.Complete,
        bitcoinConfirmedHeight,
        statusError: undefined,
      });
      await transaction.bitcoinUtxosTable.setSpent(utxoDraft, release.id);
    });

    Object.assign(release, releaseDraft);
    Object.assign(utxo, utxoDraft);
    this.data.releasesById[release.id] = release;
  }

  public async failRelease(release: IBitcoinReleaseRecord, error: unknown): Promise<void> {
    const db = await this.dbPromise;
    const failed = await db.transaction(async transaction => {
      const releaseDraft = await transaction.bitcoinReleasesTable.getById(release.id);
      if (!releaseDraft) return;

      const isSubmittingArgonRequest = releaseDraft.status === BitcoinReleaseStatus.SubmittingRequestOnArgon;
      const isAwaitingCooperativeCosign =
        releaseDraft.kind === BitcoinReleaseKind.Cooperative &&
        releaseDraft.status === BitcoinReleaseStatus.WaitingForVaultCosign;
      const isUnbroadcastCooperativeReturn =
        releaseDraft.kind === BitcoinReleaseKind.Cooperative &&
        releaseDraft.status === BitcoinReleaseStatus.ReadyForBitcoinBroadcast &&
        !releaseDraft.bitcoinTxid;
      const isAwaitingPartialLockCosign =
        releaseDraft.kind === BitcoinReleaseKind.Lock &&
        releaseDraft.status === BitcoinReleaseStatus.WaitingForVaultCosign &&
        releaseDraft.changeSatoshis > 0n;
      if (
        !isSubmittingArgonRequest &&
        !isAwaitingCooperativeCosign &&
        !isUnbroadcastCooperativeReturn &&
        !isAwaitingPartialLockCosign
      )
        return;

      const inputIds = new Set(releaseDraft.inputUtxoIds);
      const utxoDrafts = (await transaction.bitcoinUtxosTable.fetchByLockId(releaseDraft.lockId)).filter(utxo =>
        inputIds.has(utxo.id),
      );
      let lockDraft: IBitcoinLockRecord | undefined;
      if (releaseDraft.kind === BitcoinReleaseKind.Lock) {
        lockDraft = await transaction.bitcoinLocksTable.getByLockId(releaseDraft.lockId);
        if (!lockDraft || lockDraft.activeReleaseId !== releaseDraft.id) return;
      } else if (utxoDrafts.length !== 1 || utxoDrafts[0].activeReleaseId !== releaseDraft.id) {
        return;
      }

      await transaction.bitcoinReleasesTable.update(releaseDraft, {
        status: BitcoinReleaseStatus.Failed,
        statusError: String(error),
      });
      if (lockDraft) {
        await transaction.bitcoinLocksTable.clearActiveRelease(lockDraft, BitcoinLockStatus.LockFunded);
      }
      for (const utxo of utxoDrafts) await transaction.bitcoinUtxosTable.setActiveRelease(utxo, undefined);
      return { releaseDraft, lockDraft, utxoDrafts };
    });
    if (!failed) return;

    Object.assign(release, failed.releaseDraft);
    Object.assign(this.data.releasesById[release.id] ?? release, failed.releaseDraft);
    for (const utxo of failed.utxoDrafts) {
      const currentUtxo = this.utxoTracking.getUtxoRecordById(utxo.id);
      if (currentUtxo) Object.assign(currentUtxo, utxo);
    }
    if (failed.lockDraft) {
      const currentLock = this.bitcoinLocks.getLockById(failed.lockDraft.lockId!);
      if (currentLock) Object.assign(currentLock, failed.lockDraft);
    }
  }

  private async submitLockToBitcoin(lock: IBitcoinLockRecord, release: IBitcoinReleaseRecord): Promise<void> {
    if (this.bitcoinLocks.isTerminalLock(lock) || release.status !== BitcoinReleaseStatus.ReadyForBitcoinBroadcast) {
      return;
    }

    const { bytes, txid } = await this.buildLockBitcoinTransaction(lock, release);
    if (release.bitcoinTxid && release.bitcoinTxid !== txid) {
      throw new Error(`Bitcoin release ${release.id} rebuilt a different transaction`);
    }
    if (!release.bitcoinTxid) await this.recordPreparedBitcoinTransaction(release, txid);

    const oracleBitcoinBlockHeight = this.bitcoinLocks.data.oracleBitcoinBlockHeight;
    const existingTxStatus = await this.mempool.getTxStatus(txid, oracleBitcoinBlockHeight);
    if (existingTxStatus?.isConfirmed) {
      await this.recordBitcoinBroadcast(release, {
        bitcoinTxid: txid,
        bitcoinFirstSeenAt: release.bitcoinFirstSeenAt ?? new Date(),
        bitcoinFirstSeenHeight: existingTxStatus.transactionBlockHeight,
        bitcoinFirstSeenOracleHeight: release.bitcoinFirstSeenOracleHeight ?? oracleBitcoinBlockHeight,
      });
      await this.recordBitcoinConfirmation(release, {
        bitcoinConfirmedHeight: existingTxStatus.transactionBlockHeight,
      });
      return;
    }

    let releasedTxid: string;
    try {
      releasedTxid = await this.mempool.broadcastTx(u8aToHex(bytes, undefined, false));
    } catch (error) {
      const message = String(error ?? '').toLowerCase();
      const wasAlreadyBroadcast =
        message.includes('txn-already-in-mempool') ||
        message.includes('txn-already-known') ||
        message.includes('already in mempool') ||
        message.includes('already known') ||
        message.includes('already have transaction');
      if (!wasAlreadyBroadcast) throw error;
      releasedTxid = txid;
    }
    if (releasedTxid !== txid) throw new Error(`Bitcoin release ${release.id} broadcast returned a different txid`);
    const tip = await this.mempool.getTipHeight();
    await this.recordBitcoinBroadcast(release, {
      bitcoinTxid: releasedTxid,
      bitcoinFirstSeenAt: new Date(),
      bitcoinFirstSeenHeight: tip,
      bitcoinFirstSeenOracleHeight: oracleBitcoinBlockHeight,
    });
  }

  private getOrphanTransactionInfo(release: Pick<IBitcoinReleaseRecord, 'id'>): TransactionInfo | undefined {
    return this.transactionTracker.findLatestTxInfo(txInfo => {
      if (txInfo.tx.extrinsicType !== ExtrinsicType.BitcoinOrphanedUtxoRelease) return false;
      const metadata = txInfo.tx.metadataJson as { releaseId?: string } | undefined;
      return metadata?.releaseId === release.id;
    });
  }

  private async syncOrphanRequestFromChain(
    lock: IBitcoinLockRecord,
    utxo: IBitcoinUtxoRecord,
    release: IBitcoinReleaseRecord,
  ): Promise<boolean> {
    if (!lock.ownerAccount) return false;
    const finalizedClient = await this.blockWatch.getFinalizedApi();
    const orphan = await finalizedClient.query.bitcoinLocks.orphanedUtxosByAccount(lock.ownerAccount, {
      txid: utxo.txid,
      outputIndex: utxo.vout,
    });
    if (!orphan || orphan.lockId !== lock.lockId || !orphan.cosignRequest) {
      if (release.status !== BitcoinReleaseStatus.WaitingForVaultCosign) return false;
      const localAttempt = await this.transactionTracker.findLatestTxAttempt<IBitcoinOrphanReleaseMetadata>({
        extrinsicType: ExtrinsicType.BitcoinOrphanedUtxoRelease,
        waitForConfirmations: 2,
        matches: info => info.tx.metadataJson.releaseId === release.id,
      });
      if (localAttempt && !getTransactionFailureMessage(localAttempt.txInfo)) return false;

      // Older versions could persist Waiting from a request that never finalized.
      // Restore the existing retry action without weakening the normal progress guard.
      const db = await this.dbPromise;
      const retryable = await db.transaction(async transaction => {
        const current = await transaction.bitcoinReleasesTable.getById(release.id);
        if (current?.status !== BitcoinReleaseStatus.WaitingForVaultCosign) return;
        if (current.vaultSignatures.length || current.bitcoinTxid) return;
        await transaction.bitcoinReleasesTable.update(current, {
          status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
          statusError: 'This return request has not finalized on Argon. Retry to submit the saved request again.',
        });
        return current;
      });
      if (retryable) {
        Object.assign(release, retryable);
        this.data.releasesById[release.id] = release;
        await this.syncOrphanCosignCounterSubscriptions(await getMainchainClient(true));
      }
      return false;
    }

    const request = orphan.cosignRequest;
    if (
      u8aToHex(request.toScriptPubkey) !== release.toScriptPubkey ||
      request.bitcoinNetworkFee !== release.bitcoinNetworkFee
    ) {
      throw new Error(`Bitcoin release ${release.id} does not match the runtime orphan return request`);
    }

    if (release.status !== BitcoinReleaseStatus.SubmittingRequestOnArgon) return true;

    const client = await getMainchainClient(true);
    const blockHash = await client.rpc.chain.getBlockHash(request.createdAtArgonBlockNumber);
    const api = await client.at(blockHash);
    const currentTick = await api.query.ticks.currentTick();
    if (currentTick === null) return false;
    await this.recordArgonRequest(release, { requestedReleaseAtTick: Number(currentTick) });
    await this.syncOrphanCosignCounterSubscriptions(client);
    return true;
  }

  private async reconcileMissingOrphanReturn(
    lock: IBitcoinLockRecord,
    utxo: IBitcoinUtxoRecord,
    release: IBitcoinReleaseRecord,
  ): Promise<void> {
    // A cosign removes the orphan too. Find its finalized event before retiring an active return.
    const requestBlock = this.getOrphanTransactionInfo(release)?.tx.blockHeight ?? lock.createdAtArgonBlock;
    if (!lock.ownerAccount || requestBlock == null) {
      throw new Error('Run the Missing Data Scanner under Troubleshooting to restore the history for this return.');
    }
    const finalizedBlock = this.blockWatch.finalizedBlockHeader;
    const toBlock = finalizedBlock.blockNumber;
    if (toBlock < requestBlock) return;
    const api = await this.blockWatch.getApi(finalizedBlock);
    const orphan = await api.query.bitcoinLocks.orphanedUtxosByAccount(lock.ownerAccount, {
      txid: utxo.txid,
      outputIndex: utxo.vout,
    });
    if (orphan) return;
    const activity = await findAddressActivity(lock.ownerAccount, {
      afterBlock: requestBlock - 1,
      toBlock,
      activityMask: AccountActivityKind.BitcoinLock,
    });
    if (activity.definitionVersion < 3) {
      throw new Error(
        "The Argon history service needs an update before this return can continue. Report this issue through the app's Discord or GitHub links.",
      );
    }
    if (
      activity.asOfBlock < toBlock ||
      activity.coverage.fromBlock > requestBlock ||
      activity.coverage.toBlock < toBlock ||
      activity.coverage.gaps.length
    ) {
      throw new Error('The activity index is not ready to restore this Bitcoin return. Please retry shortly.');
    }
    for (const block of activity.blocks) {
      const { events } = await this.blockWatch.getEventsWithSpec(block);
      for (const { event } of events) {
        const runtimeEvent = toRuntimeEvent(event);
        if (runtimeEvent?.section !== 'bitcoinLocks' || runtimeEvent.method !== 'OrphanedUtxoCosigned') continue;
        const { accountId, utxoRef, signature } = runtimeEvent.data;
        if (
          (runtimeEvent.data.lockId ?? runtimeEvent.data.utxoId) !== lock.lockId ||
          (accountId && accountId !== lock.ownerAccount) ||
          utxoRef.txid !== utxo.txid ||
          utxoRef.outputIndex !== utxo.vout
        )
          continue;
        await this.recordVaultCosign(release, { vaultSignatures: [signature], cosignBlockNumber: block.blockNumber });
        return;
      }
    }

    const db = await this.dbPromise;
    const retired = await db.transaction(async transaction => {
      const currentRelease = await transaction.bitcoinReleasesTable.getById(release.id);
      const currentUtxo = await transaction.bitcoinUtxosTable.getByLockOutpoint(utxo.lockId, utxo.txid, utxo.vout);
      if (
        !currentRelease ||
        (currentRelease.status !== BitcoinReleaseStatus.SubmittingRequestOnArgon &&
          currentRelease.status !== BitcoinReleaseStatus.WaitingForVaultCosign) ||
        currentUtxo?.activeReleaseId !== release.id ||
        currentUtxo.isOnArgonChain !== false
      )
        return;
      await transaction.bitcoinReleasesTable.update(currentRelease, {
        status: BitcoinReleaseStatus.Cancelled,
        statusError: 'This Bitcoin deposit is no longer available for return on Argon.',
      });
      await transaction.bitcoinUtxosTable.setActiveRelease(currentUtxo, undefined);
      return { currentRelease, currentUtxo };
    });
    if (retired) {
      Object.assign(release, retired.currentRelease);
      this.utxoTracking.publishUtxo(retired.currentUtxo);
    }
  }

  private async pollCooperativeReleases(): Promise<void> {
    const lockIds = new Set(
      this.getActiveDepositReleases()
        .filter(release => release.kind === BitcoinReleaseKind.Cooperative)
        .map(release => release.lockId),
    );
    await Promise.all(
      [...lockIds].map(async lockId => {
        const lock = this.bitcoinLocks.getLockById(lockId);
        if (!lock) return;
        try {
          await this.bitcoinLocks.runInQueueForLock(
            lock,
            async () => {
              const currentLock = this.bitcoinLocks.getLockById(lockId);
              if (currentLock) await this.reconcileDepositReleases(currentLock, BitcoinReleaseKind.Cooperative);
            },
            { skipActionAvailability: true },
          );
        } catch (error) {
          console.warn('[BitcoinReleases] Unable to refresh a cooperative return; will retry', error);
        }
      }),
    );
    await this.syncDepositBitcoinProcessing(
      this.bitcoinLocks.data.oracleBitcoinBlockHeight,
      BitcoinReleaseKind.Cooperative,
    );
  }

  private async syncCooperativeVaultCosign(release: IBitcoinReleaseRecord): Promise<void> {
    let request = release.cooperativeRequest;
    if (!request) {
      await this.failRelease(
        release,
        "The saved approval for this return is missing. Report this issue through the app's Discord or GitHub links before starting another return.",
      );
      return;
    }

    try {
      const lock = this.bitcoinLocks.getLockById(request.lockId);
      if (!request.removalBlockNumber && lock?.removalBlockNumber) {
        request = { ...request, removalBlockNumber: lock.removalBlockNumber };
        await this.update(release, { cooperativeRequest: request });
      }

      const myVault = this.bitcoinLocks.myVault;
      if (myVault?.vaultId === request.vaultId) {
        const signature = await myVault.createVaultSignatureForCooperativeRelease(request);
        await this.recordVaultCosign(release, { vaultSignatures: [hexToU8a(signature)] });
        return;
      }

      if (!this.upstreamOperator) throw new Error('Connect to this vault operator to resume the return.');
      // Resending the same immutable request also recovers a response lost before the local write.
      const response = await this.upstreamOperator.submitBitcoinCooperativeRelease(request);
      const hasApprovedTerms =
        response.request.requestSignature === request.requestSignature &&
        verifyBitcoinCooperativeReleaseRequest(response.request);
      if (!hasApprovedTerms) throw new Error('The operator returned different cooperative release terms.');

      if (response.vaultSignatureHex) {
        await this.recordVaultCosign(release, { vaultSignatures: [hexToU8a(response.vaultSignatureHex)] });
        return;
      }
      if (response.operatorError) {
        await this.failRelease(release, response.operatorError);
        return;
      }
      if (release.statusError) await this.update(release, { statusError: undefined });
    } catch (error) {
      if (isWalletSigningUnavailableError(error)) throw error;
      if (error instanceof CooperativeReleaseRejected) {
        await this.failRelease(release, error.message);
        return;
      }
      await this.recordRetryableError(release, error);
    }
  }

  private async submitDepositToBitcoin(lock: IBitcoinLockRecord, release: IBitcoinReleaseRecord): Promise<void> {
    if (release.status !== BitcoinReleaseStatus.ReadyForBitcoinBroadcast) return;

    try {
      const utxo = this.getInputUtxos(release)[0];
      if (!utxo || release.vaultSignatures.length !== 1) {
        throw new Error(`Bitcoin release ${release.id} does not have one input and one vault signature`);
      }

      const signer = await this.walletKeys.getBitcoinSigner(lock.hdPath, this.bitcoinLocks.bitcoinNetwork);
      const scriptLock = this.bitcoinLocks.getCosignScriptLock({ lock, fundedSatoshis: utxo.satoshis });
      const tx = signer.cosignAndGenerateTx(scriptLock, {
        releaseRequest: {
          toScriptPubkey: release.toScriptPubkey,
          bitcoinNetworkFee: release.bitcoinNetworkFee,
          destinationSatoshis: release.destinationSatoshis,
          changeSatoshis: 0n,
        },
        vaultCosignatures: release.vaultSignatures,
        utxos: [{ utxoRef: { txid: utxo.txid, vout: utxo.vout }, satoshis: utxo.satoshis }],
      });
      if (!tx?.isFinal) throw new Error('Failed to generate deposit release transaction.');

      // Keep retries bound to the owner's approved transaction and any previously prepared transaction.
      const txid = `0x${tx.hash}`;
      if (release.kind === BitcoinReleaseKind.Cooperative && txid !== release.cooperativeRequest?.expectedTransactionId)
        throw new Error('The rebuilt Bitcoin transaction does not match the signed cooperative return.');
      if (release.bitcoinTxid && release.bitcoinTxid !== txid) {
        throw new Error(`Bitcoin release ${release.id} rebuilt a different transaction`);
      }
      const oracleBitcoinBlockHeight = this.bitcoinLocks.data.oracleBitcoinBlockHeight;
      const existingTxStatus = await this.mempool.getTxStatus(txid, oracleBitcoinBlockHeight);
      if (existingTxStatus) {
        await this.recordBitcoinBroadcast(release, {
          bitcoinTxid: txid,
          bitcoinFirstSeenAt: release.bitcoinFirstSeenAt ?? new Date(),
          bitcoinFirstSeenHeight: existingTxStatus.transactionBlockHeight,
          bitcoinFirstSeenOracleHeight: release.bitcoinFirstSeenOracleHeight ?? oracleBitcoinBlockHeight,
        });
        if (existingTxStatus.isConfirmed) {
          await this.completeDepositRelease(utxo, release, existingTxStatus.transactionBlockHeight);
        }
        return;
      }

      if (release.kind === BitcoinReleaseKind.Cooperative) {
        if (!release.cooperativeRequest)
          throw new Error(
            "The saved approval for this return is missing. Report this issue through the app's Discord or GitHub links before starting another return.",
          );

        const finalizedClient = await this.blockWatch.getFinalizedApi();
        try {
          await this.bitcoinLocks.cooperativeReleases.verifyRequest(release.cooperativeRequest, finalizedClient);
        } catch (error) {
          if (error instanceof CooperativeReleaseRejected) {
            if (!release.bitcoinTxid) {
              await this.failRelease(release, error.message);
            } else {
              await this.update(release, {
                status: BitcoinReleaseStatus.ConfirmingOnBitcoin,
                statusError:
                  `${error.message} The Bitcoin return may already have been sent. ` +
                  "Its Bitcoin remains reserved while the app checks the transaction. Do not send it again. If this remains unresolved, report the issue through the app's Discord or GitHub links.",
              });
            }
            return;
          }
          throw error;
        }
      }

      if (!release.bitcoinTxid) await this.recordPreparedBitcoinTransaction(release, txid);

      let bitcoinTxid: string;
      try {
        bitcoinTxid = await this.mempool.broadcastTx(u8aToHex(tx.toBytes(true, true), undefined, false));
      } catch (error) {
        const message = String(error ?? '').toLowerCase();
        const wasAlreadyBroadcast =
          message.includes('txn-already-in-mempool') ||
          message.includes('txn-already-known') ||
          message.includes('already in mempool') ||
          message.includes('already known') ||
          message.includes('already have transaction');
        if (!wasAlreadyBroadcast) throw error;
        bitcoinTxid = txid;
      }
      if (bitcoinTxid !== txid) throw new Error(`Bitcoin release ${release.id} broadcast returned a different txid`);

      const tip = await this.mempool.getTipHeight();
      await this.recordBitcoinBroadcast(release, {
        bitcoinTxid,
        bitcoinFirstSeenAt: new Date(),
        bitcoinFirstSeenHeight: tip,
        bitcoinFirstSeenOracleHeight: oracleBitcoinBlockHeight,
      });
    } catch (error) {
      if (isWalletSigningUnavailableError(error)) throw error;
      await this.recordRetryableError(release, error);
      throw error;
    }
  }

  private async syncLockArgonRequest(lock: IBitcoinLockRecord, apiClient: ArgonCurrentQueryClient): Promise<void> {
    const release = this.getActiveForLock(lock);
    if (!release || release.status !== BitcoinReleaseStatus.SubmittingRequestOnArgon) return;

    const request = await BitcoinLock.getReleaseRequest(apiClient, lock.lockId!);
    if (!request) return;

    const [currentLock, currentTick] = await Promise.all([
      BitcoinLock.get(apiClient, lock.lockId!),
      apiClient.query.ticks.currentTick(),
    ]);
    if (!currentLock) throw new Error(`Bitcoin lock ${lock.lockId} is unavailable while its release is active`);
    const currentInputIds = currentLock.fundingUtxos.map(fundingUtxo => {
      const record = this.utxoTracking.getUtxoRecord(lock.lockId!, fundingUtxo.utxoRef.txid, fundingUtxo.utxoRef.vout);
      if (!record) throw new Error(`Bitcoin release ${release.id} is missing a current runtime input`);
      return record.id;
    });
    if (
      !isSameLockReleaseRequest(release, {
        ...request,
        inputUtxoIds: currentInputIds,
      })
    ) {
      throw new Error(`Bitcoin release ${release.id} does not match its runtime request`);
    }

    if (currentTick === null) return;
    await this.recordArgonRequest(release, {
      requestedReleaseAtTick: Number(currentTick),
      cosignerGuaranteeMicrogons: request.securitizationAtRisk,
      cosignDueFrame: request.cosignDueFrame,
      expectedTransactionId: request.expectedTransactionId,
      argonTxFeeMicrogons: release.argonTxFeeMicrogons,
    });
  }

  public async syncLockVaultCosign(lock: IBitcoinLockRecord): Promise<void> {
    const release = this.getActiveForLock(lock);
    if (!release || release.status !== BitcoinReleaseStatus.WaitingForVaultCosign) return;

    if (release.releaseNumber === undefined) return;
    const cosign = await BitcoinLock.findVaultCosignatures(this.blockWatch, lock.lockId!, release.releaseNumber);
    if (!cosign) {
      const finalizedFrame = this.blockWatch.finalizedBlockHeader.frameId;
      const deadlineHasPassed =
        release.cosignDueFrame !== undefined &&
        finalizedFrame !== undefined &&
        finalizedFrame >= release.cosignDueFrame;
      if (release.changeSatoshis > 0n && deadlineHasPassed) {
        const finalizedClient = await this.blockWatch.getFinalizedApi();
        const request = await BitcoinLock.getReleaseRequest(finalizedClient, lock.lockId!);
        if (!request) {
          const [currentLock, pendingPartial, cosignHeight] = await Promise.all([
            BitcoinLock.get(finalizedClient, lock.lockId!),
            finalizedClient.query.bitcoinLocks.pendingPartialReleaseByLockId(lock.lockId!),
            finalizedClient.query.bitcoinLocks.lockReleaseCosignHeightById(lock.lockId!),
          ]);
          if (!currentLock || pendingPartial || (cosignHeight && cosignHeight.releaseNumber >= release.releaseNumber)) {
            return;
          }

          const frozenInputs = this.getInputUtxos(release);
          if (currentLock.fundingUtxos.length !== frozenInputs.length) return;
          for (const input of frozenInputs) {
            const isStillFunding = currentLock.fundingUtxos.some(({ utxoRef }) => {
              return utxoRef.txid === input.txid && utxoRef.vout === input.vout;
            });
            if (!isStillFunding) return;
          }

          await this.failRelease(
            release,
            'The vault did not sign before the release request closed. Retry the Bitcoin send.',
          );
          return;
        }

        if (request.releaseNumber !== release.releaseNumber) return;
      }

      if (!this.walletKeys.canSign || lock.ownerAccount !== this.walletKeys.liquidLockingAddress) return;

      const myVault = this.bitcoinLocks.myVault;
      if (!myVault || myVault.vaultId !== lock.vaultId) return;

      await myVault.cosignOwnLockRelease(lock);
      return;
    }

    await this.recordVaultCosign(release, {
      vaultSignatures: cosign.signatures,
      cosignBlockNumber: cosign.blockHeight,
    });
  }

  private async syncLockBitcoinConfirmation(release: IBitcoinReleaseRecord): Promise<void> {
    if (release.status !== BitcoinReleaseStatus.ConfirmingOnBitcoin || !release.bitcoinTxid) return;
    if (release.bitcoinConfirmedHeight !== undefined) {
      await this.recordBitcoinConfirmation(release, { bitcoinConfirmedHeight: release.bitcoinConfirmedHeight });
      return;
    }

    const status = await this.mempool.getTxStatus(release.bitcoinTxid, this.bitcoinLocks.data.oracleBitcoinBlockHeight);
    if (!status?.isConfirmed) return;
    await this.recordBitcoinConfirmation(release, {
      bitcoinConfirmedHeight: status.transactionBlockHeight,
    });
  }

  private async reconcileRecognizedLockRelease(
    lock: IBitcoinLockRecord,
    release: IBitcoinReleaseRecord,
  ): Promise<void> {
    if (release.kind !== BitcoinReleaseKind.Lock || release.cosignBlockNumber === undefined) return;

    if (release.changeSatoshis === 0n) {
      const block = await this.blockWatch.getHeaderByBlockNumber(release.cosignBlockNumber);
      if (lock.removalBlockNumber === block.blockNumber && lock.removalBlockHash === block.blockHash) {
        await this.completeLockRelease(
          lock,
          release,
          {
            argonCompletionBlockNumber: lock.removalBlockNumber,
            argonCompletionBlockHash: lock.removalBlockHash,
            argonCompletionBlockTime: lock.removalBlockTime,
            argonCompletionExtrinsicIndex: lock.removalExtrinsicIndex,
          },
          { ...lock, removalReason: 'released' },
          block,
        );
        return;
      }
      const { api, events } = await this.blockWatch.getEventsWithSpec(block);
      const eventRecord = events.find(({ event }) => {
        const runtimeEvent = toRuntimeEvent(event);
        return (
          runtimeEvent?.section === 'bitcoinLocks' &&
          runtimeEvent.method === 'BitcoinUtxoCosigned' &&
          runtimeEvent.data.lockId === release.lockId &&
          runtimeEvent.data.releaseNumber === release.releaseNumber
        );
      });
      if (!eventRecord) throw new Error(`Bitcoin release ${release.id} is missing its finalized cosign event`);

      await this.completeLockReleaseFromArgon(lock, release, block, api, eventRecord, events);
      return;
    }

    const finalizedBlock = this.blockWatch.finalizedBlockHeader;
    const finalizedApi = await this.blockWatch.getApi(finalizedBlock);
    const pendingRelease = await finalizedApi.query.bitcoinLocks.pendingPartialReleaseByLockId(lock.lockId!);
    if (pendingRelease?.releaseNumber === release.releaseNumber) return;

    for (let blockNumber = release.cosignBlockNumber + 1; blockNumber <= finalizedBlock.blockNumber; blockNumber += 1) {
      const block = await this.blockWatch.getHeaderByBlockNumber(blockNumber);
      const { api, events } = await this.blockWatch.getEventsWithSpec(block);
      const eventRecord = events.find(({ event }) => {
        const runtimeEvent = toRuntimeEvent(event);
        return (
          runtimeEvent?.section === 'bitcoinLocks' &&
          runtimeEvent.method === 'BitcoinSpentAfterRelease' &&
          runtimeEvent.data.lockId === release.lockId &&
          runtimeEvent.data.releaseNumber === release.releaseNumber
        );
      });
      if (!eventRecord) continue;

      await this.completeLockReleaseFromArgon(lock, release, block, api, eventRecord, events);
      return;
    }

    throw new Error(`Bitcoin release ${release.id} is missing its finalized settlement event`);
  }

  private getLockBitcoinTransactionId(
    lock: IBitcoinLockRecord,
    release: IBitcoinReleaseRecord,
    fundingUtxos: IBitcoinUtxoRecord[],
  ): string {
    // SegWit transaction identity can be checked without either party's private key.
    const cosign = this.bitcoinLocks.createCosignScript({ lock, fundedSatoshis: lock.fundedSatoshis });
    const psbt = cosign.getCosignPsbt({
      releaseRequest: release,
      utxos: fundingUtxos.map(input => ({
        utxoRef: { txid: input.txid, vout: input.vout },
        satoshis: input.satoshis,
      })),
    });
    return u8aToHex(sha256AsU8a(sha256AsU8a(psbt.unsignedTx)));
  }

  private reportMissingReleaseForLock(lock: IBitcoinLockRecord): void {
    if (lock.status !== BitcoinLockStatus.Releasing || this.reportedMissingReleaseForLocks.has(lock.uuid)) return;
    this.reportedMissingReleaseForLocks.add(lock.uuid);
    console.error(
      `[BitcoinReleases] Lock ${lock.uuid} is marked Releasing but has no active Release. This lock cannot progress until its Release is recovered.`,
      { lockId: lock.lockId },
    );
  }

  private async advance(
    release: IBitcoinReleaseRecord,
    status: BitcoinReleaseStatus,
    facts: Partial<Omit<IBitcoinReleaseRecord, 'id' | 'kind' | 'lockId' | 'status' | 'createdAt' | 'updatedAt'>>,
  ): Promise<void> {
    const currentProgress = releaseProgress[release.status];
    const nextProgress = releaseProgress[status];
    if (currentProgress === undefined || nextProgress === undefined) return;

    await this.update(release, {
      ...facts,
      ...(nextProgress >= currentProgress ? { status, statusError: undefined } : {}),
    });
  }

  private async update(
    release: IBitcoinReleaseRecord,
    patch: Partial<Omit<IBitcoinReleaseRecord, 'id' | 'kind' | 'lockId' | 'createdAt'>>,
  ): Promise<void> {
    const db = await this.dbPromise;
    const persisted = await db.transaction(async transaction => {
      const draft = await transaction.bitcoinReleasesTable.getById(release.id);
      if (!draft) return;

      const guardedPatch = { ...patch };
      if (guardedPatch.status !== undefined) {
        const currentProgress = releaseProgress[draft.status];
        const nextProgress = releaseProgress[guardedPatch.status];
        if (currentProgress === undefined || nextProgress === undefined || nextProgress < currentProgress) {
          delete guardedPatch.status;
          delete guardedPatch.statusError;
        }
      } else if (draft.status === BitcoinReleaseStatus.Complete) {
        delete guardedPatch.statusError;
      }

      if (!Object.keys(guardedPatch).length) return draft;
      await transaction.bitcoinReleasesTable.update(draft, guardedPatch);
      return draft;
    });
    if (!persisted) return;

    Object.assign(release, persisted);
    this.data.releasesById[release.id] = release;
  }
}

type LockReleaseRequest = IReleaseRequest & Pick<IBitcoinReleaseRecord, 'lockId' | 'releaseNumber' | 'inputUtxoIds'>;

function isSameLockReleaseRequest(left: LockReleaseRequest, right: LockReleaseRequest): boolean {
  return (
    left.lockId === right.lockId &&
    left.releaseNumber === right.releaseNumber &&
    left.toScriptPubkey === right.toScriptPubkey &&
    left.bitcoinNetworkFee === right.bitcoinNetworkFee &&
    left.destinationSatoshis === right.destinationSatoshis &&
    left.changeSatoshis === right.changeSatoshis &&
    left.inputUtxoIds.toSorted().join(',') === right.inputUtxoIds.toSorted().join(',')
  );
}
