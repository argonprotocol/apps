import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { type BlockWatch, Currency, type IBlockHeaderInfo } from '@argonprotocol/apps-core';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { WalletKeys } from '../lib/WalletKeys.ts';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { useWallets } from '../stores/wallets.ts';
import { useMiningCapital } from '../stores/miningCapital.ts';
import { createTestDb } from './helpers/db.ts';
import { createTestCall } from './helpers/wallet.ts';

vi.mock('../stores/wallets.ts', () => ({ useWallets: vi.fn() }));

beforeAll(() => cryptoWaitReady());
afterEach(() => vi.restoreAllMocks());

describe('recorded mining wallet capital', () => {
  it('keeps deposits and withdrawals separate across live collection and older recovered transfers', async () => {
    const db = await createTestDb();
    const getEventsWithSpec = vi.fn<BlockWatch['getEventsWithSpec']>();
    const registry = getOfflineRegistry();
    const extrinsic = registry.createType('Extrinsic', {
      method: createTestCall(registry, 'System', 'remark', { remark: '0x' }),
    });
    const prices = { USD: 1_000_000n, ARGNOT: 14_000_000n, BTC: 100_000_000_000n };
    const wallets = new WalletsForArgon({
      walletKeys: WalletKeys.fromMnemonic('test test test test test test test test test test test junk'),
      dbPromise: Promise.resolve(db),
      blockWatch: {
        getEventsWithSpec,
        getBlock: async () => ({ block: { extrinsics: [extrinsic, extrinsic, extrinsic] } }),
      } as unknown as BlockWatch,
      currency: { fetchMainchainRatesAtBlock: async () => prices } as unknown as Currency,
    });
    vi.mocked(useWallets, { partial: true }).mockReturnValue({
      miningBotWallet: wallets.miningBotWallet.data,
      argonWallets: wallets,
    });
    setActivePinia(createPinia());
    const mining = wallets.miningBotWallet;
    const main = wallets.defaultArgonWallet;
    const block = {
      blockNumber: 20,
      blockHash: '0xsynthetic20',
      blockTime: Date.UTC(2026, 7, 3, 12),
      isFinalized: true,
    };
    const funding = {
      from: main.address,
      to: mining.address,
      transferType: 'transfer' as const,
      isInternal: true,
      isInbound: true,
      currency: 'argon' as const,
      amount: 500_000_000n,
      extrinsicIndex: 2,
    };
    const capital = useMiningCapital();
    try {
      await main.saveFinalizedTransfers({ block, transfers: [{ ...funding, isInbound: false }] }, prices);
      await mining.saveFinalizedTransfers(
        {
          block,
          transfers: [
            funding,
            { ...funding, currency: 'argonot', amount: 25_000_000n },
            {
              ...funding,
              from: '5SyntheticExternalFunder',
              amount: 125_000_000n,
              isInternal: false,
              extrinsicIndex: 3,
            },
            {
              ...funding,
              from: mining.address,
              to: main.address,
              amount: 100_000_000n,
              isInbound: false,
              extrinsicIndex: 4,
            },
            { ...funding, from: mining.address, amount: 10_000_000n, extrinsicIndex: 5 },
            {
              ...funding,
              from: mining.address,
              to: main.address,
              amount: 5_000_000n,
              currency: 'argonot',
              isInbound: false,
              extrinsicIndex: 6,
            },
          ],
        },
        prices,
      );
      wallets.events.emit('transfers:updated', mining);
      await vi.waitFor(() => expect(capital.depositedValue).toBe(975_000_000n));
      expect(capital.depositedMicrogons).toBe(625_000_000n);
      expect(capital.depositedMicronots).toBe(25_000_000n);
      expect(capital.deposits).toHaveLength(3);
      expect(capital.transfers).toHaveLength(5);
      expect(capital.withdrawnMicrogons).toBe(100_000_000n);
      expect(capital.withdrawnMicronots).toBe(5_000_000n);

      await mining.saveFinalizedTransfers(
        {
          block: { ...block, blockNumber: 21, blockHash: '0xsynthetic21' },
          transfers: [{ ...funding, amount: 50_000_000n }],
        },
        prices,
      );
      wallets.events.emit('transfers:updated', mining);
      await vi.waitFor(() => expect(capital.depositedValue).toBe(1_025_000_000n));
      const recovered = {
        block: { ...block, blockNumber: 10, blockHash: '0xsynthetic10' },
        transfers: [{ ...funding, amount: 25_000_000n }],
      };
      await mining.saveFinalizedTransfers(recovered, prices);
      await mining.saveFinalizedTransfers(recovered, prices);
      wallets.events.emit('history:recovered', {
        transfers: db.walletTransfersTable.revision,
        argonotCustody: db.walletTransfersTable.argonotCustodyRevision,
        asOfBlock: 10,
      });
      await vi.waitFor(() => expect(capital.depositedValue).toBe(1_050_000_000n));
      expect(capital.deposits).toHaveLength(5);
      expect(capital.deposits!.map(record => record.blockNumber)).toEqual([21, 20, 20, 20, 10]);

      // An outgoing-only finalized block must publish after its transfers are saved.
      const header: IBlockHeaderInfo = {
        ...block,
        blockNumber: 21,
        blockHash: '0xsynthetic21',
        parentHash: block.blockHash,
        author: main.address,
        tick: 21,
      };
      await wallets['processFinalizedBlocks']([header]);
      getEventsWithSpec.mockResolvedValueOnce({
        specVersion: 148,
        api: {
          registry,
          runtimeVersion: registry.createType('RuntimeVersion', { specVersion: 148, transactionVersion: 1 }),
        } as Awaited<ReturnType<BlockWatch['getEventsWithSpec']>>['api'],
        events: [
          {
            phase: { type: 'ApplyExtrinsic', value: 2 },
            topics: [],
            event: {
              section: 'balances',
              method: 'Transfer',
              data: { from: mining.address, to: main.address, amount: 70_000_000n },
            },
          },
        ],
      });
      await wallets['processFinalizedBlocks']([
        { ...header, blockNumber: 22, blockHash: '0xsynthetic22', parentHash: header.blockHash, tick: 22 },
      ]);
      await vi.waitFor(() => expect(capital.withdrawnMicrogons).toBe(170_000_000n));
      expect(capital.transfers).toHaveLength(8);
      expect(capital.depositedValue).toBe(1_050_000_000n);

      vi.spyOn(db, 'select').mockRejectedValueOnce(new Error('Synthetic SQLite read failure'));
      await capital.refresh();
      expect(capital.loadError).toBe('Mining capital history could not be loaded.');
      expect(capital.depositedValue).toBe(1_050_000_000n);
      expect(capital.deposits).toHaveLength(5);
      expect(capital.withdrawnMicrogons).toBe(170_000_000n);
      await capital.refresh();
      expect(capital.loadError).toBeUndefined();
      expect(capital.depositedValue).toBe(1_050_000_000n);
    } finally {
      capital.$dispose();
      await db.close();
    }
  });

  it('preserves native ARGNOT deposits when their historical price is unknown', async () => {
    const db = await createTestDb();
    const wallets = new WalletsForArgon({
      walletKeys: WalletKeys.fromMnemonic('test test test test test test test test test test test junk'),
      dbPromise: Promise.resolve(db),
      blockWatch: {} as BlockWatch,
      currency: {} as Currency,
    });
    vi.mocked(useWallets, { partial: true }).mockReturnValue({
      miningBotWallet: wallets.miningBotWallet.data,
      argonWallets: wallets,
    });
    setActivePinia(createPinia());
    const capital = useMiningCapital();
    try {
      await wallets.miningBotWallet.saveFinalizedTransfers(
        {
          block: {
            blockNumber: 20,
            blockHash: '0xsynthetic20',
            blockTime: Date.UTC(2026, 7, 3, 12),
            isFinalized: true,
          },
          transfers: [
            {
              from: wallets.defaultArgonWallet.address,
              to: wallets.miningBotWallet.address,
              transferType: 'transfer',
              isInternal: true,
              isInbound: true,
              currency: 'argonot',
              amount: 25_000_000n,
              extrinsicIndex: 2,
            },
          ],
        },
        { USD: 1_000_000n, ARGNOT: 0n },
      );
      wallets.events.emit('transfers:updated', wallets.miningBotWallet);
      await vi.waitFor(() => expect(capital.depositedMicronots).toBe(25_000_000n));
      expect(capital.depositedValue).toBeUndefined();
      expect(capital.deposits).toHaveLength(1);
      expect(capital.loadError).toBeUndefined();
    } finally {
      capital.$dispose();
      await db.close();
    }
  });
});
