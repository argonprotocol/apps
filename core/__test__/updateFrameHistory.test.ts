import { afterEach, describe, expect, it, vi } from 'vitest';

const getMainchainClient = vi.hoisted(() => vi.fn());

vi.mock('../src/MainchainRpcProvider.ts', () => ({
  getMainchainClient,
}));

describe('updateFrameHistory', () => {
  const originalNetworkName = process.env.ARGON_NETWORK_NAME;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetModules();
    getMainchainClient.mockReset();
    if (originalNetworkName === undefined) {
      delete process.env.ARGON_NETWORK_NAME;
    } else {
      process.env.ARGON_NETWORK_NAME = originalNetworkName;
    }
  });

  it('allows a slow archive connection to start and fails if it never settles', async () => {
    vi.useFakeTimers();
    process.env.ARGON_NETWORK_NAME = 'mainnet';
    getMainchainClient.mockImplementation(() => new Promise(() => undefined));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await import('../src/scripts/updateFrameHistory.ts');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(warning).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(29_000);

    expect(warning).toHaveBeenCalledWith('[mainnet]', expect.objectContaining({ message: 'Connection timeout' }));
    expect(exit).toHaveBeenCalledWith(1);
  });
});
