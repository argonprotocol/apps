import {
  convertFromSqliteFields,
  toSqliteParams,
  type IBlockEarningsSummary,
  type IEarningsFile,
} from '@argonprotocol/apps-core';
import { BaseTable } from './BaseTable.ts';

export type FrameEarningsRecord = Omit<
  IEarningsFile,
  'earningsByBlock' | 'microgonToUsd' | 'microgonToBtc' | 'microgonToArgonot'
>;
type BlockEarningsRecord = IBlockEarningsSummary & { frameId: number; blockNumber: number };
type ExchangeRateRecord = { microgonToUsd: bigint; microgonToBtc: bigint; microgonToArgonot: bigint };

export class EarningsTable extends BaseTable {
  public frameIds(): number[] {
    return this.db.sql
      .prepare('SELECT frameId FROM FrameEarnings ORDER BY frameId')
      .all()
      .map(x => Number(x.frameId));
  }

  public getFrame(frameId: number): FrameEarningsRecord {
    const row = this.db.sql.prepare('SELECT * FROM FrameEarnings WHERE frameId = ?').get(frameId);
    if (row) return convertFromSqliteFields(row, { date: ['lastModifiedAt'] });
    return { frameId, frameFirstTick: 0, frameRewardTicksRemaining: 0, firstBlockNumber: 0, lastBlockNumber: 0 };
  }

  public get(frameId: number): IEarningsFile {
    const blocks = convertFromSqliteFields<BlockEarningsRecord[]>(
      this.db.sql
        .prepare(
          `
      SELECT
        frameId,
        blockNumber,
        blockHash,
        blockMinedAt,
        authorCohortActivationFrameId,
        authorAddress,
        microgonsMined,
        microgonsMinted,
        microgonsMintedByCohortJson AS microgonsMintedByCohort,
        micronotsMined,
        microgonFeesCollected
      FROM BlockEarnings
      WHERE frameId = ?
      ORDER BY blockNumber
    `,
        )
        .all(frameId),
      {
        bigint: ['microgonsMined', 'microgonsMinted', 'micronotsMined', 'microgonFeesCollected'],
        json: ['microgonsMintedByCohort'],
      },
    );
    const rates = convertFromSqliteFields<ExchangeRateRecord[]>(
      this.db.sql
        .prepare(
          `
      SELECT microgonToUsd, microgonToBtc, microgonToArgonot
      FROM FrameExchangeRates
      WHERE frameId = ?
      ORDER BY sampleIndex
    `,
        )
        .all(frameId),
      { bigint: ['microgonToUsd', 'microgonToBtc', 'microgonToArgonot'] },
    );
    return {
      ...this.getFrame(frameId),
      earningsByBlock: Object.fromEntries(
        blocks.map(({ frameId: _, blockNumber, ...earnings }) => [blockNumber, earnings]),
      ),
      microgonToUsd: rates.map(x => x.microgonToUsd),
      microgonToBtc: rates.map(x => x.microgonToBtc),
      microgonToArgonot: rates.map(x => x.microgonToArgonot),
    };
  }

  public saveFrame(frame: FrameEarningsRecord): void {
    const statement = this.db.sql.prepare(`
      INSERT OR REPLACE INTO FrameEarnings (
        frameId,
        frameFirstTick,
        frameRewardTicksRemaining,
        firstBlockNumber,
        lastBlockNumber,
        lastModifiedAt
      ) VALUES (
        $frameId,
        $frameFirstTick,
        $frameRewardTicksRemaining,
        $firstBlockNumber,
        $lastBlockNumber,
        $lastModifiedAt
      )
    `);

    // Older JSON records can carry fields that this table no longer stores.
    statement.setAllowUnknownNamedParameters(true);
    statement.run(
      toSqliteParams({
        ...frame,
        lastModifiedAt: frame.lastModifiedAt ?? new Date(),
      }),
    );

    this.db.changed({ data: 'earnings', frameId: frame.frameId });
  }

  public saveBlock(frameId: number, blockNumber: number, earnings?: IBlockEarningsSummary): void {
    if (!earnings) {
      this.db.sql.prepare('DELETE FROM BlockEarnings WHERE blockNumber = ? AND frameId = ?').run(blockNumber, frameId);
      return;
    }
    const { microgonsMintedByCohort, ...record } = earnings;
    this.db.sql
      .prepare(
        `
      INSERT OR REPLACE INTO BlockEarnings (
        frameId,
        blockNumber,
        blockHash,
        blockMinedAt,
        authorCohortActivationFrameId,
        authorAddress,
        microgonsMined,
        microgonsMinted,
        microgonsMintedByCohortJson,
        micronotsMined,
        microgonFeesCollected
      ) VALUES (
        $frameId,
        $blockNumber,
        $blockHash,
        $blockMinedAt,
        $authorCohortActivationFrameId,
        $authorAddress,
        $microgonsMined,
        $microgonsMinted,
        $microgonsMintedByCohortJson,
        $micronotsMined,
        $microgonFeesCollected
      )
    `,
      )
      .run(
        toSqliteParams({
          ...record,
          frameId,
          blockNumber,
          microgonsMintedByCohortJson: microgonsMintedByCohort ?? null,
        }),
      );
  }

  public appendRate(frameId: number, rate: ExchangeRateRecord): void {
    this.db.sql
      .prepare(
        `
      INSERT INTO FrameExchangeRates
      SELECT $frameId, COALESCE(MAX(sampleIndex) + 1, 0), $microgonToUsd, $microgonToBtc, $microgonToArgonot
      FROM FrameExchangeRates WHERE frameId = $frameId
    `,
      )
      .run(toSqliteParams({ frameId, ...rate }));
  }

  public import(earnings: IEarningsFile): void {
    const { earningsByBlock, microgonToUsd, microgonToBtc, microgonToArgonot, ...frame } = earnings;
    const { frameId } = frame;
    if (microgonToUsd.length !== microgonToBtc.length || microgonToUsd.length !== microgonToArgonot.length) {
      throw new Error(`Exchange rate samples are incomplete for frame ${frameId}`);
    }
    this.saveFrame(frame);
    this.db.sql.prepare('DELETE FROM BlockEarnings WHERE frameId = ?').run(frameId);
    this.db.sql.prepare('DELETE FROM FrameExchangeRates WHERE frameId = ?').run(frameId);
    for (const [block, summary] of Object.entries(earningsByBlock)) this.saveBlock(frameId, Number(block), summary);
    microgonToUsd.forEach((rate, i) =>
      this.appendRate(frameId, {
        microgonToUsd: rate,
        microgonToBtc: microgonToBtc[i],
        microgonToArgonot: microgonToArgonot[i],
      }),
    );
  }

  public removeBlocksAfter(frameId: number, blockNumber: number): void {
    this.db.sql.prepare('DELETE FROM BlockEarnings WHERE frameId = ? AND blockNumber > ?').run(frameId, blockNumber);
  }

  public clearRates(frameId: number): void {
    this.db.sql.prepare('DELETE FROM FrameExchangeRates WHERE frameId = ?').run(frameId);
  }
}
