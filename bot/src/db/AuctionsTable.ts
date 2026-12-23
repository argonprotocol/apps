import { convertFromSqliteFields, toSqliteParams, type IBidsFile } from '@argonprotocol/apps-core';
import { BaseTable } from './BaseTable.ts';

export type MiningAuctionRecord = Omit<IBidsFile, 'transactionFeesByBlock'>;

export class AuctionsTable extends BaseTable {
  public keys(): Pick<MiningAuctionRecord, 'cohortBiddingFrameId' | 'cohortActivationFrameId'>[] {
    return convertFromSqliteFields(
      this.db.sql
        .prepare(
          `
      SELECT cohortBiddingFrameId, cohortActivationFrameId
      FROM MiningAuctions
      ORDER BY cohortBiddingFrameId, cohortActivationFrameId
    `,
        )
        .all(),
      {},
    );
  }

  public getAuction(cohortBiddingFrameId: number, cohortActivationFrameId: number): MiningAuctionRecord {
    const row = this.db.sql
      .prepare(
        `
      SELECT * FROM MiningAuctions
      WHERE cohortBiddingFrameId = ? AND cohortActivationFrameId = ?
    `,
      )
      .get(cohortBiddingFrameId, cohortActivationFrameId);
    if (row)
      return convertFromSqliteFields(row, {
        bigint: ['microgonsBidTotal', 'argonotPriceAtBid', 'micronotsStakedPerSeat', 'microgonsToBeMinedPerBlock'],
        date: ['lastModifiedAt'],
      });
    return {
      cohortBiddingFrameId,
      cohortActivationFrameId,
      biddingFrameRewardTicksRemaining: 0,
      lastBlockNumber: 0,
      microgonsBidTotal: 0n,
      argonotPriceAtBid: 0n,
      micronotsStakedPerSeat: 0n,
      microgonsToBeMinedPerBlock: 0n,
      seatCountWon: 0,
      allMinersCount: 0,
    };
  }

  public get(biddingFrameId: number, activationFrameId: number): IBidsFile {
    const fees = this.db.sql
      .prepare(
        `
      SELECT blockNumber, microgons FROM AuctionFees
      WHERE cohortBiddingFrameId = ? AND cohortActivationFrameId = ? ORDER BY blockNumber
    `,
      )
      .all(biddingFrameId, activationFrameId);
    return {
      ...this.getAuction(biddingFrameId, activationFrameId),
      transactionFeesByBlock: Object.fromEntries(fees.map(x => [Number(x.blockNumber), BigInt(String(x.microgons))])),
    };
  }

  public save(auction: MiningAuctionRecord): void {
    const statement = this.db.sql.prepare(`
      INSERT OR REPLACE INTO MiningAuctions (
        cohortBiddingFrameId,
        cohortActivationFrameId,
        biddingFrameRewardTicksRemaining,
        lastBlockNumber,
        microgonsBidTotal,
        argonotPriceAtBid,
        micronotsStakedPerSeat,
        microgonsToBeMinedPerBlock,
        seatCountWon,
        allMinersCount,
        lastModifiedAt
      ) VALUES (
        $cohortBiddingFrameId,
        $cohortActivationFrameId,
        $biddingFrameRewardTicksRemaining,
        $lastBlockNumber,
        $microgonsBidTotal,
        $argonotPriceAtBid,
        $micronotsStakedPerSeat,
        $microgonsToBeMinedPerBlock,
        $seatCountWon,
        $allMinersCount,
        $lastModifiedAt
      )
    `);

    // Older JSON records can carry fields that this table no longer stores.
    statement.setAllowUnknownNamedParameters(true);
    statement.run(
      toSqliteParams({
        ...auction,
        argonotPriceAtBid: auction.argonotPriceAtBid ?? null,
        lastModifiedAt: auction.lastModifiedAt ?? new Date(),
      }),
    );

    this.db.changed({
      data: 'bids',
      cohortBiddingFrameId: auction.cohortBiddingFrameId,
      cohortActivationFrameId: auction.cohortActivationFrameId,
    });
  }

  public saveFee(biddingFrameId: number, activationFrameId: number, blockNumber: number, microgons: bigint): void {
    if (microgons > 0n) {
      this.db.sql
        .prepare(
          `
      INSERT OR REPLACE INTO AuctionFees (
        cohortBiddingFrameId,
        cohortActivationFrameId,
        blockNumber,
        microgons
      ) VALUES (
        ?,
        ?,
        ?,
        ?
      )
    `,
        )
        .run(biddingFrameId, activationFrameId, blockNumber, microgons.toString());
    } else {
      this.db.sql
        .prepare(
          `
      DELETE
      FROM AuctionFees
      WHERE cohortBiddingFrameId = ? AND cohortActivationFrameId = ? AND blockNumber = ?
    `,
        )
        .run(biddingFrameId, activationFrameId, blockNumber);
    }
  }

  public import(bids: IBidsFile): void {
    const { transactionFeesByBlock, ...auction } = bids;
    const { cohortBiddingFrameId, cohortActivationFrameId } = auction;
    this.save(auction);
    this.db.sql
      .prepare('DELETE FROM AuctionFees WHERE cohortBiddingFrameId = ? AND cohortActivationFrameId = ?')
      .run(cohortBiddingFrameId, cohortActivationFrameId);
    for (const [block, fee] of Object.entries(transactionFeesByBlock)) {
      this.saveFee(cohortBiddingFrameId, cohortActivationFrameId, Number(block), fee);
    }
  }

  public removeFeesAfter(biddingFrameId: number, activationFrameId: number, blockNumber: number): void {
    this.db.sql
      .prepare(
        `
      DELETE FROM AuctionFees
      WHERE cohortBiddingFrameId = ? AND cohortActivationFrameId = ? AND blockNumber > ?
    `,
      )
      .run(biddingFrameId, activationFrameId, blockNumber);
  }
}
