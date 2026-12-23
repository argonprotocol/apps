import {
  buildFeeWalletLink,
  supportsIndependentWalletAssociation,
  formatArgons,
  getVaultByOperator,
  readAccountCommitmentProgramState,
  resolveAccountCommitmentDefaultAccount,
  SingleFileQueue,
  type ArgonClient,
  type ArgonCurrentQueryClient,
  type TxSigner,
} from '@argonprotocol/apps-core';
import type { TransactionInfo } from '../TransactionInfo.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import type { WalletKeys } from '../WalletKeys.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import { getFinalizedClient, getMainchainClient } from '../../stores/mainchain.ts';
import {
  TransactionOperation,
  type PreparedTransactionOperation,
  type TransactionOperationBuild,
} from './TransactionOperation.ts';

interface LinkInput {
  client: ArgonClient;
  account: TxSigner;
  txSigner: TxSigner;
  feeWallets: readonly TxSigner[];
  unavailableBalance?: bigint;
  followOnFrom?: TransactionInfo;
}
export interface FeeWalletLinkMetadata {
  group?: string;
  feeWallets: readonly string[];
}

export class LinkFeeWallets extends TransactionOperation<
  LinkInput,
  FeeWalletLinkMetadata,
  TransactionOperationBuild<FeeWalletLinkMetadata>
> {
  protected readonly extrinsicType = ExtrinsicType.AccountSecurityLinkFeeWallets;
  private readonly ensureQueue = new SingleFileQueue();

  constructor(
    private readonly walletKeys: WalletKeys,
    transactionTracker: TransactionTracker,
  ) {
    super(transactionTracker);
  }

  public async ensure({
    client: providedClient,
    requireHistory = false,
    txSigner: providedSigner,
    feeWallets: plannedWallets,
    unavailableBalance,
    followOnFrom,
    onTransaction,
  }: {
    client?: ArgonClient;
    requireHistory?: boolean;
    txSigner?: TxSigner;
    feeWallets?: readonly TxSigner[];
    unavailableBalance?: bigint;
    followOnFrom?: TransactionInfo;
    onTransaction?: (transaction: TransactionInfo) => void | Promise<void>;
  } = {}): Promise<TransactionInfo<FeeWalletLinkMetadata> | undefined> {
    while (true) {
      const result = await this.ensureQueue.add(async () => {
        if (!this.walletKeys.canSign) return;

        await this.load();

        const client = providedClient ?? (await getMainchainClient(false));
        const finalized = await getFinalizedClient(client);
        const missingWallets = await this.getMissingFeeWallets(client, finalized, plannedWallets);
        if (!missingWallets.size) return;

        const account = await this.walletKeys.getDefaultArgonSigner();
        const txSigner = providedSigner ?? account;
        const missing = [...missingWallets.keys()];
        const pending = this.getPendingTransaction(info => this.ownsTransaction(info));
        if (pending) {
          if (pending.tx.accountAddress === txSigner.address) {
            if (missing.every(wallet => pending.tx.metadataJson.feeWallets.includes(wallet.address)))
              return { transaction: pending };
          }
          return { prerequisite: pending };
        }

        if (!(await this.hasCompleteHistory(finalized, missingWallets))) {
          if (requireHistory)
            throw new Error('Investment history for the account’s fee wallets is still being imported.');
          return;
        }

        const transaction = await this.submit({
          client,
          account,
          txSigner,
          feeWallets: missing,
          unavailableBalance,
          followOnFrom,
        });
        return { transaction };
      }).promise;
      if (!result) return;
      if ('transaction' in result) return result.transaction;

      await onTransaction?.(result.prerequisite);
      await result.prerequisite.waitForPostProcessing;
    }
  }

  public async assertHistoryReady({
    client: providedClient,
    feeWallets,
  }: Partial<Pick<LinkInput, 'client' | 'feeWallets'>> = {}): Promise<void> {
    if (!this.walletKeys.canSign) return;

    const client = providedClient ?? (await getMainchainClient(false));
    const finalized = await getFinalizedClient(client);
    const missing = await this.getMissingFeeWallets(client, finalized, feeWallets);
    if (!missing.size) return;

    if (!(await this.hasCompleteHistory(finalized, missing))) {
      throw new Error('Investment history for the account’s fee wallets is still being imported.');
    }
  }

  protected getOperationKey({ account, txSigner, feeWallets }: LinkInput): string {
    return `${account.address}:${txSigner.address}:${feeWallets
      .map(wallet => wallet.address)
      .sort()
      .join(',')}`;
  }

  protected matches(
    { account, txSigner, feeWallets }: LinkInput,
    info: TransactionInfo<FeeWalletLinkMetadata>,
  ): boolean {
    return (
      info.tx.accountAddress === txSigner.address &&
      (info.tx.metadataJson.group ?? info.tx.accountAddress) === account.address &&
      info.tx.metadataJson.feeWallets.toSorted().join(',') ===
        feeWallets
          .map(wallet => wallet.address)
          .sort()
          .join(',')
    );
  }

  protected ownsTransaction(info: TransactionInfo<FeeWalletLinkMetadata>): boolean {
    return (info.tx.metadataJson.group ?? info.tx.accountAddress) === this.walletKeys.defaultArgonAddress;
  }

  protected async build({
    client,
    account,
    txSigner,
    feeWallets,
    unavailableBalance,
    followOnFrom,
  }: LinkInput): Promise<TransactionOperationBuild<FeeWalletLinkMetadata>> {
    const header = await client.rpc.chain.getHeader();
    const tx = await buildFeeWalletLink({
      client,
      account,
      submitter: txSigner.address,
      feeWallets,
      expiresAt: header.number.toNumber() + 64,
    });

    return {
      client,
      txSigner,
      txs: [tx],
      unavailableBalance,
      includeExistentialDeposit: unavailableBalance !== undefined,
      metadata: { group: account.address, feeWallets: feeWallets.map(wallet => wallet.address) },
      followOnFrom,
    };
  }

  protected createInsufficientFundsError(
    prepared: PreparedTransactionOperation<FeeWalletLinkMetadata, TransactionOperationBuild<FeeWalletLinkMetadata>>,
  ): Error {
    if (prepared.unavailableBalance === undefined) return super.createInsufficientFundsError(prepared);

    const requiredBalance =
      prepared.unavailableBalance + prepared.txFeePlusTip + prepared.client.consts.balances.existentialDeposit;
    const shortfall = requiredBalance - prepared.availableBalance;
    return new Error(
      `Add at least ${formatArgons(((shortfall + 9_999n) / 10_000n) * 10_000n)} to your Internal App Wallet to cover fee-wallet linking and the following transaction.`,
    );
  }

  private async getMissingFeeWallets(
    client: ArgonClient,
    finalized: ArgonCurrentQueryClient,
    plannedWallets?: readonly TxSigner[],
  ): Promise<Map<TxSigner, string>> {
    const supportsAssociation = supportsIndependentWalletAssociation(client);
    if (!supportsAssociation && (await readAccountCommitmentProgramState(finalized)) !== 'Active') return new Map();
    if (supportsAssociation) {
      const operator = await finalized.query.operationalAccounts.operationalAccounts(
        this.walletKeys.operationalAddress,
      );
      if (
        operator &&
        (operator.vaultAccount !== this.walletKeys.defaultArgonAddress ||
          operator.miningAccount !== this.walletKeys.miningBotAddress)
      ) {
        throw new Error(
          'The registered operator uses different primary wallets. Restore those wallets before completing registration.',
        );
      }
      if (!operator && !plannedWallets) return new Map();
    }

    const feeWallets: TxSigner[] = [...(plannedWallets ?? [])];
    if (supportsAssociation) {
      feeWallets.push(
        ...(await Promise.all([
          this.walletKeys.getOperationalSigner(),
          this.walletKeys.getMiningBotSigner(),
          this.walletKeys.getVaultDelegateSigner(),
          this.walletKeys.getMiningBidProxySigner(),
        ])),
      );
    } else if (!plannedWallets) {
      const [delegate, proxy, vault, proxyDefinitions, miningDefault] = await Promise.all([
        this.walletKeys.getVaultDelegateSigner(),
        this.walletKeys.getMiningBidProxySigner(),
        getVaultByOperator({ client: finalized, operatorAddress: this.walletKeys.vaultingAddress }),
        finalized.query.proxy.proxies(this.walletKeys.miningBotAddress),
        resolveAccountCommitmentDefaultAccount(finalized, this.walletKeys.miningBotAddress),
      ]);
      if (vault?.delegateAccountId === delegate.address) feeWallets.push(delegate);
      if (
        miningDefault === this.walletKeys.defaultArgonAddress &&
        proxyDefinitions[0].some(
          definition => definition.delegate === proxy.address && definition.proxyType.type === 'MiningBidRealPaysFee',
        )
      )
        feeWallets.push(proxy);
    }
    if (!feeWallets.length) return new Map();
    const wallets = [...new Map(feeWallets.map(wallet => [wallet.address, wallet])).values()];
    const groups = await Promise.all(
      wallets.map(wallet => resolveAccountCommitmentDefaultAccount(finalized, wallet.address)),
    );
    const missing = new Map<TxSigner, string>();
    for (const [index, wallet] of wallets.entries()) {
      const group = groups[index];
      if (group === null) throw new Error('Wallet financial membership is unavailable. Retry association.');
      if (group !== this.walletKeys.defaultArgonAddress) missing.set(wallet, group);
    }
    return missing;
  }

  private async hasCompleteHistory(
    finalized: ArgonCurrentQueryClient,
    missing: ReadonlyMap<TxSigner, string>,
  ): Promise<boolean> {
    const defaultAccount = await resolveAccountCommitmentDefaultAccount(finalized, this.walletKeys.defaultArgonAddress);
    if (defaultAccount === null) throw new Error('Wallet financial membership is unavailable. Retry association.');
    const groups = [...new Set([defaultAccount, ...missing.values()])];
    const [globalHistoryStartBlock, records] = await Promise.all([
      finalized.query.accountCommitments.investmentHistoryBackfilledToBlock(),
      finalized.query.accountCommitments.commitmentsByDefaultAccount.multi(groups),
    ]);
    if (!records) throw new Error('Investment history is unavailable. Retry wallet association.');
    return records.every(record => (record.investmentHistoryBackfilledToBlock ?? globalHistoryStartBlock) === 0);
  }
}
