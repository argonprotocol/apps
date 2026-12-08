import { describe, expect, it, vi } from 'vitest';
import {
  createTypedEventEmitter,
  type BlockWatch,
  type IBlockHeaderInfo,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { RecentBlocks } from '../lib/RecentBlocks.ts';

const dispatchInfo = {
  weight: { refTime: 0n, proofSize: 0n },
  class: { type: 'Normal' as const },
  paysFee: { type: 'Yes' as const },
};
const rewardEvents: RuntimeSystemEventRecord[] = [
  {
    phase: { type: 'Finalization' },
    topics: [],
    event: {
      section: 'blockRewards',
      method: 'RewardCreated',
      data: {
        rewards: [
          {
            accountId: '5SyntheticMiner',
            argons: 4_000_000n,
            ownership: 3_000_000n,
            rewardType: { type: 'Miner' },
            blockSealAuthority: null,
          },
          {
            accountId: '5SyntheticMiner',
            argons: 1_450_000n,
            ownership: 1_900_000n,
            rewardType: { type: 'Miner' },
            blockSealAuthority: null,
          },
          {
            accountId: '5SyntheticVoter',
            argons: 9_000_000n,
            ownership: 2_000_000n,
            rewardType: { type: 'Voter' },
            blockSealAuthority: null,
          },
          {
            accountId: '5SyntheticProfitShare',
            argons: 7_000_000n,
            ownership: 1_000_000n,
            rewardType: { type: 'ProfitShare' },
            blockSealAuthority: null,
          },
        ],
      },
    },
  },
  {
    phase: { type: 'ApplyExtrinsic', value: 0 },
    topics: [],
    event: { section: 'system', method: 'ExtrinsicSuccess', data: { dispatchInfo } },
  },
  {
    phase: { type: 'ApplyExtrinsic', value: 1 },
    topics: [],
    event: {
      section: 'system',
      method: 'ExtrinsicFailed',
      data: { dispatchInfo, dispatchError: { type: 'BadOrigin' } },
    },
  },
];

function createChain() {
  const headers: IBlockHeaderInfo[] = Array.from({ length: 9 }, (_, number) => ({
    isFinalized: number < 3,
    blockNumber: number,
    blockHash: `0xsynthetic${number}`,
    parentHash: `0xsynthetic${number - 1}`,
    author: '5SyntheticMiner',
    blockTime: Date.UTC(2026, 0, 1, 0, number),
    tick: number,
    frameId: 1,
  }));
  // Genesis has no mining author or reward events.
  Object.assign(headers[0], { author: undefined });
  const events = createTypedEventEmitter<{ 'best-blocks': (headers: IBlockHeaderInfo[]) => void }>();
  const source = {
    bestBlockHeader: headers[6],
    latestHeaders: headers.slice(3, 7),
    events,
    start: vi.fn(async () => undefined),
    getEvents: vi.fn(async (header: IBlockHeaderInfo) => (header.blockNumber === 0 ? [] : rewardEvents)),
    getParentHeader: vi.fn(
      async (header: IBlockHeaderInfo) => headers.find(item => item.blockHash === header.parentHash)!,
    ),
    getHeader: vi.fn(async (number: number) => headers[number]),
  };
  const recent = new RecentBlocks(source as unknown as BlockWatch);
  function announce(header: IBlockHeaderInfo) {
    source.bestBlockHeader = header;
    source.latestHeaders = [header];
    events.emit('best-blocks', [header]);
  }
  return { headers, source, recent, announce };
}

describe('Recent network blocks', () => {
  it('normalizes miner rewards and both transaction outcomes into a bounded, shared current-chain view', async () => {
    const { recent, source, headers, announce } = createChain();
    const stop = recent.subscribe();
    await vi.waitFor(() => expect(recent.isLoading).toBe(false));
    expect(recent.blocks.map(block => block.number)).toEqual([6, 5, 4, 3, 2, 1, 0]);
    expect(recent.blocks[0]).toMatchObject({ microgons: 5_450_000n, micronots: 4_900_000n, transactionCount: 2 });
    expect(recent.blocks[0].timestamp.valueOf()).toBe(headers[6].blockTime);

    // The existing block popover shares normalized reads with the new strip.
    expect((await recent.fetchBlocks(null, 5)).map(block => block.hash)).toEqual(
      recent.blocks.slice(0, 5).map(block => block.hash),
    );
    expect(source.getEvents).toHaveBeenCalledTimes(7);
    announce(headers[7]);
    await vi.waitFor(() => expect(recent.blocks.map(block => block.number)).toEqual([7, 6, 5, 4, 3, 2, 1]));
    expect(source.getEvents).toHaveBeenCalledTimes(8);
    announce(headers[7]);
    await vi.waitFor(() => expect(recent.isLoading).toBe(false));
    expect(source.getEvents).toHaveBeenCalledTimes(8);
    // Genesis has no mining author; preserve the popover's safe address fallback.
    expect((await recent.fetchBlocks(0, 1))[0].author).toBe('');
    stop();
  });

  it('keeps a newer head when the initial snapshot finishes late and replaces a fork by hash', async () => {
    const { recent, source, headers, announce } = createChain();
    let release!: (events: RuntimeSystemEventRecord[]) => void;
    source.getEvents.mockImplementation(async header => {
      if (header.blockNumber === 0)
        return new Promise(resolve => {
          release = resolve;
        });
      return rewardEvents;
    });
    const stop = recent.subscribe();
    await vi.waitFor(() => expect(release).toBeDefined());
    announce(headers[7]);
    await vi.waitFor(() => expect(recent.blocks.map(block => block.number)).toEqual([7, 6, 5, 4, 3, 2, 1]));
    release([]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(recent.blocks[0].hash).toBe(headers[7].blockHash);

    const replacement = { ...headers[7], blockHash: '0xsyntheticFork', author: '5SyntheticReplacementMiner' };
    announce(replacement);
    await vi.waitFor(() => expect(recent.blocks[0].hash).toBe(replacement.blockHash));
    expect(recent.blocks).toHaveLength(7);
    expect(recent.blocks.some(block => block.hash === headers[7].blockHash)).toBe(false);
    stop();
  });

  it('preserves readable cards during failure and exits the error state on retry without remounting', async () => {
    const { recent, source, headers, announce } = createChain();
    const stop = recent.subscribe();
    await vi.waitFor(() => expect(recent.blocks).toHaveLength(7));
    let fail = true;
    source.getEvents.mockImplementation(async header => {
      if (header.blockNumber === 7 && fail) throw new Error('Synthetic RPC failure');
      return rewardEvents;
    });
    announce(headers[7]);
    await vi.waitFor(() => expect(recent.error).toBe('Some block details are unavailable.'));
    expect(recent.blocks.map(block => block.number)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(recent.isLoading).toBe(false);
    fail = false;
    await recent.refresh();
    expect(recent.blocks.map(block => block.number)).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect(recent.error).toBe('');
    expect(recent.isLoading).toBe(false);
    stop();
    const reads = source.getEvents.mock.calls.length;
    announce(headers[8]);
    await recent.refresh();
    expect(source.getEvents).toHaveBeenCalledTimes(reads);
  });

  it('does not start optional reads after closing during startup', async () => {
    const { recent, source, headers, announce } = createChain();
    let release!: () => void;
    source.start.mockImplementation(
      () =>
        new Promise(resolve => {
          release = () => resolve(undefined);
        }),
    );
    const stop = recent.subscribe();
    stop();
    release();
    announce(headers[7]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(source.getEvents).not.toHaveBeenCalled();
    expect(recent.blocks).toEqual([]);
    expect(recent.isLoading).toBe(false);
  });
});
