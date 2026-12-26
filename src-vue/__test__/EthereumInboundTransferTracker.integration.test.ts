import { createDeferred, MoveToken } from '@argonprotocol/apps-core';
import { nanoid } from 'nanoid';
import { computed, reactive } from 'vue';
import { TypeRegistry } from '@polkadot/types';
import { EvmContracts } from '@argonprotocol/mainchain';
import {
  decodeFunctionData,
  keccak256,
  parseTransaction,
  recoverTypedDataAddress,
  serializeSignature,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Hex,
} from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from './helpers/db.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import {
  createCrosschainTransferProgress,
  INBOUND_TRANSFER_STEP_TITLES,
  setInboundArgonStepProgress,
  setInboundRelayStepProgress,
} from '../lib/CrosschainTransferProgress.ts';
import { EthereumInboundTransferTracker } from '../lib/EthereumInboundTransferTracker.ts';
import {
  EthereumTransactionRevertedError,
  EthereumClient,
  type IEthereumTransactionProgress,
} from '../lib/EthereumClient.ts';
import {
  CrosschainInboundTransferStatus,
  type ICrosschainInboundTransferRecord,
} from '../lib/db/CrosschainInboundTransfersTable.ts';
import type { TransactionTracker } from '../lib/TransactionTracker.ts';
import { WalletType } from '../lib/Wallet.ts';
import { convertEthereumTokenBaseUnitsToRuntimeAmount, WalletForEthereum } from '../lib/WalletForEthereum.ts';
import {
  getCrosschainTransferProgressView,
  isCrosschainTransferUnresolved,
} from '../wallets/components/crosschainTransferView.ts';

type IWaitForTransactionFinalityArgs = Parameters<EthereumClient['waitForTransactionFinality']>[0];

const { getEthereumGatewayPauseReasonMock, getMainchainClientMock } = vi.hoisted(() => ({
  getEthereumGatewayPauseReasonMock: vi.fn(),
  getMainchainClientMock: vi.fn(),
}));

vi.mock('../stores/mainchain.ts', () => ({
  getEthereumGatewayPauseReason: getEthereumGatewayPauseReasonMock,
  getMainchainClient: getMainchainClientMock,
}));

describe('EthereumInboundTransferTracker integration', { tags: ['no-argon-network'] }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getEthereumGatewayPauseReasonMock.mockResolvedValue(undefined);
  });

  it('dismisses a saved failure during interrupted restoration and keeps it dismissed on retry', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const failed = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
      id: 'interrupted-restoration',
      token: MoveToken.ARGN,
      argonDestinationAddress: walletKeys.defaultArgonAddress,
      sourceTxHash: `0x${'a1'.repeat(32)}`,
      status: CrosschainInboundTransferStatus.SourceSubmitted,
    });
    await db.crosschainInboundTransfersTable.recordFailed({
      id: failed.id,
      failureReason: 'Ethereum transaction reverted.',
    });
    const mainchainClient = createMainchainClient({ getProvenNonce: () => 0n });
    const blockWatch = createBlockWatch(mainchainClient);
    const startup = createDeferred<void>();
    vi.spyOn(blockWatch, 'start').mockImplementationOnce(async () => {
      await startup.promise;
      throw new Error('temporary inbound RPC failure');
    });
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      blockWatch,
      walletKeys,
      undefined,
      undefined,
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
    );

    tracker.data = reactive(tracker.data);
    const failures = computed(() =>
      Object.values(tracker.data.recordsById).filter(record => !record.isFailureAcknowledged),
    );
    const loading = tracker.load();
    const rejected = expect(loading).rejects.toThrow('temporary inbound RPC failure');
    const dismissing = tracker.dismissFailedTransfer(failed.id);
    startup.resolve();
    await rejected;
    await dismissing;
    expect((await db.crosschainInboundTransfersTable.get(failed.id))?.isFailureAcknowledged).toBe(true);
    expect(failures.value).toEqual([]);
    await expect(tracker.load()).resolves.toBeUndefined();
    expect(failures.value).toEqual([]);
    expect(tracker.getTransfer(failed.id)).toBeUndefined();
    await db.close();
  });

  it('persists a confirmed transfer and silently nudges the upstream server until Argon catches up', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    let provenNonce = 6n;
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => provenNonce,
    });

    const upstreamCatchUp = vi.fn(async () => {
      provenNonce = 7n;
      return { outcome: 'Noop' as const, throughGatewayActivityNonce: 7n };
    });
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      createEthereumClient({
        sourceAddress: walletKeys.coreEthereumAddress,
        destinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'11'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'22'.repeat(32)}`,
        sourceLogIndex: 7,
        gatewayActivityNonce: 7n,
      }),
      undefined,
      {
        resolveOperatorHost: async () => 'https://upstream.example',
        requestEthereumGatewayCatchUp: upstreamCatchUp,
      },
    );

    const activeTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN as MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet: new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true),
    });
    expect(activeTransfer?.transferState.amount).toBe(convertEthereumTokenBaseUnitsToRuntimeAmount(5_000_000_000_000n));

    await vi.waitFor(() => {
      expect(upstreamCatchUp).toHaveBeenCalledWith({
        sourceChain: 'Ethereum',
        throughGatewayActivityNonce: 7n,
      });
    });

    await vi.waitFor(async () => {
      const persisted = await db.crosschainInboundTransfersTable.get(activeTransfer!.id);
      expect(persisted).toMatchObject({
        id: activeTransfer!.id,
        sourceChain: 'Ethereum',
        argonDestinationAddress: walletKeys.defaultArgonAddress,
        gatewayActivityNonce: 7n,
        status: CrosschainInboundTransferStatus.ArgonFinalized,
      });
    });

    expect(activeTransfer?.transferState.progress.overallProgressPct).toBe(100);
    expect(activeTransfer?.transferState.isSubmitting).toBe(false);
  });

  it('nudges the local server relayer when the operator server is available', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    let provenNonce = 6n;
    const requestEthereumGatewayCatchUp = vi.fn(async () => {
      provenNonce = 7n;
      return {
        outcome: 'Submitted' as const,
        estimatedFee: 5n,
        delegateAddress: '5Delegate',
        argonTxHash: '0x1',
        extrinsicMethodJson: { section: 'crosschainTransfer', method: 'proveGatewayActivity' },
        txNonce: 1,
        txSubmittedAtBlockHeight: 10,
        txSubmittedAtTime: new Date('2026-05-19T12:00:00.000Z'),
      };
    });
    const upstreamCatchUp = vi.fn(async () => ({ outcome: 'Noop' as const, throughGatewayActivityNonce: 7n }));
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => provenNonce,
    });

    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      createEthereumClient({
        sourceAddress: walletKeys.coreEthereumAddress,
        destinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'33'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'44'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
      }),
      {
        getEthereumRelayStatus: vi.fn(async () => ({ isReady: true })),
        requestEthereumGatewayCatchUp,
      },
      {
        resolveOperatorHost: async () => 'https://upstream.example',
        requestEthereumGatewayCatchUp: upstreamCatchUp,
      },
    );

    const activeTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN as MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet: new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true),
    });

    await vi.waitFor(() => {
      expect(requestEthereumGatewayCatchUp).toHaveBeenCalledWith({
        sourceChain: 'Ethereum',
        throughGatewayActivityNonce: 7n,
      });
      expect(upstreamCatchUp).toHaveBeenCalledWith({
        sourceChain: 'Ethereum',
        throughGatewayActivityNonce: 7n,
      });
    });

    await vi.waitFor(async () => {
      const persisted = await db.crosschainInboundTransfersTable.get(activeTransfer!.id);
      expect(persisted?.status).toBe(CrosschainInboundTransferStatus.ArgonFinalized);
      expect(tracker.data.recordsById[activeTransfer!.id]).toMatchObject({
        status: CrosschainInboundTransferStatus.ArgonFinalized,
        gatewayActivityNonce: 7n,
      });
    });
  });

  it('falls back upstream when the local server relay is not ready', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    let provenNonce = 6n;
    const delegateAddress = (await walletKeys.getVaultDelegateSigner()).address;
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => provenNonce,
    });

    const upstreamCatchUp = vi.fn(async () => {
      provenNonce = 7n;
      return { outcome: 'Noop' as const, throughGatewayActivityNonce: 7n };
    });
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      createEthereumClient({
        sourceAddress: walletKeys.coreEthereumAddress,
        destinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'35'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'46'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
      }),
      {
        getEthereumRelayStatus: vi.fn(async () => ({
          isReady: false,
          reason: 'Vault delegate cannot afford Ethereum gateway relay.',
          reasonCode: 'delegateInsufficientFunds' as const,
        })),
        requestEthereumGatewayCatchUp: vi.fn(),
      },
      {
        resolveOperatorHost: async () => 'https://upstream.example',
        requestEthereumGatewayCatchUp: upstreamCatchUp,
      },
      {
        createdVault: {
          delegateAccountId: delegateAddress,
        } as any,
      },
    );

    const activeTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet: new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true),
    });

    expect(activeTransfer?.transferState.error).toBe('');
    await vi.waitFor(() => {
      expect(upstreamCatchUp).toHaveBeenCalledWith({
        sourceChain: 'Ethereum',
        throughGatewayActivityNonce: 7n,
      });
    });

    await vi.waitFor(async () => {
      const persisted = await db.crosschainInboundTransfersTable.get(activeTransfer!.id);
      expect(persisted?.status).toBe(CrosschainInboundTransferStatus.ArgonFinalized);
    });
  });

  it('surfaces a generic relay-readiness error when no upstream fallback is available', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => 6n,
    });

    const requestEthereumGatewayCatchUp = vi.fn();
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      createEthereumClient({
        sourceAddress: walletKeys.coreEthereumAddress,
        destinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'39'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'4a'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
        waitEstimateMs: 60_000,
      }),
      {
        getEthereumRelayStatus: vi.fn(async () => ({
          isReady: false,
          reason: 'Vault delegate needs more funds before Ethereum relays can run.',
          reasonCode: 'delegateInsufficientFunds' as const,
        })),
        requestEthereumGatewayCatchUp,
      },
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
      {
        createdVault: {
          delegateAccountId: undefined,
        } as any,
      },
    );

    const activeTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet: new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true),
    });

    await vi.waitFor(() => {
      expect(activeTransfer?.transferState.error).toBe('');
    });
    expect(requestEthereumGatewayCatchUp).not.toHaveBeenCalled();
  });

  it('explains when the Argon network is taking over after the server runs out of relay funds', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const delegateAddress = (await walletKeys.getVaultDelegateSigner()).address;
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => 6n,
    });

    const upstreamCatchUp = vi.fn(async () => ({ outcome: 'Noop' as const, throughGatewayActivityNonce: 7n }));
    const blockWatch = createBlockWatch(mainchainClient);
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      blockWatch,
      walletKeys,
      createEthereumClient({
        sourceAddress: walletKeys.coreEthereumAddress,
        destinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'3a'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'4b'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
        waitEstimateMs: 60_000,
      }),
      {
        getEthereumRelayStatus: vi.fn(async () => ({
          isReady: false,
          reason: 'Vault delegate cannot afford Ethereum gateway relay.',
          reasonCode: 'delegateInsufficientFunds' as const,
        })),
        requestEthereumGatewayCatchUp: vi.fn(),
      },
      {
        resolveOperatorHost: async () => 'https://upstream.example',
        requestEthereumGatewayCatchUp: upstreamCatchUp,
      },
      {
        createdVault: {
          delegateAccountId: delegateAddress,
        } as any,
      },
    );

    const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
      id: nanoid(),
      token: MoveToken.ARGN,
      argonDestinationAddress: walletKeys.defaultArgonAddress,
      sourceTxHash: `0x${'3a'.repeat(32)}`,
      sourceBlockNumber: 42,
      sourceBlockHash: `0x${'4b'.repeat(32)}`,
      sourceLogIndex: 8,
      gatewayActivityNonce: 7n,
      status: CrosschainInboundTransferStatus.SourceFinalized,
    });
    const progress = setInboundRelayStepProgress(createCrosschainTransferProgress(INBOUND_TRANSFER_STEP_TITLES), {
      progressPct: 0,
      detail: 'Waiting for Argon to receive finalized Ethereum state...',
    });
    const activeTransfer = {
      id: persistedRecord.id,
      moveToken: MoveToken.ARGN,
      persistedRecord,
      transferState: {
        ...tracker.getTransferStateForToken(MoveToken.ARGN),
        hasPersistedTransfer: true,
        isSubmitting: true,
        targetWalletType: WalletType.argon,
        progress,
      },
    };
    (
      tracker as unknown as {
        data: {
          transfersById: Record<string, unknown>;
          latestTransferIdByToken: Partial<Record<MoveToken.ARGN | MoveToken.ARGNOT, string>>;
        };
      }
    ).data.transfersById[persistedRecord.id] = activeTransfer;

    const requestBackendCatchUp = (
      tracker as unknown as {
        requestBackendCatchUp: (
          transfer: typeof activeTransfer,
          client: Awaited<ReturnType<typeof blockWatch.getApi>>,
        ) => Promise<void>;
      }
    ).requestBackendCatchUp.bind(tracker);

    await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));

    expect(upstreamCatchUp).toHaveBeenCalledWith({
      sourceChain: 'Ethereum',
      throughGatewayActivityNonce: 7n,
    });
    expect(activeTransfer.transferState.error).toBe('');
    expect(activeTransfer.transferState.progress.currentStepHint).toBe(
      "Your server doesn't have enough relay funds, so this transfer is waiting for the Argon network to pick it up.",
    );
  });

  it('retries inbound catch-up only after relay progress stays stalled for the full wait estimate', async () => {
    vi.useFakeTimers();

    try {
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys();
      const requestEthereumGatewayCatchUp = vi.fn(async () => ({ outcome: 'Noop' as const }));
      const mainchainClient = createMainchainClient({
        getProvenNonce: () => 6n,
      });

      const blockWatch = createBlockWatch(mainchainClient);
      const tracker = new EthereumInboundTransferTracker(
        Promise.resolve(db),
        createTransactionTracker(),
        blockWatch,
        walletKeys,
        createEthereumClient({
          sourceAddress: walletKeys.coreEthereumAddress,
          destinationAddress: walletKeys.defaultArgonAddress,
          sourceTxHash: `0x${'37'.repeat(32)}`,
          sourceBlockNumber: 42,
          sourceBlockHash: `0x${'48'.repeat(32)}`,
          sourceLogIndex: 8,
          gatewayActivityNonce: 7n,
          waitEstimateMs: 1_000,
        }),
        {
          getEthereumRelayStatus: vi.fn(async () => ({ isReady: true })),
          requestEthereumGatewayCatchUp,
        },
        {
          resolveOperatorHost: async () => undefined,
          requestEthereumGatewayCatchUp: vi.fn(),
        },
      );

      const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
        id: nanoid(),
        token: MoveToken.ARGN,
        argonDestinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'37'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'48'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
        status: CrosschainInboundTransferStatus.SourceFinalized,
      });
      const progress = setInboundRelayStepProgress(createCrosschainTransferProgress(INBOUND_TRANSFER_STEP_TITLES), {
        progressPct: 0,
        detail: 'Waiting for Argon to receive finalized Ethereum state...',
      });
      const activeTransfer = {
        id: persistedRecord.id,
        moveToken: MoveToken.ARGN,
        persistedRecord,
        transferState: {
          ...tracker.getTransferStateForToken(MoveToken.ARGN),
          hasPersistedTransfer: true,
          isSubmitting: true,
          targetWalletType: WalletType.argon,
          progress,
        },
      };
      (
        tracker as unknown as {
          data: {
            transfersById: Record<string, unknown>;
            latestTransferIdByToken: Partial<Record<MoveToken.ARGN | MoveToken.ARGNOT, string>>;
          };
        }
      ).data.transfersById[persistedRecord.id] = activeTransfer;

      const requestBackendCatchUp = (
        tracker as unknown as {
          requestBackendCatchUp: (
            transfer: typeof activeTransfer,
            client: Awaited<ReturnType<typeof blockWatch.getApi>>,
          ) => Promise<void>;
        }
      ).requestBackendCatchUp.bind(tracker);

      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(requestEthereumGatewayCatchUp).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(999);
      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(requestEthereumGatewayCatchUp).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(requestEthereumGatewayCatchUp).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries local catch-up immediately once the relayer becomes ready', async () => {
    vi.useFakeTimers();

    try {
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys();
      const getEthereumRelayStatus = vi
        .fn()
        .mockResolvedValueOnce({
          isReady: false,
          reason: 'Local Ethereum relayer is still starting.',
        })
        .mockResolvedValue({
          isReady: true,
        });
      const requestEthereumGatewayCatchUp = vi.fn(async () => ({ outcome: 'Noop' as const }));
      const mainchainClient = createMainchainClient({
        getProvenNonce: () => 6n,
      });

      const blockWatch = createBlockWatch(mainchainClient);
      const tracker = new EthereumInboundTransferTracker(
        Promise.resolve(db),
        createTransactionTracker(),
        blockWatch,
        walletKeys,
        createEthereumClient({
          sourceAddress: walletKeys.coreEthereumAddress,
          destinationAddress: walletKeys.defaultArgonAddress,
          sourceTxHash: `0x${'38'.repeat(32)}`,
          sourceBlockNumber: 42,
          sourceBlockHash: `0x${'49'.repeat(32)}`,
          sourceLogIndex: 8,
          gatewayActivityNonce: 7n,
          waitEstimateMs: 1_000,
        }),
        {
          getEthereumRelayStatus,
          requestEthereumGatewayCatchUp,
        },
        {
          resolveOperatorHost: async () => undefined,
          requestEthereumGatewayCatchUp: vi.fn(),
        },
      );

      const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
        id: nanoid(),
        token: MoveToken.ARGN,
        argonDestinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'38'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'49'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
        status: CrosschainInboundTransferStatus.SourceFinalized,
      });
      const progress = setInboundRelayStepProgress(createCrosschainTransferProgress(INBOUND_TRANSFER_STEP_TITLES), {
        progressPct: 0,
        detail: 'Waiting for Argon to receive finalized Ethereum state...',
      });
      const activeTransfer = {
        id: persistedRecord.id,
        moveToken: MoveToken.ARGN,
        persistedRecord,
        transferState: {
          ...tracker.getTransferStateForToken(MoveToken.ARGN),
          hasPersistedTransfer: true,
          isSubmitting: true,
          targetWalletType: WalletType.argon,
          progress,
        },
      };
      (
        tracker as unknown as {
          data: {
            transfersById: Record<string, unknown>;
            latestTransferIdByToken: Partial<Record<MoveToken.ARGN | MoveToken.ARGNOT, string>>;
          };
        }
      ).data.transfersById[persistedRecord.id] = activeTransfer;

      const requestBackendCatchUp = (
        tracker as unknown as {
          requestBackendCatchUp: (
            transfer: typeof activeTransfer,
            client: Awaited<ReturnType<typeof blockWatch.getApi>>,
          ) => Promise<void>;
        }
      ).requestBackendCatchUp.bind(tracker);

      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(getEthereumRelayStatus).toHaveBeenCalledTimes(1);
      expect(requestEthereumGatewayCatchUp).not.toHaveBeenCalled();

      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(getEthereumRelayStatus).toHaveBeenCalledTimes(2);
      expect(requestEthereumGatewayCatchUp).toHaveBeenCalledWith({
        sourceChain: 'Ethereum',
        throughGatewayActivityNonce: 7n,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off local catch-up retries after a generic relay request failure', async () => {
    vi.useFakeTimers();

    try {
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys();
      const getEthereumRelayStatus = vi.fn(async () => {
        throw new Error('Server auth session was not accepted.');
      });
      const requestEthereumGatewayCatchUp = vi.fn(async () => ({ outcome: 'Noop' as const }));
      const mainchainClient = createMainchainClient({
        getProvenNonce: () => 6n,
      });

      const blockWatch = createBlockWatch(mainchainClient);
      const tracker = new EthereumInboundTransferTracker(
        Promise.resolve(db),
        createTransactionTracker(),
        blockWatch,
        walletKeys,
        createEthereumClient({
          sourceAddress: walletKeys.coreEthereumAddress,
          destinationAddress: walletKeys.defaultArgonAddress,
          sourceTxHash: `0x${'39'.repeat(32)}`,
          sourceBlockNumber: 42,
          sourceBlockHash: `0x${'4a'.repeat(32)}`,
          sourceLogIndex: 8,
          gatewayActivityNonce: 7n,
          waitEstimateMs: 1_000,
        }),
        {
          getEthereumRelayStatus,
          requestEthereumGatewayCatchUp,
        },
        {
          resolveOperatorHost: async () => undefined,
          requestEthereumGatewayCatchUp: vi.fn(),
        },
      );

      const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
        id: nanoid(),
        token: MoveToken.ARGN,
        argonDestinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'39'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'4a'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
        status: CrosschainInboundTransferStatus.SourceFinalized,
      });
      const progress = setInboundRelayStepProgress(createCrosschainTransferProgress(INBOUND_TRANSFER_STEP_TITLES), {
        progressPct: 0,
        detail: 'Waiting for Argon to receive finalized Ethereum state...',
      });
      const activeTransfer = {
        id: persistedRecord.id,
        moveToken: MoveToken.ARGN,
        persistedRecord,
        transferState: {
          ...tracker.getTransferStateForToken(MoveToken.ARGN),
          hasPersistedTransfer: true,
          isSubmitting: true,
          targetWalletType: WalletType.argon,
          progress,
        },
      };
      (
        tracker as unknown as {
          data: {
            transfersById: Record<string, unknown>;
            latestTransferIdByToken: Partial<Record<MoveToken.ARGN | MoveToken.ARGNOT, string>>;
          };
        }
      ).data.transfersById[persistedRecord.id] = activeTransfer;

      const requestBackendCatchUp = (
        tracker as unknown as {
          requestBackendCatchUp: (
            transfer: typeof activeTransfer,
            client: Awaited<ReturnType<typeof blockWatch.getApi>>,
          ) => Promise<void>;
        }
      ).requestBackendCatchUp.bind(tracker);

      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(getEthereumRelayStatus).toHaveBeenCalledTimes(1);
      expect(requestEthereumGatewayCatchUp).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(999);
      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(getEthereumRelayStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(getEthereumRelayStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps retrying Argon finalization catch-up after the wait estimate even when newer retained anchors arrive', async () => {
    vi.useFakeTimers();

    try {
      const db = await createTestDb();
      const walletKeys = createMockWalletKeys();
      const requestEthereumGatewayCatchUp = vi.fn(async () => ({ outcome: 'Noop' as const }));
      const mainchainClient = createMainchainClient({
        getProvenNonce: () => 6n,
      });
      let retainedAnchorBlockNumber = 100n;
      const blockWatch = createBlockWatch(mainchainClient, async () => ({
        query: {
          crosschainTransfer: mainchainClient.query.crosschainTransfer,
          ethereumVerifier: {
            ...mainchainClient.query.ethereumVerifier,
            executionHeaderAnchors: vi.fn(async () => ({ blockNumber: retainedAnchorBlockNumber })),
          },
        },
      }));

      const tracker = new EthereumInboundTransferTracker(
        Promise.resolve(db),
        createTransactionTracker(),
        blockWatch,
        walletKeys,
        createEthereumClient({
          sourceAddress: walletKeys.coreEthereumAddress,
          destinationAddress: walletKeys.defaultArgonAddress,
          sourceTxHash: `0x${'57'.repeat(32)}`,
          sourceBlockNumber: 42,
          sourceBlockHash: `0x${'58'.repeat(32)}`,
          sourceLogIndex: 8,
          gatewayActivityNonce: 7n,
          waitEstimateMs: 1_000,
        }),
        {
          getEthereumRelayStatus: vi.fn(async () => ({ isReady: true })),
          requestEthereumGatewayCatchUp,
        },
        {
          resolveOperatorHost: async () => undefined,
          requestEthereumGatewayCatchUp: vi.fn(),
        },
      );

      const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
        id: nanoid(),
        token: MoveToken.ARGN,
        argonDestinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'57'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'58'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
        status: CrosschainInboundTransferStatus.SourceFinalized,
      });
      const progress = setInboundArgonStepProgress(createCrosschainTransferProgress(INBOUND_TRANSFER_STEP_TITLES), {
        progressPct: 99,
        detail: 'Argon confirmation 4 of 4',
        hint: 'Waiting for finalized gateway state on Argon.',
      });
      const activeTransfer = {
        id: persistedRecord.id,
        moveToken: MoveToken.ARGN,
        persistedRecord,
        transferState: {
          ...tracker.getTransferStateForToken(MoveToken.ARGN),
          hasPersistedTransfer: true,
          isSubmitting: true,
          targetWalletType: WalletType.argon,
          progress,
        },
      };
      (
        tracker as unknown as {
          data: {
            transfersById: Record<string, unknown>;
            latestTransferIdByToken: Partial<Record<MoveToken.ARGN | MoveToken.ARGNOT, string>>;
          };
        }
      ).data.transfersById[persistedRecord.id] = activeTransfer;

      const requestBackendCatchUp = (
        tracker as unknown as {
          requestBackendCatchUp: (
            transfer: typeof activeTransfer,
            client: Awaited<ReturnType<typeof blockWatch.getApi>>,
          ) => Promise<void>;
        }
      ).requestBackendCatchUp.bind(tracker);

      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(requestEthereumGatewayCatchUp).toHaveBeenCalledTimes(1);

      retainedAnchorBlockNumber = 101n;
      await vi.advanceTimersByTimeAsync(1_000);
      await requestBackendCatchUp(activeTransfer, await blockWatch.getApi(blockWatch.finalizedBlockHeader));
      expect(requestEthereumGatewayCatchUp).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a paused gateway sync immediately and skips the upstream fallback', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    let provenNonce = 6n;
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => provenNonce,
    });
    getEthereumGatewayPauseReasonMock.mockResolvedValue(
      'Ethereum gateway sync is paused at activity 5 (GatewayStateDrift).',
    );

    const upstreamCatchUp = vi.fn(async () => ({ outcome: 'Noop' as const, throughGatewayActivityNonce: 7n }));
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      createEthereumClient({
        sourceAddress: walletKeys.coreEthereumAddress,
        destinationAddress: walletKeys.defaultArgonAddress,
        sourceTxHash: `0x${'36'.repeat(32)}`,
        sourceBlockNumber: 42,
        sourceBlockHash: `0x${'47'.repeat(32)}`,
        sourceLogIndex: 8,
        gatewayActivityNonce: 7n,
        waitEstimateMs: 60_000,
      }),
      {
        getEthereumRelayStatus: vi.fn(async () => ({ isReady: true })),
        requestEthereumGatewayCatchUp: vi.fn(),
      },
      {
        resolveOperatorHost: async () => 'https://upstream.example',
        requestEthereumGatewayCatchUp: upstreamCatchUp,
      },
    );

    const activeTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet: new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true),
    });

    await vi.waitFor(() => {
      expect(activeTransfer?.transferState.error).toBe(
        'Ethereum gateway sync is paused at activity 5 (GatewayStateDrift).',
      );
    });
    expect(upstreamCatchUp).not.toHaveBeenCalled();

    provenNonce = 7n;
    await vi.waitFor(async () => {
      const persisted = await db.crosschainInboundTransfersTable.get(activeTransfer!.id);
      expect(persisted?.status).toBe(CrosschainInboundTransferStatus.ArgonFinalized);
    });
    expect(activeTransfer?.transferState.error).toBe('');
    expect(activeTransfer?.transferState.progress.currentStepHint).toBeUndefined();
  });

  it('resumes a transfer to its recorded destination after the default wallet address changes', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const previousNativeArgonAddress = 'previous-native-argon-address';
    walletKeys.configureDefaultArgonWallet({
      address: previousNativeArgonAddress,
      keyReference: '//default',
    });
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => 9n,
    });

    const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
      id: 'eth-transfer-1',
      token: MoveToken.ARGNOT,
      argonDestinationAddress: walletKeys.defaultArgonAddress,
      sourceTxHash: `0x${'55'.repeat(32)}`,
      sourceBlockNumber: 54,
      sourceBlockHash: `0x${'66'.repeat(32)}`,
      sourceLogIndex: 5,
      gatewayActivityNonce: 9n,
      status: CrosschainInboundTransferStatus.SourceFinalized,
    });

    walletKeys.configureDefaultArgonWallet({
      address: 'current-native-argon-address',
      keyReference: '//default',
    });

    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      createEthereumClient({
        sourceAddress: walletKeys.coreEthereumAddress,
        destinationAddress: persistedRecord.argonDestinationAddress,
        sourceTxHash: persistedRecord.sourceTxHash!,
        sourceBlockNumber: persistedRecord.sourceBlockNumber!,
        sourceBlockHash: persistedRecord.sourceBlockHash!,
        sourceLogIndex: persistedRecord.sourceLogIndex!,
        gatewayActivityNonce: persistedRecord.gatewayActivityNonce!,
      }),
      undefined,
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
    );

    await tracker.load();

    await vi.waitFor(async () => {
      const updated = await db.crosschainInboundTransfersTable.get(persistedRecord.id);
      expect(updated).toMatchObject({
        status: CrosschainInboundTransferStatus.ArgonFinalized,
        argonDestinationAddress: previousNativeArgonAddress,
        argonBlockNumber: 144,
        argonBlockHash: `0x${'aa'.repeat(32)}`,
      });
    });

    const transferState = tracker.getTransferStateForToken(MoveToken.ARGNOT);
    expect(transferState).toMatchObject({
      amount: convertEthereumTokenBaseUnitsToRuntimeAmount(persistedRecord.amountBaseUnits),
      isSubmitting: false,
      hasPersistedTransfer: false,
      targetWalletType: WalletType.argon,
      error: '',
    });
    expect(transferState.progress.overallProgressPct).toBe(100);
  });

  it('preserves a source-submitted transfer without Ethereum and resumes finalization once available', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const releaseEthereumFinality = createDeferred<void>();
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => 9n,
    });

    const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
      id: 'eth-transfer-midflight',
      token: MoveToken.ARGN,
      argonDestinationAddress: walletKeys.defaultArgonAddress,
      sourceTxHash: `0x${'77'.repeat(32)}`,
      sourceBlockNumber: 54,
      sourceBlockHash: `0x${'88'.repeat(32)}`,
      sourceLogIndex: 0,
      gatewayActivityNonce: 0n,
      status: CrosschainInboundTransferStatus.SourceSubmitted,
    });

    const unavailableTracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      undefined,
      undefined,
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
    );
    await unavailableTracker.load();

    expect(unavailableTracker.getTransfer(persistedRecord.id)?.transferState).toMatchObject({
      amount: convertEthereumTokenBaseUnitsToRuntimeAmount(persistedRecord.amountBaseUnits),
      isSubmitting: true,
      hasPersistedTransfer: true,
      needsAttention: false,
      error: '',
    });
    expect((await db.crosschainInboundTransfersTable.get(persistedRecord.id))?.failureReason).toBeUndefined();

    const finalizedProgress = {
      blockNumber: 54,
      blockHash: `0x${'88'.repeat(32)}`,
      confirmations: 2,
      expectedConfirmations: 2,
      progressPct: 100,
      isFinalized: true,
    } satisfies IEthereumTransactionProgress;
    const ethereumClient = createEthereumClient({
      sourceAddress: walletKeys.coreEthereumAddress,
      destinationAddress: persistedRecord.argonDestinationAddress,
      sourceTxHash: persistedRecord.sourceTxHash!,
      sourceBlockNumber: finalizedProgress.blockNumber,
      sourceBlockHash: finalizedProgress.blockHash,
      sourceLogIndex: 5,
      gatewayActivityNonce: 9n,
    });
    ethereumClient.waitForTransactionFinality = vi.fn(async ({ onProgress }: IWaitForTransactionFinalityArgs) => {
      onProgress?.({
        ...finalizedProgress,
        confirmations: 0,
        progressPct: 0,
        isFinalized: false,
      });
      await releaseEthereumFinality.promise;
      onProgress?.(finalizedProgress);
      return finalizedProgress;
    });

    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      ethereumClient,
      undefined,
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
    );

    await tracker.load();

    await vi.waitFor(() => {
      const transferState = tracker.getTransferStateForToken(MoveToken.ARGN);
      expect(transferState.progress.currentStepLabel).toBe('Step 1 of 3: Finalizing on Ethereum');
      expect(transferState.progress.currentStepDetail).toBe('Ethereum confirmation 1 of 2');
      expect(transferState.hasPersistedTransfer).toBe(true);
    });

    releaseEthereumFinality.resolve();

    await vi.waitFor(async () => {
      const updated = await db.crosschainInboundTransfersTable.get(persistedRecord.id);
      expect(updated?.status).toBe(CrosschainInboundTransferStatus.ArgonFinalized);
    });
  });

  it('retries an inbound transfer after a transient Ethereum finality error', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => 8n,
    });

    const ethereumClient = createEthereumClient({
      sourceAddress: walletKeys.coreEthereumAddress,
      destinationAddress: walletKeys.vaultingAddress,
      sourceTxHash: `0x${'91'.repeat(32)}`,
      sourceBlockNumber: 44,
      sourceBlockHash: `0x${'92'.repeat(32)}`,
      sourceLogIndex: 3,
      gatewayActivityNonce: 8n,
    });
    const finality = createDeferred<Awaited<ReturnType<EthereumClient['waitForTransactionFinality']>>>();
    let shouldFailEthereumFinality = true;
    ethereumClient.waitForTransactionFinality = vi.fn(async () => {
      if (shouldFailEthereumFinality) {
        shouldFailEthereumFinality = false;
        throw new Error('rpc stalled');
      }

      return finality.promise;
    });

    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(mainchainClient),
      walletKeys,
      ethereumClient,
      undefined,
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
    );

    tracker.data = reactive(tracker.data);
    const ethereumWallet = new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true);
    ethereumWallet.data.availableMicrogons = 5n;
    const spendableAmount = computed(() => tracker.getAvailableAmount(ethereumWallet, MoveToken.ARGN));
    const activeTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet,
    });

    await vi.waitFor(() => expect(ethereumClient.waitForTransactionFinality).toHaveBeenCalledTimes(2));
    expect(spendableAmount.value).toBe(0n);
    expect(activeTransfer?.transferState.needsAttention).toBe(false);
    const pendingRecord = await db.crosschainInboundTransfersTable.get(activeTransfer!.id);
    expect(pendingRecord?.failureReason).toBeUndefined();
    finality.resolve({
      blockNumber: 44,
      blockHash: `0x${'92'.repeat(32)}`,
      confirmations: 2,
      expectedConfirmations: 2,
      progressPct: 100,
      isFinalized: true,
    });

    await vi.waitFor(async () => {
      const persisted = await db.crosschainInboundTransfersTable.get(activeTransfer!.id);
      expect(persisted?.status).toBe(CrosschainInboundTransferStatus.ArgonFinalized);
      expect(persisted?.failureReason).toBeUndefined();
      expect(activeTransfer?.transferState.needsAttention).toBe(false);
      expect(activeTransfer?.transferState.error).toBe('');
    });
    expect(ethereumClient.waitForTransactionFinality).toHaveBeenCalledTimes(2);
  });

  it('marks a reverted source transaction failed and clears it after dismissal', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const sourceTxHash = `0x${'93'.repeat(32)}` as const;
    const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
      id: 'eth-transfer-reverted',
      token: MoveToken.ARGNOT,
      argonDestinationAddress: walletKeys.defaultArgonAddress,
      sourceTxHash,
      status: CrosschainInboundTransferStatus.SourceSubmitted,
    });
    const ethereumClient = createEthereumClient({
      sourceAddress: walletKeys.coreEthereumAddress,
      destinationAddress: persistedRecord.argonDestinationAddress,
      sourceTxHash,
      sourceBlockNumber: 54,
      sourceBlockHash: `0x${'94'.repeat(32)}`,
      sourceLogIndex: 0,
      gatewayActivityNonce: 9n,
    });
    const finality = createDeferred<Awaited<ReturnType<EthereumClient['waitForTransactionFinality']>>>();
    ethereumClient.waitForTransactionFinality = vi.fn(() => finality.promise);
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(
        createMainchainClient({
          getProvenNonce: () => 8n,
        }),
      ),
      walletKeys,
      ethereumClient,
      undefined,
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
    );

    tracker.data = reactive(tracker.data);
    const ethereumWallet = new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true);
    ethereumWallet.data.availableMicronots = convertEthereumTokenBaseUnitsToRuntimeAmount(
      persistedRecord.amountBaseUnits,
    );
    // Keep the same Vue observer through submission and failure: a direct
    // selector call would miss a cached value that no longer reacts to updates.
    const spendableAmount = computed(() => tracker.getAvailableAmount(ethereumWallet, MoveToken.ARGNOT));
    const statusTransfers = computed(() =>
      Object.values(tracker.data.transfersById).filter(transfer =>
        isCrosschainTransferUnresolved(transfer.transferState),
      ),
    );
    expect(spendableAmount.value).toBe(5n);
    await tracker.load();
    expect(spendableAmount.value).toBe(0n);
    expect(statusTransfers.value.map(transfer => transfer.id)).toEqual([persistedRecord.id]);
    finality.reject(new EthereumTransactionRevertedError(sourceTxHash));

    await vi.waitFor(async () => {
      const failedRecord = await db.crosschainInboundTransfersTable.get(persistedRecord.id);
      expect(failedRecord?.failureReason).toBe('Ethereum transaction reverted. A network fee was charged.');
      expect(failedRecord?.isFailureAcknowledged).toBe(false);
      expect(tracker.getTransfer(persistedRecord.id)?.transferState).toMatchObject({
        isSubmitting: false,
        hasPersistedTransfer: true,
        needsAttention: true,
        isComplete: false,
      });
    });
    expect(ethereumClient.waitForTransactionFinality).toHaveBeenCalledTimes(1);
    expect(spendableAmount.value).toBe(5n);
    expect(statusTransfers.value.map(transfer => transfer.id)).toEqual([persistedRecord.id]);
    expect(getCrosschainTransferProgressView(statusTransfers.value[0].transferState, Date.now()).error).toContain(
      'reverted',
    );

    // Reopening status after an app restart must still expose the saved error,
    // even if Ethereum is unavailable. No transfer-window reference survives.
    const restoredTracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(createMainchainClient({ getProvenNonce: () => 8n })),
      walletKeys,
      undefined,
      undefined,
      { resolveOperatorHost: async () => undefined, requestEthereumGatewayCatchUp: vi.fn() },
    );
    restoredTracker.data = reactive(restoredTracker.data);
    await restoredTracker.load();
    // This observer must lose the row when the restored owner dismisses it,
    // without reconstructing the selection or reopening the wallet.
    const restoredStatusTransfers = computed(() =>
      Object.values(restoredTracker.data.transfersById).filter(transfer =>
        isCrosschainTransferUnresolved(transfer.transferState),
      ),
    );
    expect(restoredStatusTransfers.value.map(transfer => transfer.id)).toEqual([persistedRecord.id]);
    expect(
      getCrosschainTransferProgressView(restoredStatusTransfers.value[0].transferState, Date.now()).error,
    ).toContain('reverted');

    await restoredTracker.dismissFailedTransfer(persistedRecord.id);

    expect(restoredTracker.getTransfer(persistedRecord.id)).toBeUndefined();
    expect(restoredStatusTransfers.value).toEqual([]);
    expect(restoredTracker.data.recordsById[persistedRecord.id]).toMatchObject({
      isFailureAcknowledged: true,
    });
    await expect(db.crosschainInboundTransfersTable.get(persistedRecord.id)).resolves.toMatchObject({
      isFailureAcknowledged: true,
    });
    expect(restoredTracker.getTransferStateForToken(MoveToken.ARGNOT)).toMatchObject({
      isSubmitting: false,
      hasPersistedTransfer: false,
      needsAttention: false,
    });

    // Dismissal is durable even when Ethereum is unavailable on the next startup.
    const restartedTracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(createMainchainClient({ getProvenNonce: () => 8n })),
      walletKeys,
      undefined,
      undefined,
      { resolveOperatorHost: async () => undefined, requestEthereumGatewayCatchUp: vi.fn() },
    );
    await restartedTracker.load();
    expect(restartedTracker.getTransfer(persistedRecord.id)).toBeUndefined();
    expect(restartedTracker.data.recordsById[persistedRecord.id]).toMatchObject({
      isFailureAcknowledged: true,
    });
    expect(restartedTracker.getTransferStateForToken(MoveToken.ARGNOT)).toMatchObject({
      isSubmitting: false,
      hasPersistedTransfer: false,
      needsAttention: false,
    });
  });

  it.each(['missing', 'stale pending'] as const)('releases an overdue %s source transaction', async history => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const sourceTxHash = `0x${'95'.repeat(32)}` as const;
    const persistedRecord = await insertTransferRecord(db, walletKeys.coreEthereumAddress, {
      id: 'eth-transfer-unavailable',
      token: MoveToken.ARGN,
      argonDestinationAddress: walletKeys.defaultArgonAddress,
      sourceTxHash,
      status: CrosschainInboundTransferStatus.SourceSubmitted,
    });
    const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');
    let finishPolling = false;
    const ethereumExecution = {
      publicClient: {
        getTransactionReceipt: async () => {
          if (finishPolling) {
            return { blockNumber: 55n, blockHash: `0x${'96'.repeat(32)}`, status: 'success' };
          }
          throw new TransactionReceiptNotFoundError({ hash: sourceTxHash });
        },
        getTransaction: async () => {
          if (history === 'missing') throw new TransactionNotFoundError({ hash: sourceTxHash });
          return { blockNumber: null, nonce: 3, from: walletKeys.coreEthereumAddress };
        },
        getTransactionCount: async () => 4,
        getBlockNumber: async () => 100n,
      },
    };
    Object.defineProperty(ethereumClient, 'publicClient', {
      configurable: true,
      value: ethereumExecution.publicClient,
    });
    Object.assign(ethereumClient, {
      createExecutionClient: async () => ethereumExecution,
      getTransactionFinalityWaitEstimateMs: () => 1,
      getTransactionFinalityPollMs: () => 1,
      confirmTransferToArgon: async (transfer: Parameters<EthereumClient['confirmTransferToArgon']>[0]) => ({
        ...transfer,
        sourceLogIndex: 0,
        gatewayActivityNonce: 10n,
      }),
    });
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(
        createMainchainClient({
          getProvenNonce: () => 10n,
        }),
      ),
      walletKeys,
      ethereumClient,
      undefined,
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
    );

    tracker.data = reactive(tracker.data);
    const ethereumWallet = new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true);
    ethereumWallet.data.availableMicrogons = convertEthereumTokenBaseUnitsToRuntimeAmount(
      persistedRecord.amountBaseUnits,
    );
    const spendableAmount = computed(() => tracker.getAvailableAmount(ethereumWallet, MoveToken.ARGN));
    const needsAttention = computed(() => tracker.getTransfer(persistedRecord.id)?.transferState.needsAttention);
    expect(spendableAmount.value).toBe(5n);
    await tracker.load();
    expect(spendableAmount.value).toBe(0n);
    expect(needsAttention.value).toBe(false);

    try {
      await vi.waitFor(async () => {
        const failedRecord = await db.crosschainInboundTransfersTable.get(persistedRecord.id);
        expect(failedRecord?.failureReason).toBe(
          "This transfer has stalled and can't complete. Check your Ethereum wallet before trying again.",
        );
        expect(failedRecord?.isFailureAcknowledged).toBe(false);
        expect(tracker.getTransfer(persistedRecord.id)?.transferState).toMatchObject({
          isSubmitting: false,
          hasPersistedTransfer: true,
          needsAttention: true,
          isComplete: false,
        });
      });
      expect(needsAttention.value).toBe(true);
      expect(spendableAmount.value).toBe(5n);
    } finally {
      finishPolling = true;
      await vi.waitFor(() => expect(tracker.getTransfer(persistedRecord.id)?.transferState.isSubmitting).toBe(false));
      await db.close();
    }
  });

  it('restores the spendable ARGNOT amount after Ethereum rejects submission', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const ethereumWallet = new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true);
    ethereumWallet.data = reactive(ethereumWallet.data);
    ethereumWallet.data.availableMicronots = 125_000_000n;
    const ethereumClient = createEthereumClient({
      sourceAddress: ethereumWallet.address,
      destinationAddress: walletKeys.defaultArgonAddress,
      sourceTxHash: `0x${'a1'.repeat(32)}`,
      sourceBlockNumber: 42,
      sourceBlockHash: `0x${'a2'.repeat(32)}`,
      sourceLogIndex: 1,
      gatewayActivityNonce: 7n,
    });
    const submission = createDeferred<Awaited<ReturnType<EthereumClient['startTransferToArgon']>>>();
    ethereumClient.startTransferToArgon = vi.fn(() => submission.promise);
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(createMainchainClient({ getProvenNonce: () => 7n })),
      walletKeys,
      ethereumClient,
      undefined,
      { resolveOperatorHost: async () => undefined, requestEthereumGatewayCatchUp: vi.fn() },
    );
    tracker.data = reactive(tracker.data);
    // Keep the form's cached maximum alive so failure must invalidate it.
    const spendableAmount = computed(() => tracker.getAvailableAmount(ethereumWallet, MoveToken.ARGNOT));
    expect(spendableAmount.value).toBe(125_000_000n);

    const transfer = await tracker.startMove({
      moveToken: MoveToken.ARGNOT,
      amountBaseUnits: 125_000_000_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet,
    });
    expect(spendableAmount.value).toBe(0n);
    expect(getCrosschainTransferProgressView(transfer?.transferState, Date.now() + 3_600_000).progressPct).toBe(0);
    expect(await db.crosschainInboundTransfersTable.fetchAll()).toEqual([]);
    submission.reject(new Error('Ethereum rejected this transaction'));

    await vi.waitFor(() => expect(transfer?.transferState.needsAttention).toBe(true));
    expect(transfer?.transferState.error).toBe('Ethereum rejected this transaction');
    expect(isCrosschainTransferUnresolved(transfer?.transferState)).toBe(true);
    expect(ethereumWallet.data.availableMicronots).toBe(125_000_000n);
    expect(await db.crosschainInboundTransfersTable.fetchAll()).toEqual([]);
    expect(spendableAmount.value).toBe(125_000_000n);

    ethereumClient.startTransferToArgon = vi.fn(async (args: Parameters<EthereumClient['startTransferToArgon']>[0]) => {
      const sourceTxHash = `0x${'a1'.repeat(32)}` as const;
      await args.beforeBroadcast?.(sourceTxHash);
      return {
        moveToken: args.moveToken,
        amountBaseUnits: args.amountBaseUnits,
        destinationAddress: args.destinationAddress,
        executionRpcUrl: 'http://ethereum.test',
        sourceTxHash,
      };
    });
    const retriedTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGNOT,
      amountBaseUnits: 125_000_000_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet,
    });
    await vi.waitFor(async () => {
      const record = await db.crosschainInboundTransfersTable.get(retriedTransfer!.id);
      expect(record?.status).toBe(CrosschainInboundTransferStatus.ArgonFinalized);
      expect(record?.amountBaseUnits).toBe(125_000_000_000_000_000_000n);
    });
    expect(retriedTransfer?.transferState.isComplete).toBe(true);
    expect(spendableAmount.value).toBe(125_000_000n);
    await db.close();
  });

  it('saves the signed inbound transaction before broadcasting and resumes an ambiguous send after restart', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const registry = new TypeRegistry();
    getMainchainClientMock.mockResolvedValue({ createType: registry.createType.bind(registry) });

    const ethereumWallet = new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true);
    ethereumWallet.data = reactive(ethereumWallet.data);
    ethereumWallet.data.availableMicrogons = 5_000_000n;
    const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');
    const finality = createDeferred<Awaited<ReturnType<EthereumClient['waitForTransactionFinality']>>>();
    const waitForFinality = vi.fn(() => finality.promise);
    let loseBroadcastReply = false;
    let nativeBalanceWei = 0n;
    const sendRawTransaction = vi.fn(async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      if (!loseBroadcastReply) return keccak256(serializedTransaction);
      const rows = await db.crosschainInboundTransfersTable.fetchAll();
      expect(rows).toHaveLength(1);
      expect(rows[0].sourceTxHash).toBe(keccak256(serializedTransaction));
      throw new Error('Ethereum RPC disconnected after accepting the transaction');
    });
    const ethereumExecution = {
      chain: { id: 1 },
      publicClient: {
        getBlock: async () => ({ timestamp: 1_000n }),
        readContract: async ({ functionName }: { functionName: string }) => {
          if (functionName === 'nonces') return 0n;
          if (functionName === 'name') return 'Argon';
          if (functionName === 'balanceOf') return 5n * 10n ** 18n;
          throw new Error(`Unexpected Ethereum read: ${functionName}`);
        },
        getTransactionCount: async () => 0,
        estimateGas: async () => 100_000n,
        estimateFeesPerGas: async () => ({ gasPrice: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
        getBalance: async () => nativeBalanceWei,
        sendRawTransaction,
        getTransaction: async ({ hash }: { hash: Hex }) => {
          throw new TransactionNotFoundError({ hash });
        },
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          throw new TransactionReceiptNotFoundError({ hash });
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
        gatewayAddress: `0x${'11'.repeat(20)}`,
        argonTokenAddress: `0x${'22'.repeat(20)}`,
        argonotTokenAddress: `0x${'33'.repeat(20)}`,
      }),
      createExecutionClient: async () => ethereumExecution,
      waitForTransactionFinality: waitForFinality,
    });
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(createMainchainClient({ getProvenNonce: () => 7n })),
      walletKeys,
      ethereumClient,
      undefined,
      { resolveOperatorHost: async () => undefined, requestEthereumGatewayCatchUp: vi.fn() },
    );
    tracker.data = reactive(tracker.data);
    const spendableAmount = computed(() => tracker.getAvailableAmount(ethereumWallet, MoveToken.ARGN));
    await db.execute(`CREATE TRIGGER reject_inbound_insert BEFORE INSERT ON CrosschainInboundTransfers
      BEGIN SELECT RAISE(ABORT, 'temporary inbound write failure'); END`);

    const unaffordable = await tracker.startMove({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet,
    });
    await vi.waitFor(() => expect(unaffordable?.transferState.needsAttention).toBe(true));
    expect(unaffordable?.transferState.error).toContain('0.00000000000017 ETH');
    expect(await db.crosschainInboundTransfersTable.fetchAll()).toEqual([]);
    expect(sendRawTransaction).not.toHaveBeenCalled();

    // Enough for the actual padded 170,000 gas, but below the locked 350,000-gas preview.
    nativeBalanceWei = 200_000n;
    const failedTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet,
    });
    await vi.waitFor(() => expect(failedTransfer?.transferState.needsAttention).toBe(true));
    expect(failedTransfer?.transferState.error).toContain('temporary inbound write failure');
    expect(sendRawTransaction).not.toHaveBeenCalled();
    expect(await db.crosschainInboundTransfersTable.fetchAll()).toEqual([]);
    expect(spendableAmount.value).toBe(5_000_000n);

    await db.execute('DROP TRIGGER reject_inbound_insert');
    loseBroadcastReply = true;
    const submittedTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet,
    });
    await vi.waitFor(() => expect(waitForFinality).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });
    const saved = await db.crosschainInboundTransfersTable.get(submittedTransfer!.id);
    expect(saved?.status).toBe(CrosschainInboundTransferStatus.SourceSubmitted);
    expect(saved?.failureReason).toBeUndefined();
    expect(saved?.sourceTxHash).toBeTruthy();
    expect(spendableAmount.value).toBe(0n);
    expect(submittedTransfer?.transferState.needsAttention).toBe(false);

    Object.assign(ethereumClient, {
      waitForTransactionFinality: vi.fn(
        async ({ txHash }: Parameters<EthereumClient['waitForTransactionFinality']>[0]) => {
          expect(txHash).toBe(saved!.sourceTxHash);
          return {
            blockNumber: 42,
            blockHash: `0x${'44'.repeat(32)}`,
            confirmations: 2,
            expectedConfirmations: 2,
            progressPct: 100,
            isFinalized: true,
          };
        },
      ),
      confirmTransferToArgon: vi.fn(async (transfer: Parameters<EthereumClient['confirmTransferToArgon']>[0]) => {
        expect(transfer.sourceTxHash).toBe(saved!.sourceTxHash);
        expect(transfer.destinationAddress).toBe(walletKeys.defaultArgonAddress);
        return { ...transfer, sourceLogIndex: 1, gatewayActivityNonce: 7n };
      }),
    });
    const restoredTracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(createMainchainClient({ getProvenNonce: () => 7n })),
      walletKeys,
      ethereumClient,
      undefined,
      { resolveOperatorHost: async () => undefined, requestEthereumGatewayCatchUp: vi.fn() },
    );
    await restoredTracker.load();
    await vi.waitFor(async () => {
      expect(await db.crosschainInboundTransfersTable.get(submittedTransfer!.id)).toMatchObject({
        sourceTxHash: saved!.sourceTxHash,
        status: CrosschainInboundTransferStatus.ArgonFinalized,
      });
    });
    expect(restoredTracker.getTransfer(submittedTransfer!.id)?.transferState.isComplete).toBe(true);
    expect(sendRawTransaction).toHaveBeenCalledOnce();
    await db.close();
  });

  it('mines two queued transfers with distinct transaction and permit nonces despite a stale pending nonce', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const registry = new TypeRegistry();
    getMainchainClientMock.mockResolvedValue({ createType: registry.createType.bind(registry) });
    const gatewayAddress = `0x${'11'.repeat(20)}` as const;
    const tokenAddress = `0x${'22'.repeat(20)}` as const;
    const signedTransactions: Hex[] = [];
    let firstMined = false;
    let finishPolling = false;
    const ethereumClient = new EthereumClient(walletKeys, 'https://ethereum.test');

    const ethereumExecution = {
      chain: { id: 1 },
      publicClient: {
        getBlock: async () => ({ timestamp: 1_000n }),
        readContract: async ({ functionName }: { functionName: string }) => {
          if (functionName === 'nonces') return firstMined ? 1n : 0n;
          if (functionName === 'name') return 'Argon';
          if (functionName === 'balanceOf') return (firstMined ? 9n : 10n) * 10n ** 18n;
          throw new Error(`Unexpected Ethereum read: ${functionName}`);
        },
        getTransactionCount: async ({ blockTag }: { blockTag: string }) => {
          if (blockTag === 'latest' && firstMined) return 4;
          return 3;
        },
        estimateGas: async () => 100_000n,
        estimateFeesPerGas: async () => ({ gasPrice: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
        getBalance: async () => 1_000_000n,
        sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
          signedTransactions.push(serializedTransaction);
          return keccak256(serializedTransaction);
        },
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          const index = signedTransactions.findIndex(transaction => keccak256(transaction) === hash);
          if (index < 0) throw new TransactionReceiptNotFoundError({ hash });
          const transaction = parseTransaction(signedTransactions[index]);
          if (!finishPolling && (!firstMined || transaction.nonce !== 3 + index)) {
            throw new TransactionReceiptNotFoundError({ hash });
          }

          const call = decodeFunctionData({ abi: EvmContracts.mintingGatewayAbi, data: transaction.data! });
          if (call.functionName !== 'startTransferToArgon') throw new Error('Unexpected Ethereum transaction');
          const [token, amount, , deadline, v, r, s] = call.args;
          const signer = await recoverTypedDataAddress({
            domain: { name: 'Argon', version: '1', chainId: 1, verifyingContract: token },
            types: {
              Permit: [
                { name: 'owner', type: 'address' },
                { name: 'spender', type: 'address' },
                { name: 'value', type: 'uint256' },
                { name: 'nonce', type: 'uint256' },
                { name: 'deadline', type: 'uint256' },
              ],
            },
            primaryType: 'Permit',
            message: {
              owner: walletKeys.coreEthereumAddress as Hex,
              spender: gatewayAddress,
              value: amount * 1_000_000_000_000n,
              nonce: BigInt(index),
              deadline,
            },
            signature: serializeSignature({ v: BigInt(v), r, s }),
          });
          return {
            blockNumber: 42n + BigInt(index),
            blockHash: `0x${'44'.repeat(32)}`,
            transactionHash: hash,
            status: finishPolling || signer.toLowerCase() === walletKeys.coreEthereumAddress ? 'success' : 'reverted',
          };
        },
        getTransaction: async ({ hash }: { hash: Hex }) => {
          const signed = signedTransactions.find(transaction => keccak256(transaction) === hash);
          if (!signed) throw new TransactionNotFoundError({ hash });
          return { from: walletKeys.coreEthereumAddress, nonce: parseTransaction(signed).nonce, blockNumber: null };
        },
        getBlockNumber: async () => 100n,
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
        argonTokenAddress: tokenAddress,
        argonotTokenAddress: `0x${'33'.repeat(20)}`,
      }),
      createExecutionClient: async () => ethereumExecution,
      getTransactionFinalityBlocks: () => 2,
      getTransactionFinalityPollMs: () => 1,
      getTransactionFinalityWaitEstimateMs: () => 1,
      confirmTransferToArgon: async (transfer: Parameters<EthereumClient['confirmTransferToArgon']>[0]) => ({
        ...transfer,
        sourceLogIndex: 0,
        gatewayActivityNonce: BigInt(signedTransactions.findIndex(tx => keccak256(tx) === transfer.sourceTxHash) + 1),
      }),
    });
    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      createBlockWatch(createMainchainClient({ getProvenNonce: () => 2n })),
      walletKeys,
      ethereumClient,
      undefined,
      { resolveOperatorHost: async () => undefined, requestEthereumGatewayCatchUp: vi.fn() },
    );
    tracker.data = reactive(tracker.data);
    const ethereumWallet = new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true);
    const request = {
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 1_000_000_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet,
    } as const;
    const first = (await tracker.startMove(request))!;
    await vi.waitFor(() => expect(first.transferState.progress.currentStepDetail).toBe('Ethereum confirmation 0 of 2'));
    const second = (await tracker.startMove({ ...request, amountBaseUnits: 7_000_000_000_000_000_000n }))!;

    try {
      await vi.waitFor(() =>
        expect(second.transferState.progress.currentStepLabel).toBe(
          'Waiting for an earlier transfer from this Ethereum wallet to be mined...',
        ),
      );
      firstMined = true;
      await vi.waitFor(async () => {
        expect((await db.crosschainInboundTransfersTable.get(first.id))?.status).toBe(
          CrosschainInboundTransferStatus.ArgonFinalized,
        );
        expect((await db.crosschainInboundTransfersTable.get(second.id))?.status).toBe(
          CrosschainInboundTransferStatus.ArgonFinalized,
        );
        expect(first.transferState.isComplete).toBe(true);
        expect(second.transferState.isComplete).toBe(true);
      });
      expect(signedTransactions.map(transaction => parseTransaction(transaction).nonce)).toEqual([3, 4]);
    } finally {
      firstMined = true;
      finishPolling = true;
      await vi.waitFor(() => expect(first.transferState.isSubmitting || second.transferState.isSubmitting).toBe(false));
      await db.close();
    }
  });

  it('keeps the inbound Argon catch-up loop alive after a transient finalized-head read error', async () => {
    const db = await createTestDb();
    const walletKeys = createMockWalletKeys();
    const mainchainClient = createMainchainClient({
      getProvenNonce: () => 8n,
    });
    let shouldFailFinalizedBlockRead = true;
    const blockWatch = createBlockWatch(mainchainClient, async () => {
      if (shouldFailFinalizedBlockRead) {
        shouldFailFinalizedBlockRead = false;
        throw new Error('PRUNED_RPC: WebSocket is not connected');
      }

      return {
        query: {
          crosschainTransfer: mainchainClient.query.crosschainTransfer,
          ethereumVerifier: mainchainClient.query.ethereumVerifier,
        },
      };
    });

    const tracker = new EthereumInboundTransferTracker(
      Promise.resolve(db),
      createTransactionTracker(),
      blockWatch,
      walletKeys,
      createEthereumClient({
        sourceAddress: walletKeys.coreEthereumAddress,
        destinationAddress: walletKeys.vaultingAddress,
        sourceTxHash: `0x${'93'.repeat(32)}`,
        sourceBlockNumber: 44,
        sourceBlockHash: `0x${'94'.repeat(32)}`,
        sourceLogIndex: 3,
        gatewayActivityNonce: 8n,
      }),
      undefined,
      {
        resolveOperatorHost: async () => undefined,
        requestEthereumGatewayCatchUp: vi.fn(),
      },
    );

    const activeTransfer = await tracker.startMove({
      moveToken: MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000n,
      targetWalletType: WalletType.argon,
      ethereumWallet: new WalletForEthereum(walletKeys.coreEthereumAddress, undefined, undefined, true),
    });

    await vi.waitFor(async () => {
      const persisted = await db.crosschainInboundTransfersTable.get(activeTransfer!.id);
      expect(persisted?.status).toBe(CrosschainInboundTransferStatus.ArgonFinalized);
      expect(persisted?.failureReason).toBeUndefined();
      expect(activeTransfer?.transferState.needsAttention).toBe(false);
      expect(activeTransfer?.transferState.error).toBe('');
    });
  });
});

function createEthereumClient(args: {
  sourceAddress: string;
  destinationAddress: string;
  sourceTxHash: `0x${string}`;
  sourceBlockNumber: number;
  sourceBlockHash: `0x${string}`;
  sourceLogIndex: number;
  gatewayActivityNonce: bigint;
  pollMs?: number;
  waitEstimateMs?: number;
}): Pick<
  EthereumClient,
  | 'sourceAddress'
  | 'executionRpcUrl'
  | 'startTransferToArgon'
  | 'confirmTransferToArgon'
  | 'estimateTransferToArgonFee'
  | 'getTransactionProgress'
  | 'getTransactionFinalityPollMs'
  | 'getTransactionFinalityBlocks'
  | 'getTransferToArgonPollMs'
  | 'getTransferToArgonWaitEstimateMs'
  | 'waitForTransactionFinality'
> {
  const finalizedProgress = {
    blockNumber: args.sourceBlockNumber,
    blockHash: args.sourceBlockHash,
    confirmations: 2,
    expectedConfirmations: 2,
    progressPct: 100,
    isFinalized: true,
  } satisfies IEthereumTransactionProgress;

  return {
    sourceAddress: args.sourceAddress,
    executionRpcUrl: 'http://ethereum.test',
    startTransferToArgon: vi.fn(async (request: Parameters<EthereumClient['startTransferToArgon']>[0]) => {
      await request.beforeBroadcast?.(args.sourceTxHash);
      return {
        moveToken: MoveToken.ARGN as MoveToken.ARGN,
        amountBaseUnits: 5_000_000_000_000n,
        destinationAddress: args.destinationAddress,
        executionRpcUrl: 'http://ethereum.test',
        sourceTxHash: args.sourceTxHash,
      };
    }),
    estimateTransferToArgonFee: vi.fn(async () => 1n),
    confirmTransferToArgon: vi.fn(async () => ({
      moveToken: MoveToken.ARGN as MoveToken.ARGN,
      amountBaseUnits: 5_000_000_000_000n,
      destinationAddress: args.destinationAddress,
      executionRpcUrl: 'http://ethereum.test',
      sourceTxHash: args.sourceTxHash,
      sourceBlockNumber: args.sourceBlockNumber,
      sourceBlockHash: args.sourceBlockHash,
      sourceLogIndex: args.sourceLogIndex,
      gatewayActivityNonce: args.gatewayActivityNonce,
    })),
    getTransactionProgress: vi.fn(
      async () =>
        ({
          blockNumber: args.sourceBlockNumber,
          blockHash: args.sourceBlockHash,
          confirmations: 2,
          expectedConfirmations: 2,
          progressPct: 100,
          isFinalized: true,
        }) satisfies IEthereumTransactionProgress,
    ),
    getTransactionFinalityPollMs: () => 1,
    getTransactionFinalityBlocks: () => 2,
    getTransferToArgonPollMs: () => args.pollMs ?? 1,
    getTransferToArgonWaitEstimateMs: () => args.waitEstimateMs ?? 1_000,
    waitForTransactionFinality: vi.fn(async ({ onProgress }: IWaitForTransactionFinalityArgs) => {
      onProgress?.(finalizedProgress);
      return finalizedProgress;
    }),
  };
}

function createBlockWatch(
  mainchainClient: ReturnType<typeof createMainchainClient>,
  getApi?: () => Promise<{
    query: {
      crosschainTransfer: typeof mainchainClient.query.crosschainTransfer;
      ethereumVerifier: typeof mainchainClient.query.ethereumVerifier;
    };
  }>,
) {
  const finalizedHeader = {
    blockNumber: 144,
    blockHash: `0x${'aa'.repeat(32)}`,
    blockTime: Date.now(),
  };

  const instance = {
    start: vi.fn(async () => {}),
    finalizedBlockHeader: finalizedHeader,
    bestBlockHeader: finalizedHeader,
    getApi: vi.fn(
      getApi ??
        (async () => ({
          query: {
            crosschainTransfer: mainchainClient.query.crosschainTransfer,
            ethereumVerifier: mainchainClient.query.ethereumVerifier,
          },
        })),
    ),
  };

  return instance as unknown as ConstructorParameters<typeof EthereumInboundTransferTracker>[2];
}

function createMainchainClient(args: {
  getProvenNonce: () => bigint;
  proofTx?: { paymentInfo: ReturnType<typeof vi.fn> };
}) {
  const proofTx =
    args.proofTx ??
    ({
      paymentInfo: vi.fn(async () => ({
        partialFee: {
          toBigInt: () => 1n,
        },
      })),
    } as const);

  const query = {
    crosschainTransfer: {
      chainConfigBySourceChain: vi.fn(async () => ({
        type: 'Evm',
        value: { gateway: '0xgateway' },
      })),
      gatewayStateBySourceChain: vi.fn(async () => ({
        gatewayActivityNonce: args.getProvenNonce(),
      })),
    },
    ethereumVerifier: {
      latestExecutionHeaderAnchorBlockHash: vi.fn(async () => `0x${'bb'.repeat(32)}`),
      executionHeaderAnchors: vi.fn(async () => ({ blockNumber: 999n })),
    },
    system: {
      account: vi.fn(async () => ({
        data: {
          free: 1_000_000n,
        },
      })),
    },
  };

  return {
    tx: {
      crosschainTransfer: {
        proveGatewayActivity: vi.fn(() => proofTx),
      },
    },
    query,
    at: vi.fn(async () => ({
      query: {
        crosschainTransfer: query.crosschainTransfer,
      },
    })),
    rpc: {
      chain: {
        getFinalizedHead: vi.fn(async () => ({
          toHex: () => `0x${'aa'.repeat(32)}`,
        })),
        getHeader: vi.fn(async () => ({
          number: {
            toNumber: () => 144,
          },
        })),
      },
    },
  };
}

function createTransactionTracker(
  overrides: Partial<{
    load: () => Promise<void>;
    submitAndWatch: (args: unknown) => Promise<unknown>;
  }> = {},
): TransactionTracker {
  return {
    load: overrides.load ?? vi.fn(async () => undefined),
    submitAndWatch:
      overrides.submitAndWatch ??
      vi.fn(async () => {
        throw new Error('submitAndWatch should not be called in this test');
      }),
  } as unknown as TransactionTracker;
}

async function insertTransferRecord(
  db: Awaited<ReturnType<typeof createTestDb>>,
  sourceAddress: string,
  args: {
    id: string;
    token: MoveToken.ARGN | MoveToken.ARGNOT;
    argonDestinationAddress: string;
    sourceTxHash: `0x${string}`;
    sourceBlockNumber?: number;
    sourceBlockHash?: `0x${string}`;
    sourceLogIndex?: number;
    gatewayActivityNonce?: bigint;
    status: CrosschainInboundTransferStatus;
  },
): Promise<ICrosschainInboundTransferRecord> {
  return (await db.crosschainInboundTransfersTable.upsert({
    id: args.id,
    sourceChain: 'Ethereum',
    token: args.token,
    amountBaseUnits: 5_000_000_000_000n,
    sourceAddress,
    argonDestinationAddress: args.argonDestinationAddress,
    sourceTxHash: args.sourceTxHash,
    sourceBlockNumber: args.sourceBlockNumber,
    sourceBlockHash: args.sourceBlockHash,
    sourceLogIndex: args.sourceLogIndex,
    gatewayActivityNonce: args.gatewayActivityNonce,
    progressJson: createCrosschainTransferProgress([
      'Finalizing on Ethereum',
      'Proving to Argon',
      'Finalizing on Argon',
    ]),
    status: args.status,
  }))!;
}
