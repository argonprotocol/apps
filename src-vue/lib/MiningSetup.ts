import {
  type ArgonClient,
  bigIntMax,
  bigIntMin,
  MINING_BID_PROXY_FEE_FLOAT,
  MINING_BID_FEE_RESERVE,
  type MiningBidProxySetupMetadata,
  MoveFrom,
  MoveTo,
  MoveToken,
} from '@argonprotocol/apps-core';

import { getMainchainClient } from '../stores/mainchain.ts';
import type { Config } from './Config.ts';
import { getTransactionFailureMessage, type TransactionInfo } from './TransactionInfo.ts';
import { TxAttemptState, type TransactionTracker } from './TransactionTracker.ts';
import type { IWallet } from './Wallet.ts';
import {
  existentialDepositMicrogons,
  existentialDepositMicronots,
  getSpendableDefaultArgonMicrogons,
} from './WalletForArgon.ts';
import { ExtrinsicType } from './db/TransactionsTable.ts';
import type { WalletKeys } from './WalletKeys.ts';
import { BootstrapRecovery } from './BootstrapRecovery.ts';
import { BalanceTransfer, type IAssetsToMove, type ITransactionMoveMetadata } from './txs/Balance.transfer.ts';
import type { MiningBidProxySetup } from './txs/MiningBidProxy.setup.ts';
import type { FeeWalletLinkMetadata, LinkFeeWallets } from './txs/AccountSecurity.linkFeeWallets.ts';

export interface MiningSetupInput {
  defaultWallet: IWallet;
  miningBotWallet: IWallet;
  client?: ArgonClient;
}

export type MiningSetupResult =
  | {
      kind: 'transaction';
      txInfo: TransactionInfo;
      waitForCompletion: Promise<void>;
    }
  | { kind: 'ready' }
  | { kind: 'noSpendableFundsToSweep' }
  | { kind: 'blocked'; error: string };

export type MiningProxySetupResult = Exclude<MiningSetupResult, { kind: 'noSpendableFundsToSweep' }>;

export class MiningSetup {
  private readonly fundingTransfer: BalanceTransfer;
  private ensurePromise?: Promise<MiningSetupResult>;
  private proxySetupPromise?: Promise<MiningProxySetupResult>;

  constructor(
    private readonly walletKeys: WalletKeys,
    private readonly transactionTracker: TransactionTracker,
    private readonly proxySetup: MiningBidProxySetup,
    private readonly config: Config,
    private readonly linkFeeWallets: LinkFeeWallets,
  ) {
    this.fundingTransfer = new BalanceTransfer(walletKeys, transactionTracker, {
      ownsTransfer: txInfo => this.isFundingTransfer(txInfo),
      onFinalized: txInfo => this.completeFunding(txInfo),
    });
  }

  public async load(): Promise<void> {
    await Promise.all([this.fundingTransfer.load(), this.proxySetup.load()]);
  }

  public async ensure(input: MiningSetupInput): Promise<MiningSetupResult> {
    if (this.ensurePromise) return await this.ensurePromise;

    const promise = this.ensureInner(input);
    this.ensurePromise = promise;
    try {
      return await promise;
    } finally {
      if (this.ensurePromise === promise) this.ensurePromise = undefined;
    }
  }

  public async ensureProxyReady(client?: ArgonClient): Promise<MiningProxySetupResult> {
    if (this.proxySetupPromise) return await this.proxySetupPromise;
    const promise = (async () => {
      client ??= await getMainchainClient(false);
      const first = await this.prepareProxySetup(client);
      if (first.kind !== 'transaction') return first;
      return { ...first, waitForCompletion: this.completeProxySetup(first, client) };
    })();
    this.proxySetupPromise = promise;

    const clear = () => {
      if (this.proxySetupPromise === promise) this.proxySetupPromise = undefined;
    };
    void promise.then(result => {
      if (result.kind === 'transaction') void result.waitForCompletion.then(clear, clear);
      else clear();
    }, clear);

    return await promise;
  }

  private async ensureInner(input: MiningSetupInput): Promise<MiningSetupResult> {
    await this.load();

    const recoveredFunding = await this.findIncompleteFundingTransaction();
    if (recoveredFunding) {
      if (recoveredFunding.tx.isFinalized && !recoveredFunding.hasPendingPostProcessing) {
        await this.publishServerBootstrap(input.client);
        const proxySetup = await this.ensureLinkedProxySetup(recoveredFunding, input.client);
        if (proxySetup.kind === 'ready') return proxySetup;
        if (proxySetup.kind === 'blocked') return proxySetup;
        return {
          kind: 'transaction',
          txInfo: proxySetup.txInfo,
          waitForCompletion: proxySetup.waitForCompletion,
        };
      }

      this.fundingTransfer.resume(recoveredFunding);
      return this.trackFunding(recoveredFunding);
    }

    const funding = await this.createFunding(input);
    if (funding.kind !== 'funding') {
      if (funding.kind === 'blocked') return funding;
      if (funding.kind === 'noSpendableFundsToSweep') {
        const { miningBotWallet } = input;
        const config = this.config;
        if (
          miningBotWallet.availableMicrogons + miningBotWallet.reservedMicrogons <
          config.biddingRules.initialMicrogonRequirement
        ) {
          return funding;
        }
        if (
          miningBotWallet.availableMicronots + miningBotWallet.reservedMicronots <
          config.biddingRules.initialMicronotRequirement
        ) {
          return funding;
        }
      }

      await this.publishServerBootstrap(input.client);
      const proxySetup = await this.ensureProxyReady(input.client);
      if (proxySetup.kind === 'ready') return proxySetup;
      if (proxySetup.kind === 'blocked') return proxySetup;
      return {
        kind: 'transaction',
        txInfo: proxySetup.txInfo,
        waitForCompletion: proxySetup.waitForCompletion,
      };
    }

    const txInfo = await this.fundingTransfer.submit({
      moveFrom: MoveFrom.DefaultArgon,
      moveTo: MoveTo.MiningBot,
      assetsToMove: funding.assetsToMove,
      workflow: 'miningSetup',
      client: funding.client,
    });
    return this.trackFunding(txInfo);
  }

  private async prepareProxySetup(
    client?: ArgonClient,
    followOnFrom?: TransactionInfo,
  ): Promise<MiningProxySetupResult> {
    await Promise.all([this.linkFeeWallets.load(), this.proxySetup.load()]);
    const proxy = await this.walletKeys.getMiningBidProxySigner();
    const attempts = this.transactionTracker.data.txInfos
      .filter(info => {
        if (info.tx.extrinsicType === ExtrinsicType.MiningBidProxySetup) {
          return info.tx.accountAddress === this.walletKeys.miningBotAddress;
        }
        if (info.tx.extrinsicType !== ExtrinsicType.AccountSecurityLinkFeeWallets) return false;
        const metadata = info.tx.metadataJson as FeeWalletLinkMetadata;
        return (
          (metadata.group ?? info.tx.accountAddress) === this.walletKeys.defaultArgonAddress &&
          metadata.feeWallets.includes(proxy.address)
        );
      })
      .toSorted((left, right) => right.tx.id - left.tx.id);

    let pending = attempts.find(info => {
      if (getTransactionFailureMessage(info)) return false;
      if (info.tx.isFinalized || info.txResult.isFinalized) return info.hasPendingPostProcessing;
      return true;
    });
    if (pending) {
      while (true) {
        const parent = attempts.find(info => info.tx.followOnTxId === pending!.tx.id);
        if (!parent) break;
        if (getTransactionFailureMessage(parent) && parent.tx.extrinsicType === pending.tx.extrinsicType) {
          const parentPhase = (parent.tx.metadataJson as MiningBidProxySetupMetadata).phase;
          const childPhase = (pending.tx.metadataJson as MiningBidProxySetupMetadata).phase;
          if (!parentPhase || parentPhase === childPhase) break;
        }
        pending = parent;
      }
      return { kind: 'transaction', txInfo: pending, waitForCompletion: pending.waitForPostProcessing };
    }

    const { client: setupClient, fundingAccount, proxySetup } = await this.proxySetup.plan(client);
    if (proxySetup.kind === 'insufficientFunds') return { kind: 'blocked', error: proxySetup.error };

    let root: TransactionInfo | undefined;
    let tail = followOnFrom;
    try {
      const registration =
        proxySetup.kind === 'tx' ? proxySetup.steps.find(step => step.metadata.phase === 'register') : undefined;
      if (registration) {
        tail?.registerDeferredFollowOnTx();
        root = await this.proxySetup.submit({
          client: setupClient,
          fundingAccount,
          proxySetup: registration,
          followOnFrom: tail,
        });
        tail = root;
        if (getTransactionFailureMessage(root)) {
          return { kind: 'transaction', txInfo: root, waitForCompletion: root.waitForPostProcessing };
        }
      }

      tail?.registerDeferredFollowOnTx();
      const link = await this.linkFeeWallets.ensure({
        client: setupClient,
        requireHistory: true,
        txSigner: fundingAccount,
        feeWallets: [proxy],
        followOnFrom: tail,
      });
      if (link) {
        root ??= link;
        tail = link;
        if (getTransactionFailureMessage(link)) {
          return { kind: 'transaction', txInfo: root, waitForCompletion: root.waitForPostProcessing };
        }
      }

      const funding =
        proxySetup.kind === 'tx' ? proxySetup.steps.find(step => step.metadata.phase === 'fund') : undefined;
      if (funding) {
        tail?.registerDeferredFollowOnTx();
        const funded = await this.proxySetup.submit({
          client: setupClient,
          fundingAccount,
          proxySetup: funding,
          followOnFrom: tail,
        });
        root ??= funded;
        tail = funded;
      }
      if (!root) return { kind: 'ready' };
      return { kind: 'transaction', txInfo: root, waitForCompletion: root.waitForPostProcessing };
    } catch (error) {
      tail?.registerDeferredFollowOnTx().reject(error);
      throw error;
    }
  }

  private async completeProxySetup(
    current: Extract<MiningProxySetupResult, { kind: 'transaction' }>,
    client?: ArgonClient,
  ): Promise<void> {
    const steps: TransactionInfo[] = [];
    let tail = current.txInfo;
    while (true) {
      steps.push(tail);
      if (!tail.tx.followOnTxId) break;
      const next = await tail.followOnTxInfo;
      if (!next) break;
      tail = next;
    }
    const intent = this.transactionTracker.createIntentForFollowOnTx(tail);
    try {
      await Promise.all(steps.map(info => info.waitForPostProcessing));
      const next = await this.prepareProxySetup(client, tail);
      if (next.kind === 'blocked') throw new Error(next.error);
      if (next.kind === 'ready') {
        intent.resolve(undefined);
        await tail.followOnTxInfo;
        return;
      }

      intent.resolve(next.txInfo);
      await tail.followOnTxInfo;
      await this.completeProxySetup(next, client);
    } catch (error) {
      intent.reject(error);
      throw error;
    }
  }

  private async createFunding(
    input: MiningSetupInput,
  ): Promise<
    | { kind: 'funding'; assetsToMove: IAssetsToMove; client: ArgonClient }
    | { kind: 'ready' }
    | { kind: 'noSpendableFundsToSweep' }
    | { kind: 'blocked'; error: string }
  > {
    const { defaultWallet, miningBotWallet } = input;
    const config = this.config;
    const spendableMicrogons = getSpendableDefaultArgonMicrogons(defaultWallet.availableMicrogons);
    const spendableMicronots = bigIntMax(defaultWallet.availableMicronots - existentialDepositMicronots, 0n);
    const requiredMicrogons = bigIntMax(
      config.biddingRules.initialMicrogonRequirement +
        MINING_BID_FEE_RESERVE +
        MINING_BID_PROXY_FEE_FLOAT -
        (miningBotWallet.availableMicrogons + miningBotWallet.reservedMicrogons),
      0n,
    );
    const requiredMicronots = bigIntMax(
      config.biddingRules.initialMicronotRequirement -
        (miningBotWallet.availableMicronots + miningBotWallet.reservedMicronots),
      0n,
    );
    if (requiredMicrogons === 0n && requiredMicronots === 0n) return { kind: 'ready' };

    const requestedAssets: IAssetsToMove = {};
    if (spendableMicrogons > 0n && requiredMicrogons > 0n) {
      requestedAssets[MoveToken.ARGN] = bigIntMin(requiredMicrogons, spendableMicrogons);
    }
    if (spendableMicronots > 0n && requiredMicronots > 0n) {
      requestedAssets[MoveToken.ARGNOT] = bigIntMin(requiredMicronots, spendableMicronots);
    }
    if (!requestedAssets[MoveToken.ARGN] && !requestedAssets[MoveToken.ARGNOT]) {
      return { kind: 'noSpendableFundsToSweep' };
    }

    const client = input.client ?? (await getMainchainClient(false));
    let transactionFeeMicrogons: bigint;
    try {
      transactionFeeMicrogons = await this.fundingTransfer.estimateFee({
        moveFrom: MoveFrom.DefaultArgon,
        moveTo: MoveTo.MiningBot,
        assetsToMove: requestedAssets,
        client,
      });
    } catch (error) {
      console.error('[MiningSetup] Unable to calculate funding fee', error);
      return { kind: 'blocked', error: 'Unable to calculate transaction fee.' };
    }
    if (transactionFeeMicrogons > defaultWallet.availableMicrogons) {
      return { kind: 'blocked', error: 'Your wallet has insufficient funds for this transaction.' };
    }

    let assetsToMove: IAssetsToMove = {};
    const microgonsAfterFee = bigIntMin(
      requestedAssets[MoveToken.ARGN] ?? 0n,
      bigIntMax(spendableMicrogons - transactionFeeMicrogons, 0n),
    );
    if (microgonsAfterFee >= existentialDepositMicrogons) assetsToMove[MoveToken.ARGN] = microgonsAfterFee;

    if (requestedAssets[MoveToken.ARGNOT]) {
      if (requestedAssets[MoveToken.ARGN] && !assetsToMove[MoveToken.ARGN]) {
        assetsToMove = { [MoveToken.ARGNOT]: requestedAssets[MoveToken.ARGNOT] };
        try {
          transactionFeeMicrogons = await this.fundingTransfer.estimateFee({
            moveFrom: MoveFrom.DefaultArgon,
            moveTo: MoveTo.MiningBot,
            assetsToMove,
            client,
          });
        } catch (error) {
          console.error('[MiningSetup] Unable to calculate ARGNOT-only funding fee', error);
          return { kind: 'blocked', error: 'Unable to calculate transaction fee.' };
        }
        if (transactionFeeMicrogons > defaultWallet.availableMicrogons) {
          return { kind: 'blocked', error: 'Your wallet has insufficient funds for this transaction.' };
        }
      } else {
        assetsToMove[MoveToken.ARGNOT] = requestedAssets[MoveToken.ARGNOT];
      }
    }
    if (!assetsToMove[MoveToken.ARGN] && !assetsToMove[MoveToken.ARGNOT]) {
      return { kind: 'noSpendableFundsToSweep' };
    }

    return { kind: 'funding', assetsToMove, client };
  }

  private trackFunding(txInfo: TransactionInfo<ITransactionMoveMetadata>): MiningSetupResult {
    return {
      kind: 'transaction',
      txInfo,
      waitForCompletion: txInfo.waitForPostProcessing,
    };
  }

  private async completeFunding(txInfo: TransactionInfo<ITransactionMoveMetadata>): Promise<void> {
    await this.publishServerBootstrap();
    const proxySetup = await this.ensureLinkedProxySetup(txInfo);
    if (proxySetup.kind === 'blocked') throw new Error(proxySetup.error);
    if (proxySetup.kind === 'ready') return;
    await proxySetup.waitForCompletion;
  }

  private async publishServerBootstrap(client?: ArgonClient): Promise<void> {
    if (!this.config.isServerInstalled) return;
    await new BootstrapRecovery(this.walletKeys).publishOwnServer({
      config: this.config,
      client: client ?? (await getMainchainClient(false)),
      transactionTracker: this.transactionTracker,
    });
  }

  private async ensureLinkedProxySetup(
    fundingTxInfo: TransactionInfo<ITransactionMoveMetadata>,
    client?: ArgonClient,
  ): Promise<MiningProxySetupResult> {
    const linkedTxInfo = (await fundingTxInfo.followOnTxInfo) as
      | TransactionInfo<MiningBidProxySetupMetadata>
      | undefined;
    if (linkedTxInfo && !getTransactionFailureMessage(linkedTxInfo)) {
      const step = {
        kind: 'transaction' as const,
        txInfo: linkedTxInfo,
        waitForCompletion: linkedTxInfo.waitForPostProcessing,
      };
      return { ...step, waitForCompletion: this.completeProxySetup(step, client) };
    }

    const proxySetup = await this.ensureProxyReady(client);
    if (proxySetup.kind !== 'transaction') return proxySetup;

    this.transactionTracker.createIntentForFollowOnTx(fundingTxInfo).resolve(proxySetup.txInfo);
    await fundingTxInfo.followOnTxInfo;
    return proxySetup;
  }

  private async findIncompleteFundingTransaction(): Promise<TransactionInfo<ITransactionMoveMetadata> | undefined> {
    const fundingTransactions = this.transactionTracker.data.txInfos.filter(txInfo => {
      return (
        txInfo.tx.extrinsicType === ExtrinsicType.Transfer &&
        this.isFundingTransfer(txInfo as TransactionInfo<ITransactionMoveMetadata>)
      );
    }) as TransactionInfo<ITransactionMoveMetadata>[];
    const latest = fundingTransactions.reduce<TransactionInfo<ITransactionMoveMetadata> | undefined>(
      (selected, txInfo) => (!selected || txInfo.tx.id > selected.tx.id ? txInfo : selected),
      undefined,
    );
    if (!latest) return;

    if (latest.tx.followOnTxId) {
      const followOn = this.transactionTracker.data.txInfos.find(txInfo => txInfo.tx.id === latest.tx.followOnTxId);
      if (
        !followOn ||
        getTransactionFailureMessage(followOn) ||
        !followOn.tx.isFinalized ||
        followOn.hasPendingPostProcessing
      ) {
        return latest;
      }
      return;
    }

    const newerProxySetup = this.transactionTracker.data.txInfos.some(
      txInfo => txInfo.tx.extrinsicType === ExtrinsicType.MiningBidProxySetup && txInfo.tx.id > latest.tx.id,
    );
    if (newerProxySetup) return;

    const state = await this.transactionTracker.getTxAttemptState(latest, 2);
    if (state === TxAttemptState.Pending || latest.tx.isFinalized) return latest;
  }

  private isFundingTransfer(txInfo: TransactionInfo<ITransactionMoveMetadata>): boolean {
    const metadata = txInfo.tx.metadataJson;
    return Boolean(
      metadata &&
        !getTransactionFailureMessage(txInfo) &&
        (metadata.workflow === 'miningSetup' ||
          (!metadata.workflow &&
            !metadata.allocationChange &&
            metadata.moveFrom === MoveFrom.DefaultArgon &&
            metadata.moveTo === MoveTo.MiningBot)),
    );
  }
}
