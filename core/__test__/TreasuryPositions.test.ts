import { readRuntimeSource } from '@argonprotocol/runtime-client/generation/readRuntimeSource';
import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { decorateConstants } from '@polkadot/types/metadata/decorate';
import { describe, expect, it, vi } from 'vitest';
import type { ArgonCurrentQueryClient } from '../src/MainchainClients.js';
import { estimateCollectionPayout, TreasuryPositions, totalCollectArgons } from '../src/TreasuryPositions.js';

const account = `0x${'11'.repeat(32)}`;

describe('account collection earnings', () => {
  it('requires a shared operational owner for linked collection while allowing unregistered self-collection', async () => {
    const registry = getOfflineRegistry();
    const [owner, recipient, miner, unrelatedOwner] = [17, 18, 19, 20].map(value =>
      registry.createType('AccountId32', new Uint8Array(32).fill(value)).toString(),
    );
    let registered = false;
    let minerOwner = owner;
    const client = runtimeClient({
      registry,
      query: {
        operationalAccounts: {
          operationalAccounts: {
            multi: async (accounts: string[]) =>
              accounts.map(account =>
                registry.createType(
                  'Option<PalletOperationalAccountsOperationalAccount>',
                  registered && account === owner ? { vaultAccount: recipient, miningAccount: miner } : null,
                ),
              ),
          },
          operationalAccountBySubAccount: {
            multi: async (accounts: string[]) =>
              accounts.map(account => {
                let linkedOwner: string | null = null;
                if (registered && account === recipient) linkedOwner = owner;
                if (registered && account === miner) linkedOwner = minerOwner;
                return registry.createType('Option<AccountId32>', linkedOwner);
              }),
          },
        },
      },
    });
    await expect(
      TreasuryPositions.validateCollectAccounts(client as unknown as ArgonCurrentQueryClient, {
        recipient,
        accounts: [recipient],
      }),
    ).resolves.toBeUndefined();
    await expect(
      TreasuryPositions.validateCollectAccounts(client as unknown as ArgonCurrentQueryClient, {
        recipient,
        accounts: [recipient, miner, owner],
      }),
    ).rejects.toThrow('Complete operational registration');
    registered = true;
    await expect(
      TreasuryPositions.validateCollectAccounts(client as unknown as ArgonCurrentQueryClient, {
        recipient,
        accounts: [recipient, registry.createType('AccountId32', miner).toHex(), owner],
      }),
    ).resolves.toBeUndefined();
    minerOwner = unrelatedOwner;
    await expect(
      TreasuryPositions.validateCollectAccounts(client as unknown as ArgonCurrentQueryClient, {
        recipient,
        accounts: [recipient, miner],
      }),
    ).rejects.toThrow('Link the earning accounts');
  });

  it('settles funded quantity boundaries with fractional carry and includes mining mints in the correct currency', async () => {
    const registry = getOfflineRegistry();
    let position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: { bondEarnings: 7, miningEarnings: 11, miningMints: 5, miningMicronots: 9 },
      uncollectedMiningProfit: { blockRewardMicrogons: 3, expansionMintMicrogons: 2, blockRewardMicronots: 5 },
      withheld: { bondEarnings: 4 },
      earningPositions: {
        bonds: { quantity: 3, checkpoint: { index: 0, microgonRemainder: 0 } },
        nextChangeFrame: 2,
        lastChangeFrame: 3,
      },
      miningSeats: 2,
      miningMintCheckpoint: 10,
    });
    let boundaryReads = 0;
    let bondIndex = 1_250_000_000_000_000_000n;
    const client = runtimeClient({
      consts: { treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 2) } },
      query: {
        accountCommitments: { activated: async () => registry.createType('bool', false) },
        stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
        treasuryPositions: {
          positionsByAccount: Object.assign(async () => position, { multi: async () => [position] }),
          earningsIndexes: async () =>
            registry.createType('PalletTreasuryPositionsEarningsIndexState', {
              values: { bonds: bondIndex },
              startFrame: 1,
              lastProcessedFrame: 3,
            }),
          miningMintIndex: async () =>
            registry.createType('PalletTreasuryPositionsMiningMintIndexState', {
              microgonsPerSeat: 15,
              lastProcessedFrame: 3,
            }),
          miningMintPerSeatByFrame: async () =>
            registry.createType('Vec<PalletTreasuryPositionsFrameMiningMint>', [{ frameId: 3, microgonsPerSeat: 5 }]),
          earningsIndexesAtFrameStart: async (frame: number) => {
            boundaryReads += 1;
            return registry.createType('Option<PalletTreasuryPositionsFrameEarningsIndexes>', {
              values: { bonds: BigInt(frame - 1) * 500_000_000_000_000_000n },
              pendingAccountCount: 1,
            });
          },
          earningPositionChanges: async (_account: string, frame: number) =>
            registry.createType('Option<PalletTreasuryPositionsEarningPositionChange>', {
              quantities: { bonds: frame === 2 ? 1 : 2 },
              nextFrame: frame === 2 ? 3 : null,
            }),
        },
      },
    });

    const treasuryPositions = new TreasuryPositions();
    const [earnings] = await treasuryPositions.readAccounts(client as unknown as ArgonCurrentQueryClient, [account]);
    expect(earnings.available.bondEarnings).toBe(9n);
    expect(earnings.available.miningMints).toBe(12n);
    expect(earnings.available.miningMicronots).toBe(5n);
    expect(totalCollectArgons(earnings.available)).toBe(24n);
    expect(earnings.collectionEstimateBasis.settledGross).toMatchObject({
      bondEarnings: 9n,
      miningEarnings: 3n,
      miningMints: 12n,
      miningMicronots: 5n,
    });
    expect(earnings.collectionEstimateBasis.pendingBidCostRecovery).toMatchObject({
      miningEarnings: 8n,
      miningMints: 3n,
      miningMicronots: 4n,
    });
    expect(earnings.collectionEstimateBasis.withheldToDate.bondEarnings).toBe(4n);
    expect(earnings.collectionEstimateBasis.partialReasons).toContain('pending-bid-cost-recovery');
    expect(earnings.collectionEstimateBasis.partialReasons).toContain('unsettled-mining-mints');
    expect(earnings.collectionEstimateBasis.miningSettledThroughFrame).toBeUndefined();
    const estimate = estimateCollectionPayout(earnings.collectionEstimateBasis, 500_000);
    expect(estimate.status).toBe('partial');
    expect(estimate.payableFromSettled).toMatchObject({
      bondEarnings: 4n,
      miningEarnings: 1n,
      miningMints: 6n,
      miningMicronots: 2n,
    });
    expect(estimate.withheldFromSettled).toMatchObject({
      bondEarnings: 5n,
      miningEarnings: 2n,
      miningMints: 6n,
      miningMicronots: 3n,
    });
    expect(position.toJSON()).toMatchObject({ collectAccrued: { bondEarnings: 7 } });
    expect(position.toJSON()).toMatchObject({ earningPositions: { bonds: { quantity: 3 } } });
    position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: { bondEarnings: 17, miningEarnings: 21, miningMints: 5, miningMicronots: 9 },
      uncollectedMiningProfit: { blockRewardMicrogons: 21, expansionMintMicrogons: 5, blockRewardMicronots: 9 },
      earningPositions: {
        bonds: { quantity: 3, checkpoint: { index: 0, microgonRemainder: 0 } },
        nextChangeFrame: 2,
        lastChangeFrame: 3,
      },
      miningSeats: 2,
      miningMintCheckpoint: 15,
    });
    const [accrued] = await treasuryPositions.readAccounts(client as unknown as ArgonCurrentQueryClient, [account], {
      frameId: 3,
    });
    expect(accrued.available.bondEarnings).toBe(19n);
    expect(accrued.available.miningEarnings).toBe(21n);
    expect(accrued.collectionEstimateBasis.miningSettledThroughFrame).toBe(3);
    expect(boundaryReads).toBe(2);

    bondIndex = 1_500_000_000_000_000_000n;
    const [nextFrame] = await treasuryPositions.readAccounts(client as unknown as ArgonCurrentQueryClient, [account]);
    expect(nextFrame.available.bondEarnings).toBe(20n);
    expect(boundaryReads).toBe(4);

    position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: { miningEarnings: 21, miningMicronots: 9 },
      uncollectedMiningProfit: { blockRewardMicrogons: 21, blockRewardMicronots: 9 },
      pendingMiningRewards: [
        { frameId: 1, microgons: 6, micronots: 4 },
        { frameId: 3, microgons: 8, micronots: 5 },
      ],
    });
    const [pending] = await treasuryPositions.readAccounts(client as unknown as ArgonCurrentQueryClient, [account], {
      frameId: 3,
    });
    expect(pending.available.miningEarnings).toBe(27n);
    expect(pending.available.miningMicronots).toBe(13n);
    expect(pending.collectionEstimateBasis.partialReasons).toEqual(['pending-mining-rewards']);
    expect(pending.collectionEstimateBasis.miningSettledThroughFrame).toBe(3);
  });

  it('does not apply current indexes over a quantity boundary left for a later collection', async () => {
    const registry = getOfflineRegistry();
    const position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      earningPositions: { bonds: { quantity: 3 }, nextChangeFrame: 2, lastChangeFrame: 3 },
    });
    const client = runtimeClient({
      consts: { treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 1) } },
      query: {
        stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
        treasuryPositions: {
          positionsByAccount: Object.assign(async () => position, { multi: async () => [position] }),
          earningsIndexes: async () =>
            registry.createType('PalletTreasuryPositionsEarningsIndexState', {
              values: { bonds: 1_000_000_000_000_000_000n },
              startFrame: 1,
              lastProcessedFrame: 3,
            }),
          miningMintIndex: async () => registry.createType('PalletTreasuryPositionsMiningMintIndexState'),
          earningsIndexesAtFrameStart: async () =>
            registry.createType('Option<PalletTreasuryPositionsFrameEarningsIndexes>', {
              values: { bonds: 500_000_000_000_000_000n },
              pendingAccountCount: 1,
            }),
          earningPositionChanges: async () =>
            registry.createType('Option<PalletTreasuryPositionsEarningPositionChange>', {
              quantities: { bonds: 10 },
              nextFrame: 3,
            }),
        },
      },
    });

    const [earnings] = await new TreasuryPositions().readAccounts(client as unknown as ArgonCurrentQueryClient, [
      account,
    ]);
    expect(earnings.available.bondEarnings).toBe(1n);
    expect(earnings.collectionEstimateBasis.partialReasons).toContain('bounded-index-settlement');
    expect(estimateCollectionPayout(earnings.collectionEstimateBasis, 500_000).status).toBe('partial');
  });
});

const deployedMetadata = JSON.parse((await readRuntimeSource('1.8.2')).metadataSource!).result;

describe('runtime 164 collection payouts', () => {
  const registry = new TypeRegistry();
  const metadata = new Metadata(registry, deployedMetadata);
  registry.setMetadata(metadata);
  const constants = decorateConstants(registry, metadata.asLatest, metadata.version);
  const settings = runtimeClient({ registry, consts: constants, query: {} }).consts;
  const account = registry.createType('AccountId32', new Uint8Array(32).fill(21)).toString();
  const operational = registry.createType('AccountId32', new Uint8Array(32).fill(22)).toString();
  const vault = registry.createType('AccountId32', new Uint8Array(32).fill(23)).toString();
  const terms = {
    noticeFrames: settings.accountCommitments.maxNoticeFrames,
    exitCirculation: (settings.accountCommitments.programExitCirculation * 3n) / 8n,
  };
  const ownerQueries = {
    accountSecurity: {
      managedWalletOwnerByAccount: { multi: async () => [registry.createType('Option<AccountId32>', null)] },
    },
    operationalAccounts: {
      operationalAccounts: {
        multi: async (owners: readonly string[]) =>
          owners.map(owner =>
            registry.createType(
              'Option<PalletOperationalAccountsOperationalAccount>',
              owner === operational ? { vaultAccount: vault } : null,
            ),
          ),
      },
      operationalAccountBySubAccount: {
        multi: async () => [registry.createType('Option<AccountId32>', operational)],
      },
    },
  };

  it('nets mining costs per earning frame and excludes failed bid recovery from Collect', async () => {
    let record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      miningCostBasisMicrogons: 10n * BigInt(settings.miningSlot.framesPerMiningTerm),
      pendingMiningRewards: [
        { frameId: 2, microgons: 16n, micronots: 0n },
        { frameId: 1, microgons: 7n, micronots: 0n },
      ],
      collected: { miningEarnings: 31n },
    });
    const nextFrame = vi.fn(async () => registry.createType('u64', 4));
    const client = runtimeClient({
      registry,
      consts: constants,
      query: {
        accountCommitments: { activated: async () => registry.createType('bool', false) },
        miningSlot: { nextFrameId: nextFrame },
        stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
        treasuryPositions: {
          positionsByAccount: { multi: async () => [record] },
          earningsIndexes: async () => registry.createType('PalletTreasuryPositionsEarningsIndexState'),
          miningMintIndex: async () =>
            registry.createType('PalletTreasuryPositionsMiningMintIndexState', { lastProcessedFrame: 2 }),
        },
      },
    }) as unknown as ArgonCurrentQueryClient;
    const positions = new TreasuryPositions();
    const [pending] = await positions.readAccounts(client, [account], { frameId: 3 });
    // The loss in frame 1 cannot consume frame 2's six units of profit.
    expect(pending.available.miningEarnings).toBe(6n);
    expect(pending.collectionEstimateBasis.settledGross.miningEarnings).toBe(6n);
    expect(estimateCollectionPayout(pending.collectionEstimateBasis, 500_000).payableFromSettled.miningEarnings).toBe(
      3n,
    );
    expect(pending.collected.miningEarnings).toBe(31n);

    record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      pendingMiningRewards: [{ frameId: 3, microgons: 16n, micronots: 0n }],
    });
    const [unclosed] = await positions.readAccounts(client, [account], { frameId: 3 });
    expect(unclosed.available.miningEarnings).toBe(0n);
    expect(unclosed.collectionEstimateBasis.settledGross.miningEarnings).toBe(0n);
    expect(unclosed.collectionEstimateBasis.partialReasons).toContain('pending-mining-rewards');

    record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: { miningEarnings: 10n, miningMints: 10n, miningMicronots: 10n },
      uncollectedMiningProfit: { blockRewardMicrogons: 6n, expansionMintMicrogons: 6n, blockRewardMicronots: 6n },
      collected: { miningEarnings: 31n },
    });
    const [failedRecovery] = await positions.readAccounts(client, [account]);
    expect(failedRecovery.available).toMatchObject({ miningEarnings: 6n, miningMints: 6n, miningMicronots: 6n });
    expect(failedRecovery.collected).toEqual(pending.collected);
    expect(nextFrame).not.toHaveBeenCalled();
  });

  it('recovers mining cost from ARGON before ARGNOT and applies the commitment share', async () => {
    let retainedPrice: bigint | null = 2_000_000n;
    let record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: { bondEarnings: 18n, miningEarnings: 1_000n, miningMints: 1_000n, miningMicronots: 1_000n },
      miningSeats: 1,
      miningCostBasisMicrogons: 30n * BigInt(settings.miningSlot.framesPerMiningTerm),
      pendingMiningRewards: [null, { frameId: 7, microgons: 80n, micronots: 10n }],
      collected: { miningEarnings: 31n },
    });
    const client = runtimeClient({
      registry,
      consts: constants,
      query: {
        ...ownerQueries,
        accountCommitments: {
          activated: async () => registry.createType('bool', true),
          circulationAtFrameStart: async () =>
            registry.createType('Option<u128>', settings.accountCommitments.programExitCirculation / 5n),
          commitmentsByDefaultAccount: {
            multi: async (owners: readonly string[]) =>
              owners.map(owner =>
                registry.createType('PalletAccountCommitmentsAccountCommitment', {
                  commitment: owner === vault ? { initial: terms, changedAtFrame: 7, change: 'Rolling' } : null,
                }),
              ),
          },
        },
        stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
        treasuryPositions: {
          positionsByAccount: { multi: async () => [record] },
          earningsIndexes: async () => registry.createType('PalletTreasuryPositionsEarningsIndexState'),
          miningMintIndex: async () =>
            registry.createType('PalletTreasuryPositionsMiningMintIndexState', {
              microgonsPerSeat: 20n,
              lastProcessedFrame: 7,
            }),
          miningMintPerSeatByFrame: async () =>
            registry.createType('Vec<PalletTreasuryPositionsFrameMiningMint>', [{ frameId: 7, microgonsPerSeat: 20n }]),
          miningArgonotPriceByFrame: {
            multi: async () => [
              registry.createType(
                'Option<PalletTreasuryPositionsMiningArgonotFrame>',
                retainedPrice === null ? null : { microgonsPerArgonot: retainedPrice, pendingAccounts: 1 },
              ),
            ],
          },
        },
        priceIndex: {
          historicArgonotAverageByFrame: async () =>
            registry.createType('BTreeMap<u64,u128>', new Map([[7, 4_000_000n]])),
        },
      },
    }) as unknown as ArgonCurrentQueryClient;
    const positions = new TreasuryPositions();
    const earnings = await positions.readAccounts(client, [account], { frameId: 8, tick: 100 });
    expect(earnings[0].available).toMatchObject({
      bondEarnings: 9n,
      miningEarnings: 28n,
      miningMints: 7n,
      miningMicronots: 5n,
    });
    expect(earnings[0].collected.miningEarnings).toBe(31n);

    retainedPrice = null;
    const [withAverage] = await positions.readAccounts(client, [account], { frameId: 8, tick: 100 });
    expect(withAverage.available.miningEarnings).toBe(28n);

    retainedPrice = 2_000_000n;
    record = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      miningSeats: 1,
      miningCostBasisMicrogons: 110n * BigInt(settings.miningSlot.framesPerMiningTerm),
      pendingMiningRewards: [null, { frameId: 7, microgons: 80n, micronots: 10n }],
    });
    const [remainingCost] = await positions.readAccounts(client, [account], { frameId: 8, tick: 100 });
    expect(remainingCost.available).toMatchObject({
      miningEarnings: 0n,
      miningMints: 0n,
      miningMicronots: 2n,
    });

    // Referral rewards change the operational record's counters without changing a Collect payout.
    expect(
      positions.isAccountEvent(
        {
          section: 'operationalAccounts',
          method: 'OperationalRewardEarned',
          data: { account: operational, rewardKind: { type: 'Certification' }, amount: 10n },
        },
        [account],
        { earnings },
      ),
    ).toBe(false);
    expect(
      positions.isAccountEvent(
        {
          section: 'accountCommitments',
          method: 'CommitmentChanged',
          data: { defaultAccount: vault, commitment: null },
        },
        [account],
        { earnings },
      ),
    ).toBe(true);
  });

  it.each([
    { change: { Shorten: { noticeFrames: 1 } }, frameId: 372, expected: 208n },
    { change: { Replace: null }, frameId: 8, expected: 499n },
    { change: { Replace: null }, frameId: 372, expected: 10n },
  ])(
    'resolves unindexed linked ownership and $change terms at frame $frameId',
    async ({ change, frameId, expected }) => {
      const client = runtimeClient({
        registry,
        consts: constants,
        query: {
          ...ownerQueries,
          accountCommitments: {
            activated: async () => registry.createType('bool', true),
            circulationAtFrameStart: async () =>
              registry.createType('Option<u128>', settings.accountCommitments.programExitCirculation / 5n),
            commitmentsByDefaultAccount: {
              multi: async (owners: readonly string[]) =>
                owners.map(owner =>
                  registry.createType('PalletAccountCommitmentsAccountCommitment', {
                    commitment: owner === vault ? { initial: terms, changedAtFrame: 7, change } : null,
                  }),
                ),
            },
          },
          stabilizerPools: { positionIdsByAccount: { multi: async () => [[]] } },
          treasuryPositions: {
            positionsByAccount: {
              multi: async () => [
                registry.createType('Option<PalletTreasuryPositionsPosition>', {
                  collectAccrued: { bondEarnings: 1_000n },
                }),
              ],
            },
            earningsIndexes: async () => registry.createType('PalletTreasuryPositionsEarningsIndexState'),
            miningMintIndex: async () => registry.createType('PalletTreasuryPositionsMiningMintIndexState'),
          },
        },
      }) as unknown as ArgonCurrentQueryClient;
      const [earnings] = await new TreasuryPositions().readAccounts(client, [account], { frameId });
      expect(earnings.available.bondEarnings).toBe(expected);
    },
  );
});
