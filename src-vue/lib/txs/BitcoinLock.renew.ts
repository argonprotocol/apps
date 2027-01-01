import {
  BitcoinFission,
  BitcoinLock,
  Currency,
  type ArgonClient,
  type TxSigner,
  type Vault,
} from '@argonprotocol/apps-core';
import { BitcoinNetwork, Transaction } from '@argonprotocol/bitcoin';
import { u8aToHex } from '@polkadot/util';
import { sha256AsU8a } from '@polkadot/util-crypto';

import type { BitcoinFissions } from '../BitcoinFissions.ts';
import type { BitcoinSigner } from '../BitcoinSigner.ts';
import BitcoinLocks from '../BitcoinLocks.ts';
import { BITCOIN_BLOCK_MILLIS } from '../Env.ts';
import { getTransactionFailureMessage, type TransactionInfo } from '../TransactionInfo.ts';
import type { TransactionTracker } from '../TransactionTracker.ts';
import { ExtrinsicType } from '../db/TransactionsTable.ts';
import { getFinalizedClient, getMainchainClient } from '../../stores/mainchain.ts';
import { TransactionOperation, type TransactionOperationBuild } from './TransactionOperation.ts';

export interface BitcoinLockRenewInput {
  vault: Vault;
  lockId: number;
  feeRatePerSatVb?: bigint;
  bitcoinSigner: BitcoinSigner;
  txSigner: TxSigner;
  client?: ArgonClient;
  tip?: bigint;
}

export type IBitcoinLockRenewMetadata = Omit<ReturnType<typeof BitcoinLock.quoteRollover>, 'psbt'> & {
  lockId: number;
  expectedTransactionId: string;
};

type BitcoinLockRenewBuild = TransactionOperationBuild<IBitcoinLockRenewMetadata> & {
  lock: BitcoinLock;
  includesVaultCosign: boolean;
  quote: ReturnType<typeof BitcoinLock.quoteRollover>;
  currentExpirationAt: number;
  actionDueAt: number;
  newActionDueAt: number;
  expiresAt: number;
  renewalTermBlocks: number;
};

export class BitcoinLockRenewFeesExpiredError extends Error {
  constructor() {
    super('The renewal fees expired. Refresh the terms before continuing.');
  }
}

export class BitcoinLockRenew extends TransactionOperation<
  BitcoinLockRenewInput,
  IBitcoinLockRenewMetadata,
  BitcoinLockRenewBuild
> {
  protected readonly extrinsicType = ExtrinsicType.BitcoinRequestRenewal;

  constructor(
    private readonly fissions: BitcoinFissions,
    transactionTracker: TransactionTracker,
  ) {
    super(transactionTracker);
  }

  protected async build(input: BitcoinLockRenewInput): Promise<BitcoinLockRenewBuild> {
    const {
      vault,
      lockId,
      bitcoinSigner,
      txSigner,
      client: providedClient,
      tip: transactionTip,
      feeRatePerSatVb: providedFeeRate,
    } = input;
    if (txSigner.address !== this.fissions.ownerAccount)
      throw new Error('This Bitcoin lock belongs to a different wallet.');

    const client = providedClient ?? (await getMainchainClient(false));
    const snapshot = await getFinalizedClient(client);
    if (!BitcoinLock.hasRolloverState(snapshot))
      throw new Error('This network must be upgraded before Bitcoin locks can renew.');

    const lock = await BitcoinLock.get(snapshot, lockId);
    if (!lock?.isFunded) throw new Error('This Bitcoin lock no longer has confirmed funding to renew.');
    if (lock.ownerAccount !== txSigner.address) throw new Error('This Bitcoin lock belongs to a different wallet.');
    if (vault.vaultId !== lock.vaultId) throw new Error('The selected vault does not match this Bitcoin lock.');
    const rollovers = await BitcoinLock.getRollovers({ client: snapshot, vaultId: lock.vaultId, lockIds: [lockId] });
    if (rollovers.length) throw new Error('This Bitcoin lock already has a renewal in progress.');

    const [tip, minimumSatoshis, priceIndex, rateHistory, config] = await Promise.all([
      snapshot.query.bitcoinUtxos.confirmedBitcoinBlockTip(),
      snapshot.query.bitcoinLocks.minimumSatoshis(),
      Currency.fetchPriceIndex(snapshot),
      snapshot.query.bitcoinLocks.microgonPerBtcHistory(),
      BitcoinLock.getConfig(snapshot),
    ]);
    if (!tip) throw new Error('The confirmed Bitcoin height is unavailable. Try again.');
    const microgonsAtTargetPerBtc = rateHistory.at(-1)?.[1];
    if (microgonsAtTargetPerBtc === undefined) throw new Error('Bitcoin pricing is unavailable. Try again.');

    let lockFissions: Parameters<typeof BitcoinLock.quoteRollover>[0]['lockFissions'] = [];
    let repaymentRestrictions: Awaited<ReturnType<typeof BitcoinFission.getRepaymentRestrictions>> | undefined;
    if (lock.fissionedSatoshis > 0n) {
      repaymentRestrictions = await BitcoinFission.getRepaymentRestrictions(snapshot, this.fissions.ownerAccount);
      const fissionIds = await BitcoinFission.idsByLock(snapshot, lockId);
      const fissions = await snapshot.query.bitcoinFissions.fissionByOwnerAndId.multi(
        fissionIds.map(id => [this.fissions.ownerAccount, id]),
      );
      lockFissions = fissionIds.map((fissionId, index) => {
        const fission = fissions[index];
        if (!fission) throw new Error('This lock’s Liquid backing is incomplete. Refresh and try again.');
        return { ...fission, fissionId };
      });
    }
    const network = BitcoinNetwork[config.bitcoinNetwork.type];
    const expiresAt = Date.now() + 60_000;
    const feeRatePerSatVb = providedFeeRate ?? (await BitcoinLocks.getFeeRates(network)).medium.feeRate;
    const quote = BitcoinLock.quoteRollover({
      lock,
      lockFissions,
      repaymentRestrictions,
      currentBitcoinHeight: tip.blockHeight,
      consts: snapshot.consts,
      minimumSatoshis,
      network,
      feeRatePerSatVb,
      priceIndex,
      microgonsAtTargetPerBtc,
    });

    // Preparing signs locally; publishing the request still requires submit().
    BitcoinLock.createRolloverRequestTx({ client, lockId, quote, ownerSignatures: [] });
    const { psbt: unsignedPsbt, ...quotedValues } = quote;
    const psbt = Transaction.fromPSBT(unsignedPsbt.toPSBT());
    bitcoinSigner.signPsbt(psbt);
    const ownerSignatures = lock.fundingUtxos.map((_utxo, index) => {
      const signature = psbt.getInput(index).partialSig?.find(([pubkey]) => u8aToHex(pubkey) === lock.ownerPubkey);
      if (!signature) throw new Error('The holder could not sign every Bitcoin renewal input.');
      return signature[1];
    });
    const expectedTransactionId = u8aToHex(sha256AsU8a(sha256AsU8a(psbt.unsignedTx)));
    const txs = [BitcoinLock.createRolloverRequestTx({ client, lockId, quote, ownerSignatures })];
    const includesVaultCosign = vault.operatorAccountId === txSigner.address;
    if (includesVaultCosign) {
      txs.push(BitcoinLock.createRolloverCosignTx({ client, lockId, expectedTransactionId }));
    }

    const now = Date.now();
    const requestMarginMillis =
      config.lockReleaseCosignDeadlineFrames * config.ticksPerFrame * config.tickDurationMillis;
    const currentExpirationAt = now + (lock.vaultClaimHeight - tip.blockHeight) * BITCOIN_BLOCK_MILLIS;
    return {
      lock,
      includesVaultCosign,
      quote,
      client,
      txs,
      txSigner,
      tip: transactionTip,
      unavailableBalance: quote.redemptionAmount,
      includeExistentialDeposit: true,
      metadata: { ...quotedValues, lockId, expectedTransactionId },
      currentExpirationAt,
      actionDueAt: currentExpirationAt - requestMarginMillis,
      newActionDueAt: now + (quote.vaultClaimHeight - tip.blockHeight) * BITCOIN_BLOCK_MILLIS - requestMarginMillis,
      expiresAt,
      renewalTermBlocks: snapshot.consts.vaults.bitcoinLockDurationBlocks,
    };
  }

  protected async beforeSubmit(prepared: Awaited<ReturnType<BitcoinLockRenew['prepare']>>): Promise<void> {
    if (Date.now() >= prepared.expiresAt) throw new BitcoinLockRenewFeesExpiredError();
  }

  protected getOperationKey({ lockId, txSigner }: BitcoinLockRenewInput): string {
    return `${txSigner.address}:${lockId}`;
  }

  protected matches(
    { lockId, txSigner }: BitcoinLockRenewInput,
    txInfo: TransactionInfo<IBitcoinLockRenewMetadata>,
  ): boolean {
    return txInfo.tx.accountAddress === txSigner.address && txInfo.tx.metadataJson.lockId === lockId;
  }

  protected async onFinalized(txInfo: TransactionInfo<IBitcoinLockRenewMetadata>): Promise<void> {
    await this.transactionTracker.ensureStoredEvents(txInfo);
    const { lockId, expectedTransactionId } = txInfo.tx.metadataJson;
    const requested = txInfo.txResult.events.some(
      event =>
        event.section === 'bitcoinLocks' &&
        event.method === 'BitcoinLockRolloverRequested' &&
        event.data.lockId === lockId &&
        event.data.expectedTransactionId === expectedTransactionId,
    );
    if (!requested) throw new Error(`Bitcoin Lock #${lockId} finalized without its renewal request event.`);

    if (
      txInfo.txResult.events.some(
        event =>
          event.section === 'bitcoinFissions' && (event.method === 'FissionRepaid' || event.method === 'FissionClosed'),
      )
    ) {
      await this.fissions.recordFinalizedTransaction(txInfo);
    }
  }

  protected override async getTransactionsToRestore(transactions: TransactionInfo<IBitcoinLockRenewMetadata>[]) {
    const owned = transactions.filter(info => info.tx.accountAddress === this.fissions.ownerAccount);
    const restored = await super.getTransactionsToRestore(owned);
    const fissionsById = new Map(this.fissions.getRecords().map(fission => [fission.fissionId, fission]));
    const publishedRepayments = new Set(
      [...fissionsById.values()].flatMap(fission =>
        fission.repayments.map(repayment => `${fission.fissionId}:${repayment.blockHash}:${repayment.extrinsicIndex}`),
      ),
    );
    for (const info of owned) {
      if (!info.tx.isFinalized || getTransactionFailureMessage(info)) continue;
      await this.transactionTracker.ensureStoredEvents(info);
      const missingRepayment = info.txResult.events.some(event => {
        if (event.section !== 'bitcoinFissions') return false;
        if (event.method === 'FissionClosed') {
          const fission = fissionsById.get(event.data.fissionId);
          return (
            fission?.closedBlockHash !== info.tx.blockHash ||
            fission?.closedExtrinsicIndex !== info.tx.blockExtrinsicIndex
          );
        }
        if (event.method !== 'FissionRepaid') return false;
        return !publishedRepayments.has(`${event.data.fissionId}:${info.tx.blockHash}:${info.tx.blockExtrinsicIndex}`);
      });
      if (missingRepayment && !restored.includes(info)) restored.push(info);
    }
    return restored;
  }
}
