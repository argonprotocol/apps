import { z } from 'zod';

export enum MicronotPriceChangeType {
  Between = 'Between',
  Exactly = 'Exactly',
}

export const BiddingRulesSchema = z.object({
  argonCirculationGrowthPctMin: z.number(),
  // Published projections use one expected rate per asset.
  argonCirculationGrowthPctMax: z.number(),
  argonotPriceChangeType: z.nativeEnum(MicronotPriceChangeType),
  argonotPriceChangePctMin: z.number(),
  argonotPriceChangePctMax: z.number(),
  minimumTenDayReturnPct: z.number().finite().nonnegative().default(50),
  lowBidOverride: z
    .object({
      frameId: z.number().int().nonnegative(),
      microgonsPerSeat: z.bigint().nonnegative(),
    })
    .optional(),
  highBidOverride: z
    .object({
      frameId: z.number().int().nonnegative(),
      microgonsPerSeat: z.bigint().nonnegative(),
    })
    .optional(),

  initialMicrogonRequirement: z.bigint(),
  initialMicronotRequirement: z.bigint(),
  initialCapitalCommitment: z.bigint().optional(),
});

export type IBiddingRules = z.infer<typeof BiddingRulesSchema>;
