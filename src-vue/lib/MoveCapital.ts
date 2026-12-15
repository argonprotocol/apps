import {
  type ArgonClient,
  bigIntMax,
  bigIntMin,
  isValidArgonAccountAddress,
  MoveFrom,
  MoveTo,
  MoveToken,
  Mining,
  type IBlockHeaderInfo,
  createTypedEventEmitter,
  type IMiningCapitalRequest,
} from '@argonprotocol/apps-core';
import { nanoid } from 'nanoid';
import type { AccountSecurity } from './AccountSecurity.ts';

import { ExtrinsicType } from './db/TransactionsTable.ts';
import { getTransactionFailureMessage, type TransactionInfo } from './TransactionInfo.ts';
import { TxAttemptState, type TransactionTracker } from './TransactionTracker.ts';
import type { IWallet } from './Wallet.ts';
import { existentialDepositMicronots } from './WalletForArgon.ts';
import type { WalletKeys } from './WalletKeys.ts';
import { readArgonWalletBalanceValues } from './WalletsForArgon.ts';
import { getBlockWatch } from '../stores/mainchain.ts';
import { runtimeClient } from '@argonprotocol/runtime-client';
import {
  BalanceTransfer,
  type BalanceTransferInput,
  type IAllocationChange,
  type IAllocationChangeLeg,
  type IAssetsToMove,
  type ITransactionMoveMetadata,
} from './txs/Balance.transfer.ts';

export interface ExternalTransferInput {
  destinationAddress: string;
  moveToken: MoveToken.ARGN | MoveToken.ARGNOT;
  amount: bigint;
  availableMicrogons: bigint;
  availableMicronots: bigint;
  withdrawableAmount?: bigint;
  client?: ArgonClient;
}

export type ExternalTransferQuoteInput = Omit<ExternalTransferInput, 'amount'>;

export interface ExternalTransferQuote {
  maximumAmount: bigint;
  transactionFeeMicrogons: bigint;
}

export interface ChangeAllocationInput {
  miningActivityRevision?: number;
  targetMicrogons: bigint;
  targetMicronots: bigint;
  sourceWallet: IWallet;
  allocatedWallet: IWallet;
  allocateFrom: MoveFrom.DefaultArgon | MoveFrom.MiningBot;
  allocateTo: MoveTo.DefaultArgon | MoveTo.MiningBot;
  client?: ArgonClient;
}

export interface MoveCapitalData {
  isLoaded: boolean;
  loadError?: string;
  pendingExternalTransfer?: TransactionInfo<ITransactionMoveMetadata>;
  pendingAllocationChange?: TransactionInfo<ITransactionMoveMetadata>;
  latestAllocationChange?: TransactionInfo<ITransactionMoveMetadata>;
  isPreparingAllocation?: boolean;
  allocationError?: string;
  allocationSnapshot?: IAllocationSnapshot;
}

export interface IAllocationSnapshot {
  blockNumber: number;
  blockHash: string;
  sourceAddress: string;
  allocatedAddress: string;
  sourceBalance: Awaited<ReturnType<typeof readArgonWalletBalanceValues>>[number];
  allocatedBalance: Awaited<ReturnType<typeof readArgonWalletBalanceValues>>[number];
  microgons: bigint;
  micronots: bigint;
  lockedMicrogons: bigint;
}

export class MoveCapital {
  public readonly events = createTypedEventEmitter<{ 'allocation-updated': () => void }>();
  public data: MoveCapitalData = { isLoaded: false };
  private readonly balanceTransfers: BalanceTransfer;
  private readonly allocationClients = new Map<string, ArgonClient>();
  private readonly allocationContinuations = new Map<string, Promise<void>>();
  private allocationSubmission?: Promise<TransactionInfo<ITransactionMoveMetadata> | undefined>;
  private loading?: Promise<void>;

  constructor(
    walletKeys: WalletKeys,
    private readonly transactionTracker: TransactionTracker,
    private readonly authenticate: AccountSecurity['authenticate'],
  ) {
    this.balanceTransfers = new BalanceTransfer(walletKeys, transactionTracker, {
      ownsTransfer: txInfo => {
        const metadata = txInfo.tx.metadataJson;
        return (
          Boolean(metadata?.allocationChange) ||
          (txInfo.tx.accountAddress === walletKeys.defaultArgonAddress &&
            metadata?.moveFrom === MoveFrom.DefaultArgon &&
            metadata.moveTo === MoveTo.External)
        );
      },
      onFinalized: async txInfo => {
        const allocationChange = txInfo.tx.metadataJson.allocationChange;
        if (allocationChange) {
          await this.continueAllocationChange(txInfo, allocationChange);
          const snapshot = this.data.allocationSnapshot;
          const wallets = allocationChange.wallets ?? snapshot;
          if (wallets && allocationChange.legIndex === allocationChange.legs.length - 1) {
            await this.readAllocation({
              sourceWallet: { address: wallets.sourceAddress },
              allocatedWallet: { address: wallets.allocatedAddress },
              atBlock: await txInfo.getFinalizedBlock(),
            });
          }
        }
      },
      onPostProcessed: async () => {
        this.publishPendingTransfers();
      },
    });
  }

  public async load(): Promise<void> {
    if (this.loading) return await this.loading;

    const loading = (async () => {
      await this.balanceTransfers.load();
      this.publishPendingTransfers();
      await this.restoreAllocationChange();
      this.publishPendingTransfers();
      this.data.loadError = undefined;
      this.data.isLoaded = true;
    })();
    this.loading = loading;
    try {
      await loading;
    } catch (error) {
      this.data.loadError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (this.loading === loading) this.loading = undefined;
    }
  }

  public async move(input: BalanceTransferInput): Promise<TransactionInfo<ITransactionMoveMetadata>> {
    if (input.moveTo === MoveTo.External && !isValidArgonAccountAddress(input.externalAddress?.trim() ?? '')) {
      throw new Error('Enter a valid Argon address.');
    }

    if (input.moveTo === MoveTo.External) await this.authenticate('send funds outside your account');

    const txInfo = await this.balanceTransfers.submit(input);
    this.publishPendingTransfers();
    return txInfo;
  }

  public async retryAllocationChange({ allocationId }: { allocationId: string }): Promise<void> {
    const txInfo = await this.restoreAllocationChange({ allocationId });
    if (!txInfo) throw new Error('This capital change is no longer available to retry.');
    this.publishPendingTransfers();
    try {
      await txInfo.waitForPostProcessing;
    } finally {
      this.publishPendingTransfers();
    }
  }

  public async getTransferFee(input: BalanceTransferInput): Promise<bigint> {
    if (input.moveTo === MoveTo.External && !isValidArgonAccountAddress(input.externalAddress?.trim() ?? '')) {
      throw new Error('Enter a valid Argon address.');
    }
    return await this.balanceTransfers.estimateFee(input);
  }

  public getMiningCapitalRequest(): IMiningCapitalRequest | undefined {
    const transactions = this.getLatestAllocationTransactions();
    if (!transactions.length) return;
    const root = this.getAllocationRoot(transactions);
    const operation = root.tx.metadataJson.allocationChange!;
    const wallets = operation.wallets;
    if (
      operation.miningActivityRevision === undefined ||
      !wallets ||
      !operation.legs.some(leg => leg.moveTo === MoveTo.MiningBot || leg.moveFrom === MoveFrom.MiningBot)
    )
      return;
    return {
      expectedRevision: operation.miningActivityRevision,
      notice: {
        allocationId: operation.id,
        legCount: operation.legs.length,
        transfers: [...this.getLatestAllocationTxByLeg(transactions)].map(([legIndex, txInfo]) => {
          const leg = operation.legs[legIndex];
          return {
            legIndex,
            hash: txInfo.tx.extrinsicHash,
            submittedAtBlockNumber: txInfo.tx.submittedAtBlockHeight,
            mortalityPeriod: txInfo.tx.mortalityPeriod ?? 0,
            finalizedAtBlockNumber: txInfo.tx.isFinalized ? txInfo.tx.blockHeight : undefined,
            sourceAddress: leg.moveFrom === MoveFrom.MiningBot ? wallets.allocatedAddress : wallets.sourceAddress,
            destinationAddress: leg.moveTo === MoveTo.MiningBot ? wallets.allocatedAddress : wallets.sourceAddress,
            microgons: leg.assetsToMove.ARGN ?? 0n,
            micronots: leg.assetsToMove.ARGNOT ?? 0n,
          };
        }),
      },
    };
  }

  public async getExternalTransferQuote(input: ExternalTransferQuoteInput): Promise<ExternalTransferQuote> {
    const { moveToken, availableMicrogons, availableMicronots, withdrawableAmount, client } = input;
    const destinationAddress = input.destinationAddress.trim();
    if (!isValidArgonAccountAddress(destinationAddress)) throw new Error('Enter a valid Argon address.');

    let availableAmount: bigint;
    if (moveToken === MoveToken.ARGN) {
      availableAmount = availableMicrogons + (withdrawableAmount ?? 0n);
    } else {
      availableAmount = bigIntMax(availableMicronots + (withdrawableAmount ?? 0n) - existentialDepositMicronots, 0n);
    }
    if (availableAmount <= 0n) return { maximumAmount: 0n, transactionFeeMicrogons: 0n };

    const transactionFeeMicrogons = await this.getTransferFee({
      moveFrom: MoveFrom.DefaultArgon,
      moveTo: MoveTo.External,
      externalAddress: destinationAddress,
      assetsToMove: { [moveToken]: availableAmount },
      client,
    });
    if (moveToken === MoveToken.ARGNOT && transactionFeeMicrogons > availableMicrogons) {
      throw new Error('Your wallet does not have enough ARGN to pay the network fee.');
    }

    let maximumAmount = availableAmount;
    if (moveToken === MoveToken.ARGN) {
      maximumAmount = bigIntMax(availableAmount - transactionFeeMicrogons, 0n);
    }
    return { maximumAmount, transactionFeeMicrogons };
  }

  public async sendToAddress(input: ExternalTransferInput): Promise<TransactionInfo<ITransactionMoveMetadata>> {
    if (input.amount <= 0n) throw new Error('Enter an amount to send.');

    const quote = await this.getExternalTransferQuote(input);
    if (input.amount > quote.maximumAmount) {
      throw new Error(`Transfer amount exceeds the available ${input.moveToken} after fees.`);
    }

    return await this.move({
      moveFrom: MoveFrom.DefaultArgon,
      moveTo: MoveTo.External,
      externalAddress: input.destinationAddress.trim(),
      assetsToMove: { [input.moveToken]: input.amount },
      withdrawableMicrogons: input.moveToken === MoveToken.ARGN ? input.withdrawableAmount : undefined,
      client: input.client,
    });
  }

  public getPendingExternalTransfer(): TransactionInfo<ITransactionMoveMetadata> | undefined {
    return (
      this.data.pendingExternalTransfer ??
      this.balanceTransfers.getPendingTransfer(txInfo => {
        const metadata = txInfo.tx.metadataJson;
        return (
          metadata?.moveFrom === MoveFrom.DefaultArgon &&
          metadata.moveTo === MoveTo.External &&
          Boolean(metadata.externalAddress)
        );
      })
    );
  }

  public async changeAllocation(
    input: ChangeAllocationInput,
  ): Promise<TransactionInfo<ITransactionMoveMetadata> | undefined> {
    if (this.allocationSubmission) return await this.allocationSubmission;

    this.data.isPreparingAllocation = true;
    const submission = this.changeAllocationInner(input);
    this.allocationSubmission = submission;
    try {
      return await submission;
    } finally {
      if (this.allocationSubmission === submission) this.allocationSubmission = undefined;
      this.data.isPreparingAllocation = false;
    }
  }

  public async readAllocation({
    sourceWallet,
    allocatedWallet,
    atBlock,
  }: {
    sourceWallet: Pick<IWallet, 'address'>;
    allocatedWallet: Pick<IWallet, 'address'>;
    atBlock?: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>;
  }): Promise<IAllocationSnapshot> {
    const blockWatch = getBlockWatch();
    const { block, api } = atBlock
      ? { block: atBlock, api: runtimeClient(await blockWatch.getApi(atBlock)) }
      : await blockWatch.getLatestFinalizedSnapshot();
    const [[sourceBalance, allocatedBalance], bids] = await Promise.all([
      readArgonWalletBalanceValues(api, [sourceWallet.address, allocatedWallet.address]),
      Mining.fetchWinningBids(api),
    ]);
    const committedMicrogons = bids.reduce(
      (total, bid) =>
        (bid.fundingAddress ?? bid.address) === allocatedWallet.address ? total + (bid.microgonsPerSeat ?? 0n) : total,
      0n,
    );
    const snapshot: IAllocationSnapshot = {
      blockNumber: block.blockNumber,
      blockHash: block.blockHash,
      sourceAddress: sourceWallet.address,
      allocatedAddress: allocatedWallet.address,
      sourceBalance,
      allocatedBalance,
      microgons: allocatedBalance.availableMicrogons + allocatedBalance.reservedMicrogons + committedMicrogons,
      micronots: allocatedBalance.availableMicronots + allocatedBalance.reservedMicronots,
      lockedMicrogons: allocatedBalance.reservedMicrogons + committedMicrogons,
    };
    const published = this.data.allocationSnapshot;
    const sameWallets =
      published &&
      published.sourceAddress === snapshot.sourceAddress &&
      published.allocatedAddress === snapshot.allocatedAddress;
    if (sameWallets && snapshot.blockNumber < published.blockNumber) {
      if (atBlock) return published;
      throw new Error('Mining capital is updating on the connected node. Try again shortly.');
    }
    this.data.allocationSnapshot = snapshot;
    return snapshot;
  }

  public getPendingAllocationChange(): TransactionInfo<ITransactionMoveMetadata> | undefined {
    return this.data.pendingAllocationChange ?? this.findPendingAllocationChange();
  }

  private findPendingAllocationChange(): TransactionInfo<ITransactionMoveMetadata> | undefined {
    const operationTransactions = this.getLatestAllocationTransactions();
    if (!operationTransactions.length) return;

    const root = this.getAllocationRoot(operationTransactions);
    const operation = root.tx.metadataJson.allocationChange!;
    const latestByLeg = this.getLatestAllocationTxByLeg(operationTransactions);
    if ([...latestByLeg.values()].some(getTransactionFailureMessage)) return;
    if (operation.legs.some((_, legIndex) => !latestByLeg.has(legIndex))) return root;
    for (const txInfo of latestByLeg.values()) {
      const isFinalized = txInfo.tx.isFinalized || txInfo.txResult.isFinalized;
      if (!isFinalized || txInfo.hasPendingPostProcessing || txInfo.hasFailedPostProcessing) return root;
    }
  }

  private async changeAllocationInner(
    input: ChangeAllocationInput,
  ): Promise<TransactionInfo<ITransactionMoveMetadata> | undefined> {
    const { targetMicrogons, targetMicronots, sourceWallet, allocatedWallet, allocateFrom, allocateTo, client } = input;
    await this.load();
    const existing = this.getPendingAllocationChange();
    if (existing) return existing;
    this.data.allocationError = undefined;

    const snapshot = await this.readAllocation({ sourceWallet, allocatedWallet });
    const allocatedMicrogons = snapshot.microgons;
    const allocatedMicronots = snapshot.micronots;
    if (targetMicrogons < snapshot.lockedMicrogons) {
      throw new Error(
        'Allocation cannot be lower than the ARGN currently reserved by this wallet or committed to bids.',
      );
    }
    if (targetMicronots < snapshot.allocatedBalance.reservedMicronots) {
      throw new Error('Allocation cannot be lower than the ARGNOT currently reserved by this wallet.');
    }

    const assetsToAllocate: IAssetsToMove = {};
    const assetsToReturn: IAssetsToMove = {};
    if (targetMicrogons > allocatedMicrogons) {
      assetsToAllocate[MoveToken.ARGN] = targetMicrogons - allocatedMicrogons;
    } else if (targetMicrogons < allocatedMicrogons) {
      assetsToReturn[MoveToken.ARGN] = allocatedMicrogons - targetMicrogons;
    }
    if (targetMicronots > allocatedMicronots) {
      assetsToAllocate[MoveToken.ARGNOT] = targetMicronots - allocatedMicronots;
    } else if (targetMicronots < allocatedMicronots) {
      assetsToReturn[MoveToken.ARGNOT] = allocatedMicronots - targetMicronots;
    }
    if (
      (assetsToAllocate[MoveToken.ARGNOT] ?? 0n) >
        bigIntMax(snapshot.sourceBalance.availableMicronots - existentialDepositMicronots, 0n) ||
      (assetsToReturn[MoveToken.ARGNOT] ?? 0n) >
        bigIntMax(snapshot.allocatedBalance.availableMicronots - existentialDepositMicronots, 0n)
    ) {
      throw new Error('Each wallet must keep its minimum ARGNOT balance.');
    }

    const legs: IAllocationChangeLeg[] = [];
    if (assetsToAllocate[MoveToken.ARGN] || assetsToAllocate[MoveToken.ARGNOT]) {
      legs.push({ moveFrom: allocateFrom, moveTo: allocateTo, assetsToMove: assetsToAllocate });
    }
    if (assetsToReturn[MoveToken.ARGN] || assetsToReturn[MoveToken.ARGNOT]) {
      const returnLeg: IAllocationChangeLeg = {
        moveFrom: allocateTo === MoveTo.MiningBot ? MoveFrom.MiningBot : MoveFrom.DefaultArgon,
        moveTo: allocateFrom === MoveFrom.MiningBot ? MoveTo.MiningBot : MoveTo.DefaultArgon,
        assetsToMove: assetsToReturn,
      };
      if (assetsToReturn[MoveToken.ARGN]) {
        const fee = await this.getTransferFee({ ...returnLeg, client });
        const maximumReturnMicrogons = snapshot.allocatedBalance.availableMicrogons - fee;
        // Keep the return leg's fee out of the withdrawal, including a combined ARGNOT transfer.
        // If the wallet cannot cover the fee, leave the amount for the normal affordability check to reject.
        if (maximumReturnMicrogons > 0n) {
          assetsToReturn[MoveToken.ARGN] = bigIntMin(assetsToReturn[MoveToken.ARGN], maximumReturnMicrogons);
        }
      }
      legs.push(returnLeg);
    }
    if (!legs.length) return;

    // When returning ARGN while adding ARGNOT, return ARGN first so the source wallet can pay the ARGNOT leg's fee.
    if (legs.length === 2 && assetsToReturn[MoveToken.ARGN]) legs.reverse();

    const allocationChange: IAllocationChange = {
      id: nanoid(),
      miningActivityRevision: input.miningActivityRevision,
      targetMicrogons,
      targetMicronots,
      legIndex: 0,
      legs,
      wallets: { sourceAddress: sourceWallet.address, allocatedAddress: allocatedWallet.address },
    };
    if (client) this.allocationClients.set(allocationChange.id, client);
    return await this.move({ ...legs[0], allocationChange, client });
  }

  private async restoreAllocationChange({ allocationId }: { allocationId?: string } = {}): Promise<
    TransactionInfo<ITransactionMoveMetadata> | undefined
  > {
    const operationTransactions = this.getLatestAllocationTransactions();
    if (!operationTransactions.length) return;

    const root = this.getAllocationRoot(operationTransactions);
    const operation = root.tx.metadataJson.allocationChange!;
    if (allocationId && operation.id !== allocationId) return;
    const latestByLeg = this.getLatestAllocationTxByLeg(operationTransactions);

    for (let legIndex = 1; legIndex < operation.legs.length; legIndex += 1) {
      const priorTxInfo = latestByLeg.get(legIndex - 1);
      const nextTxInfo = latestByLeg.get(legIndex);
      if (priorTxInfo && nextTxInfo && !priorTxInfo.tx.followOnTxId) {
        this.transactionTracker.createIntentForFollowOnTx<ITransactionMoveMetadata>(priorTxInfo).resolve(nextTxInfo);
      }
    }

    const firstMissingLeg = operation.legs.findIndex((_, legIndex) => !latestByLeg.has(legIndex));
    const lastStartedLeg = firstMissingLeg === -1 ? operation.legs.length - 1 : firstMissingLeg - 1;
    const orderedAttempts = [...latestByLeg.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, txInfo]) => txInfo);
    const activeTxInfo =
      orderedAttempts.find(txInfo => txInfo.hasPendingPostProcessing || txInfo.hasFailedPostProcessing) ??
      latestByLeg.get(lastStartedLeg);
    if (!activeTxInfo || getTransactionFailureMessage(activeTxInfo)) return;
    if (allocationId && !activeTxInfo.hasFailedPostProcessing && !activeTxInfo.hasPendingPostProcessing) return;

    const attemptState = await this.transactionTracker.getTxAttemptState(activeTxInfo, 0);
    const currentTransactions = this.getLatestAllocationTransactions();
    const activeLegIndex = activeTxInfo.tx.metadataJson.allocationChange!.legIndex;
    if (
      currentTransactions[0]?.tx.metadataJson.allocationChange?.id !== operation.id ||
      this.getLatestAllocationTxByLeg(currentTransactions).get(activeLegIndex) !== activeTxInfo ||
      getTransactionFailureMessage(activeTxInfo)
    )
      return;
    if (!allocationId && attemptState === TxAttemptState.Replace) {
      const leg = operation.legs[activeLegIndex];
      await this.move({
        ...leg,
        allocationChange: { ...operation, legIndex: activeLegIndex },
        client: this.allocationClients.get(operation.id),
      });
      return;
    }

    if (attemptState === TxAttemptState.Finalized && (firstMissingLeg !== -1 || activeTxInfo.hasFailedPostProcessing)) {
      this.balanceTransfers.resume(activeTxInfo);
    }
    if (activeTxInfo.hasPendingPostProcessing) return activeTxInfo;
  }

  private async continueAllocationChange(
    txInfo: TransactionInfo<ITransactionMoveMetadata>,
    operation: IAllocationChange,
  ): Promise<void> {
    const nextLegIndex = operation.legIndex + 1;
    const nextLeg = operation.legs[nextLegIndex];
    if (!nextLeg) {
      this.allocationClients.delete(operation.id);
      return;
    }

    const existingContinuation = this.allocationContinuations.get(operation.id);
    if (existingContinuation) return await existingContinuation;

    const continuation = (async () => {
      const existingNext = this.getLatestAllocationTransactions().find(
        candidate =>
          candidate.tx.metadataJson.allocationChange?.id === operation.id &&
          candidate.tx.metadataJson.allocationChange.legIndex === nextLegIndex,
      );
      const followOnTx = !txInfo.tx.followOnTxId
        ? this.transactionTracker.createIntentForFollowOnTx<ITransactionMoveMetadata>(txInfo)
        : undefined;
      try {
        const nextTxInfo =
          existingNext ??
          (await this.move({
            ...nextLeg,
            allocationChange: { ...operation, legIndex: nextLegIndex },
            client: this.allocationClients.get(operation.id),
          }));
        followOnTx?.resolve(nextTxInfo);
        this.balanceTransfers.resume(nextTxInfo);
        this.publishPendingTransfers();
        await nextTxInfo.waitForPostProcessing;
      } catch (error) {
        followOnTx?.reject(error as Error);
        throw error;
      }
    })();
    this.allocationContinuations.set(operation.id, continuation);
    try {
      await continuation;
    } finally {
      this.allocationContinuations.delete(operation.id);
    }
  }

  private publishPendingTransfers(): void {
    this.data.pendingExternalTransfer = this.balanceTransfers.getPendingTransfer(txInfo => {
      const metadata = txInfo.tx.metadataJson;
      return (
        metadata?.moveFrom === MoveFrom.DefaultArgon &&
        metadata.moveTo === MoveTo.External &&
        Boolean(metadata.externalAddress)
      );
    });
    const allocationTransactions = this.getLatestAllocationTransactions();
    this.data.latestAllocationChange = allocationTransactions.length
      ? this.getAllocationRoot(allocationTransactions)
      : undefined;
    this.data.pendingAllocationChange = this.findPendingAllocationChange();
    this.data.allocationError = [...this.getLatestAllocationTxByLeg(allocationTransactions).values()]
      .map(txInfo => getTransactionFailureMessage(txInfo) ?? txInfo.postProcessingError?.message)
      .find(error => !!error);
    this.events.emit('allocation-updated');
  }

  private getLatestAllocationTransactions(): TransactionInfo<ITransactionMoveMetadata>[] {
    const transactions = this.transactionTracker.data.txInfos.filter(candidate => {
      const metadata = candidate.tx.metadataJson as ITransactionMoveMetadata | undefined;
      return candidate.tx.extrinsicType === ExtrinsicType.Transfer && Boolean(metadata?.allocationChange);
    }) as TransactionInfo<ITransactionMoveMetadata>[];
    const latest = transactions.reduce<TransactionInfo<ITransactionMoveMetadata> | undefined>(
      (selected, candidate) => (!selected || candidate.tx.id > selected.tx.id ? candidate : selected),
      undefined,
    );
    const operationId = latest?.tx.metadataJson.allocationChange?.id;
    return operationId
      ? transactions.filter(candidate => candidate.tx.metadataJson.allocationChange?.id === operationId)
      : [];
  }

  private getAllocationRoot(
    transactions: TransactionInfo<ITransactionMoveMetadata>[],
  ): TransactionInfo<ITransactionMoveMetadata> {
    return transactions.reduce((root, candidate) => {
      const candidateLeg = candidate.tx.metadataJson.allocationChange?.legIndex ?? 0;
      const rootLeg = root.tx.metadataJson.allocationChange?.legIndex ?? 0;
      if (candidateLeg !== rootLeg) return candidateLeg < rootLeg ? candidate : root;
      return candidate.tx.id < root.tx.id ? candidate : root;
    });
  }

  private getLatestAllocationTxByLeg(
    transactions: TransactionInfo<ITransactionMoveMetadata>[],
  ): Map<number, TransactionInfo<ITransactionMoveMetadata>> {
    const byLeg = new Map<number, TransactionInfo<ITransactionMoveMetadata>>();
    for (const txInfo of transactions) {
      const legIndex = txInfo.tx.metadataJson.allocationChange?.legIndex;
      if (legIndex === undefined) continue;
      const current = byLeg.get(legIndex);
      if (!current || txInfo.tx.id > current.tx.id) byLeg.set(legIndex, txInfo);
    }
    return byLeg;
  }
}
