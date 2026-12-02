import { NetworkConfig, setFetchImplementation } from '@argonprotocol/apps-core';
import {
  decodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  padHex,
  parseTransaction,
  recoverTransactionAddress,
  toHex,
  type Address,
  type EIP1193Parameters,
  type PublicRpcSchema,
  type TransactionSerializedEIP1559,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import * as ethereum from '../lib/EthereumClient.ts';
import { WalletsForEthereum } from '../lib/WalletsForEthereum.ts';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';

const token = getAddress('0x0000000000000000000000000000000000000012');
const secondToken = getAddress('0x0000000000000000000000000000000000000013');
vi.mock('../stores/mainchain.ts', () => ({
  getMainchainClient: async () => ({
    query: {
      crosschainTransfer: {
        chainConfigBySourceChain: async () => ({
          type: 'Evm',
          value: {
            gateway: '0x0000000000000000000000000000000000000011',
            argonToken: token,
            argonotToken: secondToken,
          },
        }),
      },
    },
  }),
}));

const url = 'https://move.test';
beforeEach(() => {
  NetworkConfig.setNetwork('dev-docker');
  NetworkConfig.setRuntimeOverride('dev-docker', { ethereumNetwork: { executionRpcUrls: [url], finalityBlocks: 1 } });
});
afterEach(() => {
  vi.restoreAllMocks();
  setFetchImplementation();
  NetworkConfig.clearRuntimeOverride('dev-docker');
});

it('moves the last spendable wei and keeps a wallet attached when a direct-disconnect estimate goes stale', async () => {
  const { wallets, source, destination, client, rpc, owner } = await createConnectedWallets();
  const networkFee = 21_000n * 2n;
  rpc.balances.set(owner, networkFee - 1n);
  expect((await client.estimateWalletMove({ wallet: source, destination })).transfers).toEqual([]);

  rpc.balances.set(owner, networkFee);
  const direct = await client.estimateWalletMove({ wallet: source });
  expect(direct.needsDestination).toBe(false);

  rpc.balances.set(owner, networkFee + 1n);
  await expect(wallets.disconnect(source, client, direct)).rejects.toThrow();
  expect(wallets.persistedWallets).toContain(source);
  expect(rpc.signed).toEqual([]);
  expect((await client.estimateWalletMove({ wallet: source })).needsDestination).toBe(true);

  const quote = await client.estimateWalletMove({ wallet: source, destination });
  rpc.blockNumber = 1n;
  const progress: ethereum.IEthereumWalletMoveProgress[] = [];
  await wallets.disconnect(source, client, quote, update => {
    progress.push(update);
    if (update.transaction?.confirmations === -1) expect(rpc.signed).toHaveLength(1);
  });
  expect(progress).toContainEqual(
    expect.objectContaining({
      completedTransfers: 0,
      transaction: expect.objectContaining({ confirmations: -1, progressPct: 0 }),
    }),
  );
  expect(progress).toContainEqual(
    expect.objectContaining({
      completedTransfers: 0,
      transaction: expect.objectContaining({ confirmations: 0, progressPct: 0 }),
    }),
  );
  expect(progress).toContainEqual(
    expect.objectContaining({
      completedTransfers: 0,
      transaction: expect.objectContaining({ confirmations: 1, progressPct: 100 }),
    }),
  );
  expect(progress.at(-1)).toEqual({ completedTransfers: 1 });
  expect(rpc.balances.get(getAddress(destination.address))).toBe(1n);
  expect(wallets.persistedWallets).toEqual([destination]);
});

it('moves the token it can afford without reserving a second fee for an ETH sweep', async () => {
  const { wallets, source, destination, client, rpc, owner } = await createConnectedWallets();
  rpc.argn.set(owner, 7n);
  rpc.argnot.set(owner, 11n);
  rpc.balances.set(owner, 50_000n * 2n);

  const quote = await client.estimateWalletMove({ wallet: source, destination });
  expect(quote.remainingTokens.map(asset => asset.address)).toEqual([secondToken]);
  await wallets.disconnect(source, client, quote);

  expect(rpc.argn.get(getAddress(destination.address))).toBe(7n);
  expect(rpc.argnot.get(owner)).toBe(11n);
  expect(rpc.balances.get(owner)).toBe(4_000n);
  expect(rpc.signed.map(raw => parseTransaction(raw).to)).toEqual([token.toLowerCase()]);
  expect(wallets.persistedWallets).toEqual([destination]);
});

it('keeps the signer and record after a partial failure or a new deposit, and removes them after retry', async () => {
  const { db, wallets, keys, source, destination, client, rpc, owner } = await createConnectedWallets();
  const initialETH = 10n ** 16n;
  const initialTokens = 2n * 10n ** 18n + 1n;
  const recipient = getAddress(destination.address);
  const recordId = source.id!;
  const signer = await keys.getEthereumSigner(undefined, source);
  rpc.balances.set(owner, initialETH);
  rpc.argn.set(owner, initialTokens);
  rpc.revertNextNativeTransfer = true;

  const quote = await client.estimateWalletMove({ wallet: source, destination });
  const progress: ethereum.IEthereumWalletMoveProgress[] = [];
  await expect(wallets.disconnect(source, client, quote, update => progress.push(update))).rejects.toBeInstanceOf(
    ethereum.EthereumTransactionRevertedError,
  );
  expect(progress.at(-1)?.completedTransfers).toBe(1);
  expect(rpc.argn.get(recipient)).toBe(initialTokens);
  expect(rpc.argn.get(owner)).toBe(0n);
  expect(destination.data.totalMicrogons).toBe(2_000_000n);
  expect(source.data.totalMicrogons).toBe(0n);
  expect(parseTransaction(rpc.signed[1]).value).toBe(initialETH - (48_000n + 21_000n) * 2n);
  expect((await db.walletsTable.fetchEthereumWallets()).map(record => record.id)).toContain(recordId);
  await expect(signer.signMessage({ message: 'still attached' })).resolves.toMatch(/^0x/);

  const retry = await client.estimateWalletMove({ wallet: source, destination });
  rpc.depositAfterTransfer = 100_000n;
  await expect(wallets.disconnect(source, client, retry)).rejects.toThrow();
  expect(wallets.persistedWallets).toContain(source);
  const received = rpc.balances.get(recipient)!;

  const final = await client.estimateWalletMove({ wallet: source, destination });
  await wallets.disconnect(source, client, final);
  expect(rpc.balances.get(recipient)).toBe(received + 100_000n - final.feeEstimateWei);
  expect((await db.walletsTable.fetchEthereumWallets()).map(record => record.id)).toEqual([destination.id]);
  await expect(keys.getEthereumSigner(undefined, source)).rejects.toThrow('not unlocked');
  await expect(signer.signMessage({ message: 'removed' })).rejects.toThrow('Signing access has ended');
});

it('disconnects an unfunded default wallet with tokens and rediscovers a new deposit after restart', async () => {
  const { db, wallets, createWallets, destination: source, client, rpc } = await createConnectedWallets();
  const address = getAddress(source.address);
  expect(wallets.persistedWallets).toContain(source);
  rpc.argnot.set(address, 0n);
  rpc.argn.set(address, 6n * 10n ** 18n);
  rpc.failFeeReads = true;
  const quote = await client.estimateWalletMove({ wallet: source });
  expect(quote.transfers).toEqual([]);

  let releaseBody!: () => Promise<void>;
  rpc.balanceResponse = response => {
    const { readable, writable } = new TransformStream<Uint8Array>();
    releaseBody = () => response.body!.pipeTo(writable);
    return new Response(readable, { headers: response.headers });
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const attempt = wallets.disconnect(source, client, quote).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(30_000);
  vi.useRealTimers();
  expect(await Promise.race([attempt, Promise.resolve('still waiting for the body')])).toMatchObject({
    message: expect.stringContaining('did not respond in time'),
  });
  await releaseBody();
  expect(await db.walletsTable.fetchEthereumWallets()).toContainEqual(expect.objectContaining({ id: source.id }));

  rpc.balanceResponse = response => response;
  await wallets.disconnect(source, client, quote);
  expect(rpc.argn.get(address)).toBe(6n * 10n ** 18n);
  expect(rpc.signed).toEqual([]);
  expect(wallets.persistedWallets).not.toContain(source);

  wallets.dispose();
  const restored = createWallets();
  onTestFinished(() => restored.dispose());
  await restored.load();
  expect(restored.persistedWallets).not.toContain(restored.coreWallet);
  rpc.argn.set(address, 0n);
  await restored.refresh({ force: true });
  expect(restored.persistedWallets).not.toContain(restored.coreWallet);
  rpc.argn.set(address, 1n);
  await restored.refresh({ force: true });
  expect(restored.persistedWallets).toContain(restored.coreWallet);
  expect(await db.walletsTable.fetchEthereumWallets()).toContainEqual(
    expect.objectContaining({ address: address.toLowerCase() }),
  );
});

async function createConnectedWallets() {
  const db = await createTestDb();
  const keys = createMockWalletKeys('test test test test test test test test test test test junk');
  const createWallets = () =>
    new WalletsForEthereum(
      keys,
      Promise.resolve(db),
      Promise.resolve(db.financialCacheTable),
      async (_reason, approve) => approve({}),
    );
  const wallets = createWallets();
  onTestFinished(async () => {
    wallets.dispose();
    await db.close();
  });

  const privateKey = `0x${'42'.repeat(32)}` as const;
  const owner = privateKeyToAccount(privateKey).address;
  const record = await db.walletsTable.importExternalEthereum({
    name: 'Source',
    address: owner,
    secretKind: 'privateKey',
    encryptedSecret: 'encrypted',
    coreEthereumAddress: keys.coreEthereumAddress,
  });
  keys.initializeEthereumWallet(record, privateKey);
  const rpc = mockEthereumRpc();
  rpc.argnot.set(getAddress(keys.coreEthereumAddress), 1n);
  await wallets.load();
  return {
    db,
    keys,
    wallets,
    createWallets,
    source: wallets.get(record.id),
    destination: wallets.coreWallet,
    client: new ethereum.EthereumClient(keys, url),
    rpc,
    owner,
  };
}

function mockEthereumRpc() {
  const rpc = {
    balances: new Map<Address, bigint>(),
    argn: new Map<Address, bigint>(),
    argnot: new Map<Address, bigint>(),
    signed: [] as TransactionSerializedEIP1559[],
    blockNumber: 4n,
    revertNextNativeTransfer: false,
    depositAfterTransfer: 0n,
    balanceResponse: (response: Response) => response,
    failFeeReads: false,
  };
  const { balances, signed } = rpc;
  const tokens = new Map([
    [token, rpc.argn],
    [secondToken, rpc.argnot],
  ]);
  let revertedHash: string | undefined;
  async function handleRequest(request: EIP1193Parameters<PublicRpcSchema>) {
    switch (request.method) {
      case 'eth_chainId':
        return '0x1';
      case 'eth_blockNumber':
        return toHex(rpc.blockNumber++);
      case 'eth_getBlockByNumber':
        if (rpc.failFeeReads) throw new Error('Fee estimate unavailable');
        return { number: '0x4', baseFeePerGas: '0x1' };
      case 'eth_maxPriorityFeePerGas':
        return '0x1';
      case 'eth_estimateGas':
        return request.params[0].data && request.params[0].data !== '0x' ? toHex(50_000n) : toHex(21_000n);
      case 'eth_getTransactionCount':
        return toHex(signed.length);
      case 'eth_getBalance':
        return toHex(balances.get(getAddress(request.params[0])) ?? 0n);
      case 'eth_call': {
        const { data, to } = request.params[0];
        const call = decodeFunctionData({ abi: erc20Abi, data: data! });
        const balance = call.functionName === 'balanceOf' ? tokens.get(getAddress(to!))?.get(call.args[0]) : 0n;
        return padHex(toHex(balance ?? 0n), { size: 32 });
      }
      case 'eth_sendRawTransaction': {
        const raw = request.params[0] as TransactionSerializedEIP1559;
        const from = await recoverTransactionAddress({ serializedTransaction: raw });
        const tx = parseTransaction(raw);
        const hash = keccak256(raw);
        signed.push(raw);
        const actualGas = tx.data && tx.data !== '0x' ? 48_000n : 21_000n;
        balances.set(from, (balances.get(from) ?? 0n) - actualGas * 2n);
        if (tx.data && tx.data !== '0x') {
          const transfer = decodeFunctionData({ abi: erc20Abi, data: tx.data });
          const ledger = tokens.get(getAddress(tx.to!));
          if (!ledger || transfer.functionName !== 'transfer') throw new Error('Unexpected token transfer');
          const [to, amount] = transfer.args;
          ledger.set(from, (ledger.get(from) ?? 0n) - amount);
          ledger.set(to, (ledger.get(to) ?? 0n) + amount);
        } else if (rpc.revertNextNativeTransfer) {
          revertedHash = hash;
          rpc.revertNextNativeTransfer = false;
        } else {
          balances.set(from, balances.get(from)! - tx.value!);
          const to = getAddress(tx.to!);
          balances.set(to, (balances.get(to) ?? 0n) + tx.value!);
          balances.set(from, balances.get(from)! + rpc.depositAfterTransfer);
          rpc.depositAfterTransfer = 0n;
        }
        return hash;
      }
      case 'eth_getTransactionReceipt':
        return {
          transactionHash: request.params[0],
          blockNumber: '0x1',
          blockHash: padHex('0xab'),
          status: request.params[0] === revertedHash ? '0x0' : '0x1',
        };
      default:
        throw new Error(`Unexpected Ethereum method ${request.method}`);
    }
  }
  setFetchImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as EIP1193Parameters<PublicRpcSchema> & { id: number };
    const response = Response.json({ jsonrpc: '2.0', id: request.id, result: await handleRequest(request) });
    return request.method === 'eth_getBalance' ? rpc.balanceResponse(response) : response;
  });
  return rpc;
}
