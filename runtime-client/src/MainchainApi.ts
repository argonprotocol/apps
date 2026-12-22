import { ApiPromise } from '@polkadot/api';
import type { ApiOptions } from '@polkadot/api/types';
import type { VersionedRegistry } from '@polkadot/api/base/types';
import { Metadata, TypeRegistry } from '@polkadot/types';
import type { RuntimeVersion } from '@polkadot/types/interfaces';
import { getSpecAlias, getSpecExtensions, getSpecHasher, getSpecTypes } from '@polkadot/types-known';
import type { HexString } from '@polkadot/util/types';
import { strFromU8, unzlibSync } from 'fflate';
import { compressedRuntimeMetadata } from './RuntimeMetadata.generated.js';

/**
 * Native startup uses the generated mainnet bundle or previously connected metadata.
 * Historical registry lookup also reuses those snapshots. Unknown chains and versions
 * retain native metadata lookup, including canary's different network constants.
 */
export class MainchainApi extends ApiPromise {
  private readonly registriesByRuntime = new Map<string, VersionedRegistry<'promise'>>();

  constructor(options: ApiOptions = {}) {
    super({ ...options, metadata: { ...options.metadata, ...getBundledMetadata() } });

    const resolveRegistry = async (blockHash: Uint8Array): Promise<VersionedRegistry<'promise'>> => {
      try {
        return await this.getBlockRegistry(blockHash);
      } catch (error) {
        // RpcCore retains rejected lookups. Reinstalling the resolver lets ordinary caller retries recover.
        // This clears all hash lookups, while the actual runtime registries remain intact.
        this._rpcCore.setRegistrySwap(resolveRegistry);
        throw error;
      }
    };
    this._rpcCore.setRegistrySwap(resolveRegistry);
  }

  public static override async create(options: ApiOptions = {}): Promise<MainchainApi> {
    const client = new MainchainApi(options);
    if (!options.throwOnConnect) void client.isReadyOrError.catch(() => undefined);
    await (options.throwOnConnect ? client.isReadyOrError : client.isReady);
    return client;
  }

  public override clone(): MainchainApi {
    return new MainchainApi({ ...this._options, source: this });
  }

  public override async getBlockRegistry(
    blockHash: Uint8Array,
    knownVersion?: RuntimeVersion,
  ): Promise<VersionedRegistry<'promise'>> {
    let version = knownVersion;
    if (!version) {
      const parentHash = this.genesisHash.eq(blockHash)
        ? this.genesisHash
        : this.registry.createType('HeaderPartial', await this.rpc.chain.getHeader.raw(blockHash)).parentHash;
      if (parentHash.isEmpty) throw new Error('Unable to retrieve header and parent from supplied hash');
      // Decoded historic RPC calls request a registry themselves; raw calls avoid that recursion.
      version = this.registry.createType('RuntimeVersion', await this.rpc.state.getRuntimeVersion.raw(parentHash));
    }

    if (
      !version.specName.eq(this.runtimeVersion.specName) ||
      version.specVersion.gte(this.runtimeVersion.specVersion)
    ) {
      return await super.getBlockRegistry(blockHash, version);
    }

    const metadataKey = `${this.genesisHash.toHex()}-${version.specVersion.toString()}`;
    const metadataBytes = this._options.metadata?.[metadataKey] ?? getBundledMetadata()[metadataKey];
    if (!metadataBytes) {
      return await super.getBlockRegistry(blockHash, version);
    }

    const runtimeKey = `${version.specName.toString()}-${version.specVersion.toString()}`;
    let cached = this.registriesByRuntime.get(runtimeKey);
    if (!cached) {
      const registry = new TypeRegistry(blockHash);
      registry.setChainProperties(this.registry.getChainProperties());
      registry.setKnownTypes(this._options);
      registry.register(getSpecTypes(registry, this.runtimeChain, version.specName, version.specVersion));
      registry.setHasher(getSpecHasher(registry, this.runtimeChain, version.specName));
      if (registry.knownTypes.typesBundle) {
        registry.knownTypes.typesAlias = getSpecAlias(registry, this.runtimeChain, version.specName);
      }
      const metadata = new Metadata(registry, metadataBytes);
      registry.setMetadata(
        metadata,
        undefined,
        {
          ...getSpecExtensions(registry, this.runtimeChain, version.specName),
          ...this._options.signedExtensions,
        },
        this._options.noInitWarn,
      );
      cached = { counter: 0, metadata, registry, runtimeVersion: version };
      this.registriesByRuntime.set(runtimeKey, cached);
    }
    cached.counter += 1;
    cached.lastBlockHash = blockHash;
    return cached;
  }
}

let bundledMetadata: Readonly<Record<string, HexString>> | undefined;

/** Immutable bytes are shared; each API instance owns its mutable historical registries. */
export function getBundledMetadata(): Readonly<Record<string, HexString>> {
  if (bundledMetadata) return bundledMetadata;
  const compressed = Uint8Array.from(atob(compressedRuntimeMetadata), character => character.charCodeAt(0));
  const { genesisHashes, metadataBySpecVersion } = JSON.parse(strFromU8(unzlibSync(compressed))) as {
    genesisHashes: string[];
    metadataBySpecVersion: Record<number, HexString>;
  };
  bundledMetadata = Object.freeze(
    Object.fromEntries(
      genesisHashes.flatMap(genesisHash =>
        Object.entries(metadataBySpecVersion).map(([specVersion, bytes]) => [`${genesisHash}-${specVersion}`, bytes]),
      ),
    ),
  );
  return bundledMetadata;
}
