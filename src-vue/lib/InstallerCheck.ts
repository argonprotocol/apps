import dayjs, { Dayjs } from 'dayjs';
import utc from 'dayjs/plugin/utc';
import {
  IConfigInstallStep,
  IConfigServerInstallDetails,
  InstallStepErrorType,
  InstallStepKey,
  InstallStepStatus,
  MiningSetupStatus,
  VaultingSetupStatus,
} from '../interfaces/IConfig';
import { Config } from './Config';
import Installer from './Installer';
import { IInstallStepStatuses, InstallStepStatusType, ServerAdmin } from './ServerAdmin';
import { ServerApiClient, type ServerGatewayDetails } from './ServerApiClient.ts';

dayjs.extend(utc);

const estimatedStepMinutes: Record<InstallStepKey, number> = {
  [InstallStepKey.ServerConnect]: 1,
  [InstallStepKey.FileUpload]: 1,
  [InstallStepKey.UbuntuCheck]: 1,
  [InstallStepKey.DockerInstall]: 5,
  [InstallStepKey.BitcoinInstall]: 10,
  [InstallStepKey.ArgonInstall]: 10,
  [InstallStepKey.MiningLaunch]: 0.2,
};

export class InstallerCheck {
  public shouldUseCachedInstallSteps = false;

  private hasCachedInstallSteps = false;

  private server!: ServerAdmin;
  private installer: Installer;
  private config: Config;
  private cachedInstallStepStatuses: IInstallStepStatuses = {};
  private noThrowIsCompletedPromise: Promise<void> | null = null;
  private shouldContinue = true;
  private checkInterval = 1000;

  constructor(installer: Installer, config: Config) {
    this.installer = installer;
    this.config = config;
  }

  public start(): void {
    this.noThrowIsCompletedPromise = new Promise(async resolve => {
      while (true) {
        await this.updateInstallStatus().catch(() => null);
        if (this.hasError) {
          console.log('InstallerCheck has error', this.config.serverInstaller.errorMessage);
          resolve();
          return;
        }

        if (this.isServerInstallComplete) {
          resolve();
          return;
        }

        await new Promise(resolve => setTimeout(resolve, this.checkInterval));
        if (!this.shouldContinue) {
          resolve();
          return;
        }
      }
    });
  }

  public activateServer(server: ServerAdmin): void {
    this.server = server;
  }

  public stop(): void {
    this.shouldContinue = false;
  }

  public async noThrowWaitForInstallToComplete(): Promise<void> {
    await this.noThrowIsCompletedPromise;
  }

  public get hasError(): boolean {
    return this.config.serverInstaller.errorType !== null;
  }

  public get isServerInstallComplete(): boolean {
    return (
      this.config.serverInstaller.UbuntuCheck.status === InstallStepStatus.Completed &&
      this.config.serverInstaller.FileUpload.status === InstallStepStatus.Completed &&
      this.config.serverInstaller.DockerInstall.status === InstallStepStatus.Completed &&
      this.config.serverInstaller.BitcoinInstall.status === InstallStepStatus.Completed &&
      this.config.serverInstaller.ArgonInstall.status === InstallStepStatus.Completed &&
      this.config.serverInstaller.MiningLaunch.status === InstallStepStatus.Completed
    );
  }

  public getIncompleteSteps(): InstallStepKey[] {
    if (!this.hasCachedInstallSteps) return [];

    const remoteStepKeys = [
      InstallStepKey.FileUpload,
      InstallStepKey.UbuntuCheck,
      InstallStepKey.DockerInstall,
      InstallStepKey.BitcoinInstall,
      InstallStepKey.ArgonInstall,
      InstallStepKey.MiningLaunch,
    ];

    return remoteStepKeys.filter(stepKey => this.cachedInstallStepStatuses[stepKey] !== InstallStepStatusType.Finished);
  }

  public async updateInstallStatus(bypassSimulatedProgressIfFinished = false): Promise<void> {
    if (this.hasError) return;

    const serverInstallStepStatuses = await this.fetchInstallStepStatuses();
    console.log('serverInstallStepStatuses', serverInstallStepStatuses);
    const serverInstallerPending = Config.getDefault('serverInstaller') as IConfigServerInstallDetails;

    let prevStep: IConfigInstallStep | null = null;

    for (const stepKey of Object.values(InstallStepKey)) {
      const stepNewData = serverInstallerPending[stepKey];
      const stepOldData = this.config.serverInstaller[stepKey];
      const prevStepHasCompleted = !prevStep || prevStep.status === InstallStepStatus.Completed;
      const filenameStatus = this.extractFilenameStatus(stepKey, serverInstallStepStatuses);
      if (prevStep?.status === InstallStepStatus.Failed) {
        stepNewData.status = InstallStepStatus.Hidden;
      } else if (prevStepHasCompleted && filenameStatus === InstallStepStatusType.Finished) {
        stepNewData.startDate = stepOldData.startDate || dayjs.utc().toDate();
        stepNewData.progress = stepOldData.progress;
        if (stepKey === InstallStepKey.ServerConnect || bypassSimulatedProgressIfFinished) {
          stepNewData.progress = 100;
          stepNewData.status = InstallStepStatus.Completed;
        } else {
          await InstallerCheck.advanceFinishedStep(
            stepNewData,
            stepOldData.status,
            this.installer.isRunning || stepKey === InstallStepKey.MiningLaunch,
          );
        }
      } else if (prevStepHasCompleted && filenameStatus === InstallStepStatusType.Failed) {
        stepNewData.status = InstallStepStatus.Failed;
        stepNewData.progress = stepOldData.progress;
        serverInstallerPending.errorType = stepKey as unknown as InstallStepErrorType;
        if (stepKey === InstallStepKey.ServerConnect || stepKey === InstallStepKey.FileUpload) {
          serverInstallerPending.errorMessage = this.config.serverInstaller.errorMessage;
        } else {
          serverInstallerPending.errorMessage = this.server
            ? await this.server.extractInstallStepFailureMessage(stepKey)
            : 'An unknown error occurred during installation.';
        }
      } else if (prevStepHasCompleted && this.installer.isRunning) {
        stepNewData.status = InstallStepStatus.Working;
        stepNewData.startDate = stepOldData.startDate || dayjs.utc().toDate();
        stepNewData.progress = stepOldData.progress;
        stepNewData.progress = await this.calculateWorkingStepProgress(stepKey, stepNewData);
      } else if (prevStepHasCompleted) {
        Object.assign(stepNewData, stepOldData);
      } else {
        stepNewData.status = InstallStepStatus.Pending;
        stepNewData.progress = 0;
      }

      if (
        stepNewData.progress >= 100 &&
        filenameStatus === InstallStepStatusType.Finished &&
        stepNewData.status !== InstallStepStatus.Completed &&
        stepNewData.status !== InstallStepStatus.Failed
      ) {
        stepNewData.status = InstallStepStatus.Completing;
      }

      prevStep = stepNewData;
    }

    // A local installer failure can be published while this status check is awaiting remote progress.
    // That terminal state owns the workflow until the user explicitly retries it.
    if (this.hasError) return;

    // The local installer may have completed the connection while this check awaited progress.
    if (this.config.serverInstaller.ServerConnect.status === InstallStepStatus.Completed) {
      serverInstallerPending.ServerConnect = this.config.serverInstaller.ServerConnect;
    }

    this.config.serverInstaller = serverInstallerPending;
    if (this.isServerInstallComplete) {
      this.config.isServerInstalling = false;
      this.config.isServerInstalled = true;
      this.config.walletAccountsHadPreviousLife = false;
      this.config.walletPreviousLifeRecovered = false;
      this.config.miningBotAccountPreviousHistory = null;
    }
    await this.config.save();
  }

  public clearCachedFilenames(): void {
    this.cachedInstallStepStatuses = {};
  }

  public static async calculateServerStepProgress(
    stepName: InstallStepKey,
    step: IConfigInstallStep,
    serverDetails?: ServerGatewayDetails,
    onUnavailable?: () => Promise<void>,
  ): Promise<number> {
    const estimate = this.calculateStepProgress(dayjs.utc(step.startDate), estimatedStepMinutes[stepName]);
    const isSyncStep =
      stepName === InstallStepKey.BitcoinInstall ||
      stepName === InstallStepKey.ArgonInstall ||
      stepName === InstallStepKey.MiningLaunch;
    // Reserve only the first 5% for startup; measured sync owns the rest.
    let progress = isSyncStep ? estimate * 0.05 : estimate;

    if (serverDetails?.ipAddress && isSyncStep) {
      try {
        let measured: number;
        if (stepName === InstallStepKey.BitcoinInstall) {
          measured = await ServerApiClient.getBitcoinInstallProgress(serverDetails);
        } else if (stepName === InstallStepKey.ArgonInstall) {
          measured = await ServerApiClient.getArgonInstallProgress(serverDetails);
        } else {
          measured = await ServerApiClient.getBotInstallProgress(serverDetails);
        }
        progress = Math.max(progress, measured);
      } catch {
        await onUnavailable?.().catch(() => undefined);
      }
    }

    // A working step stays below completion until its Finished marker arrives.
    return Math.min(Math.max(step.progress, progress, 0.1), 99);
  }

  public static async advanceFinishedStep(
    step: IConfigInstallStep,
    previousStatus: InstallStepStatus,
    animate = true,
  ): Promise<void> {
    step.startDate ||= dayjs.utc().toDate();
    if (animate) step.progress = await this.calculateFinishedStepProgress(step);
    if (step.progress >= 100 && previousStatus === InstallStepStatus.Working) {
      step.status = InstallStepStatus.Completing;
    } else if (step.progress >= 100) {
      step.status = InstallStepStatus.Completed;
    } else {
      step.status = InstallStepStatus.Working;
    }
  }

  private extractFilenameStatus(
    stepName: InstallStepKey,
    serverInstallStepStatuses: IInstallStepStatuses,
  ): InstallStepStatusType {
    if (
      [InstallStepKey.ServerConnect, InstallStepKey.FileUpload].includes(stepName) &&
      this.config.serverInstaller.errorType === (stepName as any) &&
      this.config.serverInstaller.errorMessage
    ) {
      return InstallStepStatusType.Failed;
    }

    if (stepName === InstallStepKey.ServerConnect) {
      if (
        this.installer.serverConnectProgress >= 100 ||
        this.config.serverInstaller.ServerConnect.progress >= 100 ||
        this.installer.fileUploadProgress > 0 ||
        this.config.serverInstaller.FileUpload.progress > 0
      ) {
        return InstallStepStatusType.Finished;
      }
      if (!this.config.isServerAdded) {
        return InstallStepStatusType.Started;
      }
    }
    if (stepName === InstallStepKey.FileUpload) {
      if (this.installer.fileUploadProgress >= 100) {
        return InstallStepStatusType.Finished;
      }
    }

    return serverInstallStepStatuses[stepName] || InstallStepStatusType.Pending;
  }

  private async calculateWorkingStepProgress(
    stepName: InstallStepKey,
    stepPending: IConfigInstallStep,
  ): Promise<number> {
    if (stepName === InstallStepKey.ServerConnect) {
      return this.installer.serverConnectProgress;
    } else if (stepName === InstallStepKey.FileUpload) {
      return this.installer.fileUploadProgress;
    }

    return InstallerCheck.calculateServerStepProgress(stepName, stepPending, this.config.serverDetails, () =>
      this.installer.refreshLocalGatewayPort(),
    );
  }

  private static async calculateFinishedStepProgress(stepPending: IConfigInstallStep): Promise<number> {
    const desiredMinutes = 0.0166; // 1 second
    const startDate = dayjs.utc(stepPending.startDate);

    return this.calculateStepProgress(startDate, desiredMinutes);
  }

  private static calculateStepProgress(startDate: Dayjs, desiredMinutes: number): number {
    const now = dayjs.utc();
    const desiredMilliseconds = desiredMinutes * 60 * 1000;
    const elapsedMilliseconds = now.diff(startDate, 'milliseconds');
    let progress = Math.round((elapsedMilliseconds / desiredMilliseconds) * 10_000) / 100;
    progress = Math.min(progress, 100);
    progress = Math.max(progress, 0.01);

    return progress;
  }

  private async fetchInstallStepStatuses(): Promise<IInstallStepStatuses> {
    if (!this.server || (this.hasCachedInstallSteps && this.shouldUseCachedInstallSteps)) {
      return this.cachedInstallStepStatuses;
    }

    try {
      this.cachedInstallStepStatuses = await this.server.downloadInstallStepStatuses();
      this.hasCachedInstallSteps = true;
      return this.cachedInstallStepStatuses;
    } catch {
      return {};
    }
  }
}
