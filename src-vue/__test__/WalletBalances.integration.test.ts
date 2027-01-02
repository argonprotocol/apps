import { integrationNetwork as sharedNetwork } from '@argonprotocol/apps-core/__test__/integration.setup.ts';
import { teardown } from '@argonprotocol/testing';
import {
  AccountActivityKind,
  createDeferred,
  Currency,
  MainchainClients,
  NetworkConfig,
  TxSubmitter,
  TxSigner,
} from '@argonprotocol/apps-core';
import { it, beforeAll, afterAll, describe, expect, inject, vi } from 'vitest';
import { integrationAccountUri } from '@argonprotocol/apps-core/__test__/integrationNetwork.ts';
import { createTestDb } from './helpers/db.ts';
import { setMainchainClients } from '../stores/mainchain.ts';
import { waitFor } from '@argonprotocol/apps-core/__test__/helpers/waitFor.ts';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { type IIndexedWalletActivityBlock, WalletHistoryRecovery } from '../lib/recovery/WalletHistory.ts';
import { createTestWallet } from './helpers/wallet.ts';
import { Keyring } from '@argonprotocol/mainchain';
import { BlockWatch } from '@argonprotocol/apps-core/src/BlockWatch.ts';
import { SyncStateKeys } from '../lib/db/SyncStateTable.ts';
import { WalletForArgon } from '../lib/WalletForArgon.ts';

const skipE2E = Boolean(JSON.parse(process.env.SKIP_E2E ?? '0'));
const custodyFlowActivityMask = AccountActivityKind.Transfer | AccountActivityKind.Crosschain;

async function addIndexedBlocks(
  blockWatch: BlockWatch,
  indexedBlocks: Map<number, IIndexedWalletActivityBlock>,
  blockNumbers: number[],
): Promise<void> {
  for (const blockNumber of blockNumbers) {
    const header = await blockWatch.getHeader(blockNumber);
    const api = await blockWatch.getApi(header);
    indexedBlocks.set(blockNumber, {
      blockNumber,
      blockHash: header.blockHash,
      specVersion: api.runtimeVersion.specVersion.toNumber(),
      activityMask: AccountActivityKind.Transfer,
    });
  }
}

describe
  .skipIf(skipE2E)
  .sequential('Wallet balances monitoring tests', { timeout: 120e3, shuffle: false, retry: 0 }, () => {
    let clients: MainchainClients;
    let mainchainUrl: string;
    let transferBlocks: number[] = [];
    const runId = inject('argonIntegrationRunId');
    const accountUri = integrationAccountUri(runId, import.meta.filename, 'funded');
    const { walletKeys, operationalAccount } = createTestWallet(
      integrationAccountUri(runId, import.meta.filename, 'wallet'),
    );

    beforeAll(async () => {
      mainchainUrl = sharedNetwork.archiveUrl;
      clients = new MainchainClients(mainchainUrl);
      setMainchainClients(clients);
    });

    afterAll(async () => {
      await clients.disconnect();
      await teardown();
    });

    it.sequential('should track balances', async () => {
      const client = await clients.get(false);
      const db = await createTestDb();
      const blockWatch = new BlockWatch(clients);
      const walletsForArgon = new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency: new Currency(clients),
      });
      try {
        await walletsForArgon.load();
        const onBalanceChange = vi.fn();
        const didGetOperationalBalance = createDeferred();
        walletsForArgon.events.on('balance-change', (balanceChange, type) => {
          onBalanceChange(type);
          if (type === 'operational' && balanceChange.availableMicrogons === 5_000_000n) {
            didGetOperationalBalance.resolve();
          }
        });
        expect(walletsForArgon.operationalWallet.totalMicrogons).toBe(0n);
        expect(walletsForArgon.defaultArgonWallet.totalMicrogons).toBe(0n);

        const alice = new Keyring({ type: 'sr25519' }).addFromUri(accountUri);
        const result = await new TxSubmitter(
          client,
          client.tx.balances.transferKeepAlive(operationalAccount.address, 5_000_000n),
          new TxSigner(alice),
        ).submit();
        await result.waitForInFirstBlock;
        await expect(didGetOperationalBalance.promise).resolves.toBeUndefined();
        expect(walletsForArgon.operationalWallet.availableMicrogons).toBe(5_000_000n);
        expect(onBalanceChange).toHaveBeenCalledWith('operational');
        expect(walletsForArgon.defaultArgonWallet.totalMicrogons).toBe(0n);
        const finalizedHash = await result.waitForFinalizedBlock;
        const finalizedHeader = await client.rpc.chain.getHeader(finalizedHash);
        transferBlocks = [finalizedHeader.number.toNumber()];
        if (!walletsForArgon.finalizedBlock || walletsForArgon.finalizedBlock.blockNumber < result.blockNumber!) {
          await new Promise(resolve => {
            const unsub = walletsForArgon.events.on('sync:finalized', h => {
              if (h.blockNumber >= result.blockNumber!) {
                resolve(null);
                unsub();
              }
            });
          });
        }
        expect(walletsForArgon.operationalWallet.availableMicrogons).toBe(5_000_000n);
      } finally {
        await walletsForArgon.close();
        blockWatch.stop();
        await db.close();
      }
    });

    it.sequential('should recover wallet balances on restart', async () => {
      const db = await createTestDb();
      const blockWatch = new BlockWatch(clients);
      const currency = new Currency(clients);
      const walletsForArgon = new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
      });
      const legacyMiningHoldWallet = new WalletForArgon(
        'miningBot',
        walletKeys.legacyMiningHoldAddress,
        Promise.resolve(db),
      );
      const onRecovered = vi.fn();
      const walletHistoryRecovery = new WalletHistoryRecovery({
        walletReceiptsOwner: walletsForArgon,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
        recoveryWallets: [
          walletsForArgon.defaultArgonWallet,
          legacyMiningHoldWallet,
          walletsForArgon.operationalWallet,
        ],
        ownedAddresses: [...walletsForArgon.addresses, walletKeys.legacyMiningHoldAddress],
        onRecovered,
      });
      const fetchMainchainRatesAtBlock = vi.spyOn(Currency.prototype, 'fetchMainchainRatesAtBlock');
      try {
        await blockWatch.start();
        await waitFor(
          15_000,
          'recovery source includes the finalized transfer',
          async () => blockWatch.finalizedBlockHeader.blockNumber >= Math.max(...transferBlocks),
        );
        const recoveryTarget = blockWatch.finalizedBlockHeader.blockNumber;
        const spy = vi
          .spyOn(walletHistoryRecovery, 'findActivityBlocks')
          .mockImplementation(async (address, blocks) => {
            if (address === walletKeys.operationalAddress) await addIndexedBlocks(blockWatch, blocks, transferBlocks);
            return { asOfBlock: recoveryTarget, definitionVersion: 1 };
          });
        await walletHistoryRecovery.prepare();
        await walletHistoryRecovery.recoverNow(recoveryTarget);

        expect(spy).toHaveBeenCalledTimes(3);
        await expect(db.syncStateTable.get(SyncStateKeys.WalletHistory)).resolves.toEqual({
          recoveryVersion: 1,
          asOfBlock: recoveryTarget,
          scannedThroughBlock: recoveryTarget,
          gaps: [],
          addresses: [...new Set([...walletsForArgon.addresses, walletKeys.legacyMiningHoldAddress])].sort(),
          activityMasks: {
            [walletKeys.defaultArgonAddress]: custodyFlowActivityMask,
            [walletKeys.legacyMiningHoldAddress]: custodyFlowActivityMask,
            [walletKeys.operationalAddress]: custodyFlowActivityMask,
          },
          definitionVersion: 1,
        });
        const transfers = await db.walletTransfersTable.fetchAll();
        expect(transfers.length).toBeGreaterThan(0);
        expect(onRecovered).toHaveBeenCalledOnce();
        expect(onRecovered).toHaveBeenCalledWith({
          transfers: db.walletTransfersTable.revision,
          argonotCustody: db.walletTransfersTable.argonotCustodyRevision,
          asOfBlock: recoveryTarget,
        });
        expect(transfers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              walletAddress: walletKeys.operationalAddress,
              amount: 5_000_000n,
              currency: 'argon',
              transferType: 'transfer',
              isInternal: false,
            }),
          ]),
        );
        expect(fetchMainchainRatesAtBlock).toHaveBeenCalled();
      } finally {
        fetchMainchainRatesAtBlock.mockRestore();
        await walletHistoryRecovery.close();
        await walletsForArgon.close();
        blockWatch.stop();
        await db.close();
      }
    });

    it.sequential('should keep the current wallet balance visible while catching up history', async () => {
      const db = await createTestDb();
      const blockWatch = new BlockWatch(clients);
      const currency = new Currency(clients);
      const walletsForArgon = new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
      });
      const legacyMiningHoldWallet = new WalletForArgon(
        'miningBot',
        walletKeys.legacyMiningHoldAddress,
        Promise.resolve(db),
      );
      const walletHistoryRecovery = new WalletHistoryRecovery({
        walletReceiptsOwner: walletsForArgon,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
        recoveryWallets: [
          walletsForArgon.defaultArgonWallet,
          legacyMiningHoldWallet,
          walletsForArgon.operationalWallet,
        ],
        ownedAddresses: [...walletsForArgon.addresses, walletKeys.legacyMiningHoldAddress],
      });
      const resumeRecovery = createDeferred<void>();
      try {
        const spy = vi
          .spyOn(walletHistoryRecovery, 'findActivityBlocks')
          .mockImplementation(async (address, blocks) => {
            await resumeRecovery.promise;
            if (address === walletKeys.operationalAddress) await addIndexedBlocks(blockWatch, blocks, transferBlocks);
            return { asOfBlock: blockWatch.finalizedBlockHeader.blockNumber, definitionVersion: 1 };
          });
        const visibleOperationalBalances: bigint[] = [];
        walletsForArgon.events.on('balance-change', (balanceChange, type) => {
          if (type === 'operational') {
            visibleOperationalBalances.push(balanceChange.availableMicrogons);
          }
        });

        await walletsForArgon.load();
        await walletHistoryRecovery.prepare();
        const recoveryTarget = blockWatch.finalizedBlockHeader.blockNumber;
        const recovery = walletHistoryRecovery.recoverNow(recoveryTarget);

        await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(3));
        expect(visibleOperationalBalances).toEqual([5_000_000n]);
        expect(walletsForArgon.operationalWallet.totalMicrogons).toBe(5_000_000n);

        await waitFor(15_000, 'live finality to advance during history recovery', () => {
          return blockWatch.finalizedBlockHeader.blockNumber > recoveryTarget;
        });
        resumeRecovery.resolve();
        await recovery;
        const state = await db.syncStateTable.get(SyncStateKeys.WalletHistory);
        expect(state?.asOfBlock).toBe(recoveryTarget);
        expect(walletsForArgon.operationalWallet.totalMicrogons).toBe(5_000_000n);
        expect(visibleOperationalBalances).toEqual([5_000_000n]);
        const visibleHistory = walletsForArgon
          .getLoadEvents('balance-change')
          .filter(([, type]) => type === 'operational');
        expect(visibleHistory).toHaveLength(1);
      } finally {
        resumeRecovery.resolve();
        await walletHistoryRecovery.close();
        await walletsForArgon.close();
        blockWatch.stop();
        await db.close();
      }
    });

    it.sequential('keeps current balances ready and retries a failed wallet history range', async () => {
      const db = await createTestDb();
      const blockWatch = new BlockWatch(clients);
      const currency = new Currency(clients);
      const walletsForArgon = new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
      });
      const legacyMiningHoldWallet = new WalletForArgon(
        'miningBot',
        walletKeys.legacyMiningHoldAddress,
        Promise.resolve(db),
      );
      const walletHistoryRecovery = new WalletHistoryRecovery({
        walletReceiptsOwner: walletsForArgon,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
        recoveryWallets: [
          walletsForArgon.defaultArgonWallet,
          legacyMiningHoldWallet,
          walletsForArgon.operationalWallet,
        ],
        ownedAddresses: [...walletsForArgon.addresses, walletKeys.legacyMiningHoldAddress],
      });
      try {
        let shouldFail = true;
        const lookup = vi.spyOn(walletHistoryRecovery, 'findActivityBlocks').mockImplementation(async address => {
          if (shouldFail && address === walletKeys.operationalAddress) throw new Error('indexer unavailable');
          return { asOfBlock: blockWatch.finalizedBlockHeader.blockNumber, definitionVersion: 1 };
        });

        await walletsForArgon.load();
        await walletHistoryRecovery.prepare();
        const targetBlock = blockWatch.finalizedBlockHeader.blockNumber;
        await expect(walletHistoryRecovery.recoverNow(targetBlock)).rejects.toThrow('indexer unavailable');

        expect(walletsForArgon.operationalWallet.totalMicrogons).toBe(5_000_000n);
        expect(lookup.mock.calls.map(([, , blockRange]) => blockRange)).toEqual([
          [0, targetBlock],
          [0, targetBlock],
          [0, targetBlock],
        ]);
        await expect(db.syncStateTable.get(SyncStateKeys.WalletHistory)).resolves.toEqual({
          recoveryVersion: 1,
          asOfBlock: 0,
          addresses: [...new Set([...walletsForArgon.addresses, walletKeys.legacyMiningHoldAddress])].sort(),
          activityMasks: {
            [walletKeys.defaultArgonAddress]: custodyFlowActivityMask,
            [walletKeys.legacyMiningHoldAddress]: custodyFlowActivityMask,
            [walletKeys.operationalAddress]: custodyFlowActivityMask,
          },
        });

        shouldFail = false;
        await walletHistoryRecovery.recoverNow(targetBlock, true);

        expect(lookup.mock.calls.slice(3).map(([, , blockRange]) => blockRange)).toEqual([
          [0, targetBlock],
          [0, targetBlock],
          [0, targetBlock],
        ]);
        await expect(db.syncStateTable.get(SyncStateKeys.WalletHistory)).resolves.toEqual({
          recoveryVersion: 1,
          asOfBlock: targetBlock,
          scannedThroughBlock: targetBlock,
          gaps: [],
          addresses: [...new Set([...walletsForArgon.addresses, walletKeys.legacyMiningHoldAddress])].sort(),
          activityMasks: {
            [walletKeys.defaultArgonAddress]: custodyFlowActivityMask,
            [walletKeys.legacyMiningHoldAddress]: custodyFlowActivityMask,
            [walletKeys.operationalAddress]: custodyFlowActivityMask,
          },
          definitionVersion: 1,
        });
      } finally {
        await walletHistoryRecovery.close();
        await walletsForArgon.close();
        blockWatch.stop();
        await db.close();
      }
    });

    it.sequential('uses the lowest safe indexer checkpoint across owned accounts', async () => {
      const db = await createTestDb();
      const blockWatch = new BlockWatch(clients);
      const currency = new Currency(clients);
      const walletsForArgon = new WalletsForArgon({
        walletKeys,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
      });
      const legacyMiningHoldWallet = new WalletForArgon(
        'miningBot',
        walletKeys.legacyMiningHoldAddress,
        Promise.resolve(db),
      );
      const walletHistoryRecovery = new WalletHistoryRecovery({
        walletReceiptsOwner: walletsForArgon,
        dbPromise: Promise.resolve(db),
        blockWatch,
        currency,
        recoveryWallets: [
          walletsForArgon.defaultArgonWallet,
          legacyMiningHoldWallet,
          walletsForArgon.operationalWallet,
        ],
        ownedAddresses: [...walletsForArgon.addresses, walletKeys.legacyMiningHoldAddress],
      });
      try {
        await blockWatch.start();
        const targetBlock = blockWatch.finalizedBlockHeader.blockNumber;
        const safeBlocks = new Map([
          [walletKeys.defaultArgonAddress, targetBlock],
          [walletKeys.operationalAddress, targetBlock - 1],
          [walletKeys.legacyMiningHoldAddress, targetBlock - 2],
        ]);
        const lookup = vi.spyOn(walletHistoryRecovery, 'findActivityBlocks').mockImplementation(async address => {
          return { asOfBlock: safeBlocks.get(address)!, definitionVersion: 1 };
        });

        await walletHistoryRecovery.prepare();
        await walletHistoryRecovery.recoverNow(targetBlock);

        expect(lookup).toHaveBeenCalledTimes(3);
        await expect(db.syncStateTable.get(SyncStateKeys.WalletHistory)).resolves.toEqual({
          recoveryVersion: 1,
          asOfBlock: targetBlock - 2,
          scannedThroughBlock: targetBlock - 2,
          gaps: [],
          addresses: [...new Set([...walletsForArgon.addresses, walletKeys.legacyMiningHoldAddress])].sort(),
          activityMasks: {
            [walletKeys.defaultArgonAddress]: custodyFlowActivityMask,
            [walletKeys.legacyMiningHoldAddress]: custodyFlowActivityMask,
            [walletKeys.operationalAddress]: custodyFlowActivityMask,
          },
          definitionVersion: 1,
        });
      } finally {
        await walletHistoryRecovery.close();
        await walletsForArgon.close();
        blockWatch.stop();
        await db.close();
      }
    });
  });
