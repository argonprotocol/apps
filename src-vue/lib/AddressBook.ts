import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { type ArgonCurrentQueryClient, Mining, raceWithTimeout } from '@argonprotocol/apps-core';
import { u8aToString } from '@polkadot/util';
import type { IMemberInvite } from '@argonprotocol/apps-router';
import type { Db } from './Db.ts';
import type { WalletKeys } from './WalletKeys.ts';
import type { IContactRecord } from './db/ContactsTable.ts';

export class AddressBook {
  public data = {
    contacts: [] as IContactRecord[],
    isLoaded: false,
    loadError: undefined as string | undefined,
  };

  private loadPromise?: Promise<void>;
  private ownAddresses = new Set<string>();

  constructor(
    private readonly dbPromise: Promise<Db>,
    private readonly walletKeys: WalletKeys,
    private readonly getClient: () => Promise<ArgonCurrentQueryClient>,
    private readonly getInvites: () => readonly IMemberInvite[] = () => [],
  ) {}

  public get ownAddress(): string {
    return this.walletKeys.defaultArgonAddress;
  }

  public load(): Promise<void> {
    if (this.data.isLoaded) return Promise.resolve();
    if (this.loadPromise) return this.loadPromise;
    this.data.loadError = undefined;
    this.loadPromise = (async () => {
      try {
        const db = await this.dbPromise;
        const [contacts, subaccounts] = await Promise.all([
          db.contactsTable.fetchAll(),
          this.walletKeys.getMiningBotSubaccounts(),
        ]);
        this.ownAddresses = new Set(Object.keys(subaccounts).map(addressKey));
        this.data.contacts = contacts;
        this.data.isLoaded = true;
      } catch (error) {
        this.data.loadError = 'Could not load your contacts. Please try again.';
        throw error;
      } finally {
        this.loadPromise = undefined;
      }
    })();
    return this.loadPromise;
  }

  public async lookupContact(
    address: string,
  ): Promise<Partial<Pick<IContactRecord, 'address' | 'miningAddress' | 'name' | 'upstreamName'>>> {
    try {
      address = normalizeAddress(address.trim());
    } catch {
      throw new Error('Enter a valid Argon address.');
    }

    return raceWithTimeout(
      (async () => {
        const client = await this.getClient();
        const queries = client.query.operationalAccounts;
        let fundingAddress: string | undefined;
        let profile = await queries.operationalAccounts(address);
        if (!profile) {
          const owner = await queries.operationalAccountBySubAccount(address);
          if (owner) profile = await queries.operationalAccounts(owner);
        }
        if (!profile) {
          fundingAddress = await Mining.fetchMiningFundingAccount(address, client);
          if (fundingAddress && fundingAddress !== address) {
            profile = await queries.operationalAccounts(fundingAddress);
            if (!profile) {
              const owner = await queries.operationalAccountBySubAccount(fundingAddress);
              if (owner) profile = await queries.operationalAccounts(owner);
            }
          }
        }
        if (!profile) {
          const name = this.getInviteName(address, fundingAddress);
          return name ? { name } : {};
        }

        const upstream = profile.upstreamAccount
          ? await queries.operationalAccounts(profile.upstreamAccount)
          : undefined;
        return {
          address: normalizeAddress(profile.vaultAccount),
          miningAddress: normalizeAddress(profile.miningAccount),
          name: (profile.name && u8aToString(profile.name).trim()) || this.getInviteName(profile.vaultAccount, address),
          upstreamName: upstream?.name ? u8aToString(upstream.name).trim() || undefined : undefined,
        };
      })().catch(cause => {
        throw new Error('Could not look up names. Please try again.', { cause });
      }),
      10_000,
      () => {
        throw new Error('Profile lookup timed out. Please try again.');
      },
    );
  }

  public async saveContact({
    name,
    address,
    miningAddress,
    upstreamName,
    previousAddress,
  }: Pick<IContactRecord, 'name' | 'address' | 'miningAddress' | 'upstreamName'> & {
    previousAddress?: string;
  }): Promise<void> {
    name = name.trim();
    if (!name) throw new Error('Enter a contact name.');
    try {
      address = normalizeAddress(address.trim());
      miningAddress = miningAddress?.trim() ? normalizeAddress(miningAddress.trim()) : undefined;
      if (previousAddress) previousAddress = normalizeAddress(previousAddress);
    } catch {
      throw new Error('Enter a valid Argon address.');
    }

    await this.load();
    if (this.isOwnAddress(address, miningAddress)) throw new Error('Your address is already listed as You.');
    const previous = this.data.contacts.find(contact => contact.address === previousAddress);
    if (previousAddress && !previous) throw new Error('This contact no longer exists. Reopen the address book.');
    const db = await this.dbPromise;
    let contact: IContactRecord | undefined;
    try {
      const now = new Date();
      contact = await db.contactsTable.save(
        {
          name,
          address,
          miningAddress,
          upstreamName: upstreamName?.trim() || undefined,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
        },
        { previousAddress },
      );
    } catch (cause) {
      throw new Error('Could not save the contact. Please try again.', { cause });
    }
    if (!contact) throw new Error('One of these addresses is already in your address book.');
    this.data.contacts = previousAddress
      ? this.data.contacts.map(existing => (existing.address === previousAddress ? contact : existing))
      : [...this.data.contacts, contact];
  }

  public getName(address: string, fallbackAddress?: string): string | undefined {
    if (this.isOwnAddress(address, fallbackAddress)) return 'You';
    return this.getContact(address, fallbackAddress)?.name ?? this.getInviteName(address, fallbackAddress);
  }

  public getContact(address: string, fallbackAddress?: string): IContactRecord | undefined {
    const key = addressKey(address);
    return (
      this.data.contacts.find(contact => contact.address === key || contact.miningAddress === key) ??
      (fallbackAddress ? this.getContact(fallbackAddress) : undefined)
    );
  }

  public isOwnAddress(address: string, fallbackAddress?: string): boolean {
    const key = addressKey(address);
    return (
      key === addressKey(this.ownAddress) ||
      key === addressKey(this.walletKeys.miningBotAddress) ||
      this.ownAddresses.has(key) ||
      (fallbackAddress !== undefined && this.isOwnAddress(fallbackAddress))
    );
  }

  private getInviteName(address: string, fallbackAddress?: string): string | undefined {
    const key = addressKey(address);
    const name = this.getInvites()
      .find(invite =>
        [invite.defaultAccountId, invite.operationalAccountId].some(
          accountId => accountId && addressKey(accountId) === key,
        ),
      )
      ?.name.trim();
    if (name) return name;
    if (fallbackAddress) return this.getInviteName(fallbackAddress);
  }
}

function normalizeAddress(address: string): string {
  const accountId = decodeAddress(address);
  if (accountId.length !== 32) throw new Error('Expected an Argon account.');
  return encodeAddress(accountId);
}

function addressKey(address: string): string {
  try {
    return normalizeAddress(address);
  } catch {
    return address;
  }
}
