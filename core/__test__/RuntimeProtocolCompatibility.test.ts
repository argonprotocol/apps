import { PriceIndex, getOfflineRegistry } from '@argonprotocol/mainchain';
import BigNumber from 'bignumber.js';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateConstants, decorateExtrinsics, decorateStorage } from '@polkadot/types/metadata/decorate';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import { describe, expect, it } from 'vitest';
import { BitcoinLock } from '../src/BitcoinLock.ts';
import { BitcoinFission } from '../src/BitcoinFission.ts';
import { Vault } from '../src/Vault.ts';
import { TreasuryPositions } from '../src/TreasuryPositions.ts';
import type { ArgonClient, ArgonCurrentQueryClient } from '../src/MainchainClients.ts';

const deployedSource = await readRuntimeSource('1.7.0');

// Only storage transport is replaced; codecs and native decoding use the published runtime metadata.
describe.each([162, 163])('runtime %s protocol normalization', spec => {
  const usesSlots = spec === 163;
  const registry = usesSlots ? getOfflineRegistry() : new TypeRegistry();
  const metadata = usesSlots
    ? new Metadata(registry, { metadata: { V16: registry.metadata } })
    : new Metadata(registry, JSON.parse(deployedSource.metadataSource!).result);
  if (!usesSlots) registry.setMetadata(metadata);
  const ownerAccount = new Uint8Array(32).fill(17);
  const guarantee = {
    basis: { satoshis: 3n, microgonsAtTargetPerBtc: 1_000_000_000n, tick: 12 },
    guaranteedMicrogons: 31n,
    fundHoldExtensions: { 144: 1n },
  };

  it('encodes self and linked collections on both supported runtimes', () => {
    const client = runtimeClient({
      registry,
      query: decorateStorage(registry, metadata.asLatest, metadata.version),
      tx: decorateExtrinsics(registry, metadata.asLatest, metadata.version),
    }) as unknown as ArgonClient;
    const account = registry.createType('AccountId32', ownerAccount).toString();
    const collection = registry.createType('Call', TreasuryPositions.buildCollectTx(client));
    expect(collection.section).toBe('treasuryPositions');
    expect(collection.method).toBe('collect');
    const linkedCollection = registry.createType('Call', TreasuryPositions.buildCollectTx(client, { account }));
    expect(linkedCollection.section).toBe('treasuryPositions');
    expect(linkedCollection.method).toBe('collectFor');
    expect(linkedCollection.args[0].toString()).toBe(account);
  });

  it('makes pending mining rewards collectable only after their earning frame closes', async () => {
    let processedFrame = 5;
    let record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: { miningEarnings: 11n, miningMicronots: 9n },
      ...(usesSlots
        ? {
            pendingMiningRewards: [
              { frameId: 6, microgons: 5n, micronots: 7n },
              { frameId: 7, microgons: 13n, micronots: 17n },
            ],
            uncollectedMiningProfit: { blockRewardMicrogons: 11n, blockRewardMicronots: 9n },
          }
        : {}),
    });
    const client = runtimeClient({
      registry,
      consts: decorateConstants(registry, metadata.asLatest, metadata.version),
      query: {
        accountCommitments: { activated: async () => registry.createType('bool', false) },
        stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
        treasuryPositions: {
          positionsByAccount: { multi: async () => [record] },
          earningsIndexes: async () => registry.createType('PalletTreasuryPositionsEarningsIndexState'),
          miningMintIndex: async () =>
            registry.createType('PalletTreasuryPositionsMiningMintIndexState', { lastProcessedFrame: processedFrame }),
        },
      },
    }) as unknown as ArgonCurrentQueryClient;
    const positions = new TreasuryPositions();
    const account = registry.createType('AccountId32', ownerAccount).toString();
    const [earningFrame] = await positions.readAccounts(client, [account], { frameId: 7 });
    expect(earningFrame.available.miningEarnings).toBe(11n);
    expect(earningFrame.available.miningMicronots).toBe(9n);

    processedFrame = 6;
    const [beforeMintSettlement] = await positions.readAccounts(client, [account], { frameId: 8 });
    expect(beforeMintSettlement.available.miningEarnings).toBe(usesSlots ? 16n : 11n);
    expect(beforeMintSettlement.available.miningMicronots).toBe(usesSlots ? 16n : 9n);

    // A zero/failed mint still closes its frame; both slots settle without rewriting the position.
    processedFrame = 7;
    const closedEarnings = await positions.readAccounts(client, [account], { frameId: 8 });
    const [closedFrame] = closedEarnings;
    const miningEarnings = usesSlots ? 29n : 11n;
    const miningMicronots = usesSlots ? 33n : 9n;
    expect(closedFrame.available.miningEarnings).toBe(miningEarnings);
    expect(closedFrame.available.miningMicronots).toBe(miningMicronots);
    expect(earningFrame.available.miningEarnings).toBe(11n);
    expect(
      positions.isAccountEvent({ section: 'accountCommitments', method: 'Activated', data: {} }, [account], {
        earnings: closedEarnings,
      }),
    ).toBe(usesSlots);
    expect(
      positions.isAccountEvent(
        { section: 'accountSecurity', method: 'GroupLinked', data: { defaultAccount: account } },
        [account],
        { earnings: closedEarnings },
      ),
    ).toBe(false);

    record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: { miningEarnings, miningMicronots },
      uncollectedMiningProfit: { blockRewardMicrogons: miningEarnings, blockRewardMicronots: miningMicronots },
    });
    const [settled] = await positions.readAccounts(client, [account], { frameId: 8 });
    expect(settled.available).toEqual(closedFrame.available);
    expect(settled.collectionEstimateBasis.settledGross.miningEarnings).toBe(miningEarnings);
    expect(settled.collectionEstimateBasis.settledGross.miningMicronots).toBe(miningMicronots);
    expect(settled.collectionEstimateBasis.pendingBidCostRecovery.miningEarnings).toBe(0n);
  });

  it('keeps Lock coverage separate from each Fission guarantee', async () => {
    const record = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
      vaultId: 7,
      ownerAccount,
      fundedSatoshis: 3n,
      fissionedSatoshis: 1n,
      fundingUtxos: new Map([[{ txid: `0x${'22'.repeat(32)}`, outputIndex: 0 }, 3n]]),
      cosignerGuarantee: guarantee,
      securitizationHoldExpirationBitcoinHeight: null,
    });
    const client = runtimeClient({
      registry,
      query: { bitcoinLocks: { locksById: async () => record } },
    }) as unknown as ArgonCurrentQueryClient;
    const lock = await BitcoinLock.get(client, 4);

    expect(lock?.securitizedSatoshis).toBe(2n);
    expect(lock?.securitizationCoverageMicrogons).toBe(20n);
    expect(lock?.securitizationCollateralMicrogons).toBe(31n);
    expect(lock?.securitizationTick).toBe(12);
    expect(lock?.securitizationHoldExpirationBitcoinHeight).toBeNull();
    expect(lock?.cosignerGuarantee).toEqual(guarantee);

    const priceIndex = new PriceIndex();
    priceIndex.argonUsdPrice = new BigNumber(1);
    priceIndex.argonUsdTargetPrice = new BigNumber(1);
    priceIndex.btcUsdPrice = new BigNumber(1_000);
    const fission = new BitcoinFission({
      ownerAccount: lock!.ownerAccount,
      fissionId: 3,
      liquidId: 2,
      lockId: 4,
      satoshis: 1n,
      microgonsAtTargetPerBtc: guarantee.basis.microgonsAtTargetPerBtc,
      liquidityPromised: 10n,
      ratchetNumber: 0,
    });
    const lockChange = BitcoinLock.calculateResecuritizationForRatchet({
      lockId: 4,
      lock: (await client.query.bitcoinLocks.locksById(4))!,
      lockFissions: [fission],
      selectedFissionIds: new Set([fission.fissionId]),
      microgonsAtTargetPerBtc: 2_000_000_000n,
      priceIndex,
    });
    expect(lockChange).toBeUndefined();
  });

  it('retains full collateral while pending Bitcoin becomes partially funded', async () => {
    const basis = { satoshis: 1_000_001n, microgonsAtTargetPerBtc: 2_000_000n, tick: 100 };
    const storage = {
      vaultId: 3,
      ownerAccount,
      cosignerGuarantee: { basis, guaranteedMicrogons: 1_000_001n, fundHoldExtensions: {} },
    };
    let record = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', storage);
    const client = runtimeClient({
      registry,
      query: { bitcoinLocks: { locksById: async () => record } },
    }) as unknown as ArgonCurrentQueryClient;

    await expect(BitcoinLock.get(client, 7)).resolves.toMatchObject({
      securitizedSatoshis: 1_000_001n,
      securitizationCoverageMicrogons: 1_000_001n,
      securitizationCollateralMicrogons: 1_000_001n,
    });

    record = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
      ...storage,
      fundedSatoshis: 500_000n,
      fundingUtxos: new Map([[{ txid: `0x${'22'.repeat(32)}`, outputIndex: 1 }, 500_000n]]),
    });
    await expect(BitcoinLock.get(client, 7)).resolves.toMatchObject({
      securitizedSatoshis: 500_000n,
      securitizationCoverageMicrogons: 500_000n,
      securitizationCollateralMicrogons: 1_000_001n,
    });
  });

  it('reserves the stored Lock collateral when creating and ratcheting Fissions', async () => {
    const basis = { satoshis: 100n, microgonsAtTargetPerBtc: 100_000_000n, tick: 12 };
    const record = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
      vaultId: 7,
      ownerAccount,
      fundedSatoshis: 100n,
      isFlexible: true,
      cosignerGuarantee: { basis, guaranteedMicrogons: 100n, fundHoldExtensions: {} },
    });
    const client = runtimeClient({
      registry,
      consts: decorateConstants(registry, metadata.asLatest, metadata.version),
      query: {
        bitcoinLocks: { locksById: async () => record },
        vaults: {
          vaultsById: async () =>
            registry.createType('Option<ArgonPrimitivesVault>', {
              operatorAccountId: ownerAccount,
              securitization: 200n,
              securitizationTarget: 200n,
              securitizationLocked: 100n,
              flexibleSecuritizationLocked: 100n,
            }),
        },
      },
    }) as unknown as ArgonCurrentQueryClient;
    const lock = (await client.query.bitcoinLocks.locksById(4))!;
    const vault = await Vault.get(client, 7, 1_000);
    const priceIndex = new PriceIndex();
    priceIndex.argonUsdPrice = priceIndex.argonUsdTargetPrice = new BigNumber(1);
    priceIndex.btcUsdPrice = new BigNumber(200);
    const quoteArgs = {
      lockId: 4,
      lock,
      vault,
      satoshis: 100n,
      priceIndex,
      microgonsAtTargetPerBtc: 200_000_000n,
      eligibleRates: [[13n, 200_000_000n] as const],
      lockFissions: [],
      currentBitcoinHeight: 0,
      runtimeSpecVersion: spec,
    };
    const quote = BitcoinLock.quoteFissionCreation(quoteArgs);
    expect(quote).not.toHaveProperty('error');
    expect(quote.maximumSatoshis).toBe(100n);

    const replacement = BitcoinLock.calculateResecuritizationCapacity({
      lockId: 4,
      lock,
      vault,
      securitizedSatoshis: 100n,
      replacementCoverageMicrogons: 200n,
    });
    expect(replacement.canAfford).toBe(true);
    expect(replacement.projectedVault.securitizationLocked).toBe(200n);
    expect(replacement.projectedVault.flexibleSecuritizationLocked).toBe(200n);

    vault.securitization = 175n;
    expect(BitcoinLock.quoteFissionCreation(quoteArgs)).toMatchObject({
      fission: { satoshis: 75n },
      maximumSatoshis: 75n,
      projectedVault: { securitizationLocked: 175n, flexibleSecuritizationLocked: 175n },
    });

    vault.securitization = 100n;
    expect(BitcoinLock.quoteFissionCreation(quoteArgs)).toMatchObject({
      fission: { satoshis: 0n },
      maximumSatoshis: 0n,
    });

    vault.securitization = 300n;
    vault.securitizationTarget = 300n;
    expect(BitcoinLock.quoteFissionCreation(quoteArgs)).toMatchObject({
      fission: { satoshis: 100n },
      projectedVault: {
        securitizationLocked: 200n,
        flexibleSecuritizationLocked: 200n,
      },
    });
    const affordable = BitcoinLock.calculateResecuritizationCapacity({
      lockId: 4,
      lock,
      vault,
      securitizedSatoshis: 100n,
      replacementCoverageMicrogons: 200n,
    });
    expect(affordable.canAfford).toBe(true);
  });

  it('checks selected amounts independently of an affordable Max', async () => {
    const storage = {
      vaultId: 7,
      ownerAccount,
      fundedSatoshis: 2_000_000n,
      isFlexible: true,
      cosignerGuarantee: {
        basis: { satoshis: 1_000_000n, microgonsAtTargetPerBtc: 100_000_000_000n, tick: 12 },
        guaranteedMicrogons: 1_000_000_000n,
        fundHoldExtensions: {},
      },
    };
    let record = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', storage);
    const client = runtimeClient({
      registry,
      consts: decorateConstants(registry, metadata.asLatest, metadata.version),
      query: {
        bitcoinLocks: { locksById: async () => record },
        vaults: {
          vaultsById: async () =>
            registry.createType('Option<ArgonPrimitivesVault>', {
              operatorAccountId: ownerAccount,
              securitization: 1_000_000_000n,
              securitizationLocked: 1_000_000_000n,
              flexibleSecuritizationLocked: 1_000_000_000n,
            }),
        },
      },
    }) as unknown as ArgonCurrentQueryClient;
    const vault = await Vault.get(client, 7, 1_000);
    const priceIndex = new PriceIndex();
    priceIndex.argonUsdPrice = priceIndex.argonUsdTargetPrice = new BigNumber(1);
    const args = {
      lockId: 4,
      lock: (await client.query.bitcoinLocks.locksById(4))!,
      vault,
      satoshis: 1_000_000n,
      priceIndex,
      microgonsAtTargetPerBtc: 50_000_000_000n,
      eligibleRates: [],
      lockFissions: [],
      currentBitcoinHeight: 0,
      runtimeSpecVersion: spec,
    };

    // Remaining Bitcoin keeps all existing coverage, so this partial allocation needs a new purchase.
    const partial = BitcoinLock.quoteFissionCreation(args);
    expect(partial).toMatchObject({ error: expect.stringContaining('Choose Max'), maximumSatoshis: 2_000_000n });
    expect(BitcoinLock.quoteFissionCreation({ ...args, satoshis: partial.maximumSatoshis! })).toMatchObject({
      fission: { satoshis: 2_000_000n, liquidityPromised: 1_000_000_000n },
      projectedVault: { securitizationLocked: 1_000_000_000n },
    });

    // Integer rounding leaves some affordable amounts beyond the conservative searched limit.
    record = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
      ...storage,
      fundedSatoshis: 1_000_000n,
      cosignerGuarantee: {
        ...storage.cosignerGuarantee,
        basis: { ...storage.cosignerGuarantee.basis, microgonsAtTargetPerBtc: 100_040_000_000n },
        guaranteedMicrogons: 1_000_400_000n,
      },
    });
    vault.securitization = 1_000_409_999n;
    vault.securitizationLocked = vault.flexibleSecuritizationLocked = 1_000_400_000n;
    expect(
      BitcoinLock.quoteFissionCreation({
        ...args,
        lock: (await client.query.bitcoinLocks.locksById(4))!,
        satoshis: 999_995n,
        microgonsAtTargetPerBtc: 100_041_000_000n,
      }),
    ).toMatchObject({
      fission: { satoshis: 999_995n },
      maximumSatoshis: 999_995n,
      projectedVault: { securitizationLocked: 1_000_409_999n },
    });
  });

  it('retains the Fission-owned guarantee and ratchet price tick', async () => {
    const record = registry.createType('Option<PalletBitcoinFissionsFission>', {
      liquidId: 2,
      lockId: 4,
      satoshis: 30n,
      microgonsAtTargetPerBtc: 1_000_000_000n,
      liquidityPromised: 300n,
      lastRatchetPriceTick: 17,
      cosignerGuarantee: { ...guarantee, basis: { ...guarantee.basis, satoshis: 30n }, guaranteedMicrogons: 300n },
    });
    const client = runtimeClient({
      registry,
      query: { bitcoinFissions: { fissionByOwnerAndId: async () => record } },
    }) as unknown as ArgonCurrentQueryClient;
    const fission = await BitcoinFission.get(client, registry.createType('AccountId32', ownerAccount).toString(), 3);

    expect(fission?.liquidityPromised).toBe(300n);
    expect(fission?.lastRatchetTick).toBe(17);
    expect(fission?.cosignerGuarantee?.guaranteedMicrogons).toBe(300n);
  });

  it('calculates operator capacity directly from securitization', async () => {
    const record = registry.createType('Option<ArgonPrimitivesVault>', {
      operatorAccountId: ownerAccount,
      securitization: 1_000n,
      securitizationTarget: 1_000n,
      securitizationLocked: 400n,
      flexibleSecuritizationLocked: 100n,
      reservedSecuritizationSpace: 50n,
    });
    const client = runtimeClient({
      registry,
      consts: decorateConstants(registry, metadata.asLatest, metadata.version),
      query: { vaults: { vaultsById: async () => record } },
    }) as unknown as ArgonCurrentQueryClient;
    const vault = await Vault.get(client, 7, 1_000);

    expect(vault.bitcoinCapacityMicrogons()).toBe(1_000n);
    expect(vault.bitcoinCapacityMicrogons(900n)).toBe(900n);
    expect(vault.availableSecuritizationSpace(vault.operatorAccountId)).toBe(600n);
    expect(vault.availableBitcoinSpace(vault.operatorAccountId)).toBe(600n);
    expect(vault.securitizationRatio).toBeUndefined();

    vault.reservedSecuritizationSpace = 200n;
    expect(vault.availableBitcoinSpace(vault.operatorAccountId)).toBe(500n);
    expect(vault.availableBitcoinSpace(vault.operatorAccountId, true)).toBe(600n);
  });
});
