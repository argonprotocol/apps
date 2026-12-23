// @vitest-environment vue-client
import { runtimeClient, type CurrentRuntimeQueries, type RuntimeQueryResult } from '@argonprotocol/runtime-client';
import {
  BitcoinFission,
  Vault,
  type BlockWatch,
  type ArgonClient,
  type TxSigner,
  type Vaults,
  type IBitcoinLockCouponStatus,
} from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, effectScope, h } from 'vue';

import type BitcoinLocks from '../lib/BitcoinLocks.ts';
import type { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import type { IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import type { TransactionTracker } from '../lib/TransactionTracker.ts';
import type { UpstreamOperatorClient } from '../lib/UpstreamOperatorClient.ts';
import { BitcoinLiquidCreate, BitcoinLiquidCreateStateChangedError } from '../lib/txs/BitcoinLiquid.create.ts';
import type { BitcoinLockResecuritize } from '../lib/txs/BitcoinLock.resecuritize.ts';
import BitcoinLiquidCreationController from '../overlays/BitcoinLiquidCreationController.vue';
import basicEmitter from '../emitters/basicEmitter.ts';
import {
  createBitcoinLockCouponsState,
  getBitcoinFissions,
  getBitcoinLockCoupons,
  getBitcoinLocks,
  getBitcoinTransactionOperations,
} from '../stores/bitcoin.ts';
import { getMainchainClient, getMiningFrames } from '../stores/mainchain.ts';
import { getWalletKeys } from '../stores/wallets.ts';
import { getMyVault, getVaults } from '../stores/vaults.ts';
import { getConfig } from '../stores/config.ts';
import { useCertificationController } from '../stores/certificationController.ts';
import { BitcoinLockStatus } from '../interfaces/IBitcoinLockRecord.ts';
import { createVueTestRenderer } from './helpers/vueRenderer.ts';
import type { BitcoinLiquidCreationState } from '../overlays/BitcoinLiquidCreationState.ts';

vi.mock('../stores/bitcoin.ts', async importOriginal => ({
  ...(await importOriginal()),
  getBitcoinFissions: vi.fn(),
  getBitcoinLockCoupons: vi.fn(),
  getBitcoinLocks: vi.fn(),
  getBitcoinTransactionOperations: vi.fn(),
}));
vi.mock('../stores/mainchain.ts', () => ({ getMainchainClient: vi.fn(), getMiningFrames: vi.fn() }));
vi.mock('../stores/wallets.ts', () => ({ getWalletKeys: vi.fn() }));
vi.mock('../stores/vaults.ts', () => ({ getVaults: vi.fn(), getMyVault: vi.fn() }));
vi.mock('../stores/config.ts', () => ({ getConfig: vi.fn() }));
vi.mock('../stores/certificationController.ts', async importOriginal => ({
  ...(await importOriginal()),
  useCertificationController: vi.fn(),
}));
vi.mock('../overlays/BitcoinLiquidCreationOverlay.vue', () => ({
  default: defineComponent({
    props: ['state'],
    emits: ['submit'],
    setup:
      (props, { emit }) =>
      () =>
        h('liquid-form', {
          state: props.state,
          onSubmit: (satoshis: bigint) => emit('submit', { satoshis }),
        }),
  }),
}));

describe('Liquid creation quotes', () => {
  let operation: BitcoinLiquidCreate;
  let client: ArgonClient;
  let vault: Vault;
  let specVersion: number;
  let currentTick: number;
  let priceIndexTick: number;
  let rateHistory: [bigint, bigint][];
  let blockWatch: BlockWatch;
  let upstream: UpstreamOperatorClient;
  let fissions: BitcoinFissions;
  const guaranteeRate = 120_000_000_000n;
  const currentRate = 110_000_000_000n;
  const ownerAccount = 'synthetic-liquid-owner';
  const txSigner = { address: ownerAccount } as TxSigner;
  const lock = { lockId: 7 } as IBitcoinLockRecord;

  beforeEach(() => {
    specVersion = 165;
    currentTick = 100;
    priceIndexTick = 100;
    rateHistory = [
      [80n, guaranteeRate],
      [90n, 180_000_000_000n],
      [100n, currentRate],
    ];
    const runtimeLock = {
      vaultId: 1,
      cosignerGuarantee: {
        basis: { satoshis: 1_000n, microgonsAtTargetPerBtc: guaranteeRate, tick: 70 },
        guaranteedMicrogons: 1_200_000n,
        fundHoldExtensions: {},
      },
      fundedSatoshis: 2_000n,
      fundingUtxos: [],
      fissionedSatoshis: 900n,
      ownerAccount,
      securityFees: 0n,
      couponPaidFees: 0n,
      vaultPubkey: '0x02',
      vaultClaimPubkey: '0x03',
      ownerPubkey: '0x02',
      vaultXpubSources: ['0x01020304', 1, 2],
      vaultClaimHeight: 10_000,
      openClaimHeight: 10_100,
      createdAtHeight: 1,
      securitizationHoldExpirationBitcoinHeight: null,
      utxoScriptPubkey: { type: 'P2WSH', value: { wscriptHash: '0x' + '00'.repeat(32) } },
      isFlexible: false,
      createdAtArgonBlock: 1,
    } satisfies NonNullable<RuntimeQueryResult<CurrentRuntimeQueries['bitcoinLocks']['locksById']>>;
    const registry = getOfflineRegistry();
    const snapshot = {
      registry,
      get runtimeVersion() {
        return registry.createType('RuntimeVersion', { specVersion });
      },
      query: {
        ticks: { currentTick: async () => currentTick },
        priceIndex: {
          current: async () => ({
            btcUsdPrice: new BigNumber(110_000),
            argonUsdPrice: new BigNumber(1),
            argonUsdTargetPrice: new BigNumber(1),
            tick: priceIndexTick,
          }),
        },
        bitcoinLocks: {
          locksById: { multi: async () => [runtimeLock] },
          lockReleaseRequestsById: async () => null,
          microgonPerBtcHistory: async () => rateHistory,
        },
        bitcoinUtxos: { confirmedBitcoinBlockTip: async () => ({ blockHeight: 100 }) },
        bitcoinFissions: {
          nextFissionIdByOwner: async () => 1,
          fissionByOwnerAndId: {
            entries: async () => [
              [
                { args: [ownerAccount, 0] },
                {
                  liquidId: 0,
                  lockId: 7,
                  satoshis: 900n,
                  microgonsAtTargetPerBtc: guaranteeRate,
                  liquidityPromised: 1_080_000n,
                  cosignerGuarantee: {
                    basis: { satoshis: 900n, microgonsAtTargetPerBtc: guaranteeRate, tick: 70 },
                    guaranteedMicrogons: 1_080_000n,
                    fundHoldExtensions: {},
                  },
                  createdAtArgonBlock: 1,
                  ratchetNumber: 0,
                  lastRatchetPriceTick: 70,
                  lastUpdatedArgonBlock: 1,
                },
              ],
            ],
          },
        },
      },
    };
    client = runtimeClient({
      query: {},
      rpc: { chain: { getFinalizedHead: async () => ({ toHex: () => '0x01' }) } },
      at: async () => snapshot,
    }) as unknown as ArgonClient;

    // Only the external vault read is replaced; coverage, collateral and rate selection stay real.
    vault = Object.assign(Object.create(Vault.prototype) as Vault, {
      vaultId: 1,
      operatorAccountId: 'synthetic-vault-operator',
      securitization: 2_400_000n,
      securitizationLocked: 2_280_000n,
      flexibleSecuritizationLocked: 0n,
      reservedSecuritizationSpace: 0n,
      terms: { bitcoinBaseFee: 0n, bitcoinAnnualPercentRate: new BigNumber(0.01) },
    });
    vi.spyOn(Vault, 'get').mockResolvedValue(vault);
    blockWatch = {
      getLatestFinalizedSnapshot: async () => ({
        block: { blockHash: `0x${'01'.repeat(32)}` },
        api: runtimeClient(snapshot),
      }),
    } as unknown as BlockWatch;
    upstream = {
      getBitcoinLockCoupons: vi.fn(),
      resolveOperatorHost: async () => 'upstream.test',
    } as unknown as UpstreamOperatorClient;
    fissions = { ownerAccount, getAll: () => [], getPendingLiquids: () => [] } as unknown as BitcoinFissions;
    operation = new BitcoinLiquidCreate(
      fissions,
      { data: { txInfos: [] } } as unknown as TransactionTracker,
      {} as BitcoinLocks,
      { vaultsById: {}, operatorNamesByVaultId: { 1: 'Synthetic Vault' } } as unknown as Vaults,
      {} as BitcoinLockResecuritize,
      upstream,
      blockWatch,
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it('uses paid Lock coverage for a partial Liquid at a full vault starting in runtime 166', async () => {
    vault.securitization = vault.securitizationLocked;
    const input = { allocations: [{ lock, satoshis: 100n }], txSigner, client };

    await expect(operation.preview(input)).rejects.toMatchObject({ maximumSatoshisByLockId: { 7: 0n } });

    specVersion = 166;
    await expect(operation.preview(input)).resolves.toMatchObject({
      maximumSatoshisByLockId: { 7: 1_090n },
      liquidityMicrogons: 110_000n,
      totalSecurityFeeMicrogons: 0n,
    });
  });

  it('refreshes an expired gift in the open form and waits for review before the next submit', async () => {
    const createdAt = new Date('2026-01-01T00:00:00Z');
    const coupon: IBitcoinLockCouponStatus = {
      coupon: {
        id: 1,
        userId: 1,
        sequence: 1,
        offerCode: 'synthetic-gift',
        vaultId: 1,
        maxSatoshis: 2_000n,
        estimatedGiftUsd: 1,
        btcPctFee: 2,
        feeCreditMicrogons: 1_000_000n,
        expiresAfterTicks: 60,
        expirationTick: 101,
        createdAt,
        updatedAt: createdAt,
      },
      status: 'Open',
      remainingFeeCreditMicrogons: 1_000_000n,
    };
    const readCoupons = vi.spyOn(upstream, 'getBitcoinLockCoupons').mockResolvedValue([coupon]);
    const config = { isLoaded: false, isLoadedPromise: Promise.resolve() } as ReturnType<typeof getConfig>;
    const currentLock = {
      ...lock,
      uuid: 'synthetic-lock',
      vaultId: 1,
      status: BitcoinLockStatus.LockFunded,
      fundedSatoshis: 2_000n,
      securitizedSatoshis: 2_000n,
    };
    const locks = {
      currentLoadPromise: Promise.resolve(),
      getAllLocks: () => [currentLock],
    } as unknown as BitcoinLocks;
    fissions.getAll = () => [
      new BitcoinFission({
        ownerAccount,
        fissionId: 0,
        liquidId: 0,
        lockId: 7,
        satoshis: 900n,
        microgonsAtTargetPerBtc: guaranteeRate,
        liquidityPromised: 1_080_000n,
        ratchetNumber: 0,
      }),
    ];
    const vaults = {
      loadCurrentState: async () => undefined,
      vaultsById: {},
      operatorNamesByVaultId: {},
      subscribeToVault: async () => () => undefined,
    } as unknown as ReturnType<typeof getVaults>;
    const scope = effectScope();
    const coupons = scope.run(() =>
      createBitcoinLockCouponsState({
        bitcoinLocks: locks,
        config,
        upstreamOperatorClient: upstream,
        vaults,
        walletKeys: { canSign: true },
      }),
    )!;
    await coupons.refresh();

    vi.mocked(getConfig).mockReturnValue(config);
    vi.mocked(getBitcoinLockCoupons).mockReturnValue(coupons);
    vi.mocked(getBitcoinLocks).mockReturnValue(locks);
    vi.mocked(getBitcoinFissions).mockReturnValue(fissions);
    vi.mocked(getBitcoinTransactionOperations, { partial: true }).mockReturnValue({ bitcoinLiquidCreate: operation });
    vi.mocked(getMainchainClient).mockResolvedValue(client);
    vi.mocked(getVaults).mockReturnValue(vaults);
    vi.mocked(getMyVault, { partial: true }).mockReturnValue({});
    vi.mocked(getWalletKeys, { partial: true }).mockReturnValue({ getLiquidLockingSigner: async () => txSigner });
    vi.mocked(getMiningFrames, { partial: true }).mockReturnValue({
      load: async () => undefined,
      onTick: () => ({ unsubscribe: () => undefined }),
    });
    vi.mocked(useCertificationController, { partial: true }).mockReturnValue({
      isCertificationStepComplete: () => true,
    });

    const { renderer, root } = createVueTestRenderer();
    const app = renderer.createApp(BitcoinLiquidCreationController);
    const readSnapshot = vi.spyOn(blockWatch, 'getLatestFinalizedSnapshot');
    app.mount(root);
    try {
      basicEmitter.emit('openBitcoinLiquidCreationOverlay');
      const form = () => root.children.find(node => node.type === 'liquid-form')!;
      const state = () => form().props.state as BitcoinLiquidCreationState;
      await vi.waitFor(() => expect(state().preview?.liquidityMicrogons).toBe(1_210_000n));
      expect(state().preview?.securityFeeMicrogons).toBe(0n);
      const snapshotsBeforeGiftChanged = readSnapshot.mock.calls.length;

      // Expiration is an upstream observation; the mounted form still holds its valid prior quote.
      const expired: IBitcoinLockCouponStatus = { ...coupon, status: 'Expired' };
      readCoupons
        .mockResolvedValueOnce([expired])
        .mockRejectedValueOnce(new Error('Gift refresh unavailable'))
        .mockResolvedValue([expired]);
      const submit = vi.spyOn(operation, 'submit').mockRejectedValue(new Error('Synthetic signing boundary'));
      (form().props.onSubmit as (satoshis: bigint) => void)(1_100n);
      await vi.waitFor(() => expect(state().errorMessage).toBe('Gift refresh unavailable'));
      expect(readSnapshot.mock.calls).toHaveLength(snapshotsBeforeGiftChanged);
      expect(coupons.currentCoupon).toBe(coupon);
      expect(state().preview!.securityFeeMicrogons).toBe(0n);
      expect(submit).not.toHaveBeenCalled();

      (form().props.onSubmit as (satoshis: bigint) => void)(1_100n);
      await vi.waitFor(() => expect(coupons.currentCoupon).toBeUndefined());
      await vi.waitFor(() => expect(state().isSubmitting).toBe(false));
      expect(state().preview!.securityFeeMicrogons).toBeGreaterThan(0n);
      expect(state().errorMessage).toContain('Your Bitcoin fee gift changed');
      expect(submit).not.toHaveBeenCalled();

      (form().props.onSubmit as (satoshis: bigint) => void)(1_100n);
      await vi.waitFor(() => expect(state().errorMessage).toBe('Synthetic signing boundary'));
      expect(state().preview!.securityFeeMicrogons).toBeGreaterThan(0n);
    } finally {
      app.unmount();
      scope.stop();
    }
  });

  it('quotes new Liquids after the price of an existing Fission guarantee expires', async () => {
    const input = { allocations: [{ lock, satoshis: 100n }], txSigner, client };
    const growth = { allocations: [{ lock, satoshis: 500n }], txSigner, client };

    expect(await operation.preview(input)).toMatchObject({
      maximumSatoshisByLockId: { 7: 1_100n },
      liquidityMicrogons: 110_000n,
      microgonsAtTargetPerBtc: currentRate,
      microgonsAtTargetPerBtcTick: 100,
    });

    currentTick = 101;
    expect((await operation.preview(growth)).liquidityMicrogons).toBe(550_000n);

    currentTick = priceIndexTick = 111;
    rateHistory = [
      [90n, 180_000_000_000n],
      [100n, currentRate],
    ];
    expect(await operation.preview(growth)).toMatchObject({
      maximumSatoshisByLockId: { 7: 1_100n },
      liquidityMicrogons: 550_000n,
      microgonsAtTargetPerBtc: currentRate,
    });
  });

  it('uses a fresh current index without changing an unchanged rate’s historical tick', async () => {
    rateHistory = [[100n, currentRate]];
    currentTick = 120;
    priceIndexTick = 120;
    const input = { allocations: [{ lock, satoshis: 100n }], txSigner, client };
    expect((await operation.preview(input)).liquidityMicrogons).toBe(110_000n);

    currentTick = 121;
    priceIndexTick = 121;
    expect(await operation.preview(input)).toMatchObject({
      liquidityMicrogons: 110_000n,
      microgonsAtTargetPerBtc: currentRate,
      microgonsAtTargetPerBtcTick: 100,
    });

    // An old index cannot keep an old rate eligible merely because their values match.
    priceIndexTick = 100;
    await expect(operation.preview(input)).rejects.toThrow(BitcoinLiquidCreateStateChangedError);
    await expect(operation.preview(input)).rejects.toThrow('Wait for a fresh Bitcoin price and retry.');
    await expect(operation.prepare(input)).rejects.toThrow('Wait for a fresh Bitcoin price and retry.');

    priceIndexTick = 121;
    expect((await operation.preview(input)).liquidityMicrogons).toBe(110_000n);
  });
});
