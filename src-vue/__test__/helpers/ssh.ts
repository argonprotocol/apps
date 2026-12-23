import { vi } from 'vitest';

export const sshMockFn = () => {
  return {
    SSH: {
      getOrCreateConnection: () =>
        Promise.resolve({
          runCommandWithTimeout: vi.fn((command: string, timeout: number) => {
            if (command.startsWith('sudo -n bash -c') && command.endsWith(' status'))
              return Promise.resolve([JSON.stringify({ state: 'idle', packages: [] }), 0]);
            if (command.startsWith('sudo -n systemctl show argon-security-updates.service'))
              return Promise.resolve(['LoadState=not-found\nActiveState=inactive\nSubState=dead', 4]);
            console.log('SSH.runCommandWithTimeout', command, timeout);
            if (command.endsWith('/server_backup.sh create')) {
              return Promise.resolve(['No application data to back up.\n', 0]);
            }
            if (command.includes('docker compose port nginx 443')) {
              return Promise.resolve(['0.0.0.0:3443', 0]);
            }
            return Promise.resolve(['', 0]);
          }),
          uploadFileWithTimeout: vi.fn(),
        }),
      tryConnection: vi.fn(),
      closeConnection: vi.fn(async () => undefined),
      ensureConnection: vi.fn(),
      runCommand: vi.fn((command: string) => {
        console.log('SSH.runCommand', command);
        return ['', 0];
      }),
      runHttpGet: vi.fn(),
      uploadFile: vi.fn(),
      uploadDirectory: vi.fn(),
    },
  };
};
