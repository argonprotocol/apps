import packageJson from '../../package.json';
import { Db } from './Db';
import {
  ConfigSchema,
  IConfig,
  IConfigCertificationDetailsSchema,
  IConfigDefaults,
  IConfigStringified,
  InstallStepKey,
  InstallStepStatus,
  MiningSetupStatus,
  OnboardingSetupStatus,
  ServerType,
  TopTab,
  VaultingSetupStatus,
} from '../interfaces/IConfig';
import { MICROGONS_PER_ARGON } from '@argonprotocol/mainchain';
import {
  createDeferred,
  ICurrencyKey,
  type IDeferred,
  JsonExt,
  MicronotPriceChangeType,
  NetworkConfig,
} from '@argonprotocol/apps-core';
import { message as tauriMessage } from '@tauri-apps/plugin-dialog';
import { ensureOnlyOneInstance } from './Utils';
import { UnitOfMeasurement } from './Currency';
import { NETWORK_NAME, NETWORK_URL } from './Env.ts';
import PluginSql from '@tauri-apps/plugin-sql';
import { z, ZodAny } from 'zod';
import { EncryptionSecret, type EncryptionAuthentication } from './EncryptionSecret.ts';

const BOOTSTRAP_NETWORK_PLACEHOLDER = 'ARGON_NETWORK_NAME';
const retiredSeatGoalSchema = z.object({
  seatGoalType: z.enum(['Min', 'Max', 'MinPercent', 'MaxPercent']),
  seatGoalCount: z.number().int().nonnegative(),
  seatGoalPercent: z.number().min(0).max(100),
  seatGoalInterval: z.enum(['Epoch', 'Frame']),
});

function stripSocketProtocol(value: string): string {
  return value.replace(/^[a-z]+:\/\//i, '');
}

export class Config implements IConfig {
  public readonly version: string = packageJson.version;

  public get isLoaded(): boolean {
    return this._loadedDeferred.isSettled;
  }
  public get isLoadedPromise(): Promise<void> {
    return this._loadedDeferred.promise;
  }
  public hasDbMigrationError: boolean;
  public isRestarting: boolean;
  // Session-only credentials are never included in the persisted config fields.
  public digitalOceanApiKey?: string;

  private _loadedDeferred!: IDeferred<void>;

  private _db!: Db;
  private _fieldsToSave: Set<string> = new Set();
  private _dbPromise: Promise<Db>;
  private _loadedData!: IConfig;
  private _rawData = {} as IConfigStringified;
  constructor(dbPromise: Promise<Db>) {
    ensureOnlyOneInstance(this.constructor);
    this._loadedDeferred = createDeferred<void>(false);
    this.hasDbMigrationError = false;
    this.isRestarting = false;

    this._dbPromise = dbPromise;
    this._loadedData = {
      version: packageJson.version,
      experimental: defaults.experimental(),
      showWelcomeOverlay: Config.getDefault(dbFields.showWelcomeOverlay) as IConfig['showWelcomeOverlay'],
      postWelcomeLaunchCount: Config.getDefault(dbFields.postWelcomeLaunchCount) as IConfig['postWelcomeLaunchCount'],
      wasImportedFromLegacy: Config.getDefault(dbFields.wasImportedFromLegacy) as IConfig['wasImportedFromLegacy'],
      hasExtensionTreasury: Config.getDefault(dbFields.hasExtensionTreasury) as IConfig['hasExtensionTreasury'],
      hasExtensionOperations: Config.getDefault(dbFields.hasExtensionOperations) as IConfig['hasExtensionOperations'],
      hasActivatedCrosschain: Config.getDefault(dbFields.hasActivatedCrosschain) as IConfig['hasActivatedCrosschain'],
      hasActivatedStabilizerBuys: Config.getDefault(
        dbFields.hasActivatedStabilizerBuys,
      ) as IConfig['hasActivatedStabilizerBuys'],
      hasConnectedDiscord: Config.getDefault(dbFields.hasConnectedDiscord) as IConfig['hasConnectedDiscord'],
      selectedTab: Config.getDefault(dbFields.selectedTab) as IConfig['selectedTab'],
      ethereumBeaconApiUrl: Config.getDefault(dbFields.ethereumBeaconApiUrl) as IConfig['ethereumBeaconApiUrl'],
      ethereumExecutionRpcUrl: Config.getDefault(
        dbFields.ethereumExecutionRpcUrl,
      ) as IConfig['ethereumExecutionRpcUrl'],
      stabilizerBuyAlert: Config.getDefault(dbFields.stabilizerBuyAlert) as IConfig['stabilizerBuyAlert'],
      lastBitcoinLockRenewalReminderDay: Config.getDefault(
        dbFields.lastBitcoinLockRenewalReminderDay,
      ) as IConfig['lastBitcoinLockRenewalReminderDay'],
      lastBitcoinLockRenewalNotificationDay: Config.getDefault(
        dbFields.lastBitcoinLockRenewalNotificationDay,
      ) as IConfig['lastBitcoinLockRenewalNotificationDay'],
      upstreamOperator: Config.getDefault(dbFields.upstreamOperator) as IConfig['upstreamOperator'],
      serverDetails: {
        ipAddress: '',
        sshUser: '',
        type: ServerType.DigitalOcean,
        workDir: '~',
      },
      miningSetupStatus: Config.getDefault(dbFields.miningSetupStatus) as MiningSetupStatus,
      vaultingSetupStatus: Config.getDefault(dbFields.vaultingSetupStatus) as VaultingSetupStatus,
      onboardingSetupStatus: Config.getDefault(dbFields.onboardingSetupStatus) as OnboardingSetupStatus,
      serverInstaller: Config.getDefault(dbFields.serverInstaller) as IConfig['serverInstaller'],
      oldestFrameIdToSync: Config.getDefault(dbFields.oldestFrameIdToSync) as number,
      latestFrameIdProcessed: Config.getDefault(dbFields.latestFrameIdProcessed) as number,
      walletAccountsHadPreviousLife: Config.getDefault(dbFields.walletAccountsHadPreviousLife) as boolean,
      walletPreviousLifeRecovered: Config.getDefault(dbFields.walletPreviousLifeRecovered) as boolean,
      miningBotAccountPreviousHistory: Config.getDefault(
        dbFields.miningBotAccountPreviousHistory,
      ) as IConfig['miningBotAccountPreviousHistory'],

      isServerInstalled: Config.getDefault(dbFields.isServerInstalled) as boolean,
      isServerInstalling: Config.getDefault(dbFields.isServerInstalling) as boolean,

      hasMiningSeats: Config.getDefault(dbFields.hasMiningSeats) as boolean,
      hasMiningBids: Config.getDefault(dbFields.hasMiningBids) as boolean,
      biddingRules: Config.getDefault(dbFields.biddingRules) as IConfig['biddingRules'],
      miningGoals: defaults.miningGoals(),
      vaultSetup: Config.getDefault(dbFields.vaultSetup) as IConfig['vaultSetup'],
      defaultCurrencyKey: Config.getDefault(dbFields.defaultCurrencyKey) as ICurrencyKey,
      returnMetric: Config.getDefault(dbFields.returnMetric) as IConfig['returnMetric'],
      userJurisdiction: defaults.userJurisdiction(),
      certificationDetails: Config.getDefault(dbFields.certificationDetails) as IConfig['certificationDetails'],
    };
  }

  public async restoreToConnection(sql: PluginSql, replacementData?: Partial<Omit<IConfig, 'version'>>): Promise<void> {
    const preserveFields: (keyof IConfig)[] = replacementData
      ? []
      : [
          'experimental',
          'upstreamOperator',
          'bootstrapDetails',
          'hasExtensionTreasury',
          'hasExtensionOperations',
          'hasActivatedCrosschain',
          'hasActivatedStabilizerBuys',
          'hasConnectedDiscord',
          'serverAdd',
          'serverDetails',
          'isServerInstalled',
          'biddingRules',
          'miningGoals',
          'vaultSetup',
          'miningSetupStatus',
          'vaultingSetupStatus',
          'onboardingSetupStatus',
          'hasMiningBids',
          'hasMiningSeats',
          'oldestFrameIdToSync',
          'miningBotAccountPreviousHistory',
          'walletAccountsHadPreviousLife',
          'walletPreviousLifeRecovered',
          'defaultCurrencyKey',
          'returnMetric',
          'certificationDetails',
        ];

    for (const key of Object.keys(defaults) as (keyof IConfig)[]) {
      this._fieldsToSave.add(key);
      if (!preserveFields.includes(key)) {
        const defaultValue = defaults[key as keyof IConfigDefaults]();
        this._rawData[key] = JsonExt.stringify(defaultValue, 2);
        (this._loadedData as any)[key] = defaultValue as any;
      }
    }
    if (replacementData) {
      Object.assign(this._loadedData, replacementData);
      for (const [key, value] of Object.entries(replacementData)) {
        this._tryFieldsToSave(key as keyof typeof dbFields, value);
      }
    }
    const data = Config.extractDataToSave(this._fieldsToSave, this._rawData);
    const db = await this._dbPromise;
    await db.configTable.insertOrReplace(data, sql);
  }

  public async load(force = false) {
    if (!force && (this._loadedDeferred.isSettled || this._loadedDeferred.isRunning)) {
      return this._loadedDeferred.promise;
    }
    console.log('Config: Loading configuration from database...');
    this._loadedDeferred.setIsRunning(true);
    try {
      const db = await this._dbPromise;
      const fieldsToSave: Set<string> = new Set();
      const loadedData: any = {};
      const rawData = {} as IConfigStringified;

      const dbRawData = await db.configTable.fetchAllAsObject();
      const retiredGoal =
        !dbRawData.miningGoals && dbRawData.biddingRules
          ? retiredSeatGoalSchema.safeParse(JsonExt.parse(dbRawData.biddingRules))
          : undefined;
      const storedBootstrapDetails = dbRawData.bootstrapDetails
        ? JsonExt.parse<IConfig['bootstrapDetails']>(dbRawData.bootstrapDetails)
        : undefined;
      const storedUpstreamOperator = dbRawData.upstreamOperator
        ? JsonExt.parse<IConfig['upstreamOperator']>(dbRawData.upstreamOperator)
        : undefined;
      const storedBootstrapHost = storedBootstrapDetails?.routerHost;
      const clearFakeUpstream =
        (storedBootstrapHost?.toUpperCase() === 'LOADING' || storedBootstrapHost === BOOTSTRAP_NETWORK_PLACEHOLDER) &&
        !storedUpstreamOperator?.encryptedBootstrapRecovery &&
        !storedUpstreamOperator?.restorePackage;
      if (clearFakeUpstream) {
        dbRawData.bootstrapDetails = '';
        dbRawData.upstreamOperator = '';
      }

      if (db.hasMigrationError) {
        this.hasDbMigrationError = true;
      }

      for (const [key, value] of Object.entries(defaults)) {
        let rawValue = dbRawData[key as keyof typeof dbRawData];
        if (key === dbFields.bootstrapDetails && rawValue !== undefined && rawValue !== '') {
          const bootstrapDetails = JsonExt.parse(rawValue);
          const resolvedIpAddress =
            bootstrapDetails?.routerHost === BOOTSTRAP_NETWORK_PLACEHOLDER
              ? stripSocketProtocol(NETWORK_URL)
              : stripSocketProtocol(bootstrapDetails?.routerHost ?? '');
          if (bootstrapDetails && bootstrapDetails.routerHost !== resolvedIpAddress) {
            bootstrapDetails.routerHost = resolvedIpAddress;
            rawValue = JsonExt.stringify(bootstrapDetails, 2);
            dbRawData[key as keyof typeof dbRawData] = rawValue as any;
            rawData[key as keyof typeof rawData] = rawValue;
            fieldsToSave.add(key);
          }
        }
        const schemaField = ConfigSchema.shape[key as keyof IConfig] as unknown as ZodAny | undefined;
        if (schemaField && rawValue !== undefined && rawValue !== '') {
          const data = JsonExt.parse(rawValue);
          if (key === dbFields.serverDetails && data && typeof data === 'object' && 'port' in data) {
            data.sshPort ??= data.port;
            delete data.port;
            rawValue = JsonExt.stringify(data, 2);
            fieldsToSave.add(key);
          }

          const isValid = schemaField.safeParse(data);
          if (!isValid?.success) {
            console.warn(`ConfigSchema validation error: ${key}`);
            if (NETWORK_NAME !== 'mainnet') {
              await tauriMessage(
                `A field in your Config (${key}) is corrupted and could not be loaded. ${isValid.error.toString()}`,
                {
                  title: 'Mining Config Migration Issue',
                  kind: 'error',
                },
              );
            }
            dbRawData[key as keyof typeof dbRawData] = undefined;
            rawValue = undefined;
          } else {
            loadedData[key] = isValid.data;
            if (
              (key === dbFields.biddingRules && 'seatGoalType' in data) ||
              (key === dbFields.miningGoals && !('period' in data))
            ) {
              rawValue = JsonExt.stringify(isValid.data, 2);
              fieldsToSave.add(key);
            }
          }
        }
        if (rawValue === undefined || rawValue === '') {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-call
          let defaultValue = value();
          if (key === dbFields.miningGoals && retiredGoal?.success) {
            const { seatGoalType, seatGoalCount, seatGoalPercent, seatGoalInterval } = retiredGoal.data;
            defaultValue = {
              type: seatGoalType.endsWith('Percent') ? 'MinPercent' : 'Min',
              period: 'Total',
              count: seatGoalCount * (seatGoalInterval === 'Frame' ? NetworkConfig.framesPerCohort : 1),
              percent: seatGoalPercent,
            };
          }
          loadedData[key] = defaultValue;
          if (
            key !== dbFields.biddingRules &&
            key !== dbFields.vaultSetup &&
            key !== dbFields.walletAccountsHadPreviousLife
          ) {
            fieldsToSave.add(key);
            rawData[key as keyof typeof rawData] = JsonExt.stringify(defaultValue, 2);
          }
          continue;
        }

        rawData[key as keyof typeof rawData] = rawValue;
        if (key === dbFields.serverDetails) {
          // Ensure old serverDetails without type are set to DigitalOcean
          loadedData.serverDetails.type ??= ServerType.DigitalOcean;
          loadedData.serverDetails.workDir ??= '~';
          fieldsToSave.add(key);
          rawData[dbFields.serverDetails] = JsonExt.stringify(loadedData.serverDetails, 2);
        }
      }
      if (clearFakeUpstream) {
        fieldsToSave.add(dbFields.bootstrapDetails);
        fieldsToSave.add(dbFields.upstreamOperator);
        rawData[dbFields.bootstrapDetails] = '';
        rawData[dbFields.upstreamOperator] = '';
      }

      const dataToSave = Config.extractDataToSave(fieldsToSave, rawData);
      await db.configTable.insertOrReplace(dataToSave);

      this._db = db;
      this._loadedData = loadedData as IConfig;
      this._rawData = rawData;
      this._loadedDeferred.resolve();
    } catch (e) {
      this._loadedDeferred.reject(e);
    }

    return this._loadedDeferred.promise;
  }

  public get experimental(): IConfig['experimental'] {
    return this.getField('experimental');
  }
  public set experimental(value: IConfig['experimental']) {
    this.setField('experimental', value);
  }

  public get walletAccountsHadPreviousLife(): IConfig['walletAccountsHadPreviousLife'] {
    return this.getField('walletAccountsHadPreviousLife');
  }
  public set walletAccountsHadPreviousLife(value: IConfig['walletAccountsHadPreviousLife']) {
    this.setField('walletAccountsHadPreviousLife', value);
  }

  public get walletPreviousLifeRecovered(): IConfig['walletPreviousLifeRecovered'] {
    return this.getField('walletPreviousLifeRecovered');
  }
  public set walletPreviousLifeRecovered(value: IConfig['walletPreviousLifeRecovered']) {
    this.setField('walletPreviousLifeRecovered', value);
  }

  public get miningBotAccountPreviousHistory(): IConfig['miningBotAccountPreviousHistory'] {
    return this.getField('miningBotAccountPreviousHistory');
  }

  public set miningBotAccountPreviousHistory(value: IConfig['miningBotAccountPreviousHistory']) {
    this.setField('miningBotAccountPreviousHistory', value);
  }

  public get miningSetupStatus(): MiningSetupStatus {
    return this.getField('miningSetupStatus');
  }
  public set miningSetupStatus(value: MiningSetupStatus) {
    this.setField('miningSetupStatus', value);
  }

  public get vaultingSetupStatus(): VaultingSetupStatus {
    return this.getField('vaultingSetupStatus');
  }
  public set vaultingSetupStatus(value: VaultingSetupStatus) {
    this.setField('vaultingSetupStatus', value);
  }

  public get onboardingSetupStatus(): OnboardingSetupStatus {
    return this.getField('onboardingSetupStatus');
  }
  public set onboardingSetupStatus(value: OnboardingSetupStatus) {
    this.setField('onboardingSetupStatus', value);
  }

  public get ethereumBeaconApiUrl(): IConfig['ethereumBeaconApiUrl'] {
    return this.getField('ethereumBeaconApiUrl');
  }
  public set ethereumBeaconApiUrl(value: IConfig['ethereumBeaconApiUrl']) {
    this.setField('ethereumBeaconApiUrl', value);
  }

  public get ethereumExecutionRpcUrl(): IConfig['ethereumExecutionRpcUrl'] {
    return this.getField('ethereumExecutionRpcUrl');
  }
  public set ethereumExecutionRpcUrl(value: IConfig['ethereumExecutionRpcUrl']) {
    this.setField('ethereumExecutionRpcUrl', value);
  }

  public get stabilizerBuyAlert(): IConfig['stabilizerBuyAlert'] {
    return this.getField('stabilizerBuyAlert');
  }
  public set stabilizerBuyAlert(value: IConfig['stabilizerBuyAlert']) {
    this.setField('stabilizerBuyAlert', value);
  }

  public get lastBitcoinLockRenewalReminderDay(): string {
    return this.getField('lastBitcoinLockRenewalReminderDay');
  }

  public get lastBitcoinLockRenewalNotificationDay(): string {
    return this.getField('lastBitcoinLockRenewalNotificationDay');
  }

  public get showWelcomeOverlay(): IConfig['showWelcomeOverlay'] {
    return this.getField('showWelcomeOverlay');
  }
  public set showWelcomeOverlay(value: IConfig['showWelcomeOverlay']) {
    this.setField('showWelcomeOverlay', value);
  }

  public get postWelcomeLaunchCount(): IConfig['postWelcomeLaunchCount'] {
    return this.getField('postWelcomeLaunchCount');
  }
  public set postWelcomeLaunchCount(value: IConfig['postWelcomeLaunchCount']) {
    this.setField('postWelcomeLaunchCount', value);
  }

  public get wasImportedFromLegacy(): IConfig['wasImportedFromLegacy'] {
    return this.getField('wasImportedFromLegacy');
  }
  public set wasImportedFromLegacy(value: IConfig['wasImportedFromLegacy']) {
    this.setField('wasImportedFromLegacy', value);
  }

  public get hasExtensionTreasury(): IConfig['hasExtensionTreasury'] {
    return this.getField('hasExtensionTreasury');
  }
  public set hasExtensionTreasury(value: IConfig['hasExtensionTreasury']) {
    this.setField('hasExtensionTreasury', value);
  }

  public get hasExtensionOperations(): IConfig['hasExtensionOperations'] {
    return this.getField('hasExtensionOperations');
  }
  public set hasExtensionOperations(value: IConfig['hasExtensionOperations']) {
    this.setField('hasExtensionOperations', value);
  }

  public get hasActivatedCrosschain(): IConfig['hasActivatedCrosschain'] {
    return this.getField('hasActivatedCrosschain');
  }

  public set hasActivatedCrosschain(value: IConfig['hasActivatedCrosschain']) {
    this.setField('hasActivatedCrosschain', value);
  }

  public get hasActivatedStabilizerBuys(): IConfig['hasActivatedStabilizerBuys'] {
    return this.getField('hasActivatedStabilizerBuys');
  }
  public set hasActivatedStabilizerBuys(value: IConfig['hasActivatedStabilizerBuys']) {
    this.setField('hasActivatedStabilizerBuys', value);
  }

  public async activateStabilizerBuys(): Promise<void> {
    await this.isLoadedPromise;
    if (this.hasActivatedStabilizerBuys) return;

    const value = JsonExt.stringify(true);
    await this._db.configTable.insertOrReplace({ hasActivatedStabilizerBuys: value });
    this._rawData.hasActivatedStabilizerBuys = value;
    this._fieldsToSave.delete(dbFields.hasActivatedStabilizerBuys);
    this._loadedData.hasActivatedStabilizerBuys = true;
  }

  public get hasConnectedDiscord(): boolean {
    return this.getField('hasConnectedDiscord');
  }

  public set hasConnectedDiscord(value: boolean) {
    this.setField('hasConnectedDiscord', value);
  }

  public get selectedTab(): IConfig['selectedTab'] {
    return this.getField('selectedTab');
  }
  public set selectedTab(value: IConfig['selectedTab']) {
    this.setField('selectedTab', value);
  }

  public get bootstrapDetails(): IConfig['bootstrapDetails'] {
    return this.getField('bootstrapDetails');
  }
  public set bootstrapDetails(value: IConfig['bootstrapDetails']) {
    this.setField('bootstrapDetails', value);
  }

  public get serverAdd(): IConfig['serverAdd'] {
    return this.getField('serverAdd');
  }
  public set serverAdd(value: IConfig['serverAdd']) {
    if (value?.digitalOcean !== this.serverAdd?.digitalOcean) this.digitalOceanApiKey = undefined;
    this.setField('serverAdd', value);
  }

  public readEncryptedSecrets(): { digitalOceanApiKey?: string } {
    const ciphertext = this.serverAdd?.digitalOcean?.encryptedApiKey;
    return ciphertext ? { digitalOceanApiKey: ciphertext } : {};
  }

  public async unlock(secrets: Map<string, string>, authentication: EncryptionAuthentication): Promise<void> {
    const connection = this.serverAdd?.digitalOcean;
    if (!connection) return;

    this.digitalOceanApiKey = undefined;
    if (!connection.apiKey) {
      this.digitalOceanApiKey = secrets.get(connection.encryptedApiKey!);
      return;
    }

    try {
      const encryptedApiKey = await new EncryptionSecret().encrypt(connection.apiKey, authentication);
      this.serverAdd = { ...this.serverAdd, digitalOcean: { encryptedApiKey } };
      await this.save();
      this.digitalOceanApiKey = connection.apiKey;
    } catch (error) {
      console.warn('Unable to secure the saved DigitalOcean credential; reconnect it to retry server setup.', error);
    }
  }

  public async replaceEncryptedSecrets(replacements: Record<string, string>, transaction = this._db): Promise<void> {
    const ciphertext = this.serverAdd?.digitalOcean?.encryptedApiKey;
    const replacement = ciphertext && replacements[ciphertext];
    if (!replacement) return;
    const serverAdd = {
      ...this.serverAdd,
      digitalOcean: { ...this.serverAdd?.digitalOcean, encryptedApiKey: replacement },
    };
    const serialized = JsonExt.stringify(serverAdd, 2);
    await transaction.configTable.insertOrReplace({ serverAdd: serialized });
    transaction.afterCommit(() => {
      this._loadedData.serverAdd = serverAdd;
      this._rawData.serverAdd = serialized;
      this._fieldsToSave.delete('serverAdd');
    });
  }

  public get serverDetails(): IConfig['serverDetails'] {
    return this.getField('serverDetails');
  }
  public set serverDetails(value: IConfig['serverDetails']) {
    this.setField('serverDetails', value);
  }

  public get serverInstaller(): IConfig['serverInstaller'] {
    return this.getField('serverInstaller');
  }
  public set serverInstaller(value: IConfig['serverInstaller']) {
    this.setField('serverInstaller', value);
  }

  public get oldestFrameIdToSync(): number {
    return this.getField('oldestFrameIdToSync');
  }
  public set oldestFrameIdToSync(value: number) {
    this.setField('oldestFrameIdToSync', value);
  }

  public get latestFrameIdProcessed(): number {
    return this.getField('latestFrameIdProcessed');
  }
  public set latestFrameIdProcessed(value: number) {
    this.setField('latestFrameIdProcessed', value);
  }

  public get isServerInstalled(): boolean {
    return this.getField('isServerInstalled');
  }
  public set isServerInstalled(value: boolean) {
    this.setField('isServerInstalled', value);
  }

  public get isServerAdded(): boolean {
    const serverAdd = this.getField('serverAdd');
    const serverDetails = this.getField('serverDetails');
    const isServerInstalled = this.getField('isServerInstalled');
    const hasServerIp = !!serverDetails?.ipAddress && serverDetails.ipAddress !== '0.0.0.0';
    return isServerInstalled || hasServerIp || (serverAdd ? !!Object.keys(serverAdd).length : false);
  }

  public get isServerInstalling(): boolean {
    return this.getField('isServerInstalling');
  }
  public set isServerInstalling(value: boolean) {
    this.setField('isServerInstalling', value);
  }

  public get certificationDetails(): IConfig['certificationDetails'] {
    return this.getField('certificationDetails');
  }

  public set certificationDetails(value: IConfig['certificationDetails']) {
    this.setField('certificationDetails', value);
  }

  public setCertificationDetails(
    certificationDetails: Partial<IConfigCertificationDetailsSchema>,
  ): IConfigCertificationDetailsSchema {
    this.certificationDetails = {
      hasSavedMnemonic: false,
      showBonusTooltip: true,
      dismissedCompletionNoticeStepIds: [],
      ...(this.certificationDetails || {}),
      ...certificationDetails,
    };
    return this.certificationDetails;
  }

  public get hasMiningSeats(): boolean {
    return this.getField('hasMiningSeats');
  }

  public set hasMiningSeats(value: boolean) {
    this.setField('hasMiningSeats', value);
  }

  public get hasMiningBids(): boolean {
    return this.getField('hasMiningBids');
  }

  public set hasMiningBids(value: boolean) {
    this.setField('hasMiningBids', value);
  }

  public get biddingRules(): IConfig['biddingRules'] {
    return this.getField('biddingRules');
  }

  public set biddingRules(value: IConfig['biddingRules']) {
    this.setField('biddingRules', value, false);
  }

  public get miningGoals(): IConfig['miningGoals'] {
    return this.getField('miningGoals');
  }

  public get vaultSetup(): IConfig['vaultSetup'] {
    return this.getField('vaultSetup');
  }

  public set vaultSetup(value: IConfig['vaultSetup']) {
    this.setField('vaultSetup', value, false);
  }

  public get upstreamOperator(): IConfig['upstreamOperator'] {
    return this.getField('upstreamOperator');
  }

  public set upstreamOperator(value: IConfig['upstreamOperator']) {
    this.setField('upstreamOperator', value);
  }

  public get defaultCurrencyKey(): ICurrencyKey {
    return this.getField('defaultCurrencyKey');
  }

  public set defaultCurrencyKey(value: ICurrencyKey) {
    this.setField('defaultCurrencyKey', value);
  }

  public get returnMetric(): IConfig['returnMetric'] {
    return this.getField('returnMetric');
  }

  public set returnMetric(value: IConfig['returnMetric']) {
    this.setField('returnMetric', value);
  }

  public get userJurisdiction(): IConfig['userJurisdiction'] {
    return this.getField('userJurisdiction');
  }

  public set userJurisdiction(value: IConfig['userJurisdiction']) {
    this.setField('userJurisdiction', value);
  }

  public get isValidJurisdiction(): boolean {
    this._throwErrorIfNotLoaded();
    return this.userJurisdiction.countryCode === 'KY';
  }

  public get hasSavedBiddingRules(): boolean {
    this._throwErrorIfNotLoaded();
    return !!this._rawData[dbFields.biddingRules];
  }

  public get hasSavedVaultSetup(): boolean {
    this._throwErrorIfNotLoaded();
    return !!this._rawData[dbFields.vaultSetup];
  }

  public async saveBiddingRules() {
    const biddingRules = JsonExt.stringify(this.biddingRules, 2);
    await this.commitChanges(this._rawData.biddingRules === biddingRules ? {} : { biddingRules });
  }

  public async saveMiningGoals(goals: IConfig['miningGoals']): Promise<void> {
    this._throwErrorIfNotLoaded();
    // Publish only after this independent preference has committed; never flush unsaved bidding edits.
    const rawGoals = JsonExt.stringify(goals, 2);
    await this._db.configTable.insertOrReplace({ miningGoals: rawGoals });
    this._rawData.miningGoals = rawGoals;
    this._loadedData.miningGoals = goals;
  }

  public async saveVaultSetup(setup: IConfig['vaultSetup'] = this.vaultSetup) {
    const previous = this._rawData.vaultSetup;
    this._tryFieldsToSave(dbFields.vaultSetup, setup);
    try {
      await this.save();
    } catch (error) {
      this._rawData.vaultSetup = previous;
      this._fieldsToSave.delete(dbFields.vaultSetup);
      throw error;
    }
    this._loadedData.vaultSetup = setup;
  }

  public async saveStabilizerBuyAlert(settings: IConfig['stabilizerBuyAlert']): Promise<void> {
    const previous = this._rawData.stabilizerBuyAlert;
    this._tryFieldsToSave(dbFields.stabilizerBuyAlert, settings);

    try {
      await this.save();
    } catch (error) {
      this._rawData.stabilizerBuyAlert = previous;
      this._fieldsToSave.delete(dbFields.stabilizerBuyAlert);
      throw error;
    }

    this._loadedData.stabilizerBuyAlert = settings;
  }

  public async saveServerHostKey(hostKey: string): Promise<void> {
    const details = { ...this.serverDetails, sshHostKey: hostKey };
    const serialized = JsonExt.stringify(details, 2);
    await this._db.configTable.insertOrReplace({ serverDetails: serialized });

    this._loadedData.serverDetails = details;
    this._rawData.serverDetails = serialized;
    this._fieldsToSave.delete(dbFields.serverDetails);
  }

  public async saveBitcoinLockRenewalReminderDay(day: string): Promise<void> {
    const serialized = JsonExt.stringify(day);
    await this._db.configTable.insertOrReplace({ lastBitcoinLockRenewalReminderDay: serialized });
    this._loadedData.lastBitcoinLockRenewalReminderDay = day;
    this._rawData.lastBitcoinLockRenewalReminderDay = serialized;
    this._fieldsToSave.delete(dbFields.lastBitcoinLockRenewalReminderDay);
  }

  public async saveBitcoinLockRenewalNotificationDay(day: string): Promise<void> {
    const serialized = JsonExt.stringify(day);
    await this._db.configTable.insertOrReplace({ lastBitcoinLockRenewalNotificationDay: serialized });
    this._loadedData.lastBitcoinLockRenewalNotificationDay = day;
    this._rawData.lastBitcoinLockRenewalNotificationDay = serialized;
    this._fieldsToSave.delete(dbFields.lastBitcoinLockRenewalNotificationDay);
  }

  public async save() {
    await this.commitChanges();
  }

  public hasStoredField(field: keyof IConfig): boolean {
    return this._rawData[field] !== undefined;
  }

  public resetField(field: keyof typeof dbFields) {
    this._throwErrorIfNotLoaded();
    (this as any)[field] = defaults[field]();
    this._fieldsToSave.add(field);
  }

  private async commitChanges(changes: Partial<IConfigStringified> = {}) {
    this._throwErrorIfNotLoaded();

    const fieldsToSave = this._fieldsToSave;
    const dataToSave = { ...Config.extractDataToSave(fieldsToSave, this._rawData), ...changes };
    this._fieldsToSave = new Set();
    if (Object.keys(dataToSave).length === 0) return;

    try {
      await this._db.configTable.insertOrReplace(dataToSave);
      // Saved-rule markers must describe committed data, including during an in-flight first confirmation.
      Object.assign(this._rawData, changes);
    } catch (error) {
      for (const field of fieldsToSave) this._fieldsToSave.add(field);
      throw error;
    }
  }

  private getField<T extends keyof IConfig>(field: T): IConfig[T] {
    this._throwErrorIfNotLoaded();
    return this._loadedData[field];
  }

  private setField<T extends keyof IConfig>(field: T, value: IConfig[T], trySaveToDb = true): void {
    this._throwErrorIfNotLoaded();
    this._loadedData[field] = value;
    if (trySaveToDb) {
      this._tryFieldsToSave((dbFields as any)[field], value);
    }
  }

  private _throwErrorIfNotLoaded() {
    if (!this.isLoaded) throw new Error('Config is not yet loaded. You must wait for isLoaded to be true.');
  }

  private _tryFieldsToSave(field: keyof typeof dbFields, value: any) {
    const stringifiedValue = JsonExt.stringify(value, 2) ?? '';
    if (this._rawData[field] === stringifiedValue) return;

    this._rawData[field] = stringifiedValue;
    this._fieldsToSave.add(field);
  }

  private static extractDataToSave(
    fieldsToSave: Set<string>,
    stringifiedData: IConfigStringified,
  ): Partial<IConfigStringified> {
    const toSave = {} as IConfigStringified;
    for (const field of fieldsToSave) {
      const value = stringifiedData[field as keyof IConfig];
      if (value !== undefined) {
        toSave[field as keyof IConfigStringified] = value;
      }
    }

    return toSave;
  }

  public static getDefault(field: keyof typeof dbFields) {
    return defaults[field]();
  }
}

const dbFields = {
  experimental: 'experimental',
  lastBitcoinLockRenewalReminderDay: 'lastBitcoinLockRenewalReminderDay',
  lastBitcoinLockRenewalNotificationDay: 'lastBitcoinLockRenewalNotificationDay',
  miningSetupStatus: 'miningSetupStatus',
  vaultingSetupStatus: 'vaultingSetupStatus',
  onboardingSetupStatus: 'onboardingSetupStatus',

  showWelcomeOverlay: 'showWelcomeOverlay',
  postWelcomeLaunchCount: 'postWelcomeLaunchCount',
  wasImportedFromLegacy: 'wasImportedFromLegacy',
  hasExtensionTreasury: 'hasExtensionTreasury',
  hasExtensionOperations: 'hasExtensionOperations',
  hasActivatedCrosschain: 'hasActivatedCrosschain',
  hasActivatedStabilizerBuys: 'hasActivatedStabilizerBuys',
  hasConnectedDiscord: 'hasConnectedDiscord',
  selectedTab: 'selectedTab',

  ethereumBeaconApiUrl: 'ethereumBeaconApiUrl',
  ethereumExecutionRpcUrl: 'ethereumExecutionRpcUrl',
  stabilizerBuyAlert: 'stabilizerBuyAlert',
  bootstrapDetails: 'bootstrapDetails',
  upstreamOperator: 'upstreamOperator',

  serverAdd: 'serverAdd',
  serverDetails: 'serverDetails',
  serverInstaller: 'serverInstaller',
  oldestFrameIdToSync: 'oldestFrameIdToSync',
  latestFrameIdProcessed: 'latestFrameIdProcessed',
  miningBotAccountPreviousHistory: 'miningBotAccountPreviousHistory',
  walletAccountsHadPreviousLife: 'walletAccountsHadPreviousLife',
  walletPreviousLifeRecovered: 'walletPreviousLifeRecovered',

  isServerInstalled: 'isServerInstalled',
  isServerInstalling: 'isServerInstalling',

  hasMiningSeats: 'hasMiningSeats',
  hasMiningBids: 'hasMiningBids',
  biddingRules: 'biddingRules',
  miningGoals: 'miningGoals',
  vaultSetup: 'vaultSetup',
  defaultCurrencyKey: 'defaultCurrencyKey',
  returnMetric: 'returnMetric',
  userJurisdiction: 'userJurisdiction',
  certificationDetails: 'certificationDetails',
} as const;

const defaults: IConfigDefaults = {
  experimental: () => ({}),
  lastBitcoinLockRenewalReminderDay: () => '',
  lastBitcoinLockRenewalNotificationDay: () => '',
  miningSetupStatus: () => MiningSetupStatus.None,
  vaultingSetupStatus: () => VaultingSetupStatus.None,
  onboardingSetupStatus: () => OnboardingSetupStatus.None,

  showWelcomeOverlay: () => true,
  postWelcomeLaunchCount: () => 0,
  wasImportedFromLegacy: () => false,
  hasExtensionTreasury: () => false,
  hasExtensionOperations: () => false,
  hasActivatedCrosschain: () => false,
  hasActivatedStabilizerBuys: () => false,
  hasConnectedDiscord: () => false,
  selectedTab: () => TopTab.Home,

  ethereumBeaconApiUrl: () => undefined,
  ethereumExecutionRpcUrl: () => undefined,
  stabilizerBuyAlert: () => undefined,
  bootstrapDetails: () => undefined,
  upstreamOperator: () => undefined,

  serverAdd: () => undefined,
  serverDetails: () => {
    return {
      ipAddress: '',
      sshUser: 'root',
      type: ServerType.DigitalOcean,
      workDir: '~',
    };
  },
  serverInstaller: () => {
    const defaultStep = {
      progress: 0,
      status: InstallStepStatus.Pending,
      startDate: null,
    };
    return {
      [InstallStepKey.ServerConnect]: { ...defaultStep },
      [InstallStepKey.FileUpload]: { ...defaultStep },
      [InstallStepKey.UbuntuCheck]: { ...defaultStep },
      [InstallStepKey.DockerInstall]: { ...defaultStep },
      [InstallStepKey.BitcoinInstall]: { ...defaultStep },
      [InstallStepKey.ArgonInstall]: { ...defaultStep },
      [InstallStepKey.MiningLaunch]: { ...defaultStep },
      errorType: null,
      errorMessage: null,
      isRunning: false,
    };
  },
  oldestFrameIdToSync: () => 0,
  latestFrameIdProcessed: () => 0,
  miningBotAccountPreviousHistory: () => null,
  walletAccountsHadPreviousLife: () => false,
  walletPreviousLifeRecovered: () => false,

  isServerInstalled: () => false,
  isServerInstalling: () => false,

  hasMiningSeats: () => false,
  hasMiningBids: () => false,
  biddingRules: () => {
    return {
      argonCirculationGrowthPctMin: 0,
      argonCirculationGrowthPctMax: 0,

      argonotPriceChangeType: MicronotPriceChangeType.Between,
      argonotPriceChangePctMin: 0,
      argonotPriceChangePctMax: 0,

      minimumTenDayReturnPct: 50,

      initialMicrogonRequirement: 0n,
      initialMicronotRequirement: 0n,
      initialCapitalCommitment: undefined,
    };
  },
  miningGoals: () => ({ type: 'Min', period: 'Total', count: 1, percent: 0 }),
  vaultSetup: () => ({
    securitizationMicrogons: 2_500n * BigInt(MICROGONS_PER_ARGON),
    committedMicronots: 0n,
    btcFlatFee: 2n * BigInt(MICROGONS_PER_ARGON),
    btcPctFee: 3.4,
  }),
  defaultCurrencyKey: () => UnitOfMeasurement.ARGN,
  returnMetric: () => 'RTD',
  userJurisdiction: () => ({
    ipAddress: '',
    city: '',
    region: '',
    countryName: '',
    countryCode: '',
    latitude: '',
    longitude: '',
  }),
  certificationDetails: () => undefined,
};
