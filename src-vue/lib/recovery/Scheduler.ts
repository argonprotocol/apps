export class FinalizedHistoryScheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private queuedBlockNumber = 0;
  private processedBlockNumber = 0;
  private forceQueued = false;
  private runningPromise?: Promise<void>;
  private isClosed = false;
  private retryAttempts = 0;
  private isPaused = false;

  constructor(
    private readonly refresh: (finalizedBlockNumber: number, force: boolean) => Promise<number>,
    private readonly delayMs = 30_000,
    private readonly options: { pauseOnNonRetryableError?: boolean } = {},
  ) {}

  public get processedThroughBlock(): number {
    return this.processedBlockNumber;
  }

  public queue(finalizedBlockNumber: number, force = false): void {
    if (!force && finalizedBlockNumber <= Math.max(this.queuedBlockNumber, this.processedBlockNumber)) return;

    this.queuedBlockNumber = Math.max(this.queuedBlockNumber, finalizedBlockNumber);
    this.forceQueued ||= force;
    if (this.isPaused) return;

    const shouldInterruptRetry = this.retryAttempts > 0;
    if (shouldInterruptRetry && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.schedule(shouldInterruptRetry ? 0 : this.delayMs);
  }

  public async runNow(finalizedBlockNumber: number, force = false): Promise<void> {
    this.isPaused = false;
    this.queue(finalizedBlockNumber, force);
    if (this.runningPromise) {
      await this.runningPromise;
    }
    if (this.isClosed || (!this.forceQueued && this.queuedBlockNumber <= this.processedBlockNumber)) return;

    if (this.retryAttempts > 3) this.retryAttempts = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.run(true);
  }

  public async close(): Promise<void> {
    this.isClosed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.runningPromise;
  }

  private schedule(delayMs = this.delayMs): void {
    if (
      this.isClosed ||
      this.timer ||
      this.runningPromise ||
      this.isPaused ||
      (this.retryAttempts > 3 && !this.forceQueued) ||
      (!this.forceQueued && this.queuedBlockNumber <= this.processedBlockNumber)
    ) {
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, delayMs);
  }

  private async run(surfaceError = false): Promise<void> {
    if (this.isClosed || this.isPaused) return;
    if (this.runningPromise) return this.runningPromise;

    const finalizedBlockNumber = this.queuedBlockNumber;
    const force = this.forceQueued;
    if (force) this.processedBlockNumber = 0;
    let nextDelayMs: number | undefined;
    this.forceQueued = false;
    this.runningPromise = (async () => {
      try {
        const reachedBlockNumber = await this.refresh(finalizedBlockNumber, force);
        this.retryAttempts = 0;
        nextDelayMs = this.delayMs;
        this.processedBlockNumber = Math.max(
          this.processedBlockNumber,
          Math.min(reachedBlockNumber, finalizedBlockNumber),
        );
      } catch (error) {
        if (isRetryableHistoryRecoveryError(error)) {
          this.retryAttempts += 1;
          if (this.retryAttempts <= 3) {
            nextDelayMs = this.delayMs * 2 ** Math.min(this.retryAttempts - 1, 2);
          } else this.isPaused = true;
        } else this.isPaused = this.options.pauseOnNonRetryableError ?? false;
        if (surfaceError) throw error;
      } finally {
        this.runningPromise = undefined;
        if (this.isClosed) return;

        const hasNewRequest = this.forceQueued || this.queuedBlockNumber > finalizedBlockNumber;
        if (hasNewRequest) {
          this.schedule(0);
        } else if (nextDelayMs !== undefined) {
          this.schedule(nextDelayMs);
        }
      }
    })();
    await this.runningPromise;
  }
}

export function isRetryableHistoryRecoveryError(error: unknown): boolean {
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(isRetryableHistoryRecoveryError);
  }

  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError' || name === 'TimeoutError' || error instanceof TypeError) return true;

  const message = error instanceof Error ? error.message : String(error);
  return /failed to fetch|network|timed? out|timeout|unavailable|disconnect|connection|socket|\brpc\b|\b50[0234]\b/i.test(
    message,
  );
}
