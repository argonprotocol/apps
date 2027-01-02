#!/usr/bin/env tsx

import process from 'node:process';
import { resolveTestSessionCommandEnv } from '@argonprotocol/apps-core/__test__/startArgonTestNetwork.ts';
import { cleanDevDocker } from '../dev/cleanDocker.ts';
import { AppSession, type AppSessionOptions } from './AppSession.ts';
import { FlowSession } from './FlowSession.ts';
import { getFlow, listFlows } from './flows/index.ts';
import stabilizerBuyFlow, { stabilizerBuySessionOptions } from './flows/operations/App.flow.stabilizerBuyAndBid.ts';
import mnemonicRecoveryFlow from './flows/operations/App.flow.mnemonicRecovery.ts';

const DISCOVERED_FLOW_NAMES = listFlows().map(flow => flow.name);
const DEFAULT_FLOWS = DISCOVERED_FLOW_NAMES.filter(
  name => name !== 'App.flow.runManual' && name !== stabilizerBuyFlow.name && name !== mnemonicRecoveryFlow.name,
);
const DEFAULT_APP_PORT = 1420;
let shutdownRequested = false;
let shutdownExitCode = 130;

function parseNonEmptyCsv(value: string | undefined, fallback: string[]): string[] {
  if (!value) return fallback;
  const entries = value
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : fallback;
}

const ALL_FLOW_NAMES = DISCOVERED_FLOW_NAMES.join(', ');

async function main(): Promise<void> {
  const flowNames = parseNonEmptyCsv(process.env.E2E_FLOWS, DEFAULT_FLOWS);
  const sessionMode = AppSession.resolveMode(process.env.E2E_SESSION_MODE);
  const useTestNetwork = (process.env.E2E_USE_TEST_NETWORK ?? (sessionMode === 'stateful' ? '0' : '1')).trim() === '1';
  if (sessionMode === 'stateful' && useTestNetwork) {
    throw new Error('[E2E] E2E_SESSION_MODE=stateful requires E2E_USE_TEST_NETWORK=0.');
  }
  const flowDefaultSessionName = useTestNetwork
    ? flowNames.length === 1
      ? flowNames[0]
      : `flows-${flowNames.join('-')}`
    : undefined;
  const { sessionName, composeProjectName, appEnv } = resolveTestSessionCommandEnv({
    appPort: DEFAULT_APP_PORT,
    fallbackSessionName: flowDefaultSessionName,
  });

  let session: FlowSession | null = null;
  let closeSessionPromise: Promise<void> | undefined;
  const closeSession = (): Promise<void> => {
    closeSessionPromise ??= (async () => {
      try {
        await session?.close();
      } catch (error) {
        console.error('[E2E] Failed to close flow session cleanly', error);
      }
    })();
    return closeSessionPromise;
  };

  const cleanupTestNetworkArtifacts = async (): Promise<void> => {
    if (!useTestNetwork || sessionMode === 'stateful') return;
    try {
      await cleanDevDocker({ env: appEnv });
    } catch (error) {
      console.error(`[E2E] Failed to clean test network project "${composeProjectName}" on shutdown`, error);
    }
  };

  const onSignal = (signal: NodeJS.Signals, exitCode: number): void => {
    shutdownRequested = true;
    shutdownExitCode = exitCode;
    console.warn(`[E2E] Received ${signal}. Shutting down flow session...`);
    void closeSession().finally(async () => {
      if (!session) {
        await cleanupTestNetworkArtifacts();
      }
      process.exit(exitCode);
    });
  };

  const sigintHandler = (): void => onSignal('SIGINT', 130);
  const sigtermHandler = (): void => onSignal('SIGTERM', 143);

  process.once('SIGINT', sigintHandler);
  process.once('SIGTERM', sigtermHandler);

  for (const name of flowNames) {
    if (!getFlow(name)) {
      throw new Error(`Unknown flow '${name}'. Available flows: ${ALL_FLOW_NAMES}`);
    }
  }

  const sessionOptions: AppSessionOptions = { useTestNetwork, sessionName, sessionMode };
  if (flowNames.includes(stabilizerBuyFlow.name)) {
    if (flowNames.length !== 1 || !useTestNetwork)
      throw new Error('Run the Stabilizer buy-and-bid flow alone on an isolated test network.');
    Object.assign(sessionOptions, stabilizerBuySessionOptions);
  }
  if (flowNames.includes(mnemonicRecoveryFlow.name)) {
    if (flowNames.length !== 1 || !useTestNetwork) {
      throw new Error('Run mnemonic recovery alone on an isolated test network.');
    }
    sessionOptions.autoEnableOperations = false;
  }
  session = await FlowSession.start(sessionOptions);

  try {
    for (const name of flowNames) {
      if (shutdownRequested) break;
      const startedAt = Date.now();
      console.log(`[E2E] Running flow '${name}'`);
      try {
        await session.run(name);
      } catch (error) {
        if (shutdownRequested && isDriverDisconnectError(error)) {
          console.warn(`[E2E] Flow '${name}' interrupted during shutdown.`);
          break;
        }
        if (isDriverDisconnectError(error)) {
          throw new Error(
            `[E2E] Driver disconnected while running flow '${name}'. App or backend likely stopped unexpectedly.`,
          );
        }
        throw error;
      }
      const elapsedMs = Date.now() - startedAt;
      console.log(`[E2E] Flow '${name}' passed in ${(elapsedMs / 1000).toFixed(1)}s`);
    }
  } finally {
    process.off('SIGINT', sigintHandler);
    process.off('SIGTERM', sigtermHandler);
    await closeSession();
  }
}

void main().catch(error => {
  if (shutdownRequested && isDriverDisconnectError(error)) {
    console.warn('[E2E] Driver disconnected during shutdown; exiting cleanly.');
    process.exit(shutdownExitCode);
  }
  console.error(error);
  process.exit(1);
});

function isDriverDisconnectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes('driver not connected') ||
    message.includes('driver client closed') ||
    message.includes('driver socket closed') ||
    message.includes('app is not connected to the driver')
  );
}
