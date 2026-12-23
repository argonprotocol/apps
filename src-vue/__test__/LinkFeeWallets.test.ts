import { expect, it, vi } from 'vitest';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import type { Option, u32 } from '@polkadot/types-codec';
import { decorateExtrinsics } from '@polkadot/types/metadata/decorate';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { BlockWatch, MainchainClients, type ArgonClient } from '@argonprotocol/apps-core';
import { LinkFeeWallets } from '../lib/txs/AccountSecurity.linkFeeWallets.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import { createTestDb } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';

vi.mock('../../core/src/MainchainRpcProvider.js', () => ({ getMainchainClient: () => new Promise(() => undefined) }));

it('checks missing secondary-wallet history without resuming or submitting and bypasses already-linked groups', async () => {
  const { walletKeys } = createTestWallet('//FeeWalletPrerequisite');
  const delegate = await walletKeys.getVaultDelegateSigner();
  const proxy = await walletKeys.getMiningBidProxySigner();
  const registry = getOfflineRegistry();
  const calls = decorateExtrinsics(registry, registry.metadata, 15);
  let delegateLinked = false;
  let globalMarker = 100;
  let accountMarker: number | null = null;
  const readGlobalMarker = vi.fn(async () => registry.createType<Option<u32>>('Option<u32>', globalMarker));
  const records = Object.assign(
    async () =>
      registry.createType('PalletAccountCommitmentsAccountCommitment', {
        investmentHistoryBackfilledToBlock: accountMarker,
      }),
    {
      multi: async (accounts: readonly string[]) =>
        accounts.map(() =>
          registry.createType('PalletAccountCommitmentsAccountCommitment', {
            investmentHistoryBackfilledToBlock: accountMarker,
          }),
        ),
    },
  );
  const api = {
    registry,
    query: {
      accountSecurity: {
        managedWalletOwnerByAccount: async (address: string) =>
          registry.createType(
            'Option<AccountId32>',
            address === delegate.address && !delegateLinked ? null : walletKeys.defaultArgonAddress,
          ),
      },
      operationalAccounts: { operationalAccounts: async () => null, operationalAccountBySubAccount: async () => null },
      accountCommitments: {
        programState: async () => registry.createType('PalletAccountCommitmentsProgramStatus', 'Ended'),
        investmentHistoryBackfilledToBlock: readGlobalMarker,
        commitmentsByDefaultAccount: records,
      },
    },
    tx: { accountSecurity: { linkAccounts: calls.accountSecurity.linkAccounts } },
    rpc: { chain: { getFinalizedHead: async () => registry.createType('Hash', new Uint8Array(32).fill(1)) } },
    at: async () => api,
  };
  const client = runtimeClient(api) as unknown as ArgonClient;
  const db = await createTestDb();
  const watch = new BlockWatch(new MainchainClients('wss://example.invalid'));
  const tracker = new TransactionTracker(Promise.resolve(db), watch);
  const operation = new LinkFeeWallets(walletKeys, tracker);
  const load = vi.spyOn(operation, 'load').mockRejectedValue(new Error('Preflight must not restore transactions.'));
  const submit = vi.spyOn(operation, 'submit').mockRejectedValue(new Error('Preflight must not submit transactions.'));

  try {
    // The planned proxy is already linked; the independent runtime also requires its secondary wallets.
    await expect(operation.assertHistoryReady({ client, feeWallets: [proxy] })).rejects.toThrow('still being imported');

    globalMarker = 0;
    await expect(operation.assertHistoryReady({ client, feeWallets: [proxy] })).resolves.toBeUndefined();

    accountMarker = 100;
    await expect(operation.assertHistoryReady({ client, feeWallets: [proxy] })).rejects.toThrow('still being imported');

    delegateLinked = true;
    readGlobalMarker.mockClear();
    await expect(operation.assertHistoryReady({ client, feeWallets: [proxy] })).resolves.toBeUndefined();
    expect(readGlobalMarker).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(await db.transactionsTable.fetchAll()).toEqual([]);
  } finally {
    watch.destroy();
    await db.close();
  }
});
