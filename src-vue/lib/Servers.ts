import { nanoid } from 'nanoid';
import Installer, { type InstallerFns } from './Installer.ts';
import { ServerMaintenance } from './ServerMaintenance.ts';
import { ServerAdmin, InstallStepStatusType, type IInstallStepStatuses } from './ServerAdmin.ts';
import { SSH } from './SSH.ts';
import { SSHConnection } from './SSHConnection.ts';
import { MiningMachine } from './MiningMachine.ts';
import { LocalMachine } from './LocalMachine.ts';
import { NetworkConfig, raceWithTimeout, type BlockWatch, type Mining } from '@argonprotocol/apps-core';
import type { Bot } from './Bot.ts';
import {
  ServerType,
  type IConfigServerAdd,
  type IConfigServerDetails,
  type IConfigServerRecord,
  InstallStepKey,
} from '../interfaces/IConfig.ts';
import type { Config } from './Config.ts';
import type { WalletKeys } from './WalletKeys.ts';
import type { ServerApiClient } from './ServerApiClient.ts';

export class Servers {
  public readonly installer: Installer;
  public readonly maintenance: ServerMaintenance;
  public isRunning = false;
  public isRestarting = false;
  public replacementSteps: IInstallStepStatuses = {};
  public replacementError = '';
  public replacementCopyWarning = '';
  public get automaticRebootError(): string {
    if (this.automaticRebootFailure?.serverId !== this.config.servers.activeId) return '';
    return this.automaticRebootFailure?.message ?? '';
  }

  private automaticRebootFailure?: { serverId: string; message: string };
  private replacementRefresh?: Promise<IInstallStepStatuses>;
  private checkingAutomaticReboot = false;
  private readonly automaticRebootAttempts = new Set<string>();

  constructor(
    private readonly config: Config,
    private readonly walletKeys: WalletKeys,
    private readonly serverApi: ServerApiClient,
    private readonly fns: Omit<InstallerFns, 'isServerOperationRunning'> = {},
  ) {
    this.installer = new Installer(config, walletKeys, {
      ...fns,
      isServerOperationRunning: () =>
        this.isRunning ||
        this.config.serverReplacement?.phase === 'switching' ||
        this.isRestarting ||
        this.maintenance.isUpdatingSecurity,
    });
    this.maintenance = new ServerMaintenance(config, serverApi);
  }

  public async checkSecurityUpdates(): Promise<void> {
    if (this.installer.isRunning || this.isRunning || this.isRestarting)
      throw new Error('Wait for the current server operation to finish.');
    if (!this.config.isServerInstalled || !this.walletKeys.canAccessServer)
      throw new Error('Unlock and connect to your server before checking for updates.');
    const replacement = this.config.serverReplacement;
    if (replacement && replacement.phase !== 'complete')
      throw new Error('Finish replacing the server before installing security updates.');
    this.isRunning = true;
    try {
      const details = this.config.serverDetails;
      const serverId = this.config.servers.activeId;
      const isCurrent = () => details === this.config.serverDetails && serverId === this.config.servers.activeId;
      const report = await this.maintenance.refresh();
      if (!isCurrent()) return;
      if (!report) throw new Error(this.maintenance.error || 'Could not read the server report. Retry Report.');
      if (!report.securityUpdates && !report.securityUpdatesError) {
        throw new Error('Update the server installation before checking for security updates.');
      }
      if (this.maintenance.securityUpdatesError) throw new Error(this.maintenance.securityUpdatesError);
      const previous = report.securityUpdates!;
      if (previous.state === 'refreshing' || previous.state === 'installing') return;

      const connection = await SSH.getOrCreateConnection(details, 0);
      if (!isCurrent()) return;
      const invocation = await new ServerAdmin(connection, details).startSecurityUpdates();
      const deadline = Date.now() + 90_000;
      while (isCurrent() && Date.now() < deadline) {
        const current = await this.maintenance.refresh();
        if (!isCurrent()) return;
        const observed = current?.securityUpdates;
        if (
          observed?.invocation &&
          (invocation ? observed.invocation === invocation : observed.invocation !== previous.invocation)
        )
          return;
        await new Promise(resolve => setTimeout(resolve, 3_000));
      }
      if (isCurrent())
        throw new Error(
          'Could not confirm a new update check in the server report. Retry Report before trying Check now again.',
        );
    } finally {
      this.isRunning = false;
    }
  }

  public async rebootIfRequired({
    mining,
    blockWatch,
    bot,
  }: {
    mining: Mining;
    blockWatch: BlockWatch;
    bot: Pick<Bot, 'isReady' | 'getClient'>;
  }): Promise<void> {
    if (this.checkingAutomaticReboot || this.isRestarting) return;
    const serverId = this.config.servers.activeId;
    const details = this.config.serverDetails;
    const canReboot = () => {
      if (serverId !== this.config.servers.activeId || details !== this.config.serverDetails) return false;
      if (!this.config.isServerInstalled) return false;
      if (!this.walletKeys.canAccessServer || this.config.isServerInstalling) return false;
      if (this.installer.isRunning || this.isRunning) return false;
      const replacement = this.config.serverReplacement;
      return !replacement || replacement.phase === 'complete';
    };
    if (!serverId || !canReboot() || !bot.isReady) return;

    this.checkingAutomaticReboot = true;
    try {
      const report = await this.maintenance.refresh();
      if (!report || !canReboot()) return;
      const reportAge = Date.now() - Date.parse(report.generatedAt);
      if (reportAge < 0 || reportAge > 30 * 60_000) return;
      if (!report.rebootRequired) {
        this.automaticRebootAttempts.delete(serverId);
        this.automaticRebootFailure = undefined;
        return;
      }
      if (this.automaticRebootAttempts.has(serverId)) return;

      // Use only the configured server's existing node connection; never fall back to public RPC for this check.
      const { clients } = mining;
      const nodeConnection = clients.prunedClientPromise;
      const nodeAddress = clients.prunedUrl;
      if (!nodeConnection || !nodeAddress) return;
      const nodeUrl = new URL(nodeAddress);
      const serverUrl = new URL(this.serverApi.getGatewayWebsocketUrl('/substrate'));
      if (nodeUrl.origin !== serverUrl.origin || nodeUrl.pathname !== serverUrl.pathname) return;

      const readIdleBotHead = async () => {
        const state = await raceWithTimeout(
          bot.getClient().then(client => client.fetch('/state')),
          15_000,
          () => {
            throw new Error('Bot status check timed out.');
          },
        );
        if (!state.isReady || !('currentFrameId' in state) || state.serverError) return;
        if (state.isBidInProgress !== false || state.pendingBidRange) return;
        const header = blockWatch.bestBlockHeader;
        if (!header || state.currentFrameId !== header.frameId) return;
        const now = Date.now();
        if (now - header.blockTime < 0 || now - header.blockTime > 2 * 60_000) return;
        if (Math.abs(now - state.currentTick * NetworkConfig.tickMillis) > 2 * 60_000) return;
        return header;
      };
      const header = await readIdleBotHead();
      if (!header) return;
      if (clients.prunedClientPromise !== nodeConnection || clients.prunedUrl !== nodeAddress) return;

      const closeTick = await raceWithTimeout(
        nodeConnection.then(async client => {
          const api = await client.at(header.blockHash);
          return mining.fetchTickAtStartOfAuctionClosing(api);
        }),
        15_000,
        () => {
          throw new Error('Auction timing check timed out.');
        },
      );
      const rebootBefore = closeTick * NetworkConfig.tickMillis - 60 * 60_000;
      if (!Number.isFinite(rebootBefore)) return;
      if (!canReboot() || this.isRestarting || Date.now() >= rebootBefore) return;
      if (blockWatch.bestBlockHeader?.frameId !== header.frameId) return;

      this.automaticRebootFailure = undefined;
      try {
        await this.restartHost(async connection => {
          // Backing up may take minutes. Recheck immediately before submitting the reboot.
          if (!canReboot() || Date.now() >= rebootBefore) return false;
          const rebootRequired = await connection
            .runCommandWithTimeout('test -f /run/reboot-required', 10e3, 0)
            .then(([, status]) => status === 0)
            .catch(() => false);
          if (!rebootRequired) return false;
          const currentHead = await readIdleBotHead().catch(() => undefined);
          if (!currentHead || currentHead.frameId !== header.frameId) return false;
          if (!canReboot() || Date.now() >= rebootBefore) return false;
          if (clients.prunedClientPromise !== nodeConnection || clients.prunedUrl !== nodeAddress) return false;
          this.automaticRebootAttempts.add(serverId);
          return true;
        });
      } catch (error) {
        this.automaticRebootFailure = {
          serverId,
          message:
            'Could not confirm the reboot. Open Server options to run diagnostics before retrying Reboot Server.',
        };
        console.warn('[Servers] Automatic reboot did not finish', error);
      }
    } finally {
      this.checkingAutomaticReboot = false;
    }
  }

  public async restartHost(beforeReboot?: (connection: SSHConnection) => boolean | Promise<boolean>): Promise<void> {
    if (this.installer.isRunning || this.isRunning || this.isRestarting)
      throw new Error('Wait for the current server operation to finish.');
    this.isRestarting = true;
    try {
      const serverId = this.config.servers.activeId;
      const details = this.config.serverDetails;
      const connection = await SSH.getOrCreateConnection(details);
      const server = new ServerAdmin(connection, details);
      if (details.type === ServerType.LocalComputer) {
        await server.downloadBackup();
        if (beforeReboot && !(await beforeReboot(connection))) return;
        await server.assertNoSecurityUpdatesRunning();
        const { sshPort } = await LocalMachine.restart(details.localVmId);
        if (sshPort !== details.sshPort) {
          this.config.serverDetails = { ...details, sshPort };
          await this.config.save();
        }
        await connection.close().catch(() => undefined);

        const restartedDetails = this.config.serverDetails;
        const restartedConnection = new SSHConnection(restartedDetails, this.walletKeys);
        await new ServerAdmin(restartedConnection, restartedDetails).waitForHostRestart(this.serverApi);
      } else {
        if (!(await server.restartHost(this.serverApi, beforeReboot))) return;
      }
      this.automaticRebootFailure = undefined;
      if (serverId !== this.config.servers.activeId) return;

      // The gateway can recover before its report endpoint. Do not expose the pre-reboot flag as current.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const report = await this.maintenance.refresh({ afterRestart: attempt === 0 });
        if (report || serverId !== this.config.servers.activeId) break;
        if (attempt < 5) await new Promise(resolve => setTimeout(resolve, 5_000));
      }
    } finally {
      this.isRestarting = false;
    }
  }

  public async createBackup(): Promise<string | undefined> {
    await this.installer.isLoadedPromise;
    if (this.installer.isRunning || this.isRunning || this.isRestarting)
      throw new Error('Wait for the current server operation to finish.');
    if (!this.walletKeys.canAccessServer) throw new Error('Unlock the app before creating a server backup.');
    const details = this.config.serverDetails;
    if (!details.ipAddress) throw new Error('Connect a server before creating a backup.');

    this.isRunning = true;
    try {
      const connection = await SSH.getOrCreateConnection(details);
      return await new ServerAdmin(connection, details).downloadBackup();
    } finally {
      this.isRunning = false;
    }
  }

  public async prepareServerReplacement(serverAdd: IConfigServerAdd): Promise<void> {
    await this.installer.isLoadedPromise;
    if (this.installer.isRunning || this.isRunning || this.isRestarting)
      throw new Error('Wait for the current server operation to finish.');
    if (!this.walletKeys.canAccessServer) throw new Error('Server access is unavailable.');
    const current = this.config.serverDetails;
    const activeId = this.config.servers.activeId;
    if (!activeId || !current.ipAddress) throw new Error('Connect your active server before preparing another server.');
    const pending = this.config.serverReplacement?.phase === 'complete' ? undefined : this.config.serverReplacement;
    if (pending?.phase === 'ready') {
      throw new Error('Activate the prepared server before setting up another replacement.');
    }
    if (pending?.phase === 'switching' || pending?.phase === 'activating') {
      throw new Error('Finish switching servers before creating another.');
    }
    if (serverAdd.customServer) {
      const custom = serverAdd.customServer;
      const alreadySaved = this.config.servers.records.some(
        record =>
          record.id !== pending?.serverId &&
          record.details?.ipAddress === custom.ipAddress &&
          (record.details.sshPort ?? 22) === custom.port,
      );
      if (alreadySaved) throw new Error('Choose a different server from the saved servers.');
    }

    this.isRunning = true;
    let connection: SSHConnection | undefined;
    this.replacementSteps = {};
    this.replacementError = '';
    this.replacementCopyWarning = '';
    try {
      await this.replacementRefresh?.catch(() => undefined);
      if (!pending) {
        const record: IConfigServerRecord = {
          id: nanoid(),
          serverAdd,
        };
        this.config.servers = { ...this.config.servers, records: [...this.config.servers.records, record] };
        this.config.serverReplacement = { fromServerId: activeId, serverId: record.id, phase: 'preparing' };
      } else {
        this.config.serverReplacement = { ...pending, phase: 'preparing' };
      }
      await this.config.save();
      const operation = this.config.serverReplacement;
      if (operation.fromServerId !== activeId) throw new Error('The active server has changed.');
      const record = this.config.servers.records.find(server => server.id === operation.serverId)!;
      const sourceConnection = await SSH.getOrCreateConnection(this.config.serverDetails);
      const source = new ServerAdmin(sourceConnection, this.config.serverDetails);
      await this.saveActiveDigitalOceanId();
      const backupPath = await source.downloadBackup({
        bestEffort: true,
        onSkipped: files => {
          this.replacementCopyWarning = `Some saved data could not be copied: ${files.slice(0, 3).join(', ')}. See backups/backup.log on your current server for details.`;
        },
      });
      if (!backupPath)
        throw new Error(
          'No application files could be copied. Check the source data and permissions, then retry setup.',
        );

      const details = record.details?.ipAddress
        ? record.details
        : await MiningMachine.setup(
            {
              serverAdd: record.serverAdd,
              serverDetails: current,
              digitalOceanApiKey: this.config.digitalOceanApiKey,
              userJurisdiction: this.config.userJurisdiction,
            },
            this.walletKeys,
            undefined,
            { createAdditionalServer: true, serverRecordId: record.id },
          );
      if (
        this.config.servers.records.some(
          server =>
            server.id !== record.id &&
            server.details?.ipAddress === details.ipAddress &&
            (server.details.sshPort ?? 22) === (details.sshPort ?? 22),
        )
      )
        throw new Error('Choose a different server from the saved servers.');
      this.config.servers = {
        ...this.config.servers,
        records: this.config.servers.records.map(server => (server.id === record.id ? { ...server, details } : server)),
      };
      await this.config.save();

      connection = new SSHConnection(details, this.walletKeys);
      await connection.connect(5);
      if (connection.serverHostKey) await this.config.saveServerHostKey(connection.serverHostKey, details);
      const server = new ServerAdmin(connection, details);
      if (await server.isInstallerScriptRunning())
        throw new Error('Wait for the running server installer to finish, then retry preparation.');
      const hasAccount = await server.checkProvisioningAccount(this.walletKeys.miningBotAddress);
      if (!hasAccount) {
        MiningMachine.ensureInstallationDiskSpace(await server.getAvailableDiskBytes());
        await server.uploadAccountAddress(this.walletKeys.miningBotAddress);
      }
      await this.installer.installForWatching(connection, details, backupPath);
      this.config.serverReplacement = { ...operation, phase: 'installing' };
      await this.config.save();
    } finally {
      this.isRunning = false;
      await connection?.close(true);
    }
  }

  public refreshServerReplacement(): Promise<IInstallStepStatuses> {
    const operation = this.config.serverReplacement;
    if (operation?.phase !== 'installing' || this.isRunning) return Promise.resolve(this.replacementSteps);
    if (this.replacementRefresh) return this.replacementRefresh;
    const record = this.config.servers.records.find(server => server.id === operation.serverId);
    if (!record?.details) return Promise.resolve(this.replacementSteps);

    const { details } = record;
    const connection = new SSHConnection(details, this.walletKeys);
    const isCurrent = () => this.config.serverReplacement === operation && !this.isRunning;
    this.replacementRefresh = (async () => {
      try {
        await connection.connect(0);
        const server = new ServerAdmin(connection, details);
        const steps = await server.downloadInstallStepStatuses();
        if (!isCurrent()) return this.replacementSteps;
        this.replacementSteps = steps;
        for (const step of Object.values(InstallStepKey)) {
          if (steps[step] === InstallStepStatusType.Failed) {
            const message = await server.extractInstallStepFailureMessage(step);
            if (!isCurrent()) return this.replacementSteps;
            throw new Error(message);
          }
        }
        if (steps.MiningLaunch !== InstallStepStatusType.Finished) {
          const isInstallerRunning = await server.isInstallerScriptRunning();
          if (!isCurrent()) return this.replacementSteps;
          if (!isInstallerRunning) throw new Error('The server installer stopped before finishing. Retry preparation.');
          if (details.type === ServerType.LocalComputer) {
            let gatewayPort = details.gatewayPort;
            if (!gatewayPort) gatewayPort = await server.waitForGatewayPort(1_000).catch(() => undefined);
            if (!isCurrent()) return this.replacementSteps;
            if (gatewayPort && gatewayPort !== details.gatewayPort) {
              this.config.servers = {
                ...this.config.servers,
                records: this.config.servers.records.map(saved => {
                  if (saved.id !== record.id) return saved;
                  return { ...saved, details: { ...saved.details!, gatewayPort } };
                }),
              };
            }
            // Retrying also commits a port discovered before an earlier save failed.
            await this.config.save();
            if (!isCurrent()) return this.replacementSteps;
          }
        }
        this.replacementError = '';
        if (steps.MiningLaunch === InstallStepStatusType.Finished) {
          this.isRunning = true;
          this.config.serverReplacement = { ...operation, phase: 'ready' };
          try {
            await this.config.save();
          } catch (error) {
            this.config.serverReplacement = operation;
            throw error;
          } finally {
            this.isRunning = false;
          }
        }
        return steps;
      } catch (error) {
        if (!isCurrent()) return this.replacementSteps;
        this.replacementError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        await connection.close(true);
      }
    })().finally(() => {
      this.replacementRefresh = undefined;
    });
    return this.replacementRefresh;
  }

  public async makeServerActive(serverId: string): Promise<void> {
    await this.installer.isLoadedPromise;
    if (this.installer.isRunning || this.isRunning || this.isRestarting) {
      throw new Error('Wait for the current server operation to finish.');
    }

    const operation = this.config.serverReplacement?.phase === 'complete' ? undefined : this.config.serverReplacement;
    if (operation?.phase === 'activating' && operation.serverId === serverId) {
      await this.completeServerActivation(operation);
      return;
    }
    if (operation && (operation.serverId !== serverId || !['ready', 'switching'].includes(operation.phase))) {
      throw new Error('Finish the current server operation first.');
    }

    const selectedServer = this.config.servers.records.find(server => server.id === serverId);
    if (!selectedServer?.details) throw new Error('Wait for this server to finish preparing.');

    const activeId = this.config.servers.activeId;
    if (!activeId || activeId === serverId) throw new Error('Choose a different server from the active server.');
    if (operation && operation.fromServerId !== activeId) throw new Error('The active server has changed.');

    if (
      selectedServer.details.ipAddress === this.config.serverDetails.ipAddress &&
      (selectedServer.details.sshPort ?? 22) === (this.config.serverDetails.sshPort ?? 22)
    ) {
      throw new Error('The selected record points to the active server.');
    }

    if (
      selectedServer.details.type === ServerType.LocalComputer &&
      this.config.serverDetails.type === ServerType.LocalComputer &&
      selectedServer.details.localVmId === this.config.serverDetails.localVmId
    ) {
      throw new Error('The selected record points to the active local server.');
    }

    this.isRunning = true;
    let source: ServerAdmin | undefined;
    let replacementConnection: SSHConnection | undefined;

    try {
      await this.replacementRefresh?.catch(() => undefined);
      const sourceConnection = await SSH.getOrCreateConnection(this.config.serverDetails);
      source = new ServerAdmin(sourceConnection, this.config.serverDetails);
      let replacementDetails = selectedServer.details;
      if (replacementDetails.type === ServerType.LocalComputer) {
        const localMachine = await LocalMachine.activate(replacementDetails.localVmId);
        if (!localMachine) throw new Error('This local server no longer exists. Delete its app record.');
        replacementDetails = { ...replacementDetails, ipAddress: '127.0.0.1', sshPort: localMachine.sshPort };
        this.config.servers = {
          ...this.config.servers,
          records: this.config.servers.records.map(server =>
            server.id === serverId ? { ...server, details: replacementDetails } : server,
          ),
        };
        await this.config.save();
      }

      replacementConnection = new SSHConnection(replacementDetails, this.walletKeys);
      await this.fns.publishOwnServer?.();
      await this.saveActiveDigitalOceanId();
      await replacementConnection.connect(3);
      const replacement = new ServerAdmin(replacementConnection, replacementDetails);
      const accountAddress = await replacement.downloadAccountAddress();
      if (accountAddress !== this.walletKeys.miningBotAddress) {
        throw new Error('This server belongs to a different account.');
      }

      this.config.serverReplacement = { fromServerId: activeId, serverId, phase: 'switching' };
      await this.config.save();

      await replacement.stopForReplacement({ requireCleanBotExit: false });
      await source.stopForReplacement();

      const backupPath = await source.downloadBackup();
      if (!backupPath) throw new Error('The active server did not produce a final backup.');
      await replacement.restoreBackup(backupPath);
      await replacement.removeLogStep(InstallStepKey.MiningLaunch);

      const previousDetails = this.config.serverDetails;
      await this.adoptServer(selectedServer, replacementDetails);
      await SSH.closeConnection(previousDetails);
    } catch (error) {
      const operation = this.config.serverReplacement;
      if (operation?.phase === 'switching' && source) {
        // A previous desktop session may already have stopped the active server.
        await source.resumeAfterReplacementFailure();
        this.config.serverReplacement = { ...operation, phase: 'ready' };
        try {
          await this.config.save();
        } catch (saveError) {
          this.config.serverReplacement = operation;
          throw saveError;
        }
      }
      throw error;
    } finally {
      this.isRunning = false;
      await replacementConnection?.close(true);
    }
  }

  public async deleteServer(serverId: string, options: { fromAppOnly?: boolean } = {}): Promise<void> {
    await this.installer.isLoadedPromise;
    if (this.installer.isRunning || this.isRunning || this.isRestarting) {
      throw new Error('Wait for the current server operation to finish.');
    }
    if (this.config.servers.activeId === serverId)
      throw new Error('Switch to another server before deleting the active server.');

    const operation = this.config.serverReplacement;
    if (operation?.phase === 'switching' || operation?.phase === 'activating')
      throw new Error('Finish switching servers before deleting a server.');

    const record = this.config.servers.records.find(server => server.id === serverId);
    if (!record) throw new Error('This server is no longer saved.');

    this.isRunning = true;
    try {
      if (!options.fromAppOnly) await this.deleteServerResource(record);

      const previous = this.config.servers;
      this.config.servers = { ...previous, records: previous.records.filter(server => server.id !== serverId) };
      if (
        operation?.serverId === serverId ||
        (operation?.phase === 'complete' && operation.fromServerId === serverId)
      ) {
        this.config.resetField('serverReplacement');
      }

      try {
        await this.config.save();
      } catch (error) {
        this.config.servers = previous;
        this.config.serverReplacement = operation;
        throw error;
      }
    } finally {
      this.isRunning = false;
    }
  }

  private async completeServerActivation(operation: NonNullable<Config['serverReplacement']>): Promise<void> {
    if (this.config.servers.activeId !== operation.serverId) throw new Error('The active server has changed.');
    if (!this.config.isServerInstalled) throw new Error('The server is still being activated.');

    this.isRunning = true;
    this.replacementError = '';
    try {
      await this.fns.publishOwnServer?.();
      if (!this.config.serverDetails.bootstrapEndpointSequence) {
        throw new Error('The server endpoint has not been published. Fund the primary account and retry.');
      }

      this.config.serverReplacement = { ...operation, phase: 'complete' };
      try {
        await this.config.save();
      } catch (error) {
        this.config.serverReplacement = operation;
        throw error;
      }
    } catch (error) {
      this.replacementError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.isRunning = false;
    }
  }

  private async adoptServer(record: IConfigServerRecord, details: IConfigServerDetails): Promise<void> {
    const previous = {
      servers: this.config.servers,
      serverAdd: this.config.serverAdd,
      isServerInstalled: this.config.isServerInstalled,
      serverInstaller: this.config.serverInstaller,
      serverReplacement: this.config.serverReplacement,
    };
    const selectedDetails = {
      ...details,
      bootstrapEndpointIndex: this.config.serverDetails.bootstrapEndpointIndex ?? 0,
    };
    delete selectedDetails.bootstrapEndpointSequence;

    try {
      this.config.servers = {
        activeId: record.id,
        records: previous.servers.records.map(server =>
          server.id === record.id ? { ...server, details: selectedDetails } : server,
        ),
      };
      this.config.serverAdd = record.serverAdd;
      this.config.isServerInstalled = false;
      this.config.resetField('serverInstaller');
      this.config.serverReplacement = {
        fromServerId: previous.servers.activeId!,
        serverId: record.id,
        phase: 'activating',
      };
      await this.config.save();
    } catch (error) {
      Object.assign(this.config, previous);
      throw error;
    }
  }

  private async deleteServerResource(record: IConfigServerRecord): Promise<void> {
    const { id, details, serverAdd } = record;
    const active = this.config.serverDetails;
    const apiKey = this.config.digitalOceanApiKey;

    if ((details?.type === ServerType.DigitalOcean || serverAdd.digitalOcean) && apiKey) {
      const dropletId =
        details?.digitalOceanDropletId ?? (await MiningMachine.findDigitalOceanDropletId(apiKey, `argon-server-${id}`));
      if (!dropletId) throw new Error('The saved DigitalOcean server could not be identified.');
      if (
        dropletId === active.digitalOceanDropletId ||
        (details?.ipAddress && details.ipAddress === active.ipAddress)
      ) {
        throw new Error('This record points to the active server.');
      }
      await MiningMachine.deleteDigitalOceanServer(apiKey, dropletId);
      return;
    }

    if (details?.type === ServerType.LocalComputer || serverAdd.localComputer) {
      const localVmId = details ? details.localVmId : id;
      if (active.type === ServerType.LocalComputer && active.localVmId === localVmId) {
        throw new Error('This record points to the active local server.');
      }
      await LocalMachine.remove(localVmId);
      return;
    }

    throw new Error('This server cannot be deleted automatically.');
  }

  private async saveActiveDigitalOceanId(): Promise<void> {
    const details = this.config.serverDetails;
    const apiKey = this.config.digitalOceanApiKey;
    if (details.type !== ServerType.DigitalOcean || details.digitalOceanDropletId || !apiKey) return;
    let dropletId: string | undefined;
    try {
      dropletId = await MiningMachine.findDigitalOceanDropletId(
        apiKey,
        this.walletKeys.miningBotAddress,
        details.ipAddress,
      );
    } catch {
      return;
    }
    if (!dropletId) return;
    this.config.serverDetails = { ...details, digitalOceanDropletId: dropletId };
    await this.config.save();
  }
}
