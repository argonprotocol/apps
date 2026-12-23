import fs from 'node:fs';
import os from 'node:os';
import Path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import {
  BotActivityType,
  JsonExt,
  type IBotStateFile,
  type IEarningsFile,
  type IHistoryFile,
  type IMiningActivities,
} from '@argonprotocol/apps-core';
import { Storage } from '../src/Storage.ts';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

it('imports JSON once, preserving exact amounts, ordered history and committed bid maxima', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'bot-json-import-'));
  directories.push(directory);
  const date = new Date('2026-01-01T00:00:00.000Z');
  const amount = 2n ** 100n + 17n;
  const blockEarnings = {
    blockMinedAt: date.toString(),
    authorAddress: 'synthetic-miner',
    microgonsMined: amount,
    microgonsMinted: amount,
    micronotsMined: amount,
    microgonFeesCollected: 13n,
  };
  const earnings: IEarningsFile = {
    frameId: 7,
    frameFirstTick: 70,
    frameRewardTicksRemaining: 10,
    firstBlockNumber: 79,
    lastBlockNumber: 79,
    microgonToUsd: [amount, 2n],
    microgonToBtc: [3n, 4n],
    microgonToArgonot: [5n, 6n],
    earningsByBlock: {
      79: {
        ...blockEarnings,
        blockHash: 'synthetic-79',
        authorCohortActivationFrameId: 7,
        microgonsMintedByCohort: { 7: amount },
      },
    },
    lastModifiedAt: date,
  };
  const history: IHistoryFile = {
    activities: [
      { id: 1, tick: 70, type: BotActivityType.Starting, data: {} },
      { id: 1, tick: 71, type: BotActivityType.Starting, data: {} },
    ],
    preparedBidMaxima: { 'synthetic-commitment': amount },
    lastModifiedAt: date,
  };
  const sources = {
    'bot-state.json': {
      lastProcessedBlockNumber: 79,
      lastProcessedBlockHash: 'synthetic-79',
      earningsLastModifiedAt: date,
    },
    'storage-version.json': { version: 2 },
    'mining-activities.json': {
      version: 1,
      revision: 5,
      biddingRulesRevision: 2,
      bid: {
        revision: 4,
        frameId: 8,
        kind: 'submitting-bids',
        origin: 'bot',
        status: 'pending',
        minimumBid: amount,
        transactions: [
          {
            hash: 'synthetic-bid',
            kind: 'bid',
            preparedAtBlock: 79,
            expiresAtBlock: 100,
            observedAtBlock: 79,
            checkedThroughBlock: 78,
            confirmations: 0,
            submissionStatus: 'unknown',
            status: 'pending',
          },
        ],
      },
      capital: {
        revision: 5,
        kind: 'updating-capital',
        status: 'pending',
        allocationId: 'synthetic-allocation',
        legCount: 2,
        transfers: [
          {
            legIndex: 0,
            hash: 'synthetic-transfer',
            submittedAtBlockNumber: 79,
            mortalityPeriod: 64,
            sourceAddress: 'synthetic-source',
            destinationAddress: 'synthetic-destination',
            microgons: amount,
            micronots: 0n,
          },
        ],
        completedLegs: [0],
        checkedThroughBlock: { 'synthetic-transfer': 79 },
      },
    } satisfies IMiningActivities,
    // v2.4.0 stored derived profit totals alongside the underlying block earnings.
    'bot-earnings/frame-6.json': {
      ...earnings,
      frameId: 6,
      frameFirstTick: 60,
      firstBlockNumber: 65,
      lastBlockNumber: 65,
      earningsByBlock: {
        65: { ...blockEarnings, blockHash: 'synthetic-65', authorCohortActivationFrameId: 6 },
      },
      transactionFeesTotal: 13n,
      accruedMicrogonProfits: amount,
      accruedMicronotProfits: amount,
      previousFrameAccruedMicrogonProfits: null,
      previousFrameAccruedMicronotProfits: null,
    },
    'bot-earnings/frame-7.json': earnings,
    'bot-history/frame-8.json': history,
    'bot-bids/frame-7-8.json': {
      cohortBiddingFrameId: 7,
      cohortActivationFrameId: 8,
      biddingFrameFirstTick: 70,
      biddingFrameRewardTicksRemaining: 0,
      lastBlockNumber: 79,
      seatCountWon: 1,
      allMinersCount: 10,
      microgonsBidTotal: amount,
      argonotPriceAtBid: 2n,
      transactionFeesByBlock: { 79: amount },
      micronotsStakedPerSeat: amount,
      microgonsToBeMinedPerBlock: amount,
      winningBids: [{ address: 'synthetic-miner', microgonsPerSeat: amount }],
    },
    'bot-mining-frames/frame-7.json': { frameId: 7, totalBidCount: 5, winningBids: [], slots: [] },
    'miningFrames.json': [
      {
        frameId: 7,
        frameStartTick: 70,
        dateStart: date,
        firstBlockNumber: 79,
        firstBlockHash: 'synthetic-79',
        firstBlockTick: 70,
        firstBlockSpecVersion: 159,
      },
    ],
  };
  for (const [name, value] of Object.entries(sources)) {
    const path = Path.join(directory, name);
    fs.mkdirSync(Path.dirname(path), { recursive: true });
    fs.writeFileSync(path, JsonExt.stringify(value));
  }

  let storage = new Storage(directory);
  try {
    expect(storage.version).toBe(2);
    expect(storage.frames.getDetail(7)).toEqual(sources['bot-mining-frames/frame-7.json']);
    const olderEarnings = storage.earnings.get(6);
    expect(olderEarnings.frameFirstTick).toBe(60);
    expect(olderEarnings.earningsByBlock[65].microgonsMined).toBe(amount);
    expect(storage.earnings.get(7)).toEqual(earnings);
    expect(storage.history.get(8)).toEqual(history);
    expect(storage.auctions.get(7, 8)).toMatchObject({
      seatCountWon: 1,
      microgonsBidTotal: amount,
      transactionFeesByBlock: { 79: amount },
    });
    expect(storage.frames.getHistory()[0].dateStart).toEqual(date);
    expect(storage.getBotState().earningsLastModifiedAt).toEqual(date);
    expect(storage.getMiningActivities()).toEqual(sources['mining-activities.json']);
    for (const name of Object.keys(sources)) expect(fs.existsSync(Path.join(directory, name))).toBe(false);
    for (const dir of ['bot-earnings', 'bot-bids', 'bot-history', 'bot-mining-frames']) {
      expect(fs.existsSync(Path.join(directory, dir))).toBe(false);
    }

    const published: IBotStateFile[] = [];
    storage.events.on('data:updated', ({ data }) => {
      if (data === 'bot-state') {
        const reader = new DatabaseSync(Path.join(directory, 'bot.sqlite'), { readOnly: true });
        try {
          published.push(
            JsonExt.parse(
              String(reader.prepare("SELECT valueJson FROM States WHERE key = 'BotState'").get()!.valueJson),
            ),
          );
        } finally {
          reader.close();
        }
      }
    });
    expect(() =>
      storage.transaction(() => {
        storage.updateBotState(state => {
          state.hasMiningSeats = true;
        });
        throw new Error('capture interrupted');
      }),
    ).toThrow('capture interrupted');
    expect(storage.getBotState().hasMiningSeats).toBe(false);
    expect(published).toEqual([]);

    storage.transaction(() => {
      storage.updateBotState(state => {
        state.hasMiningSeats = true;
        state.oldestFrameIdToSync = 6;
        state.lastProcessedBlockNumber = 80;
      });
    });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      hasMiningSeats: true,
      oldestFrameIdToSync: 6,
    });
    storage.history.saveBidMaxima(8, { 'next-commitment': 27n });
    storage.close();
    storage = new Storage(directory);
    expect(storage.getBotState().lastProcessedBlockNumber).toBe(80);
    expect(storage.history.get(8).activities).toEqual(history.activities);
    expect(storage.history.getBidMaxima(8)).toEqual({ 'synthetic-commitment': amount, 'next-commitment': 27n });
    expect(storage.getMiningActivities()).toEqual(sources['mining-activities.json']);
    for (const name of Object.keys(sources)) expect(fs.existsSync(Path.join(directory, name))).toBe(false);
  } finally {
    storage.close();
  }
});

it('rolls back an interrupted import and retries without duplicating activities', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'bot-json-retry-'));
  directories.push(directory);
  const historyDirectory = Path.join(directory, 'bot-history');
  fs.mkdirSync(historyDirectory);
  fs.writeFileSync(Path.join(directory, 'bot-state.json'), JsonExt.stringify({ lastProcessedBlockNumber: 80 }));
  const activity = { id: 1, tick: 70, type: BotActivityType.Starting, data: {} };
  fs.writeFileSync(Path.join(historyDirectory, 'frame-7.json'), JsonExt.stringify({ activities: [activity] }));
  const damagedFile = Path.join(historyDirectory, 'frame-8.json');
  fs.writeFileSync(
    Path.join(directory, 'mining-activities.json'),
    JsonExt.stringify({ version: 1, revision: 3, biddingRulesRevision: 2 }),
  );
  fs.writeFileSync(damagedFile, '{unfinished JSON');
  expect(() => new Storage(directory)).toThrow('frame-8.json');

  const sql = new DatabaseSync(Path.join(directory, 'bot.sqlite'));
  expect(sql.prepare('SELECT COUNT(*) AS count FROM BotActivities').get()?.count).toBe(0);
  expect(sql.prepare('SELECT COUNT(*) AS count FROM States').get()?.count).toBe(0);
  sql.close();
  expect(fs.readFileSync(damagedFile, 'utf8')).toBe('{unfinished JSON');
  expect(fs.existsSync(Path.join(directory, 'bot-state.json'))).toBe(true);
  expect(fs.existsSync(Path.join(directory, 'mining-activities.json'))).toBe(true);

  fs.writeFileSync(damagedFile, JsonExt.stringify({ activities: [activity] }));
  const storage = new Storage(directory);
  try {
    expect(storage.history.get(7).activities).toEqual([activity]);
    expect(storage.history.get(8).activities).toEqual([activity]);
    expect(storage.getBotState().lastProcessedBlockNumber).toBe(80);
    expect(storage.getMiningActivities().revision).toBe(3);
    expect(fs.existsSync(historyDirectory)).toBe(false);
    expect(fs.existsSync(Path.join(directory, 'bot-state.json'))).toBe(false);
    expect(fs.existsSync(Path.join(directory, 'mining-activities.json'))).toBe(false);
  } finally {
    storage.close();
  }
});

it('imports activities into an already migrated database and retries cleanup without replaying stale JSON', () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'bot-activities-import-'));
  directories.push(directory);
  let storage = new Storage(directory);
  storage.updateBotState(state => {
    state.lastProcessedBlockNumber = 90;
  });
  storage.history.append(8, [{ id: 1, tick: 80, type: BotActivityType.Ready, data: {} }]);
  // The previous SQLite candidate completed history import but kept activities in JSON.
  storage.sql.exec("DELETE FROM States WHERE key = 'MiningActivities'");
  storage.close();

  const activitiesPath = Path.join(directory, 'mining-activities.json');
  fs.writeFileSync(activitiesPath, JsonExt.stringify({ version: 1, revision: 5, biddingRulesRevision: 2 }));
  fs.mkdirSync(Path.join(directory, 'bot-history'));
  fs.writeFileSync(Path.join(directory, 'bot-history/frame-8.json'), '{obsolete JSON must not be read');
  fs.writeFileSync(Path.join(directory, 'bot-history/notes.txt'), 'keep unrelated files');
  const linkedDirectory = Path.join(directory, 'linked-history');
  fs.mkdirSync(linkedDirectory);
  fs.writeFileSync(Path.join(linkedDirectory, 'frame-8.json'), 'keep linked files');
  fs.symlinkSync(linkedDirectory, Path.join(directory, 'bot-bids'), 'junction');
  fs.writeFileSync(Path.join(directory, 'ethereum-gateway-activities.json'), 'keep active gateway state');
  fs.mkdirSync(Path.join(directory, 'chains'));
  fs.writeFileSync(Path.join(directory, 'chains/cache'), 'keep chain data');
  fs.mkdirSync(Path.join(directory, 'backups'));
  fs.writeFileSync(Path.join(directory, 'backups/rollback.tar.gz'), 'keep rollback backup');

  // A filesystem obstruction must not roll back the committed activities or force history replay.
  fs.mkdirSync(Path.join(directory, 'bot-state.json'));
  storage = new Storage(directory);
  try {
    expect(storage.getMiningActivities().revision).toBe(5);
    expect(storage.getBotState().lastProcessedBlockNumber).toBe(90);
    expect(storage.history.get(8).activities).toHaveLength(1);
    expect(fs.existsSync(activitiesPath)).toBe(true);
    storage.updateMiningActivities(state => {
      state.revision = 6;
    });
    const detached = storage.getMiningActivities();
    detached.revision = 500;
    expect(storage.getMiningActivities().revision).toBe(6);
  } finally {
    storage.close();
  }

  fs.rmdirSync(Path.join(directory, 'bot-state.json'));
  storage = new Storage(directory);
  try {
    expect(storage.getMiningActivities().revision).toBe(6);
    expect(storage.getBotState().lastProcessedBlockNumber).toBe(90);
    expect(storage.history.get(8).activities).toHaveLength(1);
    expect(fs.existsSync(activitiesPath)).toBe(false);
    expect(fs.existsSync(Path.join(directory, 'bot-history/frame-8.json'))).toBe(false);
    expect(fs.readFileSync(Path.join(directory, 'bot-history/notes.txt'), 'utf8')).toBe('keep unrelated files');
    expect(fs.readFileSync(Path.join(linkedDirectory, 'frame-8.json'), 'utf8')).toBe('keep linked files');
    expect(fs.lstatSync(Path.join(directory, 'bot-bids')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(Path.join(directory, 'ethereum-gateway-activities.json'), 'utf8')).toBe(
      'keep active gateway state',
    );
    expect(fs.readFileSync(Path.join(directory, 'chains/cache'), 'utf8')).toBe('keep chain data');
    expect(fs.readFileSync(Path.join(directory, 'backups/rollback.tar.gz'), 'utf8')).toBe('keep rollback backup');
  } finally {
    storage.close();
  }
});

it.each(['{unfinished JSON', '{"version":2,"revision":5,"biddingRulesRevision":0}'])(
  'keeps valid SQLite state and sources when activity import fails: %s',
  contents => {
    const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'bot-activities-retry-'));
    directories.push(directory);
    const previous = new Storage(directory);
    previous.updateBotState(state => {
      state.lastProcessedBlockNumber = 90;
    });
    previous.sql.exec("DELETE FROM States WHERE key = 'MiningActivities'");
    previous.close();
    const path = Path.join(directory, 'mining-activities.json');
    fs.writeFileSync(path, contents);
    expect(() => new Storage(directory)).toThrow(/Could not import bot data|Unsupported mining activities/);
    const database = new DatabaseSync(Path.join(directory, 'bot.sqlite'));
    try {
      expect(
        JsonExt.parse<IBotStateFile>(
          String(database.prepare("SELECT valueJson FROM States WHERE key = 'BotState'").get()!.valueJson),
        ).lastProcessedBlockNumber,
      ).toBe(90);
      expect(database.prepare("SELECT valueJson FROM States WHERE key = 'MiningActivities'").get()).toBeUndefined();
      expect(fs.readFileSync(path, 'utf8')).toBe(contents);
    } finally {
      database.close();
    }
  },
);
