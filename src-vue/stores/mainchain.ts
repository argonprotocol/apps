import {
  type ArgonApi,
  ArgonClient,
  type ArgonCurrentQueryClient,
  type ArgonQueryClient,
  BiddingCalculator,
  BiddingCalculatorData,
  type IBiddingRules,
  MainchainClients,
  Mining,
  MiningFrames,
} from '@argonprotocol/apps-core';
import { getBundledMetadata, runtimeClient } from '@argonprotocol/runtime-client';
import type { ApiOptions } from '@polkadot/api/types';
import { INSTANCE_NAME, LOG_DEBUG, NETWORK_NAME, NETWORK_URL } from '../lib/Env.ts';
import { getConfig } from './config';
import { botEmitter } from '../lib/Bot.ts';
import { BotStatus } from '../lib/BotSyncer.ts';
import { getBot } from './startup.ts';
import { Config } from '../lib/Config.ts';
import { BaseDirectory, readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { BlockWatch } from '@argonprotocol/apps-core/src/BlockWatch.ts';
import { getServerApiClient } from './server.ts';
import { getUpstreamOperatorClient } from './upstreamOperator.ts';
import { getWalletKeys } from './wallets.ts';

let mainchainClients: MainchainClients;
let mining: Mining;
let miningFrames: MiningFrames;
let blockWatch: BlockWatch;
let biddingCalculator: BiddingCalculator;
let biddingCalculatorData: BiddingCalculatorData;
let refreshPrunedClientPromise: Promise<void> | undefined;
let shouldRefreshPrunedClient = false;

export async function getMainchainClientAt(
  height: number,
  isPriorToFinalizedHeight: boolean = true,
): Promise<ArgonApi> {
  const client = await getMainchainClients().get(isPriorToFinalizedHeight);
  const blockHash = await client.rpc.chain.getBlockHash(height);
  return client.at(blockHash);
}
export function getMainchainClient(needsHistoricalAccess: boolean): Promise<ArgonClient> {
  return getMainchainClients().get(needsHistoricalAccess);
}

export async function getMiningBotSubaccountCount(): Promise<number | undefined> {
  try {
    const client = await getMainchainClient(false);
    return client.consts.mint.maxPossibleMiners;
  } catch {
    // The caller can use its public-address fallback and retry the runtime lookup next time.
    return;
  }
}

export async function getFinalizedClient(client?: ArgonClient): Promise<ArgonCurrentQueryClient> {
  client ??= await getMainchainClient(false);
  const finalized = await client.rpc.chain.getFinalizedHead();
  return runtimeClient(await client.at(finalized));
}

export async function getEthereumGatewayPauseReason(finalizedClient?: ArgonQueryClient): Promise<string | undefined> {
  const client = finalizedClient ?? (await getFinalizedClient());
  const gatewaySyncPause = await client.query.crosschainTransfer.gatewaySyncPauseBySourceChain('Ethereum');
  if (!gatewaySyncPause) return;

  return `Ethereum gateway sync is paused at activity ${gatewaySyncPause.failedGatewayActivityNonce} (${gatewaySyncPause.reason.type}).`;
}

export function setArchiveClientUrl(url: string) {
  const clients = getMainchainClients();
  return clients.setArchiveClient(url);
}

export function refreshPrunedClientFromConfig() {
  if (!mainchainClients) {
    return;
  }

  shouldRefreshPrunedClient = true;
  if (refreshPrunedClientPromise) {
    return;
  }

  refreshPrunedClientPromise = (async () => {
    try {
      while (shouldRefreshPrunedClient) {
        shouldRefreshPrunedClient = false;
        await connectPrunedClientToConfiguredServer();
      }
    } catch (error) {
      mainchainClients.clearPrunedClient();
      console.warn('[PRUNED_RPC] Unable to connect through the configured server', error);
    } finally {
      refreshPrunedClientPromise = undefined;

      if (shouldRefreshPrunedClient) {
        refreshPrunedClientFromConfig();
      }
    }
  })();
}

export function setMainchainClients(clients: MainchainClients) {
  mainchainClients = clients;
  return mainchainClients;
}

export function getMainchainClients(): MainchainClients {
  if (!mainchainClients) {
    const metadata: NonNullable<ApiOptions['metadata']> = {};
    const metadataStorageKey = `argon-runtime-metadata:${NETWORK_NAME}`;
    try {
      const saved = JSON.parse(localStorage.getItem(metadataStorageKey) ?? '{}') as Record<string, unknown>;
      for (const [key, bytes] of Object.entries(saved).slice(-2)) {
        if (/^0x[\da-f]{64}-\d+$/.test(key) && typeof bytes === 'string' && /^0x[\da-f]+$/.test(bytes)) {
          metadata[key] = bytes as `0x${string}`;
        }
      }
    } catch {
      // Invalid or unavailable storage must not block the native metadata lookup.
    }

    mainchainClients = new MainchainClients(NETWORK_URL, () => __LOG_DEBUG__ || LOG_DEBUG, metadata);
    mainchainClients.events.on('runtime-ready', client => {
      const key = `${client.genesisHash.toHex()}-${client.runtimeVersion.specVersion.toString()}`;
      if (getBundledMetadata()[key]) return;
      const bytes = client.runtimeMetadata.toHex();
      if (metadata[key] === bytes) return;

      delete metadata[key];
      metadata[key] = bytes;
      for (const oldKey of Object.keys(metadata).slice(0, -2)) delete metadata[oldKey];
      try {
        localStorage.setItem(metadataStorageKey, JSON.stringify(metadata));
      } catch {
        // Keep in-memory reuse when persistence is unavailable or full.
      }
    });

    botEmitter.on('status-changed', status => {
      if (status === BotStatus.Ready && !mainchainClients.prunedClientPromise) {
        refreshPrunedClientFromConfig();
      }
    });
  }

  return mainchainClients;
}

export function getBlockWatch(): BlockWatch {
  if (blockWatch) {
    return blockWatch;
  }
  const clients = getMainchainClients();
  blockWatch = new BlockWatch(clients);
  return blockWatch;
}

export function getMiningFrames(): MiningFrames {
  if (!miningFrames) {
    console.log('Initializing MiningFrames', NETWORK_NAME);
    const clients = getMainchainClients();
    let storageFile = `${NETWORK_NAME}/miningFrames.json`;
    if (NETWORK_NAME === 'dev-docker') {
      storageFile = `${NETWORK_NAME}/${INSTANCE_NAME}/miningFrames.json`;
    }
    const dir = {
      baseDir: BaseDirectory.AppConfig,
    };
    miningFrames = new MiningFrames(clients, getBlockWatch(), {
      read: () => readTextFile(storageFile, dir),
      write: data => writeTextFile(storageFile, data, dir),
    });
  }
  void miningFrames.isLoadedPromise.catch(error => {
    console.warn('[Mining Frames] Unable to load current frame data', error);
  });
  return miningFrames;
}

export function getMining(): Mining {
  if (!mining) {
    mining = new Mining(getMainchainClients());
  }
  return mining;
}

export function getBiddingCalculator(): BiddingCalculator {
  const config = getConfig();
  if (!biddingCalculator) {
    const defaultRules = Config.getDefault('biddingRules') as IBiddingRules;
    const initialRules = config.isLoaded ? (config.biddingRules as IBiddingRules) : defaultRules;
    biddingCalculator = new BiddingCalculator(getBiddingCalculatorData(), initialRules);
    if (!config.isLoaded) {
      void config.isLoadedPromise.then(() => {
        biddingCalculator?.updateBiddingRules(config.biddingRules as IBiddingRules);
        biddingCalculator?.calculateBidAmounts();
      });
    }
  }
  void biddingCalculator.load().catch(error => {
    console.warn('[Bidding Calculator] Unable to load current bidding data', error);
  });
  return biddingCalculator;
}

export function getBiddingCalculatorData(): BiddingCalculatorData {
  biddingCalculatorData ??= new BiddingCalculatorData(getMining(), getMiningFrames());
  return biddingCalculatorData;
}

async function connectPrunedClientToConfiguredServer(): Promise<void> {
  const connectStartedAt = Date.now();
  const config = getConfig();
  if (!config.isLoaded) {
    await config.isLoadedPromise;
  }

  // During local install the gateway root can be up before /substrate is a stable RPC target.
  // Keep using the archive client until the installer has finished.
  if (config.isServerInstalling) {
    mainchainClients.clearPrunedClient();
    return;
  }

  if (!getBot().isReady) {
    mainchainClients.clearPrunedClient();
    return;
  }

  const serverApiClient = getServerApiClient();
  let prunedUrl: string;
  if (config.isServerInstalled && config.serverDetails.ipAddress) {
    if (!serverApiClient.canAccessServer) {
      mainchainClients.clearPrunedClient();
      return;
    }
    if (!(await serverApiClient.isGatewayReady())) {
      console.warn('[Mainchain] Configured server gateway is not ready for pruned RPC');
      mainchainClients.clearPrunedClient();
      return;
    }

    try {
      const sessionId = await serverApiClient.getAdminOperatorSessionId({ forceVerify: true });
      prunedUrl = serverApiClient.getGatewayWebsocketUrl('/substrate', sessionId);
    } catch (error) {
      console.warn(
        `[Mainchain] Failed to connect configured pruned client after ${Date.now() - connectStartedAt}ms`,
        error,
      );
      mainchainClients.clearPrunedClient();
      throw error;
    }
  } else {
    if (!getWalletKeys().canSign) {
      mainchainClients.clearPrunedClient();
      return;
    }
    const upstreamOperatorClient = getUpstreamOperatorClient();
    const operatorHost = await upstreamOperatorClient.resolveOperatorHost();
    if (!operatorHost) {
      mainchainClients.clearPrunedClient();
      return;
    }
    const sessionId = await upstreamOperatorClient.getMemberSessionId({
      forceVerify: true,
    });
    prunedUrl = upstreamOperatorClient.getWebsocketUrl('/substrate', sessionId);
  }

  void mainchainClients.setPrunedClient(prunedUrl).catch(error => {
    if (mainchainClients.prunedUrl === prunedUrl) {
      console.warn(
        `[Mainchain] Failed to connect configured pruned client after ${Date.now() - connectStartedAt}ms`,
        error,
      );
    }
  });
}
