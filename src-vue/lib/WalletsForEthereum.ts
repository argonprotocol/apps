import * as Vue from 'vue';
import type { Currency } from './Currency.ts';
import type { Db } from './Db.ts';
import { WalletForEthereum } from './WalletForEthereum.ts';
import type { IOtherToken } from './Wallet.ts';
import { SyncStateKeys } from './db/SyncStateTable.ts';
import type { WalletKeys } from './WalletKeys.ts';
import type { IWalletRecord } from './db/WalletsTable.ts';
import { restoreCachedExternalWalletBalances, type FinancialCacheTable } from './db/FinancialCacheTable.ts';
import { EncryptionSecret } from './EncryptionSecret.ts';
import { EthereumKeys } from './EthereumKeys.ts';
import type { EthereumClient, IEthereumWalletMoveProgress, IEthereumWalletMoveQuote } from './EthereumClient.ts';
import type { AccountSecurity } from './AccountSecurity.ts';

const DEFAULT_ETHEREUM_HD_PATH = "m/44'/60'/0'/0'/0'";

export class WalletsForEthereum {
  public readonly coreWallet: Vue.Raw<WalletForEthereum>;
  public readonly persistedWallets = Vue.shallowReactive<Vue.Raw<WalletForEthereum>[]>([]);

  private readonly walletsByRecordId = new Map<number, Vue.Raw<WalletForEthereum>>();
  private recordsAreLoaded = false;
  private recordsLoadPromise?: Promise<void>;

  private isDisconnecting = false;
  private recordsRevision = 0;

  constructor(
    private readonly walletKeys: Pick<
      WalletKeys,
      'coreEthereumAddress' | 'isCoreEthereumWallet' | 'initializeEthereumWallet' | 'removeEthereumWallet'
    >,
    private readonly dbPromise: Promise<Db>,
    private readonly financialCache: Promise<FinancialCacheTable>,
    private readonly requestAuthentication: AccountSecurity['request'],
  ) {
    this.coreWallet = this.createWallet(walletKeys.coreEthereumAddress, undefined, true);
  }

  public get length(): number {
    return this.persistedWallets.length;
  }

  public get(recordId: number): WalletForEthereum {
    const wallet = this.find(recordId);
    if (!wallet) throw new Error(`Ethereum wallet not found: ${recordId}`);
    return wallet;
  }

  public find(recordId: number): WalletForEthereum | undefined {
    return this.walletsByRecordId.get(recordId);
  }

  public findByAddress(address: string): WalletForEthereum | undefined {
    const normalizedAddress = address.toLowerCase();
    if (normalizedAddress === this.coreWallet.address.toLowerCase()) return this.coreWallet;
    return this.persistedWallets.find(wallet => wallet.address.toLowerCase() === normalizedAddress);
  }

  public async resolve(address: string): Promise<WalletForEthereum | undefined> {
    if (!this.recordsAreLoaded) await this.reloadRecords();
    return this.findByAddress(address);
  }

  public createFinancialPositions(currency: Currency) {
    return this.persistedWallets.flatMap(wallet => wallet.createFinancialPositions(currency));
  }

  public async loadCachedBalances(): Promise<void> {
    await this.reloadRecords();
    await Promise.all(
      this.persistedWallets.map(wallet =>
        restoreCachedExternalWalletBalances(this.financialCache, 'ethereum', wallet.data),
      ),
    );
  }

  public async load(): Promise<void> {
    await this.loadCachedBalances();
    await this.refresh({ force: true });
  }

  public async refresh({ force = false }: { force?: boolean } = {}): Promise<void> {
    if (!this.recordsAreLoaded) await this.reloadRecords();

    let inspectedCoreWallet = false;
    if (!this.coreWallet.isPersisted) {
      inspectedCoreWallet = true;
      await this.coreWallet.load({ force, startRefresh: false }).catch(error => {
        console.warn('Unable to inspect the core Ethereum wallet', error);
      });
      await this.discoverDefaultWallet();
    }

    await Promise.all(
      this.persistedWallets.map(wallet => {
        if (wallet === this.coreWallet && inspectedCoreWallet) return wallet.load({ force: false });
        return wallet.load({ force });
      }),
    );
  }

  public async importPrivateKey(args: { name: string; privateKey: string }): Promise<WalletForEthereum> {
    const { name, privateKey: input } = args;
    const { privateKey, address } = EthereumKeys.parsePrivateKey(input);
    const record = await this.requestAuthentication('import your Ethereum wallet', async authentication => {
      const encryptedSecret = await new EncryptionSecret().encrypt(privateKey, authentication);
      const db = await this.dbPromise;
      const imported = await db.walletsTable.importExternalEthereum({
        name,
        address,
        coreEthereumAddress: this.walletKeys.coreEthereumAddress,
        secretKind: 'privateKey',
        encryptedSecret,
      });
      this.walletKeys.initializeEthereumWallet(imported, privateKey);
      return imported;
    });
    await this.reloadRecords(true);
    return this.get(record.id);
  }

  public async importMnemonic(args: {
    name: string;
    mnemonic: string;
    address: string;
    derivationPath: string;
  }): Promise<WalletForEthereum> {
    const { name, mnemonic, address, derivationPath } = args;
    const record = await this.requestAuthentication('import your Ethereum wallet', async authentication => {
      const encryptedSecret = await new EncryptionSecret().encrypt(mnemonic, authentication);
      const db = await this.dbPromise;
      const imported = await db.walletsTable.importExternalEthereum({
        name,
        address,
        coreEthereumAddress: this.walletKeys.coreEthereumAddress,
        derivationPath,
        secretKind: 'mnemonic',
        encryptedSecret,
      });
      this.walletKeys.initializeEthereumWallet(imported, mnemonic);
      return imported;
    });
    await this.reloadRecords(true);
    return this.get(record.id);
  }

  public async disconnect(
    wallet: WalletForEthereum,
    ethereumClient: EthereumClient,
    quote: IEthereumWalletMoveQuote,
    onProgress?: (progress: IEthereumWalletMoveProgress) => void,
  ): Promise<void> {
    const record = wallet.record;
    if (!record || this.find(record.id) !== wallet) throw new Error('This wallet is already disconnected.');
    if (this.isDisconnecting) throw new Error('Another wallet is being disconnected.');

    this.isDisconnecting = true;
    try {
      const remainingTokens = await this.moveFundsBeforeDisconnect(wallet, ethereumClient, quote, onProgress);

      const db = await this.dbPromise;
      const records = await db.transaction(async tx => {
        if (wallet.isCore)
          await tx.syncStateTable.saveDisconnectedEthereumBalance(wallet.address, balancesByToken(remainingTokens));
        await tx.financialCacheTable.deleteExternalWalletBalance('ethereum', wallet.address);
        await tx.walletsTable.deleteEthereumWallet(record.id);
        return await tx.walletsTable.fetchEthereumWallets();
      });
      this.recordsRevision++;
      this.walletKeys.removeEthereumWallet(record.address);
      wallet.dispose();
      wallet.setRecord(undefined);
      this.reconcile(records);
    } finally {
      this.isDisconnecting = false;
    }
  }

  public async rename(wallet: WalletForEthereum, name: string): Promise<void> {
    const record = wallet.record;
    if (!record || this.walletsByRecordId.get(record.id) !== wallet) {
      throw new Error('Ethereum wallet is not connected.');
    }
    const trimmedName = name.trim();
    if (!trimmedName) throw new Error('Enter a wallet name.');
    if (trimmedName.length > 18) throw new Error('Use 18 characters or fewer for the wallet name.');
    const db = await this.dbPromise;
    await db.walletsTable.renameEthereumWallet(record.id, trimmedName);
    await this.reloadRecords(true);
  }

  public dispose(): void {
    this.coreWallet.dispose();
    for (const wallet of this.persistedWallets) {
      if (wallet !== this.coreWallet) wallet.dispose();
    }
    this.walletsByRecordId.clear();
    this.persistedWallets.length = 0;
  }

  public async reloadRecords(force = false): Promise<void> {
    if (this.recordsLoadPromise) {
      await this.recordsLoadPromise;
      if (!force) return;
    }
    this.recordsLoadPromise = (async () => {
      const db = await this.dbPromise;
      let revision: number;
      let records: IWalletRecord[];
      do {
        revision = this.recordsRevision;
        records = await db.walletsTable.fetchEthereumWallets();
      } while (revision !== this.recordsRevision);
      this.reconcile(records);
      this.recordsAreLoaded = true;
    })();
    try {
      await this.recordsLoadPromise;
    } finally {
      this.recordsLoadPromise = undefined;
    }
  }

  private async discoverDefaultWallet(): Promise<void> {
    if (!this.coreWallet.observedTokens.length) return;
    const address = this.coreWallet.address;
    const db = await this.dbPromise;
    const checkpoint = await db.syncStateTable.get(SyncStateKeys.DisconnectedEthereumBalance);
    if (this.coreWallet.isPersisted) return;
    const previous = checkpoint?.address === address ? checkpoint.balances : {};
    const observed = balancesByToken(this.coreWallet.observedTokens);

    if (hasNewFunds(observed, previous)) {
      await db.walletsTable.createDefaultEthereum({ address, derivationPath: DEFAULT_ETHEREUM_HD_PATH });
      await this.reloadRecords(true);
    } else if (Object.entries(observed).some(([token, value]) => value < (previous[token] ?? 0n))) {
      // After an external withdrawal, the next deposit should make the default visible again.
      await db.syncStateTable.saveDisconnectedEthereumBalance(address, { ...previous, ...observed });
    }
  }

  private async moveFundsBeforeDisconnect(
    wallet: WalletForEthereum,
    ethereumClient: EthereumClient,
    quote: IEthereumWalletMoveQuote,
    onProgress?: (progress: IEthereumWalletMoveProgress) => void,
  ) {
    if (quote.sourceAddress.toLowerCase() !== wallet.address.toLowerCase()) {
      throw new Error('The source wallet changed.');
    }
    if (quote.needsDestination) throw new Error('Choose an attached wallet to receive the funds.');
    const destination = quote.destinationAddress ? this.findByAddress(quote.destinationAddress) : undefined;
    if (quote.destinationAddress && (!destination?.isPersisted || destination === wallet)) {
      throw new Error('Choose another attached wallet.');
    }

    const refreshBalance = async (connected: WalletForEthereum) => {
      const tokens = await ethereumClient.readWalletTokens(connected, quote.chainId);
      await connected.setBalances(tokens);
    };
    let remaining: IEthereumWalletMoveQuote;
    try {
      if (quote.transfers.length) {
        if (!destination) throw new Error('Choose an attached wallet to receive the funds.');
        await ethereumClient.moveWalletFunds(wallet, quote, onProgress);
        await refreshBalance(destination);
      }
      remaining = await ethereumClient.estimateWalletMove({ wallet, destination });
      if (remaining.chainId !== quote.chainId) {
        throw new Error('The Ethereum network changed. Review the transfer again.');
      }
      await wallet.setBalances(remaining.tokens);
    } catch (error) {
      if (quote.transfers.length && destination) {
        // An earlier transaction can confirm even when a later transfer or balance check fails.
        await Promise.allSettled([refreshBalance(wallet), refreshBalance(destination)]);
      }
      throw error;
    }
    if (remaining.transfers.length || remaining.needsDestination) {
      throw new Error('There are funds available to move. Review the transfer before disconnecting.');
    }
    if (hasNewFunds(balancesByToken(remaining.remainingTokens), balancesByToken(quote.remainingTokens))) {
      throw new Error('The remaining token balances changed. Review them before disconnecting.');
    }
    return remaining.tokens;
  }

  private reconcile(records: IWalletRecord[]): void {
    const nextWalletsByRecordId = new Map<number, WalletForEthereum>();
    const nextPersistedWallets: WalletForEthereum[] = [];

    for (const record of records) {
      if (record.walletType !== 'ethereum') continue;
      const isCore = this.walletKeys.isCoreEthereumWallet(record);
      const existingWallet = isCore ? this.coreWallet : this.walletsByRecordId.get(record.id);
      const wallet =
        existingWallet?.address.toLowerCase() === record.address.toLowerCase()
          ? existingWallet
          : this.createWallet(record.address, record, isCore);
      nextWalletsByRecordId.set(record.id, wallet);
      nextPersistedWallets.push(wallet);
    }

    const coreRecord = records.find(record => this.walletKeys.isCoreEthereumWallet(record));
    this.coreWallet.setRecord(coreRecord);
    for (const wallet of nextPersistedWallets) {
      const record = records.find(candidate => candidate.id === wallet.id);
      if (record) wallet.setRecord(record);
    }

    for (const [recordId, wallet] of this.walletsByRecordId) {
      if (nextWalletsByRecordId.get(recordId) !== wallet && wallet !== this.coreWallet) wallet.dispose();
    }

    this.walletsByRecordId.clear();
    for (const [recordId, wallet] of nextWalletsByRecordId) this.walletsByRecordId.set(recordId, wallet);
    this.persistedWallets.splice(0, this.persistedWallets.length, ...nextPersistedWallets);
  }

  private createWallet(address: string, record?: IWalletRecord, isCore = false): Vue.Raw<WalletForEthereum> {
    const wallet = new WalletForEthereum(address, this.financialCache, record, isCore);
    wallet.data = Vue.reactive(wallet.data);
    return Vue.markRaw(wallet);
  }
}

function balancesByToken(tokens: readonly IOtherToken[]): Record<string, bigint> {
  return Object.fromEntries(tokens.map(token => [token.address ?? 'ETH', token.value]));
}

function hasNewFunds(observed: Record<string, bigint>, previous: Record<string, bigint>): boolean {
  return Object.entries(observed).some(([token, value]) => value > (previous[token] ?? 0n));
}
