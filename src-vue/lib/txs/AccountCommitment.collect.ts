import {
  JsonExt,
  MoveTo,
  TreasuryPositions,
  previewAccountCommitmentChange,
  type AccountCommitmentReady,
  type ArgonClient,
  type CommitmentTerms,
  type TxSigner,
} from '@argonprotocol/apps-core';
import type { TransactionInfo } from '../TransactionInfo.ts';
import { getTransactionFailureMessage } from '../TransactionInfo.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import type { WalletsForArgon } from '../WalletsForArgon.ts';
import type { MyVault } from '../MyVault.ts';
import type { AccountSecurityBatch } from '../AccountSecurity.ts';
import type { IVaultCollectMetadata, IVaultCollectSubmission } from '../VaultCollectBuilder.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import { getMainchainClient, getFinalizedClient } from '../../stores/mainchain.ts';
import { SetAccountCommitment } from './AccountCommitment.set.ts';
import {
  hasMissingCollectionReceipt,
  publishAccountCollectResult,
  publishVaultCollectResult,
} from './Earnings.collect.ts';
import {
  TransactionOperation,
  type PreparedTransactionOperation,
  type TransactionOperationBuild,
} from './TransactionOperation.ts';

export interface AccountCommitmentCollectInput {
  txSigner: TxSigner;
  terms: CommitmentTerms | null;
  withdrawableArgons: bigint;
  withdrawableArgonots: bigint;
  accounts: readonly string[];
  client?: ArgonClient;
  followOnFrom?: TransactionInfo;
  authentication?: AccountSecurityBatch;
}

export interface AccountCommitmentCollectMetadata {
  terms: CommitmentTerms | null;
  withdrawableArgons: bigint;
  withdrawableArgonots: bigint;
  accounts: readonly string[];
  vault?: IVaultCollectMetadata;
}

type AccountCommitmentCollectBuild = TransactionOperationBuild<AccountCommitmentCollectMetadata> & {
  snapshot: AccountCommitmentReady;
  preview: ReturnType<typeof previewAccountCommitmentChange>;
};

/** One ordered chain transaction for a commitment change and the current Collect work. */
export class AccountCommitmentCollect extends TransactionOperation<
  AccountCommitmentCollectInput,
  AccountCommitmentCollectMetadata,
  AccountCommitmentCollectBuild
> {
  protected readonly extrinsicType = ExtrinsicType.AccountCommitmentCollect;

  constructor(
    private readonly myVault: MyVault,
    private readonly wallets: WalletsForArgon,
    private readonly setCommitment: SetAccountCommitment,
    transactionTracker: TransactionTracker,
  ) {
    super(transactionTracker, {
      onPostProcessed: async info => {
        if (myVault.data.pendingCollectTxInfo?.tx.id === info.tx.id) myVault.data.pendingCollectTxInfo = null;
      },
    });
  }

  public getPendingForAccount(address: string): TransactionInfo<AccountCommitmentCollectMetadata> | undefined {
    return this.getPendingTransaction(info => info.tx.accountAddress === address);
  }

  public override async submit(
    input: AccountCommitmentCollectInput,
    prepared?: PreparedTransactionOperation<AccountCommitmentCollectMetadata, AccountCommitmentCollectBuild>,
  ): Promise<TransactionInfo<AccountCommitmentCollectMetadata>> {
    if (!prepared) return await super.submit(input);
    if (prepared.operationKey !== this.getOperationKey(input)) {
      throw new Error('The prepared commitment and Collect do not match this request. Review them again.');
    }

    const refreshed = await this.prepare(input);
    if (
      JsonExt.stringify(refreshed.snapshot) !== JsonExt.stringify(prepared.snapshot) ||
      JsonExt.stringify(refreshed.metadata) !== JsonExt.stringify(prepared.metadata) ||
      refreshed.tx.method.toHex() !== prepared.tx.method.toHex() ||
      refreshed.txFeePlusTip !== prepared.txFeePlusTip
    ) {
      throw new Error('Commitment terms, Collect work, or transaction fee changed. Review the updated preview.');
    }

    return await super.submit(input, refreshed);
  }

  protected getOperationKey({
    txSigner,
    client: _client,
    followOnFrom: _parent,
    authentication: _authentication,
    accounts,
    ...commitment
  }: AccountCommitmentCollectInput): string {
    return JsonExt.stringify(
      { account: txSigner.address, ...commitment, accounts: [...new Set(accounts)].sort() },
      undefined,
      { sortKeys: true },
    );
  }

  protected matches(
    input: AccountCommitmentCollectInput,
    info: TransactionInfo<AccountCommitmentCollectMetadata>,
  ): boolean {
    const {
      txSigner,
      client: _client,
      followOnFrom: _parent,
      authentication: _authentication,
      accounts,
      ...commitment
    } = input;
    const { vault: _vault, ...metadata } = info.tx.metadataJson;
    return (
      info.tx.accountAddress === txSigner.address &&
      JsonExt.stringify(metadata, undefined, { sortKeys: true }) ===
        JsonExt.stringify({ ...commitment, accounts: [...new Set(accounts)].sort() }, undefined, { sortKeys: true })
    );
  }

  protected ownsTransaction(info: TransactionInfo<AccountCommitmentCollectMetadata>): boolean {
    return info.tx.accountAddress === this.myVault.walletKeys.defaultArgonAddress;
  }

  protected async build({
    txSigner,
    terms,
    withdrawableArgons,
    withdrawableArgonots,
    accounts,
    client: providedClient,
    followOnFrom,
    authentication,
  }: AccountCommitmentCollectInput): Promise<AccountCommitmentCollectBuild> {
    const client = providedClient ?? (await getMainchainClient(false));
    const commitment = await this.setCommitment.prepare({
      txSigner,
      terms,
      withdrawableArgons,
      withdrawableArgonots,
      client,
    });
    if (txSigner.address !== this.myVault.walletKeys.vaultingAddress) {
      throw new Error('The commitment and Collect accounts must use the same signing wallet.');
    }

    let vault: IVaultCollectSubmission | undefined;
    if (this.myVault.createdVault) {
      vault = await this.myVault.collectBuilder.buildPendingSubmission({
        client,
        finalizedClient: await getFinalizedClient(client),
        moveTo: MoveTo.DefaultArgon,
        authentication,
      });
    }

    const collectAccounts = [...new Set(accounts)].sort().filter(account => {
      return account !== txSigner.address || vault?.metadata.actionType !== 'collectRevenue';
    });
    if (collectAccounts.length) {
      await TreasuryPositions.validateCollectAccounts(client, {
        recipient: txSigner.address,
        accounts: collectAccounts,
      });
    }

    return {
      client,
      txs: [
        commitment.tx,
        ...(vault?.txs ?? []),
        ...collectAccounts.map(account => {
          if (account === txSigner.address) return TreasuryPositions.buildCollectTx(client);
          return TreasuryPositions.buildCollectTx(client, { account });
        }),
      ],
      txSigner,
      unavailableBalance: withdrawableArgons,
      metadata: {
        terms,
        withdrawableArgons,
        withdrawableArgonots,
        accounts: [...new Set(accounts)].sort(),
        vault: vault?.metadata,
      },
      snapshot: commitment.snapshot,
      preview: commitment.preview,
      followOnFrom,
    };
  }

  protected async onSubmitted(info: TransactionInfo<AccountCommitmentCollectMetadata>): Promise<void> {
    if (info.tx.metadataJson.vault) this.myVault.data.pendingCollectTxInfo = info;
  }

  public override resume(info: TransactionInfo<AccountCommitmentCollectMetadata>): void {
    if (info.hasPendingPostProcessing) return;
    if (info.tx.metadataJson.vault) this.myVault.data.pendingCollectTxInfo = info;
    super.resume(info);
  }

  protected override async getTransactionsToRestore(transactions: TransactionInfo<AccountCommitmentCollectMetadata>[]) {
    const pendingAtLoad = new Set(this.transactionTracker.pendingBlockTxInfosAtLoad);
    const completedVaultCollects = await this.myVault.getCompletedCollectTransactions();
    const collectionReceipts = await this.wallets.readCollectionHistory();
    const restored: TransactionInfo<AccountCommitmentCollectMetadata>[] = [];

    for (const info of transactions) {
      if (getTransactionFailureMessage(info)) continue;
      if (pendingAtLoad.has(info)) {
        restored.push(info);
        continue;
      }
      if (!info.tx.isFinalized) continue;
      if (info.tx.metadataJson.vault && !completedVaultCollects.has(info.tx.id)) {
        restored.push(info);
        continue;
      }

      await this.transactionTracker.ensureStoredEvents(info);
      if (hasMissingCollectionReceipt(info, collectionReceipts)) restored.push(info);
    }
    return restored;
  }

  protected async onFinalized(info: TransactionInfo<AccountCommitmentCollectMetadata>): Promise<void> {
    await this.wallets.confirmCommitment(info);
    const vault = info.tx.metadataJson.vault;
    if (vault) {
      await publishVaultCollectResult(this.myVault, this.wallets, this.transactionTracker, info, vault);
      return;
    }

    await publishAccountCollectResult(this.wallets, this.transactionTracker, info);
  }
}
