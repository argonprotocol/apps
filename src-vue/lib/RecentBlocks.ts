import dayjs, { type Dayjs } from 'dayjs';
import utc from 'dayjs/plugin/utc';
import type { BlockWatch, IBlockHeaderInfo } from '@argonprotocol/apps-core/src/BlockWatch.ts';

dayjs.extend(utc);

const maxRecentBlocks = 7;

export interface IBlock {
  number: number;
  hash: string;
  author: string;
  microgons: bigint;
  micronots: bigint;
  transactionCount: number;
  timestamp: Dayjs;
}

/** A bounded, read-only view of BlockWatch's current chain. No account history is reconstructed. */
export class RecentBlocks {
  public blocks: IBlock[] = [];
  public latestHeader?: IBlockHeaderInfo;
  public isLoading = false;
  public error = '';

  private subscribers = 0;
  private requestId = 0;
  private unsubscribe?: () => void;
  private readonly detailsByHash = new Map<string, Promise<IBlock>>();
  private readonly headersByHash = new Map<string, IBlockHeaderInfo>();

  constructor(private readonly blockWatch: BlockWatch) {}

  public subscribe(): () => void {
    this.subscribers += 1;
    if (this.subscribers === 1) {
      // Register before loading the snapshot so a head arriving during startup cannot be missed.
      this.unsubscribe = this.blockWatch.events.on('best-blocks', () => void this.refresh());
      void this.refresh();
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.subscribers -= 1;
      if (this.subscribers) return;
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.requestId += 1;
      this.isLoading = false;
    };
  }

  public async refresh(): Promise<void> {
    if (!this.subscribers) return;
    const requestId = ++this.requestId;
    this.isLoading = true;

    try {
      await this.blockWatch.start();
      if (requestId !== this.requestId) return;
      const headers: IBlockHeaderInfo[] = [];
      let header = this.blockWatch.bestBlockHeader;
      this.latestHeader = header;

      while (headers.length < maxRecentBlocks) {
        if (requestId !== this.requestId) return;
        headers.push(header);
        this.headersByHash.set(header.blockHash, header);
        if (header.blockNumber === 0 || headers.length === maxRecentBlocks) break;
        header =
          this.blockWatch.latestHeaders.find(item => item.blockHash === header.parentHash) ??
          this.headersByHash.get(header.parentHash) ??
          (await this.blockWatch.getParentHeader(header));
      }

      if (requestId !== this.requestId) return;
      const results = await Promise.allSettled(headers.map(item => this.fetchBlock(item)));
      if (requestId !== this.requestId) return;
      const blocks = results.flatMap((result, index) => {
        if (result.status === 'fulfilled') return [result.value];
        const previous = this.blocks.find(block => block.hash === headers[index].blockHash);
        return previous ? [previous] : [];
      });
      // Only publish the matching chain snapshot; a slower earlier request cannot replace a newer head.
      this.blocks = blocks;
      this.error = results.some(result => result.status === 'rejected') ? 'Some block details are unavailable.' : '';
    } catch {
      if (requestId === this.requestId) this.error = 'Recent blocks are temporarily unavailable.';
    } finally {
      if (requestId === this.requestId) this.isLoading = false;
      for (const cache of [this.detailsByHash, this.headersByHash]) {
        while (cache.size > 20) cache.delete(cache.keys().next().value!);
      }
    }
  }

  public async fetchBlocks(lastBlockNumber: number | null, maxBlockCount: number): Promise<IBlock[]> {
    await this.blockWatch.start();
    const blocks: IBlock[] = [];
    let header =
      lastBlockNumber === null ? this.blockWatch.bestBlockHeader : await this.blockWatch.getHeader(lastBlockNumber);
    // Bound attempts, including failures, rather than scanning indefinitely for enough successes.
    for (let index = 0; index < maxBlockCount; index++) {
      try {
        blocks.push(await this.fetchBlock(header));
      } catch {
        // Other readable blocks remain useful to the block popover.
      }
      if (header.blockNumber === 0 || index === maxBlockCount - 1) break;
      header = await this.blockWatch.getParentHeader(header);
    }
    return blocks;
  }

  public async subscribeToBlocks(onBlock: (block: IBlock) => void): Promise<() => void> {
    let active = true;
    const publish = async (headers: IBlockHeaderInfo[]) => {
      for (const header of headers) {
        if (!active) return;
        try {
          const block = await this.fetchBlock(header);
          if (active) onBlock(block);
        } catch {
          // A subsequent head can still be shown when an individual block is unavailable.
        }
      }
    };
    const unsubscribe = this.blockWatch.events.on('best-blocks', headers => void publish(headers));
    try {
      await this.blockWatch.start();
      await publish(this.blockWatch.latestHeaders);
      return () => {
        active = false;
        unsubscribe();
      };
    } catch (error) {
      active = false;
      unsubscribe();
      throw error;
    }
  }

  private async fetchBlock(header: IBlockHeaderInfo): Promise<IBlock> {
    const { blockHash, blockNumber, author, blockTime } = header;
    const cached = this.detailsByHash.get(blockHash);
    if (cached) return cached;

    const request = (async () => {
      const events = await this.blockWatch.getEvents(header);
      let microgons = 0n;
      let micronots = 0n;
      let transactionCount = 0;
      for (const { event } of events) {
        if (event.section === 'blockRewards' && event.method === 'RewardCreated') {
          for (const reward of event.data.rewards) {
            if (reward.rewardType.type !== 'Miner') continue;
            microgons += reward.argons;
            micronots += reward.ownership;
          }
        }
        // Each included extrinsic, successful or failed, has exactly one system outcome.
        if (event.section === 'system' && (event.method === 'ExtrinsicSuccess' || event.method === 'ExtrinsicFailed')) {
          transactionCount += 1;
        }
      }
      return {
        number: blockNumber,
        hash: blockHash,
        author: author ?? '',
        microgons,
        micronots,
        transactionCount,
        timestamp: dayjs.utc(blockTime),
      };
    })();
    this.detailsByHash.set(blockHash, request);
    while (this.detailsByHash.size > 20) this.detailsByHash.delete(this.detailsByHash.keys().next().value!);
    try {
      return await request;
    } catch (error) {
      if (this.detailsByHash.get(blockHash) === request) this.detailsByHash.delete(blockHash);
      throw error;
    }
  }
}
