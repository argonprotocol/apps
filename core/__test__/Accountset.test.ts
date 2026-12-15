import { expect, it } from 'vitest';
import { getOfflineRegistry, Keyring } from '@argonprotocol/mainchain';
import { decorateExtrinsics } from '@polkadot/types/metadata/decorate';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { Accountset } from '../src/Accountset.ts';
import { TxSigner } from '../src/TxSigner.ts';
import type { ArgonClient } from '../src/MainchainClients.ts';

it('keeps a registered proxy ready for bidding while explicitly planning only its missing fee float', async () => {
  const registry = getOfflineRegistry();
  const calls = decorateExtrinsics(registry, registry.metadata, 15);
  const keyring = new Keyring({ type: 'sr25519' });
  const funding = keyring.addFromUri('//Alice');
  const proxy = new TxSigner(keyring.addFromUri('//Alice//proxy'));
  const balanceReads: string[] = [];
  const client = runtimeClient({
    query: {
      proxy: { proxies: async () => [[{ delegate: proxy.address, proxyType: { type: 'MiningBidRealPaysFee' } }]] },
      system: {
        account: async (address: string) => {
          balanceReads.push(address);
          return { data: { free: address === proxy.address ? 250_000n : 20_000_000n } };
        },
      },
    },
    tx: {
      balances: {
        transferAllowDeath: (...args: Parameters<typeof calls.balances.transferAllowDeath>) =>
          registry.createType('Extrinsic', calls.balances.transferAllowDeath(...args)),
      },
    },
  }) as unknown as ArgonClient;
  const accounts = new Accountset({
    client,
    txSubmitter: proxy,
    fundingAccountId: funding.address,
    isProxy: true,
    subaccountRange: [],
  });

  expect(await accounts.planMiningBidProxySetup()).toEqual({ kind: 'ready' });
  expect(balanceReads).toEqual([funding.address]);

  const topUp = await accounts.planMiningBidProxySetup({ topUpExistingProxy: true });
  expect(topUp.kind).toBe('tx');
  if (topUp.kind !== 'tx') throw new Error('Expected the fee float deficit');
  expect(topUp.steps.map(step => step.metadata.phase)).toEqual(['fund']);
  expect(topUp.steps[0].tx.method.args[0].toString()).toBe(proxy.address);
  expect(topUp.steps[0].tx.method.args[1].toString()).toBe('750000');
});
