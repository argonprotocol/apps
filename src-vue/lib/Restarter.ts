import { Db } from './Db';
import { BaseDirectory, exists, remove } from '@tauri-apps/plugin-fs';
import { AdvancedRestartOption } from '../interfaces/IAdvancedRestartOption';
import { SSH } from './SSH';
import { ServerAdmin } from './ServerAdmin';
import { Config } from './Config.ts';
import type { Servers } from './Servers.ts';
import { invokeWithTimeout } from './tauriApi.ts';
import PluginSql from '@tauri-apps/plugin-sql';
import { ServerType } from '../interfaces/IConfig.ts';
import { LocalMachine } from './LocalMachine.ts';

export default class Restarter {
  private readonly dbPromise: Promise<Db>;

  private readonly _config: Config;

  constructor(dbPromise: Promise<Db>, config: Config) {
    this.dbPromise = dbPromise;
    this._config = config;
  }

  public async getServer() {
    const connection = await SSH.getOrCreateConnection(this._config.serverDetails);
    return new ServerAdmin(connection, this._config.serverDetails);
  }

  public async run(toRestart: Set<AdvancedRestartOption>, servers: Servers): Promise<void> {
    if (servers.isRestarting || servers.isRunning) throw new Error('Wait for the host restart to finish.');
    if (toRestart.has(AdvancedRestartOption.RebootServer)) {
      await servers.restartHost();
      return;
    }

    const installer = servers.installer;
    const isFullServerWipe = toRestart.has(AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine);
    const hasServerCommands = [
      AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
      AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine,
      AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine,
      AdvancedRestartOption.ResyncBiddingDataOnCloudMachine,
      AdvancedRestartOption.RestartDockers,
    ].some(option => toRestart.has(option));
    if (hasServerCommands) {
      servers.isRunning = true;
      try {
        if (isFullServerWipe) {
          installer.stop();
          let server: ServerAdmin | undefined;
          try {
            server = await this.getServer();
          } catch (error) {
            if (!installer.isDockerHostProxy) throw error;
            // Recover an already-removed VM, but never infer data loss from an SSH error alone.
            if (await exists(await LocalMachine.directory(this._config.serverDetails.localVmId))) throw error;
          }
          await server?.completelyWipeEverything();
        } else {
          const server = await this.getServer();
          await server.assertNoSecurityUpdatesRunning();
          if (toRestart.has(AdvancedRestartOption.ResyncBitcoinBlocksOnCloudMachine)) await server.resyncBitcoin();
          if (toRestart.has(AdvancedRestartOption.ResyncArgonBlocksOnCloudMachine)) await server.resyncMiner();
          if (toRestart.has(AdvancedRestartOption.ResyncBiddingDataOnCloudMachine)) await server.resyncBot();
          if (toRestart.has(AdvancedRestartOption.RestartDockers)) await server.restartDocker();
        }
      } finally {
        servers.isRunning = false;
      }
    }

    if (toRestart.has(AdvancedRestartOption.RecreateLocalDatabase)) {
      installer.stop();
      if (isFullServerWipe) {
        this._config.isServerInstalled = false;
        if (this._config.serverDetails.type === ServerType.LocalComputer) {
          const { localVmId } = this._config.serverDetails;
          this._config.resetField('serverDetails');
          if (localVmId) this._config.serverDetails = { ...this._config.serverDetails, localVmId };
        }
      }
      await this.migrateToFreshLocalDatabase(toRestart.has(AdvancedRestartOption.ReloadAppUi));
    }

    if (toRestart.has(AdvancedRestartOption.ReloadAppUi)) {
      this.restart();
    }
  }

  public async migrateToFreshLocalDatabase(restartAfter: boolean = true) {
    const db = await this.dbPromise;
    const config = this._config;
    const [vault, wallets, contactTables] = await Promise.all([
      db.vaultsTable.get().catch(() => undefined),
      db.walletsTable.fetchAll(),
      db.select<{ name: string }[]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Contacts'"),
    ]);
    // A failed upgrade may need repair before the Contacts migration has run.
    const contacts = contactTables.length ? await db.contactsTable.fetchAll() : [];

    await this.deleteAndCreateLocalDatabase();
    if (restartAfter) {
      db.pauseWrites();
      config.isRestarting = true;
    }

    // use a different connection since we're paused to avoid conflicts
    const sql = await PluginSql.load(`sqlite:${Db.relativePath}`);

    await config.restoreToConnection(sql);
    if (vault) {
      await db.vaultsTable.insert(vault, sql);
    }
    for (const wallet of wallets) {
      await db.walletsTable.insert(wallet, sql);
    }
    for (const contact of contacts) {
      await db.contactsTable.save(contact, { sql });
    }

    if (restartAfter) {
      this.restart();
    } else {
      await db.reconnect();
      await config.load(true);
    }
  }

  public async deleteAndCreateLocalDatabase(): Promise<void> {
    const db = await this.dbPromise;
    await db.close();

    const dbPath = Db.relativePath;
    await remove(dbPath, { baseDir: BaseDirectory.AppConfig });
    await invokeWithTimeout('run_db_migrations', {}, 30e3);
  }

  public restart() {
    window.location.reload();
  }
}
