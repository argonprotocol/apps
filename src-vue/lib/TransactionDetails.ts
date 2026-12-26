import {
  bigIntAbs,
  MoveFrom,
  MoveTo,
  MoveToken,
  UnitOfMeasurement,
  sumCollectedEarnings,
  totalCollectArgons,
  collectCategories,
  type CollectCategory,
  type BlockWatch,
  type MiningBidProxySetupMetadata,
  getEthereumTransactionExplorerUrl,
  BondLot,
  readBitcoinGuaranteeFee,
  SATS_PER_BTC,
  MICRONOTS_PER_ARGONOT,
} from '@argonprotocol/apps-core';
import { ExtrinsicType, TransactionStatus, type ITransactionRecord } from '../interfaces/ITransactionRecord.ts';
import type { IWalletActivityRecord } from './WalletActivity.ts';
import { getPrimaryTransaction, getCurrentTransactionAttempts, readHistoryCalls } from './WalletActivity.ts';
import type { IObservedTransactionRecord } from './db/ObservedTransactionsTable.ts';
import type { PendingTransfer } from '../stores/pendingTransactions.ts';
import type { IBuyStakeMetadata } from './txs/Stake.buy.ts';
import type { IBuyBondMetadata } from './txs/Bond.buy.ts';
import type { ICrosschainTransferOutMetadata } from './EthereumOutboundTransferTracker.ts';
import type { IMintingAuthorityRegisterMetadata, IMintingAuthorityAuthorizeMetadata } from './MintingAuthorities.ts';
import type { ITransactionMoveMetadata } from './txs/Balance.transfer.ts';
import type { IBitcoinLiquidCloseMetadata } from './txs/BitcoinLiquid.close.ts';
import type { IBitcoinLiquidCreateMetadata } from './txs/BitcoinLiquid.create.ts';
import type { IBitcoinLiquidRatchetMetadata } from './txs/BitcoinLiquid.ratchet.ts';
import type { IBitcoinLockRenewMetadata } from './txs/BitcoinLock.renew.ts';
import type { SetAccountCommitmentMetadata } from './txs/AccountCommitment.set.ts';
import type { RequestWithdrawableFundsInput } from './txs/AccountCommitment.requestWithdrawable.ts';
import type { IBitcoinResecuritizationMetadata } from './txs/BitcoinLock.resecuritize.ts';
import type { IBitcoinRequestLockMetadata } from './BitcoinLocks.ts';
import type { IVaultCollectMetadata } from './VaultCollectBuilder.ts';
import type {
  IVaultCommittedArgonotsMetadata,
  IVaultIncreaseAllocationMetadata,
  IVaultInitialAllocateMetadata,
} from './MyVault.ts';

import { getTransactionRecordFailureMessage, getObservedTransactionFailureMessage } from './TransactionInfo.ts';
import type { WalletKeys } from './WalletKeys.ts';
import type { AddressBook } from './AddressBook.ts';

import { capitalize } from 'vue';
import type { Hash } from 'viem';
import type { Db } from './Db.ts';
import type { EthereumClient } from './EthereumClient.ts';
import { getEthereumReceiptFeeWei } from './Utils.ts';
import type { HistoricalEvent } from '@argonprotocol/runtime-client';
import BitcoinMempool from './BitcoinMempool.ts';
import { ESPLORA_HOST } from './Env.ts';
import { BitcoinUtxoStatus, type IBitcoinUtxoRecord } from '../interfaces/IBitcoinUtxoRecord.ts';
import { CrosschainOutboundTransferStatus } from './db/CrosschainOutboundTransfersTable.ts';
import { BitcoinReleaseStatus, type IBitcoinReleaseRecord } from '../interfaces/IBitcoinReleaseRecord.ts';
import type { IMiningCohortFinancialRecord } from '../interfaces/db/ICohortFrameRecord.ts';

export type TransactionActivity = IWalletActivityRecord | PendingTransfer | IBitcoinUtxoRecord;

export interface ITransactionAmountRange {
  minimum: bigint;
  maximum: bigint;
}

export interface ITransactionActivityRow {
  key: string;
  activity: TransactionActivity;
  details: ReturnType<typeof decodeWalletActivity>;
  progress?: PendingTransfer['progress'];
  status?: 'pending' | 'failed' | 'attention';
  isTransactionStep?: boolean;
}

/** Visual stacks retain the original actions and never combine pending work or failures. */
export function groupConsecutiveTransactionRows(
  rows: readonly ITransactionActivityRow[],
  cohorts: readonly Pick<IMiningCohortFinancialRecord, 'id' | 'seatCountWon' | 'microgonsBidPerSeat'>[] = [],
) {
  const groups: ITransactionActivityRow[][] = [];
  for (const row of rows) {
    const previous = groups.at(-1)?.[0];
    if ('activityType' in row.activity && row.activity.miningAuction) {
      groups.push([row]);
      continue;
    }
    if (previous && 'activityType' in previous.activity && previous.activity.miningAuction) {
      groups.push([row]);
      continue;
    }
    const canStack = row.details.status === 'Finalized' && !row.progress && !row.status;
    const sameMiningAction = row.details.category === 'mining' && previous?.details.category === 'mining';
    const isCollection = isCollectionActivity(row.activity);
    const previousIsCollection = previous ? isCollectionActivity(previous.activity) : false;
    let sameAction =
      previous?.details.title === row.details.title &&
      previous.details.category === row.details.category &&
      previous.details.amountLabel === row.details.amountLabel;
    if (isCollection || previousIsCollection) {
      sameAction = isCollection && previousIsCollection;
    }
    if (row.details.category === 'mining' || previous?.details.category === 'mining') sameAction = !!sameMiningAction;
    const matchesPrevious =
      previous &&
      previous.details.status === 'Finalized' &&
      !previous.progress &&
      !previous.status &&
      sameAction &&
      (sameMiningAction ||
        isCollection ||
        Object.keys(previous.details.amounts).sort().join() === Object.keys(row.details.amounts).sort().join());
    if (canStack && matchesPrevious) groups.at(-1)!.push(row);
    else groups.push([row]);
  }

  const displayedAuctions = new Set<number>();
  return groups.map(members => {
    const priceRow = members.find(row => Object.keys(row.details.amounts).length) ?? members[0];
    const amountRanges: Partial<Record<MoveToken, ITransactionAmountRange>> = {};
    const fees = new Map<string, bigint>();
    let feesAreComplete = true;
    for (const { activity, details } of members) {
      for (const token of Object.values(MoveToken)) {
        const amount = details.amounts[token];
        if (amount === undefined) continue;
        const range = details.amountRanges?.[token] ?? { minimum: amount, maximum: amount };
        const combined = amountRanges[token];
        if (!combined) amountRanges[token] = { ...range };
        else if (details.category !== 'mining') {
          combined.minimum += range.minimum;
          combined.maximum += range.maximum;
        } else {
          if (range.minimum < combined.minimum) combined.minimum = range.minimum;
          if (range.maximum > combined.maximum) combined.maximum = range.maximum;
        }
      }
      if (!('activityType' in activity)) continue;
      if (activity.miningAuction) {
        fees.set(activity.id, activity.miningAuction.transactionFeesTotal);
        continue;
      }
      let records: readonly (ITransactionRecord | IObservedTransactionRecord)[] = activity.transactions ?? [];
      if (!records.length) records = activity.observedTransactions ?? [];
      if (!records.length) {
        const record = activity.transaction ?? activity.observedTransaction;
        if (record) records = [record];
      }
      if (!records.length && activity.source === 'workflow') feesAreComplete = false;
      for (const record of records) {
        if (!record || record.txFeePlusTip === undefined) feesAreComplete = false;
        else fees.set(record.extrinsicHash, record.txFeePlusTip);
      }
    }
    const frameId = priceRow.details.miningFrameId;
    let miningResult: (typeof cohorts)[number] | undefined;
    if (
      frameId !== undefined &&
      !displayedAuctions.has(frameId) &&
      priceRow.details.status === 'Finalized' &&
      members.every(row => row.details.miningFrameId === frameId)
    ) {
      const activity = priceRow.activity;
      if ('activityType' in activity && activity.miningAuction) miningResult = activity.miningAuction;
      else miningResult = cohorts.find(cohort => cohort.id === frameId);
      if (miningResult) displayedAuctions.add(frameId);
    }

    let details = priceRow.details;
    if (members.length > 1 && isCollectionActivity(priceRow.activity)) {
      const amounts: typeof details.amounts = {};
      for (const token of Object.values(MoveToken)) {
        const amount = amountRanges[token]?.minimum;
        if (amount !== undefined) amounts[token] = amount;
      }
      details = { ...details, amounts };
      if (Object.keys(amounts).length) details.title = 'Collected earnings';
    }
    return {
      key: members.at(-1)!.key,
      rows: members,
      details,
      amountRanges,
      miningResult,
      argonFees: fees.size ? [...fees.values()].reduce((sum, fee) => sum + fee, 0n) : undefined,
      feesAreComplete,
    };
  });
}

export function getTransactionActivityKey(activity: TransactionActivity): string {
  if ('txid' in activity) return `bitcoin:${activity.id}`;
  if ('activityType' in activity) return activity.id;
  if (activity.inboundTransfer) return `ethereum:inbound:${activity.inboundTransfer.id}`;
  if (activity.outboundTransfer) return `ethereum:outbound:${activity.outboundTransfer.id}`;
  if (activity.bitcoinUtxo) return `bitcoin:${activity.bitcoinUtxo.id}`;
  if (activity.bitcoinRelease) return `bitcoin:send:${activity.bitcoinRelease.sendId}`;
  if (activity.bitcoinCreation) return `bitcoin:create:${activity.bitcoinCreation.uuid}`;
  return activity.id;
}

/** Replayed UTXOs can have a local firstSeenAt later than their recorded Argon observation. */
export function getTransactionActivityDate(activity: TransactionActivity): Date | undefined {
  if ('txid' in activity) {
    if (activity.firstSeenOnArgonAt && activity.firstSeenOnArgonAt < activity.firstSeenAt)
      return activity.firstSeenOnArgonAt;
    return activity.firstSeenAt;
  }
  if ('activityType' in activity) return activity.occurredAt;
  if (activity.startedAt) return new Date(activity.startedAt);
}

/** Interprets saved transaction facts; status and acknowledgement remain owned by the transaction domains. */
export function decodeTransaction(
  transaction: ITransactionRecord,
  transactions: readonly ITransactionRecord[] = [transaction],
  accountAddresses: readonly string[] = [transaction.accountAddress],
) {
  const primary = getPrimaryTransaction(transactions);
  const current = getCurrentTransactionAttempts(transactions);
  const completed = current.every(record => record.isFinalized && !getTransactionRecordFailureMessage(record));
  let title = getTransactionTitle(primary, completed);
  if (
    transactions.length > 1 &&
    transactions.some(record => record.extrinsicType === ExtrinsicType.MiningBidProxySetup)
  ) {
    title = completed ? 'Mining set up' : 'Set up mining';
  }
  let amountTransaction = primary;
  if (
    transactions.every(record =>
      [ExtrinsicType.MiningBidProxySetup, ExtrinsicType.AccountSecurityLinkFeeWallets].includes(record.extrinsicType),
    )
  ) {
    amountTransaction =
      current.find(
        record => record.extrinsicType === ExtrinsicType.MiningBidProxySetup && record.metadataJson?.phase === 'fund',
      ) ?? primary;
  }
  const facts = readRecordedTransactionFacts(amountTransaction, accountAddresses);
  const allocationId = (primary.metadataJson as ITransactionMoveMetadata).allocationChange?.id;
  if (primary.extrinsicType === ExtrinsicType.Transfer && allocationId) {
    const amounts: Partial<Record<MoveToken, bigint>> = {};
    const receiptChanges: ITransactionReceiptChange[] = [];
    let amountsAreRequested = false;
    for (const record of current) {
      if (record.extrinsicType !== ExtrinsicType.Transfer) continue;
      if ((record.metadataJson as ITransactionMoveMetadata).allocationChange?.id !== allocationId) continue;
      const leg = readRecordedTransactionFacts(record, accountAddresses);
      for (const token of Object.values(MoveToken)) {
        if (leg.amounts[token] !== undefined) amounts[token] = (amounts[token] ?? 0n) + leg.amounts[token];
      }
      receiptChanges.push(...leg.receiptChanges);
      amountsAreRequested ||= leg.amountsAreRequested;
    }
    Object.assign(facts, { amounts, receiptChanges, amountsAreRequested });
  }
  return {
    title,
    actions: describeHistoryCall(primary.extrinsicMethodJson),
    ...facts,
    amountRanges: {} as Partial<Record<MoveToken, ITransactionAmountRange>>,
    category: getTransactionCategory(primary.extrinsicType),
  };
}

export function decodeWalletActivity(
  activity: TransactionActivity,
  walletKeys?: Pick<WalletKeys, 'miningBotAddress' | 'vaultingAddress'>,
  accountAddresses: readonly string[] = ['walletAddress' in activity ? activity.walletAddress : ''],
  addressBook?: AddressBook,
) {
  if ('activityType' in activity && activity.miningAuction) {
    const auction = activity.miningAuction;
    const amounts: Partial<Record<MoveToken, bigint>> = {};
    if (auction.seatCountWon) amounts.ARGN = auction.microgonsBidPerSeat;
    return {
      title: 'Mining bids',
      amounts,
      amountRanges: {} as Partial<Record<MoveToken, ITransactionAmountRange>>,
      miningFrameId: auction.id,
      amountsAreRequested: false,
      status: 'Finalized',
      trackUrl: '',
      amountLabel: 'Average winning bid per seat',
      receiptChanges: [] as ITransactionReceiptChange[],
      category: 'mining',
    };
  }
  if ('txid' in activity) {
    let status = 'Observed on Bitcoin';
    if (activity.status === BitcoinUtxoStatus.FundingUtxo) status = 'Finalized';
    else if (activity.status === BitcoinUtxoStatus.Unattached) status = 'Unattached';
    else if (activity.status === BitcoinUtxoStatus.Orphaned) status = 'Not accepted as funding';
    if (activity.fundingRejectionReason === 'BelowMinimum') status = 'Below minimum deposit';
    return {
      title: 'Bitcoin sent to wallet',
      amounts: { [MoveToken.BTC]: activity.satoshis } as Partial<Record<MoveToken, bigint>>,
      amountsAreRequested: false,
      amountLabel: 'Bitcoin amount',
      category: 'liquidity',
      status,
      trackUrl: new BitcoinMempool(ESPLORA_HOST).txUrl(activity.txid),
    };
  }

  if ('progress' in activity) {
    let title = `${activity.fromLabel} → ${activity.toLabel}`;
    if (activity.inboundTransfer) title = 'Ethereum → Argon';
    else if (activity.outboundTransfer) title = 'Argon → Ethereum';
    if (activity.bitcoinCreation) title = 'Create cosigner guarantee';
    else if (activity.bitcoinUtxo) title = 'Receive Bitcoin';
    else if (activity.bitcoinRelease) title = 'Send Bitcoin';
    const amounts: Partial<Record<MoveToken, bigint>> = {};
    const releases = activity.bitcoinReleases ?? (activity.bitcoinRelease ? [activity.bitcoinRelease] : []);
    if (releases.length) amounts.BTC = releases.reduce((sum, release) => sum + release.destinationSatoshis, 0n);
    else if (activity.amount > 0n) amounts[activity.moveToken] = activity.amount;
    return {
      title,
      amounts,
      amountsAreRequested: true,
      amountLabel: 'Transfer amount',
      category: activity.moveToken === MoveToken.BTC ? 'liquidity' : 'transfer',
      status: activity.progress.error ? 'Needs attention' : 'Pending',
      trackUrl: '',
      recipientAddress: activity.outboundTransfer?.destinationAddress,
    };
  }

  if (activity.inboundTransfer || activity.outboundTransfer || activity.bitcoinReleases) {
    const failure = activity.inboundTransfer?.failureReason ?? activity.outboundTransfer?.failureReason;
    let status = activity.isFinalized ? 'Finalized' : 'Pending';
    let title = activity.inboundTransfer ? 'Ethereum → Argon' : 'Argon → Ethereum';
    const amounts: Partial<Record<MoveToken, bigint>> = {};
    if (activity.amount !== undefined && activity.currency) {
      amounts[activity.currency === 'argon' ? MoveToken.ARGN : MoveToken.ARGNOT] = bigIntAbs(activity.amount);
    }
    if (failure) status = 'Failed';
    if (activity.outboundTransfer?.status === CrosschainOutboundTransferStatus.TransferReturnedToArgon)
      status = 'Returned';
    if (activity.bitcoinReleases) {
      title = activity.isFinalized ? 'Bitcoin sent' : 'Send Bitcoin';
      amounts.BTC = activity.bitcoinReleases.reduce((sum, release) => sum + release.destinationSatoshis, 0n);
      if (
        activity.bitcoinReleases.some(
          release =>
            release.status === BitcoinReleaseStatus.Failed ||
            release.status === BitcoinReleaseStatus.FailedAcknowledged,
        )
      )
        status = 'Failed';
      else if (activity.bitcoinReleases.every(release => release.status === BitcoinReleaseStatus.Cancelled))
        status = 'Cancelled';
    }
    const hash = activity.inboundTransfer?.sourceTxHash ?? activity.outboundTransfer?.targetTxHash;
    return {
      title,
      amounts,
      amountsAreRequested: !activity.isFinalized,
      amountLabel: 'Transfer amount',
      category: activity.bitcoinReleases ? 'liquidity' : 'transfer',
      status,
      trackUrl: hash ? (getEthereumTransactionExplorerUrl(hash) ?? '') : '',
      recipientAddress: activity.outboundTransfer?.destinationAddress,
    };
  }

  let transaction = activity.transaction
    ? decodeTransaction(activity.transaction, activity.transactions, accountAddresses)
    : undefined;
  let miningFrameId: number | undefined;
  if (!transaction && activity.observedTransaction) {
    const call = activity.observedTransaction.extrinsicMethodJson;
    const actions = describeHistoryCall(call);
    let calls = readHistoryCalls(call, activity.observedTransaction.accountAddress);
    const miningMethod = calls[0]?.method;
    const isMiningBid =
      calls.length > 0 &&
      ['bid', 'bidMax'].includes(miningMethod ?? '') &&
      calls.every(entry => entry.section === 'miningSlot' && entry.method === miningMethod);
    const amounts: Partial<Record<MoveToken, bigint>> = {};
    const amountRanges: Partial<Record<MoveToken, ITransactionAmountRange>> = {};
    if (isMiningBid) {
      if (miningMethod === 'bidMax' && activity.observedTransactions?.length) {
        calls = activity.observedTransactions.flatMap(record =>
          readHistoryCalls(record.extrinsicMethodJson, record.accountAddress).filter(
            entry => entry.section === 'miningSlot' && entry.method === 'bidMax',
          ),
        );
      }
      const frames = calls.map(entry => {
        const frame = entry.args?.target_frame_id;
        if (frame != null) return Number(String(frame).replaceAll(',', ''));
        const miner = entry.args?.mining_account_id ?? entry.fundingAccount;
        const committed = activity.observedTransaction!.blockExtrinsicEventsJson.find(
          ({ event }) =>
            event.section === 'miningSlot' && event.method === 'BidCommitted' && event.data.accountId === miner,
        )?.event;
        if (committed?.section === 'miningSlot' && committed.method === 'BidCommitted')
          return committed.data.targetFrameId;
      });
      if (frames.every(frame => frame === frames[0])) miningFrameId = frames[0];
      const values = calls.map(entry => {
        if (miningMethod === 'bidMax') return entry.args?.max;
        if (entry.args?.max_hash) return;
        return entry.args?.bid;
      });
      if (values.every(value => value !== undefined)) {
        // Saved calls use Polkadot's toHuman(), which adds grouping commas to integer amounts.
        const prices = values.map(value => BigInt(String(value).replaceAll(',', '')));
        const minimum = prices.reduce((lowest, price) => (price < lowest ? price : lowest));
        const maximum = prices.reduce((highest, price) => (price > highest ? price : highest));
        amounts.ARGN = minimum;
        amountRanges.ARGN = { minimum, maximum };
      }
    }
    const facts = readRecordedTransactionFacts(activity.observedTransaction, accountAddresses);
    transaction = {
      title: [...new Set(actions)].join(' · ') || 'Transaction',
      actions,
      ...facts,
      amounts: isMiningBid ? amounts : facts.amounts,
      amountRanges,
      amountLabel: isMiningBid ? 'Bid maximum per seat' : facts.amountLabel,
      category: isMiningBid ? 'mining' : 'account',
    };
  }
  let amounts = transaction?.amounts ?? {};
  let amountsAreRequested = transaction?.amountsAreRequested ?? false;
  const isAllocationAction =
    activity.transaction?.extrinsicType === ExtrinsicType.Transfer &&
    !!(activity.transaction.metadataJson as ITransactionMoveMetadata).allocationChange &&
    (activity.transactions?.length ?? 0) > 1;
  if (activity.collections?.length) {
    const argons = activity.collections.reduce((sum, receipt) => sum + totalCollectArgons(receipt.amounts), 0n);
    const argonots = activity.collections.reduce((sum, receipt) => sum + receipt.amounts.miningMicronots, 0n);
    amounts = assetAmounts(argons, argonots);
    amountsAreRequested = false;
  } else if (!isAllocationAction && activity.transfer?.transferType === 'transfer' && activity.transfers?.length) {
    amounts = {};
    for (const transfer of activity.transfers) {
      const token = transfer.currency === 'argon' ? MoveToken.ARGN : MoveToken.ARGNOT;
      amounts[token] = (amounts[token] ?? 0n) + bigIntAbs(transfer.amount);
    }
    amountsAreRequested = false;
  } else if (
    !isAllocationAction &&
    activity.amount !== undefined &&
    activity.currency &&
    (!activity.transaction ||
      activity.transaction.extrinsicType === ExtrinsicType.Transfer ||
      activity.transaction.extrinsicType === ExtrinsicType.CrosschainTransferProve ||
      activity.transaction.extrinsicType === ExtrinsicType.VaultCollect)
  ) {
    amounts = { [activity.currency === 'argon' ? MoveToken.ARGN : MoveToken.ARGNOT]: bigIntAbs(activity.amount) };
    amountsAreRequested =
      activity.source === 'submittedTransaction' &&
      (activity.transaction?.extrinsicType !== ExtrinsicType.VaultCollect || !activity.isFinalized);
  } else if (activity.transaction?.extrinsicType === ExtrinsicType.EarningsCollect) {
    amountsAreRequested = false;
  }

  let title = transaction?.title ?? 'Wallet Activity';
  let recipientAddress: string | undefined;
  if (activity.activityType === 'automaticPayment') {
    const source = activity.receipts?.[0].source;
    if (source === 'bitcoinMint') title = 'Bitcoin minted into wallet';
    else if (source === 'miningMint') title = 'Mining mint paid into wallet';
    else title = 'Mining reward paid into wallet';
  } else if (activity.activityType === 'collection') {
    title = 'Collected earnings';
  } else if (activity.transaction?.extrinsicType === ExtrinsicType.Transfer) {
    const metadata = activity.transaction.metadataJson as ITransactionMoveMetadata;
    const isMiningCapitalChange = metadata.allocationChange?.legs.every(
      leg =>
        (leg.moveFrom === MoveFrom.DefaultArgon && leg.moveTo === MoveTo.MiningBot) ||
        (leg.moveFrom === MoveFrom.MiningBot && leg.moveTo === MoveTo.DefaultArgon),
    );
    if (isMiningCapitalChange) title = 'Changed Mining Capital';
    else if (
      metadata.moveFrom === MoveFrom.DefaultArgon &&
      metadata.moveTo === MoveTo.External &&
      metadata.externalAddress
    ) {
      recipientAddress = metadata.externalAddress;
      title = `Sent to ${formatAddress(metadata.externalAddress, walletKeys, addressBook)}`;
    } else title = transferLabel(activity, 'Transfer', walletKeys, addressBook);
  } else if (!activity.transaction || activity.transaction.extrinsicType === ExtrinsicType.CrosschainTransferProve) {
    if (activity.activityType === 'transfer') title = transferLabel(activity, 'Transfer', walletKeys, addressBook);
    else if (activity.activityType === 'ethereum' || activity.activityType === 'tokenGateway')
      title = activity.amount !== undefined && activity.amount < 0n ? 'Argon → Ethereum' : 'Ethereum → Argon';
    else if (activity.activityType === 'faucet')
      title = transferLabel(activity, 'Testnet Faucet', walletKeys, addressBook);
  }
  if (activity.transactions?.some(record => record.extrinsicType === ExtrinsicType.MiningBidProxySetup)) {
    title = transaction?.title ?? title;
  }
  let collectedCategories: CollectCategory[] = [];
  if (activity.collections?.length) {
    if (!Object.keys(amounts).length) title = 'Earnings settled';
    collectedCategories = collectCategories.filter(category => {
      return activity.collections?.some(receipt => receipt.amounts[category] > 0n);
    });
  } else if (activity.transaction && isCollectionActivity(activity)) {
    const payments = readRecordedEvents(activity.transaction).filter(event => {
      return event.section === 'treasuryPositions' && event.method === 'Collected';
    });
    collectedCategories = collectCategories.filter(category => {
      return payments.some(event => event.data.amounts[category] > 0n);
    });
  }
  if (collectedCategories.length && collectedCategories.every(category => category.startsWith('mining'))) {
    title = 'Collected mining earnings';
  }

  let status = activity.isFinalized ? 'Finalized' : 'Pending';
  switch (activity.transaction?.status) {
    case TransactionStatus.Submitted:
      status = 'Submitted';
      break;
    case TransactionStatus.InBlock:
      status = 'In block';
      break;
    case TransactionStatus.Finalized:
      status = 'Finalized';
      break;
    case TransactionStatus.Error:
      status = 'Failed';
      break;
    case TransactionStatus.TimedOutWaitingForBlock:
      status = 'Timed out';
      break;
  }
  if (activity.transaction && getTransactionRecordFailureMessage(activity.transaction)) status = 'Failed';
  if (activity.observedTransaction && getObservedTransactionFailureMessage(activity.observedTransaction))
    status = 'Failed';
  if (activity.transactions?.length) {
    const current = getCurrentTransactionAttempts(activity.transactions);
    if (current.some(record => getTransactionRecordFailureMessage(record))) status = 'Failed';
    else if (current.every(record => record.isFinalized)) status = 'Finalized';
    else status = 'Pending';
  }

  let trackUrl = '';
  if (activity.transfer?.transferType === 'tokenGateway' && activity.transfer.tokenGatewayCommitmentHash) {
    trackUrl = `https://explorer.hyperbridge.network/messages/${activity.transfer.tokenGatewayCommitmentHash}`;
  } else if (activity.blockHash && activity.blockNumber !== undefined) {
    if (activity.extrinsicIndex !== null)
      trackUrl = `https://argon.statescan.io/#/extrinsics/${activity.blockNumber}-${activity.extrinsicIndex}`;
    else trackUrl = `https://argon.statescan.io/#/blocks/${activity.blockNumber}`;
  }

  let category = transaction?.category ?? activity.activityType;
  if (activity.activityType === 'collection') category = 'earnings';
  else if (activity.activityType === 'automaticPayment') {
    category = activity.receipts?.[0]?.source === 'bitcoinMint' ? 'liquidity' : 'earnings';
  }
  if (!transaction && ['transfer', 'ethereum', 'tokenGateway', 'faucet'].includes(activity.activityType))
    category = 'transfer';
  return {
    title,
    amounts,
    amountRanges: transaction?.amountRanges ?? {},
    miningFrameId,
    amountsAreRequested,
    status,
    trackUrl,
    recipientAddress,
    amountLabel: activity.collections?.length ? 'Collected earnings' : (transaction?.amountLabel ?? 'Transfer amount'),
    receiptChanges: transaction?.receiptChanges ?? [],
    category,
  };
}

export interface ITransactionNetworkDetails {
  links: { network: 'Argon' | 'Ethereum' | 'Bitcoin' | 'Hyperbridge'; url: string }[];
  ethereumFees: Map<Hash, bigint>;
  argonFee?: Extract<HistoricalEvent, { section: 'transactionPayment'; method: 'TransactionFeePaid' }>['data'];
  bitcoinFee?: bigint;
  estimatedBitcoinFee?: bigint;
  argonFeeTotal?: bigint;
  argonFeeIsShared: boolean;
  errors: string[];
}

/** Read exact transaction context on demand; never advance or reconstruct a workflow here. */
export async function readTransactionNetworkDetails(
  activity: TransactionActivity,
  { db, blockWatch, ethereumClient }: { db: Db; blockWatch: BlockWatch; ethereumClient?: EthereumClient },
  previous?: ITransactionNetworkDetails,
): Promise<ITransactionNetworkDetails> {
  const result: ITransactionNetworkDetails = {
    ...previous,
    links: [...(previous?.links ?? [])],
    ethereumFees: new Map(previous?.ethereumFees),
    argonFeeIsShared: previous?.argonFeeIsShared ?? false,
    errors: [],
  };
  const ethereumHashes = new Set<Hash>();
  function addLink(network: ITransactionNetworkDetails['links'][number]['network'], url?: string) {
    if (url && !result.links.some(link => link.url === url)) result.links.push({ network, url });
  }
  function addEthereum(hash?: Hash) {
    if (!hash) return;
    ethereumHashes.add(hash);
    addLink('Ethereum', getEthereumTransactionExplorerUrl(hash));
  }
  const mempool = new BitcoinMempool(ESPLORA_HOST);
  if ('txid' in activity) {
    addLink('Bitcoin', mempool.txUrl(activity.txid));
    return result;
  }
  const transactions: (ITransactionRecord | IObservedTransactionRecord)[] = [];
  let releases: readonly IBitcoinReleaseRecord[] = [];
  let outboundId: string | undefined;
  if ('progress' in activity) {
    const inbound = activity.inboundTransfer?.persistedRecord;
    if (inbound?.sourceBlockHash) addEthereum(inbound.sourceTxHash);
    else if (inbound?.sourceTxHash) addLink('Ethereum', getEthereumTransactionExplorerUrl(inbound.sourceTxHash));
    const outbound = activity.outboundTransfer?.persistedRecord;
    outboundId = outbound?.id;
    if (outbound?.targetBlockHash) addEthereum(outbound.targetTxHash);
    else if (outbound?.targetTxHash) addLink('Ethereum', getEthereumTransactionExplorerUrl(outbound.targetTxHash));
    if (activity.bitcoinUtxo) addLink('Bitcoin', mempool.txUrl(activity.bitcoinUtxo.txid));
    releases = activity.bitcoinReleases ?? (activity.bitcoinRelease ? [activity.bitcoinRelease] : []);
  } else {
    const decoded = decodeWalletActivity(activity);
    if (decoded.trackUrl) {
      let network: ITransactionNetworkDetails['links'][number]['network'] = 'Argon';
      if (activity.inboundTransfer || activity.outboundTransfer) network = 'Ethereum';
      else if (activity.transfer?.transferType === 'tokenGateway') network = 'Hyperbridge';
      addLink(network, decoded.trackUrl);
    }
    if (activity.inboundTransfer?.sourceBlockHash) addEthereum(activity.inboundTransfer.sourceTxHash);
    if (activity.outboundTransfer) outboundId = activity.outboundTransfer.id;
    releases = activity.bitcoinReleases ?? [];
    if (activity.transactions?.length) transactions.push(...activity.transactions);
    else if (activity.observedTransactions?.length) transactions.push(...activity.observedTransactions);
    else if (activity.transaction) transactions.push(activity.transaction);
    else if (activity.observedTransaction) transactions.push(activity.observedTransaction);
    if (activity.transaction?.extrinsicType === ExtrinsicType.CrosschainTransferTransferOut)
      outboundId = (activity.transaction.metadataJson as ICrosschainTransferOutMetadata).localTransferId;
    if (activity.transfer?.transferType === 'ethereum' && activity.transfer.amount < 0n) {
      const transferId = activity.transfer.tokenGatewayCommitmentHash;
      const outbound = transferId ? await db.crosschainOutboundTransfersTable.getByTransferId(transferId) : undefined;
      outboundId = outbound?.id ?? outboundId;
    }
    if (
      !releases.length &&
      activity.transaction &&
      [ExtrinsicType.BitcoinRequestRelease, ExtrinsicType.BitcoinOrphanedUtxoRelease].includes(
        activity.transaction.extrinsicType,
      )
    ) {
      const { releaseId } = activity.transaction.metadataJson as { releaseId: string };
      const release = await db.bitcoinReleasesTable.getById(releaseId);
      if (release) releases = [release];
    }
  }
  if (releases.length) {
    for (const release of releases) {
      if (release.bitcoinTxid) addLink('Bitcoin', mempool.txUrl(release.bitcoinTxid));
    }
    delete result.bitcoinFee;
    delete result.estimatedBitcoinFee;
    Object.assign(result, getBitcoinReleaseFees(releases));
  }
  if (outboundId) {
    const outbound = await db.crosschainOutboundTransfersTable.get(outboundId);
    if (outbound) {
      if (outbound.targetBlockHash) addEthereum(outbound.targetTxHash);
      else if (outbound.targetTxHash) addLink('Ethereum', getEthereumTransactionExplorerUrl(outbound.targetTxHash));
      const saved = await db.transactionsTable.fetchAll();
      for (const transaction of saved)
        if (
          transaction.id === outbound.argonRequestTransactionId ||
          transaction.id === outbound.mintingAuthorizationTransactionId
        )
          if (!transactions.some(record => record.id === transaction.id)) transactions.push(transaction);
    }
  }
  for (const transaction of transactions) {
    if (
      'activityType' in activity &&
      activity.observedTransactions?.length &&
      transaction !== activity.observedTransaction
    )
      continue;
    if (transaction.blockHash && transaction.blockHeight !== undefined && transaction.blockExtrinsicIndex !== undefined)
      addLink(
        'Argon',
        `https://argon.statescan.io/#/extrinsics/${transaction.blockHeight}-${transaction.blockExtrinsicIndex}`,
      );
  }

  if ('progress' in activity) {
    const knownFees = new Map(
      transactions
        .filter(record => record.txFeePlusTip !== undefined)
        .map(record => [`${record.blockHash}:${record.blockExtrinsicIndex}`, record.txFeePlusTip!]),
    );
    if (knownFees.size) result.argonFeeTotal = [...knownFees.values()].reduce((sum, fee) => sum + fee, 0n);
  }
  const savedEvents = transactions.flatMap(transaction =>
    transaction.blockExtrinsicEventsJson.flatMap(value => (value.event ? [value.event as HistoricalEvent] : [])),
  );
  const hasSettlement = savedEvents.some(
    event =>
      event.section === 'crosschainTransfer' &&
      (event.method === 'TransferToArgonSettled' || event.method === 'TransferToArgonFromSwapSettled'),
  );
  const hasArgonFee =
    transactions.some(transaction => transaction.txFeePlusTip !== undefined) ||
    savedEvents.some(event => event.section === 'transactionPayment' && event.method === 'TransactionFeePaid');
  let events = savedEvents;
  if (
    'activityType' in activity &&
    activity.transfer?.transferType === 'ethereum' &&
    activity.blockHash &&
    activity.blockNumber !== undefined &&
    activity.extrinsicIndex !== null &&
    (!hasSettlement || !hasArgonFee)
  ) {
    try {
      const snapshot = await blockWatch.getEventsWithSpec({
        blockHash: activity.blockHash,
        blockNumber: activity.blockNumber,
      });
      events = snapshot.events
        .filter(record => record.phase.type === 'ApplyExtrinsic' && record.phase.value === activity.extrinsicIndex)
        .map(record => record.event);
    } catch {
      result.errors.push('Argon transaction details could not be loaded.');
    }
  }
  const settlements = events.filter(
    event =>
      event.section === 'crosschainTransfer' &&
      (event.method === 'TransferToArgonSettled' || event.method === 'TransferToArgonFromSwapSettled'),
  );
  if (events.length) result.argonFeeIsShared = settlements.length > 1;
  for (const event of events)
    if (event.section === 'transactionPayment' && event.method === 'TransactionFeePaid') result.argonFee = event.data;
  if (settlements.length && 'activityType' in activity) {
    const [inboundRecords, purchases] = await Promise.all([
      db.crosschainInboundTransfersTable.fetchAll(),
      db.stabilizerBuysTable.fetchAll(activity.walletAddress),
    ]);
    const gatewayActivityNonce =
      activity.inboundTransfer?.gatewayActivityNonce ?? activity.transfer?.gatewayActivityNonce;
    for (const event of settlements) {
      if (
        event.section !== 'crosschainTransfer' ||
        (event.method !== 'TransferToArgonSettled' && event.method !== 'TransferToArgonFromSwapSettled')
      )
        continue;
      const { sourceChain, transfer } = event.data;
      if (sourceChain.type !== 'Ethereum') continue;
      if (gatewayActivityNonce !== undefined) {
        if (transfer.gatewayActivityNonce !== gatewayActivityNonce) continue;
      } else if (settlements.length > 1) {
        // An old aggregate receipt does not identify one of several source transactions.
        continue;
      }
      if (
        transfer.to !== activity.walletAddress ||
        (activity.currency && (transfer.asset.type === 'Argon' ? 'argon' : 'argonot') !== activity.currency)
      )
        continue;
      if (event.method === 'TransferToArgonFromSwapSettled') {
        const purchase = purchases.buys.find(
          buy => buy.gatewayTransferId === `Ethereum:${transfer.gatewayActivityNonce}`,
        );
        if (purchase?.ethereumTxHash) {
          addEthereum(purchase.ethereumTxHash);
          if (purchase.ethereumFeeWei !== undefined)
            result.ethereumFees.set(purchase.ethereumTxHash, purchase.ethereumFeeWei);
        }
        if (purchase?.usdcApprovalTxHash) {
          addEthereum(purchase.usdcApprovalTxHash);
          if (purchase.usdcApprovalFeeWei !== undefined)
            result.ethereumFees.set(purchase.usdcApprovalTxHash, purchase.usdcApprovalFeeWei);
        }
      } else {
        const inbound = inboundRecords.find(
          record =>
            record.sourceChain === 'Ethereum' &&
            record.gatewayActivityNonce === transfer.gatewayActivityNonce &&
            record.argonDestinationAddress === transfer.to &&
            record.token === (transfer.asset.type === 'Argon' ? MoveToken.ARGN : MoveToken.ARGNOT),
        );
        addEthereum(inbound?.sourceTxHash);
      }
    }
    if (!ethereumHashes.size) result.errors.push('The Ethereum source transaction is unavailable for this credit.');
  }
  const missingReceipts = [...ethereumHashes].filter(hash => !result.ethereumFees.has(hash));
  if (missingReceipts.length && !ethereumClient)
    result.errors.push('Connect an Ethereum RPC to load Ethereum network fees.');
  if (ethereumClient) {
    const receipts = await Promise.allSettled(
      missingReceipts.map(hash => ethereumClient.publicClient.getTransactionReceipt({ hash })),
    );
    for (const [index, receipt] of receipts.entries()) {
      if (receipt.status === 'fulfilled')
        result.ethereumFees.set(missingReceipts[index], getEthereumReceiptFeeWei(receipt.value));
      else result.errors.push('An Ethereum transaction fee could not be loaded.');
    }
  }
  return result;
}

export interface ITransactionReceiptChange {
  key: string;
  token: MoveToken | UnitOfMeasurement.ETH;
  label?: string;
  amount?: bigint;
  source?: 'requested' | 'quoted';
  unavailable?: boolean;
  details: { label: string; amount: bigint }[];
  separateFee?: bigint;
  feeLabel?: string;
}

/** Same receipt rows used by the tx-history view, without account-value accounting. */
export function getTransactionReceiptChanges(
  activity: TransactionActivity,
  details: ReturnType<typeof decodeWalletActivity>,
  network?: ITransactionNetworkDetails,
): ITransactionReceiptChange[] {
  if ('activityType' in activity && activity.miningAuction) {
    const auction = activity.miningAuction;
    const changes: ITransactionReceiptChange[] = [];
    if (auction.seatCountWon) {
      changes.push({
        key: MoveToken.ARGN,
        token: MoveToken.ARGN,
        label: 'Average winning bid per seat',
        amount: auction.microgonsBidPerSeat,
        details: [],
      });
    }
    changes.push({
      key: 'argon-fee',
      token: MoveToken.ARGN,
      label: 'Recorded Argon fees',
      amount: -auction.transactionFeesTotal,
      details: [],
    });
    return changes;
  }
  const changes = new Map<string, ITransactionReceiptChange>();
  const collections = 'activityType' in activity ? activity.collections : undefined;
  if (collections?.length) {
    for (const collection of collections) {
      for (const category of collectCategories) {
        const token = category === 'miningMicronots' ? MoveToken.ARGNOT : MoveToken.ARGN;
        const amount = collection.amounts[category];
        if (amount) {
          const change = changes.get(token) ?? { key: token, token, details: [] };
          change.details.push({ label: collectionLabels[category], amount });
          changes.set(token, change);
        }
        const withheld = collection.withheld?.[category];
        if (withheld) {
          const key = `withheld:${category}`;
          const change = changes.get(key) ?? {
            key,
            token,
            label: `${collectionLabels[category]} withheld`,
            amount: 0n,
            details: [],
          };
          change.amount = (change.amount ?? 0n) + withheld;
          changes.set(key, change);
        }
      }
    }
  } else {
    for (const [token, amount] of Object.entries(details.amounts)) {
      if (amount === undefined) continue;
      changes.set(token, {
        key: token,
        token: token as MoveToken,
        label: details.amountLabel,
        amount,
        source: details.amountsAreRequested ? 'requested' : undefined,
        details: [],
      });
    }
  }
  for (const row of details.receiptChanges ?? []) changes.set(row.key, { ...row });
  const records: (ITransactionRecord | IObservedTransactionRecord)[] = [];
  if ('activityType' in activity) {
    const candidates = [...(activity.transactions ?? []), ...(activity.observedTransactions ?? [])];
    if (activity.transaction) candidates.push(activity.transaction);
    if (activity.observedTransaction) candidates.push(activity.observedTransaction);
    const executions = new Set<string>();
    for (const record of candidates) {
      const identity =
        record.blockHash && record.blockExtrinsicIndex !== undefined
          ? `${record.blockHash}:${record.blockExtrinsicIndex}`
          : record.extrinsicHash;
      if (executions.has(identity)) continue;
      executions.add(identity);
      records.push(record);
    }
  }
  if ('activityType' in activity && (activity.inboundTransfer || activity.outboundTransfer)) {
    for (const record of records) {
      for (const row of readRecordedTransactionFacts(record, [activity.walletAddress]).receiptChanges) {
        const copy = { ...row };
        if (
          activity.outboundTransfer?.status === CrosschainOutboundTransferStatus.TransferReturnedToArgon &&
          copy.key.endsWith(':authority-tip')
        ) {
          copy.label = 'Original minting-authority tip reserved';
        }
        changes.set(copy.key, copy);
      }
    }
  }
  const nativeFees = new Map<string, bigint>();
  for (const record of records) {
    const event = readRecordedEvents(record).find(
      event => event.section === 'transactionPayment' && event.method === 'TransactionFeePaid',
    );
    let fee = record.txFeePlusTip;
    if (event?.section === 'transactionPayment' && event.method === 'TransactionFeePaid') fee = event.data.actualFee;
    if (fee === undefined) continue;
    const key =
      record.blockHash && record.blockExtrinsicIndex !== undefined
        ? `${record.blockHash}:${record.blockExtrinsicIndex}`
        : record.extrinsicHash;
    nativeFees.set(key, fee);
  }
  let argonFee = network?.argonFeeTotal ?? network?.argonFee?.actualFee;
  if (nativeFees.size) argonFee = [...nativeFees.values()].reduce((sum, fee) => sum + fee, 0n);
  if ('activityType' in activity && activity.bitcoinReleases?.length) {
    const releases = [...new Map(activity.bitcoinReleases.map(release => [release.id, release])).values()];
    if (argonFee === undefined && releases.length === 1) argonFee = releases[0].argonTxFeeMicrogons;
    if (
      argonFee === undefined &&
      releases.length > 1 &&
      releases.some(release => release.argonTxFeeMicrogons !== undefined)
    ) {
      changes.set('argon-request-fees', {
        key: 'argon-request-fees',
        token: MoveToken.ARGN,
        label: 'Argon request fee total',
        unavailable: true,
        details: [],
      });
    }
    const compensation = releases.reduce((sum, release) => sum + (release.compensationMicrogons ?? 0n), 0n);
    if (compensation)
      changes.set('compensation', {
        key: 'compensation',
        token: MoveToken.ARGN,
        label: 'Recorded compensation',
        amount: compensation,
        details: [],
      });
  }
  if (argonFee !== undefined) {
    const change = changes.get(MoveToken.ARGN) ?? { key: MoveToken.ARGN, token: MoveToken.ARGN, details: [] };
    change.separateFee = argonFee;
    change.feeLabel = network?.argonFeeIsShared ? 'Argon fee (shared)' : 'Argon fee';
    if (records.length > 1) change.feeLabel = nativeFees.size === records.length ? 'Argon fees' : 'Recorded Argon fees';
    changes.set(MoveToken.ARGN, change);
  }
  for (const [hash, fee] of network?.ethereumFees ?? [])
    changes.set(hash, {
      key: hash,
      token: UnitOfMeasurement.ETH,
      details: [],
      separateFee: fee,
      feeLabel: network?.argonFeeIsShared ? 'Related Ethereum fee' : 'Ethereum fee',
    });
  if (network?.bitcoinFee !== undefined) {
    const change = changes.get(MoveToken.BTC) ?? { key: MoveToken.BTC, token: MoveToken.BTC, details: [] };
    change.separateFee = network.bitcoinFee;
    change.feeLabel = 'Bitcoin fee';
    changes.set(MoveToken.BTC, change);
  }
  if (network?.estimatedBitcoinFee !== undefined) {
    changes.set('estimated-bitcoin-fee', {
      key: 'estimated-bitcoin-fee',
      token: MoveToken.BTC,
      separateFee: network.estimatedBitcoinFee,
      feeLabel: 'Bitcoin fee',
      source: 'quoted',
      details: [],
    });
  }
  return [...changes.values()];
}

function isCollectionActivity(activity: TransactionActivity): boolean {
  if (!('activityType' in activity)) return false;
  if (activity.collections?.length) return true;

  const transaction = activity.transaction;
  if (
    transaction?.extrinsicType === ExtrinsicType.EarningsCollect ||
    transaction?.extrinsicType === ExtrinsicType.AccountCommitmentCollect
  ) {
    return true;
  }
  if (transaction?.extrinsicType !== ExtrinsicType.VaultCollect) return false;
  return (transaction.metadataJson as IVaultCollectMetadata).actionType === 'collectRevenue';
}

function getTransactionCategory(type: ExtrinsicType): string {
  if (type === ExtrinsicType.EarningsCollect || type === ExtrinsicType.VaultCollect) return 'earnings';
  if (type === ExtrinsicType.Transfer || type.startsWith('CrosschainTransfer')) return 'transfer';
  if (type.startsWith('Bitcoin')) return 'liquidity';
  if (type.startsWith('Treasury') || type === ExtrinsicType.StabilizerBuyBid) return 'purchase';
  return 'account';
}

function getTransactionTitle(
  transaction: ITransactionRecord,
  completed = transaction.isFinalized && !getTransactionRecordFailureMessage(transaction),
): string {
  if (transaction.extrinsicType === ExtrinsicType.MiningBidProxySetup) {
    const metadata = transaction.metadataJson as MiningBidProxySetupMetadata;
    if (metadata.phase === 'register') return completed ? 'Mining fee wallet registered' : 'Register mining fee wallet';
    if (metadata.phase === 'fund') return completed ? 'Mining fees funded' : 'Fund mining fees';
  }
  const titles = transactionTitles[transaction.extrinsicType];
  if (titles) return titles[completed ? 1 : 0];
  const descriptions = describeHistoryCall(transaction.extrinsicMethodJson);
  return descriptions.join(' · ') || transaction.extrinsicType;
}

const transactionAmountLabels: Partial<Record<ExtrinsicType, string>> = {
  [ExtrinsicType.TreasuryBuyBonds]: 'Bond amount',
  [ExtrinsicType.TreasuryBuyArgonotBonds]: 'Stake amount',
  [ExtrinsicType.TreasuryReleaseBondLot]: 'Bond amount',
  [ExtrinsicType.Transfer]: 'Transfer amount',
  [ExtrinsicType.CrosschainTransferTransferOut]: 'Transfer amount',
  [ExtrinsicType.CrosschainTransferProve]: 'Transfer amount',
  [ExtrinsicType.EarningsCollect]: 'Collected earnings',
  [ExtrinsicType.AccountCommitmentCollect]: 'Collected earnings',
  [ExtrinsicType.VaultCollect]: 'Collected earnings',
  [ExtrinsicType.VaultCreate]: 'Vault capital',
  [ExtrinsicType.VaultInitialAllocate]: 'Vault capital',
  [ExtrinsicType.VaultIncreaseAllocation]: 'Capital change',
  [ExtrinsicType.VaultSetCommittedArgonots]: 'Committed ARGNOT',
  [ExtrinsicType.BitcoinLiquidClose]: 'Redemption amount',
  [ExtrinsicType.BitcoinRequestRenewal]: 'Backing repaid',
  [ExtrinsicType.AccountCommitmentRequestWithdrawable]: 'Funds reserved',
  [ExtrinsicType.AccountCommitmentCommitWithdrawable]: 'Funds recommitted',
  [ExtrinsicType.AccountCommitmentSet]: 'Funds reserved',
  [ExtrinsicType.CrosschainTransferAuthorize]: 'Collateral committed',
  [ExtrinsicType.CrosschainTransferRegisterMintingAuthority]: 'Collateral committed',
};

const transactionTitles: Partial<Record<ExtrinsicType, readonly [action: string, completed: string]>> = {
  [ExtrinsicType.BitcoinRequestRenewal]: ['Renew Bitcoin lock', 'Bitcoin lock renewed'],
  [ExtrinsicType.AccountCommitmentSet]: ['Update account commitment', 'Account commitment updated'],
  [ExtrinsicType.AccountCommitmentCollect]: ['Collect earnings', 'Collected earnings'],
  [ExtrinsicType.AccountSecurityLinkFeeWallets]: ['Link fee wallets', 'Fee wallets linked'],
  [ExtrinsicType.AccountCommitmentRequestWithdrawable]: ['Request withdrawable funds', 'Withdrawable funds requested'],
  [ExtrinsicType.AccountCommitmentCommitWithdrawable]: ['Commit withdrawable funds', 'Withdrawable funds committed'],
  [ExtrinsicType.Transfer]: ['Transfer', 'Transferred'],
  [ExtrinsicType.StabilizerBuyBid]: ['Place Stabilizer Buy bid', 'Stabilizer Buy bid placed'],
  [ExtrinsicType.BitcoinOrphanedUtxoUseAsFunding]: [
    'Use unattached Bitcoin as funding',
    'Unattached Bitcoin added as funding',
  ],
  [ExtrinsicType.CrosschainTransferProve]: ['Receive from Ethereum', 'Received from Ethereum'],
  [ExtrinsicType.CrosschainTransferTransferOut]: ['Send to Ethereum', 'Sent to Ethereum'],
  [ExtrinsicType.BitcoinLiquidCreate]: ['Create Bitcoin Liquid', 'Bitcoin Liquid opened'],
  [ExtrinsicType.BitcoinLiquidClose]: ['Close Bitcoin Liquid', 'Bitcoin Liquid closed'],
  [ExtrinsicType.BitcoinRequestLock]: ['Create cosigner guarantee', 'Cosigner guarantee created'],
  [ExtrinsicType.BitcoinRequestRelease]: ['Send to Bitcoin', 'Bitcoin release requested'],
  [ExtrinsicType.BitcoinOrphanedUtxoRelease]: ['Return unattached Bitcoin', 'Unattached Bitcoin returned'],
  [ExtrinsicType.BitcoinResecuritize]: ['Update Bitcoin securitization', 'Bitcoin securitization updated'],
  [ExtrinsicType.BitcoinRatchet]: ['Ratchet Bitcoin', 'Bitcoin ratcheted'],
  [ExtrinsicType.VaultCreate]: ['Create Vault', 'Vault created'],
  [ExtrinsicType.VaultInitialAllocate]: ['Fund Vault', 'Vault funded'],
  [ExtrinsicType.VaultIncreaseAllocation]: ['Update Vault capital', 'Vault capital updated'],
  [ExtrinsicType.EarningsCollect]: ['Collect earnings', 'Collected Earnings'],
  [ExtrinsicType.VaultCollect]: ['Collect Vault revenue', 'Collected Vault earnings'],
  [ExtrinsicType.VaultModifySettings]: ['Update Vault settings', 'Vault settings updated'],
  [ExtrinsicType.VaultSetCommittedArgonots]: ['Update Vault ARGNOT commitment', 'Vault ARGNOT commitment updated'],
  [ExtrinsicType.VaultSetFlexibleAssets]: ['Update Vault flexible-assets', 'Vault flexible-assets updated'],
  [ExtrinsicType.VaultSetBitcoinLockDelegate]: [
    'Configure Vault background signer',
    'Vault background signer configured',
  ],
  [ExtrinsicType.VaultTopUpBitcoinLockDelegate]: ['Fund Vault background signer', 'Vault background signer funded'],
  [ExtrinsicType.VaultCosignBitcoinRelease]: ['Cosign Bitcoin release', 'Bitcoin release cosigned'],
  [ExtrinsicType.VaultCosignOrphanedUtxoRelease]: [
    'Cosign unattached Bitcoin return',
    'Unattached Bitcoin return cosigned',
  ],
  [ExtrinsicType.TreasuryBuyBonds]: ['Create bond', 'Bond created'],
  [ExtrinsicType.TreasuryBuyArgonotBonds]: ['Stake ARGNOT', 'ARGNOT staked'],
  [ExtrinsicType.TreasuryReleaseBondLot]: ['Schedule bond release', 'Bond release scheduled'],
  [ExtrinsicType.MiningBidProxySetup]: ['Set up mining', 'Mining set up'],
  [ExtrinsicType.OperationalRegister]: ['Register operational account', 'Operational account registered'],
  [ExtrinsicType.OperationalSetProfileName]: ['Update operational profile', 'Operational profile updated'],
  [ExtrinsicType.OperationalActivateAndClaim]: [
    'Activate certification and claim rewards',
    'Certification activated and rewards claimed',
  ],
  [ExtrinsicType.OperationalClaimRewards]: ['Claim certification rewards', 'Certification rewards claimed'],
  [ExtrinsicType.BootstrapPublishEndpoint]: ['Publish encrypted server address', 'Encrypted server address published'],
  [ExtrinsicType.BootstrapPublishRecovery]: ['Register server recovery', 'Server recovery registered'],
  [ExtrinsicType.CrosschainTransferApproveCouncil]: [
    'Sign Ethereum gateway approvals',
    'Ethereum gateway approvals signed',
  ],
  [ExtrinsicType.CrosschainTransferAuthorize]: ['Authorize Ethereum transfer', 'Ethereum transfer authorized'],
  [ExtrinsicType.CrosschainTransferRegisterMintingAuthority]: [
    'Register minting authority',
    'Minting authority registered',
  ],
};

function describeHistoryCall(call: ITransactionRecord['extrinsicMethodJson']): string[] {
  const titles: Record<string, string> = {
    'miningSlot.bid': 'Mining bid',
    'miningSlot.bidMax': 'Mining bid',
    'balances.transferKeepAlive': 'ARGN transfer',
    'balances.transferAllowDeath': 'ARGN transfer',
    'ownership.transferAllowDeath': 'ARGNOT transfer',
    'bitcoinLocks.ratchet': 'Bitcoin ratchet',
    'bitcoinFissions.ratchet': 'Bitcoin ratchet',
    'bitcoinLocks.resecuritize': 'Bitcoin securitization update',
    'bitcoinLocks.setAsBackfill': 'Bitcoin backfill update',
    'treasury.setBondLotAsBackfill': 'Bond backfill update',
    'bootstrap.setEndpoint': 'Encrypted server address update',
    'bootstrap.setRecoveryPayload': 'Server recovery update',
    'crosschainTransfer.proveGatewayActivity': 'Ethereum transfer',
    'operationalAccounts.register': 'Operational account registration',
    'treasury.buyArgonotBonds': 'ARGNOT staking',
    'treasury.buyBonds': 'Bond purchase',
    'treasuryPositions.collect': 'Earnings collection',
    'treasuryPositions.collectFor': 'Earnings collection',
    'vaults.setArgonotSecuritization': 'Vault ARGNOT commitment update',
    'bitcoinFissions.create': 'Bitcoin Liquid opened',
    'bitcoinFissions.close': 'Bitcoin Liquid closed',
    'bitcoinLocks.requestRelease': 'Bitcoin release requested',
    'bitcoinLocks.requestRollover': 'Bitcoin renewal requested',
    'accountCommitments.requestWithdrawableFunds': 'Withdrawal notice requested',
    'accountCommitments.commitWithdrawableFunds': 'Funds recommitted',
    'accountCommitments.setCommitment': 'Account commitment updated',
    'crosschainTransfer.collateralizeTransfer': 'Transfer collateral committed',
    'crosschainTransfer.transferOut': 'Argon → Ethereum',
  };
  return readHistoryCalls(call).map(entry => {
    const name = `${entry.section}.${entry.method}`;
    return titles[name] ?? name;
  });
}

/** Interpret recorded executions without changing a workflow or reconstructing balances. */
function readRecordedTransactionFacts(
  record: ITransactionRecord | IObservedTransactionRecord,
  accountAddresses: readonly string[],
) {
  const native = 'extrinsicType' in record ? record : undefined;
  const calls = readHistoryCalls(record.extrinsicMethodJson, record.accountAddress);
  const owned = new Set(accountAddresses.filter(Boolean));
  if (!owned.size && record.accountAddress) owned.add(record.accountAddress);
  const events = readRecordedEvents(record);
  const hasCollectionPayment = events.some(
    event => event.section === 'treasuryPositions' && event.method === 'Collected',
  );
  let requested: boolean;
  if ('extrinsicType' in record) requested = !record.isFinalized || !!getTransactionRecordFailureMessage(record);
  else requested = !!getObservedTransactionFailureMessage(record);
  const rows = new Map<string, ITransactionReceiptChange>();
  let amounts = native ? readTransactionAmounts(native) : readCallAmounts(calls, owned);
  let amountLabel = native ? (transactionAmountLabels[native.extrinsicType] ?? 'Amount') : 'Amount';
  if (!native) {
    if (calls.some(call => call.section === 'vaults')) amountLabel = 'Vault capital';
    else if (calls.some(call => call.section === 'treasury')) amountLabel = 'Bond amount';
    else if (calls.some(call => call.section === 'accountCommitments')) amountLabel = 'Funds reserved';
    else if (calls.some(call => call.section === 'crosschainTransfer' && call.method === 'collateralizeTransfer'))
      amountLabel = 'Collateral committed';
  }

  if (
    native?.extrinsicType === ExtrinsicType.VaultTopUpBitcoinLockDelegate ||
    native?.extrinsicType === ExtrinsicType.MiningBidProxySetup
  ) {
    if (!Object.keys(amounts).length) amounts = readCallAmounts(calls, owned);
    amountLabel = 'Funding amount';
  }
  if (native?.extrinsicType === ExtrinsicType.VaultCreate && !Object.keys(amounts).length) {
    amounts = readCallAmounts(calls, owned);
  }
  if (native?.extrinsicType === ExtrinsicType.VaultIncreaseAllocation) {
    const metadata = native.metadataJson as IVaultIncreaseAllocationMetadata;
    if (amounts.ARGN === undefined && metadata.securitizationMicrogons !== undefined)
      addQuantity(
        'capital-total',
        MoveToken.ARGN,
        'Vault capital',
        metadata.securitizationMicrogons,
        requested ? 'requested' : undefined,
      );
    if (amounts.ARGNOT === undefined && metadata.committedMicronots !== undefined)
      addQuantity(
        'commitment-total',
        MoveToken.ARGNOT,
        'Committed ARGNOT',
        metadata.committedMicronots,
        requested ? 'requested' : undefined,
      );
  }
  if (native?.extrinsicType === ExtrinsicType.BitcoinLiquidCreate) {
    const metadata = native.metadataJson as Partial<IBitcoinLiquidCreateMetadata>;
    if (metadata.fissions) {
      addQuantity(
        'liquidity',
        MoveToken.ARGN,
        'Liquidity promised',
        metadata.fissions.reduce((sum, fission) => sum + fission.liquidityPromised, 0n),
        requested ? 'requested' : undefined,
      );
      const fee =
        metadata.fissions.reduce((sum, fission) => sum + (fission.securityFee ?? 0n), 0n) +
        (metadata.resecuritizations ?? []).reduce((sum, replacement) => sum + replacement.bitcoin.securityFee, 0n);
      addFee('guarantee', fee, 'quoted');
    }
    amountLabel = 'Bitcoin committed';
  }
  if (native?.extrinsicType === ExtrinsicType.BitcoinRequestLock) {
    amountLabel = 'Bitcoin covered';
    const metadata = native.metadataJson as Partial<IBitcoinRequestLockMetadata>;
    if (metadata.bitcoin) {
      addQuantity(
        'coverage',
        MoveToken.BTC,
        'Bitcoin covered',
        metadata.bitcoin.satoshis,
        requested ? 'requested' : undefined,
      );
      if (metadata.bitcoin.lockedTargetPrice !== undefined)
        addQuantity(
          'guarantee-value',
          MoveToken.ARGN,
          'Guarantee coverage',
          (metadata.bitcoin.satoshis * metadata.bitcoin.lockedTargetPrice) / SATS_PER_BTC,
          requested ? 'requested' : undefined,
        );
      if (metadata.bitcoin.securityFee !== undefined) addFee('guarantee', metadata.bitcoin.securityFee, 'quoted');
    }
  }
  if (native?.extrinsicType === ExtrinsicType.BitcoinResecuritize) {
    const metadata = native.metadataJson as Partial<IBitcoinResecuritizationMetadata>;
    if (metadata.bitcoin) {
      addFee('guarantee', metadata.bitcoin.securityFee, 'quoted');
      addQuantity(
        'guarantee-value',
        MoveToken.ARGN,
        'Guarantee coverage',
        (metadata.bitcoin.securitizedSatoshis * metadata.bitcoin.microgonsAtTargetPerBtc) / SATS_PER_BTC,
        requested ? 'requested' : undefined,
      );
    }
    amountLabel = 'Bitcoin covered';
  }
  if (native?.extrinsicType === ExtrinsicType.BitcoinRatchet) {
    const metadata = native.metadataJson as Partial<IBitcoinLiquidRatchetMetadata>;
    const fees = [
      ...(metadata.guaranteePurchases ?? []).map(purchase => purchase.securityFee),
      ...(metadata.resecuritizations ?? []).map(replacement => replacement.bitcoin.securityFee),
    ];
    if (fees.length)
      addFee(
        'guarantee',
        fees.reduce((sum, fee) => sum + fee, 0n),
        'quoted',
      );
  }
  if (native?.extrinsicType === ExtrinsicType.BitcoinRequestRenewal) {
    const metadata = native.metadataJson as Partial<IBitcoinLockRenewMetadata>;
    if (metadata.bitcoinNetworkFee !== undefined)
      rows.set('bitcoin-renewal-fee', {
        key: 'bitcoin-renewal-fee',
        token: MoveToken.BTC,
        details: [],
        separateFee: metadata.bitcoinNetworkFee,
        feeLabel: 'Bitcoin fee',
        source: 'quoted',
      });
  }
  if (native?.extrinsicType === ExtrinsicType.AccountCommitmentCollect) {
    const metadata = native.metadataJson as SetAccountCommitmentMetadata;
    if (metadata.withdrawableArgons)
      addQuantity(
        'reserved-argon',
        MoveToken.ARGN,
        'Funds reserved',
        metadata.withdrawableArgons,
        requested ? 'requested' : undefined,
      );
    if (metadata.withdrawableArgonots)
      addQuantity(
        'reserved-argonot',
        MoveToken.ARGNOT,
        'Funds reserved',
        metadata.withdrawableArgonots,
        requested ? 'requested' : undefined,
      );
  }

  const finalAmounts: Partial<Record<MoveToken, bigint>> = {};
  const transfers: Partial<Record<MoveToken, bigint>> = {};
  const held: Partial<Record<MoveToken, bigint>> = {};
  const released: Partial<Record<MoveToken, bigint>> = {};
  const minted: Partial<Record<MoveToken, bigint>> = {};
  const burned: Partial<Record<MoveToken, bigint>> = {};
  const bondPurchases: Partial<Record<MoveToken, bigint>> = {};
  const bondReleaseNotices: Partial<Record<MoveToken, bigint>> = {};
  const bondReleases: Partial<Record<MoveToken, bigint>> = {};
  const renewalRepayments = new Map<number, bigint>();
  let finalLabel: string | undefined;
  let guaranteeFee: bigint | undefined;
  let mintedLiquidity = 0n;
  let burnedLiquidity = 0n;
  let ratcheted = false;
  let createdLiquidity = 0n;
  let createdFission = false;
  let ratchetedLiquidity = 0n;
  const coverageByLock = new Map<number, { satoshis: bigint; microgons?: bigint }>();

  for (const [index, event] of events.entries()) {
    if (event.section === 'vaults' && event.method === 'VaultCreated' && owned.has(event.data.operatorAccountId)) {
      const amount = event.data.securitization;
      if (amount !== undefined) finalAmounts.ARGN = (finalAmounts.ARGN ?? 0n) + amount;
      finalLabel = 'Vault capital';
    }
    if (
      event.section === 'vaults' &&
      event.method === 'ArgonotSecuritizationSet' &&
      owned.has(event.data.operatorAccountId)
    ) {
      if (
        !native ||
        native.extrinsicType === ExtrinsicType.VaultCreate ||
        native.extrinsicType === ExtrinsicType.VaultSetCommittedArgonots
      ) {
        finalAmounts.ARGNOT = event.data.amount;
        finalLabel = 'Vault capital';
      }
    }
    if (
      !native &&
      event.section === 'vaults' &&
      event.method === 'VaultModified' &&
      event.data.securitization !== undefined &&
      calls.some(
        call =>
          call.section === 'vaults' &&
          !!call.fundingAccount &&
          owned.has(call.fundingAccount) &&
          Number(String(call.args?.vault_id).replaceAll(',', '')) === event.data.vaultId,
      )
    ) {
      finalAmounts.ARGN = event.data.securitization;
      finalLabel = 'Vault capital';
    }
    if (event.section === 'bitcoinFissions' && owned.has(event.data.accountId)) {
      if (event.method === 'FissionCreated') {
        finalAmounts.BTC = (finalAmounts.BTC ?? 0n) + event.data.satoshis;
        finalLabel = 'Bitcoin committed';
        createdLiquidity += event.data.liquidityPromised;
        createdFission = true;
        guaranteeFee = (guaranteeFee ?? 0n) + readBitcoinGuaranteeFee(events, index, event.data.accountId);
      } else if (event.method === 'FissionRatcheted') {
        mintedLiquidity += event.data.amountMinted;
        burnedLiquidity += event.data.amountBurned;
        ratchetedLiquidity += event.data.liquidityPromised;
        ratcheted = true;
        guaranteeFee = (guaranteeFee ?? 0n) + readBitcoinGuaranteeFee(events, index, event.data.accountId);
      } else if (event.method === 'FissionClosed' || event.method === 'FissionRepaid') {
        finalAmounts.ARGN = (finalAmounts.ARGN ?? 0n) + event.data.redemptionAmount;
        finalLabel =
          native?.extrinsicType === ExtrinsicType.BitcoinRequestRenewal ? 'Backing repaid' : 'Redemption amount';
      }
    }
    if (event.section === 'bitcoinLocks') {
      const owner = 'accountId' in event.data ? event.data.accountId : undefined;
      if (
        owner &&
        owned.has(owner) &&
        ['BitcoinLockCreated', 'BitcoinLockResecuritized', 'BitcoinLockGuaranteeSet'].includes(event.method)
      ) {
        guaranteeFee = (guaranteeFee ?? 0n) + readBitcoinGuaranteeFee(events, index, owner);
        if ('securitizationBasis' in event.data && event.data.securitizationBasis && event.data.lockId !== undefined) {
          coverageByLock.set(event.data.lockId, {
            satoshis: event.data.securitizationBasis.satoshis,
            microgons:
              (event.data.securitizationBasis.satoshis * event.data.securitizationBasis.microgonsAtTargetPerBtc) /
              SATS_PER_BTC,
          });
        } else if ('satoshis' in event.data && event.data.satoshis !== undefined) {
          const lockId = event.data.lockId ?? event.data.utxoId;
          if (lockId !== undefined) coverageByLock.set(lockId, { satoshis: event.data.satoshis });
        }
      }
      if (
        event.method === 'BitcoinLockRolloverRequested' &&
        calls.some(
          call =>
            call.section === 'bitcoinLocks' &&
            call.method === 'requestRollover' &&
            !!call.fundingAccount &&
            owned.has(call.fundingAccount) &&
            Number(String(call.args?.lock_id).replaceAll(',', '')) === event.data.lockId,
        ) &&
        event.data.redemptionAmount !== undefined
      ) {
        renewalRepayments.set(event.data.lockId, event.data.redemptionAmount);
      }
    }
    if (
      event.section === 'treasury' &&
      ['BondLotPurchased', 'BondLotReleaseScheduled', 'BondLotReleased'].includes(event.method)
    ) {
      if (
        (event.method === 'BondLotPurchased' ||
          event.method === 'BondLotReleaseScheduled' ||
          event.method === 'BondLotReleased') &&
        owned.has(event.data.accountId)
      ) {
        const token = event.data.programId?.type === 'Argonot' ? MoveToken.ARGNOT : MoveToken.ARGN;
        const amount =
          token === MoveToken.ARGNOT
            ? BigInt(event.data.bonds) * BigInt(MICRONOTS_PER_ARGONOT)
            : BondLot.bondsToMicrogons(event.data.bonds);
        if (event.method === 'BondLotPurchased') bondPurchases[token] = (bondPurchases[token] ?? 0n) + amount;
        else if (event.method === 'BondLotReleaseScheduled')
          bondReleaseNotices[token] = (bondReleaseNotices[token] ?? 0n) + amount;
        else bondReleases[token] = (bondReleases[token] ?? 0n) + amount;
      }
    }
    if (
      event.section === 'accountCommitments' &&
      (event.method === 'WithdrawableFundsReserved' || event.method === 'WithdrawableFundsCommitted') &&
      owned.has(event.data.account)
    ) {
      const token = event.data.asset.type === 'Argon' ? MoveToken.ARGN : MoveToken.ARGNOT;
      finalAmounts[token] = (finalAmounts[token] ?? 0n) + event.data.amount;
      finalLabel = event.method === 'WithdrawableFundsReserved' ? 'Funds reserved' : 'Funds recommitted';
    }
    if (event.section === 'crosschainTransfer') {
      if (
        event.method === 'TransferCollateralized' &&
        calls.some(
          call =>
            call.section === 'crosschainTransfer' &&
            call.method === 'collateralizeTransfer' &&
            call.args?.transfer_id === event.data.transferId &&
            !!call.fundingAccount &&
            owned.has(call.fundingAccount),
        )
      ) {
        finalAmounts.ARGN = (finalAmounts.ARGN ?? 0n) + event.data.microgonCollateral;
        finalAmounts.ARGNOT = (finalAmounts.ARGNOT ?? 0n) + event.data.micronotCollateral;
        finalLabel = 'Collateral committed';
      }
      if (event.method === 'TransferOutStarted' && owned.has(event.data.accountId)) {
        const token = event.data.asset.type === 'Argon' ? MoveToken.ARGN : MoveToken.ARGNOT;
        finalAmounts[token] = (finalAmounts[token] ?? 0n) + event.data.amount;
        finalLabel = 'Transfer amount';
        addQuantity('authority-tip', token, 'Minting-authority tip reserved', event.data.mintingAuthorityTip);
      }
    }
    if (event.section === 'balances' || event.section === 'ownership') {
      const token = event.section === 'balances' ? MoveToken.ARGN : MoveToken.ARGNOT;
      if (event.method === 'Transfer' && (owned.has(event.data.from) || owned.has(event.data.to))) {
        transfers[token] = (transfers[token] ?? 0n) + event.data.amount;
      } else if (event.method === 'TransferOnHold' && (owned.has(event.data.source) || owned.has(event.data.dest))) {
        transfers[token] = (transfers[token] ?? 0n) + event.data.amount;
      } else if (event.method === 'TransferAndHold' && (owned.has(event.data.source) || owned.has(event.data.dest))) {
        // Guarantee payments have a separate net-fee interpretation below.
        if (event.data.reason.type !== 'Vaults') transfers[token] = (transfers[token] ?? 0n) + event.data.transferred;
      } else if ((event.method === 'Held' || event.method === 'Reserved') && owned.has(event.data.who)) {
        // Mining offers have their own verified ceiling and auction-result presentation.
        if (!calls.some(call => call.section === 'miningSlot')) held[token] = (held[token] ?? 0n) + event.data.amount;
      } else if ((event.method === 'Released' || event.method === 'Unreserved') && owned.has(event.data.who)) {
        released[token] = (released[token] ?? 0n) + event.data.amount;
      } else if (event.method === 'Minted' && owned.has(event.data.who)) {
        minted[token] = (minted[token] ?? 0n) + event.data.amount;
      } else if ((event.method === 'Burned' || event.method === 'BurnedHeld') && owned.has(event.data.who)) {
        burned[token] = (burned[token] ?? 0n) + event.data.amount;
      }
    }
  }
  if (Object.keys(bondPurchases).length) {
    Object.assign(finalAmounts, bondPurchases);
    finalLabel = bondPurchases.ARGN === undefined ? 'Stake amount' : 'Bond amount';
  } else if (Object.keys(bondReleaseNotices).length) {
    Object.assign(finalAmounts, bondReleaseNotices);
    finalLabel = 'Release scheduled';
  } else if (Object.keys(bondReleases).length) {
    Object.assign(finalAmounts, bondReleases);
    finalLabel = 'Released amount';
  }
  if (Object.keys(bondPurchases).length) {
    for (const [token, amount] of Object.entries(bondReleaseNotices))
      addQuantity(`bond-release-notice:${token}`, token as MoveToken, 'Previous lot release scheduled', amount);
    for (const [token, amount] of Object.entries(bondReleases))
      addQuantity(`bond-released:${token}`, token as MoveToken, 'Previous lot released', amount);
  }
  if (renewalRepayments.size) {
    // Each request total already includes its individual FissionRepaid events.
    finalAmounts.ARGN = [...renewalRepayments.values()].reduce((sum, amount) => sum + amount, 0n);
    finalLabel = 'Backing repaid';
  }
  if (createdFission) addQuantity('liquidity', MoveToken.ARGN, 'Liquidity promised', createdLiquidity);
  if (coverageByLock.size) {
    const coverage = [...coverageByLock.values()];
    const satoshis = coverage.reduce((sum, value) => sum + value.satoshis, 0n);
    if (
      native?.extrinsicType === ExtrinsicType.BitcoinResecuritize ||
      native?.extrinsicType === ExtrinsicType.BitcoinRequestLock
    ) {
      finalAmounts.BTC = satoshis;
      finalLabel = 'Bitcoin covered';
    }
    if (native?.extrinsicType !== ExtrinsicType.BitcoinResecuritize)
      addQuantity('coverage', MoveToken.BTC, 'Bitcoin covered', satoshis);
    if (coverage.every(value => value.microgons !== undefined))
      addQuantity(
        'guarantee-value',
        MoveToken.ARGN,
        'Guarantee coverage',
        coverage.reduce((sum, value) => sum + value.microgons!, 0n),
      );
  }
  if (ratcheted) {
    finalAmounts.ARGN = mintedLiquidity - burnedLiquidity;
    finalLabel = 'Net liquidity change';
    if (mintedLiquidity) addQuantity('ratchet-mint', MoveToken.ARGN, 'Liquidity to mint', mintedLiquidity);
    if (burnedLiquidity) addQuantity('ratchet-burn', MoveToken.ARGN, 'ARGN redeemed', burnedLiquidity);
    addQuantity('liquidity', MoveToken.ARGN, 'Resulting liquidity promised', ratchetedLiquidity);
  }
  if (guaranteeFee !== undefined) addFee('guarantee', guaranteeFee);
  let hasRecordedAmount = false;
  if (Object.keys(finalAmounts).length) {
    amounts = finalAmounts;
    amountLabel = finalLabel ?? amountLabel;
    hasRecordedAmount = true;
  } else if (
    Object.keys(transfers).length &&
    guaranteeFee === undefined &&
    (!native ||
      [ExtrinsicType.Transfer, ExtrinsicType.VaultTopUpBitcoinLockDelegate, ExtrinsicType.MiningBidProxySetup].includes(
        native.extrinsicType,
      ))
  ) {
    amounts = transfers;
    if (!native) amountLabel = 'Transfer amount';
    hasRecordedAmount = true;
  } else if (!native && guaranteeFee === undefined && Object.keys(held).length) {
    amounts = held;
    if (!native) amountLabel = 'Funds held';
    hasRecordedAmount = true;
  } else if (
    (!native ||
      native.extrinsicType === ExtrinsicType.OperationalActivateAndClaim ||
      native.extrinsicType === ExtrinsicType.OperationalClaimRewards) &&
    Object.keys(minted).length &&
    !hasCollectionPayment
  ) {
    amounts = minted;
    amountLabel = 'Minted into wallet';
    hasRecordedAmount = true;
  } else if (!native && Object.keys(burned).length) {
    amounts = burned;
    amountLabel = 'Amount burned';
    hasRecordedAmount = true;
  }
  if (
    amounts !== burned &&
    !ratcheted &&
    !events.some(
      event =>
        event.section === 'bitcoinFissions' && (event.method === 'FissionClosed' || event.method === 'FissionRepaid'),
    )
  ) {
    for (const [token, amount] of Object.entries(burned))
      addQuantity(`burned:${token}`, token as MoveToken, 'Amount burned', amount);
  }
  if (!native && amounts !== held && (!Object.keys(finalAmounts).length || finalLabel === 'Vault capital')) {
    for (const [token, amount] of Object.entries(held))
      addQuantity(`held:${token}`, token as MoveToken, 'Funds held', amount);
  }
  if (amounts !== minted && !hasCollectionPayment) {
    for (const [token, amount] of Object.entries(minted))
      addQuantity(`minted:${token}`, token as MoveToken, 'Minted into wallet', amount);
  }
  if (!native && (!Object.keys(finalAmounts).length || finalLabel === 'Vault capital')) {
    for (const [token, amount] of Object.entries(released))
      addQuantity(`released:${token}`, token as MoveToken, 'Funds released', amount);
  }
  const amountsAreRequested = requested && !hasRecordedAmount;
  return {
    amounts,
    amountLabel,
    amountsAreRequested,
    receiptChanges: [...rows.values()].map(row => ({ ...row, key: `${record.extrinsicHash}:${row.key}` })),
  };

  function addQuantity(
    key: string,
    token: MoveToken,
    label: string,
    amount: bigint,
    source?: ITransactionReceiptChange['source'],
  ): void {
    rows.set(key, { key, token, label, amount, source, details: [] });
  }
  function addFee(key: string, fee: bigint, source?: ITransactionReceiptChange['source']): void {
    rows.set(key, { key, token: MoveToken.ARGN, separateFee: fee, feeLabel: 'Guarantee fee', source, details: [] });
  }
}

function readRecordedEvents(record: ITransactionRecord | IObservedTransactionRecord): HistoricalEvent[] {
  const entries = (record.blockExtrinsicEventsJson ?? []) as readonly ({ event: HistoricalEvent } | { raw: string })[];
  return entries.flatMap(entry => ('event' in entry ? [entry.event] : []));
}

/** Saved toHuman() integers are grouped; convert only arguments of recognized monetary calls. */
function readCallAmounts(
  calls: ReturnType<typeof readHistoryCalls>,
  owned: ReadonlySet<string>,
): Partial<Record<MoveToken, bigint>> {
  const amounts: Partial<Record<MoveToken, bigint>> = {};
  for (const call of calls) {
    if (call.fundingAccount && !owned.has(call.fundingAccount)) continue;
    const args = call.args ?? {};
    const values: Partial<Record<MoveToken, unknown>> = {};
    let wholeBonds = false;
    if (
      (call.section === 'balances' || call.section === 'ownership') &&
      ['transferKeepAlive', 'transferAllowDeath'].includes(call.method)
    ) {
      const token = call.section === 'balances' ? MoveToken.ARGN : MoveToken.ARGNOT;
      values[token] = args.value;
    } else if (call.section === 'treasury' && ['buyBonds', 'buyArgonotBonds'].includes(call.method)) {
      const token = call.method === 'buyArgonotBonds' ? MoveToken.ARGNOT : MoveToken.ARGN;
      values[token] = args.bonds;
      wholeBonds = true;
    } else if (
      call.section === 'accountCommitments' &&
      ['requestWithdrawableFunds', 'commitWithdrawableFunds'].includes(call.method)
    ) {
      const token = args.asset === 'Argonot' ? MoveToken.ARGNOT : MoveToken.ARGN;
      values[token] = args.amount;
    } else if (call.section === 'accountCommitments' && call.method === 'setCommitment') {
      values.ARGN = args.withdrawable_argons;
      values.ARGNOT = args.withdrawable_argonots;
    } else if (call.section === 'vaults' && call.method === 'create') {
      values.ARGN = (args.vault_config as { securitization?: unknown })?.securitization;
    } else if (call.section === 'vaults' && call.method === 'setArgonotSecuritization') {
      values.ARGNOT = args.amount;
    } else if (call.section === 'vaults' && call.method === 'modifyFunding') {
      values.ARGN = args.securitization;
    } else if (call.section === 'crosschainTransfer' && call.method === 'collateralizeTransfer') {
      values.ARGN = args.microgon_collateral;
      values.ARGNOT = args.micronot_collateral;
    }
    for (const token of Object.values(MoveToken)) {
      const value = values[token];
      if (value === undefined || value === null) continue;
      let amount = BigInt(String(value).replaceAll(',', ''));
      if (wholeBonds && token === MoveToken.ARGN) amount = BondLot.bondsToMicrogons(Number(amount));
      else if (wholeBonds) amount *= BigInt(MICRONOTS_PER_ARGONOT);
      amounts[token] = (amounts[token] ?? 0n) + amount;
    }
  }
  return amounts;
}

function getBitcoinReleaseFees(
  releases: readonly IBitcoinReleaseRecord[],
): Pick<ITransactionNetworkDetails, 'bitcoinFee' | 'estimatedBitcoinFee'> {
  const paid = new Map<string, bigint>();
  const estimated = new Map<string, bigint>();
  for (const release of releases) {
    const identity = release.bitcoinTxid ?? release.id;
    if (release.status === BitcoinReleaseStatus.Complete || release.bitcoinConfirmedHeight !== undefined) {
      paid.set(identity, release.bitcoinNetworkFee);
      estimated.delete(identity);
    } else if (!paid.has(identity)) {
      estimated.set(identity, release.bitcoinNetworkFee);
    }
  }
  const fees: Pick<ITransactionNetworkDetails, 'bitcoinFee' | 'estimatedBitcoinFee'> = {};
  if (paid.size) fees.bitcoinFee = [...paid.values()].reduce((sum, fee) => sum + fee, 0n);
  if (estimated.size) fees.estimatedBitcoinFee = [...estimated.values()].reduce((sum, fee) => sum + fee, 0n);
  return fees;
}

function readTransactionAmounts(transaction: ITransactionRecord): Partial<Record<MoveToken, bigint>> {
  const events = readRecordedEvents(transaction);
  switch (transaction.extrinsicType) {
    case ExtrinsicType.VaultCreate: {
      const created = events.find(event => event.section === 'vaults' && event.method === 'VaultCreated');
      if (!created || created.section !== 'vaults' || created.method !== 'VaultCreated') return {};
      const committed = events.find(
        event =>
          event.section === 'vaults' &&
          event.method === 'ArgonotSecuritizationSet' &&
          event.data.vaultId === created.data.vaultId,
      );
      const micronots =
        committed?.section === 'vaults' && committed.method === 'ArgonotSecuritizationSet'
          ? committed.data.amount
          : undefined;
      return assetAmounts(created.data.securitization, micronots);
    }
    case ExtrinsicType.MiningBidProxySetup: {
      const metadata = transaction.metadataJson as MiningBidProxySetupMetadata;
      if (metadata.phase !== 'fund') return {};
      let microgons = 0n;
      for (const event of events) {
        if (
          event.section === 'balances' &&
          event.method === 'Transfer' &&
          event.data.from === metadata.fundingAccountId &&
          event.data.to === metadata.proxyAccountId
        ) {
          microgons += event.data.amount;
        }
      }
      return assetAmounts(microgons);
    }
    case ExtrinsicType.BitcoinRequestLock: {
      const metadata = transaction.metadataJson as Partial<IBitcoinRequestLockMetadata>;
      const satoshis = metadata.bitcoin?.satoshis;
      return satoshis === undefined ? {} : { BTC: satoshis };
    }
    case ExtrinsicType.BitcoinLiquidCreate: {
      const metadata = transaction.metadataJson as Partial<IBitcoinLiquidCreateMetadata>;
      if (!metadata.fissions) return {};
      return { BTC: metadata.fissions.reduce((total, fission) => total + fission.satoshis, 0n) };
    }
    case ExtrinsicType.BitcoinLiquidClose: {
      const metadata = transaction.metadataJson as Partial<IBitcoinLiquidCloseMetadata>;
      return metadata.redemptionAmount === undefined ? {} : { ARGN: bigIntAbs(metadata.redemptionAmount) };
    }
    case ExtrinsicType.BitcoinRequestRenewal: {
      const metadata = transaction.metadataJson as Partial<IBitcoinLockRenewMetadata>;
      return metadata.redemptionAmount === undefined ? {} : { ARGN: metadata.redemptionAmount };
    }
    case ExtrinsicType.AccountCommitmentRequestWithdrawable:
    case ExtrinsicType.AccountCommitmentCommitWithdrawable: {
      const metadata = transaction.metadataJson as Pick<RequestWithdrawableFundsInput, 'asset' | 'amount'>;
      if (metadata.amount === undefined) return {};
      return { [metadata.asset === 'Argonot' ? MoveToken.ARGNOT : MoveToken.ARGN]: metadata.amount };
    }
    case ExtrinsicType.AccountCommitmentSet: {
      const metadata = transaction.metadataJson as SetAccountCommitmentMetadata;
      return assetAmounts(metadata.withdrawableArgons, metadata.withdrawableArgonots);
    }
    case ExtrinsicType.CrosschainTransferAuthorize: {
      const metadata = transaction.metadataJson as Partial<IMintingAuthorityAuthorizeMetadata>;
      if (!metadata.authorizations) return {};
      return assetAmounts(
        metadata.authorizations.reduce((sum, authorization) => sum + authorization.microgonCollateral, 0n),
        metadata.authorizations.reduce((sum, authorization) => sum + authorization.micronotCollateral, 0n),
      );
    }
    case ExtrinsicType.BitcoinResecuritize: {
      const metadata = transaction.metadataJson as Partial<IBitcoinResecuritizationMetadata>;
      const satoshis = metadata.bitcoin?.securitizedSatoshis;
      return satoshis === undefined ? {} : { BTC: satoshis };
    }
    case ExtrinsicType.BitcoinRatchet: {
      const metadata = transaction.metadataJson as { addedSecuritizationMicrogons?: bigint };
      if (metadata.addedSecuritizationMicrogons === undefined) return {};
      return { ARGN: bigIntAbs(metadata.addedSecuritizationMicrogons) };
    }
    case ExtrinsicType.BitcoinRequestRelease:
      return {};
    case ExtrinsicType.BitcoinOrphanedUtxoUseAsFunding: {
      const metadata = transaction.metadataJson as { receivedSatoshis?: bigint };
      return metadata.receivedSatoshis === undefined ? {} : { BTC: metadata.receivedSatoshis };
    }
    case ExtrinsicType.OperationalActivateAndClaim: {
      const metadata = transaction.metadataJson as { claimedMicrogons?: bigint };
      return metadata.claimedMicrogons === undefined ? {} : { ARGN: bigIntAbs(metadata.claimedMicrogons) };
    }
    case ExtrinsicType.OperationalClaimRewards: {
      const metadata = transaction.metadataJson as { amount?: bigint };
      return metadata.amount === undefined ? {} : { ARGN: bigIntAbs(metadata.amount) };
    }
    case ExtrinsicType.CrosschainTransferRegisterMintingAuthority: {
      const metadata = transaction.metadataJson as Partial<IMintingAuthorityRegisterMetadata>;
      return assetAmounts(metadata.microgonCollateral, metadata.micronotCollateral);
    }
    case ExtrinsicType.TreasuryBuyBonds: {
      const metadata = transaction.metadataJson as IBuyBondMetadata;
      if (metadata.bondPurchaseMicrogons === undefined) return {};
      return { ARGN: bigIntAbs(metadata.bondPurchaseMicrogons) };
    }
    case ExtrinsicType.TreasuryBuyArgonotBonds: {
      const metadata = transaction.metadataJson as IBuyStakeMetadata;
      if (metadata.bondPurchaseMicronots === undefined) return {};
      return { ARGNOT: bigIntAbs(metadata.bondPurchaseMicronots) };
    }
    case ExtrinsicType.TreasuryReleaseBondLot: {
      const metadata = transaction.metadataJson as { releasedBondMicrogons?: bigint };
      if (metadata.releasedBondMicrogons === undefined) return {};
      return { ARGN: bigIntAbs(metadata.releasedBondMicrogons) };
    }
    case ExtrinsicType.VaultInitialAllocate: {
      const metadata = transaction.metadataJson as IVaultInitialAllocateMetadata;
      return { ARGN: bigIntAbs(metadata.microgonsForSecuritization) };
    }
    case ExtrinsicType.VaultIncreaseAllocation: {
      const metadata = transaction.metadataJson as IVaultIncreaseAllocationMetadata;
      const amounts: Partial<Record<MoveToken, bigint>> = {};
      const argons = metadata.securitizationChangeMicrogons ?? metadata.addedSecuritizationMicrogons;
      const argonots = metadata.argonotChangeMicronots ?? metadata.addedMicronots;
      if (argons !== undefined) amounts.ARGN = argons;
      if (argonots !== undefined) amounts.ARGNOT = argonots;
      return amounts;
    }
    case ExtrinsicType.VaultSetCommittedArgonots: {
      const metadata = transaction.metadataJson as IVaultCommittedArgonotsMetadata;
      return { ARGNOT: bigIntAbs(metadata.committedMicronots) };
    }
    case ExtrinsicType.EarningsCollect: {
      const payments = readRecordedEvents(transaction).filter(event => {
        return event.section === 'treasuryPositions' && event.method === 'Collected';
      });
      const amounts = sumCollectedEarnings(payments);
      return assetAmounts(totalCollectArgons(amounts), amounts.miningMicronots);
    }
    case ExtrinsicType.Transfer: {
      const metadata = transaction.metadataJson as ITransactionMoveMetadata;
      return metadata.assetsToMove ?? {};
    }
    case ExtrinsicType.CrosschainTransferTransferOut: {
      const metadata = transaction.metadataJson as ICrosschainTransferOutMetadata;
      const currency = metadata.moveToken === MoveToken.ARGN ? 'argon' : 'argonot';
      return { [currency === 'argon' ? MoveToken.ARGN : MoveToken.ARGNOT]: bigIntAbs(metadata.amount) };
    }
  }

  return {};
}

function assetAmounts(microgons?: bigint, micronots?: bigint): Partial<Record<MoveToken, bigint>> {
  const amounts: Partial<Record<MoveToken, bigint>> = {};
  if (microgons) amounts.ARGN = bigIntAbs(microgons);
  if (micronots) amounts.ARGNOT = bigIntAbs(micronots);
  return amounts;
}

function transferLabel(
  activity: IWalletActivityRecord,
  fallback: string,
  walletKeys?: Pick<WalletKeys, 'miningBotAddress' | 'vaultingAddress'>,
  addressBook?: AddressBook,
): string {
  const wallet = activity.walletName ? capitalize(activity.walletName) : 'Internal App Wallet';
  let otherParty = fallback;
  if (activity.otherPartyName) otherParty = capitalize(activity.otherPartyName);
  else if (activity.otherParty) otherParty = formatAddress(activity.otherParty, walletKeys, addressBook);
  return activity.amount !== undefined && activity.amount < 0n
    ? `${wallet} -> ${otherParty}`
    : `${otherParty} -> ${wallet}`;
}

function formatAddress(
  address: string,
  walletKeys?: Pick<WalletKeys, 'miningBotAddress' | 'vaultingAddress'>,
  addressBook?: AddressBook,
): string {
  if (address === walletKeys?.miningBotAddress) return 'MiningBot';
  if (address === walletKeys?.vaultingAddress) return 'Vaulting';
  const name = addressBook?.getName(address);
  if (name) return name;
  if (address.startsWith('0x')) {
    const value = address.slice(2).replace(/^0+/, '');
    return `0x${value.slice(0, 4)}...${value.slice(-4)}`;
  }
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export const collectionLabels: Record<CollectCategory, string> = {
  bondEarnings: 'Bond earnings',
  stakeEarnings: 'ARGNOT stake earnings',
  bitcoinEarnings: 'Bitcoin earnings',
  vaultEarnings: 'Vault earnings',
  miningEarnings: 'Mining earnings',
  miningMints: 'Mining mints',
  miningMicronots: 'Mining ARGNOT',
  stabilizerBuyEarnings: 'Stabilizer Buy earnings',
  liquidRepaymentEarnings: 'Liquid repayment earnings',
  stabilizerPoolEarnings: 'Stabilizer Pool earnings',
};
