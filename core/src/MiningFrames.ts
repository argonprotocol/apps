import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import type { ArgonApi, MainchainClients } from './MainchainClients.js';
import type { IFrameHistory, IFrameHistoryMap } from './interfaces/IFramesHistory.js';
import { NetworkConfig } from './NetworkConfig.js';
import FramesHistoryTestnet from './data/frames.testnet.json' with { type: 'json' };
import FramesHistoryMainnet from './data/frames.mainnet.json' with { type: 'json' };
import { createDeferred } from './Deferred.js';
import { createTypedEventEmitter, getPercent, raceWithTimeout } from './utils.js';
import { SingleFileQueue } from './SingleFileQueue.js';
import { BlockWatch, isUnreadableBlockError, type IBlockHeaderInfo } from './BlockWatch.js';

dayjs.extend(utc);

export interface IFrameUpdatesWriter {
  write(data: string): Promise<void>;
  read(): Promise<string | null>;
}

/**
 * A frame is the period from noon EDT to the next noon EDT that a cohort of
 * miners rotates. The first frame (frame 0) was the period between bidding start and Frame 1 beginning.
 *
 * NOTE: frames guarantee 1440 reward ticks, so they can drift longer than the noon to noon period over time
 */
export class MiningFrames {
  public currentFrameId: number;
  public currentFrameRewardTicksRemaining;
  public get frames(): IFrameHistory[] {
    return Object.values(this.framesById).sort((a, b) => a.frameId - b.frameId);
  }
  public framesById: IFrameHistoryMap;
  public readonly blockWatch: BlockWatch;
  public currentTick: number;

  public events = createTypedEventEmitter<{
    'on-frame': (frame: { frameId: number; blockNumber: number; blockHash: string }) => void;
    'on-tick': (tick: number) => void;
  }>();

  public get isLoadedPromise(): Promise<void> {
    return this.load();
  }

  public get frameIds(): number[] {
    return Object.keys(this.framesById)
      .map(Number)
      .sort((a, b) => a - b);
  }

  private loadDeferred = createDeferred<void>(false);
  private readonly ownsBlockWatch: boolean;
  private readonly unsubscribes: (() => void)[] = [];
  private readonly updateQueue = new SingleFileQueue();
  private pendingFrameRefresh?: { throughFrameId: number };
  private lastBestBlock?: IBlockHeaderInfo;

  constructor(
    private readonly clients: MainchainClients,
    blockWatch?: BlockWatch,
    private updatesWriter?: IFrameUpdatesWriter,
  ) {
    if (!NetworkConfig.networkName) {
      throw new Error('NetworkConfig.networkName is not set');
    }
    this.framesById = {};
    this.ownsBlockWatch = !blockWatch;
    this.blockWatch = blockWatch ?? new BlockWatch(this.clients);
    this.currentTick = 0;
    this.currentFrameRewardTicksRemaining = NetworkConfig.rewardTicksPerFrame;

    if (NetworkConfig.networkName === 'mainnet') {
      for (const frame of FramesHistoryMainnet as unknown as IFrameHistory[]) {
        frame.dateStart = toDateSafe(frame.dateStart);
        this.framesById[frame.frameId] = frame;
      }
    } else if (NetworkConfig.networkName === 'testnet') {
      for (const frame of FramesHistoryTestnet as unknown as IFrameHistory[]) {
        frame.dateStart = toDateSafe(frame.dateStart);
        this.framesById[frame.frameId] = frame;
      }
    }

    this.currentFrameId = Math.max(...this.frameIds, 0);
  }

  public async load(): Promise<void> {
    if (this.loadDeferred.isRejected) {
      this.loadDeferred = createDeferred<void>(false);
    }
    if (this.loadDeferred.isResolved || this.loadDeferred.isRunning) return this.loadDeferred.promise;
    this.loadDeferred.setIsRunning(true);

    let startedLoadTimer = false;
    let realtimeWatch: (() => void) | undefined;
    try {
      console.time('[Mining Frames] loaded');
      startedLoadTimer = true;

      if (this.updatesWriter) {
        const savedFrameHistory = await this.updatesWriter
          .read()
          .then(x => JSON.parse(x ?? '[]') as IFrameHistory[])
          .catch(err => {
            const message = String(err).toLowerCase();
            if (!message.includes('no such file or directory') && !message.includes('not found')) {
              console.error(`Error reading from mining frames file`, err);
            }
            return [];
          });

        if (Array.isArray(savedFrameHistory) && savedFrameHistory.length > 0) {
          for (const frame of savedFrameHistory) {
            frame.dateStart = toDateSafe(frame.dateStart);
            this.framesById[frame.frameId] = frame;
          }
          this.currentFrameId = Math.max(...this.frameIds);
        }
      }
      if (!this.framesById[0]) {
        const client = await this.clients.prunedClientOrArchivePromise;
        const genesisHash = client.genesisHash.toHex();
        const spec = client.runtimeVersion;
        const genesisTick = NetworkConfig.get().genesisTick;

        this.setFrameHistory({
          frameId: 0,
          frameStartTick: genesisTick,
          dateStart: MiningFrames.getTickDate(genesisTick),
          firstBlockNumber: 0,
          firstBlockHash: genesisHash,
          firstBlockTick: genesisTick,
          firstBlockSpecVersion: spec.specVersion.toNumber(),
        });
      }

      const frameIds = this.frameIds.filter(frameId => frameId >= 0);
      const missingFrameCount = Math.max(0, this.currentFrameId + 1 - frameIds.length);
      const firstMissingFrameId = frameIds.findIndex((frameId, index) => frameId !== index);
      console.log(
        `[Mining Frames] Loading with current frame ID: ${this.currentFrameId} of known frames ${this.frameIds.length} (${missingFrameCount} missing)`,
      );

      const blockWatchStartedAt = Date.now();
      await this.blockWatch.start();
      console.info(`[Mining Frames] Block watch ready in ${Date.now() - blockWatchStartedAt}ms`);

      realtimeWatch = this.blockWatch.events.on('best-blocks', headers => void this.onBestBlocks(headers));
      const initialRefreshStartedAt = Date.now();
      await this.onBestBlocks(
        this.blockWatch.latestHeaders,
        firstMissingFrameId === -1 ? this.currentFrameId : firstMissingFrameId,
      );
      console.info(`[Mining Frames] Initial frame refresh ready in ${Date.now() - initialRefreshStartedAt}ms`);

      this.unsubscribes.push(realtimeWatch);
      realtimeWatch = undefined;
      this.loadDeferred.resolve();
      console.timeEnd('[Mining Frames] loaded');
      startedLoadTimer = false;
    } catch (error) {
      if (startedLoadTimer) {
        console.timeEnd('[Mining Frames] loaded');
      }
      realtimeWatch?.();
      this.loadDeferred.reject(error);
    }
    return this.loadDeferred.promise;
  }

  public async clientAt(block: { blockHash: string; blockNumber: number }): Promise<ArgonApi> {
    return await this.blockWatch.getApi(block);
  }

  public async getFrameStart(frameId: number): Promise<{ frame: IFrameHistory; api: ArgonApi }> {
    const frame = this.framesById[frameId];
    if (!frame?.firstBlockHash || frame.firstBlockNumber == null) {
      throw new Error(`No starting block for frame ${frameId}`);
    }

    const resolvedFrame = { ...frame };
    const initialBlock = {
      blockHash: frame.firstBlockHash,
      blockNumber: frame.firstBlockNumber,
    };
    try {
      const api = await this.clientAt(initialBlock);
      return { frame: resolvedFrame, api };
    } catch (error) {
      if (!isUnreadableBlockError(error)) {
        throw error;
      }

      const refresh = this.updateQueue.add(() => this.checkForFrameChange([...this.blockWatch.latestHeaders], frameId));
      await raceWithTimeout(refresh.promise, 120e3, () => {
        throw error;
      });

      const refreshedFrame = this.framesById[frameId];
      if (
        !refreshedFrame?.firstBlockHash ||
        refreshedFrame.firstBlockNumber == null ||
        (refreshedFrame.firstBlockHash === initialBlock.blockHash &&
          refreshedFrame.firstBlockNumber === initialBlock.blockNumber)
      ) {
        throw error;
      }

      const resolvedFrame = { ...refreshedFrame };
      const api = await this.clientAt({
        blockHash: refreshedFrame.firstBlockHash,
        blockNumber: refreshedFrame.firstBlockNumber,
      });
      return { frame: resolvedFrame, api };
    }
  }

  private async onBestBlocks(headers: IBlockHeaderInfo[], throughFrameId?: number): Promise<void> {
    const result = this.updateQueue.add(async () => {
      const first = headers[0];
      const latest = headers.at(-1);
      const previous = this.lastBestBlock;
      if (previous && first && !headers.some(header => header.blockHash === previous.blockHash)) {
        const extendsPrevious =
          first.blockNumber === previous.blockNumber + 1 && first.parentHash === previous.blockHash;
        if (!extendsPrevious) throughFrameId ??= this.blockWatch.finalizedBlockHeader?.frameId ?? 0;
      }
      this.lastBestBlock = latest;
      await this.checkForFrameChange(headers, throughFrameId);

      if (latest) {
        if (this.currentTick < latest.tick) {
          this.currentTick = latest.tick;
          this.events.emit('on-tick', this.currentTick);
        }
        if (latest.frameRewardTicksRemaining !== undefined) {
          this.currentFrameRewardTicksRemaining = latest.frameRewardTicksRemaining;
        } else {
          const client = await this.clientAt(latest);
          this.currentFrameRewardTicksRemaining =
            (await client.query.miningSlot.frameRewardTicksRemaining()) ?? this.currentFrameRewardTicksRemaining;
        }
      }
    });
    await result.promise.catch(err => {
      console.error('Error processing mining frames update queue', err);
    });
  }

  public async stop(): Promise<void> {
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.unsubscribes.length = 0;
    await this.updateQueue.stop();
    if (this.ownsBlockWatch) {
      this.blockWatch.destroy();
    }
  }

  public earliestWithSpec(specVersion: number): number {
    const frameIds = [...this.frameIds];
    for (const frameId of frameIds) {
      const frame = this.framesById[frameId];
      if (frame.firstBlockSpecVersion && frame.firstBlockSpecVersion >= specVersion) {
        return frameId;
      }
    }
    return this.currentFrameId;
  }

  public async waitForFrameId(frameId: number): Promise<void> {
    if (this.framesById[frameId]) return;

    if (frameId <= this.currentFrameId) {
      if (!this.pendingFrameRefresh || frameId < this.pendingFrameRefresh.throughFrameId) {
        this.pendingFrameRefresh = { throughFrameId: frameId };
      }
      throw new Error(`Frame ID ${frameId} is not present in frame history; retry when frame history is available.`);
    }

    return new Promise(resolve => {
      const unsubscribe = this.events.on('on-frame', () => {
        if (this.framesById[frameId]) {
          resolve();
          unsubscribe();
        }
      });
    });
  }

  public async waitForTick(tick: number): Promise<void> {
    if (this.currentTick >= tick) {
      return;
    }
    return new Promise(resolve => {
      const unsubscribe = this.events.on('on-tick', n => {
        if (n >= tick) {
          resolve();
          unsubscribe();
        }
      });
    });
  }

  public onTick(callback: (tick: number) => Promise<void> | void): { unsubscribe: () => void } {
    const unsubscribe = this.events.on('on-tick', () => {
      void callback(this.currentTick);
    });
    void callback(this.currentTick);
    return { unsubscribe };
  }

  public onFrameId(callback: (frameId: number) => Promise<void> | void): { unsubscribe: () => void } {
    const unsubscribe = this.events.on('on-frame', () => {
      void callback(this.currentFrameId);
    });
    void callback(this.currentFrameId);
    return { unsubscribe };
  }

  public getForTick(tick: number) {
    for (let frameId = this.currentFrameId; frameId >= 0; frameId--) {
      const frame = this.framesById[frameId];
      if (!frame) continue;
      const nextFrame = this.framesById[frameId + 1];
      if (!nextFrame && tick >= frame.frameStartTick) {
        return frameId;
      }

      if (nextFrame) {
        if (tick >= frame.frameStartTick && tick < nextFrame.frameStartTick) {
          return frameId;
        }
      }
    }
    console.warn('[MiningFrames] Tick not found in frame history:', tick, this.currentFrameId, this.framesById);
    throw new Error(`Tick ${tick} is not present in frame history`);
  }

  public async getForBlock(oldestMiningBlock: number): Promise<number> {
    let frameId = 0;
    for (let i = 0; i <= this.currentFrameId; i++) {
      const frame = this.framesById[i];
      if (!frame.firstBlockNumber) continue;
      if (frame.firstBlockNumber <= oldestMiningBlock) {
        frameId = i;
      } else {
        break;
      }
    }
    return frameId;
  }

  public static getTickDate(tick: number): Date {
    const tickMillis = NetworkConfig.tickMillis;
    return new Date(tick * tickMillis);
  }

  public getCurrentFrameProgress(): number {
    const ticksRemaining = this.currentFrameRewardTicksRemaining;
    const ticksPerFrame = NetworkConfig.rewardTicksPerFrame;

    return getPercent(ticksPerFrame - ticksRemaining, ticksPerFrame);
  }

  public getMiningSeatProgress(startFrameId: number): number {
    const frameSpan = 10;
    const endExclusiveFrameId = startFrameId + frameSpan;

    if (this.currentFrameId < startFrameId) {
      return 0;
    }
    if (this.currentFrameId >= endExclusiveFrameId) {
      return 100;
    }

    const completedFrames = this.currentFrameId - startFrameId;
    const currentFrameProgress = this.getCurrentFrameProgress() / 100;
    const progress = ((completedFrames + currentFrameProgress) / frameSpan) * 100;

    return Math.max(0, Math.min(100, progress));
  }

  public isFirstFrameTick(tick: number): boolean {
    const frameId = this.getForTick(tick);
    const frameStartTick = this.getTickStart(frameId);
    return tick === frameStartTick;
  }

  public getFrameRewardTicksRemaining(frameId?: number): number {
    if (frameId !== undefined) {
      if (frameId < this.currentFrameId) {
        return 0;
      }
      if (frameId > this.currentFrameId) {
        return NetworkConfig.rewardTicksPerFrame;
      }
    }
    return this.currentFrameRewardTicksRemaining;
  }

  public getFrameDate(frameId: number): Date {
    const tick = frameId > this.currentFrameId ? this.estimateTickStart(frameId) : this.getTickStart(frameId);
    return MiningFrames.getTickDate(tick);
  }

  public getTickEnd(frameId: number): number {
    if (frameId === undefined) return 0;
    const nextFrame = this.framesById[frameId + 1];
    if (nextFrame) {
      return nextFrame.frameStartTick - 1;
    } else {
      return this.currentTick + this.currentFrameRewardTicksRemaining;
    }
  }

  public getTickStart(frameId: number): number {
    const frame = this.framesById[frameId];
    if (!frame) {
      throw new Error(`Frame ID ${frameId} is not present in frame history`);
    }
    return frame.frameStartTick;
  }

  public estimateTickStart(frameId: number): number {
    const latestFrame = this.framesById[this.currentFrameId];
    if (!latestFrame) {
      throw new Error('No latest frame data available for tick estimation');
    }
    const ticksPerFrame = NetworkConfig.rewardTicksPerFrame;
    const framesAhead = frameId - this.currentFrameId;
    return latestFrame.frameStartTick + framesAhead * ticksPerFrame;
  }

  public estimateTickEnd(frameId: number): number {
    const latestFrame = this.framesById[this.currentFrameId];
    if (!latestFrame) {
      throw new Error('No latest frame data available for tick estimation');
    }
    const ticksPerFrame = NetworkConfig.rewardTicksPerFrame;
    const framesAhead = frameId - this.currentFrameId + 1;
    return latestFrame.frameStartTick + framesAhead * ticksPerFrame - 1;
  }

  private setFrameHistory(data: IFrameHistory): boolean {
    const existing = this.framesById[data.frameId];
    if (existing) {
      const hasChanges = Object.entries(data).filter(([key, value]) => {
        if (value instanceof Date) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-call
          return (existing as any)[key].getTime() !== value.getTime();
        }
        return (existing as any)[key] !== value;
      });
      if (!hasChanges.length) {
        return false;
      }
      console.log('[Mining Frames] Updating existing frame history entry', data.frameId, hasChanges, existing);
      Object.assign(existing, data);
    } else {
      this.framesById[data.frameId] = data;
    }
    if (data.frameId > this.currentFrameId) {
      this.currentFrameId = data.frameId;
    }
    return true;
  }

  private async safeSaveUpdates() {
    if (!this.updatesWriter) return;
    try {
      const json = JSON.stringify(this.frames, null, 2) + '\n';
      await this.updatesWriter.write(json);
    } catch (error) {
      console.error('[Mining Frames] Error saving frame updates', error);
    }
  }

  private async checkForFrameChange(headers: IBlockHeaderInfo[], throughFrameId?: number): Promise<void> {
    let shouldCheckFrames = throughFrameId !== undefined || this.pendingFrameRefresh !== undefined;

    for (const header of headers) {
      if (header.frameId === undefined) continue;

      const frame = this.framesById[header.frameId];
      if (!frame?.firstBlockHash || frame.firstBlockNumber === null) {
        shouldCheckFrames = true;
        continue;
      }
      if (header.frameId > this.currentFrameId) shouldCheckFrames = true;
      if (header.isNewFrame && frame.firstBlockHash !== header.blockHash) shouldCheckFrames = true;
    }

    if (!shouldCheckFrames) {
      return;
    }

    const latestHeader = headers.at(-1);
    if (!latestHeader) {
      return;
    }

    let refreshThroughFrameId = throughFrameId ?? this.currentFrameId;
    if (this.pendingFrameRefresh)
      refreshThroughFrameId = Math.min(refreshThroughFrameId, this.pendingFrameRefresh.throughFrameId);
    const refresh = { throughFrameId: refreshThroughFrameId };
    this.pendingFrameRefresh = refresh;

    try {
      const latestApi = await this.clientAt(latestHeader);
      const rawFrameStartBlocks = await latestApi.query.miningSlot.frameStartBlockNumbers();
      if (!rawFrameStartBlocks) return;

      const queue = [...rawFrameStartBlocks];
      if (!queue.length) {
        console.warn('[Mining Frames] No frame start block numbers found');
        return;
      }
      let hasChanges = false;
      let reachedRequiredFrame = false;
      do {
        const blockNumber = queue.shift()!;
        const header = await this.blockWatch.getHeader(blockNumber);
        const blockHash = header.blockHash;
        const api = await this.clientAt(header);
        const nextFrameId = header.frameId === undefined ? await api.query.miningSlot.nextFrameId() : null;
        if (header.frameId === undefined && nextFrameId === null) return;
        const frameId = header.frameId ?? nextFrameId! - 1;

        const existing = this.framesById[frameId];
        const matchesExisting = existing?.firstBlockHash === blockHash && existing.firstBlockNumber === blockNumber;
        if (!matchesExisting) {
          const startingTick = header.tick;
          const isChanged = this.setFrameHistory({
            frameId,
            frameStartTick: startingTick,
            dateStart: MiningFrames.getTickDate(startingTick),
            firstBlockNumber: blockNumber,
            firstBlockHash: blockHash,
            firstBlockTick: startingTick,
            firstBlockSpecVersion: api.runtimeVersion.specVersion.toNumber(),
          });
          if (isChanged) {
            this.events.emit('on-frame', { frameId, blockNumber, blockHash });
            this.events.emit('on-tick', startingTick);
            hasChanges = true;
          }
        }

        if (frameId <= refresh.throughFrameId) {
          reachedRequiredFrame = this.framesById[refresh.throughFrameId] !== undefined;
          break;
        }

        if (queue.length === 0) {
          const frameStartBlockNumbers = await api.query.miningSlot.frameStartBlockNumbers();
          if (!frameStartBlockNumbers) return;
          for (const bn of frameStartBlockNumbers) {
            if (bn < blockNumber) {
              queue.push(bn);
            }
          }
        }
      } while (queue.length > 0);

      if (hasChanges) {
        await this.safeSaveUpdates();
      }
      if (reachedRequiredFrame && this.pendingFrameRefresh === refresh) this.pendingFrameRefresh = undefined;
    } catch (error) {
      console.warn('[Mining Frames] Failed to refresh frame history, will retry on the next block', error);
    }
  }

  public static calculateCurrentTickFromSystemTime(): number {
    const config = NetworkConfig.get();
    return Math.floor(Date.now() / config.tickMillis);
  }
}

function toDateSafe(date: string | number | Date): Date {
  const result = new Date(date);
  if (Number.isNaN(result.getTime())) {
    throw new Error(`Invalid date: ${date.toString()}`);
  }
  return result;
}
