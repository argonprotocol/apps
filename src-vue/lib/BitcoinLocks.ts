import { getHistoricalBitcoinLockGuarantee } from './recovery/BitcoinLockHistory.ts';
import { findAddressActivity } from './IndexerClient.ts';
import { restoreFinancialHistory } from './recovery/index.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import {
  addressBytesHex,
  BitcoinNetwork,
  CosignScript,
  getScureNetwork,
  type ICosignScriptLock,
  p2wshScriptHexToAddress,
} from '@argonprotocol/bitcoin';
import { Address, OutScript } from '@scure/btc-signer';
import { formatArgons, hexToU8a, u8aEq, u8aToHex } from '@argonprotocol/mainchain';
import { runtimeClient, toRuntimeEvent } from '@argonprotocol/runtime-client';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';
import { Db } from './Db.ts';
import { BitcoinLocksTable, BitcoinLockStatus, IBitcoinLockBlockExtrinsicError } from './db/BitcoinLocksTable.ts';
import type { IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import { BitcoinReleaseStatus, type IBitcoinReleaseRecord } from '../interfaces/IBitcoinReleaseRecord.ts';
import type {
  IBitcoinLockRolloverTransaction,
  IBitcoinUnlockReleaseState,
  IBitcoinVaultUnlockStateDetails,
} from '../interfaces/IBitcoinLocks.ts';
import type { BitcoinSigner } from './BitcoinSigner.ts';
import BitcoinUtxoTracking from './BitcoinUtxoTracking.ts';
import BitcoinReleases from './BitcoinReleases.ts';
import { BitcoinCooperativeReleases } from './BitcoinCooperativeReleases.ts';
import BitcoinMempool from './BitcoinMempool.ts';
import {
  closeFinalizedSecuritization,
  mergeRecoveredSecuritizationTerms,
  recordFinalizedSecuritization,
} from './BitcoinSecuritizationTerms.ts';
import { BlockProgress } from './BlockProgress.ts';
import { BITCOIN_BLOCK_MILLIS, ESPLORA_HOST } from './Env.ts';
import {
  AccountActivityKind,
  ACCOUNT_ACTIVITY_DEFINITION_VERSION,
  type ArgonCurrentQueryClient,
  bigIntMax,
  BitcoinLock,
  BlockWatch,
  createDeferred,
  createTypedEventEmitter,
  Currency as CurrencyBase,
  getPercent,
  type IBitcoinLock,
  type IBitcoinLockRollover,
  type IBitcoinLockConfig,
  type IBitcoinLockCouponUseRecord,
  IBlockHeaderInfo,
  IDeferred,
  JsonExt,
  MiningFrames,
  NetworkConfig,
  type RuntimeSystemEventRecord,
  SingleFileQueue,
  Vault,
} from '@argonprotocol/apps-core';
import { TransactionTracker } from './TransactionTracker.ts';
import { deriveBitcoinLockHdKey, WalletKeys } from './WalletKeys.ts';
import { TransactionInfo } from './TransactionInfo.ts';
import { ExtrinsicType } from './db/TransactionsTable.ts';
import { MyVault } from './MyVault.ts';
import { BitcoinUtxoSpendStatus, BitcoinUtxoStatus, type IBitcoinUtxoRecord } from './db/BitcoinUtxosTable.ts';
import type { IBitcoinFissionRecord } from '../interfaces/IBitcoinFissionRecord.ts';
import type { IBitcoinLockProcessingDetails, IBitcoinLockSummary } from '../interfaces/IBitcoinLockSummary.ts';
import { BitcoinLockRecovery, type IBitcoinHistoryReplayUnit } from './recovery/BitcoinLocks.ts';
import type { BitcoinFissions } from './BitcoinFissions.ts';
import { calculateBitcoinReturn, valueSatoshisAtRate } from './financials/BitcoinLocks.ts';
import { assignIfUnset } from './Utils.ts';
import type { UpstreamOperatorClient } from './UpstreamOperatorClient.ts';

export type { IBitcoinUnlockReleaseState, IBitcoinVaultUnlockStateDetails };

dayjs.extend(utc);

export interface IOperatorBitcoinLockCouponRoute {
  vaultId: number;
  offerCode: string;
  accountId?: string;
  remainingFeeCreditMicrogons?: bigint;
  pendingInitialization?: Pick<IBitcoinLockCouponUseRecord, 'requestId' | 'feeCreditMicrogons' | 'feeCoupon'>;
}

export class BitcoinLockWalletFundingError extends Error {
  constructor(public readonly requiredWalletBalanceMicrogons: bigint) {
    super(
      `Your wallet needs a balance of ${formatArgons(((requiredWalletBalanceMicrogons + 9_999n) / 10_000n) * 10_000n)} to initialize this lock.`,
    );
  }
}

export interface IBitcoinRequestLockMetadata {
  bitcoin: {
    uuid: string;
    vaultId: number;
    satoshis: bigint;
    hdPath: string;
    lockedTargetPrice: bigint;
    liquidityPromised: bigint;
    securityFee: bigint;
    feeCouponNonce?: bigint;
    feeCouponRequestId?: string;
  };
}

export default class BitcoinLocks {
  public readonly events = createTypedEventEmitter<{
    'fissions:changed': (change: {
      block: IBlockHeaderInfo;
      client: ArgonCurrentQueryClient;
      currentClient: ArgonCurrentQueryClient;
      events: readonly RuntimeSystemEventRecord[];
    }) => Promise<void>;
  }>();

  public data: {
    pendingLocks: IBitcoinLockRecord[];
    pendingRollovers?: (Omit<IBitcoinLockRollover, 'lock' | 'successor'> & {
      lock: IBitcoinLock;
      successor: IBitcoinLock;
    })[];
    locksByLockId: { [lockId: number]: IBitcoinLockRecord };
    oracleBitcoinBlockHeight: number;
    bitcoinNetwork: BitcoinNetwork;
    readiness: 'idle' | 'loading' | 'ready' | 'error';
    loadError?: Error;
    financialRevision: number;
    isReconciliationPending: boolean;
    latestArgonBlock?: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>;
  };

  public get bitcoinNetwork() {
    return this.data.bitcoinNetwork;
  }

  private get locksByLockId() {
    return this.data.locksByLockId;
  }

  private get oracleBitcoinBlockHeight() {
    return this.data.oracleBitcoinBlockHeight;
  }

  public get config(): IBitcoinLockConfig {
    return this.#config;
  }

  public myVault?: MyVault;
  public fissions?: BitcoinFissions;
  public readonly utxoTracking: BitcoinUtxoTracking;
  public readonly releases: BitcoinReleases;
  public readonly cooperativeReleases: BitcoinCooperativeReleases;
  public readonly recovery: BitcoinLockRecovery;

  #config!: IBitcoinLockConfig;

  #subscription?: () => void;
  #waitForLoad?: IDeferred;
  #currency: CurrencyBase;
  #transactionTracker: TransactionTracker;
  #mempool: BitcoinMempool;
  #blockQueue = new SingleFileQueue();
  #bitcoinKeyAllocationQueue = new SingleFileQueue();
  #txQueueByUuid: { [uuid: string]: SingleFileQueue } = {};
  #pendingArgonBlocks: IBlockHeaderInfo[] = [];
  #missingDepositSearchPromise?: Promise<void>;
  #historyRecoveryWaitersByUuid: Record<string, IDeferred<void>> = {};
  #currentLockSyncPromise?: Promise<IBitcoinLock[]>;
  #failedCurrentLockIds = new Set<number>();
  #pendingRolloversBlockNumber = 0;
  #securitizationHoldExpirationEstimateByCreatedHeight = new Map<
    number,
    { oracleBitcoinBlockHeight: number; expirationTime: number }
  >();
  constructor(
    private readonly dbPromise: Promise<Db>,
    private readonly walletKeys: WalletKeys,
    private readonly blockWatch: BlockWatch,
    currency: CurrencyBase,
    transactionTracker: TransactionTracker,
    mempool: BitcoinMempool = new BitcoinMempool(ESPLORA_HOST),
    upstreamOperator?: UpstreamOperatorClient,
  ) {
    this.#currency = currency;
    this.#mempool = mempool;
    this.#transactionTracker = transactionTracker;
    this.data = {
      pendingLocks: [],
      locksByLockId: {},
      oracleBitcoinBlockHeight: 0,
      bitcoinNetwork: BitcoinNetwork.Bitcoin,
      readiness: 'idle',
      financialRevision: 0,
      isReconciliationPending: false,
    };
    this.utxoTracking = new BitcoinUtxoTracking({
      dbPromise,
      getBitcoinNetwork: () => this.bitcoinNetwork,
      getOracleBitcoinBlockHeight: () => this.oracleBitcoinBlockHeight,
      getConfig: () => this.#config,
      getMainchainClient,
      mempool: this.#mempool,
    });
    this.releases = new BitcoinReleases(
      this,
      dbPromise,
      this.utxoTracking,
      this.#mempool,
      walletKeys,
      currency,
      blockWatch,
      transactionTracker,
      upstreamOperator,
    );
    this.cooperativeReleases = new BitcoinCooperativeReleases(blockWatch, this.#mempool);
    this.recovery = new BitcoinLockRecovery({
      walletKeys,
      blockWatch,
      currency,
      getLocksByLockId: () => this.data.locksByLockId,
      getPendingLocks: () => this.data.pendingLocks,
      getUnloadedCurrentLockIds: () => this.#failedCurrentLockIds,
      utxoTracking: this.utxoTracking,
      releases: this.releases,
      waitForLockIdle: async (lock, alreadyOwnsQueue) => {
        this.#historyRecoveryWaitersByUuid[lock.uuid] ??= createDeferred<void>();
        if (alreadyOwnsQueue) return;

        const queue = this.#txQueueByUuid[lock.uuid];
        if (queue) await queue.add(async () => undefined).promise;
      },
      onHistoryRecoveryComplete: (locks, didPublish) => this.resumeAfterHistoryRecovery(locks, didPublish),
      insertPending: this.insertPending.bind(this),
      dbPromise,
      getTable: () => this.getTable(),
      findDerivedPubkeyForOwner: (vaultId, ownerPubkey) => this.findDerivedPubkeyForOwner(vaultId, ownerPubkey),
      getBitcoinNetwork: () => String(this.#config?.bitcoinNetwork ?? BitcoinNetwork[this.bitcoinNetwork]),
      trackDerivedBitcoinLockKey: (vaultId, derivedPubkey) => this.trackDerivedBitcoinLockKey(vaultId, derivedPubkey),
    });
  }

  public getActiveLocks(): IBitcoinLockRecord[] {
    return this.getAllLocks().filter(lock => !this.isTerminalLock(lock));
  }

  public getAllLocks({
    includeHistoryRecoveryPending = false,
  }: { includeHistoryRecoveryPending?: boolean } = {}): IBitcoinLockRecord[] {
    const locks = Object.values(this.data.locksByLockId);
    locks.unshift(...this.data.pendingLocks);
    return locks
      .filter(lock => includeHistoryRecoveryPending || !lock.isHistoryRecoveryPending)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  public getUtxosForLock(lock: Pick<IBitcoinLockRecord, 'lockId'>): IBitcoinUtxoRecord[] {
    return lock.lockId === undefined ? [] : this.utxoTracking.getUtxosForLock(lock.lockId);
  }

  public async findMissingDeposits(): Promise<void> {
    if (this.#missingDepositSearchPromise) return this.#missingDepositSearchPromise;

    this.#missingDepositSearchPromise = (async () => {
      await this.load();
      const client = await this.blockWatch.getFinalizedApi();
      let hadFailure = false;

      // Include closed addresses: Argon's one-pass scan will not discover deposits sent after their removal.
      for (const lock of this.getAllLocks()) {
        if (!lock.lockId || !lock.scriptDetails) continue;
        try {
          await this.runInQueueForLock(
            lock,
            async () => {
              if (this.isHistoryRecoveryPendingForLock(lock)) return;
              await this.utxoTracking.observeMempoolFunding(lock, client);
            },
            { skipActionAvailability: true },
          );
        } catch (error) {
          hadFailure = true;
          console.warn('[BitcoinLocks] Unable to check a Bitcoin address for missing deposits', error);
        }
      }

      if (hadFailure)
        throw new Error('Some Bitcoin addresses could not be checked. Find missing deposits again to retry.');
    })().finally(() => {
      this.#missingDepositSearchPromise = undefined;
    });
    return this.#missingDepositSearchPromise;
  }

  public getFundingUtxos(lock: IBitcoinLockRecord): IBitcoinUtxoRecord[] {
    return this.utxoTracking.getFundingUtxos(lock);
  }

  public async getEligibleFlexibleLocks({
    vaultId,
    operatorAddress,
    client,
  }: {
    vaultId: number;
    operatorAddress: string;
    client?: ArgonCurrentQueryClient;
  }): Promise<IBitcoinLock[]> {
    client ??= await getMainchainClient(false);

    const lockIds = await BitcoinLock.idsByOwner(client, operatorAddress);
    const locks = await BitcoinLock.getMany(client, lockIds);
    const eligible: IBitcoinLock[] = [];

    for (const lock of locks) {
      if (!lock) continue;
      if (lock.ownerAccount !== operatorAddress || lock.vaultId !== vaultId || lock.fundedSatoshis === 0n) continue;
      if (await BitcoinLock.getReleaseRequest(client, lock.lockId)) continue;

      eligible.push(lock);
    }

    return eligible;
  }

  public createLockSummary(lock: IBitcoinLockRecord): IBitcoinLockSummary {
    const lockProcessingDetails = this.getLockProcessingDetails(lock);
    const release = this.releases.getLatestForLock(lock);
    const satoshis = lock.fundedSatoshis || lock.securitizedSatoshis;
    const valueOfBtc = this.#currency.convertBtcToMicrogon(this.#currency.convertSatToBtc(satoshis));
    const securityFees = bigIntMax(lock.securityFees - lock.couponFeesPaid, 0n);
    const releaseBitcoinNetworkFeeValue = valueSatoshisAtRate(
      release?.bitcoinNetworkFee,
      lock.btcPriceAtRemovalMicrogons,
    );
    const hasHistoricalTransactionFees =
      release?.argonTxFeeMicrogons !== undefined || releaseBitcoinNetworkFeeValue !== undefined;
    const historicalTransactionFees = hasHistoricalTransactionFees
      ? (release?.argonTxFeeMicrogons ?? 0n) + (releaseBitcoinNetworkFeeValue ?? 0n)
      : undefined;

    return {
      uuid: lock.uuid,
      lockId: lock.lockId,
      status: lock.status,
      statusDetails: this.readLockStatusDetails(lock, lockProcessingDetails),
      lockProcessingDetails,
      lockProcessingError: this.getLockProcessingError(lock),
      satoshis,
      valueOfBtc,
      totalLiquidity: 0n,
      pendingLiquidity: 0n,
      receivedLiquidity: 0n,
      valueBeyondLiquidity: valueOfBtc,
      startingCapital: valueOfBtc,
      endingCapital: valueOfBtc - securityFees,
      ratchetPercent: 0,
      totalReturn: calculateBitcoinReturn(valueOfBtc, valueOfBtc - securityFees),
      securityFees,
      transactionFees: 0n,
      totalFees: securityFees,
      historicalTransactionFees,
      historicalTotalFees:
        historicalTransactionFees === undefined ? undefined : securityFees + historicalTransactionFees,
      unlockAmount: 0n,
      createdAt: lock.createdAt,
      record: lock,
    };
  }

  public refreshLockSummary(summary: IBitcoinLockSummary): void {
    const lock = summary.record;
    const lockProcessingDetails = this.getLockProcessingDetails(lock);

    summary.status = lock.status;
    summary.lockProcessingDetails = lockProcessingDetails;
    summary.lockProcessingError = this.getLockProcessingError(lock);
    Object.assign(summary.statusDetails, this.readLockStatusDetails(lock, lockProcessingDetails));
  }

  public getLockById(lockId: number): IBitcoinLockRecord | undefined {
    const lock = this.data.locksByLockId[lockId];
    return lock && !this.isHistoryRecoveryPendingForLock(lock) ? lock : undefined;
  }

  public getLockByUuid(uuid: string): IBitcoinLockRecord | undefined {
    return (
      this.data.pendingLocks.find(lock => lock.uuid === uuid) ?? this.getAllLocks().find(lock => lock.uuid === uuid)
    );
  }

  public async getRolloverSigningRequests(
    client: ArgonCurrentQueryClient,
    vaultId: number,
  ): Promise<IBitcoinLockRollover[]> {
    const requests: IBitcoinLockRollover[] = [];
    for (const rollover of await BitcoinLock.getRollovers({ client, vaultId })) {
      if (rollover.settlement) continue;
      if (rollover.request.expectedTransactionId === rollover.acceptance?.request.expectedTransactionId) {
        const status = await this.#mempool.getTxStatus(
          rollover.request.expectedTransactionId,
          this.data.oracleBitcoinBlockHeight,
        );
        if (status) continue;
      }
      requests.push(rollover);
    }
    return requests;
  }

  public async deliverRolloverTransactions({
    client,
    vaultId,
    rollovers,
    signer,
    network,
  }: {
    client: ArgonCurrentQueryClient;
    vaultId: number;
    rollovers: (IBitcoinLockRollover | IBitcoinLockRolloverTransaction)[];
    signer: BitcoinSigner;
    network: BitcoinNetwork;
  }): Promise<{ completedTransactionIds: ReadonlySet<string>; error?: unknown }> {
    const completedTransactionIds = new Set<string>();
    try {
      const identities = rollovers.map(rollover => {
        if ('unsignedBitcoinTransaction' in rollover) return rollover;
        const { lock, successor, acceptance } = rollover;
        if (!acceptance) throw new Error(`Bitcoin Lock ${lock.lockId} renewal is not finalized yet.`);
        const request = acceptance.request;
        const psbt = BitcoinLock.createRolloverPsbt({ lock, successor, request, network });
        return {
          lockId: lock.lockId,
          successorLockId: successor.lockId,
          expectedTransactionId: request.expectedTransactionId,
          unsignedBitcoinTransaction: u8aToHex(psbt.unsignedTx),
        };
      });
      const current = await BitcoinLock.getRollovers({
        client,
        vaultId,
        lockIds: identities.map(entry => entry.lockId),
      });
      for (const identity of identities) {
        const rollover = current.find(entry => entry.lock.lockId === identity.lockId);
        if (!rollover || rollover.successor.lockId !== identity.successorLockId) {
          const successor = await BitcoinLock.get(client, identity.successorLockId);
          if (
            successor &&
            successor.vaultId === vaultId &&
            BitcoinLock.isRolloverFunding(identity.unsignedBitcoinTransaction, successor.fundingUtxos)
          ) {
            completedTransactionIds.add(identity.expectedTransactionId);
            continue;
          }
          if (rollover) throw new Error(`Bitcoin Lock ${identity.lockId} renewal changed its successor.`);
          throw new Error(
            `Cannot verify Bitcoin Lock ${identity.lockId} renewal settlement. Refresh or review this lock in your wallet.`,
          );
        }
        if (rollover.settlement) {
          completedTransactionIds.add(identity.expectedTransactionId);
          continue;
        }
        const { acceptance, lock, successor } = rollover;
        if (!acceptance) throw new Error(`Bitcoin Lock ${lock.lockId} renewal is not finalized yet.`);
        // Fee revisions retain the successor. Deliver the currently accepted transaction.
        const request = acceptance.request;
        const status = await this.#mempool.getTxStatus(
          request.expectedTransactionId,
          this.data.oracleBitcoinBlockHeight,
        );
        if (!status) {
          const psbt = BitcoinLock.createRolloverPsbt({ lock, successor, request, network });
          for (let index = 0; index < psbt.inputsLength; index += 1) {
            psbt.updateInput(index, { partialSig: [[hexToU8a(lock.ownerPubkey), request.ownerSignatures[index]]] });
          }
          const transaction = signer.vaultCosignPsbt(lock, psbt, true);
          const txid = await this.#mempool.broadcastTx(u8aToHex(transaction.toBytes(true, true), undefined, false));
          if (txid !== request.expectedTransactionId)
            throw new Error('Bitcoin renewal broadcast returned a different transaction ID.');
        }
        completedTransactionIds.add(request.expectedTransactionId);
      }
      return { completedTransactionIds };
    } catch (error) {
      return { completedTransactionIds, error };
    }
  }

  public getLockExpirationTime(lock: Pick<IBitcoinLockRecord, 'uuid' | 'scriptDetails'>): number {
    const expirationBlock = lock.scriptDetails?.vaultClaimHeight;
    if (expirationBlock === undefined) throw new Error(`Bitcoin lock ${lock.uuid} has no script details.`);
    return Date.now() + (expirationBlock - this.oracleBitcoinBlockHeight) * BITCOIN_BLOCK_MILLIS;
  }

  public unlockDeadlineTime(lock: IBitcoinLockRecord): number {
    if (!this.#config) {
      throw new Error('Bitcoin lock configuration is not loaded for expiration time.');
    }
    const expirationTime = this.getLockExpirationTime(lock);
    if (lock.scriptDetails!.vaultClaimHeight <= this.oracleBitcoinBlockHeight) {
      return 0; // Already expired
    }
    const { tickDurationMillis, ticksPerFrame, lockReleaseCosignDeadlineFrames } = this.#config;
    const releaseOffset = tickDurationMillis * ticksPerFrame * lockReleaseCosignDeadlineFrames;
    return expirationTime - releaseOffset;
  }

  public getSecuritizationHoldExpirationTime(
    lock: Pick<IBitcoinLockRecord, 'scriptDetails' | 'securitizationHoldExpirationBitcoinHeight'>,
  ) {
    if (!this.#config) {
      throw new Error('Bitcoin lock configuration is not loaded for verify time.');
    }
    const createdAtHeight = lock.scriptDetails?.createdAtHeight;
    const expirationHeight = lock.securitizationHoldExpirationBitcoinHeight;
    if (createdAtHeight === undefined || expirationHeight == null) {
      throw new Error('Bitcoin lock funding terms are unavailable.');
    }
    const oracleBitcoinBlockHeight = this.oracleBitcoinBlockHeight;

    if (expirationHeight <= oracleBitcoinBlockHeight) {
      return Date.now() - 1; // Already expired
    }

    const previousEstimate = this.#securitizationHoldExpirationEstimateByCreatedHeight.get(createdAtHeight);
    if (previousEstimate?.oracleBitcoinBlockHeight === oracleBitcoinBlockHeight) {
      return previousEstimate.expirationTime;
    }

    const expirationTime = Date.now() + (expirationHeight - oracleBitcoinBlockHeight) * BITCOIN_BLOCK_MILLIS;
    this.#securitizationHoldExpirationEstimateByCreatedHeight.set(createdAtHeight, {
      oracleBitcoinBlockHeight,
      expirationTime,
    });
    return expirationTime;
  }

  public getSecuritizationHoldProgress(
    lock: Pick<IBitcoinLockRecord, 'scriptDetails' | 'securitizationHoldExpirationBitcoinHeight'>,
  ): number {
    try {
      const expTime = this.getSecuritizationHoldExpirationTime(lock);
      if (expTime <= Date.now()) return 100;

      const created = lock.scriptDetails?.createdAtHeight ?? 0;
      const current = this.data.oracleBitcoinBlockHeight;
      const windowBlocks = this.config?.securitizationHoldBlocks;
      if (!windowBlocks) return 0;

      const elapsed = Math.max(current - created, 0);
      return Math.min((elapsed / windowBlocks) * 100, 100);
    } catch {
      return 0;
    }
  }

  public getLockTermProgress(lock: Pick<IBitcoinLockRecord, 'scriptDetails'>): number {
    const created = lock.scriptDetails?.createdAtHeight ?? 0;
    const expires = lock.scriptDetails?.vaultClaimHeight ?? 0;
    const current = this.data.oracleBitcoinBlockHeight;
    if (expires <= created) return 100;

    const elapsed = Math.max(current - created, 0);
    const total = expires - created;
    return Math.min((elapsed / total) * 100, 100);
  }

  public getCosignDeadlineProgress(dueFrame: number | undefined, miningFrames: MiningFrames): number {
    const deadlineFrames = this.config?.lockReleaseCosignDeadlineFrames ?? 0;
    if (!dueFrame || deadlineFrames <= 0) return 0;

    const startFrame = dueFrame - deadlineFrames;
    const startTick = miningFrames.estimateTickStart(startFrame);
    const endTick = miningFrames.estimateTickStart(dueFrame) + NetworkConfig.rewardTicksPerFrame;
    return getPercent(miningFrames.currentTick - startTick, endTick - startTick);
  }

  public isSecuritizationHoldExpired(lock: IBitcoinLockRecord): boolean {
    try {
      return this.getSecuritizationHoldExpirationTime(lock) <= Date.now();
    } catch {
      return false;
    }
  }

  public confirmAddress(lock: IBitcoinLockRecord) {
    const cosignScript = this.createCosignScript({ lock, fundedSatoshis: lock.fundedSatoshis });
    const pubkey = cosignScript.calculateScriptPubkey();
    if (lock.scriptDetails?.p2wshScriptHashHex !== pubkey) {
      throw new Error(`Lock with ID ${lock.lockId} has an invalid address.`);
    }
  }

  public createCosignScript(args: { lock: IBitcoinLockRecord; fundedSatoshis: bigint }): CosignScript {
    return new CosignScript(this.getCosignScriptLock(args), this.bitcoinNetwork);
  }

  public getCosignScriptLock(args: { lock: IBitcoinLockRecord; fundedSatoshis: bigint }): ICosignScriptLock {
    const { lock, fundedSatoshis } = args;
    if (!lock.scriptDetails) throw new Error(`Bitcoin lock ${lock.uuid} has no script details.`);
    return {
      ...lock.scriptDetails,
      securitizedSatoshis: lock.securitizedSatoshis,
      fundedSatoshis,
    };
  }

  public async load(force = false): Promise<void> {
    if (this.#waitForLoad?.isRunning) return this.#waitForLoad.promise;
    if (!force && this.#waitForLoad?.isResolved) return this.#waitForLoad.promise;

    if (force || this.#waitForLoad?.isRejected) {
      this.#waitForLoad = createDeferred<void>();
    } else {
      this.#waitForLoad ??= createDeferred<void>();
    }
    this.data.readiness = 'loading';
    this.data.loadError = undefined;
    try {
      const archiveClient = await getMainchainClient(true);
      this.#config ??= await BitcoinLock.getConfig(archiveClient);
      const bitcoinNetwork = this.#config.bitcoinNetwork.type;
      if (bitcoinNetwork === 'Bitcoin') this.data.bitcoinNetwork = BitcoinNetwork.Bitcoin;
      else if (bitcoinNetwork === 'Testnet') this.data.bitcoinNetwork = BitcoinNetwork.Testnet;
      else if (bitcoinNetwork === 'Signet') this.data.bitcoinNetwork = BitcoinNetwork.Signet;
      else this.data.bitcoinNetwork = BitcoinNetwork.Regtest;

      const db = await this.dbPromise;
      const table = db.bitcoinLocksTable;
      const [locks, utxoRecords] = await Promise.all([table.fetchAll(), db.bitcoinUtxosTable.fetchAll()]);
      for (const lock of locks) {
        if (lock.lockId) {
          this.locksByLockId[lock.lockId] = lock;
        } else {
          const existingIndex = this.data.pendingLocks.findIndex(x => x.uuid === lock.uuid);
          if (existingIndex >= 0) {
            this.data.pendingLocks.splice(existingIndex, 1, lock);
          } else {
            this.data.pendingLocks.push(lock);
          }
        }
      }
      this.utxoTracking.load(utxoRecords);
      await this.releases.load();

      await this.blockWatch.start();
      const hasDelegatedPendingLocks = await table.hasDelegatedPendingLocks();
      const activeLocks = await this.syncCurrentLocks({ requireComplete: hasDelegatedPendingLocks }).catch(error => {
        if (hasDelegatedPendingLocks) throw error;
        console.warn('[BitcoinLocks] Unable to load current locks from chain during startup', error);
        return undefined;
      });
      // Delegated initialization cannot resume on the current runtime. A complete active scan protects real
      // active locks before the remaining relay-only attempts become terminal; do not restore relay polling.
      if (activeLocks) {
        for (const retiredLock of await table.retireDelegatedPendingLocks()) {
          const index = this.data.pendingLocks.findIndex(lock => lock.uuid === retiredLock.uuid);
          if (index >= 0) this.data.pendingLocks.splice(index, 1, { ...retiredLock, fundedSatoshis: 0n });
        }
      }

      try {
        const finalizedApi = await this.blockWatch.getFinalizedApi();
        await this.utxoTracking.syncArgonOrphans(Object.values(this.locksByLockId), finalizedApi);
      } catch (error) {
        console.warn(`[BitcoinLocks] Unable to restore orphaned Bitcoin`, error);
      }
      for (const lock of Object.values(this.locksByLockId)) {
        if (!this.isTerminalLock(lock)) {
          await this.checkForMissingBitcoinLockState(lock).catch(error => {
            console.warn(`[BitcoinLocks] Unable to reconcile lock ${lock.uuid} during startup`, error);
          });
        }
      }

      await this.migrateLegacyBitcoinLockHdKeys();
      await this.releases.syncOrphanCosignCounterSubscriptions(archiveClient).catch(error => {
        console.warn('[BitcoinLocks] Unable to watch orphan return counters', error);
      });
      this.data.isReconciliationPending = true;
      const initialFinalizedBlock = this.blockWatch.finalizedBlockHeader;
      void this.#blockQueue
        .add(async () => {
          await this.checkIncomingArgonBlocks([initialFinalizedBlock]);
        })
        .promise.catch(error => {
          console.warn(
            '[BitcoinLocks] Initial Argon block sync did not finish during load; continuing in the background',
            {
              blockNumber: initialFinalizedBlock.blockNumber,
              blockHash: initialFinalizedBlock.blockHash,
              error,
            },
          );
        });
      this.#subscription?.();
      this.#subscription = this.blockWatch.events.on('finalized', async headers => {
        void this.#blockQueue.add(async () => {
          await this.checkIncomingArgonBlocks(headers);
        });
      });
      this.data.readiness = 'ready';
      this.data.financialRevision += 1;
      this.#waitForLoad.resolve();
    } catch (error) {
      console.error('Error loading BitcoinLocks:', error);
      this.data.readiness = 'error';
      this.data.loadError = error instanceof Error ? error : new Error(String(error));
      this.#waitForLoad.reject(error);
    }
    return this.#waitForLoad.promise;
  }

  public syncCurrentLocks(options?: { requireComplete?: boolean }): Promise<IBitcoinLock[]> {
    this.#currentLockSyncPromise ??= (async () => {
      const lockBaselines = await (await this.dbPromise).bitcoinLocksTable.fetchAll();
      const block = this.blockWatch.finalizedBlockHeader;
      const api = await this.blockWatch.getFinalizedApi();
      const lockIds = await BitcoinLock.idsByOwner(api, this.walletKeys.defaultArgonAddress);
      const activeLockIds = new Set(lockIds);
      const locks: IBitcoinLock[] = [];
      for (const lockId of this.#failedCurrentLockIds) {
        if (!activeLockIds.has(lockId)) this.#failedCurrentLockIds.delete(lockId);
      }

      const table = await this.getTable();
      const resumedReleases: IBitcoinLockRecord[] = [];
      for (const record of Object.values(this.locksByLockId)) {
        if (
          record.lockId === undefined ||
          record.status !== BitcoinLockStatus.Releasing ||
          activeLockIds.has(record.lockId)
        ) {
          continue;
        }
        if (!this.releases.getActiveForLock(record) || !record.isHistoryRecoveryPending) continue;

        await table.setHistoryRecoveryPending(record.uuid, false);
        delete record.isHistoryRecoveryPending;
        resumedReleases.push(record);
      }
      if (resumedReleases.length) this.resumeAfterHistoryRecovery(resumedReleases, true);

      const snapshots = await Promise.allSettled(
        lockIds.map(async lockId => {
          const lock = await BitcoinLock.get(api, lockId);
          if (!lock) throw new Error(`Current Bitcoin lock ${lockId} is unavailable from finalized chain state`);
          return lock;
        }),
      );
      const current = snapshots.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));
      const origins = new Map<number, number>();
      const blockedKeys = new Set<string>();
      const requestBlocks: number[] = [];
      for (const lock of current) {
        if (!BitcoinLock.hasRolloverState(api)) break;
        const known = this.locksByLockId[lock.lockId];
        if (known?.renewedFromLockId != null) continue;
        const sharesOlderKey =
          current.some(
            other =>
              other.lockId !== lock.lockId &&
              other.vaultId === lock.vaultId &&
              other.ownerPubkey === lock.ownerPubkey &&
              other.createdAtHeight < lock.createdAtHeight,
          ) ||
          Object.values(this.locksByLockId).some(
            other =>
              other.lockId !== lock.lockId &&
              other.vaultId === lock.vaultId &&
              other.scriptDetails?.ownerPubkey === lock.ownerPubkey &&
              other.scriptDetails.createdAtHeight < lock.createdAtHeight,
          );
        if (!sharesOlderKey && known) continue;
        try {
          const request = await this.getRolloverRequest(lock);
          if (request) {
            origins.set(lock.lockId, request.data.lockId);
            requestBlocks.push(lock.createdAtArgonBlock);
          }
        } catch (error) {
          blockedKeys.add(`${lock.vaultId}:${lock.ownerPubkey}`);
          this.#failedCurrentLockIds.add(lock.lockId);
          console.warn(`Unable to establish Bitcoin lock ${lock.lockId} renewal identity:`, error);
        }
      }
      const needsSettlement =
        current.some(lock => origins.has(lock.lockId) && lock.fundedSatoshis > 0n) ||
        current.some(
          lock =>
            origins.has(lock.lockId) &&
            (this.locksByLockId[origins.get(lock.lockId)!]?.fundedSatoshis ?? 0n) > 0n &&
            current.find(other => other.lockId === origins.get(lock.lockId))?.fundedSatoshis === 0n,
        );
      if (needsSettlement && requestBlocks.length) {
        try {
          const missingSource = [...origins.values()].some(lockId => !this.locksByLockId[lockId]);
          if (missingSource) {
            if (this.recovery.hasPendingHistoryRecovery)
              throw new Error('Run Find Missing Data to finish recovering this Bitcoin renewal.');
            if (!this.fissions) throw new Error('Bitcoin Fissions must be connected before recovering a renewal.');
            await restoreFinancialHistory({
              db: await this.dbPromise,
              blockWatch: this.blockWatch,
              accountId: this.walletKeys.defaultArgonAddress,
              bitcoinLocks: this,
              bitcoinFissions: this.fissions,
              enabledDomains: ['bitcoin'],
              recoverMissingCheckpointsFor: ['bitcoin'],
              force: true,
              minimumAsOfBlock: block.blockNumber,
            });
          } else {
            const activity = await findAddressActivity(this.walletKeys.defaultArgonAddress, {
              afterBlock: Math.min(...requestBlocks) - 1,
              toBlock: block.blockNumber,
              activityMask: AccountActivityKind.BitcoinLock,
            });
            if (activity.definitionVersion < ACCOUNT_ACTIVITY_DEFINITION_VERSION)
              throw new Error('Upgrade and rebuild the activity indexer before restoring Bitcoin renewals.');
            if (activity.coverage.gaps.length || activity.coverage.toBlock < block.blockNumber)
              throw new Error('Bitcoin renewal history is still being indexed. Retry when indexing has completed.');
            const history = await Promise.all(
              activity.blocks.map(async entry => {
                const block = await this.blockWatch.getHeader(entry.blockNumber);
                return { block, events: await this.blockWatch.getEvents(block) };
              }),
            );
            const hasSettlement = history.some(({ events }) =>
              events.some(
                ({ event }) =>
                  event.section === 'bitcoinLocks' &&
                  event.method === 'BitcoinLockRolledOver' &&
                  origins.get(event.data.successorLockId) === event.data.lockId,
              ),
            );
            if (!hasSettlement)
              throw new Error('Run Find Missing Data in your wallet to restore the confirmed Bitcoin renewal.');
            await this.recordFinalizedRollovers({
              blocks: history,
              snapshot: { block, api },
              currentLocks: current,
              lockBaselines,
            });
            for (const { block, events } of history) {
              await this.fissions?.syncFinalizedBlock(
                block,
                events,
                runtimeClient(await this.blockWatch.getApi(block)),
                api,
              );
            }
          }
        } catch (error) {
          for (const lock of current) {
            if (!origins.has(lock.lockId)) continue;
            blockedKeys.add(`${lock.vaultId}:${lock.ownerPubkey}`);
            this.#failedCurrentLockIds.add(lock.lockId);
            this.#failedCurrentLockIds.add(origins.get(lock.lockId)!);
          }
          for (const lock of Object.values(this.locksByLockId)) {
            if (blockedKeys.has(`${lock.vaultId}:${lock.scriptDetails?.ownerPubkey}`))
              this.#failedCurrentLockIds.add(lock.lockId!);
          }
          console.warn('Unable to reconcile confirmed Bitcoin renewals:', error);
        }
      }
      const snapshotById = new Map(lockIds.map((lockId, index) => [lockId, snapshots[index]]));
      for (const lockId of lockIds.toSorted((left, right) => left - right)) {
        const result = snapshotById.get(lockId)!;
        try {
          if (result.status === 'rejected') throw result.reason;
          const lock = result.value;
          if (blockedKeys.has(`${lock.vaultId}:${lock.ownerPubkey}`)) continue;
          await this.loadCurrentLock(lock, origins.get(lockId));
          this.#failedCurrentLockIds.delete(lockId);
          locks.push(lock);
        } catch (error) {
          this.#failedCurrentLockIds.add(lockId);
          console.warn(`Unable to load current Bitcoin lock ${lockId} from chain:`, error);
        }
      }

      await this.refreshPendingRollovers(api, block.blockNumber);
      return locks.sort((left, right) => right.createdAtArgonBlock - left.createdAtArgonBlock);
    })().finally(() => {
      this.#currentLockSyncPromise = undefined;
    });
    if (!options?.requireComplete) return this.#currentLockSyncPromise;

    return this.#currentLockSyncPromise.then(locks => {
      if (this.#failedCurrentLockIds.size) throw new Error('Current Bitcoin lock loading is incomplete.');
      return locks;
    });
  }

  public async prepareRolloverPublication(lockIds: number[]) {
    const lockBaselines = await (await this.dbPromise).bitcoinLocksTable.fetchAll();
    const snapshot = await this.blockWatch.getLatestFinalizedSnapshot();
    const currentLocks = await BitcoinLock.getMany(snapshot.api, lockIds);
    return { lockBaselines, snapshot, currentLocks: currentLocks.filter(lock => lock !== undefined) };
  }

  public async applyRecoveredHistory(
    units: readonly IBitcoinHistoryReplayUnit[],
    asOfBlock: number,
    bitcoinFissions?: Pick<
      BitcoinFissions,
      'publishRecoveredHistory' | 'saveRecoveredRecord' | 'prepareRecoveredHistory'
    >,
    preparedFissions?: Awaited<ReturnType<BitcoinFissions['prepareRecoveredHistory']>>,
    preparedRollovers?: Awaited<ReturnType<BitcoinLocks['prepareRolloverPublication']>>,
  ): Promise<void> {
    const db = await this.dbPromise;
    const domain = bitcoinFissions ?? this.fissions;
    const availableOrphansByLockId = new Map<number, Set<string>>();
    for (const unit of units) {
      const storedUtxos = await db.bitcoinUtxosTable.fetchByLockId(unit.lockId);
      const needsCurrentOrphans = unit.utxos.some(
        recovered =>
          recovered.status === BitcoinUtxoStatus.Orphaned &&
          !storedUtxos.some(stored => stored.txid === recovered.txid && stored.vout === recovered.vout),
      );
      let availableOrphans: Set<string> | undefined;
      if (needsCurrentOrphans) {
        const lock =
          unit.lock ?? this.locksByLockId[unit.lockId] ?? (await db.bitcoinLocksTable.getByLockId(unit.lockId));
        if (!lock?.ownerAccount) throw new Error('Use Find Missing Data to restore the owner of this Bitcoin deposit.');
        const client = await this.blockWatch.getFinalizedApi();
        const entries = await client.query.bitcoinLocks.orphanedUtxosByAccount.entries(lock.ownerAccount);
        if (!entries) throw new Error('Unable to check current Bitcoin deposits. Please retry Find Missing Data.');
        availableOrphans = new Set();
        for (const [key, orphan] of entries) {
          if (orphan?.lockId !== unit.lockId) continue;
          const { txid, outputIndex } = key.args[1];
          availableOrphans.add(`${txid}:${outputIndex}`);
        }
      }
      if (availableOrphans) availableOrphansByLockId.set(unit.lockId, availableOrphans);
    }

    const isRenewalFamily = units.some(unit => unit.lock?.renewedFromLockId != null);
    if (isRenewalFamily) {
      preparedRollovers ??= await this.prepareRolloverPublication(units.map(unit => unit.lockId));
      if (preparedRollovers.snapshot.block.blockNumber < asOfBlock)
        throw new Error('Bitcoin history is newer than the finalized snapshot.');
    }
    const currentById = new Map((preparedRollovers?.currentLocks ?? []).map(lock => [lock.lockId, lock]));
    const fissions: IBitcoinFissionRecord[] = [];
    await db.transaction(async transaction => {
      if (isRenewalFamily && preparedRollovers) {
        await this.verifyRolloverPublication(
          transaction,
          units.map(unit => unit.lockId),
          preparedRollovers.lockBaselines,
        );
      }
      const publications: {
        lock?: IBitcoinLockRecord;
        utxos: IBitcoinUtxoRecord[];
        releases: IBitcoinReleaseRecord[];
      }[] = [];
      for (const unit of units) {
        const availableOrphans = availableOrphansByLockId.get(unit.lockId);
        const utxos: IBitcoinUtxoRecord[] = [];
        const persistedUtxoIdByReplayId = new Map<number, number>();
        for (const recovered of unit.utxos) {
          const durable = await transaction.bitcoinUtxosTable.getByLockOutpoint(
            recovered.lockId,
            recovered.txid,
            recovered.vout,
          );
          if (!durable && recovered.status === BitcoinUtxoStatus.Orphaned) {
            // History restores classification; only current finalized storage establishes availability.
            if (!availableOrphans)
              throw new Error('Unable to check current Bitcoin deposits. Please retry Find Missing Data.');
            recovered.isOnArgonChain = availableOrphans.has(`${recovered.txid}:${recovered.vout}`);
          }
          const persisted = durable
            ? this.utxoTracking.mergeRecovered(durable, recovered)
            : await transaction.bitcoinUtxosTable.insert({ ...recovered, isDepositAcknowledged: true });
          if (durable) await transaction.bitcoinUtxosTable.saveRecoveredHistory(persisted);
          utxos.push(persisted);
          persistedUtxoIdByReplayId.set(recovered.id, persisted.id);
        }

        const releases: IBitcoinReleaseRecord[] = [];
        for (const recovered of unit.releases) {
          recovered.inputUtxoIds = recovered.inputUtxoIds.map(id => persistedUtxoIdByReplayId.get(id) ?? id);
          const durable = await transaction.bitcoinReleasesTable.getById(recovered.id);
          if (durable) {
            this.releases.mergeRecovered(durable, recovered);
            await transaction.bitcoinReleasesTable.update(durable, durable);
            releases.push(durable);
          } else {
            releases.push(await transaction.bitcoinReleasesTable.insert(recovered));
          }
        }

        let lock: IBitcoinLockRecord | undefined;
        if (unit.lock) {
          const recovered = unit.lock;
          recovered.fundingUtxoIds = recovered.fundingUtxoIds.map(id => persistedUtxoIdByReplayId.get(id) ?? id);
          const current = this.locksByLockId[unit.lockId];
          let stored = await transaction.bitcoinLocksTable.getByLockId(unit.lockId);
          if (!stored && recovered.renewedFromLockId == null)
            stored = await transaction.bitcoinLocksTable.findPendingByHdPath(recovered.hdPath);
          const isNewRecord = !stored && !current;
          if (!stored) {
            stored = await transaction.bitcoinLocksTable.insertPending({
              uuid: recovered.uuid,
              status: BitcoinLockStatus.LockIsProcessingOnArgon,
              securitizedSatoshis: recovered.securitizedSatoshis,
              cosignVersion: recovered.cosignVersion,
              network: recovered.network,
              hdPath: recovered.hdPath,
              vaultId: recovered.vaultId,
            });
            if (current) Object.assign(stored, current);
          }
          lock = isNewRecord ? Object.assign(stored, recovered) : this.mergeRecoveredLock(stored, recovered, asOfBlock);
          lock.lockId = unit.lockId;
          const completedActiveRelease = releases.find(release => {
            return release.id === lock?.activeReleaseId && release.status === BitcoinReleaseStatus.Complete;
          });
          if (completedActiveRelease) {
            lock.activeReleaseId = undefined;
            if (!lock.removalReason) lock.status = recovered.status;
          }
          const activeRelease = releases.find(release => {
            return (
              release.id === lock?.activeReleaseId &&
              release.status !== BitcoinReleaseStatus.Complete &&
              release.status !== BitcoinReleaseStatus.Cancelled
            );
          });
          if (activeRelease && !lock.removalReason) {
            for (const id of activeRelease.inputUtxoIds) {
              const input = utxos.find(utxo => utxo.id === id);
              if (
                !input ||
                input.spendStatus === BitcoinUtxoSpendStatus.Spent ||
                (input.activeReleaseId && input.activeReleaseId !== activeRelease.id)
              ) {
                throw new Error(`Bitcoin release ${activeRelease.id} cannot repair its input reservations`);
              }
              await transaction.bitcoinUtxosTable.setActiveRelease(input, activeRelease.id);
            }
          }
          await transaction.bitcoinLocksTable.saveRecoveredHistory(lock, lock.createdAt);
          if (isRenewalFamily) {
            const native = currentById.get(unit.lockId);
            if (native) {
              const funding = await this.utxoTracking.persistFundingUtxos(transaction, lock, native);
              utxos.push(...funding);
              for (const previous of await transaction.bitcoinUtxosTable.fetchByLockId(unit.lockId)) {
                if (previous.status !== BitcoinUtxoStatus.FundingUtxo || previous.activeReleaseId) continue;
                if (funding.some(utxo => utxo.id === previous.id)) continue;
                await transaction.bitcoinUtxosTable.setSpent(previous);
                utxos.push(previous);
              }
            } else {
              if (!recovered.removalReason)
                throw new Error(`Bitcoin lock ${unit.lockId} is no longer current. Retry Find Missing Data.`);
              lock.status = recovered.status;
              lock.fundedSatoshis = recovered.fundedSatoshis;
              await transaction.bitcoinLocksTable.saveRecoveredHistory(lock, lock.createdAt);
            }
          }
          for (const hdKey of unit.hdKeys) await transaction.walletHdKeysTable.upsert(hdKey);
        }
        publications.push({ lock, utxos, releases });
      }
      if (units.some(unit => unit.lock)) {
        const publishedTerms = await transaction.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(
          this.walletKeys.defaultArgonAddress,
        );
        const terms = mergeRecoveredSecuritizationTerms(
          publishedTerms?.terms ?? [],
          units.flatMap(unit => unit.securitizationTerms),
          asOfBlock,
          await transaction.bitcoinLocksTable.fetchAll(),
        );
        const snapshot = await transaction.bitcoinSecuritizationHistoryTable.createSnapshot(
          this.walletKeys.defaultArgonAddress,
          Math.max(asOfBlock, publishedTerms?.asOfBlock ?? 0),
          terms,
        );
        await transaction.bitcoinSecuritizationHistoryTable.publishSnapshot(snapshot);
      }
      for (const recovered of units.flatMap(unit => unit.fissions)) {
        if (!domain) throw new Error('Bitcoin Fissions must be connected before publishing recovered history.');
        fissions.push(
          await domain.saveRecoveredRecord(transaction, recovered, asOfBlock, preparedFissions?.currentState),
        );
      }
      transaction.afterCommit(() => {
        for (const publication of publications) {
          this.utxoTracking.publishRecovered(publication.utxos);
          this.releases.publishRecovered(publication.releases);
          if (!publication.lock) continue;
          const current = this.locksByLockId[publication.lock.lockId!];
          if (isRenewalFamily && current) Object.assign(current, publication.lock);
          else this.publishRecoveredLock(publication.lock, asOfBlock);
          this.#failedCurrentLockIds.delete(publication.lock.lockId!);
        }
        this.publishFinancialRevision();
      });
    });
    await domain?.publishRecoveredHistory(fissions);
  }

  public async recordFinalizedRollovers({
    blocks,
    snapshot,
    currentLocks = [],
    lockBaselines,
  }: {
    blocks: readonly { block: IBlockHeaderInfo; events: readonly RuntimeSystemEventRecord[] }[];
    snapshot: Awaited<ReturnType<BlockWatch['getLatestFinalizedSnapshot']>>;
    currentLocks?: readonly IBitcoinLock[];
    lockBaselines: readonly IBitcoinLockRecord[];
  }): Promise<void> {
    if (!this.fissions) throw new Error('Bitcoin Fissions must be connected before syncing a renewal.');
    const db = await this.dbPromise;
    const stored = await db.bitcoinLocksTable.fetchAll();
    const ownedIds = new Set(
      stored.filter(lock => lock.ownerAccount === this.walletKeys.defaultArgonAddress).map(lock => lock.lockId),
    );
    for (const lock of currentLocks) {
      if (lock.ownerAccount === this.walletKeys.defaultArgonAddress) ownedIds.add(lock.lockId);
    }
    const facts = blocks
      .toSorted((a, b) => a.block.blockNumber - b.block.blockNumber)
      .flatMap(({ block, events }) => {
        if (snapshot.block.blockNumber < block.blockNumber)
          throw new Error('Bitcoin renewal is newer than the available finalized snapshot.');
        return events.flatMap(({ event }, eventIndex) => {
          if (event.section !== 'bitcoinLocks' || event.method !== 'BitcoinLockRolledOver') return [];
          if (!ownedIds.has(event.data.lockId) && !ownedIds.has(event.data.successorLockId)) return [];
          ownedIds.add(event.data.successorLockId);
          return [{ block, events, event, eventIndex }];
        });
      });
    if (!facts.length)
      throw new Error('Run Find Missing Data in your wallet to restore the Bitcoin lock before syncing its renewal.');

    const ids = [...new Set(facts.flatMap(({ event }) => [event.data.lockId, event.data.successorLockId]))];
    try {
      const byId = new Map(currentLocks.map(lock => [lock.lockId, lock]));
      const missingIds = ids.filter(id => !byId.has(id));
      if (missingIds.length) {
        const current = await BitcoinLock.getMany(snapshot.api, missingIds);
        for (const [index, id] of missingIds.entries()) {
          const lock = current[index];
          if (lock) byId.set(id, lock);
        }
      }
      const hasMissingHistory = facts.some(({ event }) => {
        const { lockId, successorLockId, utxoRef } = event.data;
        if (!stored.some(record => record.lockId === lockId)) return true;
        if (!byId.has(lockId)) return true;
        const successor = byId.get(successorLockId);
        return !successor?.fundingUtxos.some(
          utxo => utxo.utxoRef.txid === utxoRef.txid && utxo.utxoRef.vout === utxoRef.outputIndex,
        );
      });
      if (hasMissingHistory) {
        if (this.recovery.hasPendingHistoryRecovery)
          throw new Error('Run Find Missing Data to finish recovering this Bitcoin renewal.');
        await restoreFinancialHistory({
          db,
          blockWatch: this.blockWatch,
          accountId: this.walletKeys.defaultArgonAddress,
          bitcoinLocks: this,
          bitcoinFissions: this.fissions,
          enabledDomains: ['bitcoin'],
          recoverMissingCheckpointsFor: ['bitcoin'],
          force: true,
          minimumAsOfBlock: snapshot.block.blockNumber,
        });
        return;
      }

      await db.transaction(async transaction => {
        await this.verifyRolloverPublication(transaction, ids, lockBaselines);
        const records = new Map<number, IBitcoinLockRecord>();
        const utxos = new Map<number, IBitcoinUtxoRecord>();
        for (const { block, events, event, eventIndex } of facts) {
          const { lockId, successorLockId, utxoRef } = event.data;
          const source = byId.get(lockId)!;
          const successor = byId.get(successorLockId)!;
          if (
            source.ownerAccount !== this.walletKeys.defaultArgonAddress ||
            successor.ownerAccount !== source.ownerAccount
          )
            throw new Error(`Bitcoin lock ${lockId} renewal belongs to another account.`);
          const sourceRecord = (await transaction.bitcoinLocksTable.getByLockId(lockId))!;
          let renewedRecord = await transaction.bitcoinLocksTable.getByLockId(successorLockId);
          if (!renewedRecord) {
            const pending = await transaction.bitcoinLocksTable.insertPending({
              uuid: BitcoinLocksTable.createUuid(),
              vaultId: successor.vaultId,
              securitizedSatoshis: successor.securitizedSatoshis,
              hdPath: sourceRecord.hdPath,
              status: BitcoinLockStatus.LockIsProcessingOnArgon,
              cosignVersion: sourceRecord.cosignVersion,
              network: sourceRecord.network,
            });
            renewedRecord = await transaction.bitcoinLocksTable.finalizePending({
              uuid: pending.uuid,
              lock: successor,
            });
          }
          renewedRecord.renewedFromLockId ??= lockId;
          renewedRecord.renewedAtArgonBlock ??= block.blockNumber;
          await transaction.bitcoinLocksTable.updateRenewal(renewedRecord);
          await this.fissions!.recordFinalizedRollover(transaction, { block, event, eventIndex, events });

          const sourceFunding = await this.utxoTracking.persistFundingUtxos(transaction, sourceRecord, source);
          const renewedFunding = await this.utxoTracking.persistFundingUtxos(transaction, renewedRecord, successor);
          const rolloverOutput = renewedFunding.find(
            utxo => utxo.txid === utxoRef.txid && utxo.vout === utxoRef.outputIndex,
          )!;
          if (!rolloverOutput.isDepositAcknowledged)
            await transaction.bitcoinUtxosTable.acknowledgeDeposit(rolloverOutput);
          rolloverOutput.isDepositAcknowledged = true;
          for (const record of [...sourceFunding, ...renewedFunding]) utxos.set(record.id, record);
          for (const previous of await transaction.bitcoinUtxosTable.fetchByLockId(lockId)) {
            if (previous.status !== BitcoinUtxoStatus.FundingUtxo || previous.activeReleaseId) continue;
            if (sourceFunding.some(utxo => utxo.id === previous.id)) continue;
            if (previous.spendStatus !== BitcoinUtxoSpendStatus.Spent)
              await transaction.bitcoinUtxosTable.setSpent(previous);
            utxos.set(previous.id, previous);
          }
          records.set(lockId, sourceRecord);
          records.set(successorLockId, renewedRecord);
        }
        transaction.afterCommit(() => {
          for (const record of utxos.values()) this.utxoTracking.publishUtxo(record);
          for (const record of records.values()) {
            const loaded = this.locksByLockId[record.lockId!];
            if (loaded) Object.assign(loaded, record);
            else this.locksByLockId[record.lockId!] = record;
            const pendingIndex = this.data.pendingLocks.findIndex(pending => pending.uuid === record.uuid);
            if (pendingIndex >= 0) this.data.pendingLocks.splice(pendingIndex, 1);
            this.#failedCurrentLockIds.delete(record.lockId!);
          }
          this.publishFinancialRevision();
        });
      });
    } catch (error) {
      for (const lockId of ids) this.#failedCurrentLockIds.add(lockId);
      throw error;
    }
  }

  private async getRolloverRequest(
    lock: IBitcoinLock,
  ): Promise<
    Extract<HistoricalEvent, { section: 'bitcoinLocks'; method: 'BitcoinLockRolloverRequested' }> | undefined
  > {
    if (lock.createdAtArgonBlock <= 0) return;
    const block = await this.blockWatch.getHeader(lock.createdAtArgonBlock);
    const events = await this.blockWatch.getEvents(block);
    for (const { event } of events) {
      if (
        event.section === 'bitcoinLocks' &&
        event.method === 'BitcoinLockRolloverRequested' &&
        event.data.successorLockId === lock.lockId
      )
        return event;
    }
  }

  private async loadCurrentLock(lock: IBitcoinLock, rolloverSourceLockId?: number): Promise<IBitcoinLockRecord> {
    const loaded = this.locksByLockId[lock.lockId];
    if (loaded) {
      await this.utxoTracking.syncFundingUtxos(loaded, lock);
      return loaded;
    }

    const table = await this.getTable();
    let record = await table.getByLockId(lock.lockId);
    let derivedPubkey: Awaited<ReturnType<typeof deriveBitcoinLockHdKey>> | undefined;
    if (!record && this.walletKeys.canSign) {
      derivedPubkey = await this.findDerivedPubkeyForOwner(lock.vaultId, lock.ownerPubkey);
      if (!derivedPubkey) throw new Error(`Unable to recover the HD path for Bitcoin lock ${lock.lockId}`);
      await this.trackDerivedBitcoinLockKey(lock.vaultId, derivedPubkey);
    }

    if (rolloverSourceLockId === undefined)
      record ??= derivedPubkey ? await table.findPendingByHdPath(derivedPubkey.hdPath) : undefined;
    if (!record) {
      const db = await this.dbPromise;
      let recoveredUuid: string | undefined;
      if (derivedPubkey && rolloverSourceLockId === undefined) {
        const transaction = (await db.transactionsTable.fetchAll()).find(candidate => {
          if (candidate.extrinsicType !== ExtrinsicType.BitcoinRequestLock) return false;

          const metadata = candidate.metadataJson as Partial<IBitcoinRequestLockMetadata> | undefined;
          return metadata?.bitcoin?.hdPath === derivedPubkey.hdPath && metadata.bitcoin.vaultId === lock.vaultId;
        });
        recoveredUuid = (transaction?.metadataJson as Partial<IBitcoinRequestLockMetadata> | undefined)?.bitcoin?.uuid;
      }
      const restored = await db.transaction(async transaction => {
        const pending = await transaction.bitcoinLocksTable.insertPending({
          uuid: recoveredUuid ?? BitcoinLocksTable.createUuid(),
          vaultId: lock.vaultId,
          securitizedSatoshis: lock.securitizedSatoshis,
          hdPath: derivedPubkey?.hdPath ?? '',
          status: BitcoinLockStatus.LockIsProcessingOnArgon,
          cosignVersion: 'v1',
          network: BitcoinNetwork[this.bitcoinNetwork],
        });
        const channel = await transaction.bitcoinLocksTable.finalizePending({ uuid: pending.uuid, lock });
        const utxos = await this.utxoTracking.persistFundingUtxos(transaction, channel, lock, true);
        return { channel, utxos };
      });
      for (const utxo of restored.utxos) this.utxoTracking.publishUtxo(utxo);
      this.locksByLockId[lock.lockId] = restored.channel;
      return restored.channel;
    }
    if (record.status === BitcoinLockStatus.LockIsProcessingOnArgon) {
      record = await table.finalizePending({ uuid: record.uuid, lock });
    }
    const model: IBitcoinLockRecord = { ...record };
    await this.utxoTracking.syncFundingUtxos(model, lock);
    this.locksByLockId[lock.lockId] = model;
    return model;
  }

  public get currentLoadPromise(): Promise<void> {
    if (!this.#waitForLoad) throw new Error('Bitcoin Lock loading has not started.');
    return this.#waitForLoad.promise;
  }

  private async reconcilePendingCurrentState(): Promise<void> {
    if (!this.data.isReconciliationPending) {
      return;
    }

    try {
      const blockNumber = this.blockWatch.finalizedBlockHeader.blockNumber;
      const finalizedApi = await this.blockWatch.getFinalizedApi();
      const bitcoinTip = await finalizedApi.query.bitcoinUtxos.confirmedBitcoinBlockTip();
      this.data.oracleBitcoinBlockHeight = Number(bitcoinTip?.blockHeight ?? 0);
      const failures: unknown[] = [];
      await this.utxoTracking
        .syncArgonOrphans(Object.values(this.locksByLockId), finalizedApi)
        .catch((error: unknown) => {
          failures.push(error);
        });
      const results = await Promise.allSettled(
        Object.values(this.locksByLockId).map(async lock => {
          if (this.isHistoryRecoveryPendingForLock(lock) || this.#failedCurrentLockIds.has(lock.lockId!)) return;
          await this.runInQueueForLock(
            lock,
            async () => {
              if (!this.isTerminalLock(lock)) {
                await this.checkForMissingBitcoinLockState(lock);
                await this.utxoTracking.updateFundingLastConfirmationCheck(lock);
                await this.utxoTracking.observeMempoolFunding(lock, finalizedApi).catch(error => {
                  console.warn(`[BitcoinLocks] Unable to observe Bitcoin funding for lock ${lock.uuid}`, error);
                });
              }
              await this.releases.reconcileDepositReleases(lock);
            },
            { waitForHistoryRecovery: true, allowOrphanRecovery: true },
          );
        }),
      );
      await this.releases.syncDepositBitcoinProcessing(this.oracleBitcoinBlockHeight);
      await this.refreshPendingRollovers(finalizedApi, blockNumber);
      this.publishFinancialRevision();
      for (const result of results) {
        if (result.status === 'rejected') failures.push(result.reason);
      }
      if (failures.length) {
        throw new AggregateError(failures, 'Bitcoin reconciliation failed');
      }
      this.data.isReconciliationPending = false;
    } catch (error) {
      console.warn('[BitcoinLocks] Current-state reconciliation did not finish; will retry on the next block', error);
    }
  }

  private async checkForMissingBitcoinLockState(lock: IBitcoinLockRecord): Promise<void> {
    if (
      this.isHistoryRecoveryPendingForLock(lock) ||
      this.isTerminalLock(lock) ||
      !lock.lockId ||
      this.#failedCurrentLockIds.has(lock.lockId)
    ) {
      return;
    }
    const finalizedApi = await this.blockWatch.getFinalizedApi();
    const bitcoinLock = await BitcoinLock.get(finalizedApi, lock.lockId);
    if (bitcoinLock) {
      if (lock.status === BitcoinLockStatus.LockFunded && bitcoinLock.fundedSatoshis === 0n) {
        await (await this.getTable()).setStatus(lock, BitcoinLockStatus.LockPendingFunding);
      }
      await this.tryUpdateFundingUtxos(lock, finalizedApi, bitcoinLock);
    }
    await this.releases.reconcileLockRelease(lock, false);
  }

  public unsubscribeFromArgonBlocks() {
    this.#subscription?.();
    this.#subscription = undefined;
  }

  public async shutdown() {
    this.unsubscribeFromArgonBlocks();
    await this.releases.shutdown();
    await this.#missingDepositSearchPromise?.catch(() => undefined);
    await this.#blockQueue.stop(true);
    await this.#bitcoinKeyAllocationQueue.stop(true);
    await Promise.all(Object.values(this.#txQueueByUuid).map(queue => queue.stop(true)));
  }

  public async allocateUtxoPubkey(vault: Vault) {
    return await this.#bitcoinKeyAllocationQueue.add(async () => {
      await this.load();
      const db = await this.dbPromise;
      const scopeKey = vault.vaultId.toString();
      const derivedPubkey = await this.getDerivedPubkey(
        vault.vaultId,
        await db.walletHdKeysTable.getNextHdKeyIndex({
          keyRole: 'bitcoinLock',
          scopeKey,
        }),
      );
      await this.trackDerivedBitcoinLockKey(vault.vaultId, derivedPubkey);
      return derivedPubkey;
    }).promise;
  }

  public async getInitializePreviewPubkey(vault: Vault) {
    return await this.getDerivedPubkey(vault.vaultId, 0);
  }

  public async getDerivedPubkey(vaultId: number, index: number) {
    return await deriveBitcoinLockHdKey({
      walletKeys: this.walletKeys,
      bitcoinNetwork: this.bitcoinNetwork,
      vaultId,
      hdIndex: index,
    });
  }

  private async findDerivedPubkeyForOwner(vaultId: number, ownerPubkey: Parameters<typeof u8aEq>[0], maxTries = 100) {
    for (let index = 0; index < maxTries; index += 1) {
      const derivedPubkey = await this.getDerivedPubkey(vaultId, index);
      if (u8aEq(ownerPubkey, derivedPubkey.ownerBitcoinPubkey)) return derivedPubkey;
    }
  }

  public async trackDerivedBitcoinLockKey(
    vaultId: number,
    derivedPubkey: Awaited<ReturnType<BitcoinLocks['getDerivedPubkey']>>,
  ): Promise<void> {
    const db = await this.dbPromise;
    await db.walletHdKeysTable.upsert({
      keyRole: 'bitcoinLock',
      scopeKey: vaultId.toString(),
      hdIndex: derivedPubkey.hdIndex,
      hdPath: derivedPubkey.hdPath,
      address: derivedPubkey.address,
      publicKeyHex: u8aToHex(derivedPubkey.ownerBitcoinPubkey),
    });
  }

  private async migrateLegacyBitcoinLockHdKeys(): Promise<void> {
    const db = await this.dbPromise;
    const legacyRows = await db.select<{ vaultId: number; latestIndex: number }[]>(
      'SELECT vaultId, latestIndex FROM BitcoinLockVaultHdSeq',
      [],
    );
    if (!legacyRows.length) {
      return;
    }

    for (const { vaultId, latestIndex } of legacyRows) {
      const scopeKey = vaultId.toString();
      const nextHdIndex = await db.walletHdKeysTable.getNextHdKeyIndex({
        keyRole: 'bitcoinLock',
        scopeKey,
      });
      if (nextHdIndex > latestIndex) {
        continue;
      }

      await this.trackDerivedBitcoinLockKey(vaultId, await this.getDerivedPubkey(vaultId, latestIndex));
    }

    await db.execute('DELETE FROM BitcoinLockVaultHdSeq', []);
  }

  public async satoshisForArgonLiquidity(microgonLiquidity: bigint, microgonsAtTargetPerBtc?: bigint): Promise<bigint> {
    if (microgonsAtTargetPerBtc === undefined) {
      await this.#currency.load(true);
      return BitcoinLock.satoshisRequiredForRedemptionAmount(this.#currency.priceIndex, microgonLiquidity);
    }

    if (microgonLiquidity <= 0n || microgonsAtTargetPerBtc <= 0n) return 0n;

    let lowerSatoshis = 0n;
    let upperSatoshis = 1n;
    while (this.argonLiquidityForSatoshis(upperSatoshis, microgonsAtTargetPerBtc) < microgonLiquidity) {
      upperSatoshis *= 2n;
    }

    while (lowerSatoshis < upperSatoshis) {
      const satoshis = (lowerSatoshis + upperSatoshis) / 2n;
      if (this.argonLiquidityForSatoshis(satoshis, microgonsAtTargetPerBtc) >= microgonLiquidity) {
        upperSatoshis = satoshis;
      } else {
        lowerSatoshis = satoshis + 1n;
      }
    }
    return lowerSatoshis;
  }

  public argonLiquidityForSatoshis(satoshis: bigint, microgonsAtTargetPerBtc?: bigint): bigint {
    return BitcoinLock.calculateLiquidityPromised({
      priceIndex: this.#currency.priceIndex,
      satoshis,
      microgonsAtTargetPerBtc,
    });
  }

  public async getLockableBitcoinCapacity(args: {
    vault: Vault;
    lockOwner?: string;
    maxSatoshis?: bigint;
    projectedFlexibleSecuritizationLocked?: bigint;
    microgonsAtTargetPerBtc?: bigint;
  }): Promise<{
    availableSatoshis: bigint;
    availableLiquidityMicrogons: bigint;
    vaultCapacitySatoshis: bigint;
    vaultCapacityLiquidityMicrogons: bigint;
  }> {
    const { vault, lockOwner, maxSatoshis, projectedFlexibleSecuritizationLocked, microgonsAtTargetPerBtc } = args;
    let capacityVault = vault;
    if (projectedFlexibleSecuritizationLocked != null) {
      capacityVault = Object.assign(Object.create(Vault.prototype) as Vault, vault, {
        flexibleSecuritizationLocked: projectedFlexibleSecuritizationLocked,
      });
    }
    const vaultCapacityLiquidityMicrogons = capacityVault.availableBitcoinSpace(lockOwner);

    if (!this.#currency.isLoaded) {
      await this.#currency.load();
    }

    // Requested coverage rounds up; available capacity must fit within whole satoshis.
    let vaultCapacitySatoshis =
      microgonsAtTargetPerBtc === undefined
        ? BitcoinLock.satoshisRequiredForRedemptionAmount(this.#currency.priceIndex, vaultCapacityLiquidityMicrogons)
        : await this.satoshisForArgonLiquidity(vaultCapacityLiquidityMicrogons, microgonsAtTargetPerBtc);
    if (
      this.argonLiquidityForSatoshis(vaultCapacitySatoshis, microgonsAtTargetPerBtc) > vaultCapacityLiquidityMicrogons
    ) {
      vaultCapacitySatoshis -= 1n;
    }

    let availableSatoshis = vaultCapacitySatoshis;
    if (maxSatoshis != null && maxSatoshis < vaultCapacitySatoshis) {
      availableSatoshis = maxSatoshis;
    }
    const availableLiquidityMicrogons = this.argonLiquidityForSatoshis(availableSatoshis, microgonsAtTargetPerBtc);

    return {
      availableSatoshis,
      availableLiquidityMicrogons,
      vaultCapacitySatoshis,
      vaultCapacityLiquidityMicrogons,
    };
  }

  public async minimumSatoshiPerLock(): Promise<bigint> {
    const client = await getMainchainClient(false);
    return await client.query.bitcoinLocks.minimumSatoshis();
  }

  public async insertPending(details: {
    uuid: string;
    securitizedSatoshis: bigint;
    vaultId: number;
    hdPath: string;
  }): Promise<IBitcoinLockRecord> {
    const table = await this.getTable();
    return {
      ...(await table.insertPending({
        uuid: details.uuid,
        securitizedSatoshis: details.securitizedSatoshis,
        vaultId: details.vaultId,
        hdPath: details.hdPath,
        status: BitcoinLockStatus.LockIsProcessingOnArgon,
        cosignVersion: 'v1',
        network: String(this.#config.bitcoinNetwork),
      })),
      fundedSatoshis: 0n,
    };
  }

  public async publishPendingLock(metadata: IBitcoinRequestLockMetadata): Promise<IBitcoinLockRecord> {
    const { bitcoin } = metadata;
    const existing = this.getLockByUuid(bitcoin.uuid);
    if (existing) return existing;

    const pendingLock = await this.insertPending({
      uuid: bitcoin.uuid,
      securitizedSatoshis: bitcoin.satoshis,
      vaultId: bitcoin.vaultId,
      hdPath: bitcoin.hdPath,
    });
    this.data.pendingLocks.push(pendingLock);
    this.publishFinancialRevision();
    return pendingLock;
  }

  public async finalizeCreatedLock(
    uuid: string,
    lock: IBitcoinLock,
    txInfo: TransactionInfo,
    payment?: NonNullable<ReturnType<typeof BitcoinLock.readLockGuaranteePayment>>,
  ): Promise<IBitcoinLockRecord> {
    const { block, extrinsicIndex } = await this.getFinalizedTransactionLocation(txInfo);
    return await this.runInQueueForLock(
      { uuid },
      async () => {
        const db = await this.dbPromise;
        const record = await db.transaction(async transaction => {
          const finalized = await transaction.bitcoinLocksTable.finalizePending({ uuid, lock });
          await recordFinalizedSecuritization(transaction, {
            block,
            extrinsicIndex,
            lock,
            origin: 'created',
            ...payment,
          });
          return finalized;
        });
        // Current reconciliation may already have published this lock with newer funding or lifecycle state.
        const model: IBitcoinLockRecord = this.locksByLockId[record.lockId!] ?? { ...record, fundedSatoshis: 0n };
        this.locksByLockId[model.lockId!] = model;
        const pendingIdx = this.data.pendingLocks.findIndex(pending => pending.uuid === uuid);
        if (pendingIdx >= 0) this.data.pendingLocks.splice(pendingIdx, 1);
        this.publishFinancialRevision();
        return model;
      },
      { waitForHistoryRecovery: true },
    );
  }

  public async failPendingLock(uuid: string, error: unknown): Promise<void> {
    await this.runInQueueForLock(
      { uuid },
      async () => {
        const table = await this.getTable();
        const pendingLock = this.data.pendingLocks.find(lock => lock.uuid === uuid);
        const errorJson = BitcoinLocks.toBlockExtrinsicErrorJson(error);
        if (pendingLock) {
          await table.setLockFailed(pendingLock, errorJson);
          return;
        }

        const failedRecord = await table.setLockFailedByUuid(uuid, errorJson);
        if (!failedRecord) return;
        const pendingIndex = this.data.pendingLocks.findIndex(lock => lock.uuid === uuid);
        if (pendingIndex >= 0) {
          this.data.pendingLocks.splice(pendingIndex, 1, { ...failedRecord, fundedSatoshis: 0n });
        }
      },
      { waitForHistoryRecovery: true },
    );
    this.publishFinancialRevision();
  }

  public static toBlockExtrinsicErrorJson(error: unknown): IBitcoinLockBlockExtrinsicError {
    const candidate = error as Partial<IBitcoinLockBlockExtrinsicError> & {
      message?: string;
      toString?: () => string;
    };
    return {
      batchInterruptedIndex: candidate.batchInterruptedIndex,
      errorCode: candidate.errorCode,
      details: candidate.details,
      message: candidate.message ?? candidate.toString?.() ?? 'Unknown Error',
    };
  }

  public async calculateBitcoinNetworkFee(
    lock: IBitcoinLockRecord,
    feeRatePerSatVb: bigint,
    toScriptPubkey: string,
    hasChange = false,
  ): Promise<bigint> {
    const cosignScript = this.createCosignScript({ lock, fundedSatoshis: lock.fundedSatoshis });
    toScriptPubkey = addressBytesHex(toScriptPubkey, this.bitcoinNetwork);
    const inputCount = this.utxoTracking.getFundingUtxos(lock).length;
    if (!inputCount) throw new Error(`Bitcoin lock ${lock.lockId} has no funding UTXOs`);
    console.log('Calculating fee for lock', {
      lockId: lock.lockId,
      feeRatePerSatVb: feeRatePerSatVb.toString(),
      toScriptPubkey,
    });
    return cosignScript.calculateFee(feeRatePerSatVb, inputCount, toScriptPubkey, hasChange);
  }

  public formatP2wshAddress(scriptHex: string): string {
    return BitcoinLocks.formatP2wshAddress(scriptHex, this.bitcoinNetwork);
  }

  public formatAddressBytes(scriptHex: string): string {
    return BitcoinLocks.formatAddressBytes(scriptHex, this.bitcoinNetwork);
  }

  public getLockProcessingDetails(lock: IBitcoinLockRecord): IBitcoinLockProcessingDetails {
    if (lock.status === BitcoinLockStatus.LockIsProcessingOnArgon) {
      const txInfo = this.#transactionTracker.findLatestTxInfo<IBitcoinRequestLockMetadata>(
        candidate =>
          candidate.tx.extrinsicType === ExtrinsicType.BitcoinRequestLock &&
          candidate.tx.metadataJson.bitcoin.uuid === lock.uuid,
      );
      if (txInfo) {
        const progress = txInfo.getStatus();
        return {
          progressPct: progress.progressPct,
          confirmations: progress.confirmations,
          expectedConfirmations: progress.expectedConfirmations,
        };
      }

      return {
        progressPct: 0,
        confirmations: -1,
        expectedConfirmations: 0,
      };
    }
    return this.utxoTracking.getLockProcessingDetails(lock);
  }

  public isCurrentLockStateUnavailable(lock: Pick<IBitcoinLockRecord, 'lockId'>): boolean {
    return lock.lockId !== undefined && this.#failedCurrentLockIds.has(lock.lockId);
  }

  public getLockProcessingError(lock: IBitcoinLockRecord): string {
    if (this.isCurrentLockStateUnavailable(lock))
      return 'Bitcoin lock status could not be refreshed. Run Find Missing Data in your wallet to retry.';
    if (lock.blockExtrinsicErrorJson?.message) {
      return BitcoinLocks.formatBlockExtrinsicError(lock.blockExtrinsicErrorJson);
    }

    const txInfo = this.#transactionTracker.findLatestTxInfo<IBitcoinRequestLockMetadata>(
      candidate =>
        candidate.tx.extrinsicType === ExtrinsicType.BitcoinRequestLock &&
        candidate.tx.metadataJson.bitcoin.uuid === lock.uuid,
    );
    if (!txInfo) return '';
    if (txInfo.txResult.submissionError) {
      return txInfo.txResult.submissionError.message;
    }
    if (!txInfo.tx.isFinalized) return '';
    return txInfo.txResult.extrinsicError?.message ?? '';
  }

  public static formatBlockExtrinsicError(error: IBitcoinLockBlockExtrinsicError): string {
    if (error.message && error.message !== error.errorCode) return error.message;
    const raw = error.details || error.errorCode || error.message;
    return raw.split('.').pop() || raw;
  }

  public hasObservedFundingSignal(lock: IBitcoinLockRecord): boolean {
    return this.utxoTracking.hasObservedFundingSignal(lock);
  }

  public getLockUnlockReleaseState(lock: IBitcoinLockRecord | undefined): IBitcoinUnlockReleaseState {
    const defaultState: IBitcoinUnlockReleaseState = {
      hasActiveLock: false,
      isPendingFunding: false,
      isLockReadyForUnlock: false,
      hasFundingUtxos: false,
      isReleaseStatus: false,
      isArgonSubmitting: false,
      isWaitingForVaultCosign: false,
      isBitcoinReleaseProcessing: false,
      hasRequestDetails: false,
      hasCosign: false,
      hasReleaseTxid: false,
      isReleaseComplete: false,
    };

    if (!lock) return defaultState;

    const fundingUtxos = this.utxoTracking.getFundingUtxos(lock);
    const release =
      lock.status === BitcoinLockStatus.Released
        ? this.releases.getLatestForLock(lock)
        : this.releases.getActiveForLock(lock);
    const hasFundingUtxos = fundingUtxos.length > 0;
    const hasRequestDetails = release?.requestedReleaseAtTick !== undefined;
    const hasCosign = !!release?.vaultSignatures.length;
    const hasReleaseTxid = !!release?.bitcoinTxid;
    const isArgonSubmitting = release?.status === BitcoinReleaseStatus.SubmittingRequestOnArgon;
    const isReleaseComplete =
      release?.status === BitcoinReleaseStatus.Complete || lock.status === BitcoinLockStatus.Released;
    const isBitcoinReleaseProcessing =
      release?.status === BitcoinReleaseStatus.ConfirmingOnBitcoin ||
      release?.status === BitcoinReleaseStatus.WaitingForArgonRecognition;
    const isWaitingForVaultCosign = release?.status === BitcoinReleaseStatus.WaitingForVaultCosign;
    const isReleaseStatus =
      !!release || lock.status === BitcoinLockStatus.Releasing || lock.status === BitcoinLockStatus.Released;

    return {
      hasActiveLock: true,
      lockStatus: lock.status,
      isPendingFunding: lock.status === BitcoinLockStatus.LockPendingFunding,
      isLockReadyForUnlock: this.isLockFunded(lock) && !lock.activeReleaseId,
      hasFundingUtxos,
      fundingStatus: release?.status,
      isReleaseStatus,
      isArgonSubmitting,
      isWaitingForVaultCosign,
      isBitcoinReleaseProcessing,
      hasRequestDetails,
      hasCosign,
      hasReleaseTxid,
      isReleaseComplete,
    };
  }

  public getVaultUnlockStateDetails(vaultId: number): IBitcoinVaultUnlockStateDetails {
    const activeLocks = this.getActiveLocks().filter(lock => lock.vaultId === vaultId);
    return {
      activeLocks: activeLocks.map(lock => ({
        lock,
        fundingUtxos: this.utxoTracking.getFundingUtxos(lock),
      })),
    };
  }

  public getReleaseProcessingDetails(release: IBitcoinReleaseRecord | undefined): {
    progressPct: number;
    confirmations: number;
    expectedConfirmations: number;
    releaseError?: string;
  } {
    const expectedConfirmations = 6;
    if (!release) return { progressPct: 0, confirmations: -1, expectedConfirmations };
    if (
      release.status === BitcoinReleaseStatus.WaitingForArgonRecognition ||
      release.status === BitcoinReleaseStatus.Complete
    ) {
      return { progressPct: 100, confirmations: 6, expectedConfirmations, releaseError: release.statusError };
    }
    if (release.status !== BitcoinReleaseStatus.ConfirmingOnBitcoin || !release.bitcoinFirstSeenAt) {
      return { progressPct: 0, confirmations: -1, expectedConfirmations, releaseError: release.statusError };
    }

    const recordedOracleHeight = release.bitcoinFirstSeenOracleHeight;
    const recordedTransactionHeight = release.bitcoinFirstSeenHeight;
    const confirmationsExpected =
      recordedOracleHeight !== undefined && recordedTransactionHeight !== undefined
        ? Math.max(0, recordedTransactionHeight - recordedOracleHeight)
        : expectedConfirmations;
    const progress = new BlockProgress({
      blockHeightGoal: recordedTransactionHeight,
      blockHeightCurrent: this.oracleBitcoinBlockHeight,
      minimumConfirmations: confirmationsExpected,
      millisPerBlock: BITCOIN_BLOCK_MILLIS,
      timeOfLastBlock: dayjs.utc(release.bitcoinLastConfirmationCheckAt ?? release.bitcoinFirstSeenAt),
    });

    return {
      progressPct: progress.getProgress().progressPct,
      confirmations: progress.getConfirmations(),
      expectedConfirmations: progress.expectedConfirmations,
      releaseError: release.statusError,
    };
  }

  public getRequestReleaseByVaultProgress(lock: IBitcoinLockRecord, miningFrames: MiningFrames): number {
    const release = this.releases.getActiveForLock(lock);
    const startTick = release?.requestedReleaseAtTick;
    if (!startTick) return 0;
    if (release.status !== BitcoinReleaseStatus.WaitingForVaultCosign) return 100;

    const startFrame = miningFrames.getForTick(startTick);
    const dueFrame = startFrame + this.config.lockReleaseCosignDeadlineFrames;
    const startTickOfDue = miningFrames.estimateTickStart(dueFrame);
    const totalTicks = startTickOfDue + NetworkConfig.rewardTicksPerFrame - startTick;
    return getPercent(miningFrames.currentTick - startTick, totalTicks);
  }

  public isLockProcessingStatus(lockRecord: IBitcoinLockRecord): boolean {
    return (
      lockRecord.status === BitcoinLockStatus.LockIsProcessingOnArgon ||
      lockRecord.status === BitcoinLockStatus.LockPendingFunding
    );
  }

  public isLockFunded(lockRecord: Pick<IBitcoinLockRecord, 'status'>): boolean {
    return lockRecord.status === BitcoinLockStatus.LockFunded;
  }

  public isFinishedStatus(lock: Pick<IBitcoinLockRecord, 'status'>): boolean {
    return lock.status === BitcoinLockStatus.Released;
  }

  public isInactiveForVaultDisplay(lock: Pick<IBitcoinLockRecord, 'status' | 'removalReason'>): boolean {
    return this.isTerminalLock(lock);
  }

  public isTerminalLock(lock: Pick<IBitcoinLockRecord, 'status' | 'removalReason'>): boolean {
    return (
      !!lock.removalReason || this.isFinishedStatus(lock) || lock.status === BitcoinLockStatus.LockFailedAcknowledged
    );
  }

  public isReleaseStatus(lock: Pick<IBitcoinLockRecord, 'status'>): boolean {
    return lock.status === BitcoinLockStatus.Releasing || lock.status === BitcoinLockStatus.Released;
  }

  public async acknowledgeFailed(lock: IBitcoinLockRecord): Promise<void> {
    this.ensureBitcoinActionsAvailable(lock);

    const lockTable = await this.getTable();
    await lockTable.setLockFailedAcknowledged(lock);
    this.publishFinancialRevision();
  }

  public async getTable(): Promise<BitcoinLocksTable> {
    const db = await this.dbPromise;
    return db.bitcoinLocksTable;
  }

  public async updateCurrentLock(
    lock: IBitcoinLockRecord,
    finalizedLock: IBitcoinLock,
    txInfo: TransactionInfo,
    payment?: NonNullable<ReturnType<typeof BitcoinLock.readLockGuaranteePayment>>,
  ): Promise<void> {
    const { block, extrinsicIndex } = await this.getFinalizedTransactionLocation(txInfo);
    await this.runInQueueForLock(
      lock,
      async () => {
        const { api } = await this.blockWatch.getLatestFinalizedSnapshot();
        const currentLock = await BitcoinLock.get(api, finalizedLock.lockId);
        const updated = { ...lock };
        const db = await this.dbPromise;
        await db.transaction(async transaction => {
          if (currentLock) await transaction.bitcoinLocksTable.updateFromCurrentLock(updated, currentLock);
          await recordFinalizedSecuritization(transaction, {
            block,
            extrinsicIndex,
            lock: finalizedLock,
            origin: 'resecuritized',
            ...payment,
          });
        });
        Object.assign(lock, updated);
        this.publishFinancialRevision();
      },
      { skipActionAvailability: true },
    );
  }

  public async runInQueueForLock<T>(
    lockRecord: Pick<IBitcoinLockRecord, 'uuid'> & Partial<Pick<IBitcoinLockRecord, 'status' | 'removalReason'>>,
    task: () => Promise<T>,
    options: { allowOrphanRecovery?: boolean; waitForHistoryRecovery?: boolean; skipActionAvailability?: boolean } = {},
  ): Promise<T> {
    if (options.waitForHistoryRecovery) {
      const historyRecovery = this.waitForHistoryRecovery(lockRecord);
      if (historyRecovery) {
        await historyRecovery;
        return await this.runInQueueForLock(lockRecord, task, options);
      }
    }

    const { uuid } = lockRecord;
    this.#txQueueByUuid[uuid] ??= new SingleFileQueue();
    return this.#txQueueByUuid[uuid].add(async () => {
      if (!options.waitForHistoryRecovery && !options.skipActionAvailability) {
        this.ensureBitcoinActionsAvailable(lockRecord, { allowOrphanRecovery: options.allowOrphanRecovery });
      }
      return await task();
    }).promise;
  }

  private async getFinalizedTransactionLocation(txInfo: TransactionInfo): Promise<{
    block: IBlockHeaderInfo;
    extrinsicIndex: number;
  }> {
    const blockNumber = txInfo.tx.blockHeight ?? txInfo.txResult.blockNumber;
    const blockHash = txInfo.tx.blockHash ?? (txInfo.txResult.blockHash && u8aToHex(txInfo.txResult.blockHash));
    const extrinsicIndex = txInfo.tx.blockExtrinsicIndex ?? txInfo.txResult.extrinsicIndex;
    if (blockNumber === undefined || !blockHash || extrinsicIndex === undefined) {
      throw new Error(`Finalized transaction #${txInfo.tx.id} is missing its Bitcoin Lock history location`);
    }

    const block = await this.blockWatch.getHeader(blockNumber);
    if (block.blockHash.toLowerCase() !== blockHash.toLowerCase()) {
      throw new Error(`Finalized transaction #${txInfo.tx.id} does not match block ${blockNumber}`);
    }
    return { block, extrinsicIndex };
  }

  private async checkIncomingArgonBlocks(headers: IBlockHeaderInfo[]): Promise<void> {
    const headersByNumber = new Map<number, IBlockHeaderInfo>();
    for (const header of [...this.#pendingArgonBlocks, ...headers]) {
      headersByNumber.set(header.blockNumber, header);
    }
    const pending = [...headersByNumber.values()].sort((left, right) => left.blockNumber - right.blockNumber);
    this.#pendingArgonBlocks = [];

    for (let index = 0; index < pending.length; index += 1) {
      if (await this.checkIncomingArgonBlock(pending[index])) continue;
      this.#pendingArgonBlocks = pending.slice(index);
      this.data.isReconciliationPending = true;
      break;
    }
    await this.reconcilePendingCurrentState();
  }

  private async checkIncomingArgonBlock(header: IBlockHeaderInfo): Promise<boolean> {
    try {
      await this.releases.recoverPendingOrphanCosignEvents(header.blockNumber);
      if (header.blockNumber <= (this.data.latestArgonBlock?.blockNumber ?? 0)) {
        return true;
      }
      const archivedBitcoinBlockHeight = this.data.oracleBitcoinBlockHeight;

      const { api, events } = await this.blockWatch.getEventsWithSpec(header);
      const clientAt = runtimeClient(api);
      await this.releases.applyOrphanCosignEvents(header, events);
      const runtimeEvents = events.flatMap(record => {
        const event = toRuntimeEvent(record.event);
        return event ? [{ event, record }] : [];
      });
      let hasBitcoinStateEvent = false;
      let hasUnscopedBitcoinStateEvent = false;
      const affectedBitcoinLockIds = new Set<number>();
      for (const { event } of runtimeEvents) {
        if (event.section !== 'bitcoinLocks' && event.section !== 'bitcoinUtxos') continue;
        const data = event.data as { lockId?: number; utxoId?: number };
        const lockId = data.lockId ?? data.utxoId;
        const isOwnEvent = 'accountId' in event.data && event.data.accountId === this.walletKeys.defaultArgonAddress;
        if (lockId !== undefined && !this.locksByLockId[lockId] && !isOwnEvent) continue;
        if (lockId === undefined && 'accountId' in event.data && !isOwnEvent) continue;

        hasBitcoinStateEvent = true;
        if (lockId === undefined) hasUnscopedBitcoinStateEvent = true;
        else affectedBitcoinLockIds.add(lockId);
      }
      const hasFissionStateEvent = runtimeEvents.some(({ event }) => {
        return (
          event.section === 'bitcoinFissions' &&
          (event.data.accountId === this.walletKeys.defaultArgonAddress ||
            Object.values(this.locksByLockId).some(lock => lock.ownerAccount === event.data.accountId)) &&
          (event.method === 'FissionCreated' ||
            event.method === 'FissionRatcheted' ||
            event.method === 'FissionRepaymentReserved' ||
            event.method === 'FissionRepaid' ||
            event.method === 'FissionClosed' ||
            event.method === 'FissionClosedByLock')
        );
      });
      const hasFissionRefreshEvent =
        hasFissionStateEvent ||
        runtimeEvents.some(({ event }) => {
          if (event.section === 'stabilizerBuys') {
            return (
              (event.method === 'PurchaseRecorded' || event.method === 'LiquidRepaymentCompleted') &&
              event.data.account === this.walletKeys.defaultArgonAddress
            );
          }
          if (event.section !== 'bitcoinLocks') return false;
          if (event.method === 'BitcoinLockRolledOver') return !!this.locksByLockId[event.data.lockId];
          if (event.method === 'BitcoinLockBurned') return !!this.locksByLockId[event.data.utxoId];
          if (event.method === 'BitcoinLockTerminated' || event.method === 'BitcoinSpentAfterRelease') {
            return event.data.lockId !== undefined && !!this.locksByLockId[event.data.lockId];
          }
          return false;
        });
      const hasRolloverSettlement = events.some(
        ({ event }) =>
          event.section === 'bitcoinLocks' &&
          event.method === 'BitcoinLockRolledOver' &&
          this.locksByLockId[event.data.lockId],
      );
      let lockBaselines: IBitcoinLockRecord[] = [];
      if (hasRolloverSettlement) lockBaselines = await (await this.dbPromise).bitcoinLocksTable.fetchAll();
      const currentBlock = this.blockWatch.finalizedBlockHeader;
      const currentApi = await this.blockWatch.getFinalizedApi();
      if (hasRolloverSettlement) {
        await this.recordFinalizedRollovers({
          blocks: [{ block: header, events }],
          snapshot: { block: currentBlock, api: currentApi },
          lockBaselines,
        });
      }
      const bitcoinTip = await currentApi.query.bitcoinUtxos.confirmedBitcoinBlockTip();
      this.data.oracleBitcoinBlockHeight = Number(bitcoinTip?.blockHeight ?? 0n);

      const hasNewOracleBitcoinBlockHeight = archivedBitcoinBlockHeight !== this.data.oracleBitcoinBlockHeight;
      if (hasBitcoinStateEvent || hasNewOracleBitcoinBlockHeight) {
        await this.utxoTracking.syncArgonOrphans(Object.values(this.locksByLockId), currentApi).catch(error => {
          this.data.isReconciliationPending = true;
          console.warn('[BitcoinLocks] Unable to sync orphaned Bitcoin from current chain state', error);
        });
      }

      const depositReleaseLockIds = new Set(this.releases.getActiveDepositReleases().map(release => release.lockId));
      const promises = Object.values(this.data.locksByLockId)
        .map(lockRecord => {
          if (this.#failedCurrentLockIds.has(lockRecord.lockId!)) return;
          if (this.isTerminalLock(lockRecord) && !depositReleaseLockIds.has(lockRecord.lockId!)) {
            return undefined;
          }
          if (lockRecord.status === BitcoinLockStatus.LockIsProcessingOnArgon) {
            // waiting for a utxo to be found
            return undefined;
          }
          return this.runInQueueForLock(
            lockRecord,
            async () => {
              // A full-release penalty removes the lock without a separate termination event.
              const penalty = runtimeEvents.find(({ event }) => {
                return (
                  event.section === 'bitcoinLocks' &&
                  event.method === 'BitcoinCosignPastDue' &&
                  event.data.lockId === lockRecord.lockId
                );
              });
              if (penalty && !(await BitcoinLock.get(clientAt, lockRecord.lockId!))) {
                await (
                  await this.getTable()
                ).recordRemovalEvidence(lockRecord, {
                  removalBlockNumber: header.blockNumber,
                  removalBlockHash: header.blockHash,
                  removalBlockTime: new Date(header.blockTime),
                });
              }

              if (this.isTerminalLock(lockRecord)) {
                await this.releases.reconcileDepositReleases(lockRecord).catch(err => {
                  console.warn(`[BitcoinLocks] Error reconciling deposit return for lock ${lockRecord.uuid}`, err);
                });
                return;
              }

              const releaseCompletionEvent = runtimeEvents.find(({ event }) => {
                if (event.section !== 'bitcoinLocks') return false;
                if (event.method === 'BitcoinSpentAfterRelease') {
                  const release = this.releases.getActiveForLock(lockRecord);
                  return event.data.lockId === lockRecord.lockId && event.data.releaseNumber === release?.releaseNumber;
                }
                if (event.method === 'BitcoinLockBurned') {
                  return event.data.utxoId === lockRecord.lockId && event.data.wasUtxoSpent;
                }
                if (event.method === 'BitcoinLockTerminated') {
                  return event.data.lockId === lockRecord.lockId && event.data.wasUtxoSpent;
                }
                return false;
              });
              if (releaseCompletionEvent) {
                const release = this.releases.getActiveForLock(lockRecord);
                if (release) {
                  await this.releases.completeLockReleaseFromArgon(
                    lockRecord,
                    release,
                    header,
                    api,
                    releaseCompletionEvent.record,
                    events,
                  );
                  return;
                }
              }

              const isPendingFunding = lockRecord.status === BitcoinLockStatus.LockPendingFunding;
              const shouldSyncLockingState =
                isPendingFunding ||
                affectedBitcoinLockIds.has(lockRecord.lockId!) ||
                hasUnscopedBitcoinStateEvent ||
                (this.isLockFunded(lockRecord) &&
                  (!this.utxoTracking.getFundingUtxos(lockRecord).length || hasFissionStateEvent));

              // Phase 1: lock sync.
              if (shouldSyncLockingState) {
                await this.updateLockingStatus(lockRecord, await this.blockWatch.getFinalizedApi()).catch(err =>
                  console.warn(`[BitcoinLocks] Error updating locking status for utxo ${lockRecord.uuid}`, err),
                );
              }

              for (const { event, record } of runtimeEvents) {
                if (event.section !== 'bitcoinLocks') continue;
                if (event.method !== 'BitcoinLockResecuritized' && event.method !== 'BitcoinLockGuaranteeSet') continue;
                if (
                  event.data.lockId !== lockRecord.lockId ||
                  event.data.accountId !== this.walletKeys.defaultArgonAddress
                )
                  continue;
                if (record.phase.type !== 'ApplyExtrinsic') continue;

                const { lock, isRemoved } = await getHistoricalBitcoinLockGuarantee({
                  api,
                  blockWatch: this.blockWatch,
                  block: header,
                  event,
                });
                const extrinsicIndex = record.phase.value;
                const extrinsicEvents = runtimeEvents
                  .filter(
                    candidate =>
                      candidate.record.phase.type === 'ApplyExtrinsic' &&
                      candidate.record.phase.value === extrinsicIndex,
                  )
                  .map(candidate => candidate.event);
                const payment = BitcoinLock.readLockGuaranteePayment(extrinsicEvents, lock.lockId, lock.ownerAccount);
                if (!payment) throw new Error(`Bitcoin Lock #${lock.lockId} finalized without its guarantee event.`);
                const updated = { ...lockRecord };
                const db = await this.dbPromise;
                await db.transaction(async transaction => {
                  await recordFinalizedSecuritization(transaction, {
                    block: header,
                    extrinsicIndex,
                    lock,
                    origin: 'resecuritized',
                    ...payment,
                  });
                  if (isRemoved) {
                    await closeFinalizedSecuritization(transaction, {
                      ownerAccount: lock.ownerAccount,
                      lockId: lock.lockId,
                      block: header,
                      extrinsicIndex,
                    });
                    await transaction.bitcoinLocksTable.recordRemoval(updated, BitcoinLockStatus.Released, {
                      removalBlockNumber: header.blockNumber,
                      removalBlockHash: header.blockHash,
                      removalBlockTime: new Date(header.blockTime),
                      removalExtrinsicIndex: extrinsicIndex,
                      removalReason: 'released',
                    });
                  }
                });
                Object.assign(lockRecord, updated);
              }
              if (this.isTerminalLock(lockRecord)) return;

              // Phase 2: funding sync.
              if (hasNewOracleBitcoinBlockHeight) {
                await this.utxoTracking.updateFundingLastConfirmationCheck(lockRecord).catch(err => {
                  console.warn(
                    `[BitcoinLocks] Error updating funding confirmation check for utxo ${lockRecord.uuid}`,
                    err,
                  );
                });
              }
              await this.utxoTracking.observeMempoolFunding(lockRecord, currentApi).catch(err => {
                console.warn(`[BitcoinLocks] Error syncing funding signals for utxo ${lockRecord.uuid}`, err);
              });

              await this.releases.reconcileDepositReleases(lockRecord).catch(err => {
                console.warn(`[BitcoinLocks] Error reconciling deposit return for lock ${lockRecord.uuid}`, err);
              });

              // Phase 3: accepted funding release sync.
              await this.releases.reconcileLockRelease(lockRecord, hasNewOracleBitcoinBlockHeight).catch(err => {
                console.warn(`[BitcoinLocks] Error reconciling accepted release for utxo ${lockRecord.uuid}`, err);
              });
            },
            { skipActionAvailability: true },
          );
        })
        .filter(x => x !== undefined);
      if (hasNewOracleBitcoinBlockHeight) {
        await this.releases.syncDepositBitcoinProcessing(this.data.oracleBitcoinBlockHeight).catch(err => {
          console.warn('[BitcoinLocks] Error syncing deposit return processing', err);
        });
      }
      await Promise.all(promises);
      const hasRenewalStateEvent = runtimeEvents.some(({ event }) => {
        if (event.section !== 'bitcoinLocks') return false;
        if (event.method === 'BitcoinLockBurned') return !!this.locksByLockId[event.data.utxoId];
        if (
          event.method === 'BitcoinLockRolloverRequested' ||
          event.method === 'BitcoinLockRolloverAccepted' ||
          event.method === 'BitcoinLockRolloverCancelled' ||
          event.method === 'BitcoinLockRolloverExpired' ||
          event.method === 'BitcoinLockRolloverSettlementError' ||
          event.method === 'BitcoinLockRolledOver' ||
          event.method === 'BitcoinLockTerminated' ||
          event.method === 'BitcoinSpentAfterRelease'
        ) {
          return event.data.lockId !== undefined && !!this.locksByLockId[event.data.lockId];
        }
        return false;
      });
      if (
        !this.data.pendingRollovers ||
        hasRenewalStateEvent ||
        (hasNewOracleBitcoinBlockHeight && this.data.pendingRollovers.length > 0)
      ) {
        await this.refreshPendingRollovers(currentApi, currentBlock.blockNumber);
      }
      if (hasFissionRefreshEvent) {
        await Promise.all(
          this.events.emit('fissions:changed', { block: header, client: clientAt, currentClient: currentApi, events }),
        );
      }
      this.data.latestArgonBlock = {
        blockNumber: header.blockNumber,
        blockHash: header.blockHash,
      };
      if (hasBitcoinStateEvent || hasFissionStateEvent || hasNewOracleBitcoinBlockHeight) {
        this.publishFinancialRevision();
      }
      return true;
    } catch (error) {
      console.warn('[BitcoinLocks] Failed to process incoming Argon block, will retry on the next block', {
        blockNumber: header.blockNumber,
        blockHash: header.blockHash,
        error,
      });
      return false;
    }
  }

  private async refreshPendingRollovers(client: ArgonCurrentQueryClient, blockNumber: number): Promise<void> {
    const retainedRollovers = (this.data.pendingRollovers ?? []).filter(
      entry =>
        this.#failedCurrentLockIds.has(entry.lock.lockId) || this.#failedCurrentLockIds.has(entry.successor.lockId),
    );
    const unavailableLockIds = new Set(retainedRollovers.flatMap(entry => [entry.lock.lockId, entry.successor.lockId]));
    const lockIdsByVault = new Map<number, number[]>();
    for (const lock of this.getAllLocks({ includeHistoryRecoveryPending: true })) {
      if (lock.lockId === undefined || !this.isLockFunded(lock)) continue;
      if (this.#failedCurrentLockIds.has(lock.lockId) || unavailableLockIds.has(lock.lockId)) continue;
      const lockIds = lockIdsByVault.get(lock.vaultId) ?? [];
      lockIds.push(lock.lockId);
      lockIdsByVault.set(lock.vaultId, lockIds);
    }
    const rollovers = await Promise.all(
      [...lockIdsByVault].map(([vaultId, lockIds]) => BitcoinLock.getRollovers({ client, vaultId, lockIds })),
    );
    if (blockNumber < this.#pendingRolloversBlockNumber) return;
    this.#pendingRolloversBlockNumber = blockNumber;
    this.data.pendingRollovers = [...retainedRollovers, ...rollovers.flat()];
  }

  private async tryUpdateFundingUtxos(
    lock: IBitcoinLockRecord,
    apiClient: ArgonCurrentQueryClient,
    latestBitcoinLock?: IBitcoinLock,
  ): Promise<void> {
    if (this.#failedCurrentLockIds.has(lock.lockId!)) return;
    latestBitcoinLock ??= await BitcoinLock.get(apiClient, lock.lockId!);
    if (!latestBitcoinLock) return;

    await this.utxoTracking.syncFundingUtxos(lock, latestBitcoinLock);
  }

  private async updateLockingStatus(lock: IBitcoinLockRecord, finalizedApi: ArgonCurrentQueryClient): Promise<void> {
    const bitcoinLock = await BitcoinLock.get(finalizedApi, lock.lockId!);
    if (!bitcoinLock) {
      console.warn(`Lock with ID ${lock.lockId} not found`);
      return;
    }

    if (bitcoinLock.fundedSatoshis === 0n) return;

    await this.tryUpdateFundingUtxos(lock, finalizedApi, bitcoinLock);
  }

  public ensureBitcoinActionsAvailable(
    lock: Pick<IBitcoinLockRecord, 'uuid'> & Partial<Pick<IBitcoinLockRecord, 'status' | 'removalReason'>>,
    options: { allowOrphanRecovery?: boolean } = {},
  ): void {
    const current = this.getAllLocks({ includeHistoryRecoveryPending: true }).find(record => record.uuid === lock.uuid);
    if (current && this.isCurrentLockStateUnavailable(current))
      throw new Error('Bitcoin lock status could not be refreshed. Run Find Missing Data in your wallet to retry.');
    if (this.#historyRecoveryWaitersByUuid[lock.uuid] || this.isHistoryRecoveryPendingForLock(lock)) {
      throw new Error('Bitcoin history recovery is still in progress. Please wait for it to finish.');
    }
    const isSettled =
      !!lock.removalReason ||
      (lock.status != null && this.isTerminalLock({ status: lock.status, removalReason: lock.removalReason }));
    if (!options.allowOrphanRecovery && isSettled) {
      throw new Error('This Bitcoin lock is already settled.');
    }
  }

  private isHistoryRecoveryPendingForLock(
    lock: Pick<IBitcoinLockRecord, 'uuid'> & Partial<Pick<IBitcoinLockRecord, 'isHistoryRecoveryPending'>>,
  ): boolean {
    if (lock.isHistoryRecoveryPending) return true;

    const pendingLock = this.data?.pendingLocks?.find(record => record.uuid === lock.uuid);
    if (pendingLock?.isHistoryRecoveryPending) return true;

    return Object.values(this.data?.locksByLockId ?? {}).some(record => {
      return record.uuid === lock.uuid && !!record.isHistoryRecoveryPending;
    });
  }

  private waitForHistoryRecovery(lock: Pick<IBitcoinLockRecord, 'uuid'>): Promise<void> | undefined {
    const activeRecovery = this.#historyRecoveryWaitersByUuid[lock.uuid];
    if (activeRecovery) return activeRecovery.promise;
    if (!this.isHistoryRecoveryPendingForLock(lock)) return;

    this.#historyRecoveryWaitersByUuid[lock.uuid] ??= createDeferred<void>();
    return this.#historyRecoveryWaitersByUuid[lock.uuid].promise;
  }

  private resumeAfterHistoryRecovery(locks: IBitcoinLockRecord[], didPublish = true): void {
    for (const lock of locks) {
      const waiter = this.#historyRecoveryWaitersByUuid[lock.uuid];
      if (!waiter) continue;

      waiter.resolve();
      delete this.#historyRecoveryWaitersByUuid[lock.uuid];
    }
    if (!locks.length) return;

    if (didPublish) this.publishFinancialRevision();
    this.data.isReconciliationPending = true;
    void this.#blockQueue
      .add(async () => {
        try {
          const archiveClient = await getMainchainClient(true);
          await this.releases.syncOrphanCosignCounterSubscriptions(archiveClient);
        } catch (error) {
          console.warn('[BitcoinLocks] Unable to refresh orphan return counters after history recovery', error);
        }
        await this.reconcilePendingCurrentState();
      })
      .promise.catch(error =>
        console.warn('[BitcoinLocks] Unable to resume reconciliation after history recovery', error),
      );
  }

  public publishFinancialRevision(): void {
    if (this.data.readiness === 'ready') this.data.financialRevision += 1;
  }

  private async verifyRolloverPublication(
    transaction: Db,
    lockIds: readonly number[],
    lockBaselines: readonly IBitcoinLockRecord[],
  ): Promise<void> {
    for (const lockId of lockIds) {
      const baseline = lockBaselines.find(lock => lock.lockId === lockId);
      const current = await transaction.bitcoinLocksTable.getByLockId(lockId);
      if (
        JsonExt.stringify(baseline, undefined, { sortKeys: true }) !==
        JsonExt.stringify(current, undefined, { sortKeys: true })
      ) {
        throw new Error(`Bitcoin lock ${lockId} changed while preparing its renewal. Retry Find Missing Data.`);
      }
    }
  }

  private mergeRecoveredLock(
    current: IBitcoinLockRecord,
    recovered: IBitcoinLockRecord,
    asOfBlock: number,
  ): IBitcoinLockRecord {
    current.renewedFromLockId ??= recovered.renewedFromLockId;
    current.renewedAtArgonBlock ??= recovered.renewedAtArgonBlock;
    const createdAt = current.createdAt < recovered.createdAt ? current.createdAt : recovered.createdAt;
    const replayCoversRemoval = recovered.removalBlockNumber !== undefined && recovered.removalBlockNumber <= asOfBlock;
    const isUnfundedCancellation =
      current.status === BitcoinLockStatus.LockPendingFunding &&
      current.fundedSatoshis === 0n &&
      recovered.status === BitcoinLockStatus.Released &&
      recovered.removalReason === 'released' &&
      replayCoversRemoval;
    if (isUnfundedCancellation) {
      current.status = BitcoinLockStatus.Released;
      current.removalReason = 'released';
    }

    const hasCompleteBasis =
      recovered.microgonsAtTargetPerBtc !== undefined &&
      recovered.securitizationCoverageMicrogons !== undefined &&
      recovered.securitizationTick !== undefined;
    const replayCoversRetirement =
      this.isTerminalLock(current) && this.isTerminalLock(recovered) && replayCoversRemoval;
    const basisIsAtLeastAsRecent =
      (recovered.securitizationTick ?? -1) >= (current.securitizationTick ?? -1) &&
      (recovered.removalBlockNumber ?? -1) >= (current.removalBlockNumber ?? -1);

    // Current active Locks own their basis. A complete terminal replay can repair an older retired basis.
    if (hasCompleteBasis && replayCoversRetirement && basisIsAtLeastAsRecent) {
      Object.assign(current, {
        securitizedSatoshis: recovered.securitizedSatoshis,
        microgonsAtTargetPerBtc: recovered.microgonsAtTargetPerBtc,
        securitizationCoverageMicrogons: recovered.securitizationCoverageMicrogons,
        securitizationTick: recovered.securitizationTick,
      });
    }
    if (recovered.removalReason === 'expired') current.removalReason ??= 'expired';
    assignIfUnset(current, recovered, [
      'removalBlockNumber',
      'removalBlockHash',
      'removalBlockTime',
      'removalExtrinsicIndex',
      'btcPriceAtRemovalMicrogons',
    ]);
    if (!current.createdAtArgonBlock) current.createdAtArgonBlock = recovered.createdAtArgonBlock;
    current.createdAt = createdAt;
    return current;
  }

  private publishRecoveredLock(recovered: IBitcoinLockRecord, asOfBlock: number): IBitcoinLockRecord {
    const lockId = recovered.lockId;
    if (lockId === undefined) return recovered;

    const current = this.data.locksByLockId[lockId];
    if (current) {
      const activeRelease = this.releases.getActiveForLock(current);
      if (activeRelease?.status === BitcoinReleaseStatus.Complete) {
        current.activeReleaseId = undefined;
        current.status = recovered.status;
      }
      return this.mergeRecoveredLock(current, recovered, asOfBlock);
    }

    const pendingIndex = this.data.pendingLocks.findIndex(lock => lock.uuid === recovered.uuid);
    if (pendingIndex >= 0) {
      const pending = this.data.pendingLocks.splice(pendingIndex, 1)[0];
      this.mergeRecoveredLock(pending, recovered, asOfBlock);
      pending.lockId = lockId;
      this.data.locksByLockId[lockId] = pending;
      return pending;
    }

    this.data.locksByLockId[lockId] = recovered;
    return recovered;
  }

  private readLockStatusDetails(
    lock: IBitcoinLockRecord,
    lockProcessingDetails: IBitcoinLockProcessingDetails,
  ): IBitcoinLockSummary['statusDetails'] {
    const hasObservedFundingSignal = this.hasObservedFundingSignal(lock);

    return {
      hasObservedFundingSignal,
      showReadyForBitcoin:
        !this.isTerminalLock(lock) && !hasObservedFundingSignal && lockProcessingDetails.confirmations < 0,
      isFundingSeenInMempoolOnly: hasObservedFundingSignal && lockProcessingDetails.confirmations < 0,
    };
  }

  public static getFeeRates(network: BitcoinNetwork) {
    const mempool = new BitcoinMempool(ESPLORA_HOST);
    return mempool.getFeeRates(network);
  }

  public static formatP2wshAddress(scriptHex: string, network: BitcoinNetwork): string {
    try {
      return p2wshScriptHexToAddress(scriptHex, network);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid address: ${scriptHex}. Ensure it is a valid hex address. ${message}`);
    }
  }

  public static formatAddressBytes(scriptHex: string, network: BitcoinNetwork): string {
    try {
      const decoded = OutScript.decode(hexToU8a(scriptHex));
      return Address(getScureNetwork(network)).encode(decoded);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid address: ${scriptHex}. Ensure it is a valid hex address. ${message}`);
    }
  }
}
