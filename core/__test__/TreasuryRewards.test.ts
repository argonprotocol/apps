import BigNumber from 'bignumber.js';
import { getOfflineRegistry, PriceIndex, type ApiDecoration } from '@argonprotocol/mainchain';
import {
  getBundledMetadata,
  runtimeClient,
  toPlain,
  type CurrentRuntimeConstants,
  type CurrentRuntimeQueries,
  type RuntimeQueryResult,
} from '@argonprotocol/runtime-client';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateConstants } from '@polkadot/types/metadata/decorate';
import { describe, expect, it } from 'vitest';
import { TreasuryRewards } from '../src/TreasuryRewards.ts';
import { Vault } from '../src/Vault.ts';
import type { ArgonCurrentQueryClient } from '../src/MainchainClients.ts';

const registry = new TypeRegistry();
const metadata = new Metadata(registry, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-160'))![1]);
registry.setMetadata(metadata);
const constants = toPlain(
  decorateConstants(registry, metadata.asLatest, metadata.version).treasury,
) as CurrentRuntimeConstants['treasury'];
const currentRegistry = getOfflineRegistry();
const currentMetadata = new Metadata(currentRegistry, { metadata: { V16: currentRegistry.metadata } });
const currentConstants = toPlain(
  decorateConstants(currentRegistry, currentMetadata.asLatest, currentMetadata.version).treasury,
) as CurrentRuntimeConstants['treasury'];
const position = {
  operatorAccountId: '5SyntheticOperator',
  securitization: 1_000n,
  activatedSecuritization: 1_000n,
  bitcoinLockedMicrogons: 1_000n,
  activeBondMicrogons: 1_000n,
  argonotSecuritizationInMicrogons: 0n,
  upstreamParticipation: new BigNumber(1),
};
const capital = {
  frameId: 10,
  totalActiveBonds: 1_000n,
  quantities: { bonds: 1_000n, stakes: 0n, fissionLiquidity: 0n },
  targetSecuritization: 1_000n,
  totalSecuritization: 1_000n,
  vaultSecuritizationPositions: { 4: position },
} satisfies TreasuryRewards['capital'];

describe('Treasury rewards', () => {
  it.each([161, 162])(
    'reads frozen Argonot participation on runtime %s without reinterpreting old frames',
    async spec => {
      const chain = spec === 162 ? getOfflineRegistry() : new TypeRegistry();
      if (spec === 161) {
        chain.setMetadata(
          new Metadata(chain, Object.entries(getBundledMetadata()).find(([key]) => key.endsWith('-161'))![1]),
        );
      }
      const metadata = new Metadata(chain, { metadata: { V16: chain.metadata } });
      const owner = chain.createType('AccountId32', new Uint8Array(32).fill(7)).toString();
      let frozenFactor: number | undefined = 20;
      let frozenFrame = 10;
      let taperFrame: number | undefined;
      let cpi = 0n;
      const treasury = {
        currentFrameVaultCapital: async () =>
          chain.createType('Option<PalletTreasuryFrameVaultCapital>', {
            frameId: 10,
            totalActiveBonds: 10,
            targetSecuritization: 10_000_000,
            totalSecuritization: 10_000_000,
            vaultSecuritizationPositions: {
              4: {
                ...position,
                operatorAccountId: owner,
                upstreamParticipation: '1000000000000000000',
                securitization: 10_000_000,
                activatedSecuritization: 10_000_000,
                bitcoinLockedMicrogons: 10_000_000,
                activeBondMicrogons: 10_000_000,
              },
            },
          }),
        currentFrameVaultBitcoin: async () =>
          chain.createType('Option<PalletTreasuryFrameVaultBitcoin>', {
            frameId: 10,
            targetSecuritizedSatoshis: 100_000_000,
            totalNetworkSecuritizedSatoshis: 100_000_000,
            vaultSecuritizedSatoshis: { 4: 100_000_000 },
          }),
        ...(spec === 162
          ? {
              currentFrameArgonotParticipation: async () =>
                chain.createType(
                  'Option<PalletTreasuryFrameArgonotParticipation>',
                  frozenFactor === undefined ? null : { frameId: frozenFrame, factor: frozenFactor },
                ),
              // Configuration can already have changed; the locked frame remains authoritative.
              argonotParticipationFactor: async () => chain.createType('Percent', 100),
              currentFrameRewardTaperingPolicy: async () =>
                chain.createType(
                  'Option<PalletTreasuryFrameRewardTaperingPolicy>',
                  taperFrame === undefined
                    ? null
                    : {
                        frameId: taperFrame,
                        policy: {
                          vaultRevenue: {
                            targetDailyReturn: 4_920_998_589_597_458n,
                            excessRewardPayoutPercent: 50,
                            targetDailyReturnWithPriceBelowTarget: {
                              targetDailyReturn: 1_900_837_677_234_846n,
                              argonPriceDropForTarget: 10,
                            },
                          },
                        },
                      },
                ),
            }
          : {}),
      };
      const client = runtimeClient({
        registry: chain,
        consts: decorateConstants(chain, metadata.asLatest, metadata.version),
        query: {
          treasury,
          priceIndex: {
            historicArgonotAverageByFrame: async () => chain.createType('BTreeMap<u32,u128>', { 9: 1_000_000 }),
            historicArgonCPI: async () =>
              chain.createType('Vec<PalletPriceIndexCpiMeasurementBucket>', [
                { tickRange: [90, 99], totalCpi: 99n * 10n ** 18n, measurementsCount: 1 },
                { tickRange: [100, 109], totalCpi: 0n, measurementsCount: 1 },
                { tickRange: [110, 119], totalCpi: cpi, measurementsCount: 3 },
                { tickRange: [120, 129], totalCpi: 99n * 10n ** 18n, measurementsCount: 1 },
              ]),
          },
          miningSlot: { frameStartTicks: async () => chain.createType('BTreeMap<u32,u64>', { 10: 100, 11: 120 }) },
          system: { account: async () => chain.createType('FrameSystemAccountInfo', { data: { free: 100_000_000 } }) },
        },
      }) as unknown as ArgonCurrentQueryClient;
      const rewards = await TreasuryRewards.read(client);
      expect(rewards?.vaultRevenuePotential(4)?.actualEarnings).toBe(spec === 162 ? 41_800_000n : 51_000_000n);
      if (spec === 162) {
        frozenFactor = 100;
        expect((await TreasuryRewards.read(client))?.vaultRevenuePotential(4)?.actualEarnings).toBe(5_000_000n);
        frozenFrame = 9;
        expect((await TreasuryRewards.read(client))?.vaultRevenuePotential(4)?.actualEarnings).toBe(51_000_000n);
        frozenFactor = undefined;
        expect((await TreasuryRewards.read(client))?.vaultRevenuePotential(4)?.actualEarnings).toBe(51_000_000n);

        // The policy is frozen with its frame. Older or absent policies preserve untapered frames.
        taperFrame = 9;
        expect((await TreasuryRewards.read(client))?.vaultRevenuePotential(4)?.actualEarnings).toBe(51_000_000n);
        taperFrame = 10;
        const tapered = await TreasuryRewards.read(client);
        expect(tapered?.vaultRevenuePotential(4)?.actualEarnings).toBe(25_524_604n);
        expect(tapered?.vaultRevenuePotential(4, 10_000n)?.actualEarnings).toBe(5_100n);
        expect(tapered?.vaultRevenuePotential(4)?.capturedPercent).toBe(100);

        // Four reports (one at0, three totalling1) average CPI to0.25, market/target0.8.
        // Outside-frame buckets must not contribute; the low-price daily target pays19,008 +50% excess.
        cpi = 10n ** 18n;
        expect((await TreasuryRewards.read(client))?.vaultRevenuePotential(4)?.actualEarnings).toBe(25_509_504n);
        cpi = 210_526_315_789_473_684n;
        expect((await TreasuryRewards.read(client))?.vaultRevenuePotential(4)?.actualEarnings).toBe(25_517_054n);

        tapered!.capital.vaultSecuritizationPositions[4] = {
          ...tapered!.capital.vaultSecuritizationPositions[4],
          activatedSecuritization: 0n,
          bitcoinLockedMicrogons: 0n,
          activeBondMicrogons: 0n,
        };
        tapered!.bitcoin = {
          ...tapered!.bitcoin!,
          totalNetworkSecuritizedSatoshis: 0n,
          vaultSecuritizedSatoshis: { 4: 0n },
        };
        // Base pays10,000; filling Bitcoin pays49,209 +floor((95,670-49,209)/2)=72,439.
        expect(tapered?.vaultRevenuePotential(4, 200_000n)?.earningsIncreasePercent.bitcoin).toBeCloseTo(624.39, 8);
        expect(tapered?.vaultRevenuePotential(4, 100_000n)?.earningsIncreasePercent.bitcoin).toBeCloseTo(856.7, 8);

        tapered!.capital.vaultSecuritizationPositions[4] = {
          ...rewards!.capital.vaultSecuritizationPositions[4],
          argonotSecuritizationInMicrogons: 1_000_000n,
        };
        tapered!.bitcoin = rewards!.bitcoin;
        tapered!.argonotParticipation = { frameId: capital.frameId, factor: new BigNumber(0.2) };
        //11,000,000 committed capital raises the daily threshold to54,130.
        expect(tapered?.vaultRevenuePotential(4)?.actualEarnings).toBe(21_157_065n);
      }
    },
  );

  it.each([161, 162])('reads nominal upstream requirements and funded contributions on runtime %s', async spec => {
    const chain = spec === 162 ? getOfflineRegistry() : new TypeRegistry();
    const metadata = new Metadata(
      chain,
      spec === 162
        ? { metadata: { V16: chain.metadata } }
        : Object.entries(getBundledMetadata()).find(([key]) => key.endsWith(`-${spec}`))![1],
    );
    chain.setMetadata(metadata);
    const consts = decorateConstants(chain, metadata.asLatest, metadata.version);
    let upstream = {
      vaultId: 4,
      bitcoinSecuritization: 1_000_000_000n,
      bitcoinAllocatedSecuritization: 2_000_000_000n,
      bondPrincipal: 8_000_000_000n,
    };
    let vault = {
      securitization: 20_000_000_000n,
      securitizationLocked: 0n,
      flexibleSecuritizationLocked: 0n,
      isClosed: false,
      openedTick: 0,
    };
    let regularBonds = 0;
    let factor = 5;
    let hasUpstream = true;
    let hasUpstreamRelationship = true;
    let upstreamVaultId: number | null = 4;
    const owner = chain.createType('AccountId32', new Uint8Array(32).fill(1)).toString();
    const upstreamOwner = chain.createType('AccountId32', new Uint8Array(32).fill(2)).toString();
    const vaultAccount = chain.createType('AccountId32', new Uint8Array(32).fill(0x11)).toString();
    const rawClient = {
      consts,
      queryMulti: async (calls: Parameters<ApiDecoration<'promise'>['queryMulti']>[0]) =>
        Promise.all(calls.map(call => (Array.isArray(call) ? call[0](...call.slice(1)) : call()))),
      query: {
        operationalAccounts: {
          operationalAccountBySubAccount: async () => chain.createType('Option<AccountId32>', owner),
          operationalAccounts: async (accountId: string) =>
            chain.createType(
              'Option<PalletOperationalAccountsOperationalAccount>',
              hasUpstreamRelationship
                ? {
                    upstreamAccount: accountId === owner ? upstreamOwner : null,
                    vaultAccount: new Uint8Array(32).fill(accountId === owner ? 0x11 : 0x22),
                  }
                : null,
            ),
        },
        treasuryPositions: {
          positionsByAccount: async () =>
            chain.createType('Option<PalletTreasuryPositionsPosition>', { upstream: hasUpstream ? upstream : null }),
        },
        treasury: {
          upstreamParticipationFactor: async () => chain.createType('Percent', factor),
          bondLotsByVault: async () => chain.createType('PalletTreasuryVaultBondState', { regularBonds }),
        },
        vaults: {
          vaultsById: async () => chain.createType('Option<ArgonPrimitivesVault>', vault),
          vaultIdByOperator: async () => chain.createType('Option<u32>', upstreamVaultId),
        },
        ticks: {
          currentTick: async () => chain.createType('u64', 100),
          genesisTicker: async () => chain.createType('ArgonPrimitivesTickTicker', { tickDurationMillis: 1000 }),
        },
        bitcoinUtxos: {
          confirmedBitcoinBlockTip: async () =>
            chain.createType('Option<ArgonPrimitivesBitcoinBitcoinBlock>', { blockHeight: 1000 }),
        },
      },
    };
    const client = runtimeClient(rawClient) as unknown as ArgonCurrentQueryClient;

    // Surplus bonds cannot fill a missing Bitcoin contribution.
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 5_000_000_000n,
      bitcoinMicrogons: 1_000_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 6_000_000_000n,
    });

    // Surplus Bitcoin cannot compensate for missing bonds either.
    upstream = { ...upstream, bitcoinSecuritization: 8_000_000_000n, bondPrincipal: 1_000_000_000n };
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 1_000_000_000n,
      bitcoinMicrogons: 5_000_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 6_000_000_000n,
    });

    // An allocation of the full Bitcoin target earns no funded credit.
    upstream = {
      ...upstream,
      bitcoinSecuritization: 0n,
      bitcoinAllocatedSecuritization: 5_000_000_000n,
      bondPrincipal: 0n,
    };
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 0n,
      bitcoinMicrogons: 0n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 0n,
    });

    // Exhausted capacity does not reduce either nominal target.
    vault = {
      securitization: 10_000_000_000n,
      securitizationLocked: 10_000_000_000n,
      flexibleSecuritizationLocked: 0n,
      isClosed: false,
      openedTick: 0,
    };
    regularBonds = 10_000;
    upstream = {
      ...upstream,
      bitcoinSecuritization: 1_000_000_000n,
      bitcoinAllocatedSecuritization: 2_000_000_000n,
      bondPrincipal: 500_000_000n,
    };
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 500_000_000n,
      bitcoinMicrogons: 1_000_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 1_500_000_000n,
    });
    // Space below the purchase minimum does not reduce the obligation.
    regularBonds = 9_999;
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 500_000_000n,
      bitcoinMicrogons: 1_000_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 1_500_000_000n,
    });
    // Flexible admission space cannot change nominal requirements.
    vault.flexibleSecuritizationLocked = 8_000_000_000n;
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 500_000_000n,
      bitcoinMicrogons: 1_000_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 1_500_000_000n,
    });
    vault.flexibleSecuritizationLocked = 0n;
    upstream = { ...upstream, bitcoinSecuritization: 2_000_000_000n };
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 500_000_000n,
      bitcoinMicrogons: 2_000_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 2_500_000_000n,
    });

    // Both assets funded halfway leave half of the nominal requirement unmet.
    upstream = {
      vaultId: 4,
      bitcoinSecuritization: 2_500_000_000n,
      bitcoinAllocatedSecuritization: 2_500_000_000n,
      bondPrincipal: 2_500_000_000n,
    };
    regularBonds = 10_000;
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 2_500_000_000n,
      bitcoinMicrogons: 2_500_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 5_000_000_000n,
    });

    // Closed and not-yet-active vaults do not grant an exemption.
    vault.isClosed = true;
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 2_500_000_000n,
      bitcoinMicrogons: 2_500_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 5_000_000_000n,
    });
    vault.isClosed = false;
    vault.openedTick = 101;
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 2_500_000_000n,
      bitcoinMicrogons: 2_500_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 5_000_000_000n,
    });
    vault.openedTick = 0;
    factor = 0;
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 2_500_000_000n,
      bitcoinMicrogons: 2_500_000_000n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 0n,
      contributedMicrogons: 5_000_000_000n,
    });
    factor = 5;

    // A zero target excludes that asset from required and contributed amounts.
    for (const [bitcoinTarget, bondTarget] of [
      [0n, 5_000_000_000n],
      [5_000_000_000n, 0n],
      [0n, 0n],
    ]) {
      const zeroTargetClient = runtimeClient({
        ...rawClient,
        consts: {
          ...consts,
          treasury: {
            ...consts.treasury,
            upstreamBitcoinTarget: chain.createType('u128', bitcoinTarget),
            upstreamBondTarget: chain.createType('u128', bondTarget),
          },
        },
      }) as unknown as ArgonCurrentQueryClient;
      expect(await TreasuryRewards.readUpstreamContribution(zeroTargetClient, vaultAccount)).toEqual({
        vaultId: 4,
        bondTargetMicrogons: bondTarget,
        bitcoinTargetMicrogons: bitcoinTarget,
        bondMicrogons: bondTarget === 0n ? 0n : 2_500_000_000n,
        bitcoinMicrogons: bitcoinTarget === 0n ? 0n : 2_500_000_000n,
        targetMicrogons: bitcoinTarget + bondTarget,
        requiredMicrogons: bitcoinTarget + bondTarget,
        contributedMicrogons: bitcoinTarget + bondTarget === 0n ? 0n : 2_500_000_000n,
      });
    }

    hasUpstream = false;
    vault = {
      securitization: 20_000_000_000n,
      securitizationLocked: 0n,
      flexibleSecuritizationLocked: 0n,
      isClosed: false,
      openedTick: 0,
    };
    regularBonds = 0;
    // Registration can precede the upstream vault; its maintained subset binds only on a first contribution.
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 0n,
      bitcoinMicrogons: 0n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 0n,
    });
    hasUpstream = true;
    upstream = { ...upstream, vaultId: 99 };
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: 4,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 0n,
      bitcoinMicrogons: 0n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 10_000_000_000n,
      contributedMicrogons: 0n,
    });
    upstreamVaultId = null;
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: undefined,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 0n,
      bitcoinMicrogons: 0n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 0n,
      contributedMicrogons: 0n,
    });
    upstreamVaultId = 4;
    hasUpstreamRelationship = false;
    expect(await TreasuryRewards.readUpstreamContribution(client, vaultAccount)).toEqual({
      vaultId: undefined,
      bondTargetMicrogons: 5_000_000_000n,
      bitcoinTargetMicrogons: 5_000_000_000n,
      bondMicrogons: 0n,
      bitcoinMicrogons: 0n,
      targetMicrogons: 10_000_000_000n,
      requiredMicrogons: 0n,
      contributedMicrogons: 0n,
    });
  });

  it.each([
    { covered: 0n, locked: 0n, bonds: 10_000_000n, earnings: 8_165_000n },
    { covered: 100_000_000n, locked: 10_000_000n, bonds: 0n, earnings: 47_835_000n },
    { covered: 100_000_000n, locked: 15_000_000n, bonds: 0n, earnings: 43_551_500n },
    { covered: 100_000_000n, locked: 30_000_000n, bonds: 10_000_000n, earnings: 42_433_000n },
  ])(
    'pays frozen coverage $covered, market value $locked and bonds $bonds independently',
    ({ covered, locked, bonds, earnings }) => {
      // Native treasury payout cases: bonds earn without Bitcoin, and excess Bitcoin
      // reduces only its own tier, with the reduction capped at 20%.
      const rewards = new TreasuryRewards({
        capital: {
          ...capital,
          totalActiveBonds: bonds / 1_000_000n,
          targetSecuritization: 10_000_000n,
          totalSecuritization: 10_000_000n,
          vaultSecuritizationPositions: {
            4: {
              ...position,
              securitization: 10_000_000n,
              activatedSecuritization: covered > 0n ? 10_000_000n : 0n,
              bitcoinLockedMicrogons: locked,
              activeBondMicrogons: bonds,
            },
          },
        },
        bitcoin: {
          frameId: capital.frameId,
          totalNetworkSecuritizedSatoshis: covered,
          targetSecuritizedSatoshis: 100_000_000n,
          vaultSecuritizedSatoshis: { 4: covered },
        },
        constants: currentConstants,
        argonotParticipation: { frameId: capital.frameId, factor: new BigNumber(0) },
        fullBidPool: 100_000_000n,
      });
      expect(rewards.vaultRevenuePotential(4)).toMatchObject({
        actualEarnings: earnings,
        maximumEarnings: 51_000_000n,
      });
      expect(rewards.vaultRevenuePotential(4)?.capturedPercent).toBeCloseTo(Number(earnings) / 510_000, 10);
      expect(rewards.vaultRevenuePotential(4, 0n)?.capturedPercent).toBe(
        rewards.vaultRevenuePotential(4)?.capturedPercent,
      );

      // Bounded-out vaults remain in the network denominator.
      rewards.bitcoin = { ...rewards.bitcoin!, totalNetworkSecuritizedSatoshis: 200_000_000n };
      if (covered > 0n) {
        const bondAndSecuritization = bonds > 0n ? 8_165_000n : 5_000_000n;
        expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(
          (earnings - bondAndSecuritization) / 2n + bondAndSecuritization,
        );
      }

      // No frozen market price means no Bitcoin tier, even with covered Bitcoin.
      rewards.bitcoin = { ...rewards.bitcoin, targetSecuritizedSatoshis: null };
      expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(bonds > 0n ? 8_165_000n : 5_000_000n);
    },
  );

  it('estimates each asset independently with its added network share and no bid-pool dependency', () => {
    const rewards = new TreasuryRewards({
      capital: {
        frameId: 10,
        totalActiveBonds: 100n,
        quantities: { bonds: 100n, stakes: 0n, fissionLiquidity: 0n },
        targetSecuritization: 100_000_000n,
        totalSecuritization: 100_000_000n,
        vaultSecuritizationPositions: {
          4: {
            ...position,
            securitization: 10_000_000n,
            activatedSecuritization: 5_000_000n,
            bitcoinLockedMicrogons: 5_000_000n,
            activeBondMicrogons: 5_000_000n,
            upstreamParticipation: new BigNumber(0.95),
          },
        },
      },
      bitcoin: {
        frameId: 10,
        targetSecuritizedSatoshis: 100_000_000n,
        totalNetworkSecuritizedSatoshis: 100_000_000n,
        vaultSecuritizedSatoshis: { 4: 5_000_000n },
      },
      constants: currentConstants,
      argonotParticipation: { frameId: capital.frameId, factor: new BigNumber(0) },
      fullBidPool: 100_000_000n,
    });
    const snapshot = structuredClone({ capital: rewards.capital, bitcoin: rewards.bitcoin });
    const projection = rewards.vaultRevenuePotential(4)!;
    // Mainchain's 5% base, 42.835% Bitcoin and 3.165% bond tiers yield 2.685 ARGN.
    // Filling either 5/100 share makes that tier 10/105; the other tier stays 5/100.
    expect(projection.actualEarnings).toBe(2_685_000n);
    expect(projection.earningsIncreasePercent.upstream).toBeCloseTo(4.283054003724395, 8);
    expect(projection.earningsIncreasePercent.argonots).toBe(0);
    expect(projection.earningsIncreasePercent.bonds).toBeCloseTo(5.065908486299548, 8);
    expect(projection.earningsIncreasePercent.bitcoin).toBeCloseTo(68.56182938724838, 8);
    expect(rewards.vaultRevenuePotential(4, 0n)?.earningsIncreasePercent).toEqual(projection.earningsIncreasePercent);
    expect(rewards.vaultRevenuePotential(4, 1n)?.earningsIncreasePercent).toEqual(projection.earningsIncreasePercent);
    expect(structuredClone({ capital: rewards.capital, bitcoin: rewards.bitcoin })).toEqual(snapshot);

    rewards.capital.vaultSecuritizationPositions[4] = {
      ...rewards.capital.vaultSecuritizationPositions[4],
      activatedSecuritization: 10_000_000n,
      bitcoinLockedMicrogons: 20_000_000n,
      activeBondMicrogons: 10_000_000n,
      upstreamParticipation: new BigNumber(1),
    };
    rewards.bitcoin = { ...rewards.bitcoin!, vaultSecuritizedSatoshis: { 4: 10_000_000n } };
    // Already-covered Bitcoin can become liquid without adding vault rewards, and
    // filling an asset cannot silently remove an existing excess-Bitcoin reduction.
    expect(rewards.vaultRevenuePotential(4)?.earningsIncreasePercent).toEqual({
      upstream: 0,
      argonots: 0,
      bonds: 0,
      bitcoin: 0,
    });
    rewards.capital.vaultSecuritizationPositions[4] = {
      ...rewards.capital.vaultSecuritizationPositions[4],
      securitization: 10_000_001n,
    };
    // A one-microgon remainder cannot admit another whole bond.
    expect(rewards.vaultRevenuePotential(4)?.earningsIncreasePercent.bonds).toBe(0);
    rewards.bitcoin = { ...rewards.bitcoin, targetSecuritizedSatoshis: null };
    expect(rewards.vaultRevenuePotential(4)?.earningsIncreasePercent.bitcoin).toBeUndefined();
    rewards.bitcoin = { ...rewards.bitcoin, targetSecuritizedSatoshis: 0n };
    rewards.capital = { ...rewards.capital, targetSecuritization: 0n };
    expect(rewards.vaultRevenuePotential(4)?.earningsIncreasePercent.bitcoin).toBeUndefined();
    rewards.capital.vaultSecuritizationPositions[4] = {
      ...rewards.capital.vaultSecuritizationPositions[4],
      securitization: 0n,
    };
    expect(rewards.vaultRevenuePotential(4)?.earningsIncreasePercent).toEqual({
      upstream: undefined,
      argonots: undefined,
      bonds: undefined,
      bitcoin: undefined,
    });
  });

  it('projects the actual Liquid addition from current balances without changing frozen frame rewards', () => {
    const rewards = new TreasuryRewards({
      capital: {
        frameId: 10,
        totalActiveBonds: 100n,
        quantities: { bonds: 100n, stakes: 0n, fissionLiquidity: 0n },
        targetSecuritization: 100_000_000n,
        totalSecuritization: 100_000_000n,
        vaultSecuritizationPositions: {
          4: { ...position, securitization: 10_000_000n, activeBondMicrogons: 10_000_000n },
        },
      },
      bitcoin: {
        frameId: 10,
        targetSecuritizedSatoshis: 100_000_000n,
        totalNetworkSecuritizedSatoshis: 100_000_000n,
        vaultSecuritizedSatoshis: { 4: 10_000_000n },
      },
      constants: { ...currentConstants, argonotSecuritizationMultiplier: 0 },
      fullBidPool: 100_000_000n,
    });
    const vault = new Vault(
      4,
      toPlain(
        currentRegistry.createType('ArgonPrimitivesVault', {
          securitization: 20_000_000n,
          totalSatoshis: 10_000_000n,
          securitizedSatoshis: 10_000_000n,
        }),
      ) as NonNullable<RuntimeQueryResult<CurrentRuntimeQueries['vaults']['vaultsById']>>,
      60_000,
    );
    const priceIndex: PriceIndex = Object.assign(new PriceIndex(), {
      btcUsdPrice: new BigNumber(100),
      argonUsdPrice: new BigNumber(1),
      argonUsdTargetPrice: new BigNumber(1),
    });
    const frozen = structuredClone({ capital: rewards.capital, bitcoin: rewards.bitcoin });
    const frozenEarnings = rewards.vaultRevenuePotential(4);
    expect(frozenEarnings?.earningsIncreasePercent.bitcoin).toBe(0);

    // Capital doubled after the frame froze. Adding 5 ARGN of Liquids at $100/BTC
    // adds 0.05 BTC, taking the Bitcoin share from 10/100 to 15/105, not to 20/110.
    const request = { vault, priceIndex, additionalMicrogons: 5_000_000n };
    const beforeRate = 0.05 * (20 / 110) + 0.42835 * (10 / 100) + 0.03165 * (10 / 100);
    const halfFundedRate = 0.05 * (20 / 110) + 0.42835 * (15 / 105) + 0.03165 * (10 / 100);
    const fullyFundedRate = 0.05 * (20 / 110) + 0.42835 * (20 / 110) + 0.03165 * (10 / 100);
    expect(rewards.bitcoinFundingIncreasePercent(request)).toBeCloseTo((halfFundedRate / beforeRate - 1) * 100, 8);
    expect(rewards.bitcoinFundingIncreasePercent({ ...request, additionalMicrogons: 10_000_000n })).toBeCloseTo(
      (fullyFundedRate / beforeRate - 1) * 100,
      8,
    );

    // Once half is secured, rebase both vault and network balances before projecting the rest.
    vault.totalSatoshis = 15_000_000n;
    vault.securitizedSatoshis = 15_000_000n;
    expect(rewards.bitcoinFundingIncreasePercent(request)).toBeCloseTo((fullyFundedRate / halfFundedRate - 1) * 100, 8);
    expect(rewards.bitcoinFundingIncreasePercent({ ...request, additionalMicrogons: 0n })).toBe(0);
    vault.totalSatoshis = 10_000_000n;
    vault.securitizedSatoshis = 10_000_000n;

    // The displayed Liquid amount is at target, while reward valuations use the market price.
    priceIndex.argonUsdTargetPrice = new BigNumber(2);
    expect(rewards.bitcoinFundingIncreasePercent(request)).toBeCloseTo((fullyFundedRate / beforeRate - 1) * 100, 8);
    priceIndex.argonUsdTargetPrice = new BigNumber(1);

    // Extra locked Bitcoin retains, and can increase, its excess-Bitcoin reward reduction.
    vault.totalSatoshis = 30_000_000n;
    const excessBefore = 0.05 * (20 / 110) + 0.42835 * (10 / 100) * 0.9 + 0.03165 * (10 / 100);
    const excessAfter = 0.05 * (20 / 110) + 0.42835 * (15 / 105) * 0.85 + 0.03165 * (10 / 100);
    expect(rewards.bitcoinFundingIncreasePercent(request)).toBeCloseTo((excessAfter / excessBefore - 1) * 100, 8);
    vault.totalSatoshis = 10_000_000n;

    // A fully capped payout can legitimately have no increase despite a larger Bitcoin share.
    rewards.taperingPolicy = toPlain(
      currentRegistry.createType('PalletTreasuryFrameRewardTaperingPolicy', {
        frameId: 10,
        policy: { vaultRevenue: { targetDailyReturn: 60_000_000_000_000_000n, excessRewardPayoutPercent: 0 } },
      }),
    ) as NonNullable<TreasuryRewards['taperingPolicy']>;
    expect(rewards.bitcoinFundingIncreasePercent(request)).toBe(0);
    expect(rewards.bitcoinFundingIncreasePercent({ ...request, fullBidPool: 0n })).toBeUndefined();
    rewards.taperingPolicy = undefined;

    expect(structuredClone({ capital: rewards.capital, bitcoin: rewards.bitcoin })).toEqual(frozen);
    expect(rewards.vaultRevenuePotential(4)).toEqual(frozenEarnings);
    priceIndex.argonUsdPrice = undefined;
    expect(rewards.bitcoinFundingIncreasePercent(request)).toBeUndefined();
  });

  it('weights ARGNOT participation linearly without reducing the securitization floor', () => {
    const rewards = new TreasuryRewards({
      capital: {
        frameId: 10,
        totalActiveBonds: 10n,
        quantities: { bonds: 10n, stakes: 0n, fissionLiquidity: 0n },
        targetSecuritization: 10_000_000n,
        totalSecuritization: 10_000_000n,
        vaultSecuritizationPositions: {
          4: {
            ...position,
            securitization: 10_000_000n,
            activatedSecuritization: 10_000_000n,
            bitcoinLockedMicrogons: 10_000_000n,
            activeBondMicrogons: 10_000_000n,
          },
        },
      },
      bitcoin: {
        frameId: 10,
        targetSecuritizedSatoshis: 100_000_000n,
        totalNetworkSecuritizedSatoshis: 100_000_000n,
        vaultSecuritizedSatoshis: { 4: 100_000_000n },
      },
      constants: currentConstants,
      argonotParticipation: { frameId: capital.frameId, factor: new BigNumber(0.2) },
      averageMicrogonsPerArgonot: 2_000_000n,
      fullBidPool: 0n,
    });
    // Filling backing recovers the withheld 20% of the 46% variable allocation.
    expect(rewards.vaultRevenuePotential(4)?.earningsIncreasePercent.argonots).toBeCloseTo(
      ((51 - 41.8) / 41.8) * 100,
      8,
    );
    const vault = new Vault(
      4,
      toPlain(registry.createType('ArgonPrimitivesVault', { securitization: 10_000_000n })) as NonNullable<
        RuntimeQueryResult<CurrentRuntimeQueries['vaults']['vaultsById']>
      >,
      60_000,
    );
    const argonotSecuritization = { heldMicronots: 0n, committedMicronots: 0n, encumberedMicronots: 0n };
    const frozenProjection = rewards.vaultRevenuePotential(4);
    const empty = rewards.argonotFundingPotential({ vault, argonotSecuritization })!;
    expect(empty.additionalMicronots).toBe(10_000_000n);
    expect(empty.earningsIncreasePercent).toBeCloseTo(((51 - 41.8) / 41.8) * 100, 8);
    const frameCapital = rewards.capital;
    rewards.capital = { ...frameCapital, vaultSecuritizationPositions: {} };
    expect(rewards.argonotFundingPotential({ vault, argonotSecuritization })).toMatchObject({
      additionalMicronots: 10_000_000n,
      earningsIncreasePercent: undefined,
    });
    rewards.capital = frameCapital;

    argonotSecuritization.heldMicronots = 7_500_000n;
    const partial = rewards.argonotFundingPotential({ vault, argonotSecuritization })!;
    expect(partial.additionalMicronots).toBe(2_500_000n);
    expect(partial.earningsIncreasePercent).toBeCloseTo(((51 - 48.7) / 48.7) * 100, 8);
    argonotSecuritization.heldMicronots = 10_000_000n;
    expect(rewards.argonotFundingPotential({ vault, argonotSecuritization })).toMatchObject({
      additionalMicronots: 0n,
      earningsIncreasePercent: 0,
    });
    expect(rewards.vaultRevenuePotential(4)).toEqual(frozenProjection);
    expect(rewards.capital.vaultSecuritizationPositions[4].argonotSecuritizationInMicrogons).toBe(0n);

    // A payout cap depends on the current backing capital as well as participation.
    rewards.taperingPolicy = toPlain(
      currentRegistry.createType('PalletTreasuryFrameRewardTaperingPolicy', {
        frameId: capital.frameId,
        policy: { vaultRevenue: { targetDailyReturn: 10_000_000_000_000_000n, excessRewardPayoutPercent: 0 } },
      }),
    ) as NonNullable<TreasuryRewards['taperingPolicy']>;
    argonotSecuritization.heldMicronots = 7_500_000n;
    expect(
      rewards.argonotFundingPotential({ vault, argonotSecuritization, fullBidPool: 100_000_000n })
        ?.earningsIncreasePercent,
    ).toBe(20);
    expect(rewards.argonotFundingPotential({ vault, argonotSecuritization })?.earningsIncreasePercent).toBeUndefined();
    rewards.taperingPolicy = undefined;
    rewards.averageMicrogonsPerArgonot = undefined;
    expect(rewards.argonotFundingPotential({ vault, argonotSecuritization })).toBeUndefined();

    rewards.capital.vaultSecuritizationPositions[4] = {
      ...rewards.capital.vaultSecuritizationPositions[4],
      argonotSecuritizationInMicrogons: 20_000_000n,
    };
    expect(rewards.vaultRevenuePotential(4)?.earningsIncreasePercent.argonots).toBe(0);
    expect(rewards.vaultRevenuePotential(99)).toBeUndefined();
  });

  it('matches native checked division and saturated ceiling for the ARGNOT target', () => {
    const rewards = new TreasuryRewards({
      capital,
      constants: { ...constants, argonotSecuritizationMultiplier: 2 },
      fullBidPool: 100_000n,
      averageMicrogonsPerArgonot: 2_000_000n,
    });
    expect(rewards.argonotSecuritizationTarget(2_400_000_000n)).toBe(2_400_000_000n);
    rewards.averageMicrogonsPerArgonot = 3_000_000n;
    expect(rewards.argonotSecuritizationTarget(10_000_000n)).toBe(6_666_667n);

    // Reference results from sp-arithmetic 28.0.1, used by the pinned runtime.
    rewards.averageMicrogonsPerArgonot = 1_000_000n;
    expect(rewards.argonotSecuritizationTarget(10n ** 21n)).toBe(340_282_366_920_938_463_463n);
    rewards.averageMicrogonsPerArgonot = 1n;
    expect(rewards.argonotSecuritizationTarget(10n ** 21n)).toBe(0n);
    rewards.constants = { ...constants, argonotSecuritizationMultiplier: 1 };
    rewards.averageMicrogonsPerArgonot = 1_999_999_999_999_999_999n;
    expect(rewards.argonotSecuritizationTarget(2_000_000_000_000n)).toBe(1n);

    rewards.averageMicrogonsPerArgonot = undefined;
    expect(rewards.argonotSecuritizationTarget(10n)).toBeUndefined();
    expect(rewards.argonotSecuritizationTarget(0n)).toBe(0n);
    rewards.constants = constants;
    expect(rewards.argonotSecuritizationTarget(10n)).toBe(0n);
  });

  it('settles pre-Bitcoin frames at their original floor with current runtime constants', () => {
    const rewards = new TreasuryRewards({
      capital,
      constants: currentConstants,
      argonotParticipation: { frameId: capital.frameId, factor: new BigNumber(0) },
      fullBidPool: 100_000n,
    });
    expect(rewards.vaultRevenuePotential(4)).toMatchObject({
      actualEarnings: 51_000n,
      maximumEarnings: 51_000n,
      capturedPercent: 100,
    });
    rewards.capital = { ...capital, vaultSecuritizationPositions: { 4: { ...position, activatedSecuritization: 0n } } };
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(1_000n);
    // At the runtime's 5% factor, raw upstream scores of zero and half freeze as 0.95 and 0.975.
    rewards.capital = {
      ...capital,
      vaultSecuritizationPositions: { 4: { ...position, upstreamParticipation: new BigNumber(0.95) } },
    };
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(48_500n);
    rewards.capital.vaultSecuritizationPositions[4] = { ...position, upstreamParticipation: new BigNumber(0.975) };
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(49_750n);
    rewards.capital = {
      ...capital,
      vaultSecuritizationPositions: { 4: { ...position, upstreamParticipation: new BigNumber(0.5) } },
    };
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(26_000n);
    rewards.capital.vaultSecuritizationPositions[4] = {
      ...position,
      activatedSecuritization: 500n,
      upstreamParticipation: new BigNumber(0.5),
    };
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(13_500n);
    rewards.capital = { ...capital, targetSecuritization: 3_000n };
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(16_999n);
  });

  it('applies the frozen daily taper, excludes disabled Argonot backing, and adjusts its target below the price target', () => {
    const policy = toPlain(
      currentRegistry.createType('PalletTreasuryFrameRewardTaperingPolicy', {
        frameId: 10,
        policy: {
          vaultRevenue: {
            targetDailyReturn: 1_000_000_000_000_000n,
            excessRewardPayoutPercent: 10,
            targetDailyReturnWithPriceBelowTarget: {
              targetDailyReturn: 100_000_000_000_000n,
              argonPriceDropForTarget: 10,
            },
          },
        },
      }),
    ) as NonNullable<
      import('@argonprotocol/runtime-client').LiveQueryRecord<'treasury', 'currentFrameRewardTaperingPolicy'>
    >;
    const rewards = new TreasuryRewards({
      capital: {
        ...capital,
        totalActiveBonds: 1_000n,
        quantities: { bonds: 1_000n, stakes: 0n, fissionLiquidity: 0n },
        totalSecuritization: 1_000_000_000n,
        targetSecuritization: 1_000_000_000n,
        vaultSecuritizationPositions: {
          4: {
            ...position,
            securitization: 1_000_000_000n,
            bitcoinLockedMicrogons: 1_000_000_000n,
            activeBondMicrogons: 1_000_000_000n,
            argonotSecuritizationInMicrogons: 2_000_000_000n,
          },
        },
      },
      bitcoin: {
        frameId: 10,
        totalNetworkSecuritizedSatoshis: 100_000_000n,
        targetSecuritizedSatoshis: 100_000_000n,
        vaultSecuritizedSatoshis: { 4: 100_000_000n },
      },
      constants: currentConstants,
      argonotParticipation: { frameId: 10, factor: new BigNumber(0) },
      taperingPolicy: policy,
      argonPriceRatio: new BigNumber(1),
      fullBidPool: 100_000_000n,
    });
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(6_000_000n);
    expect(rewards.argonotSecuritizationTarget(1_000_000_000n)).toBe(0n);
    rewards.argonPriceRatio = new BigNumber('0.95');
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(5_595_000n);
    rewards.argonPriceRatio = new BigNumber('0.90');
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(5_190_000n);
  });

  it('keeps capture independent of the pool balance and the network denominator', () => {
    const rewards = new TreasuryRewards({
      capital,
      constants: { ...constants, argonotSecuritizationMultiplier: 2 },
      fullBidPool: 100_000n,
    });
    const empty = rewards.vaultRevenuePotential(4)!;
    expect(empty.capturedPercent).toBeCloseTo(25.84, 2);
    expect(empty.capturedWithMaximumArgonotsPercent).toBe(100);
    rewards.capital = {
      ...capital,
      vaultSecuritizationPositions: { 4: { ...position, argonotSecuritizationInMicrogons: 1_000n } },
    };
    expect(rewards.vaultRevenuePotential(4)?.capturedPercent).toBeCloseTo(59.17, 2);
    const fullyBacked = { ...position, argonotSecuritizationInMicrogons: 2_000n };
    rewards.capital.vaultSecuritizationPositions[4] = fullyBacked;
    expect(rewards.vaultRevenuePotential(4)?.capturedPercent).toBe(100);
    expect(rewards.vaultRevenuePotential(4)?.maximumEarnings).toBe(empty.maximumEarnings);

    rewards.capital.vaultSecuritizationPositions[4] = { ...fullyBacked, bitcoinLockedMicrogons: 1_200n };
    expect(rewards.vaultRevenuePotential(4)?.capturedPercent).toBeCloseTo(77.85, 2);
    rewards.capital.vaultSecuritizationPositions[4] = {
      ...fullyBacked,
      activatedSecuritization: 0n,
      bitcoinLockedMicrogons: 0n,
    };
    expect(rewards.vaultRevenuePotential(4)?.capturedPercent).toBeCloseTo(5.88, 2);
    rewards.capital.vaultSecuritizationPositions[4] = { ...fullyBacked, activatedSecuritization: 500n };
    expect(rewards.vaultRevenuePotential(4)?.capturedPercent).toBeCloseTo(47.75, 2);

    rewards.capital = { ...capital, targetSecuritization: 2_000n };
    expect(rewards.vaultRevenuePotential(4)?.capturedPercent).toBe(empty.capturedPercent);
    expect(rewards.vaultRevenuePotential(4)?.maximumEarnings).toBeLessThan(empty.maximumEarnings);
    rewards.capital = { ...capital, totalSecuritization: 3_000n };
    expect(rewards.vaultRevenuePotential(4)?.capturedPercent).toBe(empty.capturedPercent);
    expect(rewards.vaultRevenuePotential(4)?.maximumEarnings).toBeLessThan(empty.maximumEarnings);
    expect(rewards.vaultRevenuePotential(4, 0n)).toMatchObject({
      actualEarnings: 0n,
      maximumEarnings: 0n,
      capturedPercent: empty.capturedPercent,
    });
    expect(rewards.vaultRevenuePotential(4, 1n)?.capturedPercent).toBe(empty.capturedPercent);
  });

  it('matches native payout truncation with nonzero backing and a changed vault pool percentage', () => {
    const rewards = new TreasuryRewards({
      capital: {
        ...capital,
        vaultSecuritizationPositions: { 4: { ...position, argonotSecuritizationInMicrogons: 2_000n } },
      },
      constants: { ...constants, argonotSecuritizationMultiplier: 2 },
      fullBidPool: 100_000n,
    });
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(50_999n);
    rewards.constants = { ...rewards.constants, percentForVaultPool: new BigNumber(0.57) };
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(56_999n);
    rewards.capital.vaultSecuritizationPositions[4] = {
      ...rewards.capital.vaultSecuritizationPositions[4],
      upstreamParticipation: new BigNumber(0.5),
    };
    expect(rewards.vaultRevenuePotential(4)).toMatchObject({
      actualEarnings: 28_999n,
      maximumEarnings: 56_999n,
      upstreamParticipationPercent: 50,
    });
    rewards.capital.vaultSecuritizationPositions[4] = { ...position, upstreamParticipation: new BigNumber(0) };
    expect(rewards.vaultRevenuePotential(4)?.actualEarnings).toBe(1_000n);
  });

  it('separates additional ARGNOT funding from cancelling scheduled withdrawals', () => {
    const rewards = new TreasuryRewards({
      capital,
      constants: { ...constants, argonotSecuritizationMultiplier: 2 },
      fullBidPool: 100_000n,
      averageMicrogonsPerArgonot: 2_000_000n,
    });
    const vault = new Vault(
      4,
      toPlain(
        registry.createType('ArgonPrimitivesVault', {
          securitization: 1_000_000_000n,
          securitizationTarget: 400_000_000n,
          securitizationReleaseSchedule: { 1000: { argonotWithdrawals: 200_000_000n } },
        }),
      ) as NonNullable<RuntimeQueryResult<CurrentRuntimeQueries['vaults']['vaultsById']>>,
      60_000,
    );
    const argonotSecuritization = {
      heldMicronots: 400_000_000n,
      committedMicronots: 300_000_000n,
      encumberedMicronots: 100_000_000n,
    };
    expect(rewards.argonotRewardBacking({ vault, argonotSecuritization })).toEqual({
      totalMicronots: 1_000_000_000n,
      additionalMicronots: 600_000_000n,
      withdrawalCancellationMicronots: 200_000_000n,
    });
    expect(
      rewards.argonotRewardBacking({
        vault,
        argonotSecuritization: { ...argonotSecuritization, heldMicronots: 1_000_000_000n },
        securitizationMicrogons: vault.securitizationTarget,
      }),
    ).toEqual({
      totalMicronots: 1_000_000_000n,
      additionalMicronots: 0n,
      withdrawalCancellationMicronots: 200_000_000n,
    });
  });
});
