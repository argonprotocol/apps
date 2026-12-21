import { describe, expect, it, vi } from 'vitest';
import BigNumber from 'bignumber.js';
import {
  type ArgonClient,
  type ArgonApi,
  type ArgonCurrentQueryClient,
  type BlockWatch,
  type IBlockHeaderInfo,
  type IBitcoinLockRollover,
  BitcoinLock,
  BitcoinFission,
  AccountActivityKind,
  ACCOUNT_ACTIVITY_DEFINITION_VERSION,
  convertBitcoinTargetValueToPricePerBtc,
} from '@argonprotocol/apps-core';
import * as BitcoinHistory from '../lib/recovery/BitcoinLockHistory.ts';
import BitcoinLocks from '../lib/BitcoinLocks.ts';
import { WalletForBitcoin } from '../lib/WalletForBitcoin.ts';
import BitcoinMempool from '../lib/BitcoinMempool.ts';
import { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import type { Db } from '../lib/Db.ts';
import type { IBitcoinFissionRecord } from '../interfaces/IBitcoinFissionRecord.ts';
import { WalletKeys, bitcoinLockHdPath } from '../lib/WalletKeys.ts';
import { WalletSecrets } from '../lib/WalletSecrets.ts';
import { AccountSecurity } from '../lib/AccountSecurity.ts';
import { invoke } from '@tauri-apps/api/core';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import { BitcoinUtxoSpendStatus, BitcoinUtxoStatus } from '../lib/db/BitcoinUtxosTable.ts';
import { BitcoinReleaseKind, BitcoinReleaseStatus } from '../interfaces/IBitcoinReleaseRecord.ts';
import { ExtrinsicType } from '../lib/db/TransactionsTable.ts';
import { hexToU8a, u8aToHex, PriceIndex } from '@argonprotocol/mainchain';
import { historicalEventChanges } from '@argonprotocol/runtime-client/events.generated';
import { bigintCodec, numberCodec, optionCodec } from '../../core/__test__/helpers/codecs.ts';
import { encodeAddress, sha256AsU8a } from '@polkadot/util-crypto';
import { getBitcoinAlertNotices, getBitcoinLockExpiryNotices } from '../lib/Alerts.ts';
import { BitcoinFinancials } from '../lib/financials/BitcoinLocks.ts';
import { BitcoinFissionRecovery } from '../lib/recovery/BitcoinFissions.ts';
import { publishBitcoinHistoryReplay, restoreFinancialHistory } from '../lib/recovery/index.ts';
import { findAddressActivity } from '../lib/IndexerClient.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { bitcoinRecoveryEventPolicies } from '../lib/recovery/BitcoinLockReplay.ts';
import {
  createBitcoinLockConfig,
  createCurrentLock,
  createLock,
  createStore,
  createHistoricalLock,
  historyBlock,
  historyEvent,
} from './helpers/bitcoin.ts';
import { nextTick, reactive, watch, watchEffect } from 'vue';
import { getTransactionActivityDate } from '../lib/TransactionDetails.ts';
import { BitcoinNetwork, CosignScript, HDKey, bip39 } from '@argonprotocol/bitcoin';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../lib/IndexerClient.ts', () => ({ findAddressActivity: vi.fn() }));

vi.mock('../lib/recovery/BitcoinLockHistory.ts', async importOriginal => ({
  ...(await importOriginal()),
  getHistoricalBitcoinFundingUtxos: vi.fn(),
  getHistoricalBitcoinLock: vi.fn(),
  getHistoricalBitcoinPendingMints: vi.fn(),
  getHistoricalBitcoinReleaseRequest: vi.fn(),
}));

vi.mock('../stores/mainchain.ts', () => ({
  getMainchainClient: vi.fn(async () => ({})),
}));

const getBitcoinLock = vi.spyOn(BitcoinLock, 'get');
const getBitcoinLockIdsByOwner = vi.spyOn(BitcoinLock, 'idsByOwner');
vi.spyOn(BitcoinLock, 'getRollovers').mockResolvedValue([]);

async function publishRecoveredHistory(store: BitcoinLocks, asOfBlock = 0) {
  return publishBitcoinHistoryReplay({ bitcoinLocks: store, asOfBlock });
}

describe('BitcoinLocks recovery', () => {
  it('recovers detected outpoints without backdating newer funding or replacing current state', async () => {
    const db = await createTestDb();
    const keys = createMockWalletKeys('//Alice', { canSign: false });
    const block = historyBlock(200);
    const blockWatch = { getApi: async () => ({}), finalizedBlockHeader: block } as unknown as BlockWatch;
    const store = createStore({ db, walletKeys: keys, blockWatch });
    const current = createCurrentLock({
      lockId: 7,
      ownerAccount: keys.defaultArgonAddress,
      fundedSatoshis: 75_000n,
      fundingUtxos: [],
    });
    const pending = await db.bitcoinLocksTable.insertPending(
      createLock({
        uuid: 'synthetic-detected-funding',
        utxoId: 7,
        status: BitcoinLockStatus.LockPendingFunding,
        createdAt: '2026-01-01T00:00:00Z',
      }),
    );
    const record = await db.bitcoinLocksTable.finalizePending({ uuid: pending.uuid, lock: current });
    await db.bitcoinLocksTable.updateFromCurrentLock(record, current);
    store.data.locksByLockId[7] = record;
    const txid = `0x${'cd'.repeat(32)}`;
    const [spent, newer] = await store.utxoTracking.syncFundingUtxos(record, {
      ...current,
      fundingUtxos: [
        { utxoRef: { txid, vout: 0 }, satoshis: 50_000n },
        { utxoRef: { txid, vout: 2 }, satoshis: 25_000n },
      ],
    });
    await db.bitcoinUtxosTable.setSpent(spent, 'synthetic-completed-release');
    const currentFundingIds = [...record.fundingUtxoIds];
    const before = await db.bitcoinUtxosTable.fetchByLockId(7);
    expect(newer.firstSeenOnArgonAt!.getTime()).toBeGreaterThan(block.blockTime);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockRejectedValue(new Error('Snapshot unavailable'));
    try {
      await store.recovery.beginHistoryReplay({ lockScope: 'all' });
      await store.recovery.recoverBlock(block, [
        historyEvent(164, 'bitcoinUtxos', 'UtxoDetected', {
          lockId: 7,
          utxoRef: { txid, outputIndex: 0 },
          satoshisReceived: 50_000n,
          bitcoinHeight: 300n,
        }),
        historyEvent(164, 'bitcoinUtxos', 'UtxoDetected', {
          lockId: 7,
          utxoRef: { txid, outputIndex: 1 },
          satoshisReceived: 15_000n,
          bitcoinHeight: 300n,
        }),
        historyEvent(164, 'bitcoinUtxos', 'UtxoDetected', {
          lockId: 7,
          utxoRef: { txid, outputIndex: 1 },
          satoshisReceived: 15_000n,
          bitcoinHeight: 300n,
        }),
      ]);
      expect(await db.bitcoinUtxosTable.fetchByLockId(7)).toEqual(before);
      expect(spent.firstSeenOnArgonAt!.getTime()).toBeGreaterThan(block.blockTime);
      expect(store.getLockById(7)?.fundedSatoshis).toBe(75_000n);

      await publishRecoveredHistory(store, 200);
      const funding = await db.bitcoinUtxosTable.fetchByLockId(7);
      expect(funding).toHaveLength(3);
      expect(funding.find(utxo => utxo.vout === 0)).toMatchObject({
        txid,
        satoshis: 50_000n,
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Spent,
        spentByReleaseId: 'synthetic-completed-release',
        firstSeenOnArgonAt: new Date(block.blockTime),
      });
      const recovered = funding.find(utxo => utxo.vout === 1)!;
      expect(recovered).toMatchObject({
        txid,
        satoshis: 15_000n,
        status: BitcoinUtxoStatus.FundingUtxo,
        firstSeenOnArgonAt: new Date(block.blockTime),
      });
      expect(getTransactionActivityDate(recovered)).toEqual(new Date(block.blockTime));
      expect(funding.find(utxo => utxo.vout === 2)?.firstSeenOnArgonAt).toEqual(newer.firstSeenOnArgonAt);
      expect(store.getLockById(7)).toMatchObject({
        fundedSatoshis: 75_000n,
        fundingUtxoIds: currentFundingIds,
        status: BitcoinLockStatus.LockFunded,
        securitizedSatoshis: current.securitizedSatoshis,
      });
      expect(await db.bitcoinFissionsTable.fetchAll(keys.defaultArgonAddress)).toEqual([]);
    } finally {
      vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockReset();
      await db.close();
    }
  });

  it('commits a confirmed renewal together and retains valid funding after a failed write or replay', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys('//RenewalSettlement');
    const ownerAccount = walletKeys.defaultArgonAddress;
    const options = {
      db,
      blockWatch: { finalizedBlockHeader: historyBlock(0), getFinalizedApi: async () => ({}) } as BlockWatch,
      walletKeys,
    };
    const store = createStore(options);
    store.fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    const key = await store.getDerivedPubkey(1, 0);
    const source = new BitcoinLock(createCurrentLock({ ownerAccount, ownerPubkey: u8aToHex(key.ownerBitcoinPubkey) }));
    const renewed = new BitcoinLock(
      createCurrentLock({
        ...source,
        lockId: 8,
        fundedSatoshis: source.fundedSatoshis - 100n,
        fundingUtxos: [{ utxoRef: { txid: '1'.repeat(64), vout: 0 }, satoshis: source.fundedSatoshis - 100n }],
        createdAtArgonBlock: 200,
        vaultClaimHeight: 900,
        openClaimHeight: 1_000,
        p2wshScriptHashHex: `0020${'11'.repeat(32)}`,
      }),
    );
    const settledSource = new BitcoinLock(
      createCurrentLock({
        ...source,
        fundedSatoshis: 0n,
        fundingUtxos: [],
        securitizedSatoshis: 0n,
        securitizationCoverageMicrogons: 0n,
        securityFees: 0n,
      }),
    );
    const event = {
      section: 'bitcoinLocks',
      method: 'BitcoinLockRolledOver',
      data: {
        lockId: source.lockId,
        successorLockId: renewed.lockId,
        utxoRef: { txid: renewed.fundingUtxos[0].utxoRef.txid, outputIndex: 0 },
        bitcoinHeight: 600n,
      },
    } as const;
    const settlement = {
      blocks: [
        { block: historyBlock(200), events: [{ event, phase: { type: 'Initialization' as const }, topics: [] }] },
      ],
      snapshot: { block: historyBlock(201), api: {} as ArgonCurrentQueryClient },
    };
    const pairRead = vi.spyOn(BitcoinLock, 'getMany').mockResolvedValue([settledSource, renewed]);
    try {
      await expect(
        store.recordFinalizedRollovers({ ...settlement, lockBaselines: await db.bitcoinLocksTable.fetchAll() }),
      ).rejects.toThrow('Run Find Missing Data');
      expect(await db.bitcoinLocksTable.fetchAll()).toEqual([]);
      expect(store.data.financialRevision).toBe(0);

      getBitcoinLockIdsByOwner.mockResolvedValue([source.lockId]);
      getBitcoinLock.mockResolvedValue(source);
      await store.syncCurrentLocks({ requireComplete: true });
      const original = store.getLockById(source.lockId)!;
      const input = store.utxoTracking.getFundingUtxos(original)[0];
      const originalUuid = original.uuid;
      await db.transactionsTable.insert({
        extrinsicHash: `0x${'11'.repeat(32)}`,
        extrinsicMethodJson: {},
        extrinsicType: ExtrinsicType.BitcoinRequestLock,
        accountAddress: ownerAccount,
        submittedAtBlockHeight: 99,
        submittedAtTime: new Date('2026-01-01T00:00:00Z'),
        txNonce: 0,
        mortalityPeriod: 64,
        metadataJson: { bitcoin: { uuid: originalUuid, hdPath: key.hdPath, vaultId: source.vaultId } },
      });
      const revision = store.data.financialRevision;
      store.data.pendingRollovers = [
        {
          lock: source,
          successor: renewed,
          request: {
            successorLockId: renewed.lockId,
            bitcoinNetworkFee: 100n,
            redemptionAmount: 0n,
            expectedTransactionId: `0x${'11'.repeat(32)}`,
            ownerSignatures: [],
            expiresAtBitcoinHeight: 700,
          },
          acceptance: null,
          settlement: null,
        },
      ];
      original.isHistoryRecoveryPending = true;
      vi.spyOn(BitcoinLock, 'getRollovers').mockResolvedValueOnce([
        { ...store.data.pendingRollovers[0], lock: source, successor: renewed },
      ]);
      await store['refreshPendingRollovers'](settlement.snapshot.api, 100);
      expect(store.data.pendingRollovers?.map(rollover => rollover.lock.lockId)).toEqual([source.lockId]);
      delete original.isHistoryRecoveryPending;

      await db.execute(`CREATE TRIGGER reject_renewed_funding BEFORE UPDATE OF spendStatus ON BitcoinUtxos
        WHEN OLD.lockId = 7 BEGIN SELECT RAISE(ABORT, 'renewal funding write failed'); END`);
      await expect(
        store.recordFinalizedRollovers({ ...settlement, lockBaselines: await db.bitcoinLocksTable.fetchAll() }),
      ).rejects.toThrow('renewal funding write failed');
      // Native pending state has disappeared, but failed canonical settlement must retain the visible work.
      await store['refreshPendingRollovers'](settlement.snapshot.api, 201);
      expect(store.data.pendingRollovers?.map(rollover => rollover.lock.lockId)).toEqual([source.lockId]);
      expect(store.getLockById(source.lockId)).toBe(original);
      expect(original.fundedSatoshis).toBe(source.fundedSatoshis);
      expect(input.spendStatus).toBe(BitcoinUtxoSpendStatus.Unspent);
      expect(store.getLockById(renewed.lockId)).toBeUndefined();
      expect(store.data.financialRevision).toBe(revision);
      expect(await db.bitcoinLocksTable.getByLockId(source.lockId)).toMatchObject({
        fundedSatoshis: source.fundedSatoshis,
      });
      expect(await db.bitcoinLocksTable.getByLockId(renewed.lockId)).toBeUndefined();
      expect(await db.bitcoinUtxosTable.fetchByLockId(renewed.lockId)).toEqual([]);
      expect((await db.bitcoinUtxosTable.fetchByLockId(source.lockId))[0].spendStatus).toBe(
        BitcoinUtxoSpendStatus.Unspent,
      );

      await db.execute('DROP TRIGGER reject_renewed_funding');
      const restarted = createStore(options);
      restarted.fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
      restarted.utxoTracking.load(await db.bitcoinUtxosTable.fetchAll());
      await restarted.recordFinalizedRollovers({ ...settlement, lockBaselines: await db.bitcoinLocksTable.fetchAll() });
      await store.recordFinalizedRollovers({ ...settlement, lockBaselines: await db.bitcoinLocksTable.fetchAll() });
      await store['refreshPendingRollovers'](settlement.snapshot.api, 201);
      expect(store.data.pendingRollovers).toEqual([]);
      const replacement = store.getLockById(renewed.lockId)!;
      expect(store.getLockById(source.lockId)).toBe(original);
      expect(original).toMatchObject({
        uuid: originalUuid,
        fundedSatoshis: 0n,
        fundingUtxoIds: [],
        status: BitcoinLockStatus.LockPendingFunding,
      });
      expect(original.scriptDetails?.p2wshScriptHashHex).toBe(source.p2wshScriptHashHex);
      expect(input.spendStatus).toBe(BitcoinUtxoSpendStatus.Spent);
      expect(replacement.uuid).not.toBe(originalUuid);
      expect(replacement.hdPath).toBe(original.hdPath);
      expect(replacement.hdPath).toBe(key.hdPath);
      expect(replacement.fundedSatoshis).toBe(source.fundedSatoshis - 100n);
      expect(replacement.scriptDetails?.vaultClaimHeight).toBe(renewed.vaultClaimHeight);
      expect(await db.bitcoinLocksTable.getByLockId(renewed.lockId)).toMatchObject({
        renewedFromLockId: source.lockId,
        renewedAtArgonBlock: 200,
      });
      expect((await db.bitcoinUtxosTable.fetchByLockId(source.lockId))[0].spendStatus).toBe(
        BitcoinUtxoSpendStatus.Spent,
      );
      expect((await db.bitcoinLocksTable.fetchAll()).reduce((sum, lock) => sum + lock.fundedSatoshis, 0n)).toBe(
        renewed.fundedSatoshis,
      );

      await restarted.recordFinalizedRollovers({ ...settlement, lockBaselines: await db.bitcoinLocksTable.fetchAll() });
      expect(restarted.getLockById(source.lockId)?.uuid).toBe(originalUuid);
      expect(restarted.getLockById(renewed.lockId)?.uuid).toBe(replacement.uuid);
      expect(restarted.getLockById(renewed.lockId)).toMatchObject({
        renewedFromLockId: source.lockId,
        renewedAtArgonBlock: 200,
      });
      expect(await db.bitcoinLocksTable.fetchAll()).toHaveLength(2);
      expect(await db.bitcoinUtxosTable.fetchAll()).toHaveLength(2);

      // Replaying settlement retains later deposits and their funding receipts on either address.
      const laterDeposit = { utxoRef: { txid: '2'.repeat(64), vout: 0 }, satoshis: 2_000n };
      const topUp = { utxoRef: { txid: '3'.repeat(64), vout: 0 }, satoshis: 500n };
      pairRead.mockResolvedValue([
        new BitcoinLock(
          createCurrentLock({ ...settledSource, fundedSatoshis: laterDeposit.satoshis, fundingUtxos: [laterDeposit] }),
        ),
        new BitcoinLock(
          createCurrentLock({
            ...renewed,
            fundedSatoshis: renewed.fundedSatoshis + topUp.satoshis,
            fundingUtxos: [...renewed.fundingUtxos, topUp],
          }),
        ),
      ]);
      await restarted.recordFinalizedRollovers({ ...settlement, lockBaselines: await db.bitcoinLocksTable.fetchAll() });
      const reused = restarted.getLockById(source.lockId)!;
      expect(reused.fundedSatoshis).toBe(laterDeposit.satoshis);
      expect(restarted.utxoTracking.getFundingUtxos(reused)[0].spendStatus).toBe(BitcoinUtxoSpendStatus.Unspent);
      const currentRenewed = restarted.getLockById(renewed.lockId)!;
      expect(restarted.utxoTracking.getUnacknowledgedFundingUtxos(currentRenewed).map(utxo => utxo.txid)).toEqual([
        topUp.utxoRef.txid,
      ]);
      expect(
        (await db.bitcoinUtxosTable.fetchByLockId(renewed.lockId)).find(utxo => utxo.txid === topUp.utxoRef.txid)
          ?.isDepositAcknowledged,
      ).toBe(false);
      expect(
        restarted.utxoTracking.getFundingUtxos(currentRenewed).find(utxo => utxo.txid === event.data.utxoRef.txid)
          ?.isDepositAcknowledged,
      ).toBe(true);
      expect((await db.bitcoinLocksTable.fetchAll()).reduce((sum, lock) => sum + lock.fundedSatoshis, 0n)).toBe(
        renewed.fundedSatoshis + laterDeposit.satoshis + topUp.satoshis,
      );

      const lockBaselines = await db.bitcoinLocksTable.fetchAll();
      const newerDeposit = { utxoRef: { txid: '4'.repeat(64), vout: 0 }, satoshis: 700n };
      const newerRenewed = new BitcoinLock({
        ...renewed,
        fundedSatoshis: currentRenewed.fundedSatoshis + newerDeposit.satoshis,
        fundingUtxos: [...renewed.fundingUtxos, topUp, newerDeposit],
      });
      await restarted.utxoTracking.syncFundingUtxos(currentRenewed, newerRenewed);
      let conflict: unknown;
      try {
        await restarted.recordFinalizedRollovers({ ...settlement, lockBaselines });
      } catch (error) {
        conflict = error;
      }
      expect(currentRenewed.fundedSatoshis).toBe(newerRenewed.fundedSatoshis);
      expect((await db.bitcoinLocksTable.getByLockId(renewed.lockId))?.fundedSatoshis).toBe(
        newerRenewed.fundedSatoshis,
      );
      expect(conflict).toBeInstanceOf(Error);
      pairRead.mockResolvedValue([
        new BitcoinLock({ ...settledSource, fundedSatoshis: laterDeposit.satoshis, fundingUtxos: [laterDeposit] }),
        newerRenewed,
      ]);
      await restarted.recordFinalizedRollovers({ ...settlement, lockBaselines: await db.bitcoinLocksTable.fetchAll() });
      expect(currentRenewed.fundedSatoshis).toBe(newerRenewed.fundedSatoshis);
    } finally {
      pairRead.mockRestore();
      await db.close();
    }
  });

  it.each(['active', 'spent'] as const)('recovers a missed renewal family atomically: %s', async outcome => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys('//RenewalRecovery', { canSign: false });
    const owner = walletKeys.defaultArgonAddress;
    const source = new BitcoinLock(
      createCurrentLock({
        ownerAccount: owner,
        fissionedSatoshis: 5_200n,
        securitizedSatoshis: 4_800n,
        microgonsAtTargetPerBtc: 100_000_000_000n,
        securitizationCoverageMicrogons: 4_800_000n,
        cosignerGuarantee: {
          basis: { satoshis: 4_800n, microgonsAtTargetPerBtc: 100_000_000_000n, tick: 500 },
          guaranteedMicrogons: 4_800_000n,
          fundHoldExtensions: {},
        },
      }),
    );
    const receive8 = new BitcoinLock(
      createCurrentLock({
        ...source,
        lockId: 8,
        fissionedSatoshis: 5_100n,
        vaultClaimHeight: 900,
        openClaimHeight: 1_000,
        createdAtHeight: 600,
        p2wshScriptHashHex: `0020${'88'.repeat(32)}`,
        fundedSatoshis: 9_900n,
        fundingUtxos: [{ utxoRef: { txid: '8'.repeat(64), vout: 0 }, satoshis: 9_900n }],
        createdAtArgonBlock: 190,
      }),
    );
    const receive9 = new BitcoinLock(
      createCurrentLock({
        ...receive8,
        lockId: 9,
        fissionedSatoshis: 5_000n,
        vaultClaimHeight: 1_100,
        openClaimHeight: 1_200,
        createdAtHeight: 602,
        p2wshScriptHashHex: `0020${'99'.repeat(32)}`,
        fundedSatoshis: 9_800n,
        fundingUtxos: [{ utxoRef: { txid: '9'.repeat(64), vout: 0 }, satoshis: 9_800n }],
        createdAtArgonBlock: 210,
      }),
    );
    const emptyGuarantee = {
      basis: { satoshis: 0n, microgonsAtTargetPerBtc: 0n, tick: 0 },
      guaranteedMicrogons: 0n,
      fundHoldExtensions: {},
    };
    const empty7 = new BitcoinLock(
      createCurrentLock({
        ...source,
        fundedSatoshis: 0n,
        fundingUtxos: [],
        fissionedSatoshis: 0n,
        securitizedSatoshis: 0n,
        securitizationCoverageMicrogons: 0n,
        securityFees: 0n,
        couponFeesPaid: 0n,
        cosignerGuarantee: emptyGuarantee,
      }),
    );
    const empty8 = new BitcoinLock(
      createCurrentLock({
        ...receive8,
        fundedSatoshis: 0n,
        fundingUtxos: [],
        fissionedSatoshis: 0n,
        securitizedSatoshis: 0n,
        securitizationCoverageMicrogons: 0n,
        securityFees: 0n,
        couponFeesPaid: 0n,
        cosignerGuarantee: emptyGuarantee,
      }),
    );
    const laterDeposit = new BitcoinLock(
      createCurrentLock({
        ...empty7,
        fundedSatoshis: 2_000n,
        fundingUtxos: [{ utxoRef: { txid: '2'.repeat(64), vout: 0 }, satoshis: 2_000n }],
      }),
    );
    const fissionRecord = createFissionHistoryRecord(owner, 12, 7, 5_200_000n);
    Object.assign(fissionRecord, { satoshis: 5_200n, microgonsAtTargetPerBtc: 100_000_000_000n });
    Object.assign(fissionRecord.ratchets[0], { microgonsAtTargetPerBtc: fissionRecord.microgonsAtTargetPerBtc });
    let currentLocks = new Map([[7, source]]);
    let currentFission: BitcoinFission | undefined = new BitcoinFission(fissionRecord);
    let remainingAmount = 30n;
    let onMintChanged!: (mint: { remainingAmount: bigint; maxAmountPerFrame: bigint }) => void;
    const api = {
      runtimeVersion: { specVersion: numberCodec(163) },
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinLocks: {
          lockIdsByOwnerAccount: { keys: async () => [...currentLocks.keys()].map(id => ({ args: [owner, id] })) },
          pendingLockRolloverSettlements: async () => ({ satoshis: 9_800n, bitcoinHeight: 602n, wasSpent: true }),
        },
        bitcoinFissions: {
          fissionByOwnerAndId: {
            entries: async () => (currentFission ? [[{ args: [owner, 12] }, currentFission]] : []),
          },
        },
        mint: {
          pendingMintIndicesByLockId: { multi: async (ids: number[]) => ids.map(id => (id === 7 ? [3n] : [])) },
          pendingBitcoinMintsByIndex: Object.assign(
            async (_index: bigint, callback: typeof onMintChanged) => {
              onMintChanged = callback;
              return () => undefined;
            },
            {
              multi: async () => [
                { accountId: owner, lockId: 7, fissionId: 12, remainingAmount, maxAmountPerFrame: 20n },
              ],
            },
          ),
        },
      },
    } as unknown as ArgonCurrentQueryClient;
    const rollover200 = historyEvent(163, 'bitcoinLocks', 'BitcoinLockRolledOver', {
      lockId: 7,
      successorLockId: 8,
      utxoRef: { txid: `0x${'8'.repeat(64)}`, outputIndex: 0 },
      bitcoinHeight: 600n,
    });
    const rollover220 = historyEvent(163, 'bitcoinLocks', 'BitcoinLockRolledOver', {
      lockId: 8,
      successorLockId: 9,
      utxoRef: { txid: `0x${'9'.repeat(64)}`, outputIndex: 0 },
      bitcoinHeight: 602n,
    });
    const eventsByBlock = new Map([
      [
        159,
        [
          historyEvent(163, 'bitcoinFissions', 'FissionCreated', {
            accountId: owner,
            fissionId: 12,
            liquidId: 12,
            lockId: 7,
            satoshis: 5_200n,
            microgonsAtTargetPerBtc: 100_000_000_000n,
            liquidityPromised: 5_200_000n,
          }),
        ],
      ],
      [200, [rollover200]],
      [220, [rollover220]],
    ]);
    eventsByBlock.set(190, [
      historyEvent(163, 'bitcoinFissions', 'FissionRepaid', {
        accountId: owner,
        fissionId: 12,
        satoshis: 100n,
        liquidityRepaid: 100_000n,
        redemptionAmount: 100_000n,
      }),
    ]);
    eventsByBlock.set(210, [
      historyEvent(163, 'bitcoinFissions', 'FissionRepaid', {
        accountId: owner,
        fissionId: 12,
        satoshis: 100n,
        liquidityRepaid: 100_000n,
        redemptionAmount: 100_000n,
      }),
    ]);
    if (outcome === 'spent')
      eventsByBlock.get(220)!.push(
        historyEvent(163, 'bitcoinFissions', 'FissionClosedByLock', { accountId: owner, fissionId: 12, lockId: 9 }),
        historyEvent(163, 'bitcoinLocks', 'BitcoinLockTerminated', {
          lockId: 9,
          vaultId: 1,
          wasUtxoSpent: true,
          burnedArgons: 0n,
        }),
      );
    for (const height of [200, 220]) {
      eventsByBlock.set(
        height,
        eventsByBlock.get(height)!.map(record => ({ ...record, phase: { type: 'Initialization' as const } })),
      );
    }
    let currentBlockNumber = 260;
    const locksBySnapshot = new WeakMap<ArgonCurrentQueryClient, Map<number, BitcoinLock>>();
    const blockWatch = {
      subscriptionClient: api,
      get finalizedBlockHeader() {
        return historyBlock(currentBlockNumber);
      },
      start: async () => undefined,
      withBackgroundArchiveRead: async (read: () => Promise<unknown>) => await read(),
      getFinalizedApi: async () => api,
      getLatestFinalizedSnapshot: async () => {
        const snapshotApi = { ...api };
        locksBySnapshot.set(snapshotApi, new Map(currentLocks));
        return { block: historyBlock(currentBlockNumber), api: snapshotApi };
      },
      getHeader: async (entry: number | IBlockHeaderInfo) =>
        historyBlock(typeof entry === 'number' ? entry : entry.blockNumber),
      getApi: async (block: IBlockHeaderInfo) => ({ ...api, blockNumber: block.blockNumber }),
      getEventsWithSpec: async (block: IBlockHeaderInfo) => ({
        events: eventsByBlock.get(block.blockNumber) ?? [],
        specVersion: 163,
      }),
    } as unknown as BlockWatch;
    vi.mocked(getMainchainClient).mockResolvedValue(api as never);
    getBitcoinLockIdsByOwner.mockImplementation(async () => [...currentLocks.keys()]);
    getBitcoinLock.mockImplementation(async (_client, id) => currentLocks.get(id));
    const pairRead = vi
      .spyOn(BitcoinLock, 'getMany')
      .mockImplementation(async (client, ids) => ids.map(id => (locksBySnapshot.get(client) ?? currentLocks).get(id)));
    const store = createStore({ db, blockWatch, walletKeys });
    const fissions = new BitcoinFissions(Promise.resolve(db), owner, blockWatch);
    store.fissions = fissions;
    try {
      await store.syncCurrentLocks({ requireComplete: true });
      await db.bitcoinFissionsTable.replaceRecord(fissionRecord);
      await fissions.load();
      store.data = reactive(store.data) as BitcoinLocks['data'];
      fissions.data = reactive(fissions.data) as BitcoinFissions['data'];
      store.data.readiness = 'ready';
      const original = store.getLockById(7)!;
      const originalFission = fissions.getAll()[0];
      const observed: bigint[] = [];
      const stop = watch(
        () => store.data.financialRevision,
        () => {
          const locks = store.getAllLocks();
          observed.push(locks.reduce((sum, lock) => sum + lock.fundedSatoshis, 0n));
          for (const fission of fissions.getAll()) {
            expect(locks.find(lock => lock.lockId === fission.lockId)!.fundedSatoshis).toBeGreaterThanOrEqual(
              fission.satoshis,
            );
          }
        },
        { flush: 'sync' },
      );
      currentLocks = new Map([
        [7, laterDeposit],
        [8, empty8],
      ]);
      if (outcome === 'active') currentLocks.set(9, receive9);
      currentFission = undefined;
      if (outcome === 'active')
        currentFission = new BitcoinFission({
          ...fissionRecord,
          lockId: 9,
          satoshis: 5_000n,
          liquidityPromised: 5_000_000n,
          lastUpdatedArgonBlock: 210,
          ratchets: [],
        });
      vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockImplementation(async (client, id) => {
        const height = (client as unknown as { blockNumber: number }).blockNumber;
        let lock: BitcoinLock | undefined;
        if (id === 7) lock = height < 200 ? source : empty7;
        if (id === 7 && height >= 190 && height < 200) lock = new BitcoinLock({ ...source, fissionedSatoshis: 5_100n });
        if (id === 8 && height >= 190) lock = height < 220 ? receive8 : empty8;
        if (id === 8 && height >= 210 && height < 220)
          lock = new BitcoinLock({ ...receive8, fissionedSatoshis: 5_000n });
        if (id === 9 && height >= 210) {
          if (height < 220)
            lock = new BitcoinLock({
              ...receive9,
              fundedSatoshis: 0n,
              fissionedSatoshis: 0n,
              securitizedSatoshis: 0n,
              securitizationCoverageMicrogons: 0n,
              securityFees: 0n,
              couponFeesPaid: 0n,
              cosignerGuarantee: emptyGuarantee,
            });
          else if (outcome === 'active') lock = receive9;
        }
        if (!lock) return;
        return { ...lock, utxoId: id, lockedTargetPrice: lock.microgonsAtTargetPerBtc, liquidityPromised: 0n };
      });
      vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockImplementation(async (client, id) => {
        const height = (client as unknown as { blockNumber: number }).blockNumber;
        if (id === 7) return height < 200 ? source.fundingUtxos : [];
        if (id === 8) return height < 220 ? receive8.fundingUtxos : [];
        return outcome === 'active' && height >= 220 ? receive9.fundingUtxos : [];
      });
      vi.mocked(findAddressActivity).mockResolvedValue({
        asOfBlock: 260,
        definitionVersion: ACCOUNT_ACTIVITY_DEFINITION_VERSION,
        coverage: { fromBlock: 0, toBlock: 260, gaps: [] },
        blocks: [...eventsByBlock.keys()].map(blockNumber => ({
          blockNumber,
          blockHash: historyBlock(blockNumber).blockHash,
          specVersion: 163,
          activityMask: AccountActivityKind.BitcoinLock | AccountActivityKind.BitcoinMint,
        })),
      });
      const input = {
        blocks: [200, 220].map(blockNumber => ({
          block: historyBlock(blockNumber),
          events: eventsByBlock.get(blockNumber)!,
        })),
        snapshot: { block: historyBlock(260), api },
        currentLocks: [...currentLocks.values()],
      };
      await db.execute(`CREATE TRIGGER reject_renewed_lock BEFORE UPDATE OF lockId ON BitcoinLocks
        WHEN NEW.lockId = 9 BEGIN SELECT RAISE(ABORT, 'related renewal write failed'); END`);
      await expect(
        store.recordFinalizedRollovers({ ...input, lockBaselines: await db.bitcoinLocksTable.fetchAll() }),
      ).rejects.toThrow('related renewal write failed');
      expect(original.fundedSatoshis).toBe(10_000n);
      expect(originalFission.lockId).toBe(7);
      expect(await db.bitcoinLocksTable.getByLockId(9)).toBeUndefined();
      expect(observed).toEqual([]);
      await store['checkForMissingBitcoinLockState'](original);
      expect(original.fundedSatoshis).toBe(10_000n);

      await db.execute('DROP TRIGGER reject_renewed_lock');
      let observedNewMint = false;
      const observedMints: bigint[] = [];
      const stopMint = watch(
        () => fissions.data.financialRevision,
        () => {
          if (observedNewMint) observedMints.push(originalFission.pendingMints[0].remainingAmount);
        },
        { flush: 'sync' },
      );
      const select = db.sql.select.bind(db.sql);
      const selectSpy = vi.spyOn(db.sql, 'select').mockImplementation(async (query, values) => {
        if (outcome === 'active' && !observedNewMint && query.includes('lockId = COALESCE(lockId, ?)')) {
          observedNewMint = true;
          remainingAmount = 20n;
          onMintChanged({ remainingAmount, maxAmountPerFrame: 20n });
          await vi.waitFor(() => expect(originalFission.pendingMints[0].remainingAmount).toBe(20n));
        }
        return await select(query, values);
      });
      await store.recordFinalizedRollovers({ ...input, lockBaselines: await db.bitcoinLocksTable.fetchAll() });
      selectSpy.mockRestore();
      stopMint();
      if (outcome === 'active') expect(observedMints.every(amount => amount === 20n)).toBe(true);
      expect(store.getLockById(7)).toBe(original);
      expect(original.fundedSatoshis).toBe(2_000n);
      expect(store.getLockById(9)?.fundedSatoshis).toBe(9_800n);
      expect(fissions.getRecords()[0]).toBe(originalFission);
      expect(originalFission).toMatchObject({ lockId: 9, satoshis: 5_000n, liquidityPromised: 5_000_000n });
      expect(originalFission.repayments).toMatchObject([{ satoshis: 100n }, { satoshis: 100n }]);
      if (outcome === 'spent') {
        expect(originalFission.closedAtArgonBlock).toBe(220);
        expect(store.getLockById(9)?.removalReason).toBe('spent');
        expect((await db.bitcoinUtxosTable.fetchByLockId(9))[0].spendStatus).toBe(BitcoinUtxoSpendStatus.Spent);
      }
      expect(originalFission.pendingMints).toMatchObject([{ lockId: 7, remainingAmount }]);
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every(amount => amount === 11_800n)).toBe(true);
      expect((await db.bitcoinFissionsTable.getByFissionId(owner, 12))?.lockId).toBe(9);
      const priceIndex = new PriceIndex();
      priceIndex.btcUsdPrice = new BigNumber(100_000);
      priceIndex.argonUsdPrice = new BigNumber(1);
      priceIndex.argonUsdTargetPrice = new BigNumber(1);
      expect(
        (
          await new BitcoinFinancials(store, fissions, Promise.resolve(db)).loadSnapshot({
            clientAt: api as unknown as ArgonApi,
            hasCurrentPrice: true,
            priceIndex,
          })
        ).currentBitcoinDebt,
      ).toBe(outcome === 'active' ? 5_000_000n : 0n);

      if (outcome === 'active') {
        const topUp = { utxoRef: { txid: 'a'.repeat(64), vout: 0 }, satoshis: 2_000n };
        const newerLock = new BitcoinLock({
          ...receive9,
          fundedSatoshis: receive9.fundedSatoshis + topUp.satoshis,
          fundingUtxos: [...receive9.fundingUtxos, topUp],
        });
        const prepare = fissions.prepareRecoveredHistory.bind(fissions);
        const concurrentFunding = vi
          .spyOn(fissions, 'prepareRecoveredHistory')
          .mockImplementationOnce(async (...args) => {
            const prepared = await prepare(...args);
            currentLocks.set(9, newerLock);
            currentBlockNumber = 261;
            await store.utxoTracking.syncFundingUtxos(store.getLockById(9)!, newerLock);
            store.publishFinancialRevision();
            vi.mocked(findAddressActivity).mockResolvedValue({
              asOfBlock: 261,
              definitionVersion: ACCOUNT_ACTIVITY_DEFINITION_VERSION,
              coverage: { fromBlock: 0, toBlock: 261, gaps: [] },
              blocks: [...eventsByBlock.keys()].map(blockNumber => ({
                blockNumber,
                blockHash: historyBlock(blockNumber).blockHash,
                specVersion: 163,
                activityMask: AccountActivityKind.BitcoinLock | AccountActivityKind.BitcoinMint,
              })),
            });
            return prepared;
          });
        const replay: Parameters<typeof restoreFinancialHistory>[0] = {
          db,
          blockWatch,
          accountId: owner,
          bitcoinLocks: store,
          bitcoinFissions: fissions,
          enabledDomains: ['bitcoin'],
          recoverMissingCheckpointsFor: ['bitcoin'],
          force: true,
        };
        let conflict: unknown;
        try {
          await restoreFinancialHistory(replay);
        } catch (error) {
          conflict = error;
        }
        concurrentFunding.mockRestore();
        expect(store.getLockById(9)?.fundedSatoshis).toBe(newerLock.fundedSatoshis);
        expect((await db.bitcoinLocksTable.getByLockId(9))?.fundedSatoshis).toBe(newerLock.fundedSatoshis);
        expect((await db.bitcoinUtxosTable.getByLockOutpoint(9, topUp.utxoRef.txid, 0))?.spendStatus).toBe(
          BitcoinUtxoSpendStatus.Unspent,
        );
        expect(conflict).toBeInstanceOf(Error);
        expect(store.recovery.hasPendingHistoryRecovery).toBe(false);
        expect(
          (
            await new BitcoinFinancials(store, fissions, Promise.resolve(db)).loadSnapshot({
              clientAt: api as unknown as ArgonApi,
              hasCurrentPrice: true,
              priceIndex,
            })
          ).currentBitcoinDebt,
        ).toBe(5_000_000n);
        await restoreFinancialHistory(replay);
        expect(store.getLockById(9)?.fundedSatoshis).toBe(newerLock.fundedSatoshis);
        expect(store.recovery.hasPendingHistoryRecovery).toBe(false);
      }
      stop();
    } finally {
      pairRead.mockRestore();
      await fissions.shutdown();
      await store.shutdown();
      await db.close();
    }
  });

  it('can retry a failed current-state load without replacing the state owner', async () => {
    const db = await createTestDb();
    const transientError = new Error('archive unavailable');
    const start = vi.fn().mockRejectedValueOnce(transientError).mockResolvedValue(undefined);
    const blockWatch = {
      start,
      events: { on: () => () => undefined },
      finalizedBlockHeader: { blockNumber: 0, blockHash: '0x0' },
      bestBlockHeader: { blockNumber: 0, blockHash: '0x0' },
    } as unknown as BlockWatch;
    const archiveClient = {
      consts: { bitcoinLocks: { argonTicksPerDay: 1_440 } },
    };
    vi.mocked(getMainchainClient).mockResolvedValue(archiveClient as never);
    const configSpy = vi.spyOn(BitcoinLock, 'getConfig').mockResolvedValue(createBitcoinLockConfig());
    const store = createStore({ blockWatch, db });
    vi.spyOn(store.utxoTracking, 'load').mockResolvedValue(undefined);
    vi.spyOn(store.utxoTracking, 'syncArgonOrphans').mockResolvedValue([]);
    vi.spyOn(store, 'syncCurrentLocks').mockResolvedValue([]);

    store.data = reactive(store.data) as BitcoinLocks['data'];
    const observedReadiness: string[] = [];
    const stopWatching = watchEffect(() => {
      observedReadiness.push(store.data.readiness);
    });

    const firstAttempt = store.load();
    await expect(firstAttempt).rejects.toBe(transientError);
    await expect(store.currentLoadPromise).rejects.toBe(transientError);
    expect(store.data.readiness).toBe('error');
    expect(store.data.loadError).toBe(transientError);

    const retry = store.load();
    const concurrentRetry = store.load();
    expect(store.data.readiness).toBe('loading');
    await expect(Promise.all([retry, concurrentRetry])).resolves.toEqual([undefined, undefined]);
    await expect(store.currentLoadPromise).resolves.toBeUndefined();
    expect(store.data.readiness).toBe('ready');
    expect(store.data.loadError).toBeUndefined();
    expect(start).toHaveBeenCalledTimes(2);
    await nextTick();
    expect(observedReadiness).toEqual(['idle', 'loading', 'error', 'loading', 'ready']);
    stopWatching();

    configSpy.mockRestore();
  });

  it('assigns every copied Bitcoin lock event an explicit replay policy', () => {
    const historicalMethods = new Set(
      historicalEventChanges.filter(change => change.section === 'bitcoinLocks').map(change => change.method),
    );

    expect(Object.keys(bitcoinRecoveryEventPolicies).sort()).toEqual([...historicalMethods].sort());
  });

  it('recognizes and clears recovery flags restored from the database', async () => {
    const db = await createTestDb();
    const store = createStore({ db });
    store.data = reactive(store.data) as BitcoinLocks['data'];
    const lock = createLock({
      uuid: 'loaded-lock',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    const pendingLock = createLock({
      uuid: 'loaded-pending-lock',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      createdAt: '2026-01-02T00:00:00Z',
    });
    lock.isHistoryRecoveryPending = true;
    pendingLock.isHistoryRecoveryPending = true;
    store.data.locksByLockId[7] = lock;
    store.data.pendingLocks.push(pendingLock);
    const setHistoryRecoveryPending = vi.fn();
    vi.spyOn(store, 'getTable').mockResolvedValue({ setHistoryRecoveryPending } as never);
    const observedPendingFlags: boolean[] = [];
    const stopWatching = watchEffect(() => {
      observedPendingFlags.push(Boolean(store.data.locksByLockId[7]?.isHistoryRecoveryPending));
    });

    expect(store.recovery.hasPendingHistoryRecovery).toBe(true);

    await store.recovery.beginHistoryReplay();
    await publishRecoveredHistory(store);

    expect(setHistoryRecoveryPending).toHaveBeenCalledWith(lock.uuid, false);
    expect(setHistoryRecoveryPending).toHaveBeenCalledWith(pendingLock.uuid, false);
    expect(lock.isHistoryRecoveryPending).toBeUndefined();
    expect(pendingLock.isHistoryRecoveryPending).toBeUndefined();
    expect(store.recovery.hasPendingHistoryRecovery).toBe(false);
    await nextTick();
    expect(observedPendingFlags.at(-1)).toBe(false);
    stopWatching();
  });

  it('releases held lock work when replay ends incomplete', async () => {
    const store = createStore();
    const record = createLock({
      uuid: 'replay-queue-gate',
      utxoId: 7,
      status: BitcoinLockStatus.LockPendingFunding,
      createdAt: '2026-01-01T00:00:00Z',
    });
    store.data.locksByLockId[7] = record;

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    let didRun = false;
    const queuedWork = store.runInQueueForLock(
      record,
      async () => {
        didRun = true;
      },
      { waitForHistoryRecovery: true },
    );
    await nextTick();

    expect(didRun).toBe(false);
    expect(record.isHistoryRecoveryPending).toBeUndefined();

    await store.recovery.cancelHistoryReplay();
    await queuedWork;

    expect(didRun).toBe(true);
  });

  it('gates later work when replay starts inside the lock queue', async () => {
    const db = await createTestDb();
    const store = createStore({ db });
    const record = createLock({
      uuid: 'replay-queue-owner',
      utxoId: 7,
      status: BitcoinLockStatus.LockPendingFunding,
      createdAt: '2026-01-01T00:00:00Z',
    });
    store.data.locksByLockId[7] = record;
    vi.spyOn(store, 'getTable').mockResolvedValue({
      getByLockId: vi.fn(async () => record),
    } as never);

    await store.recovery.beginHistoryReplay();
    await store.runInQueueForLock(record, async () => {
      await store.recovery.recoverLock({
        lock: createHistoricalLock({
          accountId: record.ownerAccount!,
          lockedTargetPrice: record.microgonsAtTargetPerBtc,
          liquidityPromised: 0n,
        }),
        createdAtArgonBlockHeight: 1,
        finalFee: 0n,
        lockQueueOwnerUuid: record.uuid,
      });
    });

    let didRun = false;
    const queuedWork = store.runInQueueForLock(
      record,
      async () => {
        didRun = true;
      },
      { waitForHistoryRecovery: true },
    );
    await nextTick();

    expect(didRun).toBe(false);

    await store.recovery.cancelHistoryReplay();
    await queuedWork;

    expect(didRun).toBe(true);
  });

  it('continues queued UTXO work after an earlier task rejects', async () => {
    const store = createStore();
    const record = createLock({
      uuid: 'failed-queue-task',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });

    const failed = store.runInQueueForLock(record, async () => {
      throw new Error('Unable to update the UTXO');
    });
    let didRunNextTask = false;
    const next = store.runInQueueForLock(record, async () => {
      didRunNextTask = true;
    });

    await expect(failed).rejects.toThrow('Unable to update the UTXO');
    await expect(next).resolves.toBeUndefined();
    expect(didRunNextTask).toBe(true);
  });

  it('replays each orphan UTXO through request and vault cosign history', async () => {
    const db = await createTestDb();
    const lock = createLock({
      uuid: 'orphan-history',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    const utxoRef = { txid: `0x${'44'.repeat(32)}`, outputIndex: 2 };
    const observedUtxo = await db.bitcoinUtxosTable.insert({
      lockId: lock.lockId!,
      txid: utxoRef.txid,
      vout: utxoRef.outputIndex,
      satoshis: 12_000n,
      network: lock.network,
      status: BitcoinUtxoStatus.SeenOnMempool,
      spendStatus: BitcoinUtxoSpendStatus.Unspent,
      firstSeenAt: new Date('2026-01-01T00:01:00Z'),
      firstSeenBitcoinHeight: 200,
    });
    const api = {
      query: {
        ticks: { currentTick: vi.fn(async () => 700) },
        bitcoinLocks: {
          orphanedUtxosByAccount: vi.fn(async () => ({
            utxoId: 7,
            satoshis: 12_000n,
            cosignRequest: {
              toScriptPubkey: new Uint8Array([0, 20, 1, 2, 3]),
              bitcoinNetworkFee: 120n,
            },
          })),
        },
      },
    };
    const store = createStore({
      blockWatch: { getApi: vi.fn(async () => api) } as unknown as BlockWatch,
      db,
    });
    store.data.locksByLockId[7] = lock;
    store.utxoTracking.load([observedUtxo]);

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(historyBlock(201), [
      historyEvent(147, 'bitcoinLocks', 'OrphanedUtxoReceived', {
        utxoId: 7,
        utxoRef,
        vaultId: 1,
        satoshis: 12_000n,
      }),
    ]);
    await store.recovery.recoverBlock(historyBlock(202), [
      historyEvent(147, 'bitcoinLocks', 'OrphanedUtxoReleaseRequested', {
        utxoId: 7,
        utxoRef,
        vaultId: 1,
        accountId: lock.ownerAccount,
      }),
    ]);
    await store.recovery.recoverBlock(historyBlock(203), [
      historyEvent(145, 'bitcoinLocks', 'OrphanedUtxoCosigned', {
        utxoId: 7,
        utxoRef,
        vaultId: 1,
        signature: '0x010203',
      }),
    ]);

    expect(await db.bitcoinUtxosTable.fetchAll()).toEqual([
      expect.objectContaining({
        id: observedUtxo.id,
        status: BitcoinUtxoStatus.SeenOnMempool,
        activeReleaseId: undefined,
      }),
    ]);
    expect(store.utxoTracking.getUtxosForLock(lock.lockId!)).toEqual([
      expect.objectContaining({ status: BitcoinUtxoStatus.SeenOnMempool, activeReleaseId: undefined }),
    ]);

    await publishRecoveredHistory(store);

    const [recoveredUtxo] = store.utxoTracking.getUtxosForLock(lock.lockId!);
    expect(recoveredUtxo).toEqual(
      expect.objectContaining({
        id: observedUtxo.id,
        txid: utxoRef.txid,
        status: BitcoinUtxoStatus.SeenOnMempool,
        activeReleaseId: undefined,
      }),
    );
    expect(await db.bitcoinUtxosTable.fetchAll()).toEqual([
      expect.objectContaining({
        txid: utxoRef.txid,
        vout: utxoRef.outputIndex,
        satoshis: 12_000n,
        status: BitcoinUtxoStatus.SeenOnMempool,
        activeReleaseId: undefined,
      }),
    ]);
    expect(await db.bitcoinReleasesTable.fetchAll()).toEqual([
      expect.objectContaining({
        kind: BitcoinReleaseKind.Orphan,
        status: BitcoinReleaseStatus.ReadyForBitcoinBroadcast,
        toScriptPubkey: '0x0014010203',
        bitcoinNetworkFee: 120n,
        vaultSignatures: [hexToU8a('0x010203')],
        cosignBlockNumber: 203,
      }),
    ]);
    expect(store.releases.getActiveForUtxo(recoveredUtxo)).toBeUndefined();
  });

  it('persists a rediscovered orphan without replacing current wallet state', async () => {
    const db = await createTestDb();
    const lock = createLock({
      uuid: 'late-orphan',
      utxoId: 7,
      status: BitcoinLockStatus.Released,
      createdAt: '2026-01-01T00:00:00Z',
    });
    lock.removalReason = 'released';
    const utxoRef = { txid: `0x${'55'.repeat(32)}`, outputIndex: 1 };
    const currentApi = {
      query: {
        bitcoinLocks: {
          orphanedUtxosByAccount: {
            entries: async () => [[{ args: [lock.ownerAccount, utxoRef] }, { lockId: 7, satoshis: 12_000n }]],
          },
        },
      },
    };
    const store = createStore({
      blockWatch: {
        getApi: vi.fn(async () => ({})),
        getFinalizedApi: vi.fn(async () => currentApi),
      } as unknown as BlockWatch,
      db,
    });
    store.data.locksByLockId[7] = lock;
    const reconcileDepositReleases = vi.spyOn(store.releases, 'reconcileDepositReleases').mockResolvedValue();
    vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockResolvedValueOnce([]);

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(historyBlock(201), [
      historyEvent(164, 'bitcoinLocks', 'OrphanedUtxoReceived', {
        lockId: 7,
        utxoRef,
        vaultId: 1,
        satoshis: 12_000n,
      }),
      historyEvent(164, 'bitcoinUtxos', 'UtxoDetected', {
        lockId: 7,
        utxoRef,
        satoshisReceived: 12_000n,
        bitcoinHeight: 300n,
      }),
    ]);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockReset();
    expect(store.recovery.hasPendingHistoryRecovery).toBe(true);

    await publishRecoveredHistory(store);

    expect(store.data.isReconciliationPending).toBe(false);
    expect(store.utxoTracking.getUnresolvedOrphanRecords([lock])).toEqual([
      expect.objectContaining({ txid: utxoRef.txid, status: BitcoinUtxoStatus.Orphaned, isOnArgonChain: true }),
    ]);
    expect(reconcileDepositReleases).not.toHaveBeenCalled();
    expect(store.getLockById(7)).toBe(lock);
    expect(store.utxoTracking.getAllOrphanLifecycleUtxos()).toEqual([
      expect.objectContaining({ txid: utxoRef.txid, status: BitcoinUtxoStatus.Orphaned }),
    ]);
    expect(await db.bitcoinUtxosTable.fetchAll()).toEqual([
      expect.objectContaining({
        txid: utxoRef.txid,
        vout: utxoRef.outputIndex,
        satoshis: 12_000n,
        status: BitcoinUtxoStatus.Orphaned,
        isOnArgonChain: true,
        firstSeenOnArgonAt: new Date(historyBlock(201).blockTime),
      }),
    ]);
    expect(lock.fundingUtxoIds).toEqual([]);
    expect(lock.status).toBe(BitcoinLockStatus.Released);
  });

  it('quarantines recovering locks from actions while keeping their current values visible', async () => {
    const store = createStore();
    const record = createLock({
      uuid: 'interim-release',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    record.isHistoryRecoveryPending = true;
    store.data.locksByLockId[7] = record;
    const wallet = new WalletForBitcoin(
      () => store,
      () => record.ownerAccount!,
      {} as never,
    );
    store.utxoTracking.load([
      {
        id: 1,
        lockId: 7,
        txid: `0x${'c'.repeat(64)}`,
        vout: 0,
        satoshis: 100_000n,
        network: 'regtest',
        status: BitcoinUtxoStatus.Orphaned,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        firstSeenAt: record.createdAt,
        firstSeenBitcoinHeight: 100,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
    ]);
    expect(wallet.getUnattachedDeposits()).toEqual([]);
    expect(store.utxoTracking.getAllOrphanLifecycleUtxos()).toHaveLength(1);
    expect(getBitcoinAlertNotices(store)).toEqual([]);

    const regularRecord = createLock({
      uuid: 'regular-lock',
      utxoId: 8,
      status: BitcoinLockStatus.LockPendingFunding,
      createdAt: '2026-02-01T00:00:00Z',
    });
    store.data.locksByLockId[8] = regularRecord;
    vi.spyOn(store, 'config', 'get').mockReturnValue(createBitcoinLockConfig());
    vi.spyOn(store, 'unlockDeadlineTime').mockReturnValue(Number.MAX_SAFE_INTEGER);
    vi.spyOn(store, 'getSecuritizationHoldExpirationTime').mockReturnValue(Number.MAX_SAFE_INTEGER);
    expect(getBitcoinAlertNotices(store)).toEqual([]);

    vi.spyOn(store, 'getTable').mockResolvedValue({ setStatus: vi.fn() } as never);

    expect(store.getActiveLocks()).toEqual([regularRecord]);
    expect(store.getAllLocks()).toEqual([regularRecord]);
    expect(store.getAllLocks({ includeHistoryRecoveryPending: true })).toEqual([regularRecord, record]);
    expect(store.getLockById(7)).toBeUndefined();
    expect(store.getLockById(8)).toBe(regularRecord);
    await expect(store.acknowledgeFailed(record)).rejects.toThrow('Bitcoin history recovery is still in progress');

    vi.spyOn(store, 'load').mockResolvedValue();
    const recoverySummary = {
      ...store.createLockSummary(record),
      valueOfBtc: 100n,
      startingCapital: 80n,
      endingCapital: 88n,
      pendingLiquidity: 10n,
      receivedLiquidity: 70n,
      totalFees: 2n,
      unlockAmount: 60n,
    };
    const regularSummary = {
      ...store.createLockSummary(regularRecord),
      valueOfBtc: 0n,
      startingCapital: 0n,
      endingCapital: 0n,
      pendingLiquidity: 0n,
      receivedLiquidity: 0n,
      totalFees: 0n,
      unlockAmount: 0n,
    };
    const createLockSummary = vi
      .spyOn(store, 'createLockSummary')
      .mockImplementation(lock => (lock === record ? recoverySummary : regularSummary));
    const fissions = {
      ownerAccount: record.ownerAccount,
      data: { collections: [] },
      getAll: () => [],
      getRecords: () => [],
    };
    const dbPromise = Promise.resolve({
      bitcoinFissionsTable: { fetchAll: async () => [] },
      bitcoinSecuritizationHistoryTable: { getPublishedSnapshot: async () => undefined },
    }) as never;
    const financials = await new BitcoinFinancials(store, fissions as never, dbPromise).loadSnapshot({
      clientAt: { query: { ticks: { currentTick: async () => 100 } } } as never,
      hasCurrentPrice: true,
    });

    expect(createLockSummary).toHaveBeenCalledTimes(2);
    expect(financials.summaries).toEqual([regularSummary, recoverySummary]);

    delete record.isHistoryRecoveryPending;
    expect(store.getAllLocks()).toEqual([regularRecord, record]);
    expect(wallet.getUnattachedDeposits()).toEqual(store.utxoTracking.getAllOrphanLifecycleUtxos());
  });

  it('resumes an in-flight release that has already left the active chain index', async () => {
    const store = createStore({
      blockWatch: { finalizedBlockHeader: historyBlock(0), getFinalizedApi: vi.fn(async () => ({})) } as never,
    });
    const releasingLock = createLock({
      uuid: 'releasing-lock',
      utxoId: 7,
      status: BitcoinLockStatus.Releasing,
      createdAt: '2026-01-01T00:00:00Z',
    });
    releasingLock.activeReleaseId = 'release-7';
    releasingLock.fundingUtxoIds = [1];
    const releaseCreatedAt = new Date('2026-01-01T00:00:00Z');
    store.utxoTracking.load([
      {
        id: 1,
        lockId: 7,
        txid: '11'.repeat(32),
        vout: 0,
        satoshis: 10_000n,
        network: 'testnet',
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        activeReleaseId: 'release-7',
        firstSeenAt: releaseCreatedAt,
        firstSeenBitcoinHeight: 100,
        createdAt: releaseCreatedAt,
        updatedAt: releaseCreatedAt,
      },
    ]);
    store.releases.data.releasesById['release-7'] = {
      id: 'release-7',
      sendId: 'release-7',
      kind: BitcoinReleaseKind.Lock,
      lockId: 7,
      releaseNumber: 1,
      status: BitcoinReleaseStatus.WaitingForVaultCosign,
      inputUtxoIds: [1],
      toScriptPubkey: '0x0014',
      bitcoinNetworkFee: 10n,
      destinationSatoshis: 9_990n,
      changeSatoshis: 0n,
      vaultSignatures: [],
      createdAt: releaseCreatedAt,
      updatedAt: releaseCreatedAt,
    };
    const activeLock = createLock({
      uuid: 'active-lock',
      utxoId: 8,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-02-01T00:00:00Z',
    });
    store.data.locksByLockId[7] = releasingLock;
    store.data.locksByLockId[8] = activeLock;

    const saveRecoveredHistory = vi.fn(async () => undefined);
    const getByLockId = vi.fn(async utxoId => store.data.locksByLockId[utxoId]);
    vi.spyOn(store, 'getTable').mockResolvedValue({
      getByLockId,
      saveRecoveredHistory,
    } as never);
    vi.spyOn(store as any, 'reconcilePendingCurrentState').mockResolvedValue(undefined);
    getBitcoinLockIdsByOwner.mockResolvedValue([8]);
    vi.spyOn(store.utxoTracking, 'syncFundingUtxos').mockResolvedValue([]);
    getBitcoinLock.mockResolvedValue(new BitcoinLock(createCurrentLock({ lockId: 8, createdAtArgonBlock: 10 })));
    vi.spyOn(store, 'unlockDeadlineTime').mockReturnValue(Date.now() + 60_000);

    await store.syncCurrentLocks();
    expect(releasingLock.status).toBe(BitcoinLockStatus.Releasing);
    expect(releasingLock.isHistoryRecoveryPending).toBeUndefined();

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    expect(releasingLock.isHistoryRecoveryPending).toBeUndefined();
    getByLockId.mockResolvedValue({
      ...releasingLock,
      status: BitcoinLockStatus.LockFunded,
    });
    await store.recovery.recoverLock({
      lock: createHistoricalLock({
        accountId: releasingLock.ownerAccount!,
        lockedTargetPrice: releasingLock.microgonsAtTargetPerBtc,
        liquidityPromised: 0n,
      }),
      createdAtArgonBlockHeight: 1,
      finalFee: 0n,
    });
    await store.recovery.cancelHistoryReplay();

    expect(activeLock.isHistoryRecoveryPending).toBeUndefined();
    expect(releasingLock.isHistoryRecoveryPending).toBeUndefined();
    expect(releasingLock.status).toBe(BitcoinLockStatus.Releasing);
    expect(store.getActiveLocks()).toEqual([activeLock, releasingLock]);
  });

  it('leaves an unresolved release unchanged when active recovery cannot advance it', async () => {
    const store = createStore({
      blockWatch: { finalizedBlockHeader: historyBlock(0), getFinalizedApi: vi.fn(async () => ({})) } as never,
    });
    const unresolvedRelease = createLock({
      uuid: 'unresolved-release',
      utxoId: 7,
      status: BitcoinLockStatus.Releasing,
      createdAt: '2026-01-01T00:00:00Z',
    });
    store.data.locksByLockId[7] = unresolvedRelease;

    vi.spyOn(store, 'getTable').mockResolvedValue({
      getByLockId: vi.fn(async () => undefined),
    } as never);
    getBitcoinLockIdsByOwner.mockResolvedValue([]);

    await store.syncCurrentLocks();

    expect(unresolvedRelease.status).toBe(BitcoinLockStatus.Releasing);
    expect(unresolvedRelease.isHistoryRecoveryPending).toBeUndefined();
    expect(store.getActiveLocks()).toEqual([unresolvedRelease]);
    expect(store.recovery.hasPendingHistoryRecovery).toBe(false);
  });

  it('repairs pending locks without replaying healthy locks', async () => {
    const db = await createTestDb();
    const blockWatch = Object.assign(Object.create(null), {
      getApi: async () => ({}),
    }) as BlockWatch;
    const store = createStore({ blockWatch, db });
    const pendingRecord = createLock({
      uuid: 'pending-recovery',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    pendingRecord.isHistoryRecoveryPending = true;
    const healthyRecord = createLock({
      uuid: 'healthy-lock',
      utxoId: 8,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-02T00:00:00Z',
    });
    store.data.locksByLockId[7] = pendingRecord;
    store.data.locksByLockId[8] = healthyRecord;
    await store.recovery.beginHistoryReplay({ lockScope: 'pending' });
    await store.recovery.recoverBlock(historyBlock(200), [
      historyEvent(151, 'bitcoinLocks', 'BitcoinSpentAfterRelease', { utxoId: 7, vaultId: 1 }),
      historyEvent(151, 'bitcoinLocks', 'BitcoinSpentAfterRelease', { utxoId: 8, vaultId: 1 }),
    ]);
    await publishRecoveredHistory(store);

    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({ status: BitcoinLockStatus.LockFunded });
    expect((await db.bitcoinLocksTable.getByLockId(7))?.removalReason).toBeUndefined();
    expect(pendingRecord.removalReason).toBeUndefined();
    expect(healthyRecord.removalReason).toBeUndefined();
    expect(healthyRecord.isHistoryRecoveryPending).toBeUndefined();
  });

  it('shares concurrent active-lock recovery so one UTXO is queried once', async () => {
    const store = createStore({
      blockWatch: {
        finalizedBlockHeader: historyBlock(0),
        getFinalizedApi: vi.fn(async () => ({})),
      } as never,
    });
    const chainLock = new BitcoinLock(createCurrentLock({ lockId: 7, createdAtArgonBlock: 10 }));
    store.data.locksByLockId[7] = createLock({
      uuid: 'concurrent-active-lock',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    let finishRecovery!: () => void;
    const recoveryGate = new Promise<void>(resolve => {
      finishRecovery = resolve;
    });
    getBitcoinLockIdsByOwner.mockResolvedValue([7]);
    vi.spyOn(store.utxoTracking, 'syncFundingUtxos').mockResolvedValue([]);
    getBitcoinLock.mockReset();
    getBitcoinLock.mockImplementation(async () => {
      await recoveryGate;
      return chainLock;
    });

    const firstRecovery = store.syncCurrentLocks();
    const concurrentRecovery = store.syncCurrentLocks();

    expect(concurrentRecovery).toBe(firstRecovery);
    await vi.waitFor(() => expect(getBitcoinLock).toHaveBeenCalledOnce());
    finishRecovery();
    await expect(firstRecovery).resolves.toEqual([chainLock]);
    await expect(concurrentRecovery).resolves.toEqual([chainLock]);
    expect(getBitcoinLock).toHaveBeenCalledOnce();
  });

  it('keeps successful active locks usable while retrying a transient per-lock failure', async () => {
    const store = createStore({
      blockWatch: {
        finalizedBlockHeader: historyBlock(0),
        getFinalizedApi: vi.fn(async () => ({})),
      } as never,
    });
    const retriedChainLock = new BitcoinLock(createCurrentLock({ lockId: 7, createdAtArgonBlock: 10 }));
    const recoveredChainLock = new BitcoinLock(createCurrentLock({ lockId: 8, createdAtArgonBlock: 20 }));
    vi.spyOn(store, 'config', 'get').mockReturnValue(createBitcoinLockConfig());
    vi.spyOn(store, 'unlockDeadlineTime').mockReturnValue(Date.UTC(2026, 0, 20));
    store.data.financialRevision = 1;
    store.data.locksByLockId[7] = createLock({
      uuid: 'retried-active-lock',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    store.data.locksByLockId[8] = createLock({
      uuid: 'recovered-active-lock',
      utxoId: 8,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-02T00:00:00Z',
    });
    getBitcoinLockIdsByOwner.mockResolvedValue([7, 8]);
    vi.spyOn(store.utxoTracking, 'syncFundingUtxos').mockResolvedValue([]);
    getBitcoinLock
      .mockReset()
      .mockRejectedValueOnce(new Error('lock 7 unavailable'))
      .mockResolvedValueOnce(recoveredChainLock)
      .mockResolvedValueOnce(retriedChainLock)
      .mockResolvedValueOnce(recoveredChainLock);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(store.syncCurrentLocks({ requireComplete: true })).rejects.toThrow(
      'Current Bitcoin lock loading is incomplete.',
    );
    expect(store.recovery.hasPendingHistoryRecovery).toBe(false);
    expect(store.data.pendingRollovers).toEqual([]);
    expect(getBitcoinLockExpiryNotices(store).map(notice => notice.lock.lockId)).toEqual([8]);

    const pending: IBitcoinLockRollover = {
      lock: retriedChainLock,
      successor: new BitcoinLock({ ...retriedChainLock, lockId: 9, fundedSatoshis: 0n, fundingUtxos: [] }),
      request: {
        successorLockId: 9,
        bitcoinNetworkFee: 100n,
        redemptionAmount: 0n,
        expectedTransactionId: `0x${'77'.repeat(32)}`,
        ownerSignatures: [],
        expiresAtBitcoinHeight: 600,
      },
      acceptance: null,
      settlement: null,
    };
    store.data.pendingRollovers = [pending];
    await store['refreshPendingRollovers']({} as ArgonCurrentQueryClient, 0);
    expect(store.data.pendingRollovers).toEqual([pending]);

    await expect(store.syncCurrentLocks()).resolves.toEqual([recoveredChainLock, retriedChainLock]);
    expect(store.recovery.hasPendingHistoryRecovery).toBe(false);
    expect(store.data.pendingRollovers).toEqual([]);
    expect(getBitcoinLockExpiryNotices(store).map(notice => notice.lock.lockId)).toEqual([8, 7]);
  });

  it('keeps historical recovery pending when a current Lock snapshot is available', async () => {
    const store = createStore({
      blockWatch: {
        finalizedBlockHeader: historyBlock(0),
        getFinalizedApi: vi.fn(async () => ({})),
      } as never,
    });
    const record = createLock({
      uuid: 'complete-active-lock',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    record.isHistoryRecoveryPending = true;
    store.data.locksByLockId[7] = record;
    const chainLock = createCurrentLock({ lockId: 7, createdAtArgonBlock: 10 });
    const setHistoryRecoveryPending = vi.fn(async () => undefined);
    const saveRecoveredHistory = vi.fn(async () => undefined);
    vi.spyOn(store, 'getTable').mockResolvedValue({
      getByLockId: vi.fn(async () => record),
      saveRecoveredHistory,
      setHistoryRecoveryPending,
    } as never);
    getBitcoinLockIdsByOwner.mockResolvedValue([7]);
    vi.spyOn(store.utxoTracking, 'syncFundingUtxos').mockResolvedValue([]);
    getBitcoinLock.mockReset().mockResolvedValue(new BitcoinLock(chainLock));

    expect(store.getLockById(7)).toBeUndefined();

    await expect(store.syncCurrentLocks()).resolves.toEqual([chainLock]);

    expect(saveRecoveredHistory).not.toHaveBeenCalled();
    expect(setHistoryRecoveryPending).not.toHaveBeenCalled();
    expect(record.isHistoryRecoveryPending).toBe(true);
    expect(store.getLockById(7)).toBeUndefined();
    expect(record).not.toHaveProperty('ratchets');
  });

  it.each([
    { kind: 'penalty', retained: false },
    { kind: 'penalty', retained: true },
    { kind: 'unfunded expiry', retained: false },
    { kind: 'unfunded expiry', retained: true },
  ])('backfills removal evidence only for a removed lock ($kind, retained=$retained)', async ({ kind, retained }) => {
    const db = await createTestDb();
    const chainLock = createHistoricalLock({
      accountId: encodeAddress(new Uint8Array(32).fill(0x33)),
      liquidityPromised: 1_000n,
    });
    if (kind === 'unfunded expiry') chainLock.fundedSatoshis = 0n;
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'penalty-removal-evidence',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: chainLock.securitizedSatoshis,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: chainLock.vaultId,
    });
    const record = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: createCurrentLock(BitcoinHistory.toBitcoinLockDetails(chainLock)),
    });
    const store = createStore({
      db,
      blockWatch: { getApi: vi.fn(async () => ({})) } as unknown as BlockWatch,
    });
    store.data.locksByLockId[record.lockId!] = record;
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockResolvedValue(retained ? chainLock : undefined);
    const removal = historyBlock(180);

    await store.recovery.beginHistoryReplay({ lockScope: 'all', purpose: 'financial-backfill' });
    if (kind === 'unfunded expiry') {
      await store.recovery.recoverBlock(removal, [
        historyEvent(151, 'bitcoinUtxos', 'UtxoUnwatched', { utxoId: record.lockId }),
      ]);
    } else {
      await store.recovery.recoverBlock(removal, [
        historyEvent(159, 'bitcoinLocks', 'BitcoinCosignPastDue', {
          lockId: record.lockId,
          vaultId: record.vaultId,
          releaseNumber: 1,
          compensationAmount: 0n,
          compensatedAccountId: record.ownerAccount,
        }),
      ]);
    }
    expect(record.removalBlockNumber).toBeUndefined();
    await publishRecoveredHistory(store, removal.blockNumber);

    const durable = await db.bitcoinLocksTable.getByLockId(record.lockId!);
    if (retained) {
      expect(durable?.removalBlockNumber).toBeUndefined();
      expect(record.removalBlockNumber).toBeUndefined();
    } else {
      expect(durable).toMatchObject({
        removalBlockNumber: removal.blockNumber,
        removalBlockHash: removal.blockHash,
        removalBlockTime: new Date(removal.blockTime),
      });
      expect(record.removalBlockNumber).toBe(removal.blockNumber);
    }
    expect(durable?.status).toBe(record.status);
    if (kind === 'unfunded expiry' && !retained) {
      expect(durable?.removalReason).toBe('expired');
    } else {
      expect(durable?.removalReason).toBeUndefined();
    }
    if (retained) expect(record.status).toBe(BitcoinLockStatus.LockPendingFunding);
    await db.close();
  });

  it.each([BitcoinLockStatus.LockPendingFunding, BitcoinLockStatus.LockFailedAcknowledged])(
    'restores removal evidence while keeping an unfunded expired lock retired (%s)',
    async status => {
      const db = await createTestDb();
      const chainLock = {
        ...createHistoricalLock({
          accountId: encodeAddress(new Uint8Array(32).fill(0x33)),
          liquidityPromised: 0n,
        }),
        fundedSatoshis: 0n,
      };
      const pending = await db.bitcoinLocksTable.insertPending({
        uuid: 'expired-lock',
        status: BitcoinLockStatus.LockIsProcessingOnArgon,
        securitizedSatoshis: 10_000n,
        cosignVersion: 'v1',
        network: 'testnet',
        hdPath: "m/84'/0'/0'",
        vaultId: 1,
      });
      const record = await db.bitcoinLocksTable.finalizePending({
        uuid: pending.uuid,
        lock: createCurrentLock(BitcoinHistory.toBitcoinLockDetails(chainLock)),
      });
      record.status = status;
      record.removalReason = 'expired';
      await db.bitcoinLocksTable.saveRecoveredHistory(record);

      const store = createStore({
        db,
        blockWatch: { getApi: vi.fn(async () => ({})) } as unknown as BlockWatch,
      });
      vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockResolvedValue(undefined);
      store.data.locksByLockId[7] = record;

      await store.recovery.beginHistoryReplay({ lockScope: 'all' });
      await store.recovery.recoverLock({
        lock: chainLock,
        createdAtArgonBlockHeight: 100,
        finalFee: 0n,
      });

      expect(record.isHistoryRecoveryPending).toBe(false);

      const removal = historyBlock(180);
      await store.recovery.recoverBlock(removal, [historyEvent(151, 'bitcoinUtxos', 'UtxoUnwatched', { utxoId: 7 })]);
      expect(record.removalBlockNumber).toBeUndefined();
      await publishRecoveredHistory(store, removal.blockNumber);
      expect(record.removalBlockNumber).toBe(removal.blockNumber);
      expect(record.status).toBe(status);

      expect(store.getActiveLocks()).toEqual([]);
      expect(store.getAllLocks()).toEqual([record]);
      expect(store.getLockById(7)).toBe(record);
      expect(record.isHistoryRecoveryPending).toBe(false);
      const durable = await db.bitcoinLocksTable.getByLockId(7);
      expect(durable).toMatchObject({
        status,
        removalReason: 'expired',
        removalBlockNumber: removal.blockNumber,
        removalBlockHash: removal.blockHash,
        removalBlockTime: new Date(removal.blockTime),
      });
      expect(durable?.isHistoryRecoveryPending).toBe(false);
      expect(durable?.securitizationHoldExpirationBitcoinHeight).toBe(506);
      expect(durable).not.toHaveProperty('lockedTargetPrice');
      expect(durable).not.toHaveProperty('liquidityPromised');
    },
  );
});

function createFissionHistoryRecord(
  ownerAccount: string,
  fissionId: number,
  lockId: number,
  liquidityPromised: bigint,
): IBitcoinFissionRecord {
  const createdAt = new Date('2026-01-01T00:00:00Z');
  return {
    origin: 'created',
    ownerAccount,
    fissionId,
    liquidId: fissionId,
    lockId,
    satoshis: 10_000n,
    microgonsAtTargetPerBtc: 1_000n,
    liquidityPromised,
    createdAtArgonBlock: 159,
    ratchetNumber: 0,
    lastUpdatedArgonBlock: 159,
    ratchets: [
      {
        source: 'fission',
        sourceRatchetIndex: 0,
        ratchetNumber: 0,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised,
        amountMinted: liquidityPromised,
        amountBurned: 0n,
        mintPending: liquidityPromised,
        blockNumber: 159,
      },
    ],
    createdAt,
    updatedAt: createdAt,
  };
}

describe('BitcoinLocks history replay publication', () => {
  it('discovers closed channels in previously unknown vaults using the unlocked session', async () => {
    const db = await createTestDb();
    const mnemonic = 'test test test test test test test test test test test junk';
    const native = vi.mocked(invoke);
    native.mockImplementation(async command => {
      if (command === 'keychain_info') return { method: 'system' } as never;
      if (command === 'keychain_decrypt') return [mnemonic] as never;
      return null as never;
    });
    const prompt = vi.fn(async () => undefined);
    const security = new AccountSecurity(prompt);
    await security.ready;
    const keys = new WalletKeys(
      WalletKeys.deriveIdentity(mnemonic),
      new WalletSecrets({ encryptedMnemonic: 'synthetic-mnemonic' }, security),
    );
    keys.initializeSession(mnemonic);
    native.mockRejectedValue(new Error('Secret access has ended'));
    const root = HDKey.fromMasterSeed(bip39.mnemonicToSeedSync(mnemonic));
    const locks = [12, 34].map((vaultId, index) => ({
      ...createHistoricalLock({ accountId: keys.defaultArgonAddress, liquidityPromised: 0n }),
      utxoId: 7 + index,
      vaultId,
      ownerPubkey: u8aToHex(root.derive(bitcoinLockHdPath(vaultId, index + 3)).publicKey),
    }));
    root.wipePrivateData();
    const events = locks.flatMap(lock => [
      historyEvent(157, 'bitcoinLocks', 'BitcoinLockCreated', {
        utxoId: lock.utxoId,
        vaultId: lock.vaultId,
        accountId: keys.defaultArgonAddress,
        liquidityPromised: 0n,
        securitization: 1_000n,
        lockedTargetPrice: 1_000n,
        securityFee: 20n,
      }),
      historyEvent(157, 'bitcoinLocks', 'BitcoinSpentAfterRelease', { utxoId: lock.utxoId, vaultId: lock.vaultId }),
    ]);
    const cutoffApi = {
      runtimeVersion: { specVersion: numberCodec(159) },
      query: { bitcoinLocks: { lockIdsByOwnerAccount: { keys: async () => [] } } },
    };
    const blockWatch = {
      finalizedBlockHeader: historyBlock(200),
      getHeader: async (block: Parameters<BlockWatch['getHeader']>[0]) =>
        historyBlock(typeof block === 'number' ? block : block.blockNumber),
      getEventsWithSpec: async () => ({ events, specVersion: 157 }),
      getApi: async (block: IBlockHeaderInfo) => {
        if (block.blockNumber === 200) return cutoffApi;
        return {};
      },
      getFinalizedApi: async () => cutoffApi,
      withBackgroundArchiveRead: async <T>(read: () => Promise<T>) => read(),
    } as unknown as BlockWatch;
    const store = createStore({ db, walletKeys: keys, blockWatch });
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockImplementation(async (_, id) =>
      locks.find(lock => lock.utxoId === id),
    );
    vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockResolvedValue([]);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinPendingMints).mockResolvedValue([]);
    vi.mocked(findAddressActivity).mockResolvedValue({
      asOfBlock: 200,
      definitionVersion: ACCOUNT_ACTIVITY_DEFINITION_VERSION,
      blocks: [
        { blockNumber: 151, blockHash: '0x151', specVersion: 157, activityMask: AccountActivityKind.BitcoinLock },
      ],
      coverage: { fromBlock: 0, toBlock: 200, gaps: [] },
    });
    const recovery = {
      db,
      blockWatch,
      accountId: keys.defaultArgonAddress,
      bitcoinLocks: store,
      argonBonds: {} as Parameters<typeof restoreFinancialHistory>[0]['argonBonds'],
      vaultHistory: {} as Parameters<typeof restoreFinancialHistory>[0]['vaultHistory'],
      enabledDomains: ['bitcoin'] as const,
      recoverMissingCheckpointsFor: ['bitcoin'] as const,
    };
    try {
      await restoreFinancialHistory(recovery);
      expect(prompt).not.toHaveBeenCalled();
      const saved = await db.bitcoinLocksTable.fetchAll();
      expect(saved.map(lock => [lock.vaultId, lock.hdPath, lock.status])).toEqual([
        [12, bitcoinLockHdPath(12, 3), BitcoinLockStatus.Released],
        [34, bitcoinLockHdPath(34, 4), BitcoinLockStatus.Released],
      ]);
      const hdKeys = await Promise.all(
        [12, 34].map(vaultId =>
          db.walletHdKeysTable.fetchByScope({
            keyRole: 'bitcoinLock',
            scopeKey: String(vaultId),
          }),
        ),
      );
      expect(
        hdKeys
          .flat()
          .map(key => key.hdPath)
          .sort(),
      ).toEqual([bitcoinLockHdPath(12, 3), bitcoinLockHdPath(34, 4)].sort());
      expect((await store.getDerivedPubkey(34, 4)).ownerBitcoinPubkey).toEqual(hexToU8a(locks[1].ownerPubkey));
      expect(store.getAllLocks().map(lock => lock.status)).toEqual([
        BitcoinLockStatus.Released,
        BitcoinLockStatus.Released,
      ]);
    } finally {
      native.mockReset();
      vi.mocked(findAddressActivity).mockReset();
      await db.close();
    }
  });

  it('acknowledges current funding on a restored channel while retaining receipts for later deposits', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x44));
    const options = {
      db,
      blockWatch: {
        finalizedBlockHeader: historyBlock(0),
        getFinalizedApi: vi.fn(async () => ({})),
      } as unknown as BlockWatch,
      walletKeys: { canSign: false, defaultArgonAddress: accountId } as WalletKeys,
    };
    let store = createStore(options);
    const chainLock = createCurrentLock({ lockId: 7, ownerAccount: accountId });
    getBitcoinLockIdsByOwner.mockResolvedValue([7]);
    getBitcoinLock.mockResolvedValue(new BitcoinLock(chainLock));
    await db.execute(`CREATE TRIGGER reject_restored_funding BEFORE INSERT ON BitcoinUtxos
      BEGIN SELECT RAISE(ABORT, 'funding restoration failed'); END`);
    await expect(store.syncCurrentLocks({ requireComplete: true })).rejects.toThrow(
      'Current Bitcoin lock loading is incomplete',
    );
    expect(await db.bitcoinLocksTable.getByLockId(7)).toBeUndefined();
    expect(await db.bitcoinUtxosTable.fetchByLockId(7)).toEqual([]);
    expect(store.getLockById(7)).toBeUndefined();
    await db.execute('DROP TRIGGER reject_restored_funding');
    store = createStore(options);
    await store.syncCurrentLocks({ requireComplete: true });
    const restored = store.getLockById(7)!;
    expect(store.utxoTracking.getFundingUtxos(restored)).toEqual([
      expect.objectContaining({ satoshis: chainLock.fundedSatoshis, isDepositAcknowledged: true }),
    ]);
    expect((await db.bitcoinUtxosTable.fetchByLockId(7))[0]?.isDepositAcknowledged).toBe(true);
    expect(store.utxoTracking.getUnacknowledgedFundingUtxos(restored)).toEqual([]);

    const topUpTxid = 'e'.repeat(64);
    getBitcoinLock.mockResolvedValue(
      new BitcoinLock(
        createCurrentLock({
          ...chainLock,
          fundedSatoshis: chainLock.fundedSatoshis + 50_000n,
          fundingUtxos: [...chainLock.fundingUtxos, { utxoRef: { txid: topUpTxid, vout: 0 }, satoshis: 50_000n }],
        }),
      ),
    );
    await store.syncCurrentLocks({ requireComplete: true });
    expect(store.utxoTracking.getUnacknowledgedFundingUtxos(restored).map(record => record.satoshis)).toEqual([
      50_000n,
    ]);
  });

  it('restores readonly Bitcoin lock history from public account ownership', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x44));
    const creationLock = createHistoricalLock({ accountId, liquidityPromised: 1_000n, lockedTargetPrice: 1_000n });
    creationLock.createdAtArgonBlock = 0;
    const walletKeys = {
      canSign: false,
      defaultArgonAddress: accountId,
    } as unknown as WalletKeys;
    const store = createStore({
      db,
      blockWatch: {
        getApi: async () => ({
          query: { bitcoinUtxos: { confirmedBitcoinBlockTip: async () => ({ blockHeight: 100 }) } },
        }),
      } as unknown as BlockWatch,
      walletKeys,
    });
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockResolvedValue(creationLock);

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(historyBlock(151), [
      historyEvent(130, 'bitcoinLocks', 'BitcoinLockCreated', {
        utxoId: 7,
        vaultId: 1,
        liquidityPromised: 1_000n,
        peggedPrice: 1_000n,
        accountId,
        securityFee: 20n,
      }),
    ]);
    await store.recovery.recoverBlock(historyBlock(200), [
      historyEvent(130, 'bitcoinLocks', 'BitcoinLockRatcheted', {
        utxoId: 7,
        vaultId: 1,
        liquidityPromised: 1_000n,
        originalPeggedPrice: 1_000n,
        newPeggedPrice: 1_000n,
        amountBurned: 0n,
        accountId,
        securityFee: 0n,
      }),
    ]);
    await publishRecoveredHistory(store);

    expect(store.getLockById(7)).toMatchObject({
      lockId: 7,
      vaultId: 1,
      ownerAccount: accountId,
      createdAtArgonBlock: 151,
      scriptDetails: { ownerPubkey: `02${'33'.repeat(32)}` },
    });
    const durable = await db.bitcoinLocksTable.getByLockId(7);
    expect(durable).toMatchObject({
      lockId: 7,
      vaultId: 1,
      ownerAccount: accountId,
      createdAtArgonBlock: 151,
      scriptDetails: { ownerPubkey: `02${'33'.repeat(32)}` },
    });
    expect(durable?.hdPath).toBe('');
  });

  it('retries a recovered release lookup and retains the observed transaction through restart', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x45));
    const fundingTxid = `0x${'46'.repeat(32)}`;
    const orphanTxid = `0x${'49'.repeat(32)}`;
    const keys = [1, 2, 3].map(value => HDKey.fromMasterSeed(new Uint8Array(32).fill(value)));
    const creationLock = {
      ...createHistoricalLock({ accountId, liquidityPromised: 1_000n, lockedTargetPrice: 1_000n }),
      ownerPubkey: u8aToHex(keys[0].publicKey),
      vaultPubkey: u8aToHex(keys[1].publicKey),
      vaultClaimPubkey: u8aToHex(keys[2].publicKey),
    };
    const fundedLock = { ...creationLock, fundedSatoshis: 10_000n };
    const request = {
      toScriptPubkey: `0x0014${'47'.repeat(20)}`,
      bitcoinNetworkFee: 100n,
      destinationSatoshis: 9_900n,
      changeSatoshis: 0n,
    };
    const psbt = new CosignScript(fundedLock, BitcoinNetwork.Bitcoin).getCosignPsbt({
      releaseRequest: request,
      utxos: [{ utxoRef: { txid: fundingTxid, vout: 0 }, satoshis: 10_000n }],
    });
    const releaseTxid = u8aToHex(sha256AsU8a(sha256AsU8a(psbt.unsignedTx)));
    const walletKeys = { canSign: false, defaultArgonAddress: accountId } as WalletKeys;
    const api = {
      query: {
        ticks: { currentTick: async () => 700 },
        bitcoinLocks: {
          orphanedUtxosByAccount: {
            entries: async () => [
              [{ args: [accountId, { txid: orphanTxid, outputIndex: 1 }] }, { lockId: 7, satoshis: 2_000n }],
            ],
          },
        },
      },
    };
    const blockWatch = {
      getApi: vi.fn(async () => api),
      getFinalizedApi: vi.fn(async () => api),
      getHeaderByBlockNumber: vi.fn(async () => historyBlock(155)),
    } as unknown as BlockWatch;
    const getOutspendStatus = vi
      .spyOn(BitcoinMempool.prototype, 'getOutspendStatus')
      .mockRejectedValueOnce(new Error('Bitcoin lookup unavailable'))
      .mockResolvedValueOnce({
        txid: `0x${'ff'.repeat(32)}`,
        isConfirmed: true,
        transactionBlockHeight: 600,
        transactionBlockTime: 1_700_000_000,
        argonBitcoinHeight: 610,
      })
      .mockResolvedValue({
        txid: releaseTxid,
        isConfirmed: true,
        transactionBlockHeight: 600,
        transactionBlockTime: 1_700_000_000,
        argonBitcoinHeight: 610,
      });
    const getTxStatus = vi
      .spyOn(BitcoinMempool.prototype, 'getTxStatus')
      .mockRejectedValue(new Error('Bitcoin service offline after confirmation was observed'));
    let store = createStore({ db, blockWatch, walletKeys });
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock)
      .mockResolvedValueOnce(creationLock)
      .mockResolvedValueOnce(fundedLock);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockResolvedValue([
      { utxoRef: { txid: fundingTxid, vout: 0 }, satoshis: 10_000n },
    ]);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinReleaseRequest).mockResolvedValue({
      ...request,
      liquidRedemptionAmount: 900n,
    });

    try {
      await store.recovery.beginHistoryReplay({ lockScope: 'all' });
      await store.recovery.recoverBlock(historyBlock(151), [
        historyEvent(158, 'bitcoinLocks', 'BitcoinLockCreated', {
          utxoId: 7,
          vaultId: 1,
          liquidityPromised: 1_000n,
          securitization: 1_000n,
          lockedTargetPrice: 1_000n,
          accountId,
          securityFee: 20n,
        }),
      ]);
      await store.recovery.recoverBlock(historyBlock(152), [
        historyEvent(158, 'bitcoinUtxos', 'UtxoVerified', { utxoId: 7, satoshisReceived: 10_000n }),
      ]);
      await store.recovery.recoverBlock(historyBlock(155), [
        historyEvent(158, 'bitcoinLocks', 'BitcoinUtxoCosignRequested', { utxoId: 7, vaultId: 1 }),
        historyEvent(158, 'bitcoinLocks', 'BitcoinUtxoCosigned', { utxoId: 7, vaultId: 1, signature: '0x11' }),
      ]);
      await store.recovery.recoverBlock(historyBlock(156), [
        historyEvent(158, 'bitcoinLocks', 'OrphanedUtxoReceived', {
          utxoId: 7,
          vaultId: 1,
          utxoRef: { txid: orphanTxid, outputIndex: 1 },
          satoshis: 2_000n,
        }),
      ]);
      await publishRecoveredHistory(store);
      const lock = store.getLockById(7)!;
      expect(lock.activeReleaseId).toBe('lock:7:1');

      await store.releases.reconcileLockRelease(lock, true);
      expect(await db.bitcoinReleasesTable.getById('lock:7:1')).toMatchObject({
        status: BitcoinReleaseStatus.ReadyForBitcoinBroadcast,
        statusError: expect.stringContaining('funding was spent by a different transaction'),
      });
      expect((await db.bitcoinReleasesTable.getById('lock:7:1'))?.bitcoinTxid).toBeUndefined();
      expect((await db.bitcoinUtxosTable.fetchAll())[0].spendStatus).toBe(BitcoinUtxoSpendStatus.Unspent);
      await store.releases.reconcileLockRelease(lock, false);
      expect(getOutspendStatus).toHaveBeenCalledTimes(2);

      // Interrupt the next durable transition after saving the confirmed Bitcoin observation.
      await db.execute(`CREATE TRIGGER interrupt_release_confirmation
        BEFORE UPDATE OF status ON BitcoinReleases
        WHEN NEW.status = '${BitcoinReleaseStatus.WaitingForArgonRecognition}'
        BEGIN SELECT RAISE(ABORT, 'Interrupted after saving the Bitcoin observation'); END`);
      await store.releases.reconcileLockRelease(lock, true);
      expect(await db.bitcoinReleasesTable.getById('lock:7:1')).toMatchObject({
        status: BitcoinReleaseStatus.ConfirmingOnBitcoin,
        bitcoinTxid: releaseTxid,
        bitcoinConfirmedHeight: 600,
        statusError: expect.stringContaining('Interrupted after saving the Bitcoin observation'),
      });
      await db.execute('DROP TRIGGER interrupt_release_confirmation');
      await store.shutdown();

      store = createStore({ db, blockWatch, walletKeys });
      store.data = reactive(store.data);
      for (const saved of await db.bitcoinLocksTable.fetchAll()) store.data.locksByLockId[saved.lockId!] = saved;
      store.utxoTracking.load(await db.bitcoinUtxosTable.fetchAll());
      await store.releases.load();
      store.data.readiness = 'ready';
      const financials = new BitcoinFinancials(
        store,
        new BitcoinFissions(Promise.resolve(db), accountId),
        Promise.resolve(db),
      );
      let positions: ReturnType<BitcoinFinancials['createFinancialPositions']> = [];
      const stopWatchingFinancials = watch(
        () => store.data.financialRevision,
        () => {
          positions = financials.createFinancialPositions({
            summaries: store.getAllLocks().map(record => store.createLockSummary(record)),
            hasCurrentPrice: true,
          });
        },
        { immediate: true },
      );
      let hasPendingSend = false;
      const stopWatching = watchEffect(() => {
        hasPendingSend = store.getAllLocks().some(record => !!record.activeReleaseId);
      });
      expect(hasPendingSend).toBe(true);
      expect(positions).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'bitcoin-asset', lifecycle: 'releasing' })]),
      );
      await store.releases.reconcileLockRelease(store.getLockById(7)!, false);
      await nextTick();
      expect(hasPendingSend).toBe(false);
      expect(positions).toEqual([expect.objectContaining({ lifecycle: 'completed', currentValue: 0n })]);
      stopWatching();
      stopWatchingFinancials();

      expect(await db.bitcoinReleasesTable.getById('lock:7:1')).toMatchObject({
        status: BitcoinReleaseStatus.Complete,
        bitcoinTxid: releaseTxid,
        bitcoinConfirmedHeight: 600,
      });
      expect(store.getActiveLocks()).toEqual([]);
      expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
        status: BitcoinLockStatus.Released,
        activeReleaseId: undefined,
      });
      expect(await db.bitcoinUtxosTable.getByLockOutpoint(7, fundingTxid, 0)).toMatchObject({
        spendStatus: BitcoinUtxoSpendStatus.Spent,
        activeReleaseId: undefined,
      });
      expect(await db.bitcoinUtxosTable.getByLockOutpoint(7, orphanTxid, 1)).toMatchObject({
        status: BitcoinUtxoStatus.Orphaned,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        activeReleaseId: undefined,
      });
      expect(getOutspendStatus).toHaveBeenCalledTimes(3);
      expect(getTxStatus).not.toHaveBeenCalled();

      await store.shutdown();
      store = createStore({ db, blockWatch, walletKeys });
      store.utxoTracking.load(await db.bitcoinUtxosTable.fetchAll());
      await store.releases.load();
      const completed = store.releases.getById('lock:7:1')!;
      const { bitcoinTxid: _txid, bitcoinConfirmedHeight: _height, ...reconstructed } = completed;
      const savedLock = (await db.bitcoinLocksTable.getByLockId(7))!;
      const fundingUtxos = store.releases.getInputUtxos(completed);
      getOutspendStatus.mockRejectedValue(new Error('Bitcoin service offline after restart'));
      getTxStatus.mockRejectedValue(new Error('Bitcoin service offline after restart'));
      expect(
        await store.releases.findBitcoinTransaction({ lock: savedLock, release: reconstructed, fundingUtxos }),
      ).toMatchObject({ bitcoinTxid: releaseTxid, bitcoinConfirmedHeight: 600 });
      await expect(
        store.releases.findBitcoinTransaction({
          lock: savedLock,
          release: { ...reconstructed, toScriptPubkey: `0x0014${'48'.repeat(20)}` },
          fundingUtxos,
        }),
      ).rejects.toThrow('has a transaction other than its request');
    } finally {
      getOutspendStatus.mockRestore();
      getTxStatus.mockRestore();
      await store.shutdown();
      await db.close();
    }
  });

  it('restores a migrated readonly release under its current Lock ID', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x44));
    const fundingTxid = `0x${'44'.repeat(32)}`;
    const keys = [4, 5, 6].map(value => HDKey.fromMasterSeed(new Uint8Array(32).fill(value)));
    const creationLock = {
      ...createHistoricalLock({ accountId, liquidityPromised: 1_000n, lockedTargetPrice: 1_000n }),
      ownerPubkey: u8aToHex(keys[0].publicKey),
      vaultPubkey: u8aToHex(keys[1].publicKey),
      vaultClaimPubkey: u8aToHex(keys[2].publicKey),
    };
    const fundedLock = {
      ...creationLock,
      fundedSatoshis: 10_000n,
    };
    const request = {
      toScriptPubkey: `0x0020${'55'.repeat(32)}`,
      bitcoinNetworkFee: 8n,
      destinationSatoshis: 9_992n,
      changeSatoshis: 0n,
    };
    const psbt = new CosignScript(fundedLock, BitcoinNetwork.Bitcoin).getCosignPsbt({
      releaseRequest: request,
      utxos: [{ utxoRef: { txid: fundingTxid, vout: 1 }, satoshis: 10_000n }],
    });
    const releaseTxid = u8aToHex(sha256AsU8a(sha256AsU8a(psbt.unsignedTx)));
    const walletKeys = {
      canSign: false,
      defaultArgonAddress: accountId,
    } as unknown as WalletKeys;
    const api = {
      query: {
        ticks: { currentTick: vi.fn(async () => 700) },
      },
    };
    const store = createStore({
      db,
      blockWatch: { getApi: vi.fn(async () => api) } as unknown as BlockWatch,
      walletKeys,
    });
    store.data.bitcoinNetwork = BitcoinNetwork.Testnet;
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'translated-historical-lock',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: creationLock.securitizedSatoshis,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: creationLock.vaultId,
    });
    const currentLock = createCurrentLock({ ...BitcoinHistory.toBitcoinLockDetails(creationLock), lockId: 70 });
    const currentRecord = await db.bitcoinLocksTable.finalizePending({ uuid: pending.uuid, lock: currentLock });
    await db.bitcoinLocksTable.setStatus(currentRecord, BitcoinLockStatus.Releasing);
    store.data.locksByLockId[70] = currentRecord;

    const funding = await db.bitcoinUtxosTable.insert({
      lockId: 70,
      txid: fundingTxid,
      vout: 1,
      satoshis: fundedLock.fundedSatoshis,
      network: 'testnet',
      status: BitcoinUtxoStatus.FundingUtxo,
      spendStatus: BitcoinUtxoSpendStatus.Spent,
      firstSeenAt: new Date(historyBlock(152).blockTime),
      firstSeenBitcoinHeight: 500,
    });
    const destinationAddress = BitcoinLocks.formatP2wshAddress(request.toScriptPubkey, BitcoinNetwork.Testnet);
    // Migration 33 copied the old destination address into the script field.
    await db.bitcoinReleasesTable.insert({
      ...request,
      id: 'lock:70:1',
      sendId: 'lock:70:1',
      kind: BitcoinReleaseKind.Lock,
      lockId: 70,
      releaseNumber: 1,
      status: BitcoinReleaseStatus.Complete,
      inputUtxoIds: [funding.id],
      toScriptPubkey: destinationAddress,
      vaultSignatures: [hexToU8a('0x11')],
      bitcoinTxid: releaseTxid,
      bitcoinConfirmedHeight: 600,
    });
    await store.releases.load();

    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock)
      .mockResolvedValueOnce(creationLock)
      .mockResolvedValueOnce(fundedLock);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockResolvedValue([
      { utxoRef: { txid: fundingTxid, vout: 1 }, satoshis: fundedLock.fundedSatoshis },
    ]);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinReleaseRequest).mockResolvedValue({
      ...request,
      liquidRedemptionAmount: 900n,
    });
    vi.spyOn(BitcoinMempool.prototype, 'getOutspendStatus').mockResolvedValue({
      txid: releaseTxid,
      isConfirmed: true,
      transactionBlockHeight: 600,
      transactionBlockTime: 1_700_000_000,
      argonBitcoinHeight: 610,
    });

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(historyBlock(151), [
      historyEvent(157, 'bitcoinLocks', 'BitcoinLockCreated', {
        utxoId: 7,
        vaultId: 1,
        liquidityPromised: 1_000n,
        securitization: 1_000n,
        lockedTargetPrice: 1_000n,
        accountId,
        securityFee: 20n,
      }),
    ]);
    await store.recovery.recoverBlock(historyBlock(152), [
      historyEvent(157, 'bitcoinUtxos', 'UtxoVerified', {
        utxoId: 7,
        satoshisReceived: 10_000n,
      }),
    ]);
    await store.recovery.recoverBlock(historyBlock(155), [
      historyEvent(157, 'bitcoinLocks', 'BitcoinUtxoCosignRequested', { utxoId: 7, vaultId: 1 }),
      historyEvent(157, 'bitcoinLocks', 'BitcoinUtxoCosigned', {
        utxoId: 7,
        vaultId: 1,
        signature: '0x11',
      }),
    ]);
    await publishRecoveredHistory(store, 155);

    expect(store.getActiveLocks()).toEqual([currentRecord]);
    expect(store.getLockById(7)).toBeUndefined();
    expect(store.getLockById(70)).toBe(currentRecord);
    expect(store.getLockById(70)).toMatchObject({ status: BitcoinLockStatus.Releasing });
    expect(store.getLockById(70)?.removalReason).toBeUndefined();
    expect(await db.bitcoinLocksTable.getByLockId(7)).toBeUndefined();
    expect(await db.bitcoinLocksTable.getByLockId(70)).toMatchObject({ status: BitcoinLockStatus.Releasing });
    expect((await db.bitcoinLocksTable.getByLockId(70))?.removalReason).toBeUndefined();
    expect(await db.bitcoinUtxosTable.fetchAll()).toEqual([
      expect.objectContaining({
        lockId: 70,
        txid: fundingTxid,
        vout: 1,
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Spent,
      }),
    ]);
    const releases = await db.bitcoinReleasesTable.fetchAll();
    expect(releases).toEqual([
      expect.objectContaining({
        kind: BitcoinReleaseKind.Lock,
        lockId: 70,
        status: BitcoinReleaseStatus.Complete,
        toScriptPubkey: request.toScriptPubkey,
        bitcoinNetworkFee: request.bitcoinNetworkFee,
        destinationSatoshis: request.destinationSatoshis,
        changeSatoshis: request.changeSatoshis,
        bitcoinTxid: releaseTxid,
        bitcoinConfirmedHeight: 600,
      }),
    ]);
    expect(releases[0]).not.toHaveProperty('cosignerGuaranteeMicrogons');
    expect((await db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(accountId))?.terms).toEqual([
      expect.objectContaining({ lockId: 70 }),
    ]);

    const restarted = createStore({ db, walletKeys });
    restarted.data.bitcoinNetwork = BitcoinNetwork.Testnet;
    await restarted.releases.load();
    const release = restarted.releases.getById('lock:70:1')!;
    expect(release).toMatchObject(releases[0]);
    expect(restarted.formatAddressBytes(release.toScriptPubkey)).toBe(destinationAddress);
    expect(() =>
      restarted.releases.mergeRecovered(release, { ...release, toScriptPubkey: `0x0020${'66'.repeat(32)}` }),
    ).toThrow('does not match its frozen request');
  });

  it('does not block live Lock work while financial history is replaying', async () => {
    const store = createStore();
    const record = createLock({
      uuid: 'live-during-backfill',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    store.data.locksByLockId[7] = record;

    await store.recovery.beginHistoryReplay({ lockScope: 'all', purpose: 'financial-backfill' });
    await expect(
      store.runInQueueForLock(record, async () => 'live work completed', { waitForHistoryRecovery: true }),
    ).resolves.toBe('live work completed');
    expect(store.getLockById(7)).toBe(record);

    await store.recovery.cancelHistoryReplay();
  });

  it('keeps Bitcoin alerts stable while history replay is uncommitted or discarded', async () => {
    const db = await createTestDb();
    const store = createStore({ db });
    const record = createLock({
      uuid: 'settled-lock',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    store.data.locksByLockId[7] = record;
    vi.spyOn(store, 'unlockDeadlineTime').mockReturnValue(Number.MAX_SAFE_INTEGER);
    vi.spyOn(store, 'getTable').mockResolvedValue({
      getByLockId: vi.fn(async utxoId => (utxoId === 7 ? record : undefined)),
    } as never);
    const alertsBeforeReplay = getBitcoinAlertNotices(store).map(alert => alert.lock.uuid);

    await store.recovery.beginHistoryReplay();
    await store.recovery.recoverLock({
      lock: createHistoricalLock({
        accountId: record.ownerAccount!,
        lockedTargetPrice: record.microgonsAtTargetPerBtc,
        liquidityPromised: 0n,
      }),
      createdAtArgonBlockHeight: 1,
      finalFee: 0n,
    });

    expect(record.status).toBe(BitcoinLockStatus.LockFunded);
    expect(record.isHistoryRecoveryPending).toBeUndefined();
    expect(store.getAllLocks()).toEqual([record]);
    expect(getBitcoinAlertNotices(store).map(alert => alert.lock.uuid)).toEqual(alertsBeforeReplay);

    await store.recovery.cancelHistoryReplay();

    expect(record.status).toBe(BitcoinLockStatus.LockFunded);
    expect(store.getAllLocks()).toEqual([record]);
    expect(getBitcoinAlertNotices(store).map(alert => alert.lock.uuid)).toEqual(alertsBeforeReplay);
  });

  it('discards every staged history mutation when replay fails', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
    const lockDetails = createHistoricalLock({ accountId, liquidityPromised: 1_000n });
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'failed-shadow-replay',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const record = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: createCurrentLock(BitcoinHistory.toBitcoinLockDetails(lockDetails)),
    });
    record.status = BitcoinLockStatus.LockFunded;
    await db.bitcoinLocksTable.saveRecoveredHistory(record);

    const store = createStore({
      db,
      blockWatch: { getApi: vi.fn(async () => ({})) } as unknown as BlockWatch,
      walletKeys: { canSign: true, defaultArgonAddress: accountId } as WalletKeys,
    });
    store.data.locksByLockId[7] = record;
    const recoveredLockDetails = createHistoricalLock({ accountId, liquidityPromised: 1_000n });
    recoveredLockDetails.utxoId = 8;
    recoveredLockDetails.ownerPubkey = `0x${recoveredLockDetails.ownerPubkey}`;
    vi.spyOn(store, 'getDerivedPubkey').mockResolvedValue({
      address: 'tb1qhistory',
      hdIndex: 3,
      hdPath: "m/84'/0'/0'/3",
      ownerBitcoinPubkey: hexToU8a(`02${'33'.repeat(32)}`),
    } as Awaited<ReturnType<BitcoinLocks['getDerivedPubkey']>>);
    const utxoRef = { txid: `0x${'44'.repeat(32)}`, outputIndex: 2 };

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(historyBlock(200), [
      historyEvent(157, 'bitcoinLocks', 'BitcoinSpentAfterRelease', { utxoId: 7, vaultId: 1 }),
      historyEvent(157, 'bitcoinLocks', 'OrphanedUtxoReceived', {
        utxoId: 7,
        utxoRef,
        vaultId: 1,
        satoshis: 12_000n,
      }),
    ]);
    await store.recovery.recoverLock({
      lock: recoveredLockDetails,
      createdAtArgonBlockHeight: 151,
      finalFee: 11n,
    });
    await store.recovery.cancelHistoryReplay();

    const durable = await db.bitcoinLocksTable.getByLockId(7);
    expect(durable?.status).toBe(BitcoinLockStatus.LockFunded);
    expect(durable?.removalReason ?? undefined).toBeUndefined();
    expect(Boolean(durable?.isHistoryRecoveryPending)).toBe(false);
    expect(await db.bitcoinLocksTable.getByLockId(8)).toBeUndefined();
    expect(
      await db.walletHdKeysTable.fetchByScope({
        keyRole: 'bitcoinLock',
        scopeKey: '1',
      }),
    ).toEqual([]);
    expect(await db.bitcoinUtxosTable.fetchAll()).toEqual([]);
    expect(store.utxoTracking.getUtxosForLock(record.lockId!)).toEqual([]);
  });

  it('uses persisted transaction identity when recovered lock and HD key records commit', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
    const lockDetails = createHistoricalLock({ accountId, liquidityPromised: 1_000n });
    lockDetails.ownerPubkey = `0x${lockDetails.ownerPubkey}`;
    const lock = lockDetails;
    await db.transactionsTable.insert({
      extrinsicHash: `0x${'11'.repeat(32)}`,
      extrinsicMethodJson: { section: 'bitcoinLocks', method: 'initialize' },
      extrinsicType: ExtrinsicType.BitcoinRequestLock,
      metadataJson: {
        bitcoin: {
          uuid: 'out-of-order-history-lock',
          vaultId: 1,
          satoshis: 10_000n,
          hdPath: "m/84'/0'/0'/3",
          lockedTargetPrice: 1_000n,
          liquidityPromised: 1_000n,
          securityFee: 11n,
        },
      },
      accountAddress: accountId,
      submittedAtBlockHeight: 150,
      submittedAtTime: new Date('2026-01-01T00:00:00Z'),
      txNonce: 1,
    });
    const store = createStore({
      db,
      walletKeys: { canSign: true, defaultArgonAddress: accountId } as WalletKeys,
    });
    vi.spyOn(store, 'getDerivedPubkey').mockResolvedValue({
      address: 'tb1qhistory',
      hdIndex: 3,
      hdPath: "m/84'/0'/0'/3",
      ownerBitcoinPubkey: hexToU8a(`02${'33'.repeat(32)}`),
    } as Awaited<ReturnType<BitcoinLocks['getDerivedPubkey']>>);

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverLock({
      lock,
      createdAtArgonBlockHeight: 151,
      finalFee: 11n,
    });

    expect(await db.bitcoinLocksTable.getByLockId(7)).toBeUndefined();
    expect(await db.bitcoinLocksTable.fetchAll()).toEqual([]);
    expect(await db.walletHdKeysTable.fetchByScope({ keyRole: 'bitcoinLock', scopeKey: '1' })).toEqual([]);

    await publishRecoveredHistory(store);

    const recoveredLocks = await db.bitcoinLocksTable.fetchAll();
    expect(recoveredLocks).toHaveLength(1);
    expect(recoveredLocks[0]).toEqual(
      expect.objectContaining({
        uuid: 'out-of-order-history-lock',
        lockId: 7,
        status: BitcoinLockStatus.LockPendingFunding,
        hdPath: "m/84'/0'/0'/3",
      }),
    );
    expect(await db.walletHdKeysTable.fetchByScope({ keyRole: 'bitcoinLock', scopeKey: '1' })).toEqual([
      expect.objectContaining({
        hdIndex: 3,
        hdPath: "m/84'/0'/0'/3",
      }),
    ]);
  });

  it('rolls back a failed Lock and Fission unit while publishing an independent unit', async () => {
    const db = await createTestDb();
    const currentApi = { query: { bitcoinLocks: { orphanedUtxosByAccount: { entries: async () => [] } } } };
    const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
    const initialLock = createHistoricalLock({ accountId, liquidityPromised: 1_000n });
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'successful-shadow-replay',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const record = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: createCurrentLock(BitcoinHistory.toBitcoinLockDetails(initialLock)),
    });
    record.status = BitcoinLockStatus.LockFunded;
    await db.bitcoinLocksTable.saveRecoveredHistory(record);

    const initialLock8 = {
      ...createHistoricalLock({ accountId, liquidityPromised: 1_000n }),
      utxoId: 8,
    };
    const pending8 = await db.bitcoinLocksTable.insertPending({
      uuid: 'successful-second-replay',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'/1",
      vaultId: 1,
    });
    const record8 = await db.bitcoinLocksTable.finalizePending({
      uuid: pending8.uuid,
      lock: createCurrentLock(BitcoinHistory.toBitcoinLockDetails(initialLock8)),
    });
    record8.status = BitcoinLockStatus.LockFunded;
    await db.bitcoinLocksTable.saveRecoveredHistory(record8);

    const store = createStore({
      db,
      blockWatch: {
        getApi: vi.fn(async () => ({})),
        getFinalizedApi: vi.fn(async () => currentApi),
      } as unknown as BlockWatch,
      walletKeys: { canSign: true, defaultArgonAddress: accountId } as WalletKeys,
    });
    store.data.locksByLockId[7] = record;
    store.data.locksByLockId[8] = record8;
    store.data.readiness = 'ready';
    const fissions = new BitcoinFissions(Promise.resolve(db), accountId);
    fissions.data.readiness = 'ready';
    const priorFission7 = createFissionHistoryRecord(accountId, 41, 7, 400n);
    await db.bitcoinFissionsTable.replaceRecords([priorFission7]);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockImplementation(async (_api, utxoId) => {
      return {
        ...createHistoricalLock({ accountId, liquidityPromised: 1_000n }),
        utxoId,
        isFlexible: true,
      };
    });
    const block = historyBlock(200);
    const replayEvents = [
      historyEvent(157, 'bitcoinLocks', 'BitcoinLockBackfillChanged', {
        utxoId: 7,
        vaultId: 1,
        isBackfill: true,
      }),
      historyEvent(157, 'bitcoinLocks', 'OrphanedUtxoReceived', {
        utxoId: 7,
        utxoRef: { txid: `0x${'44'.repeat(32)}`, outputIndex: 2 },
        vaultId: 1,
        satoshis: 12_000n,
      }),
      historyEvent(157, 'bitcoinLocks', 'BitcoinLockBackfillChanged', {
        utxoId: 8,
        vaultId: 1,
        isBackfill: true,
      }),
    ];
    const fissionEvents = [
      historyEvent(159, 'bitcoinFissions', 'FissionRatcheted', {
        accountId,
        fissionId: 41,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 600n,
        amountMinted: 200n,
        amountBurned: 0n,
      }),
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId,
        fissionId: 42,
        liquidId: 42,
        lockId: 8,
        satoshis: 10_000n,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 700n,
      }),
    ];

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(block, replayEvents);
    await fissions.recovery.beginHistoryReplay();
    await fissions.recovery.recoverBlock(block, fissionEvents);

    expect((await db.bitcoinLocksTable.getByLockId(7))?.isFlexible).toBe(false);
    expect(record.isFlexible).toBe(false);

    await db.execute(`CREATE TRIGGER fail_fission BEFORE INSERT ON BitcoinFissions
      WHEN NEW.lockId = 8 BEGIN SELECT RAISE(ABORT, 'temporary Fission write failure'); END`);
    await expect(
      publishBitcoinHistoryReplay({
        bitcoinLocks: store,
        bitcoinFissions: fissions,
        asOfBlock: 200,
      }),
    ).rejects.toThrow('temporary Fission write failure');

    expect(record.isFlexible).toBe(false);
    expect((await db.bitcoinLocksTable.getByLockId(7))?.isFlexible).toBe(false);
    expect(record8.isFlexible).toBe(false);
    expect((await db.bitcoinLocksTable.getByLockId(8))?.isFlexible).toBe(false);
    expect(await db.bitcoinFissionsTable.fetchAll(accountId)).toEqual([
      expect.objectContaining({ fissionId: 41, liquidityPromised: 600n }),
    ]);
    expect(fissions.getRecords()).toEqual([expect.objectContaining({ fissionId: 41 })]);
    expect(fissions.data.financialRevision).toBe(1);

    await db.execute('DROP TRIGGER fail_fission');
    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(block, replayEvents);
    await fissions.recovery.beginHistoryReplay();
    await fissions.recovery.recoverBlock(block, fissionEvents);

    await publishBitcoinHistoryReplay({
      bitcoinLocks: store,
      bitcoinFissions: fissions,
      asOfBlock: 200,
    });

    expect((await db.bitcoinLocksTable.getByLockId(7))?.isFlexible).toBe(false);
    expect(record.isFlexible).toBe(false);
    expect(await db.bitcoinFissionsTable.fetchAll(accountId)).toEqual([
      expect.objectContaining({ fissionId: 41, liquidityPromised: 600n }),
      expect.objectContaining({ fissionId: 42, liquidityPromised: 700n }),
    ]);
    expect(fissions.getRecords()).toEqual([
      expect.objectContaining({ fissionId: 41 }),
      expect.objectContaining({ fissionId: 42 }),
    ]);
  });

  it('preserves newer live operational state when history replay commits', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
    const initialLock = createHistoricalLock({ accountId, liquidityPromised: 1_000n });
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'concurrent-live-state',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const record = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: createCurrentLock(BitcoinHistory.toBitcoinLockDetails(initialLock)),
    });
    record.status = BitcoinLockStatus.LockFunded;
    await db.bitcoinLocksTable.saveRecoveredHistory(record);
    const store = createStore({
      db,
      blockWatch: { getApi: vi.fn(async () => ({})) } as unknown as BlockWatch,
      walletKeys: { canSign: true, defaultArgonAddress: accountId } as WalletKeys,
    });
    store.data.locksByLockId[7] = record;
    const release = await db.bitcoinReleasesTable.insert({
      id: 'concurrent-release',
      sendId: 'concurrent-release',
      kind: BitcoinReleaseKind.Lock,
      lockId: 7,
      releaseNumber: 1,
      status: BitcoinReleaseStatus.SubmittingRequestOnArgon,
      inputUtxoIds: [],
      toScriptPubkey: `0x0020${'ab'.repeat(32)}`,
      bitcoinNetworkFee: 10n,
      destinationSatoshis: 0n,
      changeSatoshis: 0n,
      vaultSignatures: [],
    });
    await db.bitcoinLocksTable.setActiveRelease(record, release.id);
    await store.releases.load();
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockResolvedValue({
      ...createHistoricalLock({ accountId, liquidityPromised: 1_000n }),
      isFlexible: true,
      microgonsAtTargetPerBtc: 1_000n,
      securitizationCoverageMicrogons: 1_000n,
      securitizationTick: 500,
    });

    await store.recovery.beginHistoryReplay({ lockScope: 'all', purpose: 'financial-backfill' });
    await store.recovery.recoverBlock(historyBlock(200), [
      historyEvent(159, 'bitcoinLocks', 'BitcoinLockResecuritized', {
        lockId: 7,
        vaultId: 1,
        securitizationBasis: { satoshis: 10_000n, microgonsAtTargetPerBtc: 1_000n },
        accountId,
      }),
      historyEvent(159, 'bitcoinLocks', 'BitcoinLockFlexibleChanged', {
        lockId: 7,
        vaultId: 1,
        isFlexible: true,
      }),
    ]);
    await db.bitcoinLocksTable.updateFromCurrentLock(
      record,
      createCurrentLock({
        ...BitcoinHistory.toBitcoinLockDetails(initialLock),
        securitizedSatoshis: 8_000n,
        microgonsAtTargetPerBtc: 2_000n,
        securitizationCoverageMicrogons: 1_600n,
        securitizationTick: 600,
      }),
    );
    await db.bitcoinReleasesTable.update(release, {
      status: BitcoinReleaseStatus.WaitingForArgonRecognition,
    });
    store.releases.getById(release.id)!.status = BitcoinReleaseStatus.WaitingForArgonRecognition;

    await publishRecoveredHistory(store);

    expect((await db.bitcoinLocksTable.getByLockId(7))?.status).toBe(BitcoinLockStatus.Releasing);
    expect((await db.bitcoinReleasesTable.getById(release.id))?.status).toBe(
      BitcoinReleaseStatus.WaitingForArgonRecognition,
    );
    expect(record.status).toBe(BitcoinLockStatus.Releasing);
    expect(record.isFlexible).toBe(false);
    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
      securitizedSatoshis: 8_000n,
      microgonsAtTargetPerBtc: 2_000n,
      securitizationCoverageMicrogons: 1_600n,
      securitizationTick: 600,
    });
    expect(record).toMatchObject({
      securitizedSatoshis: 8_000n,
      microgonsAtTargetPerBtc: 2_000n,
      securitizationCoverageMicrogons: 1_600n,
      securitizationTick: 600,
    });
    await db.close();
  });

  it('uses the durable Lock revision as the history replay baseline', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
    const initialLock = createHistoricalLock({ accountId, liquidityPromised: 1_000n });
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'stale-loaded-revision',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const record = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: createCurrentLock(BitcoinHistory.toBitcoinLockDetails(initialLock)),
    });
    await db.bitcoinLocksTable.updateFromCurrentLock(
      record,
      createCurrentLock({ ...BitcoinHistory.toBitcoinLockDetails(initialLock), isFlexible: false }),
    );
    const store = createStore({
      db,
      blockWatch: { getApi: vi.fn(async () => ({})) } as unknown as BlockWatch,
      walletKeys: { canSign: true, defaultArgonAddress: accountId } as WalletKeys,
    });
    store.data.locksByLockId[7] = record;
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockResolvedValue({
      ...initialLock,
      isFlexible: true,
    });
    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(historyBlock(200), [
      historyEvent(157, 'bitcoinLocks', 'BitcoinLockBackfillChanged', {
        utxoId: 7,
        vaultId: 1,
        isBackfill: true,
      }),
    ]);
    await publishRecoveredHistory(store);

    expect((await db.bitcoinLocksTable.getByLockId(7))?.isFlexible).toBe(false);
  });

  it.each(['saved', 'active', 'expired', 'pending'] as const)(
    'repairs saved release inputs and replays sequential partial releases (%s)',
    async savedState => {
      const expires = savedState === 'expired';
      const pendingRepair = savedState === 'pending';
      vi.mocked(BitcoinHistory.getHistoricalBitcoinReleaseRequest).mockReset();
      vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockReset();
      vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockReset();
      const db = await createTestDb();
      const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
      const pending = await db.bitcoinLocksTable.insertPending({
        uuid: 'sequential-partial-release-history',
        status: BitcoinLockStatus.LockIsProcessingOnArgon,
        securitizedSatoshis: 10_000n,
        cosignVersion: 'v1',
        network: 'testnet',
        hdPath: "m/84'/0'/0'",
        vaultId: 1,
      });
      const record = await db.bitcoinLocksTable.finalizePending({
        uuid: pending.uuid,
        lock: createCurrentLock({
          ownerAccount: accountId,
          fundedSatoshis: 4_800n,
          securitizedSatoshis: 4_800n,
        }),
      });
      record.status = BitcoinLockStatus.LockFunded;
      record.fundedSatoshis = 4_800n;
      record.securitizedSatoshis = 4_800n;
      const currentChange = pendingRepair
        ? undefined
        : await db.bitcoinUtxosTable.insert({
            lockId: 7,
            txid: `0x${'33'.repeat(32)}`,
            vout: 1,
            satoshis: 4_800n,
            network: 'testnet',
            status: BitcoinUtxoStatus.FundingUtxo,
            spendStatus: BitcoinUtxoSpendStatus.Unspent,
            createdByReleaseId: 'lock:7:2',
            firstSeenAt: new Date('2026-01-03T00:00:00Z'),
            firstSeenBitcoinHeight: 601,
          });
      record.fundingUtxoIds = currentChange ? [currentChange.id] : [];
      await db.bitcoinLocksTable.saveRecoveredHistory(record);

      let replayBlockNumber = 0;
      const api = { query: { ticks: { currentTick: vi.fn(async () => 700) } } };
      const store = createStore({
        db,
        blockWatch: {
          getApi: vi.fn(async (block: IBlockHeaderInfo) => {
            replayBlockNumber = block.blockNumber;
            return api;
          }),
        } as unknown as BlockWatch,
        walletKeys: { defaultArgonAddress: accountId } as WalletKeys,
      });
      store.data.locksByLockId[7] = record;
      store.utxoTracking.load(currentChange ? [currentChange] : []);

      // The old decoder persisted only the pre-migration input when import stopped before cosign.
      const savedInput = await db.bitcoinUtxosTable.insert({
        lockId: 7,
        txid: `0x${'11'.repeat(32)}`,
        vout: 0,
        satoshis: 7_000n,
        network: 'testnet',
        status: BitcoinUtxoStatus.FundingUtxo,
        spendStatus: BitcoinUtxoSpendStatus.Unspent,
        activeReleaseId: 'lock:7:1',
        firstSeenAt: new Date(historyBlock(199).blockTime),
        firstSeenBitcoinHeight: 500,
      });
      store.utxoTracking.publishUtxo(savedInput);
      await db.bitcoinReleasesTable.insert({
        id: 'lock:7:1',
        sendId: 'lock:7:1',
        kind: BitcoinReleaseKind.Lock,
        lockId: 7,
        releaseNumber: 1,
        status: BitcoinReleaseStatus.WaitingForVaultCosign,
        inputUtxoIds: [savedInput.id],
        toScriptPubkey: '0x0014',
        bitcoinNetworkFee: 100n,
        destinationSatoshis: 3_000n,
        changeSatoshis: 6_900n,
        cosignDueFrame: 10,
        expectedTransactionId: `0x${'22'.repeat(32)}`,
        vaultSignatures: [],
      });
      if (savedState === 'active' || expires || pendingRepair) {
        record.activeReleaseId = 'lock:7:1';
        record.status = BitcoinLockStatus.Releasing;
        await db.bitcoinLocksTable.saveRecoveredHistory(record);
      }
      let reconciledInput;
      if (pendingRepair) {
        await store.utxoTracking.syncFundingUtxos(
          record,
          createCurrentLock({
            ownerAccount: accountId,
            fundedSatoshis: 10_000n,
            securitizedSatoshis: 10_000n,
            fundingUtxos: [
              { utxoRef: { txid: `0x${'11'.repeat(32)}`, vout: 0 }, satoshis: 7_000n },
              { utxoRef: { txid: `0x${'14'.repeat(32)}`, vout: 0 }, satoshis: 3_000n },
            ],
          }),
        );
        reconciledInput = store.utxoTracking.getUtxoRecord(7, `0x${'14'.repeat(32)}`, 0)!;
        expect(reconciledInput.activeReleaseId).toBeUndefined();
      }
      await store.releases.load();
      const savedRelease = store.releases.getById('lock:7:1');

      const createdLock = createHistoricalLock({ accountId, liquidityPromised: 0n });
      const fundedLock = { ...createdLock, fundedSatoshis: 7_000n };
      const sameBlockDeposit = { utxoRef: { txid: `0x${'44'.repeat(32)}`, vout: 0 }, satoshis: 200n };

      vi.mocked(BitcoinHistory.getHistoricalBitcoinReleaseRequest)
        .mockResolvedValueOnce({
          releaseNumber: 1,
          toScriptPubkey: '0x0014',
          bitcoinNetworkFee: 100n,
          destinationSatoshis: 3_000n,
          changeSatoshis: 6_900n,
          cosignDueFrame: 10,
          expectedTransactionId: `0x${'22'.repeat(32)}`,
          securitizationAtRisk: 3_100n,
        })
        .mockResolvedValueOnce({
          releaseNumber: 2,
          toScriptPubkey: '0x0014',
          bitcoinNetworkFee: 100n,
          destinationSatoshis: 2_000n,
          changeSatoshis: 4_800n,
          cosignDueFrame: 11,
          expectedTransactionId: `0x${'33'.repeat(32)}`,
          securitizationAtRisk: 2_100n,
        });
      vi.mocked(BitcoinHistory.getHistoricalBitcoinLock)
        .mockResolvedValueOnce(createdLock)
        .mockResolvedValueOnce(fundedLock)
        .mockResolvedValueOnce({
          ...createHistoricalLock({ accountId, liquidityPromised: 0n }),
          fundedSatoshis: 6_900n,
          securitizedSatoshis: 6_900n,
          securitizationCoverageMicrogons: 6_900n,
        })
        .mockResolvedValueOnce(
          expires
            ? undefined
            : {
                ...createHistoricalLock({ accountId, liquidityPromised: 0n }),
                fundedSatoshis: 5_000n,
                securitizedSatoshis: 4_800n,
                securitizationCoverageMicrogons: 4_800n,
              },
        );
      vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockImplementation(async () => {
        const firstInput = { utxoRef: { txid: `0x${'11'.repeat(32)}`, vout: 0 }, satoshis: 7_000n };
        if (replayBlockNumber < 200) return [firstInput];
        // Post-migration funding is absent from the older activity index, but the request snapshot contains it.
        if (replayBlockNumber < 202) {
          return [firstInput, { utxoRef: { txid: `0x${'14'.repeat(32)}`, vout: 0 }, satoshis: 3_000n }];
        }
        if (replayBlockNumber < 205) {
          return [{ utxoRef: { txid: `0x${'22'.repeat(32)}`, vout: 1 }, satoshis: 6_900n }];
        }
        return [sameBlockDeposit, { utxoRef: { txid: `0x${'33'.repeat(32)}`, vout: 1 }, satoshis: 4_800n }];
      });

      await store.recovery.beginHistoryReplay({ lockScope: 'all' });
      await store.recovery.recoverBlock(historyBlock(198), [
        historyEvent(157, 'bitcoinLocks', 'BitcoinLockCreated', {
          utxoId: 7,
          vaultId: 1,
          liquidityPromised: 0n,
          securitization: 10_000n,
          lockedTargetPrice: 1_000n,
          accountId,
          securityFee: 0n,
        }),
      ]);
      await store.recovery.recoverBlock(historyBlock(199), [
        historyEvent(157, 'bitcoinUtxos', 'UtxoVerified', {
          utxoId: 7,
          satoshisReceived: 7_000n,
        }),
      ]);
      await store.recovery.recoverBlock(historyBlock(200), [
        historyEvent(159, 'bitcoinLocks', 'BitcoinUtxoCosignRequested', {
          lockId: 7,
          vaultId: 1,
          releaseNumber: 1,
        }),
      ]);
      await store.recovery.recoverBlock(historyBlock(201), [
        historyEvent(159, 'bitcoinLocks', 'BitcoinUtxoCosigned', {
          lockId: 7,
          vaultId: 1,
          releaseNumber: 1,
          signatures: ['0x01', '0x03'],
        }),
      ]);
      if (pendingRepair) {
        await publishRecoveredHistory(store, 201);
        expect(store.releases.getById('lock:7:1')).toBe(savedRelease);
        const repairedInput = store.utxoTracking.getUtxoRecord(7, `0x${'14'.repeat(32)}`, 0)!;
        expect(savedRelease?.inputUtxoIds).toEqual([savedInput.id, repairedInput.id]);
        expect(repairedInput).toBe(reconciledInput);
        expect(repairedInput.activeReleaseId).toBe('lock:7:1');
        const inputs = (await db.bitcoinUtxosTable.fetchByLockId(7)).filter(input =>
          savedRelease!.inputUtxoIds.includes(input.id),
        );
        expect(inputs).toHaveLength(2);
        expect(inputs.every(input => input.activeReleaseId === 'lock:7:1')).toBe(true);

        const restarted = createStore({
          db,
          walletKeys: { defaultArgonAddress: accountId } as WalletKeys,
          blockWatch: {
            getFinalizedApi: async () => ({ query: { bitcoinLocks: { locksById: async () => null } } }),
          } as unknown as BlockWatch,
        });
        const restartedLock = (await db.bitcoinLocksTable.getByLockId(7))!;
        restarted.data.locksByLockId[7] = restartedLock;
        restarted.utxoTracking.load(await db.bitcoinUtxosTable.fetchAll());
        await restarted.releases.load();
        const release = restarted.releases.getActiveForLock(restartedLock)!;
        expect(restarted.releases.getInputUtxos(release).every(input => input.activeReleaseId === release.id)).toBe(
          true,
        );
        vi.spyOn(BitcoinHistory, 'getHistoricalBitcoinLockDetails').mockResolvedValueOnce(
          createCurrentLock({
            ownerAccount: accountId,
            fundedSatoshis: 6_900n,
            securitizedSatoshis: 6_900n,
            fundingUtxos: [{ utxoRef: { txid: `0x${'22'.repeat(32)}`, vout: 1 }, satoshis: 6_900n }],
          }),
        );
        getBitcoinLock.mockResolvedValueOnce(undefined);
        await restarted.releases.completeLockReleaseFromArgon(
          restartedLock,
          release,
          historyBlock(202),
          api as never,
          historyEvent(159, 'bitcoinLocks', 'BitcoinSpentAfterRelease', {
            lockId: 7,
            vaultId: 1,
            releaseNumber: 1,
            bitcoinHeight: 600,
          }),
        );
        expect(release.status).toBe(BitcoinReleaseStatus.Complete);
        expect(restartedLock).toMatchObject({ fundedSatoshis: 6_900n, activeReleaseId: undefined });
        expect(
          restarted.releases.getInputUtxos(release).every(input => input.spendStatus === BitcoinUtxoSpendStatus.Spent),
        ).toBe(true);
        expect((await db.bitcoinReleasesTable.getById(release.id))?.status).toBe(BitcoinReleaseStatus.Complete);
        vi.mocked(BitcoinHistory.getHistoricalBitcoinReleaseRequest).mockReset();
        vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockReset();
        vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockReset();
        return;
      }
      await store.recovery.recoverBlock(historyBlock(202), [
        historyEvent(159, 'bitcoinLocks', 'BitcoinSpentAfterRelease', {
          lockId: 7,
          vaultId: 1,
          releaseNumber: 1,
          bitcoinHeight: 600,
        }),
      ]);
      await store.recovery.recoverBlock(historyBlock(203), [
        historyEvent(159, 'bitcoinLocks', 'BitcoinUtxoCosignRequested', {
          lockId: 7,
          vaultId: 1,
          releaseNumber: 2,
        }),
      ]);
      await store.recovery.recoverBlock(historyBlock(204), [
        historyEvent(159, 'bitcoinLocks', 'BitcoinUtxoCosigned', {
          lockId: 7,
          vaultId: 1,
          releaseNumber: 2,
          signatures: ['0x02'],
        }),
      ]);
      await store.recovery.recoverBlock(historyBlock(205), [
        historyEvent(159, 'bitcoinLocks', 'BitcoinSpentAfterRelease', {
          lockId: 7,
          vaultId: 1,
          releaseNumber: 2,
          bitcoinHeight: 601,
        }),
        ...(expires
          ? [
              historyEvent(159, 'bitcoinLocks', 'BitcoinLockTerminated', {
                lockId: 7,
                vaultId: 1,
                wasUtxoSpent: false,
                burnedArgons: 0n,
              }),
            ]
          : []),
      ]);
      expect(store.getLockById(7)).toBe(record);
      expect(record).toMatchObject({ fundedSatoshis: 4_800n, fundingUtxoIds: [currentChange!.id] });
      expect(record.removalReason).toBeUndefined();
      await publishRecoveredHistory(store, 205);
      expect(record.removalReason).toBe(expires ? 'expired' : undefined);
      expect(store.getActiveLocks().some(lock => lock.lockId === 7)).toBe(!expires);

      const retainedLock = await db.bitcoinLocksTable.getByLockId(7);
      expect(retainedLock).toMatchObject({
        status: expires ? BitcoinLockStatus.Releasing : BitcoinLockStatus.LockFunded,
        fundedSatoshis: 4_800n,
        securitizedSatoshis: 4_800n,
        activeReleaseId: undefined,
      });
      expect(retainedLock?.removalReason).toBe(expires ? 'expired' : undefined);
      if (!expires) {
        expect(await db.bitcoinUtxosTable.getByLockOutpoint(7, sameBlockDeposit.utxoRef.txid, 0)).toMatchObject({
          satoshis: 200n,
          status: BitcoinUtxoStatus.FundingUtxo,
          spendStatus: BitcoinUtxoSpendStatus.Unspent,
          createdByReleaseId: undefined,
        });
      }
      expect(store.releases.getById('lock:7:1')).toBe(savedRelease);
      expect(savedRelease?.inputUtxoIds).toHaveLength(2);
      expect(store.utxoTracking.getUtxoRecordById(savedInput.id)).toBe(savedInput);
      expect(savedInput).toMatchObject({ spendStatus: BitcoinUtxoSpendStatus.Spent, activeReleaseId: undefined });
      expect(record.activeReleaseId).toBeUndefined();
      expect((await db.bitcoinUtxosTable.fetchByLockId(7)).filter(utxo => utxo.activeReleaseId)).toEqual([]);
      expect(store.utxoTracking.getUtxosForLock(7).filter(utxo => utxo.activeReleaseId)).toEqual([]);
      expect(await db.bitcoinReleasesTable.fetchAll()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'lock:7:1', releaseNumber: 1, status: BitcoinReleaseStatus.Complete }),
          expect.objectContaining({ id: 'lock:7:2', releaseNumber: 2, status: BitcoinReleaseStatus.Complete }),
        ]),
      );
      expect(await db.bitcoinUtxosTable.fetchAll()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            txid: `0x${'11'.repeat(32)}`,
            spendStatus: BitcoinUtxoSpendStatus.Spent,
            spentByReleaseId: 'lock:7:1',
          }),
          expect.objectContaining({
            txid: `0x${'14'.repeat(32)}`,
            spendStatus: BitcoinUtxoSpendStatus.Spent,
            spentByReleaseId: 'lock:7:1',
          }),
          expect.objectContaining({
            txid: `0x${'22'.repeat(32)}`,
            spendStatus: BitcoinUtxoSpendStatus.Spent,
            spentByReleaseId: 'lock:7:2',
          }),
          expect.objectContaining({
            txid: `0x${'33'.repeat(32)}`,
            satoshis: 4_800n,
            spendStatus: BitcoinUtxoSpendStatus.Unspent,
            createdByReleaseId: 'lock:7:2',
          }),
        ]),
      );
      const restarted = createStore({ db });
      restarted.utxoTracking.load(await db.bitcoinUtxosTable.fetchAll());
      await restarted.releases.load();
      const firstRelease = restarted.releases.getById('lock:7:1')!;
      const secondRelease = restarted.releases.getById('lock:7:2')!;
      expect(restarted.releases.getInputUtxos(firstRelease).map(utxo => utxo.txid)).toEqual([
        `0x${'11'.repeat(32)}`,
        `0x${'14'.repeat(32)}`,
      ]);
      expect(firstRelease.vaultSignatures).toEqual([hexToU8a('0x01'), hexToU8a('0x03')]);
      expect(restarted.releases.getInputUtxos(secondRelease).map(utxo => utxo.txid)).toEqual([`0x${'22'.repeat(32)}`]);

      const persistedReleases = await db.bitcoinReleasesTable.fetchAll();
      vi.mocked(BitcoinHistory.getHistoricalBitcoinReleaseRequest).mockResolvedValueOnce({
        releaseNumber: 2,
        toScriptPubkey: '0x0014',
        bitcoinNetworkFee: 100n,
        destinationSatoshis: 2_000n,
        changeSatoshis: 4_800n,
        cosignDueFrame: 11,
        expectedTransactionId: `0x${'33'.repeat(32)}`,
        securitizationAtRisk: 2_100n,
      });
      vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos).mockResolvedValueOnce([]);
      await store.recovery.beginHistoryReplay({ lockScope: 'all' });
      await expect(
        store.recovery.recoverBlock(historyBlock(203), [
          historyEvent(159, 'bitcoinLocks', 'BitcoinUtxoCosignRequested', {
            lockId: 7,
            vaultId: 1,
            releaseNumber: 2,
          }),
        ]),
      ).rejects.toThrow('release funding is unavailable');
      await store.recovery.cancelHistoryReplay();
      expect(await db.bitcoinReleasesTable.fetchAll()).toEqual(persistedReleases);
      expect(store.getLockById(7)).toMatchObject({ fundedSatoshis: 4_800n, fundingUtxoIds: [currentChange!.id] });
    },
  );

  it.each([
    ['active', 198],
    ['closed', 198],
    ['active', 0],
  ] as const)('keeps migrated Fission allocation (%s, %i)', async (lifecycle, createdAtArgonBlock) => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
    const legacyLock = {
      ...createHistoricalLock({ accountId, liquidityPromised: 1_000n }),
      createdAtArgonBlock,
      securitizedSatoshis: 7_000n,
      fundedSatoshis: 7_000n,
    };
    const pricePerBtc = convertBitcoinTargetValueToPricePerBtc(legacyLock.lockedTargetPrice, 7_000n);
    const retainedSatoshis = lifecycle === 'active' ? 9_000n : 5_000n;
    const appliedBasis = {
      securitizedSatoshis: lifecycle === 'active' ? 8_000n : 5_000n,
      microgonsAtTargetPerBtc: pricePerBtc * 2n,
      securitizationCoverageMicrogons: 2_000n,
      securitizationTick: lifecycle === 'active' ? 200 : 204,
    };
    const current = new BitcoinFission({
      ownerAccount: accountId,
      fissionId: 7,
      liquidId: 7,
      lockId: 7,
      satoshis: 7_000n,
      liquidityPromised: 1_000n,
      microgonsAtTargetPerBtc: pricePerBtc,
      createdAtArgonBlock,
      lastUpdatedArgonBlock: createdAtArgonBlock,
      ratchetNumber: 0,
    });
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: {
          fissionByOwnerAndId: {
            entries: async () => (lifecycle === 'active' ? [[{ args: [accountId, 7] }, current]] : []),
          },
        },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: { multi: async () => [] },
        },
      },
    } as unknown as ArgonClient;
    const fissions = new BitcoinFissions(Promise.resolve(db), accountId);
    await fissions.refreshCurrent(client);
    await fissions.recovery.beginHistoryReplay({ replace: true });
    const walletKeys = { defaultArgonAddress: accountId } as WalletKeys;
    const store = createStore({
      db,
      walletKeys,
      blockWatch: {
        getApi: async () => ({ query: { ticks: { currentTick: async () => 202 } } }),
      } as unknown as BlockWatch,
    });
    const getHistoricalLock = vi
      .mocked(BitcoinHistory.getHistoricalBitcoinLock)
      .mockReset()
      .mockResolvedValueOnce(legacyLock)
      .mockResolvedValueOnce(legacyLock);
    if (lifecycle === 'active') {
      getHistoricalLock
        .mockResolvedValueOnce({
          ...legacyLock,
          ...appliedBasis,
          fundedSatoshis: 10_000n,
          liquidityPromised: 0n,
          lockedTargetPrice: appliedBasis.microgonsAtTargetPerBtc,
        })
        .mockResolvedValueOnce({
          ...legacyLock,
          ...appliedBasis,
          fundedSatoshis: retainedSatoshis,
          liquidityPromised: 0n,
          lockedTargetPrice: appliedBasis.microgonsAtTargetPerBtc,
        });
    } else {
      getHistoricalLock
        .mockResolvedValueOnce({
          ...legacyLock,
          securitizedSatoshis: retainedSatoshis,
          fundedSatoshis: retainedSatoshis,
          liquidityPromised: 0n,
          lockedTargetPrice: pricePerBtc,
          microgonsAtTargetPerBtc: pricePerBtc,
          securitizationCoverageMicrogons: 1_000n,
          securitizationTick: 199,
        })
        .mockResolvedValueOnce({
          ...legacyLock,
          ...appliedBasis,
          fundedSatoshis: retainedSatoshis,
          liquidityPromised: 0n,
          lockedTargetPrice: appliedBasis.microgonsAtTargetPerBtc,
        });
    }
    vi.mocked(BitcoinHistory.getHistoricalBitcoinFundingUtxos)
      .mockReset()
      .mockResolvedValueOnce([{ utxoRef: { txid: `0x${'11'.repeat(32)}`, vout: 0 }, satoshis: 7_000n }])
      .mockResolvedValueOnce([
        { utxoRef: { txid: `0x${'11'.repeat(32)}`, vout: 0 }, satoshis: 7_000n },
        ...(lifecycle === 'active' ? [{ utxoRef: { txid: `0x${'14'.repeat(32)}`, vout: 0 }, satoshis: 3_000n }] : []),
      ])
      .mockResolvedValueOnce([{ utxoRef: { txid: `0x${'22'.repeat(32)}`, vout: 1 }, satoshis: retainedSatoshis }]);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinReleaseRequest)
      .mockReset()
      .mockResolvedValueOnce({
        releaseNumber: 1,
        toScriptPubkey: '0x0014',
        bitcoinNetworkFee: 100n,
        destinationSatoshis: lifecycle === 'active' ? 900n : 1_900n,
        changeSatoshis: retainedSatoshis,
        cosignDueFrame: 10,
        expectedTransactionId: `0x${'22'.repeat(32)}`,
        securitizationAtRisk: 0n,
      });
    vi.mocked(BitcoinHistory.getHistoricalBitcoinPendingMints).mockReset().mockResolvedValue([]);
    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock(historyBlock(198), [
      historyEvent(157, 'bitcoinLocks', 'BitcoinLockCreated', {
        utxoId: 7,
        vaultId: 1,
        liquidityPromised: 1_000n,
        securitization: 7_000n,
        lockedTargetPrice: 1_000n,
        accountId,
        securityFee: 20n,
      }),
    ]);
    await store.recovery.recoverBlock(historyBlock(199), [
      historyEvent(157, 'bitcoinUtxos', 'UtxoVerified', { utxoId: 7, satoshisReceived: 7_000n }),
      historyEvent(157, 'mint', 'BitcoinMint', {
        accountId,
        utxoId: 7,
        amount: lifecycle === 'active' ? 900n : 1_000n,
      }),
    ]);
    const resecuritizationEvents = [
      historyEvent(159, 'bitcoinLocks', 'BitcoinLockResecuritized', {
        lockId: 7,
        vaultId: 1,
        securitizationBasis: { satoshis: 8_000n, microgonsAtTargetPerBtc: pricePerBtc * 2n },
        accountId,
      }),
      historyEvent(159, 'mint', 'BitcoinMint', { accountId, fissionId: 7, lockId: 7, amount: 100n }),
    ];
    let eventsAtMigration = resecuritizationEvents;
    if (lifecycle === 'closed') {
      eventsAtMigration = [
        historyEvent(159, 'bitcoinFissions', 'FissionClosed', {
          accountId,
          fissionId: 7,
          redemptionAmount: 1_000n,
        }),
      ];
    }
    await store.recovery.recoverBlock(historyBlock(200), eventsAtMigration);
    await fissions.recovery.recoverBlock(historyBlock(200), eventsAtMigration);
    await store.recovery.recoverBlock(historyBlock(201), [
      historyEvent(159, 'bitcoinLocks', 'BitcoinUtxoCosignRequested', { lockId: 7, vaultId: 1, releaseNumber: 1 }),
    ]);
    await store.recovery.recoverBlock(historyBlock(202), [
      historyEvent(159, 'bitcoinLocks', 'BitcoinUtxoCosigned', {
        lockId: 7,
        vaultId: 1,
        releaseNumber: 1,
        signatures: lifecycle === 'active' ? ['0x01', '0x03'] : ['0x01'],
      }),
    ]);
    await store.recovery.recoverBlock(historyBlock(203), [
      historyEvent(159, 'bitcoinLocks', 'BitcoinSpentAfterRelease', {
        lockId: 7,
        vaultId: 1,
        releaseNumber: 1,
        bitcoinHeight: 600,
      }),
    ]);
    if (lifecycle === 'closed') {
      await store.recovery.recoverBlock(historyBlock(204), [
        historyEvent(159, 'bitcoinLocks', 'BitcoinLockResecuritized', {
          lockId: 7,
          vaultId: 1,
          accountId,
          securitizationBasis: {
            satoshis: retainedSatoshis,
            microgonsAtTargetPerBtc: appliedBasis.microgonsAtTargetPerBtc,
          },
        }),
      ]);
    }
    await publishBitcoinHistoryReplay({
      bitcoinLocks: store,
      bitcoinFissions: fissions,
      asOfBlock: lifecycle === 'active' ? 203 : 204,
    });
    const [saved] = await db.bitcoinFissionsTable.fetchAll(accountId);
    expect(saved).toMatchObject({
      origin: 'lock-migration',
      createdAtArgonBlock,
      satoshis: 7_000n,
      liquidityPromised: 1_000n,
      microgonsAtTargetPerBtc: pricePerBtc,
      lastUpdatedArgonBlock: lifecycle === 'active' ? createdAtArgonBlock : 200,
    });
    expect(saved.closedAtArgonBlock).toBe(lifecycle === 'active' ? undefined : 200);
    expect(fissions.getRecords()[0]).toMatchObject({
      satoshis: 7_000n,
      liquidityPromised: 1_000n,
      microgonsAtTargetPerBtc: pricePerBtc,
    });
    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
      ...appliedBasis,
      createdAtArgonBlock: 198,
      fundedSatoshis: retainedSatoshis,
      activeReleaseId: undefined,
    });
    expect(store.getLockById(7)).toMatchObject(appliedBasis);
    expect(store.getLockById(7)).not.toHaveProperty('migratedFissionSatoshis');
    expect(await db.bitcoinReleasesTable.getById('lock:7:1')).toMatchObject({
      status: BitcoinReleaseStatus.Complete,
    });
    expect(await db.bitcoinUtxosTable.fetchByLockId(7)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ txid: `0x${'11'.repeat(32)}`, spendStatus: BitcoinUtxoSpendStatus.Spent }),
        expect.objectContaining({
          txid: `0x${'22'.repeat(32)}`,
          satoshis: retainedSatoshis,
          spendStatus: BitcoinUtxoSpendStatus.Unspent,
        }),
      ]),
    );
    if (lifecycle === 'active') {
      expect(await db.bitcoinUtxosTable.getByLockOutpoint(7, `0x${'14'.repeat(32)}`, 0)).toMatchObject({
        spendStatus: BitcoinUtxoSpendStatus.Spent,
      });
    }
    const restarted = new BitcoinFissions(Promise.resolve(db), accountId, {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch);
    await restarted.load();
    expect(restarted.getRecords()[0].ratchets).toEqual(saved.ratchets);
    if (lifecycle === 'active') {
      expect(restarted.getLiquids()[0]).toMatchObject({ liquidityPromised: 1_000n, satoshis: 7_000n });
    } else {
      expect(restarted.getLiquids()[0]).toMatchObject({
        liquidityPromised: 0n,
        satoshis: 0n,
        originalSatoshis: 7_000n,
      });
      expect(restarted.getRecords()[0].liquidityPromised).toBe(1_000n);
    }
    const restartedStore = createStore({
      db,
      walletKeys,
      blockWatch: { getApi: async () => ({}) } as unknown as BlockWatch,
    });
    const persistedLock = (await db.bitcoinLocksTable.getByLockId(7))!;
    restartedStore.data.locksByLockId[7] = persistedLock;
    await restartedStore.recovery.beginHistoryReplay({ lockScope: 'encountered' });
    await restarted.recovery.beginHistoryReplay({ replace: true });
    const flexibilityEvents = [
      historyEvent(159, 'bitcoinLocks', 'BitcoinLockFlexibleChanged', { lockId: 7, vaultId: 1, isFlexible: true }),
    ];
    await restartedStore.recovery.recoverBlock(historyBlock(205), flexibilityEvents);
    await restarted.recovery.recoverBlock(historyBlock(205), flexibilityEvents);
    await publishBitcoinHistoryReplay({ bitcoinLocks: restartedStore, bitcoinFissions: restarted, asOfBlock: 205 });
    expect(await db.bitcoinFissionsTable.fetchAll(accountId)).toEqual([
      expect.objectContaining({
        satoshis: 7_000n,
        liquidityPromised: 1_000n,
        microgonsAtTargetPerBtc: pricePerBtc,
        ratchets: saved.ratchets,
      }),
    ]);
    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject(appliedBasis);
    await db.close();
  });

  it.each([180, 174])('repairs a retired Lock basis only within replay coverage (through %i)', async asOfBlock => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
    const createdLock = {
      ...createHistoricalLock({ accountId, liquidityPromised: 0n }),
      securityFees: 100n,
      couponFeesPaid: 0n,
      microgonsAtTargetPerBtc: 1_000n,
      securitizationCoverageMicrogons: 1_000n,
      securitizationTick: 500,
    };
    const resecuritizedLock = {
      ...createdLock,
      securitizedSatoshis: 8_000n,
      microgonsAtTargetPerBtc: 1_200n,
      securitizationCoverageMicrogons: 1_200n,
      securitizationTick: 550,
      securityFees: 130n,
      couponFeesPaid: 10n,
    };
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'securitization-term-history',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const record = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: createCurrentLock({
        ...BitcoinHistory.toBitcoinLockDetails(createdLock),
        securitizationCoverageMicrogons: 1_000n,
      }),
    });
    record.status = BitcoinLockStatus.LockFunded;
    if (asOfBlock === 180) {
      record.status = BitcoinLockStatus.Released;
      record.removalReason = 'spent';
      record.removalBlockNumber = 180;
    }
    await db.bitcoinLocksTable.saveRecoveredHistory(record);
    const store = createStore({
      db,
      blockWatch: { getApi: vi.fn(async () => ({})) } as unknown as BlockWatch,
      walletKeys: { defaultArgonAddress: accountId } as WalletKeys,
    });
    store.data.locksByLockId[7] = record;
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock)
      .mockResolvedValueOnce(createdLock)
      .mockResolvedValueOnce(resecuritizedLock);

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    if (asOfBlock < 180) {
      // Live resecuritization and retirement finish after the replay target is captured.
      // The replacement quantity changes while retaining the same oracle price tick.
      await db.bitcoinLocksTable.updateFromCurrentLock(
        record,
        createCurrentLock({
          ...BitcoinHistory.toBitcoinLockDetails(createdLock),
          securitizedSatoshis: 9_000n,
          microgonsAtTargetPerBtc: 1_200n,
          securitizationCoverageMicrogons: 1_350n,
          securitizationTick: 550,
        }),
      );
      record.status = BitcoinLockStatus.Released;
      record.removalReason = 'spent';
      record.removalBlockNumber = 180;
      await db.bitcoinLocksTable.saveRecoveredHistory(record);
    }
    await store.recovery.recoverBlock({ ...historyBlock(159), tick: 500 }, [
      historyEvent(159, 'balances', 'TransferAndHold', {
        source: accountId,
        dest: `0x${'22'.repeat(32)}`,
        transferred: 100n,
        reason: { Vaults: 'PendingCollect' },
      }),
      historyEvent(159, 'bitcoinLocks', 'BitcoinLockCreated', {
        lockId: 7,
        vaultId: 1,
        securitizationBasis: { satoshis: 10_000n, microgonsAtTargetPerBtc: 1_000n },
        collateralRequired: 2_000n,
        accountId,
        securityFee: 100n,
      }),
    ]);
    await store.recovery.recoverBlock({ ...historyBlock(170), tick: 550 }, [
      historyEvent(159, 'balances', 'TransferAndHold', {
        source: accountId,
        dest: `0x${'22'.repeat(32)}`,
        transferred: 20n,
        reason: { Vaults: 'PendingCollect' },
      }),
      historyEvent(159, 'bitcoinLocks', 'BitcoinLockResecuritized', {
        lockId: 7,
        vaultId: 1,
        securitizationBasis: { satoshis: 8_000n, microgonsAtTargetPerBtc: 1_200n },
        accountId,
      }),
    ]);
    if (asOfBlock === 180) {
      await store.recovery.recoverBlock({ ...historyBlock(180), tick: 600 }, [
        historyEvent(159, 'bitcoinLocks', 'BitcoinLockTerminated', {
          lockId: 7,
          vaultId: 1,
          wasUtxoSpent: true,
          burnedArgons: 0n,
        }),
      ]);
    }
    await publishRecoveredHistory(store, asOfBlock);

    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
      securityFees: 100n,
      couponFeesPaid: 0n,
    });
    const appliedBasis = {
      securitizedSatoshis: asOfBlock === 180 ? 8_000n : 9_000n,
      microgonsAtTargetPerBtc: 1_200n,
      securitizationCoverageMicrogons: asOfBlock === 180 ? 1_200n : 1_350n,
      securitizationTick: 550,
    };
    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject(appliedBasis);
    expect(record).toMatchObject(appliedBasis);
    expect((await db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(accountId))?.terms).toEqual([
      expect.objectContaining({
        origin: 'created',
        startTick: 500,
        endTick: 550,
        endReason: 'resecuritized',
        securitizedSatoshis: 10_000n,
        cumulativeNetSecurityFee: 100n,
        addedNetSecurityFee: 100n,
      }),
      expect.objectContaining({
        origin: 'resecuritized',
        startTick: 550,
        ...(asOfBlock === 180 ? { endTick: 600, endReason: 'released' } : {}),
        securitizedSatoshis: 8_000n,
        securitizationCoverageMicrogons: 1_200n,
        cumulativeNetSecurityFee: 120n,
        addedNetSecurityFee: 20n,
      }),
    ]);
    await db.close();
  });

  it('preserves the chain-recorded coupon while replaying Lock creation', async () => {
    const db = await createTestDb();
    const accountId = encodeAddress(new Uint8Array(32).fill(0x33));
    const chainLock = {
      ...createHistoricalLock({ accountId, liquidityPromised: 0n }),
      securityFees: 3_000_000n,
      couponFeesPaid: 1_000_000n,
    };
    chainLock.ownerPubkey = `0x${chainLock.ownerPubkey}`;
    await db.transactionsTable.insert({
      extrinsicHash: `0x${'11'.repeat(32)}`,
      extrinsicMethodJson: { section: 'bitcoinLocks', method: 'initialize' },
      extrinsicType: ExtrinsicType.BitcoinRequestLock,
      metadataJson: {
        bitcoin: {
          uuid: 'partial-security-fee-coupon',
          vaultId: 1,
          satoshis: 10_000n,
          hdPath: "m/84'/0'/0'/3",
          lockedTargetPrice: chainLock.lockedTargetPrice,
          liquidityPromised: 0n,
          securityFee: 3_000_000n,
        },
      },
      accountAddress: accountId,
      submittedAtBlockHeight: 158,
      submittedAtTime: new Date('2026-01-01T00:00:00Z'),
      txNonce: 1,
    });
    const store = createStore({
      db,
      blockWatch: { getApi: vi.fn(async () => ({})) } as unknown as BlockWatch,
      walletKeys: { defaultArgonAddress: accountId } as WalletKeys,
    });
    vi.spyOn(store, 'getDerivedPubkey').mockResolvedValue({
      address: 'tb1qhistory',
      hdIndex: 3,
      hdPath: "m/84'/0'/0'/3",
      ownerBitcoinPubkey: hexToU8a(`02${'33'.repeat(32)}`),
    } as Awaited<ReturnType<BitcoinLocks['getDerivedPubkey']>>);
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock).mockResolvedValue(chainLock);

    await store.recovery.beginHistoryReplay({ lockScope: 'all' });
    await store.recovery.recoverBlock({ ...historyBlock(159), tick: 500 }, [
      historyEvent(159, 'bitcoinLocks', 'BitcoinLockCreated', {
        lockId: 7,
        vaultId: 1,
        securitizationBasis: { satoshis: 10_000n, microgonsAtTargetPerBtc: 1_000n },
        collateralRequired: 2_000n,
        accountId,
        securityFee: 3_000_000n,
      }),
    ]);
    await publishRecoveredHistory(store);

    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({
      securityFees: 3_000_000n,
      couponFeesPaid: 1_000_000n,
    });
  });

  it('reconstructs legacy operator securitization coupons from event-time vault ownership', async () => {
    const db = await createTestDb();
    const operatorAccount = encodeAddress(new Uint8Array(32).fill(0x44));
    const createdLock = {
      ...createHistoricalLock({ accountId: operatorAccount, liquidityPromised: 100n }),
      securityFees: 4n,
      couponFeesPaid: 0n,
    };
    const increasedLock = {
      ...createdLock,
      securityFees: 7n,
    };
    const ratchetedLock = {
      ...increasedLock,
      lockedTargetPrice: 1_200n,
      liquidityPromised: 130n,
      securityFees: 10n,
      // Older storage did not preserve the operator exemption as a coupon.
      couponFeesPaid: 0n,
    };
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'operator-ratchet-coupon',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const record = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: createCurrentLock(BitcoinHistory.toBitcoinLockDetails(ratchetedLock)),
    });
    record.status = BitcoinLockStatus.LockFunded;
    await db.bitcoinLocksTable.saveRecoveredHistory(record);
    const archiveApi = {
      runtimeVersion: { specVersion: { toNumber: () => 157 } },
      query: {
        bitcoinUtxos: { confirmedBitcoinBlockTip: async () => ({ blockHeight: 500n }) },
        vaults: {
          vaultsById: async () => ({ operatorAccountId: { toString: () => 'historical-operator' } }),
        },
      },
    };
    const store = createStore({
      db,
      blockWatch: { getApi: vi.fn(async () => archiveApi) } as unknown as BlockWatch,
      walletKeys: { defaultArgonAddress: operatorAccount } as WalletKeys,
    });
    store.data.locksByLockId[7] = record;
    vi.mocked(BitcoinHistory.getHistoricalBitcoinLock)
      .mockResolvedValueOnce(createdLock)
      .mockResolvedValueOnce(increasedLock)
      .mockResolvedValueOnce(ratchetedLock);

    await store.recovery.beginHistoryReplay({ lockScope: 'all', ownedVaultId: 1 });
    await store.recovery.recoverBlock({ ...historyBlock(157), tick: 500 }, [
      historyEvent(157, 'vaults', 'FundsLocked', {
        vaultId: 1,
        locker: operatorAccount,
        liquidityPromised: 100n,
        isRatchet: false,
        feeRevenue: 4n,
        didUseFeeCoupon: false,
      }),
      historyEvent(157, 'bitcoinLocks', 'BitcoinLockCreated', {
        utxoId: 7,
        vaultId: 1,
        liquidityPromised: 100n,
        securitization: 1_000n,
        lockedTargetPrice: createdLock.lockedTargetPrice,
        accountId: operatorAccount,
        securityFee: 0n,
      }),
      historyEvent(157, 'transactionPayment', 'TransactionFeePaid', {
        who: operatorAccount,
        actualFee: 5n,
        tip: 0n,
      }),
    ]);
    await store.recovery.recoverBlock({ ...historyBlock(158), tick: 505 }, [
      historyEvent(158, 'bitcoinLocks', 'SecuritizationIncreased', {
        utxoId: 7,
        vaultId: 1,
        newSatoshis: increasedLock.securitizedSatoshis,
        accountId: operatorAccount,
      }),
    ]);
    await store.recovery.recoverBlock({ ...historyBlock(157), blockNumber: 160, tick: 510 }, [
      historyEvent(157, 'vaults', 'FundsLocked', {
        vaultId: 1,
        locker: operatorAccount,
        liquidityPromised: 130n,
        isRatchet: true,
        feeRevenue: 3n,
        didUseFeeCoupon: false,
      }),
      historyEvent(157, 'bitcoinLocks', 'BitcoinLockRatcheted', {
        utxoId: 7,
        vaultId: 1,
        liquidityPromised: 130n,
        oldTargetPrice: createdLock.lockedTargetPrice,
        securityFee: 3n,
        newTargetPrice: ratchetedLock.lockedTargetPrice,
        amountBurned: 0n,
        accountId: operatorAccount,
      }),
      historyEvent(157, 'transactionPayment', 'TransactionFeePaid', {
        who: operatorAccount,
        actualFee: 7n,
        tip: 0n,
      }),
    ]);
    const fissions = new BitcoinFissions(Promise.resolve(db), operatorAccount);
    await fissions.recovery.beginHistoryReplay({ replace: true });
    await publishBitcoinHistoryReplay({
      bitcoinLocks: store,
      bitcoinFissions: fissions,
      asOfBlock: 160,
    });

    expect(await db.bitcoinLocksTable.getByLockId(7)).toMatchObject({ securityFees: 10n, couponFeesPaid: 0n });
    const terms = (await db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(operatorAccount))?.terms;
    expect(terms).toEqual([expect.objectContaining({ cumulativeNetSecurityFee: 0n, addedNetSecurityFee: 0n })]);
    expect(terms?.[0].securitizationCoverageMicrogons).toBeUndefined();
    expect(await db.bitcoinFissionsTable.fetchAll(operatorAccount)).toEqual([
      expect.objectContaining({
        ratchets: [
          expect.objectContaining({ securityFee: 7n, securityFeeCoupon: 7n, txFee: 5n }),
          expect.objectContaining({ securityFee: 3n, securityFeeCoupon: 3n, txFee: 7n }),
        ],
      }),
    ]);
  });
});
