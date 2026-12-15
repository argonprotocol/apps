import { settleEarnings, type ArgonApi } from '@argonprotocol/apps-core';

/** Historical storage translation; the shared settlement calculation contains no chain reads. */
export async function readHistoricalIndexedEarnings(api: ArgonApi, accountId: string) {
  const [position, indexes] = await Promise.all([
    api.query.treasuryPositions.positionsByAccount(accountId),
    api.query.treasuryPositions.earningsIndexes(),
  ]);
  if (!position?.collectAccrued || !position.collected || !position.earningPositions || !indexes) return;
  const amounts = { ...position.collectAccrued };
  const earningPositions = structuredClone(position.earningPositions);
  while (
    earningPositions.nextChangeFrame !== null &&
    indexes.lastProcessedFrame !== null &&
    indexes.lastProcessedFrame >= earningPositions.nextChangeFrame - 1
  ) {
    const frame = earningPositions.nextChangeFrame;
    const [boundary, change] = await Promise.all([
      api.query.treasuryPositions.earningsIndexesAtFrameStart(frame),
      api.query.treasuryPositions.earningPositionChanges(accountId, frame),
    ]);
    if (!boundary?.values || !change) throw new Error('Historical earning quantities are unavailable.');
    if (change.nextFrame !== null && change.nextFrame <= frame)
      throw new Error('Historical earning quantities contain a non-advancing frame boundary.');
    settleEarnings(amounts, earningPositions, boundary.values);
    Object.assign(earningPositions.bonds, { quantity: change.quantities.bonds });
    Object.assign(earningPositions.stakes, { quantity: change.quantities.stakes });
    Object.assign(earningPositions.bitcoinLiquidity, { quantity: change.quantities.fissionLiquidity });
    Object.assign(earningPositions, { nextChangeFrame: change.nextFrame });
  }
  settleEarnings(amounts, earningPositions, indexes.values);
  const withheld = 'withheld' in position ? position.withheld : undefined;
  return {
    earningPositions,
    indexes,
    collected: position.collected,
    withheld,
    amounts: {
      bondEarnings: amounts.bondEarnings + position.collected.bondEarnings + (withheld?.bondEarnings ?? 0n),
      stakeEarnings: amounts.stakeEarnings + position.collected.stakeEarnings + (withheld?.stakeEarnings ?? 0n),
      bitcoinEarnings: amounts.bitcoinEarnings + position.collected.bitcoinEarnings + (withheld?.bitcoinEarnings ?? 0n),
    },
  };
}
