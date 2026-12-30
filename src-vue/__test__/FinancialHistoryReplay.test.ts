import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BitcoinFission, NetworkConfig } from '@argonprotocol/apps-core';
import { getOfflineRegistry, Keyring, type FrameSystemEventRecord } from '@argonprotocol/mainchain';
import type { Vec } from '@polkadot/types-codec';
import { hexToU8a, u8aConcat } from '@polkadot/util';
import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import rootPackage from '../../package.json' with { type: 'json' };
import { AccountActivityDecoder } from '../../indexer/src/AccountActivity.ts';
import { BitcoinFissionRecovery } from '../lib/recovery/BitcoinFissions.ts';
import { BitcoinFissions, createBitcoinLiquids } from '../lib/BitcoinFissions.ts';
import { createTestDb } from './helpers/db.ts';
import { IndexerDb } from '../../indexer/src/IndexerDb.ts';
import { createFinancialHistoryReplayTables, recoverFinancialHistoryReplayCapture } from './FinancialHistoryReplay.ts';
import { CapturedHistoryReader } from './helpers/CapturedHistoryReader.ts';

describe('Financial history replay capture', () => {
  let temporaryDirectory: string | undefined;

  afterEach(async () => {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  });

  it('replays spec 167 reservation splits from captured SCALE events', async () => {
    temporaryDirectory = await mkdtemp(Path.join(tmpdir(), 'financial-history-reservations-'));
    const corpusPath = Path.join(temporaryDirectory, 'replay.db');
    const indexer = new IndexerDb(corpusPath);
    const registry = getOfflineRegistry();
    const source = await readRuntimeSource(rootPackage.resolutions['@argonprotocol/mainchain']);
    indexer.recordRuntimeMetadata({
      specVersion: 167,
      blockHash: new Uint8Array(32).fill(1),
      metadata: hexToU8a(JSON.parse(source.metadataSource!).result),
    });
    const accountId = new Keyring({ type: 'sr25519' }).addFromUri('//CorpusReservationOwner').address;
    const pallet = registry.metadata.pallets.find(pallet => pallet.name.toString() === 'BitcoinFissions')!;
    const events = [
      {
        FissionCreated: {
          accountId,
          fissionId: 7,
          liquidId: 7,
          lockId: 7,
          satoshis: 100n,
          microgonsAtTargetPerBtc: 1_000_000_000n,
          liquidityPromised: 1_000n,
        },
      },
      {
        FissionRepaymentReserved: {
          accountId,
          fissionId: 7,
          reservedFissionId: 8,
          gatewayActivityNonce: 91n,
          satoshis: 40n,
          liquidityPromised: 400n,
        },
      },
      {
        FissionRatcheted: {
          accountId,
          fissionId: 7,
          ratchetNumber: 1,
          microgonsAtTargetPerBtc: 1_500_000_000n,
          liquidityPromised: 900n,
          amountMinted: 300n,
          amountBurned: 0n,
        },
      },
    ];
    for (const [index, event] of events.entries()) {
      const palletEvent = registry.createType('PalletBitcoinFissionsEvent', event);
      const records = registry.createType<Vec<FrameSystemEventRecord>>('Vec<FrameSystemEventRecord>', [
        {
          phase: { ApplyExtrinsic: 2 },
          event: u8aConcat(new Uint8Array([pallet.index.toNumber()]), palletEvent.toU8a()),
          topics: [],
        },
      ]);
      const activity = new AccountActivityDecoder().decode({
        specVersion: 167,
        eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: records.map(record => record.event) }],
      });
      indexer.recordBlocks([
        {
          ...activity,
          blockNumber: index + 1,
          blockHash: new Uint8Array(32).fill(index + 1),
          specVersion: 167,
          systemEvents: records.toU8a(),
        },
      ]);
    }
    indexer.close();
    const corpus = new DatabaseSync(corpusPath);
    createFinancialHistoryReplayTables(corpus);
    for (let blockNumber = 1; blockNumber <= events.length; blockNumber++) {
      corpus
        .prepare('INSERT INTO RecoveryHeaders (blockNumber, blockTime, tick, author) VALUES (?, ?, ?, ?)')
        .run(blockNumber, blockNumber * 1_000, blockNumber, 'synthetic-author');
    }
    corpus.close();

    const reader = new CapturedHistoryReader(corpusPath);
    const db = await createTestDb();
    try {
      const recovery = new BitcoinFissionRecovery(Promise.resolve(db), accountId);
      await recovery.beginHistoryReplay({ replace: true });
      const blocks = reader.findActivityBlocks(accountId);
      expect(blocks.map(block => block.blockNumber)).toEqual([1, 2, 3]);
      for (const block of blocks) {
        const { events: decoded } = await reader.getEventsWithSpec(block);
        await recovery.recoverBlock(await reader.getHeader(block), decoded);
      }
      const prepared = await recovery.prepareHistoryReplay();
      expect(prepared.failuresByLockId).toEqual(new Map());
      const domain = new BitcoinFissions(Promise.resolve(db), accountId);
      await db.transaction(async transaction => {
        for (const record of prepared.records) await domain.saveRecoveredRecord(transaction, record, 3);
      });
      const persisted = (await db.bitcoinFissionsTable.fetchAll(accountId)).map(record => new BitcoinFission(record));
      expect(persisted.map(fission => [fission.fissionId, fission.satoshis, fission.liquidityPromised])).toEqual([
        [7, 60n, 900n],
        [8, 40n, 400n],
      ]);
      expect(persisted[1].ratchets).toEqual([]);
      const [liquid] = createBitcoinLiquids({ fissions: persisted });
      expect(liquid.originalSatoshis).toBe(100n);
      expect(liquid.history.at(-1)).toMatchObject({
        liabilityBefore: 1_000n,
        liabilityAfter: 1_300n,
        liquidityUnlocked: 300n,
      });
      await recovery.finishHistoryReplay();
    } finally {
      reader.close();
      await db.close();
    }
  });

  it('recovers prior capture rows only for blocks whose hashes are unchanged', async () => {
    temporaryDirectory = await mkdtemp(Path.join(tmpdir(), 'financial-history-recovery-'));
    const currentPath = Path.join(temporaryDirectory, 'current.db');
    const previousPath = Path.join(temporaryDirectory, 'previous.db');
    const schema = `CREATE TABLE Blocks (
      blockNumber INTEGER PRIMARY KEY,
      blockHash BLOB NOT NULL
    );`;

    const previous = new DatabaseSync(previousPath);
    previous.exec(schema);
    createFinancialHistoryReplayTables(previous);
    previous.prepare('INSERT INTO Blocks (blockNumber, blockHash) VALUES (?, ?)').run(1, Uint8Array.of(1));
    previous.prepare('INSERT INTO Blocks (blockNumber, blockHash) VALUES (?, ?)').run(2, Uint8Array.of(9));
    previous
      .prepare(
        `INSERT INTO RecoveryHeaders (
          blockNumber, blockTime, tick, author, frameId, frameRewardTicksRemaining, isNewFrame
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(1, 10, 11, 'matching', null, null, null);
    previous
      .prepare(
        `INSERT INTO RecoveryHeaders (
          blockNumber, blockTime, tick, author, frameId, frameRewardTicksRemaining, isNewFrame
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(2, 20, 21, 'reorged', null, null, null);
    previous
      .prepare('INSERT INTO RecoveryStorage (blockNumber, storageKey, storageValue) VALUES (?, ?, ?)')
      .run(1, Uint8Array.of(10), Uint8Array.of(11));
    previous
      .prepare('INSERT INTO RecoveryStorage (blockNumber, storageKey, storageValue) VALUES (?, ?, ?)')
      .run(2, Uint8Array.of(20), Uint8Array.of(21));
    previous
      .prepare('INSERT INTO RecoveryStorageKeyEnumerations (blockNumber, storagePrefix) VALUES (?, ?)')
      .run(1, Uint8Array.of(30));
    previous
      .prepare('INSERT INTO RecoveryStorageKeyEnumerations (blockNumber, storagePrefix) VALUES (?, ?)')
      .run(2, Uint8Array.of(31));
    previous.close();

    const current = new DatabaseSync(currentPath);
    try {
      current.exec(schema);
      createFinancialHistoryReplayTables(current);
      current.prepare('INSERT INTO Blocks (blockNumber, blockHash) VALUES (?, ?)').run(1, Uint8Array.of(1));
      current.prepare('INSERT INTO Blocks (blockNumber, blockHash) VALUES (?, ?)').run(2, Uint8Array.of(2));

      recoverFinancialHistoryReplayCapture(current, previousPath);

      expect(current.prepare('SELECT blockNumber, author FROM RecoveryHeaders ORDER BY blockNumber').all()).toEqual([
        { blockNumber: 1, author: 'matching' },
      ]);
      expect(
        current
          .prepare(
            'SELECT blockNumber, hex(storageKey) AS storageKey, hex(storageValue) AS storageValue FROM RecoveryStorage ORDER BY blockNumber',
          )
          .all(),
      ).toEqual([{ blockNumber: 1, storageKey: '0A', storageValue: '0B' }]);
      expect(
        current
          .prepare(
            'SELECT blockNumber, hex(storagePrefix) AS storagePrefix FROM RecoveryStorageKeyEnumerations ORDER BY blockNumber',
          )
          .all(),
      ).toEqual([{ blockNumber: 1, storagePrefix: '1E' }]);
    } finally {
      current.close();
    }
  });
});

describe('Captured frame history', () => {
  let temporaryDirectory: string;
  let database: DatabaseSync;
  let reader: CapturedHistoryReader;
  const previousNetwork = NetworkConfig.networkName;

  beforeEach(async () => {
    NetworkConfig.setNetwork('mainnet');
    temporaryDirectory = await mkdtemp(Path.join(tmpdir(), 'financial-history-frames-'));
    const databasePath = Path.join(temporaryDirectory, 'replay.db');
    new IndexerDb(databasePath).close();
    database = new DatabaseSync(databasePath);
    createFinancialHistoryReplayTables(database);

    const rewardTicksPerFrame = NetworkConfig.rewardTicksPerFrame;
    for (const [index, frameId] of [467, 468, 469].entries()) {
      const blockNumber = (index + 1) * 10;
      const specVersion = frameId === 467 ? 150 : 151;
      database
        .prepare('INSERT INTO Blocks (blockNumber, blockHash, specVersion, systemEvents) VALUES (?, ?, ?, ?)')
        .run(blockNumber, new Uint8Array(32).fill(index + 1), specVersion, Uint8Array.of(0));
      database
        .prepare(
          `INSERT INTO RecoveryHeaders (
            blockNumber, blockTime, tick, author, frameId, frameRewardTicksRemaining, isNewFrame
          ) VALUES (?, 0, ?, 'synthetic-author', ?, ?, 1)`,
        )
        .run(blockNumber, 1000 + index * rewardTicksPerFrame, frameId, rewardTicksPerFrame);
    }

    reader = new CapturedHistoryReader(databasePath);
  });

  afterEach(async () => {
    reader.close();
    database.close();
    NetworkConfig.networkName = previousNetwork;
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  it('uses canonical block metadata and captured ticks for frame starts', () => {
    const frames = reader.readFrameHistory(467, 469);

    expect(frames[1]).toEqual({
      frameId: 468,
      frameStartTick: 2440,
      dateStart: new Date('1970-01-02T16:40:00.000Z'),
      firstBlockNumber: 20,
      firstBlockHash: `0x${'02'.repeat(32)}`,
      firstBlockTick: 2440,
      firstBlockSpecVersion: 151,
    });
  });

  it.each([467, 468, 469])('rejects a corpus missing required frame %i', frameId => {
    database.prepare('DELETE FROM RecoveryHeaders WHERE frameId = ?').run(frameId);

    expect(() => reader.readFrameHistory(467, 469)).toThrow(
      `Replay corpus is missing the start of frame ${frameId}; recapture financial history.`,
    );
  });

  it('rejects a seed without recorded frame headers', () => {
    reader.close();
    database.exec('DROP TABLE RecoveryHeaders');
    reader = new CapturedHistoryReader(Path.join(temporaryDirectory, 'replay.db'));

    expect(() => reader.readFrameHistory(467, 469)).toThrow(
      'Replay corpus has no recorded frame headers; recapture financial history.',
    );
  });
});
