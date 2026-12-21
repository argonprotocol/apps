import {
  buildFeeWalletLink,
  supportsIndependentWalletAssociation,
  formatArgons,
  getVaultByOperator,
  readAccountCommitment,
  readAccountCommitmentProgramState,
  resolveAccountCommitmentDefaultAccount,
  SingleFileQueue,
  type ArgonClient,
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
        const supportsAssociation = supportsIndependentWalletAssociation(client);
        if (!supportsAssociation && (await readAccountCommitmentProgramState(finalized)) !== 'Active') return;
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
          if (!operator && !plannedWallets) return;
        }

        const account = await this.walletKeys.getDefaultArgonSigner();
        const txSigner = providedSigner ?? account;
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
            miningDefault === account.address &&
            proxyDefinitions[0].some(
              definition =>
                definition.delegate === proxy.address && definition.proxyType.type === 'MiningBidRealPaysFee',
            )
          )
            feeWallets.push(proxy);
        }
        if (!feeWallets.length) return;
        const wallets = [...new Map(feeWallets.map(wallet => [wallet.address, wallet])).values()];
        const groups = await Promise.all(
          wallets.map(wallet => resolveAccountCommitmentDefaultAccount(finalized, wallet.address)),
        );
        const missing = wallets.filter((_wallet, index) => groups[index] !== account.address);
        if (!missing.length) return;
        const pending = this.getPendingTransaction(info => this.ownsTransaction(info));
        if (pending) {
          if (pending.tx.accountAddress === txSigner.address) {
            if (missing.every(wallet => pending.tx.metadataJson.feeWallets.includes(wallet.address)))
              return { transaction: pending };
          }
          return { prerequisite: pending };
        }

        const histories = await Promise.all(
          [account, ...missing].map(wallet => readAccountCommitment(finalized, wallet.address)),
        );
        if (histories.some(snapshot => snapshot.status === 'history-incomplete')) {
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
}
