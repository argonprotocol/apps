import { DatabaseSync } from 'node:sqlite';
import type { ArgonClient, Codec, FrameSystemEventRecord } from '@argonprotocol/mainchain';
import {
  AccountActivityKind,
  type ArgonApi,
  BlockWatch,
  type IAccountActivityQuery,
  type IBlockHeaderInfo,
  type IFrameHistory,
  type IFramesHistory,
  type IIndexerSpec,
  MiningFrames,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { TypeRegistry } from '@polkadot/types/create';
import type { QueryableModuleStorage } from '@polkadot/api-base/types/storage';
import { decorateConstants } from '@polkadot/types/metadata/decorate/constants';
import { decorateStorage } from '@polkadot/types/metadata/decorate/storage';
import { Metadata } from '@polkadot/types/metadata';
import { StorageKey } from '@polkadot/types/primitive';
import { unwrapStorageSi } from '@polkadot/types/util';
import type { StorageEntry } from '@polkadot/types/primitive/types';
import type { Vec } from '@polkadot/types-codec';
import { compactStripLength, hexToU8a, u8aToHex } from '@polkadot/util';
import { runtimeClient, toPlain } from '@argonprotocol/runtime-client';
import { toHistoricalEvent } from '@argonprotocol/runtime-client/events';

type IIndexedActivityBlock = IIndexerSpec['/v2/activity/:address']['responseType']['blocks'][number];

export class CapturedHistoryReader {
  private readonly database: DatabaseSync;
  private readonly runtimes = new Map<
    number,
    {
      consts: ReturnType<typeof decorateConstants>;
      registry: TypeRegistry;
      specVersion: number;
      storage: ReturnType<typeof decorateStorage>;
    }
  >();
  private readonly eventsByBlock = new Map<string, Awaited<ReturnType<CapturedHistoryReader['getEventsWithSpec']>>>();
  private readonly hasRecoveryStorage: boolean;
  private readonly hasRecoveryHeaders: boolean;

  constructor(
    databasePath: string,
    private readonly recordingClient?: ArgonClient,
  ) {
    this.database = new DatabaseSync(databasePath, { open: true, readOnly: !recordingClient });
    this.hasRecoveryStorage = Boolean(
      this.database.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'RecoveryStorage'`).get(),
    );
    this.hasRecoveryHeaders = Boolean(
      this.database.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'RecoveryHeaders'`).get(),
    );
  }

  public findActivityBlocks(address: string, filters: IAccountActivityQuery = {}): IIndexedActivityBlock[] {
    const records = this.database
      .prepare(
        `SELECT blocks.blockNumber, blocks.blockHash, blocks.specVersion, accounts.activityMask
         FROM AccountBlocks accounts
         JOIN Blocks blocks ON blocks.blockNumber = accounts.blockNumber
         WHERE accounts.accountId = :address
           AND blocks.blockNumber > :afterBlock
           AND blocks.blockNumber <= :toBlock
           AND (accounts.activityMask & :activityMask) != 0
         ORDER BY blocks.blockNumber`,
      )
      .all({
        address,
        afterBlock: filters.afterBlock ?? 0,
        toBlock: filters.toBlock ?? Number.MAX_SAFE_INTEGER,
        activityMask: filters.activityMask ?? 0x7fffffff,
      }) as unknown as (Omit<IIndexedActivityBlock, 'blockHash'> & { blockHash: Uint8Array })[];

    return records.map(record => ({ ...record, blockHash: u8aToHex(record.blockHash) }));
  }

  public findVaultOwners(minimumSpecVersion: number): string[] {
    const records = this.database
      .prepare(
        `SELECT owners.accountId
         FROM VaultOwners owners
         JOIN AccountBlocks accounts ON accounts.accountId = owners.accountId
         JOIN Blocks blocks ON blocks.blockNumber = accounts.blockNumber
         WHERE (accounts.activityMask & :activityMask) != 0
         GROUP BY owners.accountId
         HAVING MIN(blocks.specVersion) >= :minimumSpecVersion
         ORDER BY owners.accountId`,
      )
      .all({
        activityMask: AccountActivityKind.VaultPosition | AccountActivityKind.VaultRevenue,
        minimumSpecVersion,
      }) as unknown as { accountId: string }[];

    return records.map(({ accountId }) => accountId);
  }

  public findBitcoinOwners(minimumSpecVersion: number): string[] {
    const records = this.database
      .prepare(
        `SELECT owners.accountId
         FROM BitcoinLockOwners owners
         JOIN AccountBlocks accounts ON accounts.accountId = owners.accountId
         JOIN Blocks blocks ON blocks.blockNumber = accounts.blockNumber
         WHERE (accounts.activityMask & :activityMask) != 0
         GROUP BY owners.accountId
         HAVING MAX(blocks.specVersion) >= :minimumSpecVersion
         ORDER BY owners.accountId`,
      )
      .all({
        activityMask: AccountActivityKind.BitcoinLock | AccountActivityKind.BitcoinMint,
        minimumSpecVersion,
      }) as unknown as { accountId: string }[];

    return records.map(({ accountId }) => accountId);
  }

  public findBitcoinLockIds(accountId: string): number[] {
    const records = this.database
      .prepare('SELECT utxoId FROM BitcoinLockOwners WHERE accountId = ? ORDER BY utxoId')
      .all(accountId) as unknown as { utxoId: number }[];

    return records.map(({ utxoId }) => utxoId);
  }

  public async findBondOwners(minimumSpecVersion: number): Promise<string[]> {
    const records = this.database
      .prepare(
        `SELECT DISTINCT accounts.accountId
         FROM AccountBlocks accounts
         JOIN Blocks blocks ON blocks.blockNumber = accounts.blockNumber
         WHERE (accounts.activityMask & :activityMask) != 0
           AND blocks.specVersion >= :minimumSpecVersion`,
      )
      .all({
        activityMask: AccountActivityKind.BondPosition,
        minimumSpecVersion,
      }) as unknown as { accountId: string }[];
    const accountIds = new Set(records.map(({ accountId }) => accountId));

    const latestBlockNumber = this.latestBlockNumber;
    const latestBlock = await this.getHeader(latestBlockNumber);
    const api = await this.getApi(latestBlock);
    const treasury = api.query.treasury as unknown as QueryableModuleStorage<'promise'>;
    const activeBondKeys = await treasury.bondLotIdsByAccount.keys();
    for (const key of activeBondKeys) accountIds.add(key.args[0].toString());

    return [...accountIds].sort();
  }

  public get latestBlockNumber(): number {
    return Number(this.database.prepare('SELECT MAX(blockNumber) AS blockNumber FROM Blocks').get()?.blockNumber ?? 0);
  }

  public close(): void {
    this.database.close();
    this.eventsByBlock.clear();
  }

  public withBackgroundArchiveRead<T>(read: () => Promise<T>): Promise<T> {
    return read();
  }

  public async getFinalizedApi(): Promise<ArgonApi> {
    return await this.getApi(await this.getHeader(this.latestBlockNumber));
  }

  public async getLatestFinalizedSnapshot(): ReturnType<BlockWatch['getLatestFinalizedSnapshot']> {
    const block = await this.getHeader(this.latestBlockNumber);
    return { block, api: runtimeClient(await this.getApi(block)) };
  }

  public readFrameHistory(fromFrameId: number, throughFrameId: number): IFramesHistory {
    if (!this.hasRecoveryHeaders) {
      throw new Error('Replay corpus has no recorded frame headers; recapture financial history.');
    }

    const frames = this.database
      .prepare(
        `SELECT headers.frameId,
                headers.tick AS frameStartTick,
                headers.blockNumber AS firstBlockNumber,
                blocks.blockHash AS firstBlockHash,
                headers.tick AS firstBlockTick,
                blocks.specVersion AS firstBlockSpecVersion
         FROM RecoveryHeaders headers
         JOIN Blocks blocks ON blocks.blockNumber = headers.blockNumber
         WHERE headers.isNewFrame = 1 AND headers.frameId BETWEEN ? AND ?
         ORDER BY headers.frameId`,
      )
      .all(fromFrameId, throughFrameId) as (Omit<IFrameHistory, 'dateStart' | 'firstBlockHash'> & {
      firstBlockHash: Uint8Array;
    })[];

    for (let frameId = fromFrameId; frameId <= throughFrameId; frameId += 1) {
      if (frames[frameId - fromFrameId]?.frameId !== frameId) {
        throw new Error(`Replay corpus is missing the start of frame ${frameId}; recapture financial history.`);
      }
    }

    return frames.map(frame => ({
      ...frame,
      firstBlockHash: u8aToHex(frame.firstBlockHash),
      dateStart: MiningFrames.getTickDate(frame.frameStartTick),
    }));
  }

  public async getHeader(
    block: number | Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>,
  ): Promise<IBlockHeaderInfo> {
    const blockNumber = typeof block === 'number' ? block : block.blockNumber;
    const record = this.database
      .prepare(
        `SELECT current.blockHash, parent.blockHash AS parentHash
         FROM Blocks current
         LEFT JOIN Blocks parent ON parent.blockNumber = current.blockNumber - 1
         WHERE current.blockNumber = ?`,
      )
      .get(blockNumber) as { blockHash: Uint8Array; parentHash?: Uint8Array } | undefined;
    if (!record) throw new Error(`Seed does not contain block ${blockNumber}`);

    const blockHash = u8aToHex(record.blockHash);
    if (typeof block !== 'number' && blockHash.toLowerCase() !== block.blockHash.toLowerCase()) {
      throw new Error(`Seed block ${blockNumber} hash does not match ${block.blockHash}`);
    }

    if (this.hasRecoveryHeaders) {
      const header = this.database
        .prepare(
          `SELECT blockTime, tick, author, frameId, frameRewardTicksRemaining, isNewFrame
           FROM RecoveryHeaders
           WHERE blockNumber = ?`,
        )
        .get(blockNumber) as
        | {
            blockTime: number;
            tick: number;
            author: string;
            frameId: number | null;
            frameRewardTicksRemaining: number | null;
            isNewFrame: number | null;
          }
        | undefined;
      if (header) {
        return {
          isFinalized: true,
          blockNumber,
          blockHash,
          parentHash: record.parentHash ? u8aToHex(record.parentHash) : '0x',
          blockTime: header.blockTime,
          tick: header.tick,
          author: header.author,
          ...(header.frameId == null ? {} : { frameId: header.frameId }),
          ...(header.frameRewardTicksRemaining == null
            ? {}
            : { frameRewardTicksRemaining: header.frameRewardTicksRemaining }),
          ...(header.isNewFrame == null ? {} : { isNewFrame: Boolean(header.isNewFrame) }),
        };
      }
    }

    const runtime = this.getRuntime(blockNumber);
    const blockTime = this.hasRecoveryStorage
      ? this.readStorage(blockNumber, blockHash, runtime, runtime.storage.timestamp.now, [], false)
      : undefined;
    const tick = this.hasRecoveryStorage
      ? this.readStorage(blockNumber, blockHash, runtime, runtime.storage.ticks.currentTick, [], false)
      : undefined;

    return {
      isFinalized: true,
      blockNumber,
      blockHash,
      parentHash: record.parentHash ? u8aToHex(record.parentHash) : '0x',
      blockTime: Number(blockTime?.toString() ?? 0),
      author: '',
      tick: Number(tick?.toString() ?? 0),
    };
  }

  public async getParentHeader(
    block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash' | 'parentHash'>,
  ): Promise<IBlockHeaderInfo> {
    if (this.recordingClient) await this.recordHeader(block);

    const parent = await this.getHeader(block.blockNumber - 1);
    if (parent.blockHash.toLowerCase() !== block.parentHash.toLowerCase()) {
      throw new Error(`Seed parent hash for block ${block.blockNumber} does not match ${block.parentHash}`);
    }
    return this.recordingClient ? this.recordHeader(parent) : parent;
  }

  public async getApi(block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>): Promise<ArgonApi> {
    if (this.recordingClient) await this.recordHeader(block);

    const runtime = this.getRuntime(block.blockNumber);
    const query: Record<string, Record<string, unknown>> = {};

    for (const section of Object.keys(runtime.storage)) {
      query[section] = {};
      for (const method of Object.keys(runtime.storage[section])) {
        const entry = runtime.storage[section][method];
        const loadStorageKeys = async (...args: unknown[]): Promise<StorageKey[]> => {
          const storagePrefix = entry.keyPrefix(...args);
          const recorded = this.database
            .prepare(
              `SELECT 1 FROM RecoveryStorageKeyEnumerations
               WHERE blockNumber = ? AND storagePrefix = ?`,
            )
            .get(block.blockNumber, storagePrefix);
          if (!recorded) {
            if (!this.recordingClient) {
              throw new Error(`Seed does not contain ${section}.${method} keys at block ${block.blockNumber}`);
            }
            const api = await this.recordingClient.at(block.blockHash);
            if (api.runtimeVersion.specVersion.toNumber() !== runtime.specVersion) {
              throw new Error(
                `Archive runtime at block ${block.blockNumber} does not match spec ${runtime.specVersion}`,
              );
            }
            const storageEntry = api.query[section]?.[method];
            if (!storageEntry) {
              throw new Error(`Archive does not contain ${section}.${method} at block ${block.blockNumber}`);
            }
            const keys = await storageEntry.keys(...args);
            await this.recordStorage(
              block,
              keys.map(key => key.toHex()),
            );
            this.database
              .prepare(
                `INSERT OR IGNORE INTO RecoveryStorageKeyEnumerations (blockNumber, storagePrefix)
                 VALUES (?, ?)`,
              )
              .run(block.blockNumber, storagePrefix);
          }
          return this.readStorageKeys(block.blockNumber, runtime, entry, args);
        };
        query[section][method] = Object.assign(
          async (...args: unknown[]) => {
            if (this.recordingClient) {
              const storageKey = u8aToHex(compactStripLength(entry(...args))[1]);
              await this.recordStorage(block, [storageKey]);
            }
            const value = this.readStorage(block.blockNumber, block.blockHash, runtime, entry, args, true);
            return value!;
          },
          {
            key: (...args: unknown[]) => u8aToHex(compactStripLength(entry(...args))[1]),
            keyPrefix: (...args: unknown[]) => u8aToHex(entry.keyPrefix(...args)),
            keys: loadStorageKeys,
            entries: async (...args: unknown[]) => {
              const keys = await loadStorageKeys(...args);
              return keys.map(key => [
                key,
                this.readStorage(block.blockNumber, block.blockHash, runtime, entry, [...key.args], true)!,
              ]);
            },
            multi: async (argsList: unknown[]) => {
              if (this.recordingClient) {
                const storageKeys = argsList.map(args => {
                  const entryArgs = Array.isArray(args) ? args : [args];
                  return u8aToHex(compactStripLength(entry(...entryArgs))[1]);
                });
                await this.recordStorage(block, storageKeys);
              }
              return argsList.map(args => {
                const entryArgs = Array.isArray(args) ? args : [args];
                return this.readStorage(block.blockNumber, block.blockHash, runtime, entry, entryArgs, true)!;
              });
            },
          },
        );
      }
    }

    return runtimeClient({
      consts: runtime.consts,
      query,
      runtimeVersion: {
        specVersion: runtime.registry.createType('u32', runtime.specVersion),
      },
    }) as unknown as ArgonApi;
  }

  public async getEventsWithSpec(
    block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>,
  ): Promise<{ events: RuntimeSystemEventRecord[]; specVersion: number }> {
    const cacheKey = `${block.blockNumber}:${block.blockHash.toLowerCase()}`;
    const cached = this.eventsByBlock.get(cacheKey);
    if (cached) {
      this.eventsByBlock.delete(cacheKey);
      this.eventsByBlock.set(cacheKey, cached);
      return cached;
    }

    const record = this.database
      .prepare(
        `SELECT blocks.blockHash, blocks.specVersion, blocks.systemEvents, runtime.metadata
         FROM Blocks blocks
         JOIN RuntimeMetadata runtime ON runtime.specVersion = blocks.specVersion
         WHERE blocks.blockNumber = ?`,
      )
      .get(block.blockNumber) as
      | { blockHash: Uint8Array; specVersion: number; systemEvents: Uint8Array; metadata: Uint8Array }
      | undefined;
    if (!record) throw new Error(`Seed does not contain block ${block.blockNumber}`);

    const blockHash = u8aToHex(record.blockHash);
    if (blockHash.toLowerCase() !== block.blockHash.toLowerCase()) {
      throw new Error(`Seed block ${block.blockNumber} hash does not match ${block.blockHash}`);
    }

    const { registry } = this.getRuntime(block.blockNumber, record);
    const codecEvents = registry.createType<Vec<FrameSystemEventRecord>>(
      'Vec<FrameSystemEventRecord>',
      record.systemEvents,
    );
    const events = [...codecEvents].map(({ event, phase, topics }) => {
      const historicalEvent = toHistoricalEvent(event);
      if (!historicalEvent) throw new Error(`${event.section}.${event.method} is not a historical event`);

      return {
        event: historicalEvent,
        phase: toPlain(phase) as RuntimeSystemEventRecord['phase'],
        topics: topics.map(topic => topic.toHex()),
      };
    });
    const snapshot = { events, specVersion: record.specVersion };
    this.eventsByBlock.set(cacheKey, snapshot);
    if (this.eventsByBlock.size > 256) {
      this.eventsByBlock.delete(this.eventsByBlock.keys().next().value!);
    }
    return snapshot;
  }

  private async recordHeader(block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>): Promise<IBlockHeaderInfo> {
    const recorded = this.database
      .prepare('SELECT 1 FROM RecoveryHeaders WHERE blockNumber = ?')
      .get(block.blockNumber);
    if (recorded) {
      const header = await this.getHeader(block);
      Object.assign(block, header);
      return header;
    }

    const liveHeader = await this.recordingClient!.rpc.chain.getHeader(block.blockHash);
    const header = BlockWatch.readHeader(liveHeader, true);
    if (header.blockNumber !== block.blockNumber || header.blockHash.toLowerCase() !== block.blockHash.toLowerCase()) {
      throw new Error(`Archive header does not match seed block ${block.blockNumber}`);
    }
    this.database
      .prepare(
        `INSERT OR REPLACE INTO RecoveryHeaders (
           blockNumber, blockTime, tick, author, frameId, frameRewardTicksRemaining, isNewFrame
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        header.blockNumber,
        header.blockTime,
        header.tick,
        header.author,
        header.frameId ?? null,
        header.frameRewardTicksRemaining ?? null,
        header.isNewFrame == null ? null : Number(header.isNewFrame),
      );
    Object.assign(block, header);
    return header;
  }

  private async recordStorage(
    block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>,
    storageKeys: string[],
  ): Promise<void> {
    if (!storageKeys.length) return;

    const findRecorded = this.database.prepare(
      'SELECT 1 FROM RecoveryStorage WHERE blockNumber = ? AND storageKey = ?',
    );
    const missingKeys = [...new Set(storageKeys)].filter(storageKey => {
      return !findRecorded.get(block.blockNumber, hexToU8a(storageKey));
    });
    if (!missingKeys.length) return;

    const storageValues = await this.recordingClient!.rpc.state.queryStorageAt<Codec[]>(missingKeys, block.blockHash);
    const insert = this.database.prepare(`
      INSERT OR REPLACE INTO RecoveryStorage (blockNumber, storageKey, storageValue)
      VALUES (:blockNumber, :storageKey, :storageValue)
    `);
    for (let index = 0; index < missingKeys.length; index += 1) {
      const storageValue = storageValues[index];
      insert.run({
        blockNumber: block.blockNumber,
        storageKey: hexToU8a(missingKeys[index]),
        storageValue: !storageValue || storageValue.isEmpty ? null : hexToU8a(storageValue.toHex()),
      });
    }
  }

  private getRuntime(
    blockNumber: number,
    blockRecord?: { specVersion: number; metadata: Uint8Array },
  ): {
    consts: ReturnType<typeof decorateConstants>;
    registry: TypeRegistry;
    specVersion: number;
    storage: ReturnType<typeof decorateStorage>;
  } {
    blockRecord ??= this.database
      .prepare(
        `SELECT blocks.specVersion, runtime.metadata
         FROM Blocks blocks
         JOIN RuntimeMetadata runtime ON runtime.specVersion = blocks.specVersion
         WHERE blocks.blockNumber = ?`,
      )
      .get(blockNumber) as { specVersion: number; metadata: Uint8Array } | undefined;
    if (!blockRecord) throw new Error(`Seed does not contain runtime metadata for block ${blockNumber}`);

    let runtime = this.runtimes.get(blockRecord.specVersion);
    if (!runtime) {
      const registry = new TypeRegistry();
      const metadata = new Metadata(registry, blockRecord.metadata);
      registry.setMetadata(metadata, undefined, undefined, true);
      runtime = {
        consts: decorateConstants(registry, metadata.asLatest, metadata.version),
        registry,
        specVersion: blockRecord.specVersion,
        storage: decorateStorage(registry, metadata.asLatest, metadata.version),
      };
      this.runtimes.set(blockRecord.specVersion, runtime);
    }
    return runtime;
  }

  private readStorage(
    blockNumber: number,
    blockHash: string,
    runtime: { registry: TypeRegistry },
    entry: StorageEntry,
    args: unknown[],
    required: boolean,
  ): Codec | undefined {
    const storageKey = compactStripLength(entry(...args))[1];
    const record = this.database
      .prepare('SELECT storageValue FROM RecoveryStorage WHERE blockNumber = ? AND storageKey = ?')
      .get(blockNumber, storageKey) as { storageValue: Uint8Array | null } | undefined;
    if (!record) {
      if (!required) return;
      throw new Error(`Seed does not contain ${entry.section}.${entry.method} at block ${blockNumber}`);
    }

    const { registry } = runtime;
    const type = registry.createLookupType(unwrapStorageSi(entry.meta.type));
    const isEmpty = record.storageValue === null;
    let input: unknown = record.storageValue ?? undefined;
    if (isEmpty && entry.meta.fallback) input = hexToU8a(entry.meta.fallback.toHex());
    if (!isEmpty && entry.meta.modifier.isOptional) {
      input = registry.createTypeUnsafe(type, [record.storageValue], { blockHash: hexToU8a(blockHash) });
    }

    return registry.createTypeUnsafe(type, [input], {
      blockHash: hexToU8a(blockHash),
      isFallback: isEmpty && Boolean(entry.meta.fallback),
      isOptional: entry.meta.modifier.isOptional,
    });
  }

  private readStorageKeys(
    blockNumber: number,
    runtime: { registry: TypeRegistry },
    entry: StorageEntry,
    args: unknown[],
  ): StorageKey[] {
    const prefix = entry.keyPrefix(...args);
    const records = this.database
      .prepare('SELECT storageKey FROM RecoveryStorage WHERE blockNumber = ?')
      .all(blockNumber) as unknown as { storageKey: Uint8Array }[];

    return records.flatMap(({ storageKey }) => {
      if (storageKey.length < prefix.length) return [];
      for (let index = 0; index < prefix.length; index += 1) {
        if (storageKey[index] !== prefix[index]) return [];
      }

      return [new StorageKey(runtime.registry, u8aToHex(storageKey)).setMeta(entry.meta, entry.section, entry.method)];
    });
  }
}
