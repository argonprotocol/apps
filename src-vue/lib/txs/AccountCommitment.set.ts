import {
  JsonExt,
  buildSetAccountCommitment,
  previewAccountCommitmentChange,
  readAccountCommitment,
  type AccountCommitmentReady,
  type ArgonClient,
  type CommitmentTerms,
  type TxSigner,
} from '@argonprotocol/apps-core';
import type { TransactionInfo } from '../TransactionInfo.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import type { WalletKeys } from '../WalletKeys.ts';
import type { WalletsForArgon } from '../WalletsForArgon.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import { getFinalizedClient, getMainchainClient } from '../../stores/mainchain.ts';
import {
  TransactionOperation,
  type PreparedTransactionOperation,
  type TransactionOperationBuild,
} from './TransactionOperation.ts';

export interface SetAccountCommitmentInput {
  txSigner: TxSigner;
  terms: CommitmentTerms | null;
  withdrawableArgons: bigint;
  withdrawableArgonots: bigint;
  client?: ArgonClient;
  followOnFrom?: TransactionInfo;
}

export type SetAccountCommitmentMetadata = Pick<
  SetAccountCommitmentInput,
  'terms' | 'withdrawableArgons' | 'withdrawableArgonots'
>;
type SetAccountCommitmentBuild = TransactionOperationBuild<SetAccountCommitmentMetadata> & {
  snapshot: AccountCommitmentReady;
  preview: ReturnType<typeof previewAccountCommitmentChange>;
};

export class SetAccountCommitment extends TransactionOperation<
  SetAccountCommitmentInput,
  SetAccountCommitmentMetadata,
  SetAccountCommitmentBuild
> {
  protected readonly extrinsicType = ExtrinsicType.AccountCommitmentSet;

  constructor(
    private readonly walletKeys: WalletKeys,
    transactionTracker: TransactionTracker,
    private readonly wallets: WalletsForArgon,
  ) {
    super(transactionTracker);
  }

  protected async onFinalized(info: TransactionInfo<SetAccountCommitmentMetadata>): Promise<void> {
    await this.wallets.confirmCommitment(info);
  }

  public override async submit(
    input: SetAccountCommitmentInput,
    prepared?: PreparedTransactionOperation<SetAccountCommitmentMetadata, SetAccountCommitmentBuild>,
  ): Promise<TransactionInfo<SetAccountCommitmentMetadata>> {
    if (!prepared) return await super.submit(input);
    if (prepared.operationKey !== this.getOperationKey(input)) {
      throw new Error(
        'The prepared commitment does not match this request. Review the updated preview before signing.',
      );
    }

    const refreshed = await this.prepare(input);
    if (
      JsonExt.stringify(refreshed.snapshot) !== JsonExt.stringify(prepared.snapshot) ||
      refreshed.txFeePlusTip !== prepared.txFeePlusTip
    ) {
      throw new Error('Commitment terms or transaction fee changed. Review the updated preview before signing.');
    }

    return await super.submit(input, refreshed);
  }

  protected getOperationKey({
    txSigner,
    client: _client,
    followOnFrom: _parent,
    ...request
  }: SetAccountCommitmentInput): string {
    return JsonExt.stringify({ account: txSigner.address, ...request }, undefined, { sortKeys: true });
  }

  protected matches(input: SetAccountCommitmentInput, info: TransactionInfo<SetAccountCommitmentMetadata>): boolean {
    const { txSigner, client: _client, followOnFrom: _parent, ...request } = input;
    return (
      info.tx.accountAddress === txSigner.address &&
      JsonExt.stringify(info.tx.metadataJson, undefined, { sortKeys: true }) ===
        JsonExt.stringify(request, undefined, { sortKeys: true })
    );
  }

  protected ownsTransaction(info: TransactionInfo<SetAccountCommitmentMetadata>): boolean {
    return info.tx.accountAddress === this.walletKeys.defaultArgonAddress;
  }

  protected async build({
    txSigner,
    terms,
    withdrawableArgons,
    withdrawableArgonots,
    client: providedClient,
    followOnFrom,
  }: SetAccountCommitmentInput): Promise<SetAccountCommitmentBuild> {
    if (txSigner.address !== this.walletKeys.defaultArgonAddress) {
      throw new Error('Use this wallet’s default Argon account to set commitment terms.');
    }
    const client = providedClient ?? (await getMainchainClient(false));
    const snapshot = await readAccountCommitment(await getFinalizedClient(client), txSigner.address);
    if (snapshot.status === 'unsupported') throw new Error('Account commitments require a runtime update.');
    if (snapshot.status === 'not-activated') throw new Error('Account commitments are not active yet.');
    if (snapshot.status === 'history-incomplete') throw new Error('Investment history import is still running.');
    if (txSigner.address !== snapshot.defaultAccount) {
      throw new Error('Only the default account for this wallet group can set commitment terms.');
    }
    if (withdrawableArgons < 0n || withdrawableArgonots < 0n) {
      throw new Error('Set-aside amounts cannot be negative.');
    }
    if ((withdrawableArgons > 0n || withdrawableArgonots > 0n) && (snapshot.hasEnrolled || !terms)) {
      throw new Error('Funds can only be set aside during first enrollment.');
    }

    const preview = previewAccountCommitmentChange(snapshot, terms);
    if (!client.tx.accountCommitments?.setCommitment) throw new Error('Account commitments require a runtime update.');
    return {
      client,
      txs: [buildSetAccountCommitment({ client, terms, withdrawableArgons, withdrawableArgonots })],
      txSigner,
      unavailableBalance: withdrawableArgons,
      metadata: { terms, withdrawableArgons, withdrawableArgonots },
      snapshot,
      preview,
      followOnFrom,
    };
  }
}
