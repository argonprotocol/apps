import { BitcoinLock, JsonExt, type ArgonClient } from '@argonprotocol/apps-core';
import type { SubmittableExtrinsic } from '@argonprotocol/mainchain';
import type { MyVault, IVaultFlexibleAssetChanges, IVaultFlexibleAssetMetadata } from '../MyVault.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import { getTransactionFailureMessage, type TransactionInfo } from '../TransactionInfo.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import { getMainchainClient } from '../../stores/mainchain.ts';
import {
  TransactionOperation,
  type TransactionOperationBuild,
  type PreparedTransactionOperation,
} from './TransactionOperation.ts';

export type VaultSetFlexibleAssetsInput = IVaultFlexibleAssetChanges & {
  client?: ArgonClient;
  delegateSetupTxs?: SubmittableExtrinsic[];
  followOnFrom?: TransactionInfo;
};

export class VaultSetFlexibleAssets extends TransactionOperation<
  VaultSetFlexibleAssetsInput,
  IVaultFlexibleAssetMetadata,
  TransactionOperationBuild<IVaultFlexibleAssetMetadata>
> {
  protected readonly extrinsicType = ExtrinsicType.VaultSetFlexibleAssets;

  constructor(
    private readonly myVault: MyVault,
    tracker: TransactionTracker,
  ) {
    super(tracker);
  }

  public override async submit(
    input: VaultSetFlexibleAssetsInput,
    prepared?: PreparedTransactionOperation<
      IVaultFlexibleAssetMetadata,
      TransactionOperationBuild<IVaultFlexibleAssetMetadata>
    >,
  ): Promise<TransactionInfo<IVaultFlexibleAssetMetadata>> {
    await this.transactionTracker.load();
    const previous = this.getPendingUpdate();
    if (previous && !getTransactionFailureMessage(previous) && !this.matches(input, previous)) {
      this.resume(previous);
      throw new Error(
        'Finish the previous flexible-asset update before applying different changes or preparing another invite.',
      );
    }
    return await super.submit(input, prepared);
  }

  public getPendingUpdate(): TransactionInfo<IVaultFlexibleAssetMetadata> | undefined {
    return this.getActiveTransactions(info => this.ownsTransaction(info)).sort((a, b) => b.tx.id - a.tx.id)[0];
  }

  protected ownsTransaction(info: TransactionInfo<IVaultFlexibleAssetMetadata>): boolean {
    return (
      info.tx.accountAddress === this.myVault.walletKeys.vaultingAddress &&
      (info.tx.metadataJson.vaultId === undefined ||
        info.tx.metadataJson.vaultId === this.myVault.createdVault?.vaultId)
    );
  }

  protected getOperationKey(input: VaultSetFlexibleAssetsInput): string {
    return `${this.myVault.walletKeys.vaultingAddress}:${JsonExt.stringify(this.getMetadata(input))}`;
  }

  protected matches(input: VaultSetFlexibleAssetsInput, info: TransactionInfo<IVaultFlexibleAssetMetadata>): boolean {
    if (!this.ownsTransaction(info)) return false;
    const { vaultId, includesDelegateSetup, bitcoinChanges, bondChanges } = this.getMetadata(input);
    const saved = info.tx.metadataJson;
    return (
      (saved.vaultId ?? vaultId) === vaultId &&
      !!saved.includesDelegateSetup === !!includesDelegateSetup &&
      JsonExt.stringify({
        bitcoinChanges: [...saved.bitcoinChanges].sort((a, b) => a.utxoId - b.utxoId),
        bondChanges: [...saved.bondChanges].sort((a, b) => a.bondLotId - b.bondLotId),
      }) === JsonExt.stringify({ bitcoinChanges, bondChanges })
    );
  }

  protected async build({
    bitcoinChanges,
    bondChanges,
    client,
    delegateSetupTxs,
    followOnFrom,
  }: VaultSetFlexibleAssetsInput): Promise<TransactionOperationBuild<IVaultFlexibleAssetMetadata>> {
    const vault = this.myVault.createdVault;
    if (!vault) throw new Error('Create your vault before managing flexible assets.');
    if (!bitcoinChanges.length && !bondChanges.length && !delegateSetupTxs?.length)
      throw new Error('Select at least one flexible asset change.');
    client ??= await getMainchainClient(false);
    const txSigner = await this.myVault.walletKeys.getVaultingSigner();

    for (const { lock } of bitcoinChanges) {
      if (
        lock.fundedSatoshis === 0n ||
        lock.vaultId !== vault.vaultId ||
        (await BitcoinLock.getReleaseRequest(client, lock.lockId))
      )
        throw new Error('This Bitcoin lock is no longer eligible to be flexible.');
      if (lock.ownerAccount !== txSigner.address)
        throw new Error('Only the Bitcoin lock owner can change its flexible status.');
    }
    for (const { lot } of bondChanges) {
      if (!lot.isOwn || lot.programType !== 'Vault' || lot.vaultId !== vault.vaultId || lot.isReleasing)
        throw new Error('This bond lot is no longer eligible to be flexible.');
      if (lot.owner !== txSigner.address) throw new Error('Only the bond lot owner can change its flexible status.');
    }

    const txs = [...(delegateSetupTxs ?? [])];
    for (const isFlexible of [true, false]) {
      for (const { lock } of bitcoinChanges.filter(change => change.isFlexible === isFlexible))
        txs.push(BitcoinLock.createSetFlexibleTx({ client, lockId: lock.lockId, isFlexible }));
      for (const { lot } of bondChanges.filter(change => change.isFlexible === isFlexible))
        txs.push(client.tx.treasury.setBondLotFlexible(lot.id, isFlexible));
    }
    return {
      client,
      txs,
      txSigner,
      metadata: this.getMetadata({ bitcoinChanges, bondChanges, delegateSetupTxs }),
      followOnFrom,
    };
  }

  protected async onFinalized(info: TransactionInfo<IVaultFlexibleAssetMetadata>): Promise<void> {
    const block = await info.getFinalizedBlock();
    await this.myVault.refreshFlexibleAssets({
      atLeastBlockNumber: block.blockNumber,
      includeDelegateSetup: info.tx.metadataJson.includesDelegateSetup ?? true,
    });
  }

  private getMetadata({
    bitcoinChanges,
    bondChanges,
    delegateSetupTxs,
  }: VaultSetFlexibleAssetsInput): IVaultFlexibleAssetMetadata {
    return {
      vaultId: this.myVault.vaultId ?? this.myVault.createdVault?.vaultId,
      includesDelegateSetup: delegateSetupTxs !== undefined,
      bitcoinChanges: bitcoinChanges
        .map(({ lock, isFlexible }) => ({ utxoId: lock.lockId, isBackfill: isFlexible }))
        .sort((a, b) => a.utxoId - b.utxoId),
      bondChanges: bondChanges
        .map(({ lot, isFlexible }) => ({ bondLotId: lot.id, isBackfill: isFlexible }))
        .sort((a, b) => a.bondLotId - b.bondLotId),
    };
  }
}
