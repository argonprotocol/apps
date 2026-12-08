/** Aggregated mining-seat history shown by the operator mining dashboard. */
export interface IDashboardGlobalStats {
  seatsTotal: number;
  framesCompleted: number;
  framesRemaining: number;
  framedCost: bigint;
  microgonsBidTotal: bigint;
  transactionFeesTotal: bigint;
  micronotsMinedTotal: bigint;
  microgonsMinedTotal: bigint;
  microgonsMintedTotal: bigint;
  microgonValueOfRewards: bigint;
}

export interface IDashboardFrameStats {
  id: number;
  isProcessed: boolean;
  date: string;
  firstTick: number;
  allMinersCount: number;
  seatCountActive: number;
  seatCostTotalFramed: bigint;
  blocksMinedTotal: number;
  microgonToUsd: bigint[];
  microgonToArgonot: bigint[];
  microgonsMinedTotal: bigint;
  microgonsMintedTotal: bigint;
  micronotsMinedTotal: bigint;
  microgonFeesCollectedTotal: bigint;
  microgonValueOfRewards: bigint;
  progress: number;
  tdr?: number;
  apy?: number;
  profit: number;
  profitPct: number;
  earningsToDateMicrogons: bigint | null;
  expected: IDashboardExpectedStats;
}

export interface IDashboardExpectedStats {
  blocksMinedTotal: number;
  micronotsMinedTotal: bigint;
  microgonsMinedTotal: bigint;
  microgonsMintedTotal: bigint;
  microgonValueOfRewards: bigint;
}
