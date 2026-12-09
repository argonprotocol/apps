import type { ICohortBiddingOptions } from '../CohortBidderBase.js';

export type IBidderParams = ICohortBiddingOptions & {
  maxSeats: number;
};
