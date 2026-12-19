import { u8aToHex } from '@argonprotocol/mainchain';
import {
  type ArgonApi,
  type ArgonQueryClient,
  bigIntMax,
  bigIntMin,
  type BlockWatch,
  type Currency,
  type IBlockHeaderInfo,
  BitcoinLock,
  type IBitcoinLock,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import {
  BitcoinLocksTable,
  BitcoinLockStatus,
  toBitcoinLockScriptDetails,
  type IBitcoinLockRecord,
} from '../db/BitcoinLocksTable.ts';
import type { HistoricalEvent } from '@argonprotocol/runtime-client/events';
import { BitcoinUtxoSpendStatus, BitcoinUtxoStatus, type IBitcoinUtxoRecord } from '../db/BitcoinUtxosTable.ts';
import {
  BitcoinReleaseKind,
  BitcoinReleaseStatus,
  type IBitcoinReleaseRecord,
} from '../../interfaces/IBitcoinReleaseRecord.ts';
import type BitcoinReleases from '../BitcoinReleases.ts';
import type BitcoinUtxoTracking from '../BitcoinUtxoTracking.ts';
import type { deriveBitcoinLockHdKey, WalletKeys } from '../WalletKeys.ts';
import type { Db } from '../Db.ts';
import type { IBitcoinRequestLockMetadata } from '../BitcoinLocks.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import {
  bitcoinRecoveryEventPolicies,
  BitcoinHistoryUtxoState,
  createHistoricalBitcoinLockRecord,
  type BitcoinHistoryReplayLockScope,
  type BitcoinHistoryReplaySession,
  type IHistoricalBitcoinLiquidClose,
  type IHistoricalBitcoinLockRecord,
} from './BitcoinLockReplay.ts';
import { bitcoinGuaranteeLockAt, reconcileSecuritizationTerms } from '../BitcoinSecuritizationTerms.ts';
import { assignIfUnset } from '../Utils.ts';
import {
  getHistoricalBitcoinFundingUtxos,
  getHistoricalBitcoinLock,
  getHistoricalBitcoinLockGuarantee,
  getHistoricalBitcoinPendingMints,
  getHistoricalBitcoinReleaseRequest,
  readBitcoinReleaseChange,
  toBitcoinLockDetails,
  type IHistoricalBitcoinLock,
} from './BitcoinLockHistory.ts';
import type { IBitcoinSecuritizationTerm } from '../../interfaces/IBitcoinSecuritizationTerm.ts';
import type { IBitcoinFissionRecord } from '../../interfaces/IBitcoinFissionRecord.ts';

export interface IBitcoinHistoryReplayUnit {
  lockId: number;
  lock?: IBitcoinLockRecord;
  utxos: IBitcoinUtxoRecord[];
  releases: IBitcoinReleaseRecord[];
  fissions: IBitcoinFissionRecord[];
  hdKeys: Parameters<Db['walletHdKeysTable']['upsert']>[0][];
  securitizationTerms: IBitcoinSecuritizationTerm[];
}

export class BitcoinLockRecovery {
  private readonly walletKeys: WalletKeys;
  private readonly blockWatch: BlockWatch;
  private readonly currency: Pick<Currency, 'fetchMainchainRatesAtBlock' | 'fetchPriceIndex'>;
  private readonly getLocksByLockId: () => Record<number, IBitcoinLockRecord>;
  private readonly getPendingLocks: () => IBitcoinLockRecord[];
  private readonly getUnloadedCurrentLockIds: () => ReadonlySet<number>;
  private readonly waitForLockIdle: (lock: IBitcoinLockRecord, alreadyOwnsQueue?: boolean) => Promise<void>;
  private readonly onHistoryRecoveryComplete: (locks: IBitcoinLockRecord[], didPublish: boolean) => void;
  private readonly utxoTracking: BitcoinUtxoTracking;
  private readonly releases: BitcoinReleases;
  private readonly dbPromise: Promise<Db>;
  private historyReplay?: BitcoinHistoryReplaySession;
  private readonly historyRecoveryPendingLockIds = new Set<number>();
  private readonly historyRecoveryPendingUuids = new Set<string>();
  private readonly insertPending: (
    details: Pick<IBitcoinLockRecord, 'uuid' | 'securitizedSatoshis' | 'vaultId' | 'hdPath'>,
  ) => Promise<IBitcoinLockRecord>;
  private readonly getTable: () => Promise<BitcoinLocksTable>;
  private readonly findDerivedPubkeyForOwner: (
    vaultId: number,
    ownerPubkey: IBitcoinLock['ownerPubkey'],
  ) => Promise<Awaited<ReturnType<typeof deriveBitcoinLockHdKey>> | undefined>;
  private readonly getBitcoinNetwork: () => string;
  private readonly trackDerivedBitcoinLockKey: (
    vaultId: number,
    derivedPubkey: Awaited<ReturnType<typeof deriveBitcoinLockHdKey>>,
  ) => Promise<void>;

  constructor(args: {
    walletKeys: WalletKeys;
    blockWatch: BlockWatch;
    currency: Pick<Currency, 'fetchMainchainRatesAtBlock' | 'fetchPriceIndex'>;
    getLocksByLockId: BitcoinLockRecovery['getLocksByLockId'];
    getPendingLocks: BitcoinLockRecovery['getPendingLocks'];
    getUnloadedCurrentLockIds: BitcoinLockRecovery['getUnloadedCurrentLockIds'];
    waitForLockIdle: BitcoinLockRecovery['waitForLockIdle'];
    onHistoryRecoveryComplete: BitcoinLockRecovery['onHistoryRecoveryComplete'];
    utxoTracking: BitcoinLockRecovery['utxoTracking'];
    releases: BitcoinLockRecovery['releases'];
    dbPromise: Promise<Db>;
    insertPending: BitcoinLockRecovery['insertPending'];
    getTable: () => Promise<BitcoinLocksTable>;
    findDerivedPubkeyForOwner: BitcoinLockRecovery['findDerivedPubkeyForOwner'];
    getBitcoinNetwork: BitcoinLockRecovery['getBitcoinNetwork'];
    trackDerivedBitcoinLockKey: BitcoinLockRecovery['trackDerivedBitcoinLockKey'];
  }) {
    this.walletKeys = args.walletKeys;
    this.blockWatch = args.blockWatch;
    this.currency = args.currency;
    this.getLocksByLockId = args.getLocksByLockId;
    this.getPendingLocks = args.getPendingLocks;
    this.getUnloadedCurrentLockIds = args.getUnloadedCurrentLockIds;
    this.waitForLockIdle = args.waitForLockIdle;
    this.onHistoryRecoveryComplete = args.onHistoryRecoveryComplete;
    this.utxoTracking = args.utxoTracking;
    this.releases = args.releases;
    this.dbPromise = args.dbPromise;
    this.insertPending = args.insertPending;
    this.getTable = args.getTable;
    this.findDerivedPubkeyForOwner = args.findDerivedPubkeyForOwner;
    this.getBitcoinNetwork = args.getBitcoinNetwork;
    this.trackDerivedBitcoinLockKey = args.trackDerivedBitcoinLockKey;
  }

  public get hasPendingHistoryRecovery(): boolean {
    return (
      this.historyReplay !== undefined ||
      [...Object.values(this.locksByLockId), ...this.pendingLocks].some(lock => lock.isHistoryRecoveryPending)
    );
  }

  public async beginHistoryReplay({
    lockScope = 'encountered',
    purpose = 'operational-repair',
    ownedVaultId,
  }: {
    lockScope?: BitcoinHistoryReplayLockScope;
    purpose?: BitcoinHistoryReplaySession['purpose'];
    ownedVaultId?: number;
  } = {}): Promise<void> {
    if (this.historyReplay) throw new Error('Bitcoin lock history replay is already running');
    const existingSecuritizationTerms =
      lockScope === 'all'
        ? []
        : await this.dbPromise.then(
            async db =>
              (await db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(this.walletKeys.defaultArgonAddress))
                ?.terms ?? [],
          );
    const securitizationTermsByLockId = new Map<number, IBitcoinSecuritizationTerm[]>();
    for (const term of existingSecuritizationTerms) {
      const terms = securitizationTermsByLockId.get(term.lockId) ?? [];
      terms.push(term);
      securitizationTermsByLockId.set(term.lockId, terms);
    }

    this.historyReplay = {
      purpose,
      ownedVaultId,
      activeLockIds: new Set([
        ...Object.values(this.locksByLockId).flatMap(lock =>
          lock.lockId !== undefined && !this.isRetiredHistoryRecord(lock) ? [lock.lockId] : [],
        ),
        ...this.getUnloadedCurrentLockIds(),
      ]),
      lockIdByHistoricalUtxoId: new Map(),
      locksByLockId: {},
      utxos: new BitcoinHistoryUtxoState(),
      releasesById: {},
      historicalLiquidCloseByUtxoId: new Map(),
      lockScope,
      hdKeys: new Map(),
      dirtyLockIds: new Set(),
      failedLockIds: new Set(),
      hasUnscopedFailure: false,
      recoveredThroughBlock: 0,
      securitizationTermsByLockId,
    };

    if (lockScope !== 'all') {
      const db = await this.dbPromise;
      const migratedFissions = await db.bitcoinFissionsTable.fetchAll(this.walletKeys.defaultArgonAddress);
      for (const fission of migratedFissions) {
        if (fission.origin !== 'lock-migration' || fission.closedAtArgonBlock !== undefined) continue;
        const lock = this.locksByLockId[fission.lockId];
        if (!lock) continue;

        const recovered = createHistoricalBitcoinLockRecord(lock);
        recovered.utxoId = fission.fissionId;
        recovered.satoshis = fission.satoshis;
        recovered.migratedFissionSatoshis = fission.satoshis;
        recovered.ratchets = fission.ratchets
          .filter(ratchet => ratchet.source === 'lock')
          .map(ratchet => ({
            mintAmount: ratchet.amountMinted,
            mintPending: ratchet.mintPending,
            liquidityPromised: ratchet.liquidityPromised,
            lockedTargetPrice: ratchet.microgonsAtTargetPerBtc,
            securityFee: ratchet.securityFee ?? 0n,
            securityFeeCoupon: ratchet.securityFeeCoupon,
            txFee: ratchet.txFee,
            burned: ratchet.amountBurned,
            blockHeight: ratchet.blockNumber,
            tick: ratchet.tick,
            blockHash: ratchet.blockHash,
            blockTime: ratchet.blockTime,
            extrinsicIndex: ratchet.extrinsicIndex,
            oracleBitcoinBlockHeight: 0,
          }));
        const lastLockRatchet = recovered.ratchets.at(-1);
        if (!lastLockRatchet) continue;
        recovered.lockedTargetPrice = lastLockRatchet.lockedTargetPrice;
        recovered.liquidityPromised =
          lastLockRatchet.liquidityPromised ??
          recovered.ratchets.reduce((liquidity, ratchet) => liquidity + ratchet.mintAmount - ratchet.burned, 0n);
        this.historyReplay.lockIdByHistoricalUtxoId.set(fission.fissionId, fission.lockId);
        this.historyReplay.locksByLockId[fission.lockId] = recovered;
      }
    }

    for (const lock of [...Object.values(this.locksByLockId), ...this.pendingLocks]) {
      if (!lock.isHistoryRecoveryPending) continue;

      this.historyRecoveryPendingUuids.add(lock.uuid);
      if (lock.lockId !== undefined) {
        this.historyRecoveryPendingLockIds.add(lock.lockId);
        const hasHistoricalId = [...this.historyReplay.lockIdByHistoricalUtxoId.values()].includes(lock.lockId);
        if (!hasHistoricalId) this.historyReplay.lockIdByHistoricalUtxoId.set(lock.lockId, lock.lockId);
      }
    }

    if (lockScope !== 'all') return;

    for (const lock of Object.values(this.locksByLockId)) {
      await this.prepareHistoryRecoveryLock(lock);
    }
  }

  public markHistoryReplayFailure(): void {
    const replay = this.historyReplay;
    if (!replay) return;

    const lockId =
      replay.currentHistoricalUtxoId === undefined
        ? undefined
        : replay.lockIdByHistoricalUtxoId.get(replay.currentHistoricalUtxoId);
    if (lockId === undefined) replay.hasUnscopedFailure = true;
    else replay.failedLockIds.add(lockId);
    replay.currentHistoricalUtxoId = undefined;
  }

  public async prepareHistoryReplay(): Promise<{
    records: IHistoricalBitcoinLockRecord[];
    unitLockIds: Set<number>;
    failuresByLockId: Map<number, string>;
    hasUnscopedFailure: boolean;
    lockIdByHistoricalUtxoId: ReadonlyMap<number, number>;
    historicalLiquidCloseByUtxoId: ReadonlyMap<number, IHistoricalBitcoinLiquidClose>;
  }> {
    const replay = this.historyReplay;
    if (!replay) {
      return {
        records: [],
        unitLockIds: new Set(),
        failuresByLockId: new Map(),
        hasUnscopedFailure: false,
        lockIdByHistoricalUtxoId: new Map(),
        historicalLiquidCloseByUtxoId: new Map(),
      };
    }

    const locks = [...replay.dirtyLockIds]
      .map(lockId => replay.locksByLockId[lockId])
      .filter((lock): lock is IHistoricalBitcoinLockRecord => Boolean(lock));
    const failuresByLockId = new Map<number, string>(
      [...replay.failedLockIds].map(lockId => [lockId, `Bitcoin lock ${lockId} history recovery failed`] as const),
    );

    for (const [lockId, recovered] of Object.entries(replay.locksByLockId).map(
      ([id, lock]) => [Number(id), lock] as const,
    )) {
      if (replay.failedLockIds.has(lockId)) continue;
      if (recovered.status !== BitcoinLockStatus.Releasing) continue;
      const fundingUtxos = recovered.fundingUtxoIds.flatMap(id => {
        const utxo = replay.utxos.getById(id) ?? this.utxoTracking.getUtxoRecordById(id);
        return utxo ? [utxo] : [];
      });
      const release = recovered.activeReleaseId
        ? (replay.releasesById[recovered.activeReleaseId] ?? this.releases.getById(recovered.activeReleaseId))
        : undefined;
      if (!fundingUtxos.length || !release) continue;
      if (release.changeSatoshis > 0n) continue;

      try {
        const observed = await this.releases.findBitcoinTransaction({
          lock: this.toDurableRecord(recovered, lockId),
          release,
          fundingUtxos,
        });
        if (!observed) continue;
        Object.assign(release, observed);
        if (observed.bitcoinConfirmedHeight === undefined) {
          release.status = BitcoinReleaseStatus.ConfirmingOnBitcoin;
          continue;
        }

        for (const fundingUtxo of fundingUtxos) {
          fundingUtxo.spendStatus = BitcoinUtxoSpendStatus.Spent;
          fundingUtxo.activeReleaseId = undefined;
          fundingUtxo.spentByReleaseId = release.id;
        }
        Object.assign(release, {
          status: BitcoinReleaseStatus.Complete,
          statusError: undefined,
        });
        replay.releasesById[release.id] = release;
        recovered.status = BitcoinLockStatus.Released;
        recovered.activeReleaseId = undefined;
        if (recovered.removalBlockNumber) recovered.removalReason ??= 'released';
      } catch (error) {
        console.warn(`Unable to check recovered Bitcoin release ${recovered.utxoId}; leaving it retryable`, error);
      }
    }

    const removalBlocks = new Map<string, Promise<IBlockHeaderInfo>>();
    const records = await Promise.all(
      locks.map(async lock => {
        if (
          lock.removalBlockNumber == null ||
          lock.removalTick != null ||
          (lock.removalReason !== 'released' && lock.removalReason !== 'spent' && lock.removalReason !== 'expired') ||
          !lock.ratchets.some(ratchet => ratchet.mintAmount > 0n)
        ) {
          return lock;
        }

        const blockReference = lock.removalBlockHash
          ? { blockNumber: lock.removalBlockNumber, blockHash: lock.removalBlockHash }
          : lock.removalBlockNumber;
        const blockKey = `${lock.removalBlockNumber}:${lock.removalBlockHash ?? ''}`;
        let blockPromise = removalBlocks.get(blockKey);
        if (!blockPromise) {
          blockPromise = this.blockWatch.withBackgroundArchiveRead(() => this.blockWatch.getHeader(blockReference));
          removalBlocks.set(blockKey, blockPromise);
        }
        return { ...lock, removalTick: (await blockPromise).tick };
      }),
    );

    const preparedRecords = records.filter(lock => {
      const lockId = replay.lockIdByHistoricalUtxoId.get(lock.utxoId);
      return lockId !== undefined && !replay.failedLockIds.has(lockId);
    });
    const latestRecoveredReleaseByLockId = new Map<number, IBitcoinReleaseRecord>();
    for (const release of Object.values(replay.releasesById)) {
      if (release.kind !== BitcoinReleaseKind.Lock || release.lockId === undefined) continue;
      const latest = latestRecoveredReleaseByLockId.get(release.lockId);
      if (!latest || release.createdAt > latest.createdAt) latestRecoveredReleaseByLockId.set(release.lockId, release);
    }

    for (const lock of preparedRecords) {
      if (!lock.removalReason) continue;

      const close = replay.historicalLiquidCloseByUtxoId.get(lock.utxoId);
      if (close?.closeTxFee !== undefined) continue;

      const lockId = replay.lockIdByHistoricalUtxoId.get(lock.utxoId)!;
      const recoveredFee = latestRecoveredReleaseByLockId.get(lockId)?.argonTxFeeMicrogons;
      const transactionFee =
        recoveredFee ?? this.releases.getLatestForLock(this.toDurableRecord(lock, lockId))?.argonTxFeeMicrogons;
      if (transactionFee !== undefined) {
        replay.historicalLiquidCloseByUtxoId.set(lock.utxoId, { ...close, closeTxFee: transactionFee });
      }
    }

    return {
      records: records.filter(lock => replay.lockIdByHistoricalUtxoId.has(lock.utxoId)),
      unitLockIds: new Set([
        ...replay.dirtyLockIds,
        ...replay.utxos.records.map(utxo => utxo.lockId),
        ...Object.values(replay.releasesById).map(release => release.lockId),
      ]),
      failuresByLockId,
      hasUnscopedFailure: replay.hasUnscopedFailure,
      lockIdByHistoricalUtxoId: replay.lockIdByHistoricalUtxoId,
      historicalLiquidCloseByUtxoId: replay.historicalLiquidCloseByUtxoId,
    };
  }

  public prepareHistoryReplayUnit(
    lockId: number,
    fissions: IBitcoinFissionRecord[] = [],
  ): IBitcoinHistoryReplayUnit | undefined {
    const replay = this.historyReplay;
    if (!replay) return;

    const recovered = replay.locksByLockId[lockId];
    return {
      lockId,
      lock: recovered
        ? { ...this.toDurableRecord(recovered, lockId), fundingUtxoIds: [...recovered.fundingUtxoIds] }
        : undefined,
      utxos: replay.utxos.getForLock(lockId).map(utxo => ({ ...utxo })),
      releases: Object.values(replay.releasesById)
        .filter(release => release.lockId === lockId)
        .map(release => ({
          ...release,
          inputUtxoIds: [...release.inputUtxoIds],
          vaultSignatures: [...release.vaultSignatures],
        })),
      fissions: fissions.map(fission => ({
        ...fission,
        ratchets: fission.ratchets.map(ratchet => ({ ...ratchet })),
      })),
      hdKeys: recovered ? [...replay.hdKeys.values()].filter(hdKey => hdKey.hdPath === recovered.hdPath) : [],
      securitizationTerms: (replay.securitizationTermsByLockId.get(lockId) ?? []).map(term => ({ ...term })),
    };
  }

  public async finishHistoryReplay(failedLockIds: ReadonlySet<number>): Promise<void> {
    const replay = this.historyReplay;
    if (!replay) return;

    const table = await this.getTable();
    const lockScope = replay.lockScope;
    const failedLockUuids = new Set<string>();
    const errors: string[] = [];
    for (const utxoId of failedLockIds) {
      const failedLock = replay.locksByLockId[utxoId] ?? this.locksByLockId[utxoId];
      if (failedLock) failedLockUuids.add(failedLock.uuid);
    }
    const completedLocks: IBitcoinLockRecord[] = [];

    const orphanLifecycleLockIds = new Set(this.releases.getActiveDepositReleases().map(release => release.lockId));
    for (const uuid of [...this.historyRecoveryPendingUuids]) {
      if (failedLockUuids.has(uuid)) continue;

      const liveLock =
        Object.values(this.locksByLockId).find(lock => lock.uuid === uuid) ??
        this.pendingLocks.find(lock => lock.uuid === uuid);
      if (!liveLock) continue;

      const lockId = liveLock.lockId;
      const isUnresolvedHistoricalLock =
        lockScope === 'all' &&
        lockId !== undefined &&
        !this.isRetiredHistoryRecord(liveLock) &&
        !replay.activeLockIds.has(lockId);
      if (isUnresolvedHistoricalLock) {
        const hasLiveReleaseState = !!this.releases.getActiveForLock(liveLock);
        const hasOrphanRecoveryState = orphanLifecycleLockIds.has(lockId);
        if (!hasLiveReleaseState && !hasOrphanRecoveryState) continue;
      }

      try {
        await table.setHistoryRecoveryPending(uuid, false);
      } catch (error) {
        failedLockUuids.add(uuid);
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`Bitcoin lock ${lockId ?? uuid}: ${message}`);
        console.warn(`Unable to finish recovered Bitcoin lock ${lockId ?? uuid}; leaving it retryable`, error);
        continue;
      }
      const pendingIndex = this.pendingLocks.findIndex(pending => pending.uuid === liveLock.uuid);
      if (liveLock.lockId !== undefined && pendingIndex >= 0) this.pendingLocks.splice(pendingIndex, 1);
      delete liveLock.isHistoryRecoveryPending;
      if (liveLock.lockId !== undefined) this.historyRecoveryPendingLockIds.delete(liveLock.lockId);
      this.historyRecoveryPendingUuids.delete(uuid);
      completedLocks.push(liveLock);
    }
    this.historyReplay = undefined;
    const reconciliationLocksByUuid = new Map(completedLocks.map(lock => [lock.uuid, lock]));
    for (const lockId of orphanLifecycleLockIds) {
      const lock = this.locksByLockId[lockId];
      if (lock) reconciliationLocksByUuid.set(lock.uuid, lock);
    }
    this.onHistoryRecoveryComplete([...reconciliationLocksByUuid.values()], false);
    if (errors.length) throw new Error(errors.join(' '));
  }

  public async cancelHistoryReplay(): Promise<void> {
    const replay = this.historyReplay;
    this.historyReplay = undefined;
    if (replay?.purpose === 'operational-repair') {
      const liveLocks = Object.keys(replay.locksByLockId).flatMap(lockId => {
        const lock = this.locksByLockId[Number(lockId)];
        return lock ? [lock] : [];
      });
      this.onHistoryRecoveryComplete(liveLocks, false);
    }
  }

  public async recoverBlock(
    block: IBlockHeaderInfo,
    rawEventRecords: readonly BitcoinRecoveryEventRecord[],
    options: { lockQueueOwnerUuid?: string } = {},
  ): Promise<void> {
    const replay = this.historyReplay;
    if (!replay) throw new Error('Bitcoin lock history replay has not started');
    replay.currentHistoricalUtxoId = undefined;
    replay.recoveredThroughBlock = Math.max(replay.recoveredThroughBlock, block.blockNumber);

    const eventRecords = rawEventRecords as readonly NamedBitcoinRecoveryEventRecord[];
    const api = await this.blockWatch.getApi(block);
    const table = await this.getTable();
    for (let eventIndex = 0; eventIndex < eventRecords.length; eventIndex += 1) {
      replay.currentHistoricalUtxoId = undefined;

      const { event } = eventRecords[eventIndex];
      const isBitcoinMint = event.section === 'mint' && event.method === 'BitcoinMint';
      if (isBitcoinMint && event.data.fissionId !== undefined) continue;

      const isBitcoinUtxoVerified = event.section === 'bitcoinUtxos' && event.method === 'UtxoVerified';
      const isBitcoinUtxoDetected = event.section === 'bitcoinUtxos' && event.method === 'UtxoDetected';
      const isBitcoinUtxoUnwatched = event.section === 'bitcoinUtxos' && event.method === 'UtxoUnwatched';
      if (
        event.section !== 'bitcoinLocks' &&
        !isBitcoinMint &&
        !isBitcoinUtxoVerified &&
        !isBitcoinUtxoDetected &&
        !isBitcoinUtxoUnwatched
      ) {
        continue;
      }
      const bitcoinLockPolicy =
        event.section === 'bitcoinLocks' ? bitcoinRecoveryEventPolicies[event.method] : undefined;
      const isUnknownBitcoinLockEvent = event.section === 'bitcoinLocks' && !bitcoinLockPolicy;
      if (bitcoinLockPolicy === 'ignore' || bitcoinLockPolicy === 'preserve') continue;

      if (event.section === 'bitcoinLocks' && event.method === 'BitcoinLockRolledOver') {
        const { lockId, successorLockId, utxoRef } = event.data;
        replay.currentHistoricalUtxoId = lockId;
        const parent = await this.blockWatch.getApi({
          blockNumber: block.blockNumber - 1,
          blockHash: block.parentHash,
        });
        const sourceBefore = await getHistoricalBitcoinLock(parent, lockId);
        if (!sourceBefore || sourceBefore.ownerAccount !== this.walletKeys.defaultArgonAddress) continue;
        let source = this.getRecoveryLock(lockId);
        if (!source)
          source = await this.recoverLock({
            lock: sourceBefore,
            createdAtArgonBlockHeight: sourceBefore.createdAtArgonBlock,
          });
        let successor = await getHistoricalBitcoinLock(api, successorLockId);
        let funding = await getHistoricalBitcoinFundingUtxos(api, successorLockId, successor?.fundedSatoshis ?? 0n);
        if (!successor) {
          const receive = await getHistoricalBitcoinLock(parent, successorLockId);
          const settlement = await parent.query.bitcoinLocks.pendingLockRolloverSettlements(lockId);
          if (!receive || !settlement)
            throw new Error(`Bitcoin lock ${successorLockId} settlement history is unavailable.`);
          const guarantee = sourceBefore.cosignerGuarantee;
          if (!guarantee) throw new Error(`Bitcoin lock ${lockId} guarantee history is unavailable.`);
          const securitizedSatoshis = bigIntMin(
            settlement.satoshis - (sourceBefore.fissionedSatoshis ?? 0n),
            guarantee.basis.satoshis,
          );
          let securitizationCoverageMicrogons = 0n;
          if (guarantee.basis.satoshis > 0n)
            securitizationCoverageMicrogons =
              (guarantee.guaranteedMicrogons * securitizedSatoshis) / guarantee.basis.satoshis;
          successor = {
            ...sourceBefore,
            ...toBitcoinLockScriptDetails(toBitcoinLockDetails(receive)),
            utxoId: successorLockId,
            createdAtArgonBlock: receive.createdAtArgonBlock,
            fundedSatoshis: settlement.satoshis,
            securitizedSatoshis,
            securitizationCoverageMicrogons,
          };
          funding = [{ utxoRef: { txid: utxoRef.txid, vout: utxoRef.outputIndex }, satoshis: settlement.satoshis }];
        }
        const renewed = await this.recoverLock({
          lock: successor,
          createdAtArgonBlockHeight: successor.createdAtArgonBlock,
          renewedFromLockId: lockId,
          renewedAtArgonBlock: block.blockNumber,
        });
        await this.syncRecoveredFundingUtxos(renewed, funding, new Date(block.blockTime));
        const consumed = await getHistoricalBitcoinFundingUtxos(parent, lockId, sourceBefore.fundedSatoshis);
        for (const input of consumed) {
          const record = await this.upsertRecoveredUtxo(source, {
            txid: input.utxoRef.txid,
            vout: input.utxoRef.vout,
            satoshis: input.satoshis,
          });
          record.status = BitcoinUtxoStatus.FundingUtxo;
          record.spendStatus = BitcoinUtxoSpendStatus.Spent;
          record.isDepositAcknowledged = true;
        }
        const after = await getHistoricalBitcoinLock(api, lockId);
        if (after) this.applyHistoricalLockSnapshot(source, after);
        source.fissionedSatoshis = after?.fissionedSatoshis ?? 0n;
        await this.syncRecoveredFundingUtxos(
          source,
          await getHistoricalBitcoinFundingUtxos(api, lockId, after?.fundedSatoshis ?? 0n),
          new Date(block.blockTime),
        );
        this.applyRecoveredRecord(source);
        this.applyRecoveredRecord(renewed);
        continue;
      }

      const utxoId = this.readUtxoId(event);
      if (isBitcoinMint && utxoId === undefined) {
        if (event.section !== 'mint' || event.method !== 'BitcoinMint') continue;
        if (event.data.accountId !== this.walletKeys.defaultArgonAddress) continue;

        const candidateHistoricalUtxoIds = [...replay.lockIdByHistoricalUtxoId]
          .filter(([, lockId]) => replay.lockScope !== 'pending' || this.historyRecoveryPendingLockIds.has(lockId))
          .map(([historicalUtxoId]) => historicalUtxoId);
        for (const historicalUtxoId of candidateHistoricalUtxoIds) {
          replay.currentHistoricalUtxoId = historicalUtxoId;
          const record = this.getRecoveryLock(historicalUtxoId);
          if (record) await this.reconcilePendingMint(record, api, options.lockQueueOwnerUuid);
        }
        continue;
      }
      if (utxoId === undefined) continue;
      replay.currentHistoricalUtxoId = utxoId;
      let lockId = this.getCanonicalLockId(utxoId);
      let eventAccountId: string | undefined;
      if (event.section === 'mint' && event.method === 'BitcoinMint') {
        eventAccountId = event.data.accountId;
      } else if (
        event.section === 'bitcoinLocks' &&
        (event.method === 'BitcoinLockCreated' ||
          event.method === 'BitcoinLockResecuritized' ||
          event.method === 'BitcoinLockGuaranteeSet' ||
          event.method === 'BitcoinLockRatcheted' ||
          event.method === 'SecuritizationIncreased' ||
          event.method === 'UtxoFundedFromCandidate')
      ) {
        eventAccountId = event.data.accountId;
      }
      if (eventAccountId !== undefined && eventAccountId !== this.walletKeys.defaultArgonAddress) continue;
      if (
        replay.lockScope === 'pending' &&
        !this.historyRecoveryPendingLockIds.has(lockId) &&
        !(event.section === 'bitcoinLocks' && event.method === 'BitcoinLockCreated')
      ) {
        continue;
      }

      let liveRecord = this.locksByLockId[lockId];
      if (liveRecord) await this.prepareHistoryRecoveryLock(liveRecord, options.lockQueueOwnerUuid);

      if (event.section === 'bitcoinLocks' && event.method === 'BitcoinLockCreated') {
        const chainLock = await getHistoricalBitcoinLock(api, utxoId);
        if (!chainLock) throw new Error(`Bitcoin lock ${utxoId} is unavailable at its creation block`);
        lockId = this.resolveHistoricalLockId(chainLock);
        liveRecord = this.locksByLockId[lockId];
        if (liveRecord) await this.prepareHistoryRecoveryLock(liveRecord, options.lockQueueOwnerUuid);
        if (replay.lockScope === 'pending' && !this.historyRecoveryPendingLockIds.has(lockId)) continue;
        const securityFeeCoupon = await this.getEventTimeSecurityFeeCoupon({
          api,
          records: eventRecords,
          eventIndex,
          vaultId: event.data.vaultId,
          grossFee: chainLock.securityFees,
          recordedCoupon: chainLock.couponFeesPaid,
        });
        const recoveredChainLock = {
          ...chainLock,
          couponFeesPaid: securityFeeCoupon,
          createdAtArgonBlock: chainLock.createdAtArgonBlock || block.blockNumber,
        };
        let netSecurityFee: bigint | undefined;
        if (event.data.lockId !== undefined) {
          const extrinsicEvents = this.getExtrinsicEvents(eventRecords, eventIndex);
          netSecurityFee =
            BitcoinLock.readLockGuaranteePayment(extrinsicEvents, utxoId, chainLock.ownerAccount)?.netSecurityFee ?? 0n;
        }
        this.recordSecuritizationTerm(block, eventRecords[eventIndex], recoveredChainLock, 'created', netSecurityFee);
        const creationLiquidity = event.data.liquidityPromised ?? 0n;
        const creationTargetPrice =
          event.data.lockedTargetPrice ??
          event.data.lockedMarketRate ??
          event.data.peggedPrice ??
          event.data.lockPrice ??
          0n;
        const transactionFee = this.readTransactionFee(eventRecords, eventIndex);
        const phase = eventRecords[eventIndex].phase;
        const extrinsicIndex = phase.type === 'ApplyExtrinsic' ? phase.value : undefined;
        const creationEventRatchet = {
          mintAmount: creationLiquidity,
          mintPending: creationLiquidity,
          lockedTargetPrice: creationTargetPrice,
          blockHeight: block.blockNumber,
          burned: 0n,
          securityFee: recoveredChainLock.securityFees,
          securityFeeCoupon,
          txFee: transactionFee,
          oracleBitcoinBlockHeight: chainLock.createdAtHeight,
          tick: block.tick,
          blockHash: block.blockHash,
          blockTime: new Date(block.blockTime),
          extrinsicIndex,
        };

        // Restart replay from durable state rather than a stale in-memory observation.
        const persistedRecord = await table.getByLockId(lockId);
        if (persistedRecord) {
          await this.prepareHistoryRecoveryLock(persistedRecord, options.lockQueueOwnerUuid);
        }
        let existing = persistedRecord ? this.applyRecoveredRecord(persistedRecord) : this.getRecoveryLock(utxoId);
        if (existing?.utxoId !== undefined && existing.utxoId !== utxoId) {
          existing = this.createDetachedRecord(existing);
          existing.ratchets = [];
        }
        if (existing) {
          if (!existing.createdAtArgonBlock) {
            const recovered = this.createDetachedRecord(existing);
            recovered.createdAtArgonBlock = recoveredChainLock.createdAtArgonBlock;
            await this.saveRecoveredHistory(table, recovered);
            existing = this.applyRecoveredRecord(recovered);
          }
          if (existing.ratchets.length) {
            const creationRatchetIndex = existing.ratchets.findIndex(
              ratchet => ratchet.blockHeight === block.blockNumber,
            );
            const creationRatchet = existing.ratchets[creationRatchetIndex];
            if (!creationRatchet) {
              console.warn(`[BitcoinLocks] Rebuilding missing creation history for lock ${utxoId}`);
              const recovered = this.createDetachedRecord(existing);
              const laterRatchets =
                existing.ratchets.length === 1
                  ? []
                  : existing.ratchets.filter(ratchet => ratchet.blockHeight > block.blockNumber);
              recovered.ratchets = [creationEventRatchet, ...laterRatchets];
              recovered.securityFees = recoveredChainLock.securityFees;
              recovered.couponFeesPaid = securityFeeCoupon;
              this.assertSafePendingMint(recovered);
              await this.saveRecoveredHistory(table, recovered, new Date(block.blockTime));
              this.applyRecoveredRecord(recovered);
              continue;
            }

            if (
              creationRatchet.mintAmount !== creationLiquidity ||
              creationRatchet.lockedTargetPrice !== creationTargetPrice ||
              creationRatchet.mintPending !== creationRatchet.mintAmount ||
              creationRatchet.extrinsicIndex !== extrinsicIndex ||
              creationRatchet.securityFee !== recoveredChainLock.securityFees ||
              creationRatchet.securityFeeCoupon !== securityFeeCoupon ||
              creationRatchet.txFee !== transactionFee ||
              existing.createdAt.getTime() !== block.blockTime ||
              existing.securityFees !== recoveredChainLock.securityFees ||
              existing.couponFeesPaid !== securityFeeCoupon
            ) {
              const recovered = this.createDetachedRecord(existing);
              recovered.ratchets[creationRatchetIndex] = {
                ...creationRatchet,
                mintAmount: creationLiquidity,
                mintPending: creationLiquidity,
                lockedTargetPrice: creationTargetPrice,
                securityFee: recoveredChainLock.securityFees,
                securityFeeCoupon,
                txFee: transactionFee,
                tick: block.tick,
                blockHash: block.blockHash,
                blockTime: new Date(block.blockTime),
                extrinsicIndex,
              };
              // The active-lock fallback stores current liquidity here; the creation event restores the real baseline.
              delete recovered.ratchets[creationRatchetIndex].liquidityPromised;
              recovered.securityFees = recoveredChainLock.securityFees;
              recovered.couponFeesPaid = securityFeeCoupon;
              await this.saveRecoveredHistory(table, recovered, new Date(block.blockTime));
              this.applyRecoveredRecord(recovered);
            }
            continue;
          }
        }

        const record =
          existing ??
          (await this.recoverLock({
            lock: recoveredChainLock,
            createdAtArgonBlockHeight: block.blockNumber,
            finalFee: transactionFee,
            lockQueueOwnerUuid: options.lockQueueOwnerUuid,
          }));
        const recovered = this.createDetachedRecord(record);
        if (!this.isRetiredHistoryRecord(recovered)) recovered.status = BitcoinLockStatus.LockPendingFunding;
        recovered.satoshis = recoveredChainLock.securitizedSatoshis;
        recovered.liquidityPromised = recoveredChainLock.liquidityPromised;
        recovered.lockedTargetPrice = recoveredChainLock.lockedTargetPrice;
        recovered.securityFees = recoveredChainLock.securityFees;
        recovered.couponFeesPaid = securityFeeCoupon;
        recovered.ratchets = [creationEventRatchet];
        this.assertSafePendingMint(recovered);
        await this.saveRecoveredHistory(table, recovered, new Date(block.blockTime));
        this.applyRecoveredRecord(recovered);
        continue;
      }

      const persistedRecord = this.getRecoveryLock(utxoId) ? undefined : await table.getByLockId(lockId);
      if (persistedRecord) {
        await this.prepareHistoryRecoveryLock(persistedRecord, options.lockQueueOwnerUuid);
      }
      const record = persistedRecord ? this.applyRecoveredRecord(persistedRecord) : this.getRecoveryLock(utxoId);
      if (!record) {
        // Release events only identify a UTXO, and the indexer returns the full block selected for this account.
        // An unrelated account's release can therefore appear beside owned activity without an ownership field.
        if (!isBitcoinMint && event.method !== 'BitcoinLockRatcheted') continue;
        throw new Error(`Bitcoin lock ${utxoId} history is missing its creation record`);
      }
      const restoresPreFundingState =
        isBitcoinUtxoVerified ||
        event.method === 'SecuritizationIncreased' ||
        event.method === 'UtxoFundedFromCandidate' ||
        (isUnknownBitcoinLockEvent && record.status === BitcoinLockStatus.LockPendingFunding);
      if (isBitcoinUtxoDetected) {
        const { utxoRef, satoshisReceived } = event.data;
        const detected = await this.upsertRecoveredUtxo(record, {
          txid: utxoRef.txid,
          vout: utxoRef.outputIndex,
          satoshis: satoshisReceived,
        });
        const observedAt = new Date(block.blockTime);
        if (!detected.firstSeenOnArgonAt || observedAt < detected.firstSeenOnArgonAt) {
          detected.firstSeenOnArgonAt = observedAt;
        }
        // The Lock consumer emits OrphanedUtxoReceived before this detection event.
        if (detected.status === BitcoinUtxoStatus.Orphaned) continue;

        detected.status = BitcoinUtxoStatus.FundingUtxo;
        const funding = this.getRecoveredFundingUtxos(record).filter(
          utxo => utxo.txid !== detected.txid || utxo.vout !== detected.vout,
        );
        funding.push(detected);

        const recovered = this.createDetachedRecord(record);
        recovered.fundingUtxoIds = funding.map(utxo => utxo.id);
        recovered.fundedSatoshis = funding.reduce((total, utxo) => total + utxo.satoshis, 0n);
        if (recovered.fundedSatoshis > 0n && recovered.status === BitcoinLockStatus.LockPendingFunding) {
          recovered.status = BitcoinLockStatus.LockFunded;
        }
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      } else if (
        event.section === 'bitcoinLocks' &&
        (event.method === 'BitcoinLockResecuritized' || event.method === 'BitcoinLockGuaranteeSet')
      ) {
        let chainLock = await getHistoricalBitcoinLock(api, utxoId);
        let isRemoved = false;
        if (!chainLock) {
          const result = await getHistoricalBitcoinLockGuarantee({ api, blockWatch: this.blockWatch, block, event });
          chainLock = {
            ...result.lock,
            utxoId,
            lockedTargetPrice: result.lock.microgonsAtTargetPerBtc,
            liquidityPromised: 0n,
          };
          isRemoved = result.isRemoved;
        }
        const extrinsicEvents = this.getExtrinsicEvents(eventRecords, eventIndex);
        const netSecurityFee =
          BitcoinLock.readLockGuaranteePayment(extrinsicEvents, utxoId, chainLock.ownerAccount)?.netSecurityFee ?? 0n;
        const guaranteeLock = { ...chainLock };
        if (event.method === 'BitcoinLockGuaranteeSet') {
          guaranteeLock.securitizedSatoshis = event.data.securitizationBasis.satoshis;
          guaranteeLock.microgonsAtTargetPerBtc = event.data.securitizationBasis.microgonsAtTargetPerBtc;
          guaranteeLock.securitizationTick = event.data.securitizationBasis.tick;
        }
        this.recordSecuritizationTerm(block, eventRecords[eventIndex], guaranteeLock, 'resecuritized', netSecurityFee);

        const recovered = this.createDetachedRecord(record);
        this.applyHistoricalLockSnapshot(recovered, chainLock);
        if (isRemoved) {
          this.closeSecuritizationTerm(block, eventRecords[eventIndex]);
          const phase = eventRecords[eventIndex].phase;
          Object.assign(recovered, {
            status: BitcoinLockStatus.Released,
            removalBlockNumber: block.blockNumber,
            removalBlockHash: block.blockHash,
            removalBlockTime: new Date(block.blockTime),
            removalExtrinsicIndex: phase.type === 'ApplyExtrinsic' ? phase.value : undefined,
            removalReason: 'released',
          });
        }
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      } else if (restoresPreFundingState) {
        const chainLock = await getHistoricalBitcoinLock(api, utxoId);
        if (!chainLock) throw new Error(`Bitcoin lock ${utxoId} is unavailable after ${event.method}`);

        const recovered = this.createDetachedRecord(record);
        const previousCouponFeesPaid = recovered.couponFeesPaid;
        const previousSecurityFees = recovered.securityFees;
        // These events mutate the original lock rather than creating a new ratchet.
        // Use the archived post-event state because older event shapes omit some resulting economics.
        const creationRatchet = recovered.ratchets[0];
        if (!creationRatchet) throw new Error(`Bitcoin lock ${recovered.utxoId} is missing its creation ratchet`);
        this.applyHistoricalLockSnapshot(recovered, chainLock);
        recovered.liquidityPromised = chainLock.liquidityPromised;
        recovered.lockedTargetPrice = chainLock.lockedTargetPrice;
        if (event.method === 'SecuritizationIncreased') {
          const grossFee = bigIntMax(chainLock.securityFees - previousSecurityFees, 0n);
          const recordedCoupon = bigIntMax(chainLock.couponFeesPaid - previousCouponFeesPaid, 0n);
          const securityFeeCoupon = await this.getEventTimeSecurityFeeCoupon({
            api,
            records: eventRecords,
            eventIndex,
            vaultId: event.data.vaultId,
            grossFee,
            recordedCoupon,
          });
          recovered.couponFeesPaid = previousCouponFeesPaid + securityFeeCoupon;
        } else if (chainLock.couponFeesPaid < previousCouponFeesPaid) {
          recovered.couponFeesPaid = previousCouponFeesPaid;
        }
        Object.assign(creationRatchet, {
          mintAmount: chainLock.liquidityPromised,
          mintPending: chainLock.liquidityPromised,
          lockedTargetPrice: chainLock.lockedTargetPrice,
          securityFee: chainLock.securityFees,
          securityFeeCoupon: recovered.couponFeesPaid,
        });
        this.updateCurrentSecuritizationTerm(
          { ...chainLock, couponFeesPaid: recovered.couponFeesPaid },
          event.method === 'SecuritizationIncreased',
        );

        if (isBitcoinUtxoVerified || event.method === 'UtxoFundedFromCandidate') {
          recovered.fundedSatoshis = chainLock.fundedSatoshis;
          recovered.satoshis = chainLock.fundedSatoshis || chainLock.securitizedSatoshis;
          if (recovered.status === BitcoinLockStatus.LockPendingFunding) {
            recovered.status = BitcoinLockStatus.LockFunded;
          }
          const fundingUtxos = await getHistoricalBitcoinFundingUtxos(api, utxoId, recovered.satoshis);
          if (fundingUtxos.length) {
            await this.syncRecoveredFundingUtxos(recovered, fundingUtxos, new Date(block.blockTime));
          }
        }

        this.assertSafePendingMint(recovered);
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      } else if (event.section === 'bitcoinLocks' && event.method === 'BitcoinLockBackfillChanged') {
        const recovered = this.createDetachedRecord(record);
        recovered.isFlexible = event.data.isBackfill;
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      } else if (event.section === 'bitcoinLocks' && event.method === 'BitcoinLockFlexibleChanged') {
        const recovered = this.createDetachedRecord(record);
        recovered.isFlexible = event.data.isFlexible;
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      } else if (isUnknownBitcoinLockEvent) {
        const chainLock = await getHistoricalBitcoinLock(api, utxoId);
        if (!chainLock) {
          throw new Error(
            `bitcoinLocks.${event.method} requires an explicit recovery handler because it removed the lock`,
          );
        }
        if (!this.hasCompleteRatchetEconomics(record, chainLock.liquidityPromised, chainLock.lockedTargetPrice)) {
          throw new Error(
            `bitcoinLocks.${event.method} requires an explicit recovery handler because it changed lock economics`,
          );
        }

        const recovered = this.createDetachedRecord(record);
        this.applyHistoricalLockSnapshot(recovered, chainLock);
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      } else if (event.section === 'bitcoinLocks' && event.method === 'OrphanedUtxoReceived') {
        const { satoshis, utxoRef } = event.data;
        await this.upsertRecoveredUtxo(
          record,
          {
            txid: utxoRef.txid,
            vout: utxoRef.outputIndex,
            satoshis,
          },
          { markOrphaned: true },
        );
      } else if (event.section === 'bitcoinLocks' && event.method === 'OrphanedUtxoReleaseRequested') {
        const { accountId, utxoRef } = event.data;
        const ownerAccount = accountId;
        if (ownerAccount !== record.ownerAccount) continue;
        const orphan = await api.query.bitcoinLocks.orphanedUtxosByAccount(ownerAccount, utxoRef);
        if (!orphan?.cosignRequest) continue;
        const request = orphan.cosignRequest;
        const currentTick = await api.query.ticks.currentTick();
        if (currentTick === null) continue;
        const orphanRecord = await this.upsertRecoveredUtxo(
          record,
          {
            txid: utxoRef.txid,
            vout: utxoRef.outputIndex,
            satoshis: orphan.satoshis,
          },
          { markOrphaned: true },
        );
        const release = this.createRecoveredRelease(
          BitcoinReleaseKind.Orphan,
          record,
          [orphanRecord],
          {
            toScriptPubkey: u8aToHex(request.toScriptPubkey),
            bitcoinNetworkFee: request.bitcoinNetworkFee,
          },
          block,
          eventIndex,
        );
        this.recordRecoveredReleaseRequest(release, {
          requestedReleaseAtTick: Number(currentTick),
        });
      } else if (event.section === 'bitcoinLocks' && event.method === 'OrphanedUtxoCosigned') {
        const { utxoRef, signature } = event.data;
        const ownerAccount = event.data.accountId ?? record.ownerAccount;
        if (ownerAccount !== record.ownerAccount) continue;
        const orphanRecord = this.getRecoveredUtxo(record, utxoRef.txid, utxoRef.outputIndex);
        if (!orphanRecord) continue;
        const release = orphanRecord.activeReleaseId ? replay.releasesById[orphanRecord.activeReleaseId] : undefined;
        if (!release || release.kind !== BitcoinReleaseKind.Orphan) continue;
        this.recordRecoveredReleaseCosign(release, [signature], block.blockNumber);
      } else if (event.section === 'bitcoinLocks' && event.method === 'BitcoinLockRatcheted') {
        await this.importRatchet(record, block, eventRecords, eventIndex, event, api, table);
      } else if (event.section === 'mint' && event.method === 'BitcoinMint') {
        await this.applyScopedMint(record, event.data.amount, api, table);
      } else if (isBitcoinUtxoUnwatched && record.fundedSatoshis === 0n) {
        if (
          record.status !== BitcoinLockStatus.LockPendingFunding &&
          record.status !== BitcoinLockStatus.LockFailedAcknowledged
        )
          continue;
        if (await getHistoricalBitcoinLock(api, utxoId)) continue;

        const recovered = this.createDetachedRecord(record);
        recovered.status = BitcoinLockStatus.LockFailedAcknowledged;
        assignIfUnset(
          recovered,
          {
            removalBlockNumber: block.blockNumber,
            removalBlockHash: block.blockHash,
            removalBlockTime: new Date(block.blockTime),
            removalReason: 'expired',
          },
          ['removalBlockNumber', 'removalBlockHash', 'removalBlockTime', 'removalReason'],
        );
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      } else if (event.section === 'bitcoinLocks' && event.method === 'BitcoinUtxoCosignRequested') {
        const releaseRequest = await getHistoricalBitcoinReleaseRequest(api, utxoId);
        if (!releaseRequest) {
          throw new Error(`Bitcoin lock ${utxoId} release request is unavailable at block ${block.blockNumber}`);
        }
        if (
          event.data.releaseNumber !== undefined &&
          releaseRequest.releaseNumber !== undefined &&
          event.data.releaseNumber !== releaseRequest.releaseNumber
        ) {
          throw new Error(`Bitcoin lock ${utxoId} release request changed while recovering block ${block.blockNumber}`);
        }
        const recovered = this.createDetachedRecord(record);
        const releaseArgonTxFeeMicrogons = this.readTransactionFee(eventRecords, eventIndex);
        if (releaseRequest.liquidRedemptionAmount !== undefined || releaseArgonTxFeeMicrogons !== undefined) {
          replay.historicalLiquidCloseByUtxoId.set(utxoId, {
            redemptionAmount: releaseRequest.liquidRedemptionAmount,
            closeTxFee: releaseArgonTxFeeMicrogons,
          });
        }
        let fundingUtxos = this.getRecoveredFundingUtxos(recovered);
        // Numbered releases freeze a funding set that can differ from earlier replayed funding.
        if (releaseRequest.releaseNumber !== undefined || !fundingUtxos.length) {
          const recoveredFundingUtxos = await getHistoricalBitcoinFundingUtxos(api, utxoId, recovered.satoshis);
          if (recoveredFundingUtxos.length) {
            fundingUtxos = await this.syncRecoveredFundingUtxos(
              recovered,
              recoveredFundingUtxos,
              new Date(block.blockTime),
            );
          } else if (releaseRequest.releaseNumber !== undefined) {
            throw new Error(`Bitcoin lock ${utxoId} release funding is unavailable at block ${block.blockNumber}`);
          }
        }
        if (!fundingUtxos.length) throw new Error(`Bitcoin lock ${utxoId} release has no recovered funding inputs`);
        const currentTick = await api.query.ticks.currentTick();
        if (currentTick === null) continue;
        const release = this.createRecoveredRelease(
          BitcoinReleaseKind.Lock,
          recovered,
          fundingUtxos,
          {
            releaseNumber: releaseRequest.releaseNumber,
            toScriptPubkey: releaseRequest.toScriptPubkey,
            bitcoinNetworkFee: releaseRequest.bitcoinNetworkFee,
            destinationSatoshis: releaseRequest.destinationSatoshis,
            changeSatoshis: releaseRequest.changeSatoshis,
            cosignDueFrame: releaseRequest.cosignDueFrame,
            expectedTransactionId: releaseRequest.expectedTransactionId,
            cosignerGuaranteeMicrogons: releaseRequest.securitizationAtRisk,
            argonTxFeeMicrogons: releaseArgonTxFeeMicrogons,
          },
          block,
          eventIndex,
        );
        this.recordRecoveredReleaseRequest(release, {
          requestedReleaseAtTick: Number(currentTick),
          argonTxFeeMicrogons: releaseArgonTxFeeMicrogons,
        });
        this.applyRecoveredRecord(recovered);
      } else if (event.section === 'bitcoinLocks' && event.method === 'BitcoinUtxoCosigned') {
        const release = this.getRecoveredRelease(record, BitcoinReleaseKind.Lock, event.data.releaseNumber);
        if (!release) throw new Error(`Bitcoin lock ${utxoId} cosign has no recovered release request`);
        const signatures = event.data.signatures ?? (event.data.signature ? [event.data.signature] : []);
        this.recordRecoveredReleaseCosign(release, [...signatures], block.blockNumber);
        const releaseIsComplete =
          liveRecord?.status === BitcoinLockStatus.Released || record.status === BitcoinLockStatus.Released;
        if ((release.changeSatoshis ?? 0n) === 0n && !record.removalReason) {
          const recovered = this.createDetachedRecord(record);
          if (!record.removalBlockNumber) {
            const rates = await this.currency.fetchMainchainRatesAtBlock({ api, block });
            const phase = eventRecords[eventIndex].phase;
            const removal = {
              removalBlockNumber: block.blockNumber,
              removalBlockHash: block.blockHash,
              removalBlockTime: new Date(block.blockTime),
              removalTick: block.tick,
              removalExtrinsicIndex: phase.type === 'ApplyExtrinsic' ? phase.value : undefined,
              btcPriceAtRemovalMicrogons: rates.BTC,
            };
            assignIfUnset(recovered, removal, [
              'removalBlockNumber',
              'removalBlockHash',
              'removalBlockTime',
              'removalTick',
              'removalExtrinsicIndex',
              'btcPriceAtRemovalMicrogons',
            ]);
          }
          if (releaseIsComplete) {
            recovered.status = BitcoinLockStatus.Released;
            if (recovered.removalBlockNumber) recovered.removalReason ??= 'released';
          }
          this.applyRecoveredRecord(recovered);
        }
      } else if (event.section === 'bitcoinLocks' && event.method === 'BitcoinCosignPastDue') {
        const compensation = event.data.compensationAmount;
        const release = this.getRecoveredRelease(record, BitcoinReleaseKind.Lock, event.data.releaseNumber);
        if (release) release.compensationMicrogons ??= compensation;

        // Partial-release deadlines retain the lock; full-release penalties remove it in this block.
        if (!(await getHistoricalBitcoinLock(api, utxoId))) {
          const recovered = this.createDetachedRecord(record);
          assignIfUnset(
            recovered,
            {
              removalBlockNumber: block.blockNumber,
              removalBlockHash: block.blockHash,
              removalBlockTime: new Date(block.blockTime),
            },
            ['removalBlockNumber', 'removalBlockHash', 'removalBlockTime'],
          );
          this.applyRecoveredRecord(recovered);
        }
      } else if (
        event.section === 'bitcoinLocks' &&
        (event.method === 'BitcoinSpentAfterRelease' ||
          event.method === 'BitcoinLockBurned' ||
          event.method === 'BitcoinLockTerminated')
      ) {
        const release = this.getRecoveredRelease(
          record,
          BitcoinReleaseKind.Lock,
          event.method === 'BitcoinSpentAfterRelease' ? event.data.releaseNumber : undefined,
        );
        if (event.method === 'BitcoinSpentAfterRelease' && event.data.releaseNumber !== undefined && !release) {
          throw new Error(
            `Bitcoin lock ${utxoId} release ${event.data.releaseNumber} settled without a recovered request`,
          );
        }
        if (event.method === 'BitcoinLockBurned') {
          if (!record.ownerAccount) throw new Error('Bitcoin terminal repayment is missing the owner account');
          const close = replay.historicalLiquidCloseByUtxoId.get(utxoId);
          const request = release ?? this.releases.getLatestForLock(this.toDurableRecord(record, lockId));
          let closeTxFee = close?.closeTxFee ?? request?.argonTxFeeMicrogons;
          if (!close && !request) closeTxFee = 0n;

          replay.historicalLiquidCloseByUtxoId.set(utxoId, {
            redemptionAmount: this.readTerminalRedemption(eventRecords, eventIndex, record.ownerAccount),
            closeTxFee,
          });
        }
        const isPartialRelease = event.method === 'BitcoinSpentAfterRelease' && (release?.changeSatoshis ?? 0n) > 0n;
        let removalReason: NonNullable<IBitcoinLockRecord['removalReason']> = 'released';
        let status = BitcoinLockStatus.Released;
        if (event.method === 'BitcoinLockBurned' || event.method === 'BitcoinLockTerminated') {
          const wasUtxoSpent = event.data.wasUtxoSpent;
          removalReason = wasUtxoSpent ? 'spent' : 'expired';
          if (!wasUtxoSpent) status = BitcoinLockStatus.Releasing;
        }
        const bitcoinWasReleased =
          event.method === 'BitcoinSpentAfterRelease' ||
          ((event.method === 'BitcoinLockBurned' || event.method === 'BitcoinLockTerminated') &&
            event.data.wasUtxoSpent);
        if (!isPartialRelease) this.closeSecuritizationTerm(block, eventRecords[eventIndex]);

        const recovered = this.createDetachedRecord(record);
        const phase = eventRecords[eventIndex].phase;
        if (bitcoinWasReleased) {
          for (const input of this.getRecoveredFundingUtxos(recovered))
            input.spendStatus = BitcoinUtxoSpendStatus.Spent;
        }
        if (bitcoinWasReleased && release) {
          Object.assign(release, {
            status: BitcoinReleaseStatus.Complete,
            argonCompletionBlockNumber: block.blockNumber,
            argonCompletionBlockHash: block.blockHash,
            argonCompletionBlockTime: new Date(block.blockTime),
            argonCompletionExtrinsicIndex: phase.type === 'ApplyExtrinsic' ? phase.value : undefined,
            statusError: undefined,
          });
          for (const inputId of release.inputUtxoIds) {
            const input = replay.utxos.getById(inputId);
            if (!input) continue;
            input.spendStatus = BitcoinUtxoSpendStatus.Spent;
            input.activeReleaseId = undefined;
            input.spentByReleaseId = release.id;
          }
          recovered.activeReleaseId = undefined;
        }

        if (isPartialRelease && release) {
          const retainedLock = await getHistoricalBitcoinLock(api, utxoId);
          const expiredAfterSettlement = eventRecords.slice(eventIndex + 1).some(candidate => {
            if (phase.type !== 'ApplyExtrinsic' || candidate.phase.type !== 'ApplyExtrinsic') return false;
            if (candidate.phase.value !== phase.value) return false;
            if (candidate.event.section !== 'bitcoinLocks' || candidate.event.method !== 'BitcoinLockTerminated') {
              return false;
            }

            return candidate.event.data.lockId === utxoId && !candidate.event.data.wasUtxoSpent;
          });

          if (!retainedLock && !expiredAfterSettlement) {
            throw new Error(`Bitcoin release ${release.id} does not match its retained Lock state`);
          }

          let fundingUtxos: IBitcoinLock['fundingUtxos'] | undefined;
          if (retainedLock) {
            fundingUtxos = await getHistoricalBitcoinFundingUtxos(api, utxoId, retainedLock.fundedSatoshis);
          }
          const changeOutput = readBitcoinReleaseChange(release, fundingUtxos);

          // Restore the full funding set before assigning the release's change metadata.
          await this.syncRecoveredFundingUtxos(recovered, fundingUtxos ?? [changeOutput], new Date(block.blockTime));
          const change = this.getRecoveredUtxo(recovered, changeOutput.utxoRef.txid, changeOutput.utxoRef.vout)!;
          Object.assign(change, {
            status: BitcoinUtxoStatus.FundingUtxo,
            spendStatus: BitcoinUtxoSpendStatus.Unspent,
            createdByReleaseId: release.id,
            firstSeenOnArgonAt: new Date(block.blockTime),
            firstSeenBitcoinHeight: Number(event.data.bitcoinHeight),
            firstSeenOracleHeight: Number(event.data.bitcoinHeight),
          });

          const previousSecuritizedSatoshis = recovered.securitizedSatoshis;
          if (retainedLock) {
            this.applyHistoricalLockSnapshot(recovered, retainedLock);
          } else {
            recovered.securitizedSatoshis = bigIntMin(previousSecuritizedSatoshis, release.changeSatoshis);
          }
          recovered.status = BitcoinLockStatus.LockFunded;

          if (retainedLock && previousSecuritizedSatoshis !== recovered.securitizedSatoshis) {
            this.recordSecuritizationTerm(block, eventRecords[eventIndex], retainedLock, 'partial-release');
          }
        } else {
          const rates = await this.currency.fetchMainchainRatesAtBlock({ api, block });
          const removal = {
            removalBlockNumber: block.blockNumber,
            removalBlockHash: block.blockHash,
            removalBlockTime: new Date(block.blockTime),
            removalTick: block.tick,
            removalExtrinsicIndex: phase.type === 'ApplyExtrinsic' ? phase.value : undefined,
            removalReason,
            btcPriceAtRemovalMicrogons: rates.BTC,
          };
          if (!recovered.removalReason || recovered.removalReason === removal.removalReason) {
            recovered.status = status;
          }
          assignIfUnset(recovered, removal, [
            'removalBlockNumber',
            'removalBlockHash',
            'removalBlockTime',
            'removalTick',
            'removalExtrinsicIndex',
            'removalReason',
            'btcPriceAtRemovalMicrogons',
          ]);
        }
        this.applyRecoveredRecord(recovered);
      }
    }

    replay.currentHistoricalUtxoId = undefined;
  }

  public async recoverLock(args: {
    lock: IHistoricalBitcoinLock;
    createdAtArgonBlockHeight: number;
    finalFee?: bigint;
    lockQueueOwnerUuid?: string;
    renewedFromLockId?: IBitcoinLockRecord['renewedFromLockId'];
    renewedAtArgonBlock?: IBitcoinLockRecord['renewedAtArgonBlock'];
  }): Promise<IHistoricalBitcoinLockRecord> {
    const { lock, createdAtArgonBlockHeight, finalFee, lockQueueOwnerUuid, renewedFromLockId, renewedAtArgonBlock } =
      args;
    const lockDetails = toBitcoinLockDetails(lock);
    const lockId = this.resolveHistoricalLockId(lock);
    const liveRecord = this.locksByLockId[lockId];
    if (this.historyReplay && liveRecord) {
      await this.prepareHistoryRecoveryLock(liveRecord, lockQueueOwnerUuid);
    }

    const table = await this.getTable();
    const existing = await table.getByLockId(lockId);
    if (existing) {
      const recovered = this.createDetachedRecord(this.getRecoveryLock(lock.utxoId) ?? existing);
      if (!this.hasCompleteRatchetEconomics(recovered, lock.liquidityPromised, lock.lockedTargetPrice)) {
        const recoveredTransactionFees = recovered.ratchets.every(ratchet => ratchet.txFee !== undefined)
          ? recovered.ratchets.reduce((total, ratchet) => total + (ratchet.txFee ?? 0n), 0n)
          : undefined;
        let knownTransactionFees = recoveredTransactionFees;
        if (finalFee !== undefined) {
          knownTransactionFees = finalFee;
          if (recoveredTransactionFees !== undefined)
            knownTransactionFees = bigIntMax(finalFee, recoveredTransactionFees);
        }
        const knownSecurityFees = recovered.ratchets.reduce((total, ratchet) => total + ratchet.securityFee, 0n);
        recovered.satoshis = lock.fundedSatoshis || lock.securitizedSatoshis;
        recovered.liquidityPromised = lock.liquidityPromised;
        recovered.lockedTargetPrice = lock.lockedTargetPrice;
        this.applyHistoricalLockSnapshot(recovered, lock);
        // This chain snapshot restores current actions; event replay can replace it with full ratchet history.
        recovered.ratchets = [
          {
            mintAmount: lock.liquidityPromised,
            mintPending: lock.liquidityPromised,
            liquidityPromised: lock.liquidityPromised,
            lockedTargetPrice: lock.lockedTargetPrice,
            securityFee: bigIntMax(lock.securityFees, knownSecurityFees),
            txFee: knownTransactionFees,
            burned: 0n,
            blockHeight: lock.createdAtArgonBlock || createdAtArgonBlockHeight,
            oracleBitcoinBlockHeight: lock.createdAtHeight,
          },
        ];
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      }
      if (renewedFromLockId != null) {
        recovered.renewedFromLockId ??= renewedFromLockId;
        recovered.renewedAtArgonBlock ??= renewedAtArgonBlock;
        recovered.ratchets = [];
        await this.saveRecoveredHistory(table, recovered);
        this.applyRecoveredRecord(recovered);
      }
      return recovered;
    }

    let derivedPubkey: Awaited<ReturnType<typeof deriveBitcoinLockHdKey>> | undefined;
    if (this.walletKeys.canSign) {
      derivedPubkey = await this.findDerivedPubkeyForOwner(lock.vaultId, lock.ownerPubkey);
      if (!derivedPubkey) throw new Error(`Unable to recover the HD path for Bitcoin lock ${lock.utxoId}`);
      if (this.historyReplay) {
        const scopeKey = lock.vaultId.toString();
        this.historyReplay.hdKeys.set(`${scopeKey}:${derivedPubkey.hdIndex}`, {
          keyRole: 'bitcoinLock',
          scopeKey,
          hdIndex: derivedPubkey.hdIndex,
          hdPath: derivedPubkey.hdPath,
          address: derivedPubkey.address,
          publicKeyHex: u8aToHex(derivedPubkey.ownerBitcoinPubkey),
        });
      } else {
        await this.trackDerivedBitcoinLockKey(lock.vaultId, derivedPubkey);
      }
    }

    let record: IBitcoinLockRecord | IHistoricalBitcoinLockRecord | undefined =
      derivedPubkey && renewedFromLockId == null ? await table.findPendingByHdPath(derivedPubkey.hdPath) : undefined;
    let recoveredUuid = record?.uuid;
    if (!recoveredUuid && derivedPubkey && renewedFromLockId == null) {
      const db = await this.dbPromise;
      const transaction = (await db.transactionsTable.fetchAll()).find(candidate => {
        if (candidate.extrinsicType !== ExtrinsicType.BitcoinRequestLock) return false;

        const metadata = candidate.metadataJson as Partial<IBitcoinRequestLockMetadata> | undefined;
        return metadata?.bitcoin?.hdPath === derivedPubkey.hdPath && metadata.bitcoin.vaultId === lock.vaultId;
      });
      const metadata = transaction?.metadataJson as Partial<IBitcoinRequestLockMetadata> | undefined;
      recoveredUuid = metadata?.bitcoin?.uuid;
    }
    recoveredUuid ??= BitcoinLocksTable.createUuid();

    if (!record && !this.historyReplay) {
      record = await this.insertPending({
        uuid: recoveredUuid,
        vaultId: lock.vaultId,
        securitizedSatoshis: lock.securitizedSatoshis,
        hdPath: derivedPubkey?.hdPath ?? '',
      });
    }

    const now = new Date();
    const historicalRecord: IHistoricalBitcoinLockRecord =
      record?.lockId !== undefined
        ? this.createDetachedRecord(record)
        : {
            uuid: record?.uuid ?? recoveredUuid,
            utxoId: lock.utxoId,
            status: record?.status ?? BitcoinLockStatus.LockIsProcessingOnArgon,
            securitizedSatoshis: lock.securitizedSatoshis,
            fundedSatoshis: lock.fundedSatoshis,
            fundingUtxoIds: record?.fundingUtxoIds ?? [],
            activeReleaseId: record?.activeReleaseId,
            ownerAccount: lock.ownerAccount,
            securitizationRatio: lock.securitizationRatio,
            securityFees: lock.securityFees,
            couponFeesPaid: lock.couponFeesPaid,
            scriptDetails: toBitcoinLockScriptDetails(lockDetails),
            securitizationHoldExpirationBitcoinHeight: lock.securitizationHoldExpirationBitcoinHeight,
            isFlexible: lock.isFlexible,
            fundHoldExtensionsByBitcoinExpirationHeight: lock.fundHoldExtensionsByBitcoinExpirationHeight,
            createdAtArgonBlock: lock.createdAtArgonBlock,
            satoshis: lock.securitizedSatoshis,
            liquidityPromised: 0n,
            lockedTargetPrice: 0n,
            ratchets: [],
            cosignVersion: record?.cosignVersion ?? 'v1',
            network: record?.network ?? this.getBitcoinNetwork(),
            hdPath: record?.hdPath ?? derivedPubkey?.hdPath ?? '',
            vaultId: lock.vaultId,
            createdAt: record?.createdAt ?? now,
            updatedAt: record?.updatedAt ?? now,
          };
    if (historicalRecord.status === BitcoinLockStatus.LockIsProcessingOnArgon) {
      historicalRecord.status = BitcoinLockStatus.LockPendingFunding;
      historicalRecord.utxoId = lock.utxoId;
      historicalRecord.liquidityPromised = lock.liquidityPromised;
      historicalRecord.lockedTargetPrice = lock.lockedTargetPrice;
      this.applyHistoricalLockSnapshot(historicalRecord, lock);
      historicalRecord.ratchets = [
        {
          mintAmount: lock.liquidityPromised,
          mintPending: lock.liquidityPromised,
          lockedTargetPrice: lock.lockedTargetPrice,
          blockHeight: createdAtArgonBlockHeight,
          burned: 0n,
          securityFee: lockDetails.securityFees,
          txFee: finalFee,
          oracleBitcoinBlockHeight: lockDetails.createdAtHeight,
        },
      ];
    }
    historicalRecord.renewedFromLockId ??= renewedFromLockId;
    historicalRecord.renewedAtArgonBlock ??= renewedAtArgonBlock;
    if (renewedFromLockId != null) historicalRecord.ratchets = [];
    await this.saveRecoveredHistory(table, historicalRecord);
    const recovered = this.createDetachedRecord(historicalRecord);
    this.applyRecoveredRecord(recovered);
    return recovered;
  }

  public async findActiveLockIds(api: ArgonQueryClient): Promise<number[]> {
    if (api.runtimeVersion.specVersion.toNumber() >= 159) {
      const ownerKeys = await api.query.bitcoinLocks.lockIdsByOwnerAccount.keys(this.walletKeys.defaultArgonAddress);
      return (ownerKeys ?? []).map(key => key.args[1]);
    }

    const historicalApi = api as ArgonApi;
    const ownerKeys = await historicalApi.query.bitcoinLocks.utxoIdsByOwnerAccount.keys(
      this.walletKeys.defaultArgonAddress,
    );
    return (ownerKeys ?? []).map(key => key.args[1]);
  }

  public async findMissingActiveLockIds(api: ArgonQueryClient): Promise<number[]> {
    const utxoIds = await this.findActiveLockIds(api);
    if (api.runtimeVersion.specVersion.toNumber() >= 159) {
      return utxoIds.filter(utxoId => !this.getRecoveryLock(utxoId));
    }

    const missing: number[] = [];

    for (const utxoId of utxoIds) {
      const record = this.getRecoveryLock(utxoId);
      const chainLock = await getHistoricalBitcoinLock(api as ArgonApi, utxoId);
      if (
        !chainLock ||
        !record ||
        !this.hasCompleteRatchetEconomics(record, chainLock.liquidityPromised, chainLock.lockedTargetPrice)
      ) {
        missing.push(utxoId);
      }
    }

    return missing;
  }

  private async importRatchet(
    record: IHistoricalBitcoinLockRecord,
    block: IBlockHeaderInfo,
    eventRecords: readonly NamedBitcoinRecoveryEventRecord[],
    eventIndex: number,
    event: Extract<HistoricalEvent, { section: 'bitcoinLocks'; method: 'BitcoinLockRatcheted' }>,
    api: ArgonApi,
    table: BitcoinLocksTable,
  ): Promise<void> {
    const phase = eventRecords[eventIndex].phase;
    if (phase.type !== 'ApplyExtrinsic') {
      throw new Error(`Bitcoin ratchet at block ${block.blockNumber.toLocaleString()} has no extrinsic identity`);
    }
    const extrinsicIndex = phase.value;
    const cumulativeLiquidity = event.data.liquidityPromised ?? 0n;
    const securityFee = event.data.securityFee ?? 0n;
    const oldTargetPrice =
      event.data.oldTargetPrice ??
      event.data.originalMarketRate ??
      event.data.originalPeggedPrice ??
      event.data.originalLockPrice ??
      0n;
    const lockedTargetPrice =
      event.data.newTargetPrice ??
      event.data.newLockedMarketRate ??
      event.data.newPeggedPrice ??
      event.data.newLockPrice ??
      0n;
    const chainLock = await getHistoricalBitcoinLock(api, record.utxoId);
    if (!chainLock) throw new Error(`Bitcoin lock ${record.utxoId} is unavailable after ratchet`);

    const recovered = this.createDetachedRecord(record);
    const previousCouponFeesPaid = recovered.couponFeesPaid;
    let ratchetIndex = recovered.ratchets.findIndex(ratchet => {
      return ratchet.blockHeight === block.blockNumber && ratchet.extrinsicIndex === extrinsicIndex;
    });
    if (ratchetIndex === -1) {
      ratchetIndex = recovered.ratchets.findIndex(ratchet => {
        return (
          ratchet.blockHeight === block.blockNumber &&
          ratchet.extrinsicIndex === undefined &&
          ratchet.lockedTargetPrice === lockedTargetPrice
        );
      });
    }
    const isExistingRatchet = ratchetIndex !== -1;
    if (!isExistingRatchet) {
      ratchetIndex = recovered.ratchets.findIndex(ratchet => {
        if (ratchet.blockHeight !== block.blockNumber) return ratchet.blockHeight > block.blockNumber;
        return (ratchet.extrinsicIndex ?? -1) > extrinsicIndex;
      });
      if (ratchetIndex === -1) ratchetIndex = recovered.ratchets.length;
    }

    const previousRatchet = recovered.ratchets[ratchetIndex - 1];
    if (!previousRatchet) throw new Error(`Bitcoin lock ${record.utxoId} ratchet history is missing its prior state`);

    const previousLiquidity = this.getRatchetLiquidity(recovered.ratchets, ratchetIndex - 1);
    if (previousRatchet.lockedTargetPrice !== oldTargetPrice) {
      throw new Error(
        `Bitcoin lock ${record.utxoId} ratchet history has prior target ${previousRatchet.lockedTargetPrice} instead of ${oldTargetPrice}`,
      );
    }

    const isUpRatchet = lockedTargetPrice > oldTargetPrice;
    let mintAmount = isUpRatchet ? cumulativeLiquidity - previousLiquidity : cumulativeLiquidity;
    // Before runtime spec 158 (v1.4.12, 2026-08-13), upward ratchets recorded a fresh total while minting only the increment.
    if (mintAmount < 0n) {
      if (api.runtimeVersion.specVersion.toNumber() >= 158) {
        throw new Error(`Bitcoin lock ${record.utxoId} up-ratchet reduced its promised liquidity`);
      }
      mintAmount = BitcoinLock.calculateRedemptionAmount(
        await this.currency.fetchPriceIndex(api),
        lockedTargetPrice - oldTargetPrice,
      );
    }
    const burned = event.data.amountBurned;
    const tip = await api.query.bitcoinUtxos.confirmedBitcoinBlockTip();
    const recordedCoupon = bigIntMax(chainLock.couponFeesPaid - previousCouponFeesPaid, 0n);
    const securityFeeCoupon = await this.getEventTimeSecurityFeeCoupon({
      api,
      records: eventRecords,
      eventIndex,
      vaultId: event.data.vaultId,
      grossFee: securityFee,
      recordedCoupon,
    });
    const ratchet = {
      mintAmount,
      mintPending: mintAmount,
      liquidityPromised: cumulativeLiquidity,
      lockedTargetPrice,
      securityFee,
      securityFeeCoupon,
      txFee: this.readTransactionFee(eventRecords, eventIndex),
      burned,
      blockHeight: block.blockNumber,
      tick: block.tick,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      extrinsicIndex,
      oracleBitcoinBlockHeight: Number(tip?.blockHeight ?? 0n),
    };
    if (isExistingRatchet) {
      recovered.ratchets.splice(ratchetIndex, 1, ratchet);
    } else {
      recovered.ratchets.splice(ratchetIndex, 0, ratchet);
    }

    const followsCurrentState =
      record.liquidityPromised === previousLiquidity && record.lockedTargetPrice === oldTargetPrice;
    const matchesCurrentState =
      record.liquidityPromised === cumulativeLiquidity && record.lockedTargetPrice === lockedTargetPrice;
    if (followsCurrentState || matchesCurrentState) {
      recovered.lockedTargetPrice = lockedTargetPrice;
      recovered.liquidityPromised = cumulativeLiquidity;
      this.applyHistoricalLockSnapshot(recovered, chainLock);
      recovered.securityFees = chainLock.securityFees;
      recovered.couponFeesPaid = previousCouponFeesPaid + securityFeeCoupon;
    }
    this.updateCurrentSecuritizationTerm({ ...chainLock, couponFeesPaid: recovered.couponFeesPaid });
    this.assertSafePendingMint(recovered);
    await this.saveRecoveredHistory(table, recovered);
    this.applyRecoveredRecord(recovered);
  }

  private async upsertRecoveredUtxo(
    lock: IHistoricalBitcoinLockRecord,
    candidate: { txid: string; vout: number; satoshis: bigint },
    options?: { markOrphaned?: boolean },
  ): Promise<IBitcoinUtxoRecord> {
    const lockId = this.getCanonicalLockId(lock.utxoId);
    const replay = this.historyReplay;
    if (replay) {
      return replay.utxos.upsert({ lockId, network: lock.network }, candidate, options?.markOrphaned);
    }

    const liveLock = this.locksByLockId[lockId];
    if (!liveLock) throw new Error(`Bitcoin lock ${lockId} is unavailable for UTXO recovery`);
    return await this.utxoTracking.upsertUtxoRecord(liveLock, candidate, options);
  }

  private async syncRecoveredFundingUtxos(
    lock: IHistoricalBitcoinLockRecord,
    fundingUtxos: IBitcoinLock['fundingUtxos'],
    observedAt: Date,
  ): Promise<IBitcoinUtxoRecord[]> {
    const records: IBitcoinUtxoRecord[] = [];
    for (const fundingUtxo of fundingUtxos) {
      const record = await this.upsertRecoveredUtxo(lock, {
        txid: fundingUtxo.utxoRef.txid,
        vout: fundingUtxo.utxoRef.vout,
        satoshis: fundingUtxo.satoshis,
      });
      record.status = BitcoinUtxoStatus.FundingUtxo;
      if (!record.firstSeenOnArgonAt || observedAt < record.firstSeenOnArgonAt) record.firstSeenOnArgonAt = observedAt;
      records.push(record);
    }
    lock.fundingUtxoIds = records.map(record => record.id);
    lock.fundedSatoshis = fundingUtxos.reduce((total, fundingUtxo) => total + fundingUtxo.satoshis, 0n);
    if (this.historyReplay) return records;

    const lockId = this.getCanonicalLockId(lock.utxoId);
    const liveLock = this.locksByLockId[lockId];
    if (!liveLock) throw new Error(`Bitcoin lock ${lockId} is unavailable for funding recovery`);
    const db = await this.dbPromise;
    for (const record of records) await db.bitcoinUtxosTable.setFundingUtxo(record);
    liveLock.fundingUtxoIds = records.map(record => record.id);
    liveLock.fundedSatoshis = lock.fundedSatoshis;
    return records;
  }

  private getRecoveredUtxo(
    lock: IHistoricalBitcoinLockRecord,
    txid: string,
    vout: number,
  ): IBitcoinUtxoRecord | undefined {
    const lockId = this.getCanonicalLockId(lock.utxoId);
    return (
      this.historyReplay?.utxos.getByOutpoint(lockId, txid, vout) ?? this.utxoTracking.getUtxoRecord(lockId, txid, vout)
    );
  }

  private getRecoveredFundingUtxos(lock: IHistoricalBitcoinLockRecord): IBitcoinUtxoRecord[] {
    const replay = this.historyReplay;
    if (replay) {
      return lock.fundingUtxoIds.flatMap(id => {
        const record = replay.utxos.getById(id) ?? this.utxoTracking.getUtxoRecordById(id);
        return record ? [record] : [];
      });
    }
    const liveLock = this.locksByLockId[this.getCanonicalLockId(lock.utxoId)];
    return liveLock ? this.utxoTracking.getFundingUtxos(liveLock) : [];
  }

  private createRecoveredRelease(
    kind: BitcoinReleaseKind,
    lock: IHistoricalBitcoinLockRecord,
    inputUtxos: IBitcoinUtxoRecord[],
    request: Pick<IBitcoinReleaseRecord, 'toScriptPubkey' | 'bitcoinNetworkFee'> &
      Partial<
        Pick<
          IBitcoinReleaseRecord,
          | 'releaseNumber'
          | 'destinationSatoshis'
          | 'changeSatoshis'
          | 'cosignDueFrame'
          | 'expectedTransactionId'
          | 'cosignerGuaranteeMicrogons'
          | 'argonTxFeeMicrogons'
        >
      >,
    block: IBlockHeaderInfo,
    eventIndex: number,
  ): IBitcoinReleaseRecord {
    const replay = this.historyReplay!;
    const activeReleaseId =
      kind === BitcoinReleaseKind.Lock
        ? lock.activeReleaseId
        : inputUtxos.length === 1
          ? inputUtxos[0].activeReleaseId
          : undefined;
    const activeRelease = activeReleaseId ? replay.releasesById[activeReleaseId] : undefined;
    if (activeRelease && request.releaseNumber === undefined) return activeRelease;

    const lockId = this.getCanonicalLockId(lock.utxoId);
    const releaseNumber = kind === BitcoinReleaseKind.Lock ? (request.releaseNumber ?? 1) : undefined;
    const phase = block.blockNumber === 0 ? undefined : eventIndex;
    const outpoint = kind === BitcoinReleaseKind.Orphan ? `-${inputUtxos[0]?.txid}-${inputUtxos[0]?.vout}` : '';
    const id =
      kind === BitcoinReleaseKind.Lock
        ? `lock:${lockId}:${releaseNumber}`
        : `history-${kind.toLowerCase()}-${lock.uuid}-${block.blockNumber}-${phase ?? 0}${outpoint}`;
    const now = new Date(block.blockTime);
    const release: IBitcoinReleaseRecord = {
      id,
      sendId: id,
      kind,
      lockId,
      releaseNumber,
      status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
      inputUtxoIds: inputUtxos.map(utxo => utxo.id),
      toScriptPubkey: request.toScriptPubkey,
      bitcoinNetworkFee: request.bitcoinNetworkFee,
      destinationSatoshis:
        request.destinationSatoshis ??
        inputUtxos.reduce((total, inputUtxo) => total + inputUtxo.satoshis, 0n) - request.bitcoinNetworkFee,
      changeSatoshis: request.changeSatoshis ?? 0n,
      cosignDueFrame: request.cosignDueFrame,
      expectedTransactionId: request.expectedTransactionId,
      cosignerGuaranteeMicrogons: request.cosignerGuaranteeMicrogons,
      argonTxFeeMicrogons: request.argonTxFeeMicrogons,
      vaultSignatures: [],
      createdAt: now,
      updatedAt: now,
    };

    replay.releasesById[id] = release;
    if (kind === BitcoinReleaseKind.Lock) {
      lock.status = BitcoinLockStatus.Releasing;
      lock.activeReleaseId = id;
    }
    for (const utxo of inputUtxos) utxo.activeReleaseId = id;
    return release;
  }

  private recordRecoveredReleaseRequest(
    release: IBitcoinReleaseRecord,
    facts: Pick<IBitcoinReleaseRecord, 'requestedReleaseAtTick'> &
      Partial<Pick<IBitcoinReleaseRecord, 'cosignerGuaranteeMicrogons' | 'argonTxFeeMicrogons'>>,
  ): void {
    if (release.status !== BitcoinReleaseStatus.SubmittingRequestOnArgon) return;
    Object.assign(release, facts, {
      status: BitcoinReleaseStatus.WaitingForVaultCosign,
      statusError: undefined,
    });
  }

  private recordRecoveredReleaseCosign(
    release: IBitcoinReleaseRecord,
    vaultSignatures: Uint8Array[],
    cosignBlockNumber: number,
  ): void {
    if (
      release.status === BitcoinReleaseStatus.Complete ||
      release.status === BitcoinReleaseStatus.Cancelled ||
      release.status === BitcoinReleaseStatus.Failed ||
      release.status === BitcoinReleaseStatus.FailedAcknowledged
    ) {
      return;
    }
    if (vaultSignatures.length !== release.inputUtxoIds.length) {
      throw new Error(
        `Bitcoin release ${release.id} has ${vaultSignatures.length} signatures for ${release.inputUtxoIds.length} inputs`,
      );
    }
    Object.assign(release, {
      vaultSignatures: [...vaultSignatures],
      cosignBlockNumber,
      status: BitcoinReleaseStatus.ReadyForBitcoinBroadcast,
      statusError: undefined,
    });
  }

  private getRecoveredRelease(
    lock: IHistoricalBitcoinLockRecord,
    kind: BitcoinReleaseKind,
    releaseNumber?: number,
  ): IBitcoinReleaseRecord | undefined {
    const replay = this.historyReplay;
    if (kind === BitcoinReleaseKind.Lock && releaseNumber !== undefined) {
      const id = `lock:${this.getCanonicalLockId(lock.utxoId)}:${releaseNumber}`;
      const release = replay?.releasesById[id];
      return release?.kind === kind ? release : undefined;
    }
    const releaseId =
      kind === BitcoinReleaseKind.Lock
        ? lock.activeReleaseId
        : replay?.utxos.records.find(
            utxo => utxo.lockId === this.getCanonicalLockId(lock.utxoId) && utxo.activeReleaseId,
          )?.activeReleaseId;
    if (!releaseId) return;
    const release = replay?.releasesById[releaseId];
    return release?.kind === kind ? release : undefined;
  }

  private createDetachedRecord(
    record: IBitcoinLockRecord | IHistoricalBitcoinLockRecord,
  ): IHistoricalBitcoinLockRecord {
    const historical = record as IHistoricalBitcoinLockRecord;
    return createHistoricalBitcoinLockRecord(
      historical.utxoId === undefined ? (record as IBitcoinLockRecord) : historical,
    );
  }

  private applyHistoricalLockSnapshot(record: IHistoricalBitcoinLockRecord, chainLock: IHistoricalBitcoinLock): void {
    const lockDetails = toBitcoinLockDetails(chainLock);
    // Pre-Fission snapshots establish the migration allocation; native Lock basis changes leave it intact.
    if (chainLock.microgonsAtTargetPerBtc === undefined) {
      record.migratedFissionSatoshis = chainLock.securitizedSatoshis;
    }
    Object.assign(record, {
      securitizedSatoshis: lockDetails.securitizedSatoshis,
      microgonsAtTargetPerBtc: chainLock.microgonsAtTargetPerBtc ?? record.microgonsAtTargetPerBtc,
      securitizationCoverageMicrogons:
        chainLock.securitizationCoverageMicrogons ?? record.securitizationCoverageMicrogons,
      securitizationTick: chainLock.securitizationTick ?? record.securitizationTick,
      ownerAccount: lockDetails.ownerAccount,
      securitizationRatio: lockDetails.securitizationRatio,
      securityFees: lockDetails.securityFees,
      couponFeesPaid: lockDetails.couponFeesPaid,
      scriptDetails: toBitcoinLockScriptDetails(lockDetails),
      securitizationHoldExpirationBitcoinHeight: chainLock.securitizationHoldExpirationBitcoinHeight,
      isFlexible: lockDetails.isFlexible,
      fundHoldExtensionsByBitcoinExpirationHeight: lockDetails.fundHoldExtensionsByBitcoinExpirationHeight,
      createdAtArgonBlock: lockDetails.createdAtArgonBlock || record.createdAtArgonBlock,
    });
  }

  private async saveRecoveredHistory(
    table: BitcoinLocksTable,
    record: IHistoricalBitcoinLockRecord,
    createdAt?: Date,
  ): Promise<void> {
    if (this.historyReplay) {
      if (createdAt) record.createdAt = createdAt;
      return;
    }
    const durable = this.toDurableRecord(record);
    if (createdAt) await table.saveRecoveredHistory(durable, createdAt);
    else await table.saveRecoveredHistory(durable);
    record.updatedAt = durable.updatedAt;
  }

  private applyRecoveredRecord(
    record: IBitcoinLockRecord | IHistoricalBitcoinLockRecord,
  ): IHistoricalBitcoinLockRecord {
    const recovered = this.createDetachedRecord(record);
    const lockId = this.getCanonicalLockId(recovered.utxoId);
    const stagedLocks = this.historyReplay?.locksByLockId;
    this.historyReplay?.dirtyLockIds.add(lockId);
    const liveRecord = this.locksByLockId[lockId];
    const stagedRecord =
      stagedLocks?.[lockId] ?? (stagedLocks && liveRecord ? this.createDetachedRecord(liveRecord) : undefined);
    const current = stagedRecord ?? liveRecord;
    const liveState = this.toDurableRecord(recovered, lockId);
    const retiredStatus = current && this.isRetiredHistoryRecord(current) ? current.status : undefined;
    if (retiredStatus !== undefined) {
      recovered.status = retiredStatus;
      delete recovered.isHistoryRecoveryPending;
    }
    if (stagedRecord) {
      Object.assign(stagedRecord, recovered);
      if (retiredStatus !== undefined) stagedRecord.status = retiredStatus;
      stagedLocks![lockId] = stagedRecord;
      return stagedRecord;
    }
    if (liveRecord) {
      Object.assign(liveRecord, liveState);
      if (retiredStatus !== undefined) liveRecord.status = retiredStatus;
      return recovered;
    }

    if (stagedLocks) {
      stagedLocks[lockId] = recovered;
    } else {
      this.locksByLockId[lockId] = liveState;
    }
    return recovered;
  }

  private getRecoveryLock(utxoId: number): IHistoricalBitcoinLockRecord | undefined {
    const lockId = this.getCanonicalLockId(utxoId);
    const recovered = this.historyReplay?.locksByLockId[lockId];
    if (recovered) return recovered;
    const live = this.locksByLockId[lockId];
    return live ? this.createDetachedRecord(live) : undefined;
  }

  private async prepareHistoryRecoveryLock(lock: IBitcoinLockRecord, lockQueueOwnerUuid?: string): Promise<void> {
    if (!this.historyReplay) return;

    const lockId = lock.lockId;
    if (lockId === undefined || this.historyReplay.locksByLockId[lockId] || this.isRetiredHistoryRecord(lock)) {
      return;
    }

    if (this.historyReplay.purpose === 'operational-repair') {
      await this.waitForLockIdle(lock, lock.uuid === lockQueueOwnerUuid);
    }
    const snapshot = this.createDetachedRecord(lock);
    this.historyReplay.locksByLockId[lockId] = snapshot;
    for (const utxo of this.utxoTracking.getUtxosForLock(lockId)) {
      this.historyReplay.utxos.add(utxo);
    }
    const release = this.releases.getActiveForLock(lock);
    if (release) {
      this.historyReplay.releasesById[release.id] = { ...release, inputUtxoIds: [...release.inputUtxoIds] };
    }
  }

  private toDurableRecord(
    record: IHistoricalBitcoinLockRecord,
    lockId = this.getCanonicalLockId(record.utxoId),
  ): IBitcoinLockRecord {
    const {
      utxoId,
      removalTick: _removalTick,
      satoshis: _satoshis,
      migratedFissionSatoshis: _migratedFissionSatoshis,
      lockedTargetPrice: _lockedTargetPrice,
      liquidityPromised: _liquidityPromised,
      ratchets: _ratchets,
      ...durable
    } = record;
    return {
      ...durable,
      lockId,
    };
  }

  private getCanonicalLockId(utxoId: number): number {
    return this.historyReplay?.lockIdByHistoricalUtxoId.get(utxoId) ?? utxoId;
  }

  private resolveHistoricalLockId(lock: IHistoricalBitcoinLock): number {
    const replay = this.historyReplay;
    if (!replay) return lock.utxoId;
    const mapped = replay.lockIdByHistoricalUtxoId.get(lock.utxoId);
    if (mapped !== undefined) return mapped;

    const matchingLock = Object.values(this.locksByLockId).find(candidate => {
      return (
        candidate.lockId !== undefined &&
        candidate.vaultId === lock.vaultId &&
        candidate.scriptDetails?.p2wshScriptHashHex === lock.p2wshScriptHashHex &&
        candidate.scriptDetails.ownerPubkey === lock.ownerPubkey
      );
    });
    const lockId = matchingLock?.lockId ?? lock.utxoId;
    replay.lockIdByHistoricalUtxoId.set(lock.utxoId, lockId);
    return lockId;
  }

  private isRetiredHistoryRecord(lock: Pick<IBitcoinLockRecord, 'status' | 'removalReason'>): boolean {
    return (
      !!lock.removalReason ||
      [BitcoinLockStatus.Released, BitcoinLockStatus.LockFailed, BitcoinLockStatus.LockFailedAcknowledged].includes(
        lock.status,
      )
    );
  }

  private hasCompleteRatchetEconomics(
    record: IHistoricalBitcoinLockRecord,
    chainLiquidityPromised: bigint,
    chainLockedTargetPrice: bigint,
  ): boolean {
    if (!record.ratchets.length) return false;

    let recoveredLiquidity = 0n;
    let previousTargetPrice: bigint | undefined;
    for (let index = 0; index < record.ratchets.length; index += 1) {
      const ratchet = record.ratchets[index];
      recoveredLiquidity = this.getRatchetLiquidity(record.ratchets, index);
      const previousLiquidity = this.getRatchetLiquidity(record.ratchets, index - 1);
      let expectedMint = recoveredLiquidity;
      if (previousTargetPrice !== undefined) {
        if (ratchet.lockedTargetPrice >= previousTargetPrice) {
          expectedMint -= previousLiquidity;
        }
      }
      if (expectedMint < 0n) {
        if (ratchet.mintAmount <= 0n) return false;
      } else if (ratchet.mintAmount !== expectedMint) {
        return false;
      }
      if (ratchet.mintPending < 0n || ratchet.mintPending > ratchet.mintAmount) return false;
      previousTargetPrice = ratchet.lockedTargetPrice;
    }

    const latestTargetPrice = record.ratchets.at(-1)!.lockedTargetPrice;
    return (
      record.liquidityPromised === chainLiquidityPromised &&
      recoveredLiquidity === chainLiquidityPromised &&
      latestTargetPrice === record.lockedTargetPrice &&
      record.lockedTargetPrice === chainLockedTargetPrice
    );
  }

  private getRatchetLiquidity(
    ratchets: readonly IHistoricalBitcoinLockRecord['ratchets'][number][],
    index: number,
  ): bigint {
    if (index < 0) return 0n;

    let liquidity = 0n;
    for (let currentIndex = 0; currentIndex <= index; currentIndex += 1) {
      const ratchet = ratchets[currentIndex];
      if (ratchet.liquidityPromised !== undefined) {
        liquidity = ratchet.liquidityPromised;
      } else if (currentIndex === 0) {
        liquidity = ratchet.mintAmount;
      } else if (ratchet.mintAmount === 0n && ratchet.burned > 0n) {
        liquidity = ratchet.burned;
      } else {
        liquidity += ratchet.mintAmount;
      }
    }
    return liquidity;
  }

  private assertSafePendingMint(record: IHistoricalBitcoinLockRecord): void {
    const totalLiquidity = record.ratchets.reduce((sum, ratchet) => sum + ratchet.mintAmount, 0n);
    const pendingMint = record.ratchets.reduce((sum, ratchet) => sum + ratchet.mintPending, 0n);
    if (record.ratchets.some(ratchet => ratchet.mintPending < 0n)) {
      throw new Error(`Bitcoin lock ${record.utxoId} has a negative recovered pending mint`);
    }
    if (record.ratchets.some(ratchet => ratchet.mintPending > ratchet.mintAmount)) {
      throw new Error(`Bitcoin lock ${record.utxoId} pending mint exceeds recovered liquidity`);
    }
    if (pendingMint > totalLiquidity) {
      throw new Error(`Bitcoin lock ${record.utxoId} pending mint exceeds recovered liquidity`);
    }
  }

  private readUtxoId(event: HistoricalEvent): number | undefined {
    let value: number | null | undefined;
    if (event.section === 'bitcoinLocks') {
      switch (event.method) {
        case 'BitcoinCosignPastDue':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'BitcoinLockBurned':
          value = event.data.utxoId;
          break;
        case 'BitcoinLockTerminated':
          value = event.data.lockId;
          break;
        case 'BitcoinLockCreated':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'BitcoinLockFlexibleChanged':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'BitcoinLockGuaranteeSet':
        case 'BitcoinLockResecuritized':
          value = event.data.lockId;
          break;
        case 'BitcoinSpentAfterRelease':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'BitcoinUtxoCosigned':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'BitcoinUtxoCosignRequested':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'OrphanedUtxoCosigned':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'OrphanedUtxoReceived':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'OrphanedUtxoReleaseRequested':
          value = event.data.lockId ?? event.data.utxoId;
          break;
        case 'BitcoinLockBackfillChanged':
          value = event.data.utxoId;
          break;
        case 'BitcoinLockRatcheted':
          value = event.data.utxoId;
          break;
        case 'SecuritizationIncreased':
          value = event.data.utxoId;
          break;
        case 'UtxoFundedFromCandidate':
          value = event.data.utxoId;
          break;
      }
    } else if (event.section === 'bitcoinUtxos' && event.method === 'UtxoUnwatched') {
      value = event.data.lockId ?? event.data.utxoId;
    } else if (event.section === 'bitcoinUtxos' && event.method === 'UtxoVerified') {
      value = event.data.utxoId;
    } else if (event.section === 'bitcoinUtxos' && event.method === 'UtxoDetected') {
      value = event.data.lockId;
    } else if (event.section === 'mint' && event.method === 'BitcoinMint') {
      value = event.data.lockId ?? event.data.utxoId;
    }
    if (value == null) return;
    const utxoId = Number(value);
    if (Number.isSafeInteger(utxoId)) return utxoId;
    throw new Error(`Historical ${event.section}.${event.method} has an invalid Bitcoin lock id`);
  }

  private getExtrinsicEvents(
    records: readonly NamedBitcoinRecoveryEventRecord[],
    eventIndex: number,
  ): HistoricalEvent[] {
    const phase = records[eventIndex].phase;
    return records
      .filter(record => {
        if (phase.type !== 'ApplyExtrinsic') return record.phase.type === phase.type;
        return record.phase.type === 'ApplyExtrinsic' && record.phase.value === phase.value;
      })
      .map(record => record.event);
  }

  private recordSecuritizationTerm(
    block: IBlockHeaderInfo,
    record: NamedBitcoinRecoveryEventRecord,
    lock: IHistoricalBitcoinLock,
    origin: IBitcoinSecuritizationTerm['origin'],
    netSecurityFee?: bigint,
  ): void {
    const replay = this.historyReplay;
    const coverage = lock.securitizationCoverageMicrogons;
    if (!replay) return;

    const lockId = this.getCanonicalLockId(lock.utxoId);
    const terms = origin === 'created' ? [] : (replay.securitizationTermsByLockId.get(lockId) ?? []);
    const phase = record.phase;
    const extrinsicIndex = phase.type === 'ApplyExtrinsic' ? phase.value : undefined;
    const existing = terms.find(
      term => term.startBlockHash === block.blockHash && term.startExtrinsicIndex === extrinsicIndex,
    );
    const lineage = Object.entries(replay.locksByLockId).map(([lockId, record]) => ({
      lockId: Number(lockId),
      renewedFromLockId: record.renewedFromLockId,
      renewedAtArgonBlock: record.renewedAtArgonBlock,
    }));
    const allTerms = [...replay.securitizationTermsByLockId.values()]
      .flat()
      .toSorted(
        (a, b) =>
          a.startBlockNumber - b.startBlockNumber || (a.startExtrinsicIndex ?? -1) - (b.startExtrinsicIndex ?? -1),
      );
    const previous = allTerms.findLast(
      term =>
        term !== existing &&
        bitcoinGuaranteeLockAt(term, { blockNumber: block.blockNumber, extrinsicIndex }, lineage) === lockId &&
        (term.startBlockNumber < block.blockNumber ||
          (term.startBlockNumber === block.blockNumber && (term.startExtrinsicIndex ?? -1) < (extrinsicIndex ?? -1))),
    );
    const observedNetSecurityFee = bigIntMax(lock.securityFees - lock.couponFeesPaid, 0n);
    let cumulativeNetSecurityFee =
      origin === 'partial-release' && previous ? previous.cumulativeNetSecurityFee : observedNetSecurityFee;
    if (netSecurityFee !== undefined) {
      cumulativeNetSecurityFee = (previous?.cumulativeNetSecurityFee ?? 0n) + netSecurityFee;
    }
    if (previous) {
      Object.assign(previous, {
        endTick: block.tick,
        endBlockNumber: block.blockNumber,
        endBlockHash: block.blockHash,
        endExtrinsicIndex: extrinsicIndex,
        endReason: origin === 'partial-release' ? ('partial-release' as const) : ('resecuritized' as const),
      });
    }
    const term: IBitcoinSecuritizationTerm = {
      lockId,
      termIndex: existing?.termIndex ?? terms.length,
      origin: existing?.origin ?? origin,
      startTick: block.tick,
      startBlockNumber: block.blockNumber,
      startBlockHash: block.blockHash,
      startExtrinsicIndex: extrinsicIndex,
      securitizedSatoshis: lock.securitizedSatoshis,
      securitizationCoverageMicrogons: coverage,
      netSecurityFee,
      cumulativeNetSecurityFee,
      addedNetSecurityFee:
        origin === 'partial-release'
          ? 0n
          : bigIntMax(cumulativeNetSecurityFee - (previous?.cumulativeNetSecurityFee ?? 0n), 0n),
    };
    if (existing) terms[terms.indexOf(existing)] = term;
    else terms.push(term);
    replay.securitizationTermsByLockId.set(lockId, terms);
    reconcileSecuritizationTerms([...replay.securitizationTermsByLockId.values()].flat(), lineage);
  }

  private updateCurrentSecuritizationTerm(lock: IHistoricalBitcoinLock, updateFees = true): void {
    const terms = this.historyReplay?.securitizationTermsByLockId.get(this.getCanonicalLockId(lock.utxoId));
    const current = terms?.at(-1);
    if (!current) return;

    const previousCumulativeFee = terms?.at(-2)?.cumulativeNetSecurityFee ?? 0n;
    current.securitizedSatoshis = lock.securitizedSatoshis;
    current.securitizationCoverageMicrogons = lock.securitizationCoverageMicrogons;
    if (!updateFees) return;
    current.cumulativeNetSecurityFee = bigIntMax(lock.securityFees - lock.couponFeesPaid, 0n);
    current.addedNetSecurityFee = bigIntMax(current.cumulativeNetSecurityFee - previousCumulativeFee, 0n);
  }

  private async getEventTimeSecurityFeeCoupon(args: {
    api: ArgonApi;
    records: readonly NamedBitcoinRecoveryEventRecord[];
    eventIndex: number;
    vaultId: number;
    grossFee: bigint;
    recordedCoupon: bigint;
  }): Promise<bigint> {
    const { api, records, eventIndex, vaultId, grossFee, recordedCoupon } = args;
    if (this.historyReplay?.ownedVaultId === vaultId) return grossFee;

    const precedingEvent = records[eventIndex - 1]?.event;
    if (
      precedingEvent?.section === 'vaults' &&
      precedingEvent.method === 'FundsLocked' &&
      precedingEvent.data.vaultId === vaultId &&
      precedingEvent.data.didUseFeeCoupon === true
    ) {
      return grossFee;
    }

    const feePayer = this.readTransactionPayer(records, eventIndex);
    if (!feePayer || grossFee <= 0n) return recordedCoupon;

    const vault = await api.query.vaults.vaultsById(vaultId);
    if (!vault || vault.operatorAccountId.toString() !== feePayer) return recordedCoupon;
    return grossFee;
  }

  private closeSecuritizationTerm(block: IBlockHeaderInfo, record: NamedBitcoinRecoveryEventRecord): void {
    const replay = this.historyReplay;
    const utxoId = this.readUtxoId(record.event);
    if (!replay || utxoId === undefined) return;

    const phase = record.phase;
    const extrinsicIndex = phase.type === 'ApplyExtrinsic' ? phase.value : undefined;
    const lineage = Object.entries(replay.locksByLockId).map(([lockId, record]) => ({
      lockId: Number(lockId),
      renewedFromLockId: record.renewedFromLockId,
      renewedAtArgonBlock: record.renewedAtArgonBlock,
    }));
    const term = [...replay.securitizationTermsByLockId.values()]
      .flat()
      .findLast(
        term =>
          bitcoinGuaranteeLockAt(term, { blockNumber: block.blockNumber, extrinsicIndex }, lineage) ===
          this.getCanonicalLockId(utxoId),
      );
    if (!term) return;
    Object.assign(term, {
      endTick: block.tick,
      endBlockNumber: block.blockNumber,
      endBlockHash: block.blockHash,
      endExtrinsicIndex: phase.type === 'ApplyExtrinsic' ? phase.value : undefined,
      endReason: 'released' as const,
    });
  }

  private readTerminalRedemption(
    records: readonly NamedBitcoinRecoveryEventRecord[],
    operationEventIndex: number,
    ownerAccount: string,
  ): bigint {
    const phase = records[operationEventIndex].phase;
    let redemptionAmount: bigint | undefined;
    for (let index = operationEventIndex - 1; index >= 0; index--) {
      const record = records[index];
      if (record.phase.type !== phase.type) break;
      if (
        phase.type === 'ApplyExtrinsic' &&
        record.phase.type === 'ApplyExtrinsic' &&
        record.phase.value !== phase.value
      ) {
        break;
      }

      const { event } = record;
      if (
        event.section === 'bitcoinLocks' &&
        (event.method === 'BitcoinLockBurned' ||
          event.method === 'BitcoinUtxoCosigned' ||
          event.method === 'BitcoinSpentAfterRelease' ||
          event.method === 'BitcoinLockTerminated')
      ) {
        break;
      }
      if (event.section !== 'balances' || event.method !== 'BurnedHeld') continue;
      const { who, reason, amount } = event.data;
      if (who !== ownerAccount) continue;
      if (reason.type !== 'BitcoinLocks' || reason.value.type !== 'ReleaseBitcoinLock') continue;
      if (redemptionAmount !== undefined) throw new Error('Bitcoin terminal repayment has multiple owner burns');
      redemptionAmount = amount;
    }
    // Older burn hooks debit only the vault; later hooks emit the owner's held burn before termination.
    return redemptionAmount ?? 0n;
  }

  private readTransactionFee(
    records: readonly NamedBitcoinRecoveryEventRecord[],
    operationEventIndex: number,
  ): bigint | undefined {
    const feeRecord = this.findTransactionFeeRecord(records, operationEventIndex);
    if (!feeRecord) return;

    const payer = feeRecord.event.data.who;
    const ownedAccounts = new Set([
      this.walletKeys.defaultArgonAddress,
      this.walletKeys.miningBotAddress,
      this.walletKeys.operationalAddress,
    ]);
    return ownedAccounts.has(payer) ? feeRecord.event.data.actualFee : 0n;
  }

  private readTransactionPayer(
    records: readonly NamedBitcoinRecoveryEventRecord[],
    operationEventIndex: number,
  ): string | undefined {
    return this.findTransactionFeeRecord(records, operationEventIndex)?.event.data.who;
  }

  private findTransactionFeeRecord(
    records: readonly NamedBitcoinRecoveryEventRecord[],
    operationEventIndex: number,
  ):
    | (NamedBitcoinRecoveryEventRecord & {
        event: Extract<HistoricalEvent, { section: 'transactionPayment'; method: 'TransactionFeePaid' }>;
      })
    | undefined {
    const phase = records[operationEventIndex].phase;
    if (phase.type !== 'ApplyExtrinsic') return;

    return records.find(
      (
        record,
      ): record is NamedBitcoinRecoveryEventRecord & {
        event: Extract<HistoricalEvent, { section: 'transactionPayment'; method: 'TransactionFeePaid' }>;
      } =>
        record.phase.type === 'ApplyExtrinsic' &&
        record.phase.value === phase.value &&
        record.event.section === 'transactionPayment' &&
        record.event.method === 'TransactionFeePaid',
    );
  }

  private async applyScopedMint(
    record: IHistoricalBitcoinLockRecord,
    amount: bigint,
    api: ArgonApi,
    table: BitcoinLocksTable,
  ): Promise<void> {
    const recovered = this.createDetachedRecord(record);
    const pendingMint = recovered.ratchets.reduce((sum, ratchet) => sum + ratchet.mintPending, 0n);
    const chainPendingMints = await getHistoricalBitcoinPendingMints(api, recovered.utxoId);
    const chainPendingMint = chainPendingMints.reduce((sum, pending) => sum + pending, 0n);
    if (chainPendingMint > pendingMint) {
      throw new Error(`Bitcoin lock ${record.utxoId} pending mint exceeds recovered history`);
    }
    this.assertSafePendingMint(recovered);
    if (chainPendingMint === pendingMint) return;

    if (amount > pendingMint) {
      throw new Error(`Bitcoin lock ${record.utxoId} mint exceeds recovered pending liquidity`);
    }
    if (pendingMint - amount < chainPendingMint) {
      throw new Error(`Bitcoin lock ${record.utxoId} scoped mint falls below canonical pending liquidity`);
    }

    let remaining = amount;
    for (const ratchet of recovered.ratchets) {
      if (remaining === 0n) break;

      const fulfilled = bigIntMin(ratchet.mintPending, remaining);
      ratchet.mintPending -= fulfilled;
      remaining -= fulfilled;
    }

    this.assertSafePendingMint(recovered);
    this.applyRecoveredRecord(recovered);
  }

  private async reconcilePendingMint(
    record: IHistoricalBitcoinLockRecord,
    api: ArgonApi,
    lockQueueOwnerUuid?: string,
  ): Promise<void> {
    const recovered = this.createDetachedRecord(record);
    const chainPendingMints = await getHistoricalBitcoinPendingMints(api, recovered.utxoId);
    const chainPendingMint = chainPendingMints.reduce((sum, amount) => sum + amount, 0n);
    const recoveredPendingMint = recovered.ratchets.reduce((sum, ratchet) => sum + ratchet.mintPending, 0n);
    if (chainPendingMint > recoveredPendingMint) {
      const liveLock = this.locksByLockId[this.getCanonicalLockId(record.utxoId)];
      if (liveLock) await this.prepareHistoryRecoveryLock(liveLock, lockQueueOwnerUuid);
      throw new Error(`Bitcoin lock ${record.utxoId} pending mint exceeds recovered history`);
    }
    this.assertSafePendingMint(recovered);
    if (chainPendingMint === recoveredPendingMint) return;

    const liveLock = this.locksByLockId[this.getCanonicalLockId(record.utxoId)];
    if (liveLock) await this.prepareHistoryRecoveryLock(liveLock, lockQueueOwnerUuid);
    let fulfilled = recoveredPendingMint - chainPendingMint;
    for (const ratchet of recovered.ratchets) {
      if (fulfilled <= 0n) break;
      const fulfilledFromRatchet = bigIntMin(ratchet.mintPending, fulfilled);
      ratchet.mintPending -= fulfilledFromRatchet;
      fulfilled -= fulfilledFromRatchet;
    }
    this.assertSafePendingMint(recovered);
    this.applyRecoveredRecord(recovered);
  }

  private get locksByLockId(): Record<number, IBitcoinLockRecord> {
    return this.getLocksByLockId();
  }

  private get pendingLocks(): IBitcoinLockRecord[] {
    return this.getPendingLocks();
  }
}

type BitcoinRecoveryEventRecord = RuntimeSystemEventRecord;
type NamedBitcoinRecoveryEventRecord = RuntimeSystemEventRecord & { event: HistoricalEvent };
