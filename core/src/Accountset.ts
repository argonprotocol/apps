import {
  createMiningBidCommitment,
  getOfflineRegistry,
  Keyring,
  MICROGONS_PER_ARGON,
  type SubmittableExtrinsic,
  u8aToHex,
} from '@argonprotocol/mainchain';
import { blake2AsU8a, ed25519DeriveHard, keyExtractSuri, mnemonicToMiniSecret } from '@polkadot/util-crypto';
import { DEV_PHRASE } from '@polkadot/keyring';
import { HttpProvider } from '@polkadot/rpc-provider';
import { Mining } from './Mining.js';
import { TxSubmitter } from './TxSubmitter.js';
import type { TxSigner } from './TxSigner.js';
import type { ArgonClient, ArgonCurrentQueryClient, ArgonQueryClient } from './MainchainClients.js';

export type SubaccountRange = readonly number[];

export interface ISubaccountMiner {
  address: string;
  subaccountIndex: number;
  seat?: IMiningIndex;
  isLastDay: boolean;
}

const registry = getOfflineRegistry();

export interface IMiningIndex {
  startingFrameId: number;
  index: number;
  bidAmount: bigint;
}

export const MINING_BID_PROXY_FEE_FLOAT = 1n * BigInt(MICROGONS_PER_ARGON);
// Leave room to commit and reveal without spending the capital reserved for the maximum.
export const MINING_BID_FEE_RESERVE = 2n * MINING_BID_PROXY_FEE_FLOAT;

export type MiningBidProxySetupMetadata = {
  fundingAccountId: string;
  proxyAccountId: string;
  phase?: 'register' | 'fund';
};

export type MiningBidProxySetupPlan =
  | { kind: 'ready' }
  | { kind: 'insufficientFunds'; error: string }
  | {
      kind: 'tx';
      steps: { tx: SubmittableExtrinsic; metadata: MiningBidProxySetupMetadata }[];
    };

export type AccountsetOptions = {
  client: ArgonClient;
  subaccountRange?: SubaccountRange;
  sessionMiniSecretOrMnemonic?: string;
  name?: string;
} & (
  | {
      txSubmitter: TxSigner;
      fundingAccountId?: string;
      isProxy?: false;
    }
  | {
      txSubmitter: TxSigner;
      fundingAccountId: string;
      isProxy: true;
    }
);

export class Accountset {
  public txSigner: TxSigner;
  public isProxy = false;
  public fundingAccountId: string;
  public subAccountsByAddress: {
    [address: string]: { index: number };
  } = {};
  public readonly client: ArgonClient;

  public sessionMiniSecretOrMnemonic: string | undefined;

  constructor(options: AccountsetOptions) {
    this.txSigner = options.txSubmitter;
    this.isProxy = options.isProxy ?? false;
    this.fundingAccountId = options.fundingAccountId ?? options.txSubmitter.address;
    this.sessionMiniSecretOrMnemonic = options.sessionMiniSecretOrMnemonic;
    this.client = options.client;
    const defaultRange = options.subaccountRange ?? getRange();
    for (const i of defaultRange) {
      const hashedAccount = Accountset.createMiningSubaccount(this.fundingAccountId, i);
      this.subAccountsByAddress[hashedAccount] = { index: i };
    }
  }

  public static createMiningSubaccount(address: string, index: number): string {
    const address32 = registry.createType('AccountId32', address).toU8a();
    const index16 = registry.createType('u16', index).toU8a();
    const bytes = Uint8Array.from([...address32, ...index16]);
    const hash = blake2AsU8a(bytes, 256);
    return registry.createType('AccountId32', hash).toHuman();
  }

  public async accountMicronots(blockHash?: Uint8Array): Promise<bigint> {
    const client = this.client;
    const api = blockHash ? await client.at(blockHash) : client;
    const accountData = await api.query.ownership.account(this.fundingAccountId);

    return accountData.free;
  }

  public async balance(blockHash?: Uint8Array): Promise<bigint> {
    const client = this.client;
    const api = blockHash ? await client.at(blockHash) : client;
    const accountData = await api.query.system.account(this.fundingAccountId);

    return accountData.data.free;
  }

  public async getAvailableMinerAccounts(
    maxSeats: number,
    miningSeats?: Awaited<ReturnType<Accountset['miningSeatsAndBids']>>,
  ): Promise<{ index: number; isRebid: boolean; address: string }[]> {
    miningSeats ??= await this.miningSeatsAndBids();
    const subaccountRange = [];
    for (const seat of miningSeats) {
      if (seat.hasWinningBid) {
        continue;
      }
      if (seat.isLastDay || seat.seat === undefined) {
        subaccountRange.push({
          index: seat.subaccountIndex,
          isRebid: seat.seat !== undefined,
          address: seat.address,
        });
        if (subaccountRange.length >= maxSeats) {
          break;
        }
      }
    }
    return subaccountRange;
  }

  public async loadRegisteredMiners(api: ArgonQueryClient): Promise<ISubaccountMiner[]> {
    const addressToMiningIndex = await Mining.fetchMiningSeatsForAccount(this.fundingAccountId, api);

    return Object.entries(this.subAccountsByAddress).map(([address, { index }]) => {
      return {
        ...addressToMiningIndex[address],
        address,
        // this can be -1 if the miner was registered in older version where subaccounts were calculated differently
        subaccountIndex: index ?? -1,
      };
    });
  }

  public async miningSeatsAndBids(api?: ArgonQueryClient): Promise<
    (ISubaccountMiner & {
      hasWinningBid: boolean;
      bidAmount?: bigint;
    })[]
  > {
    const client = this.client;
    api ??= client;
    const miners = (await this.loadRegisteredMiners(api)).map(x => {
      return { ...x, hasWinningBid: false };
    });

    const nextCohort = await Mining.fetchWinningBids(api);
    for (const bid of nextCohort) {
      if (bid.fundingAddress === this.fundingAccountId && bid.address !== this.fundingAccountId) {
        const address = bid.address;
        const existing = miners.find(x => x.address === address);
        const details = {
          hasWinningBid: true,
          bidAmount: bid.microgonsPerSeat,
          address,
          isLastDay: !!existing,
        };
        if (existing) {
          Object.assign(existing, details);
        } else {
          miners.push({
            ...details,
            subaccountIndex: this.subAccountsByAddress[address]?.index ?? Number.NaN,
          });
        }
      }
    }

    return miners;
  }

  public async registerKeys(url: string) {
    const keys = this.keys();

    // Keystore RPCs do not require runtime metadata or an available chain-state snapshot.
    const provider = new HttpProvider(url.replace(/^ws/, 'http'));

    try {
      for (const [name, key] of Object.entries(keys)) {
        console.log('Registering key', name, key.publicKey);
        await provider.send('author_insertKey', [name, key.privateKey, key.publicKey]);

        const saved = await provider.send<boolean>('author_hasKey', [key.publicKey, name]);
        if (!saved) {
          console.error('Failed to register key', name, key.publicKey);
          throw new Error(`Failed to register ${name} key ${key.publicKey}`);
        }

        console.log(`Registered ${name} key`);
      }
    } finally {
      await provider.disconnect();
    }
  }

  public keys(keysVersion?: number): {
    gran: { privateKey: string; publicKey: string; rawPublicKey: Uint8Array };
    seal: { privateKey: string; publicKey: string; rawPublicKey: Uint8Array };
  } {
    const version = keysVersion ?? 0;
    const seed = this.sessionMiniSecretOrMnemonic;
    if (!seed) {
      throw new Error('Keys Mnemonic must be set to register keys.');
    }
    const blockSealKey = `${seed}//block-seal//${version}`;
    const granKey = `${seed}//grandpa//${version}`;
    const blockSealAccount = new Keyring().createFromUri(blockSealKey, {
      type: 'ed25519',
    });
    const grandpaAccount = new Keyring().createFromUri(granKey, {
      type: 'ed25519',
    });
    return {
      seal: {
        privateKey: blockSealKey,
        publicKey: u8aToHex(blockSealAccount.publicKey),
        rawPublicKey: blockSealAccount.publicKey,
      },
      gran: {
        privateKey: granKey,
        publicKey: u8aToHex(grandpaAccount.publicKey),
        rawPublicKey: grandpaAccount.publicKey,
      },
    };
  }

  /**
   * Create but don't submit a mining bid transaction.
   * @param options
   */
  public async createMiningBidTx(options: {
    subaccounts: { address: string }[];
    bidAmount: bigint;
    frameId?: number;
    maxBid?: bigint;
  }) {
    const { bidAmount, subaccounts, frameId, maxBid } = options;
    const client = this.client;
    const keys = this.keys();
    const authorityKeys = { grandpa: keys.gran.rawPublicKey, blockSealAuthority: keys.seal.rawPublicKey };
    const calls = subaccounts.map(({ address }) => {
      let maxHash: string | undefined;
      if (maxBid !== undefined && maxBid > bidAmount && frameId !== undefined) {
        maxHash = this.miningBidCommitment({ address, bidAmount, maxBid, frameId }).maxHash;
      }

      return Mining.createBidTx(client, { bidAmount, keys: authorityKeys, address, frameId, maxHash });
    });

    return this.createMiningBidSubmitter(calls);
  }

  public async pendingMiningBids(api: ArgonCurrentQueryClient = this.client) {
    if (!('pendingBids' in api.query.miningSlot)) return [];

    const bids = await api.query.miningSlot.pendingBids.multi(Object.keys(this.subAccountsByAddress));
    if (!bids) throw new Error('Pending mining bids are unavailable');

    return bids.filter(bid => bid !== null).filter(bid => bid.funding === this.fundingAccountId);
  }

  public miningBidCommitment(options: { address: string; bidAmount: bigint; maxBid: bigint; frameId: number }) {
    const { address, bidAmount, maxBid, frameId } = options;
    const client = this.client;
    const keys = this.keys();
    const authorityKeys = client.registry.createType(
      client.registry.createLookupType(client.tx.miningSlot.bid.meta.fields[1].type),
      { grandpa: keys.gran.rawPublicKey, blockSealAuthority: keys.seal.rawPublicKey },
    );

    const salt = blake2AsU8a(
      JSON.stringify([
        'argon-mining-bid-salt-v1',
        keys.seal.privateKey,
        client.genesisHash.toHex(),
        frameId,
        address,
        bidAmount.toString(),
        maxBid.toString(),
      ]),
    );

    return createMiningBidCommitment(client.raw, {
      targetFrameId: BigInt(frameId),
      fundingAccount: this.fundingAccountId,
      miningAccount: address,
      bid: bidAmount,
      max: maxBid,
      keys: authorityKeys.toU8a(),
      salt,
    });
  }

  public async createMiningBidMaxTx(options: {
    bids: { address: string; maxBid: bigint; salt: string | null }[];
    frameId: number;
  }) {
    const { bids, frameId } = options;
    return this.createMiningBidSubmitter(
      bids.map(({ address, maxBid, salt }) => this.client.tx.miningSlot.bidMax(maxBid, salt, address, frameId)),
    );
  }

  public async planMiningBidProxySetup({ topUpExistingProxy = false } = {}): Promise<MiningBidProxySetupPlan> {
    if (!this.isProxy) {
      throw new Error('Mining bid proxy setup requires a proxy submitter.');
    }

    const client = this.client;
    const proxyAccountId = this.txSigner.address;
    const [proxyDefinitions, fundingAccountBalance] = await Promise.all([
      client.query.proxy.proxies(this.fundingAccountId).then(([definitions]) => definitions),
      this.balance(),
    ]);

    const isProxyRegistered = proxyDefinitions.some(def => {
      return def.delegate === proxyAccountId && def.proxyType.type === 'MiningBidRealPaysFee';
    });
    if (isProxyRegistered && !topUpExistingProxy) return { kind: 'ready' };

    const proxyBalance = (await client.query.system.account(proxyAccountId)).data.free;
    if (isProxyRegistered && proxyBalance >= MINING_BID_PROXY_FEE_FLOAT) {
      return { kind: 'ready' };
    }

    const amountToFund = proxyBalance < MINING_BID_PROXY_FEE_FLOAT ? MINING_BID_PROXY_FEE_FLOAT - proxyBalance : 0n;
    if (fundingAccountBalance < amountToFund) {
      return {
        kind: 'insufficientFunds',
        error: 'Mining bid account needs 1 ARGN to seed its bid proxy.',
      };
    }

    const steps: Extract<MiningBidProxySetupPlan, { kind: 'tx' }>['steps'] = [];
    const metadata = { fundingAccountId: this.fundingAccountId, proxyAccountId };
    if (!isProxyRegistered) {
      steps.push({
        tx: client.tx.proxy.addProxy(proxyAccountId, 'MiningBidRealPaysFee', 0),
        metadata: { ...metadata, phase: 'register' },
      });
    }
    if (amountToFund > 0n) {
      steps.push({
        tx: client.tx.balances.transferAllowDeath(proxyAccountId, amountToFund),
        metadata: { ...metadata, phase: 'fund' },
      });
    }
    return { kind: 'tx', steps };
  }

  public getAccountsInRange(range?: SubaccountRange): IAccountAndIndex[] {
    const entries = new Set(range ?? getRange());
    return Object.entries(this.subAccountsByAddress)
      .filter(([_, account]) => {
        return entries.has(account.index);
      })
      .map(([address, { index }]) => ({ index, address }));
  }

  private createMiningBidSubmitter(calls: SubmittableExtrinsic[]) {
    const client = this.client;
    let tx = client.tx.utility.batch(calls);
    if (this.isProxy) {
      tx = client.tx.proxy.proxy(this.fundingAccountId, 'MiningBidRealPaysFee', tx);
    }
    return new TxSubmitter(client, tx, this.txSigner);
  }
}

export function getRange(start = 0, end = 50): number[] {
  return Array.from({ length: end - start }, (_, i) => start + i);
}

export function miniSecretFromUri(uri: string, password?: string): string {
  if (uri.startsWith('//')) {
    uri = DEV_PHRASE + uri;
  }
  const { phrase, path } = keyExtractSuri(uri);
  let mini = mnemonicToMiniSecret(phrase, password); // base 32B
  for (const j of path) {
    if (!j.isHard) throw new Error('ed25519 soft derivation not supported');
    mini = ed25519DeriveHard(mini, j.chainCode);
  }
  return u8aToHex(mini);
}

export type IAccountAndIndex = {
  index: number;
  address: string;
};
