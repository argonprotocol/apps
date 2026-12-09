import { MoveTo, totalCollectArgons } from '@argonprotocol/apps-core';
import type { IArgonAccountBalance, WalletsForArgon } from './WalletsForArgon.ts';
import type { MyVault } from './MyVault.ts';
import type { IVaultCollectMetadata } from './VaultCollectBuilder.ts';
import type { TransactionTracker } from './TransactionTracker.ts';
import type { TransactionInfo } from './TransactionInfo.ts';
import type { ServerApiClient } from './ServerApiClient.ts';
import { ExtrinsicType } from './db/TransactionsTable.ts';
import { AccountCollect, VaultCollect, NoVaultCollectWork } from './txs/Earnings.collect.ts';

/** One Collect action across the owned accounts and the vault's signing work. */
export class EarningsCollect {
  private readonly accountCollect: AccountCollect;
  private readonly vaultCollect: VaultCollect;
  private readonly councilCollect: VaultCollect;
  private submission?: Promise<TransactionInfo[]>;
  private restoration?: Promise<void>;

  constructor(
    private readonly myVault: MyVault,
    transactionTracker: TransactionTracker,
    wallets: WalletsForArgon,
    private readonly getServer: () => ServerApiClient | undefined = () => undefined,
  ) {
    this.accountCollect = new AccountCollect(transactionTracker, wallets);
    this.vaultCollect = new VaultCollect(myVault, transactionTracker, wallets, ExtrinsicType.VaultCollect);
    this.councilCollect = new VaultCollect(
      myVault,
      transactionTracker,
      wallets,
      ExtrinsicType.CrosschainTransferApproveCouncil,
    );
  }

  public load(): Promise<void> {
    if (this.restoration) return this.restoration;
    this.restoration = Promise.all([this.accountCollect.load(), this.vaultCollect.load(), this.councilCollect.load()])
      .then(() => undefined)
      .catch(error => {
        this.restoration = undefined;
        throw error;
      });
    return this.restoration;
  }

  public collect(accounts: readonly IArgonAccountBalance[]): Promise<TransactionInfo[]> {
    if (this.submission) return this.submission;
    this.submission = this.collectAccounts(accounts).finally(() => {
      this.submission = undefined;
    });
    return this.submission;
  }

  public async collectVault({
    moveTo,
  }: {
    moveTo: MoveTo;
  }): Promise<TransactionInfo<IVaultCollectMetadata> | undefined> {
    const argonCollect = this.myVault.cosignQueue.add(async () => {
      const active = this.myVault.data.pendingCollectTxInfo;
      if (active && !active.isPostProcessed) return active;
      const pending = this.vaultCollect.getPending({ moveTo }) ?? this.councilCollect.getPending({ moveTo });
      if (pending) {
        if (pending.hasFailedPostProcessing) void this.onVaultCollect(pending).catch(() => undefined);
        return pending;
      }

      try {
        const prepared = await this.vaultCollect.prepare({ moveTo });
        let operation = this.vaultCollect;
        if (prepared.metadata.actionType === 'approveCouncil') operation = this.councilCollect;
        return await operation.submit({ moveTo }, prepared);
      } catch (error) {
        if (error instanceof NoVaultCollectWork) return;
        throw error;
      }
    }).promise;

    const cooperativeReleases = this.myVault.bitcoinLocks.cooperativeReleases;
    const [argonResult] = await Promise.allSettled([
      argonCollect,
      cooperativeReleases.signAndDeliver({
        approved: cooperativeReleases.data.requests.filter(record => !record.verificationError),
        vaultId: this.myVault.vaultId!,
        server: this.getServer(),
        cosignQueue: this.myVault.cosignQueue,
        sign: async (request, lock) => {
          const { vaultSignatureHex } = await this.myVault.buildDepositSignature({
            lock,
            txid: request.utxoRef.txid,
            vout: request.utxoRef.outputIndex,
            ...request,
          });
          return vaultSignatureHex;
        },
      }),
    ]);
    if (argonResult.status === 'rejected') throw argonResult.reason;
    await this.myVault.cosignBitcoinRollovers();
    void this.myVault.refreshBitcoinCosigns();
    void cooperativeReleases.refresh({ vaultId: this.myVault.vaultId!, server: this.getServer() });
    return argonResult.value;
  }

  public async onVaultCollect(info: TransactionInfo<IVaultCollectMetadata>): Promise<void> {
    if (info.tx.extrinsicType === ExtrinsicType.CrosschainTransferApproveCouncil) this.councilCollect.resume(info);
    else this.vaultCollect.resume(info);
    await info.waitForPostProcessing;
  }

  private async collectAccounts(accounts: readonly IArgonAccountBalance[]): Promise<TransactionInfo[]> {
    await this.load();
    const transactions: TransactionInfo[] = [];
    const notice = this.myVault.collectBuilder.getNotice();
    const pendingVaultCollect =
      this.vaultCollect.getPending({ moveTo: MoveTo.DefaultArgon }) ??
      this.councilCollect.getPending({ moveTo: MoveTo.DefaultArgon });
    const submittedAccounts = new Set<string>();
    const accountsToCollect: string[] = [];
    if (
      this.myVault.createdVault &&
      (pendingVaultCollect ||
        (notice && (notice.collectRevenue > 0n || notice.signatureCount > 0 || notice.councilApprovalCount > 0)))
    ) {
      const info = await this.collectVault({
        moveTo: MoveTo.DefaultArgon,
      });
      if (info) {
        transactions.push(info);
        if (info.tx.metadataJson.actionType === 'collectRevenue')
          submittedAccounts.add(this.myVault.walletKeys.defaultArgonAddress);
      }
    }

    for (const { address, earnings } of accounts) {
      if (!earnings || submittedAccounts.has(address)) continue;
      const pending = this.accountCollect.getPendingForAccount(address);
      if (pending) {
        if (pending.hasFailedPostProcessing) this.accountCollect.resume(pending);
        if (!transactions.includes(pending)) transactions.push(pending);
        continue;
      }
      if (
        totalCollectArgons(earnings.available) === 0n &&
        earnings.available.miningMicronots === 0n &&
        !earnings.canSettlePoolEarnings &&
        !earnings.hasMoreIndexedEarnings
      )
        continue;

      accountsToCollect.push(address);
    }
    if (accountsToCollect.length) {
      const txSigner = await this.myVault.walletKeys.getDefaultArgonSigner();
      const info = await this.accountCollect.submit({ txSigner, accounts: accountsToCollect });
      if (!transactions.includes(info)) transactions.push(info);
    }
    return transactions;
  }
}
