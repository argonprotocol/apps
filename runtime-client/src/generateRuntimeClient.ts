import Fs from 'node:fs/promises';
import Path from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { deflateSync } from 'node:zlib';
import { Metadata, TypeRegistry } from '@polkadot/types';
import type { HexString } from '@polkadot/util/types';
import { generateRuntimeQueryTypes, type RuntimeQuerySource } from './generation/generateRuntimeQueryTypes.js';
import {
  hasSameRuntimeMetadata,
  readInstalledRuntimeSource,
  readRuntimeSource,
  type RuntimeSourceContents,
} from './generation/readRuntimeSource.js';
import { writeGeneratedFile } from './generation/writeGeneratedFile.js';
import {
  readRuntimeCompatibilityProvenance,
  upsertCurrentRuntimeSource,
  type RuntimeSourceRegistry,
} from './history/runtimeSources.js';
import type { RuntimeTypeOverrides } from './typeOverrides.js';

const packageDirectory = Path.resolve(
  Path.dirname(fileURLToPath(import.meta.resolve('@argonprotocol/mainchain'))),
  '..',
);
const outputPath = Path.join(import.meta.dirname, 'RuntimeQueries.generated.ts');
const metadataOutputPath = Path.join(import.meta.dirname, 'RuntimeMetadata.generated.ts');
const registryPath = Path.join(import.meta.dirname, 'history/RuntimeSources.json');
const rootPackagePath = Path.resolve(import.meta.dirname, '../../package.json');
const runtimeCompatibilityPath = Path.resolve(import.meta.dirname, '../../core/src/runtimeCompatibility.ts');
const typeOverridesPath = Path.resolve(import.meta.dirname, '../../runtime-type-overrides.json');

await generateRuntimeClient();

async function generateRuntimeClient(): Promise<void> {
  const check = process.argv.includes('--check');
  let source = readArgument('--source');
  let rawSpec = readArgument('--spec');
  const rootPackage = JSON.parse(await Fs.readFile(rootPackagePath, 'utf8')) as {
    resolutions?: Record<string, string>;
  };
  const resolution = rootPackage.resolutions?.['@argonprotocol/mainchain'];
  const isLocal = resolution?.startsWith('file:') || process.argv.includes('--local');
  if (resolution?.startsWith('file:')) {
    const directory = Path.resolve(Path.dirname(rootPackagePath), resolution.slice('file:'.length));
    const version = JSON.parse(await Fs.readFile(Path.join(directory, 'runtime_version.json'), 'utf8')) as {
      specVersion: number;
    };
    const manifest = JSON.parse(await Fs.readFile(Path.join(packageDirectory, 'package.json'), 'utf8')) as {
      version: string;
    };
    source ??= manifest.version;
    rawSpec ??= String(version.specVersion);
  }
  if ((source && !rawSpec) || (!source && rawSpec)) {
    throw new Error('--source and --spec must be supplied together');
  }

  const persistedRegistry = JSON.parse(await Fs.readFile(registryPath, 'utf8')) as RuntimeSourceRegistry;
  const specVersion = rawSpec ? Number(rawSpec) : undefined;
  if (rawSpec && !Number.isSafeInteger(specVersion)) throw new Error(`Invalid runtime spec ${rawSpec}`);

  const localSource = isLocal && source ? `local:${source}` : undefined;
  const installedPackage = JSON.parse(await Fs.readFile(Path.join(packageDirectory, 'package.json'), 'utf8')) as {
    version?: string;
  };
  const installedVersion = installedPackage.version;
  const installedContents = await readInstalledRuntimeSource(packageDirectory);

  let effectiveRegistry = persistedRegistry;
  if (source) {
    const updatedRegistry = upsertCurrentRuntimeSource(persistedRegistry, {
      specVersion: specVersion!,
      source: localSource ?? source,
    });
    const registeredSources = await Promise.all(
      (persistedRegistry[specVersion!] ?? []).map(registeredSource => readRuntimeSource(registeredSource, true)),
    );
    let pinnedRuntimeSource = installedContents;
    if (!isLocal && source !== installedVersion) {
      pinnedRuntimeSource = await readRuntimeSource(source, true);
    }
    if (localSource || !registeredSources.some(registered => hasSameRuntimeMetadata(registered, pinnedRuntimeSource))) {
      effectiveRegistry = updatedRegistry;
    }
  }

  const deployedRuntime = readRuntimeCompatibilityProvenance(await Fs.readFile(runtimeCompatibilityPath, 'utf8'));
  if (!deployedRuntime) throw new Error('Missing mainnet runtime provenance in core/src/runtimeCompatibility.ts');
  if (!effectiveRegistry[deployedRuntime.specVersion]) {
    throw new Error(`Mainnet runtime spec ${deployedRuntime.specVersion} is missing from RuntimeSources.json`);
  }

  const candidateSpec = Math.max(...Object.keys(effectiveRegistry).map(Number));
  const liveSpecs = [...new Set([deployedRuntime.specVersion, candidateSpec])];
  const runtimeSources = await Promise.all(
    Object.entries(effectiveRegistry).flatMap(([rawVersion, sourceVersions]) => {
      return sourceVersions.map(async sourceVersion => {
        const contents =
          sourceVersion === localSource || (!isLocal && sourceVersion === installedVersion)
            ? installedContents
            : await readRuntimeSource(sourceVersion, liveSpecs.includes(Number(rawVersion)));
        return {
          specVersion: Number(rawVersion),
          source: sourceLabel(sourceVersion),
          ...contents,
        } satisfies RuntimeQuerySource & { eventSource: string };
      });
    }),
  );
  await verifyInstalledRuntimeSource(effectiveRegistry, installedContents, runtimeSources);

  if (!installedContents.genesisSource) throw new Error('The installed Mainchain SDK has no bundled genesis hashes');
  const genesis = JSON.parse(installedContents.genesisSource) as Record<string, string>;
  // Canary has different network constants and uses its own connected metadata.
  const genesisHashes = [genesis.mainnet];
  const metadataBySpecVersion: Record<number, HexString> = {};
  for (const [rawVersion] of Object.entries(effectiveRegistry)) {
    const specVersion = Number(rawVersion);
    let sourcesForSpec = runtimeSources.filter(source => source.specVersion === specVersion);
    if (specVersion === deployedRuntime.specVersion) {
      // The finalized mainnet provenance resolves development snapshots that reused this spec.
      const deployedSource = sourcesForSpec.find(
        source => source.source === sourceLabel(deployedRuntime.clientVersion),
      );
      if (!deployedSource) throw new Error(`Missing deployed runtime source ${deployedRuntime.clientVersion}`);
      sourcesForSpec = [deployedSource];
    }
    const metadataVariants = new Set(
      sourcesForSpec.map(source => {
        if (!source.metadataSource) throw new Error(`Missing metadata for ${source.source}`);
        const { result } = JSON.parse(source.metadataSource) as { result: HexString };
        // Parse the actual SCALE payload before admitting it to the shipped bundle.
        return new Metadata(new TypeRegistry(), result).toHex();
      }),
    );
    if (metadataVariants.size === 1) {
      metadataBySpecVersion[specVersion] = [...metadataVariants][0];
    } else {
      // A spec with conflicting published snapshots must keep its authoritative RPC lookup.
      console.warn(`Runtime spec ${specVersion} has conflicting metadata snapshots; using RPC metadata for this spec`);
    }
  }
  const metadataBundle = deflateSync(Buffer.from(JSON.stringify({ genesisHashes, metadataBySpecVersion }))).toString(
    'base64',
  );
  const metadataOutput = `// Generated by \`yarn generate:runtime-client\`. Do not check this payload into Git.\nexport const compressedRuntimeMetadata = ${JSON.stringify(metadataBundle)};\n`;
  await writeGeneratedFile(metadataOutputPath, metadataOutput, check);

  const typeOverrides = JSON.parse(await Fs.readFile(typeOverridesPath, 'utf8')) as RuntimeTypeOverrides;
  const output = generateRuntimeQueryTypes(runtimeSources, liveSpecs, typeOverrides);
  const prettierConfig = await resolveConfig(outputPath);
  const formattedOutput = await format(output, { ...prettierConfig, parser: 'typescript' });
  await writeGeneratedFile(outputPath, formattedOutput, check);

  process.env.ARGON_RUNTIME_SOURCES = JSON.stringify(effectiveRegistry);
  if (localSource) {
    process.env.ARGON_RUNTIME_LOCAL_SOURCE = localSource;
    process.env.ARGON_RUNTIME_LOCAL_PACKAGE = packageDirectory;
  }
  await import('./generateHistoricalEvents.js');

  if (source && !isLocal && !check) {
    const registryJson = await format(JSON.stringify(effectiveRegistry), {
      ...(await resolveConfig(registryPath)),
      filepath: registryPath,
    });
    await Fs.writeFile(registryPath, registryJson);
  }
}

async function verifyInstalledRuntimeSource(
  registry: RuntimeSourceRegistry,
  installedContents: RuntimeSourceContents,
  registeredSources: readonly RuntimeSourceContents[],
): Promise<void> {
  const rootPackage = JSON.parse(await Fs.readFile(rootPackagePath, 'utf8')) as {
    resolutions?: Record<string, string>;
  };
  const pinnedSource = rootPackage.resolutions?.['@argonprotocol/mainchain'];
  if (!pinnedSource || pinnedSource.startsWith('file:') || pinnedSource.startsWith('portal:')) return;
  if (Object.values(registry).some(sources => sources.includes(pinnedSource))) return;
  if (registeredSources.some(registered => hasSameRuntimeMetadata(registered, installedContents))) return;

  throw new Error(`@argonprotocol/mainchain@${pinnedSource} has no matching runtime metadata in RuntimeSources.json`);
}

function readArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1]?.trim();
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function sourceLabel(source: string): string {
  return source.startsWith('argonprotocol/') ? source : `@argonprotocol/mainchain@${source}`;
}
