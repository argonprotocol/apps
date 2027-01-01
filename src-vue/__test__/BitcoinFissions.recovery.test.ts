import type { WalletKeys } from '../lib/WalletKeys.ts';
import BigNumber from 'bignumber.js';
import {
  BitcoinFission,
  type RuntimeSystemEventRecord,
  createDeferred,
  type ArgonClient,
  type BlockWatch,
  type IBitcoinFission,
  type IBlockHeaderInfo,
} from '@argonprotocol/apps-core';
import { hexToU8a, getOfflineRegistry } from '@argonprotocol/mainchain';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { Metadata } from '@polkadot/types';
import { decorateStorage } from '@polkadot/types/metadata/decorate';
import { describe, expect, it, vi } from 'vitest';
import * as Vue from 'vue';

import type { IBitcoinFissionRecord } from '../interfaces/IBitcoinFissionRecord.ts';
import type { IBitcoinLockSummary } from '../interfaces/IBitcoinLockSummary.ts';
import type { IBitcoinSecuritizationTerm } from '../interfaces/IBitcoinSecuritizationTerm.ts';
import { BitcoinFissions, createBitcoinLiquids } from '../lib/BitcoinFissions.ts';
import type { Db } from '../lib/Db.ts';
import { BitcoinFissionsTable } from '../lib/db/BitcoinFissionsTable.ts';
import { BitcoinLockStatus } from '../lib/db/BitcoinLocksTable.ts';
import { BitcoinFissionRecovery } from '../lib/recovery/BitcoinFissions.ts';
import { createBitcoinLiquidPositions } from '../lib/financials/BitcoinLocks.ts';
import type { TransactionInfo } from '../lib/TransactionInfo.ts';
import { toBitcoinLockDetails } from '../lib/recovery/BitcoinLockHistory.ts';
import {
  createHistoricalBitcoinLockRecord,
  type IHistoricalBitcoinLockRecord,
} from '../lib/recovery/BitcoinLockReplay.ts';
import { publishBitcoinHistoryReplay } from '../lib/recovery/index.ts';
import { createTestDb, createTestDbAtMigration } from './helpers/db.ts';
import {
  createCurrentLock,
  createHistoricalLock,
  createLock,
  createStore,
  historyBlock,
  historyEvent,
} from './helpers/bitcoin.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';

const ownerAccount = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

async function publishRecoveredFissions(
  db: Db,
  recovery: BitcoinFissionRecovery,
  migratedLocks: readonly IHistoricalBitcoinLockRecord[] = [],
  lockIdByHistoricalUtxoId: ReadonlyMap<number, number> = new Map(),
  publish?: (records: readonly IBitcoinFissionRecord[]) => Promise<void>,
): Promise<IBitcoinFissionRecord[]> {
  const { records, failuresByLockId } = await recovery.prepareHistoryReplay(migratedLocks, lockIdByHistoricalUtxoId);
  const merger = new BitcoinFissions(Promise.resolve(db), ownerAccount);
  const persisted = await db.transaction(async transaction => {
    const result: IBitcoinFissionRecord[] = [];
    for (const record of records)
      result.push(
        await merger.saveRecoveredRecord(
          transaction,
          record,
          record.closedAtArgonBlock ?? record.lastUpdatedArgonBlock,
        ),
      );
    return result;
  });
  await publish?.(persisted);
  await recovery.finishHistoryReplay();

  if (failuresByLockId.size) {
    throw new Error(
      [...failuresByLockId]
        .map(([lockId, message]) => `Bitcoin Fission history for lock ${lockId}: ${message}`)
        .join(' '),
    );
  }
  return persisted;
}

describe('Bitcoin Fission current state', () => {
  it('does not publish migrated Liquids until current state or recovered closure makes them coherent', async () => {
    const db = await createTestDb();
    const historical = {
      ...createFissionRecord({ fissionId: 7, liquidityPromised: 1_000n }),
      origin: 'lock-migration' as const,
    };
    const activeRecord = {
      ...createFissionRecord({ fissionId: 8, liquidityPromised: 1_400n }),
      origin: 'lock-migration' as const,
    };
    await db.bitcoinFissionsTable.replaceRecords([historical, activeRecord]);

    const active = new BitcoinFission({
      ...createCurrentFission(),
      fissionId: activeRecord.fissionId,
      liquidId: activeRecord.liquidId,
      lockId: activeRecord.lockId,
      liquidityPromised: activeRecord.liquidityPromised,
    });
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: {
          fissionByOwnerAndId: { entries: async () => [[{ args: [ownerAccount, active.fissionId] }, active]] },
        },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
        },
      },
    } as unknown as ArgonClient;
    const blockWatch = { subscriptionClient: client, start: async () => undefined } as unknown as BlockWatch;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);

    await fissions.load();

    expect(fissions.getAll()).toEqual([expect.objectContaining({ fissionId: active.fissionId })]);
    expect(fissions.getArchived()).toEqual([]);
    expect(fissions.getLiquids()).toEqual([expect.objectContaining({ liquidId: active.liquidId })]);

    const revisionBeforeRecovery = fissions.data.financialRevision;
    await fissions.publishRecoveredHistory([historical]);

    expect(fissions.getArchived()).toEqual([]);
    expect(fissions.getLiquids()).toEqual([expect.objectContaining({ liquidId: active.liquidId })]);
    expect(fissions.data.financialRevision).toBe(revisionBeforeRecovery);

    const recoveredHistorical = {
      ...historical,
      closedAtArgonBlock: 170,
      closedAtTick: 550,
      closedBlockHash: '0x170',
      closedBlockTime: new Date('2026-01-02T00:00:00Z'),
      closeReason: 'closed' as const,
      redemptionAmount: 900n,
    };
    await db.bitcoinFissionsTable.replaceRecords([recoveredHistorical, activeRecord]);
    await fissions.publishRecoveredHistory([recoveredHistorical]);

    expect(fissions.getArchived()).toEqual([
      expect.objectContaining({ fissionId: historical.fissionId, closedAtArgonBlock: 170 }),
    ]);
    expect(fissions.data.financialRevision).toBe(revisionBeforeRecovery + 1);
    expect(fissions.getLiquids()).toEqual([
      expect.objectContaining({
        liquidId: historical.liquidId,
        fissions: [expect.objectContaining({ closedAtArgonBlock: 170 })],
      }),
      expect.objectContaining({ liquidId: active.liquidId }),
    ]);

    const restarted = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
    await restarted.load();
    expect(restarted.getArchived()).toEqual([
      expect.objectContaining({ fissionId: historical.fissionId, closedAtArgonBlock: 170 }),
    ]);
    expect(restarted.getAll()).toEqual([expect.objectContaining({ fissionId: active.fissionId })]);
  });

  it('can retry a failed current-state load without losing the mounted state owner', async () => {
    const db = await createTestDb();
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
        },
      },
    } as unknown as ArgonClient;
    const transientError = new Error('archive unavailable');
    const start = vi.fn().mockRejectedValueOnce(transientError).mockResolvedValue(undefined);
    const blockWatch = { subscriptionClient: client, start } as unknown as BlockWatch;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
    fissions.data = Vue.reactive(fissions.data) as BitcoinFissions['data'];

    const observedReadiness: string[] = [];
    const stopWatching = Vue.watchEffect(() => {
      observedReadiness.push(fissions.data.readiness);
    });

    const firstAttempt = fissions.load();
    await expect(firstAttempt).rejects.toBe(transientError);
    await expect(fissions.currentLoadPromise).rejects.toBe(transientError);
    expect(fissions.data.readiness).toBe('error');
    expect(fissions.data.loadError).toBe(transientError);

    const retry = fissions.load();
    const concurrentRetry = fissions.load();
    expect(fissions.data.readiness).toBe('loading');
    await expect(Promise.all([retry, concurrentRetry])).resolves.toEqual([undefined, undefined]);
    await expect(fissions.currentLoadPromise).resolves.toBeUndefined();
    expect(fissions.data.readiness).toBe('ready');
    expect(fissions.data.loadError).toBeUndefined();
    expect(start).toHaveBeenCalledTimes(2);
    await Vue.nextTick();
    expect(observedReadiness).toEqual(['idle', 'loading', 'error', 'loading', 'ready']);
    stopWatching();
  });

  it('reassembles computed Liquids when their authoritative Fission state changes', async () => {
    const db = await createTestDb();
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    fissions.data = Vue.reactive(fissions.data) as BitcoinFissions['data'];
    fissions.data.fissionsById = { 11: new BitcoinFission(createCurrentFission()) };
    const liquids = Vue.computed(() => fissions.getLiquids());
    const initial = liquids.value[0];

    fissions.data.fissionsById = {
      11: new BitcoinFission({ ...createCurrentFission(), liquidityPromised: 1_800n, lastUpdatedArgonBlock: 161 }),
    };

    expect(liquids.value[0]).not.toBe(initial);
    expect(liquids.value[0].liquidityPromised).toBe(1_800n);
  });

  it('keeps consecutive current-state refreshes ordered when an older query resolves late', async () => {
    const db = await createTestDb();
    const initial = createCurrentFission();
    let releaseOlderQuery: VoidFunction = () => undefined;
    const olderQueryGate = new Promise<void>(resolve => {
      releaseOlderQuery = resolve;
    });
    const createClient = (current: IBitcoinFission, wait?: Promise<void>) =>
      ({
        consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
        query: {
          bitcoinFissions: {
            fissionByOwnerAndId: {
              entries: vi.fn(async () => {
                await wait;
                return [[{ args: [ownerAccount, current.fissionId] }, current]];
              }),
            },
          },
          mint: {
            pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
            pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
          },
        },
      }) as unknown as ArgonClient;
    const olderClient = createClient({ ...initial, ratchetNumber: 2, lastUpdatedArgonBlock: 170 }, olderQueryGate);
    const newerClient = createClient({ ...initial, ratchetNumber: 3, lastUpdatedArgonBlock: 171 });
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    fissions.data.readiness = 'ready';
    fissions.data.fissionsById = { [initial.fissionId]: new BitcoinFission(initial) };

    const olderRefresh = fissions.refreshCurrent(olderClient);
    const newerRefresh = fissions.refreshCurrent(newerClient);
    await Promise.resolve();
    await Promise.resolve();
    releaseOlderQuery();
    await Promise.all([olderRefresh, newerRefresh]);

    expect(fissions.getAll()).toEqual([expect.objectContaining({ ratchetNumber: 3, lastUpdatedArgonBlock: 171 })]);
    expect(fissions.data.financialRevision).toBe(2);
  });

  it('coalesces finalized refresh signals and applies the latest current state', async () => {
    const db = await createTestDb();
    const initial = createCurrentFission();
    let releaseFirstQuery: VoidFunction = () => undefined;
    const firstQueryGate = new Promise<void>(resolve => {
      releaseFirstQuery = resolve;
    });
    const createClient = (current: IBitcoinFission | undefined, wait?: Promise<void>) => {
      const entries = vi.fn(async () => {
        await wait;
        return current ? [[{ args: [ownerAccount, current.fissionId] }, current]] : [];
      });
      return {
        client: {
          consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
          query: {
            bitcoinFissions: { fissionByOwnerAndId: { entries } },
            mint: {
              pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
              pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
            },
          },
        } as unknown as ArgonClient,
        entries,
      };
    };
    const first = createClient({ ...initial, ratchetNumber: 2, lastUpdatedArgonBlock: 170 }, firstQueryGate);
    const superseded = createClient({ ...initial, ratchetNumber: 3, lastUpdatedArgonBlock: 171 });
    const latest = createClient(undefined);
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    fissions.data.readiness = 'ready';
    fissions.data.fissionsById = { [initial.fissionId]: new BitcoinFission(initial) };

    const firstRefresh = fissions.refreshCurrentCoalesced(first.client);
    const supersededRefresh = fissions.refreshCurrentCoalesced(superseded.client);
    const latestRefresh = fissions.refreshCurrentCoalesced(latest.client);
    releaseFirstQuery();
    await Promise.all([firstRefresh, supersededRefresh, latestRefresh]);

    expect(first.entries).toHaveBeenCalledOnce();
    expect(superseded.entries).not.toHaveBeenCalled();
    expect(latest.entries).toHaveBeenCalledOnce();
    expect(fissions.getAll()).toEqual([expect.objectContaining({ ratchetNumber: 2, lastUpdatedArgonBlock: 170 })]);
    expect(fissions.data.financialRevision).toBe(2);
  });

  it('keeps the last-known Fission until a finalized close fact archives it', async () => {
    const db = await createTestDb();
    const initial = createCurrentFission();
    let current: IBitcoinFission | undefined = {
      ...initial,
      ratchetNumber: 2,
      lastUpdatedArgonBlock: 170,
    };
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: {
          fissionByOwnerAndId: {
            entries: async () => (current ? [[{ args: [ownerAccount, current.fissionId] }, current]] : []),
          },
        },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
        },
      },
    } as unknown as ArgonClient;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    fissions.data.readiness = 'ready';
    const canonicalFission = new BitcoinFission(initial);
    fissions.data.fissionsById = { [initial.fissionId]: canonicalFission };

    await fissions.refreshCurrent(client);
    expect(fissions.getAll()[0]).toBe(canonicalFission);
    expect(fissions.getAll()).toEqual([expect.objectContaining({ ratchetNumber: 2, lastUpdatedArgonBlock: 170 })]);

    current = undefined;
    await fissions.refreshCurrent(client);
    expect(fissions.getAll()).toEqual([expect.objectContaining({ ratchetNumber: 2, lastUpdatedArgonBlock: 170 })]);
    expect(fissions.getArchived()).toEqual([]);
    expect(fissions.getRecords()).toEqual(fissions.getAll());
    expect(fissions.data.financialRevision).toBe(2);
  });

  it.each(['paid', 'initialization', 'unsigned-sync'] as const)(
    'archives a Fission from a finalized Lock-spent event (%s)',
    async producer => {
      const db = await createTestDb();
      const record = createFissionRecord({ fissionId: 11, liquidityPromised: 1_500n });
      record.ratchets[0].txFee = 11n;
      record.feeHistoryCompleteThroughBlock = record.lastUpdatedArgonBlock;
      await db.bitcoinFissionsTable.replaceRecords([record]);
      const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, {
        getApi: async () => ({
          query: {
            bitcoinFissions: {
              fissionByOwnerAndId: async () =>
                getOfflineRegistry().createType('Option<PalletBitcoinFissionsFission>', record),
            },
          },
        }),
      } as unknown as BlockWatch);
      fissions.data.readiness = 'ready';
      fissions.data.fissionsById = { 11: new BitcoinFission(record) };
      const block = { ...historyBlock(170), tick: 550 };
      const client = {
        consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
        query: {
          bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
          mint: {
            pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
            pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
          },
        },
      } as unknown as ArgonClient;

      const closure = historyEvent(159, 'bitcoinFissions', 'FissionClosedByLock', {
        accountId: ownerAccount,
        fissionId: 11,
        lockId: 11,
      });
      const closed =
        producer === 'initialization' ? { ...closure, phase: { type: 'Initialization' as const } } : closure;
      const events = [closed];
      if (producer === 'paid') {
        events.push(
          historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
            who: ownerAccount,
            actualFee: 7n,
            tip: 0n,
          }),
        );
      }
      const closeTxFee = producer === 'paid' ? 7n : 0n;
      await fissions.syncFinalizedBlock(block, events, client);

      expect(fissions.getAll()).toEqual([]);
      expect(fissions.getArchived()).toEqual([
        expect.objectContaining({
          fissionId: 11,
          closeReason: 'lock-spent',
          closeTxFee,
          feeHistoryCompleteThroughBlock: 170,
        }),
      ]);
      expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual([
        expect.objectContaining({
          fissionId: 11,
          closeReason: 'lock-spent',
          closeTxFee,
          feeHistoryCompleteThroughBlock: 170,
        }),
      ]);
      expect(fissions.getLiquids()[0]).toMatchObject({ historyTransactionFees: 11n, closeTransactionFees: closeTxFee });

      // Replaying the same closure must preserve the fee ledger, including across restart.
      const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount);
      await recovery.beginHistoryReplay();
      await recovery.recoverBlock(block, events);
      await publishRecoveredFissions(db, recovery);
      const restarted = new BitcoinFissions(Promise.resolve(db), ownerAccount, {
        subscriptionClient: client,
        start: async () => undefined,
      } as unknown as BlockWatch);
      await restarted.load();
      expect(restarted.getLiquids()[0]).toMatchObject({
        historyTransactionFees: 11n,
        closeTransactionFees: closeTxFee,
      });
      expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual([
        expect.objectContaining({ closeTxFee, feeHistoryCompleteThroughBlock: 170 }),
      ]);
      await fissions.shutdown();
      await restarted.shutdown();
      await db.close();
    },
  );

  it('selects active and archived Fissions from one canonical collection', async () => {
    const db = await createTestDb();
    const active = new BitcoinFission({ ...createCurrentFission(), fissionId: 7, liquidId: 7 });
    const archived = new BitcoinFission({
      ...createCurrentFission(),
      fissionId: 8,
      liquidId: 8,
      closedAtArgonBlock: 170,
      closeReason: 'closed',
    });
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    fissions.data.fissionsById = { 7: active, 8: archived };
    fissions.data.activeFissionIds.add(active.fissionId);

    expect(fissions.getAll()).toEqual([active]);
    expect(fissions.getArchived()).toEqual([archived]);
    expect(fissions.getRecords()).toEqual([active, archived]);
    expect('historyById' in fissions.data).toBe(false);
  });

  it('does not reactivate a stored Fission missing its close history after restart', async () => {
    const db = await createTestDb();
    const incomplete = createFissionRecord({ fissionId: 8, liquidityPromised: 1_400n });
    await db.bitcoinFissionsTable.replaceRecords([incomplete]);

    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
        },
      },
    } as unknown as ArgonClient;
    const blockWatch = {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);

    await fissions.load();

    expect(fissions.getAll()).toEqual([]);
    expect(fissions.getArchived()).toEqual([expect.objectContaining({ fissionId: incomplete.fissionId })]);
    const [stored] = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    expect(stored.fissionId).toBe(incomplete.fissionId);
    expect(stored.closedAtArgonBlock).toBeUndefined();
  });

  it('does not let a stale stored close override current active state', async () => {
    const db = await createTestDb();
    const current = createCurrentFission();
    const historical = { ...createFissionRecord(current), lockId: current.lockId, liquidId: current.liquidId };
    historical.closedAtArgonBlock = 170;
    historical.closedAtTick = 520;
    historical.closeReason = 'closed';
    historical.redemptionAmount = 900n;
    historical.closeTxFee = 7n;
    await db.bitcoinFissionsTable.replaceRecord(historical);
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: {
          fissionByOwnerAndId: {
            entries: async () => [[{ args: [ownerAccount, current.fissionId] }, current]],
          },
        },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
        },
      },
    } as unknown as ArgonClient;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch);

    await fissions.load();
    await fissions.refreshCurrent(client);

    const [liquid] = fissions.getLiquids();

    expect(fissions.getAll()).toEqual([expect.objectContaining({ fissionId: current.fissionId })]);
    expect(liquid.isClosed).toBe(false);
    expect(liquid.closeHistoryEntry).toBeUndefined();
  });

  it.each(['before finalization', 'during finalization'] as const)(
    'keeps a pending mint current after its Fission closes (%s)',
    async observationTiming => {
      const db = await createTestDb();
      const current = createCurrentFission();
      let isClosed = false;
      const record = createFissionRecord({
        fissionId: current.fissionId,
        liquidityPromised: current.liquidityPromised,
      });
      record.liquidId = current.liquidId;
      record.lockId = current.lockId;
      await db.bitcoinFissionsTable.replaceRecords([record]);
      const queueIndex = 3;
      let remainingAmount: bigint | undefined = 200n;
      const callbacks = new Map<number, (mint?: { remainingAmount: bigint; maxAmountPerFrame: bigint }) => void>();
      const pendingBitcoinMintsByIndex = Object.assign(
        async (index: bigint, callback: (mint?: { remainingAmount: bigint; maxAmountPerFrame: bigint }) => void) => {
          callbacks.set(Number(index), callback);
          return () => callbacks.delete(Number(index));
        },
        {
          multi: async (indices: bigint[]) =>
            indices.map(index => {
              if (Number(index) !== queueIndex || remainingAmount === undefined) return undefined;
              return {
                accountId: ownerAccount,
                fissionId: current.fissionId,
                lockId: current.lockId,
                remainingAmount,
                maxAmountPerFrame: 50n,
              };
            }),
        },
      );
      const client = {
        consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
        query: {
          bitcoinFissions: {
            fissionByOwnerAndId: Object.assign(async () => current, {
              entries: async () => (isClosed ? [] : [[{ args: [ownerAccount, current.fissionId] }, current]]),
            }),
          },
          mint: {
            pendingMintIndicesByLockId: Object.assign(async () => (remainingAmount === undefined ? [] : [queueIndex]), {
              multi: async (ids: number[]) => ids.map(() => (remainingAmount === undefined ? [] : [queueIndex])),
            }),
            pendingBitcoinMintsByIndex,
          },
        },
      } as unknown as ArgonClient;
      const creationBlock = { ...historyBlock(159), blockHash: `0x${'9f'.repeat(32)}` };
      const creationEvents = [
        historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
          accountId: ownerAccount,
          fissionId: current.fissionId,
          liquidId: current.liquidId,
          lockId: current.lockId,
          satoshis: current.satoshis,
          microgonsAtTargetPerBtc: current.microgonsAtTargetPerBtc,
          liquidityPromised: current.liquidityPromised,
        }),
      ];
      const creationClient = {
        ...client,
        query: {
          ...client.query,
          mint: {
            pendingMintIndicesByLockId: Object.assign(async () => [queueIndex], {
              multi: async (ids: number[]) => ids.map(() => [queueIndex]),
            }),
            pendingBitcoinMintsByIndex: {
              multi: async () => [
                {
                  accountId: ownerAccount,
                  fissionId: current.fissionId,
                  lockId: current.lockId,
                  remainingAmount: 200n,
                  maxAmountPerFrame: 50n,
                },
              ],
            },
          },
        },
      } as unknown as ArgonClient;
      const blockWatch = {
        subscriptionClient: client,
        finalizedBlockHeader: historyBlock(160),
        start: async () => undefined,
        getHeader: async () => creationBlock,
        getEvents: async () => creationEvents,
        getLatestFinalizedSnapshot: async () => ({ api: client }),
        getApi: async (block: IBlockHeaderInfo) => (block.blockNumber === 159 ? creationClient : client),
      } as unknown as BlockWatch;
      const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);

      await fissions.load();
      expect(fissions.getAll()[0].pendingMints).toEqual([
        {
          queueIndex,
          fissionId: current.fissionId,
          lockId: current.lockId,
          ownerAccount,
          remainingAmount: 200n,
          maxAmountPerFrame: 50n,
        },
      ]);
      expect(fissions.getAll()[0].ratchets[0].mintPending).toBe(200n);

      const onPendingMintChanged = callbacks.get(queueIndex);
      if (!onPendingMintChanged) throw new Error('The loaded pending mint was not subscribed.');
      const loadedRevision = fissions.data.financialRevision;

      if (observationTiming === 'before finalization') {
        remainingAmount = 125n;
        onPendingMintChanged({ remainingAmount, maxAmountPerFrame: 50n });
        await vi.waitFor(() => expect(fissions.getAll()[0].pendingMints[0]?.remainingAmount).toBe(125n));
        expect(fissions.getAll()[0].ratchets[0].mintPending).toBe(125n);
        await vi.waitFor(async () => {
          expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].ratchets[0].mintPending).toBe(125n);
        });
        expect(fissions.data.financialRevision).toBe(loadedRevision + 1);
      }

      // The submitted creation can finish post-processing after a newer live mint subscription.
      const writeStarted = createDeferred<void>();
      const continueWrite = createDeferred<void>();
      const execute = db.sql.execute.bind(db.sql);
      if (observationTiming === 'during finalization') {
        vi.spyOn(db.sql, 'execute').mockImplementationOnce(async (query, values) => {
          writeStarted.resolve();
          await continueWrite.promise;
          return await execute(query, values);
        });
      }
      const finalization = fissions.recordFinalizedTransaction({
        tx: { id: 1, blockHeight: 159, blockHash: creationBlock.blockHash, blockExtrinsicIndex: 2 },
        txResult: {
          events: creationEvents.map(record => record.event),
        },
      } as unknown as TransactionInfo);
      if (observationTiming === 'during finalization') {
        await writeStarted.promise;
        remainingAmount = 125n;
        onPendingMintChanged({ remainingAmount, maxAmountPerFrame: 50n });
        continueWrite.resolve();
      }
      await finalization;
      await vi.waitFor(() => expect(fissions.getAll()[0].pendingMints[0]?.remainingAmount).toBe(125n));
      expect(fissions.getAll()[0].ratchets[0].mintPending).toBe(125n);
      await vi.waitFor(async () => {
        expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].ratchets[0].mintPending).toBe(125n);
      });

      isClosed = true;
      await fissions.syncFinalizedBlock(
        { ...historyBlock(170), tick: 550 },
        [
          historyEvent(159, 'bitcoinFissions', 'FissionClosedByLock', {
            accountId: ownerAccount,
            fissionId: current.fissionId,
            lockId: current.lockId,
          }),
        ],
        client,
      );

      expect(fissions.getAll()).toEqual([]);
      expect(fissions.getArchived()[0].pendingMints[0]?.remainingAmount).toBe(125n);
      expect(callbacks.has(queueIndex)).toBe(true);

      remainingAmount = undefined;
      onPendingMintChanged();
      await vi.waitFor(() => expect(fissions.getArchived()[0].pendingMints).toEqual([]));
      expect(fissions.getArchived()[0].ratchets[0].mintPending).toBe(0n);
      await vi.waitFor(async () => {
        expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].ratchets[0].mintPending).toBe(0n);
      });
      expect(callbacks.has(queueIndex)).toBe(false);
    },
  );

  it('restores an archived Fission pending mint and drains its subscription on shutdown', async () => {
    const db = await createTestDb();
    const record = createFissionRecord({
      fissionId: 11,
      liquidityPromised: 1_500n,
    });
    Object.assign(record, {
      closedAtArgonBlock: 170,
      closedAtTick: 550,
      closeReason: 'closed',
    });
    record.ratchets[0].mintPending = 125n;
    await db.bitcoinFissionsTable.replaceRecords([record]);

    const queueIndex = 3;
    let remainingAmount: bigint | undefined = 125n;
    const callbacks = new Map<number, (mint?: { remainingAmount: bigint; maxAmountPerFrame: bigint }) => void>();
    const pendingBitcoinMintsByIndex = Object.assign(
      async (index: bigint, callback: (mint?: { remainingAmount: bigint; maxAmountPerFrame: bigint }) => void) => {
        callbacks.set(Number(index), callback);
        return () => callbacks.delete(Number(index));
      },
      {
        multi: async (indices: bigint[]) =>
          indices.map(index => {
            if (Number(index) !== queueIndex || remainingAmount === undefined) return undefined;
            return {
              accountId: ownerAccount,
              fissionId: record.fissionId,
              lockId: record.lockId,
              remainingAmount,
              maxAmountPerFrame: 50n,
            };
          }),
      },
    );
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
        mint: {
          pendingMintIndicesByLockId: Object.assign(
            async (lockId: number) => (lockId === record.lockId ? [queueIndex] : []),
            { multi: async (ids: number[]) => ids.map(id => (id === record.lockId ? [queueIndex] : [])) },
          ),
          pendingBitcoinMintsByIndex,
        },
      },
    } as unknown as ArgonClient;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch);

    await fissions.load();

    expect(fissions.getAll()).toEqual([]);
    expect(fissions.getArchived()[0].pendingMints[0]?.remainingAmount).toBe(125n);
    const onPendingMintChanged = callbacks.get(queueIndex);
    if (!onPendingMintChanged) throw new Error('The archived pending mint was not subscribed.');

    remainingAmount = 75n;
    onPendingMintChanged({ remainingAmount, maxAmountPerFrame: 50n });
    await fissions.shutdown();

    expect(callbacks.has(queueIndex)).toBe(false);
    expect(fissions.getArchived()[0].pendingMints[0]?.remainingAmount).toBe(75n);
    expect(fissions.getArchived()[0].ratchets[0].mintPending).toBe(75n);
    expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].ratchets[0].mintPending).toBe(75n);

    onPendingMintChanged({ remainingAmount: 25n, maxAmountPerFrame: 50n });
    expect(fissions.getArchived()[0].pendingMints[0]?.remainingAmount).toBe(75n);
    expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].ratchets[0].mintPending).toBe(75n);
    await db.close();
  });

  it('subscribes a pending mint when recovery publishes an archived Fission', async () => {
    const db = await createTestDb();
    const queueIndex = 3;
    const callbacks = new Map<number, (mint?: { remainingAmount: bigint; maxAmountPerFrame: bigint }) => void>();
    const pendingBitcoinMintsByIndex = Object.assign(
      async (index: bigint, callback: (mint?: { remainingAmount: bigint; maxAmountPerFrame: bigint }) => void) => {
        callbacks.set(Number(index), callback);
        return () => callbacks.delete(Number(index));
      },
      {
        multi: async (indices: bigint[]) =>
          indices.map(index => {
            if (Number(index) !== queueIndex) return undefined;
            return {
              accountId: ownerAccount,
              fissionId: 11,
              lockId: 7,
              remainingAmount: 125n,
              maxAmountPerFrame: 50n,
            };
          }),
      },
    );
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async (lockId: number) => (lockId === 7 ? [queueIndex] : []), {
            multi: async (ids: number[]) => ids.map(id => (id === 7 ? [queueIndex] : [])),
          }),
          pendingBitcoinMintsByIndex,
        },
      },
    } as unknown as ArgonClient;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch);
    await fissions.load();

    await fissions.recovery.beginHistoryReplay({ replace: true });
    await fissions.recovery.recoverBlock(historyBlock(159), [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: 11,
        liquidId: 12,
        lockId: 7,
        satoshis: 10_000n,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 1_500n,
      }),
    ]);
    await fissions.recovery.recoverBlock({ ...historyBlock(170), tick: 550 }, [
      historyEvent(159, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: 11,
        redemptionAmount: 900n,
      }),
    ]);
    await publishRecoveredFissions(db, fissions.recovery, [], new Map(), records =>
      fissions.publishRecoveredHistory(records),
    );

    expect(fissions.getAll()).toEqual([]);
    expect(fissions.getArchived()[0].pendingMints[0]?.remainingAmount).toBe(125n);
    expect(callbacks.has(queueIndex)).toBe(true);
  });

  it('keeps published current state when a pending-mint subscription cannot attach', async () => {
    const db = await createTestDb();
    const current = createCurrentFission();
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: {
          fissionByOwnerAndId: {
            entries: async () => [[{ args: [ownerAccount, current.fissionId] }, current]],
          },
        },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [3], {
            multi: async (ids: number[]) => ids.map(() => [3]),
          }),
          pendingBitcoinMintsByIndex: Object.assign(
            async () => {
              throw new Error('subscription unavailable');
            },
            {
              multi: async () => [
                {
                  accountId: ownerAccount,
                  fissionId: current.fissionId,
                  lockId: current.lockId,
                  remainingAmount: 200n,
                  maxAmountPerFrame: 50n,
                },
              ],
            },
          ),
        },
      },
    } as unknown as ArgonClient;
    const blockWatch = {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);

    await expect(fissions.load()).resolves.toBeUndefined();
    expect(fissions.getAll()).toEqual([
      expect.objectContaining({
        fissionId: current.fissionId,
        pendingMints: [expect.objectContaining({ queueIndex: 3 })],
      }),
    ]);
  });

  it.each([false, true])(
    'preserves finalized economics through delayed callbacks and restart (mixed batch=%s)',
    async mixedBatch => {
      const db = await createTestDb();
      const blocks = {
        159: { ...historyBlock(159), blockHash: `0x${'9f'.repeat(32)}`, tick: 500 },
        160: { ...historyBlock(160), blockHash: `0x${'a0'.repeat(32)}`, tick: 510 },
        170: { ...historyBlock(170), blockHash: `0x${'aa'.repeat(32)}`, tick: 550 },
      };
      let current: IBitcoinFission | undefined = {
        ownerAccount,
        fissionId: 21,
        liquidId: 12,
        lockId: 7,
        satoshis: 100_000_000n,
        microgonsAtTargetPerBtc: 100n,
        liquidityPromised: 100n,
        createdAtArgonBlock: blocks[159].blockNumber,
        ratchetNumber: 0,
        lastRatchetTick: blocks[159].tick,
        lastUpdatedArgonBlock: blocks[159].blockNumber,
      };
      const createdSnapshot = current;
      const client = {
        consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
        query: {
          bitcoinFissions: {
            fissionByOwnerAndId: Object.assign(async () => current, {
              entries: async () => (current ? [[{ args: [ownerAccount, current.fissionId] }, current]] : []),
            }),
          },
          mint: {
            pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
            pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
          },
        },
      } as unknown as ArgonClient;
      const creationClient = {
        ...client,
        query: {
          ...client.query,
          bitcoinFissions: {
            fissionByOwnerAndId: { entries: async () => [[{ args: [ownerAccount, 21] }, createdSnapshot]] },
          },
        },
      } as unknown as ArgonClient;
      const closedClient = {
        ...client,
        query: {
          ...client.query,
          bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
        },
      } as unknown as ArgonClient;
      let blockEvents: RuntimeSystemEventRecord[] = [];
      const blockWatch = {
        subscriptionClient: client,
        start: async () => undefined,
        getApi: async (block: { blockNumber: number }) => {
          if (block.blockNumber === 159) return creationClient;
          return block.blockNumber === 170 ? closedClient : client;
        },
        getHeader: async (blockNumber: keyof typeof blocks) => blocks[blockNumber],
        getEvents: async () => blockEvents,
        getLatestFinalizedSnapshot: async () => ({ api: client }),
      } as unknown as BlockWatch;
      const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch, {
        fetchMainchainRatesAtBlock: async () => ({ ARGNOT: 0n, BTC: 200n, USD: 0n }),
      });
      fissions.data.readiness = 'ready';
      const recordFinalized = async (
        blockNumber: keyof typeof blocks,
        events: ReturnType<typeof historyEvent>[],
        id: number,
      ) => {
        const block = blocks[blockNumber];
        blockEvents = events;
        // Live finalization can reach post-processing before the tracker saves inclusion details.
        const hasStoredInclusion = blockNumber !== 159;
        await fissions.recordFinalizedTransaction({
          tx: {
            id,
            blockHeight: hasStoredInclusion ? block.blockNumber : undefined,
            blockHash: hasStoredInclusion ? block.blockHash : undefined,
            blockExtrinsicIndex: hasStoredInclusion ? 2 : undefined,
          },
          txResult: {
            blockNumber: block.blockNumber,
            blockHash: hexToU8a(block.blockHash),
            extrinsicIndex: 2,
            events: events.map(record => record.event),
          },
        } as unknown as TransactionInfo);
      };
      const financialSummary = {
        lockId: 7,
        status: BitcoinLockStatus.LockFunded,
        satoshis: 100_000_000n,
        valueOfBtc: 200n,
        securityFees: 10n,
        unlockAmount: 90n,
        record: {
          uuid: 'normal-finalized-liquid',
          status: BitcoinLockStatus.LockFunded,
          lockId: 7,
          securitizedSatoshis: 100_000_000n,
          vaultId: 1,
          cosignVersion: 'v1',
          network: 'testnet',
          hdPath: "m/84'/0'/0'",
          createdAt: new Date('2026-01-01T00:00:00Z'),
          updatedAt: new Date('2026-01-01T00:00:00Z'),
        },
      } as IBitcoinLockSummary;
      const coverageTerms = [
        {
          lockId: 7,
          termIndex: 0,
          origin: 'created',
          startTick: 500,
          startBlockNumber: 159,
          securitizedSatoshis: 100_000_000n,
          securitizationCoverageMicrogons: 100n,
          cumulativeNetSecurityFee: 10n,
          addedNetSecurityFee: 10n,
          endTick: 550,
          endBlockNumber: 170,
          endReason: 'released',
        },
      ] as IBitcoinSecuritizationTerm[];

      const creationEvents = [
        historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
          accountId: ownerAccount,
          fissionId: 21,
          liquidId: 12,
          lockId: 7,
          satoshis: 100_000_000n,
          microgonsAtTargetPerBtc: 100n,
          liquidityPromised: 100n,
        }),
        historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
          who: ownerAccount,
          actualFee: 11n,
          tip: 0n,
        }),
      ];
      await recordFinalized(159, creationEvents, 1);

      expect(fissions.getRecords()).toEqual([
        expect.objectContaining({
          fissionId: 21,
          createdAtTick: blocks[159].tick,
          ratchets: [expect.objectContaining({ txFee: 11n })],
        }),
      ]);
      expect(fissions.getAll()).toEqual([
        expect.objectContaining({
          fissionId: current.fissionId,
          createdAtTick: 500,
          ratchets: [expect.objectContaining({ source: 'fission', sourceRatchetIndex: 0 })],
        }),
      ]);
      expect(fissions.getLiquids()).toEqual([
        expect.objectContaining({ historyTransactionFees: 11n, closeTransactionFees: 0n }),
      ]);
      expect(fissions.data.financialRevision).toBe(1);
      const [createdPosition] = createBitcoinLiquidPositions({
        summaries: [financialSummary],
        fissions: fissions.getRecords(),
        terms: coverageTerms,
        activeFissionIds: new Set([21]),
        hasCurrentPrice: false,
      });
      // Opening cash flows: 100 invested, 100 minted, 100 owed, and 21 in recorded fees.
      expect(createdPosition).toMatchObject({
        investedCost: 100n,
        performanceEndingCapital: 79n,
        totalReturn: -21,
      });

      const published = fissions.getAll()[0];
      current = {
        ...current,
        microgonsAtTargetPerBtc: 150n,
        liquidityPromised: 140n,
        ratchetNumber: 1,
        lastRatchetTick: blocks[160].tick,
        lastUpdatedArgonBlock: blocks[160].blockNumber,
      };
      const ratchetEvents = [
        historyEvent(159, 'bitcoinFissions', 'FissionRatcheted', {
          accountId: ownerAccount,
          fissionId: 21,
          ratchetNumber: 1,
          microgonsAtTargetPerBtc: 150n,
          liquidityPromised: 140n,
          amountMinted: 40n,
          amountBurned: 0n,
        }),
        historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
          who: ownerAccount,
          actualFee: 9n,
          tip: 0n,
        }),
      ];
      await recordFinalized(160, ratchetEvents, 2);

      expect(fissions.getAll()[0]).toBe(published);
      expect(fissions.getAll()[0]).toMatchObject({
        ratchetNumber: 1,
        liquidityPromised: 140n,
        ratchets: [
          expect.objectContaining({ ratchetNumber: 0, liquidityPromised: 100n }),
          expect.objectContaining({ ratchetNumber: 1, liquidityPromised: 140n }),
        ],
      });
      expect(fissions.getLiquids()[0]).toMatchObject({ historyTransactionFees: 20n, closeTransactionFees: 0n });
      expect(fissions.getRecords()[0].ratchets.at(-1)?.mintPending).toBe(0n);
      const [ratchetedPosition] = createBitcoinLiquidPositions({
        summaries: [financialSummary],
        fissions: fissions.getRecords(),
        terms: coverageTerms,
        activeFissionIds: new Set([21]),
        hasCurrentPrice: false,
      });
      // The ratchet unlocked 40 more, raised the outstanding principal to 150, and cost 9.
      expect(ratchetedPosition).toMatchObject({
        investedCost: 100n,
        performanceEndingCapital: 100n,
        totalReturn: 0,
      });

      await fissions.syncFinalizedBlock(
        blocks[170],
        [
          ...(mixedBatch
            ? [
                historyEvent(159, 'bitcoinFissions', 'FissionRatcheted', {
                  accountId: ownerAccount,
                  fissionId: 21,
                  ratchetNumber: 2,
                  microgonsAtTargetPerBtc: 160n,
                  liquidityPromised: 150n,
                  amountMinted: 10n,
                  amountBurned: 0n,
                }),
              ]
            : []),
          historyEvent(159, 'bitcoinFissions', 'FissionClosed', {
            accountId: ownerAccount,
            fissionId: 21,
            redemptionAmount: 90n,
          }),
          historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
            who: ownerAccount,
            actualFee: 7n,
            tip: 0n,
          }),
        ].map(record => ({ ...record, phase: { type: 'ApplyExtrinsic' as const, value: 2 } })),
        closedClient,
      );

      expect(fissions.getAll()).toEqual([]);
      expect(fissions.getLiquids()[0]).toMatchObject({
        historyTransactionFees: mixedBatch ? 27n : 20n,
        closeTransactionFees: 7n,
        redemptionAmount: 90n,
        totalCloseCost: 97n,
      });
      expect(fissions.getRecords()[0].ratchets.at(-1)?.mintPending).toBe(0n);
      expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].ratchets.at(-1)?.mintPending).toBe(0n);
      expect(fissions.data.financialRevision).toBe(3);

      const [closedPosition] = createBitcoinLiquidPositions({
        summaries: [financialSummary],
        fissions: fissions.getRecords(),
        terms: coverageTerms,
        activeFissionIds: new Set(),
        hasCurrentPrice: true,
      });
      expect(closedPosition.transactionFees).toBe(27n);

      await recordFinalized(159, creationEvents, 1);
      await recordFinalized(160, ratchetEvents, 2);
      expect(fissions.getAll()).toEqual([]);
      expect(fissions.getRecords()[0]).toBe(published);
      expect(fissions.getRecords()[0]).toMatchObject({
        closedAtArgonBlock: 170,
        ratchetNumber: mixedBatch ? 2 : 1,
        liquidityPromised: mixedBatch ? 150n : 140n,
      });
      expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0]).toMatchObject({
        closedAtArgonBlock: 170,
        closeTxFee: 7n,
        ratchetNumber: mixedBatch ? 2 : 1,
      });

      current = undefined;
      const restarted = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch, {
        fetchMainchainRatesAtBlock: async () => ({ ARGNOT: 0n, BTC: 200n, USD: 0n }),
      });
      await restarted.load();

      expect(restarted.getAll()).toEqual([]);
      expect(restarted.getLiquids()[0]).toMatchObject({
        historyTransactionFees: mixedBatch ? 27n : 20n,
        closeTransactionFees: 7n,
        redemptionAmount: 90n,
        totalCloseCost: 97n,
      });

      const [position] = createBitcoinLiquidPositions({
        summaries: [
          {
            ...financialSummary,
            status: BitcoinLockStatus.Released,
            record: { ...financialSummary.record, status: BitcoinLockStatus.Released, removalReason: 'released' },
          },
        ],
        fissions: restarted.getLiquids().flatMap(liquid => liquid.fissions),
        terms: coverageTerms,
        activeFissionIds: new Set(),
        hasCurrentPrice: true,
      });
      expect(position).toMatchObject({
        lifecycle: 'completed',
        cosignerGuaranteeCost: 10n,
        transactionFees: 27n,
        totalFees: 37n,
        pendingLiquidity: 0n,
        receivedLiquidity: mixedBatch ? 150n : 140n,
        investedCost: 100n,
        performanceEndingCapital: mixedBatch ? 173n : 153n,
        totalReturn: mixedBatch ? 73 : 53,
      });
    },
  );

  it('attributes each finalized guarantee payment to its Fission through replay and restart', async () => {
    const db = await createTestDb();
    const block = historyBlock(200);
    let current = [
      {
        ...createCurrentFission(),
        fissionId: 21,
        liquidId: 12,
        lockId: 7,
        createdAtArgonBlock: 200,
        lastUpdatedArgonBlock: 200,
      },
      {
        ...createCurrentFission(),
        fissionId: 22,
        liquidId: 13,
        lockId: 7,
        createdAtArgonBlock: 200,
        lastUpdatedArgonBlock: 200,
      },
    ];
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: {
          fissionByOwnerAndId: {
            entries: async () => current.map(fission => [{ args: [ownerAccount, fission.fissionId] }, fission]),
          },
        },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: { multi: async () => [] },
        },
      },
    } as unknown as ArgonClient;
    const blockWatch = {
      subscriptionClient: client,
      start: async () => undefined,
      getApi: async () => client,
      getLatestFinalizedSnapshot: async () => ({ api: client }),
      getHeader: async () => block,
      getEvents: async () => creationEvents,
    } as unknown as BlockWatch;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
    await fissions.load();
    const creationEvents: RuntimeSystemEventRecord[] = [];
    for (const fission of current) {
      creationEvents.push(
        historyEvent(161, 'balances', 'TransferAndHold', {
          source: ownerAccount,
          dest: `0x${'22'.repeat(32)}`,
          transferred: fission.fissionId === 21 ? 7n : 11n,
          reason: { Vaults: 'PendingCollect' },
        }),
        historyEvent(161, 'bitcoinFissions', 'FissionCreated', {
          accountId: ownerAccount,
          fissionId: fission.fissionId,
          liquidId: fission.liquidId,
          lockId: fission.lockId,
          satoshis: fission.satoshis,
          microgonsAtTargetPerBtc: fission.microgonsAtTargetPerBtc,
          liquidityPromised: fission.liquidityPromised,
        }),
      );
    }
    creationEvents.push(
      historyEvent(161, 'transactionPayment', 'TransactionFeePaid', { who: ownerAccount, actualFee: 3n, tip: 0n }),
    );
    await fissions.recordFinalizedTransaction({
      tx: { id: 1, blockHeight: block.blockNumber, blockHash: block.blockHash, blockExtrinsicIndex: 2 },
      txResult: { events: creationEvents.map(record => record.event) },
    } as unknown as TransactionInfo);
    const published = fissions.getRecords().find(fission => fission.fissionId === 21)!;
    expect(published.ratchets[0].netSecurityFee).toBe(7n);
    expect(fissions.getLiquids().find(liquid => liquid.liquidId === 13)?.history[0].securityFee).toBe(11n);

    await fissions.recovery.beginHistoryReplay({ replace: true });
    await fissions.recovery.recoverBlock(block, creationEvents);
    const replay = await fissions.recovery.prepareHistoryReplay();
    expect(replay.failuresByLockId.size).toBe(0);

    current = current.map(fission => {
      if (fission.fissionId !== 21) return fission;
      return {
        ...fission,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: fission.microgonsAtTargetPerBtc * 2n,
        lastUpdatedArgonBlock: 210,
      };
    });
    const ratchetEvents = [
      historyEvent(161, 'balances', 'TransferAndHold', {
        source: `0x${'11'.repeat(32)}`,
        dest: ownerAccount,
        transferred: 999n,
        reason: { Vaults: 'PendingCollect' },
      }),
      historyEvent(161, 'balances', 'TransferAndHold', {
        source: ownerAccount,
        dest: `0x${'22'.repeat(32)}`,
        transferred: 17n,
        reason: { Vaults: 'PendingCollect' },
      }),
      historyEvent(161, 'bitcoinFissions', 'FissionRatcheted', {
        accountId: ownerAccount,
        fissionId: 21,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: current[0].microgonsAtTargetPerBtc,
        liquidityPromised: current[0].liquidityPromised,
        amountMinted: 0n,
        amountBurned: 0n,
      }),
      historyEvent(161, 'transactionPayment', 'TransactionFeePaid', { who: ownerAccount, actualFee: 5n, tip: 0n }),
    ];
    await fissions.syncFinalizedBlock(historyBlock(210), ratchetEvents, client);
    expect(fissions.getRecords().find(fission => fission.fissionId === 21)).toBe(published);
    expect(published.ratchets.map(ratchet => ratchet.netSecurityFee)).toEqual([7n, 17n]);

    const recovered = await db.transaction(async transaction => {
      const records: IBitcoinFissionRecord[] = [];
      for (const record of replay.records)
        records.push(
          await fissions.saveRecoveredRecord(
            transaction,
            record,
            record.closedAtArgonBlock ?? record.lastUpdatedArgonBlock,
          ),
        );
      return records;
    });
    await fissions.publishRecoveredHistory(recovered);
    await fissions.recovery.finishHistoryReplay();
    expect(fissions.getRecords().find(fission => fission.fissionId === 21)).toBe(published);
    expect(published.ratchetNumber).toBe(1);
    expect(published.ratchets.map(ratchet => ratchet.netSecurityFee)).toEqual([7n, 17n]);

    const restarted = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
    await restarted.load();
    const rows = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    expect(rows.find(row => row.fissionId === 21)?.ratchets.map(ratchet => ratchet.netSecurityFee)).toEqual([7n, 17n]);
    expect(
      restarted
        .getLiquids()
        .find(liquid => liquid.liquidId === 12)
        ?.history.map(entry => entry.securityFee),
    ).toEqual([7n, 17n]);
    expect(
      restarted
        .getLiquids()
        .find(liquid => liquid.liquidId === 13)
        ?.history.map(entry => entry.securityFee),
    ).toEqual([11n]);
    await fissions.shutdown();
    await restarted.shutdown();
    await db.close();
  });

  it('repairs a loaded Fission in place when recovery finds missing history', async () => {
    const db = await createTestDb();
    const historical = createFissionRecord({ fissionId: 7, liquidityPromised: 1_400n });
    historical.closedAtArgonBlock = 170;
    historical.closedAtTick = 520;
    historical.closeReason = 'closed';
    await db.bitcoinFissionsTable.replaceRecords([historical]);

    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
        },
      },
    } as unknown as ArgonClient;
    const blockWatch = {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);

    await fissions.load();
    const loaded = fissions.getRecords()[0];
    expect(fissions.getRecords()).toEqual([expect.objectContaining({ fissionId: 7, closedAtArgonBlock: 170 })]);

    await fissions.recovery.beginHistoryReplay({ replace: true });
    await fissions.recovery.recoverBlock(historyBlock(159), [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: historical.fissionId,
        liquidId: historical.liquidId,
        lockId: historical.lockId,
        satoshis: historical.satoshis,
        microgonsAtTargetPerBtc: historical.microgonsAtTargetPerBtc,
        liquidityPromised: historical.liquidityPromised,
      }),
      historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
        who: ownerAccount,
        actualFee: 11n,
        tip: 0n,
      }),
    ]);
    await fissions.recovery.recoverBlock(historyBlock(170), [
      historyEvent(159, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: historical.fissionId,
        redemptionAmount: 900n,
      }),
      historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
        who: ownerAccount,
        actualFee: 7n,
        tip: 0n,
      }),
    ]);
    await publishRecoveredFissions(db, fissions.recovery, [], new Map(), records =>
      fissions.publishRecoveredHistory(records),
    );

    expect(fissions.getRecords()[0]).toBe(loaded);
    expect(fissions.getRecords()[0]).toMatchObject({
      fissionId: historical.fissionId,
      closeTxFee: 7n,
      ratchets: [expect.objectContaining({ txFee: 11n })],
    });
    expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0]).toMatchObject({
      closeTxFee: 7n,
      ratchets: [expect.objectContaining({ txFee: 11n })],
    });
  });
});

describe('Bitcoin Fission recovery', () => {
  it('routes Fission mint history without mutating the backing Lock history', async () => {
    const db = await createTestDb();
    const lock = createLock({
      uuid: 'fission-backed-lock',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    });
    const archiveClient = {
      query: {
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [0], {
            multi: async (ids: number[]) => ids.map(() => [0]),
          }),
          pendingBitcoinMintsByIndex: {
            multi: async () => [{ remainingAmount: 450n }],
          },
        },
      },
    };
    const blockWatch = {
      getApi: async () => archiveClient,
    } as unknown as BlockWatch;
    const walletKeys = createMockWalletKeys('//Alice');
    const locks = createStore({
      blockWatch,
      db,
      walletKeys,
    });
    locks.data.locksByLockId[7] = lock;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);

    await locks.recovery.beginHistoryReplay({ lockScope: 'all' });
    await fissions.recovery.beginHistoryReplay({ replace: true });

    const createdBlock = historyBlock(186);
    const createdEvents = [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: 0,
        liquidId: 0,
        lockId: 7,
        satoshis: 10_000n,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 500n,
      }),
    ];
    await locks.recovery.recoverBlock(createdBlock, createdEvents);
    await fissions.recovery.recoverBlock(createdBlock, createdEvents);

    const mintBlock = historyBlock(187);
    const mintEvents = [
      historyEvent(159, 'mint', 'BitcoinMint', {
        accountId: ownerAccount,
        fissionId: 0,
        lockId: 7,
        amount: 50n,
      }),
    ];
    await locks.recovery.recoverBlock(mintBlock, mintEvents);
    await fissions.recovery.recoverBlock(mintBlock, mintEvents);

    await publishBitcoinHistoryReplay({
      bitcoinLocks: locks,
      bitcoinFissions: fissions,
      asOfBlock: mintBlock.blockNumber,
    });

    expect(lock).not.toHaveProperty('ratchets');
    expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual([
      expect.objectContaining({
        fissionId: 0,
        lockId: 7,
        liquidityPromised: 500n,
        ratchets: [expect.objectContaining({ amountMinted: 500n, mintPending: 450n })],
      }),
    ]);
  });

  it('migrates pre-Fission Lock ratchets into the known Fission identity without renumbering them', async () => {
    const { db, migrateToLatest } = await createTestDbAtMigration(32);
    await db.execute(
      `INSERT INTO BitcoinLocks (
        uuid, status, utxoId, satoshis, lockedTargetPrice, liquidityPromised, ratchets, cosignVersion,
        lockDetails, network, hdPath, vaultId
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'migration-lock',
        'LockedAndMinted',
        7,
        10_000n,
        1_500n,
        1_400n,
        [
          {
            mintAmount: 1_000n,
            mintPending: 350n,
            liquidityPromised: 1_000n,
            lockedTargetPrice: 1_000n,
            securityFee: 11n,
            txFee: 5n,
            burned: 0n,
            blockHeight: 151,
            extrinsicIndex: 2,
            oracleBitcoinBlockHeight: 500,
          },
          {
            mintAmount: 400n,
            mintPending: 400n,
            liquidityPromised: 1_400n,
            lockedTargetPrice: 1_500n,
            securityFee: 0n,
            txFee: 9n,
            burned: 0n,
            blockHeight: 158,
            extrinsicIndex: 3,
            oracleBitcoinBlockHeight: 502,
          },
        ],
        'v1',
        { ownerAccount, createdAtArgonBlock: 151 },
        'testnet',
        "m/84'/0'/0'",
        1,
      ],
    );

    await migrateToLatest();

    const [fission] = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    expect(fission).toMatchObject({
      origin: 'lock-migration',
      fissionId: 7,
      liquidId: 7,
      lockId: 7,
      liquidityPromised: 1_400n,
      microgonsAtTargetPerBtc: 15_000_000n,
      lastUpdatedArgonBlock: 151,
    });
    expect(fission.ratchets).toEqual([
      expect.objectContaining({
        source: 'lock',
        sourceRatchetIndex: 0,
        microgonsAtTargetPerBtc: 1_000n,
        securityFee: 11n,
        txFee: 5n,
        blockNumber: 151,
      }),
      expect.objectContaining({
        source: 'lock',
        sourceRatchetIndex: 1,
        microgonsAtTargetPerBtc: 1_500n,
        securityFee: 0n,
        txFee: 9n,
        blockNumber: 158,
      }),
    ]);
  });

  it('converges partial finalized history under natural identities when replay resumes', async () => {
    const db = await createTestDb();
    const partial = createFissionRecord({ fissionId: 7, liquidityPromised: 1_000n });
    await db.bitcoinFissionsTable.replaceRecords([partial]);

    const complete = createFissionRecord({ fissionId: 7, liquidityPromised: 1_400n });
    complete.ratchetNumber = 1;
    complete.lastUpdatedArgonBlock = 160;
    complete.ratchets.push({
      source: 'fission',
      sourceRatchetIndex: 1,
      ratchetNumber: 1,
      microgonsAtTargetPerBtc: 1_500n,
      liquidityPromised: 1_400n,
      amountMinted: 400n,
      amountBurned: 0n,
      mintPending: 400n,
      blockNumber: 160,
    });
    const second = createFissionRecord({ fissionId: 8, liquidityPromised: 700n });

    const restartedTable = new BitcoinFissionsTable(db);
    await restartedTable.replaceRecords([complete, second]);

    expect(await restartedTable.fetchAll(ownerAccount)).toEqual([
      expect.objectContaining({
        fissionId: 7,
        liquidityPromised: 1_400n,
        ratchetNumber: 1,
        ratchets: [
          expect.objectContaining({ sourceRatchetIndex: 0, liquidityPromised: 1_400n }),
          expect.objectContaining({ sourceRatchetIndex: 1, liquidityPromised: 1_400n }),
        ],
      }),
      expect.objectContaining({ fissionId: 8, liquidityPromised: 700n }),
    ]);

    const [historyCount] = await db.select<{ count: number }[]>('SELECT COUNT(*) count FROM BitcoinFissions');
    const [ratchetCount] = await db.select<{ count: number }[]>('SELECT COUNT(*) count FROM BitcoinFissionRatchets');
    expect(historyCount.count).toBe(2);
    expect(ratchetCount.count).toBe(3);
  });

  it('hydrates the same ratchet shape during recovery and after restart', async () => {
    const db = await createTestDb();
    const record = createFissionRecord({ fissionId: 7, liquidityPromised: 1_000n });
    await db.bitcoinFissionsTable.replaceRecord(record);

    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    const recovered = await fissions.saveRecoveredRecord(db, record, record.lastUpdatedArgonBlock);
    const restarted = await db.bitcoinFissionsTable.getByFissionId(ownerAccount, record.fissionId);

    expect(recovered.ratchets).toEqual(restarted?.ratchets);
    expect(recovered.ratchets[0]).not.toHaveProperty('fissionId');
    expect(recovered.ratchets[0]).not.toHaveProperty('ownerAccount');
    expect(recovered.ratchets[0]).not.toHaveProperty('liquidId');
    expect(recovered.ratchets[0]).not.toHaveProperty('lockId');
  });

  it('reconstructs a migrated Fission without a creation event and preserves ratchet repayment history', async () => {
    const db = await createTestDb();
    const historicalLock = createHistoricalLock({
      accountId: ownerAccount,
      liquidityPromised: 1_000n,
      lockedTargetPrice: 1_000n,
    });
    const pending = await db.bitcoinLocksTable.insertPending({
      uuid: 'migrated-fission-lock',
      status: BitcoinLockStatus.LockIsProcessingOnArgon,
      securitizedSatoshis: 10_000n,
      cosignVersion: 'v1',
      network: 'testnet',
      hdPath: "m/84'/0'/0'",
      vaultId: 1,
    });
    const currentLock = await db.bitcoinLocksTable.finalizePending({
      uuid: pending.uuid,
      lock: createCurrentLock({ ...toBitcoinLockDetails(historicalLock), lockId: 70 }),
    });
    const lock = createHistoricalBitcoinLockRecord(currentLock);
    lock.utxoId = 7;
    lock.status = BitcoinLockStatus.LockFunded;
    lock.satoshis = historicalLock.fundedSatoshis;
    lock.lockedTargetPrice = 1_500n;
    lock.liquidityPromised = 1_400n;
    lock.ratchets = [
      {
        mintAmount: 1_000n,
        mintPending: 600n,
        liquidityPromised: 1_000n,
        lockedTargetPrice: 1_000n,
        securityFee: 20n,
        txFee: 11n,
        burned: 0n,
        blockHeight: 151,
        tick: 500,
        oracleBitcoinBlockHeight: 500,
      },
      {
        mintAmount: 400n,
        mintPending: 400n,
        liquidityPromised: 1_400n,
        lockedTargetPrice: 1_500n,
        securityFee: 0n,
        txFee: 9n,
        burned: 0n,
        blockHeight: 158,
        tick: 508,
        extrinsicIndex: 3,
        oracleBitcoinBlockHeight: 502,
      },
    ];

    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    const current = new BitcoinFission({
      ownerAccount,
      fissionId: 7,
      liquidId: 7,
      lockId: 70,
      satoshis: historicalLock.fundedSatoshis,
      microgonsAtTargetPerBtc: 1_600n,
      liquidityPromised: 1_500n,
      createdAtArgonBlock: historicalLock.createdAtArgonBlock,
      ratchetNumber: 3,
      lastUpdatedArgonBlock: 160,
    });
    current.pendingMints = [
      {
        queueIndex: 3n,
        fissionId: 7,
        lockId: 70,
        ownerAccount,
        remainingAmount: 50n,
        maxAmountPerFrame: 10n,
      },
    ];
    fissions.data.fissionsById[current.fissionId] = current;
    fissions.data.activeFissionIds.add(current.fissionId);
    fissions.data.readiness = 'ready';
    const revisionBeforeBackfill = fissions.data.financialRevision;
    const recovery = fissions.recovery;
    await recovery.beginHistoryReplay({ replace: true });
    await recovery.recoverBlock(historyBlock(160), [
      historyEvent(159, 'bitcoinFissions', 'FissionRatcheted', {
        accountId: ownerAccount,
        fissionId: 7,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 1_600n,
        liquidityPromised: 1_500n,
        amountMinted: 300n,
        amountBurned: 200n,
      }),
      historyEvent(159, 'mint', 'BitcoinMint', {
        accountId: ownerAccount,
        fissionId: 7,
        lockId: 70,
        amount: 250n,
      }),
    ]);
    const [fission] = await publishRecoveredFissions(db, recovery, [lock], new Map([[7, 70]]), records =>
      fissions.publishRecoveredHistory(records),
    );

    expect(fission).toEqual(
      expect.objectContaining({
        origin: 'lock-migration',
        fissionId: 7,
        liquidId: 7,
        lockId: 70,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 1_600n,
        liquidityPromised: 1_500n,
      }),
    );
    expect(fission.ratchets).toEqual([
      expect.objectContaining({ source: 'lock', mintPending: 350n, blockNumber: 151, tick: 500 }),
      expect.objectContaining({ source: 'lock', mintPending: 400n, blockNumber: 158, tick: 508 }),
      expect.objectContaining({ source: 'fission', ratchetNumber: 1, mintPending: 300n, blockNumber: 160 }),
    ]);
    expect(fissions.getAll()[0]).toBe(current);
    expect(fissions.data.readiness).toBe('ready');
    expect(fissions.data.financialRevision).toBe(revisionBeforeBackfill + 1);
    expect(current).toMatchObject({
      liquidId: 7,
      lockId: 70,
      microgonsAtTargetPerBtc: 1_600n,
      liquidityPromised: 1_500n,
      ratchetNumber: 3,
      lastUpdatedArgonBlock: 160,
      ratchets: fission.ratchets,
      pendingMints: [expect.objectContaining({ queueIndex: 3n, remainingAmount: 50n })],
    });
    expect(fissions.getRecords()[0]).toMatchObject({
      origin: fission.origin,
      fissionId: fission.fissionId,
      ratchetNumber: 3,
      ratchets: fission.ratchets,
    });
    const [liquid] = fissions.getLiquids();
    expect(liquid.fissions).toEqual([fissions.getAll()[0]]);
    expect(liquid.history).toHaveLength(3);

    const walletKeys = createMockWalletKeys('//Alice');
    walletKeys.defaultArgonAddress = ownerAccount;
    const locks = createStore({
      db,
      walletKeys,
      blockWatch: { getApi: async () => ({}) } as unknown as BlockWatch,
    });
    locks.data.locksByLockId[70] = currentLock;
    await locks.recovery.beginHistoryReplay({ lockScope: 'encountered', purpose: 'financial-backfill' });
    await locks.recovery.recoverBlock(historyBlock(165), [
      historyEvent(159, 'bitcoinLocks', 'BitcoinLockFlexibleChanged', { lockId: 70, vaultId: 1, isFlexible: true }),
    ]);
    const seeded = await locks.recovery.prepareHistoryReplay();
    expect(seeded.records).toEqual([
      expect.objectContaining({
        utxoId: 7,
        isFlexible: true,
        lockedTargetPrice: 1_500n,
        liquidityPromised: 1_400n,
        ratchets: [
          expect.objectContaining({ lockedTargetPrice: 1_000n, mintPending: 350n }),
          expect.objectContaining({ lockedTargetPrice: 1_500n, mintPending: 400n }),
        ],
      }),
    ]);
    await locks.recovery.cancelHistoryReplay();
  });

  it('restores a migrated mint under its canonical Lock and quarantines conflicting event identity', async () => {
    const db = await createTestDb();
    const lock = createHistoricalBitcoinLockRecord(
      createLock({
        uuid: 'minted-migrated-fission-lock',
        utxoId: 7,
        status: BitcoinLockStatus.LockFunded,
        createdAt: '2026-01-01T00:00:00Z',
      }),
    );
    // The migration uses securitized Bitcoin even when the funding UTXO differs.
    lock.securitizedSatoshis = 30_000n;
    lock.satoshis = lock.fundedSatoshis = 30_001n;
    lock.createdAtArgonBlock = 0;
    lock.lockedTargetPrice = 3_000_000n;
    lock.liquidityPromised = 3_000_000n;
    lock.ratchets = [
      {
        mintAmount: 3_000_000n,
        mintPending: 3_000_000n,
        liquidityPromised: 3_000_000n,
        lockedTargetPrice: 3_000_000n,
        securityFee: 20n,
        txFee: 11n,
        burned: 0n,
        blockHeight: 151,
        oracleBitcoinBlockHeight: 500,
      },
    ];

    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    const current = new BitcoinFission({
      ownerAccount,
      fissionId: 7,
      liquidId: 7,
      lockId: 70,
      satoshis: 30_000n,
      // FixedU128 rounds the ratio before multiplication, yielding one microgon below 10 billion.
      microgonsAtTargetPerBtc: 9_999_999_999n,
      liquidityPromised: 3_000_000n,
      createdAtArgonBlock: 0,
      lastUpdatedArgonBlock: 0,
      ratchetNumber: 0,
    });
    fissions.data.fissionsById[7] = current;
    fissions.data.activeFissionIds.add(7);
    fissions.data.readiness = 'ready';
    const recovery = fissions.recovery;
    await recovery.beginHistoryReplay({ replace: true });
    await recovery.recoverBlock(historyBlock(160), [
      historyEvent(159, 'mint', 'BitcoinMint', {
        accountId: ownerAccount,
        fissionId: 7,
        lockId: 70,
        amount: 100n,
      }),
    ]);
    const [fission] = await publishRecoveredFissions(db, recovery, [lock], new Map([[7, 70]]), records =>
      fissions.publishRecoveredHistory(records),
    );

    expect(fission).toMatchObject({
      origin: 'lock-migration',
      fissionId: 7,
      lockId: 70,
      satoshis: 30_000n,
      microgonsAtTargetPerBtc: 9_999_999_999n,
      lastUpdatedArgonBlock: 0,
      feeHistoryCompleteThroughBlock: 151,
    });
    expect(fissions.getAll()[0]).toBe(current);
    expect(fissions.data.readiness).toBe('ready');
    expect((await new BitcoinFissionsTable(db).fetchAll(ownerAccount))[0].ratchets).toEqual([
      expect.objectContaining({
        microgonsAtTargetPerBtc: 3_000_000n,
        amountMinted: 3_000_000n,
        mintPending: 2_999_900n,
      }),
    ]);

    await recovery.beginHistoryReplay({ replace: true });
    await recovery.recoverBlock(historyBlock(170), [
      historyEvent(159, 'mint', 'BitcoinMint', {
        accountId: ownerAccount,
        fissionId: 7,
        lockId: 71,
        amount: 100n,
      }),
    ]);
    const beforeRejectedReplay = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    const prepared = await recovery.prepareHistoryReplay([lock], new Map([[7, 70]]));

    expect(prepared.records).toEqual([]);
    expect(prepared.failuresByLockId).toEqual(
      new Map([[71, 'Bitcoin Fission 7 history is missing its creation event']]),
    );
    expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual(beforeRejectedReplay);
    await recovery.finishHistoryReplay();

    // Repair a projection saved by the previous replay implementation.
    await db.bitcoinFissionsTable.replaceRecord({
      ...fission,
      satoshis: 30_001n,
      microgonsAtTargetPerBtc: 3_000_000n,
      lastUpdatedArgonBlock: 151,
      // A newer finalized mint was persisted after the historical checkpoint.
      ratchets: fission.ratchets.map(ratchet => ({ ...ratchet, mintPending: 2_999_850n })),
    });
    await recovery.beginHistoryReplay({ replace: true });
    await recovery.recoverBlock(historyBlock(160), [
      historyEvent(159, 'mint', 'BitcoinMint', { accountId: ownerAccount, fissionId: 7, lockId: 70, amount: 100n }),
    ]);
    const [repaired] = await publishRecoveredFissions(db, recovery, [lock], new Map([[7, 70]]));
    expect(repaired).toMatchObject({
      satoshis: 30_000n,
      microgonsAtTargetPerBtc: 9_999_999_999n,
      lastUpdatedArgonBlock: 0,
    });
    expect(repaired.ratchets[0].mintPending).toBe(2_999_850n);

    const restarted = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount, () => [current]);
    await restarted.beginHistoryReplay();
    await restarted.recoverBlock(historyBlock(180), [
      historyEvent(159, 'mint', 'BitcoinMint', { accountId: ownerAccount, fissionId: 7, lockId: 70, amount: 100n }),
    ]);
    const [resumed] = await publishRecoveredFissions(db, restarted);
    expect(resumed).toMatchObject({
      satoshis: 30_000n,
      microgonsAtTargetPerBtc: 9_999_999_999n,
      lastUpdatedArgonBlock: 0,
    });
    expect(resumed.ratchets[0].mintPending).toBe(2_999_750n);
  });

  it.each<{ state: 'active' | 'closed'; repaymentBlock?: number }>([
    { state: 'active' },
    { state: 'active', repaymentBlock: 190 },
    { state: 'active', repaymentBlock: 208 },
    { state: 'closed', repaymentBlock: 190 },
  ])(
    'retains migrated repayment history after predecessor expiry ($state, repayment at $repaymentBlock)',
    async ({ state, repaymentBlock }) => {
      const db = await createTestDb();
      try {
        const root = createHistoricalBitcoinLockRecord(
          createLock({
            uuid: 'renewed-migration-root',
            utxoId: 7,
            status: BitcoinLockStatus.LockFunded,
            createdAt: '2026-01-01T00:00:00Z',
          }),
        );
        root.lockedTargetPrice = 1_000_000n;
        root.liquidityPromised = 1_000_000n;
        root.ratchets = [
          {
            mintAmount: 1_000_000n,
            mintPending: 0n,
            liquidityPromised: 1_000_000n,
            lockedTargetPrice: 1_000_000n,
            securityFee: 0n,
            txFee: 1n,
            burned: 0n,
            blockHeight: 151,
            oracleBitcoinBlockHeight: 500,
          },
        ];
        const renewed: IHistoricalBitcoinLockRecord = {
          ...root,
          uuid: 'renewed-migration-receive',
          utxoId: 8,
          renewedFromLockId: 7,
          renewedAtArgonBlock: 200,
          ratchets: [],
        };
        root.status = BitcoinLockStatus.Releasing;
        root.removalBlockNumber = 205;
        root.removalReason = 'expired';

        if (state === 'closed') {
          renewed.removalBlockNumber = 210;
          renewed.removalReason = 'spent';
        }
        const createdAtArgonBlock = root.createdAtArgonBlock ?? 0;
        const current = new BitcoinFission({
          ownerAccount,
          fissionId: 7,
          liquidId: 7,
          lockId: 8,
          satoshis: repaymentBlock === undefined ? 10_000n : 9_900n,
          microgonsAtTargetPerBtc: 10_000_000_000n,
          liquidityPromised: repaymentBlock === undefined ? 1_000_000n : 990_000n,
          createdAtArgonBlock,
          ratchetNumber: 0,
          lastUpdatedArgonBlock: repaymentBlock ?? createdAtArgonBlock,
        });
        const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount, () =>
          state === 'active' ? [current] : [],
        );
        await recovery.beginHistoryReplay({ replace: true });
        if (repaymentBlock !== undefined) {
          await recovery.recoverBlock(historyBlock(repaymentBlock), [
            historyEvent(163, 'bitcoinFissions', 'FissionRepaid', {
              accountId: ownerAccount,
              fissionId: 7,
              satoshis: 100n,
              liquidityRepaid: 10_000n,
              redemptionAmount: 10_000n,
            }),
          ]);
        }
        if (state === 'closed') {
          await recovery.recoverBlock(historyBlock(210), [
            historyEvent(163, 'bitcoinFissions', 'FissionClosedByLock', {
              accountId: ownerAccount,
              fissionId: 7,
              lockId: 8,
            }),
          ]);
        }
        await publishRecoveredFissions(
          db,
          recovery,
          [root, renewed],
          new Map([
            [7, 7],
            [8, 8],
          ]),
        );
        const record = await db.bitcoinFissionsTable.getByFissionId(ownerAccount, 7);
        expect(record).toMatchObject({
          fissionId: 7,
          lockId: 8,
          satoshis: repaymentBlock === undefined ? 10_000n : 9_900n,
          liquidityPromised: repaymentBlock === undefined ? 1_000_000n : 990_000n,
        });
        if (repaymentBlock === undefined) {
          expect(record?.repayments).toEqual([]);
        } else {
          expect(record?.repayments).toEqual([expect.objectContaining({ satoshis: 100n, liquidityRepaid: 10_000n })]);
        }
        expect(record?.closedAtArgonBlock).toBe(state === 'closed' ? 210 : undefined);
        expect(record?.lastUpdatedArgonBlock).toBe(state === 'closed' ? 210 : (repaymentBlock ?? createdAtArgonBlock));
      } finally {
        await db.close();
      }
    },
  );

  it('uses a migrated Fission ID to restore a closure after current state is gone', async () => {
    const db = await createTestDb();
    const lock = createHistoricalBitcoinLockRecord(
      createLock({
        uuid: 'closed-migrated-fission-lock',
        utxoId: 7,
        status: BitcoinLockStatus.LockFunded,
        createdAt: '2026-01-01T00:00:00Z',
      }),
    );
    lock.securitizedSatoshis = 30_000n;
    lock.satoshis = lock.fundedSatoshis = 30_001n;
    lock.createdAtArgonBlock = 0;
    lock.lockedTargetPrice = 3_000_000n;
    lock.liquidityPromised = 3_000_000n;
    lock.ratchets = [
      {
        mintAmount: 3_000_000n,
        mintPending: 0n,
        liquidityPromised: 3_000_000n,
        lockedTargetPrice: 3_000_000n,
        securityFee: 20n,
        burned: 0n,
        blockHeight: 151,
        oracleBitcoinBlockHeight: 500,
      },
    ];

    const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount);
    await recovery.beginHistoryReplay({ replace: true });
    await recovery.recoverBlock(historyBlock(160), [
      historyEvent(159, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: 7,
        redemptionAmount: 900n,
      }),
    ]);
    const [fission] = await publishRecoveredFissions(db, recovery, [lock], new Map([[7, 70]]));

    expect(fission).toMatchObject({
      origin: 'lock-migration',
      fissionId: 7,
      lockId: 70,
      satoshis: 30_000n,
      microgonsAtTargetPerBtc: 9_999_999_999n,
      closedAtArgonBlock: 160,
      closeReason: 'closed',
      redemptionAmount: 900n,
    });
    expect((await new BitcoinFissionsTable(db).fetchAll(ownerAccount))[0].closedAtArgonBlock).toBe(160);

    // Repair an archived projection saved before the canonical migration fields were corrected.
    await db.bitcoinFissionsTable.replaceRecord({
      ...fission,
      satoshis: 30_001n,
      microgonsAtTargetPerBtc: 3_000_000n,
      lastUpdatedArgonBlock: 151,
    });
    await recovery.beginHistoryReplay({ replace: true });
    await recovery.recoverBlock(historyBlock(160), [
      historyEvent(159, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: 7,
        redemptionAmount: 900n,
      }),
    ]);
    const [repaired] = await publishRecoveredFissions(db, recovery, [lock], new Map([[7, 70]]));
    expect(repaired).toMatchObject({
      satoshis: 30_000n,
      microgonsAtTargetPerBtc: 9_999_999_999n,
      lastUpdatedArgonBlock: 160,
      closedAtArgonBlock: 160,
      redemptionAmount: 900n,
    });

    await db.bitcoinFissionsTable.replaceRecord({
      ...repaired,
      satoshis: 30_001n,
      microgonsAtTargetPerBtc: 3_000_000n,
      lastUpdatedArgonBlock: 180,
      closedAtArgonBlock: 180,
      redemptionAmount: 800n,
    });
    const restarted = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount);
    await restarted.beginHistoryReplay({ replace: true });
    const [preserved] = await publishRecoveredFissions(db, restarted, [lock], new Map([[7, 70]]));
    expect(preserved).toMatchObject({
      satoshis: 30_000n,
      microgonsAtTargetPerBtc: 9_999_999_999n,
      lastUpdatedArgonBlock: 180,
      closedAtArgonBlock: 180,
      redemptionAmount: 800n,
    });
  });

  it('invalidates historical terminal quotes before loading returns while preserving native closures', async () => {
    const { db, migrateToLatest } = await createTestDbAtMigration(41);
    const quote = createFissionRecord({ fissionId: 7, liquidityPromised: 1_000n });
    quote.origin = 'lock-migration';
    quote.ratchets[0].source = 'lock';
    Object.assign(quote, {
      closedAtArgonBlock: 170,
      closeReason: 'lock-spent',
      redemptionAmount: 900n,
      closeTxFee: 0n,
      feeHistoryCompleteThroughBlock: 170,
    });
    const released = { ...quote, fissionId: 8, closeReason: 'closed' as const, closeTxFee: 19n };
    const native = createFissionRecord({ fissionId: 9, liquidityPromised: 1_000n });
    Object.assign(native, {
      closedAtArgonBlock: 170,
      closeReason: 'lock-spent',
      closeTxFee: 0n,
      feeHistoryCompleteThroughBlock: 170,
    });
    try {
      for (const record of [quote, released, native]) {
        await db.execute(
          `INSERT INTO BitcoinFissions (ownerAccount, fissionId, liquidId, lockId, origin, satoshis,
            microgonsAtTargetPerBtc, liquidityPromised, createdAtArgonBlock, ratchetNumber, lastUpdatedArgonBlock,
            closedAtArgonBlock, closeReason, redemptionAmount, closeTxFee, feeHistoryCompleteThroughBlock)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            record.ownerAccount,
            record.fissionId,
            record.liquidId,
            record.lockId,
            record.origin,
            String(record.satoshis),
            String(record.microgonsAtTargetPerBtc),
            String(record.liquidityPromised),
            record.createdAtArgonBlock,
            record.ratchetNumber ?? 0,
            record.lastUpdatedArgonBlock,
            record.closedAtArgonBlock,
            record.closeReason,
            String(record.redemptionAmount ?? 0n),
            String(record.closeTxFee),
            record.feeHistoryCompleteThroughBlock,
          ],
        );
        for (const ratchet of record.ratchets) {
          await db.execute(
            `INSERT INTO BitcoinFissionRatchets (ownerAccount, fissionId, liquidId, lockId, source, sourceRatchetIndex, ratchetNumber,
              microgonsAtTargetPerBtc, liquidityPromised, amountMinted, amountBurned, mintPending, blockNumber)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              record.ownerAccount,
              record.fissionId,
              record.liquidId,
              record.lockId,
              ratchet.source,
              ratchet.sourceRatchetIndex,
              ratchet.ratchetNumber ?? 0,
              String(ratchet.microgonsAtTargetPerBtc),
              String(ratchet.liquidityPromised),
              String(ratchet.amountMinted),
              String(ratchet.amountBurned),
              String(ratchet.mintPending),
              ratchet.blockNumber,
            ],
          );
        }
      }
      await migrateToLatest();
      const rows = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
      const invalidated = rows.find(row => row.fissionId === 7)!;
      expect(invalidated.redemptionAmount).toBeUndefined();
      expect(invalidated.closeTxFee).toBeUndefined();
      expect(invalidated.feeHistoryCompleteThroughBlock).toBeUndefined();
      expect(invalidated.ratchets).toEqual(quote.ratchets);
      expect(rows.find(row => row.fissionId === 8)).toMatchObject({
        redemptionAmount: 900n,
        closeTxFee: 19n,
        feeHistoryCompleteThroughBlock: 170,
      });
      expect(rows.find(row => row.fissionId === 9)).toMatchObject({
        closeTxFee: 0n,
        feeHistoryCompleteThroughBlock: 170,
      });
    } finally {
      await db.close();
    }
  });

  it.each(['released', 'expired'] as const)(
    'reconstructs a completed pre-159 Liquid from its Lock history (%s)',
    async removalReason => {
      const db = await createTestDb();
      const historicalLock = createHistoricalLock({
        accountId: ownerAccount,
        liquidityPromised: 1_000n,
        lockedTargetPrice: 1_000n,
      });
      const pending = await db.bitcoinLocksTable.insertPending({
        uuid: 'completed-migrated-fission-lock',
        status: BitcoinLockStatus.LockIsProcessingOnArgon,
        securitizedSatoshis: 10_000n,
        cosignVersion: 'v1',
        network: 'testnet',
        hdPath: "m/84'/0'/0'",
        vaultId: 1,
      });
      const durable = await db.bitcoinLocksTable.finalizePending({
        uuid: pending.uuid,
        lock: createCurrentLock({ ...toBitcoinLockDetails(historicalLock), lockId: 70 }),
      });
      const lock = createHistoricalBitcoinLockRecord(durable);
      Object.assign(lock, {
        utxoId: 7,
        status: removalReason === 'expired' ? BitcoinLockStatus.Releasing : BitcoinLockStatus.Released,
        satoshis: 10_000n,
        lockedTargetPrice: 1_000n,
        liquidityPromised: 1_000n,
        lockDetails: toBitcoinLockDetails(historicalLock),
        removalBlockNumber: 158,
        removalTick: 540,
        removalBlockHash: '0x158',
        removalBlockTime: new Date('2026-01-02T00:00:00Z'),
        removalExtrinsicIndex: removalReason === 'expired' ? undefined : 3,
        removalReason,
        btcPriceAtRemovalMicrogons: 1_200n,
        ratchets: [
          {
            mintAmount: 1_000n,
            mintPending: 0n,
            liquidityPromised: 1_000n,
            lockedTargetPrice: 1_000n,
            securityFee: 20n,
            txFee: 11n,
            burned: 0n,
            blockHeight: 151,
            tick: 500,
            blockHash: '0x151',
            blockTime: new Date('2026-01-01T00:00:00Z'),
            oracleBitcoinBlockHeight: 500,
          },
        ],
      });

      const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount);
      await recovery.beginHistoryReplay({ replace: true });
      const prepared = await recovery.prepareHistoryReplay(
        [lock],
        new Map([[7, 70]]),
        removalReason === 'expired' ? new Map() : new Map([[7, { redemptionAmount: 900n, closeTxFee: 19n }]]),
      );
      const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
      for (const record of prepared.records)
        await fissions.saveRecoveredRecord(db, record, record.closedAtArgonBlock ?? record.lastUpdatedArgonBlock);
      const [fission] = prepared.records;

      expect(fission).toMatchObject({
        origin: 'lock-migration',
        fissionId: 7,
        lockId: 70,
        createdAtTick: 500,
        createdBlockHash: '0x151',
        createdBlockTime: new Date('2026-01-01T00:00:00Z'),
        closedAtArgonBlock: 158,
        closedAtTick: 540,
        closeReason: removalReason === 'expired' ? 'lock-spent' : 'closed',
        redemptionAmount: removalReason === 'expired' ? undefined : 900n,
        closeTxFee: removalReason === 'expired' ? 0n : 19n,
        btcPriceAtCloseMicrogons: 1_200n,
      });

      const client = {
        consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
        query: {
          bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
          mint: {
            pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
            pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
          },
        },
      } as unknown as ArgonClient;
      const blockWatch = { subscriptionClient: client, start: async () => undefined } as unknown as BlockWatch;
      const owner = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
      await owner.publishRecoveredHistory(await db.bitcoinFissionsTable.fetchAll(ownerAccount));
      expect(owner.getLiquids()[0]).toMatchObject({
        isClosed: true,
        historyTransactionFees: 11n,
        closeTransactionFees: removalReason === 'expired' ? 0n : 19n,
      });
      const restarted = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
      await restarted.load();
      expect(restarted.getLiquids()[0]).toMatchObject({
        isClosed: true,
        historyTransactionFees: 11n,
        closeTransactionFees: removalReason === 'expired' ? 0n : 19n,
      });
      expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].feeHistoryCompleteThroughBlock).toBe(158);
    },
  );

  it('does not let replayed history replace current runtime Fission state', async () => {
    const db = await createTestDb();
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    const current = createCurrentFission();
    const pendingMint = {
      queueIndex: 3n,
      fissionId: current.fissionId,
      lockId: current.lockId,
      ownerAccount,
      remainingAmount: 200n,
      maxAmountPerFrame: 50n,
    };
    const loadedCurrent = new BitcoinFission(current);
    loadedCurrent.pendingMints = [pendingMint];
    fissions.data.fissionsById[current.fissionId] = loadedCurrent;
    fissions.data.activeFissionIds.add(current.fissionId);

    await fissions.recovery.beginHistoryReplay({ replace: true });
    await fissions.recovery.recoverBlock(historyBlock(160), [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: current.fissionId,
        liquidId: current.liquidId,
        lockId: current.lockId,
        satoshis: current.satoshis,
        microgonsAtTargetPerBtc: current.microgonsAtTargetPerBtc,
        liquidityPromised: current.liquidityPromised - 1n,
      }),
    ]);

    await expect(publishRecoveredFissions(db, fissions.recovery)).rejects.toThrow('does not match recovered history');
    expect(fissions.data.fissionsById).toEqual({ [current.fissionId]: loadedCurrent });
    expect(loadedCurrent.pendingMints).toEqual([pendingMint]);
    expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual([]);
  });

  it('resumes active Fission history from SQLite without treating empty close fields as a closure', async () => {
    const db = await createTestDb();
    const current = createCurrentFission();
    const historical = createFissionRecord(current);
    Object.assign(historical, current);
    await db.bitcoinFissionsTable.replaceRecords([historical]);

    const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount, () => [current]);
    await recovery.beginHistoryReplay();

    const [committed] = await publishRecoveredFissions(db, recovery);
    expect(committed).toMatchObject({ fissionId: current.fissionId });
    expect(committed.closedAtArgonBlock).toBeUndefined();

    const [persisted] = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    expect(persisted).toMatchObject({ fissionId: current.fissionId });
    expect(persisted.closedAtArgonBlock).toBeUndefined();
  });

  it('persists Argon ticks for Fission creation, ratchets, and closure', async () => {
    const db = await createTestDb();
    const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount, undefined, {
      blockWatch: { getApi: async () => ({}) } as never,
      currency: { fetchMainchainRatesAtBlock: async () => ({ BTC: 61_000_000n }) } as never,
    });
    await recovery.beginHistoryReplay({ replace: true });
    await recovery.recoverBlock({ ...historyBlock(159), tick: 500 }, [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: 21,
        liquidId: 12,
        lockId: 7,
        satoshis: 10_000n,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 1_000n,
      }),
      historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
        who: ownerAccount,
        actualFee: 11n,
        tip: 0n,
      }),
    ]);
    await recovery.recoverBlock({ ...historyBlock(160), tick: 508 }, [
      historyEvent(159, 'bitcoinFissions', 'FissionRatcheted', {
        accountId: ownerAccount,
        fissionId: 21,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 1_500n,
        liquidityPromised: 1_400n,
        amountMinted: 400n,
        amountBurned: 0n,
      }),
      historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
        who: ownerAccount,
        actualFee: 9n,
        tip: 0n,
      }),
    ]);
    await recovery.recoverBlock({ ...historyBlock(161), tick: 509 }, [
      historyEvent(159, 'mint', 'BitcoinMint', {
        accountId: ownerAccount,
        fissionId: 21,
        lockId: 7,
        amount: 1_400n,
      }),
    ]);
    await recovery.recoverBlock({ ...historyBlock(170), tick: 550 }, [
      historyEvent(159, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: 21,
        redemptionAmount: 900n,
      }),
      historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
        who: ownerAccount,
        actualFee: 7n,
        tip: 0n,
      }),
    ]);
    await publishRecoveredFissions(db, recovery);

    const [fission] = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    expect(fission).toMatchObject({
      createdAtTick: 500,
      closedAtTick: 550,
      closeTxFee: 7n,
      feeHistoryCompleteThroughBlock: 170,
      btcPriceAtCloseMicrogons: 61_000_000n,
    });
    expect(fission.ratchets).toEqual([
      expect.objectContaining({ ratchetNumber: 0, tick: 500, mintPending: 0n, txFee: 11n }),
      expect.objectContaining({ ratchetNumber: 1, tick: 508, mintPending: 0n, txFee: 9n }),
    ]);

    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: { fissionByOwnerAndId: { entries: async () => [] } },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: Object.assign(async () => () => undefined, { multi: async () => [] }),
        },
      },
    } as unknown as ArgonClient;
    const restarted = new BitcoinFissions(Promise.resolve(db), ownerAccount, {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch);
    await restarted.load();

    expect(restarted.getLiquids()).toEqual([
      expect.objectContaining({ historyTransactionFees: 20n, closeTransactionFees: 7n }),
    ]);
  });

  it('distinguishes a complete zero-fee ledger from missing and partial fee history after restart', async () => {
    const db = await createTestDb();
    const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount);
    await recovery.beginHistoryReplay({ replace: true });
    await recovery.recoverBlock(historyBlock(159), [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: 21,
        liquidId: 12,
        lockId: 7,
        satoshis: 5_000n,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 500n,
      }),
      historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
        who: ownerAccount,
        actualFee: 0n,
        tip: 0n,
      }),
    ]);
    await recovery.recoverBlock(historyBlock(160), [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: 22,
        liquidId: 12,
        lockId: 8,
        satoshis: 5_000n,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 500n,
      }),
    ]);
    await recovery.recoverBlock(historyBlock(161), [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: 23,
        liquidId: 13,
        lockId: 9,
        satoshis: 5_000n,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 500n,
      }),
      historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
        who: ownerAccount,
        actualFee: 0n,
        tip: 0n,
      }),
    ]);
    await recovery.recoverBlock(historyBlock(170), [
      historyEvent(159, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: 23,
        redemptionAmount: 500n,
      }),
    ]);
    await publishRecoveredFissions(db, recovery);

    const persisted = await new BitcoinFissionsTable(db).fetchAll(ownerAccount);
    const liquids = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    liquids.data.fissionsById = Object.fromEntries(
      persisted.map(record => [record.fissionId, new BitcoinFission(record)]),
    );

    expect(liquids.getLiquids().find(liquid => liquid.liquidId === 12)?.historyTransactionFees).toBeUndefined();
    expect(persisted.find(record => record.fissionId === 23)?.ratchets[0].txFee).toBe(0n);
    expect(persisted.find(record => record.fissionId === 23)?.closeTxFee).toBeUndefined();
    expect(persisted.find(record => record.fissionId === 23)?.feeHistoryCompleteThroughBlock).toBeUndefined();
    expect(liquids.getLiquids().find(liquid => liquid.liquidId === 13)?.historyTransactionFees).toBeUndefined();
    expect(persisted.find(record => record.fissionId === 22)?.feeHistoryCompleteThroughBlock).toBeUndefined();
  });
});

describe('Bitcoin Fission finalized events', () => {
  it.each([
    { origin: 'created', producer: 'active' },
    { origin: 'created', producer: 'closed' },
    { origin: 'created', producer: 'submitted-close' },
    { origin: 'lock-migration', producer: 'active' },
    { origin: 'lock-migration', producer: 'closed' },
    { origin: 'lock-migration', producer: 'submitted-close' },
  ] as const)(
    'keeps $origin quantities current and repairs missed repayment history through $producer and restart',
    async ({ origin, producer }) => {
      const db = await createTestDb();
      const registry = getOfflineRegistry();
      const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
      const storage = decorateStorage(registry, metadata.asLatest, metadata.version);
      const key = registry.createType('StorageKey', [storage.bitcoinFissions.fissionByOwnerAndId, [ownerAccount, 11]]);
      const seed: IBitcoinFissionRecord = {
        ...createFissionRecord({ fissionId: 11, liquidityPromised: 100n }),
        origin,
        liquidId: 12,
        lockId: 7,
        satoshis: 100n,
        initialSatoshis: 100n,
        microgonsAtTargetPerBtc: 100_000_000n,
        createdAtTick: 159,
        feeHistoryCompleteThroughBlock: 159,
        ratchets: [
          {
            source: origin === 'created' ? 'fission' : 'lock',
            sourceRatchetIndex: 0,
            ratchetNumber: 0,
            microgonsAtTargetPerBtc: origin === 'created' ? 100_000_000n : 100n,
            liquidityPromised: 100n,
            amountMinted: 100n,
            amountBurned: 0n,
            mintPending: 0n,
            txFee: 0n,
            netSecurityFee: 0n,
            securityFee: 0n,
            blockNumber: 159,
            tick: 159,
            blockTime: new Date(historyBlock(159).blockTime),
          },
        ],
      };
      await db.bitcoinFissionsTable.replaceRecords([seed]);
      let current: IBitcoinFission | undefined = { ...seed };
      let head = historyBlock(159);
      let failParent = false;
      const parentState = { ...seed, satoshis: 70n, liquidityPromised: 70n, lastUpdatedArgonBlock: 160 };
      const client = runtimeClient({
        registry,
        consts: { bitcoinFissions: { minimumRatchetPercent: registry.createType('Percent', 5) } },
        query: {
          bitcoinUtxos: { confirmedBitcoinBlockTip: async () => null },
          bitcoinFissions: {
            fissionByOwnerAndId: Object.assign(
              async () => registry.createType('Option<PalletBitcoinFissionsFission>', current),
              {
                entries: async () =>
                  current ? [[key, registry.createType('Option<PalletBitcoinFissionsFission>', current)]] : [],
              },
            ),
          },
          mint: {
            pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
            pendingBitcoinMintsByIndex: Object.assign(async () => undefined, { multi: async () => [] }),
          },
        },
      }) as unknown as ArgonClient;
      const parentClient = runtimeClient({
        registry,
        query: {
          bitcoinFissions: {
            fissionByOwnerAndId: async () => registry.createType('Option<PalletBitcoinFissionsFission>', parentState),
          },
        },
      });
      const missed = historyEvent(161, 'bitcoinFissions', 'FissionRepaid', {
        accountId: ownerAccount,
        fissionId: 11,
        satoshis: 30n,
        liquidityRepaid: 30n,
        redemptionAmount: 30n,
      });
      let latest: RuntimeSystemEventRecord;
      if (producer === 'active') {
        latest = historyEvent(161, 'bitcoinFissions', 'FissionRepaid', {
          accountId: ownerAccount,
          fissionId: 11,
          satoshis: 20n,
          liquidityRepaid: 20n,
          redemptionAmount: 20n,
        });
      } else {
        latest = historyEvent(161, 'bitcoinFissions', 'FissionClosed', {
          accountId: ownerAccount,
          fissionId: 11,
          redemptionAmount: producer === 'closed' ? 70n : 50n,
        });
      }
      latest = { ...latest, phase: { type: 'Initialization' } };
      const earlierInBlock: RuntimeSystemEventRecord = {
        ...historyEvent(161, 'bitcoinFissions', 'FissionRepaid', {
          accountId: ownerAccount,
          fissionId: 11,
          satoshis: 20n,
          liquidityRepaid: 20n,
          redemptionAmount: 20n,
        }),
        phase: { type: 'Initialization' },
      };
      const blockEvents =
        producer === 'submitted-close'
          ? [earlierInBlock, { ...latest, phase: { type: 'ApplyExtrinsic' as const, value: 2 } }]
          : [latest];
      const blockWatch = {
        subscriptionClient: client,
        start: async () => undefined,
        get finalizedBlockHeader() {
          return head;
        },
        getHeader: async () => head,
        getLatestFinalizedSnapshot: async () => ({ block: head, api: client }),
        getEvents: async () => blockEvents,
        getFinalizedApi: async () => client,
        getEventsWithSpec: async (block: IBlockHeaderInfo) => ({
          api: client,
          events: block.blockNumber === 170 ? blockEvents : [],
          specVersion: 161,
        }),
        getApi: async (block: Pick<IBlockHeaderInfo, 'blockNumber'>) => {
          if (block.blockNumber === 169) {
            if (failParent) throw new Error('Parent RPC unavailable');
            return parentClient;
          }
          return client;
        },
      } as unknown as BlockWatch;
      let fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
      try {
        await fissions.load();
        await fissions.recovery.beginHistoryReplay();
        const older = await fissions.recovery.prepareHistoryReplay();
        await fissions.recovery.finishHistoryReplay();
        current =
          producer === 'active'
            ? { ...seed, satoshis: 50n, liquidityPromised: 50n, lastUpdatedArgonBlock: 170 }
            : undefined;
        head = { ...historyBlock(170), blockTime: historyBlock(170).blockTime + 11 * 60_000 };
        failParent = producer === 'closed';
        if (producer === 'closed') {
          const locks = createStore({
            db,
            blockWatch,
            walletKeys: { defaultArgonAddress: ownerAccount } as WalletKeys,
          });
          vi.spyOn(locks.releases, 'recoverPendingOrphanCosignEvents').mockResolvedValue();
          vi.spyOn(locks.releases, 'applyOrphanCosignEvents').mockResolvedValue();
          locks.events.on('fissions:changed', change =>
            fissions.syncFinalizedBlock(change.block, change.events, change.client),
          );
          const incoming = locks as unknown as { checkIncomingArgonBlocks(blocks: IBlockHeaderInfo[]): Promise<void> };
          try {
            await incoming.checkIncomingArgonBlocks([head]);
            expect(locks.data.latestArgonBlock).toBeUndefined();
            expect(fissions.getArchived()).toEqual([]);
            expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].closedAtArgonBlock).toBeUndefined();

            failParent = false;
            await incoming.checkIncomingArgonBlocks([historyBlock(171)]);
            expect(locks.data.latestArgonBlock?.blockNumber).toBe(171);
            expect(fissions.getArchived()[0].satoshis).toBe(70n);
          } finally {
            await locks.shutdown();
          }
        }
        if (producer === 'submitted-close') {
          await fissions.recordFinalizedTransaction({
            tx: { id: 1, blockHeight: 170, blockHash: head.blockHash, blockExtrinsicIndex: 2 },
            txResult: { events: [latest.event] },
          } as unknown as TransactionInfo);
        } else await fissions.syncFinalizedBlock(head, blockEvents, client);

        const expectedSatoshis = producer === 'closed' ? 70n : 50n;
        expect(fissions.getRecords()[0].satoshis).toBe(expectedSatoshis);
        expect(fissions.getRecords()[0].hasCompleteRepaymentHistory).toBe(false);
        const mergedOlder: IBitcoinFissionRecord[] = [];
        for (const record of older.records) {
          mergedOlder.push(await fissions.saveRecoveredRecord(db, record, record.lastUpdatedArgonBlock));
        }
        await fissions.publishRecoveredHistory(mergedOlder);
        expect(fissions.getRecords()[0].satoshis).toBe(expectedSatoshis);

        await fissions.shutdown();
        fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
        await fissions.load();
        expect(fissions.getRecords()[0].hasCompleteRepaymentHistory).toBe(false);
        await fissions.recovery.beginHistoryReplay();
        await fissions.recovery.recoverBlock(historyBlock(160), [missed]);
        await fissions.recovery.recoverBlock(historyBlock(160), [missed]);
        const repaired = await publishRecoveredFissions(db, fissions.recovery, [], new Map(), records =>
          fissions.publishRecoveredHistory(records),
        );
        const persisted = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
        expect(persisted[0]).toMatchObject({
          satoshis: expectedSatoshis,
          initialSatoshis: 100n,
          lastUpdatedArgonBlock: 170,
        });
        expect(repaired[0].repayments?.length).toBe(producer === 'closed' ? 1 : 2);
        expect(fissions.getRecords()[0].hasCompleteRepaymentHistory).toBe(true);
      } finally {
        await fissions.shutdown();
        await db.sql.close();
      }
    },
  );

  it('records finalized Fission creation from the live block stream', async () => {
    const db = await createTestDb();
    const block = { ...historyBlock(159), tick: 500 };
    const current = {
      ...createCurrentFission(),
      fissionId: 21,
      liquidId: 12,
      lockId: 7,
      microgonsAtTargetPerBtc: 1_000n,
      liquidityPromised: 1_000n,
      ratchetNumber: 0,
      lastRatchetTick: block.tick,
      lastUpdatedArgonBlock: block.blockNumber,
    };
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: {
          fissionByOwnerAndId: { entries: async () => [[{ args: [ownerAccount, current.fissionId] }, current]] },
        },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [3], {
            multi: async (ids: number[]) => ids.map(() => [3]),
          }),
          pendingBitcoinMintsByIndex: {
            multi: async () => [
              {
                fissionId: current.fissionId,
                lockId: current.lockId,
                accountId: ownerAccount,
                remainingAmount: 1_000n,
                maxAmountPerFrame: 100n,
              },
            ],
          },
        },
      },
    } as unknown as ArgonClient;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    fissions.data.readiness = 'ready';

    await fissions.syncFinalizedBlock(
      block,
      [
        historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
          accountId: ownerAccount,
          fissionId: 21,
          liquidId: 12,
          lockId: 7,
          satoshis: 10_000n,
          microgonsAtTargetPerBtc: 1_000n,
          liquidityPromised: 1_000n,
        }),
        historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
          who: ownerAccount,
          actualFee: 11n,
          tip: 0n,
        }),
      ],
      client,
    );

    expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual([
      expect.objectContaining({
        fissionId: 21,
        createdAtArgonBlock: block.blockNumber,
        ratchets: [expect.objectContaining({ txFee: 11n })],
      }),
    ]);
    expect(fissions.getAll()).toEqual([
      expect.objectContaining({ fissionId: 21, ratchets: [expect.objectContaining({ txFee: 11n })] }),
    ]);
  });

  it('keeps finalized Fission facts when an older history backfill finishes afterward', async () => {
    const db = await createTestDb();
    let current = {
      ...createCurrentFission(),
      microgonsAtTargetPerBtc: 1_000n,
      liquidityPromised: 1_000n,
      ratchetNumber: 0,
      lastRatchetTick: 500,
      lastUpdatedArgonBlock: 159,
    };
    const client = {
      consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
      query: {
        bitcoinFissions: {
          fissionByOwnerAndId: { entries: async () => [[{ args: [ownerAccount, current.fissionId] }, current]] },
        },
        mint: {
          pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
          pendingBitcoinMintsByIndex: { multi: async () => [] },
        },
      },
    } as unknown as ArgonClient;
    const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount);
    fissions.data.readiness = 'ready';
    const creationEvents = [
      historyEvent(159, 'bitcoinFissions', 'FissionCreated', {
        accountId: ownerAccount,
        fissionId: current.fissionId,
        liquidId: current.liquidId,
        lockId: current.lockId,
        satoshis: current.satoshis,
        microgonsAtTargetPerBtc: 1_000n,
        liquidityPromised: 1_000n,
      }),
    ];
    await fissions.syncFinalizedBlock(historyBlock(159), creationEvents, client);
    await fissions.recovery.beginHistoryReplay({ replace: true });
    await fissions.recovery.recoverBlock(historyBlock(159), creationEvents);
    await fissions.recovery.recoverBlock(historyBlock(160), [
      historyEvent(159, 'bitcoinFissions', 'FissionRatcheted', {
        accountId: ownerAccount,
        fissionId: current.fissionId,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 1_500n,
        liquidityPromised: 1_400n,
        amountMinted: 400n,
        amountBurned: 0n,
      }),
    ]);
    current = {
      ...current,
      microgonsAtTargetPerBtc: 1_500n,
      liquidityPromised: 1_400n,
      ratchetNumber: 1,
      lastRatchetTick: 600,
      lastUpdatedArgonBlock: 160,
    };
    await fissions.refreshCurrent(client);
    const prepared = await fissions.recovery.prepareHistoryReplay();

    current = {
      ...current,
      microgonsAtTargetPerBtc: 1_800n,
      liquidityPromised: 1_700n,
      ratchetNumber: 2,
      lastRatchetTick: 700,
      lastUpdatedArgonBlock: 170,
    };
    await fissions.syncFinalizedBlock(
      historyBlock(170),
      [
        historyEvent(159, 'bitcoinFissions', 'FissionRatcheted', {
          accountId: ownerAccount,
          fissionId: current.fissionId,
          ratchetNumber: 2,
          microgonsAtTargetPerBtc: current.microgonsAtTargetPerBtc,
          liquidityPromised: current.liquidityPromised,
          amountMinted: 300n,
          amountBurned: 0n,
        }),
        historyEvent(159, 'transactionPayment', 'TransactionFeePaid', {
          who: ownerAccount,
          actualFee: 11n,
          tip: 0n,
        }),
      ],
      client,
    );
    const published = fissions.getAll()[0];
    const pendingMint = {
      queueIndex: 3n,
      fissionId: current.fissionId,
      lockId: current.lockId,
      ownerAccount,
      remainingAmount: 200n,
      maxAmountPerFrame: 50n,
    };
    published.pendingMints = [pendingMint];
    published.ratchets[0].txFee = 13n;
    prepared.records[0].ratchets[0].securityFee = 5n;

    await db.transaction(async transaction => {
      for (const record of prepared.records)
        await fissions.saveRecoveredRecord(transaction, record, record.lastUpdatedArgonBlock);
    });
    const restarted = new BitcoinFissions(Promise.resolve(db), ownerAccount, {
      subscriptionClient: client,
      start: async () => undefined,
    } as unknown as BlockWatch);
    await restarted.load();
    expect(restarted.getAll()[0]).toMatchObject({
      lastUpdatedArgonBlock: 170,
      ratchets: [
        expect.objectContaining({ ratchetNumber: 0, blockNumber: 159, securityFee: 5n }),
        expect.objectContaining({ ratchetNumber: 1, blockNumber: 160 }),
        expect.objectContaining({ ratchetNumber: 2, blockNumber: 170, txFee: 11n }),
      ],
    });

    await fissions.publishRecoveredHistory(prepared.records);
    expect(fissions.getAll()[0]).toBe(published);
    expect(fissions.getAll()[0]).toMatchObject({
      lastUpdatedArgonBlock: 170,
      ratchets: [
        expect.objectContaining({ ratchetNumber: 0, blockNumber: 159, securityFee: 5n, txFee: 13n }),
        expect.objectContaining({ ratchetNumber: 1, blockNumber: 160 }),
        expect.objectContaining({ ratchetNumber: 2, blockNumber: 170, txFee: 11n }),
      ],
    });
    expect(fissions.getAll()[0].pendingMints).toEqual([pendingMint]);

    await fissions.recovery.finishHistoryReplay();
    const [record] = await db.bitcoinFissionsTable.fetchAll(ownerAccount);

    expect(fissions.getAll()[0]).toBe(published);
    expect(record).toMatchObject({
      fissionId: current.fissionId,
      ratchetNumber: 2,
      lastUpdatedArgonBlock: 170,
      microgonsAtTargetPerBtc: current.microgonsAtTargetPerBtc,
      liquidityPromised: current.liquidityPromised,
    });
    expect(record.ratchets).toEqual([
      expect.objectContaining({ ratchetNumber: 0, blockNumber: 159 }),
      expect.objectContaining({ ratchetNumber: 1, blockNumber: 160 }),
      expect.objectContaining({ ratchetNumber: 2, blockNumber: 170, txFee: 11n }),
    ]);
    expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual([
      expect.objectContaining({
        fissionId: current.fissionId,
        ratchetNumber: 2,
        lastUpdatedArgonBlock: 170,
        ratchets: [
          expect.objectContaining({ ratchetNumber: 0, blockNumber: 159 }),
          expect.objectContaining({ ratchetNumber: 1, blockNumber: 160 }),
          expect.objectContaining({ ratchetNumber: 2, blockNumber: 170, txFee: 11n }),
        ],
      }),
    ]);
  });
});

it('uses block event positions when a submitted ratchet follows a reservation in the same block', async () => {
  const db = await createTestDb();
  const original = {
    ...createFissionRecord({ fissionId: 7, liquidityPromised: 1_000n }),
    initialSatoshis: 100n,
    satoshis: 100n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
  };
  original.ratchets[0].microgonsAtTargetPerBtc = 1_000_000_000n;
  await db.bitcoinFissionsTable.replaceRecord(original);
  const block = historyBlock(160);
  const reservation = {
    ...historyEvent(167, 'bitcoinFissions', 'FissionRepaymentReserved', {
      accountId: ownerAccount,
      fissionId: 7,
      reservedFissionId: 8,
      gatewayActivityNonce: 91n,
      satoshis: 40n,
      liquidityPromised: 400n,
    }),
    phase: { type: 'ApplyExtrinsic' as const, value: 2 },
  };
  const ratchet = {
    ...historyEvent(167, 'bitcoinFissions', 'FissionRatcheted', {
      accountId: ownerAccount,
      fissionId: 7,
      ratchetNumber: 1,
      microgonsAtTargetPerBtc: 1_500_000_000n,
      liquidityPromised: 900n,
      amountMinted: 300n,
      amountBurned: 0n,
    }),
    phase: { type: 'ApplyExtrinsic' as const, value: 5 },
  };
  const preceding = Array.from({ length: 20 }, () =>
    historyEvent(167, 'transactionPayment', 'TransactionFeePaid', {
      who: ownerAccount,
      actualFee: 0n,
      tip: 0n,
    }),
  );
  const events = [...preceding, reservation, ratchet];
  const current = [
    { ...original, satoshis: 60n, liquidityPromised: 900n, microgonsAtTargetPerBtc: 1_500_000_000n, ratchetNumber: 1 },
    { ...original, fissionId: 8, satoshis: 40n, liquidityPromised: 400n },
  ].map(fission => ({ ...fission, lastUpdatedArgonBlock: 160 }));
  const client = {
    consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
    query: {
      bitcoinFissions: {
        fissionByOwnerAndId: {
          entries: async () => current.map(value => [{ args: [ownerAccount, value.fissionId] }, value]),
        },
      },
      mint: {
        pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
        pendingBitcoinMintsByIndex: { multi: async () => [] },
      },
    },
  } as unknown as ArgonClient;
  const blockWatch = {
    subscriptionClient: client,
    start: async () => undefined,
    getHeader: async () => block,
    getEvents: async () => events,
    getApi: async () => client,
    getLatestFinalizedSnapshot: async () => ({ api: client }),
  } as unknown as BlockWatch;
  const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
  await fissions.load();
  await fissions.recordFinalizedTransaction({
    tx: { id: 1, blockHeight: 160, blockHash: block.blockHash, blockExtrinsicIndex: 5 },
    txResult: { events: [ratchet.event] },
  } as unknown as TransactionInfo);

  const records = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
  expect(records[0].ratchets.at(-1)).toMatchObject({ eventIndex: 21, extrinsicIndex: 5 });
  expect(records).toHaveLength(2);
  expect(records[1]).toMatchObject({ microgonsAtTargetPerBtc: 1_000_000_000n, ratchetNumber: 0 });
  await fissions.syncFinalizedBlock(block, events, client);
  expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0].ratchets.at(-1)?.eventIndex).toBe(21);
  await fissions.recovery.beginHistoryReplay();
  await fissions.recovery.recoverBlock(block, [...preceding, reservation]);
  const repaired = await publishRecoveredFissions(db, fissions.recovery);
  expect(repaired[0]).toMatchObject({ satoshis: 60n, liquidityPromised: 900n });
  expect(repaired[1]).toMatchObject({
    satoshis: 40n,
    liquidityPromised: 400n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
  });
  await fissions.shutdown();
  await db.close();
});

it.each(['startup', 'settlement'] as const)('repairs missed reservation origins before %s publishes', async timing => {
  const db = await createTestDb();
  const original = {
    ...createFissionRecord({ fissionId: 7, liquidityPromised: 1_000n }),
    initialSatoshis: 100n,
    satoshis: 100n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
  };
  original.ratchets[0].microgonsAtTargetPerBtc = 1_000_000_000n;
  await db.bitcoinFissionsTable.replaceRecord(original);
  const initial: IBitcoinFission = {
    ...createCurrentFission(),
    fissionId: 7,
    liquidId: 7,
    lockId: 7,
    satoshis: 100n,
    liquidityPromised: 1_000n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
    ratchetNumber: 0,
    lastUpdatedArgonBlock: 159,
  };
  const sourceSatoshis = timing === 'startup' ? 40n : 60n;
  const remainder = {
    ...initial,
    satoshis: sourceSatoshis,
    liquidityPromised: sourceSatoshis * 10n,
    lastUpdatedArgonBlock: timing === 'startup' ? 161 : 160,
  };
  const reserved = { ...initial, fissionId: 8, satoshis: 40n, liquidityPromised: 400n, lastUpdatedArgonBlock: 160 };
  const second = { ...initial, fissionId: 9, satoshis: 20n, liquidityPromised: 200n, lastUpdatedArgonBlock: 161 };
  const admitted = timing === 'startup' ? [remainder, reserved, second] : [remainder, reserved];
  let current = timing === 'startup' ? admitted : [initial];
  let pending = timing === 'startup' ? [8, 9] : [];
  let head = historyBlock(timing === 'startup' ? 161 : 159);
  const reservations = new Map(
    [160, 161].map((number, index) => [
      number,
      [
        historyEvent(167, 'bitcoinFissions', 'FissionRepaymentReserved', {
          accountId: ownerAccount,
          fissionId: 7,
          reservedFissionId: 8 + index,
          gatewayActivityNonce: BigInt(91 + index),
          satoshis: index === 0 ? 40n : 20n,
          liquidityPromised: index === 0 ? 400n : 200n,
        }),
      ],
    ]),
  );
  const client = {
    consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
    query: {
      bitcoinFissions: {
        fissionByOwnerAndId: {
          entries: async () => current.map(value => [{ args: [ownerAccount, value.fissionId] }, value]),
        },
        reservedFissionIdsByOwnerLiquidAndGatewayNonce: {
          entries: async () => pending.map(id => [{ args: [[ownerAccount, 7n], BigInt(83 + id)] }, [id]]),
        },
      },
      stabilizerBuys: {
        pendingLiquidRepayCountByAccountAndLiquid: {
          entries: async () => (pending.length ? [[{ args: [ownerAccount, 7] }, pending.length]] : []),
        },
      },
      mint: {
        pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
        pendingBitcoinMintsByIndex: { multi: async () => [] },
      },
    },
  } as unknown as ArgonClient;
  const parentClient = {
    query: {
      bitcoinFissions: {
        fissionByOwnerAndId: async (_owner: string, id: number) => admitted.find(value => value.fissionId === id),
      },
    },
  } as unknown as ArgonClient;
  const blockWatch = {
    subscriptionClient: client,
    start: async () => undefined,
    get finalizedBlockHeader() {
      return head;
    },
    getHeader: async (number: number) => historyBlock(number),
    getEventsWithSpec: async (block: IBlockHeaderInfo) => ({
      api: client,
      events: reservations.get(block.blockNumber) ?? [],
      specVersion: 167,
    }),
    getApi: async (block: Pick<IBlockHeaderInfo, 'blockNumber'>) => (block.blockNumber === 161 ? parentClient : client),
    getLatestFinalizedSnapshot: async () => ({ api: client }),
  } as unknown as BlockWatch;
  const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
  await fissions.load();
  if (timing === 'startup') {
    const rows = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    expect(rows.map(value => value.satoshis)).toEqual([40n, 40n, 20n]);
    expect(rows[0].repaymentReservations).toHaveLength(2);
    expect(fissions.getAll().filter(value => value.origin === 'repayment-reservation')).toHaveLength(2);
  }
  head = historyBlock(162);
  current = admitted.filter(value => value.fissionId !== 8);
  pending = pending.filter(id => id !== 8);
  await fissions.syncFinalizedBlock(
    head,
    [
      historyEvent(167, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: 8,
        redemptionAmount: 400n,
      }),
    ],
    client,
  );
  const settled = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
  expect(settled.find(value => value.fissionId === 8)).toMatchObject({
    origin: 'repayment-reservation',
    satoshis: 40n,
    liquidityPromised: 400n,
    closedAtArgonBlock: 162,
    repayments: [],
  });
  head = historyBlock(163);
  current = current.map(value =>
    value.fissionId === 7
      ? {
          ...value,
          ratchetNumber: 1,
          microgonsAtTargetPerBtc: 1_500_000_000n,
          liquidityPromised: sourceSatoshis * 15n,
          lastUpdatedArgonBlock: 163,
        }
      : value,
  );
  await fissions.syncFinalizedBlock(
    head,
    [
      historyEvent(167, 'bitcoinFissions', 'FissionRatcheted', {
        accountId: ownerAccount,
        fissionId: 7,
        ratchetNumber: 1,
        microgonsAtTargetPerBtc: 1_500_000_000n,
        liquidityPromised: sourceSatoshis * 15n,
        amountMinted: sourceSatoshis * 5n,
        amountBurned: 0n,
      }),
    ],
    client,
  );
  expect(fissions.getAll().find(value => value.fissionId === 7)?.ratchetNumber).toBe(1);
  expect(fissions.getLiquids()[0].originalSatoshis).toBe(100n);
  expect(fissions.getLiquids()[0].history.at(-1)?.liquidityUnlocked).toBe(sourceSatoshis * 5n);
  await fissions.shutdown();
  await db.close();
});

it.each([false, true])('allows empty-database recovery during a pending reservation (full: %s)', async full => {
  const db = await createTestDb();
  const original: IBitcoinFission = {
    ...createCurrentFission(),
    fissionId: 7,
    liquidId: 7,
    lockId: 7,
    satoshis: 100n,
    liquidityPromised: 1_000n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
    ratchetNumber: 0,
    lastUpdatedArgonBlock: 159,
  };
  const reservedId = full ? 7 : 8;
  const reservedSatoshis = full ? 100n : 40n;
  const reserved = {
    ...original,
    fissionId: reservedId,
    satoshis: reservedSatoshis,
    liquidityPromised: reservedSatoshis * 10n,
    lastUpdatedArgonBlock: full ? 159 : 160,
  };
  const admitted = full
    ? [reserved]
    : [{ ...original, satoshis: 60n, liquidityPromised: 600n, lastUpdatedArgonBlock: 160 }, reserved];
  let current = admitted;
  let pending = true;
  let head = historyBlock(161);
  const creation = historyEvent(167, 'bitcoinFissions', 'FissionCreated', {
    accountId: ownerAccount,
    fissionId: 7,
    liquidId: 7,
    lockId: 7,
    satoshis: 100n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
    liquidityPromised: 1_000n,
  });
  const reservation = historyEvent(167, 'bitcoinFissions', 'FissionRepaymentReserved', {
    accountId: ownerAccount,
    fissionId: 7,
    reservedFissionId: reservedId,
    gatewayActivityNonce: 91n,
    satoshis: reservedSatoshis,
    liquidityPromised: reservedSatoshis * 10n,
  });
  const client = {
    consts: { bitcoinFissions: { minimumRatchetPercent: new BigNumber(0.05) } },
    query: {
      bitcoinFissions: {
        fissionByOwnerAndId: {
          entries: async () => current.map(value => [{ args: [ownerAccount, value.fissionId] }, value]),
        },
        reservedFissionIdsByOwnerLiquidAndGatewayNonce: {
          entries: async () => (pending ? [[{ args: [[ownerAccount, 7n], 91n] }, [reservedId]]] : []),
        },
      },
      stabilizerBuys: {
        pendingLiquidRepayCountByAccountAndLiquid: {
          entries: async () => (pending ? [[{ args: [ownerAccount, 7] }, 1n]] : []),
        },
      },
      mint: {
        pendingMintIndicesByLockId: Object.assign(async () => [], { multi: async () => [] }),
        pendingBitcoinMintsByIndex: { multi: async () => [] },
      },
    },
  } as unknown as ArgonClient;
  const parentClient = {
    query: { bitcoinFissions: { fissionByOwnerAndId: async () => reserved } },
  } as unknown as ArgonClient;
  const blockWatch = {
    subscriptionClient: client,
    start: async () => undefined,
    get finalizedBlockHeader() {
      return head;
    },
    getHeader: async (number: number) => historyBlock(number),
    getEventsWithSpec: async (block: IBlockHeaderInfo) => ({
      api: client,
      specVersion: 167,
      events: block.blockNumber === 159 ? [creation] : [reservation],
    }),
    getApi: async () => parentClient,
  } as unknown as BlockWatch;
  const fissions = new BitcoinFissions(Promise.resolve(db), ownerAccount, blockWatch);
  await expect(fissions.load()).resolves.toBeUndefined();
  await expect(fissions.currentLoadPromise).resolves.toBeUndefined();
  expect(fissions.data.readiness).toBe('ready');
  expect(fissions.getLiquids()[0].satoshis).toBe(100n);
  expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual([]);

  await fissions.recovery.beginHistoryReplay({ replace: true });
  await fissions.recovery.recoverBlock(historyBlock(159), [creation]);
  await fissions.recovery.recoverBlock(historyBlock(160), [reservation]);
  await publishRecoveredFissions(db, fissions.recovery, [], new Map(), records =>
    fissions.publishRecoveredHistory(records),
  );
  expect(fissions.getLiquids()[0].originalSatoshis).toBe(100n);
  expect(fissions.getLiquids()[0].satoshis).toBe(100n);
  expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount)).map(value => value.satoshis)).toEqual(
    full ? [100n] : [60n, 40n],
  );

  current = admitted.filter(value => value.fissionId !== reservedId);
  pending = false;
  head = historyBlock(162);
  await fissions.syncFinalizedBlock(
    head,
    [
      historyEvent(167, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: reservedId,
        redemptionAmount: reservedSatoshis * 10n,
      }),
    ],
    client,
  );
  expect(await db.bitcoinFissionsTable.getByFissionId(ownerAccount, reservedId)).toMatchObject({
    satoshis: reservedSatoshis,
    closedAtArgonBlock: 162,
    repayments: [],
  });
  expect(fissions.getLiquids()[0].satoshis).toBe(full ? 0n : 60n);
  await fissions.shutdown();
  await db.close();
});

it('quarantines a missing reservation source without losing another Lock history', async () => {
  const db = await createTestDb();
  const original: IBitcoinFission = {
    ...createCurrentFission(),
    fissionId: 7,
    liquidId: 7,
    lockId: 7,
    satoshis: 60n,
    liquidityPromised: 600n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
    ratchetNumber: 0,
    createdAtArgonBlock: 0,
    lastUpdatedArgonBlock: 160,
  };
  const unrelated = {
    ...original,
    fissionId: 9,
    liquidId: 9,
    lockId: 9,
    satoshis: 100n,
    liquidityPromised: 1_000n,
    createdAtArgonBlock: 159,
    lastUpdatedArgonBlock: 159,
  };
  const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount, () => [original, unrelated]);
  await recovery.beginHistoryReplay({ replace: true });
  await recovery.recoverBlock(historyBlock(159), [
    historyEvent(167, 'bitcoinFissions', 'FissionCreated', {
      accountId: ownerAccount,
      fissionId: 9,
      liquidId: 9,
      lockId: 9,
      satoshis: 100n,
      microgonsAtTargetPerBtc: 1_000_000_000n,
      liquidityPromised: 1_000n,
    }),
  ]);
  await recovery.recoverBlock(historyBlock(160), [
    historyEvent(167, 'bitcoinFissions', 'FissionRepaymentReserved', {
      accountId: ownerAccount,
      fissionId: 7,
      reservedFissionId: 8,
      gatewayActivityNonce: 91n,
      satoshis: 40n,
      liquidityPromised: 400n,
    }),
  ]);
  await recovery.recoverBlock(historyBlock(161), [
    historyEvent(167, 'bitcoinFissions', 'FissionClosed', {
      accountId: ownerAccount,
      fissionId: 8,
      redemptionAmount: 400n,
    }),
  ]);
  await expect(publishRecoveredFissions(db, recovery)).rejects.toThrow('history for lock 7');
  expect((await db.bitcoinFissionsTable.fetchAll(ownerAccount)).map(value => value.fissionId)).toEqual([9]);
  await db.close();
});

it('retains a migrated reserved child native zero birth after its remainder closes', async () => {
  const db = await createTestDb();
  const lock = createHistoricalBitcoinLockRecord(
    createLock({
      uuid: 'zero-birth-reservation',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01T00:00:00Z',
    }),
  );
  lock.createdAtArgonBlock = 100;
  lock.securitizedSatoshis = lock.satoshis = lock.fundedSatoshis = 100n;
  lock.lockedTargetPrice = lock.liquidityPromised = 1_000n;
  lock.ratchets = [
    {
      mintAmount: 1_000n,
      mintPending: 0n,
      liquidityPromised: 1_000n,
      lockedTargetPrice: 1_000n,
      securityFee: 0n,
      txFee: 0n,
      burned: 0n,
      blockHeight: 150,
      oracleBitcoinBlockHeight: 500,
    },
  ];
  const child: IBitcoinFission = {
    ...createCurrentFission(),
    fissionId: 8,
    liquidId: 7,
    lockId: 7,
    satoshis: 40n,
    liquidityPromised: 400n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
    ratchetNumber: 0,
    createdAtArgonBlock: 0,
    lastUpdatedArgonBlock: 160,
  };
  const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount, () => [child]);
  await recovery.beginHistoryReplay({ replace: true });
  await recovery.recoverBlock(historyBlock(160), [
    historyEvent(167, 'bitcoinFissions', 'FissionRepaymentReserved', {
      accountId: ownerAccount,
      fissionId: 7,
      reservedFissionId: 8,
      gatewayActivityNonce: 91n,
      satoshis: 40n,
      liquidityPromised: 400n,
    }),
  ]);
  await recovery.recoverBlock(historyBlock(161), [
    historyEvent(167, 'bitcoinFissions', 'FissionClosed', {
      accountId: ownerAccount,
      fissionId: 7,
      redemptionAmount: 600n,
    }),
  ]);
  const records = await publishRecoveredFissions(db, recovery, [lock]);
  expect(records.find(value => value.fissionId === 8)).toMatchObject({
    origin: 'repayment-reservation',
    createdAtArgonBlock: 0,
    satoshis: 40n,
    liquidityPromised: 400n,
  });
  await db.close();
});

it.each([
  { origin: 'created' as const, ratchetBlock: 161 },
  { origin: 'created' as const, ratchetBlock: 160 },
  { origin: 'lock-migration' as const, ratchetBlock: 161 },
])(
  'recovers $origin reservation and ratchet at block $ratchetBlock without new capital or mints',
  async ({ origin, ratchetBlock }) => {
    const db = await createTestDb();
    const original = {
      ...createFissionRecord({ fissionId: 7, liquidityPromised: 1_000n }),
      origin,
      satoshis: 100n,
      initialSatoshis: 100n,
      microgonsAtTargetPerBtc: 1_000_000_000n,
    };
    original.ratchets[0].microgonsAtTargetPerBtc = 1_000_000_000n;
    if (origin === 'lock-migration') {
      original.ratchets[0].source = 'lock';
      original.ratchets[0].microgonsAtTargetPerBtc = 1_000n;
      delete original.ratchets[0].ratchetNumber;
    }
    await db.bitcoinFissionsTable.replaceRecord(original);

    const reservation = historyEvent(167, 'bitcoinFissions', 'FissionRepaymentReserved', {
      accountId: ownerAccount,
      fissionId: 7,
      reservedFissionId: 8,
      gatewayActivityNonce: 91n,
      satoshis: 40n,
      liquidityPromised: 400n,
    });
    const recovery = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount);
    await recovery.beginHistoryReplay();
    const ratchet = historyEvent(167, 'bitcoinFissions', 'FissionRatcheted', {
      accountId: ownerAccount,
      fissionId: 7,
      ratchetNumber: 1,
      microgonsAtTargetPerBtc: 1_500_000_000n,
      liquidityPromised: 900n,
      amountMinted: 300n,
      amountBurned: 0n,
    });
    if (ratchetBlock === 160) {
      await recovery.recoverBlock(historyBlock(160), [reservation, ratchet]);
    } else {
      await recovery.recoverBlock(historyBlock(160), [reservation]);
      await recovery.recoverBlock(historyBlock(ratchetBlock), [ratchet]);
    }
    // A duplicate older observation must not replace either portion's newer state.
    await recovery.recoverBlock(historyBlock(160), [reservation]);
    const beforePublication = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    await db.execute(`CREATE TRIGGER RejectReservedFission BEFORE INSERT ON BitcoinFissions
      WHEN NEW.fissionId = 8 BEGIN SELECT RAISE(ABORT, 'reserved write failed'); END`);
    await expect(publishRecoveredFissions(db, recovery)).rejects.toThrow('reserved write failed');
    expect(await db.bitcoinFissionsTable.fetchAll(ownerAccount)).toEqual(beforePublication);
    await db.execute('DROP TRIGGER RejectReservedFission');
    await publishRecoveredFissions(db, recovery);

    const records = await db.bitcoinFissionsTable.fetchAll(ownerAccount);
    const fissions = records.map(record => new BitcoinFission(record));
    const [liquid] = createBitcoinLiquids({ fissions });
    expect(fissions.map(value => value.satoshis)).toEqual([60n, 40n]);
    expect(fissions.map(value => value.liquidityPromised)).toEqual([900n, 400n]);
    expect(fissions.every(value => value.hasCompleteRepaymentHistory)).toBe(true);
    expect(liquid.originalSatoshis).toBe(100n);
    expect(liquid.history).toHaveLength(2);
    expect(liquid.history[1]).toMatchObject({
      liabilityBefore: 1_000n,
      liabilityAfter: 1_300n,
      liquidityUnlocked: 300n,
    });
    expect(fissions[0].repaymentReservations).toHaveLength(1);
    expect(fissions[1]).toMatchObject({
      origin: 'repayment-reservation',
      originalFissionId: 7,
      ratchets: [],
      repayments: [],
      microgonsAtTargetPerBtc: 1_000_000_000n,
      ratchetNumber: 0,
    });
    expect(fissions.flatMap(value => value.ratchets).reduce((sum, value) => sum + value.amountMinted, 0n)).toBe(1_300n);

    // A command can persist a newer current snapshot before ambient reservation history arrives.
    await db.bitcoinFissionsTable.replaceRecord({ ...records[0], repaymentReservations: [] });
    await db.execute('DELETE FROM BitcoinFissions WHERE ownerAccount = ? AND fissionId = 8', [ownerAccount]);
    const incremental = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount, () => fissions);
    await incremental.beginHistoryReplay();
    await incremental.recoverBlock(historyBlock(160), [reservation]);
    const repaired = await publishRecoveredFissions(db, incremental);
    expect(repaired[0]).toMatchObject({
      satoshis: 60n,
      liquidityPromised: 900n,
      ratchetNumber: 1,
      microgonsAtTargetPerBtc: 1_500_000_000n,
    });
    expect(repaired[1]).toMatchObject({
      satoshis: 40n,
      liquidityPromised: 400n,
      ratchetNumber: 0,
      microgonsAtTargetPerBtc: 1_000_000_000n,
    });

    const closing = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount);
    await closing.beginHistoryReplay();
    await closing.recoverBlock(historyBlock(162), [
      historyEvent(167, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: 7,
        redemptionAmount: 750n,
      }),
    ]);
    await publishRecoveredFissions(db, closing);
    const closedSource = (await db.bitcoinFissionsTable.fetchAll(ownerAccount))[0];
    await db.bitcoinFissionsTable.replaceRecord({ ...closedSource, repaymentReservations: [] });
    await db.execute('DELETE FROM BitcoinFissions WHERE ownerAccount = ? AND fissionId = 8', [ownerAccount]);
    const repeated = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount, () => [fissions[1]]);
    await repeated.beginHistoryReplay();
    await repeated.recoverBlock(historyBlock(160), [reservation]);
    await repeated.recoverBlock(historyBlock(160), [reservation]);
    const retained = await publishRecoveredFissions(db, repeated);
    expect(retained[0].closedAtArgonBlock).toBe(162);
    expect(retained[1].closedAtArgonBlock).toBeUndefined();

    const restarted = new BitcoinFissionRecovery(Promise.resolve(db), ownerAccount);
    await restarted.beginHistoryReplay();
    await restarted.recoverBlock(historyBlock(163), [
      historyEvent(167, 'bitcoinFissions', 'FissionClosed', {
        accountId: ownerAccount,
        fissionId: 8,
        redemptionAmount: 350n,
      }),
    ]);
    await publishRecoveredFissions(db, restarted);
    const settled = (await db.bitcoinFissionsTable.fetchAll(ownerAccount)).map(record => new BitcoinFission(record));
    expect(settled[0]).toMatchObject({ satoshis: 60n, liquidityPromised: 900n });
    expect(settled[1]).toMatchObject({
      satoshis: 40n,
      liquidityPromised: 400n,
      closedAtArgonBlock: 163,
      repayments: [],
    });
    expect(settled.every(value => value.hasCompleteRepaymentHistory)).toBe(true);
    const settledLiquid = createBitcoinLiquids({ fissions: settled })[0];
    expect(settledLiquid.originalSatoshis).toBe(100n);
    expect(settledLiquid.activeFissions).toEqual([]);
    await db.close();
  },
);

function createFissionRecord({
  fissionId,
  liquidityPromised,
}: {
  fissionId: number;
  liquidityPromised: bigint;
}): IBitcoinFissionRecord {
  const createdAt = new Date('2026-01-01T00:00:00Z');
  return {
    origin: 'created',
    ownerAccount,
    fissionId,
    liquidId: fissionId,
    lockId: fissionId,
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
    createdBlockHash: '0x159',
    createdBlockTime: createdAt,
    createdExtrinsicIndex: 2,
    createdAt,
    updatedAt: createdAt,
  };
}

function createCurrentFission(): IBitcoinFission {
  return {
    ownerAccount,
    fissionId: 11,
    liquidId: 12,
    lockId: 7,
    satoshis: 10_000n,
    microgonsAtTargetPerBtc: 1_600n,
    liquidityPromised: 1_500n,
    createdAtArgonBlock: 159,
    ratchetNumber: 1,
    lastRatchetTick: 600,
    lastUpdatedArgonBlock: 160,
  };
}
