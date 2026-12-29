import { describe, expect, it } from 'vitest';
import BigNumber from 'bignumber.js';
import { PriceIndex } from '@argonprotocol/mainchain';
import { BitcoinNetwork, getChildXpriv } from '@argonprotocol/bitcoin';
import { u8aToHex } from '@polkadot/util';

import { BitcoinLock } from '../src/BitcoinLock.ts';
import type { BlockWatch, RuntimeSystemEventRecord } from '../src/BlockWatch.ts';
import type { IBitcoinLockConfig } from '../src/BitcoinLock.ts';

describe('BitcoinLock current runtime state', () => {
  it('funds renewal fees from unreserved backing and rejects a paydown only if native redemption reaches it', () => {
    const keys = [7, 8, 9].map(value =>
      getChildXpriv(new Uint8Array(64).fill(value), "m/84'/0'/0'/0/0", BitcoinNetwork.Regtest),
    );
    const lock = new BitcoinLock({
      lockId: 1,
      p2wshScriptHashHex: '0x',
      vaultId: 1,
      securitizedSatoshis: 1_000_000n,
      microgonsAtTargetPerBtc: 2_000_000_000_000n,
      securitizationCoverageMicrogons: 20_000_000_000n,
      securitizationTick: 1,
      fundedSatoshis: 1_000_000n,
      fissionedSatoshis: 1_000_000n,
      fundingUtxos: [{ utxoRef: { txid: `0x${'11'.repeat(32)}`, vout: 0 }, satoshis: 1_000_000n }],
      ownerAccount: 'synthetic-owner',
      securityFees: 0n,
      couponFeesPaid: 0n,
      vaultPubkey: u8aToHex(keys[0].publicKey),
      vaultClaimPubkey: u8aToHex(keys[1].publicKey),
      ownerPubkey: u8aToHex(keys[2].publicKey),
      vaultXpubSources: { parentFingerprint: new Uint8Array(4), cosignHdIndex: 0, claimHdIndex: 1 },
      vaultClaimHeight: 1_000,
      openClaimHeight: 1_100,
      createdAtHeight: 1,
      securitizationHoldExpirationBitcoinHeight: null,
      isFlexible: false,
      fundHoldExtensionsByBitcoinExpirationHeight: {},
      createdAtArgonBlock: 1,
    });
    const priceIndex = new PriceIndex();
    priceIndex.btcUsdPrice = new BigNumber(2_000_000);
    priceIndex.argonUsdPrice = new BigNumber(1);
    priceIndex.argonUsdTargetPrice = new BigNumber(1);
    const repaymentRestrictions = {
      pendingRepaymentLiquidIds: new Set([7]),
      blockedRepaymentLiquidIds: new Set<number>(),
      blockedNewRepaymentLiquidIds: new Set<number>(),
      reservedFissionIds: new Set([1]),
      reservedFissionIdsByGatewayNonce: new Map([[91n, [1]]]),
    };
    const lockFissions = [
      { fissionId: 1, liquidId: 7, satoshis: 500_000n, microgonsAtTargetPerBtc: 1_000_000_000_000n },
      { fissionId: 2, liquidId: 8, satoshis: 500_000n, microgonsAtTargetPerBtc: 2_000_000_000_000n },
    ];
    const args = {
      lock,
      lockFissions,
      repaymentRestrictions,
      currentBitcoinHeight: 200,
      consts: { vaults: { bitcoinLockDurationBlocks: 2_000 }, bitcoinLocks: { lockReclamationBlocks: 100 } },
      minimumSatoshis: 100n,
      network: BitcoinNetwork.Regtest,
      feeRatePerSatVb: 1n,
      priceIndex,
      microgonsAtTargetPerBtc: 2_000_000_000_000n,
    };
    const quote = BitcoinLock.quoteRollover(args);
    expect(quote.bitcoinNetworkFee).toBe(181n);
    // All 181 satoshis come from the unreserved Fission's 20,000-microgon price cap.
    expect(quote.redemptionAmount).toBe(3_620_000n);
    repaymentRestrictions.reservedFissionIds.add(2);
    expect(() => BitcoinLock.quoteRollover(args)).toThrow('enough unreserved');

    // Deployed166 has no allocation index: native stops at the first consumed pending Liquid.
    repaymentRestrictions.reservedFissionIds.clear();
    repaymentRestrictions.blockedRepaymentLiquidIds.add(7);
    expect(() => BitcoinLock.quoteRollover(args)).toThrow('finish repaying');
    repaymentRestrictions.blockedRepaymentLiquidIds.clear();
    repaymentRestrictions.blockedRepaymentLiquidIds.add(8);
    expect(BitcoinLock.quoteRollover(args).redemptionAmount).toBe(1_810_000n);
    expect(() => BitcoinLock.quoteRollover({ ...args, repaymentRestrictions: undefined })).toThrow('Refresh');
    lock.fissionedSatoshis = 0n;
    expect(BitcoinLock.quoteRollover({ ...args, repaymentRestrictions: undefined }).redemptionAmount).toBe(0n);
  });

  it('matches native rounding when a near-target quote wins by one microgon', () => {
    // Numeric oracle inputs 1.007 / 1.06 produce this 18-decimal R. Native FixedU128
    // truncates R squared before the quadratic, making this quote cheaper than exact R=0.95.
    const observedR = new BigNumber('0.949999999999999879');
    expect(BitcoinLock.calculateRedemptionRate(observedR).toFixed(18)).toBe('0.949999999999999998');
    expect(BitcoinLock.getBestRedemptionRValue(new BigNumber('0.95'), observedR)).toEqual(observedR);
  });

  it.each([
    { ticksPerFrame: 1_440, tickDurationMillis: 60_000, cutoffHeight: 4_240 },
    { ticksPerFrame: 10, tickDurationMillis: 2_000, cutoffHeight: 9_960 },
  ])(
    'requires the entire hold and cosign window with $ticksPerFrame ticks per frame',
    ({ ticksPerFrame, tickDurationMillis, cutoffHeight }) => {
      const config: IBitcoinLockConfig = {
        ticksPerBitcoinBlock: 10n,
        ticksPerFrame,
        lockReleaseCosignDeadlineFrames: 10,
        securitizationHoldBlocks: 6,
        tickDurationMillis,
        bitcoinNetwork: { type: 'Bitcoin' },
      };
      // Mainnet needs 5,760 Bitcoin blocks; accelerated frames need 40. Equality is too late.
      const lock = { vaultClaimHeight: 10_000 };
      expect(
        BitcoinLock.hasRepaymentWindow({ lock, currentBitcoinHeight: cutoffHeight - 1, holdFrames: 30, config }),
      ).toBe(true);
      expect(BitcoinLock.hasRepaymentWindow({ lock, currentBitcoinHeight: cutoffHeight, holdFrames: 30, config })).toBe(
        false,
      );
      expect(BitcoinLock.hasRepaymentWindow({ lock, currentBitcoinHeight: 10_001, holdFrames: 30, config })).toBe(
        false,
      );
    },
  );

  it.each([
    [undefined, 11n],
    [60_000_000n, 37n],
  ] as const)('finds the minimum satoshis for coverage at price %s', (microgonsAtTargetPerBtc, expectedSatoshis) => {
    const priceIndex = new PriceIndex();
    priceIndex.btcUsdPrice = new BigNumber(200);
    priceIndex.argonUsdPrice = new BigNumber(0.95);
    priceIndex.argonUsdTargetPrice = new BigNumber(1);
    const satoshis = BitcoinLock.satoshisRequiredForRedemptionAmount(priceIndex, 20n, microgonsAtTargetPerBtc);

    // At the selected price: floor(37 * 0.6) * 0.95 rounds to 20; 36 satoshis yields 19.
    expect(satoshis).toBe(expectedSatoshis);
    expect(BitcoinLock.calculateLiquidityPromised({ priceIndex, satoshis, microgonsAtTargetPerBtc })).toBe(20n);
    expect(
      BitcoinLock.calculateLiquidityPromised({
        priceIndex,
        satoshis: satoshis - 1n,
        microgonsAtTargetPerBtc,
      }),
    ).toBeLessThan(20n);
    expect(BitcoinLock.satoshisRequiredForRedemptionAmount(priceIndex, 0n, microgonsAtTargetPerBtc)).toBe(0n);
  });

  it('uses native nearest fixed-point rounding before charging for additional guarantee coverage', () => {
    expect(
      BitcoinLock.calculateResecuritizationFee({
        vault: { terms: { bitcoinBaseFee: 0n, bitcoinAnnualPercentRate: new BigNumber(1) } },
        currentCoverageMicrogons: 0n,
        replacementCoverageMicrogons: 1_000_000_000_000_000_000n,
        createdAtBitcoinHeight: 0,
        vaultClaimBitcoinHeight: 52_560,
        currentBitcoinHeight: 52_559,
      }),
    ).toBe(19_025_875_190_259n);
  });

  it('walks the finalized cosign chain to find an earlier release', async () => {
    const releaseHeightsByBlock = {
      140: { cosignHeight: 130, previousCosignHeight: 120, releaseNumber: 3 },
      120: { cosignHeight: 120, previousCosignHeight: 110, releaseNumber: 2 },
      110: { cosignHeight: 110, previousCosignHeight: null, releaseNumber: 1 },
    } as const;
    const signatures = [new Uint8Array([1]), new Uint8Array([2])];
    const releaseOneEvent = {
      phase: { type: 'ApplyExtrinsic', value: 1 },
      topics: [],
      event: {
        section: 'bitcoinLocks',
        method: 'BitcoinUtxoCosigned',
        data: { lockId: 7, vaultId: 3, releaseNumber: 1, signatures },
      },
    } as unknown as RuntimeSystemEventRecord;
    const blockWatch = {
      getFinalizedApi: async () => ({
        query: {
          bitcoinLocks: { lockReleaseCosignHeightById: async () => releaseHeightsByBlock[140] },
        },
      }),
      getHeaderByBlockNumber: async (blockNumber: number) => ({ blockNumber, blockHash: `0x${blockNumber}` }),
      getApi: async ({ blockNumber }: { blockNumber: number }) => ({
        query: {
          bitcoinLocks: {
            lockReleaseCosignHeightById: async () =>
              releaseHeightsByBlock[blockNumber as keyof typeof releaseHeightsByBlock],
          },
        },
      }),
      getEvents: async ({ blockNumber }: { blockNumber: number }) => (blockNumber === 110 ? [releaseOneEvent] : []),
    } as unknown as BlockWatch;

    await expect(BitcoinLock.findVaultCosignatures(blockWatch, 7, 1)).resolves.toEqual({
      blockHeight: 110,
      signatures,
    });
  });
});
