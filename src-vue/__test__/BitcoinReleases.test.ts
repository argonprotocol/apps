import { Metadata, TypeRegistry } from '@polkadot/types';
import { getBundledMetadata, runtimeClient } from '@argonprotocol/runtime-client';
import {
  BitcoinLock,
  type ArgonApi,
  type ArgonClient,
  type BlockWatch,
  type TxSigner,
  type TxResult,
  JsonExt,
} from '@argonprotocol/apps-core';
import { BitcoinNetwork, HDKey } from '@argonprotocol/bitcoin';
import { BitcoinSigner } from '../lib/BitcoinSigner.ts';
import { getOfflineRegistry, type SubmittableExtrinsic } from '@argonprotocol/mainchain';
import { describe, expect, it, vi } from 'vitest';
import { computed, reactive } from 'vue';

import { BitcoinLockStatus, type IBitcoinLockRecord } from '../interfaces/IBitcoinLockRecord.ts';
import { BitcoinReleaseKind, BitcoinReleaseStatus } from '../interfaces/IBitcoinReleaseRecord.ts';
import {
  BitcoinUtxoSpendStatus,
  BitcoinUtxoStatus,
  type IBitcoinUtxoRecord,
} from '../interfaces/IBitcoinUtxoRecord.ts';
import BitcoinLocks from '../lib/BitcoinLocks.ts';
import type BitcoinMempool from '../lib/BitcoinMempool.ts';
import BitcoinReleases from '../lib/BitcoinReleases.ts';
import { WalletForBitcoin } from '../lib/WalletForBitcoin.ts';
import * as securitizationTerms from '../lib/BitcoinSecuritizationTerms.ts';
import BitcoinUtxoTracking from '../lib/BitcoinUtxoTracking.ts';
import type { TransactionTracker } from '../lib/TransactionTracker.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { TransactionStatus, type ITransactionRecord } from '../lib/db/TransactionsTable.ts';
import type { WalletKeys } from '../lib/WalletKeys.ts';
import { BitcoinLockRelease } from '../lib/txs/BitcoinLock.release.ts';
import { BitcoinOrphanRelease } from '../lib/txs/BitcoinOrphan.release.ts';
import * as mainchainStore from '../stores/mainchain.ts';
import { createCurrentLock, createStore, historyBlock, historyEvent } from './helpers/bitcoin.ts';
import { toBitcoinLockScriptDetails } from '../lib/db/BitcoinLocksTable.ts';
import { createTestDb, createTestDbAtMigration } from './helpers/db.ts';

describe('Bitcoin lock release', () => {
  it('refuses to release Bitcoin that is still allocated to a Liquid', async () => {
    const lock = { lockId: 11, status: BitcoinLockStatus.LockFunded } as IBitcoinLockRecord;
    const getLock = vi.spyOn(BitcoinLock, 'get').mockResolvedValue({
      fundedSatoshis: 1_000n,
      fissionedSatoshis: 1_000n,
    } as BitcoinLock);
    const release = new BitcoinLockRelease(
      {
        bitcoinNetwork: 'regtest',
        getLockById: () => lock,
        isLockFunded: () => true,
        releases: { getActiveForLock: () => undefined },
      } as unknown as BitcoinLocks,
      {} as TransactionTracker,
    );

    try {
      await expect(
        release.prepare({
          lockId: 11,
          destinationSatoshis: 500n,
          bitcoinNetworkFee: 500n,
          toScriptPubkey: 'unused-before-active-liquid-guard',
          txSigner: { address: 'owner-account' } as TxSigner,
          client: {} as ArgonClient,
        }),
      ).rejects.toThrow('Close its Liquid before releasing this Bitcoin lock.');
    } finally {
      getLock.mockRestore();
    }
  });

  it.each([
    [159, false],
    [160, false],
    [161, false],
    [159, true],
  ] as const)(
    'persists, broadcasts, and atomically settles a partial multi-input Lock release (historical runtime=%s, expires=%s)',
    async (specVersion, expires) => {
      const registry = new TypeRegistry();
      registry.setMetadata(
        new Metadata(
          registry,
          Object.entries(getBundledMetadata()).find(([key]) => key.endsWith(`-${specVersion}`))![1],
        ),
      );
      const currentRegistry = getOfflineRegistry();
      const ownerAccount = registry.createType('AccountId32', new Uint8Array(32).fill(17)).toString();
      const expectedSecuritizedSatoshis = specVersion === 161 ? 100n : 400n;
      const db = await createTestDb();
      const pendingLock = await db.bitcoinLocksTable.insertPending({
        uuid: 'release-lock',
        status: BitcoinLockStatus.LockPendingFunding,
        securitizedSatoshis: 1_000n,
        cosignVersion: 'v1',
        network: 'regtest',
        hdPath: "m/84'/1'/0'/0/1",
        vaultId: 3,
      });
      await db.execute(
        'UPDATE BitcoinLocks SET lockId = ?, status = ?, fundedSatoshis = ?, ownerAccount = ? WHERE uuid = ?',
        [7, BitcoinLockStatus.LockFunded, 1_000n, ownerAccount, pendingLock.uuid],
      );

      const firstInput = await db.bitcoinUtxosTable.insert({
        lockId: 7,
        txid: `0x${'1'.repeat(64)}`,
        vout: 0,
        satoshis: 400n,
        network: 'regtest',
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        firstSeenAt: new Date('2026-09-11T00:00:00Z'),
        firstSeenBitcoinHeight: 100,
      });
      const secondInput = await db.bitcoinUtxosTable.insert({
        lockId: 7,
        txid: `0x${'2'.repeat(64)}`,
        vout: 1,
        satoshis: 600n,
        network: 'regtest',
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        firstSeenAt: new Date('2026-09-11T00:01:00Z'),
        firstSeenBitcoinHeight: 100,
      });
      await db.execute('UPDATE BitcoinLocks SET fundingUtxoIds = ?, scriptDetails = ? WHERE uuid = ?', [
        [firstInput.id, secondInput.id],
        JsonExt.stringify(toBitcoinLockScriptDetails(createCurrentLock())),
        pendingLock.uuid,
      ]);
      const originalLock = new BitcoinLock(
        createCurrentLock({
          lockId: 7,
          vaultId: 3,
          ownerAccount: ownerAccount,
          fundedSatoshis: 1_000n,
          securitizedSatoshis: 1_000n,
          securitizationCoverageMicrogons: 1_000n,
          securityFees: 50n,
          couponFeesPaid: 5n,
        }),
      );
      await securitizationTerms.recordFinalizedSecuritization(db, {
        block: historyBlock(100),
        extrinsicIndex: 1,
        lock: originalLock,
        origin: 'created',
      });
      await db.bitcoinFissionsTable.replaceRecord({
        ownerAccount: ownerAccount,
        origin: 'created',
        fissionId: 1,
        liquidId: 1,
        lockId: 7,
        satoshis: 300n,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 300n,
        createdAtArgonBlock: 100,
        ratchetNumber: 0,
        lastUpdatedArgonBlock: 100,
        ratchets: [],
        createdAt: new Date('2026-09-11T00:00:00Z'),
        updatedAt: new Date('2026-09-11T00:00:00Z'),
      });

      const destinationScript = `0x0020${'ab'.repeat(32)}`;
      const destinationAddress = BitcoinLocks.formatP2wshAddress(destinationScript, BitcoinNetwork.Regtest);

      const submitAndWatch = vi.fn(async () => {
        const persistedRelease = await db.bitcoinReleasesTable.getById('lock:7:1');
        const persistedLock = await db.bitcoinLocksTable.getByLockId(7);
        const persistedInputs = await db.bitcoinUtxosTable.fetchByLockId(7);

        expect(persistedRelease).toMatchObject({
          id: 'lock:7:1',
          kind: BitcoinReleaseKind.Lock,
          status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
          inputUtxoIds: [firstInput.id, secondInput.id],
          toScriptPubkey: destinationScript,
        });
        expect(persistedLock).toMatchObject({
          status: BitcoinLockStatus.Releasing,
          activeReleaseId: 'lock:7:1',
        });
        expect(persistedInputs.map(input => input.activeReleaseId)).toEqual(['lock:7:1', 'lock:7:1']);
        throw new Error('Argon submission unavailable');
      });
      const transactionTracker = {
        findLatestTxAttempt: vi.fn().mockResolvedValue(undefined),
        submitAndWatch,
      } as unknown as TransactionTracker;
      const bitcoinLocks = await loadBitcoinLocksState(db, transactionTracker);
      const lock = bitcoinLocks.getLockById(7)!;
      const releases = bitcoinLocks.releases;
      const operation = new BitcoinLockRelease(bitcoinLocks, transactionTracker);
      const txSigner = { address: ownerAccount } as TxSigner;
      const tx = {} as SubmittableExtrinsic;

      await expect(
        operation.submit(
          {
            lockId: 7,
            destinationSatoshis: 575n,
            bitcoinNetworkFee: 25n,
            toScriptPubkey: destinationAddress,
            txSigner,
            client: {} as ArgonClient,
          },
          {
            client: {} as ArgonClient,
            lock,
            txs: [tx],
            txSigner,
            metadata: {
              releaseId: 'lock:7:1',
              sendId: 'lock:7:1',
              releaseNumber: 1,
              lockId: 7,
              inputUtxoIds: [firstInput.id, secondInput.id],
              toScriptPubkey: destinationScript,
              bitcoinNetworkFee: 25n,
              destinationSatoshis: 575n,
              changeSatoshis: 400n,
            },
            operationKey: `${ownerAccount}:7:575:25:${destinationAddress}`,
            tx,
            txFeePlusTip: 1n,
            availableBalance: 1_000n,
            canAfford: true,
          },
        ),
      ).rejects.toThrow('Argon submission unavailable');

      expect(submitAndWatch).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ toScriptPubkey: destinationScript }) }),
      );
      expect(releases.getById('lock:7:1')?.statusError).toBe('Error: Argon submission unavailable');
      await releases.acknowledgeFailedSend('lock:7:1');
      expect(releases.getById('lock:7:1')?.status).toBe(BitcoinReleaseStatus.FailedAcknowledged);

      let restarted = await loadReleaseState(db);
      await restarted.releases.createLockRelease(restarted.lock, {
        id: 'lock:7:1',
        sendId: 'retried-send',
        kind: BitcoinReleaseKind.Lock,
        lockId: 7,
        releaseNumber: 1,
        status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
        inputUtxoIds: [firstInput.id, secondInput.id],
        toScriptPubkey: destinationScript,
        bitcoinNetworkFee: 25n,
        destinationSatoshis: 575n,
        changeSatoshis: 400n,
        vaultSignatures: [],
      });
      restarted = await loadReleaseState(db);
      expect(restarted.release).toMatchObject({
        id: 'lock:7:1',
        sendId: 'retried-send',
        status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
      });
      expect(restarted.release.statusError).toBeUndefined();
      expect(restarted.lock.activeReleaseId).toBe('lock:7:1');
      const staleSubmittingRelease = { ...restarted.release };
      await restarted.releases.finalizeLockRequest(restarted.lock, {
        releaseId: restarted.release.id,
        request: {
          lockId: 7,
          vaultId: 3,
          releaseNumber: 1,
          toScriptPubkey: destinationScript,
          bitcoinNetworkFee: 25n,
          destinationSatoshis: 575n,
          changeSatoshis: 400n,
          cosignDueFrame: 120,
          expectedTransactionId: `0x${'a'.repeat(64)}`,
          securitizationAtRisk: 900n,
        },
        inputUtxoIds: [firstInput.id, secondInput.id],
        requestedReleaseAtTick: 101,
        argonTxFeeMicrogons: 3n,
      });
      restarted = await loadReleaseState(db);
      expect(restarted.release).toMatchObject({
        status: BitcoinReleaseStatus.WaitingForVaultCosign,
        requestedReleaseAtTick: 101,
        cosignerGuaranteeMicrogons: 900n,
        cosignDueFrame: 120,
        expectedTransactionId: `0x${'a'.repeat(64)}`,
      });
      const staleWaitingRelease = { ...restarted.release };

      const vaultSignatures = [new Uint8Array([1]), new Uint8Array([2])];
      const findVaultCosignatures = vi.spyOn(BitcoinLock, 'findVaultCosignatures').mockResolvedValue({
        blockHeight: 110,
        signatures: vaultSignatures,
      });
      const getMainchainClient = vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({} as ArgonClient);
      const finalTx = {
        isFinal: true,
        hash: 'a'.repeat(64),
        toBytes: () => new Uint8Array([1, 2, 3]),
      };
      const walletKeys = {
        canSign: true,
        defaultArgonAddress: ownerAccount,
        getBitcoinSigner: vi
          .fn()
          .mockResolvedValue(
            new BitcoinSigner(HDKey.fromMasterSeed(new Uint8Array(32).fill(1)), BitcoinNetwork.Regtest),
          ),
      } as unknown as WalletKeys;
      const mempool = {
        getTxStatus: vi.fn().mockResolvedValue(undefined),
        broadcastTx: vi.fn().mockResolvedValue(`0x${'a'.repeat(64)}`),
        getTipHeight: vi.fn().mockResolvedValue(120),
      } as unknown as BitcoinMempool;
      restarted = await loadReleaseState(db, { walletKeys, mempool });
      const signBitcoin = vi
        .spyOn(BitcoinSigner.prototype, 'cosignAndGenerateTx')
        .mockReturnValue(finalTx as ReturnType<BitcoinSigner['cosignAndGenerateTx']>);
      try {
        await restarted.releases.reconcileLockRelease(restarted.lock, false);
      } finally {
        signBitcoin.mockRestore();
        findVaultCosignatures.mockRestore();
        getMainchainClient.mockRestore();
      }
      restarted = await loadReleaseState(db);
      expect(restarted.release).toMatchObject({
        status: BitcoinReleaseStatus.ConfirmingOnBitcoin,
        inputUtxoIds: [firstInput.id, secondInput.id],
        vaultSignatures,
        bitcoinTxid: `0x${'a'.repeat(64)}`,
      });

      const currentApi = runtimeClient({
        registry: currentRegistry,
        query: {
          bitcoinLocks: {
            locksById: async () =>
              currentRegistry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
                vaultId: 3,
                ownerAccount,
                fundedSatoshis: 1_000n,
                securitizationBasis: { satoshis: 1_000n, microgonsAtTargetPerBtc: 1_000n, tick: 100 },
                cosignerGuarantee: {
                  basis: { satoshis: 1_000n, microgonsAtTargetPerBtc: 1_000n, tick: 100 },
                  guaranteedMicrogons: 1_000n,
                  fundHoldExtensions: {},
                },
                securitizationCoverageMicrogons: 1_000n,
                fissionedSatoshis: 300n,
                fundingUtxos: new Map([
                  [{ txid: firstInput.txid, outputIndex: firstInput.vout }, firstInput.satoshis],
                  [{ txid: secondInput.txid, outputIndex: secondInput.vout }, secondInput.satoshis],
                ]),
              }),
            orphanedUtxosByAccount: { entries: async () => [] },
            pendingPartialReleaseByLockId: async () => ({ releaseNumber: 1 }),
          },
          bitcoinUtxos: { confirmedBitcoinBlockTip: async () => ({ blockHeight: 126 }) },
        },
      });
      const confirmationWatch = {
        getFinalizedApi: async () => currentApi,
        getApi: async () => currentApi,
        finalizedBlockHeader: historyBlock(125),
        getEventsWithSpec: async () => {
          throw new Error('Earlier event block unavailable');
        },
      } as unknown as BlockWatch;
      restarted = await loadReleaseState(db, {
        blockWatch: confirmationWatch,
        mempool: {
          getAddressUtxos: async () => [],
          getTxStatus: async () => ({ isConfirmed: true, transactionBlockHeight: 126 }),
        } as unknown as BitcoinMempool,
      });
      restarted.bitcoinLocks.releases.data = reactive(restarted.bitcoinLocks.releases.data);
      const waitingForBitcoin = computed(
        () => restarted.releases.getById('lock:7:1')?.status === BitcoinReleaseStatus.ConfirmingOnBitcoin,
      );
      expect(waitingForBitcoin.value).toBe(true);
      // @ts-expect-error Exercise ambient block processing while the earlier event remains unavailable.
      await restarted.bitcoinLocks.checkIncomingArgonBlocks([historyBlock(125)]);
      expect(waitingForBitcoin.value).toBe(false);
      expect((await db.bitcoinReleasesTable.getById('lock:7:1'))?.bitcoinConfirmedHeight).toBe(126);
      restarted = await loadReleaseState(db);
      expect(restarted.release.status).toBe(BitcoinReleaseStatus.WaitingForArgonRecognition);

      await restarted.releases.recordArgonRequest(restarted.release, {
        requestedReleaseAtTick: 101,
        cosignerGuaranteeMicrogons: 900n,
        argonTxFeeMicrogons: 3n,
      });
      restarted = await loadReleaseState(db);
      expect(restarted.release.status).toBe(BitcoinReleaseStatus.WaitingForArgonRecognition);

      await restarted.releases.failRelease(staleSubmittingRelease, 'late transaction failure');
      restarted = await loadReleaseState(db);
      expect(restarted.release.status).toBe(BitcoinReleaseStatus.WaitingForArgonRecognition);
      expect(restarted.lock).toMatchObject({
        status: BitcoinLockStatus.Releasing,
        activeReleaseId: 'lock:7:1',
      });

      const basis = { satoshis: expectedSecuritizedSatoshis, microgonsAtTargetPerBtc: 1_000n, tick: 130 };
      const retainedLockData = {
        vaultId: 3,
        ownerAccount,
        fundedSatoshis: 500n,
        fissionedSatoshis: 300n,
        securitizationBasis: basis,
        securitizationTick: 130,
        securitizationCoverageMicrogons: 400n,
        securitizationRatio: 1_000_000_000_000_000_000n,
        cosignerGuarantee: { basis, guaranteedMicrogons: expectedSecuritizedSatoshis, fundHoldExtensions: {} },
        securityFees: 50n,
        couponPaidFees: 5n,
        // The Bitcoin sync also accepts an independent deposit. The runtime map orders it before the change.
        fundingUtxos: new Map([
          [{ txid: `0x${'3'.repeat(64)}`, outputIndex: 0 }, 100n],
          [{ txid: `0x${'a'.repeat(64)}`, outputIndex: 1 }, 400n],
        ]),
      };
      const retainedLock = registry.createType(
        'Option<PalletBitcoinLocksLockedBitcoin>',
        expires ? null : retainedLockData,
      );
      // The owner adds another deposit and reduces the Lock guarantee after settlement.
      const latestLockData = {
        ...retainedLockData,
        fundedSatoshis: 600n,
        cosignerGuarantee: {
          basis: { ...basis, satoshis: 50n, tick: 131 },
          guaranteedMicrogons: 50n,
          fundHoldExtensions: {},
        },
        fundingUtxos: new Map([
          ...retainedLockData.fundingUtxos,
          [{ txid: `0x${'b'.repeat(64)}`, outputIndex: 0 }, 100n],
        ]),
      };
      const latestLock = currentRegistry.createType(
        'Option<PalletBitcoinLocksLockedBitcoin>',
        expires ? null : latestLockData,
      );
      const latestApi = runtimeClient({
        registry: currentRegistry,
        query: {
          bitcoinLocks: { locksById: async () => latestLock, orphanedUtxosByAccount: { entries: async () => [] } },
          bitcoinUtxos: { confirmedBitcoinBlockTip: async () => ({ blockHeight: 126 }) },
        },
      });
      restarted = await loadReleaseState(db, {
        blockWatch: { getFinalizedApi: async () => latestApi } as unknown as BlockWatch,
      });
      const settlementApi = runtimeClient({
        registry,
        query: { bitcoinLocks: { locksById: async () => retainedLock } },
      }) as unknown as ArgonApi;
      const settlementBlock = historyBlock(130);
      const settlementEvent = historyEvent(specVersion, 'bitcoinLocks', 'BitcoinSpentAfterRelease', {
        lockId: 7,
        vaultId: 3,
        releaseNumber: 1,
        bitcoinHeight: 126n,
      });
      const settlementEvents = [
        settlementEvent,
        ...(expires
          ? [
              historyEvent(specVersion, 'bitcoinLocks', 'BitcoinLockTerminated', {
                lockId: 7,
                vaultId: 3,
                wasUtxoSpent: false,
                burnedArgons: 300n,
              }),
            ]
          : []),
      ];
      if (expires) {
        const wrongPhaseExpiry = { ...settlementEvents[1], phase: { type: 'ApplyExtrinsic' as const, value: 3 } };
        await expect(
          restarted.releases.completeLockReleaseFromArgon(
            restarted.lock,
            restarted.release,
            settlementBlock,
            settlementApi,
            settlementEvent,
            [settlementEvent, wrongPhaseExpiry],
          ),
        ).rejects.toThrow('did not retain its expected Lock');
      } else {
        // Another payment of the right value, or a different value at the right outpoint, cannot settle the release.
        for (const { outputIndex, satoshis } of [
          { outputIndex: 0, satoshis: 400n },
          { outputIndex: 1, satoshis: 399n },
        ] as const) {
          const wrongOutput = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
            ...retainedLockData,
            fundedSatoshis: satoshis + 400n,
            fundingUtxos: new Map([
              [{ txid: `0x${'3'.repeat(64)}`, outputIndex: 1 }, 400n],
              [{ txid: `0x${'a'.repeat(64)}`, outputIndex }, satoshis],
            ]),
          });
          const wrongApi = runtimeClient({ registry, query: { bitcoinLocks: { locksById: async () => wrongOutput } } });
          await expect(
            restarted.releases.completeLockReleaseFromArgon(
              restarted.lock,
              restarted.release,
              settlementBlock,
              wrongApi as unknown as ArgonApi,
              settlementEvent,
              settlementEvents,
            ),
          ).rejects.toThrow('does not match its retained funding output');
        }
      }
      const historyFailure = vi
        .spyOn(securitizationTerms, expires ? 'closeFinalizedSecuritization' : 'recordFinalizedSecuritization')
        .mockRejectedValueOnce(new Error('history write unavailable'));
      await expect(
        restarted.releases.completeLockReleaseFromArgon(
          restarted.lock,
          restarted.release,
          settlementBlock,
          settlementApi,
          settlementEvent,
          settlementEvents,
        ),
      ).rejects.toThrow('history write unavailable');
      expect(restarted.release.status).toBe(BitcoinReleaseStatus.WaitingForArgonRecognition);
      expect(restarted.lock).toMatchObject({
        status: BitcoinLockStatus.Releasing,
        activeReleaseId: 'lock:7:1',
        fundedSatoshis: 1_000n,
      });
      expect(await db.bitcoinUtxosTable.getByLockOutpoint(7, `0x${'a'.repeat(64)}`, 1)).toBeUndefined();
      expect(
        (await db.bitcoinUtxosTable.fetchByLockId(7)).every(
          input => input.spendStatus === BitcoinUtxoSpendStatus.Unspent,
        ),
      ).toBe(true);
      historyFailure.mockRestore();

      const finalizedBlock = historyBlock(132);
      const pendingPartialReleaseByLockId = vi
        .fn()
        .mockResolvedValueOnce({ releaseNumber: 1 })
        .mockResolvedValueOnce(null);
      const finalizedApi = {
        query: { bitcoinLocks: { pendingPartialReleaseByLockId } },
      } as unknown as ArgonClient;
      const getHeaderByBlockNumber = vi.fn(async (blockNumber: number) => historyBlock(blockNumber));
      let canReadSettlement = false;
      const blockWatch = {
        finalizedBlockHeader: finalizedBlock,
        getApi: vi.fn(async () => finalizedApi),
        getFinalizedApi: async () => latestApi,
        getHeaderByBlockNumber,
        getEventsWithSpec: vi.fn(async (block: ReturnType<typeof historyBlock>) => {
          if (block.blockNumber === settlementBlock.blockNumber) {
            if (!canReadSettlement) throw new Error('Settlement block temporarily unavailable');
            return { api: settlementApi, specVersion, events: settlementEvents };
          }
          const events = [];
          if (block.blockNumber === settlementBlock.blockNumber - 1) {
            events.push(
              historyEvent(specVersion, 'bitcoinLocks', 'BitcoinSpentAfterRelease', {
                lockId: 7,
                vaultId: 3,
                releaseNumber: 2,
                bitcoinHeight: 126n,
              }),
            );
          }
          return { api: settlementApi, specVersion, events };
        }),
      } as unknown as BlockWatch;
      restarted = await loadReleaseState(db, {
        blockWatch,
        mempool: { getAddressUtxos: async () => [] } as unknown as BitcoinMempool,
      });
      await restarted.releases.reconcileLockRelease(restarted.lock, false);
      expect(restarted.release.status).toBe(BitcoinReleaseStatus.WaitingForArgonRecognition);
      expect(getHeaderByBlockNumber).not.toHaveBeenCalled();

      // @ts-expect-error Process a failed finalized header through the same queue as the block subscription.
      await restarted.bitcoinLocks.checkIncomingArgonBlocks([settlementBlock]);
      expect(restarted.release.status).toBe(BitcoinReleaseStatus.WaitingForArgonRecognition);
      if (!expires) {
        expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
          fundedSatoshis: 600n,
          securitizedSatoshis: 50n,
          activeReleaseId: restarted.release.id,
        });
      }
      canReadSettlement = true;
      await restarted.releases.reconcileLockRelease(restarted.lock, false);
      expect(restarted.release.status).toBe(BitcoinReleaseStatus.Complete);
      expect(restarted.lock).toMatchObject({
        status: expires ? BitcoinLockStatus.Releasing : BitcoinLockStatus.LockFunded,
        activeReleaseId: undefined,
        fundedSatoshis: expires ? 400n : 600n,
      });
      if (!expires) {
        expect(restarted.tracking.getFundingUtxos(restarted.lock)).toHaveLength(3);
        expect(restarted.tracking.getUtxoRecord(7, `0x${'3'.repeat(64)}`, 0)).toMatchObject({
          satoshis: 100n,
          spendStatus: BitcoinUtxoSpendStatus.Unspent,
          createdByReleaseId: undefined,
        });
      }
      expect(restarted.tracking.getUtxoRecord(7, `0x${'a'.repeat(64)}`, 1)).toMatchObject({
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        createdByReleaseId: 'lock:7:1',
      });
      await restarted.releases.recordVaultCosign(staleWaitingRelease, { vaultSignatures });

      restarted = await loadReleaseState(db);
      expect(restarted.release.status).toBe(BitcoinReleaseStatus.Complete);
      expect(restarted.lock).toMatchObject({
        status: expires ? BitcoinLockStatus.Releasing : BitcoinLockStatus.LockFunded,
        activeReleaseId: undefined,
        fundedSatoshis: expires ? 400n : 600n,
        securitizedSatoshis: expires ? 400n : 50n,
      });
      expect(restarted.tracking.getUtxosForLock(7)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ spendStatus: BitcoinUtxoSpendStatus.Spent, spentByReleaseId: 'lock:7:1' }),
          expect.objectContaining({ spendStatus: BitcoinUtxoSpendStatus.Spent, spentByReleaseId: 'lock:7:1' }),
          expect.objectContaining({
            txid: `0x${'a'.repeat(64)}`,
            vout: 1,
            satoshis: 400n,
            status: BitcoinUtxoStatus.FundingUtxo,
            spendStatus: BitcoinUtxoSpendStatus.Unspent,
            createdByReleaseId: 'lock:7:1',
          }),
        ]),
      );
      expect(restarted.lock.removalReason).toBe(expires ? 'expired' : undefined);
      const retainedFission = await db.bitcoinFissionsTable.getByFissionId(ownerAccount, 1);
      expect(retainedFission).toMatchObject({ liquidityPromised: 300n });
      expect(retainedFission).not.toHaveProperty('closeReason');
      await expect(db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(ownerAccount)).resolves.toMatchObject({
        terms: [
          expect.objectContaining({
            origin: 'created',
            securitizedSatoshis: 1_000n,
            cumulativeNetSecurityFee: 45n,
            endReason: expires ? 'released' : 'partial-release',
          }),
          ...(expires
            ? []
            : [
                expect.objectContaining({
                  origin: 'partial-release',
                  securitizedSatoshis: expectedSecuritizedSatoshis,
                  cumulativeNetSecurityFee: 45n,
                  addedNetSecurityFee: 0n,
                }),
              ]),
        ],
      });
    },
  );

  it('releases a partial send reservation when the finalized cosign request has closed', async () => {
    const db = await createTestDb();
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'overdue-partial-release',
      status: BitcoinLockStatus.LockPendingFunding,
      securitizedSatoshis: 1_000n,
      cosignVersion: 'v1',
      network: 'regtest',
      hdPath: "m/84'/1'/0'/0/1",
      vaultId: 3,
    });
    await db.execute(
      'UPDATE BitcoinLocks SET lockId = ?, status = ?, fundedSatoshis = ?, ownerAccount = ? WHERE uuid = ?',
      [7, BitcoinLockStatus.LockFunded, 1_000n, 'owner-account', pending.uuid],
    );
    const input = await db.bitcoinUtxosTable.insert({
      lockId: 7,
      txid: `0x${'1'.repeat(64)}`,
      vout: 0,
      satoshis: 1_000n,
      network: 'regtest',
      status: BitcoinUtxoStatus.FundingUtxo,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-01-01T00:00:00Z'),
      firstSeenBitcoinHeight: 100,
    });
    await db.execute('UPDATE BitcoinLocks SET fundingUtxoIds = ? WHERE uuid = ?', [[input.id], pending.uuid]);

    const finalizedHeader = { frameId: 100 };
    let pendingPartial: object | null = null;
    let cosignHeight: { releaseNumber: number } | null = null;
    const finalizedClient = {
      query: {
        bitcoinLocks: {
          pendingPartialReleaseByLockId: vi.fn(async () => pendingPartial),
          lockReleaseCosignHeightById: vi.fn(async () => cosignHeight),
        },
      },
    };
    const blockWatch = {
      finalizedBlockHeader: finalizedHeader,
      getFinalizedApi: vi.fn(async () => finalizedClient),
    } as unknown as BlockWatch;
    const bitcoinLocks = await loadBitcoinLocksState(db, undefined, { blockWatch });
    const lock = bitcoinLocks.getLockById(7)!;
    const release = await bitcoinLocks.releases.createLockRelease(lock, {
      id: 'lock:7:1',
      kind: BitcoinReleaseKind.Lock,
      lockId: 7,
      sendId: 'overdue-send',
      releaseNumber: 1,
      status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
      inputUtxoIds: [input.id],
      toScriptPubkey: `0x0020${'ab'.repeat(32)}`,
      bitcoinNetworkFee: 100n,
      destinationSatoshis: 400n,
      changeSatoshis: 500n,
      vaultSignatures: [],
    });
    await bitcoinLocks.releases.recordArgonRequest(release, { requestedReleaseAtTick: 100, cosignDueFrame: 101 });

    const findCosignatures = vi.spyOn(BitcoinLock, 'findVaultCosignatures').mockResolvedValue(undefined);
    const getReleaseRequest = vi.spyOn(BitcoinLock, 'getReleaseRequest').mockResolvedValue(undefined);
    let currentFunding = [{ utxoRef: { txid: input.txid, vout: input.vout }, satoshis: input.satoshis }];
    const getCurrentLock = vi
      .spyOn(BitcoinLock, 'get')
      .mockImplementation(async () => new BitcoinLock(createCurrentLock({ lockId: 7, fundingUtxos: currentFunding })));
    try {
      expect(bitcoinLocks.getLockUnlockReleaseState(lock).isWaitingForVaultCosign).toBe(true);
      await bitcoinLocks.releases.syncLockVaultCosign(lock);
      expect(release.status).toBe(BitcoinReleaseStatus.WaitingForVaultCosign);

      finalizedHeader.frameId = 101;
      pendingPartial = { releaseNumber: 1 };
      await bitcoinLocks.releases.syncLockVaultCosign(lock);
      expect(release.status).toBe(BitcoinReleaseStatus.WaitingForVaultCosign);

      pendingPartial = null;
      cosignHeight = { releaseNumber: 1 };
      await bitcoinLocks.releases.syncLockVaultCosign(lock);
      expect(release.status).toBe(BitcoinReleaseStatus.WaitingForVaultCosign);

      cosignHeight = null;
      currentFunding = [{ utxoRef: { txid: `0x${'2'.repeat(64)}`, vout: 1 }, satoshis: 500n }];
      await bitcoinLocks.releases.syncLockVaultCosign(lock);
      expect(release.status).toBe(BitcoinReleaseStatus.WaitingForVaultCosign);

      currentFunding = [{ utxoRef: { txid: input.txid, vout: input.vout }, satoshis: input.satoshis }];
      await bitcoinLocks.releases.syncLockVaultCosign(lock);
    } finally {
      findCosignatures.mockRestore();
      getReleaseRequest.mockRestore();
      getCurrentLock.mockRestore();
    }

    const restarted = await loadBitcoinLocksState(db);
    expect(restarted.releases.getById(release.id)).toMatchObject({
      status: BitcoinReleaseStatus.Failed,
      statusError: expect.stringContaining('release request closed'),
    });
    expect(restarted.getLockById(7)).toMatchObject({
      status: BitcoinLockStatus.LockFunded,
      activeReleaseId: undefined,
    });
    expect(restarted.utxoTracking.getUtxoRecordById(input.id)).toMatchObject({
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      activeReleaseId: undefined,
    });
    expect(restarted.getLockUnlockReleaseState(restarted.getLockById(7)).isWaitingForVaultCosign).toBe(false);
  });

  it('keeps concurrent child releases grouped through a submission failure and restart', async () => {
    const db = await createTestDb();
    const lockIds = [7, 8];
    const inputs: IBitcoinUtxoRecord[] = [];
    for (const lockId of lockIds) {
      const pending = await db.bitcoinLocksTable.insertPending({
        uuid: `send-lock-${lockId}`,
        status: BitcoinLockStatus.LockIsProcessingOnArgon,
        securitizedSatoshis: 1_000n,
        cosignVersion: 'v1',
        network: 'regtest',
        hdPath: `m/84'/1'/0'/0/${lockId}`,
        vaultId: 3,
      });
      const lock = await db.bitcoinLocksTable.finalizePending({
        uuid: pending.uuid,
        lock: createCurrentLock({ lockId, fundedSatoshis: 1_000n, securitizedSatoshis: 1_000n }),
      });
      await db.bitcoinLocksTable.setStatus(lock, BitcoinLockStatus.LockFunded);
      const input = await db.bitcoinUtxosTable.insert({
        lockId,
        txid: lockId.toString().repeat(64),
        vout: 0,
        satoshis: 1_000n,
        network: 'regtest',
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        firstSeenAt: new Date('2026-09-11T00:00:00Z'),
        firstSeenBitcoinHeight: 100,
      });
      await db.execute('UPDATE BitcoinLocks SET fundingUtxoIds = ? WHERE uuid = ?', [[input.id], lock.uuid]);
      inputs.push(input);
    }

    const sendId = 'send-two-locks';
    const destinationScript = `0x0020${'ef'.repeat(32)}`;
    const destinationAddress = BitcoinLocks.formatP2wshAddress(destinationScript, BitcoinNetwork.Regtest);
    const submitAndWatch = vi.fn(async ({ metadata }: { metadata: { lockId: number } }) => {
      if (metadata.lockId === 8) throw new Error('second Argon submission unavailable');
      return { hasPendingPostProcessing: true } as TransactionInfo;
    });
    const transactionTracker = {
      findLatestTxAttempt: vi.fn().mockResolvedValue(undefined),
      submitAndWatch,
    } as unknown as TransactionTracker;
    const bitcoinLocks = await loadBitcoinLocksState(db, transactionTracker);
    const operation = new BitcoinLockRelease(bitcoinLocks, transactionTracker);
    const txSigner = { address: 'owner-account' } as TxSigner;

    const results = await Promise.allSettled(
      lockIds.map((lockId, index) => {
        const input = inputs[index];
        const request = {
          lockId,
          sendId,
          destinationSatoshis: 475n,
          bitcoinNetworkFee: 25n,
          toScriptPubkey: destinationAddress,
          txSigner,
          client: {} as ArgonClient,
        };
        const tx = {} as SubmittableExtrinsic;
        return operation.submit(request, {
          client: {} as ArgonClient,
          lock: bitcoinLocks.getLockById(lockId)!,
          txs: [tx],
          txSigner,
          metadata: {
            releaseId: `lock:${lockId}:1`,
            sendId,
            releaseNumber: 1,
            lockId,
            inputUtxoIds: [input.id],
            toScriptPubkey: destinationScript,
            bitcoinNetworkFee: 25n,
            destinationSatoshis: 475n,
            changeSatoshis: 500n,
          },
          operationKey: `owner-account:${lockId}:475:25:${destinationAddress}`,
          tx,
          txFeePlusTip: 1n,
          availableBalance: 1_000n,
          canAfford: true,
        });
      }),
    );

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(submitAndWatch).toHaveBeenCalledTimes(2);

    const restarted = await loadBitcoinLocksState(db);
    const grouped = Object.values(restarted.releases.data.releasesById)
      .filter(release => release.sendId === sendId)
      .sort((left, right) => left.lockId - right.lockId);
    expect(grouped.map(release => release.id)).toEqual(['lock:7:1', 'lock:8:1']);
    expect(grouped[0]).not.toHaveProperty('statusError');
    expect(grouped[1]?.statusError).toBe('Error: second Argon submission unavailable');
    expect(grouped[1]?.status).toBe(BitcoinReleaseStatus.Failed);
    expect(restarted.releases.getUnacknowledgedFailedLockReleases()).toEqual([grouped[1]]);
    expect(lockIds.map(lockId => restarted.getLockById(lockId)?.activeReleaseId)).toEqual(['lock:7:1', undefined]);
    expect(restarted.getLockById(8)?.status).toBe(BitcoinLockStatus.LockFunded);
    expect(restarted.utxoTracking.getUtxoRecordById(inputs[1].id)?.activeReleaseId).toBeUndefined();

    await restarted.releases.acknowledgeFailedSend(sendId);
    expect(restarted.releases.getUnacknowledgedFailedLockReleases()).toEqual([]);
    await expect(db.bitcoinReleasesTable.getById('lock:8:1')).resolves.toMatchObject({
      status: BitcoinReleaseStatus.FailedAcknowledged,
      statusError: 'Error: second Argon submission unavailable',
    });
  });

  it('atomically completes a full Lock release and closes its securitization term', async () => {
    const db = await createTestDb();
    const pendingLock = await db.bitcoinLocksTable.insertPending({
      uuid: 'full-release-lock',
      status: BitcoinLockStatus.LockPendingFunding,
      securitizedSatoshis: 1_000n,
      cosignVersion: 'v1',
      network: 'regtest',
      hdPath: "m/84'/1'/0'/0/3",
      vaultId: 3,
    });
    const currentLock = createCurrentLock({
      lockId: 7,
      ownerAccount: '5owner',
      fundedSatoshis: 1_000n,
      securitizedSatoshis: 1_000n,
      securitizationCoverageMicrogons: 1_000n,
    });
    const lock = await db.bitcoinLocksTable.finalizePending({ uuid: pendingLock.uuid, lock: currentLock });
    await db.bitcoinLocksTable.setStatus(lock, BitcoinLockStatus.LockFunded);
    const input = await db.bitcoinUtxosTable.insert({
      lockId: 7,
      txid: '5'.repeat(64),
      vout: 0,
      satoshis: 1_000n,
      network: 'regtest',
      status: BitcoinUtxoStatus.FundingUtxo,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-09-11T00:00:00Z'),
      firstSeenBitcoinHeight: 100,
    });
    lock.fundingUtxoIds = [input.id];
    await db.execute('UPDATE BitcoinLocks SET fundingUtxoIds = ? WHERE uuid = ?', [[input.id], lock.uuid]);
    await securitizationTerms.recordFinalizedSecuritization(db, {
      block: historyBlock(100),
      extrinsicIndex: 1,
      lock: currentLock,
      origin: 'created',
    });

    const setup = await loadBitcoinLocksState(db);
    const release = await setup.releases.createLockRelease(setup.getLockById(7)!, {
      id: 'lock:7:1',
      kind: BitcoinReleaseKind.Lock,
      lockId: 7,
      sendId: 'lock:7:1',
      releaseNumber: 1,
      status: BitcoinReleaseStatus.WaitingForArgonRecognition,
      inputUtxoIds: [input.id],
      toScriptPubkey: `0x0020${'ab'.repeat(32)}`,
      bitcoinNetworkFee: 100n,
      destinationSatoshis: 900n,
      changeSatoshis: 0n,
      vaultSignatures: [],
      cosignBlockNumber: 230,
    });
    const settlementBlock = historyBlock(230);
    const blockWatch = {
      getHeaderByBlockNumber: vi.fn().mockResolvedValue(settlementBlock),
      getEventsWithSpec: vi.fn().mockResolvedValue({
        api: {} as ArgonClient,
        specVersion: 159,
        events: [
          historyEvent(159, 'bitcoinLocks', 'BitcoinUtxoCosigned', {
            lockId: 7,
            vaultId: 3,
            releaseNumber: 1,
            signatures: ['0x01'],
          }),
        ],
      }),
    } as unknown as BlockWatch;
    const bitcoinLocks = await loadBitcoinLocksState(db, undefined, { blockWatch });
    await bitcoinLocks.releases.reconcileLockRelease(bitcoinLocks.getLockById(7)!, false);

    expect(await db.bitcoinReleasesTable.getById(release.id)).toMatchObject({
      status: BitcoinReleaseStatus.Complete,
      argonCompletionBlockNumber: 230,
      argonCompletionBlockHash: '0x230',
      argonCompletionExtrinsicIndex: 2,
    });
    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
      status: BitcoinLockStatus.Released,
      activeReleaseId: undefined,
      removalReason: 'released',
      removalBlockNumber: 230,
    });
    expect((await db.bitcoinUtxosTable.fetchByLockId(7)).find(utxo => utxo.id === input.id)).toMatchObject({
      spendStatus: BitcoinUtxoSpendStatus.Spent,
      activeReleaseId: undefined,
      spentByReleaseId: release.id,
    });
    expect((await db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot('5owner'))?.terms).toEqual([
      expect.objectContaining({
        endTick: 230,
        endBlockNumber: 230,
        endBlockHash: '0x230',
        endExtrinsicIndex: 2,
        endReason: 'released',
      }),
    ]);
  });

  it.each([
    ['unsubmitted', undefined, undefined, undefined, BitcoinReleaseStatus.SubmittingRequestOnArgon],
    ['requested', 123, undefined, undefined, BitcoinReleaseStatus.WaitingForVaultCosign],
    ['cosigned', 123, new Uint8Array([1, 2, 3]), undefined, BitcoinReleaseStatus.ReadyForBitcoinBroadcast],
    ['broadcast', 123, new Uint8Array([1, 2, 3]), '3'.repeat(64), BitcoinReleaseStatus.ConfirmingOnBitcoin],
  ] as const)(
    'resumes a migrated %s Orphan return independently of its released Lock',
    async (_phase, requestedReleaseAtTick, vaultSignature, bitcoinTxid, expectedStatus) => {
      const { db, migrateToLatest } = await createTestDbAtMigration(32);
      const destinationScript = `0x0020${'cd'.repeat(32)}`;
      await db.execute(
        `INSERT INTO BitcoinLocks (
          uuid, status, utxoId, satoshis, lockedTargetPrice, liquidityPromised, ratchets,
          cosignVersion, lockDetails, network, hdPath, vaultId,
          removalBlockNumber, removalBlockHash, removalBlockTime, removalExtrinsicIndex, removalReason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'migrated-pending-orphan',
          'Released',
          7,
          1_000n,
          3_000n,
          0n,
          [],
          'v1',
          { ownerAccount: '5owner', createdAtArgonBlock: 10 },
          'regtest',
          "m/84'/1'/0'/0/0",
          3,
          100,
          '0x100',
          new Date('2026-01-01T00:00:00Z'),
          1,
          'released',
        ],
      );
      await db.execute(
        `INSERT INTO BitcoinUtxos (
          id, lockUtxoId, txid, vout, satoshis, network, status, firstSeenAt, firstSeenBitcoinHeight,
          releaseToDestinationAddress, releaseBitcoinNetworkFee
        ) VALUES
          (1, 7, ?, 0, 1000, 'regtest', 'FundingUtxo', ?, 90, ?, 10),
          (2, 7, ?, 0, 400, 'regtest', 'Orphaned', ?, 91, ?, 10)`,
        [
          '1'.repeat(64),
          new Date('2026-01-01T00:00:00Z'),
          destinationScript,
          '2'.repeat(64),
          new Date('2026-01-01T00:01:00Z'),
          destinationScript,
        ],
      );
      await db.execute('UPDATE BitcoinLocks SET fundingUtxoRecordId = 1 WHERE uuid = ?', ['migrated-pending-orphan']);
      await db.execute(
        `UPDATE BitcoinUtxos SET status = 'ReleaseCompleteAcknowledged', releaseTxid = ?,
          releasedAtBitcoinHeight = 95 WHERE id = 1`,
        ['4'.repeat(64)],
      );
      let oldStatus = 'ReleaseIsProcessingOnArgon';
      if (bitcoinTxid) oldStatus = 'ReleaseIsProcessingOnBitcoin';
      await db.execute(
        `UPDATE BitcoinUtxos SET status = ?, requestedReleaseAtTick = ?,
          releaseCosignVaultSignature = ?, releaseCosignHeight = ?, releaseTxid = ? WHERE id = 2`,
        [oldStatus, requestedReleaseAtTick, vaultSignature, vaultSignature ? 105 : undefined, bitcoinTxid],
      );
      await migrateToLatest();

      const releaseId = 'migration-33-release-2';
      const transactionTracker = {
        findLatestTxInfo: vi.fn().mockReturnValue(undefined),
      } as unknown as TransactionTracker;
      const blockWatch = {
        getFinalizedApi: async () => ({ query: { bitcoinLocks: { orphanedUtxosByAccount: async () => null } } }),
      } as unknown as BlockWatch;
      const mempool = {
        getTxStatus: vi.fn().mockResolvedValue({ isConfirmed: true, transactionBlockHeight: 120 }),
      } as unknown as BitcoinMempool;
      let store = await loadBitcoinLocksState(db, transactionTracker, { blockWatch, mempool });

      try {
        const migratedRelease = (await db.bitcoinReleasesTable.getById(releaseId))!;
        expect(migratedRelease).toMatchObject({
          kind: BitcoinReleaseKind.Orphan,
          status: expectedStatus,
          inputUtxoIds: [2],
          toScriptPubkey: destinationScript,
          bitcoinNetworkFee: 10n,
          destinationSatoshis: 390n,
          vaultSignatures: vaultSignature ? [vaultSignature] : [],
        });
        expect(migratedRelease.requestedReleaseAtTick).toBe(requestedReleaseAtTick);
        expect(migratedRelease.bitcoinTxid).toBe(bitcoinTxid);
        expect(migratedRelease.argonCompletionBlockNumber).toBeUndefined();
        expect(migratedRelease.argonCompletionBlockHash).toBeUndefined();
        expect(migratedRelease.argonCompletionBlockTime).toBeUndefined();
        expect(migratedRelease.argonCompletionExtrinsicIndex).toBeUndefined();
        expect(store.releases.getActiveDepositReleases().map(release => release.id)).toEqual([releaseId]);
        const wallet = new WalletForBitcoin(
          () => store,
          () => '5owner',
          {} as never,
        );
        expect(wallet.getUnattachedDeposits().map(input => input.id)).toEqual([2]);

        await store.releases.shutdown();
        store = await loadBitcoinLocksState(db, transactionTracker, { blockWatch, mempool });
        const input = store.utxoTracking.getUtxoRecordById(2)!;
        const release = store.releases.getById(releaseId)!;
        expect(release.status).toBe(expectedStatus);
        expect(input).toMatchObject({
          status: BitcoinUtxoStatus.Orphaned,
          spendStatus: BitcoinUtxoSpendStatus.Unspent,
          activeReleaseId: releaseId,
        });
        expect(store.releases.getActiveDepositReleases().map(record => record.id)).toEqual([releaseId]);

        if (expectedStatus === BitcoinReleaseStatus.SubmittingRequestOnArgon) {
          await store.releases.reconcileDepositReleases(store.getLockById(7)!);
          expect(store.releases.canRetryDepositReturn(input)).toBe(true);
          expect(await db.bitcoinReleasesTable.getById(releaseId)).toMatchObject({
            status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
            toScriptPubkey: destinationScript,
            bitcoinNetworkFee: 10n,
            statusError: expect.stringContaining('Retry the return'),
          });
        }
        if (expectedStatus === BitcoinReleaseStatus.ConfirmingOnBitcoin) {
          store.releases.data = reactive(store.releases.data);
          store.utxoTracking.data = reactive(store.utxoTracking.data);
          const pendingDeposits = computed(() => wallet.getUnattachedDeposits());
          expect(pendingDeposits.value.map(record => record.id)).toEqual([2]);
          await store.releases.syncDepositBitcoinProcessing(130);
          expect(pendingDeposits.value).toHaveLength(0);
          expect(await db.bitcoinReleasesTable.getById(releaseId)).toMatchObject({
            status: BitcoinReleaseStatus.Complete,
            bitcoinConfirmedHeight: 120,
          });
          expect(await db.bitcoinUtxosTable.getByLockOutpoint(7, '2'.repeat(64), 0)).toMatchObject({
            spendStatus: BitcoinUtxoSpendStatus.Spent,
            activeReleaseId: undefined,
            spentByReleaseId: releaseId,
          });
        }

        expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
          status: BitcoinLockStatus.Released,
          activeReleaseId: undefined,
          removalBlockNumber: 100,
        });
        expect(await db.bitcoinReleasesTable.getById('lock:7:1')).toMatchObject({
          kind: BitcoinReleaseKind.Lock,
          status: BitcoinReleaseStatus.Complete,
          bitcoinConfirmedHeight: 95,
        });
      } finally {
        await store.releases.shutdown();
      }
    },
  );

  it('clears a confirmed Orphan return migrated from the old completed state', async () => {
    const { db, migrateToLatest } = await createTestDbAtMigration(32);
    await db.execute(
      `INSERT INTO BitcoinLocks (
        uuid, status, utxoId, satoshis, lockedTargetPrice, liquidityPromised, ratchets,
        cosignVersion, lockDetails, network, hdPath, vaultId
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'migrated-orphan-lock',
        'LockedAndMinted',
        7,
        1_000n,
        3_000n,
        0n,
        [],
        'v1',
        { ownerAccount: '5owner', createdAtArgonBlock: 10 },
        'regtest',
        "m/84'/1'/0'/0/0",
        3,
      ],
    );
    await db.execute(
      `INSERT INTO BitcoinUtxos (
        id, lockUtxoId, txid, vout, satoshis, network, status, firstSeenAt, firstSeenBitcoinHeight
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [1, 7, '1'.repeat(64), 0, 1_000n, 'regtest', 'FundingUtxo', new Date('2026-01-01T00:00:00Z'), 100],
    );
    await db.execute(
      `INSERT INTO BitcoinUtxos (
        id, lockUtxoId, txid, vout, satoshis, network, status, firstSeenAt, firstSeenBitcoinHeight,
        releaseToDestinationAddress, releaseBitcoinNetworkFee, releaseTxid, releasedAtBitcoinHeight
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        2,
        7,
        '2'.repeat(64),
        0,
        400n,
        'regtest',
        'ReleaseComplete',
        new Date('2026-01-01T00:01:00Z'),
        101,
        `0x0020${'cd'.repeat(32)}`,
        10n,
        '3'.repeat(64),
        110,
      ],
    );
    await db.execute('UPDATE BitcoinLocks SET fundingUtxoRecordId = ? WHERE uuid = ?', [1, 'migrated-orphan-lock']);
    await migrateToLatest();

    const bitcoinLocks = await loadBitcoinLocksState(db);
    bitcoinLocks.releases.data = reactive(bitcoinLocks.releases.data);
    const pendingReturns = computed(() => bitcoinLocks.releases.getActiveDepositReleases());
    expect(pendingReturns.value).toEqual([
      expect.objectContaining({
        id: 'migration-33-release-2',
        kind: BitcoinReleaseKind.Orphan,
        status: BitcoinReleaseStatus.WaitingForArgonRecognition,
        bitcoinConfirmedHeight: 110,
      }),
    ]);

    try {
      await bitcoinLocks.releases.syncDepositBitcoinProcessing(200);

      expect(pendingReturns.value).toHaveLength(0);
      expect(await db.bitcoinReleasesTable.getById('migration-33-release-2')).toMatchObject({
        status: BitcoinReleaseStatus.Complete,
        bitcoinConfirmedHeight: 110,
      });
      expect(await db.bitcoinUtxosTable.getByLockOutpoint(7, '2'.repeat(64), 0)).toMatchObject({
        spendStatus: BitcoinUtxoSpendStatus.Spent,
        activeReleaseId: undefined,
        spentByReleaseId: 'migration-33-release-2',
      });
      expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
        status: BitcoinLockStatus.LockFunded,
        fundingUtxoIds: [1],
        fundedSatoshis: 1_000n,
      });
      expect(await db.bitcoinUtxosTable.getByLockOutpoint(7, '1'.repeat(64), 0)).toMatchObject({
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
      });
    } finally {
      await bitcoinLocks.releases.shutdown();
    }
  });

  it('keeps an Orphan return separate from Lock funding through restart and completion', async () => {
    const db = await createTestDb();
    const pendingLock = await db.bitcoinLocksTable.insertPending({
      uuid: 'orphan-lock',
      status: BitcoinLockStatus.LockPendingFunding,
      securitizedSatoshis: 1_000n,
      cosignVersion: 'v1',
      network: 'regtest',
      hdPath: "m/84'/1'/0'/0/2",
      vaultId: 3,
    });
    await db.execute('UPDATE BitcoinLocks SET lockId = ?, status = ?, fundedSatoshis = ? WHERE uuid = ?', [
      8,
      BitcoinLockStatus.LockFunded,
      600n,
      pendingLock.uuid,
    ]);
    const fundingUtxo = await db.bitcoinUtxosTable.insert({
      lockId: 8,
      txid: '3'.repeat(64),
      vout: 0,
      satoshis: 600n,
      network: 'regtest',
      status: BitcoinUtxoStatus.FundingUtxo,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-09-11T00:00:00Z'),
      firstSeenBitcoinHeight: 100,
    });
    const orphanUtxo = await db.bitcoinUtxosTable.insert({
      lockId: 8,
      txid: '4'.repeat(64),
      vout: 1,
      satoshis: 400n,
      network: 'regtest',
      status: BitcoinUtxoStatus.Orphaned,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-09-11T00:01:00Z'),
      firstSeenBitcoinHeight: 101,
    });
    await db.execute('UPDATE BitcoinLocks SET fundingUtxoIds = ? WHERE uuid = ?', [[fundingUtxo.id], pendingLock.uuid]);

    const lock = (await db.bitcoinLocksTable.getByLockId(8))!;
    const tracking = createUtxoTracking(db);
    tracking.load(await db.bitcoinUtxosTable.fetchAll());
    const releases = new BitcoinReleases(
      {} as BitcoinLocks,
      Promise.resolve(db),
      tracking,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await releases.load();
    const trackedOrphan = tracking.getUtxoRecordById(orphanUtxo.id)!;
    const destinationScript = `0x0020${'cd'.repeat(32)}`;
    const destinationAddress = BitcoinLocks.formatP2wshAddress(destinationScript, BitcoinNetwork.Regtest);
    const submitAndWatch = vi.fn(async () => {
      expect(await db.bitcoinReleasesTable.getById('orphan-release-1')).toMatchObject({
        kind: BitcoinReleaseKind.Orphan,
        status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
        inputUtxoIds: [orphanUtxo.id],
        toScriptPubkey: destinationScript,
      });
      expect(await db.bitcoinUtxosTable.getByLockOutpoint(8, orphanUtxo.txid, orphanUtxo.vout)).toMatchObject({
        status: BitcoinUtxoStatus.Orphaned,
        activeReleaseId: 'orphan-release-1',
      });
      expect(await db.bitcoinLocksTable.getByLockId(8)).toMatchObject({
        status: BitcoinLockStatus.LockFunded,
        fundingUtxoIds: [fundingUtxo.id],
        activeReleaseId: undefined,
      });
      throw new Error('Argon submission unavailable');
    });
    const transactionTracker = {
      findLatestTxAttempt: vi.fn().mockResolvedValue(undefined),
      submitAndWatch,
    } as unknown as TransactionTracker;
    const bitcoinLocks = {
      bitcoinNetwork: BitcoinNetwork.Regtest,
      getLockById: () => lock,
      ensureBitcoinActionsAvailable: () => undefined,
      runInQueueForLock: async (_lock: IBitcoinLockRecord, task: () => Promise<unknown>) => await task(),
      utxoTracking: tracking,
      releases,
    } as unknown as BitcoinLocks;
    const operation = new BitcoinOrphanRelease(bitcoinLocks, transactionTracker);
    const txSigner = { address: 'owner-account' } as TxSigner;
    const tx = {} as SubmittableExtrinsic;

    await expect(
      operation.submit(
        {
          lock,
          record: trackedOrphan,
          toScriptPubkey: destinationAddress,
          bitcoinNetworkFee: 25n,
          txSigner,
          client: {} as ArgonClient,
        },
        {
          client: {} as ArgonClient,
          txs: [tx],
          txSigner,
          metadata: {
            releaseId: 'orphan-release-1',
            releaseKind: 'Orphan',
            lockId: 8,
            utxoRecordId: orphanUtxo.id,
            utxoRef: { txid: orphanUtxo.txid, vout: orphanUtxo.vout },
            toScriptPubkey: destinationScript,
            bitcoinNetworkFee: 25n,
          },
          operationKey: `owner-account:8:${orphanUtxo.txid}:${orphanUtxo.vout}`,
          tx,
          txFeePlusTip: 1n,
          availableBalance: 1_000n,
          canAfford: true,
        },
      ),
    ).rejects.toThrow('Argon submission unavailable');

    const findLatestTxInfo = vi.fn<TransactionTracker['findLatestTxInfo']>(() => undefined);
    const interrupted = await loadBitcoinLocksState(db, { findLatestTxInfo } as unknown as TransactionTracker);
    interrupted.releases.data = reactive(interrupted.releases.data);
    const interruptedOrphan = interrupted.utxoTracking.getUtxoRecordById(orphanUtxo.id)!;
    const interruptedRelease = interrupted.releases.getById('orphan-release-1')!;
    await interrupted.releases.recordRetryableError(
      interruptedRelease,
      'The return request was not submitted. Retry the return.',
    );
    const canRetry = computed(() => interrupted.releases.canRetryDepositReturn(interruptedOrphan));
    expect(interrupted.releases.canRequestDepositReturn(lock, interruptedOrphan)).toBe(false);
    expect(canRetry.value).toBe(true);
    expect(interruptedRelease).toMatchObject({ toScriptPubkey: destinationScript, bitcoinNetworkFee: 25n });
    const pending = new TransactionInfo({
      tx: {
        status: TransactionStatus.Submitted,
        isFinalized: false,
        createdAt: new Date('2026-09-11T00:02:00Z'),
      } as ITransactionRecord,
      txResult: {} as TxResult,
    });
    findLatestTxInfo.mockReturnValue(pending);
    expect(interrupted.releases.canRetryDepositReturn(interruptedOrphan)).toBe(false);
    pending.tx.status = TransactionStatus.Error;
    expect(interrupted.releases.canRetryDepositReturn(interruptedOrphan)).toBe(true);
    findLatestTxInfo.mockReturnValue(undefined);
    await interrupted.releases.recordArgonRequest(interruptedRelease, { requestedReleaseAtTick: 101 });
    expect(canRetry.value).toBe(false);

    let restarted = await loadOrphanReleaseState(db, orphanUtxo.id);
    await restarted.releases.recordArgonRequest(restarted.release, { requestedReleaseAtTick: 101 });
    await restarted.releases.recordVaultCosign(restarted.release, {
      vaultSignatures: [new Uint8Array([1])],
      cosignBlockNumber: 110,
    });
    await restarted.releases.recordBitcoinBroadcast(restarted.release, {
      bitcoinTxid: 'orphan-return',
      bitcoinFirstSeenAt: new Date('2026-09-11T01:00:00Z'),
      bitcoinFirstSeenHeight: 120,
      bitcoinFirstSeenOracleHeight: 115,
    });
    await restarted.releases.completeDepositRelease(restarted.orphan, restarted.release, 126);

    restarted = await loadOrphanReleaseState(db, orphanUtxo.id);
    expect(restarted.release).toMatchObject({
      status: BitcoinReleaseStatus.Complete,
      bitcoinConfirmedHeight: 126,
    });
    expect(restarted.orphan).toMatchObject({
      status: BitcoinUtxoStatus.Orphaned,
      spendStatus: BitcoinUtxoSpendStatus.Spent,
      activeReleaseId: undefined,
      spentByReleaseId: 'orphan-release-1',
    });
    expect(restarted.lock).toMatchObject({
      status: BitcoinLockStatus.LockFunded,
      fundingUtxoIds: [fundingUtxo.id],
      activeReleaseId: undefined,
    });
    expect(restarted.releases.getLatestForLock(restarted.lock)).toBeUndefined();
  });
});

describe('Bitcoin send planning', () => {
  const sources = [
    {
      channel: { fundedSatoshis: 1_000_000n, fissionedSatoshis: 0n },
      fullReleaseFee: 10_000n,
      partialReleaseFee: 12_000n,
    },
    {
      channel: { fundedSatoshis: 2_000_000n, fissionedSatoshis: 0n },
      fullReleaseFee: 15_000n,
      partialReleaseFee: 18_000n,
    },
  ];

  it('deducts the network fee from an arbitrary requested send amount', () => {
    const [release] = BitcoinReleases.createSendPlan(sources, 500_000n, 100_000n);

    expect(release).toEqual({
      channel: sources[1].channel,
      bitcoinNetworkFee: 18_000n,
      grossSatoshis: 500_000n,
      destinationSatoshis: 482_000n,
    });
    expect(release.channel.fundedSatoshis - release.grossSatoshis).toBe(1_500_000n);
  });

  it('plans concurrent releases whose fee-inclusive amounts add up to the requested amount', () => {
    const releases = BitcoinReleases.createSendPlan(sources, 2_500_000n, 100_000n);

    expect(releases).toHaveLength(2);
    expect(releases.reduce((total, release) => total + release.grossSatoshis, 0n)).toBe(2_500_000n);
    expect(releases.reduce((total, release) => total + release.destinationSatoshis, 0n)).toBe(2_470_000n);
    expect(releases.reduce((total, release) => total + release.bitcoinNetworkFee, 0n)).toBe(30_000n);
    expect(releases.every(release => release.channel.fundedSatoshis - release.grossSatoshis >= 100_000n)).toBe(true);
  });

  it('fully releases the smallest channels when the amount reaches partial-release capacity', () => {
    const releases = BitcoinReleases.createSendPlan(sources, 2_900_000n, 100_000n);

    expect(releases.map(release => release.grossSatoshis)).toEqual([1_000_000n, 1_900_000n]);
    expect(releases[0].destinationSatoshis).toBe(990_000n);
    expect(releases[1].channel.fundedSatoshis - releases[1].grossSatoshis).toBe(100_000n);
  });

  it('rejects an amount that would leave an invalid retained output', () => {
    expect(() => BitcoinReleases.createSendPlan([sources[0]], 950_000n, 100_000n)).toThrow(
      'each retained Channel keeps its required Bitcoin',
    );
  });

  it('releases only the Bitcoin above an active Liquid', () => {
    const source = {
      channel: { fundedSatoshis: 1_000_000n, fissionedSatoshis: 600_000n },
      fullReleaseFee: 10_000n,
      partialReleaseFee: 12_000n,
    };

    const [release] = BitcoinReleases.createSendPlan([source], 400_000n, 100_000n);

    expect(release).toEqual({
      channel: source.channel,
      bitcoinNetworkFee: 12_000n,
      grossSatoshis: 400_000n,
      destinationSatoshis: 388_000n,
    });
    expect(source.channel.fundedSatoshis - release.grossSatoshis).toBe(source.channel.fissionedSatoshis);
    expect(() => BitcoinReleases.createSendPlan([source], 400_001n, 100_000n)).toThrow(
      'each retained Channel keeps its required Bitcoin',
    );
  });

  it('combines a full unused Channel with excess above an active Liquid', () => {
    const liquidSource = {
      channel: { fundedSatoshis: 800_000n, fissionedSatoshis: 600_000n },
      fullReleaseFee: 10_000n,
      partialReleaseFee: 12_000n,
    };

    const releases = BitcoinReleases.createSendPlan([liquidSource, sources[0]], 1_200_000n, 100_000n);

    expect(releases.map(release => release.grossSatoshis)).toEqual([200_000n, 1_000_000n]);
    expect(releases[0].channel).toBe(liquidSource.channel);
    expect(releases[1].channel).toBe(sources[0].channel);
  });

  it('fully releases a later Channel when an earlier Channel cannot make the amount valid', () => {
    const small = {
      channel: { fundedSatoshis: 110_000n, fissionedSatoshis: 0n },
      fullReleaseFee: 10_000n,
      partialReleaseFee: 10_000n,
    };
    const large = {
      channel: { fundedSatoshis: 120_000n, fissionedSatoshis: 0n },
      fullReleaseFee: 10_000n,
      partialReleaseFee: 10_000n,
    };

    expect(BitcoinReleases.createSendPlan([small, large], 120_000n, 100_000n)).toEqual([
      {
        channel: large.channel,
        bitcoinNetworkFee: 10_000n,
        grossSatoshis: 120_000n,
        destinationSatoshis: 110_000n,
      },
    ]);
  });
});

async function loadReleaseState(
  db: Awaited<ReturnType<typeof createTestDb>>,
  options: { walletKeys?: WalletKeys; mempool?: BitcoinMempool; blockWatch?: BlockWatch } = {},
) {
  const bitcoinLocks = await loadBitcoinLocksState(db, undefined, options);
  return {
    bitcoinLocks,
    lock: bitcoinLocks.getLockById(7)!,
    release: bitcoinLocks.releases.getById('lock:7:1')!,
    releases: bitcoinLocks.releases,
    tracking: bitcoinLocks.utxoTracking,
  };
}

async function loadBitcoinLocksState(
  db: Awaited<ReturnType<typeof createTestDb>>,
  transactionTracker?: TransactionTracker,
  options: { walletKeys?: WalletKeys; mempool?: BitcoinMempool; blockWatch?: BlockWatch } = {},
): Promise<BitcoinLocks> {
  const bitcoinLocks = createStore({ db, transactionTracker, ...options });
  bitcoinLocks.data.bitcoinNetwork = BitcoinNetwork.Regtest;
  for (const lock of await db.bitcoinLocksTable.fetchAll()) {
    if (lock.lockId !== undefined) bitcoinLocks.data.locksByLockId[lock.lockId] = lock;
  }
  bitcoinLocks.utxoTracking.load(await db.bitcoinUtxosTable.fetchAll());
  await bitcoinLocks.releases.load();
  return bitcoinLocks;
}

async function loadOrphanReleaseState(db: Awaited<ReturnType<typeof createTestDb>>, orphanUtxoId: number) {
  const tracking = createUtxoTracking(db);
  tracking.load(await db.bitcoinUtxosTable.fetchAll());
  const releases = new BitcoinReleases(
    {} as BitcoinLocks,
    Promise.resolve(db),
    tracking,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await releases.load();
  return {
    lock: (await db.bitcoinLocksTable.getByLockId(8))!,
    orphan: tracking.getUtxoRecordById(orphanUtxoId)!,
    release: releases.getById('orphan-release-1')!,
    releases,
  };
}

function createUtxoTracking(db: Awaited<ReturnType<typeof createTestDb>>): BitcoinUtxoTracking {
  return new BitcoinUtxoTracking({
    dbPromise: Promise.resolve(db),
    getBitcoinNetwork: () => BitcoinNetwork.Regtest,
    getOracleBitcoinBlockHeight: () => 100,
    getConfig: () => undefined,
    getMainchainClient: async () => ({}) as ArgonClient,
    mempool: {} as never,
  });
}
