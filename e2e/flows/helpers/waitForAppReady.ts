import { DriverClient } from '../../driver/client.ts';
import type { IE2EFlowRuntime } from '../types.ts';

export async function waitForAppReady(flow: IE2EFlowRuntime, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const reloadMarker = flow.getAppReloadMarker();
    try {
      await flow.command('app.waitForReady', { timeoutMs: deadline - Date.now() });
      return;
    } catch (error) {
      if (!DriverClient.isRetryableConnectionError(error)) throw error;
      await flow.waitForReload(reloadMarker, { timeoutMs: Math.max(1, deadline - Date.now()) });
    }
  }
  throw new Error('The account did not become ready after reloading.');
}
