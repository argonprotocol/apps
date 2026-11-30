import { getOfflineRegistry } from '@argonprotocol/mainchain';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { describe, expect, it } from 'vitest';
import type { ArgonCurrentQueryClient } from '../src/MainchainClients.js';
import { TreasuryPositions, totalCollectArgons } from '../src/TreasuryPositions.js';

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
        treasuryPositions: {
          positionsByAccount: Object.assign(async () => position, { multi: async () => [position] }),
          earningsIndexes: async () =>
            registry.createType('PalletTreasuryPositionsEarningsIndexState', {
              values: { bonds: bondIndex },
              startFrame: 1,
              lastProcessedFrame: 3,
            }),
          miningMintIndex: async () =>
            registry.createType('PalletTreasuryPositionsMiningMintIndexState', { microgonsPerSeat: 15 }),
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
    const [earnings] = (await treasuryPositions.readAccounts(client as unknown as ArgonCurrentQueryClient, [account]))!;
    expect(earnings.available.bondEarnings).toBe(9n);
    expect(earnings.available.miningMints).toBe(15n);
    expect(earnings.available.miningMicronots).toBe(9n);
    expect(totalCollectArgons(earnings.available)).toBe(35n);
    expect(position.toJSON()).toMatchObject({ collectAccrued: { bondEarnings: 7 } });
    expect(position.toJSON()).toMatchObject({ earningPositions: { bonds: { quantity: 3 } } });
    position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      collectAccrued: { bondEarnings: 17, miningEarnings: 21, miningMints: 5, miningMicronots: 9 },
      earningPositions: {
        bonds: { quantity: 3, checkpoint: { index: 0, microgonRemainder: 0 } },
        nextChangeFrame: 2,
        lastChangeFrame: 3,
      },
      miningSeats: 2,
      miningMintCheckpoint: 10,
    });
    const [accrued] = (await treasuryPositions.readAccounts(client as unknown as ArgonCurrentQueryClient, [account]))!;
    expect(accrued.available.bondEarnings).toBe(19n);
    expect(accrued.available.miningEarnings).toBe(21n);
    expect(boundaryReads).toBe(2);

    bondIndex = 1_500_000_000_000_000_000n;
    const [nextFrame] = (await treasuryPositions.readAccounts(client as unknown as ArgonCurrentQueryClient, [
      account,
    ]))!;
    expect(nextFrame.available.bondEarnings).toBe(20n);
    expect(boundaryReads).toBe(4);
  });

  it('does not apply current indexes over a quantity boundary left for a later collection', async () => {
    const registry = getOfflineRegistry();
    const position = registry.createType('Option<PalletTreasuryPositionsPosition>', {
      earningPositions: { bonds: { quantity: 3 }, nextChangeFrame: 2, lastChangeFrame: 3 },
    });
    const client = runtimeClient({
      consts: { treasuryPositions: { maxEarningChangesPerCall: registry.createType('u32', 1) } },
      query: {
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

    const [earnings] = (await new TreasuryPositions().readAccounts(client as unknown as ArgonCurrentQueryClient, [
      account,
    ]))!;
    expect(earnings.available.bondEarnings).toBe(1n);
  });

  it('does not enable Collect on the deployed runtime without the new earnings indexes', async () => {
    const client = runtimeClient({ query: { treasuryPositions: {} } });
    expect(
      await new TreasuryPositions().readAccounts(client as unknown as ArgonCurrentQueryClient, [account]),
    ).toBeUndefined();
  });
});
