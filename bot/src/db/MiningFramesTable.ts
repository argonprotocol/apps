import {
  convertFromSqliteFields,
  toSqliteParams,
  type IFrameHistory,
  type IMiningFrameDetail,
} from '@argonprotocol/apps-core';
import { BaseTable } from './BaseTable.ts';

export class MiningFramesTable extends BaseTable {
  public getDetail(frameId: number): IMiningFrameDetail {
    const row = this.db.sql
      .prepare(
        `
      SELECT
        frameId,
        auctionCloseTick,
        expectedAuctionCloseTick,
        totalBidCount,
        auctionSeatCount,
        myLastBidMicrogons,
        winningBidsJson AS winningBids,
        slotsJson AS slots
      FROM MiningFrameDetails
      WHERE frameId = ?
    `,
      )
      .get(frameId);
    if (!row) return { frameId, totalBidCount: 0, winningBids: [], slots: [] };

    const detail = convertFromSqliteFields<IMiningFrameDetail>(row, {
      bigint: ['myLastBidMicrogons'],
      json: ['winningBids', 'slots'],
    });
    if (detail.auctionCloseTick == null) delete detail.auctionCloseTick;
    if (detail.expectedAuctionCloseTick == null) delete detail.expectedAuctionCloseTick;
    if (detail.auctionSeatCount == null) delete detail.auctionSeatCount;
    if (detail.myLastBidMicrogons == null) delete detail.myLastBidMicrogons;
    return detail;
  }

  public hasDetail(frameId: number): boolean {
    return Boolean(this.db.sql.prepare('SELECT 1 FROM MiningFrameDetails WHERE frameId = ?').get(frameId));
  }

  public saveDetail(detail: IMiningFrameDetail): void {
    const { winningBids, slots, ...record } = detail;
    this.db.sql
      .prepare(
        `
      INSERT OR REPLACE INTO MiningFrameDetails (
        frameId,
        auctionCloseTick,
        expectedAuctionCloseTick,
        totalBidCount,
        auctionSeatCount,
        myLastBidMicrogons,
        winningBidsJson,
        slotsJson
      ) VALUES (
        $frameId,
        $auctionCloseTick,
        $expectedAuctionCloseTick,
        $totalBidCount,
        $auctionSeatCount,
        $myLastBidMicrogons,
        $winningBidsJson,
        $slotsJson
      )
    `,
      )
      .run(
        toSqliteParams({
          ...record,
          auctionCloseTick: record.auctionCloseTick ?? null,
          expectedAuctionCloseTick: record.expectedAuctionCloseTick ?? null,
          auctionSeatCount: record.auctionSeatCount ?? null,
          myLastBidMicrogons: record.myLastBidMicrogons ?? null,
          winningBidsJson: winningBids,
          slotsJson: slots,
        }),
      );
    this.db.changed({ data: 'mining-frame', frameId: detail.frameId });
  }

  public getHistory(): IFrameHistory[] {
    return convertFromSqliteFields(this.db.sql.prepare('SELECT * FROM MiningFrames ORDER BY frameId').all(), {
      date: ['dateStart'],
    });
  }

  public saveHistory(frames: IFrameHistory[]): void {
    this.db.transaction(() => {
      const insert = this.db.sql.prepare(`
      INSERT INTO MiningFrames (
        frameId,
        frameStartTick,
        dateStart,
        firstBlockNumber,
        firstBlockHash,
        firstBlockTick,
        firstBlockSpecVersion
      ) VALUES (
        $frameId,
        $frameStartTick,
        $dateStart,
        $firstBlockNumber,
        $firstBlockHash,
        $firstBlockTick,
        $firstBlockSpecVersion
      )
      ON CONFLICT(frameId) DO UPDATE SET
        frameStartTick = excluded.frameStartTick,
        dateStart = excluded.dateStart,
        firstBlockNumber = excluded.firstBlockNumber,
        firstBlockHash = excluded.firstBlockHash,
        firstBlockTick = excluded.firstBlockTick,
        firstBlockSpecVersion = excluded.firstBlockSpecVersion
      WHERE frameStartTick IS NOT excluded.frameStartTick
        OR dateStart IS NOT excluded.dateStart
        OR firstBlockNumber IS NOT excluded.firstBlockNumber
        OR firstBlockHash IS NOT excluded.firstBlockHash
        OR firstBlockTick IS NOT excluded.firstBlockTick
        OR firstBlockSpecVersion IS NOT excluded.firstBlockSpecVersion
    `);
      for (const frame of frames) insert.run(toSqliteParams(frame));
    });
  }
}
