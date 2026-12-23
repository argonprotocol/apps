import { DOCKER_COMPOSE_PROJECT_NAME } from './ServerAdmin.ts';
import { invokeWithTimeout } from './tauriApi.ts';
import { message } from '@tauri-apps/plugin-dialog';
import { join } from '@tauri-apps/api/path';
import { getInstanceConfigDir } from './Utils.ts';

const CREATE_LOCAL_VM_TIMEOUT_MS = 5 * 60_000;

export class LocalMachine {
  public static async directory(localVmId?: string): Promise<string> {
    const folder = localVmId ? `virtual-machine-${localVmId}` : 'virtual-machine';
    return await join(await getInstanceConfigDir(), folder);
  }

  public static getComposeProjectName(localVmId?: string): string {
    if (localVmId) return `${DOCKER_COMPOSE_PROJECT_NAME}-${localVmId.toLowerCase()}`;
    return DOCKER_COMPOSE_PROJECT_NAME;
  }

  public static async create(
    sshPubkey: string,
    options: { localVmId?: string; certificateSourceVmId?: string } = {},
  ): Promise<{ sshPort: number }> {
    const { localVmId, certificateSourceVmId } = options;
    console.log(`Creating local machine`);
    const sshPort = await invokeWithTimeout<number>(
      'create_local_vm',
      {
        vmId: localVmId,
        certificateSourceVmId,
        envText: `COMPOSE_PROJECT_NAME=${this.getComposeProjectName(localVmId)}\nSSH_PUBKEY="${sshPubkey.trim()}"`,
      },
      CREATE_LOCAL_VM_TIMEOUT_MS,
    );
    console.log(`Local machine created SSH port: ${sshPort}`);

    return { sshPort };
  }

  public static async findAvailablePort(startingPort: number): Promise<number> {
    return await invokeWithTimeout<number>('find_available_port', { startingPort }, 10_000);
  }

  public static async isDockerRunning(): Promise<boolean> {
    return await invokeWithTimeout<boolean>('is_docker_running', {}, 60e3);
  }

  public static async activate(localVmId?: string): Promise<{ sshPort: number } | undefined> {
    console.log(`Loading local machine`);
    if (!(await invokeWithTimeout<boolean>('has_local_vm', { vmId: localVmId }, 10_000))) return;

    while (!(await this.isDockerRunning())) {
      await message(`Docker does not appear to be running. Please open Docker Desktop and try again.`, {
        title: 'Docker Not Running',
        kind: 'error',
        okLabel: "It's Running Now",
      });
    }
    const sshPort = await invokeWithTimeout<number | null>('activate_local_vm', { vmId: localVmId }, 120_000);
    if (sshPort === null) return;
    console.log(`Local machine SSH port: ${sshPort}`);
    return { sshPort };
  }

  public static async restart(localVmId?: string): Promise<{ sshPort: number }> {
    const sshPort = await invokeWithTimeout<number>('restart_local_vm', { vmId: localVmId }, 180_000);
    if (!sshPort) throw new Error('Restart the desktop app to load local VM reboot support and reconnect.');
    return { sshPort };
  }

  public static async remove(localVmId?: string) {
    console.log(`Removing local machine`);
    await invokeWithTimeout('remove_local_vm', { vmId: localVmId }, 60e3);
    console.log(`Local machine removed`);
  }
}
