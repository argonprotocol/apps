import type { ILastModifiedAt } from './ILastModified.ts';

export interface IBidsFile extends ILastModifiedAt {
  cohortBiddingFrameId: number;
  cohortActivationFrameId: number;
  biddingFrameRewardTicksRemaining: number;
  lastBlockNumber: number;
  microgonsBidTotal: bigint;
  // Pre-capture bid files omit this and recover an estimated rate from frame history.
  argonotPriceAtBid?: bigint;
  transactionFeesByBlock: { [blockNumber: number]: bigint };
  micronotsStakedPerSeat: bigint;
  microgonsToBeMinedPerBlock: bigint;
  seatCountWon: number;
  allMinersCount: number;
}

export interface IWinningBid {
  address: string;
  // Older bot snapshots omit funding identity.
  fundingAddress?: string;
  subAccountIndex?: number;
  lastBidAtTick?: number;
  bidPosition?: number;
  microgonsPerSeat?: bigint;
  // The standing maximum, independent of wallet funding. Older bot snapshots omit it.
  maxMicrogonsPerSeat?: bigint;
  fundedMaxMicrogonsPerSeat?: bigint;
}
