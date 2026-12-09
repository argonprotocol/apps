import type { ICohortRecord } from './ICohortRecord.ts';
import type { IFrameRecord } from './IFrameRecord.ts';

export interface ICohortFrameRecord {
  frameId: number;
  cohortId: number;
  blocksMinedTotal: number;
  micronotsMinedTotal: bigint;
  microgonsMinedTotal: bigint;
  microgonsMintedTotal: bigint;
  microgonFeesCollectedTotal: bigint;
  createdAt: string;
  updatedAt: string;
}

export interface ICohortFrameStats {
  blocksMinedTotal: number;
  micronotsMinedTotal: bigint;
  microgonsMinedTotal: bigint;
  microgonsMintedTotal: bigint;
}

export type IMiningCohortFrameFinancialRecord = ICohortFrameRecord & Pick<IFrameRecord, 'microgonToArgonot'>;

export type IMiningCohortFinancialRecord = ICohortRecord &
  Pick<
    ICohortFrameRecord,
    'micronotsMinedTotal' | 'microgonsMinedTotal' | 'microgonsMintedTotal' | 'microgonFeesCollectedTotal'
  > & {
    closingArgonotPrice: bigint;
  };
