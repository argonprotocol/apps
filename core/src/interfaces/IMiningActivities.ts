import type { IBiddingRules } from './IBiddingRules.js';

export type MiningActivityStatus = 'pending' | 'complete' | 'invalidated';
export type MiningBidActivityKind =
  | 'updating-settings'
  | 'increasing-low-bid'
  | 'increasing-high-bid'
  | 'decreasing-high-bid'
  | 'submitting-bids';

export interface IMiningBidTransaction {
  hash: string;
  kind: 'bid' | 'maximum' | 'reveal';
  preparedAtBlock: number;
  submittedAtBlock?: number;
  expiresAtBlock: number;
  submissionStatus: 'preparing' | 'submitted' | 'unknown' | 'failed';
  submissionError?: string;
  status: 'pending' | 'in-block' | 'finalized' | 'failed';
  inclusion?: { blockNumber: number; blockHash: string };
  observedAtBlock: number;
  /** Only finalized absence can advance the durable search cursor. */
  checkedThroughBlock: number;
  confirmations: number;
  error?: string;
  verificationFailures?: number;
  verificationError?: string;
}

export interface IMiningBidActivity {
  revision: number;
  frameId: number;
  kind: MiningBidActivityKind;
  origin: 'user' | 'bot';
  status: MiningActivityStatus;
  from?: bigint;
  target?: bigint;
  minimumBid: bigint;
  maximumBid?: bigint;
  /** Requested policy has not yet reached the existing bidder's normalized options. */
  policyPending?: boolean;
  reason?: string;
  error?: string;
  completedAtBlock?: number;
  transactions?: IMiningBidTransaction[];
}

export interface IMiningCapitalTransfer {
  legIndex: number;
  hash: string;
  submittedAtBlockNumber: number;
  mortalityPeriod: number;
  finalizedAtBlockNumber?: number;
  sourceAddress: string;
  destinationAddress: string;
  microgons: bigint;
  micronots: bigint;
}

export interface IMiningCapitalNotice {
  allocationId: string;
  legCount: number;
  transfers: IMiningCapitalTransfer[];
}

export interface IMiningCapitalActivity extends IMiningCapitalNotice {
  revision: number;
  kind: 'updating-capital';
  status: MiningActivityStatus;
  reason?: string;
  completedLegs: number[];
  checkedThroughBlock: Record<string, number>;
  completedAtBlock?: number;
}

export interface IMiningActivities {
  version: 1;
  /** Orders snapshots and activity replacements, independently of bidding policy writes. */
  revision: number;
  biddingRulesRevision: number;
  biddingRules?: IBiddingRules;
  bid?: IMiningBidActivity;
  capital?: IMiningCapitalActivity;
}

export interface IMiningBiddingRulesRequest {
  frameId: number;
  expectedRevision: number;
  biddingRules: IBiddingRules;
}

export interface IMiningBiddingRulesResponse {
  accepted: boolean;
  activities: IMiningActivities;
}

export interface IMiningCapitalRequest {
  expectedRevision: number;
  notice: IMiningCapitalNotice;
}

export type IMiningCapitalResponse = IMiningBiddingRulesResponse;
