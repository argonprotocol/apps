import { Metadata, TypeRegistry } from '@polkadot/types';
import { getBundledMetadata, runtimeClient } from '@argonprotocol/runtime-client';
import type { ArgonApi } from '@argonprotocol/apps-core';
import { expect, it } from 'vitest';
import { getHistoricalBitcoinFissions } from '../lib/recovery/BitcoinFissions.ts';
import { getHistoricalBitcoinLockDetails } from '../lib/recovery/BitcoinLockHistory.ts';

// Fixed metadata fixtures cover stored formats; runtime pins do not add cases here.
it.each([
  {
    format: 'Lock-owned coverage',
    metadataSpec: 159,
    lockTerms: {
      securitizationBasis: { satoshis: 3n, microgonsAtTargetPerBtc: 1_000n },
      securitizationCoverageMicrogons: 31n,
      securitizationRatio: 1_500_000_000_000_000_000n,
      securitizationTick: 12,
      fundHoldExtensions: {},
      securitizationHoldExpirationBitcoinHeight: 144,
    },
    fissionTerms: { lastRatchetTick: 12 },
    expectedLock: {
      securitizedSatoshis: 3n,
      securitizationCoverageMicrogons: 31n,
      securitizationHoldExpirationBitcoinHeight: 144,
      securitizationRatio: 1.5,
    },
    expectedFissionCoverage: undefined,
  },
  {
    format: 'separate cosigner guarantees',
    metadataSpec: 161,
    lockTerms: {
      cosignerGuarantee: {
        basis: { satoshis: 3n, microgonsAtTargetPerBtc: 1_000n, tick: 12 },
        guaranteedMicrogons: 31n,
        fundHoldExtensions: {},
      },
      securitizationHoldExpirationBitcoinHeight: null,
    },
    fissionTerms: {
      cosignerGuarantee: {
        basis: { satoshis: 1n, microgonsAtTargetPerBtc: 1_000n, tick: 12 },
        guaranteedMicrogons: 10n,
        fundHoldExtensions: {},
      },
      lastRatchetPriceTick: 12,
    },
    expectedLock: {
      securitizedSatoshis: 2n,
      securitizationCoverageMicrogons: 20n,
      securitizationHoldExpirationBitcoinHeight: null,
      securitizationRatio: undefined,
    },
    expectedFissionCoverage: 10n,
  },
])(
  'decodes $format from a saved inclusion snapshot',
  async ({ metadataSpec, lockTerms, fissionTerms, expectedLock, expectedFissionCoverage }) => {
    const registry = new TypeRegistry();
    registry.setMetadata(
      new Metadata(
        registry,
        Object.entries(getBundledMetadata()).find(([key]) => key.endsWith(`-${metadataSpec}`))![1],
      ),
    );
    const ownerAccount = registry.createType('AccountId32', new Uint8Array(32).fill(17)).toString();
    const record = registry.createType('Option<PalletBitcoinLocksLockedBitcoin>', {
      vaultId: 7,
      ownerAccount,
      fundedSatoshis: 3n,
      fissionedSatoshis: 1n,
      fundingUtxos: new Map([[{ txid: `0x${'22'.repeat(32)}`, outputIndex: 0 }, 3n]]),
      ...lockTerms,
    });
    const fissionRecord = registry.createType('Option<PalletBitcoinFissionsFission>', {
      lockId: 4,
      liquidId: 12,
      satoshis: 1n,
      liquidityPromised: 10n,
      ratchetNumber: 1,
      ...fissionTerms,
    });
    const api = runtimeClient({
      registry,
      query: {
        bitcoinLocks: { locksById: async () => record },
        bitcoinFissions: {
          fissionByOwnerAndId: { entries: async () => [[{ args: [ownerAccount, 3] }, fissionRecord]] },
        },
      },
    }) as unknown as ArgonApi;

    const lock = await getHistoricalBitcoinLockDetails(api, 4);
    expect(lock).toMatchObject({ ...expectedLock, fissionedSatoshis: 1n, securitizationTick: 12 });
    expect(lock?.fundingUtxos[0].satoshis).toBe(3n);

    const [fission] = await getHistoricalBitcoinFissions(api, ownerAccount);
    expect(fission).toMatchObject({
      ownerAccount,
      fissionId: 3,
      lockId: 4,
      satoshis: 1n,
      liquidityPromised: 10n,
      ratchetNumber: 1,
    });
    expect(fission.cosignerGuarantee?.guaranteedMicrogons).toBe(expectedFissionCoverage);
  },
);
