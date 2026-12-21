import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinalizedHistoryScheduler } from '../lib/recovery/Scheduler.ts';

describe('FinalizedHistoryScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not make a newer target wait for retry backoff', async () => {
    vi.useFakeTimers();
    const refresh = vi
      .fn<(target: number) => Promise<number>>()
      .mockRejectedValueOnce(new Error('indexer unavailable'))
      .mockImplementation(async target => target);
    const scheduler = new FinalizedHistoryScheduler(refresh, 10);

    scheduler.queue(12);
    await vi.advanceTimersByTimeAsync(10);
    scheduler.queue(13);
    await vi.advanceTimersByTimeAsync(0);

    expect(refresh).toHaveBeenNthCalledWith(1, 12, false);
    expect(refresh).toHaveBeenNthCalledWith(2, 13, false);
    expect(scheduler.processedThroughBlock).toBe(13);
    await scheduler.close();
  });

  it('does not retry a history integrity mismatch', async () => {
    vi.useFakeTimers();
    const refresh = vi.fn().mockImplementation(async () => {
      scheduler.queue(13);
      throw new Error('Wallet history index hash mismatch at block 12');
    });
    const scheduler = new FinalizedHistoryScheduler(refresh, 10, { pauseOnNonRetryableError: true });

    scheduler.queue(12);
    await vi.advanceTimersByTimeAsync(100);

    expect(refresh).toHaveBeenCalledOnce();
    scheduler.queue(14);
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).toHaveBeenCalledOnce();

    refresh.mockImplementation(async (block: number) => block);
    await scheduler.runNow(14);
    expect(scheduler.processedThroughBlock).toBe(14);
    await scheduler.close();
  });

  it('lets a domain queue new work after a manually repaired deterministic failure by default', async () => {
    vi.useFakeTimers();
    const refresh = vi
      .fn<(block: number) => Promise<number>>()
      .mockRejectedValueOnce(new Error('Synthetic history mismatch'))
      .mockImplementation(async block => block);
    const scheduler = new FinalizedHistoryScheduler(refresh, 10);
    scheduler.queue(12);
    await vi.advanceTimersByTimeAsync(10);
    scheduler.queue(13);
    await vi.advanceTimersByTimeAsync(10);
    expect(scheduler.processedThroughBlock).toBe(13);
    await scheduler.close();
  });

  it('stops retrying when a newer target arrives during the final automatic attempt', async () => {
    vi.useFakeTimers();
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new Error('indexer unavailable'))
      .mockRejectedValueOnce(new Error('indexer unavailable'))
      .mockRejectedValueOnce(new Error('indexer unavailable'))
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        scheduler.queue(13);
        throw new Error('indexer unavailable');
      });
    const scheduler = new FinalizedHistoryScheduler(refresh, 10);

    scheduler.queue(12);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(refresh).toHaveBeenCalledTimes(4);
    await scheduler.close();
  });

  it('stays paused across new background targets until explicitly retried', async () => {
    vi.useFakeTimers();
    const refresh = vi.fn().mockRejectedValue(new Error('indexer unavailable'));
    const scheduler = new FinalizedHistoryScheduler(refresh, 10);

    scheduler.queue(12);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh).toHaveBeenCalledTimes(4);

    scheduler.queue(13);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh).toHaveBeenCalledTimes(4);

    await expect(scheduler.runNow(13)).rejects.toThrow('indexer unavailable');
    expect(refresh).toHaveBeenCalledTimes(5);
    expect(refresh).toHaveBeenLastCalledWith(13, false);
    await scheduler.close();
  });
});
