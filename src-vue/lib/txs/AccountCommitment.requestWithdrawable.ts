import {
  JsonExt,
  readAccountCommitment,
  type AccountCommitmentReady,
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

export interface RequestWithdrawableFundsInput {
  txSigner: TxSigner;
  asset: AccountWithdrawalNotice['asset'];
  amount: bigint;
  client?: ArgonClient;
}

type RequestMetadata = Pick<RequestWithdrawableFundsInput, 'asset' | 'amount'>;
type RequestBuild = TransactionOperationBuild<RequestMetadata> & {
  snapshot: AccountCommitmentReady;
  maturesAtFrame: number;
};

export class RequestWithdrawableFunds extends TransactionOperation<
  RequestWithdrawableFundsInput,
  RequestMetadata,
  RequestBuild
> {
  protected readonly extrinsicType = ExtrinsicType.AccountCommitmentRequestWithdrawable;

  constructor(transactionTracker: TransactionTracker) {
    super(transactionTracker);
  }

  public override async submit(
    input: RequestWithdrawableFundsInput,
    prepared?: PreparedTransactionOperation<RequestMetadata, RequestBuild>,
  ): Promise<TransactionInfo<RequestMetadata>> {
    if (!prepared) return await super.submit(input);
    if (prepared.operationKey !== this.getOperationKey(input)) {
      throw new Error('The prepared withdrawal request does not match this request. Review it again before signing.');
    }

    const refreshed = await this.prepare(input);
    if (
      JsonExt.stringify(refreshed.snapshot) !== JsonExt.stringify(prepared.snapshot) ||
      refreshed.txFeePlusTip !== prepared.txFeePlusTip
    ) {
      throw new Error('Withdrawal terms or transaction fee changed. Review the request before signing.');
    }

    return await super.submit(input, refreshed);
  }

  protected getOperationKey({ txSigner, asset, amount }: RequestWithdrawableFundsInput): string {
    return `${txSigner.address}:${asset}:${amount}`;
  }

  protected matches(input: RequestWithdrawableFundsInput, info: TransactionInfo<RequestMetadata>): boolean {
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
  }: RequestWithdrawableFundsInput): Promise<RequestBuild> {
    if (amount <= 0n) throw new Error('Choose an amount greater than zero.');

    const client = providedClient ?? (await getMainchainClient(false));
    const finalized = await getFinalizedClient(client);
    const snapshot = await readAccountCommitment(finalized, txSigner.address);
    if (snapshot.status === 'unsupported') throw new Error('Account commitments require a runtime update.');
    if (snapshot.status === 'not-activated') throw new Error('Account commitments are not active yet.');
    if (snapshot.status === 'history-incomplete') throw new Error('Investment history import is still running.');
    if (!snapshot.currentTerms) throw new Error('This account has no active withdrawal notice terms.');

    if (!client.tx.accountCommitments?.requestWithdrawableFunds) {
      throw new Error('Account commitments require a runtime update.');
    }

    return {
      client,
      txs: [client.tx.accountCommitments.requestWithdrawableFunds(asset, amount)],
      txSigner,
      unavailableBalance: asset === 'Argon' ? amount : 0n,
      metadata: { asset, amount },
      snapshot,
      maturesAtFrame: snapshot.frameId + snapshot.currentTerms.noticeFrames,
    };
  }
}
