import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed, reactive } from 'vue';
import BigNumber from 'bignumber.js';
import { NetworkConfig, StabilizerBuyContracts, type BlockWatch } from '@argonprotocol/apps-core';
import { EvmContracts, getOfflineRegistry } from '@argonprotocol/mainchain';
import {
  getAddress,
  ExecutionRevertedError,
  ContractFunctionZeroDataError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  encodeAbiParameters,
  encodeEventTopics,
  decodeFunctionData,
  domainSeparator,
  keccak256,
  parseTransaction,
  serializeTransaction,
  type PublicClient,
  type Hash,
} from 'viem';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { StabilizerBuys } from '../lib/StabilizerBuys.ts';
import { WalletsForEthereum } from '../lib/WalletsForEthereum.ts';
import { StabilizerBuyPurchases } from '../lib/StabilizerBuyPurchases.ts';
import { EthereumClient, EthereumTransactionRevertedError, toArgonAccountIdHex } from '../lib/EthereumClient.ts';
import { StabilizerBuyStatus, type IStabilizerBuyQuote } from '../interfaces/IStabilizerBuyPurchase.ts';
import { createStabilizerBuyFinancialPositions } from '../lib/financials/StabilizerBuys.ts';
import { calculatePositionReturn } from '../lib/financials/index.ts';

const { snapshot } = vi.hoisted(() => ({ snapshot: {} }));
vi.mock('../stores/mainchain.ts', () => ({
  getMainchainClient: async () => ({
    raw: { at: async () => snapshot },
    rpc: { chain: { getFinalizedHead: async () => '0x00' } },
  }),
}));

describe('Stabilizer Buy background purchases', { tags: ['no-argon-network'] }, () => {
  const owners: StabilizerBuys[] = [];
  const operations: StabilizerBuyPurchases[] = [];
  afterEach(async () => {
    await Promise.all(operations.splice(0).map(operation => operation.close()));
    await Promise.all(owners.splice(0).map(owner => owner.close()));
    vi.restoreAllMocks();
    NetworkConfig.clearRuntimeOverride('dev-docker');
  });

  it.each([false, true])('preserves purchases across restart (attached Liquid: %s)', async attachLiquid => {
    NetworkConfig.setNetwork('dev-docker');
    NetworkConfig.setRuntimeOverride('dev-docker', { ethereumNetwork: { finalityBlocks: 2 } });
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    Object.assign(snapshot, {
      registry: getOfflineRegistry(),
      consts: {
        stabilizerBuys: { purchaseHoldFrames: 30 },
        bitcoinLocks: {
          lockReleaseCosignDeadlineFrames: 10,
          securitizationHoldBlocks: 0,
          argonTicksPerDay: 1440,
          ticksPerBitcoinBlock: 10n,
        },
      },
      query: {
        ticks: { currentTick: async () => 20, genesisTicker: async () => ({ tickDurationMillis: 60_000 }) },
        miningSlot: { miningConfig: async () => ({ ticksBetweenSlots: 1_440 }) },
        bitcoinFissions: {
          liquidTicksByOwnerAndId: async () => ({ createdAtTick: 1n, lastRatchetTick: null }),
          fissionIdsByOwnerAndLiquid: { keys: async () => [{ args: [['owner', 10n], 1n] }] },
          fissionByOwnerAndId: { multi: async () => [{ lockId: 1 }] },
        },
        bitcoinLocks: { locksById: { multi: async () => [{ vaultClaimHeight: 20_000 }] } },
        bitcoinUtxos: {
          confirmedBitcoinBlockTip: async () => ({ blockHeight: 100 }),
          bitcoinNetwork: async () => 'Regtest',
        },
      },
    });
    const blockWatch = {
      start: vi.fn(async () => {
        throw new Error('Native block watcher offline');
      }),
    } as unknown as BlockWatch;
    const wallets = new WalletsForEthereum(
      walletKeys,
      Promise.resolve(db),
      Promise.resolve(db.financialCacheTable),
      async (_reason, operation) => operation({}),
    );
    const ethereum = new EthereumClient(walletKeys, 'http://ethereum.test');
    const first = new StabilizerBuys(blockWatch, walletKeys.defaultArgonAddress, Promise.resolve(db));
    owners.push(first);
    first.data = reactive(first.data) as StabilizerBuys['data'];
    const command = new StabilizerBuyPurchases(first, walletKeys, ethereum, wallets);
    operations.push(command);
    const quote: IStabilizerBuyQuote = {
      chainId: 1,
      gatewayAddress: `0x${'11'.repeat(20)}`,
      adapterAddress: `0x${'22'.repeat(20)}`,
      quoterAddress: `0x${'33'.repeat(20)}`,
      sourceAddress: getAddress(walletKeys.coreEthereumAddress),
      poolId: `0x${'44'.repeat(32)}`,
      poolManager: `0x${'55'.repeat(20)}`,
      usdcToken: `0x${'66'.repeat(20)}`,
      poolKey: {
        currency0: `0x${'66'.repeat(20)}`,
        currency1: `0x${'77'.repeat(20)}`,
        fee: 8_388_608,
        tickSpacing: 60,
        hooks: `0x${'88'.repeat(20)}`,
      },
      request: {
        repayLiquidId: attachLiquid ? 10n : 0n,
        repaySignature: '0x' as const,
        argonAccountId: toArgonAccountIdHex(walletKeys.defaultArgonAddress),
        maxUsdcIn: 1_000_000n,
        minMicrogonsOut: 1_000_000n,
        deadline: 2_000_000_000n,
      },
      quotedMicrogonsOut: 1_050_000n,
      sqrtPriceX96After: 100n,
      swapGasEstimate: 100_000n,
      minimumRewardPrincipal: 1_000_000n,
      qualifiesForRewards: true,
      prices: {
        tick: 100,
        argonUsdTargetPrice: BigNumber(2),
        usdcUsdPrice: BigNumber(1),
        ethereumUsdPrice: BigNumber(1000),
      },
    };
    Object.assign(ethereum, {
      loadChainConfig: async () => ({
        chainId: quote.chainId,
        gatewayAddress: quote.gatewayAddress,
        argonTokenAddress: quote.poolKey.currency1,
        argonotTokenAddress: `0x${'aa'.repeat(20)}`,
      }),
    });
    // The real Anvil scenario verifies quote selection. Here the external quoter supplies a fixed market.
    vi.spyOn(StabilizerBuyContracts.prototype, 'quote').mockResolvedValue(quote);
    type Receipt = Awaited<ReturnType<PublicClient['getTransactionReceipt']>>;
    const receipts = new Map<Hash, Receipt>();
    let unsupportedPermit = false;
    let unsupportedDomain = false;
    let missingPermitMethod = false;
    let interruptSubmission = true;
    let finishInterruptedSubmission: (() => void) | undefined;
    let revertPurchase = false;
    let failedFeeRead = false;
    let failedReceiptReads = 0;
    let invisibleReceiptReads = 2;
    let transactionLookups = 0;
    const abiEvent = EvmContracts.mintingGatewayAbi.find(
      event => event.type === 'event' && event.name === 'TransferToArgonFromSwapStarted',
    )!;
    const activity: EvmContracts.MintingGatewayTransferToArgonFromSwapStarted = {
      token: quote.poolKey.currency1,
      amount: 1_040_000n,
      gatewayState: { gatewayActivityNonce: 7n, argonApprovalsNonce: 1n, argonCirculation: 0n, argonotCirculation: 0n },
      purchase: {
        repayLiquidId: 0n,
        repaySignature: '0x' as const,
        timestamp: 1_700_000_000n,
        buyer: quote.sourceAddress,
        argonAccountId: quote.request.argonAccountId,
        usdcToken: quote.usdcToken,
        usdcSpent: quote.request.maxUsdcIn,
        argonBought: 1_040_000n * 10n ** 12n + 10n,
        poolManager: quote.poolManager,
        poolId: quote.poolId,
        sqrtPriceBeforeX96: 99n,
        sqrtPriceAfterX96: 100n,
      },
    };
    const publicClient = {
      getChainId: async () => 1,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'allowance') return 0n;
        if (functionName === 'name') return 'Synthetic USDC';
        if (functionName === 'nonces') {
          if (missingPermitMethod) throw new ContractFunctionZeroDataError({ functionName });
          return 0n;
        }
        if (functionName === 'DOMAIN_SEPARATOR')
          return domainSeparator({
            domain: {
              name: 'Synthetic USDC',
              version: unsupportedDomain ? '1' : '2',
              chainId: 1,
              verifyingContract: quote.usdcToken,
            },
          });
        return 100_000_000n;
      },
      getBalance: async () => 10n ** 18n,
      getTransactionCount: async () => receipts.size,
      estimateGas: async () => {
        if (unsupportedPermit) throw new ExecutionRevertedError({ message: 'unsupported selector' });
        return 100_000n;
      },
      estimateFeesPerGas: async () => ({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
      getGasPrice: async () => 2n,
      getBlockNumber: async () => 44n,
      getTransaction: async ({ hash }: { hash: Hash }) => {
        if (transactionLookups++ > 0 && invisibleReceiptReads > 0) throw new TransactionNotFoundError({ hash });
        return { hash, from: quote.sourceAddress, nonce: receipts.size - 1, blockNumber: null };
      },
      sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: `0x${string}` }) => {
        const hash = keccak256(serializedTransaction);
        const transaction = parseTransaction(serializedTransaction);
        expect(transaction.to?.toLowerCase()).toBe(quote.adapterAddress.toLowerCase());
        const logs = [];
        if (!revertPurchase) {
          const purchase = decodeFunctionData({ abi: EvmContracts.argonBuyAndTransferAbi, data: transaction.data! });
          expect(purchase.functionName).toBe('buyAndTransferWithPermit');
          if (purchase.functionName !== 'buyAndTransfer' && purchase.functionName !== 'buyAndTransferWithPermit')
            throw new Error('Unexpected transaction');
          activity.purchase.repayLiquidId = purchase.args[0].repayLiquidId;
          activity.purchase.repaySignature = purchase.args[0].repaySignature;
          logs.push({
            address: quote.gatewayAddress,
            topics: encodeEventTopics({
              abi: EvmContracts.mintingGatewayAbi,
              eventName: 'TransferToArgonFromSwapStarted',
            }),
            data: encodeAbiParameters(abiEvent.inputs, [
              activity.purchase,
              activity.token,
              activity.amount,
              activity.gatewayState,
            ]),
          });
        }

        receipts.set(hash, {
          transactionHash: hash,
          blockNumber: 42n,
          blockHash: `0x${'99'.repeat(32)}`,
          from: quote.sourceAddress,
          to: transaction.to,
          status: revertPurchase ? 'reverted' : 'success',
          gasUsed: 20n,
          effectiveGasPrice: 2n,
          logs,
        } as Receipt);
        if (interruptSubmission) {
          interruptSubmission = false;
          return new Promise<Hash>(resolve => {
            finishInterruptedSubmission = () => resolve(hash);
          });
        }
        if (!revertPurchase) throw new Error('RPC response lost after broadcast');
        return hash;
      },
      getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
        const receipt = receipts.get(hash)!;
        if (
          receipt.status !== 'reverted' &&
          receipt.to?.toLowerCase() === quote.adapterAddress.toLowerCase() &&
          invisibleReceiptReads > 0
        ) {
          invisibleReceiptReads -= 1;
          throw new TransactionReceiptNotFoundError({ hash });
        }
        if (receipt.status === 'reverted' && ++failedReceiptReads === 2) {
          failedFeeRead = true;
          throw new Error('Receipt RPC busy');
        }
        return receipt;
      },
    } as unknown as PublicClient;
    Object.defineProperty(ethereum, 'publicClient', { configurable: true, value: publicClient });
    vi.spyOn(ethereum, 'getTransactionFinalityWaitEstimateMs').mockReturnValue(60_000);
    vi.spyOn(ethereum, 'getTransactionFinalityPollMs').mockReturnValue(1);
    const ethereumWallet = (await wallets.resolve(quote.sourceAddress))!;
    await expect(
      command.purchase({
        id: 'expired-buy',
        ethereumQuote: {
          ...quote,
          request: { ...quote.request, deadline: BigInt(Math.floor(Date.now() / 1000)) },
        },
        ethereumMaxFeeWei: 1_000_000_000_000_000_001n,
        ethereumWallet,
      }),
    ).rejects.toThrow('This quote has expired');
    expect(first.data.buys).toEqual([]);
    expect((await db.stabilizerBuysTable.fetchAll(first.accountAddress)).buys).toEqual([]);
    expect(receipts.size).toBe(0);

    await command.purchase({
      id: 'synthetic-buy',
      ethereumQuote: quote,
      ethereumWallet,
      txSigner: await walletKeys.getDefaultArgonSigner(),
    });
    await vi.waitFor(() => expect(receipts.size).toBe(1));
    expect(first.data.buys[0].status).toBe(StabilizerBuyStatus.ConfirmingPurchaseOnEthereum);
    expect(first.data.buys[0].repayLiquidId).toBeUndefined();
    if (attachLiquid) expect(first.data.buys[0].ethereumQuote?.request.repaySignature).not.toBe('0x');
    await command.close();
    finishInterruptedSubmission!();
    await first.close();
    const submitted = first.data.buys[0];
    await db.stabilizerBuysTable.saveBuy({ ...submitted, createdAt: new Date(1_000) });

    const restored = new StabilizerBuys(blockWatch, walletKeys.defaultArgonAddress, Promise.resolve(db));
    owners.push(restored);
    restored.data = reactive(restored.data) as StabilizerBuys['data'];
    const restoredCommand = new StabilizerBuyPurchases(restored, walletKeys, ethereum, wallets);
    restoredCommand.data = reactive(restoredCommand.data);
    const observedTransaction = computed(
      () => restoredCommand.data.transactionProgressByHash[submitted.ethereumTxHash!],
    );
    expect(observedTransaction.value).toBeUndefined();
    operations.push(restoredCommand);
    const failedRead = vi
      .spyOn(db.sql, 'select')
      .mockRejectedValueOnce(new Error('Purchase records are temporarily unavailable'));
    const startup = restoredCommand.start();
    void restoredCommand.start();
    await startup;
    failedRead.mockRestore();
    const rows = computed(() => restored.data.buys);
    await expect(restored.load()).rejects.toThrow('Native block watcher offline');
    await vi.waitFor(() => expect(rows.value[0].status).toBe(StabilizerBuyStatus.WaitingForArgonRecognition));
    const confirmed = rows.value[0];
    expect(observedTransaction.value).toMatchObject({
      confirmations: 2,
      expectedConfirmations: 2,
      progressPct: 100,
      isFinalized: true,
    });
    expect(
      StabilizerBuyPurchases.getProgress(submitted, restoredCommand.data.transactionProgressByHash).overallProgressPct,
    ).toBeCloseTo(100 / 3);
    expect(
      StabilizerBuyPurchases.getProgress(confirmed, restoredCommand.data.transactionProgressByHash).steps[1].status,
    ).toBe('active');
    expect(confirmed.usdcApprovalTxHash).toBeUndefined();
    expect(confirmed.usdcApprovalFeeWei).toBe(0n);
    expect(confirmed.ethereumQuote?.request).toEqual(submitted.ethereumQuote?.request);
    expect(confirmed.repayLiquidId).toBeUndefined();
    expect(StabilizerBuys.getRequestedLiquidId(confirmed)).toBe(attachLiquid ? 10 : undefined);
    expect(confirmed.ethereumFeeWei).toBe(40n);
    expect(confirmed.ethereumMaxFeeWei).toBeUndefined();
    expect(confirmed.purchaseEthereumBlockNumber).toBe(42);
    expect(confirmed.purchaseEthereumBlockHash).toBe(`0x${'99'.repeat(32)}`);
    expect(confirmed).toMatchObject({
      spentMicrogons: 500_000n,
      ethereumFeeMicrogons: 1n,
    });
    expect(confirmed.usdcApprovalFeeMicrogons).toBe(0n);
    expect(confirmed.usdcApprovalPrices).toBeUndefined();
    expect(confirmed.ethereumPrices).toEqual(quote.prices);
    expect(confirmed.ethereumGatewayActivity).toMatchObject(activity);
    expect(confirmed.ethereumSubmittedAt!.getTime()).toBeGreaterThan(confirmed.createdAt.getTime());
    expect((await db.stabilizerBuysTable.fetchAll(walletKeys.defaultArgonAddress)).buys[0]).toMatchObject(confirmed);
    await restoredCommand.purchase({
      id: confirmed.id,
      ethereumQuote: quote,
      ethereumMaxFeeWei: 1_000_000n,
      ethereumWallet,
      txSigner: await walletKeys.getDefaultArgonSigner(),
    });
    expect(receipts.size).toBe(1);
    expect(await db.crosschainInboundTransfersTable.fetchAll()).toEqual([]);

    revertPurchase = true;
    const execute = db.sql.execute.bind(db.sql);
    let failedWrite = false;
    let failDismissWrite = false;
    vi.spyOn(db.sql, 'execute').mockImplementation(async (query, params) => {
      const result = await execute(query, params);
      if (query.includes('DELETE FROM StabilizerBuys') && failDismissWrite) {
        failDismissWrite = false;
        throw new Error('Dismiss write failed');
      }
      if (
        query.includes('INSERT INTO StabilizerBuys') &&
        !failedWrite &&
        params?.includes(StabilizerBuyStatus.Failed)
      ) {
        failedWrite = true;
        throw new Error('Receipt write failed');
      }
      return result;
    });
    await restoredCommand.purchase({
      id: 'synthetic-failed-buy',
      ethereumQuote: quote,
      ethereumMaxFeeWei: 1_000_000n,
      ethereumWallet,
      txSigner: await walletKeys.getDefaultArgonSigner(),
    });
    await vi.waitFor(() =>
      expect(rows.value.find(buy => buy.id === 'synthetic-failed-buy')?.status).toBe(StabilizerBuyStatus.Failed),
    );
    const failed = rows.value.find(buy => buy.id === 'synthetic-failed-buy')!;
    expect(failed.ethereumFeeWei).toBe(40n);
    expect(failed.usdcApprovalFeeWei).toBe(0n);
    expect(failed.statusError).toContain('reverted');
    expect(calculatePositionReturn(createStabilizerBuyFinancialPositions(restored.snapshot))).toMatchObject({
      availability: 'available',
      returnAmount: -1n,
    });
    expect(failedFeeRead && failedWrite).toBe(true);
    expect(receipts.size).toBe(2);
    expect(
      (await db.stabilizerBuysTable.fetchAll(walletKeys.defaultArgonAddress)).buys.find(buy => buy.id === failed.id),
    ).toMatchObject(failed);
    expect(rows.value.find(buy => buy.id === confirmed.id)?.status).toBe(
      StabilizerBuyStatus.WaitingForArgonRecognition,
    );
    await expect(restored.dismissPurchase(failed.id)).rejects.toThrow('never submitted');
    expect(rows.value.find(buy => buy.id === failed.id)).toBeDefined();
    revertPurchase = false;
    unsupportedPermit = true;
    await restoredCommand.purchase({
      id: 'unsupported-permit-adapter',
      ethereumQuote: quote,
      ethereumMaxFeeWei: 1_000_000n,
      ethereumWallet,
      txSigner: await walletKeys.getDefaultArgonSigner(),
    });
    await vi.waitFor(() =>
      expect(rows.value.find(buy => buy.id === 'unsupported-permit-adapter')?.status).toBe(StabilizerBuyStatus.Failed),
    );
    expect(rows.value.find(buy => buy.id === 'unsupported-permit-adapter')).toMatchObject({
      statusError: expect.stringContaining('updated purchase adapter'),
      spentMicrogons: 0n,
      ethereumFeeMicrogons: 0n,
    });
    expect(receipts.size).toBe(2);

    failDismissWrite = true;
    await expect(restored.dismissPurchase('unsupported-permit-adapter')).rejects.toThrow('Dismiss write failed');
    expect(rows.value.find(buy => buy.id === 'unsupported-permit-adapter')).toBeDefined();
    expect(
      (await db.stabilizerBuysTable.fetchAll(walletKeys.defaultArgonAddress)).buys.some(
        buy => buy.id === 'unsupported-permit-adapter',
      ),
    ).toBe(true);

    await restored.dismissPurchase('unsupported-permit-adapter');
    expect(rows.value.find(buy => buy.id === 'unsupported-permit-adapter')).toBeUndefined();
    expect(
      (await db.stabilizerBuysTable.fetchAll(walletKeys.defaultArgonAddress)).buys.some(
        buy => buy.id === 'unsupported-permit-adapter',
      ),
    ).toBe(false);

    unsupportedPermit = false;
    unsupportedDomain = true;
    await restoredCommand.purchase({
      id: 'unsupported-usdc-domain',
      ethereumQuote: quote,
      ethereumMaxFeeWei: 1_000_000n,
      ethereumWallet,
      txSigner: await walletKeys.getDefaultArgonSigner(),
    });
    await vi.waitFor(() =>
      expect(rows.value.find(buy => buy.id === 'unsupported-usdc-domain')?.status).toBe(StabilizerBuyStatus.Failed),
    );
    expect(rows.value.find(buy => buy.id === 'unsupported-usdc-domain')?.statusError).toContain('v2 permits');
    expect(receipts.size).toBe(2);
    unsupportedDomain = false;
    missingPermitMethod = true;
    await restoredCommand.purchase({
      id: 'missing-usdc-permit',
      ethereumQuote: quote,
      ethereumMaxFeeWei: 1_000_000n,
      ethereumWallet,
      txSigner: await walletKeys.getDefaultArgonSigner(),
    });
    await vi.waitFor(() =>
      expect(rows.value.find(buy => buy.id === 'missing-usdc-permit')?.status).toBe(StabilizerBuyStatus.Failed),
    );
    expect(rows.value.find(buy => buy.id === 'missing-usdc-permit')?.statusError).toContain(
      'does not support permit purchases',
    );
    expect(receipts.size).toBe(2);
    await restoredCommand.close();
    await restored.close();
    await db.sql.close();
  });
});
