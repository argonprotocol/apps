import { Transaction } from '@argonprotocol/bitcoin';
import { WalletsForArgon } from '../lib/WalletsForArgon.ts';
import { EarningsCollect } from '../lib/EarningsCollect.ts';
import { integrationNetwork as sharedNetwork } from '@argonprotocol/apps-core/__test__/integration.setup.ts';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { it, beforeAll, afterAll, describe, expect, inject, vi } from 'vitest';

import { teardown } from '@argonprotocol/testing';
import { BitcoinFission, BitcoinLock, Vault, MainchainClients, MoveTo, NetworkConfig } from '@argonprotocol/apps-core';
import { type IntegrationNetwork } from '@argonprotocol/apps-core/__test__/integrationNetwork.ts';
import { integrationAccountUri } from '@argonprotocol/apps-core/__test__/integrationNetwork.ts';
import { waitFor } from '@argonprotocol/apps-core/__test__/helpers/waitFor.ts';
import { sudoFundWallet } from '@argonprotocol/apps-core/__test__/helpers/sudoFundWallet.ts';
import { submitAndFinalize } from '@argonprotocol/apps-core/__test__/helpers/mainchain.ts';
import {
  createBitcoinAddress,
  generateBlocks,
  runBtcCli,
  sendBitcoinToAddress,
  waitForBitcoinTransactionConfirmations,
  waitForBitcoinTransactionOutputSatoshis,
} from '@argonprotocol/apps-core/__test__/helpers/bitcoinCli.ts';
import { getFinalizedClient, setMainchainClients } from '../stores/mainchain.ts';
import { getBitcoinRenewals } from '../stores/bitcoin.ts';
import { BitcoinLockStatus, type IBitcoinLockRecord } from '../lib/db/BitcoinLocksTable.ts';
import { BitcoinUtxoSpendStatus, BitcoinUtxoStatus } from '../lib/db/BitcoinUtxosTable.ts';
import { BitcoinReleaseStatus } from '../interfaces/IBitcoinReleaseRecord.ts';
import type { MyVault } from '../lib/MyVault.ts';
import {
  type BitcoinLocksClientHarness as ClientHarness,
  type BitcoinLocksHarness as TestHarness,
  createBitcoinLocksClientHarness,
  createBitcoinLocksHarness as createHarness,
  cleanupBitcoinLocksClientHarness,
  cleanupBitcoinLocksHarness as cleanupHarness,
  shutdownBitcoinLocksClientHarness,
  walletFundingMicrogons,
} from './helpers/bitcoinLocksHarness.ts';
import { MyVaultRecovery } from '../lib/recovery/MyVaultRecovery.ts';
import { BitcoinLockRelease } from '../lib/txs/BitcoinLock.release.ts';
import { BitcoinLockRenew } from '../lib/txs/BitcoinLock.renew.ts';
import { BITCOIN_BLOCK_MILLIS } from '../lib/Env.ts';
import { TransactionTracker } from '../lib/TransactionTracker.ts';
import { ExtrinsicType } from '../interfaces/ITransactionRecord.ts';
import { BitcoinFissions } from '../lib/BitcoinFissions.ts';
import { UpstreamOperatorClient } from '../lib/UpstreamOperatorClient.ts';
import { BitcoinLiquidCreate } from '../lib/txs/BitcoinLiquid.create.ts';
import { BitcoinLiquidClose } from '../lib/txs/BitcoinLiquid.close.ts';
import { BitcoinLiquidRatchet } from '../lib/txs/BitcoinLiquid.ratchet.ts';
import { BitcoinLockResecuritize } from '../lib/txs/BitcoinLock.resecuritize.ts';
import { createBitcoinLiquidPositions } from '../lib/financials/BitcoinLocks.ts';
import { createMockWalletKeys } from './helpers/wallet.ts';
import { WalletForBitcoin } from '../lib/WalletForBitcoin.ts';

const skipE2E = Boolean(JSON.parse(process.env.SKIP_E2E ?? '0'));

let clients: MainchainClients;
let network: IntegrationNetwork;
let minerAddress: string;

afterAll(async () => {
  vi.restoreAllMocks();
  await teardown();
});

describe.skipIf(skipE2E).sequential('BitcoinLocks integration', { timeout: 240e3 }, () => {
  beforeAll(async () => {
    const logSubmission = console.log.bind(console);
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      if (args[0] === '[TransactionTracker] SUBMITTING TRANSACTION') logSubmission(...args);
    });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    network = sharedNetwork;

    clients = new MainchainClients(network.archiveUrl);
    setMainchainClients(clients);

    await waitFor(
      90e3,
      'price oracle update',
      async () => {
        const client = await clients.get(false);
        const current = await client.query.priceIndex.current();
        if (!current || current.btcUsdPrice.isLessThanOrEqualTo(0)) return;
        if (current.argonUsdPrice.isLessThanOrEqualTo(0)) return;
        if (current.tick <= 0) return;
        return true;
      },
      { pollMs: 1e3 },
    );
    minerAddress = createBitcoinAddress();
  }, 240e3);

  it(
    'creates a Channel at Max when the remaining vault capacity ends between satoshis',
    { tags: ['exclusive-argon-network'] },
    async () => {
      const operator = await createHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
      });
      const member = await createBitcoinLocksClientHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
        walletKeys: createMockWalletKeys(),
      });

      try {
        await sudoFundWallet({
          address: member.walletKeys.defaultArgonAddress,
          microgons: walletFundingMicrogons,
          micronots: 0n,
          archiveUrl: network.archiveUrl,
        });
        const client = await member.clients.get(false);
        await member.currency.fetchMainchainRates(client, { ignoreCache: true });
        const vault = operator.myVault.createdVault!;
        const satoshis = await member.bitcoinLocks.satoshisForArgonLiquidity(vault.availableBitcoinSpace() / 2n);
        const coverageMicrogons = member.bitcoinLocks.argonLiquidityForSatoshis(satoshis);
        const capacityMicrogons = coverageMicrogons + 1n;
        await submitAndFinalize(
          client,
          client.tx.vaults.setReservedSecuritizationSpace(vault.availableSecuritizationSpace() - capacityMicrogons),
          await operator.walletKeys.getVaultingSigner(),
        );

        const snapshot = await getFinalizedClient(client);
        const currentVault = await Vault.get(snapshot, vault.vaultId, NetworkConfig.tickMillis);
        expect(currentVault.availableBitcoinSpace()).toBe(capacityMicrogons);
        const wallet = new WalletForBitcoin(
          () => member.bitcoinLocks,
          () => member.walletKeys.liquidLockingAddress,
          member.bitcoinLockCreate,
        );
        const maximum = await wallet.getMaximumChannelLiquidity(currentVault);
        const channel = await wallet.createChannel({
          vault: currentVault,
          liquidityMicrogons: maximum,
          txSigner: await member.walletKeys.getLiquidLockingSigner(),
        });
        const txInfo = member.bitcoinLockCreate.getPendingLockTxInfo(channel.uuid)!;
        await txInfo.waitForPostProcessing;

        const finalizedChannel = member.bitcoinLocks.getLockByUuid(channel.uuid)!;
        const finalized = await getFinalizedClient(client);
        const currentLock = await BitcoinLock.get(finalized, finalizedChannel.lockId!);
        expect(maximum).toBe(coverageMicrogons);
        expect(currentLock?.securitizedSatoshis).toBe(satoshis);
        expect(currentLock?.securitizationCoverageMicrogons).toBe(coverageMicrogons);
        expect(finalizedChannel.status).toBe(BitcoinLockStatus.LockPendingFunding);
        expect((await member.db.bitcoinLocksTable.getByLockId(finalizedChannel.lockId!))?.status).toBe(
          BitcoinLockStatus.LockPendingFunding,
        );
        expect(
          (await Vault.get(finalized, vault.vaultId, NetworkConfig.tickMillis)).securitizationLocked,
        ).toBeLessThanOrEqual(capacityMicrogons);
      } finally {
        await cleanupBitcoinLocksClientHarness(member);
        await cleanupHarness(operator);
      }
    },
  );

  it('imports successive confirmed funding UTXOs and restores the full amount after restart', async () => {
    const operator = await createHarness({
      archiveUrl: network.archiveUrl,
      esploraHost: network.networkConfigOverride.esploraHost,
      network: 'dev-docker',
    });

    try {
      const ownerWalletKeys = createMockWalletKeys();
      const owner = await createBitcoinLocksClientHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
        walletKeys: ownerWalletKeys,
      });
      let ownerCleanupRequired = true;

      try {
        await sudoFundWallet({
          address: ownerWalletKeys.defaultArgonAddress,
          microgons: walletFundingMicrogons,
          micronots: 0n,
          archiveUrl: network.archiveUrl,
        });

        const lock = await createLock(owner, operator.myVault.createdVault!);
        const expectedSatoshis = lock.securitizedSatoshis;
        const fundingAddress = owner.bitcoinLocks.formatP2wshAddress(lock.scriptDetails!.p2wshScriptHashHex);
        const runtimeClient = await clients.get(false);
        const watchedAddress = await runtimeClient.query.bitcoinUtxos.utxoAddressByLockId(lock.lockId!);
        expect(watchedAddress).toMatchObject({ lockId: lock.lockId });
        expect(watchedAddress && `0x0020${watchedAddress.scriptPubkey.value.wscriptHash.replace('0x', '')}`).toBe(
          lock.scriptDetails!.p2wshScriptHashHex,
        );

        const { firstSatoshis, secondSatoshis, expectedTxids } = await fundLockWithTwoConfirmedUtxos(
          owner,
          lock,
          fundingAddress,
        );
        const { lock: runtimeLock, api: fundedAt } = await waitFor(60e3, 'finalized multi-UTXO funding', async () => {
          const api = await getFinalizedClient(runtimeClient);
          const current = await BitcoinLock.get(api, lock.lockId!);
          if (current?.fundingUtxos.length !== 2) return;
          return { lock: current, api };
        });
        expect(await fundedAt.query.bitcoinUtxos.utxoRefsByLockId(lock.lockId!)).toHaveLength(2);
        expect(runtimeLock.fundingUtxos.map(utxo => utxo.utxoRef.txid).sort()).toEqual(expectedTxids);
        expect(runtimeLock.fundedSatoshis).toBe(expectedSatoshis);
        expect(runtimeLock.securitizedSatoshis).toBe(expectedSatoshis);
        expect(runtimeLock.fundingUtxos.map(utxo => utxo.satoshis).sort()).toEqual(
          [firstSatoshis, secondSatoshis].sort(),
        );

        const appLock = await waitFor(30e3, 'app multi-UTXO funding', () => {
          const current = owner.bitcoinLocks.getLockById(lock.lockId!);
          if (current?.status !== BitcoinLockStatus.LockFunded) return;
          if (current?.fundingUtxoIds.length !== 2) return;
          if (current.fundedSatoshis !== expectedSatoshis || current.securitizedSatoshis !== expectedSatoshis) return;
          return current;
        });
        expect(
          owner.bitcoinLocks
            .getFundingUtxos(appLock)
            .map(utxo => utxo.txid)
            .sort(),
        ).toEqual(expectedTxids);

        const [persistedLock, persistedUtxos] = await Promise.all([
          owner.db.bitcoinLocksTable.getByLockId(lock.lockId!),
          owner.db.bitcoinUtxosTable.fetchByLockId(lock.lockId!),
        ]);
        expect(persistedLock).toMatchObject({
          fundedSatoshis: expectedSatoshis,
          securitizedSatoshis: expectedSatoshis,
          fundingUtxoIds: appLock.fundingUtxoIds,
        });
        expect(
          persistedUtxos
            .filter(utxo => utxo.status === BitcoinUtxoStatus.FundingUtxo)
            .map(utxo => utxo.txid)
            .sort(),
        ).toEqual(expectedTxids);

        const db = owner.db;
        await shutdownBitcoinLocksClientHarness(owner);
        ownerCleanupRequired = false;

        let restarted: ClientHarness | undefined;
        try {
          restarted = await createBitcoinLocksClientHarness({
            archiveUrl: network.archiveUrl,
            esploraHost: network.networkConfigOverride.esploraHost,
            network: 'dev-docker',
            walletKeys: ownerWalletKeys,
            db,
          });
          const restoredLock = restarted.bitcoinLocks.getLockById(lock.lockId!);
          expect(restoredLock).toMatchObject({
            fundedSatoshis: expectedSatoshis,
            securitizedSatoshis: expectedSatoshis,
            fundingUtxoIds: appLock.fundingUtxoIds,
          });
          expect(
            restoredLock &&
              restarted.bitcoinLocks
                .getFundingUtxos(restoredLock)
                .map(utxo => utxo.txid)
                .sort(),
          ).toEqual(expectedTxids);
        } finally {
          if (restarted) await cleanupBitcoinLocksClientHarness(restarted);
          else await db.close();
        }
      } finally {
        if (ownerCleanupRequired) await cleanupBitcoinLocksClientHarness(owner);
      }
    } finally {
      await cleanupHarness(operator);
    }
  }, 300e3);

  it('renews a lock in its own vault with one approval and no Collect transaction', async () => {
    const owner = await createHarness({
      archiveUrl: network.archiveUrl,
      esploraHost: network.networkConfigOverride.esploraHost,
      network: 'dev-docker',
      walletKeys: createMockWalletKeys(
        integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, 'own-vault-renewal'),
      ),
    });
    const tracker = owner.transactionTracker;
    const fissions = new BitcoinFissions(
      Promise.resolve(owner.db),
      owner.walletKeys.defaultArgonAddress,
      owner.miningFrames.blockWatch,
    );
    owner.bitcoinLocks.fissions = fissions;

    try {
      const vault = owner.myVault.createdVault!;
      const lock = await createLock(owner, vault);
      const funding = await fundLockWithTwoConfirmedUtxos(
        owner,
        lock,
        owner.bitcoinLocks.formatP2wshAddress(lock.scriptDetails!.p2wshScriptHashHex),
      );
      await fissions.load();
      const client = await owner.clients.get(false);
      await waitFor(60e3, 'finalized Bitcoin funding before renewal', async () => {
        const finalized = await getFinalizedClient(client);
        const current = await BitcoinLock.get(finalized, lock.lockId!);
        return current?.fundedSatoshis === funding.firstSatoshis + funding.secondSatoshis;
      });
      const operation = new BitcoinLockRenew(fissions, tracker);
      const input = {
        vault,
        lockId: lock.lockId!,
        feeRatePerSatVb: 5n,
        txSigner: await owner.walletKeys.getLiquidLockingSigner(),
        bitcoinSigner: await owner.walletKeys.getBitcoinSigner(lock.hdPath, owner.bitcoinLocks.bitcoinNetwork),
        client,
      };
      const prepared = await operation.prepare(input);
      const expectedSatoshis = prepared.lock.fundedSatoshis - prepared.quote.bitcoinNetworkFee;
      const info = await operation.submit(input, prepared);
      await info.waitForPostProcessing;

      const finalized = await getFinalizedClient(client);
      const acceptance = await finalized.query.bitcoinLocks.lockRolloverAcceptancesById(lock.lockId!);
      expect(acceptance?.request.expectedTransactionId).toBe(info.tx.metadataJson.expectedTransactionId);
      expect(info.txResult.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ section: 'bitcoinLocks', method: 'BitcoinLockRolloverRequested' }),
          expect.objectContaining({ section: 'bitcoinLocks', method: 'BitcoinLockRolloverAccepted' }),
        ]),
      );
      const successorId = acceptance!.request.successorLockId;
      const bitcoinTxid = info.tx.metadataJson.expectedTransactionId.slice(2).match(/../g)!.reverse().join('');
      await waitFor(30e3, 'own-vault renewal broadcast without Collect', () => {
        runBtcCli(['getrawtransaction', bitcoinTxid]);
        return true;
      });
      const bitcoinTransaction = Transaction.fromRaw(Buffer.from(runBtcCli(['getrawtransaction', bitcoinTxid]), 'hex'));
      expect(bitcoinTransaction.getOutput(0).amount).toBe(expectedSatoshis);
      const successor = (await BitcoinLock.get(finalized, successorId))!;
      expect(Buffer.from(bitcoinTransaction.getOutput(0).script!).toString('hex')).toBe(
        successor.p2wshScriptHashHex.slice(2),
      );

      generateBlocks(8, minerAddress);
      await waitFor(120e3, 'own-vault renewal settlement', () => {
        const renewed = owner.bitcoinLocks.getLockById(successorId);
        if (!renewed || renewed.renewedFromLockId !== lock.lockId) return false;
        return owner.bitcoinLocks.isLockFunded(renewed);
      });
      expect(await owner.db.bitcoinLocksTable.getByLockId(successorId)).toMatchObject({
        renewedFromLockId: lock.lockId,
        fundedSatoshis: expectedSatoshis,
        status: BitcoinLockStatus.LockFunded,
      });
      expect(getBitcoinRenewals(owner.bitcoinLocks, tracker)).toEqual([]);
      expect(tracker.data.txInfos.filter(entry => entry.tx.extrinsicType === ExtrinsicType.VaultCollect)).toEqual([]);
    } finally {
      await fissions.shutdown();
      await cleanupHarness(owner);
    }
  }, 300e3);

  it('restores renewal publication after restart', { tags: ['exclusive-argon-network'], timeout: 420e3 }, async () => {
    const operator = await createHarness({
      archiveUrl: network.archiveUrl,
      esploraHost: network.networkConfigOverride.esploraHost,
      network: 'dev-docker',
    });
    const owner = await createBitcoinLocksClientHarness({
      archiveUrl: network.archiveUrl,
      esploraHost: network.networkConfigOverride.esploraHost,
      network: 'dev-docker',
      walletKeys: createMockWalletKeys(),
    });
    const blockWatch = owner.miningFrames.blockWatch;
    let fissions = new BitcoinFissions(Promise.resolve(owner.db), owner.walletKeys.defaultArgonAddress, blockWatch);
    let tracker = owner.transactionTracker;
    owner.bitcoinLocks.fissions = fissions;

    try {
      await sudoFundWallet({
        address: owner.walletKeys.defaultArgonAddress,
        microgons: walletFundingMicrogons,
        micronots: 0n,
        archiveUrl: network.archiveUrl,
      });
      const appLock = await createLock(owner, operator.myVault.createdVault!);
      await fundLockWithTwoConfirmedUtxos(
        owner,
        appLock,
        owner.bitcoinLocks.formatP2wshAddress(appLock.scriptDetails!.p2wshScriptHashHex),
      );
      await fissions.load();
      const client = await owner.clients.get(false);
      const txSigner = await owner.walletKeys.getLiquidLockingSigner();
      const fissionId = await BitcoinFission.nextId(client, txSigner.address);
      const rate = (await client.query.bitcoinLocks.microgonPerBtcHistory()).at(-1)![1];
      const renewalFee = await owner.bitcoinLocks.calculateBitcoinNetworkFee(
        appLock,
        5n,
        owner.bitcoinLocks.formatP2wshAddress(appLock.scriptDetails!.p2wshScriptHashHex),
        false,
      );
      const created = await tracker.submitAndWatch({
        client,
        tx: BitcoinFission.createTx({
          client,
          fissionId,
          liquidId: 1,
          lockId: appLock.lockId!,
          satoshis: renewalFee * 2n - 1n,
          microgonsAtTargetPerBtc: rate,
        }),
        txSigner,
        extrinsicType: ExtrinsicType.BitcoinLiquidCreate,
      });
      await created.txResult.waitForFinalizedBlock;
      await fissions.recordFinalizedTransaction(created);
      const snapshot = await getFinalizedClient(client);
      const lock = (await BitcoinLock.get(snapshot, appLock.lockId!))!;
      const bitcoinTip = (await snapshot.query.bitcoinUtxos.confirmedBitcoinBlockTip())!;
      const config = await BitcoinLock.getConfig(snapshot);
      const before = fissions.getAll()[0];
      const operation = new BitcoinLockRenew(fissions, tracker);
      const prepareStartedAt = Date.now();
      const input = {
        vault: operator.myVault.createdVault!,
        lockId: lock.lockId,
        feeRatePerSatVb: 5n,
        txSigner,
        bitcoinSigner: await owner.walletKeys.getBitcoinSigner(appLock.hdPath, owner.bitcoinLocks.bitcoinNetwork),
        client,
      };
      const prepared = await operation.prepare(input);
      const prepareFinishedAt = Date.now();
      const { quote } = prepared;
      const requestMarginMillis =
        config.lockReleaseCosignDeadlineFrames * config.ticksPerFrame * config.tickDurationMillis;
      const expirationOffset = (lock.vaultClaimHeight - bitcoinTip.blockHeight) * BITCOIN_BLOCK_MILLIS;
      expect(prepared.currentExpirationAt).toBeGreaterThanOrEqual(prepareStartedAt + expirationOffset);
      expect(prepared.currentExpirationAt).toBeLessThanOrEqual(prepareFinishedAt + expirationOffset);
      const renewalOffset =
        snapshot.consts.vaults.bitcoinLockDurationBlocks * BITCOIN_BLOCK_MILLIS - requestMarginMillis;
      expect(prepared.newActionDueAt).toBeGreaterThanOrEqual(prepareStartedAt + renewalOffset);
      expect(prepared.newActionDueAt).toBeLessThanOrEqual(prepareFinishedAt + renewalOffset);
      expect(prepared.currentExpirationAt - prepared.actionDueAt).toBe(requestMarginMillis);
      expect(
        await (await getFinalizedClient(client)).query.bitcoinLocks.lockRolloverRequestsById(lock.lockId),
      ).toBeNull();
      expect((await owner.clients.get(true)).raw).toBe(client.raw);
      expect(blockWatch.subscriptionClient.raw).toBe(client.raw);
      await expect(operation.submit(input, { ...prepared, expiresAt: Date.now() })).rejects.toThrow(
        'The renewal fees expired. Refresh the terms before continuing.',
      );
      expect(
        tracker.data.txInfos.filter(info => info.tx.extrinsicType === ExtrinsicType.BitcoinRequestRenewal),
      ).toEqual([]);
      expect(
        await (await getFinalizedClient(client)).query.bitcoinLocks.lockRolloverRequestsById(lock.lockId),
      ).toBeNull();
      expect((await BitcoinFission.get(await getFinalizedClient(client), txSigner.address, fissionId))!.satoshis).toBe(
        before.satoshis,
      );

      const cappedPsbt = Transaction.fromPSBT(quote.psbt.toPSBT());
      input.bitcoinSigner.signPsbt(cappedPsbt);
      const rejectedTx = BitcoinLock.createRolloverRequestTx({
        client,
        lockId: lock.lockId,
        quote: { ...quote, redemptionAmount: 0n },
        ownerSignatures: lock.fundingUtxos.map((_utxo, index) => cappedPsbt.getInput(index).partialSig![0][1]),
      });
      const rejected = await operation.submit(input, {
        ...prepared,
        tx: rejectedTx,
        metadata: { ...prepared.metadata, redemptionAmount: 0n },
      });
      await expect(rejected.waitForPostProcessing).rejects.toThrow(
        'The actual burn exceeds the remaining purchase budget.',
      );
      await waitFor(10e3, 'durable renewal rejection', () => rejected.tx.blockExtrinsicErrorJson?.message);
      expect((await BitcoinFission.get(await getFinalizedClient(client), txSigner.address, fissionId))!.satoshis).toBe(
        before.satoshis,
      );

      await expect(operation.submit(input, { ...prepared, expiresAt: Date.now() })).rejects.toThrow(
        'The renewal fees expired. Refresh the terms before continuing.',
      );
      expect(await rejected.followOnTxInfo).toBeUndefined();
      expect(rejected.tx.followOnTxId).toBeUndefined();
      expect(
        await (await getFinalizedClient(client)).query.bitcoinLocks.lockRolloverRequestsById(lock.lockId),
      ).toBeNull();
      const fresh = await operation.prepare(input);

      await owner.db.execute(`CREATE TRIGGER reject_renewal_publication BEFORE INSERT ON BitcoinFissions
        BEGIN SELECT RAISE(ABORT, 'test publication write failed'); END`);
      const [requested, duplicate] = await Promise.all([
        operation.submit(input, fresh),
        operation.submit(input, fresh),
      ]);
      expect(duplicate.tx.id).toBe(requested.tx.id);
      expect((await rejected.followOnTxInfo)?.tx.id).toBe(requested.tx.id);
      await requested.txResult.waitForFinalizedBlock;
      await expect(requested.waitForPostProcessing).rejects.toThrow('test publication write failed');
      expect(operation.getPending(input)).toBe(requested);
      await owner.db.execute('DROP TRIGGER reject_renewal_publication');
      expect(fissions.getAll()[0].satoshis).toBe(before.satoshis);
      expect((await owner.db.bitcoinFissionsTable.getByFissionId(txSigner.address, fissionId))!.repayments).toEqual([]);
      const native = await getFinalizedClient(client);
      const pending = await native.query.bitcoinLocks.lockRolloverRequestsById(lock.lockId);
      expect(pending).toMatchObject({ redemptionAmount: quote.redemptionAmount });
      expect((await BitcoinFission.get(native, txSigner.address, fissionId))!.satoshis).toBe(
        before.satoshis - quote.bitcoinNetworkFee,
      );

      await fissions.shutdown();
      await tracker.shutdown();
      fissions = new BitcoinFissions(Promise.resolve(owner.db), txSigner.address, blockWatch);
      owner.bitcoinLocks.fissions = fissions;
      await fissions.load();
      tracker = new TransactionTracker(Promise.resolve(owner.db), blockWatch);
      const restored = new BitcoinLockRenew(fissions, tracker);
      await restored.load();
      expect(tracker.data.txInfos.find(info => info.tx.id === rejected.tx.id)?.tx.followOnTxId).toBe(requested.tx.id);
      const receipt = tracker.data.txInfos.find(info => info.tx.id === requested.tx.id)!;
      await receipt.waitForPostProcessing;
      const saved = (await owner.db.bitcoinFissionsTable.getByFissionId(txSigner.address, fissionId))!;
      expect(saved.satoshis).toBe(before.satoshis - quote.bitcoinNetworkFee);
      expect(saved.repayments).toEqual([
        expect.objectContaining({
          redemptionAmount: quote.redemptionAmount,
          extrinsicIndex: requested.tx.blockExtrinsicIndex,
          blockHash: requested.tx.blockHash,
        }),
      ]);
      expect(fissions.getAll()[0].satoshis).toBe(saved.satoshis);
      await waitFor(30e3, 'published holder renewal status', () => {
        return getBitcoinRenewals(owner.bitcoinLocks, tracker)[0]?.progress.stepLabel === 'Waiting for cosigner';
      });
      // Current-state loading also restores pending work submitted before this app session.
      owner.bitcoinLocks.data.pendingRollovers = undefined;
      await owner.bitcoinLocks.load(true);
      expect(getBitcoinRenewals(owner.bitcoinLocks, tracker)).toMatchObject([
        { lock: { uuid: appLock.uuid }, progress: { stepLabel: 'Waiting for cosigner' } },
      ]);
      expect(
        tracker.data.txInfos.filter(info => info.tx.extrinsicType === ExtrinsicType.BitcoinRequestRenewal),
      ).toHaveLength(2);

      const block = await blockWatch.getHeader(requested.tx.blockHeight!);
      const events = await blockWatch.getEvents(block);
      const eventIndex = events.findIndex(
        ({ event }) => event.section === 'bitcoinFissions' && event.method === 'FissionRepaid',
      );
      expect(eventIndex).toBeGreaterThan(0);
      expect(saved.repayments?.[0].eventIndex).toBe(eventIndex);
      await fissions.syncFinalizedBlock(block, events, await getFinalizedClient(client));
      expect(
        (await owner.db.bitcoinFissionsTable.getByFissionId(txSigner.address, fissionId))!.repayments,
      ).toHaveLength(1);
      expect(fissions.getAll()[0].repayments).toHaveLength(1);
      await new BitcoinLockRenew(fissions, tracker).load();

      const canceled = await submitAndFinalize(client, client.tx.bitcoinLocks.cancelRollover(lock.lockId), txSigner);
      if (canceled.extrinsicError) throw canceled.extrinsicError;
      await waitFor(30e3, 'canceled renewal leaves the pending list', () => {
        return getBitcoinRenewals(owner.bitcoinLocks, tracker).length === 0;
      });
      generateBlocks(8, minerAddress);
      // The Bitcoin oracle publishes the chain height minus six confirmations.
      const confirmedHeight = Number(runBtcCli(['getblockcount'])) - 6;
      await waitFor(60e3, 'the mined Bitcoin batch to finalize before renewing', async () => {
        const tip = await (await getFinalizedClient(client)).query.bitcoinUtxos.confirmedBitcoinBlockTip();
        return tip && tip.blockHeight >= confirmedHeight;
      });
      const next = await getFinalizedClient(client);
      const remaining = (await BitcoinLock.get(next, lock.lockId))!;
      const closingPrepared = await restored.prepare(input);
      expect(closingPrepared.quote.bitcoinNetworkFee).toBeGreaterThan(remaining.fissionedSatoshis);
      await owner.db.execute(`CREATE TRIGGER reject_renewal_closure BEFORE INSERT ON BitcoinFissions
        BEGIN SELECT RAISE(ABORT, 'test closure write failed'); END`);
      const closed = await restored.submit(input, closingPrepared);
      await expect(closed.waitForPostProcessing).rejects.toThrow('test closure write failed');
      await owner.db.execute('DROP TRIGGER reject_renewal_closure');
      expect(
        closed.txResult.events.some(event => event.section === 'bitcoinFissions' && event.method === 'FissionClosed'),
      ).toBe(true);
      expect(
        closed.txResult.events.some(event => event.section === 'bitcoinFissions' && event.method === 'FissionRepaid'),
      ).toBe(false);
      await fissions.shutdown();
      await tracker.shutdown();
      fissions = new BitcoinFissions(Promise.resolve(owner.db), txSigner.address, blockWatch);
      owner.bitcoinLocks.fissions = fissions;
      await fissions.load();
      tracker = new TransactionTracker(Promise.resolve(owner.db), blockWatch);
      await new BitcoinLockRenew(fissions, tracker).load();
      await tracker.data.txInfos.find(info => info.tx.id === closed.tx.id)!.waitForPostProcessing;
      const closedRecord = (await owner.db.bitcoinFissionsTable.getByFissionId(txSigner.address, fissionId))!;
      expect(closedRecord.closedBlockHash).toBe(closed.tx.blockHash);
      expect(closedRecord.closedExtrinsicIndex).toBe(closed.tx.blockExtrinsicIndex);
      expect(fissions.getAll()).toEqual([]);
      expect(fissions.getArchived()[0].closedBlockHash).toBe(closed.tx.blockHash);
      const pendingRollover = (
        await BitcoinLock.getRollovers({
          client: await getFinalizedClient(client),
          vaultId: lock.vaultId,
          lockIds: [lock.lockId],
        })
      )[0];
      const accepted = await submitAndFinalize(
        client,
        BitcoinLock.createRolloverCosignTx({
          client,
          lockId: lock.lockId,
          expectedTransactionId: pendingRollover.request.expectedTransactionId,
        }),
        await operator.walletKeys.getVaultingSigner(),
      );
      if (accepted.extrinsicError) throw accepted.extrinsicError;
      await waitFor(30e3, 'accepted holder renewal status', () => {
        return (
          getBitcoinRenewals(owner.bitcoinLocks, tracker)[0]?.progress.stepLabel === 'Waiting for Bitcoin confirmation'
        );
      });
      const psbt = BitcoinLock.createRolloverPsbt({ ...pendingRollover, network: owner.bitcoinLocks.bitcoinNetwork });
      await operator.myVault.cosignBitcoinRollovers([
        {
          lockId: lock.lockId,
          successorLockId: pendingRollover.successor.lockId,
          expectedTransactionId: pendingRollover.request.expectedTransactionId,
          unsignedBitcoinTransaction: `0x${Buffer.from(psbt.unsignedTx).toString('hex')}`,
        },
      ]);
      generateBlocks(8, minerAddress);
      await waitFor(120e3, 'renewed lock published to the live wallet', () => {
        const successor = owner.bitcoinLocks.getLockById(pendingRollover.successor.lockId);
        return successor?.renewedFromLockId === lock.lockId && owner.bitcoinLocks.isLockFunded(successor);
      });
      expect(getBitcoinRenewals(owner.bitcoinLocks, tracker)).toEqual([]);
      expect(owner.bitcoinLocks.getLockById(pendingRollover.successor.lockId)?.fundedSatoshis).toBe(
        remaining.fundedSatoshis - closingPrepared.quote.bitcoinNetworkFee,
      );
      expect(
        tracker.data.txInfos.filter(info => info.tx.extrinsicType === ExtrinsicType.BitcoinRequestRenewal),
      ).toHaveLength(3);
    } finally {
      await fissions.shutdown();
      await tracker.shutdown();
      await cleanupBitcoinLocksClientHarness(owner);
      await cleanupHarness(operator);
    }
  });

  it('partially releases Bitcoin above an active Fission and resumes from durable state', async () => {
    const operator = await createHarness({
      archiveUrl: network.archiveUrl,
      esploraHost: network.networkConfigOverride.esploraHost,
      network: 'dev-docker',
    });

    try {
      const ownerWalletKeys = createMockWalletKeys();
      const owner = await createBitcoinLocksClientHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
        walletKeys: ownerWalletKeys,
      });
      let ownerCleanupRequired = true;

      try {
        await sudoFundWallet({
          address: ownerWalletKeys.defaultArgonAddress,
          microgons: walletFundingMicrogons,
          micronots: 0n,
          archiveUrl: network.archiveUrl,
        });

        const lock = await createLock(owner, operator.myVault.createdVault!);
        const fundingAddress = owner.bitcoinLocks.formatP2wshAddress(lock.scriptDetails!.p2wshScriptHashHex);
        await fundLockWithTwoConfirmedUtxos(owner, lock, fundingAddress);
        const fundedLock = await waitFor(30e3, 'app multi-UTXO funding before release', () => {
          const current = owner.bitcoinLocks.getLockById(lock.lockId!);
          if (current?.status !== BitcoinLockStatus.LockFunded) return;
          if (current?.fundingUtxoIds.length !== 2) return;
          if (current.fundedSatoshis !== lock.securitizedSatoshis) return;
          return current;
        });
        const inputUtxoIds = [...fundedLock.fundingUtxoIds];
        const grossSatoshis = fundedLock.fundedSatoshis / 2n;
        const changeSatoshis = fundedLock.fundedSatoshis - grossSatoshis;
        const fissionSatoshis = (changeSatoshis * 3n) / 4n;
        const expectedGuaranteeCost =
          ((fundedLock.securityFees - fundedLock.couponFeesPaid) * fissionSatoshis) / fundedLock.securitizedSatoshis;

        const fissions = new BitcoinFissions(
          Promise.resolve(owner.db),
          owner.walletKeys.defaultArgonAddress,
          owner.miningFrames.blockWatch,
          owner.currency,
        );
        await fissions.load();
        const upstreamOperatorClient = new UpstreamOperatorClient();
        vi.spyOn(upstreamOperatorClient, 'getBitcoinLockCoupons').mockResolvedValue([]);
        const resecuritize = new BitcoinLockResecuritize(
          owner.bitcoinLocks,
          owner.transactionTracker,
          owner.currency,
          upstreamOperatorClient,
        );
        const createLiquid = new BitcoinLiquidCreate(
          fissions,
          owner.transactionTracker,
          owner.bitcoinLocks,
          operator.vaults,
          resecuritize,
          upstreamOperatorClient,
          owner.miningFrames.blockWatch,
        );
        const ratchetLiquid = new BitcoinLiquidRatchet(
          fissions,
          owner.transactionTracker,
          owner.currency,
          owner.bitcoinLocks,
          operator.vaults,
          resecuritize,
          upstreamOperatorClient,
          owner.miningFrames.blockWatch,
        );
        const closeLiquid = new BitcoinLiquidClose(
          fissions,
          owner.transactionTracker,
          owner.currency,
          owner.miningFrames.blockWatch,
        );
        await Promise.all([createLiquid.load(), ratchetLiquid.load(), closeLiquid.load()]);
        const txSigner = await owner.walletKeys.getLiquidLockingSigner();
        const liquidTx = await createLiquid.submit({
          allocations: [{ lock: fundedLock, satoshis: fissionSatoshis }],
          txSigner,
        });
        await liquidTx.txResult.waitForFinalizedBlock;
        await liquidTx.waitForPostProcessing;
        expect(await BitcoinFission.getAllByOwner(await owner.clients.get(false), txSigner.address)).toEqual([
          expect.objectContaining({ lockId: fundedLock.lockId, satoshis: fissionSatoshis }),
        ]);

        const destinationAddress = createBitcoinAddress();
        const bitcoinNetworkFee = await owner.bitcoinLocks.calculateBitcoinNetworkFee(
          fundedLock,
          5n,
          destinationAddress,
          true,
        );
        const destinationSatoshis = grossSatoshis - bitcoinNetworkFee;
        const operation = new BitcoinLockRelease(owner.bitcoinLocks, owner.transactionTracker);
        await operation.load();
        const txInfo = await operation.submit({
          lockId: fundedLock.lockId!,
          toScriptPubkey: destinationAddress,
          bitcoinNetworkFee,
          destinationSatoshis,
          txSigner,
        });
        await txInfo.txResult.waitForFinalizedBlock;
        await txInfo.waitForPostProcessing;

        const requestedRelease = owner.bitcoinLocks.releases.getActiveForLock(fundedLock);
        expect(requestedRelease).toMatchObject({
          status: BitcoinReleaseStatus.WaitingForVaultCosign,
          inputUtxoIds,
          bitcoinNetworkFee,
          destinationSatoshis,
          changeSatoshis,
        });
        if (!requestedRelease) throw new Error(`Bitcoin lock ${fundedLock.lockId} has no active release`);
        expect(owner.bitcoinLocks.releases.getInputUtxos(requestedRelease)).toHaveLength(2);

        const runtimeClient = await owner.clients.get(false);
        const finalizedClient = await getFinalizedClient(runtimeClient);
        const rateHistory = await finalizedClient.query.bitcoinLocks.microgonPerBtcHistory();
        const currentRate = rateHistory?.at(-1)?.[1];
        if (currentRate === undefined) throw new Error('The current Bitcoin target rate is unavailable');
        const ratchetPreview = await ratchetLiquid.previewRatchet(
          liquidTx.tx.metadataJson.liquidId,
          currentRate,
          finalizedClient,
          owner.currency.priceIndex,
        );
        expect(ratchetPreview.errors[0]).toBe(
          "This Liquid's Bitcoin is updating internally. Ratchet will be available when the update is complete.",
        );
        await expect(
          closeLiquid.prepare({
            liquidId: liquidTx.tx.metadataJson.liquidId,
            txSigner,
            client: runtimeClient,
          }),
        ).rejects.toThrow(
          "This Liquid's Bitcoin is updating internally. Close will be available when the update is complete.",
        );

        const db = owner.db;
        await shutdownBitcoinLocksClientHarness(owner);
        ownerCleanupRequired = false;

        let restarted: ClientHarness | undefined;
        try {
          restarted = await createBitcoinLocksClientHarness({
            archiveUrl: network.archiveUrl,
            esploraHost: network.networkConfigOverride.esploraHost,
            network: 'dev-docker',
            walletKeys: ownerWalletKeys,
            db,
          });
          const restoredLock = getCurrentLock(restarted, fundedLock.lockId!);
          const restoredRelease = restarted.bitcoinLocks.releases.getActiveForLock(restoredLock);
          expect(restoredRelease).toMatchObject({
            id: requestedRelease.id,
            status: BitcoinReleaseStatus.WaitingForVaultCosign,
            inputUtxoIds,
          });

          await collectVaultSignatureFromAlert(operator, 0);
          const broadcastingRelease = await waitFor(60e3, 'multi-input release broadcast', async () => {
            await restarted!.bitcoinLocks.releases.syncLockVaultCosign(restoredLock);
            await restarted!.bitcoinLocks.releases.reconcileLockRelease(restoredLock, false);
            const current = restarted!.bitcoinLocks.releases.getActiveForLock(restoredLock);
            if (current?.statusError) throw new Error(current.statusError);
            if (!current?.bitcoinTxid || current.status !== BitcoinReleaseStatus.ConfirmingOnBitcoin) return;
            return current;
          });
          expect(broadcastingRelease.vaultSignatures).toHaveLength(2);
          expect(restarted.bitcoinLocks.releases.getInputUtxos(broadcastingRelease)).toHaveLength(2);
          if (!broadcastingRelease.bitcoinTxid) throw new Error('Multi-input release has no Bitcoin transaction ID');

          const bitcoinTxid = broadcastingRelease.bitcoinTxid.replace('0x', '').match(/../g)!.reverse().join('');
          await waitForBitcoinTransactionOutputSatoshis({
            flowName: 'BitcoinLocks.integration.multiUtxoRelease',
            txid: bitcoinTxid,
            address: destinationAddress,
            minimumSatoshis: 1n,
            minerAddress,
            timeoutMs: 30e3,
            pollMs: 500,
          });
          await waitForBitcoinTransactionConfirmations({
            flowName: 'BitcoinLocks.integration.multiUtxoRelease',
            txid: bitcoinTxid,
            minimumConfirmations: 8,
            minerAddress,
            mineMode: 'missing',
            timeoutMs: 30e3,
            pollMs: 500,
          });

          const completed = await waitFor(90e3, 'multi-input release completed on Argon', async () => {
            await restarted!.bitcoinLocks.releases.reconcileLockRelease(restoredLock, true);
            const currentLock = restarted!.bitcoinLocks.getLockById(restoredLock.lockId!);
            const currentRelease = restarted!.bitcoinLocks.releases.getById(broadcastingRelease.id);
            if (currentRelease?.statusError) throw new Error(currentRelease.statusError);
            if (currentLock?.status !== BitcoinLockStatus.LockFunded) return;
            if (currentLock.fundedSatoshis !== changeSatoshis || currentLock.fundingUtxoIds.length !== 1) return;
            if (currentRelease?.status !== BitcoinReleaseStatus.Complete) return;
            return { currentLock, currentRelease };
          });
          expect(completed.currentLock.activeReleaseId).toBeUndefined();
          expect(completed.currentRelease.bitcoinTxid).toBe(broadcastingRelease.bitcoinTxid);
          const runtimeClient = await restarted.clients.get(false);
          const retainedLock = await BitcoinLock.get(runtimeClient, restoredLock.lockId!);
          expect(retainedLock).toMatchObject({
            fundedSatoshis: changeSatoshis,
            securitizedSatoshis: changeSatoshis - fissionSatoshis,
            fissionedSatoshis: fissionSatoshis,
          });
          expect(await BitcoinFission.getAllByOwner(runtimeClient, txSigner.address)).toEqual([
            expect.objectContaining({ lockId: restoredLock.lockId, satoshis: fissionSatoshis }),
          ]);
          const history = await db.bitcoinSecuritizationHistoryTable.getPublishedSnapshot(txSigner.address);
          const [position] = createBitcoinLiquidPositions({
            summaries: [restarted.bitcoinLocks.createLockSummary(completed.currentLock)],
            fissions: (await db.bitcoinFissionsTable.fetchAll(txSigner.address)).map(
              record => new BitcoinFission(record),
            ),
            terms: history!.terms,
            activeFissionIds: new Set(liquidTx.tx.metadataJson.fissions.map(fission => fission.fissionId)),
            hasCurrentPrice: true,
            priceIndex: restarted.currency.priceIndex,
          });
          expect(position).toMatchObject({
            cosignerGuaranteeCost: expectedGuaranteeCost,
            transactionFees: liquidTx.txResult.finalFee,
            totalFees: expectedGuaranteeCost + liquidTx.txResult.finalFee!,
          });
          expect(position.totalReturn).toEqual(expect.any(Number));
          expect(await BitcoinLock.getReleaseRequest(runtimeClient, restoredLock.lockId!)).toBeUndefined();
          expect(restarted.bitcoinLocks.releases.getInputUtxos(completed.currentRelease)).toEqual([
            expect.objectContaining({
              id: inputUtxoIds[0],
              spendStatus: BitcoinUtxoSpendStatus.Spent,
              spentByReleaseId: completed.currentRelease.id,
            }),
            expect.objectContaining({
              id: inputUtxoIds[1],
              spendStatus: BitcoinUtxoSpendStatus.Spent,
              spentByReleaseId: completed.currentRelease.id,
            }),
          ]);
          expect(await db.bitcoinReleasesTable.getById(completed.currentRelease.id)).toMatchObject({
            status: BitcoinReleaseStatus.Complete,
            inputUtxoIds,
            bitcoinTxid: broadcastingRelease.bitcoinTxid,
          });
          expect(restarted.bitcoinLocks.getFundingUtxos(completed.currentLock)).toEqual([
            expect.objectContaining({
              txid: broadcastingRelease.bitcoinTxid,
              vout: 1,
              satoshis: changeSatoshis,
              spendStatus: BitcoinUtxoSpendStatus.Unspent,
              createdByReleaseId: completed.currentRelease.id,
            }),
          ]);
        } finally {
          if (restarted) await cleanupBitcoinLocksClientHarness(restarted);
          else await db.close();
        }
      } finally {
        if (ownerCleanupRequired) await cleanupBitcoinLocksClientHarness(owner);
      }
    } finally {
      await cleanupHarness(operator);
    }
  }, 420e3);

  it('claims a deposit first detected while a lock release request is pending', async () => {
    const operator = await createHarness({
      archiveUrl: network.archiveUrl,
      esploraHost: network.networkConfigOverride.esploraHost,
      network: 'dev-docker',
    });

    try {
      const ownerWalletKeys = createMockWalletKeys();
      const owner = await createBitcoinLocksClientHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
        walletKeys: ownerWalletKeys,
      });

      try {
        await sudoFundWallet({
          address: ownerWalletKeys.defaultArgonAddress,
          microgons: walletFundingMicrogons,
          micronots: 0n,
          archiveUrl: network.archiveUrl,
        });

        const lock = await createLock(owner, operator.myVault.createdVault!);
        const fundingAddress = owner.bitcoinLocks.formatP2wshAddress(lock.scriptDetails!.p2wshScriptHashHex);
        await fundLockWithTwoConfirmedUtxos(owner, lock, fundingAddress);
        const fundedLock = await waitFor(30e3, 'app funding before release request', () => {
          const current = owner.bitcoinLocks.getLockById(lock.lockId!);
          if (current?.status !== BitcoinLockStatus.LockFunded || current.fundingUtxoIds.length !== 2) return;
          return current;
        });

        const releaseDestination = createBitcoinAddress();
        const releaseNetworkFee = await owner.bitcoinLocks.calculateBitcoinNetworkFee(
          fundedLock,
          5n,
          releaseDestination,
        );
        const releaseOperation = new BitcoinLockRelease(owner.bitcoinLocks, owner.transactionTracker);
        await releaseOperation.load();
        const releaseTx = await releaseOperation.submit({
          lockId: fundedLock.lockId!,
          toScriptPubkey: releaseDestination,
          bitcoinNetworkFee: releaseNetworkFee,
          destinationSatoshis: fundedLock.fundedSatoshis - releaseNetworkFee,
          txSigner: await owner.walletKeys.getLiquidLockingSigner(),
        });
        await releaseTx.txResult.waitForFinalizedBlock;
        await releaseTx.waitForPostProcessing;
        expect(owner.bitcoinLocks.releases.getActiveForLock(fundedLock)?.status).toBe(
          BitcoinReleaseStatus.WaitingForVaultCosign,
        );

        const txid = sendBitcoinToAddress(fundingAddress, lock.securitizedSatoshis);
        const sentSatoshis = await waitForBitcoinTransactionOutputSatoshis({
          flowName: 'BitcoinLocks.integration.pendingReleaseOrphanClaim',
          txid,
          address: fundingAddress,
          minimumSatoshis: lock.securitizedSatoshis,
          minerAddress,
          timeoutMs: 30e3,
          pollMs: 500,
        });
        expect(sentSatoshis).toBe(lock.securitizedSatoshis);

        const currentLock = getCurrentLock(owner, lock.lockId!);
        const observedFunding = await waitFor(30e3, 'release-window deposit observed by the app', async () => {
          return await owner.bitcoinLocks.utxoTracking.observeMempoolFunding(
            currentLock,
            await owner.clients.get(true),
          );
        });
        const canonicalTxid = observedFunding.txid;
        if (!canonicalTxid) throw new Error('Observed release-window deposit has no canonical txid.');

        await waitForBitcoinTransactionConfirmations({
          flowName: 'BitcoinLocks.integration.pendingReleaseOrphanClaim',
          txid,
          minimumConfirmations: 8,
          minerAddress,
          mineMode: 'missing',
          timeoutMs: 30e3,
          pollMs: 500,
        });

        const orphan = await waitFor(
          90e3,
          'finalized release-window deposit published as orphan',
          () => {
            return owner.bitcoinLocks.utxoTracking
              .getUnresolvedOrphanRecords([currentLock])
              .find(record => record.txid === canonicalTxid);
          },
          { pollMs: 1e3 },
        );
        expect(orphan.status).toBe(BitcoinUtxoStatus.Orphaned);
        expect(orphan.satoshis).toBe(lock.securitizedSatoshis);

        const returnDestination = createBitcoinAddress();
        const bitcoinNetworkFee = await owner.bitcoinLocks.calculateBitcoinNetworkFee(
          currentLock,
          5n,
          returnDestination,
        );
        const returnTx = await owner.bitcoinOrphanRelease.submit({
          lock: currentLock,
          record: orphan,
          toScriptPubkey: returnDestination,
          bitcoinNetworkFee,
          txSigner: await owner.walletKeys.getLiquidLockingSigner(),
        });
        await returnTx.txResult.waitForFinalizedBlock;
        await returnTx.waitForPostProcessing;

        await collectVaultSignatureFromAlert(operator, 1);

        const returningRelease = await waitFor(
          60e3,
          'orphan return seen on bitcoin',
          () => {
            const release = owner.bitcoinLocks.releases.getById(returnTx.tx.metadataJson.releaseId);
            if (release?.statusError) throw new Error(release.statusError);
            if (!release?.bitcoinTxid) return;
            return release;
          },
          { pollMs: 1e3 },
        );
        expect(returningRelease.vaultSignatures).toHaveLength(1);

        await waitForBitcoinTransactionOutputSatoshis({
          flowName: 'BitcoinLocks.integration.pendingReleaseOrphanClaim',
          txid: returningRelease.bitcoinTxid!,
          address: returnDestination,
          minimumSatoshis: 1n,
          minerAddress,
          timeoutMs: 30e3,
          pollMs: 500,
        });
        await waitForBitcoinTransactionConfirmations({
          flowName: 'BitcoinLocks.integration.pendingReleaseOrphanClaim',
          txid: returningRelease.bitcoinTxid!,
          minimumConfirmations: 8,
          minerAddress,
          mineMode: 'missing',
          timeoutMs: 30e3,
          pollMs: 500,
        });

        const completed = await waitFor(90e3, 'orphan return completed', () => {
          const current = owner.bitcoinLocks.utxoTracking.getUtxoRecord(currentLock.lockId!, orphan.txid, orphan.vout);
          if (!current || current.spendStatus !== BitcoinUtxoSpendStatus.Spent) return;
          const release = owner.bitcoinLocks.releases.getById(returnTx.tx.metadataJson.releaseId);
          if (release?.status !== BitcoinReleaseStatus.Complete) return;
          if (owner.bitcoinLocks.utxoTracking.getUnresolvedOrphanRecords([currentLock]).length) return;
          if (operator.myVault.data.pendingOrphanCosignCount !== 0) return;
          if (operator.myVault.collectBuilder.getNotice()?.orphanSignatureCount) return;
          return { current, release };
        });

        const persisted = await owner.db.bitcoinUtxosTable.getByLockOutpoint(
          completed.current.lockId,
          completed.current.txid,
          completed.current.vout,
        );
        expect(persisted).toMatchObject({
          status: BitcoinUtxoStatus.Orphaned,
          spendStatus: BitcoinUtxoSpendStatus.Spent,
          spentByReleaseId: completed.release.id,
        });
        expect(await owner.db.bitcoinReleasesTable.getById(completed.release.id)).toMatchObject({
          status: BitcoinReleaseStatus.Complete,
          bitcoinTxid: returningRelease.bitcoinTxid,
          vaultSignatures: returningRelease.vaultSignatures,
        });
      } finally {
        await cleanupBitcoinLocksClientHarness(owner);
      }
    } finally {
      await cleanupHarness(operator);
    }
  }, 420e3);

  describe('with the indexer unavailable', () => {
    let unavailableIndexer: Server;
    let harness: TestHarness;
    let activeLock: IBitcoinLockRecord;

    beforeAll(async () => {
      harness = await createHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
      });
      activeLock = await createLock(harness, harness.myVault.createdVault!);

      unavailableIndexer = createServer((_request, response) => {
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'Indexer unavailable' }));
      });
      await new Promise<void>((resolve, reject) => {
        unavailableIndexer.once('error', reject);
        unavailableIndexer.listen(0, '127.0.0.1', resolve);
      });
      NetworkConfig.setRuntimeOverride('dev-docker', {
        ...network.networkConfigOverride,
        indexerHost: `http://127.0.0.1:${(unavailableIndexer.address() as AddressInfo).port}`,
      });
    }, 120e3);

    afterAll(async () => {
      NetworkConfig.setRuntimeOverride('dev-docker', network.networkConfigOverride);
      await new Promise<void>((resolve, reject) =>
        unavailableIndexer.close(error => (error ? reject(error) : resolve())),
      );
      await cleanupHarness(harness);
    });

    it('recovers the vault from chain data', async () => {
      const recovered = await MyVaultRecovery.findOperatorVault(
        clients,
        harness.bitcoinLocks.bitcoinNetwork,
        harness.walletKeys,
      );

      expect(recovered?.vault.vaultId).toBe(harness.myVault.createdVault?.vaultId);
      expect(recovered?.createBlockNumber).toBeGreaterThan(0);
    });

    it('restores an active lock into a fresh database and can start another lock', async () => {
      const recovered = await createBitcoinLocksClientHarness({
        archiveUrl: network.archiveUrl,
        esploraHost: network.networkConfigOverride.esploraHost,
        network: 'dev-docker',
        walletKeys: harness.walletKeys,
      });

      try {
        const restoredLock = recovered.bitcoinLocks.getLockById(activeLock.lockId!);
        expect(restoredLock).toBeTruthy();
        expect(restoredLock?.isHistoryRecoveryPending).not.toBe(true);
        expect(recovered.bitcoinLocks.getActiveLocks().map(lock => lock.lockId)).toContain(activeLock.lockId);

        const remainingLiquidity = harness.myVault.createdVault!.availableBitcoinSpace();
        expect(remainingLiquidity).toBeGreaterThan(0n);
        const satoshis = await recovered.bitcoinLocks.satoshisForArgonLiquidity(remainingLiquidity / 2n);
        const txInfo = await recovered.bitcoinLockCreate.submit({
          satoshis,
          vault: harness.myVault.createdVault!,
          txSigner: await recovered.walletKeys.getLiquidLockingSigner(),
        });
        const pendingLock = recovered.bitcoinLocks.getLockByUuid(txInfo.tx.metadataJson.bitcoin.uuid)!;
        await txInfo.txResult.waitForFinalizedBlock;
        await txInfo.waitForPostProcessing;

        const newLock = recovered.bitcoinLocks.getAllLocks().find(lock => lock.uuid === pendingLock.uuid);
        expect(newLock?.lockId).toBeDefined();
        const activeLockIds = recovered.bitcoinLocks.getActiveLocks().map(lock => lock.lockId);
        expect(activeLockIds).toContain(activeLock.lockId);
        expect(activeLockIds).toContain(newLock?.lockId);
      } finally {
        await cleanupBitcoinLocksClientHarness(recovered);
      }
    });
  });
});

async function fundLockWithTwoConfirmedUtxos(
  owner: ClientHarness,
  lock: IBitcoinLockRecord,
  fundingAddress: string,
): Promise<{ firstSatoshis: bigint; secondSatoshis: bigint; expectedTxids: string[] }> {
  const firstSatoshis = lock.securitizedSatoshis / 3n;
  const secondSatoshis = lock.securitizedSatoshis - firstSatoshis;
  expect(firstSatoshis).toBeGreaterThan(546n);
  expect(secondSatoshis).toBeGreaterThan(546n);

  const firstTxid = sendBitcoinToAddress(fundingAddress, firstSatoshis);
  await waitForBitcoinTransactionConfirmations({
    flowName: 'BitcoinLocks.integration.firstFunding',
    txid: firstTxid,
    minimumConfirmations: 8,
    minerAddress,
    mineMode: 'missing',
    timeoutMs: 30e3,
    pollMs: 500,
  });
  await waitFor(60e3, 'first finalized app funding receipt', () => {
    const current = owner.bitcoinLocks.getLockById(lock.lockId!);
    if (current?.fundedSatoshis !== firstSatoshis) return;
    expect(current.securitizedSatoshis).toBe(firstSatoshis);
    return current;
  });
  const secondTxid = sendBitcoinToAddress(fundingAddress, secondSatoshis);
  for (const [txid, satoshis] of [
    [firstTxid, firstSatoshis],
    [secondTxid, secondSatoshis],
  ] as const) {
    await waitForBitcoinTransactionOutputSatoshis({
      flowName: 'BitcoinLocks.integration.multiUtxoFunding',
      txid,
      address: fundingAddress,
      minimumSatoshis: satoshis,
      minerAddress,
      timeoutMs: 30e3,
      pollMs: 500,
    });
  }
  for (const txid of [firstTxid, secondTxid]) {
    await waitForBitcoinTransactionConfirmations({
      flowName: 'BitcoinLocks.integration.multiUtxoFunding',
      txid,
      minimumConfirmations: 8,
      minerAddress,
      mineMode: 'missing',
      timeoutMs: 30e3,
      pollMs: 500,
    });
  }

  const transactionBitcoinHeights = [firstTxid, secondTxid].map(txid => {
    const transaction = JSON.parse(runBtcCli(['getrawtransaction', txid, 'true'])) as { blockhash: string };
    const block = JSON.parse(runBtcCli(['getblockheader', transaction.blockhash])) as { height: number };
    return block.height;
  });
  const latestFundingBitcoinHeight = Math.max(...transactionBitcoinHeights);
  const runtimeClient = await owner.clients.get(false);
  await waitFor(60e3, 'runtime confirmed Bitcoin funding height', async () => {
    const tip = await runtimeClient.query.bitcoinUtxos.confirmedBitcoinBlockTip();
    if (!tip || tip.blockHeight < latestFundingBitcoinHeight) return;
    return tip;
  });
  await waitFor(60e3, 'runtime synchronized Bitcoin funding height', async () => {
    const tip = await runtimeClient.query.bitcoinUtxos.synchedBitcoinBlock();
    if (!tip || tip.blockHeight < latestFundingBitcoinHeight) return;
    return tip;
  });

  const expectedTxids = [firstTxid, secondTxid].map(txid => `0x${txid.match(/../g)!.reverse().join('')}`).sort();
  return { firstSatoshis, secondSatoshis, expectedTxids };
}

async function createLock(
  harness: ClientHarness,
  vault: Vault,
  microgonLiquidity?: bigint,
): Promise<IBitcoinLockRecord> {
  const availableBitcoinSpace = vault.availableBitcoinSpace();
  const targetLiquidity = microgonLiquidity ?? (availableBitcoinSpace * 4n) / 5n;
  expect(targetLiquidity).toBeGreaterThan(0n);
  const client = await harness.clients.get(false);
  const microgonsAtTargetPerBtc = (await client.query.bitcoinLocks.microgonPerBtcHistory()).at(-1)?.[1];
  expect(microgonsAtTargetPerBtc).toBeGreaterThan(0n);
  if (!microgonsAtTargetPerBtc) throw new Error('No eligible Bitcoin rate is available for the test lock.');
  const satoshis = await harness.bitcoinLocks.satoshisForArgonLiquidity(targetLiquidity, microgonsAtTargetPerBtc);

  const txInfo = await harness.bitcoinLockCreate.submit({
    satoshis,
    vault,
    microgonsAtTargetPerBtc,
    txSigner: await harness.walletKeys.getLiquidLockingSigner(),
  });
  const pendingLock = harness.bitcoinLocks.getLockByUuid(txInfo.tx.metadataJson.bitcoin.uuid)!;

  await txInfo.txResult.waitForFinalizedBlock;
  await txInfo.waitForPostProcessing;

  const lock = Object.values(harness.bitcoinLocks.data.locksByLockId).find(record => record.uuid === pendingLock.uuid);
  expect(lock?.status).toBe(BitcoinLockStatus.LockPendingFunding);
  if (!lock) throw new Error('Finalized bitcoin lock was not published.');
  return lock;
}

async function collectVaultSignatureFromAlert(
  operator: TestHarness,
  expectedOrphanSignatureCount: number,
): Promise<void> {
  const operatorVault = operator.myVault;
  const notice = await waitFor(30e3, 'vault signature alert', () => {
    const current = operatorVault.collectBuilder.getNotice();
    if (!current?.signatureCount) return;
    if (current.orphanSignatureCount !== expectedOrphanSignatureCount) return;
    return current;
  });

  expect(notice.signatureCount).toBeGreaterThanOrEqual(1);
  expect(notice.orphanSignatureCount).toBe(expectedOrphanSignatureCount);

  const collectTx = await new EarningsCollect(
    operatorVault,
    operator.transactionTracker,
    new WalletsForArgon({
      walletKeys: operator.walletKeys,
      dbPromise: Promise.resolve(operator.db),
      blockWatch: operator.miningFrames.blockWatch,
      currency: operator.currency,
    }),
  ).collectVault({ moveTo: MoveTo.DefaultArgon });
  if (!collectTx) throw new Error('Expected the vault signature alert to produce a collect transaction.');
  await collectTx.txResult.waitForFinalizedBlock;
}

function getCurrentLock(harness: ClientHarness, lockId: number): IBitcoinLockRecord {
  const lock = harness.bitcoinLocks.getLockById(lockId);
  if (!lock) {
    throw new Error(`Missing current lock ${lockId}`);
  }
  return lock;
}
