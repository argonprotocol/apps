import {
  JsonExt,
  readAccountWithdrawalNotices,
  type AccountWithdrawalNotice,
  type ArgonClient,
  type TxSigner,
} from '@argonprotocol/apps-core';
import type { TransactionInfo } from '../TransactionInfo.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import { getFinalizedClient, getMainchainClient } from '../../stores/mainchain.ts';
import {
  TransactionOperation,
  type PreparedTransactionOperation,
  type TransactionOperationBuild,
} from './TransactionOperation.ts';

export interface CommitWithdrawableFundsInput {
  txSigner: TxSigner;
  asset: AccountWithdrawalNotice['asset'];
  amount: bigint;
  client?: ArgonClient;
}

type CommitMetadata = Pick<CommitWithdrawableFundsInput, 'asset' | 'amount'>;
type CommitBuild = TransactionOperationBuild<CommitMetadata> & {
  notices: AccountWithdrawalNotice[];
  consumedNotices: { maturesAtFrame: number; amount: bigint }[];
  heldAfterCommit: bigint;
};

export class CommitWithdrawableFunds extends TransactionOperation<
  CommitWithdrawableFundsInput,
  CommitMetadata,
  CommitBuild
> {
  protected readonly extrinsicType = ExtrinsicType.AccountCommitmentCommitWithdrawable;

  constructor(transactionTracker: TransactionTracker) {
    super(transactionTracker);
  }

  public override async submit(
    input: CommitWithdrawableFundsInput,
    prepared?: PreparedTransactionOperation<CommitMetadata, CommitBuild>,
  ): Promise<TransactionInfo<CommitMetadata>> {
    if (!prepared) return await super.submit(input);
    if (prepared.operationKey !== this.getOperationKey(input)) {
      throw new Error('The prepared recommitment does not match this request. Review it again before signing.');
    }

    const refreshed = await this.prepare(input);
    if (
      JsonExt.stringify(refreshed.notices) !== JsonExt.stringify(prepared.notices) ||
      refreshed.txFeePlusTip !== prepared.txFeePlusTip
    ) {
      throw new Error('Held funds or transaction fee changed. Review the recommitment before signing.');
    }

    return await super.submit(input, refreshed);
  }

  protected getOperationKey({ txSigner, asset, amount }: CommitWithdrawableFundsInput): string {
    return `${txSigner.address}:${asset}:${amount}`;
  }

  protected matches(input: CommitWithdrawableFundsInput, info: TransactionInfo<CommitMetadata>): boolean {
    return (
      info.tx.accountAddress === input.txSigner.address &&
      info.tx.metadataJson.asset === input.asset &&
      info.tx.metadataJson.amount === input.amount
    );
  }

  protected async build({
    txSigner,
    asset,
    amount,
    client: providedClient,
  }: CommitWithdrawableFundsInput): Promise<CommitBuild> {
    if (amount <= 0n) throw new Error('Choose an amount greater than zero.');

    const client = providedClient ?? (await getMainchainClient(false));
    if (!client.tx.accountCommitments?.commitWithdrawableFunds) {
      throw new Error('Account commitments require a runtime update.');
    }

    const notices = await readAccountWithdrawalNotices(await getFinalizedClient(client), txSigner.address);
    if (!notices) throw new Error('Account commitments require a runtime update.');

    let remaining = amount;
    let held = 0n;
    const consumedNotices: CommitBuild['consumedNotices'] = [];
    for (const notice of notices) {
      if (notice.asset === asset) held += notice.amount;
    }

    // The pallet restores later-maturing funds first, preserving eligible funds where possible.
    for (const notice of [...notices].reverse()) {
      if (notice.asset !== asset || remaining === 0n) continue;

      const consumed = remaining < notice.amount ? remaining : notice.amount;
      consumedNotices.push({ maturesAtFrame: notice.maturesAtFrame, amount: consumed });
      remaining -= consumed;
    }
    if (remaining > 0n) throw new Error('The recommitment exceeds this account’s held funds.');

    return {
      client,
      txs: [client.tx.accountCommitments.commitWithdrawableFunds(asset, amount)],
      txSigner,
      metadata: { asset, amount },
      notices,
      consumedNotices,
      heldAfterCommit: held - amount,
    };
  }
}
