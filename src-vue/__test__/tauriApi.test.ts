import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { invokeWithTimeout } from '../lib/tauriApi.ts';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
});

it('redacts uploaded file contents from logs while sending them to the native uploader', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.mocked(invoke).mockResolvedValue('success');
  const payload = {
    address: '127.0.0.1:22',
    contents: 'SYNTHETIC_PROXY_KEY_DO_NOT_LOG',
    remotePath: '/app/config/mining-bid-proxy.json',
    timeoutMs: 10_000,
  };

  await invokeWithTimeout('ssh_upload_file', payload, 15_000);

  expect(log.mock.calls).toEqual([['[TAURI] ssh_upload_file [args redacted]']]);
  expect(invoke).toHaveBeenCalledWith('ssh_upload_file', payload);
});
