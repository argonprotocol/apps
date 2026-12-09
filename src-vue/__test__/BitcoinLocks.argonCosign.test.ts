import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed, reactive } from 'vue';
import { BitcoinLock, createRuntimeExtrinsicError } from '@argonprotocol/apps-core';
import { getOfflineRegistry, hexToU8a } from '@argonprotocol/mainchain';
import { BitcoinNetwork, HDKey } from '@argonprotocol/bitcoin';
import { BitcoinSigner } from '../lib/BitcoinSigner.ts';
import { type ArgonClient, BlockWatch, Currency as CurrencyBase } from '@argonprotocol/apps-core';
import BitcoinLocks from '../lib/BitcoinLocks.ts';
import type { Db } from '../lib/Db.ts';
import type { TransactionTracker } from '../lib/TransactionTracker.ts';
import type { TransactionInfo } from '../lib/TransactionInfo.ts';
import type { WalletKeys } from '../lib/WalletKeys.ts';
import type BitcoinMempool from '../lib/BitcoinMempool.ts';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import { BitcoinUtxoSpendStatus, BitcoinUtxoStatus, type IBitcoinUtxoRecord } from '../lib/db/BitcoinUtxosTable.ts';
import {
  BitcoinReleaseKind,
  BitcoinReleaseStatus,
  type IBitcoinReleaseRecord,
} from '../interfaces/IBitcoinReleaseRecord.ts';
import { TransactionStatus } from '../lib/db/TransactionsTable.ts';
import { createCurrentLock, historyBlock } from './helpers/bitcoin.ts';
import { createTestDb } from './helpers/db.ts';
import { WalletForBitcoin } from '../lib/WalletForBitcoin.ts';
import { getMainchainClient } from '../stores/mainchain.ts';

vi.mock('../stores/mainchain.ts', () => ({
  getMainchainClient: vi.fn(async () => ({})),
}));

type IBitcoinLocksTestTarget = {
  checkIncomingArgonBlock(header: { blockHash: string; blockNumber: number }): Promise<boolean>;
  checkIncomingArgonBlocks(headers: { blockHash: string; blockNumber: number }[]): Promise<void>;
  checkForMissingBitcoinLockState(lock: IBitcoinLockRecord): Promise<void>;
  failPendingLock(uuid: string, error: unknown): Promise<void>;
};

describe('BitcoinLocks Argon cosign gating', () => {
  afterEach(() => vi.restoreAllMocks());

  it('updates a mounted wallet when Fissions allocate and release its current Lock', async () => {
    const db = await createTestDb();
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'wallet-lock',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const fundedLock = createCurrentLock({ fundedSatoshis: 10_000n });
    const record = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: fundedLock,
    });
    await db.bitcoinLocksTable.updateFromCurrentLock(record, fundedLock);
    const fundingUtxo = {
      id: 1,
      lockId: record.lockId!,
      status: BitcoinUtxoStatus.FundingUtxo,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      satoshis: 10_000n,
    } as IBitcoinUtxoRecord;
    let eventMethod = 'FissionCreated';
    let eventAccount = fundedLock.ownerAccount;
    let currentLock = createCurrentLock({ fundedSatoshis: 10_000n, fissionedSatoshis: 6_000n });
    const orphanEntries = vi.fn(async () => []);
    const blockApi = {
      query: {
        bitcoinUtxos: { confirmedBitcoinBlockTip: vi.fn().mockResolvedValue(null) },
        bitcoinLocks: { orphanedUtxosByAccount: { entries: orphanEntries } },
      },
    };
    const blockWatch = {
      finalizedBlockHeader: historyBlock(105),
      getFinalizedApi: vi.fn(async () => blockApi),
      getHeaderByBlockNumber: vi.fn(async (blockNumber: number) => ({ blockNumber, blockHash: `0x${blockNumber}` })),
      getEventsWithSpec: vi.fn(async () => ({
        api: blockApi,
        events: [{ event: { section: 'bitcoinFissions', method: eventMethod, data: { accountId: eventAccount } } }],
        specVersion: 159,
      })),
    } as unknown as BlockWatch;
    const store = new BitcoinLocks(
      Promise.resolve(db),
      { defaultArgonAddress: fundedLock.ownerAccount } as WalletKeys,
      blockWatch,
      Object.create(null) as CurrencyBase,
      Object.create(null) as TransactionTracker,
    );
    store.data.locksByLockId[record.lockId!] = record;
    store.utxoTracking.load([fundingUtxo]);
    const readLock = vi.spyOn(BitcoinLock, 'get').mockImplementation(async () => currentLock as BitcoinLock);
    vi.spyOn(store.releases, 'recoverPendingOrphanCosignEvents').mockResolvedValue(undefined);
    vi.spyOn(store.releases, 'reconcileDepositReleases').mockResolvedValue(undefined);
    vi.spyOn(store.utxoTracking, 'observeMempoolFunding').mockResolvedValue(undefined);
    vi.spyOn(store.releases, 'reconcileLockRelease').mockResolvedValue(undefined);
    const wallet = new WalletForBitcoin(
      () => store,
      () => record.ownerAccount!,
      Object.create(null) as never,
    );

    expect(wallet.getSendableChannels()).toEqual([record]);
    await (store as unknown as IBitcoinLocksTestTarget).checkIncomingArgonBlock({
      blockNumber: 102,
      blockHash: '0x102',
    });
    expect(record.fissionedSatoshis).toBe(6_000n);
    expect(wallet.getSendableChannels()).toEqual([record]);
    expect(orphanEntries).not.toHaveBeenCalled();

    eventAccount = 'unrelated-synthetic-account';
    currentLock = createCurrentLock({ fundedSatoshis: 10_000n, fissionedSatoshis: 1_000n });
    const readsBeforeUnrelated = readLock.mock.calls.length;
    await (store as unknown as IBitcoinLocksTestTarget).checkIncomingArgonBlock({
      blockNumber: 103,
      blockHash: '0x103',
    });
    expect(readLock).toHaveBeenCalledTimes(readsBeforeUnrelated);
    expect(record.fissionedSatoshis).toBe(6_000n);

    eventAccount = fundedLock.ownerAccount;
    eventMethod = 'FissionRepaid';
    currentLock = createCurrentLock({ fundedSatoshis: 10_000n, fissionedSatoshis: 3_000n });
    await (store as unknown as IBitcoinLocksTestTarget).checkIncomingArgonBlock({
      blockNumber: 104,
      blockHash: '0x104',
    });
    expect(record.fissionedSatoshis).toBe(3_000n);
    expect(wallet.getSendableChannels()).toEqual([record]);

    eventMethod = 'FissionClosed';
    currentLock = createCurrentLock({ fundedSatoshis: 10_000n, fissionedSatoshis: 0n });
    await (store as unknown as IBitcoinLocksTestTarget).checkIncomingArgonBlock({
      blockNumber: 105,
      blockHash: '0x105',
    });
    expect(record.fissionedSatoshis).toBe(0n);
    expect(wallet.getSendableChannels()).toEqual([record]);
  });

  it('preserves the runtime coupon amount when a member Lock is finalized', async () => {
    const db = await createTestDb();
    const defaultAccount = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'member-lock',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const store = new BitcoinLocks(
      Promise.resolve(db),
      { defaultArgonAddress: defaultAccount } as WalletKeys,
      { getHeader: vi.fn(async () => historyBlock(159)) } as unknown as BlockWatch,
      {} as CurrencyBase,
      {} as TransactionTracker,
    );
    store.data.pendingLocks = [pending];
    const currentLock = new BitcoinLock(
      createCurrentLock({
        lockId: 7,
        ownerAccount: defaultAccount,
        securityFees: 3_000_000n,
        couponFeesPaid: 1_000_000n,
      }),
    );

    const finalized = await store.finalizeCreatedLock(pending.uuid, currentLock, {
      tx: { id: 1, blockHeight: 159, blockHash: '0x159', blockExtrinsicIndex: 2 },
      txResult: {},
    } as TransactionInfo);

    expect(finalized.securityFees).toBe(3_000_000n);
    expect(finalized.couponFeesPaid).toBe(1_000_000n);
    expect((await db.bitcoinLocksTable.getByLockId(7))?.couponFeesPaid).toBe(1_000_000n);
    expect((await db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(defaultAccount))?.terms).toEqual([
      expect.objectContaining({
        lockId: 7,
        cumulativeNetSecurityFee: 2_000_000n,
        addedNetSecurityFee: 2_000_000n,
      }),
    ]);
  });

  it('formats block extrinsic errors with the concrete error name', () => {
    expect(
      BitcoinLocks.formatBlockExtrinsicError({
        errorCode: 'bitcoinLocks.InsufficientVaultFunds',
        details: '',
        message: 'bitcoinLocks.InsufficientVaultFunds',
      }),
    ).toBe('InsufficientVaultFunds');
  });

  it('shows the readable saved failure instead of its technical metadata description', () => {
    const error = createRuntimeExtrinsicError(
      { registry: getOfflineRegistry() },
      { errorCode: 'bitcoinLocks.AccountWouldGoBelowMinimumBalance' },
    );
    const storedError = BitcoinLocks.toBlockExtrinsicErrorJson(error);

    expect(storedError.details).toContain('existential');
    expect(BitcoinLocks.formatBlockExtrinsicError(storedError)).toBe(
      'Your account needs to keep a minimum balance. Reduce the amount and try again.',
    );
  });

  it('marks a pending lock failed when the finalized lock request rejects with an extrinsic error', async () => {
    const lock = createLock({
      uuid: 'failed-lock',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      lockId: undefined,
    });
    const extrinsicError = new Error('bitcoinLocks.InsufficientVaultFunds') as Error & {
      errorCode?: string;
      details?: string;
    };
    extrinsicError.errorCode = 'bitcoinLocks.InsufficientVaultFunds';
    extrinsicError.details = 'bitcoinLocks.InsufficientVaultFunds';
    const blockWatch = Object.assign(Object.create(null), {
      start: async () => undefined,
      events: { on: () => () => undefined },
      bestBlockHeader: { blockNumber: 0, blockHash: '0x0' },
    }) as BlockWatch;
    const store = new BitcoinLocks(
      Promise.resolve({} as Db),
      Object.create(null) as WalletKeys,
      blockWatch,
      Object.create(null) as CurrencyBase,
      Object.create(null) as TransactionTracker,
    );
    store.data.pendingLocks = [lock];
    store.data.readiness = 'ready';
    const setLockFailed = vi.fn<(...args: any[]) => Promise<void>>().mockResolvedValue(undefined);
    Object.assign(store, {
      getTable: vi.fn().mockResolvedValue({
        setLockFailed,
      }),
    });
    const testStore = store as unknown as IBitcoinLocksTestTarget;

    await testStore.failPendingLock(lock.uuid, extrinsicError);

    expect(setLockFailed).toHaveBeenCalledWith(lock, {
      errorCode: 'bitcoinLocks.InsufficientVaultFunds',
      details: 'bitcoinLocks.InsufficientVaultFunds',
      message: 'bitcoinLocks.InsufficientVaultFunds',
    });
    expect(store.data.financialRevision).toBe(1);
  });

  it('stores the cosign only after a later sync sees it in finalized Argon state', async () => {
    const lock = createLock();
    const release = createRelease();
    const releaseCosignOnChain = {
      blockHeight: 77,
      signatures: [new Uint8Array([7, 8, 9])],
    };
    const recordVaultCosign = vi.fn<(...args: any[]) => Promise<void>>().mockResolvedValue(undefined);
    const findVaultCosignatures = vi
      .spyOn(BitcoinLock, 'findVaultCosignatures')
      .mockResolvedValueOnce(undefined)
      .mockImplementation(async () => releaseCosignOnChain);
    const store = new BitcoinLocks(
      Promise.resolve({} as Db),
      { canSign: true } as WalletKeys,
      { bestBlockHeader: { blockNumber: 0 }, finalizedBlockHeader: { blockNumber: 0, frameId: 0 } } as BlockWatch,
      {} as CurrencyBase,
      {} as TransactionTracker,
    );
    vi.spyOn(store.releases, 'getActiveForLock').mockReturnValue(release);
    vi.spyOn(store.releases, 'recordVaultCosign').mockImplementation(recordVaultCosign);
    await store.releases.syncLockVaultCosign(lock);
    expect(findVaultCosignatures).toHaveBeenCalledTimes(1);
    expect(recordVaultCosign).not.toHaveBeenCalled();

    await store.releases.syncLockVaultCosign(lock);
    expect(findVaultCosignatures).toHaveBeenCalledTimes(2);
    expect(recordVaultCosign).toHaveBeenCalledWith(release, {
      vaultSignatures: releaseCosignOnChain.signatures,
      cosignBlockNumber: releaseCosignOnChain.blockHeight,
    });
  });

  it('retries a failed finalized settlement block without dropping the rest of its batch', async () => {
    const lock = createLock();
    const release = createRelease();
    const blockApi = {
      query: {
        bitcoinLocks: { orphanedUtxosByAccount: { entries: vi.fn().mockResolvedValue([]) } },
        bitcoinUtxos: { confirmedBitcoinBlockTip: vi.fn().mockResolvedValue(null) },
      },
    };
    const settlementEvent = {
      event: {
        section: 'bitcoinLocks',
        method: 'BitcoinSpentAfterRelease',
        data: { lockId: lock.lockId, releaseNumber: release.releaseNumber, bitcoinHeight: 100n },
      },
      phase: { type: 'ApplyExtrinsic', value: 2 },
    };
    const requestedBlocks: number[] = [];
    const blockWatch = {
      finalizedBlockHeader: historyBlock(105),
      getFinalizedApi: vi.fn(async () => blockApi),
      getEventsWithSpec: vi.fn(async (header: { blockNumber: number }) => {
        requestedBlocks.push(header.blockNumber);
        return { api: blockApi, events: header.blockNumber === 102 ? [settlementEvent] : [], specVersion: 159 };
      }),
    } as unknown as BlockWatch;
    const store = new BitcoinLocks(
      Promise.resolve({} as Db),
      Object.create(null) as WalletKeys,
      blockWatch,
      Object.create(null) as CurrencyBase,
      Object.create(null) as TransactionTracker,
    );
    store.data.locksByLockId = { [lock.lockId!]: lock };
    store.releases.data.releasesById = { [release.id]: release };
    vi.spyOn(store.releases, 'recoverPendingOrphanCosignEvents').mockResolvedValue(undefined);
    vi.spyOn(store.utxoTracking, 'syncArgonOrphans').mockResolvedValue([]);
    vi.spyOn(store.releases, 'reconcileDepositReleases').mockResolvedValue(undefined);
    vi.spyOn(store.releases, 'reconcileLockRelease').mockResolvedValue(undefined);
    vi.spyOn(store.utxoTracking, 'observeMempoolFunding').mockResolvedValue(undefined);
    const settle = vi
      .spyOn(store.releases, 'completeLockReleaseFromArgon')
      .mockRejectedValueOnce(new Error('local settlement unavailable'))
      .mockResolvedValue(undefined);
    const testStore = store as unknown as IBitcoinLocksTestTarget;

    await expect(
      testStore.checkIncomingArgonBlocks([
        { blockNumber: 102, blockHash: '0x102' },
        { blockNumber: 103, blockHash: '0x103' },
        { blockNumber: 104, blockHash: '0x104' },
      ]),
    ).resolves.toBeUndefined();
    expect(store.data.latestArgonBlock).toBeUndefined();

    await expect(
      testStore.checkIncomingArgonBlocks([{ blockNumber: 105, blockHash: '0x105' }]),
    ).resolves.toBeUndefined();
    expect(settle).toHaveBeenCalledTimes(2);
    expect(requestedBlocks).toEqual([102, 102, 103, 104, 105]);
    expect(store.data.latestArgonBlock).toEqual({ blockNumber: 105, blockHash: '0x105' });
  });

  it('refreshes visible funding while an older event block is unavailable and preserves it when that block returns', async () => {
    const db = await createTestDb();
    const unfunded = createCurrentLock({ fundedSatoshis: 0n, fundingUtxos: [] });
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'funding-during-event-outage',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: unfunded.securitizedSatoshis,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: unfunded.vaultId,
    });
    const record = await db.bitcoinLocksTable.finalizePending({ uuid: pending.uuid, lock: unfunded });
    const funded = createCurrentLock();
    let currentLock = funded;
    let currentHeight = 1_006;
    let currentStateUnavailable = true;
    let eventsUnavailable = true;
    let orphansUnavailable = true;
    const currentApi = {
      query: {
        bitcoinUtxos: { confirmedBitcoinBlockTip: async () => ({ blockHeight: currentHeight }) },
        bitcoinLocks: {
          orphanedUtxosByAccount: {
            entries: async () => {
              if (orphansUnavailable) throw new Error('Orphan pagination unavailable');
              return [];
            },
          },
        },
      },
    };
    const historicalApi = {
      query: { bitcoinUtxos: { confirmedBitcoinBlockTip: async () => ({ blockHeight: 1_000 }) } },
    };
    const blockWatch = {
      finalizedBlockHeader: historyBlock(105),
      getFinalizedApi: async () => {
        if (currentStateUnavailable) throw new Error('Current state temporarily unavailable');
        return currentApi;
      },
      getEventsWithSpec: async () => {
        if (eventsUnavailable) throw new Error('Historical events unavailable');
        return {
          api: historicalApi,
          events: [{ event: { section: 'bitcoinUtxos', method: 'UtxoDetected', data: { lockId: record.lockId } } }],
        };
      },
    } as unknown as BlockWatch;
    const store = new BitcoinLocks(
      Promise.resolve(db),
      { defaultArgonAddress: funded.ownerAccount } as WalletKeys,
      blockWatch,
      {} as CurrencyBase,
      {} as TransactionTracker,
      { getAddressUtxos: async () => [] } as unknown as BitcoinMempool,
    );
    store.data = reactive(store.data);
    store.utxoTracking.data = reactive(store.utxoTracking.data);
    store.data.readiness = 'ready';
    store.data.oracleBitcoinBlockHeight = 1_000;
    store.data.locksByLockId[record.lockId!] = record;
    const lock = store.data.locksByLockId[record.lockId!];
    const output = funded.fundingUtxos[0];
    await store.utxoTracking.upsertUtxoRecord(
      lock,
      { txid: output.utxoRef.txid, vout: output.utxoRef.vout, satoshis: output.satoshis },
      {
        mempoolObservation: {
          txid: output.utxoRef.txid,
          vout: output.utxoRef.vout,
          satoshis: output.satoshis,
          isConfirmed: true,
          confirmations: 1,
          transactionBlockHeight: 1_006,
          transactionBlockTime: 1_710_000_000,
          argonBitcoinHeight: 1_000,
        },
      },
    );
    vi.spyOn(BitcoinLock, 'get').mockImplementation(async api => {
      return new BitcoinLock(api === currentApi ? currentLock : funded);
    });
    const wallet = new WalletForBitcoin(
      () => store,
      () => funded.ownerAccount,
      {} as never,
    );
    const pendingFunding = computed(() => wallet.getPendingInboundUtxos());
    const availableFunding = computed(() =>
      wallet.getSendableChannels().reduce((sum, channel) => sum + channel.fundedSatoshis, 0n),
    );
    const testStore = store as unknown as IBitcoinLocksTestTarget;

    expect(pendingFunding.value.map(utxo => utxo.satoshis)).toEqual([10_000n]);
    await testStore.checkIncomingArgonBlocks([historyBlock(102)]);
    expect(pendingFunding.value.map(utxo => utxo.satoshis)).toEqual([10_000n]);
    expect(store.data.oracleBitcoinBlockHeight).toBe(1_000);

    currentStateUnavailable = false;
    await testStore.checkIncomingArgonBlocks([historyBlock(103)]);
    expect(pendingFunding.value).toEqual([]);
    expect(availableFunding.value).toBe(10_000n);
    expect((await db.bitcoinLocksTable.getByLockId(lock.lockId!))?.fundedSatoshis).toBe(10_000n);
    expect(store.data.oracleBitcoinBlockHeight).toBe(1_006);
    expect(store.data.latestArgonBlock).toBeUndefined();
    expect(store.data.isReconciliationPending).toBe(true);

    currentHeight = 1_007;
    orphansUnavailable = false;
    currentLock = createCurrentLock({
      fundedSatoshis: 12_000n,
      fundingUtxos: [...funded.fundingUtxos, { utxoRef: { txid: '1'.repeat(64), vout: 0 }, satoshis: 2_000n }],
    });
    await testStore.checkIncomingArgonBlocks([historyBlock(104)]);
    expect(availableFunding.value).toBe(12_000n);
    expect(store.data.isReconciliationPending).toBe(false);

    eventsUnavailable = false;
    await testStore.checkIncomingArgonBlocks([historyBlock(105)]);
    expect(pendingFunding.value).toEqual([]);
    expect(availableFunding.value).toBe(12_000n);
    expect((await db.bitcoinLocksTable.getByLockId(lock.lockId!))?.fundedSatoshis).toBe(12_000n);
    expect(store.data.oracleBitcoinBlockHeight).toBe(1_007);
    expect(store.data.latestArgonBlock?.blockNumber).toBe(105);
    await store.shutdown();
    await db.close();
  });

  it('subscribes to orphan counters for every vault receiving an owner return request', async () => {
    const ownerAccount = createLock().ownerAccount!;
    const firstLock = createLock({ lockId: 11, vaultId: 1 });
    const secondLock = createLock({ uuid: 'lock-2', lockId: 12, vaultId: 2 });
    const sameVaultLock = createLock({ uuid: 'lock-3', lockId: 13, vaultId: 1 });
    const subscribe = vi.fn(async (_keys: unknown, callback: (orphans: null[]) => void) => {
      callback([]);
      return vi.fn();
    });
    const client = {
      query: { bitcoinLocks: { orphanedUtxosByAccount: { multi: subscribe } } },
    } as unknown as ArgonClient;
    const store = new BitcoinLocks(
      Promise.resolve({} as Db),
      { defaultArgonAddress: ownerAccount } as WalletKeys,
      { bestBlockHeader: { blockNumber: 100 } } as BlockWatch,
      {} as CurrencyBase,
      {} as TransactionTracker,
    );
    store.data.locksByLockId = { 11: firstLock, 12: secondLock, 13: sameVaultLock };
    const orphanUtxos = [
      createFundingUtxo({ lockId: 11, activeReleaseId: 'orphan-release-1' }),
      createFundingUtxo({ id: 2, lockId: 12, vout: 1, activeReleaseId: 'orphan-release-2' }),
      createFundingUtxo({ id: 3, lockId: 13, vout: 2, activeReleaseId: 'orphan-release-3' }),
    ];
    store.utxoTracking.load(orphanUtxos);
    store.releases.data.releasesById = Object.fromEntries(
      orphanUtxos.map((utxo, index) => {
        const release = createRelease({
          id: `orphan-release-${index + 1}`,
          kind: BitcoinReleaseKind.Orphan,
          lockId: utxo.lockId,
          inputUtxoIds: [utxo.id],
        });
        return [release.id, release];
      }),
    );

    await store.releases.syncOrphanCosignCounterSubscriptions(client);

    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(subscribe.mock.calls.map(([keys]) => keys)).toEqual([
      [
        [ownerAccount, { txid: orphanUtxos[0].txid, outputIndex: orphanUtxos[0].vout }],
        [ownerAccount, { txid: orphanUtxos[2].txid, outputIndex: orphanUtxos[2].vout }],
      ],
      [[ownerAccount, { txid: orphanUtxos[1].txid, outputIndex: orphanUtxos[1].vout }]],
    ]);
  });

  it('starts cosign observation after finalization and preserves self-Vault signing', async () => {
    const db = await createTestDb();
    const walletKeys = { canSign: false };
    const lock = createLock({ status: BitcoinLockStatus.LockFunded });
    lock.activeReleaseId = undefined;
    const store = new BitcoinLocks(
      Promise.resolve(db),
      walletKeys as WalletKeys,
      {
        bestBlockHeader: { blockNumber: 100 },
        getFinalizedApi: async () => ({
          query: {
            bitcoinLocks: {
              orphanedUtxosByAccount: async () => ({
                lockId: lock.lockId,
                cosignRequest: { toScriptPubkey: hexToU8a('0x0014abcd'), bitcoinNetworkFee: 10n },
              }),
            },
          },
        }),
      } as unknown as BlockWatch,
      {} as CurrencyBase,
      {} as TransactionTracker,
    );
    store.data.locksByLockId = { [lock.lockId!]: lock };

    const orphan = await db.bitcoinUtxosTable.insert({
      lockId: lock.lockId!,
      txid: 'b'.repeat(64),
      vout: 1,
      satoshis: 2_000n,
      network: lock.network,
      status: BitcoinUtxoStatus.Orphaned,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-01-01T00:00:00Z'),
      firstSeenBitcoinHeight: 100,
    });
    store.utxoTracking.load([orphan]);
    const release = await store.releases.createDepositRelease(orphan, {
      id: 'self-vault-orphan-release',
      sendId: 'self-vault-orphan-release',
      kind: BitcoinReleaseKind.Orphan,
      lockId: lock.lockId!,
      status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
      inputUtxoIds: [orphan.id],
      toScriptPubkey: '0x0014abcd',
      bitcoinNetworkFee: 10n,
      destinationSatoshis: 1_990n,
      changeSatoshis: 0n,
      vaultSignatures: [],
    });

    const subscribe = vi.fn(async (_keys: unknown, callback: (orphans: object[]) => void) => {
      callback([{ vaultId: lock.vaultId, cosignRequest: {} }]);
      return vi.fn();
    });
    const client = {
      at: vi.fn(async () => ({ query: { ticks: { currentTick: vi.fn().mockResolvedValue(10) } } })),
      query: { bitcoinLocks: { orphanedUtxosByAccount: { multi: subscribe } } },
    } as unknown as ArgonClient;
    vi.mocked(getMainchainClient).mockResolvedValue(client);

    await store.releases.finalizeOrphanRequest(release, new Uint8Array([1]));

    expect(release.status).toBe(BitcoinReleaseStatus.WaitingForVaultCosign);
    expect(subscribe).toHaveBeenCalledWith(
      [[lock.ownerAccount, { txid: orphan.txid, outputIndex: orphan.vout }]],
      expect.any(Function),
    );

    const signature = new Uint8Array([7, 8, 9]);
    const createVaultSignatureForMyOrphanedUtxoRelease = vi.fn().mockResolvedValue(signature);
    store.myVault = {
      vaultId: lock.vaultId,
      createVaultSignatureForMyOrphanedUtxoRelease,
    } as unknown as typeof store.myVault;
    walletKeys.canSign = true;

    await store.releases.syncOrphanVaultCosign(lock, release);

    expect(createVaultSignatureForMyOrphanedUtxoRelease).toHaveBeenCalledWith({
      lock,
      txid: orphan.txid,
      vout: orphan.vout,
      satoshis: orphan.satoshis,
      toScriptPubkey: release.toScriptPubkey,
      bitcoinNetworkFee: release.bitcoinNetworkFee,
    });
    expect(await db.bitcoinReleasesTable.getById(release.id)).toMatchObject({
      status: BitcoinReleaseStatus.ReadyForBitcoinBroadcast,
      vaultSignatures: [signature],
    });
  });

  it.each(['before the event', 'after the event', 'ahead of block headers', 'during a Bitcoin broadcast outage'])(
    'persists an orphan cosign when its storage update arrives %s',
    async timing => {
      const db = await createTestDb();
      const hasBroadcastOutage = timing === 'during a Bitcoin broadcast outage';
      const lock = createLock({ status: BitcoinLockStatus.Released });
      const orphanRecord = await db.bitcoinUtxosTable.insert(createFundingUtxo());
      const counterCallbacks: Array<(count: number) => void> = [];
      const subscriptionClient = {
        query: {
          vaults: { orphanedUtxoAccountsByVaultId: () => null },
          bitcoinLocks: {
            orphanedUtxosByAccount: {
              multi: async (
                _keys: unknown,
                callback: (orphans: ({ vaultId: number; cosignRequest: object } | null)[]) => void,
              ) => {
                const pending = { vaultId: lock.vaultId, cosignRequest: {} };
                counterCallbacks.push(count => callback(count ? [pending] : [null]));
                callback([pending]);
                return vi.fn();
              },
            },
          },
        },
      } as unknown as ArgonClient;
      const cosignBlockNumber = timing === 'ahead of block headers' ? 104 : 102;
      const cosignEvent = {
        event: {
          section: 'bitcoinLocks',
          method: 'OrphanedUtxoCosigned',
          data: {
            lockId: lock.lockId,
            utxoRef: { txid: orphanRecord.txid, outputIndex: orphanRecord.vout },
            vaultId: lock.vaultId,
            accountId: lock.ownerAccount,
            signature: new Uint8Array([1, 2, 3]),
          },
        },
      };
      const getEvents = vi.fn(async (block: { blockNumber: number }) => {
        return block.blockNumber === cosignBlockNumber ? [cosignEvent] : [];
      });
      let oracleBitcoinBlockHeight = 100n;
      const blockApi = {
        query: {
          bitcoinLocks: {
            orphanedUtxosByAccount: { entries: vi.fn().mockResolvedValue([]) },
          },
          bitcoinUtxos: {
            confirmedBitcoinBlockTip: vi.fn(async () => ({ blockHeight: oracleBitcoinBlockHeight })),
          },
        },
      };
      const blockWatchStub = {
        bestBlockHeader: { blockNumber: 101, blockHash: '0x101' },
        get finalizedBlockHeader() {
          return historyBlock(this.bestBlockHeader.blockNumber);
        },
        getFinalizedApi: vi.fn(async () => blockApi),
        getHeaderByBlockNumber: vi.fn(async (blockNumber: number) => ({ blockNumber, blockHash: `0x${blockNumber}` })),
        getApi: vi.fn().mockResolvedValue(blockApi),
        getEvents,
        getEventsWithSpec: vi.fn(async (block: { blockNumber: number }) => ({
          api: blockApi,
          events: await getEvents(block),
          specVersion: 162,
        })),
      };
      const blockWatch = blockWatchStub as unknown as BlockWatch;
      const bitcoinTxid = `0x${'ab'.repeat(32)}`;
      const broadcastTx = vi.fn().mockRejectedValue(new Error('Bitcoin transport unavailable'));
      const mempool = {
        getTxStatus: vi.fn().mockResolvedValue(undefined),
        broadcastTx,
        getTipHeight: vi.fn().mockResolvedValue(100),
      } as unknown as BitcoinMempool;
      const store = new BitcoinLocks(
        Promise.resolve(db),
        {
          defaultArgonAddress: lock.ownerAccount,
          canSign: hasBroadcastOutage,
          getBitcoinSigner: vi
            .fn()
            .mockResolvedValue(
              new BitcoinSigner(HDKey.fromMasterSeed(new Uint8Array(32).fill(1)), BitcoinNetwork.Regtest),
            ),
        } as unknown as WalletKeys,
        blockWatch,
        {} as CurrencyBase,
        {} as TransactionTracker,
        mempool,
      );
      if (hasBroadcastOutage) {
        vi.spyOn(BitcoinSigner.prototype, 'cosignAndGenerateTx').mockReturnValue({
          isFinal: true,
          hash: bitcoinTxid.slice(2),
          toBytes: () => new Uint8Array([1]),
        } as ReturnType<BitcoinSigner['cosignAndGenerateTx']>);
      }
      store.data.locksByLockId = { 11: lock };
      store.utxoTracking.load([orphanRecord]);
      const orphanRelease = await store.releases.createDepositRelease(
        orphanRecord,
        createRelease({ id: 'orphan-release-1', kind: BitcoinReleaseKind.Orphan, inputUtxoIds: [orphanRecord.id] }),
      );
      const testStore = store as unknown as IBitcoinLocksTestTarget;

      await store.releases.syncOrphanCosignCounterSubscriptions(subscriptionClient);
      await testStore.checkIncomingArgonBlock({ blockNumber: 101, blockHash: '0x101' });
      expect(await db.bitcoinReleasesTable.getById(orphanRelease.id)).toMatchObject({
        status: BitcoinReleaseStatus.WaitingForVaultCosign,
        vaultSignatures: [],
      });

      if (timing === 'after the event') {
        vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('signature persistence unavailable'));
        await testStore.checkIncomingArgonBlocks([{ blockNumber: 102, blockHash: '0x102' }]);
        expect(store.data.latestArgonBlock?.blockNumber).toBe(101);
        expect(await db.bitcoinReleasesTable.getById(orphanRelease.id)).toMatchObject({
          status: BitcoinReleaseStatus.WaitingForVaultCosign,
          vaultSignatures: [],
        });
        blockWatchStub.bestBlockHeader = { blockNumber: 105, blockHash: '0x105' };
      }
      for (const callback of counterCallbacks) callback(0);
      let nextBlock = cosignBlockNumber;
      if (timing === 'after the event') nextBlock = 106;
      if (timing === 'before the event') nextBlock = cosignBlockNumber + 1;
      blockWatchStub.bestBlockHeader = { blockNumber: nextBlock, blockHash: `0x${nextBlock}` };
      oracleBitcoinBlockHeight = 101n;
      await testStore.checkIncomingArgonBlocks([blockWatchStub.bestBlockHeader]);

      expect(orphanRelease).toMatchObject({
        status: BitcoinReleaseStatus.ReadyForBitcoinBroadcast,
        vaultSignatures: [new Uint8Array([1, 2, 3])],
        cosignBlockNumber,
      });
      expect(await db.bitcoinReleasesTable.getById(orphanRelease.id)).toMatchObject({
        status: BitcoinReleaseStatus.ReadyForBitcoinBroadcast,
        vaultSignatures: [new Uint8Array([1, 2, 3])],
        cosignBlockNumber,
      });

      if (hasBroadcastOutage) {
        await testStore.checkIncomingArgonBlocks([{ blockNumber: 103, blockHash: '0x103' }]);
        expect(store.data.latestArgonBlock?.blockNumber).toBe(103);
        expect(store.data.oracleBitcoinBlockHeight).toBe(101);
        expect(await db.bitcoinReleasesTable.getById(orphanRelease.id)).toMatchObject({
          status: BitcoinReleaseStatus.ReadyForBitcoinBroadcast,
          bitcoinTxid,
          statusError: 'Error: Bitcoin transport unavailable',
        });

        broadcastTx.mockResolvedValue(bitcoinTxid);
        await testStore.checkIncomingArgonBlocks([{ blockNumber: 104, blockHash: '0x104' }]);
        expect(orphanRelease).toMatchObject({
          status: BitcoinReleaseStatus.ConfirmingOnBitcoin,
          bitcoinTxid,
          statusError: undefined,
        });
        expect(await db.bitcoinReleasesTable.getById(orphanRelease.id)).toMatchObject({
          status: BitcoinReleaseStatus.ConfirmingOnBitcoin,
          bitcoinTxid,
          bitcoinFirstSeenOracleHeight: 101,
        });
        expect(store.data.latestArgonBlock?.blockNumber).toBe(104);
      }
      await store.shutdown();
      await db.close();
    },
  );
});

function createLock(overrides: Partial<IBitcoinLockRecord> = {}): IBitcoinLockRecord {
  return {
    uuid: overrides.uuid ?? 'lock-1',
    lockId: 'lockId' in overrides ? overrides.lockId : 11,
    status: overrides.status ?? BitcoinLockStatus.Releasing,
    securitizedSatoshis: overrides.securitizedSatoshis ?? 10_000n,
    ownerAccount: overrides.ownerAccount ?? '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
    securityFees: overrides.securityFees ?? 0n,
    couponFeesPaid: overrides.couponFeesPaid ?? 0n,
    fundHoldExtensionsByBitcoinExpirationHeight: overrides.fundHoldExtensionsByBitcoinExpirationHeight ?? {},
    fundedSatoshis: overrides.fundedSatoshis ?? 0n,
    fundingUtxoIds: overrides.fundingUtxoIds ?? [1],
    activeReleaseId: overrides.activeReleaseId ?? 'release-1',
    cosignVersion: 'v1',
    scriptDetails:
      overrides.scriptDetails ??
      ({
        p2wshScriptHashHex: `0020${'00'.repeat(32)}`,
        vaultPubkey: `02${'11'.repeat(32)}`,
        vaultClaimPubkey: `02${'22'.repeat(32)}`,
        ownerPubkey: `02${'33'.repeat(32)}`,
        vaultXpubSources: { parentFingerprint: new Uint8Array(4), cosignHdIndex: 0, claimHdIndex: 0 },
        createdAtHeight: 100,
        vaultClaimHeight: 200,
        openClaimHeight: 300,
      } as NonNullable<IBitcoinLockRecord['scriptDetails']>),
    network: 'testnet',
    hdPath: "m/84'/0'/0'",
    vaultId: overrides.vaultId ?? 1,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

function createFundingUtxo(overrides: Partial<IBitcoinUtxoRecord> = {}): IBitcoinUtxoRecord {
  return {
    id: overrides.id ?? 1,
    lockId: overrides.lockId ?? 11,
    txid: 'a'.repeat(64),
    vout: overrides.vout ?? 0,
    satoshis: 10_000n,
    network: 'testnet',
    status: overrides.status ?? BitcoinUtxoStatus.Orphaned,
    spendStatus: overrides.spendStatus ?? BitcoinUtxoSpendStatus.Unspent,
    activeReleaseId: overrides.activeReleaseId,
    firstSeenAt: new Date('2026-01-01T00:00:00Z'),
    firstSeenBitcoinHeight: 0,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

function createRelease(overrides: Partial<IBitcoinReleaseRecord> = {}): IBitcoinReleaseRecord {
  const kind = overrides.kind ?? BitcoinReleaseKind.Lock;
  return {
    id: overrides.id ?? 'release-1',
    sendId: overrides.sendId ?? overrides.id ?? 'release-1',
    kind,
    lockId: overrides.lockId ?? 11,
    releaseNumber:
      'releaseNumber' in overrides ? overrides.releaseNumber : kind === BitcoinReleaseKind.Lock ? 1 : undefined,
    status: overrides.status ?? BitcoinReleaseStatus.WaitingForVaultCosign,
    inputUtxoIds: overrides.inputUtxoIds ?? [1],
    requestedReleaseAtTick: 10,
    toScriptPubkey: '0x0014abcd',
    bitcoinNetworkFee: 10n,
    destinationSatoshis: overrides.destinationSatoshis ?? 9_990n,
    changeSatoshis: overrides.changeSatoshis ?? 0n,
    vaultSignatures: overrides.vaultSignatures ?? [],
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}
