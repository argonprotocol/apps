import { MoveTo, totalCollectArgons, type TxSigner } from '@argonprotocol/apps-core';
import type { IArgonAccountBalance, WalletsForArgon } from './WalletsForArgon.ts';
import type { MyVault } from './MyVault.ts';
import type { IVaultCollectMetadata } from './VaultCollectBuilder.ts';
import type { TransactionTracker } from './TransactionTracker.ts';
import type { TransactionInfo } from './TransactionInfo.ts';
import type { ServerApiClient } from './ServerApiClient.ts';
import { ExtrinsicType } from './db/TransactionsTable.ts';
import { AccountCollect, VaultCollect, NoVaultCollectWork } from './txs/Earnings.collect.ts';
import {
  AccountCommitmentCollect,
  type AccountCommitmentCollectInput,
  type AccountCommitmentCollectMetadata,
} from './txs/AccountCommitment.collect.ts';
import type { LinkFeeWallets } from './txs/AccountSecurity.linkFeeWallets.ts';

/** One Collect action across the owned accounts and the vault's signing work. */
export class EarningsCollect {
  private readonly accountCollect: AccountCollect;
  private readonly vaultCollect: VaultCollect;
  private readonly councilCollect: VaultCollect;
  public data: { submission?: Promise<TransactionInfo[]>; error: string } = { error: '' };
  private restoration?: Promise<void>;

  constructor(
    private readonly myVault: MyVault,
    private readonly transactionTracker: TransactionTracker,
    private readonly wallets: WalletsForArgon,
    private readonly getServer: () => ServerApiClient | undefined = () => undefined,
    private readonly commitmentCollect?: AccountCommitmentCollect,
    private readonly linkFeeWallets?: LinkFeeWallets,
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

    this.restoration = Promise.all([
      this.accountCollect.load(),
      this.vaultCollect.load(),
      this.councilCollect.load(),
      this.commitmentCollect?.load(),
    ])
      .then(() => undefined)
      .catch(error => {
        this.restoration = undefined;
        throw error;
      });
    return this.restoration;
  }

  public collect(accounts: readonly IArgonAccountBalance[]): Promise<TransactionInfo[]> {
    if (this.data.submission) return this.data.submission;

    this.data.error = '';
    this.data.submission = this.collectAccounts(accounts)
      .catch(error => {
        this.data.error = error instanceof Error ? error.message : String(error);
        throw error;
      })
      .finally(() => {
        this.data.submission = undefined;
      });
    return this.data.submission;
  }

  public async collectWithCommitment(
    input: Omit<AccountCommitmentCollectInput, 'accounts' | 'txSigner' | 'authentication'> & {
      txSigner: TxSigner | Promise<TxSigner>;
    },
    getAccounts: () => readonly IArgonAccountBalance[],
  ): Promise<TransactionInfo> {
    if (this.data.submission) throw new Error('A Collect is already being submitted.');

    const commitmentCollect = this.commitmentCollect;
    if (!commitmentCollect) throw new Error('Commitment collection is unavailable.');

    this.data.error = '';
    this.data.submission = (async () => {
      const { txSigner: signer, ...commitment } = input;
      const txSigner = await signer;

      await this.load();
      this.ensureNoPendingCollect();

      const request = {
        ...commitment,
        txSigner,
        authentication: this.myVault.globalCouncil.createApprovalAuthentication(),
        accounts: getAccounts()
          .filter(hasAccountCollectWork)
          .map(account => account.address),
      };
      let prepared = await commitmentCollect.prepare(request);
      const link = await this.linkFeeWallets?.ensure({
        client: prepared.client,
        txSigner: prepared.txSigner,
        unavailableBalance: prepared.txFeePlusTip + (prepared.unavailableBalance ?? 0n),
        requireHistory: true,
      });
      link?.registerDeferredFollowOnTx();
      try {
        const linkedRequest = { ...request, followOnFrom: link };
        if (link) {
          linkedRequest.accounts = getAccounts()
            .filter(hasAccountCollectWork)
            .map(account => account.address);
          prepared = await commitmentCollect.prepare(linkedRequest);
        }
        const info = await this.myVault.cosignQueue.add(() => commitmentCollect.submit(linkedRequest, prepared))
          .promise;
        return [info];
      } catch (error) {
        link?.registerDeferredFollowOnTx().reject(error);
        throw error;
      }
    })()
      .catch(error => {
        this.data.error = error instanceof Error ? error.message : String(error);
        throw error;
      })
      .finally(() => {
        this.data.submission = undefined;
      });
    const [info] = await this.data.submission;
    const vaultId = this.myVault.vaultId;
    if (vaultId) {
      void this.deliverCooperativeReleases()
        .catch(error => console.warn('[Collect] Unable to deliver cooperative release signatures', error))
        .finally(() => {
          void this.myVault.bitcoinLocks.cooperativeReleases.refresh({ vaultId, server: this.getServer() });
        });
    }
    void this.myVault.refreshBitcoinCosigns();
    return info;
  }

  public async collectVault({
    moveTo,
    accounts = [],
  }: {
    moveTo: MoveTo;
    accounts?: readonly string[];
  }): Promise<TransactionInfo<IVaultCollectMetadata | AccountCommitmentCollectMetadata> | undefined> {
    await this.waitForCommitment();

    const argonCollect = this.myVault.cosignQueue.add(async () => {
      const active = this.myVault.data.pendingCollectTxInfo;
      if (active && !active.isPostProcessed) return active;
      const pending = this.vaultCollect.getPending({ moveTo }) ?? this.councilCollect.getPending({ moveTo });
      if (pending) {
        if (pending.hasFailedPostProcessing) void this.onVaultCollect(pending).catch(() => undefined);
        return pending;
      }

      try {
        const prepared = await this.vaultCollect.prepare({ moveTo, accounts });
        let operation = this.vaultCollect;
        if (prepared.metadata.actionType === 'approveCouncil') operation = this.councilCollect;
        return await operation.submit({ moveTo, accounts }, prepared);
      } catch (error) {
        if (error instanceof NoVaultCollectWork) return;
        throw error;
      }
    }).promise;

    const cooperativeReleases = this.myVault.bitcoinLocks.cooperativeReleases;
    const [argonResult] = await Promise.allSettled([argonCollect, this.deliverCooperativeReleases()]);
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
    await this.waitForCommitment();
    await this.load();
    const combined = this.commitmentCollect?.getPendingForAccount(this.myVault.walletKeys.defaultArgonAddress);
    if (combined) {
      if (combined.hasFailedPostProcessing) this.commitmentCollect?.resume(combined);
      return [combined];
    }

    const transactions: TransactionInfo[] = [];
    const notice = this.myVault.collectBuilder.getNotice();
    const pendingVaultCollect =
      this.vaultCollect.getPending({ moveTo: MoveTo.DefaultArgon }) ??
      this.councilCollect.getPending({ moveTo: MoveTo.DefaultArgon });
    const submittedAccounts = new Set(pendingVaultCollect?.tx.metadataJson.accounts ?? []);
    if (pendingVaultCollect?.tx.metadataJson.actionType === 'collectRevenue') {
      submittedAccounts.add(this.myVault.walletKeys.defaultArgonAddress);
    }
    const accountsToCollect: string[] = [];
    for (const account of accounts) {
      const { address, earnings } = account;
      if (!earnings || submittedAccounts.has(address)) continue;

      const pending = this.accountCollect.getPendingForAccount(address);
      if (pending) {
        if (pending.hasFailedPostProcessing) this.accountCollect.resume(pending);
        if (!transactions.includes(pending)) transactions.push(pending);
        continue;
      }
      if (hasAccountCollectWork(account)) accountsToCollect.push(address);
    }

    if (
      this.myVault.createdVault &&
      (pendingVaultCollect ||
        (notice && (notice.collectRevenue > 0n || notice.signatureCount > 0 || notice.councilApprovalCount > 0)))
    ) {
      const info = await this.collectVault({
        moveTo: MoveTo.DefaultArgon,
        accounts: accountsToCollect,
      });
      if (info) {
        transactions.unshift(info);
        const metadata = info.tx.metadataJson;
        for (const address of metadata.accounts ?? []) submittedAccounts.add(address);
        if ('actionType' in info.tx.metadataJson && info.tx.metadataJson.actionType === 'collectRevenue')
          submittedAccounts.add(this.myVault.walletKeys.defaultArgonAddress);
      }
    }

    const remainingAccounts = accountsToCollect.filter(address => !submittedAccounts.has(address));
    if (remainingAccounts.length) {
      const txSigner = await this.myVault.walletKeys.getDefaultArgonSigner();
      const info = await this.accountCollect.submit({ txSigner, accounts: remainingAccounts });
      if (!transactions.includes(info)) transactions.push(info);
    }
    return transactions;
  }

  private async deliverCooperativeReleases(): Promise<void> {
    if (!this.myVault.createdVault) return;

    const releases = this.myVault.bitcoinLocks.cooperativeReleases;
    await releases.signAndDeliver({
      approved: releases.data.requests.filter(record => !record.verificationError),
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
    });
  }

  private async waitForCommitment(): Promise<void> {
    await this.wallets.data.commitmentSubmission;
    await this.transactionTracker.load();

    const commitment = this.transactionTracker.findLatestTxInfo(info => {
      if (info.tx.accountAddress !== this.myVault.walletKeys.defaultArgonAddress) return false;
      return (
        info.tx.extrinsicType === ExtrinsicType.AccountCommitmentSet ||
        info.tx.extrinsicType === ExtrinsicType.AccountCommitmentCollect
      );
    });
    if (!commitment) return;

    await commitment.waitForCanonicalInclusion();
  }

  private ensureNoPendingCollect(): void {
    const active = this.myVault.data.pendingCollectTxInfo;
    if (active && !active.isPostProcessed)
      throw new Error('Finish the pending Collect before changing your commitment.');

    if (
      this.vaultCollect.getPending({ moveTo: MoveTo.DefaultArgon }) ||
      this.councilCollect.getPending({ moveTo: MoveTo.DefaultArgon })
    ) {
      throw new Error('Finish the pending vault Collect before changing your commitment.');
    }

    if (this.commitmentCollect?.getPendingForAccount(this.myVault.walletKeys.defaultArgonAddress)) {
      throw new Error('Finish the pending commitment Collect before starting another.');
    }

    if (this.wallets.ownedAddresses.some(address => this.accountCollect.getPendingForAccount(address))) {
      throw new Error('Finish the pending account Collect before changing your commitment.');
    }
  }
}

function hasAccountCollectWork({ earnings }: IArgonAccountBalance): boolean {
  return (
    !!earnings &&
    (totalCollectArgons(earnings.available) > 0n ||
      earnings.available.miningMicronots > 0n ||
      earnings.canSettlePoolEarnings ||
      earnings.hasMoreIndexedEarnings)
  );
}
