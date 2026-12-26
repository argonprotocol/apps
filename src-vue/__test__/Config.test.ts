import './helpers/mocks.ts';
import { expect, it, vi, onTestFinished } from 'vitest';
import { nextTick, reactive, ref } from 'vue';
import { useDocumentVisibility, useWindowFocus } from '@vueuse/core';
import * as configStore from '../stores/config.ts';
import { useBitcoinLockRenewalReminder } from '../stores/bitcoin.ts';
import { reserveOverlayZIndex, releaseOverlayZIndex } from '../overlays/helpers/OverlayZIndex.ts';
import { createVueTestRenderer } from './helpers/vueRenderer.ts';
import { createLock } from './helpers/bitcoin.ts';
import { BitcoinLockStatus } from '../interfaces/IBitcoinLockRecord.ts';
import type { IBitcoinLockExpiryNotice } from '../lib/Alerts.ts';
import basicEmitter from '../emitters/basicEmitter.ts';
import { Config } from '../lib/Config';
import { AddressBook } from '../lib/AddressBook.ts';
import { encodeAddress } from '@polkadot/util-crypto';
import { AppStartup } from '../lib/AppStartup.ts';
import type { WalletRecovery } from '../lib/WalletRecovery.ts';
import type { MainchainClients } from '@argonprotocol/apps-core';
import { createMockedDbPromise, createTestDb, createTestDbAtMigration } from './helpers/db';
import { instanceChecks } from '../lib/Utils.js';
import { createTestWallet } from './helpers/wallet.ts';
import {
  BootstrapType,
  MiningSetupStatus,
  OnboardingSetupStatus,
  ServerType,
  TopTab,
  VaultingSetupStatus,
} from '../interfaces/IConfig.ts';
import { JsonExt, NetworkConfig } from '@argonprotocol/apps-core';
import Restarter from '../lib/Restarter.ts';
import { ServerAdmin } from '../lib/ServerAdmin.ts';
import { MiningMachine } from '../lib/MiningMachine.ts';
import PluginSql from '@tauri-apps/plugin-sql';
import { MyVault } from '../lib/MyVault.ts';
import { LocalMachine } from '../lib/LocalMachine.ts';
import { AdvancedRestartOption } from '../interfaces/IAdvancedRestartOption.ts';
import { invokeWithTimeout } from '../lib/tauriApi.ts';
import { exists as pathExists } from '@tauri-apps/plugin-fs';

vi.mock('@tauri-apps/plugin-fs', async importOriginal => ({
  ...(await importOriginal<typeof import('@tauri-apps/plugin-fs')>()),
  exists: vi.fn(),
}));

const getStartupClient = vi.fn();
const startupClients = { get: getStartupClient } as unknown as MainchainClients;

it('persists the first SSH identity and preserves it when resetting cannot be saved', async () => {
  const { SSH } = await vi.importActual<typeof import('../lib/SSH.ts')>('../lib/SSH.ts');
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverDetails = {
    ipAddress: '192.0.2.1',
    sshUser: 'argon',
    type: ServerType.CustomServer,
    workDir: '~',
  };
  await config.save();
  const { walletKeys } = createTestWallet();
  SSH.setConfig(config, walletKeys);
  const serverKey = 'ssh-ed25519 synthetic-server-identity';
  vi.mocked(invokeWithTimeout).mockResolvedValueOnce(serverKey);
  let releaseSave!: () => void;
  const waiting = new Promise<void>(resolve => {
    releaseSave = resolve;
  });
  const insert = db.configTable.insertOrReplace.bind(db.configTable);
  const save = vi.spyOn(db.configTable, 'insertOrReplace').mockImplementation(async values => {
    await waiting;
    return insert(values);
  });
  const first = SSH.getOrCreateConnection(config.serverDetails, 0);
  await vi.waitFor(() => expect(save).toHaveBeenCalled());
  expect(config.serverDetails.sshHostKey).toBeUndefined();
  releaseSave();
  const connection = await first;
  expect(connection.serverHostKey).toBe(serverKey);
  const server = new ServerAdmin(connection, config.serverDetails);

  instanceChecks.delete(Config.prototype.constructor);
  const restarted = new Config(Promise.resolve(db));
  await restarted.load();
  expect(restarted.serverDetails.sshHostKey).toBe(serverKey);
  SSH.setConfig(restarted, walletKeys);

  await db.sql.execute(
    "CREATE TRIGGER RejectHostKeyReset BEFORE INSERT ON Config BEGIN SELECT RAISE(ABORT, 'Interrupted identity reset'); END",
  );
  const replacementKey = 'ssh-ed25519 synthetic-replacement-identity';
  vi.mocked(invokeWithTimeout).mockImplementation(async command => {
    if (command === 'open_ssh_connection') return replacementKey;
  });
  await expect(SSH.resetHostKey()).rejects.toThrow('Interrupted identity reset');
  expect(restarted.serverDetails.sshHostKey).toBe(serverKey);
  expect(connection.serverHostKey).toBe(serverKey);
  await db.sql.execute('DROP TRIGGER RejectHostKeyReset');
  await SSH.resetHostKey();

  instanceChecks.delete(Config.prototype.constructor);
  const reset = new Config(Promise.resolve(db));
  await reset.load();
  expect(reset.serverDetails.sshHostKey).toBe(replacementKey);
  vi.mocked(invokeWithTimeout).mockResolvedValueOnce(['/app', 0]);
  await expect(server.isConnected()).resolves.toBe(true);
  expect(restarted.serverDetails.sshHostKey).toBe(replacementKey);
  await SSH.closeConnection();
});

it('keeps the configured SSH identity when a different server fails enrollment', async () => {
  const { SSH } = await vi.importActual<typeof import('../lib/SSH.ts')>('../lib/SSH.ts');
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.serverDetails = {
    ipAddress: '192.0.2.1',
    sshUser: 'argon',
    type: ServerType.CustomServer,
    workDir: '~',
    sshHostKey: 'saved-key',
  };
  await config.save();

  const { walletKeys } = createTestWallet();
  SSH.setConfig(config, walletKeys);
  const candidate = { ...config.serverDetails, ipAddress: '192.0.2.2', sshHostKey: undefined };
  vi.mocked(invokeWithTimeout).mockImplementation(async (command, args) => {
    if (command === 'open_ssh_connection') return args.host === candidate.ipAddress ? 'candidate-key' : 'saved-key';
    if (command === 'ssh_run_command') {
      const shellCommand = args.command as string;
      if (shellCommand.startsWith('cat ')) return ['', 0];
      if (shellCommand.startsWith('df ')) return ['1', 0];
    }
  });
  const candidateData = await SSH.tryConnection(candidate);
  expect(() => MiningMachine.ensureInstallationDiskSpace(candidateData.availableDiskBytes)).toThrow(
    'available disk space',
  );

  const connection = await SSH.getOrCreateConnection(config.serverDetails, 0);
  instanceChecks.delete(Config.prototype.constructor);
  const restarted = new Config(Promise.resolve(db));
  await restarted.load();
  expect(restarted.serverDetails.sshHostKey).toBe('saved-key');
  expect(connection.host).toBe(restarted.serverDetails.ipAddress);
  await SSH.closeConnection();
});

it('can load config defaults', async () => {
  const dbPromise = createMockedDbPromise();
  instanceChecks.delete(Config.prototype.constructor);

  const config = new Config(dbPromise);
  await config.load();
  expect(config.miningSetupStatus).toBe(MiningSetupStatus.None);
  expect(config.onboardingSetupStatus).toBe(OnboardingSetupStatus.None);
  expect(config.isServerInstalling).toBe(false);
  expect(config.hasMiningSeats).toBe(false);
  expect(config.hasMiningBids).toBe(false);
  expect(config.biddingRules).toBeTruthy();
  expect(config.postWelcomeLaunchCount).toBe(0);
  expect(config.hasConnectedDiscord).toBe(false);
  expect(config.hasActivatedStabilizerBuys).toBe(false);
  expect(config.returnMetric).toBe('RTD');
  expect(config.experimental).toStrictEqual({});
});

it('persists experimental feature choices across restart', async () => {
  const db = await createTestDb();
  try {
    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();
    expect(config.experimental).toStrictEqual({});
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).experimental!)).toStrictEqual({});

    const experimental = { addressBook: false, serverMaintenance: true };
    config.experimental = experimental;
    await config.save();
    instanceChecks.delete(Config.prototype.constructor);
    const restarted = new Config(Promise.resolve(db));
    await restarted.load();
    expect(restarted.experimental).toStrictEqual(experimental);
  } finally {
    await db.close();
  }
});

it.each(['Day', 'Total'] as const)(
  'migrates saved seat goals and commits a %s goal independently of bidding rules',
  async period => {
    NetworkConfig.setNetwork('dev-docker');
    const db = await createTestDb();
    try {
      const rules = {
        ...(Config.getDefault('biddingRules') as Config['biddingRules']),
        seatGoalType: 'Max',
        seatGoalCount: 2,
        seatGoalPercent: 0,
        seatGoalInterval: 'Frame',
        initialCapitalCommitment: 10_000_000n,
      };
      await db.configTable.insertOrReplace({ biddingRules: JsonExt.stringify(rules) });
      instanceChecks.delete(Config.prototype.constructor);
      const config = new Config(Promise.resolve(db));
      await config.load();
      expect(config.miningGoals).toEqual({
        type: 'Min',
        period: 'Total',
        count: 2 * NetworkConfig.framesPerCohort,
        percent: 0,
      });
      expect(config.biddingRules).not.toHaveProperty('seatGoalType');
      const savedRules = (await db.configTable.fetchAllAsObject()).biddingRules;
      config.biddingRules.minimumTenDayReturnPct = 90;
      const goals: Config['miningGoals'] = { type: 'MinPercent', period, count: 2, percent: 5 };
      await db.sql.execute(
        "CREATE TRIGGER RejectMiningGoalsSave BEFORE INSERT ON Config WHEN NEW.key = 'miningGoals' BEGIN SELECT RAISE(ABORT, 'Interrupted goals save'); END",
      );
      await expect(config.saveMiningGoals(goals)).rejects.toThrow('Interrupted goals save');
      expect(config.miningGoals.type).toBe('Min');
      expect(config.miningGoals.period).toBe('Total');
      expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).miningGoals!)).toEqual(config.miningGoals);
      await db.sql.execute('DROP TRIGGER RejectMiningGoalsSave');
      await config.saveMiningGoals(goals);
      expect(config.miningGoals).toEqual(goals);
      expect((await db.configTable.fetchAllAsObject()).biddingRules).toBe(savedRules);

      instanceChecks.delete(Config.prototype.constructor);
      const restarted = new Config(Promise.resolve(db));
      await restarted.load();
      expect(restarted.miningGoals).toEqual(goals);
      expect(restarted.biddingRules.minimumTenDayReturnPct).toBe(rules.minimumTenDayReturnPct);
      expect(restarted.biddingRules.initialCapitalCommitment).toBe(10_000_000n);
    } finally {
      await db.close();
    }
  },
);

it.each(['Min', 'MinPercent'] as const)(
  'preserves an existing %s goal as Total when upgrading saved settings',
  async type => {
    const db = await createTestDb();
    try {
      const savedGoal = { type, count: 7, percent: 12.5 };
      await db.configTable.insertOrReplace({ miningGoals: JsonExt.stringify(savedGoal) });
      instanceChecks.delete(Config.prototype.constructor);
      const config = new Config(Promise.resolve(db));
      await config.load();
      expect(config.miningGoals).toEqual({ ...savedGoal, period: 'Total' });
      expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).miningGoals!)).toEqual({
        ...savedGoal,
        period: 'Total',
      });
    } finally {
      await db.close();
    }
  },
);

it('saving a goal before setup confirmation does not confirm bidding rules', async () => {
  const db = await createTestDb();
  try {
    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();
    await config.saveMiningGoals({ type: 'Min', period: 'Total', count: 4, percent: 0 });
    expect(config.hasSavedBiddingRules).toBe(false);
    expect((await db.configTable.fetchAllAsObject()).biddingRules).toBeUndefined();
  } finally {
    await db.close();
  }
});

it('defaults missing return targets to 50 without converting old bids and persists confirmed targets across restart', async () => {
  const db = await createTestDb();
  try {
    const { minimumTenDayReturnPct: _returnTarget, ...savedRules } = Config.getDefault(
      'biddingRules',
    ) as Config['biddingRules'];
    const oldRules = { ...savedRules, maximumBidFormulaType: 'Custom', maximumBidCustom: 12_000_000n };
    await db.configTable.insertOrReplace({ biddingRules: JsonExt.stringify(oldRules) });
    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();
    expect(config.biddingRules.minimumTenDayReturnPct).toBe(50);
    expect(config.biddingRules).not.toHaveProperty('maximumBidFormulaType');
    expect(config.biddingRules).not.toHaveProperty('maximumBidCustom');
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).biddingRules!)).toEqual(oldRules);
    config.biddingRules.minimumTenDayReturnPct = 75;
    await db.sql.execute(
      `CREATE TRIGGER RejectBiddingRulesSave BEFORE INSERT ON Config
       WHEN NEW.key = 'biddingRules'
       BEGIN SELECT RAISE(ABORT, 'Interrupted bidding rules save'); END`,
    );
    await expect(config.saveBiddingRules()).rejects.toThrow('Interrupted bidding rules save');
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).biddingRules!)).toEqual(oldRules);
    await db.sql.execute('DROP TRIGGER RejectBiddingRulesSave');
    await config.saveBiddingRules();
    instanceChecks.delete(Config.prototype.constructor);
    const restarted = new Config(Promise.resolve(db));
    await restarted.load();
    expect(restarted.biddingRules.minimumTenDayReturnPct).toBe(75);
    expect(restarted.biddingRules).not.toHaveProperty('maximumBidCustom');
  } finally {
    await db.close();
  }
});

it('confirms bidding rules only after the local commit and retries pending config fields after failure', async () => {
  const db = await createTestDb();
  try {
    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();
    config.miningSetupStatus = MiningSetupStatus.Checklist;
    config.biddingRules.minimumTenDayReturnPct = 75;
    await db.sql.execute(
      "CREATE TRIGGER RejectBiddingRulesSave BEFORE INSERT ON Config WHEN NEW.key = 'biddingRules' BEGIN SELECT RAISE(ABORT, 'Interrupted rules confirmation'); END",
    );
    const saving = config.saveBiddingRules();
    const confirmedBeforeCommit = config.hasSavedBiddingRules;
    await expect(saving).rejects.toThrow('Interrupted rules confirmation');
    expect(confirmedBeforeCommit).toBe(false);
    expect(config.hasSavedBiddingRules).toBe(false);
    expect(await db.configTable.fetchAllAsObject()).not.toHaveProperty('biddingRules');
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).miningSetupStatus!)).toBe(MiningSetupStatus.None);

    await db.sql.execute('DROP TRIGGER RejectBiddingRulesSave');
    const retry = config.saveBiddingRules();
    expect(config.hasSavedBiddingRules).toBe(false);
    await retry;
    expect(config.hasSavedBiddingRules).toBe(true);
    instanceChecks.delete(Config.prototype.constructor);
    const restarted = new Config(Promise.resolve(db));
    await restarted.load();
    expect(restarted.hasSavedBiddingRules).toBe(true);
    expect(restarted.miningSetupStatus).toBe(MiningSetupStatus.Checklist);
    expect(restarted.biddingRules.minimumTenDayReturnPct).toBe(75);
  } finally {
    await db.close();
  }
});

it('commits vault capital goals before publishing them and preserves the saved goals after a failed edit', async () => {
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();
  try {
    config.vaultingSetupStatus = VaultingSetupStatus.Checklist;
    const saved = { ...config.vaultSetup, securitizationMicrogons: 2_400_000_000n, committedMicronots: 50_000_000n };
    await config.saveVaultSetup(saved);
    const proposed = { ...saved, securitizationMicrogons: 3_000_000_000n, committedMicronots: 80_000_000n };
    const wallet = { availableMicrogons: 0n, availableMicronots: 0n };
    await db.sql.execute(
      "CREATE TRIGGER RejectVaultSetupSave BEFORE INSERT ON Config BEGIN SELECT RAISE(ABORT, 'Interrupted vault setup save'); END",
    );
    const saving = config.saveVaultSetup(proposed);
    expect(config.vaultSetup).toEqual(saved);
    await expect(saving).rejects.toThrow('Interrupted vault setup save');
    expect(config.vaultSetup).toEqual(saved);
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).vaultSetup!)).toEqual(saved);
    expect(MyVault.getFundingState(config, wallet).requiredMicrogons).toBe(2_402_000_000n);

    await db.sql.execute('DROP TRIGGER RejectVaultSetupSave');
    await config.saveVaultSetup(proposed);
    expect(config.vaultSetup).toEqual(proposed);
    expect(MyVault.getFundingState(config, wallet)).toMatchObject({
      requiredMicrogons: 3_002_000_000n,
      requiredMicronots: 80_000_000n,
      isFullyFunded: false,
    });
    instanceChecks.delete(Config.prototype.constructor);
    const restarted = new Config(Promise.resolve(db));
    await restarted.load();
    expect(restarted.vaultSetup).toEqual(proposed);
    expect(restarted.hasSavedVaultSetup).toBe(true);
  } finally {
    await db.close();
  }
});

it('restores return and Stabilizer alert preferences after restart', async () => {
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();

  config.returnMetric = 'APY';
  await config.saveStabilizerBuyAlert({ minimumApy: 12 });

  instanceChecks.delete(Config.prototype.constructor);
  const restarted = new Config(Promise.resolve(db));
  await restarted.load();
  expect(restarted.returnMetric).toBe('APY');
  expect(restarted.stabilizerBuyAlert).toEqual({
    minimumApy: 12,
  });

  await db.sql.execute(
    "CREATE TRIGGER RejectAlertSave BEFORE INSERT ON Config BEGIN SELECT RAISE(ABORT, 'Interrupted alert save'); END",
  );
  const previous = restarted.stabilizerBuyAlert;
  const previousStored = (await db.configTable.fetchAllAsObject()).stabilizerBuyAlert;
  const removing = restarted.saveStabilizerBuyAlert(undefined);
  expect(restarted.stabilizerBuyAlert).toEqual(previous);
  await expect(removing).rejects.toThrow('Interrupted alert save');
  expect(restarted.stabilizerBuyAlert).toEqual(previous);
  expect((await db.configTable.fetchAllAsObject()).stabilizerBuyAlert).toBe(previousStored);

  await db.sql.execute('DROP TRIGGER RejectAlertSave');
  await restarted.saveStabilizerBuyAlert(undefined);

  instanceChecks.delete(Config.prototype.constructor);
  const cleared = new Config(Promise.resolve(db));
  await cleared.load();
  expect(cleared.stabilizerBuyAlert).toBeUndefined();
  await db.close();
});

it('publishes replaced secret ciphertext only after commit and keeps it through later saves', async () => {
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.digitalOceanAccount = { encryptedApiKey: 'encrypted-service-before' };
  config.serverAdd = { digitalOcean: {} };
  await config.save();

  try {
    const replacements = { 'encrypted-service-before': 'encrypted-service-after' };
    await expect(
      db.transaction(async transaction => {
        await config.replaceEncryptedSecrets(replacements, transaction);
        expect(config.readEncryptedSecrets()).toEqual({ digitalOceanApiKey: 'encrypted-service-before' });
        throw new Error('Abort the settings change');
      }),
    ).rejects.toThrow('Abort the settings change');
    expect(config.digitalOceanAccount?.encryptedApiKey).toBe('encrypted-service-before');
    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).digitalOceanAccount!)).toEqual(
      config.digitalOceanAccount,
    );

    // Saving a changed server choice must preserve the rotated credential.
    config.serverAdd = { ...config.serverAdd, localComputer: {} };
    config.selectedTab = TopTab.Mining;
    await db.transaction(async transaction => {
      await config.replaceEncryptedSecrets(replacements, transaction);
      expect(config.digitalOceanAccount?.encryptedApiKey).toBe('encrypted-service-before');
    });
    expect(config.readEncryptedSecrets()).toEqual({ digitalOceanApiKey: 'encrypted-service-after' });
    expect(config.serverAdd?.localComputer).toEqual({});

    await config.save();
    const stored = await db.configTable.fetchAllAsObject();
    expect(JsonExt.parse(stored.digitalOceanAccount!)).toEqual(config.digitalOceanAccount);
    expect(JsonExt.parse(stored.serverAdd!)).toEqual({ digitalOcean: {}, localComputer: {} });
    expect(JsonExt.parse(stored.selectedTab!)).toBe(TopTab.Mining);
  } finally {
    await db.close();
  }
});

it('persists backed-up certification details without requesting mnemonic deletion', async () => {
  const db = await createTestDb();
  const nativeCommands = vi.mocked(invokeWithTimeout);
  nativeCommands.mockClear();

  try {
    await db.configTable.insertOrReplace({
      certificationDetails: JsonExt.stringify({ hasSavedMnemonic: true, showBonusTooltip: true }),
    });
    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();

    config.setCertificationDetails({ showBonusTooltip: false });
    await config.save();

    expect(JsonExt.parse((await db.configTable.fetchAllAsObject()).certificationDetails!)).toMatchObject({
      hasSavedMnemonic: true,
      showBonusTooltip: false,
    });
    expect(nativeCommands).not.toHaveBeenCalledWith('cleanup_mnemonic_files', expect.anything(), expect.anything());
  } finally {
    nativeCommands.mockClear();
    await db.close();
  }
});

it.each([
  VaultingSetupStatus.None,
  VaultingSetupStatus.Checklist,
  VaultingSetupStatus.Installing,
  VaultingSetupStatus.Finished,
])('migrates vault creation choices and status across restart: %s', async status => {
  const { db, migrateToLatest } = await createTestDbAtMigration(37);
  const oldRules = {
    baseMicrogonCommitment: 3_000_000_000n,
    baseMicronotCommitment: 5_000_000n,
    securitizationRatio: 1.5,
    btcFlatFee: 3_000_000n,
    btcPctFee: 4.5,
    capitalForSecuritizationPct: 90,
    capitalForTreasuryPct: 10,
    profitSharingPct: 37,
  };
  await db.configTable.insertOrReplace({
    vaultingSetupStatus: JsonExt.stringify(status),
    vaultingRules: JsonExt.stringify(oldRules),
  } as Record<string, string>);
  await migrateToLatest();
  const expected = {
    securitizationMicrogons: 3_000_000_000n,
    committedMicronots: 5_000_000n,
    securitizationRatio: 1.5,
    btcFlatFee: 3_000_000n,
    btcPctFee: 4.5,
  };
  const stored = await db.configTable.fetchAllAsObject();
  expect(JsonExt.parse(stored.vaultSetup!)).toEqual(expected);
  expect(stored).not.toHaveProperty('vaultingRules');

  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();
  const { securitizationRatio: _obsoleteRatio, ...currentChoices } = expected;
  expect(config.vaultSetup).toEqual(currentChoices);
  expect(config.vaultingSetupStatus).toBe(status);
  expect(config.hasSavedVaultSetup).toBe(true);

  instanceChecks.delete(Config.prototype.constructor);
  const restarted = new Config(Promise.resolve(db));
  await restarted.load();
  expect(restarted.vaultSetup).toEqual(currentChoices);
  expect(restarted.vaultingSetupStatus).toBe(status);
  await db.close();
});

it('can load config from db state', async () => {
  const dbPromise = createMockedDbPromise({
    miningSetupStatus: `"${MiningSetupStatus.Finished}"`,
    postWelcomeLaunchCount: '4',
  });
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(dbPromise);
  await config.load();
  expect(config.miningSetupStatus).toBe(MiningSetupStatus.Finished);
  expect(config.postWelcomeLaunchCount).toBe(4);
});

it('keeps Crosschain Transfers available after it has been activated', async () => {
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();

  config.hasActivatedCrosschain = true;
  await config.save();

  instanceChecks.delete(Config.prototype.constructor);
  const restoredConfig = new Config(Promise.resolve(db));
  await restoredConfig.load();

  expect(restoredConfig.hasActivatedCrosschain).toBe(true);
  await db.close();
});

it('publishes Stabilizer Buy activation after a successful save and allows retry after failure', async () => {
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();
  await db.sql.execute(
    `CREATE TRIGGER RejectStabilizerSetup BEFORE INSERT ON Config
     WHEN NEW.key = 'hasActivatedStabilizerBuys'
     BEGIN SELECT RAISE(ABORT, 'Interrupted setup save'); END`,
  );

  const activation = config.activateStabilizerBuys();
  expect(config.hasActivatedStabilizerBuys).toBe(false);
  await expect(activation).rejects.toThrow('Interrupted setup save');
  expect(config.hasActivatedStabilizerBuys).toBe(false);
  expect((await db.configTable.fetchAllAsObject()).hasActivatedStabilizerBuys).toBe('false');

  await db.sql.execute('DROP TRIGGER RejectStabilizerSetup');
  await Promise.all([config.activateStabilizerBuys(), config.activateStabilizerBuys()]);
  await config.save();
  expect(config.hasActivatedStabilizerBuys).toBe(true);
  expect((await db.configTable.fetchAllAsObject()).hasActivatedStabilizerBuys).toBe('true');
  await db.close();
});

it('remembers that Discord was connected after config reloads', async () => {
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();

  config.hasConnectedDiscord = true;
  await config.save();

  instanceChecks.delete(Config.prototype.constructor);
  const restoredConfig = new Config(Promise.resolve(db));
  await restoredConfig.load();

  expect(restoredConfig.hasConnectedDiscord).toBe(true);
  await db.close();
});

it('persists unchanged vault fees when retrying a failed settings write', async () => {
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.vaultSetup.btcFlatFee = 2_000_000n;
  await config.saveVaultSetup();

  config.vaultSetup.btcFlatFee = 3_000_000n;
  vi.spyOn(db, 'execute').mockRejectedValueOnce(new Error('Synthetic settings write failure'));
  await expect(config.saveVaultSetup()).rejects.toThrow('Synthetic settings write failure');
  await config.saveVaultSetup();

  instanceChecks.delete(Config.prototype.constructor);
  const restarted = new Config(Promise.resolve(db));
  await restarted.load();
  expect(restarted.vaultSetup.btcFlatFee).toBe(3_000_000n);
  await db.close();
});

it('does not recover operation state from cached mining or vault activity', async () => {
  const dbPromise = createMockedDbPromise({
    miningSetupStatus: `"${MiningSetupStatus.Checklist}"`,
    vaultingSetupStatus: `"${VaultingSetupStatus.Installing}"`,
    hasMiningBids: 'false',
    hasMiningSeats: 'true',
    vaultSetup: JsonExt.stringify(Config.getDefault('vaultSetup'), 2),
  });
  const db = await dbPromise;
  const miningActivitySpy = vi
    .spyOn(db, 'select')
    .mockRejectedValue(new Error('cached mining activity should not be queried'));
  const vaultActivitySpy = vi
    .spyOn(db.vaultsTable, 'get')
    .mockRejectedValue(new Error('cached vault activity should not be queried'));
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(dbPromise);

  await config.load();

  expect(miningActivitySpy).not.toHaveBeenCalled();
  expect(vaultActivitySpy).not.toHaveBeenCalled();
  expect(config.miningSetupStatus).toBe(MiningSetupStatus.Checklist);
  expect(config.vaultingSetupStatus).toBe(VaultingSetupStatus.Installing);
  expect(config.hasMiningBids).toBe(false);
  expect(config.hasMiningSeats).toBe(true);
});

it.each(['loading', 'ARGON_NETWORK_NAME'])('clears fake upstream state stored with %s', async routerHost => {
  const dbPromise = createMockedDbPromise({
    bootstrapDetails: JsonExt.stringify({ type: BootstrapType.Public, routerHost }),
    upstreamOperator: JsonExt.stringify({ name: 'Fake upstream' }),
  });
  const db = await dbPromise;
  const saveSpy = vi.spyOn(db.configTable, 'insertOrReplace');
  instanceChecks.delete(Config.prototype.constructor);
  const config = new Config(dbPromise);

  await config.load();

  expect(config.bootstrapDetails).toBeUndefined();
  expect(config.upstreamOperator).toBeUndefined();
  expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({ bootstrapDetails: '', upstreamOperator: '' }));
});

it.each([
  { vaultReadState: 'readable vault', vaultReadFails: false },
  { vaultReadState: 'damaged vault table', vaultReadFails: true },
])('preserves established operation state when recreating the local database with a $vaultReadState', async params => {
  const { vaultReadFails } = params;
  const db = await createTestDb();
  const replacementDb = await createTestDb();
  const miningHistory = [{ frameId: 10, bids: [], seats: [] }];
  const pluginSqlLoad = vi.spyOn(PluginSql, 'load').mockResolvedValue(replacementDb.sql);

  try {
    await db.configTable.insertOrReplace({
      bootstrapDetails: JsonExt.stringify({ type: BootstrapType.Public, routerHost: 'custom-router' }, 2),
      hasExtensionTreasury: 'true',
      hasExtensionOperations: 'true',
      hasActivatedStabilizerBuys: 'true',
      experimental: JsonExt.stringify({ addressBook: true }),
      miningSetupStatus: `"${MiningSetupStatus.Finished}"`,
      vaultingSetupStatus: `"${VaultingSetupStatus.Finished}"`,
      onboardingSetupStatus: `"${OnboardingSetupStatus.Finished}"`,
      isServerInstalled: 'true',
      hasMiningBids: 'true',
      hasMiningSeats: 'true',
      walletAccountsHadPreviousLife: 'true',
      walletPreviousLifeRecovered: 'true',
      miningBotAccountPreviousHistory: JsonExt.stringify(miningHistory),
    });
    await db.vaultsTable.insert({
      id: 1,
      hdPath: '//vaulting',
      createdAtBlockHeight: 10,
      lastTermsUpdateHeight: 20,
      operationalFeeMicrogons: 30n,
      isClosed: false,
    });
    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();

    if (vaultReadFails) {
      vi.spyOn(db.vaultsTable, 'get').mockRejectedValue(new Error('vault table is unreadable'));
    }

    const restarter = new Restarter(Promise.resolve(db), config);
    vi.spyOn(restarter, 'deleteAndCreateLocalDatabase').mockResolvedValue();
    vi.spyOn(restarter, 'restart').mockImplementation(() => undefined);
    await restarter.migrateToFreshLocalDatabase();

    const recoverAccount = vi.fn(async () => ({}));
    const { walletKeys: restoredWalletKeys } = createTestWallet('//Alice');
    const previousLifeSpy = getStartupClient;
    previousLifeSpy.mockClear();
    instanceChecks.delete(Config.prototype.constructor);
    const restoredConfig = new Config(Promise.resolve(replacementDb));
    const restoredStartup = new AppStartup(restoredConfig, restoredWalletKeys, startupClients);
    await restoredStartup.initialize();
    await restoredStartup.recoverPreviousWalletHistory({ findHistory: recoverAccount } as unknown as WalletRecovery);

    expect(previousLifeSpy).not.toHaveBeenCalled();
    expect(recoverAccount).not.toHaveBeenCalled();
    expect(restoredStartup.isRecoveringHistory).toBe(false);
    expect(restoredConfig.hasExtensionTreasury).toBe(true);
    expect(restoredConfig.hasExtensionOperations).toBe(true);
    expect(restoredConfig.hasActivatedStabilizerBuys).toBe(true);
    expect(restoredConfig.experimental.addressBook).toBe(true);
    expect(restoredConfig.bootstrapDetails).toEqual({
      type: BootstrapType.Public,
      routerHost: 'custom-router',
    });
    expect(restoredConfig.miningSetupStatus).toBe(MiningSetupStatus.Finished);
    expect(restoredConfig.vaultingSetupStatus).toBe(VaultingSetupStatus.Finished);
    expect(restoredConfig.onboardingSetupStatus).toBe(OnboardingSetupStatus.Finished);
    expect(restoredConfig.isServerInstalled).toBe(true);
    expect(restoredConfig.hasMiningBids).toBe(true);
    expect(restoredConfig.hasMiningSeats).toBe(true);
    expect(restoredConfig.walletAccountsHadPreviousLife).toBe(true);
    expect(restoredConfig.walletPreviousLifeRecovered).toBe(true);
    expect(restoredConfig.miningBotAccountPreviousHistory).toEqual(miningHistory);

    const restoredVault = await replacementDb.vaultsTable.get();
    if (vaultReadFails) {
      expect(restoredVault).toBeUndefined();
    } else {
      expect(restoredVault).toEqual(
        expect.objectContaining({
          id: 1,
          hdPath: '//vaulting',
          createdAtBlockHeight: 10,
          lastTermsUpdateHeight: 20,
          operationalFeeMicrogons: 30n,
          isClosed: false,
        }),
      );
    }
  } finally {
    pluginSqlLoad.mockRestore();
    await db.close();
    await replacementDb.close();
  }
});

it('preserves contacts and connected Ethereum wallets when recreating the local database', async () => {
  const db = await createTestDb();
  const replacementDb = await createTestDb();
  const pluginSqlLoad = vi.spyOn(PluginSql, 'load').mockResolvedValue(replacementDb.sql);

  try {
    const keys = createTestWallet('//Alice').walletKeys;
    const contactAddress = encodeAddress(new Uint8Array(32).fill(23));
    const getContactClient = async () => {
      throw new Error('Unexpected profile lookup');
    };
    const addressBook = new AddressBook(Promise.resolve(db), keys, getContactClient);
    const miningAddress = encodeAddress(new Uint8Array(32).fill(30));
    await addressBook.saveContact({
      name: 'Test Contact',
      address: contactAddress,
      miningAddress,
      upstreamName: 'Example Upstream',
    });
    const originalContacts = await db.contactsTable.fetchAll();
    await db.walletsTable.createDefaultEthereum({
      address: '0x1111111111111111111111111111111111111111',
      derivationPath: "m/44'/60'/0'/0'/0'",
    });
    await db.walletsTable.importExternalEthereum({
      name: 'Imported Ethereum',
      address: '0x2222222222222222222222222222222222222222',
      coreEthereumAddress: '0x1111111111111111111111111111111111111111',
      derivationPath: "m/44'/60'/0'/0'/7'",
      secretKind: 'mnemonic',
      encryptedSecret: 'encrypted-wallet-secret',
    });
    const originalWallets = await db.walletsTable.fetchEthereumWallets();

    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();

    const restarter = new Restarter(Promise.resolve(db), config);
    vi.spyOn(restarter, 'deleteAndCreateLocalDatabase').mockResolvedValue();
    vi.spyOn(restarter, 'restart').mockImplementation(() => undefined);

    await restarter.migrateToFreshLocalDatabase();

    expect(await replacementDb.walletsTable.fetchEthereumWallets()).toEqual(originalWallets);
    const restoredAddressBook = new AddressBook(Promise.resolve(replacementDb), keys, getContactClient);
    await restoredAddressBook.load();
    expect(restoredAddressBook.getName(contactAddress)).toBe('Test Contact');
    expect(restoredAddressBook.getName(miningAddress)).toBe('Test Contact');
    expect(restoredAddressBook.data.contacts).toEqual(originalContacts);
  } finally {
    pluginSqlLoad.mockRestore();
    await db.close();
    await replacementDb.close();
  }
});

it.each([false, true])('recreates a wiped local server (already missing: %s)', async vmMissing => {
  const { db, migrateToLatest } = await createTestDbAtMigration(47);
  const replacementDb = await createTestDb();
  vi.spyOn(PluginSql, 'load').mockResolvedValue(replacementDb.sql);
  const activate = vi.spyOn(LocalMachine, 'activate').mockResolvedValue({ sshPort: 56285 });

  try {
    await db.configTable.insertOrReplace({
      serverAdd: JsonExt.stringify({ localComputer: {} }, 2),
      serverDetails: JsonExt.stringify(
        {
          ipAddress: '127.0.0.1',
          sshPort: 56285,
          sshUser: 'argon',
          type: ServerType.LocalComputer,
          workDir: '/app',
          localVmId: vmMissing ? undefined : 'replacement',
        },
        2,
      ),
      isServerInstalled: 'true',
      certificationDetails: JsonExt.stringify({
        hasSavedMnemonic: true,
        dismissedWelcomeToOperationsOverlay: true,
      }),
    });
    await migrateToLatest();
    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();
    activate.mockClear();

    const restarter = new Restarter(Promise.resolve(db), config);
    if (vmMissing) {
      vi.spyOn(restarter, 'getServer').mockRejectedValue(new Error('connection refused'));
      vi.spyOn(LocalMachine, 'directory').mockResolvedValue('/synthetic/virtual-machine');
      vi.mocked(pathExists).mockResolvedValue(false);
    } else {
      vi.spyOn(restarter, 'getServer').mockResolvedValue({ completelyWipeEverything: vi.fn() } as any);
    }
    vi.spyOn(restarter, 'deleteAndCreateLocalDatabase').mockResolvedValue();
    vi.spyOn(restarter, 'restart').mockImplementation(() => undefined);

    await restarter.run(
      new Set([
        AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
        AdvancedRestartOption.RecreateLocalDatabase,
        AdvancedRestartOption.ReloadAppUi,
      ]),
      { installer: { stop: vi.fn(), isDockerHostProxy: true }, isRestarting: false, isRunning: false } as any,
    );

    instanceChecks.delete(Config.prototype.constructor);
    const restoredConfig = new Config(Promise.resolve(replacementDb));
    await restoredConfig.load();

    expect(restoredConfig.serverAdd).toEqual({ localComputer: {} });
    expect(restoredConfig.serverDetails).toMatchObject(Config.getDefault('serverDetails') as Config['serverDetails']);
    expect(restoredConfig.serverDetails.localVmId).toBe(vmMissing ? undefined : 'replacement');
    expect(restoredConfig.isServerInstalled).toBe(false);
    expect(restoredConfig.certificationDetails).toEqual({
      hasSavedMnemonic: true,
      dismissedWelcomeToOperationsOverlay: true,
    });
    expect(activate).not.toHaveBeenCalled();
  } finally {
    vi.mocked(pathExists).mockReset();
    vi.restoreAllMocks();
    await db.close();
    await replacementDb.close();
  }
});

it('preserves an unreachable local server instead of deleting its storage without a backup', async () => {
  const db = await createTestDb();
  const config = new Config(Promise.resolve(db));
  await config.load();
  config.isServerInstalled = true;
  config.serverDetails = { ipAddress: '127.0.0.1', sshUser: 'argon', type: ServerType.LocalComputer, workDir: '/app' };
  await config.save();
  const restarter = new Restarter(Promise.resolve(db), config);
  vi.spyOn(restarter, 'getServer').mockRejectedValue(new Error('connection refused'));
  vi.spyOn(LocalMachine, 'directory').mockResolvedValue('C:\\synthetic\\virtual-machine');
  vi.mocked(pathExists).mockResolvedValue(true);
  const removeVm = vi.spyOn(LocalMachine, 'remove').mockResolvedValue(undefined);
  try {
    await expect(
      restarter.run(new Set([AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine]), {
        installer: { stop: vi.fn(), isDockerHostProxy: true },
        isRestarting: false,
        isRunning: false,
      } as any),
    ).rejects.toThrow('connection refused');
    const reloaded = new Config(Promise.resolve(db));
    await reloaded.load();
    expect(reloaded.isServerInstalled).toBe(true);
    expect(reloaded.serverDetails).toEqual(config.serverDetails);
    expect(pathExists).toHaveBeenCalledWith('C:\\synthetic\\virtual-machine');
    expect(removeVm).not.toHaveBeenCalled();
  } finally {
    vi.mocked(pathExists).mockReset();
    vi.restoreAllMocks();
    await db.close();
  }
});

it('preserves a wiped remote server connection for reinstallation', async () => {
  const { db, migrateToLatest } = await createTestDbAtMigration(47);
  const replacementDb = await createTestDb();
  const pluginSqlLoad = vi.spyOn(PluginSql, 'load').mockResolvedValue(replacementDb.sql);
  const serverDetails = {
    ipAddress: '203.0.113.10',
    sshUser: 'root',
    type: ServerType.DigitalOcean,
    workDir: '~',
  };
  const serverAdd = { digitalOcean: { encryptedApiKey: 'encrypted-token' } };

  try {
    await db.configTable.insertOrReplace({
      serverAdd: JsonExt.stringify(serverAdd, 2),
      serverDetails: JsonExt.stringify(serverDetails, 2),
      isServerInstalled: 'true',
    });
    await migrateToLatest();
    const { walletKeys } = createTestWallet('//Alice');
    instanceChecks.delete(Config.prototype.constructor);
    const config = new Config(Promise.resolve(db));
    await config.load();

    const restarter = new Restarter(Promise.resolve(db), config);
    vi.spyOn(restarter, 'getServer').mockResolvedValue({ completelyWipeEverything: vi.fn() } as any);
    vi.spyOn(restarter, 'deleteAndCreateLocalDatabase').mockResolvedValue();
    vi.spyOn(restarter, 'restart').mockImplementation(() => undefined);

    await restarter.run(
      new Set([
        AdvancedRestartOption.CompletelyWipeAndReinstallCloudMachine,
        AdvancedRestartOption.RecreateLocalDatabase,
        AdvancedRestartOption.ReloadAppUi,
      ]),
      { installer: { stop: vi.fn() }, isRestarting: false, isRunning: false } as any,
    );

    instanceChecks.delete(Config.prototype.constructor);
    const restoredConfig = new Config(Promise.resolve(replacementDb));
    await restoredConfig.load();

    expect(restoredConfig.serverDetails).toEqual(serverDetails);
    expect(restoredConfig.serverAdd).toEqual({ digitalOcean: {} });
    expect(restoredConfig.digitalOceanAccount).toEqual(serverAdd.digitalOcean);
    expect(restoredConfig.isServerInstalled).toBe(false);
  } finally {
    pluginSqlLoad.mockRestore();
    await db.close();
    await replacementDb.close();
  }
});

vi.mock('@vueuse/core', async importOriginal => ({
  ...(await importOriginal()),
  useWindowFocus: vi.fn(),
  useDocumentVisibility: vi.fn(),
}));

it('reminds on daily app opening, defers dialogs, and persists the displayed day across restarts and write retry', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 7, 23, 55));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const focused = ref(true);
  vi.mocked(useWindowFocus).mockReturnValue(focused);
  vi.mocked(useDocumentVisibility).mockReturnValue(ref<DocumentVisibilityState>('visible'));
  const db = await createTestDb();
  onTestFinished(() => db.close());
  instanceChecks.delete(Config.prototype.constructor);
  let config = reactive(new Config(Promise.resolve(db)));
  await config.load();
  const configAccessor = vi.spyOn(configStore, 'getConfig').mockReturnValue(config);
  onTestFinished(() => configAccessor.mockRestore());
  const ready = ref(false);
  const notice: IBitcoinLockExpiryNotice = {
    lock: createLock({
      uuid: 'daily-renewal',
      utxoId: 7,
      status: BitcoinLockStatus.LockFunded,
      createdAt: '2026-01-01',
    }),
    actionDueAt: new Date(2026, 11, 24).valueOf(),
  };
  const notices = ref<IBitcoinLockExpiryNotice[]>([]);
  const { root, renderer } = createVueTestRenderer();
  let reminder!: ReturnType<typeof useBitcoinLockRenewalReminder>;
  const reminderApp = {
    setup() {
      reminder = useBitcoinLockRenewalReminder(notices, ready);
      return () => null;
    },
  };
  let app = renderer.createApp(reminderApp);
  onTestFinished(() => app.unmount());
  let otherDialog = reserveOverlayZIndex();
  onTestFinished(() => releaseOverlayZIndex(otherDialog));
  app.mount(root);
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  ready.value = true;
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  notices.value = [notice];
  releaseOverlayZIndex(otherDialog);
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  otherDialog = reserveOverlayZIndex();
  focused.value = false;
  await nextTick();
  focused.value = true;
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  releaseOverlayZIndex(otherDialog);
  await vi.waitFor(() => expect(reminder.isOpen).toBe(true));
  await vi.waitFor(() => expect(config.lastBitcoinLockRenewalReminderDay).toBe('2026-12-07'));
  basicEmitter.emit('closeAllOverlays');
  focused.value = false;
  await nextTick();
  focused.value = true;
  await nextTick();
  expect(reminder.isOpen).toBe(false);

  app.unmount();
  instanceChecks.delete(Config.prototype.constructor);
  config = reactive(new Config(Promise.resolve(db)));
  await config.load();
  configAccessor.mockReturnValue(config);
  app = renderer.createApp(reminderApp);
  app.mount(root);
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  vi.setSystemTime(new Date(2026, 11, 8, 0, 5));
  await nextTick();
  expect(reminder.isOpen).toBe(false);

  await db.execute(`CREATE TRIGGER reject_reminder_day BEFORE INSERT ON Config
    WHEN NEW.key = 'lastBitcoinLockRenewalReminderDay'
    BEGIN SELECT RAISE(ABORT, 'test reminder write failed'); END`);
  const saveDay = vi.spyOn(config, 'saveBitcoinLockRenewalReminderDay');
  focused.value = false;
  await nextTick();
  focused.value = true;
  await vi.waitFor(() => expect(reminder.isOpen).toBe(true));
  await expect(saveDay.mock.results[0].value).rejects.toThrow('test reminder write failed');
  expect(config.lastBitcoinLockRenewalReminderDay).toBe('2026-12-07');
  expect(JSON.parse((await db.configTable.fetchAllAsObject()).lastBitcoinLockRenewalReminderDay!)).toBe('2026-12-07');
  notices.value = [];
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  notices.value = [notice];
  await nextTick();
  expect(reminder.isOpen).toBe(false);
  await db.execute('DROP TRIGGER reject_reminder_day');
  focused.value = false;
  await nextTick();
  focused.value = true;
  await vi.waitFor(() => expect(config.lastBitcoinLockRenewalReminderDay).toBe('2026-12-08'));
  expect(reminder.isOpen).toBe(false);
  expect(JSON.parse((await db.configTable.fetchAllAsObject()).lastBitcoinLockRenewalReminderDay!)).toBe('2026-12-08');
});

it('migrates the installed server into a stable active record and retains its cloud credential after selecting a custom host', async () => {
  const { db, migrateToLatest } = await createTestDbAtMigration(47);
  const details = {
    ipAddress: '203.0.113.10',
    port: 2222,
    sshUser: 'root',
  };
  await db.configTable.insertOrReplace({
    serverDetails: JsonExt.stringify(details),
    serverAdd: JsonExt.stringify({ digitalOcean: { encryptedApiKey: 'synthetic-encrypted-token' } }),
    isServerInstalled: 'true',
  });
  await migrateToLatest();
  try {
    const config = new Config(Promise.resolve(db));
    await config.load();
    const activeId = config.servers.activeId!;
    expect(config.servers.records).toHaveLength(1);
    expect(config.serverDetails).toEqual({
      ipAddress: details.ipAddress,
      sshPort: 2222,
      sshUser: 'root',
      type: ServerType.DigitalOcean,
      workDir: '~',
    });
    config.serverDetails = { ...config.serverDetails, bootstrapEndpointSequence: 7 };
    config.serverAdd = { customServer: { ipAddress: '203.0.113.20', port: 22, sshUser: 'root' } };
    await config.save();

    const restarted = new Config(Promise.resolve(db));
    await restarted.load();
    expect(restarted.servers.activeId).toBe(activeId);
    expect(restarted.servers.records).toHaveLength(1);
    expect(restarted.serverDetails.bootstrapEndpointSequence).toBe(7);
    expect(restarted.readEncryptedSecrets()).toEqual({ digitalOceanApiKey: 'synthetic-encrypted-token' });
    const stored = await db.configTable.fetchAllAsObject();
    expect(stored.serverDetails).toBeUndefined();
    expect(stored.servers).not.toContain('synthetic-encrypted-token');
    expect(stored.serverAdd).not.toContain('synthetic-encrypted-token');
  } finally {
    await db.close();
  }
});
