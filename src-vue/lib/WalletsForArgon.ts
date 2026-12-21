import {
  AccountEventsFilter,
  type ArgonQueryClient,
  type ArgonCurrentQueryClient,
  BlockWatch,
  createDeferred,
  createTypedEventEmitter,
  emptyCollectAmounts,
  Currency as CurrencyBase,
  IBlockHeaderInfo,
  SingleFileQueue,
  TreasuryPositions,
  runtimeClient,
  readAccountCommitment,
  readAccountWithdrawalNotices,
  resolveAccountCommitmentDefaultAccount,
  type AccountEarnings,
  type AccountCommitmentSnapshot,
  type TxSigner,
  type MainchainClients,
  type RuntimeSystemEventRecord,
} from '@argonprotocol/apps-core';
import { WalletKeys } from './WalletKeys.ts';
import { IArgonWalletType, IBalanceChange, type IWalletBalanceTransfer, WalletForArgon } from './WalletForArgon.ts';
import { Db } from './Db.ts';
import { SyncStateKeys } from './db/SyncStateTable.ts';
import { type IFinancialObservation } from '../interfaces/IFinancialPosition.ts';
import type { HistoricalQueryResultVariants } from '@argonprotocol/runtime-client';
import type { IAccountCollectionRecord } from './db/AccountCollectionsTable.ts';
import { getFinalizedClient } from '../stores/mainchain.ts';
import type { LinkFeeWallets } from './txs/AccountSecurity.linkFeeWallets.ts';
import type {
  SetAccountCommitment,
  SetAccountCommitmentInput,
  SetAccountCommitmentMetadata,
} from './txs/AccountCommitment.set.ts';
import type { TransactionInfo } from './TransactionInfo.ts';
import type { TransactionTracker } from './TransactionTracker.ts';
import { readObservedTransactions, type WalletHistoryRecovery } from './recovery/WalletHistory.ts';
import type { IObservedTransactionRecord } from './db/ObservedTransactionsTable.ts';
import { readWalletReceipts } from './recovery/WalletReceipts.ts';
import type { IWalletReceipt } from './db/WalletReceiptsTable.ts';

export type IWalletHistoryRevisions = {
  transfers: number;
  argonotCustody: number;
  asOfBlock: number;
};

export interface IWalletEvents {
  'balance-change': (balanceChange: IBalanceChange, type: IArgonWalletType) => void;
  'transfer-in': (wallet: WalletForArgon) => void;
  'transfers:updated': (wallet: WalletForArgon) => void;
  'history:gap': (gap: { afterBlock: number; toBlock: number }) => void;
  'history:recovered': (revisions: IWalletHistoryRevisions) => void;
  'sync:best': (block: IBlockHeaderInfo) => void;
  'sync:finalized': (block: IBlockHeaderInfo) => void;
  'collections:changed': () => void;
  'receipts:changed': () => void;
  'transactions:observed': () => void;
  'earnings:changed': (block: IBlockHeaderInfo) => void;
}

export type IArgonAccountBalance = Awaited<ReturnType<typeof readArgonWalletBalanceValues>>[number] & {
  address: string;
  wallet: WalletForArgon;
  earnings?: AccountEarnings;
  microgonHolds: RuntimeHold<'balances'>[];
  micronotHolds: RuntimeHold<'ownership'>[];
};

type RuntimeHold<Section extends 'balances' | 'ownership'> =
  HistoricalQueryResultVariants<Section, 'holds'> extends readonly (infer Hold)[] ? Hold : never;

export interface IArgonAccountSnapshot {
  accounts: IArgonAccountBalance[];
  observation: IFinancialObservation;
  collections?: readonly IAccountCollectionRecord[];
}

type IWalletEventKeys = keyof IWalletEvents;
type IWalletFlatList<T extends IWalletEventKeys = IWalletEventKeys> = Parameters<IWalletEvents[T]>;

/** Publishes current wallet balances and records finalized wallet transfers. */
export class WalletsForArgon {
  public data: {
    commitmentSnapshots: Map<string, AccountCommitmentSnapshot>;
    isCommitmentLoading: boolean;
    commitmentError: string;
    commitmentObservation?: Pick<IBlockHeaderInfo, 'blockNumber' | 'blockHash'>;
    commitmentSubmission?: Promise<TransactionInfo<SetAccountCommitmentMetadata>>;
  } = {
    commitmentSnapshots: new Map<string, AccountCommitmentSnapshot>(),
    isCommitmentLoading: false,
    commitmentError: '',
  };
  public deferredLoading = createDeferred<void>(false);
  public events = createTypedEventEmitter<IWalletEvents>();

  public miningBotWallet: WalletForArgon<'miningBot'>;
  public operationalWallet: WalletForArgon<'operational'>;
  public defaultArgonWallet: WalletForArgon<'argon'>;

  public bestBlock?: IBlockHeaderInfo;
  public finalizedBlock?: IBlockHeaderInfo;

  private loadEvents: {
    [K in IWalletEventKeys]: IWalletFlatList<K>[];
  } = {
    'balance-change': [],
    'transfer-in': [],
    'transfers:updated': [],
    'history:gap': [],
    'history:recovered': [],
    'sync:best': [],
    'sync:finalized': [],
    'collections:changed': [],
    'receipts:changed': [],
    'transactions:observed': [],
    'earnings:changed': [],
  };
  private isClosed = false;
  private blockQueue = new SingleFileQueue();
  private finalizedBlockQueue = new SingleFileQueue();
  public readonly blockWatch: BlockWatch;
  private readonly currency: CurrencyBase;
  private finalizedHistoryBlock?: IBlockHeaderInfo;
  private cachedAccountSnapshot?: {
    header: IBlockHeaderInfo;
    includeHolds: boolean;
    value: IArgonAccountSnapshot;
  };
  private cachedEarnings?: { header: IBlockHeaderInfo; value: AccountEarnings[] | undefined };
  private treasuryPositions = new TreasuryPositions();
  private unsubscribes: VoidFunction[] = [];
  private collections?: { revision: number; records: IAccountCollectionRecord[] };
  private collectionRepair?: Promise<void>;
  private collectionRepairAttempts = 0;
  public readonly legacyMiningHoldAddress: string;
  public readonly feeWalletAddresses: Promise<readonly string[]>;
  private commitmentFrameId?: number;
  private commitmentRead = 0;
  private commitmentRefresh?: Promise<void>;
  private readonly getFeeWalletLink?: () => LinkFeeWallets;
  private readonly runtimeEvents?: MainchainClients['events'];
  private readonly getHistoryRecovery?: () => WalletHistoryRecovery;
  private readonly getTransactionTracker?: () => TransactionTracker;

  public get wallets(): WalletForArgon[] {
    return [this.defaultArgonWallet, this.miningBotWallet, this.operationalWallet].filter(wallet => wallet.address);
  }

  public get addresses(): string[] {
    return this.wallets.map(wallet => wallet.address);
  }

  public get ownedAddresses(): string[] {
    return [...new Set([...this.addresses, this.legacyMiningHoldAddress].filter(Boolean))];
  }

  public get totalWalletMicrogons(): bigint {
    return this.wallets.reduce((sum, w) => sum + w.totalMicrogons, 0n);
  }

  public get totalWalletMicronots(): bigint {
    return this.wallets.reduce((sum, w) => sum + w.totalMicronots, 0n);
  }

  public readonly dbPromise: Promise<Db>;

  constructor({
    walletKeys,
    dbPromise,
    blockWatch,
    currency,
    getFeeWalletLink,
    runtimeEvents,
    getHistoryRecovery,
    getTransactionTracker,
  }: {
    walletKeys: WalletKeys;
    dbPromise: Promise<Db>;
    blockWatch: BlockWatch;
    currency: CurrencyBase;
    getFeeWalletLink?: () => LinkFeeWallets;
    runtimeEvents?: MainchainClients['events'];
    getHistoryRecovery?: () => WalletHistoryRecovery;
    getTransactionTracker?: () => TransactionTracker;
  }) {
    this.dbPromise = dbPromise;
    this.blockWatch = blockWatch;
    this.currency = currency;
    this.getFeeWalletLink = getFeeWalletLink;
    this.runtimeEvents = runtimeEvents;
    this.getHistoryRecovery = getHistoryRecovery;
    this.getTransactionTracker = getTransactionTracker;
    this.legacyMiningHoldAddress = walletKeys.legacyMiningHoldAddress;
    this.defaultArgonWallet = new WalletForArgon('argon', walletKeys.defaultArgonAddress, dbPromise);
    this.miningBotWallet = new WalletForArgon('miningBot', walletKeys.miningBotAddress, dbPromise);
    this.operationalWallet = new WalletForArgon('operational', walletKeys.operationalAddress, dbPromise);

    if (walletKeys.canSign) {
      this.feeWalletAddresses = Promise.all([
        walletKeys.getVaultDelegateSigner(),
        walletKeys.getMiningBidProxySigner(),
      ]).then(signers => signers.map(signer => signer.address));
    } else {
      this.feeWalletAddresses = Promise.resolve([]);
    }
  }

  public configureDefaultArgonWallet(address: string): void {
    if (this.defaultArgonWallet.address === address) return;

    this.commitmentRead++;
    delete this.commitmentRefresh;
    this.data.commitmentSnapshots = new Map();
    delete this.data.commitmentObservation;
    this.data.commitmentError = '';
    this.bestBlock = undefined;
    this.cachedAccountSnapshot = undefined;
    this.cachedEarnings = undefined;
    this.collections = undefined;
    this.collectionRepairAttempts = 0;
    this.treasuryPositions = new TreasuryPositions();
    this.defaultArgonWallet.data.address = address;
    void this.refreshCommitment();
  }

  public async readWalletCapitalTransfers(address: string) {
    const db = await this.dbPromise;
    const transfers = await db.walletTransfersTable.fetchByWalletAddress(address);
    return transfers.filter(transfer => transfer.amount !== 0n && transfer.otherParty !== address);
  }

  public async refreshCommitment(throughBlockNumber = this.finalizedBlock?.blockNumber ?? 0): Promise<void> {
    if (this.commitmentRefresh) {
      await this.commitmentRefresh;
      if ((this.data.commitmentObservation?.blockNumber ?? -1) >= throughBlockNumber) return;
      if (this.commitmentRefresh !== undefined) return this.commitmentRefresh;
    }

    const read = ++this.commitmentRead;
    this.data.isCommitmentLoading = true;
    this.commitmentRefresh = (async () => {
      try {
        const { block, api } = await this.blockWatch.getLatestFinalizedSnapshot();
        const snapshots = await this.readAccountCommitments(this.addresses, api);
        if (read !== this.commitmentRead || this.isClosed) return;
        if (block.blockNumber < throughBlockNumber) {
          throw new Error('Withdrawal limits are still updating. Retry the wallet refresh.');
        }
        if ((this.data.commitmentObservation?.blockNumber ?? -1) > block.blockNumber) return;

        this.data.commitmentSnapshots = snapshots;
        this.data.commitmentObservation = block;
        this.data.commitmentError = '';
      } catch (error) {
        if (read === this.commitmentRead) {
          this.data.commitmentError = error instanceof Error ? error.message : String(error);
        }
      } finally {
        if (read === this.commitmentRead) this.data.isCommitmentLoading = false;
      }
    })().finally(() => {
      if (read === this.commitmentRead) this.commitmentRefresh = undefined;
    });
    return this.commitmentRefresh;
  }

  public async confirmCommitment(info: TransactionInfo): Promise<void> {
    const block = await info.getFinalizedBlock();
    await this.refreshCommitment(block.blockNumber);
    if ((this.data.commitmentObservation?.blockNumber ?? -1) >= block.blockNumber) return;

    throw new Error(this.data.commitmentError || 'Unable to refresh withdrawal limits. Retry the wallet refresh.');
  }

  public setCommitment(
    input: Omit<SetAccountCommitmentInput, 'txSigner'> & { txSigner: TxSigner | Promise<TxSigner> },
    {
      linkFeeWallets,
      setAccountCommitment,
    }: { linkFeeWallets: LinkFeeWallets; setAccountCommitment: SetAccountCommitment },
  ): Promise<TransactionInfo<SetAccountCommitmentMetadata>> {
    if (this.data.commitmentSubmission) return this.data.commitmentSubmission;

    this.data.commitmentSubmission = (async () => {
      const { txSigner: signer, ...selection } = input;
      const txSigner = await signer;
      const prepared = await setAccountCommitment.prepare({ txSigner, ...selection });
      const link = await linkFeeWallets.ensure({
        client: prepared.client,
        txSigner: prepared.txSigner,
        unavailableBalance: prepared.txFeePlusTip + (prepared.unavailableBalance ?? 0n),
        requireHistory: true,
      });
      link?.registerDeferredFollowOnTx();

      let info: TransactionInfo<SetAccountCommitmentMetadata>;
      try {
        info = await setAccountCommitment.submit({ txSigner, ...selection, followOnFrom: link });
      } catch (error) {
        link?.registerDeferredFollowOnTx().reject(error);
        throw error;
      }

      await info.waitForCanonicalInclusion();
      return info;
    })().finally(() => {
      this.data.commitmentSubmission = undefined;
    });
    return this.data.commitmentSubmission;
  }

  public async readAccountCommitments(accounts: readonly string[], client?: ArgonCurrentQueryClient) {
    client ??= await getFinalizedClient();
    const snapshots = await Promise.all(accounts.map(account => readAccountCommitment(client, account)));
    return new Map(accounts.map((account, index) => [account, snapshots[index]]));
  }

  public async readAccountWithdrawalNotices() {
    return await readAccountWithdrawalNotices(await getFinalizedClient(), this.defaultArgonWallet.address);
  }

  public async resolveAccountCommitmentDefaultAccount(account: string) {
    return await resolveAccountCommitmentDefaultAccount(await getFinalizedClient(), account);
  }

  public async readAccountSnapshot({
    api,
    header,
    includeHolds = true,
  }: {
    api: ArgonQueryClient;
    header: IBlockHeaderInfo;
    includeHolds?: boolean;
  }): Promise<IArgonAccountSnapshot> {
    const wallets = this.wallets.filter((wallet, index, all) => {
      return all.findIndex(candidate => candidate.address === wallet.address) === index;
    });
    const addresses = wallets.map(wallet => wallet.address);
    const cached = this.cachedAccountSnapshot;
    let accounts: IArgonAccountSnapshot['accounts'];
    let hasHolds = includeHolds;
    if (cached && (!includeHolds || cached.includeHolds) && !(await this.hasAccountUpdates(cached.header, header))) {
      accounts = cached.value.accounts;
      hasHolds = cached.includeHolds;
    } else {
      const balances = await readArgonWalletBalanceValues(api, addresses);
      hasHolds =
        includeHolds || balances.some(balance => balance.reservedMicrogons > 0n || balance.reservedMicronots > 0n);
      const [microgonHolds, micronotHolds] = await Promise.all([
        hasHolds ? api.query.balances.holds.multi(addresses) : Promise.resolve([]),
        hasHolds ? api.query.ownership.holds.multi(addresses) : Promise.resolve([]),
      ]);

      accounts = wallets.map((wallet, index) => ({
        ...balances[index],
        address: wallet.address,
        wallet,
        microgonHolds: [...(microgonHolds[index] ?? [])],
        micronotHolds: [...(micronotHolds[index] ?? [])],
      }));
    }

    let earnings = this.cachedEarnings?.value;
    if (!this.cachedEarnings || (await this.hasAccountUpdates(this.cachedEarnings.header, header, 'earnings'))) {
      const refreshPools =
        !this.cachedEarnings || (await this.hasAccountUpdates(this.cachedEarnings.header, header, 'poolSettlement'));
      earnings = await this.treasuryPositions.readAccounts(runtimeClient(api), addresses, {
        frameId: header.frameId,
        tick: header.tick,
        refreshPools,
      });
      if (!this.cachedEarnings || header.blockNumber >= this.cachedEarnings.header.blockNumber) {
        this.cachedEarnings = { header, value: earnings };
      }
    } else if (header.blockNumber >= this.cachedEarnings.header.blockNumber) {
      this.cachedEarnings = { header, value: earnings };
    }
    accounts = accounts.map(({ earnings: previousEarnings, ...account }, index) => ({
      ...account,
      ...(earnings ? { earnings: earnings[index] } : {}),
    }));

    const snapshot = {
      accounts,
      collections: await this.readCollectionHistory(),
      observation: {
        observedAt: new Date(header.blockTime),
        blockNumber: header.blockNumber,
        blockHash: header.blockHash,
      },
    };
    if (!this.cachedAccountSnapshot || header.blockNumber >= this.cachedAccountSnapshot.header.blockNumber) {
      this.cachedAccountSnapshot = { header, includeHolds: hasHolds, value: snapshot };
    }
    return snapshot;
  }

  public async recordCollections(block: IBlockHeaderInfo, events: readonly RuntimeSystemEventRecord[]): Promise<void> {
    const records = readCollectionReceipts(block, events, this.ownedAddresses);
    if (!records.length) return;

    const db = await this.dbPromise;
    const previousRevision = db.accountCollectionsTable.state.revision;
    await db.transaction(async transaction => {
      for (const record of records) await transaction.accountCollectionsTable.insert(record);
    });
    if (db.accountCollectionsTable.state.revision !== previousRevision) {
      await this.readCollectionHistory();
      this.events.emit('collections:changed');
    }
  }

  public async recordFinalizedReceipts(receipts: readonly IWalletReceipt[]): Promise<void> {
    if (!receipts.length) return;
    const db = await this.dbPromise;
    const revision = db.walletReceiptsTable.state.revision;
    await db.transaction(async transaction => {
      for (const receipt of receipts) await transaction.walletReceiptsTable.insert(receipt);
    });
    if (db.walletReceiptsTable.state.revision !== revision) this.events.emit('receipts:changed');
  }

  public async recordObservedTransactions(
    records: readonly Omit<IObservedTransactionRecord, 'id'>[],
    api: Pick<ArgonQueryClient, 'registry'>,
  ): Promise<void> {
    if (!records.length) return;
    const tracker = this.getTransactionTracker?.();
    if (tracker) {
      for (const record of records) await tracker.reconcileFinalizedTransaction(record, api);
    }
    const db = await this.dbPromise;
    const revision = db.observedTransactionsTable.state.revision;
    await db.transaction(async transaction => {
      for (const record of records) await transaction.observedTransactionsTable.insert(record);
    });
    if (db.observedTransactionsTable.state.revision !== revision) this.events.emit('transactions:observed');
  }

  public async readReceiptHistory(): Promise<IWalletReceipt[]> {
    const records = await (await this.dbPromise).walletReceiptsTable.fetchAll();
    return records.filter(record => this.ownedAddresses.includes(record.recipient));
  }

  public async readCollectionHistory(): Promise<IAccountCollectionRecord[]> {
    const table = (await this.dbPromise).accountCollectionsTable;
    const revision = table.state.revision;
    if (this.collections?.revision !== revision) {
      const records = (await table.fetchAll()).filter(
        record => this.ownedAddresses.includes(record.account) || this.ownedAddresses.includes(record.recipient),
      );
      this.collections = { revision, records };
    }
    const records = this.collections.records;
    this.repairCollectionHistory(records);
    return records;
  }

  public getLoadEvents<KEY extends IWalletEventKeys>(key: KEY): IWalletFlatList<KEY>[] {
    return this.loadEvents[key] as IWalletFlatList<KEY>[];
  }

  public async load() {
    if (this.deferredLoading.isResolved || this.deferredLoading.isRunning) {
      return this.deferredLoading.promise;
    }
    if (this.deferredLoading.isRejected) {
      this.deferredLoading = createDeferred<void>(false);
    }
    this.deferredLoading.setIsRunning(true);
    const loadStartedAt = Date.now();
    let stage: string | undefined;
    try {
      const db = await this.dbPromise;
      const savedWalletSync = await db.syncStateTable.get(SyncStateKeys.Wallet);

      stage = 'blockWatch.start';
      await this.blockWatch.start();

      const initialFinalizedBlock = this.blockWatch.finalizedBlockHeader;
      if (savedWalletSync && savedWalletSync.blockNumber < initialFinalizedBlock.blockNumber) {
        this.emitHistoryGap(savedWalletSync.blockNumber, initialFinalizedBlock.blockNumber);
      }
      this.finalizedBlock = initialFinalizedBlock;
      this.finalizedHistoryBlock = initialFinalizedBlock;

      stage = 'subscribe';
      this.unsubscribes = [
        this.blockWatch.events.on('best-blocks', (blocks: IBlockHeaderInfo[]) => {
          const latestBlock = blocks[blocks.length - 1];
          void this.loadBalancesAt(latestBlock).catch(error => {
            if (this.canIgnoreLoadError(error)) return;
            console.error('[WalletsForArgon] Failed to load current balances', error);
          });
        }),
        this.blockWatch.events.on('finalized', headers => {
          void this.processFinalizedBlocks(headers).catch(error => {
            if (this.canIgnoreLoadError(error)) return;
            console.error('[WalletsForArgon] Failed to record finalized wallet transfers', error);
          });
        }),
      ];

      if (this.runtimeEvents) {
        this.unsubscribes.push(this.runtimeEvents.on('runtime-ready', () => this.refreshAccountSetup()));
      }
      this.requestFeeWalletLink();

      stage = 'loadCurrentBalances';
      await this.loadBalancesAt(this.blockWatch.bestBlockHeader);
      void db.syncStateTable
        .upsert(SyncStateKeys.Wallet, {
          ...initialFinalizedBlock,
          isFinalized: true,
          isProcessed: true,
        })
        .catch(error => {
          console.error('[WalletsForArgon] Failed to save the finalized wallet cursor', error);
        });
      this.deferredLoading.resolve();
    } catch (err) {
      console.error(
        `[WalletsForArgon] Initial load failed at ${stage ?? 'start'} after ${Date.now() - loadStartedAt}ms`,
        err,
      );
      this.deferredLoading.reject(err);
    }
    return this.deferredLoading.promise;
  }

  public async close() {
    this.isClosed = true;
    this.commitmentRead++;
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.unsubscribes.length = 0;
    await Promise.all([this.blockQueue.stop(true), this.finalizedBlockQueue.stop(true)]);
  }

  public async loadBalancesAt(_announcedHeader: IBlockHeaderInfo) {
    if (this.isClosed) {
      return;
    }
    await this.blockQueue.add(async () => {
      if (this.isClosed) {
        return;
      }

      const currentHeader = this.blockWatch.bestBlockHeader;
      if (this.bestBlock?.blockHash === currentHeader.blockHash) {
        return;
      }

      const earningsChanged = await this.hasAccountUpdates(this.bestBlock, currentHeader, 'earnings');
      if (!(await this.hasAccountUpdates(this.bestBlock, currentHeader))) {
        if (this.isClosed) return;
        this.bestBlock = currentHeader;
        if (earningsChanged) this.events.emit('earnings:changed', currentHeader);
        this.events.emit('sync:best', currentHeader);
        return;
      }

      const { balances } = await this.readBalances(this.addresses, currentHeader);
      if (this.isClosed) {
        return;
      }

      const balanceEvents: IWalletFlatList<'balance-change'>[] = [];
      for (let index = 0; index < this.wallets.length; index += 1) {
        const wallet = this.wallets[index];
        const balance = balances[index];
        const previousBalance = wallet.latestBalanceChange;
        const didBalanceChange = previousBalance ? wallet.hasDiff(previousBalance, balance) : undefined;
        wallet.balanceHistory = [balance];
        if (didBalanceChange ?? wallet.hasValue()) {
          balanceEvents.push([balance, wallet.type]);
        }
      }
      if (balanceEvents.length === 0 && !this.deferredLoading.isSettled) {
        balanceEvents.push([balances[0], this.defaultArgonWallet.type]);
      }
      for (const [balance, type] of balanceEvents) {
        this.events.emit('balance-change', balance, type);
        if (!this.deferredLoading.isSettled) this.loadEvents['balance-change'].push([balance, type]);
      }

      this.bestBlock = currentHeader;
      if (earningsChanged) this.events.emit('earnings:changed', currentHeader);
      this.events.emit('sync:best', currentHeader);
    }).promise;
  }

  private async processFinalizedBlocks(headers: IBlockHeaderInfo[]): Promise<void> {
    await this.finalizedBlockQueue.add(async () => {
      if (this.isClosed) return;

      const previousFinalizedBlock = this.finalizedHistoryBlock;
      const newHeaders = headers.filter(header => header.blockNumber > (previousFinalizedBlock?.blockNumber ?? -1));
      if (!newHeaders.length) return;

      const latestHeader = newHeaders.at(-1)!;
      if (!previousFinalizedBlock || newHeaders[0].blockNumber !== previousFinalizedBlock.blockNumber + 1) {
        if (previousFinalizedBlock) this.emitHistoryGap(previousFinalizedBlock.blockNumber, latestHeader.blockNumber);
      } else {
        for (const header of newHeaders) {
          await this.processFinalizedBlock(header);
        }
      }
      this.finalizedHistoryBlock = latestHeader;

      const db = await this.dbPromise;
      await db.syncStateTable.upsert(SyncStateKeys.Wallet, {
        ...latestHeader,
        isFinalized: true,
        isProcessed: true,
      });
      this.finalizedBlock = latestHeader;
      this.events.emit('sync:finalized', latestHeader);
    }).promise;
  }

  /** Quiet canonical blocks preserve balances and holds; frame turns also reconcile silent changes. */
  private async hasAccountUpdates(
    previous: IBlockHeaderInfo | undefined,
    current: IBlockHeaderInfo,
    kind: 'balances' | 'earnings' | 'poolSettlement' = 'balances',
  ): Promise<boolean> {
    if (!previous) return true;
    if (previous.blockHash === current.blockHash) return false;
    if (previous.frameId !== current.frameId) return true;
    const earnings = kind === 'earnings' ? this.cachedEarnings?.value : undefined;
    if (earnings && this.treasuryPositions.isEarningsSnapshotStale(earnings, current.tick)) return true;

    const headers = this.blockWatch.latestHeaders.filter(
      header => header.blockNumber > previous.blockNumber && header.blockNumber <= current.blockNumber,
    );
    if (headers[0]?.parentHash !== previous.blockHash || headers.at(-1)?.blockHash !== current.blockHash) return true;

    const addresses = this.addresses;
    for (const header of headers) {
      const events = await this.blockWatch.getEvents(header);
      const hasBalanceEvent = events.some(({ event }) => {
        if (event.section === 'system' && event.method === 'CodeUpdated') return true;
        if (
          kind !== 'balances' &&
          this.treasuryPositions.isAccountEvent(event, addresses, {
            poolsOnly: kind === 'poolSettlement',
            earnings,
          })
        )
          return true;
        if (event.section !== 'balances' && event.section !== 'ownership') return false;
        return Object.values(event.data).some(value => typeof value === 'string' && addresses.includes(value));
      });
      if (hasBalanceEvent) return true;
    }
    return false;
  }

  private async readBalances(
    addresses: string[],
    block: IBalanceChange['block'],
  ): Promise<{
    balances: IBalanceChange[];
    api: ArgonQueryClient;
  }> {
    const api = await this.blockWatch.getApi(block);
    const balances = await readArgonWalletBalances(api, addresses, block);
    return { balances, api };
  }

  private repairCollectionHistory(records: readonly IAccountCollectionRecord[]): void {
    if (!this.getHistoryRecovery) return;
    if (this.collectionRepair) return;
    if (this.collectionRepairAttempts >= 3) return;

    const missing = records.filter(record => record.withheld === undefined);
    if (!missing.length) return;

    this.collectionRepairAttempts += 1;
    this.collectionRepair = (async () => {
      const recovered = await this.getHistoryRecovery!().readCollections(missing);
      if (this.isClosed || !recovered.length) return;

      const db = await this.dbPromise;
      const revision = db.accountCollectionsTable.state.revision;
      await db.transaction(async transaction => {
        for (const record of recovered) await transaction.accountCollectionsTable.insert(record);
      });
      if (revision !== db.accountCollectionsTable.state.revision) {
        await this.readCollectionHistory();
        this.events.emit('collections:changed');
      }
    })()
      .catch(error => console.warn('[WalletsForArgon] Unable to restore collection withholding', error))
      .finally(() => {
        this.collectionRepair = undefined;
      });
  }

  private async processFinalizedBlock(block: IBlockHeaderInfo): Promise<void> {
    const wallets = this.wallets;
    const addresses = this.addresses;
    const eventSnapshot = await this.blockWatch.getEventsWithSpec(block);
    const { events, api } = eventSnapshot;

    await this.recordObservedTransactions(
      await readObservedTransactions({
        blockWatch: this.blockWatch,
        block,
        eventSnapshot,
        ownedAddresses: this.ownedAddresses,
      }),
      api,
    );
    await this.recordCollections(block, events);
    await this.recordFinalizedReceipts(readWalletReceipts(block, events, this.ownedAddresses));

    const relevantAccounts = new Set([...this.ownedAddresses, ...(await this.feeWalletAddresses)]);
    let shouldRefreshCommitment = this.commitmentFrameId !== undefined && block.frameId !== this.commitmentFrameId;
    this.commitmentFrameId = block.frameId;
    let shouldLinkFeeWallets = false;

    for (const { event } of events) {
      if (event.section === 'accountCommitments') {
        if (
          event.method === 'ProgramEnded' ||
          event.method === 'Activated' ||
          event.method === 'InvestmentHistoryBackfillCompleted'
        ) {
          shouldLinkFeeWallets = true;
          shouldRefreshCommitment = true;
        } else if (
          event.method === 'InvestmentHistoryImportResult' &&
          relevantAccounts.has(event.data.account) &&
          event.data.result.type === 'Ok'
        ) {
          shouldLinkFeeWallets = true;
          shouldRefreshCommitment = true;
        } else if (event.method === 'CommitmentChanged' && relevantAccounts.has(event.data.defaultAccount)) {
          shouldRefreshCommitment = true;
        } else if (
          (event.method === 'WithdrawableFundsReserved' ||
            event.method === 'WithdrawableFundsCommitted' ||
            event.method === 'Withdrawn') &&
          relevantAccounts.has(event.data.account)
        ) {
          shouldRefreshCommitment = true;
        }
      } else if (
        (event.section === 'balances' || event.section === 'ownership') &&
        event.method === 'Held' &&
        event.data.reason.type === 'AccountCommitments' &&
        relevantAccounts.has(event.data.who)
      ) {
        shouldRefreshCommitment = true;
      } else if (
        event.section === 'accountSecurity' &&
        (event.method === 'FeeWalletsLinked' ||
          event.method === 'AccountsLinked' ||
          event.method === 'AccountsUnlinked') &&
        (relevantAccounts.has(event.data.account) || event.data.wallets.some(wallet => relevantAccounts.has(wallet)))
      ) {
        shouldRefreshCommitment = true;
      } else if (
        event.section === 'proxy' &&
        event.method === 'ProxyAdded' &&
        event.data.delegator === this.miningBotWallet.address
      ) {
        shouldLinkFeeWallets = true;
      } else if (
        event.section === 'operationalAccounts' &&
        event.method === 'OperationalAccountRegistered' &&
        event.data.vaultAccount === this.defaultArgonWallet.address
      ) {
        shouldLinkFeeWallets = true;
        shouldRefreshCommitment = true;
      }
    }
    if (shouldRefreshCommitment) void this.refreshCommitment(block.blockNumber);
    if (shouldLinkFeeWallets) this.requestFeeWalletLink();

    const transfersByWallet: IWalletBalanceTransfer[][] = [];
    for (let index = 0; index < wallets.length; index += 1) {
      const filter = new AccountEventsFilter(wallets[index].address, this.ownedAddresses);
      filter.process(events);
      transfersByWallet.push(filter.transfers);
    }

    if (!transfersByWallet.some(transfers => transfers.length)) return;

    const prices = await this.currency.fetchMainchainRatesAtBlock({ api, block });
    const db = await this.dbPromise;
    await db.transaction(async transaction => {
      for (let index = 0; index < wallets.length; index += 1) {
        const transfers = transfersByWallet[index];
        if (!transfers.length) continue;
        await wallets[index].saveFinalizedTransfers(
          { block: { ...block, isFinalized: true }, transfers },
          prices,
          transaction,
        );
      }
    });
    for (let index = 0; index < wallets.length; index += 1) {
      const transfers = transfersByWallet[index];
      if (!transfers.length) continue;

      this.emitTransferEvents(wallets[index], transfers);
    }
  }

  private emitTransferEvents(wallet: WalletForArgon, transfers: IWalletBalanceTransfer[]): void {
    this.events.emit('transfers:updated', wallet);
    if (!this.deferredLoading.isSettled) this.loadEvents['transfers:updated'].push([wallet]);
    if (!transfers.some(transfer => transfer.isInbound)) return;

    this.events.emit('transfer-in', wallet);
    if (!this.deferredLoading.isSettled) {
      this.loadEvents['transfer-in'].push([wallet]);
    }
  }

  private refreshAccountSetup(): void {
    void this.refreshCommitment();
    this.requestFeeWalletLink();
  }

  private requestFeeWalletLink(): void {
    if (!this.getFeeWalletLink || this.isClosed) return;
    void this.getFeeWalletLink()
      .ensure()
      .catch(error => console.warn('[Account commitments] Unable to link fee wallets', error));
  }

  private emitHistoryGap(afterBlock: number, toBlock: number): void {
    if (afterBlock >= toBlock) return;

    const gap = { afterBlock, toBlock };
    this.refreshAccountSetup();
    this.events.emit('history:gap', gap);
    if (!this.deferredLoading.isSettled) {
      this.loadEvents['history:gap'].push([gap]);
    }
  }

  private canIgnoreLoadError(error: unknown): boolean {
    if (!this.isClosed) {
      return false;
    }

    const message = error instanceof Error ? error.message : String(error);
    const lowered = message.toLowerCase();
    return (
      lowered.includes('disconnected from ws://') ||
      lowered.includes('abnormal closure') ||
      lowered.includes('queue is stopped')
    );
  }
}

export async function readArgonWalletBalanceValues(
  api: ArgonQueryClient,
  addresses: string[],
): Promise<
  Pick<IBalanceChange, 'availableMicrogons' | 'reservedMicrogons' | 'availableMicronots' | 'reservedMicronots'>[]
> {
  const [microgons, micronots] = await Promise.all([
    api.query.system.account.multi(addresses).then(accounts => accounts.map(account => account.data)),
    api.query.ownership.account.multi(addresses),
  ]);

  return addresses.map((_, index) => ({
    availableMicrogons: microgons[index]?.free ?? 0n,
    reservedMicrogons: microgons[index]?.reserved ?? 0n,
    availableMicronots: micronots[index]?.free ?? 0n,
    reservedMicronots: micronots[index]?.reserved ?? 0n,
  }));
}

export async function readArgonWalletBalances(
  api: ArgonQueryClient,
  addresses: string[],
  block: IBalanceChange['block'],
): Promise<IBalanceChange[]> {
  const balances = await readArgonWalletBalanceValues(api, addresses);
  return balances.map(balance => ({
    block: { ...block },
    ...balance,
    microgonsAdded: 0n,
    micronotsAdded: 0n,
    extrinsicEvents: [],
    transfers: [],
  }));
}

/** Native payment facts shared by command finalization, ambient observation, and detached backfill. */
export function readCollectionReceipts(
  block: IBlockHeaderInfo,
  events: readonly RuntimeSystemEventRecord[],
  ownedAddresses: readonly string[],
): IAccountCollectionRecord[] {
  const records: IAccountCollectionRecord[] = [];
  const indexes = new Map<number, number>();
  for (const [eventIndex, { event, phase }] of events.entries()) {
    if (event.section !== 'treasuryPositions') continue;
    if (event.method !== 'Collected' && event.method !== 'RewardsWithheld') continue;

    const extrinsicIndex = phase.type === 'ApplyExtrinsic' ? phase.value : -1;
    const { account } = event.data;
    let recipient = account;
    let amounts = emptyCollectAmounts();
    let withheld = emptyCollectAmounts();
    let collectionIndex: number;

    if (event.method === 'Collected') {
      collectionIndex = indexes.get(extrinsicIndex) ?? 0;
      indexes.set(extrinsicIndex, collectionIndex + 1);
      recipient = event.data.recipient;
      amounts = event.data.amounts;

      const previous = events[eventIndex - 1];
      if (
        previous?.event.section === 'treasuryPositions' &&
        previous.event.method === 'RewardsWithheld' &&
        previous.event.data.account === account &&
        previous.phase.type === phase.type &&
        (previous.phase.type !== 'ApplyExtrinsic' || previous.phase.value === extrinsicIndex)
      ) {
        withheld = previous.event.data.amounts;
      }
    } else {
      const next = events[eventIndex + 1];
      if (
        next?.event.section === 'treasuryPositions' &&
        next.event.method === 'Collected' &&
        next.event.data.account === account &&
        next.phase.type === phase.type &&
        (next.phase.type !== 'ApplyExtrinsic' || next.phase.value === extrinsicIndex)
      )
        continue;

      withheld = event.data.amounts;
      // Zero-payment settlements have no recipient; use the earning account.
      // Negative event identities preserve every existing paid receipt index.
      collectionIndex = -(eventIndex + 1);
    }

    if (!ownedAddresses.includes(account) && !ownedAddresses.includes(recipient)) continue;
    records.push({
      account,
      recipient,
      amounts,
      withheld,
      blockNumber: block.blockNumber,
      blockHash: block.blockHash,
      blockTime: new Date(block.blockTime),
      extrinsicIndex,
      collectionIndex,
      eventIndex,
      frameId: block.frameId,
    });
  }
  return records;
}
