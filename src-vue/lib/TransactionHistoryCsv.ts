import BigNumber from 'bignumber.js';
import { JsonExt, MoveToken, UnitOfMeasurement } from '@argonprotocol/apps-core';
import {
  getTransactionActivityDate,
  getTransactionReceiptChanges,
  type ITransactionActivityRow,
} from './TransactionDetails.ts';

/** Export the selected recorded actions without loading network details or prices. */
export function buildTransactionHistoryCsv(rows: readonly ITransactionActivityRow[]): string {
  const tokens = [MoveToken.ARGN, MoveToken.ARGNOT, MoveToken.BTC];
  const lines: (string | number | BigNumber)[][] = [
    [
      'Date (UTC)',
      'Transaction',
      'Category',
      'Status',
      'Amount type',
      'Wallet',
      'Wallet address',
      'Counterparty address',
      'ARGN amount',
      'ARGN maximum amount',
      'ARGNOT amount',
      'ARGNOT maximum amount',
      'BTC amount',
      'BTC maximum amount',
      'Breakdown',
      'Argon block',
      'Extrinsic index',
      'Details link',
      'Raw events (JSON)',
    ],
  ];

  for (const { activity, details } of rows) {
    const breakdown: string[] = [];
    for (const change of getTransactionReceiptChanges(activity, details)) {
      if (change.amount !== undefined) {
        breakdown.push(
          `${change.label ?? change.token}: ${tokenAmount(change.amount, change.token).toFixed()} ${change.token}`,
        );
      }
      for (const entry of change.details) {
        breakdown.push(`${entry.label}: ${tokenAmount(entry.amount, change.token).toFixed()} ${change.token}`);
      }
      if (change.separateFee !== undefined) {
        breakdown.push(
          `${change.feeLabel ?? 'Network fee'}: ${tokenAmount(change.separateFee, change.token).toFixed()} ${change.token}`,
        );
      }
      if (change.unavailable) breakdown.push(`${change.label ?? change.token}: unavailable`);
    }

    const amounts = tokens.flatMap(token => {
      const range = details.amountRanges?.[token];
      const amount = range?.minimum ?? details.amounts[token];
      let maximum: string | BigNumber = '';
      if (range && range.maximum !== amount) maximum = tokenAmount(range.maximum, token);
      return [amount === undefined ? '' : tokenAmount(amount, token), maximum];
    });
    let rawEvents = '';
    if ('activityType' in activity) {
      const records = [...(activity.transactions ?? []), ...(activity.observedTransactions ?? [])];
      if (!records.length) {
        const record = activity.transaction ?? activity.observedTransaction;
        if (record) records.push(record);
      }
      if (records.length) {
        rawEvents = JsonExt.stringify(
          records.map(record => ({
            blockHash: record.blockHash,
            extrinsicIndex: record.blockExtrinsicIndex,
            events: record.blockExtrinsicEventsJson,
          })),
        );
      }
    }
    lines.push([
      getTransactionActivityDate(activity)?.toISOString() ?? '',
      details.title,
      details.category,
      details.status,
      details.amountLabel,
      'activityType' in activity ? (activity.walletName ?? '') : '',
      'walletAddress' in activity ? activity.walletAddress : '',
      details.recipientAddress ?? ('activityType' in activity ? (activity.otherParty ?? '') : ''),
      ...amounts,
      breakdown.join('; '),
      'activityType' in activity ? (activity.blockNumber ?? '') : '',
      'activityType' in activity ? (activity.extrinsicIndex ?? '') : '',
      details.trackUrl,
      rawEvents,
    ]);
  }

  return '\uFEFF' + lines.map(line => line.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function tokenAmount(amount: bigint, token: MoveToken | UnitOfMeasurement.ETH): BigNumber {
  let decimals = 6;
  if (token === MoveToken.BTC) decimals = 8;
  else if (token === UnitOfMeasurement.ETH) decimals = 18;
  return new BigNumber(amount.toString()).shiftedBy(-decimals);
}

function csvCell(value: string | number | BigNumber): string {
  if (typeof value === 'number') return String(value);
  if (BigNumber.isBigNumber(value)) return value.toFixed();
  // Contact names are user-entered text, not spreadsheet formulas.
  if (/^[=+\-@\t\r]/.test(value)) value = `'${value}`;
  return `"${value.replaceAll('"', '""')}"`;
}
