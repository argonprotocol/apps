import { Config } from './Config';
import { IConfigServerDetails } from '../interfaces/IConfig';
import { InvokeTimeout } from './tauriApi';
import { SSHConnection } from './SSHConnection';
import { ServerAdmin } from './ServerAdmin';
import type { WalletKeys } from './WalletKeys.ts';
import { base64Encode } from '@polkadot/util-crypto';

export type ITryServerData = Awaited<ReturnType<ServerAdmin['downloadConfigState']>> & {
  walletAddress: string | undefined;
  availableDiskBytes?: number;
  sshHostKey?: string;
};

export class SSH {
  private static config: Config;
  private static walletKeys: WalletKeys;

  public static setConfig(config: Config, walletKeys: WalletKeys): void {
    this.config = config;
    this.walletKeys = walletKeys;
  }

  public static async getIpAddress(): Promise<string> {
    await this.config.isLoadedPromise;
    return this.config.serverDetails.ipAddress;
  }

  public static async getOrCreateConnection(
    serverDetails: IConfigServerDetails = this.config.serverDetails,
    retries = 3,
  ): Promise<SSHConnection> {
    if (!this.walletKeys.canAccessServer) throw new Error('Server access is unavailable');
    await this.config.isLoadedPromise;
    // Native SSH owns the connection cache, keyed by address.
    const configured = this.config.serverDetails;
    if (
      serverDetails.ipAddress === configured.ipAddress &&
      (serverDetails.sshPort ?? 22) === (configured.sshPort ?? 22)
    ) {
      serverDetails = { ...serverDetails, sshHostKey: configured.sshHostKey };
    }
    const connection = new SSHConnection({ ...serverDetails }, this.walletKeys);
    try {
      await connection.connect(retries);
      if (connection.serverHostKey && connection.serverHostKey !== serverDetails.sshHostKey) {
        await this.config.saveServerHostKey(connection.serverHostKey, serverDetails);
      }
    } catch (error) {
      await connection.close(true).catch(() => undefined);
      throw error;
    }
    return connection;
  }

  public static async tryConnection(serverDetails: IConfigServerDetails): Promise<ITryServerData> {
    if (!this.walletKeys.canAccessServer) throw new Error('Server access is unavailable');
    if (
      serverDetails.ipAddress === this.config.serverDetails.ipAddress &&
      (serverDetails.sshPort ?? 22) === (this.config.serverDetails.sshPort ?? 22)
    ) {
      serverDetails = { ...serverDetails, sshHostKey: this.config.serverDetails.sshHostKey };
    }
    const connection = new SSHConnection({ ...serverDetails }, this.walletKeys);
    await connection.connect(0);
    const server = new ServerAdmin(connection, serverDetails);
    const walletAddress = await server.downloadAccountAddress();
    if (!walletAddress) {
      const availableDiskBytes = await server.getAvailableDiskBytes().catch(() => undefined);
      return {
        walletAddress: undefined,
        sshHostKey: connection.serverHostKey,
        biddingRules: undefined,
        availableDiskBytes,
      };
    }
    return { walletAddress, sshHostKey: connection.serverHostKey, ...(await server.downloadConfigState()) };
  }

  private static shouldReconnect(error: Error): boolean {
    return error instanceof InvokeTimeout || String(error) === 'No SSH connection';
  }

  public static async runCommand(command: string, retries = 3): Promise<[string, number]> {
    const connection = await this.getOrCreateConnection();
    try {
      return await connection.runCommandWithTimeout(command, 60 * 1e3);
    } catch (e) {
      const hasRetries = retries > 0;
      let shouldRetry = e === 'SSHCommandMissingExitStatus' && hasRetries;
      if (this.shouldReconnect(e as any) && hasRetries) {
        await this.reconnect();
        shouldRetry = true;
      }

      if (shouldRetry) {
        console.error(`SSH command timed out, retrying (${3 - retries + 1}/${3})...`, command);
        return this.runCommand(command, retries - 1);
      }
      console.error(`Error running command ${command}`, e);

      throw e;
    }
  }

  public static async uploadFile(contents: string, remotePath: string): Promise<void> {
    const connection = await this.getOrCreateConnection();
    try {
      await connection.uploadFileWithTimeout(contents, remotePath, 60 * 1e3);
    } catch (e) {
      if (this.shouldReconnect(e as any)) {
        await this.reconnect();
        return this.uploadFile(contents, remotePath);
      }
      throw e;
    }
  }

  public static async downloadFile(args: {
    remotePath: string;
    downloadPath: string;
    progressCallback: (progress: number) => void;
  }): Promise<void> {
    const connection = await this.getOrCreateConnection();
    try {
      await connection.downloadFileWithTimeout(args.remotePath, args.downloadPath, args.progressCallback, 60 * 1e3);
    } catch (e) {
      if (this.shouldReconnect(e as any)) {
        return this.reconnect().then(() => this.downloadFile(args));
      }
      throw e;
    }
  }

  public static async uploadEmbeddedFile(
    localRelativePath: string,
    remotePath: string,
    progressCallback: (progress: number) => void,
  ): Promise<void> {
    const connection = await this.getOrCreateConnection();
    await connection.uploadEmbeddedFileWithTimeout(localRelativePath, remotePath, progressCallback, 120 * 1e3);
  }

  public static async closeConnection(serverDetails = this.config.serverDetails): Promise<void> {
    await new SSHConnection(serverDetails, this.walletKeys).close(true);
  }

  public static async resetHostKey(): Promise<void> {
    const details = { ...this.config.serverDetails };
    await this.closeConnection(details);
    const connection = new SSHConnection({ ...details, sshHostKey: undefined }, this.walletKeys);
    try {
      await connection.connect(0);
      if (!connection.serverHostKey) throw new Error('The server did not return its SSH identity.');
      await this.config.saveServerHostKey(connection.serverHostKey, details);
    } catch (error) {
      await connection.close(true).catch(() => undefined);
      throw error;
    }
  }

  private static async reconnect(): Promise<void> {
    await this.closeConnection();
    await this.getOrCreateConnection();
  }
}

export function formatEd25519PublicKey(publicKey: Uint8Array): string {
  const algorithm = new TextEncoder().encode('ssh-ed25519');
  const blob = new Uint8Array(4 + algorithm.length + 4 + publicKey.length);
  const lengths = new DataView(blob.buffer);
  lengths.setUint32(0, algorithm.length);
  blob.set(algorithm, 4);
  lengths.setUint32(4 + algorithm.length, publicKey.length);
  blob.set(publicKey, 8 + algorithm.length);
  return `ssh-ed25519 ${base64Encode(blob)}`;
}
