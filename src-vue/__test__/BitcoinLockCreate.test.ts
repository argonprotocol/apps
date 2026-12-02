import { afterEach, expect, it, vi } from 'vitest';
import { getOfflineRegistry, PriceIndex } from '@argonprotocol/mainchain';
import { type ArgonClient, type Currency, type TxSigner, type Vault } from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import { BitcoinLockCreate } from '../lib/txs/BitcoinLock.create.ts';
import type { TransactionTracker } from '../lib/TransactionTracker.ts';
import { createStore } from './helpers/bitcoin.ts';

vi.mock('../stores/mainchain.ts', () => ({ getMainchainClient: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

it.each([undefined, 120_000_000_000n])(
  'estimates the same encoded fee as channel creation with rate %s',
  async rate => {
    const registry = getOfflineRegistry();
    const pallet = registry.metadata.pallets.find(value => value.name.toString() === 'BitcoinLocks')!;
    const call = registry.lookup
      .getSiType(pallet.calls.unwrap().type)
      .def.asVariant.variants.find(value => value.name.toString() === 'create_receive_address')!;
    const signer = { address: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY' } as TxSigner;
    const vault = { vaultId: 1, operatorAccountId: signer.address } as Vault;
    const priceIndex = new PriceIndex();
    priceIndex.btcUsdPrice = new BigNumber(60_000);
    priceIndex.argonUsdPrice = new BigNumber(1);
    priceIndex.argonUsdTargetPrice = new BigNumber(1);

    // Only transport and fee pricing are synthetic; the real runtime codec determines charged bytes.
    const client = {
      consts: { balances: { existentialDeposit: 100n } },
      query: {
        system: { account: async () => ({ data: { free: 100_000n } }) },
        bitcoinLocks: { minimumSatoshis: async () => 100n },
      },
      tx: {
        bitcoinLocks: {
          createReceiveAddress: (...args: unknown[]) => {
            const encoded = registry.createType('Call', {
              callIndex: new Uint8Array([pallet.index.toNumber(), call.index.toNumber()]),
              args,
            });
            return {
              paymentInfo: async () => ({ partialFee: registry.createType('u128', encoded.encodedLength * 1_000) }),
            };
          },
        },
      },
    } as unknown as ArgonClient;

    const locks = createStore();
    const key = {
      address: 'synthetic-preview-key',
      hdIndex: 0,
      ownerBitcoinPubkey: new Uint8Array(33).fill(2),
      hdPath: 'm/0',
    };
    vi.spyOn(locks, 'getInitializePreviewPubkey').mockResolvedValue(key);
    vi.spyOn(locks, 'allocateUtxoPubkey').mockResolvedValue(key);
    const operation = new BitcoinLockCreate(locks, {} as TransactionTracker, { priceIndex } as Currency, {} as never);
    const input = { vault, satoshis: 0n, txSigner: signer, client, microgonsAtTargetPerBtc: rate };

    const preview = await operation.preview(input);
    const prepared = await operation.prepare(input);

    expect(preview.txFeePlusTip).toBe(prepared.txFeePlusTip);
    expect(preview.requiredWalletBalanceMicrogons).toBe(prepared.txFeePlusTip + 100n);
    expect(preview.canAfford).toBe(prepared.canAfford);
  },
);
