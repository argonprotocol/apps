import Fs from 'node:fs';
import Path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readRuntimeQueries } from '../src/generation/queryDeclarations.ts';
import type { RuntimeTypeOverrides } from '../src/typeOverrides.ts';

const packageRoot = Path.resolve(Path.dirname(fileURLToPath(import.meta.resolve('@argonprotocol/mainchain'))), '..');
const querySource = Fs.readFileSync(Path.join(packageRoot, 'src/interfaces/augment-api-query.ts'), 'utf8');
const lookupSource = Fs.readFileSync(Path.join(packageRoot, 'src/interfaces/types-lookup.ts'), 'utf8');
const definitionSource = Fs.readFileSync(Path.join(packageRoot, 'src/interfaces/lookup.ts'), 'utf8');
const typeOverrides = JSON.parse(
  Fs.readFileSync(Path.resolve(import.meta.dirname, '../../runtime-type-overrides.json'), 'utf8'),
) as RuntimeTypeOverrides;

describe('native runtime query types', () => {
  it('erases real Bond and Bitcoin storage codecs into exact native values', () => {
    const queries = readRuntimeQueries(querySource, lookupSource, definitionSource);
    const bondLot = queries.treasury?.bondLotById?.result;
    const bitcoinLock = queries.bitcoinLocks?.locksById?.result;

    expect(bondLot).toContain('readonly bonds: number');
    expect(bondLot).toContain('readonly sharingPercent: BigNumber');
    expect(bondLot).toContain("{ readonly type: 'Vault'; readonly value:");
    expect(bondLot).toContain("{ readonly type: 'Argonot' }");
    expect(bitcoinLock).toContain('readonly fundHoldExtensions: Record<string, bigint>');
    expect(`${bondLot}${bitcoinLock}`).not.toMatch(/\bCompact<|\bOption<|\bStruct\b|\bEnum\b/);
  });

  it('uses metadata field names when codec declarations escape Struct methods', () => {
    const queries = readRuntimeQueries(querySource, lookupSource, definitionSource, typeOverrides);
    expect(queries.treasuryPositions.earningsIndexes.result).toContain('readonly values:');
    expect(queries.treasuryPositions.earningsIndexesAtFrameStart.result).toContain('readonly values:');
    expect(queries.treasuryPositions.earningsIndexes.result).not.toContain('values_');
  });

  it('scopes fixed-point repayment prices without changing Fission monetary fields', () => {
    const queries = readRuntimeQueries(querySource, lookupSource, definitionSource, typeOverrides);
    const repayment = queries.stabilizerBuys.liquidRepaysByAccountAndGatewayNonce.result;
    expect(repayment).toContain('readonly microgons: bigint');
    expect(repayment).toContain('readonly microgonsAtTargetPerBtc: BigNumber');
    expect(repayment).toContain('readonly purchaseRValue: BigNumber');
    expect(repayment).toContain('readonly rValueHighWater: BigNumber');
    expect(queries.bitcoinFissions.fissionByOwnerAndId.result).toContain('readonly microgonsAtTargetPerBtc: bigint');
    expect(queries.bitcoinFissions.rValueHighWaterByFrame.result).toContain('readonly rValue: BigNumber');
    expect(queries.stabilizerBuys.priceHistoryByTick.result).toContain('readonly microgonsAtTargetPerBtc: BigNumber');
  });

  it('preserves native option, vector, tuple, bytes, and account policies', () => {
    const queries = readRuntimeQueries(querySource, lookupSource, definitionSource);

    expect(queries.authorship?.author?.result).toBe('string | null');
    expect(queries.bitcoinLocks?.microgonPerBtcHistory?.result).toBe('readonly (readonly [bigint, bigint])[]');
    expect(queries.system?.extrinsicData?.result).toBe('Uint8Array');
    expect(queries.system?.blockHash?.result).toBe('string');
  });

  it('uses native numbers throughout the Bitcoin Fission query boundary', () => {
    const queries = readRuntimeQueries(querySource, lookupSource, definitionSource, typeOverrides);

    expect(queries.bitcoinFissions?.fissionByOwnerAndId).toMatchObject({
      args: ['string', 'number'],
      result: expect.stringContaining('readonly liquidId: number'),
    });
    expect(queries.bitcoinFissions?.fissionByOwnerAndId?.result).toContain('readonly lastRatchetPriceTick: number');
    expect(queries.bitcoinFissions?.fissionByOwnerAndId?.result).toContain('readonly cosignerGuarantee: {');
    expect(queries.bitcoinFissions?.fissionByOwnerAndId?.result).toContain('readonly guaranteedMicrogons: bigint');
    expect(queries.bitcoinFissions?.fissionIdsByLockId).toEqual({
      args: ['number'],
      result: 'readonly number[]',
    });
    expect(queries.bitcoinFissions?.nextFissionIdByOwner?.result).toBe('number');
  });

  it('exposes Bitcoin funding entries, guarantee ticks, and optional hold heights as native values', () => {
    const queries = readRuntimeQueries(querySource, lookupSource, definitionSource, typeOverrides);
    const bitcoinLock = queries.bitcoinLocks?.locksById?.result;

    expect(bitcoinLock).toContain(
      'readonly fundingUtxos: readonly (readonly [{ readonly txid: string; readonly outputIndex: number }, bigint])[]',
    );
    expect(bitcoinLock).toContain(
      'readonly basis: { readonly satoshis: bigint; readonly microgonsAtTargetPerBtc: bigint; readonly tick: number }',
    );
    expect(bitcoinLock).toContain('readonly guaranteedMicrogons: bigint');
    expect(bitcoinLock).toContain('readonly securitizationHoldExpirationBitcoinHeight: number | null');
  });
});
