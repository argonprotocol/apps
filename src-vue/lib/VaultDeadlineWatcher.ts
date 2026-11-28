interface CollectFrame {
  frameId: number;
  uncollectedEarnings: bigint;
}

export function computeCollectDeadline(args: {
  collectFrames: CollectFrame[];
  cosignDueFrames: Iterable<number | undefined>;
  currentFrameId: number;
  timeToCollectFrames: number;
}): { nextCollectFrame: number; nextCosignFrame?: number; expiringCollectAmount: bigint } {
  const { collectFrames, currentFrameId, timeToCollectFrames } = args;

  let nextCollectFrame = currentFrameId + timeToCollectFrames;
  let expiringCollectAmount = 0n;
  const oldestToCollectFrame = currentFrameId - timeToCollectFrames;

  for (const frame of collectFrames) {
    if (frame.frameId < oldestToCollectFrame) break;

    if (frame.uncollectedEarnings > 0n) {
      expiringCollectAmount = frame.uncollectedEarnings;
      nextCollectFrame = frame.frameId + timeToCollectFrames;
    }
  }

  let earliestCosignDueFrame = Number.MAX_SAFE_INTEGER;
  for (const dueFrame of args.cosignDueFrames) {
    if (dueFrame !== undefined) {
      earliestCosignDueFrame = Math.min(earliestCosignDueFrame, dueFrame);
    }
  }

  nextCollectFrame = Math.max(currentFrameId + 1, nextCollectFrame);

  let nextCosignFrame: number | undefined;
  if (earliestCosignDueFrame < Number.MAX_SAFE_INTEGER) {
    nextCosignFrame = Math.max(currentFrameId + 1, earliestCosignDueFrame);
  }

  return { nextCollectFrame, nextCosignFrame, expiringCollectAmount };
}
