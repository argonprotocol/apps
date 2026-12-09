import { describe, expect, expectTypeOf, it } from 'vitest';
import { getTypeDef } from '@polkadot/types-create';
import Path from 'node:path';
import Fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  getHistoricalEventFieldAlternatives,
  getHistoricalEventFields,
  historicalEventSpecSources,
  supportedHistoricalEventSpecs,
  toHistoricalEvent,
  type HistoricalEvent,
} from '@argonprotocol/runtime-client/events';
import { historicalEventChanges } from '@argonprotocol/runtime-client/events.generated';
import {
  hasSameRuntimeMetadata,
  readInstalledRuntimeSource,
  readRuntimeSource,
} from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import runtimeSources from '../../runtime-client/src/history/RuntimeSources.json' with { type: 'json' };
import rootPackage from '../../package.json' with { type: 'json' };
import { createHistoricalEventData } from './helpers/historicalEvents.ts';

type HistoricalBondCreated = Extract<HistoricalEvent, { section: 'bonds'; method: 'BondCreated' }>;
expectTypeOf<HistoricalBondCreated['data']['bondType']>().toMatchTypeOf<
  { readonly type: 'Mining' } | { readonly type: 'Bitcoin' }
>();
expectTypeOf<HistoricalBondCreated['data']['expiration']>().toMatchTypeOf<
  { readonly type: 'ArgonBlock'; readonly value: number } | { readonly type: 'BitcoinBlock'; readonly value: bigint }
>();

describe('HistoricalEventSpecs', () => {
  it('covers every registered runtime spec', async () => {
    const registeredSpecs = Object.keys(runtimeSources).map(Number);
    const latestRegisteredSpec = Math.max(...registeredSpecs);
    const latestSources = Object.entries(runtimeSources).find(([spec]) => Number(spec) === latestRegisteredSpec)![1];
    const resolution = rootPackage.resolutions['@argonprotocol/mainchain'];
    let localSpec: number | undefined;
    let localSource: string | undefined;
    let localPackage: string | undefined;
    if (resolution.startsWith('file:')) {
      localPackage = Path.resolve(import.meta.dirname, '../../', resolution.slice('file:'.length));
      const { specVersion } = JSON.parse(await Fs.readFile(Path.join(localPackage, 'runtime_version.json'), 'utf8'));
      const { version } = JSON.parse(await Fs.readFile(Path.join(localPackage, 'package.json'), 'utf8'));
      localSpec = specVersion;
      localSource = `@argonprotocol/mainchain@local:${version}`;
    }

    expect(supportedHistoricalEventSpecs).toEqual(
      [...new Set([...registeredSpecs, ...(localSpec === undefined ? [] : [localSpec])])].sort((a, b) => a - b),
    );
    if (localSpec !== undefined) expect(historicalEventSpecSources[localSpec]).toContain(localSource);
    expect(historicalEventSpecSources[100]).toBe('@argonprotocol/mainchain@0.0.25');
    expect(historicalEventSpecSources[124]).toBe('argonprotocol/mainchain@1fd3a9e9');
    expect(historicalEventSpecSources[149]).toBe('@argonprotocol/mainchain@1.4.2-dev.9a289267');
    expect(historicalEventSpecSources[152]).toBe('@argonprotocol/mainchain@1.4.6');
    expect(historicalEventSpecSources[157]).toBe('@argonprotocol/mainchain@1.4.11');
    expect(historicalEventSpecSources[158]).toBe('@argonprotocol/mainchain@1.4.12');
    expect(historicalEventSpecSources[160]).toBe('@argonprotocol/mainchain@1.5.2');
    expect(historicalEventSpecSources[latestRegisteredSpec]).toBe(
      [
        ...latestSources.map(source => `@argonprotocol/mainchain@${source}`),
        ...(localSpec === latestRegisteredSpec ? [localSource] : []),
      ].join(', '),
    );
    const packageRoot = Path.resolve(
      Path.dirname(fileURLToPath(import.meta.resolve('@argonprotocol/mainchain'))),
      '..',
    );
    const installed = await readInstalledRuntimeSource(packageRoot);
    const registered = localPackage
      ? [await readInstalledRuntimeSource(localPackage)]
      : await Promise.all(latestSources.map(source => readRuntimeSource(source)));
    expect(registered.some(source => hasSameRuntimeMetadata(source, installed))).toBe(true);
  });

  it('declares the spec 158 Bitcoin flexibility event', () => {
    expect(getHistoricalEventFields(158, 'bitcoinLocks', 'BitcoinLockFlexibleChanged')).toEqual([
      'utxoId',
      'vaultId',
      'isFlexible',
    ]);
  });

  it('preserves spec 160 resecuritization and declares the spec 161 guarantee replacement', () => {
    expect(getHistoricalEventFields(160, 'bitcoinLocks', 'BitcoinLockResecuritized')).toEqual([
      'lockId',
      'vaultId',
      'securitizationBasis',
      'accountId',
    ]);
    expect(getHistoricalEventFields(160, 'bitcoinLocks', 'BitcoinLockGuaranteeSet')).toBeUndefined();
    expect(getHistoricalEventFields(161, 'bitcoinLocks', 'BitcoinLockResecuritized')).toBeUndefined();
    expect(getHistoricalEventFields(161, 'bitcoinLocks', 'BitcoinLockGuaranteeSet')).toEqual([
      'lockId',
      'vaultId',
      'securitizationBasis',
      'accountId',
    ]);
  });

  it('removes the vault ratio and renames reserved coverage only in spec 161 events', () => {
    expect(getHistoricalEventFields(160, 'vaults', 'VaultCreated')).toContain('securitizationRatio');
    expect(getHistoricalEventFields(160, 'vaults', 'VaultModified')).toContain('securitizationRatio');
    expect(getHistoricalEventFields(160, 'vaults', 'SecuritizationReserved')).toContain(
      'securitizationCoverageMicrogons',
    );

    expect(getHistoricalEventFields(161, 'vaults', 'VaultCreated')).toEqual([
      'vaultId',
      'securitization',
      'operatorAccountId',
      'openedTick',
    ]);
    expect(getHistoricalEventFields(161, 'vaults', 'VaultModified')).toEqual([
      'vaultId',
      'securitization',
      'securitizationTarget',
    ]);
    expect(getHistoricalEventFields(161, 'vaults', 'SecuritizationReserved')).toEqual([
      'vaultId',
      'locker',
      'securitizationMicrogons',
      'feeRevenue',
      'didUseFeeCoupon',
    ]);
  });

  it('stores only changes from the preceding spec', () => {
    expect(
      historicalEventChanges.some(change => {
        return Number(change.spec) === 101 && change.section === 'balances' && change.method === 'BalanceSet';
      }),
    ).toBe(false);
    expect(
      historicalEventChanges.some(change => {
        return change.spec === 110 && change.section === 'bonds' && change.method === 'BondCreated' && !change.fields;
      }),
    ).toBe(true);
  });

  it('declares event fields from the early Bitcoin bond runtime', () => {
    expect(getHistoricalEventFields(109, 'bonds', 'BondCreated')).toEqual([
      'vaultId',
      'bondId',
      'bondType',
      'bondedAccountId',
      'utxoId',
      'amount',
      'expiration',
    ]);
    expect(getHistoricalEventFields(110, 'bonds', 'BondCreated')).toBeUndefined();
    expect(getHistoricalEventFields(110, 'bitcoinLocks', 'BitcoinLockCreated')).toEqual([
      'utxoId',
      'vaultId',
      'obligationId',
      'lockPrice',
      'accountId',
    ]);
  });

  it('preserves the unpublished spec 124 field names', () => {
    expect(getHistoricalEventFields(123, 'miningSlot', 'NewMiners')).toContain('cohortId');
    expect(getHistoricalEventFields(124, 'miningSlot', 'NewMiners')).toContain('cohortFrameId');
    expect(getHistoricalEventFields(125, 'miningSlot', 'NewMiners')).toContain('frameId');
  });

  it('declares the vault field changes at spec 147', () => {
    expect(getHistoricalEventFields(146, 'vaults', 'VaultModified')).toEqual([
      'vaultId',
      'securitization',
      'securitizationRatio',
    ]);
    expect(getHistoricalEventFields(147, 'vaults', 'VaultModified')).toEqual([
      'vaultId',
      'securitization',
      'securitizationTarget',
      'securitizationRatio',
    ]);
    expect(getHistoricalEventFields(146, 'vaults', 'FundsReleased')).toEqual(['vaultId', 'amount']);
    expect(getHistoricalEventFields(147, 'vaults', 'FundsReleased')).toEqual(['vaultId', 'securitization']);
  });

  it('keeps only event-level alternatives for packages that reused a spec version', () => {
    expect(historicalEventSpecSources[116]).toContain('@argonprotocol/mainchain@1.1.0-rc.1');

    expect(getHistoricalEventFieldAlternatives(116, 'vaults', 'VaultCreated').map(Object.keys)).toEqual([
      [
        'vaultId',
        'lockedBitcoinArgons',
        'bondedBitcoinArgons',
        'addedSecuritizationPercent',
        'operatorAccountId',
        'activationTick',
      ],
      ['vaultId', 'securitization', 'securitizationRatio', 'operatorAccountId', 'openedTick'],
    ]);

    expect(getHistoricalEventFields(148, 'bitcoinLocks', 'BitcoinSpentAfterRelease')).toBeDefined();
  });

  it('declares treasury bond events only after they exist', () => {
    expect(getHistoricalEventFields(150, 'treasury', 'BondLotPurchased')).toBeUndefined();
    expect(getHistoricalEventFields(151, 'treasury', 'BondLotPurchased')).toEqual([
      'vaultId',
      'bondLotId',
      'accountId',
      'bonds',
    ]);
    expect(getHistoricalEventFields(156, 'treasury', 'BondLotPurchased')).toEqual([
      'programId',
      'bondLotId',
      'accountId',
      'bonds',
    ]);
  });

  it('accepts live codec type changes when named metadata is complete', () => {
    const data = createHistoricalEventData(156, 'balances', 'Transfer', {
      from: new Uint8Array(32).fill(1),
      to: new Uint8Array(32).fill(2),
      amount: 1_000,
    });
    data.typeDef[2] = getTypeDef('u64');

    expect(toHistoricalEvent({ section: 'balances', method: 'Transfer', data })).toMatchObject({
      section: 'balances',
      method: 'Transfer',
      data: { amount: 1_000n },
    });
  });

  it('uses the newest declarations for future runtime specs', () => {
    expect(() => getHistoricalEventFields(99, 'vaults', 'VaultCreated')).toThrow('runtime spec 99');
    expect(getHistoricalEventFields(159, 'bitcoinLocks', 'BitcoinLockFlexibleChanged')).toEqual([
      'lockId',
      'vaultId',
      'isFlexible',
    ]);
  });
});
