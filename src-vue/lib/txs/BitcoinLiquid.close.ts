import {
  BitcoinFission,
  BitcoinLock,
  type Currency,
  type BlockWatch,
  type ArgonClient,
  type TxSigner,
} from '@argonprotocol/apps-core';

import type { BitcoinFissions } from '../BitcoinFissions.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import type { TransactionInfo } from '../TransactionInfo.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import { getMainchainClient } from '../../stores/mainchain.ts';
import {
  TransactionOperation,
  type PreparedTransactionOperation,
  type TransactionOperationBuild,
} from './TransactionOperation.ts';

export interface BitcoinLiquidCloseInput {
  liquidId: number;
  txSigner: TxSigner;
  tip?: bigint;
  client?: ArgonClient;
}

export interface IBitcoinLiquidCloseMetadata {
  liquidId: number;
  fissionIds: number[];
  redemptionAmount: bigint;
}

type BitcoinLiquidCloseBuild = TransactionOperationBuild<IBitcoinLiquidCloseMetadata> & {
  fissions: BitcoinFission[];
};

export class BitcoinLiquidClose extends TransactionOperation<
  BitcoinLiquidCloseInput,
  IBitcoinLiquidCloseMetadata,
  BitcoinLiquidCloseBuild
> {
  protected readonly extrinsicType = ExtrinsicType.BitcoinLiquidClose;

  constructor(
    private readonly fissions: BitcoinFissions,
    transactionTracker: TransactionTracker,
    private readonly currency: Currency,
    private readonly blockWatch: BlockWatch,
  ) {
    super(transactionTracker);
  }

  protected async build(args: BitcoinLiquidCloseInput): Promise<BitcoinLiquidCloseBuild> {
    const { liquidId, txSigner, tip, client: providedClient } = args;
    if (txSigner.address !== this.fissions.ownerAccount) {
      throw new Error('This Liquid belongs to a different account.');
    }

    const client = providedClient ?? (await getMainchainClient(false));
    const { api: snapshotClient } = await this.blockWatch.getLatestFinalizedSnapshot();
    const { fissions, blockedRepaymentLiquidIds } = await this.fissions.loadCurrentState(snapshotClient);
    if (blockedRepaymentLiquidIds.has(liquidId)) {
      throw new Error('A purchase is repaying this Liquid. Close will be available after it settles.');
    }

    const liquidFissions = fissions.filter(fission => fission.liquidId === liquidId && !fission.isReservedForRepayment);
    if (!liquidFissions.length) throw new Error(`Liquid #${liquidId} is unavailable from current chain state.`);
    const lockIds = [...new Set(liquidFissions.map(fission => fission.lockId))];
    const releaseRequests = await Promise.all(
      lockIds.map(lockId => BitcoinLock.getReleaseRequest(snapshotClient, lockId)),
    );
    if (releaseRequests.some(Boolean)) {
      throw new Error(
        "This Liquid's Bitcoin is updating internally. Close will be available when the update is complete.",
      );
    }

    const priceIndex = await this.currency.fetchPriceIndex(snapshotClient);
    const redemptionAmount = liquidFissions.reduce(
      (total, fission) => total + fission.calculateRedemptionAmount(priceIndex),
      0n,
    );

    return {
      client,
      fissions: liquidFissions,
      txs: liquidFissions.map(fission => BitcoinFission.createCloseTx({ client, fissionId: fission.fissionId })),
      txSigner,
      tip,
      unavailableBalance: redemptionAmount,
      metadata: {
        liquidId,
        fissionIds: liquidFissions.map(fission => fission.fissionId),
        redemptionAmount,
      },
    };
  }

  protected async beforeSubmit(
    prepared: PreparedTransactionOperation<IBitcoinLiquidCloseMetadata, BitcoinLiquidCloseBuild>,
  ): Promise<void> {
    const { api } = await this.blockWatch.getLatestFinalizedSnapshot();
    const restrictions = await BitcoinFission.getRepaymentRestrictions(api, this.fissions.ownerAccount);
    if (restrictions.blockedRepaymentLiquidIds.has(prepared.metadata.liquidId)) {
      throw new Error('A purchase is repaying this Liquid. Close will be available after it settles.');
    }
    const snapshots = await api.query.bitcoinFissions.fissionByOwnerAndId.multi(
      prepared.fissions.map(fission => [this.fissions.ownerAccount, fission.fissionId]),
    );
    for (const [index, fission] of prepared.fissions.entries()) {
      const snapshot = snapshots?.[index];
      const backingChanged =
        snapshot?.satoshis !== fission.satoshis || snapshot?.lastUpdatedArgonBlock !== fission.lastUpdatedArgonBlock;
      if (restrictions.reservedFissionIds.has(fission.fissionId) || backingChanged) {
        throw new Error('This Liquid changed. Review its close again before submitting.');
      }
    }
  }

  protected getOperationKey(args: BitcoinLiquidCloseInput): string {
    const { liquidId, txSigner } = args;
    return `${txSigner.address}:${liquidId}`;
  }

  protected matches(args: BitcoinLiquidCloseInput, txInfo: TransactionInfo<IBitcoinLiquidCloseMetadata>): boolean {
    const { liquidId, txSigner } = args;
    return txInfo.tx.accountAddress === txSigner.address && txInfo.tx.metadataJson.liquidId === liquidId;
  }

  public getPendingLiquidTxInfo(liquidId: number): TransactionInfo<IBitcoinLiquidCloseMetadata> | undefined {
    return this.getPendingTransaction(txInfo => txInfo.tx.metadataJson.liquidId === liquidId);
  }

  protected async onFinalized(txInfo: TransactionInfo<IBitcoinLiquidCloseMetadata>): Promise<void> {
    await this.transactionTracker.ensureStoredEvents(txInfo);
    await this.fissions.recordFinalizedTransaction(txInfo);
  }

  protected createInsufficientFundsError(
    prepared: PreparedTransactionOperation<IBitcoinLiquidCloseMetadata, BitcoinLiquidCloseBuild>,
  ): Error {
    return new Error(
      `You need ${prepared.metadata.redemptionAmount} microgons plus the transaction fee to close this Liquid.`,
    );
  }
}
