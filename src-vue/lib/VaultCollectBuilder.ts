import {
  BitcoinLock,
  TreasuryPositions,
  Vault,
  bigIntMin,
  type ArgonClient,
  type ArgonCurrentQueryClient,
  type MoveTo,
  type IReleaseRequest,
  type IBitcoinLockFundingUtxo,
} from '@argonprotocol/apps-core';
import { u8aToHex, type SubmittableExtrinsic } from '@argonprotocol/mainchain';
import type { IMintingAuthorityAuthorizeMetadata } from './MintingAuthorities.ts';
import type { MyVault } from './MyVault.ts';
import type { IBitcoinLockRolloverTransaction } from '../interfaces/IBitcoinLocks.ts';
import { TxAttemptState } from './TransactionTracker.ts';
import type { BitcoinCooperativeReleases } from './BitcoinCooperativeReleases.ts';
import type { AccountCommitmentCollectMetadata } from './txs/AccountCommitment.collect.ts';
import type { AccountSecurityBatch } from './AccountSecurity.ts';

// Read-only display projection over the current chain and mailbox requests.
export interface IVaultBitcoinSigningRequest {
  kind: 'Lock' | 'Orphan' | 'Mailbox' | 'Rollover';
  lockId: number;
  ownerAccount: string;
  releaseRequest: IReleaseRequest;
  utxos: IBitcoinLockFundingUtxo[];
  mailbox?: BitcoinCooperativeReleases['data']['requests'][number];
  securitizationReleased?: bigint;
  verificationError?: string;
}

export type ICollectOrphanCosignMetadata = {
  lockId: number;
  ownerAccount: string;
  txid: string;
  vout: number;
  vaultSignatureHex: string;
};

export type IVaultCollectMetadata = {
  /** Commands before this publication schema already accounted for their fees. */
  collectionPublicationVersion?: 1;
  accounts?: readonly string[];
  vaultId: number;
  actionType: 'approveCouncil' | 'collectRevenue' | 'cosignBitcoin';
  councilApprovalCount?: number;
  expectedCollectRevenue: bigint;
  cosignedReleases: { lockId: number; releaseNumber: number }[];
  cosignedRollovers?: IBitcoinLockRolloverTransaction[];
  cosignedOrphanUtxos?: ICollectOrphanCosignMetadata[];
  moveTo: MoveTo;
};

export type IVaultCollectSubmission = {
  txs: SubmittableExtrinsic[];
  metadata: IVaultCollectMetadata;
};

export type IVaultCollectNotice = {
  isProcessing: boolean;
  collectRevenue: bigint;
  expiringCollectAmount: bigint;
  nextCollectDueDate: number;
  signatureCount: number;
  orphanSignatureCount: number;
  nextCosignDueDate: number;
  councilApprovalCount: number;
  authorizedTransferCount: number;
  authorizedTransferRewardAmount: bigint;
  pendingAuthorizedTransferCount: number;
  pendingAuthorizedTransferRewardAmount: bigint;
  signaturePenalty: bigint;
  earningsAmountMicrogons: bigint;
  amountAtRiskMicrogons: bigint;
  transactionCount: number;
  processing:
    | {
        actionType: IVaultCollectMetadata['actionType'];
        collectRevenue: bigint;
        signatureCount: number;
        councilApprovalCount: number;
      }
    | undefined;
};

export class VaultCollectBuilder {
  constructor(private readonly myVault: MyVault) {}

  public getBitcoinSigningRequests(): IVaultBitcoinSigningRequest[] {
    const releases: IVaultBitcoinSigningRequest[] = getManualPendingCosignEntries(this.myVault).flatMap(
      ([lockId, { lock, releaseRequest }]) => {
        if (!lock || !releaseRequest) return [];
        const request: IVaultBitcoinSigningRequest = {
          kind: 'Lock',
          lockId,
          ownerAccount: lock.ownerAccount,
          releaseRequest,
          utxos: lock.fundingUtxos,
        };
        // A full release frees the lock's collateral once Bitcoin confirms the spend.
        if (releaseRequest.changeSatoshis === 0n) {
          request.securitizationReleased = lock.securitizationCollateralMicrogons;
        }
        return [request];
      },
    );
    const orphans: IVaultBitcoinSigningRequest[] = this.myVault.data.pendingOrphanCosignRequests.flatMap(
      ({ ownerAccount, utxoRef, orphan }) => {
        if (orphan.lockId === undefined || !orphan.cosignRequest) return [];
        const { toScriptPubkey, bitcoinNetworkFee } = orphan.cosignRequest;
        return [
          {
            kind: 'Orphan',
            lockId: orphan.lockId,
            ownerAccount,
            releaseRequest: {
              toScriptPubkey: u8aToHex(toScriptPubkey),
              bitcoinNetworkFee,
              destinationSatoshis: orphan.satoshis - bitcoinNetworkFee,
              changeSatoshis: 0n,
            },
            utxos: [{ utxoRef: { txid: utxoRef.txid, vout: utxoRef.outputIndex }, satoshis: orphan.satoshis }],
          },
        ];
      },
    );
    const mailbox = this.myVault.bitcoinLocks.cooperativeReleases.data.requests.map(record => {
      const { request } = record;
      return {
        kind: 'Mailbox',
        lockId: request.lockId,
        ownerAccount: request.ownerAccount,
        releaseRequest: request,
        utxos: [
          { utxoRef: { txid: request.utxoRef.txid, vout: request.utxoRef.outputIndex }, satoshis: request.satoshis },
        ],
        mailbox: record,
        verificationError: record.verificationError,
      } satisfies IVaultBitcoinSigningRequest;
    });
    const rollovers = this.myVault.data.pendingRollovers.map(({ lock, successor, request }) => ({
      kind: 'Rollover' as const,
      lockId: lock.lockId,
      ownerAccount: lock.ownerAccount,
      releaseRequest: {
        bitcoinNetworkFee: request.bitcoinNetworkFee,
        destinationSatoshis: lock.fundedSatoshis - request.bitcoinNetworkFee,
        changeSatoshis: 0n,
        toScriptPubkey: successor.p2wshScriptHashHex,
      },
      utxos: lock.fundingUtxos,
    }));
    return [...releases, ...rollovers, ...orphans, ...mailbox];
  }

  public getNotice(): IVaultCollectNotice | null {
    const { myVault } = this;
    const manualPendingCosignEntries = getManualPendingCosignEntries(myVault);
    const pendingCollectMetadata = myVault.data.pendingCollectTxInfo?.tx.metadataJson;
    const processing = getPendingCollectProcessing(pendingCollectMetadata);

    const signaturePenalty = bigIntMin(
      manualPendingCosignEntries.reduce((sum, [, entry]) => sum + entry.targetValue, 0n),
      myVault.createdVault?.securitization ?? 0n,
    );

    const collectRevenue = myVault.data.pendingCollectRevenue;
    const returnSignatureCount = myVault.bitcoinLocks.cooperativeReleases.data.requests.filter(
      record => !record.verificationError,
    ).length;
    const rolloverSignatureCount = myVault.data.pendingRollovers.length;
    const chainSignatureCount =
      manualPendingCosignEntries.length + myVault.data.pendingOrphanCosignCount + rolloverSignatureCount;
    const signatureCount = chainSignatureCount + returnSignatureCount;
    const councilApprovalCount = myVault.globalCouncil.data.pendingApprovals.length;

    const pendingMintingAuthorizations = myVault.mintingAuthorities.data.pendingMintingAuthorizations;
    const authorizedTransferCount = pendingMintingAuthorizations.length;
    const authorizedTransferRewardAmount = pendingMintingAuthorizations.reduce(
      (sum, { mintingAuthorityTip, mintingAuthorityTipValueMicrogons }) =>
        sum + (mintingAuthorityTipValueMicrogons ?? mintingAuthorityTip),
      0n,
    );
    const pendingAuthorizeTxInfos = new Map<number, { metadataJson: IMintingAuthorityAuthorizeMetadata }>();
    for (const txInfo of myVault.mintingAuthorities.data.pendingMintingAuthorizeTxInfosByTransferId.values()) {
      if (txInfo.isPostProcessed) continue;
      pendingAuthorizeTxInfos.set(txInfo.tx.id, txInfo.tx);
    }

    let pendingAuthorizedTransferCount = 0;
    let pendingAuthorizedTransferRewardAmount = 0n;
    for (const { metadataJson } of pendingAuthorizeTxInfos.values()) {
      pendingAuthorizedTransferCount += metadataJson.authorizations.length;
      pendingAuthorizedTransferRewardAmount += metadataJson.authorizations.reduce(
        (sum, { mintingAuthorityTip, mintingAuthorityTipValueMicrogons }) =>
          sum + (mintingAuthorityTipValueMicrogons ?? mintingAuthorityTip),
        0n,
      );
    }

    const earningsAmountMicrogons = collectRevenue;
    const amountAtRiskMicrogons = myVault.data.expiringCollectAmount + signaturePenalty;
    const isProcessing = Boolean(processing || pendingAuthorizedTransferCount > 0);

    if (
      collectRevenue <= 0n &&
      signatureCount === 0 &&
      councilApprovalCount === 0 &&
      authorizedTransferCount === 0 &&
      !isProcessing
    ) {
      return null;
    }

    const hasCollectWork = collectRevenue > 0n || chainSignatureCount > 0;

    return {
      isProcessing,
      collectRevenue,
      expiringCollectAmount: myVault.data.expiringCollectAmount,
      nextCollectDueDate: myVault.data.nextCollectDueDate,
      signatureCount,
      orphanSignatureCount: myVault.data.pendingOrphanCosignCount,
      nextCosignDueDate: myVault.data.nextCosignDueDate,
      councilApprovalCount,
      authorizedTransferCount,
      authorizedTransferRewardAmount,
      pendingAuthorizedTransferCount,
      pendingAuthorizedTransferRewardAmount,
      signaturePenalty,
      earningsAmountMicrogons,
      amountAtRiskMicrogons,
      transactionCount: Number(hasCollectWork || councilApprovalCount > 0 || isProcessing) + authorizedTransferCount,
      processing,
    };
  }

  public async buildPendingSubmission(args: {
    client: ArgonClient;
    finalizedClient: ArgonCurrentQueryClient;
    moveTo: MoveTo;
    authentication?: AccountSecurityBatch;
  }): Promise<IVaultCollectSubmission | undefined> {
    const { myVault } = this;
    if (!myVault.createdVault) {
      throw new Error('No vault created to collect revenue');
    }

    const { client, finalizedClient, moveTo, authentication } = args;
    const vaultId = myVault.createdVault.vaultId;
    const { bitcoinTxs, cosignedReleases, cosignedRollovers, cosignedOrphanUtxos, pendingOrphanCosignCount } =
      await buildCollectBitcoinTxs({
        myVault,
        client,
        finalizedClient,
        vaultId,
      });

    const frameRevenues = await finalizedClient.query.vaults.revenuePerFrameByVault(vaultId);
    const expectedCollectRevenue = (frameRevenues ?? []).reduce(
      (total, frameRevenue) => total + frameRevenue.uncollectedRevenue,
      0n,
    );
    const pendingCouncilApprovals = await myVault.globalCouncil.refresh(finalizedClient);
    const hasUnsubmittedOrphanCosigns = pendingOrphanCosignCount > cosignedOrphanUtxos.length;
    const shouldCollectRevenue = expectedCollectRevenue > 0n && !hasUnsubmittedOrphanCosigns;
    const hasCollectWork = shouldCollectRevenue || bitcoinTxs.length > 0;
    const metadata = {
      vaultId,
      actionType: 'cosignBitcoin',
      expectedCollectRevenue,
      cosignedReleases,
      cosignedOrphanUtxos,
      moveTo,
      ...(cosignedRollovers.length ? { cosignedRollovers } : {}),
    } satisfies IVaultCollectMetadata;

    if (hasCollectWork) {
      const txs = [
        ...(await myVault.globalCouncil.buildApprovePendingGatewayUpdateTxs(
          client,
          pendingCouncilApprovals,
          authentication,
        )),
        ...bitcoinTxs,
      ];
      if (shouldCollectRevenue) {
        txs.push(TreasuryPositions.buildCollectTx(client));
      }
      return {
        txs,
        metadata: {
          ...metadata,
          actionType: shouldCollectRevenue ? 'collectRevenue' : 'cosignBitcoin',
          councilApprovalCount: pendingCouncilApprovals.length,
        },
      };
    }

    if (pendingCouncilApprovals.length > 0) {
      const txs = await myVault.globalCouncil.buildApprovePendingGatewayUpdateTxs(
        client,
        pendingCouncilApprovals,
        authentication,
      );
      return {
        txs,
        metadata: {
          ...metadata,
          actionType: 'approveCouncil',
          councilApprovalCount: pendingCouncilApprovals.length,
        },
      };
    }

    return undefined;
  }
}

function getManualPendingCosignEntries(myVault: MyVault) {
  return Array.from(myVault.data.pendingCosignLocksById.entries()).filter(([lockId]) => {
    return !myVault.data.myPendingBitcoinCosignTxInfosByLockId.has(lockId);
  });
}

function getPendingCollectProcessing(metadata?: IVaultCollectMetadata | AccountCommitmentCollectMetadata | null) {
  if (!metadata) return;
  const vaultMetadata = 'terms' in metadata ? metadata.vault : metadata;
  if (!vaultMetadata) return;

  return {
    actionType: vaultMetadata.actionType,
    collectRevenue: vaultMetadata.actionType === 'collectRevenue' ? vaultMetadata.expectedCollectRevenue : 0n,
    signatureCount: vaultMetadata.actionType === 'approveCouncil' ? 0 : getStoredCosignCount(vaultMetadata),
    councilApprovalCount: vaultMetadata.councilApprovalCount ?? 0,
  };
}

function getStoredCosignCount(
  metadata?: Pick<IVaultCollectMetadata, 'cosignedReleases' | 'cosignedOrphanUtxos' | 'cosignedRollovers'> | null,
): number {
  return (
    (metadata?.cosignedReleases.length ?? 0) +
    (metadata?.cosignedOrphanUtxos?.length ?? 0) +
    (metadata?.cosignedRollovers?.length ?? 0)
  );
}

async function buildCollectBitcoinTxs(args: {
  myVault: MyVault;
  client: ArgonClient;
  finalizedClient: ArgonCurrentQueryClient;
  vaultId: number;
}) {
  const { myVault, client, finalizedClient, vaultId } = args;
  const { lockIds, orphanCounts } = await Vault.getPendingCosigns(finalizedClient, vaultId);
  const bitcoinTxs: SubmittableExtrinsic[] = [];
  const cosignedReleases: { lockId: number; releaseNumber: number }[] = [];
  const cosignedRollovers: NonNullable<IVaultCollectMetadata['cosignedRollovers']> = [];
  for (const { lock, successor, request, acceptance, settlement } of await BitcoinLock.getRollovers({
    client: finalizedClient,
    vaultId,
  })) {
    if (settlement) continue;
    if (request.expectedTransactionId === acceptance?.request.expectedTransactionId) continue;
    const psbt = BitcoinLock.createRolloverPsbt({
      lock,
      successor,
      request,
      network: await myVault.getBitcoinNetwork(),
    });
    bitcoinTxs.push(
      BitcoinLock.createRolloverCosignTx({
        client,
        lockId: lock.lockId,
        expectedTransactionId: request.expectedTransactionId,
      }),
    );
    cosignedRollovers.push({
      lockId: lock.lockId,
      successorLockId: request.successorLockId,
      expectedTransactionId: request.expectedTransactionId,
      unsignedBitcoinTransaction: u8aToHex(psbt.unsignedTx),
    });
  }

  for (const lockId of lockIds) {
    const pendingRelease = await finalizedClient.query.bitcoinLocks.lockReleaseRequestsById(lockId);
    if (!pendingRelease) continue;

    const latestTxAttempt = await myVault.bitcoinLockCosign.findLatestAttempt(lockId, pendingRelease.releaseNumber);
    if (
      latestTxAttempt &&
      (latestTxAttempt.txAttemptState === TxAttemptState.Pending ||
        latestTxAttempt.txAttemptState === TxAttemptState.Finalized)
    ) {
      continue;
    }

    const vaultSignatureHexes = await myVault.createVaultSignatureHexesForRelease({
      lockId,
      releaseNumber: pendingRelease.releaseNumber,
      client: finalizedClient,
    });
    if (!vaultSignatureHexes) continue;

    bitcoinTxs.push(
      BitcoinLock.createReleaseCosignTx({
        client,
        lockId,
        vaultSignatureHexes,
      }),
    );
    cosignedReleases.push({ lockId, releaseNumber: pendingRelease.releaseNumber });
  }

  const orphanCosigns = await myVault.buildPendingOrphanCosignTxs({
    finalizedClient,
    submitClient: client,
    vaultId,
    orphanCounts,
  });

  bitcoinTxs.push(...orphanCosigns.map(x => x.tx));
  return {
    bitcoinTxs,
    cosignedReleases,
    cosignedRollovers,
    cosignedOrphanUtxos: orphanCosigns.map(x => x.metadata),
    pendingOrphanCosignCount: [...orphanCounts.values()].reduce((total, count) => total + count, 0),
  };
}
