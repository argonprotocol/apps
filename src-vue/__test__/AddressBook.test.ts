import './helpers/mocks.ts';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { reactive, nextTick, watchEffect, shallowRef } from 'vue';
import type { IMemberInvite } from '@argonprotocol/apps-router';
import { cryptoWaitReady, encodeAddress } from '@polkadot/util-crypto';
import { Accountset, type ArgonCurrentQueryClient } from '@argonprotocol/apps-core';
import { getOfflineRegistry, type PalletOperationalAccountsOperationalAccount } from '@argonprotocol/mainchain';
import type { Option } from '@polkadot/types';
import type { AccountId32 } from '@polkadot/types/interfaces';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { AddressBook } from '../lib/AddressBook.ts';
import { createTestDb, createTestDbAtMigration } from './helpers/db.ts';
import { createTestWallet } from './helpers/wallet.ts';
import { decodeWalletActivity } from '../lib/TransactionDetails.ts';
import type { IWalletActivityRecord } from '../lib/WalletActivity.ts';

const getClient = vi.fn<() => Promise<ArgonCurrentQueryClient>>().mockRejectedValue(new Error('Unexpected chain read'));

beforeAll(async () => {
  await cryptoWaitReady();
});

afterEach(() => vi.useRealTimers());

it('adds Contacts to an existing database, publishes saved names, and restores them after restart', async () => {
  const { db, migrateToLatest } = await createTestDbAtMigration(48);
  const keys = createTestWallet('//Alice').walletKeys;
  const contactAddress = encodeAddress(new Uint8Array(32).fill(23));
  const miningAddress = encodeAddress(new Uint8Array(32).fill(30));
  const invites = shallowRef<IMemberInvite[]>([]);
  try {
    await db.configTable.insertOrReplace({ returnMetric: '"APR"' });
    await migrateToLatest();
    const book = new AddressBook(Promise.resolve(db), keys, getClient, () => invites.value);
    book.data = reactive(book.data);
    await book.load();
    expect(book.getName(keys.defaultArgonAddress)).toBe('You');
    expect(book.getName(keys.miningBotAddress)).toBe('You');
    expect(book.getName(Accountset.createMiningSubaccount(keys.miningBotAddress, 0))).toBe('You');
    expect(book.data.contacts).toEqual([]);

    const transfer: IWalletActivityRecord = {
      id: 'synthetic-transfer',
      source: 'walletTransfer',
      activityType: 'transfer',
      walletAddress: keys.defaultArgonAddress,
      extrinsicIndex: 0,
      isFinalized: true,
      amount: -25n,
      otherParty: contactAddress,
    };
    let visibleName: string | undefined;
    let visibleTitle: string | undefined;
    const stop = watchEffect(() => {
      visibleName = book.getName(contactAddress);
      visibleTitle = decodeWalletActivity(transfer, keys, [keys.defaultArgonAddress], book).title;
    });
    expect(visibleName).toBeUndefined();
    expect(visibleTitle).toContain(contactAddress.slice(0, 6));
    invites.value = [
      {
        id: 1,
        name: 'Invited Member',
        fromName: 'Synthetic Operator',
        inviteCode: 'synthetic-member',
        defaultAccountId: encodeAddress(new Uint8Array(32).fill(23), 0),
        operationalAccountId: encodeAddress(new Uint8Array(32).fill(34)),
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
      },
    ];
    await nextTick();
    expect(visibleName).toBe('Invited Member');
    expect(visibleTitle).toContain('Invited Member');
    expect(book.getName(invites.value[0].operationalAccountId!)).toBe('Invited Member');
    expect(book.getName(miningAddress, contactAddress)).toBe('Invited Member');
    await book.saveContact({
      name: '  Test Contact  ',
      address: ` ${encodeAddress(new Uint8Array(32).fill(23), 0)} `,
      miningAddress: encodeAddress(new Uint8Array(32).fill(30), 0),
      upstreamName: 'Synthetic Contact Upstream',
    });
    await nextTick();
    expect(visibleName).toBe('Test Contact');
    expect(visibleTitle).toContain('Test Contact');
    invites.value = [{ ...invites.value[0], name: 'Renamed Invite' }];
    await nextTick();
    expect(visibleName).toBe('Test Contact');
    expect(book.getName(Accountset.createMiningSubaccount(miningAddress, 0), miningAddress)).toBe('Test Contact');
    expect(book.getContact(encodeAddress(new Uint8Array(32).fill(23), 0))?.upstreamName).toBe(
      'Synthetic Contact Upstream',
    );
    expect(book.getContact(encodeAddress(new Uint8Array(32).fill(30), 0))?.upstreamName).toBe(
      'Synthetic Contact Upstream',
    );
    expect(book.getContact(Accountset.createMiningSubaccount(miningAddress, 0), miningAddress)?.upstreamName).toBe(
      'Synthetic Contact Upstream',
    );
    await book.saveContact({
      previousAddress: contactAddress,
      address: contactAddress,
      miningAddress,
      name: 'Updated Contact',
    });
    await nextTick();
    expect(visibleName).toBe('Updated Contact');
    expect(visibleTitle).toContain('Updated Contact');
    stop();

    const restarted = new AddressBook(Promise.resolve(db), keys, getClient);
    await restarted.load();
    expect(restarted.getName(contactAddress)).toBe('Updated Contact');
    expect(restarted.getName(miningAddress)).toBe('Updated Contact');
    expect(decodeWalletActivity({ ...transfer, otherParty: miningAddress }, keys, [], restarted).title).toContain(
      'Updated Contact',
    );
    expect(restarted.data.contacts).toEqual([
      expect.objectContaining({
        address: contactAddress,
        miningAddress,
        name: 'Updated Contact',
        createdAt: expect.any(Date),
      }),
    ]);
    expect((await db.configTable.fetchAllAsObject()).returnMetric).toBe('"APR"');
  } finally {
    await db.close();
  }
});

it('retains committed contacts through a failed save and retries without duplicate accounts', async () => {
  const db = await createTestDb();
  const keys = createTestWallet('//Alice').walletKeys;
  const firstAddress = encodeAddress(new Uint8Array(32).fill(24));
  const nextAddress = encodeAddress(new Uint8Array(32).fill(25));
  const miningAddress = encodeAddress(new Uint8Array(32).fill(30));
  const book = new AddressBook(Promise.resolve(db), keys, getClient);
  try {
    await book.saveContact({ name: 'First Contact', address: firstAddress, miningAddress });
    await db.sql.execute(
      "CREATE TRIGGER RejectContacts BEFORE INSERT ON Contacts BEGIN SELECT RAISE(ABORT, 'Synthetic write failure'); END",
    );
    await expect(book.saveContact({ name: 'Next Contact', address: nextAddress })).rejects.toThrow('Could not save');
    expect(book.getName(firstAddress)).toBe('First Contact');
    expect(book.getName(nextAddress)).toBeUndefined();
    expect(await db.contactsTable.fetchAll()).toHaveLength(1);

    await db.sql.execute('DROP TRIGGER RejectContacts');
    await db.sql.execute(
      "CREATE TRIGGER RejectContactUpdates BEFORE UPDATE ON Contacts BEGIN SELECT RAISE(ABORT, 'Synthetic write failure'); END",
    );
    await expect(
      book.saveContact({ previousAddress: firstAddress, address: firstAddress, name: 'Unsaved edit' }),
    ).rejects.toThrow('Could not save');
    expect(book.getName(miningAddress)).toBe('First Contact');
    expect((await db.contactsTable.fetchAll())[0].name).toBe('First Contact');
    await db.sql.execute('DROP TRIGGER RejectContactUpdates');
    await book.saveContact({ name: 'Next Contact', address: nextAddress });
    const duplicate = encodeAddress(new Uint8Array(32).fill(25), 0);
    await expect(book.saveContact({ name: 'Duplicate', address: duplicate })).rejects.toThrow(
      'already in your address book',
    );
    expect(book.getName(duplicate)).toBe('Next Contact');
    await expect(book.saveContact({ name: 'Duplicate miner', address: nextAddress, miningAddress })).rejects.toThrow(
      'already in your address book',
    );
    await expect(book.saveContact({ name: 'Duplicate wallet', address: miningAddress })).rejects.toThrow(
      'already in your address book',
    );
    await expect(
      book.saveContact({
        name: 'Duplicate role',
        address: encodeAddress(new Uint8Array(32).fill(31)),
        miningAddress: firstAddress,
      }),
    ).rejects.toThrow('already in your address book');
    await expect(
      book.saveContact({ name: 'Conflicting edit', previousAddress: nextAddress, address: nextAddress, miningAddress }),
    ).rejects.toThrow('already in your address book');
    expect(book.getName(miningAddress)).toBe('First Contact');
    expect(book.getName(nextAddress)).toBe('Next Contact');
    expect(await db.contactsTable.fetchAll()).toHaveLength(2);
    await expect(book.saveContact({ name: 'Me', address: keys.defaultArgonAddress })).rejects.toThrow(
      'already listed as You',
    );
    await expect(
      book.saveContact({
        name: 'My miner',
        address: encodeAddress(new Uint8Array(32).fill(31)),
        miningAddress: keys.miningBotAddress,
      }),
    ).rejects.toThrow('already listed as You');
    await expect(book.saveContact({ name: ' ', address: nextAddress })).rejects.toThrow('Enter a contact name');
    await expect(book.saveContact({ name: 'Invalid', address: 'invalid-address' })).rejects.toThrow(
      'valid Argon address',
    );
    await expect(book.saveContact({ name: 'Ethereum', address: `0x${'11'.repeat(20)}` })).rejects.toThrow(
      'valid Argon address',
    );

    const restarted = new AddressBook(Promise.resolve(db), keys, getClient);
    await restarted.load();
    expect(restarted.getName(firstAddress)).toBe('First Contact');
    expect(restarted.getName(nextAddress)).toBe('Next Contact');
    expect(restarted.data.contacts).toHaveLength(2);
  } finally {
    await db.close();
  }
});

it('retries an unavailable contact load and keeps a single record for concurrent duplicate additions', async () => {
  const db = await createTestDb();
  const keys = createTestWallet('//Alice').walletKeys;
  const book = new AddressBook(Promise.resolve(db), keys, getClient);
  const address = encodeAddress(new Uint8Array(32).fill(26));
  try {
    await db.sql.execute('ALTER TABLE Contacts RENAME TO UnavailableContacts');
    await expect(book.load()).rejects.toThrow();
    expect(book.data.isLoaded).toBe(false);
    expect(book.data.loadError).toContain('Could not load');
    expect(book.getName(keys.defaultArgonAddress)).toBe('You');
    await db.sql.execute('ALTER TABLE UnavailableContacts RENAME TO Contacts');
    await book.load();
    expect(book.data.isLoaded).toBe(true);
    expect(book.data.loadError).toBeUndefined();
    const results = await Promise.allSettled([
      book.saveContact({ name: 'Contact A', address, miningAddress: encodeAddress(new Uint8Array(32).fill(30)) }),
      book.saveContact({
        name: 'Contact B',
        address: encodeAddress(new Uint8Array(32).fill(27)),
        miningAddress: encodeAddress(new Uint8Array(32).fill(30)),
      }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(book.data.contacts).toHaveLength(1);
    expect(await db.contactsTable.fetchAll()).toHaveLength(1);
  } finally {
    await db.close();
  }
});

it('retains saved contacts and resolves registered role addresses before saving editable profile names', async () => {
  const db = await createTestDb();
  const keys = createTestWallet('//Alice').walletKeys;
  const [operator, vault, miner, upstream, earlier, unknown] = [31, 32, 33, 34, 35, 36].map(byte =>
    encodeAddress(new Uint8Array(32).fill(byte)),
  );
  const registry = getOfflineRegistry();
  const profiles = new Map([
    [
      operator,
      registry.createType<Option<PalletOperationalAccountsOperationalAccount>>(
        'Option<PalletOperationalAccountsOperationalAccount>',
        {
          name: 'ExampleOperator',
          vaultAccount: vault,
          miningAccount: miner,
          upstreamAccount: upstream,
        },
      ),
    ],
    [
      upstream,
      registry.createType<Option<PalletOperationalAccountsOperationalAccount>>(
        'Option<PalletOperationalAccountsOperationalAccount>',
        {
          name: 'ExampleUpstream',
          vaultAccount: upstream,
          miningAccount: upstream,
        },
      ),
    ],
  ]);
  const operationalAccounts = vi.fn(
    async (address: string) =>
      profiles.get(address) ??
      registry.createType<Option<PalletOperationalAccountsOperationalAccount>>(
        'Option<PalletOperationalAccountsOperationalAccount>',
      ),
  );
  const operationalAccountBySubAccount = vi.fn(async (address: string) =>
    registry.createType<Option<AccountId32>>('Option<AccountId32>', [vault, miner].includes(address) ? operator : null),
  );
  const bidAddress = Accountset.createMiningSubaccount(miner, 0);
  const registration = registry.createType('ArgonPrimitivesBlockSealMiningRegistration', {
    accountId: bidAddress,
    externalFundingAccount: miner,
    bid: 100_000n,
  });
  let bidSource: 'auction' | 'pending' | 'active' | 'none' = 'auction';
  const client = runtimeClient({
    registry,
    query: {
      operationalAccounts: { operationalAccounts, operationalAccountBySubAccount },
      miningSlot: {
        bidsForNextSlotCohort: async () =>
          registry.createType(
            'Vec<ArgonPrimitivesBlockSealMiningRegistration>',
            bidSource === 'auction' ? [registration] : [],
          ),
        pendingBids: async (address: string) =>
          registry.createType(
            'Option<PalletMiningSlotPendingBid>',
            bidSource === 'pending' && address === bidAddress
              ? { funding: miner, miner: bidAddress, registration }
              : null,
          ),
        accountIndexLookup: async (address: string) =>
          registry.createType('Option<(u64,u32)>', bidSource === 'active' && address === bidAddress ? [120, 0] : null),
        minersByCohort: async () =>
          registry.createType('Vec<ArgonPrimitivesBlockSealMiningRegistration>', [registration]),
      },
    },
  }) as unknown as ArgonCurrentQueryClient;
  const loadClient = vi.fn(async () => client);
  const invites: IMemberInvite[] = [vault, unknown].map((address, index) => ({
    id: index + 1,
    name: index === 0 ? 'Invited Operator' : 'Invited Member',
    fromName: 'Synthetic Operator',
    inviteCode: `synthetic-lookup-${index}`,
    defaultAccountId: encodeAddress(address, 0),
    operationalAccountId: index === 0 ? operator : undefined,
    createdAt: new Date('2026-08-01T00:00:00.000Z'),
  }));
  try {
    await db.execute('INSERT INTO Contacts (address, name) VALUES (?, ?)', [earlier, 'Earlier Contact']);
    const book = new AddressBook(Promise.resolve(db), keys, loadClient, () => invites);
    book.data = reactive(book.data);
    await book.load();
    expect(book.data.contacts).toEqual([expect.objectContaining({ address: earlier, name: 'Earlier Contact' })]);
    expect(book.data.contacts[0].upstreamName).toBeUndefined();
    expect(loadClient).not.toHaveBeenCalled();
    for (const address of [operator, vault, miner]) {
      const readsBefore = operationalAccounts.mock.calls.length + operationalAccountBySubAccount.mock.calls.length;
      expect(await book.lookupContact(address)).toEqual({
        address: vault,
        miningAddress: miner,
        name: 'ExampleOperator',
        upstreamName: 'ExampleUpstream',
      });
      const readsAfter = operationalAccounts.mock.calls.length + operationalAccountBySubAccount.mock.calls.length;
      expect(readsAfter - readsBefore).toBe(address === operator ? 2 : 4);
    }
    expect(await book.lookupContact(upstream)).toEqual({
      address: upstream,
      miningAddress: upstream,
      name: 'ExampleUpstream',
      upstreamName: undefined,
    });
    expect(await book.lookupContact(unknown)).toEqual({ name: 'Invited Member' });
    expect(await book.lookupContact(encodeAddress(new Uint8Array(32).fill(37)))).toEqual({});
    for (const source of ['auction', 'pending', 'active'] as const) {
      bidSource = source;
      expect(await book.lookupContact(bidAddress)).toEqual({
        address: vault,
        miningAddress: miner,
        name: 'ExampleOperator',
        upstreamName: 'ExampleUpstream',
      });
      expect(book.data.contacts).toEqual([expect.objectContaining({ address: earlier, name: 'Earlier Contact' })]);
    }
    bidSource = 'none';
    expect(await book.lookupContact(bidAddress)).toEqual({});

    let visibleUpstream: string | undefined;
    const stop = watchEffect(
      () => (visibleUpstream = book.data.contacts.find(contact => contact.address === vault)?.upstreamName),
    );
    const resolved = await book.lookupContact(encodeAddress(new Uint8Array(32).fill(32), 0));
    await book.saveContact({ address: vault, name: 'My local name', upstreamName: ` ${resolved.upstreamName} ` });
    await nextTick();
    expect(visibleUpstream).toBe('ExampleUpstream');
    expect(book.getName(vault)).toBe('My local name');
    stop();
    const restarted = new AddressBook(Promise.resolve(db), keys, loadClient);
    await restarted.load();
    expect(restarted.data.contacts).toContainEqual(
      expect.objectContaining({ address: vault, name: 'My local name', upstreamName: 'ExampleUpstream' }),
    );

    const callsBeforeInvalidInput = loadClient.mock.calls.length;
    await expect(book.lookupContact('invalid')).rejects.toThrow('valid Argon address');
    expect(loadClient).toHaveBeenCalledTimes(callsBeforeInvalidInput);
    operationalAccounts.mockRejectedValueOnce(new Error('Synthetic network failure'));
    await expect(book.lookupContact(operator)).rejects.toThrow();
    expect(book.getName(vault)).toBe('My local name');
    expect(await book.lookupContact(operator)).toEqual({
      address: vault,
      miningAddress: miner,
      name: 'ExampleOperator',
      upstreamName: 'ExampleUpstream',
    });
    profiles.set(
      operator,
      registry.createType<Option<PalletOperationalAccountsOperationalAccount>>(
        'Option<PalletOperationalAccountsOperationalAccount>',
        { name: '   ', vaultAccount: vault, miningAccount: miner, upstreamAccount: upstream },
      ),
    );
    expect(await book.lookupContact(miner)).toEqual({
      address: vault,
      miningAddress: miner,
      name: 'Invited Operator',
      upstreamName: 'ExampleUpstream',
    });
    expect(book.getName(vault)).toBe('My local name');
    expect((await db.contactsTable.fetchAll()).map(contact => contact.name)).toEqual([
      'Earlier Contact',
      'My local name',
    ]);
  } finally {
    await db.close();
  }
});

it('ends an unavailable profile lookup with a retryable timeout', async () => {
  const db = await createTestDb();
  const keys = createTestWallet('//Alice').walletKeys;
  const book = new AddressBook(Promise.resolve(db), keys, () => new Promise(() => undefined));
  vi.useFakeTimers();
  try {
    const result = expect(book.lookupContact(encodeAddress(new Uint8Array(32).fill(37)))).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
  } finally {
    await db.close();
  }
});
