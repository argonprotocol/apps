import type { IBlockHeaderInfo, RuntimeSystemEventRecord } from '@argonprotocol/apps-core';
import type { IWalletReceipt } from '../db/WalletReceiptsTable.ts';

/** Source markers identify a payment; only recipient-specific events prove its amount. */
export function readWalletReceipts(
  block: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash' | 'blockTime'>,
  events: readonly RuntimeSystemEventRecord[],
  ownedAddresses: readonly string[],
): IWalletReceipt[] {
  const receipts: IWalletReceipt[] = [];
  let previousPayoutIndex = -1;

  for (const [eventIndex, { event, phase }] of events.entries()) {
    const isBitcoinMint = event.section === 'mint' && event.method === 'BitcoinMint';
    const isOldMint = event.section === 'mint' && event.method === 'ArgonsMinted';
    const isMiningMint = event.section === 'mint' && event.method === 'MiningMint';
    const isReward = event.section === 'blockRewards' && event.method === 'RewardCreated';
    if (!isBitcoinMint && !isOldMint && !isMiningMint && !isReward) continue;

    const startIndex = previousPayoutIndex + 1;
    previousPayoutIndex = eventIndex;
    const location = {
      blockNumber: block.blockNumber,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      ...(phase.type === 'ApplyExtrinsic' ? { extrinsicIndex: phase.value } : {}),
    };

    if (isBitcoinMint || isOldMint) {
      const { accountId, amount } = event.data;
      if (!ownedAddresses.includes(accountId) || amount <= 0n) continue;
      const receipt: IWalletReceipt = {
        ...location,
        eventIndex,
        entryIndex: 0,
        recipient: accountId,
        currency: 'argon',
        amount,
        source: isOldMint && event.data.mintType.type === 'Mining' ? 'miningMint' : 'bitcoinMint',
      };
      if (isBitcoinMint) {
        const { utxoId, lockId, fissionId } = event.data;
        receipt.sourceJson = {
          ...(utxoId != null ? { utxoId } : {}),
          ...(lockId != null ? { lockId } : {}),
          ...(fissionId != null ? { fissionId } : {}),
        };
      } else if (event.data.utxoId != null) receipt.sourceJson = { utxoId: event.data.utxoId };
      receipts.push(receipt);
      continue;
    }

    const claimedCredits = new Set<string>();
    for (let creditIndex = eventIndex - 1; creditIndex >= startIndex; creditIndex -= 1) {
      const credit = events[creditIndex];
      if (credit.phase.type !== phase.type) continue;
      if (
        credit.phase.type === 'ApplyExtrinsic' &&
        phase.type === 'ApplyExtrinsic' &&
        credit.phase.value !== phase.value
      )
        continue;
      if (credit.event.section !== 'balances' && credit.event.section !== 'ownership') continue;
      if (credit.event.method !== 'Minted') continue;
      const { who, amount } = credit.event.data;
      if (!ownedAddresses.includes(who) || amount <= 0n) continue;

      const currency = credit.event.section === 'balances' ? 'argon' : 'argonot';
      if (isReward) {
        const rewardIndex = event.data.rewards.findIndex(
          (reward, index) =>
            !claimedCredits.has(`${index}:${currency}`) &&
            reward.accountId === who &&
            (currency === 'argon' ? reward.argons : reward.ownership) === amount,
        );
        if (rewardIndex < 0) continue;
        claimedCredits.add(`${rewardIndex}:${currency}`);
      } else {
        if (currency !== 'argon') continue;
        if (event.data.perMiner !== undefined && event.data.perMiner !== amount) continue;
      }
      receipts.push({
        ...location,
        eventIndex: creditIndex,
        entryIndex: 0,
        recipient: who,
        currency,
        amount,
        source: isReward ? 'miningReward' : 'miningMint',
      });
    }
  }
  return receipts;
}
