import {
  bigIntMax,
  bigIntMin,
  JsonExt,
  type IBiddingRules,
  type IBotState,
  type IMiningActivities,
  type IMiningCapitalNotice,
  type IMiningBidTransaction,
} from '@argonprotocol/apps-core';
import type { Storage } from './Storage.ts';

type BidFacts = Pick<
  IBotState,
  | 'currentFrameId'
  | 'winningBids'
  | 'submittedBidRange'
  | 'isBiddingOpen'
  | 'isBidInProgress'
  | 'maximumBidMicrogonsPerSeat'
  | 'auctionSnapshot'
>;

/** Owns durable feedback only. All financial execution remains in the existing workflows. */
export class MiningActivities {
  constructor(private readonly storage: Storage) {}

  public snapshot(): Promise<IMiningActivities> {
    return this.storage.miningActivitiesFile.get();
  }

  public async initializeRules(rules: IBiddingRules): Promise<void> {
    await this.storage.miningActivitiesFile.mutate(state => {
      if (state.biddingRules !== undefined) return false;
      state.biddingRules = rules;
    });
  }

  public async prepareBidTransaction({
    transaction,
    frameId,
    minimumBid,
    maximumBid,
  }: {
    transaction: IMiningBidTransaction;
    frameId: number;
    minimumBid: bigint;
    maximumBid: bigint;
  }): Promise<void> {
    let ignored = false;
    const saved = await this.storage.miningActivitiesFile.mutate(state => {
      let activity = state.bid;
      if (activity && activity.frameId > frameId) {
        ignored = true;
        return false;
      }
      if (activity?.status === 'pending' && activity.frameId === frameId) {
        // An older policy may still be finishing its reveals. It cannot report progress for a newer request.
        if (activity.minimumBid !== minimumBid || activity.maximumBid !== maximumBid) {
          ignored = true;
          return false;
        }
      } else {
        state.revision += 1;
        activity = state.bid = {
          revision: state.revision,
          frameId,
          kind: 'submitting-bids',
          origin: 'bot',
          status: 'pending',
          minimumBid,
          maximumBid,
        };
      }
      activity.transactions ??= [];
      if (activity.transactions.some(tx => tx.hash === transaction.hash)) {
        ignored = true;
        return false;
      }
      activity.transactions.push(transaction);
      state.revision += 1;
    });
    // A nonmatching policy is intentionally untracked; a matching attempt must be durable before broadcast.
    if (!saved && !ignored) throw new Error('Could not save the bid transaction before broadcast.');
  }

  public async observeBidBroadcast({
    hash,
    status,
    submittedAtBlock,
    error,
  }: {
    hash: string;
    status: 'submitted' | 'unknown' | 'failed';
    submittedAtBlock?: number;
    error?: string;
  }): Promise<void> {
    await this.storage.miningActivitiesFile.mutate(state => {
      const transaction = state.bid?.transactions?.find(tx => tx.hash === hash);
      if (!transaction) return false;
      if (submittedAtBlock !== undefined) transaction.submittedAtBlock = submittedAtBlock;
      if (transaction.submissionStatus === 'preparing' || transaction.submissionStatus === 'unknown') {
        transaction.submissionStatus = status;
        transaction.submissionError = error;
        if (status === 'failed' && transaction.status === 'pending') {
          transaction.status = 'failed';
          transaction.error = error;
        }
      }
      state.revision += 1;
    });
  }

  public async observeBidTransaction(revision: number, transaction: IMiningBidTransaction): Promise<void> {
    await this.storage.miningActivitiesFile.mutate(state => {
      const activity = state.bid;
      const previous = activity?.transactions?.find(tx => tx.hash === transaction.hash);
      if (
        !previous ||
        activity?.revision !== revision ||
        previous.status === 'finalized' ||
        previous.status === 'failed'
      )
        return false;
      if (JsonExt.stringify(previous) === JsonExt.stringify(transaction)) return false;
      // Receipt verification cannot overwrite a submission acknowledgment received during its RPC reads.
      const {
        submissionStatus,
        submittedAtBlock: _submittedAtBlock,
        submissionError: _submissionError,
        ...verified
      } = transaction;
      Object.assign(previous, verified);
      if (previous.submissionStatus === 'preparing' && submissionStatus === 'unknown')
        previous.submissionStatus = 'unknown';
      state.revision += 1;
    });
  }

  public async failBidSave(frameId: number, error: string): Promise<void> {
    await this.storage.miningActivitiesFile.mutate(state => {
      state.revision += 1;
      state.bid = {
        revision: state.revision,
        frameId,
        kind: 'updating-settings',
        origin: 'user',
        status: 'invalidated',
        minimumBid: 0n,
        error,
        reason: error,
      };
    });
  }

  public async acceptRules({
    rules,
    frameId,
    minimumBid,
    maximumBid,
    policyPending,
    previousMinimum,
    previousMaximum,
  }: {
    rules: IBiddingRules;
    frameId: number;
    minimumBid: bigint;
    maximumBid?: bigint;
    policyPending: boolean;
    previousMinimum?: bigint;
    previousMaximum?: bigint;
  }): Promise<IMiningActivities> {
    let unchanged = false;
    const saved = await this.storage.miningActivitiesFile.mutate(state => {
      const samePolicy = state.biddingRules && JsonExt.stringify(state.biddingRules) === JsonExt.stringify(rules);
      if (samePolicy && !state.bid?.error) {
        unchanged = true;
        return false;
      }
      if (!samePolicy) {
        state.biddingRules = rules;
        state.biddingRulesRevision += 1;
      }
      state.revision += 1;
      const previous = state.bid;
      let kind: NonNullable<IMiningActivities['bid']>['kind'] = 'updating-settings';
      let from: bigint | undefined;
      let target: bigint | undefined;
      if (minimumBid > 0n && (previousMinimum === undefined || minimumBid > previousMinimum)) {
        kind = 'increasing-low-bid';
        from = previousMinimum;
        target = minimumBid;
      } else if (maximumBid !== undefined && previousMaximum !== undefined && maximumBid !== previousMaximum) {
        kind = maximumBid > previousMaximum ? 'increasing-high-bid' : 'decreasing-high-bid';
        from = previousMaximum;
        target = maximumBid;
      } else if (
        previous?.status === 'pending' &&
        previous.frameId === frameId &&
        previous.minimumBid === minimumBid &&
        previous.maximumBid === maximumBid
      ) {
        state.bid = { ...previous, revision: state.revision };
        return;
      }
      state.bid = {
        revision: state.revision,
        frameId,
        kind,
        origin: 'user',
        status: 'pending',
        from,
        target,
        minimumBid,
        maximumBid,
        policyPending,
      };
    });
    if (!saved && !unchanged) throw new Error('Could not persist the bid activity. Please retry.');
    return this.snapshot();
  }

  public async observeBids({
    facts,
    blockNumber,
    finalized,
    currentFacts = facts,
  }: {
    facts: BidFacts;
    blockNumber: number;
    finalized: boolean;
    currentFacts?: BidFacts;
  }): Promise<void> {
    await this.storage.miningActivitiesFile.mutate(state => {
      const activity = state.bid;
      if (activity?.status === 'pending') {
        if (facts.currentFrameId < activity.frameId) return false;
        if (facts.currentFrameId > activity.frameId) {
          if (!finalized) return false;
          activity.status = 'invalidated';
          activity.reason = 'The auction frame ended before this change was applied.';
        } else if (
          activity.kind === 'submitting-bids' &&
          facts.isBiddingOpen &&
          facts.submittedBidRange !== undefined &&
          currentFacts.submittedBidRange !== undefined &&
          !facts.isBidInProgress &&
          !currentFacts.isBidInProgress
        ) {
          activity.status = 'complete';
          activity.completedAtBlock = blockNumber;
          activity.reason = undefined;
        } else if (
          finalized &&
          !facts.isBidInProgress &&
          !currentFacts.isBidInProgress &&
          this.isApplied(activity, currentFacts) &&
          this.isApplied(activity, facts)
        ) {
          activity.status = 'complete';
          activity.completedAtBlock = blockNumber;
          activity.reason = undefined;
        } else if (finalized && !facts.isBiddingOpen && !facts.isBidInProgress) {
          activity.status = 'invalidated';
          activity.reason = 'The auction closed before this change was applied.';
        } else return false;
        state.revision += 1;
        return;
      }
      if (finalized || !facts.isBidInProgress || !facts.isBiddingOpen) return false;
      state.revision += 1;
      state.bid = {
        revision: state.revision,
        frameId: facts.currentFrameId,
        kind: 'submitting-bids',
        origin: 'bot',
        status: 'pending',
        minimumBid: facts.auctionSnapshot?.minimumBid ?? 0n,
        maximumBid: facts.maximumBidMicrogonsPerSeat,
      };
    });
  }

  public async observeAppliedPolicy({
    rules,
    frameId,
    maximumBid,
    minimumBid,
  }: {
    rules: IBiddingRules;
    frameId: number;
    maximumBid: bigint;
    minimumBid: bigint;
  }): Promise<void> {
    await this.storage.miningActivitiesFile.mutate(state => {
      if (
        state.bid?.status !== 'pending' ||
        state.bid.frameId !== frameId ||
        !state.bid.policyPending ||
        JsonExt.stringify(state.biddingRules) !== JsonExt.stringify(rules)
      )
        return false;
      state.bid.maximumBid = maximumBid;
      state.bid.minimumBid = minimumBid;
      state.bid.policyPending = false;
      if (state.bid.kind === 'increasing-low-bid') state.bid.target = minimumBid;
      if (state.bid.kind === 'increasing-high-bid' || state.bid.kind === 'decreasing-high-bid')
        state.bid.target = maximumBid;
      state.revision += 1;
    });
  }

  public async notifyCapital(
    notice: IMiningCapitalNotice,
    expectedRevision: number,
  ): Promise<{ accepted: boolean; activities: IMiningActivities }> {
    let accepted = false;
    let unchanged = false;
    const saved = await this.storage.miningActivitiesFile.mutate(state => {
      const current = state.capital;
      const repeated =
        current?.allocationId === notice.allocationId &&
        current.legCount === notice.legCount &&
        notice.transfers.every(transfer =>
          current.transfers.some(item => item.legIndex === transfer.legIndex && item.hash === transfer.hash),
        );
      // A delayed replacement notice cannot undo a finalized allocation.
      if (repeated || (current?.allocationId === notice.allocationId && current.status === 'complete')) {
        accepted = true;
        unchanged = true;
        return false;
      }
      if ((current?.revision ?? 0) !== expectedRevision) return false;
      accepted = true;
      if (current?.allocationId === notice.allocationId) {
        let changed = false;
        for (const transfer of notice.transfers) {
          const previous = current.transfers.find(item => item.legIndex === transfer.legIndex);
          if (previous?.hash === transfer.hash) continue;
          current.transfers = current.transfers.filter(item => item.legIndex !== transfer.legIndex);
          current.transfers.push(transfer);
          current.completedLegs = current.completedLegs.filter(index => index !== transfer.legIndex);
          current.status = 'pending';
          current.reason = undefined;
          changed = true;
        }
        if (!changed) return false;
        state.revision += 1;
        current.revision = state.revision;
        return;
      }
      state.revision += 1;
      state.capital = {
        ...notice,
        revision: state.revision,
        kind: 'updating-capital',
        status: 'pending',
        completedLegs: [],
        checkedThroughBlock: {},
      };
    });
    if (accepted && !saved && !unchanged) throw new Error('Could not persist the capital activity. Please retry.');
    return { accepted, activities: await this.snapshot() };
  }

  public async observeCapital({
    allocationId,
    hash,
    legIndex,
    checkedThroughBlock,
    applied,
    error,
  }: {
    allocationId: string;
    hash: string;
    legIndex: number;
    checkedThroughBlock: number;
    applied?: boolean;
    error?: string;
  }): Promise<void> {
    await this.storage.miningActivitiesFile.mutate(state => {
      const activity = state.capital;
      if (
        activity?.status !== 'pending' ||
        activity.allocationId !== allocationId ||
        !activity.transfers.some(transfer => transfer.legIndex === legIndex && transfer.hash === hash)
      )
        return false;
      if ((activity.checkedThroughBlock[hash] ?? -1) >= checkedThroughBlock && !applied && !error) return false;
      activity.checkedThroughBlock[hash] = checkedThroughBlock;
      if (error) {
        activity.status = 'invalidated';
        activity.reason = error;
      } else if (applied) {
        if (!activity.completedLegs.includes(legIndex)) activity.completedLegs.push(legIndex);
        if (activity.completedLegs.length === activity.legCount) {
          activity.status = 'complete';
          activity.completedAtBlock = checkedThroughBlock;
        }
      }
      state.revision += 1;
    });
  }

  public static previousPrices(
    facts: BidFacts,
    previousRules?: IBiddingRules | null,
  ): { minimum?: bigint; maximum?: bigint } {
    const owned = facts.winningBids.filter(bid => typeof bid.subAccountIndex === 'number');
    let minimum =
      owned.length && owned.every(bid => bid.microgonsPerSeat !== undefined)
        ? bigIntMin(...owned.map(bid => bid.microgonsPerSeat!))
        : undefined;
    const floor = previousRules?.lowBidOverride;
    // Automatic bids can rise above a saved floor; a higher pending floor still defines the latest requested bid.
    if (floor?.frameId === facts.currentFrameId && (!owned.length || minimum !== undefined)) {
      minimum = bigIntMax(minimum ?? 0n, floor.microgonsPerSeat);
    }
    return {
      minimum,
      maximum:
        owned.length && owned.every(bid => bid.maxMicrogonsPerSeat !== undefined)
          ? bigIntMax(...owned.map(bid => bid.maxMicrogonsPerSeat!))
          : undefined,
    };
  }

  private isApplied(activity: NonNullable<IMiningActivities['bid']>, facts: BidFacts): boolean {
    const { maximumBid } = activity;
    if (maximumBid === undefined || activity.policyPending) return false;
    const owned = facts.winningBids.filter(bid => typeof bid.subAccountIndex === 'number');
    return (
      facts.currentFrameId === activity.frameId &&
      owned.length > 0 &&
      owned.every(
        bid =>
          bid.microgonsPerSeat !== undefined &&
          bid.microgonsPerSeat >= activity.minimumBid &&
          bid.maxMicrogonsPerSeat === bigIntMax(maximumBid, bid.microgonsPerSeat),
      )
    );
  }
}
