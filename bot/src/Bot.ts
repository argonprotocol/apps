import * as Fs from 'node:fs';
import { Keyring, type SignedBlock } from '@argonprotocol/mainchain';
import { LRU } from 'tiny-lru';
import { Storage } from './Storage.ts';
import { AutoBidder } from './AutoBidder.ts';
import { BlockSync } from './BlockSync.ts';
import { BitcoinLockFeeCouponService } from './BitcoinLockFeeCouponService.ts';
import { DockerStatus } from './DockerStatus.ts';
import { setTimeout } from 'node:timers/promises';
import { EthereumBeaconSyncService } from './EthereumBeaconSyncService.ts';
import {
  Accountset,
  BiddingRulesSchema,
  type ArgonClient,
  type AccountsetOptions,
  createDeferred,
  FatalError,
  getRange,
  type IBiddingRules,
  type IBidReductionReason,
  type IBotState,
  type IEthereumSyncStatus,
  type IHistoryFile,
  type IMiningFrameDetail,
  type IDiscordRoleClaim,
  type ITreasuryMemberSeal,
  JsonExt,
  MainchainClients,
  MiningFrames,
  NetworkConfig,
  signTreasuryMemberSeal,
  TxSigner,
  TransactionEvents,
  isValidArgonAccountAddress,
  type IMiningActivities,
  type IMiningBiddingRulesRequest,
  type IMiningBiddingRulesResponse,
  type IMiningCapitalRequest,
  type IMiningCapitalResponse,
} from '@argonprotocol/apps-core';
import { runtimeClient } from '@argonprotocol/runtime-client';
import { MiningActivities } from './MiningActivities.ts';
import { atomicWrite } from './JsonStore.ts';
import { HttpError } from './HttpError.ts';
import { MiningFrameHistory } from './MiningFrameHistory.ts';
import { History } from './History.ts';
import { BlockWatch } from '@argonprotocol/apps-core/src/BlockWatch.ts';
import { EthereumGatewayProverService } from './EthereumGatewayProverService.ts';
import { DelegateSubmitLane } from './DelegateSubmitLane.ts';
import type { BotSigningOptions } from './utils.ts';

type IBotOptions = BotSigningOptions & {
  datadir: string;
  fundingAccountId: string;
  bidderAccountId?: string;
  vaultOperatorAddress: string;
  localRpcUrl: string;
  archiveRpcUrl: string;
  biddingRulesPath?: string;
  ethereumBeaconApiUrl?: string;
  oldestFrameIdToSync?: number;
  shouldSkipDockerSync?: boolean;
};

export default class Bot {
  public autobidder!: AutoBidder;
  public accountset!: Accountset;
  public blockSync!: BlockSync;
  public storage!: Storage;
  public miningFrames!: MiningFrames;
  public blockWatch!: BlockWatch;
  public miningFrameHistory!: MiningFrameHistory;
  public bitcoinLockFeeCouponService?: BitcoinLockFeeCouponService;
  public ethereumGatewayProverService?: EthereumGatewayProverService;
  public miningActivities?: MiningActivities;

  public isStarting: boolean = false;
  public isSyncing: boolean = false;
  public isReady: boolean = false;
  public get maxSeatsInPlay(): number {
    return this.history.maxSeatsInPlay;
  }

  public get maxSeatsReductionReason(): IBidReductionReason | undefined {
    return this.history.maxSeatsReductionReason;
  }

  public history!: History;
  public errorMessage: string | null = null;
  public historyError: string | null = null;

  private options: IBotOptions;
  private biddingRules: IBiddingRules | null = null;
  private biddingRulesJson: string | null = null;
  private localClient!: ArgonClient;
  private readonly mainchainClients!: MainchainClients;
  private readonly delegateSubmitLane?: DelegateSubmitLane;
  private vaultIdPromise?: Promise<number>;
  private shutdownDeferred = createDeferred(false);
  private ethereumBeaconSyncService?: EthereumBeaconSyncService;
  private historicalSync?: Promise<void>;
  private isShuttingDown = false;
  private biddingRulesUpdates = Promise.resolve();
  private biddingRulesReload?: Promise<void>;
  private activityReconciliation?: Promise<void>;
  private activityReconciliationRequested = false;
  private activityFactsRequested = false;
  private stopActivityFinalization?: () => void;
  private stopActivityBlocks?: () => void;
  private finalizedMiningFacts?: {
    hash: string;
    facts: Pick<IBotState, 'currentFrameId' | 'winningBids' | 'isBiddingOpen'>;
  };
  private readonly activityBlocks = new LRU<SignedBlock>(128);

  constructor(options: IBotOptions) {
    this.options = options;
    this.mainchainClients = new MainchainClients(this.options.archiveRpcUrl, () =>
      Boolean(JSON.parse(process.env.ARGON_LOG_APIS ?? '0')),
    );
    this.blockWatch = new BlockWatch(this.mainchainClients, true);
    if (!options.watchOnly) {
      this.delegateSubmitLane = new DelegateSubmitLane(new TxSigner(options.bitcoinInitializerDelegateKeypair));
      this.bitcoinLockFeeCouponService = new BitcoinLockFeeCouponService(
        this.mainchainClients,
        this.options.vaultOperatorAddress,
        this.delegateSubmitLane,
      );
      this.ethereumGatewayProverService = new EthereumGatewayProverService(
        this.delegateSubmitLane,
        this.blockWatch,
        this.options.datadir,
        {
          shouldApplySharedRelayStagger: NetworkConfig.networkName !== 'dev-docker',
          vaultOperatorAddress: this.options.vaultOperatorAddress,
        },
      );
    }
  }

  public get miningFeePayerAddresses(): string[] {
    let bidderAddress = this.options.bidderAccountId ?? this.options.fundingAccountId;
    if (!this.options.watchOnly) bidderAddress = this.options.bidderKeypair.address;
    return [...new Set([this.options.fundingAccountId, bidderAddress])];
  }

  public async signTreasuryMemberSeal(claim: IDiscordRoleClaim): Promise<ITreasuryMemberSeal> {
    if (!this.delegateSubmitLane) throw new HttpError('This server has no vault delegate signing key.', 503);
    const client = await this.mainchainClients.get(false);
    this.vaultIdPromise ??= client.query.vaults
      .vaultIdByOperator(this.options.vaultOperatorAddress)
      .then(vaultId => {
        if (vaultId === null) throw new HttpError('No vault was found for this operator.', 404);
        return vaultId;
      })
      .catch(error => {
        this.vaultIdPromise = undefined;
        throw error;
      });

    return signTreasuryMemberSeal(this.delegateSubmitLane.signer, claim, {
      genesisHash: client.genesisHash.toHex(),
      vaultId: await this.vaultIdPromise,
    });
  }

  public async state(startupError: string | null = null): Promise<IBotState> {
    const isBooted = !!this.blockSync && !!this.history;
    const currentFrameId = isBooted ? this.miningFrames.currentFrameId : 0;
    const currentBidder = this.autobidder?.currentBidder;
    const previousBidder = this.autobidder?.previousBidder;
    const activitiesPromise = this.miningActivities?.snapshot();
    if (!isBooted) {
      const [argonBlockNumbers, bitcoinBlockNumbers] = await Promise.all([
        DockerStatus.getArgonBlockNumbers(),
        DockerStatus.getBitcoinBlockNumbers(),
      ]);
      return {
        bidsLastModifiedAt: new Date(),
        miningActivities: await activitiesPromise,
        earningsLastModifiedAt: new Date(),
        oldestFrameIdToSync: this.options.oldestFrameIdToSync ?? 0,
        lastProcessedBlockNumber: 0,
        lastProcessedBlockHash: '',
        lastFinalizedProcessedBlockNumber: 0,
        lastFinalizedProcessedBlockHash: '',
        syncProgress: 0,
        hasMiningBids: false,
        hasMiningSeats: false,
        currentTick: 0,
        currentFrameId: 0,
        finalizedFrameId: 0,
        botLastActiveDate: new Date(),
        botLastActiveBlockNumber: 0,
        isReady: this.isReady,
        ...(this.isStarting ? { isStarting: true } : {}),
        ...(this.isSyncing ? { isSyncing: true } : {}),
        argonBlockNumbers,
        bitcoinBlockNumbers,
        maxSeatsInPlay: 0,
        bidsInCurrentFrame: 0,
        bidsInPreviousFrame: 0,
        isBiddingOpen: false,
        isBidInProgress: false,
        serverError: this.errorMessage ?? startupError,
        historyError: this.historyError,
        ethereumSync: this.getEthereumSyncState(),
      } as IBotState;
    }

    const [argonBlockNumbers, bitcoinBlockNumbers, bidsInCurrentFrame, bidsInPreviousFrame, miningActivities] =
      await Promise.all([
        DockerStatus.getArgonBlockNumbers(),
        DockerStatus.getBitcoinBlockNumbers(),
        currentBidder?.bidsAttempted ?? this.history.getSubmittedBidCount(currentFrameId + 1),
        previousBidder?.bidsAttempted ?? this.history.getSubmittedBidCount(currentFrameId),
        activitiesPromise,
      ]);
    const botStateData = this.storage.getBotState();
    const finalizedFrameId = this.getFinalizedFrameId();
    const nextBid = currentBidder?.nextBid
      ? {
          atTick: currentBidder.nextBid.bidAtTick,
          microgonsPerSeat: currentBidder.nextBid.microgonsPerSeat,
          alreadyWinningSeats: currentBidder.nextBid.alreadyWinningSeats,
          seats: currentBidder.nextBid.subaccounts.length,
        }
      : undefined;
    const winningBids = this.getWinningBids(currentBidder);

    return {
      ...botStateData,
      miningActivities,
      currentTick: this.miningFrames.currentTick,
      currentFrameId,
      finalizedFrameId,
      botLastActiveDate: currentBidder?.latestUpdateDate ?? MiningFrames.getTickDate(this.history.lastActivityTick),
      botLastActiveBlockNumber: currentBidder?.latestBlockNumber ?? this.history.lastProcessedBlockNumber,
      syncProgress: this.blockSync.calculateSyncProgress(),
      isReady: this.isReady,
      isStarting: this.isStarting,
      isSyncing: this.isSyncing,
      argonBlockNumbers,
      bitcoinBlockNumbers,
      maxSeatsInPlay: this.maxSeatsInPlay,
      maxSeatsReductionReason: this.maxSeatsReductionReason,
      maximumBidMicrogonsPerSeat: currentBidder?.options.maxBid,
      winningBids,
      submittedBidRange:
        currentBidder?.cohortStartingFrameId === currentFrameId + 1 ? currentBidder.submittedBidRange : undefined,
      pendingBidRange:
        currentBidder?.cohortStartingFrameId === currentFrameId + 1 ? currentBidder.pendingBidRange : undefined,
      auctionSnapshot: currentBidder?.auctionSnapshot,
      currentAuctionSeatCount: currentBidder?.currentAuctionSeatCount,
      currentAuctionMicronotsPerSeat: currentBidder?.currentAuctionMicronotsPerSeat,
      seatGoalCount: currentBidder?.seatGoalCount,
      botCapital: currentBidder?.botCapital,
      bidsInCurrentFrame,
      bidsInPreviousFrame,
      isBiddingOpen: currentBidder?.isBiddingOpen ?? false,
      isBidInProgress: currentBidder?.isBidInProgress ?? false,
      pendingBidIncreaseMaxMicrogonsPerSeat: currentBidder?.pendingBidIncreaseMaxMicrogonsPerSeat,
      nextBid,
      lastBid: currentBidder?.lastBid,
      serverError: this.errorMessage ?? startupError,
      historyError: this.historyError,
      ethereumSync: this.getEthereumSyncState(),
    } as IBotState;
  }

  public get currentFrameId(): number {
    // API requests use the live frame; bot-state.currentFrameId belongs to the replay cursor.
    return this.miningFrames.currentFrameId;
  }

  public async getMiningActivities(): Promise<IMiningActivities> {
    if (!this.miningActivities) throw new Error('Mining activities are still loading. Try again shortly.');
    return this.miningActivities.snapshot();
  }

  public async saveMiningBiddingRules(request: IMiningBiddingRulesRequest): Promise<IMiningBiddingRulesResponse> {
    const { frameId, expectedRevision } = request;
    const rules = BiddingRulesSchema.parse(request.biddingRules);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('Invalid bidding revision.');
    const preceding = this.biddingRulesUpdates;
    let response!: IMiningBiddingRulesResponse;
    const update = preceding.then(async () => {
      if (this.isShuttingDown) throw new Error('The bot is shutting down. Try again after it restarts.');
      if (!this.isReady || !this.miningActivities) throw new Error('The bot is not ready to accept bid changes.');
      if (frameId !== this.currentFrameId) throw new Error('The auction frame changed. Reopen the bid editor.');
      const snapshot = await this.miningActivities.snapshot();
      if (
        snapshot.biddingRules &&
        JsonExt.stringify(snapshot.biddingRules) === JsonExt.stringify(rules) &&
        this.biddingRulesJson === JsonExt.stringify(rules) &&
        !snapshot.bid?.error
      ) {
        response = { accepted: true, activities: snapshot };
        return;
      }
      if (snapshot.biddingRulesRevision !== expectedRevision) {
        response = { accepted: false, activities: snapshot };
        return;
      }
      if (!this.options.biddingRulesPath) throw new Error('The bot has no bidding rules path.');
      const prices = MiningActivities.previousPrices(this.miningActivityFacts(), snapshot.biddingRules);
      const previousMaximum =
        snapshot.biddingRules?.highBidOverride?.frameId === frameId
          ? snapshot.biddingRules.highBidOverride.microgonsPerSeat
          : prices.maximum;
      try {
        if (!(await atomicWrite(this.options.biddingRulesPath, JsonExt.stringify(rules, 2))))
          throw new Error('Bidding rules could not be saved. Please retry.');
        // The same reload path is used by the existing file watcher.
        await this.reloadBiddingRules();
        if (this.biddingRulesJson !== JsonExt.stringify(rules)) {
          // An existing desktop can still upload a newer policy while this request waits for a reload.
          response = { accepted: false, activities: await this.miningActivities.snapshot() };
          return;
        }
        await this.miningActivities.acceptRules({
          rules,
          frameId,
          ...this.activityBidGoal(rules, frameId),
          previousMinimum: prices.minimum,
          previousMaximum,
        });
      } catch (error) {
        await this.miningActivities.failBidSave(frameId, error instanceof Error ? error.message : String(error));
        throw error;
      }
      response = { accepted: true, activities: await this.miningActivities.snapshot() };
      void this.reconcileMiningActivities();
    });
    this.biddingRulesUpdates = update.catch(() => undefined);
    await update;
    return response;
  }

  public async notifyMiningCapital({
    notice,
    expectedRevision,
  }: IMiningCapitalRequest): Promise<IMiningCapitalResponse> {
    if (this.isShuttingDown) throw new Error('The bot is shutting down. Try again after it restarts.');
    if (!this.isReady || !this.miningActivities) throw new Error('The bot is not ready to track capital.');
    if (
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      !notice.allocationId ||
      !Number.isSafeInteger(notice.legCount) ||
      notice.legCount < 1 ||
      !notice.transfers.length
    )
      throw new Error('Invalid mining allocation notice.');
    for (const transfer of notice.transfers) {
      if (
        !/^0x[0-9a-f]{64}$/i.test(transfer.hash) ||
        !Number.isSafeInteger(transfer.legIndex) ||
        transfer.legIndex < 0 ||
        transfer.legIndex >= notice.legCount ||
        !Number.isSafeInteger(transfer.submittedAtBlockNumber) ||
        transfer.submittedAtBlockNumber < 0 ||
        !Number.isSafeInteger(transfer.mortalityPeriod) ||
        transfer.mortalityPeriod < 0 ||
        (transfer.mortalityPeriod === 0 && transfer.finalizedAtBlockNumber === undefined) ||
        (transfer.finalizedAtBlockNumber !== undefined &&
          (!Number.isSafeInteger(transfer.finalizedAtBlockNumber) ||
            transfer.finalizedAtBlockNumber < transfer.submittedAtBlockNumber)) ||
        !isValidArgonAccountAddress(transfer.sourceAddress) ||
        !isValidArgonAccountAddress(transfer.destinationAddress) ||
        (transfer.sourceAddress !== this.options.fundingAccountId &&
          transfer.destinationAddress !== this.options.fundingAccountId) ||
        transfer.microgons < 0n ||
        transfer.micronots < 0n
      )
        throw new Error('Invalid mining transfer reference.');
    }
    const snapshot = await this.miningActivities.notifyCapital(notice, expectedRevision);
    void this.reconcileMiningActivities();
    return snapshot;
  }

  /** Observes existing work; never plans, signs, submits, or retries a financial transaction. */
  public reconcileMiningActivities({ onlyBidReceipts = false }: { onlyBidReceipts?: boolean } = {}): Promise<void> {
    this.activityReconciliationRequested = true;
    this.activityFactsRequested ||= !onlyBidReceipts;
    if (this.activityReconciliation) return this.activityReconciliation;
    const reconciliation = (async () => {
      while (this.activityReconciliationRequested && this.miningActivities && this.isReady && !this.isShuttingDown) {
        this.activityReconciliationRequested = false;
        const reconcileFacts = this.activityFactsRequested;
        this.activityFactsRequested = false;
        await this.reconcileBidTransactions();
        if (!reconcileFacts) continue;
        const facts = this.miningActivityFacts();
        const appliedRules = this.autobidder.appliedBiddingRules;
        if (appliedRules && facts.maximumBidMicrogonsPerSeat !== undefined) {
          await this.miningActivities.observeAppliedPolicy({
            rules: appliedRules,
            frameId: facts.currentFrameId,
            maximumBid: facts.maximumBidMicrogonsPerSeat,
            minimumBid: this.autobidder.currentBidder!.options.minBid,
          });
        }
        await this.miningActivities.observeBids({
          facts,
          blockNumber: this.blockWatch.bestBlockHeader.blockNumber,
          finalized: false,
        });
        const snapshot = await this.miningActivities.snapshot();
        const finalized = this.blockWatch.finalizedBlockHeader;
        if (snapshot.bid?.status === 'pending') {
          // Verification is confined to the bot's own node, and only while an activity is pending.
          if (this.finalizedMiningFacts?.hash !== finalized.blockHash) {
            const api = runtimeClient(await this.localClient.at(finalized.blockHash));
            const [nextFrameId, bids, isBiddingOpen] = await Promise.all([
              api.query.miningSlot.nextFrameId(),
              api.query.miningSlot.bidsForNextSlotCohort(),
              api.query.miningSlot.isNextSlotBiddingOpen(),
            ]);
            if (!bids) throw new Error('Finalized mining bids are unavailable.');
            const owned = bids.filter(bid => this.accountset.subAccountsByAddress[bid.accountId]);
            const maxima = owned.length
              ? await api.query.miningSlot.standingBids.multi(owned.map(bid => bid.accountId))
              : [];
            if (!maxima) throw new Error('Finalized mining maxima are unavailable.');
            this.finalizedMiningFacts = {
              hash: finalized.blockHash,
              facts: {
                currentFrameId: nextFrameId - 1,
                isBiddingOpen,
                winningBids: owned.map((bid, index) => ({
                  address: bid.accountId,
                  subAccountIndex: this.accountset.subAccountsByAddress[bid.accountId].index,
                  microgonsPerSeat: bid.bid,
                  maxMicrogonsPerSeat: maxima[index]?.max ?? bid.bid,
                })),
              },
            };
          }
          await this.miningActivities.observeBids({
            facts: {
              ...facts,
              ...this.finalizedMiningFacts.facts,
            },
            blockNumber: finalized.blockNumber,
            finalized: true,
            currentFacts: this.miningActivityFacts(),
          });
        }
        const capital = (await this.miningActivities.snapshot()).capital;
        if (capital?.status !== 'pending') continue;
        for (const transfer of capital.transfers) {
          if (capital.completedLegs.includes(transfer.legIndex)) continue;
          const start = Math.max(
            transfer.finalizedAtBlockNumber ?? transfer.submittedAtBlockNumber,
            (capital.checkedThroughBlock[transfer.hash] ?? -1) + 1,
          );
          const deadline =
            transfer.mortalityPeriod > 0
              ? transfer.submittedAtBlockNumber + transfer.mortalityPeriod
              : Number.MAX_SAFE_INTEGER;
          const end = Math.min(finalized.blockNumber, transfer.finalizedAtBlockNumber ?? deadline);
          if (start > end) continue;
          const result = await TransactionEvents.findByExtrinsicHash({
            blockWatch: this.blockWatch,
            extrinsicHash: transfer.hash,
            searchStartBlockHeight: start,
            bestBlockHeight: end,
            blockCache: this.activityBlocks,
          });
          let microgons = 0n;
          let micronots = 0n;
          for (const event of result?.extrinsicEvents ?? []) {
            if (
              (event.section === 'balances' || event.section === 'ownership') &&
              event.method === 'Transfer' &&
              event.data.from === transfer.sourceAddress &&
              event.data.to === transfer.destinationAddress
            ) {
              if (event.section === 'balances') microgons += event.data.amount;
              else micronots += event.data.amount;
            }
          }
          let error: string | undefined;
          if (result?.error) error = result.error.message;
          else if (result && (microgons < transfer.microgons || micronots < transfer.micronots))
            error = 'The transaction did not apply the expected mining transfer.';
          else if (!result && (finalized.blockNumber >= deadline || transfer.finalizedAtBlockNumber !== undefined))
            error = 'The mining transfer expired before inclusion.';
          await this.miningActivities.observeCapital({
            allocationId: capital.allocationId,
            hash: transfer.hash,
            legIndex: transfer.legIndex,
            checkedThroughBlock: result?.blockNumber ?? end,
            applied: !!result && !error,
            error,
          });
        }
      }
    })()
      .catch(error => console.warn('[Mining activities] Verification will retry on the next update', error))
      .finally(() => {
        if (this.activityReconciliation === reconciliation) this.activityReconciliation = undefined;
      });
    this.activityReconciliation = reconciliation;
    return reconciliation;
  }

  private async reconcileBidTransactions(): Promise<void> {
    const activity = (await this.miningActivities!.snapshot()).bid;
    if (!activity?.transactions?.length) return;
    const best = this.blockWatch.bestBlockHeader;
    const finalized = this.blockWatch.finalizedBlockHeader;

    for (const saved of activity.transactions) {
      if (saved.status === 'finalized' || saved.status === 'failed') continue;
      if ((saved.verificationFailures ?? 0) >= 5 && saved.observedAtBlock === best.blockNumber) continue;
      const transaction = { ...saved };
      try {
        // Read only the bot's own node. Neither live receipts nor restart checks fall back to public archive RPC.
        const start = Math.max(transaction.preparedAtBlock, transaction.checkedThroughBlock + 1);
        const end = Math.min(best.blockNumber, transaction.expiresAtBlock - 1);
        transaction.inclusion = undefined;
        transaction.confirmations = 0;
        for (let number = start; number <= end; number += 1) {
          const hash = (await this.localClient.rpc.chain.getBlockHash(number)).toHex();
          const block = this.activityBlocks.get(hash) ?? (await this.localClient.rpc.chain.getBlock(hash));
          this.activityBlocks.set(hash, block);
          const index = block.block.extrinsics.findIndex(tx => tx.hash.toHex() === transaction.hash);
          if (index >= 0) {
            let error = saved.error;
            if (saved.inclusion?.blockHash !== hash) {
              const api = await this.localClient.at(hash);
              const receipt = await TransactionEvents.getErrorAndFeeForTransaction({
                client: this.localClient,
                extrinsicIndex: index,
                events: [...(await api.query.system.events())],
              });
              error = receipt.error?.message;
            }
            // A new best chain may have arrived while the receipt was being read.
            if (this.blockWatch.bestBlockHeader.blockHash !== best.blockHash) {
              this.activityReconciliationRequested = true;
              break;
            }
            transaction.inclusion = { blockNumber: number, blockHash: hash };
            transaction.confirmations = best.blockNumber - number + 1;
            transaction.error = error;
            transaction.status = number <= finalized.blockNumber ? 'finalized' : 'in-block';
            if (error && transaction.status === 'finalized') transaction.status = 'failed';
            break;
          }
          if (number <= finalized.blockNumber) transaction.checkedThroughBlock = number;
        }
        if (this.blockWatch.bestBlockHeader.blockHash !== best.blockHash) continue;
        if (!transaction.inclusion) {
          transaction.status = 'pending';
          if (transaction.submissionStatus === 'preparing') transaction.submissionStatus = 'unknown';
          if (finalized.blockNumber >= transaction.expiresAtBlock) {
            transaction.status = 'failed';
            transaction.error = 'Transaction expired before block inclusion.';
          }
        }
        transaction.observedAtBlock = best.blockNumber;
        transaction.verificationFailures = 0;
        transaction.verificationError = undefined;
      } catch {
        Object.assign(transaction, saved);
        transaction.observedAtBlock = best.blockNumber;
        transaction.verificationFailures = (transaction.verificationFailures ?? 0) + 1;
        transaction.verificationError = 'Cannot verify bid status. Check the mining server’s local node connection.';
      }
      await this.miningActivities!.observeBidTransaction(activity.revision, transaction);
    }
  }

  public async getHistoryForFrame(frameId?: number): Promise<IHistoryFile> {
    if (frameId === undefined) {
      return (await this.history?.recent) || { activities: [] };
    }

    return await this.history.getForFrame(frameId, this.blockWatch);
  }

  public async getMiningFrameDetail(frameId: number): Promise<IMiningFrameDetail> {
    const bidder = this.autobidder?.currentBidder;
    const publishedBlock = this.blockWatch.latestHeaders.find(
      header => header.blockHash === bidder?.currentBids.atBlockHash,
    );
    const snapshot =
      bidder?.cohortStartingFrameId === frameId + 1 && publishedBlock?.frameId === frameId
        ? { blockHash: bidder.currentBids.atBlockHash, winningBids: this.getWinningBids(bidder) }
        : undefined;
    return this.miningFrameHistory.getDetail(frameId, snapshot);
  }

  public async start(): Promise<void> {
    if (this.isStarting || this.isReady) return;
    this.isStarting = true;
    console.log('STARTING BOT');
    try {
      this.storage ??= new Storage(this.options.datadir);
      this.miningActivities ??= new MiningActivities(this.storage);
      let currentFrameId = 0;
      try {
        const client = await this.mainchainClients.archiveClientPromise;
        currentFrameId = await client.query.miningSlot.nextFrameId().then(x => x - 1);
      } catch (error) {
        console.error('Error initializing archive client', error);
        throw error;
      }

      this.history = new History(this.storage, currentFrameId);
      this.history.handleStarting();

      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      this.options.shouldSkipDockerSync || (await this.waitForDockerConfirmation());
      this.history.handleDockersConfirmed();

      console.log('CONNECTING TO LOCAL RPC');
      this.errorMessage = null;

      while (!this.localClient) {
        try {
          this.localClient = await this.mainchainClients.setPrunedClient(this.options.localRpcUrl);
        } catch (error) {
          console.error('Error initializing local client, retrying...', error);
          this.errorMessage = (error as Error).toString();
          await setTimeout(1000);
        }
      }
      this.errorMessage = null;
      await this.blockWatch.start();

      if (this.delegateSubmitLane) {
        this.delegateSubmitLane.client = this.localClient;
        this.ethereumBeaconSyncService ??= new EthereumBeaconSyncService(this.localClient, {
          beaconApiUrl: this.options.ethereumBeaconApiUrl,
          submitLane: this.delegateSubmitLane,
        });
        // Ethereum sync reports its own status without blocking bot readiness.
        void this.ethereumBeaconSyncService.start();
        void this.ethereumGatewayProverService?.start();
      }

      const signingKeys = this.options.watchOnly ? undefined : this.options;
      if (signingKeys) this.biddingRules = this.loadBiddingRules();
      this.biddingRulesJson = this.biddingRules ? JsonExt.stringify(this.biddingRules) : null;
      if (this.biddingRules) await this.miningActivities.initializeRules(this.biddingRules);
      // Public-only keyring pairs preserve account attribution and cannot sign transactions.
      const bidderKeypair =
        signingKeys?.bidderKeypair ??
        new Keyring().addFromAddress(this.options.bidderAccountId ?? this.options.fundingAccountId);
      const isProxyBidder = bidderKeypair.address !== this.options.fundingAccountId;
      const commonAccountsetOptions = {
        client: this.localClient,
        sessionMiniSecretOrMnemonic: signingKeys?.sessionMiniSecret,
        subaccountRange: getRange(0, this.localClient.consts.mint.maxPossibleMiners),
        txSubmitter: new TxSigner(bidderKeypair),
      };
      let accountsetOptions: AccountsetOptions = commonAccountsetOptions;
      if (isProxyBidder) {
        accountsetOptions = {
          ...commonAccountsetOptions,
          fundingAccountId: this.options.fundingAccountId,
          isProxy: true,
        };
      }
      this.accountset = new Accountset(accountsetOptions);
      this.miningFrames = new MiningFrames(this.mainchainClients, this.blockWatch, {
        read: async () => JsonExt.stringify(this.storage.frames.getHistory()),
        write: async data => this.storage.frames.saveHistory(JsonExt.parse(data)),
      });
      await this.miningFrames.load();
      this.storage.migrate(this.miningFrames);
      this.autobidder = new AutoBidder(
        this.accountset,
        this.mainchainClients,
        this.history,
        this.biddingRules,
        this.miningFrames,
        this.miningActivities,
      );
      this.blockSync = new BlockSync(
        this.accountset,
        this.storage,
        this.mainchainClients,
        this.miningFrames,
        this.blockWatch,
        this.options.oldestFrameIdToSync,
      );
      await this.blockSync.ensureCurrentStateReady();
      this.miningFrameHistory = new MiningFrameHistory(
        this.storage,
        this.accountset,
        this.mainchainClients,
        this.miningFrames,
        this.blockWatch,
        () => this.currentFrameId,
      );

      this.isSyncing = true;
      this.history.handleStartedSyncing();
      const currentMiners = await this.accountset.miningSeatsAndBids();
      this.storage.updateBotState(state => {
        state.hasMiningSeats ||= currentMiners.some(miner => miner.seat !== undefined);
        state.hasMiningBids ||= state.hasMiningSeats || currentMiners.some(miner => miner.hasWinningBid);
      });

      if (
        this.biddingRules &&
        JsonExt.stringify((await this.miningActivities.snapshot()).biddingRules) !== this.biddingRulesJson
      ) {
        const previous = await this.miningActivities.snapshot();
        const prices = MiningActivities.previousPrices(this.miningActivityFacts(), previous.biddingRules);
        await this.miningActivities.acceptRules({
          rules: this.biddingRules,
          frameId: this.currentFrameId,
          ...this.activityBidGoal(this.biddingRules, this.currentFrameId),
          previousMinimum: prices.minimum,
          previousMaximum: previous.bid?.maximumBid,
        });
      }
      if (signingKeys) {
        console.log('Starting autobidder');
        await this.autobidder.start(this.options.localRpcUrl);
        this.watchBiddingRulesFile();
      }

      this.history.handleReady();
      this.isReady = true;
      this.stopActivityFinalization = this.blockWatch.events.on('finalized', () => {
        void this.reconcileMiningActivities();
      });
      this.stopActivityBlocks = this.blockWatch.events.on('best-blocks', () => {
        void this.reconcileMiningActivities({ onlyBidReceipts: true });
      });
      void this.reconcileMiningActivities();
      this.historicalSync = this.recoverHistory();
    } finally {
      this.isStarting = false;
    }
  }

  public async shutdown() {
    this.stopActivityFinalization?.();
    this.stopActivityBlocks?.();
    if (this.shutdownDeferred.isSettled || this.shutdownDeferred.isRunning) {
      return this.shutdownDeferred.promise;
    }
    this.shutdownDeferred.setIsRunning(true);
    this.isShuttingDown = true;
    console.log('SHUTTING DOWN BOT');
    if (this.options.biddingRulesPath) {
      Fs.unwatchFile(this.options.biddingRulesPath);
    }
    await this.autobidder?.stop();
    await this.ethereumBeaconSyncService?.shutdown();
    await this.ethereumGatewayProverService?.shutdown();
    await this.blockSync?.stop?.();
    await this.historicalSync;
    await this.biddingRulesUpdates;
    await this.biddingRulesReload?.catch(() => undefined);
    await this.activityReconciliation;
    this.blockWatch.stop();
    await this.miningFrames?.stop?.();
    await this.history?.handleShutdown?.();
    this.storage?.close?.();
    await this.mainchainClients.disconnect();
    console.log('BOT SHUT DOWN');
    this.shutdownDeferred.resolve();
    return this.shutdownDeferred.promise;
  }

  private miningActivityFacts() {
    const bidder = this.autobidder.currentBidder;
    const currentFrameId = this.currentFrameId;
    return {
      currentFrameId,
      winningBids: this.getWinningBids(bidder),
      submittedBidRange: bidder?.cohortStartingFrameId === currentFrameId + 1 ? bidder.submittedBidRange : undefined,
      isBiddingOpen: bidder?.isBiddingOpen ?? false,
      isBidInProgress: bidder?.isAwaitingBidApplication ?? false,
      maximumBidMicrogonsPerSeat: bidder?.options.maxBid,
      auctionSnapshot: bidder?.auctionSnapshot,
    };
  }

  private activityBidGoal(rules: IBiddingRules, frameId: number) {
    const applied = JsonExt.stringify(this.autobidder.appliedBiddingRules) === JsonExt.stringify(rules);
    if (applied && this.autobidder.currentBidder) {
      const { minBid, maxBid } = this.autobidder.currentBidder.options;
      return { minimumBid: minBid, maximumBid: maxBid, policyPending: false };
    }
    const minimumBid = rules.lowBidOverride?.frameId === frameId ? rules.lowBidOverride.microgonsPerSeat : 0n;
    const maximum = rules.highBidOverride?.frameId === frameId ? rules.highBidOverride.microgonsPerSeat : undefined;
    return {
      minimumBid,
      maximumBid: maximum === undefined ? undefined : maximum < minimumBid ? minimumBid : maximum,
      policyPending: true,
    };
  }

  private getWinningBids(bidder: AutoBidder['currentBidder']): IMiningFrameDetail['winningBids'] {
    return (
      bidder?.currentBids.bids.map((bid, bidPosition) => ({
        address: bid.address,
        fundingAddress: bid.fundingAddress,
        subAccountIndex: bidder.accountset.subAccountsByAddress[bid.address]?.index,
        lastBidAtTick: bid.bidAtTick,
        bidPosition,
        microgonsPerSeat: bid.bidMicrogons,
        micronotsStakedPerSeat: bid.micronotsStaked,
        maxMicrogonsPerSeat: bid.maxMicrogons,
        fundedMaxMicrogonsPerSeat: bid.fundedMaxMicrogons,
      })) ?? []
    );
  }

  private async recoverHistory(): Promise<void> {
    let failures = 0;
    while (!this.isShuttingDown) {
      try {
        await this.blockSync.load();
        if (this.isShuttingDown) return;
        await this.blockSync.start();
        if (this.isShuttingDown) return;
        this.history.handleFinishedSyncing();
        this.historyError = null;
        this.isSyncing = false;
        this.storage.events.emit('data:updated', { data: 'bot-state' });
        return;
      } catch (error) {
        if (this.isShuttingDown) return;
        failures += 1;
        console.error('Error recovering historical mining data', error);
        if (error instanceof FatalError) {
          this.historyError = String(error);
          break;
        }
        if (failures >= 5) {
          this.historyError = String(error);
          this.storage.events.emit('data:updated', { data: 'bot-state' });
        }
        await setTimeout(1000);
      }
    }
    if (this.historyError) this.storage.events.emit('data:updated', { data: 'bot-state' });
  }

  private loadBiddingRules(): IBiddingRules | null {
    if (!this.options.biddingRulesPath) {
      return null;
    }

    if (!Fs.existsSync(this.options.biddingRulesPath)) {
      return null;
    }

    const rawJsonString = Fs.readFileSync(this.options.biddingRulesPath, 'utf8');
    const rules = BiddingRulesSchema.extend({
      minimumTenDayReturnPct: BiddingRulesSchema.shape.minimumTenDayReturnPct.removeDefault(),
    }).safeParse(JsonExt.parse(rawJsonString));
    if (!rules.success) {
      this.errorMessage = 'Update Argon Desktop and save your minimum 10-day return in Bot Settings before bidding.';
      return null;
    }
    this.errorMessage = null;
    return rules.data;
  }

  private getFinalizedFrameId(): number {
    return this.miningFrameHistory?.getFinalizedFrameId() ?? 0;
  }

  private async waitForDockerConfirmation() {
    console.log('Waiting for dockers to sync...');
    while (true) {
      const areDockersSynced = await this.areDockersSynced();
      if (areDockersSynced) break;

      console.log('Dockers are not synced, checking again in 1 second');
      await setTimeout(1000);
    }

    console.log('Dockers are synced!');
  }

  private async areDockersSynced() {
    const bitcoinBlockNumbers = await DockerStatus.getBitcoinBlockNumbers();
    if (!bitcoinBlockNumbers.mainNode) return false;
    if (bitcoinBlockNumbers.localNode < bitcoinBlockNumbers.mainNode) return false;

    const argonSyncPercent = await DockerStatus.getArgonSyncPercent();
    if (argonSyncPercent !== 100) return false;

    return true;
  }

  private watchBiddingRulesFile() {
    if (!this.options.biddingRulesPath) return;

    Fs.watchFile(this.options.biddingRulesPath, { interval: 1_000 }, (current, previous) => {
      if (current.mtimeMs === previous.mtimeMs) return;
      void this.reloadBiddingRules().catch(error => console.error('Error reloading bidding rules', error));
    });
  }

  private async reloadBiddingRules(): Promise<void> {
    if (this.isShuttingDown) return;
    if (this.biddingRulesReload) {
      await this.biddingRulesReload.catch(() => undefined);
      return this.reloadBiddingRules();
    }
    const reload = (async () => {
      const nextBiddingRules = this.loadBiddingRules();
      const nextBiddingRulesJson = nextBiddingRules ? JsonExt.stringify(nextBiddingRules) : null;
      const facts = this.miningActivities ? this.miningActivityFacts() : undefined;
      const previousRules = this.miningActivities
        ? (await this.miningActivities.snapshot()).biddingRules
        : this.biddingRules;
      const previousPrices = facts ? MiningActivities.previousPrices(facts, previousRules) : {};
      const previousMaximum =
        previousRules?.highBidOverride && previousRules.highBidOverride.frameId === facts?.currentFrameId
          ? previousRules.highBidOverride.microgonsPerSeat
          : (facts?.maximumBidMicrogonsPerSeat ?? previousPrices.maximum);
      if (nextBiddingRules && this.miningActivities) {
        await this.miningActivities.acceptRules({
          rules: nextBiddingRules,
          frameId: this.currentFrameId,
          ...this.activityBidGoal(nextBiddingRules, this.currentFrameId),
          previousMinimum: previousPrices.minimum,
          previousMaximum,
        });
      }
      if (nextBiddingRulesJson === this.biddingRulesJson) return;
      this.biddingRules = nextBiddingRules;
      await this.autobidder.updateBiddingRules(this.biddingRules);
      this.biddingRulesJson = nextBiddingRulesJson;
    })();
    this.biddingRulesReload = reload;
    try {
      await reload;
    } finally {
      if (this.biddingRulesReload === reload) this.biddingRulesReload = undefined;
    }
  }

  private getEthereumSyncState(): IEthereumSyncStatus | undefined {
    const beaconSyncState = this.ethereumBeaconSyncService?.state();
    const relayState = this.ethereumGatewayProverService?.state();

    if (!beaconSyncState) {
      return undefined;
    }

    return {
      ...beaconSyncState,
      ...relayState,
    };
  }
}
