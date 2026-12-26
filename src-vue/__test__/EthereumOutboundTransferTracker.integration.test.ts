import { AccountSecurityBatch } from '../lib/AccountSecurity.ts';
import { EventEmitter } from 'node:events';
import { computed, reactive } from 'vue';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { hexToU8a, u8aConcat, u8aToHex } from '@polkadot/util';
import {
  JsonExt,
  MoveToken,
  NetworkConfig,
  TransactionEvents,
  TxSubmitter,
  TxResult,
  createDeferred,
} from '@argonprotocol/apps-core';
import { EvmContracts, getOfflineRegistry } from '@argonprotocol/mainchain';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { CrosschainTransferOut } from '../lib/txs/CrosschainTransfer.out.ts';
import { getBundledMetadata, type HistoricalEvent } from '@argonprotocol/runtime-client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeErrorResult,
  createPublicClient,
  custom,
  getAddress,
  keccak256,
  parseTransaction,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Hex,
} from 'viem';
import {
  EthereumOutboundTransferTracker,
  type ICrosschainTransferOutMetadata,
} from '../lib/EthereumOutboundTransferTracker.ts';
import {
  getCrosschainTransferProgressView,
  isCrosschainTransferVisible,
  isCrosschainTransferActive,
} from '../wallets/components/crosschainTransferView.ts';

import { EthereumClient, type IEthereumFinalizeTransferOutOfArgonArgs } from '../lib/EthereumClient.ts';
import { createCrosschainTransferProgress, OUTBOUND_TRANSFER_STEP_TITLES } from '../lib/CrosschainTransferProgress.ts';
import { CrosschainOutboundTransferStatus } from '../lib/db/CrosschainOutboundTransfersTable.ts';
import { ExtrinsicType, TransactionStatus } from '../lib/db/TransactionsTable.ts';
import { WalletType } from '../lib/Wallet.ts';
import { WalletForEthereum } from '../lib/WalletForEthereum.ts';
import { WalletsForEthereum } from '../lib/WalletsForEthereum.ts';
import { privateKeyToAccount } from 'viem/accounts';

import { TransactionTracker } from '../lib/TransactionTracker.ts';
import { createTestDb, createTestDbAtMigration } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';

const TEST_MNEMONIC = 'test test test test test test test test test test test junk';

const { getEthereumGatewayPauseReasonMock, getMainchainClientMock } = vi.hoisted(() => ({
  getEthereumGatewayPauseReasonMock: vi.fn(),
  getMainchainClientMock: vi.fn(),
}));

vi.mock('../stores/mainchain.ts', () => ({
  getMainchainClient: getMainchainClientMock,
  getEthereumGatewayPauseReason: getEthereumGatewayPauseReasonMock,
}));

describe('EthereumOutboundTransferTracker integration', { tags: ['no-argon-network'] }, () => {
  let loadSpy: MockInstance<EthereumOutboundTransferTracker['load']>;
  beforeEach(() => {
    vi.clearAllMocks();
    loadSpy = vi.spyOn(EthereumOutboundTransferTracker.prototype, 'load');
    getEthereumGatewayPauseReasonMock.mockResolvedValue(undefined);
    NetworkConfig.setNetwork('dev-docker');
    NetworkConfig.setRuntimeOverride('dev-docker', {
      ethereumNetwork: { executionRpcUrls: ['https://ethereum.test'] },
    });
  });

  afterEach(() => {
    for (const tracker of loadSpy.mock.contexts as EthereumOutboundTransferTracker[]) tracker.shutdown();
    loadSpy.mockRestore();
    vi.useRealTimers();
    NetworkConfig.clearRuntimeOverride('dev-docker');
  });

  it('writes intent before signing, then preserves the current nonce attempt through replacement', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
    const privateKey = `0x${'42'.repeat(32)}` as const;
    const imported = await db.walletsTable.importExternalEthereum({
      name: 'Approved wallet',
      address: privateKeyToAccount(privateKey).address,
      coreEthereumAddress: walletKeys.coreEthereumAddress,
      secretKind: 'privateKey',
      encryptedSecret: 'approved-wallet-ciphertext',
    });
    walletKeys.initializeEthereumWallet(imported, privateKey);
    const wallets = new WalletsForEthereum(
      walletKeys,
      Promise.resolve(db),
      Promise.resolve(db.financialCacheTable),
      async (_reason, operation) => operation({}),
    );
    await wallets.loadCachedBalances();
    const blockWatch = createBlockWatch({
      initialHeader: { blockNumber: 1, blockHash: `0x${'fa'.repeat(32)}` },
      getApi: async () => ({
        query: {
          system: { account: async () => ({ nonce: 0 }) },
          crosschainTransfer: {
            transferOutById: async () => ({ state: { type: 'Started' }, amount: 100n, totalAttachedCollateral: 0n }),
          },
        },
      }),
    });
    let broadcasts = 0;
    let signingAttempts = 0;
    let chainNonce = 0;
    let localId: string;
    let resumeSigning!: () => void;
    const signingGate = new Promise<void>(resolve => (resumeSigning = resolve));
    const nativeTx = {
      paymentInfo: async () => ({ partialFee: { toBigInt: () => 1n } }),
      signAsync: async (_signer: unknown, options: { nonce: number }) => {
        signingAttempts += 1;
        await signingGate;
        return {
          hash: { toHex: () => `0x${(options.nonce === 0 ? 'fb' : 'fc').repeat(32)}` },
          method: { toHuman: () => ({ section: 'crosschainTransfer', method: 'transferOut' }) },
          nonce: { toNumber: () => options.nonce },
          era: new TypeRegistry().createType('ExtrinsicEra', 0),
          send: async () => {
            const intent = await db.crosschainOutboundTransfersTable.get(localId);
            const journal = (await db.transactionsTable.fetchAll())[0];
            expect(intent?.amount).toBe(100n);
            expect(journal.metadataJson.localTransferId).toBe(localId);
            broadcasts += 1;
            if (options.nonce === 0) {
              chainNonce = 1;
              throw new Error('1010: Invalid Transaction: Transaction is outdated');
            }
            await db.execute(`CREATE TRIGGER RejectRequestLink BEFORE UPDATE OF argonRequestTransactionId ON CrosschainOutboundTransfers
              BEGIN SELECT RAISE(ABORT, 'temporary request link publication failure'); END`);
            return () => {};
          },
        };
      },
    };
    const mainchainClient = createMainchainClient();
    const client = {
      ...mainchainClient,
      tx: Object.assign((submitted: typeof nativeTx) => submitted, {
        crosschainTransfer: { transferOut: () => nativeTx },
      }),
      query: {
        ...mainchainClient.query,
        system: { account: async () => ({ nonce: 0, data: { free: 1_000_000n } }) },
      },
      consts: { ...mainchainClient.consts, balances: { existentialDeposit: 1n } },
      rpc: {
        system: { accountNextIndex: async () => ({ toNumber: () => chainNonce }) },
        chain: { getHeader: async () => ({ number: { toNumber: () => 1 } }) },
        author: { pendingExtrinsics: async () => [] },
      },
    };
    getMainchainClientMock.mockResolvedValue(client);
    const sign = vi.spyOn(TxSubmitter.prototype, 'sign').mockImplementation(async function (
      this: TxSubmitter,
      options = {},
    ) {
      return await this.tx.signAsync(this.signer.address, options);
    });
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
    let authenticationRequests = 0;
    const tracker = new EthereumOutboundTransferTracker(
      Promise.resolve(db),
      transactions,
      blockWatch.instance as any,
      walletKeys,
      () =>
        new AccountSecurityBatch(async () => {
          authenticationRequests++;
        }),
      new EthereumClient(walletKeys, 'https://ethereum.test'),
    );
    tracker.data = reactive(tracker.data);
    const visible = computed(() => tracker.getTransferStateForToken(MoveToken.ARGN));
    const pending = computed(() =>
      tracker.getPendingAmount(walletKeys.defaultArgonAddress, imported.address, MoveToken.ARGN),
    );
    let request = {
      moveToken: MoveToken.ARGN,
      amount: 100n,
      sourceWalletType: WalletType.argon,
      ethereumWallet: wallets.get(imported.id),
    } as const;
    await db.execute(`CREATE TRIGGER RejectOutboundInsert BEFORE INSERT ON CrosschainOutboundTransfers
      BEGIN SELECT RAISE(ABORT, 'temporary outbound insert failure'); END`);

    try {
      // A database edit can publish a wallet, but cannot approve its destination.
      await db.walletsTable.insert({ ...imported, address: `0x${'ab'.repeat(20)}` });
      await wallets.reloadRecords(true);
      await expect(tracker.startMove({ ...request, ethereumWallet: wallets.get(imported.id) })).rejects.toThrow(
        'Reconnect it to continue',
      );
      expect(Object.keys(tracker.data.transfersById)).toEqual([]);
      expect(await db.crosschainOutboundTransfersTable.fetchAll()).toEqual([]);
      expect(await db.transactionsTable.fetchAll()).toEqual([]);
      expect(broadcasts).toBe(0);

      await db.walletsTable.insert(imported);
      await wallets.reloadRecords(true);
      request = { ...request, ethereumWallet: wallets.get(imported.id) };
      await tracker.startMove(request);
      await vi.waitFor(() => expect(Boolean(visible.value.error) || signingAttempts > 0).toBe(true));
      expect(signingAttempts).toBe(0);
      expect(visible.value.error).toContain('temporary outbound insert failure');
      expect(broadcasts).toBe(0);
      expect(await db.transactionsTable.fetchAll()).toEqual([]);
      expect(await db.crosschainOutboundTransfersTable.fetchAll()).toEqual([]);
      expect(pending.value).toBe(0n);
      expect(tracker.hasSignerDependentTransfer(imported.address)).toBe(false);

      await db.execute('DROP TRIGGER RejectOutboundInsert');
      const transfer = (await tracker.startMove(request))!;
      localId = transfer.id;
      await vi.waitFor(() => expect(signingAttempts).toBe(1));
      expect(authenticationRequests).toBe(0);
      expect(await db.crosschainOutboundTransfersTable.get(localId)).toMatchObject({
        status: CrosschainOutboundTransferStatus.RequestPendingSubmission,
        amount: 100n,
        destinationAddress: imported.address,
      });
      expect(pending.value).toBe(100n);
      expect(await db.transactionsTable.fetchAll()).toEqual([]);
      blockWatch.emitFinalized({ blockNumber: 2, blockHash: `0x${'fd'.repeat(32)}` });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect((await db.crosschainOutboundTransfersTable.get(localId))?.failureReason).toBeUndefined();
      expect(isCrosschainTransferActive(visible.value)).toBe(true);
      expect(visible.value.needsAttention).toBe(false);
      resumeSigning();

      await vi.waitFor(async () => {
        const journals = await db.transactionsTable.fetchAll();
        expect(journals).toHaveLength(2);
        expect(journals[0].txNonce).toBe(1);
        expect(journals[1].submissionErrorJson?.message).toContain('Transaction is outdated');
        expect(visible.value.error).toContain('temporary request link publication failure');
      });
      expect(await db.crosschainOutboundTransfersTable.get(localId)).toMatchObject({
        status: CrosschainOutboundTransferStatus.RequestPendingSubmission,
      });
      expect((await db.crosschainOutboundTransfersTable.get(localId))?.argonRequestTransactionId).toBeUndefined();
      expect(pending.value).toBe(100n);
      expect(tracker.hasSignerDependentTransfer(imported.address)).toBe(true);
      expect(visible.value.needsAttention).toBe(false);
      await db.execute('DROP TRIGGER RejectRequestLink');
      blockWatch.emitFinalized({ blockNumber: 3, blockHash: `0x${'fe'.repeat(32)}` });
      blockWatch.emitBest();
      await vi.waitFor(async () => {
        const currentRequest = (await db.transactionsTable.fetchAll())[0];
        expect(await db.crosschainOutboundTransfersTable.get(localId)).toMatchObject({
          argonRequestTransactionId: currentRequest.id,
          status: CrosschainOutboundTransferStatus.RequestSubmittedToArgon,
        });
        expect(visible.value.error).toBe('');
      });
      expect((await db.crosschainOutboundTransfersTable.get(localId))?.failureReason).toBeUndefined();
      expect(visible.value.needsAttention).toBe(false);
      expect(isCrosschainTransferActive(visible.value)).toBe(true);
      expect(pending.value).toBe(100n);
      expect(broadcasts).toBe(2);
    } finally {
      wallets.dispose();
      resumeSigning();
      tracker.shutdown();
      await transactions.shutdown();
      sign.mockRestore();
      findTransaction.mockRestore();
      await db.close();
    }
  });

  it('releases a durable intent that was never sent after restart', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
    const id = 'interrupted-before-signing';
    // This is the durable boundary after beforeSubmit and before the native journal is saved.
    await db.crosschainOutboundTransfersTable.upsert({
      id,
      destinationChain: 'Ethereum',
      token: MoveToken.ARGN,
      amount: 100n,
      argonSourceAddress: walletKeys.defaultArgonAddress,
      destinationAddress: walletKeys.coreEthereumAddress,
      status: CrosschainOutboundTransferStatus.RequestPendingSubmission,
      progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
    });
    const blockWatch = createBlockWatch({
      initialHeader: { blockNumber: 10, blockHash: `0x${'ac'.repeat(32)}` },
      getApi: async () => ({}),
    });
    getMainchainClientMock.mockResolvedValue({});
    const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
    const tracker = new EthereumOutboundTransferTracker(
      Promise.resolve(db),
      transactions,
      blockWatch.instance as any,
      walletKeys,
      () => new AccountSecurityBatch(async () => {}),
      undefined,
    );
    tracker.data = reactive(tracker.data);
    const visible = computed(() => tracker.getTransferStateForToken(MoveToken.ARGN));
    try {
      await tracker.load();
      await vi.waitFor(() => {
        expect(visible.value.needsAttention).toBe(true);
        expect(visible.value.error).toContain('not sent');
      });
      expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toContain('not sent');
      expect(await db.transactionsTable.fetchAll()).toEqual([]);
      expect(
        tracker.getPendingAmount(walletKeys.defaultArgonAddress, walletKeys.coreEthereumAddress, MoveToken.ARGN),
      ).toBe(0n);
      expect(tracker.hasSignerDependentTransfer(walletKeys.coreEthereumAddress)).toBe(false);
      expect(isCrosschainTransferActive(visible.value)).toBe(false);
      tracker.shutdown();
      const startup = createDeferred<void>();
      vi.spyOn(blockWatch.instance, 'start').mockImplementationOnce(async () => {
        await startup.promise;
        throw new Error('temporary outbound RPC failure');
      });
      const restored = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        transactions,
        blockWatch.instance as any,
        walletKeys,
        () => new AccountSecurityBatch(async () => {}),
        undefined,
      );
      restored.data = reactive(restored.data);
      const failures = computed(() =>
        Object.values(restored.data.recordsById).filter(record => !record.isFailureAcknowledged),
      );
      const loading = restored.load();
      const rejected = expect(loading).rejects.toThrow('temporary outbound RPC failure');
      const dismissing = restored.dismissFailedTransfer(id);
      startup.resolve();
      await rejected;
      await dismissing;
      expect((await db.crosschainOutboundTransfersTable.get(id))?.isFailureAcknowledged).toBe(true);
      expect(failures.value).toEqual([]);
      await restored.load();
      expect(restored.data.transfersById[id]).toBeUndefined();
      expect(failures.value).toEqual([]);
      restored.shutdown();
    } finally {
      tracker.shutdown();
      await transactions.shutdown();
      await db.close();
    }
  });

  it('retries legacy rowless timeout restoration and publishes its later canonical inclusion', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
    const id = 'restored-timed-out-request';
    const transferId = `0x${'92'.repeat(32)}`;
    const tx = await db.transactionsTable.insert({
      extrinsicHash: `0x${'91'.repeat(32)}`,
      extrinsicMethodJson: {},
      extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
      metadataJson: {
        actionType: 'transferOutToEthereum',
        localTransferId: id,
        moveToken: MoveToken.ARGN,
        amount: 100n,
        sourceWalletType: WalletType.argon,
        destinationAddress: walletKeys.coreEthereumAddress,
        mortalityBlocks: 64,
      },
      accountAddress: walletKeys.defaultArgonAddress,
      submittedAtBlockHeight: 1,
      submittedAtTime: new Date('2026-01-01T00:00:00Z'),
      txNonce: 0,
    });
    await db.transactionsTable.markExpiredWaitingForBlock(tx);
    const header = {
      blockNumber: 62,
      blockHash: `0x${'93'.repeat(32)}`,
    };
    const blockWatch = createBlockWatch({
      initialHeader: header,
      getApi: async () => ({ query: { system: { account: async () => ({ nonce: 0 }) } } }),
    });
    getMainchainClientMock.mockResolvedValue({ rpc: { author: { pendingExtrinsics: async () => [] } } });
    const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
    const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
    const tracker = new EthereumOutboundTransferTracker(
      Promise.resolve(db),
      transactions,
      blockWatch.instance as any,
      walletKeys,
      () => new AccountSecurityBatch(async () => {}),
      undefined,
    );
    tracker.data = reactive(tracker.data);
    const visible = computed(() => tracker.getTransferStateForToken(MoveToken.ARGN));
    await db.execute(`CREATE TRIGGER RejectTimeoutRestore BEFORE INSERT ON CrosschainOutboundTransfers
      BEGIN SELECT RAISE(ABORT, 'temporary outbound insert failure'); END`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await tracker.load();
      expect(await db.crosschainOutboundTransfersTable.fetchAll()).toEqual([]);
      await db.execute('DROP TRIGGER RejectTimeoutRestore');
      expect(isCrosschainTransferActive(visible.value)).toBe(true);
      expect(visible.value.error).toBe('');
      expect(
        tracker.getPendingAmount(walletKeys.defaultArgonAddress, walletKeys.coreEthereumAddress, MoveToken.ARGN),
      ).toBe(100n);
      findTransaction.mockResolvedValue({
        blockNumber: 63,
        blockHash: `0x${'95'.repeat(32)}`,
        blockTime: Date.now(),
        tip: 0n,
        fee: 1n,
        extrinsicIndex: 0,
        extrinsicEvents: [
          {
            section: 'crosschainTransfer',
            method: 'TransferOutStarted',
            data: {
              destinationChain: { type: 'Ethereum' },
              transferId,
              accountId: walletKeys.defaultArgonAddress,
              asset: { type: 'Argon' },
              amount: 100n,
              mintingAuthorityTip: 0n,
            },
          },
        ],
      });
      blockWatch.emitFinalized({ blockNumber: 63, blockHash: `0x${'95'.repeat(32)}` });
      blockWatch.emitBest();
      await vi.waitFor(async () => {
        const record = await db.crosschainOutboundTransfersTable.get(id);
        expect(record?.status).toBe(CrosschainOutboundTransferStatus.RequestFinalizedOnArgon);
        expect(record?.transferId).toBe(transferId);
        expect(record?.argonRequestTransactionId).toBe(tx.id);
        expect(record?.failureReason).toBeUndefined();
        expect(visible.value.progress.currentStepLabel).toBe('Step 2 of 3: Waiting for Minting Authorization');
        expect(visible.value.error).toBe('');
        expect(
          tracker.getPendingAmount(walletKeys.defaultArgonAddress, walletKeys.coreEthereumAddress, MoveToken.ARGN),
        ).toBe(0n);
      });
    } finally {
      warn.mockRestore();
      findTransaction.mockRestore();
      tracker.shutdown();
      await transactions.shutdown();
      await db.close();
    }
  });

  it.each(['active', 'completed', 'dismissed failure'])(
    'preserves migrated $0 state through a historical metadata outage and canonical join',
    async history => {
      const { db, migrateToLatest } = await createTestDbAtMigration(21);
      const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
      const transferId = `0x${'31'.repeat(32)}`;
      await db.execute(
        `INSERT INTO CrosschainOutboundTransfers
      (transferId, destinationChain, token, amount, argonSourceAddress, destinationAddress, status)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          transferId,
          'Ethereum',
          'ARGN',
          '100',
          walletKeys.defaultArgonAddress,
          walletKeys.coreEthereumAddress,
          history === 'completed' ? 'TargetFinalized' : 'RequestFinalizedOnArgon',
        ],
      );
      await migrateToLatest();
      if (history === 'dismissed failure') {
        const canonical = (await db.crosschainOutboundTransfersTable.fetchAll())[0];
        await db.crosschainOutboundTransfersTable.recordFailed({
          id: canonical.id,
          failureReason: 'Synthetic Ethereum failure',
        });
        await db.crosschainOutboundTransfersTable.acknowledgeFailed(canonical.id);
      }
      const migrated = (await db.crosschainOutboundTransfersTable.fetchAll())[0];
      expect(migrated.argonRequestTransactionId).toBeUndefined();
      const historicalRequest = await db.transactionsTable.insert({
        extrinsicHash: `0x${'3a'.repeat(32)}`,
        extrinsicMethodJson: {},
        extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
        metadataJson: {
          actionType: 'transferOutToEthereum',
          moveToken: MoveToken.ARGN,
          amount: 100n,
          sourceWalletType: WalletType.argon,
          destinationAddress: walletKeys.coreEthereumAddress,
        },
        accountAddress: walletKeys.defaultArgonAddress,
        submittedAtBlockHeight: 10,
        submittedAtTime: new Date('2026-01-01T00:00:00Z'),
        txNonce: 0,
      });
      await db.transactionsTable.recordInBlock(historicalRequest, {
        blockNumber: 10,
        blockHash: `0x${'3b'.repeat(32)}`,
        blockTime: new Date(),
        feePlusTip: 1n,
        tip: 0n,
        extrinsicIndex: 0,
        transactionEvents: [],
      });
      await db.transactionsTable.markFinalized(historicalRequest, { blockNumber: 10, blockTime: new Date() });

      const registry = new TypeRegistry();
      const metadataBytes = Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-159'))![1];
      const metadata = new Metadata(registry, metadataBytes);
      registry.setMetadata(metadata);
      const pallet = metadata.asLatest.pallets.find(pallet => pallet.name.toString() === 'CrosschainTransfer')!;
      const event = registry.createType(registry.createLookupType(pallet.events.unwrap().type), {
        TransferOutStarted: {
          destinationChain: 'Ethereum',
          transferId,
          accountId: walletKeys.defaultArgonAddress,
          asset: 'Argon',
          amount: 100n,
          mintingAuthorityTip: 1n,
        },
      });
      const raw = u8aToHex(u8aConcat(new Uint8Array([pallet.index.toNumber()]), event.toU8a()));
      const decoded = registry.createType('GenericEvent', hexToU8a(raw));
      // Older producers persisted codec bytes. Canonical identity is unavailable until metadata is hydrated.
      await db.execute('UPDATE Transactions SET blockExtrinsicEventsJson = ? WHERE id = ?', [
        JsonExt.stringify([{ raw, human: decoded.toHuman() }]),
        historicalRequest.id,
      ]);
      let metadataAvailable = false;
      const blockWatch = createBlockWatch({
        initialHeader: { blockNumber: 20, blockHash: `0x${'34'.repeat(32)}` },
        getApi: async () => {
          if (!metadataAvailable) throw new Error('temporary historical metadata RPC outage');
          return { registry };
        },
      });
      getMainchainClientMock.mockResolvedValue({});
      const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
      const tracker = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        transactions,
        blockWatch.instance as any,
        walletKeys,
        () => new AccountSecurityBatch(async () => {}),
        undefined,
      );
      tracker.data = reactive(tracker.data);
      const visible = computed(() => tracker.getTransferStateForToken(MoveToken.ARGN));
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await tracker.load();
        expect(await db.crosschainOutboundTransfersTable.fetchAll()).toHaveLength(1);
        expect(await db.crosschainOutboundTransfersTable.get(migrated.id)).toEqual(migrated);
        expect(
          tracker.getPendingAmount(walletKeys.defaultArgonAddress, walletKeys.coreEthereumAddress, MoveToken.ARGN),
        ).toBe(0n);
        expect(isCrosschainTransferVisible(visible.value)).toBe(history === 'active');
        if (history === 'active') {
          expect(visible.value.amount).toBe(100n);
          expect(visible.value.error).toBe('');
          expect(visible.value.progress.currentStepLabel).toBe('Step 2 of 3: Waiting for Minting Authorization');
        }
        // Let the failed historical publication settle before the RPC boundary becomes available.
        await new Promise<void>(resolve => setImmediate(resolve));
        metadataAvailable = true;
        blockWatch.emitFinalized({ blockNumber: 21, blockHash: `0x${'35'.repeat(32)}` });
        await vi.waitFor(async () => {
          expect(await db.crosschainOutboundTransfersTable.fetchAll()).toHaveLength(1);
          const restoredRequest = (await db.transactionsTable.fetchAll()).find(
            record => record.id === historicalRequest.id,
          )!;
          expect(restoredRequest.blockExtrinsicEventsJson).toMatchObject([
            { event: { section: 'crosschainTransfer', method: 'TransferOutStarted', data: { transferId } } },
          ]);
          expect(restoredRequest.status).toBe(TransactionStatus.Finalized);
          expect(restoredRequest.isFailureAcknowledged).toBe(historicalRequest.isFailureAcknowledged);
          expect(await db.crosschainOutboundTransfersTable.get(historicalRequest.extrinsicHash)).toBeUndefined();
          expect(await db.crosschainOutboundTransfersTable.get(migrated.id)).toMatchObject({
            ...migrated,
            argonRequestTransactionId: historicalRequest.id,
            updatedAt: expect.any(Date),
          });
          expect(
            tracker.getPendingAmount(walletKeys.defaultArgonAddress, walletKeys.coreEthereumAddress, MoveToken.ARGN),
          ).toBe(0n);
          expect(isCrosschainTransferVisible(visible.value)).toBe(history === 'active');
          if (history === 'active') {
            expect(tracker.getTransfer(migrated.id)?.persistedRecord?.argonRequestTransactionId).toBe(
              historicalRequest.id,
            );
            expect(visible.value.progress.currentStepLabel).toBe('Step 2 of 3: Waiting for Minting Authorization');
          }
        });
      } finally {
        errorLog.mockRestore();
        tracker.shutdown();
        await transactions.shutdown();
        await db.close();
      }
    },
  );

  it.each(['settled', 'publishing failure'] as const)(
    'keeps a replacement request pending when recovering an older %s attempt',
    async timing => {
      const db = await createTestDb();
      const keys = createMockWalletKeys(TEST_MNEMONIC);
      const localId = 'synthetic-replacement-request';
      const oldTransferId = `0x${'31'.repeat(32)}`;
      const metadata: ICrosschainTransferOutMetadata = {
        actionType: 'transferOutToEthereum',
        localTransferId: localId,
        moveToken: MoveToken.ARGN,
        amount: 100n,
        sourceWalletType: WalletType.argon,
        destinationAddress: keys.coreEthereumAddress,
      };
      const blockWatch = createBlockWatch({
        initialHeader: { blockNumber: 20, blockHash: `0x${'20'.repeat(32)}` },
        getApi: async () => ({ query: { crosschainTransfer: { transferOutById: async () => ({}) } } }),
      });
      const client = { registry: getOfflineRegistry() };
      getMainchainClientMock.mockResolvedValue(client);
      const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
      const owner = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        transactions,
        blockWatch.instance as any,
        keys,
        () => new AccountSecurityBatch(async () => {}),
        undefined,
      );
      owner.data = reactive(owner.data);
      const visible = computed(() => owner.getTransferStateForToken(MoveToken.ARGN));
      const operation = new CrosschainTransferOut(transactions, owner);
      const failureWriteReached = createDeferred();
      const releaseFailureWrite = createDeferred();
      const failureWrite = db.crosschainOutboundTransfersTable.recordFailed.bind(db.crosschainOutboundTransfersTable);
      const delayedFailure = vi
        .spyOn(db.crosschainOutboundTransfersTable, 'recordFailed')
        .mockImplementation(async args => {
          if (timing === 'publishing failure') {
            failureWriteReached.resolve();
            await releaseFailureWrite.promise;
          }
          return failureWrite(args);
        });
      const first = await db.transactionsTable.insert({
        extrinsicHash: `0x${'41'.repeat(32)}`,
        extrinsicMethodJson: {},
        extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
        metadataJson: metadata,
        accountAddress: keys.defaultArgonAddress,
        submittedAtBlockHeight: 1,
        submittedAtTime: new Date('2026-01-01T00:00:00Z'),
        txNonce: 0,
      });
      const failure = new Error('Synthetic dropped request');
      await db.transactionsTable.recordSubmissionError(first, failure);
      const oldResult = new TxResult({
        signedHash: first.extrinsicHash,
        method: {},
        accountAddress: first.accountAddress,
        nonce: 0,
        submittedTime: first.submittedAtTime,
        submittedAtBlockNumber: 1,
      });
      const oldInfo = new TransactionInfo<ICrosschainTransferOutMetadata>({ tx: first, txResult: oldResult });
      transactions.data.txInfos.push(oldInfo);
      oldResult.submissionError = failure;
      let publication = Promise.resolve(localId);
      try {
        operation.resume(oldInfo);
        if (timing === 'publishing failure') await failureWriteReached.promise;
        else await expect(oldInfo.waitForPostProcessing).rejects.toThrow(failure);
        const replacement = await db.transactionsTable.insert({
          extrinsicHash: `0x${'42'.repeat(32)}`,
          extrinsicMethodJson: {},
          extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
          metadataJson: metadata,
          accountAddress: keys.defaultArgonAddress,
          submittedAtBlockHeight: 2,
          submittedAtTime: new Date('2026-01-01T00:01:00Z'),
          txNonce: 1,
          replacesTxId: first.id,
        });
        const currentInfo = new TransactionInfo<ICrosschainTransferOutMetadata>({
          tx: replacement,
          txResult: new TxResult({
            signedHash: replacement.extrinsicHash,
            method: {},
            accountAddress: replacement.accountAddress,
            nonce: 1,
            submittedTime: replacement.submittedAtTime,
            submittedAtBlockNumber: 2,
          }),
        });
        transactions.data.txInfos.unshift(currentInfo);
        publication = owner.onArgonRequestSubmitted(currentInfo, localId);
        if (timing === 'settled') await publication;
        const oldEvent: HistoricalEvent = {
          section: 'crosschainTransfer',
          method: 'TransferOutStarted',
          data: {
            destinationChain: { type: 'Ethereum' },
            transferId: oldTransferId,
            accountId: keys.defaultArgonAddress,
            asset: { type: 'Argon' },
            amount: 100n,
            mintingAuthorityTip: 0n,
          },
        };
        await transactions.reconcileFinalizedTransaction(
          {
            extrinsicHash: first.extrinsicHash,
            extrinsicHex: '0x00',
            extrinsicMethodJson: {},
            runtimeVersionJson: {},
            blockHeight: 10,
            blockHash: `0x${'10'.repeat(32)}`,
            blockTime: new Date('2026-01-01T00:10:00Z'),
            blockExtrinsicIndex: 0,
            blockExtrinsicEventsJson: [{ event: oldEvent, eventIndex: 0 }],
          },
          client as any,
        );
        releaseFailureWrite.resolve();
        await publication;
        await vi.waitFor(() => {
          expect(oldInfo.isPostProcessed).toBe(true);
          expect(oldInfo.hasFailedPostProcessing).toBe(false);
        });
        const currentRecord = (await db.crosschainOutboundTransfersTable.get(localId))!;
        expect(currentRecord).toMatchObject({
          status: CrosschainOutboundTransferStatus.RequestSubmittedToArgon,
          argonRequestTransactionId: replacement.id,
        });
        expect(currentRecord.transferId).toBeUndefined();
        expect(currentRecord.failureReason).toBeUndefined();
        expect(visible.value.progress.currentStepLabel).toContain('Step 1 of 3');
        expect(visible.value.error).toBe('');
        expect((await db.transactionsTable.fetchAll()).find(tx => tx.id === first.id)?.isFinalized).toBe(true);

        expect(await db.crosschainOutboundTransfersTable.fetchAll()).toHaveLength(1);
      } finally {
        releaseFailureWrite.resolve();
        await publication.catch(() => undefined);
        await oldInfo.waitForPostProcessing.catch(() => undefined);
        delayedFailure.mockRestore();
        owner.shutdown();
        await transactions.shutdown();
        await db.close();
      }
    },
  );

  it('keeps newer work selected after replaying a settled native failure and restarting', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
    const oldId = 'settled-native-failure';
    const currentId = 'newer-active-transfer';
    const failedRequest = await db.transactionsTable.insert({
      extrinsicHash: `0x${'61'.repeat(32)}`,
      extrinsicMethodJson: {},
      extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
      metadataJson: {
        actionType: 'transferOutToEthereum',
        localTransferId: oldId,
        moveToken: MoveToken.ARGN,
        amount: 100n,
        sourceWalletType: WalletType.argon,
        destinationAddress: walletKeys.coreEthereumAddress,
      },
      accountAddress: walletKeys.defaultArgonAddress,
      submittedAtBlockHeight: 1,
      submittedAtTime: new Date('2024-01-01T00:00:00Z'),
      txNonce: 0,
    });
    await db.transactionsTable.recordInBlock(failedRequest, {
      blockNumber: 10,
      blockHash: `0x${'62'.repeat(32)}`,
      blockTime: new Date('2024-01-01T00:10:00Z'),
      tip: 0n,
      feePlusTip: 1n,
      extrinsicIndex: 0,
      transactionEvents: [],
      extrinsicError: Object.assign(new Error('Synthetic request failure'), {
        txFee: 1n,
        errorCode: 'synthetic.Failure',
        details: 'Synthetic request failure',
      }),
    });
    await db.transactionsTable.markFinalized(failedRequest, {
      blockNumber: 10,
      blockTime: new Date('2024-01-01T00:10:00Z'),
    });
    await db.crosschainOutboundTransfersTable.recordRequestSubmittedToArgon({
      id: oldId,
      destinationChain: 'Ethereum',
      token: MoveToken.ARGN,
      amount: 100n,
      argonSourceAddress: walletKeys.defaultArgonAddress,
      destinationAddress: walletKeys.coreEthereumAddress,
      argonRequestTransactionId: failedRequest.id,
      progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
    });
    await db.crosschainOutboundTransfersTable.recordFailed({ id: oldId, failureReason: 'Synthetic request failure' });
    await db.crosschainOutboundTransfersTable.upsert({
      id: currentId,
      transferId: `0x${'63'.repeat(32)}`,
      destinationChain: 'Ethereum',
      token: MoveToken.ARGN,
      amount: 100n,
      argonSourceAddress: walletKeys.defaultArgonAddress,
      destinationAddress: walletKeys.coreEthereumAddress,
      status: CrosschainOutboundTransferStatus.RequestFinalizedOnArgon,
      progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
    });
    // Preserve the two production writes' chronology; SQLite timestamps use its own wall clock.
    await db.execute('DROP TRIGGER CrosschainOutboundTransfersUpdateTimestamp');
    await db.execute('UPDATE CrosschainOutboundTransfers SET createdAt = ?, updatedAt = ? WHERE id = ?', [
      '2024-01-01 00:00:00',
      '2024-01-01 00:10:00',
      oldId,
    ]);
    await db.execute('UPDATE CrosschainOutboundTransfers SET createdAt = ?, updatedAt = ? WHERE id = ?', [
      '2025-01-01 00:00:00',
      '2025-01-01 00:10:00',
      currentId,
    ]);
    await db.execute(`CREATE TRIGGER CrosschainOutboundTransfersUpdateTimestamp AFTER UPDATE ON CrosschainOutboundTransfers
      BEGIN UPDATE CrosschainOutboundTransfers SET updatedAt = CURRENT_TIMESTAMP WHERE id = NEW.id; END`);
    const settled = (await db.crosschainOutboundTransfersTable.get(oldId))!;
    const blockWatch = createBlockWatch({
      initialHeader: { blockNumber: 20, blockHash: `0x${'64'.repeat(32)}` },
      getApi: async () => ({}),
    });
    getMainchainClientMock.mockResolvedValue({});
    const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
    const tracker = new EthereumOutboundTransferTracker(
      Promise.resolve(db),
      transactions,
      blockWatch.instance as any,
      walletKeys,
      () => new AccountSecurityBatch(async () => {}),
      undefined,
    );
    let restoredTransactions: TransactionTracker | undefined;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await tracker.load();
      expect(tracker.getLatestTransfer(MoveToken.ARGN)?.id).toBe(currentId);
      await transactions.data.txInfos[0].waitForPostProcessing.catch(() => undefined);
      blockWatch.emitFinalized({ blockNumber: 21, blockHash: `0x${'65'.repeat(32)}` });
      await transactions.data.txInfos[0].waitForPostProcessing.catch(() => undefined);
      expect((await db.crosschainOutboundTransfersTable.get(oldId))?.updatedAt).toEqual(settled.updatedAt);
      await tracker.dismissFailedTransfer(oldId);
      expect(tracker.getTransfer(oldId)).toBeUndefined();
      for (const blockNumber of [22, 23, 24]) {
        blockWatch.emitFinalized({ blockNumber, blockHash: `0x${'66'.repeat(32)}` });
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(transactions.data.txInfos[0].hasFailedPostProcessing).toBe(false);
        expect(await db.crosschainOutboundTransfersTable.get(oldId)).toMatchObject({
          failureReason: 'Synthetic request failure',
          isFailureAcknowledged: true,
        });
        expect(tracker.getLatestTransfer(MoveToken.ARGN)?.id).toBe(currentId);
      }
      tracker.shutdown();
      await transactions.shutdown();

      const restoredWatch = createBlockWatch({
        initialHeader: { blockNumber: 24, blockHash: `0x${'66'.repeat(32)}` },
        getApi: async () => ({}),
      });
      restoredTransactions = new TransactionTracker(Promise.resolve(db), restoredWatch.instance as any);
      const restored = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        restoredTransactions,
        restoredWatch.instance as any,
        walletKeys,
        () => new AccountSecurityBatch(async () => {}),
        undefined,
      );
      restored.data = reactive(restored.data);
      const visible = computed(() => restored.getTransferStateForToken(MoveToken.ARGN));
      await restored.load();
      expect(restored.getLatestTransfer(MoveToken.ARGN)?.id).toBe(currentId);
      expect(isCrosschainTransferActive(visible.value)).toBe(true);
      expect(visible.value.needsAttention).toBe(false);
      for (const blockNumber of [25, 26]) {
        restoredWatch.emitFinalized({ blockNumber, blockHash: `0x${'67'.repeat(32)}` });
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(restoredTransactions.data.txInfos[0].hasFailedPostProcessing).toBe(false);
        expect(await db.crosschainOutboundTransfersTable.get(oldId)).toMatchObject({
          failureReason: 'Synthetic request failure',
          isFailureAcknowledged: true,
        });
        expect(restored.getLatestTransfer(MoveToken.ARGN)?.id).toBe(currentId);
        expect(visible.value.needsAttention).toBe(false);
      }
    } finally {
      warn.mockRestore();
      tracker.shutdown();
      await transactions.shutdown();
      await restoredTransactions?.shutdown();
      await db.close();
    }
  });

  it.each(['fee estimate', 'submission', 'expiry', 'wallet balance'] as const)(
    'shows a preflight rejection during %s and preserves the pending transfer',
    async history => {
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
      const id = 'rejected-before-broadcast';
      const transferId = `0x${'61'.repeat(32)}`;
      const gatewayAddress = `0x${'62'.repeat(20)}` as const;
      const token = `0x${'63'.repeat(20)}` as const;
      await db.crosschainOutboundTransfersTable.upsert({
        id,
        transferId,
        destinationChain: 'Ethereum',
        token: MoveToken.ARGN,
        amount: 100n,
        argonSourceAddress: walletKeys.defaultArgonAddress,
        destinationAddress: walletKeys.coreEthereumAddress,
        status: CrosschainOutboundTransferStatus.MintingAuthorized,
        finalizeRequestJson: {
          argonAccountId: `0x${'64'.repeat(32)}`,
          argonTransferNonce: 1n,
          chainId: 1n,
          microgonsPerArgonot: 3n,
          recipient: getAddress(walletKeys.coreEthereumAddress),
          validUntilBlock: 20_000n,
          token,
          amount: 100n,
          mintingAuthorityTip: 1n,
        },
        finalizeProofJson: {
          authorizations: [{ microgonCollateral: 100n, micronotCollateral: 0n, signature: `0x${'00'.repeat(64)}1c` }],
        },
        progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
      });

      const canonical = (await db.crosschainOutboundTransfersTable.get(id))!;
      let signature = canonical.finalizeProofJson!.authorizations[0].signature;
      let revertData: Hex | undefined;
      let gasEstimateAttempts = 0;
      let nativeReads = 0;
      let authorizationReady = true;
      let gasOutcome: 'unavailable' | 'reverted' | 'accepted' =
        history === 'wallet balance' ? 'accepted' : 'unavailable';
      let setupUnavailable = history === 'fee estimate';
      let balanceUnavailable = history === 'wallet balance';
      let successfulGasEstimates = 0;
      let ethereumBlock = 5_600n;
      let maximumTransferRate = 3n;
      const gasClient = createPublicClient({
        transport: custom(
          {
            request: async ({ method }) => {
              if (method === 'eth_getBalance')
                throw Object.assign(new Error('temporary balance RPC failure'), { code: -32603 });
              gasEstimateAttempts += 1;
              if (gasOutcome === 'unavailable') {
                throw Object.assign(new Error('temporary gas RPC failure'), { code: -32603 });
              }
              if (gasOutcome === 'reverted') {
                if (history !== 'submission' || successfulGasEstimates > 0) {
                  throw Object.assign(new Error('execution reverted'), { code: 3, data: revertData });
                }
              }
              successfulGasEstimates += 1;
              return '0x186a0';
            },
          },
          { retryCount: 0 },
        ),
      });
      const sent: Hex[] = [];
      const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');
      Object.assign(ethereumClient, {
        loadChainConfig: async () => {
          if (setupUnavailable) await gasClient.getChainId();
          return {
            chainId: 1,
            gatewayAddress,
            argonTokenAddress: token,
            argonotTokenAddress: `0x${'68'.repeat(20)}`,
          };
        },
        createExecutionClient: async () => ({
          chain: { id: 1 },
          publicClient: {
            estimateGas: gasClient.estimateGas,
            getTransactionCount: async () => 0,
            estimateFeesPerGas: async () => ({ gasPrice: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
            getBalance: async () => {
              if (balanceUnavailable)
                return gasClient.getBalance({ address: getAddress(walletKeys.coreEthereumAddress) });
              return 10_000_000n;
            },
            getBlockNumber: async () => ethereumBlock,
            readContract: async ({ functionName }: { functionName: string }) => {
              if (functionName === 'maxTransferOutMicrogonsPerArgonot') return maximumTransferRate;
              if (functionName === 'finalizedTransferOutOfArgonIds') return false;
              throw new Error(`Unexpected gateway query ${functionName}`);
            },
            sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
              sent.push(serializedTransaction);
              return keccak256(serializedTransaction);
            },
            getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
              throw new TransactionReceiptNotFoundError({ hash });
            },
          },
        }),
      });
      const blockWatch = createBlockWatch({
        initialHeader: { blockNumber: 20, blockHash: `0x${'65'.repeat(32)}` },
        getApi: async () => {
          nativeReads += 1;
          const native = readyNativeTransfer(canonical.finalizeRequestJson!, {
            authorizations: [{ ...canonical.finalizeProofJson!.authorizations[0], signature }],
          });
          if (!authorizationReady) {
            return {
              query: {
                crosschainTransfer: {
                  transferOutById: async () => ({
                    state: { type: 'Started' },
                    amount: 100n,
                    totalAttachedCollateral: 0n,
                  }),
                },
              },
            };
          }
          return { query: { crosschainTransfer: native } };
        },
      });
      getMainchainClientMock.mockResolvedValue({});
      const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
      const tracker = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        transactions,
        blockWatch.instance as any,
        walletKeys,
        () => new AccountSecurityBatch(async () => {}),
        ethereumClient,
      );
      tracker.data = reactive(tracker.data);
      const visible = computed(() => tracker.getTransfer(id)?.transferState);
      const progress = computed(() => getCrosschainTransferProgressView(visible.value, Date.now()));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        await tracker.load();
        await vi.waitFor(() => expect(progress.value.error).toBe('Connection unavailable. Retrying automatically.'));
        expect(visible.value?.amount).toBe(100n);
        expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();

        setupUnavailable = false;
        balanceUnavailable = false;
        gasOutcome = 'reverted';
        blockWatch.emitFinalized({ blockNumber: 21, blockHash: `0x${'66'.repeat(32)}` });
        await vi.waitFor(() =>
          expect(progress.value.error).toBe('Unable to submit this transfer. Retrying automatically.'),
        );
        expect(progress.value.detail).toBe('Waiting to retry.');
        expect(visible.value).toMatchObject({ amount: 100n, isSubmitting: false, hasPersistedTransfer: true });
        expect(await db.crosschainOutboundTransfersTable.get(id)).toMatchObject({
          status: CrosschainOutboundTransferStatus.MintingAuthorized,
          transferId,
        });
        expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();
        expect((await db.crosschainOutboundTransfersTable.get(id))?.targetTxHash).toBeUndefined();
        expect(sent).toEqual([]);

        gasOutcome = 'unavailable';
        const previousGasAttempts = gasEstimateAttempts;
        blockWatch.emitFinalized({ blockNumber: 22, blockHash: `0x${'67'.repeat(32)}` });
        await vi.waitFor(() => expect(gasEstimateAttempts).toBeGreaterThan(previousGasAttempts));
        expect(progress.value.error).toBe('Unable to submit this transfer. Retrying automatically.');
        expect(progress.value.detail).toBe('Waiting to retry.');

        if (history === 'fee estimate') {
          gasOutcome = 'reverted';
          let retryBlock = 22;
          for (const [encodedError, expected] of [
            [
              encodeErrorResult({ abi: EvmContracts.mintingGatewayAbi, errorName: 'EnforcedPause' }),
              'Ethereum transfers are paused. Retrying automatically.',
            ],
            [
              encodeErrorResult({
                abi: EvmContracts.mintingGatewayAbi,
                errorName: 'TooManyGatewayActivitiesInBlock',
                args: [1n, 1n],
              }),
              'Ethereum is busy. Retrying automatically.',
            ],
            [
              encodeErrorResult({
                abi: EvmContracts.mintingGatewayAbi,
                errorName: 'MintingAuthorityTransferCapacityExceeded',
                args: [gatewayAddress],
              }),
              'Transfer authorization is updating. Retrying automatically.',
            ],
          ] as const) {
            revertData = encodedError;
            blockWatch.emitFinalized({ blockNumber: ++retryBlock, blockHash: `0x${retryBlock}` });
            await vi.waitFor(() => expect(progress.value.error).toBe(expected));
            expect(visible.value?.needsAttention).toBe(false);
            expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();
            expect(sent).toEqual([]);
          }

          revertData = encodeErrorResult({ abi: EvmContracts.mintingGatewayAbi, errorName: 'ECDSAInvalidSignature' });
          blockWatch.emitFinalized({ blockNumber: ++retryBlock, blockHash: `0x${retryBlock}` });
          await vi.waitFor(() => expect(visible.value?.needsAttention).toBe(true));
          expect(progress.value.error).toBe('Transfer authorization failed. Waiting for funds to return.');
          await tracker.dismissFailedTransfer(id);
          expect(isCrosschainTransferVisible(visible.value)).toBe(false);
          expect(visible.value?.hasPersistedTransfer).toBe(true);
          const estimatesBefore = gasEstimateAttempts;
          const readsBefore = nativeReads;
          blockWatch.emitFinalized({ blockNumber: ++retryBlock, blockHash: `0x${retryBlock}` });
          await vi.waitFor(() => expect(nativeReads).toBeGreaterThan(readsBefore + 1));
          expect(gasEstimateAttempts).toBe(estimatesBefore);
          expect(isCrosschainTransferVisible(visible.value)).toBe(false);

          authorizationReady = false;
          blockWatch.emitFinalized({ blockNumber: ++retryBlock, blockHash: `0x${retryBlock}` });
          await vi.waitFor(async () =>
            expect((await db.crosschainOutboundTransfersTable.get(id))?.status).toBe(
              CrosschainOutboundTransferStatus.RequestFinalizedOnArgon,
            ),
          );
          expect(gasEstimateAttempts).toBe(estimatesBefore);
          expect(visible.value?.error).toBe('');

          authorizationReady = true;
          signature = `0x${'01'.repeat(64)}1c`;
          revertData = undefined;
        }

        maximumTransferRate = 2n;
        gasOutcome = 'reverted';
        blockWatch.emitFinalized({ blockNumber: 30, blockHash: `0x${'69'.repeat(32)}` });
        await vi.waitFor(() => {
          expect(progress.value.error).toBe(
            'This transaction is using a conversion rate that is no longer valid. Your funds should return to your wallet in about 2 days.',
          );
          expect(progress.value.detail).toBe('Waiting for funds to return.');
        });

        ethereumBlock = 12_800n;
        blockWatch.emitFinalized({ blockNumber: 31, blockHash: `0x${'6a'.repeat(32)}` });
        await vi.waitFor(() => expect(progress.value.error).toContain('about 1 day.'));
        expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();
        expect(sent).toEqual([]);

        if (history === 'expiry') {
          ethereumBlock = 20_001n;
          blockWatch.emitFinalized({ blockNumber: 32, blockHash: `0x${'6b'.repeat(32)}` });
          await vi.waitFor(() => {
            expect(progress.value.error).toBe(
              'This transaction is using a conversion rate that is no longer valid. Your funds are waiting to be returned to your wallet.',
            );
          });
          expect(sent).toEqual([]);
          expect(await db.crosschainOutboundTransfersTable.get(id)).toMatchObject({
            amount: 100n,
            status: CrosschainOutboundTransferStatus.MintingAuthorized,
          });
          expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();
          return;
        }

        maximumTransferRate = 3n;
        gasOutcome = 'accepted';
        blockWatch.emitFinalized({ blockNumber: 32, blockHash: `0x${'6b'.repeat(32)}` });
        await vi.waitFor(async () => {
          expect(sent).toHaveLength(1);
          expect(await db.crosschainOutboundTransfersTable.get(id)).toMatchObject({
            status: CrosschainOutboundTransferStatus.TransferSubmittedToTargetChain,
            targetTxHash: keccak256(sent[0]),
          });
          expect(progress.value.error).toBe('');
          expect(progress.value.detail).toContain('Waiting for confirmation');
        });
      } finally {
        tracker.shutdown();
        warn.mockRestore();
        await transactions.shutdown();
        await db.close();
      }
    },
  );

  it('persists its Ethereum hash before sending and resumes receipt checks through restart and RPC delays', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
    const id = 'signed-ethereum-attempt';
    const gatewayAddress = `0x${'51'.repeat(20)}` as const;
    await db.crosschainOutboundTransfersTable.upsert({
      id,
      destinationChain: 'Ethereum',
      token: MoveToken.ARGN,
      amount: 100n,
      argonSourceAddress: walletKeys.defaultArgonAddress,
      destinationAddress: walletKeys.coreEthereumAddress,
      status: CrosschainOutboundTransferStatus.MintingAuthorized,
      finalizeRequestJson: {
        argonAccountId: `0x${'52'.repeat(32)}`,
        argonTransferNonce: 1n,
        chainId: 1n,
        microgonsPerArgonot: 3n,
        recipient: getAddress(walletKeys.coreEthereumAddress),
        validUntilBlock: 500n,
        token: `0x${'53'.repeat(20)}`,
        amount: 100n,
        mintingAuthorityTip: 1n,
      },
      finalizeProofJson: {
        authorizations: [
          {
            microgonCollateral: 100n,
            micronotCollateral: 0n,
            signature: `0x${'00'.repeat(64)}1c`,
          },
        ],
      },
      progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
    });
    const request = (await db.crosschainOutboundTransfersTable.get(id))!.finalizeRequestJson!;
    const transferId = EvmContracts.hashMintingGatewayTransferOutOfArgonRequest(request);
    await db.crosschainOutboundTransfersTable.patch(id, { transferId });
    const finalizedEvent = EvmContracts.mintingGatewayAbi.find(
      item => item.type === 'event' && item.name === 'TransferOutOfArgonFinalized',
    )!;
    const canonicalTopics = encodeEventTopics({
      abi: EvmContracts.mintingGatewayAbi,
      eventName: 'TransferOutOfArgonFinalized',
    });
    const canonicalData = encodeAbiParameters(finalizedEvent.inputs, [
      transferId,
      request.token,
      100n,
      [],
      {
        gatewayActivityNonce: 9n,
        argonApprovalsNonce: 8n,
        argonCirculation: 100n,
        argonotCirculation: 0n,
      },
    ]);
    const blockHash = `0x${'58'.repeat(32)}` as const;
    let receiptAvailable = false;
    let gatewayFinalized = false;
    let receiptError: Error | undefined;
    let receiptChecks = 0;
    const sent: Hex[] = [];
    const persistedHashes: (Hex | undefined)[] = [];
    const blockWatch = createBlockWatch({
      initialHeader: { blockNumber: 20, blockHash: `0x${'54'.repeat(32)}` },
      getApi: async header => {
        if (header.blockNumber > 21) throw new Error('Receipt polling must not read native history');
        return {
          query: {
            crosschainTransfer: readyNativeTransfer(request, {
              authorizations: [
                { microgonCollateral: 100n, micronotCollateral: 0n, signature: `0x${'00'.repeat(64)}1c` },
              ],
            }),
          },
        };
      },
    });
    const getReceipt = async ({ hash }: { hash: Hex }) => {
      receiptChecks += 1;
      if (receiptError) throw receiptError;
      if (!receiptAvailable) throw new TransactionReceiptNotFoundError({ hash });
      return {
        transactionHash: hash,
        status: 'success',
        blockNumber: 400n,
        blockHash,
        logs: [{ address: gatewayAddress, data: canonicalData, topics: canonicalTopics }],
      };
    };
    const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');
    const ethereumExecution = {
      chain: { id: 1 },
      publicClient: {
        estimateGas: async () => 100_000n,
        estimateFeesPerGas: async () => ({ gasPrice: 1n, maxFeePerGas: 5n, maxPriorityFeePerGas: 2n }),
        getBalance: async () => 10_000_000n,
        getBlockNumber: async () => 450n,
        getTransactionCount: async () => 3,
        readContract: async ({ functionName, args }: { functionName: string; args: Hex[] }) => {
          expect(functionName).toBe('finalizedTransferOutOfArgonIds');
          expect(args).toEqual([transferId]);
          return gatewayFinalized;
        },
        getLogs: () => {
          throw new Error('Receipt polling must not scan Ethereum history');
        },
        sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
          sent.push(serializedTransaction);
          persistedHashes.push((await db.crosschainOutboundTransfersTable.get(id))?.targetTxHash);
          return keccak256(serializedTransaction);
        },
        getTransactionReceipt: getReceipt,
        waitForTransactionReceipt: getReceipt,
        getTransaction: async ({ hash }: { hash: Hex }) => {
          throw new TransactionNotFoundError({ hash });
        },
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
        argonTokenAddress: request.token,
        argonotTokenAddress: `0x${'56'.repeat(20)}`,
      }),
      createExecutionClient: async () => ethereumExecution,
    });
    await db.execute(`CREATE TRIGGER RejectOutboundHash BEFORE UPDATE OF targetTxHash ON CrosschainOutboundTransfers
      BEGIN SELECT RAISE(ABORT, 'temporary hash write failure'); END`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = vi.spyOn(Date, 'now');
    getMainchainClientMock.mockResolvedValue({});
    const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
    const tracker = new EthereumOutboundTransferTracker(
      Promise.resolve(db),
      transactions,
      blockWatch.instance as any,
      walletKeys,
      () => new AccountSecurityBatch(async () => {}),
      ethereumClient,
    );
    let restored: EthereumOutboundTransferTracker | undefined;
    try {
      await tracker.load();
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ message: 'temporary hash write failure' }),
        ),
      );
      expect(sent).toEqual([]);
      expect((await db.crosschainOutboundTransfersTable.get(id))?.targetTxHash).toBeUndefined();
      expect(tracker.getTransfer(id)?.persistedRecord?.status).toBe(CrosschainOutboundTransferStatus.MintingAuthorized);

      await db.execute('DROP TRIGGER RejectOutboundHash');
      blockWatch.emitFinalized({ blockNumber: 21, blockHash: `0x${'55'.repeat(32)}` });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const hash = keccak256(sent[0]);
      expect(persistedHashes).toEqual([hash]);
      expect(parseTransaction(sent[0]).nonce).toBe(3);
      expect(await db.crosschainOutboundTransfersTable.get(id)).toMatchObject({
        status: CrosschainOutboundTransferStatus.TransferSubmittedToTargetChain,
        targetTxHash: hash,
      });
      tracker.shutdown();

      // A days-old recorded hash still owns the transfer when its RPC is temporarily unavailable.
      gatewayFinalized = true;
      const record = (await db.crosschainOutboundTransfersTable.get(id))!;
      clock.mockReturnValue(record.updatedAt.getTime() + 3 * 24 * 60 * 60 * 1000);
      receiptError = new Error('temporary Ethereum receipt RPC failure');
      restored = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        transactions,
        blockWatch.instance as any,
        walletKeys,
        () => new AccountSecurityBatch(async () => {}),
        ethereumClient,
      );
      restored.data = reactive(restored.data);
      const visible = computed(() => restored?.getTransfer(id)?.transferState);
      await restored.load();
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.any(String), receiptError));
      expect(visible.value?.amount).toBe(100n);
      expect(visible.value?.progress.currentStepDetail).toContain('Waiting for confirmation');
      expect(isCrosschainTransferActive(visible.value)).toBe(true);
      expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();
      expect(sent).toHaveLength(1);

      // The gateway knows delivery while receipt indexing catches up. Keep the same hash.
      receiptError = undefined;
      const checksBefore = receiptChecks;
      blockWatch.emitFinalized({ blockNumber: 22, blockHash: `0x${'56'.repeat(32)}` });
      await vi.waitFor(() => expect(receiptChecks).toBeGreaterThan(checksBefore));
      expect((await db.crosschainOutboundTransfersTable.get(id))?.targetTxHash).toBe(hash);
      expect(sent).toHaveLength(1);
      expect(visible.value?.needsAttention).toBe(false);

      receiptAvailable = true;
      blockWatch.emitFinalized({ blockNumber: 23, blockHash: `0x${'57'.repeat(32)}` });
      await vi.waitFor(async () => {
        expect(await db.crosschainOutboundTransfersTable.get(id)).toMatchObject({
          status: CrosschainOutboundTransferStatus.TransferFinalizedOnTargetChain,
          targetTxHash: hash,
          targetBlockNumber: 400,
          gatewayActivityNonce: 9n,
        });
        expect(visible.value?.isComplete).toBe(true);
      });
      expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();
      expect(sent).toHaveLength(1);
    } finally {
      tracker.shutdown();
      restored?.shutdown();
      clock.mockRestore();
      warn.mockRestore();
      await transactions.shutdown();
      await db.close();
    }
  });

  it('preserves pending transfers while migrating the returned-funds status', async () => {
    const { db, migrateToLatest } = await createTestDbAtMigration(45);
    try {
      await db.execute(
        `INSERT INTO CrosschainOutboundTransfers (
        id, transferId, destinationChain, token, amount, argonSourceAddress, destinationAddress,
        status, targetTxHash, mintingAuthorizedArgonBlockNumber, finalizeProofJson,
        failureReason, isFailureAcknowledged, progressJson
      ) VALUES (?, ?, 'Ethereum', 'ARGN', '100', ?, ?, 'TransferSubmittedToTargetChain', ?, 10, ?, ?, 1, ?)`,
        [
          'pending-upgrade',
          `0x${'17'.repeat(32)}`,
          'synthetic-argon-account',
          `0x${'18'.repeat(20)}`,
          `0x${'19'.repeat(32)}`,
          JsonExt.stringify({ authorizations: [] }),
          'Synthetic failed attempt',
          JsonExt.stringify(createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES)),
        ],
      );
      const before = await db.crosschainOutboundTransfersTable.get('pending-upgrade');
      await migrateToLatest();
      expect(await db.crosschainOutboundTransfersTable.get('pending-upgrade')).toEqual(before);
      const returned = await db.crosschainOutboundTransfersTable.patch('pending-upgrade', {
        status: CrosschainOutboundTransferStatus.TransferReturnedToArgon,
      });
      expect(returned?.status).toBe(CrosschainOutboundTransferStatus.TransferReturnedToArgon);
      expect(returned?.isFailureAcknowledged).toBe(true);
      expect(returned?.targetTxHash).toBe(before?.targetTxHash);
    } finally {
      await db.close();
    }
  });

  it.each(['TransferOutCanceled', 'TransferOutFinalized'] as const)(
    'tracks acknowledged pending funds through restart until native %s evidence arrives',
    async settlement => {
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
      const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');
      const gatewayAddress = `0x${'71'.repeat(20)}` as const;
      const token = `0x${'72'.repeat(20)}` as const;
      const txHash = `0x${'73'.repeat(32)}` as const;
      const transferId = `0x${'74'.repeat(32)}`;
      const id = 'acknowledged-ethereum-failure';
      await db.crosschainOutboundTransfersTable.upsert({
        id,
        transferId,
        destinationChain: 'Ethereum',
        token: MoveToken.ARGN,
        amount: 100n,
        argonSourceAddress: walletKeys.defaultArgonAddress,
        destinationAddress: walletKeys.coreEthereumAddress,
        status: CrosschainOutboundTransferStatus.TransferSubmittedToTargetChain,
        targetTxHash: txHash,
        mintingAuthorizedArgonBlockNumber: 10,
        mintingAuthorizedArgonBlockHash: `0x${'10'.repeat(32)}`,
        progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
      });
      const publicClient = {
        getBlockNumber: async () => 50n,
        getTransactionReceipt: async () => ({
          status: 'reverted',
          transactionHash: txHash,
          blockNumber: 40n,
          blockHash: `0x${'75'.repeat(32)}`,
        }),
      };
      Object.defineProperty(ethereumClient, 'publicClient', { configurable: true, value: publicClient });
      Object.assign(ethereumClient, {
        loadChainConfig: async () => ({ chainId: 1, gatewayAddress, argonTokenAddress: token }),
        createExecutionClient: async () => ({ publicClient }),
      });
      vi.spyOn(ethereumClient, 'getTransactionFinalityBlocks').mockReturnValue(2);
      let settlementObserved = false;
      let eventsAvailable = false;
      const getApi = async (header: { blockNumber: number }) => ({
        query: {
          crosschainTransfer: {
            transferOutById: async () => {
              if (settlementObserved && header.blockNumber >= 15) return;
              return { state: { type: 'Ready' } };
            },
          },
        },
      });
      const firstWatch = createBlockWatch({ initialHeader: { blockNumber: 12, blockHash: '0x12' }, getApi });
      getMainchainClientMock.mockResolvedValue({});
      const transactions = new TransactionTracker(Promise.resolve(db), firstWatch.instance as any);
      const tracker = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        transactions,
        firstWatch.instance as any,
        walletKeys,
        () => new AccountSecurityBatch(async () => {}),
        ethereumClient,
      );
      tracker.data = reactive(tracker.data);
      let restored: EthereumOutboundTransferTracker | undefined;
      let restoredTransactions: TransactionTracker | undefined;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await tracker.load();
        await vi.waitFor(() => expect(tracker.getTransfer(id)?.transferState.needsAttention).toBe(true));
        await tracker.dismissFailedTransfer(id);
        expect(tracker.getTransfer(id)?.transferState.hasPersistedTransfer).toBe(true);
        expect(isCrosschainTransferVisible(tracker.getTransfer(id)?.transferState)).toBe(false);
        expect((await db.crosschainOutboundTransfersTable.get(id))?.isFailureAcknowledged).toBe(true);
        tracker.shutdown();
        await transactions.shutdown();

        const restoredWatch = createBlockWatch({ initialHeader: { blockNumber: 14, blockHash: '0x14' }, getApi });
        Object.assign(restoredWatch.instance, {
          getHeader: async (blockNumber: number) => ({
            blockNumber,
            blockHash: `0x${blockNumber}`,
            blockTime: Date.now(),
          }),
          getEventsWithSpec: async ({ blockNumber }: typeof restoredWatch.instance.finalizedBlockHeader) => {
            if (!eventsAvailable) throw new Error('temporary settlement event RPC failure');
            if (blockNumber !== 15) return { events: [] };
            return {
              events: [
                {
                  event: {
                    section: 'crosschainTransfer',
                    method: settlement,
                    data: {
                      sourceChain: { type: 'Ethereum' },
                      transferId,
                    },
                  },
                },
              ],
            };
          },
        });
        restoredTransactions = new TransactionTracker(Promise.resolve(db), restoredWatch.instance as any);
        restored = new EthereumOutboundTransferTracker(
          Promise.resolve(db),
          restoredTransactions,
          restoredWatch.instance as any,
          walletKeys,
          () => new AccountSecurityBatch(async () => {}),
          ethereumClient,
        );
        restored.data = reactive(restored.data);
        const visible = computed(() => restored?.getTransfer(id)?.transferState);
        await restored.load();
        expect(visible.value?.hasPersistedTransfer).toBe(true);
        expect(isCrosschainTransferVisible(visible.value)).toBe(false);

        settlementObserved = true;
        restoredWatch.emitFinalized({ blockNumber: 30, blockHash: '0x30' });
        await vi.waitFor(() =>
          expect(warn).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
              message: 'temporary settlement event RPC failure',
            }),
          ),
        );
        expect(visible.value?.amount).toBe(100n);
        expect(visible.value?.hasPersistedTransfer).toBe(true);
        expect((await db.crosschainOutboundTransfersTable.get(id))?.isFailureAcknowledged).toBe(true);

        eventsAvailable = true;
        restoredWatch.emitFinalized({ blockNumber: 31, blockHash: '0x31' });
        await vi.waitFor(async () => {
          expect(visible.value?.isComplete).toBe(true);
          expect(visible.value?.hasPersistedTransfer).toBe(false);
          expect(await db.crosschainOutboundTransfersTable.get(id)).toMatchObject({
            status:
              settlement === 'TransferOutCanceled'
                ? 'TransferReturnedToArgon'
                : CrosschainOutboundTransferStatus.TransferFinalizedOnTargetChain,
          });
        });
      } finally {
        tracker.shutdown();
        restored?.shutdown();
        warn.mockRestore();
        await transactions.shutdown();
        await restoredTransactions?.shutdown();
        await db.close();
      }
    },
  );

  it.each(['success', 'reverted'] as const)(
    'advances a sibling and observes Ethereum %s after Argon callbacks stop',
    async outcome => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
      const id = 'unconfirmed-ethereum';
      const txHash = `0x${'81'.repeat(32)}` as const;
      const transferId = `0x${'82'.repeat(32)}` as const;
      const gatewayAddress = `0x${'83'.repeat(20)}` as const;
      const token = `0x${'84'.repeat(20)}` as const;

      const nativeRequest = await db.transactionsTable.insert({
        extrinsicHash: `0x${'91'.repeat(32)}`,
        extrinsicMethodJson: {},
        extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
        metadataJson: {
          actionType: 'transferOutToEthereum',
          localTransferId: 'awaiting-authorization',
          moveToken: MoveToken.ARGN,
          amount: 100n,
          sourceWalletType: WalletType.argon,
          destinationAddress: walletKeys.coreEthereumAddress,
        },
        accountAddress: walletKeys.defaultArgonAddress,
        submittedAtBlockHeight: 1,
        submittedAtTime: new Date('2025-12-31T00:00:00Z'),
        txNonce: 0,
      });
      await db.transactionsTable.markFinalized(nativeRequest, {
        blockNumber: 2,
        blockTime: new Date('2025-12-31T00:00:00Z'),
      });

      for (const record of [
        {
          id,
          transferId,
          finalizeRequestJson: {
            argonAccountId: `0x${'22'.repeat(32)}` as const,
            argonTransferNonce: 1n,
            chainId: 1n,
            microgonsPerArgonot: 3n,
            recipient: getAddress(walletKeys.coreEthereumAddress),
            validUntilBlock: 500n,
            token,
            amount: 100n,
            mintingAuthorityTip: 1n,
          },
          finalizeProofJson: {
            authorizations: [
              { microgonCollateral: 100n, micronotCollateral: 0n, signature: `0x${'00'.repeat(64)}1c` as const },
            ],
          },
          status: CrosschainOutboundTransferStatus.TransferSubmittedToTargetChain,
          targetTxHash: txHash,
          createdAt: new Date('2025-12-30T00:00:00Z'),
        },
        {
          id: 'awaiting-authorization',
          argonRequestTransactionId: nativeRequest.id,
          transferId: `0x${'93'.repeat(32)}`,
          status: CrosschainOutboundTransferStatus.RequestFinalizedOnArgon,
          createdAt: new Date('2025-12-31T00:00:00Z'),
        },
      ]) {
        await db.crosschainOutboundTransfersTable.upsert({
          ...record,
          destinationChain: 'Ethereum',
          token: MoveToken.ARGN,
          amount: 100n,
          argonSourceAddress: walletKeys.defaultArgonAddress,
          destinationAddress: walletKeys.coreEthereumAddress,
          progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
        });
      }
      const event = EvmContracts.mintingGatewayAbi.find(
        item => item.type === 'event' && item.name === 'TransferOutOfArgonFinalized',
      )!;
      const topics = encodeEventTopics({
        abi: EvmContracts.mintingGatewayAbi,
        eventName: 'TransferOutOfArgonFinalized',
      });
      const data = encodeAbiParameters(event.inputs, [
        transferId,
        token,
        100n,
        [],
        {
          gatewayActivityNonce: 7n,
          argonApprovalsNonce: 8n,
          argonCirculation: 100n,
          argonotCirculation: 0n,
        },
      ]);
      let hasReceipt = false;
      let receiptError: Error | undefined;
      let receiptStatus: 'success' | 'reverted' = 'success';
      let receiptBlock = 42n;
      let receiptBlockHash: Hex = `0x${'86'.repeat(32)}`;
      let executionHead = 43n;
      const receipt = vi.fn(async () => {
        if (receiptError) throw receiptError;
        if (!hasReceipt) throw new TransactionReceiptNotFoundError({ hash: txHash });
        return {
          status: receiptStatus,
          transactionHash: txHash,
          blockNumber: receiptBlock,
          blockHash: receiptBlockHash,
          logs: receiptStatus === 'success' ? [{ address: gatewayAddress, data, topics }] : [],
        };
      });
      const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');
      const ethereumExecution = {
        chain: { id: 1 },
        publicClient: {
          getTransactionReceipt: receipt,
          waitForTransactionReceipt: receipt,
          getBlockNumber: async () => executionHead,
          getTransactionCount: async () => 0,
          estimateFeesPerGas: async () => ({ gasPrice: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
          estimateGas: async () => {
            throw new Error('temporary gas RPC failure');
          },
        },
      };
      Object.defineProperty(ethereumClient, 'publicClient', {
        configurable: true,
        value: ethereumExecution.publicClient,
      });
      Object.assign(ethereumClient, {
        loadChainConfig: async () => ({ chainId: 1, gatewayAddress }),
        createExecutionClient: async () => ethereumExecution,
      });
      vi.spyOn(ethereumClient, 'getTransactionFinalityBlocks').mockReturnValue(2);
      vi.spyOn(ethereumClient, 'getTransactionFinalityPollMs').mockReturnValue(1_000);
      let nativeLookupError: Error | undefined;
      const blockWatch = createBlockWatch({
        initialHeader: { blockNumber: 10, blockHash: '0xwaiting' },
        getApi: async header => ({
          query: {
            crosschainTransfer: {
              transferOutById: async (queriedId: string) => {
                if (queriedId === transferId) return { state: { type: 'Ready' } };
                if (nativeLookupError) throw nativeLookupError;
                if (header.blockNumber < 2) return;
                if (header.blockNumber >= 13) return;
                if (header.blockNumber < 12) {
                  return {
                    state: { type: 'Started' },
                    amount: 100n,
                    totalAttachedCollateral: BigInt(header.blockNumber - 10) * 50n,
                  };
                }
                return {
                  state: { type: 'Ready' },
                  asset: { type: 'Argon' },
                  amount: 100n,
                  mintingAuthorityTip: 1n,
                  argonAccountId: walletKeys.defaultArgonAddress,
                  argonTransferNonce: 2n,
                  microgonsPerArgonot: 3n,
                  destinationAccount: walletKeys.coreEthereumAddress,
                  validUntilEthereumBlock: 500n,
                  mintingAuthorityCollateralBySigner: {
                    syntheticSigner: {
                      microgonCollateral: 100n,
                      micronotCollateral: 0n,
                      signature: `0x${'00'.repeat(64)}1c`,
                    },
                  },
                };
              },
              chainConfigBySourceChain: async () => ({
                type: 'Evm',
                value: { chainId: 1n, argonToken: token, argonotToken: `0x${'55'.repeat(20)}` },
              }),
            },
          },
        }),
      });
      Object.assign(blockWatch.instance, {
        getHeader: async (blockNumber: number) => ({
          blockNumber,
          blockHash: `0x${blockNumber}`,
          blockTime: Date.now(),
        }),
        getEventsWithSpec: async () => ({
          events: [
            {
              event: {
                section: 'crosschainTransfer',
                method: 'TransferOutCanceled',
                data: { sourceChain: { type: 'Ethereum' }, transferId: `0x${'93'.repeat(32)}` },
              },
            },
          ],
        }),
      });
      getMainchainClientMock.mockResolvedValue({});
      const transactions = new TransactionTracker(Promise.resolve(db), blockWatch.instance as any);
      const tracker = new EthereumOutboundTransferTracker(
        Promise.resolve(db),
        transactions,
        blockWatch.instance as any,
        walletKeys,
        () => new AccountSecurityBatch(async () => {}),
        ethereumClient,
      );
      tracker.data = reactive(tracker.data);
      const visible = computed(() => tracker.getTransfer(id)?.transferState);
      const authorizationState = computed(() => tracker.getTransfer('awaiting-authorization')?.transferState);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await tracker.load();
        await vi.waitFor(() => expect(isCrosschainTransferActive(visible.value)).toBe(true));
        await vi.advanceTimersByTimeAsync(0);
        expect(tracker.getTransfer('awaiting-authorization')?.transferState.progress.steps[1].approvalPercent).toBe(0);
        expect(isCrosschainTransferActive(visible.value)).toBe(true);
        hasReceipt = true;
        blockWatch.emitFinalized({ blockNumber: 11, blockHash: '0xpartially-authorized' });
        await vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => {
          expect(tracker.getTransfer('awaiting-authorization')?.transferState.progress.steps[1].approvalPercent).toBe(
            50,
          );
          expect(visible.value?.progress.steps[2]).toMatchObject({
            progressPct: 50,
            confirmations: 1,
            expectedConfirmations: 2,
          });
        });
        expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();
        expect(isCrosschainTransferActive(visible.value)).toBe(true);
        const partialProgress = visible.value!.progress;

        receiptError = new Error('temporary Ethereum receipt RPC failure');
        blockWatch.emitFinalized({ blockNumber: 12, blockHash: '0xauthorized' });
        await vi.waitFor(async () => {
          expect(await db.crosschainOutboundTransfersTable.get('awaiting-authorization')).toMatchObject({
            status: CrosschainOutboundTransferStatus.MintingAuthorized,
            mintingAuthorizedMicrogons: 100n,
            mintingAuthorizedArgonBlockNumber: 12,
          });
          expect(tracker.getTransfer('awaiting-authorization')?.transferState.progress.steps[1].progressPct).toBe(100);
        });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(warn).toHaveBeenCalledWith(expect.any(String), receiptError);
        expect(visible.value!.progress).toEqual(partialProgress);
        expect(visible.value!.error).toBe('');
        expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();

        // A lagging node's pre-request snapshot cannot invalidate the newer saved authorization.
        blockWatch.emitFinalized({ blockNumber: 1, blockHash: '0xlagging-native-node' });
        await vi.advanceTimersByTimeAsync(1_000);
        const savedAuthorization = await db.crosschainOutboundTransfersTable.get('awaiting-authorization');
        expect(savedAuthorization?.failureReason).toBeUndefined();
        expect(savedAuthorization?.mintingAuthorizedArgonBlockNumber).toBe(12);
        expect(isCrosschainTransferActive(authorizationState.value)).toBe(true);

        // The unsigned sibling keeps its saved proof through an outage, then exits when Argon expires it.
        nativeLookupError = new Error('temporary Argon state RPC failure');
        blockWatch.emitFinalized({ blockNumber: 13, blockHash: '0xnative-rpc-delay' });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(
          (await db.crosschainOutboundTransfersTable.get('awaiting-authorization'))?.failureReason,
        ).toBeUndefined();
        expect(isCrosschainTransferActive(authorizationState.value)).toBe(true);
        expect(authorizationState.value?.amount).toBe(100n);

        nativeLookupError = undefined;
        blockWatch.emitFinalized({ blockNumber: 14, blockHash: '0xexpired-native-request' });
        await vi.waitFor(async () => {
          const expired = await db.crosschainOutboundTransfersTable.get('awaiting-authorization');
          expect(isCrosschainTransferActive(authorizationState.value)).toBe(false);
          expect(expired?.status).toBe(CrosschainOutboundTransferStatus.TransferReturnedToArgon);
          expect(expired?.failureReason).toBeUndefined();
          expect(expired?.targetTxHash).toBeUndefined();
          expect(expired?.mintingAuthorizedMicrogons).toBe(100n);
          expect(authorizationState.value?.needsAttention).toBe(false);
          expect(authorizationState.value?.isComplete).toBe(true);
          expect(authorizationState.value?.amount).toBe(100n);
        });

        receiptError = undefined;
        receiptStatus = 'reverted';
        receiptBlockHash = `0x${'87'.repeat(32)}`;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(isCrosschainTransferActive(visible.value)).toBe(true);
        expect((await db.crosschainOutboundTransfersTable.get(id))?.failureReason).toBeUndefined();

        if (outcome === 'success') {
          receiptStatus = 'success';
          receiptBlock = 43n;
          receiptBlockHash = `0x${'88'.repeat(32)}`;
          executionHead = 44n;
          await vi.advanceTimersByTimeAsync(1_000);
          expect(isCrosschainTransferActive(visible.value)).toBe(true);
          expect((await db.crosschainOutboundTransfersTable.get(id))?.targetBlockNumber).toBeUndefined();
        }
        executionHead = receiptBlock + 2n;
        await vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(async () => {
          const record = await db.crosschainOutboundTransfersTable.get(id);
          if (outcome === 'success') {
            expect(record?.status).toBe(CrosschainOutboundTransferStatus.TransferFinalizedOnTargetChain);
            expect(record?.gatewayActivityNonce).toBe(7n);
            expect(record?.targetBlockNumber).toBe(43);
            expect(visible.value?.isComplete).toBe(true);
          } else {
            expect(record?.failureReason).toContain('reverted');
            expect(visible.value?.needsAttention).toBe(true);
          }
          expect(isCrosschainTransferActive(visible.value)).toBe(false);
          expect(visible.value?.amount).toBe(100n);
        });
        expect(blockWatch.instance.finalizedBlockHeader.blockNumber).toBe(14);
        const receiptReads = receipt.mock.calls.length;
        await vi.advanceTimersByTimeAsync(5_000);
        if (outcome === 'success') expect(receipt).toHaveBeenCalledTimes(receiptReads);
        else expect(receipt.mock.calls.length).toBeGreaterThan(receiptReads);
      } finally {
        warn.mockRestore();
        tracker.shutdown();
        await transactions.shutdown();
        await db.close();
        vi.useRealTimers();
      }
    },
  );

  it.each(['succeeded', 'expired without inclusion', 'nonce was reused'] as const)(
    'reconciles a dismissed Argon request after restart when it $0',
    async outcome => {
      getMainchainClientMock.mockResolvedValue(createMainchainClient());
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys(TEST_MNEMONIC);
      const transferId = 'outbound-unconfirmed-request';
      const metadata: ICrosschainTransferOutMetadata = {
        actionType: 'transferOutToEthereum',
        localTransferId: transferId,
        moveToken: MoveToken.ARGN,
        amount: 100n,
        sourceWalletType: WalletType.argon,
        destinationAddress: walletKeys.coreEthereumAddress,
        mortalityBlocks: 64,
      };
      const transaction = await db.transactionsTable.insert({
        extrinsicHash: `0x${'ab'.repeat(32)}`,
        extrinsicMethodJson: {},
        extrinsicType: ExtrinsicType.CrosschainTransferTransferOut,
        metadataJson: metadata,
        accountAddress: walletKeys.defaultArgonAddress,
        submittedAtBlockHeight: 1,
        submittedAtTime: new Date(),
        txNonce: 0,
      });
      await db.transactionsTable.recordSubmissionError(transaction, new Error('RPC connection lost'));
      await db.crosschainOutboundTransfersTable.recordRequestSubmittedToArgon({
        id: transferId,
        destinationChain: 'Ethereum',
        token: MoveToken.ARGN,
        amount: 100n,
        argonSourceAddress: walletKeys.defaultArgonAddress,
        destinationAddress: walletKeys.coreEthereumAddress,
        argonRequestTransactionId: transaction.id,
        progressJson: createCrosschainTransferProgress(OUTBOUND_TRANSFER_STEP_TITLES),
      });
      await db.crosschainOutboundTransfersTable.recordFailed({ id: transferId, failureReason: 'RPC connection lost' });

      const initialHeader = { blockNumber: 1, blockHash: '0xhead' };
      let finalizedNonce = 0;
      const getApi = async () => ({ query: { system: { account: async () => ({ nonce: finalizedNonce }) } } });
      const findTransaction = vi.spyOn(TransactionEvents, 'findByExtrinsicHash').mockResolvedValue(undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const firstBlockWatch = createBlockWatch({ initialHeader, getApi });
      const transactions = new TransactionTracker(Promise.resolve(db), firstBlockWatch.instance as any);
      let restoredTransactionTracker: TransactionTracker | undefined;
      try {
        const tracker = new EthereumOutboundTransferTracker(
          Promise.resolve(db),
          transactions,
          firstBlockWatch.instance as any,
          walletKeys,
          () => new AccountSecurityBatch(async () => {}),
          undefined,
        );
        await tracker.load();
        await vi.waitFor(() =>
          expect(tracker.getLatestTransfer(MoveToken.ARGN)?.transferState.needsAttention).toBe(true),
        );
        expect(
          tracker.getPendingAmount(walletKeys.defaultArgonAddress, walletKeys.coreEthereumAddress, MoveToken.ARGN),
        ).toBe(100n);

        await tracker.dismissFailedTransfer(transferId);
        expect(tracker.getLatestTransfer(MoveToken.ARGN)).toBeUndefined();
        expect(
          tracker.getPendingAmount(walletKeys.defaultArgonAddress, walletKeys.coreEthereumAddress, MoveToken.ARGN),
        ).toBe(100n);

        tracker.shutdown();
        await transactions.shutdown();
        const restoredBlockWatch = createBlockWatch({ initialHeader, getApi });
        restoredTransactionTracker = new TransactionTracker(Promise.resolve(db), restoredBlockWatch.instance as any);
        const restored = new EthereumOutboundTransferTracker(
          Promise.resolve(db),
          restoredTransactionTracker,
          restoredBlockWatch.instance as any,
          walletKeys,
          () => new AccountSecurityBatch(async () => {}),
          undefined,
        );
        restored.data = reactive(restored.data);
        const visibleTransferState = computed(() => restored.getTransferStateForToken(MoveToken.ARGN));
        const reservation = computed(() =>
          restored.getPendingAmount(walletKeys.defaultArgonAddress, walletKeys.coreEthereumAddress, MoveToken.ARGN),
        );
        await restored.load();
        expect(restored.getLatestTransfer(MoveToken.ARGN)).toBeUndefined();
        expect(reservation.value).toBe(100n);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(restoredTransactionTracker.data.txInfos[0].hasFailedPostProcessing).toBe(false);

        const lookupError = new Error('RPC unavailable');
        findTransaction.mockRejectedValue(lookupError);
        restoredBlockWatch.emitFinalized({ blockNumber: 2, blockHash: '0xretry' });
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.any(String), lookupError));
        expect((await db.crosschainOutboundTransfersTable.get(transferId))?.isFailureAcknowledged).toBe(true);
        expect(restored.getLatestTransfer(MoveToken.ARGN)).toBeUndefined();
        expect(reservation.value).toBe(100n);

        if (outcome === 'succeeded') {
          findTransaction.mockResolvedValue({
            blockNumber: 10,
            blockHash: `0x${'ab'.repeat(32)}`,
            blockTime: Date.now(),
            fee: 1n,
            tip: 0n,
            extrinsicIndex: 5,
            extrinsicEvents: [
              {
                section: 'crosschainTransfer',
                method: 'TransferOutStarted',
                data: {
                  destinationChain: { type: 'Ethereum' },
                  transferId: `0x${'77'.repeat(32)}`,
                  accountId: walletKeys.defaultArgonAddress,
                  asset: { type: 'Argon' },
                  amount: 100n,
                  mintingAuthorityTip: 0n,
                },
              },
            ] satisfies HistoricalEvent[],
          });
        } else {
          findTransaction.mockResolvedValue(undefined);
          restoredBlockWatch.emitFinalized({ blockNumber: 62, blockHash: '0xearly-timeout' });
          expect(reservation.value).toBe(100n);
          const expiredLookupError = new Error('RPC unavailable after timeout');
          findTransaction.mockRejectedValue(expiredLookupError);
          restoredBlockWatch.emitFinalized({ blockNumber: 66, blockHash: '0xmaturity' });
          await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.any(String), expiredLookupError));
          expect(reservation.value).toBe(100n);
        }
        if (outcome !== 'succeeded') findTransaction.mockResolvedValue(undefined);
        if (outcome === 'nonce was reused') finalizedNonce = 1;
        restoredBlockWatch.emitFinalized({
          blockNumber: outcome === 'succeeded' ? 10 : 67,
          blockHash: '0xtransfer-block',
        });
        await vi.waitFor(async () => {
          const journal = (await db.transactionsTable.fetchAll())[0];
          if (outcome === 'succeeded') expect(journal.status).toBe(TransactionStatus.Finalized);
          if (outcome === 'expired without inclusion')
            expect(journal.status).toBe(TransactionStatus.TimedOutWaitingForBlock);
          if (outcome === 'nonce was reused') {
            expect(journal.status).toBe(TransactionStatus.Error);
            expect(journal.isFinalized).toBe(false);
            expect(restoredTransactionTracker!.data.txInfos[0].txResult.submissionError?.message).toContain(
              'nonce was already used',
            );
          }
          expect((await db.crosschainOutboundTransfersTable.get(transferId))?.status).toBe(
            outcome === 'succeeded'
              ? CrosschainOutboundTransferStatus.RequestFinalizedOnArgon
              : CrosschainOutboundTransferStatus.RequestSubmittedToArgon,
          );
          expect(reservation.value).toBe(0n);
        });

        if (outcome === 'succeeded') {
          expect(restored.getLatestTransfer(MoveToken.ARGN)?.id).toBe(transferId);
          expect(isCrosschainTransferActive(visibleTransferState.value)).toBe(true);
          expect(visibleTransferState.value.progress.currentStepLabel).toBe(
            'Step 2 of 3: Waiting for Minting Authorization',
          );
          expect(visibleTransferState.value.error).toBe('');
        } else {
          expect(restored.getLatestTransfer(MoveToken.ARGN)).toBeUndefined();
          expect(restored.hasSignerDependentTransfer(walletKeys.coreEthereumAddress)).toBe(false);
          restoredBlockWatch.emitFinalized({ blockNumber: 68, blockHash: '0xafter-absence' });
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(restoredTransactionTracker.data.txInfos[0].hasFailedPostProcessing).toBe(false);
        }
      } finally {
        warn.mockRestore();
        findTransaction.mockRestore();
        await transactions.shutdown();
        await restoredTransactionTracker?.shutdown();
        await db.close();
      }
    },
  );
});

function createMainchainClient() {
  const now = BigInt(Date.now());

  return {
    rpc: { author: { pendingExtrinsics: vi.fn(async () => []) } },
    query: {
      ethereumVerifier: {
        latestExecutionHeaderAnchorBlockHash: vi.fn(async () => `0x${'aa'.repeat(32)}`),
        executionHeaderAnchors: vi.fn(async () => ({ timestampMillis: now })),
      },
    },
    consts: {
      crosschainTransfer: {
        maxVerifiedExecutionBlockAgeTicks: 60n,
      },
    },
  };
}

function createBlockWatch(args: {
  initialHeader: { blockNumber: number; blockHash: string };
  getApi: (header: { blockNumber: number; blockHash: string }) => Promise<unknown>;
}) {
  const events = new EventEmitter();
  const instance = {
    finalizedBlockHeader: { ...args.initialHeader, blockTime: Date.now() },
    bestBlockHeader: {
      ...args.initialHeader,
      blockTime: Date.now(),
    },
    start: vi.fn(async () => {}),
    getApi: vi.fn(args.getApi),
    events: {
      on: (eventName: string, handler: (headers: Array<{ blockNumber: number; blockHash: string }>) => void) => {
        events.on(eventName, handler);
        return () => events.off(eventName, handler);
      },
    },
  };

  return {
    instance,
    emitBest() {
      events.emit('best-blocks', [instance.bestBlockHeader]);
    },
    emitFinalized(header: { blockNumber: number; blockHash: string }) {
      instance.finalizedBlockHeader = { ...header, blockTime: Date.now() };
      instance.bestBlockHeader = {
        ...header,
        blockTime: Date.now(),
      };
      events.emit('finalized', [header]);
    },
  };
}

function readyNativeTransfer(
  request: IEthereumFinalizeTransferOutOfArgonArgs['request'],
  proof: IEthereumFinalizeTransferOutOfArgonArgs['proof'],
) {
  return {
    transferOutById: async () => ({
      state: { type: 'Ready' },
      asset: { type: 'Argon' },
      amount: request.amount,
      mintingAuthorityTip: request.mintingAuthorityTip,
      argonAccountId: request.argonAccountId,
      argonTransferNonce: request.argonTransferNonce,
      microgonsPerArgonot: request.microgonsPerArgonot,
      destinationAccount: request.recipient,
      validUntilEthereumBlock: request.validUntilBlock,
      mintingAuthorityCollateralBySigner: Object.fromEntries(
        proof.authorizations.map((authorization, index) => [String(index), authorization]),
      ),
    }),
    chainConfigBySourceChain: async () => ({
      type: 'Evm',
      value: { chainId: request.chainId, argonToken: request.token, argonotToken: `0x${'55'.repeat(20)}` },
    }),
  };
}
