import {
  createDeferred,
  defaultMicrogonsPer,
  NetworkConfig,
  setFetchImplementation,
  UnitOfMeasurement,
} from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEthereumWalletTokenDefinitions, WalletForEthereum } from '../lib/WalletForEthereum.ts';
import { Currency } from '../lib/Currency.ts';
import { PriceIndex } from '@argonprotocol/mainchain';
import { reduceFinancialPositions } from '../lib/financials/index.ts';
import { FinancialCacheTypes } from '../lib/db/FinancialCacheTable.ts';
import { createTestDb } from './helpers/db.ts';
import * as ethereumClient from '../lib/EthereumClient.ts';
import { toHex } from 'viem';
import { computed, shallowReactive } from 'vue';

type IWalletForEthereumInternals = {
  loadBalances(options?: { force?: boolean }): Promise<void>;
};

describe('WalletForEthereum balance refresh lifecycle', () => {
  beforeEach(() => {
    NetworkConfig.setNetwork('dev-docker');
    NetworkConfig.setRuntimeOverride('dev-docker', {
      ethereumNetwork: { executionRpcUrls: ['https://ethereum.test'] },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setFetchImplementation();
    NetworkConfig.clearRuntimeOverride('dev-docker');
  });

  it('keeps gas and purchase balances available without counting them as app financial assets', async () => {
    const currency = Object.assign(Object.create(Currency.prototype) as Currency, {
      isLoaded: true,
      microgonsPer: { ...defaultMicrogonsPer, ARGNOT: 14_000_000n },
      priceIndex: Object.assign(new PriceIndex(), {
        argonUsdTargetPrice: BigNumber(1),
        argonotUsdPrice: BigNumber(14),
      }),
    });
    const wallet = new WalletForEthereum('0x0000000000000000000000000000000000000001');
    const definitions = getEthereumWalletTokenDefinitions({
      chainId: 1,
      gatewayAddress: '0x0000000000000000000000000000000000000010',
      argonTokenAddress: '0x0000000000000000000000000000000000000011',
      argonotTokenAddress: '0x0000000000000000000000000000000000000012',
    });
    const balances = {
      [UnitOfMeasurement.ARGN]: 10n ** 18n,
      [UnitOfMeasurement.ARGNOT]: 2n * 10n ** 18n,
      [UnitOfMeasurement.ETH]: 10n ** 18n,
      [UnitOfMeasurement.USDC]: 50_000_000n,
    };
    await wallet.setBalances(
      definitions.map(token => ({ ...token, value: balances[token.unitOfMeasurement as keyof typeof balances] ?? 0n })),
    );

    const positions = wallet.createFinancialPositions(currency);
    const financials = reduceFinancialPositions([
      { group: 'ethereum', state: 'ready', positions, observation: { observedAt: new Date() } },
    ]);
    expect(positions.map(position => position.asset)).toEqual(['ethereum:ARGN', 'ethereum:ARGNOT']);
    expect(financials.groupSummaries.ethereum.currentValue).toBe(29_000_000n);
    expect(wallet.data.otherTokens.find(token => token.unitOfMeasurement === UnitOfMeasurement.ETH)?.value).toBe(
      10n ** 18n,
    );
    expect(wallet.data.otherTokens.find(token => token.unitOfMeasurement === UnitOfMeasurement.USDC)?.value).toBe(
      50_000_000n,
    );
  });

  it('preserves a cached balance when this network has no Ethereum RPC', async () => {
    NetworkConfig.setRuntimeOverride('dev-docker', {
      ethereumNetwork: { executionRpcUrls: [] },
    });
    const db = await createTestDb();
    const address = '0x0000000000000000000000000000000000000001';
    await db.financialCacheTable.upsert(FinancialCacheTypes.ExternalWalletBalance, `ethereum:${address}`, {
      chain: 'ethereum',
      address,
      availableMicrogons: 11n,
      availableMicronots: 22n,
      otherTokens: [],
      observedAt: new Date('2026-08-29T12:00:00.000Z'),
    });
    const wallet = new WalletForEthereum(address, Promise.resolve(db.financialCacheTable));

    try {
      await wallet.load({ startRefresh: false });

      expect(wallet.data).toMatchObject({
        availableMicrogons: 11n,
        availableMicronots: 22n,
        totalMicrogons: 11n,
        totalMicronots: 22n,
        balanceIsCached: true,
        fetchErrorMsg: '',
      });
    } finally {
      wallet.dispose();
      await db.close();
    }
  });

  it('publishes a forced refresh before an older read and keeps that balance in the durable cache', async () => {
    const db = await createTestDb();
    const wallet = new WalletForEthereum(
      '0x0000000000000000000000000000000000000001',
      Promise.resolve(db.financialCacheTable),
    );
    wallet.data = shallowReactive(wallet.data);
    const balance = computed(() => wallet.data.availableMicrogons);
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const argonTokenAddress = '0x0000000000000000000000000000000000000011';
    vi.spyOn(ethereumClient, 'loadEthereumChainConfig').mockResolvedValue({
      chainId: 31337,
      gatewayAddress: '0x0000000000000000000000000000000000000010',
      argonTokenAddress,
      argonotTokenAddress: '0x0000000000000000000000000000000000000012',
    });
    let argonReads = 0;
    setFetchImplementation(async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      let amount = 0n;
      if (request.method === 'eth_call' && request.params[0].to === argonTokenAddress) {
        argonReads += 1;
        if (argonReads === 1) {
          started.resolve();
          await release.promise;
          amount = 1n * 10n ** 18n;
        } else {
          amount = 2n * 10n ** 18n;
        }
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: toHex(amount, { size: 32 }) }));
    });
    const initial = wallet.load({ startRefresh: false });
    let forced: Promise<void> | undefined;
    try {
      await started.promise;
      forced = wallet.refresh();
      await vi.waitFor(() => expect(balance.value).toBe(2_000_000n));
      await forced;
      release.resolve();
      await initial;

      expect(balance.value).toBe(2_000_000n);
      const cached = await db.financialCacheTable.get(
        FinancialCacheTypes.ExternalWalletBalance,
        `ethereum:${wallet.address}`,
      );
      expect(cached?.availableMicrogons).toBe(2_000_000n);
      expect(wallet.data.fetchErrorMsg).toBe('');
      expect(wallet.data.balanceIsCached).toBe(false);
    } finally {
      release.resolve();
      await Promise.allSettled([initial, forced]);
      wallet.dispose();
      await db.close();
    }
  });

  it('starts background refresh by default', async () => {
    const setInterval = vi.fn();
    vi.stubGlobal('window', { setInterval });
    vi.spyOn(WalletForEthereum.prototype as unknown as IWalletForEthereumInternals, 'loadBalances').mockResolvedValue();

    const wallet = new WalletForEthereum('0x0000000000000000000000000000000000000001');
    await wallet.load();

    expect(setInterval).toHaveBeenCalledOnce();
  });

  it('does not start background refresh for a one-off load', async () => {
    const addEventListener = vi.fn();
    const setInterval = vi.fn();
    vi.stubGlobal('window', { addEventListener, setInterval });
    vi.spyOn(WalletForEthereum.prototype as unknown as IWalletForEthereumInternals, 'loadBalances').mockResolvedValue();

    const wallet = new WalletForEthereum('0x0000000000000000000000000000000000000001');
    await wallet.load({ startRefresh: false });

    expect(addEventListener).not.toHaveBeenCalled();
    expect(setInterval).not.toHaveBeenCalled();
  });
});
