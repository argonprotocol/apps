import { buildPriceIndexSubmitTx } from '@argonprotocol/apps-core';
import { getHistoricalBitcoinLockDetails } from '../lib/recovery/BitcoinLockHistory.ts';
import { BitcoinFissionRecovery } from '../lib/recovery/BitcoinFissions.ts';
import { getFinalizedClient } from '../stores/mainchain.ts';
import { integrationNetwork as sharedNetwork } from '@argonprotocol/apps-core/__test__/integration.setup.ts';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { computed, reactive } from 'vue';
import docker from 'docker-compose';
import { COMPOSE_CONFIG, COMPOSE_DIR } from '@argonprotocol/apps-core/__test__/startArgonTestNetwork.ts';

import { SKIP_E2E, teardown } from '@argonprotocol/testing';
import {
  BitcoinFission,
  BitcoinLock,
  Currency,
  NetworkConfig,
  SATS_PER_BTC,
  Vault,
  UserRole,
  type ArgonClient,
} from '@argonprotocol/apps-core';
import { Keyring, toFixedNumber } from '@argonprotocol/mainchain';
import {
  expectedRuntimeSpec,
  integrationAccountUri,
  type IntegrationNetwork,
} from '@argonprotocol/apps-core/__test__/integrationNetwork.ts';
import {
  createBitcoinAddress,
  generateBlocks,
  sendBitcoinToAddress,
  runBtcCli,
} from '@argonprotocol/apps-core/__test__/helpers/bitcoinCli.ts';
import {
  getTestMainchainClient,
  submitAndFinalize,
  sudoSubmitAndFinalize,
} from '@argonprotocol/apps-core/__test__/helpers/mainchain.ts';
import { waitFor } from '@argonprotocol/apps-core/__test__/helpers/waitFor.ts';

import { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import { BitcoinLockWalletFundingError } from '../lib/BitcoinLocks.ts';
import { WalletForBitcoin } from '../lib/WalletForBitcoin.ts';
import type { IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import { UpstreamOperatorClient } from '../lib/UpstreamOperatorClient.ts';
import { BitcoinLiquidClose } from '../lib/txs/BitcoinLiquid.close.ts';
import { BitcoinLiquidCreate, BitcoinLiquidCreateStateChangedError } from '../lib/txs/BitcoinLiquid.create.ts';
import { BitcoinLiquidRatchet } from '../lib/txs/BitcoinLiquid.ratchet.ts';
import { BitcoinLockResecuritize } from '../lib/txs/BitcoinLock.resecuritize.ts';
import {
  cleanupBitcoinLocksHarness,
  createBitcoinLocksHarness,
  type BitcoinLocksHarness,
} from './helpers/bitcoinLocksHarness.ts';
import { AppVaultOperator } from '../../e2e/actors/AppVaultOperator.ts';
import type { WalletKeys } from '../lib/WalletKeys.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { Db as RouterDb } from '../../router/src/Db.ts';
import { BitcoinLockCouponService } from '../../router/src/BitcoinLockCouponService.ts';
import { BotUpstreamClient } from '../../router/src/BotUpstreamClient.ts';
import { BitcoinLockFeeCouponService } from '../../bot/src/BitcoinLockFeeCouponService.ts';
import { DelegateSubmitLane } from '../../bot/src/DelegateSubmitLane.ts';

const walletFundingMicrogons = 500_000_000n;

let network: IntegrationNetwork;
let minerAddress: string;
const priceOracle = new Keyring({ type: 'sr25519' }).addFromUri('//Eve//oracle');

describe.skipIf(SKIP_E2E).sequential('Bitcoin Liquids integration', { timeout: 300_000 }, () => {
  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    network = sharedNetwork;
    minerAddress = createBitcoinAddress();

    const client = await getTestMainchainClient(network.archiveUrl);
    try {
      expect(client.runtimeVersion.specVersion.toNumber()).toBe(expectedRuntimeSpec);
      await waitFor(90_000, 'shared Bitcoin pricing', async () => {
        const snapshot = await getFinalizedClient(client);
        const [price, history] = await Promise.all([
          snapshot.query.priceIndex.current(),
          snapshot.query.bitcoinLocks.microgonPerBtcHistory(),
        ]);
        return price?.btcUsdPrice.isGreaterThan(0) && history?.length ? true : undefined;
      });
    } finally {
      await client.disconnect();
    }
  }, 240_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await teardown();
  });

  it('creates one Liquid from a funded Lock through the application operation', async () => {
    const harness = await createHarness();

    try {
      const targetLiquidity = harness.myVault.createdVault!.availableBitcoinSpace() / 5n;
      const client = await harness.clients.get(false);
      await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
      const lock = await createFundedLock(harness, targetLiquidity, { verifyRestoredCreation: true });
      const { createLiquid, fissions } = await createLiquidServices(harness);
      const txSigner = await harness.walletKeys.getLiquidLockingSigner();
      const satoshis = lock.securitizedSatoshis / 2n;

      await waitFor(90_000, 'fresh unchanged Bitcoin price with an older history entry', async () => {
        const snapshot = await getFinalizedClient(client);
        const [priceIndex, history, currentTick] = await Promise.all([
          Currency.fetchPriceIndex(snapshot),
          snapshot.query.bitcoinLocks.microgonPerBtcHistory(),
          snapshot.query.ticks.currentTick(),
        ]);
        if (priceIndex.lastUpdatedTick === undefined || priceIndex.lastUpdatedTick < currentTick - 20) return;

        const latestRate = history?.at(-1);
        if (!latestRate) return;
        const [rateTick, rate] = latestRate;
        if (rate !== priceIndex.getSatoshiPriceInTargetMicrogons(SATS_PER_BTC)) return;

        const rateAge = BigInt(currentTick) - rateTick;
        return rateAge >= 21n;
      });

      const preview = await createLiquid.preview({
        allocations: [{ lock, satoshis: satoshis }],
        txSigner,
        client,
      });
      expect(preview.maximumSatoshisByLockId).toEqual({ [lock.lockId!]: lock.securitizedSatoshis });
      expect(preview.liquidityMicrogons).toBeGreaterThan(0n);

      const txInfo = await createLiquid.submit({
        allocations: [{ lock, satoshis: satoshis }],
        txSigner,
        client,
      });
      await txInfo.txResult.waitForFinalizedBlock;
      await txInfo.waitForPostProcessing;

      const current = await BitcoinFission.getAllByOwner(client, txSigner.address);
      expect(current).toHaveLength(1);
      expect(current[0]).toMatchObject({
        ownerAccount: txSigner.address,
        fissionId: 0,
        liquidId: 1,
        lockId: lock.lockId,
        satoshis: satoshis,
      });
      expect(current[0].liquidityPromised).toBeGreaterThan(0n);

      const currentLock = await BitcoinLock.get(client, lock.lockId!);
      expect(currentLock?.fissionedSatoshis).toBe(satoshis);
      expect(fissions.getLiquids()).toEqual([
        expect.objectContaining({
          liquidId: 1,
          fissions: [expect.objectContaining({ fissionId: 0, lockId: lock.lockId })],
        }),
      ]);

      const second = await createLiquid.submit({
        allocations: [{ lock, satoshis }],
        txSigner,
        client,
      });
      await second.txResult.waitForFinalizedBlock;
      await second.waitForPostProcessing;
      expect(second.tx.metadataJson.liquidId).toBe(2);
      const afterSecond = await BitcoinFission.getAllByOwner(client, txSigner.address);
      expect(afterSecond.map(fission => [fission.fissionId, fission.liquidId]).sort()).toEqual([
        [0, 1],
        [1, 2],
      ]);
      expect(
        fissions
          .getLiquids()
          .map(liquid => liquid.liquidId)
          .sort(),
      ).toEqual([1, 2]);
    } finally {
      await cleanupBitcoinLocksHarness(harness);
    }
  });

  it.each(['price', 'coverage'] as const)(
    'preserves independent %s targets through paid application Liquid flows on both runtimes',
    { tags: ['exclusive-argon-network'], timeout: 420_000 },
    async change => {
      const operator = await createHarness(
        createMockWalletKeys(
          integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, `operator-${change}`),
        ),
      );
      const vault = operator.myVault.createdVault!;
      const delegate = await operator.walletKeys.getVaultDelegateSigner();
      const operatorSigner = await operator.walletKeys.getVaultingSigner();
      await cleanupBitcoinLocksHarness(operator);
      const harness = await createHarness(
        createMockWalletKeys(
          integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, `owner-${change}`),
        ),
      );
      const client = await harness.clients.get(false);
      const spec = client.runtimeVersion.specVersion.toNumber();
      expect(spec).toBe(expectedRuntimeSpec);

      const routerDb = new RouterDb(':memory:');
      routerDb.migrate();
      const composeOptions = {
        cwd: COMPOSE_DIR,
        config: COMPOSE_CONFIG,
        env: { ...process.env, COMPOSE_PROJECT_NAME: inject('argonIntegrationSession').composeProjectName },
      };
      try {
        await docker.pauseOne('bitcoin-miner', composeOptions);
        await submitBitcoinPrice(harness, { btcUsdPrice: 120_000 });
        const lock = await createFundedLock(harness, 2_000_000n, { vault });
        const confirmedHeight = Number(runBtcCli(['getblockcount'])) - 6;
        await waitFor(90_000, 'all manually mined Bitcoin headers to finalize', async () => {
          const snapshot = await getFinalizedClient(client);
          const tip = await snapshot.query.bitcoinUtxos.confirmedBitcoinBlockTip();
          if (tip?.blockHeight === confirmedHeight) return true;
        });
        const txSigner = await harness.walletKeys.getLiquidLockingSigner();
        const upstream = new UpstreamOperatorClient(undefined, () => 'synthetic-operator');
        const signer = new BitcoinLockFeeCouponService(
          harness.clients,
          vault.operatorAccountId,
          new DelegateSubmitLane(delegate),
        );
        const botClient = new BotUpstreamClient('http://127.0.0.1:1');
        vi.spyOn(botClient, 'signBitcoinLockFeeCoupon').mockImplementation(request => signer.sign(request));
        const couponService = new BitcoinLockCouponService({
          db: routerDb,
          botClient,
          queryFinalizedState: async query => query(await getFinalizedClient(client)),
        });
        const member = routerDb.usersTable.insertUser({ role: UserRole.Member, name: 'Synthetic member' });
        vi.spyOn(upstream, 'getBitcoinLockCoupons').mockImplementation(() => couponService.getByUserId(member.id));
        vi.spyOn(upstream, 'initializeBitcoinLock').mockImplementation(async (offerCode, payload) => {
          const result = await couponService.authorizeInitialization(offerCode, payload);
          return {
            bitcoinLock: result.status,
            execution: { type: 'FeeCoupon', requestId: result.use.requestId, feeCoupon: result.use.feeCoupon! },
          };
        });
        let rejectFinalizedAcknowledgment = change === 'price';
        vi.spyOn(upstream, 'recordBitcoinLockFeeCouponUse').mockImplementation(async (requestId, status) => {
          if (status === 'Finalized' && rejectFinalizedAcknowledgment) {
            rejectFinalizedAcknowledgment = false;
            throw new Error('Synthetic coupon acknowledgment unavailable');
          }
          await couponService.reportFeeCouponUse(requestId, txSigner.address);
        });
        const { createLiquid, ratchetLiquid, closeLiquid, fissions } = await createLiquidServices(harness, upstream);
        expect(txSigner.address).not.toBe(vault.operatorAccountId);
        const funded = (await BitcoinLock.get(client, lock.lockId!))!;
        const half = funded.fundedSatoshis / 2n;
        const baseRate = await submitBitcoinPrice(harness, { btcUsdPrice: 120_000 });
        const first = await createLiquid.submit({ allocations: [{ lock, satoshis: half }], txSigner, client });
        await first.waitForPostProcessing;
        const sibling = (await BitcoinFission.get(
          client,
          txSigner.address,
          first.tx.metadataJson.fissions[0].fissionId,
        ))!;

        // A different lower price is already valid within the shared 160 guarantee.
        const lowerRate = await submitBitcoinPrice(harness, { btcUsdPrice: 110_000 });
        const lowerInput = { allocations: [{ lock, satoshis: half / 2n }], txSigner, client };
        const lowerPreview = await createLiquid.preview(lowerInput);
        expect(lowerPreview.maximumSatoshisByLockId[lock.lockId!]).toBe(funded.fundedSatoshis - half);
        expect(lowerPreview.totalSecurityFeeMicrogons).toBe(0n);
        const lower = await createLiquid.submit(lowerInput);
        await lower.waitForPostProcessing;
        expect(
          (await BitcoinFission.get(client, txSigner.address, lower.tx.metadataJson.fissions[0].fissionId))
            ?.microgonsAtTargetPerBtc,
        ).toBe(lowerRate);
        const lowerClose = await closeLiquid.submit({ liquidId: lower.tx.metadataJson.liquidId, txSigner, client });
        await lowerClose.waitForPostProcessing;

        // Lower required coverage at the same BTC rate must retain usable Bitcoin without another fee.
        const lowerCoverageRate = await submitBitcoinPrice(harness, { btcUsdPrice: 120_000, argonUsdPrice: 1.0 });
        expect(lowerCoverageRate).toBe(baseRate);
        const lowerCoverageInput = { allocations: [{ lock, satoshis: half / 2n }], txSigner, client };
        const lowerCoveragePreview = await createLiquid.preview(lowerCoverageInput);
        expect(lowerCoveragePreview.liquidityMicrogons).toBeLessThan(((half / 2n) * baseRate) / SATS_PER_BTC);
        expect(lowerCoveragePreview.totalSecurityFeeMicrogons).toBe(0n);
        expect(lowerCoveragePreview.maximumSatoshisByLockId[lock.lockId!]).toBe(funded.fundedSatoshis - half);
        const feesBeforeDecrease = (await BitcoinLock.get(client, lock.lockId!))!.securityFees;
        const lowerCoverage = await createLiquid.submit(lowerCoverageInput);
        await lowerCoverage.waitForPostProcessing;
        expect(
          await BitcoinFission.get(client, txSigner.address, lowerCoverage.tx.metadataJson.fissions[0].fissionId),
        ).toMatchObject({
          satoshis: half / 2n,
          microgonsAtTargetPerBtc: baseRate,
          liquidityPromised: lowerCoveragePreview.liquidityMicrogons,
        });
        expect((await BitcoinLock.get(client, lock.lockId!))!.securityFees).toBe(feesBeforeDecrease);
        const lowerCoverageClose = await closeLiquid.submit({
          liquidId: lowerCoverage.tx.metadataJson.liquidId,
          txSigner,
          client,
        });
        await lowerCoverageClose.waitForPostProcessing;

        let rate = await submitBitcoinPrice(harness, {
          btcUsdPrice: change === 'price' ? 144_000 : 120_000,
          argonUsdPrice: change === 'coverage' ? 0.795 : 1.06,
        });
        if (change === 'coverage') {
          expect(rate).toBe(baseRate);
          const history = await client.raw.query.bitcoinLocks.microgonPerBtcHistory();
          const samePriceHistory = history.registry.createType(
            history.toRawType(),
            history.filter(([, value]) => value.toBigInt() === baseRate),
          );
          await sudoSubmitAndFinalize(
            client,
            client.tx.system.setStorage([
              [client.raw.query.bitcoinLocks.microgonPerBtcHistory.key(), samePriceHistory.toHex()],
            ]),
          );
        }
        const before = (await BitcoinLock.get(client, lock.lockId!))!;
        const recordsBefore = (await harness.db.bitcoinFissionsTable.fetchAll(txSigner.address)).map(
          ({ fissionId, liquidId, lockId, microgonsAtTargetPerBtc, liquidityPromised, ratchetNumber }) => ({
            fissionId,
            liquidId,
            lockId,
            microgonsAtTargetPerBtc,
            liquidityPromised,
            ratchetNumber,
          }),
        );
        const nextId = await BitcoinFission.nextId(client, txSigner.address);
        let selectedSatoshis = before.fundedSatoshis - before.fissionedSatoshis;

        if (change === 'coverage') {
          const currentVault = await Vault.get(client, vault.vaultId);
          const availableCollateral = 2_000n;
          await submitAndFinalize(
            client,
            client.tx.vaults.setReservedSecuritizationSpace(
              currentVault.availableSecuritizationSpace(txSigner.address) - availableCollateral,
            ),
            operatorSigner,
          );
          const constrainedPreview = await createLiquid
            .preview({ allocations: [{ lock, satoshis: selectedSatoshis }], txSigner, client })
            .catch((error: unknown) => {
              if (error instanceof BitcoinLiquidCreateStateChangedError) return error;
              throw error;
            });
          expect(constrainedPreview).toBeInstanceOf(BitcoinLiquidCreateStateChangedError);
          expect(constrainedPreview).toMatchObject({
            message: 'The selected vaults can no longer guarantee the full selected Bitcoin amount.',
          });
          const maximumSatoshis = constrainedPreview.maximumSatoshisByLockId[lock.lockId!];
          expect(maximumSatoshis).toBeGreaterThan(0n);
          expect(maximumSatoshis).toBeLessThan(selectedSatoshis);
          await expect(
            submitAndFinalize(
              client,
              BitcoinFission.createTx({
                client,
                fissionId: nextId,
                liquidId: nextId + 1,
                lockId: lock.lockId!,
                satoshis: maximumSatoshis + 1n,
                microgonsAtTargetPerBtc: rate,
              }),
              txSigner,
              { useLatestNonce: true },
            ),
          ).rejects.toMatchObject({ errorCode: 'bitcoinFissions.ResecuritizationFailed' });
          expect(await BitcoinFission.get(client, txSigner.address, nextId)).toBeUndefined();
          expect((await BitcoinLock.get(client, lock.lockId!))?.securityFees).toBe(before.securityFees);
          expect(await harness.db.bitcoinFissionsTable.fetchAll(txSigner.address)).toMatchObject(recordsBefore);
          selectedSatoshis = maximumSatoshis;
        }

        const allocations: Parameters<BitcoinLiquidCreate['submit']>[0]['allocations'] = [
          { lock, satoshis: selectedSatoshis },
        ];
        let preparedRequestId: string | undefined;
        if (change === 'price') {
          // Keep scheduled Liquid mints paused while comparing fixed wallet budgets.
          await submitBitcoinPrice(harness, { btcUsdPrice: 144_000, argonUsdPrice: 1.05 });
          await couponService.create({
            userId: member.id,
            vaultId: vault.vaultId,
            maxSatoshis: funded.fundedSatoshis,
            estimatedGiftUsd: 0.5,
            feeCreditMicrogons: 500_000n,
            expiresAfterTicks: 1_000,
          });
          allocations[0].operatorCoupon = await couponService.activateLatest(member.id, txSigner.address);
          const balance = (await client.query.system.account(txSigner.address)).data.free;
          await sudoSubmitAndFinalize(
            client,
            client.tx.balances.forceSetBalance(txSigner.address, client.consts.balances.existentialDeposit + 100_000n),
          );
          await expect(createLiquid.submit({ allocations, txSigner, client })).rejects.toBeInstanceOf(
            BitcoinLockWalletFundingError,
          );
          const reserved = (await couponService.getByUserId(member.id))[0];
          expect(reserved.uses).toHaveLength(1);
          expect(reserved.uses![0].status).toBe('Prepared');
          preparedRequestId = reserved.uses![0].requestId;
          expect(
            await client.query.bitcoinLocks.lastFeeCouponNonceByVaultAndAccount(vault.vaultId, txSigner.address),
          ).toBeNull();
          expect(await BitcoinFission.get(client, txSigner.address, nextId)).toBeUndefined();
          expect((await BitcoinLock.get(client, lock.lockId!))?.securityFees).toBe(before.securityFees);
          expect(await harness.db.bitcoinFissionsTable.fetchAll(txSigner.address)).toMatchObject(recordsBefore);
          // Repricing the failed-before-submit purchase reauthorizes the same reserved nonce.
          rate = await submitBitcoinPrice(harness, { btcUsdPrice: 145_000, argonUsdPrice: 1.05 });
          allocations[0].operatorCoupon = reserved;

          const maximumPreview = await createLiquid.preview({ allocations, txSigner, client });
          expect(maximumPreview.maximumSatoshisByLockId[lock.lockId!]).toBe(selectedSatoshis);
          const preparedWithGift = await createLiquid.prepare({ allocations, txSigner, client });
          expect(preparedWithGift.unavailableBalance).toBe(maximumPreview.securityFeeMicrogons);
          const walletBudget =
            client.consts.balances.existentialDeposit +
            preparedWithGift.txFeePlusTip +
            preparedWithGift.unavailableBalance! +
            maximumPreview.couponCreditMicrogons / 2n;
          await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(txSigner.address, walletBudget));
          await submitBitcoinPrice(harness, { btcUsdPrice: 145_000, argonUsdPrice: 1.05 });
          const affordableWithGift = await createLiquid.prepare({ allocations, txSigner, client });
          expect(affordableWithGift.availableBalance).toBe(walletBudget);
          expect(affordableWithGift.canAfford).toBe(true);
          await submitBitcoinPrice(harness, { btcUsdPrice: 145_000, argonUsdPrice: 1.05 });
          const preparedWithoutGift = await createLiquid.prepare({
            allocations: [{ lock, satoshis: selectedSatoshis }],
            txSigner,
            client,
          });
          expect(preparedWithoutGift.unavailableBalance).toBe(maximumPreview.totalSecurityFeeMicrogons);
          expect(preparedWithoutGift.availableBalance).toBe(walletBudget);
          expect(preparedWithoutGift.canAfford).toBe(false);
          await sudoSubmitAndFinalize(client, client.tx.balances.forceSetBalance(txSigner.address, balance));
          await submitBitcoinPrice(harness, { btcUsdPrice: 145_000 });
        }
        const beforeVault = await Vault.get(client, vault.vaultId);
        const preview = await createLiquid.preview({ allocations, txSigner, client });
        expect(preview.totalSecurityFeeMicrogons).toBeGreaterThan(0n);
        const selected = await createLiquid.submit({ allocations, txSigner, client });
        if (change === 'price') {
          await expect(selected.waitForPostProcessing).rejects.toThrow('Synthetic coupon acknowledgment unavailable');
          const charged = (await BitcoinLock.get(client, lock.lockId!))!.securityFees;
          createLiquid.resume(selected);
          await selected.waitForPostProcessing;
          expect((await BitcoinLock.get(client, lock.lockId!))!.securityFees).toBe(charged);
        } else await selected.waitForPostProcessing;
        const selectedId = selected.tx.metadataJson.fissions[0].fissionId;
        const native = (await BitcoinFission.get(client, txSigner.address, selectedId))!;
        const after = (await BitcoinLock.get(client, lock.lockId!))!;
        await waitFor(30_000, 'loaded Lock to publish its finalized Liquid allocation', async () => {
          if (
            lock.fissionedSatoshis === after.fissionedSatoshis &&
            lock.securityFees === after.securityFees &&
            lock.securitizationCoverageMicrogons === after.securitizationCoverageMicrogons
          )
            return true;
        });
        expect(await harness.db.bitcoinLocksTable.getByLockId(lock.lockId!)).toMatchObject({
          fissionedSatoshis: after.fissionedSatoshis,
          securityFees: after.securityFees,
          securitizationCoverageMicrogons: after.securitizationCoverageMicrogons,
        });
        expect(native.microgonsAtTargetPerBtc).toBe(rate);
        expect(after.securityFees - before.securityFees).toBe(preview.totalSecurityFeeMicrogons);
        const couponCredit = change === 'price' ? 500_000n : 0n;
        expect(after.couponFeesPaid - before.couponFeesPaid).toBe(couponCredit);
        expect(preview.securityFeeMicrogons).toBe(preview.totalSecurityFeeMicrogons - couponCredit);
        if (change === 'price') {
          const used = (await couponService.getByUserId(member.id))[0];
          expect(used.uses).toHaveLength(1);
          expect(used.uses![0]).toMatchObject({ requestId: preparedRequestId, status: 'Finalized' });
          expect(used.usedFeeCreditMicrogons).toBe(500_000n);
          expect(
            await client.query.bitcoinLocks.lastFeeCouponNonceByVaultAndAccount(vault.vaultId, txSigner.address),
          ).toBe(1n);
        }
        const afterVault = await Vault.get(client, vault.vaultId);

        const transferredCoverage =
          before.cosignerGuarantee!.guaranteedMicrogons - after.cosignerGuarantee!.guaranteedMicrogons;
        expect(afterVault.securitizationLocked - beforeVault.securitizationLocked).toBe(
          native.cosignerGuarantee!.guaranteedMicrogons - transferredCoverage,
        );
        expect(await BitcoinFission.get(client, txSigner.address, sibling.fissionId)).toEqual(sibling);
        expect(fissions.getAll().find(fission => fission.fissionId === selectedId)).toMatchObject({
          microgonsAtTargetPerBtc: rate,
          liquidityPromised: native.liquidityPromised,
        });
        expect(
          (await harness.db.bitcoinFissionsTable.fetchAll(txSigner.address)).find(
            fission => fission.fissionId === selectedId,
          ),
        ).toMatchObject({ microgonsAtTargetPerBtc: rate, liquidityPromised: native.liquidityPromised });
        const historicalApi = await harness.miningFrames.blockWatch.getApi(
          await harness.miningFrames.blockWatch.getHeader(selected.tx.blockHeight!),
        );
        const historicalLock = (await getHistoricalBitcoinLockDetails(historicalApi, lock.lockId!))!;
        expect(historicalLock.securityFees).toBe(after.securityFees);
        expect(historicalLock.couponFeesPaid).toBe(after.couponFeesPaid);
        expect(historicalLock.securitizationCoverageMicrogons).toBe(after.securitizationCoverageMicrogons);
        expect(
          fissions.getRecords().find(fission => fission.fissionId === selectedId)?.ratchets[0].netSecurityFee,
        ).toBe(preview.securityFeeMicrogons);

        expect(selected.tx.metadataJson.resecuritizations).toEqual([]);
        expect(native.cosignerGuarantee?.guaranteedMicrogons).toBeGreaterThanOrEqual(native.liquidityPromised);
        expect(fissions.getAll().find(fission => fission.fissionId === selectedId)?.cosignerGuarantee).toEqual(
          native.cosignerGuarantee,
        );

        if (change === 'price') {
          const invalid = await ratchetLiquid.submit({
            liquidId: native.liquidId,
            microgonsAtTargetPerBtc: 1n,
            txSigner,
            client,
          });
          await expect(invalid.waitForPostProcessing).rejects.toThrow();
          expect(await BitcoinFission.get(client, txSigner.address, selectedId)).toEqual(native);
          expect(await BitcoinFission.get(client, txSigner.address, sibling.fissionId)).toEqual(sibling);
          expect((await BitcoinLock.get(client, lock.lockId!))?.securityFees).toBe(after.securityFees);
          await couponService.create({
            userId: member.id,
            vaultId: vault.vaultId,
            maxSatoshis: funded.fundedSatoshis,
            estimatedGiftUsd: 0.2,
            feeCreditMicrogons: 200_000n,
            expiresAfterTicks: 1_000,
          });
          const ratchetGift = await couponService.activateLatest(member.id, txSigner.address);
          const higherRate = await submitBitcoinPrice(harness, { btcUsdPrice: 172_800 });
          const input = { liquidId: native.liquidId, microgonsAtTargetPerBtc: higherRate, txSigner, client };
          const prepared = await ratchetLiquid.prepare(input);
          const beforeRatchet = (await BitcoinLock.get(client, lock.lockId!))!;
          const ratchet = await ratchetLiquid.submit(input, prepared);
          await ratchet.waitForPostProcessing;
          const afterRatchet = (await BitcoinLock.get(client, lock.lockId!))!;
          const ratchetFee = afterRatchet.securityFees - beforeRatchet.securityFees;
          expect(ratchetFee).toBeGreaterThan(0n);
          expect(afterRatchet.couponFeesPaid - beforeRatchet.couponFeesPaid).toBe(200_000n);
          expect(prepared.unavailableBalance).toBe(ratchetFee - 200_000n);

          expect(
            fissions
              .getRecords()
              .find(fission => fission.fissionId === selectedId)
              ?.ratchets.at(-1)?.netSecurityFee,
          ).toBe(ratchetFee - 200_000n);
          const usedRatchetGift = (await couponService.getByUserId(member.id)).find(
            gift => gift.coupon.id === ratchetGift.coupon.id,
          )!;
          expect(usedRatchetGift.uses).toHaveLength(1);
          expect(usedRatchetGift.uses![0].status).toBe('Finalized');
          expect(usedRatchetGift.usedFeeCreditMicrogons).toBe(200_000n);
          expect(
            await client.query.bitcoinLocks.lastFeeCouponNonceByVaultAndAccount(vault.vaultId, txSigner.address),
          ).toBe(2n);
          await waitFor(30_000, 'loaded Lock to publish its finalized ratchet fee', async () => {
            if (
              lock.securityFees === afterRatchet.securityFees &&
              lock.securitizationCoverageMicrogons === afterRatchet.securitizationCoverageMicrogons
            )
              return true;
          });
          expect((await BitcoinFission.get(client, txSigner.address, selectedId))?.ratchetNumber).toBe(1);
          expect(await BitcoinFission.get(client, txSigner.address, sibling.fissionId)).toEqual(sibling);
          expect(fissions.getAll().find(fission => fission.fissionId === selectedId)?.microgonsAtTargetPerBtc).toBe(
            higherRate,
          );
        }
        const beforeClose = (await BitcoinLock.get(client, lock.lockId!))!;
        const close = await closeLiquid.submit({ liquidId: native.liquidId, txSigner, client });
        await close.waitForPostProcessing;
        expect(await BitcoinFission.get(client, txSigner.address, selectedId)).toBeUndefined();
        expect(await BitcoinFission.get(client, txSigner.address, sibling.fissionId)).toEqual(sibling);
        expect(fissions.getLiquids().find(liquid => liquid.liquidId === native.liquidId)?.isClosed).toBe(true);
        const closed = (await BitcoinLock.get(client, lock.lockId!))!;
        expect(closed.securityFees).toBe(beforeClose.securityFees);
        expect(closed.couponFeesPaid).toBe(beforeClose.couponFeesPaid);
        expect(closed.fissionedSatoshis).toBe(sibling.satoshis);
        await waitFor(30_000, 'loaded Lock to publish its returned guarantee', async () => {
          if (
            lock.fissionedSatoshis === closed.fissionedSatoshis &&
            lock.securitizationCoverageMicrogons === closed.securitizationCoverageMicrogons
          )
            return true;
        });
        expect(await harness.db.bitcoinLocksTable.getByLockId(lock.lockId!)).toMatchObject({
          fissionedSatoshis: closed.fissionedSatoshis,
          securityFees: closed.securityFees,
          securitizationCoverageMicrogons: closed.securitizationCoverageMicrogons,
        });
        const replay = new BitcoinFissionRecovery(Promise.resolve(harness.db), txSigner.address);
        await replay.beginHistoryReplay({ replace: true });
        for (let blockNumber = first.tx.blockHeight!; blockNumber <= close.tx.blockHeight!; blockNumber += 1) {
          const block = await harness.miningFrames.blockWatch.getHeader(blockNumber);
          const { events } = await harness.miningFrames.blockWatch.getEventsWithSpec(block);
          await replay.recoverBlock(block, events);
        }
        const recovered = await replay.prepareHistoryReplay();
        expect([...recovered.failuresByLockId.values()]).toEqual([]);
        const selectedHistory = recovered.records.find(record => record.fissionId === selectedId)!;
        const storedHistory = (await harness.db.bitcoinFissionsTable.fetchAll(txSigner.address)).find(
          record => record.fissionId === selectedId,
        )!;
        expect(selectedHistory.ratchets.map(ratchet => ratchet.netSecurityFee)).toEqual(
          storedHistory.ratchets.map(ratchet => ratchet.netSecurityFee),
        );
        expect(selectedHistory.closedAtArgonBlock).toBe(storedHistory.closedAtArgonBlock);
        expect(selectedHistory.ratchets[0].netSecurityFee).toBe(preview.securityFeeMicrogons);
        await replay.finishHistoryReplay();
        expect(closed.cosignerGuarantee!.guaranteedMicrogons).toBeGreaterThan(
          beforeClose.cosignerGuarantee!.guaranteedMicrogons,
        );
      } finally {
        await docker.unpauseOne('bitcoin-miner', composeOptions);
        await submitBitcoinPrice(harness, { btcUsdPrice: 120_000, argonUsdPrice: 1.06 });
        routerDb.close();
        await cleanupBitcoinLocksHarness(harness);
      }
    },
  );

  it('creates one Liquid with exact allocations from two funded Locks', async () => {
    const harness = await createHarness();

    try {
      const targetLiquidity = harness.myVault.createdVault!.availableBitcoinSpace() / 10n;
      const client = await harness.clients.get(false);
      await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
      const firstLock = await createFundedLock(harness, targetLiquidity);
      const secondLock = await createFundedLock(harness, targetLiquidity);
      const allocations = [
        { lock: firstLock, satoshis: firstLock.securitizedSatoshis },
        { lock: secondLock, satoshis: secondLock.securitizedSatoshis },
      ];
      const { createLiquid, fissions } = await createLiquidServices(harness);
      const txSigner = await harness.walletKeys.getLiquidLockingSigner();

      const txInfo = await createLiquid.submit({ allocations, txSigner, client });
      await txInfo.txResult.waitForFinalizedBlock;
      await txInfo.waitForPostProcessing;

      const current = (await BitcoinFission.getAllByOwner(client, txSigner.address)).sort(
        (left, right) => left.fissionId - right.fissionId,
      );
      expect(current).toHaveLength(2);
      expect(current.map(fission => fission.fissionId)).toEqual([0, 1]);
      expect(current.map(fission => fission.liquidId)).toEqual([1, 1]);
      expect(current.map(fission => ({ lockId: fission.lockId, satoshis: fission.satoshis }))).toEqual([
        { lockId: firstLock.lockId, satoshis: allocations[0].satoshis },
        { lockId: secondLock.lockId, satoshis: allocations[1].satoshis },
      ]);

      const [firstCurrentLock, secondCurrentLock] = await BitcoinLock.getMany(client, [
        firstLock.lockId!,
        secondLock.lockId!,
      ]);
      expect(firstCurrentLock?.fissionedSatoshis).toBe(allocations[0].satoshis);
      expect(secondCurrentLock?.fissionedSatoshis).toBe(allocations[1].satoshis);
      expect(fissions.getLiquids()).toEqual([
        expect.objectContaining({
          liquidId: 1,
          fissions: [
            expect.objectContaining({ fissionId: 0, lockId: firstLock.lockId }),
            expect.objectContaining({ fissionId: 1, lockId: secondLock.lockId }),
          ],
        }),
      ]);
    } finally {
      await cleanupBitcoinLocksHarness(harness);
    }
  });

  it(
    'preserves funded Liquid coverage beyond the partially funded Lock hold',
    { tags: ['exclusive-argon-network'] },
    async () => {
      const harness = await createHarness(
        createMockWalletKeys(
          integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, 'partial-funding'),
        ),
      );
      const client = await harness.clients.get(false);

      try {
        await submitBitcoinPrice(harness, { btcUsdPrice: 120_000 });
        const lock = await createFundedLock(harness, harness.myVault.createdVault!.availableBitcoinSpace() / 10n, {
          fundingPercent: 50,
        });
        const snapshot = await getFinalizedClient(client);
        const coveredLock = (await BitcoinLock.get(snapshot, lock.lockId!))!;
        const fundedSatoshis = coveredLock.fundedSatoshis;
        const oldHoldHeight = coveredLock.securitizationHoldExpirationBitcoinHeight;
        if (oldHoldHeight === null) throw new Error('The partially funded Lock must retain its funding hold.');
        expect(coveredLock.cosignerGuarantee!.basis.satoshis).toBeGreaterThan(fundedSatoshis);

        const rate = await submitBitcoinPrice(harness, { btcUsdPrice: 120_000, argonUsdPrice: 0.795 });
        expect(rate).toBe(coveredLock.cosignerGuarantee!.basis.microgonsAtTargetPerBtc);
        const { createLiquid, fissions } = await createLiquidServices(harness);
        const txSigner = await harness.walletKeys.getLiquidLockingSigner();
        const allocations = [{ lock, satoshis: fundedSatoshis }];
        const preview = await createLiquid.preview({ allocations, txSigner, client });
        expect(preview.securityFeeMicrogons).toBe(0n);
        expect(preview.totalSecurityFeeMicrogons).toBeGreaterThan(0n);
        const creation = await createLiquid.submit({ allocations, txSigner, client });
        await creation.waitForPostProcessing;

        const finalized = await getFinalizedClient(client);
        const current = (await BitcoinLock.get(finalized, lock.lockId!))!;
        const created = await BitcoinFission.getAllByOwner(finalized, txSigner.address);
        expect(creation.tx.metadataJson.resecuritizations).toEqual([]);
        const fissionGuarantee = created[0].cosignerGuarantee!;
        expect(fissionGuarantee.guaranteedMicrogons).toBeGreaterThanOrEqual(created[0].liquidityPromised);
        const transferred =
          (coveredLock.cosignerGuarantee!.guaranteedMicrogons * fundedSatoshis) /
          coveredLock.cosignerGuarantee!.basis.satoshis;
        expect(current.cosignerGuarantee!.guaranteedMicrogons).toBe(
          coveredLock.cosignerGuarantee!.guaranteedMicrogons - transferred,
        );
        expect(current.securityFees - coveredLock.securityFees).toBe(preview.totalSecurityFeeMicrogons);
        const bitcoinHeight = (await finalized.query.bitcoinUtxos.confirmedBitcoinBlockTip())!.blockHeight;
        generateBlocks(Math.max(1, oldHoldHeight - bitcoinHeight + 8), minerAddress);
        await waitFor(90_000, 'old partial-funding hold boundary', async () => {
          const snapshot = await getFinalizedClient(client);
          const tip = await snapshot.query.bitcoinUtxos.confirmedBitcoinBlockTip();
          return tip && tip.blockHeight > oldHoldHeight;
        });
        const afterHold = await getFinalizedClient(client);
        expect((await BitcoinFission.getAllByOwner(afterHold, txSigner.address))[0].cosignerGuarantee).toEqual(
          created[0].cosignerGuarantee,
        );
        expect((await BitcoinFission.getAllByOwner(afterHold, txSigner.address))[0].liquidityPromised).toBe(
          created[0].liquidityPromised,
        );
        expect(fissions.getLiquids().some(liquid => liquid.liquidId === creation.tx.metadataJson.liquidId)).toBe(true);
        expect(await harness.db.bitcoinFissionsTable.fetchAll(txSigner.address)).toHaveLength(1);
      } finally {
        await submitBitcoinPrice(harness, { btcUsdPrice: 120_000 });
        await cleanupBitcoinLocksHarness(harness);
      }
    },
  );

  it('serializes concurrent Liquid creations against the runtime Fission identity', async () => {
    const harness = await createHarness();

    try {
      const targetLiquidity = harness.myVault.createdVault!.availableBitcoinSpace() / 10n;
      const client = await harness.clients.get(false);
      await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
      const firstLock = await createFundedLock(harness, targetLiquidity);
      const secondLock = await createFundedLock(harness, targetLiquidity);
      const { createLiquid } = await createLiquidServices(harness);
      const txSigner = await harness.walletKeys.getLiquidLockingSigner();

      const transactions = await Promise.all([
        createLiquid.submit({
          allocations: [{ lock: firstLock, satoshis: firstLock.securitizedSatoshis }],
          txSigner,
          client,
        }),
        createLiquid.submit({
          allocations: [{ lock: secondLock, satoshis: secondLock.securitizedSatoshis }],
          txSigner,
          client,
        }),
      ]);
      await Promise.all(transactions.map(txInfo => txInfo.waitForPostProcessing));

      const current = (await BitcoinFission.getAllByOwner(client, txSigner.address)).sort(
        (left, right) => left.fissionId - right.fissionId,
      );
      expect(current.map(fission => ({ fissionId: fission.fissionId, liquidId: fission.liquidId }))).toEqual([
        { fissionId: 0, liquidId: 1 },
        { fissionId: 1, liquidId: 2 },
      ]);
    } finally {
      await cleanupBitcoinLocksHarness(harness);
    }
  });

  it('waits for finalized funding and recovers the operator Liquid without duplication', async () => {
    const walletKeys = createMockWalletKeys();
    const harness = await createHarness(walletKeys);
    let actor: AppVaultOperator | undefined;

    try {
      const targetLiquidity = harness.myVault.createdVault!.availableBitcoinSpace() / 5n;
      const client = await harness.clients.get(false);
      await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
      const lock = await createFundedLock(harness, targetLiquidity, {
        waitForFinalizedFunding: false,
        onCreated: async () => {
          actor = await AppVaultOperator.load({
            clients: harness.clients,
            walletKeys,
            networkConfigOverride: network.networkConfigOverride,
          });
        },
      });
      if (!actor) throw new Error('Operator actor was not loaded before Bitcoin funding.');

      const beforeFinalization = await getFinalizedClient(client);
      expect((await BitcoinLock.get(beforeFinalization, lock.lockId!))?.fundedSatoshis ?? 0n).toBe(0n);

      await actor.ensureOperationalLiquid({ client });
      const finalizedClient = await getFinalizedClient(client);
      const fissions = await BitcoinFission.getAllByOwner(finalizedClient, walletKeys.defaultArgonAddress);
      expect(fissions).toHaveLength(1);
      expect(fissions[0]).toMatchObject({
        lockId: lock.lockId,
        satoshis: lock.fundedSatoshis,
      });

      await actor.dispose();
      actor = undefined;
      actor = await AppVaultOperator.load({
        clients: harness.clients,
        walletKeys,
        networkConfigOverride: network.networkConfigOverride,
      });
      await actor.ensureOperationalLiquid({ client });

      const restoredClient = await getFinalizedClient(client);
      expect(await BitcoinFission.getAllByOwner(restoredClient, walletKeys.defaultArgonAddress)).toEqual(fissions);
    } finally {
      await actor?.dispose();
      await cleanupBitcoinLocksHarness(harness);
    }
  });

  it(
    'ratchets a finalized Liquid through the application operation at an eligible runtime rate',
    { tags: ['exclusive-argon-network'] },
    async () => {
      const harness = await createHarness();

      try {
        const targetLiquidity = harness.myVault.createdVault!.availableBitcoinSpace() / 5n;
        const client = await harness.clients.get(false);
        await submitBitcoinPrice(harness, { btcUsdPrice: 120_000 });
        await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
        const lock = await createFundedLock(harness, targetLiquidity);
        await submitBitcoinPrice(harness, { btcUsdPrice: 121_000 });
        const { createLiquid, ratchetLiquid, closeLiquid, fissions } = await createLiquidServices(harness);
        const satoshis = lock.securitizedSatoshis;
        const txSigner = await harness.walletKeys.getLiquidLockingSigner();

        const createTxInfo = await createLiquid.submit({
          allocations: [{ lock, satoshis: satoshis }],
          txSigner,
          client,
        });
        await createTxInfo.txResult.waitForFinalizedBlock;
        await createTxInfo.waitForPostProcessing;

        const initialFission = await BitcoinFission.get(client, txSigner.address, 0);
        if (!initialFission) throw new Error('Finalized Liquid was not published by the runtime.');

        const unsupportedRate = await submitBitcoinPrice(harness, {
          btcUsdPrice: 1_500_000,
        });
        await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
        harness.vaults.operatorNamesByVaultId[lock.vaultId] = 'Testing';
        const unsupportedPreview = await ratchetLiquid.previewRatchet(
          initialFission.liquidId,
          unsupportedRate,
          await getFinalizedClient(client),
          harness.currency.priceIndex,
        );
        expect(unsupportedPreview.canRatchet).toBe(false);
        expect(unsupportedPreview.errors).toEqual([
          'Testing does not have enough available securitization for this ratchet.',
        ]);

        const ratchetRate = await submitBitcoinPrice(harness, {
          btcUsdPrice: 150_000,
        });
        await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
        const snapshotClient = await getFinalizedClient(client);
        const preview = await ratchetLiquid.previewRatchet(
          initialFission.liquidId,
          ratchetRate,
          snapshotClient,
          harness.currency.priceIndex,
        );
        expect(preview).toMatchObject({
          liquidId: initialFission.liquidId,
          fissionIds: [initialFission.fissionId],
          skippedFissionIds: [],
          sourceLiquidity: initialFission.liquidityPromised,
          amountToBurn: 0n,
          errors: [],
          canRatchet: true,
          lockChanges: [],
        });
        expect(preview.newLiquidity).toBeGreaterThan(preview.sourceLiquidity);
        expect(preview.amountToMint).toBe(preview.newLiquidity - preview.sourceLiquidity);

        const ratchetInput = {
          liquidId: initialFission.liquidId,
          microgonsAtTargetPerBtc: ratchetRate,
          txSigner,
          client,
        };
        const preparedRatchet = await ratchetLiquid.prepare(ratchetInput);

        const closeInput = { liquidId: initialFission.liquidId, txSigner, client };
        const preparedClose = await closeLiquid.prepare(closeInput);
        fissions.data = reactive(fissions.data);
        const repaymentPending = computed(() => fissions.data.pendingRepaymentLiquidIds.has(initialFission.liquidId));
        const loadedFission = fissions.data.fissionsById[initialFission.fissionId];
        const attemptsBefore = await harness.db.transactionsTable.fetchByAccountAddress(txSigner.address);
        const pendingCount = client.raw.query.stabilizerBuys.pendingLiquidRepayCountByAccountAndLiquid;
        const key = pendingCount.key(txSigner.address, initialFission.liquidId);
        expect(repaymentPending.value).toBe(false);

        try {
          // Advance the external repayment-count boundary after both reviews were prepared.
          for (const count of [2n, 1n]) {
            await sudoSubmitAndFinalize(
              client,
              client.tx.system.setStorage([[key, client.raw.registry.createType('u64', count).toHex()]]),
            );
            await fissions.refreshCurrent(await getFinalizedClient(client));
            expect(repaymentPending.value).toBe(true);
            expect(fissions.data.fissionsById[initialFission.fissionId]).toBe(loadedFission);

            await expect(closeLiquid.prepare(closeInput)).rejects.toThrow('A purchase is repaying this Liquid.');
            await expect(closeLiquid.submit(closeInput, preparedClose)).rejects.toThrow(
              'A purchase is repaying this Liquid.',
            );
            await expect(ratchetLiquid.submit(ratchetInput, preparedRatchet)).rejects.toThrow(
              'A purchase is repaying this Liquid.',
            );
            const blockedPreview = await ratchetLiquid.previewRatchet(
              initialFission.liquidId,
              ratchetRate,
              await getFinalizedClient(client),
              harness.currency.priceIndex,
            );
            expect(blockedPreview.canRatchet).toBe(false);
            expect(blockedPreview.errors[0]).toContain('A purchase is repaying this Liquid.');
            expect(await harness.db.transactionsTable.fetchByAccountAddress(txSigner.address)).toEqual(attemptsBefore);
          }
        } finally {
          await sudoSubmitAndFinalize(client, client.tx.system.killStorage([key]));
        }

        await fissions.refreshCurrent(await getFinalizedClient(client));
        expect(repaymentPending.value).toBe(false);
        expect(fissions.data.fissionsById[initialFission.fissionId]).toBe(loadedFission);
        expect((await closeLiquid.prepare(closeInput)).canAfford).toBe(true);

        const ratchetTxInfo = await ratchetLiquid.submit(ratchetInput, preparedRatchet);
        await ratchetTxInfo.txResult.waitForFinalizedBlock;
        await ratchetTxInfo.waitForPostProcessing;

        expect(ratchetTxInfo.tx.metadataJson).toMatchObject({
          liquidId: initialFission.liquidId,
          fissionIds: [initialFission.fissionId],
          resecuritizedLockIds: [],
        });
        const ratchetedFission = await BitcoinFission.get(client, txSigner.address, initialFission.fissionId);
        expect(ratchetedFission).toMatchObject({
          liquidId: initialFission.liquidId,
          fissionId: initialFission.fissionId,
          lockId: lock.lockId,
          satoshis: satoshis,
          microgonsAtTargetPerBtc: ratchetRate,
          liquidityPromised: preview.newLiquidity,
          ratchetNumber: 1,
        });

        const currentLock = await BitcoinLock.get(client, lock.lockId!);
        expect(currentLock).toMatchObject({
          securitizedSatoshis: 0n,
          fissionedSatoshis: satoshis,
        });

        expect(fissions.getLiquids()).toEqual([
          expect.objectContaining({
            liquidId: initialFission.liquidId,
            fissions: [
              expect.objectContaining({
                fissionId: initialFission.fissionId,
                microgonsAtTargetPerBtc: ratchetRate,
                liquidityPromised: preview.newLiquidity,
                ratchetNumber: 1,
              }),
            ],
          }),
        ]);
      } finally {
        await cleanupBitcoinLocksHarness(harness);
      }
    },
  );

  it('closes a finalized Liquid without releasing its funded Lock', async () => {
    const harness = await createHarness();

    try {
      const targetLiquidity = harness.myVault.createdVault!.availableBitcoinSpace() / 10n;
      const client = await harness.clients.get(false);
      await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
      const lock = await createFundedLock(harness, targetLiquidity);
      const fundedSatoshis = (await BitcoinLock.get(client, lock.lockId!))!.fundedSatoshis;
      const { createLiquid, closeLiquid, fissions } = await createLiquidServices(harness);
      const txSigner = await harness.walletKeys.getLiquidLockingSigner();

      const createTxInfo = await createLiquid.submit({
        allocations: [{ lock, satoshis: fundedSatoshis }],
        txSigner,
        client,
      });
      await createTxInfo.txResult.waitForFinalizedBlock;
      await createTxInfo.waitForPostProcessing;

      const fission = await BitcoinFission.get(client, txSigner.address, 0);
      if (!fission) throw new Error('Finalized Liquid was not published by the runtime.');
      const finalizedClient = await getFinalizedClient(client);
      const expectedRedemption = fission.calculateRedemptionAmount(
        await harness.currency.fetchPriceIndex(finalizedClient),
      );

      const closeTxInfo = await closeLiquid.submit({ liquidId: fission.liquidId, txSigner, client });
      await closeTxInfo.txResult.waitForFinalizedBlock;
      await closeTxInfo.waitForPostProcessing;

      expect(closeTxInfo.tx.metadataJson).toEqual({
        liquidId: fission.liquidId,
        fissionIds: [fission.fissionId],
        redemptionAmount: expectedRedemption,
      });
      expect(await BitcoinFission.getAllByOwner(client, txSigner.address)).toEqual([]);
      expect(fissions.getAll()).toEqual([]);
      expect(fissions.getLiquids()).toEqual([
        expect.objectContaining({
          liquidId: fission.liquidId,
          fissions: [expect.objectContaining({ fissionId: fission.fissionId })],
        }),
      ]);
      expect(fissions.getLiquids()[0].isClosed).toBe(true);

      const currentLock = await BitcoinLock.get(client, lock.lockId!);
      expect(currentLock).toMatchObject({
        fundedSatoshis,
        fissionedSatoshis: 0n,
      });
      expect(await BitcoinLock.getReleaseRequest(client, lock.lockId!)).toBeUndefined();

      const wallet = new WalletForBitcoin(
        () => harness.bitcoinLocks,
        () => txSigner.address,
        harness.bitcoinLockCreate,
      );
      await waitFor(30_000, 'closed Liquid Bitcoin to become sendable', async () => {
        if (!wallet.getSendableChannels().includes(lock)) return;
        return true;
      });
    } finally {
      await cleanupBitcoinLocksHarness(harness);
    }
  });
});

async function submitBitcoinPrice(
  harness: BitcoinLocksHarness,
  args: { btcUsdPrice: number; argonUsdPrice?: number },
): Promise<bigint> {
  const { btcUsdPrice, argonUsdPrice = 1.06 } = args;
  const client = await harness.clients.get(false);
  const initialSnapshot = await getFinalizedClient(client);
  const currentPrice = await initialSnapshot.query.priceIndex.current();
  if (currentPrice && !currentPrice.argonUsdPrice.isEqualTo(argonUsdPrice)) {
    const rawPrice = await client.raw.query.priceIndex.current();
    const agedPrice = rawPrice.registry.createType(rawPrice.toRawType(), {
      ...(rawPrice.toJSON() as object),
      tick: (await client.query.ticks.currentTick()) - 60,
    });
    // Advance the external oracle observation boundary so a changed spot price is eligible.
    await sudoSubmitAndFinalize(
      client,
      client.tx.system.setStorage([[client.raw.query.priceIndex.current.key(), agedPrice.toHex()]]),
    );
  }
  const tick = await waitFor(30_000, 'fresh price tick', async () => {
    const currentTick = await client.query.ticks.currentTick();
    if (currentTick <= (currentPrice?.tick ?? 0)) return;
    return currentTick;
  });
  await submitAndFinalize(
    client,
    buildPriceIndexSubmitTx(
      client,
      {
        btcUsdPrice: toFixedNumber(btcUsdPrice, 18),
        argonUsdPrice: toFixedNumber(argonUsdPrice, 18),
        argonotUsdPrice: toFixedNumber(0.05, 18),
        argonUsdTargetPrice: toFixedNumber(1.06, 18),
        argonTimeWeightedAverageLiquidity: toFixedNumber(100_000_000, 18),
        tick: BigInt(tick),
      },
      null,
    ),
    priceOracle,
    { useLatestNonce: true },
  );

  return await waitFor(30_000, `eligible Bitcoin rate after price tick ${tick}`, async () => {
    const snapshotClient = await harness.miningFrames.blockWatch.getFinalizedApi();
    const [publishedPrice, rateHistory] = await Promise.all([
      Currency.fetchPriceIndex(snapshotClient),
      snapshotClient.query.bitcoinLocks.microgonPerBtcHistory(),
    ]);
    const latestRate = rateHistory?.at(-1);
    if (publishedPrice.lastUpdatedTick !== tick || !latestRate) return;
    const [, rate] = latestRate;
    if (rate !== publishedPrice.getSatoshiPriceInTargetMicrogons(SATS_PER_BTC)) return;
    return rate;
  });
}

async function createHarness(walletKeys?: WalletKeys): Promise<BitcoinLocksHarness> {
  return await createBitcoinLocksHarness({
    archiveUrl: network.archiveUrl,
    esploraHost: network.networkConfigOverride.esploraHost,
    network: 'dev-docker',
    walletKeys,
    walletFundingMicrogons,
  });
}

async function createFundedLock(
  harness: BitcoinLocksHarness,
  targetLiquidity: bigint,
  args: {
    verifyRestoredCreation?: boolean;
    waitForFinalizedFunding?: boolean;
    onCreated?: (lock: IBitcoinLockRecord) => Promise<void>;
    fundingPercent?: number;
    vault?: Vault;
  } = {},
): Promise<IBitcoinLockRecord> {
  const { verifyRestoredCreation = false, waitForFinalizedFunding = true, onCreated, fundingPercent = 100 } = args;
  const vault = args.vault ?? harness.myVault.createdVault!;
  const client = await harness.clients.get(false);
  await harness.currency.fetchMainchainRates(client, { ignoreCache: true });
  const txSigner = await harness.walletKeys.getLiquidLockingSigner();
  let pendingLockUuid: string;
  if (verifyRestoredCreation) {
    const wallet = new WalletForBitcoin(
      () => harness.bitcoinLocks,
      () => txSigner.address,
      harness.bitcoinLockCreate,
    );
    const creation = wallet.createChannel({
      vault,
      liquidityMicrogons: targetLiquidity,
      txSigner,
    });
    const restoredCreation = wallet.createChannel({ vault, liquidityMicrogons: targetLiquidity, txSigner });
    expect(restoredCreation).toBe(creation);
    expect(wallet.isCreatingChannel(vault.vaultId)).toBe(true);
    const pendingLock = await creation;
    await expect(restoredCreation).resolves.toBe(pendingLock);
    expect(wallet.isCreatingChannel(vault.vaultId)).toBe(false);
    pendingLockUuid = pendingLock.uuid;
    const txInfo = harness.bitcoinLockCreate.getPendingLockTxInfo(pendingLockUuid);
    if (!txInfo) throw new Error('Pending Bitcoin channel transaction was not retained.');
    await txInfo.txResult.waitForFinalizedBlock;
    await txInfo.waitForPostProcessing;
  } else {
    const txInfo = await harness.bitcoinLockCreate.submit({
      vault,
      satoshis: await harness.bitcoinLocks.satoshisForArgonLiquidity(targetLiquidity),
      txSigner,
      client,
    });
    pendingLockUuid = txInfo.tx.metadataJson.bitcoin.uuid;
    await txInfo.txResult.waitForFinalizedBlock;
    await txInfo.waitForPostProcessing;
  }

  const lock = Object.values(harness.bitcoinLocks.data.locksByLockId).find(record => record.uuid === pendingLockUuid);
  if (!lock?.lockId) throw new Error('Finalized Bitcoin Lock was not published.');
  await onCreated?.(lock);

  const fundingAddress = harness.bitcoinLocks.formatP2wshAddress(lock.scriptDetails!.p2wshScriptHashHex);
  const fundedSatoshis = (lock.securitizedSatoshis * BigInt(fundingPercent)) / 100n;
  sendBitcoinToAddress(fundingAddress, fundedSatoshis);
  generateBlocks(8, minerAddress);

  await waitFor(90_000, `Bitcoin Lock #${lock.lockId} funding`, async () => {
    const snapshotClient = waitForFinalizedFunding ? await getFinalizedClient(client) : client;
    const current = await BitcoinLock.get(snapshotClient, lock.lockId!);
    if (current?.fundedSatoshis !== fundedSatoshis) return;
    return current;
  });
  return lock;
}

async function createLiquidServices(
  harness: BitcoinLocksHarness,
  providedUpstream?: UpstreamOperatorClient,
): Promise<{
  createLiquid: BitcoinLiquidCreate;
  ratchetLiquid: BitcoinLiquidRatchet;
  closeLiquid: BitcoinLiquidClose;
  fissions: BitcoinFissions;
}> {
  const fissions = new BitcoinFissions(
    Promise.resolve(harness.db),
    harness.walletKeys.defaultArgonAddress,
    harness.miningFrames.blockWatch,
    harness.currency,
  );
  await fissions.load();
  const upstreamOperatorClient = providedUpstream ?? new UpstreamOperatorClient();
  if (!providedUpstream) vi.spyOn(upstreamOperatorClient, 'getBitcoinLockCoupons').mockResolvedValue([]);
  const resecuritize = new BitcoinLockResecuritize(
    harness.bitcoinLocks,
    harness.transactionTracker,
    harness.currency,
    upstreamOperatorClient,
  );
  const createLiquid = new BitcoinLiquidCreate(
    fissions,
    harness.transactionTracker,
    harness.bitcoinLocks,
    harness.vaults,
    resecuritize,
    upstreamOperatorClient,
    harness.miningFrames.blockWatch,
  );
  const ratchetLiquid = new BitcoinLiquidRatchet(
    fissions,
    harness.transactionTracker,
    harness.currency,
    harness.bitcoinLocks,
    harness.vaults,
    resecuritize,
    upstreamOperatorClient,
    harness.miningFrames.blockWatch,
  );
  const closeLiquid = new BitcoinLiquidClose(
    fissions,
    harness.transactionTracker,
    harness.currency,
    harness.miningFrames.blockWatch,
  );
  await Promise.all([createLiquid.load(), ratchetLiquid.load(), closeLiquid.load()]);
  return { createLiquid, ratchetLiquid, closeLiquid, fissions };
}
