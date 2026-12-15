import {
  ETHEREUM_EXECUTION_RPC_TRANSPORT,
  ETHEREUM_MIN_TRANSFER_AMOUNT,
  ethereumGatewayV0Abi,
  fetch,
  fetchWithTimeout,
  getEthereumExecutionRpcUrls,
  getErrorDiagnostics,
  getObjectStringProperty,
  logEthereumExecutionRpcFallback,
  MoveToken,
  toArgonAccountIdHex,
  toEthereumGatewayCouncil,
  supportsVersionedEthereumCouncils,
  NetworkConfig,
  raceWithTimeout,
  type ArgonQueryClient,
} from '@argonprotocol/apps-core';
import { decodeEthereumGatewayActivityLog, EvmContracts, hexToU8a, u8aToHex } from '@argonprotocol/mainchain';
import type { CrosschainTransferCouncilApprovalQueueByDestinationChainAndNonceResultSpec151 } from '@argonprotocol/runtime-client';
import {
  type Address,
  BaseError,
  type ContractFunctionArgs,
  ContractFunctionRevertedError,
  createPublicClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  ExecutionRevertedError,
  fallback,
  getAddress,
  getContractError,
  InsufficientFundsError,
  formatEther,
  formatUnits,
  keccak256,
  hexToBytes,
  type Hash,
  type Hex,
  HttpRequestError,
  http,
  type PublicClient,
  RpcRequestError,
  RpcError,
  serializeTransaction,
  shouldThrow,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type TransactionSerializableEIP1559,
  toHex,
} from 'viem';
import type { IEthereumMoveToken } from '../interfaces/IEthereumInboundTransferTracker.ts';
import { sleep } from './Utils.ts';
import { getMainchainClient } from '../stores/mainchain.ts';
import { SERVER_ENV_VARS } from './Env.ts';
import { getArgonFinalityMillis } from './TransactionInfo.ts';
import type { WalletKeys } from './WalletKeys.ts';
import { getEthereumWalletTokenDefinitions, loadTokens, type WalletForEthereum } from './WalletForEthereum.ts';
import type { IOtherToken } from './Wallet.ts';

export type { IEthereumMoveToken } from '../interfaces/IEthereumInboundTransferTracker.ts';

export type IEthereumTransferToArgon = {
  moveToken: IEthereumMoveToken;
  amountBaseUnits: bigint;
  destinationAddress: string;
  sourceAddress?: string;
  executionRpcUrl: string;
  sourceTxHash: Hash;
  sourceBlockNumber?: number;
  sourceBlockHash?: Hash;
  sourceLogIndex?: number;
  gatewayActivityNonce?: bigint;
};

export type IEthereumTransferOutOfArgon = {
  targetTxHash: Hash;
  targetBlockNumber?: number;
  targetBlockHash?: Hash;
  gatewayActivityNonce?: bigint;
};

export type IEthereumChainConfig = {
  chainId: number;
  gatewayAddress: Address;
  argonTokenAddress: Address;
  argonotTokenAddress: Address;
};

export type IEthereumWalletMoveQuote = Awaited<ReturnType<EthereumClient['estimateWalletMove']>>;

export type IEthereumTransactionProgress = {
  blockNumber?: number;
  blockHash?: Hash;
  confirmations: number;
  expectedConfirmations: number;
  progressPct: number;
  isFinalized: boolean;
};
export type IEthereumWalletMoveProgress = {
  completedTransfers: number;
  transaction?: IEthereumTransactionProgress;
};
export type IFinalizedEthereumTransactionProgress = IEthereumTransactionProgress & {
  blockNumber: number;
  blockHash: Hash;
};

export class EthereumTransferOutError extends Error {
  constructor(
    cause: BaseError,
    public readonly errorName: NonNullable<ContractFunctionRevertedError['data']>['errorName'] | undefined,
    public readonly remainingBlocks?: bigint,
  ) {
    super('Ethereum could not complete this transfer.', { cause });
    this.name = 'EthereumTransferOutError';
  }
}

export class EthereumTransactionRevertedError extends Error {
  constructor(
    public readonly txHash: Hash,
    public readonly blockNumber?: bigint,
  ) {
    super('Ethereum transaction reverted. A network fee was charged.');
    this.name = 'EthereumTransactionRevertedError';
  }
}

export class EthereumTransactionUnavailableError extends Error {
  constructor(public readonly txHash: Hash) {
    super("This transfer has stalled and can't complete. Check your Ethereum wallet before trying again.");
    this.name = 'EthereumTransactionUnavailableError';
  }
}

type IEthereumSubmissionClient = {
  sendRawTransaction(args: { serializedTransaction: Hex }): Promise<Hash>;
  getTransaction(args: { hash: Hash }): Promise<unknown>;
  getTransactionReceipt(args: { hash: Hash }): Promise<unknown>;
};
type ApplyGatewayUpdatesArgs = ContractFunctionArgs<
  typeof EvmContracts.mintingGatewayAbi,
  'nonpayable',
  'applyGatewayUpdates'
>;
type IEthereumGatewayCouncilSnapshot = ApplyGatewayUpdatesArgs[0];
type IEthereumGatewayUpdate = ApplyGatewayUpdatesArgs[1][number];
type MintingGatewayHashContext = Parameters<typeof EvmContracts.hashMintingGatewayGatewayUpdateApproval>[0];
type MintingGatewayGlobalIssuanceCouncilRotateTarget = Parameters<
  typeof EvmContracts.encodeMintingGatewayGlobalIssuanceCouncilRotateTarget
>[0];
const ethereumChainConfigPromises = new Map<string, Promise<IEthereumChainConfig | undefined>>();
type EthereumExecutionReceipt = Awaited<ReturnType<PublicClient['getTransactionReceipt']>>;
type MintingGatewayTransferOutOfArgonAuthorization = {
  microgonCollateral: bigint;
  micronotCollateral: bigint;
  signature: Hex;
};
type MintingGatewayTransferOutOfArgonProof = {
  authorizations: MintingGatewayTransferOutOfArgonAuthorization[];
};
export type IEthereumFinalizeTransferOutOfArgonArgs = {
  request: EvmContracts.MintingGatewayTransferOutOfArgonRequest;
  proof: MintingGatewayTransferOutOfArgonProof;
};
type LoadedCouncil = EvmContracts.MintingGatewayGlobalIssuanceCouncilHashArgs & {
  totalWeight: bigint;
};
type RelayableGatewayUpdate = {
  councilVersion?: number;
  ownerArgonAccountId?: Hex;
  activationSettlement?: {
    heldRepaymentMicrogons: bigint;
    baseRepaymentQuoteMicrogons: bigint;
  };
  update: IEthereumGatewayUpdate;
};
export type IEthereumGatewayRelayPreview = {
  signerAddress: Address;
  ethereumBalanceWei: bigint;
  feeEstimateWei?: bigint;
  expectedRepaymentMicrogons: bigint;
  estimatedMicrogonsPerEth: bigint;
  updateCount: number;
  activationCount: number;
  deactivationCount: number;
  firstQueueNonce?: bigint;
  lastQueueNonce?: bigint;
  isPaused: boolean;
  canRelay: boolean;
  reason?: 'paused' | 'noReadyUpdates' | 'uncompensatedSharedBatch' | 'insufficientBalance' | 'repaymentTooLow';
};

export type GatewayRelayOptions = {
  allowUncompensatedRelay?: boolean;
  onlyThroughOwnedUpdate?: boolean;
};

type IPreparedGatewayRelay = IEthereumGatewayRelayPreview & {
  publicClient: PublicClient;
  transaction?: TransactionSerializableEIP1559;
  unsignedTransaction?: Hex;
};

export class EthereumClient {
  private publicClientCache?: { rpcUrls: string; client: PublicClient };
  private static readonly submissionLocks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly walletKeys: Pick<
      WalletKeys,
      | 'configureEthereumSignerPolicy'
      | 'coreEthereumAddress'
      | 'ethereumHdPath'
      | 'signEthereumPermit'
      | 'signEthereumTransaction'
      | 'vaultingAddress'
    >,
    private readonly executionRpcUrlSource: string | (() => string),
    private readonly signal?: AbortSignal,
  ) {}

  public get executionRpcUrl(): string {
    if (typeof this.executionRpcUrlSource === 'function') return this.executionRpcUrlSource();
    return this.executionRpcUrlSource;
  }

  public get publicClient(): PublicClient {
    this.signal?.throwIfAborted();
    const executionRpcUrl = this.executionRpcUrl;
    const rpcUrls = JSON.stringify(getEthereumExecutionRpcUrls(executionRpcUrl));
    if (this.publicClientCache?.rpcUrls !== rpcUrls) {
      this.publicClientCache = { rpcUrls, client: createEthereumPublicClient(undefined, executionRpcUrl, this.signal) };
    }
    return this.publicClientCache.client;
  }

  public get sourceAddress() {
    return this.walletKeys.coreEthereumAddress;
  }

  public getTransactionFinalityBlocks() {
    const finalityBlocks = NetworkConfig.get().ethereumNetwork.finalityBlocks;
    if (!Number.isFinite(finalityBlocks) || finalityBlocks <= 0) {
      throw new Error('Ethereum finality blocks are missing from the network config.');
    }

    return finalityBlocks;
  }

  public getTransactionFinalityWaitEstimateMs() {
    return getEthereumFinalityMillis();
  }

  public getTransactionFinalityPollMs() {
    return Math.max(
      1_000,
      Math.floor(this.getTransactionFinalityWaitEstimateMs() / this.getTransactionFinalityBlocks()),
    );
  }

  public getTransferToArgonWaitEstimateMs() {
    return getTransferToArgonWaitEstimateMs();
  }

  public getTransferToArgonPollMs() {
    return this.getTransactionFinalityPollMs();
  }

  public getGatewayActivityWaitEstimateMs() {
    return getGatewayActivityWaitEstimateMs();
  }

  public getGatewayActivityPollMs() {
    return this.getTransferToArgonPollMs();
  }

  /** Serialize nonce selection through broadcast across all clients using the same chain and sender. */
  public async withSubmissionLock<T>(
    { chainId, from }: { chainId: number; from: string },
    submit: () => Promise<T>,
  ): Promise<T> {
    const key = `${chainId}:${from.toLowerCase()}`;
    const previous = EthereumClient.submissionLocks.get(key) ?? Promise.resolve();
    const submission = previous.catch(() => undefined).then(submit);
    EthereumClient.submissionLocks.set(key, submission);
    try {
      return await submission;
    } finally {
      if (EthereumClient.submissionLocks.get(key) === submission) EthereumClient.submissionLocks.delete(key);
    }
  }

  public async readWalletTokens(wallet: WalletForEthereum, chainId?: number): Promise<IOtherToken[]> {
    const chainConfig = await this.loadChainConfig();
    const publicClient = this.publicClient;
    const connectedChainId = await readEthereumRpc(publicClient.getChainId());
    if (connectedChainId !== chainConfig.chainId || (chainId !== undefined && connectedChainId !== chainId)) {
      throw new Error('The Ethereum network changed. Refresh the fee estimate before continuing.');
    }
    return await readEthereumRpc(
      loadTokens(publicClient, getAddress(wallet.address), getEthereumWalletTokenDefinitions(chainConfig)),
    );
  }

  public async estimateWalletMove({
    wallet,
    destination,
  }: {
    wallet: WalletForEthereum;
    destination?: Pick<WalletForEthereum, 'address'>;
  }) {
    const { chainId } = await this.loadChainConfig();
    const sourceAddress = getAddress(wallet.address);
    const destinationAddress = destination && getAddress(destination.address);
    if (sourceAddress === destinationAddress) throw new Error('Choose a different Ethereum wallet.');

    const publicClient = this.publicClient;
    const tokens = await this.readWalletTokens(wallet, chainId);
    const balanceWei = tokens.find(token => !token.address)?.value ?? 0n;
    const tokenBalances = tokens.filter(token => token.address && token.value > 0n);
    let maxFeePerGas = 0n;
    let maxPriorityFeePerGas = 0n;
    if (balanceWei > 0n) {
      const fees = await readEthereumRpc(publicClient.estimateFeesPerGas());
      maxFeePerGas = fees.maxFeePerGas ?? fees.gasPrice ?? (await readEthereumRpc(publicClient.getGasPrice()));
      maxPriorityFeePerGas = fees.maxPriorityFeePerGas ?? maxFeePerGas;
    }

    // Even a plain ETH payment needs 21,000 gas and at least one wei to send.
    const nativeFeeFloor = 21_000n * maxFeePerGas;
    const canSend = balanceWei > nativeFeeFloor;
    const transfers: { to: Address; data: Hex; value: bigint; gas: bigint }[] = [];
    let feeEstimateWei = 0n;
    if (destinationAddress && canSend) {
      const candidates = await Promise.all(
        tokenBalances.map(async token => {
          const to = token.address!;
          const data = encodeFunctionData({
            abi: erc20Abi,
            functionName: 'transfer',
            args: [destinationAddress, token.value],
          });
          const gas = await estimateGas(to, data, 0n);
          if (gas !== undefined) return { to, data, gas, value: 0n };
        }),
      );

      // When ETH is limited, cheaper token transfers let us move more balances.
      for (const transfer of candidates
        .filter(transfer => transfer !== undefined)
        .sort((a, b) => Number(a.gas - b.gas))) {
        const fee = transfer.gas * maxFeePerGas;
        if (feeEstimateWei + fee > balanceWei) break;
        transfers.push(transfer);
        feeEstimateWei += fee;
      }

      if (balanceWei - feeEstimateWei > nativeFeeFloor) {
        const gas = await estimateGas(destinationAddress, '0x', 1n);
        if (gas !== undefined) {
          const fee = gas * maxFeePerGas;
          const value = balanceWei - feeEstimateWei - fee;
          if (value > 0n) {
            transfers.push({ to: destinationAddress, data: '0x', gas, value });
            feeEstimateWei += fee;
          }
        }
      }
    }

    return {
      chainId,
      sourceAddress,
      destinationAddress,
      expiresAt: Date.now() + 60_000,
      tokens,
      balanceWei,
      maxFeePerGas,
      maxPriorityFeePerGas,
      feeEstimateWei,
      transfers,
      needsDestination: !destinationAddress && canSend,
      remainingTokens: tokenBalances.filter(token => !transfers.some(transfer => transfer.to === token.address)),
    };

    async function estimateGas(to: Address, data: Hex, value: bigint) {
      try {
        return await readEthereumRpc(
          publicClient.estimateGas({ account: sourceAddress, to, data, value, maxFeePerGas, maxPriorityFeePerGas }),
        );
      } catch (error) {
        if (error instanceof BaseError && error.walk(cause => cause instanceof InsufficientFundsError)) return;
        throw error;
      }
    }
  }

  public async moveWalletFunds(
    wallet: WalletForEthereum,
    quote: IEthereumWalletMoveQuote,
    onProgress?: (progress: IEthereumWalletMoveProgress) => void,
  ): Promise<void> {
    const from = getAddress(wallet.address);
    if (from !== quote.sourceAddress) throw new Error('The source wallet changed. Refresh the fee estimate.');
    if (!quote.destinationAddress || !quote.transfers.length)
      throw new Error('Choose an attached wallet to move funds.');
    if (Date.now() >= quote.expiresAt) throw new Error('The fee estimate expired. Refresh it before continuing.');

    for (const [index, request] of quote.transfers.entries()) {
      onProgress?.({ completedTransfers: index });
      if (request.data === '0x') {
        let remainingTokens: IOtherToken[];
        if (quote.remainingTokens.length) {
          // Unused fees from confirmed transfers can make another token transferable.
          const current = await this.estimateWalletMove({ wallet, destination: { address: quote.destinationAddress } });
          if (current.chainId !== quote.chainId)
            throw new Error('The Ethereum network changed. Refresh the fee estimate.');
          if (current.transfers.some(tx => tx.data !== '0x'))
            throw new Error('More tokens can now be moved. Refresh the fee estimate.');
          remainingTokens = current.remainingTokens;
        } else {
          const tokens = await this.readWalletTokens(wallet, quote.chainId);
          remainingTokens = tokens.filter(token => token.address && token.value > 0n);
        }
        if (
          remainingTokens.some(
            token =>
              !quote.remainingTokens.some(
                previous => previous.address === token.address && previous.value >= token.value,
              ),
          )
        ) {
          throw new Error('The token balances changed. Refresh the fee estimate.');
        }
      }
      const txHash = await this.withSubmissionLock({ chainId: quote.chainId, from }, async () => {
        const publicClient = this.publicClient;
        const [chainId, pendingNonce, minedNonce, balanceWei] = await readEthereumRpc(
          Promise.all([
            publicClient.getChainId(),
            publicClient.getTransactionCount({ address: from, blockTag: 'pending' }),
            publicClient.getTransactionCount({ address: from, blockTag: 'latest' }),
            publicClient.getBalance({ address: from }),
          ]),
        );
        if (chainId !== quote.chainId) throw new Error('The Ethereum network changed. Refresh the fee estimate.');
        if (pendingNonce !== minedNonce)
          throw new Error(
            'This wallet has a pending Ethereum transaction. Wait for it to confirm before trying again.',
          );
        const fee = request.gas * quote.maxFeePerGas;
        if (balanceWei < request.value + fee || balanceWei > quote.balanceWei)
          throw new Error('The balance changed. Refresh the fee estimate.');
        const value = request.data === '0x' ? balanceWei - fee : 0n;
        const gasEstimate = await readEthereumRpc(publicClient.estimateGas({ account: from, ...request, value }));
        if (gasEstimate > request.gas) throw new Error('The network fee increased. Refresh the fee estimate.');

        const transaction: TransactionSerializableEIP1559 = {
          ...request,
          value,
          type: 'eip1559',
          chainId,
          nonce: pendingNonce,
          maxFeePerGas: quote.maxFeePerGas,
          maxPriorityFeePerGas: quote.maxPriorityFeePerGas,
        };
        await this.configureSignerPolicy();
        const signature = await this.walletKeys.signEthereumTransaction(
          serializeTransaction(transaction),
          this.walletKeys.ethereumHdPath,
          wallet,
        );
        return await submitEthereumTransaction({
          publicClient,
          serializedTransaction: serializeTransaction(transaction, signature),
          fallbackErrorMessage:
            'Unable to submit the transfer. The wallet remains attached. Check its transactions before trying again.',
        });
      });
      onProgress?.({
        completedTransfers: index,
        transaction: {
          confirmations: -1,
          expectedConfirmations: this.getTransactionFinalityBlocks(),
          progressPct: 0,
          isFinalized: false,
        },
      });
      await this.waitForTransactionFinality({
        txHash,
        chainId: quote.chainId,
        onProgress: transaction => onProgress?.({ completedTransfers: index, transaction }),
        timeoutMs: Math.max(120_000, this.getTransactionFinalityWaitEstimateMs() * 2),
      });
    }
    onProgress?.({ completedTransfers: quote.transfers.length });
  }

  public async startTransferToArgon(args: {
    moveToken: IEthereumMoveToken;
    amountBaseUnits: bigint;
    destinationAddress: string;
    ethereumWallet: WalletForEthereum;
    beforeBroadcast?: (sourceTxHash: Hash) => Promise<void>;
  }): Promise<IEthereumTransferToArgon> {
    const { moveToken, amountBaseUnits, destinationAddress, ethereumWallet, beforeBroadcast } = args;
    const runtimeAmount = convertEthereumBaseUnitsToRuntimeAmount(amountBaseUnits);
    if (runtimeAmount < ETHEREUM_MIN_TRANSFER_AMOUNT) {
      throw new Error(`The minimum transfer from Ethereum is 0.01 ${moveToken}.`);
    }

    const sourceAddress = ethereumWallet.address.toLowerCase();
    const { chainId } = await this.loadChainConfig();
    return await this.withSubmissionLock({ chainId, from: sourceAddress }, async () => {
      const { publicClient, transaction, unsignedTransaction, feeEstimateWei } =
        await this.prepareTransferToArgon(args);
      const ethereumBalanceWei = await publicClient.getBalance({ address: getAddress(ethereumWallet.address) });
      if (ethereumBalanceWei < feeEstimateWei) {
        const missingWei = feeEstimateWei - ethereumBalanceWei;
        throw new Error(
          `Your Ethereum wallet has ${formatEther(ethereumBalanceWei)} ETH, but this transfer needs about ${formatEther(
            feeEstimateWei,
          )} ETH for network fees. Add about ${formatEther(missingWei)} ETH and retry.`,
        );
      }
      const signature = await this.walletKeys.signEthereumTransaction(
        unsignedTransaction,
        this.walletKeys.ethereumHdPath,
        ethereumWallet,
      );
      const serializedTransaction = serializeTransaction(transaction, signature);
      await beforeBroadcast?.(keccak256(serializedTransaction));
      const sourceTxHash = await submitEthereumTransaction({
        publicClient,
        serializedTransaction,
        fallbackErrorMessage: 'Unable to submit the Ethereum transaction right now.',
      });

      return {
        moveToken,
        amountBaseUnits,
        destinationAddress,
        sourceAddress,
        executionRpcUrl: this.executionRpcUrl,
        sourceTxHash,
      };
    });
  }

  public async estimateTransferToArgonFee(_args: {
    moveToken: IEthereumMoveToken;
    amountBaseUnits: bigint;
    destinationAddress: string;
    ethereumWallet: WalletForEthereum;
  }): Promise<bigint> {
    const { publicClient } = await this.createExecutionClient();
    return estimateEthereumFeeWeiForGas(publicClient, 350_000n);
  }

  public async estimateFinalizeTransferOutOfArgonFee(
    args: IEthereumFinalizeTransferOutOfArgonArgs & { ethereumWallet: WalletForEthereum },
  ): Promise<bigint> {
    const { feeEstimateWei } = await this.prepareTransferOutOfArgon(args);
    return feeEstimateWei;
  }

  public async estimateLikelyFinalizeTransferOutOfArgonFee(
    args: IEthereumFinalizeTransferOutOfArgonArgs,
  ): Promise<bigint> {
    const resolvedExecutionRpcUrl = this.executionRpcUrl.trim();
    if (!resolvedExecutionRpcUrl) {
      throw new Error('Ethereum execution RPC is not configured for this app instance.');
    }

    const publicClient = createEthereumPublicClientForRpc(resolvedExecutionRpcUrl);
    const data = encodeFunctionData({
      abi: EvmContracts.mintingGatewayAbi,
      functionName: 'finalizeTransferOutOfArgon',
      args: [args.request, args.proof],
    });

    // Before the transfer is ready on Argon we do not have the real authorization signatures yet,
    // so use calldata shape plus current fee rates for a provisional quote.
    return await estimateEthereumFeeWeiForGas(
      publicClient,
      estimateFinalizeTransferOutOfArgonGas(data, args.proof.authorizations.length),
    );
  }

  public async getNativeBalanceWei(ethereumWallet: WalletForEthereum): Promise<bigint> {
    const { publicClient } = await this.createExecutionClient();
    return await publicClient.getBalance({
      address: getAddress(ethereumWallet.address),
    });
  }

  public async getGatewayApprovalNonce(): Promise<bigint> {
    const chainConfig = await this.loadChainConfig();
    const { publicClient } = await this.createExecutionClient();
    return await publicClient.readContract({
      abi: EvmContracts.mintingGatewayAbi,
      address: chainConfig.gatewayAddress,
      functionName: 'argonApprovalsNonce',
    });
  }

  public async getGatewayApprovalBlockNumbers(
    queueNonces: bigint[],
    afterExecutionBlockNumber?: bigint,
  ): Promise<Map<bigint, bigint>> {
    if (!queueNonces.length) return new Map();

    const chainConfig = await this.loadChainConfig();
    const { publicClient } = await this.createExecutionClient();
    const latestLocatorIndex = await publicClient.readContract({
      abi: EvmContracts.mintingGatewayAbi,
      address: chainConfig.gatewayAddress,
      functionName: 'latestActivityBlockLocatorIndex',
    });
    if (!latestLocatorIndex) return new Map();

    const latestLocator = await publicClient.readContract({
      abi: EvmContracts.mintingGatewayAbi,
      address: chainConfig.gatewayAddress,
      functionName: 'activityBlockLocators',
      args: [latestLocatorIndex],
    });
    const latestActivityBlockNumber = latestLocator[0];
    const fromBlock =
      afterExecutionBlockNumber === undefined ? latestActivityBlockNumber : afterExecutionBlockNumber + 1n;
    if (fromBlock > latestActivityBlockNumber) return new Map();

    const requestedQueueNonces = new Set(queueNonces);
    const blockNumbersByQueueNonce = new Map<bigint, bigint>();
    const logs = await publicClient.getLogs({
      address: chainConfig.gatewayAddress,
      fromBlock,
      toBlock: latestActivityBlockNumber,
    });

    for (const log of logs) {
      if (log.blockNumber == null) continue;

      let activity;
      try {
        activity = decodeEthereumGatewayActivityLog({
          data: log.data,
          topics: [...log.topics],
        });
      } catch {
        continue;
      }

      if (
        activity.kind !== EvmContracts.MintingGatewayEvents.GlobalIssuanceCouncilRotated.name &&
        activity.kind !== EvmContracts.MintingGatewayEvents.MintingAuthorityActivated.name &&
        activity.kind !== EvmContracts.MintingGatewayEvents.MintingAuthorityDeactivated.name
      ) {
        continue;
      }

      const queueNonce = activity.gatewayState.argonApprovalsNonce;
      if (requestedQueueNonces.has(queueNonce)) {
        blockNumbersByQueueNonce.set(queueNonce, log.blockNumber);
      }
    }

    return blockNumbersByQueueNonce;
  }

  public async getTransactionProgress(args: { txHash: Hash; chainId?: number }): Promise<IEthereumTransactionProgress> {
    const { txHash, chainId } = args;
    const { publicClient } = this;
    if (chainId !== undefined && (await publicClient.getChainId()) !== chainId) {
      throw new Error('The Ethereum RPC does not match the saved transaction network.');
    }
    const expectedConfirmations = this.getTransactionFinalityBlocks();
    // Re-read inclusion until finality: an earlier receipt can be reorganized away or change outcome.
    const receipt = await getIndexedReceiptIfAvailable(publicClient, txHash);
    if (!receipt) {
      return {
        confirmations: -1,
        expectedConfirmations,
        progressPct: 0,
        isFinalized: false,
      };
    }
    const receiptBlockNumber = Number(receipt.blockNumber);
    const receiptBlockHash = receipt.blockHash;

    const latestExecutionBlockNumber = Number(await publicClient.getBlockNumber());
    const confirmations = Math.max(0, latestExecutionBlockNumber - receiptBlockNumber);
    if (confirmations >= expectedConfirmations) assertEthereumTransactionSucceeded(receipt);
    const progressPct = Math.min(100, (Math.min(confirmations, expectedConfirmations) / expectedConfirmations) * 100);

    return {
      blockNumber: receiptBlockNumber,
      blockHash: receiptBlockHash,
      confirmations,
      expectedConfirmations,
      progressPct,
      isFinalized: confirmations >= expectedConfirmations,
    };
  }

  public async isTransactionVisible(txHash: Hash, chainId?: number): Promise<boolean> {
    const { publicClient } = this;
    if (chainId !== undefined && (await publicClient.getChainId()) !== chainId) {
      throw new Error('The Ethereum RPC does not match the saved transaction network.');
    }
    let transaction: Awaited<ReturnType<PublicClient['getTransaction']>> | undefined;
    try {
      transaction = await publicClient.getTransaction({ hash: txHash });
    } catch (error) {
      if (!(error instanceof TransactionNotFoundError)) throw error;
    }

    // A mined transaction can still be waiting for its receipt to be indexed.
    if (transaction?.blockNumber != null) return true;
    if (transaction) {
      const minedNonce = await publicClient.getTransactionCount({ address: transaction.from, blockTag: 'latest' });
      if (transaction.nonce >= minedNonce) return true;
    }

    // Some providers retain stale pending transactions after their nonce is
    // consumed. A receipt still wins if this was the transaction that mined.
    try {
      return !!(await publicClient.getTransactionReceipt({ hash: txHash }));
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) return false;
      throw error;
    }
  }

  public async waitForTransactionFinality(args: {
    txHash: Hash;
    chainId?: number;
    submittedAtMs?: number;
    onProgress?: (progress: IEthereumTransactionProgress) => void;
    onRpcDelay?: (progress?: IEthereumTransactionProgress) => void;
    timeoutMs?: number;
  }): Promise<IFinalizedEthereumTransactionProgress> {
    const { txHash, chainId, submittedAtMs, onProgress, onRpcDelay, timeoutMs } = args;
    const startedAt = Date.now();
    const transactionVisibilityDeadlineMs =
      submittedAtMs == null ? undefined : submittedAtMs + this.getTransactionFinalityWaitEstimateMs();
    let lastProgress: IEthereumTransactionProgress | undefined;

    while (true) {
      const timeLeft = timeoutMs === undefined ? undefined : startedAt + timeoutMs - Date.now();
      if (timeLeft !== undefined && timeLeft <= 0) confirmationTimedOut();
      try {
        let read = this.getTransactionProgress({ txHash, chainId });
        if (timeLeft !== undefined) read = raceWithTimeout(read, timeLeft, confirmationTimedOut);
        const progress = await read;
        lastProgress = progress;
        const { blockNumber, blockHash } = progress;
        onProgress?.(progress);

        if (
          blockNumber == null &&
          transactionVisibilityDeadlineMs != null &&
          Date.now() >= transactionVisibilityDeadlineMs
        ) {
          if (!(await this.isTransactionVisible(txHash, chainId))) {
            throw new EthereumTransactionUnavailableError(txHash);
          }
        }

        if (!progress.isFinalized || blockNumber == null || !blockHash) {
          await sleep(this.getTransactionFinalityPollMs());
          continue;
        }

        return {
          ...progress,
          blockNumber,
          blockHash,
        };
      } catch (error) {
        if (error instanceof HttpRequestError || error instanceof RpcRequestError) {
          onRpcDelay?.(lastProgress);
          await sleep(this.getTransactionFinalityPollMs());
          continue;
        }

        throw error;
      }
    }

    function confirmationTimedOut(): never {
      throw new Error(
        'Ethereum confirmation is taking longer than expected. Your wallet remains attached. Check its transactions before trying again.',
      );
    }
  }

  public async finalizeTransferOutOfArgon(
    args: IEthereumFinalizeTransferOutOfArgonArgs & {
      ethereumWallet: WalletForEthereum;
      beforeBroadcast?: (txHash: Hash) => Promise<void>;
    },
  ): Promise<Hash> {
    const { ethereumWallet, beforeBroadcast } = args;

    const { chainId } = await this.loadChainConfig();
    return await this.withSubmissionLock({ chainId, from: ethereumWallet.address }, async () => {
      const { chainConfig, publicClient, transaction, unsignedTransaction } =
        await this.prepareTransferOutOfArgon(args);

      await this.configureSignerPolicy(chainConfig);
      const signature = await this.walletKeys.signEthereumTransaction(
        unsignedTransaction,
        this.walletKeys.ethereumHdPath,
        ethereumWallet,
      );

      const serializedTransaction = serializeTransaction(transaction, signature);
      const txHash = keccak256(serializedTransaction);
      await beforeBroadcast?.(txHash);

      return await submitEthereumTransaction({
        publicClient,
        serializedTransaction,
        fallbackErrorMessage: 'Unable to submit the Ethereum transfer right now.',
      });
    });
  }

  public async confirmTransferOutOfArgon(transfer: IEthereumTransferOutOfArgon): Promise<IEthereumTransferOutOfArgon> {
    if (transfer.targetBlockNumber != null && transfer.gatewayActivityNonce != null) {
      return transfer;
    }

    const chainConfig = await this.loadChainConfig();
    const { publicClient } = await this.createExecutionClient();
    const receipt = await waitForIndexedReceipt(publicClient, transfer.targetTxHash);
    const transferLog = receipt.logs.find(
      log =>
        log.address.toLowerCase() === chainConfig.gatewayAddress.toLowerCase() &&
        log.topics[0]?.toLowerCase() === EvmContracts.MintingGatewayEvents.TransferOutOfArgonFinalized.topic,
    );
    if (!transferLog) {
      throw new Error(
        `Ethereum receipt ${receipt.transactionHash} did not emit TransferOutOfArgonFinalized from gateway ${chainConfig.gatewayAddress}`,
      );
    }

    const decodedEvent = decodeEthereumGatewayActivityLog({
      data: transferLog.data,
      topics: [...transferLog.topics],
    });
    if (decodedEvent.kind !== EvmContracts.MintingGatewayEvents.TransferOutOfArgonFinalized.name) {
      throw new Error(
        `Ethereum receipt ${receipt.transactionHash} emitted the wrong gateway activity while finalizing a transfer out of Argon.`,
      );
    }

    return {
      ...transfer,
      targetBlockNumber: Number(receipt.blockNumber),
      targetBlockHash: receipt.blockHash,
      gatewayActivityNonce: decodedEvent.gatewayState.gatewayActivityNonce,
    };
  }

  public async isTransferOutOfArgonFinalized(
    request: EvmContracts.MintingGatewayTransferOutOfArgonRequest,
  ): Promise<boolean> {
    const chainConfig = await this.loadChainConfig();
    const { publicClient } = await this.createExecutionClient();
    return publicClient.readContract({
      abi: EvmContracts.mintingGatewayAbi,
      address: chainConfig.gatewayAddress,
      functionName: 'finalizedTransferOutOfArgonIds',
      args: [EvmContracts.hashMintingGatewayTransferOutOfArgonRequest(request)],
    });
  }

  public async confirmTransferToArgon(transfer: IEthereumTransferToArgon): Promise<IEthereumTransferToArgon> {
    if (
      transfer.sourceBlockNumber != null &&
      transfer.sourceLogIndex != null &&
      transfer.gatewayActivityNonce != null
    ) {
      return transfer;
    }

    const chainConfig = await this.loadChainConfig();
    const { publicClient } = await this.createExecutionClient();
    const receipt = await waitForIndexedReceipt(publicClient, transfer.sourceTxHash);
    const destinationAccountId = toArgonAccountIdHex(transfer.destinationAddress).toLowerCase();
    const tokenAddress =
      transfer.moveToken === MoveToken.ARGN ? chainConfig.argonTokenAddress : chainConfig.argonotTokenAddress;
    const runtimeAmount = convertEthereumBaseUnitsToRuntimeAmount(transfer.amountBaseUnits);

    for (const [sourceLogIndex, log] of receipt.logs.entries()) {
      if (log.address.toLowerCase() !== chainConfig.gatewayAddress.toLowerCase()) continue;
      const topic = log.topics[0]?.toLowerCase();
      if (
        topic !== EvmContracts.MintingGatewayEvents.TransferToArgonStarted.topic &&
        topic !== EvmContracts.MintingGatewayEvents.TransferToArgonFromSwapStarted.topic
      )
        continue;

      const activity = decodeEthereumGatewayActivityLog({ data: log.data, topics: [...log.topics] });
      let buyer: Hex;
      let argonAccountId: Hex;
      if (activity.kind === 'TransferToArgonStarted') {
        buyer = activity.from;
        argonAccountId = activity.argonAccountId;
      } else if (activity.kind === 'TransferToArgonFromSwapStarted') {
        buyer = activity.purchase.buyer;
        argonAccountId = activity.purchase.argonAccountId;
      } else {
        continue;
      }

      if (argonAccountId.toLowerCase() !== destinationAccountId) continue;
      if (activity.token.toLowerCase() !== tokenAddress.toLowerCase()) continue;
      if (activity.amount !== runtimeAmount) continue;
      if (transfer.sourceAddress && buyer.toLowerCase() !== transfer.sourceAddress.toLowerCase()) continue;

      return {
        ...transfer,
        sourceBlockNumber: Number(receipt.blockNumber),
        sourceBlockHash: receipt.blockHash,
        sourceLogIndex,
        gatewayActivityNonce: activity.gatewayState.gatewayActivityNonce,
      };
    }

    throw new Error(`Ethereum receipt ${receipt.transactionHash} did not emit a matching inbound gateway activity.`);
  }

  public async getReadyGatewayRelayPreview(
    finalizedClient: ArgonQueryClient,
    relayerArgonAddress: string,
    signer: { address: string; hdPath: `m/44'/60'/${string}` },
    options: GatewayRelayOptions = {},
  ): Promise<IEthereumGatewayRelayPreview> {
    const {
      publicClient: _publicClient,
      transaction: _transaction,
      unsignedTransaction: _unsignedTransaction,
      ...preview
    } = await this.prepareReadyGatewayRelay(finalizedClient, relayerArgonAddress, signer, options);
    return preview;
  }

  public async applyReadyGatewayUpdates(
    finalizedClient: ArgonQueryClient,
    relayerArgonAddress: string,
    signer: { address: string; hdPath: `m/44'/60'/${string}` },
    options: GatewayRelayOptions = {},
  ): Promise<EthereumExecutionReceipt | undefined> {
    const { chainId } = await this.loadChainConfig();
    const submitted = await this.withSubmissionLock({ chainId, from: signer.address }, async () => {
      const prepared = await this.prepareReadyGatewayRelay(finalizedClient, relayerArgonAddress, signer, options);
      if (!prepared.canRelay || !prepared.transaction || !prepared.unsignedTransaction) return;
      await this.configureSignerPolicy();
      const signature = await this.walletKeys.signEthereumTransaction(prepared.unsignedTransaction, signer.hdPath);
      const hash = await submitEthereumTransaction({
        publicClient: prepared.publicClient,
        serializedTransaction: serializeTransaction(prepared.transaction, signature),
        fallbackErrorMessage: 'Unable to submit the Ethereum relay transaction right now.',
      });
      return { hash, publicClient: prepared.publicClient };
    });
    if (!submitted) return;
    return await waitForIndexedReceipt(submitted.publicClient, submitted.hash);
  }

  public async configureSignerPolicy(
    chainConfig?: IEthereumChainConfig,
    permit?: { tokenAddress: string; spenderAddress: string },
  ) {
    const config = chainConfig ?? (await this.loadChainConfig());
    await this.walletKeys.configureEthereumSignerPolicy({
      chainId: config.chainId,
      gatewayAddress: config.gatewayAddress,
      tokenAddresses: [config.argonTokenAddress, config.argonotTokenAddress, ...(permit ? [permit.tokenAddress] : [])],
      permitSpenderAddresses: permit ? [permit.spenderAddress] : [],
    });
  }

  private async prepareReadyGatewayRelay(
    finalizedClient: ArgonQueryClient,
    relayerArgonAddress: string,
    signer: { address: string; hdPath: `m/44'/60'/${string}` },
    options: GatewayRelayOptions = {},
  ): Promise<IPreparedGatewayRelay> {
    const relayerArgonAccountId = toArgonAccountIdHex(relayerArgonAddress);
    const throughOwnerArgonAccountId = options.onlyThroughOwnedUpdate
      ? toArgonAccountIdHex(this.walletKeys.vaultingAddress)
      : undefined;
    const chainConfig = await this.loadChainConfig();
    const { chain, publicClient } = await this.createExecutionClient();
    const batch = await getReadyEthereumGatewayUpdates(
      finalizedClient,
      publicClient,
      chainConfig,
      relayerArgonAccountId,
      {
        throughOwnerArgonAccountId,
      },
    );
    const signerAddress = getAddress(signer.address);
    const ethereumBalanceWei = await publicClient.getBalance({ address: signerAddress });
    const activationCount = batch.updates.filter(
      update => update.kind === EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.mintingAuthorityActivate,
    ).length;
    const deactivationCount = batch.updates.filter(
      update => update.kind === EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.mintingAuthorityDeactivate,
    ).length;
    const firstQueueNonce = batch.updates[0]?.queueNonce;
    const lastQueueNonce = batch.updates.at(-1)?.queueNonce;

    if (batch.paused) {
      return {
        publicClient,
        signerAddress,
        ethereumBalanceWei,
        expectedRepaymentMicrogons: batch.expectedRepaymentMicrogons,
        estimatedMicrogonsPerEth: batch.estimatedMicrogonsPerEth,
        updateCount: batch.updates.length,
        activationCount,
        deactivationCount,
        firstQueueNonce,
        lastQueueNonce,
        isPaused: true,
        canRelay: false,
        reason: 'paused',
      };
    }

    if (!batch.updates.length) {
      return {
        publicClient,
        signerAddress,
        ethereumBalanceWei,
        expectedRepaymentMicrogons: batch.expectedRepaymentMicrogons,
        estimatedMicrogonsPerEth: batch.estimatedMicrogonsPerEth,
        updateCount: batch.updates.length,
        activationCount,
        deactivationCount,
        firstQueueNonce,
        lastQueueNonce,
        isPaused: false,
        canRelay: false,
        reason: 'noReadyUpdates',
      };
    }
    const supportsVersionedCouncils = await supportsVersionedEthereumCouncils(publicClient, chainConfig.gatewayAddress);
    if (!supportsVersionedCouncils && batch.requiredCouncilVersion > 0) {
      throw new Error('Upgrade the Ethereum gateway contract before relaying a versioned council.');
    }
    const { transaction, unsignedTransaction, feeEstimateWei } = await buildEthereumUnsignedTransaction({
      publicClient,
      from: signerAddress,
      chainId: chain.id,
      to: chainConfig.gatewayAddress,
      data: encodeFunctionData({
        abi: supportsVersionedCouncils ? EvmContracts.mintingGatewayAbi : ethereumGatewayV0Abi,
        functionName: 'applyGatewayUpdates',
        args: [batch.currentCouncil, batch.updates, relayerArgonAccountId],
      }),
    });

    const shouldRequireCompensation = !options.allowUncompensatedRelay;
    let reason: IEthereumGatewayRelayPreview['reason'];

    if (shouldRequireCompensation && batch.expectedRepaymentMicrogons <= 0n) {
      reason = 'uncompensatedSharedBatch';
    } else if (
      shouldRequireCompensation &&
      batch.estimatedMicrogonsPerEth > 0n &&
      convertWeiToMicrogons(feeEstimateWei, batch.estimatedMicrogonsPerEth) > batch.expectedRepaymentMicrogons
    ) {
      reason = 'repaymentTooLow';
    } else if (ethereumBalanceWei < feeEstimateWei) {
      reason = 'insufficientBalance';
    }

    return {
      publicClient,
      transaction,
      unsignedTransaction,
      signerAddress,
      ethereumBalanceWei,
      feeEstimateWei,
      expectedRepaymentMicrogons: batch.expectedRepaymentMicrogons,
      estimatedMicrogonsPerEth: batch.estimatedMicrogonsPerEth,
      updateCount: batch.updates.length,
      activationCount,
      deactivationCount,
      firstQueueNonce,
      lastQueueNonce,
      isPaused: false,
      canRelay: !reason,
      reason,
    };
  }

  private async loadChainConfig(): Promise<IEthereumChainConfig> {
    const chainConfig = await loadEthereumChainConfigForRpc(this.executionRpcUrl);
    if (!chainConfig) {
      throw new Error('Ethereum transfer gateway is not configured on this network.');
    }

    return chainConfig;
  }

  private async createExecutionClient() {
    const chainConfig = await this.loadChainConfig();
    const resolvedExecutionRpcUrl = this.executionRpcUrl.trim();
    if (!resolvedExecutionRpcUrl) {
      throw new Error('Ethereum execution RPC is not configured for this app instance.');
    }
    const chain = defineChain({
      id: chainConfig.chainId,
      name: 'argon-wallet-ethereum',
      nativeCurrency: {
        name: 'Ether',
        symbol: 'ETH',
        decimals: 18,
      },
      rpcUrls: {
        default: {
          http: [resolvedExecutionRpcUrl],
        },
      },
    });
    const publicClient = createEthereumPublicClientForRpc(resolvedExecutionRpcUrl, chain);

    return {
      chain,
      publicClient,
    };
  }

  private async prepareTransferOutOfArgon(
    args: IEthereumFinalizeTransferOutOfArgonArgs & { ethereumWallet: WalletForEthereum },
  ) {
    const { request, proof, ethereumWallet } = args;
    const chainConfig = await this.loadChainConfig();
    const { chain, publicClient } = await this.createExecutionClient();

    try {
      const prepared = await buildEthereumUnsignedTransaction({
        publicClient,
        from: getAddress(ethereumWallet.address),
        chainId: chain.id,
        to: chainConfig.gatewayAddress,
        data: encodeFunctionData({
          abi: EvmContracts.mintingGatewayAbi,
          functionName: 'finalizeTransferOutOfArgon',
          args: [request, proof],
        }),
      });
      return { chainConfig, publicClient, ...prepared };
    } catch (error) {
      if (!(error instanceof BaseError)) throw error;
      const insufficientFunds = error.walk(cause => cause instanceof InsufficientFundsError);
      if (insufficientFunds) throw new EthereumTransferOutError(error, insufficientFunds.name);
      if (error.walk(cause => cause instanceof ExecutionRevertedError) === null) throw error;

      const decoded = getContractError(error, {
        abi: EvmContracts.mintingGatewayAbi,
        address: chainConfig.gatewayAddress,
        functionName: 'finalizeTransferOutOfArgon',
        args: [request, proof],
      }).walk(cause => cause instanceof ContractFunctionRevertedError);
      const errorName = decoded instanceof ContractFunctionRevertedError ? decoded.data?.errorName : undefined;
      const blockNumber = await publicClient.getBlockNumber({ cacheTime: 0 }).catch(() => undefined);
      if (blockNumber !== undefined) {
        const gatewayState = await Promise.all([
          publicClient.readContract({
            address: chainConfig.gatewayAddress,
            abi: EvmContracts.mintingGatewayAbi,
            functionName: 'maxTransferOutMicrogonsPerArgonot',
            blockNumber,
          }),
          publicClient.readContract({
            address: chainConfig.gatewayAddress,
            abi: EvmContracts.mintingGatewayAbi,
            functionName: 'finalizedTransferOutOfArgonIds',
            args: [EvmContracts.hashMintingGatewayTransferOutOfArgonRequest(request)],
            blockNumber,
          }),
        ]).catch(() => undefined);
        if (gatewayState) {
          const [maximumRate, isFinalized] = gatewayState;
          // The replay marker covers both delivery and cancellation, so native settlement must resolve it.
          if (isFinalized) throw new EthereumTransferOutError(error, 'TransferOutOfArgonAlreadyFinalized');
          if (request.microgonsPerArgonot > maximumRate) {
            throw new EthereumTransferOutError(error, 'InvalidTransferOutRate', request.validUntilBlock - blockNumber);
          }
        }
        if (blockNumber > request.validUntilBlock)
          throw new EthereumTransferOutError(error, 'TransferOutOfArgonExpired');
      }

      throw new EthereumTransferOutError(error, errorName);
    }
  }

  private async prepareTransferToArgon(args: {
    moveToken: IEthereumMoveToken;
    amountBaseUnits: bigint;
    destinationAddress: string;
    ethereumWallet: WalletForEthereum;
  }) {
    const { moveToken, amountBaseUnits, destinationAddress, ethereumWallet } = args;
    const mainchainClient = await getMainchainClient(false);
    const chainConfig = await this.loadChainConfig();
    const tokenAddress =
      moveToken === MoveToken.ARGNOT ? chainConfig.argonotTokenAddress : chainConfig.argonTokenAddress;
    const { chain, publicClient } = await this.createExecutionClient();
    const from = getAddress(ethereumWallet.address);
    const runtimeAmount = convertEthereumBaseUnitsToRuntimeAmount(amountBaseUnits);
    const latestBlock = await publicClient.getBlock();
    const permitDeadline = latestBlock.timestamp + 3600n;
    const [permitNonce, tokenName, tokenBalance] = await Promise.all([
      publicClient.readContract({
        address: tokenAddress,
        abi: EvmContracts.argonTokenAbi,
        functionName: 'nonces',
        args: [from],
      }),
      publicClient.readContract({
        address: tokenAddress,
        abi: EvmContracts.argonTokenAbi,
        functionName: 'name',
      }),
      publicClient.readContract({
        address: tokenAddress,
        abi: EvmContracts.argonTokenAbi,
        functionName: 'balanceOf',
        args: [from],
      }),
    ]);

    if (tokenBalance < amountBaseUnits) {
      await ethereumWallet.refresh();
      const available = tokenBalance - (tokenBalance % EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE);
      if (available < ETHEREUM_MIN_TRANSFER_AMOUNT * EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE) {
        throw new Error(
          `Your Ethereum wallet has ${formatUnits(available, 18)} ${moveToken}. Add ${moveToken} to reach the 0.01 ${moveToken} minimum transfer.`,
        );
      }
      throw new Error(
        `Your Ethereum wallet has ${formatUnits(available, 18)} ${moveToken}. Choose a smaller amount and retry.`,
      );
    }

    await this.configureSignerPolicy(chainConfig);
    const permitSignature = await this.walletKeys.signEthereumPermit({
      tokenAddress,
      tokenName,
      tokenVersion: '1',
      spenderAddress: chainConfig.gatewayAddress,
      value: amountBaseUnits,
      nonce: permitNonce,
      deadline: permitDeadline,
      wallet: ethereumWallet,
    });
    const argonDestination = mainchainClient.createType('AccountId32', destinationAddress).toHex();
    const callData = encodeFunctionData({
      abi: EvmContracts.mintingGatewayAbi,
      functionName: 'startTransferToArgon',
      args: [
        tokenAddress,
        runtimeAmount,
        argonDestination,
        permitDeadline,
        permitSignature.v,
        permitSignature.r,
        permitSignature.s,
      ],
    });
    const { transaction, unsignedTransaction, feeEstimateWei } = await buildEthereumUnsignedTransaction({
      publicClient,
      from,
      chainId: chain.id,
      to: chainConfig.gatewayAddress,
      data: callData,
    });

    return {
      publicClient,
      transaction,
      unsignedTransaction,
      feeEstimateWei,
    };
  }
}

export async function loadEthereumChainConfig(executionRpcUrl?: string): Promise<IEthereumChainConfig | undefined> {
  const resolvedExecutionRpcUrl = getEthereumExecutionRpcUrl(executionRpcUrl);
  if (!resolvedExecutionRpcUrl) {
    return undefined;
  }

  return loadEthereumChainConfigForRpc(resolvedExecutionRpcUrl);
}

async function loadEthereumChainConfigForRpc(executionRpcUrl: string): Promise<IEthereumChainConfig | undefined> {
  const resolvedExecutionRpcUrl = executionRpcUrl.trim();
  if (!resolvedExecutionRpcUrl) {
    return undefined;
  }

  const cached = ethereumChainConfigPromises.get(resolvedExecutionRpcUrl);
  if (cached) return cached;

  // Allow the mainchain config read and a full pass through the configured Ethereum endpoints.
  const configTimeout =
    ETHEREUM_EXECUTION_RPC_TRANSPORT.timeoutMs * (1 + getEthereumExecutionRpcUrls(resolvedExecutionRpcUrl).length);
  const configPromise = readEthereumRpc(readConfig(), configTimeout);
  ethereumChainConfigPromises.set(resolvedExecutionRpcUrl, configPromise);

  try {
    const config = await configPromise;
    if (!config) {
      ethereumChainConfigPromises.delete(resolvedExecutionRpcUrl);
    }

    return config;
  } catch (error) {
    ethereumChainConfigPromises.delete(resolvedExecutionRpcUrl);
    throw error;
  }

  async function readConfig() {
    const ethereumClient = createEthereumPublicClientForRpc(resolvedExecutionRpcUrl);
    const client = await getMainchainClient(false);
    let config;

    try {
      config = await client.query.crosschainTransfer.chainConfigBySourceChain('Ethereum');
    } catch (error) {
      const clientType = (client as { clientType?: string }).clientType;
      const isDisconnectedRead = client.isConnected === false || String(error).includes('WebSocket is not connected');
      if (clientType !== 'pruned' || !isDisconnectedRead) {
        throw error;
      }

      config = await (await getMainchainClient(true)).query.crosschainTransfer.chainConfigBySourceChain('Ethereum');
    }

    if (config?.type !== 'Evm') return undefined;

    const ethereumConfig = config.value;
    return {
      chainId: await ethereumClient.getChainId(),
      gatewayAddress: getAddress(ethereumConfig.gateway),
      argonTokenAddress: getAddress(ethereumConfig.argonToken),
      argonotTokenAddress: getAddress(ethereumConfig.argonotToken),
    };
  }
}

// Some native transports can receive headers and then wait indefinitely for the body.
function readEthereumRpc<T>(read: Promise<T>, timeoutMs = 2 * ETHEREUM_EXECUTION_RPC_TRANSPORT.timeoutMs): Promise<T> {
  // A silent primary can consume the first transport timeout before the fallback starts.
  return raceWithTimeout(read, timeoutMs, () => {
    throw new Error('Ethereum did not respond in time. Check your connection and try again.');
  });
}

export function createEthereumPublicClient(
  chain?: Parameters<typeof createPublicClient>[0]['chain'],
  executionRpcUrl?: string,
  signal?: AbortSignal,
): PublicClient {
  const resolvedExecutionRpcUrl = getEthereumExecutionRpcUrl(executionRpcUrl);
  if (!resolvedExecutionRpcUrl) {
    throw new Error('Ethereum execution RPC is not configured for this app instance.');
  }

  return createEthereumPublicClientForRpc(resolvedExecutionRpcUrl, chain, signal);
}

function createEthereumPublicClientForRpc(
  executionRpcUrl: string,
  chain?: Parameters<typeof createPublicClient>[0]['chain'],
  signal?: AbortSignal,
): PublicClient {
  const executionRpcUrls = getEthereumExecutionRpcUrls(executionRpcUrl).map(url => {
    const parsedUrl = new URL(url);
    if (parsedUrl.hostname !== 'host.docker.internal') {
      return url;
    }

    parsedUrl.hostname = '127.0.0.1';
    return parsedUrl.toString();
  });
  const transports = executionRpcUrls.map((url, index) => {
    // A preview makes several reads. Leave time to try the next provider if this one stalls.
    const timeoutMs = ETHEREUM_EXECUTION_RPC_TRANSPORT.timeoutMs;
    const previewTimeoutMs = index < executionRpcUrls.length - 1 ? 2_000 : timeoutMs;
    return http(url, {
      retryCount: ETHEREUM_EXECUTION_RPC_TRANSPORT.requestRetryCount,
      timeout: timeoutMs,
      fetchFn: signal ? (_input, init) => fetchWithTimeout(url, { ...init, signal }, previewTimeoutMs) : fetch,
    });
  });

  const fallbackTransport = fallback(transports, {
    retryCount: ETHEREUM_EXECUTION_RPC_TRANSPORT.fallbackRetryCount,
    shouldThrow: error => signal?.aborted || shouldThrow(error),
  });
  const client = createPublicClient({
    ...(chain ? { chain } : {}),
    transport: fallbackTransport,
  });
  client.transport.onResponse(({ error, method, status, transport }) => {
    if (status !== 'error' || signal?.aborted || shouldThrow(error)) {
      return;
    }

    logEthereumExecutionRpcFallback({
      executionRpcUrls,
      failedRpcUrl: transport.value?.url,
      method,
    });
  });

  return client;
}

function convertEthereumBaseUnitsToRuntimeAmount(amountBaseUnits: bigint): bigint {
  if (amountBaseUnits % EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE !== 0n) {
    throw new Error('Ethereum token balance is not aligned to Argon runtime units.');
  }

  return amountBaseUnits / EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE;
}

export function getDefaultEthereumExecutionRpcUrl(): string | undefined {
  return getEthereumExecutionRpcUrls()[0];
}

export function getEthereumExecutionRpcUrl(configuredExecutionRpcUrl?: string): string | undefined {
  const resolvedConfiguredExecutionRpcUrl = configuredExecutionRpcUrl?.trim();
  if (resolvedConfiguredExecutionRpcUrl) {
    return resolvedConfiguredExecutionRpcUrl;
  }

  return getDefaultEthereumExecutionRpcUrl();
}

export function getDefaultEthereumBeaconApiUrl(): string | undefined {
  return NetworkConfig.get().ethereumNetwork.beaconApiUrl.trim() || undefined;
}

export function getEthereumBeaconApiUrl(configuredBeaconApiUrl?: string): string | undefined {
  if (configuredBeaconApiUrl === '') {
    return undefined;
  }

  const resolvedConfiguredBeaconApiUrl = configuredBeaconApiUrl?.trim();
  if (resolvedConfiguredBeaconApiUrl) {
    return resolvedConfiguredBeaconApiUrl;
  }

  return getDefaultEthereumBeaconApiUrl();
}

// Keep runtime batching aligned with the integration harness so approval relays hit Ethereum exactly once.
async function getReadyEthereumGatewayUpdates(
  finalizedClient: ArgonQueryClient,
  gatewayClient: Pick<PublicClient, 'readContract'>,
  chainConfig: IEthereumChainConfig,
  relayerArgonAccountId: Hex,
  options: { throughOwnerArgonAccountId?: Hex } = {},
  maxQueueEntries = 100,
): Promise<{
  currentCouncil: IEthereumGatewayCouncilSnapshot;
  requiredCouncilVersion: number;
  estimatedMicrogonsPerEth: bigint;
  paused: boolean;
  updates: IEthereumGatewayUpdate[];
  expectedRepaymentMicrogons: bigint;
}> {
  const currentCouncilHashOption =
    await finalizedClient.query.crosschainTransfer.activeGlobalIssuanceCouncilByDestinationChain('Ethereum');
  if (!currentCouncilHashOption) {
    throw new Error('Active GlobalIssuanceCouncil not found for Ethereum.');
  }

  const currentCouncilHash = toHexValue(currentCouncilHashOption);
  const councilCache = new Map<Hex, LoadedCouncil>();
  const currentCouncil = await loadCouncilByHash(finalizedClient, currentCouncilHash, councilCache);
  const hashContext = {
    chainId: BigInt(chainConfig.chainId),
    gatewayAddress: chainConfig.gatewayAddress,
  };
  const repaymentPricingOption =
    await finalizedClient.query.crosschainTransfer.mintingAuthorityActivationRepaymentPricingByDestinationChain(
      'Ethereum',
    );
  const repaymentPricing = repaymentPricingOption ?? undefined;
  const estimatedMicrogonsPerEth = repaymentPricing?.estimatedMicrogonsPerEth ?? 0n;
  const singleSignatureRepaymentQuoteMicrogons = repaymentPricing
    ? convertWeiToMicrogons(
        repaymentPricing.signatureGasCost * repaymentPricing.estimatedWeiPerGas,
        estimatedMicrogonsPerEth,
      )
    : 0n;

  const [rawArgonApprovalsNonce, rawArgonApprovalsHash, rawPaused] = await Promise.all([
    gatewayClient.readContract({
      abi: EvmContracts.mintingGatewayAbi,
      address: chainConfig.gatewayAddress,
      functionName: 'argonApprovalsNonce',
    }),
    gatewayClient.readContract({
      abi: EvmContracts.mintingGatewayAbi,
      address: chainConfig.gatewayAddress,
      functionName: 'argonApprovalsHash',
    }),
    gatewayClient.readContract({
      abi: EvmContracts.mintingGatewayAbi,
      address: chainConfig.gatewayAddress,
      functionName: 'paused',
    }),
  ]);
  const argonApprovalsNonce = rawArgonApprovalsNonce;
  const argonApprovalsHash = rawArgonApprovalsHash;
  const paused = rawPaused;
  const relayableUpdates: RelayableGatewayUpdate[] = [];
  let expectedPreviousApprovalHash = argonApprovalsHash;

  if (!paused) {
    for (let queueNonce = argonApprovalsNonce + 1n; relayableUpdates.length < maxQueueEntries; queueNonce += 1n) {
      const entryOption = await finalizedClient.query.crosschainTransfer.councilApprovalQueueByDestinationChainAndNonce(
        'Ethereum',
        queueNonce,
      );
      if (!entryOption) {
        break;
      }

      const entry = entryOption;
      const approvingCouncilHash = toHexValue(entry.approvingCouncilHash);
      const approvingCouncil = await loadCouncilByHash(finalizedClient, approvingCouncilHash, councilCache);
      if (!queueEntryHasQuorum(entry, approvingCouncil)) {
        break;
      }

      if (toHexValue(entry.previousApprovalHash) !== expectedPreviousApprovalHash) {
        throw new Error(
          `Queue nonce ${queueNonce} expected previous approval hash ${expectedPreviousApprovalHash}, received ${toHexValue(entry.previousApprovalHash)}`,
        );
      }

      const relayableUpdate = await buildGatewayUpdate(finalizedClient, hashContext, queueNonce, {
        entry,
        approvingCouncilHash,
        councilCache,
      });
      relayableUpdates.push(relayableUpdate);
      expectedPreviousApprovalHash = toHexValue(entry.approvalHash);
    }
  }

  let readyRelayableUpdates = relayableUpdates;
  if (options.throughOwnerArgonAccountId) {
    const ownerArgonAccountIdLower = options.throughOwnerArgonAccountId.toLowerCase();
    let lastOwnedUpdateIndex = -1;

    for (let index = relayableUpdates.length - 1; index >= 0; index -= 1) {
      if (relayableUpdates[index].ownerArgonAccountId?.toLowerCase() === ownerArgonAccountIdLower) {
        lastOwnedUpdateIndex = index;
        break;
      }
    }

    readyRelayableUpdates = lastOwnedUpdateIndex >= 0 ? relayableUpdates.slice(0, lastOwnedUpdateIndex + 1) : [];
  }

  const updates = readyRelayableUpdates.map(({ update }) => update);
  for (let index = 0; index < updates.length; index += 1) {
    const isBorder =
      updates[index].kind === EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.globalIssuanceCouncilRotate ||
      index === updates.length - 1;
    if (isBorder || updates[index].signatures.length === 0) continue;
    updates[index] = {
      ...updates[index],
      signatures: [],
    };
  }

  const expectedRepaymentMicrogons = calculateExpectedGatewayRelayRepaymentMicrogons({
    relayableUpdates: readyRelayableUpdates,
    relayerArgonAccountId,
    singleSignatureRepaymentQuoteMicrogons,
  });

  return {
    currentCouncil,
    requiredCouncilVersion: Math.max(
      currentCouncil.version,
      ...readyRelayableUpdates.map(update => update.councilVersion ?? 0),
    ),
    estimatedMicrogonsPerEth,
    paused,
    updates,
    expectedRepaymentMicrogons,
  };
}

async function buildGatewayUpdate(
  finalizedClient: ArgonQueryClient,
  hashContext: MintingGatewayHashContext,
  queueNonce: bigint,
  queueItem: {
    entry: NonNullable<CrosschainTransferCouncilApprovalQueueByDestinationChainAndNonceResultSpec151>;
    approvingCouncilHash: Hex;
    councilCache: Map<Hex, LoadedCouncil>;
  },
): Promise<RelayableGatewayUpdate> {
  const { entry, approvingCouncilHash, councilCache } = queueItem;
  if (entry.target.type === 'GlobalIssuanceCouncilRotation') {
    const signatures = getSortedSignatures(entry.signatures);
    const nextCouncilHash = toHexValue(entry.target.value);
    const nextCouncil = await loadCouncilByHash(finalizedClient, nextCouncilHash, councilCache);
    const target: MintingGatewayGlobalIssuanceCouncilRotateTarget = {
      council: nextCouncil,
      epochMicrogonsPerArgonot: nextCouncil.epochMicrogonsPerArgonot,
      inflationPercentSinceLaunch: nextCouncil.inflationPercentSinceLaunch,
    };
    const calculatedCouncilHash = EvmContracts.hashMintingGatewayGlobalIssuanceCouncil(nextCouncil);
    const targetPayloadHash = EvmContracts.hashMintingGatewayRotateGlobalIssuanceCouncil(hashContext, target);
    const approvalHash = EvmContracts.hashMintingGatewayRotateGlobalIssuanceCouncilApproval(hashContext, {
      queueNonce,
      approvingCouncilHash,
      previousUpdateHash: toHexValue(entry.previousApprovalHash),
      target,
    });

    if (calculatedCouncilHash !== nextCouncilHash) {
      throw new Error(`Queue nonce ${queueNonce} target council hash does not match council`);
    }
    if (toHexValue(entry.targetPayloadHash) !== targetPayloadHash) {
      throw new Error(`Queue nonce ${queueNonce} target payload hash does not match council`);
    }
    if (toHexValue(entry.approvalHash) !== approvalHash) {
      throw new Error(`Queue nonce ${queueNonce} approval hash does not match council rotation`);
    }

    return {
      councilVersion: nextCouncil.version,
      update: {
        queueNonce,
        kind: EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.globalIssuanceCouncilRotate,
        payload: EvmContracts.encodeMintingGatewayGlobalIssuanceCouncilRotateTarget(target),
        signatures,
      },
    };
  }

  if (entry.target.type === 'MintingAuthorityDeactivation') {
    const signingKey = getAddress(toHexValue(entry.target.value));
    const authority = await finalizedClient.query.crosschainTransfer.mintingAuthoritiesBySigner(signingKey);
    if (!authority) {
      throw new Error(`Minting authority deactivation ${signingKey} not found for queue nonce ${queueNonce}`);
    }

    if (authority.destinationChain.type !== 'Ethereum') {
      throw new Error(
        `Minting authority ${signingKey} belongs to ${String(authority.destinationChain.type)}, expected Ethereum`,
      );
    }

    const target = { signingKey };
    const payload = EvmContracts.encodeMintingGatewayMintingAuthorityDeactivateTarget(target);
    const targetPayloadHash = keccak256(payload);
    const approvalHash = EvmContracts.hashMintingGatewayGatewayUpdateApproval(hashContext, {
      queueNonce,
      approvingCouncilHash,
      kind: EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.mintingAuthorityDeactivate,
      targetId: signingKeyTargetId(signingKey),
      targetPayloadHash,
      previousUpdateHash: toHexValue(entry.previousApprovalHash),
    });

    if (toHexValue(entry.targetPayloadHash) !== targetPayloadHash) {
      throw new Error(`Queue nonce ${queueNonce} target payload hash does not match deactivation`);
    }
    if (toHexValue(entry.approvalHash) !== approvalHash) {
      throw new Error(
        `Queue nonce ${queueNonce} approval hash does not match deactivation: actual=${toHexValue(entry.approvalHash)} expected=${approvalHash} previous=${toHexValue(entry.previousApprovalHash)} council=${approvingCouncilHash}`,
      );
    }

    return {
      ownerArgonAccountId: toArgonAccountIdHex(authority.accountId),
      update: {
        queueNonce,
        kind: EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.mintingAuthorityDeactivate,
        payload,
        signatures: getSortedSignatures(entry.signatures),
      },
    };
  }

  const signingKey = getAddress(toHexValue(entry.target.value));
  const authority = await finalizedClient.query.crosschainTransfer.mintingAuthoritiesBySigner(signingKey);
  if (!authority) {
    throw new Error(`Minting authority activation ${signingKey} not found for queue nonce ${queueNonce}`);
  }

  if (authority.destinationChain.type !== 'Ethereum') {
    throw new Error(
      `Minting authority ${signingKey} belongs to ${String(authority.destinationChain.type)}, expected Ethereum`,
    );
  }

  const target = {
    microgonCollateral: authority.gatewayRemainingMicrogonCollateral,
    micronotCollateral: authority.gatewayRemainingMicronotCollateral,
    signingKey,
  };
  const payload = EvmContracts.encodeMintingGatewayMintingAuthorityActivationTarget(target);
  const targetPayloadHash = EvmContracts.hashMintingGatewayActivateMintingAuthority(hashContext, target);
  const approvalHash = EvmContracts.hashMintingGatewayGatewayUpdateApproval(hashContext, {
    queueNonce,
    approvingCouncilHash,
    kind: EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.mintingAuthorityActivate,
    targetId: signingKeyTargetId(signingKey),
    targetPayloadHash,
    previousUpdateHash: toHexValue(entry.previousApprovalHash),
  });

  if (toHexValue(entry.targetPayloadHash) !== targetPayloadHash) {
    throw new Error(`Queue nonce ${queueNonce} target payload hash does not match authority`);
  }
  if (toHexValue(entry.approvalHash) !== approvalHash) {
    throw new Error(
      `Queue nonce ${queueNonce} approval hash does not match authority: actual=${toHexValue(entry.approvalHash)} expected=${approvalHash} previous=${toHexValue(entry.previousApprovalHash)} council=${approvingCouncilHash} targetPayload=${toHexValue(entry.targetPayloadHash)}`,
    );
  }

  const baseRepaymentQuoteMicrogons = authority.activationBaseRepaymentQuote;
  const heldRepaymentMicrogons = baseRepaymentQuoteMicrogons + authority.activationSignatureRepaymentQuote;

  return {
    ownerArgonAccountId: toArgonAccountIdHex(authority.accountId),
    activationSettlement: {
      heldRepaymentMicrogons,
      baseRepaymentQuoteMicrogons,
    },
    update: {
      queueNonce,
      kind: EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.mintingAuthorityActivate,
      payload,
      signatures: getSortedSignatures(entry.signatures),
    },
  };
}

async function loadCouncilByHash(
  client: ArgonQueryClient,
  councilHash: Hex,
  cache: Map<Hex, LoadedCouncil>,
): Promise<LoadedCouncil> {
  const cached = cache.get(councilHash);
  if (cached) {
    return cached;
  }

  const council = await client.query.crosschainTransfer.globalIssuanceCouncilByHash(councilHash);
  if (!council) {
    throw new Error(`GlobalIssuanceCouncil ${councilHash} not found.`);
  }

  const loaded = {
    ...toEthereumGatewayCouncil(council),
    totalWeight: council.totalWeight,
  };

  cache.set(councilHash, loaded);
  return loaded;
}

function queueEntryHasQuorum(
  entry: NonNullable<CrosschainTransferCouncilApprovalQueueByDestinationChainAndNonceResultSpec151>,
  council: LoadedCouncil,
): boolean {
  let signedWeight = 0n;

  for (const signer of Object.keys(entry.signatures)) {
    const signerAddress = getAddress(toHexValue(signer));
    const memberIndex = council.signers.findIndex(signer => signer === signerAddress);
    if (memberIndex === -1) {
      throw new Error(`Signature submitted by ${signerAddress}, which is not in the council`);
    }

    signedWeight += council.weights[memberIndex];
  }

  return hasGatewayApprovalQuorum({
    approvedWeight: signedWeight,
    totalWeight: council.totalWeight,
    signatureCount: Object.keys(entry.signatures).length,
    memberCount: council.signers.length,
  });
}

export function hasGatewayApprovalQuorum(args: {
  approvedWeight: bigint;
  totalWeight: bigint;
  signatureCount: number;
  memberCount: number;
}) {
  if (args.approvedWeight * 100n >= args.totalWeight * 90n) {
    return true;
  }

  const unsignedMemberCount = args.memberCount - args.signatureCount;
  return unsignedMemberCount <= 2 && args.approvedWeight * 100n >= args.totalWeight * 80n;
}

function calculateExpectedGatewayRelayRepaymentMicrogons(args: {
  relayableUpdates: RelayableGatewayUpdate[];
  relayerArgonAccountId: Hex;
  singleSignatureRepaymentQuoteMicrogons: bigint;
}) {
  const { relayableUpdates, relayerArgonAccountId, singleSignatureRepaymentQuoteMicrogons } = args;
  let totalRepaymentMicrogons = 0n;
  const pendingActivations: RelayableGatewayUpdate[] = [];
  let carriedSignatureCount = 0;
  const lastUpdateIndex = relayableUpdates.length - 1;

  for (let index = 0; index < relayableUpdates.length; index += 1) {
    const relayableUpdate = relayableUpdates[index];
    const { activationSettlement, update } = relayableUpdate;
    if (activationSettlement) {
      pendingActivations.push(relayableUpdate);
    }

    const isBorder =
      update.kind === EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.globalIssuanceCouncilRotate ||
      index === lastUpdateIndex;
    if (!isBorder) {
      continue;
    }

    carriedSignatureCount += update.signatures.length;
    if (!pendingActivations.length) {
      continue;
    }

    for (const pendingActivation of pendingActivations) {
      totalRepaymentMicrogons += calculateExpectedActivationRelayRepaymentMicrogons({
        relayableUpdate: pendingActivation,
        relayerArgonAccountId,
        coactivationCount: pendingActivations.length,
        sharedSignatureCount: carriedSignatureCount,
        singleSignatureRepaymentQuoteMicrogons,
      });
    }

    pendingActivations.length = 0;
    carriedSignatureCount = 0;
  }

  return totalRepaymentMicrogons;
}

function calculateExpectedActivationRelayRepaymentMicrogons(args: {
  relayableUpdate: RelayableGatewayUpdate;
  relayerArgonAccountId: Hex;
  coactivationCount: number;
  sharedSignatureCount: number;
  singleSignatureRepaymentQuoteMicrogons: bigint;
}) {
  const {
    relayableUpdate,
    relayerArgonAccountId,
    coactivationCount,
    sharedSignatureCount,
    singleSignatureRepaymentQuoteMicrogons,
  } = args;
  const { ownerArgonAccountId, activationSettlement } = relayableUpdate;

  if (!activationSettlement) {
    return 0n;
  }

  if (ownerArgonAccountId?.toLowerCase() === relayerArgonAccountId.toLowerCase()) {
    return activationSettlement.heldRepaymentMicrogons;
  }
  if (coactivationCount < 1 || sharedSignatureCount < 1 || singleSignatureRepaymentQuoteMicrogons <= 0n) {
    return 0n;
  }

  const requestedSharedSignatureRepaymentMicrogons = divideCeil(
    singleSignatureRepaymentQuoteMicrogons * BigInt(sharedSignatureCount),
    BigInt(coactivationCount),
  );
  const requestedRepaymentMicrogons =
    activationSettlement.baseRepaymentQuoteMicrogons + requestedSharedSignatureRepaymentMicrogons;

  if (requestedRepaymentMicrogons > activationSettlement.heldRepaymentMicrogons) {
    return activationSettlement.heldRepaymentMicrogons;
  }

  return requestedRepaymentMicrogons;
}

function signingKeyTargetId(signingKey: Address): Hex {
  return `0x${signingKey.slice(2).padStart(64, '0').toLowerCase()}`;
}

function getSortedSignatures(
  signatures: NonNullable<CrosschainTransferCouncilApprovalQueueByDestinationChainAndNonceResultSpec151>['signatures'],
): Hex[] {
  return Object.entries(signatures)
    .sort(([leftSigner], [rightSigner]) => toHexValue(leftSigner).localeCompare(toHexValue(rightSigner)))
    .map(([, signature]) => toEvmRecoverableSignature(toHexValue(signature)));
}

export function toHexValue(value: string): Hex {
  return value as Hex;
}

export { toArgonAccountIdHex } from '@argonprotocol/apps-core';

export function toEvmRecoverableSignature(signature: Hex): Hex {
  const bytes = hexToU8a(signature);
  if (bytes.length !== 65) {
    throw new Error(`Expected 65-byte ECDSA signature, received ${bytes.length} bytes.`);
  }
  if (bytes[64] <= 1) {
    bytes[64] += 27;
  }
  return u8aToHex(bytes);
}

function convertWeiToMicrogons(wei: bigint, estimatedMicrogonsPerEth: bigint) {
  return (wei * estimatedMicrogonsPerEth) / 10n ** 18n;
}

function divideCeil(dividend: bigint, divisor: bigint) {
  return (dividend + divisor - 1n) / divisor;
}

export async function buildEthereumUnsignedTransaction(args: {
  publicClient: PublicClient;
  from: Address;
  chainId: number;
  to: Address;
  data: Hex;
}): Promise<{ transaction: TransactionSerializableEIP1559; unsignedTransaction: Hex; feeEstimateWei: bigint }> {
  const { publicClient, from, chainId, to, data } = args;
  const [pendingNonce, minedNonce, gasEstimate, fees] = await Promise.all([
    publicClient.getTransactionCount({ address: from, blockTag: 'pending' }),
    publicClient.getTransactionCount({ address: from, blockTag: 'latest' }),
    publicClient.estimateGas({ account: from, to, data, value: 0n }),
    publicClient.estimateFeesPerGas(),
  ]);
  const fallbackGasPrice = fees.gasPrice ?? (await publicClient.getGasPrice());
  // The gateway estimate can update the current block's activity locator, while the mined
  // transaction may need the more expensive path that creates the next block locator.
  const gas = (gasEstimate * 12n) / 10n + 50_000n;
  const maxFeePerGas = fees.maxFeePerGas ?? fallbackGasPrice;
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas ?? fallbackGasPrice;

  const transaction: TransactionSerializableEIP1559 = {
    chainId,
    nonce: Math.max(pendingNonce, minedNonce),
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
    to,
    value: 0n,
    data,
    type: 'eip1559',
    accessList: [],
  };

  return {
    transaction,
    unsignedTransaction: serializeTransaction(transaction),
    feeEstimateWei: gas * maxFeePerGas,
  };
}

async function estimateEthereumFeeWeiForGas(publicClient: PublicClient, gas: bigint) {
  const fees = await publicClient.estimateFeesPerGas();
  const fallbackGasPrice = fees.gasPrice ?? (await publicClient.getGasPrice());
  return gas * (fees.maxFeePerGas ?? fallbackGasPrice);
}

function estimateFinalizeTransferOutOfArgonGas(data: Hex, authorizationCount: number) {
  const calldataGas = hexToBytes(data).reduce((total, nextByte) => total + (nextByte === 0 ? 4n : 16n), 0n);
  return 21_000n + calldataGas + 145_000n + BigInt(authorizationCount) * 45_000n;
}

export function getEthereumFinalityMillis(): number {
  const raw = SERVER_ENV_VARS.ETHEREUM_FINALITY_MILLIS?.trim();
  const value = Number.parseInt(raw ?? '', 10);
  if (Number.isFinite(value) && value > 0) {
    return value;
  }

  const finalityBlocks = NetworkConfig.get().ethereumNetwork.finalityBlocks;
  if (Number.isFinite(finalityBlocks) && finalityBlocks > 0) {
    return finalityBlocks * 12_000;
  }

  throw new Error('Ethereum finality timing is missing from both the server environment and network config.');
}

export function getTransferToArgonWaitEstimateMs() {
  return getEthereumFinalityMillis() + getArgonFinalityMillis();
}

export function getGatewayActivityWaitEstimateMs() {
  return getTransferToArgonWaitEstimateMs();
}

export function isEthereumRpcError(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  return (
    error.walk(
      cause => cause instanceof HttpRequestError || cause instanceof RpcRequestError || cause instanceof RpcError,
    ) !== null
  );
}

export function getEthereumUserErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) {
    return fallback;
  }

  const shortMessage = getObjectStringProperty(error, 'shortMessage')?.trim();
  if (shortMessage) {
    return shortMessage;
  }

  const firstParagraph = error.message
    .split('\n\n')[0]
    ?.split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join(' ');
  if (firstParagraph) {
    return firstParagraph;
  }

  return fallback;
}

export async function submitEthereumTransaction(args: {
  publicClient: IEthereumSubmissionClient;
  serializedTransaction: Hex;
  fallbackErrorMessage: string;
}): Promise<Hash> {
  const { publicClient, serializedTransaction, fallbackErrorMessage } = args;
  const derivedHash = keccak256(serializedTransaction);

  try {
    return await publicClient.sendRawTransaction({ serializedTransaction });
  } catch (error) {
    if (await isSubmittedEthereumTransactionVisible(publicClient, derivedHash)) {
      return derivedHash;
    }

    console.warn('[EthereumClient] sendRawTransaction rejected before transaction became visible', {
      derivedHash,
      error: getErrorDiagnostics(error),
    });

    throw new Error(getEthereumUserErrorMessage(error, fallbackErrorMessage));
  }
}

async function waitForIndexedReceipt(publicClient: PublicClient, hash: Hash): Promise<EthereumExecutionReceipt> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 120_000) {
    try {
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        pollingInterval: 500,
        timeout: 5_000,
      });
      if (receipt.blockNumber !== null) {
        assertEthereumTransactionSucceeded(receipt);
        return receipt;
      }
    } catch (error) {
      if (!(error instanceof WaitForTransactionReceiptTimeoutError) && !isIndexingInProgressError(error)) {
        throw error;
      }
    }

    const indexedReceipt = await getIndexedReceiptIfAvailable(publicClient, hash);
    if (indexedReceipt) {
      assertEthereumTransactionSucceeded(indexedReceipt);
      return indexedReceipt;
    }

    await sleep(500);
  }

  throw new Error(`Timed out waiting for Ethereum receipt ${hash} to include a block number.`);
}

async function getIndexedReceiptIfAvailable(
  publicClient: PublicClient,
  hash: Hash,
): Promise<EthereumExecutionReceipt | undefined> {
  try {
    const receipt = await publicClient.getTransactionReceipt({ hash });
    if (receipt.blockNumber === null) {
      return;
    }

    return receipt;
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError || isIndexingInProgressError(error)) {
      return;
    }

    throw error;
  }
}

function assertEthereumTransactionSucceeded(receipt: EthereumExecutionReceipt) {
  if (receipt.status === 'reverted') {
    throw new EthereumTransactionRevertedError(receipt.transactionHash, receipt.blockNumber ?? undefined);
  }
}

async function isSubmittedEthereumTransactionVisible(
  publicClient: Pick<IEthereumSubmissionClient, 'getTransaction' | 'getTransactionReceipt'>,
  hash: Hash,
): Promise<boolean> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      if (await isEthereumTransactionVisibleAtRpc(publicClient, hash)) {
        return true;
      }
    } catch {
      // This is best-effort recovery after the original submission already failed.
    }
    await sleep(500);
  }

  return false;
}

async function isEthereumTransactionVisibleAtRpc(
  publicClient: Pick<IEthereumSubmissionClient, 'getTransaction' | 'getTransactionReceipt'>,
  hash: Hash,
): Promise<boolean> {
  try {
    await publicClient.getTransaction({ hash });
    return true;
  } catch (error) {
    if (!(error instanceof TransactionNotFoundError)) {
      throw error;
    }
  }

  try {
    return !!(await publicClient.getTransactionReceipt({ hash }));
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError || isIndexingInProgressError(error)) {
      return false;
    }

    throw error;
  }
}

function isIndexingInProgressError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return [error.message, getObjectStringProperty(error, 'details')]
    .filter(Boolean)
    .join(' ')
    .includes('indexing is in progress');
}
