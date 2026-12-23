import './helpers/mocks.ts';
import { afterEach, expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createPinia, setActivePinia } from 'pinia';
import { Config } from '../lib/Config.ts';
import { Servers } from '../lib/Servers.ts';
import Restarter from '../lib/Restarter.ts';
import { AdvancedRestartOption } from '../interfaces/IAdvancedRestartOption.ts';
import { ServerMaintenance } from '../lib/ServerMaintenance.ts';
import { Bot } from '../lib/Bot.ts';
import { ServerApiClient } from '../lib/ServerApiClient.ts';
import { ServerAuthClient, RequestStatusError } from '../lib/ServerAuthClient.ts';
import { ServerAdmin } from '../lib/ServerAdmin.ts';
import { resetInstaller } from '../lib/Installer.ts';
import { SSH } from '../lib/SSH.ts';
import { SSHConnection } from '../lib/SSHConnection.ts';
import { ServerType } from '../interfaces/IConfig.ts';
import { createTestDb } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';
import * as configStore from '../stores/config.ts';
import * as startupStore from '../stores/startup.ts';
import * as walletStore from '../stores/wallets.ts';
import { setDbPromise } from '../stores/helpers/dbPromise.ts';
import AdvancedRestart from '../overlays/troubleshooting/AdvancedRestart.vue';
import ServerMaintenancePanel from '../components/ServerMaintenancePanel.vue';
import * as tauriApi from '../lib/tauriApi.ts';
import {
  BlockWatch,
  Mining,
  NetworkConfig,
  createTypedEventEmitter,
  getSecurityUpdateStatus,
  type ArgonClient,
  type ArgonCurrentQueryClient,
  type IBotState,
  type MainchainClients,
  type ServerMaintenanceStatus,
  type SecurityUpdates,
} from '@argonprotocol/apps-core';
import type { BotWsClient } from '../lib/BotWsClient.ts';

const healthy: ServerMaintenanceStatus = {
  osName: 'Ubuntu 24.04 LTS',
  support: 'supported',
  standardSupportEndsAt: '2029-05-31',
  generatedAt: '2026-11-30T09:00:00Z',
  rebootRequired: false,
  updates: {
    _schema_version: 'v1',
    result: 'success',
    data: {
      attributes: {
        unattended_upgrades_running: true,
        unattended_upgrades_last_run: '2026-11-30T08:55:00Z',
        unattended_upgrades_disabled_reason: null,
      },
    },
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  resetInstaller();
});

it('uses the native instant for a timezone-less Pro check and preserves facts when that instant is unavailable', async () => {
  const { db, config, manager, inputs, reportRequest, connection } = await automaticRebootFixture();
  vi.stubEnv('TZ', 'America/New_York');
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
  inputs.report = structuredClone(healthy);
  // A host in Berlin reports 08:00 without an offset; that instant is 07:00 UTC, 02:00 in New York.
  inputs.report.updates!.data.attributes.unattended_upgrades_last_run = '2026-11-30T08:00:00';
  let stampAvailable = true;
  const read = vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async command => {
    if (command.startsWith('sudo -n bash -c')) return [JSON.stringify({ state: 'idle', packages: [] }), 0];
    if (!stampAvailable) throw new Error('SSH unavailable');
    return [String(Date.parse('2026-11-30T07:00:00Z') / 1000), 0];
  });
  vi.spyOn(configStore, 'getConfig').mockReturnValue(config);
  vi.spyOn(startupStore, 'getServers').mockReturnValue(manager);
  vi.spyOn(startupStore, 'getServerMaintenance').mockReturnValue(manager.maintenance);
  try {
    await manager.maintenance.refresh();
    expect(manager.maintenance.updates?.unattended_upgrades_last_run).toBe('2026-11-30T07:00:00.000Z');
    const html = await renderToString(Vue.h(ServerMaintenancePanel));
    expect(html).toContain('Last checked 5 hours ago');
    expect(html).not.toContain('server time');

    stampAvailable = false;
    await manager.maintenance.refresh();
    expect(manager.maintenance.updates?.unattended_upgrades_last_run).toBeNull();
    expect(manager.maintenance.updates?.unattended_upgrades_running).toBe(true);
    expect(manager.maintenance.status?.standardSupportEndsAt).toBe('2029-05-31');
    expect(manager.maintenance.error).toBe('');

    reportRequest.mockResolvedValueOnce(healthy);
    read.mockClear();
    await manager.maintenance.refresh();
    expect(manager.maintenance.updates?.unattended_upgrades_last_run).toBe('2026-11-30T08:55:00Z');
    expect(read.mock.calls.some(([command]) => command.startsWith('stat -c'))).toBe(false);
    const disabled = structuredClone(healthy);
    disabled.updates!.data.attributes.unattended_upgrades_running = false;
    reportRequest.mockResolvedValueOnce(disabled);
    await manager.maintenance.refresh();
    const disabledHtml = await renderToString(Vue.h(ServerMaintenancePanel));
    expect(disabledHtml).toContain('Automatic updates disabled');
    expect(disabledHtml).toContain('Last checked');
  } finally {
    await db.close();
  }
});

it('automatically reboots a ready server once, confirms recovery, and preserves an ambiguous failure for manual retry', async () => {
  const { db, manager, context, inputs, client, reportRequest, connection, backup, commands } =
    await automaticRebootFixture();
  let boot = 'boot-one';
  let ready = false;
  let confirmNextReboot = false;
  vi.spyOn(client, 'isGatewayReady').mockImplementation(async () => ready);
  vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async (command, _timeout, retries) => {
    if (command.startsWith('sudo -n bash -c')) return [JSON.stringify({ state: 'idle', packages: [] }), 0];
    if (command.startsWith('sudo -n systemctl show argon-security-updates.service'))
      return ['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4];
    if (command === 'cat /proc/sys/kernel/random/boot_id') return [boot, 0];
    if (command === "awk '/^btime / {print $2}' /proc/stat") return [String(Math.floor(Date.now() / 1000)), 0];
    if (command === 'test -f /run/reboot-required') return ['', inputs.hostRebootRequired ? 0 : 1];
    if (command === 'sudo systemctl --check-inhibitors=yes reboot') {
      commands.push(command);
      expect(retries).toBe(0);
      if (confirmNextReboot) boot = 'boot-three';
      throw new Error('SSH disconnected after submission');
    }
    if (command.endsWith('server_status.sh')) return ['', 0];
    throw new Error(command);
  });
  try {
    const reboot = manager.rebootIfRequired(context);
    await manager.rebootIfRequired(context);
    await vi.waitFor(() => expect(commands).toHaveLength(1));
    expect(backup).toHaveBeenCalledTimes(1);
    expect(manager.isRestarting).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.isRestarting).toBe(true);
    boot = 'boot-two';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.isRestarting).toBe(true);
    ready = true;
    reportRequest.mockRejectedValueOnce(new Error('Report service reconnecting'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.isRestarting).toBe(true);
    expect(manager.maintenance.status?.osName).toBe(healthy.osName);
    expect(manager.maintenance.rebootRequired).toBeUndefined();

    // The old file can still be served while the host's reporting timer catches up.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.isRestarting).toBe(true);
    expect(manager.maintenance.rebootRequired).toBeUndefined();
    inputs.report = { ...inputs.report, rebootRequired: false, generatedAt: new Date().toISOString() };
    await vi.advanceTimersByTimeAsync(5_000);
    await reboot;
    expect(manager.isRestarting).toBe(false);
    expect(manager.automaticRebootError).toBe('');
    expect(manager.maintenance.rebootRequired).toBe(false);
    expect(manager.maintenance.error).toBe('');

    // A delayed pre-reboot response cannot restore the obsolete requirement.
    reportRequest.mockResolvedValueOnce({ ...inputs.report, rebootRequired: true, generatedAt: healthy.generatedAt });
    await manager.maintenance.refresh();
    expect(manager.maintenance.rebootRequired).toBe(false);
    await manager.rebootIfRequired(context);
    expect(commands).toHaveLength(1);

    // A newly observed false report allows a later, distinct update cycle.
    inputs.report.rebootRequired = false;
    await manager.rebootIfRequired(context);
    inputs.report.rebootRequired = true;
    const unconfirmed = manager.rebootIfRequired(context);
    await vi.waitFor(() => expect(commands).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await unconfirmed;
    expect(manager.isRestarting).toBe(false);
    expect(manager.automaticRebootError).toContain('retrying Reboot Server');
    await manager.maintenance.refresh();
    await manager.rebootIfRequired(context);
    expect(commands).toHaveLength(2);
    expect(manager.automaticRebootError).toContain('retrying Reboot Server');

    confirmNextReboot = true;
    inputs.report.generatedAt = new Date(Date.now() + 5_000).toISOString();
    const manualRetry = manager.restartHost();
    await vi.waitFor(() => expect(commands).toHaveLength(3));
    await vi.advanceTimersByTimeAsync(5_000);
    await manualRetry;
    expect(manager.isRestarting).toBe(false);
    expect(manager.automaticRebootError).toBe('');
  } finally {
    await db.close();
  }
});

it('recovers a single native update across SSH loss, bounded observation failure, and reopening without permitting a VM reboot', async () => {
  const {
    db,
    config,
    walletKeys,
    manager: original,
    client,
    reportRequest,
    connection,
    commandRequest,
  } = await automaticRebootFixture();
  config.serverDetails = { ...config.serverDetails, type: ServerType.LocalComputer, localVmId: 'synthetic-vm' };
  const manager = Vue.reactive(original) as Servers;
  vi.spyOn(configStore, 'getConfig').mockReturnValue(config);
  vi.spyOn(startupStore, 'getServers').mockReturnValue(manager);
  vi.spyOn(startupStore, 'getServerMaintenance').mockReturnValue(manager.maintenance);
  let job: SecurityUpdates = { state: 'idle', packages: [] };
  const journal: SecurityUpdates[] = [];
  let launched = 0;
  let unavailable = false;
  let requestReachesHost = true;
  let finishDockerRestart: (() => void) | undefined;
  reportRequest.mockImplementation(async () => {
    if (unavailable) throw new Error('HTTP report reconnecting');
    let unit = 'LoadState=not-found';
    if (job.invocation) {
      const subState = job.state === 'installing' ? 'running' : 'exited';
      unit = `LoadState=loaded\nActiveState=active\nSubState=${subState}\nInvocationID=${job.invocation}`;
    }
    return {
      ...structuredClone(healthy),
      generatedAt: new Date().toISOString(),
      securityUpdates: getSecurityUpdateStatus({
        unit,
        journal: [...journal, job]
          .reverse()
          .map(entry => 'ARGON_SECURITY_UPDATES ' + JSON.stringify(entry))
          .join('\n'),
      }),
    };
  });
  const native = vi.spyOn(tauriApi, 'invokeWithTimeout');
  commandRequest.mockImplementation(async (command, _timeout, retries) => {
    if (command.startsWith('sudo -n bash -c')) {
      expect(retries).toBe(0);
      if (requestReachesHost) {
        launched += 1;
        job = { state: 'installing', invocation: `job-${launched}`, packages: [] };
      }
      throw new Error('SSH disconnected during submission');
    }
    if (command.startsWith('sudo -n systemctl show argon-security-updates.service')) {
      if (unavailable) throw new Error('SSH temporarily unavailable');
      if (job.state === 'completed') return ['LoadState=loaded\nActiveState=active\nSubState=exited', 0];
      return ['LoadState=loaded\nActiveState=active\nSubState=running', 0];
    }
    if (command.includes('docker compose restart')) {
      await new Promise<void>(resolve => {
        finishDockerRestart = resolve;
      });
      return ['', 0];
    }
    if (command.includes('docker compose up')) return ['', 0];
    throw new Error('Unexpected native command');
  });
  let visible = '';
  const stop = Vue.watchEffect(() => {
    if (manager.maintenance.securityUpdatesError) visible = 'retry';
    else if (manager.maintenance.isUpdatingSecurity) visible = 'updating';
    else visible = manager.maintenance.securityUpdates?.state ?? 'idle';
  });
  try {
    await manager.checkSecurityUpdates();
    await Vue.nextTick();
    expect(launched).toBe(1);
    expect(visible).toBe('updating');
    expect(manager.isRunning).toBe(false);
    await expect(manager.restartHost()).rejects.toThrow('security updates');
    expect(manager.isRestarting).toBe(false);
    expect(native).not.toHaveBeenCalled();
    const restarter = new Restarter(Promise.resolve(db), config);
    await expect(restarter.run(new Set([AdvancedRestartOption.RestartDockers]), manager)).rejects.toThrow(
      'security updates',
    );
    expect(manager.isRunning).toBe(false);

    unavailable = true;
    await vi.advanceTimersByTimeAsync(9_000);
    await Vue.nextTick();
    expect(visible).toBe('retry');
    expect(manager.maintenance.isUpdatingSecurity).toBe(false);
    expect(launched).toBe(1);
    await expect(manager.restartHost()).rejects.toThrow('SSH temporarily unavailable');
    expect(native).not.toHaveBeenCalled();

    unavailable = false;
    job = {
      state: 'completed',
      invocation: 'job-1',
      checkedAt: new Date().toISOString(),
      packages: [{ name: 'example-lib', before: '1.1-1', after: '1.1-2' }],
    };
    await manager.maintenance.refresh();
    await Vue.nextTick();
    expect(visible).toBe('completed');
    expect(manager.maintenance.securityUpdates?.packages).toEqual(job.packages);
    expect(manager.maintenance.lastSecurityCheck).toBe(job.checkedAt);
    const html = await renderToString(Vue.h(ServerMaintenancePanel));
    expect(html).toContain('example-lib');
    expect(html).toContain('1.1-1 → 1.1-2');
    const successfulCheck = job.checkedAt;
    journal.push(job);
    job = { state: 'installing', invocation: 'job-2', packages: [] };
    await manager.maintenance.refresh();
    expect(manager.maintenance.lastSecurityCheck).toBe(successfulCheck);
    job = {
      state: 'failed',
      invocation: 'job-2',
      checkedAt: successfulCheck,
      packages: [],
      error: 'Package refresh failed',
    };
    await manager.maintenance.refresh();
    expect(manager.maintenance.lastSecurityCheck).toBe(successfulCheck);
    job = {
      state: 'completed',
      invocation: 'job-1',
      checkedAt: successfulCheck,
      packages: [{ name: 'example-lib', before: '1.1-1', after: '1.1-2' }],
    };
    await manager.maintenance.refresh();

    const dockerRestart = restarter.run(new Set([AdvancedRestartOption.RestartDockers]), manager);
    await vi.waitFor(() => expect(finishDockerRestart).toBeDefined());
    expect(manager.isRunning).toBe(true);
    await expect(manager.checkSecurityUpdates()).rejects.toThrow('current server operation');
    finishDockerRestart!();
    await dockerRestart;
    expect(manager.isRunning).toBe(false);

    // A request that never reached the host cannot reuse an old successful invocation as its result.
    requestReachesHost = false;
    const missingSubmission = expect(manager.checkSecurityUpdates()).rejects.toThrow(
      'Could not confirm a new update check',
    );
    await vi.advanceTimersByTimeAsync(95_000);
    await missingSubmission;
    expect(launched).toBe(1);
    expect(manager.maintenance.securityUpdates?.packages).toEqual(job.packages);

    job = {
      state: 'failed',
      invocation: 'job-2',
      checkedAt: successfulCheck,
      packages: [],
      error: 'Package refresh failed',
    };
    manager.maintenance.clear();
    resetInstaller();
    const reopened = new Servers(config, walletKeys, client);
    await reopened.maintenance.refresh();
    await vi.waitFor(() => expect(reopened.maintenance.securityUpdates?.state).toBe('failed'));
    expect(reopened.maintenance.securityUpdates?.packages).toEqual(job.packages);
    expect(reopened.maintenance.lastSecurityCheck).toBe(job.checkedAt);
    expect(launched).toBe(1);
    reopened.maintenance.clear();
  } finally {
    stop();
    manager.maintenance.clear();
    await db.close();
  }
});

it('requires update-report support and preserves known results after collector failure or stale publication', async () => {
  const { db, manager: original, commandRequest, reportRequest } = await automaticRebootFixture();
  const manager = Vue.reactive(original) as Servers;
  let visible = '';
  const stop = Vue.watchEffect(() => {
    visible = manager.maintenance.securityUpdatesError
      ? 'retry'
      : (manager.maintenance.securityUpdates?.state ?? 'idle');
  });
  try {
    await expect(manager.checkSecurityUpdates()).rejects.toThrow('Update the server installation');
    expect(commandRequest).not.toHaveBeenCalled();

    const known: ServerMaintenanceStatus = {
      ...healthy,
      generatedAt: new Date().toISOString(),
      securityUpdates: {
        state: 'installing',
        invocation: 'check-one',
        checkedAt: '2026-11-30T10:00:00Z',
        packages: [],
      },
    };
    reportRequest.mockResolvedValue(known);
    await manager.maintenance.refresh();
    await Vue.nextTick();
    expect(visible).toBe('installing');

    const collectorFailure = {
      ...known,
      securityUpdates: undefined,
      securityUpdatesError: 'Could not read security update results. Retry Report.',
    };
    reportRequest.mockImplementation(async () => structuredClone(collectorFailure));
    await manager.maintenance.refresh();
    await Vue.nextTick();
    expect(visible).toBe('retry');
    expect(manager.maintenance.securityUpdates).toEqual(known.securityUpdates);
    expect(manager.maintenance.status?.osName).toBe(known.osName);
    expect(manager.maintenance.lastSecurityCheck).toBe(known.securityUpdates?.checkedAt);
    await expect(manager.checkSecurityUpdates()).rejects.toThrow('Retry Report');
    expect(commandRequest).not.toHaveBeenCalled();

    reportRequest.mockResolvedValue({ ...known, generatedAt: new Date(Date.now() - 31 * 60_000).toISOString() });
    await manager.maintenance.refresh();
    expect(manager.maintenance.isUpdatingSecurity).toBe(false);
    expect(manager.maintenance.securityUpdatesError).toContain('out of date');
    reportRequest.mockClear();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(reportRequest).not.toHaveBeenCalled();

    reportRequest.mockResolvedValue({
      ...known,
      generatedAt: new Date().toISOString(),
      securityUpdates: { ...known.securityUpdates!, state: 'completed' },
    });
    await manager.maintenance.refresh();
    await Vue.nextTick();
    expect(visible).toBe('completed');
    expect(manager.maintenance.securityUpdatesError).toBe('');
  } finally {
    stop();
    manager.maintenance.clear();
    await db.close();
  }
});

it('does not submit an update after the selected server changes during its report read', async () => {
  const { db, config, manager, commandRequest, reportRequest } = await automaticRebootFixture();
  reportRequest.mockImplementationOnce(async () => {
    config.serverDetails = { ...config.serverDetails, ipAddress: '203.0.113.20' };
    return { ...healthy, securityUpdates: { state: 'idle', packages: [] } };
  });
  try {
    await manager.checkSecurityUpdates();
    expect(commandRequest).not.toHaveBeenCalled();
    expect(manager.isRunning).toBe(false);
    expect(manager.maintenance.securityUpdates).toBeUndefined();
  } finally {
    manager.maintenance.clear();
    await db.close();
  }
});

it('requires fresh host and bot facts on the own node and defers when backup reaches the protected auction hour', async () => {
  const { db, config, walletKeys, manager, context, inputs, client, reportRequest, backup, commands } =
    await automaticRebootFixture();
  const now = Date.now();
  try {
    // The nominal frame end is two hours away, but VRF closing starts an hour earlier.
    inputs.remainingTicks = 120;
    await manager.rebootIfRequired(context);
    expect(backup).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    inputs.remainingTicks = 180;

    await manager.maintenance.refresh();
    expect(manager.maintenance.status?.rebootRequired).toBe(true);
    reportRequest.mockRejectedValueOnce(new Error('Host offline'));
    await manager.rebootIfRequired(context);
    expect(manager.maintenance.status?.rebootRequired).toBe(true);
    expect(backup).not.toHaveBeenCalled();

    inputs.report.generatedAt = new Date(now - 31 * 60_000).toISOString();
    await manager.rebootIfRequired(context);
    expect(backup).not.toHaveBeenCalled();
    inputs.report.generatedAt = new Date(now).toISOString();

    // Cached Ready is not authority for the bot's current pending transaction.
    inputs.state.isBidInProgress = true;
    await manager.rebootIfRequired(context);
    delete inputs.state.isBidInProgress;
    await manager.rebootIfRequired(context);
    expect(backup).not.toHaveBeenCalled();
    inputs.state.isBidInProgress = false;
    inputs.state.currentTick -= 10;
    await manager.rebootIfRequired(context);
    expect(backup).not.toHaveBeenCalled();
    inputs.state.currentTick += 10;

    inputs.nodeAddress = 'wss://upstream.example/substrate';
    await manager.rebootIfRequired(context);
    expect(backup).not.toHaveBeenCalled();
    inputs.nodeAddress = client.getGatewayWebsocketUrl('/substrate', 'synthetic-session');

    // A superseded report cannot authorize a reboot against another server identity.
    const details = config.serverDetails;
    reportRequest.mockImplementationOnce(async () => {
      config.serverDetails = { ...details, ipAddress: '203.0.113.20' };
      return inputs.report;
    });
    await manager.rebootIfRequired(context);
    expect(backup).not.toHaveBeenCalled();
    config.serverDetails = details;

    // Initially safe, then the backup consumes the final minute before the cutoff.
    inputs.remainingTicks = 121;
    backup.mockImplementationOnce(async () => {
      vi.setSystemTime(now + 60_000);
      return '/synthetic/backup.tar.gz';
    });
    await manager.rebootIfRequired(context);
    expect(backup).toHaveBeenCalledTimes(1);
    expect(commands).toEqual([]);
    expect(manager.isRestarting).toBe(false);
    expect(manager.automaticRebootError).toBe('');

    // SQLite bots keep running during backup and can begin a bid in the same frame.
    vi.setSystemTime(now);
    inputs.remainingTicks = 180;
    backup.mockImplementationOnce(async () => {
      inputs.state.isBidInProgress = true;
      return '/synthetic/backup.tar.gz';
    });
    const pendingDuringBackup = manager.rebootIfRequired(context);
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(5_000);
    await pendingDuringBackup;
    expect(backup).toHaveBeenCalledTimes(2);
    expect(commands).toEqual([]);
    expect(manager.isRestarting).toBe(false);
    inputs.state.isBidInProgress = false;

    // An unchanged client/frame does not make a frozen node's last header fresh.
    backup.mockImplementationOnce(async () => {
      vi.setSystemTime(now + 3 * 60_000);
      inputs.state.currentTick = Date.now() / NetworkConfig.tickMillis;
      return '/synthetic/backup.tar.gz';
    });
    const staleDuringBackup = manager.rebootIfRequired(context);
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(3));
    await vi.advanceTimersByTimeAsync(5_000);
    await staleDuringBackup;
    expect(backup).toHaveBeenCalledTimes(3);
    expect(commands).toEqual([]);
    expect(manager.isRestarting).toBe(false);

    // After an app restart, the persisted report may predate the host's completed reboot.
    vi.setSystemTime(now);
    inputs.state.currentTick = now / NetworkConfig.tickMillis;
    inputs.hostRebootRequired = false;
    await config.save();
    const reopenedConfig = new Config(Promise.resolve(db));
    await reopenedConfig.load();
    const reopenedClient = new ServerApiClient(
      () => reopenedConfig.serverDetails,
      new ServerAuthClient(() => walletKeys),
      walletKeys,
    );
    vi.spyOn(reopenedClient, 'getMaintenanceStatus').mockImplementation(async () => inputs.report);
    vi.spyOn(reopenedClient, 'isGatewayReady').mockResolvedValue(true);
    resetInstaller();
    const reopenedManager = new Servers(reopenedConfig, walletKeys, reopenedClient);
    const alreadyRebooted = reopenedManager.rebootIfRequired(context);
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(4));
    await vi.advanceTimersByTimeAsync(5_000);
    await alreadyRebooted;
    expect(reopenedManager.maintenance.status?.rebootRequired).toBe(true);
    expect(commands).toEqual([]);
    expect(reopenedManager.isRestarting).toBe(false);

    // A deferred submission has not consumed the attempt; another safe focus can proceed.
    vi.setSystemTime(now);
    inputs.state.currentTick = now / NetworkConfig.tickMillis;
    inputs.hostRebootRequired = true;
    inputs.remainingTicks = 180;
    const deferredReboot = reopenedManager.rebootIfRequired(context);
    await vi.waitFor(() => expect(commands).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5_000);
    await deferredReboot;
    expect(backup).toHaveBeenCalledTimes(5);
    expect(commands).toHaveLength(1);
    expect(reopenedManager.isRestarting).toBe(false);
  } finally {
    await db.close();
  }
});

it('keeps a confirmed reboot separate from an unavailable report and recovers without another reboot', async () => {
  const {
    db,
    config,
    manager: serverManager,
    inputs,
    reportRequest,
    connection,
    commands,
    commandRequest,
  } = await automaticRebootFixture();
  const manager = Vue.reactive(serverManager) as Servers;
  vi.spyOn(configStore, 'getConfig').mockReturnValue(config);
  vi.spyOn(startupStore, 'getServers').mockReturnValue(manager);
  vi.spyOn(startupStore, 'getServerMaintenance').mockReturnValue(manager.maintenance);
  const runCommand = commandRequest.getMockImplementation()!;
  let canReadBootTime = false;
  let observedStatus = '';
  const stop = Vue.watchEffect(() => {
    if (manager.isRestarting) observedStatus = 'rebooting';
    else if (manager.maintenance.rebootRequired === undefined) observedStatus = 'unknown';
    else observedStatus = manager.maintenance.rebootRequired ? 'required' : 'current';
  });
  commandRequest.mockImplementation(async (...args) => {
    if (args[0] === "awk '/^btime / {print $2}' /proc/stat" && !canReadBootTime) return ['Unavailable', 1];
    return await runCommand(...args);
  });
  try {
    await manager.maintenance.refresh();
    await Vue.nextTick();
    expect(observedStatus).toBe('required');
    const known = manager.maintenance.status;
    let finishOldRead!: () => void;
    reportRequest.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishOldRead = () => resolve({ ...inputs.report });
        }),
    );
    const oldRead = manager.maintenance.refresh();
    const reboot = manager.restartHost();
    await vi.waitFor(() => expect(commands).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(observedStatus).toBe('rebooting');
    const duringReboot = await renderToString(Vue.h(ServerMaintenancePanel));
    expect(duringReboot).toContain('Rebooting');
    expect(duringReboot).not.toContain('Troubleshoot');
    expect(duringReboot).not.toContain('Reboot needed');
    await vi.advanceTimersByTimeAsync(25_000);
    await reboot;
    finishOldRead();
    await oldRead;
    expect(manager.isRestarting).toBe(false);
    expect(manager.automaticRebootError).toBe('');
    expect(manager.maintenance.status).toBe(known);
    expect(manager.maintenance.rebootRequired).toBeUndefined();
    expect(observedStatus).toBe('unknown');
    expect(manager.maintenance.error).toContain('Server options');
    const unavailable = await renderToString(Vue.h(ServerMaintenancePanel));
    expect(unavailable).toContain('May 31, 2029');
    expect(unavailable).toContain('Last checked');
    expect(unavailable).not.toContain('Reboot needed');
    expect(unavailable).not.toContain('No reboot needed');

    canReadBootTime = true;
    inputs.report = { ...inputs.report, rebootRequired: false, generatedAt: new Date().toISOString() };
    await manager.maintenance.refresh();
    await Vue.nextTick();
    expect(observedStatus).toBe('current');
    expect(manager.maintenance.rebootRequired).toBe(false);
    expect(manager.maintenance.error).toBe('');
    expect(commands).toHaveLength(1);
  } finally {
    stop();
    await db.close();
  }
});

it('offers reboot after restarting Docker without enabling maintenance, including local VMs', async () => {
  const db = await createTestDb();
  const config = Vue.reactive(new Config(Promise.resolve(db))) as Config;
  await config.load();
  config.serverDetails = { ipAddress: '203.0.113.10', sshUser: 'root', type: ServerType.CustomServer, workDir: '~' };
  config.isServerInstalled = true;
  config.experimental = {};
  const { walletKeys } = createTestWallet('//Alice');
  const client = new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys);
  const manager = Vue.reactive(new Servers(config, walletKeys, client)) as Servers;
  const bot = Vue.reactive(new Bot(config, Promise.resolve(db), client));
  vi.spyOn(configStore, 'getConfig').mockReturnValue(config);
  vi.spyOn(walletStore, 'getWalletKeys').mockReturnValue(walletKeys);
  vi.spyOn(startupStore, 'getInstaller').mockReturnValue(manager.installer);
  vi.spyOn(startupStore, 'getServers').mockReturnValue(manager);
  vi.spyOn(startupStore, 'getServerMaintenance').mockReturnValue(manager.maintenance);
  vi.spyOn(startupStore, 'getBot').mockReturnValue(bot);
  setDbPromise(Promise.resolve(db));

  try {
    const cloud = await renderToString(Vue.h(AdvancedRestart));
    const rebootRow = cloud.match(/<li\b[^>]*>(?:(?!<\/li>)[\s\S])*Reboot Server[\s\S]*?<\/li>/)?.[0];
    expect(rebootRow).toBeDefined();
    expect(rebootRow).not.toContain('pointer-events-none');
    expect(cloud.indexOf('Reboot Server')).toBeGreaterThan(cloud.indexOf('Restart Dockers on Mining Machine'));
    expect(cloud.indexOf('Reboot Server')).toBeLessThan(cloud.indexOf('Resync Bidding Data on Mining Machine'));

    config.serverDetails = { ...config.serverDetails, type: ServerType.LocalComputer };
    const local = await renderToString(Vue.h(AdvancedRestart));
    const localRebootRow = local.match(/<li\b[^>]*>(?:(?!<\/li>)[\s\S])*Reboot Server[\s\S]*?<\/li>/)?.[0];
    expect(localRebootRow).toBeDefined();
    expect(localRebootRow).not.toContain('pointer-events-none');
    expect(localRebootRow).toContain('restarts the local VM');
  } finally {
    setDbPromise(undefined);
    await db.close();
  }
});

it('shows the host support deadline when the installed router predates maintenance reporting', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.experimental = { serverMaintenance: true };
  config.serverDetails = { ipAddress: '203.0.113.10', sshUser: 'root', type: ServerType.CustomServer, workDir: '~' };
  config.isServerInstalled = true;
  const { walletKeys } = createTestWallet('//Alice');
  const auth = new ServerAuthClient(() => walletKeys);
  vi.spyOn(auth, 'getAdminOperatorSessionId').mockResolvedValue('admin-session');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('Cannot GET /server-maintenance', { status: 404 }));
  const client = new ServerApiClient(() => config.serverDetails, auth, walletKeys);
  const connection = new SSHConnection(config.serverDetails, walletKeys);
  vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(connection);
  vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async command => {
    if (command === 'cat /etc/os-release') return ['ID=ubuntu\nPRETTY_NAME="Ubuntu 25.04"\nVERSION_CODENAME=plucky', 0];
    if (command === 'cat /usr/share/distro-info/ubuntu.csv') return ['series,eol,eol-server\nplucky,2026-01-15,', 0];
    if (command === 'test -f /run/reboot-required') return ['', 1];
    if (command === 'date -u +%Y-%m-%dT%H:%M:%SZ') return [new Date().toISOString(), 0];
    throw new Error(command);
  });
  try {
    const maintenance = new ServerMaintenance(config, client);
    await maintenance.refresh();
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      'https://203.0.113.10/server-maintenance?sessionId=admin-session',
    ]);
    expect(maintenance.status).toMatchObject({
      osName: 'Ubuntu 25.04',
      support: 'ended',
      standardSupportEndsAt: '2026-01-15',
      updates: null,
      rebootRequired: false,
    });
    expect(maintenance.requiresReplacement).toBe(true);
  } finally {
    await db.close();
  }
});

it('preserves the current host’s known status until a fresh report arrives', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.experimental = { serverMaintenance: true };
  config.serverDetails = {
    ipAddress: '203.0.113.10',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  };
  config.isServerInstalled = true;
  const { walletKeys } = createTestWallet('//Alice');
  const auth = new ServerAuthClient(() => walletKeys);
  vi.spyOn(auth, 'getAdminOperatorSessionId').mockResolvedValue('admin-session');
  const client = new ServerApiClient(() => config.serverDetails, auth, walletKeys);
  const read = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ ...healthy, generatedAt: new Date().toISOString() }));
  const manager = new Servers(config, walletKeys, client);
  const maintenance = manager.maintenance;
  vi.spyOn(configStore, 'getConfig').mockReturnValue(config);
  vi.spyOn(startupStore, 'getServers').mockReturnValue(manager);
  vi.spyOn(startupStore, 'getServerMaintenance').mockReturnValue(maintenance);
  try {
    await maintenance.refresh();
    expect(maintenance.status?.osName).toBe('Ubuntu 24.04 LTS');
    expect(maintenance.updates?.unattended_upgrades_last_run).toBe('2026-11-30T08:55:00Z');
    expect(maintenance.requiresReplacement).toBe(false);
    const known = maintenance.status;
    read.mockRejectedValueOnce(new Error('Old router has no maintenance endpoint'));
    await maintenance.refresh();
    expect(maintenance.status).toBe(known);
    expect(maintenance.error).toContain('Server options');
    expect(maintenance.requiresReplacement).toBe(false);

    read.mockResolvedValueOnce(Response.json({ ...healthy, generatedAt: new Date().toISOString(), updates: null }));
    await maintenance.refresh();
    expect(maintenance.updates?.unattended_upgrades_running).toBe(true);
    expect(maintenance.error).toContain('Ubuntu update status is unavailable');
    read.mockResolvedValueOnce(
      Response.json({ ...healthy, generatedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() }),
    );
    await maintenance.refresh();
    expect(maintenance.isStale).toBe(true);
    expect(maintenance.requiresReplacement).toBe(false);
    await maintenance.refresh();
    expect(maintenance.requiresReplacement).toBe(false);

    read.mockRejectedValueOnce(new Error('Server unavailable'));
    await maintenance.refresh();
    expect(maintenance.requiresReplacement).toBe(false);
    config.serverDetails = { ...config.serverDetails, type: ServerType.LocalComputer };
    maintenance.clear();
    await maintenance.refresh();
    expect(maintenance.status?.osName).toBe(healthy.osName);
    expect(maintenance.requiresReplacement).toBe(false);
    expect(maintenance.error).toBe('');

    read.mockResolvedValueOnce(
      Response.json({
        ...healthy,
        osName: 'Ubuntu 25.10',
        support: 'ended',
        generatedAt: new Date().toISOString(),
      }),
    );
    config.experimental = {};
    await maintenance.refresh();
    expect(maintenance.status?.osName).toBe('Ubuntu 25.10');
    expect(maintenance.requiresReplacement).toBe(true);
    const unsupported = await renderToString(Vue.h(ServerMaintenancePanel));
    expect(unsupported).not.toContain('role="alert"');
    expect(unsupported).toContain('Support ended');
    expect(unsupported).not.toContain('Prepare a replacement server');
    expect(unsupported).not.toContain('Replace Server');
    config.experimental = { serverMaintenance: true };
    expect(await renderToString(Vue.h(ServerMaintenancePanel))).toContain('Replace Server');
    config.experimental = {};

    read.mockResolvedValueOnce(Response.json({ ...healthy, rebootRequired: true }));
    await maintenance.refresh();
    expect(maintenance.requiresReplacement).toBe(false);
    expect(await renderToString(Vue.h(ServerMaintenancePanel))).toContain('Reboot needed');

    const pendingReboot = maintenance.status;
    config.experimental = { serverMaintenance: true };
    expect(maintenance.requiresReplacement).toBe(false);
    expect(maintenance.status).toBe(pendingReboot);
    expect(maintenance.status?.rebootRequired).toBe(true);
    config.experimental = {};
    expect(maintenance.requiresReplacement).toBe(false);

    read.mockResolvedValueOnce(
      Response.json({
        ...healthy,
        updates: {
          ...healthy.updates!,
          data: {
            attributes: {
              ...healthy.updates!.data.attributes,
              unattended_upgrades_running: false,
              unattended_upgrades_disabled_reason: {
                code: 'unattended-upgrades-uninstalled',
                msg: 'unattended-upgrades package is not installed',
              },
            },
          },
        },
      }),
    );
    await maintenance.refresh();
    expect(maintenance.requiresReplacement).toBe(false);

    maintenance.clear();
    read.mockRejectedValueOnce(new Error('Server unavailable'));
    await maintenance.refresh();
    expect(maintenance.requiresReplacement).toBe(false);
    const unavailable = await renderToString(Vue.h(ServerMaintenancePanel));
    expect(unavailable).not.toContain('role="alert"');
    expect(unavailable).toContain('The server report is unavailable');

    read.mockResolvedValueOnce(Response.json({ ...healthy, support: 'unknown', updates: null }));
    await maintenance.refresh();
    expect(maintenance.requiresReplacement).toBe(false);
    const unknown = await renderToString(Vue.h(ServerMaintenancePanel));
    expect(unknown).toContain('Unavailable');
    expect(unknown).not.toContain('May 31, 2029');
  } finally {
    await db.close();
  }
});

it('backs up and reconnects the selected local VM without rebooting the computer', async () => {
  vi.useFakeTimers();
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverDetails = {
    ipAddress: '127.0.0.1',
    sshUser: 'argon',
    sshPort: 55222,
    type: ServerType.LocalComputer,
    workDir: '/app',
    localVmId: 'replacement-two',
  };
  config.isServerInstalled = true;
  const { walletKeys } = createTestWallet('//Alice');
  const client = new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys);
  vi.spyOn(client, 'getMaintenanceStatus').mockImplementation(async () => ({
    ...healthy,
    generatedAt: new Date().toISOString(),
  }));
  vi.spyOn(client, 'isGatewayReady').mockResolvedValue(true);
  const manager = new Servers(config, walletKeys, client);
  const connection = new SSHConnection(config.serverDetails, walletKeys);
  const getConnection = vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(connection);
  const events: string[] = [];
  const reconnectedPorts: number[] = [];
  const commandAddresses: string[] = [];
  const backup = vi.spyOn(ServerAdmin.prototype, 'downloadBackup').mockImplementation(async () => {
    events.push('backup');
    return '/synthetic/backup.tar.gz';
  });
  vi.spyOn(connection, 'close').mockImplementation(async () => {
    events.push('close');
  });
  vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async command => {
    if (command.startsWith('sudo -n systemctl show argon-security-updates.service'))
      return ['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4];
    if (command.startsWith('sudo -n bash -c')) return [JSON.stringify({ state: 'idle', packages: [] }), 0];
    throw new Error('A local restart must not reboot the host');
  });
  getConnection.mockImplementation(async details => {
    if (details?.sshPort === 55223) return new SSHConnection(details, walletKeys);
    return connection;
  });
  let completeRestart!: () => void;
  let invalidRestartReply = false;
  vi.spyOn(tauriApi, 'invokeWithTimeout').mockImplementation(async (command, args) => {
    if (command === 'restart_local_vm') {
      if (invalidRestartReply) return;
      expect(args).toEqual({ vmId: 'replacement-two' });
      events.push('restart-vm');
      await new Promise<void>(resolve => {
        completeRestart = resolve;
      });
      return 55223;
    }
    if (command === 'open_ssh_connection') {
      reconnectedPorts.push(args.port);
      events.push('reconnected');
      return 'synthetic-host-key';
    }
    if (command === 'ssh_run_command') {
      commandAddresses.push(args.address);
      const shellCommand = args.command as string;
      expect(shellCommand).not.toContain('systemctl --check-inhibitors=yes reboot');
      if (shellCommand.startsWith('sudo -n systemctl show argon-security-updates.service'))
        return ['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4];
      if (shellCommand.startsWith('sudo -n bash -c')) return [JSON.stringify({ state: 'idle', packages: [] }), 0];
      if (shellCommand === "awk '/^btime / {print $2}' /proc/stat") return [String(Math.floor(Date.now() / 1000)), 0];
      return ['', 0];
    }
    if (command === 'close_ssh_connection') return;
    throw new Error(`Unexpected native command: ${command}`);
  });
  const restarter = new Restarter(Promise.resolve(db), config);
  await restarter.getServer();

  try {
    const restarting = restarter.run(new Set([AdvancedRestartOption.RebootServer]), manager);
    await vi.waitFor(() => expect(events).toEqual(['backup', 'restart-vm']));
    expect(manager.isRestarting).toBe(true);
    completeRestart();
    await vi.waitFor(() => expect(events).toContain('close'));
    await vi.advanceTimersByTimeAsync(5_000);
    await restarting;
    expect(events).toEqual(['backup', 'restart-vm', 'close', 'reconnected']);
    expect(manager.isRestarting).toBe(false);
    expect(reconnectedPorts).toEqual([55223]);
    expect(config.serverDetails.localVmId).toBe('replacement-two');
    expect(config.serverDetails.sshPort).toBe(55223);
    const reloaded = new Config(Promise.resolve(db));
    await reloaded.load();
    expect(reloaded.serverDetails.sshPort).toBe(55223);
    expect(reloaded.serverDetails.localVmId).toBe('replacement-two');
    // The same Advanced Restart view must stop using its pre-reboot endpoint.
    getConnection.mockImplementation(async details => new SSHConnection(details!, walletKeys));
    await restarter.run(new Set([AdvancedRestartOption.RestartDockers]), manager);
    expect(commandAddresses.every(address => address === '127.0.0.1:55223')).toBe(true);

    backup.mockRejectedValueOnce(new Error('Backup failed'));
    await expect(manager.restartHost()).rejects.toThrow('Backup failed');
    expect(events).toEqual(['backup', 'restart-vm', 'close', 'reconnected']);
    expect(manager.isRestarting).toBe(false);

    invalidRestartReply = true;
    await expect(manager.restartHost()).rejects.toThrow('Restart the desktop app');
    expect(manager.isRestarting).toBe(false);
    expect(config.serverDetails.sshPort).toBe(55223);
    await reloaded.load(true);
    expect(reloaded.serverDetails.sshPort).toBe(55223);
  } finally {
    await db.close();
  }
});

it('does not replay an ambiguous reboot, waits for a new boot and gateway, and bounds failure', async () => {
  vi.useFakeTimers();
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.experimental = { serverMaintenance: true };
  config.serverDetails = {
    ipAddress: '203.0.113.10',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  };
  config.isServerInstalled = true;
  const { walletKeys } = createTestWallet('//Alice');
  const client = new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys);
  const manager = new Servers(config, walletKeys, client);
  const restarter = new Restarter(Promise.resolve(db), config);
  manager.installer.isLoadedPromise = Promise.resolve();
  const connection = new SSHConnection(config.serverDetails, walletKeys);
  vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(connection);
  vi.spyOn(connection, 'connect').mockResolvedValue();
  vi.spyOn(connection, 'close').mockResolvedValue();
  const backup = vi.spyOn(ServerAdmin.prototype, 'downloadBackup').mockResolvedValue('/synthetic/backup.tar.gz');
  let boot = 'boot-one';
  let ready = false;
  let requests = 0;
  let report = { ...healthy, rebootRequired: true, generatedAt: new Date().toISOString() };
  vi.spyOn(client, 'getMaintenanceStatus').mockImplementation(async () => report);
  vi.spyOn(client, 'isGatewayReady').mockImplementation(async () => ready);
  vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async (command, _timeout, retries) => {
    if (command.startsWith('sudo -n bash -c')) return [JSON.stringify({ state: 'idle', packages: [] }), 0];
    if (command.startsWith('sudo -n systemctl show argon-security-updates.service'))
      return ['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4];
    if (command === 'cat /proc/sys/kernel/random/boot_id') return [boot, 0];
    if (command === "awk '/^btime / {print $2}' /proc/stat") return [String(Math.floor(Date.now() / 1000)), 0];
    if (command === 'sudo systemctl --check-inhibitors=yes reboot') {
      requests += 1;
      expect(retries).toBe(0);
      throw new Error('SSH disconnected');
    }
    if (command.endsWith('server_status.sh')) return ['Host reporting unavailable', 1];
    throw new Error(command);
  });
  try {
    await manager.maintenance.refresh();
    expect(manager.maintenance.requiresReplacement).toBe(false);
    config.experimental = {};
    const restarting = restarter.run(new Set([AdvancedRestartOption.RebootServer]), manager);
    await vi.waitFor(() => expect(requests).toBe(1));
    expect(manager.isRestarting).toBe(true);
    await expect(manager.installer.runFailedStep('all')).rejects.toThrow('Server management');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.isRestarting).toBe(true);
    boot = 'boot-two';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.isRestarting).toBe(true);
    ready = true;
    report = { ...report, rebootRequired: false, generatedAt: new Date(Date.now() + 5_000).toISOString() };
    await vi.advanceTimersByTimeAsync(5_000);
    await restarting;
    expect(manager.isRestarting).toBe(false);
    expect(requests).toBe(1);
    await vi.waitFor(() => expect(manager.maintenance.requiresReplacement).toBe(false));

    backup.mockRejectedValueOnce(new Error('Backup failed'));
    await expect(restarter.run(new Set([AdvancedRestartOption.RebootServer]), manager)).rejects.toThrow(
      'Backup failed',
    );
    expect(requests).toBe(1);
    expect(manager.isRestarting).toBe(false);

    const unreachable = expect(restarter.run(new Set([AdvancedRestartOption.RebootServer]), manager)).rejects.toThrow(
      'Could not confirm',
    );
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await unreachable;
    expect(requests).toBe(2);
    expect(manager.isRestarting).toBe(false);
  } finally {
    await db.close();
  }
});

it('reports without opting in and discards uninstalled, switched, and disposed reports', async () => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  const db = await createTestDb();
  const config = Vue.reactive(new Config(Promise.resolve(db))) as Config;
  await config.load();
  config.serverDetails = {
    ipAddress: '203.0.113.10',
    sshUser: 'root',
    type: ServerType.CustomServer,
    workDir: '/root',
  };
  config.isServerInstalled = true;
  vi.spyOn(configStore, 'getConfig').mockReturnValue(config);
  const { walletKeys } = createTestWallet('//Alice');
  const client = new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys);
  const read = vi.spyOn(client, 'getMaintenanceStatus').mockImplementation(async () => ({
    ...healthy,
    generatedAt: new Date().toISOString(),
  }));
  const manager = Vue.reactive(new Servers(config, walletKeys, client));
  manager.installer.isLoaded = true;
  const store = startupStore.useStartupStore();
  store.servers = manager;
  try {
    await Vue.nextTick();
    await vi.waitFor(() => expect(manager.maintenance.status?.osName).toBe(healthy.osName));
    const firstCheck = manager.maintenance.checkedAt;
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(manager.maintenance.checkedAt!.getTime()).toBeGreaterThan(firstCheck!.getTime());
    expect(manager.maintenance.requiresReplacement).toBe(false);

    const reported = manager.maintenance.status;
    const readsBeforeToggle = read.mock.calls.length;
    config.experimental = { serverMaintenance: true };
    await Vue.nextTick();
    config.experimental = {};
    await Vue.nextTick();
    expect(manager.maintenance.status).toBe(reported);
    expect(read).toHaveBeenCalledTimes(readsBeforeToggle);
    const consumer = Vue.effectScope();
    consumer.run(() => startupStore.getServerMaintenance());
    consumer.stop();

    let failUninstalled!: () => void;
    read.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failUninstalled = () => reject(new RequestStatusError('Old router', 404));
        }),
    );
    const uninstalledRead = manager.maintenance.refresh();
    const connect = vi.spyOn(SSH, 'getOrCreateConnection');
    config.isServerInstalled = false;
    await Vue.nextTick();
    failUninstalled();
    await uninstalledRead;
    expect(connect).not.toHaveBeenCalled();
    expect(manager.maintenance.status).toBeUndefined();
    expect(manager.maintenance.error).toBe('');
    const readsWhenUninstalled = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(read).toHaveBeenCalledTimes(readsWhenUninstalled);

    config.isServerInstalled = true;
    await vi.waitFor(() => expect(manager.maintenance.status?.osName).toBe(healthy.osName));

    let finishPrevious!: () => void;
    read.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishPrevious = () => resolve(healthy);
        }),
    );
    const previousRead = manager.maintenance.refresh();

    read.mockRejectedValueOnce(new Error('Replacement offline'));
    config.serverDetails = { ...config.serverDetails, ipAddress: '203.0.113.20' };
    await vi.waitFor(() => expect(manager.maintenance.error).toContain('Server options'));
    finishPrevious();
    await previousRead;
    expect(manager.maintenance.status).toBeUndefined();

    read.mockImplementationOnce(async () => ({
      ...healthy,
      osName: 'Replacement Ubuntu',
      generatedAt: new Date().toISOString(),
    }));
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(manager.maintenance.status?.osName).toBe('Replacement Ubuntu');
    expect(manager.maintenance.requiresReplacement).toBe(false);
    store.$dispose();
    const stoppedAt = manager.maintenance.checkedAt;
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(manager.maintenance.checkedAt).toBe(stoppedAt);
  } finally {
    store.$dispose();
    await db.close();
  }
});

async function automaticRebootFixture() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
  NetworkConfig.setNetwork('mainnet');
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.experimental = {};
  config.serverDetails = {
    ipAddress: '203.0.113.10',
    sshUser: 'ubuntu',
    type: ServerType.CustomServer,
    workDir: '/home/ubuntu',
  };
  config.isServerInstalled = true;
  const { walletKeys } = createTestWallet('//Alice');
  const client = new ServerApiClient(() => config.serverDetails, new ServerAuthClient(() => walletKeys), walletKeys);
  const manager = new Servers(config, walletKeys, client);
  const inputs = {
    report: { ...healthy, rebootRequired: true, generatedAt: new Date().toISOString() },
    state: {
      isReady: true,
      isBidInProgress: false,
      currentFrameId: 200,
      currentTick: Date.now() / NetworkConfig.tickMillis,
      serverError: null,
    } as IBotState,
    remainingTicks: 180,
    hostRebootRequired: true,
    nodeAddress: client.getGatewayWebsocketUrl('/substrate', 'synthetic-session'),
  };
  const reportRequest = vi.spyOn(client, 'getMaintenanceStatus').mockImplementation(async () => inputs.report);
  vi.spyOn(client, 'isGatewayReady').mockResolvedValue(true);
  const bot = new Bot(config, Promise.resolve(db), client);
  vi.spyOn(bot, 'isReady', 'get').mockReturnValue(true);
  vi.spyOn(bot, 'getClient').mockResolvedValue({ fetch: async () => inputs.state } as unknown as BotWsClient);

  // The transport exposes decoded current queries; production Mining computes the VRF deadline.
  const api = {
    query: {
      ticks: { currentTick: async () => inputs.state.currentTick },
      miningSlot: {
        frameRewardTicksRemaining: async () => inputs.remainingTicks,
        miningConfig: async () => ({ ticksBeforeBidEndForVrfClose: 60 }),
      },
    },
  } as unknown as ArgonCurrentQueryClient;
  const clients = {
    events: createTypedEventEmitter(),
    prunedClientPromise: Promise.resolve({ at: async () => api } as unknown as ArgonClient),
    get prunedUrl() {
      return inputs.nodeAddress;
    },
    get archiveClientPromise() {
      throw new Error('Automatic reboot must not read public RPC');
    },
  } as unknown as MainchainClients;
  const blockWatch = new BlockWatch(clients);
  blockWatch.latestHeaders = [
    {
      isFinalized: true,
      blockNumber: 100,
      blockHash: '0x100',
      parentHash: '0x99',
      author: '',
      tick: inputs.state.currentTick,
      blockTime: Date.now(),
      frameId: 200,
    },
  ];
  const context = { mining: new Mining(clients), blockWatch, bot };
  const connection = new SSHConnection(config.serverDetails, walletKeys);
  vi.spyOn(SSH, 'getOrCreateConnection').mockResolvedValue(connection);
  vi.spyOn(connection, 'connect').mockResolvedValue();
  vi.spyOn(connection, 'close').mockResolvedValue();
  const commands: string[] = [];
  let boot = 'boot-one';
  const commandRequest = vi.spyOn(connection, 'runCommandWithTimeout').mockImplementation(async command => {
    if (command.startsWith('sudo -n bash -c')) return [JSON.stringify({ state: 'idle', packages: [] }), 0];
    if (command.startsWith('sudo -n systemctl show argon-security-updates.service'))
      return ['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4];
    if (command === 'cat /proc/sys/kernel/random/boot_id') return [boot, 0];
    if (command === "awk '/^btime / {print $2}' /proc/stat") return [String(Math.floor(Date.now() / 1000)), 0];
    if (command === 'test -f /run/reboot-required') return ['', inputs.hostRebootRequired ? 0 : 1];
    if (command === 'sudo systemctl --check-inhibitors=yes reboot') {
      commands.push(command);
      boot = 'boot-two';
      return ['', 0];
    }
    if (command.endsWith('server_status.sh')) {
      inputs.report.generatedAt = new Date().toISOString();
      return ['', 0];
    }
    throw new Error(command);
  });
  const backup = vi.spyOn(ServerAdmin.prototype, 'downloadBackup').mockResolvedValue('/synthetic/backup.tar.gz');
  return {
    db,
    config,
    walletKeys,
    manager,
    context,
    inputs,
    client,
    reportRequest,
    connection,
    commandRequest,
    backup,
    commands,
  };
}
