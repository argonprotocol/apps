import { getOfflineRegistry, type GenericEvent } from '@argonprotocol/mainchain';
import { getTypeDef } from '@polkadot/types-create';
import { describe, expect, it } from 'vitest';
import * as events from '../src/events.ts';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { readRuntimeSource } from '../src/generation/readRuntimeSource.ts';
import { u8aConcat } from '@polkadot/util';

describe('runtime events', () => {
  it('decodes an unnamed ISMP tuple using its retained runtime metadata', async () => {
    const registry = new TypeRegistry();
    const source = await readRuntimeSource('1.3.25');
    const metadata = new Metadata(registry, JSON.parse(source.metadataSource!).result);
    registry.setMetadata(metadata);
    const pallet = metadata.asLatest.pallets.find(value => value.name.toString() === 'Ismp')!;
    const variant = registry.lookup
      .getSiType(pallet.events.unwrap().type)
      .def.asVariant.variants.find(value => value.name.toString() === 'PostRequestHandled')!;
    const commitment = `0x${'12'.repeat(32)}`;
    const payload = registry.createType(registry.createLookupType(variant.fields[0].type), {
      commitment,
      relayer: '0x0102',
    });
    const event = registry.createType<GenericEvent>(
      'Event',
      u8aConcat(new Uint8Array([pallet.index.toNumber(), variant.index.toNumber()]), payload.toU8a()),
    );
    expect(event.data.names).toBeNull();
    expect(events.toHistoricalEvent(event)).toMatchObject({
      section: 'ismp',
      method: 'PostRequestHandled',
      data: { '0': { commitment, relayer: new Uint8Array([1, 2]) } },
    });
  });

  it('normalizes a metadata-decoded historical event into its native discriminated packet', () => {
    const registry = getOfflineRegistry();
    const accountId = new Uint8Array(32).fill(7);
    const data = registry.createType<GenericEvent['data']>('(PalletTreasuryBondProgramId,u64,AccountId32,u32)', [
      registry.createType('PalletTreasuryBondProgramId', { Vault: { vaultId: 4 } }),
      registry.createType('u64', 9),
      registry.createType('AccountId32', accountId),
      registry.createType('u32', 2),
    ]);
    Object.defineProperties(data, {
      names: { value: ['programId', 'bondLotId', 'accountId', 'bonds'], configurable: true },
      typeDef: {
        value: [
          getTypeDef('PalletTreasuryBondProgramId'),
          getTypeDef('u64'),
          getTypeDef('AccountId32'),
          getTypeDef('u32'),
        ],
      },
    });

    const event = events.toHistoricalEvent({ section: 'treasury', method: 'BondLotPurchased', data });

    expect(event).toEqual({
      section: 'treasury',
      method: 'BondLotPurchased',
      data: {
        programId: { type: 'Vault', value: { vaultId: 4 } },
        bondLotId: 9,
        accountId: registry.createType('AccountId32', accountId).toString(),
        bonds: 2,
      },
    });
    Object.defineProperty(data, 'names', { value: undefined });
    expect(() => events.toHistoricalEvent({ section: 'treasury', method: 'BondLotPurchased', data })).toThrow(
      events.AccountActivityCoverageError,
    );
  });

  it('normalizes Bitcoin Fission and Liquid IDs to native numbers', () => {
    const registry = getOfflineRegistry();
    const accountId = new Uint8Array(32).fill(7);
    const data = registry.createType<GenericEvent['data']>('(AccountId32,u64,u64,u64,u64,u128,u128)', [
      accountId,
      9,
      4,
      12,
      1_000,
      2_000,
      3_000,
    ]);
    Object.defineProperties(data, {
      names: {
        value: [
          'accountId',
          'fissionId',
          'liquidId',
          'utxoId',
          'satoshis',
          'microgonsAtTargetPerBtc',
          'liquidityPromised',
        ],
      },
      typeDef: {
        value: [
          getTypeDef('AccountId32'),
          getTypeDef('u64'),
          getTypeDef('u64'),
          getTypeDef('u64'),
          getTypeDef('u64'),
          getTypeDef('u128'),
          getTypeDef('u128'),
        ],
      },
    });

    const event = events.toHistoricalEvent({ section: 'bitcoinFissions', method: 'FissionCreated', data });

    expect(event?.data).toMatchObject({ fissionId: 9, liquidId: 4, utxoId: 12 });
  });
});
