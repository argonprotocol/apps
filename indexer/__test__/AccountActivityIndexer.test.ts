import fs from 'node:fs';
import os from 'node:os';
import Path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  encodeAddress,
  getOfflineRegistry,
  type ArgonClient,
  type FrameSystemEventRecord,
  type GenericEvent,
} from '@argonprotocol/mainchain';
import { AccountActivityKind, BlockWatch, type IBlockHeaderInfo } from '@argonprotocol/apps-core';
import type { ApiDecoration } from '@polkadot/api/types';
import { AccountActivityIndexer } from '../src/AccountActivityIndexer.ts';
import { IndexerDb } from '../src/IndexerDb.ts';
import { numberCodec } from './helpers/codecs.ts';
import { createHistoricalEventData } from './helpers/historicalEvents.ts';

it('stops before activity without complete named metadata instead of advancing coverage', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'activity-gap-'));
  const db = new IndexerDb(Path.join(directory, 'test.db'));
  const data = createHistoricalEventData(156, 'balances', 'Transfer', {
    from: encodeAddress(new Uint8Array(32).fill(1)),
    to: encodeAddress(new Uint8Array(32).fill(2)),
    amount: 1_000,
  });
  data.names!.pop();
  const event = { section: 'balances', method: 'Transfer', data } as GenericEvent;
  const events = new Map([['0x01', [appliedEvent(event, 0)]]]);
  const runtime = eventApi(156, events, ['0x01']);
  const runtimeClient = activityClient({
    latestBlock: 1,
    specVersions: new Map([['0x01', 156]]),
    apis: new Map([['0x01', runtime.api]]),
  });
  const readHeader = vi.spyOn(BlockWatch, 'readHeader').mockReturnValue(header(1));
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const indexer = new AccountActivityIndexer(db);

  try {
    await indexer.start(runtimeClient.client);
    await indexer.close({ drain: true });

    expect(db.latestSyncedBlock).toBe(0);
    expect(indexer.coverageGap).toMatchObject({
      fromBlock: 1,
      toBlock: 1,
      reason: expect.stringContaining('does not expose complete named metadata'),
    });
  } finally {
    consoleError.mockRestore();
    readHeader.mockRestore();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('keeps draining after a transient sync error', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'activity-retry-'));
  const db = new IndexerDb(Path.join(directory, 'test.db'));
  const runtime = eventApi(156, new Map([['0x01', []]]), ['0x01']);
  const runtimeClient = activityClient({
    latestBlock: 1,
    specVersions: new Map([['0x01', 156]]),
    apis: new Map([['0x01', runtime.api]]),
  });
  const getStorage = vi.mocked(runtimeClient.client.rpc.state.getStorage);
  getStorage.mockRejectedValueOnce(new Error('temporary RPC failure'));
  const readHeader = vi.spyOn(BlockWatch, 'readHeader').mockReturnValue(header(1));
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const indexer = new AccountActivityIndexer(db);

  try {
    await indexer.start(runtimeClient.client);
    await indexer.close({ drain: true });

    expect(getStorage).toHaveBeenCalledTimes(2);
    expect(db.latestSyncedBlock).toBe(1);
  } finally {
    consoleError.mockRestore();
    readHeader.mockRestore();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('starts syncing when the first finalized block arrives after genesis startup', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'activity-genesis-start-'));
  const db = new IndexerDb(Path.join(directory, 'test.db'));
  const runtime = eventApi(156, new Map([['0x01', []]]), ['0x01']);
  const runtimeClient = activityClient({
    latestBlock: 0,
    specVersions: new Map([['0x01', 156]]),
    apis: new Map([['0x01', runtime.api]]),
  });
  const readHeader = vi.spyOn(BlockWatch, 'readHeader').mockReturnValueOnce(header(0)).mockReturnValueOnce(header(1));
  const indexer = new AccountActivityIndexer(db);

  try {
    await indexer.start(runtimeClient.client);
    const finalizedHeadListener = vi.mocked(runtimeClient.client.rpc.chain.subscribeFinalizedHeads).mock.calls[0][0];
    finalizedHeadListener({} as never);
    await indexer.close({ drain: true });

    expect(db.latestSyncedBlock).toBe(1);
  } finally {
    readHeader.mockRestore();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('indexes through an archive endpoint that limits JSON-RPC batches to 50 requests', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'activity-batch-limit-'));
  const db = new IndexerDb(Path.join(directory, 'test.db'));
  const runtime = eventApi(156, new Map([['0x01', []]]), ['0x01']);
  const runtimeClient = activityClient({
    latestBlock: 101,
    specVersions: new Map([['0x01', 156]]),
    apis: new Map([['0x01', runtime.api]]),
  });
  const readHeader = vi.spyOn(BlockWatch, 'readHeader').mockReturnValue(header(101));
  const fetchRpc = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const requests = JSON.parse(String(init?.body)) as { id: number; method: string }[];
    if (requests.length > 50) {
      return Response.json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32010, message: 'The batch request was too large', data: 'Exceeded max limit of 50' },
      });
    }

    return Response.json(
      requests.map(({ id }) => ({
        jsonrpc: '2.0',
        id,
        result: '0x01',
      })),
    );
  });
  const indexer = new AccountActivityIndexer(db, 'https://archive.test');

  try {
    await indexer.start(runtimeClient.client);
    await indexer.close({ drain: true, maxDurationMs: 1_000 });

    expect(db.latestSyncedBlock).toBe(101);
  } finally {
    fetchRpc.mockRestore();
    readHeader.mockRestore();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('attributes council votes to the signed source account without loading unrelated block bodies', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'activity-gateway-source-'));
  const db = new IndexerDb(Path.join(directory, 'test.db'));
  const councilMember = encodeAddress(new Uint8Array(32).fill(3));
  const councilApproval = {
    section: 'crosschainTransfer',
    method: 'QueueEntryApprovalRecorded',
    data: createHistoricalEventData(157, 'crosschainTransfer', 'QueueEntryApprovalRecorded', {
      destinationChain: 'Ethereum',
      target: { GlobalIssuanceCouncilRotation: `0x${'44'.repeat(32)}` },
      approvalQueueNonce: 1,
    }),
  } as GenericEvent;
  const events = new Map<string, FrameSystemEventRecord[]>([
    ['0x01', []],
    ['0x02', [appliedEvent(councilApproval, 0)]],
  ]);
  const runtime = eventApi(157, events, ['0x01', '0x02']);
  const runtimeClient = activityClient({
    latestBlock: 2,
    specVersions: new Map([
      ['0x01', 157],
      ['0x02', 157],
    ]),
    apis: new Map([
      ['0x01', runtime.api],
      ['0x02', runtime.api],
    ]),
    sourceAccounts: new Map([['0x02', [councilMember]]]),
  });
  const readHeader = vi.spyOn(BlockWatch, 'readHeader').mockReturnValue(header(2));
  const indexer = new AccountActivityIndexer(db);

  try {
    await indexer.start(runtimeClient.client);
    await indexer.close({ drain: true });

    expect(db.findAddressActivity(councilMember)).toMatchObject([{ blockNumber: 2, activityMask: 1 << 13 }]);
  } finally {
    readHeader.mockRestore();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('attributes a flexibility change to the bond owner as well as the vault operator', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'activity-bond-owner-'));
  const db = new IndexerDb(Path.join(directory, 'test.db'));
  const vaultOperator = encodeAddress(new Uint8Array(32).fill(3));
  const bondOwner = encodeAddress(new Uint8Array(32).fill(4));
  db.recordBlocks([
    {
      blockNumber: 1,
      blockHash: Uint8Array.of(1),
      specVersion: 158,
      systemEvents: Uint8Array.of(),
      accounts: [],
      vaults: [],
      vaultOwners: [{ vaultId: 7, address: vaultOperator }],
    },
  ]);
  const change = {
    section: 'treasury',
    method: 'BondLotFlexibilityChanged',
    data: createHistoricalEventData(158, 'treasury', 'BondLotFlexibilityChanged', {
      vaultId: 7,
      bondLotId: 9,
      isFlexible: true,
    }),
  } as GenericEvent;
  const runtime = eventApi(158, new Map([['0x02', [appliedEvent(change, 0)]]]), ['0x02'], bondOwner);
  const runtimeClient = activityClient({
    latestBlock: 2,
    specVersions: new Map([['0x02', 158]]),
    apis: new Map([['0x02', runtime.api]]),
  });
  const readHeader = vi.spyOn(BlockWatch, 'readHeader').mockReturnValue(header(2));
  const indexer = new AccountActivityIndexer(db);

  try {
    await indexer.start(runtimeClient.client);
    await indexer.close({ drain: true });

    expect(db.findAddressActivity(bondOwner, { activityMask: 1 << 5 })).toMatchObject([
      { blockNumber: 2, activityMask: 1 << 5 },
    ]);
    expect(db.findAddressActivity(vaultOperator, { activityMask: 1 << 5 })).toMatchObject([
      { blockNumber: 2, activityMask: 1 << 5 },
    ]);
  } finally {
    readHeader.mockRestore();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['parent', 'release-event'] as const)(
  'resolves earnings backfill owner from %s when the lot is deleted in the block',
  async evidence => {
    const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'activity-earnings-owner-'));
    const db = new IndexerDb(Path.join(directory, 'test.db'));
    const owner = getOfflineRegistry().createType('AccountId32', new Uint8Array(32).fill(4)).toString();
    db.recordBlocks([
      {
        blockNumber: 1,
        blockHash: Uint8Array.of(1),
        specVersion: 160,
        systemEvents: Uint8Array.of(),
        accounts: [],
        vaults: [],
        vaultOwners: [{ vaultId: 4, address: owner }],
      },
    ]);
    const backfill = {
      section: 'treasury',
      method: 'BondLotEarningsBackfilled',
      data: createHistoricalEventData(160, 'treasury', 'BondLotEarningsBackfilled', {
        bondLotId: 9,
        addedFrames: 2,
        addedEarnings: 2_000_000n,
      }),
    } as GenericEvent;
    const events = [appliedEvent(backfill, 0)];
    if (evidence === 'release-event')
      events.push(
        appliedEvent(
          {
            section: 'treasury',
            method: 'BondLotReleased',
            data: createHistoricalEventData(160, 'treasury', 'BondLotReleased', {
              frameId: 10,
              programId: { Vault: { vaultId: 4 } },
              bondLotId: 9,
              accountId: owner,
              bonds: 10,
            }),
          } as GenericEvent,
          1,
        ),
      );
    const runtime = eventApi(160, new Map([['0x02', events]]), ['0x02']);
    const parent = eventApi(160, new Map(), [], owner);
    const client = activityClient({
      latestBlock: 2,
      specVersions: new Map([['0x02', 160]]),
      apis: new Map([
        ['0x02', runtime.api],
        ['0x01', parent.api],
      ]),
    });
    const readHeader = vi.spyOn(BlockWatch, 'readHeader').mockReturnValue(header(2));
    const indexer = new AccountActivityIndexer(db);
    try {
      await indexer.start(client.client);
      await indexer.close({ drain: true });
      expect(db.findAddressActivity(owner, { activityMask: 1 << 5 })).toMatchObject([
        { blockNumber: 2, activityMask: 1 << 5 },
      ]);
      expect(indexer.coverageGap).toBeUndefined();
    } finally {
      readHeader.mockRestore();
      db.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

it('indexes pool beneficiaries across a report, same-block ownership change and continuation', async () => {
  const directory = fs.mkdtempSync(Path.join(os.tmpdir(), 'activity-pool-beneficiary-'));
  const db = new IndexerDb(Path.join(directory, 'test.db'));
  db.recordBlocks([
    {
      blockNumber: 1,
      blockHash: Uint8Array.of(1),
      specVersion: 162,
      systemEvents: Uint8Array.of(),
      accounts: [],
      vaults: [],
      vaultOwners: [],
    },
  ]);
  const registry = getOfflineRegistry();
  const previous = encodeAddress(new Uint8Array(32).fill(31));
  const current = encodeAddress(new Uint8Array(32).fill(32));
  const position = { positionManager: `0x${'33'.repeat(20)}`, uniswapNftId: 1n };
  const replacement = { ...position, uniswapNftId: 2n };
  const report = {
    section: 'stabilizerPools',
    method: 'PositionChangeReported',
    data: createHistoricalEventData(162, 'stabilizerPools', 'PositionChangeReported', {
      position,
      observedAt: {},
    }),
  } as GenericEvent;
  const checkpoint = {
    section: 'stabilizerPools',
    method: 'PositionCheckpointed',
    data: createHistoricalEventData(162, 'stabilizerPools', 'PositionCheckpointed', {
      positionManager: position.positionManager,
      tokenId: position.uniswapNftId,
      checkpoint: { beneficiary: current },
      outcome: 'Registered',
    }),
  } as GenericEvent;
  const continued = {
    section: 'stabilizerPools',
    method: 'PositionContinued',
    data: createHistoricalEventData(162, 'stabilizerPools', 'PositionContinued', {
      position,
      replacement,
      firstEligibleFrameId: 8,
    }),
  } as GenericEvent;
  const replacementReport = {
    ...report,
    data: createHistoricalEventData(162, 'stabilizerPools', 'PositionChangeReported', {
      position: replacement,
      observedAt: {},
    }),
  } as GenericEvent;
  const runtime = eventApi(
    162,
    new Map([
      [
        '0x02',
        [
          appliedEvent(report, 0),
          appliedEvent(checkpoint, 1),
          appliedEvent(continued, 2),
          appliedEvent(replacementReport, 3),
        ],
      ],
    ]),
    ['0x02'],
  );
  const parent = eventApi(162, new Map(), []);
  Object.assign(parent.api.query, {
    stabilizerPools: {
      positionCheckpoints: {
        multi: async () => [
          registry.createType('Option<PalletStabilizerPoolsPositionCheckpoint>', { beneficiary: previous }),
        ],
      },
    },
  });
  const client = activityClient({
    latestBlock: 2,
    specVersions: new Map([['0x02', 162]]),
    apis: new Map([
      ['0x02', runtime.api],
      ['0x01', parent.api],
    ]),
  });
  const readHeader = vi.spyOn(BlockWatch, 'readHeader').mockReturnValue(header(2));
  const indexer = new AccountActivityIndexer(db);
  try {
    await indexer.start(client.client);
    await indexer.close({ drain: true });
    expect(indexer.coverageGap).toBeUndefined();
    for (const beneficiary of [previous, current]) {
      expect(db.findAddressActivity(beneficiary, { activityMask: AccountActivityKind.StabilizerPool })).toMatchObject([
        { blockNumber: 2, activityMask: AccountActivityKind.StabilizerPool },
      ]);
    }
  } finally {
    readHeader.mockRestore();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function appliedEvent(event: GenericEvent, extrinsicIndex: number): FrameSystemEventRecord {
  return {
    event,
    phase: getOfflineRegistry().createType('Phase', { ApplyExtrinsic: extrinsicIndex }),
  } as FrameSystemEventRecord;
}

function eventApi(
  specVersion: number,
  events: ReadonlyMap<string, FrameSystemEventRecord[]>,
  allowedRawEvents: string[],
  bondLotOwner?: string,
): { api: ApiDecoration<'promise'>; createType: ReturnType<typeof vi.fn> } {
  const createType = vi.fn((_type: string, rawEvents: string) => {
    if (!allowedRawEvents.includes(rawEvents)) throw new Error(`Spec ${specVersion} cannot decode ${rawEvents}`);
    return events.get(rawEvents) ?? [];
  });
  const api = {
    runtimeVersion: { specVersion: numberCodec(specVersion) },
    registry: { createType },
    query: {
      treasury: {
        bondLotById: vi.fn(async () => ({
          isNone: !bondLotOwner,
          unwrap: () => ({ owner: { toString: () => bondLotOwner } }),
        })),
      },
    },
  } as unknown as ApiDecoration<'promise'>;
  return { api, createType };
}

function activityClient(args: {
  latestBlock: number;
  specVersions: ReadonlyMap<string, number>;
  apis: ReadonlyMap<string, ApiDecoration<'promise'>>;
  sourceAccounts?: ReadonlyMap<string, string[]>;
}): { client: ArgonClient; at: ReturnType<typeof vi.fn> } {
  const blockHash = (blockNumber: number) => ({
    toHex: () => `0x0${blockNumber}`,
  });
  const at = vi.fn(async (hash: { toHex(): string } | string) => {
    const hashText = typeof hash === 'string' ? hash : hash.toHex();
    const api = args.apis.get(hashText);
    if (!api) throw new Error(`No event API for ${hashText}`);
    return api;
  });
  const getBlock = vi.fn(async (hash: string) => {
    const sourceAccounts = args.sourceAccounts?.get(hash);
    if (!sourceAccounts) throw new Error(`Unexpected block-body request for ${hash}`);

    return {
      block: {
        extrinsics: sourceAccounts.map(sourceAccount => ({
          isSigned: true,
          signer: { toString: () => sourceAccount },
        })),
      },
    };
  });
  const client = {
    at,
    getBlockRegistry: vi.fn(async () => ({ metadata: { toU8a: () => Uint8Array.of() } })),
    query: { system: { events: { key: () => '0xevents' } } },
    rpc: {
      chain: {
        getBlock,
        getBlockHash: vi.fn(async blockNumber => blockHash(Number(blockNumber))),
        getFinalizedHead: vi.fn(async () => blockHash(args.latestBlock)),
        getHeader: vi.fn(async () => ({})),
        subscribeFinalizedHeads: vi.fn(async () => vi.fn()),
      },
      state: {
        getRuntimeVersion: vi.fn(async (hash: string) => ({
          specVersion: numberCodec(args.specVersions.get(hash) ?? 0),
        })),
        getStorage: vi.fn(async (_key: unknown, hash: string) => ({ toHex: () => hash })),
      },
    },
  } as unknown as ArgonClient;
  return { client, at };
}

function header(blockNumber: number): IBlockHeaderInfo {
  return {
    blockNumber,
    blockHash: `0x0${blockNumber}`,
    parentHash: `0x0${blockNumber - 1}`,
    blockTime: 0,
    author: '5author',
    tick: 0,
    isFinalized: true,
  };
}
