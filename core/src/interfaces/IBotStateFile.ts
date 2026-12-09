import type { IBlockNumbers } from './IBlockNumbers.ts';
import type { IBidReductionReason } from '../CohortBidderBase.js';
import type { IWinningBid } from './IBidsFile.ts';
import type { IMiningAuctionSnapshot } from '../Mining.ts';
import type { IMiningActivities } from './IMiningActivities.js';

export type IEthereumSyncMode = 'disabled' | 'needsBootstrap' | 'idle' | 'submitting' | 'error';

export interface IEthereumSyncStatus {
  mode: IEthereumSyncMode;
  syncAccountAddress: string;
  lastUpdatedAt?: Date;
  latestFinalizedSlot?: bigint;
  latestExecutionAnchorBlockNumber?: bigint;
  latestEthereumBlockNumber?: bigint;
  latestSyncCommitteeUpdatePeriod?: bigint;
  lastSubmittedTxHash?: string;
  gatewayActivityNonceGap?: bigint;
  lastError?: string;
}

export interface IBotStateStarting {
  miningActivities?: IMiningActivities;
  isReady: boolean;
  isStarting?: boolean;
  isSyncing?: boolean;
  syncProgress: number;
  argonBlockNumbers: IBlockNumbers;
  bitcoinBlockNumbers: IBlockNumbers & { localNodeBlockTime: number };
  serverError: string | null;
  historyError?: string | null;
  ethereumSync?: IEthereumSyncStatus;
}

export interface IBotSyncStatus extends IBotStateStarting {
  maxSeatsInPlay: number;
  maxSeatsReductionReason?: IBidReductionReason;
  maximumBidMicrogonsPerSeat?: bigint;
}

export interface IBotState extends IBotSyncStatus, IBotStateFile {
  botLastActiveDate: Date;
  botLastActiveBlockNumber: number;
  bidsInCurrentFrame: number;
  bidsInPreviousFrame: number;
  isBiddingOpen: boolean;
  isBidInProgress?: boolean;
  // Null marks a pending reduction; older bots may omit this field.
  pendingBidIncreaseMaxMicrogonsPerSeat?: bigint | null;
  winningBids: IWinningBid[];
  /** Canonically included bids, including unrevealed commitments. Null means a complete empty snapshot. */
  submittedBidRange?: { minimum: bigint; maximum: bigint } | null;
  /** The active attempt's actual range; omitted after inclusion or failure. */
  pendingBidRange?: NonNullable<IBotState['submittedBidRange']>;
  auctionSnapshot?: IMiningAuctionSnapshot;
  currentAuctionSeatCount?: number;
  currentAuctionMicronotsPerSeat?: bigint;
  seatGoalCount?: number;
  botCapital?: {
    microgons: bigint;
    micronots: bigint;
  };
  nextBid?: {
    atTick: number;
    microgonsPerSeat: bigint;
    alreadyWinningSeats: number;
    seats: number;
  };
  lastBid?: {
    submittedAtTick: number;
    expectedFinalizationTick: number;
    isFinalized: boolean;
    microgonsPerSeat: bigint;
    seats: number;
    seatsWon?: number;
  };
}

export interface IBotStateFile {
  bidsLastModifiedAt: Date;
  earningsLastModifiedAt: Date;
  oldestFrameIdToSync: number;
  lastProcessedBlockNumber: number;
  lastProcessedBlockHash: string;
  lastFinalizedProcessedBlockNumber: number;
  lastFinalizedProcessedBlockHash: string;
  syncProgress: number;
  hasMiningBids: boolean;
  hasMiningSeats: boolean;
  currentTick: number;
  currentFrameId: number;
  finalizedFrameId: number;
}
