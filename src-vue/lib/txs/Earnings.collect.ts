import { JsonExt, MoveTo, TreasuryPositions, type TxSigner } from '@argonprotocol/apps-core';
import type { WalletsForArgon } from '../WalletsForArgon.ts';
import type { IAccountCollectionRecord } from '../db/AccountCollectionsTable.ts';
import type { MyVault } from '../MyVault.ts';
import type { IVaultCollectMetadata } from '../VaultCollectBuilder.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import { getTransactionFailureMessage, type TransactionInfo } from '../TransactionInfo.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import { getFinalizedClient, getMainchainClient } from '../../stores/mainchain.ts';
import { TransactionOperation, type TransactionOperationBuild } from './TransactionOperation.ts';
import { readVaultCollectedRevenue } from '../recovery/MyVault.ts';

export class NoVaultCollectWork extends Error {}

interface IVaultCollectInput {
  moveTo: MoveTo;
  accounts?: readonly string[];
}

export class VaultCollect extends TransactionOperation<
  IVaultCollectInput,
  IVaultCollectMetadata,
  TransactionOperationBuild<IVaultCollectMetadata>
> {
  constructor(
    private readonly myVault: MyVault,
    transactionTracker: TransactionTracker,
    private readonly wallets: WalletsForArgon,
    protected readonly extrinsicType: ExtrinsicType.VaultCollect | ExtrinsicType.CrosschainTransferApproveCouncil,
  ) {
    super(transactionTracker, {
      onPostProcessed: async info => {
        if (myVault.data.pendingCollectTxInfo?.tx.id === info.tx.id) myVault.data.pendingCollectTxInfo = null;
      },
    });
  }

  protected getOperationKey({ moveTo }: IVaultCollectInput): string {
    return `${this.myVault.walletKeys.vaultingAddress}:${moveTo}`;
  }

  protected matches(_input: IVaultCollectInput, info: TransactionInfo<IVaultCollectMetadata>): boolean {
    return info.tx.accountAddress === this.myVault.walletKeys.vaultingAddress;
  }

  protected ownsTransaction(info: TransactionInfo<IVaultCollectMetadata>): boolean {
    return info.tx.accountAddress === this.myVault.walletKeys.vaultingAddress;
  }

  protected async build({ moveTo, accounts = [] }: IVaultCollectInput) {
    if (!this.myVault.createdVault) throw new Error('No vault created to collect revenue');
    if (!this.myVault.metadata) throw new Error('No metadata available to collect revenue');
    const finalizedClient = await getFinalizedClient();
    const client = await getMainchainClient(false);
    const submission = await this.myVault.collectBuilder.buildPendingSubmission({ client, finalizedClient, moveTo });
    if (!submission) {
      const vaultId = this.myVault.createdVault.vaultId;
      const results = await Promise.allSettled([
        this.myVault.refreshFinalizedBitcoinCosignState(finalizedClient, vaultId),
        this.myVault.refreshFinalizedRevenueState(finalizedClient, vaultId),
      ]);
      for (const result of results) {
        if (result.status === 'rejected')
          console.warn('[Collect] Unable to refresh finalized vault state after no-op collection', result.reason);
      }
      throw new NoVaultCollectWork();
    }

    const txSigner = await this.myVault.walletKeys.getVaultingSigner();
    const collectAccounts = [...new Set(accounts)].filter(account => {
      return account !== txSigner.address || submission.metadata.actionType !== 'collectRevenue';
    });
    if (collectAccounts.length) {
      await TreasuryPositions.validateCollectAccounts(client, {
        recipient: txSigner.address,
        accounts: collectAccounts,
      });
    }
    const txs = [
      ...submission.txs,
      ...collectAccounts.map(account => {
        if (account === txSigner.address) return TreasuryPositions.buildCollectTx(client);
        return TreasuryPositions.buildCollectTx(client, { account });
      }),
    ];
    return {
      client,
      txs,
      txSigner,
      metadata: {
        ...submission.metadata,
        ...(accounts.length ? { accounts: [...new Set(accounts)] } : {}),
        collectionPublicationVersion: 1 as const,
      },
    };
  }

  protected async onSubmitted(info: TransactionInfo<IVaultCollectMetadata>): Promise<void> {
    this.myVault.data.pendingCollectTxInfo = info;
  }

  public override resume(info: TransactionInfo<IVaultCollectMetadata>): void {
    if (info.hasPendingPostProcessing) return;
    this.myVault.data.pendingCollectTxInfo = info;
    super.resume(info);
  }

  protected async getTransactionsToRestore(transactions: TransactionInfo<IVaultCollectMetadata>[]) {
    const restored: TransactionInfo<IVaultCollectMetadata>[] = [];
    const pendingAtLoad = new Set(this.transactionTracker.pendingBlockTxInfosAtLoad);
    const completed = await this.myVault.getCompletedCollectTransactions();
    const receipts = await this.wallets.readCollectionHistory();
    for (const info of transactions) {
      if (info.tx.accountAddress !== this.myVault.walletKeys.vaultingAddress) continue;
      if (
        info.tx.extrinsicType !== ExtrinsicType.VaultCollect &&
        info.tx.extrinsicType !== ExtrinsicType.CrosschainTransferApproveCouncil
      )
        continue;
      if (getTransactionFailureMessage(info)) continue;
      if (completed.has(info.tx.id)) {
        if (!info.tx.metadataJson.accounts?.length) continue;
        await this.transactionTracker.ensureStoredEvents(info);
        if (!hasMissingCollectionReceipt(info, receipts)) continue;
      }
      if (!pendingAtLoad.has(info)) {
        const metadata = info.tx.metadataJson;
        const nativeReceipt = info.tx.blockExtrinsicEventsJson?.some(
          stored =>
            'event' in stored && stored.event.section === 'treasuryPositions' && stored.event.method === 'Collected',
        );
        if (!metadata.collectionPublicationVersion && !nativeReceipt) continue;
      }
      restored.push(info);
    }
    return restored;
  }

  protected async onFinalized(info: TransactionInfo<IVaultCollectMetadata>): Promise<void> {
    await publishVaultCollectResult(this.myVault, this.wallets, this.transactionTracker, info, info.tx.metadataJson);
  }
}

export async function publishVaultCollectResult(
  myVault: MyVault,
  wallets: WalletsForArgon,
  transactionTracker: TransactionTracker,
  info: TransactionInfo,
  metadata: IVaultCollectMetadata,
): Promise<void> {
  await transactionTracker.ensureStoredEvents(info);
  const blockNumber = info.txResult.blockNumber ?? info.tx.blockHeight;
  const extrinsicIndex = info.tx.blockExtrinsicIndex ?? info.txResult.extrinsicIndex;
  if (blockNumber === undefined || extrinsicIndex === undefined)
    throw new Error('The finalized collection is missing its block identity; retry reconciliation.');
  const block = await wallets.blockWatch.getHeader(blockNumber);
  const { vaultId, cosignedReleases } = metadata;
  const requested = new Set(cosignedReleases.map(({ lockId, releaseNumber }) => `${lockId}:${releaseNumber}`));
  for (const event of info.txResult.events) {
    if (event.section !== 'bitcoinLocks' || event.method !== 'BitcoinUtxoCosigned') continue;
    const { lockId, releaseNumber, signatures } = event.data;
    if (lockId === undefined || releaseNumber === undefined) continue;
    if (!requested.has(`${lockId}:${releaseNumber}`) || !signatures?.length) continue;
    await myVault.bitcoinLocks.releases.applyVaultCosignResult({
      lockId,
      releaseNumber,
      vaultSignatures: [...signatures],
      cosignBlockNumber: blockNumber,
    });
  }
  const collectedEvent = info.txResult.events.find(
    event => event.section === 'vaults' && event.method === 'VaultCollected' && event.data.vaultId === vaultId,
  );
  let revenue: bigint | undefined;
  if (collectedEvent?.section === 'vaults' && collectedEvent.method === 'VaultCollected') {
    revenue = readVaultCollectedRevenue(collectedEvent);
  }
  await wallets.recordCollections(block, (await wallets.blockWatch.getEventsWithSpec(block)).events);
  await myVault.cosignBitcoinRollovers(metadata.cosignedRollovers ?? []);
  await myVault.applyCollectResult({ vaultId, revenue, block, extrinsicIndex, transaction: info.tx });
}

export function hasMissingCollectionReceipt(
  info: TransactionInfo,
  receipts: readonly IAccountCollectionRecord[],
): boolean {
  const settled = receipts.filter(
    receipt => receipt.blockNumber === info.tx.blockHeight && receipt.extrinsicIndex === info.tx.blockExtrinsicIndex,
  );
  const unmatchedPayments = [...settled];
  const unmatchedWithholding = [...settled];

  for (const event of info.txResult.events) {
    if (event.section !== 'treasuryPositions') continue;
    if (event.method !== 'Collected' && event.method !== 'RewardsWithheld') continue;

    const candidates = event.method === 'Collected' ? unmatchedPayments : unmatchedWithholding;
    const index = candidates.findIndex(receipt => {
      if (receipt.account !== event.data.account) return false;
      const amounts = event.method === 'Collected' ? receipt.amounts : receipt.withheld;
      return JsonExt.stringify(amounts) === JsonExt.stringify(event.data.amounts);
    });
    if (index < 0) return true;
    candidates.splice(index, 1);
  }
  return false;
}

export async function publishAccountCollectResult(
  wallets: WalletsForArgon,
  transactionTracker: TransactionTracker,
  info: TransactionInfo,
): Promise<void> {
  await transactionTracker.ensureStoredEvents(info);
  const blockNumber = info.txResult.blockNumber ?? info.tx.blockHeight;
  const extrinsicIndex = info.tx.blockExtrinsicIndex ?? info.txResult.extrinsicIndex;
  if (blockNumber === undefined || extrinsicIndex === undefined)
    throw new Error('The finalized collection is missing its block identity; retry reconciliation.');

  const block = await wallets.blockWatch.getHeader(blockNumber);
  await wallets.recordCollections(block, (await wallets.blockWatch.getEventsWithSpec(block)).events);
}

export interface IAccountCollectMetadata {
  accounts?: readonly string[];
}

interface IAccountCollectInput {
  txSigner: TxSigner;
  accounts: readonly string[];
}

export class AccountCollect extends TransactionOperation<
  IAccountCollectInput,
  IAccountCollectMetadata,
  TransactionOperationBuild<IAccountCollectMetadata>
> {
  protected readonly extrinsicType = ExtrinsicType.EarningsCollect;

  constructor(
    transactionTracker: TransactionTracker,
    private readonly wallets: WalletsForArgon,
  ) {
    super(transactionTracker);
  }

  public getPendingForAccount(address: string): TransactionInfo<IAccountCollectMetadata> | undefined {
    return this.getPendingTransaction(info => {
      if (!this.ownsTransaction(info)) return false;
      if (info.tx.metadataJson.accounts) return info.tx.metadataJson.accounts.includes(address);
      return info.tx.accountAddress === address;
    });
  }

  protected getOperationKey({ txSigner, accounts }: IAccountCollectInput): string {
    return `${txSigner.address}:${[...new Set(accounts)].sort().join(',')}`;
  }

  protected matches(
    { txSigner, accounts }: IAccountCollectInput,
    info: TransactionInfo<IAccountCollectMetadata>,
  ): boolean {
    if (!this.ownsTransaction(info) || info.tx.accountAddress !== txSigner.address) return false;
    const pendingAccounts = info.tx.metadataJson.accounts ?? [info.tx.accountAddress];
    return accounts.every(account => pendingAccounts.includes(account));
  }

  protected async build({ txSigner, accounts }: IAccountCollectInput) {
    const client = await getMainchainClient(false);
    const txs = accounts.map(account => {
      if (account === txSigner.address) return TreasuryPositions.buildCollectTx(client);
      return TreasuryPositions.buildCollectTx(client, { account });
    });
    await TreasuryPositions.validateCollectAccounts(client, { recipient: txSigner.address, accounts });
    return {
      client,
      txs,
      txSigner,
      metadata: { accounts },
    };
  }

  protected createInsufficientFundsError(): Error {
    return new Error('Add ARGN to your Internal App Wallet to pay the collection transaction fee.');
  }

  protected ownsTransaction(info: TransactionInfo): boolean {
    return this.wallets.ownedAddresses.includes(info.tx.accountAddress);
  }

  protected override async getTransactionsToRestore(transactions: TransactionInfo<IAccountCollectMetadata>[]) {
    const receipts = await this.wallets.readCollectionHistory();
    for (const info of transactions) {
      if (info.tx.isFinalized) await this.transactionTracker.ensureStoredEvents(info);
    }
    // A crash can leave a finalized receipt durable before its domain publication.
    return transactions.filter(info => {
      if (getTransactionFailureMessage(info)) return false;
      if (!info.tx.isFinalized) return true;
      return hasMissingCollectionReceipt(info, receipts);
    });
  }

  protected async onFinalized(info: TransactionInfo): Promise<void> {
    await publishAccountCollectResult(this.wallets, this.transactionTracker, info);
  }
}
