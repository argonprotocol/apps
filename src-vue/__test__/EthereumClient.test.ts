import {
  NetworkConfig,
  MoveToken,
  ethereumGatewayV0Abi,
  supportsVersionedEthereumCouncils,
  setFetchImplementation,
  createDeferred,
  type FetchImplementation,
  type ArgonClient,
} from '@argonprotocol/apps-core';
import { EvmContracts } from '@argonprotocol/mainchain';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  decodeFunctionData,
  ContractFunctionRevertedError,
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  keccak256,
  parseTransaction,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Hex,
  toHex,
} from 'viem';
import {
  createEthereumPublicClient,
  EthereumClient,
  EthereumTransactionRevertedError,
  getEthereumUserErrorMessage,
  submitEthereumTransaction,
} from '../lib/EthereumClient.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { WalletForEthereum } from '../lib/WalletForEthereum.ts';
import * as ethereumExports from '../lib/EthereumClient.ts';
import * as mainchainStore from '../stores/mainchain.ts';
import { TypeRegistry } from '@polkadot/types';
import { createTestDb } from './helpers/db.ts';
import { FinancialCacheTypes } from '../lib/db/FinancialCacheTable.ts';
import { computed, reactive } from 'vue';

const runtimeFetchMock = vi.fn();

describe('EthereumClient', () => {
  beforeEach(() => {
    runtimeFetchMock.mockReset();
    setFetchImplementation();
    NetworkConfig.setRuntimeOverride('dev-docker', {
      ethereumNetwork: {
        executionRpcUrls: ['https://ethereum.test'],
      },
    });
  });

  afterEach(() => {
    setFetchImplementation();
    NetworkConfig.clearRuntimeOverride('dev-docker');
  });

  it.each(['TransferToArgonStarted', 'TransferToArgonFromSwapStarted'] as const)(
    'confirms the matching inbound activity from %s without claiming another recipient',
    async eventName => {
      const walletKeys = createMockWalletKeys();
      const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');
      const gatewayAddress = repeatHex('11', 20);
      const token = repeatHex('22', 20);
      const buyer = repeatHex('33', 20);
      const sourceTxHash = repeatHex('44', 32);
      const blockHash = repeatHex('55', 32);
      const argonAccountId = toHex(new Uint8Array(32).fill(17));
      const amount = 150_000_000n;
      const gatewayState = {
        gatewayActivityNonce: 9n,
        argonApprovalsNonce: 1n,
        argonCirculation: 0n,
        argonotCirculation: 0n,
      };
      const purchase: EvmContracts.MintingGatewaySwapPurchase = {
        repayLiquidId: 0n,
        repaySignature: '0x' as const,
        timestamp: 1_000n,
        buyer,
        argonAccountId,
        usdcToken: repeatHex('66', 20),
        usdcSpent: 140_000_000n,
        argonBought: amount * 1_000_000_000_000n,
        poolManager: repeatHex('77', 20),
        poolId: repeatHex('88', 32),
        sqrtPriceBeforeX96: 100n,
        sqrtPriceAfterX96: 101n,
      };
      const abiEvent = EvmContracts.mintingGatewayAbi
        .filter(item => item.type === 'event')
        .find(item => item.name === eventName)!;
      const topics = encodeEventTopics({
        abi: EvmContracts.mintingGatewayAbi,
        eventName,
        args: { from: buyer, token },
      });
      let values = [purchase, token, amount, gatewayState];
      if (eventName === 'TransferToArgonStarted') values = [amount, argonAccountId, gatewayState];

      const data = encodeAbiParameters(
        abiEvent.inputs.filter(input => !input.indexed),
        values,
      );
      const ethereumExecution = {
        publicClient: {
          waitForTransactionReceipt: async () => ({
            transactionHash: sourceTxHash,
            blockNumber: 20n,
            blockHash,
            status: 'success',
            logs: [
              { address: repeatHex('aa', 20), topics, data },
              { address: gatewayAddress, topics, data },
            ],
          }),
        },
      };
      Object.defineProperty(ethereumClient, 'publicClient', {
        configurable: true,
        value: ethereumExecution.publicClient,
      });
      Object.assign(ethereumClient, {
        loadChainConfig: async () => ({
          chainId: 1,
          gatewayAddress,
          argonTokenAddress: token,
          argonotTokenAddress: repeatHex('99', 20),
        }),
        createExecutionClient: async () => ethereumExecution,
      });
      const transfer = {
        moveToken: MoveToken.ARGN,
        amountBaseUnits: amount * 1_000_000_000_000n,
        destinationAddress: argonAccountId,
        sourceAddress: buyer,
        executionRpcUrl: 'https://ethereum.test',
        sourceTxHash,
      } as const;

      await expect(ethereumClient.confirmTransferToArgon(transfer)).resolves.toMatchObject({
        sourceBlockNumber: 20,
        sourceBlockHash: blockHash,
        sourceLogIndex: 1,
        gatewayActivityNonce: 9n,
      });
      await expect(
        ethereumClient.confirmTransferToArgon({ ...transfer, destinationAddress: repeatHex('bb', 32) }),
      ).rejects.toThrow('matching inbound gateway activity');
    },
  );

  it('prefers the short viem error message over raw RPC request details', () => {
    const error = Object.assign(
      new Error(
        [
          'Missing or invalid parameters.',
          'Double check you have provided the correct parameters.',
          '',
          'URL: https://ethereum-sepolia-rpc.publicnode.com',
          'Request body: {"method":"eth_sendRawTransaction"}',
        ].join('\n'),
      ),
      {
        shortMessage: 'Missing or invalid parameters. Double check you have provided the correct parameters.',
      },
    );

    expect(getEthereumUserErrorMessage(error, 'fallback')).toBe(
      'Missing or invalid parameters. Double check you have provided the correct parameters.',
    );
  });

  it('falls back to the first paragraph when no short message exists', () => {
    const error = new Error(
      ['Ethereum RPC rejected the transaction.', '', 'URL: https://ethereum-sepolia-rpc.publicnode.com'].join('\n'),
    );

    expect(getEthereumUserErrorMessage(error, 'fallback')).toBe('Ethereum RPC rejected the transaction.');
  });

  it('recovers the derived hash when sendRawTransaction errored after propagation', async () => {
    const serializedTransaction = '0x1234';
    const publicClient = {
      sendRawTransaction: async () => {
        throw new Error('Missing or invalid parameters.\n\nRequest body: {"method":"eth_sendRawTransaction"}');
      },
      getTransaction: async ({ hash }: { hash: string }) => ({ hash }),
      getTransactionReceipt: async () => {
        throw new TransactionReceiptNotFoundError({ hash: keccak256(serializedTransaction) });
      },
    };

    await expect(
      submitEthereumTransaction({
        publicClient,
        serializedTransaction,
        fallbackErrorMessage: 'fallback',
      }),
    ).resolves.toBe(keccak256(serializedTransaction));
  });

  it('surfaces a sanitized error when the transaction never becomes visible', async () => {
    const serializedTransaction = '0x1234';
    const publicClient = {
      sendRawTransaction: async () => {
        throw Object.assign(
          new Error('Missing or invalid parameters.\n\nRequest body: {"method":"eth_sendRawTransaction"}'),
          {
            shortMessage: 'Missing or invalid parameters. Double check you have provided the correct parameters.',
          },
        );
      },
      getTransaction: async () => {
        throw new TransactionNotFoundError({ hash: keccak256(serializedTransaction) });
      },
      getTransactionReceipt: async () => {
        throw new TransactionReceiptNotFoundError({ hash: keccak256(serializedTransaction) });
      },
    };

    await expect(
      submitEthereumTransaction({
        publicClient,
        serializedTransaction,
        fallbackErrorMessage: 'fallback',
      }),
    ).rejects.toThrow('Missing or invalid parameters. Double check you have provided the correct parameters.');
  });

  it.each([
    {
      moveToken: MoveToken.ARGN,
      remaining: 99_990_000n,
      message: 'Your Ethereum wallet has 99.99 ARGN. Choose a smaller amount and retry.',
    },
    {
      moveToken: MoveToken.ARGNOT,
      remaining: 99_990_000n,
      message: 'Your Ethereum wallet has 99.99 ARGNOT. Choose a smaller amount and retry.',
    },
    {
      moveToken: MoveToken.ARGN,
      remaining: 0n,
      message: 'Your Ethereum wallet has 0 ARGN. Add ARGN to reach the 0.01 ARGN minimum transfer.',
    },
  ] as const)(
    'refreshes a stale $moveToken balance with $remaining native units left before signing',
    async ({ moveToken, remaining, message }) => {
      const keys = createMockWalletKeys(undefined, { canSign: true });
      const config = {
        chainId: 1,
        gatewayAddress: repeatHex('11', 20),
        argonTokenAddress: repeatHex('22', 20),
        argonotTokenAddress: repeatHex('33', 20),
      };
      const selectedToken = moveToken === MoveToken.ARGN ? config.argonTokenAddress : config.argonotTokenAddress;
      const scale = EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE;
      let actualBalance = 100_000_000n * scale;
      const staleBalance = createDeferred<Hex>(false);
      let staleBalanceRequested = false;
      const requests: string[] = [];
      let submittedAmount: bigint | undefined;
      const publicClient = createPublicClient({
        transport: custom({
          request: async ({ method, params }) => {
            requests.push(method);
            if (method === 'eth_getBlockByNumber')
              return { number: '0x1', timestamp: '0x3e8', baseFeePerGas: '0x1', transactions: [] };
            if (method === 'eth_getBalance') return toHex(10n ** 18n);
            if (method === 'eth_getTransactionCount') return '0x0';
            if (method === 'eth_maxPriorityFeePerGas') return '0x1';
            if (method === 'eth_gasPrice') return '0x2';
            if (method === 'eth_call') {
              const [call] = params as [{ to: string; data: Hex }];
              const decoded = decodeFunctionData({ abi: EvmContracts.argonTokenAbi, data: call.data });
              if (decoded.functionName === 'name')
                return encodeFunctionResult({ abi: EvmContracts.argonTokenAbi, functionName: 'name', result: 'Argon' });
              if (decoded.functionName === 'nonces')
                return encodeFunctionResult({ abi: EvmContracts.argonTokenAbi, functionName: 'nonces', result: 0n });
              if (decoded.functionName === 'balanceOf') {
                if (call.to.toLowerCase() === selectedToken.toLowerCase() && !staleBalanceRequested) {
                  staleBalanceRequested = true;
                  return staleBalance.promise;
                }
                return encodeFunctionResult({
                  abi: EvmContracts.argonTokenAbi,
                  functionName: 'balanceOf',
                  result: call.to.toLowerCase() === selectedToken.toLowerCase() ? actualBalance : 0n,
                });
              }
            }
            if (method === 'eth_estimateGas') {
              const [call] = params as [{ data: Hex }];
              const decoded = decodeFunctionData({ abi: EvmContracts.mintingGatewayAbi, data: call.data });
              if (decoded.functionName !== 'startTransferToArgon') throw new Error('Unexpected gateway call');
              if (decoded.args[1] * scale > actualBalance)
                throw Object.assign(new Error('Execution reverted for an unknown reason.'), { code: 3 });
              return toHex(100_000n);
            }
            if (method === 'eth_sendRawTransaction') {
              const [serialized] = params as [Hex];
              const decoded = decodeFunctionData({
                abi: EvmContracts.mintingGatewayAbi,
                data: parseTransaction(serialized).data!,
              });
              if (decoded.functionName !== 'startTransferToArgon') throw new Error('Unexpected signed gateway call');
              submittedAmount = decoded.args[1];
              return keccak256(serialized);
            }
            throw new Error(`Unexpected Ethereum RPC ${method}`);
          },
        }),
      });
      const registry = new TypeRegistry();
      vi.spyOn(mainchainStore, 'getMainchainClient').mockResolvedValue({
        createType: registry.createType.bind(registry),
      } as ArgonClient);
      vi.spyOn(ethereumExports, 'loadEthereumChainConfig').mockResolvedValue(config);
      vi.spyOn(ethereumExports, 'createEthereumPublicClient').mockReturnValue(publicClient);
      const signPermit = vi.spyOn(keys, 'signEthereumPermit');
      const client = new EthereumClient(keys, 'https://ethereum.test');
      Object.assign(client, {
        loadChainConfig: async () => config,
        createExecutionClient: async () => ({ chain: { id: config.chainId }, publicClient }),
      });
      const db = await createTestDb();
      const wallet = new WalletForEthereum(
        keys.coreEthereumAddress,
        Promise.resolve(db.financialCacheTable),
        undefined,
        true,
      );
      wallet.data = reactive(wallet.data);
      wallet.data.availableMicrogons = 100_000_000n;
      wallet.data.availableMicronots = 100_000_000n;
      const available = computed(() =>
        moveToken === MoveToken.ARGN ? wallet.data.availableMicrogons : wallet.data.availableMicronots,
      );
      expect(available.value).toBe(100_000_000n);
      onTestFinished(async () => {
        staleBalance.resolve(
          encodeFunctionResult({
            abi: EvmContracts.argonTokenAbi,
            functionName: 'balanceOf',
            result: 100_000_000n * scale,
          }),
        );
        await backgroundLoad;
        wallet.dispose();
        await db.close();
        vi.restoreAllMocks();
      });
      const backgroundLoad = wallet.load({ force: false, startRefresh: false });
      await vi.waitFor(() => expect(staleBalanceRequested).toBe(true));
      actualBalance = remaining * scale;

      await expect(
        client.startTransferToArgon({
          moveToken,
          amountBaseUnits: 100_000_000n * scale,
          destinationAddress: keys.defaultArgonAddress,
          ethereumWallet: wallet,
        }),
      ).rejects.toThrow(message);
      expect(available.value).toBe(remaining);
      expect(signPermit).not.toHaveBeenCalled();
      expect(requests).not.toContain('eth_sendRawTransaction');

      staleBalance.resolve(
        encodeFunctionResult({
          abi: EvmContracts.argonTokenAbi,
          functionName: 'balanceOf',
          result: 100_000_000n * scale,
        }),
      );
      await backgroundLoad;
      expect(available.value).toBe(remaining);
      const cached = await db.financialCacheTable.get(
        FinancialCacheTypes.ExternalWalletBalance,
        `ethereum:${wallet.address.toLowerCase()}`,
      );
      expect(moveToken === MoveToken.ARGN ? cached?.availableMicrogons : cached?.availableMicronots).toBe(remaining);

      if (remaining === 0n) return;

      await client.startTransferToArgon({
        moveToken,
        amountBaseUnits: available.value * scale,
        destinationAddress: keys.defaultArgonAddress,
        ethereumWallet: wallet,
      });
      expect(submittedAmount).toBe(remaining);
    },
  );

  it.each([MoveToken.ARGN, MoveToken.ARGNOT] as const)(
    'rejects an inbound %s transfer below 0.01 before signing',
    async moveToken => {
      const keys = createMockWalletKeys();
      const signPermit = vi.spyOn(keys, 'signEthereumPermit');
      const client = new EthereumClient(keys, 'https://ethereum.test');
      const prepare = vi.fn(async () => {
        throw new Error('Reached Ethereum preparation');
      });
      Object.assign(client, { loadChainConfig: prepare });
      const ethereumWallet = new WalletForEthereum(keys.coreEthereumAddress, undefined, undefined, true);

      await expect(
        client.startTransferToArgon({
          moveToken,
          amountBaseUnits: 9_999n * EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE,
          destinationAddress: keys.defaultArgonAddress,
          ethereumWallet,
        }),
      ).rejects.toThrow(`The minimum transfer from Ethereum is 0.01 ${moveToken}.`);
      expect(signPermit).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();

      await expect(
        client.startTransferToArgon({
          moveToken,
          amountBaseUnits: 10_000n * EvmContracts.MINTING_GATEWAY_RUNTIME_TO_ERC20_SCALE,
          destinationAddress: keys.defaultArgonAddress,
          ethereumWallet,
        }),
      ).rejects.toThrow('Reached Ethereum preparation');
    },
  );

  it('quotes the provisional inbound network fee without unlocking or signing a permit', async () => {
    const keys = createMockWalletKeys();
    const unlock = vi.spyOn(keys, 'getEthereumSigner').mockImplementation(() => {
      throw new Error('Account is locked');
    });
    const client = new EthereumClient(keys, 'https://ethereum.test');
    Object.assign(client, {
      createExecutionClient: async () => ({
        publicClient: { estimateFeesPerGas: async () => ({ maxFeePerGas: 7n, gasPrice: 5n }) },
      }),
    });
    const ethereumWallet = new WalletForEthereum(keys.coreEthereumAddress, undefined, undefined, true);
    const fee = await client.estimateTransferToArgonFee({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 100n,
      destinationAddress: keys.defaultArgonAddress,
      ethereumWallet,
    });
    expect(fee).toBe(350_000n * 7n);
    expect(unlock).not.toHaveBeenCalled();
  });

  it('reserves distinct Ethereum nonces across clients submitting concurrently for the same wallet', async () => {
    const walletKeys = createMockWalletKeys();
    const ethereumClients = [
      new EthereumClient(walletKeys, 'https://ethereum-one.test'),
      new EthereumClient(walletKeys, 'https://ethereum-two.test'),
    ];
    const gatewayAddress = repeatHex('11', 20);
    const submittedNonces: number[] = [];
    let nextNonce = 3;
    const publicClient = {
      getTransactionCount: vi.fn(async () => nextNonce),
      estimateGas: vi.fn(async () => 100_000n),
      estimateFeesPerGas: vi.fn(async () => ({
        gasPrice: 1n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
      })),
      sendRawTransaction: vi.fn(async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
        const nonce = parseTransaction(serializedTransaction).nonce!;
        submittedNonces.push(nonce);
        nextNonce = nonce + 1;
        return toHex(nonce, { size: 32 });
      }),
    };
    for (const ethereumClient of ethereumClients) {
      Object.defineProperty(ethereumClient, 'publicClient', { configurable: true, value: publicClient });
      Object.assign(ethereumClient, {
        loadChainConfig: async () => ({
          chainId: 1,
          gatewayAddress,
          argonTokenAddress: repeatHex('22', 20),
          argonotTokenAddress: repeatHex('33', 20),
        }),
        createExecutionClient: async () => ({
          chain: { id: 1 },
          publicClient,
        }),
      });
    }
    const proof = {
      authorizations: [
        {
          microgonCollateral: 100n,
          micronotCollateral: 0n,
          signature: `${repeatHex('00', 64)}1c` as const,
        },
      ],
    };

    await Promise.all(
      [1n, 2n].map((argonTransferNonce, index) =>
        ethereumClients[index].finalizeTransferOutOfArgon({
          request: {
            argonAccountId: repeatHex('44', 32),
            argonTransferNonce,
            chainId: 1n,
            microgonsPerArgonot: 3n,
            recipient: getAddress(walletKeys.coreEthereumAddress),
            validUntilBlock: 500n,
            token: repeatHex('22', 20),
            amount: 100n,
            mintingAuthorityTip: 1n,
          },
          proof,
          ethereumWallet: new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true),
        }),
      ),
    );

    expect(submittedNonces).toEqual([3, 4]);
  });

  it('routes Ethereum balance requests through plugin-http', async () => {
    runtimeFetchMock.mockResolvedValue(
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x2a' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      }),
    );
    setFetchImplementation(runtimeFetchMock as unknown as FetchImplementation);

    const publicClient = createEthereumPublicClient();

    await expect(publicClient.getBalance({ address: '0x0000000000000000000000000000000000000001' })).resolves.toBe(42n);
    expect(String(runtimeFetchMock.mock.calls[0][0])).toBe('https://ethereum.test/');
    const requestBody = JSON.parse(String(runtimeFetchMock.mock.calls[0][1]?.body));
    expect(requestBody.method).toBe('eth_getBalance');
    expect(requestBody.params).toEqual(['0x0000000000000000000000000000000000000001', 'latest']);
  });

  it('falls back from expired endpoints and follows replacement URLs on an existing client', async () => {
    NetworkConfig.setNetwork('dev-docker');
    NetworkConfig.setRuntimeOverride('dev-docker', {
      ethereumNetwork: { executionRpcUrls: ['https://fallback-old.test'] },
    });
    let configuredUrl = 'https://expired-primary.test';
    const ethereum = new EthereumClient(createMockWalletKeys(), () => configuredUrl);
    runtimeFetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url === 'https://expired-primary.test/') return new Response('expired key', { status: 401 });
      if (url === 'https://limited-primary.test/') return new Response('quota exceeded', { status: 429 });
      const balance = url === 'https://fallback-new.test/' ? '0x2b' : '0x2a';
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: balance }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    setFetchImplementation(runtimeFetchMock as unknown as FetchImplementation);

    await expect(
      ethereum.publicClient.getBalance({ address: '0x0000000000000000000000000000000000000001' }),
    ).resolves.toBe(42n);
    configuredUrl = 'https://limited-primary.test';
    NetworkConfig.setRuntimeOverride('dev-docker', {
      ethereumNetwork: { executionRpcUrls: ['https://fallback-new.test'] },
    });
    await expect(
      ethereum.publicClient.getBalance({ address: '0x0000000000000000000000000000000000000001' }),
    ).resolves.toBe(43n);
    expect(runtimeFetchMock.mock.calls.map(call => String(call[0]))).toEqual([
      'https://expired-primary.test/',
      'https://fallback-old.test/',
      'https://limited-primary.test/',
      'https://fallback-new.test/',
    ]);

    await expect(ethereum.getTransactionProgress({ txHash: `0x${'11'.repeat(32)}`, chainId: 1 })).rejects.toThrow(
      'saved transaction network',
    );
    const requests = runtimeFetchMock.mock.calls.map(([, init]) => String(init?.body));
    expect(requests.some(body => body.includes('"eth_getTransactionReceipt"'))).toBe(false);
  });

  it('rejects a reverted receipt after the required confirmations', async () => {
    const txHash = `0x${'11'.repeat(32)}` as const;
    const ethereumClient = new EthereumClient(createMockWalletKeys(), 'https://ethereum.test');
    const getBlockNumber = vi.fn(async () => 106n);

    const ethereumExecution = {
      publicClient: {
        getTransactionReceipt: vi.fn(async () => ({
          blockNumber: 90n,
          blockHash: `0x${'22'.repeat(32)}`,
          transactionHash: txHash,
          status: 'reverted',
        })),
        getBlockNumber,
      },
    };
    Object.defineProperty(ethereumClient, 'publicClient', {
      configurable: true,
      value: ethereumExecution.publicClient,
    });
    Object.assign(ethereumClient, {
      createExecutionClient: async () => ethereumExecution,
    });

    await expect(ethereumClient.getTransactionProgress({ txHash })).rejects.toMatchObject({
      name: EthereumTransactionRevertedError.name,
      blockNumber: 90n,
    });
    expect(getBlockNumber).toHaveBeenCalledOnce();
  });

  it.each(['never included', 'reorganized away'])(
    'stops waiting when a transaction is %s and absent past the finality window',
    async history => {
      const txHash = `0x${'33'.repeat(32)}` as const;
      const ethereumClient = new EthereumClient(createMockWalletKeys(), 'https://ethereum.test');
      let receiptLookupCount = 0;

      const ethereumExecution = {
        publicClient: {
          getTransactionReceipt: vi.fn(async () => {
            receiptLookupCount += 1;
            if (history === 'reorganized away' && receiptLookupCount === 1) {
              return { blockNumber: 90n, blockHash: `0x${'66'.repeat(32)}`, status: 'success' };
            }
            if (receiptLookupCount > 3) {
              throw new Error('continued polling an absent transaction');
            }
            throw new TransactionReceiptNotFoundError({ hash: txHash });
          }),
          getTransaction: vi.fn(async () => {
            throw new TransactionNotFoundError({ hash: txHash });
          }),
          getBlockNumber: vi.fn(async () => 90n),
        },
      };
      Object.defineProperty(ethereumClient, 'publicClient', {
        configurable: true,
        value: ethereumExecution.publicClient,
      });
      Object.assign(ethereumClient, {
        createExecutionClient: async () => ethereumExecution,
        getTransactionFinalityPollMs: () => 0,
        getTransactionFinalityWaitEstimateMs: () => 1_000,
      });

      await expect(
        ethereumClient.waitForTransactionFinality({
          txHash,
          submittedAtMs: Date.now() - 1_001,
        }),
      ).rejects.toThrow(
        "This transfer has stalled and can't complete. Check your Ethereum wallet before trying again.",
      );
    },
  );

  it('keeps waiting past the finality window when the submitted transaction is still visible', async () => {
    const txHash = `0x${'44'.repeat(32)}` as const;
    const blockHash = `0x${'55'.repeat(32)}` as const;
    const ethereumClient = new EthereumClient(createMockWalletKeys(), 'https://ethereum.test');
    let receiptLookupCount = 0;

    const ethereumExecution = {
      publicClient: {
        getTransactionReceipt: vi.fn(async () => {
          receiptLookupCount += 1;
          if (receiptLookupCount === 1) {
            throw new TransactionReceiptNotFoundError({ hash: txHash });
          }
          return {
            blockNumber: 98n,
            blockHash,
            transactionHash: txHash,
            status: 'success',
          };
        }),
        getTransaction: vi.fn(async () => ({
          hash: txHash,
          blockNumber: null,
          from: '0x0000000000000000000000000000000000000001',
          nonce: 3,
        })),
        getTransactionCount: vi.fn(async () => 3),
        getBlockNumber: vi.fn(async () => 100n),
      },
    };
    Object.defineProperty(ethereumClient, 'publicClient', {
      configurable: true,
      value: ethereumExecution.publicClient,
    });
    Object.assign(ethereumClient, {
      createExecutionClient: async () => ethereumExecution,
      getTransactionFinalityBlocks: () => 2,
      getTransactionFinalityPollMs: () => 0,
      getTransactionFinalityWaitEstimateMs: () => 1_000,
    });

    await expect(
      ethereumClient.waitForTransactionFinality({
        txHash,
        submittedAtMs: Date.now() - 1_001,
      }),
    ).resolves.toMatchObject({ blockNumber: 98, blockHash, isFinalized: true });
  });

  it.each(['mined transaction', 'receipt', 'receipt indexing'])(
    'preserves inclusion while checking %s',
    async evidence => {
      const txHash = `0x${'77'.repeat(32)}` as const;
      const ethereumClient = new EthereumClient(createMockWalletKeys(), 'https://ethereum.test');
      const ethereumExecution = {
        publicClient: {
          getTransaction: async () => ({
            from: '0x0000000000000000000000000000000000000001',
            nonce: 3,
            blockNumber: evidence === 'mined transaction' ? 98n : null,
          }),
          getTransactionCount: async () => 4,
          getTransactionReceipt: async () => {
            if (evidence !== 'receipt') throw new Error('indexing is in progress');
            return { blockNumber: 98n };
          },
        },
      };
      Object.defineProperty(ethereumClient, 'publicClient', {
        configurable: true,
        value: ethereumExecution.publicClient,
      });
      Object.assign(ethereumClient, {
        createExecutionClient: async () => ethereumExecution,
      });

      if (evidence === 'receipt indexing') {
        await expect(ethereumClient.isTransactionVisible(txHash)).rejects.toThrow('indexing is in progress');
      } else {
        await expect(ethereumClient.isTransactionVisible(txHash)).resolves.toBe(true);
      }
    },
  );

  it.each([
    [0, false],
    [0, true],
    [1, true],
  ] as const)('relays council version %s with versioned contract support %s', async (version, versionedContract) => {
    const fixture = createCouncilRotationRelayFixture(undefined, version, versionedContract);
    const receipt = await fixture.ethereumClient.applyReadyGatewayUpdates(
      fixture.finalizedClient as any,
      fixture.walletKeys.vaultingAddress,
      { address: fixture.walletKeys.coreEthereumAddress, hdPath: fixture.walletKeys.ethereumHdPath },
      { allowUncompensatedRelay: true },
    );
    const decoded = decodeFunctionData({
      abi: versionedContract ? EvmContracts.mintingGatewayAbi : ethereumGatewayV0Abi,
      data: fixture.submittedTransaction.data!,
    });

    expect(receipt?.transactionHash).toBe(fixture.transactionHash);
    expect(fixture.sendRawTransaction).toHaveBeenCalledOnce();
    expect(decoded.functionName).toBe('applyGatewayUpdates');
    if (versionedContract) expect(decoded.args?.[0]).toEqual(fixture.currentCouncil);
    else
      expect(decoded.args?.[0]).toEqual({
        signers: fixture.currentCouncil.signers,
        weights: fixture.currentCouncil.weights,
      });
    expect(decoded.args?.[1]).toEqual([
      {
        queueNonce: 1n,
        kind: EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.globalIssuanceCouncilRotate,
        payload: EvmContracts.encodeMintingGatewayGlobalIssuanceCouncilRotateTarget(fixture.rotationTarget),
        signatures: fixture.currentCouncilSignatures,
      },
      {
        queueNonce: 2n,
        kind: EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.mintingAuthorityActivate,
        payload: EvmContracts.encodeMintingGatewayMintingAuthorityActivationTarget(fixture.activationTarget),
        signatures: fixture.rotatedCouncilSignatures,
      },
    ]);
  });

  it('requires a contract upgrade before relaying a versioned council to the old gateway', async () => {
    const fixture = createCouncilRotationRelayFixture(undefined, 1, false);
    await expect(
      fixture.ethereumClient.applyReadyGatewayUpdates(
        fixture.finalizedClient as any,
        fixture.walletKeys.vaultingAddress,
        { address: fixture.walletKeys.coreEthereumAddress, hdPath: fixture.walletKeys.ethereumHdPath },
        { allowUncompensatedRelay: true },
      ),
    ).rejects.toThrow('Upgrade the Ethereum gateway contract before relaying a versioned council.');
    expect(fixture.sendRawTransaction).not.toHaveBeenCalled();
    expect(fixture.submittedTransaction.data).toBeUndefined();
  });

  it('preserves provider errors when checking the gateway council capability', async () => {
    const client = createPublicClient({
      transport: custom(
        {
          request: async () => {
            throw new Error('RPC temporarily unavailable');
          },
        },
        { retryCount: 0 },
      ),
    });
    await expect(supportsVersionedEthereumCouncils(client, repeatHex('11', 20))).rejects.toThrow(
      'RPC temporarily unavailable',
    );
  });

  it('reads the gateway approval nonce currently applied on Ethereum', async () => {
    const fixture = createCouncilRotationRelayFixture();

    await expect(fixture.ethereumClient.getGatewayApprovalNonce()).resolves.toBe(0n);
  });

  it('hydrates Ethereum block numbers for live gateway approval rows in one block-range lookup', async () => {
    const fixture = createCouncilRotationRelayFixture();
    const zeroHash: Hex = `0x${'00'.repeat(32)}`;
    const signingKey: Hex = `0x${'11'.repeat(20)}`;
    const topics = encodeEventTopics({
      abi: EvmContracts.mintingGatewayAbi,
      eventName: 'MintingAuthorityDeactivated',
      args: { signingKey },
    });
    const data = encodeAbiParameters(
      [
        { name: 'microgonCollateral', type: 'uint128' },
        { name: 'micronotCollateral', type: 'uint128' },
        { name: 'approvalHash', type: 'bytes32' },
        { name: 'relayerArgonAccountId', type: 'bytes32' },
        {
          name: 'gatewayState',
          type: 'tuple',
          components: [
            { name: 'gatewayActivityNonce', type: 'uint64' },
            { name: 'argonApprovalsNonce', type: 'uint64' },
            { name: 'argonCirculation', type: 'uint128' },
            { name: 'argonotCirculation', type: 'uint128' },
          ],
        },
      ],
      [
        0n,
        0n,
        zeroHash,
        zeroHash,
        {
          gatewayActivityNonce: 7n,
          argonApprovalsNonce: 8n,
          argonCirculation: 0n,
          argonotCirculation: 0n,
        },
      ],
    );
    const getLogs = vi.fn(async () => [{ data, topics, blockNumber: 120n }]);
    const publicClient = {
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        if (functionName === 'latestActivityBlockLocatorIndex') return 4n;
        if (functionName === 'activityBlockLocators') return [120n, 7n, 7n, zeroHash];
        throw new Error(`Unexpected function ${functionName}`);
      }),
      getLogs,
    };
    Object.defineProperty(fixture.ethereumClient, 'publicClient', { configurable: true, value: publicClient });
    Object.assign(fixture.ethereumClient, {
      createExecutionClient: async () => ({ publicClient }),
    });

    await expect(fixture.ethereumClient.getGatewayApprovalBlockNumbers([8n], 115n)).resolves.toEqual(
      new Map([[8n, 120n]]),
    );
    expect(getLogs).toHaveBeenCalledWith({
      address: fixture.gatewayAddress,
      fromBlock: 116n,
      toBlock: 120n,
    });
  });

  it('relays a standalone council rotation when an unreimbursed relay is explicitly allowed', async () => {
    const fixture = createCouncilRotationRelayFixture();
    fixture.entries.delete(2n);

    const receipt = await fixture.ethereumClient.applyReadyGatewayUpdates(
      fixture.finalizedClient as any,
      fixture.walletKeys.vaultingAddress,
      { address: fixture.walletKeys.coreEthereumAddress, hdPath: fixture.walletKeys.ethereumHdPath },
      { allowUncompensatedRelay: true },
    );

    expect(receipt?.transactionHash).toBe(fixture.transactionHash);

    const decoded = decodeFunctionData({
      abi: EvmContracts.mintingGatewayAbi,
      data: fixture.submittedTransaction.data!,
    });

    expect(decoded.functionName).toBe('applyGatewayUpdates');
    expect(decoded.args?.[1]).toEqual([
      {
        queueNonce: 1n,
        kind: EvmContracts.MINTING_GATEWAY_UPDATE_KINDS.globalIssuanceCouncilRotate,
        payload: EvmContracts.encodeMintingGatewayGlobalIssuanceCouncilRotateTarget(fixture.rotationTarget),
        signatures: fixture.currentCouncilSignatures,
      },
    ]);
  });

  it.each([
    ['target council hash', 'council', 'target council hash does not match council'],
    ['target payload hash', 'payload', 'target payload hash does not match council'],
    ['approval hash', 'approval', 'approval hash does not match council rotation'],
  ] as const)('rejects a rotation whose %s is invalid', async (_label, corruption, expectedError) => {
    const fixture = createCouncilRotationRelayFixture(corruption);

    await expect(
      fixture.ethereumClient.applyReadyGatewayUpdates(
        fixture.finalizedClient as any,
        fixture.walletKeys.vaultingAddress,
        { address: fixture.walletKeys.coreEthereumAddress, hdPath: fixture.walletKeys.ethereumHdPath },
        { allowUncompensatedRelay: true },
      ),
    ).rejects.toThrow(`Queue nonce 1 ${expectedError}`);
    expect(fixture.sendRawTransaction).not.toHaveBeenCalled();
  });
});

const ZERO_HASH = repeatHex('00', 32);

function repeatHex(byte: string, count: number): Hex {
  return `0x${byte.repeat(count)}`;
}

function createCouncilRotationRelayFixture(
  corruption?: 'council' | 'payload' | 'approval',
  version = 0,
  versionedContract = true,
) {
  const gatewayAddress = repeatHex('11', 20);
  const authoritySigningKey = repeatHex('22', 20);
  const currentCouncilSignerA = repeatHex('33', 20);
  const currentCouncilSignerB = repeatHex('44', 20);
  const rotatedCouncilSignerA = repeatHex('55', 20);
  const rotatedCouncilSignerB = repeatHex('66', 20);
  const currentCouncil = {
    signers: [currentCouncilSignerA, currentCouncilSignerB],
    weights: [70n, 30n],
    version,
  };
  const currentInflation = version === 0 ? 0n : 3_000_000_000_000_000n;
  const rotatedInflation = version === 0 ? 0n : 4_000_000_000_000_000n;
  const currentCouncilHash = EvmContracts.hashMintingGatewayGlobalIssuanceCouncil({
    ...currentCouncil,
    epochMicrogonsPerArgonot: 2_000_000n,
    inflationPercentSinceLaunch: currentInflation,
  });
  const rotationTarget: Parameters<typeof EvmContracts.encodeMintingGatewayGlobalIssuanceCouncilRotateTarget>[0] = {
    council: {
      signers: [rotatedCouncilSignerA, rotatedCouncilSignerB],
      weights: [60n, 40n],
      version,
    },
    epochMicrogonsPerArgonot: 6_000_000n,
    inflationPercentSinceLaunch: rotatedInflation,
  };
  const rotatedCouncilHash = EvmContracts.hashMintingGatewayGlobalIssuanceCouncil({
    ...rotationTarget.council,
    epochMicrogonsPerArgonot: rotationTarget.epochMicrogonsPerArgonot,
    inflationPercentSinceLaunch: rotatedInflation,
  });
  const queuedRotatedCouncilHash = corruption === 'council' ? repeatHex('77', 32) : rotatedCouncilHash;
  const hashContext = { chainId: 1n, gatewayAddress };
  const rotationPayloadHash = EvmContracts.hashMintingGatewayRotateGlobalIssuanceCouncil(hashContext, rotationTarget);
  const rotationApprovalHash = EvmContracts.hashMintingGatewayRotateGlobalIssuanceCouncilApproval(hashContext, {
    queueNonce: 1n,
    approvingCouncilHash: currentCouncilHash,
    previousUpdateHash: ZERO_HASH,
    target: rotationTarget,
  });
  const queuedRotationApprovalHash = corruption === 'approval' ? repeatHex('88', 32) : rotationApprovalHash;
  const activationTarget = {
    microgonCollateral: 1_500n,
    micronotCollateral: 250n,
    signingKey: authoritySigningKey,
  };
  const activationPayloadHash = EvmContracts.hashMintingGatewayActivateMintingAuthority(hashContext, activationTarget);
  const activationApprovalHash = EvmContracts.hashMintingGatewayActivateMintingAuthorityApproval(hashContext, {
    queueNonce: 2n,
    approvingCouncilHash: rotatedCouncilHash,
    previousUpdateHash: queuedRotationApprovalHash,
    target: activationTarget,
  });
  const currentCouncilSignatures = [repeatHex('99', 65), repeatHex('aa', 65)];
  const rotatedCouncilSignatures = [repeatHex('bb', 65), repeatHex('cc', 65)];
  const entries = new Map([
    [
      1n,
      {
        approvingCouncilHash: currentCouncilHash,
        target: { type: 'GlobalIssuanceCouncilRotation', value: queuedRotatedCouncilHash },
        targetPayloadHash: corruption === 'payload' ? repeatHex('dd', 32) : rotationPayloadHash,
        previousApprovalHash: ZERO_HASH,
        approvalHash: queuedRotationApprovalHash,
        signatures: {
          [currentCouncilSignerB]: currentCouncilSignatures[1],
          [currentCouncilSignerA]: currentCouncilSignatures[0],
        },
      },
    ],
    [
      2n,
      {
        approvingCouncilHash: rotatedCouncilHash,
        target: { type: 'MintingAuthorityActivation', value: authoritySigningKey },
        targetPayloadHash: activationPayloadHash,
        previousApprovalHash: queuedRotationApprovalHash,
        approvalHash: activationApprovalHash,
        signatures: {
          [rotatedCouncilSignerB]: rotatedCouncilSignatures[1],
          [rotatedCouncilSignerA]: rotatedCouncilSignatures[0],
        },
      },
    ],
  ]);
  const walletKeys = createMockWalletKeys();
  const finalizedClient = {
    query: {
      crosschainTransfer: {
        activeGlobalIssuanceCouncilByDestinationChain: async () => currentCouncilHash,
        globalIssuanceCouncilByHash: async (hash: Hex) => {
          if (hash === currentCouncilHash) {
            const council = {
              epochMicrogonsPerArgonot: 2_000_000n,
              totalWeight: 100n,
              members: {
                [currentCouncilSignerB]: { weight: 30n },
                [currentCouncilSignerA]: { weight: 70n },
              },
            };
            if (version === 0) return council;
            return { ...council, version, inflationPercentSinceLaunch: currentInflation };
          }

          const council = {
            epochMicrogonsPerArgonot: rotationTarget.epochMicrogonsPerArgonot,
            totalWeight: 100n,
            members: {
              [rotatedCouncilSignerB]: { weight: 40n },
              [rotatedCouncilSignerA]: { weight: 60n },
            },
          };
          if (version === 0) return council;
          return { ...council, version, inflationPercentSinceLaunch: rotatedInflation };
        },
        mintingAuthorityActivationRepaymentPricingByDestinationChain: async () => null,
        councilApprovalQueueByDestinationChainAndNonce: async (_chain: string, nonce: bigint) =>
          entries.get(nonce) ?? null,
        mintingAuthoritiesBySigner: async () => ({
          accountId: walletKeys.vaultingAddress,
          destinationChain: { type: 'Ethereum' },
          gatewayRemainingMicrogonCollateral: activationTarget.microgonCollateral,
          gatewayRemainingMicronotCollateral: activationTarget.micronotCollateral,
          activationBaseRepaymentQuote: 0n,
          activationSignatureRepaymentQuote: 0n,
        }),
      },
    },
  };
  const submittedTransaction: { data?: Hex } = {};
  const transactionHash = repeatHex('ee', 32);
  const sendRawTransaction = vi.fn(async () => transactionHash);
  const publicClient = {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'argonApprovalsNonce') return 0n;
      if (functionName === 'argonApprovalsHash') return ZERO_HASH;
      if (functionName === 'paused') return false;
      if (functionName === 'inflationPercentSinceLaunch') {
        if (!versionedContract) {
          throw new ContractFunctionRevertedError({
            abi: EvmContracts.mintingGatewayAbi,
            functionName,
            data: '0x',
            message: 'execution reverted',
          });
        }
        return currentInflation;
      }
      throw new Error(`Unexpected function ${functionName}`);
    },
    getBalance: async () => 1_000_000n,
    getTransactionCount: async () => 0,
    estimateGas: async ({ data }: { data: Hex }) => {
      submittedTransaction.data = data;
      return 100_000n;
    },
    estimateFeesPerGas: async () => ({
      gasPrice: 1n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    }),
    sendRawTransaction,
    waitForTransactionReceipt: async () => ({
      blockNumber: 1n,
      status: 'success',
      transactionHash,
    }),
  };
  const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');

  Object.defineProperty(ethereumClient, 'publicClient', { configurable: true, value: publicClient });
  Object.assign(ethereumClient, {
    loadChainConfig: async () => ({
      chainId: 1,
      gatewayAddress,
      argonTokenAddress: repeatHex('ff', 20),
      argonotTokenAddress: repeatHex('ee', 20),
    }),
    createExecutionClient: async () => ({
      chain: { id: 1 },
      publicClient,
    }),
  });

  return {
    activationTarget,
    currentCouncil,
    currentCouncilSignatures,
    entries,
    ethereumClient,
    finalizedClient,
    gatewayAddress,
    rotatedCouncilSignatures,
    rotationTarget,
    sendRawTransaction,
    submittedTransaction,
    transactionHash,
    walletKeys,
  };
}
