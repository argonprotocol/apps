import { z } from 'zod';
import { BiddingRulesSchema, UnitOfMeasurement } from '@argonprotocol/apps-core';

const CurrencyKeySchema = z.enum([
  UnitOfMeasurement.ARGN,
  UnitOfMeasurement.USD,
  UnitOfMeasurement.EUR,
  UnitOfMeasurement.GBP,
  UnitOfMeasurement.INR,
]);

export const MiningGoalsSchema = z.object({
  type: z.enum(['Min', 'MinPercent']),
  period: z.enum(['Day', 'Total']).default('Total'),
  count: z.number().int().nonnegative(),
  percent: z.number().min(0).max(100),
});

const HostOrIpSchema = z
  .string()
  .refine(value => value === '' || !/^[a-z]+:\/\//i.test(value), 'Must not include a protocol prefix');

export enum TopTab {
  // Basics
  Home = 'Home',
  Network = 'Network',
  MarketStabilizers = 'MarketStabilizers',

  ArgonBonds = 'ArgonBonds',
  ArgonotStaking = 'ArgonotStaking',
  BitcoinLocks = 'BitcoinLocks',

  Mining = 'Mining',
  Vaulting = 'Vaulting',
  CrosschainTransfers = 'CrosschainTransfers',
  Onboarding = 'Onboarding',
}

export enum InstallStepKey {
  ServerConnect = 'ServerConnect',
  FileUpload = 'FileUpload',
  UbuntuCheck = 'UbuntuCheck',
  DockerInstall = 'DockerInstall',
  BitcoinInstall = 'BitcoinInstall',
  ArgonInstall = 'ArgonInstall',
  MiningLaunch = 'MiningLaunch',
}

export enum InstallStepErrorType {
  Unknown = 'Unknown',
  ServerConnect = InstallStepKey.ServerConnect,
  FileUpload = InstallStepKey.FileUpload,
  UbuntuCheck = InstallStepKey.UbuntuCheck,
  DockerInstall = InstallStepKey.DockerInstall,
  BitcoinInstall = InstallStepKey.BitcoinInstall,
  ArgonInstall = InstallStepKey.ArgonInstall,
  MiningLaunch = InstallStepKey.MiningLaunch,
}

export enum InstallStepStatus {
  Pending = 'Pending',
  Working = 'Working',
  Completing = 'Completing',
  Completed = 'Completed',
  Failed = 'Failed',
  Hidden = 'Hidden',
}

export enum MiningSetupStatus {
  None = 'None',
  Checklist = 'Checklist',
  Installing = 'Installing',
  Finished = 'Finished',
}

export enum VaultingSetupStatus {
  None = 'None',
  Checklist = 'Checklist',
  Installing = 'Installing',
  Finished = 'Finished',
}

export enum OnboardingSetupStatus {
  None = 'None',
  Checklist = 'Checklist',
  Installing = 'Installing',
  Finished = 'Finished',
}

export enum ServerType {
  DigitalOcean = 'DigitalOcean',
  CustomServer = 'CustomServer',
  LocalComputer = 'LocalComputer',
}

export enum BootstrapType {
  Private = 'Private',
  Public = 'Public',
}

export const ConfigDigitalOceanAccountSchema = z.object({
  encryptedApiKey: z.string().optional(),
  // Older profiles retain plaintext only until account unlock encrypts it.
  apiKey: z.string().optional(),
});
export const ConfigServerAddDigitalOceanSchema = z.object({});
export const ConfigServerAddLocalComputerSchema = z.object({});
export const ConfigServerAddCustomServerSchema = z.object({
  port: z.number(),
  sshUser: z.string(),
  ipAddress: z.union([z.ipv4(), z.ipv6(), z.literal('')]),
  hasRunningBot: z.boolean().optional(),
});

export const ConfigServerAddSchema = z.object({
  localComputer: ConfigServerAddLocalComputerSchema.optional(),
  digitalOcean: ConfigServerAddDigitalOceanSchema.optional(),
  customServer: ConfigServerAddCustomServerSchema.optional(),
});

export const ConfigServerDetailsSchema = z.object({
  ipAddress: z.union([z.ipv4(), z.ipv6(), z.literal('')]),
  sshPort: z.number().optional(),
  sshHostKey: z.string().optional(),
  gatewayPort: z.number().optional(),
  digitalOceanDropletId: z.string().optional(),
  localVmId: z.string().optional(),
  bootstrapEndpointIndex: z.number().int().nonnegative().optional(),
  bootstrapEndpointSequence: z.number().int().positive().optional(),
  sshUser: z.string(),
  type: z.nativeEnum(ServerType),
  workDir: z.string(),
});

export const ConfigServerRecordSchema = z.object({
  id: z.string(),
  details: ConfigServerDetailsSchema.optional(),
  serverAdd: ConfigServerAddSchema,
});

export const ConfigServersSchema = z.object({
  activeId: z.string().optional(),
  records: z.array(ConfigServerRecordSchema),
});

export const ConfigCertificationDetailsSchema = z.object({
  hasSavedMnemonic: z.boolean(),
  showBonusTooltip: z.boolean().optional(),
  showRewardsCelebration: z.boolean().optional(),
  dismissedCompletionNoticeStepIds: z.array(z.string()).optional(),
  dismissedOperationsUpgradeOverlay: z.boolean().optional(),
  dismissedWelcomeToOperationsOverlay: z.boolean().optional(),
  dismissedOperationsActivatedOverlay: z.boolean().optional(),
});

export const ConfigInstallerStep = z.object({
  progress: z.number(),
  status: z.nativeEnum(InstallStepStatus),
  startDate: z.date().nullable(),
});

export const ConfigServerInstallerSchema = z.object({
  [InstallStepKey.ServerConnect]: ConfigInstallerStep,
  [InstallStepKey.FileUpload]: ConfigInstallerStep,
  [InstallStepKey.UbuntuCheck]: ConfigInstallerStep,
  [InstallStepKey.DockerInstall]: ConfigInstallerStep,
  [InstallStepKey.BitcoinInstall]: ConfigInstallerStep,
  [InstallStepKey.ArgonInstall]: ConfigInstallerStep,
  [InstallStepKey.MiningLaunch]: ConfigInstallerStep,
  errorType: z.nativeEnum(InstallStepErrorType).nullable(),
  errorMessage: z.string().nullable(),
  isRunning: z.boolean(),
});

export const ConfigBootstrapDetailsSchema = z.object({
  type: z.nativeEnum(BootstrapType),
  routerHost: HostOrIpSchema,
});

export const UpstreamOperatorSchema = z.object({
  name: z.string(),
  vaultId: z.number().optional(),
  accountId: z.string().optional(),
  restorePackage: z.string().optional(),
  restorePackageRevision: z.string().optional(),
  encryptedBootstrapRecovery: z.string().optional(),
  bootstrapEndpointSequence: z.number().int().positive().optional(),
});

export const ConfigSyncDetailsSchema = z.object({
  progress: z.number(),
  startDate: z.string().nullable(),
  startPosition: z.number().nullable(),
  errorType: z.string().nullable(),
  errorMessage: z.string().nullable(),
});

export const MiningAccountPreviousHistoryBidSchema = z.object({
  bidPosition: z.number(),
  microgonsBid: z.bigint(),
  micronotsStaked: z.bigint(),
});

export const MiningAccountPreviousHistorySeatSchema = z.object({
  seatPosition: z.number(),
  microgonsBid: z.bigint(),
  micronotsStaked: z.bigint(),
});

export const MiningAccountPreviousHistoryRecordSchema = z.object({
  frameId: z.number(),
  bids: z.array(MiningAccountPreviousHistoryBidSchema),
  seats: z.array(MiningAccountPreviousHistorySeatSchema),
});

// ---- Main Schema ---- //

export const ConfigSchema = z.object({
  experimental: z.object({
    addressBook: z.boolean().optional(),
    serverMaintenance: z.boolean().optional(),
  }),
  version: z.string(),
  ethereumBeaconApiUrl: z.string().optional(),
  ethereumExecutionRpcUrl: z.string().optional(),
  stabilizerBuyAlert: z
    .object({
      minimumApy: z.number().min(0).max(100),
    })
    .optional(),
  lastBitcoinLockRenewalReminderDay: z.string(),
  lastBitcoinLockRenewalNotificationDay: z.string(),

  bootstrapDetails: ConfigBootstrapDetailsSchema.optional(),
  upstreamOperator: UpstreamOperatorSchema.optional(),

  miningSetupStatus: z.nativeEnum(MiningSetupStatus),
  vaultingSetupStatus: z.nativeEnum(VaultingSetupStatus),
  onboardingSetupStatus: z.nativeEnum(OnboardingSetupStatus),

  showWelcomeOverlay: z.boolean(),
  postWelcomeLaunchCount: z.number().int().nonnegative(),
  wasImportedFromLegacy: z.boolean(),
  hasExtensionTreasury: z.boolean(),
  hasExtensionOperations: z.boolean(),
  hasActivatedCrosschain: z.boolean(),
  hasActivatedStabilizerBuys: z.boolean(),
  hasConnectedDiscord: z.boolean(),
  selectedTab: z.nativeEnum(TopTab),

  serverAdd: ConfigServerAddSchema.optional(),
  servers: ConfigServersSchema,
  digitalOceanAccount: ConfigDigitalOceanAccountSchema.optional(),
  serverReplacement: z
    .object({
      fromServerId: z.string(),
      serverId: z.string(),
      phase: z.enum(['preparing', 'installing', 'ready', 'switching', 'activating', 'complete']),
    })
    .optional(),
  serverInstaller: ConfigServerInstallerSchema,
  oldestFrameIdToSync: z.number(),
  latestFrameIdProcessed: z.number(),

  walletAccountsHadPreviousLife: z.boolean(),
  walletPreviousLifeRecovered: z.boolean(),
  miningBotAccountPreviousHistory: z.array(MiningAccountPreviousHistoryRecordSchema).nullable(),

  isServerInstalled: z.boolean(), // is set once after first install
  isServerInstalling: z.boolean(), // is true whenever the Installer is running

  hasMiningSeats: z.boolean(),
  hasMiningBids: z.boolean(),
  biddingRules: BiddingRulesSchema,
  miningGoals: MiningGoalsSchema,
  vaultSetup: z.object({
    securitizationMicrogons: z.bigint(),
    committedMicronots: z.bigint(),
    btcFlatFee: z.bigint(),
    btcPctFee: z.number(),
  }),

  defaultCurrencyKey: CurrencyKeySchema,
  returnMetric: z.enum(['RTD', 'APR', 'APY']),
  userJurisdiction: z.object({
    ipAddress: z.string(),
    city: z.string(),
    region: z.string(),
    countryName: z.string(),
    countryCode: z.string(),
    latitude: z.string(),
    longitude: z.string(),
  }),
  certificationDetails: ConfigCertificationDetailsSchema.optional(),
});

// ---- Optional Type Inference ---- //

export type IMiningAccountPreviousHistoryBid = z.infer<typeof MiningAccountPreviousHistoryBidSchema>;
export type IMiningAccountPreviousHistorySeat = z.infer<typeof MiningAccountPreviousHistorySeatSchema>;
export type IMiningAccountPreviousHistoryRecord = z.infer<typeof MiningAccountPreviousHistoryRecordSchema>;

export type IConfigServerAddDigitalOcean = z.infer<typeof ConfigServerAddDigitalOceanSchema>;
export type IConfigServerAddLocalComputer = z.infer<typeof ConfigServerAddLocalComputerSchema>;
export type IConfigServerAddCustomServer = z.infer<typeof ConfigServerAddCustomServerSchema>;
export type IConfigServerAdd = z.infer<typeof ConfigServerAddSchema>;

export type IConfigCertificationDetailsSchema = z.infer<typeof ConfigCertificationDetailsSchema>;

export type IConfigServerDetails = z.infer<typeof ConfigServerDetailsSchema>;
export type IConfigServerInstallDetails = z.infer<typeof ConfigServerInstallerSchema>;
export type IConfigInstallStep = z.infer<typeof ConfigInstallerStep>;
export type IConfigSyncDetails = z.infer<typeof ConfigSyncDetailsSchema>;
export type IConfigServerRecord = z.infer<typeof ConfigServerRecordSchema>;
export type IConfigData = z.infer<typeof ConfigSchema>;
export type IConfig = IConfigData & { serverDetails: IConfigServerDetails };

export type IConfigStringified = {
  [K in keyof IConfig]: string;
};

export type IConnectedVault = z.infer<typeof UpstreamOperatorSchema>;

export interface IConfigDefaults {
  experimental: () => IConfig['experimental'];
  ethereumBeaconApiUrl: () => IConfig['ethereumBeaconApiUrl'];
  ethereumExecutionRpcUrl: () => IConfig['ethereumExecutionRpcUrl'];
  stabilizerBuyAlert: () => IConfig['stabilizerBuyAlert'];
  lastBitcoinLockRenewalReminderDay: () => IConfig['lastBitcoinLockRenewalReminderDay'];
  lastBitcoinLockRenewalNotificationDay: () => IConfig['lastBitcoinLockRenewalNotificationDay'];
  bootstrapDetails: () => IConfig['bootstrapDetails'];
  upstreamOperator: () => IConfig['upstreamOperator'];

  miningSetupStatus: () => IConfig['miningSetupStatus'];
  vaultingSetupStatus: () => IConfig['vaultingSetupStatus'];
  onboardingSetupStatus: () => IConfig['onboardingSetupStatus'];

  showWelcomeOverlay: () => IConfig['showWelcomeOverlay'];
  postWelcomeLaunchCount: () => IConfig['postWelcomeLaunchCount'];
  wasImportedFromLegacy: () => IConfig['wasImportedFromLegacy'];
  hasExtensionTreasury: () => IConfig['hasExtensionTreasury'];
  hasExtensionOperations: () => IConfig['hasExtensionOperations'];
  hasActivatedCrosschain: () => IConfig['hasActivatedCrosschain'];
  hasActivatedStabilizerBuys: () => IConfig['hasActivatedStabilizerBuys'];
  hasConnectedDiscord: () => IConfig['hasConnectedDiscord'];
  selectedTab: () => IConfig['selectedTab'];

  serverAdd: () => IConfig['serverAdd'];
  serverDetails: () => IConfig['serverDetails'];
  servers: () => IConfig['servers'];
  digitalOceanAccount: () => IConfig['digitalOceanAccount'];
  serverReplacement: () => IConfig['serverReplacement'];
  serverInstaller: () => IConfig['serverInstaller'];
  oldestFrameIdToSync: () => IConfig['oldestFrameIdToSync'];
  latestFrameIdProcessed: () => IConfig['latestFrameIdProcessed'];
  walletAccountsHadPreviousLife: () => IConfig['walletAccountsHadPreviousLife'];
  walletPreviousLifeRecovered: () => IConfig['walletPreviousLifeRecovered'];
  miningBotAccountPreviousHistory: () => IConfig['miningBotAccountPreviousHistory'];

  isServerInstalled: () => IConfig['isServerInstalled'];
  isServerInstalling: () => IConfig['isServerInstalling'];

  hasMiningSeats: () => IConfig['hasMiningSeats'];
  hasMiningBids: () => IConfig['hasMiningBids'];
  biddingRules: () => IConfig['biddingRules'];
  miningGoals: () => IConfig['miningGoals'];
  vaultSetup: () => IConfig['vaultSetup'];
  defaultCurrencyKey: () => IConfig['defaultCurrencyKey'];
  returnMetric: () => IConfig['returnMetric'];
  userJurisdiction: () => IConfig['userJurisdiction'];
  certificationDetails: () => IConfig['certificationDetails'];
}
