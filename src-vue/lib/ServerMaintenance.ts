import { getServerOsSupport, ServerMaintenanceSchema, type ServerMaintenanceStatus } from '@argonprotocol/apps-core';
import { parse as parseEnv } from 'dotenv';
import { ServerType, type IConfigServerDetails } from '../interfaces/IConfig.ts';
import { RequestStatusError } from './ServerAuthClient.ts';
import { SSH } from './SSH.ts';
import type { Config } from './Config.ts';
import type { ServerApiClient } from './ServerApiClient.ts';

export class ServerMaintenance {
  public status?: ServerMaintenanceStatus;
  public error = '';
  public checkedAt?: Date;
  public securityUpdatesError = '';
  private securityUpdatesFailures = 0;
  private securityUpdatesTimer?: ReturnType<typeof setTimeout>;
  private refreshId = 0;
  // A confirmed restart invalidates the old reboot flag until the new host boot time is known.
  private reportNotBefore: number | null = 0;

  constructor(
    private readonly config: Config,
    private readonly serverApi: ServerApiClient,
  ) {}

  public get isLocal(): boolean {
    return this.config.serverDetails.type === ServerType.LocalComputer;
  }

  public get updates() {
    return this.status?.updates?.data.attributes;
  }

  public get securityUpdates() {
    return this.status?.securityUpdates;
  }

  public get isUpdatingSecurity(): boolean {
    if (this.securityUpdatesError) return false;
    return this.securityUpdates?.state === 'refreshing' || this.securityUpdates?.state === 'installing';
  }

  public get lastSecurityCheck(): string | null {
    const automatic = this.updates?.unattended_upgrades_last_run ?? null;
    const manual = this.securityUpdates?.checkedAt;
    if (manual && (!automatic || Date.parse(manual) > Date.parse(automatic))) return manual;
    return automatic;
  }

  public get requiresReplacement(): boolean {
    return this.config.isServerInstalled && ['ending', 'ended'].includes(this.status?.support ?? '');
  }

  public get isStale(): boolean {
    if (!this.status) return false;
    if (this.reportNotBefore === null) return true;
    const generatedAt = Date.parse(this.status.generatedAt);
    return generatedAt < this.reportNotBefore || (this.checkedAt?.getTime() ?? Date.now()) - generatedAt > 30 * 60_000;
  }

  public get rebootRequired(): boolean | undefined {
    if (this.reportNotBefore === null) return;
    if (this.status && Date.parse(this.status.generatedAt) < this.reportNotBefore) return;
    return this.status?.rebootRequired;
  }

  public async refresh({ afterRestart = false } = {}): Promise<ServerMaintenanceStatus | undefined> {
    if (afterRestart) {
      this.reportNotBefore = null;
      this.refreshId += 1;
    }
    if (!this.config.isServerInstalled || !this.serverApi.canAccessServer) return;
    clearTimeout(this.securityUpdatesTimer);
    const refreshId = ++this.refreshId;
    const serverId = this.config.servers.activeId;
    const details = this.config.serverDetails;
    const isCurrent = () =>
      refreshId === this.refreshId &&
      serverId === this.config.servers.activeId &&
      details === this.config.serverDetails;
    try {
      if (this.reportNotBefore === null) {
        const connection = await SSH.getOrCreateConnection(details, 0);
        if (!isCurrent()) return;
        const [bootTime, status] = await connection.runCommandWithTimeout(
          "awk '/^btime / {print $2}' /proc/stat",
          10e3,
        );
        if (!isCurrent()) return;
        const bootSeconds = Number(bootTime.trim());
        if (status !== 0 || !Number.isSafeInteger(bootSeconds) || bootSeconds <= 0)
          throw new Error('Could not read the host boot time.');
        this.reportNotBefore = bootSeconds * 1000;
      }
      const status = await this.readStatus(details, isCurrent);
      if (!status || !isCurrent()) return;
      if (Date.parse(status.generatedAt) < this.reportNotBefore) {
        if (this.rebootRequired === undefined)
          this.error = 'The server restarted, but its updated report is unavailable. Retry Report to refresh it.';
        return;
      }
      this.checkedAt = new Date();
      this.error = '';
      if (!status.updates)
        this.error =
          'Ubuntu update status is unavailable. Previously reported update details are shown when available.';
      if (status.securityUpdatesError && this.status?.securityUpdates)
        status.securityUpdates = this.status.securityUpdates;
      this.securityUpdatesError = status.securityUpdatesError ?? '';
      if (
        status.securityUpdates &&
        ['refreshing', 'installing'].includes(status.securityUpdates.state) &&
        Date.now() - Date.parse(status.generatedAt) > 30 * 60_000
      ) {
        this.securityUpdatesError =
          'The security update report is out of date. Retry Report before starting another check.';
      }
      this.securityUpdatesFailures = 0;
      this.status = { ...status, updates: status.updates ?? this.status?.updates ?? null };
      if (this.isUpdatingSecurity) this.securityUpdatesTimer = setTimeout(() => void this.refresh(), 3_000);
      return status;
    } catch (error) {
      if (!isCurrent()) return;
      console.warn('[ServerMaintenance] Report request failed', {
        errorType: error instanceof Error ? error.name : 'unknown',
        status: error instanceof RequestStatusError ? error.status : undefined,
      });
      this.error = 'The server report is unavailable. Retry Report, or open Server options to run diagnostics.';
      if (this.isUpdatingSecurity) {
        this.securityUpdatesFailures += 1;
        if (this.securityUpdatesFailures < 3) this.securityUpdatesTimer = setTimeout(() => void this.refresh(), 3_000);
        else this.securityUpdatesError = this.error;
      }
    }
  }

  public clear(): void {
    this.refreshId += 1;
    this.checkedAt = undefined;
    this.status = undefined;
    this.error = '';
    this.reportNotBefore = 0;
    clearTimeout(this.securityUpdatesTimer);
    this.securityUpdatesError = '';
    this.securityUpdatesFailures = 0;
  }

  private async readStatus(
    details: IConfigServerDetails,
    isCurrent: () => boolean,
  ): Promise<ServerMaintenanceStatus | undefined> {
    try {
      const status = ServerMaintenanceSchema.parse(await this.serverApi.getMaintenanceStatus());
      const attributes = status.updates?.data.attributes;
      const lastRun = attributes?.unattended_upgrades_last_run;
      if (attributes && lastRun && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(lastRun)) {
        // Older reports lack the stamp that the router uses to normalize Pro's timezone-less timestamp.
        attributes.unattended_upgrades_last_run = null;
        try {
          const connection = await SSH.getOrCreateConnection(details, 0);
          if (!isCurrent()) return;
          const [stamp, code] = await connection.runCommandWithTimeout(
            'stat -c %Z /var/lib/apt/periodic/upgrade-stamp',
            10e3,
          );
          const seconds = Number(stamp.trim());
          if (code === 0 && Number.isSafeInteger(seconds) && seconds > 0)
            attributes.unattended_upgrades_last_run = new Date(seconds * 1000).toISOString();
        } catch {
          // Timestamp availability must not hide the independent OS and updater facts.
        }
      }
      return status;
    } catch (error) {
      if (!(error instanceof RequestStatusError && error.status === 404)) throw error;
    }

    // The previous router has no maintenance endpoint. An unsupported host may never finish upgrading it.
    if (!isCurrent()) return;
    const connection = await SSH.getOrCreateConnection(details, 0);
    if (!isCurrent()) return;
    const [[osRelease, osStatus], [releases, releasesStatus], [, rebootStatus], [hostTime, timeStatus]] =
      await Promise.all([
        connection.runCommandWithTimeout('cat /etc/os-release', 10e3),
        connection.runCommandWithTimeout('cat /usr/share/distro-info/ubuntu.csv', 10e3),
        connection.runCommandWithTimeout('test -f /run/reboot-required', 10e3),
        connection.runCommandWithTimeout('date -u +%Y-%m-%dT%H:%M:%SZ', 10e3),
      ]);
    if (osStatus !== 0 || (rebootStatus !== 0 && rebootStatus !== 1)) throw new Error('Could not read host status.');
    if (timeStatus !== 0 || !Number.isFinite(Date.parse(hostTime.trim()))) throw new Error('Could not read host time.');
    return {
      ...getServerOsSupport(parseEnv(osRelease), releasesStatus === 0 ? releases : ''),
      updates: null,
      rebootRequired: rebootStatus === 0,
      generatedAt: hostTime.trim(),
    };
  }
}
