import * as Vue from 'vue';
import { mocked, spyOn } from 'storybook/test';
import { BitcoinFission, BondLot, emptyCollectAmounts, NetworkConfig } from '@argonprotocol/apps-core';
import BigNumber from 'bignumber.js';
import { useEarnings } from '../../src-vue/stores/earnings.ts';
import { useFinancials } from '../../src-vue/stores/financials.ts';
import { getWalletsForArgon } from '../../src-vue/stores/wallets.ts';
import { getTransactionTracker } from '../../src-vue/stores/transactions.ts';
import { EarningsCollect } from '../../src-vue/lib/EarningsCollect.ts';
import { ExtrinsicType, TransactionStatus } from '../../src-vue/interfaces/ITransactionRecord.ts';
import type { IAccountCollectionRecord } from '../../src-vue/lib/db/AccountCollectionsTable.ts';
import type { IArgonAccountSnapshot } from '../../src-vue/lib/WalletsForArgon.ts';
import { createScenarioTransactionInfo } from './setupBitcoinOverlayScenario.ts';
import { createFinancialPosition } from '../../src-vue/interfaces/IFinancialPosition.ts';
import { BitcoinLiquid } from '../../src-vue/lib/BitcoinLiquid.ts';
import { createMiningCohortFinancialPosition } from '../../src-vue/lib/financials/MyMiningSeats.ts';
import { getMiningFrames } from '../../src-vue/stores/mainchain.ts';
import { getMyMiningSeats } from '../../src-vue/stores/myMiningSeats.ts';

let advance: ((stage: 'include' | 'finalize') => Promise<void>) | undefined;

/** Mock the command boundary while using the production pending selector and mounted overlay. */
export async function setupCollectScenario({ restored = false, finalizeOnCollect = false } = {}): Promise<void> {
  const financials = useFinancials();
  const tracker = getTransactionTracker();
  tracker.data = Vue.shallowReactive(tracker.data);
  const wallet = getWalletsForArgon().defaultArgonWallet;
  setupCollectCapital(wallet.address);
  const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
  const receipts: IAccountCollectionRecord[] = [1, 2].map(frameId => ({
    account: wallet.address,
    recipient: wallet.address,
    blockNumber: frameId * 100 + 1,
    frameId,
    blockHash: `0x${String(frameId).repeat(64)}`,
    blockTime: new Date(new Date('2026-01-01T00:00:00Z').getTime() + frameId * dayMillis),
    extrinsicIndex: 0,
    collectionIndex: 0,
    eventIndex: 1,
    amounts: { ...emptyCollectAmounts(), miningEarnings: BigInt(frameId) * 100_000n },
  }));
  const receipt = receipts[1];
  const amounts = receipt.amounts;
  const snapshot = Vue.reactive<IArgonAccountSnapshot>({
    accounts: [
      {
        address: wallet.address,
        wallet,
        availableMicrogons: 0n,
        reservedMicrogons: 0n,
        availableMicronots: 0n,
        reservedMicronots: 0n,
        microgonHolds: [],
        micronotHolds: [],
        earnings: {
          account: wallet.address,
          available: { ...amounts },
          collected: { ...receipts[0].amounts },
          collectionEstimateBasis: {
            settledGross: { ...amounts },
            withheldToDate: emptyCollectAmounts(),
            pendingBidCostRecovery: emptyCollectAmounts(),
            partialReasons: [],
          },
          hasPoolPositions: false,
          canSettlePoolEarnings: false,
          earningsStartFrame: 1,
          hasMoreIndexedEarnings: false,
        },
      },
    ],
    observation: { blockNumber: 200, observedAt: receipt.blockTime },
    collections: [receipts[0]],
  });
  Object.assign(financials, { accountSnapshot: snapshot });
  const info = Vue.shallowReactive(
    createScenarioTransactionInfo({
      extrinsicType: ExtrinsicType.EarningsCollect,
      metadata: { account: wallet.address },
      status: TransactionStatus.Submitted,
      progress: { progressPct: 35, confirmations: 1, expectedConfirmations: 2 },
    }),
  );
  info.tx = Vue.reactive(info.tx);
  info.txResult = Vue.shallowReactive(info.txResult);
  info.tx.accountAddress = wallet.address;
  const postProcessor = info.createPostProcessor();
  spyOn(EarningsCollect.prototype, 'load').mockResolvedValue(undefined);
  spyOn(EarningsCollect.prototype, 'collect').mockImplementation(async () => {
    if (!tracker.data.txInfos.includes(info)) tracker.data.txInfos = [...tracker.data.txInfos, info];
    if (finalizeOnCollect) await advance!('finalize');
    return [info];
  });
  mocked(useEarnings).mockReset();
  getWalletsForArgon().data.commitmentSnapshots = new Map([
    [wallet.address, { status: 'not-activated', defaultAccount: wallet.address, rewardShareParts: 1_000_000 }],
  ]);
  advance = async stage => {
    if (!tracker.data.txInfos.includes(info)) tracker.data.txInfos = [...tracker.data.txInfos, info];
    info.tx.blockHeight = receipt.blockNumber;
    info.tx.blockHash = receipt.blockHash;
    info.tx.blockExtrinsicIndex = receipt.extrinsicIndex;
    info.tx.status = TransactionStatus.InBlock;
    info.txResult.events = [
      {
        section: 'treasuryPositions',
        method: 'Collected',
        data: {
          account: wallet.address,
          recipient: wallet.address,
          amounts,
        },
      },
    ];
    snapshot.observation = { blockNumber: receipt.blockNumber, observedAt: receipt.blockTime };
    snapshot.accounts[0].earnings!.available = emptyCollectAmounts();
    snapshot.accounts[0].earnings!.collectionEstimateBasis.settledGross = emptyCollectAmounts();
    if (stage === 'finalize') {
      snapshot.collections = receipts;
      snapshot.accounts[0].earnings!.collected = {
        ...amounts,
        miningEarnings: amounts.miningEarnings + receipts[0].amounts.miningEarnings,
      };
      Object.assign(financials, { financialPositionAggregate: { ...financials.financialPositionAggregate } });
      info.tx.isFinalized = true;
      info.txResult.isFinalized = true;
      info.tx.status = TransactionStatus.Finalized;
      postProcessor.resolve();
    }
    await Vue.nextTick();
  };
  if (restored) {
    info.statusAtLoad = TransactionStatus.InBlock;
    await advance('include');
    snapshot.observation = { blockNumber: 200, observedAt: receipt.blockTime };
    snapshot.accounts[0].earnings!.available = { ...amounts };
  }
}

/** Published capital for the production Collect calculator, including unpaid investment sources. */
export function setupCollectCapital(account: string): void {
  const startedAt = new Date('2026-01-01T00:00:00Z');
  const dayMillis = NetworkConfig.rewardTicksPerFrame * NetworkConfig.tickMillis;
  const date = (frame: number) => new Date(startedAt.getTime() + frame * dayMillis);
  const basis = 1_000_000_000n;
  const capitalFlows = [{ amount: basis, occurredAt: startedAt }];
  const framesById = Object.fromEntries(
    [0, 1, 2].map(frameId => [
      frameId,
      {
        frameId,
        dateStart: date(frameId),
        frameStartTick: date(frameId).getTime() / NetworkConfig.tickMillis,
        firstBlockNumber: frameId * 100,
        firstBlockHash: `0x${frameId}`,
        firstBlockTick: date(frameId).getTime() / NetworkConfig.tickMillis,
        firstBlockSpecVersion: 162,
      },
    ]),
  );
  mocked(getMiningFrames, { partial: true }).mockReturnValue({
    currentFrameId: 2,
    framesById,
    frames: Object.values(framesById),
    getFrameDate: date,
    getForTick: tick => Math.floor((tick * NetworkConfig.tickMillis - startedAt.getTime()) / dayMillis),
  });
  getMyMiningSeats().financialArgonotPrices = new Map([[1, 2_000_000n]]);

  const bond = new BondLot(
    1,
    {
      owner: account,
      program: {
        type: 'Vault',
        value: { vaultId: 7, sharingPercent: new BigNumber(0), bonusPercent: new BigNumber(0) },
      },
      bonds: 1_000,
      createdFrameId: 0,
      participatedFrames: 2,
      lastFrameEarningsFrameId: 1,
      lastFrameEarnings: 0n,
      cumulativeEarnings: 0n,
      lockedFrameTerms: null,
      releaseFrameId: null,
      releaseReason: null,
      isFlexible: false,
    },
    account,
  );
  bond.earningsDestination = 'Collect';
  const stake = new BondLot(2, { ...bond, program: { type: 'Argonot' } }, account);
  const fission = new BitcoinFission({
    ownerAccount: account,
    fissionId: 1,
    liquidId: 1,
    lockId: 1,
    satoshis: 100_000_000n,
    liquidityPromised: basis,
    microgonsAtTargetPerBtc: basis,
    createdAtArgonBlock: 1,
    ratchetNumber: 0,
    lastUpdatedArgonBlock: 1,
    ratchets: [],
  });
  const positions = [
    ...[bond, stake].map(lot =>
      createFinancialPosition(
        'bond',
        {
          id: `collect-bond:${lot.id}`,
          label: 'Collect investment',
          lifecycle: 'active',
          startedAt,
          bondLot: lot,
          nativeAsset: lot.nativeAsset,
          nativePrincipal: basis,
          returnIsComplete: true,
        },
        { currentValue: basis, investedCost: basis, paidIncome: 0n, settledPrincipalValue: 0n },
      ),
    ),
    createFinancialPosition(
      'bitcoin-liquid',
      {
        id: 'bitcoin-liquid:1',
        label: 'Collect Bitcoin',
        lifecycle: 'active',
        startedAt,
        liquidId: 1,
        liquid: new BitcoinLiquid({ liquidId: 1, fissions: [fission], history: [] }),
        locks: [],
        receivedLiquidity: basis,
        pendingLiquidity: 0n,
        repaymentAmount: basis,
        capitalFlows,
        performanceEndingCapital: basis - 9_000_000n,
      },
      { currentValue: 0n, investedCost: basis, paidIncome: 0n, settledPrincipalValue: 0n },
    ),
    createFinancialPosition(
      'vault',
      {
        id: 'collect-vault:7',
        label: 'Collect vault',
        lifecycle: 'active',
        startedAt,
        vaultId: 7,
        securitization: basis,
        uncollectedRevenue: 0n,
        capitalHistory: [],
        revenueHistory: [],
        capitalFlows,
      },
      { currentValue: basis, investedCost: basis, paidIncome: 0n, settledPrincipalValue: 0n },
    ),
    createFinancialPosition(
      'stabilizer-buy',
      {
        id: 'collect-buy:0',
        label: 'Collect buy',
        lifecycle: 'held',
        startedAt,
        admissionFrame: 0,
        termDays: 2,
        returnIsComplete: true,
        capitalFlows,
      },
      { currentValue: basis, investedCost: basis, paidIncome: 0n, settledPrincipalValue: 0n },
    ),
    createMiningCohortFinancialPosition({
      cohort: {
        id: 0,
        progress: 20,
        transactionFeesTotal: 0n,
        micronotsStakedPerSeat: 0n,
        microgonsBidPerSeat: basis,
        seatCountWon: 1,
        microgonsToBeMinedPerSeat: 2_000_000_000n,
        micronotsToBeMinedPerSeat: 0n,
        argonotPriceAtBid: 2_000_000n,
        microgonsMinedTotal: 0n,
        microgonsMintedTotal: 0n,
        micronotsMinedTotal: 0n,
        microgonFeesCollectedTotal: 0n,
        closingArgonotPrice: 0n,
        createdAt: startedAt.toISOString(),
        updatedAt: date(2).toISOString(),
      },
      latestFrameId: 2,
      frameDates: new Map([[0, startedAt]]),
    }),
  ];
  const aggregate = useFinancials().financialPositionAggregate;
  for (const group of aggregate.groups) {
    group.positions = positions.filter(position => position.group === group.group);
    group.observation = { blockNumber: 200, observedAt: date(2) };
    group.state = 'ready';
  }
}

export async function advanceCollectScenario(stage: 'include' | 'finalize'): Promise<void> {
  if (!advance) throw new Error('The collection scenario has not been initialized.');
  await advance(stage);
}
