import { describe, expect, it } from 'vitest';
import { encodeAddress, getOfflineRegistry } from '@argonprotocol/mainchain';
import { historicalEventChanges } from '@argonprotocol/runtime-client/events.generated';
import { toHistoricalEvent } from '@argonprotocol/runtime-client/events';
import { AccountEventsFilter, emptyCollectAmounts } from '@argonprotocol/apps-core';
import { AccountActivityDecoder, AccountActivityKind, classifyEvent } from '../src/AccountActivity.ts';
import { createHistoricalEventData } from './helpers/historicalEvents.ts';

const emptyEventData = Object.assign([], { names: [], typeDef: [] });

describe('AccountActivityDecoder', () => {
  it('indexes native account collection for both the owner and recipient across reward sources', () => {
    const account = encodeAddress(new Uint8Array(32).fill(51));
    const recipient = encodeAddress(new Uint8Array(32).fill(52));
    const relayer = encodeAddress(new Uint8Array(32).fill(53));
    const amounts = {
      ...emptyCollectAmounts(),
      bondEarnings: 1n,
      stakeEarnings: 2n,
      bitcoinEarnings: 3n,
      stabilizerPoolEarnings: 4n,
      stabilizerBuyEarnings: 5n,
      liquidRepaymentEarnings: 6n,
      vaultEarnings: 7n,
      miningEarnings: 8n,
      miningMints: 9n,
      miningMicronots: 10n,
    };
    const event = {
      section: 'treasuryPositions',
      method: 'Collected',
      data: createHistoricalEventData(162, 'treasuryPositions', 'Collected', { account, recipient, amounts }),
    };
    const mask =
      AccountActivityKind.AccountBalance |
      AccountActivityKind.Transfer |
      AccountActivityKind.BondPosition |
      AccountActivityKind.BitcoinLock |
      AccountActivityKind.StabilizerPool |
      AccountActivityKind.StabilizerBuy |
      AccountActivityKind.VaultRevenue |
      AccountActivityKind.MiningSeat;
    const result = new AccountActivityDecoder().decode({
      eventGroups: [{ sourceAccount: relayer, extrinsicIndex: 1, extrinsicEvents: [event] }],
      specVersion: 162,
    });
    expect(result.accounts).toEqual(
      expect.arrayContaining([
        { address: account, mask },
        { address: recipient, mask },
      ]),
    );
    expect(result.accounts.some(entry => entry.address === relayer)).toBe(false);

    const withheld = new AccountActivityDecoder().decode({
      eventGroups: [
        {
          sourceAccount: relayer,
          extrinsicIndex: 1,
          extrinsicEvents: [
            {
              section: 'treasuryPositions',
              method: 'RewardsWithheld',
              data: createHistoricalEventData(163, 'treasuryPositions', 'RewardsWithheld', { account, amounts }),
            },
          ],
        },
      ],
      specVersion: 163,
    });
    expect(withheld.accounts).toEqual([{ address: account, mask }]);
  });
  it.each([161, 162])('collects and indexes a secured transfer with runtime %s fee events', spec => {
    const from = encodeAddress(new Uint8Array(32).fill(41));
    const to = encodeAddress(new Uint8Array(32).fill(42));
    const miner = encodeAddress(new Uint8Array(32).fill(43));
    const events = [
      {
        section: 'balances',
        method: 'Transfer',
        data: createHistoricalEventData(spec, 'balances', 'Transfer', { from, to, amount: 25_000_000n }),
      },
      {
        section: 'accountSecurity',
        method: 'Executed',
        data: createHistoricalEventData(spec, 'accountSecurity', 'Executed', {
          account: from,
          nonce: 0n,
          result: { Ok: null },
        }),
      },
    ];
    if (spec === 162) {
      events.push(
        {
          section: 'treasuryPositions',
          method: 'CollectFunded',
          data: createHistoricalEventData(spec, 'treasuryPositions', 'CollectFunded', {
            amounts: { ...emptyCollectAmounts(), miningEarnings: 50n },
          }),
        },
        {
          section: 'treasuryPositions',
          method: 'CollectAccrued',
          data: createHistoricalEventData(spec, 'treasuryPositions', 'CollectAccrued', {
            account: miner,
            source: 'MiningEarnings',
            amount: 50n,
          }),
        },
      );
    }
    const filter = new AccountEventsFilter(to, [to]);
    filter.process(
      events.map(event => ({
        event: toHistoricalEvent(event)!,
        phase: { type: 'ApplyExtrinsic' as const, value: 0 },
        topics: [],
      })),
    );
    expect(filter.transfers).toMatchObject([
      { from, to, amount: 25_000_000n, currency: 'argon', transferType: 'transfer', isInbound: true },
    ]);
    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 0, extrinsicEvents: events }],
        specVersion: spec,
      }).accounts,
    ).toEqual(
      expect.arrayContaining([
        { address: from, mask: AccountActivityKind.Transfer },
        { address: to, mask: AccountActivityKind.Transfer },
      ]),
    );
  });

  it('indexes a swap settlement and reward history for the Argon recipient', () => {
    const account = encodeAddress(new Uint8Array(32).fill(19));
    const settlement = {
      section: 'crosschainTransfer',
      method: 'TransferToArgonFromSwapSettled',
      data: createHistoricalEventData(161, 'crosschainTransfer', 'TransferToArgonFromSwapSettled', {
        sourceChain: 'Ethereum',
        transfer: { to: account, amount: 150_000_000, asset: 'Argon', gatewayActivityNonce: 9 },
        purchase: {},
        purchaseTick: 50,
      }),
    };
    const recorded = {
      section: 'stabilizerBuys',
      method: 'PurchaseRecorded',
      data: createHistoricalEventData(161, 'stabilizerBuys', 'PurchaseRecorded', {
        account,
        admissionFrame: 10,
        principal: 150_000_000,
        matchingBasis: 2_000_000,
      }),
    };
    const payout = {
      section: 'stabilizerBuys',
      method: 'PayoutCompleted',
      data: createHistoricalEventData(161, 'stabilizerBuys', 'PayoutCompleted', {
        account,
        principal: 150_000_000,
        reward: 1_000_000,
      }),
    };

    const result = new AccountActivityDecoder().decode({
      eventGroups: [{ extrinsicIndex: 1, extrinsicEvents: [recorded, settlement] }, { extrinsicEvents: [payout] }],
      specVersion: 161,
    });
    expect(result.accounts).toEqual([{ address: account, mask: AccountActivityKind.Crosschain | (1 << 14) }]);
  });

  it.each(['UniswapPurchaseAdmissionFailed', 'LiquidRepaymentUnauthorized'])(
    'indexes %s for the recipient even when a different account relays the proof',
    method => {
      const recipient = encodeAddress(new Uint8Array(32).fill(19));
      const relayer = encodeAddress(new Uint8Array(32).fill(20));
      const values: Record<string, unknown> = { sourceChain: 'Ethereum', gatewayActivityNonce: 9, account: recipient };
      if (method === 'LiquidRepaymentUnauthorized') values.liquidId = 3;
      else values.error = 'Unavailable';
      const event = {
        section: 'crosschainTransfer',
        method,
        data: createHistoricalEventData(161, 'crosschainTransfer', method, values),
      };

      const result = new AccountActivityDecoder().decode({
        eventGroups: [{ sourceAccount: relayer, extrinsicIndex: 1, extrinsicEvents: [event] }],
        specVersion: 161,
      });
      expect(result.accounts).toEqual([{ address: recipient, mask: AccountActivityKind.StabilizerBuy }]);
    },
  );

  it('assigns every stabilizer event an explicit account or global disposition', () => {
    const accountEvents = [
      'BidSubmitted',
      'LiquidRepaymentInvalid',
      'LiquidRepaymentCompleted',
      'LiquidRepaymentRewardAwarded',
      'PayoutCompleted',
      'PayoutFailed',
      'PurchaseIneligible',
      'PurchaseRecorded',
      'RewardAwarded',
    ];
    const globalEvents = [
      'ApprovedPoolChanged',
      'AuctionAllocationFailed',
      'AuctionFundingFailed',
      'AuctionOpened',
      'AuctionSettled',
      'MatchingRateChanged',
    ];
    const methods = new Set(
      historicalEventChanges.filter(change => change.section === 'stabilizerBuys').map(change => change.method),
    );
    expect([...accountEvents, ...globalEvents].sort()).toEqual([...methods].sort());
    for (const method of accountEvents) {
      expect(classifyEvent({ section: 'stabilizerBuys', method, data: emptyEventData } as any)).toBe(1 << 14);
    }
    for (const method of globalEvents) {
      expect(classifyEvent({ section: 'stabilizerBuys', method, data: emptyEventData } as any)).toBe(0);
    }
    expect(classifyEvent({ section: 'stabilizerPools', method: 'PoolRegistered', data: emptyEventData } as any)).toBe(
      0,
    );
    for (const method of [
      'PositionCheckpointed',
      'PositionChangeReported',
      'PositionContinued',
      'PositionEarningsAccrued',
    ]) {
      expect(classifyEvent({ section: 'stabilizerPools', method, data: emptyEventData } as any)).toBe(
        AccountActivityKind.StabilizerPool,
      );
    }
    expect(
      classifyEvent({ section: 'ethereumVerifier', method: 'GloasForkScheduled', data: emptyEventData } as any),
    ).toBe(0);
  });
  it.each(['BidCommitted', 'BidRevealed', 'BidRejected', 'BidLost', 'WinningBidPriceChanged'])(
    'indexes %s as mining bid history for the named miner',
    method => {
      const miner = encodeAddress(new Uint8Array(32).fill(12));
      const values: Record<string, unknown> = { accountId: miner };
      if (method === 'BidCommitted') values.targetFrameId = 3;
      if (method === 'WinningBidPriceChanged') values.bidAmount = 100_000;
      const event = {
        section: 'miningSlot',
        method,
        data: createHistoricalEventData(161, 'miningSlot', method, values),
      };

      const result = new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 1, extrinsicEvents: [event] }],
        specVersion: 161,
      });
      expect(result.accounts).toContainEqual({ address: miner, mask: AccountActivityKind.MiningBid });
    },
  );

  it('attributes minting authority lifecycle to its registered owner', () => {
    const authorityOwner = encodeAddress(new Uint8Array(32).fill(1));
    const destinationSigningKey = `0x${'33'.repeat(20)}`;
    const registered = {
      section: 'crosschainTransfer',
      method: 'MintingAuthorityRegistered',
      data: createHistoricalEventData(157, 'crosschainTransfer', 'MintingAuthorityRegistered', {
        destinationChain: 'Ethereum',
        destinationSigningKey,
        accountId: authorityOwner,
        approvalQueueNonce: 1,
      }),
    };
    const collateralized = {
      section: 'crosschainTransfer',
      method: 'TransferCollateralized',
      data: createHistoricalEventData(157, 'crosschainTransfer', 'TransferCollateralized', {
        transferId: `0x${'44'.repeat(32)}`,
        destinationSigningKey,
        microgonCollateral: 1_000,
        micronotCollateral: 0,
      }),
    };
    const gatewayOperationsMask = 1 << 13;

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [
          { extrinsicIndex: 1, extrinsicEvents: [registered] },
          { extrinsicIndex: 2, extrinsicEvents: [collateralized] },
        ],
        specVersion: 157,
      }),
    ).toMatchObject({
      accounts: [{ address: authorityOwner, mask: gatewayOperationsMask }],
      mintingAuthorities: [{ destinationSigningKey, mask: gatewayOperationsMask }],
      mintingAuthorityOwners: [{ destinationSigningKey, address: authorityOwner }],
    });
  });

  it('stops coverage when a council vote source account is unavailable', () => {
    const councilApproval = {
      section: 'crosschainTransfer',
      method: 'QueueEntryApprovalRecorded',
      data: createHistoricalEventData(157, 'crosschainTransfer', 'QueueEntryApprovalRecorded', {
        destinationChain: 'Ethereum',
        target: { GlobalIssuanceCouncilRotation: `0x${'44'.repeat(32)}` },
        approvalQueueNonce: 1,
      }),
    };

    expect(() =>
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 1, extrinsicEvents: [councilApproval] }],
        specVersion: 157,
      }),
    ).toThrow('QueueEntryApprovalRecorded at runtime spec 157 has no signed source account');
  });

  it('classifies force-set balances as custody transfers without widening other balance activity', () => {
    const argonAccount = encodeAddress(new Uint8Array(32).fill(1));
    const argonotAccount = encodeAddress(new Uint8Array(32).fill(2));
    const mintedAccount = encodeAddress(new Uint8Array(32).fill(3));
    const balanceSet = {
      section: 'balances',
      method: 'BalanceSet',
      data: createHistoricalEventData(156, 'balances', 'BalanceSet', { who: argonAccount, free: 1_000 }),
    };
    const ownershipSet = {
      section: 'ownership',
      method: 'BalanceSet',
      data: createHistoricalEventData(156, 'ownership', 'BalanceSet', { who: argonotAccount, free: 2_000 }),
    };
    const minted = {
      section: 'balances',
      method: 'Minted',
      data: createHistoricalEventData(156, 'balances', 'Minted', { who: mintedAccount, amount: 3_000 }),
    };

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [
          { extrinsicIndex: 1, extrinsicEvents: [balanceSet] },
          { extrinsicIndex: 2, extrinsicEvents: [ownershipSet] },
          { extrinsicIndex: 3, extrinsicEvents: [minted] },
        ],
        specVersion: 156,
      }).accounts,
    ).toEqual([
      { address: argonAccount, mask: AccountActivityKind.Transfer },
      { address: argonotAccount, mask: AccountActivityKind.Transfer },
      { address: mintedAccount, mask: AccountActivityKind.AccountBalance },
    ]);
  });

  it('decodes live metadata beyond the copied spec catalog', () => {
    const from = encodeAddress(new Uint8Array(32).fill(1));
    const to = encodeAddress(new Uint8Array(32).fill(2));
    const event = {
      section: 'balances',
      method: 'Transfer',
      data: createHistoricalEventData(156, 'balances', 'Transfer', { from, to, amount: 1_000 }),
    };

    const success = { section: 'system', method: 'ExtrinsicSuccess', data: event.data };
    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [event, success] }],
        specVersion: 158,
      }),
    ).toEqual({
      accounts: [
        { address: from, mask: AccountActivityKind.Transfer },
        { address: to, mask: AccountActivityKind.Transfer },
      ],
      vaults: [],
      vaultOwners: [],
      bondLots: [],
      stabilizerPoolPositions: [],
      bitcoinLocks: [],
      bitcoinLockOwners: [],
      mintingAuthorities: [],
      mintingAuthorityOwners: [],
    });
  });

  it('keeps a pallet balance movement out of custody transfer activity', () => {
    const from = encodeAddress(new Uint8Array(32).fill(1));
    const to = encodeAddress(new Uint8Array(32).fill(2));
    const transfer = {
      section: 'balances',
      method: 'Transfer',
      data: createHistoricalEventData(156, 'balances', 'Transfer', { from, to, amount: 1_000 }),
    };
    const collected = {
      section: 'vaults',
      method: 'VaultCollected',
      data: createHistoricalEventData(156, 'vaults', 'VaultCollected', { vaultId: 7, revenue: 1_000 }),
    };
    const success = { section: 'system', method: 'ExtrinsicSuccess', data: transfer.data };

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [collected, transfer, success] }],
        specVersion: 156,
      }),
    ).toMatchObject({
      accounts: [
        { address: from, mask: AccountActivityKind.AccountBalance },
        { address: to, mask: AccountActivityKind.AccountBalance },
      ],
      vaults: [{ vaultId: 7, mask: AccountActivityKind.VaultRevenue }],
    });

    const itemCompleted = { section: 'utility', method: 'ItemCompleted', data: transfer.data };
    const batchCompleted = { section: 'utility', method: 'BatchCompleted', data: transfer.data };
    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [
          {
            extrinsicIndex: 2,
            extrinsicEvents: [collected, itemCompleted, transfer, itemCompleted, batchCompleted, success],
          },
        ],
        specVersion: 156,
      }).accounts,
    ).toEqual([
      { address: from, mask: AccountActivityKind.Transfer },
      { address: to, mask: AccountActivityKind.Transfer },
    ]);
  });

  it('preserves classification for every copied historical vault event', () => {
    const expectedKinds = new Map<string, number>();
    for (const method of vaultRevenueMethods) expectedKinds.set(method, AccountActivityKind.VaultRevenue);
    for (const method of vaultBitcoinMethods) {
      expectedKinds.set(method, AccountActivityKind.VaultPosition | AccountActivityKind.BitcoinLock);
    }
    for (const method of vaultPositionMethods) expectedKinds.set(method, AccountActivityKind.VaultPosition);
    expectedKinds.set('SecuritizationReserved', AccountActivityKind.VaultPosition | AccountActivityKind.VaultRevenue);

    const historicalVaultMethods = new Set(
      historicalEventChanges.filter(change => change.section === 'vaults').map(change => change.method),
    );
    expect([...expectedKinds.keys(), ...ignoredVaultMethods].sort()).toEqual([...historicalVaultMethods].sort());
    for (const [method, kind] of expectedKinds) {
      expect(classifyEvent({ section: 'vaults', method, data: emptyEventData } as any), method).toBe(kind);
    }
    for (const method of ignoredVaultMethods) {
      expect(classifyEvent({ section: 'vaults', method, data: emptyEventData } as any), method).toBe(0);
    }
  });

  it('assigns every copied Bitcoin event an explicit activity policy', () => {
    const lockMethods = new Set(
      historicalEventChanges.filter(change => change.section === 'bitcoinLocks').map(change => change.method),
    );
    const utxoMethods = new Set(
      historicalEventChanges.filter(change => change.section === 'bitcoinUtxos').map(change => change.method),
    );

    expect([...indexedBitcoinLockMethods, ...ignoredBitcoinLockMethods].sort()).toEqual([...lockMethods].sort());
    expect([...indexedBitcoinUtxoMethods, ...ignoredBitcoinUtxoMethods].sort()).toEqual([...utxoMethods].sort());
    for (const method of indexedBitcoinLockMethods) {
      expect(classifyEvent({ section: 'bitcoinLocks', method, data: emptyEventData } as any), method).toBe(
        AccountActivityKind.BitcoinLock,
      );
    }
    for (const method of ignoredBitcoinLockMethods) {
      expect(classifyEvent({ section: 'bitcoinLocks', method, data: emptyEventData } as any), method).toBe(0);
    }
    for (const method of indexedBitcoinUtxoMethods) {
      expect(classifyEvent({ section: 'bitcoinUtxos', method, data: emptyEventData } as any), method).toBe(
        AccountActivityKind.BitcoinLock,
      );
    }
    for (const method of ignoredBitcoinUtxoMethods) {
      expect(classifyEvent({ section: 'bitcoinUtxos', method, data: emptyEventData } as any), method).toBe(0);
    }
  });

  it('indexes an unknown Bitcoin lock method for downstream compatibility handling', () => {
    expect(
      classifyEvent({ section: 'bitcoinLocks', method: 'FutureCanonicalChange', data: emptyEventData } as any),
    ).toBe(AccountActivityKind.BitcoinLock);
  });

  it('assigns every copied treasury event an explicit activity policy', () => {
    const expectedKinds = new Map<string, number>();
    for (const method of treasuryBondMethods) expectedKinds.set(method, AccountActivityKind.BondPosition);
    for (const method of treasuryVaultMethods) expectedKinds.set(method, AccountActivityKind.VaultPosition);
    for (const method of treasuryRevenueMethods) expectedKinds.set(method, AccountActivityKind.VaultRevenue);
    const historicalMethods = new Set(
      historicalEventChanges.filter(change => change.section === 'treasury').map(change => change.method),
    );

    expect([...expectedKinds.keys(), ...ignoredTreasuryMethods].sort()).toEqual([...historicalMethods].sort());
    for (const [method, kind] of expectedKinds) {
      expect(classifyEvent({ section: 'treasury', method, data: emptyEventData } as any), method).toBe(kind);
    }
    for (const method of ignoredTreasuryMethods) {
      expect(classifyEvent({ section: 'treasury', method, data: emptyEventData } as any), method).toBe(0);
    }
  });

  it('indexes codec IDs without human number formatting', () => {
    const accountId = encodeAddress(new Uint8Array(32).fill(4));
    const data = createHistoricalEventData(156, 'bitcoinLocks', 'BitcoinLockCreated', {
      utxoId: 1_001,
      vaultId: 1_002,
      liquidityPromised: 1_000,
      securitization: 1_000,
      lockedTargetPrice: 900,
      accountId,
      securityFee: 10,
    });
    const event = {
      section: 'bitcoinLocks',
      method: 'BitcoinLockCreated',
      data,
    };

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [event] }],
        specVersion: 156,
      }),
    ).toMatchObject({
      vaults: [{ vaultId: 1_002, mask: AccountActivityKind.BitcoinLock }],
      bitcoinLocks: [{ utxoId: 1_001, mask: AccountActivityKind.BitcoinLock }],
    });
  });

  it('indexes an optional Bitcoin mint UTXO codec', () => {
    const accountId = encodeAddress(new Uint8Array(32).fill(4));
    const event = {
      section: 'mint',
      method: 'BitcoinMint',
      data: createHistoricalEventData(156, 'mint', 'BitcoinMint', {
        accountId,
        utxoId: 9,
        amount: 1_000,
      }),
    };

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [event] }],
        specVersion: 156,
      }),
    ).toMatchObject({
      accounts: [{ address: accountId, mask: AccountActivityKind.BitcoinMint }],
      bitcoinLocks: [{ utxoId: 9, mask: AccountActivityKind.BitcoinMint }],
    });
  });

  it('indexes a vault-backed treasury program codec', () => {
    const accountId = encodeAddress(new Uint8Array(32).fill(4));
    const event = {
      section: 'treasury',
      method: 'BondLotPurchased',
      data: createHistoricalEventData(156, 'treasury', 'BondLotPurchased', {
        programId: { Vault: { vaultId: 7 } },
        bondLotId: 9,
        accountId,
        bonds: 1_000,
      }),
    };

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [event] }],
        specVersion: 156,
      }),
    ).toMatchObject({
      accounts: [{ address: accountId, mask: AccountActivityKind.BondPosition }],
      vaults: [{ vaultId: 7, mask: AccountActivityKind.BondPosition }],
    });
  });

  it('indexes accounts nested in aggregate event codecs', () => {
    const minerAccount = encodeAddress(new Uint8Array(32).fill(1));
    const fundingAccount = encodeAddress(new Uint8Array(32).fill(2));
    const rewardAccount = encodeAddress(new Uint8Array(32).fill(3));
    const transferAccount = encodeAddress(new Uint8Array(32).fill(4));
    const newMiners = {
      section: 'miningSlot',
      method: 'NewMiners',
      data: createHistoricalEventData(156, 'miningSlot', 'NewMiners', {
        newMiners: [
          {
            accountId: minerAccount,
            externalFundingAccount: fundingAccount,
            bid: 1_000,
            argonots: 2_000,
            authorityKeys: {
              grandpa: `0x${'11'.repeat(32)}`,
              blockSealAuthority: `0x${'22'.repeat(32)}`,
            },
            startingFrameId: 10,
            bidAtTick: 20,
          },
        ],
        releasedMiners: 0,
        frameId: 10,
      }),
    };
    const rewardCreated = {
      section: 'blockRewards',
      method: 'RewardCreated',
      data: createHistoricalEventData(115, 'blockRewards', 'RewardCreated', {
        maturationBlock: 10,
        rewards: [
          {
            accountId: rewardAccount,
            ownership: 100,
            argons: 200,
            rewardType: 'Miner',
            blockSealAuthority: null,
          },
        ],
      }),
    };
    const transferSettled = {
      section: 'crosschainTransfer',
      method: 'TransferToArgonSettled',
      data: createHistoricalEventData(156, 'crosschainTransfer', 'TransferToArgonSettled', {
        sourceChain: 'Ethereum',
        transfer: {
          gatewayActivityNonce: 1,
          from: `0x${'33'.repeat(20)}`,
          asset: 'Argon',
          to: transferAccount,
          amount: 1_000,
        },
      }),
    };

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicEvents: [newMiners] }, { extrinsicEvents: [transferSettled] }],
        specVersion: 156,
      }).accounts,
    ).toEqual([
      { address: minerAccount, mask: AccountActivityKind.MiningSeat },
      { address: fundingAccount, mask: AccountActivityKind.MiningSeat },
      { address: transferAccount, mask: AccountActivityKind.Crosschain },
    ]);
    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicEvents: [rewardCreated] }],
        specVersion: 115,
      }).accounts,
    ).toEqual([{ address: rewardAccount, mask: AccountActivityKind.MiningSeat }]);
  });

  it('retains Bitcoin lock ownership for lifecycle events that only name the UTXO', () => {
    const accountId = encodeAddress(new Uint8Array(32).fill(4));
    const created = {
      section: 'bitcoinLocks',
      method: 'BitcoinLockCreated',
      data: createHistoricalEventData(156, 'bitcoinLocks', 'BitcoinLockCreated', {
        utxoId: 9,
        vaultId: 7,
        liquidityPromised: 1_000,
        securitization: 1_000,
        lockedTargetPrice: 900,
        accountId,
        securityFee: 10,
      }),
    };
    const released = {
      section: 'bitcoinLocks',
      method: 'BitcoinSpentAfterRelease',
      data: createHistoricalEventData(156, 'bitcoinLocks', 'BitcoinSpentAfterRelease', {
        utxoId: 9,
        vaultId: 7,
      }),
    };
    const decoder = new AccountActivityDecoder();

    expect(
      decoder.decode({ eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [created] }], specVersion: 156 }),
    ).toMatchObject({
      bitcoinLocks: [{ utxoId: 9, mask: AccountActivityKind.BitcoinLock }],
      bitcoinLockOwners: [{ utxoId: 9, address: accountId }],
    });
    expect(
      decoder.decode({ eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [released] }], specVersion: 156 }),
    ).toMatchObject({
      accounts: [],
      bitcoinLocks: [{ utxoId: 9, mask: AccountActivityKind.BitcoinLock }],
      bitcoinLockOwners: [],
    });
  });

  it('indexes a terminated Lock by its current lock ID', () => {
    const terminated = {
      section: 'bitcoinLocks',
      method: 'BitcoinLockTerminated',
      data: createHistoricalEventData(159, 'bitcoinLocks', 'BitcoinLockTerminated', {
        lockId: 9,
        vaultId: 7,
        wasUtxoSpent: true,
        burnedArgons: 100,
      }),
    };

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [terminated] }],
        specVersion: 159,
      }).bitcoinLocks,
    ).toEqual([{ utxoId: 9, mask: AccountActivityKind.BitcoinLock }]);
  });

  it('learns Bitcoin lock ownership from later lifecycle events that identify the account', () => {
    const accountId = encodeAddress(new Uint8Array(32).fill(4));
    const ratcheted = {
      section: 'bitcoinLocks',
      method: 'BitcoinLockRatcheted',
      data: createHistoricalEventData(156, 'bitcoinLocks', 'BitcoinLockRatcheted', {
        utxoId: 9,
        vaultId: 7,
        liquidityPromised: 1_000,
        oldTargetPrice: 900,
        securityFee: 10,
        newTargetPrice: 950,
        amountBurned: 50,
        accountId,
      }),
    };

    expect(
      new AccountActivityDecoder().decode({
        eventGroups: [{ extrinsicIndex: 2, extrinsicEvents: [ratcheted] }],
        specVersion: 156,
      }),
    ).toMatchObject({
      accounts: [{ address: accountId, mask: AccountActivityKind.BitcoinLock }],
      bitcoinLocks: [{ utxoId: 9, mask: AccountActivityKind.BitcoinLock }],
      bitcoinLockOwners: [{ utxoId: 9, address: accountId }],
    });
  });

  it('indexes a Bitcoin UTXO event through the known lock owner', () => {
    const event = {
      section: 'bitcoinUtxos',
      method: 'UtxoVerified',
      data: createHistoricalEventData(157, 'bitcoinUtxos', 'UtxoVerified', {
        utxoId: 9,
        satoshisReceived: 10_000,
      }),
    };

    expect(
      new AccountActivityDecoder().decode({ eventGroups: [{ extrinsicEvents: [event] }], specVersion: 157 }),
    ).toMatchObject({
      accounts: [],
      bitcoinLocks: [{ utxoId: 9, mask: AccountActivityKind.BitcoinLock }],
    });
  });

  it('does not classify a legacy bond without Bitcoin backing as Bitcoin activity', () => {
    getOfflineRegistry().register({
      ArgonPrimitivesBondBondType: { _enum: ['Mining', 'Bitcoin'] },
      ArgonPrimitivesBondBondExpiration: { _enum: { ArgonBlock: 'u32', BitcoinBlock: 'u64' } },
    });

    const createBondData = (utxoId: number | null) => {
      return createHistoricalEventData(109, 'bonds', 'BondCreated', {
        vaultId: 4,
        bondId: 7,
        bondType: { Mining: null },
        bondedAccountId: encodeAddress(new Uint8Array(32).fill(5)),
        utxoId,
        amount: 1_000,
        expiration: { ArgonBlock: 10 },
      });
    };

    expect(classifyEvent({ section: 'bonds', method: 'BondCreated', data: createBondData(null) } as any)).toBe(0);
    expect(classifyEvent({ section: 'bonds', method: 'BondCreated', data: createBondData(9) } as any)).toBe(
      AccountActivityKind.BitcoinLock,
    );
  });
});

const vaultRevenueMethods = [
  'BidPoolDistributed',
  'CouldNotAllocateNextBidPool',
  'CouldNotBurnBidPool',
  'CouldNotDistributeBidPool',
  'LiquidityPoolRecordingError',
  'NextBidPoolAllocated',
  'TreasuryRecordingError',
  'VaultCollected',
  'VaultRevenueUncollected',
];
const vaultBitcoinMethods = [
  'FundLockCanceled',
  'FundsLocked',
  'LostBitcoinCompensated',
  'ObligationBaseFeeMaturationError',
  'ObligationCanceled',
  'ObligationCompleted',
  'ObligationCompletionError',
  'ObligationCreated',
  'ObligationModified',
];
const vaultPositionMethods = [
  'ArgonotSecuritizationSet',
  'ArgonotExitRequested',
  'ArgonotExitReleased',
  'SecuritizationExitRequested',
  'SecuritizationExitReleased',
  'BackfillSecuritizationReservedChanged',
  'CommittedArgonotsSet',
  'FundsReleased',
  'FundsScheduledForRelease',
  'ReservedSecuritizationSpaceChanged',
  'SecuritizationReturned',
  'VaultBondedArgonsChangeScheduled',
  'VaultBondedArgonsIncreased',
  'VaultClosed',
  'VaultCreated',
  'VaultMiningBondsChangeScheduled',
  'VaultMiningBondsIncreased',
  'VaultModified',
];
const ignoredVaultMethods = [
  'FundsReleasedError',
  'VaultBitcoinXpubChange',
  'VaultTermsChangeScheduled',
  'VaultTermsChanged',
];
const indexedBitcoinLockMethods = [
  'BitcoinCosignPastDue',
  'BitcoinLockBackfillChanged',
  'BitcoinLockFlexibleChanged',
  'BitcoinLockBurned',
  'BitcoinLockCreated',
  'BitcoinLockRatcheted',
  'BitcoinLockResecuritized',
  'BitcoinLockGuaranteeSet',
  'BitcoinLockRolloverRequested',
  'BitcoinLockRolloverAccepted',
  'BitcoinLockRolloverCancelled',
  'BitcoinLockRolloverExpired',
  'BitcoinLockRolledOver',
  'BitcoinLockTerminated',
  'BitcoinSpentAfterRelease',
  'BitcoinUtxoCosignRequested',
  'BitcoinUtxoCosigned',
  'OrphanedUtxoCosigned',
  'OrphanedUtxoReceived',
  'OrphanedUtxoReleaseRequested',
  'SecuritizationIncreased',
  'UtxoFundedFromCandidate',
];
const ignoredBitcoinLockMethods = [
  'BitcoinLockRolloverSettlementError',
  'CosignOverdueError',
  'LockExpirationError',
  'OrphanedUtxoCleanupScheduleOverflow',
  'OrphanedUtxoExpirationError',
];
const indexedBitcoinUtxoMethods = ['UtxoDetected', 'UtxoUnwatched', 'UtxoVerified'];
const ignoredBitcoinUtxoMethods = [
  'UtxoDetectedError',
  'UtxoExpiredError',
  'UtxoRejected',
  'UtxoRejectedError',
  'UtxoSpent',
  'UtxoSpentError',
  'UtxoVerifiedError',
];
const treasuryBondMethods = [
  'BondLotEarningsBackfilled',
  'BondLotBackfillChanged',
  'BondLotFlexibilityChanged',
  'BondLotPurchased',
  'BondLotReleased',
  'BondLotReleaseScheduled',
  'CouldNotReleaseBondLot',
  'EncumberedBondMicrogonsBurned',
  'FrameVaultCapitalLocked',
];
const treasuryVaultMethods = [
  'BackfillBondsReservedChanged',
  'ErrorRefundingTreasuryCapital',
  'NextBidPoolCapitalLocked',
  'RefundedTreasuryCapital',
  'ReservedBondSpaceChanged',
  'VaultFunderAllocation',
  'VaultOperatorPrebond',
];
const treasuryRevenueMethods = [
  'BidPoolDistributed',
  'CouldNotBurnBidPool',
  'CouldNotDistributeBidPool',
  'CouldNotFundTreasury',
];
const ignoredTreasuryMethods = [
  // Global reward configuration and burn failures do not change account custody.
  'RewardEconomicsConfigured',
  'RewardReservesUpdated',
  'CouldNotBurnRewardAllocation',
  'CouldNotSettleBondCollateral',
  'CouldNotDistributeEarningsToArgonotBondLot',
  'CouldNotDistributeEarningsToBondLot',
  'CouldNotTransferToTreasuryReserves',
  'FrameEarningsDistributed',
  'FrameEarningsAllocated',
  'CouldNotFundBidPool',
  'CouldNotFundReserveTopup',
  'RewardTaperingPolicyConfigured',
];
