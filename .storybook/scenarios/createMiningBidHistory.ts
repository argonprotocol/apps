import { createArgonClient, NetworkConfig, type IBotApiResponse } from '@argonprotocol/apps-core';
import {
  createMiningBidCommitment,
  getOfflineRegistry,
  type ArgonClient as PolkadotArgonClient,
} from '@argonprotocol/mainchain';
import { Metadata } from '@polkadot/types';
import { decorateExtrinsics } from '@polkadot/types/metadata/decorate';
import type { IObservedTransactionRecord } from '../../src-vue/lib/db/ObservedTransactionsTable.ts';
import type { IMiningBidHistoryRecord } from '../../src-vue/lib/db/CohortsTable.ts';

/** Synthetic chain boundary: native codecs and SDK commitments, with no network connection. */
export function createMiningBidHistory(count = 4) {
  const registry = getOfflineRegistry();
  const metadata = new Metadata(registry, { metadata: { V16: registry.metadata } });
  const tx = decorateExtrinsics(registry, metadata.asLatest, metadata.version);
  const client = createArgonClient({
    registry,
    tx,
    genesisHash: registry.createType('Hash', '0x' + '11'.repeat(32)),
  } as unknown as PolkadotArgonClient);
  const funding = registry.createType('AccountId32', '0x' + '22'.repeat(32)).toString();
  const proxy = registry.createType('AccountId32', '0x' + '66'.repeat(32)).toString();
  const runtimeVersion = registry.createType('RuntimeVersion', { specVersion: 164, transactionVersion: 1 });
  const keys = registry.createType(registry.createLookupType(tx.miningSlot.bid.meta.fields[1].type), {
    grandpa: '0x' + '44'.repeat(32),
    blockSealAuthority: '0x' + '55'.repeat(32),
  });
  const records: IObservedTransactionRecord[] = [];
  for (let index = 0; index < count; index++) {
    const miner = registry.createType('AccountId32', '0x' + (index + 100).toString(16).padStart(64, '0')).toString();
    const max = 500_000n + BigInt(index) * 50_000n;
    const targetFrameId = 404;
    const proof = createMiningBidCommitment(client.raw, {
      targetFrameId: BigInt(targetFrameId),
      fundingAccount: funding,
      miningAccount: miner,
      bid: 0n,
      max,
      keys: keys.toU8a(),
      salt: new Uint8Array(32).fill(index + 1),
    });
    const opening = tx.proxy.proxy(
      funding,
      null,
      tx.utility.batch([tx.miningSlot.bid(0n, keys, miner, null, proof.maxHash)]),
    );
    const reveal = tx.proxy.proxy(
      funding,
      null,
      tx.utility.batch([tx.miningSlot.bidMax(max, proof.salt, miner, targetFrameId)]),
    );
    for (const [stage, call] of [opening, reveal].entries()) {
      const id = index * 2 + stage + 1;
      const blockTime = new Date(Date.UTC(2026, 8, 2, 12, index, stage));
      const extrinsic = registry.createType('Extrinsic', { method: call });
      extrinsic.signFake(proxy, {
        runtimeVersion,
        nonce: id,
        genesisHash: client.genesisHash,
        blockHash: client.genesisHash,
      });
      records.push({
        id,
        extrinsicHash: extrinsic.hash.toHex(),
        extrinsicHex: extrinsic.toHex(),
        extrinsicMethodJson: call.toHuman(),
        runtimeVersionJson: { specVersion: 164 },
        accountAddress: proxy,
        feePayerAddress: proxy,
        txFeePlusTip: 1_200n,
        blockHeight: 2_000_000 + id,
        blockHash: `0xsynthetic-block-${id}`,
        blockTime,
        blockExtrinsicIndex: 2,
        blockExtrinsicEventsJson: [
          {
            eventIndex: 1,
            event:
              stage === 0
                ? { section: 'miningSlot', method: 'BidCommitted', data: { accountId: miner, targetFrameId } }
                : { section: 'miningSlot', method: 'BidRevealed', data: { accountId: miner } },
          },
        ],
      });
    }
  }
  const auction: IMiningBidHistoryRecord = {
    id: 404,
    progress: 100,
    transactionFeesTotal: BigInt(records.length) * 1_200n,
    micronotsStakedPerSeat: 0n,
    microgonsBidPerSeat: 500_000n,
    seatCountWon: Math.min(count, 3),
    microgonsToBeMinedPerSeat: 0n,
    micronotsToBeMinedPerSeat: 0n,
    argonotPriceAtBid: 0n,
    createdAt: '2026-09-02T00:00:00Z',
    updatedAt: '2026-09-03T00:00:00Z',
    firstTick: Math.floor(Date.UTC(2026, 8, 2) / NetworkConfig.tickMillis),
    firstBlockNumber: 2_000_000,
    lastBlockNumber: 2_000_000 + records.length,
  };
  const bids: Awaited<IBotApiResponse<'/bids'>> = {
    cohortBiddingFrameId: 403,
    cohortActivationFrameId: 404,
    biddingFrameRewardTicksRemaining: 0,
    lastBlockNumber: auction.lastBlockNumber!,
    microgonsBidTotal: 500_000n * BigInt(auction.seatCountWon),
    transactionFeesByBlock: Object.fromEntries(records.map(record => [record.blockHeight, record.txFeePlusTip!])),
    micronotsStakedPerSeat: 0n,
    microgonsToBeMinedPerBlock: 0n,
    seatCountWon: auction.seatCountWon,
    allMinersCount: 300,
    feePayerAddresses: [funding, proxy],
  };
  return { client, records, auction, bids, funding };
}
