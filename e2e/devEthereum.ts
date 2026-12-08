import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  EvmContracts,
  getClient,
  getEthereumBeaconSyncState,
  Keyring,
  MICROGONS_PER_ARGON,
  type KeyringPair,
  waitForLoad,
} from '@argonprotocol/mainchain';
import { TestEthereum, type StabilizationPoolDeployment } from '@argonprotocol/testing';
import { promisify } from 'node:util';
import { JsonRpcProvider, Wallet } from 'ethers';
import { runtimeClient } from '@argonprotocol/runtime-client';
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  type Address,
  type Hash,
  type Hex,
  type NetworkSync,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sudoFundWallet } from '../core/__test__/helpers/sudoFundWallet.ts';
import {
  bigIntMax,
  createArgonClient,
  encodeEthereumCouncilUpdate,
  MainchainClients,
  NetworkConfig,
  type INetworkConfigOverride,
} from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import { waitForQueryableClient } from '../core/__test__/startArgonTestNetwork.ts';
import {
  DEV_ETHEREUM_TOKEN_RESERVE_RUNTIME_AMOUNT,
  ensureDevEthereumBeaconBootstrapped,
  initializeDevEthereumTokenReserve,
  loadDevEthereumActivationRepaymentPricing,
  submitDevSudoTransaction,
  syncEthereumGatewayActiveCouncilToArgon,
} from './devEthereumRuntimeSetup.ts';
import {
  deployDevEthereumPurchaseDependencies,
  deployDevEthereumStabilizationPool,
  type IDevEthereumStabilization,
} from './devEthereumStabilization.ts';
import { getComposeArgs, type DevDockerComposeContext } from './scripts/devUpstreamCompose.ts';

export const DEV_ETHEREUM_ADMIN_ACCOUNT = {
  address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  balance: '100ETH',
} as const;

const MINIMUM_BOOTSTRAP_FINALIZED_SLOT_BY_PRESET: Record<DevEthereumBeaconPreset, bigint> = {
  minimal: 64n,
  mainnet: 8192n,
};
const DEV_ETHEREUM_LAUNCH_MAX_ATTEMPTS = 3;
const DEV_ETHEREUM_LAUNCH_RETRY_DELAY_MS = 1_000;
let runtimeStateOperation = Promise.resolve();
export type DevEthereumBeaconPreset = 'mainnet' | 'minimal';
type DevEthereumGateway = Awaited<ReturnType<TestEthereum['deployMintingGatewayFixture']>>;

export interface IDevEthereumConfig {
  beaconPreset: DevEthereumBeaconPreset;
  secondsPerSlot: number;
  finalityMillis: number;
  finalityBlocks: number;
}

export interface IStartDevEthereumResult {
  beaconPreset: DevEthereumBeaconPreset;
  enclaveName: string;
  executionRpcUrl: string;
  beaconApiUrl: string;
  chainId: string;
  serverExecutionRpcUrl: string;
  serverBeaconApiUrl: string;
  usdcTokenAddress: Address;
  gateway?: DevEthereumGateway;
  stabilization?: IDevEthereumStabilization;
}

export interface IDevEthereumRuntimeState extends IStartDevEthereumResult {
  mintingAuthorityStatus?: 'starting' | 'ready' | 'error';
  mintingAuthorityError?: string;
  setupStatus: 'starting' | 'ready';
  updatedAt: string;
}

export interface IDevEthereumSetup {
  env: NodeJS.ProcessEnv;
  start(onGatewayReady?: () => Promise<void>): Promise<void>;
}

export function readDevEthereumConfigFromEnv(): IDevEthereumConfig | undefined {
  const enabledValue = readNonEmpty(process.env.ARGON_DEV_ETHEREUM)?.toLowerCase();
  if (enabledValue && ['0', 'false', 'no', 'off'].includes(enabledValue)) {
    return undefined;
  }

  const beaconPreset = readDevEthereumBeaconPreset();
  const secondsPerSlot = readPositiveIntEnv('ARGON_DEV_ETHEREUM_SECONDS_PER_SLOT') ?? 1;
  const finalityBlocks = beaconPreset === 'minimal' ? 16 : 64;
  const finalityMillis = secondsPerSlot * finalityBlocks * 1_000;

  return {
    beaconPreset,
    secondsPerSlot,
    finalityMillis,
    finalityBlocks,
  };
}

export async function startDevEthereum(
  config: IDevEthereumConfig,
  argonGateway?: DevEthereumGateway,
): Promise<IStartDevEthereumResult> {
  const candidates = await readDevEthereumRuntimeStateCandidates();
  for (const savedDeployment of candidates) {
    if (savedDeployment.beaconPreset !== config.beaconPreset) continue;

    try {
      const [chainId, beaconResponse] = await Promise.all([
        rpcCall<string>(savedDeployment.executionRpcUrl, 'eth_chainId', []),
        fetch(new URL('/eth/v1/beacon/genesis', savedDeployment.beaconApiUrl), {
          signal: AbortSignal.timeout(10_000),
        }),
      ]);
      if (chainId === savedDeployment.chainId && beaconResponse.ok) {
        const execution = createPublicClient({ transport: http(savedDeployment.executionRpcUrl) });
        const decimals = await execution.readContract({
          address: savedDeployment.usdcTokenAddress,
          abi: erc20Abi,
          functionName: 'decimals',
        });
        if (decimals !== 6 || (savedDeployment.gateway && !savedDeployment.gateway.buyAndTransferAddress)) {
          throw new Error('The saved Ethereum fixture does not support Stabilizer Buys. Reset the owning dev stack.');
        }
        if (
          savedDeployment.gateway &&
          !(await doesDevEthereumGatewayMatch(savedDeployment.executionRpcUrl, savedDeployment.gateway))
        ) {
          throw new Error('The saved Ethereum gateway no longer matches its deployment. Reset the owning dev stack.');
        }
        if (argonGateway && !(await doesDevEthereumGatewayMatch(savedDeployment.executionRpcUrl, argonGateway))) {
          console.warn(
            `[tauri-dev] Local dev Ethereum enclave ${savedDeployment.enclaveName} does not match the gateway configured on Argon`,
          );
          continue;
        }

        const action = savedDeployment.setupStatus === 'ready' ? 'Reusing' : 'Resuming';
        console.log(`[tauri-dev] ${action} local dev Ethereum enclave ${savedDeployment.enclaveName}`);
        await writeDevEthereumRuntimeState(savedDeployment);
        return savedDeployment;
      }
    } catch (error) {
      console.warn(
        `[tauri-dev] Dev Ethereum enclave ${savedDeployment.enclaveName} is unavailable: ${(error as Error).message}`,
      );
    }
  }

  if (argonGateway) {
    throw new Error(
      'No running local Ethereum enclave matches the gateway configured on Argon. Restart the full dev-docker stack so Argon and Ethereum are recreated together.',
    );
  }

  if (!TestEthereum.isInstalled()) {
    throw new Error(
      'Kurtosis is required to launch the local Ethereum devnet. Install Kurtosis first, or rerun with ARGON_DEV_ETHEREUM=0 to disable Ethereum.',
    );
  }

  ensureKurtosisInfrastructure();

  const ethereumPackage = fileURLToPath(new URL('./ethereum', import.meta.url));

  for (let attempt = 1; attempt <= DEV_ETHEREUM_LAUNCH_MAX_ATTEMPTS; attempt += 1) {
    const ethereum = new TestEthereum(undefined, undefined, ethereumPackage);

    try {
      const endpoints = await ethereum.launch({
        consensusClient: 'lighthouse',
        preset: config.beaconPreset,
        secondsPerSlot: config.secondsPerSlot,
        waitForFinalization: false,
        prefundedAccounts: {
          [DEV_ETHEREUM_ADMIN_ACCOUNT.address]: {
            balance: DEV_ETHEREUM_ADMIN_ACCOUNT.balance,
          },
        },
      });
      await waitForStableExecutionRpc(endpoints.executionRpcUrl, endpoints.chainId);
      const usdcTokenAddress = await ethereum.deployUsdcFixture(DEV_ETHEREUM_ADMIN_ACCOUNT.privateKey);

      const result = {
        beaconPreset: config.beaconPreset,
        enclaveName: ethereum.enclaveName,
        ...endpoints,
        serverExecutionRpcUrl: rewriteLocalUrlHost(endpoints.executionRpcUrl, 'host.docker.internal'),
        serverBeaconApiUrl: rewriteLocalUrlHost(endpoints.beaconApiUrl, 'host.docker.internal'),
        usdcTokenAddress,
      };
      await writeDevEthereumRuntimeState({
        ...result,
        setupStatus: 'starting',
      });
      return result;
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      const hitPortCollision =
        errorText.includes('port is already allocated') || errorText.includes('bind: address already in use');

      logDevEthereumDiagnostics(ethereum);
      await ethereum.teardown().catch(() => undefined);

      if (attempt === DEV_ETHEREUM_LAUNCH_MAX_ATTEMPTS || !hitPortCollision) {
        throw error;
      }

      console.warn(
        `[tauri-dev] Local dev Ethereum launch hit a transient port collision on attempt ${attempt}/${DEV_ETHEREUM_LAUNCH_MAX_ATTEMPTS}; retrying`,
      );
      await delay(DEV_ETHEREUM_LAUNCH_RETRY_DELAY_MS);
    }
  }

  throw new Error('Local dev Ethereum failed to launch after exhausting retries');
}

export function createDevEthereumSetup(
  archiveUrl: string,
  devEthereum: IStartDevEthereumResult,
  config: Pick<IDevEthereumConfig, 'finalityMillis'> & {
    oracleContext: DevDockerComposeContext;
    networkConfigOverride?: INetworkConfigOverride;
  },
): IDevEthereumSetup {
  console.log(`[tauri-dev] Ethereum execution RPC (app): ${devEthereum.executionRpcUrl}`);
  console.log(`[tauri-dev] Ethereum beacon API (app): ${devEthereum.beaconApiUrl}`);
  console.log(`[tauri-dev] Upstream relay beacon API: ${devEthereum.serverBeaconApiUrl}`);

  return {
    env: {
      ETHEREUM_BEACON_API_URL: devEthereum.serverBeaconApiUrl,
      ETHEREUM_EXECUTION_RPC_URL: devEthereum.serverExecutionRpcUrl,
      ETHEREUM_FINALITY_MILLIS: String(config.finalityMillis),
    },
    async start(onGatewayReady): Promise<void> {
      let setupStep = 'waiting for Polkadot crypto load';
      let bootstrap: Promise<void> | undefined;
      const provider = new JsonRpcProvider(devEthereum.executionRpcUrl, Number(BigInt(devEthereum.chainId)), {
        cacheTimeout: -1,
      });
      const signer = new Wallet(DEV_ETHEREUM_ADMIN_ACCOUNT.privateKey, provider);
      const stabilization = devEthereum.stabilization ?? {};
      const saveStabilization = () => updateDevEthereumRuntimeState(devEthereum.executionRpcUrl, { stabilization });

      try {
        await updateDevEthereumRuntimeState(devEthereum.executionRpcUrl, { setupStatus: 'starting' });
        await waitForLoad();
        const alice = new Keyring({ type: 'sr25519' }).createFromUri('//Alice');

        // Ethereum deployment can run while beacon finality and bootstrap data become available.
        bootstrap = ensureDevEthereumBeaconBootstrap(archiveUrl, devEthereum, alice);
        void bootstrap.catch(() => undefined);

        setupStep = 'preparing the local Ethereum gateway';
        console.log(`[tauri-dev] ${setupStep}`);
        let gateway = devEthereum.gateway ?? (await loadConfiguredDevEthereumGateway(archiveUrl));
        if (gateway && !(await doesDevEthereumGatewayMatch(devEthereum.executionRpcUrl, gateway))) {
          gateway = undefined;
        }
        if (!gateway) {
          const fixtureDeployer = new TestEthereum(devEthereum.enclaveName);
          fixtureDeployer.executionRpcUrl = devEthereum.executionRpcUrl;
          fixtureDeployer.chainId = devEthereum.chainId;
          const initialMicrogonsPerArgonot = await loadLocalGatewayCouncilFloorMicrogonsPerArgonot(archiveUrl);
          const purchase = await deployDevEthereumPurchaseDependencies({
            signer,
            usdc: devEthereum.usdcTokenAddress,
            state: stabilization,
            saveProgress: saveStabilization,
          });
          gateway = await fixtureDeployer.deployMintingGatewayFixture({
            deployerPrivateKey: DEV_ETHEREUM_ADMIN_ACCOUNT.privateKey,
            initialMicrogonsPerArgonot,
            purchase,
          });
        } else {
          console.log('[tauri-dev] Reusing the local Ethereum gateway deployment');
        }
        if (!gateway.buyAndTransferAddress) {
          throw new Error(
            'The running Ethereum gateway is transfer-only. Reset the owning dev stack with the dev tooling.',
          );
        }
        await updateDevEthereumRuntimeState(devEthereum.executionRpcUrl, { gateway });

        // Complete bootstrap before the remaining setup transactions use the same Argon signer.
        setupStep = 'bootstrapping the Ethereum verifier on Argon';
        await bootstrap;

        setupStep = 'initializing the local Ethereum token reserve';
        console.log(`[tauri-dev] ${setupStep}`);
        const publicClient = createPublicClient({
          transport: http(devEthereum.executionRpcUrl, { retryCount: 1, timeout: 15_000 }),
        });
        const [adapterUsdc, adapterRouter, adapterPermit2] = await Promise.all([
          publicClient.readContract({
            address: gateway.buyAndTransferAddress,
            abi: EvmContracts.argonBuyAndTransferAbi,
            functionName: 'usdc',
          }),
          publicClient.readContract({
            address: gateway.buyAndTransferAddress,
            abi: EvmContracts.argonBuyAndTransferAbi,
            functionName: 'router',
          }),
          publicClient.readContract({
            address: gateway.buyAndTransferAddress,
            abi: EvmContracts.argonBuyAndTransferAbi,
            functionName: 'permit2',
          }),
        ]);
        if (
          getAddress(adapterUsdc) !== getAddress(devEthereum.usdcTokenAddress) ||
          adapterRouter.toLowerCase() !== stabilization.router?.toLowerCase() ||
          adapterPermit2.toLowerCase() !== stabilization.permit2?.toLowerCase()
        ) {
          throw new Error(
            'The gateway purchase dependencies do not match this Ethereum fixture. Reset the owning dev stack.',
          );
        }
        await initializeDevEthereumTokenReserve({
          publicClient,
          gatewayAddress: gateway.gatewayAddress,
          argonTokenAddress: gateway.argonTokenAddress,
          argonotTokenAddress: gateway.argonotTokenAddress,
          rootAccountAddress: DEV_ETHEREUM_ADMIN_ACCOUNT.address,
          ensureBacking: async () => {
            const client = createArgonClient(await getClient(archiveUrl));

            try {
              await sudoFundWallet({
                client,
                address: client.consts.crosschainTransfer.ethereumBurnAccount.toString(),
                microgons: DEV_ETHEREUM_TOKEN_RESERVE_RUNTIME_AMOUNT,
                micronots: DEV_ETHEREUM_TOKEN_RESERVE_RUNTIME_AMOUNT,
              });
            } finally {
              await client.disconnect().catch(() => undefined);
            }
          },
          sendMigration: async data =>
            (
              await sendDevEthereumAdminTransaction({
                rpcUrl: devEthereum.executionRpcUrl,
                to: gateway.gatewayAddress,
                data,
              })
            ).hash,
        });

        setupStep = 'configuring the local Ethereum gateway on Argon';
        console.log(`[tauri-dev] ${setupStep}`);
        await ensureDevEthereumChainConfig(
          archiveUrl,
          devEthereum.chainId,
          devEthereum.executionRpcUrl,
          gateway,
          alice,
        );

        setupStep = 'syncing the Ethereum gateway council to Argon';
        console.log(`[tauri-dev] ${setupStep}`);
        await ensureDevEthereumGatewayActiveCouncil({
          archiveUrl,
          executionRpcUrl: devEthereum.executionRpcUrl,
          gateway,
          networkConfigOverride: config.networkConfigOverride,
        });

        setupStep = 'starting the upstream Ethereum relay';
        await onGatewayReady?.();

        setupStep = 'preparing the local Stabilizer Buys pool';
        let initialPriceUsdc: string | undefined;
        if (!stabilization.deployment) {
          const priceClient = createArgonClient(await getClient(archiveUrl));
          try {
            const prices = await runtimeClient(priceClient).query.priceIndex.current();
            if (!prices || !('usdcUsdPrice' in prices) || !prices.usdcUsdPrice) {
              throw new Error(
                'The local oracle needs a target and USDC price before creating the pool. Check the price file and restart.',
              );
            }
            initialPriceUsdc = prices.argonUsdTargetPrice.div(prices.usdcUsdPrice).toFixed(6);
          } finally {
            await priceClient.disconnect();
          }
        }
        const deployment = await deployDevEthereumStabilizationPool({
          signer,
          chainId: devEthereum.chainId,
          usdc: devEthereum.usdcTokenAddress,
          gateway,
          state: stabilization,
          saveProgress: saveStabilization,
          initialPriceUsdc,
        });
        await configureDevStabilizationPool(archiveUrl, devEthereum, deployment, alice, config.oracleContext);

        await updateDevEthereumRuntimeState(devEthereum.executionRpcUrl, {
          gateway,
          setupStatus: 'ready',
        });
      } catch (error) {
        throw new Error(`Failed while ${setupStep}: ${(error as Error).message}`);
      } finally {
        await bootstrap?.catch(() => undefined);
        provider.destroy();
      }
    },
  };
}

export async function sendDevEthereumAdminTransaction(args: {
  rpcUrl: string;
  to: Address;
  value?: bigint;
  data?: Hex;
}): Promise<{ hash: Hash; sender: Address }> {
  const { rpcUrl, to, data, value = 0n } = args;
  const account = privateKeyToAccount(DEV_ETHEREUM_ADMIN_ACCOUNT.privateKey);
  const publicClient = createPublicClient({
    transport: http(rpcUrl, { retryCount: 1, timeout: 15_000 }),
  });
  const chainId = await publicClient.getChainId();
  const chain = createDevEthereumChain(chainId, rpcUrl);
  const nonce = await publicClient.getTransactionCount({
    address: account.address,
  });
  const gas = await publicClient.estimateGas({
    account: account.address,
    to,
    value,
    data,
  });
  const fees = await publicClient.estimateFeesPerGas({
    chain,
    type: 'eip1559',
  });
  if (fees.maxFeePerGas == null || fees.maxPriorityFeePerGas == null) {
    throw new Error('Unable to estimate EIP-1559 fees for the local dev Ethereum network.');
  }
  const serializedTransaction = await account.signTransaction({
    type: 'eip1559',
    chain,
    chainId,
    nonce,
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    to,
    value,
    data,
  });

  const hash = await publicClient.sendRawTransaction({
    serializedTransaction,
  });

  return {
    hash,
    sender: account.address,
  };
}

function ensureKurtosisInfrastructure(): void {
  ensureKurtosisLogsAggregator();

  const commandOptions = { encoding: 'utf8', timeout: 10_000, stdio: 'pipe' } as const;
  const proxyArgs = [
    'ps',
    '--all',
    '--filter',
    'label=com.kurtosistech.app-id=kurtosis',
    '--filter',
    'label=com.kurtosistech.container-type=kurtosis-reverse-proxy',
    '--format',
    '{{.ID}}\t{{.State}}',
  ];

  try {
    const [containerId, status] = execFileSync('docker', proxyArgs, commandOptions).trim().split('\t');
    if (status === 'running') return;

    if (containerId) {
      if (status !== 'exited' && status !== 'created') throw new Error(`Container is ${status}.`);
      console.log('[tauri-dev] Starting the stopped Kurtosis reverse proxy');
      try {
        execFileSync('docker', ['start', containerId], { ...commandOptions, timeout: 30_000 });
      } catch (error) {
        if (!(error instanceof Error) || !/network .+ not found/i.test(error.message)) throw error;
        rebuildKurtosisReverseProxy(containerId);
      }
    } else {
      const runningEngine = execFileSync(
        'docker',
        [
          'ps',
          '--quiet',
          '--filter',
          'label=com.kurtosistech.app-id=kurtosis',
          '--filter',
          'label=com.kurtosistech.container-type=kurtosis-engine',
          '--filter',
          'status=running',
        ],
        commandOptions,
      ).trim();
      if (!runningEngine) return;
      rebuildKurtosisReverseProxy();
    }

    const [, finalStatus] = execFileSync('docker', proxyArgs, commandOptions).trim().split('\t');
    if (finalStatus !== 'running') {
      throw new Error(`Container did not stay running (status: ${finalStatus || 'missing'}).`);
    }
  } catch (error) {
    throw new Error(
      `Could not prepare the Kurtosis reverse proxy. Inspect it with docker ps -a --filter label=com.kurtosistech.container-type=kurtosis-reverse-proxy and kurtosis engine logs, then retry yarn dev start. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function rebuildKurtosisReverseProxy(containerId?: string): void {
  const commandOptions = { encoding: 'utf8', timeout: 10_000, stdio: 'pipe' } as const;
  const activeEnclaves = execFileSync(
    'docker',
    [
      'ps',
      '--quiet',
      '--filter',
      'label=com.kurtosistech.app-id=kurtosis',
      '--filter',
      'label=com.kurtosistech.enclave-id',
    ],
    commandOptions,
  ).trim();
  if (activeEnclaves) {
    throw new Error('Other Kurtosis enclaves are active. Stop those enclaves before retrying yarn dev start.');
  }

  console.log('[tauri-dev] Rebuilding the Kurtosis reverse proxy after incomplete infrastructure startup');
  if (containerId) execFileSync('docker', ['rm', containerId], commandOptions);
  execFileSync('kurtosis', ['engine', 'restart', '--restart-api-containers=false'], {
    ...commandOptions,
    timeout: 60_000,
  });
  ensureKurtosisLogsAggregator();
}

function ensureKurtosisLogsAggregator(): void {
  const container = 'kurtosis-logs-aggregator';
  const statusArgs = ['ps', '--all', '--filter', `name=^/${container}$`, '--format', '{{.State}}'];
  const commandOptions = { encoding: 'utf8', timeout: 10_000 } as const;

  try {
    let status = execFileSync('docker', statusArgs, commandOptions).trim();
    if (!status || status === 'running') return;
    if (status !== 'exited' && status !== 'created') {
      throw new Error(`Container is ${status}.`);
    }

    console.log('[tauri-dev] Starting the stopped Kurtosis logs aggregator');
    execFileSync('docker', ['start', container], { ...commandOptions, timeout: 30_000 });
    status = execFileSync('docker', statusArgs, commandOptions).trim();
    if (status !== 'running') {
      throw new Error(`Container did not stay running (status: ${status || 'missing'}).`);
    }
  } catch (error) {
    throw new Error(
      `Could not prepare the Kurtosis logs aggregator. Inspect it with docker logs ${container} and docker inspect ${container}, then retry yarn dev start. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

async function doesDevEthereumGatewayMatch(executionRpcUrl: string, gateway: DevEthereumGateway): Promise<boolean> {
  const publicClient = createPublicClient({
    transport: http(executionRpcUrl, { retryCount: 1, timeout: 15_000 }),
  });

  try {
    const [argonTokenAddress, argonotTokenAddress] = await Promise.all([
      publicClient.readContract({
        address: gateway.gatewayAddress,
        abi: EvmContracts.mintingGatewayAbi,
        functionName: 'argonToken',
      }),
      publicClient.readContract({
        address: gateway.gatewayAddress,
        abi: EvmContracts.mintingGatewayAbi,
        functionName: 'argonotToken',
      }),
    ]);

    if (argonTokenAddress.toLowerCase() !== gateway.argonTokenAddress.toLowerCase()) return false;
    if (argonotTokenAddress.toLowerCase() !== gateway.argonotTokenAddress.toLowerCase()) return false;
    if (!gateway.buyAndTransferAddress) return true;
    const adapter = await publicClient.readContract({
      address: gateway.gatewayAddress,
      abi: EvmContracts.mintingGatewayAbi,
      functionName: 'swapContract',
    });
    return adapter.toLowerCase() === gateway.buyAndTransferAddress.toLowerCase();
  } catch {
    return false;
  }
}

export async function loadConfiguredDevEthereumGateway(archiveUrl: string): Promise<DevEthereumGateway | undefined> {
  await waitForQueryableClient(archiveUrl, { label: 'dev Ethereum chain-config client' });
  const client = createArgonClient(await getClient(archiveUrl));

  try {
    const chainConfig = await client.query.crosschainTransfer.chainConfigBySourceChain('Ethereum');
    if (chainConfig?.type !== 'Evm') return;

    const ethereum = chainConfig.value;
    return {
      gatewayAddress: getAddress(ethereum.gateway),
      argonTokenAddress: getAddress(ethereum.argonToken),
      argonotTokenAddress: getAddress(ethereum.argonotToken),
    };
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

async function readDevEthereumRuntimeStateCandidates(): Promise<IDevEthereumRuntimeState[]> {
  const latest = await readDevEthereumRuntimeState();
  const latestStatePath = getDevEthereumRuntimeStatePath();
  const configuredStateDir = process.env.ARGON_DEV_ETHEREUM_RUNTIME_STATE_DIR?.trim();
  const scopedStateDir = configuredStateDir
    ? path.dirname(latestStatePath)
    : path.join(path.dirname(latestStatePath), 'dev-ethereum');
  const fileNames = await fs.readdir(scopedStateDir).catch(() => []);
  const scopedStates = await Promise.all(
    fileNames
      .filter(fileName => fileName.endsWith('.json') && fileName !== 'latest.json')
      .map(async fileName => {
        try {
          const raw = await fs.readFile(path.join(scopedStateDir, fileName), 'utf8');
          return JSON.parse(raw) as IDevEthereumRuntimeState;
        } catch {
          return undefined;
        }
      }),
  );
  scopedStates.sort((left, right) => Date.parse(right?.updatedAt ?? '') - Date.parse(left?.updatedAt ?? ''));

  const candidates: IDevEthereumRuntimeState[] = [];
  for (const state of [latest, ...scopedStates]) {
    if (!state || candidates.some(candidate => candidate.executionRpcUrl === state.executionRpcUrl)) continue;
    candidates.push(state);
  }
  return candidates;
}

export async function readDevEthereumRuntimeState(
  executionRpcUrl?: string,
  runtimeStateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<IDevEthereumRuntimeState | undefined> {
  try {
    const raw = await fs.readFile(getDevEthereumRuntimeStatePath(executionRpcUrl, runtimeStateDir, env), 'utf8');
    return JSON.parse(raw) as IDevEthereumRuntimeState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function resolveDevEthereumRpcUrl(args: { rpcUrl?: string; logPrefix?: string }): Promise<string> {
  const { rpcUrl, logPrefix = 'dev-ethereum' } = args;
  const explicitRpc = readNonEmpty(rpcUrl);
  const envRpc = readNonEmpty(process.env.ETH_RPC) ?? readNonEmpty(process.env.ETHEREUM_EXECUTION_RPC_URL);
  if (explicitRpc) return explicitRpc;
  if (envRpc) return envRpc;

  const runtimeState = await readDevEthereumRuntimeState();
  const runtimeRpc = readNonEmpty(runtimeState?.executionRpcUrl);
  if (runtimeRpc && runtimeState?.setupStatus === 'ready') {
    try {
      const chainId = await rpcCall<string>(runtimeRpc, 'eth_chainId', []);
      if (!runtimeState?.chainId || chainId === runtimeState.chainId) {
        return runtimeRpc;
      }

      console.warn(
        `[${logPrefix}] Ignoring dev Ethereum runtime state at ${runtimeRpc} because it reported chainId ${chainId}, expected ${runtimeState.chainId}.`,
      );
    } catch (error) {
      console.warn(
        `[${logPrefix}] Ignoring unreadable dev Ethereum runtime state at ${runtimeRpc}: ${(error as Error).message}`,
      );
    }
  } else if (runtimeRpc) {
    throw new Error('Local Ethereum setup has not finished. Keep Tauri dev running and retry after it is ready.');
  }

  throw new Error(
    'Unable to resolve a local Ethereum execution RPC. Pass --rpc http://127.0.0.1:<port>, set ETH_RPC or ETHEREUM_EXECUTION_RPC_URL, or start the local Kurtosis devnet first.',
  );
}

async function ensureDevEthereumBeaconBootstrap(
  archiveUrl: string,
  devEthereum: IStartDevEthereumResult,
  sudoKeypair: KeyringPair,
): Promise<void> {
  const { beaconApiUrl, beaconPreset, executionRpcUrl } = devEthereum;
  const bootstrapStartedAt = Date.now();
  console.log(`[tauri-dev] Waiting for bootstrap archive client at ${archiveUrl}`);
  await waitForQueryableClient(archiveUrl, {
    timeoutMs: 120_000,
    pollMs: 1_000,
    label: `dev Ethereum bootstrap archive ${archiveUrl}`,
  });
  console.log(`[tauri-dev] Bootstrap archive client is queryable after ${Date.now() - bootstrapStartedAt}ms`);

  let lastError: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const attemptNumber = attempt + 1;
    const attemptStartedAt = Date.now();
    console.log(`[tauri-dev] Ethereum verifier bootstrap attempt ${attemptNumber}/3: connecting archive client`);
    const client = createArgonClient(await getClient(archiveUrl));

    try {
      console.log(`[tauri-dev] Ethereum verifier bootstrap attempt ${attemptNumber}/3: reading current verifier state`);
      const state = await getEthereumBeaconSyncState(client.raw);
      if (state.isBootstrapped) {
        console.log(
          `[tauri-dev] Ethereum verifier already bootstrapped (attempt ${attemptNumber}, ${Date.now() - attemptStartedAt}ms)`,
        );
        return;
      }

      console.log(
        `[tauri-dev] Ethereum verifier bootstrap attempt ${attemptNumber}/3: waiting for beacon bootstrap inputs from ${beaconApiUrl}`,
      );
      await ensureDevEthereumBeaconBootstrapped(client, beaconApiUrl, sudoKeypair, {
        executionRpcUrl,
        minimumFinalizedSlot: MINIMUM_BOOTSTRAP_FINALIZED_SLOT_BY_PRESET[beaconPreset],
      });
      console.log(
        `[tauri-dev] Bootstrapped ethereum verifier from ${beaconApiUrl} in ${Date.now() - attemptStartedAt}ms`,
      );
      return;
    } catch (error) {
      lastError = error as Error;
      if (attempt === 2 || !isRetryableBootstrapError(lastError)) {
        throw error;
      }
      console.warn(`[tauri-dev] Retrying Ethereum verifier bootstrap (${lastError.message})`);
      await delay(1_000);
      await waitForQueryableClient(archiveUrl, {
        timeoutMs: 120_000,
        pollMs: 1_000,
        label: `dev Ethereum bootstrap archive ${archiveUrl}`,
      });
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }

  throw lastError ?? new Error('Ethereum verifier bootstrap failed without an error.');
}

async function configureDevStabilizationPool(
  archiveUrl: string,
  ethereum: IStartDevEthereumResult,
  deployment: StabilizationPoolDeployment,
  sudoKeypair: KeyringPair,
  context: DevDockerComposeContext,
): Promise<void> {
  const client = createArgonClient(await getClient(archiveUrl));
  const { pool, contracts } = deployment;
  try {
    await submitDevSudoTransaction({
      client,
      tx: client.tx.stabilizerPools.registerPool(pool.poolManager, {
        positionManager: pool.positionManager,
        subscriber: contracts.stabilizationPoolSubscriber.address,
        key: pool.key,
      }),
      sudoKeypair,
      isApplied: async () => {
        const registered = await client.query.stabilizerPools.pools(pool.poolManager, pool.poolId);
        return (
          registered?.positionManager.toLowerCase() === pool.positionManager.toLowerCase() &&
          registered.subscriber.toLowerCase() === contracts.stabilizationPoolSubscriber.address.toLowerCase()
        );
      },
      description: 'Register local stabilization pool',
    });
    const approvedPool = {
      chainId: BigInt(ethereum.chainId),
      poolManager: pool.poolManager,
      poolId: pool.poolId,
      usdcToken: ethereum.usdcTokenAddress,
      argonIsToken0: getAddress(pool.key.currency1) === getAddress(ethereum.usdcTokenAddress),
    };
    await submitDevSudoTransaction({
      client,
      tx: client.tx.stabilizerBuys.setApprovedPool(approvedPool),
      sudoKeypair,
      isApplied: async () => {
        const current = await client.query.stabilizerBuys.approvedPool();
        if (!current) return false;
        return (
          current.poolId === pool.poolId &&
          current.chainId === approvedPool.chainId &&
          current.poolManager.toLowerCase() === approvedPool.poolManager.toLowerCase() &&
          current.usdcToken.toLowerCase() === approvedPool.usdcToken.toLowerCase() &&
          current.argonIsToken0 === approvedPool.argonIsToken0
        );
      },
      description: 'Approve local Stabilizer Buys pool',
    });
  } finally {
    await client.disconnect();
  }

  if (!context.composeEnv.PRICE_INDEX_FILE_PATH) {
    const pricePath = path.join(
      path.dirname(getDevEthereumRuntimeStatePath(ethereum.executionRpcUrl)),
      'stabilizer-prices.json',
    );
    const defaults = JSON.parse(
      await fs.readFile(new URL('./argon/oracle/test-price-index.json', import.meta.url), 'utf8'),
    );
    defaults.argon_usd_price = 'UNISWAP';
    await fs.writeFile(pricePath, JSON.stringify(defaults, null, 2), { flag: 'wx' }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    context.composeEnv.PRICE_INDEX_FILE_PATH = pricePath;
  }
  let argonTokenAddress = pool.key.currency0;
  if (getAddress(pool.key.currency0) === getAddress(ethereum.usdcTokenAddress)) {
    argonTokenAddress = pool.key.currency1;
  }

  Object.assign(context.composeEnv, {
    ETHEREUM_RPC_URLS: ethereum.serverExecutionRpcUrl,
    ARGON_TOKEN_ADDRESS: argonTokenAddress,
    USDC_TOKEN_ADDRESS: ethereum.usdcTokenAddress,
    ARGON_UNISWAP_ORACLE_ADDRESSES: pool.oracleAddress,
  });
  // Compose must recreate the existing Rust oracle with the deployment's Ethereum configuration.
  await promisify(execFile)(
    'docker',
    [...getComposeArgs(context), '-f', 'stabilizer.docker-compose.yml', 'up', '-d', '--no-deps', 'oracle-price'],
    {
      cwd: context.composeDir,
      env: context.composeEnv,
    },
  );
}

function createDevEthereumChain(chainId: number, rpcUrl: string) {
  return defineChain({
    id: chainId,
    name: 'argon-dev-ethereum',
    nativeCurrency: {
      name: 'Ether',
      symbol: 'ETH',
      decimals: 18,
    },
    rpcUrls: {
      default: {
        http: [rpcUrl],
      },
    },
  });
}

export function writeDevEthereumRuntimeState(state: Omit<IDevEthereumRuntimeState, 'updatedAt'>): Promise<void> {
  return queueDevEthereumRuntimeStateOperation(() => writeDevEthereumRuntimeStateNow(state));
}

export function updateDevEthereumRuntimeState(
  executionRpcUrl: string,
  updates: Partial<
    Pick<
      IDevEthereumRuntimeState,
      'gateway' | 'stabilization' | 'setupStatus' | 'mintingAuthorityStatus' | 'mintingAuthorityError'
    >
  >,
): Promise<void> {
  return queueDevEthereumRuntimeStateOperation(async () => {
    const runtimeState = await readDevEthereumRuntimeState(executionRpcUrl);
    if (!runtimeState || runtimeState.executionRpcUrl !== executionRpcUrl) {
      return;
    }

    await writeDevEthereumRuntimeStateNow({
      ...runtimeState,
      ...updates,
    });
  });
}

async function writeDevEthereumRuntimeStateNow(state: Omit<IDevEthereumRuntimeState, 'updatedAt'>): Promise<void> {
  const runtimeState = {
    ...state,
    updatedAt: new Date().toISOString(),
  } satisfies IDevEthereumRuntimeState;
  const latestStatePath = getDevEthereumRuntimeStatePath();
  const scopedStatePath = getDevEthereumRuntimeStatePath(state.executionRpcUrl);
  const serialized = `${JSON.stringify(runtimeState, null, 2)}\n`;

  await fs.mkdir(path.dirname(scopedStatePath), { recursive: true });
  await writeFileAtomically(scopedStatePath, serialized);
  await writeFileAtomically(latestStatePath, serialized);
}

async function queueDevEthereumRuntimeStateOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = runtimeStateOperation.then(operation);
  runtimeStateOperation = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function writeFileAtomically(filePath: string, contents: string): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;

  try {
    await fs.writeFile(temporaryPath, contents, 'utf8');
    await fs.rename(temporaryPath, filePath);
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

function getDevEthereumRuntimeStatePath(
  executionRpcUrl?: string,
  runtimeStateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configuredStateDir = runtimeStateDir?.trim() || env.ARGON_DEV_ETHEREUM_RUNTIME_STATE_DIR?.trim();
  if (configuredStateDir) {
    const stateDir = path.resolve(configuredStateDir);
    if (!executionRpcUrl) {
      return path.join(stateDir, 'latest.json');
    }

    const safeExecutionRpcUrl = executionRpcUrl.replace(/[^a-zA-Z0-9_.-]+/g, '_');
    return path.join(stateDir, `${safeExecutionRpcUrl}.json`);
  }

  if (!executionRpcUrl) {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'artifacts', 'dev-ethereum.json');
  }

  const safeExecutionRpcUrl = executionRpcUrl.replace(/[^a-zA-Z0-9_.-]+/g, '_');
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    'artifacts',
    'dev-ethereum',
    `${safeExecutionRpcUrl}.json`,
  );
}

async function ensureDevEthereumChainConfig(
  archiveUrl: string,
  chainId: string,
  executionRpcUrl: string,
  devEthereum: Awaited<ReturnType<TestEthereum['deployMintingGatewayFixture']>>,
  sudoKeypair: KeyringPair,
): Promise<void> {
  const client = createArgonClient(await getClient(archiveUrl));

  try {
    const finalizedClient = await client.at(await client.rpc.chain.getFinalizedHead());
    const hasMatchingChainConfig = async () => {
      const currentConfig = await client.query.crosschainTransfer.chainConfigBySourceChain('Ethereum');
      if (currentConfig?.type !== 'Evm') return false;

      const ethereumConfig = currentConfig.value;
      return (
        ethereumConfig.gateway.toLowerCase() === devEthereum.gatewayAddress.toLowerCase() &&
        ethereumConfig.argonToken.toLowerCase() === devEthereum.argonTokenAddress.toLowerCase() &&
        ethereumConfig.argonotToken.toLowerCase() === devEthereum.argonotTokenAddress.toLowerCase()
      );
    };

    if (!(await hasMatchingChainConfig())) {
      await submitDevSudoTransaction({
        client,
        tx: client.tx.crosschainTransfer.setChainConfig('Ethereum', {
          Evm: {
            chainId,
            gateway: devEthereum.gatewayAddress,
            argonToken: devEthereum.argonTokenAddress,
            argonotToken: devEthereum.argonotTokenAddress,
          },
        }),
        sudoKeypair,
        isApplied: hasMatchingChainConfig,
        description: 'Ethereum chain-config setup',
      });

      console.log('[tauri-dev] Configured local Ethereum gateway on Argon');
    } else {
      console.log('[tauri-dev] Ethereum chain config already matches local gateway fixture');
    }

    console.log('[tauri-dev] Deriving local Ethereum activation repayment pricing');
    const expectedRepaymentPricing = await loadDevEthereumActivationRepaymentPricing({
      finalizedClient,
      executionRpcUrl,
    }).catch(error => {
      throw new Error(`Unable to derive local Ethereum activation repayment pricing: ${(error as Error).message}`);
    });
    const hasMatchingRepaymentPricing = async () => {
      const currentRepaymentPricing =
        await client.query.crosschainTransfer.mintingAuthorityActivationRepaymentPricingByDestinationChain('Ethereum');
      const repaymentPricing = currentRepaymentPricing ?? undefined;

      return (
        repaymentPricing?.activationGasCost === expectedRepaymentPricing.activationGasCost &&
        repaymentPricing.signatureGasCost === expectedRepaymentPricing.signatureGasCost &&
        repaymentPricing.estimatedWeiPerGas === expectedRepaymentPricing.estimatedWeiPerGas &&
        repaymentPricing.estimatedMicrogonsPerEth === expectedRepaymentPricing.estimatedMicrogonsPerEth
      );
    };

    if (!(await hasMatchingRepaymentPricing())) {
      await submitDevSudoTransaction({
        client,
        tx: client.tx.crosschainTransfer.setMintingAuthorityActivationRepaymentPricing(
          'Ethereum',
          expectedRepaymentPricing,
        ),
        sudoKeypair,
        isApplied: hasMatchingRepaymentPricing,
        description: 'Ethereum activation repayment pricing setup',
      });

      console.log('[tauri-dev] Configured local Ethereum activation repayment pricing on Argon');
    } else {
      console.log('[tauri-dev] Ethereum activation repayment pricing already matches local dev fixture');
    }
  } finally {
    await client.disconnect();
  }
}

async function ensureDevEthereumGatewayActiveCouncil({
  archiveUrl,
  executionRpcUrl,
  gateway,
  networkConfigOverride,
}: {
  archiveUrl: string;
  executionRpcUrl: string;
  gateway: DevEthereumGateway;
  networkConfigOverride?: INetworkConfigOverride;
}): Promise<void> {
  const client = createArgonClient(await getClient(archiveUrl));
  const publicClient = createPublicClient({
    transport: http(executionRpcUrl, { retryCount: 1, timeout: 15_000 }),
  });

  try {
    const activeCouncil =
      await client.query.crosschainTransfer.activeGlobalIssuanceCouncilByDestinationChain('Ethereum');
    if (!activeCouncil) {
      const { AppVaultOperator } = await import('./actors/AppVaultOperator.ts');
      const { createDevUpstreamWalletKeys } = await import('./scripts/devUpstreamServer.ts');
      const { forceUpdateGlobalIssuanceCouncil } = await import('../dev/syncCouncil.ts');
      const walletKeys = await createDevUpstreamWalletKeys();
      const clients = new MainchainClients(archiveUrl, () => false);
      let operator: Awaited<ReturnType<typeof AppVaultOperator.load>> | undefined;
      NetworkConfig.setNetwork('dev-docker');
      const currentConfig = NetworkConfig.get();
      try {
        operator = await AppVaultOperator.load({
          clients,
          walletKeys,
          networkConfigOverride: {
            ...currentConfig,
            ...networkConfigOverride,
            archiveUrl,
            ethereumNetwork: {
              ...currentConfig.ethereumNetwork,
              ...networkConfigOverride?.ethereumNetwork,
              executionRpcUrls: [executionRpcUrl],
            },
          },
        });
        const requiredArgons = operator.config.vaultSetup.securitizationMicrogons + 20n * BigInt(MICROGONS_PER_ARGON);
        const requiredArgonots = BigInt(MICROGONS_PER_ARGON);
        const [argons, argonots] = await Promise.all([
          client.query.system.account(walletKeys.vaultingAddress),
          client.query.ownership.account(walletKeys.vaultingAddress),
        ]);
        if (argons.data.free < requiredArgons || argonots.free < requiredArgonots) {
          await sudoFundWallet({
            client,
            address: walletKeys.vaultingAddress,
            microgons: bigIntMax(argons.data.free, requiredArgons),
            micronots: bigIntMax(argonots.free, requiredArgonots),
          });
        }

        // Prepare the same vault the background worker will certify and activate.
        await operator.ensureVaultReady();
        await operator.ensureCouncilSignerRegistered({ client });
        await operator.ensureCommittedArgonots({ amount: requiredArgonots });
        await forceUpdateGlobalIssuanceCouncil({
          archiveUrl,
          executionRpcUrl,
          vaultAddresses: [walletKeys.vaultingAddress],
        });
      } finally {
        await operator?.dispose();
        await clients.disconnect();
      }
      console.log('[tauri-dev] Initialized the same development council on Argon and Ethereum');
      return;
    }

    const finalizedClient = await client.at(await client.rpc.chain.getFinalizedHead());
    const result = await syncEthereumGatewayActiveCouncilToArgon({
      finalizedClient,
      gatewayAddress: gateway.gatewayAddress,
      publicClient,
      sendCurrentCouncil: async currentCouncil => {
        const { hash } = await sendDevEthereumAdminTransaction({
          rpcUrl: executionRpcUrl,
          to: gateway.gatewayAddress,
          data: await encodeEthereumCouncilUpdate({
            client: publicClient,
            gatewayAddress: gateway.gatewayAddress,
            council: currentCouncil,
          }),
        });
        return hash;
      },
    });

    switch (result.status) {
      case 'no-active-council':
        console.log('[tauri-dev] No active Ethereum council found on Argon yet');
        break;
      case 'missing-active-council':
        console.log('[tauri-dev] Active Ethereum council hash is missing on Argon');
        break;
      case 'already-matching':
        console.log('[tauri-dev] Ethereum gateway council already matches Argon active council');
        break;
      case 'synced':
        console.log('[tauri-dev] Synced Ethereum gateway council to Argon active council');
        break;
    }
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

async function loadLocalGatewayCouncilFloorMicrogonsPerArgonot(archiveUrl: string): Promise<bigint> {
  const client = createArgonClient(await getClient(archiveUrl));

  try {
    const finalizedClient = await client.at(await client.rpc.chain.getFinalizedHead());

    const priceIndex = await finalizedClient.query.priceIndex.current();
    if (!priceIndex) {
      throw new Error('Unable to derive the local Ethereum gateway council floor because priceIndex.current is empty.');
    }

    const argonUsdPrice = priceIndex.argonUsdPrice;
    const argonotUsdPrice = priceIndex.argonotUsdPrice;
    if (!argonotUsdPrice || argonUsdPrice.isZero() || argonotUsdPrice.isZero()) {
      throw new Error(
        'Unable to derive the local Ethereum gateway council floor because the current Argon or Argonot price is zero.',
      );
    }

    return BigInt(
      new BigNumber(argonotUsdPrice)
        .dividedBy(argonUsdPrice)
        .times(MICROGONS_PER_ARGON)
        .integerValue(BigNumber.ROUND_FLOOR)
        .toFixed(0),
    );
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

function logDevEthereumDiagnostics(ethereum: TestEthereum): void {
  try {
    const options = { encoding: 'utf8', timeout: 5_000, maxBuffer: 256 * 1024 } as const;
    const containers = execFileSync(
      'docker',
      [
        'ps',
        '--all',
        '--filter',
        `label=com.kurtosistech.enclave-name=${ethereum.enclaveName}`,
        '--filter',
        'label=com.kurtosistech.container-type=user-service',
        '--filter',
        'label=com.kurtosistech.custom.ethereum-package.client',
        '--format',
        '{{.ID}}\t{{.Names}}',
      ],
      { ...options, stdio: 'pipe' },
    ).trim();
    if (!containers) {
      console.warn(`[tauri-dev] No Ethereum client containers found for ${ethereum.enclaveName} before cleanup`);
      return;
    }

    for (const container of containers.split('\n')) {
      const [id, name] = container.split('\t');
      const { stdout, stderr, error, status } = spawnSync(
        'docker',
        ['logs', '--tail', '50', '--timestamps', id],
        options,
      );
      console.warn(`[tauri-dev] Ethereum client ${name} logs before cleanup:\n${stdout ?? ''}${stderr ?? ''}`);
      if (error || status !== 0) {
        console.warn(`[tauri-dev] Unable to collect ${name} logs: ${error?.message ?? `docker logs exited ${status}`}`);
      }
    }
  } catch (error) {
    console.warn(
      `[tauri-dev] Unable to collect Ethereum enclave ${ethereum.enclaveName} logs before cleanup: ${(error as Error).message}`,
    );
  }
}

async function waitForStableExecutionRpc(
  rpcUrl: string,
  expectedChainId: string,
  options: { timeoutMs?: number; consecutiveSuccesses?: number } = {},
): Promise<void> {
  const { timeoutMs = 60_000, consecutiveSuccesses = 3 } = options;
  const deadline = Date.now() + timeoutMs;
  let successes = 0;
  let firstReadyBlock: bigint | undefined;
  let lastError: Error | undefined;

  while (Date.now() < deadline) {
    try {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - Date.now())));
      const [chainId, blockNumber, syncing] = await Promise.all([
        rpcCall<string>(rpcUrl, 'eth_chainId', [], signal),
        rpcCall<Hex>(rpcUrl, 'eth_blockNumber', [], signal),
        rpcCall<NetworkSync | false>(rpcUrl, 'eth_syncing', [], signal),
      ]);
      if (chainId !== expectedChainId) {
        throw new Error(`Execution RPC reported chainId ${chainId}, expected ${expectedChainId}`);
      }
      if (typeof blockNumber !== 'string') {
        throw new Error('Execution RPC did not return a block number');
      }
      if (syncing !== false) {
        throw new Error('Ethereum execution node is still syncing, including transaction indexing');
      }

      const head = BigInt(blockNumber);
      if (firstReadyBlock === undefined || head < firstReadyBlock) firstReadyBlock = head;
      successes += 1;
      if (successes >= consecutiveSuccesses && head > firstReadyBlock) {
        return;
      }
      lastError =
        head === firstReadyBlock
          ? new Error(`Ethereum execution chain has not advanced from block ${firstReadyBlock}`)
          : undefined;
    } catch (error) {
      successes = 0;
      firstReadyBlock = undefined;
      if (error instanceof Error) {
        lastError = error;
      } else {
        throw error;
      }
    }

    await delay(Math.max(0, Math.min(1_000, deadline - Date.now())));
  }

  throw new Error(
    `Ethereum execution RPC at ${rpcUrl} did not finish syncing and advance across ${consecutiveSuccesses} consecutive probes within ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`,
  );
}

async function rpcCall<TResult>(
  rpcUrl: string,
  method: string,
  params: unknown[],
  signal = AbortSignal.timeout(10_000),
): Promise<TResult> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params,
    }),
    signal,
  });

  if (!response.ok) {
    throw new Error(`RPC request failed for ${method}: ${response.status} ${response.statusText}`);
  }

  const body = (await response.json()) as {
    result?: TResult;
    error?: {
      code?: number;
      message?: string;
    };
  };

  if (body.error) {
    throw new Error(body.error.message ?? `${method} failed`);
  }

  return body.result as TResult;
}

async function delay(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryableBootstrapError(error: Error): boolean {
  const message = error.message.toLowerCase();
  return (
    message.includes('priority is too low') ||
    message.includes('fetch failed') ||
    message.includes('disconnected from ws://') ||
    message.includes('abnormal closure')
  );
}

function rewriteLocalUrlHost(url: string, host: string): string {
  const parsed = new URL(url);
  if (['localhost', '127.0.0.1', '0.0.0.0'].includes(parsed.hostname)) {
    parsed.hostname = host;
  }
  return parsed.toString();
}

function readDevEthereumBeaconPreset(): DevEthereumBeaconPreset {
  const value = readNonEmpty(process.env.ARGON_DEV_ETHEREUM_PRESET)?.toLowerCase();
  if (!value) {
    return 'minimal';
  }
  if (value === 'mainnet' || value === 'minimal') {
    return value;
  }

  throw new Error(`Unsupported ARGON_DEV_ETHEREUM_PRESET value: ${value}`);
}

function readPositiveIntEnv(name: string): number | undefined {
  const value = readNonEmpty(process.env[name]);
  if (!value) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }

  return parsed;
}

function readNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
