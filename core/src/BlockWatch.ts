import {
  getAuthorFromHeader,
  getFrameInfoFromHeader,
  getOfflineRegistry,
  type SignedBlock,
  getTickFromHeader,
  type Header,
} from '@argonprotocol/mainchain';
import { runtimeClient, type HistoricalQueryRecord } from '@argonprotocol/runtime-client';
import { createDeferred, type IDeferred } from './Deferred.js';
import type { ArgonApi, ArgonClient, ArgonCurrentQueryClient, MainchainClients } from './MainchainClients.js';
import { NetworkConfig } from './NetworkConfig.js';
import { createTypedEventEmitter } from './utils.js';
import { SingleFileQueue } from './SingleFileQueue.js';

export interface IBlockHeaderInfo {
  isFinalized: boolean;
  blockNumber: number;
  blockHash: string;
  blockTime: number;
  parentHash: string;
  author: string;
  tick: number;
  frameId?: number;
  frameRewardTicksRemaining?: number;
  isNewFrame?: boolean;
}

type ISubscriptionSource = 'archive' | 'pruned';
export type RuntimeSystemEventRecord = HistoricalQueryRecord<'system', 'events'>[number];

export class BlockWatch {
  private static readonly queryTimeoutMs = 120e3;
  private static readonly resumeProbeTimeoutMs = 5_000;
  private static readonly resumeCatchupGraceMs = 10_000;
  private static readonly resumeFinalizedLagThreshold = 4;
  private static readonly backgroundArchiveReadConcurrency = 3;
  private static readonly backgroundArchiveReadRetryDelayMs = 250;
  private static readonly maxBackgroundArchiveReadRetries = 3;

  public get finalizedBlockHeader(): IBlockHeaderInfo {
    return this.latestHeaders.at(0)!;
  }

  public get bestBlockHeader(): IBlockHeaderInfo {
    return this.latestHeaders.at(-1)!;
  }

  public events = createTypedEventEmitter<{
    // Emitted when 1 or more new blocks are finalized. Newest block is last in array.
    finalized: (blocks: [...otherFinalized: IBlockHeaderInfo[], finalized: IBlockHeaderInfo]) => void;
    // Emitted when best blocks are updated (on new head). Newest block is last in array.
    'best-blocks': (blocks: [...newBestBlocks: IBlockHeaderInfo[], bestBlock: IBlockHeaderInfo]) => void;
  }>();
  // Tracks all best block headers seen since latest finalized block
  public latestHeaders: IBlockHeaderInfo[] = [];
  public finalizedHashes: { [blockNumber: number]: string } = {};
  public isLoaded = createDeferred(false);
  private currentStateReady = createDeferred(false);
  private processingQueue = new SingleFileQueue();
  private backgroundArchiveReadQueue: (() => Promise<void>)[] = [];
  private activeBackgroundArchiveReadWorkers = 0;
  private apiByBlockHash = new Map<string, Promise<ArgonApi>>();
  private eventsByBlockHash = new Map<
    string,
    Promise<{ events: RuntimeSystemEventRecord[]; specVersion: number; api: ArgonApi }>
  >();

  public subscriptionClient!: ArgonClient;

  private unsubscribe: (() => void) | undefined;
  private activeSource: ISubscriptionSource = 'archive';
  private subscriptionGeneration: number = 0;
  private readonly clientEventUnsubscribes: (() => void)[] = [];
  private finalizedAheadRecoveryFailures: number = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingRestart: { reason: string; source: ISubscriptionSource; delayMs?: number } | undefined;
  private isRestarting: boolean = false;
  private recoveryReplayComplete?: IDeferred;
  private readonly failedRestartDelayMs = 2_500;
  private archiveFinalityClient?: ArgonClient;
  private archiveFinalizedBlockNumber = -1;

  constructor(
    public clients: MainchainClients,
    private forcePrunedClientSubscriptions = false,
  ) {
    this.clientEventUnsubscribes = [
      this.clients.events.on('degraded', (_error, clientType) => {
        if (!this.isLoaded.isSettled || this.isRestarting) {
          return;
        }
        if (clientType !== this.activeSource) {
          return;
        }

        this.scheduleRestart(this.getRecoverySource(), `Detected ${clientType} client degradation`);
      }),

      this.clients.events.on('working', (_path, clientType) => {
        if (!this.isLoaded.isSettled || this.isRestarting) {
          return;
        }
        if (clientType !== 'pruned' || this.forcePrunedClientSubscriptions || this.activeSource !== 'archive') {
          return;
        }
        if (this.getPreferredSubscriptionSource() !== 'pruned') {
          return;
        }
        this.scheduleRestart('pruned', 'Pruned client recovered');
      }),

      this.clients.events.on('on-pruned-client', () => {
        if (!this.isRestarting && (!this.isLoaded.isSettled || this.activeSource === 'pruned')) {
          return;
        }
        this.scheduleRestart('pruned', 'Switched to pruned client');
      }),
    ];
  }

  public async start(source = this.getPreferredSubscriptionSource()): Promise<void> {
    const catchupPromise = this.startWithCatchup(source);
    const currentStateReady = this.currentStateReady;
    void catchupPromise.catch(() => {
      if (currentStateReady.isResolved && this.currentStateReady === currentStateReady) {
        this.scheduleRestart(this.getRecoverySource(), 'Initial best-chain catchup failed');
      }
    });
    return await Promise.race([currentStateReady.promise, catchupPromise]);
  }

  public async startWithCatchup(source = this.getPreferredSubscriptionSource()): Promise<void> {
    if (this.isLoaded.isResolved || this.isLoaded.isRunning) {
      return this.isLoaded.promise;
    }
    if (this.isLoaded.isRejected) {
      this.isLoaded = createDeferred(false);
      this.currentStateReady = createDeferred(false);
    }
    this.isLoaded.setIsRunning(true);

    try {
      void this.processingQueue.stop();
      this.processingQueue = new SingleFileQueue();
      this.latestHeaders.length = 1;
      this.finalizedAheadRecoveryFailures = 0;
      const generation = ++this.subscriptionGeneration;
      try {
        await this.startSubscription(source, generation);
      } catch (error) {
        if (source !== 'pruned' || this.forcePrunedClientSubscriptions) {
          throw error;
        }

        console.warn('[BlockWatch]: Failed to start with pruned client, falling back to archive', { error });
        void this.processingQueue.stop();
        this.processingQueue = new SingleFileQueue();
        this.latestHeaders.length = 1;
        this.finalizedAheadRecoveryFailures = 0;
        await this.startSubscription('archive', ++this.subscriptionGeneration);
      }
      this.isLoaded.resolve();
    } catch (err) {
      this.isLoaded.reject(err);
    }
    return this.isLoaded.promise;
  }

  private async startSubscription(source: ISubscriptionSource, generation: number): Promise<void> {
    let unsub1: (() => void) | undefined;
    let unsub2: (() => void) | undefined;

    try {
      const { client, source: activeSource } = await this.getSubscriptionClient(source);
      this.activeSource = activeSource;
      this.subscriptionClient = client;
      const { finalizedBlockHeader: finalizedBlock, bestBlockHeader: bestBlock } =
        await BlockWatch.readCurrentHeaders(client);
      this.latestHeaders = [finalizedBlock];
      if (bestBlock.blockHash !== finalizedBlock.blockHash) {
        this.latestHeaders.push(bestBlock);
      }

      const initialBestTail = this.processingQueue.add(async () => {
        const bestTail = await this.fillNewHeadGap(finalizedBlock, bestBlock);
        if (generation !== this.subscriptionGeneration) {
          return;
        }
        this.latestHeaders = [finalizedBlock, ...bestTail];
      });

      unsub1 = await client.rpc.chain.subscribeNewHeads(async header => {
        const recoveryReplayComplete = this.recoveryReplayComplete;
        if (recoveryReplayComplete) {
          await recoveryReplayComplete.promise;
        }
        if (generation !== this.subscriptionGeneration) {
          return;
        }
        const announcedHeader = BlockWatch.readHeader(header);
        this.processingQueue.add(async () => {
          if (generation !== this.subscriptionGeneration) {
            return;
          }
          let gap: IBlockHeaderInfo[];
          try {
            gap = await this.fillNewHeadGap(this.finalizedBlockHeader, announcedHeader);
          } catch (error) {
            if (generation !== this.subscriptionGeneration) {
              return;
            }
            if (!isUnreadableBlockError(error)) {
              throw error;
            }

            const finalizedHeader = this.finalizedBlockHeader;
            console.debug('[BlockWatch]: Ignoring unreadable non-finalized head', {
              source: this.activeSource,
              generation,
              finalizedBlockNumber: finalizedHeader.blockNumber,
              finalizedBlockHash: finalizedHeader.blockHash,
              announcedBlockNumber: announcedHeader.blockNumber,
              announcedBlockHash: announcedHeader.blockHash,
              announcedParentHash: announcedHeader.parentHash,
              error: String(error),
            });
            return;
          }
          if (generation !== this.subscriptionGeneration) {
            return;
          }
          const newBlocks = gap.filter(x => !this.latestHeaders.some(y => y.blockHash === x.blockHash));
          this.latestHeaders = [this.finalizedBlockHeader, ...gap];
          this.finalizedAheadRecoveryFailures = 0;
          if (newBlocks.length) {
            this.events.emit('best-blocks', newBlocks as [...any, IBlockHeaderInfo]);
          }
        });
      });

      unsub2 = await client.rpc.chain.subscribeFinalizedHeads(async header => {
        // slight delay to allow newHeads to process first
        await new Promise(resolve => setTimeout(resolve, 100));
        const recoveryReplayComplete = this.recoveryReplayComplete;
        if (recoveryReplayComplete) {
          await recoveryReplayComplete.promise;
        }
        if (generation !== this.subscriptionGeneration) {
          return;
        }
        this.processingQueue.add(async () => {
          if (generation !== this.subscriptionGeneration) {
            return;
          }
          await this.setFinalizedHeader(header, generation);
        });
      });

      this.unsubscribe = () => {
        unsub1?.();
        unsub2?.();
      };
      this.currentStateReady.resolve();
      await initialBestTail.promise;
    } catch (error) {
      unsub1?.();
      unsub2?.();
      throw error;
    }
  }

  public stop(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.pendingRestart = undefined;
    this.apiByBlockHash.clear();
    this.eventsByBlockHash.clear();
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
    this.subscriptionGeneration += 1;
    this.isLoaded = createDeferred(false);
    this.currentStateReady = createDeferred(false);
  }

  public destroy(): void {
    this.stop();
    for (const unsubscribe of this.clientEventUnsubscribes) {
      unsubscribe();
    }
    this.clientEventUnsubscribes.length = 0;
  }

  public async refreshAfterResume(): Promise<void> {
    if (!this.isLoaded.isResolved || this.isRestarting) {
      return;
    }

    await new Promise(resolve => setTimeout(resolve, BlockWatch.resumeCatchupGraceMs));
    if (!this.isLoaded.isResolved || this.isRestarting) {
      return;
    }

    const watchedFinalized = this.finalizedBlockHeader;
    const archiveClient = await this.clients.archiveClientPromise;
    const currentFinalizedHeader = await this.runQueryWithTimeout(
      'getFinalizedHeaderAfterResume',
      archiveClient.rpc.chain.getFinalizedHead().then(hash => archiveClient.rpc.chain.getHeader(hash)),
      BlockWatch.resumeProbeTimeoutMs,
    );
    const currentFinalized = BlockWatch.readHeader(currentFinalizedHeader, true);
    const finalizedLag = currentFinalized.blockNumber - watchedFinalized.blockNumber;
    if (finalizedLag <= BlockWatch.resumeFinalizedLagThreshold) {
      return;
    }

    await this.restart(
      'archive',
      `Watched finalized block was stale after resume (${watchedFinalized.blockNumber} -> ${currentFinalized.blockNumber})`,
    );
  }

  public isSafeForPrunedClient(blockNumber: number): boolean {
    if (this.activeSource !== 'pruned') {
      return false;
    }
    const finalizedNumber = this.finalizedBlockHeader.blockNumber;
    // TODO: we could add 256 blocks if we obtain the first block synced by the pruned client
    return blockNumber >= finalizedNumber;
  }

  /**
   * Gets an appropriate client for this header. The local node will be pruned to 256 finalized blocks.
   * @param headerOrNumber
   */
  public getRpcClient(headerOrNumber: Header | number): Promise<ArgonClient> {
    const headerNumber = typeof headerOrNumber === 'number' ? headerOrNumber : headerOrNumber.number.toNumber();

    if (this.activeSource === 'pruned' && this.clients.prunedClientPromise) {
      if (this.isSafeForPrunedClient(headerNumber)) {
        return this.clients.prunedClientPromise;
      }
    }
    return this.clients.archiveClientPromise;
  }

  public async getFinalizedHash(blockNumber: number): Promise<string> {
    const finalizedHash = this.finalizedHashes[blockNumber];
    if (finalizedHash) {
      return finalizedHash;
    }
    return await this.readWithArchiveRetry(blockNumber, `getFinalizedHash(${blockNumber})`, client =>
      client.rpc.chain.getBlockHash(blockNumber).then(x => x.toHex()),
    );
  }

  public async getHeader(
    block: number | Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>,
  ): Promise<IBlockHeaderInfo> {
    const blockNumber = typeof block === 'number' ? block : block.blockNumber;
    if (blockNumber < 0) {
      throw new Error(`[BlockWatch] getHeader called with negative blockNumber (${blockNumber})`);
    }
    const best = this.latestHeaders.find(x => x.blockNumber === blockNumber);
    if (best && (typeof block === 'number' || best.blockHash.toLowerCase() === block.blockHash.toLowerCase())) {
      return best;
    }
    if (typeof block !== 'number') {
      const header = await this.readWithArchiveRetry(blockNumber, `getHeader(${blockNumber})`, client =>
        client.rpc.chain.getHeader(block.blockHash),
      );
      return BlockWatch.readHeader(header, blockNumber <= this.finalizedBlockHeader.blockNumber);
    }
    return await this.getHeaderByBlockNumber(blockNumber);
  }

  public async getHeaderByBlockNumber(blockNumber: number): Promise<IBlockHeaderInfo> {
    if (blockNumber < 0) {
      throw new Error(`[BlockWatch] getHeaderByBlockNumber called with negative blockNumber (${blockNumber})`);
    }
    const header = await this.readWithArchiveRetry(
      blockNumber,
      `getHeaderByBlockNumber(${blockNumber})`,
      async client => {
        const blockHash = await client.rpc.chain.getBlockHash(blockNumber);
        return await client.rpc.chain.getHeader(blockHash);
      },
    );
    return BlockWatch.readHeader(header, blockNumber <= this.finalizedBlockHeader.blockNumber);
  }

  public async getParentHeader(header: IBlockHeaderInfo): Promise<IBlockHeaderInfo> {
    const parentNumber = header.blockNumber - 1;
    const parentHeader = await this.readWithArchiveRetry(
      parentNumber,
      `getParentHeader(${header.blockNumber})`,
      client => client.rpc.chain.getHeader(header.parentHash),
    );
    return BlockWatch.readHeader(parentHeader);
  }

  public async getBlockTime(blockNumber: number): Promise<Date> {
    const header = await this.getHeader(blockNumber);
    return new Date(header.blockTime);
  }

  public withBackgroundArchiveRead<T>(read: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.backgroundArchiveReadQueue.push(async () => {
        for (let attempt = 0; attempt <= BlockWatch.maxBackgroundArchiveReadRetries; attempt += 1) {
          try {
            resolve(await read());
            return;
          } catch (error) {
            const message = String(error).toLowerCase();
            const isRateLimited =
              message.includes('429') ||
              message.includes('too many requests') ||
              message.includes('rate limit') ||
              message.includes('throttl');
            if (!isRateLimited || attempt === BlockWatch.maxBackgroundArchiveReadRetries) {
              reject(error);
              return;
            }

            const exponentialDelay = BlockWatch.backgroundArchiveReadRetryDelayMs * 2 ** attempt;
            const jitter = Math.floor(Math.random() * BlockWatch.backgroundArchiveReadRetryDelayMs);
            const retryAfter = String(error).match(/retry[- ]after\s*[:=]\s*(\d+)/i)?.[1];
            await new Promise(resolve =>
              setTimeout(resolve, retryAfter ? Number(retryAfter) * 1_000 : exponentialDelay + jitter),
            );
          }
        }
      });

      while (
        this.activeBackgroundArchiveReadWorkers < BlockWatch.backgroundArchiveReadConcurrency &&
        this.backgroundArchiveReadQueue.length
      ) {
        this.activeBackgroundArchiveReadWorkers += 1;
        void this.runBackgroundArchiveReadWorker();
      }
    });
  }

  private async runBackgroundArchiveReadWorker(): Promise<void> {
    try {
      let read = this.backgroundArchiveReadQueue.shift();
      while (read) {
        await read();
        read = this.backgroundArchiveReadQueue.shift();
      }
    } finally {
      this.activeBackgroundArchiveReadWorkers -= 1;
    }
  }

  public async getFinalizedApi(): Promise<ArgonCurrentQueryClient> {
    const api = await this.getApi(this.finalizedBlockHeader);
    return runtimeClient(api);
  }

  public async getLatestFinalizedSnapshot(): Promise<{ block: IBlockHeaderInfo; api: ArgonCurrentQueryClient }> {
    const header = await this.readWithArchiveRetry(
      this.finalizedBlockHeader.blockNumber,
      'getLatestFinalizedSnapshot',
      async client => {
        const hash = await client.rpc.chain.getFinalizedHead();
        return await client.rpc.chain.getHeader(hash);
      },
    );
    const block = BlockWatch.readHeader(header, true);
    return { block, api: runtimeClient(await this.getApi(block)) };
  }

  public async getCurrentApi(): Promise<ArgonCurrentQueryClient> {
    const initialBestHeader = this.bestBlockHeader;
    try {
      const api = await this.getApi(initialBestHeader);
      return runtimeClient(api);
    } catch (error) {
      if (initialBestHeader.isFinalized) {
        throw error;
      }

      const latestBestHeader = this.bestBlockHeader;
      if (latestBestHeader.blockHash !== initialBestHeader.blockHash) {
        console.warn('[BlockWatch]: Failed to decorate best block, retrying with newer best block', {
          bestBlockNumber: initialBestHeader.blockNumber,
          latestBestBlockNumber: latestBestHeader.blockNumber,
          error: String(error),
        });
        try {
          const api = await this.getApi(latestBestHeader);
          return runtimeClient(api);
        } catch (nextError) {
          error = nextError;
        }
      }

      const archiveClient = await this.clients.archiveClientPromise;
      const archiveBestHeader = BlockWatch.readHeader(
        await this.runQueryWithTimeout('getCurrentApi.archiveBestHeader', archiveClient.rpc.chain.getHeader()),
      );
      if (archiveBestHeader.blockHash === latestBestHeader.blockHash) {
        throw error;
      }

      console.warn('[BlockWatch]: Failed to decorate watched best block, retrying with archive best block', {
        bestBlockNumber: latestBestHeader.blockNumber,
        archiveBestBlockNumber: archiveBestHeader.blockNumber,
        error: String(error),
      });

      const api = await this.getApi(archiveBestHeader);
      return runtimeClient(api);
    }
  }

  public async getApi(block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>): Promise<ArgonApi> {
    const cached = this.apiByBlockHash.get(block.blockHash);
    if (cached) return await cached;

    const promise = this.readWithArchiveRetry(block.blockNumber, `getApi(${block.blockNumber})`, client =>
      client.at(block.blockHash),
    );
    this.apiByBlockHash.set(block.blockHash, promise);
    this.trimBlockCaches();

    try {
      return await promise;
    } catch (error) {
      if (this.apiByBlockHash.get(block.blockHash) === promise) {
        this.apiByBlockHash.delete(block.blockHash);
      }
      throw error;
    }
  }

  public async getEventsWithSpec(
    block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>,
  ): Promise<{ events: RuntimeSystemEventRecord[]; specVersion: number; api: ArgonApi }> {
    const cached = this.eventsByBlockHash.get(block.blockHash);
    if (cached) return await cached;

    const promise = this.readWithArchiveRetry(
      block.blockNumber,
      `getEventsWithSpec(${block.blockNumber})`,
      async client => {
        // ApiPromise.at binds storage reads to this block while selecting the
        // runtime registry from its parent state, including upgrade blocks.
        const api = await client.at(block.blockHash);
        const events = await api.query.system.events();
        return { events: [...events], specVersion: api.runtimeVersion.specVersion.toNumber(), api };
      },
    );
    this.eventsByBlockHash.set(block.blockHash, promise);
    this.trimBlockCaches();

    try {
      const result = await promise;
      if (this.eventsByBlockHash.get(block.blockHash) === promise) {
        this.apiByBlockHash.set(block.blockHash, Promise.resolve(result.api));
        this.trimBlockCaches();
      }
      return result;
    } catch (error) {
      if (this.eventsByBlockHash.get(block.blockHash) === promise) {
        this.eventsByBlockHash.delete(block.blockHash);
        this.apiByBlockHash.delete(block.blockHash);
      }
      throw error;
    }
  }

  public async getEvents(
    block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>,
  ): Promise<RuntimeSystemEventRecord[]> {
    return (await this.getEventsWithSpec(block)).events;
  }

  public async getBlock(block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>): Promise<SignedBlock> {
    return await this.readWithArchiveRetry(block.blockNumber, `getBlock(${block.blockNumber})`, client =>
      client.rpc.chain.getBlock(block.blockHash),
    );
  }

  private trimBlockCaches(): void {
    while (this.apiByBlockHash.size > 10) {
      const oldestKey = this.apiByBlockHash.keys().next().value;
      if (!oldestKey) break;
      this.apiByBlockHash.delete(oldestKey);
    }

    while (this.eventsByBlockHash.size > 10) {
      const oldestKey = this.eventsByBlockHash.keys().next().value;
      if (!oldestKey) break;
      this.eventsByBlockHash.delete(oldestKey);
    }
  }

  private async setFinalizedHeader(header: Header, generation = this.subscriptionGeneration): Promise<void> {
    if (generation !== this.subscriptionGeneration) {
      return;
    }
    const finalizedHash = header.hash.toHex();
    const finalizedNumber = header.number.toNumber();
    const bestKnown = this.bestBlockHeader.blockNumber;
    // If finalized is ahead of what we know, or not in our history at all
    if (finalizedNumber > bestKnown || !this.latestHeaders.some(x => x.blockHash === finalizedHash)) {
      if (finalizedNumber > bestKnown) {
        console.warn('[BlockWatch]: Finalized header is ahead of known best, filling gap', {
          finalizedNumber,
          bestKnown,
        });
      } else {
        console.warn('[BlockWatch]: Finalized header not found in known best blocks, filling gap', {
          finalizedNumber,
          latestHeaders: this.latestHeaders,
        });
      }
      try {
        const client = await this.getRpcClient(finalizedNumber);
        const bestHeader = await this.queryWithArchiveRetry(
          client,
          `getBestHeader(${finalizedNumber})`,
          selectedClient => selectedClient.rpc.chain.getHeader(),
          { blockNumber: finalizedNumber, finalizedNumber },
        );
        if (generation !== this.subscriptionGeneration) {
          return;
        }
        // presume our old finalized is still valid, fill in the gap to the new best
        const finalizedHeader = this.finalizedBlockHeader;
        const recoveredBestHeader = BlockWatch.readHeader(bestHeader);
        // After an RPC timeout, finalized subscriptions can advance before a fresh best-head query catches up.
        // The announced finalized header is canonical and must remain the minimum recovery head.
        const recoveryHead =
          recoveredBestHeader.blockNumber <= finalizedNumber
            ? BlockWatch.readHeader(header, true)
            : recoveredBestHeader;
        const bestTail = await this.fillNewHeadGap(finalizedHeader, recoveryHead);
        if (generation !== this.subscriptionGeneration) {
          return;
        }
        // New canonical window: [latest finalized ... best]
        this.latestHeaders = [finalizedHeader, ...bestTail];

        if (this.bestBlockHeader.blockNumber <= bestKnown) {
          this.finalizedAheadRecoveryFailures += 1;
          if (this.finalizedAheadRecoveryFailures >= 3) {
            this.scheduleRestart(
              this.getRecoverySource(),
              `Finalized head stayed ahead of best (${finalizedNumber} > ${bestKnown})`,
            );
          }
        } else {
          this.finalizedAheadRecoveryFailures = 0;
        }

        // Emit best-blocks for the new chain past finalized
        if (bestTail.length > 0) {
          this.events.emit('best-blocks', bestTail as [...any, IBlockHeaderInfo]);
        }
      } catch (error) {
        if (generation !== this.subscriptionGeneration) {
          return;
        }
        this.finalizedAheadRecoveryFailures += 1;
        if (this.finalizedAheadRecoveryFailures >= 3) {
          this.scheduleRestart(this.getRecoverySource(), `Failed to recover finalized gap at block ${finalizedNumber}`);
        }
        throw error;
      }
    }

    const finalized: IBlockHeaderInfo[] = [];
    let toDeleteCount = 0;
    for (let i = 0; i < this.latestHeaders.length; i++) {
      const h = this.latestHeaders[i];
      if (h.blockNumber <= finalizedNumber) {
        this.finalizedHashes[h.blockNumber] = h.blockHash;
        if (h.blockNumber < finalizedNumber) {
          toDeleteCount++;
        }
        h.isFinalized = true;
        finalized.push(h);
      }
      if (h.blockHash === finalizedHash) {
        break;
      }
    }
    if (finalized.length > 0) {
      this.events.emit('finalized', finalized as [...any, IBlockHeaderInfo]);
    }

    if (toDeleteCount > 0) {
      this.latestHeaders.splice(0, toDeleteCount);
    }
  }

  private async fillNewHeadGap(
    finalizedHeader: IBlockHeaderInfo,
    newHeader: Header | IBlockHeaderInfo,
  ): Promise<IBlockHeaderInfo[]> {
    const headers: IBlockHeaderInfo[] = [];
    let walkBack: IBlockHeaderInfo = 'blockHash' in newHeader ? newHeader : BlockWatch.readHeader(newHeader);
    while (walkBack.blockNumber > finalizedHeader.blockNumber) {
      headers.push(walkBack);
      walkBack = await this.getParentHeader(walkBack);
    }
    return headers.reverse();
  }

  private async readWithArchiveRetry<T>(
    blockNumber: number,
    label: string,
    query: (client: ArgonClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.getRpcClient(blockNumber);
    return await this.queryWithArchiveRetry(client, label, query, { blockNumber });
  }

  private async queryWithArchiveRetry<T>(
    client: ArgonClient,
    label: string,
    query: (client: ArgonClient) => Promise<T>,
    details: Record<string, unknown> & { blockNumber: number },
  ): Promise<T> {
    try {
      return await this.runQueryWithTimeout(label, query(client));
    } catch (error) {
      if (!this.shouldRetryOnArchive(error)) {
        throw error;
      }

      const archiveClient = await this.clients.archiveClientPromise;
      if (archiveClient === client) {
        throw error;
      }

      if (this.archiveFinalityClient !== archiveClient) {
        this.archiveFinalityClient = archiveClient;
        this.archiveFinalizedBlockNumber = -1;
      }

      const archiveDeadline = Date.now() + BlockWatch.queryTimeoutMs;
      const runArchiveQuery = async <R>(archiveLabel: string, archiveQuery: () => Promise<R>): Promise<R> => {
        const timeoutMs = archiveDeadline - Date.now();
        if (timeoutMs <= 0) {
          throw new Error(`[BlockWatch] Query timed out after ${BlockWatch.queryTimeoutMs}ms (${archiveLabel})`);
        }
        return await this.runQueryWithTimeout(archiveLabel, archiveQuery(), timeoutMs);
      };

      if (this.archiveFinalizedBlockNumber < details.blockNumber) {
        try {
          const archiveFinalizedHash = await runArchiveQuery(`${label}.archiveFinalizedHash`, () =>
            archiveClient.rpc.chain.getFinalizedHead(),
          );
          const archiveFinalizedHeader = await runArchiveQuery(`${label}.archiveFinalizedHeader`, () =>
            archiveClient.rpc.chain.getHeader(archiveFinalizedHash),
          );
          const finalizedBlockNumber = BlockWatch.readHeader(archiveFinalizedHeader, true).blockNumber;
          this.archiveFinalizedBlockNumber = Math.max(this.archiveFinalizedBlockNumber, finalizedBlockNumber);
        } catch (archiveError) {
          console.warn(`[BlockWatch]: ${label} could not verify archive finality`, {
            ...details,
            error: String(error),
            archiveError: String(archiveError),
          });
          throw error;
        }
      }

      if (this.archiveFinalizedBlockNumber < details.blockNumber) {
        console.warn(`[BlockWatch]: ${label} archive fallback is behind requested block`, {
          ...details,
          archiveFinalizedBlockNumber: this.archiveFinalizedBlockNumber,
          error: String(error),
        });
        throw error;
      }

      console.warn(`[BlockWatch]: ${label} failed on selected client, retrying on archive`, {
        ...details,
        error: String(error),
      });
      return await runArchiveQuery(label, () => query(archiveClient));
    }
  }

  private shouldRetryOnArchive(error: unknown): boolean {
    const message = String(error).toLowerCase();
    return (
      (message.includes('blockwatch') && message.includes('query timed out')) ||
      isUnreadableBlockError(error) ||
      message.includes('websocket is not connected') ||
      message.includes('no response received from rpc endpoint') ||
      message.includes('abnormal closure') ||
      message.includes('disconnected from ws://') ||
      message.includes('disconnected from wss://')
    );
  }

  private async runQueryWithTimeout<T>(
    label: string,
    promise: Promise<T>,
    timeoutMs = BlockWatch.queryTimeoutMs,
  ): Promise<T> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`[BlockWatch] Query timed out after ${timeoutMs}ms (${label})`));
      }, timeoutMs);
    });

    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private getPreferredSubscriptionSource(): ISubscriptionSource {
    if (this.forcePrunedClientSubscriptions) {
      return 'pruned';
    }
    return this.clients.prunedClientPromise ? 'pruned' : 'archive';
  }

  private getRecoverySource(): ISubscriptionSource {
    if (this.activeSource === 'pruned') {
      return 'archive';
    }
    return this.getPreferredSubscriptionSource();
  }

  private async getSubscriptionClient(
    source: ISubscriptionSource,
  ): Promise<{ client: ArgonClient; source: ISubscriptionSource }> {
    if (source === 'pruned') {
      const client = await this.clients.prunedClientPromise;
      if (!client) {
        throw new Error('No pruned client available for BlockWatch subscriptions');
      }
      return { client, source };
    }
    return { client: await this.clients.archiveClientPromise, source };
  }

  private scheduleRestart(source: ISubscriptionSource, reason: string, delayMs = 250): void {
    if (!this.unsubscribe && !this.isRestarting && !this.isLoaded.isSettled && this.subscriptionGeneration === 0) {
      return;
    }
    this.pendingRestart = { reason, source, delayMs };
    if (this.isRestarting || this.restartTimer) {
      return;
    }

    console.warn('[BlockWatch]: Restarting subscriptions soon', {
      reason,
      source,
    });
    this.restartTimer = setTimeout(() => {
      const pendingRestart = this.pendingRestart;
      this.restartTimer = undefined;
      this.pendingRestart = undefined;
      if (!pendingRestart) {
        return;
      }
      void this.restart(pendingRestart.source, pendingRestart.reason);
    }, delayMs);
  }

  private async restart(source: ISubscriptionSource, reason: string): Promise<void> {
    if (this.isRestarting) {
      return;
    }
    this.isRestarting = true;
    const previousHeaders = [...this.latestHeaders];
    const previousFinalized = previousHeaders.at(0);
    const previousBest = previousHeaders.at(-1);
    let recoveredSubscriptionsActive = false;
    const recoveryReplayComplete = createDeferred(false);
    this.recoveryReplayComplete = recoveryReplayComplete;

    try {
      console.warn('[BlockWatch]: Restarting subscriptions', {
        reason,
        source,
      });
      this.stop();
      await this.startWithCatchup(source);
      recoveredSubscriptionsActive = true;

      if (previousFinalized) {
        const recoveredFinalized = this.finalizedBlockHeader;
        if (
          recoveredFinalized.blockNumber > previousFinalized.blockNumber ||
          recoveredFinalized.blockHash !== previousFinalized.blockHash
        ) {
          const generation = this.subscriptionGeneration;
          const finalizedReplay = this.processingQueue.add(async () => {
            const recoveredFinalizedBlocks =
              recoveredFinalized.blockNumber > previousFinalized.blockNumber
                ? await this.fillNewHeadGap(previousFinalized, recoveredFinalized)
                : [recoveredFinalized];
            if (generation !== this.subscriptionGeneration) {
              return;
            }
            for (const block of recoveredFinalizedBlocks) {
              block.isFinalized = true;
              this.finalizedHashes[block.blockNumber] = block.blockHash;
            }
            this.events.emit('finalized', recoveredFinalizedBlocks as [...IBlockHeaderInfo[], IBlockHeaderInfo]);
          });
          await finalizedReplay.promise;
        }
      }

      if (previousBest) {
        const recoveredBest = this.bestBlockHeader;
        const recoveredBestBlocks = this.latestHeaders.filter(x => x.blockNumber > previousBest.blockNumber);
        if (!recoveredBestBlocks.length && recoveredBest.blockHash !== previousBest.blockHash) {
          recoveredBestBlocks.push(recoveredBest);
        }
        if (recoveredBestBlocks.length) {
          this.events.emit('best-blocks', recoveredBestBlocks as [...IBlockHeaderInfo[], IBlockHeaderInfo]);
        }
      }
    } catch (error) {
      if (recoveredSubscriptionsActive) {
        this.stop();
      }
      if (previousHeaders.length) {
        this.latestHeaders = previousHeaders;
      }
      console.error('[BlockWatch]: Failed to restart subscriptions', { reason, error });
      this.pendingRestart = {
        source,
        reason,
        delayMs: this.failedRestartDelayMs,
      };
    } finally {
      if (this.recoveryReplayComplete === recoveryReplayComplete) {
        this.recoveryReplayComplete = undefined;
        recoveryReplayComplete.resolve();
      }
      this.isRestarting = false;
      const pendingRestart = this.pendingRestart;
      if (!pendingRestart) {
        return;
      }
      this.pendingRestart = undefined;
      this.scheduleRestart(pendingRestart.source, pendingRestart.reason, pendingRestart.delayMs);
    }
  }

  public static async readCurrentHeaders(
    client: ArgonClient,
  ): Promise<Pick<BlockWatch, 'finalizedBlockHeader' | 'bestBlockHeader'>> {
    const finalizedHeader = await client.rpc.chain.getFinalizedHead().then(hash => client.rpc.chain.getHeader(hash));
    const finalizedBlockHeader = BlockWatch.readHeader(finalizedHeader, true);
    const bestBlockHeader = BlockWatch.readHeader(await client.rpc.chain.getHeader());
    return { finalizedBlockHeader, bestBlockHeader };
  }

  public static readHeader(header: Header, isFinalized = false): IBlockHeaderInfo {
    const frameInfo = getFrameInfoFromHeader(header);
    const tick = getTickFromHeader(header)!;
    let blockTime = 0;
    for (const x of header.digest.logs) {
      if (x.isConsensus) {
        const [engineId, data] = x.asConsensus;
        if (engineId.toString() === 'ISTM') {
          const blockTimeRaw = getOfflineRegistry().createType('u64', data);
          // timestamp is in seconds
          blockTime = blockTimeRaw.toNumber() * 1000;
          break;
        }
      }
    }

    if (blockTime === 0 && tick > 0) {
      try {
        blockTime = tick * NetworkConfig.tickMillis;
      } catch {
        // NetworkConfig may not be initialized yet in some test paths.
      }
    }

    return {
      isFinalized,
      blockTime,
      blockNumber: header.number.toNumber(),
      blockHash: header.hash.toHex(),
      parentHash: header.parentHash.toHex(),
      tick,
      author: getAuthorFromHeader(header)!,
      frameId: frameInfo?.frameId,
      frameRewardTicksRemaining: frameInfo?.frameRewardTicksRemaining,
      isNewFrame: frameInfo?.isNewFrame,
    };
  }
}

export function isUnreadableBlockError(error: unknown): boolean {
  const message = String(error).toLowerCase();
  return (
    message.includes('unable to retrieve header and parent from supplied hash') ||
    (message.includes('4003') && (message.includes('state already discarded') || message.includes('unknown block')))
  );
}
