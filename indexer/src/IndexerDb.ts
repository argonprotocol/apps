import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { ACCOUNT_ACTIVITY_DEFINITION_VERSION, type IAccountActivityQuery } from '@argonprotocol/apps-core';
import { accountActivityKindNames } from './AccountActivity.js';
import { AccountActivityCoverageError } from '@argonprotocol/runtime-client/events';

export interface IAccountActivityRecord {
  blockNumber: number;
  blockHash: Uint8Array;
  specVersion: number;
  activityMask: number;
}

export interface IAccountActivityBlock {
  blockNumber: number;
  blockHash: Uint8Array;
  specVersion: number;
  systemEvents: Uint8Array;
  accounts: { address: string; mask: number }[];
  vaults: { vaultId: number; mask: number }[];
  vaultOwners: { vaultId: number; address: string }[];
  bitcoinLocks?: { utxoId: number; mask: number }[];
  bitcoinLockOwners?: { utxoId: number; address: string }[];
  bitcoinLockSuccessors?: { lockId: number; successorLockId: number }[];
  mintingAuthorities?: { destinationSigningKey: string; mask: number }[];
  mintingAuthorityOwners?: { destinationSigningKey: string; address: string }[];
}

const syncStateId = 'accountActivity';
const currentSchemaVersion = 2;

export class IncompatibleAccountActivityDatabaseError extends Error {}

type StatementName =
  | 'findAddressActivity'
  | 'insertAccountBlock'
  | 'insertBitcoinLockOwner'
  | 'insertBlock'
  | 'insertMintingAuthorityOwner'
  | 'insertRuntimeMetadata'
  | 'insertVaultOwner'
  | 'updateSync';

export class IndexerDb {
  public latestSyncedBlock: number;

  private readonly database: DatabaseSync;
  private readonly statements = {} as Record<StatementName, StatementSync>;
  private readonly vaultOwners = new Map<number, string>();
  private readonly bitcoinLockOwners = new Map<number, string>();
  private readonly mintingAuthorityOwners = new Map<string, string>();

  constructor(databasePath: string) {
    console.log('opening account activity database at', databasePath);
    this.database = new DatabaseSync(databasePath, { open: true });
    try {
      this.load();
      this.latestSyncedBlock = this.getLatestSyncedBlock();
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  public close(): void {
    this.database.close();
  }

  public findAddressActivity(address: string, filters: IAccountActivityQuery = {}): IAccountActivityRecord[] {
    // AccountBlocks is the sparse accountId/blockNumber/mask association. This
    // join supplies the one canonical hash and spec stored for each block.
    this.statements.findAddressActivity ??= this.database.prepare(`
      SELECT b.blockNumber, b.blockHash, b.specVersion, ab.activityMask
      FROM AccountBlocks ab
      JOIN Blocks b ON b.blockNumber = ab.blockNumber
      WHERE ab.accountId = :address
        AND b.blockNumber > :afterBlock
        AND b.blockNumber <= :toBlock
        AND (ab.activityMask & :activityMask) != 0
      ORDER BY b.blockNumber ASC
    `);

    return this.statements.findAddressActivity.all({
      address,
      afterBlock: filters.afterBlock ?? 0,
      toBlock: filters.toBlock ?? Number.MAX_SAFE_INTEGER,
      activityMask: filters.activityMask ?? 0x7fffffff,
    }) as unknown as IAccountActivityRecord[];
  }

  public hasRuntimeMetadata(specVersion: number): boolean {
    return Boolean(this.database.prepare('SELECT 1 FROM RuntimeMetadata WHERE specVersion = ?').get(specVersion));
  }

  public recordRuntimeMetadata(runtime: { specVersion: number; blockHash: Uint8Array; metadata: Uint8Array }): void {
    this.prepareWriteStatements();
    this.statements.insertRuntimeMetadata.run(runtime);
  }

  public recordBlocks(blocks: IAccountActivityBlock[]): void {
    const pendingBlocks = blocks.filter(block => block.blockNumber > this.latestSyncedBlock);
    if (!pendingBlocks.length) return;

    this.prepareWriteStatements();
    const pendingVaultOwners = new Map<number, string>();
    const pendingBitcoinLockOwners = new Map<number, string>();
    const pendingMintingAuthorityOwners = new Map<string, string>();

    try {
      this.database.exec('BEGIN TRANSACTION;');
      for (const block of pendingBlocks) {
        this.statements.insertBlock.run({
          blockNumber: block.blockNumber,
          blockHash: block.blockHash,
          specVersion: block.specVersion,
          systemEvents: block.systemEvents,
        });
        for (const { vaultId, address } of block.vaultOwners) {
          this.statements.insertVaultOwner.run({ vaultId, accountId: address });
          pendingVaultOwners.set(vaultId, address);
        }
        for (const { utxoId, address } of block.bitcoinLockOwners ?? []) {
          this.statements.insertBitcoinLockOwner.run({ utxoId, accountId: address });
          pendingBitcoinLockOwners.set(utxoId, address);
        }
        for (const { lockId, successorLockId } of block.bitcoinLockSuccessors ?? []) {
          const accountId = pendingBitcoinLockOwners.get(lockId) ?? this.bitcoinLockOwners.get(lockId);
          if (!accountId) throw new AccountActivityCoverageError(`Bitcoin lock ${lockId} renewal has no known owner`);
          this.statements.insertBitcoinLockOwner.run({ utxoId: successorLockId, accountId });
          pendingBitcoinLockOwners.set(successorLockId, accountId);
        }
        for (const { destinationSigningKey, address } of block.mintingAuthorityOwners ?? []) {
          this.statements.insertMintingAuthorityOwner.run({ destinationSigningKey, accountId: address });
          pendingMintingAuthorityOwners.set(destinationSigningKey, address);
        }

        const accountMasks = new Map(block.accounts.map(({ address, mask }) => [address, mask]));
        for (const { vaultId, mask } of block.vaults) {
          const accountId = pendingVaultOwners.get(vaultId) ?? this.vaultOwners.get(vaultId);
          if (!accountId) {
            throw new AccountActivityCoverageError(`Vault ${vaultId} has activity before its owner is known`);
          }
          accountMasks.set(accountId, (accountMasks.get(accountId) ?? 0) | mask);
        }
        for (const { utxoId, mask } of block.bitcoinLocks ?? []) {
          const accountId = pendingBitcoinLockOwners.get(utxoId) ?? this.bitcoinLockOwners.get(utxoId);
          if (!accountId) {
            throw new AccountActivityCoverageError(`Bitcoin lock ${utxoId} has activity before its owner is known`);
          }
          accountMasks.set(accountId, (accountMasks.get(accountId) ?? 0) | mask);
        }
        for (const { destinationSigningKey, mask } of block.mintingAuthorities ?? []) {
          const accountId =
            pendingMintingAuthorityOwners.get(destinationSigningKey) ??
            this.mintingAuthorityOwners.get(destinationSigningKey);
          if (!accountId) {
            throw new AccountActivityCoverageError(
              `Minting authority ${destinationSigningKey} has activity before its owner is known`,
            );
          }
          accountMasks.set(accountId, (accountMasks.get(accountId) ?? 0) | mask);
        }
        for (const [accountId, activityMask] of accountMasks) {
          this.statements.insertAccountBlock.run({
            accountId,
            blockNumber: block.blockNumber,
            activityMask,
          });
        }
      }

      const lastBlock = pendingBlocks.at(-1)!;
      this.statements.updateSync.run({
        id: syncStateId,
        blockNumber: lastBlock.blockNumber,
        definitionVersion: ACCOUNT_ACTIVITY_DEFINITION_VERSION,
      });
      this.database.exec('COMMIT;');

      for (const [vaultId, accountId] of pendingVaultOwners) this.vaultOwners.set(vaultId, accountId);
      for (const [utxoId, accountId] of pendingBitcoinLockOwners) this.bitcoinLockOwners.set(utxoId, accountId);
      for (const [destinationSigningKey, accountId] of pendingMintingAuthorityOwners) {
        this.mintingAuthorityOwners.set(destinationSigningKey, accountId);
      }
      this.latestSyncedBlock = lastBlock.blockNumber;
    } catch (error) {
      this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  private load(): void {
    this.database.exec('PRAGMA journal_mode = WAL;');
    this.database.exec('PRAGMA synchronous = NORMAL;');
    this.database.exec('PRAGMA foreign_keys = ON;');
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS SchemaVersion (
        version INTEGER PRIMARY KEY,
        applied_on DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    let currentVersion = Number(
      this.database.prepare(`SELECT COALESCE(MAX(version), 0) AS version FROM SchemaVersion`).get()?.version ?? 0,
    );
    console.log(`Current account activity DB schema version: ${currentVersion}`);
    if (currentVersion < 1) {
      this.database.exec(CurrentSchema);
      currentVersion = currentSchemaVersion;
    }
    const tables = new Set(
      (
        this.database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as unknown as {
          name: string;
        }[]
      ).map(record => record.name),
    );
    const missingTable = [
      'Blocks',
      'AccountBlocks',
      'VaultOwners',
      'BitcoinLockOwners',
      'MintingAuthorityOwners',
      'ActivityKinds',
      'SyncState',
      'RuntimeMetadata',
    ].find(table => !tables.has(table));
    if (missingTable) {
      throw new IncompatibleAccountActivityDatabaseError(
        `Account activity database is missing ${missingTable}; replace or rebuild the account activity database`,
      );
    }
    if (currentVersion !== currentSchemaVersion) {
      throw new IncompatibleAccountActivityDatabaseError(
        `Account activity database schema ${currentVersion} cannot resume with schema ${currentSchemaVersion}; replace or rebuild the account activity database`,
      );
    }

    const blockColumns = new Set(
      (
        this.database.prepare(`PRAGMA table_info(Blocks)`).all() as unknown as {
          name: string;
        }[]
      ).map(record => record.name),
    );
    if (!blockColumns.has('systemEvents')) {
      throw new IncompatibleAccountActivityDatabaseError(
        'Account activity database is missing Blocks.systemEvents; replace or rebuild the account activity database',
      );
    }

    this.upgradeActivityDefinition();

    const insertKind = this.database.prepare(`INSERT OR IGNORE INTO ActivityKinds (bit, name) VALUES (:bit, :name)`);
    for (const [bit, name] of accountActivityKindNames) insertKind.run({ bit, name });
    const hasStoredBlocks = Boolean(this.database.prepare(`SELECT 1 FROM Blocks LIMIT 1`).get());
    if (!hasStoredBlocks) {
      this.database
        .prepare(`INSERT OR IGNORE INTO SyncState (id, blockNumber, definitionVersion) VALUES (?, 0, ?)`)
        .run(syncStateId, ACCOUNT_ACTIVITY_DEFINITION_VERSION);
    }

    const vaultOwners = this.database.prepare(`SELECT vaultId, accountId FROM VaultOwners`).all() as unknown as {
      vaultId: number;
      accountId: string;
    }[];
    for (const { vaultId, accountId } of vaultOwners) this.vaultOwners.set(vaultId, accountId);

    const bitcoinLockOwners = this.database
      .prepare(`SELECT utxoId, accountId FROM BitcoinLockOwners`)
      .all() as unknown as {
      utxoId: number;
      accountId: string;
    }[];
    for (const { utxoId, accountId } of bitcoinLockOwners) this.bitcoinLockOwners.set(utxoId, accountId);

    const mintingAuthorityOwners = this.database
      .prepare(`SELECT destinationSigningKey, accountId FROM MintingAuthorityOwners`)
      .all() as unknown as {
      destinationSigningKey: string;
      accountId: string;
    }[];
    for (const { destinationSigningKey, accountId } of mintingAuthorityOwners) {
      this.mintingAuthorityOwners.set(destinationSigningKey, accountId);
    }
  }

  private upgradeActivityDefinition(): void {
    const sync = this.database
      .prepare(`SELECT blockNumber, definitionVersion FROM SyncState WHERE id = ?`)
      .get(syncStateId) as { blockNumber: number; definitionVersion: number } | undefined;
    if (!sync) return;

    let firstAffectedSpec: number;
    if (sync.definitionVersion === 3) {
      firstAffectedSpec = 158;
    } else if (sync.definitionVersion === 4 || sync.definitionVersion === 5) {
      firstAffectedSpec = 161;
    } else if (sync.definitionVersion === 6 || sync.definitionVersion === 7) {
      firstAffectedSpec = 163;
    } else {
      return;
    }

    // Definition 4 adds bond flexibility history in spec 158. Definition 5
    // adds stabilizer purchases and rewards, and definition 6 adds pool activity,
    // both introduced in spec 161. Definition 7 propagates Bitcoin renewal
    // ownership from spec 163. Definition 8 includes withheld reward settlements.
    // Replay only the
    // interval whose account classification could have been incomplete.
    const firstAffectedBlock = this.database
      .prepare(`SELECT MIN(blockNumber) AS blockNumber FROM Blocks WHERE specVersion >= ?`)
      .get(firstAffectedSpec) as { blockNumber: number | null };
    const replayFromBlock = firstAffectedBlock.blockNumber;

    try {
      this.database.exec('BEGIN IMMEDIATE TRANSACTION;');
      // Parent deletion checks the child table for each block being replayed.
      this.database.exec('CREATE INDEX IF NOT EXISTS AccountBlocksByBlock ON AccountBlocks (blockNumber);');
      if (replayFromBlock !== null) {
        this.database.prepare(`DELETE FROM AccountBlocks WHERE blockNumber >= ?`).run(replayFromBlock);
        this.database.prepare(`DELETE FROM Blocks WHERE blockNumber >= ?`).run(replayFromBlock);
      }
      this.database
        .prepare(
          `UPDATE SyncState SET blockNumber = ?, definitionVersion = ?, syncedAt = CURRENT_TIMESTAMP WHERE id = ?`,
        )
        .run(
          replayFromBlock === null ? sync.blockNumber : Math.max(0, replayFromBlock - 1),
          ACCOUNT_ACTIVITY_DEFINITION_VERSION,
          syncStateId,
        );
      this.database.exec('COMMIT;');
    } catch (error) {
      if (this.database.isTransaction) this.database.exec('ROLLBACK;');
      throw error;
    }

    console.info(
      replayFromBlock === null
        ? `Upgraded account activity definition to ${ACCOUNT_ACTIVITY_DEFINITION_VERSION}; no spec-${firstAffectedSpec} blocks to replay`
        : `Upgraded account activity definition to ${ACCOUNT_ACTIVITY_DEFINITION_VERSION}; replaying from block ${replayFromBlock}`,
    );
  }

  private prepareWriteStatements(): void {
    this.statements.insertBlock ??= this.database.prepare(`
      INSERT INTO Blocks (blockNumber, blockHash, specVersion, systemEvents)
      VALUES (:blockNumber, :blockHash, :specVersion, :systemEvents)
    `);
    this.statements.insertRuntimeMetadata ??= this.database.prepare(`
      INSERT OR IGNORE INTO RuntimeMetadata (specVersion, blockHash, metadata)
      VALUES (:specVersion, :blockHash, :metadata)
    `);
    this.statements.insertAccountBlock ??= this.database.prepare(`
      INSERT INTO AccountBlocks (accountId, blockNumber, activityMask)
      VALUES (:accountId, :blockNumber, :activityMask)
      ON CONFLICT (accountId, blockNumber)
      DO UPDATE SET activityMask = activityMask | excluded.activityMask
    `);
    this.statements.insertVaultOwner ??= this.database.prepare(`
      INSERT OR REPLACE INTO VaultOwners (vaultId, accountId) VALUES (:vaultId, :accountId)
    `);
    this.statements.insertBitcoinLockOwner ??= this.database.prepare(`
      INSERT OR REPLACE INTO BitcoinLockOwners (utxoId, accountId) VALUES (:utxoId, :accountId)
    `);
    this.statements.insertMintingAuthorityOwner ??= this.database.prepare(`
      INSERT OR REPLACE INTO MintingAuthorityOwners (destinationSigningKey, accountId)
      VALUES (:destinationSigningKey, :accountId)
    `);
    this.statements.updateSync ??= this.database.prepare(`
      INSERT OR REPLACE INTO SyncState (id, blockNumber, definitionVersion, syncedAt)
      VALUES (:id, :blockNumber, :definitionVersion, CURRENT_TIMESTAMP)
    `);
  }

  private getLatestSyncedBlock(): number {
    const result = this.database
      .prepare(`SELECT blockNumber, definitionVersion FROM SyncState WHERE id = :id`)
      .get({ id: syncStateId }) as { blockNumber: number; definitionVersion: number } | undefined;

    if (!result) {
      const hasStoredBlocks = Boolean(this.database.prepare(`SELECT 1 FROM Blocks LIMIT 1`).get());
      if (hasStoredBlocks) {
        throw new IncompatibleAccountActivityDatabaseError(
          'Account activity database has blocks without an activity checkpoint; replace or rebuild the account activity database',
        );
      }
      return 0;
    }
    if (result.definitionVersion !== ACCOUNT_ACTIVITY_DEFINITION_VERSION) {
      throw new IncompatibleAccountActivityDatabaseError(
        `Account activity definition ${result.definitionVersion} cannot resume with definition ${ACCOUNT_ACTIVITY_DEFINITION_VERSION}; replace or rebuild the account activity database`,
      );
    }
    return result.blockNumber;
  }
}

const CurrentSchema = `CREATE TABLE Blocks (
    blockNumber INTEGER PRIMARY KEY,
    blockHash BLOB NOT NULL,
    specVersion INTEGER NOT NULL,
    systemEvents BLOB NOT NULL
  );
  CREATE TABLE RuntimeMetadata (
    specVersion INTEGER PRIMARY KEY,
    blockHash BLOB NOT NULL,
    metadata BLOB NOT NULL
  );
  -- The composite primary key is also the account timeline index; avoid storing a duplicate rowid tree.
  CREATE TABLE AccountBlocks (
    accountId TEXT NOT NULL,
    blockNumber INTEGER NOT NULL REFERENCES Blocks(blockNumber),
    activityMask INTEGER NOT NULL,
    PRIMARY KEY (accountId, blockNumber)
  ) WITHOUT ROWID;
  CREATE INDEX AccountBlocksByBlock ON AccountBlocks (blockNumber);
  CREATE TABLE VaultOwners (
    vaultId INTEGER PRIMARY KEY,
    accountId TEXT NOT NULL
  );
  CREATE TABLE BitcoinLockOwners (
    utxoId INTEGER PRIMARY KEY,
    accountId TEXT NOT NULL
  );
  CREATE TABLE MintingAuthorityOwners (
    destinationSigningKey TEXT PRIMARY KEY,
    accountId TEXT NOT NULL
  );
  CREATE TABLE ActivityKinds (
    bit INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
  );
  CREATE TABLE SyncState (
    id TEXT PRIMARY KEY,
    blockNumber INTEGER NOT NULL,
    definitionVersion INTEGER NOT NULL,
    syncedAt DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  INSERT INTO SchemaVersion (version) VALUES (${currentSchemaVersion});
`;
