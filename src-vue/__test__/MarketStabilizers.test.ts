import { expect, it, onTestFinished, vi } from 'vitest';
import { createPinia, disposePinia, setActivePinia } from 'pinia';
import { computed, createVNode, reactive, ref, shallowReactive } from 'vue';
import { renderToString } from 'vue/server-renderer';
import {
  BitcoinFission,
  type BlockWatch,
  type MainchainClients,
  NetworkConfig,
  UnitOfMeasurement,
} from '@argonprotocol/apps-core';
import { PriceIndex } from '@argonprotocol/mainchain';
import BigNumber from 'bignumber.js';
import { WalletForEthereum } from '../lib/WalletForEthereum.ts';
import { getWalletsForEthereum } from '../stores/wallets.ts';
import { useMarketStabilizers } from '../stores/marketStabilizers.ts';
import { getConfig } from '../stores/config.ts';
import { getStabilizerBuys } from '../stores/stabilizerBuys.ts';
import { Config } from '../lib/Config.ts';
import { StabilizerBuys } from '../lib/StabilizerBuys.ts';
import { StabilizerBuyStatus } from '../interfaces/IStabilizerBuyPurchase.ts';
import { instanceChecks } from '../lib/Utils.ts';
import { createTestDb } from './helpers/db.ts';
import { useFinancials } from '../stores/financials.ts';
import { reduceFinancialPositions } from '../lib/financials/index.ts';
import { createFinancialPosition } from '../interfaces/IFinancialPosition.ts';
import { createStabilizerBuyFinancialPositions } from '../lib/financials/StabilizerBuys.ts';
import { Currency } from '../lib/Currency.ts';
import { getCurrency } from '../stores/currency.ts';
import Dashboard from '../screens/market-stabilizers-screen/Dashboard.vue';
import { bidOpportunity, buyOpportunity } from './helpers/stabilizerBuy.ts';
import { getBitcoinFissions, getBitcoinLocks } from '../stores/bitcoin.ts';
import { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import { BitcoinLockStatus } from '../interfaces/IBitcoinLockRecord.ts';
import { createLock, createStore, DEFAULT_BITCOIN_LOCK_CONFIG } from './helpers/bitcoin.ts';

vi.mock('../stores/wallets.ts', () => ({ getWalletsForEthereum: vi.fn() }));
vi.mock('../stores/bitcoin.ts', () => ({
  getBitcoinFissions: vi.fn(() => ({
    getLiquids: () => [],
    data: {
      reservedFissionIdsByGatewayNonce: new Map(),
      blockedNewRepaymentLiquidIds: new Set(),
    },
  })),
  getBitcoinLocks: vi.fn(() => ({})),
}));
vi.mock('../stores/stabilizerBuys.ts', () => ({
  getStabilizerBuys: vi.fn(() => ({ data: { buys: [], frameRewards: [], positions: [] } })),
  getStabilizerBuyAlerts: () => undefined,
  getStabilizerBuyPurchases: () => undefined,
  useStabilizerBuyNavigation: () => ({}),
}));
vi.mock('../stores/mainchain.ts', () => ({
  getMainchainClient: vi.fn(),
  getMiningFrames: () => ({ events: { on: () => () => undefined }, framesById: {} }),
}));
vi.mock('../stores/financials.ts', () => ({ useFinancials: vi.fn(() => ({})) }));
vi.mock('../stores/config.ts', () => ({ getConfig: vi.fn(() => ({ isLoaded: false })) }));
vi.mock('../stores/currency.ts', () => ({ getCurrency: vi.fn(() => ({ priceIndex: new PriceIndex() })) }));
vi.mock('../assets/networks/ethereum.svg?component', () => ({ default: { render: () => null } }));
vi.mock('../screens/market-stabilizers-screen/BlankSlate.vue', () => ({ default: { render: () => null } }));
vi.mock('../screens/market-stabilizers-screen/components/StabilizerBuyOpportunity.vue', () => ({
  default: { render: () => null },
}));

it('releases an otherwise eligible attachment after the older unallocated repayment settles', async () => {
  const db = await createTestDb();
  const fissions = new BitcoinFissions(Promise.resolve(db), 'synthetic-owner');
  fissions.data = reactive(fissions.data);
  const fission = new BitcoinFission({
    ownerAccount: fissions.ownerAccount,
    fissionId: 7,
    liquidId: 7,
    lockId: 7,
    satoshis: 100n,
    liquidityPromised: 1_000n,
    microgonsAtTargetPerBtc: 1_000_000_000n,
    createdAtArgonBlock: 100,
    ratchetNumber: 0,
    lastUpdatedArgonBlock: 100,
  });
  fissions.data.fissionsById[7] = fission;
  fissions.data.activeFissionIds.add(7);
  const locks = createStore();
  Object.defineProperty(locks, 'config', { value: DEFAULT_BITCOIN_LOCK_CONFIG });
  locks.data.readiness = 'ready';
  locks.data.oracleBitcoinBlockHeight = 100;
  const lock = createLock({
    uuid: 'synthetic-attachment-lock',
    utxoId: 7,
    status: BitcoinLockStatus.LockFunded,
    createdAt: '2026-01-01',
  });
  lock.scriptDetails!.vaultClaimHeight = 100_000;
  locks.data.locksByLockId[7] = lock;
  vi.mocked(getBitcoinFissions).mockReturnValueOnce(fissions);
  vi.mocked(getBitcoinLocks).mockReturnValueOnce(locks);
  const buys = new StabilizerBuys({} as BlockWatch, fissions.ownerAccount, Promise.resolve(db));
  buys.data.market = {
    approvedPool: null,
    prices: null,
    matchingRate: BigNumber(1),
    frameId: 12,
    frameRewardTicksRemaining: 10,
    maxPriceAgeTicks: 5,
    maxPositiveBids: 10,
    purchaseHoldFrames: 30,
    liquidRepaymentRewardPercent: BigNumber(0),
    auctionInclusionPercent: BigNumber(0),
  };
  vi.mocked(getStabilizerBuys).mockReturnValueOnce(buys);
  vi.mocked(getWalletsForEthereum, { partial: true }).mockReturnValueOnce({ persistedWallets: [] });
  const pinia = createPinia();
  setActivePinia(pinia);
  try {
    const market = useMarketStabilizers();
    expect(market.liquidRepaymentWindows.get(7)).toBe(true);
    fissions.data.blockedNewRepaymentLiquidIds.add(7);
    expect(market.liquidRepaymentWindows.get(7)).toBe(false);
    fissions.data.blockedNewRepaymentLiquidIds.clear();
    expect(market.liquidRepaymentWindows.get(7)).toBe(true);
  } finally {
    disposePinia(pinia);
    await fissions.shutdown();
    await buys.close();
    await db.close();
  }
});

it('restores purchase totals and keeps known returns visible when a separate bid has only a fee record', async () => {
  const db = await createTestDb();
  const ownerAccount = buyOpportunity.quote.request.argonAccountId;
  const buys = new StabilizerBuys({} as BlockWatch, ownerAccount, Promise.resolve(db));
  buys.data = reactive(buys.data) as StabilizerBuys['data'];
  await buys.createPurchase({ id: 'restoring-buy', ethereumQuote: buyOpportunity.quote });
  await buys.recordPurchase('restoring-buy', {
    status: StabilizerBuyStatus.WaitingForArgonRecognition,
    spentMicrogons: 300_000_000n,
    ethereumFeeMicrogons: 1_000_000n,
    usdcApprovalFeeMicrogons: 0n,
    ethereumGatewayActivity: {
      token: buyOpportunity.quote.poolKey.currency0,
      amount: 400_000_000n,
      gatewayState: { gatewayActivityNonce: 7n, argonApprovalsNonce: 1n, argonCirculation: 0n, argonotCirculation: 0n },
      purchase: {
        repayLiquidId: 0n,
        repaySignature: '0x',
        timestamp: 1_767_225_600n,
        buyer: buyOpportunity.quote.sourceAddress,
        argonAccountId: ownerAccount,
        usdcToken: buyOpportunity.quote.usdcToken,
        usdcSpent: 300_000_000n,
        argonBought: 400n * 10n ** 18n,
        poolManager: buyOpportunity.quote.poolManager,
        poolId: buyOpportunity.quote.poolId,
        sqrtPriceBeforeX96: 1n,
        sqrtPriceAfterX96: 2n,
      },
    },
  });
  const now = new Date('2026-01-01T00:00:00Z');
  Object.assign(buys.data, {
    isLoaded: true,
    isAvailable: true,
    currentFrameId: 12,
    positions: [bidOpportunity.position],
    frameRewards: [
      {
        ownerAccount,
        admissionFrame: 12,
        bidCount: 1,
        latestBid: 100,
        paidReward: 0n,
        lastUpdatedArgonBlock: 100,
        bidFees: [],
        createdAt: now,
        updatedAt: now,
      },
    ],
  });
  const financials = reactive({
    financialPositionAggregate: computed(() =>
      reduceFinancialPositions([
        {
          group: 'stabilizer',
          state: 'ready',
          positions: createStabilizerBuyFinancialPositions(buys.snapshot),
          observation: {
            observedAt: new Date(now.getTime() + NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis),
          },
        },
      ]),
    ),
  });
  vi.mocked(getStabilizerBuys).mockReturnValue(buys);
  vi.mocked(useFinancials, { partial: true }).mockReturnValue(financials);
  vi.mocked(getWalletsForEthereum, { partial: true }).mockReturnValue({ persistedWallets: [] });
  vi.mocked(getConfig, { partial: true }).mockReturnValue({ isLoaded: false, returnMetric: 'APR' });
  const currency = new Currency({ events: { on: () => () => undefined } } as unknown as MainchainClients, {} as Config);
  currency.setKey(UnitOfMeasurement.ARGN, false);
  vi.mocked(getCurrency).mockReturnValue(currency);

  const pinia = createPinia();
  setActivePinia(pinia);
  try {
    const market = useMarketStabilizers();
    expect(market.summary.returnSummary.availability).toBe('unavailable');
    const restoring = (await renderToString(createVNode(Dashboard))).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
    expect(restoring).toContain('--Total Invested');
    expect(restoring.match(/400 ARGN/g)).toHaveLength(2);
    expect(restoring).not.toContain('0.00 invested');
    expect(restoring).not.toContain('Purchase in Progress');
    expect(restoring).not.toContain('Purchase details unavailable');

    await buys.recordPurchase('restoring-buy', {
      admissionFrame: 12,
      principal: 400_000_000n,
      purchaseArgonRecognitionBlockNumber: 100,
      purchaseArgonRecognitionBlockTime: now,
    });
    const restored = (await renderToString(createVNode(Dashboard))).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
    expect(market.summary.returnSummary.investedCost).toBe(301_000_000n);
    expect(restored).toContain('301.00Total Invested');
    expect(restored).toContain('301.00 invested');
    expect(restored).not.toContain('Restoring purchase details');
    expect(restored.match(/400 ARGN/g)).toHaveLength(1);

    // A failed bid can leave only its fee; no purchase history will arrive for that frame.
    buys.data.frameRewards.push({
      ownerAccount,
      admissionFrame: 13,
      bidCount: 0,
      latestBid: 0,
      paidReward: 0n,
      lastUpdatedArgonBlock: 101,
      bidFees: [
        {
          blockNumber: 101,
          blockHash: '0x65',
          blockTime: now.getTime(),
          eventIndex: 0,
          amount: 1_000n,
          isAmbiguous: false,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });
    const feeOnly = (await renderToString(createVNode(Dashboard))).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
    expect(market.summary.returnSummary.availability).toBe('partial');
    expect(market.summary.returnSummary.returnAmount).toBe(99_000_000n);
    expect(feeOnly).toContain('301.00Total Invested');
    expect(feeOnly).toContain('99.00Net Earnings');
    expect(feeOnly).toContain('301.00 invested');
    expect(feeOnly).not.toContain('Purchase details unavailable');
    expect(feeOnly).not.toContain('Restoring purchase details');
  } finally {
    disposePinia(pinia);
    await buys.close();
    await db.close();
    vi.resetAllMocks();
  }
});

it.each(['mainnet', 'dev-docker'] as const)(
  'keeps a settled Stabilizer APY fixed as observations advance and payout arrives on %s',
  network => {
    const previousNetwork = NetworkConfig.networkName!;
    NetworkConfig.setNetwork(network);
    onTestFinished(() => NetworkConfig.setNetwork(previousNetwork));

    const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
    const startedAt = new Date('2026-01-01T00:00:00Z').getTime();
    const observedAt = ref(new Date(startedAt + 3 * dayMillis));
    const position = reactive(
      createFinancialPosition(
        'stabilizer-buy',
        {
          id: 'synthetic-fixed-term-buy',
          label: 'Stabilizer Buy',
          admissionFrame: 12,
          lifecycle: 'held',
          startedAt,
          returnIsComplete: true,
          termDays: 30,
          capitalFlows: [
            { amount: 100_000_000n, occurredAt: startedAt },
            { amount: 10_000_000n, occurredAt: startedAt + 2 * dayMillis },
          ],
        },
        { investedCost: 110_000_000n, currentValue: 165_000_000n, paidIncome: 0n, settledPrincipalValue: 0n },
      ),
    );
    const financials = reactive({
      financialPositionAggregate: computed(() =>
        reduceFinancialPositions([
          { group: 'stabilizer', state: 'ready', positions: [position], observation: { observedAt: observedAt.value } },
        ]),
      ),
    });
    vi.mocked(useFinancials, { partial: true }).mockReturnValueOnce(financials);

    const buys = getStabilizerBuys();
    buys.data.frameRewards = [
      {
        ownerAccount: 'synthetic-owner',
        admissionFrame: 12,
        maturesAtFrame: 42,
        bidCount: 1,
        latestBid: 50,
        awardedReward: 15_000_000n,
        paidReward: 0n,
        lastUpdatedArgonBlock: 100,
        bidFees: [],
        createdAt: new Date(startedAt),
        updatedAt: new Date(startedAt),
      },
    ];
    vi.mocked(getStabilizerBuys).mockReturnValueOnce(buys);
    vi.mocked(getWalletsForEthereum, { partial: true }).mockReturnValueOnce({ persistedWallets: [] });

    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const market = useMarketStabilizers();
      // Cost includes the later bid fee: 110 invested, 150 principal + 15 bonus, over the fixed 30-frame term.
      const expectedApy = (Math.pow(165 / 110, 365 / 30) - 1) * 100;
      const awardedApy = market.returns.byFrame[12].apy;
      expect(market.summary.returnSummary.apy).toBeCloseTo(expectedApy);
      expect(market.returns.byFrame[12].returnAmount).toBe(55_000_000n);

      observedAt.value = new Date(startedAt + 15 * dayMillis);
      expect(market.returns.byFrame[12].apy).toBe(awardedApy);
      expect(market.summary.returnSummary.apy).toBeCloseTo(expectedApy);
      expect(market.returns.byFrame[12].apy).toBeCloseTo(expectedApy);
      expect(market.returns.byFrame[12].returnAmount).toBe(55_000_000n);

      // A later payout changes custody and timestamps, not the agreed holding term or earnings.
      position.lifecycle = 'completed';
      position.currentValue = 0n;
      position.settledPrincipalValue = 150_000_000n;
      position.paidIncome = 15_000_000n;
      position.endedAt = startedAt + 45 * dayMillis;
      observedAt.value = new Date(startedAt + 50 * dayMillis);
      expect(market.summary.returnSummary.apy).toBeCloseTo(expectedApy);
      expect(market.returns.byFrame[12].apy).toBeCloseTo(expectedApy);
      expect(market.returns.byFrame[12].returnAmount).toBe(55_000_000n);

      Object.assign(buys, { accountAddress: 'synthetic-owner' });
      Object.assign(buys.data, { market: { purchaseHoldFrames: 30 } });
      delete position.admissionFrame;
      delete position.termDays;
      position.id = 'stabilizer:synthetic-owner:direct-delivery';
      buys.data.buys = [
        {
          id: 'direct-delivery',
          ownerAccount: 'synthetic-owner',
          status: StabilizerBuyStatus.Complete,
          createdAt: new Date(startedAt),
          updatedAt: new Date(startedAt),
          argonFees: [],
        },
      ];
      expect(market.returns.byPurchase['direct-delivery'].apy).toBeCloseTo(expectedApy);
    } finally {
      disposePinia(pinia);
    }
  },
);

it('offers only connected Ethereum wallets and totals their balances as connections change', () => {
  const coreWallet = new WalletForEthereum(`0x${'11'.repeat(20)}`);
  const connected = new WalletForEthereum(`0x${'22'.repeat(20)}`);
  connected.data.balanceUpdatedAt = new Date('2026-01-01T00:00:00Z');
  connected.data.balanceIsCached = false;
  connected.data.otherTokens = [
    {
      symbol: 'USDC',
      decimals: 6,
      address: null,
      chain: 'ethereum',
      unitOfMeasurement: UnitOfMeasurement.USDC,
      value: 3_000_000n,
    },
  ];
  const persistedWallets = shallowReactive([connected]);
  vi.mocked(getWalletsForEthereum, { partial: true }).mockReturnValue({ coreWallet, persistedWallets });

  const pinia = createPinia();
  setActivePinia(pinia);
  try {
    const market = useMarketStabilizers();
    expect(market.wallets).toEqual([connected]);
    expect(market.availableUsdc).toBe(3_000_000n);

    // Discovering a connected core wallet makes it a real choice, rather than an implicit option.
    persistedWallets.push(coreWallet);
    expect(market.wallets).toEqual([connected, coreWallet]);
    persistedWallets.splice(0, 1);
    expect(market.wallets).toEqual([coreWallet]);
    persistedWallets.splice(0, 1);
    expect(market.wallets).toEqual([]);
    expect(market.availableUsdc).toBe(0n);
  } finally {
    disposePinia(pinia);
  }
});

it('requires fresh USDC and ETH in one connected wallet once, then retains access without funding or alerts', async () => {
  const db = await createTestDb();
  instanceChecks.delete(Config.prototype.constructor);
  const config = reactive(new Config(Promise.resolve(db)));
  await config.load();
  await config.saveStabilizerBuyAlert({ minimumApy: 12 });
  vi.mocked(getConfig).mockReturnValueOnce(config);

  const usdcWallet = new WalletForEthereum(`0x${'11'.repeat(20)}`);
  const ethWallet = new WalletForEthereum(`0x${'22'.repeat(20)}`);
  for (const wallet of [usdcWallet, ethWallet]) {
    wallet.data = reactive(wallet.data);
    wallet.data.balanceUpdatedAt = new Date('2026-01-01T00:00:00Z');
    wallet.data.balanceIsCached = false;
  }
  usdcWallet.data.otherTokens = [
    {
      symbol: 'USDC',
      decimals: 6,
      address: null,
      chain: 'ethereum',
      unitOfMeasurement: UnitOfMeasurement.USDC,
      value: 3_000_000n,
    },
  ];
  ethWallet.data.otherTokens = [
    {
      symbol: 'ETH',
      decimals: 18,
      address: null,
      chain: 'ethereum',
      unitOfMeasurement: UnitOfMeasurement.ETH,
      value: 1_000_000_000_000_000n,
    },
  ];
  const persistedWallets = shallowReactive([usdcWallet, ethWallet]);
  vi.mocked(getWalletsForEthereum, { partial: true }).mockReturnValue({ persistedWallets });

  const pinia = createPinia();
  setActivePinia(pinia);
  try {
    const market = useMarketStabilizers();
    expect(market.hasAccess).toBe(false);
    expect(market.canActivate).toBe(false);
    expect(await market.activate()).toBe(false);

    usdcWallet.data.otherTokens.push(ethWallet.data.otherTokens[0]);
    usdcWallet.data.balanceIsCached = true;
    expect(market.canActivate).toBe(false);
    expect(await market.activate()).toBe(false);

    usdcWallet.data.balanceIsCached = false;
    expect(market.canActivate).toBe(true);
    expect(await market.activate()).toBe(true);
    expect(market.hasAccess).toBe(true);
    expect((await db.configTable.fetchAllAsObject()).hasActivatedStabilizerBuys).toBe('true');

    persistedWallets.splice(0);
    await config.saveStabilizerBuyAlert(undefined);
    expect(market.canActivate).toBe(false);
    expect(market.hasAccess).toBe(true);

    instanceChecks.delete(Config.prototype.constructor);
    const restarted = new Config(Promise.resolve(db));
    await restarted.load();
    expect(restarted.hasActivatedStabilizerBuys).toBe(true);
  } finally {
    disposePinia(pinia);
    await db.close();
  }
});

it.each(['buy', 'reward'] as const)(
  'restores and remembers access when persisted %s history loads into the mounted store',
  async kind => {
    const db = await createTestDb();
    instanceChecks.delete(Config.prototype.constructor);
    const config = reactive(new Config(Promise.resolve(db)));
    await config.load();
    vi.mocked(getConfig).mockReturnValueOnce(config);
    vi.mocked(getWalletsForEthereum, { partial: true }).mockReturnValue({ persistedWallets: [] });

    const ownerAccount = `0x${'33'.repeat(32)}`;
    const buys = new StabilizerBuys({} as BlockWatch, ownerAccount, Promise.resolve(db));
    buys.data = reactive(buys.data) as StabilizerBuys['data'];
    vi.mocked(getStabilizerBuys).mockReturnValueOnce(buys);

    let pinia = createPinia();
    setActivePinia(pinia);
    try {
      const market = useMarketStabilizers();
      expect(market.hasAccess).toBe(false);
      const createdAt = new Date('2026-01-01T00:00:00Z');
      if (kind === 'buy') {
        await db.stabilizerBuysTable.saveBuy({
          ownerAccount,
          id: 'completed-buy',
          status: StabilizerBuyStatus.Complete,
          argonFees: [],
          createdAt,
          updatedAt: createdAt,
        });
      } else {
        await db.stabilizerBuysTable.saveFrameRewards({
          ownerAccount,
          admissionFrame: 12,
          bidCount: 1,
          latestBid: 50,
          paidReward: 5n,
          awardedReward: 5n,
          lastUpdatedArgonBlock: 100,
          bidFees: [],
          createdAt,
          updatedAt: createdAt,
        });
      }
      expect(market.hasAccess).toBe(false);

      await buys.loadRecords();
      expect(market.hasAccess).toBe(true);
      expect(market.canActivate).toBe(false);
      await vi.waitFor(() => expect(config.hasActivatedStabilizerBuys).toBe(true));
      expect((await db.configTable.fetchAllAsObject()).hasActivatedStabilizerBuys).toBe('true');

      disposePinia(pinia);
      instanceChecks.delete(Config.prototype.constructor);
      const restarted = reactive(new Config(Promise.resolve(db)));
      await restarted.load();
      vi.mocked(getConfig).mockReturnValueOnce(restarted);
      pinia = createPinia();
      setActivePinia(pinia);
      const restoredMarket = useMarketStabilizers();
      expect(restoredMarket.data.buys).toEqual([]);
      expect(restoredMarket.hasAccess).toBe(true);
      expect(restoredMarket.canActivate).toBe(false);
    } finally {
      disposePinia(pinia);
      await buys.close();
      await db.close();
    }
  },
);
