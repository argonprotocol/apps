import { TreasuryPositions, totalCollectArgons } from '@argonprotocol/apps-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import BigNumber from 'bignumber.js';
import { Keyring, toFixedNumber, u8aToHex, hexToU8a } from '@argonprotocol/mainchain';
import { sha256AsU8a } from '@polkadot/util-crypto';
import {
  BitcoinNetwork,
  getChildXpriv,
  getXpubBytes,
  getXpubFromXpriv,
  p2wshScriptHexToAddress,
  CosignScript,
} from '@argonprotocol/bitcoin';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { integrationNetwork } from './integration.setup.ts';
import { expectedRuntimeSpec, integrationAccountUri } from './integrationNetwork.ts';
import { getTestMainchainClient, submitAndFinalize } from './helpers/mainchain.ts';
import { createBitcoinAddress, generateBlocks, sendBitcoinToAddress, runBtcCli } from './helpers/bitcoinCli.ts';
import { waitFor } from './helpers/waitFor.ts';
import { BitcoinLock, SATS_PER_BTC } from '../src/BitcoinLock.ts';
import { BitcoinFission } from '../src/BitcoinFission.ts';
import { Currency } from '../src/Currency.ts';
import { Vault } from '../src/Vault.ts';
import { TreasuryBonds } from '../src/TreasuryBonds.ts';
import { TreasuryRewards } from '../src/TreasuryRewards.ts';
import type { ArgonClient } from '../src/MainchainClients.ts';
import { MainchainWsProvider } from '../src/MainchainRpcProvider.ts';

describe('deployed and next runtime core contracts', { tags: ['exclusive-argon-network'] }, () => {
  let client: ArgonClient;
  let provider: MainchainWsProvider;
  beforeAll(async () => {
    provider = new MainchainWsProvider(integrationNetwork.archiveUrl);
    client = await getTestMainchainClient(integrationNetwork.archiveUrl, { provider });
  });
  afterAll(async () => await client?.disconnect());

  it('preserves vault funding and funded Lock/Fission outcomes with the next client', async () => {
    const spec = client.runtimeVersion.specVersion.toNumber();
    expect(spec).toBe(expectedRuntimeSpec);
    const lockConfig = await BitcoinLock.getConfig(client);
    expect(lockConfig).toMatchObject({
      ticksPerFrame: 10,
      tickDurationMillis: 2_000,
      lockReleaseCosignDeadlineFrames: 10,
    });

    const signer = new Keyring({ type: 'sr25519' }).addFromUri(
      integrationAccountUri(inject('argonIntegrationRunId'), import.meta.filename, 'funded'),
    );
    const vaultKey = getChildXpriv(new Uint8Array(64).fill(7), "m/84'/0'/0'", BitcoinNetwork.Regtest);
    const ownerKey = getChildXpriv(new Uint8Array(64).fill(8), "m/84'/0'/0'/0/0", BitcoinNetwork.Regtest);
    const creation = await submitAndFinalize(
      client,
      Vault.buildCreateTx(client, {
        terms: Vault.encodeTerms(client.registry, {
          bitcoinAnnualPercentRate: new BigNumber(0.05),
          bitcoinBaseFee: 100n,
        }),
        delegateAccountId: null,
        securitization: 200_000_000n,
        bitcoinXpubkey: getXpubBytes(getXpubFromXpriv(vaultKey)),
      }),
      signer,
    );
    if (creation.extrinsicError) throw creation.extrinsicError;
    const created = creation.events.find(event => event.section === 'vaults' && event.method === 'VaultCreated');
    if (!created || created.section !== 'vaults' || created.method !== 'VaultCreated')
      throw new Error('Vault creation was not finalized');
    const vaultId = created.data.vaultId;
    let vault = await Vault.get(client, vaultId);
    expect(vault.operatorAccountId).toBe(signer.address);
    expect(vault.securitization).toBe(200_000_000n);
    expect(vault.availableBitcoinSpace(signer.address)).toBe(200_000_000n);

    const funding = await submitAndFinalize(client, vault.buildModifyFundingTx(client, 250_000_000n), signer);
    if (funding.extrinsicError) throw funding.extrinsicError;
    vault = await Vault.get(client, vaultId);
    expect(vault.securitizationTarget).toBe(250_000_000n);
    expect(vault.availableBitcoinSpace(signer.address)).toBe(250_000_000n);

    const initialRate = await publishBitcoinPrice(client, 132_000);
    const satoshis = 50_000n;
    const initialize = await BitcoinLock.createInitializeTx({
      client,
      vault,
      priceIndex: await Currency.fetchPriceIndex(client),
      txSigner: signer,
      ownerBitcoinPubkey: ownerKey.publicKey!,
      satoshis,
      microgonsAtTargetPerBtc: initialRate,
    });
    expect(initialize.canAfford).toBe(true);
    const lockCreation = await submitAndFinalize(client, initialize.tx, signer);
    if (lockCreation.extrinsicError) throw lockCreation.extrinsicError;
    const { lock } = await BitcoinLock.getBitcoinLockFromTxResult(client, lockCreation);
    expect(lock.ownerAccount).toBe(signer.address);
    expect(lock.securitizedSatoshis).toBe(satoshis);

    const address = p2wshScriptHexToAddress(lock.p2wshScriptHashHex, BitcoinNetwork.Regtest);
    sendBitcoinToAddress(address, satoshis);
    generateBlocks(8, createBitcoinAddress());
    const funded = await waitFor(120_000, 'finalized Bitcoin funding', async () => {
      const snapshot = runtimeClient(await client.raw.at(await client.rpc.chain.getFinalizedHead()));
      const current = await BitcoinLock.get(snapshot, lock.lockId);
      if (current?.fundedSatoshis === satoshis) return current;
    });
    expect(funded.fundingUtxos.reduce((sum, utxo) => sum + utxo.satoshis, 0n)).toBe(satoshis);
    if (spec === 161) expect(funded.securitizationHoldExpirationBitcoinHeight).toBeNull();

    const cap = await publishBitcoinPrice(client, 144_000);
    const guarantee = await submitAndFinalize(
      client,
      BitcoinLock.createResecuritizeTx({
        client,
        lockId: lock.lockId,
        securitizedSatoshis: satoshis,
        microgonsAtTargetPerBtc: cap,
      }),
      signer,
    );
    if (guarantee.extrinsicError) throw guarantee.extrinsicError;
    expect((await BitcoinLock.get(client, lock.lockId))?.microgonsAtTargetPerBtc).toBe(cap);

    const rate = await publishBitcoinPrice(client, 120_000);
    const fissionId = await BitcoinFission.nextId(client, signer.address);
    const fissionCreation = await submitAndFinalize(
      client,
      BitcoinFission.createTx({
        client,
        fissionId,
        liquidId: 1,
        lockId: lock.lockId,
        satoshis: satoshis / 2n,
        microgonsAtTargetPerBtc: rate,
      }),
      signer,
    );
    if (fissionCreation.extrinsicError) throw fissionCreation.extrinsicError;
    const before = await BitcoinFission.get(client, signer.address, fissionId);
    expect(before).toMatchObject({
      ownerAccount: signer.address,
      lockId: lock.lockId,
      satoshis: satoshis / 2n,
      ratchetNumber: 0,
    });

    const higherRate = await publishBitcoinPrice(client, 132_000);
    const ratchet = await submitAndFinalize(
      client,
      BitcoinFission.createRatchetTx({ client, fissionId, microgonsAtTargetPerBtc: higherRate }),
      signer,
    );
    if (ratchet.extrinsicError) throw ratchet.extrinsicError;
    const after = await BitcoinFission.get(client, signer.address, fissionId);
    expect(after?.ratchetNumber).toBe(1);
    expect(after?.microgonsAtTargetPerBtc).toBe(higherRate);
    expect(after!.liquidityPromised).toBeGreaterThan(before!.liquidityPromised);
    const native = await client.query.bitcoinFissions.fissionByOwnerAndId(signer.address, fissionId);
    expect(after?.liquidityPromised).toBe(native?.liquidityPromised);
    if (native && 'cosignerGuarantee' in native) expect(after?.cosignerGuarantee).toEqual(native.cosignerGuarantee);
    else expect(after?.cosignerGuarantee).toBeUndefined();

    const totals = await client.query.treasuryPositions.networkTotals();
    const quantities = 'accountQuantities' in totals ? totals.accountQuantities : totals;
    expect(await TreasuryBonds.getActiveArgonotBonds(client)).toBe(quantities.stakes);

    // Compare the app's frozen-frame projection with the runtime's actual payout.
    const startingFrame = (await client.query.treasury.currentFrameVaultCapital())?.frameId ?? 0;
    const rewardsBeforeFunding = await waitFor<TreasuryRewards>(90_000, 'fresh funded Vault reward frame', async () => {
      const snapshot = runtimeClient(await client.at(await client.rpc.chain.getFinalizedHead()));
      const current = await TreasuryRewards.read(snapshot);
      if (current && current.capital.frameId > startingFrame && current.capital.vaultSecuritizationPositions[vaultId]) {
        return current;
      }
    });

    // Funding can be included after the frame observed above has ended.
    await waitFor(90_000, 'frame boundary before bid pool funding', async () => {
      const snapshot = await client.at(await client.rpc.chain.getFinalizedHead());
      return (await snapshot.query.treasury.currentFrameVaultCapital())!.frameId > rewardsBeforeFunding.capital.frameId;
    });

    const poolFunding = await submitAndFinalize(
      client,
      client.tx.balances.transferKeepAlive(TreasuryRewards.getBidPoolAccountId(client), 10_000_000n),
      signer,
    );
    if (poolFunding.extrinsicError) throw poolFunding.extrinsicError;
    // Frame payouts run after transactions, so funding uses the capital from the parent block.
    const fundingHeader = await client.rpc.chain.getHeader(poolFunding.blockHash);
    const fundingSnapshot = await client.at(fundingHeader.parentHash);
    const rewards = (await TreasuryRewards.read(runtimeClient(fundingSnapshot)))!;

    const payoutBlock = await waitFor<number>(90_000, 'reward frame payout', async () => {
      const snapshot = await client.at(await client.rpc.chain.getFinalizedHead());
      const current = await snapshot.query.treasury.currentFrameVaultCapital();
      if (current && current.frameId > rewards.capital.frameId) {
        return (await snapshot.query.miningSlot.frameStartBlockNumbers())?.[0];
      }
    });
    const payoutHash = await client.rpc.chain.getBlockHash(payoutBlock);
    const payoutApi = await client.at(payoutHash);
    const payout = (await payoutApi.query.system.events()).find(
      ({ event }) =>
        event.section === 'treasury' &&
        (event.method === 'FrameEarningsDistributed' || event.method === 'FrameEarningsAllocated') &&
        event.data.frameId === rewards.capital.frameId,
    )?.event;
    if (
      !payout ||
      payout.section !== 'treasury' ||
      (payout.method !== 'FrameEarningsDistributed' && payout.method !== 'FrameEarningsAllocated')
    ) {
      throw new Error('Frame payout event is missing');
    }
    let fullBidPool: bigint;
    if (payout.method === 'FrameEarningsAllocated')
      fullBidPool = payout.data.bidPoolAllocated + payout.data.reservedFromCirculation;
    else
      fullBidPool =
        payout.data.bidPoolDistributed +
        (payout.data.treasuryReserves ?? payout.data.reservedFromCirculation ?? 0n) +
        (payout.data.burned ?? 0n);
    const expectedEarnings = rewards.vaultRevenuePotential(vaultId, fullBidPool)!.actualEarnings;
    const revenues = await payoutApi.query.vaults.revenuePerFrameByVault(vaultId);
    expect(expectedEarnings).toBeGreaterThan(0n);
    expect(revenues?.find(revenue => revenue.frameId === rewards.capital.frameId)).toMatchObject({
      treasuryVaultEarnings: expectedEarnings,
    });

    const collection = await submitAndFinalize(client, TreasuryPositions.buildCollectTx(client), signer);
    if (collection.extrinsicError) throw collection.extrinsicError;
    const vaultCollection = collection.events.find(
      event => event.section === 'vaults' && event.method === 'VaultCollected',
    );
    if (!vaultCollection || vaultCollection.section !== 'vaults' || vaultCollection.method !== 'VaultCollected') {
      throw new Error('Vault collection event is missing');
    }
    expect(vaultCollection.data.vaultId).toBe(vaultId);
    if (spec === 163) {
      expect(vaultCollection.data.collectedRevenueMicrogons).toBeDefined();
      expect(vaultCollection.data.grossRevenueMicrogons).toBeDefined();
    }
    const paidVaultRevenue = vaultCollection.data.collectedRevenueMicrogons ?? vaultCollection.data.revenue;
    expect(paidVaultRevenue).toBeGreaterThan(0n);
    const collected = collection.events.find(
      event => event.section === 'treasuryPositions' && event.method === 'Collected',
    );
    const collectedApi = await client.at(collection.blockHash!);
    const collectionHeader = await client.rpc.chain.getHeader(collection.blockHash);
    const collectionEvents = await collectedApi.query.system.events();
    const beforeCollectApi = await client.at(collectionHeader.parentHash);
    const balanceBeforeCollect = await beforeCollectApi.query.system.account(signer.address);
    const ownershipBeforeCollect = await beforeCollectApi.query.ownership.account(signer.address);
    // Bitcoin mint instalments can credit the account independently in the collection block.
    const mintedMicrogons = collectionEvents.reduce((sum, { event }) => {
      if (event.section === 'mint' && event.method === 'BitcoinMint' && event.data.accountId === signer.address) {
        return sum + event.data.amount;
      }
      return sum;
    }, 0n);
    const remaining = await collectedApi.query.vaults.revenuePerFrameByVault(vaultId);
    expect(remaining?.reduce((sum, revenue) => sum + revenue.uncollectedRevenue, 0n) ?? 0n).toBe(0n);
    if ('collect' in (client.tx.treasuryPositions ?? {})) expect(collected).toBeDefined();
    else expect(collected).toBeUndefined();
    if (collected?.section === 'treasuryPositions' && collected.method === 'Collected') {
      expect(collected.data.account).toBe(signer.address);
      expect(collected.data.recipient).toBe(signer.address);
      expect(collected.data.amounts.vaultEarnings).toBeGreaterThan(0n);
      expect(collected.data.amounts.bitcoinEarnings).toBeGreaterThan(0n);
      const balance = await collectedApi.query.system.account(signer.address);
      const ownership = await collectedApi.query.ownership.account(signer.address);
      expect(balance.data.free - balanceBeforeCollect.data.free).toBe(
        totalCollectArgons(collected.data.amounts) - collection.finalFee! + mintedMicrogons,
      );
      expect(ownership.free - ownershipBeforeCollect.free).toBe(collected.data.amounts.miningMicronots);
      const afterCollection = await new TreasuryPositions().readAccounts(runtimeClient(collectedApi), [signer.address]);
      expect(afterCollection?.[0].available.vaultEarnings).toBe(0n);
      expect(afterCollection?.[0].collected.bitcoinEarnings).toBeGreaterThan(0n);
    }

    let releaseLock = lock;
    if ('lockRolloverRequestsById' in client.query.bitcoinLocks) {
      const renewalRate = await publishBitcoinPrice(client, 120_000);
      const quoteSnapshot = runtimeClient(await client.at(await client.rpc.chain.getFinalizedHead()));
      const predecessor = (await BitcoinLock.get(quoteSnapshot, lock.lockId))!;
      const beforeRenewal = (await BitcoinFission.get(quoteSnapshot, signer.address, fissionId))!;
      const bitcoinHeight = (await quoteSnapshot.query.bitcoinUtxos.confirmedBitcoinBlockTip())!.blockHeight;
      const priceIndex = await Currency.fetchPriceIndex(quoteSnapshot);
      const quote = BitcoinLock.quoteRollover({
        repaymentRestrictions: await BitcoinFission.getRepaymentRestrictions(quoteSnapshot, signer.address),
        lock: predecessor,
        lockFissions: [beforeRenewal],
        currentBitcoinHeight: bitcoinHeight,
        consts: quoteSnapshot.consts,
        minimumSatoshis: await quoteSnapshot.query.bitcoinLocks.minimumSatoshis(),
        network: BitcoinNetwork.Regtest,
        feeRatePerSatVb: 5n,
        priceIndex,
        microgonsAtTargetPerBtc: renewalRate,
      });
      const { psbt: ownerPsbt, bitcoinNetworkFee, vaultClaimHeight } = quote;
      expect(quote.currentVaultClaimHeight).toBe(predecessor.vaultClaimHeight);
      expect(vaultClaimHeight).toBeGreaterThan(predecessor.vaultClaimHeight);
      expect(bitcoinNetworkFee).toBeGreaterThan(0n);
      for (let index = 0; index < ownerPsbt.inputsLength; index += 1) {
        expect(ownerPsbt.getInput(index).partialSig).toBeUndefined();
        expect(ownerPsbt.getInput(index).sequence).toBe(0xfffffffd);
      }
      ownerPsbt.sign(ownerKey.privateKey!);
      const expectedTransactionId = u8aToHex(sha256AsU8a(sha256AsU8a(ownerPsbt.unsignedTx)));
      const ownerSignatures = predecessor.fundingUtxos.map(
        (_utxo, index) => ownerPsbt.getInput(index).partialSig![0][1],
      );
      const expectedRepayment = quote.redemptionAmount;
      expect(expectedRepayment).toBeGreaterThan(0n);
      const requested = await submitAndFinalize(
        client,
        client.tx.bitcoinLocks.requestRollover(
          predecessor.lockId,
          vaultClaimHeight,
          bitcoinNetworkFee,
          renewalRate,
          quote.redemptionAmount,
          ownerSignatures.map(signature => u8aToHex(signature)),
        ),
        signer,
      );
      if (requested.extrinsicError) throw requested.extrinsicError;
      const requestSnapshot = runtimeClient(await client.at(requested.blockHash!));
      const pending = (await BitcoinLock.getRollovers({ client: requestSnapshot, vaultId })).find(
        entry => entry.lock.lockId === predecessor.lockId,
      )!;
      expect(pending.successor.vaultClaimHeight).toBe(quote.vaultClaimHeight);
      expect(pending.successor.openClaimHeight).toBe(quote.openClaimHeight);
      expect(pending.successor.p2wshScriptHashHex).toBe(u8aToHex(ownerPsbt.getOutput(0).script));
      expect(pending.request.expectedTransactionId).toBe(expectedTransactionId);
      expect(pending.request).toMatchObject({ redemptionAmount: expectedRepayment });
      expect(pending.acceptance).toBeNull();
      const repayment = requested.events.find(
        event => event.section === 'bitcoinFissions' && event.method === 'FissionRepaid',
      );
      expect(repayment?.data).toMatchObject({
        fissionId,
        satoshis: bitcoinNetworkFee,
        redemptionAmount: expectedRepayment,
      });
      const afterRequest = (await BitcoinFission.get(requestSnapshot, signer.address, fissionId))!;
      expect(afterRequest.satoshis).toBe(beforeRenewal.satoshis - bitcoinNetworkFee);
      expect(afterRequest.liquidityPromised).toBeLessThan(beforeRenewal.liquidityPromised);

      await publishBitcoinPrice(client, 144_000);
      const accepted = await submitAndFinalize(
        client,
        BitcoinLock.createRolloverCosignTx({ client, lockId: predecessor.lockId, expectedTransactionId }),
        signer,
      );
      if (accepted.extrinsicError) throw accepted.extrinsicError;
      expect(
        accepted.events.filter(event => event.section === 'bitcoinFissions' && event.method === 'FissionRepaid'),
      ).toEqual([]);
      const acceptanceSnapshot = runtimeClient(await client.at(accepted.blockHash!));
      const afterAcceptance = (await BitcoinFission.get(acceptanceSnapshot, signer.address, fissionId))!;
      expect(afterAcceptance.satoshis).toBe(afterRequest.satoshis);
      expect(afterAcceptance.liquidityPromised).toBe(afterRequest.liquidityPromised);
      const acceptedRollover = (
        await BitcoinLock.getRollovers({ client: acceptanceSnapshot, vaultId, lockIds: [predecessor.lockId] })
      )[0];
      expect(acceptedRollover.acceptance?.request.expectedTransactionId).toBe(expectedTransactionId);
      expect(acceptedRollover.acceptance).toMatchObject({
        request: { redemptionAmount: expectedRepayment },
        repaidBitcoinNetworkFee: bitcoinNetworkFee,
      });
      const renewalPsbt = BitcoinLock.createRolloverPsbt({
        ...acceptedRollover,
        request: acceptedRollover.acceptance!.request,
        network: BitcoinNetwork.Regtest,
      });
      for (let index = 0; index < renewalPsbt.inputsLength; index += 1)
        renewalPsbt.updateInput(index, { partialSig: [[hexToU8a(predecessor.ownerPubkey), ownerSignatures[index]]] });
      const renewalTransaction = new CosignScript(predecessor, BitcoinNetwork.Regtest).vaultCosignPsbt(
        renewalPsbt,
        predecessor,
        vaultKey,
        true,
      );
      expect(`0x${renewalTransaction.hash}`).toBe(expectedTransactionId);
      expect(
        runBtcCli(['sendrawtransaction', u8aToHex(renewalTransaction.toBytes(true, true), undefined, false)]).trim(),
      ).toBe(renewalTransaction.id);
      generateBlocks(8, createBitcoinAddress());
      const renewed = await waitFor(120_000, 'renewed Bitcoin lock settlement', async () => {
        const snapshot = runtimeClient(await client.at(await client.rpc.chain.getFinalizedHead()));
        const current = await BitcoinLock.get(snapshot, pending.successor.lockId);
        if (current?.fundedSatoshis === satoshis - bitcoinNetworkFee) return current;
      });
      expect(BitcoinLock.isRolloverFunding(u8aToHex(ownerPsbt.unsignedTx), renewed.fundingUtxos)).toBe(true);
      releaseLock = renewed;
    } else {
      const snapshot = runtimeClient(await client.at(await client.rpc.chain.getFinalizedHead()));
      const before = provider.rpcStats.snapshot();
      expect(await BitcoinLock.getRollovers({ client: snapshot, vaultId: 0 })).toEqual([]);
      const after = provider.rpcStats.snapshot();
      expect(after.total.requests).toBe(before.total.requests);
      expect(() =>
        BitcoinLock.createRolloverCosignTx({ client, lockId: 0, expectedTransactionId: `0x${'00'.repeat(32)}` }),
      ).toThrow('upgraded');
      expect(() =>
        BitcoinLock.createRolloverRequestTx({
          client,
          lockId: 0,
          quote: {
            vaultClaimHeight: 1,
            bitcoinNetworkFee: 1n,
            microgonsAtTargetPerBtc: 1n,
            redemptionAmount: 0n,
          },
          ownerSignatures: [],
        }),
      ).toThrow('upgraded');
    }

    expect((await Vault.getPendingCosigns(client, vaultId)).lockIds).toEqual([]);
    const release = await submitAndFinalize(
      client,
      BitcoinLock.createReleaseTx({
        client,
        lockId: releaseLock.lockId,
        toScriptPubkey: `0x0014${'11'.repeat(20)}`,
        destinationSatoshis: satoshis / 4n,
        bitcoinNetworkFee: 100n,
      }),
      signer,
    );
    if (release.extrinsicError) throw release.extrinsicError;
    const releaseSnapshot = runtimeClient(await client.at(release.blockHash!));
    expect(await Vault.getPendingCosigns(releaseSnapshot, vaultId)).toEqual({
      lockIds: [releaseLock.lockId],
      orphanCounts: new Map(),
    });
  }, 600_000);
});

async function publishBitcoinPrice(client: ArgonClient, btcUsdPrice: number): Promise<bigint> {
  const previous = await client.query.priceIndex.current();
  const tick = await waitFor(30_000, 'fresh oracle tick', async () => {
    const current = await client.query.ticks.currentTick();
    if (current > (previous?.tick ?? 0)) return current;
  });
  const oracle = new Keyring({ type: 'sr25519' }).addFromUri('//Eve//oracle');
  const result = await submitAndFinalize(
    client,
    client.tx.priceIndex.submit(
      {
        btcUsdPrice: toFixedNumber(btcUsdPrice, 18),
        argonUsdPrice: toFixedNumber(1.06, 18),
        argonUsdTargetPrice: toFixedNumber(1.06, 18),
        argonotUsdPrice: toFixedNumber(0.05, 18),
        argonTimeWeightedAverageLiquidity: toFixedNumber(100_000_000, 18),
        tick,
      },
      null,
      null,
    ),
    oracle,
    { useLatestNonce: true },
  );
  if (result.extrinsicError) throw result.extrinsicError;
  return await waitFor(30_000, 'finalized eligible Bitcoin rate', async () => {
    const snapshot = runtimeClient(await client.raw.at(await client.rpc.chain.getFinalizedHead()));
    const price = await Currency.fetchPriceIndex(snapshot);
    const history = await snapshot.query.bitcoinLocks.microgonPerBtcHistory();
    const latest = history?.at(-1);
    if (price.lastUpdatedTick === tick && latest?.[1] === price.getSatoshiPriceInTargetMicrogons(SATS_PER_BTC))
      return latest[1];
  });
}
