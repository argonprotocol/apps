import {
  MoveFrom,
  MoveTo,
  MoveToken,
  TxResult,
  TxSubmitter,
  type ArgonClient,
  type BlockWatch,
} from '@argonprotocol/apps-core';
import * as Vue from 'vue';
import { describe, expect, it, vi } from 'vitest';

import { MoveCapital } from '../lib/MoveCapital.ts';
import { TransactionInfo } from '../lib/TransactionInfo.ts';
import { TransactionTracker, TxAttemptState } from '../lib/TransactionTracker.ts';
import { existentialDepositMicronots } from '../lib/WalletForArgon.ts';
import { WalletKeys } from '../lib/WalletKeys.ts';
import { ExtrinsicType, type ITransactionRecord, TransactionStatus } from '../lib/db/TransactionsTable.ts';
import type { IAllocationChange, ITransactionMoveMetadata } from '../lib/txs/Balance.transfer.ts';
import { getOfflineRegistry, hexToU8a, u8aToHex, type KeyringPair } from '@argonprotocol/mainchain';
import { signatureVerify } from '@polkadot/util-crypto';
import type { SignerOptions } from '@polkadot/api-base/types';
import { createTestDb } from './helpers/db.ts';
import * as mainchain from '../stores/mainchain.ts';
import { defaultWalletData, WalletType, type IWallet } from '../lib/Wallet.ts';

const argonAddress = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

describe('MoveCapital', () => {
  it.for([
    { target: 750n, amount: 0n, direction: MoveFrom.DefaultArgon, selfFunded: false },
    { target: 900n, amount: 150n, direction: MoveFrom.DefaultArgon, selfFunded: false },
    { target: 600n, amount: 150n, direction: MoveFrom.MiningBot, selfFunded: true },
    { target: 525n, amount: 224n, direction: MoveFrom.MiningBot, selfFunded: false },
    { target: 526n, amount: 224n, direction: MoveFrom.MiningBot, selfFunded: false },
    { target: 525n, amount: 222n, direction: MoveFrom.MiningBot, selfFunded: true, returnMicronots: 50n },
    { target: 525n, amount: undefined, direction: MoveFrom.MiningBot, selfFunded: false, freeMicrogons: 1n },
    {
      target: 525n,
      amount: undefined,
      direction: MoveFrom.MiningBot,
      selfFunded: false,
      freeMicrogons: 2n,
      returnMicronots: 50n,
    },
  ])(
    'moves only wallet funds when the allocation includes escrowed bids ($target)',
    async ({ target, amount, direction, selfFunded, returnMicronots = 0n, freeMicrogons = 225n }) => {
      const db = await createTestDb();
      const keys = WalletKeys.fromMnemonic('test test test test test test test test test test test junk');
      const transfer = (destination: string, value: bigint) => ({
        paymentInfo: async () => ({ partialFee: { toBigInt: () => 1n } }),
        hash: { toHex: () => `0x${'45'.repeat(32)}` },
        method: { toHuman: () => ({ destination, amount: value.toString() }) },
        nonce: { toNumber: () => 0 },
        era: { isMortalEra: false },
        send: async () => {
          throw new Error('Synthetic transport stopped after recording the transfer');
        },
      });
      const tx = Object.assign((value: unknown) => value, {
        balances: { transferAllowDeath: transfer },
        ownership: { transferAllowDeath: transfer },
        utility: {
          batchAll: (transfers: ReturnType<typeof transfer>[]) => ({
            ...transfers[0],
            paymentInfo: async () => ({ partialFee: { toBigInt: () => 3n } }),
            method: { toHuman: () => transfers.map(item => item.method.toHuman()) },
          }),
        },
      });
      const client = {
        tx,
        query: {
          system: {
            account: async (address: string) => ({
              data: { free: address === keys.miningBotAddress ? freeMicrogons : 1_000n },
            }),
          },
        },
        rpc: {
          system: { accountNextIndex: async () => ({ toNumber: () => 0 }) },
          chain: { getHeader: async () => ({ number: { toNumber: () => 1 } }) },
        },
      } as unknown as ArgonClient;
      const queryApi = {
        query: {
          system: {
            account: {
              multi: async () => [
                { data: { free: 1_000n, reserved: 0n } },
                { data: { free: freeMicrogons, reserved: 25n } },
              ],
            },
          },
          ownership: {
            account: {
              multi: async () => [
                { free: existentialDepositMicronots, reserved: 0n },
                { free: existentialDepositMicronots + returnMicronots, reserved: 0n },
              ],
            },
          },
          miningSlot: {
            bidsForNextSlotCohort: async () => [
              {
                accountId: selfFunded ? keys.miningBotAddress : '5SyntheticMiner',
                externalFundingAccount: selfFunded ? undefined : keys.miningBotAddress,
                bid: 500n,
                argonots: 0n,
                bidAtTick: 1,
              },
              {
                accountId: selfFunded ? '5SyntheticOtherMiner' : keys.miningBotAddress,
                externalFundingAccount: argonAddress,
                bid: 700n,
                argonots: 0n,
                bidAtTick: 1,
              },
            ],
          },
        },
      };
      const snapshotReader = vi.spyOn(mainchain, 'getBlockWatch').mockReturnValue({
        getLatestFinalizedSnapshot: async () => ({
          block: { blockNumber: 1, blockHash: `0x${'01'.repeat(32)}` },
          api: queryApi,
        }),
      } as unknown as BlockWatch);
      const chain = vi.spyOn(mainchain, 'getMainchainClient').mockResolvedValue(client);
      const sign = vi.spyOn(TxSubmitter.prototype, 'sign').mockImplementation(async function (this: TxSubmitter) {
        return this.tx;
      });
      const blockWatch = {
        start: async () => undefined,
        bestBlockHeader: { blockNumber: 1 },
        finalizedBlockHeader: { blockNumber: 1 },
        events: { on: () => () => undefined },
      } as unknown as BlockWatch;
      const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
      const moveCapital = new MoveCapital(keys, tracker, async () => {});
      try {
        const allocationChange = moveCapital.changeAllocation({
          miningActivityRevision: 47,
          targetMicrogons: target,
          targetMicronots: existentialDepositMicronots,
          sourceWallet: { ...defaultWalletData, type: WalletType.argon, address: keys.defaultArgonAddress },
          allocatedWallet: {
            ...defaultWalletData,
            type: WalletType.miningBot,
            address: keys.miningBotAddress,
            availableMicrogons: 0n,
            reservedMicrogons: 0n,
            availableMicronots: existentialDepositMicronots,
          },
          allocateFrom: MoveFrom.DefaultArgon,
          allocateTo: MoveTo.MiningBot,
        });
        if (amount === undefined) {
          await expect(allocationChange).rejects.toThrow(
            'Your wallet does not have enough ARGN to complete this move and pay the network fee.',
          );
          expect(await db.transactionsTable.fetchAll()).toEqual([]);
          expect(moveCapital.data.pendingAllocationChange).toBeUndefined();
          expect(moveCapital.data.isPreparingAllocation).toBe(false);
          expect(moveCapital.data.allocationSnapshot?.lockedMicrogons).toBe(525n);
          return;
        }
        const result = await allocationChange;
        const rows = await db.transactionsTable.fetchAll();
        if (amount === 0n) {
          expect(result).toBeUndefined();
          expect(rows).toEqual([]);
        } else {
          await expect(result!.waitForPostProcessing).rejects.toThrow('Synthetic transport stopped');
          expect(rows).toHaveLength(1);
          expect(rows[0].accountAddress).toBe(
            direction === MoveFrom.MiningBot ? keys.miningBotAddress : keys.defaultArgonAddress,
          );
          const assetsToMove = { [MoveToken.ARGN]: amount, ...(returnMicronots ? { ARGNOT: returnMicronots } : {}) };
          expect(rows[0].metadataJson).toMatchObject({
            moveFrom: direction,
            assetsToMove,
            allocationChange: {
              miningActivityRevision: 47,
              targetMicrogons: target,
              legs: [{ assetsToMove }],
            },
          });
          expect(moveCapital.getMiningCapitalRequest()).toMatchObject({
            expectedRevision: 47,
            notice: { allocationId: rows[0].metadataJson.allocationChange!.id, legCount: 1 },
          });
          const argonTransfer = {
            destination: direction === MoveFrom.MiningBot ? keys.defaultArgonAddress : keys.miningBotAddress,
            amount: amount.toString(),
          };
          expect(rows[0].extrinsicMethodJson).toEqual(
            returnMicronots
              ? [argonTransfer, { destination: keys.defaultArgonAddress, amount: returnMicronots.toString() }]
              : argonTransfer,
          );
        }
      } finally {
        await tracker.shutdown();
        snapshotReader.mockRestore();
        chain.mockRestore();
        sign.mockRestore();
        await db.close();
      }
    },
  );

  it('refreshes absolute capital after an external deposit while bot and wallet caches remain stale', async () => {
    const allocated = { availableMicrogons: 250n, availableMicronots: existentialDepositMicronots };
    const head = { blockNumber: 20 };
    const moveCapital = createMoveCapital({ allocated, committedMicrogons: 500n, head });
    const sourceWallet = { ...defaultWalletData, type: WalletType.argon, address: 'default-address' };
    const allocatedWallet = { ...defaultWalletData, type: WalletType.miningBot, address: 'mining-address' };
    await moveCapital.readAllocation({ sourceWallet, allocatedWallet });
    expect(moveCapital.data.allocationSnapshot?.microgons).toBe(750n);

    // The chain has completed a deposit; neither the paused bot nor the local wallet has refreshed.
    allocated.availableMicrogons = 400n;
    head.blockNumber = 21;
    await expect(
      moveCapital.changeAllocation({
        targetMicrogons: 900n,
        targetMicronots: existentialDepositMicronots,
        sourceWallet,
        allocatedWallet,
        allocateFrom: MoveFrom.DefaultArgon,
        allocateTo: MoveTo.MiningBot,
      }),
    ).resolves.toBeUndefined();
    expect(moveCapital.data.allocationSnapshot?.microgons).toBe(900n);
    expect(moveCapital.data.pendingAllocationChange).toBeUndefined();

    head.blockNumber = 20;
    allocated.availableMicrogons = 250n;
    await expect(
      moveCapital.changeAllocation({
        targetMicrogons: 900n,
        targetMicronots: existentialDepositMicronots,
        sourceWallet,
        allocatedWallet,
        allocateFrom: MoveFrom.DefaultArgon,
        allocateTo: MoveTo.MiningBot,
      }),
    ).rejects.toThrow('Mining capital is updating on the connected node');
    expect(moveCapital.data.allocationSnapshot?.microgons).toBe(900n);
    head.blockNumber = 22;
    allocated.availableMicrogons = 400n;

    const reader = vi.spyOn(mainchain.getBlockWatch(), 'getLatestFinalizedSnapshot');
    reader.mockRejectedValueOnce(new Error('Synthetic snapshot transport failure'));
    await expect(moveCapital.readAllocation({ sourceWallet, allocatedWallet })).rejects.toThrow(
      'Synthetic snapshot transport failure',
    );
    expect(moveCapital.data.allocationSnapshot?.microgons).toBe(900n);
    await moveCapital.readAllocation({ sourceWallet, allocatedWallet });
    expect(moveCapital.data.allocationSnapshot?.microgons).toBe(900n);
    reader.mockRestore();
  });

  it('rejects a non-Argon external destination before preparing a transfer', async () => {
    const moveCapital = createMoveCapital();

    await expect(
      moveCapital.sendToAddress({
        destinationAddress: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
        moveToken: MoveToken.ARGN,
        amount: 100n,
        availableMicrogons: 1_000n,
        availableMicronots: 0n,
      }),
    ).rejects.toThrow('Enter a valid Argon address.');
  });

  it('keeps the transfer fee out of the maximum external ARGN amount', async () => {
    const moveCapital = createMoveCapital();
    vi.spyOn(moveCapital, 'getTransferFee').mockResolvedValue(25n);

    await expect(
      moveCapital.getExternalTransferQuote({
        destinationAddress: argonAddress,
        moveToken: MoveToken.ARGN,
        availableMicrogons: 1_000n,
        availableMicronots: 0n,
      }),
    ).resolves.toEqual({ maximumAmount: 975n, transactionFeeMicrogons: 25n });
    await expect(
      moveCapital.getExternalTransferQuote({
        destinationAddress: argonAddress,
        moveToken: MoveToken.ARGN,
        availableMicrogons: 1_000n,
        availableMicronots: 0n,
        withdrawableAmount: 2_000n,
      }),
    ).resolves.toEqual({ maximumAmount: 2_975n, transactionFeeMicrogons: 25n });
  });

  it('requires enough ARGN to pay the network fee for an ARGNOT transfer', async () => {
    const moveCapital = createMoveCapital();
    vi.spyOn(moveCapital, 'getTransferFee').mockResolvedValue(101n);

    await expect(
      moveCapital.getExternalTransferQuote({
        destinationAddress: argonAddress,
        moveToken: MoveToken.ARGNOT,
        availableMicrogons: 100n,
        availableMicronots: 1_000_000_000n,
      }),
    ).rejects.toThrow('Your wallet does not have enough ARGN to pay the network fee.');
  });

  it('does not reduce an allocation below funds already reserved by its wallet', async () => {
    const moveCapital = createMoveCapital({ allocated: { reservedMicrogons: 100n, reservedMicronots: 100n } });

    await expect(
      moveCapital.changeAllocation({
        targetMicrogons: 99n,
        targetMicronots: 100n,
        sourceWallet: { availableMicronots: existentialDepositMicronots } as any,
        allocatedWallet: {
          availableMicrogons: 0n,
          reservedMicrogons: 100n,
          availableMicronots: 0n,
          reservedMicronots: 100n,
        } as any,
        allocateFrom: MoveFrom.DefaultArgon,
        allocateTo: MoveTo.MiningBot,
      }),
    ).rejects.toThrow(
      'Allocation cannot be lower than the ARGN currently reserved by this wallet or committed to bids.',
    );
  });

  it('keeps the ARGNOT existential deposit in the allocated wallet', async () => {
    const moveCapital = createMoveCapital({ allocated: { availableMicronots: existentialDepositMicronots * 2n } });
    const move = vi.spyOn(moveCapital, 'move').mockResolvedValue({} as TransactionInfo<ITransactionMoveMetadata>);

    await expect(
      moveCapital.changeAllocation({
        targetMicrogons: 0n,
        targetMicronots: existentialDepositMicronots - 1n,
        sourceWallet: { availableMicronots: existentialDepositMicronots } as any,
        allocatedWallet: {
          availableMicrogons: 0n,
          reservedMicrogons: 0n,
          availableMicronots: existentialDepositMicronots * 2n,
          reservedMicronots: 0n,
        } as any,
        allocateFrom: MoveFrom.DefaultArgon,
        allocateTo: MoveTo.MiningBot,
      }),
    ).rejects.toThrow('Each wallet must keep its minimum ARGNOT balance.');
    expect(move).not.toHaveBeenCalled();
  });

  it('keeps the ARGNOT existential deposit in the funding wallet', async () => {
    const moveCapital = createMoveCapital();
    const move = vi.spyOn(moveCapital, 'move').mockResolvedValue({} as TransactionInfo<ITransactionMoveMetadata>);

    await expect(
      moveCapital.changeAllocation({
        targetMicrogons: 0n,
        targetMicronots: 1n,
        sourceWallet: { availableMicronots: existentialDepositMicronots } as any,
        allocatedWallet: {
          availableMicrogons: 0n,
          reservedMicrogons: 0n,
          availableMicronots: 0n,
          reservedMicronots: 0n,
        } as any,
        allocateFrom: MoveFrom.DefaultArgon,
        allocateTo: MoveTo.MiningBot,
      }),
    ).rejects.toThrow('Each wallet must keep its minimum ARGNOT balance.');
    expect(move).not.toHaveBeenCalled();
  });

  it('returns ARGN first when the source wallet needs it to fund an ARGNOT allocation', async () => {
    const moveCapital = createMoveCapital({
      source: { availableMicronots: existentialDepositMicronots + 50n },
      allocated: { availableMicrogons: 200n },
    });
    const submitted = {} as TransactionInfo<ITransactionMoveMetadata>;
    const move = vi.spyOn(moveCapital, 'move').mockResolvedValue(submitted);
    vi.spyOn(moveCapital, 'getTransferFee').mockResolvedValue(1n);

    await expect(
      moveCapital.changeAllocation({
        targetMicrogons: 100n,
        targetMicronots: 50n,
        sourceWallet: { availableMicronots: existentialDepositMicronots + 50n } as any,
        allocatedWallet: {
          availableMicrogons: 200n,
          reservedMicrogons: 0n,
          availableMicronots: 0n,
          reservedMicronots: 0n,
        } as any,
        allocateFrom: MoveFrom.DefaultArgon,
        allocateTo: MoveTo.MiningBot,
      }),
    ).resolves.toBe(submitted);

    expect(move).toHaveBeenCalledWith(
      expect.objectContaining({
        moveFrom: MoveFrom.MiningBot,
        moveTo: MoveTo.DefaultArgon,
        assetsToMove: { [MoveToken.ARGN]: 100n },
        allocationChange: expect.objectContaining({
          legIndex: 0,
          legs: [
            {
              moveFrom: MoveFrom.MiningBot,
              moveTo: MoveTo.DefaultArgon,
              assetsToMove: { [MoveToken.ARGN]: 100n },
            },
            {
              moveFrom: MoveFrom.DefaultArgon,
              moveTo: MoveTo.MiningBot,
              assetsToMove: { [MoveToken.ARGNOT]: 50n },
            },
          ],
        }),
      }),
    );
  });

  it.for([false, true])(
    'publishes finalized capital before completing, including a result-read retry ($0)',
    async readFails => {
      const balance = { availableMicrogons: 750n };
      createMoveCapital({ allocated: balance });
      let releasePostRead!: () => void;
      const postReadBlocked = new Promise<void>(resolve => {
        releasePostRead = resolve;
      });
      const blockWatch = mainchain.getBlockWatch();
      const { api } = await blockWatch.getLatestFinalizedSnapshot();
      const getApi = vi.spyOn(blockWatch, 'getApi').mockImplementation(async block => {
        if (block.blockNumber !== 2 || block.blockHash !== `0x${'02'.repeat(32)}`) {
          throw new Error('Unexpected finalized block');
        }
        await postReadBlocked;
        if (readFails && getApi.mock.calls.length === 1) throw new Error('Synthetic finalized balance read failure');
        return api as unknown as Awaited<ReturnType<BlockWatch['getApi']>>;
      });
      let resolveFinalization!: (blockHash: Uint8Array) => void;
      const waitForFinalizedBlock = new Promise<Uint8Array>(resolve => {
        resolveFinalization = resolve;
      });
      const txResult = { waitForFinalizedBlock, isFinalized: false } as unknown as TxResult;
      const txInfo = new TransactionInfo<ITransactionMoveMetadata>({
        tx: {
          id: 1,
          status: TransactionStatus.Submitted,
          extrinsicType: ExtrinsicType.Transfer,
          accountAddress: 'default-address',
          isFinalized: false,
          metadataJson: {
            moveFrom: MoveFrom.DefaultArgon,
            moveTo: MoveTo.MiningBot,
            assetsToMove: { [MoveToken.ARGN]: 100n },
            allocationChange: {
              id: 'allocation-1',
              targetMicrogons: 100n,
              targetMicronots: 0n,
              legIndex: 0,
              legs: [
                {
                  moveFrom: MoveFrom.DefaultArgon,
                  moveTo: MoveTo.MiningBot,
                  assetsToMove: { [MoveToken.ARGN]: 100n },
                },
              ],
            },
          },
          createdAt: new Date(),
        } as ITransactionRecord<ITransactionMoveMetadata>,
        txResult,
      });
      const transactionTracker = {
        data: { txInfos: [txInfo] },
        pendingBlockTxInfosAtLoad: [txInfo],
        load: vi.fn().mockResolvedValue(undefined),
        getTxAttemptState: vi.fn(async () =>
          txResult.isFinalized ? TxAttemptState.Finalized : TxAttemptState.Pending,
        ),
      } as unknown as TransactionTracker;
      const moveCapital = new MoveCapital({} as WalletKeys, transactionTracker, async () => {});
      moveCapital.data = Vue.shallowReactive(moveCapital.data);
      await moveCapital.readAllocation({
        sourceWallet: { address: 'default-address' },
        allocatedWallet: { address: 'mining-address' },
      });
      const observedPendingIds: (number | undefined)[] = [];
      const observedCompletedCapital: (bigint | undefined)[] = [];
      const stopObserving = Vue.watch(
        () => moveCapital.data.pendingAllocationChange,
        pending => {
          observedPendingIds.push(pending?.tx.id);
          if (!pending) observedCompletedCapital.push(moveCapital.data.allocationSnapshot?.microgons);
        },
        { immediate: true },
      );

      await moveCapital.load();
      expect(moveCapital.data.pendingAllocationChange).toBe(txInfo);
      expect(moveCapital.data.latestAllocationChange).toBe(txInfo);

      txResult.isFinalized = true;
      txResult.blockNumber = 2;
      txInfo.tx.blockHash = `0x${'02'.repeat(32)}`;
      resolveFinalization(hexToU8a(txInfo.tx.blockHash));
      await vi.waitFor(() => expect(getApi).toHaveBeenCalled());
      expect(moveCapital.data.pendingAllocationChange).toBe(txInfo);
      expect(moveCapital.data.allocationSnapshot?.microgons).toBe(750n);
      balance.availableMicrogons = 850n;
      releasePostRead();
      if (readFails) {
        await expect(txInfo.waitForPostProcessing).rejects.toThrow('Synthetic finalized balance read failure');
        await vi.waitFor(() =>
          expect(moveCapital.data.allocationError).toBe('Synthetic finalized balance read failure'),
        );
        expect(moveCapital.data.allocationSnapshot?.microgons).toBe(750n);
        expect(moveCapital.data.pendingAllocationChange).toBe(txInfo);
        await moveCapital.retryAllocationChange({ allocationId: 'allocation-1' });
      }
      await txInfo.waitForPostProcessing;
      await Vue.nextTick();

      expect(txInfo.tx.isFinalized).toBe(false);
      expect(moveCapital.data.pendingAllocationChange).toBeUndefined();
      expect(observedPendingIds.at(-1)).toBeUndefined();
      expect(observedPendingIds).toContain(1);
      expect(observedCompletedCapital[0]).toBe(750n);
      expect(observedCompletedCapital.at(-1)).toBe(850n);
      expect(moveCapital.data.latestAllocationChange).toBe(txInfo);
      expect(moveCapital.data.allocationError).toBeUndefined();
      stopObserving();
      getApi.mockRestore();
    },
  );

  it('restores the error from a failed allocation leg', async () => {
    const allocationChange = {
      id: 'allocation-1',
      targetMicrogons: 50n,
      targetMicronots: 50n,
      legIndex: 0,
      legs: [
        {
          moveFrom: MoveFrom.DefaultArgon,
          moveTo: MoveTo.MiningBot,
          assetsToMove: { [MoveToken.ARGN]: 50n },
        },
        {
          moveFrom: MoveFrom.MiningBot,
          moveTo: MoveTo.DefaultArgon,
          assetsToMove: { [MoveToken.ARGNOT]: 50n },
        },
      ],
    };
    const root = {
      tx: {
        id: 1,
        extrinsicType: ExtrinsicType.Transfer,
        isFinalized: true,
        followOnTxId: 2,
        metadataJson: { ...allocationChange.legs[0], allocationChange },
      },
      txResult: {},
      hasPendingPostProcessing: false,
    } as unknown as TransactionInfo<ITransactionMoveMetadata>;
    const failedLeg = {
      tx: {
        id: 2,
        extrinsicType: ExtrinsicType.Transfer,
        isFinalized: true,
        blockExtrinsicErrorJson: { message: 'ARGNOT return failed.' },
        metadataJson: {
          ...allocationChange.legs[1],
          allocationChange: { ...allocationChange, legIndex: 1 },
        },
      },
      txResult: { extrinsicError: new Error('ARGNOT return failed.') },
      hasPendingPostProcessing: false,
    } as unknown as TransactionInfo<ITransactionMoveMetadata>;
    const moveCapital = new MoveCapital(
      { defaultArgonAddress: 'default-address' } as WalletKeys,
      {
        data: { txInfos: [failedLeg, root] },
        pendingBlockTxInfosAtLoad: [],
        load: vi.fn().mockResolvedValue(undefined),
      } as unknown as TransactionTracker,
      async () => {},
    );

    await moveCapital.load();

    expect(moveCapital.data.pendingAllocationChange).toBeUndefined();
    expect(moveCapital.data.allocationError).toBe('ARGNOT return failed.');
  });

  it('does not report an external transfer failure as an allocation failure', async () => {
    const transferError = new Error('External transfer failed.');
    const txInfo = new TransactionInfo<ITransactionMoveMetadata>({
      tx: {
        id: 1,
        status: TransactionStatus.Submitted,
        extrinsicType: ExtrinsicType.Transfer,
        isFinalized: false,
        metadataJson: {
          moveFrom: MoveFrom.DefaultArgon,
          moveTo: MoveTo.External,
          externalAddress: argonAddress,
          assetsToMove: { [MoveToken.ARGN]: 100n },
        },
        createdAt: new Date(),
      } as ITransactionRecord<ITransactionMoveMetadata>,
      txResult: {
        waitForFinalizedBlock: Promise.reject(transferError),
        isFinalized: false,
      } as unknown as TxResult,
    });
    const moveCapital = new MoveCapital(
      {} as WalletKeys,
      {
        data: { txInfos: [txInfo] },
        pendingBlockTxInfosAtLoad: [txInfo],
        load: vi.fn().mockResolvedValue(undefined),
      } as unknown as TransactionTracker,
      async () => {},
    );

    await moveCapital.load();
    await expect(txInfo.waitForPostProcessing).rejects.toThrow(transferError.message);
    await Promise.resolve();

    expect(moveCapital.data.allocationError).toBeUndefined();
  });

  it.for(['send', 'prepare'] as const)(
    'continues a missing allocation leg after restart ($0 failure)',
    async failureAt => {
      const db = await createTestDb();
      const mnemonic = 'test test test test test test test test test test test junk';
      const keys = WalletKeys.fromMnemonic(mnemonic);
      const authenticate = vi.fn(async () => {
        throw new Error('Internal allocation must not prompt');
      });
      const allocationChange: IAllocationChange = {
        id: 'allocation-1',
        targetMicrogons: 50n,
        targetMicronots: 50n,
        legIndex: 0,
        legs: [
          {
            moveFrom: MoveFrom.DefaultArgon,
            moveTo: MoveTo.MiningBot,
            assetsToMove: { [MoveToken.ARGN]: 50n },
          },
          {
            moveFrom: MoveFrom.MiningBot,
            moveTo: MoveTo.DefaultArgon,
            assetsToMove: { [MoveToken.ARGNOT]: 50n },
          },
        ],
      };
      const first = await db.transactionsTable.insert({
        extrinsicHash: `0x${'01'.repeat(32)}`,
        extrinsicMethodJson: {},
        metadataJson: { ...allocationChange.legs[0], allocationChange },
        extrinsicType: ExtrinsicType.Transfer,
        accountAddress: keys.defaultArgonAddress,
        submittedAtBlockHeight: 1,
        submittedAtTime: new Date(),
        txNonce: 0,
      });
      const block = { blockNumber: 1, blockHash: `0x${'10'.repeat(32)}`, blockTime: new Date() };
      await db.transactionsTable.recordInBlock(first, {
        ...block,
        tip: 0n,
        feePlusTip: 1n,
        extrinsicIndex: 0,
        transactionEvents: [],
      });
      await db.transactionsTable.markFinalized(first, block);

      const payload = '0x010203';
      const signatures: { signature: string; address: string }[] = [];
      let failPreparation = failureAt === 'prepare';
      const extrinsic = {
        paymentInfo: async () => {
          if (failPreparation) throw new Error('Synthetic fee service unavailable');
          return { partialFee: { toBigInt: () => 1n } };
        },
        signAsync: async (keypair: KeyringPair, options: SignerOptions) => {
          const address = keypair.address;
          const signature = u8aToHex(keypair.sign(hexToU8a(payload), { withType: true }));
          signatures.push({ signature, address });
          return {
            hash: { toHex: () => `0x${'02'.repeat(32)}` },
            method: { toHuman: () => ({}) },
            nonce: { toNumber: () => 0 },
            era: options.era,
            send: async () => {
              throw new Error('Chain rejected the follow-on');
            },
          };
        },
      };
      const tx = Object.assign((value: unknown) => value, {
        ownership: { transferAllowDeath: () => extrinsic },
        balances: { transferAllowDeath: () => extrinsic },
      });
      const client = {
        tx,
        registry: getOfflineRegistry(),
        consts: { system: { blockHashCount: 256 } },
        derive: { tx: { signingInfo: async () => ({ nonce: 0, mortalLength: 64 }) } },
        query: { system: { account: async () => ({ data: { free: 1_000n } }) } },
        rpc: {
          system: { accountNextIndex: async () => ({ toNumber: () => 0 }) },
          chain: { getHeader: async () => ({ number: { toNumber: () => 2 } }) },
        },
      } as unknown as ArgonClient;
      const chain = vi.spyOn(mainchain, 'getMainchainClient').mockResolvedValue(client);
      const blockWatch = {
        start: async () => undefined,
        bestBlockHeader: block,
        finalizedBlockHeader: block,
        events: { on: () => () => undefined },
      } as unknown as BlockWatch;
      const tracker = new TransactionTracker(Promise.resolve(db), blockWatch);
      const moveCapital = new MoveCapital(keys, tracker, authenticate);
      try {
        await moveCapital.load();
        if (failPreparation) {
          await vi.waitFor(() => expect(moveCapital.data.allocationError).toBe('Synthetic fee service unavailable'));
          const root = moveCapital.data.pendingAllocationChange!;
          expect(root.tx.isFinalized).toBe(true);
          expect(await db.transactionsTable.fetchAll()).toMatchObject([{ id: first.id, isFinalized: true }]);
          expect(await db.transactionsTable.fetchAll()).toHaveLength(1);
          await expect(moveCapital.retryAllocationChange({ allocationId: 'superseded-allocation' })).rejects.toThrow(
            'no longer available',
          );
          failPreparation = false;
          const retries = await Promise.allSettled([
            moveCapital.retryAllocationChange({ allocationId: allocationChange.id }),
            moveCapital.retryAllocationChange({ allocationId: allocationChange.id }),
          ]);
          expect(retries).toEqual([
            { status: 'rejected', reason: expect.objectContaining({ message: 'Chain rejected the follow-on' }) },
            { status: 'rejected', reason: expect.objectContaining({ message: 'Chain rejected the follow-on' }) },
          ]);
          expect(moveCapital.data.latestAllocationChange).toBe(root);
        }
        await vi.waitFor(() => expect(moveCapital.data.allocationError).toBe('Chain rejected the follow-on'));
        expect(moveCapital.data.pendingAllocationChange).toBeUndefined();
        expect(authenticate).not.toHaveBeenCalled();
        expect(signatures).toHaveLength(1);
        expect(signatureVerify(payload, signatures[0].signature, keys.miningBotAddress).isValid).toBe(true);
        await tracker.data.txInfos.find(info => info.tx.id === first.id)!.followOnTxInfo;
        const rows = await db.transactionsTable.fetchAll();
        expect(rows).toHaveLength(2);
        expect(rows.find(row => row.id === first.id)?.followOnTxId).toBe(rows.find(row => row.id !== first.id)?.id);
        expect(rows.find(row => row.id !== first.id)?.submissionErrorJson?.message).toBe(
          'Chain rejected the follow-on',
        );
      } finally {
        await tracker.shutdown();
        chain.mockRestore();
        await db.close();
      }
    },
  );

  it('replaces the active allocation leg after restart', async () => {
    const allocationChange: IAllocationChange = {
      id: 'allocation-1',
      targetMicrogons: 50n,
      targetMicronots: 0n,
      legIndex: 0,
      legs: [
        {
          moveFrom: MoveFrom.DefaultArgon,
          moveTo: MoveTo.MiningBot,
          assetsToMove: { [MoveToken.ARGN]: 50n },
        },
      ],
    };
    const expiredLeg = createAllocationTransaction(1, allocationChange, false);
    const transactionTracker = {
      data: { txInfos: [expiredLeg] },
      pendingBlockTxInfosAtLoad: [],
      load: vi.fn().mockResolvedValue(undefined),
      getTxAttemptState: vi.fn().mockResolvedValue(TxAttemptState.Replace),
    } as unknown as TransactionTracker;
    const moveCapital = new MoveCapital({} as WalletKeys, transactionTracker, async () => {});
    const move = vi.spyOn(moveCapital, 'move').mockResolvedValue(expiredLeg);

    await moveCapital.load();

    expect(move).toHaveBeenCalledWith({
      ...allocationChange.legs[0],
      allocationChange,
      client: undefined,
    });
    expect(moveCapital.data.pendingAllocationChange).toBe(expiredLeg);
  });
});

function createMoveCapital({
  source = {},
  allocated = {},
  committedMicrogons = 0n,
  head = { blockNumber: 1 },
}: {
  source?: Partial<IWallet>;
  allocated?: Partial<IWallet>;
  committedMicrogons?: bigint;
  head?: { blockNumber: number };
} = {}) {
  const balances = () => [
    { ...defaultWalletData, availableMicronots: existentialDepositMicronots, ...source },
    { ...defaultWalletData, ...allocated },
  ];
  const api = {
    query: {
      system: {
        account: {
          multi: async () =>
            balances().map(balance => ({
              data: { free: balance.availableMicrogons, reserved: balance.reservedMicrogons },
            })),
        },
      },
      ownership: {
        account: {
          multi: async () =>
            balances().map(balance => ({ free: balance.availableMicronots, reserved: balance.reservedMicronots })),
        },
      },
      miningSlot: {
        bidsForNextSlotCohort: async () => [
          {
            accountId: '5SyntheticMiner',
            externalFundingAccount: 'mining-address',
            bid: committedMicrogons,
            argonots: 0n,
            bidAtTick: 1,
          },
        ],
      },
    },
  };
  vi.spyOn(mainchain, 'getBlockWatch').mockReturnValue({
    getApi: async () => api,
    getLatestFinalizedSnapshot: async () => ({
      block: { blockNumber: head.blockNumber, blockHash: `0x${head.blockNumber.toString(16).padStart(64, '0')}` },
      api,
    }),
  } as unknown as BlockWatch);
  return new MoveCapital(
    {
      defaultArgonAddress: 'default-address',
      miningBotAddress: 'mining-address',
    } as any,
    {
      data: { txInfos: [] },
      pendingBlockTxInfosAtLoad: [],
      load: vi.fn().mockResolvedValue(undefined),
    } as any,
    async () => {},
  );
}

function createAllocationTransaction(
  id: number,
  allocationChange: IAllocationChange,
  isFinalized = true,
): TransactionInfo<ITransactionMoveMetadata> {
  const leg = allocationChange.legs[allocationChange.legIndex];
  return new TransactionInfo<ITransactionMoveMetadata>({
    tx: {
      id,
      status: TransactionStatus.Submitted,
      extrinsicType: ExtrinsicType.Transfer,
      isFinalized,
      metadataJson: { ...leg, allocationChange },
      createdAt: new Date(),
    } as ITransactionRecord<ITransactionMoveMetadata>,
    txResult: {
      waitForFinalizedBlock: isFinalized ? Promise.resolve() : new Promise(() => undefined),
      isFinalized,
    } as unknown as TxResult,
  });
}
