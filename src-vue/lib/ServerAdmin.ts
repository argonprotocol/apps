import { z } from 'zod';
import { parse as parseEnv } from 'dotenv';
import {
  BiddingRulesSchema,
  type IBiddingRules,
  type IBotStateFile,
  JsonExt,
  NetworkConfig,
  toComposeProjectName,
} from '@argonprotocol/apps-core';
import { SSHConnection } from './SSHConnection';
import { DEPLOY_ENV_FILE, INSTANCE_NAME, NETWORK_NAME, SERVER_ENV_VARS } from './Env.ts';
import { KeyringPair$Json } from '@argonprotocol/mainchain';
import { IConfigServerDetails, InstallStepKey } from '../interfaces/IConfig';
import { appConfigDir, join, tempDir } from '@tauri-apps/api/path';
import { exists, mkdir, readDir, remove, rename, stat } from '@tauri-apps/plugin-fs';
import { LocalMachine } from './LocalMachine.ts';
import type { ServerApiClient } from './ServerApiClient.ts';

export enum InstallStepStatusType {
  Pending = 'Pending',
  Started = 'Started',
  Finished = 'Finished',
  Failed = 'Failed',
}

export interface IInstallStepStatuses {
  [key: string]: InstallStepStatusType;
}

export type ServerInstallManifest = { version: number } & Pick<IConfigServerDetails, 'type' | 'workDir'>;

const installStepStatusPriorityByType: Record<InstallStepStatusType, number> = {
  [InstallStepStatusType.Pending]: 0,
  [InstallStepStatusType.Started]: 1,
  [InstallStepStatusType.Finished]: 2,
  [InstallStepStatusType.Failed]: 3,
};
export const DOCKER_COMPOSE_PROJECT_NAME = toComposeProjectName(INSTANCE_NAME, NETWORK_NAME);
const DEV_DOCKER_SERVER_ENV_KEYS = [
  'ARGON_ARCHIVE_NODE',
  'ARGON_BOOTNODES',
  'BITCOIN_ADDNODE',
  'NOTEBOOK_ARCHIVE_HOSTS',
] as const;
const TROUBLESHOOTING_COLLECTION_EXPECTED_MS = 30e3;
const TROUBLESHOOTING_COLLECTION_TIMEOUT_MS = 180e3;

export class BiddingRulesUpgradeRequiredError extends Error {}

export class ServerAdmin {
  private readonly connection: SSHConnection;
  private readonly serverDetails: IConfigServerDetails;

  constructor(connection: SSHConnection, serverDetails: IConfigServerDetails) {
    this.connection = connection;
    this.serverDetails = serverDetails;
  }

  private get workDir() {
    return this.serverDetails.workDir;
  }

  private get shellWorkDir(): string {
    if (this.workDir === '~') return '~';
    const escaped = this.workDir.replaceAll("'", "'\\''");
    return escaped.startsWith('~/') ? `~/'${escaped.slice(2)}'` : `'${escaped}'`;
  }

  private get installerScriptPath() {
    return `${this.workDir}/server/scripts/installer.sh`;
  }

  public static async virtualMachineFolder(localVmId?: string): Promise<string> {
    const path = await LocalMachine.directory(localVmId);
    // Docker's Linux daemon needs forward slashes and /c/ for a Windows C: drive.
    return path.replace(/\\/g, '/').replace(/^([A-Z]):\//i, (_match, drive: string) => `/${drive.toLowerCase()}/`);
  }

  public async restartHost(
    serverApi: ServerApiClient,
    beforeReboot?: (connection: SSHConnection) => boolean | Promise<boolean>,
  ): Promise<boolean> {
    const [boot, bootStatus] = await this.connection.runCommandWithTimeout('cat /proc/sys/kernel/random/boot_id', 10e3);
    if (bootStatus !== 0 || !boot.trim())
      throw new Error('Could not read the host boot ID. Check the server connection and retry.');
    const previousBoot = boot.trim();
    await this.downloadBackup();
    if (beforeReboot && !(await beforeReboot(this.connection))) return false;
    await this.assertNoSecurityUpdatesRunning();

    // A disconnect can mean reboot was accepted. Verify it without replaying the request.
    const result = await this.connection
      .runCommandWithTimeout('sudo systemctl --check-inhibitors=yes reboot', 45e3, 0)
      .catch(() => undefined);
    if (result && result[1] !== 0) throw new Error(result[0].trim());
    await this.connection.close().catch(() => undefined);
    await this.waitForHostRestart(serverApi, previousBoot);
    return true;
  }

  public async startSecurityUpdates(): Promise<string | undefined> {
    const { default: securityUpdatesScript } = await import('../../server/scripts/security_updates.sh?raw');
    const source = "'" + securityUpdatesScript.replaceAll("'", "'\\''") + "'";
    let result: [string, number];
    try {
      result = await this.connection.runCommandWithTimeout(
        `sudo -n bash -c ${source} -- start ${this.shellWorkDir}/server/scripts/server_status.sh`,
        60e3,
        0,
      );
    } catch {
      // The host may have accepted the command. Its maintenance report confirms the invocation.
      await this.connection.close().catch(() => undefined);
      return;
    }
    const [output, code] = result;
    if (code !== 0) {
      const error = z.object({ error: z.string() }).safeParse(JSON.parse(output || '{}'));
      throw new Error(error.success ? error.data.error : 'Could not start security updates. Check server access.');
    }
    return z.object({ invocation: z.string().min(1) }).parse(JSON.parse(output)).invocation;
  }

  public async assertNoSecurityUpdatesRunning(): Promise<void> {
    // This guard must work even when optional updater tools are absent.
    // Root can query systemd's private socket when the host has no D-Bus service.
    const [output, code] = await this.connection.runCommandWithTimeout(
      'sudo -n systemctl show argon-security-updates.service --property=LoadState,ActiveState,SubState',
      10e3,
    );
    const fields = Object.fromEntries(
      output
        .trim()
        .split('\n')
        .map(line => line.split('=')),
    );
    if (fields.LoadState === 'not-found') return;
    if (code !== 0 || !['dead', 'failed', 'exited'].includes(fields.SubState))
      throw new Error('Wait for security updates to finish, or reconnect to confirm their status.');
  }

  public async waitForHostRestart(serverApi: ServerApiClient, previousBoot?: string): Promise<void> {
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5_000));
      try {
        await this.connection.connect(0);
        if (previousBoot) {
          const [boot, status] = await this.connection.runCommandWithTimeout(
            'cat /proc/sys/kernel/random/boot_id',
            10e3,
          );
          if (status !== 0 || !boot.trim() || boot.trim() === previousBoot) continue;
        }
        if (!(await serverApi.isGatewayReady())) continue;
        // Reporting is informational; its failure cannot undo a confirmed restart.
        await this.connection
          .runCommandWithTimeout(`sudo bash ${this.workDir}/server/scripts/server_status.sh`, 45e3)
          .catch(() => undefined);
        return;
      } catch {
        await this.connection.close().catch(() => undefined);
      }
    }
    throw new Error('Could not confirm the server restarted. Check the server connection before trying again.');
  }

  public async isConnected(): Promise<boolean> {
    const [output] = await this.connection.runCommandWithTimeout('pwd', 10e3);
    return !!output;
  }

  public async uploadInstallManifest(): Promise<void> {
    const manifest = JsonExt.stringify(
      {
        version: 1,
        type: this.serverDetails.type,
        workDir: this.serverDetails.workDir,
      },
      2,
    );
    // A reloaded installer may wait behind the previous core archive upload on the shared transfer connection.
    await this.connection.uploadFileWithTimeout(manifest, '~/.argon-server.json', 130e3);
  }

  public async downloadInstallManifest(): Promise<ServerInstallManifest | undefined> {
    const [rawManifest] = await this.connection.runCommandWithTimeout(
      'cat ~/.argon-server.json 2>/dev/null || true',
      10e3,
    );
    if (!rawManifest.trim()) return;

    const manifest = JsonExt.parse<ServerInstallManifest>(rawManifest);
    if (manifest.version !== 1) {
      throw new Error(`Unsupported Argon server install manifest version: ${manifest.version}`);
    }

    return manifest;
  }

  public async getAvailableDiskBytes(): Promise<number> {
    const [output, code] = await this.connection.runCommandWithTimeout(
      `df -Pk "$HOME" | awk 'NR == 2 { print $4; found=1 } END { if (!found) exit 1 }'`,
      10e3,
    );
    const availableKilobytesText = output.trim();
    const availableKilobytes = Number(availableKilobytesText);
    if (code !== 0 || !availableKilobytesText || !Number.isSafeInteger(availableKilobytes) || availableKilobytes < 0) {
      throw new Error('Could not determine available server disk space');
    }

    return availableKilobytes * 1024;
  }

  public async uploadAccountAddress(address: string): Promise<void> {
    await this.connection.uploadFileWithTimeout(address, `${this.workDir}/account`, 10e3);
  }

  public async checkProvisioningAccount(accountAddress: string): Promise<boolean> {
    const [output, status] = await this.connection.runCommandWithTimeout(
      `if [ -e ${this.workDir}/config/walletMiningBot.json ] || [ -e ${this.workDir}/config/walletVaultDelegate.json ] || [ -s ${this.workDir}/config/.env.security ]; then exit 1; fi
if [ -s ${this.workDir}/account ]; then cat ${this.workDir}/account;
elif [ -e ${this.workDir}/server ] || [ -e ${this.workDir}/config ] || [ -e ${this.workDir}/data ]; then exit 1; fi`,
      10e3,
    );
    if (status !== 0) throw new Error('Provisioning requires an unused server or a previous keyless installation.');
    const owner = output.trim();
    if (owner && owner !== accountAddress) throw new Error('This server belongs to a different account.');
    return owner === accountAddress;
  }

  public async downloadBackup(
    options: { bestEffort?: boolean; onSkipped?: (files: string[]) => void } = {},
  ): Promise<string | undefined> {
    await this.assertNoSecurityUpdatesRunning();
    const shasum = await this.downloadRemoteShasum();
    const script = `${this.shellWorkDir}/server/scripts/server_backup.sh`;
    let command = `sudo bash ${script} create`;
    if (options.bestEffort) {
      const { default: backupScript } = await import('../../server/scripts/server_backup.sh?raw');
      const source = "'" + backupScript.replaceAll("'", "'\\''") + "'";
      command = `sudo -n timeout --kill-after=45s 240s bash -c ${source} -- create --best-effort ${this.shellWorkDir}`;
    }
    const [output, status] = await this.connection.runCommandWithTimeout(command, 300e3, 0);
    const skipped = [...output.matchAll(/^Skipped backup file: (.+)$/gm)].map(match => match[1]);
    if (skipped.length) options.onSkipped?.(skipped);
    if (status !== 0) throw new Error(`Could not create a backup: ${output.trim()}`);
    if (/^No application data to back up\.$/m.test(output)) return;

    const archive = output.match(/^Backup ready: (\/.+\.tar\.gz)$/m)?.[1];
    if (!archive) throw new Error('The server did not return a backup archive.');
    const expectedBytes = Number(output.match(/^Backup bytes: *(\d+) *$/m)?.[1]);
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
      throw new Error('The server did not return a valid backup size.');
    }

    const backupDir = await ServerAdmin.getBackupDirectory();
    await mkdir(backupDir, { recursive: true });
    const release = shasum.match(/\sserver-([A-Za-z0-9._+-]+)\.tar\.gz$/)?.[1] ?? 'unknown';
    const filename = archive
      .split('/')
      .at(-1)!
      .replace('argon-server-databases-', `argon-server-databases-${release}-`);
    const destination = await join(backupDir, filename);
    const pending = `${destination}.partial`;
    try {
      await this.connection.downloadFileWithTimeout(archive, pending, () => undefined, 300e3);
      if ((await stat(pending)).size !== expectedBytes) throw new Error('Backup download is incomplete.');
      await rename(pending, destination);
    } catch (error) {
      await remove(pending).catch(() => undefined);
      throw error;
    }
    return destination;
  }

  public static async listBackups(): Promise<string[]> {
    const directory = await this.getBackupDirectory();
    if (!(await exists(directory))) return [];

    const entries = await readDir(directory);
    const backups = await Promise.all(
      entries
        .filter(
          entry => entry.isFile && entry.name.startsWith('argon-server-databases-') && entry.name.endsWith('.tar.gz'),
        )
        .map(async entry => {
          const path = await join(directory, entry.name);
          const modifiedAt = (await stat(path)).mtime?.getTime() ?? 0;
          return { path, modifiedAt };
        }),
    );
    return backups.sort((a, b) => b.modifiedAt - a.modifiedAt).map(backup => backup.path);
  }

  public async uploadBackup(localPath: string): Promise<string> {
    const [directory, status] = await this.connection.runCommandWithTimeout(
      `mkdir -p ${this.workDir}/backups && cd ${this.workDir}/backups && pwd`,
      10e3,
    );
    if (status !== 0) throw new Error(`Could not prepare the backup directory: ${directory.trim()}`);
    const archive = `${directory.trim()}/replacement.tar.gz`;
    await this.connection.uploadLocalFileWithTimeout(localPath, archive, 300e3);
    const [bytes, sizeStatus] = await this.connection.runCommandWithTimeout(
      `wc -c < '${archive.replaceAll("'", "'\\''")}'`,
      10e3,
    );
    if (sizeStatus !== 0 || Number(bytes.trim()) !== (await stat(localPath)).size) {
      throw new Error('Backup upload is incomplete.');
    }
    return archive;
  }

  public async restoreBackup(localPath: string): Promise<void> {
    const archive = await this.uploadBackup(localPath);
    const [output, status] = await this.connection.runCommandWithTimeout(
      `sudo bash ${this.workDir}/server/scripts/server_backup.sh restore '${archive.replaceAll("'", "'\\''")}' --replace`,
      300e3,
    );
    if (status !== 0) throw new Error(`Could not restore the backup: ${output.trim()}`);
  }

  public async stopForReplacement(options: { requireCleanBotExit?: boolean } = {}): Promise<void> {
    await this.assertNoSecurityUpdatesRunning();
    if (options.requireCleanBotExit === false) {
      await this.stopBotDocker();
    } else {
      await this.stopBotForBackup();
    }

    const [output, status] = await this.runComposeCommand('stop router argon-miner', 60e3);
    if (status !== 0) throw new Error(`Could not stop the server: ${output.trim()}`);
  }

  public async resumeAfterReplacementFailure(): Promise<void> {
    const [output, status] = await this.runComposeCommand('up -d --no-deps router argon-miner bot', 60e3);
    if (status !== 0) throw new Error(`Could not restart the current server: ${output.trim()}`);
  }

  public async downloadTroubleshootingPackage(onProgress: (progress: number) => void): Promise<string> {
    let totalProgress = 5;
    onProgress(totalProgress);
    const collectionStartedAt = Date.now();
    const collectionProgressTimer = setInterval(() => {
      const elapsedRatio = (Date.now() - collectionStartedAt) / TROUBLESHOOTING_COLLECTION_EXPECTED_MS;
      totalProgress = 5 + 18 * (1 - Math.exp(-elapsedRatio));
      onProgress(totalProgress);
    }, 1e3);
    let output = '';

    try {
      [output] = await this.connection.runCommandWithTimeout(
        `sudo ${this.workDir}/server/scripts/create_troubleshooting_gz.sh`,
        TROUBLESHOOTING_COLLECTION_TIMEOUT_MS,
        0,
      );
    } finally {
      clearInterval(collectionProgressTimer);
    }

    const file = output.match(/Bundle ready: (.+\.tar\.gz)/);
    if (!file || !file[1]) {
      console.error('Failed to create troubleshooting package:', output);
      throw new Error(`Failed to create troubleshooting package: ${output.trim() || 'No script output was returned'}`);
    }
    totalProgress = 25;
    onProgress(totalProgress);
    const filename = file[1].trim();
    const localFilename = filename.split('/').pop() || 'troubleshooting.tar.gz';
    const tmp = await tempDir();
    const downloadPath = await join(tmp, localFilename);
    console.info(`Downloading troubleshooting package: ${filename} to ${tmp}`);
    await this.connection.downloadFileWithTimeout(
      file[1],
      downloadPath,
      x => {
        const downloadPercent = Math.min(75, x * 0.75);
        onProgress(25 + downloadPercent); // 25% for creation, 75% for download
      },
      300e3,
    );
    return downloadPath;
  }

  public async downloadAccountAddress(): Promise<string> {
    const [address] = await this.connection.runCommandWithTimeout(
      `cat ${this.workDir}/account 2>/dev/null || true`,
      10e3,
    );
    return address.trim();
  }

  public async assertBiddingRulesSupport(requiresHighBidOverride = false): Promise<void> {
    const runningContainer = await this.getRunningBotContainerId();
    if (runningContainer) {
      const [version, code] = await this.connection.runCommandWithTimeout(
        `sudo docker exec ${runningContainer} node -p 'require("./package.json").biddingRulesVersion'`,
        10e3,
      );
      if (code === 0 && version.trim() === '2') {
        if (!requiresHighBidOverride) return;
        const [overrideVersion, overrideCode] = await this.connection.runCommandWithTimeout(
          `sudo docker exec ${runningContainer} node -p 'require("./package.json").highBidOverrideVersion'`,
          10e3,
        );
        if (overrideCode === 0 && overrideVersion.trim() === '1') return;
      }
    } else {
      // A stopped bot starts with --build, so the uploaded bundle determines its next policy version.
      const [manifest] = await this.connection.runCommandWithTimeout(
        `cat ${this.workDir}/server/bot/package.json 2>/dev/null || true`,
        10e3,
      );
      try {
        const { highBidOverrideVersion } = z
          .object({ biddingRulesVersion: z.literal(2), highBidOverrideVersion: z.literal(1).optional() })
          .parse(JsonExt.parse(manifest));
        if (highBidOverrideVersion === 1 || !requiresHighBidOverride) return;
      } catch {
        // An absent or older bundle requires the coordinated server upgrade.
      }
    }
    throw new BiddingRulesUpgradeRequiredError(
      requiresHighBidOverride
        ? 'Upgrade your mining server before setting a high bid for today.'
        : 'Upgrade your mining server before saving return-based bidding settings.',
    );
  }

  public async uploadBiddingRules(biddingRules: IBiddingRules): Promise<void> {
    await this.assertBiddingRulesSupport(!!biddingRules.highBidOverride);
    const biddingRulesStr = JsonExt.stringify(BiddingRulesSchema.parse(biddingRules), 2);
    await this.connection.uploadFileWithTimeout(biddingRulesStr, `${this.workDir}/config/biddingRules.json`, 20e3);
  }

  public async downloadBiddingRules(): Promise<IBiddingRules | undefined> {
    const [biddingRulesRaw] = await this.connection.runCommandWithTimeout(
      `cat ${this.workDir}/config/biddingRules.json 2>/dev/null || true`,
      20e3,
    );
    if (!biddingRulesRaw) return;

    return BiddingRulesSchema.parse(JsonExt.parse(biddingRulesRaw));
  }

  public async downloadConfigState(): Promise<{
    biddingRules: IBiddingRules | undefined;
    oldestFrameIdToSync?: number;
    ethereumBeaconApiUrl?: string;
    ethereumExecutionRpcUrl?: string;
    hasMiningBids?: boolean;
    hasMiningSeats?: boolean;
  }> {
    const [biddingRules, envState, botState] = await Promise.all([
      this.downloadBiddingRules(),
      this.downloadEnvState(),
      this.readBotState(),
    ]);

    return {
      biddingRules,
      ...envState,
      oldestFrameIdToSync: getBotSyncStartFrame(botState, envState.oldestFrameIdToSync),
      hasMiningBids: botState?.hasMiningBids,
      hasMiningSeats: botState?.hasMiningSeats,
    };
  }

  public async uploadEnvState(envState: {
    watchOnly?: boolean;
    oldestFrameIdToSync: number;
    miningFundingAccountId: string;
    miningBidProxyAccountId?: string;
    vaultOperatorAddress: string;
    operatorAccountId: string;
    routerRestoreKey?: string;
    routerBootstrapEndpointSecret?: string;
    ethereumBeaconApiUrl?: string;
    ethereumExecutionRpcUrl?: string;
  }): Promise<void> {
    const {
      watchOnly,
      oldestFrameIdToSync,
      miningFundingAccountId,
      miningBidProxyAccountId,
      vaultOperatorAddress,
      operatorAccountId,
      routerRestoreKey,
      routerBootstrapEndpointSecret,
      ethereumBeaconApiUrl: configuredBeaconApiUrl,
      ethereumExecutionRpcUrl: configuredExecutionRpcUrl,
    } = envState;
    const lines = [
      `OLDEST_FRAME_ID_TO_SYNC=${oldestFrameIdToSync || ''}`,
      `MINING_FUNDING_ACCOUNT_ID=${miningFundingAccountId}`,
      `VAULT_OPERATOR_ADDRESS=${vaultOperatorAddress}`,
      `OPERATOR_ACCOUNT_ID=${operatorAccountId}`,
    ];
    if (watchOnly) lines.push('BOT_WATCH_ONLY=true');
    if (miningBidProxyAccountId) lines.push(`MINING_BID_PROXY_ACCOUNT_ID=${miningBidProxyAccountId}`);
    if (routerRestoreKey) lines.push(`ROUTER_RESTORE_KEY=${routerRestoreKey}`);
    if (routerBootstrapEndpointSecret) {
      lines.push(`ROUTER_BOOTSTRAP_ENDPOINT_SECRET=${routerBootstrapEndpointSecret}`);
    }
    const ethereumBeaconApiUrl = configuredBeaconApiUrl?.trim();
    const ethereumExecutionRpcUrl = configuredExecutionRpcUrl?.trim();

    if (configuredBeaconApiUrl === '') {
      lines.push('ETHEREUM_BEACON_API_URL=');
    } else if (ethereumBeaconApiUrl) {
      lines.push(`ETHEREUM_BEACON_API_URL=${ethereumBeaconApiUrl}`);
    }
    if (ethereumExecutionRpcUrl) {
      lines.push(`ETHEREUM_EXECUTION_RPC_URL=${ethereumExecutionRpcUrl}`);
    }

    const envStateStr = `${lines.join('\n')}\n`;
    await this.connection.uploadFileWithTimeout(envStateStr, `${this.workDir}/config/.env.state`, 10e3);
  }

  public async downloadEnvState(): Promise<{
    oldestFrameIdToSync?: number;
    ethereumBeaconApiUrl?: string;
    ethereumExecutionRpcUrl?: string;
  }> {
    const [envStateRaw] = await this.connection.runCommandWithTimeout(
      `cat ${this.workDir}/config/.env.state 2>/dev/null || true`,
      10e3,
    );
    const envState = envStateRaw ? parseEnv(envStateRaw) : {};
    const hasBeaconApiUrl = 'ETHEREUM_BEACON_API_URL' in envState;
    const hasOldestFrameIdToSync = 'OLDEST_FRAME_ID_TO_SYNC' in envState;
    return {
      oldestFrameIdToSync: hasOldestFrameIdToSync ? Number(envState.OLDEST_FRAME_ID_TO_SYNC || '0') : undefined,
      ethereumBeaconApiUrl: hasBeaconApiUrl ? (envState.ETHEREUM_BEACON_API_URL?.trim() ?? '') : undefined,
      ethereumExecutionRpcUrl: envState.ETHEREUM_EXECUTION_RPC_URL?.trim() || undefined,
    };
  }

  public async getDataDir(service: string): Promise<string> {
    const [output, code] = await this.runComposeCommand(
      `config ${service} --format json 2>/dev/null | jq -er '.services.["${service}"].volumes[0].source'`,
      10e3,
    );
    const dataDir = output.trim();
    if (code !== 0 || !dataDir.startsWith('/') || dataDir.includes('\n') || dataDir.includes('\r')) {
      throw new Error(`Invalid data directory returned for ${service}`);
    }

    if (this.connection.isDockerHostProxy) {
      const hostAppDir = `${await ServerAdmin.virtualMachineFolder(this.serverDetails.localVmId)}/app/`;
      if (!dataDir.startsWith(hostAppDir)) throw new Error(`Data directory is outside the local server: ${dataDir}`);
      return `${this.workDir}/${dataDir.slice(hostAppDir.length)}`;
    }
    return dataDir;
  }

  public async cleanDirectory(directory: string): Promise<void> {
    if (!directory.startsWith('/') || directory === '/' || directory.includes('\n') || directory.includes('\r')) {
      throw new Error('Invalid directory to clean');
    }
    console.info(`Cleaning directory: ${directory}`);
    const [output, status] = await this.connection.runCommandWithTimeout(
      `sudo find "${directory}" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +`,
      60e3,
    );
    if (status !== 0) throw new Error(`Could not clean directory ${directory}: ${output.trim()}`);
  }

  public async stopMiningDockers(): Promise<void> {
    await this.runComposeCommand(`stop argon-miner`);
  }

  public async startMiningDockers(): Promise<void> {
    await this.runComposeCommand(`up argon-miner -d`, 60e3);
  }

  public async resyncMiner(): Promise<void> {
    const dataDir = await this.getDataDir('argon-miner');
    const chainDataDir = `${dataDir}/chains`;
    await this.stopMiningDockers();
    console.info(`Wiping Argon chain data directory: ${chainDataDir}`);
    await this.cleanDirectory(chainDataDir);
    await this.removeLogStep(InstallStepKey.ArgonInstall);
    await this.startMiningDockers();
  }

  public async stopBitcoinDocker(): Promise<void> {
    await this.runComposeCommand(`stop bitcoin-node`, 60e3);
  }

  public async startBitcoinDocker(): Promise<void> {
    await this.runComposeCommand(`up bitcoin-node -d`, 60e3);
  }

  public async resyncBitcoin(): Promise<void> {
    const dataDir = await this.getDataDir('bitcoin-node');
    await this.stopBitcoinDocker();
    console.info(`Wiping Bitcoin data directory: ${dataDir}`);
    await this.cleanDirectory(dataDir);
    await this.removeLogStep(InstallStepKey.BitcoinInstall);
    await this.startBitcoinDocker();
  }

  public async resyncBot(): Promise<void> {
    await this.persistBotSyncStartFrame();
    const [container, status] = await this.runComposeCommand('--profile=all ps --status running -q bot');
    if (status !== 0) throw new Error(`Could not check whether the bot is running: ${container.trim()}`);
    const wasRunning = Boolean(container.trim());
    if (wasRunning) await this.stopBotForBackup();

    try {
      await this.downloadBackup();
    } catch (error) {
      if (wasRunning) {
        const [output, startStatus] = await this.runComposeCommand('start bot');
        if (startStatus !== 0) throw new Error(`${String(error)}. Could not resume the bot: ${output.trim()}`);
      }
      throw error;
    }

    await this.deleteBotStorageFiles();
    await this.startBotDocker();
  }

  public async stopBotDocker(): Promise<void> {
    const [output, status] = await this.runComposeCommand(`stop bot`, 150e3);
    if (status !== 0) throw new Error(`Could not stop bot: ${output.trim()}`);
  }

  public async stopBotDockerIfRunning(): Promise<void> {
    const containerId = await this.getRunningBotContainerId();
    if (!containerId) return;

    // Interrupted core uploads may leave no Compose file, but the old container must still stop.
    const [output, status] = await this.connection.runCommandWithTimeout(`sudo docker stop ${containerId}`, 150e3);
    if (status !== 0) throw new Error(`Could not stop bot: ${output.trim()}`);
  }

  public async startBotDocker(): Promise<void> {
    // Recreate the bot so env_file changes are re-read.
    const [output, status] = await this.runComposeCommand(`up -d --no-deps --force-recreate --build bot`, 180e3);
    if (status !== 0) throw new Error(`Could not start bot: ${output.trim()}`);
  }

  public async restartDocker(): Promise<void> {
    await this.runComposeCommand(`restart argon-miner bitcoin-node`, 10e3);
    await this.startBotDocker();
  }

  public async uploadMiningSessionConfig(envSecurity: { sessionMiniSecret?: string }): Promise<void> {
    const { sessionMiniSecret } = envSecurity;
    const envSecurityStr = sessionMiniSecret ? `SESSION_MINI_SECRET="${sessionMiniSecret}"\n` : '';
    await this.connection.uploadFileWithTimeout(envSecurityStr, `${this.workDir}/config/.env.security`, 10e3);
  }

  public async uploadMiningBotWallet(miningBotWalletJson: KeyringPair$Json): Promise<void> {
    const miningBotWalletStringified = JsonExt.stringify(miningBotWalletJson, 2);
    await this.connection.uploadFileWithTimeout(
      miningBotWalletStringified,
      `${this.workDir}/config/walletMiningBot.json`,
      10e3,
    );
  }

  public async uploadVaultDelegateWallet(delegateWalletJson: KeyringPair$Json): Promise<void> {
    const delegateWalletStringified = JsonExt.stringify(delegateWalletJson, 2);
    await this.connection.uploadFileWithTimeout(
      delegateWalletStringified,
      `${this.workDir}/config/walletVaultDelegate.json`,
      10e3,
    );
  }

  public async removeAllLogFiles(): Promise<void> {
    await this.connection.runCommandWithTimeout(`rm -rf ${this.workDir}/logs/*`, 60e3);
  }

  public async removeLogStep(stepKey: string): Promise<void> {
    const [output, status] = await this.connection.runCommandWithTimeout(
      `rm -f ${this.workDir}/logs/step-${stepKey}.*`,
      60e3,
    );
    if (status !== 0) throw new Error(`Could not clear ${stepKey} installation status: ${output.trim()}`);
  }

  public async startInstallerScript(options: { validator?: boolean; restoreArchive?: string } = {}): Promise<void> {
    await this.assertNoSecurityUpdatesRunning();
    const remoteScriptPath = this.installerScriptPath;
    const remoteScriptLogPath = `${this.workDir}/logs/installer.log`;
    const [existingEnv] = await this.connection.runCommandWithTimeout(
      `cat ${this.workDir}/server/.env 2>/dev/null || true`,
      10e3,
    );
    const existingEnvVars = parseEnv(existingEnv);
    const composeProjectName =
      existingEnvVars.COMPOSE_PROJECT_NAME?.trim() || LocalMachine.getComposeProjectName(this.serverDetails.localVmId);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(composeProjectName)) {
      throw new Error('Invalid Docker Compose project name in the existing server configuration');
    }

    let prepareEnvCommand =
      `cd ${this.workDir}/server && cp ${DEPLOY_ENV_FILE} .env.installing` +
      ` && echo "COMPOSE_PROJECT_NAME=${composeProjectName}" >> .env.installing`;

    if (options.validator === false) prepareEnvCommand += ' && echo "ARGON_VALIDATOR_FLAG=" >> .env.installing';

    if (this.connection.isDockerHostProxy) {
      const existingBitcoinP2pPort = Number(existingEnvVars.BITCOIN_P2P_PORT);
      const existingArgonP2pPort = Number(existingEnvVars.ARGON_P2P_PORT);

      const bitcoinP2pPort =
        Number.isInteger(existingBitcoinP2pPort) && existingBitcoinP2pPort > 0 && existingBitcoinP2pPort <= 65_535
          ? existingBitcoinP2pPort
          : await LocalMachine.findAvailablePort(18445);
      const argonP2pPort =
        Number.isInteger(existingArgonP2pPort) && existingArgonP2pPort > 0 && existingArgonP2pPort <= 65_535
          ? existingArgonP2pPort
          : await LocalMachine.findAvailablePort(Math.max(30337, bitcoinP2pPort + 1));

      prepareEnvCommand += ` && echo "GATEWAY_PORT=0" >> .env.installing`;
      prepareEnvCommand += ` && echo "BITCOIN_P2P_PORT=${bitcoinP2pPort}" >> .env.installing`;
      prepareEnvCommand += ` && echo "ARGON_P2P_PORT=${argonP2pPort}" >> .env.installing`;

      if (NETWORK_NAME === 'dev-docker') {
        for (const key of DEV_DOCKER_SERVER_ENV_KEYS) {
          const value = SERVER_ENV_VARS[key];
          if (!value) {
            throw new Error(
              `Missing ${key}. Start dev-docker through yarn dev start so upstream ports can be resolved.`,
            );
          }

          prepareEnvCommand += ` && echo "${key}=${value}" >> .env.installing`;
        }
        if (SERVER_ENV_VARS.ARGON_CHAIN_SPEC_PATH) {
          prepareEnvCommand += ' && echo "ARGON_NODE_CHAIN=/data/chainspec.raw.json" >> .env.installing';
        }
      }
    } else {
      if (this.serverDetails.ipAddress) {
        prepareEnvCommand += ` && echo "GATEWAY_CERTBOT_ENABLED=true" >> .env.installing`;
        prepareEnvCommand += ` && echo "GATEWAY_CERT_IP=${this.serverDetails.ipAddress}" >> .env.installing`;
        prepareEnvCommand += ` && echo "GATEWAY_CERTBOT_HTTP_PORT=80" >> .env.installing`;
      }
      if (typeof this.serverDetails.gatewayPort === 'number') {
        prepareEnvCommand += ` && echo "GATEWAY_PORT=${this.serverDetails.gatewayPort}" >> .env.installing`;
      }
    }

    if (this.connection.isDockerHostProxy) {
      const fullVmPath = await ServerAdmin.virtualMachineFolder(this.serverDetails.localVmId);
      // sed replace all instances of ../ with the fullPath
      prepareEnvCommand += ` && sed -i -e 's|^ROOT=.*|ROOT="${fullVmPath}/app"|' .env.installing`;
    }

    prepareEnvCommand += ' && mv -f .env.installing .env';
    const [prepareOutput, prepareStatus] = await this.connection.runCommandWithTimeout(prepareEnvCommand, 10e3);
    if (prepareStatus !== 0) {
      throw new Error(`Could not prepare server configuration: ${prepareOutput.trim()}`);
    }

    if (await this.isInstallerScriptRunning()) {
      console.log('Restart the installer script: stopping existing one first');
      await this.killInstallerScript();
      // wait a bit to ensure it's stopped
      await new Promise(r => setTimeout(r, 2000));
    }
    const restoreEnv = options.restoreArchive
      ? `ARGON_RESTORE_ARCHIVE='${options.restoreArchive.replaceAll("'", "'\\''")}' `
      : '';
    const shellCommand = `${restoreEnv}IS_DOCKER_HOST_PROXY=${this.connection.isDockerHostProxy} ARGON_CHAIN=${NETWORK_NAME} nohup ${remoteScriptPath} > ${remoteScriptLogPath} 2>&1 &`;
    const [startupOutput, startupStatus] = await this.connection.runCommandWithTimeout(shellCommand, 10e3);
    if (startupStatus !== 0) throw new Error(`Could not start the installer: ${startupOutput.trim()}`);

    console.info(`started: ${shellCommand}`);
    const pid = await this.getInstallerPid();
    console.info('Installer PID:', pid);

    if (this.connection.isDockerHostProxy && NETWORK_NAME === 'dev-docker') {
      await this.ensureNotaryNetworkAlias(composeProjectName);
    }
  }

  private async ensureNotaryNetworkAlias(composeProjectName: string): Promise<void> {
    const notaryContainerId = SERVER_ENV_VARS.NOTARY_ALIAS_CONTAINER_ID?.trim();
    if (!notaryContainerId) return;

    const networkName = `${composeProjectName}-net`;
    const command =
      `sudo docker network create ${networkName} >/dev/null 2>&1 || true` +
      ` && sudo docker network connect --alias notary.localhost ${networkName} ${notaryContainerId} >/dev/null 2>&1 || true`;

    await this.connection.runCommandWithTimeout(command, 180e3);
  }

  public async createConfigDir(): Promise<void> {
    await this.connection.runCommandWithTimeout(`mkdir -p ${this.workDir}/config`, 10e3);
  }

  public async createLogsDir(): Promise<void> {
    await this.connection.runCommandWithTimeout(`mkdir -p ${this.workDir}/logs`, 10e3);
  }

  public async downloadRemoteShasum(): Promise<string> {
    const [version] = await this.connection.runCommandWithTimeout(
      `cat ${this.workDir}/server/SHASUM256 2>/dev/null || true`,
      10e3,
    );
    return version.trim();
  }

  public async isInstallerScriptRunning(): Promise<boolean> {
    return (await this.getInstallerPid()) !== undefined;
  }

  public async getInstallerPid(): Promise<string | undefined> {
    try {
      const [pid] = await this.connection.runCommandWithTimeout(
        `pid=$(cat /tmp/installer.lock 2>/dev/null || true); ps -p "$pid" >/dev/null 2>&1 && echo "$pid"`,
        10e3,
      );
      return pid?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  public async waitForGatewayPort(timeoutMs = 10 * 60e3): Promise<number | undefined> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const [endpoint, code] = await this.runComposeCommand('port nginx 443', 10e3).catch(() => ['', 1] as const);
      if (code === 0) {
        const port = endpoint
          .split('\n')
          .map(x => x.trim())
          .filter(Boolean)
          .at(-1)
          ?.match(/:(\d+)$/)?.[1];

        if (port) return Number(port);
      }

      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  public async killInstallerScript(): Promise<void> {
    try {
      const pid = await this.getInstallerPid();
      if (pid) {
        await this.connection.runCommandWithTimeout(`sudo kill -9 ${pid}`, 10e3);
        await this.connection.runCommandWithTimeout(`sudo rm /tmp/installer.lock`, 10e3);
      }
    } catch (error) {
      console.error('Error killing installer script:', error);
    }
  }

  public async downloadInstallStepStatuses(): Promise<IInstallStepStatuses> {
    const stepStatuses: IInstallStepStatuses = {};
    const [output, code] = await this.connection.runCommandWithTimeout(`ls ${this.workDir}/logs/step-*`, 10e3);
    if (code !== 0) {
      return stepStatuses;
    }

    stepStatuses[InstallStepKey.ServerConnect] = InstallStepStatusType.Finished;

    for (const filename of output.split('\n').filter(s => s)) {
      const [, key, newStatus] = filename.match(/step-(.+)\.(.+)/) || [];
      const prevStatus = stepStatuses[key] || InstallStepStatusType.Pending;
      if (!key || !newStatus) {
        continue;
      }

      const newStatusNumber = installStepStatusPriorityByType[newStatus as InstallStepStatusType];
      const prevStatusNumber = installStepStatusPriorityByType[prevStatus];

      if (newStatusNumber > prevStatusNumber) {
        stepStatuses[key] = newStatus as InstallStepStatusType;
      }
    }

    return stepStatuses;
  }

  public async extractInstallStepFailureMessage(stepKey: InstallStepKey): Promise<string> {
    const stepName = InstallStepKey[stepKey];
    const [output, code] = await this.connection.runCommandWithTimeout(
      `cat ${this.workDir}/logs/step-${stepName}.${InstallStepStatusType.Failed}`,
      10e3,
    );
    if (code === 0) {
      return output.trim();
    }
    return '';
  }

  public async deleteBotStorageFiles(): Promise<void> {
    const [output, status] = await this.connection.runCommandWithTimeout(
      `sudo rm -rf ${this.workDir}/data/argon/bot-* ${this.workDir}/data/argon/bot.sqlite*`,
      10e3,
    );
    if (status !== 0) throw new Error(`Could not delete bot storage: ${output.trim()}`);
  }

  public async persistBotSyncStartFrame(): Promise<void> {
    const [botState, [envStateRaw, envStatus]] = await Promise.all([
      this.readBotState(),
      this.connection.runCommandWithTimeout(`cat ${this.shellWorkDir}/config/.env.state`, 10e3),
    ]);
    if (envStatus !== 0) throw new Error('Could not read the server configuration before resyncing the bot.');

    const configuredFrame = parseEnv(envStateRaw).OLDEST_FRAME_ID_TO_SYNC;
    const startFrame = getBotSyncStartFrame(botState, configuredFrame ? Number(configuredFrame) : undefined);
    if (
      startFrame === undefined ||
      !Number.isSafeInteger(startFrame) ||
      startFrame < 0 ||
      (startFrame === 0 && !NetworkConfig.canFrameBeZero())
    ) {
      throw new Error('The bot has no valid recovery start frame. Its history cannot be safely resynced.');
    }
    if (configuredFrame === String(startFrame)) return;

    const line = `OLDEST_FRAME_ID_TO_SYNC=${startFrame}`;
    const updatedEnv = /^OLDEST_FRAME_ID_TO_SYNC=.*$/m.test(envStateRaw)
      ? envStateRaw.replace(/^OLDEST_FRAME_ID_TO_SYNC=.*$/m, line)
      : `${envStateRaw}${envStateRaw.endsWith('\n') ? '' : '\n'}${line}\n`;
    await this.connection.uploadFileWithTimeout(updatedEnv, `${this.workDir}/config/.env.state.resync`, 10e3);
    const [output, status] = await this.connection.runCommandWithTimeout(
      `cd ${this.shellWorkDir}/config && chmod --reference=.env.state .env.state.resync && mv -- .env.state.resync .env.state`,
      10e3,
    );
    if (status !== 0) throw new Error(`Could not retain the bot recovery start frame: ${output.trim()}`);
  }

  public async completelyWipeEverything(): Promise<void> {
    // Download first so removing a local VM cannot remove the only backup.
    await this.downloadBackup();
    const [output, status] = await this.connection.runCommandWithTimeout(
      `sudo bash ${this.workDir}/server/scripts/wipe_server.sh`,
      300e3,
    );
    if (status !== 0) throw new Error(`Could not wipe the server: ${output.trim()}`);

    if (this.connection.isDockerHostProxy) {
      await LocalMachine.remove(this.serverDetails.localVmId);
    }
  }

  public async getComposeProjectName(): Promise<string> {
    const [env] = await this.connection.runCommandWithTimeout(
      `cat ${this.workDir}/server/.env 2>/dev/null || true`,
      10e3,
    );
    const project =
      parseEnv(env).COMPOSE_PROJECT_NAME?.trim() || LocalMachine.getComposeProjectName(this.serverDetails.localVmId);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(project))
      throw new Error('Invalid Docker Compose project name in the existing server configuration');
    return project;
  }

  private async getRunningBotContainerId(): Promise<string | undefined> {
    const project = await this.getComposeProjectName();
    const [output, status] = await this.connection.runCommandWithTimeout(
      `if command -v docker >/dev/null 2>&1; then sudo docker ps --filter label=com.docker.compose.project=${project} --filter label=com.docker.compose.service=bot --format '{{.ID}}'; else exit 127; fi`,
      10e3,
    );
    if (status === 127) return;
    if (status !== 0) throw new Error('Could not check the running bidding bot. Please reconnect and try again.');
    const containerId = output.trim();
    if (!containerId) return;
    if (!/^[a-f0-9]{12,64}$/.test(containerId)) throw new Error('Unexpected bidding bot container identity.');
    return containerId;
  }

  private async runComposeCommand(command: string, timeoutMs = 60e3): Promise<[string, number]> {
    return await this.connection.runCommandWithTimeout(
      `cd ${this.workDir}/server && sudo docker compose ${command}`,
      timeoutMs,
    );
  }

  private async stopBotForBackup(): Promise<void> {
    const script = `${this.shellWorkDir}/server/scripts/server_backup.sh`;
    const [output, status] = await this.connection.runCommandWithTimeout(`sudo bash ${script} stop-bot`, 150e3);
    if (status !== 0) throw new Error(`Could not stop the bot for backup: ${output.trim()}`);
  }

  private async readBotState(): Promise<IBotStateFile | undefined> {
    const dataDir = `${this.shellWorkDir}/data/argon`;
    const [json, status] = await this.connection.runCommandWithTimeout(
      `if sudo test -f ${dataDir}/bot.sqlite; then
  sudo sqlite3 -readonly ${dataDir}/bot.sqlite "
    SELECT valueJson FROM States WHERE key = 'BotState'
    UNION ALL
    SELECT 'migration incomplete' WHERE NOT EXISTS (
      SELECT 1 FROM States WHERE key IN ('BotState', 'JsonImport')
    )"
elif sudo test -f ${dataDir}/bot-state.json; then
  sudo cat ${dataDir}/bot-state.json
fi`,
      20e3,
    );
    if (status !== 0) throw new Error(`Could not read the bot's saved state: ${json.trim()}`);
    if (json.trim() === 'migration incomplete') {
      throw new Error('The bot storage migration is incomplete. Check the bot logs and retry after the bot starts.');
    }
    if (json.trim()) return JsonExt.parse<IBotStateFile>(json);
  }

  private static async getBackupDirectory(): Promise<string> {
    return await join(await appConfigDir(), 'server-backups', NETWORK_NAME, INSTANCE_NAME);
  }
}

function getBotSyncStartFrame(
  botState: IBotStateFile | undefined,
  configuredFrame: number | undefined,
): number | undefined {
  const frame = botState?.oldestFrameIdToSync;
  if (frame === 0 && !NetworkConfig.canFrameBeZero()) return configuredFrame;
  return frame ?? configuredFrame;
}
